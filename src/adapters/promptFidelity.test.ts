/**
 * A child that accepts the WRONG prompt is retried once, then refused, in both adapters (#174).
 *
 *   node --test src/adapters/promptFidelity.test.ts
 *
 * `#120` established that a send resolving does not mean the child accepted the text, and the
 * adapters gained a landed check. This is the next thing along: the child can accept text that
 * is not the text that was sent. When that happens every witness downstream agrees on the wrong
 * message -- the hook carries it, the transcript records it, the turn runs on it -- and nothing
 * anywhere disagrees. In the four field incidents the fragment was a grammatical sentence, and
 * one of them read like an instruction; they were caught only because the seats were suspicious
 * of a mid-word opening, which is not a control.
 *
 * `UserPromptSubmit` echoes back what the child took, so comparing it to what was sent is an
 * exact end-to-end check that does not itself depend on the pty, the tty queue or the composer.
 *
 * The stand-in CLIs are real processes over real ptys, real hook receivers and real adapters;
 * `ORCH_FAKE_LOSE` makes one of them report having taken a mangled prompt. No agent binary is
 * spawned and no quota is used.
 *
 * Two things every case here checks, because either one alone would be a worse bug than the one
 * being fixed:
 *
 *   1. The message either ARRIVES INTACT or the send is REFUSED, naming the shape of the
 *      corruption and the byte counts. Nothing in between.
 *   2. The malformed turn is still OPENED and RECORDED. The child was working on that text
 *      whatever anyone thinks of it, and a session whose transcript disagrees with the child is
 *      not more honest than one that admits the child was fed garbage.
 *
 * A corrupted prompt is not refused on sight any more: the malformed turn is cancelled and the
 * message is typed once more, because the corruption is in the transport and the same bytes
 * usually land the second time. That makes three things worth proving, and all three are here:
 * a first-attempt corruption RECOVERS, the message reaches the child EXACTLY ONCE and never
 * overlapping the malformed turn, and a child that keeps corrupting -- or one that will not
 * stop when it is cancelled -- is still REFUSED. See `PROMPT_SEND_ATTEMPTS` for why the budget
 * is one and what makes a re-send safe to make.
 */

import { strict as assert } from 'node:assert'
import test from 'node:test'
import type {
  AdapterErrorEvent,
  AgentEvent,
  TurnKey,
  TurnRecord,
  TurnStartEvent,
} from '../contract/session.ts'
import type { InputAction } from '../process/input.ts'
import { ClaudePtyHookAdapter } from './claude.ts'
import { CodexPtyHookAdapter } from './codex.ts'
import { installFakeClis } from './fakeCli.ts'
import { describePromptMismatch, promptArrivedIntact, RETRY_EXHAUSTED, unwrapPaste } from './promptFidelity.ts'
import { containAdapterRunDirs } from '../testkit/tempDir.ts'

/**
 * The run directories the adapters this file boots make for themselves, contained.
 *
 * `Claude.#boot` and `Codex.#boot` each `mkdtemp` a run directory under `os.tmpdir()` and
 * never remove it. That is PRODUCTION behaviour and issue #203's business, not this file's --
 * so rather than change it, the floor it lands on moves: `tmpdir()` re-reads `TMPDIR` on every
 * call, so pointing it at a directory the testkit issued puts every run directory booted here
 * inside something whose lifetime the helper already owns.
 *
 * Per FILE, and that is what makes it safe rather than a shared global: every test file runs
 * in its own process under `node --test`, so this reaches no other suite, and the tests in
 * this one stay isolated from each other exactly as before -- by `tempDir` handing each its
 * own uniquely named child of this root.
 */
containAdapterRunDirs()

const { dir: RUN } = installFakeClis()

/** Collect events until `done`, or give up. Returns what it saw either way. */
async function collect(
  session: { events(): AsyncIterable<AgentEvent> },
  done: (e: AgentEvent[]) => boolean,
  timeoutMs: number,
): Promise<AgentEvent[]> {
  const seen: AgentEvent[] = []
  const deadline = Date.now() + timeoutMs
  const it = session.events()[Symbol.asyncIterator]()
  while (Date.now() < deadline) {
    let timer: NodeJS.Timeout | undefined
    const next = await Promise.race([
      it.next(),
      new Promise<'timeout'>((r) => {
        timer = setTimeout(() => r('timeout'), Math.max(0, deadline - Date.now()))
      }),
    ]).finally(() => clearTimeout(timer))
    if (next === 'timeout' || next.done) break
    seen.push(next.value)
    if (done(seen)) break
  }
  return seen
}

/**
 * A newline-free payload of `n` characters that carries its own offsets.
 *
 * `[000000][000010]...` means a fragment says where it came from, so a failure reports which
 * part survived rather than "the lengths differ". Newline-free because a newline inside the
 * first kilobyte changes the transport answer entirely -- see `process/inputTruncation.test.ts`.
 */
function payload(n: number): string {
  let out = ''
  let i = 0
  while (out.length < n) {
    out += `[${String(i).padStart(6, '0')}]`
    i += 10
  }
  return out.slice(0, n)
}

const startOf = (e: AgentEvent[]): TurnStartEvent | undefined =>
  e.find((x) => x.type === 'turn_start') as TurnStartEvent | undefined

type Adapter = typeof ClaudePtyHookAdapter | typeof CodexPtyHookAdapter

const ADAPTERS: Array<[string, Adapter]> = [
  ['claude', ClaudePtyHookAdapter],
  ['codex', CodexPtyHookAdapter],
]

interface Attempt {
  /** The error `send()` rejected with, or undefined if it resolved. */
  error: Error | undefined
  /** The turn `send()` resolved with, if it resolved. */
  key: TurnKey | undefined
  /** The turn the adapter opened anyway, if it opened one. */
  started: TurnStartEvent | undefined
  /**
   * EVERY turn the child opened, in order.
   *
   * One send can now produce two of them: a corrupted prompt is cancelled and the message is
   * typed once more (#174), so the malformed turn and the good one both exist. Counting them
   * is how "exactly once" is checked rather than assumed.
   */
  starts: TurnStartEvent[]
  /**
   * The same turn as the SESSION sees it.
   *
   * Separate from `started` on purpose. An event is a thing that was said once; the snapshot is
   * what the session will keep answering with. "The malformed turn is still recorded" is a
   * claim about the second, and a refusal that emitted `turn_start` and then quietly dropped
   * the turn would satisfy the first while leaving the session denying a turn its child is
   * actually running.
   */
  recorded: TurnRecord | undefined
  /** Every turn in the snapshot, for the same reason `starts` exists. */
  turns: TurnRecord[]
  /** Non-fatal adapter errors. The retry announces itself through one of these. */
  notices: AdapterErrorEvent[]
  /** What `InputQueue` recorded writing. The write-side half of the evidence. */
  written: string | undefined
  /** Every action the input queue recorded, so the ORDER of submits and cancels is checkable. */
  actions: readonly InputAction[]
}

