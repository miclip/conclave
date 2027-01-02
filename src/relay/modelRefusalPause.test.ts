/**
 * A provider's refusal of a seat's model is a pause nothing can retry from (#563).
 *
 *   node --test src/relay/modelRefusalPause.test.ts
 *
 * In the reported run `/continue` was offered, taken, and failed identically. So the claims here
 * are about SENDS as well as wording: what each seat had received when the pause was raised is what
 * it has received after every way of going on has been tried.
 */

import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import test from 'node:test'
import type { TestContext } from 'node:test'
import type { Verdict } from '../contract/outcome.ts'
import type { AgentSession } from '../contract/session.ts'
import type { ChildLiveness } from '../outcomes/liveness.ts'
import { AgentRegistry } from '../registry/registry.ts'
import { NO_DEADLINE_CLOCKS } from '../registry/types.ts'
import { runSession } from '../repl/session.ts'
import { FakeRotationSession } from '../rotation/fakeSession.ts'
import { tempDir } from '../testkit/tempDir.ts'
import { waitFor } from '../testkit/waitFor.ts'
import { MODEL_REFUSAL_MESSAGE, UNRELATED_400_ERROR } from '../transcript/modelRefusal.fixture.ts'
import { resolveSession } from '../workspace/sessionRecord.ts'
import { describeModelRefusal, seatModelFlag } from './modelRefusal.ts'
import { Relay, type RelayOptions } from './relay.ts'
import { runReport } from './report.ts'
import type { RunHandle, RunPause } from './run.ts'

const errored = (message: string): Verdict => ({
  outcome: 'unknown_abnormal_end',
  confidence: 'proven',
  provenance: [{ source: 'transcript', detail: `task_complete carried an error -- other: ${message}` }],
})
const CODES = { code: 'model_not_found', subreason: 'model_not_in_accessible_catalog' }
const REFUSED: Verdict = { ...errored(MODEL_REFUSAL_MESSAGE), modelRefusal: CODES }
const UNRELATED: Verdict = errored(UNRELATED_400_ERROR.message)
const TIMED_OUT: Verdict = {
  outcome: 'timed_out',
  confidence: 'uncertain',
  provenance: [{ source: 'watchdog', detail: 'no output for 720s, and no Stop' }],
}

/** On the CPU, which is what puts `wait` on an ordinary menu. */
const WORKING: ChildLiveness = {
  pid: 4242,
  presence: 'present',
  samples: [12, 15, 13],
  selfSamples: [12, 15, 13],
  busiestDescendant: [],
  descendants: 0,
  workingDescendants: 0,
  idle: false,
  measuredAt: 0,
}

