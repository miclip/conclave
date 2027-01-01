/**
 * Telling a working child from an idle one.
 *
 *   node --test src/outcomes/liveness.test.ts
 */

import { strict as assert } from 'node:assert'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { tempDir } from '../testkit/tempDir.ts'
import { waitFor } from '../testkit/waitFor.ts'
import {
  IDLE_CPU_PERCENT,
  PS_TIMEOUT_MS,
  SAMPLE_WORST_CASE_MS,
  activitySamples,
  describeLiveness,
  parseProcessTable,
  readingOf,
  reportsChildOnCpu,
  sampleLiveness,
  treeSnapshotOf,
  type ChildLiveness,
} from './liveness.ts'

/**
 * A fixed measurement time, so the provenance sentence #101 adds is assertable.
 *
 * A real `Date.now()` here would make every line under test carry a stamp nothing could check,
 * which is one step from not checking the stamp at all -- and the stamp is the fix.
 */
const MEASURED_AT = Date.UTC(2026, 7, 13, 21, 4, 11)

test('a process doing nothing reads as idle, and a busy one does not', async () => {
  // Two real processes rather than a stub, because the thing under test is whether `ps`
  // says what we think it says — which is exactly the assumption a stub would enshrine.
  const idle = spawn('sleep', ['30'], { stdio: 'ignore' })
  const busy = spawn('sh', ['-c', 'while :; do :; done'], { stdio: 'ignore' })
  try {
    // Let them age before measuring. `%cpu` is CPU time over ELAPSED time, so a process a
    // few milliseconds old reads as busy on its startup cost alone -- a freshly spawned
    // `sleep` measured 0.8% on a CI runner and failed a release. The production caller
    // samples a child that has been silent for minutes; this reproduces that precondition
    // rather than pretending it does not exist.
    await new Promise((r) => setTimeout(r, 1_500))
    const [i, b] = await Promise.all([
      sampleLiveness(idle.pid!, { samples: 3, everyMs: 250 }),
      sampleLiveness(busy.pid!, { samples: 3, everyMs: 250 }),
    ])
    assert.equal(i.presence, 'present')
    assert.equal(i.idle, true, `a sleeping process must read idle; saw ${i.samples}`)
    assert.equal(b.presence, 'present')
    assert.equal(b.idle, false, `a spinning process must not read idle; saw ${b.samples}`)
  } finally {
    idle.kill('SIGKILL')
    busy.kill('SIGKILL')
  }
})

test('a process that is gone is reported as gone, not as idle', async () => {
  // The distinction that matters at a pause: "not computing" and "not there" want different
  // answers, and collapsing them would recreate the ambiguity this exists to remove.
  const p = spawn('sleep', ['30'], { stdio: 'ignore' })
  const pid = p.pid!
  p.kill('SIGKILL')
  await new Promise((r) => setTimeout(r, 300))
  const l = await sampleLiveness(pid, { samples: 2, everyMs: 50 })
  assert.equal(l.presence, 'gone')
  assert.equal(l.idle, false, 'a dead process is not idle')
  assert.match(describeLiveness(l, 0), /is gone/)
})

test('the evidence line says what was measured, never what it means', async () => {
  // A child at 0% CPU may be waiting on a provider that stopped answering, so "idle" must
  // not read as "dead" — inventing a confident answer from a weak signal is the failure this
  // project keeps finding in its own diagnostics.
  const idle = describeLiveness(reading([0, 0, 0], { pid: 1 }), 0)
  assert.match(idle, /alive but not computing/)
  assert.match(idle, /Idle is not dead/)
  assert.match(idle, /nothing at all since the prompt/)

  // ...and a busy one names the consequence of continuing, which is the choice that cost a
  // real run.
  const busy = describeLiveness(reading([42.5], { pid: 2 }), 7)
  assert.match(busy, /still working/)
  assert.match(busy, /7 event\(s\) since the prompt/)
  assert.match(busy, /can join it instead of starting one/)
})

/**
 * The reading under test, spelled out rather than sampled, so the numbers are the point.
 *
 * `samples` is the TREE aggregate since #111, and with no descendants declared the tree is the
 * pid: `selfSamples` mirrors it, which is exactly what `sampleLiveness` produces for a child
 * that has not shelled out to anything.
 */
const reading = (samples: number[], over: Partial<ChildLiveness> = {}): ChildLiveness => {
  const base: ChildLiveness = {
    pid: 18255,
    presence: 'present',
    samples,
    selfSamples: samples,
    busiestDescendant: [],
    descendants: 0,
    workingDescendants: 0,
    idle: false,
    measuredAt: MEASURED_AT,
    ...over,
  }
  // `idle` derived by the rule `sampleLiveness` uses, unless a test states one deliberately. A
  // fixture that declared its own would let the classifier and the flag disagree in exactly the
  // place these tests exist to catch a disagreement.
  return over.idle !== undefined
    ? base
    : { ...base, idle: base.presence === 'present' && activitySamples(base).every((c) => c < IDLE_CPU_PERCENT) }
}

