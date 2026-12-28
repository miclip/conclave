/**
 * The Claude boot failure on a child that reported SessionStart and then died, through a real
 * `start()` (#508).
 *
 * `claudeBootFailure.test.ts` pins the message function. This pins that `#boot` looks at the
 * child after its waits and hands the message what the pty observed -- the exit status and the
 * buffer -- rather than returning a session with no process behind it, which is what it did.
 *
 * The child is the shared stand-in from `fakeCli.ts`: it posts a real `SessionStart` and
 * advertises bracketed paste, so it satisfies every latch the adapter has, and is then told to
 * print a line and exit.
 *
 * The #511 cases use the same stand-in with its bracketed-paste marker held back
 * (`ORCH_FAKE_LATE_MARKER`): a live child that reported SessionStart and has not negotiated an
 * interactive terminal. Boot must hand that seat back with the reason, not refuse it, because a
 * marker that arrives later makes it usable.
 */
import { strict as assert } from 'node:assert'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { ClaudePtyHookAdapter } from './claude.ts'
import { FAKE_CLI } from './fakeCli.ts'
import { PtyProcess } from '../process/pty.ts'
import { containAdapterRunDirs, suiteTempDir } from '../testkit/tempDir.ts'
import { ConditionNeverMet } from '../testkit/waitFor.ts'

containAdapterRunDirs()
const DIR = suiteTempDir('orch-claude-boot-failure')

const COMMAND = join(DIR, 'ready-then-exits')
writeFileSync(COMMAND, FAKE_CLI)
chmodSync(COMMAND, 0o755)

test('#508 start(): a child that reports SessionStart, prints an error and exits is rejected, not handed back', { timeout: 30_000 }, async () => {
  process.env['ORCH_FAKE_DIE_AFTER_READY'] = '7'
  process.env['ORCH_FAKE_DIE_SAYING'] = 'API Error: OAuth token has expired'
  try {
    const failure = await ClaudePtyHookAdapter.start({
      cwd: DIR,
      role: 'implementer',
      command: COMMAND,
      readyTimeoutMs: 10_000,
    }).then(
      async (s) => {
        await s.close('abandoned')
        return undefined
      },
      (e: unknown) => e,
    )
    assert.ok(failure instanceof Error, 'start() resolved on a child that had already exited')
    assert.equal(
      failure.message,
      'claude reported SessionStart and then exited (exit code 7) before boot finished, so the ' +
        'session is not usable. The hook registration worked -- SessionStart arrived -- so this is ' +
        'the CLI ending on its own after starting, not a registration problem or a slow seat: ' +
        `raising --ready-timeout will not help. Run \`claude\` in ${DIR} by hand to see why it ` +
        'exits. Its terminal last showed: "API Error: OAuth token has expired".',
    )
  } finally {
    delete process.env['ORCH_FAKE_DIE_AFTER_READY']
    delete process.env['ORCH_FAKE_DIE_SAYING']
  }
})

/** Run `fn` with the stand-in's late-marker knob set, and clear it however `fn` ends. */
async function withLateMarker<T>(value: string, fn: () => Promise<T>): Promise<T> {
  process.env['ORCH_FAKE_LATE_MARKER'] = value
  try {
    return await fn()
  } finally {
    delete process.env['ORCH_FAKE_LATE_MARKER']
  }
}

// The budget-cut wording: these tests give boot a short `readyTimeoutMs`, so the interactive wait
// gets what is left of it rather than its 30s cap. The capped wording is pinned in
// `claudeBootFailure.test.ts`, where it costs no 30s wait.
const NOT_NEGOTIATED =
  /^boot waited (\d+(?:\.\d)?)(ms|s) -- what remained of --ready-timeout -- for claude to negotiate an interactive terminal and it had not/

/** The budget the message says the wait was given, in ms. */
function waitedMs(message: string): number {
  const m = NOT_NEGOTIATED.exec(message.replace(/^session is not accepting input: /, ''))
  assert.ok(m, `not the not-negotiated message: ${message}`)
  return m[2] === 's' ? Number(m[1]) * 1_000 : Number(m[1])
}

test('#511 start(): a live child that never negotiates is handed back with a startup notice saying so', { timeout: 30_000 }, async () => {
  await withLateMarker('never', async () => {
    const began = Date.now()
    const session = await ClaudePtyHookAdapter.start({
      cwd: DIR,
      role: 'implementer',
      command: COMMAND,
      readyTimeoutMs: 4_000,
    })
    const elapsed = Date.now() - began
    try {
      assert.equal(session.acceptsInput, false)
      const notices = session.startupNotices.filter((n) => NOT_NEGOTIATED.test(n))
      assert.equal(notices.length, 1, `startup notices were: ${JSON.stringify(session.startupNotices)}`)
      // ONE deadline: the interactive wait got what was left of 4s, not a 30s window of its own.
      // The slack above it is `waitQuiet`'s 700ms settle and process start.
      assert.ok(waitedMs(notices[0]!) <= 4_000, notices[0])
      assert.ok(elapsed < 4_000 + 5_000, `start() took ${elapsed}ms against a 4s --ready-timeout`)
    } finally {
      await session.close('abandoned')
    }
  })
})

