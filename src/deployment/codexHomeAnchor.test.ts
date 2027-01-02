/**
 * A relative CODEX_HOME means one directory for the whole run (#602).
 *
 * Codex resolves a relative value against its OWN working directory. Conclave starts children in
 * the repository root, in a worktree per seat, and wherever a nested conclave is started, so a
 * value passed on as typed names a different directory in each: a different login, config and trust
 * per seat. It is resolved once, where conclave was invoked, as a `codex` typed there would.
 */
import { strict as assert } from 'node:assert'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { allowlistEnv, sanitizedCopy } from '../process/childenv.ts'
import { tempDir } from '../testkit/tempDir.ts'
import { anchorCodexHome, codexHome } from './codexHome.ts'
import { ACTIVE_CONFIG, CLI, FALLBACK_CONFIG, gitInit, scene, trustEntry } from './codexHome.fixture.ts'

test('#602 anchoring changes a relative value and nothing else', (t) => {
  const anchored = (value: string, cwd: string) => {
    const env = { CODEX_HOME: value }
    anchorCodexHome(env, cwd)
    return env.CODEX_HOME
  }
  for (const value of ['/abs/cx', '/abs/cx/', '/abs/link/../cx', '']) {
    assert.equal(anchored(value, '/elsewhere'), value, `${JSON.stringify(value)} is not conclave's to rewrite`)
  }
  const unset = {}
  anchorCodexHome(unset, '/elsewhere')
  assert.deepEqual(unset, {})

  // Up from where the link points, as the system would go, and not from where the link sits.
  const dir = tempDir(t, 'codex-anchor')
  const target = tempDir(t, 'codex-anchor-target')
  mkdirSync(join(target, 'nested'))
  symlinkSync(join(target, 'nested'), join(dir, 'into'))
  assert.equal(codexHome({ CODEX_HOME: anchored('into/..', dir) }), target)
})

const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href)

test('#602 a relative CODEX_HOME is resolved where conclave was typed, not where Codex runs', async (t) => {
  // Typed in a subdirectory. The Codex it starts runs in the repository root, so the same string
  // names two directories, and both exist.
  const s = scene(t)
  gitInit(s.project)
  const typedIn = join(s.project, 'sub')
  const meant = join(typedIn, 'cx')
  const wrong = join(s.project, 'cx')
  for (const dir of [meant, wrong]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'config.toml'), ACTIVE_CONFIG)
  }

  const ended = await s.node([CLI, 'config', 'install', '--codex', '--trust'], 'cx', typedIn)
  assert.equal(ended.code, 0, ended.stderr)

  assert.ok(readFileSync(join(meant, 'config.toml'), 'utf8').includes(trustEntry(s.project, 'trusted')))
  assert.equal(readFileSync(join(wrong, 'config.toml'), 'utf8'), ACTIVE_CONFIG)
  assert.equal(readFileSync(s.fallbackConfig, 'utf8'), FALLBACK_CONFIG)
  const spawns = s.spawns()
  assert.ok(spawns.length > 0)
  for (const c of spawns) assert.deepEqual([c.cwd, c.CODEX_HOME], [s.project, meant])
})

test('#602 a caller that never went through the CLI still gives Codex the directory it uses itself', async (t) => {
  // The gated trust tests are such callers: they snapshot the config relative to the test runner and
  // start Codex in a temporary project. Passed on raw, the value named a second directory there.
  const s = scene(t)
  const caller = tempDir(t, 'codex-home-caller')
  const meant = join(caller, 'cx')
  const wrong = join(s.project, 'cx')
  for (const dir of [meant, wrong]) {
    mkdirSync(dir)
    writeFileSync(join(dir, 'config.toml'), ACTIVE_CONFIG)
  }

  const seeded = await s.run('m.seedCodexTrust(p)', 'cx', caller)
  assert.equal(seeded.ready, true, 'the Codex that was asked must have read the file that was written')
  assert.equal(await s.run('m.recordedTrustLevel(p)', 'cx', caller), 'trusted')
  const probes = s.spawns().length
  await s.run('m.trustCodexHooks(p, { timeoutMs: 100 })', 'cx', caller)

  const spawns = s.spawns()
  assert.ok(probes > 0 && spawns.length > probes, 'both the probe and the trust TUI must have started')
  for (const c of spawns) assert.deepEqual([c.cwd, c.CODEX_HOME], [s.project, meant])
  assert.equal(readFileSync(join(wrong, 'config.toml'), 'utf8'), ACTIVE_CONFIG)
  assert.equal(readFileSync(s.fallbackConfig, 'utf8'), FALLBACK_CONFIG)
})

