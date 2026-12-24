/**
 * `checkpoint.test.ts`, run whole in a child, must not write its run records into a directory
 * its own cleanup has already removed (#517).
 *
 *   node --test src/repl/checkpoint.teardown.test.ts
 *
 * Why a child and not an assertion inside that file: the failure is not a failing test. A run
 * whose scratch directory went first reports `conclave: could not write session status ...
 * (ENOENT ...)` on stderr and carries on, and every test in the file stays green -- so the fix
 * there (`startSession` registering its run-ending hook BEFORE `repo(t)`, because node:test runs
 * `after` hooks in registration order) had nothing that would go red if it were undone. Moving
 * that registration back below `repo(t)` printed 19 of these lines across 11 tests, all passing.
 * Only the whole file's output shows it, so the whole file's output is what this reads.
 *
 * NARROW ON PURPOSE. One file, named here, and not a sweep of the suite: `session.test.ts` still
 * prints one such line from a product fault (#526, a seat report routed after `runSession`
 * resolved), which no teardown order can remove, and a sweep would be red for that instead.
 * Not recursive: the child is `checkpoint.test.ts`, which spawns nothing.
 */

import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const TARGET = join(HERE, 'checkpoint.test.ts')

/** What the session recorder and the run-log writer print when a write fails: `conclave: could not ...`. */
const RECORDER_ENOENT = /^conclave: could not [^\n]*\bENOENT\b.*$/gm

function runFile(file: string): Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }> {
  // `node --test` marks its children with NODE_TEST_CONTEXT, and a grandchild that inherits it
  // reports upward instead of to its own stdout and exits 0 (see src/testkit/tempDir.test.ts).
  // Stripped, so the exit status and the output mean what they say.
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--test', file], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    // One buffer, in arrival order: the line is on stderr and the test it falls under is on
    // stdout, and a reader of a failure wants them together.
    let output = ''
    child.stdout.on('data', (c) => (output += String(c)))
    child.stderr.on('data', (c) => (output += String(c)))
    child.on('error', reject)
    child.on('close', (code, signal) => resolve({ code, signal, output }))
  })
}

// The child file takes about a minute alone, and it shares the machine with the rest of the suite
// under `npm test`, so the suite-wide 120s default is not a ceiling it can be held to.
test('checkpoint.test.ts passes and writes nothing into a removed directory', { timeout: 600_000 }, async () => {
  const { code, signal, output } = await runFile(TARGET)
  assert.equal(signal, null, `the child was killed by ${signal}:\n${output.slice(-4000)}`)
  assert.equal(code, 0, `checkpoint.test.ts must pass on its own:\n${output.slice(-4000)}`)
  // A positive sighting, so a child that ran nothing (a wrong path, a filter) cannot pass this.
  assert.match(output, /^ℹ pass [1-9]\d*$/m, `the child must have run its tests:\n${output.slice(-4000)}`)
  const failures = output.match(RECORDER_ENOENT) ?? []
  assert.deepEqual(
    failures,
    [],
    `a run in checkpoint.test.ts wrote into a directory its cleanup had already removed -- a run-ending ` +
      `hook registered after \`repo(t)\` runs after the directory's removal (#517):\n${failures.join('\n')}`,
  )
})
