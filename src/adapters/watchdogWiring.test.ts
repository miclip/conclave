/**
 * The deadline, through the real adapters rather than through TurnWatchdog alone.
 *
 * `outcomes/watchdog.test.ts` proves the clock classifies a silent turn as `timed_out`.
 * It cannot prove either adapter ever starts one -- and "nobody calls it" was the whole
 * bug. A watchdog with no caller passes every unit test it has.
 *
 * So these drive `ClaudePtyHookAdapter` and `CodexPtyHookAdapter` themselves: real PTY,
 * real HookReceiver, real hook decoding, real `#onHook` -> `arm()` -> timer -> `#apply`
 * -> `events()`. The only thing that is not real is the agent CLI, which is a stand-in on
 * PATH that announces a session, acknowledges a prompt, and then deliberately never sends
 * Stop. A hang is the one condition that cannot be provoked in a well-behaved CLI, and
 * paying real quota to wait out a real one is not a test anybody would run.
 *
 * These are NOT gated behind ORCH_LIVE: no agent binary is spawned and no quota is used.
 *
 * The last two drive the other half of #82: WHY a turn hung. A first turn that produced nothing
 * whatsoever is a child that never started work, and the model it was launched with is the first
 * thing to suspect -- so ORCH_FAKE_SPEAK makes the same fake CLI produce one event before going
 * quiet, and the two verdicts are compared. Without the speaking case, "always blames the model"
 * would pass.
 *
 * Delete the `arm()` call in either adapter, or break its callback, and the corresponding
 * hang test fails by never receiving a `turn_end`.
 */

