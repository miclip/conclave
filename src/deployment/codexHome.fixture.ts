/**
 * Two competing Codex directories, and a stand-in `codex` that says which one it was given (#602).
 *
 * ISOLATION is the point of the shape. The code under test runs in a child process whose
 * environment is constructed here and holds nothing of the operator's, so no failure can reach the
 * real config. `HOME` and `CODEX_HOME` are always DIFFERENT directories: with one inside the other,
 * or equal, every assertion built on this passes against the bug.
 *
 * The stand-in resolves its directory as codex-cli 0.180.0 was measured to. It is not evidence
 * about Codex itself; `codexHomeClaims.test.ts` is where the installed one is asked.
 */
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'

import { tempDir } from '../testkit/tempDir.ts'

export const CLI = join(import.meta.dirname, '..', '..', 'bin', 'conclave.ts')

const TRUST_MODULE = new URL('./codexHookTrust.ts', import.meta.url).href

export const HOOK_KEY = 'stand-in:session_start:0:0'
export const HOOK_HASH = 'sha256:stand-in'

/** Distinctive, so a rewrite that kept the meaning and lost the bytes would still show. */
export const FALLBACK_CONFIG = '# the fallback config, not the one in use\nmodel = "fallback"\n'
export const ACTIVE_CONFIG = '# the config CODEX_HOME names\nmodel = "active"\n'

/** Answers like an app-server whose trust lives in the directory ITS OWN environment names. */
const STAND_IN = `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync } = require('node:fs')
const { join } = require('node:path')
const home = process.env.CODEX_HOME || join(process.env.HOME, '.codex')
const config = join(home, 'config.toml')
appendFileSync(join(__dirname, 'spawns.ndjson'), JSON.stringify({
  HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME, cwd: process.cwd(),
}) + '\\n')
// Started as the TUI, it has no prompts to show, and leaves as a fully trusted project's would.
if (process.argv[2] !== 'app-server') process.exit(0)
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  let result = {}
  if (method === 'hooks/list') {
    const cwd = params.cwds[0]
    const text = existsSync(config) ? readFileSync(config, 'utf8') : ''
    const directory = text.includes('[projects."' + cwd + '"]\\ntrust_level = "trusted"')
    const handler = text.includes('[hooks.state."${HOOK_KEY}"]\\ntrusted_hash = "${HOOK_HASH}"')
    result = { data: [{ cwd, errors: [], warnings: [], hooks: !directory ? [] : [{
      key: '${HOOK_KEY}', currentHash: '${HOOK_HASH}', eventName: 'sessionStart',
      handlerType: 'command', source: 'project', command: 'conclave hook codex',
      enabled: true, trustStatus: handler ? 'trusted' : 'untrusted',
    }] }] }
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
})
`

export interface Ended {
  code: number
  stdout: string
  stderr: string
}

export interface Scene {
  home: string
  codexHome: string
  project: string
  fallbackConfig: string
  activeConfig: string
  /** Evaluate an expression over the trust module, as `m`, with `p` the project. */
  run: (expression: string, codexHome: string | undefined, cwd?: string) => Promise<any>
  /** What each stand-in `codex` was started with. */
  spawns: () => { HOME?: string; CODEX_HOME?: string; cwd: string }[]
  /** Run node with these arguments in `cwd`, reporting the ending rather than throwing on it. */
  node: (args: string[], codexHome: string | undefined, cwd?: string) => Promise<Ended>
}

export function scene(t: TestContext): Scene {
  const home = tempDir(t, 'codex-home-fallback')
  const codexHome = tempDir(t, 'codex-home-active')
  const project = tempDir(t, 'codex-home-project')
  const bin = tempDir(t, 'codex-home-bin')
  const fallbackConfig = join(home, '.codex', 'config.toml')
  const activeConfig = join(codexHome, 'config.toml')
  mkdirSync(join(home, '.codex'))
  writeFileSync(fallbackConfig, FALLBACK_CONFIG)
  writeFileSync(activeConfig, ACTIVE_CONFIG)
  // `.js`-less and CommonJS: the temp directory has no package.json to say otherwise.
  writeFileSync(join(bin, 'codex'), STAND_IN, { mode: 0o755 })

  const node: Scene['node'] = (args, value, cwd = project) =>
    new Promise((resolve) => {
      // Constructed, never spread from `process.env`: this is the isolation.
      const env = {
        HOME: home,
        USERPROFILE: home,
        PATH: `${bin}:/usr/bin:/bin`,
        ...(value === undefined ? {} : { CODEX_HOME: value }),
      }
      execFile(process.execPath, args, { cwd, timeout: 30_000, env }, (err, stdout, stderr) =>
        resolve({ code: err === null ? 0 : typeof err.code === 'number' ? err.code : 1, stdout, stderr }),
      )
    })

  return {
    home,
    codexHome,
    project,
    fallbackConfig,
    activeConfig,
    node,
    async run(expression, value, cwd) {
      const script =
        `const m = await import(${JSON.stringify(TRUST_MODULE)});` +
        `const p = ${JSON.stringify(project)};` +
        `const r = await (${expression});` +
        `process.stdout.write(JSON.stringify({ r }))`
      const { code, stdout, stderr } = await node(['--input-type=module', '-e', script], value, cwd)
      if (code !== 0) throw new Error(stderr)
      return JSON.parse(stdout).r
    },
    spawns() {
      const log = join(bin, 'spawns.ndjson')
      if (!existsSync(log)) return []
      return readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    },
  }
}

export const trustEntry = (project: string, level: string): string =>
  `\n[projects."${project}"]\ntrust_level = "${level}"\n`

/** Make `dir` a repository with one commit, which is what a run and its seat worktrees need. */
export function gitInit(dir: string): void {
  writeFileSync(join(dir, '.gitignore'), '.conclave/\n.codex/\n.claude/\n')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
  git('init', '-q')
  git('add', '.')
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init')
}