/** A child that is not there. Every field a gone reading has, in one place. */
const GONE: ChildLiveness = reading([], { pid: 1, presence: 'gone' })

test('the conservative idle rule is unchanged: one sample above the line is not idle', () => {
  // The asymmetry #83 explicitly keeps. A process between bursts of real work must not be
  // called idle, and a run was lost to the opposite mistake -- so the rule that decides
  // anything is untouched, and only what is SAID about the leftover case changed.
  assert.equal(readingOf(reading([0.3, 0.2, 2.9])), 'not_computing')
  assert.equal(readingOf(reading([0.3, 0.2, 3.0])), 'mixed', 'at the line is not below it')
  assert.equal(readingOf(reading([12.5, 15.0, 11.0])), 'working')
  assert.equal(readingOf(GONE), 'gone')
})

test('the sample from #83 is not asserted to be a live turn', () => {
  // The numbers verbatim from the report: a rejected model doing nothing at all, two samples
  // at rest and one burst, announced to the operator as "still working" — which read as a true
  // report of a false thing, and is the entire bug.
  const line = describeLiveness(reading([0.3, 0.2, 7.2]), 3)
  assert.doesNotMatch(line, /still working/, 'a mixed sample is not evidence of a turn in flight')
  assert.match(line, /is barely running/)
  // Still a measurement: the values that produced the reading are all there, unrounded away.
  assert.match(line, /cpu 0\.3%, 0\.2%, 7\.2%/)
  assert.match(line, /3 event\(s\) since the prompt was sent/)
  assert.match(line, /2 below 3% and 1 at or above/)
  // The event count as an INPUT rather than a trailing clause, which is the half of the issue
  // that is easy to drop: three events is what makes "not making progress" the likelier read.
  assert.match(line, /little output the likelier reading is a child making no progress/)
  // And it stops short of the opposite assertion. "Barely running" is not "stalled", and the
  // operator is the one who decides -- inventing a confident answer from a weak signal is the
  // failure this file exists to avoid, in either direction.
  assert.match(line, /not proof of a stall/)
  assert.match(line, /Continuing still sends into whatever produced the high sample/)
})

test('a mixed sample that is mostly busy, with output still arriving, reads the other way', () => {
  // Same reading, opposite lean. One gap in three samples on a child that has emitted plenty
  // is a turn between chunks, and flattening this into the same sentence as the case above
  // would trade one confident wrong answer for another.
  const line = describeLiveness(reading([14.0, 0.4, 11.0]), 40)
  assert.match(line, /is working in bursts/)
  assert.match(line, /1 below 3% and 2 at or above/)
  assert.match(line, /Output is still arriving, so the low samples read as gaps between bursts/)
  assert.doesNotMatch(line, /still working/, 'the confident phrase belongs to the all-high reading')
})

test('no output count is said to be no output count, and not to be zero', () => {
  // The `/continue` guard samples the child fresh and has no count to pair with it. It passed
  // `0`, which rendered as "nothing at all since the prompt was sent" -- a measurement nobody
  // took, and now an input to the reading rather than a clause beside it.
  const line = describeLiveness(reading([0.3, 0.2, 7.2]), undefined)
  assert.match(line, /no output count was taken with this reading/)
  assert.doesNotMatch(line, /nothing at all since the prompt/)
  assert.match(line, /No output count was taken here, so the split is all there is to read/)
  assert.doesNotMatch(line, /likelier reading/, 'no count is no basis for leaning either way')
})

