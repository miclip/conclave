/**
 * `assumeCodexComposer` through the real `start()`, the Codex factory and a real relay, over a real
 * pty (#606).
 *
 * The clock is mocked, so the fifteen seconds are ticked and not slept. The pty is not: what the
 * child drew has arrived when it is in `output`, which is waited for on real turns of the loop.
 * One test at a time, because the clock is the whole process's.
 */
import { strict as assert } from 'node:assert'
import { chmodSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { mock } from 'node:test'

import { PtyProcess } from '../process/pty.ts'
import { containAdapterRunDirs, suiteTempDir } from '../testkit/tempDir.ts'
import { CODEX_AGENT } from '../registry/builtin.ts'
import { AgentRegistry } from '../registry/registry.ts'
import { Relay } from '../relay/relay.ts'
import { FakeRotationSession } from '../rotation/fakeSession.ts'
import { CodexPtyHookAdapter, type CodexAdapterOptions } from './codex.ts'

containAdapterRunDirs()
const DIR = suiteTempDir('orch-codex-boot-override')
const T = { timeout: 20_000 }
const LAST = 'the last row'
const draw = (rows: string[]) =>
  '\x1b[?2004h\x1b[?2026h\x1b[?25l\x1b[2J' + rows.map((r, i) => `\x1b[${i + 1};1H${r}`).join('') + '\x1b[?2026l'
const UNKNOWN = ['  A private notice', `  ${LAST}`]
const TRUST = ['  Do you trust the contents of this directory?', '› 1. Yes, continue', `  2. ${LAST}`, '  Press enter to continue']

let pty: PtyProcess
/** Counted, so a test waits on its own child and not the one before it. */
let spawned = 0
const spawn = PtyProcess.spawn
PtyProcess.spawn = async (opts) => {
  pty = await spawn.call(PtyProcess, opts)
  spawned++
  return pty
}

let made = 0
type Result = { session: CodexPtyHookAdapter } | { error: Error } | undefined

/** Everything a session says happened while it started. */
const noticesOf = (s: { startupNotices?: readonly string[] | undefined }) => s.startupNotices ?? []

/** Start on a child that draws `rows`, and give `body` the clock once they have arrived. */
async function booting(
  rows: string[],
  opts: Partial<CodexAdapterOptions>,
  body: (b: { result: () => Result; tick: (ms: number) => Promise<void>; input: () => boolean }) => Promise<void>,
  onInput = '',
  start: (command: string) => Promise<CodexPtyHookAdapter> = (command) =>
    CodexPtyHookAdapter.start({ cwd: DIR, role: 'implementer', command, ...opts }),
): Promise<void> {
  const file = join(DIR, `codex-${++made}`)
  writeFileSync(
    file,
    `#!/usr/bin/env node
const fs = require('node:fs')
process.stdin.setRawMode(true)
process.stdin.on('data', function (d) { fs.appendFileSync(__filename + '.input', d) })
process.stdout.write(${JSON.stringify(draw(rows))})
process.on('SIGUSR2', function () { ${onInput} })
setTimeout(function () {}, 15000)
`,
  )
  chmodSync(file, 0o755)
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() })
  const turns = async (n: number) => {
    for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r))
  }
  let result: Result
  try {
    const started = start(file).then(
      (session) => void (result = { session }),
      (error: Error) => void (result = { error }),
    )
    while (!result && !(spawned === made && pty.output.includes(LAST))) await turns(1)
    await turns(50)
    await body({
      result: () => result,
      tick: async (ms) => {
        mock.timers.tick(ms)
        await turns(50)
      },
      input: () => existsSync(`${file}.input`),
    })
    mock.timers.reset()
    await started
  } finally {
    mock.timers.reset()
    if (result && 'session' in result) await result.session.close('abandoned')
  }
}

/** A refusal tears the child down first, and that is a real exit to wait for. */
async function settled(result: () => Result): Promise<Result> {
  while (!result()) await new Promise((r) => setImmediate(r))
  return result()
}

const WARNS = /15 seconds and `--assume-codex-composer` was given.*2 rows of text/
const COMPOSER = [
  '\u2500'.repeat(120),
  '\u203a \x1b[2mAsk Codex to do anything\x1b[22m',
  '\u2500'.repeat(120),
  `  ? for shortcuts, ${LAST}\x1b[2;3H\x1b[?25h`,
]