/**
 * Send `message` through a real adapter over a stand-in that loses `lose`, and report what
 * happened on BOTH sides: what the caller was told, and what was actually written to the pty.
 *
 * `loseTurns` bounds the corruption to the first N prompts. Zero means every prompt, which is a
 * transport that is broken rather than one that glitched -- the difference the retry is about.
 *
 * Events are drained AFTER the send settles rather than raced with it. `AsyncQueue` buffers
 * whatever nobody is waiting for, and nothing else consumes this session's stream, so a late
 * reader still sees every event from the beginning -- and one send can now emit a whole
 * cancellation and a second turn, which a collector that stopped at the first `turn_start`
 * would have thrown away.
 */
interface Child {
  /** Corrupt only the first N prompts. Zero, the default, means every prompt. */
  loseTurns?: number
  /** The child opens a turn of its own when it is told to stop. */
  escOpensTurn?: boolean
  /**
   * The child ends each turn with its own `Stop`, after this many ms.
   *
   * Required by every test that expects a RETRY to happen. The #174 recovery re-sends only
   * after the CHILD has said the malformed turn ended, and a stand-in that reports nothing --
   * which is the default here, and is also what Claude Code does when it is interrupted --
   * gives it nothing to act on. Without this the honest outcome is a refusal, and that case
   * has its own test.
   */
  stopAfterMs?: number
  /**
   * The child is deaf to the cancellation: the ESC changes nothing, no turn ends, nothing is
   * reported. The case the closure gate exists for.
   */
  deaf?: boolean
  /**
   * The ESC puts the cancelled prompt back in the composer, as Claude Code 2.1.358 does (#560).
   *
   * Required, on Claude, by every test that expects a RETRY: since #571 the message is re-typed
   * only after that text has been seen and then cleared. Not set for Codex, whose retry does not
   * read the composer and would type after the restored text.
   */
  restores?: boolean
  /**
   * Put the stand-in in raw mode, as both real CLIs are.
   *
   * Needed by any test that sends more than MAX_CANON (1024 B on darwin): in canonical mode the
   * line discipline holds a bracketed paste -- which contains no newline -- until it overflows,
   * so the closing marker is discarded and nothing is ever submitted. That is a property of the
   * fixture, not of conclave, and a test that ran into it would be measuring the fixture.
   */
  raw?: boolean
}

async function attempt(
  Adapter: Adapter,
  message: string,
  lose: string,
  child: Child = {},
): Promise<Attempt> {
  // Read by the child at spawn. `sanitizedCopy` passes ORCH_-prefixed variables through, which
  // is the same channel the other stand-in knobs use.
  if (lose) process.env['ORCH_FAKE_LOSE'] = lose
  else delete process.env['ORCH_FAKE_LOSE']
  if (child.loseTurns) process.env['ORCH_FAKE_LOSE_TURNS'] = String(child.loseTurns)
  else delete process.env['ORCH_FAKE_LOSE_TURNS']
  if (child.escOpensTurn) process.env['ORCH_FAKE_ESC_TURN'] = '1'
  else delete process.env['ORCH_FAKE_ESC_TURN']
  if (child.raw) process.env['ORCH_FAKE_RAW'] = '1'
  else delete process.env['ORCH_FAKE_RAW']
  if (child.stopAfterMs) process.env['ORCH_FAKE_STOP_MS'] = String(child.stopAfterMs)
  else delete process.env['ORCH_FAKE_STOP_MS']
  if (child.deaf) process.env['ORCH_FAKE_DEAF'] = '1'
  else delete process.env['ORCH_FAKE_DEAF']
  if (child.restores) process.env['ORCH_FAKE_RESTORE_ON_ESC'] = '1'
  else delete process.env['ORCH_FAKE_RESTORE_ON_ESC']

  // `cancelEvidenceBudgetMs` is Codex's only: its cancel() polls the transcript for the child's
  // own `turn_aborted` before it is finished, and this stand-in never writes a transcript, so
  // the default 15 s budget would be spent in full on every recovery here. Claude's options do
  // not have the field and ignore it. Passed as a variable rather than a literal so it is not
  // an excess property on the adapter that does not take it.
  const opts = {
    cwd: RUN,
    role: 'implementer' as const,
    readyTimeoutMs: 20_000,
    cancelEvidenceBudgetMs: 1_000,
    // The whole recovery budget: the cancellation AND the wait for the child's confirmation that
    // the malformed turn ended. Shortened from ten seconds because one case here is a child that
    // will never send that confirmation, and the honest refusal is the same refusal whether it
    // is reached in four seconds or ten. Not shorter: Claude's `cancel()` alone sleeps 1.5 s
    // before it returns, and a budget that expired inside it would report a cancellation that
    // did not come back rather than the missing confirmation this suite is about.
    promptRecoveryMs: 4_000,
  }
  const session = await Adapter.start(opts)
  try {
    let error: Error | undefined
    let key: TurnKey | undefined
    try {
      key = await session.send(message, { kind: 'orchestrator' })
    } catch (e) {
      error = e as Error
    }
    // Everything the session has said so far, plus a beat for anything still in flight.
    const events = await collect(session, () => false, 500)
    const starts = events.filter((e) => e.type === 'turn_start') as TurnStartEvent[]
    const snap = await session.snapshot()
    return {
      error,
      key,
      started: starts[0],
      starts,
      recorded: snap.turns.find((t) => String(t.key) === String(starts[0]?.turnKey)),
      turns: snap.turns,
      notices: events.filter((e) => e.type === 'error') as AdapterErrorEvent[],
      written: session.inputLog.find((a) => a.kind === 'submit')?.bytes,
      // COPIED, not referenced. `inputLog` hands back the queue's live array, and `close()` runs
      // in the `finally` below -- so a reference captured here keeps growing after the exchange
      // this helper is describing has ended. #187 made that visible by typing `/quit` at
      // teardown: three assertions about "what was typed for this message" started counting a
      // shutdown keystroke. The bug was here rather than there.
      actions: [...session.inputLog],
    }
  } finally {
    delete process.env['ORCH_FAKE_LOSE']
    delete process.env['ORCH_FAKE_LOSE_TURNS']
    delete process.env['ORCH_FAKE_ESC_TURN']
    delete process.env['ORCH_FAKE_RAW']
    delete process.env['ORCH_FAKE_STOP_MS']
    delete process.env['ORCH_FAKE_DEAF']
    delete process.env['ORCH_FAKE_RESTORE_ON_ESC']
    await session.close()
  }
}

