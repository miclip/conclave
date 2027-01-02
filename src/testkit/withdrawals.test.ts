/** That the resolver refuses what the assertions it replaced let through (#596). */

import { strict as assert } from 'node:assert'
import test from 'node:test'
import type { AgentEvent } from '../contract/session.ts'
import { turnKey } from '../contract/session.ts'
import { assertWithdraws, standingOutcomes } from './withdrawals.ts'

const base = { at: 0, provisional: false, turnKey: turnKey('a') }
const message = (seq: number): AgentEvent => ({ ...base, type: 'message', role: 'assistant', text: 'said', seq })
const end = (seq: number, outcome: 'timed_out' | 'completed'): AgentEvent =>
  ({ ...base, type: 'turn_end', synthesized: false, seq, verdict: { outcome, confidence: 'proven', provenance: [] } })
const revision = (seq: number, replaces: number[], reason: 'late_signal' | 'rewrite' = 'late_signal'): AgentEvent =>
  ({ ...base, type: 'revision', reason, replaces, provenance: [], seq })

const first = end(2, 'timed_out')
const good = [message(1), first, revision(3, [2]), end(4, 'completed')]

test('one ending withdrawn by its own number is accepted', () => {
  assert.equal(assertWithdraws(good, first, 'x').seq, 3)
  assert.deepEqual([...standingOutcomes(good)], [['a', 'completed']])
})

const BAD: Record<string, AgentEvent[]> = {
  'a message with the same number': [message(2), first, revision(3, [2]), end(4, 'completed')],
  'a message with the same number, after the ending': [first, message(2), revision(3, [2]), end(4, 'completed')],
  'another event named beside it': [message(1), first, revision(3, [1, 2]), end(4, 'completed')],
  'the ending named twice': [message(1), first, revision(3, [2, 2]), end(4, 'completed')],
  'a number nobody had': [message(1), first, revision(3, [2, 9]), end(4, 'completed')],
  'a number given out only later': [message(1), first, revision(3, [4]), end(4, 'completed')],
}
for (const [what, events] of Object.entries(BAD)) {
  test(`refused: ${what}`, () => {
    assert.throws(() => assertWithdraws(events, first, 'x'), assert.AssertionError)
    assert.throws(() => standingOutcomes(events), assert.AssertionError)
  })
}

test('refused: the same ending withdrawn by two revisions', () => {
  assert.throws(() => assertWithdraws([...good, revision(5, [2])], first, 'x'), /withdrawn by 2 revisions/)
})

test('a rewrite may withdraw what was read, and not an ending', () => {
  assert.deepEqual([...standingOutcomes([message(1), end(2, 'completed'), revision(3, [1], 'rewrite')])], [['a', 'completed']])
  assert.throws(() => standingOutcomes([message(1), end(2, 'completed'), revision(3, [1, 2], 'rewrite')]), /only what was read/)
})
