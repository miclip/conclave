/**
 * What is still queued when a run ends is on the record, however the run ends (#457).
 *
 *   node --test src/relay/undeliveredNotes.test.ts
 *
 * The note saying a human message never reached its recipient, and the one saying an orchestrator
 * notice never reached the advisor, were written only where a run ended on DONE. Every other ending
 * dropped both in silence, and those are the endings most likely to be holding something.
 *
 * Every case reads the EVENT STREAM, not only the log: `run_end` promises a subscriber that nothing
 * follows it, so a note recorded after it reaches no console and no session record.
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
import { waitFor } from '../testkit/waitFor.ts'
import type { RelayEvent } from './observe.ts'
import { Relay, type RelayOptions } from './relay.ts'

function repo(t: TestContext): string {
  const dir = tempDir(t, 'conclave-undelivered')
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

const MESSAGE = 'Stay off the adapters.'
const HUMAN = 'human message not delivered to '
const NOTICE = /^orchestrator notice (not|never) delivered to the advisor/

interface Setup {
  relay: Relay
  advisor: FakeRotationSession
  seats: FakeRotationSession[]
  /** Present only when the test declared one. */
  reviewer: FakeRotationSession | undefined
  events: RelayEvent[]
  finished: () => boolean
}

async function setup(t: TestContext, advisorReplies: string[], seatReplies: string[][], over: Partial<RelayOptions> = {}, reviewerReplies?: string[]): Promise<Setup> {
  const cwd = repo(t)
  const advisor = new FakeRotationSession('advisor', 'codex', advisorReplies)
  const seats = seatReplies.map((replies, i) => new FakeRotationSession(`impl-${i + 1}`, 'claude', replies))
  const reviewer = reviewerReplies && new FakeRotationSession('reviewer', 'claude', reviewerReplies)
  const specs = seats.map((_, i) => ({ id: i === 0 ? 'implementer' : `implementer-${i + 1}`, agent: 'claude', role: 'implementer' as const }))
  const relay = await Relay.start({
    registry: registryOf({ codex: [advisor], claude: reviewer ? [...seats, reviewer] : seats }),
    cwd,
    lead: { id: 'advisor', agent: 'codex', role: 'advisor' },
    implementer: specs[0]!,
    implementers: specs,
    ...(reviewer ? { reviewer: { id: 'reviewer', agent: 'claude', role: 'reviewer' as const } } : {}),
    maxAdvisorTurns: 8,
    ...over,
  })
  t.after(() => relay.stop())
  const events: RelayEvent[] = []
  let finished = false
  void (async () => {
    for await (const e of relay.observe()) events.push(e)
    finished = true
  })()
  return { relay, advisor, seats, reviewer, events, finished: () => finished }
}

/** The notes matching `is`, in the log and on the stream, required to agree and to precede `run_end`. */
async function notesBeforeEnd(s: Setup, is: (text: string) => boolean): Promise<string[]> {
  await waitFor(s.finished, { within: 10_000, describe: 'the subscription to end' })
  const logged = s.relay.log.filter((m) => m.from === 'orchestrator' && is(m.text)).map((m) => m.text)
  const streamed = s.events.flatMap((e) => (e.type === 'message' && e.message.from === 'orchestrator' && is(e.message.text) ? [e.message.text] : []))
  assert.equal(s.events.filter((e) => e.type === 'run_end').length, 1, 'the run ends once')
  assert.equal(s.events.at(-1)?.type, 'run_end', 'and nothing follows it')
  assert.deepEqual(streamed, logged, 'every note in the log reached the stream, so each came before run_end')
  return logged
}
const human = (text: string): boolean => text.startsWith(HUMAN)
const notice = (text: string): boolean => NOTICE.test(text)

/** Broadcast MESSAGE when the first report is recorded, when the seat's prompt has already gone. */
function sayOnReport(): { over: Partial<RelayOptions>; bind: (relay: Relay) => void } {
  let relay: Relay | undefined
  let said = false
  return {
    over: {
      onLog: (m) => {
        if (m.kind !== 'report' || said) return
        said = true
        relay!.say(MESSAGE)
      },
    },
    bind: (r) => {
      relay = r
    },
  }
}

