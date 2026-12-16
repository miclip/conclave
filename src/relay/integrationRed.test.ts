/**
 * A clean merge is not a correct merge (#80), driven through a real two-seat run.
 *
 * `integrate.test.ts` proves the measurement: two individually green trees, disjoint files, a
 * merge git has nothing to say about, and a tree that fails its checks. This proves what the
 * RUN does with that measurement, which is the half the issue's addendum is about — the same
 * failure means two different things depending on whether a seat is left to repair it:
 *
 *   mid-run   a repair the advisor dispatches, naming BOTH contributing tasks. Neither seat
 *             is blocked, neither is at fault, and the orchestrator does not pick one.
 *   final     nothing to dispatch it to, so it is an OUTCOME the run reports. Before this,
 *             the run said `done` and exited zero on a tree that does not build, and the
 *             operator found out later from a tree they did not watch being assembled.
 *
 * Both are provoked with real worktrees, real merges and real check commands. The scenario is
 * the one the issue describes: seat `implementer` renames a symbol, seat `implementer-2` adds
 * a guard requiring the old name. Different files, so nothing conflicts; each seat's tree is
 * green when measured in that seat's tree.
 *
 *   node --test src/relay/integrationRed.test.ts
 */

import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { FakeRotationSession } from '../rotation/fakeSession.ts'
import { tempDir } from '../testkit/tempDir.ts'
import { AgentRegistry } from '../registry/registry.ts'
import { NO_DEADLINE_CLOCKS } from '../registry/types.ts'
import { Relay } from './relay.ts'
import { runReport } from './report.ts'
import { RunLogWriter, readRunLog } from './resume.ts'
import { readSession, recordSession } from '../workspace/sessionRecord.ts'

/** The check the merged tree is measured against, and it lives IN the tree. */
const CHECKS = ['sh check.sh']

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

/**
 * A repository with a symbol and a check that says nothing about it yet.
 *
 * The guard arrives as one seat's WORK, which is what makes each half individually green: it
 * does not exist in the other seat's tree, and the rename has not happened in its own.
 */
function tempRepo(t: TestContext): string {
  const dir = tempDir(t, 'conclave-red')
  git(dir, 'init', '--quiet')
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'Test')
  writeFileSync(join(dir, '.gitignore'), '.conclave/\n')
  writeFileSync(join(dir, 'api.txt'), 'alpha\n')
  writeFileSync(join(dir, 'check.sh'), 'exit 0\n')
  git(dir, 'add', '.')
  git(dir, 'commit', '-m', 'init', '--quiet')
  return dir
}

function registryOf(advisor: FakeRotationSession, seats: FakeRotationSession[]): AgentRegistry {
  const registry = new AgentRegistry()
  for (const [agent, queue] of [
    ['codex', [advisor]],
    ['claude', seats],
  ] as const) {
    const remaining = [...queue]
    registry.register({
      id: agent,
      displayName: agent,
      capabilities: {
        agent,
        readinessSignal: 'unknown',
        turnKeySource: 'prompt_id',
        outcomes: {
          completed: 'observed',
          cancelled: 'reasoned_but_unverified',
          permission_refused: 'reasoned_but_unverified',
          process_exited: 'reasoned_but_unverified',
          timed_out: 'reasoned_but_unverified',
          transport_lost: 'reasoned_but_unverified',
          unknown_abnormal_end: 'reasoned_but_unverified',
        },
      },
      deadlines: NO_DEADLINE_CLOCKS,
      launch: { command: agent, baseArgs: [] },
      async create() {
        const next = remaining.shift()
        if (!next) throw new Error(`no session left for ${agent}`)
        return next
      },
    })
  }
  return registry
}

/**
 * Two seats whose work is correct apart and broken together.
 *
 * The writes are attached to the SESSIONS rather than to task ids, so the scenario does not
 * depend on which seat the dispatcher picks for which instruction. Either order gives a green
 * first merge and a red second one: the guard passes against the original name, and the rename
 * passes against the check that has not been written yet.
 */