import { strict as assert } from 'node:assert'
import { chmodSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { AgentEvent, TurnEndEvent } from '../contract/session.ts'
import { ClaudePtyHookAdapter } from './claude.ts'
import { CodexPtyHookAdapter } from './codex.ts'
import { CODEX_BOOT_JS, COMPOSER_JS } from './fakeCli.ts'
import { containAdapterRunDirs, suiteTempDir } from '../testkit/tempDir.ts'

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

/**
 * Stands in for `claude` / `codex` on PATH. Extensionless and shebanged, so Node runs it
 * as CJS -- it therefore uses no import or require at all.
 *
 * ORCH_FAKE_STOP_MS makes it well-behaved instead: it sends Stop after that delay. That
 * is the control case, and it is what stops "always report timed_out" from passing.
 */
const FAKE_CLI = `#!/usr/bin/env node
const url = process.env.ORCH_HOOK_URL
const agent = String(process.argv[1] || '').split('/').pop()
const stopAfter = Number(process.env.ORCH_FAKE_STOP_MS || 0)

function post(event, extra) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-orch-agent': agent, 'x-orch-event': event },
    body: JSON.stringify(Object.assign({ hook_event_name: event, session_id: 'fake-session' }, extra)),
  }).catch(function () {})
}

// Bracketed paste: what PtyProcess reads as "a real interactive raw-mode UI", and what
// InputQueue.submit() frames its payloads with. COMPOSER_JS implements the other half --
// without it the framing would be recorded as part of the prompt, and since #174 the adapters
// compare that against what they sent.
process.stdout.write('\\x1b[?2004h')
${CODEX_BOOT_JS}
drawCodexComposer()
${COMPOSER_JS}
let turns = 0
// One prompt at a time. The await below only orders anything if a second chunk cannot begin
// posting while the first is still waiting on its own POST.
let queue = Promise.resolve()
onComposerSubmit(function (prompt) {
  if (!prompt.trim()) return
  turns += 1
  const id = 'fake-turn-' + turns
  queue = queue.then(async function () {
    // ORCH_FAKE_SPEAK posts BEFORE the submit on purpose, and AWAITS it. Hooks are independent
    // POSTs that nobody orders, and a loaded Linux runner delivered them this way round while
    // macOS did not -- which made the adapter drop the evidence that the child had spoken.
    //
    // The await is what makes that order causal rather than likely. The receiver dispatches a
    // delivery to the adapter before the client can observe the response completing, so a
    // resolved fetch here means the speech is already recorded before the submit that arms the
    // watchdog is sent. Two unawaited fetches would merely tend to arrive this way round --
    // which is the race this test claims to have removed, run under load.
    //
    // Say ONE thing and then go quiet: a turn that stopped, rather than a child that never
    // started. A PermissionRequest is used because it is the only child-sourced event this
    // stand-in can produce without writing a transcript.
    if (process.env.ORCH_FAKE_SPEAK) {
      await post('PermissionRequest', { prompt_id: id, turn_id: id, tool_name: 'Bash', tool_input: { command: 'ls' } })
    }
    await post('UserPromptSubmit', { prompt_id: id, turn_id: id, prompt })
    // ORCH_FAKE_LONG_TOOL: go into a tool call and STAY there -- PreToolUse with no PostToolUse.
    // That is what a multi-minute command looks like to a hook receiver for its whole duration,
    // and without the start being counted it is indistinguishable from a hang.
    if (process.env.ORCH_FAKE_LONG_TOOL) {
      await post('PreToolUse', {
        prompt_id: id,
        turn_id: id,
        tool_name: 'Bash',
        tool_input: { command: 'run the suite' },
        tool_use_id: 'exec-' + id,
      })
      // ORCH_FAKE_TOOL_RETURNS: the command comes back, and THEN the turn goes quiet. The
      // difference between a seat waiting and a seat that stopped, expressed as one extra POST.
      if (process.env.ORCH_FAKE_TOOL_RETURNS) {
        await post('PostToolUse', {
          prompt_id: id,
          turn_id: id,
          tool_name: 'Bash',
          tool_input: { command: 'run the suite' },
          tool_response: { exit_code: 0 },
          tool_use_id: 'exec-' + id,
        })
      }
    }
    if (stopAfter > 0) {
      setTimeout(function () {
        post('Stop', { prompt_id: id, turn_id: id, last_assistant_message: 'done' })
      }, stopAfter)
    }
    // Otherwise: nothing, ever. This is the hang the watchdog exists for.
  })
})

post('SessionStart', { transcript_path: process.env.ORCH_FAKE_TRANSCRIPT })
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
 * One deadline for every test here, including the ones whose precondition is that the child
 * SPOKE first.
 *
 * That used to need its own raised deadline: the speech and the submit were two unawaited
 * POSTs, so "spoke before the clock started" was a race that macOS won and a loaded Linux
 * runner lost. The stand-in now awaits the speech POST, and the receiver dispatches a delivery
 * to the adapter before the client can observe the response completing -- so the precondition
 * is recorded before the submit that arms the watchdog is even sent. Ordering is established by
 * causality, not by leaving 5 seconds for it to probably happen, and a deadline that only ever
 * measured spawn latency has nothing left to measure.
 */
const WATCHDOG_MS = 400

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
    // The losing timer is cleared each round; left pending it holds the test process open
    // for the full budget after the assertions have already passed.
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

const endOf = (e: AgentEvent[]): TurnEndEvent | undefined =>
  e.find((x) => x.type === 'turn_end') as TurnEndEvent | undefined

test('claude: a turn that hangs is reported timed_out by the adapter, unprompted', async () => {
  const session = await ClaudePtyHookAdapter.start({
    cwd: RUN,
    role: 'implementer',
    watchdogMs: WATCHDOG_MS,
    readyTimeoutMs: 20_000,
  })
  try {
    await session.send('hang please', { kind: 'orchestrator' })

    // Nothing further is sent, and the fake CLI never speaks again. Only a clock the
    // adapter started itself can end this turn.
    const events = await collect(session, (e) => endOf(e) !== undefined, 10_000)
    const end = endOf(events)

    assert.ok(end, 'the adapter must end a hung turn on its own; it never did before this fix')
    assert.equal(end.verdict.outcome, 'timed_out')
    assert.equal(end.synthesized, true, 'nothing from the child said this')
    assert.ok(
      end.verdict.provenance.some((p) => p.source === 'watchdog'),
      'provenance must name the clock as the source',
    )

    const snap = await session.snapshot()
    const turn = snap.turns.find((t) => String(t.key) === String(end.turnKey))
    assert.equal(turn?.state, 'timed_out', 'snapshot() must agree with what events() said')
  } finally {
    await session.close()
  }
})

test('codex: a turn that hangs is reported timed_out by the adapter, unprompted', async () => {
  const session = await CodexPtyHookAdapter.start({
    cwd: RUN,
    role: 'implementer',
    watchdogMs: WATCHDOG_MS,
    readyTimeoutMs: 20_000,
  })
  try {
    await session.send('hang please', { kind: 'orchestrator' })

    const events = await collect(session, (e) => endOf(e) !== undefined, 10_000)
    const end = endOf(events)

    assert.ok(end, 'the adapter must end a hung turn on its own; it never did before this fix')
    assert.equal(end.verdict.outcome, 'timed_out')
    assert.equal(end.synthesized, true, 'nothing from the child said this')
    assert.ok(
      end.verdict.provenance.some((p) => p.source === 'watchdog'),
      'provenance must name the clock as the source',
    )

    const snap = await session.snapshot()
    const turn = snap.turns.find((t) => String(t.key) === String(end.turnKey))
    assert.equal(turn?.state, 'timed_out', 'snapshot() must agree with what events() said')
  } finally {
    await session.close()
  }
})

test('claude: a turn that answers inside the deadline is completed, not timed_out', async () => {
  // The control. Without it, an adapter that reported `timed_out` for every turn would
  // satisfy the two tests above.
  process.env['ORCH_FAKE_STOP_MS'] = '50'
  const session = await ClaudePtyHookAdapter.start({
    cwd: RUN,
    role: 'implementer',
    watchdogMs: WATCHDOG_MS,
    readyTimeoutMs: 20_000,
  })
  try {
    await session.send('answer promptly', { kind: 'orchestrator' })

    const events = await collect(session, (e) => endOf(e) !== undefined, 10_000)
    const end = endOf(events)

    assert.equal(end?.verdict.outcome, 'completed')
    assert.equal(end?.synthesized, false, 'Stop proved this; the adapter did not infer it')

    // And the deadline must stay quiet afterwards rather than overwriting the completion.
    const after = await collect(session, () => false, WATCHDOG_MS * 3)
    assert.deepEqual(
      after.filter((e) => e.type === 'turn_end' || e.type === 'revision'),
      [],
      'a completed turn must not be revised by its own watchdog',
    )
  } finally {
    delete process.env['ORCH_FAKE_STOP_MS']
    await session.close()
  }
})

test('the transcript tailer emits content, never lifecycle', async () => {
  // The view derives turn_start/turn_end from the transcript, and those are the hooks' job:
  // `Stop` PROVES completion, a parsed stop_reason merely suggests it. Emitting both put
  // two lifecycle events in one stream — and `Relay#exchange` waits for the FIRST turn_end
  // after a send, so a transcript-derived one could end an exchange before the
  // authoritative verdict existed.
  //
  // Asserted against the source rather than a live session: the filter is one branch, and
  // spawning a real CLI to prove a `continue` statement would be a worse test, not a
  // better one.
  const { readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const root = join(import.meta.dirname, '..', '..')
  for (const adapter of ['src/adapters/claude.ts', 'src/adapters/codex.ts']) {
    const src = readFileSync(join(root, adapter), 'utf8')
    const poller = src.slice(src.indexOf('async #pollTranscript'), src.indexOf('#startTailing'))
    assert.ok(
      /if \(e\.type === 'turn_start' \|\| e\.type === 'turn_end'\) continue/.test(poller),
      `${adapter} must not re-emit lifecycle events from the transcript`,
    )
  }
})

