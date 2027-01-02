/**
 * An OpenCode seat driven through its HTTP API, rather than one process per turn.
 *
 * WHY A SECOND ADAPTER FOR ONE AGENT. `OpenCodeRunAdapter` spawns `opencode run` per turn and
 * learns what happened by parsing stdout after the process exits. That is the honest shape for a
 * CLI driven without a session, and it costs this seat almost everything conclave does with the
 * others: no turn boundary except process exit, no within-turn activity at all -- which is why
 * `RUN_PER_TURN_DEADLINES` declares `silence: unsupported` for it -- no way to send a command,
 * and cancellation that means killing a process.
 *
 * None of that is a limitation of OpenCode. It runs a server, and the server says everything: a
 * turn boundary (`session.idle`), streaming output (`message.part.delta`), and transport liveness
 * (`server.heartbeat`) that neither pty adapter has -- they infer it from a child still existing.
 *
 * WHAT IT DOES NOT HAVE, and this is the argument that matters most: nothing is typed. The pty
 * adapters put text into a terminal and correlate what echoes back, which is the whole of #174,
 * #185, #207 and #216 -- four defects, three of them shipped, two of them run-killing. Here a
 * prompt is a POST and the response is an event. There is no echo, so there is nothing to
 * correlate wrongly.
 *
 * WHAT IT HAS TO WORK OUT INSTEAD is what each piece of the stream is. Reasoning arrives exactly as
 * a reply does, and is a `thinking` event with no text rather than a message (#609). See `parts.ts`.
 */

import { randomBytes } from 'node:crypto'
import type { Verdict } from '../../contract/outcome.ts'
import type { AgentEvent, AgentSession, CloseMode, Guarantees, SendProvenance, SessionSnapshot, SessionState, TurnBudget, TurnKey, TurnRecord } from '../../contract/session.ts'
import { guaranteesFor, turnKey } from '../../contract/session.ts'
import { DEFAULT_WATCHDOG_MS, TurnWatchdog } from '../../outcomes/watchdog.ts'
import { TurnVerdictTracker } from '../../outcomes/tracker.ts'
import { AsyncQueue } from '../asyncQueue.ts'
import { OpenCodeClient, OpenCodeApiError, wasRefused } from './client.ts'
import { keyOf, StreamedParts, type PartRef, type Said } from './parts.ts'
import { SERVER_READY_MS, startOpenCodeServer, stoppedAfter, type StartedServer } from './server.ts'
import type { ServerEvent } from './sse.ts'
import { finalText, isAbortError, isSeatLiveness, isTurnBoundary, messageOf, partOf, sessionError, sessionOf, textDelta } from './translate.ts'

/**
 * What is being said, by a turn or by a command run with no turn open (#215, #609).
 *
 * Both stream alike, so both are held, coalesced and warned of alike. A command's has no `key`,
 * because its output belongs to no turn.
 */
interface Output {
  key?: TurnKey | undefined
  /** Streamed text not yet emitted as a message (#219). */
  pending?: string | undefined
  /** The part `pending` is from. Two parts are two statements, and never share a message (#609). */
  pendingPart?: string | undefined
  flushTimer?: ReturnType<typeof setTimeout> | undefined
  /** When reasoning was last reported (#609). */
  thoughtAt?: number | undefined
  /**
   * All it has said, by part, in the order the parts began (#612).
   *
   * Kept apart from `pending`, which is cut wherever a flush happens to fall. A turn's only: a
   * command's output is in no snapshot.
   */
  said?: Map<string, { message: string; text: string; whole: boolean; withdrawn?: boolean }> | undefined
  /** Some of what it streamed was thrown away unidentified, so what is in `said` may not be all. */
  lost?: boolean | undefined
  /** Said once a turn or a command, however much could not be identified (#609). */
  warned?: boolean | undefined
}

interface TurnState extends Output {
  key: TurnKey
  said: NonNullable<Output['said']>
  prompt: string
  /** The id its prompt was posted under, which every reply to it quotes as `parentID`. */
  messageId: string
  startedAt: number
  /**
   * Last time the child produced anything, which is what separates a quiet turn from a stopped
   * one. Maintained by `touch` on the same events `isChildOutput` counts (#220).
   */
  lastActivityAt?: number
  /** Owns this turn's verdict, so a deadline grades it the way every other adapter's does. */
  tracker: TurnVerdictTracker
  /**
   * How asking for the turn to stop has gone (#597).
   *
   * `sent` alone does not make a turn cancelled: the server may reject the abort. `standing` is
   * set once one was answered, or was not and so may have worked.
   */
  abort: { sent: boolean; pending: number; standing: boolean; reported: boolean }
  /** The session went idle while an abort was unanswered. Graded when the answer is known. */
  idleHeld: boolean
  /**
   * Set when this was sent while an earlier turn's last events could still arrive. See `#leftovers`.
   *
   *   unseen    the server has not shown this prompt. Everything else is taken to be the old turn's,
   *             but for deltas of a message not yet placed, which are held until it is (#609)
   *   seen      it has, which says nothing of an idle: one names no prompt, so it is not believed
   *   finished  the reply to this prompt is complete, so an idle now is this turn's
   */
  guarded?: 'unseen' | 'seen' | 'finished' | undefined
  /** Whether the child produced anything at all, which is what separates quiet from silent. */
  spoke: boolean
  /**
   * What the server said went wrong, if it said anything (#224).
   *
   * Held on the turn rather than ending it on the spot. `session.error` is followed by
   * `session.idle`, so the ordinary boundary still closes the turn; what this changes is the
   * verdict that boundary produces. Ending on the error itself was the alternative and is
   * rejected: every error captured was followed by an idle, and if a server can report a failure it
   * then recovers from, ending here would truncate a working turn. If no idle follows, the silence clock reaches it, which is what that clock is for.
   */
  failure?: string | undefined
  /** The ending last reported and not withdrawn. */
  ending?: { seq: number; verdict: Verdict; transportOpen: boolean } | undefined
  /**
   * The server is no longer working on this turn. Not the same as having an ending: a deadline
   * reports one for a turn that may go on running (#597).
   */
  closed: boolean
}

