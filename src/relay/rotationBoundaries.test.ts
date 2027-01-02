/**
 * What may cross a rotation, and what may not (#621).
 *
 * Event numbers restart with each session and turn keys may. A seat keeps one id and one `events`
 * across every session it has held, so anything matched by seat plus number, or by key alone, can
 * match something a RETIRED session said. Each test here drives a real relay over a boundary at
 * which the two can be confused, and a control shows the same shape without the confusion.
 *
 * Nothing here races. An event that must arrive late is held at a gate inside the session's own
 * `events()` and let through by the test, and a turn that must still be running is ended by it.
 *
 *   node --test src/relay/rotationBoundaries.test.ts
 */

import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import type { Verdict } from '../contract/outcome.ts'
import type { AgentEvent, CloseMode } from '../contract/session.ts'
import { activeTurn } from '../outcomes/activeTurn.ts'
import type { ChildLiveness } from '../outcomes/liveness.ts'
import { AgentRegistry } from '../registry/registry.ts'
import { NO_DEADLINE_CLOCKS, type CommandPolicy } from '../registry/types.ts'
import { FakeRotationSession } from '../rotation/fakeSession.ts'
import { tempDir } from '../testkit/tempDir.ts'
import { waitFor } from '../testkit/waitFor.ts'
import type { RelayEvent } from './observe.ts'
import { Relay, type RelayOptions } from './relay.ts'

const HANDOFF = ['BRIEF', 'STATE', 'DECISIONS', 'EVIDENCE', 'FILES', 'DISAGREEMENT', 'NEXT']
  .map((h) => `## ${h}\n${h === 'FILES' ? '- work.ts' : '- carry on'}`)
  .join('\n\n')
const ACCEPTED = 'CHECK 1: exit 0\n\nRead work.ts and ran the check. It matches.'

const verdict = (outcome: Verdict['outcome'], detail: string): Verdict => ({
  outcome,
  confidence: outcome === 'timed_out' ? 'uncertain' : 'proven',
  provenance: [{ source: outcome === 'timed_out' ? 'watchdog' : 'hook', detail }],
})
const BROKE_OFF = verdict('unknown_abnormal_end', 'the turn broke off')
const timedOut = (who: string) => verdict('timed_out', `${who}: no Stop`)
const lateStop = (who: string) => verdict('completed', `${who}: the late Stop`)

/**
 * A session whose reader can be stopped in front of a chosen event, and that takes commands.
 *
 * The gate stretches a window that is otherwise a few microtasks: an event the session HAS emitted
 * and the relay has not yet been handed. Nothing is emitted after the close, and the stream still
 * ends, so this is only delivery being slow.
 */
class GatedSession extends FakeRotationSession {
  /** Delivery stops in front of the first event this accepts, until `open()`. */
  holdAt: ((e: AgentEvent) => boolean) | undefined
  /** Settled when the relay's reader has finished with this stream, however it finished. */
  readonly readerDone: Promise<void>
  readonly commands: string[] = []
  /** Run as the session is closed, before its stream ends: what the close itself establishes. */
  onClose: (() => void) | undefined
  open!: () => void
  #opened: Promise<void>
  #done!: () => void

  constructor(sessionId: string, agent: string, replies: string[] = []) {
    super(sessionId, agent, replies)
    this.#opened = new Promise((r) => (this.open = r))
    this.readerDone = new Promise((r) => (this.#done = r))
  }

  override events(): AsyncIterable<AgentEvent> {
    return this.#gated(super.events())
  }

  async *#gated(inner: AsyncIterable<AgentEvent>): AsyncGenerator<AgentEvent> {
    try {
      for await (const e of inner) {
        if (this.holdAt?.(e)) await this.#opened
        yield e
      }
    } finally {
      this.#done()
    }
  }

  override async close(mode?: CloseMode): Promise<void> {
    this.onClose?.()
    await super.close(mode)
  }

  /** A command opens a turn of its own, as the pty adapters' CLIs do, and it runs until ended. */
  async submitRaw(text: string): Promise<void> {
    this.commands.push(text)
    this.startTurnLate(text)
  }
}

const POLICY: CommandPolicy = {
  kind: 'declared',
  sourceVersion: 'test',
  commands: [
    { command: '/focus', disposition: 'allowed', description: 'an invented command.', reason: 'test', source: 'test' },
  ],
}

function repo(t: TestContext): string {
  const dir = tempDir(t, 'conclave-rot-bounds')
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: dir })
  git('init', '-q')
  writeFileSync(join(dir, 'work.ts'), 'export const answer = 42\n')
  writeFileSync(join(dir, '.gitignore'), '.conclave/\n')
  git('add', '.')
  git('commit', '-qm', 'init')
  return dir
}

/** `implementers` are handed out in order: one per seat, then each replacement as it is started. */
async function relayOf(
  t: TestContext,
  advisor: FakeRotationSession,
  implementers: FakeRotationSession[],
  over: Partial<RelayOptions> & { seats?: number; afterCapture?: () => void } = {},
): Promise<Relay> {
  const { seats = 1, afterCapture, ...opts } = over
  const registry = new AgentRegistry()
  for (const [agent, sessions] of Object.entries({ codex: [advisor], claude: [...implementers] })) {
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
      commandPolicy: POLICY,
      async create() {
        const next = sessions.shift()
        if (!next) throw new Error(`no session left for ${agent}`)
        return next
      },
    })
  }
  const list = ['implementer', 'implementer-2'].slice(0, seats).map((id) => ({ id, agent: 'claude', role: 'implementer' as const }))
  const relay = await Relay.start({
    registry,
    cwd: repo(t),
    lead: { id: 'advisor', agent: 'codex', role: 'advisor' },
    implementer: list[0]!,
    ...(seats > 1 ? { implementers: list } : {}),
    maxAdvisorTurns: 6,
    commandTurnOpenMs: 2_000,
    rotation: {
      checks: ['exit 0'],
      checkTimeoutMs: 30_000,
      onDegradation: 'automatic',
      ...(afterCapture ? { hooks: { afterCapture: async () => afterCapture() } } : {}),
    },
    ...opts,
  })
  t.after(() => relay.stop())
  return relay
}

