/**
 * Several seats working at once, driven by one advisor reply.
 *
 * `assignmentSyntax.test.ts` proves the reply PARSES into several decisions. This proves the
 * dispatcher acts on them: that two seats are genuinely in flight at the same moment, that the
 * first report to come back reaches the advisor without waiting for its sibling, and that a
 * task whose seat is busy does not hold the queue behind it.
 *
 * The distinction matters because every one of those can be got wrong while the parse stays
 * right, and the wrong version LOOKS correct from the outside: a dispatcher that admitted two
 * tasks and ran them one after the other produces the same reports in the same log, just
 * slower, and nothing in a finished run says which happened. So the assertions here are made
 * from INSIDE the run — sampled at the moment a seat is sent its instruction, and at the moment
 * the advisor is handed a report — where "at the same time" is a question with an answer.
 *
 * Timings are deliberately coarse. `#exchange` polls for `turn_end` every 250ms, so a delay
 * that beats a poll interval by less than one interval proves nothing; the seat that must
 * finish second is given more than a second.
 *
 *   node --test src/relay/concurrentDispatch.test.ts
 */

import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { AgentRegistry } from '../registry/registry.ts'
import { NO_DEADLINE_CLOCKS } from '../registry/types.ts'
import { FakeRotationSession } from '../rotation/fakeSession.ts'
import { tempDir } from '../testkit/tempDir.ts'
import { listSessions, recordSession } from '../workspace/sessionRecord.ts'
import { advisorTurnsLeftNotice, type Ceilings } from './guardrails.ts'
import type { RelayEvent } from './observe.ts'
import { Relay } from './relay.ts'
import type { RunHandle } from './run.ts'

/** One agent per fake session, so a seat's id and the child behind it stay distinguishable. */
function registryOf(sessions: Record<string, FakeRotationSession>): AgentRegistry {
  const r = new AgentRegistry()
  for (const [agent, session] of Object.entries(sessions)) {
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
        return session
      },
    })
  }
  return r
}

/** A repository to run in: two seats mean real worktrees, and those need a real checkout. */
function tempRepo(t: TestContext): string {
  const dir = tempDir(t, 'conclave-concurrent')
  execFileSync('git', ['init', '--quiet'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir })
  writeFileSync(join(dir, '.gitignore'), '.conclave/\n')
  writeFileSync(join(dir, 'README.md'), '# hello')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init', '--quiet'], { cwd: dir })
  return dir
}

const LEAD = { id: 'advisor', agent: 'lead', role: 'advisor' } as const
const SEATS = [
  { id: 'seat-alpha', agent: 'alpha', role: 'implementer' },
  { id: 'seat-beta', agent: 'beta', role: 'implementer' },
] as const

/** Plenty, so a seat that is asked one more time than expected does not answer with silence. */
const SEAT_REPLIES = ['ack', 'Did it.', 'Did that too.', 'NONE', 'NONE', 'NONE']

async function twoSeatRun(
  repo: string,
  advisorReplies: string[],
  maxAdvisorTurns = 8,
  extra: { ceilings?: Ceilings; checks?: string[]; seatReplies?: { alpha?: string[]; beta?: string[] } } = {},
): Promise<{ relay: Relay; lead: FakeRotationSession; alpha: FakeRotationSession; beta: FakeRotationSession }> {
  const lead = new FakeRotationSession('lead-1', 'lead', advisorReplies)
  const alpha = new FakeRotationSession('alpha-1', 'alpha', extra.seatReplies?.alpha ?? [...SEAT_REPLIES])
  const beta = new FakeRotationSession('beta-1', 'beta', extra.seatReplies?.beta ?? [...SEAT_REPLIES])
  const relay = await Relay.start({
    registry: registryOf({ lead, alpha, beta }),
    cwd: repo,
    lead: LEAD,
    implementer: SEATS[0],
    implementers: [...SEATS],
    maxAdvisorTurns,
    ...(extra.ceilings ? { ceilings: extra.ceilings } : {}),
    ...(extra.checks ? { rotation: { checks: extra.checks } } : {}),
  })
  return { relay, lead, alpha, beta }
}

/** The note the drain exists to make unnecessary. Its absence is half of every drain claim. */
function lostTurnNotes(relay: Relay): string[] {
  return relay.log.filter((m) => m.kind === 'note' && /turn\(s\) unfinished/.test(m.text)).map((m) => m.text)
}

/** Task id to the seat it was dispatched to, in admission order. */
function placements(relay: Relay): [string, string | undefined][] {
  return relay.tasks().map((e) => [e.task.id, e.runtime.seat])
}

test('one reply puts two seats to work, and they are in flight at the same moment', async (t) => {
  const repo = tempRepo(t)
  const { relay, alpha, beta } = await twoSeatRun(repo, [
    '@seat seat-alpha: Do the slow thing.\n@seat seat-beta: Do the quick thing.',
    'DONE',
    'DONE',
  ])
  try {
    // Alpha's turn outlives beta's whole turn, so "both were sent" cannot be an artifact of
    // one finishing before the other started.
    alpha.delayMs = 1500

    /**
     * The dispatcher's state at the instant beta is handed its instruction.
     *
     * This is the observation the whole test exists for. `session.send` is called from inside
     * the dispatch, so what this sees is the state at the moment the SECOND seat is dispatched
     * — and if alpha's turn had been awaited first, alpha would be `integrating` or `idle` here
     * and its task would be `reported`, not `running`.
     */
    const atBetaSend: { seats: [string, string][]; alphaTask: string | undefined }[] = []
    beta.onSend = (message) => {
      if (!/Do the quick thing/.test(message)) return
      atBetaSend.push({
        seats: relay.seats().map((s) => [s.seat, s.state]),
        alphaTask: relay.tasks().find((e) => e.runtime.seat === 'seat-alpha')?.runtime.state,
      })
    }

    const outcome = await relay.run('Keep the work moving.')
    assert.equal(outcome.reason, 'done')

    assert.deepEqual(
      atBetaSend,
      [
        {
          seats: [
            ['seat-alpha', 'running'],
            ['seat-beta', 'running'],
          ],
          alphaTask: 'running',
        },
      ],
      'when the second seat is dispatched the first must still be running its own turn',
    )

    // Both tasks came from ONE advisor turn: same origin, and the advisor was sent exactly one
    // instruction-bearing prompt before either report came back.
    const tasks = relay.tasks().map((e) => e.task)
    assert.equal(tasks.length, 2, 'one reply, two tasks')
    assert.equal(tasks[0]!.origin, tasks[1]!.origin, 'both were admitted from the same advisor turn')
    assert.deepEqual(placements(relay), [
      ['t-1', 'seat-alpha'],
      ['t-2', 'seat-beta'],
    ])
  } finally {
    await relay.stop()
  }
})

test('the first report to arrive reaches the advisor while its sibling is still working', async (t) => {
  const repo = tempRepo(t)
  const { relay, lead, alpha } = await twoSeatRun(repo, [
    '@seat seat-alpha: Do the slow thing.\n@seat seat-beta: Do the quick thing.',
    'DONE',
    'DONE',
  ])
  try {
    alpha.delayMs = 1500

    /** What every task's state was each time the advisor was handed something. */
    const atAdvisorSend: { text: string; states: Record<string, string> }[] = []
    lead.onSend = (message) => {
      atAdvisorSend.push({
        text: message,
        states: Object.fromEntries(relay.tasks().map((e) => [e.runtime.seat ?? e.task.id, e.runtime.state])),
      })
    }

    assert.equal((await relay.run('Keep the work moving.')).reason, 'done')

    // Identified by the dispatcher's state rather than by the prompt's wording: both briefings
    // talk about reports, so matching the text would find the goal prompt. The claim is about
    // WHEN the advisor was spoken to, and the task states are what say when.
    const whileSiblingRan = atAdvisorSend.filter(
      (s) => s.states['seat-beta'] === 'reported' && s.states['seat-alpha'] === 'running',
    )
    assert.equal(
      whileSiblingRan.length,
      1,
      'the quick seat\'s report must reach the advisor exactly once, while the slow seat is still mid-turn',
    )
    // Not merely "an advisor turn happened": the prompt carried beta's prose.
    assert.match(whileSiblingRan[0]!.text, /Did it\./, 'and what it carried is the report itself')

    // The routing log agrees, because the report is recorded when the turn comes back rather
    // than when the dispatcher gets to it: beta's report is stamped before alpha's, which is
    // the order they actually arrived in and the reverse of the order they were admitted.
    const reportOrder = relay.log.filter((m) => m.kind === 'report').map((m) => m.from)
    assert.deepEqual(
      reportOrder.slice(0, 2),
      ['seat-beta', 'seat-alpha'],
      'reports are logged in the order they arrived, not in admission order',
    )
  } finally {
    await relay.stop()
  }
})

/**
 * Two reports waiting at once, and the one that arrived first goes first.
 *
 * The test above cannot see this. There, the dispatcher is never holding more than one finished
 * turn — each arrives, is processed, and is routed before the next one lands — so an
 * implementation that sorted the waiting reports by admission order would behave identically
 * and pass. This is the case that separates them: THREE seats, with the advisor's own turn slow
 * enough that two siblings finish inside it, arriving in the reverse of the order they were
 * admitted.
 *
 * Sorting them would be the buffering D4 rejects: a fast seat's report waiting on a slower
 * seat's is a barrier reintroduced under a different name, and the routing log — stamped from
 * one counter at the moment of recording — would then disagree with the order the advisor was
 * told about them in.
 *
 * The timings are the mechanism, so they are deliberate rather than incidental: `#exchange`
 * polls every 250ms, and each gap here is at least three times that.
 */
test('two reports that arrive during one advisor turn are routed in arrival order', async (t) => {
  const repo = tempRepo(t)
  const lead = new FakeRotationSession('lead-1', 'lead', [
    '@seat seat-alpha: Alpha work.\n@seat seat-beta: Beta work.\n@seat seat-gamma: Gamma work.',
    'DONE',
    'DONE',
    'DONE',
    'DONE',
  ])
  const alpha = new FakeRotationSession('alpha-1', 'alpha', ['ack', 'ALPHA REPORT', 'NONE'])
  const beta = new FakeRotationSession('beta-1', 'beta', ['ack', 'BETA REPORT', 'NONE'])
  const gamma = new FakeRotationSession('gamma-1', 'gamma', ['ack', 'GAMMA REPORT', 'NONE'])
  const relay = await Relay.start({
    registry: registryOf({ lead, alpha, beta, gamma }),
    cwd: repo,
    lead: LEAD,
    implementer: SEATS[0],
    implementers: [...SEATS, { id: 'seat-gamma', agent: 'gamma', role: 'implementer' }],
    maxAdvisorTurns: 10,
  })
  try {
    // Admission order is alpha, beta, gamma. Arrival order is alpha, GAMMA, beta.
    alpha.delayMs = 0
    beta.delayMs = 2000
    gamma.delayMs = 1000
    // Slow for exactly one turn: the one carrying alpha's report. Both remaining seats finish
    // while the advisor is thinking, so the dispatcher comes back to two waiting reports rather
    // than to one. `onSend` runs before `send` reads `delayMs`, so this takes effect that turn.
    let sends = 0
    lead.onSend = () => {
      sends += 1
      lead.delayMs = sends === 2 ? 3000 : 0
    }

    assert.equal((await relay.run('Keep the work moving.')).reason, 'done')

    const carried = lead.received
      .map((m) => /(ALPHA|BETA|GAMMA) REPORT/.exec(m)?.[1])
      .filter((s): s is string => s !== undefined)
    assert.deepEqual(
      carried,
      ['ALPHA', 'GAMMA', 'BETA'],
      'the advisor hears reports in the order they arrived, not the order it asked for them',
    )
    // The routing log agrees with what the advisor was told, which is the property that makes
    // the log usable as the account of the run.
    assert.deepEqual(
      relay.log.filter((m) => m.kind === 'report').map((m) => m.from).slice(0, 3),
      ['seat-alpha', 'seat-gamma', 'seat-beta'],
    )
  } finally {
    await relay.stop()
  }
})

