/**
 * An interrupted turn is recorded by the child, in the transcript, and that is what makes the
 * #174 retry reachable on a Claude seat (#225).
 *
 * The retry may only re-type a message once the CHILD has confirmed the turn ended -- our own
 * note of having typed ESC proves nothing about what the child did with it, and splicing a
 * second message into a turn that is still running is the failure the guard exists to prevent.
 *
 * The adapter's comment said Claude Code "records an interruption nowhere". Half right, and the
 * wrong half was load-bearing: no HOOK reports it, so `childClosure` never arrived and every
 * corrupted turn on a Claude seat was terminal for the run. The transcript does record it.
 *
 * Both halves are claims about another program, so both are checked against the installed
 * binary here rather than restated in a comment. This repository has had two such claims go
 * stale silently already -- see `hookEventNames.test.ts` -- and this file exists because a
 * third would put the retry back out of reach without anything failing.
 */

import { strict as assert } from 'node:assert'
import test from 'node:test'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

import { CLAUDE_INTERRUPTIONS, parseClaude } from '../transcript/parse.ts'
import { ABSENT_LITERAL_CANARY, installedBundle } from '../registry/installedBundle.ts'
import { ClaudePtyHookAdapter, readComposer } from './claude.ts'
import { installFakeClis } from './fakeCli.ts'
import { PtyProcess } from '../process/pty.ts'
import { sendOutcome } from '../testkit/sendOutcome.ts'
import { containAdapterRunDirs } from '../testkit/tempDir.ts'

// Same reasoning as `promptFidelity.test.ts`: the adapter booted here makes a run directory
// under `tmpdir()` and never removes it, so the floor it lands on is one the testkit owns.
containAdapterRunDirs()

const { dir: RUN, transcript: TRANSCRIPT } = installFakeClis()

/**
 * One corrupted send at a child that never reports its turns ending.
 *
 * `recordsInterruption` is the only variable: with it, the stand-in writes the interruption to
 * its transcript exactly as Claude Code does, and dispatches no hook for it either way.
 */
async function corruptedSend(
  child: 'records' | 'records, restores nothing' | 'writes nothing' | 'transcript, no record',
): Promise<Error | undefined> {
  writeFileSync(TRANSCRIPT, '')
  process.env['ORCH_FAKE_LOSE'] = 'tail:9'
  // ONCE. A transport that glitched and then recovered is what the retry is for; a permanently
  // broken one is refused on a different branch and would not reach the question this asks.
  process.env['ORCH_FAKE_LOSE_TURNS'] = '1'
  // NO `ORCH_FAKE_STOP_MS`, deliberately: this child reports no `Stop`, no `SessionEnd` and does
  // not exit, which is the state a real Claude seat is in after an ESC. Every hook-derived
  // closure is therefore unavailable, and the transcript is the only evidence there is.
  // Two knobs, because three children matter: one that keeps no transcript, one that keeps a
  // transcript showing the turn still running, and one that records the interruption.
  if (child !== 'writes nothing') process.env['ORCH_FAKE_WRITE_TRANSCRIPT'] = '1'
  else delete process.env['ORCH_FAKE_WRITE_TRANSCRIPT']
  if (child.startsWith('records')) process.env['ORCH_FAKE_INTERRUPT_TRANSCRIPT'] = '1'
  else delete process.env['ORCH_FAKE_INTERRUPT_TRANSCRIPT']
  // The prompt back in the composer, as 2.1.358 puts it: since #571 the retry is only taken once
  // that text has been seen and then cleared.
  if (child === 'records') process.env['ORCH_FAKE_RESTORE_ON_ESC'] = '1'
  else delete process.env['ORCH_FAKE_RESTORE_ON_ESC']

  const session = await ClaudePtyHookAdapter.start({
    cwd: RUN,
    role: 'implementer' as const,
    readyTimeoutMs: 20_000,
    promptRecoveryMs: 6_000,
  })
  try {
    return await session
      .send('a message the transport will mangle exactly once', { kind: 'orchestrator' })
      .then(() => undefined, (e: Error) => e)
  } finally {
    delete process.env['ORCH_FAKE_LOSE']
    delete process.env['ORCH_FAKE_LOSE_TURNS']
    delete process.env['ORCH_FAKE_INTERRUPT_TRANSCRIPT']
    delete process.env['ORCH_FAKE_RESTORE_ON_ESC']
    delete process.env['ORCH_FAKE_WRITE_TRANSCRIPT']
    await session.close()
  }
}

/**
 * Measured on 2.1.358, and the same in transcripts from 2.1.250, 2.1.259 and 2.1.281 but for
 * `rowSource`, which those do not have. The content is a LIST; a string is what a prompt is.
 */
const interrupted = (promptId: string, over: Record<string, unknown> = {}) => ({
  type: 'user',
  isSidechain: false,
  promptId,
  message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] },
  rowSource: 'harness',
  ...over,
})
const prompt = (promptId: string, text: string) => ({ type: 'user', promptId, message: { role: 'user', content: text } })
/** What a transcript line says, a prompt's string or an interruption's one block. */
const textOf = (line: string): string => {
  const { content } = (JSON.parse(line) as { message: { content: string | { text: string }[] } }).message
  return typeof content === 'string' ? content : content[0]!.text
}
const assistant = (text: string) => ({
  type: 'assistant',
  message: { content: [{ type: 'text', text }] },
})

