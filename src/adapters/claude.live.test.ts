/**
 * The step-4 checkpoint, against a real Claude Code session.
 *
 *   start -> ready -> send -> completed
 *   send  -> cancel -> cancelled
 *   hook loss -> transcript reconciliation recovers the completion
 *
 * These spawn real sessions and consume real quota, so they are opt-in:
 *
 *   ORCH_LIVE=1 node --test src/adapters/claude.live.test.ts
 *
 * Prompts ask for a COMPUTED token. Waiting for a literal that appears in the prompt is
 * satisfied instantly by the TUI echoing our own typing -- that mistake produced two
 * false passes during the spikes, once in step 1 and once in step 3.
 */

import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ClaudePtyHookAdapter } from './claude.ts'
import { sanitizedCopy } from '../process/childenv.ts'
import { PtyProcess } from '../process/pty.ts'
import { InputQueue } from '../process/input.ts'
import type { AgentEvent, SessionSnapshot, TurnEndEvent } from '../contract/session.ts'
import { containAdapterRunDirs, tempDir } from '../testkit/tempDir.ts'

/**
 * The run directories the adapters this file boots make for themselves, contained (#211).
 *
 * `claude`, `codex` and `kimi` each `mkdtemp` under `os.tmpdir()` at boot. #203 gives that back
 * on close; this covers what close cannot -- a boot that throws first, and the run that keeps its
 * directory because its attempts journal was named to the operator.
 */
containAdapterRunDirs()

const LIVE = process.env.ORCH_LIVE === '1'
const CWD = process.cwd()
const skip = LIVE ? false : 'set ORCH_LIVE=1 to run (spawns real sessions, uses quota)'

/** Collect events until `done` says so, or the timeout expires. */
async function collect(
  session: ClaudePtyHookAdapter,
  done: (events: AgentEvent[]) => boolean,
  timeoutMs: number,
): Promise<AgentEvent[]> {
  const seen: AgentEvent[] = []
  const deadline = Date.now() + timeoutMs
  const it = session.events()[Symbol.asyncIterator]()
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now()
    const next = await Promise.race([
      it.next(),
      new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), remaining)),
    ])
    if (next === 'timeout') break
    if (next.done) break
    seen.push(next.value)
    if (done(seen)) break
  }
  return seen
}

const endOf = (events: AgentEvent[]): TurnEndEvent | undefined =>
  events.find((e) => e.type === 'turn_end') as TurnEndEvent | undefined

/**
 * Fold the event stream the way an ordinary consumer would -- apply terminal verdicts,
 * drop anything a revision withdrew -- and require it to agree with the authoritative
 * snapshot.
 *
 * Applied to abandonment as well as the happy path, because that is where the two
 * channels drifted apart: a verdict hand-constructed outside the tracker was reported on
 * the stream while the snapshot still showed the turn in progress. Codex had this
 * assertion and caught it; Claude shared the bypass and did not.
 */
function assertConverges(events: AgentEvent[], snap: SessionSnapshot, label: string): void {
  const withdrawn = new Set(events.filter((e) => e.type === 'revision').flatMap((e) => e.replaces))
  const folded = new Map<string, string>()
  for (const e of events) {
    if (e.type === 'turn_end' && !withdrawn.has(e.seq) && e.turnKey) {
      folded.set(String(e.turnKey), e.verdict.outcome)
    }
  }
  const authoritative = new Map(
    snap.turns.filter((t) => t.state !== 'in_progress').map((t) => [String(t.key), t.state]),
  )
  assert.deepEqual(
    [...folded.entries()].sort(),
    [...authoritative.entries()].sort(),
    `${label}: a consumer folding events() must agree with snapshot()`,
  )
}