test('a task whose seat is busy is overtaken rather than holding the queue', async (t) => {
  const repo = tempRepo(t)
  const { relay, alpha, beta } = await twoSeatRun(repo, [
    '@seat seat-alpha: First alpha thing.\n@seat seat-alpha: Second alpha thing.\n@seat seat-beta: Beta thing.',
    'DONE',
    'DONE',
    'DONE',
    'DONE',
  ])
  try {
    alpha.delayMs = 1200

    /** Every task's state at the moment the third one is dispatched. */
    const atBetaSend: [string, string][][] = []
    beta.onSend = (message) => {
      if (!/Beta thing/.test(message)) return
      atBetaSend.push(relay.tasks().map((e) => [e.task.id, e.runtime.state]))
    }

    assert.equal((await relay.run('Keep the work moving.')).reason, 'done')

    assert.deepEqual(
      atBetaSend,
      [
        [
          ['t-1', 'running'],
          ['t-2', 'ready'],
          ['t-3', 'running'],
        ],
      ],
      'the third task must overtake the second, whose seat is busy, rather than wait behind it',
    )

    // And the overtaken task is not lost: it runs on its own seat once that seat is free.
    assert.deepEqual(placements(relay), [
      ['t-1', 'seat-alpha'],
      ['t-2', 'seat-alpha'],
      ['t-3', 'seat-beta'],
    ])
    assert.deepEqual(
      relay.tasks().map((e) => e.runtime.state),
      ['complete', 'complete', 'complete'],
      'every admitted task must finish, including the one that waited',
    )
  } finally {
    await relay.stop()
  }
})

test('a seat-targeted task goes to that seat, and a role-targeted one to the longest-idle seat', async (t) => {
  const repo = tempRepo(t)
  const { relay } = await twoSeatRun(repo, [
    '@seat seat-beta: Only beta can do this.',
    '@role implementer: Whoever is free.',
    'DONE',
  ])
  try {
    assert.equal((await relay.run('Keep the work moving.')).reason, 'done')

    // The first is the sharp one: `seat-alpha` sorts first and has been idle since the run
    // started, so a role target would have chosen it. Naming the seat is what sends the work
    // to the other one.
    assert.deepEqual(placements(relay), [
      ['t-1', 'seat-beta'],
      ['t-2', 'seat-alpha'],
    ])
    assert.deepEqual(
      relay.tasks().map((e) => e.task.target),
      [
        { kind: 'seat', seat: 'seat-beta' },
        { kind: 'role', role: 'implementer' },
      ],
      'the target recorded on the task is the one the advisor wrote',
    )
  } finally {
    await relay.stop()
  }
})

test('a reply with one bad directive admits nothing at all, not even the good one', async (t) => {
  const repo = tempRepo(t)
  // The first directive names a seat that exists and is perfectly well formed. A dispatcher
  // that admitted what parsed would run it — and the advisor, told only that its reply produced
  // no instruction, would have no idea that half of it had already been dispatched.
  const { relay } = await twoSeatRun(repo, [
    '@seat seat-alpha: This one is fine.\n@seat seat-nobody: This one is not.',
    'DONE',
  ])
  try {
    const outcome = await relay.run('Keep the work moving.')
    assert.notEqual(outcome.reason, 'done', 'an unattended run halts on a reply it cannot parse')

    assert.deepEqual(relay.tasks(), [], 'no task may be admitted from a reply that failed to parse')
    assert.deepEqual(
      relay.log.filter((m) => m.kind === 'instruction').map((m) => m.text),
      [],
      'and nothing may be delivered to a seat',
    )
    assert.ok(
      relay.log.some((m) => m.kind === 'note' && /advisor produced no instruction/.test(m.text)),
      'the failure is recorded in the words an empty instruction has always produced',
    )
    assert.deepEqual(
      relay.seats().map((s) => s.state),
      ['idle', 'idle'],
      'both seats must be left untouched',
    )
  } finally {
    await relay.stop()
  }
})

test('DONE while a seat is still working hands over the outstanding report instead of ending', async (t) => {
  const repo = tempRepo(t)
  const { relay, alpha } = await twoSeatRun(repo, [
    '@seat seat-alpha: Do the slow thing.\n@seat seat-beta: Do the quick thing.',
    // Said while alpha is still mid-turn. Ending here would discard a turn already paid for,
    // and would send the closing question to a seat that is running.
    'DONE',
    'DONE',
  ])
  try {
    alpha.delayMs = 1500
    const outcome = await relay.run('Keep the work moving.')
    assert.equal(outcome.reason, 'done', 'the run still ends, once nothing is in flight')

    assert.ok(
      relay.log.some((m) => m.kind === 'note' && /still outstanding — their reports come first/.test(m.text)),
      'the premature DONE must be recorded rather than silently ignored',
    )
    assert.deepEqual(
      relay.tasks().map((e) => e.runtime.state),
      ['complete', 'complete'],
      'the outstanding turn must be graded and integrated rather than abandoned',
    )
    assert.equal(
      relay.log.filter((m) => m.kind === 'report' && m.from === 'seat-alpha').length,
      1,
      'and its report must have been received',
    )
  } finally {
    await relay.stop()
  }
})

test('a default run admits one task per reply and never has two in flight', async (t) => {
  // D1's identity case, from the concurrency side. The same code path with one seat must
  // produce the serial run it always did: one task per advisor turn, dispatched, awaited,
  // reported, routed. Nothing here counts seats — the shape falls out of the seat table.
  const repo = tempRepo(t)
  const lead = new FakeRotationSession('lead-1', 'lead', ['Do the thing.', 'And the next thing.', 'DONE'])
  const impl = new FakeRotationSession('impl-1', 'impl', [...SEAT_REPLIES])
  const relay = await Relay.start({
    registry: registryOf({ lead, impl }),
    cwd: repo,
    lead: LEAD,
    implementer: { id: 'implementer', agent: 'impl', role: 'implementer' },
    maxAdvisorTurns: 5,
  })
  try {
    // Sampled on the instruction sends only. The briefing and the closing question are turns
    // the dispatcher does not schedule, and counting them would measure something else.
    const inFlight: number[] = []
    impl.onSend = (message) => {
      if (!/Do the thing\.|And the next thing\./.test(message)) return
      inFlight.push(relay.seats().filter((s) => s.state === 'running').length)
    }

    assert.equal((await relay.run('Keep the work moving.')).reason, 'done')
    assert.deepEqual(inFlight, [1, 1], 'a one-seat run never has more than one turn in flight')
    assert.deepEqual(placements(relay), [
      ['t-1', 'implementer'],
      ['t-2', 'implementer'],
    ])
    assert.deepEqual(
      relay.tasks().map((e) => e.task.target),
      [
        { kind: 'role', role: 'implementer' },
        { kind: 'role', role: 'implementer' },
      ],
      'an unaddressed reply still targets the role, as it always has',
    )
  } finally {
    await relay.stop()
  }
})

/**
 * The queue ceiling is all-or-none across a reply.
 *
 * Checked per decision, a reply whose fourth task crossed the ceiling ended the run with three
 * already admitted — `Task` records nothing would ever dispatch, runtimes stuck at `admitted`
 * forever, and a seat table that had never heard of them. That is exactly what putting the
 * check BEFORE the mutation was supposed to buy, defeated by doing it once per decision instead
 * of once per batch.
 */
test('a reply that would cross the queue ceiling admits none of itself', async (t) => {
  const repo = tempRepo(t)
  const { relay } = await twoSeatRun(
    repo,
    ['@seat seat-alpha: First.\n@seat seat-beta: Second.', 'DONE'],
    8,
    { ceilings: { maxQueueDepth: 1 } },
  )
  try {
    const outcome = await relay.run('Keep the work moving.')
    assert.equal(outcome.reason, 'ceiling', 'the ceiling must end the run')
    assert.deepEqual(relay.tasks(), [], 'a batch that cannot be admitted whole must not be admitted at all')
    assert.deepEqual(
      relay.log.filter((m) => m.kind === 'instruction').map((m) => m.text),
      [],
      'and nothing may have been delivered to a seat',
    )
    assert.deepEqual(relay.seats().map((s) => s.state), ['idle', 'idle'])
  } finally {
    await relay.stop()
  }
})

test('the same reply under a ceiling that fits admits all of itself', async (t) => {
  // The control. Without it the test above passes on a dispatcher that admits nothing ever.
  const repo = tempRepo(t)
  const { relay } = await twoSeatRun(
    repo,
    ['@seat seat-alpha: First.\n@seat seat-beta: Second.', 'DONE', 'DONE'],
    8,
    { ceilings: { maxQueueDepth: 2 } },
  )
  try {
    assert.equal((await relay.run('Keep the work moving.')).reason, 'done')
    assert.deepEqual(
      relay.tasks().map((e) => [e.runtime.seat, e.runtime.state]),
      [
        ['seat-alpha', 'complete'],
        ['seat-beta', 'complete'],
      ],
    )
  } finally {
    await relay.stop()
  }
})

/**
 * An ending stops ADMISSION. It does not abandon the turns already sent.
 *
 * Three endings, one property, and the property is D2's: a scope that stops the conclave is not
 * what any of these conditions carries. `advisor_escalated` is classified as stopping "admission
 * of new tasks; in-flight seats drain"; a budget and a ceiling bound what a run may START, not
 * what it may finish. Returning the moment the decision was made applied a conclave-wide scope
 * to all of them and left a note saying the abandoned reports were never received — which was
 * true, and was the bug rather than the mitigation.
 *
 * Each case puts the ending in the middle of a slow sibling's turn, which is the only moment at
 * which the difference is observable.
 */
for (const kase of [
  {
    what: 'the advisor-turn budget',
    // One advisor turn: the reply that admits both. The budget is therefore exhausted at the
    // top of the next iteration, while alpha is still working.
    replies: ['@seat seat-alpha: Slow work.\n@seat seat-beta: Quick work.', 'DONE', 'DONE'],
    turns: 1,
    ceilings: undefined,
    reason: 'budget',
    // Integrated and NOT routed (#537). The budget is a ceiling on advisor exchanges, so the
    // reports that come back while it drains reach no advisor -- handing them over was the
    // max+1th turn every budget-ended run took, its reply read by nobody. The work is still
    // graded and integrated, which is what "drains" promises; the record says the report went
    // unread instead of `complete` claiming it was routed.
    routed: false,
  },
  {
    what: 'a turn ceiling',
    replies: ['@seat seat-alpha: Slow work.\n@seat seat-beta: Quick work.', 'DONE', 'DONE'],
    turns: 8,
    // Reached after the briefings, the goal turn, the two work turns and the advisor turn that
    // carries the first report back — so it is checked while alpha is still mid-turn.
    ceilings: { maxTurns: 6 },
    reason: 'ceiling',
    routed: true,
  },
  {
    what: 'an advisor escalation',
    replies: ['@seat seat-alpha: Slow work.\n@seat seat-beta: Quick work.', 'ESCALATE: I need a human.', 'DONE'],
    turns: 8,
    ceilings: undefined,
    reason: 'escalated',
    routed: true,
  },
] as const) {
  test(`${kase.what} stops admission and drains the seat still working`, async (t) => {
    const repo = tempRepo(t)
    const { relay, alpha } = await twoSeatRun(repo, [...kase.replies], kase.turns, {
      ...(kase.ceilings ? { ceilings: { ...kase.ceilings } } : {}),
      seatReplies: { alpha: ['ack', 'ALPHA FINISHED', 'NONE', 'NONE'] },
    })
    try {
      alpha.delayMs = 1500
      const outcome = await relay.run('Keep the work moving.')
      assert.equal(outcome.reason, kase.reason, 'the run must end for the reason under test')

      // The seat that was still working finished, and every fact about it was recorded.
      const settledAs = kase.routed ? 'complete' : 'reported'
      assert.deepEqual(
        relay.tasks().map((e) => [e.runtime.seat, e.runtime.state]),
        [
          ['seat-alpha', settledAs],
          ['seat-beta', settledAs],
        ],
        'a turn already sent must be graded and integrated rather than abandoned',
      )
      assert.ok(
        relay.tasks().every((e) => e.runtime.integratedAt !== undefined),
        'every drained turn must have been integrated, routed to the advisor or not',
      )
      if (!kase.routed) {
        // Each report the drain brought back is noted as unread, by seat -- the record's account
        // of why these two tasks never became `complete`.
        for (const seat of ['seat-alpha', 'seat-beta']) {
          assert.ok(
            relay.log.some((m) => m.kind === 'note' && m.text.startsWith(`the advisor did not read ${seat}'s report (msg `)),
            `${seat}'s drained report must be recorded as unread: ${JSON.stringify(relay.log.filter((m) => m.kind === 'note').map((m) => m.text))}`,
          )
        }
      }
      // And its report reached the advisor, which is the half that makes the work usable.
      assert.ok(
        relay.log.some((m) => m.kind === 'report' && m.from === 'seat-alpha' && /ALPHA FINISHED/.test(m.text)),
        'the drained report must be in the routing log',
      )
      assert.deepEqual(lostTurnNotes(relay), [], 'nothing may be recorded as an unfinished turn')
    } finally {
      await relay.stop()
    }
  })
}

