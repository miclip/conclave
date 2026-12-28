/**
 * What a run says and forbids when the provider refused a seat's model (#563).
 *
 * The seat's session was launched with that model and keeps it, so every way of going on --
 * continuing, forcing, a message that resumes, rotating to a replacement launched from the same
 * argv -- sends to the model that was just refused. The repair is outside the run. Conclave says
 * which seat and which command, and does not choose the model.
 */

import type { ModelRefusal } from '../contract/outcome.ts'
import { shellQuote } from '../process/shellQuote.ts'
import type { RunPause } from './run.ts'

/** The refusal a pause carries: the provider's codes, and whose model it was. */
export interface PauseModelRefusal extends ModelRefusal {
  participant: string
  /** `ParticipantLaunch.model`: `null` when the argv named none and a default was used. */
  model: string | null
}

export interface RelaunchSeats {
  lead: string
  reviewer?: string | undefined
  /** The operator's `--implementers` list in order, or absent when there was no list. */
  listed?: readonly { id: string; agent: string }[] | undefined
}

/** The flag that names a model for exactly this seat, in the form this run was launched with. */
export function seatModelFlag(seat: string, seats: RelaunchSeats): string {
  if (seat === seats.lead) return '--advisor-args "-m <model>"'
  if (seat === seats.reviewer) return '--reviewer-args "-m <model>"'
  // A list's per-seat arguments beat `--implementer-args`, which would also change every seat.
  if (seats.listed) {
    const list = seats.listed.map((s) => (s.id === seat ? `${s.agent} -m <model>` : `<${s.id} as before>`))
    return `--implementers "${list.join(', ')}"`
  }
  return '--implementer-args "-m <model>"'
}

export function describeModelRefusal(r: PauseModelRefusal, seats: RelaunchSeats, runLog?: string): string {
  const codes = r.subreason ? `${r.code}, ${r.subreason}` : r.code
  const which =
    r.model === null
      ? `its configured default model (name unknown: the launch arguments name none)`
      : `its model \`${r.model}\``
  return (
    `The provider refused ${r.participant}'s turn because ${which} is not available to this account (${codes}). ` +
    `Sending again goes to the same model and fails the same way, so this run cannot be continued.\n\n` +
    `To recover, end this run and relaunch it from its log with a model you choose for ${r.participant}, ` +
    `keeping your other flags:\n\n` +
    `conclave session "<goal>" --resume ${runLog === undefined ? '<run log>' : shellQuote(runLog)} ${seatModelFlag(r.participant, seats)}`
  )
}

/** Why nothing can be sent from this pause, or `undefined` when something can. */
export function modelRefusalBlock(pause: RunPause | undefined): string | undefined {
  const r = pause?.modelRefusal
  if (!r) return undefined
  return (
    `nothing was sent or queued: the provider refused ${r.participant}'s model, and this run can only ` +
    `send to that same model again. /abort, then relaunch with another model as the pause describes`
  )
}
