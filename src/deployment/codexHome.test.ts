/**
 * Codex's directory is `CODEX_HOME` when that is set, and `~/.codex` only otherwise (#602).
 *
 * Trust was read from and written to `~/.codex/config.toml` whatever `CODEX_HOME` said, and the
 * variable was stripped from every child. So conclave and its Codex AGREED, on a directory the
 * operator had not chosen, which is why nothing failed. Both halves are held here: fixing one alone
 * is worse than fixing neither, because then the two disagree.
 *
 * Isolation and the stand-in `codex` are described in `codexHome.fixture.ts`.
 */
import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { allowlistEnv, isParentAgentVar, sanitizedCopy } from '../process/childenv.ts'
import { tempDir } from '../testkit/tempDir.ts'
import {
  ACTIVE_CONFIG,
  CLI,
  FALLBACK_CONFIG,
  gitInit,
  HOOK_HASH,
  HOOK_KEY,
  scene,
  trustEntry,
} from './codexHome.fixture.ts'

test('#602 recorded trust is read from CODEX_HOME, not from ~/.codex', async (t) => {
  const s = scene(t)
  // Both files answer, and they disagree, so the result names the file that was read.
  writeFileSync(s.fallbackConfig, FALLBACK_CONFIG + trustEntry(s.project, 'untrusted'))
  writeFileSync(s.activeConfig, ACTIVE_CONFIG + trustEntry(s.project, 'trusted'))

  assert.equal(await s.run('m.recordedTrustLevel(p)', s.codexHome), 'trusted')
})

test('#602 a directory only ~/.codex trusts has no recorded trust under CODEX_HOME', async (t) => {
  // `~/.codex` is an alternative to CODEX_HOME and not a second place to look.
  const s = scene(t)
  writeFileSync(s.fallbackConfig, FALLBACK_CONFIG + trustEntry(s.project, 'trusted'))

  assert.equal(await s.run('m.recordedTrustLevel(p) ?? "none"', s.codexHome), 'none')
})

test('#602 seeding writes both trust decisions into the CODEX_HOME config', async (t) => {
  const s = scene(t)
  const result = await s.run('m.seedCodexTrust(p)', s.codexHome)

  const active = readFileSync(s.activeConfig, 'utf8')
  assert.ok(active.startsWith(ACTIVE_CONFIG.trimEnd()), 'what was already there is kept')
  assert.ok(active.includes(trustEntry(s.project, 'trusted')), `no directory trust in:\n${active}`)
  // The second decision exists only if the spawned Codex saw the first, so it also requires the
  // child to have been pointed at the same directory.
  assert.ok(
    active.includes(`[hooks.state."${HOOK_KEY}"]\ntrusted_hash = "${HOOK_HASH}"`),
    `no handler trust in:\n${active}`,
  )
  assert.equal(result.ready, true, 'and the Codex that was asked agrees')
})

test('#602 seeding under CODEX_HOME leaves the ~/.codex config byte for byte alone', async (t) => {
  const s = scene(t)
  await s.run('m.seedCodexTrust(p)', s.codexHome)
  assert.equal(readFileSync(s.fallbackConfig, 'utf8'), FALLBACK_CONFIG)
})

test('#602 a CODEX_HOME that exists without a config gets one', async (t) => {
  // Codex accepts such a directory, so it is a fresh install and not a reason to fall back.
  const s = scene(t)
  const empty = tempDir(t, 'codex-home-empty')
  await s.run('m.seedCodexTrust(p)', empty)

  const created = join(empty, 'config.toml')
  assert.ok(existsSync(created), 'no config was created where CODEX_HOME points')
  assert.ok(readFileSync(created, 'utf8').includes(trustEntry(s.project, 'trusted')))
})

for (const [name, value] of [['unset', undefined], ['empty', '']] as const) {
  test(`#602 with CODEX_HOME ${name}, trust is still written to and read from ~/.codex`, async (t) => {
    const s = scene(t)
    const result = await s.run('m.seedCodexTrust(p)', value)

    assert.equal(result.ready, true)
    assert.ok(readFileSync(s.fallbackConfig, 'utf8').includes(trustEntry(s.project, 'trusted')))
    assert.equal(await s.run('m.recordedTrustLevel(p)', value), 'trusted')
    assert.equal(readFileSync(s.activeConfig, 'utf8'), ACTIVE_CONFIG, 'nothing named this file')
  })
}

test('#602 the codex that reads hooks is started with the same HOME and CODEX_HOME', async (t) => {
  const s = scene(t)
  await s.run('m.readCodexHooks(p)', s.codexHome)
  assert.deepEqual(s.spawns(), [{ HOME: s.home, CODEX_HOME: s.codexHome, cwd: s.project }])
})

test('#602 both ways of building a child environment carry CODEX_HOME', () => {
  // The adapter and the trust TUI build theirs here too, so this covers the spawns that the
  // stand-in does not.
  const source = { CODEX_HOME: '/somewhere/codex', PATH: '/usr/bin' }
  assert.equal(sanitizedCopy(source)['CODEX_HOME'], '/somewhere/codex', 'sanitizedCopy')
  assert.equal(allowlistEnv(source)['CODEX_HOME'], '/somewhere/codex', 'allowlistEnv')
})

test('#602 letting CODEX_HOME through does not let the CODEX prefix through', () => {
  for (const name of ['CODEX', 'CODEX_THREAD_ID', 'CODEX_HOME_2', 'CODEX_HOM']) {
    assert.equal(isParentAgentVar(name), true, `${name} is still a parent-agent variable`)
    assert.equal(name in sanitizedCopy({ [name]: 'x' }), false, `${name} still does not reach a child`)
  }
})

