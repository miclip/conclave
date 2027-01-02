/**
 * An ending reported with the transport open is replaced when the transport closes (#592).
 *
 * `transportOpen` is what keeps a send out of a working child, and a reader learns that it no
 * longer holds only from another event. The verdict beside it often does not change, so the
 * tracker alone has nothing to report. Over both pty adapters, which each keep their own copy.
 */

import { strict as assert } from 'node:assert'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { AgentEvent } from '../contract/session.ts'
import { activeTurn } from '../outcomes/activeTurn.ts'
import { TurnVerdictTracker } from '../outcomes/tracker.ts'
import { containAdapterRunDirs, tempDir } from '../testkit/tempDir.ts'
import { assertWithdraws, selectedBy, streamOf } from '../testkit/withdrawals.ts'
import { TranscriptSessionView } from '../transcript/reconcile.ts'
import { ClaudePtyHookAdapter } from './claude.ts'
import { CLOSING_DRAIN_MS } from './closingDrain.ts'
import { CodexPtyHookAdapter } from './codex.ts'
import { event, MAIN, until } from './codexByHand.fixture.ts'
import { installFakeClis } from './fakeCli.ts'

containAdapterRunDirs()
const { dir: RUN } = installFakeClis()
delete process.env['ORCH_FAKE_TRANSCRIPT']
// Leaves on `/quit`, as Codex does, rather than taking it as a prompt and opening a turn.
process.env['ORCH_FAKE_HONOURS_QUIT'] = '1'

const TURN = 'turn-1'

type Agent = 'claude' | 'codex'

interface Booting {
  idleMs?: number
  recorded?: boolean
  budgetMs?: number
  /** Unset, the shipped window. */
  lateMs?: number
}

/** `recorded` false: no hook names a transcript, so nothing can be read from one. */
async function boot(t: TestContext, agent: Agent, { idleMs = 600_000, recorded = true, budgetMs = 5_000, lateMs }: Booting = {}) {
  const transcript = join(tempDir(t, 'orch-open-ending'), 'transcript.jsonl')
  // Codex names its turns in the rollout, so a read while this one runs finds it running.
  writeFileSync(
    transcript,
    agent === 'codex'
      ? event({ type: 'task_started', turn_id: TURN }) + event({ type: 'user_message', message: 'say it' })
      : '',
  )
  const opts = { cwd: RUN, role: 'implementer', readyTimeoutMs: 20_000, watchdogMs: 600_000, idleMs } as const
  const session = agent === 'claude'
    ? await ClaudePtyHookAdapter.start({ ...opts, lateEvidenceMs: lateMs })
    : await CodexPtyHookAdapter.start({ ...opts, cancelEvidenceBudgetMs: budgetMs, cancelEvidencePollMs: 50, lateEvidenceMs: lateMs })
  const seen: AgentEvent[] = []
  const reading = (async () => {
    for await (const e of session.events()) seen.push(e)
  })()
  t.after(async () => {
    await session.close('abandoned')
    await reading
  })
  let n = 0
  const hook = (name: string, turnId = TURN, extra = {}): void => {
    session.receiver.emit('delivery', {
      deliveryId: `by-hand-${++n}`,
      agent,
      event: name,
      sessionId: MAIN,
      turnKey: turnId,
      payload: { hook_event_name: name, session_id: MAIN, turn_id: turnId, prompt_id: turnId, ...(recorded ? { transcript_path: transcript } : {}), ...extra },
      firedAt: Date.now() / 1000,
      hookPid: 1,
    })
  }
  /** Endings of the turn under test, and every withdrawal with all that it selects, in order. */
  const endings = () => {
    const ends = seen.filter((e) => e.type === 'turn_end' && String(e.turnKey) === TURN)
    return seen.flatMap((e) => {
      if (e.type === 'revision') {
        const selected = selectedBy(seen, e).flat()
        return [`withdraws ${selected.map((x) => (ends.includes(x) ? ends.indexOf(x) : streamOf([x])[0])).join(' and ')}`]
      }
      return e.type === 'turn_end' && String(e.turnKey) === TURN
        ? [`${e.verdict.outcome}${e.transportOpen ? ' open' : ''}`]
        : []
    })
  }
  const details = () =>
    seen.flatMap((e) => (e.type === 'turn_end' ? [e.verdict.provenance.map((p) => p.detail)] : []))
  hook('SessionStart')
  hook('UserPromptSubmit', TURN, { prompt: 'say it' })
  return { session, seen, reading, hook, endings, details, transcript }
}