test('start -> ready -> send -> completed', { skip }, async (t) => {
  const session = await ClaudePtyHookAdapter.start({ cwd: CWD, role: 'implementer' })
  t.after(() => session.close('graceful'))

  // Readiness and the ability to accept input are separate capabilities.
  assert.equal(session.isReady, true, 'SessionStart should have arrived')
  assert.equal(session.acceptsInput, true, 'the composer should be live')
  assert.ok(session.sessionId.length > 0, 'SessionStart should carry a session id')

  const collecting = collect(session, (e) => e.some((x) => x.type === 'turn_end'), 180_000)
  const key = await session.send(
    'Reply with exactly LIVE-N and nothing else, where N is 41 plus 1. No tools.',
    { kind: 'orchestrator' },
  )
  assert.ok(key, 'send() should resolve to a turn key from UserPromptSubmit')

  const events = await collecting
  const start = events.find((e) => e.type === 'turn_start')
  assert.ok(start, 'expected a turn_start')
  assert.equal(start.turnKey, key)

  const end = endOf(events)
  assert.ok(end, 'expected a turn_end')
  assert.equal(end.verdict.outcome, 'completed')
  assert.equal(end.verdict.confidence, 'proven', 'Stop is what proves completion')
  assert.equal(end.synthesized, false, 'the child announced this one')
  assert.ok(end.verdict.provenance.some((p) => p.source === 'hook' && p.detail === 'Stop'))

  const snap = await session.snapshot()
  assert.ok(snap.turns.length >= 1)
  assert.equal(snap.turns[0]!.state, 'completed')
  assert.equal(snap.guarantees.cancellationAttributable, true)
})

test('#11 permission allow: the Enter encoding is OBSERVED, not presumed', { skip }, async (t) => {
  // `input.ts` carries per-agent permission encodings, and Claude's is the only one labelled
  // `allow (unverified encoding)`: Enter is PRESUMED to take the highlighted option and had
  // never been watched doing it. Codex's `y` is verified; this one was a guess that `/allow`
  // then made operator-facing.
  //
  // The observation is the side effect, not the keystroke. Anyone can send `\r`; what proves
  // the encoding is that the tool the dialog was guarding actually ran.
  const probe = join(tmpdir(), `claude-allow-${Date.now()}.txt`)
  rmSync(probe, { force: true })
  // `--permission-mode default` explicitly, rather than inheriting whatever this machine is
  // configured with. A test that needs a dialog must ASK for the mode that produces one: run
  // without it on a machine set to `acceptEdits` and the write is approved silently, the
  // precondition below fails, and the failure looks like the encoding being wrong rather than
  // like the dialog never having been offered.
  const session = await ClaudePtyHookAdapter.start({
    cwd: CWD,
    role: 'implementer',
    args: ['--permission-mode', 'default'],
  })
  t.after(() => {
    rmSync(probe, { force: true })
    return session.close('graceful')
  })

  const events: AgentEvent[] = []
  const reading = (async () => {
    for await (const e of session.events()) {
      events.push(e)
      if (e.type === 'turn_end') break
    }
  })()

  await session.send(
    `Use your file-writing tool to create ${probe} containing exactly the word probe. Do it now, and do not ask me anything first.`,
    { kind: 'orchestrator' },
  )

  // Wait for the dialog rather than for a duration: a decision sent before one is up is a
  // keystroke into a composer, which would create the file for the wrong reason and prove the
  // opposite of what this claims.
  const deadline = Date.now() + 180_000
  while (Date.now() < deadline && !events.some((e) => e.type === 'permission_requested')) {
    await new Promise((r) => setTimeout(r, 200))
  }
  const asked = events.find((e) => e.type === 'permission_requested')
  assert.ok(asked, 'expected a permission_requested -- without a dialog this proves nothing')

  await session.decidePermission('allow')
  await reading

  // THE observation. The dialog was up, Enter was sent, and the guarded tool ran.
  assert.equal(existsSync(probe), true, 'Enter must have taken the highlighted option')

  const decision = session.inputLog.find((a) => a.kind === 'permission_decision')
  assert.equal(decision?.bytes, JSON.stringify('\r'), 'and it was Enter that was sent')
  assert.equal(decision?.origin, 'orchestrator')
  t.diagnostic(`claude allow encoding confirmed: ${decision?.bytes} created ${probe}`)
})

