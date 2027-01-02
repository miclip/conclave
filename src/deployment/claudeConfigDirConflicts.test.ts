/**
 * Two places naming Claude's directory, and values nobody can use (#617).
 *
 * A `settings.json` can set `CLAUDE_CONFIG_DIR` too, and then only PART of Claude moves: everything
 * but `.claude.json`, and the trust in it. Refused where a seat would be half followed, warned about
 * where it works today. `claudeConfigDir.test.ts` has the ordinary cases.
 */
import { strict as assert } from 'node:assert'
import fs, { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'

import { claudeDirs } from './claudeConfigDir.ts'
import { PRIVATE, scene, type Scene, type Started, transcript } from './claudeConfigDir.fixture.ts'

const assertStarted = (r: Started) => assert.equal(r.error, undefined, 'the seat must start')
/** Refused BEFORE launch: an error alone would also fit a child that started and then failed. */
function assertRefused(r: Started, ...named: string[]): void {
  assert.ok(r.error !== undefined, 'the seat must be refused')
  assert.equal(r.child, undefined, 'and claude must never have been launched')
  assert.match(r.error, /CLAUDE_CONFIG_DIR/)
  for (const n of named) assert.ok(r.error.includes(n), `must name ${n}:\n${r.error}`)
  assert.ok(!r.error.includes(PRIVATE), 'no other value from a settings file may be printed')
}

// --- refused before launch ---------------------------------------------------------------------

test('#617 a regular file or a link to nothing is refused, saying what it resolved to and what to do', async (t) => {
  const s = scene(t)
  const file = join(s.chosen, 'canary')
  const link = join(s.chosen, 'link')
  const gone = join(s.chosen, 'gone')
  symlinkSync(gone, link)
  for (const [value, ...named] of [[file, file], [link, link, gone]] as string[][]) {
    const r = await s.start(value)
    assertRefused(r, ...named)
    assert.match(r.error!, /unset/, 'and how to fix it')
  }
  // As typed, and as resolved.
  writeFileSync(join(s.invokedFrom, 'rel'), '')
  assertRefused(await s.start('rel'), 'rel', join(s.invokedFrom, 'rel'))
  assert.equal(existsSync(gone), false)
})

test('#617 a link that leads to itself is refused, not followed or thrown raw', async (t) => {
  const s = scene(t)
  const loop = join(s.chosen, 'loop')
  symlinkSync(loop, loop)
  const r = await s.start(loop)
  assertRefused(r, loop, 'ELOOP')
  assert.match(r.error!, /unset/)
})

test('#617 a value that is not text, and a --settings with nothing after it, name nothing', (t) => {
  const s = scene(t)
  s.settings(s.defaultDir, 7)
  assert.deepEqual(claudeDirs({ HOME: s.home }, s.seat, ['--settings']), {
    configDir: s.defaultDir,
    configFile: '~/.claude.json',
  })
})

test('#617 a missing directory is left for Claude to create', async (t) => {
  const s = scene(t)
  const missing = join(s.chosen, 'not', 'yet')
  const r = await s.start(missing)
  assertStarted(r)
  assert.equal(r.child?.env['CLAUDE_CONFIG_DIR'], missing)
  assert.equal(existsSync(missing), false, 'conclave did not make it')
})

test('#617 the shell and user settings naming two directories is refused, naming both and the file', async (t) => {
  const s = scene(t)
  const other = join(s.home, 'other')
  mkdirSync(other)
  // User settings are read from the directory the shell chose, so that is where the second one is.
  const path = s.settings(s.chosen, other)
  assertRefused(await s.start(s.chosen), s.chosen, other, path)
})

test('#617 a user settings file Claude would not read is not a conflict', async (t) => {
  const s = scene(t)
  s.settings(s.defaultDir, join(s.home, 'other'))
  const r = await s.start(s.chosen)
  assertStarted(r)
  assert.equal(r.child?.env['CLAUDE_CONFIG_DIR'], s.chosen)
  assert.deepEqual(r.notices, [])
})

test('#617 an empty value in a settings file says nothing, and the shell\'s stands', async (t) => {
  const s = scene(t)
  s.settings(s.chosen, '')
  const r = await s.start(s.chosen)
  assertStarted(r)
  assert.equal(r.child?.env['CLAUDE_CONFIG_DIR'], s.chosen)
  assert.deepEqual(r.notices, [])
})

for (const [form, args] of [
  ['a file', (path: string, _json: string) => ['--settings', path]],
  ['a file, with =', (path: string, _json: string) => [`--settings=${path}`]],
  ['inline JSON', (_path: string, json: string) => ['--settings', json]],
] as const) {
  test(`#617 a seat whose own --settings (${form}) moves the directory is refused`, async (t) => {
    const s = scene(t)
    const path = s.settings(s.invokedFrom, s.chosen)
    const json = readFileSync(path, 'utf8')
    const named = form === 'inline JSON' ? ['--settings'] : ['--settings', path]
    // With and without the shell saying anything: either way part of the seat would move.
    for (const shell of [undefined, s.defaultDir]) {
      assertRefused(await s.start(shell, { args: [...args(path, json)] }), s.chosen, s.defaultDir, ...named)
    }
  })
}

test('#617 a seat --settings file given relative is read from the seat\'s directory, as Claude reads it', async (t) => {
  const s = scene(t)
  s.settings(s.seat, s.chosen)
  assertRefused(await s.start(undefined, { args: ['--settings', 'settings.json'] }), s.chosen)
})

test('#617 each settings file is read once, however often it is named', (t) => {
  // Two reads can disagree, and then the directory checked is not the directory reported.
  const s = scene(t)
  const user = s.settings(s.defaultDir, s.chosen)
  const seat = s.settings(s.seat, s.chosen)
  const read: string[] = []
  const real = fs.readFileSync
  t.mock.method(fs, 'readFileSync', (...a: Parameters<typeof real>) => {
    read.push(String(a[0]))
    return real(...a)
  })
  syncBuiltinESMExports() // the named import in the module under test follows the mock
  try {
    const args = ['--settings', 'settings.json', `--settings=${seat}`, '--settings', user]
    assert.equal(claudeDirs({ HOME: s.home }, s.seat, args).configDir, s.chosen)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  assert.deepEqual(read.filter((p) => p.endsWith('settings.json')).sort(), [seat, user].sort())
})

test('#617 one directory named twice is not a conflict, however it is spelled', async (t) => {
  const s = scene(t)
  const link = join(s.home, 'link')
  symlinkSync(s.chosen, link)
  s.settings(s.chosen, `${link}/`)
  const r = await s.start(s.chosen, { args: ['--settings', JSON.stringify({ env: { CLAUDE_CONFIG_DIR: link } })] })
  assertStarted(r)
  assert.equal(r.child?.env['CLAUDE_CONFIG_DIR'], s.chosen)
  assert.deepEqual(r.notices, [], 'nothing is split')
})

// --- only user settings name it ----------------------------------------------------------------

test('#617 a directory only user settings name still works, with a warning that it is split', async (t) => {
  const s = scene(t)
  s.settings(s.defaultDir, s.chosen)
  const path = join(s.chosen, 't.jsonl')
  writeFileSync(path, transcript('from the chosen directory'))
  const r = await s.start(undefined, { transcriptPath: path })
  assertStarted(r)
  assert.deepEqual(r.child, { cwd: s.seat, env: {} }, 'the variable is not invented for it')
  assert.deepEqual(r.answers, ['from the chosen directory'])
  assert.equal(r.notices.length, 1, JSON.stringify(r.notices))
  for (const n of [s.chosen, '~/.claude.json', join(s.defaultDir, 'settings.json')]) {
    assert.ok(r.notices[0]!.includes(n), `must name ${n}: ${r.notices[0]}`)
  }
  assert.ok(!r.notices[0]!.includes(PRIVATE))
})

for (const [what, prepare] of [
  // Measured with user settings alone: a file leaves Claude at a dialog about its settings, and a
  // link to nothing lets the seat run while no transcript is ever written. Neither works today.
  ['a regular file', (s: Scene) => join(s.chosen, 'canary')],
  ['a link to nothing', (s: Scene) => {
    symlinkSync(join(s.chosen, 'gone'), join(s.chosen, 'link'))
    return join(s.chosen, 'link')
  }],
] as const) {
  test(`#617 user settings alone naming ${what} are refused, naming the file they are in`, async (t) => {
    const s = scene(t)
    const value = prepare(s)
    const path = s.settings(s.defaultDir, value)
    assertRefused(await s.start(undefined), value, path)
  })
}

test('#617 a transcript path relative to the seat is read there, not where conclave is', async (t) => {
  // What a relative value in user settings produces: Claude reports the path as it uses it.
  const s = scene(t)
  s.settings(s.defaultDir, 'cc')
  for (const [dir, answer] of [[s.seat, 'the seat wrote this'], [s.invokedFrom, 'somebody else wrote this']] as const) {
    mkdirSync(join(dir, 'cc'))
    writeFileSync(join(dir, 'cc', 't.jsonl'), transcript(answer))
  }
  const r = await s.start(undefined, { transcriptPath: 'cc/t.jsonl' })
  assertStarted(r)
  assert.deepEqual(r.answers, ['the seat wrote this'])
})