async function twoSeatRun(
  repo: string,
  advisorReplies: string[],
  maxAdvisorTurns: number,
  /** What the repairing seat writes into ITS OWN tree when told to repair, if it is. */
  repair?: { marker: string; write: (ownTree: string) => void },
): Promise<{
  relay: Relay
  advisor: FakeRotationSession
  seats: Record<string, FakeRotationSession>
  outcome: { reason: string; detail?: string | undefined }
}> {
  const advisor = new FakeRotationSession('advisor', 'codex', advisorReplies)
  const one = new FakeRotationSession('impl', 'claude', ['ack', 'Renamed it.', 'Repaired it.', 'NONE', 'NONE'])
  const two = new FakeRotationSession('impl-2', 'claude', ['ack', 'Added the guard.', 'Repaired it.', 'NONE', 'NONE'])

  const relay = await Relay.start({
    registry: registryOf(advisor, [one, two]),
    cwd: repo,
    lead: { id: 'advisor', agent: 'codex', role: 'advisor' },
    implementer: { id: 'implementer', agent: 'claude', role: 'implementer' },
    implementers: [
      { id: 'implementer', agent: 'claude', role: 'implementer' },
      { id: 'implementer-2', agent: 'claude', role: 'implementer' },
    ],
    maxAdvisorTurns,
    // The run's ORDINARY checks — the ones an operator passes as `--checks` and the only ones
    // there are. #80's ruling: a station that has to be armed separately is a station the run
    // that needs it will not have armed.
    rotation: { checks: CHECKS, checkTimeoutMs: 30_000 },
  })
  const trees = Object.fromEntries(relay.worktrees!.seats.map((s) => [s.seatId, s.worktreePath]))
  // Keyed off the instruction rather than off a turn counter: which seat is told to repair is
  // the advisor's decision, and a test that assumed one would be asserting its own scripting.
  const work = (session: FakeRotationSession, tree: string, ordinary: () => void): void => {
    session.onSend = (message: string) => {
      if (repair && message.includes(repair.marker)) repair.write(tree)
      else ordinary()
    }
  }
  work(one, trees.implementer!, () => writeFileSync(join(trees.implementer!, 'api.txt'), 'gamma\n'))
  work(two, trees['implementer-2']!, () =>
    writeFileSync(join(trees['implementer-2']!, 'check.sh'), 'grep -q alpha api.txt\n'),
  )

  const outcome = await relay.run('Keep the work moving.')
  return { relay, advisor, seats: { implementer: one, 'implementer-2': two }, outcome }
}

/** Every mechanical notice the advisor was given, which is where a repair would be. */
function orchestratorNotices(advisor: FakeRotationSession): string {
  return advisor.received.filter((m) => m.includes('[ORCHESTRATOR — mechanical')).join('\n\n')
}

