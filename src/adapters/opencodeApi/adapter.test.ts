/**
 * The adapter, against a real HTTP server that speaks OpenCode's protocol badly enough to be
 * useful.
 *
 * A REAL `node:http` server rather than a stubbed `fetch`, because the things worth testing here
 * are timing: a turn that ends because `session.idle` arrived, a stream that dies mid-turn, a
 * cancel that races the boundary. A stub answers instantly and in order, which is the one
 * condition a network never provides.
 *
 * The server is spawned by injecting `spawnFn`, so no OpenCode is needed. What that cannot cover
 * — that the real routes behave as documented — was probed against a live 1.18.27 server and is
 * recorded in the commit for it.
 */

import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import { createServer, type Server, type ServerResponse } from 'node:http'
import test from 'node:test'
import type { AgentEvent, TurnEndEvent } from '../../contract/session.ts'
import { activeTurn } from '../../outcomes/activeTurn.ts'
import { OpenCodeApiAdapter } from './adapter.ts'

/** A stand-in OpenCode server: sessions, prompts, and an SSE stream a test can push into. */
function fakeOpenCode(): {
  server: Server
  ready: Promise<number>
  push: (event: unknown) => void
  endStream: () => void
  posted: string[]
  /** What was POSTed, by path -- so a test can assert on a body and not merely on the call. */
  bodies: Array<{ path: string; body: string }>
  /** Set by a test to answer a POST itself. Returning true means it has, or never will. */
  hooks: { onPost?: (route: string, res: ServerResponse) => boolean }
} {
  const clients: Array<{ write: (s: string) => void; end: () => void }> = []
  const posted: string[] = []
  const bodies: Array<{ path: string; body: string }> = []
  const hooks: { onPost?: (route: string, res: ServerResponse) => boolean } = {}
  const server = createServer((req, res) => {
    const url = req.url ?? ''
    posted.push(`${req.method} ${url.split('?')[0]}`)
    if (url === '/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      clients.push({ write: (s) => res.write(s), end: () => res.end() })
      return
    }
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      if (req.method === 'POST') bodies.push({ path: url.split('?')[0] ?? '', body })
      if (req.method === 'POST' && hooks.onPost?.(url.split('/').at(-1) ?? '', res)) return
      if (url === '/session' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 'ses_fake' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(url.endsWith('/abort') ? 'true' : '')
    })
  })
  const ready = new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port))
  })
  return {
    server,
    ready,
    push: (event) => clients.forEach((c) => c.write(`data: ${JSON.stringify(event)}\n\n`)),
    endStream: () => clients.forEach((c) => c.end()),
    posted,
    bodies,
    hooks,
  }
}

/** A `spawnFn` that announces a port the adapter should connect to, and spawns nothing. */
function spawnAnnouncing(port: number): NonNullable<Parameters<typeof OpenCodeApiAdapter.start>[0]['spawnFn']> {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>
  child['stdout'] = new EventEmitter()
  child['stderr'] = new EventEmitter()
  child['exitCode'] = null
  child['signalCode'] = null
  // Leaves when told to, as a real server does. One that never exits costs every test the whole
  // of `stop`'s two-second grace.
  child['kill'] = () => {
    setImmediate(() => {
      child['exitCode'] = 0
      child.emit('exit', 0)
    })
    return true
  }
  setTimeout(() => (child['stdout'] as EventEmitter).emit('data', Buffer.from(`listening on http://127.0.0.1:${port}\n`)), 1)
  return (() => child) as unknown as NonNullable<Parameters<typeof OpenCodeApiAdapter.start>[0]['spawnFn']>
}

/**
 * `snapshot()` says of every turn what the ending still standing on `events()` says (#598).
 *
 * Asked at the end of every test here, so it holds over each way this file ends a turn.
 */
async function agrees(adapter: OpenCodeApiAdapter, seen: AgentEvent[]): Promise<void> {
  const withdrawn = new Set(seen.flatMap((e) => (e.type === 'revision' ? e.replaces : [])))
  const streamed = seen.flatMap((e) => {
    if (e.type !== 'turn_start') return []
    const standing = seen.filter((x) => x.type === 'turn_end' && x.turnKey === e.turnKey && !withdrawn.has(x.seq))
    assert.ok(standing.length <= 1, `${e.turnKey} has ${standing.length} endings standing`)
    const verdict = (standing[0] as TurnEndEvent | undefined)?.verdict
    return [{ key: e.turnKey, state: verdict?.outcome ?? 'in_progress', confidence: verdict?.confidence, provenance: verdict?.provenance }]
  })
  const { turns } = await adapter.snapshot()
  assert.deepEqual(
    turns.map(({ key, state, confidence, provenance }) => ({ key, state, confidence, provenance })),
    streamed,
    'snapshot() and events() agree',
  )
}

async function seat(
  extra: Partial<Parameters<typeof OpenCodeApiAdapter.start>[0]> = {},
): Promise<{ adapter: OpenCodeApiAdapter; fake: ReturnType<typeof fakeOpenCode>; seen: AgentEvent[]; stop: () => Promise<void> }> {
  const fake = fakeOpenCode()
  const port = await fake.ready
  const adapter = await OpenCodeApiAdapter.start({ cwd: '/tmp', role: 'implementer', spawnFn: spawnAnnouncing(port), ...extra })
  const seen: AgentEvent[] = []
  const reading = (async () => {
    for await (const e of adapter.events()) seen.push(e)
  })()
  return {
    adapter,
    fake,
    seen,
    stop: async () => {
      await adapter.close('graceful')
      await reading
      try {
        await agrees(adapter, seen)
      } finally {
        // Closed even when that fails, or the file never exits and the failure is never reported.
        // A request a test left hanging would otherwise hold the server open for good.
        fake.server.closeAllConnections()
        await new Promise<void>((r) => fake.server.close(() => r()))
      }
    },
  }
}

const settle = (ms = 60): Promise<void> => new Promise((r) => setTimeout(r, ms))
/** Longer than the adapter's coalescing interval, so a flushed message has landed (#219). */
const FLUSH_SETTLE_MS = 400

test('a turn ends when the server says the session is idle, not when a process exits', async () => {
  // The property the run-per-turn adapter cannot have. `session.idle` is the server stating that
  // this session stopped working; process exit is an inference about a turn from the death of
  // the thing that ran it.
  const { adapter, fake, seen, stop } = await seat()
  try {
    const key = await adapter.send('do the thing', { kind: 'orchestrator' })
    await settle()
    assert.ok(seen.some((e) => e.type === 'turn_start'), 'the turn is announced when it is sent')
    assert.ok(!seen.some((e) => e.type === 'turn_end'), 'and does not end before the server says so')

    fake.push({ id: 'evt_1', type: 'session.idle', properties: { sessionID: 'ses_fake' } })
    await settle()

    const end = seen.find((e) => e.type === 'turn_end') as TurnEndEvent | undefined
    assert.equal(end?.turnKey, key)
    assert.equal(end?.verdict.outcome, 'completed')
    assert.equal(end?.verdict.confidence, 'proven', 'the server said so; this is not an inference')
  } finally {
    await stop()
  }
})

test('streamed text is child output while the turn is still open', async () => {
  // Within-turn activity, which the run-per-turn seat has none of — the reason
  // `RUN_PER_TURN_DEADLINES` gives it no silence clock at all.
  const { adapter, fake, seen, stop } = await seat()
  try {
    await adapter.send('write something', { kind: 'orchestrator' })
    fake.push({ type: 'message.part.delta', properties: { sessionID: 'ses_fake', text: 'partial' } })
    // PAST THE FLUSH INTERVAL. Deltas are coalesced (#219) -- a token at a time is not narration
    // a human can read -- so text appears one flush later rather than one event later.
    await settle(FLUSH_SETTLE_MS)
    const msg = seen.find((e) => e.type === 'message')
    assert.equal(msg && 'text' in msg ? msg.text : undefined, 'partial')
    assert.ok(!seen.some((e) => e.type === 'turn_end'), 'output is not an ending')
  } finally {
    await stop()
  }
})

