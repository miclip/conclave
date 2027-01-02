/**
 * A run you can hold onto.
 *
 * `Relay.run()` is a single call that returns an outcome, which is the right shape for an
 * unattended run and the wrong one the moment a human is meant to decide something. When
 * the loop reaches a rotation candidate it has to stop, and a call that has already
 * returned cannot be continued — so the only recovery was to call `run()` again from the
 * original goal. That is not resuming. It replays work, loses the topic boundary the
 * session had reached, and hands already-consumed state to participants that have moved
 * past it.
 *
 * So a pause is a *state*, not a return value:
 *
 *   const run = relay.start(goal)
 *   const pause = await run.untilPause()
 *   await run.rotateImplementer()
 *   await run.continue()
 *
 * The loop suspends at the pause point holding everything it had — the advisor-turn counter, the
 * advisor's last instruction, the implementer's report — and picks up from there. Rotation
 * is safe at exactly that moment and nowhere else: no turn is in flight, so replacing the
 * implementer cannot race a send.
 *
 * Lifecycle logic lives here rather than in the future REPL. A console that owned the
 * transitions would be the only thing that could drive a session, and everything else --
 * tests, scripts, a daemon -- would have to reimplement them.
 */

import type { AuthorityConflict } from './authority.ts'
import type { Audience, RelayMessage } from './message.ts'
import type { RunReason } from './observe.ts'
import type { Verdict } from '../contract/outcome.ts'
import type { ChildLiveness, LivenessReading } from '../outcomes/liveness.ts'
import type { RotationResult } from '../rotation/rotate.ts'
import type { ResolutionRequest } from './resolution.ts'
import { modelRefusalBlock, type PauseModelRefusal } from './modelRefusal.ts'
import { requiresStatedReason } from './rotationIntent.ts'

export type RunState = 'running' | 'paused' | 'ended'

export type PauseReason =
  /** Mechanical degradation observed. The proxy is measured; the human decides. */
  | 'rotation_candidate'
  /** The advisor asked for a human. */
  | 'advisor_escalated'
  /**
   * The implementer asked a build-changing scope question that the instruction does not settle.
   *
   * A flag qualifies the result; an unanswered question blocks the build, because continuing
   * would choose an answer on the implementer's authority rather than the human's. The pause
   * carries the question and what has been done so far.
   */
  | 'implementer_unanswered'
  /** A turn ended as something other than `completed`. */
  | 'turn_incomplete'
  /**
   * An advisor instruction would reverse work traceable to a restricted human message.
   *
   * The orchestrator neither adjudicates nor prohibits: prohibition would make an aside an
   * invisible veto over legitimate correction. It notices, and hands the case to the only
   * party holding both sides. See `authority.ts`.
   */
  | 'authority_conflict'
  /**
   * A seat's work could not be merged, and the seat could not repair it either.
   *
   * NOT raised by the first conflict. A conflict is ordinary at N>1 and is handled inside the
   * run: the merge is aborted, that one seat is marked `merge_blocked`, and the advisor is
   * asked for an instruction that resolves it in the seat's own worktree. Every other seat
   * keeps working, because blocking a run on one seat's conflict is lockstep reached from a
   * different direction.
   *
   * This is the SECOND failure against the same integration parent — the repair was dispatched,
   * came back, and the boundary still will not go through. Nothing has changed that another
   * turn could change, so continuing would spend the advisor's budget re-asking a question the
   * seat has already failed to answer. What the operator gets is a decision point rather than
   * a run that quietly stops making progress.
   *
   * TWO conditions reach this reason, and they know different amounts about the seat's work.
   * A boundary that RETURNED a conflict has already crossed the commit step: `integrateSeat`
   * commits the seat's tree and only then merges, so a `blocked` result means the work is on
   * the seat's branch and the merge that failed came after it. A boundary that THREW may never
   * have got that far — the throw can come from reading the tree or from the commit itself —
   * so on that path nothing may have been committed at all.
   *
   * This doc used to assert "the work is committed on the seat's branch" for both, which is
   * an unobserved claim on the second one (#158, and the same defect as #150/#151). Neither
   * path asserts it now: the pause evidence reports the tree as it was READ at the moment the
   * halt was written, through `uncommittedClause`, so a clean tree and a tree still holding
   * work are told apart by observation rather than described by a stored sentence. Retention
   * is stated flatly alongside it because it does not depend on that reading.
   */
  | 'merge_blocked'
  /**
   * A reviewer rejected a seat's work twice against the same original task (#72).
   *
   * NOT raised by the first rejection: that becomes an ordinary `review_resolution` task,
   * dispatched back to the seat automatically, exactly as a merge conflict's repair is. This
   * is the SECOND rejection of the SAME work -- nothing has changed that another repair turn
   * could change, so the operator gets a decision point instead of a run that quietly keeps
   * dispatching repairs a reviewer keeps refusing.
   */
  | 'review_blocked'
  /**
   * The operator asked to stop at the next advisor-turn boundary.
   *
   * Not in the original set, and added for a reason worth recording: without it the only
   * way to reach a pause is to wait for the orchestrator to raise one, so "does a real
   * session survive a human-scale pause" could not be tested without first provoking a
   * real compaction — which is the precondition of the *other* live question. Two proofs
   * that can only be run together are one proof.
   *
   * It is also the plainer operator need: intervening in a session already in progress.
   */
  | 'operator_requested'
  /**
   * A MILESTONE the operator armed in advance, which the advisor now reports reaching.
   *
   * Every other reason here is raised by something going wrong, or by an operator reacting to a
   * run already in front of them. This one is neither: it is scheduled BEFORE the condition
   * exists, at `Relay.start` or through `RunHandle.armMilestone`, and it fires when a
   * participant judges that the thing the operator named has happened. `operator_requested` is
   * the same operator asking the run to stop NOW; this is them asking it to stop THEN.
   *
   * Two properties follow from who set it, and both are load-bearing:
   *
   *   - ONE SHOT. The checkpoint is disarmed by the resume that answers it, so a run continuing
   *     past the milestone does not stop again at every subsequent turn. Re-arming is another
   *     deliberate act.
   *   - THE OPERATOR'S ALONE to resolve, and `resolutionFor` says so. The advisor cannot resolve
   *     it by the same act that raised it -- a checkpoint the reporting party could clear is a
   *     checkpoint that was never set -- and no mechanism can, because what the operator wanted
   *     was to LOOK. The scope is the conclave for the same reason `operator_requested` is: what
   *     stops is the admission of further work, not one seat's.
   *
   * FAIL CLOSED is the whole of its value. While it is armed the advisor's `DONE` does not end
   * the run: a run that could finish before the checkpoint fired would be a checkpoint that
   * silently did not exist, and an operator who armed one and got a completed run has no way to
   * tell that from a run whose milestone was never reached. So DONE is refused and re-asked, a
   * malformed milestone signal dispatches nothing and is re-asked, and ordinary instructions
   * carry on until the signal arrives.
   */
  | 'operator_checkpoint'

/**
 * What the operator can do from here — filtered to what would actually change something.
 *
 * It used to be "descriptive: the methods exist regardless", and that cost a real run. An
 * operator whose ADVISOR had gone silent was offered `rotate`, chose it, and nothing
 * happened: rotation replaces the implementer, always. They found out by reading `rotations`
 * in the status JSON afterwards, having spent a turn on it.
 *
 * A menu is a claim about what will help. Listing an option that cannot apply here is the
 * same fault as a diagnostic that recommends the wrong remedy — see the pause options built
 * in `Relay.#halt`.
 */
export type PauseOption = 'continue' | 'wait' | 'rotate' | 'constrain' | 'abort'