test('#225 an interruption CLOSES the turn it follows rather than opening a new one', () => {
  // The defect, and it cost twice. The marker was taken for a prompt, so it opened a turn of its
  // own, left the real turn `in_progress` for ever, and buried the only evidence it had ended.
  const { turns } = parseClaude([
    prompt('p1', 'do the thing'),
    assistant('working on it'),
    interrupted('p1'),
  ])

  assert.equal(turns.length, 1, 'one turn happened, not two')
  assert.equal(turns[0]?.prompt, 'do the thing', 'and the marker is not a prompt')
  assert.equal(turns[0]?.state, 'cancelled', 'the child says the turn ended, which is the point')
})

test('#225 a prompt sent after an interruption is still a prompt', () => {
  // The interruption closes ONE turn. What follows it is ordinary work, and swallowing that
  // would trade a turn that never ends for a turn that never starts.
  const { turns } = parseClaude([
    prompt('p1', 'do the thing'),
    assistant('working'),
    interrupted('p1'),
    prompt('p2', 'do it again'),
    assistant('done'),
  ])

  assert.equal(turns.length, 2)
  assert.equal(turns[0]?.state, 'cancelled')
  assert.equal(turns[1]?.prompt, 'do it again')
  assert.equal(turns[1]?.state, 'in_progress', 'still open, having had no closure of its own')
})

test('#225 nothing written after the interruption is attached to the cancelled turn', () => {
  // Why the closure clears `current` as well as setting the state. Claude Code can write more
  // after an interruption -- an apology, a partial block already in flight -- and appending that
  // to the cancelled turn puts words into the report of a turn that did not finish. The relay
  // routes `report` to the other participant, so an advisor would read a truncated turn's
  // trailing sentence as its answer.
  const { turns } = parseClaude([
    prompt('p1', 'do the thing'),
    assistant('working on it'),
    interrupted('p1'),
    assistant('ok, stopping there'),
  ])

  assert.equal(turns.length, 1)
  assert.equal(turns[0]?.state, 'cancelled')
  assert.equal(turns[0]?.report, 'working on it', 'the report is what it said BEFORE it was stopped')
  assert.equal(
    turns[0]?.assistantText?.includes('ok, stopping there'),
    false,
    'and nothing written after the interruption joined it',
  )
})

test('#225 a turn that QUOTES the marker is not closed by it', () => {
  // A turn whose report quotes the marker is a turn that ran and said something, and cancelling
  // that one would discard work on the strength of a quotation.
  const { turns } = parseClaude([
    prompt('p1', 'do the thing'),
    assistant('the log said [Request interrupted by user] which I am quoting'),
  ])
  assert.equal(turns[0]?.state, 'in_progress', 'a quotation is not a closure')
})

test('#225 Claude Code still writes this marker — checked against the installed binary', () => {
  // A claim with an expiry date. If the marker is reworded, the parse above silently stops
  // recognising it and the retry silently goes back out of reach, with nothing failing.
  const bundle = installedBundle('claude')
  if ('why' in bundle) {
    // Not a failure: a machine without the CLI installed cannot answer, and saying so is
    // honest where inventing a pass is not.
    assert.ok(bundle.why.length > 0)
    return
  }
  assert.equal(
    bundle.bytes.includes(ABSENT_LITERAL_CANARY),
    false,
    'the canary must be absent, or this search matches anything and proves nothing',
  )
  for (const marker of CLAUDE_INTERRUPTIONS) {
    assert.ok(
      bundle.bytes.includes(marker),
      `${marker} is no longer in ${bundle.at}; the #225 transcript evidence has moved`,
    )
  }
})

test('#225 Claude Code still dispatches NO interruption hook — which is why the transcript is read', () => {
  // The other half, and the reason this is not simply wired to a hook. If an interruption event
  // ever appears, THIS is the test that should fail: a hook is better evidence than a parsed
  // marker, and the adapter should be moved onto it rather than left reading prose.
  const bundle = installedBundle('claude')
  if ('why' in bundle) return
  const text = bundle.bytes.toString('utf8')
  // The program's own enumeration of every event it dispatches, found by its known members
  // rather than by a variable name that minifies differently every release.
  const at = text.indexOf('"PreToolUse","PostToolUse"')
  assert.notEqual(at, -1, 'the hook enumeration could not be found; this test needs rewriting')
  const list = text.slice(at, text.indexOf(']', at))
  assert.ok(list.includes('"Stop"') && list.includes('"SessionEnd"'), 'the list is the one meant')
  for (const invented of ['Interrupt', 'Interrupted', 'UserInterrupt', 'TurnInterrupted', 'Cancelled']) {
    assert.equal(
      list.includes(`"${invented}"`),
      false,
      `Claude Code now dispatches ${invented}: prefer the hook over the transcript marker (#225)`,
    )
  }
})

test('#225 a corrupted prompt IS retried when the child recorded the interruption', async () => {
  // The defect this issue is about, end to end. The child mangles the first send, reports no
  // `Stop`, no `SessionEnd` and does not exit -- so before this fix the retry could not be
  // taken and the run ended `transport_failed`, having lost work over nine bytes.
  //
  // The only thing added is the child writing down what it did. That is enough, because it is
  // the CHILD saying the turn ended rather than conclave's note of having typed ESC.
  const error = await corruptedSend('records')
  assert.equal(
    error,
    undefined,
    `the retry should have been taken: ${error?.message ?? ''}`,
  )
})

