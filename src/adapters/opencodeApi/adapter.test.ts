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
import { tmpdir } from 'node:os'
import test from 'node:test'
import type { AgentEvent, TurnEndEvent } from '../../contract/session.ts'
import { activeTurn } from '../../outcomes/activeTurn.ts'
import { rotate } from '../../rotation/rotate.ts'
import { CLOSE_WAIT_MS, OpenCodeApiAdapter } from './adapter.ts'
import { OpenCodeClient } from './client.ts'
import { answeredPrompt, partAdds, partCloses, partOpens, streamed, type PartPlace } from './fakeServer.ts'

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

type SpawnFn = NonNullable<Parameters<typeof OpenCodeApiAdapter.start>[0]['spawnFn']>
type Child = EventEmitter & { kill: (signal: unknown) => boolean; signals: unknown[]; leave: () => void }

/** A server process that is not one. Keeps what it is sent, and leaves when told to, as a real
 *  one does: one that never exits costs every test the whole of `STOP_GRACE_MS`. */
function fakeChild(): Child {
  const signals: unknown[] = []
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    exitCode: null as number | null,
    signalCode: null,
    signals,
    leave: () => {
      child.exitCode = 0
      child.emit('exit', 0)
    },
    kill: (signal: unknown) => {
      signals.push(signal)
      setImmediate(child.leave)
      return true
    },
  })
  return child
}

/** A `spawnFn` that announces a port the adapter should connect to, and spawns nothing. */
function spawnAnnouncing(port: number, child = fakeChild()): SpawnFn {
  setTimeout(() => (child as unknown as { stdout: EventEmitter }).stdout.emit('data', Buffer.from(`listening on http://127.0.0.1:${port}\n`)), 1)
  return (() => child) as unknown as SpawnFn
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
): Promise<{ adapter: OpenCodeApiAdapter; fake: ReturnType<typeof fakeOpenCode>; seen: AgentEvent[]; child: Child; reading: Promise<void>; stop: () => Promise<void> }> {
  const fake = fakeOpenCode()
  const port = await fake.ready
  const child = fakeChild()
  const adapter = await OpenCodeApiAdapter.start({ cwd: '/tmp', role: 'implementer', spawnFn: spawnAnnouncing(port, child), ...extra })
  const seen: AgentEvent[] = []
  const reading = (async () => {
    for await (const e of adapter.events()) seen.push(e)
  })()
  return {
    adapter,
    fake,
    seen,
    child,
    reading,
    stop: async () => {
      // Teardown, and not what is being tested: a server that says no is not waited for.
      fake.hooks.onPost = (route, res) => {
        if (route !== 'abort') return false
        res.writeHead(200, { 'content-type': 'application/json' }).end('false')
        return true
      }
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
    await until('the turn to be announced when it is sent', () => seen.some((e) => e.type === 'turn_start'))
    await settle()
    assert.ok(!seen.some((e) => e.type === 'turn_end'), 'and does not end before the server says so')

    fake.push({ id: 'evt_1', type: 'session.idle', properties: { sessionID: 'ses_fake' } })
    await until('the turn to end', () => hasEnded(seen))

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
    pushAll(fake, [...takenUp(fake, 0), partOpens(at(0), 'text'), partAdds(at(0), 'partial')])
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

// That streamed output pushes the silence deadline out is tested further down, by '#609 reasoning
// keeps the silence clock off'. An earlier test for it was removed because the clock never fired
// inside its window, so it stayed green with the activity record deleted. That one streams deltas
// alone for twice the silence budget, and then sees the clock fire.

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
  const { adapter, fake, seen, stop } = await seat({ model: 'anthropic/claude-sonnet-4-5' })
  try {
    await adapter.send('first', { kind: 'orchestrator' })
    fake.push({ type: 'session.idle', properties: { sessionID: 'ses_fake' } })
    await until('the first turn to end', () => hasEnded(seen))
    await adapter.send('second', { kind: 'orchestrator' })
    const posted = () => fake.bodies.filter((b) => b.path.endsWith('/prompt_async'))
    await until('the second prompt to be posted', () => posted().length >= 2)
    const prompts = posted()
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
    await until('the turn to end', () => hasEnded(seen))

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
  // THE DEFECT, as the clock sees it. Only `message.part.delta` becomes something to read, and the
  // silence clock was refreshed by nothing else -- so a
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
const at = (n: number, partID = `prt_${n}`, messageID = `msg_reply_${n}`): PartPlace => ({ sessionID: 'ses_fake', messageID, partID })
/** A whole text part of reply `n`. One still being written is `partOpens` and `partAdds`. */
const says = (n: number, ...deltas: string[]): unknown[] => streamed(at(n), 'text', ...deltas)
const finished = (fake: Seat['fake'], n: number, error?: unknown): unknown =>
  event('message.updated', {
    info: {
      id: `msg_reply_${n}`, sessionID: 'ses_fake', role: 'assistant', parentID: promptId(fake, n),
      time: { created: 1, completed: 2 }, ...(error ? { error } : { finish: 'stop' }),
    },
  })
const answered = (fake: Seat['fake'], n: number, text: string): unknown[] => [
  ...takenUp(fake, n), ...says(n, text), finished(fake, n), ...IDLE,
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

const hasEnded = (seen: AgentEvent[]): boolean => seen.some((e) => e.type === 'turn_end')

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
      ...says(0, 'late ', 'words'),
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
          ...(unseen ? [partAdds(at(0), 'old words'), event('session.error', { error: ABORTED })] : []),
          finished(s.fake, 0, ABORTED),
          ...IDLE,
        ]
        if (!unseen) pushAll(s.fake, leftovers)
        res.writeHead(204).end()
        if (unseen) setTimeout(() => pushAll(s.fake, leftovers), 20)
        return true
      }
      const first = await s.adapter.send('one', SEND)
      pushAll(s.fake, [...takenUp(s.fake, 0), partOpens(at(0), 'text'), partAdds(at(0), 'counting')])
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
    pushAll(s.fake, [...takenUp(s.fake, 1), ...says(0, 'old'), finished(s.fake, 0, ABORTED), ...says(1, 'new'), finished(s.fake, 1), ...IDLE])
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
async function afterBadEnding(
  how: 'abort' | 'failure',
  body: (s: Seat, second: unknown) => Promise<void>,
  opts: Parameters<typeof seat>[0] = {},
): Promise<void> {
  await withSeat(opts, async (s) => {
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
        ['reply begun', [reply, partOpens(at(1), 'text'), partAdds(at(1), 'working')]],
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

// --- #607, #629: what a close stops, and what it says ------------------------------------------

type Answer = (route: string, res: ServerResponse) => boolean
const json = (res: ServerResponse, body: string, status = 200): true => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(body)
  return true
}
/** What 1.18.27 sends when a turn is aborted. */
const STOPPED = [event('session.error', { error: ABORTED }), ...IDLE]
const onAbort = (s: Seat, answer: (res: ServerResponse) => boolean): void => {
  s.fake.hooks.onPost = ((route, res) => route === 'abort' && answer(res)) satisfies Answer
}
const aborts = (s: Seat): number => s.fake.posted.filter((p) => p.endsWith('/abort')).length
async function timed(work: Promise<unknown>): Promise<number> {
  const from = Date.now()
  await work
  return Date.now() - from
}
/** Well under `CLOSE_WAIT_MS`, so a close this quick did not wait it out. */
const PROMPT_MS = CLOSE_WAIT_MS / 2

for (const [mode, ending] of [['graceful', ['cancelled/proven']], ['abandoned', []]] as const) {
  test(`#629 a ${mode} close has the turn stopped before the server, and says ${ending.length ? 'so' : 'nothing of it'}`, async () => {
    await withSeat({}, async (s) => {
      const key = await s.adapter.send('one', SEND)
      let signalsAtAbort: unknown[] | undefined
      onAbort(s, (res) => {
        signalsAtAbort = [...s.child.signals]
        pushAll(s.fake, STOPPED)
        return json(res, 'true')
      })
      const took = await timed(s.adapter.close(mode))
      await s.reading
      assert.deepEqual(
        { signalsAtAbort, signals: s.child.signals, aborts: aborts(s), endings: endings(s.seen, key) },
        { signalsAtAbort: [], signals: ['SIGTERM'], aborts: 1, endings: ending },
      )
      assert.deepEqual(s.seen.filter((e) => e.type === 'error'), [], 'its own abort is not news')
      assert.ok(took < PROMPT_MS, `took ${took} ms`)
    })
  })

  test(`#629 a ${mode} close waits for both the answer and the idle, whichever is last`, async () => {
    for (const last of ['answer', 'idle']) {
      await withSeat({}, async (s) => {
        await s.adapter.send('one', SEND)
        let release = (): void => {}
        onAbort(s, (res) => {
          const answer = (): unknown => json(res, 'true')
          const idle = (): void => pushAll(s.fake, STOPPED)
          ;(last === 'answer' ? idle : answer)()
          release = last === 'answer' ? answer : idle
          return true
        })
        const closing = s.adapter.close(mode)
        await until('the abort', () => aborts(s) === 1)
        await settle(200)
        assert.deepEqual(s.child.signals, [], `the server is not stopped before the ${last}`)
        release()
        assert.ok((await timed(closing)) < PROMPT_MS, `and is once the ${last} is in`)
        assert.deepEqual(s.child.signals, ['SIGTERM'])
      })
    }
  })

  test(`#629 a ${mode} close gives up on a server that does not answer, and stops it`, async () => {
    await withSeat({}, async (s) => {
      const key = await s.adapter.send('one', SEND)
      onAbort(s, () => true)
      const took = await timed(s.adapter.close(mode))
      await s.reading
      assert.ok(took >= CLOSE_WAIT_MS - 50 && took < CLOSE_WAIT_MS + 1_000, `took ${took} ms`)
      assert.deepEqual({ signals: s.child.signals, endings: endings(s.seen, key) }, { signals: ['SIGTERM'], endings: [] })
    })
  })

  test(`#629 a ${mode} close does not wait for a turn the server refused to abort, or for none`, async () => {
    for (const refuse of [(res: ServerResponse) => json(res, 'false'), (res: ServerResponse) => json(res, '{}', 500), undefined]) {
      await withSeat({}, async (s) => {
        if (refuse) await s.adapter.send('one', SEND)
        if (refuse) onAbort(s, refuse)
        const took = await timed(s.adapter.close(mode))
        assert.ok(took < PROMPT_MS, `took ${took} ms`)
        assert.deepEqual({ aborts: aborts(s), signals: s.child.signals }, { aborts: refuse ? 1 : 0, signals: ['SIGTERM'] })
      })
    }
  })

  test(`#629 a ${mode} close after a deadline leaves it a timeout`, async () => {
    await pastDeadline(async (s, key) => {
      onAbort(s, (res) => {
        pushAll(s.fake, STOPPED)
        return json(res, 'true')
      })
      await s.adapter.close(mode)
      await s.reading
      assert.deepEqual(endings(s.seen, key), mode === 'graceful' ? [OPEN, 'withdraws 0', 'timed_out/uncertain'] : [OPEN])
    })
  })

  test(`#607 a prompt still unanswered when a ${mode} close is over fails then, and adds nothing`, async () => {
    await withSeat({}, async (s) => {
      s.fake.hooks.onPost = (route, res) => route === 'prompt_async' || (route === 'abort' && json(res, 'false'))
      const sent = s.adapter.send('one', SEND).then(() => 'accepted', () => 'failed')
      await until('the prompt', () => s.fake.posted.some((p) => p.endsWith('/prompt_async')))
      await s.adapter.close(mode)
      assert.equal(await sent, 'failed')
      await s.reading
      assert.deepEqual(endings(s.seen, turnKeys(s.seen)[0]), [])
      assert.deepEqual(await snapshotOf(s), ['in_progress/undefined'])
    })
  })
}

test('#607 a prompt that is refused, and an idle, during an abandoned close end nothing', async () => {
  await withSeat({}, async (s) => {
    let refuse = (): void => {}
    s.fake.hooks.onPost = (route, res) => {
      if (route === 'abort') return true
      if (route === 'prompt_async') refuse = () => void json(res, '{}', 500)
      return route === 'prompt_async'
    }
    const sent = s.adapter.send('one', SEND).then(() => 'accepted', () => 'failed')
    await until('the prompt', () => s.fake.posted.some((p) => p.endsWith('/prompt_async')))
    const closing = s.adapter.close('abandoned')
    await until('the abort', () => aborts(s) === 1)
    refuse()
    assert.equal(await sent, 'failed')
    pushAll(s.fake, IDLE)
    await closing
    await s.reading
    assert.deepEqual(endings(s.seen, turnKeys(s.seen)[0]), [])
    assert.deepEqual(await snapshotOf(s), ['in_progress/undefined'])
  })
})

test('#629 an earlier turn’s idle does not pass for the one a close is waiting for', async () => {
  await withSeat({}, async (s) => {
    await s.adapter.send('one', SEND)
    onAbort(s, (res) => json(res, 'true'))
    await s.adapter.cancel()
    await s.adapter.send('two', SEND)
    const closing = s.adapter.close('abandoned')
    await until('the abort', () => aborts(s) === 2)
    pushAll(s.fake, IDLE)
    await settle(200)
    assert.deepEqual(s.child.signals, [], 'still waiting')
    pushAll(s.fake, [...takenUp(s.fake, 1), ...STOPPED])
    assert.ok((await timed(closing)) < PROMPT_MS)
  })
})

test('#629 a seat that lost its stream is not waited on for an idle it cannot hear', async () => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    s.fake.endStream()
    await until('the loss', () => endings(s.seen, key).length > 0)
    const took = await timed(s.adapter.close('abandoned'))
    assert.ok(took < PROMPT_MS, `took ${took} ms`)
    assert.deepEqual({ aborts: aborts(s), signals: s.child.signals }, { aborts: 1, signals: ['SIGTERM'] })
  })
})

test('#607 closes that overlap are one close, in the mode of the first', async () => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    onAbort(s, (res) => {
      setTimeout(() => {
        pushAll(s.fake, STOPPED)
        json(res, 'true')
      }, 100)
      return true
    })
    const first = s.adapter.close('abandoned')
    let secondDone = false
    const second = s.adapter.close('graceful').then(() => (secondDone = true))
    await settle(30)
    assert.equal(secondDone, false, 'the second does not return while the first is still at it')
    await Promise.all([first, second])
    await s.reading
    assert.deepEqual(
      { aborts: aborts(s), signals: s.child.signals, endings: endings(s.seen, key) },
      { aborts: 1, signals: ['SIGTERM'], endings: [] },
    )
  })
})