/**
 * What an operator types to take an option.
 *
 * `options` names what may be done and not how, and one of its names is not a command: a run is
 * constrained by typing at it. The console knew that and `status --json` did not say it (#467),
 * so a driver reading the list literally went looking for a `/constrain`.
 *
 *   - `command`: a slash command, spelled as it is typed. `argument` is text that has to follow
 *     it for the command to act; without one, the command works bare. Optional arguments
 *     (`/wait` minutes, a message after `/continue`) are not listed. Only `/rotate` ever has
 *     one, and not at every pause: a rotation the operator chose must say why, and accepting a
 *     rotation candidate must not, because the record then carries the proxy's words (#75).
 *   - `message`: any text with no `/command` or `>seat` prefix. `resumes` is there because a
 *     message at a pause ANSWERS it: the text is delivered and the run continues, under the same
 *     mid-turn guard as `/continue`.
 */
export type OptionInvocation =
  | { kind: 'command'; command: `/${string}`; argument?: { name: 'reason'; required: true } }
  | { kind: 'message'; prefixed: false; resumes: true }

const OPTION_INVOCATION: Record<PauseOption, OptionInvocation> = {
  continue: { kind: 'command', command: '/continue' },
  wait: { kind: 'command', command: '/wait' },
  rotate: { kind: 'command', command: '/rotate' },
  constrain: { kind: 'message', prefixed: false, resumes: true },
  abort: { kind: 'command', command: '/abort' },
}

/**
 * The invocation of each option offered, and of no other. Copies, so a record owns its own.
 *
 * `rotateNeedsReason` is the handle's `rotationNeedsReason()`, which is also what makes the
 * console ask for one, so what is advertised and what is enforced are the same answer.
 */
export function invocationsOf(
  options: readonly PauseOption[],
  rotateNeedsReason: boolean,
): RunPause['optionInvocations'] {
  return Object.fromEntries(
    options.map((o) => [
      o,
      {
        ...OPTION_INVOCATION[o],
        ...(o === 'rotate' && rotateNeedsReason ? { argument: { name: 'reason', required: true } } : {}),
      },
    ]),
  )
}

/**
 * The claim a pause was raised on, withdrawn by the system after the fact.
 *
 * A pause is an ASSERTION the orchestrator makes to a human, and the evidence model is
 * explicitly allowed to keep working on a turn after reporting a verdict — that is what a
 * `revision` is for. So the two can diverge: a run pauses on `timed_out`, a late `Stop`
 * proves the turn completed, and the human is left adjudicating a verdict nothing stands
 * behind any more.
 *
 * The run STAYS PAUSED when this arrives. Withdrawing the reason for a decision is not the
 * same as making it, and resuming on the system's own behalf would take the choice away at
 * exactly the moment it became easy to make. The orchestrator surfaces; the human decides.
 */
export interface PauseSupersession {
  at: number
  /** Assembled from the revision rather than narrated, per §9: what the human should read. */
  note: string
  /**
   * The replacement verdict, once the adapter has issued one.
   *
   * Most outcomes are terminal: the turn has ended one way or another. `timed_out` is the
   * exception — a repeatedly firing watchdog can re-report the same still-running turn. The
   * replacement `outcome` is what distinguishes "the turn ended" from "the turn is still
   * running".
   */
  verdict?: Verdict | undefined
}

/**
 * The operator looked, judged the child healthy, and chose to keep waiting.
 *
 * Distinct from an unanswered pause, which is what it was indistinguishable from. A status
 * file saying `paused` could not tell "waiting on someone who has not looked" from "someone
 * looked and decided", and neither could a monitor polling `state` -- which never changes
 * across the whole episode, because the run stays paused through the supersession too.
 *
 * It is NOT a watchdog re-arm. By the time a pause exists the turn has already settled: the
 * adapter fired, issued a verdict, and `#exchange` returned. There is no clock left to
 * extend. What this extends is the PAUSE -- how long the operator is prepared to sit here
 * before being told again -- which is the thing they were actually deciding.
 */
export interface PauseWait {
  at: number
  /** When to say something if the verdict has still not been superseded. */
  until: number
  /** The operator's stated reason, when they gave one. */
  detail?: string | undefined
}

/**
 * A `/continue` refused because the child was mid-turn.
 *
 * The run stays paused, so a watcher polling `state` sees no change. The refusal is the only
 * durable record that a decision was attempted and rejected, and it carries what it was decided
 * on so the reason is inspectable later rather than being a transient console line.
 *
 * `reason` is now the TURN, not the CPU: `describeActiveTurn` over the child's own
 * `turn_start`/`turn_end` events. `liveness` is optional and always was colour -- it is absent
 * when the adapter names no child process, and present when it does, but nothing decided on it
 * either way. It stays on the record because an operator reading a refusal afterwards is
 * entitled to the measurement that was taken beside it.
 */
export interface PauseContinueRefusal {
  at: number
  reason: string
  liveness?: ChildLiveness | undefined
}

/**
 * A forced resume, recorded so the two cases #125 names stay separable in the record:
 * a force that overrode a WRONG refusal (child idle, guard noisy, the run proceeded) and a
 * force that overrode a RIGHT one (child mid-turn, the send went into a live turn, the run
 * died). Today both are the same absence -- a force is recorded nowhere, and the refusal it
 * answered evaporates with the pause on resume.
 *
 * WHAT IS RECORDED IS FACTS, never a verdict. The two halves:
 *
 *   - WHAT IT OVERRODE, known at the moment of the force: the evidence the guard read (per
 *     sampled seat, the open turn's description or the explicit fact that there was none),
 *     and whether the operator had already been shown a refusal. This half is complete at
 *     `at` and never changes afterwards.
 *   - WHAT FOLLOWED, filled when the run ends: the run's terminal outcome and its DISTANCE
 *     from the force, in completed turns and milliseconds. The distance is the honesty of
 *     the whole record. A run that ends before completing one more turn after a force died
 *     in the only window where the force is attributable -- post-#117 that ending is
 *     `peer_busy`, the send precondition expiring against the live turn the force released
 *     into. A run that ends three turns later died of its own affairs, and this record says
 *     only that it ended, and how far away -- proximity, not causation. A ledger that
 *     overclaims is worse than one that records less: the analyst separates "justified"
 *     from "killed a run" by reading the distance, so the ledger itself never has to.
 *
 * Lives on the `RunHandle`, the one object both the console (which applies the force) and
 * the relay (which learns the outcome) can see -- the same arrangement as the suspension
 * ledger, and for the same reason: a record kept beside either one alone would have to be
 * closed in every place the other can end the run.
 */
export interface ForceRecord {
  /** When the force was applied. */
  at: number
  /** The pause the force resumed from, so the entry lines up against the pause's own record. */
  pause: Pick<RunPause, 'reason' | 'atSeq'>
  /**
   * What the guard read at the moment of the force, per seat the pause scoped it to sample.
   * `turn` is `describeActiveTurn` of the seat's open turn, or `null` when no turn was open
   * -- the explicit fact of an idle child, not an omitted one. `liveness` is the CPU colour
   * sampled beside the reading, present when the adapter names a child process; it decided
   * nothing and says so by its optionality, exactly as on `PauseContinueRefusal`.
   */
  overrode: Array<{ seat: string; turn: string | null; liveness?: ChildLiveness | undefined }>
  /**
   * Whether a refusal was already on the pause when the force landed: the difference between
   * an operator who was refused and forced past it and one who forced blind. Both are legal;
   * they are different populations when the guard's refusal rate is scored, and recording them
   * as one is the contamination #75 named for rotations.
   */
  refusedFirst: boolean
  /**
   * Turns the relay had completed when the force was applied -- the baseline the outcome
   * distance in `followedBy` is read against.
   */
  turnsTakenAtForce: number
  /**
   * What followed the force, or `null` while the run is still going. Spelled out rather than
   * omitted (#103): an absent key is a reader guessing whether the run is alive or the field
   * is new. When set: the run's terminal outcome, and its distance from the force in
   * completed turns and milliseconds. `turnsCompleted: 0` is the attributable window; larger
   * is the run's own story. No causal label is ever written here.
   */
  followedBy: { outcome: RunReason; detail?: string | undefined; turnsCompleted: number; ms: number } | null
  /**
   * The fate of the FIRST send attempted after the force to a seat the force overrode — the
   * immediate next turn's fate, the only consequence honestly attributable to the force.
   * `null` means no send to an overridden seat happened before the run ended (teardown
   * mid-wait is a real case — a `TurnAbandonedError` exit stamps nothing).
   * `sent` = no open turn at send time; `sent_after_wait` = the target was still mid-turn but
   * its turn ended inside the bound; `expired` = the bound lapsed against the live turn.
   */
  send: { seat: string; outcome: 'sent' | 'sent_after_wait' | 'expired'; waitMs: number } | null
}

