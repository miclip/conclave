/**
 * How a `send()` ended, for the failure message of a check made BEFORE the outcome's own (#649).
 *
 * A test that compares evidence first -- what the child recorded, what it was sent, a precondition
 * -- fails without saying why the send was refused, and the refusal is usually the explanation.
 * `undefined` is a send that has not settled.
 */
export function sendOutcome(outcome: { error: string | undefined } | undefined): string {
  if (outcome === undefined) return 'send() had not settled'
  return outcome.error === undefined ? 'send() resolved' : `send() rejected: ${outcome.error}`
}
