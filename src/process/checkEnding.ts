/**
 * How a configured check's process ended, shared by both runners that start one: `runCheck` in
 * `src/rotation/record.ts` and `runIntegrationChecks` in `src/relay/integrate.ts`.
 */

/**
 * How a check ended, which is not always an exit status.
 *
 * A union rather than `exitCode: number | null`, because `null` was four different facts and
 * each sends the reader somewhere else (#448): a suite that outlived its limit was reported as
 * having "exited without a status", read as a defect in the merged tree, and a repair was
 * dispatched for a defect that did not exist.
 *
 * It also closes the opposite hole. A command that handles SIGTERM and exits 0 comes back from
 * `spawnSync` with status 0 AND `ETIMEDOUT`, so a gate reading the status alone passed a check
 * that never finished.
 */
export type CheckEnding =
  | { kind: 'exited'; code: number }
  | { kind: 'timed_out'; limitMs: number }
  | { kind: 'signalled'; signal: string }
  /** Stopped by us for printing more than the capture buffer holds. */
  | { kind: 'output_overflow'; limitBytes: number }
  /** The SHELL could not be started. A missing command is an exit of 127; see `shellStatus` in `src/relay/integrate.ts`. */
  | { kind: 'not_launched'; message: string }

/** How much a check may print before `spawnSync` stops it. */
export const MAX_CHECK_BUFFER = 32 * 1024 * 1024

/** `error` is read before `status` and `signal`: both are also set on a timeout we caused. */
export function endingOf(
  r: { status: number | null; signal: string | null; error?: Error | undefined },
  limitMs: number,
): CheckEnding {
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