test('#457 a message held when a ceiling ends the run is recorded once, before run_end', async (t) => {
  const inject = sayOnReport()
  // The briefing, the goal turn, the work turn, and the advisor turn that reads the report.
  const s = await setup(t, ['Do it.', 'Do more.', 'DONE'], [['ack', 'Did it.', 'Did more.']], { ...inject.over, ceilings: { maxTurns: 4 } })
  inject.bind(s.relay)
  const outcome = await s.relay.run('Keep the work moving.')
  assert.equal(outcome.reason, 'ceiling', outcome.detail)
  assert.ok(s.advisor.received.some((p) => p.includes(MESSAGE)), 'precondition: the advisor\'s copy was delivered')
  // The seat HAS worked, so the reason given on DONE would be false of it here.
  assert.deepEqual(await notesBeforeEnd(s, human), [`${HUMAN}implementer: the run ended (ceiling) before any exchange could carry it`])
})

test('#457 a message held when the operator aborts is recorded once, before run_end', async (t) => {
  const s = await setup(t, ['Do it.', 'Do more.', 'DONE'], [['ack', 'Did it.']])
  s.seats[0]!.holdTurn = 1
  const run = s.relay.start('Keep the work moving.')
  await waitFor(() => s.seats[0]!.holding, { within: 10_000, describe: 'the seat to be mid-turn' })
  s.relay.say(MESSAGE)
  const aborting = run.abort('enough')
  s.seats[0]!.releaseTurn()
  assert.deepEqual(await aborting, { reason: 'stopped', detail: 'enough' })
  assert.deepEqual(await notesBeforeEnd(s, human), [`${HUMAN}implementer: the run ended (stopped) before any exchange could carry it`])
  await s.relay.stop()
  assert.equal(s.relay.log.filter((m) => human(m.text)).length, 1, 'and tearing the relay down afterwards does not say it again')
})

test('#457 a message held when the transport fails is recorded once, before run_end', async (t) => {
  const inject = sayOnReport()
  const s = await setup(t, ['Do it.', 'DONE'], [['ack', 'Did it.']], inject.over)
  inject.bind(s.relay)
  s.advisor.failSendOnTurn = 1 // Turn 0 is the goal; 1 would carry the report.
  const outcome = await s.relay.run('Keep the work moving.')
  assert.equal(outcome.reason, 'transport_failed', outcome.detail)
  assert.deepEqual(await notesBeforeEnd(s, human), [`${HUMAN}implementer: the run ended (transport_failed) before any exchange could carry it`])
})

test('#457 a message held at DONE is recorded once, before run_end, in the words it always had', async (t) => {
  let relay: Relay
  const s = await setup(t, ['DONE', 'DONE'], [['ack', 'NONE'], ['ack', 'NONE']], {
    onLog: (m) => {
      if (m.kind === 'goal') relay.say(MESSAGE)
    },
  })
  relay = s.relay
  const outcome = await relay.run('Keep the work moving.')
  assert.equal(outcome.reason, 'done', outcome.detail)
  assert.deepEqual(await notesBeforeEnd(s, human), [
    `${HUMAN}implementer, implementer-2: never been given an instruction in this run, so there was no work for the ` +
      `message to apply to. It was held for the next instruction rather than sent as a turn of its own, and the run ended before one came`,
  ])
})

test('#457 a message typed during the closing question is recorded, and not as one for a seat with no work', async (t) => {
  const s = await setup(t, ['Do it.', 'DONE'], [['ack', 'Did it.', 'NONE']])
  s.seats[0]!.onSend = (prompt) => {
    if (prompt.startsWith('The advisor considers this work complete')) s.relay.say(MESSAGE)
  }
  const outcome = await s.relay.run('Keep the work moving.')
  assert.equal(outcome.reason, 'done', outcome.detail)
  assert.deepEqual(await notesBeforeEnd(s, human), [`${HUMAN}advisor, implementer: the run ended (done) before any exchange could carry it`])
})

test('#457 a message held when the relay is stopped at a pause is recorded once, before run_end', async (t) => {
  const s = await setup(t, ['ESCALATE: which parser?', 'DONE'], [['ack']])
  const run = s.relay.start('Build the parser.')
  assert.equal((await run.untilPause())?.reason, 'advisor_escalated')
  s.relay.say(MESSAGE)
  await s.relay.stop()
  assert.equal((await run.result()).reason, 'stopped')
  assert.deepEqual(await notesBeforeEnd(s, human), [`${HUMAN}advisor, implementer: the run ended (stopped) before any exchange could carry it`])
})

