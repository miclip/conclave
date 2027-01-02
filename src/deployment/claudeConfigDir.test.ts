/**
 * Claude's directory is `CLAUDE_CONFIG_DIR` when that is set, and `~/.claude` only otherwise (#617).
 *
 * The variable was stripped from every child and ignored by `skill install`, so someone who set it
 * got seats on `~/.claude`. What Claude does with each value was measured first, and these hold
 * conclave to it: `docs/design/claude-config-dir.md`.
 *
 * Isolation and the stand-in `claude` are described in `claudeConfigDir.fixture.ts`.
 */
import { strict as assert } from 'node:assert'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { allowlistEnv, isParentAgentVar, sanitizedCopy } from '../process/childenv.ts'
import { anchorClaudeConfigDir, claudeDirs } from './claudeConfigDir.ts'
import { bytes, CLI, PRIVATE, scene, type Scene, type Started } from './claudeConfigDir.fixture.ts'

const SKILL = readFileSync(join(import.meta.dirname, '..', '..', '.claude', 'skills', 'conclave', 'SKILL.md'), 'utf8')
const skillIn = (dir: string) => join(dir, 'skills', 'conclave', 'SKILL.md')

const assertStarted = (r: Started) => assert.equal(r.error, undefined, 'the seat must start')

// --- what a child receives ---------------------------------------------------------------------

test('#617 both ways of building a child environment carry CLAUDE_CONFIG_DIR', () => {
  const source = { CLAUDE_CONFIG_DIR: '/somewhere/claude', PATH: '/usr/bin' }
  assert.equal(sanitizedCopy(source)['CLAUDE_CONFIG_DIR'], '/somewhere/claude', 'sanitizedCopy')
  assert.equal(allowlistEnv(source)['CLAUDE_CONFIG_DIR'], '/somewhere/claude', 'allowlistEnv')
})

test('#617 letting CLAUDE_CONFIG_DIR through does not let the CLAUDE prefix through', () => {
  for (const name of ['CLAUDE', 'CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CONFIG_DIR_2', 'CLAUDE_CONFIG_DI']) {
    assert.equal(isParentAgentVar(name), true, `${name} is still a parent-agent variable`)
    assert.equal(name in sanitizedCopy({ [name]: 'x' }), false, `${name} still does not reach a child`)
  }
})

test('#617 a seat started from inside a Claude session gets the directory and none of the markers', async (t) => {
  const s = scene(t)
  const r = await s.start(s.chosen, { extra: { CLAUDECODE: '1', CLAUDE_CODE_CHILD_SESSION: '1' } })
  assertStarted(r)
  assert.deepEqual(r.child, { cwd: s.seat, env: { CLAUDE_CONFIG_DIR: s.chosen } })
})

test('#617 a relative value means the directory conclave was invoked from, not the seat\'s', async (t) => {
  const s = scene(t)
  for (const dir of [s.invokedFrom, s.seat]) mkdirSync(join(dir, 'cc'))
  const r = await s.start('cc')
  assertStarted(r)
  assert.deepEqual(r.child, { cwd: s.seat, env: { CLAUDE_CONFIG_DIR: join(s.invokedFrom, 'cc') } })
  assert.deepEqual(bytes(join(s.seat, 'cc')), {})
})

test('#617 building a child environment anchors its copy, and leaves the source and absolute values alone', () => {
  const source = { CLAUDE_CONFIG_DIR: 'cc' }
  for (const build of [sanitizedCopy, allowlistEnv]) {
    assert.equal(build(source)['CLAUDE_CONFIG_DIR'], `${process.cwd()}/cc`, build.name)
    assert.equal(build({}, { extra: { CLAUDE_CONFIG_DIR: 'cc' } })['CLAUDE_CONFIG_DIR'], `${process.cwd()}/cc`, build.name)
    assert.equal(build({ CLAUDE_CONFIG_DIR: '/abs/link/../cc/' })['CLAUDE_CONFIG_DIR'], '/abs/link/../cc/', build.name)
    assert.equal(build({ CLAUDE_CONFIG_DIR: '' })['CLAUDE_CONFIG_DIR'], '', `${build.name}: empty is as good as unset`)
  }
  assert.deepEqual(source, { CLAUDE_CONFIG_DIR: 'cc' })
})

