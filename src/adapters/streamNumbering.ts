/**
 * One numbering for a stream with two sources (#596).
 *
 * A pty adapter's `events()` carries its own events and those of a `TranscriptSessionView`, which
 * numbers what it derives by itself. Passed through, those numbers collided with the adapter's, and
 * a revision naming one withdrew both.
 *
 * So an event is numbered when it is put on the stream and not before. A number taken any earlier
 * is out of order by the time a held `turn_end` goes out (#447). What the view says it is
 * withdrawing is translated from its numbers into the stream's.
 */

import type { AgentEvent, UnnumberedEvent } from '../contract/session.ts'
import type { ViewEvent } from '../transcript/reconcile.ts'

export class StreamNumbering {
  #last = 0
  /**
   * By view, its number to the stream's, for what was delivered and it could still withdraw.
   *
   * By view because a replacement starts again from 1, and a read of the old one can still land.
   * Bounded by one history: an entry per content event since the view's last full rewrite, which is
   * no more than the view keeps itself. The view says when a history is over (`endsHistory`), and
   * nothing here guesses at it: a withdrawal alone does not mean its targets will not be named again.
   */
  readonly #views = new WeakMap<object, Map<number, number>>()

  /** Number one of the adapter's own events. What it `replaces` is in the stream's numbers. */
  own(e: UnnumberedEvent): AgentEvent {
    return { ...e, seq: ++this.#last }
  }

  /**
   * Number an event `view` derived.
   *
   * A target the consumer never had is left out: the adapter drops the view's `turn_start` and
   * `turn_end`, and the view does not know that.
   */
  fromView(view: object, { endsHistory, ...e }: ViewEvent): AgentEvent {
    let delivered = this.#views.get(view)
    if (!delivered) this.#views.set(view, (delivered = new Map()))
    const seq = ++this.#last
    if (e.type !== 'revision') {
      delivered.set(e.seq, seq)
      return { ...e, seq }
    }
    // Its own number is not kept: a view withdraws what it derived, and never a withdrawal.
    const replaces = e.replaces.flatMap((n) => delivered.get(n) ?? [])
    // A view's events arrive in the order it numbered them, so this is the old history and no more.
    if (endsHistory) delivered.clear()
    return { ...e, seq, replaces }
  }

  /** How many of `view`'s numbers are held. Diagnostic. */
  held(view: object): number {
    return this.#views.get(view)?.size ?? 0
  }
}
