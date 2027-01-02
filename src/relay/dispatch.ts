/**
 * The task queue and the seat table. Build order step 4 (D4).
 *
 * Two structures, one owner. The queue is a FIFO of immutable `Task` records — what the
 * advisor decided, written once at admission and never edited. The seat table is the mutable
 * execution state, keyed by participant id — what actually happened, and where. Keeping them
 * apart is what makes "the advisor asked for X" and "X ran on seat B and its verdict was
 * withdrawn" separately readable; a record that can be rewritten after the fact is a record no
 * audit can rely on.
 *
 * Only `Relay` mutates either. Not the adapters, not the participants, not `RunHandle`. This
 * is the rule `#pending`/`#drain` already follows for human asides and it exists for the same
 * reason: the routing log is the audit record, and a second writer makes attribution wrong
 * without making it look wrong.
 *
 * ## N=1 is the identity case, not a special case
 *
 * D1: if an abstraction needs an `if (seats.length === 1)` branch, it is the wrong
 * abstraction. Nothing here counts seats. One advisor and one implementer is a queue that
 * admits one task at a time and a table with one dispatchable seat, and the dispatch loop that
 * results reproduces the exchange loop it replaced — same turns, same order, same routing log.
 * One pass of that loop is one advisor turn, which is what `RelayOptions.maxAdvisorTurns` bounds.
 *
 * ## What this module does not do
 *
 * No I/O, no clock, no `#record`. Every decision here is made from state the caller holds and
 * values it passes in, so the scheduling rules can be tested without a relay, two sessions and
 * a repository. `recordCompletion` is the one function that writes, and it writes only to the
 * runtime handed to it: the rule it encodes has to be in exactly one place, and the bug it
 * replaces was that same rule written twice with a shared field between the copies.
 *
 * Performing the transitions is still `relay.ts`'s job, because only `Relay` owns the objects.
 *
 *   node --test src/relay/dispatch.test.ts
 */

import type { Outcome } from '../contract/outcome.ts'
import type { TurnEndEvent, TurnRecord } from '../contract/session.ts'
import type { RoleId } from '../registry/roles.ts'
import { fencedLines } from './fences.ts'

/**
 * Where the advisor pointed a task.
 *
 * A seat id or a role, and never a rank: `Rank` is an authority ordering feeding `outranks()`
 * (D5), so targeting by it would say "give this to anyone who may be overruled" rather than
 * "give this to whoever does this job". At N=1 the advisor's replies carry no target syntax at
 * all, so the dispatcher supplies the implementer seat's role as the default; `seatFor` below
 * owns what a role resolves to.
 */
export type TaskTarget = { kind: 'seat'; seat: string } | { kind: 'role'; role: RoleId }

/**
 * What a task is FOR, as distinct from where it goes.
 *
 * Two values, and the second exists because a `merge_blocked` seat must accept exactly one
 * kind of work — the repair — and the dispatcher must be able to tell which that is without
 * reading the instruction. Classifying prose would be guessing: an advisor that happened to
 * write "resolve the conflict" in an ordinary instruction would slip work onto a blocked seat,
 * and one that wrote a repair in different words would be locked out of its own seat.
 *
 * So the purpose is DESIGNATED, by the orchestrator, at admission, on the one path that
 * creates a repair: the relay redirected this instruction to the blocked seat and knows it
 * did. It is a fact about how the task was routed, not a reading of what it says.
 */
export type TaskPurpose =
  /** Ordinary work. Everything, unless the relay redirected it to a blocked seat. */
  | 'work'
  /** The mechanically designated repair for the seat named in `target`. */
  | 'merge_resolution'
  /**
   * Reading a completed seat's diff and tree, dispatched to a seat whose role is `reviewer`
   * (#72). Designated by the orchestrator the same way `merge_resolution` is -- at
   * admission, never inferred from prose -- the moment a task purpose `work` or
   * `review_resolution` clears its own boundary and this run has a reviewer seat. `parent`
   * names the task under review.
   */
  | 'review'
  /**
   * The mechanically designated repair for a review REJECTION, assigned back to the seat
   * that produced the rejected work. Identical in shape to `merge_resolution` -- a task a
   * blocked seat may take and nothing else may -- but the seat is blocked by a verdict
   * rather than by git, and `parent` is what makes "a second rejection on the same parent"
   * answerable as a query over the queue rather than a second piece of mutable state.
   */
  | 'review_resolution'

/**
 * What the advisor decided. Immutable from the moment it is admitted.
 *
 * Every field is what was ASKED FOR. Nothing about how it went belongs here; that is
 * `TaskRuntime`, and the separation is the point.
 */
