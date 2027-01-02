/**
 * The mapping from OpenCode's wire events to conclave's, tested on its own.
 *
 * Both directions of error here are silent. An event misread as a turn boundary ends an exchange
 * before the seat has finished; one misread as child output holds the silence clock open on a
 * seat that has stopped. Neither throws, and neither shows up in a passing adapter test — which
 * is why this is tested at the function rather than through a running session.
 *
 * The fixtures are shapes a live server actually sent for one prompt (#217), not shapes invented
 * to make a mapping look right.
 */

import { strict as assert } from 'node:assert'
import test from 'node:test'
import { partCloses, partOpens } from './fakeServer.ts'
import type { ServerEvent } from './sse.ts'
import { finalText, isAbortError, isTransportLiveness, isTurnBoundary, sessionError, meaningOf, partOf, sessionOf, textDelta } from './translate.ts'

const delta = (text: string, sessionID = 'ses_ours'): ServerEvent => ({
  type: 'message.part.delta',
  properties: { sessionID, messageID: 'msg_1', partID: 'prt_1', field: 'text', delta: text },
})

test('a session event names the session it belongs to, however the payload spells it', () => {
  // One server holds many sessions and sends all of them down one stream. Getting this wrong
  // attributes another seat's turn to this one, which no later check would catch.
  assert.equal(sessionOf({ type: 'session.idle', properties: { sessionID: 'ses_a' } }), 'ses_a')
  assert.equal(sessionOf({ type: 'x', properties: { info: { sessionID: 'ses_b' } } }), 'ses_b')
  assert.equal(sessionOf({ type: 'server.heartbeat', properties: {} }), undefined, 'server events belong to no session')
})

test('a delta is what was ADDED, and names its session, message and part', () => {
  // Re-emitting the accumulated message on every delta would report a turn's output once per
  // delta, and the relay's narration would grow quadratically across a long turn.
  assert.equal(textDelta(delta('part')), 'part')
  assert.equal(sessionOf(delta('part', 'ses_theirs')), 'ses_theirs')
  assert.deepEqual(partOf(delta('part')), { messageId: 'msg_1', partId: 'prt_1' }, 'and no type: it never says')
})

test('#609 an update says what type its part is, and is not itself something said', () => {
  const update = partCloses({ sessionID: 'ses_ours', messageID: 'msg_1', partID: 'prt_1' }, 'reasoning', 'private') as ServerEvent
  assert.deepEqual(partOf(update), { messageId: 'msg_1', partId: 'prt_1', type: 'reasoning' })
  assert.equal(textDelta(update), undefined, 'its text repeats the deltas')
  assert.equal(partOf({ type: 'message.part.updated', properties: { part: { type: 'tool' } } }), undefined, 'one that names no part identifies none')
})

test('#612 only a text part that has been closed has a final text, and it may be empty', () => {
  const place = { sessionID: 'ses_1', messageID: 'msg_1', partID: 'prt_1' }
  const of = (e: unknown): string | undefined => finalText(e as ServerEvent)
  assert.equal(of(partCloses(place, 'text', 'Done.')), 'Done.')
  assert.equal(of(partCloses(place, 'text', '')), '')
  assert.equal(of(partCloses(place, 'reasoning', 'Hm.')), undefined)
  assert.equal(of(partOpens(place, 'text')), undefined)
})

test('#609 only a text part is the seat speaking, and a part nobody has announced is not one yet', () => {
  // A reasoning delta looks the same as a reply's, so showing one on a guess is how reasoning got out.
  assert.deepEqual(
    ['text', 'reasoning', 'tool', 'step-start', 'a-kind-nobody-has-seen', undefined].map(meaningOf),
    ['text', 'reasoning', 'neither', 'neither', 'neither', 'unknown'],
  )
})

test('an empty delta carries nothing and is not child output', () => {
  // A seat proves it is working by SAYING something. An empty part is the stream's bookkeeping,
  // and counting it would hold the silence clock open on a turn producing nothing.
  assert.equal(textDelta(delta('')), undefined)
})