const row = (record: Record<string, unknown>): string => JSON.stringify({ isSidechain: false, ...record }) + '\n'

/** What each transcript holds for a turn opening, for something said in it, and for its end. */
const RECORD: Record<Agent, { prompt: (turn: string, text: string) => string; said: (text: string, over?: boolean) => string; end: (turn: string) => string }> = {
  claude: {
    // Worded as the hook words it, which is how Claude's record is matched to its turn.
    prompt: (turn, content) => row({ type: 'user', promptId: turn, message: { role: 'user', content } }),
    said: (text, over = false) =>
      row({ type: 'assistant', message: { content: [{ type: 'text', text }], stop_reason: over ? 'end_turn' : null } }),
    // The `stop_reason` of the last thing said is the end.
    end: () => '',
  },
  codex: {
    prompt: (turn, message) => event({ type: 'task_started', turn_id: turn }) + event({ type: 'user_message', message }),
    said: (message) => event({ type: 'agent_message', message }),
    end: (turn) => event({ type: 'task_complete', turn_id: turn }),
  },
}

/** Messages, in order. Each carries the blank line that parts it from the one before. */
const spoken = (events: readonly AgentEvent[]): string[] =>
  events.flatMap((e) => (e.type === 'message' ? [e.text.trim()] : []))

/** Those not numbered above the one delivered before them. */
const outOfOrder = (events: readonly AgentEvent[]): string[] =>
  streamOf(events).filter((_, i) => i > 0 && events[i]!.seq <= events[i - 1]!.seq)

/** The history replaced by one that differs in its first prompt, as a compaction leaves it. */
function rewrite(transcript: string): void {
  const before = readFileSync(transcript, 'utf8')
  const after = before.replace('say it', 'a summary')
  assert.notEqual(after, before, 'precondition: the prefix changed')
  writeFileSync(transcript, after)
}

/** A turn the silence clock has given up on, with the transport still open. */
async function deadline(t: TestContext, agent: Agent, { asking = false, said, ...over }: { recorded?: boolean; asking?: boolean; said?: string[]; budgetMs?: number } = {}) {
  const b = await boot(t, agent, { idleMs: 700, ...over })
  // Something read from the transcript, which a withdrawal of the ending could take with it.
  said ??= over.recorded === false ? [] : ['on it']
  // Codex's transcript opens its turn in `boot`.
  if (said.length > 0 && agent === 'claude') appendFileSync(b.transcript, RECORD.claude.prompt(TURN, 'say it'))
  // One at a time, or what is read together is one message.
  for (const text of said) {
    appendFileSync(b.transcript, RECORD[agent].said(text))
    await until(text, () => spoken(b.seen).includes(text))
  }
  if (asking) b.hook('PermissionRequest', TURN, { tool_name: 'Bash' })
  // Typed and not submitted, so Claude's terminal is showing something when the clock fires. Not
  // Codex's, which quotes no terminal: its close would submit this with the `/quit` it types.
  if (agent === 'claude') b.session.pty.write('x')
  await until('the deadline', () => b.endings().length > 0)
  assert.deepEqual(b.endings(), ['timed_out open'])
  assert.ok(activeTurn(b.seen), 'precondition: a reader refuses to send')
  return b
}

const REPLACED = ['timed_out open', 'withdraws 0', 'timed_out']