/** Compact during the first WORKING turn, by generation alone so that no number is spent on it. */
function compactWhileWorking(s: FakeRotationSession): void {
  let sends = 0
  s.onSend = () => {
    if (sends++ === 1) s.compactionGeneration = 1
  }
}

/** A child on the CPU in every sample, which is the reading an answer is remembered on. */
const working = (pid: number): ChildLiveness => ({
  pid,
  presence: 'present',
  samples: [12, 15, 13],
  selfSamples: [12, 15, 13],
  busiestDescendant: [],
  descendants: 0,
  workingDescendants: 0,
  idle: false,
  measuredAt: Date.now(),
})

const seatOf = (relay: Relay, id = 'implementer') => relay.participants.find((p) => p.id === id)!
const gradeOf = (relay: Relay, what: RegExp) => relay.tasks().find(({ task }) => what.test(task.instruction))?.runtime
const was = (s: FakeRotationSession, what: string) => s.received.some((m) => m.includes(what))

// ---------------------------------------------------------------------------------------------
// A retired session's reader, still holding something it has not handed over.

/**
 * The run sits at a pause over the newest session's failed turn 1, and a session retired on the
 * way there is then let speak. `retired` picks which: the ORIGINAL, or the first REPLACEMENT.
 */
async function lateWord(t: TestContext, retired: 'original' | 'first replacement', say: (s: GatedSession) => void, holdAt: (e: AgentEvent) => boolean) {
  const old = new GatedSession('old', 'claude', ['ack', 'First done.'])
  const one = new GatedSession('fresh-1', 'claude', [ACCEPTED, 'Second done.'])
  const two = new GatedSession('fresh-2', 'claude', [ACCEPTED, 'Third, half'])
  const twice = retired === 'first replacement'
  const speaker = twice ? one : old
  const last = twice ? two : one
  speaker.holdAt = holdAt
  compactWhileWorking(old)
  if (twice) compactWhileWorking(one)
  last.endTurn = { index: 1, verdict: BROKE_OFF }
  const advisor = new FakeRotationSession('advisor', 'codex', [
    'Do the first thing.', HANDOFF, 'Do the second thing.', ...(twice ? [HANDOFF, 'Do the third thing.'] : []), 'DONE',
  ])
  let captures = 0
  const relay = await relayOf(t, advisor, [old, one, two], {
    // Inside the transaction that retires the speaker, so it is still in service as it speaks.
    afterCapture: () => {
      if (++captures === (twice ? 2 : 1)) say(speaker)
    },
  })
  const seen: RelayEvent[] = []
  void (async () => {
    for await (const e of relay.observe()) seen.push(e)
  })()
  const run = relay.start('Keep the work moving.')
  const pause = await run.untilPause()
  assert.ok(pause, 'the newest session’s failure pauses the run')
  assert.equal(pause.reason, 'turn_incomplete')
  assert.equal(seatOf(relay).session, last)
  assert.equal(speaker.state, 'terminated', 'the speaker left service before it is let speak')

  const turns = relay.turnsTaken
  const shown = seen.length
  speaker.open()
  await speaker.readerDone
  // The observer is a queue of its own behind the reader.
  await new Promise((r) => setImmediate(r))
  return {
    run,
    pause,
    got: {
      forwarded: seen.slice(shown).filter((e) => e.type === 'activity').map((e) => (e.type === 'activity' ? e.event.type : '')),
      permissions: relay.permissionsPending(),
      charged: relay.turnsTaken - turns,
    },
  }
}
const SILENT = { forwarded: [], permissions: [], charged: 0 }

for (const retired of ['original', 'first replacement'] as const) {
  test(`the retired ${retired}'s late signal does not withdraw the next session's verdict (#621)`, async (t) => {
    const { run, pause } = await lateWord(
      t,
      retired,
      // Withdraws the speaker's OWN turn 1, which ended at the number the pause rests on.
      (s) => s.lateSignal(lateStop(s.sessionId)),
      (e) => e.type === 'revision',
    )
    assert.deepEqual(
      { superseded: pause.superseded?.note, state: run.state },
      { superseded: undefined, state: 'paused' },
      'the question in front of the operator is about another session',
    )
    await run.abort()
  })

  test(`the retired ${retired}'s late activity is not the seat's (#621)`, async (t) => {
    const at = { at: Date.now(), provisional: false }
    const { run, got } = await lateWord(
      t,
      retired,
      (s) => {
        s.emit({ ...at, type: 'turn_start', prompt: 'self', unsolicited: true, seq: 90 })
        s.emit({ ...at, type: 'permission_requested', tool: 'Bash', input: {}, seq: 91 })
      },
      (e) => e.seq === 90,
    )
    assert.deepEqual(got, SILENT, 'no activity, no prompt to answer, and no turn charged')
    await run.abort()
  })
}