test('#607 a close that cannot stop the server says so to every caller, and still ends the stream', async () => {
  const s = await seat()
  s.child.kill = () => {
    throw new Error('not permitted')
  }
  const results = await Promise.allSettled([s.adapter.close('abandoned'), s.adapter.close('abandoned')])
  await s.reading
  assert.deepEqual(results.map((r) => r.status === 'rejected' && (r.reason as Error).message), ['not permitted', 'not permitted'])
  s.fake.server.closeAllConnections()
  s.fake.server.close()
})

test('#607 a server that has already gone is sent nothing', async () => {
  await withSeat({}, async (s) => {
    s.child.leave()
    await s.adapter.close('abandoned')
    assert.deepEqual(s.child.signals, [])
  })
})

test('#607 a command still unanswered when the seat closes fails then', async () => {
  await withSeat({}, async (s) => {
    s.fake.hooks.onPost = (route) => route === 'command'
    const ran = s.adapter.submitRaw('review').then(() => 'done', () => 'failed')
    await until('the command', () => s.fake.posted.some((p) => p.endsWith('/command')))
    await s.adapter.close('graceful')
    assert.equal(await ran, 'failed')
  })
})

test('#607 a server that never creates the session, or refuses to, is stopped, and the failure is kept', async () => {
  for (const [answer, says] of [
    [() => true, /not answering/],
    [(res: ServerResponse) => json(res, 'no room', 500), /no room/],
  ] as const) {
    const fake = fakeOpenCode()
    fake.hooks.onPost = (route, res) => route === 'session' && answer(res)
    const child = fakeChild()
    const start = OpenCodeApiAdapter.start({ cwd: '/tmp', role: 'implementer', readyMs: 200, spawnFn: spawnAnnouncing(await fake.ready, child) })
    await assert.rejects(start, says)
    assert.deepEqual(child.signals, ['SIGTERM'])
    fake.server.closeAllConnections()
    fake.server.close()
  }
})

// --- #607: a start that is called off ----------------------------------------------------------

const CALLED_OFF = new Error('called off')

/** Starts a seat, calls it off when `when` says to, and reports what became of it and its child. */
async function calledOff(when: (abort: () => void, fake: Seat['fake'], child: Child) => SpawnFn | void | Promise<SpawnFn | void>) {
  const fake = fakeOpenCode()
  const port = await fake.ready
  const child = fakeChild()
  const off = new AbortController()
  let spawned = 0
  const spawnFn = (await when(() => off.abort(CALLED_OFF), fake, child)) ?? spawnAnnouncing(port, child)
  const result = await OpenCodeApiAdapter.start({
    cwd: '/tmp',
    role: 'implementer',
    signal: off.signal,
    spawnFn: (...args) => (spawned++, spawnFn(...args)),
  }).then(() => 'started', (e: unknown) => e)
  fake.server.closeAllConnections()
  fake.server.close()
  return { result, spawned, signals: child.signals, posted: fake.posted }
}

test('#607 a start called off beforehand spawns nothing', async () => {
  assert.deepEqual(await calledOff((abort) => abort()), { result: CALLED_OFF, spawned: 0, signals: [], posted: [] })
})

test('#607 a start called off while waiting for the port stops the server', async () => {
  const silent = (abort: () => void, _fake: unknown, child: Child): SpawnFn => {
    setImmediate(abort)
    return (() => child) as unknown as SpawnFn
  }
  assert.deepEqual(await calledOff(silent), { result: CALLED_OFF, spawned: 1, signals: ['SIGTERM'], posted: [] })
})

test('#607 a start called off while the server is being spawned stops it at once', async () => {
  // Before there is anything to hear it: the signal has fired by the time it is listened to.
  const inSpawn = (abort: () => void, _fake: unknown, child: Child): SpawnFn => (() => (abort(), child)) as unknown as SpawnFn
  let result: Awaited<ReturnType<typeof calledOff>> | undefined
  const took = await timed(calledOff(inSpawn).then((r) => (result = r)))
  assert.deepEqual(result, { result: CALLED_OFF, spawned: 1, signals: ['SIGTERM'], posted: [] })
  assert.ok(took < PROMPT_MS, `took ${took} ms, and not the time a server has to start`)
})

test('#607 a start called off while the session is being created stops the server', async () => {
  const { posted, ...rest } = await calledOff((abort, fake) => {
    fake.hooks.onPost = (route) => route === 'session' && (abort(), true)
  })
  assert.deepEqual(rest, { result: CALLED_OFF, spawned: 1, signals: ['SIGTERM'] })
  assert.deepEqual(posted, ['POST /session'])
})

test('#607 a start called off once the session exists, but before the seat is handed over, stops the server', async (t) => {
  const create = OpenCodeClient.prototype.createSession
  const { posted, ...rest } = await calledOff((abort) => {
    t.mock.method(OpenCodeClient.prototype, 'createSession', async function (this: OpenCodeClient, signal?: AbortSignal) {
      const id = await create.call(this, signal)
      abort()
      return id
    })
  })
  assert.deepEqual(rest, { result: CALLED_OFF, spawned: 1, signals: ['SIGTERM'] })
  assert.deepEqual(posted, ['POST /session'], 'and never listened to')
})

test('#607 calling off a start that has finished does nothing to the seat', async () => {
  const off = new AbortController()
  await withSeat({ signal: off.signal }, async (s) => {
    off.abort(CALLED_OFF)
    await settle()
    assert.deepEqual({ signals: s.child.signals, state: s.adapter.state }, { signals: [], state: 'running' })
  })
})

test('#607 a seat that cannot be built stops the server it was for', async () => {
  const fake = fakeOpenCode()
  // The client, which is refused this address, and then the adapter.
  const badAddress = fakeChild()
  const bad = (() => {
    setImmediate(() => (badAddress as unknown as { stdout: EventEmitter }).stdout.emit('data', Buffer.from('listening on http://127.0.0.1:99999\n')))
    return badAddress
  }) as unknown as SpawnFn
  await assert.rejects(OpenCodeApiAdapter.start({ cwd: '/tmp', role: 'implementer', spawnFn: bad }))
  assert.deepEqual(badAddress.signals, ['SIGTERM'])

  const child = fakeChild()
  const extraNotices = { [Symbol.iterator]: () => { throw new Error('no notices') } } as unknown as string[]
  await assert.rejects(
    OpenCodeApiAdapter.start({ cwd: '/tmp', role: 'implementer', extraNotices, spawnFn: spawnAnnouncing(await fake.ready, child) }),
    /no notices/,
  )
  assert.deepEqual(child.signals, ['SIGTERM'])
  fake.server.closeAllConnections()
  fake.server.close()
})

test('#607 once the server has exited nothing is posted to its port, which may be another server’s', async () => {
  for (const how of ['close', 'cancel'] as const) {
    await withSeat({}, async (s) => {
      await s.adapter.send('one', SEND)
      // The fake goes on listening where the server was, as whatever took the port would.
      s.child.leave()
      const took = await timed(how === 'close' ? s.adapter.close('graceful') : s.adapter.cancel())
      assert.ok(took < PROMPT_MS, `took ${took} ms`)
      assert.deepEqual({ aborts: aborts(s), signals: s.child.signals }, { aborts: 0, signals: [] })
    })
  }
})

/** Ends a close whose waits a test held, so that one that fails says why and not that it hung. */
const letGo = (s: Seat, held: Array<() => void>): void => {
  s.child.leave()
  for (const go of held) go()
}

test('#629 a close is bounded at 2 s for the turn and then 2 s for the server, and by nothing else', async (t) => {
  await withSeat({}, async (s) => {
    await s.adapter.send('one', SEND)
    onAbort(s, () => true)
    s.child.kill = (signal) => {
      s.child.signals.push(signal)
      if (signal === 'SIGKILL') s.child.leave()
      return true
    }
    // Only the close's own waits are held. `fetch` keeps time by the same clock, and a stopped one
    // breaks it.
    const real = globalThis.setTimeout
    const held: Array<() => void> = []
    t.mock.method(globalThis, 'setTimeout', ((fn: () => void, ms?: number, ...args: []) =>
      ms === 2_000 ? (held.push(fn), undefined) : real(fn, ms, ...args)) as typeof setTimeout)
    try {
      let done = false
      const closing = s.adapter.close('abandoned').then(() => (done = true))
      await until('the abort', () => aborts(s) === 1)
      const now = async () => {
        await settle()
        return { waits: held.length, signals: [...s.child.signals], done }
      }
      assert.deepEqual(await now(), { waits: 1, signals: [], done: false }, 'for the turn')
      held[0]!()
      assert.deepEqual(await now(), { waits: 2, signals: ['SIGTERM'], done: false }, 'then for the server')
      held[1]!()
      await closing
      assert.deepEqual(await now(), { waits: 2, signals: ['SIGTERM', 'SIGKILL'], done: true })
    } finally {
      t.mock.restoreAll()
      letGo(s, held)
    }
  })
})

