/**
 * The advisor turn budget is a ceiling on EXCHANGES, not on replies read (#537).
 *
 *   node --test src/relay/advisorBudget.test.ts
 *
 * Every run in the record that ended `budget` took max+1 advisor turns: the loop hands the advisor
 * one more prompt after its last budgeted turn, the ceiling check at the top of the next iteration
 * ends the run, and the reply to that prompt is never read. It reaches `events.ndjson` as activity
 * and nowhere else -- not the routing log, not the console, not the outcome -- so a DONE or a full
 * instruction written there is lost without a trace, and the operator who answered a pause on the
 * last turn answered it for nobody.
 *
 * So these tests count what the advisor was SENT, read off the fake child, rather than what the
 * loop believes it spent. `advisor.received[0]` is the opening briefing, answered as advisor turn
 * 1; every later entry is one further exchange. A run bounded at N must have exactly N entries.
 *
 * And what the turn that is no longer taken would have carried must not vanish with it: the
 * implementer's final report, or a message the operator typed at the last pause, is recorded as
 * not having reached the advisor, in the routing log and in the `budget` outcome detail.
 *
 * Two bounds, 1 and 2, for the reason every budget test here uses two: at 1 the only turn is the
 * opening one, which the loop takes before it starts counting, and at 2 the last turn is one the
 * loop itself paid for. A fix shaped for one can miss the other.
 */

import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { AgentSession } from '../contract/session.ts'
import { AgentRegistry } from '../registry/registry.ts'
import { NO_DEADLINE_CLOCKS } from '../registry/types.ts'
import { FakeRotationSession } from '../rotation/fakeSession.ts'
import { tempDir } from '../testkit/tempDir.ts'
import { Relay } from './relay.ts'

