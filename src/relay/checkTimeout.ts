/**
 * How long one check command may run, resolved once and reported everywhere.
 *
 * The check half of what `guardrails.ts` is for ceilings and `deadlines.ts` for turn clocks, and
 * split off for the same reason: the banner, the relay's launch lines, the dry-run plan and the
 * status document all answer "what is this bounded by", and #448 is a limit no surface named --
 * a suite killed at 600 s under an operator who had never been told there was a 600.
 */

import { DEFAULT_CHECK_TIMEOUT_MS } from '../rotation/record.ts'

export interface RunCheckTimeout {
  /** What `--check-timeout` asked for, or `null` when nobody asked. Never absent. */
  configuredMs: number | null
  /** What a check is actually given: the request, or the default. */
  effectiveMs: number
}

export function resolveCheckTimeout(configuredMs: number | undefined): RunCheckTimeout {
  return { configuredMs: configuredMs ?? null, effectiveMs: configuredMs ?? DEFAULT_CHECK_TIMEOUT_MS }
}

/**
 * One line, naming the flag, as `ceilingSummary` does. `unset` is the word the clock lines use.
 *
 * A run with no checks says so rather than dropping the line: the flag is accepted there and
 * bounds nothing, and this is the only place its operator can find that out.
 */
export function checkTimeoutSummary(t: RunCheckTimeout, hasChecks: boolean): string {
  const asked = t.configuredMs === null ? 'unset' : `${t.configuredMs / 1000}s`
  const bound = hasChecks ? `${t.effectiveMs / 1000}s per check` : 'no checks to bound'
  return `--check-timeout ${asked} — ${bound}`
}
