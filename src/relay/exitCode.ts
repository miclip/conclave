/**
 * What a finished run's outcome is worth to whoever launched it, as a process exit code.
 *
 * One table for both front-ends (#461). It was inline in `relay`, and `session` returned 0
 * whatever happened, so the front-end recommended to agent drivers was the one that reported a
 * tree failing its own checks as a success.
 *
 * A `Record` over every `RunReason` rather than a list of the bad ones, so a reason added later
 * does not compile until somebody has decided which side it falls on.
 */

import type { RunReason } from './observe.ts'

export const EXIT_CODES: Readonly<Record<RunReason, 0 | 1>> = {
  done: 0,
  budget: 0,
  // The agents wanted a human, or the human ended it: the run did what it was asked to.
  escalated: 0,
  stopped: 0,
  // `peer_busy` and `invariant_violated` both used to arrive as `transport_failed` (#117, #74),
  // and keep the code they had then: a run that stopped without finishing is not a success.
  transport_failed: 1,
  peer_busy: 1,
  invariant_violated: 1,
  ceiling: 1,
  // The run finished and left a tree that does not pass its own checks (#80).
  integration_failed: 1,
  // Stdin reached EOF and tore an UNFINISHED run down. Only a console can end this way, so `relay`
  // had no answer to match; it is 1 because losing the control channel is a driver's mistake and
  // not an operator's choice, which is what separates it from `stopped`. The script that caused it
  // is the reader deciding on this code, and `_on_answer` looks healthy in every other respect.
  control_channel_closed: 1,
  control_channel_closed_on_answer: 1,
}

export function exitCodeFor(reason: RunReason): 0 | 1 {
  return EXIT_CODES[reason]
}