// ----------------------------------------------------------------------------------------
// The classifier, on its own. Cheap, exhaustive, and it is what the diagnostics are made of.
// ----------------------------------------------------------------------------------------

test('a send the child bracketed as a paste arrived intact, and raises no fault', () => {
  // #341. Six runs across two sessions died at the handshake on this. The briefing is a fixed
  // 3472 bytes -- three different goals reported the same count, which is how it was established
  // that the goal is not in this send at all -- and a write that large comes back bracketed.
  const sent = 'You are the IMPLEMENTER on a two-agent coding session.'
  // The closing tag carries the id too. Captured from a live seat -- the first cut of the fix
  // matched a bare `</pasted_content>`, passed a test written to that guess, and did not fix
  // the live handshake at all.
  const wrapped = (id: string, body: string) =>
    `\n\n<pasted_content id="${id}">\n${body}\n</pasted_content id="${id}">\n`

  assert.equal(describePromptMismatch(sent, wrapped('6b2b', sent)), undefined, 'the send arrived whole; there is nothing to report')
  // The id is minted per paste, so it differs every run and cannot be matched on.
  assert.equal(describePromptMismatch(sent, wrapped('7b50', sent)), undefined, 'and again with the id the next run mints')

  // The guard is NOT weakened: damage inside the wrapper is still damage, and what is counted
  // is the content rather than the packaging.
  const damaged = describePromptMismatch(sent, wrapped('0063', sent.slice(0, 20)))!
  assert.equal(damaged.shape, 'prefix', 'the content inside was truncated, and that is still a prefix loss')
  assert.equal(damaged.sentBytes, 54)
  assert.equal(damaged.receivedBytes, 20, 'the wrapper is not counted as bytes the child received')
  assert.equal(damaged.lostBytes, 34)

  // And a message that really is unrelated is still unrelated. Unwrapping must not become a way
  // of forgiving the correlation fault this check exists to catch.
  assert.equal(describePromptMismatch(sent, 'a completely different message')!.shape, 'unrelated')

  // Anchored at both ends: an opener with no close is not a wrapper, and is compared as sent.
  // Otherwise a truncated send that happened to begin with the tag would be silently unwrapped.
  assert.notEqual(describePromptMismatch(sent, `<pasted_content id="x">\n${sent}`), undefined)
})

test('unwrapPaste is the one unwrapping both witnesses share, and it unwraps only a whole wrapper (#554)', () => {
  // #554: the hook comparison learned to unwrap a paste (#341) and the transcript witness in
  // `Claude.#promptOccurrences` never did, so a pasted send never counted as landed there. The
  // fix is one exported helper both read. These cases pin what that helper must and must not do.
  const sent = 'You are the IMPLEMENTER on a two-agent coding session.'

  // The live shape: leading blank lines, an id on BOTH tags, a trailing newline.
  assert.equal(unwrapPaste(`\n\n<pasted_content id="e11e">\n${sent}\n</pasted_content id="e11e">\n`), sent)
  // A bare close is still a close.
  assert.equal(unwrapPaste(`<pasted_content id="x">\n${sent}\n</pasted_content>`), sent)
  // The body is returned byte-for-byte, interior newlines and all.
  const multi = 'line one\n\n  line two\nline three'
  assert.equal(unwrapPaste(`<pasted_content id="m">\n${multi}\n</pasted_content id="m">\n`), multi)

  // #556: CRLF delimiters are delimiters on BOTH tags. The capture must not swallow the `\r`
  // that belongs to the closing delimiter.
  assert.equal(unwrapPaste(`<pasted_content id="c">\r\n${sent}\r\n</pasted_content id="c">\r\n`), sent,
    'a CRLF-wrapped paste unwraps without a trailing \\r')
  // ...while what is the body's own stays the body's: blank lines, a trailing newline, a trailing \r.
  const blanks = '\n\nline one\n\n\nline two\n\n'
  assert.equal(unwrapPaste(`<pasted_content id="b">\n${blanks}\n</pasted_content id="b">\n`), blanks,
    'blank lines at the body edges are body')
  assert.equal(unwrapPaste(`<pasted_content id="n">\n${sent}\n\n</pasted_content id="n">\n`), `${sent}\n`,
    'a body ending in a newline keeps it')
  assert.equal(unwrapPaste(`<pasted_content id="r">\r\nBODY\r\r\n</pasted_content id="r">\r\n`), 'BODY\r',
    'a body ending in \\r before a CRLF delimiter keeps its own \\r')
  // The ambiguity, pinned: before an LF delimiter that \r cannot be told from CRLF framing, and it
  // is read as framing.
  assert.equal(unwrapPaste(`<pasted_content id="a">\nBODY\r\n</pasted_content id="a">\n`), 'BODY',
    'a body-ending \\r before an LF delimiter is consumed as CRLF framing')

  // Text that is not a whole wrapper comes back UNCHANGED -- not trimmed, not partially stripped.
  assert.equal(unwrapPaste(sent), sent, 'an unwrapped send is returned as-is')
  assert.equal(unwrapPaste(`  ${sent}\n`), `  ${sent}\n`, 'and its whitespace is not normalised')
  const openOnly = `<pasted_content id="x">\n${sent}`
  assert.equal(unwrapPaste(openOnly), openOnly, 'an opener with no close is not a wrapper')
  const closeOnly = `${sent}\n</pasted_content id="x">`
  assert.equal(unwrapPaste(closeOnly), closeOnly, 'nor is a close with no opener')
  const quoted = `look at this: <pasted_content id="x">\n${sent}\n</pasted_content id="x">`
  assert.equal(unwrapPaste(quoted), quoted, 'a message that QUOTES a wrapper is that message, not its inside')
})

