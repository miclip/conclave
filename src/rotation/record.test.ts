/**
 * The mechanical half of a handoff, and the grading of what changed.
 *
 *   node --test src/rotation/record.test.ts
 */

import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { tempDir } from '../testkit/tempDir.ts'
import { blocking, capture, compare, runCheck, type CheckResult, type RepoRecord } from './record.ts'

function repo(t: TestContext): string {
  const dir = tempDir(t, 'conclave-record')
  execFileSync('git', ['init', '-q'], { cwd: dir })
  writeFileSync(join(dir, 'work.ts'), 'export const answer = 42\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: dir })
  return dir
}

const OPTS = (root: string) => ({ root, files: ['work.ts'], checks: ['exit 0'], checkTimeoutMs: 30_000 })

test('a capture records HEAD, the named files and the check results', (t) => {
  const dir = repo(t)
  const r = capture(OPTS(dir))
  assert.equal(r.head?.length, 40)
  assert.equal(r.files.length, 1)
  assert.ok(r.files[0]!.digest, 'an existing file must have a digest')
  assert.equal(r.checks[0]!.exitCode, 0)
})

test('an absent file is recorded as absent rather than skipped', (t) => {
  // The distinction matters at compare time: a file appearing between handoff and
  // acceptance is a divergence, and it can only be seen if absence was recorded.
  const dir = repo(t)
  const r = capture({ ...OPTS(dir), files: ['nope.ts'] })
  assert.deepEqual(r.files, [{ path: 'nope.ts', digest: null }])
})

test('a record compared against itself diverges in nothing', (t) => {
  const dir = repo(t)
  const r = capture(OPTS(dir))
  assert.deepEqual(compare(r, r), [])
})

test('a moved HEAD blocks the transfer', (t) => {
  const dir = repo(t)
  const before = capture(OPTS(dir))
  writeFileSync(join(dir, 'work.ts'), 'export const answer = 43\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'more'], { cwd: dir })

  const ds = compare(before, capture(OPTS(dir)))
  assert.ok(ds.some((d) => d.kind === 'head_moved' && d.severity === 'blocking'))
  assert.ok(ds.some((d) => d.kind === 'file_changed' && d.severity === 'blocking'))
})

test('a changed file named by the handoff blocks the transfer', (t) => {
  const dir = repo(t)
  const before = capture(OPTS(dir))
  writeFileSync(join(dir, 'work.ts'), 'export const answer = 0\n')

  const ds = compare(before, capture(OPTS(dir)))
  const changed = ds.find((d) => d.kind === 'file_changed')
  assert.ok(changed)
  assert.equal(changed.severity, 'blocking')
  assert.ok(changed.detail.includes('work.ts'))
})

test('a file appearing or vanishing is distinguished from one merely edited', (t) => {
  const dir = repo(t)
  const before = capture({ ...OPTS(dir), files: ['later.ts'] })
  writeFileSync(join(dir, 'later.ts'), 'export const x = 1\n')

  const ds = compare(before, capture({ ...OPTS(dir), files: ['later.ts'] }))
  assert.equal(ds.find((d) => d.kind === 'file_appeared')?.severity, 'blocking')
})

test('an unrelated dirty path is advisory, because the human shares this tree', (t) => {
  // Blocking here would make rotation depend on the operator sitting still, which is not
  // a property the design is willing to require.
  const dir = repo(t)
  const before = capture(OPTS(dir))
  writeFileSync(join(dir, 'operator-notes.md'), 'thinking out loud\n')

  const ds = compare(before, capture(OPTS(dir)))
  assert.deepEqual(blocking(ds), [])
  const tree = ds.find((d) => d.kind === 'tree_changed')
  assert.ok(tree)
  assert.ok(tree.detail.includes('operator-notes.md'))
})

test('a check whose exit code changed blocks; output alone is advisory', (t) => {
  const dir = repo(t)
  const before = capture({ ...OPTS(dir), checks: ['exit 0'] })

  // Same command string, different result. Simulated by rewriting the recorded exit code,
  // because the point under test is the comparison, not the shell.
  const flipped = { ...before, checks: [{ ...before.checks[0]!, exitCode: 1, ending: { kind: 'exited' as const, code: 1 } }] }
  const ds = compare(flipped, before)
  assert.equal(ds.find((d) => d.kind === 'check_exit_changed')?.severity, 'blocking')

  const noisy = { ...before, checks: [{ ...before.checks[0]!, outputDigest: 'different' }] }
  const soft = compare(noisy, before)
  assert.deepEqual(blocking(soft), [])
  assert.equal(soft.find((d) => d.kind === 'check_output_changed')?.severity, 'advisory')
})

test('a recorded check that was not re-run blocks rather than passing by omission', (t) => {
  const dir = repo(t)
  const before = capture({ ...OPTS(dir), checks: ['exit 0'] })
  const observed = { ...before, checks: [] }
  const ds = compare(before, observed)
  assert.equal(ds.find((d) => d.kind === 'check_missing')?.severity, 'blocking')
})

test('output digests ignore durations, so a slower run is not a divergence', (t) => {
  const dir = repo(t)
  const fast = runCheck(dir, 'echo "ok in 12ms"', 30_000)
  const slow = runCheck(dir, 'echo "ok in 4823ms"', 30_000)
  assert.equal(fast.outputDigest, slow.outputDigest)
})

test('a command that cannot run has no exit code, rather than a plausible one', (t) => {
  // Recording 0 or 1 for an unrunnable check would let it compare equal to a pass or a
  // fail, which is the one thing a verification record must never do.
  const dir = repo(t)
  const r = runCheck(dir, 'sleep 5', 150)
  assert.equal(r.exitCode, null)
})

/** `exitCode` is asserted beside `ending` because it is what makes the second field necessary. */
const ENDINGS = [
  { name: 'exit 0', command: 'exit 0', limitMs: 30_000, exitCode: 0, ending: { kind: 'exited', code: 0 } },
  { name: 'nonzero exit', command: 'exit 3', limitMs: 30_000, exitCode: 3, ending: { kind: 'exited', code: 3 } },
  { name: 'timeout', command: 'exec sleep 60', limitMs: 500, exitCode: null, ending: { kind: 'timed_out', limitMs: 500 } },
  {
    name: 'timeout whose command traps SIGTERM and exits 0',
    command: "trap 'exit 0' TERM; while :; do sleep 0.05; done",
    limitMs: 1_500,
    exitCode: 0,
    ending: { kind: 'timed_out', limitMs: 1_500 },
  },
  { name: 'signal', command: 'kill -KILL $$', limitMs: 30_000, exitCode: null, ending: { kind: 'signalled', signal: 'SIGKILL' } },
  {
    name: 'output overflow',
    command: 'exec yes',
    limitMs: 30_000,
    exitCode: null,
    ending: { kind: 'output_overflow', limitBytes: 32 * 1024 * 1024 },
  },
] as const

for (const c of ENDINGS) {
  test(`a check records how it ended: ${c.name}`, (t) => {
    const r = runCheck(tempDir(t, 'conclave-record'), c.command, c.limitMs)
    assert.deepEqual(r.ending, c.ending)
    assert.equal(r.exitCode, c.exitCode)
  })
}

test('a check records how it ended: a cwd that does not exist is a launch failure', (t) => {
  const r = runCheck(join(tempDir(t, 'conclave-record'), 'gone'), 'exit 0', 30_000)
  assert.equal(r.ending?.kind, 'not_launched')
  assert.match(r.ending?.kind === 'not_launched' ? r.ending.message : '', /ENOENT/)
  assert.equal(r.exitCode, null)
})

/** A record holding only this check, so any divergence is about the check. */
function holding(check: CheckResult): RepoRecord {
  return { root: '/r', head: 'h', branch: 'b', dirty: [], files: [], checks: [check], at: 0 }
}

const ended = (ending: NonNullable<CheckResult['ending']>, exitCode: number | null): CheckResult => ({
  command: 'npm test',
  relevance: 'required',
  exitCode,
  ending,
  outputDigest: 'same',
  durationMs: 1,
})

/** As it comes back from disk when written before `ending` existed. */
function legacy(check: CheckResult): CheckResult {
  const { ending: _, ...old } = check
  const back = JSON.parse(JSON.stringify(old)) as CheckResult
  assert.equal('ending' in back, false)
  return back
}

function assertOneBlock(was: CheckResult, now: CheckResult, says: string): void {
  const ds = compare(holding(was), holding(now))
  assert.deepEqual(ds.map((d) => [d.severity, d.kind]), [['blocking', 'check_exit_changed']])
  assert.ok(ds[0]!.detail.endsWith(says), ds[0]!.detail)
}

const PASS = ended({ kind: 'exited', code: 0 }, 0)

test('two captures that both timed out do not reproduce each other', (t) => {
  const dir = repo(t)
  const take = () => capture({ root: dir, files: [], checks: ['exec sleep 60'], checkTimeoutMs: 500 })
  const ds = compare(take(), take())
  assert.deepEqual(ds.map((d) => [d.severity, d.kind]), [['blocking', 'check_exit_changed']])
  assert.match(ds[0]!.detail, /at handoff, timed out at its 500 ms limit; now, timed out at its 500 ms limit$/)
})

// Each against itself, then against a pass in both directions. The trap case carries exitCode 0,
// so comparing statuses calls it a match for the pass.
const NOT_EXITS = [
  { name: 'a timeout', check: ended({ kind: 'timed_out', limitMs: 500 }, null), says: 'timed out at its 500 ms limit' },
  { name: 'a timeout that exited 0', check: ended({ kind: 'timed_out', limitMs: 500 }, 0), says: 'timed out at its 500 ms limit' },
  { name: 'a signal', check: ended({ kind: 'signalled', signal: 'SIGKILL' }, null), says: 'was killed by SIGKILL' },
  { name: 'a launch failure', check: ended({ kind: 'not_launched', message: 'ENOENT' }, null), says: 'could not be launched (ENOENT)' },
  { name: 'an output overflow', check: ended({ kind: 'output_overflow', limitBytes: 9 }, null), says: 'was stopped for printing more than 9 bytes' },
  {
    name: 'a runner that stalled before the check started',
    check: ended({ kind: 'runner_stalled', phase: 'startup', limitMs: 9 }, null),
    says: 'has no result because its runner stalled: it did not report within 9 ms that the check had started, and was killed',
  },
  {
    name: 'a runner that stalled after the check started',
    check: ended({ kind: 'runner_stalled', phase: 'check', limitMs: 9 }, null),
    says: 'has no result because its runner stalled: it did not report within 9 ms of the check starting how it ended, and was killed',
  },
  {
    name: 'a runner that died before naming its group',
    check: ended({ kind: 'not_contained', ended: { kind: 'signalled', signal: 'SIGKILL' }, survivors: [], verifyError: 'no name' }, null),
    says: 'was killed by SIGKILL but could not confirm that its process group ended (no name)',
  },
  {
    name: 'a pass that was not contained',
    check: ended({ kind: 'not_contained', ended: { kind: 'exited', code: 0 }, pgid: 7, survivors: [8, 9] }, 0),
    says: 'exited 0 but left process group 7 running after SIGKILL (surviving pids: 8, 9)',
  },
  {
    name: 'a pass whose containment could not be verified',
    check: ended({ kind: 'not_contained', ended: { kind: 'exited', code: 0 }, pgid: 7, survivors: [], verifyError: 'no ps' }, 0),
    says: 'exited 0 but could not confirm that process group 7 ended (no ps)',
  },
  { name: 'a legacy null', check: legacy(ended({ kind: 'timed_out', limitMs: 500 }, null)), says: 'ending unknown' },
]

for (const c of NOT_EXITS) {
  test(`${c.name} on either side blocks once, and names both sides`, () => {
    assertOneBlock(c.check, c.check, `at handoff, ${c.says}; now, ${c.says}`)
    assertOneBlock(PASS, c.check, `at handoff, exited 0; now, ${c.says}`)
    assertOneBlock(c.check, PASS, `at handoff, ${c.says}; now, exited 0`)
  })
}

test('two different non-exits block, each named on its own side', () => {
  const [timeout, , signal] = NOT_EXITS
  assertOneBlock(timeout!.check, signal!.check, `at handoff, ${timeout!.says}; now, ${signal!.says}`)
  assertOneBlock(signal!.check, timeout!.check, `at handoff, ${signal!.says}; now, ${timeout!.says}`)
})

test('a legacy numeric status still compares as the exit it was read as', () => {
  const fail = ended({ kind: 'exited', code: 3 }, 3)
  assert.deepEqual(compare(holding(legacy(PASS)), holding(PASS)), [])
  assert.deepEqual(compare(holding(legacy(fail)), holding(fail)), [], 'a failure that reproduces is not a divergence')
  assertOneBlock(legacy(PASS), fail, 'exited 0 at handoff, 3 now')
  assertOneBlock(legacy(fail), PASS, 'exited 3 at handoff, 0 now')
})

test('a current record keeps its ending through JSON', () => {
  const [, trapped] = NOT_EXITS
  const back = JSON.parse(JSON.stringify(trapped!.check)) as CheckResult
  assertOneBlock(back, PASS, `at handoff, ${trapped!.says}; now, exited 0`)
})

const FAIL = ended({ kind: 'exited', code: 3 }, 3)
const TIMEOUT = ended({ kind: 'timed_out', limitMs: 500 }, null)
const UNCONTAINED = ended({ kind: 'not_contained', ended: { kind: 'exited', code: 0 }, pgid: 7, survivors: [8] }, 0)

/** Every way a check can diverge. `gated` is false for the one that never blocks. */
const DIVERGENCES: { name: string; was: CheckResult; now: CheckResult[]; kind: string; gated: boolean; says: string }[] = [
  { name: 'a changed exit', was: PASS, now: [FAIL], kind: 'check_exit_changed', gated: true, says: '`npm test` exited 0 at handoff, 3 now' },
  {
    name: 'a non-exit',
    was: TIMEOUT,
    now: [TIMEOUT],
    kind: 'check_exit_changed',
    gated: true,
    says: '`npm test` did not run to completion both times: at handoff, timed out at its 500 ms limit; now, timed out at its 500 ms limit',
  },
  {
    name: 'a pass that was not contained',
    was: PASS,
    now: [UNCONTAINED],
    kind: 'check_exit_changed',
    gated: true,
    says: '`npm test` did not run to completion both times: at handoff, exited 0; now, exited 0 but left process group 7 running after SIGKILL (surviving pids: 8)',
  },
  { name: 'a missing check', was: PASS, now: [], kind: 'check_missing', gated: true, says: '`npm test` was recorded but not re-run' },
  {
    name: 'changed output',
    was: PASS,
    now: [{ ...PASS, outputDigest: 'other' }],
    kind: 'check_output_changed',
    gated: false,
    says: '`npm test` still exits 0 but its output differs; the digest is normalized, not exact',
  },
]

for (const d of DIVERGENCES) {
  for (const relevance of ['required', 'informational', 'unrelated'] as const) {
    test(`${d.name} on a check recorded as ${relevance} is graded and labelled by that`, () => {
      // The observed side declares the opposite, so reading relevance from it gets this wrong.
      const opposite = relevance === 'required' ? ('unrelated' as const) : ('required' as const)
      const observed = { ...holding(PASS), checks: d.now.map((c) => ({ ...c, relevance: opposite })) }
      assert.deepEqual(compare(holding({ ...d.was, relevance }), observed), [
        {
          severity: d.gated && relevance === 'required' ? 'blocking' : 'advisory',
          kind: d.kind,
          detail: relevance === 'required' ? d.says : `${d.says} [${relevance}]`,
        },
      ])
    })
  }

  test(`${d.name} on a record written before relevance existed is graded as required`, () => {
    const { relevance: _, ...old } = d.was
    const was = JSON.parse(JSON.stringify(old)) as CheckResult
    assert.equal('relevance' in was, false)
    assert.deepEqual(compare(holding(was), { ...holding(PASS), checks: d.now }), [
      { severity: d.gated ? 'blocking' : 'advisory', kind: d.kind, detail: d.says },
    ])
  })
}

test('a command declared both required and unrelated still gates, in either order', () => {
  // `--checks X --checks-unrelated X` is accepted, and checks are matched by command alone.
  const both = [PASS, { ...PASS, relevance: 'unrelated' as const }]
  for (const checks of [both, [...both].reverse()]) {
    const ds = compare({ ...holding(PASS), checks }, holding(FAIL))
    assert.deepEqual(ds.map((d) => [d.severity, d.detail]), [['blocking', '`npm test` exited 0 at handoff, 3 now']])
  }
})

test('a check only the observed side ran is not a divergence', () => {
  assert.deepEqual(compare({ ...holding(PASS), checks: [] }, holding(FAIL)), [])
})
