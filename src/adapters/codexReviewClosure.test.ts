/**
 * A `/review` ends when its transcript says so, and nothing else does (#586).
 *
 * codex-cli 0.180.0 raises no `Stop` for a review. It runs one as two turns: the REVIEWER, which
 * hooks announce and whose ending is never in the main rollout, and its PARENT, which enters and
 * leaves review mode there and whose ending is.
 */

import { strict as assert } from 'node:assert'
import { appendFileSync, writeFileSync } from 'node:fs'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { containAdapterRunDirs } from '../testkit/tempDir.ts'
import { event, MAIN, meta, REVIEW_TURN, sessions, start, TURN, until, writeReviewer } from './codexByHand.fixture.ts'

containAdapterRunDirs()

const PARENT = '01a2d172-fce0-7c03-83e0-372cd12f95d3'
const OTHER = '01a2d173-28f6-7643-b58d-7d2ed426677a'
const FINDINGS = 'The denominator is wrong.'

const item = (turnId: string, type: string, text?: string): string =>
  event({
    type: 'item_completed',
    turn_id: turnId,
    item: { type, ...(text === undefined ? {} : { content: [{ type: 'Text', text }] }) },
  })
const started = (turnId: string, parent: string | null = null): string =>
  event({ type: 'task_started', turn_id: turnId, turn_attribution: { turn_id: turnId, parent_turn_id: parent } })
const complete = (turnId: string, extra = {}): string =>
  event({ type: 'task_complete', turn_id: turnId, last_agent_message: null, ...extra })
const aborted = (turnId: string): string => event({ type: 'turn_aborted', turn_id: turnId, reason: 'interrupted' })

/** The main rollout of one review, in recorded order, each record replaceable or droppable. */
function review(over: Partial<Record<'entered' | 'started' | 'exited' | 'end', string>> = {}, reviewer = REVIEW_TURN, parent = PARENT): string {
  return [
    over.entered ?? item(parent, 'EnteredReviewMode'),
    over.started ?? started(reviewer, parent),
    item(reviewer, 'UserMessage', 'look it over'),
    over.exited ?? item(parent, 'ExitedReviewMode'),
    item(parent, 'AgentMessage', FINDINGS),
    over.end ?? complete(parent),
  ].join('')
}

async function firstTurnReview(t: TestContext) {
  const s = sessions(t)
  const main = s.file(MAIN)
  writeFileSync(main, meta(MAIN))
  const reviewer = writeReviewer(s)
  const by = await start(t)
  by.hook('UserPromptSubmit', REVIEW_TURN, reviewer, { prompt: 'look it over' })
  await until('the main rollout to be bound', () => by.session.sessionIdentified)
  /** What the consumer saw about one turn, in order, without the events that are not its. */
  const story = (key = REVIEW_TURN): string[] =>
    by.seen
      .filter((e) => e.type === 'revision' || ('turnKey' in e && String(e.turnKey) === key))
      .map((e) => (e.type === 'message' ? `message ${e.text}` : e.type === 'turn_end' ? `turn_end ${e.verdict.outcome}` : e.type))
  return { ...by, main, reviewer, story }
}

test('#586 a first-turn review ends once, after its findings, and the next send is taken', async (t) => {
  const { session, main, story, ended, seen } = await firstTurnReview(t)
  await assert.rejects(session.send('too early', { kind: 'orchestrator' }), /a turn is already open/)

  appendFileSync(main, review())
  await until('the review to end', () => ended(REVIEW_TURN))
  const expected = ['turn_start', `message ${FINDINGS}`, 'turn_end completed']
  assert.deepEqual(story(), expected)
  const end = seen.find((e) => e.type === 'turn_end')
  // The grade any completion gets when no `Stop` vouches for it. See `classify`, rule 3b.
  assert.equal(end?.type === 'turn_end' && end.verdict.confidence, 'inferred')
  assert.equal(end?.type === 'turn_end' && end.transportOpen, undefined)

  // One turn, not the reviewer's and its parent's.
  const turns = (await session.snapshot()).turns
  assert.deepEqual(
    turns.map((x) => [String(x.key), x.prompt, x.state, x.assistantText]),
    [[REVIEW_TURN, 'look it over', 'completed', FINDINGS]],
  )

  assert.ok(await session.send('now the next thing', { kind: 'orchestrator' }))
  // Reconciles every turn against the same transcript, which has nothing new to say about this one.
  await session.close('graceful')
  assert.deepEqual(story(), expected)
})

