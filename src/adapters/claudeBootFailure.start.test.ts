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
import { waitFor } from '../testkit/waitFor.ts'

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
      readyTimeoutMs: 1_500,
    })
    const elapsed = Date.now() - began
    try {
      assert.equal(session.acceptsInput, false)
      const notices = session.startupNotices.filter((n) => NOT_NEGOTIATED.test(n))
      assert.equal(notices.length, 1, `startup notices were: ${JSON.stringify(session.startupNotices)}`)
      // ONE deadline: the interactive wait got what was left of 1.5s, not a 30s window of its own.
      // The slack above it is `waitQuiet`'s 700ms settle and process start.
      assert.ok(waitedMs(notices[0]!) <= 1_500, notices[0])
      assert.ok(elapsed < 1_500 + 5_000, `start() took ${elapsed}ms against a 1.5s --ready-timeout`)
    } finally {
      await session.close('abandoned')
    }
  })
})

test('#511 start(): a marker that arrives after boot returned makes the seat usable, and the refusal before it says why', { timeout: 30_000 }, async () => {
  // The marker lands at 6000ms and boot returns at about 1.7s here (a ~1s interactive wait plus
  // `waitQuiet`'s 700ms settle), so it has ~4.3s of margin before the marker arrives. That margin
  // is deliberate: #504 was this shape of test going intermittent on `macos-15-intel`, where the
  // same stand-ins ran 1508-1555ms against a 1500ms window. A boot that slips past the marker fails
  // the first assertion below and reads as a broken recovery path, not a slow runner. Do not
  // tighten it just to make the suite faster.
  await withLateMarker('6000', async () => {
    const session = await ClaudePtyHookAdapter.start({
      cwd: DIR,
      role: 'implementer',
      command: COMMAND,
      readyTimeoutMs: 1_000,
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
      assert.ok(waitedMs(refusal.message) <= 1_000, refusal.message)
      const raw = await session.submitRaw('/too-early').then(
        () => undefined,
        (e: unknown) => e,
      )
      assert.ok(raw instanceof Error, 'a raw submission before the marker was accepted')
      assert.equal(raw.message, refusal.message)

      const until = Date.now() + 10_000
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
        readyTimeoutMs: 1_000,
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
        await waitFor(() => !alive(pid), { within: 10_000, describe: `the stand-in (pid ${pid}) to exit` })

        const dead = await session.send('while dead', { kind: 'orchestrator' }).then(
          () => undefined,
          (e: unknown) => e,
        )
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

/** Whether a pid still exists. Signal 0 tests for the process without touching it. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
