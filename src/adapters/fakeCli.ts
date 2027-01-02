import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { suiteTempDir } from '../testkit/tempDir.ts'

/**
 * A stand-in for `claude` / `codex` on PATH, for tests that need a REAL adapter over a fake
 * child.
 *
 * Not gated behind ORCH_LIVE: no agent binary is spawned and no quota is used. The adapters
 * themselves are entirely real -- pty, HookReceiver, hook decoding, transcript tailing -- and
 * only the child is a stand-in, because the conditions worth testing here (a hang, a swallowed
 * send, a rewritten transcript) are exactly the ones a well-behaved CLI will not produce, and
 * waiting out a real one costs quota to learn nothing.
 *
 * Lives outside a `.test.ts` file because more than one suite needs it and the alternative is
 * two copies of a shell script drifting apart. `src/rotation/fakeSession.ts` is the same idea
 * one layer up.
 */

/**
 * A composer that honours BRACKETED PASTE, for pasting into a stand-in that advertises it.
 *
 * Every one of these fakes writes `ESC[?2004h` (unless told to hold it back, #511), which is
 * the marker `PtyProcess` reads as "a real interactive raw-mode UI" -- and, since #174, the
 * marker `InputQueue.submit()` gates its paste framing on. A stand-in that advertises the
 * capability has to implement it, or it is not standing in for anything: text between
 * `ESC[200~` and `ESC[201~` is inserted into the composer LITERALLY, newlines inside it are
 * characters rather than Enter, and the Enter that arrives after the paste is the one submission.
 *
 * Typed text keeps the old behaviour, because that is also still real: without the framing a
 * newline IS Enter, which is the defect #174 is about.
 *
 * JavaScript source, spliced into the CJS stand-ins below. `onComposerSubmit(fn)` calls `fn`
 * once per submission with exactly what the composer held.
 */
