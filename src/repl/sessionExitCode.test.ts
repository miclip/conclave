/**
 * What `conclave session` exits with, for each way its last run can end (#461).
 *
 * Driven through `main(['session', ...])` because the defect was at that boundary: the run's
 * ending was printed correctly and the process returned 0 regardless. Every case also asserts the
 * ending on the console, so a case that ended some other way cannot pass on the code alone.
 *
 *   node --test src/repl/sessionExitCode.test.ts
 */

import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { main } from '../../bin/conclave.ts'
import { AgentRegistry } from '../registry/registry.ts'
import { NO_DEADLINE_CLOCKS } from '../registry/types.ts'
import { InvariantViolatedError, PeerBusyError } from '../relay/relay.ts'
import { FakeRotationSession } from '../rotation/fakeSession.ts'
import { textSink } from '../testkit/afterRun.ts'
import { tempDir } from '../testkit/tempDir.ts'
import { waitFor } from '../testkit/waitFor.ts'
import { resolveSession } from '../workspace/sessionRecord.ts'

type Front = 'relay' | 'session'

/** What one launch is made of. `work` runs as an implementer is sent anything but its briefing. */
interface Script {
  advisor: string[]
  work?: (message: string, turn: number) => void
  setup?: (advisor: FakeRotationSession, seat: FakeRotationSession) => void
  flags?: string[]
  seats?: number
}

function tempRepo(t: TestContext): string {
  const dir = tempDir(t, 'conclave-exitcode')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
  git('init', '--quiet')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  writeFileSync(join(dir, '.gitignore'), '.conclave/\n')
  writeFileSync(join(dir, 'README.md'), '# hello')
  git('add', '.')
  git('commit', '-m', 'init', '--quiet')
  return dir
}

function registryOf(script: Script): AgentRegistry {
  const advisor = new FakeRotationSession('lead-1', 'fake-lead', script.advisor)
  const registry = new AgentRegistry()
  for (const agent of ['fake-lead', 'fake-impl']) {
    registry.register({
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
      async create(resolved, ctx) {
        if (agent === 'fake-lead') return advisor
        const seat = new FakeRotationSession(resolved.spec.id, agent, ['ack', ...Array(8).fill('Did it.')])
        let turn = 0
        seat.onSend = (message) => {
          if (turn++ === 0) return
          // So that two seats have something to merge.
          if (script.seats === 2) writeFileSync(join(ctx.cwd, `${resolved.spec.id}.txt`), 'work\n')
          script.work?.(message, turn - 1)
        }
        script.setup?.(advisor, seat)
        return seat
      },
    })
  }
  return registry
}

interface Console {
  type: (line: string) => void
  /** Wait for the console to have printed this many `run ended:` summaries. */
  ended: (runs: number) => Promise<void>
  until: (what: RegExp) => Promise<void>
  eof: () => void
}

async function launch(
  t: TestContext,
  front: Front,
  script: Script,
  flags: readonly string[],
  drive: (c: Console) => Promise<void>,
  goal: string | null = 'do some work',
): Promise<{ code: number; text: string; recorded: string | undefined }> {
  const repo = tempRepo(t)
  const input = new PassThrough()
  const sink = textSink()
  const said: string[] = []
  const text = () => sink.text() + said.join('\n')
  const before = process.cwd()
  const [log, error] = [console.log, console.error]
  console.log = console.error = (...a: unknown[]) => void said.push(a.map(String).join(' '))
  try {
    process.chdir(repo)
    let settled = false
    const running = main(
      [front, ...(goal === null ? [] : [goal]), '--advisor', 'fake-lead',
        '--implementers', Array(script.seats ?? 1).fill('fake-impl').join(','),
        '--rounds', '4', ...(script.flags ?? []), ...flags],
      {
        registry: registryOf(script),
        input,
        output: sink.stream,
        installLaunch: () => ({ kind: 'first', build: 'test', recorded: true }),
      },
    ).finally(() => (settled = true))
    const until = (hit: () => boolean, describe: string) =>
      waitFor(() => hit() || settled, { within: 20_000, describe })
    const driving = drive({
      type: (line) => void input.write(`${line}\n`),
      ended: (runs) => until(() => (text().match(/run ended: /g)?.length ?? 0) >= runs, `${runs} run(s) to end`),
      until: (what) => until(() => what.test(text()), String(what)),
      eof: () => input.end(),
    })
    const [code] = await Promise.all([running, driving])
    const found = resolveSession(repo)
    return { code, text: text(), recorded: 'session' in found ? found.session.status.outcome?.reason : undefined }
  } finally {
    input.end()
    process.chdir(before)
    console.log = log
    console.error = error
  }
}