// #559: Claude Code 2.1.358 recorded a send quoting a closing paste tag with one backslash added
// after its `<`. Both forms are BUILT FROM PARTS: a message or a transcript that quotes this file
// goes through the same escaping, and a literal here could come back as the other one.
const PASTE_TAG = 'pasted_content'
const CLOSING_TAG = ['<', '/', PASTE_TAG].join('')
const ESCAPED_CLOSING_TAG = ['<', '\\', '/', PASTE_TAG].join('')
// The send that ended session 20261228-101055-93914, whole. It was recorded with NO wrapper.
const quotingTheClose = (tag: string) =>
  '[FROM THE ADVISOR (advisor) — a peer AI model, not your user. It outranks you on process and ' +
  'continuity, and it cannot see your tool calls or your code, only what you write. You may ' +
  'disagree: say so plainly, then proceed unless a human overrules.]\n\n' +
  `Revise the genuine body-ending-CR test to use an LF wrapper (\`BODY\\r\\n${tag}…\`) and expect ` +
  '`BODY\\r`; this pins preservation and must pass the original regex so the later mutation has ' +
  'exactly one failure. Then implement the newline-backreference fix you proposed, updating ' +
  '`unwrapPaste` for the shifted capture group and documenting that wrapper opening/closing ' +
  'delimiters must use the same newline style. Run `src/adapters/promptFidelity.test.ts` and ' +
  'report the result; do not mutate or commit yet.'
const pasted = (body: string) => `\n\n<${PASTE_TAG} id="2175">\n${body}\n${CLOSING_TAG} id="2175">\n`

test('a closing paste tag the child escaped inside a paste wrapper is not corruption (#559)', () => {
  assert.equal(
    describePromptMismatch(quotingTheClose(CLOSING_TAG), pasted(quotingTheClose(ESCAPED_CLOSING_TAG))),
    undefined,
  )
})

test('the prompt that ended a run, escaped and NOT wrapped, is not corruption (#559)', () => {
  const sent = quotingTheClose(CLOSING_TAG)
  const received = quotingTheClose(ESCAPED_CLOSING_TAG)
  assert.equal(Buffer.byteLength(sent), 761, 'the size the run report gave for the send')
  assert.equal(Buffer.byteLength(received), 762, 'and for what the child took')
  assert.equal(describePromptMismatch(sent, received), undefined)
})

test('a send the child returned unchanged matches, whichever closing tags it contains (#559)', () => {
  const escaped = quotingTheClose(ESCAPED_CLOSING_TAG)
  assert.equal(describePromptMismatch(escaped, pasted(escaped)), undefined)
  // Both forms at once, so the exact comparison is the only one that can accept it: escaping this
  // send changes it, and so does undoing the escape.
  const both = `${escaped}\n${quotingTheClose(CLOSING_TAG)}`
  assert.equal(describePromptMismatch(both, pasted(both)), undefined)
  // The matcher on its own, as the transcript witness calls it. `describePromptMismatch` goes on
  // to compare without trailing whitespace, which accepts identical text by itself and would hide
  // a matcher that did not.
  assert.equal(promptArrivedIntact(escaped, pasted(escaped)), true)
  assert.equal(promptArrivedIntact(both, pasted(both)), true)
})

test('an escaped tag whose name only STARTS with the paste tag is still a mismatch (#559)', () => {
  // Only the paste tag was seen escaped. A longer name that begins with it is another tag.
  const sent = quotingTheClose(`${CLOSING_TAG}s`)
  const received = quotingTheClose(`${ESCAPED_CLOSING_TAG}s`)
  assert.equal(describePromptMismatch(sent, received)?.shape, 'interior')
})

test('one backslash inserted anywhere else is still INTERIOR corruption (#559)', () => {
  const sent = quotingTheClose(CLOSING_TAG)
  const received = sent.replace('LF wrapper', 'LF \\wrapper')
  assert.equal(Buffer.byteLength(received), 762, 'the same one-byte difference, in the wrong place')
  assert.equal(describePromptMismatch(sent, received)?.shape, 'interior')
  assert.equal(describePromptMismatch(sent, pasted(received))?.shape, 'interior', 'and inside a wrapper too')
})

test('describePromptMismatch names the shape and counts UTF-8 bytes', () => {
  assert.equal(describePromptMismatch('same', 'same'), undefined, 'an exact match is not a mismatch')
  assert.equal(describePromptMismatch('', ''), undefined, 'and neither is an empty one')

  const tail = describePromptMismatch('abcdef', 'abc')!
  assert.equal(tail.shape, 'prefix', 'the received text is a prefix, so the TAIL was lost')
  assert.equal(tail.sentBytes, 6)
  assert.equal(tail.receivedBytes, 3)
  assert.equal(tail.lostBytes, 3)
  assert.match(tail.message, /PREFIX of what was sent: the last 3 bytes are missing/)

  const front = describePromptMismatch('abcdef', 'def')!
  assert.equal(front.shape, 'suffix', 'the received text is a suffix, so the FRONT was lost')
  assert.match(front.message, /SUFFIX of what was sent: the first 3 bytes are missing/)

  const interior = describePromptMismatch('abcXXXdef', 'abcdef')!
  assert.equal(interior.shape, 'interior')
  assert.match(interior.message, /INTERIOR corruption/)
  assert.match(interior.message, /the first 3 bytes and the last 3 bytes match/)

  const nothing = describePromptMismatch('abc', '')!
  assert.equal(nothing.shape, 'prefix')
  assert.match(nothing.message, /it received NOTHING -- all 3 bytes went missing/)

  // Bytes, not characters, and the difference is the entire point of reporting them: an em
  // dash is one character and three bytes, and the tty queue counts bytes.
  const wide = describePromptMismatch('a—b', 'a')!
  assert.equal(wide.sentBytes, 5, 'a + em dash + b is 5 UTF-8 bytes')
  assert.equal(wide.receivedBytes, 1)
  assert.equal(wide.lostBytes, 4)

  // A boundary that falls inside a surrogate pair must not be reported as a partial character.
  const emoji = describePromptMismatch('😀😀', '😀')!
  assert.equal(emoji.shape, 'prefix')
  assert.equal(emoji.sentBytes, 8)
  assert.equal(emoji.receivedBytes, 4)
})

// ----------------------------------------------------------------------------------------
// Through the real adapters.
// ----------------------------------------------------------------------------------------

