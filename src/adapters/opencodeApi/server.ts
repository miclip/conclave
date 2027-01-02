/**
 * Starting an OpenCode server and knowing when it is ready.
 *
 * The run-per-turn adapter already spawns `opencode` once per turn, so spawning it ONCE for a
 * whole run is strictly less process churn, not more. That is the argument for starting our own
 * rather than requiring the operator to have one: the binary is already a dependency of this
 * seat, and a seat that will not start without a manual step is a seat that does not work.
 *
 * `--port 0` and read the port back. A fixed port collides with whatever else is on the machine
 * -- including another conclave run, which is the case most likely to happen and least likely to
 * be noticed, since the second run would silently drive the first run's server.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'

/** How long to wait for the server to announce its port before giving up. */
export const SERVER_READY_MS = 20_000

/** How long the server has to leave after SIGTERM before it is sent SIGKILL. */
export const STOP_GRACE_MS = 2_000

/** What `opencode serve` prints when it is listening, and where the port is. */
const LISTENING = /listening on (https?:\/\/\S+)/i

export interface StartedServer {
  baseUrl: string
  password: string
  child: ChildProcess
  /**
   * Stop this child, and nothing else. Calls share one attempt, and a child that has exited is
   * sent nothing. Rejects if it could not be killed.
   *
   * NOT what the child started. A tool runs in a process group of its own and outlives the server
   * (#629). Finding it would mean searching for processes and guessing whose they are.
   */
  stop: () => Promise<void>
  /** Whether it is gone. Its port may then be another program's. */
  hasExited: () => boolean
}

export interface StartServerOptions {
  cwd: string
  command?: string | undefined
  /**
   * Injected in tests; real callers get `child_process.spawn`.
   *
   * Typed as the ONE overload this file uses rather than `typeof spawn`. Node's `spawn` is a
   * union of several signatures, and a double satisfying all of them has to reproduce the whole
   * union -- which makes the test's stand-in harder to write than the thing it stands in for.
   */
  spawnFn?: (command: string, args: string[], options: Record<string, unknown>) => ChildProcess
  readyMs?: number | undefined
  /** Calls the start off. Whatever was spawned is stopped before this rejects with its reason. */
  signal?: AbortSignal | undefined
}

/** See `StartedServer.stop`. Made as soon as there is a child, so that no exit is missed. */
function ownership(child: ChildProcess): Pick<StartedServer, 'stop' | 'hasExited'> {
  let gone = false
  const exited = new Promise<void>((resolve) => {
    const leave = (): void => {
      gone = true
      resolve()
    }
    child.once('exit', leave)
    // It never started, so no exit will follow.
    child.on('error', () => {
      if (child.pid === undefined) leave()
    })
  })
  const hasExited = (): boolean => gone || child.exitCode !== null || child.signalCode !== null

  const stop = async (): Promise<void> => {
    if (hasExited()) return
    try {
      child.kill('SIGTERM')
    } catch {
      // SIGKILL below decides whether it can be stopped.
    }
    // Give it a moment to go on its own terms; a server holding sessions should be allowed to
    // close them rather than be taken out mid-write. 1.18.27 usually took under 50 ms, but one
    // that is stuck ignores SIGTERM.
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([exited, new Promise<void>((r) => (timer = setTimeout(r, STOP_GRACE_MS)))])
    clearTimeout(timer)
    if (!hasExited() && !child.kill('SIGKILL') && !hasExited()) {
      throw new Error(`opencode serve (pid ${child.pid ?? 'unknown'}) could not be killed and may still be running`)
    }
  }
  let stopping: Promise<void> | undefined
  return { hasExited, stop: () => (stopping ??= stop()) }
}

/** Stop a server that failed to start, and say what went wrong: the failure, and not only the cleanup's. */
export async function stoppedAfter(failure: unknown, stop: () => Promise<void>): Promise<unknown> {
  try {
    await stop()
    return failure
  } catch (e) {
    return new Error(`${describe(failure)} (and then: ${describe(e)})`, { cause: failure })
  }
}

const describe = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/**
 * Spawn a headless server in `cwd` and resolve once it has said which port it took.
 *
 * A PASSWORD IS ALWAYS SET, and generated rather than configurable. The server says on startup:
 * "OPENCODE_SERVER_PASSWORD is not set; server is unsecured" -- and an unsecured loopback server
 * accepts a prompt from anything else on the machine, which on a developer's laptop is a large
 * set. Nothing needs to know this value except the client this call hands it to, so there is no
 * reason for it to be stable, shared, or read from anywhere.
 */
export async function startOpenCodeServer(opts: StartServerOptions): Promise<StartedServer> {
  opts.signal?.throwIfAborted()
  const password = randomBytes(24).toString('base64url')
  const spawnFn = opts.spawnFn ?? (spawn as unknown as NonNullable<StartServerOptions['spawnFn']>)
  const child = spawnFn(opts.command ?? 'opencode', ['serve', '--port', '0', '--hostname', '127.0.0.1'], {
    cwd: opts.cwd,
    // The port is announced on stdout or stderr depending on version, so both are read.
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, OPENCODE_SERVER_PASSWORD: password },
  })

  const { stop, hasExited } = ownership(child)

  const readyMs = opts.readyMs ?? SERVER_READY_MS
  let seen = ''
  const baseUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      // The output so far is carried into the error: a server that failed to start usually said
      // why, and discarding it would leave "timed out" as the whole diagnosis.
      finish(new Error(`opencode serve did not announce a port within ${readyMs}ms. Output so far: ${seen.trim() || '(nothing)'}`))
    }, readyMs)
    timer.unref?.()

    const onChunk = (b: Buffer): void => {
      seen += b.toString('utf8')
      const m = LISTENING.exec(seen)
      if (m?.[1]) finish(undefined, m[1].replace(/\/+$/, ''))
    }
    const onExit = (code: number | null): void =>
      finish(new Error(`opencode serve exited with ${code ?? 'no code'} before listening. Output: ${seen.trim() || '(nothing)'}`))

    const onAbort = (): void => finish(opts.signal?.reason)
    let finished = false
    function finish(err: unknown, url?: string): void {
      // Once: a child reports an `error` for a signal that failed, too, long after it started.
      if (finished) return
      finished = true
      clearTimeout(timer)
      child.stdout?.off('data', onChunk)
      child.stderr?.off('data', onChunk)
      child.off('exit', onExit)
      opts.signal?.removeEventListener('abort', onAbort)
      if (url === undefined) {
        void stoppedAfter(err, stop).then(reject)
      } else resolve(url)
    }

    child.stdout?.on('data', onChunk)
    child.stderr?.on('data', onChunk)
    child.on('exit', onExit)
    opts.signal?.addEventListener('abort', onAbort)
    child.on('error', (e) => finish(e instanceof Error ? e : new Error(String(e))))
    // An abort since the check at the top, as from within `spawnFn`, had nobody to hear it.
    if (opts.signal?.aborted) onAbort()
  })

  return {
    baseUrl,
    password,
    child,
    stop,
    hasExited,
  }
}
