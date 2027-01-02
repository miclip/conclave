/**
 * The isolation of the live Claude fixtures, held without launching Claude (#617).
 *
 * Every path here is temporary, and nothing is spawned. `process.env` is used as well as a plain
 * object because the two differ where it matters: it turns an assigned `undefined` into text.
 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { redirectClaudeHome, withClaudeHome } from './claudeHome.ts'
import { tempDir } from './tempDir.ts'

type Env = Record<string, string | undefined>
const NAMES = ['HOME', 'CLAUDE_CONFIG_DIR'] as const
/** Present and its value, so that absent and the text "undefined" are told apart. */
const seen = (env: Env) => NAMES.map((n) => (n in env ? env[n] : null))

/** Run against a plain object and `process.env`, which is put back by hand and not by the code under test. */
async function inBoth(start: Env, check: (env: Env) => Promise<void>): Promise<void> {
  await check({ ...start })
  const real = NAMES.map((n) => [n, process.env[n]] as const)
  const put = (pairs: readonly (readonly [string, string | undefined])[]) => {
    for (const [n, v] of pairs) {
      if (v === undefined) delete process.env[n]
      else process.env[n] = v
    }
  }
  put(NAMES.map((n) => [n, start[n]] as const))
  try {
    await check(process.env)
  } finally {
    put(real)
  }
}

test('#617 the body sees the sandbox HOME and no CLAUDE_CONFIG_DIR, and both come back', async (t) => {
  const [home, operator, chosen] = ['home', 'operator', 'chosen'].map((n) => tempDir(t, `claude-home-${n}`))
  await inBoth({ HOME: operator, CLAUDE_CONFIG_DIR: chosen }, async (env) => {
    const got = await withClaudeHome(env, home!, async () => {
      assert.deepEqual(seen(env), [home, null])
      await new Promise((r) => setImmediate(r))
      assert.deepEqual(seen(env), [home, null], 'and not only until the first wait')
      return 'answer'
    })
    assert.equal(got, 'answer')
    assert.deepEqual(seen(env), [operator, chosen])
  })
})

test('#617 both come back when the body fails, and the failure is the one reported', async (t) => {
  const [home, operator, chosen] = ['home', 'operator', 'chosen'].map((n) => tempDir(t, `claude-home-${n}`))
  await inBoth({ HOME: operator, CLAUDE_CONFIG_DIR: chosen }, async (env) => {
    await assert.rejects(
      withClaudeHome(env, home!, async () => {
        throw new Error('the body failed')
      }),
      /the body failed/,
    )
    assert.deepEqual(seen(env), [operator, chosen])
  })
})

test('#617 a variable that was not set is not set afterwards', async (t) => {
  const [home, operator] = ['home', 'operator'].map((n) => tempDir(t, `claude-home-${n}`))
  await inBoth({ HOME: operator }, async (env) => {
    await withClaudeHome(env, home!, async () => {})
    assert.deepEqual(seen(env), [operator, null])
  })
  await inBoth({}, async (env) => {
    redirectClaudeHome(env, home!)()
    assert.deepEqual(seen(env), [null, null])
  })
})

test('#617 the live fixtures redirect HOME through here and nowhere else', () => {
  // They need a login to run, so what they do is read rather than observed.
  const live = readFileSync(join(import.meta.dirname, '..', 'adapters', 'claude.live.test.ts'), 'utf8')
  assert.equal(live.split('withClaudeHome(process.env, home,').length - 1, 1, 'the one that redirects this process')
  assert.equal(live.split('redirectClaudeHome(env, home)').length - 1, 1, 'the one that redirects a child alone')
  assert.doesNotMatch(live, /\bHOME['"]?\]? *(=|:) /, 'HOME set by hand leaves CLAUDE_CONFIG_DIR in place')
})
