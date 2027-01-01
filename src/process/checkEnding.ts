/**
 * How a configured check's process ended, shared by both runners that start one: `runCheck` in
 * `src/rotation/record.ts` and `runIntegrationChecks` in `src/relay/integrate.ts`.
 */

/**
 * How a check's command ended, which is not always an exit status.
 *
 * A union rather than `exitCode: number | null`, because `null` was four different facts and
 * each sends the reader somewhere else (#448): a suite that outlived its limit was reported as
 * having "exited without a status", read as a defect in the merged tree, and a repair was
 * dispatched for a defect that did not exist.
 *
 * It also closes the opposite hole. A command that handles SIGTERM and exits 0 comes back from
 * `runInGroup` with status 0 AND `ETIMEDOUT`, so a gate reading the status alone passed a check
 * that never finished.
 *
 * This is the command's own ending, whatever it left behind; `CheckEnding` below adds that.
 */
export type CommandEnding =
  | { kind: 'exited'; code: number }
  | { kind: 'timed_out'; limitMs: number }
  | { kind: 'signalled'; signal: string }
  /** Stopped by us for printing more than the capture buffer holds. */
  | { kind: 'output_overflow'; limitBytes: number }
  /** The SHELL could not be started. A missing command is an exit of 127; see `shellStatus` in `src/relay/integrate.ts`. */
  | { kind: 'not_launched'; message: string }
  /** The RUNNER stopped answering and was killed (#587). Nothing is known of how the command ended. */
  | ({ kind: 'runner_stalled' } & Stalled)

/** Which of the runner's own bounds passed: on starting the check, or on reporting how it ended. */
export interface Stalled {
  phase: 'startup' | 'check'
  limitMs: number
}

/** A process group that was still live, or could not be shown not to be, after SIGKILL and a wait. */
export interface Uncontained {
  /** Absent when the runner died after launching the check and before saying which group it was. */
  pgid?: number
  /** Members last seen in any state but zombie. Empty when `verifyError` is why nothing is known. */
  survivors: number[]
  /** Why the process table could not be read, when it could not. */
  verifyError?: string
}

/**
 * `not_contained` outranks every other ending, an exit of 0 included: something the check started
 * may still be writing in the checkout, so nothing the check said about that checkout holds (#463).
 * What the command itself did is kept in `ended` rather than lost.
 */
export type CheckEnding = CommandEnding | ({ kind: 'not_contained'; ended: CommandEnding } & Uncontained)

/** Why a check was not contained, as a clause and on one line. */
export function describeUncontained(u: Uncontained): string {
  const group = u.pgid === undefined ? 'its process group' : `process group ${u.pgid}`
  return u.verifyError === undefined
    ? `left ${group} running after SIGKILL (surviving pids: ${u.survivors.join(', ')})`
    : `could not confirm that ${group} ended (${u.verifyError})`
}

/** Why a check has no ending of its own, as a clause and on one line. */
export function describeStalled(s: Stalled): string {
  const missing =
    s.phase === 'startup'
      ? `within ${s.limitMs} ms that the check had started`
      : `within ${s.limitMs} ms of the check starting how it ended`
  return `has no result because its runner stalled: it did not report ${missing}, and was killed`
}

/** How much a check may print, on both streams together, before it is stopped. */
export const MAX_CHECK_BUFFER = 32 * 1024 * 1024

interface Ended {
  status: number | null
  signal: string | null
  error?: Error
  stalled?: Stalled
  uncontained?: Uncontained
}

/** `error` is read before `status` and `signal`: both are also set on a timeout we caused. */
function commandEnding(r: Ended, limitMs: number): CommandEnding {
  if (r.stalled) return { kind: 'runner_stalled', ...r.stalled }
  if (r.error) {
    const code = (r.error as NodeJS.ErrnoException).code
    if (code === 'ETIMEDOUT') return { kind: 'timed_out', limitMs }
    if (code === 'ENOBUFS') return { kind: 'output_overflow', limitBytes: MAX_CHECK_BUFFER }
    return { kind: 'not_launched', message: r.error.message }
  }
  if (r.signal) return { kind: 'signalled', signal: r.signal }
  if (r.status === null) return { kind: 'not_launched', message: 'no status, signal or error was reported' }
  return { kind: 'exited', code: r.status }
}

export function endingOf(r: Ended, limitMs: number): CheckEnding {
  const ended = commandEnding(r, limitMs)
  return r.uncontained ? { kind: 'not_contained', ended, ...r.uncontained } : ended
}