/** The `orchestrator` caveat #82 adds to a deadline verdict, or undefined when it is absent. */
const launchCaveat = (end: TurnEndEvent | undefined): string | undefined =>
  end?.verdict.provenance.find((p) => p.source === 'orchestrator' && p.caveat === true && /first turn/.test(p.detail))
    ?.detail

test('claude: a first turn that produced NOTHING names the model it was launched with', async () => {
  // The reported failure, in miniature: a model the child will not run, a turn that emits
  // nothing at all, and a watchdog that until now said only `timed_out (uncertain)`.
  const session = await ClaudePtyHookAdapter.start({
    cwd: RUN,
    role: 'implementer',
    args: ['--model', 'opus-5'],
    watchdogMs: WATCHDOG_MS,
    readyTimeoutMs: 20_000,
  })
  try {
    await session.send('hang please', { kind: 'orchestrator' })
    const end = endOf(await collect(session, (e) => endOf(e) !== undefined, 10_000))
    assert.equal(end?.verdict.outcome, 'timed_out')
    const caveat = launchCaveat(end)
    assert.ok(caveat, `the verdict must say the turn produced nothing: ${JSON.stringify(end?.verdict.provenance)}`)
    assert.match(caveat!, /opus-5/, 'the model is named, because it is the thing to check')
    assert.match(caveat!, /candidate/, 'and named as a candidate: nothing here proves it')
    // The deadline evidence is unchanged. This is an addition to the chain, not a replacement:
    // the clock that fired is still the most decisive thing in it.
    assert.ok(end!.verdict.provenance.some((p) => p.source === 'watchdog'))
  } finally {
    await session.close()
  }
})