test('another session’s idle does not end this seat’s turn', async () => {
  // One server, many sessions, one stream. Ending a turn on someone else's boundary would be
  // invisible: the turn would simply finish early and the seat would look fast.
  const { adapter, fake, seen, stop } = await seat()
  try {
    await adapter.send('mine', { kind: 'orchestrator' })
    fake.push({ type: 'session.idle', properties: { sessionID: 'ses_someone_else' } })
    await settle()
    assert.ok(!seen.some((e) => e.type === 'turn_end'), 'a stranger’s boundary is not ours')
  } finally {
    await stop()
  }
})

test('a stream that dies mid-turn leaves the turn unresolved, and says so', async () => {
  // #146's rule: a verdict nobody observed must not be invented. The turn may well have finished
  // after we stopped listening, so `transport_lost` and `uncertain` are the honest pair.
  const { adapter, fake, seen, stop } = await seat()
  try {
    await adapter.send('long one', { kind: 'orchestrator' })
    await settle()
    fake.endStream()
    await settle(150)
    const end = seen.find((e) => e.type === 'turn_end') as TurnEndEvent | undefined
    assert.equal(end?.verdict.outcome, 'transport_lost')
    assert.equal(end?.verdict.confidence, 'uncertain')
    assert.equal(end?.synthesized, true, 'nothing observed this ending')
  } finally {
    await stop()
  }
})

test('a command is a POST, and does not open a turn', async () => {
  // The whole of #215, and the difference from every other adapter: nothing is typed, so nothing
  // echoes, so a command cannot be mistaken for a prompt (#207, #216).
  const { adapter, fake, seen, stop } = await seat()
  try {
    await adapter.submitRaw('/compact')
    await settle()
    assert.ok(fake.posted.includes('POST /session/ses_fake/command'), `saw ${JSON.stringify(fake.posted)}`)
    assert.ok(!seen.some((e) => e.type === 'turn_start'), 'a command is not work')
  } finally {
    await stop()
  }
})

test('cancel stops the turn without killing anything, and the verdict says who ended it', async () => {
  const { adapter, fake, seen, stop } = await seat()
  try {
    await adapter.send('long one', { kind: 'orchestrator' })
    const key = await adapter.cancel()
    assert.ok(key, 'the cancelled turn is named')
    assert.ok(fake.posted.includes('POST /session/ses_fake/abort'))

    // The server still reports idle afterwards; the turn is cancelled rather than completed
    // because this adapter asked for it, which is what `cancellationAttributable` means.
    fake.push({ type: 'session.idle', properties: { sessionID: 'ses_fake' } })
    await settle()
    const end = seen.find((e) => e.type === 'turn_end') as TurnEndEvent | undefined
    assert.equal(end?.verdict.outcome, 'cancelled')
  } finally {
    await stop()
  }
})

test('#220 a turn that goes silent is ended by the clock, not left open forever', async () => {
  // THE 72-MINUTE HANG. The first run to seat this adapter sent a prompt, the seat produced
  // nothing -- no output, no error, not one event -- and the turn stayed open indefinitely
  // because the adapter declared two deadline clocks and armed neither.
  //
  // Nothing else can catch this. There is no process to notice exiting, and the server emits
  // nothing at all when it stalls, so a clock is the only instrument that applies.
  const fake = fakeOpenCode()
  const port = await fake.ready
  const adapter = await OpenCodeApiAdapter.start({
    cwd: '/tmp',
    role: 'implementer',
    spawnFn: spawnAnnouncing(port),
    // Milliseconds, so the deadline is reachable in a test. Production is 135 minutes.
    watchdogMs: 120,
    idleMs: 120,
  })
  const seen: AgentEvent[] = []
  const reading = (async () => {
    for await (const e of adapter.events()) seen.push(e)
  })()
  try {
    await adapter.send('a prompt this seat will never answer', { kind: 'orchestrator' })
    // Nothing pushed: the server accepts the prompt and says nothing, which is what happened.
    await settle(400)

    const end = seen.find((e) => e.type === 'turn_end') as TurnEndEvent | undefined
    assert.ok(end, 'a silent turn must still end, or the run can never reach a boundary')
    assert.equal(end?.synthesized, true, 'nothing from the child said this; the clock did')
    assert.equal(end?.verdict.confidence, 'uncertain', 'a deadline is not proof the seat stopped')
  } finally {
    await adapter.close('graceful')
    await reading
    await new Promise<void>((r) => fake.server.close(() => r()))
  }
})

// NOT TESTED HERE, and stated rather than faked: that streamed output pushes the silence
// deadline out. A test was written for it and REMOVED, because it passed with the activity
// record deleted -- the clock never fired inside its window either way, so it asserted nothing
// while looking like a guard. Two mutations proved that: removing `touch` and removing
// `lastActivityAt` both left it green.
//
// The mechanism is shared with the pty adapters -- the watchdog reads `lastActivityAt` and this
// adapter sets it on every child event -- and `watchdog.test.ts` covers the clock itself. What is
// missing is an adapter-level test that the wiring between them is connected, and that is worth
// having: the whole of #220 was wiring that was never connected.

test('a second prompt into a working session is refused rather than queued', async () => {
  // The server would take it: it answers 204 and folds the prompt into the work in hand, so the
  // refusal has to be made here (#597).
  const { adapter, stop } = await seat()
  try {
    await adapter.send('first', { kind: 'orchestrator' })
    await assert.rejects(() => adapter.send('second', { kind: 'orchestrator' }), /already in flight/)
  } finally {
    await stop()
  }
})