test('a red integration tree mid-run is repaired: a task is dispatched, taken, merged, and the tree measured green', async (t) => {
  const repo = tempRepo(t)
  {
    // One instruction per turn, so the second merge happens with the run still admitting work
    // and a seat still free to take a repair. The third reply is the advisor acting on the
    // notice — this test's subject is that the repair becomes REAL WORK, not that prose asking
    // for it arrived.
    const { relay, advisor, seats, outcome } = await twoSeatRun(
      repo,
      [
        'Rename the symbol.',
        'Add the guard.',
        '@seat implementer-2: Repair the integration failure — point the guard at the new name.',
        'DONE',
        'DONE',
      ],
      8,
      // A real repair, in the repairing seat's own worktree: the guard is moved onto the name
      // the other seat renamed to. Neither half is reverted, which is the point — the defect
      // was in the combination and so is the fix.
      { marker: 'Repair the integration failure', write: (tree) => writeFileSync(join(tree, 'check.sh'), 'grep -q gamma api.txt\n') },
    )
    try {
      const notices = orchestratorNotices(advisor)
      assert.match(notices, /fails its configured checks/, 'the advisor must be told the tree is red')
      // BOTH tasks, which is the whole of what this issue asks for. The failure exists in
      // neither half, so naming one seat as the cause would be a guess presented as a fact.
      assert.match(notices, /t-1 \(implementer\)/, 'the first contributing task must be named')
      assert.match(notices, /t-2 \(implementer-2\)/, 'the second contributing task must be named')
      assert.match(notices, /COMBINATION/, 'the notice must say what is at fault, and it is the pair')
      assert.match(notices, /No seat is blocked and no seat is at fault/)
      // The failing command travels with it: a repair instruction that says only "it is red"
      // sends a seat to go and find out what this station already knows.
      assert.match(notices, /sh check\.sh/)

      // Not the conflict path. Nothing here marks a seat, and a seat that took ordinary work
      // afterwards must still be able to: `merge_blocked` is git's answer to a textual
      // conflict and would be the wrong claim about a tree that merged cleanly.
      assert.deepEqual(
        relay.worktrees!.seats.map((s) => s.mergeState),
        ['merged', 'merged'],
        'both merges succeeded — nothing about this is a blocked seat',
      )
      assert.deepEqual(
        relay.seats().filter((s) => s.state === 'merge_blocked'),
        [],
        'no seat may be blamed for a defect that exists in neither half',
      )

      // THE REPAIR AS WORK, which is what a queued repair means. A notice the advisor could
      // act on and a task that actually ran are different claims, and only the second one
      // closes the loop this issue opened: the earlier version of this test asserted prose.
      const repairTask = relay
        .tasks()
        .find(({ task }) => task.instruction.includes('Repair the integration failure'))
      assert.ok(repairTask, 'the advisor’s repair must have been ADMITTED as a task, not just spoken')
      assert.equal(repairTask.runtime.seat, 'implementer-2', 'and dispatched to the seat it was addressed to')
      assert.ok(repairTask.runtime.sentAt, 'and sent to that seat')
      assert.ok(
        repairTask.runtime.integratedAt,
        'and carried across the boundary — a repair that never merged has repaired nothing',
      )
      assert.ok(
        seats['implementer-2']!.received.some((m) => m.includes('Repair the integration failure')),
        'the seat itself must have been given the instruction, not merely nominated for it',
      )

      // And the measurement that says the repair worked: the tree is green again, the run
      // reports the ordinary ending, and the operator is told so.
      assert.match(notices, /passes its checks again/, 'a tree measured green again must be said out loud')
      assert.equal(
        spawnSync('sh', ['check.sh'], { cwd: repo, encoding: 'utf8' }).status,
        0,
        'the repaired tree must actually pass — the run’s claim is checked here, not trusted',
      )
      assert.equal(outcome.reason, 'done', 'a repaired run ends normally; the red state is cleared by measurement')
    } finally {
      await relay.stop()
    }
  }
})

test('an unrepaired red tree still ends the run unsuccessfully, however ordinary the advisor thinks it went', async (t) => {
  const repo = tempRepo(t)
  {
    // The same mid-run failure with no repair dispatched: the advisor is told, does nothing
    // about it, and calls the work done. The tree is what it is.
    const { relay, advisor, outcome } = await twoSeatRun(
      repo,
      ['Rename the symbol.', 'Add the guard.', 'DONE', 'DONE'],
      8,
    )
    try {
      assert.match(orchestratorNotices(advisor), /dispatch a repair task/, 'the repair must have been asked for')
      assert.equal(
        outcome.reason,
        'integration_failed',
        'an advisor saying the work is done is a claim; the checks are the measurement',
      )
      assert.match(outcome.detail ?? '', /t-1 \(implementer\) \+ t-2 \(implementer-2\)/)
    } finally {
      await relay.stop()
    }
  }
})