test('#606 given, an unknown screen still for 15 s is accepted, with one notice', T, async () => {
  await booting(UNKNOWN, { assumeCodexComposer: true }, async ({ result, tick, input }) => {
    await tick(14_000)
    assert.equal(result(), undefined, 'not before')
    await tick(1_500)
    const r = await settled(result)
    assert.ok(r && 'session' in r, String(r && 'error' in r && r.error))
    assert.equal(r.session.isReady, true)
    assert.equal(input(), false, 'boot typed nothing')
    const notices = noticesOf(r.session)
    assert.equal(notices.length, 1)
    assert.match(notices[0]!, WARNS)
    assert.doesNotMatch(notices[0]!, /private notice|last row/)
  })
})

test('#606 given, a composer that is recognised is accepted at once, with no notice', T, async () => {
  await booting(COMPOSER, { assumeCodexComposer: true }, async ({ result, tick }) => {
    await tick(1_300)
    const r = await settled(result)
    assert.ok(r && 'session' in r, String(r && 'error' in r && r.error))
    assert.deepEqual(noticesOf(r.session), [])
  })
})

test('#606 not given, the same screen is refused then, and the message names the option', T, async () => {
  await booting(UNKNOWN, {}, async ({ result, tick }) => {
    await tick(14_000)
    assert.equal(result(), undefined, 'not before')
    await tick(1_500)
    const r = await settled(result)
    assert.ok(r && 'error' in r)
    assert.match(r.error.message, /start again with `--assume-codex-composer`/)
    assert.ok(r.error.message.includes(DIR))
    assert.doesNotMatch(r.error.message, /private notice|last row/)
  })
})

test('#606 given, a trust menu is still refused, without the clock moving', T, async () => {
  await booting(TRUST, { assumeCodexComposer: true }, async ({ result }) => {
    const r = await settled(result)
    assert.ok(r && 'error' in r)
    assert.match(r.error.message, /whether to trust this directory/)
    assert.match(r.error.message, /`--assume-codex-composer` cannot get past this/)
  })
})

test('#508 given, a child that dies on an unknown screen is reported dead and not assumed', T, async () => {
  await booting(
    UNKNOWN,
    { assumeCodexComposer: true },
    async ({ result, tick }) => {
      await tick(14_000)
      process.kill(pty.pid, 'SIGUSR2')
      while (pty.alive) await new Promise((r) => setImmediate(r))
      await tick(1_500)
      const r = await settled(result)
      assert.ok(r && 'error' in r)
      assert.match(r.error.message, /then exited \(exit code 7\)/)
    },
    'process.exit(7)',
  )
})

test('#606 the Codex seat of a real relay carries the option to the adapter, and its notice to the log', T, async () => {
  for (const [assume, accepted] of [[true, true], [undefined, false]] as const) {
    let relay: Relay | undefined
    const logged: string[] = []
    // The shipped definition, its own `create` included, pointed at the stand-in. Without its
    // preflight, which asks an installed codex about hook trust.
    const start = async (command: string) => {
      const registry = new AgentRegistry()
      const { preflight: _, ...codex } = CODEX_AGENT
      registry.register({ ...codex, launch: { ...codex.launch, command } })
      registry.register({
        ...codex,
        id: 'fake-lead',
        launch: { command: 'fake-lead', baseArgs: [] },
        create: async () => new FakeRotationSession('lead', 'fake-lead', ['DONE']),
      })
      relay = await Relay.start({
        registry,
        cwd: DIR,
        lead: { id: 'advisor', agent: 'fake-lead', role: 'advisor' },
        implementer: { id: 'implementer', agent: 'codex', role: 'implementer' },
        ...(assume ? { assumeCodexComposer: assume } : {}),
        onLog: (m) => logged.push(m.text),
      })
      return relay.participants.find((p) => p.id === 'implementer')!.session as CodexPtyHookAdapter
    }
    await booting(
      UNKNOWN,
      {},
      async ({ result, tick }) => {
        await tick(14_000)
        await tick(1_500)
        const r = await settled(result)
        assert.equal(r && 'session' in r, accepted, String(r && 'error' in r && r.error))
      },
      '',
      start,
    )
    const about = logged.filter((text) => text.includes('--assume-codex-composer'))
    assert.equal(about.length, accepted ? 1 : 0, logged.join('\n'))
    if (accepted) assert.match(about[0]!, /^implementer: codex's screen was not recognised/)
  }
})
