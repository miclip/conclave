/**
 * A runner that stops answering does not hold the run, and what it started is ended or owned up
 * to (#587).
 *
 * The stalls are real: a module preloaded into the helper blocks its only thread at a chosen
 * point, which is what the one seen in the wild looked like from outside.
 *
 *   node --test src/process/groupStall.test.ts
 */

import { strict as assert } from 'node:assert'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads'
import { checkPassed, describeCheck, reachedVerdict, runIntegrationChecks } from '../relay/integrate.ts'
import { endGroupAndRethrow, killGroup, requirePid, waitForChild, watchChild } from '../testkit/childWait.ts'
import { tempDir } from '../testkit/tempDir.ts'
import { endZombieParentAfter, zombie } from '../testkit/zombieGroup.ts'
import { endingOf } from './checkEnding.ts'
import { backstopMs, MAX_TIMER_MS } from './groupCleanup.ts'
import { GROUP_RUNNER_WORKER, HELPER_PID, PHASE, runInGroup, type GroupRequest } from './groupRunner.ts'

/** Far longer than a helper takes to start, so a loaded machine still gets to the stall itself. */
const STARTUP_MS = 6_000

/** The limit on the check whose helper stalls after the start. */
const LIMIT_MS = 200

/**
 * How much longer than the bound under test a stall lasts. It has to end by itself: the test is
 * blocked while it waits, so without the bound nothing else could fail it, and it would hang.
 */
const STALL_MARGIN_MS = 5_000
const PAST_STARTUP_MS = STARTUP_MS + STALL_MARGIN_MS

/** What is preloaded into the helper, by what it does to it. */
const STUBS = {
  'stalls before it reads its request': `stall(${PAST_STARTUP_MS})`,
  'stalls between launching the check and naming it':
    `const { spawn } = cp; cp.spawn = (...a) => { spawn(...a); stall(${PAST_STARTUP_MS}) }; syncBuiltinESMExports()`,
  'stalls once the check has started': `afterNaming(() => stall(${backstopMs(LIMIT_MS) + STALL_MARGIN_MS}))`,
  // Half a second late, so a check that does not wait for `named` gets there first.
  'writes `named` once it has named the check':
    "afterNaming(() => fs.writeFileSync(`${dir}/named`, ''), 500)",
  'has a longest timer of 300 ms':
    `const { setTimeout } = globalThis; globalThis.setTimeout = (f, ms) => setTimeout(f, ms === ${MAX_TIMER_MS} ? 300 : ms)`,
}

/**
 * Shell, for a check that kills its helper: waits for the helper to have named it, because one
 * killed before that is a different case. Bounded by 200 tries, each sleeping 0.05s.
 */
const KILL_HELPER_ONCE_NAMED = `tries=0
until [ -e named ]; do
  tries=$((tries + 1))
  if [ $tries -ge 200 ]; then echo 'the helper never named the check' >&2; exit 1; fi
  sleep 0.05
done
kill -9 $PPID; sleep 60`

const pidIn = (dir: string, name: string) => requirePid(Number(readFileSync(join(dir, name), 'utf8')))

/** Set one variable for the length of `body`. The helper inherits it. */
function withEnv<T>(name: string, value: string, body: () => T): T {
  const before = process.env[name]
  process.env[name] = value
  try {
    return body()
  } finally {
    if (before === undefined) delete process.env[name]
    else process.env[name] = before
  }
}