test('claude: a turn that spoke and then went quiet is not blamed on its model', async () => {
  // The distinction the issue asks for, and the control that stops the test above passing for
  // the wrong reason. Same CLI, same deadline, same model -- one event of difference.
  process.env['ORCH_FAKE_SPEAK'] = '1'
  const session = await ClaudePtyHookAdapter.start({
    cwd: RUN,
    role: 'implementer',
    args: ['--model', 'opus-5'],
    watchdogMs: WATCHDOG_MS,
    readyTimeoutMs: 20_000,
  })
  try {
    await session.send('speak then hang', { kind: 'orchestrator' })
    const events = await collect(session, (e) => endOf(e) !== undefined, 10_000)
    assert.ok(
      events.some((e) => e.type === 'permission_requested'),
      'the fake CLI must actually have spoken, or this proves nothing',
    )
    const end = endOf(events)
    assert.equal(end?.verdict.outcome, 'timed_out', 'it still times out; only the diagnosis differs')
    assert.equal(launchCaveat(end), undefined, 'a turn that emitted and stopped must not blame the launch')
  } finally {
    delete process.env['ORCH_FAKE_SPEAK']
    await session.close()
  }
})

test('codex: a first turn that produced NOTHING names the model it was launched with', async () => {
  const session = await CodexPtyHookAdapter.start({
    cwd: RUN,
    role: 'implementer',
    // Codex takes its model through `-c model=X` rather than a flag of its own, which is the
    // spelling `modelFromArgs` has to read for this seat to be diagnosable at all.
    args: ['-c', 'model=gpt-5-imaginary'],
    watchdogMs: WATCHDOG_MS,
    readyTimeoutMs: 20_000,
  })
  try {
    await session.send('hang please', { kind: 'orchestrator' })
    const end = endOf(await collect(session, (e) => endOf(e) !== undefined, 10_000))
    assert.equal(end?.verdict.outcome, 'timed_out')
    assert.match(launchCaveat(end) ?? '', /gpt-5-imaginary/)
  } finally {
    await session.close()
  }
})

