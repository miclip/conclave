/**
 * What `untilText` guarantees, and the way each guarantee differs from the fixed deadline it
 * replaced (#544):
 *
 *   - text that keeps growing is waited on past the quiet window, and its match is seen
 *   - text that stops changing fails on the QUIET limit, long before the overall cap, and says so
 *   - text that keeps changing without matching fails on the OVERALL cap, and says so
 *   - the error carries a bounded tail rather than the whole console
 */

import { strict as assert } from 'node:assert'
import test from 'node:test'
import { TAIL_CHARS, TextNeverMatched, untilText } from './untilText.ts'

test('growing text outlives the quiet window and is eventually matched', async () => {
  let text = 'booting'
  const grow = setInterval(() => (text += '.'), 20)
  // The match arrives at ~400ms, four quiet windows in. A fixed 100ms deadline would have
  // thrown long before; a restartable one has not, because the text kept changing.
  const done = setTimeout(() => (text += ' paused operator_checkpoint'), 400)
  try {
    const started = Date.now()
    await untilText('the pause', () => text, /paused operator_checkpoint/, { quietMs: 100, overallMs: 5_000, pollMs: 5 })
    const took = Date.now() - started
    assert.ok(took >= 350, `matched at ${took}ms, so it waited past the 100ms quiet window`)
  } finally {
    clearInterval(grow)
    clearTimeout(done)
  }
})

test('silent text fails on the quiet limit and names it', async () => {
  const started = Date.now()
  await assert.rejects(
    () => untilText('the pause', () => 'stuck here', /paused/, { quietMs: 80, overallMs: 5_000, pollMs: 5 }),
    (err: unknown) => {
      assert.ok(err instanceof TextNeverMatched)
      assert.equal(err.limit, 'silence')
      assert.ok(err.sinceChangeMs >= 80, `reported ${err.sinceChangeMs}ms since the last change`)
      assert.match(err.message, /timed out waiting for the pause \(silence: the text had not changed for \d+ms, past the 80ms quiet limit\)/)
      assert.match(err.message, /stuck here$/)
      return true
    },
  )
  // Ended by the quiet limit, not by the 5s cap.
  assert.ok(Date.now() - started < 2_000)
})

test('text that keeps changing without matching fails on the overall cap and names it', async () => {
  let text = ''
  const grow = setInterval(() => (text += 'x'), 10)
  // Without the cap this wait never ends, and a hang is a worse failure to read than a red line.
  // Racing a timer makes it red instead; the `finally` then stops the growth, so the wait goes
  // quiet and exits rather than holding the process open.
  let backstop: NodeJS.Timeout | undefined
  const hang = new Promise<never>((_, reject) => {
    backstop = setTimeout(() => reject(new Error('no overall cap: still waiting after 3s')), 3_000)
  })
  try {
    await assert.rejects(
      () => Promise.race([untilText('the pause', () => text, /paused/, { quietMs: 1_000, overallMs: 150, pollMs: 5 }), hang]),
      (err: unknown) => {
        assert.ok(err instanceof TextNeverMatched)
        assert.equal(err.limit, 'overall')
        // Changing every 10ms, so the last change was moments ago -- not the whole wait.
        assert.ok(err.waitedMs >= 150 && err.sinceChangeMs < 100, `waited ${err.waitedMs}ms, last change ${err.sinceChangeMs}ms ago`)
        assert.match(err.message, /\(overall: \d+ms elapsed, past the 150ms overall cap; the text last changed \d+ms ago\)/)
        return true
      },
    )
  } finally {
    clearInterval(grow)
    clearTimeout(backstop)
  }
})

test('the error carries a bounded tail of the text, not all of it', async () => {
  const long = 'HEAD' + 'a'.repeat(TAIL_CHARS * 3) + 'END'
  await assert.rejects(
    () => untilText('the pause', () => long, /paused/, { quietMs: 30, pollMs: 5 }),
    (err: unknown) => {
      assert.ok(err instanceof TextNeverMatched)
      assert.equal(err.tail.length, TAIL_CHARS)
      assert.ok(err.tail.endsWith('END'))
      assert.ok(!err.message.includes('HEAD'))
      assert.match(err.message, new RegExp(`last ${TAIL_CHARS} of ${long.length} chars`))
      return true
    },
  )
})

test('a match already present costs no poll interval', async () => {
  const started = Date.now()
  await untilText('the pause', () => 'paused', /paused/, { pollMs: 500 })
  assert.ok(Date.now() - started < 400)
})