/**
 * The liveness measurement behind this pause's evidence, as a fact rather than as prose.
 *
 * `evidence` is a `string[]` an operator reads. An AGENT operator — which the run this was
 * reported from was — has to regex it, and the thing it most needs out of that line is the one
 * thing the line never carried: when the measurement was taken. So the fact is published
 * alongside the sentence, and the sentence is rendered from the fact.
 *
 * REFRESHED IN PLACE while the pause lasts, boundedly. `#refreshPauseLiveness` in `relay.ts`
 * re-samples the child, rewrites `evidence[index]` and updates this block, so a poller reading
 * `status.json` twenty seconds apart gets two different readings rather than one replayed
 * forever. That was #101: the pause's liveness line said `is still working (cpu 3.3%, 5.1%,
 * 3.5%)` for minutes after the child had dropped to 0.2% and the turn had ended, and an
 * operator waited out a turn that was already over on the strength of it.
 *
 * NOT what `/continue` decides on, and that is deliberate rather than an oversight. The guard
 * samples the child itself, at the instant of the decision, because continuing SENDS and a
 * reading up to `LIVENESS_REFRESH_EVERY_MS` old is not a reading of now. This block makes the
 * evidence honest about its age; it does not make it fresh enough to act on unseen. See
 * `resumeRun` in `src/repl/session.ts` and #43.
 */
export interface PauseLiveness {
  /** The seat whose child was measured. */
  participant: string
  /** Which entry of `evidence` this block is the fact behind. */
  index: number
  /** The most recent measurement. `sample.measuredAt` is when. */
  sample: ChildLiveness
  /** What that sample supports, so a machine reader need not parse the sentence. */
  reading: LivenessReading
  /** When the FIRST measurement was taken — the one the pause was raised carrying. */
  firstAt: number
  /** Re-measurements since. Bounded by `LIVENESS_REFRESH_LIMIT`. */
  refreshes: number
  /**
   * Why no further measurement will be taken, once that is true.
   *
   * Present means this reading is now fixed and only ages. Absent means it is still being
   * refreshed — which a reader must be able to tell apart, because a refresher that fell
   * silent at its bound and said nothing is the original defect wearing a newer number.
   */
  final?: string | undefined
}

/**
 * The operator's checkpoint on a run: what they armed, and whether it has been answered.
 *
 * Lives here rather than in `relay.ts` for the same reason `RunPause` does: it is a fact ABOUT
 * a run that the recorder, the console and the report all read, and a type declared inside the
 * relay would make each of them import the loop to describe its state.
 *
 * ## Why `state` and not merely presence
 *
 * A checkpoint could have been a `string | undefined` cleared on release, and it was, for one
 * revision. That shape cannot answer the question the whole feature exists for. Three runs have
 * to be told apart afterwards, and only the first two are distinguishable by presence:
 *
 *   - never armed: no checkpoint at all;
 *   - armed and REACHED: the advisor signalled, the operator looked, and let the run go on;
 *   - armed and NOT reached: the run ended -- done, budget, aborted, torn down -- with the
 *     signal never sent.
 *
 * The third is the one that must never be silent, and under the cleared-on-release shape it was
 * indistinguishable from the second in every artefact: both left `undefined` behind. So the
 * record persists, `#end` reads it, and a run that ended short of its checkpoint says so in its
 * own outcome detail.
 */
export interface ArmedCheckpoint {
  /**
   * Which arming this is, within this run. 1 for the first; a re-arm takes the next number.
   *
   * IDENTITY, and it exists because two checkpoints can be alive in one operator's head at
   * once. While checkpoint A is paused the operator may arm B -- a perfectly reasonable thing
   * to do, since they are looking at the tree and have decided where they want to stop next --
   * and the `/continue` that follows is an answer to A's question, not to B's. Without an
   * identity the release resolved whatever was live, so it stamped B as continued: B had never
   * been signalled, its `DONE` gate dropped, and the run could then finish at a checkpoint the
   * operator had just set and never seen.
   *
   * So the pause carries the generation it was raised for (`RunPause.checkpoint`) and the
   * release names it. A continuation whose generation is not the live one resolves a checkpoint
   * that is no longer live: A is marked continued in `checkpointHistory`, and B is untouched.
   *
   * PER RUN, and deliberately not the routing log's `seq`. That number orders MESSAGES and is
   * the coordinate `atSeq`, `audit()` and every pause already use; a second meaning for it here
   * would make "checkpoint 3" and "message 3" the same word for different things in one
   * document.
   */
  generation: number
  /** What the operator said they wanted to stop at, verbatim and trimmed. */
  milestone: string
  /**
   * Three facts, in the order they can happen, and the middle one is the point.
   *
   *   - `armed` — the operator asked; nothing has answered. `DONE` is refused here.
   *   - `signalled` — the ADVISOR judged the milestone reached and said so, and the pause is in
   *     front of the operator. Still armed in every behavioural sense; what has happened is that
   *     a participant reported, not that the operator accepted.
   *   - `continued` — the OPERATOR looked and let the run go on. Only this is acceptance, and
   *     only this spends the checkpoint.
   *
   * `signalled` used to be folded into the release, and that made an abort at the checkpoint
   * pause unreadable: the record said `armed`, so the run reported that the milestone was never
   * reached, when in fact the advisor had reported it and the operator had chosen to stop rather
   * than carry on. Those are opposite readings of the same run. An abort now leaves `signalled`,
   * and the not-reached sentence is written only for a run that ended with nothing signalled at
   * all.
   */
  state: 'armed' | 'signalled' | 'continued'
  /** When it was armed. A re-arm is a NEW record, so this is this generation's own time. */
  at: number
  /** When the advisor signalled it. Present from `signalled` onward, and never cleared. */
  signalledAt?: number | undefined
  /** When the operator continued past its pause. Present exactly when `state` is `continued`. */
  continuedAt?: number | undefined
}