test('codex: a turn that spoke and then went quiet is not blamed on its model', async () => {
  // The Codex half of the same distinction, and the control for the test above it.
  //
  // Also the watchdog on the adapter's latch: ORCH_FAKE_SPEAK posts the speech BEFORE the
  // submit and awaits it, so the early event is recorded while no turn exists to hold it.
  // Codex 0.147.0 orders its own hooks and would pass this without the latch; a Codex that
  // stops doing so fails here rather than in a verdict nobody reads.
  process.env['ORCH_FAKE_SPEAK'] = '1'
  const session = await CodexPtyHookAdapter.start({
    cwd: RUN,
    role: 'implementer',
    args: ['-c', 'model=gpt-5-imaginary'],
    watchdogMs: WATCHDOG_MS,
    readyTimeoutMs: 20_000,
  })
  try {
    await session.send('speak then hang', { kind: 'orchestrator' })
    const events = await collect(session, (e) => endOf(e) !== undefined, 10_000)
    assert.ok(
      events.some((e) => e.type === 'permission_requested'),
      'the fake CLI must actually have spoken, or this proves nothing',
    )
    const end = endOf(events)
    assert.equal(end?.verdict.outcome, 'timed_out', 'it still times out; only the diagnosis differs')
    assert.equal(launchCaveat(end), undefined, 'a turn that emitted and stopped must not blame the launch')

    const snap = await session.snapshot()
    const turn = snap.turns.find((t) => String(t.key) === String(end?.turnKey))
    assert.equal(turn?.state, 'timed_out', 'snapshot() must agree with what events() said')
  } finally {
    delete process.env['ORCH_FAKE_SPEAK']
    await session.close()
  }
})

test('codex: a turn blocked inside a long tool call is not killed by the silence clock', async () => {
  // The gap #226 left on the pty side. Codex registered no tool hooks at all, so a seat blocked
  // on a command looked exactly like a seat that had stopped -- and `npm test` on this repo,
  // which is what runs are told to check with, takes minutes.
  //
  // The counterpart is the `hang please` test above: SAME adapter, SAME silence budget, and it
  // does end. The only difference is that this turn said a tool had started.
  process.env['ORCH_FAKE_LONG_TOOL'] = '1'
  const session = await CodexPtyHookAdapter.start({
    cwd: RUN,
    role: 'implementer',
    // Absolute clock far out, silence clock short: only the idle deadline is under test.
    watchdogMs: 60_000,
    idleMs: 600,
    readyTimeoutMs: 20_000,
  })
  try {
    await session.send('go and run the suite', { kind: 'orchestrator' })
    const events = await collect(session, (e) => endOf(e) !== undefined, 3_000)
    assert.equal(
      endOf(events),
      undefined,
      'a turn waiting on a tool it told us about is waiting, not stopped',
    )
  } finally {
    delete process.env['ORCH_FAKE_LONG_TOOL']
    await session.close()
  }
})

test('codex: once the command returns, silence is silence again', async () => {
  // The other half, and what stops the fix from being "a tool call disables the clock". A start
  // with no stop would hold the silence deadline open for the rest of the turn with nothing able
  // to bring it down -- the an-outstanding-nothing-can-bring-down hazard `TurnTools` names.
  //
  // Codex needs no `PostToolUseFailure` for this: probed against codex-cli 0.147.0, a command
  // that exits non-zero still delivers `PostToolUse` with the matching tool_use_id, so the
  // failing path closes the pair exactly as the succeeding one does.
  process.env['ORCH_FAKE_LONG_TOOL'] = '1'
  process.env['ORCH_FAKE_TOOL_RETURNS'] = '1'
  const session = await CodexPtyHookAdapter.start({
    cwd: RUN,
    role: 'implementer',
    watchdogMs: 60_000,
    idleMs: 600,
    readyTimeoutMs: 20_000,
  })
  try {
    await session.send('go and run the suite', { kind: 'orchestrator' })
    const events = await collect(session, (e) => endOf(e) !== undefined, 6_000)
    const end = endOf(events)
    assert.ok(end, 'a turn that finished its tool and then said nothing is stopped, not waiting')
    assert.equal(end.verdict.outcome, 'timed_out')
  } finally {
    delete process.env['ORCH_FAKE_LONG_TOOL']
    delete process.env['ORCH_FAKE_TOOL_RETURNS']
    await session.close()
  }
})