test('#457 an orchestrator notice held when the run is aborted is recorded once, before run_end', async (t) => {
  const s = await setup(t, ['ESCALATE: which parser?', 'DONE'], [['ack']])
  const run = s.relay.start('Build the parser.')
  assert.ok(await run.untilPause())
  run.armCheckpoint('the parser lands') // Queues the briefing the next advisor prompt would carry.
  await run.abort('enough')
  const notes = await notesBeforeEnd(s, notice)
  assert.equal(notes.length, 1, JSON.stringify(notes))
  assert.match(notes[0]!, /^orchestrator notice not delivered to the advisor: the run ended \(stopped\) before any prompt could carry it: /)
  assert.ok(notes[0]!.includes('the parser lands'), `it says which notice: ${notes[0]}`)
  assert.ok(!notes[0]!.includes('DONE with no advisor turn left'), 'and does not claim an ending that did not happen')
})

test('#457 an orchestrator notice lost to a DONE on the last turn is recorded once, before run_end', async (t) => {
  const s = await setup(t, ['COMMAND: /compact\nDONE'], [['ack', 'NONE']], { maxAdvisorTurns: 1 })
  const outcome = await s.relay.run('Build the parser.')
  assert.equal(outcome.reason, 'done', outcome.detail)
  assert.match(outcome.detail ?? '', /orchestrator notice not delivered to the advisor: [\s\S]*\/compact/, 'the outcome detail still says so')
  const notes = await notesBeforeEnd(s, notice)
  assert.equal(notes.length, 1, JSON.stringify(notes))
  assert.match(notes[0]!, /never delivered to the advisor: the run ended on its DONE with no advisor turn left to carry it: /)
})

test('#457 the budget ending, which cites each held message itself, does not have it recorded twice', async (t) => {
  const inject = sayOnReport()
  const s = await setup(t, ['Do it.'], [['ack', 'Did it.']], { ...inject.over, maxAdvisorTurns: 1 })
  inject.bind(s.relay)
  const outcome = await s.relay.run('Keep the work moving.')
  assert.equal(outcome.reason, 'budget', outcome.detail)
  const notes = await notesBeforeEnd(s, human)
  assert.equal(notes.length, 1, JSON.stringify(notes))
  assert.match(notes[0]!, /not delivered to advisor, implementer \(msg \d+\): the run ended on the advisor turn budget/)
})

test('#457 stopping the relay while a spent budget drains does not record a held message twice', async (t) => {
  // Two writers and one ending. `stop()` ends the run and records what is held; the seat's turn then
  // completes INSIDE the graceful close, as a reconciling adapter's does, so the loop is still there
  // to finish its drain and build the budget ending, which records held messages of its own.
  const s = await setup(t, ['@seat implementer: Slow work.\n@seat implementer-2: Quick work.'], [['ack', 'Did it.'], ['ack', 'Did it.']], {
    maxAdvisorTurns: 1,
  })
  const slow = s.seats[0]!
  slow.holdTurn = 1
  let endedInClose = false
  const close = slow.close.bind(slow)
  slow.close = async (mode) => {
    if (slow.holding) {
      slow.releaseTurn()
      endedInClose = true
      // Past the relay's own poll, so the turn is taken rather than abandoned by the close.
      await new Promise((r) => setTimeout(r, 500))
    }
    await close(mode)
  }
  const run = s.relay.start('Keep the work moving.')
  const unread = (seat: string): boolean => s.relay.log.some((m) => m.text.startsWith(`the advisor did not read ${seat}'s report`))
  await waitFor(() => unread('implementer-2'), { within: 10_000, describe: 'the budget to be spent with one seat still working' })
  assert.ok(slow.holding, 'precondition: the run is draining')
  s.relay.say(MESSAGE)
  s.relay.say('And leave the README alone.', { only: 'implementer-2' })

  await s.relay.stop()

  assert.equal((await run.result()).reason, 'stopped')
  assert.ok(endedInClose, 'precondition: the turn ended inside the close')
  assert.ok(unread('implementer'), 'precondition: and the loop took it, so it went on to build the budget ending')
  // One note covers both messages: it names who was holding something, not each thing held.
  assert.deepEqual(await notesBeforeEnd(s, human), [
    `${HUMAN}advisor, implementer, implementer-2: the run ended (stopped) before any exchange could carry it`,
  ])
})