export interface Task {
  /** Stable identifier, distinct from `seq` so a record can be referenced before it is ordered. */
  readonly id: string
  /** Admission order. An identity and an audit key, **not** a scheduling priority. */
  readonly seq: number
  /** The `seq` of the advisor's `turn_end` whose reply produced this task. A label, not a count of turns. */
  readonly origin: number
  /** The prose the seat will receive, notes already split off. */
  readonly instruction: string
  /** The advisor's assignment, validated against the run's configured seats at admission. */
  readonly target: TaskTarget
  /**
   * Why this task exists. Required, and required with no default: a task whose purpose could
   * be left unstated is a task the blocked-seat rule would have to guess about.
   */
  readonly purpose: TaskPurpose
  /**
   * A larger absolute budget the advisor asked for, in minutes (#193).
   *
   * On the TASK because that is what carries an assignment from the reply that made it to the
   * seat that takes it, and the request belongs to one assignment. Absent for every task that
   * did not ask, which is the ordinary case and leaves the run's clocks exactly as configured.
   */
  readonly budgetMin?: number
  /**
   * The task this one is FOR, for `review` and `review_resolution` purposes only. Unset for
   * `work` and `merge_resolution`.
   *
   * The IMMEDIATE task -- what a `review` task is reviewing, or what a `review_resolution`
   * task is repairing -- never a chain climbed to find a root. That is what makes "a second
   * rejection of the same work" a one-hop question answerable from the queue alone, with no
   * counter anywhere to increment or reset: a `review_resolution` task whose own `parent` is
   * ITSELF a `review_resolution` task would be a third attempt, so the run escalates instead
   * of admitting one, and no task with that shape is ever created. The queue is already the
   * record of what happened; a second Map saying the same thing is a second place it could
   * disagree.
   */
  readonly parent?: string
  /**
   * Task ids that must reach successful `routed` before this one may be assigned.
   *
   * Empty for independent work, which is every task at N=1: today's advisor emits one
   * instruction per turn and cannot express an edge. The field is here because the dependency
   * rules are a property of the queue rather than of the seat count, and a queue that grows
   * the concept later would have no record of what the earlier tasks depended on.
   */
  readonly dependsOn: readonly string[]
  /**
   * Restricted human message seqs this task was adjudicated against, so `detectConflict` runs
   * once at admission rather than once per dispatch.
   */
  readonly restrictedOrigins: readonly number[]
  /** Wall clock, for ceiling accounting. */
  readonly admittedAt: number
  /**
   * Whether this task's instruction was produced by a reconstructed advisor turn (its
   * narration was rebuilt from streamed prose). A reconstructed instruction that exactly
   * duplicates the last instruction actually sent to its target seat is suppressed at
   * dispatch to avoid wasting an implementer turn on a repeat.
   */
  readonly reconstructed?: boolean
  /** Set instead when the instruction was read whole, but from a turn with no closing statement (#612). */
  readonly narration?: TurnRecord['narrationOnly']
}

/**
 * How far a task has got. One linear axis, ending in `complete`.
 *
 * `integrated` and `routed` are NOT on it, deliberately, and that is the whole point of this
 * type's shape. They are two independent facts — the seat's tree being ready and the advisor
 * having heard the report — reached in either order, and a single field cannot hold two of
 * those. Writing them both here was a real bug: at N=1 integration happens first and routing
 * second, so the final value came out `routed` by luck of the ordering, and the day a report
 * dispatched to the advisor before its merge finished, `integrated` would have overwritten
 * `routed` and every dependent of that task would have waited forever for a fact that had
 * already happened. `TaskRuntime.integratedAt` and `.routedAt` carry them instead.
 *
 * `complete` is therefore derived rather than declared: it means both facts hold. See
 * `recordCompletion`.
 *
 * At N=1 the integration boundary has nothing to do — one tree, and it is the operator's cwd
 * (D1) — but it is still a boundary that is crossed, because "nothing to commit" is a real
 * outcome that every read-only task takes at N>1 too.
 */
export type TaskState =
  | 'admitted'
  | 'ready'
  | 'assigned'
  | 'running'
  | 'reported'
  | 'complete'
  | 'cancelled'
  | 'failed'

/**
 * The verdict a task's turn is judged on, after a late revision has been taken into account.
 *
 * A seat is free when its turn ended **and** its verdict is graded (D4) — a `timed_out
 * (uncertain)` seat must not be handed more work. This is that grade, and its presence is the
 * dispatcher's proof that the judgement happened rather than an assumption that it did.
 */
export interface TaskGrade {
  /** The outcome acted on: the replacement's when a revision withdrew the original. */
  outcome: Outcome
  /** Whether a late signal withdrew the verdict the turn ended on. */
  superseded: boolean
}

/**
 * A dispatcher transition, stamped with a monotonic ordinal.
 *
 * Wall-clock timestamps cannot answer "did the next task get assigned before the previous
 * one's verdict was graded?" — two transitions in the same millisecond are indistinguishable,
 * and that is exactly the pair a scheduling bug would reorder. An ordinal from a single
 * counter can, and it is the only thing in this module that exists for the sake of being
 * checked rather than for the sake of scheduling.
 */
export interface TaskMark {
  event: TaskEvent
  ordinal: number
}

/**
 * Transitions worth stamping. A superset of `TaskState`: `sent` and `graded` are moments
 * inside `running` and `reported` respectively, and both are load-bearing for the invariant
 * above, which a state name alone would not record.
 */
export type TaskEvent =
  | 'admitted'
  | 'ready'
  | 'assigned'
  | 'sent'
  | 'ended'
  | 'reported'
  | 'graded'
  | 'released'
  | 'integrated'
  | 'routed'
  | 'cancelled'
  | 'failed'

/** What happened to a task. Every field here changes over its life; none of them are in `Task`. */
export interface TaskRuntime {
  state: TaskState
  /** The seat it was dispatched to, once assigned; unset while `ready`. */
  seat?: string | undefined
  /** Turn boundaries, for deadlines and liveness evidence. */
  sentAt?: number | undefined
  endedAt?: number | undefined
  /**
   * The `TurnEndEvent` this task's verdict was actually read from.
   *
   * The REPLACEMENT when a late revision withdrew the original, never the withdrawn one — so
   * it is set at grading rather than when the turn ended, because until supersession has been
   * resolved there is no answer to which event that is. Writing the first `turn_end` here and
   * overwriting it later would leave a window in which the field said something the relay had
   * already stopped believing, which is the same fault the pause path exists to avoid.
   */
  end?: TurnEndEvent | undefined
  /** When the boundary flow merged this task's work, or found nothing to commit. */
  integratedAt?: number | undefined
  /** When the report reached the advisor. Independent of `integratedAt`, in either order. */
  routedAt?: number | undefined
  /** The global `#seq` its report was recorded at — the task's place in real time. */
  reportSeq?: number | undefined
  /** Whether the transcript settle window was exhausted, as `#exchange` already returns. */
  unsettled?: boolean | undefined
  /** Set once the verdict has been resolved through supersession and judged. */
  grade?: TaskGrade | undefined
  /** When cancelled by a dependency, the causal `Task.id`; unset otherwise. */
  cancelledBy?: string | undefined
  /** Every transition, in order. Append-only. */
  marks: TaskMark[]
}