const endings = (text: string): string[] => [...text.matchAll(/(?:run|relay) ended: ([a-z_]+)/g)].map((m) => m[1]!)

/** Close stdin once `runs` runs have ended: the ordinary end of a scripted session. */
const eofAfter = (runs: number) => async (c: Console): Promise<void> => {
  await c.ended(runs)
  c.eof()
}

const WORK = ['Do the thing.', 'DONE', 'DONE', 'DONE']

/**
 * One script per ending, each run through both front-ends.
 *
 * `peer_busy` and `invariant_violated` are INJECTED: the seat throws the error class the relay
 * throws. The real send precondition takes five minutes to expire and no flag shortens it, and
 * the invariant is one the code is written never to break (`dispatch.test.ts`, #74). What each
 * proves is the path from the run loop's outcome to the exit code, which is what was missing.
 */
const CASES: { ending: string; code: 0 | 1; script: Script }[] = [
  { ending: 'done', code: 0, script: { advisor: WORK } },
  {
    ending: 'transport_failed',
    code: 1,
    script: { advisor: WORK, setup: (_a, seat) => (seat.failSendOnTurn = 1) },
  },
  {
    ending: 'peer_busy',
    code: 1,
    script: {
      advisor: WORK,
      work: () => {
        throw new PeerBusyError('implementer', 'implementer was still mid-turn')
      },
    },
  },
  {
    ending: 'invariant_violated',
    code: 1,
    script: {
      advisor: WORK,
      work: () => {
        throw new InvariantViolatedError('a rule', 'the rule broke')
      },
    },
  },
  {
    ending: 'ceiling',
    code: 1,
    script: { advisor: Array.from({ length: 6 }, (_, i) => `Do step ${i}.`), flags: ['--max-turns', '1'] },
  },
  {
    ending: 'integration_failed',
    code: 1,
    script: { advisor: WORK, seats: 2, flags: ['--checks', 'exit 1'] },
  },
]

const OPERATORS = [
  { who: 'human', flags: [] },
  { who: 'agent', flags: ['--operator', 'agent'] },
] as const

for (const { who, flags } of OPERATORS) {
  for (const { ending, code, script } of CASES) {
    test(`session, ${who} operator: a run that ended ${ending} exits ${code}`, { timeout: 60_000 }, async (t) => {
      const r = await launch(t, 'session', script, flags, eofAfter(1))
      assert.deepEqual(endings(r.text), [ending], r.text)
      assert.equal(r.recorded, ending)
      assert.equal(r.code, code, r.text)
    })
  }

  test(`session, ${who} operator: stdin closing under a run that is going exits 1`, { timeout: 60_000 }, async (t) => {
    let advisor: FakeRotationSession | undefined
    const script: Script = {
      advisor: WORK,
      setup: (a) => {
        advisor = a
        a.holdTurn = 0
      },
    }
    const r = await launch(t, 'session', script, flags, async (c) => {
      await waitFor(() => advisor?.holding === true, { within: 20_000, describe: 'the run to be mid-turn' })
      c.eof()
    })
    assert.equal(r.recorded, 'control_channel_closed', r.text)
    assert.equal(r.code, 1, r.text)
  })

  test(`session, ${who} operator: stdin closing on the message that answered a pause exits 1`, { timeout: 60_000 }, async (t) => {
    // One write and the end of it, which is what `echo '...' > ctl` does without a holder.
    let advisor: FakeRotationSession | undefined
    const script: Script = {
      advisor: ['ESCALATE: which endpoint?', ...WORK],
      setup: (a) => {
        advisor = a
        // The turn the answer opens, held so the run cannot finish before the EOF is read.
        a.holdTurn = 1
      },
    }
    const r = await launch(t, 'session', script, flags, async (c) => {
      await c.until(/paused advisor_escalated/)
      c.type('use the second one')
      c.eof()
    })
    assert.equal(r.recorded, 'control_channel_closed_on_answer', r.text)
    assert.equal(advisor?.received.length, 2, 'the answer must have been delivered, or this is the plain EOF case')
    assert.equal(r.code, 1, r.text)
  })

  test(`session, ${who} operator: an escalation pauses, and aborting it exits 0`, { timeout: 60_000 }, async (t) => {
    // A console cannot end `escalated`: it holds the pause open, and what ends the run is the
    // operator's answer. This is the session's half of the `escalated` row below.
    const r = await launch(t, 'session', { advisor: ['ESCALATE: which endpoint?', 'DONE'] }, flags, async (c) => {
      await c.until(/paused advisor_escalated/)
      c.type('/abort')
      await c.ended(1)
      c.eof()
    })
    assert.match(r.text, /paused advisor_escalated/)
    assert.deepEqual(endings(r.text), ['stopped'], r.text)
    assert.equal(r.code, 0, r.text)
  })
}