test('send -> cancel -> cancelled, and it is only ever assumed', { skip }, async (t) => {
  const session = await ClaudePtyHookAdapter.start({ cwd: CWD, role: 'implementer' })
  t.after(() => session.close('graceful'))

  const collecting = collect(session, (e) => e.some((x) => x.type === 'turn_end'), 180_000)
  const key = await session.send(
    'Count slowly from 1 to 500, one number per line. Do not stop early.',
    { kind: 'orchestrator' },
  )
  // Let it genuinely start working before interrupting.
  await new Promise((r) => setTimeout(r, 6000))
  const cancelled = await session.cancel()
  assert.equal(cancelled, key)

  const events = await collecting
  const end = endOf(events)
  assert.ok(end, 'expected a turn_end for the cancelled turn')
  assert.equal(end.verdict.outcome, 'cancelled')
  // No Claude Code HOOK reports a cancellation, and the transcript record it does write
  // (#225) is not plumbed into the classifier. So the only evidence THIS grade rests on is
  // our own input log, and it must stay `assumed`. The parenthetical that used to say "not
  // the transcript" was false from the moment #225 landed.
  assert.equal(end.verdict.confidence, 'assumed')
  assert.equal(end.synthesized, true)
  assert.ok(
    end.verdict.provenance.some((p) => p.source === 'orchestrator' && p.detail.includes('ESC')),
    'the verdict must cite the input record it rests on',
  )

  const cancelAction = session.inputLog.find((a) => a.kind === 'cancel')
  assert.ok(cancelAction, 'the input queue must record the semantic action, not just bytes')
  assert.equal(cancelAction.origin, 'orchestrator')
})

test('hook loss: a lost Stop is recovered from the transcript, not called a death', { skip }, async (t) => {
  const session = await ClaudePtyHookAdapter.start({ cwd: CWD, role: 'implementer' })
  t.after(() => session.close('graceful'))

  const started = collect(session, (e) => e.some((x) => x.type === 'turn_start'), 60_000)
  await session.send(
    'Reply with exactly LOSS-N and nothing else, where N is 20 plus 2. No tools.',
    { kind: 'orchestrator' },
  )
  await started

  // Kill the receiver the moment the turn is underway. The Stop hook will fire, fail to
  // deliver, and exit non-zero -- which spike 2 showed the UI surfaces but does not
  // block on. The delivery is gone for good; there is no upstream retry.
  await session.receiver.stop()

  // Wait for the answer on the PTY, which is transport evidence only.
  const answered = await session.pty.waitForOutput((all) => all.includes('LOSS-22'), 180_000)
  assert.ok(answered, 'the turn should still complete despite the receiver being down')
  await session.pty.waitQuiet(1500, 30_000)

  const journalled = session.receiver.journal.read()
  assert.ok(
    !journalled.some((d) => d.event === 'Stop'),
    'the Stop delivery must genuinely have been lost for this test to mean anything',
  )

  // Reconciliation happens on close. The turn must come back as completed with an
  // explicit caveat -- NOT as process_exited, which is what a naive shutdown would
  // conclude from "live turn + dead process".
  const finishing = collect(session, (e) => e.some((x) => x.type === 'turn_end'), 60_000)
  await session.close('graceful')
  const events = await finishing

  const end = endOf(events)
  assert.ok(end, 'expected a synthesized turn_end at close')
  assert.equal(end.verdict.outcome, 'completed')
  assert.notEqual(end.verdict.outcome, 'process_exited')
  assert.equal(end.synthesized, true, 'nothing announced this; we reconstructed it')
  // Since the migration the caveat comes from the classifier rather than being appended
  // by the adapter, so this pins the PROPERTY rather than one adapter's wording: a
  // recovered completion must be weaker than a proven one and must say why.
  assert.equal(
    end.verdict.confidence,
    'inferred',
    'a recovered completion must not claim the confidence of a real Stop',
  )
  assert.ok(
    end.verdict.provenance.some((p) => p.caveat && /no Stop/i.test(p.detail)),
    'recovery must be visible in the provenance, not silently equivalent to a real Stop',
  )
})