test('#629 the abort a close sends has 2 s of its own, and does not wait for a server that is slow to leave', async (t) => {
  await withSeat({}, async (s) => {
    await s.adapter.send('one', SEND)
    let open = false
    onAbort(s, (res) => {
      open = true
      res.on('close', () => (open = false))
      return true
    })
    s.child.kill = (signal) => (s.child.signals.push(signal), true)
    const real = globalThis.setTimeout
    const held: Array<() => void> = []
    const clock = new AbortController()
    const asked: number[] = []
    t.mock.method(globalThis, 'setTimeout', ((fn: () => void, ms?: number, ...args: []) =>
      ms === 2_000 ? (held.push(fn), undefined) : real(fn, ms, ...args)) as typeof setTimeout)
    t.mock.method(AbortSignal, 'timeout', (ms: number) => (asked.push(ms), clock.signal))
    try {
      let done = false
      const closing = s.adapter.close('abandoned').then(() => (done = true))
      await until('the abort', () => open)
      held[0]!()
      await until('the server to be told to leave', () => s.child.signals.length > 0)
      assert.deepEqual({ asked, open, done }, { asked: [CLOSE_WAIT_MS], open: true, done: false })
      clock.abort()
      await until('the request to end', () => !open)
      assert.deepEqual({ signals: s.child.signals, done }, { signals: ['SIGTERM'], done: false }, 'with the server still there')
      s.child.leave()
      await closing
    } finally {
      t.mock.restoreAll()
      letGo(s, held)
    }
  })
})

test('#607 a close is bounded when the event stream does not end as it is told to', { timeout: 8_000 }, async (t) => {
  const s = await seat()
  t.mock.method(AbortController.prototype, 'abort', () => {})
  try {
    const took = await timed(s.adapter.close('graceful'))
    assert.ok(took >= CLOSE_WAIT_MS - 50 && took < CLOSE_WAIT_MS * 2, `took ${took} ms`)
    assert.deepEqual(s.child.signals, ['SIGTERM'])
  } finally {
    t.mock.restoreAll()
    s.fake.server.closeAllConnections()
    s.fake.server.close()
  }
})

test('#607 a close that is quick leaves no timer to hold the process open', async (t) => {
  await withSeat({}, async (s) => {
    await s.adapter.send('one', SEND)
    onAbort(s, (res) => (pushAll(s.fake, STOPPED), json(res, 'true')))
    const [set, clear] = [globalThis.setTimeout, globalThis.clearTimeout]
    const waits = new Set<unknown>()
    let made = 0
    t.mock.method(globalThis, 'setTimeout', ((fn: () => void, ms?: number, ...args: []) => {
      const timer = set(fn, ms, ...args)
      if (ms === 2_000) (waits.add(timer), made++)
      return timer
    }) as typeof setTimeout)
    t.mock.method(globalThis, 'clearTimeout', ((timer?: NodeJS.Timeout) => (waits.delete(timer), clear(timer))) as typeof clearTimeout)
    try {
      await s.adapter.close('graceful')
      assert.deepEqual({ made, left: waits.size }, { made: 2, left: 0 })
    } finally {
      t.mock.restoreAll()
    }
  })
})

test('#607 whatever goes wrong while the turn is being stopped, the server is stopped', async (t) => {
  const s = await seat()
  const real = globalThis.setTimeout
  let broken = true
  t.mock.method(globalThis, 'setTimeout', ((fn: () => void, ms?: number, ...args: []) => {
    if (ms !== 2_000 || !broken) return real(fn, ms, ...args)
    broken = false
    throw new Error('no timer')
  }) as typeof setTimeout)
  try {
    await assert.rejects(s.adapter.close('graceful'), /no timer/)
    assert.deepEqual(s.child.signals, ['SIGTERM'])
    await s.reading
  } finally {
    t.mock.restoreAll()
    s.fake.server.closeAllConnections()
    s.fake.server.close()
  }
})

test('#607 a cancel still unanswered when a close is over fails then', async () => {
  await withSeat({}, async (s) => {
    await s.adapter.send('one', SEND)
    onAbort(s, () => true)
    const cancelling = s.adapter.cancel().catch(() => {})
    await until('the cancel', () => aborts(s) === 1)
    await s.adapter.close('abandoned')
    const took = await timed(cancelling)
    assert.ok(took < 500, `took ${took} ms more, and it had about 1,000 of its own left`)
  })
})

test('#629 a turn seen to stop while a cancel is unanswered is not waited for again', async () => {
  await withSeat({}, async (s) => {
    await s.adapter.send('one', SEND)
    onAbort(s, (res) => aborts(s) === 1 || json(res, 'true'))
    const cancelling = s.adapter.cancel().catch(() => {})
    await until('the cancel', () => aborts(s) === 1)
    pushAll(s.fake, IDLE)
    await settle()
    const took = await timed(s.adapter.close('abandoned'))
    assert.ok(took < PROMPT_MS, `took ${took} ms`)
    assert.equal(aborts(s), 2)
    await cancelling
  })
})

test('#629 a prompt refused during a close leaves no turn to wait for', async () => {
  await withSeat({}, async (s) => {
    let refuse = (): void => {}
    s.fake.hooks.onPost = (route, res) => {
      if (route === 'abort') return json(res, 'true')
      if (route === 'prompt_async') refuse = () => void json(res, '{}', 500)
      return route === 'prompt_async'
    }
    const sent = s.adapter.send('one', SEND).catch(() => {})
    await until('the prompt', () => s.fake.posted.some((p) => p.endsWith('/prompt_async')))
    const closing = s.adapter.close('graceful')
    await until('the abort', () => aborts(s) === 1)
    await settle()
    refuse()
    const took = await timed(closing)
    assert.ok(took < PROMPT_MS, `took ${took} ms`)
    await sent
  })
})

test('#629 the error an abort brings is news when a cancel asked for it', async () => {
  await withSeat({}, async (s) => {
    await s.adapter.send('one', SEND)
    let answer = (): void => {}
    onAbort(s, (res) => ((answer = () => void json(res, 'true')), true))
    const cancelling = s.adapter.cancel()
    await until('the abort', () => aborts(s) === 1)
    pushAll(s.fake, STOPPED)
    await settle()
    const errors = s.seen.flatMap((e) => (e.type === 'error' ? [e.message] : []))
    answer()
    await cancelling
    assert.deepEqual(errors, ['MessageAbortedError: Aborted'])
  })
})

test('#607 the time a server has to start is the caller’s to set', async () => {
  const child = fakeChild()
  const start = OpenCodeApiAdapter.start({ cwd: '/tmp', role: 'implementer', readyMs: 50, spawnFn: (() => child) as unknown as SpawnFn })
  await assert.rejects(start, /did not announce a port within 50ms/)
})

test('#597 a cancel gives the server 3 s to answer, and no more', async (t) => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    onAbort(s, () => true)
    const clock = new AbortController()
    const asked: number[] = []
    t.mock.method(AbortSignal, 'timeout', (ms: number) => (asked.push(ms), clock.signal))
    let done = false
    const cancelling = s.adapter.cancel().then(() => (done = true))
    await until('the abort', () => aborts(s) === 1)
    await settle()
    assert.deepEqual({ asked, done }, { asked: [3_000], done: false })
    clock.abort()
    await cancelling
    await settle()
    assert.deepEqual(endings(s.seen, key), ['cancelled/assumed open'])
    t.mock.restoreAll()
  })
})

test('#607 a rotation that rolls back stops the replacement, mid-turn, and gives the original back', async () => {
  const handoff = ['BRIEF', 'STATE', 'DECISIONS', 'EVIDENCE', 'FILES', 'DISAGREEMENT', 'NEXT'].map((h) => `## ${h}\n- none`).join('\n\n')
  await withSeat({}, async (old) => {
    await withSeat({}, async (replacement) => {
      onAbort(replacement, (res) => {
        pushAll(replacement.fake, STOPPED)
        return json(res, 'true')
      })
      const result = await rotate({
        old: old.adapter,
        advisor: old.adapter,
        reason: 'a test',
        deps: {
          root: tmpdir(),
          checks: [],
          startReplacement: async () => replacement.adapter,
          exchange: async (session) => {
            if (session !== replacement.adapter) return handoff
            await session.send('prove it', SEND)
            throw new Error('no answer')
          },
        },
      })
      await replacement.reading
      assert.equal(result.status, 'rolled_back')
      assert.deepEqual(
        {
          replacement: [replacement.adapter.state, aborts(replacement), replacement.child.signals, endings(replacement.seen, turnKeys(replacement.seen)[0])],
          original: [old.adapter.state, aborts(old), old.child.signals],
        },
        { replacement: ['terminated', 1, ['SIGTERM'], []], original: ['running', 0, []] },
      )
      await old.adapter.send('carry on', SEND)
    })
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

// --- #609: reasoning streams exactly as a reply does, and is not one ------------------------------

const PRIVATE = 'PRIVATE-REASONING'
const thinks = (n: number, part = `prt_think_${n}`, message?: string): unknown[] =>
  streamed(at(n, part, message), 'reasoning', 'weighing ', PRIVATE, ' again')

/** One turn's text, joined as the relay joins it when it rebuilds a report from the stream. */
const reportOf = (seen: AgentEvent[], key: unknown): string =>
  seen.flatMap((e) => (e.type === 'message' && e.turnKey === key ? [e.text.trim()] : [])).filter(Boolean).join('\n\n')
const thinkingOf = (seen: AgentEvent[], key: unknown): AgentEvent[] =>
  seen.filter((e) => e.type === 'thinking' && e.turnKey === key)
const leaks = (seen: AgentEvent[]): boolean => JSON.stringify(seen).includes(PRIVATE)

test('#609 reasoning is thinking, and only the reply is a message', async () => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('Reply with exactly THIRD', SEND)
    pushAll(s.fake, [...takenUp(s.fake, 0), ...thinks(0), ...says(0, 'TH', 'IRD'), finished(s.fake, 0), ...IDLE])
    await settle()
    assert.deepEqual(
      { report: reportOf(s.seen, key), thought: thinkingOf(s.seen, key).length > 0, leaks: leaks(s.seen), endings: endings(s.seen, key) },
      { report: 'THIRD', thought: true, leaks: false, endings: ['completed/proven'] },
    )
  })
})

test('#609 a turn that only reasons says nothing, and still completes', async () => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    pushAll(s.fake, [...takenUp(s.fake, 0), ...thinks(0), finished(s.fake, 0), ...IDLE])
    await settle()
    assert.deepEqual(
      { messages: s.seen.filter((e) => e.type === 'message').length, thought: thinkingOf(s.seen, key).length > 0, endings: endings(s.seen, key) },
      { messages: 0, thought: true, endings: ['completed/proven'] },
    )
  })
})

test('#609 reasoning and reply deltas that interleave are told apart by their part', async () => {
  // Not recorded: parts never overlapped. Nothing in a delta promises that they will not.
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    const [thought, reply] = [at(0, 'prt_think'), at(0)]
    pushAll(s.fake, [
      ...takenUp(s.fake, 0),
      partOpens(thought, 'reasoning'), partOpens(reply, 'text'),
      partAdds(thought, PRIVATE), partAdds(reply, 'one '),
      partAdds(thought, PRIVATE), partAdds(reply, 'two'),
      partCloses(thought, 'reasoning', PRIVATE + PRIVATE), partCloses(reply, 'text', 'one two'),
      finished(s.fake, 0), ...IDLE,
    ])
    await settle()
    assert.deepEqual({ report: reportOf(s.seen, key), leaks: leaks(s.seen) }, { report: 'one two', leaks: false })
  })
})