test('#203 both pty adapters give their run directory back on close', async () => {
  // Measured on one machine before this: 4,936 `orch-claude-` and 5,207 `orch-codex-`
  // directories against a single `orch-kimi-` -- 10,143 directories and 55 MB of hook journals
  // and generated settings in a world-readable temp root, one per session ever started. The
  // kimi count is the control: the adapter that already cleaned up had one outstanding.
  //
  // Asserted by watching the directory the adapter itself names, not by counting `$TMPDIR`,
  // which would make the test depend on whatever else the machine has been doing.
  for (const start of [
    () => ClaudePtyHookAdapter.start({ cwd: RUN, role: 'advisor', readyTimeoutMs: 20_000 }),
    () => CodexPtyHookAdapter.start({ cwd: RUN, role: 'implementer', readyTimeoutMs: 20_000 }),
  ]) {
    const session = await start()
    const dir = session.runDir
    assert.ok(dir, 'the adapter names its run directory')
    assert.ok(existsSync(dir), `it exists while the session does: ${dir}`)
    await session.close()
    assert.equal(existsSync(dir), false, `and is gone once the session is: ${dir}`)
  }
})

test('#203 a run whose attempts journal was named to the operator keeps it', async () => {
  // The hazard a naive cleanup creates. `SEND_HOOK_TIMEOUT` tells the operator that if the
  // attempts journal EXISTS the handler ran and could not deliver, and if it is ABSENT the
  // handler never executed. Deleting the directory makes it absent every time, which answers
  // that question wrongly -- a wrong diagnosis is worse than a full disk, because it is acted
  // on. So the one run whose evidence was named to a human is the one that keeps it.
  const session = await ClaudePtyHookAdapter.start({ cwd: RUN, role: 'advisor', readyTimeoutMs: 20_000 })
  const dir = session.runDir
  assert.ok(dir)
  // The same call the send-timeout path makes, without waiting 30s for a real one.
  session.preserveRunDir()
  await session.close()
  assert.equal(existsSync(dir), true, `the evidence the operator was pointed at survives: ${dir}`)
  rmSync(dir, { recursive: true, force: true })
})

test('#187 a graceful close asks the child to leave on its own terms first', async () => {
  // Every teardown before this killed the child before it could run its own exit hook. #12
  // established that `/quit` is what makes `SessionEnd` fire, and a probe against codex-cli
  // 0.147.0 confirmed it still does: the child left in 0.9-2.9s with SessionEnd in the journal.
  process.env['ORCH_FAKE_HONOURS_QUIT'] = '1'
  const session = await CodexPtyHookAdapter.start({ cwd: RUN, role: 'implementer', readyTimeoutMs: 20_000 })
  try {
    await session.close('graceful')
    const typed = session.inputLog.map((a) => a.detail ?? '').join(' | ')
    assert.match(typed, /own way out/, `the child was asked to quit: ${typed}`)
  } finally {
    delete process.env['ORCH_FAKE_HONOURS_QUIT']
  }
})

test('#187 a child that ignores /quit is still killed, and the shutdown still ends', async () => {
  // THE SAFETY PROPERTY, and the reason the issue called this a trade rather than a change.
  // Teardown is the path least able to afford a hang, so the fallback is bounded by
  // QUIT_GRACE_MS and is then exactly the behaviour that came before.
  //
  // The stand-in here ignores `/quit` ENTIRELY, which is the point: this asserts the bound holds
  // against a child that never leaves, and needs no claim about what any real Codex does. #12's
  // "does not quit promptly on Ctrl-C" used to be quoted here as that claim, and it has expired
  // — 0.153.4 exits 0 on one Ctrl-C in under a second (#236). The test is unaffected, which is
  // what a bound is for.
  const session = await CodexPtyHookAdapter.start({ cwd: RUN, role: 'implementer', readyTimeoutMs: 20_000 })
  const started = Date.now()
  await session.close('graceful')
  const took = Date.now() - started
  assert.ok(took < 20_000, `a shutdown a child ignores still ends: took ${took} ms`)
  assert.equal(session.pty.alive, false, 'and the child is gone either way')
})
