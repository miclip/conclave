/**
 * A stand-in OpenCode server, for tests that need the adapter to talk to something.
 *
 * SHARED rather than duplicated, because two tests need it for different reasons: the adapter's
 * own tests drive turn lifecycle and timing through it, and `executables.test.ts` needs a real
 * child to prove that `launch.command` is the command actually spawned. A second copy would drift
 * from the first, and the point of both is fidelity to one protocol.
 *
 * Deliberately not a mock of `fetch`. What is worth testing here is timing -- a stream that dies
 * mid-turn, a cancel that races a boundary -- and a stub answers instantly and in order, which is
 * the one thing a network never does.
 */

import { createServer, type Server, type ServerResponse } from 'node:http'

/** Where a part is: every part event and every delta names all three. */
export interface PartPlace {
  sessionID: string
  messageID: string
  partID: string
}

/**
 * A part as 1.18.27 streams it, recorded over 176 deltas on three models (#609).
 *
 * It is announced empty with its type, filled by deltas, and closed with its whole text. A delta
 * never says what type it belongs to, and `field` is `text` for reasoning as much as for a reply.
 */
export const partOpens = ({ sessionID, messageID, partID }: PartPlace, type: string): unknown => ({
  type: 'message.part.updated',
  properties: { sessionID, part: { id: partID, messageID, sessionID, type, text: '', time: { start: 1 } }, time: 1 },
})
export const partAdds = (at: PartPlace, delta: string): unknown => ({
  type: 'message.part.delta',
  properties: { ...at, field: 'text', delta },
})
export const partCloses = ({ sessionID, messageID, partID }: PartPlace, type: string, text: string): unknown => ({
  type: 'message.part.updated',
  properties: { sessionID, part: { id: partID, messageID, sessionID, type, text, time: { start: 1, end: 2 } }, time: 2 },
})
export const streamed = (at: PartPlace, type: string, ...deltas: string[]): unknown[] => [
  partOpens(at, type),
  ...deltas.map((d) => partAdds(at, d)),
  partCloses(at, type, deltas.join('')),
]

/**
 * A whole answered prompt, in the recorded order: taken up, one message per step, then idle.
 *
 * Each step is its parts as `[type, ...deltas]`. Every step but the last ends in `tool-calls`.
 */
export function answeredPrompt(
  sessionID: string,
  prompt: { id: string; text: string },
  steps: ReadonlyArray<ReadonlyArray<readonly [type: string, ...deltas: string[]]>>,
): unknown[] {
  const event = (type: string, properties: Record<string, unknown> = {}) => ({ type, properties: { sessionID, ...properties } })
  const bare = (messageID: string, id: string, type: string, more: Record<string, unknown> = {}) =>
    event('message.part.updated', { part: { id, messageID, sessionID, type, ...more }, time: 1 })
  return [
    event('message.updated', { info: { id: prompt.id, sessionID, role: 'user' } }),
    bare(prompt.id, `prt_${prompt.id}`, 'text', { text: prompt.text }),
    event('session.status', { status: { type: 'busy' } }),
    ...steps.flatMap((parts, i) => {
      const id = `${prompt.id}_reply_${i}`
      const info = { id, sessionID, role: 'assistant', parentID: prompt.id }
      const finish = i === steps.length - 1 ? 'stop' : 'tool-calls'
      return [
        event('message.updated', { info }),
        bare(id, `prt_${id}_start`, 'step-start'),
        ...parts.flatMap(([type, ...deltas], k) => streamed({ sessionID, messageID: id, partID: `prt_${id}_${k}` }, type, ...deltas)),
        bare(id, `prt_${id}_finish`, 'step-finish', { reason: finish }),
        event('message.updated', { info: { ...info, finish, time: { created: 1, completed: 2 } } }),
      ]
    }),
    event('session.status', { status: { type: 'idle' } }),
    event('session.idle'),
  ]
}

export interface FakeOpenCode {
  server: Server
  port: Promise<number>
  /** Push an event to every subscriber of `/event`. */
  push: (event: unknown) => void
  /** End the event stream, as a server going away does. */
  endStream: () => void
  /** Every request seen, as `METHOD /path`. */
  posted: string[]
  /** Set by a test to answer a POST itself. Returning true means it has, or never will. */
  hooks: { onPost?: (route: string, res: ServerResponse, body: string) => boolean }
  close: () => Promise<void>
}

export function fakeOpenCode(sessionId = 'ses_fake'): FakeOpenCode {
  const clients: Array<{ write: (s: string) => void; end: () => void }> = []
  const posted: string[] = []
  const hooks: FakeOpenCode['hooks'] = {}
  const server = createServer((req, res) => {
    const url = (req.url ?? '').split('?')[0] ?? ''
    posted.push(`${req.method} ${url}`)
    if (url === '/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      clients.push({ write: (s) => res.write(s), end: () => res.end() })
      return
    }
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      if (req.method === 'POST' && hooks.onPost?.(url.split('/').at(-1) ?? '', res, body)) return
      if (url === '/session' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: sessionId }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(url.endsWith('/abort') ? 'true' : '')
    })
  })
  const port = new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port))
  })
  return {
    server,
    port,
    push: (event) => clients.forEach((c) => c.write(`data: ${JSON.stringify(event)}\n\n`)),
    endStream: () => clients.forEach((c) => c.end()),
    posted,
    hooks,
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r())
        // A request a test left unanswered would otherwise hold this open for good.
        server.closeAllConnections()
      }),
  }
}
