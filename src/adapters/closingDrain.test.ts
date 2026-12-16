/**
 * A turn's closing message reaches `events()` before that turn's `turn_end` (#447).
 *
 * `Stop` is delivered before the child flushes its closing assistant record, on both CLIs, and
 * both adapters used to announce the ending without waiting for it. On the live stream every
 * report was one turn late and the last one was lost.
 *
 * Every adapter case runs over BOTH pty adapters, because the defect was the same three lines in
 * each and fixing one of a pair is how #185, #207 and #216 were each paid for twice. The child is
 * the stand-in in `fakeCli.ts`, scripted (`ORCH_FAKE_SCRIPT`) to write its transcript after its
 * own `Stop` has been answered; everything else is real.
 *
 *   node --test src/adapters/closingDrain.test.ts
 */

import { strict as assert } from 'node:assert'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { AgentEvent, AgentSession, TurnRecord } from '../contract/session.ts'
import { turnKey } from '../contract/session.ts'
import { ClaudePtyHookAdapter } from './claude.ts'
import { CLOSING_DRAIN_MS, ClosingDrain, closingRecordLanded } from './closingDrain.ts'
import { CodexPtyHookAdapter } from './codex.ts'
import { installFakeClis } from './fakeCli.ts'
import { TranscriptSessionView } from '../transcript/reconcile.ts'
import { wedgeOneTailPoll } from '../transcript/tailWedge.ts'
import { containAdapterRunDirs, tempDir } from '../testkit/tempDir.ts'

containAdapterRunDirs()
const { dir: RUN } = installFakeClis()

/** Well inside the bound, and far above the 50ms re-read: "landed", as opposed to "gave up". */
const PROMPT_MS = CLOSING_DRAIN_MS / 2

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

type Rec = Record<string, unknown>
interface Step {
  before?: Rec[]
  during?: { ms: number; record: Rec }[]
  permission?: boolean
  stopAfter?: number
  closing?: string
  after?: { ms: number; record: Rec }[]
  exit?: boolean
}

interface Agent {
  name: 'claude' | 'codex'
  start: (opts: { idleMs?: number }) => Promise<AgentSession>
  /** The turn opening, as this CLI writes it. `n` is the fake's turn number. */
  opened: (n: number, prompt: string) => Rec[]
  /** Text with the turn still running. */
  narration: (text: string) => Rec
  /** The closing message, and the record that ends the turn if that is a separate one. */
  closing: (n: number, text: string) => Rec[]
  /** A record that ends the turn while its text is still unwritten, then the text. */
  endedThenText: (n: number, text: string) => Rec[]
}

const assistant = (block: Rec, stop: string | null): Rec => ({
  type: 'assistant',
  message: { content: [block], stop_reason: stop },
})
const eventMsg = (payload: Rec): Rec => ({ type: 'event_msg', payload })
const base = { cwd: RUN, role: 'implementer', inputOwnership: 'mediated', readyTimeoutMs: 20_000 } as const

const AGENTS: Agent[] = [
  {
    name: 'claude',
    start: (o) => ClaudePtyHookAdapter.start({ ...base, ...o }),
    opened: (_n, prompt) => [{ type: 'user', message: { content: prompt } }],
    narration: (text) => assistant({ type: 'text', text }, 'tool_use'),
    closing: (_n, text) => [assistant({ type: 'text', text }, 'end_turn')],
    endedThenText: (_n, text) => [
      assistant({ type: 'thinking', thinking: '' }, 'end_turn'),
      assistant({ type: 'text', text }, 'end_turn'),
    ],
  },
  {
    name: 'codex',
    start: (o) => CodexPtyHookAdapter.start({ ...base, ...o }),
    opened: (n, prompt) => [
      eventMsg({ type: 'task_started', turn_id: `fake-turn-${n}` }),
      eventMsg({ type: 'user_message', message: prompt }),
    ],
    narration: (text) => eventMsg({ type: 'agent_message', message: text }),
    closing: (n, text) => [
      eventMsg({ type: 'agent_message', message: text }),
      eventMsg({ type: 'task_complete', turn_id: `fake-turn-${n}`, last_agent_message: text }),
    ],
    // Not a shape Codex has been seen to write; it is what shows this adapter passes the
    // announced text on rather than trusting the terminal record alone.
    endedThenText: (n, text) => [
      eventMsg({ type: 'task_complete', turn_id: `fake-turn-${n}`, last_agent_message: null }),
      eventMsg({ type: 'agent_message', message: text }),
    ],
  },
]