test('#586 later reviews end too, each on its own parent', async (t) => {
  const { main, reviewer, hook, story, ended } = await firstTurnReview(t)
  appendFileSync(main, review())
  await until('the first review to end', () => ended(REVIEW_TURN))

  hook('UserPromptSubmit', TURN, main, { prompt: 'look it over' })
  appendFileSync(main, started(TURN) + item(TURN, 'UserMessage', 'look it over') + item(TURN, 'AgentMessage', 'ok') + complete(TURN))
  hook('Stop', TURN, main, { last_assistant_message: 'ok' })
  await until('the ordinary turn to end', () => ended(TURN))

  const second = '01a2d173-2920-7aa1-9382-1525f4ab8bdb'
  hook('UserPromptSubmit', second, reviewer, { prompt: 'look it over' })
  appendFileSync(main, review({}, second, OTHER))
  await until('the second review to end', () => ended(second))
  assert.deepEqual(story(second), ['turn_start', `message ${FINDINGS}`, 'turn_end completed'])
  assert.deepEqual(story(), ['turn_start', `message ${FINDINGS}`, 'turn_end completed'])
})

test('#586 a review interrupted at the terminal ends cancelled', async (t) => {
  const { session, main, story, ended } = await firstTurnReview(t)
  appendFileSync(main, review({ end: aborted(PARENT) }))
  await until('the review to end', () => ended(REVIEW_TURN))
  assert.deepEqual(story(), ['turn_start', `message ${FINDINGS}`, 'turn_end cancelled'])
  assert.ok(await session.send('now the next thing', { kind: 'orchestrator' }))
})

test('#586 a review whose parent ended in an error ends abnormally, carrying it', async (t) => {
  const { main, seen, ended } = await firstTurnReview(t)
  appendFileSync(main, review({ end: complete(PARENT, { error: { message: 'out of credits' } }) }))
  await until('the review to end', () => ended(REVIEW_TURN))
  const end = seen.find((e) => e.type === 'turn_end')
  assert.ok(end?.type === 'turn_end')
  assert.equal(end.verdict.outcome, 'unknown_abnormal_end')
  assert.match(JSON.stringify(end.verdict.provenance), /out of credits/)
})

test('#586 a review read by a reconcile rather than the tail still says its findings first', async (t) => {
  const { session, main, story } = await firstTurnReview(t)
  appendFileSync(main, review())
  // Stands the tail down at once, so the close's own reconcile is what reads the ending.
  await session.close('graceful')
  assert.deepEqual(story(), ['turn_start', `message ${FINDINGS}`, 'turn_end completed'])
})

for (const [name, records] of [
  ['it never entered review mode', review({ entered: '' })],
  ['it never left review mode', review({ exited: '' })],
  ['another turn left review mode', review({ exited: item(OTHER, 'ExitedReviewMode') })],
  ['it names no parent', review({ started: started(REVIEW_TURN) })],
  ['it names a different parent', review({ started: started(REVIEW_TURN, OTHER) })],
  ['the ending is another turn’s', review({ end: complete(OTHER) })],
  ['the ending has not been written', review({ end: '' })],
  [
    'its parent ran a different reviewer first',
    item(PARENT, 'EnteredReviewMode') + started(OTHER, PARENT) + review({ entered: '' }),
  ],
] as const) {
  test(`#586 a turn stays open when ${name}`, async (t) => {
    const { session, main, messages, story } = await firstTurnReview(t)
    appendFileSync(main, records + event({ type: 'agent_message', message: 'read to here' }))
    // The settling check follows delivery in the same poll, so this message means it has run.
    await until('the whole transcript to be read', () => messages().some((m) => m.includes('read to here')))
    const turn = (await session.snapshot()).turns.find((x) => String(x.key) === REVIEW_TURN)
    assert.equal(turn?.state, 'in_progress')
    assert.equal(story().some((x) => x.startsWith('turn_end')), false)
    await assert.rejects(session.send('next', { kind: 'orchestrator' }), /a turn is already open/)
  })
}

for (const [name, parent] of [
  ['an ordinary turn', null],
  ['a parented turn that is not a review', OTHER],
] as const) {
  test(`#586 ${name} the transcript completes still waits for its delayed Stop (#447)`, async (t) => {
    const s = sessions(t)
    const main = s.file(MAIN)
    writeFileSync(main, meta(MAIN))
    const { seen, hook, messages, ended } = await start(t)
    hook('UserPromptSubmit', TURN, main, { prompt: 'say it' })
    appendFileSync(
      main,
      started(TURN, parent) + item(TURN, 'UserMessage', 'say it') + item(TURN, 'AgentMessage', 'said') + complete(TURN, { last_agent_message: 'said' }),
    )
    await until('the completion to be read', () => messages().length > 0)
    assert.equal(ended(TURN), false)
    hook('Stop', TURN, main, { last_assistant_message: 'said' })
    await until('the turn to end', () => ended(TURN))
    assert.deepEqual(seen.map((e) => e.type), ['turn_start', 'message', 'turn_end'])
    const end = seen.at(-1)
    assert.equal(end?.type === 'turn_end' && end.synthesized, false)
  })
}