test('widening the sample from #124 does not resolve it: eight samples say what three said', () => {
  // #124 asks a refusal that admits its evidence is thin to take another reading before
  // refusing. Two facts stand in front of that. The FIRST is in src/repl/session.test.ts --
  // since #117 a mixed reading with no turn open never reaches a refusal, so there is nothing
  // to widen. This is the SECOND: widening would not have changed the answer if it had.
  //
  // Both sets of numbers are the report's own. The refusal was written on 0.1%, 3.6%, 0.8%;
  // the operator then watched the same child for fifteen seconds and read 0.0 0.0 0.0 0.1 0.0,
  // with no descendants beyond a persistent MCP server.
  const REFUSED = [0.1, 3.6, 0.8]
  const OPERATOR = [0.0, 0.0, 0.0, 0.1, 0.0]
  assert.equal(readingOf(reading(REFUSED)), 'mixed', 'one sample at or above the line is not idle')
  // The widening the issue asks for: another reading, ADDED to the one already in hand. The
  // 3.6% is still in the set and `not_computing` is every sample below the line, so eight
  // samples classify exactly as three did. The precision bought cannot be spent.
  const widened = reading([...REFUSED, ...OPERATOR])
  assert.equal(readingOf(widened), 'mixed')
  // Same sentence, longer split -- which is what makes this a durable falsifier rather than an
  // argument: the only thing widening changes is the count in the prose.
  const line = describeLiveness(widened, undefined)
  assert.match(line, /is barely running/)
  assert.match(line, /7 below 3% and 1 at or above/)
  assert.match(line, /cpu 0\.1%, 3\.6%, 0\.8%, 0\.0%, 0\.0%, 0\.0%, 0\.1%, 0\.0%/)
  // The one route that WOULD have changed the answer, named rather than left for someone to
  // find: a second reading that REPLACES the first reads `not_computing`. That is a discard,
  // not a widening, and discarding the sample that saw CPU is the #83 asymmetry run backwards
  // -- a process between bursts of real work is indistinguishable from a finished one that
  // twitched, and calling the first idle is the mistake that costs a run.
  assert.equal(readingOf(reading(OPERATOR)), 'not_computing')
})

test('every reading says when it was measured, including the one that found nothing', () => {
  // The half of #101 that stands on its own. An operator can discount a measurement they can
  // see the age of; they cannot discount one that looks current, and every line in this file
  // used to look current forever.
  const stamp = '2026-08-13T21:04:11Z'
  for (const line of [
    describeLiveness(reading([0.1, 0.2, 0.1]), 0),
    describeLiveness(reading([12.5, 15.0, 11.0]), 40),
    describeLiveness(reading([0.3, 0.2, 7.2]), 3),
    describeLiveness(GONE, 3),
  ]) {
    assert.match(line, new RegExp(`Measured ${stamp}`), `no measurement time on: ${line}`)
  }
  // Seconds, not milliseconds: `ps` does not resolve finer, and three digits that mean nothing
  // are three digits a reader has to decide to ignore.
  assert.doesNotMatch(describeLiveness(reading([0.1]), 0), /\.\d{3}Z/)
})

test('a refreshed reading says so, and a reading that has stopped refreshing says that instead', () => {
  // The bound is only safe because reaching it is visible. A refresher that went quiet at its
  // limit would leave a number that looks live and is not, which is the defect this whole
  // change is about, one turn of the screw later.
  const fresh = describeLiveness(reading([12.5, 15.0, 11.0]), 40, { count: 0 })
  assert.match(fresh, /re-measured while the pause lasts/)
  assert.doesNotMatch(fresh, /no longer updates/)

  const running = describeLiveness(reading([12.5, 15.0, 11.0]), 40, { count: 7 })
  assert.match(running, /re-measured 7 time\(s\) since the pause was raised/)
  assert.doesNotMatch(running, /no longer updates/)

  const done = describeLiveness(reading([12.5, 15.0, 11.0]), 40, {
    count: 60,
    final: 're-measuring has reached its limit of 60',
  })
  assert.match(done, /re-measured 60 time\(s\)/)
  assert.match(done, /re-measuring has reached its limit of 60/)
  assert.match(done, /no longer updates and only ages from here/)

  // And no refresher at all is SILENT about refreshing rather than claiming zero. The
  // `/continue` guard samples once on demand and has no loop behind it; telling the operator it
  // has been re-measured zero times would promise updates nothing is going to deliver.
  const once = describeLiveness(reading([12.5, 15.0, 11.0]), undefined)
  assert.doesNotMatch(once, /re-measured/)
  assert.match(once, /Measured 2026-08-13T21:04:11Z\.$/)
})

test('the pause menu offers `wait` on every reading that saw CPU, mixed included', () => {
  // Driven through `describeLiveness` rather than against the phrases, because the relay reads
  // the operator's own evidence line (`reportsChildOnCpu` at the `wait` option in relay.ts) and
  // a phrase that drifted apart from the matcher would take the non-destructive option off the
  // menu silently -- in the mixed case, which is where waiting is worth the most.
  for (const samples of [[12.5, 15.0], [0.3, 0.2, 7.2], [14.0, 0.4, 11.0]]) {
    const line = describeLiveness(reading(samples), 3)
    assert.equal(reportsChildOnCpu(line), true, `must offer wait for ${samples}`)
  }
  assert.equal(reportsChildOnCpu(describeLiveness(reading([0.1, 0.2]), 3)), false, 'idle offers no wait')
  assert.equal(
    reportsChildOnCpu(describeLiveness(GONE, 3)),
    false,
    'a child that is gone is not waited for',
  )
})