export const COMPOSER_JS = `
function onComposerSubmit(handler) {
  let composer = ''
  // Where the next keystroke edits, as an index into the composer. Claude Code's editing keys
  // act on the line the cursor is on, which is what makes Ctrl+K and Ctrl+U line-local (#560).
  let cursor = 0
  let pending = ''
  let pasting = false
  // What the last submission held, until an ESC takes it back. See ORCH_FAKE_RESTORE_ON_ESC.
  let lastSubmitted = ''
  // Ctrl+C on an empty composer arms an exit, and a second inside the window takes it.
  let exitArmedUntil = 0
  let flush = null
  function insert(text) {
    composer = composer.slice(0, cursor) + text + composer.slice(cursor)
    cursor += text.length
  }
  function lineStart() {
    return composer.lastIndexOf('\\n', cursor - 1) + 1
  }
  function lineEnd() {
    const at = composer.indexOf('\\n', cursor)
    return at === -1 ? composer.length : at
  }
  // The composer as Claude Code 2.1.358 draws it: a rule, the glyph and the first line, the
  // continuation lines indented two columns, a rule, a footer. The empty composer shows a DIM
  // placeholder, which is not input -- the case the adapter has to read past (#560). The frame
  // is drawn with the cursor hidden, and the cursor is then shown at the edit point, just past
  // the glyph when the composer is empty, as the real CLI leaves it. Redrawn from a cleared
  // screen each time, which is not how the real CLI paints but leaves the same picture, and the
  // picture is what is read.
  //
  // Not drawn until the first keystroke arrives. A fresh real CLI draws its composer at once,
  // but the boot-failure suites pin the exact tail of what a dying child printed, and a box in
  // front of the error is noise there. Nothing reads the composer before it has been typed into.
  //
  // ORCH_FAKE_NO_SCREEN draws nothing at all: a child whose composer cannot be read.
  //
  // asEmpty draws the frame of an empty composer whatever the composer holds: the transient
  // frames of a screen in flux. See ORCH_FAKE_FLICKER_MS.
  //
  // ORCH_FAKE_LATE_SUBMIT_FRAME=<path>: the submit-time frame reaches the terminal LATE (#571).
  // The frame the first submission draws -- the empty composer it left -- is held as the exact
  // bytes, and written when the next bare ESC ARRIVES, before anything here handles it. So it is
  // a frame from before the ESC was handled that lands after the ESC was written, on every run
  // rather than on a loaded one. Nothing is drawn after it, so no frame ever shows the restore --
  // unless ORCH_FAKE_DRAW_DELAY_MS is set too. Then only that first frame is held, and the delayed
  // restore and everything after it are drawn: late output from a child that is otherwise well (#649).
  //
  // ORCH_FAKE_TEAR_SUBMIT_FRAME: that late frame also stops short of the sequence that shows the
  // cursor, which leaves a whole box that cannot be proven empty. The rest is never written: the
  // next frame repaints from a cleared screen, so it would change nothing.
  // The bytes are also written to <path> at the release, so a test can tell that it happened.
  //
  // ORCH_FAKE_TIMES=<path>: when this child did each step of a cancelled send, one JSON record
  // per line (#649). A frame is logged once it is written, so the held frame above is logged at
  // its release and a frame never drawn is not logged at all.
  function did(what) {
    if (!process.env.ORCH_FAKE_TIMES) return
    require('node:fs').appendFileSync(process.env.ORCH_FAKE_TIMES, JSON.stringify({ what: what, at: Date.now() }) + '\\n')
  }
  let heldFrame = null
  let frameReleased = false
  function releaseHeldFrame(data) {
    if (heldFrame === null || frameReleased || !/\\x1b(?!\\[)/.test(data)) return
    frameReleased = true
    if (process.env.ORCH_FAKE_TEAR_SUBMIT_FRAME) heldFrame = heldFrame.slice(0, -'\\x1b[?25h'.length)
    process.stdout.write(heldFrame)
    did('submit frame')
    require('node:fs').writeFileSync(process.env.ORCH_FAKE_LATE_SUBMIT_FRAME, heldFrame)
  }
  //
  // ORCH_FAKE_STALE_BOX: a composer holding text is drawn BELOW an empty box, and the next draw
  // only erases the lower one and moves the cursor up, leaving the older empty box as the
  // composer on screen. With ORCH_FAKE_CTRL_C_INERT the screen then reads empty after the Ctrl+C
  // on a frame drawn before it, while the composer still holds the restored prompt (#571).
  let boxBelow = false
  function draw(asEmpty, what) {
    if (process.env.ORCH_FAKE_NO_SCREEN) return
    if (process.env.ORCH_FAKE_STALE_BOX && composer !== '') {
      process.stdout.write(
        boxBelow
          ? '\\x1b[5;1H\\x1b[J\\x1b[2;3H'
          : frame(true) + '\\x1b[6;1H' + frame(false).replace('\\x1b[2J\\x1b[H', '')
      )
      boxBelow = true
      if (what) did(what)
      return
    }
    if (process.env.ORCH_FAKE_LATE_SUBMIT_FRAME) {
      const first = heldFrame === null
      if (first) heldFrame = frame(asEmpty)
      if (first || !process.env.ORCH_FAKE_DRAW_DELAY_MS) return
    }
    process.stdout.write(frame(asEmpty))
    if (what) did(what)
  }
  function frame(asEmpty) {
    const shown = asEmpty ? '' : composer
    const rule = '\\u2500'.repeat(60)
    const body = shown === ''
      ? '\\x1b[2mTry "a placeholder"\\x1b[22m'
      // ORCH_FAKE_DRAW_FAINT: the composer's text drawn dim, which only the placeholder may be.
      // A frame that is whole and quiet and still cannot say what the composer holds (#560).
      : (process.env.ORCH_FAKE_DRAW_FAINT ? '\\x1b[2m' : '') + shown.split('\\n').join('\\r\\n  ') +
        (process.env.ORCH_FAKE_DRAW_FAINT ? '\\x1b[22m' : '')
    const upTo = shown.slice(0, asEmpty ? 0 : cursor).split('\\n')
    const row = 2 + upTo.length - 1
    const col = 3 + upTo[upTo.length - 1].length
    const footer = Date.now() < exitArmedUntil ? '  ctrl+c again to exit' : '  a footer'
    return (
      '\\x1b[?25l\\x1b[2J\\x1b[H' + rule + '\\r\\n\\u276f ' + body + '\\r\\n' + rule + '\\r\\n' + footer +
      // ORCH_FAKE_CURSOR_ASTRAY: the frame is whole, but the cursor is left below it rather
      // than at the edit point -- a screen whose composer cannot be PROVEN empty (#560).
      (process.env.ORCH_FAKE_CURSOR_ASTRAY ? '\\x1b[20;1H' : '\\x1b[' + row + ';' + col + 'H') + '\\x1b[?25h'
    )
  }
  // A terminator can straddle two reads, so never commit the last few bytes of a partial one.
  // What is held is let go shortly after if nothing follows -- the escape timeout every
  // terminal application has -- so a lone ESC is an ESC when it ARRIVES, not when the next
  // keystroke does. A cancellation the child only noticed once the re-send was typed would put
  // the restore after the retry's look at the composer, which is the one ordering #560 is not.
  function holdBack() {
    const keep = Math.max(0, pending.length - 5)
    insert(pending.slice(0, keep))
    pending = pending.slice(keep)
    clearTimeout(flush)
    if (pending !== '' && !pasting) flush = setTimeout(function () { consume(true) }, 30)
  }
  function consume(final) {
    for (;;) {
      if (pasting) {
        const close = pending.indexOf('\\x1b[201~')
        if (close === -1) return holdBack()
        insert(pending.slice(0, close))
        pending = pending.slice(close + 6)
        pasting = false
        continue
      }
      // Whichever comes FIRST decides, and the ordering is load-bearing: a bare ESC sitting in
      // front of a paste opener is two separate events, and taking the opener first would
      // commit the ESC into the composer as text.
      const open = pending.indexOf('\\x1b[200~')
      const esc = pending.indexOf('\\x1b')
      const m = /[\\r\\n\\x01\\x03\\x0b\\x15]/.exec(pending)
      const key = m ? m.index : -1
      const at = Math.min.apply(null, [open, esc, key].filter(function (i) { return i !== -1 }))
      if (at === Infinity) {
        if (!final) return holdBack()
        insert(pending)
        pending = ''
        return
      }
      if (esc === at && esc !== open) {
        // A paste opener begins with ESC too, so an ESC near the end might still become one.
        if (esc > pending.length - 6 && !final) return holdBack()
        insert(pending.slice(0, esc))
        // A bare ESC empties the composer here. The real CLI does NOT -- Esc at an idle
        // composer leaves the text where it is and offers "esc again to clear", and Esc on a
        // running turn puts that turn's prompt back (both measured on 2.1.358, #560) -- but
        // every suite that predates #560 was written against this fixture's emptying, so it is
        // kept unless a test asks for the measured behaviour below. Buffering the ESC as a character would
        // make the NEXT prompt start with a stray control byte, which the #174 comparison then
        // reports as corruption the transport never caused.
        //
        // ORCH_FAKE_DEAF drops the byte and changes nothing: a child that is deaf to the
        // cancellation. It does not clear, it does not stop, and it says nothing -- so from
        // outside, an interrupted turn and a turn still running the fragment are the same
        // picture. That is the case the #174 retry must refuse rather than type into.
        pending = pending.slice(esc + 1)
        if (!process.env.ORCH_FAKE_DEAF) {
          composer = ''
          cursor = 0
        }
        // ORCH_FAKE_RESTORE_ON_ESC: the ESC that cancels a turn puts that turn's prompt BACK in
        // the composer (#560), with the cursor at its end, so whatever is typed next lands after
        // it. Restores what the composer SUBMITTED. ORCH_FAKE_LOSE mangles only what the child
        // reports taking, so the two knobs together leave the whole message in the composer.
        // One restore per submission: a second ESC finds no turn to cancel, and clears.
        if (process.env.ORCH_FAKE_RESTORE_ON_ESC && !process.env.ORCH_FAKE_DEAF) {
          composer = lastSubmitted
          cursor = composer.length
          lastSubmitted = ''
        }
        did('esc')
        // ORCH_FAKE_INTERRUPT_TRANSCRIPT: record the interruption the way Claude Code does --
        // in the TRANSCRIPT, as a user message, and with no hook of any kind (#225). That
        // combination is the whole point: a child that is silent on every hook conclave listens
        // for, and yet has written down that it stopped.
        //
        // ORCH_FAKE_DRAW_DELAY_MS: the composer has changed -- the restore above has happened --
        // but the screen still shows the frame from before the ESC until that long after it.
        // The stale picture #560's retry must not read as the composer's state.
        const drawDelay = Number(process.env.ORCH_FAKE_DRAW_DELAY_MS || 0)
        if (drawDelay > 0) setTimeout(draw, drawDelay, false, 'frame after esc')
        else draw(false, 'frame after esc')
        // ORCH_FAKE_FLICKER_MS: that long after the ESC, a screen that starts redrawing every
        // 50 ms and never stops, each frame showing an EMPTY composer while the composer holds
        // the restored prompt. Before it starts the screen is quiet, so a reader that remembered
        // that earlier quiet spell would take the last flickering frame as settled (#560).
        const flicker = Number(process.env.ORCH_FAKE_FLICKER_MS || 0)
        if (flicker > 0) {
          // ORCH_FAKE_FLICKER_GAPS=<path>: every spell of 150 ms or more with no frame, one per
          // line. A machine that stalls this process leaves a screen that really is settled, and a
          // test needs to tell that run from one where the reader took a moving screen for a still one.
          let last = Date.now() + flicker
          setTimeout(function () {
            setInterval(function () {
              const gap = Date.now() - last
              if (gap >= 150 && process.env.ORCH_FAKE_FLICKER_GAPS) {
                require('node:fs').appendFileSync(process.env.ORCH_FAKE_FLICKER_GAPS, gap + '\\n')
              }
              draw(true)
              last = Date.now()
            }, 50)
          }, flicker)
        }
        continue
      }
      if (open === at) {
        insert(pending.slice(0, open))
        pending = pending.slice(open + 6)
        pasting = true
        continue
      }
      insert(pending.slice(0, key))
      const k = pending.charAt(key)
      pending = pending.slice(key + 1)
      // The editing keys, as Claude Code 2.1.358 was measured treating an EXPANDED multiline
      // composer (#560). Line-local, every one of them but Ctrl+C -- so a fix that reaches for
      // the readline keys clears one line and leaves the rest for the re-send to land after.
      //
      // ORCH_FAKE_CTRL_C_INERT: a child whose Ctrl+C does not clear, which is what a CLI that
      // rebinds the key looks like from outside. The composer keeps its text, and the retry
      // must see that rather than assume its keystroke worked.
      if (k === '\\x01') {
        cursor = lineStart()
      } else if (k === '\\x0b') {
        composer = composer.slice(0, cursor) + composer.slice(lineEnd())
      } else if (k === '\\x15') {
        const from = lineStart()
        // Nothing before the cursor on this line: the key takes the newline instead, joining it
        // to the line above -- the second Ctrl+U in the recording.
        const cut = from === cursor && cursor > 0 ? cursor - 1 : from
        composer = composer.slice(0, cut) + composer.slice(cursor)
        cursor = cut
      } else if (k === '\\x03') {
        // Every Ctrl+C arms the exit, one that cleared text included; a second inside the
        // window ends the session. Both measured on 2.1.358.
        if (Date.now() < exitArmedUntil) process.exit(0)
        exitArmedUntil = Date.now() + 2000
        if (!process.env.ORCH_FAKE_CTRL_C_INERT) {
          composer = ''
          cursor = 0
        }
        did('ctrl+c')
      } else {
        const prompt = composer
        composer = ''
        cursor = 0
        lastSubmitted = prompt
        handler(prompt)
      }
      // ORCH_FAKE_SUBMIT_DRAW_DELAY_MS: a submit's frame is written that long after its hook is
      // posted, so an ESC sent on the hook gets there first. Drawn empty, as the submit left it,
      // whatever the ESC has put back in the composer since.
      const entered = k === '\\r' || k === '\\n'
      const submitDelay = Number(process.env.ORCH_FAKE_SUBMIT_DRAW_DELAY_MS || 0)
      if (entered && submitDelay > 0) setTimeout(draw, submitDelay, true, 'submit frame')
      else draw(false, entered ? 'submit frame' : undefined)
    }
  }
  process.stdin.on('data', function (d) {
    clearTimeout(flush)
    releaseHeldFrame(d.toString())
    pending += d.toString()
    consume(false)
  })
}
`

