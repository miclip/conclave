/**
 * Holding what cannot be told yet, without a seat around it (#609).
 *
 * `adapter.test.ts` has what this is for. Here are the exact limits, and what a stream cannot show.
 *
 *   node --test src/adapters/opencodeApi/parts.test.ts
 */

import { strict as assert } from 'node:assert'
import test from 'node:test'
import { HELD_CHARS, HELD_RUNS, StreamedParts, type IsOurs } from './parts.ts'

const part = (partId: string, messageId = 'msg_1') => ({ messageId, partId })
const ours: IsOurs = () => true
const unplaced: IsOurs = () => undefined

test('#609 64K characters and 1024 runs may be held, and not one more', () => {
  assert.deepEqual([HELD_CHARS, HELD_RUNS], [65_536, 1_024])
  const chars = new StreamedParts()
  chars.add(part('a'), '.'.repeat(HELD_CHARS))
  assert.equal(chars.overfull, false)
  chars.add(part('b'), '.')
  assert.equal(chars.overfull, true)

  const runs = new StreamedParts()
  for (let i = 0; i < HELD_RUNS; i++) runs.add(part(`p${i}`), '.')
  assert.equal(runs.overfull, false)
  runs.add(part('one more'), '.')
  assert.equal(runs.overfull, true)
})

test('#609 consecutive deltas of one part are one run, so a long reply is not too many', () => {
  const parts = new StreamedParts()
  for (let i = 0; i < HELD_RUNS * 2; i++) parts.add(part('a'), '.')
  assert.equal(parts.overfull, false)
  parts.announce(part('a'), 'text')
  assert.deepEqual(parts.take(ours), [{ kind: 'text', message: 'msg_1', part: 'msg_1 a', text: '.'.repeat(HELD_RUNS * 2), whole: false }])
})

test('#612 a part held too long is not too much once the server’s own text for it is short', () => {
  const parts = new StreamedParts()
  parts.add(part('a'), '.'.repeat(HELD_CHARS + 1))
  assert.equal(parts.overfull, true)
  parts.finish(part('a'), 'short')
  assert.equal(parts.overfull, false)
})

test('#609 only what is still held counts towards the limit', () => {
  const parts = new StreamedParts()
  parts.announce(part('a'), 'text')
  for (let i = 0; i < 3; i++) {
    parts.add(part('a'), '.'.repeat(HELD_CHARS - 1))
    parts.take(ours)
  }
  parts.add(part('unknown'), '.')
  assert.equal(parts.overfull, false)
})

test('#609 a part that is neither reply nor reasoning is not waited on, whoever’s message it is in', () => {
  const parts = new StreamedParts()
  parts.announce(part('tool'), 'tool')
  parts.add(part('tool'), 'output')
  assert.equal(parts.unidentified(unplaced), false)
  assert.deepEqual(parts.giveUp(unplaced), { said: [], lost: false })
})

test('#609 clearing lets go of everything held', () => {
  const parts = new StreamedParts()
  parts.add(part('a'), '.'.repeat(HELD_CHARS + 1))
  parts.clear()
  assert.equal(parts.overfull, false)
  parts.announce(part('a'), 'text')
  assert.deepEqual(parts.take(ours), [])
})