export interface RunPause {
  reason: PauseReason
  /**
   * The condition this pause is the EFFECT of, classified on both axes (#56, D2).
   *
   * Computed at the halt site from the reason and the run's configuration, never stored or
   * declared by the condition itself -- see `resolution.ts`. Recorded rather than acted on:
   * a request whose authority is `mechanical` or `advisor` still produces this pause today,
   * because nothing exists yet that could resolve one, and dropping the pause first would
   * lose the decision point rather than automate it.
   *
   * `reason` above is the same value as `resolution.reason`; both are kept because this
   * field is the whole classification and the loose one is what every existing reader,
   * status file and rendering is written against.
   */
  resolution: ResolutionRequest
  detail: string
  /**
   * Why the orchestrator believes what it believes, in the project's provenance idiom.
   * A pause the operator cannot interrogate is a pause they will dismiss by reflex.
   */
  evidence: string[]
  options: PauseOption[]
  /**
   * How each entry of `options` is taken, keyed by it. See `OptionInvocation`.
   *
   * Derived from `options` by `invocationsOf`, never written by hand: `pauseAt` sets it, and
   * whatever changes `options` on a live pause calls `RunHandle.refreshInvocations`.
   */
  optionInvocations: Partial<Record<PauseOption, OptionInvocation>>
  /** Present only on `authority_conflict`: both sides, so the human can adjudicate. */
  conflict?: AuthorityConflict | undefined
  /**
   * Present on `turn_incomplete`: the `turn_end` this pause rests on. Adapters withdraw a
   * verdict BY SEQUENCE NUMBER, so this is what lets a later revision be matched to this
   * pause exactly, rather than guessed at from timing. The number is that session's own, and a
   * replacement in the same seat starts again.
   */
  verdictOf?: { participant: string; endSeq: number } | undefined
  /**
   * Present only on `operator_checkpoint`: WHICH checkpoint this pause is about.
   *
   * Structured rather than left to the evidence prose, because a reader has to be able to
   * correlate "the pause was raised for A" with "the live checkpoint is now B" after a paused
   * re-arm -- and the only alternative was parsing an English sentence out of `evidence`, which
   * is the kind of coupling this project has removed twice already (`candidate.assessedAs`
   * beside `detail`, and `PauseLiveness` beside its rendered line).
   *
   * The MILESTONE is copied here as well as the generation. It is the milestone as it stood when
   * the pause was raised, so a status document showing this pause beside a replaced top-level
   * block still says what the operator was actually asked about.
   */
  checkpoint?: { generation: number; milestone: string } | undefined
  /**
   * Present only on `rotation_candidate`: which class of degradation raised it (#247).
   *
   * `assess` returns `degraded | corroborated | unbacked | nothing`, and the relay is careful to
   * carry that WHOLE rather than as a boolean -- "two different questions to put to an operator,
   * and a class this code does not yet know about must not be silently answered by a decision
   * that was made about a different one". Everything an operator could read then folded two of
   * them together: `detail` says "compacted" for both `degraded` and `corroborated`, and
   * `RotationRecord.reason` copies that prose, so the flattening outlived the run.
   *
   * The distinction is the design's own. `degradation.ts`: degradation alone is sufficient
   * because "a model may compact without noticing, or notice and not say", and the complaint is
   * "corroborating evidence, never a precondition". So `corroborated` is the same event with an
   * independent second witness, and an operator weighing whether to accept a candidate is
   * weighing exactly that.
   *
   * As DATA beside the prose, not instead of it. `detail` still reads the way it did; this is
   * the same fact in a form a reader does not have to parse a sentence for -- which is what #10
   * needs to sort compactions by whether the seat noticed.
   */
  candidate?: { assessedAs: 'degraded' | 'corroborated' | 'unbacked' | 'nothing' } | undefined
  /**
   * Set when the provider refused this seat's model, on any `turn_incomplete` (#563).
   *
   * `options` is then `abort` alone, and the handle refuses every verb that would send.
   */
  modelRefusal?: PauseModelRefusal | undefined
  /** Set once the verdict named above has been withdrawn. See `PauseSupersession`. */
  superseded?: PauseSupersession | undefined
  /** Set when the operator chose to keep waiting rather than answer. See `PauseWait`. */
  waiting?: PauseWait | undefined
  /** Set when `/continue` was refused because the child was still working. See `PauseContinueRefusal`. */
  refusal?: PauseContinueRefusal | undefined
  /**
   * The liveness measurement behind one of the `evidence` lines, and its age. See
   * `PauseLiveness`. Absent where the pause carries no liveness line -- an adapter with no
   * child pid to name, or a halt site that measures nothing.
   */
  liveness?: PauseLiveness | undefined
  /** Position in the routing log when the run paused, for lining up against `audit()`. */
  atSeq: number
  at: number
}

/** A pause as its raiser states it. `pauseAt` supplies the rest. */
export type PauseRequest = Omit<RunPause, 'at' | 'optionInvocations'>

export interface RunOutcome {
  reason: RunReason
  detail?: string | undefined
}

/**
 * What the operator chose. Both variants have an author, and that is the point of the type.
 *
 * A pause can also end WITHOUT one — `settle()` resolves an outstanding `pauseAt()` with
 * `undefined` when the run is ended out from under it — and that absence is deliberately not a
 * third `Decision`. See `pauseAt` for the argument.
 */
export type Decision = { kind: 'continue' } | { kind: 'abort'; detail: string }

/**
 * What `armCheckpoint` displaced. The state as well as the milestone, because the two mean
 * different things to an operator: an `armed` one was still being waited for, a `signalled` one
 * the advisor had already reported reached. A `continued` one was spent, so it is never displaced.
 */
export interface ReplacedCheckpoint {
  milestone: string
  state: Exclude<ArmedCheckpoint['state'], 'continued'>
}

/**
 * What the handle is allowed to do to the relay.
 *
 * Deliberately four verbs rather than the relay itself: a handle holding the whole relay
 * would let an operator start a second run from inside a paused first one, and there is no
 * sensible meaning for that.
 */
export interface RunControl {
  rotate(reason: string): Promise<RotationResult>
  /**
   * The seat `rotate` would act on, or `undefined` when the current pause names none.
   *
   * Only so the handle can ask whether a reason must be STATED before it starts a transaction
   * (#75). Deliberately a read of the relay's own target rather than a second derivation from
   * the pause: a handle that resolved the seat differently would demand a reason for one seat
   * and then rotate another.
   */
  rotationTarget(): string | undefined
  constrain(text: string, audience: Audience): RelayMessage
  /**
   * Ask the loop to stop at its next advisor-turn boundary, ending the run with `detail`.
   *
   * The detail is carried so an abort accepted MID-TURN ends with the operator's words, as one
   * at a pause does through its `abort` decision (#532). The first request of a run is the one
   * kept: a second abort while the first drains is told the ending the first one chose.
   */
  requestStop(detail: string): void
  /** Ask the loop to pause at its next advisor-turn boundary. */
  requestPause(reason: string): void
  /**
   * Arm a one-shot checkpoint the advisor reports reaching. See `operator_checkpoint`.
   *
   * A fifth verb rather than a field on the handle, for the reason the other four are verbs:
   * the relay owns the loop's state and the handle owns none of it, so a checkpoint the handle
   * stored would be a second copy of a fact the loop is the only thing that can act on.
   *
   * Returns the checkpoint it REPLACED, when it replaced one, so the caller can say so. The
   * relay is the only thing that knows whether one was armed already, and a front end that
   * re-derived the answer from its own memory would get it wrong the first time two of them
   * armed one.
   */
  armCheckpoint(milestone: string): ReplacedCheckpoint | undefined
  /**
   * The checkpoint of THIS generation was continued. Called synchronously from `#release`.
   *
   * A sixth verb, and it exists because of a window that a test caught rather than a design that
   * predicted it. The relay used to spend the checkpoint at the statement after its `#halt`
   * returned, which is a MICROTASK after the operator's `/continue` -- so a console that read the
   * state in the same tick was told the checkpoint was still armed and that DONE would not end
   * the run, one instruction after the operator had released it. That is the stale-menu fault
   * this project already treats as a defect: an interface asserting something about what will
   * happen next, after the thing that decides it has already happened.
   *
   * So the release is announced from `#release`, which runs inside the operator's own call, and
   * there is no instant at which the run has resumed and the checkpoint still reads armed. Only
   * on a CONTINUE: an abort leaves the pause without accepting the milestone, and a run settled
   * out from under the question was never answered at all.
   *
   * `generation` is read off the PAUSE being released, not off whatever is live, so a
   * `/continue` answering checkpoint A cannot resolve a checkpoint B armed while A was paused.
   * See `ArmedCheckpoint.generation`.
   */
  checkpointContinued(generation: number): void
}