for (const agent of ['claude', 'codex'] as const) {
  test(`#592 ${agent}: a refused permission's ending is replaced once the turn is over`, async (t) => {
    const { session, seen, hook, endings, transcript } = await boot(t, agent)
    hook('PermissionRequest', TURN, { tool_name: 'Bash' })
    const refusing = session.decidePermission('deny')
    await until('the refusal', () => endings().length > 0)
    assert.deepEqual(endings(), ['permission_refused open'])

    // What each CLI does next. Codex's record adds provenance; Claude's `Stop` adds nothing.
    if (agent === 'claude') hook('Stop')
    else {
      appendFileSync(transcript, event({ type: 'turn_aborted', turn_id: TURN, reason: 'interrupted' }))
    }
    await until('the replacement', () => endings().length > 2)
    await refusing
    assert.deepEqual(endings(), ['permission_refused open', 'withdraws 0', 'permission_refused'])
    assert.equal(activeTurn(seen), undefined, 'and a reader may send again')
  })

  test(`#592 ${agent}: cancelling a turn a deadline settled replaces its ending`, async (t) => {
    const { session, seen, endings, details } = await deadline(t, agent)
    await session.cancel()
    await until('the replacement', () => endings().length > 2)
    assert.deepEqual(endings(), REPLACED)
    assert.equal(activeTurn(seen), undefined)
    const [before, after] = details()
    // Only the Claude adapter quotes the terminal on a deadline.
    assert.equal(before!.some((d) => d.startsWith('terminal showed')), agent === 'claude')
    assert.deepEqual(after, before, 'on the same evidence, which is what the relay keys an answer on')
    // An ESC was typed, and nothing says the child heeded it.
    const revision = seen.find((e) => e.type === 'revision')
    assert.deepEqual(revision?.type === 'revision' && revision.provenance[0], {
      source: 'transport',
      detail: 'the transport is closed for the turn reported timed_out',
    })

    await session.close('graceful')
    assert.deepEqual(endings(), REPLACED, 'once')
  })

  test(`#592 ${agent}: the session ending replaces it`, async (t) => {
    const { hook, endings } = await deadline(t, agent)
    hook('SessionEnd')
    await until('the replacement', () => endings().length > 2)
    assert.deepEqual(endings(), REPLACED)
  })

  for (const recorded of [true, false]) {
    const which = recorded ? 'with a transcript' : 'with no transcript'
    test(`#592 ${agent}: the child exiting by itself replaces it (${which})`, async (t) => {
      const { session, reading, endings } = await deadline(t, agent, { recorded })
      await session.pty.terminate()
      await reading
      assert.deepEqual(endings(), REPLACED)
    })

    test(`#592 ${agent}: an abandoned close claims nothing about it (${which})`, async (t) => {
      const { session, reading, endings } = await deadline(t, agent, { recorded })
      // The stream stays open until the child's exit has been dealt with, or what that emitted
      // would be lost with nobody to read it.
      const stop = session.receiver.stop.bind(session.receiver)
      session.receiver.stop = async () => {
        await new Promise((r) => setTimeout(r, 500))
        await stop()
      }
      await session.close('abandoned')
      await reading
      assert.deepEqual(endings(), ['timed_out open'])
    })
  }

  test(`#592 ${agent}: a graceful close replaces it`, async (t) => {
    const { session, reading, endings } = await deadline(t, agent)
    await session.close('graceful')
    await reading
    assert.deepEqual(endings(), REPLACED)
  })

  test(`#596 ${agent}: one numbering covers the stream, so a withdrawal names only the ending`, async (t) => {
    const { session, seen, reading, endings } = await deadline(t, agent, { said: ['on it'] })
    assert.deepEqual(spoken(seen), ['on it'], 'precondition: the transcript was read before the ending')
    await session.close('graceful')
    await reading
    assert.deepEqual(endings(), REPLACED)

    assert.deepEqual(outOfOrder(seen), [], streamOf(seen).join(' | '))
  })

  test(`#596 ${agent}: a rewritten transcript withdraws the messages read from it and nothing else`, async (t) => {
    const { seen, hook, transcript } = await boot(t, agent)
    const { prompt, said, end } = RECORD[agent]
    const ends = () => seen.filter((e) => e.type === 'turn_end').length
    if (agent === 'claude') appendFileSync(transcript, prompt(TURN, 'say it'))
    appendFileSync(transcript, said('first'))
    await until('the first message', () => spoken(seen).includes('first'))
    hook('PermissionRequest', TURN, { tool_name: 'Bash' })
    // `Stop` comes before the closing message is written, so the ending is held while it is read.
    hook('Stop', TURN, { last_assistant_message: 'second' })
    const stopped = Date.now()
    appendFileSync(transcript, said('second', true) + end(TURN))
    await until('the ending', () => ends() > 0)
    assert.ok(Date.now() - stopped < CLOSING_DRAIN_MS, 'precondition: the message released it, and not the bound')
    hook('UserPromptSubmit', 'turn-2', { prompt: 'and then' })
    appendFileSync(transcript, prompt('turn-2', 'and then') + said('third'))
    await until('the third message', () => spoken(seen).includes('third'))
    assert.deepEqual(
      seen.map((e) => e.type),
      ['turn_start', 'message', 'permission_requested', 'message', 'turn_end', 'turn_start', 'message'],
      'precondition: the two sources alternate',
    )

    rewrite(transcript)
    await until('the history again', () => spoken(seen).length >= 5)
    const at = seen.findIndex((e) => e.type === 'revision')
    const revision = seen[at]
    assert.ok(revision?.type === 'revision')
    const before = seen.slice(0, at)
    assert.deepEqual(
      {
        outOfOrder: outOfOrder(seen),
        // The list itself: a number nobody was given is as wrong as somebody else's.
        replaces: revision.replaces,
        selects: streamOf(before.filter((e) => revision.replaces.includes(e.seq))),
      },
      {
        outOfOrder: [],
        replaces: before.flatMap((e) => (e.type === 'message' ? [e.seq] : [])),
        selects: streamOf(before.filter((e) => e.type === 'message')),
      },
      streamOf(seen).join(' | '),
    )
  })

  test(`#596 ${agent}: a rewritten transcript does not reopen a turn that is over`, async (t) => {
    const { session, seen, transcript } = await deadline(t, agent, { said: ['one', 'two', 'three'], budgetMs: 300 })
    // The deadline reads the transcript too. A rewrite under that read is one `cancel()` never sees.
    await sleep(500)
    rewrite(transcript)
    await session.cancel()
    await until('the rewrite', () => seen.some((e) => e.type === 'revision' && e.reason === 'rewrite'))
    const last = seen.findLastIndex((e) => e.type === 'turn_end')
    assert.ok(seen.findIndex((e) => e.type === 'revision' && e.reason === 'rewrite') > last, 'precondition: it came after the ending')
    assert.equal(activeTurn(seen.slice(0, last + 1)), undefined, 'precondition: the turn was over')
    assert.equal(activeTurn(seen), undefined, streamOf(seen).join(' | '))
  })

  test(`#596 ${agent}: a prompt delivered again while its ending is held is not evidence`, async (t) => {
    const { seen, hook, transcript } = await boot(t, agent)
    await until('the turn', () => seen.length > 0)
    const { mock } = t.mock.method(TurnVerdictTracker.prototype, 'observeHook')
    hook('Stop', TURN, { last_assistant_message: 'done' })
    hook('UserPromptSubmit', TURN, { prompt: 'say it' })
    assert.ok(!seen.some((e) => e.type === 'turn_end'), 'precondition: the ending is held, and has no number')
    assert.deepEqual(mock.calls.map((c) => c.arguments[0]), ['Stop'])
    const { prompt, said, end } = RECORD[agent]
    appendFileSync(transcript, (agent === 'claude' ? prompt(TURN, 'say it') : '') + said('done', true) + end(TURN))
    await until('the ending', () => seen.some((e) => e.type === 'turn_end'))
    assert.deepEqual(seen.map((e) => `${e.seq} ${e.type}`), ['1 turn_start', '2 message', '3 turn_end'])
  })

  test(`#596 ${agent}: a prompt delivered again is evidence once its ending is withdrawn for nothing`, async (t) => {
    const { seen, hook, endings, transcript } = await boot(t, agent, { idleMs: 700 })
    const { prompt, said, end } = RECORD[agent]
    const opening = agent === 'claude' ? prompt(TURN, 'say it') : readFileSync(transcript, 'utf8')
    // A tool still running holds this turn's own silence clock. With no `Stop` either, its ending
    // rests on the transcript alone, which each later turn's deadline reads again.
    hook('PreToolUse', TURN, { tool_name: 'Bash', tool_use_id: 'call-1' })
    writeFileSync(transcript, opening + said('done', true) + end(TURN))
    hook('UserPromptSubmit', 'turn-2', { prompt: 'and then' })
    await until('the ending', () => endings().length > 0)
    writeFileSync(transcript, opening)
    hook('UserPromptSubmit', 'turn-3', { prompt: 'and last' })
    const ending = seen.find((e) => e.type === 'turn_end' && String(e.turnKey) === TURN)!
    await until('the withdrawal', () => seen.some((e) => e.type === 'revision' && e.replaces.includes(ending.seq)))
    assert.equal(assertWithdraws(seen, ending, 'the ending').reason, 'late_signal')
    assert.deepEqual(endings().filter((x) => !x.startsWith('withdraws')), ['completed'], 'precondition: nothing took its place')

    const { mock } = t.mock.method(TurnVerdictTracker.prototype, 'observeHook')
    hook('UserPromptSubmit', TURN, { prompt: 'say it' })
    assert.deepEqual(mock.calls.map((c) => c.arguments[0]), ['UserPromptSubmit'])
  })

  test(`#592 ${agent}: it is left alone once the next turn has opened`, async (t) => {
    const { session, reading, hook, endings } = await deadline(t, agent)
    hook('UserPromptSubmit', 'turn-2', { prompt: 'and then' })
    hook('Stop', 'turn-2')
    await session.close('graceful')
    await reading
    assert.deepEqual(endings(), ['timed_out open'])
  })
}