/**
 * Whether a seat can take a dispatch. Derived state: a seat is free because the dispatcher
 * finished handling its last task, not because anything told it so — the `AgentEvent` union
 * has no "idle" member and should not grow one, since a seat's freedom is a fact about the
 * dispatcher's bookkeeping rather than about the child process.
 */
export type SchedulerState =
  | 'idle'
  | 'queued'
  | 'running'
  | 'integrating'
  | 'rotation_pending'
  | 'merge_blocked'
  /**
   * A seat whose completed work is awaiting a reviewer's verdict (#72). Not free, and
   * unlike `merge_blocked` it takes NOTHING, not even a named repair -- there is nothing to
   * repair yet, only a verdict to wait for. Entered the moment review is admitted, deliberately
   * before the reviewer is dispatched: a seat sent new work while its last task's fate is
   * still open could have that work built on a base the run has not yet decided to keep.
   */
  | 'review_pending'
  /**
   * A seat whose completed work was REJECTED by review (#72). Takes only the `review_resolution`
   * task named for it, the same shape `merge_blocked` already enforces for `merge_resolution`.
   */
  | 'review_blocked'

/** The mutable execution state of one seat, keyed by participant id. */
export interface SeatExecution {
  readonly seat: string
  readonly role: RoleId
  state: SchedulerState
  /** `Task.id` in flight, or none. */
  current?: string | undefined
  /** When the seat last became free; the ordering key for role-targeted dispatch. */
  idleSince: number
  /** Tasks this seat has been dispatched. Diagnostic only; the queue is the record. */
  dispatched: number
}

/** Only `idle` and `queued` can take a dispatch, and only with nothing already in flight. */
export function isFree(seat: SeatExecution): boolean {
  return seat.current === undefined && (seat.state === 'idle' || seat.state === 'queued')
}

/**
 * Whether this seat can take THIS task. Free, or blocked and holding its own designated repair.
 *
 * A `merge_blocked` seat is not free, and ordinary work must never land on it: work sent to a
 * seat whose branch will not merge produces more commits on that branch and makes the conflict
 * bigger while the run reports healthy. But it has to remain reachable, because the only way
 * out is a task that resolves the conflict IN ITS OWN worktree, and a seat nothing can be sent
 * to is a seat nothing can repair.
 *
 * Three conditions, all of them, and none of them a reading of the instruction: the task must
 * be the designated `merge_resolution`, it must name a seat, and the seat it names must be
 * this one. Targeting alone was not enough — it let ANY seat-targeted task in, so the moment
 * something other than the relay's own redirection could address a seat, ordinary work would
 * flow onto a blocked one again.
 *
 * `review_blocked` is the same rule with `review_resolution` in place of `merge_resolution`
 * (#72): a seat rejected by review may take only its own named repair. `review_pending` grants
 * nothing — `isFree` is already false for it and no purpose unlocks it, because there is no
 * repair to dispatch until a verdict exists.
 */
export function canTake(seat: SeatExecution, task: Pick<Task, 'target' | 'purpose'>): boolean {
  if (seat.current !== undefined) return false
  if (isFree(seat)) return true
  if (seat.state === 'merge_blocked') {
    return task.purpose === 'merge_resolution' && task.target.kind === 'seat' && task.target.seat === seat.seat
  }
  if (seat.state === 'review_blocked') {
    return task.purpose === 'review_resolution' && task.target.kind === 'seat' && task.target.seat === seat.seat
  }
  return false
}

/**
 * How much admitted work is waiting for a seat.
 *
 * The reading behind `Ceilings.maxQueueDepth`. `admitted` and `ready` are the two states in
 * which a task exists and no seat has it: `admitted` is waiting on a dependency, `ready` is
 * waiting only on a seat, and an operator asking "how deep is the backlog" means both. Every
 * later state belongs to a seat and is `concurrentSeats`' problem, not this one.
 *
 * Here rather than in `guardrails.ts` because this module owns what these states mean.
 * `breached()` compares numbers; deciding which tasks are a queue is a scheduling fact.
 */
export function queueDepth(queue: readonly Task[], runtime: ReadonlyMap<string, TaskRuntime>): number {
  return queue.filter((t) => {
    const state = runtime.get(t.id)?.state
    return state === 'admitted' || state === 'ready'
  }).length
}

/**
 * How many seats are working right now.
 *
 * The reading behind `Ceilings.maxConcurrentSeats`. A seat counts from `#assign` to
 * `#reported` -- `state === 'running'` with a task in hand, which spans the task's `assigned`
 * and `running` states. Both conditions, not just the state: a seat left `running` with no
 * `current` would be a bookkeeping fault, and counting it would report phantom work rather
 * than surfacing the fault.
 *
 * `integrating` is excluded deliberately. That seat is occupied, but no agent is running on
 * it and no quota is being spent; a concurrency ceiling asks how much is IN FLIGHT. Counting
 * it would also make the number depend on how long the integration boundary takes, which at
 * N=1 is no time at all and at N>1 is not agent work either.
 */