for (const [what, reasons, gapMs] of [
  // The model with reasoning off: the replies run together without any.
  ['no reasoning, all within one flush', false, 0],
  ['reasoning before each, all within one flush', true, 0],
  ['reasoning before each, a flush apart', true, FLUSH_SETTLE_MS],
] as const) {
  test(`#609 what is said before and after a tool stays two lines (${what})`, async () => {
    await withSeat({}, async (s) => {
      const key = await s.adapter.send('read it', SEND)
      const tool = (status: string): unknown =>
        event('message.part.updated', {
          part: { id: 'prt_tool', messageID: 'msg_reply_0', sessionID: 'ses_fake', type: 'tool', tool: 'bash', callID: 'call_1', state: { status } },
        })
      const before = "I'll read the file."
      pushAll(s.fake, [
        ...takenUp(s.fake, 0),
        ...(reasons ? thinks(0) : []),
        partOpens(at(0), 'text'), partAdds(at(0), before),
        // Recorded: the text before a tool is closed only after the tool has been announced.
        tool('pending'), tool('running'), partCloses(at(0), 'text', before), tool('completed'),
        step(s.fake, 0, 'msg_reply_0', { finish: 'tool-calls' }),
      ])
      await settle(gapMs)
      const next = 'msg_reply_0b'
      pushAll(s.fake, [
        event('message.updated', { info: { id: next, sessionID: 'ses_fake', role: 'assistant', parentID: promptId(s.fake, 0) } }),
        ...(reasons ? thinks(0, 'prt_think_0b', next) : []),
        ...streamed(at(0, 'prt_0b', next), 'text', 'It says ', 'blue.'),
        step(s.fake, 0, next, { finish: 'stop' }),
        ...IDLE,
      ])
      await settle()
      assert.match(reportOf(s.seen, key), /^I'll read the file\.\n+It says blue\.$/)
      assert.deepEqual(
        { thought: thinkingOf(s.seen, key).length > 0, leaks: leaks(s.seen), endings: endings(s.seen, key) },
        { thought: reasons, leaks: false, endings: ['completed/proven'] },
      )
    })
  })
}

test('#609 only a text part speaks: a delta for any other kind is neither a reply nor reasoning', async () => {
  // None was recorded streaming. A delta looks the same whatever it belongs to, so it is the part that decides.
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    pushAll(s.fake, [
      ...takenUp(s.fake, 0),
      ...['tool', 'step-start', 'step-finish', 'a-kind-nobody-has-seen'].flatMap((type) => streamed(at(0, `prt_${type}`), type, `<${type}>`)),
      ...says(0, 'the reply'), finished(s.fake, 0), ...IDLE,
    ])
    await settle()
    assert.deepEqual(
      { report: reportOf(s.seen, key), thinking: thinkingOf(s.seen, key).length },
      { report: 'the reply', thinking: 0 },
    )
  })
})

test('#609 the prompt is announced as a text part too, and is not the seat speaking', async () => {
  // Recorded: it arrives whole, in an update with no deltas, under the user's message.
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('the prompt itself', SEND)
    const [echo, ...rest] = answered(s.fake, 0, 'the reply')
    const prompt = event('message.part.updated', {
      part: { id: 'prt_prompt', messageID: promptId(s.fake, 0), sessionID: 'ses_fake', type: 'text', text: 'the prompt itself' },
    })
    pushAll(s.fake, [echo, prompt, ...rest])
    await settle()
    assert.equal(reportOf(s.seen, key), 'the reply')
  })
})

test('#609 each turn’s reasoning and reply are its own', async () => {
  await withSeat({}, async (s) => {
    const keys: unknown[] = []
    for (const [n, text] of ['first', 'second'].entries()) {
      keys.push(await s.adapter.send(text, SEND))
      pushAll(s.fake, [...takenUp(s.fake, n), ...thinks(n), ...says(n, text), finished(s.fake, n), ...IDLE])
      await settle()
    }
    assert.deepEqual(
      { reports: keys.map((k) => reportOf(s.seen, k)), thought: keys.map((k) => thinkingOf(s.seen, k).length > 0), leaks: leaks(s.seen) },
      { reports: ['first', 'second'], thought: [true, true], leaks: false },
    )
  })
})

test('#609 an old turn’s parts, announced in it and still streaming after it, are not the next turn’s', async () => {
  await withSeat({}, async (s) => {
    const [thought, reply] = [at(0, 'prt_think'), at(0)]
    await s.adapter.send('one', SEND)
    pushAll(s.fake, [...takenUp(s.fake, 0), partOpens(thought, 'reasoning'), partOpens(reply, 'text')])
    await settle()
    await s.adapter.cancel()
    // Between turns there is no open turn to hold text against, and reasoning is still not text.
    pushAll(s.fake, [partAdds(thought, PRIVATE)])
    await settle()
    const second = await s.adapter.send('two', SEND)
    pushAll(s.fake, [...takenUp(s.fake, 1), partAdds(thought, PRIVATE), partAdds(reply, 'old text')])
    await settle(FLUSH_SETTLE_MS)
    assert.equal(thinkingOf(s.seen, second).length, 0, 'the old turn’s reasoning is not this one’s')
    pushAll(s.fake, [...thinks(1), partAdds(reply, 'old text'), ...says(1, 'new'), finished(s.fake, 1), ...IDLE])
    await settle()
    assert.deepEqual(
      { report: reportOf(s.seen, second), thought: thinkingOf(s.seen, second).length > 0, leaks: leaks(s.seen), endings: endings(s.seen, second) },
      { report: 'new', thought: true, leaks: false, endings: ['completed/proven'] },
    )
  })
})

test('#609 a long stretch of reasoning is a few thinking events that carry nothing', async () => {
  // Coalesced for #219's reason, and `ThinkingEvent` carries nothing so that nothing can render it.
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    const [thought, reply] = [at(0, 'prt_think'), at(0)]
    pushAll(s.fake, [...takenUp(s.fake, 0), partOpens(thought, 'reasoning')])
    for (let i = 0; i < 10; i++) {
      pushAll(s.fake, Array.from({ length: 20 }, () => partAdds(thought, `${PRIVATE} `)))
      await settle(50)
    }
    const whileThinking = thinkingOf(s.seen, key)
    pushAll(s.fake, [partCloses(thought, 'reasoning', `${PRIVATE} `.repeat(200)), partOpens(reply, 'text')])
    pushAll(s.fake, Array.from({ length: 200 }, () => partAdds(reply, 'w ')))
    pushAll(s.fake, [partCloses(reply, 'text', 'w '.repeat(200)), finished(s.fake, 0), ...IDLE])
    await settle()
    const thinking = thinkingOf(s.seen, key)
    const messages = s.seen.filter((e) => e.type === 'message').length
    assert.ok(whileThinking.length > 0, 'it is said while the seat is still reasoning, not once it has finished')
    assert.ok(thinking.length <= 10, `200 deltas of reasoning became ${thinking.length} events`)
    assert.ok(messages >= 1 && messages <= 3, `200 deltas of reply became ${messages} messages`)
    for (const e of thinking) assert.deepEqual(Object.keys(e).sort(), ['at', 'provisional', 'seq', 'turnKey', 'type'])
    assert.equal(reportOf(s.seen, key), 'w '.repeat(200).trim())
  })
})

test('#609 reasoning keeps the silence clock off, delta by delta, and stopping lets it fire', async () => {
  await withSeat(GO_QUIET, async (s) => {
    const key = await s.adapter.send('think hard', SEND)
    const thought = at(0, 'prt_think')
    pushAll(s.fake, [...takenUp(s.fake, 0), partOpens(thought, 'reasoning')])
    // Deltas alone, for twice the silence budget: an announcement would refresh the clock by itself.
    for (let i = 0; i < 5; i++) {
      await settle(120)
      pushAll(s.fake, [partAdds(thought, PRIVATE)])
    }
    await settle(30)
    assert.deepEqual(endings(s.seen, key), [], 'a seat that is reasoning is working')
    await until('the deadline', () => endings(s.seen, key).length > 0)
    assert.deepEqual(
      { endings: endings(s.seen, key), messages: s.seen.filter((e) => e.type === 'message').length, thought: thinkingOf(s.seen, key).length > 0 },
      { endings: [OPEN], messages: 0, thought: true },
    )
  })
})

// --- #609: a delta whose part, or whose message, is not known yet ---------------------------------
//
// NOT recorded: all 176 deltas came after both. But showing one on a guess is how reasoning got out,
// and dropping one on a guess would lose a reply, so it is held until the stream says what it is.

const unknown = at(0, 'prt_unknown')
/** Everything said on any turn or none, since a late release could land on either. */
const allText = (seen: AgentEvent[]): string => seen.flatMap((e) => (e.type === 'message' ? [e.text] : [])).join('')
/** Warnings about what could not be identified. No test using this has the server report an error. */
const warnings = (seen: AgentEvent[]) => seen.filter((e): e is Extract<AgentEvent, { type: 'error' }> => e.type === 'error')

/** The same, where the turn before did end on an error the server reported. */
const warningsAfter = (seen: AgentEvent[], key: unknown) => warnings(seen.slice(seen.findIndex((e) => e.type === 'turn_start' && e.turnKey === key)))

/** One warning, not fatal, that says what it is about without quoting it. */
function assertWarned(seen: AgentEvent[], when: string): void {
  const all = warnings(seen)
  assert.equal(all.length, 1, `${when}: one warning, however much was held; got ${JSON.stringify(all.map((e) => e.message.slice(0, 200)))}`)
  assert.equal(all[0]!.fatal, false, 'the seat can go on')
  assert.match(all[0]!.message, /\bpart/i, 'it says what was withheld')
  const turn = seen.findLast((e, i) => e.type === 'turn_start' && i < seen.indexOf(all[0]!))
  assert.equal(all[0]!.turnKey, turn?.turnKey, 'and which turn it is about, if any')
  assert.ok(!leaks(seen), 'and nothing withheld is in it or anywhere else')
}

for (const [what, type, resolved] of [
  ['an announcement', 'text', [partOpens(unknown, 'text'), partAdds(unknown, 'three'), partCloses(unknown, 'text', 'one two three')]],
  ['a closing update, which repeats the whole text', 'text', [partAdds(unknown, 'three'), partCloses(unknown, 'text', 'one two three')]],
  ['an announcement', 'reasoning', [partOpens(unknown, 'reasoning'), partAdds(unknown, 'three'), partCloses(unknown, 'reasoning', 'one two three')]],
  ['a closing update', 'reasoning', [partAdds(unknown, 'three'), partCloses(unknown, 'reasoning', 'one two three')]],
  ['an announcement', 'tool', [partOpens(unknown, 'tool')]],
] as const) {
  test(`#609 deltas ahead of their part are held, and ${what} says they were ${type}`, async () => {
    await withSeat({}, async (s) => {
      const key = await s.adapter.send('one', SEND)
      pushAll(s.fake, [...takenUp(s.fake, 0), partAdds(unknown, 'one '), partAdds(unknown, 'two ')])
      await settle(FLUSH_SETTLE_MS)
      assert.equal(allText(s.seen), '', 'nothing is shown before it is known to be a reply')
      pushAll(s.fake, [...resolved, ...says(0, 'Reply.'), finished(s.fake, 0), ...IDLE])
      await settle()
      assert.match(reportOf(s.seen, key), type === 'text' ? /^one two three\n*Reply\.$/ : /^Reply\.$/)
      assert.deepEqual(
        { thought: thinkingOf(s.seen, key).length > 0, warnings: warnings(s.seen).length, endings: endings(s.seen, key) },
        { thought: type === 'reasoning', warnings: 0, endings: ['completed/proven'] },
      )
    })
  })
}

test('#609 held text keeps its place among the parts around it', async () => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    const [a, b, c] = [at(0, 'prt_a'), at(0, 'prt_b'), at(0, 'prt_c')]
    pushAll(s.fake, [
      ...takenUp(s.fake, 0),
      partAdds(a, 'first'),
      partAdds(b, PRIVATE),
      ...streamed(c, 'text', 'third'),
      // Learned in the other order from the one they were said in.
      partOpens(b, 'reasoning'), partOpens(a, 'text'),
      finished(s.fake, 0), ...IDLE,
    ])
    await settle()
    assert.match(reportOf(s.seen, key), /^first\n*third$/)
    assert.deepEqual({ leaks: leaks(s.seen), warnings: warnings(s.seen).length }, { leaks: false, warnings: 0 })
  })
})

test('#609 only an update for the same part, message and session says what a held delta is', async () => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    pushAll(s.fake, [
      ...takenUp(s.fake, 0),
      partAdds(unknown, PRIVATE),
      partOpens({ ...unknown, sessionID: 'ses_someone_else' }, 'text'),
      partOpens({ ...unknown, messageID: 'msg_someone_else' }, 'text'),
      partOpens({ ...unknown, partID: 'prt_someone_else' }, 'text'),
      ...says(0, 'the reply'),
    ])
    await settle(FLUSH_SETTLE_MS)
    assert.equal(leaks(s.seen), false)
    pushAll(s.fake, [finished(s.fake, 0), ...IDLE])
    await settle()
    assertWarned(s.seen, 'none of them matched')
    assert.deepEqual({ report: reportOf(s.seen, key), endings: endings(s.seen, key) }, { report: 'the reply', endings: ['completed/proven'] })
  })
})