// ---------------------------------------------------------------------------------------------
// The turns a command opens, remembered by key alone.

const COMMAND = 'COMMAND: /focus on the parser'
/** Far past the send precondition below, so a wait that was wrongly BOUNDED has expired by then. */
const BOUND_MS = 50
const PAST_BOUND_MS = 600

for (const ended of [true, false]) {
  test(`a command turn the retired session ${ended ? 'finished' : 'never finished'} does not hold its replacement (#621)`, async (t) => {
    const old = new GatedSession('old', 'claude', ['ack'])
    const fresh = new GatedSession('fresh', 'claude', [ACCEPTED, 'Second done.'])
    // The advisor's reply after the command fails, which is a pause with the command still running.
    const advisor = new FakeRotationSession('advisor', 'codex', [COMMAND, 'Do the second thing.', HANDOFF, 'Do the second thing.', 'DONE'])
    advisor.endTurn = { index: 1, verdict: BROKE_OFF }
    const relay = await relayOf(t, advisor, [old, fresh])
    const run = relay.start('Keep the work moving.')
    assert.ok(await run.untilPause())
    assert.deepEqual(old.commands, ['/focus on the parser'])
    assert.ok(activeTurn(seatOf(relay).events), 'the command’s turn is still open')
    if (ended) {
      old.endTurnLate(lateStop('command'))
      await waitFor(() => !activeTurn(seatOf(relay).events), { within: 5_000, describe: 'the command’s turn to end' })
    }
    assert.equal((await run.rotateImplementer('a fresh reader')).status, 'rotated')
    assert.equal(activeTurn(seatOf(relay).events), undefined, 'and the replacement is between turns')
    await run.continue()
    await waitFor(() => was(fresh, 'second thing') || run.state !== 'running', {
      within: 5_000,
      describe: 'the replacement to be sent its instruction',
    })
    assert.ok(was(fresh, 'second thing'), run.outcome?.detail)
    await run.abort()
  })
}

test('a command turn is still waited for after a rotation that rolled back (#621)', async (t) => {
  const old = new GatedSession('old', 'claude', ['ack', '', 'Second done.'])
  const rejected = new GatedSession('rejected', 'claude', ['CHECK 1: exit 3'])
  const advisor = new FakeRotationSession('advisor', 'codex', [COMMAND, 'Do the second thing.', HANDOFF, 'Do the second thing.', 'DONE'])
  advisor.endTurn = { index: 1, verdict: BROKE_OFF }
  const relay = await relayOf(t, advisor, [old, rejected], { sendPreconditionMs: BOUND_MS })
  const run = relay.start('Keep the work moving.')
  assert.ok(await run.untilPause())
  assert.equal((await run.rotateImplementer('a fresh reader')).status, 'rolled_back')
  await run.continue()
  await new Promise((r) => setTimeout(r, PAST_BOUND_MS))
  assert.equal(run.state, 'running', `the run gave up on a turn it asked for: ${run.outcome?.detail}`)
  assert.ok(!was(old, 'second thing'), 'nothing is sent into the command’s turn')
  old.endTurnLate(lateStop('command'))
  assert.equal((await run.result()).reason, 'done')
  assert.ok(was(old, 'second thing'))
})

for (const keys of ['distinct', 'repeated'] as const) {
  // Both sessions of a pair share an id when repeated, and the fake mints its keys from that.
  const id = (n: string) => (keys === 'repeated' ? 'unkeyed' : n)

  test(`a replacement's command turn is waited for, its key ${keys} in the retired session (#621)`, async (t) => {
    const old = new GatedSession(id('old'), 'claude', ['ack', 'First done.'])
    const fresh = new GatedSession(id('fresh'), 'claude', [ACCEPTED, 'Second done.'])
    compactWhileWorking(old)
    const advisor = new FakeRotationSession('advisor', 'codex', ['Do the first thing.', HANDOFF, `${COMMAND}\nDo the second thing.`, 'DONE'])
    const relay = await relayOf(t, advisor, [old, fresh], { sendPreconditionMs: BOUND_MS })
    const run = relay.start('Keep the work moving.')
    await waitFor(() => fresh.commands.length > 0, { within: 20_000, describe: 'the command' })
    await new Promise((r) => setTimeout(r, PAST_BOUND_MS))
    assert.ok(!was(fresh, 'second thing'), 'nothing is sent into the command’s turn')
    assert.equal(run.state, 'running', `the run gave up on a turn it asked for: ${run.outcome?.detail}`)
    fresh.endTurnLate(lateStop('command'))
    assert.equal((await run.result()).reason, 'done')
    assert.ok(was(fresh, 'second thing'))
  })

  test(`one seat's command turn survives another seat's turn with a ${keys} key (#621)`, async (t) => {
    const lead = new GatedSession(id('lead'), 'claude', ['ack', '', 'Lead done.'])
    const other = new GatedSession(id('other'), 'claude', ['ack', 'Other one.', 'Other two.'])
    const advisor = new FakeRotationSession('advisor', 'codex', [
      '@seat implementer-2: Other first.',
      `${COMMAND}\n@seat implementer-2: Other second.\n@seat implementer: Lead work.`,
      'DONE', 'DONE', 'DONE',
    ])
    const relay = await relayOf(t, advisor, [lead, other], { seats: 2, sendPreconditionMs: BOUND_MS })
    const run = relay.start('Keep the work moving.')
    await waitFor(() => was(other, 'Other second.') || run.state !== 'running', { within: 20_000, describe: 'the other seat’s second turn' })
    await new Promise((r) => setTimeout(r, PAST_BOUND_MS))
    assert.equal(run.state, 'running', `the run gave up on a turn it asked for: ${run.outcome?.detail}`)
    assert.ok(!was(lead, 'Lead work.'), 'nothing is sent into the command’s turn')
    lead.endTurnLate(lateStop('command'))
    await run.result()
    assert.ok(was(lead, 'Lead work.'), run.outcome?.detail)
  })
}