test('#571 a child whose composer reads EMPTY after the ESC is refused, not retried', async () => {
  // The cost of the contract, pinned so it stays a decision. This child stopped, said so, and
  // restored nothing: typing would have been safe. But its one empty frame is the same picture as
  // the submit's own frame arriving late, and nothing on the screen tells the two apart.
  const error = await corruptedSend('records, restores nothing')
  assert.ok(error, 'an empty frame must not authorise the re-send')
  assert.match(error.message, /cancelled prompt was not seen back in the composer 4000 ms after the child confirmed the turn ended/)
  assert.match(error.message, /the last reading was an empty composer/)
  const prompts = readFileSync(TRANSCRIPT, 'utf8').split('\n').filter((line) => line !== '')
  assert.equal(prompts.length, 2, 'the cancelled attempt and the interruption, and nothing typed after them')
})

test('#225 and is still REFUSED when the child recorded nothing', async () => {
  // The guard the fix must not weaken. A child that says nothing anywhere -- no hook, nothing
  // in its transcript -- is indistinguishable from one still running the fragment, and typing a
  // second message into that turn is the failure the whole retry path exists to prevent. An
  // unrepaired send is recoverable by an operator; two messages spliced into one turn are not.
  const error = await corruptedSend('writes nothing')
  assert.ok(error, 'a child that confirmed nothing must not be typed into')
  assert.match(error.message, /never confirmed that turn/)
  assert.match(error.message, /no interruption recorded in its transcript/)
})

test('#225 a transcript that still shows the turn RUNNING is not confirmation', async () => {
  // The guard the transcript evidence rests on, and the case that separates "the child wrote
  // something" from "the child wrote that it stopped". This child keeps a transcript and its
  // prompt is in it, so there is plenty to read -- and what it says is that the turn is still
  // in progress, which is the one answer that must not release the retry.
  //
  // Without this the refusing case has an EMPTY transcript, which is answered by a different
  // branch, and the check that actually matters is never exercised.
  const error = await corruptedSend('transcript, no record')
  assert.ok(error, 'a turn the child still shows as running must not be typed into')
  assert.match(error.message, /no interruption recorded in its transcript/)
})

test('#560 a cancelled prompt the child RESTORES to its composer is not sent twice by the retry', async () => {
  // The #225 retry above works against a child whose composer is empty after the ESC. Claude
  // Code's is not. Observed live on 2.1.358: Esc put the exact submitted prompt back in the
  // composer, so a retry that types straight away delivers the message TWICE in one prompt.
  // That can only be judged corrupt, so RETRY EXHAUSTED is guaranteed, and the child is left
  // running the instruction twice over.
  //
  // Multiline, because the editing keys are line-local on 2.1.358: Ctrl+A then Ctrl+K, or
  // Ctrl+U, empties the line the cursor is on and leaves the ones above it (measured on expanded
  // text, recording in spikes/pty/fixtures/claude-2.1.358-composer.json). An earlier report that
  // Ctrl+A/Ctrl+K cleared the whole composer did not reproduce. A one-line message would let a
  // fix that used them pass here and double the prompt for real.
  //
  // #444 is NOT evidence of this. Its retry was refused rather than typed, and its first
  // accepted prompt was already oversized. It exercises the related recovery path only.
  const sent = await restoredComposerSend({})
  // The child's own transcript, which holds what its composer submitted. Checked before the
  // outcome because it names the defect, where the outcome only says the retry was spent.
  assertRecords(
    sent,
    [sent.message, '[Request interrupted by user]', sent.message],
    'the cancelled attempt, the interruption, then exactly ONE copy of the message',
  )
  assert.equal(sent.error, undefined, `the retry should have resolved: ${sent.error ?? ''}`)
  assert.equal(sent.key, 'fake-turn-2', 'and with the turn that took the whole message')
})

interface RestoredSend {
  message: string
  /** The turn `send()` resolved with. */
  key: string | undefined
  /** Or why it did not. */
  error: string | undefined
  /** What the child's composer submitted, verbatim. */
  records: string[]
  actions: readonly { kind: string; at: number }[]
  /** When `send()` was called and when it settled, on the clock the child's times use. */
  sentAt: number
  settledAt: number
  /** When the records were read, which is the fixture's own wait later. */
  readAt: number
  /** What the child logged through ORCH_FAKE_TIMES, in the order it happened. */
  childTimes: readonly { what: string; at: number }[]
}

/** One log of child times per send, so a child that outlives its test cannot write in the next. */
let restoredSends = 0

/**
 * `why`, and then why `send()` ended as it did (#649).
 *
 * For a check made BEFORE the outcome's own, which would otherwise hide the refusal that explains
 * it: the records go first because they name the defect, and a fixture's own precondition because
 * nothing after it means anything without it. Times are from the call to `send()`. The child's are
 * its own, not when its output arrived here. A step is "not seen" if it had not happened when the
 * records were read: a late redraw can still have been on its way.
 */
function explained(sent: RestoredSend, why: string): string {
  const times = (label: string, steps: readonly { at: number }[]): string =>
    `  ${label}: ${steps.map((s) => `+${s.at - sent.sentAt} ms`).join(', ') || 'not seen'}`
  const child = (what: string) => sent.childTimes.filter((s) => s.what === what)
  const conclave = (kind: string) => sent.actions.filter((a) => a.kind === kind)
  return [
    why,
    `  ${sendOutcome(sent)}`,
    times('send() settled', [{ at: sent.settledAt }]),
    times("child drew the submit's frame", child('submit frame')),
    times('conclave sent the ESC', conclave('cancel')),
    times('child handled the ESC', child('esc')),
    times('child drew after the ESC', child('frame after esc')),
    times('conclave sent the Ctrl+C', conclave('raw')),
    times('child handled the Ctrl+C', child('ctrl+c')),
    times('records read', [{ at: sent.readAt }]),
  ].join('\n')
}