/**
 * What Codex's boot waits for (#601): its composer, with the cursor in it. The box as 0.180.0 draws
 * it, without its footer. JavaScript source, for a stand-in that has an `agent`; Claude's boot
 * waits for a hook instead, and its composer is drawn by `COMPOSER_JS` at the first keystroke.
 */
export const CODEX_BOOT_JS = `
function drawCodexComposer() {
  if (agent !== 'codex') return
  const rule = '\\u2500'.repeat(process.stdout.columns || 80)
  process.stdout.write(
    '\\x1b[?25l\\x1b[2J\\x1b[H' + rule + '\\r\\n\\u203a \\x1b[2mAsk Codex to do anything\\x1b[22m\\r\\n' + rule + '\\x1b[2;3H\\x1b[?25h'
  )
}
`

/**
 * Stands in for `claude` / `codex` on PATH. Extensionless and shebanged, so Node runs it
 * as CJS -- `require` works in it and `import` does not, which is why the few things it needs
 * from the standard library are required rather than imported. The header used to claim it used
 * neither, which had been false since it first read a file.
 *
 * ORCH_FAKE_STOP_MS makes it well-behaved instead: it sends Stop after that delay. That
 * is the control case, and it is what stops "always report timed_out" from passing.
 *
 * ORCH_FAKE_LOSE makes it a CORRUPTING child: it reports having taken a mangled version of
 * what it was typed, which is the #174 condition every downstream witness agrees with.
 * ORCH_FAKE_LOSE_TURNS bounds the corruption to the first N prompts, so a stand-in can be a
 * transport that glitched once rather than one that is broken for good. ORCH_FAKE_ESC_TURN
 * makes it a child that opens a turn when it is told to stop, which is the one condition under
 * which a corrupted prompt must NOT be re-sent. ORCH_FAKE_DEAF is the quieter version of the
 * same hazard: it ignores the ESC completely and reports nothing, so nothing the child produces
 * ever says the turn ended. ORCH_FAKE_RESTORE_ON_ESC makes it a child that hears the ESC, stops,
 * and hands the cancelled prompt back in the composer (#560); ORCH_FAKE_CTRL_C_INERT and
 * ORCH_FAKE_NO_SCREEN are two ways the retry may fail to see it cleared, and
 * ORCH_FAKE_DRAW_DELAY_MS leaves a stale frame on screen after the ESC, and
 * ORCH_FAKE_LATE_SUBMIT_FRAME delivers one after the ESC was written (#571), and
 * ORCH_FAKE_STALE_BOX uncovers one after the Ctrl+C, and
 * ORCH_FAKE_FLICKER_MS a screen that never settles; ORCH_FAKE_CURSOR_ASTRAY draws a whole frame
 * whose composer still cannot be proven empty, and ORCH_FAKE_DRAW_FAINT one it cannot be read from. ORCH_FAKE_RAW puts it in raw mode,
 * as both real CLIs are, which is what a test needs before it can send it more than MAX_CANON
 * bytes.
 */