test('#221 args that cannot reach a server seat are stated at startup, in the operator\u2019s own spelling', async () => {
  // Half of #221 is that the un-deliverable ones are SAID. A notice that merely summarised them
  // ("some launch args were ignored") would leave the operator to guess which, so the assertion
  // is on the exact flags they typed appearing in the text.
  const dropped = ['--dangerously-skip-permissions', '--log-level', 'DEBUG']
  const { adapter, stop } = await seat({ ignoredArgs: dropped })
  try {
    const notice = (adapter.startupNotices ?? []).join('\n')
    for (const arg of dropped) assert.ok(notice.includes(arg), `the notice names ${arg}: ${notice}`)
    assert.ok(/#221/.test(notice), 'and points at why, so the reason outlives this conversation')
  } finally {
    await stop()
  }
})

test('#221 a seat given nothing to drop starts without a notice', async () => {
  // The quiet default matters: a notice on every run is a notice nobody reads.
  const { adapter, stop } = await seat()
  try {
    assert.equal(adapter.startupNotices, undefined)
  } finally {
    await stop()
  }
})

test('#221 the seat\u2019s model travels with every prompt, not only the first', async () => {
  // A server outlives the turn, so there is no launch to carry the model -- it has to ride each
  // prompt. A model that reached only the opening turn would be the same silent drop #221 is
  // about, one turn later.
  const { adapter, fake, stop } = await seat({ model: 'anthropic/claude-sonnet-4-5' })
  try {
    await adapter.send('first', { kind: 'orchestrator' })
    fake.push({ type: 'session.idle', properties: { sessionID: 'ses_fake' } })
    await settle()
    await adapter.send('second', { kind: 'orchestrator' })
    await settle()
    const prompts = fake.bodies.filter((b) => b.path.endsWith('/prompt_async'))
    assert.equal(prompts.length, 2, `two prompts were posted: ${fake.posted.join(' | ')}`)
    for (const p of prompts) {
      assert.deepEqual(JSON.parse(p.body).model, { providerID: 'anthropic', modelID: 'claude-sonnet-4-5' })
    }
  } finally {
    await stop()
  }
})

test('#224 a turn the server said failed is not graded completed', async () => {
  // THE DEFECT, in the order the wire produced it: an error, then the ordinary idle. Reading
  // only the boundary put `completed` / `proven` -- the strongest grade there is -- on a 401,
  // and the operator saw an empty report and nothing else.
  const { adapter, fake, seen, stop } = await seat()
  try {
    await adapter.send('use a model this account cannot have', { kind: 'orchestrator' })
    fake.push({
      type: 'session.error',
      properties: {
        sessionID: 'ses_fake',
        error: { name: 'APIError', data: { message: 'Model is disabled', statusCode: 401 } },
      },
    })
    fake.push({ type: 'session.idle', properties: { sessionID: 'ses_fake' } })
    await settle()

    const end = seen.find((e) => e.type === 'turn_end') as TurnEndEvent | undefined
    assert.ok(end, 'the turn still ends -- the boundary is what closes it')
    assert.equal(end.verdict.outcome, 'unknown_abnormal_end')
    assert.match(
      JSON.stringify(end.verdict.provenance),
      /Model is disabled/,
      `the server's own words survive into the verdict: ${JSON.stringify(end.verdict)}`,
    )
  } finally {
    await stop()
  }
})

test('#224 the operator hears the failure while the run is still going, not only in the report', async () => {
  // A disabled model or an expired key is fixable DURING a run, but only by someone who is told.
  // Not fatal: the stream is healthy and the seat can take another prompt.
  const { adapter, fake, seen, stop } = await seat()
  try {
    await adapter.send('anything', { kind: 'orchestrator' })
    fake.push({
      type: 'session.error',
      properties: { sessionID: 'ses_fake', error: { name: 'APIError', data: { message: 'Model is disabled', statusCode: 401 } } },
    })
    await settle()
    const err = seen.find((e) => e.type === 'error')
    assert.ok(err, `an error event reaches the run: ${JSON.stringify(seen.map((e) => e.type))}`)
    assert.equal('fatal' in err ? err.fatal : undefined, false, 'one bad turn does not retire the session')
  } finally {
    await stop()
  }
})

test('#224 a stranger’s failure does not condemn this seat’s turn', async () => {
  // One server, many sessions, one stream. The boundary check already filters by session and
  // this has to as well, or a second seat's bad model name grades our good turn as failed.
  const { adapter, fake, seen, stop } = await seat()
  try {
    await adapter.send('mine', { kind: 'orchestrator' })
    fake.push({
      type: 'session.error',
      properties: { sessionID: 'ses_someone_else', error: { name: 'APIError', data: { message: 'not ours', statusCode: 401 } } },
    })
    fake.push({ type: 'session.idle', properties: { sessionID: 'ses_fake' } })
    await settle()
    const end = seen.find((e) => e.type === 'turn_end') as TurnEndEvent | undefined
    assert.equal(end?.verdict.outcome, 'completed', 'our turn is judged on our own session’s events')
  } finally {
    await stop()
  }
})

test('#224 a turn nothing went wrong in is still completed and proven', async () => {
  // The change must not make every quiet turn suspicious. `session.idle` with no error before it
  // is the ordinary ending and keeps the grade it had.
  const { adapter, fake, seen, stop } = await seat()
  try {
    await adapter.send('fine', { kind: 'orchestrator' })
    fake.push({ type: 'session.idle', properties: { sessionID: 'ses_fake' } })
    await settle()
    const end = seen.find((e) => e.type === 'turn_end') as TurnEndEvent | undefined
    assert.equal(end?.verdict.outcome, 'completed')
    assert.equal(end?.verdict.confidence, 'proven')
  } finally {
    await stop()
  }
})

test('#226 a turn working inside a tool is not killed by the silence clock', async () => {
  // THE DEFECT, as the clock sees it. `translate` returns an event only for
  // `message.part.delta`, and the silence clock was refreshed only where it returned one -- so a
  // turn spent inside a long tool call refreshed nothing. Captured on a real tool-using turn:
  // ten `message.part.updated`, one delta. `npm test` on this repo is minutes, and it is what
  // runs are told to check with.
  //
  // Asserted through the CLOCK rather than through a field, because the field is not the
  // promise: what a seat needs is not to be killed while it is working.
  const { adapter, fake, seen, stop } = await seat({ idleMs: 300, watchdogMs: 60_000 })
  try {
    await adapter.send('run the checks', { kind: 'orchestrator' })
    // Four tool parts across well over one idle period. Nothing a reader would want to see.
    for (let i = 0; i < 4; i++) {
      fake.push({
        type: 'message.part.updated',
        properties: { sessionID: 'ses_fake', part: { type: 'tool', tool: 'bash', state: { status: 'running' } } },
      })
      await settle(150)
    }
    assert.ok(!seen.some((e) => e.type === 'turn_end'), 'a working turn survives its own quiet')
    assert.ok(!seen.some((e) => e.type === 'message'), 'and none of it was rendered (#219)')
  } finally {
    await stop()
  }
})

test('#226 a turn that is genuinely silent is still killed', async () => {
  // The other half, and the one that makes the test above mean something: widening liveness must
  // not retire the clock. Same timings, no events at all.
  const { adapter, seen, stop } = await seat({ idleMs: 300, watchdogMs: 60_000 })
  try {
    await adapter.send('a prompt this seat will never answer', { kind: 'orchestrator' })
    await settle(900)
    assert.ok(seen.some((e) => e.type === 'turn_end'), 'silence still reaches a verdict')
  } finally {
    await stop()
  }
})

test('#226 a heartbeat does not keep a wedged seat alive, because it names no session', async () => {
  // A transport that keeps talking while the seat is stuck is exactly what the silence clock
  // exists to catch.
  //
  // WHAT ACTUALLY GUARDS THIS is the session filter, not the liveness set, and the distinction
  // is worth writing down because a mutation found it: adding `server.heartbeat` to the set left
  // this test green. Server-scoped events name no session, `sessionOf` returns undefined, and
  // the `=== this.sessionId` check excludes them however the set is spelled. The set is the
  // second line here, not the first.
  const { adapter, fake, seen, stop } = await seat({ idleMs: 300, watchdogMs: 60_000 })
  try {
    await adapter.send('go', { kind: 'orchestrator' })
    for (let i = 0; i < 4; i++) {
      fake.push({ type: 'server.heartbeat', properties: {} })
      fake.push({ type: 'plugin.added', properties: { id: 'anthropic' } })
      await settle(150)
    }
    assert.ok(seen.some((e) => e.type === 'turn_end'), 'housekeeping is not the seat working')
  } finally {
    await stop()
  }
})

test('#226 a session-scoped event that is not work does not refresh the clock either', async () => {
  // THIS is what pins the liveness set. `session.updated` carries our own sessionID, so it
  // passes the session filter and only membership decides -- which is what makes a mutation
  // that widens the set fail here rather than nowhere.
  const { adapter, fake, seen, stop } = await seat({ idleMs: 300, watchdogMs: 60_000 })
  try {
    await adapter.send('go', { kind: 'orchestrator' })
    for (let i = 0; i < 4; i++) {
      fake.push({ type: 'session.updated', properties: { sessionID: 'ses_fake', info: { id: 'ses_fake' } } })
      await settle(150)
    }
    assert.ok(seen.some((e) => e.type === 'turn_end'), 'metadata changing is not the seat working')
  } finally {
    await stop()
  }
})

test('#226 another seat’s tool work does not keep this seat alive', async () => {
  // One server, many sessions, one stream -- the same filter every other rule here needs.
  const { adapter, fake, seen, stop } = await seat({ idleMs: 300, watchdogMs: 60_000 })
  try {
    await adapter.send('mine', { kind: 'orchestrator' })
    for (let i = 0; i < 4; i++) {
      fake.push({
        type: 'message.part.updated',
        properties: { sessionID: 'ses_someone_else', part: { type: 'tool' } },
      })
      await settle(150)
    }
    assert.ok(seen.some((e) => e.type === 'turn_end'), 'not ours, not our liveness')
  } finally {
    await stop()
  }
})

test('#597 a deadline leaves the transport open, so the next prompt is refused rather than credited with the old turn’s idle', async (t) => {
  // The child is a server, and a clock firing here stops nothing there. Probed on 1.18.27: a
  // prompt sent to a busy session answers 204 and is folded into the same busy period, and
  // `session.idle` names only the session -- so once a second turn exists, nothing on the idle
  // says whose work it ended.
  const { adapter, fake, seen, stop } = await seat({ idleMs: 300, watchdogMs: 60_000 })
  try {
    const first = await adapter.send('one', { kind: 'orchestrator' })
    const giveUp = Date.now() + 5_000
    while (!seen.some((e) => e.type === 'turn_end') && Date.now() < giveUp) await settle(20)
    const deadline = seen.find((e) => e.type === 'turn_end') as TurnEndEvent | undefined
    assert.ok(deadline, 'precondition: the silence clock ended the first turn')
    assert.equal(deadline.turnKey, first)
    assert.equal(deadline.verdict.outcome, 'timed_out')

    // CAPTURED, not asserted yet: the idle has to land before anything throws, or the failure
    // would show a send accepted and not what accepting it cost.
    const second = await adapter.send('two', { kind: 'orchestrator' }).then(
      () => 'accepted',
      () => 'refused',
    )
    fake.push({ type: 'session.idle', properties: { sessionID: 'ses_fake' } })
    await settle()

    const turns = seen.flatMap((e) => {
      if (e.type !== 'turn_start') return []
      const end = seen.find((x) => x.type === 'turn_end' && x.turnKey === e.turnKey) as TurnEndEvent | undefined
      return [{
        prompt: e.prompt,
        outcome: end?.verdict.outcome,
        confidence: end?.verdict.confidence,
        transportOpen: end?.transportOpen,
      }]
    })
    t.diagnostic(`second send ${second}; turns ${JSON.stringify(turns.map((r) => ({ ...r, transportOpen: r.transportOpen ?? 'absent' })))}`)

    // ONE comparison, so a failure reports all three facts instead of stopping at the first.
    assert.deepEqual(
      {
        deadlineTransportOpen: deadline.transportOpen,
        second,
        prompts: turns.map((r) => r.prompt),
        posted: fake.posted.filter((p) => p.endsWith('/prompt_async')).length,
      },
      { deadlineTransportOpen: true, second: 'refused', prompts: ['one'], posted: 1 },
    )
  } finally {
    await stop()
  }
})

// --- #597: a turn whose ending has been reported while the server may still be working -----------

const SEND = { kind: 'orchestrator' } as const
const GO_QUIET = { idleMs: 300, watchdogMs: 60_000 }
const event = (type: string, properties: Record<string, unknown> = {}) => ({
  type,
  properties: { sessionID: 'ses_fake', ...properties },
})
const IDLE = [event('session.status', { status: { type: 'idle' } }), event('session.idle')]
const ABORTED = { name: 'MessageAbortedError', data: { message: 'Aborted' } }

type Seat = Awaited<ReturnType<typeof seat>>

const pushAll = (fake: Seat['fake'], events: unknown[]): void => events.forEach((e) => fake.push(e))

/** The user message the nth prompt became. The server takes our `messageID` if we give it one. */
function promptId(fake: Seat['fake'], n: number): string {
  const sent = fake.bodies.filter((b) => b.path.endsWith('/prompt_async'))[n]
  assert.ok(sent, `precondition: prompt ${n} was posted`)
  return (JSON.parse(sent.body) as { messageID?: string }).messageID ?? `msg_user_${n}`
}

/** What 1.18.27 sends for prompt `n`, in its order: taken up, then answered. */
const takenUp = (fake: Seat['fake'], n: number): unknown[] => [
  event('message.updated', { info: { id: promptId(fake, n), sessionID: 'ses_fake', role: 'user' } }),
  event('session.status', { status: { type: 'busy' } }),
  event('message.updated', { info: { id: `msg_reply_${n}`, sessionID: 'ses_fake', role: 'assistant', parentID: promptId(fake, n) } }),
]
const says = (n: number, delta: string): unknown =>
  event('message.part.delta', { messageID: `msg_reply_${n}`, partID: `prt_${n}`, field: 'text', delta })
const finished = (fake: Seat['fake'], n: number, error?: unknown): unknown =>
  event('message.updated', {
    info: {
      id: `msg_reply_${n}`, sessionID: 'ses_fake', role: 'assistant', parentID: promptId(fake, n),
      time: { created: 1, completed: 2 }, ...(error ? { error } : { finish: 'stop' }),
    },
  })
const answered = (fake: Seat['fake'], n: number, text: string): unknown[] => [
  ...takenUp(fake, n), says(n, text), finished(fake, n), ...IDLE,
]

/** One turn's endings and withdrawals, in order. A revision naming no one ending is spelled out. */
function endings(seen: AgentEvent[], key: unknown): string[] {
  const all = seen.filter((e): e is TurnEndEvent => e.type === 'turn_end')
  const ends = all.filter((e) => e.turnKey === key)
  return seen.flatMap((e) => {
    if (e.type === 'turn_end' && e.turnKey === key) {
      return [`${e.verdict.outcome}/${e.verdict.confidence}${e.transportOpen ? ' open' : ''}`]
    }
    if (e.type !== 'revision') return []
    const [seq, ...more] = e.replaces
    const target = more.length === 0 ? all.find((x) => x.seq === seq) : undefined
    if (!target) return [`revision of ${JSON.stringify(e.replaces)}`]
    return target.turnKey === key ? [`withdraws ${ends.indexOf(target)}`] : []
  })
}

const turnKeys = (seen: AgentEvent[]) => seen.flatMap((e) => (e.type === 'turn_start' ? [e.turnKey] : []))
const snapshotOf = async ({ adapter }: Seat): Promise<string[]> =>
  (await adapter.snapshot()).turns.map((t) => `${t.state}/${t.confidence}`)
const trySend = ({ adapter }: Seat, text: string): Promise<string> =>
  adapter.send(text, SEND).then(() => 'accepted', () => 'refused')

async function until(what: string, done: () => boolean, ms = 5_000): Promise<void> {
  const giveUp = Date.now() + ms
  while (!done()) {
    assert.ok(Date.now() < giveUp, `gave up waiting for ${what}`)
    await settle(10)
  }
}

/** Runs `body` over a seat and always tears it down. */
async function withSeat(opts: Parameters<typeof seat>[0], body: (s: Seat) => Promise<void>): Promise<void> {
  const s = await seat(opts)
  try {
    await body(s)
  } finally {
    await s.stop()
  }
}

/** A seat whose first turn a deadline has just ended. Does not assert it is open: the tests do. */
async function pastDeadline(body: (s: Seat, key: unknown) => Promise<void>, opts = GO_QUIET): Promise<void> {
  await withSeat(opts, async (s) => {
    const key = await s.adapter.send('one', SEND)
    await until('the deadline', () => endings(s.seen, key).length > 0)
    await body(s, key)
  })
}

const OPEN = 'timed_out/uncertain open'

for (const [clock, opts] of [
  ['silence', GO_QUIET],
  ['absolute', { idleMs: 60_000, watchdogMs: 300 }],
] as const) {
  test(`#597 the ${clock} deadline leaves the turn open to every reader`, async () => {
    await pastDeadline(async (s, key) => {
      const active = activeTurn(s.seen)
      assert.deepEqual(
        { endings: endings(s.seen, key), active: active?.turnKey, timedOut: active?.timedOut !== undefined, snapshot: await snapshotOf(s) },
        { endings: [OPEN], active: key, timedOut: true, snapshot: ['timed_out/uncertain'] },
      )
    }, opts)
  })
}

test('#597 text and tools after a deadline belong to that turn, and do not end or close it', async () => {
  await pastDeadline(async (s, key) => {
    pushAll(s.fake, [
      ...takenUp(s.fake, 0),
      says(0, 'late '),
      says(0, 'words'),
      event('message.part.updated', { part: { type: 'tool', messageID: 'msg_reply_0', tool: 'bash', state: { status: 'running' } } }),
    ])
    // Past the flush, and past another whole silence budget: output must not re-arm the clock.
    await settle(FLUSH_SETTLE_MS + 300)
    assert.deepEqual(
      {
        endings: endings(s.seen, key),
        text: s.seen.flatMap((e) => (e.type === 'message' ? [{ text: e.text, turnKey: e.turnKey }] : [])),
        active: activeTurn(s.seen)?.turnKey,
        snapshot: await snapshotOf(s),
        second: await trySend(s, 'two'),
      },
      { endings: [OPEN], text: [{ text: 'late words', turnKey: key }], active: key, snapshot: ['timed_out/uncertain'], second: 'refused' },
    )
  })
})

test('#597 a clean idle withdraws exactly the deadline, upgrades it to completed, and frees the seat', async () => {
  await pastDeadline(async (s, key) => {
    const deadline = s.seen.findIndex((e) => e.type === 'turn_end')
    pushAll(s.fake, [...answered(s.fake, 0, 'done'), ...IDLE])
    await settle()

    assert.deepEqual(endings(s.seen, key), [OPEN, 'withdraws 0', 'completed/proven'])
    const at = s.seen.findIndex((e) => e.type === 'revision')
    const [revision, end] = [s.seen[at], s.seen[at + 1]]
    assert.ok(revision?.type === 'revision' && end?.type === 'turn_end', 'the replacement comes straight after the withdrawal')
    assert.equal(revision.reason, 'late_signal')
    assert.deepEqual(revision.replaces, [s.seen[deadline]!.seq])
    assert.ok(revision.seq < end.seq)
    assert.equal(end.synthesized, false, 'the server said this one')
    assert.equal(activeTurn(s.seen), undefined)
    assert.deepEqual(await snapshotOf(s), ['completed/proven'])

    const second = await s.adapter.send('two', SEND)
    pushAll(s.fake, answered(s.fake, 1, 'also done'))
    await settle()
    assert.equal(s.seen.filter((e) => e.type === 'revision').length, 1, 'the next turn withdraws nothing')
    assert.equal(endings(s.seen, second).at(-1), 'completed/proven')
    assert.deepEqual(await snapshotOf(s), ['completed/proven', 'completed/proven'])
  })
})

test('#597 an error then idle after a deadline is a failure, and the error repeated after the idle adds nothing', async () => {
  // Error, idle, error again: the order 1.18.27 reports an unknown model in.
  const failed = event('session.error', { error: { name: 'UnknownError', data: { message: 'Model not found' } } })
  await pastDeadline(async (s, key) => {
    pushAll(s.fake, [...takenUp(s.fake, 0), failed, ...IDLE, failed])
    await settle()
    assert.deepEqual(endings(s.seen, key), [OPEN, 'withdraws 0', 'unknown_abnormal_end/proven'])
    assert.deepEqual(await snapshotOf(s), ['unknown_abnormal_end/proven'])

    const second = await s.adapter.send('two', SEND)
    pushAll(s.fake, answered(s.fake, 1, 'fine'))
    await settle()
    assert.equal(endings(s.seen, second).at(-1), 'completed/proven', 'the failure stays with the turn that had it')
  })
})

test('#597 losing the stream after a deadline proves nothing, so the turn stays open', async () => {
  await pastDeadline(async (s, key) => {
    s.fake.endStream()
    await settle(150)
    assert.deepEqual(
      { endings: endings(s.seen, key), active: activeTurn(s.seen)?.turnKey, second: await trySend(s, 'two') },
      { endings: [OPEN], active: key, second: 'refused' },
    )
  })
})

test('#597 losing the stream mid-turn ends the turn without claiming the server stopped', async () => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    s.fake.endStream()
    await settle(150)
    assert.deepEqual(
      { endings: endings(s.seen, key), active: activeTurn(s.seen)?.turnKey, second: await trySend(s, 'two') },
      { endings: ['transport_lost/uncertain open'], active: key, second: 'refused' },
    )
  })
})