test('#592 claude: what the terminal showed at a deadline is not repeated on a later ending', async (t) => {
  // Asked before the deadline and refused after it, with the turn still open throughout.
  const { session, hook, endings, details } = await deadline(t, 'claude', { asking: true })
  await session.decidePermission('deny')
  hook('Stop')
  await until('the replacement', () => endings().length > 4)
  assert.deepEqual(endings(), ['timed_out open', 'withdraws 0', 'permission_refused open', 'withdraws 1', 'permission_refused'])
  assert.deepEqual(details().map((ds) => ds.some((d) => d.startsWith('terminal showed'))), [true, false, false])
})

// Codex binds one transcript for the life of the session.
test('#596 claude: a read that lands after its transcript was replaced is numbered as that transcript', async (t) => {
  const { seen, hook, transcript } = await boot(t, 'claude')
  const { prompt, said } = RECORD.claude
  appendFileSync(transcript, prompt(TURN, 'say it') + said('old'))
  await until('the first message', () => spoken(seen).includes('old'))

  let parked = false
  let release!: () => void
  const released = new Promise<void>((r) => { release = r })
  const poll = TranscriptSessionView.prototype.poll
  t.mock.method(TranscriptSessionView.prototype, 'poll', async function (this: TranscriptSessionView) {
    const events = await poll.call(this)
    if (!parked && events.some((e) => e.type === 'revision')) {
      parked = true
      await released
    }
    return events
  })
  rewrite(transcript)
  await until('the read of the old one', () => parked)
  const next = join(tempDir(t, 'orch-open-ending'), 'next.jsonl')
  writeFileSync(next, prompt(TURN, 'say it') + said('new'))
  hook('SessionStart', TURN, { transcript_path: next })
  release()
  await until('the new one', () => spoken(seen).includes('new'))
  const old = seen.find((e) => e.type === 'message')!
  assert.deepEqual(seen.flatMap((e) => (e.type === 'revision' ? [e.replaces] : [])), [[old.seq]], streamOf(seen).join(' | '))
  assert.deepEqual(outOfOrder(seen), [])
})