test('#609 another session’s unknown deltas are neither held here nor warned about', async () => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    pushAll(s.fake, [...takenUp(s.fake, 0), partAdds({ ...unknown, sessionID: 'ses_someone_else' }, PRIVATE), ...says(0, 'mine'), finished(s.fake, 0), ...IDLE])
    await settle()
    assert.deepEqual({ report: reportOf(s.seen, key), warnings: warnings(s.seen).length, leaks: leaks(s.seen) }, { report: 'mine', warnings: 0, leaks: false })
  })
})

for (const [whose, parent] of [['this turn’s', 1], ['an old turn’s', 0]] as const) {
  test(`#609 a part of a message nobody has placed is held until it turns out to be ${whose}`, async () => {
    await withSeat({}, async (s) => {
      await s.adapter.send('one', SEND)
      pushAll(s.fake, answered(s.fake, 0, 'first'))
      await settle()
      const second = await s.adapter.send('two', SEND)
      const message = 'msg_unplaced'
      pushAll(s.fake, [
        ...takenUp(s.fake, 1),
        ...streamed(at(1, 'prt_t', message), 'reasoning', PRIVATE),
        ...streamed(at(1, 'prt_u', message), 'text', 'unplaced'),
      ])
      await settle(FLUSH_SETTLE_MS)
      assert.deepEqual(
        { report: reportOf(s.seen, second), thinking: thinkingOf(s.seen, second).length },
        { report: '', thinking: 0 },
        'credited to nobody until its message says which prompt it answers',
      )
      pushAll(s.fake, [
        event('message.updated', { info: { id: message, sessionID: 'ses_fake', role: 'assistant', parentID: promptId(s.fake, parent) } }),
        ...says(1, 'Reply.'), finished(s.fake, 1), ...IDLE,
      ])
      await settle()
      assert.match(reportOf(s.seen, second), parent === 1 ? /^unplaced\n*Reply\.$/ : /^Reply\.$/)
      assert.deepEqual(
        { thought: thinkingOf(s.seen, second).length > 0, warnings: warnings(s.seen).length, leaks: leaks(s.seen), endings: endings(s.seen, second) },
        { thought: parent === 1, warnings: 0, leaks: false, endings: ['completed/proven'] },
      )
    })
  })
}

for (const [what, deltas] of [
  ['in a few large deltas', Array.from({ length: 40 }, () => PRIVATE.padEnd(50_000, '.'))],
  ['in very many small ones', Array.from({ length: 20_000 }, () => PRIVATE)],
] as const) {
  test(`#609 what is held is bounded: too much (${what}) is given up with one warning, while the turn goes on`, async () => {
    await withSeat({}, async (s) => {
      const key = await s.adapter.send('one', SEND)
      pushAll(s.fake, [...takenUp(s.fake, 0), ...says(0, 'before')])
      pushAll(s.fake, deltas.map((d) => partAdds(unknown, d)))
      await until('the warning', () => warnings(s.seen).length > 0)
      assert.deepEqual(endings(s.seen, key), [], 'said while the turn is open, not saved for its end')
      // Learned too late to be whole. A tail of it passed off as the reply would be worse than none.
      pushAll(s.fake, [partOpens(unknown, 'reasoning'), partAdds(unknown, PRIVATE), ...streamed(at(0, 'prt_after'), 'text', 'after'), finished(s.fake, 0), ...IDLE])
      await until('the ending', () => endings(s.seen, key).length > 0)
      assertWarned(s.seen, 'overflow')
      assert.match(reportOf(s.seen, key), /^before\n*after$/, 'what is known to be the reply is untouched')
      assert.deepEqual(endings(s.seen, key), ['completed/proven'])
    })
  })
}

test('#609 an ordinary amount held is not too much', async () => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    const text = Array.from({ length: 100 }, (_, i) => `word${i} `)
    pushAll(s.fake, [...takenUp(s.fake, 0), ...text.map((d) => partAdds(unknown, d)), partOpens(unknown, 'text'), finished(s.fake, 0), ...IDLE])
    await settle()
    assert.deepEqual({ report: reportOf(s.seen, key), warnings: warnings(s.seen).length }, { report: text.join('').trim(), warnings: 0 })
  })
})

test('#609 a turn that goes idle with something unidentified says so, keeps its reply, and is still completed', async () => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    pushAll(s.fake, [...takenUp(s.fake, 0), partAdds(unknown, PRIVATE), ...says(0, 'the reply'), finished(s.fake, 0), ...IDLE])
    await settle()
    assertWarned(s.seen, 'idle')
    const ended = s.seen.findIndex((e) => e.type === 'turn_end')
    assert.ok(s.seen.findIndex((e) => e.type === 'error') < ended, 'before the ending, so it is read with it')
    assert.ok(s.seen.findIndex((e) => e.type === 'message') < ended, 'and so is the reply that was waiting behind it')
    // Nothing is left to hold it for. Learned now, or more of it, it belongs to no open turn.
    pushAll(s.fake, [partOpens(unknown, 'text'), partAdds(unknown, PRIVATE), partAdds(at(0, 'prt_more'), PRIVATE)])
    await settle(FLUSH_SETTLE_MS)
    assertWarned(s.seen, 'after the turn')
    assert.deepEqual({ report: reportOf(s.seen, key), endings: endings(s.seen, key) }, { report: 'the reply', endings: ['completed/proven'] })
  })
})

test('#609 held deltas are still the seat working', async () => {
  await withSeat(GO_QUIET, async (s) => {
    const key = await s.adapter.send('one', SEND)
    pushAll(s.fake, takenUp(s.fake, 0))
    for (let i = 0; i < 5; i++) {
      await settle(120)
      pushAll(s.fake, [partAdds(unknown, PRIVATE)])
    }
    await settle(30)
    assert.deepEqual({ endings: endings(s.seen, key), leaks: leaks(s.seen) }, { endings: [], leaks: false })
  })
})

/** A silence deadline reached with one delta held behind a reply that is known. */
async function heldPastDeadline(held: string, body: (s: Seat, key: unknown) => Promise<void>): Promise<void> {
  await withSeat(GO_QUIET, async (s) => {
    const key = await s.adapter.send('one', SEND)
    pushAll(s.fake, [...takenUp(s.fake, 0), ...says(0, 'known.'), partAdds(unknown, held)])
    await until('the deadline', () => endings(s.seen, key).length > 0)
    await body(s, key)
  })
}

for (const type of ['text', 'reasoning']) {
  test(`#609 a deadline warns of what is held and keeps it, because a later announcement can still say it was ${type}`, async () => {
    const held = type === 'text' ? 'late words' : PRIVATE
    await heldPastDeadline(held, async (s, key) => {
      assertWarned(s.seen, 'deadline')
      assert.ok(!allText(s.seen).includes(held))
      assert.ok(s.seen.findIndex((e) => e.type === 'error') < s.seen.findIndex((e) => e.type === 'turn_end'))
      assert.deepEqual({ report: reportOf(s.seen, key), endings: endings(s.seen, key) }, { report: 'known.', endings: [OPEN] })

      pushAll(s.fake, [partOpens(unknown, type), partCloses(unknown, type, held), finished(s.fake, 0), ...IDLE])
      await settle()
      assertWarned(s.seen, 'identified after it')
      assert.match(reportOf(s.seen, key), type === 'text' ? /^known\.\n*late words$/ : /^known\.$/)
      assert.deepEqual(
        { thought: thinkingOf(s.seen, key).length > 0, endings: endings(s.seen, key) },
        { thought: type === 'reasoning', endings: [OPEN, 'withdraws 0', 'completed/proven'] },
      )
    })
  })
}

test('#609 a stream lost mid-turn with something unidentified says so, and the turn is still lost rather than completed', async () => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    pushAll(s.fake, [...takenUp(s.fake, 0), partAdds(unknown, PRIVATE), ...says(0, 'the reply')])
    await settle()
    s.fake.endStream()
    await settle(150)
    assertWarned(s.seen, 'stream lost')
    assert.ok(s.seen.findIndex((e) => e.type === 'error') < s.seen.findIndex((e) => e.type === 'turn_end'))
    assert.deepEqual({ report: reportOf(s.seen, key), endings: endings(s.seen, key) }, { report: 'the reply', endings: ['transport_lost/uncertain open'] })
  })
})

test('#609 a stream lost after a deadline warns of what arrived since, and changes no ending', async () => {
  // The turn has its ending already, so nothing is settled here and the warning has to come by itself.
  await pastDeadline(async (s, key) => {
    pushAll(s.fake, [...takenUp(s.fake, 0), partAdds(unknown, PRIVATE), ...says(0, 'late reply')])
    await settle()
    assert.equal(warnings(s.seen).length, 0, 'precondition: nothing has given up on it yet')
    s.fake.endStream()
    await settle(150)
    assertWarned(s.seen, 'stream lost after the deadline')
    assert.deepEqual(
      { report: reportOf(s.seen, key), endings: endings(s.seen, key), second: await trySend(s, 'two') },
      { report: 'late reply', endings: [OPEN], second: 'refused' },
    )
  })
})

test('#609 what a deadline already warned of is not warned of again when the stream is lost', async () => {
  await heldPastDeadline(PRIVATE, async (s, key) => {
    s.fake.endStream()
    await settle(150)
    assertWarned(s.seen, 'deadline, then stream lost')
    assert.deepEqual(endings(s.seen, key), [OPEN])
  })
})

/** A turn with a reply that is known, waiting behind a delta that is not. */
async function queuedBehindUnknown(held: string, body: (s: Seat, key: unknown) => Promise<void>, opts: Parameters<typeof seat>[0] = {}): Promise<void> {
  await withSeat(opts, async (s) => {
    const key = await s.adapter.send('one', SEND)
    pushAll(s.fake, [...takenUp(s.fake, 0), partAdds(unknown, held), ...says(0, 'known reply')])
    await settle()
    await body(s, key)
  })
}

test('#609 a reply that is known, behind something that is not, waits through a deadline and comes out in order', async () => {
  await queuedBehindUnknown('first words.', async (s, key) => {
    await until('the deadline', () => endings(s.seen, key).length > 0)
    assertWarned(s.seen, 'deadline')
    assert.equal(reportOf(s.seen, key), '', 'the turn may go on, and out of order it could not be put back')
    pushAll(s.fake, [partOpens(unknown, 'text')])
    await settle(FLUSH_SETTLE_MS)
    assert.match(reportOf(s.seen, key), /^first words\.\n*known reply$/)
    pushAll(s.fake, [finished(s.fake, 0), ...IDLE])
    await settle()
    assertWarned(s.seen, 'recovered')
    assert.deepEqual(endings(s.seen, key), [OPEN, 'withdraws 0', 'completed/proven'])
  }, GO_QUIET)
})

for (const [what, finish, after] of [
  ['the turn goes idle', async (s: Seat) => { pushAll(s.fake, [finished(s.fake, 0), ...IDLE]); await settle() }, [OPEN, 'withdraws 0', 'completed/proven']],
  ['the stream is lost', async (s: Seat) => { s.fake.endStream(); await settle(150) }, [OPEN]],
  ['the seat is abandoned', async (s: Seat) => { await s.adapter.close('abandoned'); await settle() }, [OPEN]],
  ['the seat is closed', async (s: Seat) => { await s.adapter.close('graceful'); await settle() }, [OPEN, 'withdraws 0', 'timed_out/uncertain']],
] as const) {
  test(`#609 a known reply still waiting after a deadline is not lost when ${what}`, async () => {
    await queuedBehindUnknown(PRIVATE, async (s, key) => {
      await until('the deadline', () => endings(s.seen, key).length > 0)
      await finish(s)
      assertWarned(s.seen, what)
      assert.deepEqual({ report: reportOf(s.seen, key), endings: endings(s.seen, key) }, { report: 'known reply', endings: after })
    }, GO_QUIET)
  })
}