test('#597 a graceful close stops the server, so the deadline is replaced by one that is closed', async () => {
  await pastDeadline(async (s, key) => {
    await s.adapter.close('graceful')
    await settle()
    assert.deepEqual(endings(s.seen, key), [OPEN, 'withdraws 0', 'timed_out/uncertain'])
  })
})

test('#597 an abandoned close claims nothing about the deadline', async () => {
  await pastDeadline(async (s, key) => {
    await s.adapter.close('abandoned')
    await settle()
    assert.deepEqual(endings(s.seen, key), [OPEN])
  })
})

test('#597 a prompt the server refused never ran, so the seat can be used again', async () => {
  await withSeat({}, async (s) => {
    s.fake.hooks.onPost = (route, res) => {
      if (route !== 'prompt_async') return false
      res.writeHead(400, { 'content-type': 'application/json' }).end('{"name":"BadRequest"}')
      return true
    }
    assert.equal(await trySend(s, 'one'), 'refused')
    await settle()
    const [first] = turnKeys(s.seen)
    assert.deepEqual(endings(s.seen, first), ['transport_lost/uncertain'])
    assert.equal(activeTurn(s.seen), undefined)
    assert.deepEqual(await snapshotOf(s), ['transport_lost/uncertain'])

    delete s.fake.hooks.onPost
    const second = await s.adapter.send('two', SEND)
    pushAll(s.fake, answered(s.fake, 1, 'done'))
    await settle()
    assert.deepEqual(endings(s.seen, second), ['completed/proven'])
  })
})