test('a red tree after the final merge is a reported outcome rather than a task nobody can take', async (t) => {
  const repo = tempRepo(t)
  {
    // Both seats dispatched in ONE advisor reply, with a one-turn budget. The second seat's
    // work therefore crosses its boundary during the drain, after the run has decided to end:
    // no admission, no seat left to instruct, exactly the addendum's dangerous case.
    const { relay, advisor, outcome } = await twoSeatRun(
      repo,
      ['@seat implementer: Rename the symbol.\n@seat implementer-2: Add the guard.', 'DONE', 'DONE'],
      1,
    )
    try {
      assert.equal(
        outcome.reason,
        'integration_failed',
        'a run whose final merge broke the tree must not report an ending that reads as success',
      )
      assert.match(outcome.detail ?? '', /fails its configured checks/)
      assert.match(outcome.detail ?? '', /t-1 \(implementer/)
      assert.match(outcome.detail ?? '', /t-2 \(implementer/)
      // The tree really is red, measured here rather than taken from the outcome that is
      // being tested. The operator's own checkout is what the run left behind.
      assert.notEqual(
        spawnSync('sh', ['check.sh'], { cwd: repo, encoding: 'utf8' }).status,
        0,
        'the run must be reporting a tree that genuinely does not pass',
      )

      // No repair was queued, because there is nobody to take one. The orchestrator says what
      // happened on the routing log instead; a task admitted here would sit in the queue of a
      // run that has already stopped admitting work.
      assert.doesNotMatch(
        orchestratorNotices(advisor),
        /dispatch a repair task/,
        'a repair nobody can take is the silent failure wearing a different hat',
      )
      assert.ok(
        relay.log.some((m) => m.kind === 'note' && /no seat remains to repair it/.test(m.text)),
        'the run must record why it reported this rather than queueing it',
      )
    } finally {
      await relay.stop()
    }
  }
})

/**
 * The half the reuse decision has to buy, and the one a reused option could most easily break.
 *
 * `--checks` now feeds two stations, so the claim "a single-seat run is unaffected" stops being
 * free and becomes something to prove. It holds by construction rather than by a seat count:
 * without seat worktrees there is no merge, so the boundary these run in is never reached.
 * Proved by counting EXECUTIONS — a check that fired once would append a line here — rather
 * than by asserting the outcome, which would pass just as well if the command ran and passed.
 */
test('one seat runs the configured checks exactly as often as it did before: never, at the boundary', async (t) => {
  const repo = tempRepo(t)
  {
    const marks = join(repo, 'ran.log')
    const advisor = new FakeRotationSession('advisor', 'codex', ['Do the thing.', 'DONE', 'DONE'])
    const impl = new FakeRotationSession('impl', 'claude', ['ack', 'Did it.', 'NONE'])
    const relay = await Relay.start({
      registry: registryOf(advisor, [impl]),
      cwd: repo,
      lead: { id: 'advisor', agent: 'codex', role: 'advisor' },
      implementer: { id: 'implementer', agent: 'claude', role: 'implementer' },
      // Armed exactly as an operator arms rotation today, and with a command that records that
      // it ran. Nothing else about the run is unusual.
      rotation: { checks: [`echo ran >> ${marks}`], checkTimeoutMs: 30_000 },
    })
    // A real file change, so the run is not silent for want of anything to integrate.
    impl.onSend = () => writeFileSync(join(repo, 'api.txt'), 'gamma\n')
    try {
      const outcome = await relay.run('Keep the work moving.')
      assert.equal(outcome.reason, 'done')
      assert.equal(relay.worktrees, undefined, 'one seat means no seat worktrees, which is why nothing runs')
      assert.equal(
        existsSync(marks),
        false,
        'a single-seat run must not acquire a per-task CI step from a flag that used to mean rotation alone',
      )
      // And the run SAYS so (#153). The behaviour above is deliberate; what was not is that
      // the run then reported `done` in the same words it uses when every check passed, so an
      // operator who armed the flag to avoid taking the run on trust was invited to trust it.
      const summary = relay.integrationSummary()
      assert.match(summary ?? '', /NOT MEASURED/, 'the run must not imply the tree was checked')
      assert.match(summary ?? '', /no merge for the integration check to run at/, 'and must say why')
    } finally {
      await relay.stop()
    }
  }
})

test('a green integration tree changes nothing about the run', async (t) => {
  const repo = tempRepo(t)
  {
    // The same two seats and the same arming, with the guard REMOVED from the scenario: both
    // seats do work that survives the merge. Nothing is told to the advisor and the run ends
    // as it always did — the station must be silent when the tree is fine.
    const advisor = new FakeRotationSession('advisor', 'codex', ['Do a thing.', 'Do another.', 'DONE', 'DONE'])
    const one = new FakeRotationSession('impl', 'claude', ['ack', 'Did it.', 'NONE', 'NONE'])
    const two = new FakeRotationSession('impl-2', 'claude', ['ack', 'Did it.', 'NONE', 'NONE'])
    const relay = await Relay.start({
      registry: registryOf(advisor, [one, two]),
      cwd: repo,
      lead: { id: 'advisor', agent: 'codex', role: 'advisor' },
      implementer: { id: 'implementer', agent: 'claude', role: 'implementer' },
      implementers: [
        { id: 'implementer', agent: 'claude', role: 'implementer' },
        { id: 'implementer-2', agent: 'claude', role: 'implementer' },
      ],
      maxAdvisorTurns: 6,
      rotation: { checks: CHECKS, checkTimeoutMs: 30_000 },
    })
    const trees = Object.fromEntries(relay.worktrees!.seats.map((s) => [s.seatId, s.worktreePath]))
    one.onSend = () => writeFileSync(join(trees.implementer!, 'one.txt'), 'from one\n')
    two.onSend = () => writeFileSync(join(trees['implementer-2']!, 'two.txt'), 'from two\n')
    try {
      const outcome = await relay.run('Keep the work moving.')
      assert.equal(outcome.reason, 'done', 'a green tree must end exactly as it did before this existed')
      assert.doesNotMatch(orchestratorNotices(advisor), /fails its configured checks/)
      // The other half of #153: where the tree WAS measured, the run says that too, and how
      // often. A line that only ever appears to disclaim is one nobody reads on the run where
      // it reports a real measurement.
      const measured = relay.integrationSummary() ?? ''
      assert.match(measured, /measured after each of \d+ merge/, 'a measured tree says it was measured')
      assert.doesNotMatch(measured, /NOT MEASURED|RED/, 'and neither disclaims nor alarms when green')
    } finally {
      await relay.stop()
    }
  }
})

/**
 * The cause of a red gate, read back from everything that outlives the run (#448).
 *
 * A check killed at its time limit was recorded as "exited without a status" in the outcome,
 * the session record and the run log alike, and the advisor was told the COMBINATION was
 * broken. Read from disk rather than from the relay: the files are what is left when somebody
 * asks afterwards why a run ended `integration_failed`.
 */
const RED_GATES = [
  {
    name: 'nonzero exit',
    check: 'echo evidence-line; exit 3',
    limitMs: 30_000,
    says: /`echo evidence-line; exit 3` exited 3 after \d+ ms/,
    verdict: true,
  },
  {
    name: 'timeout',
    check: 'echo evidence-line; exec sleep 60',
    limitMs: 1_500,
    says: /timed out: killed at its 1500 ms time limit after \d+ ms, before it finished/,
    verdict: false,
  },
  {
    name: 'signal',
    check: 'echo evidence-line; kill -TERM $$',
    limitMs: 30_000,
    says: /was killed by SIGTERM after \d+ ms, not by its time limit/,
    verdict: false,
  },
  {
    name: 'nonexistent command',
    check: 'echo evidence-line; conclave-no-such-command 2>/dev/null',
    limitMs: 30_000,
    says: /exited 127 \(the status a shell gives for a command it could not find\) after \d+ ms/,
    verdict: false,
  },
  {
    // The shell itself refused by the kernel, through nothing but configuration: a command longer
    // than any supported system lets one argument be. A missing checkout would do it too, but the
    // merge that precedes every check needs that directory to exist.
    name: 'launch error',
    check: `: ${'x'.repeat(2 * 1024 * 1024)}`,
    limitMs: 30_000,
    says: /could not be launched after \d+ ms: spawnSync \S+ E2BIG/,
    verdict: false,
    silent: true,
  },
]

for (const c of RED_GATES) {
  test(`a gate red from a ${c.name} says so in the outcome, the session record, the run log and the report`, async (t) => {
    const repo = tempRepo(t)
    const advisor = new FakeRotationSession('advisor', 'codex', ['Do a thing.', 'DONE', 'DONE', 'DONE'])
    const seats = [1, 2].map((n) => new FakeRotationSession(`impl-${n}`, 'claude', ['ack', 'Did it.', 'NONE', 'NONE']))
    const log = new RunLogWriter(join(repo, '.conclave', 'runs', 'run.ndjson'))
    const relay = await Relay.start({
      registry: registryOf(advisor, seats),
      cwd: repo,
      lead: { id: 'advisor', agent: 'codex', role: 'advisor' },
      implementer: { id: 'implementer', agent: 'claude', role: 'implementer' },
      implementers: [
        { id: 'implementer', agent: 'claude', role: 'implementer' },
        { id: 'implementer-2', agent: 'claude', role: 'implementer' },
      ],
      maxAdvisorTurns: 4,
      rotation: { checks: [c.check], checkTimeoutMs: c.limitMs },
      onLog: (m) => log.write(m),
    })
    const startedAt = Date.now()
    const recording = recordSession(relay, {
      repoRoot: repo,
      id: 'red',
      goal: 'g',
      front: 'relay',
      startedAt,
      build: 'test-build',
    })
    seats.forEach((s, i) => {
      const tree = relay.worktrees!.seats[i]!.worktreePath
      s.onSend = () => writeFileSync(join(tree, `from-${i}.txt`), 'work\n')
    })
    try {
      const outcome = await relay.run('g')
      recording.set('ended', { outcome })
      const report = await runReport(relay, { goal: 'g', outcome, startedAt, build: 'test-build' })
      await recording.close()

      const status = readSession(repo, 'red')!.status
      const runEnd = readFileSync(status.eventsPath, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { type: string; reason?: string; detail?: string })
        .find((e) => e.type === 'run_end')
      for (const [where, o] of Object.entries({ outcome, status: status.outcome, runEnd, report: report.outcome })) {
        assert.equal(o?.reason, 'integration_failed', `${where}: a required check that did not pass stays red`)
        assert.match(o?.detail ?? '', c.says, where)
        assert.match(o?.detail ?? '', c.silent ? /\(no output\)/ : /last output: evidence-line/, where)
        assert.doesNotMatch(o?.detail ?? '', /\n/, `${where}: an outcome is one line`)
        // Blaming the work is a claim only a verdict supports.
        assert.equal(/fails its configured checks/.test(o?.detail ?? ''), c.verdict, where)
        assert.equal(/not evidence of a defect/.test(o?.detail ?? ''), !c.verdict, where)
      }

      const logged = readRunLog(log.path).filter((m) => m.kind === 'note' && m.text.startsWith('integration check '))
      assert.equal(logged.length, 1, 'one merge, one check, one note')
      assert.match(logged[0]!.text, c.says)
      const [, where, output] = /(\[required\] after t-1 merged at [0-9a-f]{12}):\n(.*)$/.exec(logged[0]!.text) ?? []
      assert.ok(where, 'the note must say which merge the check followed')
      assert.equal(output, c.silent ? '(no output)' : 'evidence-line')

      const notices = orchestratorNotices(advisor)
      assert.match(notices, c.says)
      assert.match(notices, c.silent ? /:\n\(no output\)/ : /:\nevidence-line/, 'the advisor needs the output as well as the cause')
      assert.equal(/what is red is the COMBINATION/.test(notices), c.verdict)
      assert.equal(/NOT evidence of a defect/.test(notices), !c.verdict)
      // The flag by name, because "raise the limit" is not something anyone can type. Only for a
      // timeout: offered for a crash or a missing command it would be advice that cannot help.
      assert.equal(
        /limit is the operator's to raise, with `--check-timeout <seconds>` at launch/.test(notices),
        c.name === 'timeout',
      )

      assert.match(relay.integrationSummary() ?? '', c.says)
      assert.match(relay.integrationSummary() ?? '', c.verdict ? /the tree is RED/ : /the gate is RED/)
    } finally {
      await relay.stop()
    }
  })
}