/**
 * How long streamed text is held before it is emitted as one message (#219).
 *
 * Short enough that a watching human sees progress rather than a stall, and long enough that a
 * token-at-a-time stream becomes sentences. At 250ms the run that found this would have produced
 * a few hundred messages instead of 46,289.
 */
const FLUSH_MS = 250

/**
 * How often a seat that goes on reasoning is reported to be (#609).
 *
 * Far longer than `FLUSH_MS` because there is nothing to read: one event says it. Repeated at all so
 * that a long stretch does not look like a seat that stopped. The silence clock does not wait for
 * these. Every delta refreshes it.
 */
const THINKING_MS = 5_000

/**
 * How long `cancel()` waits for the server to answer an abort (#597).
 *
 * A busy 1.18.27 server answered in 57 to 312 ms, and in 2.5 s once while it was stalled on
 * something else. This is over nine times the slowest of those and clears the stall. Giving up early costs
 * little: the turn stays open, another abort can be sent, and a late idle still ends it.
 */
export const CANCEL_ANSWER_MS = 3_000

/**
 * How long `close()` spends, in all, on getting the turn stopped and the event stream ended.
 *
 * 1.18.27 answered an abort in 9 to 513 ms, or, when the server was stuck, not at all. The
 * server then has `STOP_GRACE_MS` to leave, so a close takes at most about four seconds.
 */
export const CLOSE_WAIT_MS = 2_000

/**
 * A message id in the server's own form, which sorts by time: 48 bits of `ms * 4096 + n` in hex,
 * then 14 characters. It requires the `msg` prefix and answers 400 without it.
 */
function newMessageId(): string {
  const time = (BigInt(Date.now()) * 4096n) & 0xffff_ffff_ffffn
  return `msg_${time.toString(16).padStart(12, '0')}${randomBytes(7).toString('hex')}`
}

export interface OpenCodeApiAdapterOptions {
  cwd: string
  role: string
  command?: string | undefined
  /** The absolute per-turn deadline. Refreshed by nothing, as everywhere else. */
  watchdogMs?: number | undefined
  /**
   * The silence deadline: how long a turn may produce NOTHING before it is called stopped.
   *
   * Accepted here because the seat declares `silence: supported`, and a clock the run cannot
   * configure is one the operator's `--silence-timeout` never reaches. Omitted at first along
   * with the watchdog itself (#220), which is how a declared clock came to be no clock at all.
   */
  idleMs?: number | undefined
  /**
   * The model every prompt asks for, as `provider/model` (#221).
   *
   * A SESSION-LEVEL SETTING DELIVERED PER PROMPT, because that is where this transport puts it:
   * `prompt_async` takes a `model` in its body. The old adapter took it in argv, which is why
   * `--model` reached a seat at all; when the transport changed, launch args stopped reaching
   * anything and were dropped in silence while the run report went on stating them.
   */
  model?: string | undefined
  /**
   * Launch args this transport cannot use, carried so it can SAY so.
   *
   * A server takes no per-turn argv. Anything that is not the model has nowhere to go, and the
   * failure worth avoiding is not that it is unusable -- it is that it was unusable and nobody
   * was told, while the run report recorded it as the launch configuration.
   */
  ignoredArgs?: readonly string[] | undefined
  /**
   * Notices the registry composed, which this adapter could not have written itself (#223).
   *
   * The permission posture is the case it exists for: what a seat's configured mode WAS is
   * known where the launch args are resolved, and whether this transport can honour it is known
   * here. Neither half is a notice on its own.
   */
  extraNotices?: readonly string[] | undefined
  /**
   * Injected so the adapter can be driven against a stand-in server.
   *
   * Not a testing back door bolted on: the alternative is tests that spawn a real OpenCode, which
   * makes the suite depend on a vendor binary, a model provider and a network -- and makes the
   * timing cases this adapter is mostly ABOUT (a stream dying mid-turn, a cancel racing a
   * boundary) impossible to produce on demand.
   */
  spawnFn?: Parameters<typeof startOpenCodeServer>[0]['spawnFn']
  /** How long the server has to start listening, and then again to create the session. */
  readyMs?: number | undefined
  /**
   * Calls the start off: it rejects with the signal's reason once the server it spawned is
   * stopped. Of no effect after `start` has returned. The seat is then the caller's to `close()`.
   */
  signal?: AbortSignal | undefined
}

export class OpenCodeApiAdapter implements AgentSession {
  readonly agent = 'opencode'
  readonly guarantees: Guarantees
  readonly sessionId: string