test('#597 a prompt whose answer was lost may be running, so the turn is open until the server says', async () => {
  await withSeat({}, async (s) => {
    s.fake.hooks.onPost = (route, res) => {
      if (route !== 'prompt_async') return false
      res.destroy()
      return true
    }
    assert.equal(await trySend(s, 'one'), 'refused')
    await settle()
    const [first] = turnKeys(s.seen)
    assert.deepEqual(
      { endings: endings(s.seen, first), active: activeTurn(s.seen)?.turnKey, second: await trySend(s, 'two'), turns: turnKeys(s.seen).length },
      { endings: ['transport_lost/uncertain open'], active: first, second: 'refused', turns: 1 },
    )
    pushAll(s.fake, answered(s.fake, 0, 'done'))
    await settle()
    assert.deepEqual(endings(s.seen, first), ['transport_lost/uncertain open', 'withdraws 0', 'completed/proven'])
  })
})

/** Answers an abort as 1.18.27 does: error and the first idle, and only then the response. */
function abortsLikeTheServer(fake: Seat['fake'], res: ServerResponse): void {
  pushAll(fake, [event('session.error', { error: ABORTED }), ...IDLE])
  setTimeout(() => res.writeHead(200, { 'content-type': 'application/json' }).end('true'), 40)
}

test('#597 a turn past its deadline can be cancelled, and ends cancelled', async () => {
  await pastDeadline(async (s, key) => {
    s.fake.hooks.onPost = (route, res) => {
      if (route !== 'abort') return false
      abortsLikeTheServer(s.fake, res)
      return true
    }
    await s.adapter.cancel()
    await settle()
    assert.ok(s.fake.posted.includes('POST /session/ses_fake/abort'), 'the server was asked to stop')
    assert.deepEqual(endings(s.seen, key), [OPEN, 'withdraws 0', 'cancelled/proven'])
    assert.equal(activeTurn(s.seen), undefined)
    assert.deepEqual(await snapshotOf(s), ['cancelled/proven'])
  })
})

test('#597 a cancellation the server answers ends the turn without waiting for an idle', async () => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    await s.adapter.cancel()
    await settle()
    const [end, ...more] = endings(s.seen, key)
    assert.match(end ?? 'no ending', /^cancelled\/\w+$/, 'cancelled, and closed')
    assert.deepEqual(more, [])
    assert.equal(await trySend(s, 'two'), 'accepted')
  })
})

test('#597 an abort that is never answered gives up in bounded time, and leaves the turn open', async () => {
  await withSeat({}, async (s) => {
    s.fake.hooks.onPost = (route) => route === 'abort'
    const key = await s.adapter.send('one', SEND)
    const cancelling = s.adapter.cancel().then(() => 'returned', () => 'returned')
    assert.equal(await Promise.race([cancelling, settle(8_000).then(() => 'still waiting')]), 'returned')
    await settle()
    assert.deepEqual(
      { endings: endings(s.seen, key), active: activeTurn(s.seen)?.turnKey, second: await trySend(s, 'two') },
      { endings: ['cancelled/assumed open'], active: key, second: 'refused' },
    )
    // The abort may have worked and only its answer been lost. Cancelled either way.
    pushAll(s.fake, IDLE)
    await settle()
    assert.deepEqual(endings(s.seen, key), ['cancelled/assumed open', 'withdraws 0', 'cancelled/proven'])
  })
})