/** What a handle needs besides its control surface. Exists for the clock; see `RunHandle`. */
export interface RunHandleOptions {
  /**
   * The clock the suspension ledger is read from. Defaults to `Date.now`.
   *
   * Injected only so a test can drive a duration ceiling without sleeping. The relay passes
   * ITS clock in, because the ledger below is subtracted from the relay's own elapsed reading
   * and two clocks would make that subtraction meaningless.
   */
  now?: (() => number) | undefined
}

/**
 * The refusal for an empty milestone, shared by both arming sites (`RunHandle.armCheckpoint` and
 * `Relay.start`) so the two cannot drift. The example is there because an operator refused
 * without one is told what is missing but not what a milestone looks like.
 */
export const EMPTY_CHECKPOINT_REFUSAL =
  `a checkpoint needs a milestone stated, e.g. "the parser lands and its tests pass". It is what ` +
  `the advisor is told to watch for and what the pause is raised carrying, so an empty one would ` +
  `stop the run at a milestone nobody could name.`

/**
 * The `RunHandle.hold` reason a pause holds the run under. Exported so a test can name it
 * beside the relay's `permission:<seat>` holds; nothing outside this file opens one.
 */
export const PAUSE_HOLD = 'pause'

export class RunHandle {
  #control: RunControl
  #now: () => number
  #state: RunState = 'running'
  #pause: RunPause | undefined
  #outcome: RunOutcome | undefined
  /**
   * Whether `abort()` has asked the loop to stop. The run stays `running` until the turns in
   * flight are done, which can be minutes, so `#state` cannot say that it is already ending.
   */
  #stopRequested = false
  /**
   * How long this run has spent SUSPENDED, waiting for a human to decide: at a pause, or with a
   * seat stopped at a permission prompt (#315).
   *
   * Kept here because this class is the only thing that knows: `pauseAt` opens the interval and
   * every way out of a pause -- `continue`, `rotate`-then-`continue`, `abort`, and a `settle`
   * that ends the run while it is still paused -- closes it. A ledger kept beside the halt site
   * instead would have to be closed in four places and would miss the fourth. The permission
   * holds come in through `hold`/`releaseHold` from the relay, which is the one thing that sees
   * the prompt raised and the prompt answered, and `settle` closes those the same way.
   *
   * It exists because `--max-minutes` was measuring two different things with one number (#112).
   * A run suspended here is not running away: nothing is dispatched, no child is spending quota,
   * and the only thing advancing is a human's deliberation -- which may be a night's sleep. See
   * `Relay#pausedMs` for what is done with it and why that cannot unbound a stuck run.
   */
  #suspendedMs = 0
  /** When the current suspension began, or `undefined` while nothing is holding the run. */
  #suspendedSince: number | undefined
  /**
   * What is holding the run right now: `pause` while the operator is deciding one, and
   * `permission:<seat>` while that seat stands at a permission prompt (#315).
   *
   * A set rather than a flag because the reasons overlap. A seat can be at a prompt when a
   * pause is raised about another seat, and the pause can be answered while the prompt is
   * still up -- or the other way round. One interval, opened when the first reason arrives and
   * closed when the last one leaves, is the only reading that charges that stretch once: two
   * ledgers would count it twice, and a flag closed by whichever reason ended first would
   * charge the remainder to the run as if it were working.
   */
  #suspendedFor = new Set<string>()

  /**
   * Resolves the loop's `pauseAt()` once the operator decides — or with `undefined` if the run
   * is settled while they are still deciding, which is not a decision. See `pauseAt`.
   */
  #decide: ((d: Decision | undefined) => void) | undefined
  /** Waiting `untilPause()` callers. Resolved with the pause, or `undefined` if it ended. */
  #watchers: ((p: RunPause | undefined) => void)[] = []
  #settled: { resolve: (o: RunOutcome) => void; reject: (e: Error) => void }[] = []
  /**
   * Wait decisions the operator has made, keyed by the verdict they were made against.
   *
   * The current pause is mutated in place, so the memory is not needed for it. It is kept so
   * a later, distinct pause object raised for the same `verdictOf` can carry the same
   * unexpired decision forward — otherwise a repeatedly firing watchdog `timed_out` would
   * re-ask the same judgement, which is what issue #49 is about.
   *
   * Per session, because `endSeq` restarts with each and a seat can hold several (#621). This is
   * the current pause's; `#waitsOf` finds it again for a later pause about the same session.
   */
  #waitMemory = new Map<string, PauseWait>()
  #waitsOf = new WeakMap<object, Map<string, PauseWait>>()
  /**
   * Forced resumes, recorded at the moment they are applied so the record can tell a force
   * that overrode a refusal from one that did not. See `ForceRecord`.
   *
   * Kept here for the same reason the suspension ledger is: the handle is the one object that
   * sees both the console-side decision to force and the relay-side outcome, so a ledger kept
   * beside either one alone would have to be closed in every place the other can end the run.
   */
  #forces: ForceRecord[] = []

  constructor(control: RunControl, opts: RunHandleOptions = {}) {
    this.#control = control
    this.#now = opts.now ?? Date.now
  }