export function concurrentSeats(seats: readonly SeatExecution[]): number {
  return seats.filter((s) => s.state === 'running' && s.current !== undefined).length
}

function matches(seat: SeatExecution, target: TaskTarget): boolean {
  return target.kind === 'seat' ? seat.seat === target.seat : seat.role === target.role
}

/** Seats a target could ever resolve to, free or not. Validation reads this; dispatch does not. */
export function seatsFor(seats: readonly SeatExecution[], target: TaskTarget): SeatExecution[] {
  return seats.filter((s) => matches(s, target))
}

/**
 * The seat a ready task should go to, or nothing if none is free.
 *
 * Role-targeted work goes to the **longest-idle** compatible seat, with the participant id as
 * the tie-breaker. Longest-idle spreads load and keeps one seat's context from growing much
 * faster than its peers'; the id tie-breaker makes the choice deterministic rather than
 * dependent on map iteration order, which is what lets a test assert it at all. At N=1 both
 * rules are trivially satisfied by the only seat that fills the role, which is the point.
 */
export function seatFor(
  seats: readonly SeatExecution[],
  task: Pick<Task, 'target' | 'purpose'>,
): SeatExecution | undefined {
  const free = seatsFor(seats, task.target).filter((s) => canTake(s, task))
  return free.sort((a, b) => a.idleSince - b.idleSince || a.seat.localeCompare(b.seat))[0]
}

/**
 * Record one of the two completion facts, and derive the state that results.
 *
 * Order-independent by construction. Both facts are their own field, so recording one cannot
 * erase the other however they interleave, and `complete` is computed from both rather than
 * being a place either of them writes to. This is one function rather than two so the rule
 * lives in one place: the bug it replaces was exactly the same rule written twice, once at
 * each boundary, with a shared field between them.
 *
 * `at` is passed in rather than read from a clock, so this stays testable without one.
 *
 * A task that failed or was cancelled keeps that state. Its facts are still recorded — the
 * record of what happened does not become less true because the task ended badly — but a
 * terminal failure is not overwritten by a boundary that ran anyway.
 */
export function recordCompletion(
  runtime: TaskRuntime,
  fact: 'integrated' | 'routed',
  at: number,
): void {
  if (fact === 'integrated') runtime.integratedAt = at
  else runtime.routedAt = at
  if (runtime.state === 'cancelled' || runtime.state === 'failed') return
  runtime.state =
    runtime.integratedAt !== undefined && runtime.routedAt !== undefined ? 'complete' : 'reported'
}

/**
 * Whether a task's report reached the advisor, and did so successfully.
 *
 * The PERSISTENT fact, not a state a later transition can move off. A dependent is written
 * against the advisor having heard its dependency's report; integration is a separate
 * question, and one the dependent has no stake in.
 *
 * Success, not merely terminality: a task that failed or was cancelled did not produce the
 * state its dependents were written against, even if a report of it was routed.
 */
export function routedSuccessfully(runtime: TaskRuntime | undefined): boolean {
  return (
    runtime?.routedAt !== undefined && runtime.state !== 'cancelled' && runtime.state !== 'failed'
  )
}

/**
 * Whether every dependency of a task has been successfully routed.
 *
 * Those that failed or were cancelled cancel the dependent instead, which is
 * `cancelledByDependency` below.
 */
export function dependenciesMet(
  task: Task,
  runtime: ReadonlyMap<string, TaskRuntime>,
): boolean {
  return task.dependsOn.every((id) => routedSuccessfully(runtime.get(id)))
}

/** The dependency that killed this task, if one did. Records the causal id, not merely the fact. */
export function cancelledByDependency(
  task: Task,
  runtime: ReadonlyMap<string, TaskRuntime>,
): string | undefined {
  return task.dependsOn.find((id) => {
    const state = runtime.get(id)?.state
    return state === 'failed' || state === 'cancelled'
  })
}

/**
 * Every queued task that can never become ready, and the dependency that killed each.
 *
 * `dependenciesMet` reads a PERSISTENT routed fact, so a task that failed keeps having
 * failed: nothing later makes `routedSuccessfully` true for it again. A dependent of a failed
 * task is therefore not waiting, it is finished waiting and does not know — it sits in the
 * queue at `admitted` forever, no seat is blocked by it, no request is outstanding, and every
 * individual state reports healthy while the run stops progressing. Cancelling it is the
 * PREVENTION of that state rather than the detection of it, and prevention is strictly
 * better: a detector reports after the fact something that need not have happened at all.
 *
 * Transitive, and computed to a fixpoint here rather than one round per dispatch. A chain
 * a -> b -> c dies whole the moment `a` fails; sweeping one hop at a time would leave `c`
 * queued until the next boundary, which is a queue that briefly holds a task nothing will
 * ever run — the exact state this exists to remove.
 *
 * Returns rather than mutates, unlike `recordCompletion`. Cancelling a task is a transition,
 * and transitions are `Relay`'s to perform because only it owns the objects and the ordinal
 * counter the marks are stamped from. Handing back a settled list also means the caller
 * applies a complete sweep or none of it; a fixpoint that mutated as it went could be
 * interrupted halfway into a state nobody designed.
 *
 * `admitted` and `ready` only. Anything further along belongs to a seat and is that seat's
 * turn to finish; killing a running task from the queue side would abandon a child mid-turn.
 */
