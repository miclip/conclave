/**
 * Ending a check's process group, and how long each step may take. Shared by the helper that
 * normally does it and by `runInGroup`, which does it when the helper cannot (#587).
 */

import { spawnSync } from 'node:child_process'
import type { Uncontained } from './checkEnding.ts'

/** Between SIGTERM and SIGKILL. Long enough to remove a temp directory, not to finish a suite. */
export const TERM_GRACE_MS = 2_000
/** How long to wait for a killed group to vanish. Bounded: uninterruptible I/O can outlast SIGKILL. */
export const KILL_WAIT_MS = 5_000
export const POLL_MS = 20
export const PS_TIMEOUT_MS = 2_000
/** How long the helper waits for the check's exit to be reported once its group is settled. */
export const EXIT_WAIT_MS = 1_000
/** The longest delay a timer takes; a longer one fires at once. */
export const MAX_TIMER_MS = 2 ** 31 - 1

/**
 * The longest the helper can take to end a group. Three `ps` waits, because three can be started
 * outside the two waits or run past the end of one: the look before SIGTERM, and the last look in
 * each wait, which can begin just before its deadline.
 */
export const CLEANUP_MS = TERM_GRACE_MS + KILL_WAIT_MS + 3 * PS_TIMEOUT_MS + EXIT_WAIT_MS

/** For a loaded machine, and for passing back a full buffer of output. */
const BACKSTOP_SLACK_MS = 5_000

/** From the check starting to the helper being given up on. 0 is no limit, so it has no backstop. */
export function backstopMs(timeoutMs: number): number {
  return timeoutMs === 0 ? Infinity : Math.min(timeoutMs, MAX_TIMER_MS) + CLEANUP_MS + BACKSTOP_SLACK_MS
}

export function signalGroup(pgid: number, signal: NodeJS.Signals): void {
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
export function remaining(pgid: number): Uncontained | undefined {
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