test('#617 main resolves a relative value once, before any seat or check can run elsewhere', async (t) => {
  const s = scene(t)
  // The command prints where it would install, from the environment `main` prepared.
  const ended = await s.node([CLI, 'skill'], './cc')
  assert.equal(ended.code, 0, ended.out)
  assert.ok(ended.out.includes(join(s.invokedFrom, 'cc', 'skills', 'conclave')), ended.out)

  const script = `
    const { main } = await import(${JSON.stringify(new URL('../../bin/conclave.ts', import.meta.url).href)})
    await main(['skill'])
    process.chdir(${JSON.stringify(s.seat)})
    process.stdout.write('\\nLEFT ' + process.env.CLAUDE_CONFIG_DIR + '\\n')
  `
  const left = await s.node(['--input-type=module', '-e', script], 'cc')
  assert.ok(left.out.includes(`\nLEFT ${s.invokedFrom}/cc\n`), left.out)
})

test('#617 the environment that was checked is the one claude is launched with', async (t) => {
  // Built twice, with a wait between, the second could name a directory nothing had looked at.
  const s = scene(t)
  const r = await s.start(s.chosen, { changeTo: join(s.chosen, 'canary') })
  assertStarted(r)
  assert.equal(r.child?.env['CLAUDE_CONFIG_DIR'], s.chosen)
})

// --- skill install -----------------------------------------------------------------------------

test('#617 skill install writes to CLAUDE_CONFIG_DIR and leaves ~/.claude alone', async (t) => {
  const s = scene(t)
  const before = bytes(s.defaultDir)
  const ended = await s.node([CLI, 'skill', 'install'], s.chosen)
  assert.equal(ended.code, 0, ended.out)
  assert.equal(existsSync(skillIn(s.chosen)) && readFileSync(skillIn(s.chosen), 'utf8'), SKILL)
  assert.ok(ended.out.includes(skillIn(s.chosen)), `and says so:\n${ended.out}`)
  assert.deepEqual(bytes(s.defaultDir), before)
})

test('#617 skill install follows the directory user settings name, where Claude reads skills', async (t) => {
  const s = scene(t)
  s.settings(s.defaultDir, s.chosen)
  const before = bytes(s.defaultDir)
  const ended = await s.node([CLI, 'skill', 'install'], undefined)
  assert.equal(ended.code, 0, ended.out)
  assert.equal(existsSync(skillIn(s.chosen)) && readFileSync(skillIn(s.chosen), 'utf8'), SKILL)
  assert.deepEqual(bytes(s.defaultDir), before)
})

test('#617 skill install refuses a CLAUDE_CONFIG_DIR that is a file, and writes nowhere else', async (t) => {
  const s = scene(t)
  const file = join(s.chosen, 'canary')
  const before = [bytes(s.defaultDir), bytes(s.chosen)]
  const ended = await s.node([CLI, 'skill', 'install'], file)
  assert.equal(ended.code, 1, ended.out)
  assert.ok(ended.out.includes('CLAUDE_CONFIG_DIR') && ended.out.includes(file), ended.out)
  assert.doesNotMatch(ended.out, /^\s+at /m, 'a refusal and not a stack trace')
  assert.deepEqual([bytes(s.defaultDir), bytes(s.chosen)], before)
})

test('#617 a refusal quotes the value as it was typed, after main has made it absolute', async (t) => {
  const s = scene(t)
  writeFileSync(join(s.invokedFrom, 'rel'), '')
  const ended = await s.node([CLI, 'skill', 'install'], 'rel')
  assert.equal(ended.code, 1, ended.out)
  assert.match(ended.out, /CLAUDE_CONFIG_DIR is set to rel\b/)
  assert.ok(ended.out.includes(join(s.invokedFrom, 'rel')), ended.out)
})

test('#617 a value typed absolute is never quoted in the spelling another caller used', (t) => {
  const s = scene(t)
  const file = join(s.chosen, 'canary')
  const said = (env: Record<string, string>) => {
    try {
      claudeDirs(env)
    } catch (e) {
      return /is set to (\S+)\. /.exec((e as Error).message)?.[1]
    }
    return 'not refused'
  }
  const typed: Record<string, string> = { CLAUDE_CONFIG_DIR: 'canary' }
  anchorClaudeConfigDir(typed, s.chosen)
  assert.equal(said(typed), 'canary')
  assert.equal(said(sanitizedCopy(typed)), 'canary', 'a copy made for a child keeps it')
  assert.equal(said(allowlistEnv(typed)), 'canary', 'either way')

  assert.equal(said({ CLAUDE_CONFIG_DIR: file }), file, 'another environment')
  assert.equal(said(sanitizedCopy({ CLAUDE_CONFIG_DIR: file })), file, 'and a copy of it')
  for (const build of [sanitizedCopy, allowlistEnv]) {
    assert.equal(said(build(typed, { extra: { CLAUDE_CONFIG_DIR: file } })), file, `${build.name}: and one given in its place`)
  }
  const other = join(s.home, 'other')
  writeFileSync(other, '')
  assert.equal(said(Object.assign(typed, { CLAUDE_CONFIG_DIR: other })), other, 'and one assigned since')
  typed['CLAUDE_CONFIG_DIR'] = file
  anchorClaudeConfigDir(typed, s.chosen)
  assert.equal(said(typed), file, 'and the same environment, when it is handed in absolute')
})