for (const [which, unseen] of [
  ['as recorded on 1.18.27', false],
  // NOT recorded: the same leftovers, later and with an error and text among them.
  ['arriving later still, with an error and text', true],
] as const) {
  test(`#597 what an abort leaves behind does not end or fill the next turn (${which})`, async () => {
    await withSeat(GO_QUIET, async (s) => {
      let prompts = 0
      s.fake.hooks.onPost = (route, res) => {
        if (route === 'abort') {
          abortsLikeTheServer(s.fake, res)
          return true
        }
        if (route !== 'prompt_async' || ++prompts === 1) return false
        // Recorded 1 ms and 49 ms after this POST, both times before its answer.
        const leftovers = [
          ...(unseen ? [says(0, 'old words'), event('session.error', { error: ABORTED })] : []),
          finished(s.fake, 0, ABORTED),
          ...IDLE,
        ]
        if (!unseen) pushAll(s.fake, leftovers)
        res.writeHead(204).end()
        if (unseen) setTimeout(() => pushAll(s.fake, leftovers), 20)
        return true
      }
      const first = await s.adapter.send('one', SEND)
      pushAll(s.fake, [...takenUp(s.fake, 0), says(0, 'counting')])
      await settle()
      await s.adapter.cancel()
      const second = await s.adapter.send('two', SEND)
      await settle(80)
      assert.deepEqual(
        { first: endings(s.seen, first), second: endings(s.seen, second) },
        { first: ['cancelled/proven'], second: [] },
        'the old turn has its one ending, and the new one has none yet',
      )

      pushAll(s.fake, answered(s.fake, 1, 'SECOND'))
      await settle()
      assert.deepEqual(
        {
          first: endings(s.seen, first),
          second: endings(s.seen, second),
          secondText: s.seen.flatMap((e) => (e.type === 'message' && e.turnKey === second ? [e.text] : [])),
          snapshot: await snapshotOf(s),
        },
        { first: ['cancelled/proven'], second: ['completed/proven'], secondText: ['SECOND'], snapshot: ['cancelled/proven', 'completed/proven'] },
      )
    })
  })
}

test('#597 a prompt sent after an abort and never taken up times out rather than completing on leftovers', async () => {
  await withSeat(GO_QUIET, async (s) => {
    const first = await s.adapter.send('one', SEND)
    pushAll(s.fake, takenUp(s.fake, 0))
    s.fake.hooks.onPost = (route, res) => {
      if (route === 'abort') abortsLikeTheServer(s.fake, res)
      return route === 'abort'
    }
    await s.adapter.cancel()
    const second = await s.adapter.send('two', SEND)
    pushAll(s.fake, [finished(s.fake, 0, ABORTED), ...IDLE])
    await settle(600)
    assert.deepEqual(
      { first: endings(s.seen, first), second: endings(s.seen, second) },
      { first: ['cancelled/proven'], second: [OPEN] },
    )
  })
})

test('#597 an ordinary turn has one ending and nothing to withdraw', async () => {
  await withSeat(GO_QUIET, async (s) => {
    const key = await s.adapter.send('one', SEND)
    // The second idle and the message update after it are what the server tidies up with.
    pushAll(s.fake, [...answered(s.fake, 0, 'done'), ...IDLE, takenUp(s.fake, 0)[0]])
    await settle(600)
    assert.deepEqual(endings(s.seen, key), ['completed/proven'])
    assert.equal(activeTurn(s.seen), undefined)
  })
})

/** An abort the server answers with an HTTP error. */
function refusesAborts(fake: Seat['fake'], before?: () => void): void {
  fake.hooks.onPost = (route, res) => {
    if (route !== 'abort') return false
    before?.()
    setTimeout(() => res.writeHead(500, { 'content-type': 'application/json' }).end('{"name":"UnknownError"}'), 40)
    return true
  }
}

test('#597 a turn whose abort the server rejected is not cancelled, and completes if it finishes', async () => {
  await withSeat({}, async (s) => {
    refusesAborts(s.fake)
    const key = await s.adapter.send('one', SEND)
    await assert.rejects(() => s.adapter.cancel(), /500/, 'and the caller is told')
    await settle()
    assert.deepEqual(endings(s.seen, key), [], 'a refusal to stop is not an ending')
    pushAll(s.fake, answered(s.fake, 0, 'done'))
    await settle()
    assert.deepEqual(endings(s.seen, key), ['completed/proven'])
  })
})

test('#597 a turn that finishes while an abort is being rejected is completed', async () => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    refusesAborts(s.fake, () => pushAll(s.fake, answered(s.fake, 0, 'done')))
    await assert.rejects(() => s.adapter.cancel(), /500/)
    await settle()
    assert.deepEqual(endings(s.seen, key), ['completed/proven'])
  })
})

test('#597 an unanswered abort can be tried again, and the one that is answered cancels the turn', async () => {
  await pastDeadline(async (s, key) => {
    const aborts = () => s.fake.posted.filter((p) => p.endsWith('/abort')).length
    s.fake.hooks.onPost = (route) => route === 'abort'
    await s.adapter.cancel()
    await settle()
    // Nothing was learned about the turn, so what was reported stands.
    assert.deepEqual(endings(s.seen, key), [OPEN])
    assert.ok(s.seen.some((e) => e.type === 'error' && !e.fatal && /abort/.test(e.message)), 'and the operator is told')
    assert.equal(aborts(), 1)

    s.fake.hooks.onPost = (route, res) => {
      if (route === 'abort') abortsLikeTheServer(s.fake, res)
      return route === 'abort'
    }
    await s.adapter.cancel()
    await settle()
    assert.equal(aborts(), 2, 'a new abort, not the old one waited on again')
    assert.deepEqual(endings(s.seen, key), [OPEN, 'withdraws 0', 'cancelled/proven'])

    const second = await s.adapter.send('two', SEND)
    pushAll(s.fake, answered(s.fake, 1, 'done'))
    await settle()
    assert.deepEqual(endings(s.seen, second), ['completed/proven'])
  })
})

test('#597 a graceful close ends a turn whose abort was never answered', async () => {
  await withSeat({}, async (s) => {
    s.fake.hooks.onPost = (route) => route === 'abort'
    const key = await s.adapter.send('one', SEND)
    await s.adapter.cancel()
    await s.adapter.close('graceful')
    await settle()
    assert.deepEqual(endings(s.seen, key), ['cancelled/assumed open', 'withdraws 0', 'cancelled/assumed'])
    assert.equal(activeTurn(s.seen), undefined)
  })
})

test('#597 a refused send says what may still be running and what to do about it', async () => {
  await pastDeadline(async (s) => {
    await assert.rejects(
      () => s.adapter.send('two', SEND),
      (e: Error) => /may still be running on the server/.test(e.message) && /cancel/.test(e.message) && /close/.test(e.message),
    )
  })
})

test('#597 a seat that lost its stream between turns takes no more prompts', async () => {
  // It would hear nothing back, so the turn could only ever end at a deadline.
  await withSeat({}, async (s) => {
    await until('the stream', () => s.fake.posted.includes('GET /event'))
    s.fake.endStream()
    await settle(150)
    await assert.rejects(() => s.adapter.send('one', SEND), /event stream/)
    assert.deepEqual(turnKeys(s.seen), [])
  })
})

test('#597 an old reply still trickling in after the next prompt is taken up is not that prompt’s', async () => {
  // Recorded: an aborted message completed 156 ms after the next prompt had been taken up.
  await withSeat({}, async (s) => {
    await s.adapter.send('one', SEND)
    pushAll(s.fake, takenUp(s.fake, 0))
    await settle()
    await s.adapter.cancel()
    const second = await s.adapter.send('two', SEND)
    pushAll(s.fake, [...takenUp(s.fake, 1), says(0, 'old'), finished(s.fake, 0, ABORTED), says(1, 'new'), finished(s.fake, 1), ...IDLE])
    await settle()
    assert.deepEqual(s.seen.flatMap((e) => (e.type === 'message' ? [[e.turnKey, e.text]] : [])), [[second, 'new']])
    assert.deepEqual(endings(s.seen, second), ['completed/proven'])
  })
})

test('#597 a failure repeated after its idle is not the next turn’s failure', async () => {
  // The order is recorded; landing after the next send is not, but nothing prevents it.
  const failed = event('session.error', { error: { name: 'UnknownError', data: { message: 'Model not found' } } })
  await withSeat({}, async (s) => {
    const first = await s.adapter.send('one', SEND)
    pushAll(s.fake, [...takenUp(s.fake, 0), failed, ...IDLE])
    await settle()
    const second = await s.adapter.send('two', SEND)
    pushAll(s.fake, [failed, ...answered(s.fake, 1, 'fine')])
    await settle()
    assert.deepEqual([endings(s.seen, first), endings(s.seen, second)], [['unknown_abnormal_end/proven'], ['completed/proven']])
  })
})