/** Compare what the child's composer submitted. */
function assertRecords(sent: RestoredSend, expected: string[], why: string): void {
  assert.deepEqual(sent.records, expected, explained(sent, why))
}

/** How the frame `ORCH_FAKE_LATE_SUBMIT_FRAME` wrote to `path` reads, once it is known to be there. */
function lateFrame(sent: RestoredSend, path: string): ReturnType<typeof readComposer> {
  assert.ok(existsSync(path), explained(sent, 'the late frame was released'))
  return readComposer(readFileSync(path, 'utf8'), 120, 40)
}

/**
 * Hold the child's prompt hook back until the empty frame its submit drew has reached `pty`.
 *
 * The ESC goes out on that hook, and nothing orders the two: the hook is a POST and the frame is
 * terminal output. For a test that needs the frame to be STALE -- from before the ESC -- this is
 * what makes it so, where otherwise it may land after and be the #571 case instead. The frame is
 * waited for, not a time. Resolves to whether it came.
 */
function hookAfterSubmitFrame(session: ClaudePtyHookAdapter, pty: PtyProcess): Promise<boolean> {
  const { cols, rows } = pty.size
  const landed = pty.waitForOutput((all) => readComposer(all, cols, rows).state === 'empty', 10_000)
  const adapter = session.receiver.listeners('delivery')
  session.receiver.removeAllListeners('delivery')
  session.receiver.on('delivery', (d) => {
    const deliver = () => adapter.forEach((listener) => listener(d))
    if (d.event === 'UserPromptSubmit') void landed.then(deliver)
    else deliver()
  })
  return landed
}

/**
 * A corrupted, cancelled send at a child that RESTORES the prompt, with one more knob: how the
 * child lets the retry see its composer. What comes back is the send's outcome, what the child's
 * composer submitted, in order, and when each step happened.
 *
 * `staleFrame`: the frame the submit drew is on the adapter's screen before the ESC is sent. See
 * `hookAfterSubmitFrame`.
 */
async function restoredComposerSend(
  extra: Record<string, string>,
  {
    message = ['the first line of an instruction', '', 'and a last line, mangled exactly once'].join('\n'),
    staleFrame = false,
  } = {},
): Promise<RestoredSend> {
  const times = join(RUN, `child-times-${++restoredSends}`)
  const knobs = {
    ORCH_FAKE_TIMES: times,
    ORCH_FAKE_LOSE: 'tail:9',
    ORCH_FAKE_LOSE_TURNS: '1',
    ORCH_FAKE_WRITE_TRANSCRIPT: '1',
    ORCH_FAKE_INTERRUPT_TRANSCRIPT: '1',
    ORCH_FAKE_RESTORE_ON_ESC: '1',
    ...extra,
  }
  writeFileSync(TRANSCRIPT, '')
  Object.assign(process.env, knobs)
  let session: ClaudePtyHookAdapter | undefined
  let pty: PtyProcess | undefined
  const spawn = PtyProcess.spawn
  PtyProcess.spawn = async (opts) => (pty = await spawn.call(PtyProcess, opts))
  try {
    session = await ClaudePtyHookAdapter.start({
      cwd: RUN,
      role: 'implementer' as const,
      readyTimeoutMs: 20_000,
      promptRecoveryMs: 6_000,
    })
    assert.ok(pty, 'the adapter started a terminal')
    const landed = staleFrame ? hookAfterSubmitFrame(session, pty) : undefined
    const sentAt = Date.now()
    const outcome = await session.send(message, { kind: 'orchestrator' }).then(
      (key) => ({ key: String(key), error: undefined }),
      (e: Error) => ({ key: undefined, error: e.message }),
    )
    // Taken here: the wait below is the fixture's, and is no part of how long the send took.
    const settledAt = Date.now()
    // Long enough for a re-send that was typed to have reached the child's transcript, so an
    // absent third record is the retry not typing rather than the read being early.
    await new Promise((r) => setTimeout(r, 1_000))
    const readAt = Date.now()
    const records = readFileSync(TRANSCRIPT, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map(textOf)
    const sent = {
      message,
      ...outcome,
      records,
      actions: [...session.inputLog],
      sentAt,
      settledAt,
      readAt,
      childTimes: (existsSync(times) ? readFileSync(times, 'utf8') : '')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as { what: string; at: number }),
    }
    if (landed) assert.ok(await landed, explained(sent, "the submit's frame reached the adapter before the ESC"))
    return sent
  } finally {
    PtyProcess.spawn = spawn
    for (const name of Object.keys(knobs)) delete process.env[name]
    await session?.close()
  }
}

