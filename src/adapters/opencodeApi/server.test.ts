/**
 * Starting a server, and the ways starting one fails.
 *
 * Against a fake `spawn`, so a machine without OpenCode runs these — and because the failures
 * that matter here are ones a real server is unlikely to produce on demand: exiting before it
 * listens, never announcing anything, announcing on stderr instead of stdout.
 */

import { strict as assert } from 'node:assert'
import { EventEmitter, getEventListeners } from 'node:events'
import test from 'node:test'
import { STOP_GRACE_MS, startOpenCodeServer } from './server.ts'

/** A child that says what a test tells it to, on the stream a test chooses. */
function fakeChild(): EventEmitter & Record<string, unknown> {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>
  child['stdout'] = new EventEmitter()
  child['stderr'] = new EventEmitter()
  child['exitCode'] = null
  child['signalCode'] = null
  child['kill'] = () => true
  return child
}

const spawnReturning = (child: unknown, onSpawn?: (cmd: string, args: string[], opts: Record<string, unknown>) => void) =>
  ((cmd: string, args: string[], opts: Record<string, unknown>) => {
    onSpawn?.(cmd, args, opts)
    return child
  }) as unknown as NonNullable<Parameters<typeof startOpenCodeServer>[0]['spawnFn']>

test('the port is read back from what the server announces, not assumed', async () => {
  // `--port 0` because a fixed port collides with whatever else is on the machine — including
  // another conclave run, which would silently drive the first run's server.
  const child = fakeChild()
  let seenArgs: string[] = []
  const started = startOpenCodeServer({
    cwd: '/tmp',
    spawnFn: spawnReturning(child, (_c, args) => {
      seenArgs = args
    }),
  })
  ;(child['stdout'] as EventEmitter).emit('data', Buffer.from('opencode server listening on http://127.0.0.1:51234\n'))
  const server = await started
  assert.equal(server.baseUrl, 'http://127.0.0.1:51234')
  assert.deepEqual(seenArgs, ['serve', '--port', '0', '--hostname', '127.0.0.1'])
})

test('a password is always set, and is not a fixed one', async () => {
  // The server announces "OPENCODE_SERVER_PASSWORD is not set; server is unsecured" when it has
  // none, and an unsecured loopback server takes a prompt from anything else on the machine.
  // Nothing but the client needs this value, so there is no reason for it to be stable.
  const passwords = new Set<string>()
  for (let i = 0; i < 2; i++) {
    const child = fakeChild()
    let env: Record<string, string> = {}
    const started = startOpenCodeServer({
      cwd: '/tmp',
      spawnFn: spawnReturning(child, (_c, _a, opts) => {
        env = (opts['env'] ?? {}) as Record<string, string>
      }),
    })
    ;(child['stdout'] as EventEmitter).emit('data', Buffer.from('listening on http://127.0.0.1:1\n'))
    const s = await started
    assert.ok(env['OPENCODE_SERVER_PASSWORD'], 'the server must be started with a password')
    assert.equal(env['OPENCODE_SERVER_PASSWORD'], s.password, 'and the caller must be given the same one')
    passwords.add(s.password)
  }
  assert.equal(passwords.size, 2, 'a password generated once and reused would be a shared secret with no owner')
})

test('the announcement is read from stderr too, because that is where it appeared', async () => {
  // Observed on 1.18.15: the listening line arrives on stderr alongside the unsecured warning.
  // Reading only stdout would hang until the ready timeout on a server that started perfectly.
  const child = fakeChild()
  const started = startOpenCodeServer({ cwd: '/tmp', spawnFn: spawnReturning(child) })
  ;(child['stderr'] as EventEmitter).emit('data', Buffer.from('opencode server listening on http://127.0.0.1:4599\n'))
  assert.equal((await started).baseUrl, 'http://127.0.0.1:4599')
})

test('a server that exits before listening says so, and carries what it printed', async () => {
  // "timed out" would be the whole diagnosis otherwise. A server that failed to start usually
  // said why, and discarding that leaves the operator with nothing to act on.
  const child = fakeChild()
  const started = startOpenCodeServer({ cwd: '/tmp', spawnFn: spawnReturning(child) })
  ;(child['stderr'] as EventEmitter).emit('data', Buffer.from('EADDRINUSE: address already in use\n'))
  child.emit('exit', 1)
  await assert.rejects(started, (e: unknown) => /exited with 1/.test((e as Error).message) && /EADDRINUSE/.test((e as Error).message))
})

test('a server that never says anything fails with what it did not say', async () => {
  const child = fakeChild()
  const started = startOpenCodeServer({ cwd: '/tmp', spawnFn: spawnReturning(child), readyMs: 40 })
  await assert.rejects(started, (e: unknown) => /did not announce a port/.test((e as Error).message) && /\(nothing\)/.test((e as Error).message))
})

// --- #607: stopping the child, and only the child ----------------------------------------------

type FakeChild = ReturnType<typeof fakeChild>

/** A child that records what it is sent and does as `react` says. */
function stoppable(react: (signal: string, leave: () => void) => boolean = (_s, leave) => (leave(), true)): { child: FakeChild; signals: string[]; leave: () => void } {
  const child = fakeChild()
  const signals: string[] = []
  const leave = (): void => {
    child['exitCode'] = 0
    child.emit('exit', 0)
  }
  child['pid'] = 4242
  child['kill'] = (signal: string) => {
    signals.push(signal)
    return react(signal, leave)
  }
  return { child, signals, leave }
}