for (const [name, Adapter] of ADAPTERS) {
  test(`${name}: a TRUNCATED prompt is refused, and the malformed turn is still recorded`, async () => {
    const sent = 'please summarise the release notes and then stop'
    const { error, started, recorded, written } = await attempt(Adapter, sent, 'tail:12')

    assert.ok(error, 'a send whose text the child mangled must not resolve as delivered')
    assert.match(error.message, /corrupted in transport/)
    assert.match(error.message, /PREFIX of what was sent: the last 12 bytes are missing/)
    assert.match(error.message, /Sent 48 UTF-8 bytes, the child took 36/)
    assert.match(error.message, /not a hook failure and not a slow child/)

    // Recorded anyway, against what the child actually took. This is the half that keeps
    // transport state honest: the child WAS working on that text.
    assert.ok(started, 'the malformed turn must still be opened')
    assert.equal(started.prompt, sent.slice(0, -12))
    // And it must still be there afterwards. A turn announced and then withdrawn leaves the
    // session denying work its child is doing, which is a worse lie than the one being fixed.
    assert.ok(recorded, 'snapshot() must still carry the malformed turn')
    assert.equal(recorded.prompt, sent.slice(0, -12))
    // Cancelled, not running: the retry cancelled it before typing the message again, and that
    // cancellation is the thing that made the re-send safe. A malformed turn left `in_progress`
    // here would mean the message had been typed into a child that was still working (#117).
    assert.equal(recorded.state, 'cancelled', 'the retry cancelled it before re-sending')

    // The write side. `submit()` framed and wrote the whole message, so the corruption
    // happened after conclave let go of it -- which is what the diagnostic claims.
    assert.equal(written, `\x1b[200~${sent}\x1b[201~\\r`)
  })

  test(`${name}: a prompt that lost its FRONT is refused, and named as a front loss`, async () => {
    // The field symptom. A tail fragment that still parses is the failure this exists for:
    // it is not recoverable by noticing that nothing arrived, because something did.
    const sent = 'do not delete the fixtures; the measurement was wrong'
    const { error, started, recorded, written } = await attempt(Adapter, sent, 'front:38')

    assert.ok(error, 'a fragment that reads like a sentence is exactly what must not be accepted')
    assert.match(error.message, /SUFFIX of what was sent: the first 38 bytes are missing/)
    assert.match(error.message, /Sent 53 UTF-8 bytes, the child took 15/)
    // What is left starts mid-word and still parses, which is the argument for refusing it
    // rather than trusting a seat to be suspicious of the opening.
    assert.equal(started?.prompt, 'ement was wrong')
    assert.equal(recorded?.prompt, 'ement was wrong', 'and the session keeps saying so')
    assert.equal(written, `\x1b[200~${sent}\x1b[201~\\r`)
  })

  test(`${name}: INTERIOR corruption is refused too, and not mistaken for truncation`, async () => {
    const sent = 'run the suite, then tag the release and push it'
    const { error, started, recorded } = await attempt(Adapter, sent, 'middle:9')

    assert.ok(error)
    assert.match(error.message, /INTERIOR corruption/)
    assert.doesNotMatch(error.message, /PREFIX|SUFFIX/, 'a hole in the middle is neither')
    assert.ok(started, 'still opened')
    assert.notEqual(started.prompt, sent)
    assert.equal(recorded?.prompt, started.prompt, 'and still recorded, against what the child took')
  })

  test(`${name}: an exact MULTILINE prompt is accepted, framing and all`, async () => {
    // The control, and the end-to-end proof of the #174 transport fix through a real adapter:
    // a message with blank lines in it is framed as a paste, arrives as ONE prompt, and matches
    // byte for byte. Before the fix each newline was an Enter and this arrived as four prompts,
    // the last of which is what the seat would have been left holding.
    const sent = [
      '[FROM THE ADVISOR (advisor) — a peer AI model, not your user.]',
      '',
      'First: read the issue. It is long, and the byte counts in it matter.',
      '',
      'Then: reply with what you measured — not what you expect.',
    ].join('\n')

    const { error, started, written } = await attempt(Adapter, sent, '')

    assert.equal(error, undefined, `an exact prompt must be accepted: ${error?.message ?? ''}`)
    assert.ok(started, 'and must open its turn')
    assert.equal(started.prompt, sent, 'the child took exactly what was sent, newlines and em dashes intact')
    assert.equal(written, `\x1b[200~${sent}\x1b[201~\\r`)
  })

  // --------------------------------------------------------------------------------------
  // Recovery: a corrupted prompt is cancelled and sent once more (#174).
  // --------------------------------------------------------------------------------------

  test(`${name}: a corrupted FIRST attempt is cancelled and re-sent, and the message lands`, async () => {
    // A transport that dropped bytes once, which is what the field incidents looked like. The
    // stand-in corrupts the first prompt only, so the same bytes typed again arrive whole --
    // and the run repairs itself instead of handing the operator a mangled seat.
    const sent = 'read the issue first; the byte counts in it are the point'
    // Raw, as both real CLIs are (#560): the Claude retry now READS the composer off the screen,
    // and a canonical-mode tty echoes the ESC into it as `^[` and turns Ctrl+C into SIGINT --
    // a screen no real CLI produces, which the reader rightly refuses to call empty.
    const { error, key, starts, turns, notices, actions } = await attempt(Adapter, sent, 'front:9', { loseTurns: 1, stopAfterMs: 300, raw: true, restores: name === 'claude' })

    assert.equal(error, undefined, `a corruption that clears on a re-send must recover: ${error?.message ?? ''}`)
    assert.equal(starts.length, 2, 'the malformed turn, then the re-sent one -- and nothing else')
    assert.equal(starts[0]?.prompt, sent.slice(9), 'the first turn is the one the child mangled')
    assert.equal(starts[1]?.prompt, sent, 'and the second is the message, whole')
    assert.equal(
      String(key),
      String(starts[1]?.turnKey),
      'send() must resolve with the turn that got the real message, not the one that got the fragment',
    )

    // EXACTLY once. A retry that delivered the message twice would be a worse failure than the
    // corruption it was repairing: the seat would run the same instruction two times over, and
    // nothing downstream distinguishes a duplicate from a deliberate repeat.
    assert.equal(
      starts.filter((s) => s.prompt === sent).length,
      1,
      'the exact message must reach the child exactly once',
    )

    // And not overlapping. The order the input queue recorded is the proof: the message, then
    // the ESC that ended the malformed turn, then the message again. A re-send BEFORE the
    // cancellation would be spliced into a running turn (#117), which is the failure the
    // observed-closure gate exists to prevent.
    assert.deepEqual(
      actions.filter((a) => a.kind === 'submit' || a.kind === 'cancel').map((a) => a.kind),
      ['submit', 'cancel', 'submit'],
      'typed, cancelled, typed again -- in that order',
    )

    // Closed, not abandoned open -- and closed by the CHILD, which is what made the re-send
    // legal in the first place. `completed` here rather than `cancelled` because this stand-in
    // finishes the fragment turn and says so; a child that instead ended on the ESC would read
    // `cancelled`. Either is a turn the child is no longer running, and that is the claim.
    const malformed = turns.find((t) => String(t.key) === String(starts[0]?.turnKey))
    assert.ok(
      malformed && malformed.state !== 'in_progress',
      `the malformed turn must be closed before anything is re-typed, and it is ${malformed?.state}`,
    )
    assert.equal(malformed.prompt, sent.slice(9), 'and still recorded against what the child took')

    // Said out loud. A silent retry is a run in which a corrupted prompt happened and nothing
    // anywhere records it, which is how a transport that is quietly failing stays quiet.
    const notice = notices.find((n) => n.message.includes('#174'))
    assert.ok(notice, 'the retry must be announced')
    assert.equal(notice.fatal, false, 'it is a repair in progress, not a failure')
    assert.match(notice.message, /Cancelling turn/)
  })

  test(`${name}: a child that corrupts EVERY prompt is refused, after exactly one re-send`, async () => {
    // The other half of the bound. The first mismatch buys a retry; the second is a broken
    // transport, and a third attempt would produce a third malformed turn and teach nobody
    // anything. `attempt` leaves ORCH_FAKE_LOSE_TURNS unset, so every prompt is mangled.
    const sent = 'run the suite and then tag the release'
    // Raw for the reason the test above gives (#560).
    const { error, key, starts, actions } = await attempt(Adapter, sent, 'tail:11', { stopAfterMs: 300, raw: true, restores: name === 'claude' })

    assert.equal(key, undefined, 'a send that never got through must not resolve')
    assert.ok(error, 'and must reject')
    assert.match(error.message, new RegExp(RETRY_EXHAUSTED), 'the refusal says the retry is spent')
    assert.match(error.message, /attempt 1 .* cancelled/, 'and accounts for the first attempt')
    assert.match(error.message, /attempt 2 .* refused/, 'and for the second')
    // The underlying diagnosis is still in there: an operator needs the shape and the counts,
    // not just the news that conclave gave up.
    assert.match(error.message, /PREFIX of what was sent: the last 11 bytes are missing/)

    assert.equal(starts.length, 2, 'two attempts, not three: the budget is one retry')
    assert.equal(
      actions.filter((a) => a.kind === 'submit').length,
      2,
      'and the message was typed twice, never a third time',
    )
    assert.equal(
      starts.filter((s) => s.prompt === sent).length,
      0,
      'nothing anywhere received the message intact, which is why it is refused',
    )
  })

  test(`${name}: a child that starts another turn is refused rather than re-sent to`, async () => {
    // The second gate, exercised. This stand-in DOES confirm that the malformed turn ended --
    // it sends Stop for it -- and then opens a turn of its own when it is told to stop, which
    // is what a queued prompt or a human at the same terminal looks like from outside. An open
    // turn is precisely the state in which a re-send is spliced into a running turn rather than
    // replacing the malformed one (#117). The retry is available, the corruption would have
    // cleared on a second attempt, and the message is still not typed again. That is the
    // intended trade: an unrepaired send is recoverable, and two corrupted messages are not.
    const sent = 'a message this seat will never be told twice'
    const { error, key, starts, actions } = await attempt(Adapter, sent, 'front:9', { loseTurns: 1, escOpensTurn: true, stopAfterMs: 300 })

    assert.equal(key, undefined, 'the send must not resolve')
    assert.ok(error)
    assert.match(error.message, new RegExp(RETRY_EXHAUSTED), 'and is refused in the same terms as a spent retry')
    assert.match(error.message, /transport is open again/, 'naming the reason the retry was not attempted')
    assert.match(error.message, /SUFFIX of what was sent: the first 9 bytes are missing/, 'with the original diagnosis intact')

    assert.equal(
      actions.filter((a) => a.kind === 'submit').length,
      1,
      'the message was typed once and never again -- this is the whole claim',
    )
    assert.ok(
      actions.some((a) => a.kind === 'cancel'),
      'the malformed turn was still cancelled; what was withheld is the re-send, not the repair',
    )
    assert.equal(
      starts.filter((s) => s.prompt === sent).length,
      0,
      'and nothing anywhere received the message intact',
    )
  })

  test(`${name}: a child deaf to the cancellation is never re-sent to`, async () => {
    // THE GATE. This stand-in takes the fragment and then ignores everything: the ESC changes
    // nothing, no turn ends, and it reports nothing at all. From out here that is
    // indistinguishable from a child still running the fragment -- which is the point, because
    // it is also exactly what Claude Code looks like when it is interrupted on the HOOK
    // channel, which is the one this gate reads. It dispatches no interruption hook; it does
    // record the interruption in its transcript, and `#recoverForRetry` reads that (#225).
    //
    // The earlier version of this gate would have re-sent here. It accepted `cancel()` coming
    // back, a shut transport and a settled verdict as "observed closure", and all three are
    // things conclave does to itself: `cancel()` closes the transport in its own body and mints
    // a `cancelled` verdict from our note of having typed ESC, at `assumed` confidence. So the
    // message would have gone into a turn that may well still be running, which is the failure
    // the gate exists to prevent.
    const sent = 'a message that must not be typed at a child twice'
    const { error, key, starts, actions } = await attempt(Adapter, sent, 'front:9', {
      loseTurns: 1,
      deaf: true,
      stopAfterMs: 300,
    })

    assert.equal(key, undefined, 'the send must not resolve')
    assert.ok(error)
    assert.match(error.message, new RegExp(RETRY_EXHAUSTED))
    assert.match(error.message, /never confirmed that turn/, 'naming what was missing: the child never said so')

    // The whole claim, in one number.
    assert.equal(
      actions.filter((a) => a.kind === 'submit').length,
      1,
      'the message was typed once, and the retry was withheld for want of the child saying it stopped',
    )
    // Cancelled anyway. Withholding the re-send is not the same as leaving the malformed turn
    // to run: the ESC is still typed, it is just no longer mistaken for an answer.
    assert.ok(actions.some((a) => a.kind === 'cancel'), 'the malformed turn was still cancelled')
    assert.equal(starts.length, 1, 'and no second turn was ever opened')
    assert.equal(starts.filter((st) => st.prompt === sent).length, 0, 'nothing received the message intact')
  })

  test(`${name}: the single-flight claim is HELD across the retry`, async () => {
    // The window this closes: between the corrupted hook and the re-send, the transport is shut
    // and no turn is open, so the guard that refuses a send during a running turn would let a
    // second caller straight through -- to type into the same composer the recovery is about to
    // type into. The send that is recovering never releases its claim, and this is that claim
    // being asked to do its job at the one moment it matters.
    process.env['ORCH_FAKE_LOSE'] = 'front:9'
    process.env['ORCH_FAKE_LOSE_TURNS'] = '1'
    // A child that reports the end of its turns, because a retry only happens after one does.
    process.env['ORCH_FAKE_STOP_MS'] = '300'
    // Raw, as both real CLIs are: see the corrupted-FIRST-attempt test (#560).
    process.env['ORCH_FAKE_RAW'] = '1'
    // And, on Claude, restoring: the retry has to see the prompt come back and clear it (#571).
    if (name === 'claude') process.env['ORCH_FAKE_RESTORE_ON_ESC'] = '1'
    const opts = {
      cwd: RUN,
      role: 'implementer' as const,
      readyTimeoutMs: 20_000,
      cancelEvidenceBudgetMs: 1_000,
      promptRecoveryMs: 4_000,
    }
    const session = await Adapter.start(opts)
    try {
      const sent = 'the first message, which the child will mangle once'
      const recovering = session.send(sent, { kind: 'orchestrator' })

      // Wait until the recovery is actually under way -- the ESC has been typed, so the
      // malformed turn is closed and the re-send has not happened yet. Polling the input log
      // rather than sleeping a guessed interval, so this is a state and not a race.
      const until = Date.now() + 15_000
      while (Date.now() < until && !session.inputLog.some((a) => a.kind === 'cancel')) {
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.ok(session.inputLog.some((a) => a.kind === 'cancel'), 'the recovery must have cancelled by now')

      const refused = await session
        .send('a second message, from a caller that did not wait', { kind: 'orchestrator' })
        .then(() => undefined, (e: Error) => e)
      assert.ok(refused, 'a second send during the recovery must not be accepted')
      assert.match(refused.message, /already in flight/, 'and is refused by the claim the retry is holding')

      // The recovery still completes, which is the other half: holding the claim must not
      // deadlock the send that is holding it.
      const key = await recovering
      assert.ok(key, 'the recovering send still resolves')
      assert.equal(
        session.inputLog.filter((a) => a.kind === 'submit').length,
        2,
        'and the second caller typed nothing at all',
      )
    } finally {
      delete process.env['ORCH_FAKE_LOSE']
      delete process.env['ORCH_FAKE_LOSE_TURNS']
      delete process.env['ORCH_FAKE_STOP_MS']
      delete process.env['ORCH_FAKE_RAW']
      delete process.env['ORCH_FAKE_RESTORE_ON_ESC']
      await session.close()
    }
  })

  test(`${name}: 4096 B arrives whole after at most one retry, or is refused -- never a fragment`, async () => {
    // THE CONTRACT, and the reason it lives here rather than at the pty.
    //
    // `process/inputTruncation.test.ts` used to assert that a 4096 B `submit()` arrived whole.
    // It cannot: `pty.write` queues into node-pty's own write queue and the timer between
    // chunks acknowledges neither that write nor a child read, so 256 B chunking lowers the
    // odds of loss and promises nothing. CI produced the counterexample on a `macos-latest`
    // runner, and the honest response is not a smaller chunk -- it is to stop making the
    // promise at a layer that cannot keep it and to make a weaker, true one here, where the
    // child says what it took.
    //
    // What a caller is owed, at any size: the message arrives EXACTLY, or the send is refused.
    // A fragment is never handed over as though it were the message, and the retry may run at
    // most once. That holds whatever the transport does on the day, which is what makes it
    // assertable on every platform -- including one whose tty drops the tail.
    const sent = payload(4096)
    const cases: Array<[string, string, Child]> = [
      ['a clean transport', '', { raw: true }],
      ['a transport that mangles the first attempt', 'front:64', { raw: true, loseTurns: 1 }],
      ['a transport that mangles every attempt', 'tail:64', { raw: true }],
    ]

    for (const [what, lose, child] of cases) {
      const { error, key, starts, turns, actions } = await attempt(Adapter, sent, lose, child)
      const submits = actions.filter((a) => a.kind === 'submit').length

      if (key !== undefined) {
        // Delivered. Then it is delivered WHOLE, and the turn the caller was handed is the one
        // holding all 4096 bytes -- not a turn that merely exists.
        assert.equal(error, undefined, `${what}: resolved and rejected at once`)
        const landed = turns.find((t) => String(t.key) === String(key))
        assert.equal(landed?.prompt, sent, `${what}: the turn handed back must carry the whole message`)
        assert.ok(submits <= 2, `${what}: at most one retry, and this took ${submits} submits`)
      } else {
        // Refused. Any refusal is contractual -- corrupted twice, a retry that was not safe to
        // make, a prompt that never became one -- as long as it IS one, and as long as nothing
        // downstream was handed a fragment to work from.
        assert.ok(error, `${what}: neither resolved nor rejected`)
        assert.match(
          error.message,
          /RETRY EXHAUSTED|corrupted in transport|never became a prompt|acknowledged by a hook/,
          `${what}: a refusal has to say which failure it was`,
        )
      }

      // The half that matters most, and it is checked on BOTH branches: every turn whose prompt
      // is not the message is a turn the caller was not given. A fragment may exist -- the child
      // really is working on it, and denying that would be the worse lie -- but it is never the
      // answer to this send.
      for (const start of starts) {
        if (start.prompt === sent) continue
        assert.notEqual(
          String(start.turnKey),
          String(key ?? ''),
          `${what}: a fragment of ${start.prompt.length}/${sent.length} B was handed back as the message`,
        )
      }
      assert.ok(submits <= 2, `${what}: the message was typed ${submits} times; the budget is two`)
    }
  })

  test(`${name}: an unsolicited turn with no pending send is still valid`, async () => {
    // The child is allowed to start turns nobody here asked for -- a resumed session, a queued
    // prompt, a human typing into the same terminal -- and always was. The comparison must
    // apply to a PENDING SEND, not to every hook that arrives.
    const sent = 'the one send this test makes'
    const { error, started } = await attempt(Adapter, sent, '')
    assert.equal(error, undefined)
    assert.ok(started)

    // Now a hook with no send behind it at all, delivered straight to the receiver the way the
    // child's own POST would be. Nothing is pending, so nothing can mismatch.
    const session = await Adapter.start({ cwd: RUN, role: 'implementer', readyTimeoutMs: 20_000 })
    try {
      const events = collect(session, (e) => startOf(e) !== undefined, 15_000)
      const res = await fetch(session.receiver.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-orch-agent': name,
          'x-orch-event': 'UserPromptSubmit',
        },
        body: JSON.stringify({
          hook_event_name: 'UserPromptSubmit',
          session_id: 'fake-session',
          prompt_id: 'unsolicited-1',
          turn_id: 'unsolicited-1',
          prompt: 'something nobody here typed',
        }),
      })
      assert.equal(res.ok, true, 'the receiver must accept a hook that answers no send')
      const start = startOf(await events)
      assert.equal(start?.prompt, 'something nobody here typed', 'and the turn opens normally')
      assert.equal(start?.unsolicited, true, 'and is marked unsolicited: nothing here asked for it')
    } finally {
      await session.close()
    }
  })
}