test('#649 a records mismatch shows why the send was refused, and when each step happened', async () => {
  // The #560 late-redraw test failed once in CI with only the two lists to show for it. `send()`
  // had said what was missing, and nothing printed it. Real sends are compared here against
  // records they did not produce, so the message is the one a real failure would carry.
  const messageOf = (sent: RestoredSend): string => {
    try {
      assertRecords(sent, ['not what the child recorded'], 'the reason given')
    } catch (e) {
      assert.ok(e instanceof assert.AssertionError)
      assert.deepEqual(e.actual, sent.records, 'the lists are still there to compare')
      return e.message
    }
    return assert.fail('the records should not have matched')
  }

  // Refused, having seen only an empty frame: the restore is never drawn and no Ctrl+C is sent, and a
  // step that was not seen has to be said rather than left out.
  const refused = await restoredComposerSend({ ORCH_FAKE_LATE_SUBMIT_FRAME: join(RUN, 'late-submit-frame-649') })
  const why = messageOf(refused)
  assert.ok(refused.error)
  assert.match(why, /^the reason given\n/)
  assert.ok(why.includes(refused.error), `the refusal itself is in the message: ${why}`)
  assert.match(why, /child drew the submit's frame: \+\d+ ms/)
  assert.match(why, /child handled the ESC: \+\d+ ms/)
  assert.match(why, /child drew after the ESC: not seen/)
  assert.match(why, /child handled the Ctrl\+C: not seen/)
  assert.match(why, /send\(\) settled: \+\d+ ms/)

  // Recovered: every step happens, in this order, and the redraw is as late as it was asked to be.
  const resolved = await restoredComposerSend({ ORCH_FAKE_DRAW_DELAY_MS: '1000' })
  const all = messageOf(resolved)
  const at = (what: string): number => {
    const line = all.split('\n').find((l) => l.trim().startsWith(`${what}: +`))
    assert.ok(line, `${what} has a time in: ${all}`)
    return Number(/\+(\d+) ms/.exec(line)?.[1])
  }
  const submit = at("child drew the submit's frame")
  const esc = at('child handled the ESC')
  const restore = at('child drew after the ESC')
  const ctrlC = at('child handled the Ctrl+C')
  const settled = at('send() settled')
  assert.ok(at('records read') - settled >= 990, `the fixture's wait is not counted as the send's: ${all}`)
  assert.ok(submit <= esc && restore <= ctrlC && ctrlC <= settled, `in the order they happened: ${all}`)
  // Less a little: the child's timer and its clock do not round the same way.
  assert.ok(restore - esc >= 990, `the redraw is timed when it was drawn, not when the ESC came: ${all}`)
})

test('#560 a composer the clear did not empty is NOT typed into, and says so', async () => {
  // The guard that makes the fix safe rather than lucky. The child restores the prompt and its
  // Ctrl+C does nothing -- a CLI that rebound the key looks like this from outside. Typing now
  // is the #560 defect again, so the retry must look AFTER its keystroke and refuse.
  const sent = await restoredComposerSend({ ORCH_FAKE_CTRL_C_INERT: '1' })
  const { error } = sent
  assertRecords(sent, [sent.message, '[Request interrupted by user]'], 'nothing was typed after the cancellation')
  assert.ok(error, 'a send whose retry was held must not resolve')
  assert.match(error, /composer still held \d+ B/)
  // The diagnosis is the composer's, not the transport's: that was the wrong one #560 produced.
  assert.doesNotMatch(error, /transport to this seat is not delivering/)
  assert.doesNotMatch(error, /corrupted it a second time/)
})

test('#560 a composer that cannot be READ is not typed into either', async () => {
  // The other half: a screen with no composer on it is not an empty composer. A reader that
  // defaulted to "empty" when it found nothing would type here and double the prompt.
  const sent = await restoredComposerSend({ ORCH_FAKE_NO_SCREEN: '1' })
  const { error } = sent
  assertRecords(sent, [sent.message, '[Request interrupted by user]'], 'nothing was typed after the cancellation')
  assert.ok(error, 'a send whose retry was held must not resolve')
  // No frame at all, so nothing drawn after the ESC either; the refusal names both.
  assert.match(error, /had not redrawn its composer/)
  assert.match(error, /no composer box .* is on the screen/)
  assert.doesNotMatch(error, /transport to this seat is not delivering/)
})

test('#560 a frame from BEFORE the ESC does not authorise the re-send: a late redraw is waited for', async () => {
  // The child has restored the prompt -- its composer holds the message -- but has not redrawn
  // yet, so the screen still shows the composer the submit emptied. That stale frame proves an
  // empty composer as well as a fresh one would; only WHEN it was drawn tells them apart. Read it,
  // and the re-send lands after the restored text: the message twice in one prompt.
  //
  // 2.5 s puts the redraw after the cancellation's own wait, where a reader of the current
  // screen would already have typed, and inside the bound the retry gives a fresh frame.
  const sent = await restoredComposerSend({ ORCH_FAKE_DRAW_DELAY_MS: '2500' }, { staleFrame: true })
  const { error } = sent
  assertRecords(sent, [sent.message, '[Request interrupted by user]', sent.message], 'one copy, after the late frame')
  assert.equal(error, undefined, `the retry should have resolved: ${error ?? ''}`)
})

test('#560 and a child that never redraws after the ESC is refused, not trusted', async () => {
  // The one frame there is has to be from before the ESC, or this is the #571 case below and the
  // refusal is rightly the other one. Drawn late here on purpose, after the hook, so that order
  // is always the fixture's doing and never the machine's.
  const sent = await restoredComposerSend(
    { ORCH_FAKE_DRAW_DELAY_MS: '60000', ORCH_FAKE_SUBMIT_DRAW_DELAY_MS: '200' },
    { staleFrame: true },
  )
  const { error } = sent
  const entered = sent.actions.find((a) => a.kind === 'submit')!.at
  const drawn = sent.childTimes.find((c) => c.what === 'submit frame')?.at ?? 0
  assert.ok(drawn - entered >= 150, explained(sent, 'the frame was drawn late, or nothing here tests the order'))
  assertRecords(sent, [sent.message, '[Request interrupted by user]'], 'nothing was typed after the cancellation')
  assert.ok(error, 'a send whose retry was held must not resolve')
  assert.match(error, /had not redrawn its composer 4000 ms after the child confirmed the turn ended/)
  assert.doesNotMatch(error, /transport to this seat is not delivering/)
})

test('#571 a pre-ESC frame that LANDS after the ESC was written does not authorise the re-send', async () => {
  // The test above failed on a loaded runner because "after the ESC" was measured where conclave
  // WROTE it. The composer the submit emptied was still on its way: it landed past that mark,
  // settled, and read empty, while the child's composer held the restored prompt. Here that
  // order is forced: the child holds the submit's own frame and lets it go when the ESC arrives,
  // before handling it, and draws nothing after. No frame ever shows what the ESC left behind.
  const released = join(RUN, 'late-submit-frame')
  rmSync(released, { force: true })
  const sent = await restoredComposerSend({ ORCH_FAKE_LATE_SUBMIT_FRAME: released })
  const { error } = sent
  // The fixture first: a frame that was never released, or was not an empty composer, would
  // leave a refusal below that says nothing about #571.
  assert.equal(lateFrame(sent, released).state, 'empty', explained(sent, 'the late frame reads as empty'))
  assertRecords(sent, [sent.message, '[Request interrupted by user]'], 'nothing was typed after the cancellation')
  assert.ok(error, 'a send whose retry was held must not resolve')
  assert.match(error, /cancelled prompt was not seen back in the composer 4000 ms after the child confirmed the turn ended/)
  assert.match(error, /the last reading was an empty composer/)
  assert.doesNotMatch(error, /transport to this seat is not delivering/)
})

test('#649 a late submit frame does not end the wait for a restore that is still coming', async () => {
  // The #560 late-redraw test and the #571 one above, at once: the submit's empty frame lands after
  // the ESC was written, AND the child draws the restored prompt 2.5 s later, inside the bound the
  // retry gives a fresh frame. The empty frame still authorises nothing. But it is not the last
  // word either: what the retry needs to see is on its way, and is there to be waited for.
  const released = join(RUN, 'late-submit-frame-then-restore')
  rmSync(released, { force: true })
  const sent = await restoredComposerSend({ ORCH_FAKE_LATE_SUBMIT_FRAME: released, ORCH_FAKE_DRAW_DELAY_MS: '2500' })
  // The fixture first, as above: without an empty frame landing after the ESC this is only #560.
  assert.equal(lateFrame(sent, released).state, 'empty', explained(sent, 'the late frame reads as empty'))
  assertRecords(sent, [sent.message, '[Request interrupted by user]', sent.message], 'one copy, after the restore was seen and cleared')
  assert.equal(sent.error, undefined, `the retry should have resolved: ${sent.error ?? ''}`)
  assert.equal(sent.actions.filter((a) => a.kind === 'raw').length, 1, 'one Ctrl+C, and never a second')
})

test('#649 nor does a late submit frame that cannot be READ, being cut short', async () => {
  // The same late frame with its last bytes missing: a whole box, fresh and quiet, and
  // the cursor not shown yet, so it reads neither empty nor text. As with the empty one, that is a
  // reason to type nothing and no reason to stop looking: the restore is drawn 2.5 s later.
  const released = join(RUN, 'torn-submit-frame-then-restore')
  rmSync(released, { force: true })
  const sent = await restoredComposerSend({
    ORCH_FAKE_LATE_SUBMIT_FRAME: released,
    ORCH_FAKE_TEAR_SUBMIT_FRAME: '1',
    ORCH_FAKE_DRAW_DELAY_MS: '2500',
  })
  // The fixture first. A frame with no box on it was always waited past; this one has to have one.
  const torn = lateFrame(sent, released)
  assert.equal(torn.state, 'unknown', explained(sent, 'the torn frame cannot be read'))
  assert.ok(torn.drawnAt >= 0, explained(sent, 'and it has a composer box'))
  assertRecords(sent, [sent.message, '[Request interrupted by user]', sent.message], 'one copy, after the restore was seen and cleared')
  assert.equal(sent.error, undefined, `the retry should have resolved: ${sent.error ?? ''}`)
  assert.equal(sent.actions.filter((a) => a.kind === 'raw').length, 1, 'one Ctrl+C, and never a second')
})

test('#571 after the Ctrl+C, an empty frame drawn BEFORE it does not authorise the re-send', async () => {
  // The restored text was seen and one Ctrl+C sent, and the screen now reads empty. But the box
  // it reads was drawn before the Ctrl+C -- past the ESC's mark, short of the Ctrl+C's -- and the
  // composer still holds the prompt. Only a frame past the Ctrl+C's own mark says it cleared.
  const sent = await restoredComposerSend({
    ORCH_FAKE_STALE_BOX: '1',
    ORCH_FAKE_CTRL_C_INERT: '1',
  })
  const { error, actions } = sent
  assertRecords(sent, [sent.message, '[Request interrupted by user]'], 'nothing was typed after the cancellation')
  assert.ok(error, 'a send whose retry was held must not resolve')
  assert.match(error, /had not redrawn its composer \d+ ms after one Ctrl\+C/)
  assert.equal(actions.filter((a) => a.kind === 'raw').length, 1, 'one Ctrl+C, and never a second')
})

test('#560 a quiet spell EARLIER does not settle a screen still changing at the deadline', async (t) => {
  // The stale frame from before the ESC sits quiet first -- long enough to count as settled --
  // and is rightly not read, being stale. Then the child starts redrawing and never stops, every
  // frame fresh and every frame showing an empty composer, while the composer holds the restored
  // prompt. The last of those frames is fresh and reads empty; what it is not is settled. Taking
  // it on the strength of the quiet spell before it types after the restored text.
  //
  // The child redraws every 50 ms, and a loaded runner can stall it past the 250 ms that counts as
  // settled. The screen then IS settled, and the refusal is rightly the other one. The child logs
  // such a gap, and only a run that has one is tried again. Nothing may be typed on any of them.
  const gaps = join(RUN, 'flicker-gaps')
  let error: string | undefined
  for (let attempt = 1; attempt <= 3; attempt++) {
    rmSync(gaps, { force: true })
    const sent = await restoredComposerSend({
      ORCH_FAKE_DRAW_DELAY_MS: '60000',
      ORCH_FAKE_FLICKER_MS: '2500',
      ORCH_FAKE_FLICKER_GAPS: gaps,
    })
    error = sent.error
    assertRecords(sent, [sent.message, '[Request interrupted by user]'], 'nothing was typed after the cancellation')
    assert.ok(error, 'a send whose retry was held must not resolve')
    if (!existsSync(gaps)) break
    t.diagnostic(`attempt ${attempt}: the child stalled for ${readFileSync(gaps, 'utf8').trim().split('\n').join(', ')} ms`)
  }
  assert.ok(error)
  assert.match(error, /screen was still changing when \d+ ms ran out/)
  assert.doesNotMatch(error, /transport to this seat is not delivering/)
})

test('#560 after the Ctrl+C, a fresh, settled frame that cannot PROVE the composer empty is refused', async () => {
  // The restored prompt reads as text and is cleared; the child redraws at once and the screen
  // goes quiet -- fresh and settled both -- but leaves the cursor below the box, so the now-blank
  // composer row cannot be told from a row of spaces. Clearing is not proof of clear: refused.
  const sent = await restoredComposerSend({ ORCH_FAKE_CURSOR_ASTRAY: '1' })
  const { error } = sent
  assertRecords(sent, [sent.message, '[Request interrupted by user]'], 'nothing was typed after the cancellation')
  assert.ok(error, 'a send whose retry was held must not resolve')
  assert.match(error, /after one Ctrl\+C the composer could not be read from the screen: .*cursor/)
})

test('#560 before any clear, a fresh, settled frame the composer cannot be READ from is refused', async () => {
  // The restore is drawn faint. Dim is how the placeholder is drawn, not a licence to ignore
  // what else is dim, so every look at the composer says neither empty nor text. Treat that
  // as empty and the re-send lands after the restored prompt; treat it as text and a Ctrl+C goes
  // at a composer nobody has seen. Neither: nothing is typed, not even the Ctrl+C.
  //
  // ONE line, because a taller box is text whatever it is drawn in -- its height says it holds a
  // newline -- and that case is cleared and retried, correctly, on the evidence of the height.
  const sent = await restoredComposerSend(
    { ORCH_FAKE_DRAW_FAINT: '1' },
    { message: 'a one-line instruction, mangled exactly once' },
  )
  const { error, actions } = sent
  assertRecords(sent, [sent.message, '[Request interrupted by user]'], 'nothing was typed after the cancellation')
  assert.ok(error, 'a send whose retry was held must not resolve')
  assert.match(error, /cancelled prompt was not seen back in the composer 4000 ms after the child confirmed the turn ended/)
  assert.match(error, /at the last reading the composer could not be read from the screen: the composer shows faint text/)
  assert.equal(actions.filter((a) => a.kind === 'raw').length, 0, 'and no key was sent to clear it')
})

test('#235 no comment in the tree says the child records a cancellation NOWHERE', () => {
  // The third time this exact claim has gone stale, which is why it is now a test rather than a
  // correction. #225 fixed the code and one comment; an audit found twelve more sites still
  // asserting it, and a sweep found three the audit missed. All of them were true when written.
  //
  // The distinction that has to survive: no HOOK reports an interruption -- pinned by the test
  // above, against the installed binary -- but the child DOES record it in its transcript. A
  // comment that collapses those two is wrong in the direction that made every corrupted prompt
  // on a Claude seat terminal for the run.
  //
  // Matched on the ABSOLUTE phrasings only. "No hook reports a cancellation" is true and must
  // stay sayable; "records a cancellation nowhere" is the claim that keeps rotting.
  const banned = [
    /records? an interruption nowhere/,
    /records? a cancellation nowhere/,
    /nothing in the child records (?:it|a cancellation)/,
    /writes nothing equivalent anywhere/,
    /not a hook, not the transcript/,
  ]
  const files = execFileSync('git', ['ls-files', 'src'], { encoding: 'utf8' })
    .split('\n')
    .filter((f) => f.endsWith('.ts'))

  const offenders: string[] = []
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    text.split('\n').forEach((line, i) => {
      // This file quotes the claim in order to correct it, which is the one legitimate use.
      if (file.endsWith('claudeInterrupted.test.ts')) return
      if (banned.some((re) => re.test(line))) offenders.push(`${file}:${i + 1}: ${line.trim()}`)
    })
  }

  assert.deepEqual(
    offenders,
    [],
    'these say the child records a cancellation nowhere; it records one in its transcript (#225, #235). ' +
      'Say "no hook reports it" instead, which is true and is what the code relies on.',
  )
})