test('abandoning the transport asserts nothing about the turn', { skip }, async (t) => {
  const session = await ClaudePtyHookAdapter.start({ cwd: CWD, role: 'implementer' })
  t.after(() => session.pty.terminate())

  const collecting = collect(session, (e) => e.some((x) => x.type === 'turn_end'), 120_000)
  await session.send('Count slowly from 1 to 500, one number per line.', { kind: 'orchestrator' })
  await new Promise((r) => setTimeout(r, 4000))

  await session.close('abandoned')
  const events = await collecting
  const end = endOf(events)
  assert.ok(end)
  assert.equal(end.verdict.outcome, 'transport_lost')
  assert.equal(end.verdict.confidence, 'uncertain')
  assert.ok(
    end.verdict.provenance.some((p) => p.caveat && p.detail.includes('may still be running')),
    'abandonment must not imply the child died',
  )

  // The assertion Claude was missing. A synthetic outcome must be produced through the
  // tracker like any other, or the stream and the snapshot become two sources of truth.
  assertConverges(events, await session.snapshot(), 'abandoned')
})

test('the hook client exists where the adapter registers it', () => {
  const client = new URL('../hooks/client.ts', import.meta.url).pathname
  assert.ok(existsSync(client), `hook client missing at ${client}`)
})

test('a participant constructed through the registry behaves identically', { skip }, async (t) => {
  // Proves the data-driven path actually works end to end. If participants can only be
  // built by calling the adapter directly, configuration cannot select agents later
  // without editing call sites.
  const { defaultRegistry } = await import('../registry/builtin.ts')
  const registry = defaultRegistry()

  const session = (await registry.createParticipant(
    { id: 'impl', agent: 'claude', role: 'implementer' },
    { cwd: CWD },
  )) as ClaudePtyHookAdapter
  t.after(() => session.close('graceful'))

  assert.equal(session.isReady, true)
  assert.equal(session.guarantees.inputOwnership, 'mediated')

  const collecting = collect(session, (e) => e.some((x) => x.type === 'turn_end'), 180_000)
  await session.send('Reply with exactly REG-N and nothing else, where N is 41 plus 1. No tools.', {
    kind: 'orchestrator',
  })
  const end = endOf(await collecting)
  assert.ok(end)
  assert.equal(end.verdict.outcome, 'completed')
  assert.equal(end.verdict.confidence, 'proven')

  const snap = await session.snapshot()
  assert.equal(snap.role, 'implementer', 'the role assignment must reach the snapshot')
})

test('events() converges with snapshot() after revisions', { skip }, async (t) => {
  // Requirement 4 of the tracker migration. The live stream is provisional and may
  // withdraw what it already said; a consumer following only events() must still end up
  // agreeing with the authoritative snapshot.
  const session = await ClaudePtyHookAdapter.start({ cwd: CWD, role: 'implementer' })
  t.after(() => session.close('graceful'))

  const collecting = collect(session, (e) => e.some((x) => x.type === 'turn_end'), 180_000)
  const key = await session.send(
    'Reply with exactly CONV-N and nothing else, where N is 41 plus 1. No tools.',
    { kind: 'orchestrator' },
  )
  const events = await collecting

  const snap = await session.snapshot()
  assertConverges(events, snap, 'completed')
  assert.equal(
    snap.turns.find((tn) => String(tn.key) === String(key))?.state,
    'completed',
  )
})

test('closing does not downgrade an already-completed turn', { skip }, async (t) => {
  // Requirement 6, end to end: the turn completes, then the session is closed and the
  // process killed. The established verdict must survive cleanup.
  const session = await ClaudePtyHookAdapter.start({ cwd: CWD, role: 'implementer' })

  const collecting = collect(session, (e) => e.some((x) => x.type === 'turn_end'), 180_000)
  await session.send('Reply with exactly SHUT-N and nothing else, where N is 41 plus 1. No tools.', {
    kind: 'orchestrator',
  })
  const before = endOf(await collecting)
  assert.equal(before?.verdict.outcome, 'completed')
  assert.equal(before?.verdict.confidence, 'proven')

  const after = collect(session, () => false, 8000)
  await session.close('graceful')
  const late = await after

  const downgrades = late.filter(
    (e) => e.type === 'turn_end' && e.verdict.outcome === 'process_exited',
  )
  assert.deepEqual(downgrades, [], 'cleanup must not manufacture a process_exited verdict')

  const snap = await session.snapshot()
  assert.equal(snap.turns[0]?.state, 'completed')
  assert.equal(snap.turns[0]?.confidence, 'proven')
})