test('a command both sessions were given is watched for in the replacement’s own turns (#621)', async (t) => {
  const old = new GatedSession('old', 'claude', ['ack', '', 'First done.'])
  const fresh = new GatedSession('fresh', 'claude', [ACCEPTED, '', 'Second done.'])
  compactWhileWorking(old)
  const advisor = new FakeRotationSession('advisor', 'codex', [
    `${COMMAND}\nDo the first thing.`, HANDOFF, `${COMMAND}\nDo the second thing.`, 'DONE',
  ])
  const relay = await relayOf(t, advisor, [old, fresh], { sendPreconditionMs: BOUND_MS })
  const run = relay.start('Keep the work moving.')
  await waitFor(() => old.commands.length > 0, { within: 10_000, describe: 'the first command' })
  old.endTurnLate(lateStop('command'))
  await waitFor(() => fresh.commands.length > 0, { within: 10_000, describe: 'the same command, after the rotation' })
  await new Promise((r) => setTimeout(r, PAST_BOUND_MS))
  assert.ok(!was(fresh, 'second thing'), 'nothing is sent into the command’s turn')
  fresh.endTurnLate(lateStop('command'))
  await waitFor(() => was(fresh, 'second thing') || run.state !== 'running', { within: 5_000, describe: 'its instruction, once the command has ended' })
  assert.equal((await run.result()).reason, 'done')
})

test('an ending from before a command does not end the command’s turn (#300)', async (t) => {
  const only = new GatedSession('only', 'claude', ['ack', '', 'Done.'])
  const advisor = new FakeRotationSession('advisor', 'codex', [`${COMMAND}\nDo the one thing.`, 'DONE'])
  const relay = await relayOf(t, advisor, [only], { sendPreconditionMs: BOUND_MS })
  // It names no turn, so by its key alone it would answer for any.
  only.emit({ type: 'turn_end', verdict: BROKE_OFF, synthesized: false, seq: 900, at: Date.now(), provisional: false })
  await waitFor(() => seatOf(relay).events.some((e) => e.seq === 900), { within: 5_000, describe: 'the earlier ending' })
  const run = relay.start('Keep the work moving.')
  await waitFor(() => only.commands.length > 0, { within: 10_000, describe: 'the command' })
  await new Promise((r) => setTimeout(r, PAST_BOUND_MS))
  assert.equal(run.state, 'running', `the run gave up on a turn it asked for: ${run.outcome?.detail}`)
  assert.ok(!was(only, 'one thing'), 'nothing is sent into the command’s turn')
  only.endTurnLate(lateStop('command'))
  assert.equal((await run.result()).reason, 'done')
})

// ---------------------------------------------------------------------------------------------
// `activeTurn`, over a stream that holds two sessions.

test('activeTurn answers for the replacement, across a turn the retired session left open (#621)', async (t) => {
  const old = new GatedSession('unkeyed', 'claude', ['ack', 'First, half'])
  const fresh = new GatedSession('unkeyed', 'claude', [ACCEPTED, 'Second, half'])
  old.holdTurn = 1
  fresh.holdTurn = 1
  const advisor = new FakeRotationSession('advisor', 'codex', ['Do the first thing.', HANDOFF, 'Do the second thing.', 'DONE'])
  const relay = await relayOf(t, advisor, [old, fresh])
  const run = relay.start('Keep the work moving.')
  await waitFor(() => old.holding, { within: 10_000, describe: 'the first working turn' })
  // A deadline that could not say the child stopped: reported, and the turn still open.
  old.emit({
    type: 'turn_end', verdict: timedOut('old'), synthesized: false, transportOpen: true,
    seq: 4, at: Date.now(), provisional: false,
  })
  assert.ok(await run.untilPause())
  assert.ok(activeTurn(seatOf(relay).events)?.timedOut, 'the retired session’s turn is open')

  assert.equal((await run.rotateImplementer('a fresh reader')).status, 'rotated')
  assert.equal(activeTurn(seatOf(relay).events), undefined, 'it did not come across')

  await run.continue()
  await waitFor(() => fresh.holding, { within: 10_000, describe: 'the replacement’s working turn' })
  await waitFor(() => activeTurn(seatOf(relay).events) !== undefined, { within: 5_000, describe: 'its turn to read as open' })
  assert.equal(activeTurn(seatOf(relay).events)!.timedOut, undefined, 'and it is the replacement’s own')
  fresh.releaseTurn()
  await waitFor(() => activeTurn(seatOf(relay).events) === undefined, { within: 5_000, describe: 'its turn to read as closed' })
  await run.result()
})

// ---------------------------------------------------------------------------------------------
// The operator's wait, remembered by seat and number.