test('#609 cancelling with something unidentified warns of it, keeps the known reply, and is still cancelled', async () => {
  await queuedBehindUnknown(PRIVATE, async (s, key) => {
    await s.adapter.cancel()
    await settle()
    assertWarned(s.seen, 'cancel')
    const ended = s.seen.findIndex((e) => e.type === 'turn_end')
    for (const type of ['error', 'message']) assert.ok(s.seen.findIndex((e) => e.type === type) < ended, `${type} comes before the ending`)
    assert.deepEqual({ report: reportOf(s.seen, key), endings: endings(s.seen, key) }, { report: 'known reply', endings: ['cancelled/proven'] })
  })
})

for (const mode of ['graceful', 'abandoned'] as const) {
  test(`#609 a ${mode} close mid-turn with something unidentified warns of it and keeps the known reply`, async () => {
    await queuedBehindUnknown(PRIVATE, async (s, key) => {
      await s.adapter.close(mode)
      await settle()
      assertWarned(s.seen, mode)
      assert.deepEqual({ report: reportOf(s.seen, key), endings: endings(s.seen, key) }, { report: 'known reply', endings: [] })
    })
  })
}

test('#609 how many things are held is bounded too, however small each is', async () => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    pushAll(s.fake, takenUp(s.fake, 0))
    pushAll(s.fake, Array.from({ length: 3_000 }, (_, i) => partAdds(at(0, `prt_many_${i}`), '.')))
    pushAll(s.fake, says(0, 'known reply'))
    await until('the warning', () => warnings(s.seen).length > 0)
    assert.deepEqual(endings(s.seen, key), [])
    pushAll(s.fake, [finished(s.fake, 0), ...IDLE])
    await until('the ending', () => endings(s.seen, key).length > 0)
    assertWarned(s.seen, 'count')
    assert.equal(reportOf(s.seen, key), 'known reply')
  })
})

test('#609 a reply to a message this adapter did not send is this turn’s, as it always was', async () => {
  // The server can put user messages of its own into a turn, and quotes those as the parent. Not recorded.
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    const reply = 'msg_continued'
    pushAll(s.fake, [
      ...takenUp(s.fake, 0),
      event('message.updated', { info: { id: reply, sessionID: 'ses_fake', role: 'assistant', parentID: 'msg_the_servers_own' } }),
      ...streamed(at(0, 'prt_t', reply), 'reasoning', PRIVATE),
      ...streamed(at(0, 'prt_c', reply), 'text', 'carried on'),
      finished(s.fake, 0), ...IDLE,
    ])
    await settle()
    assert.deepEqual(
      { report: reportOf(s.seen, key), warnings: warnings(s.seen).length, leaks: leaks(s.seen) },
      { report: 'carried on', warnings: 0, leaks: false },
    )
  })
})

test('#609 what a command says with no turn open is still shown, and what it reasons is not', async () => {
  await withSeat({}, async (s) => {
    await s.adapter.submitRaw('/review')
    const reply = 'msg_command_reply'
    pushAll(s.fake, [
      event('message.updated', { info: { id: reply, sessionID: 'ses_fake', role: 'assistant', parentID: 'msg_command' } }),
      ...streamed(at(0, 'prt_t', reply), 'reasoning', PRIVATE),
      ...streamed(at(0, 'prt_c', reply), 'text', 'looks fine'),
    ])
    await settle(FLUSH_SETTLE_MS)
    assert.deepEqual({ text: allText(s.seen), leaks: leaks(s.seen) }, { text: 'looks fine', leaks: false })
  })
})

// --- #609: a command's output, which belongs to no turn -------------------------------------------

const COMMAND = 'msg_command'
const ANSWER = 'msg_command_reply'
const ofCommand = (partID: string): PartPlace => at(0, partID, ANSWER)
const userMessage = (id: string): unknown => event('message.updated', { info: { id, sessionID: 'ses_fake', role: 'user' } })
const replyTo = (parentID: string, id: string): unknown =>
  event('message.updated', { info: { id, sessionID: 'ses_fake', role: 'assistant', parentID } })
const COMMAND_TAKEN_UP = [userMessage(COMMAND), event('session.status', { status: { type: 'busy' } }), replyTo(COMMAND, ANSWER)]

/** A seat running a command, with no turn open. */
async function commanding(events: unknown[], body: (s: Seat) => Promise<void>): Promise<void> {
  await withSeat({}, async (s) => {
    await s.adapter.submitRaw('/review')
    pushAll(s.fake, [...COMMAND_TAKEN_UP, ...events])
    await settle()
    await body(s)
  })
}

for (const type of ['text', 'reasoning']) {
  test(`#609 a command’s deltas ahead of their part are held until a closing update says they were ${type}`, async () => {
    const held = type === 'text' ? 'looks ' : PRIVATE
    await commanding([partAdds(ofCommand('prt_c'), held), partAdds(ofCommand('prt_c'), 'fine')], async (s) => {
      await settle(FLUSH_SETTLE_MS)
      assert.equal(allText(s.seen), '')
      pushAll(s.fake, [partCloses(ofCommand('prt_c'), type, `${held}fine`), ...IDLE])
      await settle()
      assert.deepEqual(
        { text: allText(s.seen), warnings: warnings(s.seen).length, leaks: leaks(s.seen) },
        { text: type === 'text' ? 'looks fine' : '', warnings: 0, leaks: false },
      )
    })
  })
}

for (const [what, finish] of [
  ['the session goes idle', async (s: Seat) => pushAll(s.fake, IDLE)],
  ['the stream is lost', async (s: Seat) => s.fake.endStream()],
  ['the seat is closed', (s: Seat) => s.adapter.close('graceful')],
  ['the seat is abandoned', (s: Seat) => s.adapter.close('abandoned')],
  ['a prompt is sent', async (s: Seat) => void (await s.adapter.send('next', SEND))],
] as const) {
  test(`#609 a command with something unidentified says so, and keeps what it is known to have said, when ${what}`, async () => {
    await commanding([partAdds(ofCommand('prt_c'), PRIVATE), ...streamed(ofCommand('prt_d'), 'text', 'looks fine')], async (s) => {
      assert.deepEqual({ text: allText(s.seen), warnings: warnings(s.seen).length }, { text: '', warnings: 0 }, 'it waits, in order')
      await finish(s)
      await settle(150)
      assertWarned(s.seen, what)
      assert.deepEqual(s.seen.flatMap((e) => (e.type === 'message' ? [[e.text, e.turnKey]] : [])), [['looks fine', undefined]])
      const started = s.seen.findIndex((e) => e.type === 'turn_start')
      if (started >= 0) assert.ok(s.seen.findIndex((e) => e.type === 'message') < started, 'before the turn that follows it')
    })
  })
}

test('#609 a command’s held output is bounded, and the tail of what was given up on is not shown as the whole', async () => {
  await commanding([...streamed(ofCommand('prt_a'), 'text', 'before')], async (s) => {
    pushAll(s.fake, Array.from({ length: 40 }, () => partAdds(ofCommand('prt_c'), PRIVATE.padEnd(50_000, '.'))))
    await until('the warning', () => warnings(s.seen).length > 0)
    pushAll(s.fake, [partOpens(ofCommand('prt_c'), 'text'), partAdds(ofCommand('prt_c'), 'the tail'), partCloses(ofCommand('prt_c'), 'text', 'all of it')])
    pushAll(s.fake, [...streamed(ofCommand('prt_d'), 'text', 'after'), ...IDLE])
    await settle()
    assertWarned(s.seen, 'overflow')
    assert.equal(allText(s.seen), 'beforeafter')
  })
})

test('#609 what a part was is forgotten when its command goes idle, even if the part never closed', async () => {
  const part = ofCommand('prt_c')
  await commanding([partOpens(part, 'text'), partAdds(part, 'first'), ...IDLE], async (s) => {
    assert.equal(allText(s.seen), 'first')
    // The same ids again. Remembered, they would be shown as text on the strength of the last command.
    pushAll(s.fake, [partAdds(part, PRIVATE)])
    await settle(FLUSH_SETTLE_MS)
    assert.equal(leaks(s.seen), false)
    pushAll(s.fake, IDLE)
    await settle()
    assertWarned(s.seen, 'the second command')
    pushAll(s.fake, [partAdds(part, PRIVATE), ...IDLE])
    await settle()
    assert.equal(warnings(s.seen).length, 2, 'each command warns for itself')
    assert.deepEqual({ text: allText(s.seen), leaks: leaks(s.seen) }, { text: 'first', leaks: false })
  })
})

test('#609 a command still streaming when a prompt is sent does not speak in its turn', async () => {
  const part = ofCommand('prt_c')
  await commanding([partOpens(part, 'text'), partAdds(part, 'command')], async (s) => {
    const key = await s.adapter.send('next', SEND)
    pushAll(s.fake, [
      ...takenUp(s.fake, 0),
      partAdds(part, 'old'), ...streamed(ofCommand('prt_d'), 'text', 'old'), ...streamed(ofCommand('prt_t'), 'reasoning', PRIVATE),
      // Another step of it, first heard of now.
      replyTo(COMMAND, 'msg_command_step'), ...streamed(at(0, 'prt_e', 'msg_command_step'), 'text', 'old'),
      ...says(0, 'new'), finished(s.fake, 0), ...IDLE,
    ])
    await settle()
    assert.deepEqual(
      { all: allText(s.seen), report: reportOf(s.seen, key), thinking: thinkingOf(s.seen, key).length, warnings: warnings(s.seen).length, endings: endings(s.seen, key) },
      { all: 'commandnew', report: 'new', thinking: 0, warnings: 0, endings: ['completed/proven'] },
    )
  })
})

test('#609 a closed turn’s leftovers are neither a command’s output nor the next turn’s', async () => {
  await withSeat({}, async (s) => {
    await s.adapter.send('one', SEND)
    // A message the server put into the turn, whose reply quotes it and not the prompt.
    pushAll(s.fake, [...takenUp(s.fake, 0), userMessage('msg_the_servers_own'), ...says(0, 'first'), finished(s.fake, 0), ...IDLE])
    await settle()
    const leftovers = (step: string): unknown[] => [
      partAdds(at(0), 'old'), ...streamed(at(0, 'prt_late'), 'text', 'old'), partAdds(at(0, 'prt_unannounced'), 'old'),
      replyTo('msg_the_servers_own', step), ...streamed(at(0, `prt_${step}`, step), 'text', 'old'),
    ]
    await s.adapter.submitRaw('/review')
    pushAll(s.fake, [...COMMAND_TAKEN_UP, ...leftovers('msg_step_a'), ...streamed(ofCommand('prt_c'), 'text', 'command'), ...IDLE])
    await settle()
    const second = await s.adapter.send('two', SEND)
    pushAll(s.fake, [...takenUp(s.fake, 1), ...leftovers('msg_step_b'), ...says(1, 'second'), finished(s.fake, 1), ...IDLE])
    await settle()
    assert.deepEqual(
      { all: allText(s.seen), second: reportOf(s.seen, second), warnings: warnings(s.seen).length, endings: endings(s.seen, second) },
      { all: 'firstcommandsecond', second: 'second', warnings: 0, endings: ['completed/proven'] },
    )
  })
})

test('#609 a command’s text is coalesced as a turn’s is', async () => {
  const part = ofCommand('prt_c')
  await commanding([partOpens(part, 'text'), ...Array.from({ length: 200 }, () => partAdds(part, 'w ')), partCloses(part, 'text', 'w '.repeat(200)), ...IDLE], async (s) => {
    const messages = s.seen.filter((e) => e.type === 'message').length
    assert.ok(messages >= 1 && messages <= 3, `200 deltas became ${messages} messages`)
    assert.equal(allText(s.seen), 'w '.repeat(200))
  })
})

// --- #609: deltas ahead of the prompt they answer, after a turn that may still be talking ---------

