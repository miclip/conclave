/**
 * Closing a session does not revise an ending the transcript merely agrees with (#592).
 *
 * `close()` reconciles every turn against the rollout. For an ordinary turn that already ended on
 * its `Stop`, the rollout's `task_complete` says the same thing again.
 */

import { strict as assert } from 'node:assert'
import { appendFileSync, writeFileSync } from 'node:fs'
import test from 'node:test'
import { containAdapterRunDirs } from '../testkit/tempDir.ts'
import { MAIN, meta, ordinaryTurn, sessions, start, TURN, until } from './codexByHand.fixture.ts'

containAdapterRunDirs()
// Leaves on `/quit`, as Codex does. Otherwise the stand-in takes it as a prompt, and the close ends
// a second turn that is nothing to do with this one.
process.env['ORCH_FAKE_HONOURS_QUIT'] = '1'

test('#592 a graceful close adds nothing to a turn its Stop already ended', async (t) => {
  const main = sessions(t).file(MAIN)
  writeFileSync(main, meta(MAIN))
  const { session, seen, hook, ended, reading } = await start(t)
  hook('UserPromptSubmit', TURN, main, { prompt: 'say it' })
  appendFileSync(main, ordinaryTurn('said'))
  hook('Stop', TURN, main, { last_assistant_message: 'said' })
  await until('the turn to end', () => ended(TURN))

  const endings = () =>
    seen.flatMap((e) => {
      if (e.type === 'revision') return ['revision']
      if (e.type !== 'turn_end') return []
      const { outcome, confidence } = e.verdict
      return [`turn_end ${outcome}/${confidence} ${e.synthesized ? 'synthesized' : 'live'}`]
    })
  const live = ['turn_end completed/proven live']
  assert.deepEqual(endings(), live, 'the turn ended live, before the close')

  await session.close('graceful')
  // The stream has ended, so nothing the close emitted is still to arrive.
  await reading
  assert.deepEqual(endings(), live, 'the close repeated an ending the consumer already had')

  // The close did read the rollout, and what it found is on record.
  const turn = (await session.snapshot()).turns.find((x) => String(x.key) === TURN)
  assert.deepEqual(turn?.provenance?.map((p) => p.detail), ['Stop', 'stop_reason=end_turn'])
})
