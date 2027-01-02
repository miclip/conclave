/**
 * What `codexHome.ts` says Codex does with CODEX_HOME, asked of the installed Codex (#602).
 *
 * A comment about another program goes stale without failing. `codex app-server` names the directory
 * it settled on in its `initialize` reply, so the two can be compared directly. No login, no model
 * tokens, and both directories are temporary: the environment below holds nothing else of the
 * operator's but PATH.
 */
import { strict as assert } from 'node:assert'
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { tempDir } from '../testkit/tempDir.ts'
import { codexHome, codexHomeProblem } from './codexHome.ts'

const installed = spawnSync('codex', ['--version'], { timeout: 30_000 }).status === 0

/** The directory Codex reports, or what it said on the way out. Resolves once the child is gone. */
function ask(env: Record<string, string>, cwd: string): Promise<{ home?: string; refusal: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('codex', ['app-server'], { cwd, env, timeout: 30_000 })
    let out = ''
    let refusal = ''
    let home: string | undefined
    child.on('error', reject)
    child.stdin.on('error', () => {}) // a Codex that refused has closed it already
    child.stderr.on('data', (d) => (refusal += d))
    child.stdout.on('data', (d) => {
      out += d
      const line = out.split('\n').find((l) => l.includes('"codexHome"') && l.endsWith('}'))
      if (line === undefined || home !== undefined) return
      home = JSON.parse(line).result.codexHome
      child.kill('SIGTERM')
    })
    child.on('close', () => resolve({ ...(home === undefined ? {} : { home }), refusal }))
    const params = { clientInfo: { name: 'conclave', version: '0', title: 'Conclave' } }
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params }) + '\n')
  })
}

test('#602 the installed Codex resolves CODEX_HOME as codexHome() does', { skip: installed ? false : 'codex is not installed' }, async (t) => {
  const home = tempDir(t, 'codex-claims-home')
  const dir = tempDir(t, 'codex-claims-dir')
  mkdirSync(join(home, '.codex'))
  for (const name of ['plain', 'slash', 'target', 'relative']) mkdirSync(join(dir, name))
  symlinkSync('target', join(dir, 'link'))
  writeFileSync(join(dir, 'file'), '')
  // `into/..` is the parent of where the link points, not the directory the link sits in.
  const elsewhere = tempDir(t, 'codex-claims-elsewhere')
  mkdirSync(join(elsewhere, 'nested'))
  symlinkSync(join(elsewhere, 'nested'), join(dir, 'into'))
  const before = readdirSync(dir)
  const base = { PATH: process.env['PATH'] ?? '', HOME: home }

  await Promise.all([
    ...[join(dir, 'plain'), `${join(dir, 'slash')}/`, join(dir, 'link'), `${join(dir, 'into')}/..`].map(async (value) => {
      const said = await ask({ ...base, CODEX_HOME: value }, dir)
      assert.equal(said.home, codexHome({ CODEX_HOME: value }), `${value}: ${said.refusal}`)
    }),
    // Relative to where Codex RUNS, which is the whole reason conclave anchors it first.
    ask({ ...base, CODEX_HOME: 'relative' }, dir).then((said) =>
      assert.equal(said.home, join(dir, 'relative'), said.refusal),
    ),
    // `codexHome` asks the OS for the home directory, so the fallback is compared by its shape.
    ask(base, dir).then((said) => assert.equal(said.home, join(realpathSync(home), '.codex'), said.refusal)),
    ask({ ...base, CODEX_HOME: '' }, dir).then((said) =>
      assert.equal(said.home, join(realpathSync(home), '.codex'), said.refusal),
    ),
    ...['missing', 'file'].map(async (name) => {
      const value = join(dir, name)
      const said = await ask({ ...base, CODEX_HOME: value }, dir)
      assert.equal(said.home, undefined, `Codex now accepts a CODEX_HOME that is ${name}`)
      assert.ok(said.refusal.includes(value), said.refusal)
      assert.ok(codexHomeProblem({ CODEX_HOME: value })?.includes(value))
    }),
  ])
  assert.deepEqual(readdirSync(dir), before, 'Codex created nothing in place of a missing directory')
})