test('a directory claude has never seen still boots, because the dialog gets answered', { skip }, async (t) => {
  // The condition #108 is about, reproduced the only way it can be: a directory Claude Code has
  // no trust record for. `claude -p` cannot see it -- headless mode never shows the dialog -- so
  // a temp directory and a real pty is the whole experiment. No turn is sent, so it costs no
  // model tokens.
  //
  // ## Why it runs in a throwaway HOME
  //
  // Answering the dialog makes Claude Code write `hasTrustDialogAccepted` into ~/.claude.json,
  // which is the mutation under test -- and a test that leaves one dead entry per run in the
  // operator's global config is a test that vandalises the machine it is proving things about.
  // Editing the entry back out afterwards is worse: ~/.claude.json is a single JSON document
  // that any concurrently running `claude` rewrites in full, so a read-modify-write races every
  // other session the operator has open, and the failure mode is losing THEIR data.
  //
  // So the child gets its own HOME instead, and the mutation lands in a directory this test
  // deletes. It cannot be done with CLAUDE_CONFIG_DIR: `sanitizedCopy` strips every CLAUDE*
  // variable, and rightly -- see `childenv.ts` on CLAUDE_CODE_CHILD_SESSION, whose claim is
  // qualified by MODE and holds in the pty mode this file drives (#238) -- and `assertClean`
  // throws rather than let one through. HOME is on the allowlist, so it is the seam that exists.
  //
  // Authentication survives on macOS because the OAuth credentials are in the Keychain, which is
  // per-user rather than per-HOME. On Linux they are a file under ~/.claude, so it is symlinked
  // into the sandbox: linked and not copied, so no token is ever duplicated into a temp file,
  // and a refresh written through the link lands where it would have anyway.
  const realHome = homedir()
  const realConfig = join(realHome, '.claude.json')
  const digest = () =>
    existsSync(realConfig) ? createHash('sha256').update(readFileSync(realConfig)).digest('hex') : 'absent'
  const before = digest()

  const home = tempDir(t, 'conclave-home')
  // Enough to skip first-run onboarding, and nothing else. Seeding a copy of the operator's real
  // config would work and was rejected: it would put their account details in a temp file.
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }))
  const linuxCreds = join(realHome, '.claude', '.credentials.json')
  if (existsSync(linuxCreds)) {
    mkdirSync(join(home, '.claude'), { recursive: true })
    symlinkSync(linuxCreds, join(home, '.claude', '.credentials.json'))
  }

  const dir = tempDir(t, 'conclave-trust')
  process.env.HOME = home
  let session: ClaudePtyHookAdapter | undefined
  try {
    session = await ClaudePtyHookAdapter.start({ cwd: dir, role: 'implementer' })
    assert.equal(session.isReady, true, 'an untrusted directory must not block SessionStart')
    // The acceptance is reported, and reported with the directory it applied to. Verified on
    // 2.1.232: ready in 2.1s from a directory with no trust record.
    const notice = session.startupNotices.find((n) => n.includes('folder-trust'))
    assert.ok(notice, `the acceptance must be reported: ${JSON.stringify(session.startupNotices)}`)
    assert.ok(notice.includes(dir), 'and must name the directory it accepted')
    assert.match(notice, /does not bypass tool permissions/)

    // The decision was actually RECORDED, and recorded in the sandbox. Claude Code stores it
    // under the realpath, which on macOS is /private/var... for a /var/folders temp directory --
    // so this matches on the leaf rather than on the path we passed in.
    const sandboxed = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')) as {
      projects?: Record<string, { hasTrustDialogAccepted?: boolean }>
    }
    const leaf = dir.split('/').pop()!
    const recorded = Object.entries(sandboxed.projects ?? {}).find(([k]) => k.endsWith(leaf))
    assert.ok(recorded, 'claude must have recorded a trust decision for the directory')
    assert.equal(recorded[1].hasTrustDialogAccepted, true, 'and it must be an ACCEPTANCE')
  } finally {
    process.env.HOME = realHome
    await session?.close('graceful')
    // Swept twice, with a pause. The child's hooks are separate processes that inherited the
    // sandbox HOME, and one still exiting after `close` will happily recreate a directory under
    // it a moment after the first sweep -- observed leaving an empty tree behind exactly once.
    rmSync(home, { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
    await new Promise((r) => setTimeout(r, 1000))
    rmSync(home, { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  }

  // The point of all of the above, asserted rather than assumed: the operator's own config is
  // byte-for-byte what it was. Checked after the sandbox is gone, so a failure here means the
  // isolation leaked rather than that cleanup was skipped.
  assert.equal(digest(), before, 'the real ~/.claude.json must be untouched')
})

test('a boot failure says WHY, not just that SessionStart never came', () => {
  // `claude session did not report SessionStart` named an internal fact and offered nothing.
  // The commonest cause is the folder-trust dialog, which 2.1.224 shows on any directory it
  // has not seen -- including under --dangerously-skip-permissions, which does NOT cover it.
  // Nothing proceeds until it is answered, so no hook fires, and it looks identical from the
  // outside to a broken hook registration.
  //
  // Matched against the pty buffer with escapes stripped, because the raw buffer carries
  // cursor positioning BETWEEN words. The first version of this check matched the raw buffer
  // and therefore never fired at all.
  const ESC = '\u001b'
  const raw =
    `${ESC}[2GQuick${ESC}[8Gsafety${ESC}[15Gcheck:${ESC}[22GIs${ESC}[25Gthis${ESC}[30Ga` +
    `${ESC}[32Gproject${ESC}[40Gyou${ESC}[44Gcreated${ESC}[2G${ESC}[38;2;177;185;249m` +
    `${ESC}[4GYes,${ESC}[12GI${ESC}[14Gtrust${ESC}[20Gthis${ESC}[25Gfolder`

  assert.doesNotMatch(raw, /trust this folder/i, 'not contiguous in the raw buffer')

  const stripped = raw
    .replace(/\u001b\[[0-9;?]*[a-zA-Z]|\u001b[()][A-Z0-9]|\u001b[\]][^\u0007]*\u0007/g, ' ')
    .replace(/\s+/g, ' ')

  assert.match(stripped, /trust this folder/i, 'contiguous only once the escapes are gone')
  assert.match(stripped, /Is this a project you created/i)
})

test('#238 CLAUDE_CODE_CHILD_SESSION suppresses the transcript in PTY mode, and only there', { skip }, async (t) => {
  // The claim `childenv.ts` strips this variable ON, measured rather than restated. It is
  // MODE-DEPENDENT, which is what made it dangerous: under `claude --print` the variable changes
  // nothing, so the obvious two-minute check returns the wrong answer and invites removing a
  // guard that is preventing silent data loss in the mode conclave actually drives (#238).
  //
  // Driven through `PtyProcess` rather than through the adapter, because there is no seam in the
  // adapter to drive it through: `sanitizedCopy` strips this variable from the source and
  // `assertClean` refuses it in `extra`, which is the guard working. The claim is about Claude
  // Code, so this spawns Claude Code.
  //
  // Sandboxed HOME for the same reason as the folder-trust test above: transcripts are what is
  // being counted, and counting them in the operator's real ~/.claude/projects would pollute it
  // and race their own sessions.
  const realHome = homedir()
  const home = tempDir(t, 'conclave-childsession-home')
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }))
  const linuxCreds = join(realHome, '.claude', '.credentials.json')
  if (existsSync(linuxCreds)) {
    mkdirSync(join(home, '.claude'), { recursive: true })
    symlinkSync(linuxCreds, join(home, '.claude', '.credentials.json'))
  }

  // Trust seeded rather than answered. A fresh directory raises the folder-trust dialog, and
  // answering it here would mean reimplementing `folderTrustAction` (#232) inside a test that is
  // about something else -- and getting it subtly wrong would look like this claim failing.
  // Claude Code keys the record on the REALPATH, which on macOS differs from the temp path
  // handed out (/var/folders -> /private/var/folders).
  const cwd = realpathSync(tempDir(t, 'conclave-childsession-cwd'))
  writeFileSync(
    join(home, '.claude.json'),
    JSON.stringify({ hasCompletedOnboarding: true, projects: { [cwd]: { hasTrustDialogAccepted: true } } }),
  )
  const projects = join(home, '.claude', 'projects')
  const transcripts = (): number => {
    if (!existsSync(projects)) return 0
    const found = readdirSync(projects, { recursive: true, encoding: 'utf8' }) as string[]
    return found.filter((f) => f.endsWith('.jsonl')).length
  }

  /** One real turn in a real pty, with the variable forced in or left out. */
  const runOnce = async (withVar: boolean): Promise<{ wrote: number; answered: boolean }> => {
    const before = transcripts()
    const env = sanitizedCopy(process.env as Record<string, string>, {
      extra: { HOME: home },
    }) as Record<string, string>
    // Put back exactly the thing under test, AFTER the guard, which is the only way to get it
    // past `assertClean` -- and the reason this cannot be done through the adapter at all.
    if (withVar) env['CLAUDE_CODE_CHILD_SESSION'] = '1'

    const pty = await PtyProcess.spawn({ file: 'claude', args: [], cwd, env })
    try {
      // The raw-mode marker, not a prompt glyph: `>` appears inside the escape sequences the TUI
      // emits before it is ready, so waiting on it returns instantly and the submit below lands
      // in whatever dialog is on screen. That is how the first version of this test failed.
      assert.ok(await pty.waitForOutput((s) => s.includes('\u001b[?2004h'), 60_000), 'the TUI never came up')
      await new Promise((r) => setTimeout(r, 5_000))
      new InputQueue(pty).submit('Reply with exactly LIVE-238 and nothing else. No tools.')
      // A COMPUTED answer would be better, but this is not testing what it said -- only that a
      // turn ran, so a missing transcript is about persistence and not about a dead child.
      const answered = await pty.waitForOutput((s) => s.includes('LIVE-238'), 120_000)
      // The write is not synchronous with the answer appearing on screen.
      await new Promise((r) => setTimeout(r, 5_000))
      return { wrote: transcripts() - before, answered }
    } finally {
      await pty.terminate({ graceMs: 2_000, killAfterMs: 2_000 }).catch(() => {})
    }
  }

  const without = await runOnce(false)
  assert.ok(without.answered, 'the control turn must run, or this test proves nothing')
  assert.ok(without.wrote >= 1, 'an ordinary pty session writes a transcript')

  const withIt = await runOnce(true)
  assert.ok(withIt.answered, 'the turn must run with the variable set too: persistence is what is suppressed, not the child')
  assert.equal(
    withIt.wrote,
    0,
    'CLAUDE_CODE_CHILD_SESSION no longer suppresses the transcript in pty mode: childenv.ts ' +
      'strips it for a reason that may have expired (#238). Re-measure before removing the guard.',
  )
})