for (const made of ['before', 'after'] as const) {
  test(`a wait on the retired session’s turn, made ${made} rotating, is not inherited by its replacement’s (#621)`, async (t) => {
    const old = new GatedSession('old', 'claude', ['ack', 'First, half'])
    const fresh = new GatedSession('fresh', 'claude', [ACCEPTED, 'Second, half'])
    old.endTurn = { index: 1, verdict: timedOut('old') }
    fresh.endTurn = { index: 1, verdict: timedOut('fresh') }
    const advisor = new FakeRotationSession('advisor', 'codex', ['Do the first thing.', HANDOFF, 'Do the second thing.', 'DONE'])
    const relay = await relayOf(t, advisor, [old, fresh])
    const run = relay.start('Keep the work moving.')
    const first = await run.untilPause()
    assert.ok(first)
    const wait = () => assert.ok(run.wait({ at: Date.now(), until: Date.now() + 3_600_000, detail: 'the old child is healthy' }))
    if (made === 'before') wait()
    assert.equal((await run.rotateImplementer('a fresh reader')).status, 'rotated')
    // The pause outlives the session it is about, so it can still be answered afterwards.
    if (made === 'after') wait()
    await run.continue()
    const second = await run.untilPause()
    assert.ok(second)
    assert.deepEqual(second.verdictOf, first.verdictOf, 'the premise: same seat, same number, another session')
    assert.equal(second.waiting, undefined, 'nobody has looked at this child')
    await run.abort()
  })
}

test('an unexpired wait outlives a rotation that rolled back (#621)', async (t) => {
  const old = new GatedSession('old', 'claude', ['ack', 'First, half', 'Second, half'])
  const rejected = new GatedSession('rejected', 'claude', ['CHECK 1: exit 3'])
  old.endTurn = { index: 1, verdict: timedOut('old') }
  old.holdTurn = 2
  const advisor = new FakeRotationSession('advisor', 'codex', ['Do the first thing.', HANDOFF, 'Do the second thing.', 'DONE'])
  const relay = await relayOf(t, advisor, [old, rejected])
  const run = relay.start('Keep the work moving.')
  const first = await run.untilPause()
  assert.ok(first)
  const until = Date.now() + 3_600_000
  assert.ok(run.wait({ at: Date.now(), until }))
  assert.equal((await run.rotateImplementer('a fresh reader')).status, 'rolled_back')
  assert.equal(run.pause?.waiting?.until, until, 'the standing pause keeps its answer')
  await run.continue()
  await waitFor(() => old.holding, { within: 10_000, describe: 'the restored session’s next turn' })
  // A number no adapter would give twice in one session. It is the only way to have the relay
  // itself raise a second pause on it, which is what shows the wait is still where it was.
  old.emit({
    type: 'turn_end', verdict: timedOut('old, again'), synthesized: false,
    seq: first.verdictOf!.endSeq, at: Date.now(), provisional: false,
  })
  const second = await run.untilPause()
  assert.ok(second)
  assert.notEqual(second, first)
  assert.deepEqual(second.verdictOf, first.verdictOf)
  assert.equal(second.waiting?.until, until)
  await run.abort()
})

// ---------------------------------------------------------------------------------------------
// Late signals that are genuine, which whatever keeps the others out must not.

for (const ends of ['rotated', 'rolled_back'] as const) {
  test(`a late signal DURING a rotation that is ${ends} resumes the run once it has settled (#636)`, async (t) => {
    const old = new GatedSession('old', 'claude', ['ack', 'First done.', 'Second done.'])
    const fresh = new GatedSession('fresh', 'claude', [ends === 'rotated' ? ACCEPTED : 'CHECK 1: exit 3', 'Second done.'])
    old.endTurn = { index: 1, verdict: timedOut('old') }
    const advisor = new FakeRotationSession('advisor', 'codex', ['Do the first thing.', HANDOFF, 'Do the second thing.', 'DONE'])
    const relay = await relayOf(t, advisor, [old, fresh], { afterCapture: () => old.lateSignal(lateStop('old')) })
    const run = relay.start('Keep the work moving.')
    const pause = await run.untilPause()
    assert.ok(pause)
    // Read as the replacement is asked to prove itself, which is after the signal was heard.
    let during: { superseded: string | undefined; state: string } | undefined
    fresh.onSend = () => (during ??= { superseded: pause.superseded?.verdict?.outcome, state: run.state })
    assert.equal((await run.rotateImplementer('a fresh reader')).status, ends)
    assert.deepEqual(during, { superseded: 'completed', state: 'paused' }, 'told at once, and not resumed under the rotation')
    assert.match(pause.superseded!.note, /will resume when the rotation in progress has settled/, 'and told the truth')
    const next = await run.settled()
    assert.equal(next.kind, 'ended', next.kind === 'paused' ? next.pause.detail : undefined)
    assert.equal(run.outcome!.reason, 'done', run.outcome!.detail)
    const [takes, not] = ends === 'rotated' ? [fresh, old] : [old, fresh]
    assert.ok(was(takes, 'second thing') && !was(not, 'second thing'), 'the work goes to the session in service')
  })
}

