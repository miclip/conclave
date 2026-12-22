/**
 * The Claude boot failure on a child that reported SessionStart and then died, through a real
 * `start()` (#508).
 *
 * `claudeBootFailure.test.ts` pins the message function. This pins that `#boot` looks at the
 * child after its waits and hands the message what the pty observed -- the exit status and the
 * buffer -- rather than returning a session with no process behind it, which is what it did.
 *
 * The child is the shared stand-in from `fakeCli.ts`: it posts a real `SessionStart` and
 * advertises bracketed paste, so it satisfies every latch the adapter has, and is then told to
 * print a line and exit.
 */
import { strict as assert } from 'node:assert'
import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { ClaudePtyHookAdapter } from './claude.ts'
import { FAKE_CLI } from './fakeCli.ts'
import { containAdapterRunDirs, suiteTempDir } from '../testkit/tempDir.ts'

containAdapterRunDirs()
const DIR = suiteTempDir('orch-claude-boot-failure')

const COMMAND = join(DIR, 'ready-then-exits')
writeFileSync(COMMAND, FAKE_CLI)
chmodSync(COMMAND, 0o755)

test('#508 start(): a child that reports SessionStart, prints an error and exits is rejected, not handed back', { timeout: 30_000 }, async () => {
  process.env['ORCH_FAKE_DIE_AFTER_READY'] = '7'
  process.env['ORCH_FAKE_DIE_SAYING'] = 'API Error: OAuth token has expired'
  try {
    const failure = await ClaudePtyHookAdapter.start({
      cwd: DIR,
      role: 'implementer',
      command: COMMAND,
      readyTimeoutMs: 10_000,
    }).then(
      async (s) => {
        await s.close('abandoned')
        return undefined
      },
      (e: unknown) => e,
    )
    assert.ok(failure instanceof Error, 'start() resolved on a child that had already exited')
    assert.equal(
      failure.message,
      'claude reported SessionStart and then exited (exit code 7) before boot finished, so the ' +
        'session is not usable. The hook registration worked -- SessionStart arrived -- so this is ' +
        'the CLI ending on its own after starting, not a registration problem or a slow seat: ' +
        `raising --ready-timeout will not help. Run \`claude\` in ${DIR} by hand to see why it ` +
        'exits. Its terminal last showed: "API Error: OAuth token has expired".',
    )
  } finally {
    delete process.env['ORCH_FAKE_DIE_AFTER_READY']
    delete process.env['ORCH_FAKE_DIE_SAYING']
  }
})
