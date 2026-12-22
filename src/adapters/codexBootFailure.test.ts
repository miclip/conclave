/**
 * Codex's boot failure says whether the child exited or is alive, and what it showed (#505).
 *
 * `waitForOutput` resolves false both when the window lapses and when the child exits, and one
 * seven-word message covered both -- two states with opposite remedies.
 */
import { strict as assert } from 'node:assert'
import test from 'node:test'

import { codexBootFailureMessage } from './codex.ts'

test('#505 a child that exited is reported as exited, with its exit code and signal', () => {
  const m = codexBootFailureMessage({
    screen: '\u001b[31mError: unknown flag --nope\u001b[0m\n',
    alive: false,
    exit: { exitCode: 2, signal: 15, reason: 'spontaneous' },
  })
  assert.match(m, /^codex exited \(exit code 2, signal 15\) before negotiating an interactive terminal/)
  assert.match(m, /raising --ready-timeout will not help/, 'a dead seat is not a slow one')
  assert.match(m, /`codex doctor`/)
  assert.match(m, /`codex login status`/)
  assert.match(m, /Its terminal last showed: "Error: unknown flag --nope"/, 'the tail, through plainScreen')
  assert.doesNotMatch(m, /\u001b/, 'no raw escape sequences quoted at the operator')
  assert.doesNotMatch(m, /stayed alive/)
})

test('#505 an exit with no signal says so, and a silent death says it printed nothing', () => {
  const m = codexBootFailureMessage({ screen: '', alive: false, exit: { exitCode: 127, reason: 'spontaneous' } })
  assert.match(m, /exit code 127, no signal/)
  assert.match(m, /It printed nothing before exiting\./)
  assert.doesNotMatch(m, /Its terminal last showed/)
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
