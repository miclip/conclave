/**
 * Ask the installed `opencode` for its models, and tell "could not answer" from "answered badly".
 *
 * Three tests run the real binary, and `opencode` keeps its state in one SQLite database per
 * user. Two of them at once -- which is what `--test-concurrency` arranges -- occasionally has
 * one exit 1 with `database is locked` on stderr (1 in 160 at 8-way on 1.18.27, #486). That says
 * nothing about the installation's models, so it is not a failure of what these tests claim.
 *
 * It is the ONLY nonzero exit excused. Every other one fails here, carrying the status, signal
 * and stderr that #486 was filed without. Nothing is retried: a retry would hide a lock that
 * became frequent, where a diagnostic on each occurrence does not.
 */

import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import type { TestContext } from 'node:test'

const LOCKED = /database is locked/

export type OpencodeModelsProbe =
  /** Exit 0. The output is unjudged: what shape it must have is the caller's claim. */
  | { kind: 'answered'; stdout: string }
  /** No `opencode` on PATH, which is what CI has. */
  | { kind: 'absent' }
  /** Another `opencode` held the database. Already reported through `t.diagnostic`. */
  | { kind: 'locked' }

export function probeOpencodeModels(t: Pick<TestContext, 'diagnostic'>): OpencodeModelsProbe {
  const probe = spawnSync('opencode', ['models'], { encoding: 'utf8', timeout: 60_000 })
  if ((probe.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return { kind: 'absent' }
  if (probe.status === 0 && !probe.error) return { kind: 'answered', stdout: probe.stdout }

  const detail =
    `status ${probe.status}, signal ${probe.signal}` +
    `${probe.error ? `, error ${probe.error.message}` : ''}, stderr:\n${probe.stderr}`
  // `status !== null`: a child that was killed or timed out did not exit with the lock error,
  // whatever it had printed by then.
  if (probe.status !== null && LOCKED.test(probe.stderr)) {
    t.diagnostic(`\`opencode models\` could not answer, so this test checked nothing it needed it for: ${detail}`)
    return { kind: 'locked' }
  }
  assert.fail(`\`opencode models\` failed: ${detail}`)
}

/**
 * The #237 claim about an answer: at least one line, and every line a `provider/model`.
 *
 * Here rather than inside the #237 test so the fake-binary tests can show THIS assertion
 * rejecting malformed output, which the installed binary cannot be asked to print.
 */
export function assertCompleteEnumeration(stdout: string): void {
  const lines = stdout.split('\n').filter((l) => l.trim().length > 0)
  assert.ok(lines.length > 0, 'an empty enumeration would make every name absent')
  const malformed = lines.filter((l) => !/^[^/\s]+\/\S+$/.test(l.trim()))
  assert.deepEqual(
    malformed,
    [],
    'every line must be `provider/model`, or absence is not a fact about the installation (#237)',
  )
}