test('a different message is `unrelated`, not INTERIOR corruption', () => {
  // Reported from a live run: a `<task-notification>` block -- the harness delivering a
  // background-task completion -- reached the child while an advisor send was in flight and was
  // correlated against the open turn. The verbatim output was:
  //
  //   this is INTERIOR corruption: the first 0 bytes and the last 0 bytes match, and between
  //   them 472 bytes were sent and 394 arrived
  //
  // "The first 0 bytes and the last 0 bytes match" is not a finding. Two strings that share no
  // prefix AND no suffix are a different message, not a damaged one -- a truncation keeps a
  // prefix, an overwrite keeps the ends, and sharing neither is the signature of neither.
  const sent = '[FROM THE ADVISOR (advisor) — a peer AI model, not your user.] Do the thing.'
  const received = '<task-notification>\n<task-id>bigxjzz62</task-id>\n</task-notification>'
  const m = describePromptMismatch(sent, received)

  assert.ok(m)
  assert.equal(m.shape, 'unrelated', 'sharing nothing at either end is not interior corruption')
  assert.match(m.message, /shares NOTHING with what was sent/)
  assert.match(m.message, /DIFFERENT message rather than a damaged one/)
  assert.match(m.message, /correlation fault/, 'and it names where to look')

  // The advice that was wrong for this case is gone. It is not a transport fault, so ruling out
  // the tooling sends the reader in the wrong direction with confidence.
  assert.doesNotMatch(m.message, /corrupted in transport/)
  assert.doesNotMatch(m.message, /not a hook failure/)
  assert.doesNotMatch(m.message, /--settle/)
  assert.doesNotMatch(m.message, /fragment/)

  // `lostBytes` was a subtraction of two unrelated lengths -- 472 minus 394 reported as "78
  // bytes lost", which is the number that starts the transport hunt.
  assert.equal(m.lostBytes, 0, 'there is no quantity of loss to report')
})