interface Seen {
  e: AgentEvent
  /** When it was delivered, as opposed to `e.at`, which for a `turn_end` is when it was decided. */
  arrived: number
}

interface Run {
  session: AgentSession
  seen: Seen[]
  /** Wait until the stream satisfies `when`, or fail naming what it did carry. */
  until: (what: string, when: () => boolean, budgetMs?: number) => Promise<void>
  ended: Promise<void>
}

const describe = (seen: Seen[]): string =>
  seen.map(({ e }) => (e.type === 'message' ? `message(${e.text})` : e.type)).join(' ')

async function boot(
  t: TestContext,
  agent: Agent,
  script: Record<number, Step>,
  opts: { idleMs?: number; history?: Rec[] } = {},
): Promise<Run> {
  const dir = tempDir(t, 'orch-drain')
  const transcript = join(dir, 'transcript.jsonl')
  const scriptPath = join(dir, 'script.json')
  writeFileSync(transcript, (opts.history ?? []).map((r) => JSON.stringify(r) + '\n').join(''))
  writeFileSync(scriptPath, JSON.stringify(script))
  process.env['ORCH_FAKE_TRANSCRIPT'] = transcript
  process.env['ORCH_FAKE_SCRIPT'] = scriptPath
  const session = await agent.start(opts.idleMs === undefined ? {} : { idleMs: opts.idleMs })
  t.after(() => session.close())
  const seen: Seen[] = []
  const ended = (async () => {
    for await (const e of session.events()) seen.push({ e, arrived: Date.now() })
  })()
  const until = async (what: string, when: () => boolean, budgetMs = 10_000): Promise<void> => {
    const deadline = Date.now() + budgetMs
    while (!when()) {
      if (Date.now() > deadline) assert.fail(`never saw ${what}: ${describe(seen)}`)
      await sleep(10)
    }
  }
  return { session, seen, until, ended }
}

const ends = (seen: Seen[]): Seen[] => seen.filter(({ e }) => e.type === 'turn_end')
const at = (seen: Seen[], text: string): number =>
  seen.findIndex(({ e }) => e.type === 'message' && e.text.includes(text))
const endAt = (seen: Seen[], nth = 0): number => seen.indexOf(ends(seen)[nth]!)
const heldFor = (s: Seen): number => s.arrived - s.e.at

/** `Stop` has been taken and the verdict reached, whether or not the stream has said so yet. */
async function settled(session: AgentSession, turn: number): Promise<void> {
  const deadline = Date.now() + 10_000
  while ((await session.snapshot()).turns[turn]?.state !== 'completed') {
    assert.ok(Date.now() < deadline, 'the turn never settled')
    await sleep(10)
  }
}

const late = (records: Rec[], ms = 200): { ms: number; record: Rec }[] => records.map((record) => ({ ms, record }))

