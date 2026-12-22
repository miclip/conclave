/**
 * Claude's boot failure on a child that is dead, before and after SessionStart (#508).
 *
 * Ready-then-exited is its own state: SessionStart arrived, so the "before reporting" sentence
 * would be false and its `conclave config check` remedy would blame a registration that worked
 * (#271's mistake). The pre-ready branch keeps its diagnosis and gains the exit status.
 */
import { strict as assert } from 'node:assert'
import test from 'node:test'

import { bootFailureMessage, interactiveWaitBudget, notNegotiatedAtBootMessage } from './claude.ts'

test('#508 ready then exited: says SessionStart arrived, gives the status and tail, not config check', () => {
  const m = bootFailureMessage({
    screen: '\u001b[?2004h\u001b[2GAPI Error: OAuth token has expired\n',
    cwd: '/w',
    alive: false,
    ready: true,
    exit: { exitCode: 7, reason: 'spontaneous' },
  })
  assert.match(m, /^claude reported SessionStart and then exited \(exit code 7\) before boot finished/)
  assert.doesNotMatch(m, /before reporting/)
  assert.doesNotMatch(m, /config check/, 'the registration demonstrably worked')
  assert.match(m, /raising --ready-timeout will not help/)
  assert.match(m, /Run `claude` in \/w by hand/)
  assert.match(m, /Its terminal last showed: "API Error: OAuth token has expired"\./)
})

test('#508 ready then signalled: the signal, not the filler exit code', () => {
  const m = bootFailureMessage({
    screen: '',
    cwd: '/w',
    alive: false,
    ready: true,
    exit: { exitCode: 0, signal: 15, reason: 'spontaneous' },
  })
  assert.match(m, /^claude reported SessionStart and then exited \(killed by signal 15\)/)
  assert.doesNotMatch(m, /exit code/)
  assert.doesNotMatch(m, /before reporting/)
  assert.match(m, /Its terminal showed no text before it exited\.$/)
})

test('#508 ready-then-exited wins over a trust dialog still in the buffer', () => {
  // Readiness makes the dialog branches false: if SessionStart arrived, no dialog was blocking it.
  const m = bootFailureMessage({
    screen: 'Do you trust the files in this folder?\n1. Yes, I trust this folder\n2. No, exit\n',
    cwd: '/w',
    alive: false,
    ready: true,
    exit: { exitCode: 1, reason: 'spontaneous' },
  })
  assert.match(m, /^claude reported SessionStart and then exited \(exit code 1\)/)
})

test('#508 the pre-ready death carries its exit status, by the signal-over-code rule', () => {
  const coded = bootFailureMessage({ screen: '', cwd: '/w', alive: false, exit: { exitCode: 7, reason: 'spontaneous' } })
  assert.match(coded, /^claude exited \(exit code 7\) before reporting SessionStart; run `conclave config check`/)
  const signalled = bootFailureMessage({
    screen: '',
    cwd: '/w',
    alive: false,
    exit: { exitCode: 0, signal: 15, reason: 'spontaneous' },
  })
  assert.match(signalled, /^claude exited \(killed by signal 15\) before reporting SessionStart/)
  assert.doesNotMatch(signalled, /exit code/)
})

test('#508 a live seat never takes the ready-then-exited branch', () => {
  const m = bootFailureMessage({ screen: 'x', cwd: '/w', alive: true, ready: true })
  assert.doesNotMatch(m, /reported SessionStart and then exited/)
})

test('#511 the interactive wait is capped at 30s however much of --ready-timeout is left', () => {
  assert.equal(interactiveWaitBudget(1_000_000 + 60_000, 1_000_000), 30_000)
})

test('#511 the interactive wait gets the remainder when less than 30s of --ready-timeout is left', () => {
  assert.equal(interactiveWaitBudget(1_000_000 + 1_500, 1_000_000), 1_500)
})

test('#511 the interactive wait gets nothing once the deadline has passed', () => {
  assert.equal(interactiveWaitBudget(1_000_000, 1_000_000 + 250), 0)
})

test('#511 a wait that had its full 30s says raising --ready-timeout will not extend it', () => {
  const message = notNegotiatedAtBootMessage(30_000)
  assert.equal(
    message,
    'boot waited 30s for claude to negotiate an interactive terminal and it had not, so the seat ' +
      'cannot be typed into yet. SessionStart arrived and the child is still running; if it ' +
      'negotiates later the seat becomes usable without a restart. 30s is the most boot waits for ' +
      'an interactive terminal, and raising --ready-timeout will not extend it: run `claude` by ' +
      "hand in the seat's directory to see what it is showing.",
  )
  assert.doesNotMatch(message, /raise --ready-timeout/)
})

test('#511 a wait cut short by --ready-timeout says so, and names the flag as the remedy', () => {
  assert.equal(
    notNegotiatedAtBootMessage(1_500),
    'boot waited 1.5s -- what remained of --ready-timeout -- for claude to negotiate an ' +
      'interactive terminal and it had not, so the seat cannot be typed into yet. SessionStart ' +
      'arrived and the child is still running; if it negotiates later the seat becomes usable ' +
      'without a restart. If this persists, raise --ready-timeout, or run `claude` by hand in the ' +
      "seat's directory to see what it is showing.",
  )
  assert.match(notNegotiatedAtBootMessage(250), /^boot waited 250ms -- what remained/)
})