// --- A denial whose turn ends in the transcript and nowhere else (#599) -------------------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const FOR_TOOL_USE = '[Request interrupted by user for tool use]'

/** What Claude Code 2.1.358 writes about 60 ms after a denial, as recorded. No hook goes with it. */
const interruption = (promptId: string, over: Record<string, unknown> = {}): string =>
  row({
    type: 'user',
    promptId,
    message: { role: 'user', content: [{ type: 'text', text: FOR_TOOL_USE }] },
    rowSource: 'harness',
    ...over,
  })

/** The turn up to its denial: the prompt, the call, and the call's rejection. */
const DENIED_TURN =
  row({ type: 'user', promptId: TURN, message: { role: 'user', content: 'say it' } }) +
  row({
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'on it' }, { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }], stop_reason: 'tool_use' },
  }) +
  row({
    type: 'user',
    promptId: TURN,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: true, content: 'rejected' }] },
    toolDenialKind: 'user-rejected',
  })

const OVER: Record<Agent, string> = {
  claude: interruption(TURN),
  codex: event({ type: 'turn_aborted', turn_id: TURN, reason: 'interrupted' }),
}

const DENIED = ['permission_refused open']
const FREED = ['permission_refused open', 'withdraws 0', 'permission_refused']

type Booted = Awaited<ReturnType<typeof boot>>