export function cancelledByFailedDependencies(
  queue: readonly Task[],
  runtime: ReadonlyMap<string, TaskRuntime>,
): { task: Task; cancelledBy: string }[] {
  const doomed = new Map<string, string>()
  const ordered = [...queue].sort((a, b) => a.seq - b.seq)
  for (let changed = true; changed; ) {
    changed = false
    for (const task of ordered) {
      if (doomed.has(task.id)) continue
      const state = runtime.get(task.id)?.state
      if (state !== 'admitted' && state !== 'ready') continue
      // The single-hop rule stays in one place; this adds only the tasks THIS sweep has
      // already condemned, which the runtime does not know about yet.
      const cause = cancelledByDependency(task, runtime) ?? task.dependsOn.find((id) => doomed.has(id))
      if (cause === undefined) continue
      doomed.set(task.id, cause)
      changed = true
    }
  }
  // In `seq` order, so the chain reads from the failure outwards rather than in map order.
  return ordered.filter((t) => doomed.has(t.id)).map((task) => ({ task, cancelledBy: doomed.get(task.id)! }))
}

/**
 * The next task to assign, and where to put it.
 *
 * The lowest-`seq` ready task whose target seat is free. A later task may overtake an earlier
 * one that is still blocked on a dependency or whose target seat is busy: `seq` orders the
 * scan, so among tasks that *can* run the oldest wins, but it does not hold the queue behind
 * one that cannot. Head-of-line blocking on `dependsOn` would reintroduce lockstep through the
 * back door — a serial chain would idle every other seat for the length of the chain.
 */
export function nextDispatch(
  queue: readonly Task[],
  runtime: ReadonlyMap<string, TaskRuntime>,
  seats: readonly SeatExecution[],
): { task: Task; seat: SeatExecution } | undefined {
  for (const task of [...queue].sort((a, b) => a.seq - b.seq)) {
    if (runtime.get(task.id)?.state !== 'ready') continue
    const seat = seatFor(seats, task)
    if (seat) return { task, seat }
  }
  return undefined
}

/**
 * Why a seat cannot be handed this task, in words, or nothing if it can.
 *
 * The **ungraded** case is the one this exists for. A seat is free when its turn ended AND its
 * verdict is graded; freeing it at `turn_end` would hand more work to a session whose last
 * turn may have timed out, and the failure would look like a scheduling decision somebody made
 * rather than a check that was skipped. Returning the reason rather than a boolean is what
 * lets the caller put it in the error it raises.
 */
export function refuseDispatch(
  seat: SeatExecution,
  runtime: ReadonlyMap<string, TaskRuntime>,
  task?: Pick<Task, 'target' | 'purpose'>,
): string | undefined {
  if (seat.current !== undefined) {
    const held = runtime.get(seat.current)
    return held?.grade === undefined
      ? `${seat.seat} still holds ${seat.current}, whose verdict is not graded`
      : `${seat.seat} still holds ${seat.current}`
  }
  // Without a task this is the old question — "is this seat free" — which is the right one for
  // every caller that is not about to dispatch a specific one. With one it is the same question
  // `seatFor` answered, and the two must not be able to disagree: a seat `seatFor` chose and
  // `refuseDispatch` then refused would be a dispatcher deadlocking on itself.
  if (task ? !canTake(seat, task) : !isFree(seat)) return `${seat.seat} is ${seat.state}`
  return undefined
}

/**
 * An advisor reply, read as assignment decisions.
 *
 * The existing keywords survive as decisions of their own, matched exactly as the exchange loop
 * this replaced matched them, because a reply that ended a run yesterday must end one today.
 */
export type Decision =
  | {
      kind: 'instruct'
      instruction: string
      target: TaskTarget
      /**
       * A larger absolute budget the advisor asked for, in minutes (#193).
       *
       * Written `@seat implementer +90m: ...`. Absent is the identity and the ordinary case; the
       * run's own clocks are unchanged for every turn that does not ask.
       */
      budgetMin?: number
    }
  | { kind: 'done'; instruction: string }
  | { kind: 'escalate'; instruction: string }

/**
 * Why a reply produced no decisions.
 *
 * `empty` is today's empty instruction. The rest belong to the ADDRESSED form: a reply that
 * uses `@seat`/`@role` at all is held to it completely, because a reply that is half addressed
 * and half not is exactly the ambiguity a parser must not resolve on its own.
 *
 *   - `budget_out_of_range` — `+Nm` outside 1..MAX_TURN_BUDGET_MIN. Refused rather than clamped:
 *     granting a number nobody asked for would let the advisor believe it had more time than it
 *     has, which is the same class of falsehood as a report naming a model the seat is not on.
 *   - `unknown_target` — a seat id or role the run does not have. A hallucinated seat id that
 *     silently created capacity would be a scheduling decision nobody made.
 *   - `stray_prose` — text outside every directive. It is an instruction with no target, and
 *     attaching it to a neighbouring one would put work on a seat nobody named.
 *   - `empty_instruction` — a directive with nothing after it. A seat addressed and given
 *     nothing is a turn spent on a routing header.
 *   - `mixed_keyword` — DONE or ESCALATE inside an addressed reply. Ending the run and
 *     assigning work are different decisions and a reply cannot be both.
 */
export type ParseFailure = {
  why: 'empty' | 'unknown_target' | 'stray_prose' | 'empty_instruction' | 'mixed_keyword' | 'budget_out_of_range'
  detail: string
}