export const FAKE_CLI = `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require('node:fs')
const url = process.env.ORCH_HOOK_URL

/**
 * ORCH_FAKE_WRITE_TRANSCRIPT: a child that keeps a transcript at all, as both real CLIs do.
 *
 * Separate from ORCH_FAKE_INTERRUPT_TRANSCRIPT below, and the split is the point: a child that
 * writes its prompts but records no interruption is a child whose transcript still shows a turn
 * IN PROGRESS, and that one must still be refused (#225). Without the split the refusing case
 * has an empty transcript, which is answered by a different branch and leaves the guard that
 * matters untested.
 */
function writeTranscript(record) {
  if (!process.env.ORCH_FAKE_WRITE_TRANSCRIPT || !process.env.ORCH_FAKE_TRANSCRIPT) return
  try {
    appendFileSync(process.env.ORCH_FAKE_TRANSCRIPT, JSON.stringify(record) + '\\n')
  } catch (e) {
    // A stand-in that cannot write its transcript is a broken fixture, not a test result.
  }
}
const agent = String(process.argv[1] || '').split('/').pop()
const stopAfter = Number(process.env.ORCH_FAKE_STOP_MS || 0)

// ORCH_FAKE_LOSE=front:N | tail:N | middle:N -- a child that accepted text which is not the
// text that was sent (#174). It reports what it TOOK, which is the whole point: every witness
// downstream then agrees on the wrong message, and only the sender can tell.
//
// ORCH_FAKE_LOSE_TURNS=N bounds that to the first N prompts, which is the difference between a
// transport that dropped bytes once and one that is broken. The adapters treat those two
// differently -- the first is retried, the second is refused -- so a stand-in that can only be
// permanently broken cannot exercise the recovery at all.
const lose = String(process.env.ORCH_FAKE_LOSE || '')
const loseTurns = Number(process.env.ORCH_FAKE_LOSE_TURNS || 0)
function asReceived(prompt, nth) {
  if (!lose) return prompt
  if (loseTurns > 0 && nth > loseTurns) return prompt
  const how = lose.split(':')[0]
  const n = Number(lose.split(':')[1] || 0)
  if (how === 'front') return prompt.slice(n)
  if (how === 'tail') return prompt.slice(0, Math.max(0, prompt.length - n))
  if (how === 'middle') {
    const at = Math.floor(prompt.length / 2)
    return prompt.slice(0, at) + prompt.slice(at + n)
  }
  return prompt
}

function post(event, extra) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-orch-agent': agent, 'x-orch-event': event },
    body: JSON.stringify(Object.assign({ hook_event_name: event, session_id: 'fake-session' }, extra)),
  }).catch(function () {})
}

// Bracketed paste: what PtyProcess reads as "a real interactive raw-mode UI", and what
// InputQueue.submit() frames its payloads with. COMPOSER_JS implements the other half.
//
// ORCH_FAKE_LATE_MARKER: a child that reports SessionStart but has NOT negotiated an interactive
// terminal (#511), and on Codex has drawn no composer either. Set to "never", it writes no marker
// at all and stays alive. Set to a number of milliseconds, it writes the marker that long after
// starting, so a test can put the negotiation after boot's deadline and ask whether the seat recovers. Any other value is treated as "never"
// rather than guessed at.
const lateMarker = process.env.ORCH_FAKE_LATE_MARKER
if (lateMarker === undefined || lateMarker === '') {
  process.stdout.write('\\x1b[?2004h')
  drawCodexComposer()
} else if (Number(lateMarker) > 0) {
  setTimeout(function () {
    process.stdout.write('\\x1b[?2004h')
    drawCodexComposer()
  }, Number(lateMarker))
}
${COMPOSER_JS}
${CODEX_BOOT_JS}
let turns = 0
// ORCH_FAKE_DEFER_SLASH: a slash command's prompt hook that lands LATE -- after the next real
// prompt has been typed (#207). Observed in the live run that first issued one: the command was
// submitted between turns, the instruction went out behind it, and the command's echo arrived
// while that send was in flight and was correlated against it.
//
// The command still gets its echo and still opens its turn; only the ORDER moves, because the
// order is the entire defect. Held rather than dropped, chained ahead of the next echo for the
// same reason ORCH_FAKE_HARNESS_BLOCK chains its own.
let deferredSlash = null
// ORCH_FAKE_DOUBLE_HOOKS: every prompt hook delivered TWICE, same id, same text (#302). Not a
// CLI re-sending -- two registrations of the same hook, one in the project's settings and one
// in the --settings file the adapter writes, and Claude Code runs both. Measured on every
// implementer turn of both #300 runs, 65-94 ms apart. Chained rather than parallel so the
// second always lands after the first, which is the order that matters: the first consumes
// whatever the adapter was holding for this prompt, and the second finds it gone.
function postPrompt(payload) {
  return post('UserPromptSubmit', payload).then(function () {
    if (process.env.ORCH_FAKE_DOUBLE_HOOKS) return post('UserPromptSubmit', payload)
  })
}
// ORCH_FAKE_SCRIPT: a JSON file saying, turn by turn, what this child writes to its transcript
// and WHEN relative to its own Stop (#447). Both real CLIs dispatch Stop before they flush the
// closing assistant record, and that order is the whole defect, so it is scripted rather than
// timed: the records in "after" are written only once the Stop delivery has been answered.
//
//   { "1": { before: [record], during: [{ ms, record }], permission: bool, stopAfter: ms,
//            closing: text, after: [{ ms, record }], exit: bool } }
//
// "before" is written ahead of the prompt hook, "during" at its own delay while the turn runs,
// and "permission" opens a permission request ahead of the Stop. "exit" makes the child leave as soon as the last of them is written.
function pause(ms) {
  return new Promise(function (r) { setTimeout(r, ms) })
}
async function playScript(step, id) {
  const path = process.env.ORCH_FAKE_TRANSCRIPT
  const write = function (record) { appendFileSync(path, JSON.stringify(record) + '\\n') }
  for (const w of step.during || []) {
    await pause(w.ms)
    write(w.record)
  }
  if (step.permission) {
    await post('PermissionRequest', { prompt_id: id, turn_id: id, tool_name: 'Bash', tool_input: { command: 'ls' } })
  }
  await pause(step.stopAfter || 0)
  const stop = { prompt_id: id, turn_id: id }
  if (step.closing !== undefined) stop.last_assistant_message = step.closing
  await post('Stop', stop)
  for (const w of step.after || []) {
    await pause(w.ms)
    write(w.record)
  }
  if (step.exit) process.exit(0)
}
onComposerSubmit(function (prompt) {
  if (!prompt.trim()) return
  if (process.env.ORCH_FAKE_SCRIPT) {
    turns += 1
    const id = 'fake-turn-' + turns
    const step = JSON.parse(readFileSync(process.env.ORCH_FAKE_SCRIPT, 'utf8'))[turns] || {}
    for (const record of step.before || []) {
      appendFileSync(process.env.ORCH_FAKE_TRANSCRIPT, JSON.stringify(record) + '\\n')
    }
    postPrompt({ prompt_id: id, turn_id: id, prompt: prompt }).then(function () { return playScript(step, id) })
    return
  }
  // The prompt goes in the transcript too, or the marker below has no turn to close and the
  // record shows a child that never started anything.
  writeTranscript({ type: 'user', promptId: 'fake-turn-' + (turns + 1), message: { content: prompt } })
  // ORCH_FAKE_HONOURS_QUIT: leave on the child's own terms, as codex does (#187). Without it
  // this stand-in ignores /quit, which is the OTHER case worth testing -- the bounded fallback
  // to terminate, and the guarantee that a child which never goes still ends the shutdown.
  if (process.env.ORCH_FAKE_HONOURS_QUIT && prompt.trim() === '/quit') {
    post('SessionEnd', { reason: 'quit' }).then(function () { process.exit(0) })
    return
  }
  // ORCH_FAKE_SWALLOW_SLASH: a slash command that raises no hook of its own. Codex's /compact
  // is one; a test delivering a command's hooks by hand needs the same silence here.
  if (process.env.ORCH_FAKE_SWALLOW_SLASH && prompt.trim().charAt(0) === '/') return
  if (process.env.ORCH_FAKE_DEFER_SLASH && prompt.trim().charAt(0) === '/' && !deferredSlash) {
    turns += 1
    deferredSlash = { id: 'fake-turn-' + turns, prompt: prompt }
    return
  }
  turns += 1
  const id = 'fake-turn-' + turns
  // ORCH_FAKE_SPEAK posts BEFORE the submit on purpose. Hooks are independent POSTs that
  // nobody orders, and a loaded Linux runner delivered them this way round while macOS did
  // not -- which made the adapter drop the evidence that the child had spoken. Forcing the
  // order here keeps that reproducible instead of leaving it to the machine.
  if (process.env.ORCH_FAKE_SPEAK) {
    post('PermissionRequest', { prompt_id: id, turn_id: id, tool_name: 'Bash', tool_input: { command: 'ls' } })
  }
  // ORCH_FAKE_HARNESS_BLOCK: the child's own harness delivering a background-task completion
  // INTO it, while our send is still in flight (#185). It is a real turn with its own id --
  // the child genuinely is working on it -- and it arrives BEFORE the echo of what we sent.
  // Chained rather than fired alongside, because the defect is an ordering one: the adapter has
  // to see the harness block first for it to be mistaken for our echo.
  if (process.env.ORCH_FAKE_HARNESS_BLOCK) {
    const hid = id + '-harness'
    post('UserPromptSubmit', {
      prompt_id: hid,
      turn_id: hid,
      prompt: '<task-notification>\\n<task-id>bigxjzz62</task-id>\\n<status>completed</status>\\n</task-notification>',
    }).then(function () {
      post('UserPromptSubmit', { prompt_id: id, turn_id: id, prompt: asReceived(prompt, turns) })
    })
  } else if (deferredSlash) {
    const held = deferredSlash
    deferredSlash = null
    postPrompt({ prompt_id: held.id, turn_id: held.id, prompt: held.prompt }).then(function () {
      postPrompt({ prompt_id: id, turn_id: id, prompt: asReceived(prompt, turns) })
    })
  } else {
    postPrompt({ prompt_id: id, turn_id: id, prompt: asReceived(prompt, turns) })
  }
  // ORCH_FAKE_SPEAK: say ONE thing and then go quiet, which is a turn that stopped rather than
  // a child that never started. A PermissionRequest is used because it is the only child-sourced
  // event this stand-in can produce without writing a transcript.
  if (stopAfter > 0 && !process.env.ORCH_FAKE_DEAF) {
    setTimeout(function () {
      post('Stop', { prompt_id: id, turn_id: id, last_assistant_message: 'done' })
    }, stopAfter)
  }
  // ORCH_FAKE_MODEL_SWITCH: a human reaching into the seat's own pane and typing /model (#202).
  // Payload fields are the ones the installed Claude Code actually sends, captured from a real
  // switch: from_model, to_model, requested_model, source.
  if (process.env.ORCH_FAKE_MODEL_SWITCH) {
    var pair = String(process.env.ORCH_FAKE_MODEL_SWITCH).split('>')
    post('PreModelSwitch', {
      prompt_id: id, turn_id: id,
      from_model: pair[0], to_model: pair[1], requested_model: pair[1], source: 'command',
    })
    post('PostModelSwitch', {
      prompt_id: id, turn_id: id,
      from_model: pair[0], to_model: pair[1], requested_model: pair[1], source: 'command',
    })
  }
  // Otherwise: nothing, ever. This is the hang the watchdog exists for.
})

// ORCH_FAKE_ESC_TURN: a child that does NOT stop when it is told to. On a bare ESC it opens a
// turn of its own instead -- which is what a resumed session, a queued prompt, or a human at
// the same terminal looks like from outside. The #174 recovery has to refuse to type into
// that: a re-send here can join a running turn rather than replacing the malformed one.
// ORCH_FAKE_RAW: put the stand-in in RAW MODE, which is what both real CLIs do and what this
// one otherwise does not. It matters for exactly two things, and both are transport questions:
//
//   - WHEN a byte lands. In canonical mode the line discipline holds input until a newline, so
//     a bare ESC is not seen until the next prompt is typed -- a child that reacts to a
//     cancellation only after the re-send cannot stand in for one that ignored it.
//   - HOW MUCH lands. The canonical buffer is MAX_CANON (1024 B on darwin) and a bracketed
//     paste contains no newline at all, so anything past it is discarded before the child gets
//     a look: a 4096 B message loses its closing ESC[201~, nothing is ever submitted, and the
//     stand-in has a truncation behaviour no real CLI has. Measuring conclave against that
//     measures the fixture.
//
// Off by default: the suites that send small payloads are unaffected either way, and flipping
// a shared fixture for all of them is a larger change than the two tests that need it.
if (process.env.ORCH_FAKE_RAW || process.env.ORCH_FAKE_ESC_TURN || process.env.ORCH_FAKE_INTERRUPT_TRANSCRIPT) {
  if (process.stdin.isTTY) process.stdin.setRawMode(true)
}

// ORCH_FAKE_INTERRUPT_TRANSCRIPT: what Claude Code does with an interruption -- it writes it
// into the TRANSCRIPT and dispatches no hook for it (#225).
//
// Listened for HERE rather than in COMPOSER_JS. That was forced once: InputQueue.cancel() writes
// exactly one byte, and the composer held back the last five of any read in case they were a
// partial paste terminator, so a lone ESC waited for a continuation that never came. The
// composer now lets a held ESC go after an escape timeout (#560), but this listener still
// answers the question the fixture is being asked -- did the child see the cancellation -- at
// once, using the same bare-ESC test the listener below already uses.
//
// No backticks anywhere in this comment: it lives inside a template literal.
if (process.env.ORCH_FAKE_INTERRUPT_TRANSCRIPT) {
  process.stdin.on('data', function (d) {
    var s = d.toString()
    for (var i = 0; i < s.length; i++) {
      if (s.charAt(i) === '\\x1b' && s.charAt(i + 1) !== '[') {
        // Shaped as 2.1.358 writes it: a list, naming the prompt it stopped (#599).
        // ORCH_FAKE_INTERRUPT_RECORD writes another instead, as JSON, TURN standing for that id.
        writeTranscript(process.env.ORCH_FAKE_INTERRUPT_RECORD
          ? JSON.parse(process.env.ORCH_FAKE_INTERRUPT_RECORD.split('TURN').join('fake-turn-' + turns))
          : {
              type: 'user',
              isSidechain: false,
              promptId: 'fake-turn-' + turns,
              message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] },
              rowSource: 'harness',
            })
        return
      }
    }
  })
}

if (process.env.ORCH_FAKE_ESC_TURN) {
  var escTurns = 0
  process.stdin.on('data', function (d) {
    var s = d.toString()
    for (var i = 0; i < s.length; i++) {
      // A bare ESC, not the ESC that opens a paste marker or any other CSI sequence.
      if (s.charAt(i) === '\\x1b' && s.charAt(i + 1) !== '[') {
        escTurns += 1
        var escId = 'fake-esc-turn-' + escTurns
        post('UserPromptSubmit', { prompt_id: escId, turn_id: escId, prompt: 'a turn nobody asked for' })
        return
      }
    }
  })
}

// ORCH_FAKE_REPORT: where the child is, for a test that must ask after a failed boot whether the
// child and the receiver are gone (#303) -- neither is reachable through an adapter whose start()
// rejected. Published by write-then-rename, so the report is either absent or whole.
if (process.env.ORCH_FAKE_REPORT) {
  const fs = require('node:fs')
  const tmp = process.env.ORCH_FAKE_REPORT + '.tmp-' + process.pid
  fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, url: url }))
  fs.renameSync(tmp, process.env.ORCH_FAKE_REPORT)
}

// ORCH_FAKE_DIE_AFTER_READY=<code>: a child that becomes ready by every latch either adapter has
// -- the marker above, a SessionStart that ARRIVED -- and then exits with that code (#508), after
// printing ORCH_FAKE_DIE_SAYING if set. A CLI that starts, registers, and then dies on an expired
// credential. The exit waits for the hook to land and then briefly, so the line reaches the pty
// before the hangup does: what is under test is the diagnosis, not node-pty's ordering.
//
// ORCH_FAKE_READY_DELAY_MS=<ms>: a child that is slow to report SessionStart (#549). The post is
// held that long after starting, so a test can make the first readiness wait take a known time
// and ask what boot leaves for the next one. Unset or 0 posts at once, as before.
const readyDelay = Number(process.env.ORCH_FAKE_READY_DELAY_MS || 0)
function postSessionStart() {
  return post('SessionStart', { transcript_path: process.env.ORCH_FAKE_TRANSCRIPT })
}
const sessionStarted = readyDelay > 0
  ? new Promise(function (r) { setTimeout(r, readyDelay) }).then(postSessionStart)
  : postSessionStart()
sessionStarted.then(function () {
  const code = process.env.ORCH_FAKE_DIE_AFTER_READY
  if (code === undefined || code === '') return
  if (process.env.ORCH_FAKE_DIE_SAYING) process.stdout.write(process.env.ORCH_FAKE_DIE_SAYING + '\\r\\n')
  setTimeout(function () { process.exit(Number(code)) }, 200)
})
setInterval(function () {}, 1 << 30)
`