/** A denied turn with nothing written yet about how it ended. */
async function denied(t: TestContext, agent: Agent, over: { budgetMs?: number; lateMs?: number } = {}) {
  const b = await boot(t, agent, over)
  // Two things read from the transcript. The view also numbers a `turn_start` of its own, so the
  // second is its third, as the ending is the adapter's: what a second counter would confuse (#596).
  const read = () => b.seen.filter((e) => e.type === 'tool_use' || e.type === 'message').length
  if (agent === 'claude') appendFileSync(b.transcript, DENIED_TURN)
  else {
    appendFileSync(b.transcript, RECORD.codex.said('on it'))
    await until('the first to be read', () => read() === 1)
    appendFileSync(b.transcript, RECORD.codex.said('nearly'))
  }
  await until('both to be read', () => read() === 2)
  b.hook('PermissionRequest', TURN, { tool_name: 'Bash' })
  const refusing = b.session.decidePermission('deny')
  let done = false
  void refusing.then(() => { done = true })
  await until('the refusal', () => b.endings().length > 0)
  return { ...b, refusing, returned: () => done }
}

/** Our keystroke alone frees nothing: a send now could join a turn that is still running (#117). */
async function stuck(b: Booted, when: string): Promise<void> {
  assert.deepEqual(b.endings(), DENIED, `${when}: the ending must stand`)
  assert.ok(activeTurn(b.seen), `${when}: a reader must still refuse to send`)
  await assert.rejects(b.session.send('too soon', { kind: 'orchestrator' }), /a turn is already open/, when)
}

/** One replacement, the same outcome, and an ordinary send that is taken and completes. */
async function freed(b: Booted): Promise<void> {
  // Past the withdrawal: a `Stop` holds the ending itself back for its closing message.
  await until('the replacement', () => b.endings().length > 2)
  assert.deepEqual(b.endings(), FREED)
  assert.equal(activeTurn(b.seen), undefined, 'a reader may send again')
  const key = String(await b.session.send('and then', { kind: 'orchestrator' }))
  b.hook('Stop', key)
  const next = () => b.seen.find((e) => e.type === 'turn_end' && String(e.turnKey) === key)
  await until('the next turn to end', () => next() !== undefined)
  const end = next()
  assert.equal(end?.type === 'turn_end' && end.verdict.outcome, 'completed')
  assert.deepEqual(b.endings(), FREED, 'and the refusal was replaced once')
}

for (const agent of ['claude', 'codex'] as const) {
  test(`#599 ${agent}: a turn recorded as over 1,500 ms after its denial frees the seat`, async (t) => {
    const b = await denied(t, agent)
    await sleep(1_500)
    await stuck(b, 'before the record')
    // Codex's denial is still waiting: this is that wait reading the record, and not the longer
    // watch that takes over when it gives up, which would free the seat and hide #599 itself.
    if (agent === 'codex') assert.equal(b.returned(), false, 'the denial must wait for the record')
    appendFileSync(b.transcript, OVER[agent])
    await freed(b)
    await until('the denial to return', b.returned)
  })

  test(`#599 ${agent}: the watch expires, and then only cancel() frees the seat`, async (t) => {
    const b = await denied(t, agent, { budgetMs: 100, lateMs: 400 })
    await sleep(1_000)
    appendFileSync(b.transcript, OVER[agent])
    await sleep(1_500)
    await stuck(b, 'after the watch')
    await b.session.cancel()
    await freed(b)
  })

  test(`#599 ${agent}: with no record at all the seat stays shut until cancel() frees it`, async (t) => {
    const b = await denied(t, agent, { budgetMs: 300 })
    await b.refusing
    await sleep(1_000)
    await stuck(b, 'with no record')
    await b.session.cancel()
    await freed(b)
  })

  test(`#599 ${agent}: a late Stop after a denial frees the seat, and the refusal stands`, async (t) => {
    const b = await denied(t, agent, { budgetMs: 300 })
    await b.refusing
    await sleep(500)
    await stuck(b, 'before the Stop')
    b.hook('Stop')
    await freed(b)
  })
}

/** Everything that carries the phrase, or the shape, and is not this turn's interruption. */
const NOT_THIS_INTERRUPTION: Record<string, string> = {
  // With the turn it names, so that the transcript really holds a cancelled one.
  'an interruption of an earlier turn':
    row({ type: 'user', promptId: 'turn-0', message: { role: 'user', content: 'before' } }) + interruption('turn-0'),
  "a subagent's interruption": interruption(TURN, { isSidechain: true }),
  'a prompt that is the phrase': row({ type: 'user', promptId: TURN, message: { role: 'user', content: FOR_TOOL_USE } }),
  'a tool result that quotes it': row({
    type: 'user',
    promptId: TURN,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: FOR_TOOL_USE }] },
  }),
  // A `Stop` hook can send a finished turn back to work under the same prompt id.
  'an end_turn the turn went on working after': row({
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' },
  }),
  'text that only begins with it': interruption(TURN, {
    message: { role: 'user', content: [{ type: 'text', text: `${FOR_TOOL_USE} is what the log said` }] },
  }),
}