for (const { ending, code, script } of [
  ...CASES,
  { ending: 'escalated', code: 0, script: { advisor: ['ESCALATE: which endpoint?', 'DONE'] } },
] as typeof CASES) {
  test(`relay: a run that ended ${ending} exits ${code}`, { timeout: 60_000 }, async (t) => {
    const r = await launch(t, 'relay', script, [], async () => {})
    assert.deepEqual(endings(r.text), [ending], r.text)
    assert.equal(r.code, code, r.text)
  })
}

// ---- which run decides, when a session started several ----

/**
 * The transport fails on one named instruction, through a throw that leaves the seats usable.
 *
 * Matched on the instruction rather than counted: a finished run also sends its seat a closing
 * question, and a count would land on that instead of the second run's work.
 */
const failWhen = (which: 'first' | 'second'): Script => ({
  advisor: which === 'first' ? ['Do one.', 'Do two.', 'DONE'] : ['Do one.', 'DONE', 'Do two.', 'DONE'],
  work: (message) => {
    if (message.includes(which === 'first' ? 'Do one.' : 'Do two.')) throw new Error('no UserPromptSubmit hook after send')
  },
})

const twoRuns = async (c: Console): Promise<void> => {
  await c.ended(1)
  c.type('now the second goal')
  await c.ended(2)
  c.eof()
}

test('session: a failed run followed by a good one exits 0', { timeout: 60_000 }, async (t) => {
  const r = await launch(t, 'session', failWhen('first'), [], twoRuns)
  assert.deepEqual(endings(r.text), ['transport_failed', 'done'], r.text)
  assert.equal(r.code, 0, r.text)
})

test('session: a good run followed by a failed one exits 1', { timeout: 60_000 }, async (t) => {
  const r = await launch(t, 'session', failWhen('second'), [], twoRuns)
  assert.deepEqual(endings(r.text), ['done', 'transport_failed'], r.text)
  assert.equal(r.code, 1, r.text)
})

test('session: /exit after a failed run does not turn it into a success', { timeout: 60_000 }, async (t) => {
  const r = await launch(t, 'session', failWhen('first'), [], async (c) => {
    await c.ended(1)
    c.type('/exit')
  })
  assert.deepEqual(endings(r.text), ['transport_failed'], r.text)
  assert.equal(r.code, 1, r.text)
})

// The second run is what decides, and in each case the first ended the OPPOSITE way, so a code
// taken from the wrong run shows.
for (const { how, first, code, recorded, leave } of [
  {
    how: '/exit',
    first: 'transport_failed',
    code: 0,
    recorded: 'stopped',
    // `/exit` waits for the turn in flight, so it has to be let come back.
    leave: async (c: Console, advisor: FakeRotationSession) => {
      c.type('/exit')
      await c.until(/aborting the run and stopping participants/)
      advisor.releaseTurn()
    },
  },
  // Here the second run never prints an ending: teardown is what gives it one. A session that kept
  // the last ending it had PRINTED would exit on the first run's success.
  { how: 'EOF', first: 'done', code: 1, recorded: 'control_channel_closed', leave: async (c: Console) => c.eof() },
]) {
  test(`session: a second run still going at ${how} decides the code, not the ${first} one before it`, { timeout: 60_000 }, async (t) => {
    const script: Script = first === 'done' ? { advisor: ['Do one.', 'DONE', 'Do two.', 'DONE'] } : failWhen('first')
    let advisor: FakeRotationSession | undefined
    script.setup = (a) => {
      advisor = a
      // The second run's opening turn: a `done` run took two of the advisor's, a failed one took one.
      a.holdTurn = first === 'done' ? 2 : 1
    }
    const r = await launch(t, 'session', script, [], async (c) => {
      await c.ended(1)
      c.type('now the second goal')
      await waitFor(() => advisor?.holding === true, { within: 20_000, describe: 'the second run to be mid-turn' })
      await leave(c, advisor!)
    })
    assert.equal(endings(r.text)[0], first, r.text)
    if (how === 'EOF') assert.equal(endings(r.text).length, 1, r.text)
    assert.equal(r.code, code, r.text)
    assert.equal(r.recorded, recorded, 'the record and the exit code must be about the same run')
  })
}

test('session: one that never started a run exits 0, at EOF and at /exit', { timeout: 60_000 }, async (t) => {
  for (const leave of [(c: Console) => c.eof(), (c: Console) => c.type('/exit')]) {
    const r = await launch(t, 'session', { advisor: WORK }, [], async (c) => leave(c), null)
    assert.deepEqual(endings(r.text), [], r.text)
    assert.equal(r.code, 0, r.text)
  }
})