  #state: SessionState = 'running'
  #server: StartedServer
  #client: OpenCodeClient
  #events = new AsyncQueue<AgentEvent>()
  #turns: TurnState[] = []
  /** Whose each message is: a turn's, for its prompt and the replies that name it, or `#outside`. */
  #messages = new Map<string, Output>()
  /** What a command says while no turn is open. One for the session, emptied after each (#609). */
  readonly #outside: Output = {}
  /**
   * What is being streamed now, by the open turn or by `#outside`, and never both. Emptied by
   * `#finishOutput` when either is over, so neither inherits what the other's parts were (#609).
   */
  #parts = new StreamedParts()
  /**
   * The last turn may not have sent its last event (#597).
   *
   * An abort's second `session.idle` was recorded 1 ms and 49 ms after the next prompt was posted,
   * and neither idle nor error says which prompt it is about. So a turn sent after one is guarded:
   * see `TurnState.guarded`. Set after an abort, and after a failure, whose error is repeated after
   * the idle. Cleared when a turn completes, and not when a prompt is merely refused.
   */
  #leftovers = false
  /** The event stream is gone, so nothing sent now would ever be heard to end. */
  #deaf = false
  #seq = 0
  /** Set as soon as `close()` is called. */
  #closed = false
  #closing: Promise<void> | undefined
  /**
   * No turn's ending is reported or recorded any more: from the start of an abandoned close, and
   * from the end of a graceful one. What `snapshot()` says then stays what `events()` said.
   */
  #claimsNothing = false
  /** Called when the turn open at `close()` is seen to stop. */
  #turnStopped: () => void = () => {}
  #abort = new AbortController()
  /** Ends a prompt, command or cancel still unanswered once the session has closed. */
  #requests = new AbortController()
  #following: Promise<void>
  /**
   * The clock this adapter DECLARED and did not arm (#220).
   *
   * `OPENCODE_API_DEADLINES` promises this seat both a silence clock and an absolute one, and
   * for one commit it had neither: `watchdogMs` was accepted and ignored, with a comment saying
   * a deadline would be wired later. A real run then hung for 72 minutes with the turn open and
   * nothing to notice, because the relay awaits an exchange that a clock is the only thing that
   * releases (`DEFAULT_WATCHDOG_MS`: "a turn that output can extend without limit is a run whose
   * ceilings can never fire").
   *
   * A declaration written from what a transport COULD support rather than what the adapter does
   * is the failure this repository spent #196, #201, #202 and #205 removing. This is the same
   * shape, committed hours after closing the last of them.
   */
  #watchdog: TurnWatchdog<TurnState>
  readonly #watchdogMs: number | undefined
  readonly #model: string | undefined
  readonly startupNotices: readonly string[] | undefined

