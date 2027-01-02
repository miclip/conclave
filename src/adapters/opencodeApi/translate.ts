/**
 * OpenCode's event vocabulary, mapped onto conclave's.
 *
 * SEPARATE FROM THE ADAPTER on purpose. The mapping is where a wire format meets a contract, and
 * it is the part most likely to be wrong in ways nothing notices: an event misread as a turn
 * boundary ends an exchange early, and one misread as child output holds a silence clock open on
 * a seat that has stopped. Both fail silently, which is the argument for testing the translation
 * on its own rather than through a running adapter.
 *
 * WHAT IS MAPPED IS WHAT WAS OBSERVED. A live server, one prompt, one turn (#217) produced
 * exactly: `server.connected`, `session.updated`, `message.updated`, `message.part.updated`,
 * `message.part.delta`, `session.status`, `session.diff`, `plugin.added`, `catalog.updated`,
 * `reference.updated`, `integration.updated`, `server.heartbeat`, `session.idle`.
 *
 * `session.error` was added later, from a SECOND capture: a turn asking for a disabled model
 * (#224). It fired where the first recording had no reason to, which is the argument for this
 * comment being a log of what has been seen rather than a claim about what exists.
 *
 * Names appear in the bundle that did NOT fire for that turn -- `session.execution.*`,
 * `session.reasoning.*`, `session.tool.*`. Nor did they for turns that reasoned and used tools
 * (#609): both arrive as PARTS, in `message.part.updated`. They are deliberately NOT mapped here. Reading a name as a behaviour is the mistake
 * this project already made once on this agent, and an unfired event is a guess about a payload
 * shape nobody has seen.
 */

import type { ServerEvent } from './sse.ts'

/**
 * Which session an event is about, or `undefined` when it does not say.
 *
 * ONE SERVER CAN HOLD MANY SESSIONS and sends all of their events down one `/event` stream, so
 * an adapter that ignored this would attribute another seat's turn to its own. Server-scoped
 * events -- `server.connected`, `server.heartbeat` -- name no session and are not session
 * events; they are about the transport.
 */
export function sessionOf(e: ServerEvent): string | undefined {
  const p = e.properties ?? {}
  for (const key of ['sessionID', 'sessionId', 'session_id']) {
    const v = p[key]
    if (typeof v === 'string') return v
  }
  const info = p['info']
  if (typeof info === 'object' && info !== null) {
    const id = (info as Record<string, unknown>)['id']
    const sid = (info as Record<string, unknown>)['sessionID']
    if (typeof sid === 'string') return sid
    if (typeof id === 'string') return id
  }
  return undefined
}

/** Whether this event says the transport is alive, independent of any turn. */
export function isTransportLiveness(e: ServerEvent): boolean {
  return e.type === 'server.heartbeat' || e.type === 'server.connected'
}

/**
 * Whether this event is a seat that is still WORKING, as opposed to one worth showing a reader.
 *
 * Two questions that were being answered by one predicate (#226). Only
 * `message.part.delta` becomes something to read, and the silence clock was once refreshed by
 * nothing else -- so a turn whose work is tool calls refreshed nothing. Captured on a tool-using turn: ten
 * `message.part.updated`, one `message.part.delta`. A seat spending twelve minutes inside a
 * single long tool call -- `npm test` on this repo is exactly that, and it is what runs are told
 * to use -- had no way to say it was alive, and `DEFAULT_IDLE_MS` would reach it.
 *
 * "Is this seat alive" is true of a tool call; "is this worth rendering" is not. Narration stays
 * as narrow as it was, because #219 is the bill for it being wider.
 *
 * DELIBERATELY NOT the whole session-scoped set. `session.idle` is an ending rather than work,
 * and the server-scoped events are the transport talking rather than the seat -- a heartbeat
 * keeping a wedged seat's clock alive is the exact failure the silence clock exists to catch.
 */
const SEAT_LIVENESS = new Set([
  // A part arriving: text, reasoning, or a tool call and its result. The one that matters.
  'message.part.updated',
  // A message beginning or being revised.
  'message.updated',
  // The server's own account of the session working, carrying `{status: {type: 'busy'}}`.
  'session.status',
  // The seat changed files, which is work by any reading.
  'session.diff',
])

export function isSeatLiveness(e: ServerEvent): boolean {
  return SEAT_LIVENESS.has(e.type)
}

/**
 * Whether this event means the seat finished the turn it was given.
 *
 * `session.idle` is the one observed terminal signal. It says the SESSION is idle rather than
 * "this turn succeeded", which is why the adapter grades the outcome from what it saw rather than
 * treating this as a verdict.
 *
 * It names no message, and there is not always one per prompt (#597, probed on 1.18.27). Two
 * prompts in one busy period share one. An abort sends one and usually a second, which can arrive
 * after the next prompt has been posted.
 */
export function isTurnBoundary(e: ServerEvent): boolean {
  return e.type === 'session.idle'
}

export interface MessageRef {
  id: string
  /** The prompt this replies to, when it is a reply. */
  parentId?: string | undefined
  /**
   * Set once it is complete: how it ended, in the server's word, or what went wrong.
   *
   * `tool-calls` is a step, with another message to follow. Anything else is the last of a reply.
   */
  finished?: { finish?: string | undefined; error?: string | undefined; aborted: boolean } | undefined
}

