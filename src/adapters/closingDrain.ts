/**
 * Holding a `turn_end` until the turn's closing message has been read (#447).
 *
 * `Stop` reaches the adapter BEFORE the child has written its closing assistant record. Both pty
 * adapters used to cancel the tail, start one read nobody awaited, and emit `turn_end` on the
 * next line, so on the live stream every turn's report arrived during the turn AFTER it, and the
 * last turn's never arrived at all.
 *
 * So the ending is held, not the turn. The verdict, the transport and the watchdog are all
 * settled the moment `Stop` lands; what waits is the announcement, and only for as long as it
 * takes the transcript to catch up or `CLOSING_DRAIN_MS` to pass, whichever is first. This is
 * not a turn deadline: the turn is already over when it starts, and it can neither produce a
 * verdict nor change one.
 *
 * Shared rather than written twice because the defect was: the same three lines, with the same
 * comment, in `claude.ts` and `codex.ts`.
 */

import type { TurnRecord } from '../contract/session.ts'

/**
 * The longest a `turn_end` is held for a closing message that has not been flushed.
 *
 * A transcript that never flushes must still end its turn, and the relay waits on that event
 * with no timeout of its own. Two seconds is the scale `DEADLINE_TRANSCRIPT_MS` already allows a
 * slow filesystem.
 */
export const CLOSING_DRAIN_MS = 2_000

/** How often the transcript is re-read while an ending is held. */
const DRAIN_POLL_MS = 50

/**
 * Whether this transcript record holds the whole turn, closing message included.
 *
 * Terminal state alone is not enough. Claude Code writes each content block as its own record,
 * all stamped with the message's `stop_reason`, so a `thinking` record says `end_turn` before the
 * text that follows it exists: 315 of about 2,090 turns in this project's own transcripts. The
 * announced text alone is not enough either, because a short one ("Done.") can already have been
 * said as narration earlier in the same turn.
 *
 * `closing` is `Stop`'s `last_assistant_message`, absent on a turn that ended without one.
 */
export function closingRecordLanded(record: TurnRecord | undefined, closing: string | undefined): boolean {
  if (!record || record.state === 'in_progress') return false
  return closing === undefined || (record.assistantText ?? '').includes(closing)
}

export interface HeldEnding {
  /** Read the transcript once and emit what it found. Must not reject. */
  poll: () => Promise<void>
  /** Whether what has been read so far includes the closing message. */
  landed: () => boolean
  /** Stop tailing and emit the `turn_end`. Called exactly once. */
  announce: () => void
}

/** At most one held ending, announced exactly once. */
export class ClosingDrain {
  #held: HeldEnding | undefined
  #bound: NodeJS.Timeout | undefined

  get holding(): boolean {
    return this.#held !== undefined
  }

  hold(ending: HeldEnding): void {
    this.flush()
    this.#held = ending
    // A timer and not a check in the loop below, because the loop can be parked inside a read
    // that never answers, and that is one of the cases the bound is for.
    this.#bound = setTimeout(() => this.flush(), CLOSING_DRAIN_MS)
    void this.#drain(ending)
  }

  /**
   * Announce the held ending now, if there is one.
   *
   * For anything that must not overtake it: the next `turn_start`, a revision of the same
   * verdict, the end of the stream.
   */
  flush(): void {
    const ending = this.#held
    if (!ending) return
    this.#held = undefined
    clearTimeout(this.#bound)
    ending.announce()
  }

  async #drain(ending: HeldEnding): Promise<void> {
    for (;;) {
      // Read first, even if the record is already in the view: another reader may have committed
      // it and left its events banked there, and this poll is what emits them.
      await ending.poll()
      // Announced by something else meanwhile. Whatever is held now belongs to another turn.
      if (this.#held !== ending) return
      if (ending.landed()) return this.flush()
      await new Promise<void>((r) => setTimeout(r, DRAIN_POLL_MS))
    }
  }
}
