/**
 * Wait for something a CHILD PROCESS does, and say what the child said when it does not happen.
 *
 * `waitFor` alone knows nothing about the process behind its condition (#610). A child that
 * refused and exited in its first second was waited on for the whole bound, and the failure then
 * named only the condition, while the output that gave the reason sat in a variable nobody
 * printed. So this wait ends as soon as the child does, and every failure carries the output so
 * far and how the child ended, or that it had not.
 */

import type { ChildProcess } from 'node:child_process'
import { waitFor } from './waitFor.ts'

/** What a wait needs to know about a child, however it was started. */
export interface Watched {
  /** Everything it has written so far. */
  output(): string
  /** How it ended, once it has and there is no more output to come. Undefined until then. */
  ended(): string | undefined
  /** How it stands now, for a wait that gave up on a child that had not ended. */
  standing(): string
}

const exitOf = (child: ChildProcess): string | undefined =>
  child.signalCode !== null ? `was ended by ${child.signalCode}` : child.exitCode !== null ? `exited ${child.exitCode}` : undefined

/**
 * Watch a child from the moment it is spawned. Ended means CLOSED rather than exited: output can
 * still arrive after the exit, and it is the last of it that says why.
 */
export function watchChild(child: ChildProcess): Watched {
  let out = ''
  let ended: string | undefined
  child.stdout?.on('data', (d) => (out += String(d)))
  child.stderr?.on('data', (d) => (out += String(d)))
  child.once('error', (err) => (ended ??= `could not be run: ${err.message}`))
  child.once('close', () => (ended ??= exitOf(child) ?? 'closed'))
  return {
    output: () => out,
    ended: () => ended,
    standing: () => {
      const exit = exitOf(child)
      return exit === undefined ? `is still running (pid ${child.pid})` : `${exit}, and something it started still holds its output`
    },
  }
}

/** The same for a process this one did not spawn, or no longer owns: its pid, and where it writes. */
export function watchPid(pid: number, output: () => string): Watched {
  return {
    output,
    ended: () => {
      try {
        process.kill(pid, 0)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ESRCH') return 'has ended'
      }
      return undefined
    },
    standing: () => `is still running (pid ${pid})`,
  }
}

/** Resolve once `condition()` holds. Throw when the child ends without it, or after `within` ms. */
export async function waitForChild(
  child: Watched,
  condition: () => boolean,
  opts: { within: number; describe: string; pollMs?: number },
): Promise<void> {
  const account = (how: string) => `the child ${how}. Its output so far:\n${child.output() || '(nothing)'}`
  let met = false
  try {
    await waitFor(() => (met = condition()) || child.ended() !== undefined, opts)
  } catch (err) {
    throw new Error(`${(err as Error).message}; ${account(child.standing())}`, { cause: err })
  }
  // Asked once more: what the child did last can land between the two questions above.
  if (met || condition()) return
  throw new Error(`waited for ${opts.describe}, which cannot happen now; ${account(child.ended()!)}`)
}

/**
 * Resolve once `child` has closed. Bounded, for a child that was told to end: something it started
 * can ignore that, or hold its output open, and a bare wait for the close would then never return.
 */
export function waitForClose(child: Watched, opts: { within: number; describe: string }): Promise<void> {
  return waitForChild(child, () => child.ended() !== undefined, opts)
}

/** The largest `pid_t`. */
const MAX_PID = 0x7fff_ffff

/**
 * `pid`, if it can only mean one process that a test started. Otherwise a throw.
 *
 * To `kill`, 0 is the caller's own group, -1 is everything the user owns, and 1 is init: negated to
 * name a group, a recorded 0 or 1 becomes the first two. A file read before its writer has filled
 * it gives exactly 0.
 */
export function requirePid(pid: number): number {
  if (!Number.isInteger(pid) || pid <= 1 || pid > MAX_PID) throw new RangeError(`not the pid of a process a test started: ${pid}`)
  return pid
}

export type Kill = (pid: number, signal: NodeJS.Signals) => unknown
const realKill: Kill = (pid, signal) => process.kill(pid, signal)

/**
 * End a process group, by its leader's pid: a child spawned with `detached: true` and everything
 * it started that kept to its group. Undefined is a child that never started.
 * Killing the child alone leaves whatever it was waiting for. None left is not an error, and
 * neither is EPERM: these are our own processes, so it is macOS's answer for a group in which
 * only the dead are left.
 *
 * `kill` is for tests, which must never aim a real signal at a pid this is meant to refuse.
 */
export function killGroup(leader: number | undefined, kill: Kill = realKill): void {
  if (leader === undefined) return
  const group = -requirePid(leader)
  try {
    kill(group, 'SIGKILL')
  } catch (err) {
    if (!['ESRCH', 'EPERM'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err
  }
}

/**
 * After a failed wait: end the group it was waiting for, and rethrow the failure. A group that
 * could not be ended is added to the failure rather than put in its place.
 */
export function endGroupAndRethrow(failure: unknown, leader: () => number, kill: Kill = realKill): never {
  try {
    killGroup(leader(), kill)
  } catch (err) {
    throw new Error(`${(failure as Error).message}\nWhat it started may still be running: ${(err as Error).message}`, { cause: failure })
  }
  throw failure
}