for (const agent of AGENTS) {
  test(`${agent.name}: a closing message written after Stop arrives before turn_end`, async (t) => {
    const reads = wedgeOneTailPoll() // never armed: used only to count reads
    t.after(() => reads.restore())
    const { session, seen, until } = await boot(t, agent, {
      1: { before: agent.opened(1, 'go'), closing: 'the report', after: late(agent.closing(1, 'the report')) },
    })
    await session.send('go', { kind: 'orchestrator' })
    await until('turn_end', () => ends(seen).length > 0)

    const message = at(seen, 'the report')
    assert.ok(message >= 0, `the report never arrived: ${describe(seen)}`)
    assert.ok(message < endAt(seen), `the report followed its own turn_end: ${describe(seen)}`)
    const end = ends(seen)[0]!
    assert.ok(heldFor(end) < PROMPT_MS, `ended on the bound, not on the message: ${heldFor(end)}ms`)
    assert.ok(end.e.type === 'turn_end' && end.e.verdict.outcome === 'completed' && !end.e.synthesized)

    // Once announced the tail is stood down and nothing announces it again.
    await sleep(100)
    const before = reads.calls
    await sleep(CLOSING_DRAIN_MS + 300)
    assert.equal(ends(seen).length, 1, describe(seen))
    assert.equal(reads.calls, before, 'an idle seat does not go on reading its transcript')
  })

  test(`${agent.name}: a transcript that never flushes still ends the turn, on the bound`, async (t) => {
    const { session, seen, until } = await boot(t, agent, {
      1: { before: agent.opened(1, 'go'), closing: 'the report' },
    })
    await session.send('go', { kind: 'orchestrator' })
    await until('turn_end', () => ends(seen).length > 0)
    const held = heldFor(ends(seen)[0]!)
    // Literals, not `CLOSING_DRAIN_MS`: measured against the constant, a wrong bound would agree
    // with itself.
    assert.ok(held >= 1_950, `gave up early: ${held}ms`)
    assert.ok(held < 3_000, `held past its bound: ${held}ms`)
  })

  test(`${agent.name}: a record that ends the turn before its text exists does not end the wait`, async (t) => {
    const { session, seen, until } = await boot(t, agent, {
      1: { before: agent.opened(1, 'go'), closing: 'the report', after: late(agent.endedThenText(1, 'the report')) },
    })
    await session.send('go', { kind: 'orchestrator' })
    await until('turn_end', () => ends(seen).length > 0)
    const message = at(seen, 'the report')
    assert.ok(message >= 0 && message < endAt(seen), describe(seen))
  })

  test(`${agent.name}: a turn whose Stop announces no message ends on the terminal record`, async (t) => {
    const { session, seen, until } = await boot(t, agent, {
      1: { before: agent.opened(1, 'go'), after: late(agent.closing(1, 'unannounced')) },
    })
    await session.send('go', { kind: 'orchestrator' })
    await until('turn_end', () => ends(seen).length > 0)
    assert.ok(heldFor(ends(seen)[0]!) < PROMPT_MS, 'nothing was announced, so nothing more is owed')
    const message = at(seen, 'unannounced')
    assert.ok(message >= 0 && message < endAt(seen), describe(seen))
  })

  test(`${agent.name}: the previous turn's record does not stand in for an unwritten one`, async (t) => {
    // Same prompt, same report, and the second turn's records all arrive after its Stop -- so the
    // newest record when the wait begins is a finished turn saying exactly what is awaited.
    const { session, seen, until } = await boot(t, agent, {
      1: { before: agent.opened(1, 'go'), closing: 'done', after: late(agent.closing(1, 'done')) },
      2: { closing: 'done', after: late([...agent.opened(2, 'go'), ...agent.closing(2, 'done')], 150) },
    })
    await session.send('go', { kind: 'orchestrator' })
    await until('the first turn_end', () => ends(seen).length === 1)
    await session.send('go', { kind: 'orchestrator' })
    await until('the second turn_end', () => ends(seen).length === 2)

    const second = seen.slice(endAt(seen, 0) + 1)
    const message = at(second, 'done')
    assert.ok(message >= 0 && message < endAt(second), `turn two: ${describe(second)}`)
    assert.ok(heldFor(ends(seen)[1]!) < PROMPT_MS, 'and it was recognised when it came')
  })

  test(`${agent.name}: history from before the session does not stand in for its first turn`, async (t) => {
    const { session, seen, until } = await boot(
      t,
      agent,
      { 1: { closing: 'done', after: late([...agent.opened(1, 'go'), ...agent.closing(1, 'done')], 150) } },
      { history: [...agent.opened(99, 'something older'), ...agent.closing(99, 'done')] },
    )
    await session.send('go', { kind: 'orchestrator' })
    await until('turn_end', () => ends(seen).length > 0)
    const records = seen.filter(({ e }) => e.type === 'message')
    assert.equal(records.length, 2, `the old report and the new one: ${describe(seen)}`)
    assert.ok(seen.indexOf(records[1]!) < endAt(seen), describe(seen))
  })

  test(`${agent.name}: a Stop that overturns a deadline waits for its message and no longer`, async (t) => {
    const { session, seen, until } = await boot(
      t,
      agent,
      {
        1: {
          before: agent.opened(1, 'go'),
          stopAfter: 1_500,
          closing: 'late but here',
          after: late(agent.closing(1, 'late but here')),
        },
      },
      // Past the 400ms tail interval, so the turn's record has been read when the clock ends it.
      { idleMs: 900 },
    )
    await session.send('go', { kind: 'orchestrator' })
    await until('both turn_ends', () => ends(seen).length === 2)
    const [clock, stop] = ends(seen)
    assert.ok(clock!.e.type === 'turn_end' && clock!.e.verdict.outcome === 'timed_out')
    assert.ok(stop!.e.type === 'turn_end' && stop!.e.verdict.outcome === 'completed')
    const message = at(seen, 'late but here')
    assert.ok(message >= 0 && message < endAt(seen, 1), describe(seen))
    assert.ok(heldFor(stop!) < PROMPT_MS, `the turn's own record was not recognised: ${heldFor(stop!)}ms`)
  })

  test(`${agent.name}: the next turn does not overtake a held ending, and keeps its own tail`, async (t) => {
    const { session, seen, until } = await boot(t, agent, {
      1: { before: agent.opened(1, 'one'), closing: 'never written' },
      2: {
        before: agent.opened(2, 'two'),
        during: [{ ms: 300, record: agent.narration('still working') }],
        stopAfter: 2_500,
        closing: 'never written either',
      },
    })
    await session.send('one', { kind: 'orchestrator' })
    await settled(session, 0)
    assert.equal(ends(seen).length, 0, 'precondition: the first ending is being held')
    await session.send('two', { kind: 'orchestrator' })
    await until('the narration', () => at(seen, 'still working') >= 0, 2_000)

    const lifecycle = seen.map(({ e }) => e.type).filter((x) => x === 'turn_start' || x === 'turn_end')
    assert.deepEqual(lifecycle, ['turn_start', 'turn_end', 'turn_start'], describe(seen))
    const start = seen.findLast(({ e }) => e.type === 'turn_start')!
    assert.ok(ends(seen)[0]!.e.turnKey !== start.e.turnKey, 'and the ending was the first turn\'s')
  })

  test(`${agent.name}: a verdict revised while held is announced, then withdrawn`, async (t) => {
    const { session, seen, until } = await boot(t, agent, {
      1: { before: agent.opened(1, 'go'), permission: true, closing: 'never written' },
    })
    await session.send('go', { kind: 'orchestrator' })
    await settled(session, 0)
    assert.equal(ends(seen).length, 0, 'precondition: the ending is being held')
    await (session as ClaudePtyHookAdapter | CodexPtyHookAdapter).decidePermission('deny')
    await until('the revised turn_end', () => ends(seen).length === 2)

    const order = seen.map(({ e }) => e.type).filter((x) => x === 'turn_end' || x === 'revision')
    assert.deepEqual(order, ['turn_end', 'revision', 'turn_end'], describe(seen))
    const revision = seen.find(({ e }) => e.type === 'revision')!.e
    assert.ok(revision.type === 'revision')
    assert.deepEqual(revision.replaces, [ends(seen)[0]!.e.seq], 'it withdraws the ending consumers were given')
  })

  test(`${agent.name}: close() announces a held ending before the stream ends`, async (t) => {
    const { session, seen, ended } = await boot(t, agent, {
      1: { before: agent.opened(1, 'go'), closing: 'never written' },
    })
    await session.send('go', { kind: 'orchestrator' })
    await settled(session, 0)
    assert.equal(ends(seen).length, 0, 'precondition: the ending is being held')
    await session.close('abandoned')
    await ended
    assert.equal(ends(seen).length, 1, describe(seen))
    assert.ok(heldFor(ends(seen)[0]!) < PROMPT_MS, 'close() does not sit out the bound')
  })

  test(`${agent.name}: a child that exits on its closing message loses neither it nor the ending`, async (t) => {
    const { session, seen, ended } = await boot(t, agent, {
      1: {
        before: agent.opened(1, 'go'),
        closing: 'last words',
        after: agent.closing(1, 'last words').map((record, i) => ({ ms: i === 0 ? 200 : 0, record })),
        exit: true,
      },
    })
    await session.send('go', { kind: 'orchestrator' })
    await ended
    // The FIRST ending. Codex may revise it on the way out, when the transcript's own
    // `task_complete` joins the `Stop` in its provenance.
    const message = at(seen, 'last words')
    assert.ok(message >= 0 && message < endAt(seen), describe(seen))
  })

  test(`${agent.name}: a message the exit reconcile read first is still emitted before the ending`, async (t) => {
    // Two readers share the view, and the one that reads the record is not the one that emits it:
    // `snapshot()` banks the events, `poll()` hands them out. Every poll is slowed here so the
    // reconcile on the way out always gets there first, which otherwise is up to the machine.
    const poll = TranscriptSessionView.prototype.poll
    TranscriptSessionView.prototype.poll = async function (this: TranscriptSessionView) {
      await sleep(700)
      return poll.call(this)
    }
    t.after(() => {
      TranscriptSessionView.prototype.poll = poll
    })
    const { session, seen, ended } = await boot(t, agent, {
      1: {
        before: agent.opened(1, 'go'),
        closing: 'last words',
        after: agent.closing(1, 'last words').map((record) => ({ ms: 0, record })),
        exit: true,
      },
    })
    await session.send('go', { kind: 'orchestrator' })
    await ended
    const message = at(seen, 'last words')
    assert.ok(message >= 0 && message < endAt(seen), describe(seen))
  })

  test(`${agent.name}: an ending no Stop announced is still followed by one last read`, async (t) => {
    // The clock fires before the 400ms tail has ticked once, so nothing but that read can
    // deliver what the child had already said.
    const { session, until, seen } = await boot(
      t,
      agent,
      { 1: { before: [...agent.opened(1, 'go'), agent.narration('got this far')], stopAfter: 60_000 } },
      { idleMs: 200 },
    )
    await session.send('go', { kind: 'orchestrator' })
    await until('the deadline', () => ends(seen).length === 1)
    await until('what the child had said', () => at(seen, 'got this far') >= 0, 1_500)
  })

  test(`${agent.name}: a child that exits without flushing still has its ending announced`, async (t) => {
    const { session, seen, ended } = await boot(t, agent, {
      1: { before: agent.opened(1, 'go'), closing: 'never written', exit: true },
    })
    await session.send('go', { kind: 'orchestrator' })
    await ended
    assert.equal(ends(seen).length, 1, describe(seen))
    assert.ok(heldFor(ends(seen)[0]!) < PROMPT_MS, 'nothing more is coming, so there is nothing to wait for')
  })
}