/**
 * The bound on one precondition poll. `waitFor` cannot fire while a synchronous read holds the
 * event loop, so a hung `pgrep` or `ps` has to be cut off from inside. SIGKILL for the reason
 * `PS_TIMEOUT_MS` gives. A read cut off here is "not yet", and `waitFor` decides when that is never.
 */
const POLL_READ = { encoding: 'utf8', timeout: 1_000, killSignal: 'SIGKILL' } as const

/** Whether a poll was killed at its own timeout, as opposed to failing some other way. */
const timedOut = (r: { error?: Error | undefined }): boolean =>
  (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT'

/** The direct children of `pid`, by `pgrep` -- deliberately not by the walk under test. */
function childPidsOf(pid: number): number[] {
  const r = spawnSync('pgrep', ['-P', String(pid)], POLL_READ)
  if (r.status === 1 || timedOut(r)) return []
  assert.equal(r.status, 0, `pgrep -P ${pid} failed: ${r.error ?? r.stderr}`)
  return r.stdout.split('\n').filter(Boolean).map(Number)
}

/** One pid's own %cpu, or NaN if `ps` did not give one. */
function ownCpu(pid: number): number {
  const r = spawnSync('ps', ['-o', '%cpu=', '-p', String(pid)], {
    ...POLL_READ,
    env: { ...process.env, LC_ALL: 'C' },
  })
  return r.status === 0 ? Number.parseFloat(r.stdout) : NaN
}

/**
 * A quiet parent in front of a spinning descendant, with real processes.
 *
 * The whole of #111 in one shape: `sh` waiting on a background `sh` that is burning a core is
 * what a seat that shelled out to `go test` looks like from the process table, and the reading
 * this file used to take was of the waiting one. Two real processes rather than a stub, for the
 * same reason the idle/busy test above uses them -- the thing under test is whether the walk
 * finds the grandchild `ps` actually reports, which is exactly what a stub would assume.
 */
test('a quiet parent with a working descendant is reported as working, not as idle', async () => {
  // Detached so the spinner is in its own process group and can be killed with it. It also puts
  // the parent in a new session -- which this comment used to call the case `ps -Ao` was chosen
  // for, on the grounds that `-axo` could omit a session leader. It cannot: Linux's bare `-a`
  // drops them and `-ax` restores them (#240). The session leader is still worth constructing
  // here, because it is the shape the measurement runs against; it just is not evidence for the
  // flag.
  const parent = spawn('sh', ['-c', 'sh -c "while :; do :; done" & wait'], {
    stdio: 'ignore',
    detached: true,
  })
  const pid = parent.pid!
  try {
    // The two preconditions, waited for rather than slept towards (#460). Neither goes through
    // the production walk: if the spinner exists and the walk does not find it, that has to
    // fail below as a finding rather than here as a timeout.
    await waitFor(() => childPidsOf(pid).length > 0, {
      within: 10_000,
      describe: `the spinner's pid to appear under parent pid ${pid}`,
    })
    // The parent's startup cost is measured against a very short elapsed time, as the first
    // test in this file explains. It does nothing but wait from here, so once quiet it stays so.
    await waitFor(() => ownCpu(pid) < IDLE_CPU_PERCENT, {
      within: 10_000,
      describe: `the waiting parent pid ${pid} to read below ${IDLE_CPU_PERCENT}% cpu`,
    })
    const l = await sampleLiveness(pid, { samples: 3, everyMs: 250 })
    assert.equal(l.presence, 'present')
    assert.ok(
      l.selfSamples.every((c) => c < 3),
      `the parent itself must read quiet, which is the premise of the bug; saw ${l.selfSamples}`,
    )
    assert.ok(l.descendants >= 1, `the walk must find the spinner; saw ${l.descendants} descendant(s)`)
    assert.ok(
      l.workingDescendants >= 1,
      `the spinner must count as working; saw ${l.workingDescendants} of ${l.descendants}`,
    )
    // NOT asserted: that every sample is high, or that the reading is exactly `working`. A
    // spinner the scheduler has barely run reads 0 in the first snapshot, and `mixed` is then
    // the correct reading of it. That shape is pinned with fixed numbers in the next test.
    assert.equal(l.idle, false, 'a seat with a busy grandchild is not an idle seat')
    // And the operator's line leads with the fact they were running `pgrep` to get.
    const line = describeLiveness(l, 3)
    assert.match(line, /child pid \d+ quiet, \d+ descendants? working \(cpu /)
    assert.doesNotMatch(line, /is barely running/, 'the old line was true about the wrong process')
    assert.equal(reportsChildOnCpu(line), true, 'a busy tree must still offer `wait`')
  } finally {
    // The group, not the pid: killing the waiting parent leaves the spinner running forever.
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      parent.kill('SIGKILL')
    }
  }
})

test('the gap from #460 is mixed, not idle, and still offers `wait`', () => {
  // The numbers verbatim from the CI failure, fixed here so that no scheduler has to produce them.
  const GAP = [0, 82.3, 86.1]

  // As it was reported: a quiet parent, with the spinner missing from or at zero in the first
  // snapshot. The HEAD is the descendant phrase, so this half says nothing about `bursts`.
  const shelledOut = reading(GAP, {
    selfSamples: [0, 0, 0],
    busiestDescendant: GAP,
    descendants: 1,
    workingDescendants: 1,
  })
  assert.equal(readingOf(shelledOut), 'mixed')
  assert.equal(shelledOut.idle, false)
  const led = describeLiveness(shelledOut, 3)
  assert.match(led, /quiet, 1 descendant working \(cpu /)
  assert.match(led, /1 below 3% and 2 at or above/)
  assert.equal(reportsChildOnCpu(led), true, 'a gap in the descendant must not take `wait` away')

  // The same gap on the pid itself, which is the shape that IS worded as bursts.
  const own = reading(GAP)
  assert.equal(readingOf(own), 'mixed')
  assert.equal(own.idle, false)
  const bursts = describeLiveness(own, 3)
  assert.match(bursts, /is working in bursts \(cpu /)
  assert.equal(reportsChildOnCpu(bursts), true, 'a gap in the pid must not take `wait` away')
})

test('the walk reaches a grandchild, and a table that appears to loop does not loop it', () => {
  // Depth is the part a one-level check would get wrong: `claude` -> `bash` -> `go test` -> `z3`
  // is four deep, and only the last of them is doing anything.
  const rows = parseProcessTable(['100 1 0.2', '200 100 0.1', '300 200 97.4', '400 1 55.0'].join('\n'))
  const t = treeSnapshotOf(rows, 100)!
  assert.equal(t.self, 0.2)
  assert.equal(t.tree, 97.7, 'the grandchild is in the aggregate; the unrelated pid 400 is not')
  assert.equal(t.descendants, 2)
  assert.equal(t.working, 1, 'the idle intermediate shell is a descendant, not a working one')

  // `ps` reads its rows at slightly different instants, so a table can describe a cycle that was
  // never true. A walk with no memory would follow it until the process ran out of stack.
  const looped = parseProcessTable(['100 300 0.1', '200 100 0.1', '300 200 0.1'].join('\n'))
  const c = treeSnapshotOf(looped, 100)!
  assert.equal(c.descendants, 2)
  assert.equal(c.tree, 0.3)

  assert.equal(treeSnapshotOf(rows, 999), undefined, 'a pid the table does not contain is gone')
})

test('a row that does not parse is dropped rather than counted as zero', () => {
  // A dropped row loses a process from the aggregate; a defaulted one puts a number nobody
  // measured into it. `ps` runs under LC_ALL=C so the decimal-comma case below cannot arise
  // from a differently-configured runner -- this pins what happens if it ever does.
  const rows = parseProcessTable(['100 1 0.5', '  ', 'nonsense', '200 100 0,5', '300 100 1.5'].join('\n'))
  assert.deepEqual(
    rows.map((r) => r.pid),
    [100, 300],
  )
  assert.equal(treeSnapshotOf(rows, 100)!.tree, 2)
})

/** A parent that has shelled out: quiet itself, with the work one level down. */
const SHELLED_OUT: ChildLiveness = reading([98.5, 99.1, 98.8], {
  selfSamples: [0.4, 0.2, 0.3],
  busiestDescendant: [98.1, 98.9, 98.5],
  descendants: 1,
  workingDescendants: 1,
})

test('the evidence leads with the descendant, and prints both halves of the measurement', () => {
  const line = describeLiveness(SHELLED_OUT, 3)
  // The sentence the issue asks for, in as many words.
  assert.match(line, /child pid 18255 quiet, 1 descendant working/)
  // Both numbers, because the operator's next move is to go and look at one of these processes
  // and they need to know which. Neither is rounded away.
  assert.match(line, /\(cpu 0\.4%, 0\.2%, 0\.3% self; 98\.5%, 99\.1%, 98\.8% tree\)/)
  assert.match(line, /3 event\(s\) since the prompt was sent/)
  assert.match(line, /Continuing sends into a live turn/)
  assert.doesNotMatch(line, /alive but not computing/)
  assert.doesNotMatch(line, /is barely running/)

  // Plural agrees, and the matcher agrees with the builder -- the coupling `reportsChildOnCpu`
  // exists to hold, now that the head has a number in it and cannot be matched by `includes`.
  const many = describeLiveness({ ...SHELLED_OUT, workingDescendants: 4, descendants: 9 }, 3)
  assert.match(many, /quiet, 4 descendants working/)
  for (const line of [describeLiveness(SHELLED_OUT, 3), many]) {
    assert.equal(reportsChildOnCpu(line), true, `must offer wait for: ${line}`)
  }
})

test('a reading with no descendants says nothing about descendants', () => {
  // The head of every pre-#111 line is byte-identical, which is what keeps the #83 and #101
  // assertions above meaningful -- and a `0.3% self; 0.3% tree` clause would spend words on a
  // distinction that does not exist when the tree is one process.
  const line = describeLiveness(reading([0.3, 0.2, 7.2]), 3)
  assert.match(line, /\(cpu 0\.3%, 0\.2%, 7\.2%\)/)
  assert.doesNotMatch(line, /self;/)
  assert.doesNotMatch(line, /descendant/)
})

test('descendants that exist and do nothing are reported as exactly that', () => {
  // The falsifier for the `pgrep` workaround the issue quotes: on the machine this was written
  // on, ten idle `sinesync mcp start` helpers sit under long-lived parents at 0.0%. "Has
  // descendants" would call every one of those a working child, so the count of descendants
  // that EXIST is never allowed to stand in for the count that is computing.
  const helpers = reading([0.6, 0.4, 0.5], {
    selfSamples: [0.2, 0.1, 0.2],
    descendants: 10,
    workingDescendants: 0,
  })
  const line = describeLiveness(helpers, 2)
  assert.equal(readingOf(helpers), 'not_computing')
  assert.match(line, /is alive but not computing/)
  assert.match(line, /10 descendant\(s\) exist and none of them is computing/)
  assert.match(line, /not evidence of work, only a place work could be/)
  assert.doesNotMatch(line, /descendant working/)
  assert.equal(reportsChildOnCpu(line), false, 'idle helpers are not something to wait for')
})

test('a quiet tree that is still producing output says so instead of reading as an idle seat', () => {
  // The case the aggregate cannot explain and must not paper over: nothing on the CPU anywhere
  // in the tree, and events still arriving. That is a turn generating at the provider, and
  // "alive but not computing" on its own invites the operator to treat it as a free seat.
  const generating = reading([0.4, 0.3, 0.4], {
    selfSamples: [0.2, 0.2, 0.3],
    descendants: 2,
    workingDescendants: 0,
  })
  const line = describeLiveness(generating, 40)
  assert.match(line, /is alive but not computing/)
  assert.match(line, /Nothing in this tree is computing — not the pid and not one of its 2 descendant\(s\)/)
  assert.match(line, /40 event\(s\) have arrived since the prompt was sent/)
  assert.match(line, /generating at the provider, not a seat with nothing to do/)
  // And it is said once. The "descendants exist and none is computing" note says the same thing
  // at less length, so it stands down here rather than reading as a second finding.
  assert.doesNotMatch(line, /exist and none of them is computing/)

  // With no descendants at all the same sentence still holds, and says which it is.
  const bare = describeLiveness(reading([0.1, 0.2, 0.1]), 40)
  assert.match(bare, /not the pid and it has no descendants/)

  // And it is not claimed where there is no output to claim it about. Near-silence with a quiet
  // tree is the ordinary idle reading, and inventing a provider turn under it would be the same
  // confident-answer-from-a-weak-signal this file exists to avoid, pointed the other way.
  const quiet = describeLiveness(reading([0.1, 0.2, 0.1]), 0)
  assert.doesNotMatch(quiet, /Nothing in this tree is computing/)
  assert.match(quiet, /nothing at all since the prompt was sent/)
})

test('a wide tree of idle helpers is not work, however far the aggregate sums past the line', () => {
  // The regression for the shape the first cut of #111 got wrong. `IDLE_CPU_PERCENT` is drawn
  // against ONE process, so a sum over enough of them crosses it on process count alone: the
  // widest all-idle tree measured on a real 498-process table was 2.4% over 19 descendants, and
  // this is that tree with a few more helpers under it. Classifying on the sum reported
  // `working` on the same line that says nothing in the tree is computing.
  const helpers = reading([4.9, 4.8, 5.0], {
    selfSamples: [0.1, 0.1, 0.1],
    busiestDescendant: [0.3, 0.2, 0.3],
    descendants: 24,
    workingDescendants: 0,
  })
  assert.ok(
    helpers.samples.every((c) => c >= IDLE_CPU_PERCENT),
    'the premise: the aggregate is above the line throughout',
  )
  assert.deepEqual(activitySamples(helpers), [0.3, 0.2, 0.3], 'the busiest single process is what is judged')
  assert.equal(readingOf(helpers), 'not_computing')
  assert.equal(helpers.idle, true, 'a seat where nothing is computing is idle, whatever the sum is')

  const line = describeLiveness(helpers, 2)
  assert.match(line, /is alive but not computing/)
  assert.doesNotMatch(line, /working/, 'nothing here is working, and the line must not say it is')
  assert.equal(reportsChildOnCpu(line), false, '`wait` is not offered for a tree with nothing in it')
  // And the sum is not hidden to make the reading tidy -- an operator who runs `ps` will see
  // 4.9% and needs the line to have accounted for it.
  assert.match(line, /The tree totals 5\.0% across 24 descendant\(s\) with no single process at 3%/)
  assert.match(line, /process count, not work/)
  // Once, like the generating case: this sentence names the descendants and what they were not
  // doing, so the shorter note beside it would read as a second finding about the same fact.
  assert.doesNotMatch(line, /exist and none of them is computing/)
})

test('one busy descendant is still working, which is the case the count-based rule must not lose', () => {
  // The other side of the rule above: dropping the aggregate as a threshold must not drop #111
  // itself. One process over the line anywhere in the tree is work.
  assert.equal(readingOf(SHELLED_OUT), 'working')
  assert.equal(SHELLED_OUT.idle, false)
  assert.equal(reportsChildOnCpu(describeLiveness(SHELLED_OUT, 3)), true)

  // And a descendant that crosses in only one snapshot of three is `mixed`, exactly as a parent
  // that twitched once is -- which is why the busiest descendant is kept per snapshot rather
  // than collapsed into the `workingDescendants` count.
  const intermittent = reading([0.4, 44.0, 0.5], {
    selfSamples: [0.2, 0.2, 0.3],
    busiestDescendant: [0.2, 43.8, 0.2],
    descendants: 4,
    workingDescendants: 1,
  })
  assert.equal(readingOf(intermittent), 'mixed')
  assert.match(describeLiveness(intermittent, 2), /2 below 3% and 1 at or above/)
})

test('a `ps` that hangs is killed at its timeout, and a whole reading stays under its worst case', async (t) => {
  // In its own process, on purpose. The reads are `execFileSync`, which holds the event loop of
  // whatever process makes them; a hang in THIS process would hang the test runner rather than
  // fail a test, and the bound under test is exactly the one that decides which of those
  // happens. The child does the reading with a fake `ps` first on PATH that ignores SIGTERM and
  // outlives every bound here -- so the only way it returns in time is `SIGKILL` at
  // `PS_TIMEOUT_MS` -- and prints what it measured; this process holds a hard timeout on the
  // child and reads the numbers back.
  const dir = tempDir(t, 'conclave-hung-ps')
  const bin = join(dir, 'bin')
  execFileSync('mkdir', ['-p', bin])
  // ONE process, owning no child. The first fixture was `sh` running `sleep 60`: `SIGKILL` took
  // the shell and left the sleep orphaned on init with the ignored-TERM disposition it had
  // inherited across exec, so every run of this test left four `sleep 60` behind (the advisor
  // caught one live). So the fake is a node script that ignores SIGTERM itself and spawns
  // nothing, reached through `exec` so the wrapper shell is replaced rather than parenting it.
  // The wrapper records `$$` before the `exec` -- the same pid the node process inherits --
  // so the assertion at the end can say every one of them is gone, and the count is taken
  // the moment `ps` is invoked rather than after node has booted.
  const pids = join(dir, 'pids')
  const fake = join(dir, 'fake-ps.cjs')
  writeFileSync(
    fake,
    `process.on('SIGTERM', () => {})\n` +
      // Exits on its own after this, ignoring only TERM. Longer than the parent's 15s bound
      // below, so a build with the kill mutated out still fails rather than squeaks through;
      // short, so what such a build leaves behind is gone in half a minute.
      `setTimeout(() => {}, 30_000)\n`,
  )
  writeFileSync(
    join(bin, 'ps'),
    `#!/bin/sh\n` +
      `echo $$ >> ${JSON.stringify(pids)}\n` +
      `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fake)}\n`,
  )
  chmodSync(join(bin, 'ps'), 0o755)
  const script = join(dir, 'read.ts')
  writeFileSync(
    script,
    `import { sampleLiveness } from '${new URL('./liveness.ts', import.meta.url).href}'\n` +
      `const began = Date.now()\n` +
      `const l = await sampleLiveness(process.pid, { samples: 2, everyMs: 50 })\n` +
      `console.log(JSON.stringify({ elapsed: Date.now() - began, reading: l }))\n`,
  )
  const out = execFileSync(process.execPath, [script], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` },
    // Well above the reading's worst case and well below forever: with the per-read timeout
    // gone the child never returns, and this is what turns that into a failure.
    timeout: 15_000,
  })
  const r = JSON.parse(out.trim()) as { elapsed: number; reading: ChildLiveness }
  // Two snapshots, each making both reads (the table, then the self-only fallback when it
  // failed), each killed at the timeout: the floor is what proves the reads were attempted and
  // cut off, rather than skipped.
  const floor = 2 * (2 * PS_TIMEOUT_MS)
  assert.ok(r.elapsed >= floor - 100, `the reads must have run to their timeouts; ${r.elapsed}ms < ${floor}ms`)
  // And the ceiling on the whole: the same arithmetic as `SAMPLE_WORST_CASE_MS`, for this
  // sample count and gap, plus process slack. The default-shape constant is checked against
  // the relay's ceiling in `src/relay/turnBoundaryLiveness.test.ts`.
  const worst = 2 * (2 * PS_TIMEOUT_MS) + 1 * 50
  assert.ok(r.elapsed < worst + 1_500, `a reading took ${r.elapsed}ms against a ${worst}ms worst case`)
  assert.ok(worst <= SAMPLE_WORST_CASE_MS, 'the smaller shape is inside the published worst case')
  // No reading is the honest outcome of no `ps`: nothing was measured, so nothing is claimed --
  // and in particular the child is NOT called gone (#323). The pid under measurement was the
  // reading process itself, which was demonstrably running; "gone" would have been a confident
  // claim about a live child on the strength of a `ps` that never answered.
  const unmeasured = r.reading
  assert.equal(unmeasured.presence, 'unmeasured')
  assert.deepEqual(unmeasured.samples, [])
  assert.equal(unmeasured.idle, false, 'nothing was measured, so nothing is idle')
  assert.equal(readingOf(unmeasured), 'unmeasured')
  const unmeasuredLine = describeLiveness(unmeasured, 0)
  assert.match(unmeasuredLine, /could not be measured; the process table could not be read/)
  assert.doesNotMatch(unmeasuredLine, /is gone/)
  assert.doesNotMatch(unmeasuredLine, /exited without a terminal signal/)
  assert.equal(reportsChildOnCpu(unmeasuredLine), false, 'no CPU was seen, so none is reported')
  // Against a pid that really is gone, read with the real `ps` in THIS process: the same shape
  // of record -- no samples, not idle -- and every observable that distinguishes the two says
  // so. This is the pair the boolean collapsed, and it is asserted as a pair so that collapsing
  // it again fails here rather than in a pause.
  const dead = spawn('sleep', ['30'], { stdio: 'ignore' })
  const deadPid = dead.pid!
  dead.kill('SIGKILL')
  // The exit EVENT, not a wait long enough to hope for one. `processTable` reads `ps -Ao`, which
  // lists zombies: a killed child that has not been reaped yet is still in the table, so the
  // reading is `present` and this block fails. Node reaps before it emits `exit`, so awaiting it
  // puts "out of the table" under the assertion by construction rather than by a duration. The
  // 300ms sleep this replaces was the whole of #334. Note what it is NOT sensitive to: with the
  // kill removed this still passes, 30s later, because the assertion is about how a gone pid
  // reads and not about what made it gone.
  await once(dead, 'exit')
  const gone = await sampleLiveness(deadPid, { samples: 2, everyMs: 50 })
  assert.equal(gone.presence, 'gone')
  assert.deepEqual(gone.samples, [])
  assert.equal(readingOf(gone), 'gone')
  const goneLine = describeLiveness(gone, 0)
  assert.match(goneLine, /is gone; the CLI exited without a terminal signal/)
  assert.doesNotMatch(goneLine, /could not be measured/)
  assert.notEqual(unmeasured.presence, gone.presence, 'the fact itself must differ')
  assert.notEqual(readingOf(unmeasured), readingOf(gone), 'and the reading built from it')
  assert.notEqual(
    unmeasuredLine.replace(/child pid \d+/, 'child pid N'),
    goneLine.replace(/child pid \d+/, 'child pid N'),
    'and the sentence the operator reads, beyond the pid in it',
  )
  // Every fake `ps` that ran is dead. Four of them -- both reads, both snapshots -- and each
  // was killed rather than left; `kill(pid, 0)` throws ESRCH for a pid that is gone, and a
  // fixture that leaked would fail here rather than on the next `pgrep` somebody runs by hand.
  const ran = readFileSync(pids, 'utf8').trim().split('\n').map(Number)
  assert.equal(ran.length, 4, `four reads, four fake ps processes; saw ${ran.length}`)
  for (const pid of ran) {
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `fake ps ${pid} is still running`)
  }
})
