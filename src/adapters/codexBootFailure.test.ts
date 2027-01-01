/**
 * Codex's boot failure says whether the child exited or is alive, and what it showed (#505).
 *
 * `waitForOutput` resolves false both when the window lapses and when the child exits, and one
 * seven-word message covered both -- two states with opposite remedies.
 */
import { strict as assert } from 'node:assert'
import test from 'node:test'

import { codexBootFailureMessage } from './codex.ts'

test('#505 a child that exited is reported as exited, with its exit code', () => {
  const m = codexBootFailureMessage({
    screen: '\u001b[31mError: unknown flag --nope\u001b[0m\n',
    alive: false,
    exit: { exitCode: 2, reason: 'spontaneous' },
  })
  assert.match(m, /^codex exited \(exit code 2\) before negotiating an interactive terminal/)
  assert.match(m, /raising --ready-timeout will not help/, 'a dead seat is not a slow one')
  assert.match(m, /`codex doctor`/)
  assert.match(m, /`codex login status`/)
  assert.match(m, /Its terminal last showed: "Error: unknown flag --nope"/, 'the tail, through plainScreen')
  assert.doesNotMatch(m, /\u001b/, 'no raw escape sequences quoted at the operator')
  assert.doesNotMatch(m, /stayed alive/)
})

test('#505 a silent death says it printed nothing', () => {
  const m = codexBootFailureMessage({ screen: '', alive: false, exit: { exitCode: 127, reason: 'spontaneous' } })
  assert.match(m, /exit code 127/)
  assert.match(m, /It printed nothing before exiting\./)
  assert.doesNotMatch(m, /Its terminal last showed/)
})

/**
 * A signal and an exit code are not both facts, and the input that pairs them cannot occur.
 *
 * This case asserted `{ exitCode: 2, signal: 15 }` and got `exit code 2, signal 15`. No child
 * reaches that state: one terminated by a signal has no exit status, and node-pty reports
 * `exitCode: 0` for it -- `codexBootFailure.start.test.ts` drives a real one and gets
 * `{ exitCode: 0, signal: 15 }`. So the old expectation was a shape the system never produces,
 * and the message it pinned put "exit code 0" in front of an operator for whom 0 means success
 * everywhere else.
 */
test('#505 a child killed by a signal is reported by the signal, without the exit code that is not a fact', () => {
  const m = codexBootFailureMessage({ screen: '', alive: false, exit: { exitCode: 0, signal: 15, reason: 'spontaneous' } })
  assert.match(m, /^codex exited \(killed by signal 15\) before negotiating an interactive terminal/)
  assert.doesNotMatch(m, /exit code/, 'the 0 beside a signal is node-pty filler, not a status')
})

test('#505 a dead child with no recorded exit says that rather than inventing one', () => {
  const m = codexBootFailureMessage({ screen: '', alive: false, exit: undefined })
  assert.match(m, /^codex exited \(exit status not recorded\)/)
})

test('#505 alive with output: the screen tail is the diagnosis, and the slow-seat remedy is offered', () => {
  const m = codexBootFailureMessage({
    screen: 'one\ntwo\n\u001b[2GSign in with ChatGPT\n   \nPress Enter to continue\n',
    alive: true,
  })
  assert.match(m, /^codex started and stayed alive but never negotiated an interactive terminal: it is up/)
  assert.match(m, /Its terminal last showed: "two" \/ "Sign in with ChatGPT" \/ "Press Enter to continue"\./, 'last three non-blank lines')
  assert.match(m, /--ready-timeout SECONDS/)
  assert.match(m, /`codex doctor`/)
  assert.doesNotMatch(m, /showed nothing at all/)
  assert.doesNotMatch(m, /exit code/)
})

test('#505 alive and empty is its own diagnosis', () => {
  const m = codexBootFailureMessage({ screen: '\u001b[?25l   \n\n', alive: true })
  assert.match(m, /^codex started and stayed alive but never negotiated an interactive terminal\. Its terminal showed nothing at all/)
  assert.match(m, /--ready-timeout SECONDS/)
  assert.match(m, /`codex login status`/)
  assert.doesNotMatch(m, /Its terminal last showed/)
})

/**
 * Negotiated, then exited (#508): the child reached readiness and died before `#boot` returned.
 *
 * The defect in the prose would be reusing the "before negotiating" sentence, which is false
 * here -- so that is what the `doesNotMatch` pins.
 */
test('#508 a child that negotiated and then exited says so, with its exit code and tail', () => {
  const m = codexBootFailureMessage({
    screen: '\u001b[?2004h\u001b[2GError: token expired\n',
    alive: false,
    exit: { exitCode: 3, reason: 'spontaneous' },
    negotiated: true,
  })
  assert.match(m, /^codex negotiated an interactive terminal and then exited \(exit code 3\) before boot finished/)
  assert.doesNotMatch(m, /before negotiating/)
  assert.match(m, /raising --ready-timeout will not help/)
  assert.match(m, /`codex doctor`/)
  assert.match(m, /Its terminal last showed: "Error: token expired"\./)
})

test('#508 negotiated then signalled: the signal, not the filler exit code', () => {
  const m = codexBootFailureMessage({
    screen: '\u001b[?2004h',
    alive: false,
    exit: { exitCode: 0, signal: 9, reason: 'spontaneous' },
    negotiated: true,
  })
  assert.match(m, /^codex negotiated an interactive terminal and then exited \(killed by signal 9\)/)
  assert.doesNotMatch(m, /exit code/)
  assert.doesNotMatch(m, /before negotiating/)
  assert.match(m, /Its terminal showed no text before it exited\.$/, 'an escape-only buffer is not text')
})

test('#601 a negotiated terminal that is blank at the deadline may be slow, and says so', () => {
  const m = codexBootFailureMessage({ screen: '', alive: true, noComposer: { cwd: '/w', lines: [] } })
  assert.match(m, /its screen is blank/)
  assert.match(m, /--ready-timeout SECONDS/, 'there is no question on screen for a longer wait to leave unanswered')
})
