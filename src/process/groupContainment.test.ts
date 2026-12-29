/**
 * A check that leaves something alive does not pass, whatever it exited with (#463).
 *
 * The survivor is real. What is stubbed is the kill: a module preloaded into the runner's helper
 * drops every signal sent to a group, so the runner goes through its whole escalation and finds
 * the process still there, as it would for one it had no permission to signal.
 *
 *   node --test src/process/groupContainment.test.ts
 */

import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { checkPassed, describeCheck, failedRequired, reachedVerdict, runIntegrationChecks } from '../relay/integrate.ts'
import { capture, compare } from '../rotation/record.ts'
import { tempDir } from '../testkit/tempDir.ts'

const PASSES_AND_LEAVES_A_SLEEP = 'echo $$ > leader; sleep 60 >/dev/null 2>&1 & echo $! > child; echo ok; exit 0'

const pidIn = (dir: string, name: string) => Number(readFileSync(join(dir, name), 'utf8'))

/**
 * Run `body` in a directory of its own with group signals dropped, then end what it left alive.
 *
 * Not `t.after`: `tempDir` registers its removal first, so a later hook finds no pid to read.
 */
function unkillable(t: TestContext, body: (dir: string) => void): void {
  const dir = tempDir(t, 'conclave-containment')
  const stub = join(dir, 'stub.mjs')
  writeFileSync(
    stub,
    'const kill = process.kill\n' +
      'process.kill = (pid, signal) => (pid < 0 && signal !== 0 ? true : kill.call(process, pid, signal))\n',
  )
  const before = process.env.NODE_OPTIONS
  process.env.NODE_OPTIONS = `--import ${pathToFileURL(stub).href}`
  try {
    body(dir)
  } finally {
    if (before === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = before
    // Absent only if the check never got that far, and then `body` has already failed.
    if (existsSync(join(dir, 'child'))) endSurvivor(pidIn(dir, 'child'))
  }
}

function endSurvivor(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL')
  } catch (e) {
    // Already gone, which `assertStillRunning` has reported.
    if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e
  }
}

function assertStillRunning(pid: number): void {
  const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim()
  assert.match(state, /^[^Z]/, 'the survivor must really be alive, or nothing here was uncontained')
}

test('an integration check that exits 0 over a live survivor is red, and names it', (t) => {
  unkillable(t, (dir) => {
    const [result] = runIntegrationChecks(dir, [PASSES_AND_LEAVES_A_SLEEP])
    const [pgid, child] = [pidIn(dir, 'leader'), pidIn(dir, 'child')]
    assertStillRunning(child)
    assert.deepEqual(result!.ending, {
      kind: 'not_contained',
      ended: { kind: 'exited', code: 0 },
      pgid,
      survivors: [child],
    })
    assert.equal(result!.output, 'ok')
    assert.equal(checkPassed(result!), false)
    assert.equal(failedRequired([result!]).length, 1)
    assert.deepEqual(failedRequired([{ ...result!, relevance: 'informational' }]), [])
    assert.equal(reachedVerdict(result!), false, 'it is not evidence that the merged work is defective')
    assert.ok(
      describeCheck(result!).endsWith(
        ` ms, but left process group ${pgid} running after SIGKILL (surviving pids: ${child})`,
      ),
      describeCheck(result!),
    )
  })
})

test('a rotation check that exits 0 over a live survivor does not reproduce the pass it recorded', (t) => {
  unkillable(t, (dir) => {
    const observed = capture({ root: dir, files: [], checks: [PASSES_AND_LEAVES_A_SLEEP] })
    const [pgid, child] = [pidIn(dir, 'leader'), pidIn(dir, 'child')]
    assertStillRunning(child)
    const now = observed.checks[0]!
    assert.equal(now.exitCode, 0)
    assert.deepEqual(now.ending, { kind: 'not_contained', ended: { kind: 'exited', code: 0 }, pgid, survivors: [child] })
    const recorded = { ...observed, checks: [{ ...now, ending: { kind: 'exited' as const, code: 0 } }] }
    assert.deepEqual(
      compare(recorded, observed).map((d) => [d.severity, d.kind]),
      [['blocking', 'check_exit_changed']],
    )
  })
})