  private constructor(
    server: StartedServer,
    client: OpenCodeClient,
    sessionId: string,
    watchdogMs?: number,
    idleMs?: number,
    model?: string,
    ignoredArgs?: readonly string[],
    extraNotices?: readonly string[],
  ) {
    this.#server = server
    this.#client = client
    this.sessionId = sessionId
    // MEDIATED: this adapter is the only thing that can put a prompt into this session, because
    // it created the session and holds the only credential for the server it lives on. Nothing
    // else is typing, so a turn nobody here started cannot appear.
    this.guarantees = guaranteesFor('mediated')
    // Armed on `send`, touched by child output, disarmed when the turn ends -- the same three
    // points the pty adapters use. A hung turn produces no events at all, so a clock is the only
    // thing that can notice it.
    this.#watchdogMs = watchdogMs
    this.#model = model
    // SAID AT STARTUP, where a notice is read, rather than left for someone to discover from a
    // seat behaving as though it had been configured differently.
    const notices = [
      ...(ignoredArgs && ignoredArgs.length > 0
        ? [
            `opencode: ${JSON.stringify([...ignoredArgs])} cannot be delivered to this seat. ` +
              `Its child is a server rather than a turn, so it takes no per-turn argv; only the ` +
              `model is carried, and it goes with each prompt. See #221.`,
          ]
        : []),
      ...(extraNotices ?? []),
    ]
    this.startupNotices = notices.length > 0 ? notices : undefined
    this.#watchdog = new TurnWatchdog<TurnState>(
      watchdogMs ?? DEFAULT_WATCHDOG_MS,
      (turn, update) => {
        // OPEN: a clock ran out here, and nothing stopped there. The server goes on with the turn.
        if (update?.verdict) this.#settle(turn, update.verdict, { open: true, synthesized: true })
      },
      idleMs,
    )
    this.#following = this.#follow()
  }

  static async start(opts: OpenCodeApiAdapterOptions): Promise<OpenCodeApiAdapter> {
    const server = await startOpenCodeServer({
      cwd: opts.cwd,
      ...(opts.command ? { command: opts.command } : {}),
      ...(opts.spawnFn ? { spawnFn: opts.spawnFn } : {}),
      readyMs: opts.readyMs,
      signal: opts.signal,
    })
    // From here the server is this call's to stop, whatever goes wrong: being called off, a server
    // that refuses a session or gets stuck and never answers, or an adapter that cannot be built.
    // Nobody else knows there is one until this returns.
    try {
      const client = new OpenCodeClient({ baseUrl: server.baseUrl, password: server.password })
      const bound = AbortSignal.timeout(opts.readyMs ?? SERVER_READY_MS)
      const sessionId = await client.createSession(opts.signal ? AbortSignal.any([bound, opts.signal]) : bound)
      // It may have been called off since the answer came. Nothing can come between this and the
      // return, and after that the caller has a seat to close.
      opts.signal?.throwIfAborted()
      return new OpenCodeApiAdapter(
        server,
        client,
        sessionId,
        opts.watchdogMs,
        opts.idleMs,
        opts.model,
        opts.ignoredArgs,
        opts.extraNotices,
      )
    } catch (e) {
      throw await stoppedAfter(opts.signal?.aborted ? opts.signal.reason : e, server.stop)
    }
  }

  get state(): SessionState {
    return this.#state
  }

  get acceptsInput(): boolean {
    return this.#state === 'running'
  }

  /**
   * Read the event stream for as long as the session lives.
   *
   * The stream ENDING is a fact about the transport rather than about a turn, so it is reported
   * as one: a turn in flight when the server stops talking is not `completed`, and inventing a
   * verdict for it is what `#146` says must not happen.
   */
  async #follow(): Promise<void> {
    try {
      for await (const e of this.#client.events(this.#abort.signal)) {
        const mine = sessionOf(e) === this.sessionId
        if (mine) this.#trackMessage(e)
        const open = this.#openTurn()
        // Before leftovers are dropped: an old turn's message is how its held text is known to be old.
        if (mine) this.#learn(e, open)
        if (mine && open && this.#isLeftover(e, open)) continue
        const text = mine ? textDelta(e) : undefined
        if (text !== undefined) {
          const output = open ?? this.#outside
          this.#parts.add(partOf(e)!, text)
          this.#say(output, this.#parts.take(this.#isOurs(output)))
          if (this.#parts.overfull) this.#giveUp(output)
        }
        // Not a sign of life from a guarded turn while it may be the last one's.
        const unplaced = open?.guarded !== undefined && this.#isUnplaced(e)
        if (text !== undefined && open && !unplaced) {
          open.spoke = true
          // A SIGN OF LIFE ON EVERY DELTA, whatever it turns out to be, even though few of them are
          // emitted as they come. Liveness and narration are different questions: the silence
          // clock wants to know that SOMETHING arrived, and a reader wants sentences. Coalescing
          // or holding the second must not coarsen the first, or the seat would look quiet
          // between flushes (#219, #220) and while it reasons (#609).
          open.lastActivityAt = Date.now()
          this.#watchdog.touch(String(open.key))
        }
        // THE SESSION IS CHECKED HERE TOO, and it was not at first. What is said is filtered by
        // session, so a stranger's output could never become our event -- but the boundary check
        // sat outside that filter, and one server sends every session's events down one stream.
        // Another seat going idle would have ended this seat's turn, silently: the turn would
        // simply finish early and the seat would look fast. A test written for exactly that
        // caught it.
        // A SEAT AT WORK IS ALIVE EVEN WHEN IT IS SAYING NOTHING (#226). Narration comes from
        // deltas alone; liveness is a wider set, and conflating them let a turn spent
        // inside one long tool call look silent to a clock whose whole job is telling those
        // apart. Touched without emitting: nothing here is worth putting in front of a reader.
        if (open && isSeatLiveness(e) && mine && !unplaced) {
          open.lastActivityAt = Date.now()
          this.#watchdog.touch(String(open.key))
        }
        // RECORDED BEFORE THE BOUNDARY IS CHECKED, because the two arrive together and in this
        // order. A failure noticed after `#idle` had already graded the turn would be a note
        // attached to a verdict that has stopped being true.
        const failure = sessionError(e)
        if (failure !== undefined && mine) {
          const asked = open !== undefined && open.abort.sent && isAbortError(e)
          // The operator hears it as well as the verdict. A run whose seat is misconfigured --
          // a disabled model, an expired key -- is a run someone can fix while it is happening,
          // but only if the reason reaches them rather than only the run report. Not news when it
          // is `close()` that asked for it.
          if (!(asked && this.#closed)) this.#emit({
            type: 'error',
            message: failure,
            // NOT FATAL. The stream is healthy and the seat can take another prompt; it is this
            // TURN that failed. Marking it fatal would retire a session over one bad model name.
            fatal: false,
            seq: ++this.#seq,
            at: Date.now(),
            provisional: false,
          })
          if (asked) open.abort.reported = true
          else if (open) open.failure = failure
        }
        if (isTurnBoundary(e) && mine) {
          if (open) this.#idle(open)
          else this.#finishOutput(this.#outside)
        }
      }
    } catch (e) {
      if (this.#closed) return
      this.#emit({
        type: 'error',
        message: e instanceof OpenCodeApiError ? `${e.kind}: ${e.message}` : String(e),
        // FATAL: the event stream is the only thing this adapter hears. Losing it is not a
        // degraded seat, it is a blind one -- every turn after this would end `transport_lost`
        // for want of a `session.idle` nobody is listening for.
        fatal: true,
        seq: ++this.#seq,
        at: Date.now(),
        provisional: false,
      })
    }
    // The stream is gone. Any turn still open is unresolved, and says so. OPEN, because the server
    // may be working on it yet. One already reported keeps its ending: this says nothing new of it.
    if (this.#closed) return
    this.#deaf = true
    const open = this.#openTurn()
    // By itself and not left to `#settle`, which a turn that already has an ending never reaches.
    this.#finishOutput(open ?? this.#outside)
    if (open && !open.ending) {
      this.#settle(open, lost('the event stream ended while this turn was open'), { open: true, synthesized: true })
    }
  }

  /** The turn the server may still be working on, whatever has been reported about it. */
  #openTurn(): TurnState | undefined {
    return this.#turns.find((t) => !t.closed)
  }

  /** Learn whose message this is, and how far the server has got with a guarded turn's prompt. */
  #trackMessage(e: ServerEvent): void {
    const message = messageOf(e)
    const owner = message && this.#messages.get(message.parentId ?? message.id)
    if (!owner) return
    this.#messages.set(message.id, owner)
    const turn = this.#turns.find((t) => t === owner)
    if (!turn?.guarded) return
    // Answering something the server put into the turn is not answering its prompt.
    if (message.parentId !== undefined && message.parentId !== turn.messageId) return
    if (turn.guarded === 'unseen') turn.guarded = 'seen'
    const { finished } = message
    // A step that called tools is not the end of the reply.
    if (!finished || (finished.finish === 'tool-calls' && !finished.error)) return
    turn.guarded = 'finished'
    // The reply's own account of itself outranks an error that may have been the last turn's.
    if (finished.aborted && turn.abort.sent) turn.abort.reported = true
    else turn.failure = finished.error
  }

  /** Whether a message is this output's, for `StreamedParts`: no answer until something has said. */
  #isOurs(output: Output): (messageId: string) => boolean | undefined {
    return (messageId) => {
      const owner = this.#messages.get(messageId)
      return owner && owner === output
    }
  }

  /** Learn what a part is, or whose message it is in, and say what that settles (#609). */
  #learn(e: ServerEvent, open: TurnState | undefined): void {
    const output = open ?? this.#outside
    if (e.type === 'message.updated') {
      const message = messageOf(e)
      // Neither ours nor an answer to one of ours: a command's, or one the server put into a turn.
      // It is whoever's is being streamed now. If that turn has yet to be seen, it is an older one's.
      if (message && !this.#messages.has(message.id)) {
        this.#messages.set(message.id, open?.guarded === 'unseen' ? (this.#turns.at(-2) ?? output) : output)
      }
    } else if (e.type === 'message.part.updated') {
      const part = partOf(e)
      if (part?.type === undefined) return
      this.#parts.announce(part, part.type)
      const whole = finalText(e)
      if (whole !== undefined) this.#finishPart(part, whole, output)
    } else return
    this.#say(output, this.#parts.take(this.#isOurs(output)))
    if (this.#parts.overfull) this.#giveUp(output)
  }

  /**
   * The server's own account of a part it has finished outranks the sum of its deltas (#612).
   *
   * Only where there are deltas, said or held: the prompt is a text part too, and nothing streamed
   * it (#609). What was already shown stays shown. This is about what the snapshot will say.
   */
  #finishPart(part: PartRef, text: string, output: Output): void {
    const spoken = (this.#messages.get(part.messageId) ?? output).said?.get(keyOf(part))
    if (!spoken) {
      this.#parts.finish(part, text)
      return
    }
    spoken.withdrawn = text.trim() === '' && (spoken.withdrawn || spoken.text.trim() !== '')
    spoken.text = text
    spoken.whole = true
  }

  #say(output: Output, said: Said[]): void {
    for (const s of said) {
      if (s.kind === 'reasoning') {
        this.#think(output)
        continue
      }
      this.#buffer(output, s.text, s.part)
      const part = output.said?.get(s.part)
      if (!part) output.said?.set(s.part, { message: s.message, text: s.text, whole: s.whole })
      else if (!part.whole) part.text += s.text
    }
  }

  /** The seat is reasoning. Said without a word of it, and not once per delta (#609). */
  #think(output: Output): void {
    const now = Date.now()
    if (output.thoughtAt !== undefined && now - output.thoughtAt < THINKING_MS) return
    output.thoughtAt = now
    this.#emit({ type: 'thinking', ...keyed(output), seq: ++this.#seq, at: now, provisional: false })
  }

  /** Stop waiting to learn what is held: drop what is unknown, saying so, and say the rest. */
  #giveUp(output: Output): void {
    const { said, lost } = this.#parts.giveUp(this.#isOurs(output))
    if (lost) {
      output.lost = true
      this.#warnWithheld(output)
    }
    this.#say(output, said)
  }

  /** Nothing more will be learned of this. Its last words go out, and what its parts were is let go. */
  #finishOutput(output: Output): void {
    this.#giveUp(output)
    this.#flush(output)
    this.#parts.clear()
    // `#outside` serves the next command too. A turn that has closed is not used again, and one
    // that is still open has already had its warning.
    if (output === this.#outside) output.warned = output.thoughtAt = undefined
  }

  /**
   * Tell the operator that some of what was streamed is not being shown.
   *
   * WITHOUT QUOTING IT. It is withheld because it may be reasoning, and this line is read in the
   * same places a reply is.
   */
  #warnWithheld(output: Output): void {
    if (output.warned) return
    output.warned = true
    this.#emit({
      type: 'error',
      message:
        'opencode streamed output without saying what part it was. It may be reasoning, ' +
        'so it is withheld, and the reply may be incomplete or late',
      fatal: false,
      ...keyed(output),
      seq: ++this.#seq,
      at: Date.now(),
      provisional: false,
    })
  }

  /** Whether this names a message, and nothing has said whose it is. */
  #isUnplaced(e: ServerEvent): boolean {
    const message = messageOf(e)
    return message !== undefined && !this.#messages.has(message.id)
  }

  /** Whether this is an earlier turn's, arriving after `open` was sent. See `#leftovers`. */
  #isLeftover(e: ServerEvent, open: TurnState): boolean {
    // Except what nobody has placed: the message that says it answers this prompt may be next, so
    // its deltas are held like any others that cannot be told yet (#609).
    if (open.guarded === 'unseen') return !this.#isUnplaced(e)
    // Nobody has asked for this one to stop.
    if (open.guarded && isAbortError(e) && !open.abort.sent) return true
    const message = messageOf(e)
    const owner = message && this.#messages.get(message.id)
    return owner !== undefined && owner !== open
  }

  #emit(e: AgentEvent): void {
    this.#events.push(e)
  }

  /**
   * Hold streamed text until it is worth reading, then emit it as one message (#219).
   *
   * The first run to use this adapter produced 90,107 characters of prose as 7,402 events -- a
   * median of TEN characters each -- because every `message.part.delta` became an `AgentEvent`.
   * A whole pty run is 81 events. The console rendered it a fragment at a time: "sue. L / et / me
   * re-run cleanly.The" -- narration exists to be read, and that cannot be.
   *
   * Three consumers eat these -- the relay's narration, the console's activity stream, and
   * `events.ndjson` -- so coalescing in any one of them would leave the other two broken. It
   * belongs at the source.
   *
   * FLUSHED ON A TIMER and not only between parts, because a part can be a whole answer: a
   * seat that streams one long reply would otherwise produce nothing until it finished, and a
   * human watching would see silence where the pty adapters show progress. The interval is short
   * against how a person reads and enormous against how fast tokens arrive.
   *
   * Flushed between parts as well, or what was said before a tool runs straight into what was said
   * after it: neither carries any space of its own (#609).
   */
  #buffer(output: Output, text: string, part: string): void {
    if (output.pendingPart !== part) this.#flush(output)
    output.pendingPart = part
    output.pending = (output.pending ?? '') + text
    if (output.flushTimer) return
    const timer = setTimeout(() => {
      output.flushTimer = undefined
      this.#flush(output)
    }, FLUSH_MS)
    timer.unref?.()
    output.flushTimer = timer
  }

  #flush(output: Output): void {
    if (output.flushTimer) {
      clearTimeout(output.flushTimer)
      output.flushTimer = undefined
    }
    const text = output.pending
    output.pending = undefined
    if (!text) return
    this.#emit({
      type: 'message',
      role: 'assistant',
      text,
      ...keyed(output),
      seq: ++this.#seq,
      at: Date.now(),
      provisional: false,
    })
  }

  /** The server says the session stopped working. */
  #idle(turn: TurnState): void {
    // Not believed while it may be an earlier turn's, unless something of this turn's says it is
    // over: its reply, an error, or its own abort. An error is enough because a prompt that fails
    // at once never gets a reply. What this cannot see is a turn that stops after a tool step with
    // neither. That one is left to its deadline, and `cancel()` frees the seat.
    if (turn.guarded && turn.guarded !== 'finished' && turn.failure === undefined && !turn.abort.reported) return
    this.#turnStopped()
    // An abort is out and nothing yet says it is what ended this. The turn may have finished by
    // itself and the abort be rejected, so `cancel()` grades it when it has its answer.
    if (turn.abort.pending > 0 && !turn.abort.reported) {
      turn.idleHeld = true
      return
    }
    const cancelled = turn.abort.standing || turn.abort.reported
    // Stopping a turn to close the session is no reason to forget it had already timed out.
    if (this.#closed && cancelled && turn.ending && turn.ending.verdict.outcome !== 'cancelled') {
      this.#settle(turn, turn.ending.verdict, { open: false, synthesized: true })
      return
    }
    // A REPORTED FAILURE OUTRANKS THE BOUNDARY (#224). `session.idle` says the session stopped
    // working, which is true of a turn that failed as much as of one that succeeded, and reading
    // it as `completed` put `proven` -- the strongest grade the ladder has -- on a 401.
    //
    // `unknown_abnormal_end` rather than a failure outcome of its own, because the union has
    // none and inventing one here would put a value in run reports that nothing else grades.
    // Its definition is "there is evidence the turn ended, but not why"; the why is not lost, it
    // is in the provenance, where the server's own words are quoted rather than summarised.
    const outcome = cancelled ? 'cancelled' : turn.failure ? 'unknown_abnormal_end' : 'completed'
    this.#leftovers = cancelled || turn.failure !== undefined
    this.#settle(
      turn,
      {
        outcome,
        // PROVEN for the ordinary case: `session.idle` is the server saying the session stopped
        // working, which is a statement about this turn rather than an inference from a process
        // going away. PROVEN for a reported failure too, and that is not a contradiction:
        // confidence is how sure we are of the OUTCOME, and a server that names its own error is
        // the most direct evidence available that the turn did not do the work.
        confidence: 'proven',
        provenance: [
          ...(cancelled ? [{ source: 'orchestrator' as const, detail: 'sent an abort' }] : []),
          { source: 'hook', detail: !cancelled && turn.failure ? `session.error: ${turn.failure}` : 'session.idle' },
        ],
      },
      { open: false, synthesized: false },
    )
  }

  /**
   * Report how a turn ended, withdrawing what was reported before if that claimed something else.
   *
   * The pty adapters' contract (#592). `transportOpen` is part of the claim, because a reader left
   * holding it goes on refusing to send; provenance is not, and more of it is not announced.
   */
  #settle(turn: TurnState, verdict: Verdict, { open, synthesized }: { open: boolean; synthesized: boolean }): void {
    if (!open) this.#turnStopped()
    if (turn.closed || this.#claimsNothing) return
    const before = turn.ending
    const same = before?.verdict.outcome === verdict.outcome && before.verdict.confidence === verdict.confidence

    // FLUSHED BEFORE THE ENDING, or a turn's last words arrive after its own `turn_end` and a
    // reader sees the verdict before the sentence it was reached on.
    //
    // A turn left OPEN may still be told what it is holding, so that is warned of and kept, with
    // the text waiting behind it. Released now, it could not be put back in order (#609).
    if (!open) this.#finishOutput(turn)
    else {
      if (this.#parts.unidentified(this.#isOurs(turn))) this.#warnWithheld(turn)
      this.#flush(turn)
    }
    // A clock left armed on a settled turn fires a second verdict for it.
    this.#watchdog.forget(String(turn.key))
    if (before) {
      this.#emit({
        type: 'revision',
        reason: 'late_signal',
        replaces: [before.seq],
        provenance: [
          {
            source: 'transport',
            detail: same
              ? `the transport is closed for the turn reported ${verdict.outcome}`
              : `stronger evidence superseded ${before.verdict.outcome} with ${verdict.outcome}`,
          },
          ...verdict.provenance,
        ],
        seq: ++this.#seq,
        at: Date.now(),
        provisional: false,
      })
    }
    const seq = ++this.#seq
    turn.ending = { seq, verdict, transportOpen: open }
    turn.closed = !open
    this.#emit({
      type: 'turn_end',
      turnKey: turn.key,
      seq,
      at: Date.now(),
      provisional: false,
      verdict,
      synthesized,
      ...(open ? { transportOpen: true } : {}),
    })
  }

  async send(message: string, _provenance: SendProvenance, budget?: TurnBudget): Promise<TurnKey> {
    if (this.#state !== 'running') throw new Error(`session is ${this.#state}; it is not accepting work`)
    const open = this.#openTurn()
    // The same refusal the pty adapters make. The server would not: it answers 204 to a prompt for
    // a session already working, and folds it into the same busy period, where one idle ends both
    // and nothing says whose work it was (#597).
    if (this.#deaf) {
      throw new Error(
        `the event stream from the server has ended, so this session cannot hear a turn finish` +
          `${open ? ', and the earlier turn may still be running on the server' : ''}; close() it`,
      )
    }
    if (open?.ending) {
      throw new Error(
        `the earlier turn was reported ${open.ending.verdict.outcome} but may still be running on the server, ` +
          `so nothing was sent; cancel() it, or close() the session`,
      )
    }
    if (open) throw new Error('a turn is already in flight on this session')
    // A command may have left something unsaid. It goes out before the turn it is no part of.
    this.#finishOutput(this.#outside)

    const key = turnKey(`${this.sessionId}-turn-${this.#turns.length}`)
    const turn: TurnState = {
      key,
      said: new Map(),
      prompt: message,
      messageId: newMessageId(),
      startedAt: Date.now(),
      tracker: new TurnVerdictTracker({
        agent: this.agent,
        orchestrator: { sentCancel: false, inputIsMediated: this.guarantees.inputOwnership === 'mediated' },
        // The budget that will actually fire (#193).
        watchdogSeconds: (budget?.absoluteMs ?? this.#watchdogMs ?? DEFAULT_WATCHDOG_MS) / 1000,
      }),
      abort: { sent: false, pending: 0, standing: false, reported: false },
      idleHeld: false,
      ...(this.#leftovers ? { guarded: 'unseen' as const } : {}),
      spoke: false,
      closed: false,
      // This turn's own absolute budget, when one was asked for (#193).
      ...(budget === undefined ? {} : { absoluteMs: budget.absoluteMs }),
    }
    this.#turns.push(turn)
    this.#messages.set(turn.messageId, turn)
    // Announced BEFORE the POST, so a prompt the server refuses still has a turn to attach the
    // failure to rather than an error belonging to nothing.
    this.#emit({ type: 'turn_start', prompt: message, turnKey: key, seq: ++this.#seq, at: turn.startedAt, provisional: false })
    // ARMED HERE, not after the POST succeeds. A prompt the server accepts and then never
    // answers is exactly the case that hung for 72 minutes, and the window between sending and
    // hearing back is the one the clock exists to cover.
    this.#watchdog.arm(String(key), turn)
    try {
      await this.#client.promptAsync(this.sessionId, message, this.#model, turn.messageId, this.#requests.signal)
    } catch (e) {
      // A refusal is the server saying the prompt never ran. Anything else, and it may be running:
      // the prompt can have arrived and only the answer been lost.
      const refused = wasRefused(e)
      if (refused || !turn.ending) {
        this.#settle(turn, lost(e instanceof Error ? e.message : String(e)), { open: !refused, synthesized: true })
      }
      throw e
    }
    return key
  }

  /** A slash command is a POST here, not a keystroke: `/session/{id}/command` (#215). */
  async submitRaw(text: string, _detail?: string): Promise<void> {
    if (this.#state !== 'running') throw new Error(`session is ${this.#state}; it is not accepting input`)
    await this.#client.command(this.sessionId, text, '', this.#requests.signal)
  }

  /**
   * Ask the server to stop the turn. Nothing is killed, and the session survives it.
   *
   * Returns within `CANCEL_ANSWER_MS`, and reports only what was learned (#597):
   *
   *   confirmed   the turn is `cancelled`, and the session can be used again
   *   rejected    by an HTTP error or a `false`. Throws, and the turn is as it was: if it finishes,
   *               it is `completed`
   *   no answer   or none that says. The turn stays open, since the abort may have been lost or may
   *               have worked. Calling this again sends another. The server is not stopped for it:
   *               that would throw away the session's context over one lost answer, and `close()` is
   *               the caller's to decide
   */
  async cancel(): Promise<TurnKey | undefined> {
    const turn = this.#openTurn()
    if (!turn) return undefined
    const { overtaken, rejected, failed } = await this.#abortTurn(turn, CANCEL_ANSWER_MS)
    // Settled while this waited, by the server's own account of the abort.
    if (overtaken) return turn.key
    if (rejected) throw failed
    if (turn.closed) return turn.key

    if (failed === undefined) {
      // The answer comes after the work has stopped: in every recording the session's idle was
      // already on the stream.
      this.#leftovers = true
      this.#settle(
        turn,
        { outcome: 'cancelled', confidence: 'proven', provenance: [{ source: 'transport', detail: 'the server answered the abort' }] },
        { open: false, synthesized: false },
      )
      return turn.key
    }
    const unanswered = `the abort was not confirmed (${failed instanceof Error ? failed.message : String(failed)}); the turn may still be running on the server`
    this.#emit({ type: 'error', message: unanswered, fatal: false, seq: ++this.#seq, at: Date.now(), provisional: false })
    // A turn already reported keeps that ending: nothing was learned that would withdraw it.
    if (!turn.ending) {
      this.#settle(
        turn,
        {
          outcome: 'cancelled',
          confidence: 'assumed',
          provenance: [
            { source: 'orchestrator', detail: 'sent an abort' },
            { source: 'transport', detail: unanswered, caveat: true },
          ],
        },
        { open: true, synthesized: true },
      )
    }
    return turn.key
  }

  /** Ask for the turn to stop, and grade an idle that was waiting to hear how that went. */
  async #abortTurn(turn: TurnState, withinMs: number): Promise<{ overtaken: boolean; rejected: boolean; failed?: unknown }> {
    turn.abort.sent = true
    turn.abort.pending += 1
    let failed: unknown
    let rejected = false
    try {
      // Its port may be another program's by now.
      if (this.#server.hasExited()) throw new Error('the server has exited')
      rejected = !(await this.#client.abort(this.sessionId, withinMs, this.#requests.signal))
      if (rejected) failed = new Error('the server answered that it did not abort the turn')
    } catch (e) {
      failed = e
      rejected = wasRefused(e)
    }
    turn.abort.pending -= 1
    if (turn.closed) return { overtaken: true, rejected, failed }
    if (!rejected) turn.abort.standing = true
    if (turn.idleHeld) {
      // Held again by `#idle` if another abort is still out.
      turn.idleHeld = false
      this.#idle(turn)
    }
    return { overtaken: false, rejected, failed }
  }

  async quiesce(): Promise<void> {
    if (this.#state === 'quiesced') return
    if (this.#state !== 'running') throw new Error(`cannot quiesce from ${this.#state}`)
    this.#state = 'quiesced'
  }

  async unquiesce(): Promise<void> {
    if (this.#state === 'running') return
    // From `rotating` too, which is where a rollback finds it.
    if (this.#state !== 'quiesced' && this.#state !== 'rotating') throw new Error(`cannot unquiesce from ${this.#state}`)
    this.#state = 'running'
  }

  async beginRotation(): Promise<void> {
    if (this.#state !== 'quiesced') throw new Error(`rotation requires a quiesced session, not ${this.#state}`)
    this.#state = 'rotating'
  }

  async decidePermission(_decision: 'allow' | 'deny'): Promise<void> {
    // `/session/{id}/permissions/{permissionID}` exists and `permission.asked` is in the event
    // vocabulary, so this IS reachable -- but neither fired in the probed turn, so the payload
    // shape is unknown. Refusing is honest; implementing it from the route name would be reading
    // a name as a behaviour, which is the mistake this adapter exists partly to stop repeating.
    throw new Error(
      'opencode-api: permission replies are not wired yet. The route and the event exist ' +
        '(/session/{id}/permissions/{id}, permission.asked) but neither has been observed firing.',
    )
  }

  events(): AsyncIterable<AgentEvent> {
    return this.#events
  }

  async snapshot(): Promise<SessionSnapshot> {
    return {
      sessionId: this.sessionId,
      agent: this.agent,
      cwd: '',
      role: '',
      guarantees: this.guarantees,
      compactionGeneration: 0,
      builtAt: Date.now(),
      turns: this.#turns.map((t) => ({
        key: t.key,
        prompt: t.prompt,
        state: t.ending?.verdict.outcome ?? ('in_progress' as const),
        ...(t.ending ? { confidence: t.ending.verdict.confidence, provenance: t.ending.verdict.provenance } : {}),
        ...whatWasSaid(t),
        toolCalls: [],
      })),
    }
  }

  async fork(): Promise<AgentSession> {
    // `/session/{id}/fork` exists and is one of the few things this transport could do that no
    // other can. Unimplemented rather than guessed: what a forked session inherits, and whether
    // its events arrive on the same stream, are both unobserved.
    throw new Error('opencode-api: fork is not implemented (the /session/{id}/fork route exists but is unverified)')
  }

  /**
   * Stop the turn, then the server, in at most about `CLOSE_WAIT_MS` + `STOP_GRACE_MS`.
   *
   * Both modes do both. They differ in what is SAID: an abandoned close claims nothing about how
   * the turn went, not even that it was stopped. It is not a reason to leave the server running,
   * which is how this read until #607, and how the pty adapters read before they were fixed.
   *
   * Every caller shares the first call's close, and its mode.
   *
   * WHAT THIS CANNOT PROMISE is that nothing the seat started is left. OpenCode is asked to stop
   * its own tool, and a server that is stuck never does (#629). A tool that detached itself, as a
   * dev server put in the background does, is no longer OpenCode's to stop. Neither is looked for.
   */
  close(mode: CloseMode = 'graceful'): Promise<void> {
    return (this.#closing ??= this.#close(mode))
  }

  async #close(mode: CloseMode): Promise<void> {
    this.#closed = true
    this.#claimsNothing = mode === 'abandoned'
    this.#state = 'terminated'
    this.#watchdog.disarmAll()
    try {
      await this.#windDown()
      // Either way nothing more will be heard, and this claims nothing about how the turn went.
      this.#finishOutput(this.#openTurn() ?? this.#outside)
    } finally {
      try {
        await this.#server.stop()
        // The server is gone, so a turn reported while it might still be running is not any more.
        // Same verdict: this says nothing of how it went.
        const open = this.#openTurn()
        if (open?.ending) this.#settle(open, open.ending.verdict, { open: false, synthesized: true })
      } finally {
        this.#claimsNothing = true
        this.#requests.abort()
        this.#events.close()
      }
    }
  }

  /** Get the open turn stopped and the event stream ended, or give up after `CLOSE_WAIT_MS`. */
  async #windDown(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const bound = new Promise<void>((r) => (timer = setTimeout(r, CLOSE_WAIT_MS)))
    const turn = this.#openTurn()
    if (turn) await Promise.race([bound, this.#stopTurn(turn)])
    this.#abort.abort()
    await Promise.race([bound, this.#following])
    clearTimeout(timer)
  }

  /**
   * Ask for the turn to stop, and wait until it has (#629).
   *
   * For the answer AND the idle. The first idle was recorded up to 14 ms before the tool was
   * gone, and the answer always after it. An idle will not come if the server did not do as
   * asked, or if the stream that would carry it has ended.
   */
  async #stopTurn(turn: TurnState): Promise<void> {
    const stopped = new Promise<void>((r) => (this.#turnStopped = r))
    const { failed } = await this.#abortTurn(turn, CLOSE_WAIT_MS)
    if (failed === undefined) await Promise.race([stopped, this.#following])
  }
}

/**
 * A turn's text for its snapshot: all of it, and its closing statement if it has one (#612).
 *
 * The closing statement is the last message that said anything, as it is for the other seats, whose
 * last may also be a tool call and nothing else. Only a turn that COMPLETED has one. What an
 * unfinished turn said last is where it got to, and the last message of one whose output was
 * partly withheld may be the part that is missing.
 */
function whatWasSaid(turn: TurnState): Pick<TurnRecord, 'assistantText' | 'report' | 'narrationOnly' | 'textWithdrawn'> {
  const parts = [...turn.said.values()].filter((p) => p.text.trim() !== '')
  const last = parts.at(-1)
  // Shown as it streamed, and then taken back: a reader with only the stream would think it stood.
  if (!last) return [...turn.said.values()].some((p) => p.withdrawn) ? { textWithdrawn: true } : {}
  const completed = turn.ending?.verdict.outcome === 'completed'
  const text = (of: typeof parts): string => of.map((p) => p.text).join('\n\n')
  return {
    assistantText: text(parts),
    ...(completed && !turn.lost
      ? { report: text(parts.filter((p) => p.message === last.message)) }
      : { narrationOnly: completed ? 'withheld' : 'unfinished' }),
  }
}

/** An event's turn, when what it reports belongs to one. */
const keyed = ({ key }: Output): { turnKey?: TurnKey } => (key === undefined ? {} : { turnKey: key })

/** A turn nothing will be heard about. Uncertain by construction: it may well have finished. */
const lost = (detail: string): Verdict => ({
  outcome: 'transport_lost',
  confidence: 'uncertain',
  provenance: [{ source: 'transport', detail }],
})