// --- the helper on its own: orderings a real child cannot be made to produce on demand ---

const record = (over: Partial<TurnRecord>): TurnRecord => ({
  key: turnKey('k'),
  prompt: 'go',
  state: 'completed',
  toolCalls: [],
  ...over,
})

test('a record has landed only when it is terminal AND holds the announced text', () => {
  assert.equal(closingRecordLanded(undefined, undefined), false, 'nothing written')
  assert.equal(closingRecordLanded(record({ state: 'in_progress', assistantText: 'Done.' }), 'Done.'), false, 'narration')
  assert.equal(closingRecordLanded(record({}), 'Done.'), false, 'terminal, with no text yet')
  assert.equal(closingRecordLanded(record({ assistantText: 'Working.\n\nDone.' }), 'Done.'), true)
  assert.equal(closingRecordLanded(record({}), undefined), true, 'none was announced')
})

test('events banked by another reader are emitted before the ending', async () => {
  // Landed from the outset: some other reader of the shared view committed the record.
  const log: string[] = []
  const drain = new ClosingDrain()
  await new Promise<void>((resolve) => {
    drain.hold({
      poll: async () => void log.push('poll'),
      landed: () => true,
      announce: () => {
        log.push('announce')
        resolve()
      },
    })
  })
  assert.deepEqual(log, ['poll', 'announce'])
})