for (const [what, decoy] of Object.entries(NOT_THIS_INTERRUPTION)) {
  test(`#599 claude: ${what} does not free a denied turn`, async (t) => {
    const b = await denied(t, 'claude')
    appendFileSync(b.transcript, decoy)
    await sleep(1_500)
    await stuck(b, what)
    // And the transcript was being read: without this the half above passes on a deaf adapter.
    appendFileSync(b.transcript, OVER.claude)
    await freed(b)
  })
}

test('#599 codex: a record that lands after the wait has given up still frees the seat', async (t) => {
  const b = await denied(t, 'codex', { budgetMs: 300 })
  await b.refusing
  await sleep(1_500)
  await stuck(b, 'after the budget')
  appendFileSync(b.transcript, OVER.codex)
  await freed(b)
})

/** How many times the adapter has asked the transcript how things stand, from here on. */
const reads = (t: TestContext) => {
  const { mock } = t.mock.method(TranscriptSessionView.prototype, 'snapshot')
  return () => mock.callCount()
}

/** Long enough for a watch left running to look twice more: it backs off from 250 ms. */
const WATCHED_MS = 2_000
/** Codex's wait polls, and the poll it is in when the turn ends still reads once. */
const UNDER_WAY: Record<Agent, number> = { claude: 0, codex: 1 }

test('#599 codex: cancel() waits for the record of this turn and no longer', async (t) => {
  const b = await boot(t, 'codex')
  await until('the turn', () => b.seen.some((e) => e.type === 'turn_start'))
  const at = Date.now()
  setTimeout(() => appendFileSync(b.transcript, OVER.codex), 500)
  await b.session.cancel()
  const took = Date.now() - at
  assert.ok(took >= 450 && took < 2_500, `it took ${took} ms, of a budget of 5,000`)
})

for (const agent of ['claude', 'codex'] as const) {
  test(`#599 ${agent}: a denial recorded at once costs one read, and nothing is watched after it`, async (t) => {
    const b = await boot(t, agent)
    b.hook('PermissionRequest', TURN, { tool_name: 'Bash' })
    appendFileSync(b.transcript, (agent === 'claude' ? DENIED_TURN : '') + OVER[agent])
    const count = reads(t)
    const at = Date.now()
    await b.session.decidePermission('deny')
    await until('the replacement', () => b.endings().length > 2)
    assert.ok(Date.now() - at < 1_000, 'and the seat is free at once')
    assert.equal(count(), 1)
    await sleep(1_000)
    assert.equal(count(), 1)
    await freed(b)
  })

  test(`#599 ${agent}: cancel() ends the watch`, async (t) => {
    const b = await denied(t, agent)
    await sleep(300)
    await b.session.cancel()
    const count = reads(t)
    await sleep(WATCHED_MS)
    assert.ok(count() <= UNDER_WAY[agent], `${count()} reads after the seat was freed`)
    assert.equal(b.returned(), true, 'and the denial is not left pending')
  })

  test(`#599 ${agent}: closing the session ends the watch, before the child has gone`, async (t) => {
    const b = await denied(t, agent)
    await sleep(300)
    const terminate = b.session.pty.terminate.bind(b.session.pty)
    let during = -1
    const count = reads(t)
    b.session.pty.terminate = async (...args: Parameters<typeof terminate>) => {
      await sleep(WATCHED_MS)
      during = count()
      return terminate(...args)
    }
    await b.session.close('abandoned')
    assert.ok(during >= 0 && during <= UNDER_WAY[agent], `${during} reads while closing`)
  })

  for (const decision of ['allow', 'deny'] as const) {
    test(`#599 ${agent}: ${decision === 'allow' ? 'allowing a call' : 'denying in a turn already over'} reads nothing`, async (t) => {
      const b = await boot(t, agent)
      b.hook('PermissionRequest', TURN, { tool_name: 'Bash' })
      if (decision === 'deny') {
        b.hook('Stop')
        await until('the ending', () => b.endings().length > 0)
      }
      const count = reads(t)
      await b.session.decidePermission(decision)
      await sleep(600)
      assert.equal(count(), 0)
    })
  }
}
