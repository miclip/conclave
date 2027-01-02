/** The watch over a refused turn reads for a while, thins out, and stops (#599). */

import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import test, { type TestContext } from 'node:test'
import { LATE_EVIDENCE_MAX_GAP_MS, LATE_EVIDENCE_MS, watchForEnding } from './lateEvidence.ts'

/** Run a watch on a clock the test moves. `endsAt` is when the turn is over. */
async function watch(t: TestContext, endsAt: number, windowMs = LATE_EVIDENCE_MS) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  const looks: number[] = []
  let done = false
  const watching = watchForEnding({
    look: async () => void looks.push(Date.now()),
    over: () => Date.now() >= endsAt,
    firstMs: 250,
    windowMs,
  }).then(() => { done = true })
  for (let at = 0; !done && at <= windowMs * 2; at += 50) {
    for (let i = 0; i < 5; i++) await Promise.resolve()
    t.mock.timers.tick(50)
  }
  await watching
  return { looks, endedAt: Date.now() }
}

test('#599 the watch outlasts the relay, and is over before it has read much', async (t) => {
  const { looks, endedAt } = await watch(t, Infinity)
  const gaps = looks.map((at, i) => at - (looks[i - 1] ?? 0))
  assert.deepEqual(gaps.slice(0, 6), [250, 500, 1_000, 2_000, 4_000, LATE_EVIDENCE_MAX_GAP_MS])
  // Five minutes is how long the relay waits for a seat that is mid-turn.
  assert.ok(looks.at(-1)! > 300_000, 'a record the relay is still waiting for is read')
  assert.ok(looks.length < 130, `${looks.length} reads for a record that never came`)
  assert.ok(endedAt <= LATE_EVIDENCE_MS + 100, 'and then it stops')
})

test('#599 nothing is read once the turn is over', async (t) => {
  assert.deepEqual((await watch(t, 0)).looks, [])
})

test('#599 a turn that ends between two looks is not looked at again', async (t) => {
  assert.deepEqual((await watch(t, 600)).looks, [250])
})

test('#599 a watch does not keep the process up', () => {
  const module = new URL('./lateEvidence.ts', import.meta.url).href
  const script = `import { watchForEnding } from ${JSON.stringify(module)}
    void watchForEnding({ look: async () => {}, over: () => false, firstMs: 30_000, windowMs: 60_000 })`
  const ran = spawnSync(process.execPath, ['--input-type=module', '-e', script], { timeout: 10_000 })
  assert.equal(ran.status, 0, 'it was still waiting when it was killed')
})
