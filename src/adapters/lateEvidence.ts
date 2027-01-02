/**
 * Looking for the record that ends a refused turn, for a while and no longer (#599).
 *
 * Denying a permission ends the turn on both pty agents, and neither says so in a hook: Codex
 * writes `turn_aborted` and Claude Code an interruption, each only in the transcript. Until that
 * is read the transport stays open and every send is refused. It normally lands within 200 ms;
 * this is for when it does not.
 *
 * The reads thin out, so a record that never comes costs about 125 of them over the window and
 * then nothing. After that `cancel()` is what frees the seat, as it does before.
 */

/**
 * How long an unresolved refusal is watched.
 *
 * Longer than the relay waits for a busy seat (`DEFAULT_SEND_PRECONDITION_MS`, five minutes),
 * which learns that the seat is free only from the event this produces.
 */
export const LATE_EVIDENCE_MS = 600_000

/** The widest gap between two looks. */
export const LATE_EVIDENCE_MAX_GAP_MS = 5_000

export interface LateEvidenceWatch {
  /** Read the transcript and act on what it says. Must not reject. */
  look: () => Promise<void>
  /** Nothing left to look for: the turn ended, by whatever road, or the session is closing. */
  over: () => boolean
  /** The gap before the first look. Each one after is twice the last, up to the maximum. */
  firstMs: number
  windowMs: number
}

export async function watchForEnding({ look, over, firstMs, windowMs }: LateEvidenceWatch): Promise<void> {
  const expires = Date.now() + windowMs
  let gap = firstMs
  for (;;) {
    const left = expires - Date.now()
    if (left <= 0) return
    // Not a reason for the process to stay up.
    await new Promise<void>((r) => setTimeout(r, Math.min(gap, left)).unref())
    if (over()) return
    await look()
    gap = Math.min(gap * 2, LATE_EVIDENCE_MAX_GAP_MS)
  }
}