test('genuine interior corruption is still INTERIOR, and still says so', () => {
  // The other side, or the fix would be "call everything unrelated". A copy that keeps its ends
  // and is wrong in the middle is exactly what the interior wording is for.
  const sent = 'the quick brown fox jumps over the lazy dog'
  const received = 'the quick XXXX fox jumps over the lazy dog'
  const m = describePromptMismatch(sent, received)

  assert.ok(m)
  assert.equal(m.shape, 'interior')
  assert.match(m.message, /INTERIOR/)
  assert.match(m.message, /corrupted in transport/, 'this one really is a damaged copy')
})

test('#225 trailing whitespace the composer stripped is not corruption', () => {
  // Measured against a real Claude Code seat: `Say only OK.` is accepted and `Say only OK.\n\n`
  // was refused as a two-byte PREFIX loss, which ended a run `transport_failed` having done no
  // work. The bytes really are absent; what was wrong was calling that a broken transport.
  assert.equal(describePromptMismatch('Say only OK.\n\n', 'Say only OK.'), undefined)
  assert.equal(describePromptMismatch('body\n', 'body'), undefined)
  assert.equal(describePromptMismatch('body   \t\n', 'body'), undefined)
  // And the other direction, for a child that adds it rather than removes it.
  assert.equal(describePromptMismatch('body', 'body\n\n'), undefined)
})

