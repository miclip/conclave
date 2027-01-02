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
  const m = codexBootFailureMessage({ screen: '', alive: true, noComposer: { cwd: '/w', reason: { kind: 'blank' } } })
  assert.match(m, /its screen is blank/)
  assert.match(m, /--ready-timeout SECONDS/, 'there is no question on screen for a longer wait to leave unanswered')
})

/**
 * A tail is a diagnosis until it is a credential (#606). These messages are kept in the run's
 * record, and the last three rows of a sign-in page are its link and its one-time code.
 */
const ENDS = [
  ['dead', { alive: false, exit: { exitCode: 1, reason: 'spontaneous' } }],
  ['dead after negotiating', { alive: false, negotiated: true, exit: { exitCode: 1, reason: 'spontaneous' } }],
  ['alive, never negotiated', { alive: true }],
] as const

for (const [name, state] of ENDS) {
  test(`#606 sign-in text is not quoted: ${name}`, () => {
    const pages: [string, string, RegExp][] = [
      ['a device-code page', 'Enter this one-time code\n\n  ABCD-12345\n', /ABCD/],
      ['the same, drawn with cursor moves', 'Enter\u001b[9Gthis\u001b[14Gone-time\u001b[23Gcode\n\u001b[3Gpart\u001b[9Gone\n', /part one/],
      ['its rows long after its heading', 'Finish signing in via your browser\na\nb\nc\nrest-of-link\n', /rest-of-link/],
      ['a bare code', 'Waiting\n  WXYZ-98765\n', /WXYZ/],
      ['a sign-in link', 'Visit\nhttps://auth.openai.com/oauth/authorize?client_id=x&state=private\n', /private/],
      ['a link page', 'Open this link in your browser\nlink-part\n', /link-part/],
      ['the same, worded another way', 'Open the following link\nlink-part\n', /link-part/],
      ['the steps to sign in', 'Follow these steps to sign in\nstep-part\n', /step-part/],
      ...['code', 'state', 'token', 'client_id', 'code_challenge'].map((name): [string, string, RegExp] => [
        `a link that carries only ${name}`,
        `Visit\nhttps://example.com/callback?${name}=private\n`,
        /private/,
      ]),
      ['a device link', 'Visit\nhttps://auth.openai.com/codex/device\n', /codex.device/],
      ['an API key', 'Error: refused key sk-proj-abcdefgh12345678\n', /sk-proj/],
      ['a bearer token', 'sent Authorization: Bearer abcdefgh12345678\n', /abcdefgh/],
      ['a JWT', 'token eyJhbGciOiJIUzI1NiJ9.private\n', /eyJ/],
      ['the API key page', 'Paste or type your API key below.\nhunter2\n', /hunter2/],
    ]
    for (const [page, screen, secret] of pages) {
      const m = codexBootFailureMessage({ screen, ...state })
      assert.doesNotMatch(m, secret, page)
      assert.doesNotMatch(m, /last showed/, page)
      assert.match(m, /Its terminal showed sign-in text, which is not quoted here/, page)
      assert.match(m, /`codex login`/, page)
    }
  })

  test(`#505 an ordinary failure is still quoted: ${name}`, () => {
    for (const line of [
      'Error: not logged in. Run codex login.',
      'Error: your access token has expired',
      'Error: device code request failed with status 500',
      'Error: could not reach https://auth.openai.com/api/accounts',
      'OPENAI_API_KEY is not set',
      'Sign in with ChatGPT',
      'panicked at tui/src/ABCD-1234.rs:10',
      'config.toml: unknown variant gpt-5.6-sol',
    ]) {
      const m = codexBootFailureMessage({ screen: `${line}\n`, ...state })
      assert.ok(m.includes(`Its terminal last showed: ${JSON.stringify(line)}.`), m)
    }
  })
}