test('#511 start(): a marker that arrives after boot returned makes the seat usable, and the refusal before it says why', { timeout: 30_000 }, async () => {
  // Two margins, both deliberate, both from `macos-15-intel`, where #504 measured these stand-ins
  // at 1508-1555ms against a 1500ms window.
  //
  // 1. Before boot: the 4s ready budget is ONE deadline shared by two phases -- the stand-in
  //    starting and reporting SessionStart, then the interactive wait, which gets what is left.
  //    At 1s (#512) the first phase alone could use all of it, and boot failed with "never
  //    reported SessionStart" before the late marker could matter (#529). 4s leaves that phase
  //    more than twice #504's worst case and still leaves the wait a budget to run out.
  // 2. After boot: boot returns at about 4.7s (the 4s budget plus `waitQuiet`'s 700ms settle) and
  //    the marker lands at 10s, so ~5.3s of margin. A boot that slips past the marker fails the
  //    first assertion below and reads as a broken recovery path, not a slow runner.
  //
  // Do not tighten either just to make the suite faster.
  await withLateMarker('10000', async () => {
    const session = await ClaudePtyHookAdapter.start({
      cwd: DIR,
      role: 'implementer',
      command: COMMAND,
      readyTimeoutMs: 4_000,
    })
    try {
      assert.equal(session.acceptsInput, false, 'boot returned after the marker; the probe is not testing a late one')
      const refusal = await session.send('too early', { kind: 'orchestrator' }).then(
        () => undefined,
        (e: unknown) => e,
      )
      assert.ok(refusal instanceof Error, 'a send before the marker was accepted')
      assert.notEqual(refusal.message, 'session is not accepting input')
      assert.match(refusal.message, /^session is not accepting input: boot waited /)
      assert.ok(waitedMs(refusal.message) <= 4_000, refusal.message)
      const raw = await session.submitRaw('/too-early').then(
        () => undefined,
        (e: unknown) => e,
      )
      assert.ok(raw instanceof Error, 'a raw submission before the marker was accepted')
      assert.equal(raw.message, refusal.message)

      const until = Date.now() + 15_000
      while (!session.acceptsInput && Date.now() < until) await new Promise((r) => setTimeout(r, 50))
      assert.equal(session.acceptsInput, true, 'the late marker never made the seat accept input')

      // Past the accepts-input gate: the stand-in echoes it as a prompt, so the send becomes a turn.
      await session.send('now it can type', { kind: 'orchestrator' })
    } finally {
      await session.close('abandoned')
    }
  })
})

test('#511 start(): boot gives the interactive wait 30s, not the 60s left of a 60s --ready-timeout', { timeout: 30_000 }, async () => {
  // The cap is arithmetic in `interactiveWaitBudget`, pinned by unit tests; this pins that `#boot`
  // actually uses it. Observed at the one call that receives the budget, and answered at once, so
  // the test spends nothing like the 30s it is checking for.
  const original = PtyProcess.prototype.waitForOutput
  const asked: number[] = []
  PtyProcess.prototype.waitForOutput = function (_predicate, timeoutMs) {
    asked.push(timeoutMs)
    return Promise.resolve(false)
  }
  try {
    await withLateMarker('never', async () => {
      const session = await ClaudePtyHookAdapter.start({
        cwd: DIR,
        role: 'implementer',
        command: COMMAND,
        readyTimeoutMs: 60_000,
      })
      // Put back before close, so teardown waits on the real method.
      PtyProcess.prototype.waitForOutput = original
      try {
        assert.deepEqual(asked, [30_000])
      } finally {
        await session.close('abandoned')
      }
    })
  } finally {
    PtyProcess.prototype.waitForOutput = original
  }
})