/** Run `body` with one of `STUBS` in every helper, each having written its own pid to `helper`. */
function stubbed<T>(dir: string, what: keyof typeof STUBS, body: () => T): T {
  const stub = join(dir, 'stub.mjs')
  writeFileSync(
    stub,
    `import cp from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { isMainThread } from 'node:worker_threads'
const dir = ${JSON.stringify(dir)}
const stall = (ms) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  process.exit(70)
}
const afterNaming = (then, lateMs = 0) => {
  const { writeSync } = fs
  fs.writeSync = (fd, s) => {
    const naming = s.startsWith('started')
    if (naming) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, lateMs)
    writeSync(fd, s)
    if (naming) then()
  }
  syncBuiltinESMExports()
}
if (isMainThread && process.argv[1]?.endsWith('groupRunnerHelper.ts')) {
  fs.writeFileSync(\`\${dir}/helper\`, String(process.pid))
  ${STUBS[what]}
}
`,
  )
  return withEnv('NODE_OPTIONS', `--import ${pathToFileURL(stub).href}`, body)
}

/** Running, as opposed to gone or a zombie. */
function running(pid: number): boolean {
  const state = spawnSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim()
  return state !== '' && !state.startsWith('Z')
}

/** How many processes are in a group. */
function groupSize(pgid: number): number {
  const { stdout } = spawnSync('/bin/ps', ['-A', '-o', 'pgid='], { encoding: 'utf8' })
  return stdout.split('\n').filter((line) => line.trim() === String(pgid)).length
}

/** Kills what it finds before failing, so a red run does not leave the thing it reports. */
function assertEnded(pid: number, what: string): void {
  const alive = running(pid)
  if (alive) process.kill(pid, 'SIGKILL')
  assert.equal(alive, false, `${what} outlived the runner`)
}

/** A `ps` put first on PATH, which is the one the runner uses. */
function withPs<T>(dir: string, script: string, body: () => T): T {
  writeFileSync(join(dir, 'ps'), `#!/bin/sh\n${script}\n`)
  chmodSync(join(dir, 'ps'), 0o755)
  return withEnv('PATH', `${dir}:${process.env.PATH}`, body)
}

/** Run `body` with `code` preloaded into the worker and not the helper. */
function inWorker<T>(dir: string, code: string, body: () => T): T {
  const stub = join(dir, 'worker.mjs')
  writeFileSync(
    stub,
    `import cp from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { isMainThread } from 'node:worker_threads'
const mark = (name) => fs.writeFileSync(${JSON.stringify(dir)} + '/' + name, '')
const stall = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
if (!isMainThread) { ${code} }
`,
  )
  return withEnv('NODE_OPTIONS', `--import ${pathToFileURL(stub).href}`, body)
}

const request = (t: TestContext, command: string, timeoutMs: number) => ({
  command,
  cwd: tempDir(t, 'conclave-stall'),
  timeoutMs,
  maxBuffer: 1024 * 1024,
})

test('a helper that never reads its request is killed at the startup bound, with no limit on the check', (t) => {
  // As large as the request in the run that hung, so the writing side is stuck as well.
  const r = request(t, `touch ran; : ${'x'.repeat(2 * 1024 * 1024)}`, 0)
  const got = stubbed(r.cwd, 'stalls before it reads its request', () => runInGroup(r, STARTUP_MS))
  assertEnded(pidIn(r.cwd, 'helper'), 'the helper')
  assert.equal(existsSync(join(r.cwd, 'ran')), false)
  assert.deepEqual(got, { status: null, signal: null, stdout: '', stderr: '', stalled: { phase: 'startup', limitMs: STARTUP_MS } })
  assert.deepEqual(endingOf(got, 0), { kind: 'runner_stalled', phase: 'startup', limitMs: STARTUP_MS })
})

test('a check whose runner died before naming it is reported as unverified, not as never started', (t) => {
  const r = request(t, 'echo $$ > leader; exec sleep 60', 0)
  const got = stubbed(r.cwd, 'stalls between launching the check and naming it', () => runInGroup(r, STARTUP_MS))
  const leader = pidIn(r.cwd, 'leader')
  const alive = running(leader)
  if (alive) process.kill(leader, 'SIGKILL')
  assert.equal(alive, true, 'the check must really be running, or there was nothing to own up to')
  assertEnded(pidIn(r.cwd, 'helper'), 'the helper')
  assert.deepEqual(endingOf(got, 0), {
    kind: 'not_contained',
    ended: { kind: 'runner_stalled', phase: 'startup', limitMs: STARTUP_MS },
    survivors: [],
    verifyError: 'its runner died without saying which group it started',
  })
})

