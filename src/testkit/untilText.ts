/**
 * Wait for a console's text to match, for as long as the console is still producing text.
 *
 * Both REPL test files had their own copy of this with a single fixed deadline (10 s in one,
 * 5 s in the other), and #544 is what that costs: `pausedWithASeatInFlight` gave one 10 s
 * deadline to the console boot, the briefing, both seats' first turns, an integration and the
 * advisor's reply, and on a contended Intel runner that path took longer -- while the output
 * showed the run was still moving and the pause was one reply away.
 *
 * So the deadline here measures the right thing. The SILENCE deadline restarts every time the
 * text changes, so a run that is still writing is never cut off for being slow, and one that
 * has stopped writing fails after `quietMs` rather than after however long the whole path was
 * guessed to take. The OVERALL cap is the backstop for text that keeps changing without ever
 * matching (a spinner, a loop), which no silence deadline would end.
 *
 * The error says which of the two fired, because they mean different things: `silence` is a
 * run that stopped, `overall` is a run that kept going somewhere else.
 */

export const DEFAULT_QUIET_MS = 10_000
export const DEFAULT_OVERALL_MS = 100_000
/** How much of the text the error carries. The console's whole output can be very long. */
export const TAIL_CHARS = 4_000
const DEFAULT_POLL_MS = 20

export type UntilTextLimit = 'silence' | 'overall'

export class TextNeverMatched extends Error {
  readonly limit: UntilTextLimit
  /** Milliseconds between the text's last change and the moment the wait gave up. */
  readonly sinceChangeMs: number
  readonly waitedMs: number
  readonly tail: string

  constructor(what: string, limit: UntilTextLimit, limitMs: number, waitedMs: number, sinceChangeMs: number, text: string) {
    const tail = text.length > TAIL_CHARS ? text.slice(-TAIL_CHARS) : text
    const cut = text.length > TAIL_CHARS ? `last ${TAIL_CHARS} of ${text.length} chars` : `all ${text.length} chars`
    const why =
      limit === 'silence'
        ? `silence: the text had not changed for ${sinceChangeMs}ms, past the ${limitMs}ms quiet limit`
        : `overall: ${waitedMs}ms elapsed, past the ${limitMs}ms overall cap; the text last changed ${sinceChangeMs}ms ago`
    super(`timed out waiting for ${what} (${why}); ${cut}:\n${tail}`)
    this.name = 'TextNeverMatched'
    this.limit = limit
    this.sinceChangeMs = sinceChangeMs
    this.waitedMs = waitedMs
    this.tail = tail
  }
}

type Budget = { quietMs?: number; overallMs?: number; pollMs?: number }

/**
 * Resolve once `re` matches `text()`. Throw `TextNeverMatched` when the text has not changed for
 * `quietMs`, or when `overallMs` has passed in all.
 *
 * Every test in the REPL files that answers a pause waits through this rather than through a
 * timed script, because a `/continue` written before the pause exists is answered with
 * `not paused (running)` and dropped, and the run then sits at a pause nothing answers (#179).
 */
export async function untilText(what: string, text: () => string, re: RegExp, opts: Budget = {}): Promise<void> {
  await untilProgress(what, () => (re.test(text()) ? true : undefined), text, opts)
}

/**
 * `untilText` for a condition that is not the text itself: resolve with what `read` returns once
 * it is defined, for as long as `progress()` keeps changing. For a wait on a fact -- a seat
 * having been handed a message -- that only arrives after the run has made progress, which the
 * console's text is the evidence of.
 */
export async function untilProgress<T>(
  what: string,
  read: () => T | undefined,
  progress: () => string,
  opts: Budget = {},
): Promise<T> {
  const quietMs = opts.quietMs ?? DEFAULT_QUIET_MS
  const overallMs = opts.overallMs ?? DEFAULT_OVERALL_MS
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS
  const started = Date.now()
  let last = progress()
  let changedAt = started
  for (;;) {
    const now = Date.now()
    const seen = progress()
    if (seen !== last) {
      last = seen
      changedAt = now
    }
    const got = read()
    if (got !== undefined) return got
    const waited = now - started
    const quiet = now - changedAt
    if (waited >= overallMs) throw new TextNeverMatched(what, 'overall', overallMs, waited, quiet, seen)
    if (quiet >= quietMs) throw new TextNeverMatched(what, 'silence', quietMs, waited, quiet, seen)
    await new Promise((r) => setTimeout(r, pollMs))
  }
}