async function running(child: FakeChild) {
  const started = startOpenCodeServer({ cwd: '/tmp', spawnFn: spawnReturning(child) })
  ;(child['stdout'] as EventEmitter).emit('data', Buffer.from('listening on http://127.0.0.1:1\n'))
  return started
}

/** Lets what is already resolved run, without letting any time pass. */
const turnOver = (): Promise<void> => new Promise((r) => setImmediate(r))

test('#607 a server that leaves is asked once, however many times it is stopped', async () => {
  const { child, signals } = stoppable()
  const server = await running(child)
  await Promise.all([server.stop(), server.stop()])
  await server.stop()
  assert.deepEqual(signals, ['SIGTERM'])
})

test('#607 stops that overlap are one stop', async () => {
  const { child, signals, leave } = stoppable(() => true)
  const server = await running(child)
  const stops = [server.stop(), server.stop()]
  leave()
  await Promise.all(stops)
  assert.deepEqual(signals, ['SIGTERM'])
})

test('#607 an error from a server that is running, as when a signal fails, is not its exit', async () => {
  const { child, signals } = stoppable()
  const server = await running(child)
  child.emit('error', new Error('kill EPERM'))
  await turnOver()
  assert.deepEqual({ signals, exited: server.hasExited() }, { signals: [], exited: false }, 'nor a start that failed')
  await server.stop()
  assert.deepEqual(signals, ['SIGTERM'])
})

test('#607 a server known to have ended is sent nothing, even before it is announced', async () => {
  for (const [field, value] of [['exitCode', 0], ['signalCode', 'SIGKILL']] as const) {
    const { child, signals } = stoppable()
    const server = await running(child)
    child[field] = value
    await server.stop()
    assert.deepEqual({ signals, exited: server.hasExited() }, { signals: [], exited: true }, field)
  }
})

test('#607 a server that leaves as it is killed was stopped, whatever the signal reports', async (t) => {
  const { child, signals } = stoppable((signal, leave) => (signal === 'SIGKILL' ? (leave(), false) : true))
  const server = await running(child)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stopping = server.stop()
  t.mock.timers.tick(STOP_GRACE_MS)
  await stopping
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL'])
})

test('#607 a start that is over no longer listens to its signal', async () => {
  const { child } = stoppable()
  const { signal } = new AbortController()
  const started = startOpenCodeServer({ cwd: '/tmp', spawnFn: spawnReturning(child), signal })
  assert.equal(getEventListeners(signal, 'abort').length, 1)
  ;(child['stdout'] as EventEmitter).emit('data', Buffer.from('listening on http://127.0.0.1:1\n'))
  await started
  assert.equal(getEventListeners(signal, 'abort').length, 0)
})

test('#607 a server that ignores SIGTERM is killed when its time is up, and not before', async (t) => {
  const { child, signals } = stoppable((signal, leave) => (signal === 'SIGKILL' && leave(), true))
  const server = await running(child)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stopping = server.stop()
  t.mock.timers.tick(STOP_GRACE_MS - 1)
  await turnOver()
  assert.deepEqual(signals, ['SIGTERM'])
  t.mock.timers.tick(1)
  await stopping
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL'])
})

test('#607 a server that has exited is sent nothing, since its pid may be another process’s', async (t) => {
  const before = stoppable()
  const gone = await running(before.child)
  before.leave()
  await gone.stop()
  assert.deepEqual(before.signals, [])

  // And no SIGKILL follows one that left during its grace.
  const during = stoppable(() => true)
  const leaving = await running(during.child)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stopping = leaving.stop()
  during.leave()
  await stopping
  t.mock.timers.tick(STOP_GRACE_MS * 2)
  await turnOver()
  assert.deepEqual(during.signals, ['SIGTERM'])
})

test('#607 a server that fails to start and ignores SIGTERM is killed before the failure is reported', async (t) => {
  const { child, signals } = stoppable((signal, leave) => (signal === 'SIGKILL' && leave(), true))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const failed = assert.rejects(startOpenCodeServer({ cwd: '/tmp', spawnFn: spawnReturning(child), readyMs: 40 }), /did not announce a port/)
  t.mock.timers.tick(40)
  await turnOver()
  t.mock.timers.tick(STOP_GRACE_MS)
  await failed
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL'])
})

test('#607 a failed start that cannot be cleaned up reports both', async (t) => {
  const { child } = stoppable(() => false)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const failed = assert.rejects(
    startOpenCodeServer({ cwd: '/tmp', spawnFn: spawnReturning(child), readyMs: 40 }),
    (e: Error) => {
      assert.match(e.message, /did not announce a port.*pid 4242\) could not be killed/s)
      assert.match(String(e.cause), /^Error: opencode serve did not announce a port/)
      return true
    },
  )
  t.mock.timers.tick(40)
  await turnOver()
  t.mock.timers.tick(STOP_GRACE_MS)
  await failed
})

test('#607 a command that cannot be run is reported at once, and nothing is signalled', async () => {
  const { child, signals } = stoppable()
  delete child['pid']
  const started = startOpenCodeServer({ cwd: '/tmp', spawnFn: spawnReturning(child) })
  child.emit('error', new Error('spawn opencode ENOENT'))
  await assert.rejects(started, /ENOENT/)
  assert.deepEqual(signals, [])
})
