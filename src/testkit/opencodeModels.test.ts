/**
 * The `opencode models` probe against a fake `opencode` on PATH (#486).
 *
 *   node --test src/testkit/opencodeModels.test.ts
 *
 * The fake is a real executable found through the real PATH lookup, so the spawn itself is under
 * test. The lock cannot be staged on demand with the installed binary; its stderr here is what
 * 1.18.27 printed.
 */

import { strict as assert } from 'node:assert'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { assertCompleteEnumeration, probeOpencodeModels, type OpencodeModelsProbe } from './opencodeModels.ts'
import { tempDir } from './tempDir.ts'

/**
 * Probe with PATH holding only `script` as `opencode`, or nothing at all when it is undefined.
 *
 * PATH is replaced for the whole process until the test's `after` hook runs. That is safe because
 * nothing else in this process runs meanwhile: `TestOptions.concurrency` defaults to false, so the
 * top-level tests of one file run one at a time, each one's `after` hooks included, and
 * `npm test`'s `--test-concurrency=4` is a count of FILES, each isolated in its own process. A
 * test here given `concurrency`, or the suite run with `--test-isolation=none`, would break that.
 */
function probeWith(t: TestContext, script: string | undefined): { probe: () => OpencodeModelsProbe; diagnostics: string[] } {
  const dir = tempDir(t, 'fake-opencode')
  if (script !== undefined) writeFileSync(join(dir, 'opencode'), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  const path = process.env['PATH']
  t.after(() => {
    if (path === undefined) delete process.env['PATH']
    else process.env['PATH'] = path
  })
  process.env['PATH'] = dir
  const diagnostics: string[] = []
  return { probe: () => probeOpencodeModels({ diagnostic: (m) => void diagnostics.push(m) }), diagnostics }
}

test('#486 a locked database is cannot-answer, and says so in a diagnostic', (t) => {
  const { probe, diagnostics } = probeWith(t, `printf 'Error: Unexpected error\\ndatabase is locked\\n' >&2; exit 1`)
  assert.deepEqual(probe(), { kind: 'locked' })
  assert.equal(diagnostics.length, 1)
  assert.match(diagnostics[0]!, /status 1, signal null[^]*database is locked/)
})

test('#486 any other nonzero exit fails, naming status, signal and stderr', (t) => {
  // The same first line as the lock: `Unexpected error` alone must not be excused. The lock's
  // own words are on stdout, because only stderr is evidence.
  const { probe, diagnostics } = probeWith(
    t,
    `echo 'database is locked'; printf 'Error: Unexpected error\\nno such table: model\\n' >&2; exit 3`,
  )
  assert.throws(probe, /status 3, signal null, stderr:\nError: Unexpected error\nno such table: model/)
  assert.deepEqual(diagnostics, [])
})

test('#486 a child killed by a signal fails, even having printed the lock error', (t) => {
  const { probe, diagnostics } = probeWith(t, `echo 'database is locked' >&2; kill -TERM $$`)
  assert.throws(probe, /status null, signal SIGTERM, stderr:\ndatabase is locked/)
  assert.deepEqual(diagnostics, [])
})

test('#486 a successful exit with malformed output fails the #237 shape assertion', (t) => {
  const { probe, diagnostics } = probeWith(t, `printf 'opencode/gpt-5.2\\n\\n  not a model line\\n'`)
  const answer = probe()
  // Verbatim: a probe that filtered would take the bad line away from the assertion below.
  assert.deepEqual(answer, { kind: 'answered', stdout: 'opencode/gpt-5.2\n\n  not a model line\n' })
  assert.throws(() => assertCompleteEnumeration(answer.stdout), {
    code: 'ERR_ASSERTION',
    message: /every line must be `provider\/model`/,
    actual: ['  not a model line'],
  })
  assert.deepEqual(diagnostics, [])
})

test('#486 a successful exit with a clean enumeration passes the #237 shape assertion', (t) => {
  // The stderr is here because exit 0 is an answer whatever was printed beside it.
  const { probe, diagnostics } = probeWith(
    t,
    `echo 'database is locked' >&2; printf 'opencode/gpt-5.2\\nopenrouter/meta/llama-4\\n'`,
  )
  const answer = probe()
  assert.ok(answer.kind === 'answered')
  assertCompleteEnumeration(answer.stdout)
  assert.deepEqual(diagnostics, [])
})

test('#486 a successful exit that names nothing fails the #237 shape assertion', (t) => {
  const { probe } = probeWith(t, 'exit 0')
  const answer = probe()
  assert.ok(answer.kind === 'answered')
  assert.throws(() => assertCompleteEnumeration(answer.stdout), /an empty enumeration would make every name absent/)
})

test('#486 no opencode on PATH is absent, not a failure and not a lock', (t) => {
  const { probe, diagnostics } = probeWith(t, undefined)
  assert.deepEqual(probe(), { kind: 'absent' })
  assert.deepEqual(diagnostics, [])
})