test('a drain whose ending has already gone does not announce the next one', async () => {
  const log: string[] = []
  let answer!: () => void
  const drain = new ClosingDrain()
  drain.hold({
    poll: () => new Promise<void>((r) => (answer = r)),
    landed: () => true,
    announce: () => void log.push('first'),
  })
  drain.hold({ poll: () => new Promise<void>(() => {}), landed: () => false, announce: () => void log.push('second') })
  answer()
  await sleep(50)
  assert.deepEqual(log, ['first'], 'the first read came back late and spoke for the second turn')
  drain.flush()
})

test('a read that never answers does not outlast the bound', async () => {
  const drain = new ClosingDrain()
  const started = Date.now()
  await new Promise<void>((resolve) => {
    drain.hold({ poll: () => new Promise<void>(() => {}), landed: () => false, announce: resolve })
  })
  const held = Date.now() - started
  assert.ok(held >= CLOSING_DRAIN_MS - 50 && held < CLOSING_DRAIN_MS + 1_000, `${held}ms`)
  assert.equal(drain.holding, false)
})

test('a second ending announces the first rather than replacing it, and a flush is spent once', async () => {
  const log: string[] = []
  const drain = new ClosingDrain()
  const ending = (name: string) => ({
    poll: async () => {},
    landed: () => false,
    announce: () => void log.push(name),
  })
  drain.hold(ending('first'))
  await sleep(CLOSING_DRAIN_MS / 2)
  drain.hold(ending('second'))
  assert.deepEqual(log, ['first'])
  // The first ending's bound would fall due here. It must not cut the second one short.
  await sleep(CLOSING_DRAIN_MS / 2 + 300)
  assert.deepEqual(log, ['first'], 'the first bound was disarmed with its ending')
  drain.flush()
  drain.flush()
  assert.deepEqual(log, ['first', 'second'])
})
