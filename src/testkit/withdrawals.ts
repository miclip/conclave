/**
 * What a revision withdraws, resolved as a consumer resolves it: against everything that came
 * before it on the stream (#596).
 *
 * Looking a number up among the endings alone, or asking whether `replaces` includes the one
 * expected, passes when the same number also names a message, and when others are named beside it.
 */

import { strict as assert } from 'node:assert'
import type { AgentEvent, RevisionEvent } from '../contract/session.ts'

/** The stream as `seq type`, for reading a failure. */
export const streamOf = (events: readonly AgentEvent[]): string[] =>
  events.map((e) => {
    const more = e.type === 'revision' ? ` ${e.reason} replaces ${e.replaces}` : e.type === 'message' ? ` ${e.text.trim()}` : ''
    return `${e.seq} ${e.type}${more}${e.replay ? ' (replay)' : ''}`
  })

/** For each number `revision` names, every earlier event that carries it. One each is right. */
export function selectedBy(events: readonly AgentEvent[], revision: RevisionEvent): AgentEvent[][] {
  const at = events.indexOf(revision)
  assert.ok(at >= 0, 'the revision must be on the stream it is resolved against')
  const earlier = events.slice(0, at)
  return revision.replaces.map((n) => earlier.filter((e) => e.seq === n))
}

/** The one revision that withdraws `target`, which must select it once and nothing else. */
export function assertWithdraws(events: readonly AgentEvent[], target: AgentEvent, message: string): RevisionEvent {
  const stream = streamOf(events).join(' | ')
  const naming = events.filter(
    (e): e is RevisionEvent => e.type === 'revision' && selectedBy(events, e).some((found) => found.includes(target)),
  )
  assert.equal(naming.length, 1, `${message}: withdrawn by ${naming.length} revisions: ${stream}`)
  assert.deepEqual(
    selectedBy(events, naming[0]!).map(streamOf),
    [streamOf([target])],
    `${message}, and nothing with it: ${stream}`,
  )
  return naming[0]!
}

/** What a transcript can be the source of, and so what rewriting one can withdraw. */
const FROM_A_TRANSCRIPT: readonly AgentEvent['type'][] = ['message', 'thinking', 'tool_use']

/**
 * The outcome left standing for each turn, folded as an ordinary consumer would fold it.
 *
 * Needs the stream from its first event, or what a revision names may not be in it.
 */
export function standingOutcomes(events: readonly AgentEvent[]): Map<string, string> {
  const stream = streamOf(events).join(' | ')
  const withdrawn = new Set<AgentEvent>()
  for (const e of events) {
    if (e.type !== 'revision') continue
    const targets = selectedBy(events, e).map((found, i) => {
      assert.equal(found.length, 1, `${e.replaces[i]} names ${found.length} earlier events: ${stream}`)
      return found[0]!
    })
    if (e.reason === 'late_signal') {
      assert.deepEqual(targets.map((x) => x.type), ['turn_end'], `a late signal withdraws one ending: ${stream}`)
    } else {
      const others = targets.filter((x) => !FROM_A_TRANSCRIPT.includes(x.type))
      assert.deepEqual(streamOf(others), [], `a ${e.reason} withdraws only what was read: ${stream}`)
    }
    for (const x of targets) withdrawn.add(x)
  }
  const standing = new Map<string, string>()
  for (const e of events) {
    if (e.type === 'turn_end' && !withdrawn.has(e) && e.turnKey) standing.set(String(e.turnKey), e.verdict.outcome)
  }
  return standing
}