test('a helper that stalls after the start is killed at the backstop, and its group with it', (t) => {
  const dir = tempDir(t, 'conclave-stall')
  const [result] = stubbed(dir, 'stalls once the check has started', () =>
    runIntegrationChecks(dir, ['echo $$ > leader; sleep 60 & echo $! > child; wait'], LIMIT_MS),
  )
  assertEnded(pidIn(dir, 'leader'), 'the check')
  assertEnded(pidIn(dir, 'child'), 'its child')
  assertEnded(pidIn(dir, 'helper'), 'the helper')
  assert.deepEqual(result!.ending, { kind: 'runner_stalled', phase: 'check', limitMs: backstopMs(LIMIT_MS) })
  assert.equal(checkPassed(result!), false)
  assert.equal(reachedVerdict(result!), false, 'it is not evidence that the merged work is defective')
  assert.equal(
    describeCheck({ ...result!, command: 'npm test', durationMs: 31, ending: { kind: 'runner_stalled', phase: 'startup', limitMs: 30 } }),
    '`npm test` has no result because its runner stalled: it did not report within 30 ms that the check had started, and was killed after 31 ms',
  )
  assert.match(describeCheck(result!), /^`.*` has no result because its runner stalled: it did not report within 19200 ms of the check starting how it ended, and was killed after \d+ ms$/)
})

test('a helper killed by something else has its group ended, and the check is red for the signal', (t) => {
  const r = request(t, `echo $$ > leader; ${KILL_HELPER_ONCE_NAMED}`, 30_000)
  const got = stubbed(r.cwd, 'writes `named` once it has named the check', () => runInGroup(r))
  assertEnded(pidIn(r.cwd, 'leader'), 'the check')
  assert.deepEqual(got, { status: null, signal: 'SIGKILL', stdout: '', stderr: '' })
})

test('a killed helper whose group cannot be confirmed gone says so', (t) => {
  // The zombie keeps the group a member after everything in it has ended.
  const r = request(t, `echo $$ > leader; ${zombie()}\n${KILL_HELPER_ONCE_NAMED}`, 30_000)
  const got = withPs(r.cwd, 'echo no table >&2; exit 1', () =>
    stubbed(r.cwd, 'writes `named` once it has named the check', () => runInGroup(r)),
  )
  endZombieParentAfter(t, r.cwd)
  assertEnded(pidIn(r.cwd, 'leader'), 'the check')
  assert.deepEqual(got, {
    status: null,
    signal: 'SIGKILL',
    stdout: '',
    stderr: '',
    uncontained: { pgid: pidIn(r.cwd, 'leader'), survivors: [], verifyError: 'ps ended 1: no table' },
  })
})

test('the startup bound is not a limit on the check: with none, it runs past it', (t) => {
  const r = request(t, `sleep ${STARTUP_MS / 1000 + 1}; echo ok`, 0)
  assert.deepEqual(runInGroup(r, STARTUP_MS), { status: 0, signal: null, stdout: 'ok\n', stderr: '' })
})

test('no limit is no timer, not the longest one', (t) => {
  const timed = (timeoutMs: number) => {
    const r = request(t, 'sleep 1.5; echo ok', timeoutMs)
    return endingOf(stubbed(r.cwd, 'has a longest timer of 300 ms', () => runInGroup(r)), timeoutMs)
  }
  assert.deepEqual(timed(MAX_TIMER_MS), { kind: 'timed_out', limitMs: MAX_TIMER_MS }, 'the stub must really shorten it')
  assert.deepEqual(timed(0), { kind: 'exited', code: 0 })
})