test('#602 a trailing slash and a symlink both lead to the directory they name', async (t) => {
  const s = scene(t)
  const link = join(tempDir(t, 'codex-home-link'), 'link')
  symlinkSync(s.codexHome, link)
  // A `..` after a symlink is the case string normalisation gets wrong: the system goes up from
  // where the link POINTS, and `join` would go up from where it sits.
  const nested = join(s.codexHome, 'nested')
  mkdirSync(nested)
  const through = join(tempDir(t, 'codex-home-through'), 'into')
  symlinkSync(nested, through)

  writeFileSync(s.activeConfig, ACTIVE_CONFIG + trustEntry(s.project, 'trusted'))
  for (const value of [`${s.codexHome}/`, link, `${link}/`, `${through}/..`]) {
    assert.equal(await s.run('m.recordedTrustLevel(p)', value), 'trusted', `reading ${value}`)
  }
  await s.run('m.seedCodexTrust(p)', `${link}/`)
  assert.ok(readFileSync(s.activeConfig, 'utf8').includes(HOOK_HASH), 'written through the link')
  assert.ok(s.spawns().every((c) => c.CODEX_HOME === `${link}/`), 'an absolute value is passed as given')
  assert.equal(readFileSync(s.fallbackConfig, 'utf8'), FALLBACK_CONFIG)
})

for (const [what, problem, make] of [
  ['does not exist', /does not exist/, (_: string) => {}],
  ['is a file', /is not a directory/, (path: string) => writeFileSync(path, 'a file\n')],
] as const) {
  test(`#602 a CODEX_HOME that ${what} is refused by name, and nothing else is used`, async (t) => {
    const s = scene(t)
    const parent = tempDir(t, 'codex-home-refused')
    const named = join(parent, 'named')
    make(named)
    const before = readdirSync(parent)
    // Trusted in the fallback, so a reader that fell back would have something to report.
    const fallback = FALLBACK_CONFIG + trustEntry(s.project, 'trusted')
    writeFileSync(s.fallbackConfig, fallback)

    for (const call of [
      'm.recordedTrustLevel(p)',
      'm.seedCodexTrust(p)',
      'm.readCodexHooks(p)',
      'm.assertCodexHooksExecutable(p, m.CONCLAVE_HOOK_MATCH)',
    ]) {
      await assert.rejects(s.run(call, named), (e: Error) => {
        assert.match(e.message, /CODEX_HOME/, `${call} must name the variable`)
        assert.ok(e.message.includes(named), `${call} must name the path: ${e.message}`)
        assert.match(e.message, problem)
        return true
      }, call)
    }
    assert.deepEqual(readdirSync(parent), before, 'nothing was created')
    assert.equal(readFileSync(s.fallbackConfig, 'utf8'), fallback)
    assert.deepEqual(s.spawns(), [], 'a Codex that would only refuse was not started')
  })
}

test('#602 a run that seats Codex stops on a refused CODEX_HOME before answering any prompt', async (t) => {
  // Without this the trust step goes on to drive a TUI that exited at once, and the operator
  // waits out its timeouts to be told that the hooks are not trusted.
  const s = scene(t)
  const missing = join(tempDir(t, 'codex-home-run'), 'missing')
  const module = new URL('./ensureTrust.ts', import.meta.url).href
  const call = (agent: string) =>
    `(await import(${JSON.stringify(module)})).ensureCodexHooksTrusted({ projectRoot: p, agents: [${JSON.stringify(agent)}], say() {} })`
  await assert.rejects(s.run(call('codex'), missing), (e: Error) => {
    assert.match(e.message, /CODEX_HOME/)
    assert.ok(e.message.includes(missing))
    return true
  })
  assert.deepEqual(s.spawns(), [])
  assert.equal((await s.run(call('claude'), missing)).ready, true, 'a run without Codex is not stopped')
})

test('#602 what an operator is told names the config file really used', async (t) => {
  const s = scene(t)
  const untrusted =
    `m.diagnoseHookTrust({ cwd: p, errors: [], warnings: [], hooks: [{ eventName: 'stop', ` +
    `sourcePath: '/p/.codex/hooks.json', trustStatus: 'untrusted', executable: false }] }).messages.join(' ')`
  const active = await s.run(untrusted, s.codexHome)
  assert.ok(active.includes(s.activeConfig), active)
  assert.ok(!active.includes('~/.codex'), active)
  assert.match(await s.run(untrusted, undefined), /in ~\/\.codex\/config\.toml/, 'and is unchanged without it')
})

test('#602 `config install --trust` records, and says it recorded, in the CODEX_HOME config', async (t) => {
  const s = scene(t)
  gitInit(s.project)
  const args = [CLI, 'config', 'install', '--codex', '--trust']
  const ok = await s.node(args, s.codexHome)
  assert.equal(ok.code, 0, ok.stderr)
  assert.ok(ok.stdout.includes(`Recorded in ${s.activeConfig}:`), ok.stdout)
  assert.ok(readFileSync(s.activeConfig, 'utf8').includes(trustEntry(s.project, 'trusted')))

  const missing = join(s.codexHome, 'missing')
  const refused = await s.node(args, missing)
  assert.equal(refused.code, 1, refused.stdout)
  assert.match(refused.stderr, /CODEX_HOME/)
  assert.ok(refused.stderr.includes(missing), refused.stderr)
  assert.ok(!existsSync(missing))
  assert.equal(readFileSync(s.fallbackConfig, 'utf8'), FALLBACK_CONFIG)
})