// --- The record as Claude Code writes it (#599) --------------------------------------------

const saying = (content: unknown) => ({ message: { role: 'user', content } })
const FOR_TOOL_USE = '[Request interrupted by user for tool use]'

for (const [what, over] of Object.entries({
  'an ESC': {},
  'a refused permission': saying([{ type: 'text', text: FOR_TOOL_USE }]),
  // As 2.1.250, 2.1.259 and 2.1.281 wrote it.
  'an older version, with no rowSource': { rowSource: undefined },
})) {
  test(`#599 the record Claude Code writes closes the turn it names: ${what}`, () => {
    // Through JSON, as it is read: an absent field is absent and not undefined.
    const record = JSON.parse(JSON.stringify(interrupted('p1', over)))
    const { turns } = parseClaude([prompt('p1', 'do the thing'), assistant('working'), record])
    assert.deepEqual(turns.map((t) => [t.prompt, t.state]), [['do the thing', 'cancelled']])
  })
}

for (const [what, over] of Object.entries({
  'its text is a list holding the marker': saying([{ type: 'text', text: [FOR_TOOL_USE] }]),
  'its suffix is not one Claude Code writes': saying([{ type: 'text', text: '[Request interrupted by user for lunch]' }]),
  'the marker is not the whole text': saying([{ type: 'text', text: `${FOR_TOOL_USE} ` }]),
  'the marker is not the only block': saying([{ type: 'text', text: FOR_TOOL_USE }, { type: 'text', text: 'and more' }]),
  'its one block is not text': saying([{ type: 'tool_result', text: FOR_TOOL_USE }]),
  'its rowSource is not the harness': { rowSource: 'user' },
  'its rowSource is null': { rowSource: null },
  'it names no prompt': { promptId: undefined },
  'it has no message': { message: undefined },
})) {
  test(`#599 a record is not an interruption when ${what}`, () => {
    const { turns } = parseClaude([prompt('p1', 'do the thing'), assistant('working'), interrupted('p1', over)])
    assert.deepEqual(turns.map((t) => t.state), ['in_progress'])
  })
}