const OLD_STEP = 'msg_old_step'

for (const how of ['abort', 'failure'] as const) {
  test(`#609 after an ${how === 'abort' ? 'abort' : 'earlier failure'}, a reply that begins before its prompt is shown survives, once`, async () => {
    await afterBadEnding(how, async (s, second) => {
      // Nothing yet says whose: the last turn may still be talking.
      pushAll(s.fake, [...thinks(1), partAdds(at(1), 'early '), partOpens(at(1), 'text'), partAdds(at(1), 'words ')])
      await settle(FLUSH_SETTLE_MS)
      assert.deepEqual(
        { text: allText(s.seen), thinking: thinkingOf(s.seen, second).length },
        { text: '', thinking: 0 },
        'not credited to anybody yet',
      )
      pushAll(s.fake, [...takenUp(s.fake, 1), partAdds(at(1), 'and late'), partCloses(at(1), 'text', 'early words and late'), finished(s.fake, 1), ...IDLE])
      await settle()
      assert.deepEqual(
        { all: allText(s.seen), report: reportOf(s.seen, second), thought: thinkingOf(s.seen, second).length > 0, warnings: warningsAfter(s.seen, second).length, leaks: leaks(s.seen), endings: endings(s.seen, second) },
        { all: 'early words and late', report: 'early words and late', thought: true, warnings: 0, leaks: false, endings: ['completed/proven'] },
      )
    })
  })

  for (const [when, echoedFirst] of [['before the new prompt is shown', false], ['after it', true]] as const) {
    test(`#609 after an ${how === 'abort' ? 'abort' : 'earlier failure'}, early deltas that prove to be the old turn’s ${when} never enter the new one`, async () => {
      await afterBadEnding(how, async (s, second) => {
        const old = (part: string): PartPlace => at(0, part, OLD_STEP)
        const [echo, ...rest] = takenUp(s.fake, 1)
        pushAll(s.fake, [
          ...streamed(old('prt_old_t'), 'reasoning', PRIVATE), partAdds(at(1), 'new '), ...streamed(old('prt_old_u'), 'text', 'old'),
          partAdds(at(1), 'reply'),
        ])
        const proof = replyTo(promptId(s.fake, 0), OLD_STEP)
        pushAll(s.fake, echoedFirst ? [echo, proof, ...rest] : [proof, echo, ...rest])
        pushAll(s.fake, [partAdds(old('prt_old_u'), 'old'), partCloses(at(1), 'text', 'new reply'), finished(s.fake, 1), ...IDLE])
        await settle()
        assert.deepEqual(
          { all: allText(s.seen), report: reportOf(s.seen, second), thinking: thinkingOf(s.seen, second).length, warnings: warningsAfter(s.seen, second).length, leaks: leaks(s.seen), endings: endings(s.seen, second) },
          { all: 'new reply', report: 'new reply', thinking: 0, warnings: 0, leaks: false, endings: ['completed/proven'] },
        )
      })
    })
  }
}

test('#609 early deltas nobody has placed neither keep a guarded turn alive nor let an old idle end it', async () => {
  await afterBadEnding('abort', async (s, second) => {
    for (let i = 0; i < 5; i++) {
      pushAll(s.fake, [partAdds(at(1), 'word '), ...IDLE])
      await settle(120)
    }
    assert.deepEqual(endings(s.seen, second), [OPEN], 'they may be the old turn’s, which says nothing of this one')
    assertWarned(s.seen, 'the deadline')
    // Still held, so a reply that does turn up is whole.
    pushAll(s.fake, [...takenUp(s.fake, 1), partOpens(at(1), 'text'), finished(s.fake, 1), ...IDLE])
    await settle()
    assert.deepEqual(
      { report: reportOf(s.seen, second), endings: endings(s.seen, second) },
      { report: 'word word word word word', endings: [OPEN, 'withdraws 0', 'completed/proven'] },
    )
  }, GO_QUIET)
})

test('#609 once its prompt is shown, a guarded turn is still not kept alive by a message nobody has placed', async () => {
  await afterBadEnding('abort', async (s, second) => {
    pushAll(s.fake, takenUp(s.fake, 1).slice(0, 2))
    const stray = at(0, 'prt_old_u', OLD_STEP)
    for (let i = 0; i < 5; i++) {
      pushAll(s.fake, [partOpens(stray, 'text'), partAdds(stray, 'old')])
      await settle(120)
    }
    assert.deepEqual(endings(s.seen, second), [OPEN])
  }, GO_QUIET)
})

test('#609 early deltas are held within the same bounds, and a known reply outlives giving up on them', async () => {
  await afterBadEnding('abort', async (s, second) => {
    pushAll(s.fake, Array.from({ length: 40 }, () => partAdds(at(0, 'prt_old_u', OLD_STEP), PRIVATE.padEnd(50_000, '.'))))
    await until('the warning', () => warnings(s.seen).length > 0)
    pushAll(s.fake, answered(s.fake, 1, 'the reply'))
    await until('the ending', () => endings(s.seen, second).length > 0)
    assertWarned(s.seen, 'overflow')
    assert.deepEqual({ all: allText(s.seen), endings: endings(s.seen, second) }, { all: 'the reply', endings: ['completed/proven'] })
  })
})

test('#609 early deltas that are never placed are warned of, and the reply behind them is kept', async () => {
  await afterBadEnding('abort', async (s, second) => {
    pushAll(s.fake, [partAdds(at(0, 'prt_old_u', OLD_STEP), PRIVATE), ...answered(s.fake, 1, 'the reply')])
    await settle()
    assertWarned(s.seen, 'idle')
    assert.deepEqual({ all: allText(s.seen), endings: endings(s.seen, second) }, { all: 'the reply', endings: ['completed/proven'] })
  })
})

test('#609 a message first heard of while the new prompt is unseen is the old turn’s, whatever it answers', async () => {
  await afterBadEnding('abort', async (s, second) => {
    pushAll(s.fake, [
      replyTo('msg_nobody_knows', OLD_STEP), ...streamed(at(0, 'prt_old_u', OLD_STEP), 'text', 'old'),
      ...answered(s.fake, 1, 'new'),
    ])
    await settle()
    assert.deepEqual({ all: allText(s.seen), endings: endings(s.seen, second) }, { all: 'new', endings: ['completed/proven'] })
  })
})

test('#609 finishing an answer to a message the server put into a guarded turn does not finish the turn', async () => {
  await afterBadEnding('abort', async (s, second) => {
    const aside = event('message.updated', {
      info: { id: 'msg_aside', sessionID: 'ses_fake', role: 'assistant', parentID: 'msg_the_servers_own', finish: 'stop', time: { created: 1, completed: 2 } },
    })
    // The idle may be the aborted turn's, which is what the guard is for (#597).
    pushAll(s.fake, [...takenUp(s.fake, 1), userMessage('msg_the_servers_own'), aside, ...IDLE])
    await settle()
    assert.deepEqual(endings(s.seen, second), [])
    pushAll(s.fake, [...says(1, 'new'), finished(s.fake, 1), ...IDLE])
    await settle()
    assert.deepEqual({ report: reportOf(s.seen, second), endings: endings(s.seen, second) }, { report: 'new', endings: ['completed/proven'] })
  })
})

test('#609 a tool of a message nobody has placed does not keep a turn alive whose prompt is unseen', async () => {
  await afterBadEnding('abort', async (s, second) => {
    for (let i = 0; i < 5; i++) {
      pushAll(s.fake, [event('message.part.updated', { part: { id: 'prt_old_tool', type: 'tool', messageID: OLD_STEP, state: { status: 'running' } } }), event('session.status', { status: { type: 'busy' } })])
      await settle(120)
    }
    assert.deepEqual(endings(s.seen, second), [OPEN])
  }, GO_QUIET)
})

test('#609 an old turn’s text does not keep a turn alive whose prompt is unseen', async () => {
  await afterBadEnding('abort', async (s, second) => {
    for (let i = 0; i < 5; i++) {
      pushAll(s.fake, [partAdds(at(0), 'old')])
      await settle(120)
    }
    assert.deepEqual(endings(s.seen, second), [OPEN])
  }, GO_QUIET)
})

test('#609 in a turn that follows a clean one, a message nobody has placed is still the seat working', async () => {
  await withSeat(GO_QUIET, async (s) => {
    const key = await s.adapter.send('one', SEND)
    pushAll(s.fake, takenUp(s.fake, 0).slice(0, 2))
    for (let i = 0; i < 5; i++) {
      await settle(120)
      pushAll(s.fake, [partAdds(at(0), 'word ')])
    }
    await settle(30)
    assert.deepEqual(endings(s.seen, key), [])
  })
})

test('#609 a seat that goes on reasoning is reported to be, every few seconds', async (t) => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    const thought = at(0, 'prt_think')
    pushAll(s.fake, [...takenUp(s.fake, 0), partOpens(thought, 'reasoning'), partAdds(thought, PRIVATE), partAdds(thought, PRIVATE)])
    await settle()
    assert.equal(thinkingOf(s.seen, key).length, 1)
    const now = Date.now
    t.mock.method(Date, 'now', () => now() + 5_000)
    pushAll(s.fake, [partAdds(thought, PRIVATE), partAdds(thought, PRIVATE)])
    await settle()
    assert.equal(thinkingOf(s.seen, key).length, 2)
  })
})

test('#609 each command starts afresh: its reasoning is reported, and nothing given up on before is held against it', async () => {
  const part = ofCommand('prt_c')
  await commanding([...streamed(ofCommand('prt_t'), 'reasoning', PRIVATE), partAdds(part, PRIVATE), ...IDLE], async (s) => {
    assertWarned(s.seen, 'the first')
    pushAll(s.fake, [...streamed(ofCommand('prt_t'), 'reasoning', PRIVATE), ...streamed(part, 'text', 'looks fine'), ...IDLE])
    await settle()
    assert.deepEqual(
      { thinking: thinkingOf(s.seen, undefined).length, text: allText(s.seen), leaks: leaks(s.seen) },
      { thinking: 2, text: 'looks fine', leaks: false },
    )
  })
})

// --- #612: what was said, in the snapshot --------------------------------------------------------

type Parts = ReadonlyArray<readonly [type: string, ...deltas: string[]]>
/** Prompt `n` answered in full, one message per step, as 1.18.27 sends it. */
const stepsOf = (fake: Seat['fake'], n: number, steps: readonly Parts[]): unknown[] =>
  answeredPrompt('ses_fake', { id: promptId(fake, n), text: 'one' }, steps)

/** What the last turn's snapshot has of what was said. */
async function textOf({ adapter }: Seat): Promise<Record<string, unknown>> {
  const { assistantText, report, narrationOnly, textWithdrawn } = (await adapter.snapshot()).turns.at(-1)!
  return Object.fromEntries(Object.entries({ assistantText, report, narrationOnly, textWithdrawn }).filter(([, v]) => v !== undefined))
}

const TOOL = ['tool'] as const
for (const [what, steps, expected] of [
  ['one part in many deltas', [[['text', 'I changed the par', 'ser and', ' its tests.']]], { assistantText: 'I changed the parser and its tests.', report: 'I changed the parser and its tests.' }],
  ['two parts of one message', [[['text', 'One.'], ['text', 'Two.']]], { assistantText: 'One.\n\nTwo.', report: 'One.\n\nTwo.' }],
  ['a remark, a tool, then the reply', [[['text', 'Reading it now.'], TOOL], [['text', 'DONE']]], { assistantText: 'Reading it now.\n\nDONE', report: 'DONE' }],
  ['a last message that is only a tool', [[['text', 'The answer is 4.']], [TOOL]], { assistantText: 'The answer is 4.', report: 'The answer is 4.' }],
  ['a last message of blank space', [[['text', 'The answer is 4.']], [['text', ' \n', '\n']]], { assistantText: 'The answer is 4.', report: 'The answer is 4.' }],
  ['reasoning around the reply', [[['reasoning', 'Secret. '], ['text', 'Four.'], ['reasoning', 'More.']], [['reasoning', 'Last.']]], { assistantText: 'Four.', report: 'Four.' }],
  ['nothing but reasoning and a tool', [[['reasoning', 'Secret. '], TOOL]], {}],
] as Array<[string, Parts[], Record<string, string>]>) {
  test(`#612 a snapshot has what was said: ${what}`, async () => {
    await withSeat({}, async (s) => {
      const key = await s.adapter.send('one', SEND)
      pushAll(s.fake, stepsOf(s.fake, 0, steps))
      await until('the end', () => endings(s.seen, key).length > 0)
      assert.deepEqual(await textOf(s), expected)
    })
  })
}

