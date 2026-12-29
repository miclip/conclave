/**
 * The process behind `runInGroup` in `src/process/groupRunner.ts`. Reads one `GroupRequest` from
 * stdin, runs it, and writes one `GroupReport` followed by the captured output.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Uncontained } from './checkEnding.ts'
import type { GroupReport, GroupRequest } from './groupRunner.ts'

/** Between SIGTERM and SIGKILL. Long enough to remove a temp directory, not to finish a suite. */
const TERM_GRACE_MS = 2_000
/** How long to wait for a killed group to vanish. Bounded: uninterruptible I/O can outlast SIGKILL. */
const KILL_WAIT_MS = 5_000
const POLL_MS = 20
const PS_TIMEOUT_MS = 2_000
/** The longest delay a timer takes; a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1

function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal)
  } catch {
    // Already gone, or only zombies. `remaining` is what decides, not this.
  }
}

/**
 * What is left of the group, or `undefined` when it is gone.
 *
 * A group holding only zombies is GONE: they have exited, and can neither run nor write. Signal 0
 * cannot say so -- a zombie is still a member, which Linux answers with success and macOS with
 * EPERM, and under a PID 1 that does not reap it stays one. So anything but ESRCH is settled by
 * each member's state in the process table, and a table that cannot be read settles nothing.
 */
function remaining(pgid: number): Uncontained | undefined {
  try {
    process.kill(-pgid, 0)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ESRCH') return undefined
  }
  const ps = spawnSync('ps', ['-A', '-o', 'pid=,pgid=,stat='], {
    encoding: 'utf8',
    maxBuffer: Infinity,
    timeout: PS_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  })
  if (ps.error || ps.status !== 0) {
    const why = ps.error?.message ?? `ps ended ${ps.status ?? ps.signal}: ${ps.stderr}`
    return { pgid, survivors: [], verifyError: why.trim().replace(/\s+/g, ' ') }
  }
  const survivors = ps.stdout
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(([, group, stat]) => Number(group) === pgid && !stat?.startsWith('Z'))
    .map(([pid]) => Number(pid))
  return survivors.length > 0 ? { pgid, survivors } : undefined
}

async function remainingAfter(pgid: number, ms: number): Promise<Uncontained | undefined> {
  const deadline = performance.now() + ms
  for (;;) {
    const left = remaining(pgid)
    if (!left || performance.now() >= deadline) return left
    await sleep(POLL_MS)
  }
}

/** End the group, and return what could not be ended or could not be verified. */
async function endGroup(pgid: number): Promise<Uncontained | undefined> {
  if (!remaining(pgid)) return undefined
  signalGroup(pgid, 'SIGTERM')
  if (!(await remainingAfter(pgid, TERM_GRACE_MS))) return undefined
  signalGroup(pgid, 'SIGKILL')
  return remainingAfter(pgid, KILL_WAIT_MS)
}

function report(r: Omit<GroupReport, 'stdoutBytes'>, stdout: Buffer[] = [], stderr: Buffer[] = []): void {
  const out = Buffer.concat(stdout)
  const header: GroupReport = { ...r, stdoutBytes: out.length }
  process.stdout.write(`${JSON.stringify(header)}\n`)
  process.stdout.write(out)
  process.stdout.write(Buffer.concat(stderr))
}

async function main(): Promise<void> {
  const request = JSON.parse(readFileSync(0, 'utf8')) as GroupRequest

  // `detached` takes the check out of the terminal's foreground group, so Ctrl-C and a hangup
  // reach this process and no longer reach the check. Passed on, and nothing more: what the check
  // does about them is its own business, as it was, and its limit still applies.
  let child: ChildProcess | undefined
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const) {
    process.on(signal, () => {
      if (child?.pid !== undefined) signalGroup(child.pid, signal)
    })
  }

  try {
    child = spawn('/bin/sh', ['-c', request.command], { cwd: request.cwd, detached: true })
  } catch (e) {
    // Some errnos are thrown and others are emitted; E2BIG is one of the thrown.
    return report({ status: null, signal: null, errorCode: (e as NodeJS.ErrnoException).code ?? String(e) })
  }
  const running = child
  const exited = new Promise<{ status: number | null; signal: string | null }>((resolve) =>
    running.once('exit', (status, signal) => resolve({ status, signal })),
  )
  const stdout: Buffer[] = []
  const stderr: Buffer[] = []

  // Closed means the shell exited AND nothing holds its output, which is what `spawnSync` waited
  // for: a background job still printing is part of the check, up to the limit.
  const errorCode = await new Promise<string | undefined>((resolve) => {
    let stopped = false
    const stop = (code?: string): void => {
      stopped = true
      clearTimeout(timer)
      resolve(code)
    }
    const timer = setTimeout(() => stop('ETIMEDOUT'), Math.min(request.timeoutMs || MAX_TIMER_MS, MAX_TIMER_MS))
    let captured = 0
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      // Still drained after a stop, so a child cleaning up is not blocked or killed by its output.
      if (stopped) return
      into.push(chunk)
      captured += chunk.length
      if (captured > request.maxBuffer) stop('ENOBUFS')
    }
    running.stdout!.on('data', collect(stdout))
    running.stderr!.on('data', collect(stderr))
    running.stdin!.on('error', () => {})
    running.stdin!.end()
    running.once('error', (e: NodeJS.ErrnoException) => stop(e.code ?? e.message))
    running.once('close', () => stop())
  })

  const pgid = running.pid
  if (pgid === undefined) return report({ status: null, signal: null, ...(errorCode ? { errorCode } : {}) })

  const uncontained = await endGroup(pgid)
  // Once the group is gone the exit is at most a tick away. If it is not gone, it may never come.
  const ending = await Promise.race([exited, sleep(1_000, { status: null, signal: null }, { ref: false })])
  // A process that left the group can still hold these open, and would hold this one open too.
  running.stdout!.destroy()
  running.stderr!.destroy()
  running.unref()
  report(
    { ...ending, ...(errorCode ? { errorCode } : {}), ...(uncontained ? { uncontained } : {}) },
    stdout,
    stderr,
  )
}

await main()
