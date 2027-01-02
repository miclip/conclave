/**
 * Four separate directories, and a stand-in `claude` that records how it was started (#617).
 *
 * ISOLATION is the point of the shape. The code under test runs in a child process whose environment
 * is constructed here and holds nothing of the operator's, so no failure can reach the real
 * `~/.claude`. `HOME`, the chosen directory, the directory conclave is invoked from and the seat's
 * directory are always DIFFERENT, so a value resolved against the wrong one is seen.
 *
 * The stand-in is not evidence about Claude. What Claude does was measured on 2.1.358 and is
 * recorded in `docs/design/claude-config-dir.md`.
 */
import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { TestContext } from 'node:test'

import { FAKE_CLI } from '../adapters/fakeCli.ts'
import { tempDir } from '../testkit/tempDir.ts'

export const CLI = join(import.meta.dirname, '..', '..', 'bin', 'conclave.ts')
const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)

/** In every settings file here beside the variable. No message may repeat it. */
export const PRIVATE = 'not-for-printing-617'

/** A transcript holding one finished turn, so what the seat reads can be told from what it was told. */
export const transcript = (answer: string): string =>
  [
    { type: 'user', uuid: 'u1', promptId: 'p1', timestamp: '2027-01-01T00:00:00.000Z', message: { role: 'user', content: 'asked' } },
    {
      type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2027-01-01T00:00:01.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: answer }], stop_reason: 'end_turn' },
    },
  ].map((r) => JSON.stringify(r) + '\n').join('')

export interface Started {
  /** What `start` threw, or undefined when the seat started. */
  error?: string
  notices: string[]
  answers: (string | null)[]
  /** The stand-in's own view: its directory and every CLAUDE* name it was given. Absent if never launched. */
  child?: { cwd: string; env: Record<string, string> }
}

export interface Ended {
  code: number
  out: string
}

export interface Scene {
  home: string
  chosen: string
  invokedFrom: string
  seat: string
  defaultDir: string
  /** Write a user settings file in `dir` whose `env` names `value`, and return its path. */
  settings: (dir: string, value: unknown) => string
  node: (args: string[], configDir: string | undefined, extra?: Record<string, string>) => Promise<Ended>
  start: (
    configDir: string | undefined,
    opts?: { args?: string[]; transcriptPath?: string; silent?: boolean; extra?: Record<string, string>; changeTo?: string },
  ) => Promise<Started>
}

/** Every file under `dir` with its bytes, for saying that nothing there changed. */
export function bytes(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort()) {
    out[name] = statSync(join(dir, name)).isDirectory() ? '(dir)' : readFileSync(join(dir, name), 'utf8')
  }
  return out
}

export function scene(t: TestContext): Scene {
  const home = tempDir(t, 'claude-dir-home')
  const chosen = tempDir(t, 'claude-dir-chosen')
  const invokedFrom = tempDir(t, 'claude-dir-invoked')
  const seat = tempDir(t, 'claude-dir-seat')
  const bin = tempDir(t, 'claude-dir-bin')
  const tmp = tempDir(t, 'claude-dir-tmp')
  const defaultDir = join(home, '.claude')
  mkdirSync(defaultDir)
  writeFileSync(join(defaultDir, 'canary'), 'default\n')
  writeFileSync(join(chosen, 'canary'), 'chosen\n')

  const record = join(bin, 'started')
  const fake = join(bin, 'fake')
  const note = `{ pwd -P; env | grep '^CLAUDE'; } > '${record}'`
  writeFileSync(fake, FAKE_CLI)
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\n${note}\nexec '${fake}' "$@"\n`)
  // Never reports SessionStart, so boot ends in its diagnosis however fast the machine is.
  writeFileSync(join(bin, 'silent'), `#!/bin/sh\n${note}\nexec sleep 600\n`)
  for (const name of ['fake', 'claude', 'silent']) chmodSync(join(bin, name), 0o755)
  writeFileSync(join(bin, 'empty.jsonl'), '')

  const node: Scene['node'] = (args, value, extra = {}) =>
    new Promise((resolve) => {
      // Constructed, never spread from `process.env`: this is the isolation.
      const env = {
        HOME: home,
        USERPROFILE: home,
        TMPDIR: tmp,
        PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
        ...(value === undefined ? {} : { CLAUDE_CONFIG_DIR: value }),
        ...extra,
      }
      execFile(process.execPath, args, { cwd: invokedFrom, timeout: 60_000, env }, (err, stdout, stderr) =>
        resolve({ code: err === null ? 0 : typeof err.code === 'number' ? err.code : 1, out: stdout + stderr }),
      )
    })

  return {
    home, chosen, invokedFrom, seat, defaultDir, node,
    settings(dir, value) {
      const path = join(dir, 'settings.json')
      writeFileSync(path, JSON.stringify({ env: { CLAUDE_CONFIG_DIR: value, OTHER: PRIVATE }, model: PRIVATE }))
      return path
    },
    async start(value, opts = {}) {
      const script = `
        const { ClaudePtyHookAdapter } = await import(${url('../adapters/claude.ts')})
        const r = { notices: [], answers: [] }
        try {
          const starting = ClaudePtyHookAdapter.start({
            cwd: ${JSON.stringify(seat)}, role: 'implementer', args: ${JSON.stringify(opts.args ?? [])},
            command: ${JSON.stringify(join(bin, opts.silent ? 'silent' : 'claude'))},
            readyTimeoutMs: ${opts.silent ? 1_000 : 30_000},
          })
          // Runs while the adapter is at its first await, so after the check and before the launch.
          ${opts.changeTo === undefined ? '' : `process.env.CLAUDE_CONFIG_DIR = ${JSON.stringify(opts.changeTo)}`}
          const s = await starting
          r.notices = [...s.startupNotices]
          r.answers = (await s.snapshot()).turns.map((t) => t.assistantText ?? null)
          await s.close('abandoned')
        } catch (e) { r.error = e.message }
        process.stdout.write('\\nREPORT ' + JSON.stringify(r) + '\\n', () => process.exit(0))
      `
      const ended = await node(['--input-type=module', '-e', script], value, {
        ORCH_FAKE_TRANSCRIPT: opts.transcriptPath ?? join(bin, 'empty.jsonl'),
        ...opts.extra,
      })
      const line = ended.out.split('\n').find((l) => l.startsWith('REPORT '))
      if (line === undefined) throw new Error(`the seat was never tried:\n${ended.out}`)
      const report = JSON.parse(line.slice('REPORT '.length)) as Started
      if (!existsSync(record)) return report
      const [cwd, ...rest] = readFileSync(record, 'utf8').trimEnd().split('\n')
      const env = Object.fromEntries(rest.map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
      return { ...report, child: { cwd: cwd!, env } }
    },
  }
}