test('#612 parts that stream in turns are each kept whole', async () => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    const [a, b] = [at(0, 'prt_a'), at(0, 'prt_b')]
    pushAll(s.fake, [
      ...takenUp(s.fake, 0), partOpens(a, 'text'), partOpens(b, 'text'),
      partAdds(a, 'fir'), partAdds(b, 'sec'), partAdds(a, 'st'), partAdds(b, 'ond'), finished(s.fake, 0), ...IDLE,
    ])
    await until('the end', () => endings(s.seen, key).length > 0)
    assert.equal((await textOf(s))['report'], 'first\n\nsecond')
  })
})

test('#612 the server’s own text of a finished part replaces what its deltas came to, and is not added to', async () => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    pushAll(s.fake, [
      ...takenUp(s.fake, 0), partOpens(at(0), 'text'), partAdds(at(0), 'The anser'), partCloses(at(0), 'text', 'The answer.'),
      partAdds(at(0), ' late'), finished(s.fake, 0), ...IDLE,
    ])
    await until('the end', () => endings(s.seen, key).length > 0)
    assert.equal((await textOf(s))['report'], 'The answer.')
  })
})

/** Room for a slow machine to deliver what the turn says before its deadline. */
const SPEAKS_THEN_QUIET = { idleMs: 2_000, watchdogMs: 60_000 }
const SPOKE = (s: Seat): unknown[] => [...takenUp(s.fake, 0), ...says(0, 'Half of ', 'it')]
for (const [what, end] of [
  ['is still running', async () => {}],
  ['timed out', async (s: Seat, key: unknown) => until('the deadline', () => endings(s.seen, key).length > 0)],
  ['was cancelled', async (s: Seat) => void (await s.adapter.cancel())],
  ['failed', async (s: Seat, key: unknown) => {
    pushAll(s.fake, [event('session.error', { error: { name: 'APIError', data: { message: 'no' } } }), ...IDLE])
    await until('the end', () => endings(s.seen, key).length > 0)
  }],
  ['lost its stream', async (s: Seat, key: unknown) => {
    s.fake.endStream()
    await until('the end', () => endings(s.seen, key).length > 0)
  }],
  ['was abandoned', async (s: Seat) => s.adapter.close('abandoned')],
] as Array<[string, (s: Seat, key: unknown) => Promise<unknown>]>) {
  test(`#612 what a turn that ${what} had said is not its closing statement`, async () => {
    await withSeat(what === 'timed out' ? SPEAKS_THEN_QUIET : {}, async (s) => {
      const key = await s.adapter.send('one', SEND)
      pushAll(s.fake, SPOKE(s))
      await settle()
      await end(s, key)
      assert.deepEqual(await textOf(s), { assistantText: 'Half of it', narrationOnly: 'unfinished' })
    })
  })
}

test('#612 a deadline that is withdrawn because the turn finished gives it its closing statement', async () => {
  await withSeat(SPEAKS_THEN_QUIET, async (s) => {
    const key = await s.adapter.send('one', SEND)
    pushAll(s.fake, SPOKE(s))
    await until('the deadline', () => endings(s.seen, key).length > 0)
    assert.deepEqual(await textOf(s), { assistantText: 'Half of it', narrationOnly: 'unfinished' })
    pushAll(s.fake, [...streamed(at(0, 'prt_b'), 'text', 'The rest.'), finished(s.fake, 0), ...IDLE])
    await until('the revision', () => endings(s.seen, key).length > 2)
    assert.deepEqual(await textOf(s), { assistantText: 'Half of it\n\nThe rest.', report: 'Half of it\n\nThe rest.' })
  })
})

test('#612 a turn some of whose output was withheld claims no closing statement', async () => {
  // What is missing may be the last thing it said, and the remark before it would stand in.
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    pushAll(s.fake, [...takenUp(s.fake, 0), ...says(0, 'Looking.'), partAdds(at(0, 'prt_untyped'), 'DONE'), finished(s.fake, 0), ...IDLE])
    await until('the end', () => endings(s.seen, key).length > 0)
    assert.deepEqual(await textOf(s), { assistantText: 'Looking.', narrationOnly: 'withheld' })
  })
})

type Revision = [what: string, events: (s: Seat) => unknown[], expected: Record<string, unknown>, shown: string]
const THE_ANSWER = { assistantText: 'The answer.', report: 'The answer.' }
const JUST_FOUR = { assistantText: 'Four.', report: 'Four.' }
const [a, b] = [at(0, 'prt_a'), at(0, 'prt_b')]
const revisions: Revision[] = [
  // Of something already said.
  ['to nothing', (s) => [...takenUp(s.fake, 0), partOpens(a, 'text'), partAdds(a, 'Never mind.'), partCloses(a, 'text', '')], { textWithdrawn: true }, 'Never mind.'],
  ['to nothing, twice', (s) => [...takenUp(s.fake, 0), partOpens(a, 'text'), partAdds(a, 'Never mind.'), partCloses(a, 'text', ''), partCloses(a, 'text', '')], { textWithdrawn: true }, 'Never mind.'],
  ['to nothing, of what was nothing but space', (s) => [...takenUp(s.fake, 0), partOpens(a, 'text'), partAdds(a, ' \n'), partCloses(a, 'text', '')], {}, ' \n'],
  ['to blank space', (s) => [...takenUp(s.fake, 0), partOpens(a, 'text'), partAdds(a, 'Never mind.'), partCloses(a, 'text', ' \n')], { textWithdrawn: true }, 'Never mind.'],
  ['to nothing, of one part beside another', (s) => [...takenUp(s.fake, 0), ...says(0, 'Four.'), partOpens(b, 'text'), partAdds(b, 'Never mind.'), partCloses(b, 'text', '')], JUST_FOUR, 'Four.Never mind.'],
  // Of something held, because nothing has yet said whose message it is in.
  ['of held text', (s) => [partOpens(a, 'text'), partAdds(a, 'The an'), partAdds(a, 'ser'), partCloses(a, 'text', 'The answer.'), partAdds(a, ' late'), ...takenUp(s.fake, 0)], THE_ANSWER, 'The answer.'],
  ['of held text, to nothing', (s) => [partOpens(a, 'text'), partAdds(a, 'Never mind.'), partCloses(a, 'text', ''), ...takenUp(s.fake, 0)], {}, ''],
  ['of held text, with more of it after', (s) => [partOpens(a, 'text'), partAdds(a, 'The anser'), partCloses(a, 'text', 'The answer.'), ...takenUp(s.fake, 0), partAdds(a, ' later')], THE_ANSWER, 'The answer. later'],
  // Of something held because nothing had said what it is, until this did.
  ['that is the first to say it is text', (s) => [...takenUp(s.fake, 0), partAdds(a, 'The anser'), partCloses(a, 'text', 'The answer.')], THE_ANSWER, 'The answer.'],
  // Of something known, but waiting behind what is not.
  ['of text waiting behind another part', (s) => [...takenUp(s.fake, 0), partAdds(a, 'First.'), partOpens(b, 'text'), partAdds(b, 'Secnd'), partCloses(b, 'text', 'Second.'), partCloses(a, 'text', 'First.')], { assistantText: 'First.\n\nSecond.', report: 'First.\n\nSecond.' }, 'First.Second.'],
  ['of text half said and half waiting', (s) => [...takenUp(s.fake, 0), partOpens(a, 'text'), partAdds(a, 'The an'), partAdds(b, 'hm'), partAdds(a, 'ser'), partCloses(a, 'text', 'The answer.'), partOpens(b, 'reasoning')], THE_ANSWER, 'The anser'],
  // What must get through no more than it did.
  ['of reasoning is not text', (s) => [...takenUp(s.fake, 0), partAdds(a, 'Secret'), partCloses(a, 'reasoning', 'Secret.'), ...says(0, 'Four.')], JUST_FOUR, 'Four.'],
  ['of the prompt is not a reply', (s) => [...takenUp(s.fake, 0), partCloses({ ...a, messageID: promptId(s.fake, 0) }, 'text', 'one'), ...says(0, 'Four.')], JUST_FOUR, 'Four.'],
  ['of a message never placed is withheld', (s) => [...takenUp(s.fake, 0), ...says(0, 'Four.'), partAdds({ ...b, messageID: 'msg_x' }, 'Secret'), partCloses({ ...b, messageID: 'msg_x' }, 'text', 'Secret.')], { assistantText: 'Four.', narrationOnly: 'withheld' }, 'Four.'],
]
for (const [what, events, expected, shown] of revisions) {
  test(`#612 the server’s own text for a part: a revision ${what}`, async () => {
    await withSeat({}, async (s) => {
      const key = await s.adapter.send('one', SEND)
      pushAll(s.fake, [...events(s), finished(s.fake, 0), ...IDLE])
      await until('the end', () => endings(s.seen, key).length > 0)
      assert.deepEqual(await textOf(s), expected)
      assert.equal(s.seen.flatMap((e) => (e.type === 'message' ? [e.text] : [])).join(''), shown, 'what was streamed')
    })
  })
}

test('#612 a revision that comes after the turn has ended is to that turn', async () => {
  await withSeat({}, async (s) => {
    const key = await s.adapter.send('one', SEND)
    pushAll(s.fake, answered(s.fake, 0, 'The anser'))
    await until('the end', () => endings(s.seen, key).length > 0)
    s.fake.push(partCloses(at(0), 'text', 'The answer.'))
    await settle()
    assert.deepEqual(await textOf(s), THE_ANSWER)
  })
})

test('#612 text is the same wherever it was cut', { timeout: 60_000 }, async (t) => {
  const samples = [
    'Ran it:\n\n```ts\nconst a = 1\n\n  return `${a}`\n```\n\nPassed.',
    '| a | b |\n|---|---|\n| 1 | `x|y` |\n\nThat is all.',
    '- one\n  - two\n\n1. three\n   four',
    '@seat impl-1:\nDo this.\n\n@role reviewer: Read it.\nFLAG: one thing',
    '\n  lead \t and   trail\r\n\r\n end  \n',
    'naïve café 👩‍💻 日本語 é ✓',
  ]
  await withSeat({}, async (s) => {
    let n = 0
    const say = async (deltas: string[]): Promise<void> => {
      const key = await s.adapter.send('one', SEND)
      // Never closed: the closing event has the whole text, and would hide what the deltas came to.
      pushAll(s.fake, [...takenUp(s.fake, n), partOpens(at(n), 'text'), ...deltas.map((d) => partAdds(at(n), d)), finished(s.fake, n), ...IDLE])
      n++
      while (endings(s.seen, key).length === 0) await new Promise((r) => setImmediate(r))
      const whole = deltas.join('')
      assert.deepEqual(await textOf(s), { assistantText: whole, report: whole }, JSON.stringify(deltas))
    }
    // By UTF-16 unit, so an emoji is cut in half as well.
    for (const text of samples) for (let i = 1; i < text.length; i++) await say([text.slice(0, i), text.slice(i)])
    let seed = 612
    const random = (): number => (seed = (seed * 48271) % 2147483647) / 2147483647
    for (let round = 0; round < 60; round++) {
      const text = samples[round % samples.length]!
      const cuts = [0, ...Array.from({ length: 6 }, () => Math.floor(random() * text.length)), text.length].sort((a, b) => a - b)
      await say(cuts.slice(1).map((c, i) => text.slice(cuts[i], c)).filter(Boolean))
    }
    t.diagnostic(`${n} turns`)
  })
})