  #verdictKey(v: { participant: string; endSeq: number }): string {
    return `${v.participant}:${v.endSeq}`
  }

  get state(): RunState {
    return this.#state
  }

  /** The current pause, or `undefined` when the run is not paused. */
  get pause(): RunPause | undefined {
    return this.#pause
  }

  get outcome(): RunOutcome | undefined {
    return this.#outcome
  }

  /**
   * Total time suspended, INCLUDING the pause or prompt currently in front of the operator.
   *
   * Reads live rather than only on release, because the ceiling that consults it is checked
   * while the run is going and a pause that has not been answered yet is the longest one there
   * is. A reader taking this after the run ends gets the same total either way.
   */
  get suspendedMs(): number {
    const open = this.#suspendedSince === undefined ? 0 : this.#now() - this.#suspendedSince
    return this.#suspendedMs + open
  }

  /**
   * Hold the run for `reason`, opening the interval if nothing else is already holding it.
   *
   * The pause path calls this from `pauseAt`; the relay calls it for a seat stopped at a
   * permission prompt (#315). Idempotent per reason: a second request from a seat already at a
   * prompt replaces the first and does not restart the clock.
   *
   * A no-op once the run has ended, for the reason `pauseAt` gives at length: a permission event
   * can arrive from a reader still draining after `settle()`, and reopening the ledger then
   * would have `suspendedMs` grow for the life of the object (#142).
   */
  hold(reason: string): void {
    if (this.#state === 'ended') return
    if (this.#suspendedFor.size === 0) this.#suspendedSince = this.#now()
    this.#suspendedFor.add(reason)
  }

  /**
   * Release `reason`'s hold. The interval closes only when the LAST reason is released; a
   * reason that was never holding the run changes nothing.
   */
  releaseHold(reason: string): void {
    if (!this.#suspendedFor.delete(reason)) return
    if (this.#suspendedFor.size > 0) return
    this.#closeInterval()
  }

  /** Close the open interval whatever is holding it. Every ending of the run calls this. */
  #resumeClock(): void {
    this.#suspendedFor.clear()
    this.#closeInterval()
  }

  #closeInterval(): void {
    if (this.#suspendedSince === undefined) return
    this.#suspendedMs += this.#now() - this.#suspendedSince
    this.#suspendedSince = undefined
  }

  /** Every force applied to this run, copied so the caller cannot mutate the handle's ledger. */
  forceRecords(): ForceRecord[] {
    return this.#forces.map((f) => ({ ...f, overrode: f.overrode.map((o) => ({ ...o })) }))
  }

  /** Record a force. The caller builds the record; the handle only holds it. */
  recordForce(entry: ForceRecord): void {
    this.#forces.push(entry)
  }

  /**
   * Stamp the first post-force send to an overridden seat on every open force ledger entry.
   *
   * The send is the only mechanical consequence attributable to the force. Two forces before one
   * send both get stamped: the send followed both.
   */
  noteForceSend(seat: string, outcome: 'sent' | 'sent_after_wait' | 'expired', waitMs: number): void {
    for (const entry of this.#forces) {
      if (entry.send !== null) continue
      if (!entry.overrode.some((o) => o.seat === seat)) continue
      entry.send = { seat, outcome, waitMs }
    }
  }

  /**
   * Stamp the run's terminal outcome and its distance on every open force ledger entry.
   *
   * Called exactly once, immediately before `settle()`, so every path that ends the run
   * records the distance without a separate closing phase. The distance is a fact, not a causal
   * claim: `turnsCompleted` and `ms` measure how far from the force the ending was, and the
   * reader decides what that proximity means.
   */
  completeForces(outcome: RunOutcome, turnsTaken: number, at: number): void {
    for (const entry of this.#forces) {
      if (entry.followedBy !== null) continue
      entry.followedBy = {
        outcome: outcome.reason,
        ...(outcome.detail !== undefined ? { detail: outcome.detail } : {}),
        turnsCompleted: turnsTaken - entry.turnsTakenAtForce,
        ms: at - entry.at,
      }
    }
  }

  /**
   * Wait for the next pause.
   *
   * Resolves immediately if the run is already paused — an operator that attaches a moment
   * late must not wait forever for an event that has already happened. Resolves with
   * `undefined` if the run ends instead of pausing; `result()` then has the outcome.
   */
  untilPause(): Promise<RunPause | undefined> {
    if (this.#state === 'paused') return Promise.resolve(this.#pause)
    if (this.#state === 'ended') return Promise.resolve(undefined)
    return new Promise((resolve) => this.#watchers.push(resolve))
  }

  /**
   * The final outcome, for a run expected to finish without intervention.
   *
   * REJECTS if the run pauses while nothing is waiting for pauses. That is not a timeout
   * and not a heuristic: at the moment of a pause with no watcher, this promise provably
   * cannot settle without an operator action that the caller has demonstrably not
   * arranged, so the wait is unsatisfiable and saying so immediately beats hanging.
   *
   * The first live rotation deadlocked exactly here. Promotion succeeded, the loop paused
   * again, and the test sat on this promise until a 25-minute harness timeout reported it
   * as `timed_out` -- misfiling an orchestration deadlock as an agent turn overrunning,
   * with both agents idle and nothing scheduled.
   *
   * Drive pauses with `settled()` instead. Do not hold this promise while separately
   * looping on pauses: between iterations nothing is watching, and this would reject.
   */
  result(): Promise<RunOutcome> {
    if (this.#outcome) return Promise.resolve(this.#outcome)
    return new Promise((resolve, reject) => this.#settled.push({ resolve, reject }))
  }

  /**
   * The next thing that happens: a pause, or the end.
   *
   * One await covering both is what a supervising caller actually wants, and its absence
   * is what made the deadlock above possible -- `untilPause()` and `result()` are separate
   * promises, and a caller can only await one of them first.
   */
  async settled(): Promise<{ kind: 'paused'; pause: RunPause } | { kind: 'ended'; outcome: RunOutcome }> {
    if (this.#outcome) return { kind: 'ended', outcome: this.#outcome }
    if (this.#state === 'paused' && this.#pause) return { kind: 'paused', pause: this.#pause }
    const pause = await this.untilPause()
    return pause ? { kind: 'paused', pause } : { kind: 'ended', outcome: this.#outcome! }
  }

  /** Resume from a pause. Throws if the run is not paused — silence would be worse. */
  async continue(): Promise<void> {
    this.#refuseIfModelRefused()
    this.#release({ kind: 'continue' })
  }

  /**
   * Replace the implementer, then stay paused.
   *
   * Separate from `continue()` on purpose: rotating and resuming are two decisions, and an
   * operator may well want to read the handoff and the acceptance report before letting the
   * session carry on.
   *
   * ## Why an omitted reason is now sometimes refused (#75)
   *
   * This used to fall back to `pause.detail` whatever the pause was about, so an operator who
   * rotated for a reason of their own -- to get a fresh reader onto a just-committed criterion,
   * say -- had that rotation recorded in the words of whatever compaction happened to be on
   * screen. The record then said the proxy fired and the operator agreed, which is precisely
   * the correlation #10 is trying to measure, and it said it because rotating was cheap rather
   * than because it was true.
   *
   * The fallback survives where it is honest: at a `rotation_candidate` pause about the seat
   * being rotated, the proxy IS what spoke and agreeing with it is the whole of the operator's
   * contribution. Everywhere else the reason is the only thing distinguishing the two
   * populations, so it is asked for rather than invented.
   *
   * A THROW rather than a silent default, because the caller is a front end with an operator in
   * front of it and the remedy is one sentence from them. `src/repl/session.ts` prompts on the
   * same predicate rather than provoking this.
   *
   * ## Why an accepted candidate carries the PROXY's words even when the operator typed some
   *
   * The pause decides the reason, not the argument. `RotationRecord.reason` is defined as "the
   * proxy's detail when a candidate was accepted, the operator's own sentence otherwise", and
   * that is not a stylistic preference: it is what makes `intent` and `reason` describe the same
   * event. A record reading `candidate_accepted` beside a sentence the proxy never said is a
   * record where the two fields disagree, and an analysis reading either one alone gets a
   * different answer about the same rotation.
   *
   * So the branch is chosen by `rotationNeedsReason()` FIRST and the argument is consulted only
   * inside the branch where it is the only thing there is. `/rotate the session is wedged` at a
   * `rotation_candidate` pause about this seat is still agreement with the proxy -- the operator
   * added a gloss, not a different reason -- and the gloss is dropped rather than recorded as
   * the cause. The console says so out loud (`src/repl/session.ts`), because an operator who
   * typed a sentence and saw it vanish would reasonably assume it had been kept.
   *
   * ## And why a candidate with no detail is refused rather than papered over
   *
   * A sentence composed here would be the only text in the record and no participant would have
   * said it. That is worse than the borrowed detail this whole change exists to stop: borrowed
   * words are at least words somebody wrote about something. A blank detail on a
   * `rotation_candidate` is a malformed pause -- the relay always writes one -- so it is reported
   * as the defect it is rather than smoothed into a record that reads as evidence.
   */
  async rotateImplementer(reason?: string): Promise<RotationResult> {
    if (this.#state !== 'paused') {
      throw new Error(`can only rotate from a paused run; this one is '${this.#state}'`)
    }
    // A replacement is launched from the same argv, so it would ask for the same model.
    this.#refuseIfModelRefused()
    if (!this.rotationNeedsReason()) {
      // An accepted candidate. The proxy is what spoke, so the proxy's detail is what the record
      // carries -- whatever was passed.
      const detail = this.#pause?.detail?.trim()
      if (!detail) {
        throw new Error(
          `this pause is a rotation candidate about ` +
            `${this.#control.rotationTarget() ?? 'this seat'} but carries no detail, so there is ` +
            `nothing the proxy said to record as why the seat is being replaced. Composing one ` +
            `here would put text in the record that no participant wrote -- and a reason you pass ` +
            `is not it either, because accepting a candidate is agreement with the proxy and the ` +
            `record has to say what was agreed with. Fix the pause that raised this.`,
        )
      }
      return this.#control.rotate(detail)
    }
    const stated = reason?.trim()
    if (!stated) {
      throw new Error(
        `this rotation needs a reason. The pause in front of you is ` +
          `${this.#pause ? `'${this.#pause.reason}'` : 'absent'}, not a rotation candidate about ` +
          `${this.#control.rotationTarget() ?? 'this seat'}, so nothing here says why the seat is ` +
          `being replaced -- and borrowing the pause's own words would record a rotation you ` +
          `chose as one the degradation proxy prompted. Pass one: rotateImplementer('why').`,
      )
    }
    return this.#control.rotate(stated)
  }

  /**
   * Would a bare `rotateImplementer()` here be recorded in words nobody chose? (#75)
   *
   * Exposed so a front end can ASK before it commits an operator to a transaction it would have
   * to abandon -- the console prompts on this, and never provokes the throw above. Both read the
   * same predicate against the same target, so the console cannot prompt for one seat while the
   * handle rotates another.
   *
   * `true` when the target seat cannot be named at all. That is a pause offering no rotation
   * subject, and it is the case where borrowing a detail is least defensible: there is not even
   * a seat to say the borrowed words were about.
   */
  rotationNeedsReason(): boolean {
    return this.#needsReason(this.#pause)
  }

  #needsReason(pause: Pick<RunPause, 'reason' | 'resolution'> | undefined): boolean {
    const target = this.#control.rotationTarget()
    return target === undefined || requiresStatedReason(pause, target)
  }

  /** Bring `optionInvocations` back into step after `options` changed on the pause in place. */
  refreshInvocations(): void {
    if (this.#pause) {
      this.#pause.optionInvocations = invocationsOf(this.#pause.options, this.rotationNeedsReason())
    }
  }

  /**
   * Ask the run to pause at its next advisor-turn boundary.
   *
   * Not immediate, and cannot be: nothing is sent to a child mid-turn (§5c), so the
   * earliest safe point is after the turn in flight ends. Returns the pause once it is
   * reached, or `undefined` if the run finished first.
   */
  async requestPause(reason = 'the operator asked to pause'): Promise<RunPause | undefined> {
    if (this.#state === 'ended') return undefined
    if (this.#state === 'paused') return this.#pause
    this.#control.requestPause(reason)
    return this.untilPause()
  }

  /**
   * Arm a one-shot checkpoint: stop when the advisor reports reaching `milestone`.
   *
   * ARM and SIGNAL are two different acts and keep two different names. The operator ARMS a
   * checkpoint; the advisor SIGNALS a milestone by replying `MILESTONE: ...`. Naming this
   * `armMilestone` made the operator's verb and the participant's word the same word, and the
   * first thing that goes wrong when they are is a front end offering `/milestone` -- which
   * reads as the operator declaring the milestone reached on the advisor's behalf.
   *
   * Usable while the run is going, which is the case it exists for -- an operator who decides
   * mid-session that they want to look at the tree once the parser lands should not have to
   * restart to say so. Arming while PAUSED is legal too: the checkpoint takes effect on the
   * turn after the resume.
   *
   * REPLACES any checkpoint already armed rather than queueing a second, and RETURNS the
   * checkpoint it replaced so the caller can report it. Two checkpoints would need an order, and
   * there is no answer to which one a single `MILESTONE:` reply meant -- the signal names no
   * milestone, it reports that the armed one is reached. An operator who wants the second one
   * arms it after the first has fired.
   *
   * Throws on an ended run, on one `abort()` has already asked to stop, and on an empty
   * milestone. A run being aborted still reads `running` while its turns drain, and arming then
   * would promise a stop that cannot come and displace a checkpoint the advisor had already
   * signalled (#470). The empty milestone because the milestone is the
   * whole of what the advisor is told to watch for and what the pause is raised carrying: an
   * empty checkpoint would stop the run at a milestone nobody could state.
   */
  armCheckpoint(milestone: string): ReplacedCheckpoint | undefined {
    if (this.#state === 'ended') throw new Error('the run has ended')
    if (this.#stopRequested) {
      throw new Error('/abort was accepted and the run is ending, so no checkpoint can now be reached')
    }
    const stated = milestone.trim()
    if (!stated) {
      throw new Error(EMPTY_CHECKPOINT_REFUSAL)
    }
    return this.#control.armCheckpoint(stated)
  }

  /**
   * Add a human constraint. Carried into the next exchange at human rank.
   *
   * Usable while paused *and* while running, because the case that motivated the whole
   * intervention-gap discussion is a human reacting to something mid-session.
   *
   * Throws on an ended run and on one `abort()` has already asked to stop. A run being aborted
   * still reads `running` while its turns drain, and a constraint queued then is promised to a
   * next exchange the implementers never get; the advisor's one more exchange, carrying the held
   * seat's report, is not acted on either (#498). Refused before anything is recorded, so
   * nothing is queued and nothing is logged as said.
   */
  injectConstraint(text: string, audience: Audience = 'all'): RelayMessage {
    if (this.#state === 'ended') throw new Error('the run has ended')
    if (this.#stopRequested) throw new Error('/abort was accepted and the run is ending, so nothing was queued')
    this.#refuseIfModelRefused()
    return this.#control.constrain(text, audience)
  }

  /** End the run. Safe from either state. */
  async abort(detail = 'aborted by the operator'): Promise<RunOutcome> {
    if (this.#state === 'ended') return this.#outcome!
    this.#stopRequested = true
    this.#control.requestStop(detail)
    if (this.#state === 'paused') this.#release({ kind: 'abort', detail })
    return this.result()
  }

  /** Here rather than in a front end, so no caller can retry a refused model (#563). */
  #refuseIfModelRefused(): void {
    const block = modelRefusalBlock(this.#pause)
    if (block) throw new Error(block)
  }

  #release(d: Decision): void {
    if (this.#state !== 'paused' || !this.#decide) {
      throw new Error(`the run is '${this.#state}', not paused`)
    }
    // Announced HERE, inside the operator's own call, rather than left to the loop to notice one
    // microtask later. See `RunControl.checkpointContinued`. Read off the pause being released,
    // so a continue at any OTHER pause spends nothing -- and an abort at this one spends nothing
    // either, because ending the run is not accepting the milestone.
    //
    // The GENERATION comes off the pause too, which is what makes this answer the question it
    // was asked. `#pause.checkpoint` is written when the pause is raised and never edited, so it
    // names the checkpoint the operator is looking at even if they armed another one while
    // deciding.
    if (d.kind === 'continue' && this.#pause?.reason === 'operator_checkpoint' && this.#pause.checkpoint) {
      this.#control.checkpointContinued(this.#pause.checkpoint.generation)
    }
    const decide = this.#decide
    this.#decide = undefined
    this.#pause = undefined
    this.#state = 'running'
    // Before the loop is let go, so no part of the interval that follows can be charged to the
    // suspension. `abort` comes through here too and releases the hold the same way. Only the
    // pause's own hold: a seat still at a permission prompt keeps the interval open (#315).
    this.releaseHold(PAUSE_HOLD)
    decide(d)
  }

  // ---------------------------------------------------------------------------
  // Called by the relay's loop, not by the operator. TypeScript has no way to say
  // that, so it is said here instead.
  // ---------------------------------------------------------------------------

  /**
   * Suspend the loop until the operator decides.
   *
   * ## Resolving with `undefined`, and why that is not a synthesised abort (#142)
   *
   * There is a third way out of this promise besides `continue` and `abort`: the run can be
   * ENDED while the operator is still holding it. `relay.stop()` does that — a console reaching
   * the end of a piped stdin, a supervisor tearing a session down, a `t.after` cleaning up. The
   * run is over; nobody answered the question; the loop is nevertheless parked here.
   *
   * Something has to happen to this promise, and the two candidates are not equal:
   *
   *   - Resolve it with `{ kind: 'abort', detail: <something> }`. Unwinding then goes through
   *     the one path every other ending uses, which is genuinely worth having. But it records
   *     an operator decision that no operator made, with a detail no participant wrote, at the
   *     exact site whose job is to represent what a human chose. This repository refuses that
   *     trade in `rotateImplementer` — "composing one here would put text in the record that no
   *     participant wrote" — and the reason is the same one here: a `Decision` is evidence about
   *     a person, and a manufactured one is indistinguishable from a real one afterwards.
   *   - Leave it unresolved and settle the handle around it. Fewer moving parts at the instant
   *     of teardown, but the `#halt` frame beneath it is parked for the life of the process,
   *     holding the relay and its participants, and `#loop`'s `finally` never runs.
   *
   * So: `undefined`, which is neither. It says the only true thing — the run ended and no
   * decision was taken — and it says it in a shape a caller cannot mistake for a choice. The
   * loop unwinds through the same code an abort unwinds through, and `Relay#halt` reads the
   * absence as what it is: it returns the outcome the run ALREADY has rather than deriving a
   * new one, emits no `resume`, and arms no answer against the evidence nobody looked at.
   *
   * Widening `Decision` with a third variant would have done the same job and cost more: every
   * front end that switches on a decision would have to handle a case that is not one.
   *
   * @param stream what `verdictOf.endSeq` is a number in, by identity: one object per session. Not
   * in the pause, because it only decides which earlier waits this one may inherit.
   */
  pauseAt(pause: PauseRequest, stream: object = this): Promise<Decision | undefined> {
    // ENDED IS TERMINAL, and this is the line that makes it so.
    //
    // The loop is not stopped by `settle()`, only unblocked by it. `relay.stop()` can settle a
    // run that is between awaits rather than at a pause, and the loop then carries on to
    // whichever halt site was next -- a turn that came back `timed_out`, a rotation candidate --
    // and asks for a pause on a handle whose run is over. Without this, that call would flip
    // `state` back to `paused` on an ended run, REOPEN the suspension ledger that `settle()` had
    // just closed so `suspendedMs` grew for the life of the object again, hand a fresh pause to
    // `untilPause()` watchers who were told the run had ended, and then park forever because
    // nothing was ever going to answer it. That is every symptom of #142 restored one halt site
    // later, and #112's figures untrue again with it.
    //
    // Returning the no-decision result rather than throwing: the caller is the loop unwinding
    // past an ending it has not noticed yet, which is ordinary, and it already knows what to do
    // with an absent decision. Nothing is installed and nothing is notified, so a handle that has
    // ended cannot be observed as anything else afterwards.
    if (this.#state === 'ended') return Promise.resolve(undefined)
    const full: RunPause = {
      ...pause,
      optionInvocations: invocationsOf(pause.options, this.#needsReason(pause)),
      at: Date.now(),
    }
    // The suspension starts HERE, at the same instant the state flips, and on the ledger's own
    // clock rather than on `full.at` -- the pause is a document with a wall-clock timestamp on
    // it, and the two only have to agree in production. Nothing between this line and the
    // `await` the caller does can run for long, but the interval is opened first anyway: the
    // reading that matters is taken by whoever asks while the run is parked.
    this.hold(PAUSE_HOLD)
    // A later pause for the same turn inherits an unexpired wait decision so the operator
    // is not asked again until their stated deadline. Different turns or expired waits do not.
    this.#waitMemory = this.#waitsOf.get(stream) ?? new Map()
    this.#waitsOf.set(stream, this.#waitMemory)
    if (full.verdictOf) {
      const stored = this.#waitMemory.get(this.#verdictKey(full.verdictOf))
      if (stored && stored.until > Date.now()) {
        full.waiting = stored
      }
    }
    this.#pause = full
    this.#state = 'paused'
    const watchers = this.#watchers
    this.#watchers = []
    for (const w of watchers) w(this.#pause)

    // Nobody is waiting for pauses, but somebody is waiting for the end. That wait cannot
    // now be satisfied: the run will not advance until an operator decides, and a caller
    // holding only `result()` has shown it is not going to. Fail it here, where the reason
    // is known, rather than leaving it to whatever timeout notices much later and
    // attributes the stall to an agent.
    if (watchers.length === 0 && this.#settled.length > 0) {
      const waiting = this.#settled
      this.#settled = []
      const err = new Error(
        `the run paused (${pause.reason}: ${pause.detail}) and nothing is waiting for pauses. ` +
          `await settled() to handle pauses and the end together, or untilPause() before result().`,
      )
      for (const s of waiting) s.reject(err)
    }

    return new Promise<Decision | undefined>((resolve) => {
      this.#decide = resolve
    })
  }

  /**
   * Record that the verdict this pause was raised on has been withdrawn.
   *
   * MUTATES the pause in place rather than replacing it. Everyone who is ever going to hear
   * about this pause already holds the object — `untilPause()` resolved with it before the
   * revision existed, and there is no second resolution to give them — so a fresh object
   * would be an amendment nobody receives.
   *
   * Returns false when there is nothing to amend, which is the ordinary race and not an
   * error: the operator decided while the revision was in flight.
   */
  /**
   * Keep waiting, without deciding and without sending anything.
   *
   * Returns false when there is no pause to wait on, so a caller cannot record a decision
   * about nothing. Deliberately does NOT resolve `#decide`: the run stays paused, which is
   * the whole point -- this is a decision to defer, not a decision.
   */
  wait(info: PauseWait): boolean {
    if (this.#state !== 'paused' || !this.#pause) return false
    // The turn is proven over; there is nothing left to wait for.
    if (this.#pause.modelRefusal) return false
    this.#pause.waiting = info
    if (this.#pause.verdictOf) {
      this.#waitMemory.set(this.#verdictKey(this.#pause.verdictOf), info)
    }
    return true
  }

  supersede(info: PauseSupersession): boolean {
    if (this.#state !== 'paused' || !this.#pause) return false
    this.#pause.superseded = info
    // MUTATES the current pause in place, preserving the existing contract. The stored wait
    // decision is also kept keyed by `verdictOf`, so a later distinct pause for the same turn
    // can carry it forward.
    //
    // A `completed` replacement means the turn ended, so the wait is no longer about this turn.
    // Another `timed_out` is the only case where the turn is still running; an unexpired wait
    // carries across, but one that has lapsed is not a decision any more. Any other terminal
    // outcome also ends the turn, so the wait is cleared.
    if (this.#pause.verdictOf && info.verdict) {
      const key = this.#verdictKey(this.#pause.verdictOf)
      if (info.verdict.outcome === 'timed_out') {
        if (this.#pause.waiting && this.#pause.waiting.until <= Date.now()) {
          this.#pause.waiting = undefined
          this.#waitMemory.delete(key)
        }
      } else {
        this.#pause.waiting = undefined
        this.#waitMemory.delete(key)
      }
    }
    return true
  }

  /**
   * Record the terminal outcome and wake everyone waiting on anything.
   *
   * FIRST OUTCOME WINS, and every caller depends on that: `relay.stop()` settles from one side
   * while `#loop` settles from the other, and a run has one ending however those two interleave.
   * A `done` run tidied up afterwards must not come to be recorded as `stopped`, and a run
   * stopped mid-turn must not be recorded as the transport fault its own teardown provoked.
   */
  settle(outcome: RunOutcome): void {
    if (this.#outcome) return
    this.#outcome = outcome
    this.#state = 'ended'
    // The fourth exit, and the one a ledger kept at the halt site would have missed: a run can be
    // ended while it is still parked at a pause. Left open, the total would grow for as long as
    // the object lived and a report read afterwards would claim a suspension still running (#112).
    this.#resumeClock()
    this.#pause = undefined
    this.#waitMemory.clear()
    const watchers = this.#watchers
    this.#watchers = []
    for (const w of watchers) w(undefined)
    const settled = this.#settled
    this.#settled = []
    for (const s of settled) s.resolve(outcome)
    // Last, and after `#outcome` is set: the loop parked in `pauseAt` resumes on this, and the
    // first thing it does is read the outcome it is unwinding towards. `undefined` because
    // nobody decided anything -- the run ended underneath the question. See `pauseAt` (#142).
    const decide = this.#decide
    this.#decide = undefined
    decide?.(undefined)
  }
}
