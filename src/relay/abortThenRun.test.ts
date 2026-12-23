/**
 * An abort ends ONE run; `stop()` ends the RELAY (#499).
 *
 *   node --test src/relay/abortThenRun.test.ts
 *
 * `RunHandle.abort()` and `Relay.stop()` both used to set the same `#stopped`, and nothing
 * cleared it, so the run after an abort found the relay "stopped" before it dispatched anything.
 * That flag has three readers and each gets its own test here:
 *
 *   (a) the run loop's `if (this.#stopped) return this.#end('stopped')` -- the reported symptom;
 *   (b) `#loop`'s stream reopen, `if (!this.#stopped) { #ended = false; #stream.reopen() }` --
 *       without it the next run emits no `run_end` of its own to a subscriber (#189's failure);
 *   (c) the public `relay.stopped`, which the session recorder reads to decide not to re-attach
 *       -- without it the next run's events never reach the session record on disk.
 *
 * Every case is run twice: once with the first run aborted mid-implementer-turn, and once with
 * the first run ending on DONE. The DONE variant is the control. It proves the fixture can drive
 * a second run to `done` at all, so a failure in the abort variant is the abort's doing and not
 * the harness's.
 *
 * The abort is the issue's own reproduction, taken all the way. "an abort note lapses with its
 * run" (`src/repl/checkpoint.test.ts`) also starts a second run after an abort. But it aborts that
 * run in its briefing turn, so it never reaches the check that ends it.
 */

import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { AgentSession } from '../contract/session.ts'
import { AgentRegistry } from '../registry/registry.ts'
import { NO_DEADLINE_CLOCKS } from '../registry/types.ts'
import { FakeRotationSession } from '../rotation/fakeSession.ts'
import { tempDir } from '../testkit/tempDir.ts'
import { waitFor } from '../testkit/waitFor.ts'
import { readSession, recordSession } from '../workspace/sessionRecord.ts'
import type { RelayEvent } from './observe.ts'
import { Relay } from './relay.ts'
import type { RunOutcome } from './run.ts'