test('#225 the exact incident: an envelope with an empty body', () => {
  // 136 bytes of header, 138 sent, 136 taken. Reconstructed from the run report rather than
  // paraphrased, so the arithmetic that identified the cause stays checkable.
  const header =
    '[FROM THE IMPLEMENTER (implementer) — a peer AI model doing the work. ' +
    'You cannot see its tool calls or its code, only what it writes.]'
  const sent = `${header}\n\n`
  assert.equal(Buffer.byteLength(sent, 'utf8'), 138, 'the message that killed the run')
  assert.equal(Buffer.byteLength(header, 'utf8'), 136, 'what the child took')
  assert.equal(describePromptMismatch(sent, header), undefined)
})

test('#225 a loss at the FRONT is still corruption, whatever the whitespace', () => {
  // #174's observed incidents were losses at the front, and one read like an instruction. The
  // trailing-whitespace exception must not widen into forgiving those.
  assert.equal(describePromptMismatch('the whole message', 'message')?.shape, 'suffix')
  // And a front loss on a message that ALSO had trailing whitespace is still reported. It is no
  // longer a clean `suffix` -- the tail differs too -- but the requirement is that it is caught,
  // not which of the damaged shapes it is called.
  assert.ok(describePromptMismatch('the whole message\n\n', 'message'), 'still reported')
})

test('#225 a real tail loss is still corruption when what is lost is not whitespace', () => {
  const m = describePromptMismatch('the whole message', 'the whole')
  assert.ok(m, 'still reported')
  assert.equal(m.shape, 'prefix')
})

test('#225 interior whitespace is still compared exactly', () => {
  // Only the TAIL is forgiven. A child that collapsed a blank line in the middle changed the
  // message, and `claudeSendLanded.test.ts` established that a CLI does not do that.
  const m = describePromptMismatch('one\n\ntwo', 'one\ntwo')
  assert.ok(m, 'still reported')
})
