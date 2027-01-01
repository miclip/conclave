/**
 * `/review <text>` is echoed as `<text>`, and that echo is the command's (#586).
 *
 * Codex drops the command's name from the prompt its hook carries, so a send in flight behind a
 * review compared the review's text to its own, called it corruption, and typed itself again:
 * Codex took the message twice.
 */

import { strict as assert } from 'node:assert'
import { appendFileSync, writeFileSync } from 'node:fs'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { containAdapterRunDirs } from '../testkit/tempDir.ts'
import { event, MAIN, meta, REVIEW_TURN, sessions, start, TURN, until, writeReviewer } from './codexByHand.fixture.ts'

containAdapterRunDirs()
process.env['ORCH_FAKE_SWALLOW_SLASH'] = '1'

const TEXT = 'look it over'
const NEXT = 'What is 35*3?'
/** The id the fake child gives the first prompt it does not swallow. */
const NEXT_TURN = 'fake-turn-1'

async function afterReview(t: TestContext, typed = `/review ${TEXT}`) {
  const s = sessions(t)
  const main = s.file(MAIN)
  writeFileSync(main, meta(MAIN))
  const reviewer = writeReviewer(s)
  const by = await start(t)
  await by.session.submitRaw(typed)
  const unsolicited = (key: string): boolean | undefined => {
    const e = by.seen.find((x) => x.type === 'turn_start' && String(x.turnKey) === key)
    assert.ok(e?.type === 'turn_start', `turn ${key} must open`)
    return e.unsolicited
  }
  const errors = (): string[] => by.seen.flatMap((e) => (e.type === 'error' ? [e.message] : []))
  const typedCount = (text: string): number =>
    by.session.inputLog.filter((a) => a.bytes?.includes(text)).length
  const escapes = (): number => by.session.inputLog.filter((a) => a.kind === 'cancel').length
  return { ...by, main, reviewer, unsolicited, errors, typedCount, escapes }
}

test('#586 a review’s echo behind a pending send is the review’s, and the send resolves to its own turn', async (t) => {
  const { session, hook, seen, main, reviewer, unsolicited, errors, typedCount, escapes, ended, messages } = await afterReview(t)
  // The claim is made before `send` first yields, so this hook lands while it is pending.
  const sending = session.send(NEXT, { kind: 'orchestrator' })
  hook('UserPromptSubmit', REVIEW_TURN, reviewer, { prompt: TEXT })

  assert.equal(String(await sending), NEXT_TURN)
  assert.deepEqual(errors(), [])
  assert.equal(typedCount(NEXT), 1, 'typed once')
  assert.equal(escapes(), 0, 'and nothing was cancelled')
  await until('both turns to be announced', () => seen.filter((e) => e.type === 'turn_start').length === 2)
  assert.equal(unsolicited(REVIEW_TURN), undefined)

  // The review's ending is only read now, with the next turn already open.
  const parent = '01a2d172-fce0-7c03-83e0-372cd12f95d3'
  const item = (type: string): string => event({ type: 'item_completed', turn_id: parent, item: { type } })
  appendFileSync(
    main,
    item('EnteredReviewMode') +
      event({ type: 'task_started', turn_id: REVIEW_TURN, turn_attribution: { parent_turn_id: parent } }) +
      event({ type: 'user_message', message: TEXT }) +
      item('ExitedReviewMode') +
      event({ type: 'agent_message', message: 'findings' }) +
      event({ type: 'task_complete', turn_id: parent, last_agent_message: null }),
  )
  await until('the overtaken review to end', () => ended(REVIEW_TURN))
  assert.equal(ended(NEXT_TURN), false)
  await assert.rejects(session.send('a third', { kind: 'orchestrator' }), /a turn is already open/)

  // And the turn that overtook it is still tailed.
  appendFileSync(
    main,
    event({ type: 'task_started', turn_id: NEXT_TURN }) +
      event({ type: 'user_message', message: NEXT }) +
      event({ type: 'agent_message', message: '105' }),
  )
  await until('the next turn to be narrated', () => messages().includes('105'))
  assert.equal(seen.filter((e) => e.type === 'turn_end').length, 1)
})

test('#586 a review’s echo is consumed once', async (t) => {
  const { hook, seen, reviewer, unsolicited } = await afterReview(t)
  hook('UserPromptSubmit', REVIEW_TURN, reviewer, { prompt: TEXT })
  hook('UserPromptSubmit', TURN, reviewer, { prompt: TEXT })
  await until('both turns to be announced', () => seen.filter((e) => e.type === 'turn_start').length === 2)
  assert.equal(unsolicited(REVIEW_TURN), undefined)
  assert.equal(unsolicited(TURN), true)
})

test('#586 a prompt corrupted after the echo was consumed is still caught', async (t) => {
  const { session, hook, reviewer, errors } = await afterReview(t)
  const sending = session.send(NEXT, { kind: 'orchestrator' })
  sending.catch(() => {})
  hook('UserPromptSubmit', REVIEW_TURN, reviewer, { prompt: TEXT })
  // The same words again, which the spent entry must not excuse.
  hook('UserPromptSubmit', TURN, reviewer, { prompt: TEXT })
  await until('the corruption to be reported', () => errors().length > 0)
  assert.match(errors()[0]!, /#174: the child accepted a corrupted prompt/)
  assert.match(errors()[0]!, new RegExp(TURN))
})

for (const [name, typed, prompt, own] of [
  ['text missing its last character', `/review ${TEXT}`, TEXT.slice(0, -1), false],
  ['text with more after it', `/review ${TEXT}`, `${TEXT} please`, false],
  ['a command that only starts like it', `/reviewer ${TEXT}`, TEXT, false],
  ['another command', `/compact ${TEXT}`, TEXT, false],
  ['the same words in the main thread', `/review ${TEXT}`, TEXT, true],
] as const) {
  test(`#586 not a review’s echo: ${name}`, async (t) => {
    const { hook, seen, main, reviewer, unsolicited } = await afterReview(t, typed)
    hook('UserPromptSubmit', TURN, own ? main : reviewer, { prompt })
    await until('the turn to be announced', () => seen.some((e) => e.type === 'turn_start'))
    assert.equal(unsolicited(TURN), true)
  })
}

test('#586 words left behind by an interrupted review can still be sent as an instruction', async (t) => {
  // Measured: a review interrupted before its hook fires raises none, and its entry stays.
  const { session, hook, main, errors } = await afterReview(t)
  const sending = session.send(TEXT, { kind: 'orchestrator' })
  hook('UserPromptSubmit', TURN, main, { prompt: TEXT })
  assert.equal(String(await sending), TURN)
  assert.deepEqual(errors(), [])
})
