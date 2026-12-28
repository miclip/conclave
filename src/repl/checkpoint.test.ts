/**
 * The checkpoint at the two operator surfaces: `--checkpoint` at launch and `/checkpoint` in
 * the console (#253).
 *
 *   node --test src/repl/checkpoint.test.ts
 *
 * `src/relay/checkpoint.test.ts` owns the mechanism -- the signal, the halt, the disarm, the
 * refused DONE. This file owns the two ways an operator reaches it, and the two things that go
 * wrong at a front-end rather than in a loop:
 *
 *   - a value that is missing or empty. Refused at both, and refused BEFORE anything is armed,
 *     because a checkpoint with no milestone would brief the advisor with a blank line and then
 *     stop the run at something nobody could state.
 *   - a `/checkpoint` with no run. There is no advisor turn to carry the notice, so a checkpoint
 *     accepted there would sit in a field nothing reads and the operator would find out by
 *     watching the run they started afterwards end on DONE.
 *
 * And the two places it has to be VISIBLE: `/state`, and the status document a driver polls.
 *
 * ## Why the stdin cases are driven through `script()` and not asserted structurally
 *
 * `--operator agent` is a console with a machine typing at it, and the whole of what makes that
 * work is that a command arriving on stdin is the same command as one typed at the prompt --
 * there is no second dispatcher. So the agent-operator claim is tested by writing the line into
 * the input stream, which is exactly what a fifo does, rather than by asserting that some
 * agent-specific branch exists. If `/checkpoint` ever grew one, these would keep passing and
 * they would be right to: the operator got what they typed.
 */

import { strict as assert } from 'node:assert'
import { execFileSync, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { PassThrough, Writable } from 'node:stream'
import test, { type TestContext } from 'node:test'
import type { AgentSession } from '../contract/session.ts'
import { AgentRegistry } from '../registry/registry.ts'
import type { RunPause } from '../relay/run.ts'
import { NO_DEADLINE_CLOCKS } from '../registry/types.ts'
import { FakeRotationSession } from '../rotation/fakeSession.ts'
import { endAfterRunEnded } from '../testkit/afterRun.ts'
import { tempDir } from '../testkit/tempDir.ts'
import { untilText } from '../testkit/untilText.ts'
import { waitFor } from '../testkit/waitFor.ts'
import { resolveSession } from '../workspace/sessionRecord.ts'
import { formatSessionJson } from '../workspace/sessionView.ts'
import { main } from '../../bin/conclave.ts'
import { HELP, runSession, type SessionOptions } from './session.ts'

const CONSOLE_COLUMNS = 100

function repo(t: TestContext): string {
  const dir = tempDir(t, 'conclave-checkpoint-repl')
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('sh', ['-c', 'printf ".conclave/\\n" > .gitignore && printf "export const a = 1\\n" > work.ts'], {
    cwd: dir,
  })
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: dir })
  return dir
}