test('a helper held up by a `ps` that hangs is not taken for a stalled one', (t) => {
  const r = request(t, `trap '' TERM; echo $$ > leader; while :; do sleep 1; done`, 500)
  const got = withPs(r.cwd, 'exec sleep 60', () => runInGroup(r))
  assertEnded(pidIn(r.cwd, 'leader'), 'the check')
  assert.equal(got.stalled, undefined)
  assert.equal((got.error as NodeJS.ErrnoException | undefined)?.code, 'ETIMEDOUT')
})

test('the backstop is the limit, every step of the cleanup, and slack; and no limit has none', () => {
  // 2 s after SIGTERM, 5 s after SIGKILL, three `ps` of 2 s, 1 s for the exit, 5 s of slack.
  assert.equal(backstopMs(500), 500 + 2_000 + 5_000 + 6_000 + 1_000 + 5_000)
  assert.equal(backstopMs(2 ** 40), 2 ** 31 - 1 + 19_000, 'the helper stops at the longest timer there is')
  assert.equal(backstopMs(0), Infinity)
})

const STALLED = { status: null, signal: null, stdout: '', stderr: '', stalled: { phase: 'startup', limitMs: STARTUP_MS } }

test('a worker that stalls is given up on too, and is stopped', async (t) => {
  const r = request(t, 'touch ran', 0)
  const got = inWorker(r.cwd, `mark('stalled'); stall(${STARTUP_MS + 1_000}); mark('woke')`, () => runInGroup(r, STARTUP_MS))
  assert.equal(existsSync(join(r.cwd, 'stalled')), true, 'the worker must really have been the one to stall')
  assert.deepEqual(got, STALLED)
  await sleep(2_000)
  assert.equal(existsSync(join(r.cwd, 'woke')), false)
  assert.equal(existsSync(join(r.cwd, 'ran')), false)
})

test('a worker that stalls while starting the helper leaves containment unverified', (t) => {
  const r = request(t, 'touch ran', 0)
  const got = inWorker(r.cwd, `cp.spawn = () => { mark('stalled'); stall(${PAST_STARTUP_MS}) }; syncBuiltinESMExports()`, () => runInGroup(r, STARTUP_MS))
  assert.equal(existsSync(join(r.cwd, 'stalled')), true, 'the worker must have got as far as starting the helper')
  assert.deepEqual(got, {
    ...STALLED,
    uncontained: { survivors: [], verifyError: 'its runner died without saying which group it started' },
  })
})

/** A process that prints what `runInGroup` returned, for a test that cannot be the one to block. */
function driver(r: GroupRequest, startupMs: number): string {
  const path = join(r.cwd, 'driver.mjs')
  writeFileSync(
    path,
    `import { runInGroup } from ${JSON.stringify(new URL('./groupRunner.ts', import.meta.url).href)}
process.on('SIGINT', () => {})
console.log(JSON.stringify(runInGroup(${JSON.stringify(r)}, ${startupMs})))
`,
  )
  return path
}

test('a worker that fails is a stall, and its error is not thrown at whoever asked', (t) => {
  const r = request(t, 'touch ran', 0)
  // In a process of its own because a dead worker never wakes the caller: only the bound does.
  const d = inWorker(r.cwd, `throw new Error('no worker')`, () =>
    spawnSync(process.execPath, [driver(r, 1_000)], { encoding: 'utf8', timeout: 1_000 + STALL_MARGIN_MS, killSignal: 'SIGKILL' }),
  )
  assert.equal(d.signal, null, 'the caller was still blocked well after the bound')
  assert.equal(d.status, 0, d.stderr)
  assert.deepEqual(JSON.parse(d.stdout), { ...STALLED, stalled: { phase: 'startup', limitMs: 1_000 } })
})