/**
 * And the ending SAYS which of those two runs it was (#190).
 *
 * The drain above is invisible in the outcome: a run that spent its budget with every report
 * in hand and a run that spent it with a seat mid-turn both ended `budget`, with a detail that
 * quoted the same number. They are not the same finding. The second was cut off while work was
 * still moving, and an operator deciding whether to raise the bound and resume is deciding
 * between exactly those two.
 *
 * It can only be read at the boundary, which is what makes it worth a test of its own: the
 * loop drains to nothing outstanding BEFORE it may end, so the same question asked where the
 * outcome is finally built answers "nothing was in flight" on every run, this one included.
 */
test('the advisor-turn budget says work was in flight when the seat it drained was still working', async (t) => {
  const repo = tempRepo(t)
  const { relay, alpha } = await twoSeatRun(repo, ['@seat seat-alpha: Slow work.\n@seat seat-beta: Quick work.', 'DONE', 'DONE'], 1, {
    seatReplies: { alpha: ['ack', 'ALPHA FINISHED', 'NONE', 'NONE'] },
  })
  // The same recording the `conclave relay` front-end makes, because the detail reaches
  // `status --json` only by being carried into the record -- a surface the returned outcome
  // cannot speak for.
  const recording = recordSession(relay, { repoRoot: repo, id: 'budget-inflight', goal: 'g', front: 'relay', startedAt: Date.now(), build: 'test-build' })
  try {
    // The one advisor turn admits both seats; the budget is therefore exhausted at the top of
    // the next iteration, while alpha is still typing. Coarse for the reason this file gives:
    // `#exchange` polls every 250ms, so the seat that must still be working is given more than
    // a second rather than a margin the poll interval could swallow.
    alpha.delayMs = 1500
    const outcome = await relay.run('Keep the work moving.')
    recording.set('ended', { outcome })
    await recording.close()

    assert.equal(outcome.reason, 'budget')

    // `status --json` FIRST, for the reason advisorTurns.test.ts gives at the other variant: it
    // is the surface an operator polls, the returned outcome cannot speak for it, and asserting
    // it ahead of the return value is what makes a broken phrase fail where the message names
    // the document instead of being masked by an identical claim about the outcome.
    const sessions = listSessions(repo)
    assert.equal(sessions.length, 1, 'the run must have recorded exactly one session')
    const recorded = sessions[0]!.status.outcome?.detail ?? ''
    assert.match(
      recorded,
      /work was in flight and was drained before the run ended/,
      'status --json on a budget spent while a seat was still working must say so',
    )
    assert.doesNotMatch(recorded, /no work was in flight/, 'and status --json must not claim every turn had reported')
    assert.equal(outcome.detail, recorded, 'the returned outcome and the recorded status must carry one detail, not two')
  } finally {
    await relay.stop()
  }
})

/**
 * An operator pause names the turns still outstanding when it is taken (#377).
 *
 * The pause is honoured at the dispatch boundary, the same place the budget branch above asks
 * `outstanding()` -- and for the same reason: at N>1 a sibling seat can still be mid-turn there.
 * The evidence is what the operator reads when deciding how to answer, so a fixed "no turn is in
 * flight" tells them nothing is running while a seat is typing. The pause is requested at the
 * moment the quick seat's report is handed to the advisor, while the slow seat is still working,
 * so it is consumed after advisor turn 2 with exactly one implementer turn outstanding.
 */