/**
 * The message an event is about.
 *
 * Only `message.updated` carries `parentID`. Parts and deltas name just the message, and
 * `session.*` events name neither.
 */
export function messageOf(e: ServerEvent): MessageRef | undefined {
  const p = e.properties ?? {}
  if (e.type !== 'message.updated') {
    const id = str(p['messageID']) ?? str(rec(p['part'])['messageID'])
    return id === undefined ? undefined : { id }
  }
  const info = rec(p['info'])
  const id = str(info['id'])
  if (id === undefined) return undefined
  const error = info['error']
  return {
    id,
    parentId: str(info['parentID']),
    ...(typeof rec(info['time'])['completed'] === 'number'
      ? {
          finished: {
            finish: str(info['finish']),
            error: error === undefined || error === null ? undefined : describeError(error),
            aborted: rec(error)['name'] === ABORTED,
          },
        }
      : {}),
  }
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
const rec = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {})

/** What 1.18.27 calls the error of a turn that was aborted, on the session and on the message. */
const ABORTED = 'MessageAbortedError'

/** Whether this is a turn being reported as aborted. */
export function isAbortError(e: ServerEvent): boolean {
  return e.type === 'session.error' && rec((e.properties ?? {})['error'])['name'] === ABORTED
}

/**
 * The failure this event reports, as a line worth putting in a verdict -- or `undefined`.
 *
 * `session.error` is emitted when the turn could not be done, and the server follows it with
 * `session.idle` like any other ending. That ordering is the whole hazard (#224): an adapter
 * that reads only the boundary sees a session go idle having produced nothing and calls the turn
 * `completed`, with `proven` confidence, on a 401.
 *
 * Observed payload, opencode 1.18.27, asking for a model the account has disabled:
 *
 *     session.error {"error":{"name":"APIError","data":{"message":"Model is disabled",
 *                    "statusCode":401,"isRetryable":false}}}
 *     session.idle
 *
 * Two others have been seen since, `UnknownError` and `MessageAbortedError`, both with a message
 * and no status. The shape is still read defensively: a translator that threw or returned nothing
 * for a field it did not find would restore the silence this exists to end. The fallback is the
 * event's own JSON -- unhelpful to read, but never a lie about what happened.
 */
export function sessionError(e: ServerEvent): string | undefined {
  if (e.type !== 'session.error') return undefined
  const err = (e.properties ?? {})['error']
  if (typeof err !== 'object' || err === null) return `session.error: ${JSON.stringify(e.properties ?? {})}`
  return describeError(err)
}

/** An error as the server reports it, on a session or on a message. */
function describeError(err: unknown): string {
  const data = rec(rec(err)['data'])
  const name = str(rec(err)['name']) ?? 'error'
  const message = str(data['message'])
  const status = typeof data['statusCode'] === 'number' ? data['statusCode'] : undefined
  if (message === undefined) return `session.error: ${name}: ${JSON.stringify(err)}`
  return status === undefined ? `${name}: ${message}` : `${name}: ${message} (${status})`
}

/** The part an event is about, with its type when the event is the one that says it. */
export function partOf(e: ServerEvent): { messageId: string; partId: string; type?: string | undefined } | undefined {
  const p = e.properties ?? {}
  if (e.type === 'message.part.delta') return { messageId: str(p['messageID']) ?? '', partId: str(p['partID']) ?? '' }
  if (e.type !== 'message.part.updated') return undefined
  const part = rec(p['part'])
  const [messageId, partId] = [str(part['messageID']), str(part['id'])]
  if (messageId === undefined || partId === undefined) return undefined
  return { messageId, partId, type: str(part['type']) }
}

/** The whole of a text part, when this event closes it. Empty when what it streamed was withdrawn. */
export function finalText(e: ServerEvent): string | undefined {
  if (e.type !== 'message.part.updated') return undefined
  const part = rec(rec(e.properties)['part'])
  return part['type'] === 'text' && typeof rec(part['time'])['end'] === 'number' ? str(part['text']) : undefined
}

/** What the deltas of a part of this type are. Only `text` is the seat speaking (#609). */
export function meaningOf(partType: string | undefined): 'text' | 'reasoning' | 'neither' | 'unknown' {
  if (partType === undefined) return 'unknown'
  return partType === 'text' || partType === 'reasoning' ? partType : 'neither'
}

/**
 * What this event adds to its part, if anything. NOT necessarily something the child said: a
 * reasoning delta is identical to a reply's, `field: "text"` included, and only the part's type
 * tells them apart (#609). See `meaningOf`.
 *
 * `message.part.delta` is the streaming form and the only one observed to carry incremental
 * text. Returning the DELTA rather than the accumulated message matters: a consumer that
 * re-emitted the whole message on every delta would report the turn's output N times, and the
 * relay's narration would grow quadratically in a long turn.
 */
export function textDelta(e: ServerEvent): string | undefined {
  if (e.type !== 'message.part.delta') return undefined
  const p = e.properties ?? {}
  for (const key of ['text', 'delta', 'content']) {
    const v = p[key]
    if (typeof v === 'string' && v !== '') return v
  }
  const part = p['part']
  if (typeof part === 'object' && part !== null) {
    const v = (part as Record<string, unknown>)['text']
    if (typeof v === 'string' && v !== '') return v
  }
  return undefined
}