/**
 * One line per event, for the diagnostic record: the sequence IS the finding.
 *
 * The prompt is cut short and the tool input reduced to its name, because what is being read
 * is the SHAPE -- which events, in what order, which turn each belongs to, and whether a
 * `turn_start` called itself unsolicited -- and a full payload would bury that.
 */
function describeEvent(e: AgentEvent): string {
  const key = 'turnKey' in e && e.turnKey ? ` key=${String(e.turnKey)}` : ''
  switch (e.type) {
    case 'turn_start':
      return `turn_start${key} unsolicited=${e.unsolicited === true} prompt=${JSON.stringify(e.prompt.slice(0, 60))}`
    case 'turn_end':
      return `turn_end${key} outcome=${e.verdict.outcome} confidence=${e.verdict.confidence} synthesized=${e.synthesized}`
    case 'tool_use':
      return `tool_use${key} tool=${e.tool}${e.failed ? ' FAILED' : ''}`
    case 'message':
      return `message${key} role=${e.role} text=${JSON.stringify(e.text.slice(0, 60))}`
    default:
      return `${e.type}${key}`
  }
}

test('#436 a ScheduleWakeup the seat schedules for itself arrives as an unsolicited turn_start', { skip }, async (t) => {
  // THE QUESTION. `autonomousLoop` claims Claude Code can dispatch its own next turn, on the
  // evidence of strings in the bundle. Whether that turn reaches THIS adapter, and whether it
  // is classified `unsolicited` (nothing pending, not a raw echo, not a harness block), had not
  // been watched. This boots the adapter exactly as a seat does and has the child schedule a
  // wakeup on itself, then waits for the wakeup to land.
  //
  // COMPUTED TOKEN, and computed only at wake time. The wakeup's prompt is written by the child
  // from this instruction, so if the token were literal here it would sit in the scheduled
  // prompt and in the first turn's own echo, and seeing it would prove nothing about a second
  // turn having run.
  const session = await ClaudePtyHookAdapter.start({ cwd: CWD, role: 'implementer' })
  t.after(() => session.close('graceful'))

  // Reading stops at the second turn_end, and the wakeup turn's ANSWER has to be on the stream by
  // then: a closing message precedes the `turn_end` of the turn it closes (#447). Nothing after
  // that event is collected, and `snapshot()` is deliberately not consulted, so a report that
  // arrives a turn late fails here rather than being found by another road.
  const events: AgentEvent[] = []
  const done = (): boolean => events.filter((e) => e.type === 'turn_end').length >= 2
  const reading = (async () => {
    for await (const e of session.events()) {
      events.push(e)
      if (done()) break
    }
  })()

  await session.send(
    'Use your ScheduleWakeup tool (load it with ToolSearch first if it is deferred) to wake this ' +
      'session again after the minimum delay, 60 seconds. Give it reason "conclave live test" and ' +
      'this prompt, verbatim: "Woken. Reply with WAKE-N and nothing else, where N is 17 times 3. ' +
      'No tools." Do not do anything else, and end this turn as soon as the wakeup is scheduled.',
    { kind: 'orchestrator' },
  )

  // 60 s minimum delay, plus the first turn, plus slack for the wakeup to be dispatched.
  const deadline = Date.now() + 360_000
  while (Date.now() < deadline && !done()) await new Promise((r) => setTimeout(r, 500))
  const sequence = events.map(describeEvent)
  for (const line of sequence) t.diagnostic(line)

  const starts = events.filter((e) => e.type === 'turn_start')
  const scheduled = events.find((e) => e.type === 'tool_use' && e.tool === 'ScheduleWakeup')
  assert.ok(scheduled, `the child never called ScheduleWakeup -- nothing below means anything:\n${sequence.join('\n')}`)
  assert.equal(starts[0]?.unsolicited, undefined, 'the turn we sent is not unsolicited')
  assert.ok(starts.length >= 2, `no second turn_start within 6 minutes of scheduling:\n${sequence.join('\n')}`)
  const woke = starts[1]!
  assert.equal(woke.unsolicited, true, `the wakeup turn was not classified unsolicited:\n${sequence.join('\n')}`)

  // Matched by key to the wakeup's own start, so this is its ending and not some other turn's.
  const endIndex = events.findIndex((e) => e.type === 'turn_end' && e.turnKey === woke.turnKey)
  assert.ok(endIndex >= 0, `the wakeup turn never ended on the stream:\n${sequence.join('\n')}`)
  const end = events[endIndex] as TurnEndEvent
  assert.equal(end.verdict.outcome, 'completed')
  assert.equal(end.verdict.confidence, 'proven', 'the wakeup turn is closed by its own Stop')

  // The turn ran the scheduled work: the token is computed, so only a turn that did the arithmetic
  // can produce it. Placed between the two lifecycle events that carry the wakeup's key, because a
  // `message` cannot be matched by that key itself: it comes from the transcript, which holds no
  // `prompt_id`, and carries the transcript's positional key instead.
  const said = events
    .slice(events.indexOf(woke) + 1, endIndex)
    .flatMap((e) => (e.type === 'message' && e.role === 'assistant' ? [e.text] : []))
  t.diagnostic(`messages within the wakeup turn: ${JSON.stringify(said)}`)
  assert.ok(
    said.some((text) => text.includes(`WAKE-${17 * 3}`)),
    `the computed token was not on the stream before the wakeup turn's turn_end:\n${sequence.join('\n')}`,
  )

  void reading
})
