/**
 * What a check leaves behind when it ends: nothing in its process group (#463).
 *
 * Every process here is real and is looked for in the process table after the runner returns.
 * The sleeps are far longer than the tests, so a survivor is still there to be found.
 *
 *   node --test src/process/groupRunner.test.ts
 */

import { strict as assert } from 'node:assert'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { runIntegrationChecks } from '../relay/integrate.ts'
import { runCheck } from '../rotation/record.ts'
import { endGroupAndRethrow, requirePid, waitForChild, watchChild } from '../testkit/childWait.ts'
import { tempDir } from '../testkit/tempDir.ts'
import { waitFor } from '../testkit/waitFor.ts'
import { endZombieParentAfter, zombie, ZOMBIE_READY } from '../testkit/zombieGroup.ts'
import { GROUP_RUNNER_HELPER, runInGroup, type GroupReport } from './groupRunner.ts'

interface Row {
  pid: number
  pgid: number
}

/** Every process that is not a zombie: one that has exited but was not reaped cannot write. */
function table(): Row[] {
  const r = spawnSync('ps', ['-A', '-o', 'pid=,pgid=,stat='], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .filter((f) => f.length === 3 && !f[2]!.startsWith('Z'))
    .map(([pid, pgid]) => ({ pid: Number(pid), pgid: Number(pgid) }))
}

/** Prefixed to a command: the shell's pid, which is its group's id if it was given a group. */
const LEADER = 'echo $$ > leader; '

function recorded(dir: string, name: string): number {
  return requirePid(Number(readFileSync(join(dir, name), 'utf8').trim()))
}

/**
 * Kills what it finds before failing, so a red run does not leave the thing it reports. Called
 * straight after the run for the same reason: an earlier assertion that failed would skip it.
 */
function assertGone(dir: string, others: string[] = []): void {
  const leader = recorded(dir, 'leader')
  const pids = [leader, ...others.map((n) => recorded(dir, n))]
  const left = table().filter((p) => p.pgid === leader || pids.includes(p.pid))
  for (const p of left) process.kill(p.pid, 'SIGKILL')
  assert.deepEqual(left, [], 'processes the check started outlived it')
}

const run = (cwd: string, command: string, timeoutMs = 30_000, maxBuffer = 1024 * 1024) =>
  runInGroup({ command, cwd, timeoutMs, maxBuffer })

const code = (r: { error?: Error }) => (r.error as NodeJS.ErrnoException | undefined)?.code

const RUNNERS = {
  runCheck: (dir: string, command: string, ms: number) => runCheck(dir, command, ms).ending,
  runIntegrationChecks: (dir: string, command: string, ms: number) => runIntegrationChecks(dir, [command], ms)[0]!.ending,
}

for (const [name, check] of Object.entries(RUNNERS)) {
  test(`${name}: the command from #463 leaves no sleep behind at its limit`, (t) => {
    const dir = tempDir(t, 'conclave-group')
    const ending = check(dir, `${LEADER}echo begun; sleep 60`, 500)
    assertGone(dir)
    assert.deepEqual(ending, { kind: 'timed_out', limitMs: 500 })
  })
}

test('the check leads a group of its own, and its children are in it', (t) => {
  const dir = tempDir(t, 'conclave-group')
  const r = run(dir, 'sleep 2 >/dev/null 2>&1 & echo $$ $(ps -o pgid= -p $$) $(ps -o pgid= -p $!)')
  const [shell, shellGroup, childGroup] = r.stdout.trim().split(/\s+/)
  assert.equal(shellGroup, shell)
  assert.equal(childGroup, shell)
})

test('a group that ignores SIGTERM is killed', (t) => {
  const dir = tempDir(t, 'conclave-group')
  // An ignored signal stays ignored across exec, so the sleep ignores it as well as the shell.
  const r = run(dir, `trap '' TERM; ${LEADER}sleep 60 & echo $! > child; wait; sleep 60`, 500)
  assertGone(dir, ['child'])
  assert.equal(code(r), 'ETIMEDOUT')
  assert.equal(r.signal, 'SIGKILL')
})

test('SIGTERM comes first, and a check that handles it gets to clean up', (t) => {
  const dir = tempDir(t, 'conclave-group')
  const r = run(dir, `trap 'sleep 0.3; echo tidied > tidy; exit 0' TERM; ${LEADER}while :; do sleep 0.05; done`, 700)
  assertGone(dir)
  assert.equal(code(r), 'ETIMEDOUT')
  assert.equal(r.status, 0)
  assert.equal(readFileSync(join(dir, 'tidy'), 'utf8'), 'tidied\n')
})

test('a background grandchild goes with its parents at the limit', (t) => {
  const dir = tempDir(t, 'conclave-group')
  // The middle shell exits, so the sleep is nobody's child by the time the limit arrives.
  const r = run(dir, `${LEADER}sh -c 'sleep 60 >/dev/null 2>&1 & echo $! > grandchild'; sleep 60`, 700)
  assertGone(dir, ['grandchild'])
  assert.equal(code(r), 'ETIMEDOUT')
})

test('overflow ends the whole group, not only what was printing', (t) => {
  const dir = tempDir(t, 'conclave-group')
  const r = run(dir, `${LEADER}sleep 60 & echo $! > child; yes`, 30_000, 10_000)
  assertGone(dir, ['child'])
  assert.equal(code(r), 'ENOBUFS')
  assert.ok(r.stdout.length > 10_000, 'the chunk that crossed the limit is kept')
})

test('what a check leaves in the background is ended when it exits normally, and its status stands', (t) => {
  const dir = tempDir(t, 'conclave-group')
  const started = performance.now()
  const r = run(dir, `${LEADER}sleep 60 >/dev/null 2>&1 & echo $! > child; echo done; exit 3`)
  assertGone(dir, ['child'])
  assert.ok(performance.now() - started < 20_000, 'waited for a process that held none of its output')
  assert.deepEqual(r, { status: 3, signal: null, stdout: 'done\n', stderr: '' })
})

test('a background job still holding the output is waited for, up to the limit', (t) => {
  const dir = tempDir(t, 'conclave-group')
  assert.deepEqual(run(dir, '(sleep 0.4; echo late) & echo early'), {
    status: 0,
    signal: null,
    stdout: 'early\nlate\n',
    stderr: '',
  })
  const held = run(dir, `${LEADER}sleep 60 & echo $! > child; exit 0`, 500)
  assertGone(dir, ['child'])
  assert.equal(held.status, 0)
  assert.equal(code(held), 'ETIMEDOUT')
})

test('both streams come back whole and separate, and count together against the limit', (t) => {
  const dir = tempDir(t, 'conclave-group')
  assert.deepEqual(run(dir, 'echo é >&2; echo ü; echo two >&2; cat'), {
    status: 0,
    signal: null,
    stdout: 'ü\n',
    stderr: 'é\ntwo\n',
  })
  const print = (n: number) => `head -c ${n} /dev/zero`
  assert.equal(code(run(dir, `${print(500)}; ${print(500)} >&2`, 30_000, 1_000)), undefined)
  assert.equal(code(run(dir, `${print(600)}; ${print(600)} >&2`, 30_000, 1_000)), 'ENOBUFS')
})

test('a limit longer than a timer can hold, or none, does not stop the check at once', (t) => {
  const dir = tempDir(t, 'conclave-group')
  for (const ms of [2 ** 31, 0]) {
    assert.deepEqual(run(dir, 'sleep 0.3; echo ok', ms), { status: 0, signal: null, stdout: 'ok\n', stderr: '' })
  }
})

/** What it exits with for a parent, pid 20, started in group 10, and its child, pid 21. */
function readiness(rows: string): number | null {
  const r = spawnSync('awk', ['-v', 'group=10', '-v', 'parent=20', ZOMBIE_READY], { input: rows, encoding: 'utf8' })
  assert.equal(r.stderr, '')
  return r.status
}

test('the zombie fixture is not ready while the child is alive', () => {
  assert.equal(readiness('20 10 20 Ss\n21 20 10 S\n'), 1)
})

test('the zombie fixture is not ready while the parent is still in the group', () => {
  assert.equal(readiness('20 10 10 S\n21 20 10 Z\n'), 1)
})

test('the zombie fixture is not ready for a zombie the parent did not start', () => {
  assert.equal(readiness('20 10 20 Ss\n21 9 10 Z\n'), 1)
})

test('the zombie fixture is not ready for a zombie outside the group', () => {
  assert.equal(readiness('20 10 20 Ss\n21 20 20 Z\n'), 1)
})

test('the zombie fixture is not ready when only some other process is outside the group', () => {
  assert.equal(readiness('20 10 10 S\n21 20 10 Z\n30 1 30 Ss\n'), 1)
})

test('the zombie fixture is ready when the parent has left and the child is a zombie', () => {
  assert.equal(readiness('20 10 20 Ss\n21 20 10 Z\n'), 0)
})

function runZombie(t: TestContext, dir: string, forkAfterS = 0) {
  const r = run(dir, `${LEADER}${zombie(forkAfterS)}\necho ok`)
  endZombieParentAfter(t, dir)
  assert.equal(r.stderr, '')
  return r
}

test('the zombie fixture ends the parent it started when its test is over', async (t) => {
  let parent = 0
  await t.test('its test', (inner) => {
    const dir = tempDir(inner, 'conclave-group')
    runZombie(inner, dir)
    parent = recorded(dir, 'parent')
    assert.ok(table().some((p) => p.pid === parent), 'there must be a parent to end')
  })
  // Well inside the 12 s after which it would end by itself.
  await waitFor(() => !table().some((p) => p.pid === parent), { within: 4_000, describe: 'the parent to be gone' })
})

for (const [name, forkAfterS] of [
  ['a group holding only a zombie is gone', 0],
  ['a group holding only a zombie is gone, however late the zombie', 1],
] as const) {
  test(name, (t) => {
    const dir = tempDir(t, 'conclave-group')
    const r = runZombie(t, dir, forkAfterS)
    // The zombie outlasts the run, or this would only be showing that an empty group is gone.
    const members = spawnSync('ps', ['-A', '-o', 'pgid=,stat='], { encoding: 'utf8' })
      .stdout.split('\n')
      .map((l) => l.trim().split(/\s+/))
      .filter(([pgid]) => Number(pgid) === recorded(dir, 'leader'))
    assert.equal(members.length, 1)
    assert.match(members[0]![1]!, /^Z/)
    assert.deepEqual(r, { status: 0, signal: null, stdout: 'ok\n', stderr: '' })
  })
}

test('a group that cannot be confirmed gone is waited for, then reported with the reason', (t) => {
  const dir = tempDir(t, 'conclave-group')
  // With no readable process table the zombie cannot be told from a process that is still running.
  writeFileSync(join(dir, 'ps'), '#!/bin/sh\necho no table >&2\nexit 1\n')
  chmodSync(join(dir, 'ps'), 0o755)
  const path = process.env.PATH
  process.env.PATH = `${dir}:${path}`
  t.after(() => (process.env.PATH = path))
  const r = runZombie(t, dir)
  assert.equal(r.status, 0)
  assert.equal(r.stdout, 'ok\n')
  assert.deepEqual(r.uncontained, {
    pgid: recorded(dir, 'leader'),
    survivors: [],
    verifyError: 'ps ended 1: no table',
  })
})

test('an interrupt sent to the helper reaches the check, which is no longer in the terminal’s group', async (t) => {
  const dir = tempDir(t, 'conclave-group')
  const helper = spawn(process.execPath, [GROUP_RUNNER_HELPER], { stdio: ['pipe', 'pipe', 'inherit'] })
  t.after(() => helper.kill('SIGKILL'))
  const watched = watchChild(helper)
  const closed = new Promise((resolve) => helper.once('close', resolve))
  helper.stdin.end(JSON.stringify({ command: `${LEADER}echo up; sleep 60`, cwd: dir, timeoutMs: 20_000, maxBuffer: 1000 }))
  await waitForChild(watched, () => {
    try {
      const leader = recorded(dir, 'leader')
      return table().filter((p) => p.pgid === leader).length === 2
    } catch {
      return false
    }
  }, { within: 10_000, describe: 'the check and its sleep to be running' })
    // In a group of its own, so ending the helper would not end it.
    .catch((err) => endGroupAndRethrow(err, () => recorded(dir, 'leader')))
  helper.kill('SIGINT')
  await closed
  assertGone(dir)
  const [launching, started, header] = watched.output().split('\n')
  assert.deepEqual([launching, started], ['launching', `started ${recorded(dir, 'leader')}`])
  const report = JSON.parse(header!) as GroupReport
  assert.deepEqual(report, { status: null, signal: 'SIGINT', stdoutBytes: 3 })
})