/** One assistant message of prompt `n`, completed. A tool step finishes as `tool-calls`. */
const step = (fake: Seat['fake'], n: number, id: string, how: { finish?: string; error?: unknown }): unknown =>
  event('message.updated', {
    info: { id, sessionID: 'ses_fake', role: 'assistant', parentID: promptId(fake, n), time: { created: 1, completed: 2 }, ...how },
  })
const FAILED = event('session.error', { error: { name: 'UnknownError', data: { message: 'Model not found' } } })

/** A seat whose first turn ended as `how`, with the second prompt just sent. */
async function afterBadEnding(how: 'abort' | 'failure', body: (s: Seat, second: unknown) => Promise<void>): Promise<void> {
  await withSeat({}, async (s) => {
    await s.adapter.send('one', SEND)
    pushAll(s.fake, takenUp(s.fake, 0))
    if (how === 'abort') await s.adapter.cancel()
    else {
      pushAll(s.fake, [FAILED, ...IDLE])
      await until('the failure', () => s.seen.some((e) => e.type === 'turn_end'))
    }
    await body(s, await s.adapter.send('two', SEND))
  })
}

for (const [what, old] of [
  ['an old idle', IDLE],
  ['an old error and idle', [event('session.error', { error: ABORTED }), ...IDLE]],
] as const) {
  test(`#597 after an abort, ${what} ends nothing until the new prompt’s own reply has finished`, async () => {
    // Recorded before the new prompt was echoed. Nothing orders it against what follows the echo.
    await afterBadEnding('abort', async (s, second) => {
      const [echo, busy, reply] = takenUp(s.fake, 1)
      const standing: Record<string, string[]> = {}
      for (const [when, events] of [
        ['echoed', [echo, busy]],
        ['reply begun', [reply, says(1, 'working')]],
      ['finishing', [event('message.updated', { info: { id: 'msg_reply_1', role: 'assistant', parentID: promptId(s.fake, 1), finish: 'stop' } })]],
        ['tool step done', [step(s.fake, 1, 'msg_reply_1', { finish: 'tool-calls' })]],
        ['next step begun', [event('message.updated', { info: { id: 'msg_step_2', role: 'assistant', parentID: promptId(s.fake, 1) } })]],
      ] as const) {
        pushAll(s.fake, [...events, ...old])
        await settle()
        standing[when] = endings(s.seen, second)
      }
      assert.deepEqual(standing, { echoed: [], 'reply begun': [], finishing: [], 'tool step done': [], 'next step begun': [] })
      assert.equal(await trySend(s, 'three'), 'refused')

      pushAll(s.fake, [step(s.fake, 1, 'msg_step_2', { finish: 'stop' }), ...IDLE])
      await settle()
      assert.deepEqual(endings(s.seen, second), ['completed/proven'])
    })
  })
}

for (const how of ['abort', 'failure'] as const) {
  test(`#597 after an ${how === 'abort' ? 'abort' : 'earlier failure'}, a prompt that really fails is a failure`, async () => {
    // An unknown model: no reply is ever begun, so the error is all there is.
    await afterBadEnding(how, async (s, second) => {
      pushAll(s.fake, [...takenUp(s.fake, 1).slice(0, 2), FAILED, ...IDLE])
      await settle()
      assert.deepEqual(endings(s.seen, second), ['unknown_abnormal_end/proven'])
    })
  })

  test(`#597 after an ${how === 'abort' ? 'abort' : 'earlier failure'}, a failure between tool steps is a failure`, async () => {
    await afterBadEnding(how, async (s, second) => {
      pushAll(s.fake, [...takenUp(s.fake, 1), step(s.fake, 1, 'msg_reply_1', { finish: 'tool-calls' }), FAILED, ...IDLE])
      await settle()
      assert.deepEqual(endings(s.seen, second), ['unknown_abnormal_end/proven'])
    })
  })
}

for (const finish of [undefined, 'tool-calls']) {
  test(`#597 after an abort, a reply that carries its own error is a failure and says which (finish ${finish})`, async () => {
    await afterBadEnding('abort', async (s, second) => {
      const error = { name: 'APIError', data: { message: 'Overloaded', statusCode: 529 } }
      pushAll(s.fake, [...takenUp(s.fake, 1), step(s.fake, 1, 'msg_reply_1', { error, ...(finish ? { finish } : {}) }), ...IDLE])
      await settle()
      assert.deepEqual(endings(s.seen, second), ['unknown_abnormal_end/proven'])
      const end = s.seen.findLast((e): e is TurnEndEvent => e.type === 'turn_end')
      assert.match(end?.verdict.provenance.map((p) => p.detail).join() ?? '', /APIError: Overloaded \(529\)/)
    })
  })
}

test('#597 an old failure repeated after the new prompt is echoed does not fail a reply that finishes', async () => {
  await afterBadEnding('failure', async (s, second) => {
    const [echo, ...rest] = answered(s.fake, 1, 'fine')
    pushAll(s.fake, [echo, FAILED, ...rest])
    await settle()
    assert.deepEqual(endings(s.seen, second), ['completed/proven'])
  })
})

test('#597 an old idle during a rejected abort does not complete the new turn either', async () => {
  await afterBadEnding('abort', async (s, second) => {
    refusesAborts(s.fake, () => pushAll(s.fake, [...takenUp(s.fake, 1), ...IDLE]))
    await assert.rejects(() => s.adapter.cancel(), /500/)
    await settle()
    assert.deepEqual(endings(s.seen, second), [])
    pushAll(s.fake, [finished(s.fake, 1), ...IDLE])
    await settle()
    assert.deepEqual(endings(s.seen, second), ['completed/proven'])
  })
})

for (const [what, answer] of [
  ['begins and never finishes', (res: ServerResponse) => void res.writeHead(200, { 'content-type': 'application/json' }).write('tr')],
  ['is cut off', (res: ServerResponse) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': '4' }).write('tr')
    setTimeout(() => res.destroy(), 30)
  }],
  ['is empty', (res: ServerResponse) => void res.writeHead(200).end()],
] as const) {
  test(`#597 an abort whose answer ${what} confirms nothing, and can be tried again`, async () => {
    await withSeat({}, async (s) => {
      s.fake.hooks.onPost = (route, res) => {
        if (route === 'abort') answer(res)
        return route === 'abort'
      }
      const key = await s.adapter.send('one', SEND)
      const cancelling = s.adapter.cancel().then(() => 'returned', (e) => `threw ${e}`)
      assert.equal(await Promise.race([cancelling, settle(5_000).then(() => 'still waiting')]), 'returned')
      await settle()
      assert.deepEqual(endings(s.seen, key), ['cancelled/assumed open'])
      assert.equal(await trySend(s, 'two'), 'refused')

      delete s.fake.hooks.onPost
      await s.adapter.cancel()
      await settle()
      assert.deepEqual(endings(s.seen, key), ['cancelled/assumed open', 'withdraws 0', 'cancelled/proven'])
    })
  })
}

test('#597 an abort answered `false` did not stop the turn, which completes if it finishes', async () => {
  await withSeat({}, async (s) => {
    s.fake.hooks.onPost = (route, res) => {
      if (route === 'abort') res.writeHead(200, { 'content-type': 'application/json' }).end('false')
      return route === 'abort'
    }
    const key = await s.adapter.send('one', SEND)
    await assert.rejects(() => s.adapter.cancel(), /did not abort/)
    await settle()
    assert.deepEqual(endings(s.seen, key), [])
    pushAll(s.fake, answered(s.fake, 0, 'done'))
    await settle()
    assert.deepEqual(endings(s.seen, key), ['completed/proven'])
  })
})

const notConfirmed = (seen: AgentEvent[]): number =>
  seen.filter((e) => e.type === 'error' && /was not confirmed/.test(e.message)).length

/** An abort that gets no answer, with `events` arriving once it is posted. */
function hangsAborts(fake: Seat['fake'], events: () => unknown[]): void {
  fake.hooks.onPost = (route) => {
    if (route === 'abort') pushAll(fake, events())
    return route === 'abort'
  }
}