function repo(t: TestContext): string {
  const dir = tempDir(t, 'conclave-abort-then-run')
  execFileSync('git', ['init', '-q'], { cwd: dir })
  writeFileSync(join(dir, 'work.ts'), 'export const answer = 42\n')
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

/** What the second run's advisor asks for, and so what the implementer must be seen to receive. */
const SECOND_INSTRUCTION = 'Wire the parser into the CLI.'

/** Bound a wait that would otherwise hang the suite, and say what it was waiting for. */
async function within<T>(ms: number, what: string, p: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms waiting for ${what}`)), ms)
  })
  try {
    return await Promise.race([p, timeout])
  } finally {
    clearTimeout(timer)
  }
}

type FirstEnding = 'abort' | 'done'

/**
 * A relay whose first run has ended, by abort mid-implementer-turn or by DONE.
 *
 * Both scripts spend the advisor's second reply inside run one. Under DONE that reply is the DONE.
 * Under an abort, the implementer's report is still delivered to the advisor as the turn drains,
 * and the reply to that delivery is the run's last advisor turn, which the abort leaves unrouted.
 * Either way the third reply is the one that instructs run two, and `instructed` below checks
 * that the instruction really reached the implementer, not only that the run ended `done`.
 */
async function afterFirstRun(t: TestContext, first: FirstEnding, opts: { record?: boolean } = {}) {
  // Registered BEFORE `repo` registers the directory's removal. Hooks run in the order they were
  // registered, and a recorder closed after its directory has gone reports a failed write.
  let teardown = async (): Promise<void> => {}
  t.after(() => teardown())
  const dir = repo(t)
  const advisor = new FakeRotationSession(
    'advisor',
    'codex',
    first === 'abort'
      ? ['Write the parser.', 'Noted.', SECOND_INSTRUCTION, 'DONE', 'DONE']
      : ['Write the parser.', 'DONE', SECOND_INSTRUCTION, 'DONE', 'DONE'],
  )
  const impl = new FakeRotationSession('impl', 'claude', ['ack', 'Wrote it.', 'ack', 'Wired it.', 'NONE', 'NONE'])
  const relay = await Relay.start({
    registry: registryOf({ codex: [advisor], claude: [impl] }),
    cwd: dir,
    lead: { id: 'advisor', agent: 'codex', role: 'advisor' },
    implementer: { id: 'implementer', agent: 'claude', role: 'implementer' },
    maxAdvisorTurns: 8,
  })
  const recording = opts.record
    ? recordSession(relay, {
        repoRoot: dir,
        id: 'abort-then-run',
        goal: 'Build the parser.',
        front: 'session',
        startedAt: Date.now(),
        build: 'test-build',
      })
    : undefined
  teardown = async () => {
    if (impl.holding) impl.releaseTurn()
    await relay.stop()
    await recording?.close()
  }

  const run = relay.start('Build the parser.')
  let outcome: RunOutcome
  if (first === 'abort') {
    // MID-TURN, which is the issue's step 1: the implementer has been sent its instruction and
    // has not answered. Index 1 is that turn; index 0 is the implementer's briefing.
    impl.holdTurn = 1
    await waitFor(() => impl.holding, { within: 10_000, describe: 'the implementer to be in its first-run turn' })
    const aborting = run.abort()
    impl.releaseTurn()
    outcome = await within(10_000, 'the aborted run to end', aborting)
    assert.equal(outcome.reason, 'stopped', 'precondition: the first run ended by its abort')
  } else {
    outcome = await within(10_000, 'the first run to end', run.result())
    assert.equal(outcome.reason, 'done', 'precondition: the control run ended on DONE')
  }
  assert.ok(
    !impl.received.some((m) => m.includes(SECOND_INSTRUCTION)),
    'precondition: nothing of the second run has reached the implementer yet',
  )
  return { dir, relay, impl, recording }
}

for (const first of ['abort', 'done'] as const) {
  const after = first === 'abort' ? 'after an abort mid-implementer-turn' : 'after a run that ended on DONE (control)'

  test(`(a) the next run is dispatched and ends done, ${after} (#499)`, async (t) => {
    const { relay, impl } = await afterFirstRun(t, first)
    const second = relay.start('Now wire it up.')
    const outcome = await within(10_000, 'the second run to end', second.result())
    assert.deepEqual(
      { reason: outcome.reason, instructed: impl.received.some((m) => m.includes(SECOND_INSTRUCTION)) },
      { reason: 'done', instructed: true },
      `the second run must instruct the implementer and end done; it ended ${JSON.stringify(outcome)}`,
    )
  })

  test(`(b) the next run emits its own run_end to a subscriber, ${after} (#499)`, async (t) => {
    const { relay } = await afterFirstRun(t, first)
    // How far the first run's history goes, so what is asserted below belongs to run two.
    const before = (await drainFor(relay.observe({ replay: true }), 500)).length
    const second = relay.start('Now wire it up.')
    // Subscribed once the second run has STARTED, which is when its stream is reopened. Replayed,
    // so the subscription sees the whole retained history -- and the second `run_end` in it can
    // only be the second run's own.
    const events = await drainFor(relay.observe({ replay: true }), 10_000)
    await within(10_000, 'the second run to end', second.result())
    const ends = events.slice(before).filter((e) => e.type === 'run_end')
    assert.deepEqual(
      ends.map((e) => (e as Extract<RelayEvent, { type: 'run_end' }>).reason),
      ['done'],
      `the second run must end its subscriber's stream with its own run_end; after the first run's ` +
        `${before} events the subscriber saw ${JSON.stringify(events.slice(before).map((e) => e.type))}`,
    )
  })

  test(`(c) the next run reaches the session record on disk, ${after} (#499)`, async (t) => {
    const { dir, relay, impl, recording } = await afterFirstRun(t, first, { record: true })
    const disk = () => readSession(dir, 'abort-then-run')!.status
    const events = () => readFileSync(recording!.recorder.eventsPath, 'utf8')

    // The implementer's next turn is held, so the run is visibly in flight when the document is read.
    impl.holdTurn = impl.received.length
    const second = relay.start('Now wire it up.')
    // The state and the outcome are the FRONT-END's writes: the console calls `recording.set` at
    // these two moments, and the recorder never writes either. They are written here the way the
    // console writes them, and what is asserted is that they reach the disk for the second run.
    // They are not sensitive to `relay.stopped` -- `set` writes whether or not the recorder is
    // still following. The two checks after them are the ones that are.
    recording!.set('running')
    await waitFor(() => impl.holding, { within: 10_000, describe: 'the implementer to be in its second-run turn' })
    assert.equal(disk().state, 'running', 'the second run must be recorded as running while it works')
    impl.releaseTurn()
    const outcome = await within(10_000, 'the second run to end', second.result())

    // THE RECORDER'S OWN WRITES, read before the `set` below, which writes `messages` itself and
    // would otherwise satisfy the count whether the recorder followed the run or not. The events
    // file has no other writer at all.
    await waitFor(() => disk().messages === relay.log.length && events().includes(SECOND_INSTRUCTION), {
      within: 3_000,
      describe: 'the recorder to catch up with the second run',
    }).catch(() => {})
    assert.deepEqual(
      { messages: disk().messages, eventsCarrySecondRun: events().includes(SECOND_INSTRUCTION) },
      { messages: relay.log.length, eventsCarrySecondRun: true },
      'the recorder must follow the second run onto disk',
    )

    recording!.set('ended', { outcome })
    const ended = disk()
    assert.deepEqual(
      { state: ended.state, outcome: ended.outcome?.reason },
      { state: 'ended', outcome: 'done' },
      `the second run's ending must reach the document: ${JSON.stringify(ended.outcome)}`,
    )
  })
}

test('stop() is permanent: a run started on a stopped relay dispatches nothing (#499)', async (t) => {
  // Pinned as it stands, and it must stay so whatever separates the two meanings of `#stopped`:
  // an abort ends one run, but `stop()` ends the relay, and its sessions are being closed.
  const { relay, impl } = await afterFirstRun(t, 'done')
  await relay.stop()
  assert.equal(relay.stopped, true)
  const sent = impl.received.length
  const late = relay.start('Now wire it up.')
  const outcome = await within(10_000, 'the late run to end', late.result())
  assert.deepEqual(
    { reason: outcome.reason, sentToImplementer: impl.received.length - sent },
    { reason: 'stopped', sentToImplementer: 0 },
    `a stopped relay must not dispatch; it ended ${JSON.stringify(outcome)}`,
  )
})

/** Every event a subscription delivers until it ends or `ms` passes, whichever is first. */
async function drainFor(stream: AsyncIterable<RelayEvent>, ms: number): Promise<RelayEvent[]> {
  const out: RelayEvent[] = []
  const it = stream[Symbol.asyncIterator]()
  const deadline = Date.now() + ms
  for (;;) {
    const left = deadline - Date.now()
    if (left <= 0) break
    let timer: NodeJS.Timeout | undefined
    const next = await Promise.race([
      it.next(),
      new Promise<'timeout'>((r) => (timer = setTimeout(() => r('timeout'), left))),
    ])
    clearTimeout(timer)
    if (next === 'timeout' || next.done) break
    out.push(next.value)
  }
  void it.return?.()
  return out
}