test('#602 building a child environment anchors its copy, and leaves the source and absolute values alone', () => {
  const source = { CODEX_HOME: 'cx' }
  for (const build of [sanitizedCopy, allowlistEnv]) {
    assert.equal(build(source)['CODEX_HOME'], `${process.cwd()}/cx`, build.name)
    assert.equal(build({}, { extra: { CODEX_HOME: 'cx' } })['CODEX_HOME'], `${process.cwd()}/cx`, build.name)
    assert.equal(build({ CODEX_HOME: '/abs/link/../cx/' })['CODEX_HOME'], '/abs/link/../cx/', build.name)
    assert.equal('CODEX_HOME' in build({}), false, build.name)
  }
  assert.deepEqual(source, { CODEX_HOME: 'cx' })
})

test('#602 every seat, a check in a seat, and a conclave nested in one get the same absolute CODEX_HOME', async (t) => {
  const s = scene(t)
  const meant = join(s.project, 'cx')
  mkdirSync(meant)
  writeFileSync(join(meant, 'config.toml'), ACTIVE_CONFIG)
  gitInit(s.project)

  // The real `relay` command, with seats that only report how they were launched. The last one
  // stands in for a seat that runs a check and then a conclave of its own, and ends the run.
  const script = `
    import { spawnSync } from 'node:child_process'
    const { main } = await import(${url('../../bin/conclave.ts')})
    const { AgentRegistry } = await import(${url('../registry/registry.ts')})
    const { NO_DEADLINE_CLOCKS } = await import(${url('../registry/types.ts')})
    const { CODEX_CAPABILITIES } = await import(${url('../conformance/capabilities.ts')})
    const { FakeRotationSession } = await import(${url('../rotation/fakeSession.ts')})
    const { sanitizedCopy } = await import(${url('../process/childenv.ts')})
    const { runInGroup } = await import(${url('../process/groupRunner.ts')})
    const seats = []
    const registry = new AgentRegistry()
    for (const id of ['lead', 'alpha', 'beta']) registry.register({
      id, displayName: id, capabilities: { ...CODEX_CAPABILITIES, agent: id },
      deadlines: NO_DEADLINE_CLOCKS, launch: { command: process.execPath, baseArgs: [] },
      async create(_resolved, ctx) {
        const env = sanitizedCopy(process.env)
        seats.push({ id, cwd: ctx.cwd, CODEX_HOME: env.CODEX_HOME })
        if (id !== 'beta') return new FakeRotationSession(id + '-1', id, [])
        const check = runInGroup({ command: 'pwd -P; printenv CODEX_HOME', cwd: ctx.cwd, timeoutMs: 20000, maxBuffer: 10000 })
        const nested = spawnSync(process.execPath, [${JSON.stringify(CLI)}, 'config', 'install', '--codex', '--trust'],
          { cwd: ctx.cwd, env, encoding: 'utf8' })
        process.stdout.write('\\nREPORT ' + JSON.stringify({ seats, check, nested: nested.status, err: nested.stderr }) + '\\n')
        process.exit(0)
      },
    })
    await main(['relay', 'a goal', '--advisor', 'lead', '--implementers', 'alpha, beta'], { registry })
  `
  const ended = await s.node(['--input-type=module', '-e', script], './cx')
  const line = ended.stdout.split('\n').find((l) => l.startsWith('REPORT '))
  assert.ok(line, `the run never reached its last seat:\n${ended.stdout}\n${ended.stderr}`)
  const report = JSON.parse(line.slice('REPORT '.length))

  const cwds = new Set(report.seats.map((x: { cwd: string }) => x.cwd))
  assert.equal(cwds.size, 3, 'the seats must be in different directories, or this asserts nothing')
  // Read back through the filesystem's own idea of the path: `./cx` may keep its dot.
  const named = report.seats.map((x: { CODEX_HOME?: string }) => x.CODEX_HOME)
  assert.equal(new Set(named).size, 1, `seats disagree: ${named.join(', ')}`)
  assert.equal(join(String(named[0])), meant)

  assert.ok(JSON.stringify(report.check).includes(String(named[0])), 'the check has it too')
  assert.equal(report.nested, 0, report.err)
  const spawns = s.spawns()
  assert.ok(spawns.length > 0, 'the nested conclave must have started a Codex')
  for (const c of spawns) assert.equal(c.CODEX_HOME, named[0], 'and it was not resolved again')
  assert.match(readFileSync(join(meant, 'config.toml'), 'utf8'), /trust_level = "trusted"/)
  assert.equal(readFileSync(s.fallbackConfig, 'utf8'), FALLBACK_CONFIG)
})