function repo(t: TestContext): string {
  const dir = tempDir(t, 'conclave-advisor-budget')
  execFileSync('git', ['init', '-q'], { cwd: dir })
  writeFileSync(join(dir, 'work.ts'), 'export const answer = 42\n')
  writeFileSync(join(dir, '.gitignore'), '.conclave/\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: dir })
  return dir
}

function registryOf(queues: Record<string, AgentSession[]>): AgentRegistry {
  const r = new AgentRegistry()
  for (const [agent, sessions] of Object.entries(queues)) {
    const remaining = [...sessions]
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

async function relayOf(cwd: string, advisor: FakeRotationSession, impl: FakeRotationSession, maxAdvisorTurns: number): Promise<Relay> {
  return Relay.start({
    registry: registryOf({ codex: [advisor], claude: [impl] }),
    cwd,
    lead: { id: 'advisor', agent: 'codex', role: 'advisor' },
    implementer: { id: 'implementer', agent: 'claude', role: 'implementer' },
    maxAdvisorTurns,
  })
}

/**
 * Over-supplied on purpose: an exhausted fake replies `''`, which the relay halts on as a failure
 * to instruct, and the test would then be measuring that guard while appearing to measure the bound.
 */
const steps = (word: string, n = 20): string[] => Array.from({ length: n }, (_, i) => `${word} step ${i + 1}.`)

const notes = (relay: Relay): string[] => relay.log.filter((m) => m.kind === 'note').map((m) => m.text)

/** Prompt openings, for a failure message a person can read. */
const heads = (prompts: readonly string[]): string => JSON.stringify(prompts.map((p) => p.slice(0, 80)))

// ---------------------------------------------------------------------------------------------
// (a) A run that simply runs out: the last report is the exchange that must not happen.
// ---------------------------------------------------------------------------------------------

for (const max of [1, 2]) {
  test(`a run bounded at ${max} advisor turn(s) takes exactly ${max}, and records the final report the advisor never read`, async (t) => {
    const dir = repo(t)
    const advisor = new FakeRotationSession('advisor-1', 'codex', steps('Do'))
    // `ack` answers the briefing; every later reply is a report on one dispatch.
    const impl = new FakeRotationSession('impl-1', 'claude', ['ack', ...steps('Did')])
    const relay = await relayOf(dir, advisor, impl, max)
    t.after(() => relay.stop())

    const outcome = await relay.run('Keep the work moving.')

    assert.equal(outcome.reason, 'budget', `the run must end on the bound: ${outcome.reason} — ${outcome.detail}`)
    // THE COUNT. One prompt per advisor turn, and nothing past the last.
    assert.equal(
      advisor.received.length,
      max,
      `a budget of ${max} must send the advisor exactly ${max} prompt(s); it was sent ${advisor.received.length}: ${heads(advisor.received)}`,
    )
    // Every budgeted turn dispatched one instruction, so the implementer did `max` steps.
    assert.equal(impl.received.length - 1, max, `each of the ${max} advisor turn(s) must have dispatched one instruction`)

    // The report that came back from the LAST dispatch is the one with no turn left to read it.
    const reports = relay.log.filter((m) => m.kind === 'report' && m.from === 'implementer')
    const last = reports.at(-1)
    assert.ok(last, 'the implementer must have reported on its last dispatch')
    assert.ok(
      !advisor.received.some((p) => p.includes(last.text)),
      `the final report must not have been handed to the advisor, since no turn remained to answer it: ${heads(advisor.received)}`,
    )

    // ...and the record says so, citing which report. Routing log first: it is the complete account.
    const unread = notes(relay).find((n) => /advisor did not read/i.test(n) && n.includes('implementer'))
    assert.ok(unread, `the routing log must record that the advisor did not read the final report: ${JSON.stringify(notes(relay))}`)
    assert.ok(unread.includes(`msg ${last.seq}`), `the note must cite the unread report as msg ${last.seq}: ${unread}`)

    // The outcome detail: the true count, the existing in-flight clause, and the unread report.
    const detail = outcome.detail ?? ''
    assert.match(detail, new RegExp(`advisor turn budget spent: ${max} of a maximum ${max}`))
    assert.match(detail, /no work was in flight: every turn sent had been reported/, 'the in-flight clause must stay, and stay true')
    assert.match(detail, /advisor did not read/i, `the budget detail must say a report went unread: ${detail}`)
    assert.ok(detail.includes(`msg ${last.seq}`), `and cite it as msg ${last.seq}: ${detail}`)
  })
}

// ---------------------------------------------------------------------------------------------
// (b) A checkpoint reached on the last turn, continued with a message.
// ---------------------------------------------------------------------------------------------

for (const max of [1, 2]) {
  test(`a checkpoint reached on advisor turn ${max} of ${max}, continued with a message, takes no further turn and says so`, async (t) => {
    const dir = repo(t)
    // At max 1 the opening reply is the signal. At max 2, turn 1 dispatches one step and the
    // signal is the reply to that step's report -- the turn the loop itself paid for.
    const advisor = new FakeRotationSession('advisor-1', 'codex', [
      ...steps('Do', max - 1),
      'MILESTONE: the parser lands.',
      ...steps('After-release', 10),
    ])
    const impl = new FakeRotationSession('impl-1', 'claude', ['ack', ...steps('Did')])
    const relay = await relayOf(dir, advisor, impl, max)
    t.after(() => relay.stop())

    const run = relay.start('Build the parser.', { checkpoint: 'the parser lands' })
    const pause = await run.untilPause()
    assert.ok(pause, 'the run must pause on the milestone')
    assert.equal(pause.reason, 'operator_checkpoint')
    assert.equal(advisor.received.length, max, `the signal must have come on turn ${max}: ${heads(advisor.received)}`)

    // THE DISCLOSURE. The operator is about to type instructions; the pause must say no advisor
    // turn remains to act on them, so continuing ends the run on the budget.
    const shown = [pause.detail ?? '', ...pause.evidence].join('\n')
    assert.match(
      shown,
      /no advisor turn (remains|is left)/i,
      `a pause on the last advisor turn must say no turn remains: ${shown}`,
    )
    assert.match(shown, /continu\w* ends the run on the (advisor turn )?budget/i, `and that continuing ends the run on the budget: ${shown}`)

    // The operator answers anyway, exactly as `/continue <message>` does: deliver, then resume.
    const said = 'Also revert the fence filtering before you open the PR.'
    const message = relay.say(said, 'all', 'aside')
    await run.continue()
    const outcome = await run.result()

    assert.equal(outcome.reason, 'budget', `continuing past the last turn must end on the budget: ${outcome.reason} — ${outcome.detail}`)
    assert.equal(
      advisor.received.length,
      max,
      `no advisor turn may be taken after the last one; it was sent ${advisor.received.length}: ${heads(advisor.received)}`,
    )
    assert.ok(!advisor.received.some((p) => p.includes(said)), 'the message cannot have reached the advisor, which took no further turn')
    assert.ok(!advisor.received.some((p) => /After-release/.test(p)), 'nothing after the release may have been read as advisor input')
    assert.ok(!impl.received.some((p) => /After-release/.test(p)), 'and nothing written after the release may have been dispatched')

    // Recorded as undelivered, in the routing log and in the outcome.
    const undelivered = notes(relay).find((n) => /message/i.test(n) && /not delivered/i.test(n))
    assert.ok(undelivered, `the routing log must record that the operator's message was not delivered: ${JSON.stringify(notes(relay))}`)
    assert.ok(undelivered.includes('advisor'), `and name the advisor as who it did not reach: ${undelivered}`)
    assert.ok(undelivered.includes(`msg ${message.seq}`), `and cite it as msg ${message.seq}: ${undelivered}`)
    const detail = outcome.detail ?? ''
    assert.match(detail, new RegExp(`advisor turn budget spent: ${max} of a maximum ${max}`))
    assert.match(detail, /not delivered/i, `the budget detail must say the operator's message was not delivered: ${detail}`)
  })
}

// ---------------------------------------------------------------------------------------------
// (c) Every other exchange the loop takes on its way round, reached on the last turn.
//
// Each of these is a re-ask whose reply would be spent on the NEXT turn: the loop `continue`s
// after it, and on the last turn there is no next turn. One test per site, bound 1, so the reply
// that triggers the site is the opening one and the site is the only exchange that could follow.
// ---------------------------------------------------------------------------------------------

/** Run a bound-1 relay whose advisor opens with `first`, resuming any pause with `said`. */
async function lastTurnSite(
  t: TestContext,
  first: string,
  setup: { checkpoint?: string; before?: (relay: Relay) => void; said?: string } = {},
): Promise<{ relay: Relay; advisor: FakeRotationSession; impl: FakeRotationSession; outcome: Awaited<ReturnType<ReturnType<Relay['start']>['result']>>; pause: string | undefined; said: number | undefined }> {
  const dir = repo(t)
  const advisor = new FakeRotationSession('advisor-1', 'codex', [first, ...steps('After', 10)])
  const impl = new FakeRotationSession('impl-1', 'claude', ['ack', ...steps('Did')])
  const relay = await relayOf(dir, advisor, impl, 1)
  t.after(() => relay.stop())
  setup.before?.(relay)
  const run = relay.start('Keep the work moving.', setup.checkpoint === undefined ? {} : { checkpoint: setup.checkpoint })
  const settled = await run.settled()
  let pause: string | undefined
  let said: number | undefined
  if (settled.kind === 'paused') {
    pause = [settled.pause.detail ?? '', ...settled.pause.evidence].join('\n')
    if (setup.said !== undefined) said = relay.say(setup.said, 'all', 'aside').seq
    await run.continue()
  }
  const outcome = await run.result()
  return { relay, advisor, impl, outcome, pause, said }
}

/** What every site must satisfy: one prompt, a budget ending, nothing after it read or sent. */
function assertNoTurnPast(r: Awaited<ReturnType<typeof lastTurnSite>>, site: string): void {
  assert.equal(r.outcome.reason, 'budget', `${site}: the run must end on the budget: ${r.outcome.reason} — ${r.outcome.detail}`)
  assert.equal(r.advisor.received.length, 1, `${site}: no advisor exchange may follow the last turn: ${heads(r.advisor.received)}`)
  assert.ok(!r.impl.received.some((p) => /After step/.test(p)), `${site}: nothing the advisor could write after it may be dispatched`)
  assert.match(r.outcome.detail ?? '', /advisor turn budget spent: 1 of a maximum 1/)
}

const DISCLOSES = /no advisor turn remains[\s\S]*continu\w* ends the run on the advisor turn budget/i

test('an escalation on the last turn discloses it, and continuing takes no turn and records the message', async (t) => {
  const r = await lastTurnSite(t, 'ESCALATE: I need a human.', { said: 'Carry on with the parser.' })
  assert.ok(r.pause, 'the escalation must pause')
  assert.match(r.pause, DISCLOSES, `the escalation pause must say no turn remains: ${r.pause}`)
  assertNoTurnPast(r, 'escalation continue')
  const note = notes(r.relay).find((n) => n.startsWith('human message not delivered to') && n.includes(`msg ${r.said}`))
  assert.ok(note, `the message typed at the escalation must be recorded as not delivered: ${JSON.stringify(notes(r.relay))}`)
  assert.ok(note.includes('advisor'), `naming the advisor: ${note}`)
  assert.ok((r.outcome.detail ?? '').includes(`human message not delivered to`), `and the outcome must say so: ${r.outcome.detail}`)
})

test('an empty reply on the last turn discloses it, and continuing takes no further turn', async (t) => {
  const r = await lastTurnSite(t, '')
  assert.ok(r.pause, 'the empty reply must pause')
  assert.match(r.pause, DISCLOSES, `the empty-reply pause must say no turn remains: ${r.pause}`)
  assertNoTurnPast(r, 'empty-reply resume')
})

test('DONE over an outstanding human instruction on the last turn asks no seat and records the message undelivered', async (t) => {
  let held = 0
  const r = await lastTurnSite(t, 'DONE', {
    before: (relay) => {
      held = relay.say('Also check the README before you finish.', { only: 'implementer' }, 'aside').seq
    },
  })
  assert.equal(r.pause, undefined, 'the human-outranks-DONE path does not pause')
  assertNoTurnPast(r, 'human message re-ask')
  assert.equal(r.impl.received.length, 1, `the seat must not be asked to answer for a report no turn remains to read: ${heads(r.impl.received)}`)
  const note = notes(r.relay).find((n) => n.startsWith('human message not delivered to implementer') && n.includes(`msg ${held}`))
  assert.ok(note, `the held message must be recorded as not delivered: ${JSON.stringify(notes(r.relay))}`)
  assert.ok((r.outcome.detail ?? '').includes(`human message not delivered to implementer (msg ${held})`), `and the outcome must cite it: ${r.outcome.detail}`)
})

test('DONE refused by an armed checkpoint on the last turn takes no further turn', async (t) => {
  const r = await lastTurnSite(t, 'DONE', { checkpoint: 'the parser lands' })
  assert.equal(r.pause, undefined)
  assertNoTurnPast(r, 'checkpoint-refused DONE')
})

test('a malformed milestone signal on the last turn takes no further turn', async (t) => {
  const r = await lastTurnSite(t, 'MILESTONE:', { checkpoint: 'the parser lands' })
  assert.equal(r.pause, undefined)
  assert.ok(notes(r.relay).some((n) => /milestone signal and it was refused/.test(n)), 'the signal must have been refused, which is the site under test')
  assertNoTurnPast(r, 'malformed-milestone re-ask')
})

// ---------------------------------------------------------------------------------------------
// The NOTE re-ask is an exchange like any other, and is counted as one.
// ---------------------------------------------------------------------------------------------

test('a note-only reply on the last turn is not re-asked: the notes are kept, and nothing follows', async (t) => {
  const r = await lastTurnSite(t, 'NOTE: worth recording.')
  assert.equal(r.pause, undefined)
  assertNoTurnPast(r, 'note-only re-ask')
  assert.equal(r.impl.received.length, 1, 'a reply that was only notes dispatches nothing')
  assert.ok(notes(r.relay).includes('worth recording.'), `the note itself must still be recorded: ${JSON.stringify(notes(r.relay))}`)
})

test('a note re-ask spends a turn, so the handover after it is the one past the budget', async (t) => {
  const dir = repo(t)
  const advisor = new FakeRotationSession('advisor-1', 'codex', ['NOTE: worth recording.', ...steps('Do')])
  const impl = new FakeRotationSession('impl-1', 'claude', ['ack', ...steps('Did')])
  const relay = await relayOf(dir, advisor, impl, 2)
  t.after(() => relay.stop())

  const outcome = await relay.run('Keep the work moving.')
  assert.equal(outcome.reason, 'budget')
  assert.equal(advisor.received.length, 2, `the opening and the re-ask are the two turns: ${heads(advisor.received)}`)
  assert.ok(/Your note is recorded for the operator/.test(advisor.received[1]!), 'the second exchange is the re-ask')
  assert.equal(impl.received.length - 1, 1, 'the re-ask answered with one instruction, and it was dispatched')
  const last = relay.log.filter((m) => m.kind === 'report' && m.from === 'implementer').at(-1)!
  assert.ok(
    notes(relay).includes(`the advisor did not read implementer's report (msg ${last.seq}): no advisor turn remained to answer it`),
    `the report on that instruction is the one no turn remained for: ${JSON.stringify(notes(relay))}`,
  )
  assert.match(outcome.detail ?? '', /advisor turn budget spent: 2 of a maximum 2/)
})

// ---------------------------------------------------------------------------------------------
// The disclosure is made only where it is TRUE.
// ---------------------------------------------------------------------------------------------

test("an operator's pause on the last turn, with DONE already in hand, does not claim continuing ends on the budget", async (t) => {
  // The pause is honoured at the top of the loop, AFTER the reply was received and BEFORE it is
  // read. Continuing reads it -- and DONE ends the run `done`. A pause that said continuing ends
  // on the budget would be telling the operator something false about the one choice in front
  // of them.
  const dir = repo(t)
  const advisor = new FakeRotationSession('advisor-1', 'codex', ['DONE'])
  const impl = new FakeRotationSession('impl-1', 'claude', ['ack'])
  advisor.delayMs = 20
  const relay = await relayOf(dir, advisor, impl, 1)
  t.after(() => relay.stop())

  const run = relay.start('Keep the work moving.')
  const pause = await run.requestPause('the operator asked to pause')
  assert.ok(pause, 'requesting a pause must produce one')
  assert.equal(pause.reason, 'operator_requested')
  const shown = [pause.detail ?? '', ...pause.evidence].join('\n')
  assert.match(shown, /advisor turn 1 of 1/, `the pause is on the last turn, which is the case under test: ${shown}`)
  assert.doesNotMatch(shown, /no advisor turn remains|ends the run on the advisor turn budget/i, `and must not claim continuing ends on the budget: ${shown}`)

  await run.continue()
  const outcome = await run.result()
  assert.equal(outcome.reason, 'done', `continuing must act on the DONE already in hand: ${outcome.reason} — ${outcome.detail}`)
  assert.equal(advisor.received.length, 1, `and take no further advisor turn: ${heads(advisor.received)}`)
})
