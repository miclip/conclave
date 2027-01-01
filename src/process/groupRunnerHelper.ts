/**
 * The process behind `runInGroup` in `src/process/groupRunner.ts`. Reads one `GroupRequest` from
 * stdin, runs it, and writes one `GroupReport` followed by the captured output.
 *
 * Before the report come two lines of progress: `launching`, and `started <pid>` once the check is
 * running. They are what `runInGroup` has to go on if this process has to be killed, so each is
 * written synchronously: after `launching` a check may exist, and before it none does.
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { readFileSync, writeSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Uncontained } from './checkEnding.ts'
import {
  EXIT_WAIT_MS,
  KILL_WAIT_MS,
  MAX_TIMER_MS,
  POLL_MS,
  remaining,
  signalGroup,
  TERM_GRACE_MS,
} from './groupCleanup.ts'
import type { GroupReport, GroupRequest } from './groupRunner.ts'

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

  writeSync(1, 'launching\n')
  try {
    child = spawn('/bin/sh', ['-c', request.command], { cwd: request.cwd, detached: true })
  } catch (e) {
    // Some errnos are thrown and others are emitted; E2BIG is one of the thrown.
    return report({ status: null, signal: null, errorCode: (e as NodeJS.ErrnoException).code ?? String(e) })
  }
  const running = child
  if (running.pid !== undefined) writeSync(1, `started ${running.pid}\n`)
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
    const timer =
      request.timeoutMs === 0
        ? undefined
        : setTimeout(() => stop('ETIMEDOUT'), Math.min(request.timeoutMs, MAX_TIMER_MS))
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
  const ending = await Promise.race([exited, sleep(EXIT_WAIT_MS, { status: null, signal: null }, { ref: false })])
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