const RUN = suiteTempDir('orch-fake-cli')
const TRANSCRIPT = join(RUN, 'fake-transcript.jsonl')

for (const name of ['claude', 'codex']) {
  writeFileSync(join(RUN, name), FAKE_CLI)
  chmodSync(join(RUN, name), 0o755)
}
writeFileSync(TRANSCRIPT, '')

// This file runs in its own process under `node --test`, so shadowing the real CLIs on
// PATH cannot leak into any other suite.
process.env['PATH'] = `${RUN}:${process.env['PATH'] ?? ''}`
process.env['ORCH_FAKE_TRANSCRIPT'] = TRANSCRIPT


/**
 * Write the stand-ins somewhere, put that directory first on PATH, and point them at a
 * transcript file.
 *
 * Per PROCESS, not per test: each test file runs in its own process under `node --test`, so
 * shadowing the real CLIs cannot leak into another suite. Call it once at module scope --
 * which is now a requirement rather than a convention, because the directory is issued by
 * `suiteTempDir` and its cleanup is a top-level `after` hook, which has to be registered
 * while the file is being imported and not from inside a test that is already running.
 *
 * `transcript` starts empty and is the file the fake CLI announces in its `SessionStart`, so
 * the adapter tails it -- which is how a test gets to decide what the child's transcript says.
 */
export function installFakeClis(): { dir: string; transcript: string } {
  const dir = suiteTempDir('orch-fake-cli')
  const transcript = join(dir, 'fake-transcript.jsonl')

  for (const name of ['claude', 'codex']) {
    writeFileSync(join(dir, name), FAKE_CLI)
    chmodSync(join(dir, name), 0o755)
  }
  writeFileSync(transcript, '')

  process.env['PATH'] = `${dir}:${process.env['PATH'] ?? ''}`
  process.env['ORCH_FAKE_TRANSCRIPT'] = transcript
  return { dir, transcript }
}
