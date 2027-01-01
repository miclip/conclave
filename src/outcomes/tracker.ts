/**
 * Accumulates evidence for one turn and reports when a verdict must be revised.
 *
 * `classify()` is a pure function of the evidence set, so it is order-independent by
 * construction. The order problem lives one level up, in the streaming path: an adapter
 * that emits a terminal event the moment a signal arrives can emit `completed` from a
 * `Stop`, and only afterwards read `turn_aborted` from the transcript.
 *
 * That earlier event was not merely early, it was wrong. This tracker exists so it gets
 * *withdrawn* rather than left standing next to its own contradiction — a consumer
 * following only `events()` must converge on the same state as `snapshot()`.
 *
 * Evidence is monotonic here: signals accumulate and are never dropped. So two
 * different arrival orders reach an identical final evidence set, and therefore an
 * identical final verdict and provenance. Only the intermediate events differ, which is
 * exactly what a revision is for.
 *
 * Two things change separately: what is CLAIMED about a turn, and the evidence for it. `verdict`
 * always holds the newest of both. An update is returned only for the claim (#592), because that
 * is what withdraws an ending a consumer has already acted on. So a stream's `turn_end` carries
 * the evidence as it was when the claim was first made, and `snapshot()` carries all of it.
 */

import type { Verdict } from '../contract/outcome.ts'
import { classify, evidence, type Evidence, type LaunchState } from './classify.ts'

export interface VerdictUpdate {
  /**
   * Absent when a previously reported verdict was WITHDRAWN without a replacement --
   * only possible via `resetTranscript`, when compaction removed the evidence a verdict
   * rested on.
   */
  verdict?: Verdict | undefined
  /**
   * Present when this replaces a terminal verdict already reported. The adapter should
   * emit a `revision` event withdrawing the earlier `turn_end` before emitting this one.
   */
  supersedes?: Verdict | undefined
}

/**
 * Whether two verdicts claim the same thing, whatever each rests on.
 *
 * Not provenance. Closing a session reads `task_complete` for every turn its `Stop` had already
 * ended, and comparing provenance turned each into a withdrawn and re-issued ending (#592). The
 * refusal IS part of the claim: it is what the relay offers the operator a decision on (#563).
 */
function sameClaim(a: Verdict, b: Verdict): boolean {
  return (
    a.outcome === b.outcome &&
    a.confidence === b.confidence &&
    a.modelRefusal?.code === b.modelRefusal?.code &&
    a.modelRefusal?.subreason === b.modelRefusal?.subreason
  )
}

export class TurnVerdictTracker {
  #evidence: Evidence
  #verdict: Verdict | undefined

  constructor(base: Partial<Evidence> & { agent: string }) {
    this.#evidence = evidence(base)
  }

  get evidence(): Evidence {
    return this.#evidence
  }

  /** The standing verdict, on everything observed so far -- including what no update was sent for. */
  get verdict(): Verdict | undefined {
    return this.#verdict
  }

  /** True once a terminal verdict has been reported to consumers. */
  get settled(): boolean {
    return this.#verdict !== undefined
  }

  /** Record a hook delivery. Repeats are ignored; evidence only accumulates. */
  observeHook(event: string, payload: Record<string, unknown> = {}): VerdictUpdate | undefined {
    if (!this.#evidence.hooks.includes(event)) this.#evidence.hooks.push(event)
    this.#evidence.hookPayloads[event] = payload
    return this.#reclassify()
  }

  observeTranscript(patch: Partial<Evidence['transcript']>): VerdictUpdate | undefined {
    this.#evidence.transcript = { ...this.#evidence.transcript, ...patch }
    return this.#reclassify()
  }

  /**
   * REPLACE transcript evidence rather than merging it.
   *
   * Everything else here is monotonic, which is what makes weaker repeated evidence
   * unable to resurrect a verdict. Compaction is the one thing that breaks that
   * assumption: a rewritten transcript may no longer contain a record the tracker has
   * already seen, and continuing to hold it would mean asserting something the source of
   * truth now denies.
   *
   * So after a rewrite the transcript half is rebuilt from what the transcript currently
   * says, not merged into what it used to say. A verdict resting solely on removed
   * evidence is withdrawn -- returned as an update with `supersedes` set and no
   * `verdict`. Hook and orchestrator evidence are untouched: those channels were not
   * rewritten.
   */
  resetTranscript(state: Evidence['transcript']): VerdictUpdate | undefined {
    this.#evidence.transcript = { ...state }
    const previous = this.#verdict
    const got = classify(this.#evidence)

    if (got.state === 'in_progress') {
      if (!previous) return undefined
      this.#verdict = undefined
      return { supersedes: previous }
    }

    return this.#hold(got)
  }

  observeProcess(patch: Partial<Evidence['process']>): VerdictUpdate | undefined {
    this.#evidence.process = { ...this.#evidence.process, ...patch }
    return this.#reclassify()
  }

  observeOrchestrator(patch: Partial<Evidence['orchestrator']>): VerdictUpdate | undefined {
    this.#evidence.orchestrator = { ...this.#evidence.orchestrator, ...patch }
    return this.#reclassify()
  }

  /**
   * Record that we have stopped observing this turn -- the adapter walked away from the
   * transport. Routed through the tracker rather than emitted directly, because a verdict
   * the tracker does not hold makes `events()` and `snapshot()` disagree: the stream says
   * transport_lost while the snapshot still reports in_progress.
   */
  observeObservationGap(): VerdictUpdate | undefined {
    this.#evidence.observationGap = true
    return this.#reclassify()
  }

  /**
   * Record what the child was launched with, or that it has now said something (#82).
   *
   * Merged rather than replaced, like the other patch observers, so an adapter can report the
   * model at arming time and the first sign of output whenever it arrives. The default it merges
   * into is the honest one for a caller that reports output without ever reporting a launch:
   * no model named, not the first turn, so nothing is diagnosed from it.
   */
  observeLaunch(patch: Partial<LaunchState>): VerdictUpdate | undefined {
    const base = this.#evidence.launch ?? { model: null, firstTurn: false, produced: false }
    this.#evidence.launch = { ...base, ...patch }
    return this.#reclassify()
  }

  observeElapsed(seconds: number): VerdictUpdate | undefined {
    this.#evidence.elapsedSeconds = seconds
    return this.#reclassify()
  }

  /**
   * The turn has produced nothing for `seconds`, and that is now considered too long.
   *
   * Separate from `observeElapsed` because the deadline that expired is different, and the
   * provenance a reader gets must say which -- "2700s with no Stop" reads as a turn working
   * hard, "no output for 720s" says it stopped.
   */
  observeIdle(seconds: number): VerdictUpdate | undefined {
    this.#evidence.idleSeconds = seconds
    return this.#reclassify()
  }

  #reclassify(): VerdictUpdate | undefined {
    const got = classify(this.#evidence)
    if (got.state === 'in_progress') return undefined

    return this.#hold(got)
  }

  /** Keep the newest verdict always, and report it only when it claims something new. */
  #hold(got: Partial<Verdict>): VerdictUpdate | undefined {
    const previous = this.#verdict
    const next: Verdict = {
      outcome: got.outcome!,
      confidence: got.confidence!,
      provenance: got.provenance!,
      ...(got.modelRefusal ? { modelRefusal: got.modelRefusal } : {}),
    }
    this.#verdict = next
    if (!previous) return { verdict: next }
    return sameClaim(previous, next) ? undefined : { verdict: next, supersedes: previous }
  }
}