test('a resume held for a rotation waits for EVERY rotation, not only its own seat’s (#636)', async (t) => {
  const one = new GatedSession('one', 'claude', ['ack', 'One done.'])
  const two = new GatedSession('two', 'claude', ['ack'])
  const freshOne = new GatedSession('one-fresh', 'claude', [ACCEPTED])
  const freshTwo = new GatedSession('two-fresh', 'claude', [ACCEPTED])
  one.endTurn = { index: 1, verdict: timedOut('one') }
  const advisor = new FakeRotationSession('advisor', 'codex', ['@seat implementer: One work.', HANDOFF, HANDOFF, 'DONE', 'DONE'])
  let captures = 0
  const relay = await relayOf(t, advisor, [one, two, freshOne, freshTwo], {
    seats: 2,
    afterCapture: () => {
      if (++captures === 1) one.lateSignal(lateStop('one'))
    },
  })
  const run = relay.start('Keep the work moving.')
  const pause = await run.untilPause()
  assert.ok(pause)
  // The second begins while the first is being proved, which is when the advisor is free again.
  let second: Promise<{ status: string }> | undefined
  let during: string | undefined
  freshOne.onSend = () => void (second ??= relay.rotateSeat('implementer-2', 'from outside the run'))
  freshTwo.onSend = () => (during ??= run.state)
  assert.equal((await relay.rotateSeat('implementer', 'a fresh reader')).status, 'rotated')
  assert.equal(pause.superseded?.verdict?.outcome, 'completed', 'the premise: a resume is owed')
  assert.ok(second, 'the premise: the other rotation had begun')
  assert.equal((await second).status, 'rotated')
  assert.equal(during, 'paused', 'the other seat was still changing hands')
  assert.equal((await run.result()).reason, 'done')
})

test('a resume held for a rotation is dropped when that pause has been answered (#636)', async (t) => {
  const old = new GatedSession('old', 'claude', ['ack', 'First done.'])
  const fresh = new GatedSession('fresh', 'claude', [ACCEPTED])
  old.endTurn = { index: 1, verdict: timedOut('old') }
  const advisor = new FakeRotationSession('advisor', 'codex', ['Do the first thing.', HANDOFF, 'Do the second thing.', 'DONE'])
  const relay = await relayOf(t, advisor, [old, fresh], { afterCapture: () => old.lateSignal(lateStop('old')) })
  const run = relay.start('Keep the work moving.')
  const pause = await run.untilPause()
  assert.ok(pause)
  // The operator aborts while the replacement is proving itself.
  let aborted: Promise<unknown> | undefined
  fresh.onSend = () => {
    aborted ??= run.abort()
  }
  await run.rotateImplementer('a fresh reader')
  await aborted
  assert.equal((await run.result()).reason, 'stopped')
  assert.equal(pause.superseded?.verdict?.outcome, 'completed', 'the premise: a resume was pending')
  assert.ok(!relay.log.some((m) => /^resuming:/.test(m.text)), 'and nothing says the run resumed')
})

test('a retired ending is not withdrawn by what the replacement says after it (#621)', async (t) => {
  // The ending comes FIRST here, so searching only what follows it is no protection. The seat is
  // rotated as its pause is being prepared: its turn is graded, and its verdict is read once more
  // after the child has been measured.
  const old = new GatedSession('old', 'claude', ['ack', 'First, half'])
  const fresh = new GatedSession('fresh', 'claude', [ACCEPTED])
  old.childPid = 4242
  old.endTurn = { index: 1, verdict: BROKE_OFF }
  const advisor = new FakeRotationSession('advisor', 'codex', ['Do the first thing.', HANDOFF, 'DONE'])
  let rotated: string | undefined
  const relay: Relay = await relayOf(t, advisor, [old, fresh], {
    liveness: async () => {
      if (rotated === undefined) {
        rotated = 'asked'
        rotated = (await relay.rotateImplementer('from outside the run')).status
        const at = { at: Date.now(), provisional: false }
        const refused = { ...BROKE_OFF, modelRefusal: { code: 'model_not_found', subreason: 'test' } }
        fresh.emit({ ...at, type: 'revision', reason: 'late_signal', replaces: [4], provenance: [], seq: 50 })
        fresh.emit({ ...at, type: 'turn_end', verdict: refused, synthesized: false, seq: 51 })
        await waitFor(() => seatOf(relay).events.at(-1)?.seq === 51, { within: 5_000, describe: 'both events to be read' })
      }
      throw new Error('no reading')
    },
  })
  const run = relay.start('Keep the work moving.')
  const pause = await run.untilPause()
  assert.ok(pause)
  assert.equal(rotated, 'rotated')
  assert.equal(pause.verdictOf?.endSeq, 4, 'the premise: the number the replacement’s revision names')
  assert.equal(pause.modelRefusal, undefined, 'the refusal is not this ending’s')
  assert.match(pause.detail, /unknown_abnormal_end/)
  await run.abort()
})

test('an answer about a retired ending is not taken for one about the replacement’s (#621)', async (t) => {
  // The same window. Both endings read exactly alike, down to the child's reading, so only whose
  // they are keeps the second from being answered by the first.
  const old = new GatedSession('old', 'claude', ['ack', 'First, half'])
  const fresh = new GatedSession('fresh', 'claude', [ACCEPTED, 'Second, half'])
  old.childPid = fresh.childPid = 4242
  old.endTurn = { index: 1, verdict: timedOut('either') }
  fresh.endTurn = { index: 1, verdict: timedOut('either') }
  const advisor = new FakeRotationSession('advisor', 'codex', ['Do the first thing.', HANDOFF, 'Do the second thing.', 'DONE'])
  let asked = false
  const relay: Relay = await relayOf(t, advisor, [old, fresh], {
    liveness: async (pid) => {
      if (!asked) {
        asked = true
        assert.equal((await relay.rotateImplementer('from outside the run')).status, 'rotated')
      }
      return working(pid)
    },
  })
  const run = relay.start('Keep the work moving.')
  const first = await run.untilPause()
  assert.ok(first)
  assert.equal(seatOf(relay).session, fresh, 'the premise: the seat had changed hands before it was asked')
  assert.ok(run.wait({ at: Date.now(), until: Date.now() + 3_600_000 }))
  await run.continue()
  const second = await run.untilPause()
  assert.ok(second, 'the replacement’s own timeout is a question nobody has answered')
  assert.deepEqual(second.verdictOf, first.verdictOf)
  assert.equal(second.waiting, undefined)
  await run.abort()
})