/**
 * WHICH of the two forms a reply was written in, carried out of the parser rather than
 * re-derived by its caller.
 *
 * The caller cannot recover this from the decisions. `@role implementer: do X` and a bare
 * `do X` on a run whose lead implementer fills that role produce the SAME `TaskTarget`, so a
 * relay reading the target back would call an addressed reply unaddressed whenever the
 * advisor addressed the role the fallback already points at. Reading the prose a second time
 * would be worse: two regexes for one question, in two files, and the one that drifts is the
 * one nothing dispatches on.
 *
 * So the parser says it, because the parser is what decided it (`first === -1` below).
 */
export type DecisionForm = 'addressed' | 'unaddressed'

/**
 * A reply the parser refused, and what it was TRYING to say.
 *
 * `form` and `named` are on the failure for the same reason they are on the success: the
 * instrument in `targeting.ts` asks whether the advisor used `@seat`/`@role` AT ALL, and that
 * question is settled here -- by `first === -1` -- strictly BEFORE any of the checks that can
 * refuse the reply. Dropping them on the way out lost the answer in the one direction that
 * misleads: `@seat nobody-here: do the thing` is POSITIVE evidence that the briefing elicited
 * the syntax, with a bad target, and a record that kept nothing about it let the run afterwards
 * report that no turn ever used the syntax. "The advisor never learned it" and "the advisor
 * used it and named a seat this run does not have" need opposite responses -- rewrite the
 * briefing, versus fix the seat names in it -- and a reader has to be able to tell them apart.
 *
 * This changes nothing about the refusal. The reply still fails whole, the caller still halts
 * and re-asks, and `named` is never routed to: it is what the reply ASKED FOR, unvalidated by
 * construction, since the reason this failure exists may be that one of these names is not a
 * seat. Nothing may pass it to the scheduler.
 */
export type ParseRefusal = ParseFailure & {
  ok: false
  /** Which form the reply was written in, decided before it was refused. */
  form: DecisionForm
  /**
   * Every `@seat`/`@role` the reply named, in order, exactly as written and NOT validated.
   *
   * Empty on the unaddressed form, which named nobody. On the addressed form this is every
   * directive in the reply including the one that caused the refusal, because the operator
   * question is which names the advisor reached for -- and on `stray_prose` the directives that
   * DID parse are the evidence that the reply was half in the addressed form.
   */
  named: readonly TaskTarget[]
}

export type ParseResult = { ok: true; form: DecisionForm; decisions: Decision[] } | ParseRefusal

/**
 * A line that addresses one seat or one role, and everything after it until the next such line.
 *
 * `@seat <id>:` and `@role <id>:`, anchored to the start of a line. Two spellings rather than
 * one, because seat ids and role ids share no namespace and cannot be told apart by shape: a
 * run has a seat called `implementer` AND a role called `implementer`, so a single `@implementer`
 * would need a precedence rule, and a precedence rule is a silent answer to a question the
 * advisor thought it had asked explicitly. Naming the KIND makes the reply say which it meant.
 *
 * `@` because that is the sigil this product already uses for addressing a participant -- the
 * console's `@advisor` / `@implementer` asides -- so the advisor is not learning a second
 * convention for the same idea.
 */
const DIRECTIVE = /^@(seat|role)[ \t]+([^\s:]+)(?:[ \t]+\+(\d+)m)?[ \t]*:[ \t]*(.*)$/

/**
 * The largest turn an advisor may ask for, in minutes (#193).
 *
 * A bound rather than a free hand, because the point of the per-turn budget is that it is a
 * REQUEST: a seat that could name any number would have exempted itself from the clock, and the
 * absolute deadline is the only thing that bounds what a run waits for -- ceilings are checked
 * between turns, so a turn nothing ends is a run nothing ends.
 *
 * Four hours is roughly twice the current default and far past any turn observed here; the
 * number is a ceiling on a mistake rather than a target.
 */
export const MAX_TURN_BUDGET_MIN = 240

/** DONE and ESCALATE, matched the way the whole-reply forms are, for the mixed-form refusal. */
const KEYWORD_LINE = /^(DONE|ESCALATE)\b/i

/**
 * An advisor reply read as a MILESTONE signal, when a checkpoint is armed. See
 * `operator_checkpoint` in `run.ts`.
 *
 * `undefined` for every reply that is not attempting one, which is the ordinary case and the
 * whole of what an UNARMED run ever sees -- this is never consulted unless the operator armed a
 * checkpoint, so an advisor writing `MILESTONE:` on a run with none is writing an ordinary
 * instruction and it is dispatched as one.
 *
 * Deliberately NOT a `Decision`, and not folded into `parseDecisions`. Whether a reply is a
 * milestone signal depends on whether a checkpoint is armed, which is run state the parser does
 * not have and must not be given: a parser that took an arming flag would be a parser whose
 * answer to "what did this reply say" depends on something the reply does not contain. So the
 * shape is read here, the arming is checked by the relay, and the two facts stay separable.
 *
 * ## Why the signal is prose rather than a `COMMAND:` directive or a slash command
 *
 * Every adapter delivers prose. A participant slash command is a Claude Code affordance that
 * `#submitAdvisorCommands` types into ONE seat, and an advisor on any other CLI could not send
 * one at all -- so a checkpoint expressed that way would be armable on every run and reportable
 * on some of them, which is a checkpoint that silently never fires. `DONE` and `ESCALATE` are
 * already whole-reply prose keywords for the same reason, and this is the third.
 */
export type MilestoneSignal =
  /** The milestone is reported reached, with what the advisor says about it. */
  | { ok: true; detail: string }
  /** It tried to signal and did not manage it. `why` is what the advisor is told. */
  | { ok: false; why: string }