for (const [how, code] of [
  ['throws', `cp.spawn = () => { throw new Error('no helper') }`],
  ['reports', `const { spawn } = cp; cp.spawn = (_, ...rest) => spawn('/no helper', ...rest)`],
] as const) {
  test(`a helper whose launch ${how} an error is a check that was not launched`, (t) => {
    const r = request(t, 'touch ran', 0)
    const ending = endingOf(inWorker(r.cwd, `${code}; syncBuiltinESMExports()`, () => runInGroup(r, STARTUP_MS)), 0)
    assert.equal(ending.kind, 'not_launched')
    assert.match(ending.kind === 'not_launched' ? ending.message : '', /no helper/)
  })
}

test('a check whose shell cannot be started is reported, not mistaken for one that was', (t) => {
  const r = { ...request(t, 'true', 0), cwd: '/no/such/directory' }
  assert.match(String(runInGroup(r, STARTUP_MS).error), /spawnSync \/bin\/sh ENOENT/)
})

/** The worker alone, from a phase of the test's choosing, until its thread ends. */
async function workerFrom(phase: number, r: GroupRequest): Promise<{ shared: Int32Array; posted: boolean }> {
  const shared = new Int32Array(new SharedArrayBuffer(12))
  shared[PHASE.slot] = phase
  const { port1, port2 } = new MessageChannel()
  const worker = new Worker(GROUP_RUNNER_WORKER, { workerData: { request: r, shared, port: port2 }, transferList: [port2] })
  await new Promise((resolve, reject) => worker.once('exit', resolve).once('error', reject))
  const posted = receiveMessageOnPort(port1) !== undefined
  port1.close()
  return { shared, posted }
}

test('a worker that arrives after being given up on starts nothing', async (t) => {
  const r = request(t, 'touch ran', 30_000)
  const { posted } = await workerFrom(PHASE.abandoned, r)
  assert.equal(posted, false)
  assert.equal(existsSync(join(r.cwd, 'ran')), false)
})

test('the pid of a helper that has ended is not left to be signalled', async (t) => {
  const r = request(t, 'touch ran', 30_000)
  const { shared, posted } = await workerFrom(PHASE.idle, r)
  assert.equal(posted, true)
  assert.equal(existsSync(join(r.cwd, 'ran')), true)
  assert.equal(shared[HELPER_PID], 0)
})

test('an interrupt typed at the terminal reaches the check while this process is blocked on it', async (t) => {
  const r = request(t, 'echo $$ > leader; echo up; sleep 60', 30_000)
  // A group of its own, signalled whole, is what the terminal does to its foreground group.
  const child = spawn(process.execPath, [driver(r, STARTUP_MS)], { detached: true, stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => killGroup(child.pid))
  const watched = watchChild(child)
  const closed = new Promise((resolve) => child.once('close', resolve))
  // Both of them: a shell interrupted before its `sleep` exists waits the `sleep` out, and only then
  // dies of the interrupt. Seen in CI, and in 51 of 300 tries with a plain `/bin/sh` on macOS.
  await waitForChild(watched, () => {
    try {
      return groupSize(pidIn(r.cwd, 'leader')) === 2
    } catch {
      return false // Not recorded yet, or not all of it.
    }
  }, {
    within: 10_000,
    describe: 'the check and its sleep to be running',
  })
    // In a group of its own, so ending the driver's would not end it.
    .catch((err) => endGroupAndRethrow(err, () => pidIn(r.cwd, 'leader')))
  process.kill(-child.pid!, 'SIGINT')
  await closed
  assertEnded(pidIn(r.cwd, 'leader'), 'the check')
  assert.deepEqual(JSON.parse(watched.output()), { status: null, signal: 'SIGINT', stdout: 'up\n', stderr: '' })
})

test('a command too long for one pipe write arrives whole', (t) => {
  // Under the 128 KiB Linux allows one argument, and over what a pipe or socket buffer holds.
  const filler = 'x'.repeat(120_000)
  const r = request(t, `echo ${filler}`, 30_000)
  assert.equal(runInGroup(r).stdout, `${filler}\n`)
})