test('a replacement cannot withdraw the verdict its predecessor’s pause rests on (#621)', async (t) => {
  const old = new GatedSession('old', 'claude', ['ack', 'First, half'])
  const fresh = new GatedSession('fresh', 'claude', [ACCEPTED])
  old.endTurn = { index: 1, verdict: timedOut('old') }
  const advisor = new FakeRotationSession('advisor', 'codex', ['Do the first thing.', HANDOFF, 'DONE'])
  const relay = await relayOf(t, advisor, [old, fresh])
  const run = relay.start('Keep the work moving.')
  const pause = await run.untilPause()
  assert.ok(pause)
  assert.equal((await run.rotateImplementer('a fresh reader')).status, 'rotated')
  // Rotating does not answer the pause, so it is still up while the replacement is in the seat.
  const at = { at: Date.now(), provisional: false }
  fresh.emit({ ...at, type: 'revision', reason: 'late_signal', replaces: [pause.verdictOf!.endSeq], provenance: [], seq: 50 })
  fresh.emit({ ...at, type: 'turn_end', verdict: lateStop('fresh'), synthesized: false, seq: 51 })
  await waitFor(() => seatOf(relay).events.at(-1)?.seq === 51, { within: 5_000, describe: 'both events to be read' })
  assert.deepEqual({ superseded: pause.superseded, state: run.state }, { superseded: undefined, state: 'paused' })
  await run.abort()
})

test('a late signal AFTER a rollback still withdraws the verdict it is about (#621)', async (t) => {
  const old = new GatedSession('old', 'claude', ['ack', 'First done.', 'Second done.'])
  // Claims a check the arbiter sees pass, so it is rolled back having ended a turn of its own.
  const rejected = new GatedSession('rejected', 'claude', ['CHECK 1: exit 3'])
  old.endTurn = { index: 1, verdict: timedOut('old') }
  const advisor = new FakeRotationSession('advisor', 'codex', ['Do the first thing.', HANDOFF, 'Do the second thing.', 'DONE'])
  const relay = await relayOf(t, advisor, [old, rejected])
  const run = relay.start('Keep the work moving.')
  const pause = await run.untilPause()
  assert.ok(pause)
  assert.equal((await run.rotateImplementer('a fresh reader')).status, 'rolled_back')
  old.lateSignal(lateStop('old'))
  assert.equal((await run.result()).reason, 'done')
  assert.equal(pause.superseded?.verdict?.outcome, 'completed')
  assert.ok(was(old, 'second thing'), 'the restored session goes on')
})

for (const when of ['before the pause', 'at the pause'] as const) {
  test(`a replacement's own late signal withdraws its own verdict, ${when} (#621)`, async (t) => {
    const old = new GatedSession('old', 'claude', ['ack', 'First done.'])
    const fresh = new GatedSession('fresh', 'claude', [ACCEPTED, 'Second done.'])
    compactWhileWorking(old)
    // The retired session withdrew the same number, so taking the wrong one is possible.
    if (when === 'before the pause') old.endTurn = { index: 1, verdict: timedOut('old'), withdraw: lateStop('old') }
    fresh.endTurn = {
      index: 1,
      verdict: timedOut('fresh'),
      ...(when === 'before the pause' ? { withdraw: lateStop('fresh') } : {}),
    }
    const advisor = new FakeRotationSession('advisor', 'codex', ['Do the first thing.', HANDOFF, 'Do the second thing.', 'DONE'])
    const relay = await relayOf(t, advisor, [old, fresh])
    const run = relay.start('Keep the work moving.')
    const pause = await run.untilPause()
    if (when === 'at the pause') {
      assert.ok(pause)
      fresh.lateSignal(lateStop('fresh'))
      assert.equal((await run.result()).reason, 'done')
      assert.equal(pause.superseded?.verdict?.provenance[0]?.detail, 'fresh: the late Stop')
      return
    }
    assert.equal(pause, undefined, 'withdrawn before anyone was asked')
    const second = gradeOf(relay, /second thing/)
    assert.deepEqual(second?.grade, { outcome: 'completed', superseded: true })
    assert.equal(second?.end?.verdict.provenance[0]?.detail, 'fresh: the late Stop', 'graded on its OWN ending')
  })
}

// ---------------------------------------------------------------------------------------------
// Two seats, whose numbers run in step for the whole run.

