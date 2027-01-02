/**
 * The Codex boot failure, through a real `start()` (#505).
 *
 * `codexBootFailure.test.ts` pins the message function. This pins that `#boot` hands it what the
 * pty actually observed -- liveness, the exit status and the buffer -- by driving the adapter at
 * three executable stand-ins, one per branch, and asserting each message in full.
 *
 * The stand-ins never draw a TUI marker, so none negotiates an interactive terminal. The one
 * that exits waits briefly before exiting so its line reaches the pty before the exit does;
 * what is under test is the diagnosis, not how node-pty orders a write against a hangup.
 */
import { strict as assert } from 'node:assert'
import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { CodexPtyHookAdapter } from './codex.ts'
import { FAKE_CLI } from './fakeCli.ts'
import { containAdapterRunDirs, suiteTempDir } from '../testkit/tempDir.ts'

containAdapterRunDirs()
const DIR = suiteTempDir('orch-codex-boot-failure')
const READY_MS = 2_500

function standIn(name: string, body: string): string {
  const file = join(DIR, name)
  writeFileSync(file, `#!/usr/bin/env node\n${body}\n`)
  chmodSync(file, 0o755)
  return file
}

async function bootFailure(command: string): Promise<string> {
  const failure = await CodexPtyHookAdapter.start({
    cwd: DIR,
    role: 'implementer',
    command,
    readyTimeoutMs: READY_MS,
  }).then(
    async (s) => {
      await s.close('abandoned')
      return undefined
    },
    (e: unknown) => e,
  )
  assert.ok(failure instanceof Error, `start() resolved for ${command}; the stand-in was never meant to become ready`)
  return failure.message
}

const DIAGNOSE =
  'Run `codex doctor` to check the installation, config, auth and runtime, and ' +
  '`codex login status` to check its credentials.'
const SLOW = 'Raise the window with --ready-timeout SECONDS if the seat is merely slow.'

test('#505 start(): a child that prints a credential error and exits 1 is reported dead, with its code and tail', { timeout: 30_000 }, async () => {
  const command = standIn(
    'exits-1',
    `process.stdout.write('\\u001b[31mError: not logged in.\\u001b[0m Run codex login.\\r\\n')
setTimeout(() => process.exit(1), 300)`,
  )
  const m = await bootFailure(command)
  assert.equal(
    m,
    'codex exited (exit code 1) before negotiating an interactive terminal, so the seat never ' +
      'became ready. This is a launch failure, not a slow seat: raising --ready-timeout will not help. ' +
      `${DIAGNOSE} Its terminal last showed: "Error: not logged in. Run codex login.".`,
  )
})

test('#505 start(): a child killed by a signal is reported by the signal, not by an exit code of 0', { timeout: 30_000 }, async () => {
  // The reachability proof for the signal branch, and the reason it does not print a code.
  // node-pty reports a signalled child as `{ exitCode: 0, signal: N }` -- the 0 is filler, and a
  // unit case pairing a NONZERO code with a signal pins a state no child can be in.
  const command = standIn(
    'self-sigterm',
    `process.stdout.write('starting up\\r\\n')
setTimeout(() => process.kill(process.pid, 'SIGTERM'), 300)`,
  )
  const m = await bootFailure(command)
  assert.equal(
    m,
    'codex exited (killed by signal 15) before negotiating an interactive terminal, so the seat never ' +
      'became ready. This is a launch failure, not a slow seat: raising --ready-timeout will not help. ' +
      `${DIAGNOSE} Its terminal last showed: "starting up".`,
  )
})

test('#505 start(): a child that stays alive showing text is reported alive, with what it shows', { timeout: 30_000 }, async () => {
  const command = standIn(
    'alive-text',
    `process.stdout.write('Welcome to Codex\\r\\n\\u001b[1mSign in with ChatGPT\\u001b[0m\\r\\nPress Enter to continue\\r\\n')
setInterval(function () {}, 1 << 30)`,
  )
  const m = await bootFailure(command)
  assert.equal(
    m,
    'codex started and stayed alive but never negotiated an interactive terminal: it is up and showing ' +
      'something other than its composer, and what it shows is the diagnosis. Its terminal last showed: ' +
      `"Welcome to Codex" / "Sign in with ChatGPT" / "Press Enter to continue". ${DIAGNOSE} ${SLOW}`,
  )
})

test('#505 start(): a child that stays alive and silent is reported as producing no output', { timeout: 30_000 }, async () => {
  const command = standIn('alive-silent', 'setInterval(function () {}, 1 << 30)')
  const m = await bootFailure(command)
  assert.equal(
    m,
    'codex started and stayed alive but never negotiated an interactive terminal. Its terminal showed ' +
      `nothing at all, which is itself the symptom: the CLI produced no output. ${DIAGNOSE} ${SLOW}`,
  )
})

test('#508 start(): a child that negotiates, prints an error and exits is rejected, not handed back', { timeout: 30_000 }, async () => {
  // The shared stand-in, which becomes ready by construction -- it advertises bracketed paste,
  // the decisive marker -- told to print a line and exit 3 once it has. Before #508 this
  // `start()` RESOLVED, with a session that had no process behind it.
  const command = join(DIR, 'ready-then-exits')
  writeFileSync(command, FAKE_CLI)
  chmodSync(command, 0o755)
  process.env['ORCH_FAKE_DIE_AFTER_READY'] = '3'
  process.env['ORCH_FAKE_DIE_SAYING'] = 'Error: your access token has expired'
  try {
    const m = await bootFailure(command)
    assert.equal(
      m,
      'codex negotiated an interactive terminal and then exited (exit code 3) before boot finished, ' +
        'so the seat is not usable. It did reach readiness, so this is the CLI ending on its own, ' +
        'not a launch failure or a slow seat: raising --ready-timeout will not help. ' +
        `${DIAGNOSE} Its terminal last showed: "Error: your access token has expired".`,
    )
  } finally {
    delete process.env['ORCH_FAKE_DIE_AFTER_READY']
    delete process.env['ORCH_FAKE_DIE_SAYING']
  }
})

test('#606 start(): a sign-in page is not quoted, whether its child is alive or has exited', { timeout: 30_000 }, async () => {
  const page = `process.stdout.write('  2. Enter this one-time code\\r\\n     ABCD-12345\\r\\n')\n`
  const [alive, dead] = await Promise.all([
    bootFailure(standIn('sign-in-alive', `${page}setInterval(function () {}, 1 << 30)`)),
    bootFailure(standIn('sign-in-dead', `${page}setTimeout(() => process.exit(1), 300)`)),
  ])
  assert.match(alive, /stayed alive but never negotiated/)
  assert.match(dead, /^codex exited \(exit code 1\)/)
  for (const m of [alive, dead]) {
    assert.doesNotMatch(m, /ABCD/)
    assert.match(m, /sign-in text, which is not quoted here/)
  }
})