// --- which file holds trust --------------------------------------------------------------------

for (const [what, value, file] of [
  ['a chosen directory', (s: Scene) => s.chosen, (s: Scene) => join(s.chosen, '.claude.json')],
  // Not the same as unset: Claude then looks INSIDE the directory, not beside it.
  ['an explicit ~/.claude', (s: Scene) => s.defaultDir, (s: Scene) => join(s.defaultDir, '.claude.json')],
  ['a relative value', () => 'cc', (s: Scene) => join(s.invokedFrom, 'cc', '.claude.json')],
  ['a chosen directory with the older .config.json', (s: Scene) => {
    writeFileSync(join(s.chosen, '.config.json'), '{"projects":{}}')
    return s.chosen
  }, (s: Scene) => join(s.chosen, '.config.json')],
] as const) {
  test(`#617 a boot that fails under ${what} names the file Claude keeps trust in`, async (t) => {
    const s = scene(t)
    const r = await s.start(value(s), { silent: true })
    assert.ok(r.error?.includes(file(s)), `must name ${file(s)}:\n${r.error}`)
    assert.ok(!r.error!.includes('~/.claude.json'), `and not the file it does not use:\n${r.error}`)
  })
}

test('#617 trust stays beside ~/.claude when only user settings move the directory', async (t) => {
  // Measured: settings are read after `.claude.json` is located, so that one file does not move.
  const s = scene(t)
  s.settings(s.defaultDir, s.chosen)
  const r = await s.start(undefined, { silent: true })
  assert.match(r.error ?? '', /~\/\.claude\.json/)
  assert.ok(!r.error!.includes(join(s.chosen, '.claude.json')))
})

test('#617 the older .config.json counts only when it is there and not empty', (t) => {
  const s = scene(t)
  const file = (env: Record<string, string>) => claudeDirs({ HOME: s.home, ...env }, s.seat).configFile
  for (const dir of [s.chosen, s.defaultDir]) writeFileSync(join(dir, '.config.json'), '')
  assert.equal(file({ CLAUDE_CONFIG_DIR: s.chosen }), join(s.chosen, '.claude.json'))
  assert.equal(file({}), '~/.claude.json')
  writeFileSync(join(s.defaultDir, '.config.json'), '{}')
  assert.equal(file({}), '~/.claude/.config.json')
})

// --- nobody set it -----------------------------------------------------------------------------

for (const [what, prepare] of [
  ['no settings file', (_: Scene) => {}],
  ['settings that say nothing about it', (s: Scene) => writeFileSync(join(s.defaultDir, 'settings.json'), '{"env":{"A":"b"}}')],
  ['a malformed settings file', (s: Scene) => writeFileSync(join(s.defaultDir, 'settings.json'), `{ ${PRIVATE}`)],
  ['settings naming ~/.claude itself', (s: Scene) => void s.settings(s.defaultDir, s.defaultDir)],
] as const) {
  test(`#617 without CLAUDE_CONFIG_DIR nothing changes: ${what}`, async (t) => {
    const s = scene(t)
    prepare(s)
    const before = [bytes(s.defaultDir), bytes(s.chosen)]
    for (const value of [undefined, '']) {
      const r = await s.start(value)
      assertStarted(r)
      assert.equal(r.child?.env['CLAUDE_CONFIG_DIR'] || undefined, undefined)
      assert.deepEqual(r.notices, [])
    }
    const failed = await s.start(undefined, { silent: true })
    assert.match(failed.error ?? '', /an install with no ~\/\.claude\.json comes up in onboarding/)
    assert.deepEqual([bytes(s.defaultDir), bytes(s.chosen)], before)

    const ended = await s.node([CLI, 'skill', 'install'], undefined)
    assert.equal(ended.code, 0, ended.out)
    assert.equal(readFileSync(skillIn(s.defaultDir), 'utf8'), SKILL)
    assert.deepEqual(bytes(s.chosen), before[1])
  })
}
