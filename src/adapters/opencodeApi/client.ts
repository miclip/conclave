/**
 * The HTTP half of the OpenCode API transport: everything this adapter SAYS, as opposed to
 * everything it hears (`sse.ts`).
 *
 * Thin on purpose. It owns the routes, the password, and the shape of a failure — and nothing
 * about turns, verdicts or sessions-as-conclave-means-them. The adapter above it decides what a
 * failed call means for a seat; this decides only what "failed" is.
 */

import type { ServerEvent } from './sse.ts'
import { readServerEvents } from './sse.ts'

/**
 * Why a call did not do what was asked, in terms a caller can act on.
 *
 * `unreachable` and `refused` are different repairs and must not collapse: the first is a server
 * that is not there -- start it, or check the port -- and the second is a server that is there
 * and said no, which no amount of retrying fixes. The run-per-turn adapter cannot draw this
 * distinction at all; a spawn failure and a non-zero exit look alike from the outside.
 */
export class OpenCodeApiError extends Error {
  // Declared and assigned rather than taken as constructor parameter properties: `tsconfig` sets
  // `erasableSyntaxOnly`, because this repository is run through Node's type stripping rather
  // than compiled, and a parameter property is syntax that has to be emitted rather than erased.
  readonly kind: 'unreachable' | 'refused'
  readonly route: string
  readonly status: number | undefined

  constructor(kind: 'unreachable' | 'refused', route: string, status: number | undefined, message: string) {
    super(message)
    this.name = 'OpenCodeApiError'
    this.kind = kind
    this.route = route
    this.status = status
  }
}

export interface OpenCodeClientOptions {
  /** Base URL of a running server, e.g. `http://127.0.0.1:4599`. */
  baseUrl: string
  /**
   * `OPENCODE_SERVER_PASSWORD`, when the server was started with one.
   *
   * The server says on startup: "OPENCODE_SERVER_PASSWORD is not set; server is unsecured". An
   * unsecured server on a loopback port is a local HTTP endpoint that will take a prompt from
   * anything on the machine, so this is carried whenever there is one to carry.
   */
  password?: string | undefined
  /** Injected so tests need no network and no OpenCode. */
  fetch?: typeof globalThis.fetch
}

export class OpenCodeClient {
  readonly #baseUrl: string
  readonly #password: string | undefined
  readonly #fetch: typeof globalThis.fetch

  constructor(opts: OpenCodeClientOptions) {
    this.#baseUrl = opts.baseUrl.replace(/\/+$/, '')
    this.#password = opts.password
    this.#fetch = opts.fetch ?? globalThis.fetch
  }

  /** Create a session and return its id. */
  async createSession(signal?: AbortSignal): Promise<string> {
    const body = await this.#json<{ id?: unknown }>('POST', '/session', {}, signal)
    const id = body?.id
    if (typeof id !== 'string' || id === '') {
      throw new OpenCodeApiError('refused', '/session', undefined, 'the server created a session with no id')
    }
    return id
  }

