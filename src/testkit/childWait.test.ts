/**
 * What a wait on a child process owes the reader when it fails (#610): the child's output, how it
 * ended, and an answer as soon as there is one.
 *
 *   node --test src/testkit/childWait.test.ts
 */

import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import test, { type TestContext } from 'node:test'
import { endGroupAndRethrow, killGroup, requirePid, waitForChild, waitForClose, watchChild, watchPid } from './childWait.ts'
import { waitFor } from './waitFor.ts'

/** Far past what any of these children take, so a wait that runs to it is the defect. */
const LONG = { within: 20_000, describe: 'the word', pollMs: 5 }

function sh(t: TestContext, script: string) {
  const child = spawn('sh', ['-c', script], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => killGroup(child.pid))
  return { child, watched: watchChild(child) }
}

/** The failure's message, and how long it took to arrive. */
async function failure(wait: Promise<void>): Promise<{ message: string; took: number }> {
  const started = Date.now()
  const err = await wait.then(() => assert.fail('the wait must fail'), (e: unknown) => e as Error)
  return { message: err.message, took: Date.now() - started }
}

const gone = (pid: number): boolean => watchPid(pid, () => '').ended() !== undefined

test('a wait on a child returns when the condition holds, while the child runs on', async (t) => {
  const { watched } = sh(t, 'echo the word; sleep 30')
  await waitForChild(watched, () => /word/.test(watched.output()), LONG)
  assert.equal(watched.ended(), undefined)
})

test('a child that ends without it ends the wait, with its exit code and both its streams', async (t) => {
  const { watched } = sh(t, 'echo said on stdout; echo said on stderr >&2; exit 3')
  const { message, took } = await failure(waitForChild(watched, () => false, LONG))
  assert.match(message, /the word/)
  assert.match(message, /exited 3/)
  assert.match(message, /said on stdout/)
  assert.match(message, /said on stderr/)
  assert.ok(took < 10_000, `it took ${took}ms to notice`)
})

test('a child ended by a signal is reported by the signal', async (t) => {
  const { watched } = sh(t, 'kill -TERM $$')
  assert.match((await failure(waitForChild(watched, () => false, LONG))).message, /was ended by SIGTERM/)
})

test('a child that could not be started is reported as that', async () => {
  const watched = watchChild(spawn('/no/such/command'))
  assert.match((await failure(waitForChild(watched, () => false, LONG))).message, /could not be run: .*ENOENT/)
})

test('what the child did last still counts, though it has ended', async () => {
  let asked = 0
  const watched = { output: () => '', ended: () => 'exited 0', standing: () => '' }
  await waitForChild(watched, () => ++asked > 1, LONG)
})

test('a wait that gives up says the child is still running, and shows its output', async (t) => {
  const { child, watched } = sh(t, 'echo so far; sleep 30')
  await waitForChild(watched, () => /so far/.test(watched.output()), LONG)
  const { message } = await failure(waitForChild(watched, () => false, { ...LONG, within: 50 }))
  assert.match(message, /which never happened/)
  assert.match(message, new RegExp(`still running \\(pid ${child.pid}\\)`))
  assert.match(message, /so far/)
})

test('a wait that gives up on an exited child whose output is held open says so', async (t) => {
  const { child, watched } = sh(t, 'sleep 30 & exit 4')
  await waitFor(() => child.exitCode !== null, LONG)
  const { message } = await failure(waitForChild(watched, () => false, { ...LONG, within: 50 }))
  assert.match(message, /exited 4, and something it started still holds its output/)
})

test('a process known only by its pid ends the wait too', async (t) => {
  const { child } = sh(t, 'exit 0')
  const watched = watchPid(child.pid!, () => 'from its log')
  const { message } = await failure(waitForChild(watched, () => false, LONG))
  assert.match(message, /has ended/)
  assert.match(message, /from its log/)
})

test('a wait for the close returns on it, and is bounded when something holds the output open', async (t) => {
  const closes = sh(t, 'exit 130').watched
  await waitForClose(closes, LONG)
  assert.equal(closes.ended(), 'exited 130')

  const { child, watched } = sh(t, 'echo stopping; sleep 30 & exit 130')
  await waitFor(() => child.exitCode !== null && /stopping/.test(watched.output()), LONG)
  const { message } = await failure(waitForClose(watched, { within: 50, describe: 'the release to close' }))
  assert.match(message, /the release to close/)
  assert.match(message, /exited 130, and something it started still holds its output/)
  assert.match(message, /stopping/)
})

// Every signal below goes to a stub. Aimed for real, these reach the test runner's own group, or
// every process the user has.
for (const pid of [0, -0, 1, -1, -4242, 4242.5, 0x8000_0000, Number.MAX_SAFE_INTEGER, NaN, Infinity]) {
  test(`a pid that could name something else is never signalled: ${Object.is(pid, -0) ? '-0' : pid}`, () => {
    const sent: unknown[][] = []
    assert.throws(() => killGroup(pid, (...args) => sent.push(args)), RangeError)
    assert.deepEqual(sent, [])
  })
}

test('a pid that can only be a process is signalled as a group', () => {
  const sent: unknown[][] = []
  for (const pid of [2, 4242, 0x7fff_ffff]) killGroup(pid, (...args) => sent.push(args))
  killGroup(undefined, (...args) => sent.push(args))
  assert.deepEqual(sent, [[-2, 'SIGKILL'], [-4242, 'SIGKILL'], [-0x7fff_ffff, 'SIGKILL']])
  assert.equal(requirePid(4242), 4242)
})

test('a failed wait ends the group and keeps its own failure, even when there is no safe pid to end', () => {
  const failure = new Error('the wait failed')
  const sent: unknown[][] = []
  const stub = (...args: unknown[]) => sent.push(args)
  assert.throws(() => endGroupAndRethrow(failure, () => 4242, stub), (e) => e === failure)
  assert.deepEqual(sent, [[-4242, 'SIGKILL']])
  // What an empty file reads as.
  assert.throws(() => endGroupAndRethrow(failure, () => Number(''), stub), /the wait failed\nWhat it started may still be running: .*: 0$/)
  assert.equal(sent.length, 1)
})

test('ending a child ends what it started as well, and is harmless once there is nothing left', async (t) => {
  const { child, watched } = sh(t, 'sleep 30 & echo $!; wait')
  await waitForChild(watched, () => /\d+\n/.test(watched.output()), LONG)
  const started = Number(watched.output())
  assert.equal(gone(started), false)
  killGroup(child.pid)
  await waitFor(() => gone(started) && gone(child.pid!), { ...LONG, describe: 'both to be gone' })
  killGroup(child.pid)
})