/**
 * The keyword, matched exactly as `DONE` and `ESCALATE` are matched: at the start of the reply,
 * case-insensitively, on a word boundary.
 *
 * The cost is the same cost, and it is accepted for the same reason. An armed run whose advisor
 * opens an instruction with "Milestone two needs the parser first" is read as an attempted
 * signal, refused for carrying no colon, and asked again -- one turn, with a sentence saying
 * why. The alternative is a keyword the advisor can miss by shifting case, on the one signal
 * whose absence lets a run end at the wrong place.
 */
const MILESTONE_KEYWORD = /^MILESTONE\b/i

/** `MILESTONE:` and everything after it, which must be non-empty to be a report of anything. */
const MILESTONE_REPORT = /^MILESTONE:[ \t]*(\S[\s\S]*)$/i

/**
 * Read a reply as a milestone signal. Fails closed: an attempt that is not well formed is a
 * refusal, never an instruction.
 *
 * The two-step shape is the fail-closed part. A reply that begins with the keyword has
 * committed to being a signal, and what happens to it from there is either a report or a
 * refusal -- it is never allowed to fall through and be dispatched to a seat as work, because a
 * reply the advisor wrote as "we have arrived" delivered to an implementer as an instruction is
 * the worst of the three outcomes and the only silent one.
 */
export function readMilestone(reply: string): MilestoneSignal | undefined {
  const text = reply.trim()
  if (!MILESTONE_KEYWORD.test(text)) return undefined
  const report = MILESTONE_REPORT.exec(text)
  if (!report) {
    return {
      ok: false,
      why:
        `a milestone signal is the word MILESTONE, a colon, and what you are reporting -- ` +
        `"MILESTONE: the parser lands and its tests pass". This reply began with MILESTONE and ` +
        `carried neither the colon nor anything after it, so nothing was reported and nothing ` +
        `was dispatched.`,
    }
  }
  return { ok: true, detail: report[1]!.trim() }
}

/**
 * Parse an advisor reply into decisions, and **fail closed**.
 *
 * Two forms, and which one a reply is in is decided by whether it contains a directive line at
 * all:
 *
 *   - **unaddressed** — no `@seat`/`@role` anywhere. The whole reply is one instruction and it
 *     goes to `fallback`, which is exactly what this function did before the addressed form
 *     existed. This is the form the default run's advisor writes, because the syntax is only in
 *     its briefing when the run has more than one seat, and it must stay byte-identical.
 *   - **addressed** — at least one directive. Then EVERY part of the reply must belong to one,
 *     and any defect fails the WHOLE reply rather than the offending decision. Atomic on
 *     purpose: admitting the three decisions that parsed and dropping the fourth would run
 *     three-quarters of a plan the advisor wrote as one, and the quarter that vanished is the
 *     one nothing reports.
 *
 * A failure of either kind is treated exactly as an empty instruction is treated today:
 * recorded, and the advisor asked once more.
 *
 * `instruction` arrives already trimmed and with NOTE: lines lifted, because those are
 * addressed to the operator and must not reach a seat as part of the work.
 */
