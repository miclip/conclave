/**
 * A session whose first turn is `/review` reads its OWN rollout, not the reviewer's (#590).
 *
 * The hooks are delivered by hand, in the order and shape codex-cli 0.180.0 was recorded sending:
 * the reviewer's `UserPromptSubmit` carries the main `session_id` and the reviewer's
 * `transcript_path`. The fake child only provides a live pty.
 */

import { strict as assert } from 'node:assert'
import { appendFileSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { containAdapterRunDirs } from '../testkit/tempDir.ts'
import { findRollout, isForeignRollout } from '../transcript/codexRollout.ts'
import { DECOY, event, MAIN, meta, ordinaryTurn, REVIEW_TURN, REVIEWER, sessions, start, TURN, until, writeReviewer } from './codexByHand.fixture.ts'

containAdapterRunDirs()

test('#590 a first-turn review binds the main rollout, past a newer decoy, and a later turn is read from it', async (t) => {
  const s = sessions(t)
  const main = s.file(MAIN)
  writeFileSync(main, meta(MAIN))
  const reviewer = writeReviewer(s)
  // Another session's, and the newest file in the directory by name and by mtime.
  const decoy = s.file(DECOY, '23-59-59')
  writeFileSync(decoy, meta(DECOY) + event({ type: 'agent_message', message: 'decoy' }))
  utimesSync(main, 1, 1)

  const { session, hook, messages, ended } = await start(t)
  hook('UserPromptSubmit', REVIEW_TURN, reviewer, { prompt: 'look it over' })
  await until('the main rollout to be bound', () => session.sessionIdentified)

  // Every later hook names the reviewer's path, so the message can only come from the binding.
  hook('UserPromptSubmit', TURN, reviewer, { prompt: 'say it' })
  appendFileSync(main, ordinaryTurn('from the main rollout'))
  hook('Stop', TURN, reviewer, { last_assistant_message: 'from the main rollout' })
  await until('the ordinary turn to end', () => ended(TURN))

  assert.deepEqual(messages(), ['from the main rollout'])
  const turn = (await session.snapshot()).turns.find((x) => String(x.key) === TURN)
  assert.equal(turn?.assistantText, 'from the main rollout')
})

test('#590 a main rollout that appears late is bound when it does, and nothing stands in for it', async (t) => {
  const s = sessions(t)
  const reviewer = writeReviewer(s)
  const { session, hook, messages, ended } = await start(t)
  hook('UserPromptSubmit', REVIEW_TURN, reviewer, { prompt: 'look it over' })

  // `snapshot()` makes a whole search of its own, so this is an observed miss and not a sleep.
  assert.equal((await session.snapshot()).containedFallback, true)
  const main = s.file(MAIN)
  // There, but with its first record half written: still not proven to be ours.
  writeFileSync(main, meta(MAIN).slice(0, 40))
  assert.equal((await session.snapshot()).containedFallback, true)
  assert.equal(session.sessionIdentified, false)
  assert.deepEqual(messages(), [])

  writeFileSync(main, meta(MAIN))
  // No further hook and no further snapshot: the running tail has to find it.
  await until('the late rollout to be bound', () => session.sessionIdentified)

  hook('UserPromptSubmit', TURN, reviewer, { prompt: 'say it' })
  appendFileSync(main, ordinaryTurn('arrived late'))
  hook('Stop', TURN, reviewer, { last_assistant_message: 'arrived late' })
  await until('the ordinary turn to end', () => ended(TURN))
  assert.deepEqual(messages(), ['arrived late'])
})

test('#590 a snapshot looks for the rollout itself, with no turn open to tail it', async (t) => {
  const s = sessions(t)
  const { session, hook } = await start(t)
  // Opens no turn, so nothing polls: the only search after this one is the snapshot's own.
  hook('SessionStart', undefined, writeReviewer(s))
  assert.equal((await session.snapshot()).containedFallback, true)
  writeFileSync(s.file(MAIN), meta(MAIN) + ordinaryTurn('found by snapshot'))
  assert.deepEqual(
    (await session.snapshot()).turns.map((x) => x.assistantText),
    ['found by snapshot'],
  )
})

test('#590 a cancellation is proven from a rollout that appears while it waits', async (t) => {
  const s = sessions(t)
  const { session, seen, hook, ended } = await start(t)
  hook('UserPromptSubmit', TURN, writeReviewer(s), { prompt: 'say it' })
  const cancelled = session.cancel()
  await until('the cancellation to be recorded', () => ended(TURN))
  // The ending stood the tail down. This joins whatever search it left running, so from here the
  // cancellation's own reconciling is the only thing still looking.
  assert.equal((await session.snapshot()).containedFallback, true)

  writeFileSync(
    s.file(MAIN),
    meta(MAIN) +
      event({ type: 'task_started', turn_id: TURN }) +
      event({ type: 'turn_aborted', turn_id: TURN, reason: 'interrupted' }),
  )
  await cancelled
  const last = seen.filter((e) => e.type === 'turn_end').at(-1)
  assert.equal(last?.verdict.outcome, 'cancelled')
  assert.equal(last?.verdict.confidence, 'proven')
})

test('#590 a directory that never answers does not hold a snapshot', async (t) => {
  const fsp = createRequire(import.meta.url)('node:fs/promises')
  const real = fsp.readdir
  let asked = 0
  fsp.readdir = () => {
    asked++
    return new Promise(() => {})
  }
  syncBuiltinESMExports()
  t.after(() => {
    fsp.readdir = real
    syncBuiltinESMExports()
  })
  const s = sessions(t)
  const { session, hook } = await start(t)
  hook('SessionStart', undefined, writeReviewer(s))
  let timer: NodeJS.Timeout | undefined
  const outcome = await Promise.race([
    session.snapshot().then((x) => x.containedFallback),
    new Promise<string>((r) => {
      timer = setTimeout(() => r('HELD'), 10_000)
    }),
  ]).finally(() => clearTimeout(timer))
  assert.equal(outcome, true)
  assert.equal(asked, 1, 'and the unanswered search is joined, not repeated')
})

test('#590 a hook naming the session’s own rollout binds it without a search', async (t) => {
  const s = sessions(t)
  const reviewer = writeReviewer(s)
  const { session, hook } = await start(t)
  hook('UserPromptSubmit', REVIEW_TURN, reviewer, { prompt: 'look it over' })
  assert.equal(session.sessionIdentified, false)
  // The file does not exist yet, so only the hook's own word can bind this.
  hook('SessionStart', undefined, s.file(MAIN))
  assert.equal(session.sessionIdentified, true)
})

test('#590 a rollout is found by the id it records, in whichever day it was filed', async (t) => {
  const s = sessions(t)
  const reviewer = writeReviewer(s)
  // Named for the main thread, recording another one and only MENTIONING the main id.
  writeFileSync(s.file(MAIN, '06-31-50'), meta(REVIEWER, MAIN))
  assert.equal(await findRollout(MAIN, reviewer), undefined)

  const yesterday = join(s.root, '2026', '12', '31')
  mkdirSync(yesterday, { recursive: true })
  const main = s.file(MAIN, '23-58-00', yesterday)
  writeFileSync(main, meta(MAIN))
  assert.equal(await findRollout(MAIN, reviewer), main)
})

test('#590 only a filename carrying a different id makes a rollout foreign', () => {
  assert.equal(isForeignRollout(`/x/rollout-2027-01-01T06-31-43-${REVIEWER}.jsonl`, MAIN), true)
  assert.equal(isForeignRollout(`/x/rollout-2027-01-01T06-31-43-${MAIN}.jsonl`, MAIN), false)
  assert.equal(isForeignRollout('/x/rollout.jsonl', MAIN), false)
  assert.equal(isForeignRollout(`/x/rollout-2027-01-01T06-31-43-${REVIEWER}.jsonl`, ''), false)
})