  /**
   * Send a prompt. Returns as soon as the server has ACCEPTED it, not when the turn ends.
   *
   * That asymmetry is the point and it is what `AgentSession.send` wants: the turn is awaited
   * through the event stream, exactly as the pty adapters await a `Stop` hook. A synchronous
   * prompt route would make `send` block for the length of a turn and there would be nothing to
   * observe in the meantime.
   */
  async promptAsync(sessionId: string, text: string, model?: string, messageId?: string, signal?: AbortSignal): Promise<void> {
    await this.#json('POST', `/session/${encodeURIComponent(sessionId)}/prompt_async`, {
      // Kept by the server as the user message's id, and quoted as `parentID` by every reply.
      ...(messageId === undefined ? {} : { messageID: messageId }),
      parts: [{ type: 'text', text }],
      ...(model === undefined ? {} : { model: splitModel(model) }),
    }, signal)
  }

  /**
   * The commands this server offers, by name.
   *
   * NOT the TUI's slash commands. `GET /command` returns a registry of named prompt templates --
   * `init`, `review`, and whatever the project or user has defined -- each with a description and
   * a template. `/compact`, `/clear` and `/model` are not in it; they are TUI concepts, and
   * compaction has its own route (`/session/{id}/summarize`).
   *
   * This exists so a command policy for this seat can be READ off the server rather than pinned
   * from a bundle string. The pty adapters have to grep a binary because their CLIs offer no way
   * to ask; this one asks.
   */
  async commands(): Promise<{ name: string; description?: string; source?: string }[]> {
    const body = await this.#json<unknown>('GET', '/command', undefined)
    if (!Array.isArray(body)) return []
    return body.flatMap((c) => {
      if (typeof c !== 'object' || c === null) return []
      const name = (c as Record<string, unknown>)['name']
      if (typeof name !== 'string') return []
      const description = (c as Record<string, unknown>)['description']
      const source = (c as Record<string, unknown>)['source']
      return [{
        name,
        ...(typeof description === 'string' ? { description } : {}),
        ...(typeof source === 'string' ? { source } : {}),
      }]
    })
  }

  /**
   * Run one of those commands.
   *
   * `arguments` IS REQUIRED even when empty: without it the server answers 400 with
   * `Missing key at ["arguments"]`. Probed rather than inferred, after a 400 that a schema
   * nobody had read would have explained.
   *
   * SYNCHRONOUS, unlike `prompt_async`. A valid name blocks until the command has run -- `review`
   * held the connection past 15 seconds doing real work -- so a caller must not await this on a
   * path that has to stay responsive. An unknown name answers 500 rather than 404, so a failure
   * here cannot be read as "no such command" without checking `commands()` first.
   */
  async command(sessionId: string, command: string, args = '', signal?: AbortSignal): Promise<void> {
    await this.#json('POST', `/session/${encodeURIComponent(sessionId)}/command`, { command, arguments: args }, signal)
  }

  /**
   * Stop the turn in flight without killing anything.
   *
   * Waits at most `withinMs` for the answer, which is the server's own `true` or `false`. Anything
   * else throws, an empty 200 included: only `wasRefused` then means it was not done. `true` comes
   * back for a session with nothing to stop as well.
   */
  async abort(sessionId: string, withinMs: number, signal?: AbortSignal): Promise<boolean> {
    const route = `/session/${encodeURIComponent(sessionId)}/abort`
    const bound = AbortSignal.timeout(withinMs)
    const answer = await this.#json<unknown>('POST', route, {}, signal ? AbortSignal.any([bound, signal]) : bound)
    if (typeof answer === 'boolean') return answer
    throw new OpenCodeApiError('refused', route, undefined, `${route} did not say whether it aborted`)
  }

  // COMPACTION IS NOT HERE. `/session/{id}/summarize` exists and answers 400 to an empty body,
  // so it wants a payload this has not established. Left unimplemented rather than shipped
  // untested -- the whole argument for this transport is that it can be verified against a
  // running server, and a method that has never worked would be the first thing to contradict it.

  async *events(signal?: AbortSignal): AsyncGenerator<ServerEvent> {
    const route = '/event'
    let res: Response
    try {
      res = await this.#fetch(`${this.#baseUrl}${route}`, {
        headers: this.#headers({ accept: 'text/event-stream' }),
        ...(signal ? { signal } : {}),
      })
    } catch (e) {
      throw new OpenCodeApiError('unreachable', route, undefined, `${this.#baseUrl} is not answering: ${describe(e)}`)
    }
    if (!res.ok) throw new OpenCodeApiError('refused', route, res.status, `the server refused the event stream: ${res.status}`)
    if (!res.body) throw new OpenCodeApiError('refused', route, res.status, 'the event stream had no body')
    yield* readServerEvents(res.body as unknown as AsyncIterable<Uint8Array>)
  }

  #headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      'content-type': 'application/json',
      ...(this.#password === undefined ? {} : { authorization: basicAuth(this.#password) }),
      ...extra,
    }
  }

  async #json<T>(method: string, route: string, body: unknown, signal?: AbortSignal): Promise<T | undefined> {
    let res: Response
    try {
      res = await this.#fetch(`${this.#baseUrl}${route}`, {
        method,
        headers: this.#headers(),
        // A GET carries none. `fetch` rejects outright on a GET with a body, so this is not
        // tidiness -- it is the difference between a working read and a TypeError.
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(signal ? { signal } : {}),
      })
    } catch (e) {
      // The server is not there. Distinct from a refusal, and the repair is different.
      throw new OpenCodeApiError('unreachable', route, undefined, `${this.#baseUrl} is not answering: ${describe(e)}`)
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      throw new OpenCodeApiError('refused', route, res.status, `${method} ${route} -> ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ''}`)
    }
    let text: string
    try {
      text = await res.text()
    } catch (e) {
      // Cut off, which is not the same as empty: empty is how a route with nothing to say succeeds.
      throw new OpenCodeApiError('unreachable', route, undefined, `${method} ${route} was cut off while answering: ${describe(e)}`)
    }
    if (text === '') return undefined
    try {
      return JSON.parse(text) as T
    } catch {
      // A 200 whose body is not JSON. Reported rather than swallowed: it means the route did
      // something other than what this client believes it does.
      throw new OpenCodeApiError('refused', route, res.status, `${route} answered with something that is not JSON`)
    }
  }
}

/** Whether the server itself said no. Any other failure leaves open that it did what was asked. */
export const wasRefused = (e: unknown): boolean =>
  e instanceof OpenCodeApiError && e.kind === 'refused' && e.status !== undefined && e.status >= 300

/**
 * The username OpenCode's Basic auth requires. NOT decoration -- it is checked.
 *
 * Probed against a running 1.18.27 server: `opencode:<password>` answers 200, while
 * `anything:<password>`, `x:<password>` and an EMPTY username all answer 401, as does
 * `opencode:<wrong>`. So both halves are verified and the username is not free.
 *
 * This was `Bearer <password>` first, written from the shape of most APIs rather than from this
 * one. It returns 401. The mistake was invisible on 1.18.15, which did not enforce the password
 * at all -- it printed "OPENCODE_SERVER_PASSWORD is not set; server is unsecured" and answered
 * anyway -- so a client with the wrong scheme worked until the server started checking.
 */
const BASIC_AUTH_USER = 'opencode'

const basicAuth = (password: string): string =>
  `Basic ${Buffer.from(`${BASIC_AUTH_USER}:${password}`).toString('base64')}`

/**
 * `provider/model` as the two fields the API asks for (#221).
 *
 * Split on the FIRST slash, not the last: `openrouter/anthropic/claude-3.5` is one provider and a
 * model id that itself contains a slash, and splitting the other way would name a provider that
 * does not exist. A name with no slash at all keeps the provider empty rather than guessing one --
 * the server refuses it and says so, which is better than silently asking a provider nobody chose.
 *
 * Probed against opencode 1.18.27: a `model` string is refused with 400 `Expected object | null`,
 * so this shape is not a preference.
 */
function splitModel(model: string): { providerID: string; modelID: string } {
  const at = model.indexOf('/')
  return at < 0
    ? { providerID: '', modelID: model }
    : { providerID: model.slice(0, at), modelID: model.slice(at + 1) }
}

const describe = (e: unknown): string => (e instanceof Error ? e.message : String(e))
