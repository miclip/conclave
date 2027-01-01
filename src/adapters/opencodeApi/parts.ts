/**
 * What each streamed delta of a turn or a command is, and the ones that cannot be told yet (#609).
 *
 * A delta names its part and its message and says what neither is. The part's type comes in
 * `message.part.updated`, and the prompt a message answers in `message.updated`. On 1.18.27 both
 * came first, for all 176 deltas recorded. Nothing promises it, so a delta ahead of either is held:
 * showing it on a guess is how reasoning reached the other participant, and dropping it on a guess
 * would lose a reply.
 *
 * Text that is known waits behind text that is not, because a reply put out of order cannot be put
 * back. Giving up on what is unknown is what lets it go, so it is late at worst and never lost.
 */

import { meaningOf } from './translate.ts'

/** Most text that may be held, in characters. */
export const HELD_CHARS = 64 * 1024
/** Most separate runs of text that may be held. Consecutive deltas of one part are one run. */
export const HELD_RUNS = 1024

export interface PartRef {
  messageId: string
  partId: string
}

/** Something that was produced. Reasoning carries nothing, so nothing downstream can show it. */
export type Said = { kind: 'text'; part: string; text: string } | { kind: 'reasoning' }

/** Whether a message is the one being streamed for. `undefined` when nothing has said. */
export type IsOurs = (messageId: string) => boolean | undefined

interface Run extends PartRef {
  text: string
}

const keyOf = ({ messageId, partId }: PartRef): string => `${messageId} ${partId}`

export class StreamedParts {
  #types = new Map<string, string>()
  /** Parts some of whose text was thrown away. The rest of one would pass for the whole. */
  #abandoned = new Set<string>()
  #held: Run[] = []
  #chars = 0

  announce(part: PartRef, type: string): void {
    this.#types.set(keyOf(part), type)
  }

  add(part: PartRef, text: string): void {
    const last = this.#held.at(-1)
    if (last && keyOf(last) === keyOf(part)) last.text += text
    else this.#held.push({ ...part, text })
    this.#chars += text.length
  }

  get overfull(): boolean {
    return this.#chars > HELD_CHARS || this.#held.length > HELD_RUNS
  }

  /** Whether anything is held that nothing has identified. */
  unidentified(isOurs: IsOurs): boolean {
    return this.#held.some((run) => this.#identify(run, isOurs) === 'unknown')
  }

  /** Take what can now be told, in order, leaving the first unknown run and the text after it. */
  take(isOurs: IsOurs): Said[] {
    const said: Said[] = []
    const held: Run[] = []
    for (const run of this.#held) {
      const what = this.#identify(run, isOurs)
      if (what === 'neither') continue
      // Carries nothing, so it has no place to keep and need not wait.
      if (what === 'reasoning') said.push({ kind: 'reasoning' })
      else if (what === 'text' && held.length === 0) said.push({ kind: 'text', part: keyOf(run), text: run.text })
      else held.push(run)
    }
    this.#held = held
    this.#chars = held.reduce((n, run) => n + run.text.length, 0)
    return said
  }

  /** Throw away what is still unknown, and take everything that was waiting behind it. */
  giveUp(isOurs: IsOurs): { said: Said[]; lost: boolean } {
    const unknown = this.#held.filter((run) => this.#identify(run, isOurs) === 'unknown')
    for (const run of unknown) this.#abandoned.add(keyOf(run))
    return { said: this.take(isOurs), lost: unknown.length > 0 }
  }

  clear(): void {
    this.#types.clear()
    this.#abandoned.clear()
    this.#held = []
    this.#chars = 0
  }

  #identify(run: Run, isOurs: IsOurs): 'text' | 'reasoning' | 'neither' | 'unknown' {
    const ours = isOurs(run.messageId)
    if (ours === false || this.#abandoned.has(keyOf(run))) return 'neither'
    const what = meaningOf(this.#types.get(keyOf(run)))
    return ours === undefined && what !== 'neither' ? 'unknown' : what
  }
}