test('#549 start(): the interactive wait gets what SessionStart left of --ready-timeout, not all of it', { timeout: 30_000 }, async () => {
  // The #511 tests above cannot tell "remaining" from "full": SessionStart takes a few ms on a
  // fast machine, so the two are nearly the same number. Here the stand-in holds SessionStart for
  // a known 3s, so the wait must be handed about 7s of a 10s budget, and the full 10s is
  // distinguishable. Observed at `waitForOutput` and answered at once, as in the 30s test.
  const DELAY_MS = 3_000
  const READY_TIMEOUT_MS = 10_000
  const original = PtyProcess.prototype.waitForOutput
  const asked: { elapsedMs: number; timeoutMs: number }[] = []
  let began = 0
  PtyProcess.prototype.waitForOutput = function (_predicate, timeoutMs) {
    asked.push({ elapsedMs: Date.now() - began, timeoutMs })
    return Promise.resolve(true)
  }
  process.env['ORCH_FAKE_READY_DELAY_MS'] = String(DELAY_MS)
  try {
    began = Date.now()
    const session = await ClaudePtyHookAdapter.start({
      cwd: DIR,
      role: 'implementer',
      command: COMMAND,
      readyTimeoutMs: READY_TIMEOUT_MS,
    })
    // Put back before close, so teardown waits on the real method.
    PtyProcess.prototype.waitForOutput = original
    try {
      assert.equal(asked.length, 1, `waitForOutput called ${asked.length} times during boot`)
      const [{ elapsedMs, timeoutMs }] = asked as [{ elapsedMs: number; timeoutMs: number }]
      // The delay actually happened before the wait, or the bounds below would prove nothing.
      assert.ok(elapsedMs >= DELAY_MS, `the wait was reached after ${elapsedMs}ms, before the ${DELAY_MS}ms delay`)
      const remaining = READY_TIMEOUT_MS - elapsedMs
      // The mutation-critical bound. `#boot` sets its deadline after `began`, so the budget can
      // exceed `remaining` only by the few ms between the two; 250ms of slack still leaves the
      // bound at most 7.25s, far below the 10s a full-budget wait would be given.
      assert.ok(timeoutMs <= remaining + 250, `the wait was given ${timeoutMs}ms; only about ${remaining}ms remained`)
      // Generous on purpose. The deadline is set after `began` and the budget computed before the
      // stub reads the clock, so the budget is never below `remaining` by arithmetic; this side
      // only catches a budget cut for some other reason, and must not trip on a slow runner.
      assert.ok(timeoutMs >= remaining - 1_000, `the wait was given ${timeoutMs}ms of the ${remaining}ms remaining`)
    } finally {
      await session.close('abandoned')
    }
  } finally {
    PtyProcess.prototype.waitForOutput = original
    delete process.env['ORCH_FAKE_READY_DELAY_MS']
  }
})

test('#511 start(): once the un-negotiated child is dead, the refusal stops promising recovery', { timeout: 30_000 }, async () => {
  // The liveness guard in `#notAcceptingInput`, which nothing covered: `#onExit` does not touch
  // `#state`, so a child that dies after boot returned leaves a `running` session with
  // `acceptsInput` false, and it reaches the same branch. Saying it "becomes usable without a
  // restart if it negotiates later" would be a promise about a process that no longer exists.
  //
  // The child is killed from outside rather than told to die, because what is under test is the
  // state AFTER boot returned, and every die-on-its-own knob the stand-in has fires before that.
  // Its pid comes from ORCH_FAKE_REPORT, which exists for exactly this -- asking about a child the
  // adapter will not hand over.
  const report = join(DIR, 'dies-after-boot-report.json')
  process.env['ORCH_FAKE_REPORT'] = report
  try {
    await withLateMarker('never', async () => {
      const session = await ClaudePtyHookAdapter.start({
        cwd: DIR,
        role: 'implementer',
        command: COMMAND,
        readyTimeoutMs: 4_000,
      })
      try {
        // While it is alive, the refusal explains itself. Asserted here so this test proves the
        // guard DECIDES between the two, rather than only that a dead child gets the short one.
        const live = await session.send('while alive', { kind: 'orchestrator' }).then(
          () => undefined,
          (e: unknown) => e,
        )
        assert.ok(live instanceof Error)
        assert.match(live.message, /^session is not accepting input: boot waited /)

        const { pid } = JSON.parse(readFileSync(report, 'utf8')) as { pid: number }
        process.kill(pid, 'SIGKILL')
        // Wait for the death as the ADAPTER sees it, not as the OS does. The adapter learns of it
        // through the pty's exit event, which on a slow runner can land after the pid is already
        // gone (#562), so the witness polled here is the refusal itself: send until it stops being
        // the live form. Async, so `waitFor` (synchronous predicates only) cannot carry it.
        const within = 10_000
        const started = Date.now()
        let dead: unknown
        for (;;) {
          dead = await session.send('while dead', { kind: 'orchestrator' }).then(
            () => undefined,
            (e: unknown) => e,
          )
          if (!(dead instanceof Error && /^session is not accepting input: boot waited /.test(dead.message))) break
          const waited = Date.now() - started
          if (waited >= within) {
            throw new ConditionNeverMet(`the adapter to observe the stand-in (pid ${pid}) exit and give the dead-child refusal`, waited)
          }
          await new Promise((r) => setTimeout(r, 25))
        }
        assert.ok(dead instanceof Error)
        assert.equal(dead.message, 'session is not accepting input')
        assert.doesNotMatch(dead.message, /without a restart/, 'a dead child is not going to negotiate later')
      } finally {
        await session.close('abandoned')
      }
    })
  } finally {
    delete process.env['ORCH_FAKE_REPORT']
  }
})