test('one seat’s rotation and late signals leave another seat’s verdict and wait alone (#621)', async (t) => {
  const one = new GatedSession('one', 'claude', ['ack', 'One done.'])
  const two = new GatedSession('two', 'claude', ['ack', 'Two, half'])
  const fresh = new GatedSession('one-fresh', 'claude', [ACCEPTED, 'One again, half'])
  one.endTurn = { index: 1, verdict: timedOut('one') }
  two.endTurn = { index: 1, verdict: timedOut('two') }
  const advisor = new FakeRotationSession('advisor', 'codex', [
    '@seat implementer: One work.', HANDOFF, '@seat implementer-2: Two work.', 'DONE', 'DONE',
  ])
  const relay = await relayOf(t, advisor, [one, two, fresh], { seats: 2 })
  const run = relay.start('Keep the work moving.')
  const first = await run.untilPause()
  assert.equal(first?.verdictOf?.participant, 'implementer')
  assert.ok(run.wait({ at: Date.now(), until: Date.now() + 3_600_000 }))
  assert.equal((await relay.rotateSeat('implementer', 'a fresh reader')).status, 'rotated')
  await run.continue()
  const second = await run.untilPause()
  assert.ok(second)
  assert.deepEqual(second.verdictOf, { participant: 'implementer-2', endSeq: first!.verdictOf!.endSeq }, 'the same number, another seat')
  assert.equal(second.waiting, undefined)

  // The other seat's NEW session takes back an ending with that number.
  const before = seatOf(relay).events.length
  fresh.emit({ type: 'revision', reason: 'late_signal', replaces: [second.verdictOf!.endSeq], provenance: [], seq: 50, at: Date.now(), provisional: false })
  await waitFor(() => seatOf(relay).events.length > before, { within: 5_000, describe: 'the revision to be read' })
  assert.equal(second.superseded, undefined)
  assert.equal(gradeOf(relay, /Two work/)?.grade?.outcome, 'timed_out')

  // And its own does reach it.
  two.lateSignal(lateStop('two'))
  await waitFor(() => second.superseded?.verdict !== undefined, { within: 5_000, describe: 'the seat’s own late signal' })
  await run.result()
})

// ---------------------------------------------------------------------------------------------
// Teardown, which waits for the reader of the session it has just closed.

for (const rotations of [0, 1, 2]) {
  test(`stop() hears the verdict the close establishes, after ${rotations} rotation(s) (#637)`, async (t) => {
    const sessions = [0, 1, 2].map((n) => new GatedSession(`s${n}`, 'claude', n === 0 ? [] : [ACCEPTED]))
    const relay = await relayOf(t, new FakeRotationSession('advisor', 'codex', [HANDOFF, HANDOFF]), sessions)
    for (let n = 0; n < rotations; n++) assert.equal((await relay.rotateImplementer('a fresh reader')).status, 'rotated')
    const live = sessions[rotations]!
    assert.equal(seatOf(relay).session, live)
    live.startTurnLate()
    live.holdAt = (e) => e.type === 'turn_end'
    live.onClose = () => {
      live.endTurnLate(lateStop('the close'))
      // Long after an unwaited `stop()` has returned, and no bound at all on one that waits.
      setTimeout(live.open, 250)
    }
    await relay.stop()
    const last = seatOf(relay).events.at(-1)
    assert.equal(last?.type === 'turn_end' && last.verdict.provenance[0]?.detail, 'the close: the late Stop')
  })
}

// ---------------------------------------------------------------------------------------------
// A report that came back while the run was paused on another seat, and is waiting its turn.

test('a seat whose report is queued cannot be rotated, and its pause is then its own (#621)', async (t) => {
  // Were it allowed, the report would be graded against a session that did not write it.
  const one = new GatedSession('one', 'claude', ['ack', 'One, half'])
  const two = new GatedSession('two', 'claude', ['ack', 'Two, half'])
  const unused = new GatedSession('unused', 'claude', [ACCEPTED])
  one.endTurn = { index: 1, verdict: BROKE_OFF }
  two.endTurn = { index: 1, verdict: timedOut('two') }
  two.holdTurn = 1
  const advisor = new FakeRotationSession('advisor', 'codex', [
    '@seat implementer: One work.\n@seat implementer-2: Two work.', HANDOFF, 'DONE', 'DONE', 'DONE',
  ])
  const relay = await relayOf(t, advisor, [one, two, unused], { seats: 2 })
  const run = relay.start('Keep the work moving.')
  const first = await run.untilPause()
  assert.equal(first?.verdictOf?.participant, 'implementer')
  await waitFor(() => two.holding, { within: 5_000, describe: 'the second seat’s turn' })
  two.releaseTurn()
  await waitFor(() => gradeOf(relay, /Two work/)?.state === 'reported', { within: 10_000, describe: 'its report to be queued' })
  assert.equal(gradeOf(relay, /Two work/)?.grade, undefined, 'the premise: back, and not graded')

  await assert.rejects(() => relay.rotateSeat('implementer-2', 'from outside the run'), /has not been observed and graded/)
  assert.equal(seatOf(relay, 'implementer-2').session, two)

  await run.continue()
  const second = await run.untilPause()
  assert.equal(second?.verdictOf?.participant, 'implementer-2')
  two.lateSignal(lateStop('two'))
  await waitFor(() => second?.superseded?.verdict !== undefined, { within: 5_000, describe: 'its own late signal' })
  await run.abort().catch(() => {})
})

test('a retired session is let go while the seat keeps its events (#621)', async (t) => {
  setFlagsFromString('--expose-gc')
  const gc = runInNewContext('gc') as () => void
  const sessions = [new GatedSession('old', 'claude'), new GatedSession('fresh', 'claude', [ACCEPTED])]
  const old = new WeakRef(sessions[0]!)
  const said: AgentEvent = { type: 'tool_use', tool: 'Read', input: {}, seq: 77, at: Date.now(), provisional: false }
  sessions[0]!.emit(said)
  const relay = await relayOf(t, new FakeRotationSession('advisor', 'codex', [HANDOFF]), sessions.splice(0))
  assert.equal((await relay.rotateImplementer('a fresh reader')).status, 'rotated')
  await waitFor(() => (gc(), old.deref() === undefined), { within: 5_000, describe: 'the retired session to be collected' })
  assert.ok(seatOf(relay).events.includes(said), 'its history is still the seat’s')
})