test('session.idle is the turn boundary, and nothing else observed is', () => {
  assert.equal(isTurnBoundary({ type: 'session.idle' }), true)
  // EVERY other type the probed turn produced, and the server-scoped ones especially. A
  // heartbeat read as a boundary would end an exchange every few seconds — the seat would look
  // like it finished instantly, on every turn, and no assertion about a turn's CONTENT would
  // catch it. This list omitted the server events until a mutation walked through the gap.
  for (const t of [
    'message.part.delta',
    'message.part.updated',
    'message.updated',
    'session.status',
    'session.updated',
    'session.diff',
    'server.heartbeat',
    'server.connected',
    'plugin.added',
    'catalog.updated',
  ]) {
    assert.equal(isTurnBoundary({ type: t }), false, `${t} must not end a turn`)
  }
})

test('heartbeats are transport liveness, not seat activity', () => {
  // The distinction the pty adapters cannot draw: they infer liveness from the child process
  // existing. A heartbeat says the SERVER is alive and says nothing about whether the seat is
  // working, so it must never reach the silence clock as child output.
  assert.equal(isTransportLiveness({ type: 'server.heartbeat' }), true)
  assert.equal(isTransportLiveness({ type: 'server.connected' }), true)
  assert.equal(textDelta({ type: 'server.heartbeat' }), undefined, 'and it says nothing')
})

test('the server’s own housekeeping produces nothing', () => {
  // Most of the stream is not about the seat. Emitting something per frame would fill a run's
  // record with plugin loads and catalog updates.
  for (const t of ['plugin.added', 'catalog.updated', 'reference.updated', 'integration.updated', 'session.diff']) {
    assert.equal(textDelta({ type: t, properties: { sessionID: 'ses_ours', text: 'x' } }), undefined, `${t} must not become output`)
  }
})

test('an event whose names were never observed firing is not mapped', () => {
  // `session.execution.*`, `session.reasoning.*` and `session.tool.*` are in the bundle and did
  // NOT fire for the probed turn, so their payload shapes are unknown. Mapping them would be
  // reading a name as a behaviour — the mistake already made once on this agent (#215).
  for (const t of ['session.execution.succeeded', 'session.reasoning.delta', 'session.tool.progress']) {
    assert.equal(textDelta({ type: t, properties: { sessionID: 'ses_ours', delta: 'x' } }), undefined)
    assert.equal(isTurnBoundary({ type: t }), false, `${t} must not be treated as a boundary on the strength of its name`)
  }
})

test('#224 a session.error is read as the failure it is, in the server’s own words', () => {
  // The exact payload captured from opencode 1.18.27 when the account has the model disabled.
  // Written from the recording rather than from the schema, because the schema is what made the
  // first version of this file confident about events it had never seen.
  const captured = {
    id: 'evt_1',
    type: 'session.error',
    properties: {
      sessionID: 'ses_x',
      error: { name: 'APIError', data: { message: 'Model is disabled', statusCode: 401, isRetryable: false } },
    },
  }
  assert.equal(sessionError(captured), 'APIError: Model is disabled (401)')
})

test('#224 an error missing the fields the one capture had still says something true', () => {
  // Only one error has been seen. Every other failure shape is a guess, so the requirement is
  // that an unfamiliar one degrades to something unhelpful rather than to silence -- silence is
  // what made the turn read as completed in the first place.
  for (const props of [
    { sessionID: 'ses_x', error: { name: 'APIError', data: {} } },
    { sessionID: 'ses_x', error: {} },
    { sessionID: 'ses_x' },
    {},
  ]) {
    const out = sessionError({ id: 'e', type: 'session.error', properties: props })
    assert.ok(out !== undefined && out.length > 0, `still reports something: ${JSON.stringify(props)}`)
  }
})

test('#224 nothing but a session.error is read as one', () => {
  for (const type of ['session.idle', 'message.part.delta', 'server.heartbeat', 'session.status']) {
    assert.equal(sessionError({ id: 'e', type, properties: { sessionID: 'ses_x' } }), undefined, type)
  }
})

test('#597 only a session error named for an abort is one', () => {
  const error = { name: 'MessageAbortedError', data: { message: 'Aborted' } }
  assert.equal(isAbortError({ type: 'session.error', properties: { error } }), true)
  assert.equal(isAbortError({ type: 'session.error', properties: { error: { name: 'APIError' } } }), false)
  assert.equal(isAbortError({ type: 'session.updated', properties: { error } }), false)
})