test('#597 a turn the server reports aborted is cancelled then, not when the answer fails to come', async () => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    hangsAborts(s.fake, () => [event('session.error', { error: ABORTED }), ...IDLE])
    const cancelling = s.adapter.cancel()
    await settle(200)
    assert.deepEqual(endings(s.seen, key), ['cancelled/proven'])
    await cancelling
    await settle()
    assert.deepEqual(endings(s.seen, key), ['cancelled/proven'])
    assert.equal(notConfirmed(s.seen), 0, 'the server did confirm it')
  })
})

test('#597 an idle while an abort goes unanswered ends the turn cancelled once the wait is over', async () => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    hangsAborts(s.fake, () => IDLE)
    await s.adapter.cancel()
    await settle()
    assert.deepEqual(endings(s.seen, key), ['cancelled/proven'])
    assert.equal(notConfirmed(s.seen), 0)
  })
})

test('#597 a turn that fails while an abort is being rejected is a failure', async () => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    refusesAborts(s.fake, () => pushAll(s.fake, [FAILED, ...IDLE]))
    await assert.rejects(() => s.adapter.cancel(), /500/)
    await settle()
    assert.deepEqual(endings(s.seen, key), ['unknown_abnormal_end/proven'])
  })
})

test('#597 an idle is not graded while a second abort is still out', async () => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    const answers: ServerResponse[] = []
    s.fake.hooks.onPost = (route, res) => {
      if (route === 'abort') answers.push(res)
      return route === 'abort'
    }
    const first = assert.rejects(s.adapter.cancel(), /did not abort/)
    const second = s.adapter.cancel()
    await until('both aborts', () => answers.length === 2)
    pushAll(s.fake, IDLE)
    await settle()
    answers[0]!.end('false')
    await first
    await settle()
    assert.deepEqual(endings(s.seen, key), [], 'the other may yet be confirmed')
    answers[1]!.end('true')
    await second
    await settle()
    assert.deepEqual(endings(s.seen, key), ['cancelled/proven'])
  })
})

for (const [how, events] of [
  ['the session', () => [event('session.error', { error: ABORTED }), ...IDLE]],
  ['its reply', (s: Seat) => [finished(s.fake, 1, ABORTED), ...IDLE]],
] as const) {
  test(`#597 after an abort, a second turn’s own abort is believed from ${how}`, async () => {
    await afterBadEnding('abort', async (s, second) => {
      pushAll(s.fake, takenUp(s.fake, 1))
      await settle()
      hangsAborts(s.fake, () => events(s))
      const cancelling = s.adapter.cancel()
      await settle(200)
      assert.deepEqual(endings(s.seen, second), ['cancelled/proven'])
      await cancelling
    })
  })
}

test('#597 a reply aborted by nobody here is a failure, not a cancellation', async () => {
  await afterBadEnding('abort', async (s, second) => {
    pushAll(s.fake, [...takenUp(s.fake, 1), finished(s.fake, 1, ABORTED), ...IDLE])
    await settle()
    assert.deepEqual(endings(s.seen, second), ['unknown_abnormal_end/proven'])
  })
})

test('#597 only the turn after an abort is guarded, not every one from then on', async () => {
  await afterBadEnding('abort', async (s) => {
    pushAll(s.fake, answered(s.fake, 1, 'done'))
    await settle()
    const third = await s.adapter.send('three', SEND)
    pushAll(s.fake, IDLE)
    await settle()
    assert.deepEqual(endings(s.seen, third), ['completed/proven'])
  })
})

test('#597 a prompt refused after its work was seen to finish keeps the ending it has', async () => {
  await withSeat({}, async (s) => {
    s.fake.hooks.onPost = (route, res) => {
      if (route !== 'prompt_async') return false
      pushAll(s.fake, answered(s.fake, 0, 'done'))
      setTimeout(() => res.writeHead(500).end(), 60)
      return true
    }
    assert.equal(await trySend(s, 'one'), 'refused')
    await settle()
    assert.deepEqual(endings(s.seen, turnKeys(s.seen)[0]), ['completed/proven'])
  })
})

test('#597 a prompt whose answer is lost after its deadline keeps the deadline', async () => {
  await withSeat(GO_QUIET, async (s) => {
    s.fake.hooks.onPost = (route, res) => {
      if (route === 'prompt_async') setTimeout(() => res.destroy(), 500)
      return route === 'prompt_async'
    }
    assert.equal(await trySend(s, 'one'), 'refused')
    await settle()
    assert.deepEqual(endings(s.seen, turnKeys(s.seen)[0]), [OPEN])
  })
})

test('#597 an abandoned close claims nothing about a turn still running', async () => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    await s.adapter.close('abandoned')
    await settle()
    assert.deepEqual(endings(s.seen, key), [])
  })
})

test('#597 an old turn’s tools do not keep the next turn from being found silent', async () => {
  await withSeat(GO_QUIET, async (s) => {
    await s.adapter.send('one', SEND)
    pushAll(s.fake, takenUp(s.fake, 0))
    await settle()
    await s.adapter.cancel()
    const second = await s.adapter.send('two', SEND)
    pushAll(s.fake, takenUp(s.fake, 1))
    for (let i = 0; i < 5; i++) {
      pushAll(s.fake, [event('message.part.updated', { part: { type: 'tool', messageID: 'msg_reply_0', state: { status: 'running' } } })])
      await settle(120)
    }
    assert.deepEqual(endings(s.seen, second), [OPEN])
  })
})

test('#597 every prompt is posted under an id of its own, in the form and order the server uses', async () => {
  await withSeat({}, async (s) => {
    for (const n of [0, 1]) {
      await s.adapter.send('go', SEND)
      pushAll(s.fake, answered(s.fake, n, 'done'))
      await settle()
    }
    const ids = [promptId(s.fake, 0), promptId(s.fake, 1)]
    for (const id of ids) {
      assert.match(id, /^msg_[0-9a-f]{12}\w{14}$/)
      // The server's own ids count 4096 to the millisecond and keep the low 48 bits.
      const ms = BigInt(`0x${id.slice(4, 16)}`) / 4096n
      const now = (BigInt(Date.now()) * 4096n & 0xffff_ffff_ffffn) / 4096n
      assert.ok(now - ms < 60_000n && ms <= now, `${id} is not from just now`)
    }
    assert.ok(ids[0]! < ids[1]!)
  })
})

test('#597 a turn left open when the stream was lost is not given a deadline afterwards', async () => {
  await withSeat(GO_QUIET, async (s) => {
    const key = await s.adapter.send('one', SEND)
    s.fake.endStream()
    await settle(600)
    assert.deepEqual(endings(s.seen, key), ['transport_lost/uncertain open'])
  })
})

test('#597 an old error and idle before the new prompt is echoed do not end it', async () => {
  await afterBadEnding('abort', async (s, second) => {
    pushAll(s.fake, [FAILED, ...IDLE])
    await settle()
    assert.deepEqual(endings(s.seen, second), [])
    pushAll(s.fake, answered(s.fake, 1, 'done'))
    await settle()
    assert.deepEqual(endings(s.seen, second), ['completed/proven'])
  })
})

test('#597 an abort the server reports and then answers with an error did stop the turn', async () => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    refusesAborts(s.fake, () => pushAll(s.fake, [event('session.error', { error: ABORTED }), ...IDLE]))
    assert.equal(await s.adapter.cancel(), key)
    await settle()
    assert.deepEqual(endings(s.seen, key), ['cancelled/proven'])
  })
})

test('#597 a stream that ends by itself during an abandoned close says nothing of the turn', async (t) => {
  // Not through `endStream`: the close aborts that request, which ends it in an error instead.
  const real = globalThis.fetch
  let body: ReadableStreamDefaultController | undefined
  t.mock.method(globalThis, 'fetch', (async (url, init) =>
    String(url).endsWith('/event')
      ? new Response(new ReadableStream({ start: (c) => void (body = c) }))
      : real(url, init)) as typeof fetch)
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    const closing = s.adapter.close('abandoned')
    body!.close()
    await closing
    await settle()
    assert.deepEqual(endings(s.seen, key), [])
  })
})