function repo(t: TestContext): string {
  const dir = tempDir(t, 'conclave-model-refusal')
  execFileSync('git', ['init', '-q'], { cwd: dir })
  writeFileSync(join(dir, '.gitignore'), '.conclave/\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: dir })
  return dir
}

function registryOf(queues: Record<string, AgentSession[]>): AgentRegistry {
  const r = new AgentRegistry()
  for (const [agent, sessions] of Object.entries(queues)) {
    const remaining = [...sessions]
    r.register({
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
  return r
}

/** Bounded (#641): a loop that never ends outlives its test's timeout and holds the whole run. */
const supersededBy = (pause: RunPause): Promise<void> =>
  waitFor(() => pause.superseded?.verdict !== undefined, {
    within: 10_000,
    describe: 'the late verdict to supersede the pause',
    pollMs: 5,
  })

type Seat = 'advisor' | 'implementer' | 'reviewer'
const REVIEWER = { id: 'reviewer', agent: 'rev', role: 'reviewer' as const, args: ['-m', 'old-reviewer'] }

/** A run whose `seat` ends its turns as scripted, by turn index. Implementer turn 0 is the briefing. */
async function start(
  t: TestContext,
  seat: Seat,
  verdicts: Record<number, Verdict>,
  over: Partial<RelayOptions> = {},
) {
  const sessions = {
    advisor: new FakeRotationSession('advisor', 'codex', ['Do it.', 'Keep going.', 'DONE', 'DONE']),
    implementer: new FakeRotationSession('impl', 'claude', ['ack', 'Did it.', 'Did it.', 'Did it.']),
    // Joins only when a test passes `reviewer: REVIEWER`.
    reviewer: new FakeRotationSession('rev', 'rev', ['ack', 'APPROVED']),
  }
  const failing = sessions[seat]
  failing.childPid = WORKING.pid
  failing.onSend = () => {
    const index = failing.received.length - 1
    const verdict = verdicts[index]
    failing.endTurn = verdict ? { index, verdict } : undefined
  }
  const cwd = repo(t)
  const relay = await Relay.start({
    registry: registryOf({ codex: [sessions.advisor], claude: [sessions.implementer], rev: [sessions.reviewer] }),
    cwd,
    lead: { id: 'advisor', agent: 'codex', role: 'advisor', args: ['-m', 'old-advisor'] },
    implementer: { id: 'implementer', agent: 'claude', role: 'implementer', args: ['-m', 'old-implementer'] },
    maxAdvisorTurns: 8,
    // Armed, so that `rotate` is withheld by the refusal and not by its absence.
    rotation: { checks: ['true'] },
    runLog: join(cwd, '.conclave', 'runs', 'session-1.ndjson'),
    turnBoundaryLiveness: async () => ({ ...WORKING, presence: 'gone', samples: [] }),
    liveness: async () => ({ ...WORKING, measuredAt: Date.now() }),
    livenessRefreshLimit: 0,
    ...over,
  })
  t.after(() => relay.stop())
  return { relay, sessions, failing }
}

async function paused(run: RunHandle): Promise<RunPause> {
  const s = await run.settled()
  assert.equal(s.kind, 'paused', JSON.stringify(s))
  return (s as { pause: RunPause }).pause
}

/** Abort is the only option, and the only one a reader of the JSON is told how to take (#467). */
function assertAbortOnly(pause: RunPause): void {
  assert.deepEqual(pause.options, ['abort'])
  assert.deepEqual(pause.optionInvocations, { abort: { kind: 'command', command: '/abort' } })
}

const FIRST = { advisor: 0, implementer: 1 }

for (const seat of ['advisor', 'implementer'] as const) {
  test(`${seat}: a model refusal pauses naming the seat, its model and the relaunch, and offers only abort`, async (t) => {
    const { relay } = await start(t, seat, { [FIRST[seat]]: REFUSED })
    const pause = await paused(relay.start('Do the work.'))

    assert.equal(pause.reason, 'turn_incomplete')
    assertAbortOnly(pause)
    assert.deepEqual(pause.modelRefusal, { ...CODES, participant: seat, model: `old-${seat}` })
    assert.match(pause.detail, new RegExp(`refused ${seat}'s turn because its model \`old-${seat}\` is not available`))
    assert.ok(
      pause.detail.endsWith(
        `conclave session "<goal>" --resume '.conclave/runs/session-1.ndjson' --${seat}-args "-m <model>"`,
      ),
      pause.detail,
    )
    assert.ok(pause.evidence.some((e) => e.includes(MODEL_REFUSAL_MESSAGE)), 'the payload is still there to inspect')
  })

  test(`${seat}: nothing sends from a refused-model pause, and abort still ends the run`, async (t) => {
    const { relay, sessions } = await start(t, seat, { [FIRST[seat]]: REFUSED })
    const run = relay.start('Do the work.')
    await paused(run)
    const before = [sessions.advisor.received.length, sessions.implementer.received.length]

    await assert.rejects(run.continue(), /refused .* model.*\/abort, then relaunch/)
    await assert.rejects(run.rotateImplementer('a fresh one'), /nothing was sent or queued/)
    assert.throws(() => run.injectConstraint('try again', 'all'), /nothing was sent or queued/)
    assert.throws(() => run.injectConstraint('try again', { only: seat }), /nothing was sent or queued/)
    assert.equal(run.wait({ at: Date.now(), until: Date.now() + 60_000 }), false)

    assert.equal(run.state, 'paused')
    assert.deepEqual(relay.pending().flatMap((p) => p.texts), [], 'no message is left waiting for an exchange')
    assert.equal((await run.abort()).reason, 'stopped')
    assert.deepEqual([sessions.advisor.received.length, sessions.implementer.received.length], before)
  })

  test(`${seat}: an unrelated 400 keeps its options and is retried by continue`, async (t) => {
    const { relay, failing } = await start(t, seat, { [FIRST[seat]]: UNRELATED })
    const run = relay.start('Do the work.')
    const pause = await paused(run)

    assert.equal(pause.modelRefusal, undefined)
    assert.deepEqual(
      pause.options,
      seat === 'advisor' ? ['continue', 'wait', 'constrain', 'abort'] : ['continue', 'wait', 'rotate', 'constrain', 'abort'],
    )
    assert.match(pause.detail, new RegExp(`^${seat} turn ended unknown_abnormal_end`))
    const before = failing.received.length
    run.injectConstraint('try again', 'all')
    await run.continue()
    assert.equal((await run.result()).reason, 'done')
    assert.ok(failing.received.length > before, 'the seat was sent to again')
  })

  test(`${seat}: a refusal is put even when an identical-looking ending was already answered`, async (t) => {
    // The same provenance and reading, so the #107 latch would match. Only the refusal differs.
    const looksTheSame = errored(MODEL_REFUSAL_MESSAGE)
    const { relay } = await start(t, seat, { [FIRST[seat]]: looksTheSame, [FIRST[seat] + 1]: REFUSED })
    const run = relay.start('Do the work.')
    assert.equal((await paused(run)).modelRefusal, undefined)
    await run.continue()
    assert.equal((await paused(run)).modelRefusal?.participant, seat)
  })

  test(`${seat}: a deadline pause that turns out to be a refusal stops offering to continue`, async (t) => {
    const { relay, failing } = await start(t, seat, { [FIRST[seat]]: TIMED_OUT }, {
      livenessRefreshMs: 20,
      livenessRefreshLimit: 50,
    })
    const run = relay.start('Do the work.')
    const pause = await paused(run)
    assert.ok(pause.options.includes('continue') && pause.options.includes('wait'))

    failing.lateSignal(REFUSED)
    await supersededBy(pause)
    assert.equal(pause.modelRefusal?.model, `old-${seat}`)
    assert.match(pause.superseded!.note, new RegExp(`--${seat}-args "-m <model>"`))
    // Past another refresh: the child still reads as working, which is what puts `wait` back.
    const seen = pause.liveness!.refreshes
    await waitFor(() => pause.liveness!.refreshes >= seen + 2, { within: 10_000, describe: 'two more liveness refreshes' })
    assertAbortOnly(pause)
    await assert.rejects(run.continue(), /nothing was sent or queued/)
  })

  test(`${seat}: a refusal that replaces a deadline pause leaves only abort described, before any refresh (#467)`, async (t) => {
    // The liveness refresh also brings the invocations into step, so it would hide a replacement
    // that did not. At its default interval it does not run inside this test.
    const { relay, failing } = await start(t, seat, { [FIRST[seat]]: TIMED_OUT })
    const pause = await paused(relay.start('Do the work.'))
    assert.ok(pause.optionInvocations.continue && pause.optionInvocations.wait, 'the premise: there was more to withdraw')

    failing.lateSignal(REFUSED)
    await supersededBy(pause)
    assert.equal(pause.liveness!.refreshes, 0, 'the premise: nothing has refreshed since')
    assertAbortOnly(pause)
  })
}

for (const [seat, briefed] of [
  ['implementer', { implementer: 1, reviewer: 0, advisor: 0 }],
  ['reviewer', { implementer: 1, reviewer: 1, advisor: 0 }],
] as const) {
  const turns = (s: Awaited<ReturnType<typeof start>>['sessions']) => ({
    implementer: s.implementer.received.length,
    reviewer: s.reviewer.received.length,
    advisor: s.advisor.received.length,
  })

  test(`${seat}: a refusal of its opening briefing pauses there, and no seat is sent another turn`, async (t) => {
    const { relay, sessions } = await start(t, seat, { 0: REFUSED }, { reviewer: REVIEWER })
    const run = relay.start('Do the work.')
    const pause = await paused(run)
    assertAbortOnly(pause)
    assert.equal(pause.modelRefusal?.participant, seat)
    assert.match(pause.detail, new RegExp(`--${seat}-args "-m <model>"$`))
    await assert.rejects(run.continue(), /nothing was sent or queued/)
    assert.equal((await run.abort()).reason, 'stopped')
    assert.deepEqual(turns(sessions), briefed)
  })

  test(`${seat}: an unattended run ends at a refused opening briefing`, async (t) => {
    const { relay, sessions } = await start(t, seat, { 0: REFUSED }, { reviewer: REVIEWER })
    assert.equal((await relay.run('Do the work.')).reason, 'escalated')
    assert.deepEqual(turns(sessions), briefed)
  })

  test(`${seat}: any other bad ending of the opening briefing still lets the run go on`, async (t) => {
    const { relay, sessions } = await start(t, seat, { 0: UNRELATED }, { reviewer: REVIEWER, maxAdvisorTurns: 1 })
    await relay.start('Do the work.').settled()
    assert.ok(sessions.advisor.received.length > 0, 'the advisor was asked for its first instruction')
  })
}

test('the resume path is one shell word, whatever is in it', () => {
  for (const log of ['/tmp/my project/run 1.ndjson', "/tmp/it's $(here)/run.ndjson"]) {
    const refusal = { code: 'model_not_found', participant: 'advisor', model: null }
    const command = describeModelRefusal(refusal, { lead: 'advisor' }, log).split('\n').at(-1)!
    // Asked of a real shell: the command's own words, with `conclave` replaced by a printer.
    const words = execFileSync('sh', ['-c', command.replace(/^conclave/, "printf '%s\\n'")], { encoding: 'utf8' })
    assert.deepEqual(words.trimEnd().split('\n'), [
      'session', '<goal>', '--resume', log, '--advisor-args', '-m <model>',
    ])
  }
})

test('a refusal that replaces a deadline while the pause is being assembled is the pause that is raised', async (t) => {
  let failing: FakeRotationSession | undefined
  let signalled = false
  const s = await start(t, 'implementer', { 1: TIMED_OUT }, {
    liveness: async () => {
      if (!signalled) {
        signalled = true
        failing!.lateSignal(REFUSED)
        await new Promise((r) => setTimeout(r, 20))
      }
      return { ...WORKING, measuredAt: Date.now() }
    },
  })
  failing = s.failing
  const pause = await paused(s.relay.start('Do the work.'))
  assert.ok(signalled, 'precondition: the refusal arrived during the reading')
  assertAbortOnly(pause)
  assert.ok(pause.evidence.some((e) => e.includes('model_not_found')), 'with the evidence for it')
})

test('a seat launched with no model says the default is unknown rather than reading it from the payload', async (t) => {
  const { relay } = await start(t, 'advisor', { 0: REFUSED }, {
    lead: { id: 'advisor', agent: 'codex', role: 'advisor' },
  })
  const pause = await paused(relay.start('Do the work.'))
  assert.equal(pause.modelRefusal?.model, null)
  assert.match(pause.detail, /its configured default model \(name unknown/)
  assert.doesNotMatch(pause.detail, /gpt-5\.6-sol/)
})

test('the relaunch flag names the refused seat in the form the run was launched with', async (t) => {
  const listed = [{ id: 'implementer', agent: 'claude' }, { id: 'implementer-2', agent: 'codex' }]
  const seats = { lead: 'advisor', reviewer: 'reviewer', listed }
  assert.equal(seatModelFlag('advisor', seats), '--advisor-args "-m <model>"')
  assert.equal(seatModelFlag('reviewer', seats), '--reviewer-args "-m <model>"')
  assert.equal(seatModelFlag('implementer-2', seats), '--implementers "<implementer as before>, codex -m <model>"')

  const seat = { id: 'implementer', agent: 'claude', role: 'implementer' as const }
  const { relay } = await start(t, 'implementer', { 1: REFUSED }, { implementer: seat, implementers: [seat] })
  assert.match((await paused(relay.start('Do the work.'))).detail, /--implementers "claude -m <model>"$/)
})

test('an unattended run ends on a refusal with the relaunch, and is not told to pause and continue', async (t) => {
  const { relay } = await start(t, 'implementer', { 1: REFUSED })
  const outcome = await relay.run('Do the work.')
  assert.equal(outcome.reason, 'escalated')
  assert.match(outcome.detail!, /--implementer-args "-m <model>"/)
  assert.doesNotMatch(outcome.detail!, /decide instead/)
})

test('the run report carries the refusal on the turn it ended, and on no other', async (t) => {
  const { relay } = await start(t, 'implementer', { 1: REFUSED })
  const run = relay.start('Do the work.')
  await paused(run)
  const report = await runReport(relay, { goal: 'g', outcome: await run.abort(), startedAt: 0, endedAt: 1 } as never)
  const turns = report.participants.find((p) => p.id === 'implementer')!.turns
  assert.deepEqual(turns.map((x) => x.modelRefusal), [undefined, CODES])
})

test('console: every way of going on is refused, and status carries the refusal', async (t) => {
  const cwd = repo(t)
  let text = ''
  const output = new Writable({ write: (c, _e, cb) => ((text += String(c)), cb()) })
  const input = new PassThrough()
  const impl = new FakeRotationSession('impl', 'claude', ['ack', 'Did it.', 'Did it.'])
  impl.endTurn = { index: 1, verdict: REFUSED }
  const advisor = new FakeRotationSession('advisor', 'codex', ['Do it.', 'DONE'])
  const running = runSession({
    cwd,
    goal: 'Keep the work moving.',
    lead: 'codex',
    implementer: 'claude',
    implementerArgs: ['-m', 'old-implementer'],
    rounds: 6,
    checks: [],
    operator: 'agent',
    registry: registryOf({ codex: [advisor], claude: [impl] }),
    input,
    output,
  })
  t.after(() => input.end())
  const until = async (what: string, ok: () => boolean) => {
    const by = Date.now() + 6_000
    while (!ok()) {
      if (Date.now() > by) throw new Error(`timed out waiting for ${what}:\n${text.slice(-1500)}`)
      await new Promise((r) => setTimeout(r, 20))
    }
  }
  const status = () => {
    const f = resolveSession(cwd)
    return 'session' in f ? f.session.status : undefined
  }
  await until('the pause', () => status()?.pause?.modelRefusal !== undefined && /only way out/.test(text))
  const flat = () => text.replace(/\s+/g, ' ')
  assert.match(flat(), /--resume '\.conclave\/runs\/session-\d+\.ndjson' --implementer-args "-m <model>"/)
  assert.doesNotMatch(flat(), /RESUMES the run/, 'the menu does not promise what a message will not do')

  const refusals = () => text.split('nothing was sent or queued').length - 1
  let expected = refusals()
  for (const line of ['/continue', '/continue force', '/continue try again', 'try again', '>both try again', '>implementer try again', '/rotate why not']) {
    input.write(`${line}\n`)
    expected++
    await until(`a refusal of ${line}`, () => refusals() === expected)
  }
  assert.equal(status()?.state, 'paused')
  assert.match(status()?.pause?.refusal?.reason ?? '', /refused implementer's model/)
  assert.equal(status()?.forces?.length ?? 0, 0, 'a force that did nothing is not recorded as one')
  assert.equal(impl.received.length, 2)
  assert.equal(advisor.received.length, 1)

  input.write('/abort\n')
  await until('the end', () => /run ended: stopped/.test(text))
  input.end()
  await running
  const turns = status()!.participants.find((p) => p.id === 'implementer')!.turns
  assert.deepEqual(turns.at(-1)?.modelRefusal, CODES)
})