test('an operator pause taken while a sibling seat is mid-turn counts the turn in flight', async (t) => {
  const repo = tempRepo(t)
  const { relay, lead, alpha } = await twoSeatRun(repo, ['@seat seat-alpha: Slow work.\n@seat seat-beta: Quick work.', 'Noted.', 'DONE', 'DONE'], 8, {
    seatReplies: { alpha: ['ack', 'ALPHA FINISHED', 'NONE', 'NONE'] },
  })
  try {
    alpha.delayMs = 1500
    const run = relay.start('Keep the work moving.')

    /** Requested once, from inside the advisor's send, so the timing is the dispatcher's own. */
    let paused: ReturnType<typeof run.requestPause> | undefined
    let stateAtRequest: Record<string, string> | undefined
    lead.onSend = () => {
      if (paused) return
      const states = Object.fromEntries(relay.tasks().map((e) => [e.runtime.seat ?? e.task.id, e.runtime.state]))
      if (states['seat-beta'] !== 'reported' || states['seat-alpha'] !== 'running') return
      stateAtRequest = states
      paused = run.requestPause('the operator asked to pause')
    }

    // Bounded, so a fixture that never reaches the request fails here rather than hanging.
    const deadline = Date.now() + 10_000
    while (!paused && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
    assert.ok(paused, 'the pause must have been requested while alpha was still running')
    assert.deepEqual(stateAtRequest, { 'seat-alpha': 'running', 'seat-beta': 'reported' })

    const pause = await paused
    assert.ok(pause, 'requesting a pause must produce one')
    // Alpha is still working when the pause is in front of the operator, which is what makes
    // the count below a claim about THIS moment rather than one that happens to be true later.
    assert.equal(
      relay.tasks().find((e) => e.runtime.seat === 'seat-alpha')?.runtime.state,
      'running',
      'the slow seat must still be mid-turn while the pause is held',
    )

    assert.deepEqual(
      pause.evidence,
      ['advisor turn 2 of 8; 1 turn is in flight'],
      'the pause must keep its advisor-turn ordinal and count the implementer turn still outstanding',
    )
    await run.abort()
  } finally {
    await relay.stop()
  }
})

/**
 * A run that has decided to end does not offer the advisor turns it will never get (#190).
 *
 * The hand-back that routes a drained report goes through the same line as every other one, so
 * a notice attached there without asking whether the run is closing would tell the advisor it
 * had a final turn to plan with -- on a run whose ending was decided before that report even
 * arrived. It would be the most misleading place the sentence could possibly appear.
 *
 * The fixture has to be a real ending, and DONE is not one: DONE while a seat is still working
 * does not close the run, it hands the outstanding report over and asks again -- so the turn it
 * counts is a turn the advisor genuinely gets. A turn ceiling IS one. It fires at the top of
 * advisor turn 2 while alpha is mid-turn, the loop goes round once to drain, and the hand-back
 * lands on turn 4 of a bound of 4 -- the final turn, and the loudest of the two sentences.
 */
test('a report drained after the run has decided to end carries no turns-left notice', async (t) => {
  const repo = tempRepo(t)
  const { relay, lead, alpha } = await twoSeatRun(repo, ['@seat seat-alpha: Slow work.\n@seat seat-beta: Quick work.', 'DONE', 'DONE'], 4, {
    ceilings: { maxTurns: 6 },
    seatReplies: { alpha: ['ack', 'ALPHA FINISHED', 'NONE', 'NONE'] },
  })
  try {
    alpha.delayMs = 1500
    const outcome = await relay.run('Keep the work moving.')
    assert.equal(outcome.reason, 'ceiling', 'the run must have ended on the ceiling, with turns still on its advisor bound')

    const drained = lead.received.filter((m) => /ALPHA FINISHED/.test(m))
    assert.equal(drained.length, 1, 'the drained report must have reached the advisor exactly once')
    // Without this the assertion below would pass on a bound nowhere near its threshold, which
    // is a test that cannot fail rather than a gate that works.
    assert.notEqual(advisorTurnsLeftNotice(4, 4), '', 'the fixture is only meaningful if that turn would otherwise warn')
    assert.ok(
      !drained[0]!.includes(advisorTurnsLeftNotice(4, 4)),
      'a run that has already decided to end must not offer the advisor a turn it will never get',
    )
  } finally {
    await relay.stop()
  }
})

/**
 * A seat-scoped condition stops that seat. It must not take an unrelated one with it.
 *
 * `implementer_unanswered` is classified `{kind: 'participant', participantId}` — the narrowest
 * scope there is. Unattended it ends the run, which is the front-end's rule and not this one's;
 * what must not happen is the OTHER seat's turn being discarded on the way out. That seat is
 * answering a different instruction and knows nothing about the question that was asked.
 */
test('a seat-scoped halt does not discard an unrelated seat that is still working', async (t) => {
  const repo = tempRepo(t)
  const { relay, alpha } = await twoSeatRun(
    repo,
    ['@seat seat-alpha: Slow work.\n@seat seat-beta: Quick work.', 'DONE', 'DONE'],
    8,
    {
      seatReplies: {
        alpha: ['ack', 'ALPHA FINISHED', 'NONE', 'NONE'],
        // The quick seat asks a build-changing question, which halts the run on ITS scope while
        // the slow seat is still mid-turn.
        beta: ['ack', 'Started it.\nUNANSWERED: should this go under /v1 or /v2?', 'NONE', 'NONE'],
      },
    },
  )
  try {
    alpha.delayMs = 1500
    const outcome = await relay.run('Keep the work moving.')
    assert.equal(outcome.reason, 'escalated', 'unattended, the question ends the run')
    assert.match(outcome.detail ?? '', /UNANSWERED/, 'and it ends on the question that was asked')

    // The blocked seat's own task is left exactly where the halt left it — ungraded, because
    // the halt happened before grading, which is what it did before any of this changed.
    const byId = Object.fromEntries(relay.tasks().map((e) => [e.runtime.seat, e.runtime.state]))
    assert.equal(byId['seat-beta'], 'reported', 'the seat that asked the question stops there')
    // The unrelated seat finished, was graded and integrated, and its report was routed.
    assert.equal(byId['seat-alpha'], 'complete', 'the other seat must not be terminated by it')
    assert.ok(
      relay.log.some((m) => m.kind === 'report' && m.from === 'seat-alpha' && /ALPHA FINISHED/.test(m.text)),
      'the unrelated report must have been received',
    )
    assert.deepEqual(lostTurnNotes(relay), [], 'and nothing may be recorded as an unfinished turn')
  } finally {
    await relay.stop()
  }
})

// ---------------------------------------------------------------------------
// The event stream while a halted run drains (#464).
//
// `#halt` settles the ending while other seats may still be in a turn. It used to finish the
// stream there too, so their `turn_end` was refused and every subscriber was left believing the
// seat was still working. `holdTurn` keeps the drain open for exactly as long as a test needs.
// ---------------------------------------------------------------------------

async function waitFor(what: string, done: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

/** Everything a live subscriber is given, and whether its iteration has completed. */
function follow(relay: Relay): { events: RelayEvent[]; finished: () => boolean } {
  const events: RelayEvent[] = []
  let finished = false
  void (async () => {
    for await (const e of relay.observe()) events.push(e)
    finished = true
  })()
  return { events, finished: () => finished }
}

/** Alpha held in its turn while beta's question halts the run. */
async function haltWithAlphaHeld(t: TestContext, checks?: string[], alphaReplies = ['ack', 'ALPHA FINISHED', 'NONE', 'NONE']) {
  const made = await twoSeatRun(tempRepo(t), ['@seat seat-alpha: Slow work.\n@seat seat-beta: Ask something.', 'DONE'], 8, {
    ...(checks ? { checks } : {}),
    seatReplies: {
      alpha: alphaReplies,
      beta: ['ack', 'UNANSWERED: which storage should this use?', 'NONE', 'NONE'],
    },
  })
  // Turn 0 is the briefing.
  made.alpha.holdTurn = 1
  t.after(() => made.relay.stop())
  return { ...made, seen: follow(made.relay) }
}

/** The stream carried alpha's drained `turn_end`, then exactly one `run_end`, then nothing. */
function assertDrainedThenEnded(events: RelayEvent[], from: number): Extract<RelayEvent, { type: 'run_end' }> {
  const ended = events.slice(from).findIndex((e) => e.type === 'activity' && e.participant === 'seat-alpha' && e.event.type === 'turn_end')
  assert.ok(ended >= 0, 'the draining seat\'s turn_end must reach a live subscriber')
  assert.equal(events.filter((e) => e.type === 'run_end').length, 1, 'the run ends once')
  const last = events.at(-1)
  assert.ok(last?.type === 'run_end', `run_end must be the last event; it was ${last?.type}`)
  return last
}

test('an aborted run keeps its stream open until the seat still working has finished (#464)', async (t) => {
  const { relay, alpha, seen } = await haltWithAlphaHeld(t)
  const run = relay.start('Keep the work moving.')
  assert.equal((await run.untilPause())?.reason, 'implementer_unanswered')
  assert.ok(alpha.holding, 'alpha must still be in its turn, or there is nothing to drain')

  let returned = false
  const aborting = run.abort('enough').then((o) => ((returned = true), o))
  await waitFor('the abort to settle the outcome', () => relay.outcome !== undefined)
  // No further wait is needed to prove an absence: a premature `run_end` would be emitted in the
  // same step that set the outcome, and `waitFor` looks again only after a timer, by which time
  // the subscriber has been handed it.
  assert.equal(returned, false, 'abort still waits for the drain')
  assert.equal(seen.events.some((e) => e.type === 'run_end'), false, 'the run is not over while a seat is working')
  const from = seen.events.length

  alpha.releaseTurn()
  assert.deepEqual(await aborting, { reason: 'stopped', detail: 'enough' })
  await waitFor('the subscription to end', seen.finished)
  const end = assertDrainedThenEnded(seen.events, from)
  assert.deepEqual([end.reason, end.detail], ['stopped', 'enough'])
  assert.equal(seen.events.some((e) => e.type === 'resume'), false, 'an abort is not a resume')
  assert.equal(relay.droppedAfterEnd, 0, 'nothing the draining seat said was refused')
})

test('stopping a relay while an abort drains still ends the stream, once, with the abort (#464)', async (t) => {
  const { relay, alpha, seen } = await haltWithAlphaHeld(t)
  const run = relay.start('Keep the work moving.')
  await run.untilPause()
  const aborting = run.abort('enough')
  await waitFor('the abort to settle the outcome', () => relay.outcome !== undefined)
  assert.ok(alpha.holding, 'alpha never finishes here: stop() takes its session away')

  await relay.stop()
  assert.deepEqual(await aborting, { reason: 'stopped', detail: 'enough' })
  await waitFor('the subscription to end', seen.finished)
  const ends = seen.events.filter((e) => e.type === 'run_end')
  assert.deepEqual(ends.map((e) => [e.reason, e.detail]), [['stopped', 'enough']])
  assert.equal(seen.events.at(-1)?.type, 'run_end')
})

test('an unattended halt that drains into a red tree says so in its run_end too (#464)', async (t) => {
  // No handle, so the halt ends the run itself. Alpha's merge happens after that, which is why
  // the ending has to be amended on the stream and not only in what the caller is handed.
  const { relay, alpha, seen } = await haltWithAlphaHeld(t, ['false'])
  alpha.onSend = () => writeFileSync(join(relay.worktrees!.seats[0]!.worktreePath, 'alpha.txt'), 'work\n')
  const running = relay.run('Keep the work moving.')
  await waitFor('the halt to settle the outcome', () => relay.outcome !== undefined)
  assert.ok(alpha.holding, 'alpha must still be in its turn, or the tree was already red')
  const from = seen.events.length

  alpha.releaseTurn()
  const outcome = await running
  await waitFor('the subscription to end', seen.finished)
  const end = assertDrainedThenEnded(seen.events, from)
  assert.equal(outcome.reason, 'escalated')
  assert.match(outcome.detail ?? '', /fails its configured checks/)
  assert.deepEqual({ reason: end.reason, detail: end.detail }, outcome, 'the stream and the caller are told one ending')
  assert.deepEqual(relay.outcome, outcome)
})

// ---------------------------------------------------------------------------
// A halt that arrives while an abort drains (#471).
//
// The abort settles the outcome as `stopped` and the run waits for the seat still in a turn. When
// that seat came back with something that halts, the run paused AGAIN and `abort()` rejected,
// although nothing the second condition could lead to would change how the run ends. Recorded,
// then, and put to nobody.
// ---------------------------------------------------------------------------

/**
 * The record a late halt must leave: its reason and detail, said to have arrived after the run
 * ended, and said not to have been put to anyone.
 *
 * Matched loosely on purpose: the test is about WHAT the note says, not its exact phrasing.
 */
function lateHaltNotes(relay: Relay, reason: string): string[] {
  return relay.log
    .filter((m) => m.kind === 'note' && m.text.includes(reason))
    .map((m) => m.text)
    .filter((text) => /after the run (had )?ended/i.test(text) && /not (been )?put/i.test(text))
}

for (const kase of [
  {
    what: 'a question',
    reason: 'implementer_unanswered',
    detail: /a second question\?/,
    alphaReplies: ['ack', 'UNANSWERED: a second question?', 'NONE', 'NONE'],
    arrange: (_alpha: FakeRotationSession) => {},
  },
  {
    what: 'an incomplete turn',
    reason: 'turn_incomplete',
    detail: /seat-alpha turn ended/,
    alphaReplies: undefined,
    arrange: (alpha: FakeRotationSession) => {
      alpha.endTurn = {
        index: 1,
        verdict: { outcome: 'cancelled', confidence: 'proven', provenance: [{ source: 'hook', detail: 'Stop' }] },
      }
    },
  },
] as const) {
  test(`${kase.what} from a seat drained after an abort is recorded and put to nobody (#471)`, async (t) => {
    const { relay, alpha, seen } = await haltWithAlphaHeld(t, undefined, kase.alphaReplies && [...kase.alphaReplies])
    kase.arrange(alpha)
    const run = relay.start('Keep the work moving.')
    assert.equal((await run.untilPause())?.reason, 'implementer_unanswered')
    assert.ok(alpha.holding, 'alpha must still be in its turn, or there is nothing to drain')

    const aborting = run.abort('enough')
    await waitFor('the abort to settle the outcome', () => relay.outcome !== undefined)
    const from = seen.events.length
    alpha.releaseTurn()

    assert.deepEqual(await aborting, { reason: 'stopped', detail: 'enough' }, 'the abort is what ends the run')
    assert.equal(run.state, 'ended', 'and it is not paused again')
    await waitFor('the subscription to end', seen.finished)

    // Recorded: the drain must not swallow what the seat said, only decline to ask about it.
    const late = lateHaltNotes(relay, kase.reason)
    assert.equal(late.length, 1, `one note records the late ${kase.reason}; the log said:\n${relay.log.map((m) => m.text).join('\n')}`)
    assert.match(late[0]!, kase.detail, 'and it carries the condition\'s own detail')
    assert.equal(
      // About the LATE condition: beta's question was a real pause, and its note is correct.
      relay.log.some((m) => m.kind === 'note' && m.text.startsWith(`paused (${kase.reason})`) && kase.detail.test(m.text)),
      false,
      'a pause that was never raised must not be logged as one',
    )
    assert.equal(seen.events.slice(from).some((e) => e.type === 'pause'), false, 'nobody is shown a pause after the abort')

    const end = assertDrainedThenEnded(seen.events, from)
    assert.deepEqual([end.reason, end.detail], ['stopped', 'enough'])
  })
}

// The third way in, and the one where the fix changed a CALLER. A rotation candidate reaches
// `#halt` through `#considerRotation`, whose truthy return makes the loop RETURN -- so a late
// candidate, now answered with the outcome the abort already settled, would end the loop there
// and leave the drained seat's completion unprocessed, unless the call site knows the run had
// ended before it asked.
test('a rotation candidate from a seat drained after an abort is recorded, and the drain still completes (#471)', async (t) => {
  // Armed checks with the default `onDegradation: 'candidate'`: the path that asks rather than
  // rotates, which is the one that reaches `#halt`.
  const { relay, alpha, seen } = await haltWithAlphaHeld(t, ['exit 0'])
  // The held turn compacts, so its completion is assessed as a candidate during the drain.
  alpha.compactOnTurn = 1
  const run = relay.start('Keep the work moving.')
  assert.equal((await run.untilPause())?.reason, 'implementer_unanswered')
  assert.ok(alpha.holding, 'alpha must still be in its turn, or there is nothing to drain')

  const aborting = run.abort('enough')
  await waitFor('the abort to settle the outcome', () => relay.outcome !== undefined)
  const from = seen.events.length
  alpha.releaseTurn()

  assert.deepEqual(await aborting, { reason: 'stopped', detail: 'enough' }, 'the abort is what ends the run')
  assert.equal(run.state, 'ended', 'and it is not paused again')
  await waitFor('the subscription to end', seen.finished)

  const late = lateHaltNotes(relay, 'rotation_candidate')
  assert.equal(late.length, 1, `one note records the late candidate; the log said:\n${relay.log.map((m) => m.text).join('\n')}`)
  assert.match(late[0]!, /seat-alpha compacted/, 'and it carries the condition\'s own detail')
  assert.equal(seen.events.slice(from).some((e) => e.type === 'pause'), false, 'nobody is shown a pause after the abort')

  // The drain went on past the candidate: alpha's completion was integrated and its report routed,
  // which is the part a loop that returned at the candidate never reaches.
  const byId = Object.fromEntries(relay.tasks().map((e) => [e.runtime.seat, e.runtime.state]))
  assert.equal(byId['seat-alpha'], 'complete', 'the drained seat\'s completion must be processed past the candidate')
  assert.ok(
    relay.log.some((m) => m.kind === 'report' && m.from === 'seat-alpha' && /ALPHA FINISHED/.test(m.text)),
    'and its report received',
  )

  const end = assertDrainedThenEnded(seen.events, from)
  assert.deepEqual([end.reason, end.detail], ['stopped', 'enough'])
})


// ---------------------------------------------------------------------------
// An abort accepted MID-TURN, with no pause open (#523).
//
// #471's cases abort at a pause, which settles the outcome at once. With no pause to release,
// `abort()` only asks the loop to stop: the run is still `running` and has no outcome until the
// loop next reads that request, and the held seat's turn comes back BEFORE it does. So the
// condition arrives on a run that is ending and has not ended, and its record has to say that.
// ---------------------------------------------------------------------------

/** Alpha held in the run's first working turn, an abort accepted there, then alpha's reply let go. */
async function abortMidTurn(t: TestContext, reply: string) {
  const { relay, lead, alpha } = await twoSeatRun(tempRepo(t), ['@seat seat-alpha: Write the parser.', 'Noted.', 'DONE'], 8, {
    seatReplies: { alpha: ['ack', reply, 'NONE', 'NONE'] },
  })
  t.after(() => relay.stop())
  alpha.holdTurn = 1 // Turn 0 is the briefing.
  const seen = follow(relay)
  const run = relay.start('Keep the work moving.')
  await waitFor('alpha to be in its first working turn', () => alpha.holding)
  const leadBefore = lead.received.length

  // Settled into a value: `abort()` REJECTS if the run pauses, which is the defect, and the
  // assertion on the pause below says so better than an unhandled rejection would.
  const aborting = run.abort('enough').then(
    (outcome) => ({ outcome }),
    (error: unknown) => ({ error }),
  )
  assert.equal(run.state, 'running', 'precondition: accepted mid-turn, so nothing has ended yet')
  assert.equal(relay.outcome, undefined, 'precondition: and no outcome is settled, unlike an abort at a pause')

  // Asked for before the turn is let go, so it resolves with the FIRST pause this run ever has,
  // or with `undefined` once the run ends without one.
  const everPaused = run.untilPause()
  alpha.releaseTurn()
  const pause = await everPaused
  assert.equal(pause, undefined, `no pause may open once an abort is accepted; got ${pause?.reason}: ${pause?.detail}`)
  const settled = await aborting
  assert.ok('outcome' in settled, `the abort must resolve; it rejected with ${'error' in settled ? String(settled.error) : ''}`)
  assert.equal(settled.outcome.reason, 'stopped', 'the abort is what ends the run')
  assert.equal(settled.outcome.detail, 'enough', 'carrying the operator\'s detail, as an abort at a pause does (#532)')
  assert.equal(run.state, 'ended')
  await waitFor('the subscription to end', seen.finished)
  assert.equal(seen.events.some((e) => e.type === 'pause'), false, 'nobody is shown a pause')
  assert.equal(relay.log.some((m) => m.text.startsWith('paused (')), false, 'and none is logged')
  const end = assertDrainedThenEnded(seen.events, 0)
  assert.equal(end.detail, 'enough', 'and run_end carries the same detail (#532)')
  return { relay, toLead: lead.received.slice(leadBefore) }
}

/** Notes saying a condition was put to nobody, whatever they give as the reason. */
function notPutNotes(relay: Relay): string[] {
  return relay.log.filter((m) => m.kind === 'note' && /not (been )?put/i.test(m.text)).map((m) => m.text)
}

test('a question from the seat an abort was accepted under is recorded and opens no pause (#523)', async (t) => {
  const { relay, toLead } = await abortMidTurn(t, 'UNANSWERED: which parser should I write?')

  const late = notPutNotes(relay)
  assert.equal(late.length, 1, `one note records the late question; the log said:\n${relay.log.map((m) => m.text).join('\n')}`)
  assert.match(late[0]!, /implementer_unanswered/)
  assert.match(late[0]!, /which parser should I write\?/, 'carrying the condition\'s own detail')
  // What was true when it arrived: an abort had been accepted, and the run was ending.
  assert.match(late[0]!, /abort/i, 'it names the abort')
  assert.match(late[0]!, /accepted/i, 'as accepted')
  assert.match(late[0]!, /\bending\b/i, 'and the run as ending')
  assert.doesNotMatch(late[0]!, /after the run (had )?ended/i, 'the run had not ended when this arrived')

  // What `#halt` RETURNS, observed. An outcome means "this completion stops here"; `undefined`
  // means "an operator resumed", and the loop would then grade and integrate the turn and route
  // the question to the advisor as an ordinary report. The control below does all of that.
  assert.deepEqual(
    relay.tasks().map((e) => [e.runtime.seat, e.runtime.state]),
    [['seat-alpha', 'reported']],
    'the completion stops at the question rather than carrying on as if it had been answered',
  )
  assert.deepEqual(toLead, [], 'and the question is not routed to the advisor as a report')
})

test('a plain reply from the seat an abort was accepted under drains and ends the run (#523, control)', async (t) => {
  const { relay, toLead } = await abortMidTurn(t, 'Wrote it.')
  assert.deepEqual(notPutNotes(relay), [], 'there was no condition to record')
  assert.deepEqual(
    relay.tasks().map((e) => [e.runtime.seat, e.runtime.state]),
    [['seat-alpha', 'complete']],
    'an ordinary completion is still graded and integrated',
  )
  assert.equal(toLead.length, 1)
  assert.match(toLead[0]!, /Wrote it\./, 'and its report still reaches the advisor')
})

test('a question after a mid-turn abort leaves the stream open for the other seat still working (#523)', async (t) => {
  const { relay, alpha, beta } = await twoSeatRun(tempRepo(t), ['@seat seat-alpha: Ask something.\n@seat seat-beta: Slow work.', 'DONE', 'DONE'], 8, {
    seatReplies: { alpha: ['ack', 'UNANSWERED: which parser should I write?', 'NONE'], beta: ['ack', 'BETA FINISHED', 'NONE'] },
  })
  t.after(() => relay.stop())
  alpha.holdTurn = 1
  beta.holdTurn = 1
  const seen = follow(relay)
  const run = relay.start('Keep the work moving.')
  await waitFor('both seats to be in their working turns', () => alpha.holding && beta.holding)
  const aborting = run.abort('enough')
  alpha.releaseTurn()
  await waitFor('the late question to be recorded', () => notPutNotes(relay).length > 0)
  assert.ok(beta.holding, 'beta must still be in its turn, or there is nothing to drain')
  assert.equal(seen.events.some((e) => e.type === 'run_end'), false, 'the run is not over while a seat is working')

  beta.releaseTurn()
  assert.equal((await aborting).reason, 'stopped')
  await waitFor('the subscription to end', seen.finished)
  assert.equal(seen.events.filter((e) => e.type === 'run_end').length, 1)
  assert.equal(seen.events.at(-1)?.type, 'run_end')
  assert.equal(relay.droppedAfterEnd, 0, 'nothing the draining seat said was refused')
  assert.deepEqual(lostTurnNotes(relay), [])
  assert.deepEqual(
    relay.tasks().map((e) => [e.runtime.seat, e.runtime.state]),
    [
      ['seat-alpha', 'reported'],
      ['seat-beta', 'complete'],
    ],
  )
})

/** Settled into a value, with whether it has settled yet: an abort that rejects is a finding. */
function tracked<T>(p: Promise<T>): { settled: Promise<{ value: T } | { error: unknown }>; done: () => boolean } {
  let done = false
  const settled = p.then(
    (value) => ((done = true), { value }),
    (error: unknown) => ((done = true), { error }),
  )
  return { settled, done: () => done }
}

/** The resolved value of a `tracked` promise, or a failure naming what it rejected with. */
async function valueOf<T>(what: string, t: ReturnType<typeof tracked<T>>): Promise<T> {
  const s = await t.settled
  assert.ok('value' in s, `${what} must resolve; it rejected with ${'error' in s ? String(s.error) : ''}`)
  return s.value
}

/**
 * Both seats held in their first working turns, an abort accepted there, alpha let go with a
 * plain reply: the run has settled its outcome and is draining beta, who is still held (#533).
 */
async function abortDrainHoldingBeta(t: TestContext) {
  const { relay, alpha, beta } = await twoSeatRun(tempRepo(t), ['@seat seat-alpha: Quick work.\n@seat seat-beta: Slow work.', 'Noted.', 'DONE', 'DONE'], 8, {
    seatReplies: { alpha: ['ack', 'ALPHA FINISHED', 'NONE'], beta: ['ack', 'BETA FINISHED', 'NONE'] },
  })
  t.after(() => relay.stop())
  alpha.holdTurn = 1 // Turn 0 is the briefing.
  beta.holdTurn = 1
  const seen = follow(relay)
  const run = relay.start('Keep the work moving.')
  await waitFor('both seats to be in their working turns', () => alpha.holding && beta.holding)

  const aborting = tracked(run.abort('enough'))
  assert.equal(run.state, 'running', 'precondition: accepted mid-turn, so nothing has ended yet')
  alpha.releaseTurn()
  // Settling the outcome is the step that would also end the stream undrained; `waitFor` looks
  // again only after a timer, by which time an abort that did not wait has resolved.
  await waitFor('the abort to settle the outcome', () => relay.outcome !== undefined || aborting.done())
  assert.ok(beta.holding, 'precondition: beta is still in its turn, so there is something to drain')
  assert.equal(aborting.done(), false, 'abort() must not resolve while beta is still working')
  assert.equal(seen.events.some((e) => e.type === 'run_end'), false, 'the run is not over while a seat is working')
  return { relay, beta, seen, run, aborting }
}

test('a plain reply after a mid-turn abort leaves the run draining the other seat still working (#533)', async (t) => {
  // The control case of the question test above is the one that was broken: with no condition to
  // halt on, the loop's own stop check read the abort and ended undrained, abandoning beta's turn.
  const { relay, beta, seen, run, aborting } = await abortDrainHoldingBeta(t)
  const from = seen.events.length

  // A second abort during the drain asks for what is already happening: it waits with the first.
  const again = tracked(run.abort('enough, again'))
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(again.done(), false, 'a second abort() must not resolve while beta is still working either')
  assert.equal(seen.events.some((e) => e.type === 'run_end'), false, 'nor end the run')

  beta.releaseTurn()
  const first = await valueOf('the abort', aborting)
  assert.deepEqual(first, { reason: 'stopped', detail: 'enough' }, 'the abort is what ends the run, with its detail (#532)')
  assert.deepEqual(await valueOf('the second abort', again), first, 'and both calls are given the one ending')
  await waitFor('the subscription to end', seen.finished)
  assert.ok(
    seen.events.slice(from).some((e) => e.type === 'activity' && e.participant === 'seat-beta' && e.event.type === 'turn_end'),
    'beta\'s drained turn_end must reach a live subscriber',
  )
  const ends = seen.events.filter((e) => e.type === 'run_end')
  assert.deepEqual(ends.map((e) => [e.reason, e.detail]), [['stopped', 'enough']], 'the run ends once, with the first abort\'s detail (#532)')
  assert.equal(seen.events.at(-1)?.type, 'run_end', 'and run_end is the last event')
  assert.equal(relay.droppedAfterEnd, 0, 'nothing the draining seat said was refused')
  assert.deepEqual(lostTurnNotes(relay), [], 'no seat turn is abandoned')
  assert.deepEqual(
    relay.tasks().map((e) => [e.runtime.seat, e.runtime.state]),
    [
      ['seat-alpha', 'complete'],
      ['seat-beta', 'complete'],
    ],
  )
})

test('of two aborts accepted mid-turn before the loop reads either, the first one\'s detail ends the run (#532)', async (t) => {
  // Both accepted while both seats are held, so the loop has read neither: unlike the second abort
  // in the #533 drain test, which arrives once the outcome is already settled, this one could still
  // change what the run ends with.
  const { relay, alpha, beta } = await twoSeatRun(tempRepo(t), ['@seat seat-alpha: Quick work.\n@seat seat-beta: Slow work.', 'Noted.', 'DONE', 'DONE'], 8, {
    seatReplies: { alpha: ['ack', 'ALPHA FINISHED', 'NONE'], beta: ['ack', 'BETA FINISHED', 'NONE'] },
  })
  t.after(() => relay.stop())
  alpha.holdTurn = 1 // Turn 0 is the briefing.
  beta.holdTurn = 1
  const seen = follow(relay)
  const run = relay.start('Keep the work moving.')
  await waitFor('both seats to be in their working turns', () => alpha.holding && beta.holding)

  const first = tracked(run.abort('first'))
  const second = tracked(run.abort('second'))
  assert.equal(run.state, 'running', 'precondition: both accepted mid-turn, so nothing has ended yet')
  assert.equal(relay.outcome, undefined, 'precondition: and no outcome is settled')
  alpha.releaseTurn()
  beta.releaseTurn()

  assert.deepEqual(await valueOf('the first abort', first), { reason: 'stopped', detail: 'first' })
  assert.deepEqual(await valueOf('the second abort', second), { reason: 'stopped', detail: 'first' }, 'the second is told the first one\'s ending')
  await waitFor('the subscription to end', seen.finished)
  const ends = seen.events.filter((e) => e.type === 'run_end')
  assert.deepEqual(ends.map((e) => [e.reason, e.detail]), [['stopped', 'first']], 'one run_end, with the first abort\'s detail')
  assert.equal(seen.events.at(-1)?.type, 'run_end')
})

test('stopping the relay while a mid-turn abort drains ends the run once (#533)', async (t) => {
  const { relay, beta, seen, aborting } = await abortDrainHoldingBeta(t)

  // Beta is never released: `stop()` takes its session away, which is the undrained ending.
  const stopping = tracked(relay.stop())
  await valueOf('stop()', stopping)
  assert.equal((await valueOf('the abort', aborting)).reason, 'stopped', 'the abort settles with the run')
  assert.ok(beta.holding, 'beta\'s turn was never released; the close ended it')
  await waitFor('the subscription to end', seen.finished)
  const ends = seen.events.filter((e) => e.type === 'run_end')
  assert.deepEqual(ends.map((e) => e.reason), ['stopped'], 'exactly one run_end')
  assert.equal(seen.events.at(-1)?.type, 'run_end', 'and it is the last event')
  // `stop()` does not wait for the drain, and the run says what that cost: beta's report.
  const lost = lostTurnNotes(relay)
  assert.equal(lost.length, 1, `one unfinished-turn note; the log said:\n${relay.log.map((m) => m.text).join('\n')}`)
  assert.match(lost[0]!, /1 seat turn\(s\) unfinished: t-2\b/, 'naming beta\'s task')
})

test('stopping the relay with two seats mid-turn does not wait for either turn (#533)', async (t) => {
  // The other half of the split: `stop()` closes the sessions out from under these turns, so it
  // is the one ending that does not drain, and an abort draining must not have made it one.
  //
  // This pins the BEHAVIOUR, not the loop's `#stopped` branch, and no test can pin that branch:
  // making it drain changes nothing observable. `stop()` has already ended the run undrained,
  // closed the stream and settled the handle before it closes the sessions, and each held turn's
  // poll then throws `TurnAbandonedError` on the close signal, which leaves the loop by its
  // `catch` before it is back at the stop check. Probed during #533: across this file and
  // `stopWhilePaused.test.ts` that branch is never reached, and the suite stays green with it
  // made to drain.
  const { relay, alpha, beta } = await twoSeatRun(tempRepo(t), ['@seat seat-alpha: Slow work.\n@seat seat-beta: Slow work.', 'DONE', 'DONE'], 8, {
    seatReplies: { alpha: ['ack', 'ALPHA FINISHED', 'NONE'], beta: ['ack', 'BETA FINISHED', 'NONE'] },
  })
  t.after(() => relay.stop())
  alpha.holdTurn = 1 // Turn 0 is the briefing.
  beta.holdTurn = 1
  const seen = follow(relay)
  const run = relay.start('Keep the work moving.')
  await waitFor('both seats to be in their working turns', () => alpha.holding && beta.holding)

  // Neither turn is ever released: if `stop()` waited for one, this would not resolve.
  await valueOf('stop()', tracked(relay.stop()))
  assert.ok(alpha.holding && beta.holding, 'both turns were still held when stop() returned')
  assert.equal(run.state, 'ended')
  assert.equal((await run.result()).reason, 'stopped')
  await waitFor('the subscription to end', seen.finished)
  const ends = seen.events.filter((e) => e.type === 'run_end')
  assert.deepEqual(ends.map((e) => e.reason), ['stopped'], 'exactly one run_end')
  assert.equal(seen.events.at(-1)?.type, 'run_end', 'and it is the last event')
  const lost = lostTurnNotes(relay)
  assert.equal(lost.length, 1, `one unfinished-turn note; the log said:\n${relay.log.map((m) => m.text).join('\n')}`)
  assert.match(lost[0]!, /2 seat turn\(s\) unfinished: /, 'counting both held turns')
  const held = relay.tasks().map((e) => e.task.id)
  assert.equal(held.length, 2, 'precondition: one task per seat')
  for (const id of held) assert.match(lost[0]!, new RegExp(`\\b${id}\\b`), `naming ${id}`)
})

/**
 * A seat whose held turn ends INSIDE its graceful close, and which says when the relay has read it.
 *
 * The shape of #526, made deterministic. `stop()` closes the participants in order, the advisor
 * first, so by the time this seat's close runs the loop has already been thrown out of its advisor
 * turn and has written the unfinished-turn note naming this seat's task. The turn then ends here,
 * after the note, which is what a real adapter reconciling its transcript on close does. A turn
 * released by the test after `stop()` returned would not show this: its poll has already been
 * abandoned on the close signal, so it produces no report to land late.
 *
 * `consumed` is the observable end of the turn: `#exchangeTurn` reads the snapshot once, after
 * `turn_end`, and everything from that read to the report being recorded is synchronous or
 * microtask-bound -- so one macrotask after it, the turn has finished whatever it was going to do.
 */
class LateEndingSeat extends FakeRotationSession {
  #released = false
  consumed = false
  override async close(mode?: Parameters<FakeRotationSession['close']>[0]): Promise<void> {
    if (this.holding) {
      this.#released = true
      this.releaseTurn()
    }
    await super.close(mode)
  }
  override async snapshot(): ReturnType<FakeRotationSession['snapshot']> {
    // Only the turn's own read: anything else that snapshots the seat after the close is not the
    // turn finishing, and counting it would end the wait early.
    const fromExchange = new Error().stack?.includes('#exchangeTurn') ?? false
    const snap = await super.snapshot()
    if (this.#released && fromExchange) this.consumed = true
    return snap
  }
}

test('a seat turn that ends after the run has ended is not recorded as a report to the advisor (#526)', async (t) => {
  // Alpha reports and the advisor's turn that reads it is held; beta is still mid-turn. `stop()`
  // throws the loop out of that advisor turn, so the loop's `finally` names beta's task as
  // unfinished -- "their reports never reached the advisor" -- and only then does beta's turn end.
  // Measured before the fix: the report was recorded anyway, `to: ['advisor']`, after the note
  // that said it never arrived, and `--resume` replays the log as what was said.
  const lead = new FakeRotationSession('lead-1', 'lead', ['@seat seat-alpha: Quick work.\n@seat seat-beta: Slow work.', 'Noted.', 'DONE', 'DONE'])
  const alpha = new FakeRotationSession('alpha-1', 'alpha', ['ack', 'ALPHA FINISHED', 'NONE'])
  const beta = new LateEndingSeat('beta-1', 'beta', ['ack', 'BETA FINISHED', 'NONE'])
  const relay = await Relay.start({
    registry: registryOf({ lead, alpha, beta }),
    cwd: tempRepo(t),
    lead: LEAD,
    implementer: SEATS[0],
    implementers: [...SEATS],
    maxAdvisorTurns: 8,
  })
  t.after(() => relay.stop())
  lead.holdTurn = 1 // Turn 0 answers the goal; turn 1 is the one handed alpha's report.
  beta.holdTurn = 1 // Turn 0 is the briefing.
  const run = relay.start('Keep the work moving.')
  await waitFor('the advisor to be reading alpha\'s report while beta works', () => lead.holding && beta.holding)

  await valueOf('stop()', tracked(relay.stop()))
  assert.equal((await run.result()).reason, 'stopped')
  await waitFor('beta\'s late turn to be read by the relay', () => beta.consumed)
  await new Promise((r) => setImmediate(r))

  const at = relay.log.findIndex((m) => m.kind === 'note' && /turn\(s\) unfinished/.test(m.text))
  const dump = relay.log.map((m) => `${m.seq} ${m.kind} ${m.from}->${m.to.join(',')}: ${m.text}`).join('\n')
  assert.ok(at >= 0, `precondition: the run named an unfinished turn; the log said:\n${dump}`)
  assert.match(relay.log[at]!.text, /1 seat turn\(s\) unfinished: t-2\b/, 'precondition: and it is beta\'s')
  const after = relay.log.slice(at + 1)
  assert.deepEqual(
    after.filter((m) => m.kind === 'report' && m.from === 'seat-beta').map((m) => m.text),
    [],
    `no report from beta may follow the note saying it never reached the advisor; the log said:\n${dump}`,
  )
  // Whatever IS kept of the late turn is kept as orchestrator record, never as something said to a
  // participant: the log is what `--resume` replays as the conversation.
  assert.deepEqual(
    after.filter((m) => m.kind !== 'note').map((m) => `${m.kind} ${m.from}`),
    [],
    `only notes may follow the unfinished-turn note; the log said:\n${dump}`,
  )
})

test('an abort accepted while a halt is measuring the child opens no pause (#523)', async (t) => {
  // `#halt` awaits a liveness reading before it opens the pause, so an abort can be accepted
  // after the halt began. The reading is where this test accepts it.
  const lead = new FakeRotationSession('lead-1', 'lead', ['Write the parser.', 'DONE', 'DONE'])
  const alpha = new FakeRotationSession('alpha-1', 'alpha', ['ack', 'Half of it.', 'NONE'])
  alpha.childPid = process.pid
  alpha.endTurn = {
    index: 1,
    verdict: { outcome: 'cancelled', confidence: 'proven', provenance: [{ source: 'hook', detail: 'Stop' }] },
  }
  let run: RunHandle | undefined
  let aborting: Promise<unknown> | undefined
  let stateAtReading: string | undefined
  const relay = await Relay.start({
    registry: registryOf({ lead, alpha }),
    cwd: tempRepo(t),
    lead: LEAD,
    implementer: SEATS[0],
    maxAdvisorTurns: 8,
    liveness: async () => {
      stateAtReading ??= run?.state
      aborting ??= run?.abort('enough').catch((e: unknown) => e)
      throw new Error('no reading: only the moment it is asked for matters here')
    },
  })
  t.after(() => relay.stop())
  const seen = follow(relay)
  run = relay.start('Keep the work moving.')
  const pause = await run.untilPause()
  assert.ok(aborting, 'precondition: the reading was taken, so the abort landed inside the halt')
  assert.equal(stateAtReading, 'running', 'precondition: and before any pause was open')
  assert.equal(pause, undefined, `no pause may open once an abort is accepted; got ${pause?.reason}`)
  await waitFor('the subscription to end', seen.finished)
  assert.equal(run.outcome?.reason, 'stopped')
  assert.equal(notPutNotes(relay).length, 1)
  assert.equal(relay.log.some((m) => m.text.startsWith('paused (')), false, 'and none is logged')
})

test('a halt raised after a mid-turn abort does not measure the child (#523)', async (t) => {
  // The other side of the test above: the abort is accepted BEFORE the halt begins. Checking only
  // after the reading would open no pause either, but it would first sample a child nobody is
  // going to be asked about, and hold the ending up for as long as that takes.
  const lead = new FakeRotationSession('lead-1', 'lead', ['Write the parser.', 'DONE', 'DONE'])
  const alpha = new FakeRotationSession('alpha-1', 'alpha', ['ack', 'Half of it.', 'NONE'])
  alpha.childPid = process.pid
  alpha.holdTurn = 1
  alpha.endTurn = {
    index: 1,
    verdict: { outcome: 'cancelled', confidence: 'proven', provenance: [{ source: 'hook', detail: 'Stop' }] },
  }
  let readings = 0
  const relay = await Relay.start({
    registry: registryOf({ lead, alpha }),
    cwd: tempRepo(t),
    lead: LEAD,
    implementer: SEATS[0],
    maxAdvisorTurns: 8,
    liveness: async () => {
      readings += 1
      throw new Error('no reading: only whether one is asked for matters here')
    },
  })
  t.after(() => relay.stop())
  const run = relay.start('Keep the work moving.')
  await waitFor('alpha to be in its working turn', () => alpha.holding)
  const everPaused = run.untilPause()
  const aborting = run.abort('enough')
  assert.equal(readings, 0, 'precondition: nothing has been measured yet')
  alpha.releaseTurn()
  assert.equal(await everPaused, undefined)
  assert.equal((await aborting).reason, 'stopped')
  // The halt was reached, and it is one that carries a reading: the test above has the same
  // verdict and does take one. Without this, zero readings could mean nothing halted.
  const late = notPutNotes(relay)
  assert.equal(late.length, 1)
  assert.match(late[0]!, /turn_incomplete/)
  assert.equal(readings, 0, 'no liveness reading is taken for a halt that is put to nobody')
})

test('a rotation candidate after a mid-turn abort is recorded, and its completed work is still integrated (#523)', async (t) => {
  const { relay, alpha } = await twoSeatRun(tempRepo(t), ['@seat seat-alpha: Write the parser.', 'Noted.', 'DONE'], 8, {
    checks: ['exit 0'],
    seatReplies: { alpha: ['ack', 'Wrote it.', 'NONE'] },
  })
  t.after(() => relay.stop())
  alpha.holdTurn = 1
  alpha.compactOnTurn = 1
  const run = relay.start('Keep the work moving.')
  await waitFor('alpha to be in its working turn', () => alpha.holding)
  const everPaused = run.untilPause()
  const aborting = run.abort('enough')
  alpha.releaseTurn()
  assert.equal(await everPaused, undefined)
  assert.equal((await aborting).reason, 'stopped')
  const late = notPutNotes(relay)
  assert.equal(late.length, 1)
  assert.match(late[0]!, /rotation_candidate.*seat-alpha compacted/s)
  // As #471's drain does it: the turn COMPLETED, and the candidate is about its session.
  assert.deepEqual(
    relay.tasks().map((e) => [e.runtime.seat, e.runtime.state]),
    [['seat-alpha', 'complete']],
  )
})

// The other way a run is already over when a drained seat comes back (#480).
//
// #471's guard records a late condition once `#ended` is set, which an abort's drain reaches with
// the handle still `running`. `relay.stop()` leaves something else: it settles the handle at once
// (`RunHandle.settle`, #142), while the loop is still processing a seat's turn. Until #480 a
// condition arriving in that window met `#halt`'s older ended-handle guard first, which returned
// before #471's note was written -- so the seat's question was put to nobody AND recorded nowhere.
//
// The window is opened without a timer. `stop()` settles the handle synchronously and then awaits
// each session's close in `participants` order; the advisor is first, so a turn released straight
// after calling `stop()` ends before alpha's own session is closed, and its completion -- carrying
// the question -- goes through the loop against a handle that already says `ended`.
test('a question from a seat that finishes after relay.stop() is recorded, not swallowed (#480)', async (t) => {
  const { relay, alpha, seen } = await haltWithAlphaHeld(t, undefined, ['ack', 'UNANSWERED: a second question?', 'NONE', 'NONE'])
  const run = relay.start('Keep the work moving.')
  assert.equal((await run.untilPause())?.reason, 'implementer_unanswered')
  assert.ok(alpha.holding, 'alpha must still be in its turn, or there is nothing to drain')
  assert.deepEqual(
    relay.participants.map((p) => p.id),
    ['advisor', 'seat-alpha', 'seat-beta'],
    'the window depends on stop() closing the advisor before alpha',
  )

  const stopping = relay.stop()
  assert.equal(run.state, 'ended', 'stop() settles the handle before it closes anything: the window this is about')
  alpha.releaseTurn()
  await stopping
  await waitFor('the subscription to end', seen.finished)

  // What this proves, exactly: alpha's COMPLETION was processed after the handle had ended. The
  // report is logged on the way in, before anything decides to halt, so it shows the question
  // arrived and nothing more -- without it, the absence of a note below could be an absence of
  // the condition. It does NOT show that `#halt` ran or which of its guards returned.
  //
  // That is shown by the guard order, not by this test: #480's repair swapped which of `#halt`'s
  // two run-is-over guards returns first and changed no other code, and this exact test went from
  // red to green under that one change. Excluding ended handles from the late-note guard again --
  // one line -- turns it red, and only it and the matching `stopWhilePaused.test.ts` case, across
  // the full suite. That is what proves the condition reaches `#halt`.
  assert.ok(
    relay.log.some((m) => m.kind === 'report' && m.from === 'seat-alpha' && /UNANSWERED: a second question\?/.test(m.text)),
    `alpha's question must have been received after stop(); the log said:\n${relay.log.map((m) => m.text).join('\n')}`,
  )
  assert.equal(
    relay.log.some((m) => m.kind === 'note' && m.text.startsWith('paused (implementer_unanswered)') && /a second question\?/.test(m.text)),
    false,
    'a pause that was never raised must not be logged as one',
  )

  // #471's record, which an abort got and, until #480, a stop did not.
  const late = lateHaltNotes(relay, 'implementer_unanswered')
  assert.equal(late.length, 1, `one note records the late question; the log said:\n${relay.log.map((m) => m.text).join('\n')}`)
  assert.match(late[0]!, /a second question\?/, 'and it carries the condition\'s own detail')
  assert.deepEqual(relay.outcome, { reason: 'stopped' }, 'the stop is what ends the run')
})

test('a relay.stop() while a halt is measuring the child opens no pause, and records the condition (#535)', async (t) => {
  // #523's test above, with `relay.stop()` in place of an abort: the stop lands inside `#halt`,
  // after its run-is-over guards and before the pause is written.
  const lead = new FakeRotationSession('lead-1', 'lead', ['Write the parser.', 'DONE', 'DONE'])
  const alpha = new FakeRotationSession('alpha-1', 'alpha', ['ack', 'Half of it.', 'NONE'])
  alpha.childPid = process.pid
  alpha.endTurn = {
    index: 1,
    verdict: { outcome: 'cancelled', confidence: 'proven', provenance: [{ source: 'hook', detail: 'Stop' }] },
  }
  let run: RunHandle | undefined
  let relayRef: Relay | undefined
  let stopping: Promise<unknown> | undefined
  let stateAtReading: string | undefined
  const relay = await Relay.start({
    registry: registryOf({ lead, alpha }),
    cwd: tempRepo(t),
    lead: LEAD,
    implementer: SEATS[0],
    maxAdvisorTurns: 8,
    liveness: async () => {
      stateAtReading ??= run?.state
      stopping ??= relayRef?.stop().catch((e: unknown) => e)
      throw new Error('no reading: only the moment it is asked for matters here')
    },
  })
  relayRef = relay
  t.after(() => relay.stop())
  const seen = follow(relay)
  run = relay.start('Keep the work moving.')
  const pause = await run.untilPause()
  assert.ok(stopping, 'precondition: the reading was taken, so the stop landed inside the halt')
  assert.equal(stateAtReading, 'running', 'precondition: and before any pause was open')
  assert.equal(pause, undefined, `no pause may open once the relay is stopped; got ${pause?.reason}`)
  await stopping
  await waitFor('the subscription to end', seen.finished)
  const log = relay.log.map((m) => m.text).join('\n')
  assert.equal(relay.log.some((m) => m.text.startsWith('paused (')), false, `no pause is logged; the log said:\n${log}`)
  const late = notPutNotes(relay)
  assert.equal(late.length, 1, `one note records the condition; the log said:\n${log}`)
  assert.match(late[0]!, /turn_incomplete/)
  assert.deepEqual(relay.outcome, { reason: 'stopped' }, 'the stop is what ends the run')
})

test('a halt raised after relay.stop() does not measure the child (#535)', async (t) => {
  // The stop counterpart of #523's no-measurement test: the run is over BEFORE the halt begins.
  // The ended-run guards asked after the reading would open no pause either; asking them before
  // it is what keeps a stopped run from sampling a child `stop()` is tearing down.
  const lead = new FakeRotationSession('lead-1', 'lead', ['Write the parser.', 'DONE', 'DONE'])
  const alpha = new FakeRotationSession('alpha-1', 'alpha', ['ack', 'Half of it.', 'NONE'])
  alpha.childPid = process.pid
  alpha.holdTurn = 1
  alpha.endTurn = {
    index: 1,
    verdict: { outcome: 'cancelled', confidence: 'proven', provenance: [{ source: 'hook', detail: 'Stop' }] },
  }
  let readings = 0
  const relay = await Relay.start({
    registry: registryOf({ lead, alpha }),
    cwd: tempRepo(t),
    lead: LEAD,
    implementer: SEATS[0],
    maxAdvisorTurns: 8,
    liveness: async () => {
      readings += 1
      throw new Error('no reading: only whether one is asked for matters here')
    },
  })
  t.after(() => relay.stop())
  const seen = follow(relay)
  const run = relay.start('Keep the work moving.')
  await waitFor('alpha to be in its working turn', () => alpha.holding)
  // The #480 window: `stop()` settles the handle at once and closes the advisor before alpha, so
  // a turn released straight after it is processed against a run that has already ended.
  const stopping = relay.stop()
  assert.equal(run.state, 'ended', 'precondition: the run is over before the halt begins')
  alpha.releaseTurn()
  await stopping
  await waitFor('the subscription to end', seen.finished)
  // The halt was reached, with a verdict that carries a reading: the #535 test above has the same
  // turn and does take one. Without this, zero readings could mean nothing halted.
  const late = lateHaltNotes(relay, 'turn_incomplete')
  assert.equal(late.length, 1, `one note records the condition; the log said:\n${relay.log.map((m) => m.text).join('\n')}`)
  assert.equal(readings, 0, 'no liveness reading is taken for a halt on a run already stopped')
  assert.equal(relay.log.some((m) => m.text.startsWith('paused (')), false, 'and no pause is logged')
})

test('the same cancelled turn, with a reading that stops nothing, still pauses turn_incomplete (#535, control)', async (t) => {
  // Without this, the test above could pass because the post-reading guard returns for every
  // halt that carries a reading, rather than only for one the run ended during.
  const lead = new FakeRotationSession('lead-1', 'lead', ['Write the parser.', 'DONE', 'DONE'])
  const alpha = new FakeRotationSession('alpha-1', 'alpha', ['ack', 'Half of it.', 'NONE'])
  alpha.childPid = process.pid
  alpha.endTurn = {
    index: 1,
    verdict: { outcome: 'cancelled', confidence: 'proven', provenance: [{ source: 'hook', detail: 'Stop' }] },
  }
  let readings = 0
  const relay = await Relay.start({
    registry: registryOf({ lead, alpha }),
    cwd: tempRepo(t),
    lead: LEAD,
    implementer: SEATS[0],
    maxAdvisorTurns: 8,
    liveness: async () => {
      readings += 1
      throw new Error('no reading: only that one was asked for matters here')
    },
  })
  t.after(() => relay.stop())
  const run = relay.start('Keep the work moving.')
  const pause = await run.untilPause()
  assert.ok(readings > 0, 'precondition: the halt took a reading, as the test above does')
  assert.equal(pause?.reason, 'turn_incomplete')
  assert.equal(run.state, 'paused')
  assert.equal(
    relay.log.filter((m) => m.text.startsWith('paused (turn_incomplete)')).length,
    1,
    'the pause is logged once',
  )
  assert.deepEqual(notPutNotes(relay), [], 'and nothing is recorded as put to nobody')
})

// ---------------------------------------------------------------------------
// An abort that ANSWERS a rotation pause (#476).
//
// The opposite order to #471's: there the abort landed first and the candidate arrived during the
// drain. Here the candidate is the pause the operator is shown, and the abort is their answer to
// it, with another seat still mid-turn.
//
// Both tests began as MEASUREMENTS of the code as #476 found it, asserting what it did; they were
// inverted by the fix, and the comments keep what was measured as the record of the defect.
// ---------------------------------------------------------------------------

test('an abort answering a rotation_candidate pause drains the seat still working before the run ends (#476)', async (t) => {
  // Armed checks with the default `onDegradation: 'candidate'`, attended: the path that pauses.
  const { relay, lead, alpha, beta } = await twoSeatRun(
    tempRepo(t),
    ['@seat seat-alpha: Slow work.\n@seat seat-beta: Quick work.', 'DONE', 'DONE'],
    8,
    { checks: ['exit 0'], seatReplies: { alpha: ['ack', 'ALPHA FINISHED', 'NONE', 'NONE'], beta: ['ack', 'BETA FINISHED', 'NONE', 'NONE'] } },
  )
  t.after(() => relay.stop())
  // Turn 0 is the briefing. Alpha is held in its working turn; beta's working turn compacts, so
  // ITS completion is the one assessed, and the candidate is raised while alpha is still held.
  alpha.holdTurn = 1
  beta.compactOnTurn = 1
  const seen = follow(relay)
  const run = relay.start('Keep the work moving.')

  const pause = await run.untilPause()
  assert.equal(pause?.reason, 'rotation_candidate', 'the candidate comes FIRST, and is the pause shown')
  assert.match(relay.log.find((m) => m.text.startsWith('paused (rotation_candidate)'))?.text ?? '', /seat-beta compacted/)
  assert.ok(alpha.holding, 'alpha must still be in its turn, or there is nothing to drain')

  let returned = false
  const aborting = run.abort('enough').then((o) => ((returned = true), o))
  await waitFor('the abort to settle the outcome', () => relay.outcome !== undefined)
  // Measured before the fix: by this point `abort()` had RETURNED and the stream had ENDED with
  // alpha still held mid-turn -- the loop returned from the rotation site instead of draining.
  assert.equal(returned, false, 'abort still waits for the drain')
  assert.equal(seen.events.some((e) => e.type === 'run_end'), false, 'the run is not over while a seat is working')
  const from = seen.events.length

  alpha.releaseTurn()
  assert.deepEqual(await aborting, { reason: 'stopped', detail: 'enough' }, 'the abort is what ends the run')
  assert.equal(run.state, 'ended', 'and it is not paused again')
  await waitFor('the subscription to end', seen.finished)
  // Measured before the fix: alpha's working `turn_end` never reached the stream, and was refused
  // after `run_end` (`droppedAfterEnd` 1).
  const end = assertDrainedThenEnded(seen.events, from)
  assert.deepEqual([end.reason, end.detail], ['stopped', 'enough'])
  assert.equal(relay.droppedAfterEnd, 0, 'nothing the draining seat said was refused')
  assert.equal(seen.events.slice(from).some((e) => e.type === 'pause'), false, 'nobody is shown a pause after the abort')

  // Measured before the fix: "the run ended with 1 seat turn(s) unfinished: t-1 -- their reports
  // never reached the advisor", alpha's task left `running` and then stopping at `reported`, never
  // graded or integrated -- and its report LOGGED as addressed to the advisor after that note,
  // while the advisor never received it.
  assert.deepEqual(lostTurnNotes(relay), [], 'nothing may be recorded as an unfinished turn')
  const byId = Object.fromEntries(relay.tasks().map((e) => [e.runtime.seat, e.runtime.state]))
  assert.equal(byId['seat-alpha'], 'complete', 'the drained seat is graded and integrated')
  // The seat whose pause was answered stops there, as a completion-site halt's seat does: the rest
  // of ITS completion is skipped.
  assert.equal(byId['seat-beta'], 'reported', 'the seat whose candidate was answered stops where the pause left it')
  assert.ok(lead.received.some((m) => /ALPHA FINISHED/.test(m)), 'the advisor receives the drained report')
})

test('under onDegradation automatic, a seat assessed during an abort\'s drain is recorded and not rotated (#476)', async (t) => {
  const lead = new FakeRotationSession('lead-1', 'lead', [
    '@seat seat-alpha: Slow work.\n@seat seat-beta: Ask something.',
    // A handoff, scripted so that a rotation that wrongly starts can also finish: the regression
    // this guards is a rotation that COMPLETES on an ended run, which is what was measured.
    '## BRIEF\nKeep the work moving.\n\n## STATE\nHalf done.\n\n## DECISIONS\n- none\n\n## EVIDENCE\nThe implementer says the check passes.\n\n## FILES\n- README.md\n\n## DISAGREEMENT\n- none\n\n## NEXT\nCarry on.',
    'DONE',
    'DONE',
  ])
  const alpha = new FakeRotationSession('alpha-1', 'alpha', ['ack', 'ALPHA FINISHED', 'NONE', 'NONE'])
  const alphaNext = new FakeRotationSession('alpha-2', 'alpha', ['CHECK 1: exit 0\n\nRead the files and ran the check. It matches.', 'NONE', 'NONE'])
  const beta = new FakeRotationSession('beta-1', 'beta', ['ack', 'UNANSWERED: which storage should this use?', 'NONE', 'NONE'])
  const registry = registryOf({ lead, alpha, beta })
  // A second alpha for a replacement to be: the first create is the seat's own session.
  const alphas = [alpha, alphaNext]
  registry.get('alpha').create = async () => alphas.shift()!
  const relay = await Relay.start({
    registry,
    cwd: tempRepo(t),
    lead: LEAD,
    implementer: SEATS[0],
    implementers: [...SEATS],
    maxAdvisorTurns: 8,
    rotation: { checks: ['exit 0'], checkTimeoutMs: 30_000, onDegradation: 'automatic' },
  })
  t.after(() => relay.stop())
  alpha.holdTurn = 1
  alpha.compactOnTurn = 1
  const seen = follow(relay)
  const run = relay.start('Keep the work moving.')

  // The abort lands FIRST here, on beta's question; alpha's compacted turn is assessed in the drain.
  assert.equal((await run.untilPause())?.reason, 'implementer_unanswered')
  assert.ok(alpha.holding, 'alpha must still be in its turn, or there is nothing to drain')
  const aborting = run.abort('enough')
  await waitFor('the abort to settle the outcome', () => relay.outcome !== undefined)
  const leadBefore = lead.received.length
  const from = seen.events.length
  alpha.releaseTurn()

  assert.deepEqual(await aborting, { reason: 'stopped', detail: 'enough' }, 'the abort is still what ends the run')
  assert.equal(run.state, 'ended')
  await waitFor('the subscription to end', seen.finished)
  assertDrainedThenEnded(seen.events, from)

  // The detector still ran and still counted: that population is evidence (#10).
  assert.equal(relay.rotationWatch.assessments >= 1, true, 'the drained completion was assessed')
  assert.equal(relay.rotationWatch.degradationsSeen, 1, 'and its degradation counted')

  // Recorded, in the one form a late condition has, and not as a pause.
  const late = lateHaltNotes(relay, 'rotation_candidate')
  assert.equal(late.length, 1, `one note records the late assessment; the log said:\n${relay.log.map((m) => m.text).join('\n')}`)
  assert.match(late[0]!, /seat-alpha compacted/, 'carrying the assessment\'s own detail')
  assert.match(late[0]!, /Not rotated/, 'and saying what was not done')
  assert.equal(seen.events.slice(from).some((e) => e.type === 'pause'), false, 'nobody is shown a pause after the abort')

  // Measured before the fix: the whole transaction ran after the run had ended -- `rotating
  // seat-alpha` noted, alpha `quiesced -> rotating -> terminated`, the advisor sent "The implementer
  // session is being replaced", alpha-2 created, accepted and seated, and one rotation record with
  // intent `degradation_automatic`.
  assert.equal(relay.log.some((m) => /^rotating seat-alpha/.test(m.text)), false, 'no rotation starts')
  assert.deepEqual(alpha.transitions, [], 'the session in the seat is not quiesced or retired')
  assert.equal(lead.received.slice(leadBefore).some((m) => /being replaced/.test(m)), false, 'no handoff turn is spent')
  assert.deepEqual(alphas, [alphaNext], 'no replacement is created')
  assert.equal(relay.participants.find((p) => p.id === 'seat-alpha')!.session, alpha, 'the seat keeps its session')
  assert.equal(relay.rotationWatch.rotations, 0)
  assert.deepEqual(relay.rotationRecords(), [], 'and nothing enters the record #10 reads')

  // The drain itself is untouched: alpha's completion is processed and its report routed.
  const byId = Object.fromEntries(relay.tasks().map((e) => [e.runtime.seat, e.runtime.state]))
  assert.equal(byId['seat-alpha'], 'complete')
  assert.ok(lead.received.some((m) => /ALPHA FINISHED/.test(m)), 'the advisor receives the drained report')
  assert.equal(relay.droppedAfterEnd, 0)
})

// ---------------------------------------------------------------------------
// An abort accepted MID-TURN under `onDegradation: 'automatic'` (#534).
//
// #476's guard withholds an automatic rotation on a run that has ENDED. An abort accepted with no
// pause open (#523) leaves the run `running` with a stop requested, and the held seat's turn comes
// back before the loop reads that request -- so its compaction is assessed on a run that is ending
// and has not ended.
// ---------------------------------------------------------------------------

/** One seat, armed checks, automatic rotation; held in its first working turn, which compacts. */
async function automaticSeatHeldInACompactingTurn(t: TestContext) {
  const lead = new FakeRotationSession('lead-1', 'lead', [
    '@seat seat-alpha: Write the parser.',
    // A handoff, scripted so that a rotation that wrongly starts can also finish.
    '## BRIEF\nKeep the work moving.\n\n## STATE\nHalf done.\n\n## DECISIONS\n- none\n\n## EVIDENCE\nThe implementer says the check passes.\n\n## FILES\n- README.md\n\n## DISAGREEMENT\n- none\n\n## NEXT\nCarry on.',
    'DONE',
    'DONE',
  ])
  const alpha = new FakeRotationSession('alpha-1', 'alpha', ['ack', 'ALPHA FINISHED', 'NONE', 'NONE'])
  const alphaNext = new FakeRotationSession('alpha-2', 'alpha', ['CHECK 1: exit 0\n\nRead the files and ran the check. It matches.', 'NONE', 'NONE'])
  const registry = registryOf({ lead, alpha })
  const alphas = [alpha, alphaNext]
  registry.get('alpha').create = async () => alphas.shift()!
  const relay = await Relay.start({
    registry,
    cwd: tempRepo(t),
    lead: LEAD,
    implementer: SEATS[0],
    implementers: [SEATS[0]],
    maxAdvisorTurns: 8,
    rotation: { checks: ['exit 0'], checkTimeoutMs: 30_000, onDegradation: 'automatic' },
  })
  t.after(() => relay.stop())
  alpha.holdTurn = 1 // Turn 0 is the briefing.
  alpha.compactOnTurn = 1
  return { relay, lead, alpha, alphas, alphaNext }
}

function rotationTrace(relay: Relay, leadReceived: string[]): string {
  return [
    `rotations=${relay.rotationWatch.rotations}`,
    `records=${JSON.stringify(relay.rotationRecords().map((r) => r.intent))}`,
    `handoff=${leadReceived.some((m) => /being replaced/.test(m))}`,
    'log:',
    ...relay.log.map((m) => `  [${m.kind}] ${m.text.slice(0, 300)}`),
  ].join('\n')
}

test('under onDegradation automatic, a seat compacting in a turn an abort was accepted mid-turn is recorded and not rotated (#534)', async (t) => {
  const { relay, lead, alpha, alphas, alphaNext } = await automaticSeatHeldInACompactingTurn(t)
  const seen = follow(relay)
  const run = relay.start('Keep the work moving.')
  await waitFor('alpha to be in its first working turn', () => alpha.holding)
  const leadBefore = lead.received.length

  const everPaused = run.untilPause()
  const aborting = run.abort('enough')
  assert.equal(run.state, 'running', 'precondition: accepted mid-turn, so nothing has ended yet')
  assert.equal(relay.outcome, undefined, 'precondition: and no outcome is settled')
  alpha.releaseTurn()
  assert.equal(await everPaused, undefined, 'no pause opens')
  assert.equal((await aborting).reason, 'stopped', 'the abort is what ends the run')
  await waitFor('the subscription to end', seen.finished)
  const toLead = lead.received.slice(leadBefore)
  const trace = rotationTrace(relay, toLead)

  assert.equal(relay.rotationWatch.degradationsSeen, 1, `the compaction is assessed and counted (#10)\n${trace}`)
  assert.equal(relay.rotationWatch.rotations, 0, `no rotation\n${trace}`)
  assert.equal(relay.log.some((m) => /^rotating seat-alpha/.test(m.text)), false, `no rotation starts\n${trace}`)
  assert.equal(toLead.some((m) => /being replaced/.test(m)), false, `no handoff turn is spent\n${trace}`)
  assert.deepEqual(alphas, [alphaNext], `no replacement is created\n${trace}`)
  assert.deepEqual(alpha.transitions, [], 'the session in the seat is not quiesced or retired')
  assert.deepEqual(relay.rotationRecords(), [], `nothing enters the record #10 reads\n${trace}`)

  const late = notPutNotes(relay)
  assert.equal(late.length, 1, `one note records the withheld rotation\n${trace}`)
  assert.match(late[0]!, /rotation_candidate/)
  assert.match(late[0]!, /seat-alpha compacted/, 'carrying the assessment\'s own detail')
  assert.match(late[0]!, /an abort was accepted and the run is ending/, '#halt\'s own wording for this case')
  assert.ok(
    late[0]!.endsWith('. Not rotated: the run had ended or was already ending, so no replacement was started.'),
    `saying what was not done, in words true mid-turn; got: ${late[0]}`,
  )

  // The turn's work is still integrated, as #523's candidate case has it.
  assert.deepEqual(relay.tasks().map((e) => [e.runtime.seat, e.runtime.state]), [['seat-alpha', 'complete']])
  assert.equal(relay.droppedAfterEnd, 0)
})

test('under onDegradation automatic, the same compacting turn with no abort rotates the seat (#534, control)', async (t) => {
  const { relay, lead, alpha, alphas, alphaNext } = await automaticSeatHeldInACompactingTurn(t)
  const run = relay.start('Keep the work moving.')
  await waitFor('alpha to be in its first working turn', () => alpha.holding)
  const leadBefore = lead.received.length
  alpha.releaseTurn()
  const settled = await run.settled()
  const toLead = lead.received.slice(leadBefore)
  const trace = rotationTrace(relay, toLead)

  assert.equal(relay.rotationWatch.rotations, 1, `the seat is rotated\n${trace}`)
  assert.ok(relay.log.some((m) => /^rotating seat-alpha/.test(m.text)), `the rotation is noted\n${trace}`)
  assert.ok(toLead.some((m) => /being replaced/.test(m)), `the advisor is given the handoff turn\n${trace}`)
  assert.deepEqual(alphas, [], 'the replacement is created')
  assert.equal(relay.participants.find((p) => p.id === 'seat-alpha')!.session, alphaNext, 'and seated')
  assert.deepEqual(relay.rotationRecords().map((r) => r.intent), ['degradation_automatic'])
  assert.deepEqual(notPutNotes(relay), [], `nothing is recorded as put to nobody\n${trace}`)
  assert.equal(settled.kind, 'ended', `the run ends without a pause\n${trace}`)
  assert.notEqual(settled.kind === 'ended' && settled.outcome.reason, 'stopped', 'nobody aborted')
})