function registryOf(sessions: Record<string, AgentSession[]>): AgentRegistry {
  const r = new AgentRegistry()
  for (const [agent, queue] of Object.entries(sessions)) {
    const remaining = [...queue]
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

/** Feed lines with a gap, so the run reaches the state each command is about. */
function script(lines: string[], gapMs = 350): PassThrough {
  const s = new PassThrough()
  void (async () => {
    for (const l of lines) {
      await new Promise((r) => setTimeout(r, gapMs))
      s.write(`${l}\n`)
    }
  })()
  return s
}

function collect(): { stream: Writable; text: () => string } {
  const chunks: string[] = []
  const stream = Object.assign(
    new Writable({
      write(c, _e, cb) {
        chunks.push(String(c))
        cb()
      },
    }),
    { columns: CONSOLE_COLUMNS },
  )
  return { stream, text: () => chunks.join('') }
}

/** The status document as a poller reads it, off the record the run actually wrote. */
function status(dir: string): Record<string, unknown> {
  const found = resolveSession(dir)
  assert.ok('session' in found, 'the run must have written a session record')
  return found.session.status as unknown as Record<string, unknown>
}

/** A participant whose turns take long enough for a console to be typed at. */
function slow(id: string, agent: string, replies: string[], ms = 250): FakeRotationSession {
  const s = new FakeRotationSession(id, agent, replies)
  s.delayMs = ms
  return s
}

/** A run this file started, with what its teardown waits on. */
interface Started {
  dir: string
  out: ReturnType<typeof collect>
  input: PassThrough
  running: Promise<number>
  /**
   * What the teardown awaits before the scratch directory may go: `running` unless a test says
   * otherwise. Settable, because a test that awaits `endAfterRunEnded` waits on that instead.
   */
  settled: Promise<unknown>
}

/**
 * Every `runSession` in this file starts here, and the order of the first two lines is the point.
 *
 * `t.after` hooks run in the order they were registered, and `tempDir` registers the directory's
 * removal when it creates it. A teardown registered after `repo(t)` -- which is where this file
 * used to put every one -- therefore ran AFTER the directory was gone, and the run it was ending
 * wrote its status document and run log into nothing: `could not write session status ...
 * ENOENT` on stderr, from runs whose tests were green. Registered first, the run has ended before
 * anything removes the place it writes to.
 *
 * `release` is the test's own way of letting a held run go (a held turn, an `/abort`), run before
 * the input is ended. The teardown does not tolerate what it awaits failing: a run that rejects
 * fails its test here, as it would have in the body.
 */
function startSession(
  t: TestContext,
  launch: Omit<SessionOptions, 'cwd' | 'input' | 'output'>,
  opts: { prepare?: (dir: string) => void; release?: () => void; input?: PassThrough } = {},
): Started {
  let started: Started | undefined
  t.after(async () => {
    if (!started) return
    opts.release?.()
    started.input.end()
    await started.settled
  })
  const dir = repo(t)
  opts.prepare?.(dir)
  const out = collect()
  const input = opts.input ?? new PassThrough()
  const running = runSession({ ...launch, cwd: dir, input, output: out.stream })
  started = { dir, out, input, running, settled: running }
  return started
}

/** Seat worktrees are cut from a commit, so the hook files the console installs must not read as uncommitted work. */
function ignoreHooks(dir: string): void {
  execFileSync('sh', ['-c', 'printf ".conclave/\\n.claude/\\n.codex/\\n" > .gitignore'], { cwd: dir })
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', 'ignore hooks'], { cwd: dir })
}

// ---------------------------------------------------------------------------
// --checkpoint at launch.
// ---------------------------------------------------------------------------

test('--checkpoint arms the first run, and the run stops at the milestone rather than on DONE', async (t) => {
  const { dir, out, input, running } = startSession(t, {
    goal: 'Build the parser.',
    lead: 'codex',
    implementer: 'claude',
    rounds: 4,
    checks: [],
    checkpoint: 'the parser lands',
    registry: registryOf({
      // DONE first, so this also proves the refusal reaches a run armed from the FLAG and not
      // only one armed through the handle -- the two arming paths must not diverge.
      codex: [slow('advisor', 'codex', ['DONE', 'MILESTONE: the parser lands.', 'DONE'])],
      claude: [slow('impl', 'claude', ['ack'])],
    }),
  })
  const afterRun = endAfterRunEnded(running, input, { text: out.text, dir })
  // `/continue` releases the checkpoint pause; the run then ends on the advisor's own DONE,
  // which is the release proved from the outside. Written only once the pause is on screen --
  // see `untilText`.
  await untilText('the checkpoint pause', out.text, /paused operator_checkpoint/)
  input.write('/continue\n')
  const code = await afterRun
  assert.equal(code, 0)

  const text = out.text()
  // The console says what it armed, at launch, before the first turn -- an operator who typed a
  // flag and saw nothing has no way to know whether it was understood.
  assert.match(text, /checkpoint armed: the run stops when the advisor reports/)
  assert.match(text, /paused operator_checkpoint/)

  // And the RECORD says the checkpoint was reached, which is the whole reason the block survives
  // the release: a run that stopped and was let go must not read like one that never stopped.
  const doc = status(dir)
  const checkpoint = doc['checkpoint'] as {
    milestone: string
    state: string
    generation: number
    signalledAt?: number
    continuedAt?: number
  }
  assert.equal(checkpoint.milestone, 'the parser lands')
  assert.equal(checkpoint.generation, 1)
  assert.equal(checkpoint.state, 'continued')
  // BOTH stamps, and they are different facts: the advisor judged the milestone reached, and
  // then the operator accepted it. A document carrying only one of them cannot say which.
  assert.ok(typeof checkpoint.signalledAt === 'number', 'the advisor\'s signal is stamped')
  assert.ok(typeof checkpoint.continuedAt === 'number', 'and so is the operator accepting it')
  // The outcome carries no complaint: this checkpoint WAS reached.
  const outcome = doc['outcome'] as { reason: string; detail?: string } | undefined
  assert.equal(outcome?.reason, 'done')
  assert.doesNotMatch(outcome?.detail ?? '', /NOT reached/)
})

test('a run that ends without the signal says so in its outcome, rather than reading as finished', async (t) => {
  // The advisor never signals and the round budget runs out. Every way a run can end has to say
  // this, and the budget is the one an unattended checkpoint most often meets.
  const { dir, out, input, running } = startSession(
    t,
    {
      goal: 'Build the parser.',
      lead: 'codex',
      implementer: 'claude',
      rounds: 2,
      checks: [],
      checkpoint: 'the parser lands',
      registry: registryOf({
        codex: [new FakeRotationSession('advisor', 'codex', ['Do a thing.', 'Do another.', 'Do a third.'])],
        claude: [new FakeRotationSession('impl', 'claude', ['ack', 'Did it.', 'Did it.', 'Did it.'])],
      }),
    },
    { input: script([]) },
  )
  const code = await endAfterRunEnded(running, input, { text: out.text, dir })
  assert.equal(code, 0)

  const doc = status(dir)
  const outcome = doc['outcome'] as { reason: string; detail?: string } | undefined
  // THE SENTENCE, in the outcome itself. Without it this run's record is indistinguishable from
  // one whose checkpoint was reached and released, and the operator who armed one learns nothing.
  assert.match(
    outcome?.detail ?? '',
    /the operator's checkpoint was NOT reached: they armed "the parser lands"/,
    `the outcome must say the checkpoint never fired: ${JSON.stringify(outcome)}`,
  )
  // The reason is NOT rewritten. A run that spent its budget spent its budget; saying otherwise
  // would be the orchestrator overruling the ceiling that actually ended it.
  assert.equal(outcome?.reason, 'budget')
  // And the block is still there, still `armed`, so a reader has the fact as data too.
  assert.deepEqual(
    { milestone: (doc['checkpoint'] as { milestone: string }).milestone, state: (doc['checkpoint'] as { state: string }).state },
    { milestone: 'the parser lands', state: 'armed' },
  )
})

test('an aborted checkpoint pause keeps the signal, and the run makes no not-reached claim', async (t) => {
  const { dir, out, input, running } = startSession(t, {
    goal: 'Build the parser.',
    lead: 'codex',
    implementer: 'claude',
    rounds: 4,
    checks: [],
    checkpoint: 'the parser lands',
    registry: registryOf({
      codex: [slow('advisor', 'codex', ['MILESTONE: the parser lands.', 'DONE'])],
      claude: [slow('impl', 'claude', ['ack'])],
    }),
  })
  const afterRun = endAfterRunEnded(running, input, { text: out.text, dir })
  // ABORTED at the checkpoint's own pause. The advisor signalled and the operator ended the run
  // instead of accepting it -- which is not the same decision as continuing, and must not be
  // recorded as one.
  await untilText('the checkpoint pause', out.text, /paused operator_checkpoint/)
  input.write('/abort I want to look at this myself\n')
  const code = await afterRun
  assert.equal(code, 0)

  const doc = status(dir)
  // SIGNALLED, not armed. The advisor DID report the milestone; the operator ended the run
  // rather than accepting it, which is a different thing from the milestone never arriving --
  // and it is the ordinary use of a checkpoint, so getting it wrong misreports the common case.
  assert.equal((doc['checkpoint'] as { state: string }).state, 'signalled', 'an abort accepts nothing')
  assert.ok(typeof (doc['checkpoint'] as { signalledAt?: number }).signalledAt === 'number')
  assert.doesNotMatch(
    (doc['outcome'] as { detail?: string } | undefined)?.detail ?? '',
    /NOT reached/,
    'a signalled milestone WAS reached; only a run that ended with nothing signalled may say otherwise',
  )
})

test('a session with no checkpoint produces the document it always produced', async (t) => {
  const { dir, out, input, running } = startSession(
    t,
    {
      goal: 'Keep the work moving.',
      lead: 'codex',
      implementer: 'claude',
      rounds: 3,
      checks: [],
      registry: registryOf({
        codex: [new FakeRotationSession('advisor', 'codex', ['Do it.', 'DONE'])],
        claude: [new FakeRotationSession('impl', 'claude', ['ack', 'Did it.'])],
      }),
    },
    { input: script([]) },
  )
  const code = await endAfterRunEnded(running, input, { text: out.text, dir })
  assert.equal(code, 0)
  const doc = status(dir)
  // ABSENT, not a record saying nothing. A machine reader asks whether the key is there, and a
  // block claiming `state: 'none'` on every run that never armed one would make the question
  // unanswerable in the direction that matters.
  assert.ok(!('checkpoint' in doc), `a run with no checkpoint must carry no checkpoint key: ${Object.keys(doc)}`)
  assert.ok(!('checkpointHistory' in doc), `nor a history of none: ${Object.keys(doc)}`)
  assert.doesNotMatch((doc['outcome'] as { detail?: string } | undefined)?.detail ?? '', /checkpoint/)
  // The console says nothing about one either. Matched on the LINES a checkpoint would produce
  // rather than on the bare word: the scratch directory this run works in has `checkpoint` in
  // its name, so a bare /checkpoint/ over the transcript passes or fails on the tempdir prefix
  // and not on the behaviour -- which is a test that reads like it is asserting something.
  assert.doesNotMatch(out.text(), /checkpoint armed/)
  assert.doesNotMatch(out.text(), /checkpoint: /)
})

// ---------------------------------------------------------------------------
// /checkpoint at the console, which is also how an agent operator arms one.
// ---------------------------------------------------------------------------

test('/checkpoint arms a run already going, and its DONE is then refused', async (t) => {
  const { dir, out, input, running } = startSession(t, {
    goal: 'Build the parser.',
    lead: 'codex',
    implementer: 'claude',
    rounds: 5,
    checks: [],
    registry: registryOf({
      codex: [slow('advisor', 'codex', ['Write the parser.', 'DONE', 'MILESTONE: the parser lands.', 'DONE'])],
      claude: [slow('impl', 'claude', ['ack', 'Wrote it.'])],
    }),
  })
  const afterRun = endAfterRunEnded(running, input, { text: out.text, dir })
  // Written into the input stream, which is what `--operator agent` does through a fifo: one
  // line, one command, and no second dispatcher between the two spellings. Armed once the run is
  // demonstrably going, which is the case this covers.
  await untilText('the run to be going', out.text, /advisor → implementer/)
  input.write('/checkpoint the parser lands\n')
  await untilText('the checkpoint pause', out.text, /paused operator_checkpoint/)
  input.write('/continue\n')
  const code = await afterRun
  assert.equal(code, 0)

  const text = out.text()
  assert.match(text, /checkpoint armed: the run stops when the advisor reports/)
  // The advisor's DONE landed AFTER the arming and did not end the run: the pause it reached is
  // the checkpoint's.
  assert.match(text, /paused operator_checkpoint/)
  assert.equal((status(dir)['checkpoint'] as { state: string }).state, 'continued')
})

test('/checkpoint with no milestone is refused, and nothing is armed', async (t) => {
  const { dir, out, input, running } = startSession(t, {
    goal: 'Keep the work moving.',
    lead: 'codex',
    implementer: 'claude',
    rounds: 4,
    checks: [],
    registry: registryOf({
      // The advisor's DONE must still end the run. That is the assertion: a refused
      // `/checkpoint` has to leave the run exactly as it found it, and a half-armed checkpoint
      // would show up here as a run that would not finish.
      codex: [slow('advisor', 'codex', ['Do it.', 'DONE'])],
      claude: [slow('impl', 'claude', ['ack', 'Did it.'])],
    }),
  })
  const afterRun = endAfterRunEnded(running, input, { text: out.text, dir })
  await untilText('the run to be going', out.text, /advisor → implementer/)
  input.write('/checkpoint\n')
  input.write('/checkpoint    \n')
  // The handle's wording: the console has no check of its own to answer first (#470).
  await untilText('the refusal', out.text, /a checkpoint needs a milestone stated/)
  // And it shows what one looks like, so the operator refused can type one rather than guess.
  assert.match(out.text(), /e\.g\. "the parser lands and its tests pass"/)
  const code = await afterRun
  assert.equal(code, 0)
  assert.ok(!('checkpoint' in status(dir)), 'a refused /checkpoint arms nothing')
  assert.equal((status(dir)['outcome'] as { reason: string }).reason, 'done')
})

test('/checkpoint with no run is refused, and says how to arm one before a run', async (t) => {
  // No goal, so the console waits and there is no run to stop. A checkpoint accepted here would
  // sit in a field nothing reads: the advisor learns about one from a notice on its next prompt,
  // and with no run there is no prompt.
  const { out, running } = startSession(
    t,
    {
      lead: 'codex',
      implementer: 'claude',
      rounds: 3,
      checks: [],
      registry: registryOf({
        codex: [slow('advisor', 'codex', ['Do it.', 'DONE'])],
        claude: [slow('impl', 'claude', ['ack', 'Did it.'])],
      }),
    },
    { input: script(['/checkpoint the parser lands', '/exit']) },
  )
  const code = await running
  assert.equal(code, 0)
  const text = out.text()
  assert.match(text, /nothing is running/)
  // NAMING THE ALTERNATIVE, which is the part worth pinning: `--checkpoint` is not reachable from
  // this prompt, and an operator refused without being told where to go types it again.
  assert.match(text, /--checkpoint <milestone>/)
})

test('a second /checkpoint replaces the first, and says which it replaced', async (t) => {
  const { dir, out, input, running } = startSession(t, {
    goal: 'Build the parser.',
    lead: 'codex',
    implementer: 'claude',
    rounds: 6,
    checks: [],
    checkpoint: 'the parser lands',
    registry: registryOf({
      codex: [slow('advisor', 'codex', ['Write it.', 'MILESTONE: the tests pass.', 'DONE'])],
      claude: [slow('impl', 'claude', ['ack', 'Wrote it.'])],
    }),
  })
  const afterRun = endAfterRunEnded(running, input, { text: out.text, dir })
  await untilText('the run to be going', out.text, /advisor → implementer/)
  input.write('/checkpoint the tests pass\n')
  await untilText('the checkpoint pause', out.text, /paused operator_checkpoint/)
  input.write('/continue\n')
  const code = await afterRun
  assert.equal(code, 0)
  // Two armed checkpoints would need an order and a single MILESTONE: reply names neither, so
  // the second displaces the first -- and an operator not told that has a milestone they believe
  // is still armed and is not.
  assert.match(out.text(), /replaced the armed checkpoint: the parser lands/)
  assert.equal((status(dir)['checkpoint'] as { milestone: string }).milestone, 'the tests pass')
})

// The console path #497 was found on: a checkpoint replaced at its own pause, then continued.
// What the advisor is TOLD next is the whole of what it knows is armed, so this reads the prompt
// the fake advisor actually received rather than anything the console printed.
test('/checkpoint at a checkpoint pause, then /continue, tells the advisor the new one is armed (#497)', async (t) => {
  const advisor = slow('advisor', 'codex', ['MILESTONE: the parser lands.', 'Write the docs.', 'MILESTONE: the docs land.'])
  const { dir, out, input, running } = startSession(t, {
    goal: 'Build the parser.',
    lead: 'codex',
    implementer: 'claude',
    rounds: 6,
    checks: [],
    checkpoint: 'the parser lands',
    registry: registryOf({ codex: [advisor], claude: [slow('impl', 'claude', ['ack', 'Wrote them.'])] }),
  })
  const afterRun = endAfterRunEnded(running, input, { text: out.text, dir })
  await untilText('the first checkpoint pause', out.text, /paused operator_checkpoint/)
  const before = advisor.received.length
  input.write('/checkpoint the docs land\n')
  await untilText('the replacement', out.text, /replaced the signalled checkpoint: the parser lands/)
  const pauses = () => (out.text().match(/paused operator_checkpoint/g) ?? []).length
  input.write('/continue\n')
  await untilText('the second checkpoint pause', out.text, /paused operator_checkpoint[\s\S]*paused operator_checkpoint/)
  assert.equal(pauses(), 2, `the run stops again at the docs checkpoint: ${out.text()}`)
  input.write('/abort\n')
  await afterRun

  const next = advisor.received[before] ?? ''
  const shown = `the advisor's next prompt after /continue was:\n${next}`
  assert.match(next, /checkpoint "the docs land" is armed now/, `it names the docs checkpoint as armed; ${shown}`)
  assert.ok(!next.includes('there is no checkpoint armed'), `it does not deny it; ${shown}`)
  assert.ok(!next.includes('DONE ends the run again'), `it does not promise DONE ends the run; ${shown}`)
  const briefings = advisor.received.join('\n').split('THE OPERATOR HAS SET A CHECKPOINT ON THIS RUN. It is:\n\n  the docs land').length - 1
  assert.ok(next.includes('THE OPERATOR HAS SET A CHECKPOINT ON THIS RUN. It is:\n\n  the docs land'), `it carries the briefing; ${shown}`)
  assert.equal(briefings, 1, `the briefing reaches the advisor exactly once: ${JSON.stringify(advisor.received)}`)
})

// ---------------------------------------------------------------------------
// Visibility.
// ---------------------------------------------------------------------------

test('/state reads armed, then signalled, then continued — three states, never one for another', async (t) => {
  const { dir, out, input, running } = startSession(t, {
    goal: 'Build the parser.',
    lead: 'codex',
    implementer: 'claude',
    rounds: 5,
    checks: [],
    checkpoint: 'the parser lands',
    registry: registryOf({
      // A THIRD instruction after the release, and it is what the second /state waits for. The
      // obvious wait -- "the run is going again" -- is satisfied by text the FIRST turn already
      // put on screen, so it returns instantly and the /state races the resume. The marker has
      // to be something that cannot exist until the loop has gone past the checkpoint.
      codex: [slow('advisor', 'codex', ['Write it.', 'MILESTONE: the parser lands.', 'Now the tests.', 'DONE'])],
      claude: [slow('impl', 'claude', ['ack', 'Wrote it.', 'Wrote the tests.'])],
    }),
  })
  const afterRun = endAfterRunEnded(running, input, { text: out.text, dir })
  // THE ARMED READING FIRST, before the advisor has signalled anything. Without this the
  // `armed` arm of the renderer is never exercised, and a mutation that deleted it would prove
  // nothing -- which is the same "test that could not fail" this file exists to avoid.
  await untilText('the first instruction to be dispatched', out.text, /Write it\./)
  input.write('/state\n')
  await untilText('the armed reading', out.text, /armed; DONE will not end this run/)

  await untilText('the checkpoint pause', out.text, /paused operator_checkpoint/)
  input.write('/state\n')
  // The SIGNALLED reading: at this pause the advisor has reported and the operator has not
  // answered. Waiting for the `armed` line here would wait forever, which is the point -- the
  // two are different states and the console no longer prints one for the other.
  await untilText('the signalled reading', out.text, /the advisor says this is reached/)
  input.write('/continue\n')
  await untilText('the run to get past the checkpoint', out.text, /Now the tests\./)
  input.write('/state\n')
  await untilText('the continued reading', out.text, /continued; nothing is armed now/)
  const code = await afterRun
  assert.equal(code, 0)
  const text = out.text()
  // BOTH readings, because they answer different questions an operator asks at this command:
  // "will this stop" before, and "did it stop and did I let it go" after. A line that appeared
  // only while armed would leave the second unanswered on exactly the run that had one.
  // THREE readings, and the middle one is the point. At the pause the advisor has signalled and
  // the operator has not answered; before it, nothing had been reported at all. A console that
  // showed the same line for both would tell an operator sitting at a decision point that
  // nothing had happened yet.
  const armedAt = text.indexOf('armed; DONE will not end this run')
  const signalled = text.indexOf('the advisor says this is reached')
  const continued = text.indexOf('continued; nothing is armed now')
  assert.ok(armedAt >= 0, `/state must name an armed checkpoint before anything signals it: ${text}`)
  assert.ok(signalled > armedAt, `/state must say the advisor has signalled: ${text}`)
  assert.ok(continued > signalled, `/state must say so once it is spent: ${text}`)
})

test('--checkpoint arms the FIRST run only, not every run the console later starts', async (t) => {
  // TWO runs, on one held input (#485). This test used to drive ONE: a piped console ended with
  // its first run, so the second run its name is about never started, and making every run
  // re-arm the launch checkpoint left it green. Since #472 a piped console outlives its run, so
  // the second goal is typed into the same session, as an operator at a terminal would type it.
  const s = startSession(t, {
    // No goal, so BOTH runs are started by typing one -- which is the shape that exposes this.
    // A console outlives its runs, and a flag typed once at launch is a statement about the run
    // it launched rather than a standing policy over everything the operator does afterwards.
    lead: 'codex',
    implementer: 'claude',
    rounds: 4,
    checks: [],
    checkpoint: 'the parser lands',
    registry: registryOf({
      codex: [slow('advisor', 'codex', ['MILESTONE: the parser lands.', 'DONE', 'Wire it up.', 'DONE'])],
      claude: [slow('impl', 'claude', ['ack', 'Wired.'])],
    }),
  })
  const { dir, out, input, running } = s
  const finished = endAfterRunEnded(running, input, { text: out.text, dir, runs: 2 })
  // Whatever an assertion below does, the session is not left holding its input open.
  s.settled = finished.catch(() => {})
  const armings = () => (out.text().match(/checkpoint armed: the run stops/g) ?? []).length
  const summaries = () => (out.text().match(/run ended: /g) ?? []).length

  await untilText('the console to be up', out.text, /type one to start/)
  input.write('Build the parser.\n')
  await untilText('the checkpoint pause', out.text, /paused operator_checkpoint/)
  input.write('/continue\n')
  await untilText('the first run to end', out.text, /run ended: done/)
  assert.equal(armings(), 1, 'the launch flag armed the first run')

  input.write('Wire the parser into the CLI.\n')
  // Read the count once the second run has visibly started -- it announces an arming the moment
  // it makes one -- or ended, whichever comes first. Asserting before awaiting the end is what
  // makes a re-arming fail HERE, as a second arming, rather than as a run that cannot finish
  // because its DONE is refused.
  await waitFor(() => armings() >= 2 || summaries() >= 2, {
    within: 10_000,
    describe: 'the second run to arm a checkpoint or to end',
  })
  // ARMED EXACTLY ONCE. The console announces an arming when it makes one, so a second
  // announcement is a second arming -- and a second run silently holding the first run's
  // milestone would refuse its DONE for work that milestone was never about.
  assert.equal(armings(), 1, `the launch flag arms one run, not the second: ${armings()} armings`)

  assert.equal(await finished, 0)
  // And the second run genuinely ran to its own ending, unarmed: its DONE was accepted.
  const found = resolveSession(dir)
  assert.ok('session' in found, 'the session recorded itself')
  const ends = readFileSync(found.session.status.eventsPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((e) => e['type'] === 'run_end')
  assert.deepEqual(
    ends.map((e) => e['reason']),
    ['done', 'done'],
    'two runs in one session, the second ending on its DONE',
  )
})

/**
 * `main([...])` for the argv-level cases, with stdin already ended.
 *
 * The refusals below happen ABOVE anything that starts a run, so nothing needs to be scripted --
 * and the ended stdin means a regression that got past the refusal finishes instead of hanging
 * the suite, which is how `src/relay/goalFile.test.ts` drives the same surface.
 */
async function cli(dir: string, argv: string[]): Promise<{ code: number; text: string }> {
  const said: string[] = []
  let written = ''
  const beforeCwd = process.cwd()
  const [log, error] = [console.log, console.error]
  console.log = (...a: unknown[]) => void said.push(a.map(String).join(' '))
  console.error = (...a: unknown[]) => void said.push(a.map(String).join(' '))
  try {
    process.chdir(dir)
    const code = await main([...argv], {
      registry: registryOf({
        codex: [new FakeRotationSession('advisor', 'codex', ['DONE'])],
        claude: [new FakeRotationSession('impl', 'claude', ['ack'])],
      }),
      input: (() => {
        const s = new PassThrough()
        s.end()
        return s
      })(),
      output: new Writable({
        write(chunk, _e, cb) {
          written += String(chunk)
          cb()
        },
      }),
    })
    return { code, text: `${said.join('\n')}\n${written}` }
  } finally {
    process.chdir(beforeCwd)
    console.log = log
    console.error = error
  }
}

test('session --checkpoint with an empty value is refused, and nothing starts', async (t) => {
  const dir = repo(t)
  // `--checkpoint ""` typed on purpose. `flagReader` cannot catch this one -- the value is
  // present, it is just empty -- so the refusal has to be the command's own, and it has to
  // happen before a run is started: a checkpoint with no milestone would brief the advisor with
  // a blank line and then stop the run at something nobody could state.
  const empty = await cli(dir, ['session', 'Build the parser.', '--checkpoint', '', '--dry-run'])
  assert.equal(empty.code, 2, 'an empty milestone is refused')
  assert.match(empty.text, /--checkpoint needs a milestone/)
})

test('session --checkpoint without a value is refused by the shared reader, naming the flag', async (t) => {
  const dir = repo(t)
  // The OTHER shape, and a different mechanism: the value went missing entirely, which
  // `flagReader` refuses over the whole argv before the command reads anything. Both are pinned
  // because they are refused in different places and only one of them is this file's code.
  const bare = await cli(dir, ['session', 'Build the parser.', '--checkpoint', '--dry-run'])
  assert.equal(bare.code, 1, 'session must refuse --checkpoint without a value')
  assert.match(bare.text, /--checkpoint was given without a value/)
  // And it is a flag the command TAKES: the refusal is about the value, not about a flag nobody
  // declared, which is what an undeclared flag would produce instead (#172).
  assert.doesNotMatch(bare.text, /--checkpoint is not a flag this command takes/)
})

test('relay refuses --checkpoint outright, because it cannot hold the pause one arms', async (t) => {
  const dir = repo(t)
  // The declared divergence, asserted as behaviour rather than only as a DECLARED entry. relay
  // escalates and ENDS the run at every pause, so a checkpoint there would stop the run it was
  // meant to interrupt with nobody able to release it. Refused by name, as any undeclared flag
  // is, rather than accepted and ignored (#172).
  const ran = await cli(dir, ['relay', 'Build the parser.', '--checkpoint', 'the parser lands', '--dry-run'])
  assert.notEqual(ran.code, 0, 'relay must not accept --checkpoint')
  assert.match(ran.text, /--checkpoint/)
})

test('the help describes the checkpoint as one-shot and as refusing DONE', async (t) => {
  // Asserted on the string the console actually writes, for the reason `/rotate [reason]` is:
  // help that documents a rule the console does not follow is worse than no help, and the two
  // properties an operator would otherwise be surprised by are exactly these.
  assert.match(HELP, /\/checkpoint <milestone>/)
  assert.match(HELP, /DONE will not end the run/)
  assert.match(HELP, /One shot/)
  void t
})

// ---------------------------------------------------------------------------
// What the console does WHILE an answer to the checkpoint pause is taking effect (#464).
//
// 'an aborted checkpoint pause keeps the signal' above reads the record after the run is over,
// with participants that finish at once. Both halves hid #464: the operator's trouble was what
// the console said, and what the status document said, between the abort and the end.
// ---------------------------------------------------------------------------

const DRAINED_REPORT = 'The docs are rewritten.'

/**
 * A two-seat run stopped at its checkpoint with the second seat still inside a turn.
 *
 * Two seats because that is what makes this teardown slow: an abort waits for turns in flight,
 * and at one seat nothing is in flight when the advisor signals. `holdTurn` rather than a large
 * `delayMs`, so teardown lasts exactly until `releaseTurn()` and no assertion races a timer.
 */
async function pausedWithASeatInFlight(t: TestContext) {
  const held = slow('beta', 'beta', ['ack', DRAINED_REPORT, 'NONE'])
  // Turn 0 is the briefing, so 1 is the first turn that does work.
  held.holdTurn = 1
  const { dir, out, input, running } = startSession(t, {
    goal: 'Build the parser.',
    lead: 'codex',
    implementer: 'alpha',
    implementers: [
      { agent: 'alpha', args: [] },
      { agent: 'beta', args: [] },
    ],
    rounds: 6,
    checks: [],
    checkpoint: 'the parser lands',
    registry: registryOf({
      codex: [
        slow('advisor', 'codex', [
          '@seat implementer: Write the parser.\n@seat implementer-2: Rewrite the docs.',
          'MILESTONE: the parser lands.',
          'DONE',
          'DONE',
        ]),
      ],
      alpha: [slow('alpha', 'alpha', ['ack', 'Wrote it.', 'NONE'])],
      beta: [held],
    }),
  }, {
    prepare: ignoreHooks,
    // A failed assertion must not leave the run parked behind the gate, which would hang the suite
    // in place of reporting the failure.
    release: () => {
      if (held.holding) held.releaseTurn()
    },
  })
  await untilText('the checkpoint pause', out.text, /paused operator_checkpoint/)
  assert.ok(held.holding, 'the second seat must still be in its turn, or teardown is not slow')
  return { dir, out, input, held, running }
}

/**
 * Write one command and return what the console said in answer to it.
 *
 * `/help` is the barrier. Lines are handled in order and `/help` always prints, so once it has,
 * the command before it was read and has run as far as its first real wait. That makes "it said
 * nothing" an observation; a timeout could only say that nothing had been said yet.
 */
async function answerTo(command: string, out: { text: () => string }, input: PassThrough): Promise<string> {
  const from = out.text().length
  input.write(`${command}\n/help\n`)
  await untilText(`/help to answer after ${command}`, () => out.text().slice(from), /\/checkpoint <milestone>/)
  const said = out.text().slice(from)
  return said.slice(0, said.indexOf(HELP))
}

test('/abort at a checkpoint is acknowledged before its teardown finishes (#464)', async (t) => {
  const { out, input, held } = await pausedWithASeatInFlight(t)
  const said = await answerTo('/abort', out, input)
  assert.ok(held.holding, 'teardown must still be waiting, or this says nothing about when')
  assert.match(said, /abort|ending|stopping/i, `/abort must say it was accepted; it said ${JSON.stringify(said)}`)
  assert.match(said, /may take a while/, 'and that the wait can be long, so it does not read as a hang')
})

test('/abort does not give the prompt back to a piped operator until teardown is over (#464)', async (t) => {
  const { out, input, held } = await pausedWithASeatInFlight(t)
  // The prompt is written when a command's handler returns, so on a pipe it is what says the
  // command is finished. Counted over the command and the `/help` that follows it.
  const promptsAfter = async (command: string): Promise<number> => {
    const from = out.text().length
    await answerTo(command, out, input)
    return out.text().slice(from).replace(HELP, '').split('›').length - 1
  }
  // The control: a command that finishes at once gives one prompt, and `/help` gives the other.
  assert.equal(await promptsAfter('/queue'), 2, 'a finished command must be visible as a prompt')
  assert.equal(await promptsAfter('/abort'), 1, 'only /help has finished; /abort is still waiting')
  assert.ok(held.holding, 'teardown must still be waiting, or the prompt was due')
})

test('after /abort, the pause commands say the pause was resolved and the run is ending (#464)', async (t) => {
  const { out, input, held } = await pausedWithASeatInFlight(t)
  await answerTo('/abort', out, input)
  for (const command of ['/continue', '/wait', '/rotate', '/pause']) {
    const said = await answerTo(command, out, input)
    assert.match(said, /that pause was already resolved by \/abort, and the run is ending/, command)
  }
  assert.match(await answerTo('/abort', out, input), /already aborting/)
  assert.ok(held.holding, 'the run must still be ending throughout')
})

test('/checkpoint after /abort is refused, and the signalled checkpoint stays in the record (#470)', async (t) => {
  const { dir, out, input, held, running } = await pausedWithASeatInFlight(t)
  await answerTo('/abort', out, input)
  const said = await answerTo('/checkpoint the docs land', out, input)
  assert.ok(held.holding, 'the run must still be ending, or this is the ended-run refusal')
  assert.match(said, /\/abort was accepted and the run is ending, so no checkpoint can now be reached/)
  // Each line arming prints, separately: any one of them is a promise this run cannot keep.
  assert.doesNotMatch(said, /replaced the (armed|signalled) checkpoint/)
  assert.doesNotMatch(said, /checkpoint armed/)
  assert.doesNotMatch(said, /DONE will not end the run/)

  held.releaseTurn()
  await untilText('the run to end', out.text, /run ended: /)
  input.end()
  assert.equal(await running, 0)
  // The record, which outlives the console: still the checkpoint the advisor signalled.
  const checkpoint = status(dir)['checkpoint'] as {
    milestone: string
    state: string
    generation: number
    signalledAt?: number
  }
  assert.equal(checkpoint.generation, 1)
  assert.equal(checkpoint.milestone, 'the parser lands')
  assert.equal(checkpoint.state, 'signalled')
  assert.equal(typeof checkpoint.signalledAt, 'number')
})

test('a bare /checkpoint after /abort says the run is ending, not how to arm one (#470)', async (t) => {
  // Two refusals apply, and the ending has to win: asking for a milestone invites the operator to
  // type one, and no milestone can be armed on this run.
  const { out, input, held } = await pausedWithASeatInFlight(t)
  await answerTo('/abort', out, input)
  const said = await answerTo('/checkpoint', out, input)
  assert.ok(held.holding, 'the run must still be ending, or this is the ended-run refusal')
  assert.match(said, /\/abort was accepted and the run is ending, so no checkpoint can now be reached/)
  assert.doesNotMatch(said, /milestone|e\.g\./)
})

test('a message typed after /abort is refused, not promised at a next exchange that will not come (#498)', async (t) => {
  // The implementers have no next exchange once an abort is accepted, and the advisor's one more
  // exchange (the held seat's report) is not acted on. So every addressing form is refused, and
  // nothing joins the queue: `/queue` prints `relay.pending()` verbatim, so it is the console's
  // reading of the relay's queue.
  const { out, input, held } = await pausedWithASeatInFlight(t)
  const queueBefore = await answerTo('/queue', out, input)
  await answerTo('/abort', out, input)
  // `abort()` releases the pause before it returns its promise, so a bare line typed now is NOT
  // a pause answer: it cannot take `answerPause` and say it is resuming. Pinned, so a change that
  // left the pause open across the drain shows up here instead of as a second promise.
  assert.match(await answerTo('/state', out, input), /run: running\n/, 'the pause must be released by /abort')
  const answers: Record<string, string> = {}
  for (const line of ['>both keep the public API as it is', 'plain words', '>advisor hello advisor']) {
    answers[line] = await answerTo(line, out, input)
  }
  const queueAfter = await answerTo('/queue', out, input)
  assert.ok(held.holding, 'the run must still be ending throughout, or this is the ended-run case')
  const shown = JSON.stringify(answers, null, 2)
  for (const [line, said] of Object.entries(answers)) {
    assert.doesNotMatch(said, /queued for|at the next exchange/, `${line} was promised a delivery:\n${shown}`)
    assert.match(said, /\/abort was accepted and the run is ending, so nothing was queued/, `${line} must be refused:\n${shown}`)
    assert.doesNotMatch(said, /delivered, and resuming/, `${line} must not be taken as a pause answer:\n${shown}`)
  }
  assert.equal(queueAfter, queueBefore, 'nothing typed after /abort may join the queue')
})

test('/checkpoint at a checkpoint pause says it replaced a signalled one, not an armed one (#470)', async (t) => {
  // No abort: the advisor has reported the first checkpoint and the operator, still looking at
  // that pause, arms the next one. Nothing about it is ending, so the arming is legitimate.
  const { out, input } = await pausedWithASeatInFlight(t)
  const lines = (await answerTo('/checkpoint the docs land', out, input)).split('\n')
  assert.ok(lines.includes('  replaced the signalled checkpoint: the parser lands'), JSON.stringify(lines))
  await answerTo('/abort', out, input)
})

test('with no pause open, the pause commands do not claim one was resolved (#464)', async (t) => {
  const impl = slow('impl', 'claude', ['ack', 'Wrote it.', 'NONE'])
  impl.holdTurn = 1
  const { out, input } = startSession(t, {
    goal: 'Build the parser.',
    lead: 'codex',
    implementer: 'claude',
    rounds: 4,
    checks: [],
    registry: registryOf({
      codex: [slow('advisor', 'codex', ['Write the parser.', 'DONE', 'DONE'])],
      claude: [impl],
    }),
  }, {
    release: () => {
      if (impl.holding) impl.releaseTurn()
    },
  })
  await waitFor(() => impl.holding, { within: 10_000, describe: 'the implementer to be in its turn' })
  for (const command of ['/continue', '/wait']) {
    const said = await answerTo(command, out, input)
    assert.match(said, /no pause is open \(running\)/, command)
    assert.doesNotMatch(said, /ending/, command)
  }
  // Aborted with no pause in front of the operator: the run IS ending, and there was no pause.
  await answerTo('/abort', out, input)
  const said = await answerTo('/continue', out, input)
  assert.match(said, /no pause is open, and the run is ending/)
})

test("an abort note lapses with its run: the next run's pause commands describe that run (#464, #472)", async (t) => {
  // The note `/abort` leaves (`ending`) is matched to its run by HANDLE IDENTITY, so a second run
  // starts without it. That guard was unreachable until #472: a piped console ended with its first
  // run, so there was never a second run for a stale note to misdescribe, and dropping the
  // identity match left every test green. Here the first run is aborted, a second goal is typed
  // into the same session, and while the second run is working the pause commands must say what
  // IT is doing -- running, with no pause -- not that "the run is ending" because the first one did.
  const impl = slow('impl', 'claude', ['ack', 'Wrote it.', 'ack', 'Wired it.', 'NONE'])
  impl.holdTurn = 1
  const s = startSession(t, {
    goal: 'Build the parser.',
    lead: 'codex',
    implementer: 'claude',
    rounds: 4,
    checks: [],
    registry: registryOf({
      codex: [slow('advisor', 'codex', ['Write the parser.', 'DONE', 'Wire it up.', 'DONE', 'DONE'])],
      claude: [impl],
    }),
  }, {
    release: () => {
      if (impl.holding) impl.releaseTurn()
    },
  })
  const { dir, out, input, running } = s
  const finished = endAfterRunEnded(running, input, { text: out.text, dir, runs: 2 })
  s.settled = finished.catch(() => {})

  // RUN ONE: aborted with no pause open, which leaves the note behind.
  await waitFor(() => impl.holding, { within: 10_000, describe: 'the implementer to be in its first-run turn' })
  await answerTo('/abort', out, input)
  // The precondition, observed: the note exists and describes the run it belongs to.
  assert.match(await answerTo('/continue', out, input), /no pause is open, and the run is ending/)
  impl.releaseTurn()
  await untilText('the first run to end', out.text, /run ended: /)

  // RUN TWO, in the same session, held mid-turn so it is visibly working.
  impl.holdTurn = impl.received.length
  input.write('Wire the parser into the CLI.\n')
  await waitFor(() => impl.holding, { within: 10_000, describe: 'the implementer to be in a second-run turn' })
  for (const command of ['/continue', '/wait']) {
    const said = await answerTo(command, out, input)
    assert.match(said, /no pause is open \(running\)/, `${command} describes the second run: ${JSON.stringify(said)}`)
    assert.doesNotMatch(said, /ending/, `${command} must not carry the first run's abort note: ${JSON.stringify(said)}`)
  }

  // And the second run ends on its own terms, so the session closes cleanly after both.
  await answerTo('/abort', out, input)
  impl.releaseTurn()
  assert.equal(await finished, 0)
})

test('after /abort mid-turn, the next goal typed into the session is instructed and ends done (#499)', async (t) => {
  // The issue's reproduction, taken past the point the test above stops at. That test aborts its
  // second run in a held turn, so it never reaches the loop's stop check, and the abort's
  // never-cleared flag ended the second run there as `stopped` before anything was dispatched.
  // This one lets the second run go: it must reach the implementer, end `done`, and say so both
  // on the screen and in the status document a poller reads off disk.
  const impl = slow('impl', 'claude', ['ack', 'Wrote it.', 'ack', 'Wired it.', 'NONE', 'NONE'])
  impl.holdTurn = 1
  const s = startSession(t, {
    goal: 'Build the parser.',
    lead: 'codex',
    implementer: 'claude',
    rounds: 4,
    checks: [],
    registry: registryOf({
      // The second reply answers the report the aborted turn still delivers as it drains.
      codex: [slow('advisor', 'codex', ['Write the parser.', 'Noted.', 'Wire it up.', 'DONE', 'DONE'])],
      claude: [impl],
    }),
  }, {
    release: () => {
      if (impl.holding) impl.releaseTurn()
    },
  })
  const { dir, out, input, running } = s
  s.settled = running.catch(() => {})

  // RUN ONE: aborted while the implementer is in its instructed turn, then let the turn finish.
  await waitFor(() => impl.holding, { within: 10_000, describe: 'the implementer to be in its first-run turn' })
  await answerTo('/abort', out, input)
  impl.releaseTurn()
  await untilText('the first run to end', out.text, /run ended: stopped/)
  await untilText('the offer of a next goal', out.text, /the session stays open for the next goal/)

  // RUN TWO: typed into the same session, and allowed to finish.
  const from = out.text().length
  const finished = endAfterRunEnded(running, input, { text: out.text, dir })
  input.write('Wire the parser into the CLI.\n')
  assert.equal(await finished, 0)
  const second = out.text().slice(from)
  assert.deepEqual(
    {
      ended: second.match(/run ended: (\S+)/)?.[1],
      instructed: impl.received.some((m) => m.includes('Wire it up.')),
      outcome: (status(dir)['outcome'] as { reason?: string } | undefined)?.reason,
    },
    { ended: 'done', instructed: true, outcome: 'done' },
    `the second run must be instructed and end done, on screen and on disk:\n${second}`,
  )
})

test('the status document leaves paused once /abort is accepted, not once the run ends (#464)', async (t) => {
  const { dir, out, input, held } = await pausedWithASeatInFlight(t)
  assert.equal(status(dir)['state'], 'paused', 'the document must say paused first, or leaving it proves nothing')
  await answerTo('/abort', out, input)
  assert.ok(held.holding, 'teardown must still be waiting, or the run has simply ended')
  assert.notEqual(status(dir)['state'], 'paused', 'the pause was resolved, so a poller must not be told it is open')
})

test('/exit at a checkpoint resolves the pause while teardown runs, and the summary prints before the console exits', async (t) => {
  const { dir, out, input, held, running } = await pausedWithASeatInFlight(t)
  assert.equal(status(dir)['state'], 'paused', 'the document must say paused first, or leaving it proves nothing')
  // Not `answerTo`: its `/help` barrier is queued behind `/exit`, and what follows is read only
  // while `/exit` is still waiting on the teardown.
  input.write('/exit\n')
  await untilText('/exit to be acknowledged', out.text, /aborting the run and stopping participants/)
  assert.ok(held.holding, 'teardown must still be waiting, or this says nothing about the ending')
  await waitFor(() => status(dir)['state'] !== 'paused', { within: 3_000, describe: `the status document to leave paused after /exit (it says ${String(status(dir)['state'])})` })
  const said = await answerTo('/continue', out, input)
  assert.ok(held.holding, 'the run must still be ending, or this is the ended-run answer')
  assert.doesNotMatch(said, /no pause is open \(running\)/, `/continue after /exit said ${JSON.stringify(said)}`)
  // Named for the action that resolved it: this pause was never answered by `/abort`.
  assert.match(said, /that pause was already resolved by \/exit, and the run is ending/, `/continue after /exit said ${JSON.stringify(said)}`)

  held.releaseTurn()
  await running
  assert.match(out.text(), /run ended: /, 'the closing summary must be printed before the console exits')
})

test('an interrupt at a checkpoint resolves the pause while teardown runs, and the summary prints before the console exits', async (t) => {
  // The session's own `onInterrupt`, called directly: `process.emit('SIGINT')` would reach every
  // other SIGINT listener in the test runner too. It is found as the one listener the fixture
  // added, so this is the handler the session registered and not a stand-in for it.
  const before = new Set(process.listeners('SIGINT'))
  const { dir, out, input, held, running } = await pausedWithASeatInFlight(t)
  const added = process.listeners('SIGINT').filter((l) => !before.has(l))
  // The session removes it itself when it closes. This is for the run that never gets there: a
  // failed assertion must not leave a live handler on the runner's process.
  t.after(() => {
    for (const l of added) process.off('SIGINT', l)
  })
  assert.equal(added.length, 1, 'the session must add exactly one SIGINT listener')
  assert.equal(status(dir)['state'], 'paused', 'the document must say paused first, or leaving it proves nothing')
  added[0]!('SIGINT')
  await untilText('the interrupt to be acknowledged', out.text, /interrupt — aborting the run and stopping participants/)
  assert.ok(held.holding, 'teardown must still be waiting, or this says nothing about the ending')
  await waitFor(() => status(dir)['state'] !== 'paused', {
    within: 3_000,
    describe: `the status document to leave paused after an interrupt (it says ${String(status(dir)['state'])})`,
  })
  const said = await answerTo('/continue', out, input)
  assert.ok(held.holding, 'the run must still be ending, or this is the ended-run answer')
  assert.match(said, /that pause was already resolved by an interrupt, and the run is ending/, `/continue after an interrupt said ${JSON.stringify(said)}`)

  held.releaseTurn()
  await running
  assert.match(out.text(), /run ended: /, 'the closing summary must be printed before the console exits')
})

test('a question asked during a mid-turn /abort drain opens no pause, and a later /exit does not claim one (#469, #523)', async (t) => {
  // `/abort` lands MID-TURN, so the run has not ended when a seat still in its turn comes back
  // with a question. Until #523 the run paused there with the abort already accepted, and this
  // test asserted that `/exit` was named as what resolved that pause. No pause opens now. A
  // second seat still in flight keeps the run ending long enough for the console to be asked.
  const asking = slow('alpha', 'alpha', ['ack', 'UNANSWERED: which grammar should the parser take?', 'NONE'])
  const held = slow('beta', 'beta', ['ack', DRAINED_REPORT, 'NONE'])
  asking.holdTurn = 1
  held.holdTurn = 1
  const { dir, out, input, running } = startSession(t, {
    goal: 'Build the parser.',
    lead: 'codex',
    implementer: 'alpha',
    implementers: [
      { agent: 'alpha', args: [] },
      { agent: 'beta', args: [] },
    ],
    rounds: 6,
    checks: [],
    registry: registryOf({
      codex: [slow('advisor', 'codex', ['@seat implementer: Write the parser.\n@seat implementer-2: Rewrite the docs.', 'DONE', 'DONE'])],
      alpha: [asking],
      beta: [held],
    }),
  }, {
    prepare: ignoreHooks,
    release: () => {
      if (asking.holding) asking.releaseTurn()
      if (held.holding) held.releaseTurn()
    },
  })
  await waitFor(() => asking.holding && held.holding, { within: 10_000, describe: 'both seats to be in their turns' })
  input.write('/abort\n')
  await untilText('/abort to be acknowledged', out.text, /aborting — the run is ending/)
  asking.releaseTurn()
  await untilText('the late question to be recorded', out.text, /not put to anyone \(implementer_unanswered\)/)
  assert.ok(held.holding, 'the run must still be ending, or this is the ended-run answer')
  assert.notEqual(status(dir)['state'], 'paused', 'the status document must not offer a decision')
  input.write('/exit\n')
  await untilText('/exit to be acknowledged', out.text, /aborting the run and stopping participants/)
  const said = await answerTo('/continue', out, input)
  assert.ok(held.holding, 'the run must still be ending, or this is the ended-run answer')
  assert.match(said, /no pause is open, and the run is ending: \/abort was accepted/, `/continue said ${JSON.stringify(said)}`)
  assert.doesNotMatch(out.text(), /paused \(implementer_unanswered\)/, 'and the console never showed one')

  held.releaseTurn()
  await running
  assert.match(out.text(), /run ended: /, 'the closing summary must be printed before the console exits')
})

test('a report that arrives during an abort teardown is rendered before the run ends (#464)', async (t) => {
  const { dir, out, input, held, running } = await pausedWithASeatInFlight(t)
  const afterRun = endAfterRunEnded(running, input, { text: out.text, dir })
  await answerTo('/abort', out, input)
  assert.ok(!out.text().includes(DRAINED_REPORT), 'the report must not have arrived yet')
  held.releaseTurn()
  assert.equal(await afterRun, 0)
  const text = out.text()
  const report = text.indexOf(DRAINED_REPORT)
  const ended = text.indexOf('run ended:')
  assert.ok(report >= 0, `the drained report must reach the screen: ${text}`)
  assert.ok(ended > report, `and before the run is reported over: ${text}`)
})

test('an event that arrives during an abort teardown is rendered before the run ends (#464)', async (t) => {
  const { dir, out, input, held, running } = await pausedWithASeatInFlight(t)
  const afterRun = endAfterRunEnded(running, input, { text: out.text, dir })
  await answerTo('/abort', out, input)
  // The seat's `turn_end`, which the console renders as this line from the EVENT stream. The
  // report above travels by the routing log, so neither test covers the other's path. Only text
  // from here on counts: the seat's briefing turn printed the same line before the pause.
  const from = out.text().length
  held.releaseTurn()
  assert.equal(await afterRun, 0)
  const text = out.text().slice(from)
  const finished = text.indexOf('implementer-2 finished in')
  const ended = text.indexOf('run ended:')
  assert.ok(finished >= 0, `the draining seat's turn_end must reach the screen: ${text}`)
  assert.ok(ended > finished, `and before the run is reported over: ${text}`)
})

/** Every section a replacement needs, so a rotation gets past the parse. */
const HANDOFF = ['BRIEF', 'STATE', 'DECISIONS', 'EVIDENCE', 'FILES', 'DISAGREEMENT', 'NEXT']
  .map((h) => `## ${h}\n- none`)
  .join('\n\n')

/** What a replacement says when it has run the one configured check and agrees with the record. */
const ACCEPTED = 'CHECK 1: exit 0\n\nRead work.ts and ran the check. It matches the handoff.'

/** A one-seat run at its checkpoint pause, for the options that do not end the run. */
async function pausedAtCheckpoint(t: TestContext, checks: string[]) {
  let input: PassThrough | undefined
  const s = startSession(t, {
    goal: 'Build the parser.',
    lead: 'codex',
    implementer: 'claude',
    rounds: 4,
    checks,
    checkpoint: 'the parser lands',
    registry: registryOf({
      // The second reply is the handoff when a test rotates, and `fresh` accepts it, so a
      // rotation that is really taken completes.
      codex: [slow('advisor', 'codex', ['MILESTONE: the parser lands.', HANDOFF, 'DONE'])],
      claude: [slow('impl', 'claude', ['ack', 'NONE']), slow('fresh', 'claude', [ACCEPTED, 'NONE'])],
    }),
  }, {
    release: () => void input?.write('/abort\n'),
  })
  const { dir, out } = s
  input = s.input
  await untilText('the checkpoint pause', out.text, /paused operator_checkpoint/)
  return { dir, out, input }
}

function offered(dir: string): string[] {
  return (status(dir)['pause'] as { options: string[] }).options
}

test('/rotate at a checkpoint that offers it asks for a reason, then rotates (#464)', async (t) => {
  const { dir, out, input } = await pausedAtCheckpoint(t, ['true'])
  assert.ok(offered(dir).includes('rotate'), 'checks arm rotation, so this pause must offer it')
  input.write('/rotate\n')
  await untilText('the prompt for a reason', out.text, /why are you rotating this seat/)
  input.write('a fresh reader for the next phase\n')
  await untilText('the rotation to be reported', out.text, /(rolled back \(|rotated into ).*[\s\S]*still paused/)
  assert.equal(status(dir)['state'], 'paused', 'rotating does not answer the checkpoint')
})

test('/rotate at a checkpoint that does not offer it says why not (#464)', async (t) => {
  const { dir, out, input } = await pausedAtCheckpoint(t, [])
  assert.ok(!offered(dir).includes('rotate'), 'nothing arms rotation, so this pause must not offer it')
  const said = await answerTo('/rotate', out, input)
  assert.match(said, /rotation is not available at this pause/)
  assert.match(said, /needs --checks/)
})

test('/constrain at a checkpoint acts, or says how to constrain (#464)', async (t) => {
  const { dir, out, input } = await pausedAtCheckpoint(t, [])
  // On the pause's own `options`, so a driver reading the document has been told it can be taken.
  assert.ok(offered(dir).includes('constrain'), 'the pause must offer constrain')
  const said = await answerTo('/constrain keep the public API as it is', out, input)
  assert.notEqual(said.trim(), '', '/constrain must not be silent')
  // `unknown command` denies that an option on this very pause exists, which is not a reason.
  assert.doesNotMatch(said, /unknown command/, `/constrain must act or say why not; it said ${JSON.stringify(said)}`)
  // And what it says to do instead has to work, including the part about the pause.
  assert.match(said, />both <message> queues it .* leaves a pause open/)
  assert.match(await answerTo('>both keep the public API as it is', out, input), /queued for everyone/)
  assert.equal(status(dir)['state'], 'paused', 'constraining does not answer the checkpoint')
})

// ---------------------------------------------------------------------------
// What a pause advertises, typed at the console exactly as advertised (#467)
// ---------------------------------------------------------------------------

type Advertised = Pick<RunPause, 'options' | 'optionInvocations'>
const PLAIN_MESSAGE = 'keep the public API as it is'
const REASON = 'a fresh reader for the next phase'

/** The pause as `conclave status --json` prints it. */
function pauseJson(dir: string): RunPause {
  const found = resolveSession(dir)
  assert.ok('session' in found, 'the run must have written a session record')
  const doc = JSON.parse(formatSessionJson(found.session)) as { state: string; pause?: RunPause }
  assert.equal(doc.state, 'paused')
  assert.ok(doc.pause, 'a paused document carries its pause')
  return doc.pause
}

/** The line a driver would type for `option`, from the document alone. */
function lineFor(p: Advertised, option: string): string {
  const how = (p.optionInvocations as Record<string, RunPause['optionInvocations'][RunPause['options'][number]]>)[option]
  assert.ok(how, `${option} is offered with no word on how to take it`)
  if (how.kind === 'command') {
    if (!how.argument) return how.command
    assert.deepEqual(how.argument, { name: 'reason', required: true })
    return `${how.command} ${REASON}`
  }
  assert.deepEqual(how, { kind: 'message', prefixed: false, resumes: true })
  return PLAIN_MESSAGE
}

/**
 * What the console does when each option is really taken. `resumed` is whether the run leaves the
 * pause by continuing, read off the event stream; `/continue` itself prints nothing. An option missing from here has no known effect, and `take` refuses it.
 */
const EFFECT: Record<string, { says?: RegExp; resumed: boolean }> = {
  continue: { resumed: true },
  constrain: { says: /delivered, and resuming/, resumed: true },
  wait: { says: /waiting 15m/, resumed: false },
  rotate: { says: /rotating the seat this pause is about/, resumed: false },
  abort: { says: /aborting — the run is ending/, resumed: false },
}

/** Type `option` as `p` says to, and require the dispatcher to have done what the option means. */
async function take(
  p: Advertised,
  option: string,
  s: { dir: string; out: { text: () => string }; input: PassThrough },
): Promise<void> {
  const line = lineFor(p, option)
  const from = s.out.text().length
  const said = await answerTo(line, s.out, s.input)
  assert.doesNotMatch(said, /unknown command|is not a command/, `${option}: the console refused ${line}`)
  assert.doesNotMatch(said, /why are you rotating/, `${option}: ${line} was incomplete and the console asked for more`)
  const effect = EFFECT[option]
  assert.ok(effect, `${option} is offered and this test does not know what taking it does`)
  if (effect.says) assert.match(said, effect.says, `${option}: ${line} answered ${JSON.stringify(said)}`)
  const resumed = (): boolean => {
    const path = status(s.dir)['eventsPath'] as string
    return readFileSync(path, 'utf8').split('\n').some((l) => l !== '' && JSON.parse(l).type === 'resume')
  }
  if (effect.resumed) await waitFor(resumed, { within: 10_000, describe: `${option} to resume the run` })
  else assert.ok(!resumed(), `${option} must not continue the run`)
  if (option === 'rotate') {
    await untilText('the rotation to complete', () => s.out.text().slice(from), /rotated into fresh; still paused/)
  }
  if (option === 'constrain') {
    assert.ok(s.out.text().slice(from).includes(PLAIN_MESSAGE), 'the message must be delivered, not only resumed on')
  }
}

test('status --json says how each option at a pause is taken, and constrain is a message (#467)', async (t) => {
  const { dir, out } = await pausedAtCheckpoint(t, ['true'])
  const pause = pauseJson(dir)
  assert.deepEqual(pause.options, ['continue', 'rotate', 'constrain', 'abort'], 'the list itself is unchanged')
  assert.deepEqual(pause.optionInvocations, {
    continue: { kind: 'command', command: '/continue' },
    rotate: { kind: 'command', command: '/rotate', argument: { name: 'reason', required: true } },
    constrain: { kind: 'message', prefixed: false, resumes: true },
    abort: { kind: 'command', command: '/abort' },
  })
  // The console's menu is drawn from the same entries: the commands, and no `/constrain`.
  await untilText('the pause menu', out.text, /these resolve the pause/)
  const menu = out.text().split('\n').find((l) => l.includes('these resolve the pause'))
  assert.match(menu!, /\/continue   \/rotate   \/abort\b/)
  assert.doesNotMatch(menu!, /constrain/)
})

test('every option a checkpoint pause advertises works when typed as advertised (#467)', async (t) => {
  // The list comes off a real pause, so an option added to it later is walked without an edit here.
  const { dir } = await pausedAtCheckpoint(t, ['true'])
  const advertised = pauseJson(dir).options
  assert.ok(advertised.length > 0)
  // One session each: most options end the pause they were offered at.
  for (const option of advertised) {
    await t.test(option, async (t) => {
      const s = await pausedAtCheckpoint(t, ['true'])
      await take(pauseJson(s.dir), option, s)
      if (option === 'rotate') {
        const [made, ...more] = status(s.dir)['rotations'] as { intent: string; reason: string }[]
        assert.equal(more.length, 0)
        assert.equal(made?.intent, 'operator_requested')
        assert.equal(made?.reason, REASON, 'and it is recorded in the words the argument asked for')
      }
    })
  }
})

test('a rotation candidate advertises /rotate with no argument, and it works bare (#467, #75)', async (t) => {
  let input: PassThrough | undefined
  const impl = slow('impl', 'claude', ['ack', 'Did it.', 'NONE'])
  impl.compactOnTurn = 1
  const s = startSession(t, {
    goal: 'Build the parser.',
    lead: 'codex',
    implementer: 'claude',
    rounds: 4,
    checks: ['true'],
    registry: registryOf({
      codex: [slow('advisor', 'codex', ['Do it.', HANDOFF, 'DONE'])],
      claude: [impl, slow('fresh', 'claude', [ACCEPTED, 'NONE'])],
    }),
  }, { release: () => void input?.write('/abort\n') })
  input = s.input
  await untilText('the candidate pause', s.out.text, /paused rotation_candidate/)
  const pause = pauseJson(s.dir)
  assert.deepEqual(pause.optionInvocations.rotate, { kind: 'command', command: '/rotate' })
  await take(pause, 'rotate', s)
  const made = (status(s.dir)['rotations'] as { intent: string }[])[0]
  assert.equal(made?.intent, 'candidate_accepted')
})

test('the wait a pause advertises for a working child works when typed as advertised (#467)', async (t) => {
  // `wait` is offered only where the relay MEASURES a child on the CPU, and the console has no
  // seam into that reading, so the child is a real one that is really busy.
  const busy = spawn(process.execPath, ['-e', 'for (;;);'], { stdio: 'ignore' })
  t.after(() => void busy.kill('SIGKILL'))
  let input: PassThrough | undefined
  const impl = slow('impl', 'claude', ['ack', 'Did it, slowly.', 'NONE'])
  assert.ok(busy.pid, 'the busy child must have started')
  impl.childPid = busy.pid
  impl.endTurn = {
    index: 1,
    verdict: {
      outcome: 'timed_out',
      confidence: 'uncertain',
      provenance: [{ source: 'orchestrator', detail: 'past the watchdog with no Stop' }],
    },
  }
  const s = startSession(t, {
    goal: 'Build the parser.',
    lead: 'codex',
    implementer: 'claude',
    rounds: 4,
    checks: [],
    registry: registryOf({ codex: [slow('advisor', 'codex', ['Do it.', 'DONE'])], claude: [impl] }),
  }, { release: () => void input?.write('/abort\n') })
  input = s.input
  await untilText('the incomplete-turn pause', s.out.text, /paused turn_incomplete/)
  const pause = pauseJson(s.dir)
  assert.ok(pause.options.includes('wait'), `a busy child is worth waiting for: ${pause.evidence.join(' | ')}`)
  await take(pause, 'wait', s)
  assert.equal(typeof pauseJson(s.dir).waiting?.until, 'number', 'and the wait is on the record')
})

test('an option nobody implements fails the walk, however it is described (#467)', async (t) => {
  // The walk above has to be able to fail, or it says nothing about the options it passes.
  const s = await pausedAtCheckpoint(t, [])
  const real = pauseJson(s.dir)
  await assert.rejects(take(real, 'summon', s), /offered with no word on how to take it/)
  const claimed = {
    options: [...real.options, 'summon'],
    optionInvocations: { ...real.optionInvocations, summon: { kind: 'command', command: '/summon' } },
  } as unknown as Advertised
  await assert.rejects(take(claimed, 'summon', s), /summon: the console refused \/summon/)
  // The state this issue was filed against: `constrain` described as a command.
  const asCommand = {
    ...real,
    optionInvocations: { ...real.optionInvocations, constrain: { kind: 'command', command: '/constrain' } },
  } as Advertised
  await assert.rejects(take(asCommand, 'constrain', s), /constrain: the console refused \/constrain/)
  assert.equal(pauseJson(s.dir).reason, 'operator_checkpoint', 'and the pause is still open')
})

test('a /rotate advertised without its reason fails the walk (#467)', async (t) => {
  const s = await pausedAtCheckpoint(t, ['true'])
  const real = pauseJson(s.dir)
  const bare = {
    ...real,
    optionInvocations: { ...real.optionInvocations, rotate: { kind: 'command', command: '/rotate' } },
  } as Advertised
  await assert.rejects(take(bare, 'rotate', s), /rotate: \/rotate was incomplete/)
})