export function parseDecisions(
  instruction: string,
  seats: readonly SeatExecution[],
  fallback: TaskTarget,
): ParseResult {
  if (instruction === '')
    return { ok: false, form: 'unaddressed', named: [], why: 'empty', detail: 'the reply carried no instruction' }

  // WHICH FORM this is, decided before anything is read for meaning.
  //
  // The keyword tests used to run first, which is the same bug in both directions: a reply
  // beginning `DONE` and continuing with `@seat ...` lines took the whole-reply path and every
  // directive under it was discarded in silence -- the advisor believed it had ended the run
  // AND assigned two tasks, and got the first with no sign that the rest had gone. Deciding the
  // form first is what makes that impossible to express.
  //
  // A line inside a fenced code block is QUOTED (#531): an advisor showing the implementer a
  // reply to script, or a briefing to match, writes `@seat`, `DONE` and `ESCALATE` lines it
  // means none of. So a fenced line is never a directive and never a keyword, wherever it sits;
  // it is instruction text, and it reaches the seat byte-for-byte. See `fencedLines`.
  const lines = instruction.split('\n')
  const fenced = fencedLines(instruction)
  const directive = (i: number): RegExpExecArray | null => (fenced.has(i) ? null : DIRECTIVE.exec(lines[i]!))
  const keyword = (i: number): boolean => !fenced.has(i) && KEYWORD_LINE.test(lines[i]!.trim())
  const first = lines.findIndex((_, i) => directive(i) !== null)

  if (first === -1) {
    // The unaddressed form, unchanged down to the regexes: a reply that ended a run yesterday
    // must end one today, and this is the only form a default run's advisor can write.
    if (/^DONE\b/i.test(instruction)) {
      return { ok: true, form: 'unaddressed', decisions: [{ kind: 'done', instruction }] }
    }
    if (/^ESCALATE\b/i.test(instruction)) {
      return { ok: true, form: 'unaddressed', decisions: [{ kind: 'escalate', instruction }] }
    }
    // Validated against the run's CONFIGURED seats, not against the free ones: a task for a busy
    // seat is a scheduling wait, and a task for a seat that does not exist is a parse failure.
    if (seatsFor(seats, fallback).length === 0) {
      return {
        ok: false,
        form: 'unaddressed',
        // The fallback is the ORCHESTRATOR's target, not one the advisor named, so this reply
        // named nobody even though a target appears in the refusal.
        named: [],
        why: 'unknown_target',
        detail:
          fallback.kind === 'seat'
            ? `no seat named ${fallback.seat}`
            : `no seat fills the role ${fallback.role}`,
      }
    }
    return { ok: true, form: 'unaddressed', decisions: [{ kind: 'instruct', instruction, target: fallback }] }
  }

  // Every directive the reply wrote, collected BEFORE any of it is validated.
  //
  // Before, because from here on every exit is a refusal that would otherwise throw the answer
  // away, and the answer is the one `targeting.ts` needs: this reply used `@seat`/`@role`,
  // whatever became of it. Collected from the raw lines rather than from `blocks` below,
  // because two of the refusals -- a keyword above the first directive, and stray preamble --
  // happen before `blocks` is built, and a reply that is HALF in the addressed form is exactly
  // the one whose evidence of elicitation would otherwise be lost.
  const named: TaskTarget[] = []
  for (let i = 0; i < lines.length; i++) {
    const m = directive(i)
    if (m) named.push(m[1]! === 'seat' ? { kind: 'seat', seat: m[2]! } : { kind: 'role', role: m[2]! })
  }

  /** The refusal both keyword checks below produce. One wording, one rule. */
  const mixed = (line: string): ParseResult => ({
    ok: false,
    form: 'addressed',
    named,
    why: 'mixed_keyword',
    detail:
      `${line.trim().split(/\s/)[0]!.toUpperCase()} appears in a reply that also addresses seats. ` +
      `Ending the run and assigning work are different decisions; send them in different turns.`,
  })

  // A keyword ABOVE the first directive, which is the case that used to be read as a whole-reply
  // DONE with the directives under it discarded in silence. Checked before the stray-prose rule
  // that would otherwise catch it, because "you cannot end the run and assign work in one reply"
  // is the reason, and "there was text outside a directive" is only how it looked.
  //
  // Case-insensitive, which does mean an instruction body opening a line with "Done that
  // already" is refused and re-asked. That costs an advisor turn and says why; the alternative
  // costs an assignment nobody is told about.
  const above = lines.slice(0, first).findIndex((_, i) => keyword(i))
  if (above !== -1) return mixed(lines[above]!)

  // Anything before the first directive is work addressed to nobody. Not silently attached to
  // the first decision: the advisor that wrote a preamble and the advisor that wrote an
  // instruction it forgot to address look identical here, and one of them is asking for work to
  // happen on a seat it did not name.
  const preamble = lines.slice(0, first).join('\n').trim()
  if (preamble !== '') {
    return {
      ok: false,
      form: 'addressed',
      named,
      why: 'stray_prose',
      detail: `text before the first @seat/@role directive: ${JSON.stringify(preamble.slice(0, 80))}`,
    }
  }

  /**
   * One directive and its body, before either has been validated. Each body line carries
   * whether it is quoted, so the keyword check below can skip it; the text after the directive
   * on its own line is never quoted, since a fenced line is never a directive.
   */
  const blocks: { kind: string; name: string; budgetMin?: number; body: { text: string; quoted: boolean }[] }[] = []
  for (let i = first; i < lines.length; i++) {
    const line = lines[i]!
    const m = directive(i)
    if (m) {
      blocks.push({
        kind: m[1]!,
        name: m[2]!,
        // `+90m` between the seat and the colon: a request for a larger turn (#193).
        ...(m[3] === undefined ? {} : { budgetMin: Number(m[3]) }),
        body: m[4]! === '' ? [] : [{ text: m[4]!, quoted: false }],
      })
      continue
    }
    blocks.at(-1)!.body.push({ text: line, quoted: fenced.has(i) })
  }

  const decisions: Decision[] = []
  for (const block of blocks) {
    const body = block.body.map((l) => l.text).join('\n').trim()
    if (body === '') {
      return {
        ok: false,
        form: 'addressed',
        named,
        why: 'empty_instruction',
        detail: `@${block.kind} ${block.name} was addressed and given no instruction`,
      }
    }
    // And a keyword inside what a seat would be SENT. Separate from the scan above because a
    // body starts on the directive's own line -- `@seat x: DONE` is a keyword the line-level
    // scan cannot see, since that line begins with the directive.
    // Read off the block's lines rather than `body`, because only they know which are quoted;
    // trimming drops nothing but blank lines, which are never keywords, so the two agree.
    const inside = block.body.find((l) => !l.quoted && KEYWORD_LINE.test(l.text.trim()))
    if (inside !== undefined) return mixed(inside.text)
    const target: TaskTarget =
      block.kind === 'seat' ? { kind: 'seat', seat: block.name } : { kind: 'role', role: block.name }
    if (seatsFor(seats, target).length === 0) {
      return {
        ok: false,
        form: 'addressed',
        named,
        why: 'unknown_target',
        detail:
          target.kind === 'seat' ? `no seat named ${target.seat}` : `no seat fills the role ${target.role}`,
      }
    }
    // A budget larger than the ceiling is REFUSED rather than clamped (#193). Clamping would
    // grant a number nobody asked for and let the advisor believe it had more time than it has,
    // which is the same class of falsehood as a report naming a model the seat is not running.
    if (block.budgetMin !== undefined && (block.budgetMin < 1 || block.budgetMin > MAX_TURN_BUDGET_MIN)) {
      return {
        ok: false,
        form: 'addressed',
        named,
        why: 'budget_out_of_range',
        detail:
          `@${block.kind} ${block.name} asked for +${block.budgetMin}m; the range is 1..${MAX_TURN_BUDGET_MIN}`,
      }
    }
    decisions.push({
      kind: 'instruct',
      instruction: body,
      target,
      ...(block.budgetMin === undefined ? {} : { budgetMin: block.budgetMin }),
    })
  }
  return { ok: true, form: 'addressed', decisions }
}