test('#599 a prompt that is exactly the phrase is a prompt', () => {
  const { turns } = parseClaude([
    prompt('p1', 'do the thing'),
    { ...assistant('done'), message: { content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' } },
    prompt('p2', '[Request interrupted by user]'),
    assistant('stopped'),
  ])
  assert.deepEqual(turns.map((t) => [t.state, t.report]), [['completed', 'done'], ['in_progress', 'stopped']])
})

test('#599 an interruption of another turn, or of a subagent, leaves the running turn running', () => {
  for (const record of [interrupted('p0'), interrupted('p1', { isSidechain: true })]) {
    const { turns } = parseClaude([prompt('p1', 'do the thing'), assistant('working'), record])
    assert.deepEqual(turns.map((t) => t.state), ['in_progress'])
  }
  const { turns } = parseClaude([
    prompt('p1', 'do the thing'),
    prompt('p2', 'and this'),
    interrupted('p1'),
    assistant('still going'),
  ])
  assert.deepEqual(turns.map((t) => [t.state, t.report]), [['cancelled', undefined], ['in_progress', 'still going']])
})

test('#599 of two prompts under one id, the interruption closes the later', () => {
  const { turns } = parseClaude([prompt('p1', 'do the thing'), prompt('p1', 'queued'), interrupted('p1')])
  assert.deepEqual(turns.map((t) => t.state), ['in_progress', 'cancelled'])
})

/** `corruptedSend` at a child that writes `record` on the ESC, over a transcript holding `history`. */
async function corruptedSendRecording(record: unknown, { history = '', keepsTranscript = true } = {}) {
  const knobs: Record<string, string> = {
    ORCH_FAKE_LOSE: 'tail:9',
    ORCH_FAKE_LOSE_TURNS: '1',
    ORCH_FAKE_RESTORE_ON_ESC: '1',
    ORCH_FAKE_INTERRUPT_TRANSCRIPT: '1',
    ORCH_FAKE_INTERRUPT_RECORD: JSON.stringify(record),
    ...(keepsTranscript ? { ORCH_FAKE_WRITE_TRANSCRIPT: '1' } : {}),
  }
  writeFileSync(TRANSCRIPT, history)
  Object.assign(process.env, knobs)
  let session: ClaudePtyHookAdapter | undefined
  try {
    session = await ClaudePtyHookAdapter.start({
      cwd: RUN,
      role: 'implementer' as const,
      readyTimeoutMs: 20_000,
      promptRecoveryMs: 4_000,
    })
    return await session
      .send('a message the transport will mangle exactly once', { kind: 'orchestrator' })
      .then(() => undefined, (e: Error) => e)
  } finally {
    for (const name of Object.keys(knobs)) delete process.env[name]
    await session?.close()
  }
}

test('#599 a corrupted prompt is retried on the record Claude Code really writes', async () => {
  const error = await corruptedSendRecording(interrupted('TURN'))
  assert.equal(error, undefined, `the retry should have been taken: ${error?.message ?? ''}`)
})

for (const [what, record] of Object.entries({
  'an interruption of an earlier turn': interrupted('earlier'),
  "a subagent's interruption": interrupted('TURN', { isSidechain: true }),
  'a prompt that is the phrase': prompt('TURN', '[Request interrupted by user]'),
  'a tool result that quotes it': interrupted('TURN', {
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: '[Request interrupted by user]' }] },
  }),
})) {
  test(`#599 ${what} does not release the #174 retry`, async () => {
    // The earlier turn is there to be cancelled, or naming it would prove nothing.
    const history = JSON.stringify(prompt('earlier', 'an earlier message')) + '\n'
    const error = await corruptedSendRecording(record, { history })
    assert.ok(error, 'the child has not said that this turn stopped')
    assert.match(error.message, /never confirmed that turn/)
  })
}

test('#599 a transcript that has not reached the corrupted turn does not release the retry', async () => {
  // Nothing in it is running, because the turn in question is not in it at all.
  const history = [
    prompt('earlier', 'an earlier message'),
    { type: 'assistant', message: { content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' } },
  ].map((r) => JSON.stringify(r) + '\n').join('')
  const error = await corruptedSendRecording({}, { history, keepsTranscript: false })
  assert.ok(error, 'silence about this turn is not the child saying it stopped')
  assert.match(error.message, /never confirmed that turn/)
})