test('#457 what an abort\'s drain still delivers to the advisor is not recorded as undelivered', async (t) => {
  // The outcome is settled at the pause while the other seat is mid-turn, and that seat's report is
  // then handed to the advisor with whatever is queued for it. So the notes wait for the drain.
  const s = await setup(
    t,
    ['@seat implementer: Slow work.\n@seat implementer-2: Ask something.', 'Noted.', 'DONE'],
    [['ack', 'Did it.'], ['ack', 'UNANSWERED: which storage?']],
  )
  s.seats[0]!.holdTurn = 1
  const run = s.relay.start('Keep the work moving.')
  assert.equal((await run.untilPause())?.reason, 'implementer_unanswered')
  s.relay.say(MESSAGE)
  run.armCheckpoint('the parser lands')
  const aborting = run.abort('enough')
  await waitFor(() => s.relay.outcome !== undefined, { within: 10_000, describe: 'the abort to settle the outcome' })
  assert.ok(s.seats[0]!.holding, 'precondition: a seat is still draining')
  s.seats[0]!.releaseTurn()
  await aborting
  assert.ok(s.advisor.received.at(-1)!.includes(MESSAGE), 'precondition: the drain carried the message to the advisor')
  assert.ok(s.advisor.received.at(-1)!.includes('the parser lands'), 'precondition: and the notice')
  assert.deepEqual(
    await notesBeforeEnd(s, human),
    [`${HUMAN}implementer, implementer-2: the run ended (stopped) before any exchange could carry it`],
    'the advisor was told, so it is not named',
  )
  assert.deepEqual(await notesBeforeEnd(s, notice), [], 'and the notice arrived')
})

test('#455 a message queued for the reviewer after its last review does not hold off DONE, and is recorded once', async (t) => {
  // The advisor answers DONE to everything after its first instruction, and only another review
  // dispatch could deliver the reviewer's copy -- so a DONE that waits for it waits for the budget.
  const CONSTRAINT = 'CONSTRAINT'
  let relay: Relay
  let said = false
  const s = await setup(
    t,
    ['Do it.', ...Array.from({ length: 10 }, () => 'DONE')],
    [['ack', 'Did it.', 'Noted.', 'NONE']],
    {
      maxAdvisorTurns: 8,
      onLog: (m) => {
        if (m.kind !== 'report' || m.from !== 'reviewer' || said) return
        said = true
        relay.say(CONSTRAINT)
      },
    },
    ['ack', 'ACCEPT'],
  )
  relay = s.relay
  const outcome = await relay.run('Keep the work moving.')
  assert.ok(said, 'precondition: the reviewer reported, and the broadcast followed it')
  assert.equal(outcome.reason, 'done', `the run must end on the advisor's DONE: ${outcome.detail}`)
  assert.equal(s.seats[0]!.received.filter((p) => p.includes(CONSTRAINT)).length, 1, 'the implementer still answers its own copy')
  assert.ok(s.advisor.received.some((p) => p.includes(CONSTRAINT)), 'and the advisor is still sent its own')
  assert.deepEqual(s.reviewer!.received.filter((p) => p.includes(CONSTRAINT)), [], 'no prompt carried it to the reviewer')
  // The reviewer HAS been given work, so it is not described as a seat that never had any.
  assert.deepEqual(await notesBeforeEnd(s, human), [`${HUMAN}reviewer: the run ended (done) before any exchange could carry it`])
})

test('#457 a run that ends holding nothing records neither note', async (t) => {
  const done = await setup(t, ['Do it.', 'DONE'], [['ack', 'Did it.', 'NONE']])
  assert.equal((await done.relay.run('Go.')).reason, 'done')
  const ceiling = await setup(t, ['Do it.', 'Do more.'], [['ack', 'Did it.']], { ceilings: { maxTurns: 4 } })
  assert.equal((await ceiling.relay.run('Go.')).reason, 'ceiling')
  const failed = await setup(t, ['Do it.'], [['ack', 'Did it.']])
  failed.advisor.failSendOnTurn = 1
  assert.equal((await failed.relay.run('Go.')).reason, 'transport_failed')
  const stopped = await setup(t, ['ESCALATE: which?'], [['ack']])
  const run = stopped.relay.start('Go.')
  assert.ok(await run.untilPause())
  await stopped.relay.stop()
  for (const s of [done, ceiling, failed, stopped]) assert.deepEqual(await notesBeforeEnd(s, (x) => human(x) || notice(x)), [])
})
