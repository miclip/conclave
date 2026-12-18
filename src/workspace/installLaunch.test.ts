/**
 * The per-machine record of which install a run last launched from (#356).
 *
 * Every case builds its own install layout in a temp directory -- `<root>/bin/conclave` (the
 * sh launcher), `<root>/bin/conclave.ts` (what node runs), and a `conclave` symlink in a bin
 * directory that is the whole PATH -- and its own `XDG_STATE_HOME`, so nothing here reads or
 * writes the real one. No process is spawned: the function takes its entry file and env as
 * arguments precisely so the layout can be a fixture.
 *
 *   node --test src/workspace/installLaunch.test.ts
 */

import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { tempDir } from '../testkit/tempDir.ts'
import {
  installLaunchRecordPath,
  installLaunchStateDir,
  installedRoot,
  installLaunchNotice,
  noteInstallLaunch,
  type InstallLaunch,
  type InstallLaunchInputs,
} from './installLaunch.ts'

/** A version directory shaped like one `release.sh` installs: launcher script and entry. */
function install(t: TestContext, name: string): { root: string; entry: string } {
  const root = join(tempDir(t, `conclave-install-${name}`), name)
  mkdirSync(join(root, 'bin'), { recursive: true })
  writeFileSync(join(root, 'bin', 'conclave'), '#!/bin/sh\nexec node "$(dirname "$0")/conclave.ts" "$@"\n', { mode: 0o755 })
  writeFileSync(join(root, 'bin', 'conclave.ts'), '')
  return { root, entry: join(root, 'bin', 'conclave.ts') }
}

/** A `~/.local/bin`-style directory whose `conclave` points at the given launcher. */
function pathWith(t: TestContext, launcher: string | undefined): string {
  const bin = tempDir(t, 'conclave-path-bin')
  if (launcher !== undefined) symlinkSync(launcher, join(bin, 'conclave'))
  return bin
}

type Fixture = {
  inputs: InstallLaunchInputs
  recordPath: string
  /** The same machine, launching a different build from a different (or the same) install. */
  again: (build: string, entry?: string) => InstallLaunchInputs
}

/** A machine: one install on PATH, an empty state directory, and a way to launch again. */
function machine(t: TestContext, build: string, onPath: string | undefined, entry: string): Fixture {
  const state = tempDir(t, 'conclave-state')
  const env = { PATH: pathWith(t, onPath), XDG_STATE_HOME: state }
  const home = tempDir(t, 'conclave-home')
  const inputs: InstallLaunchInputs = { build, entry, env, home }
  return {
    inputs,
    recordPath: installLaunchRecordPath(env, home),
    again: (b, e = entry) => ({ build: b, entry: e, env, home }),
  }
}

function readRecord(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'))
}

// ---------------------------------------------------------------------------------------------
// Where the record lives

test('the record lives under $XDG_STATE_HOME/conclave when that is set and absolute', () => {
  assert.equal(installLaunchStateDir({ XDG_STATE_HOME: '/var/state' }, '/home/u'), '/var/state/conclave')
  assert.equal(installLaunchRecordPath({ XDG_STATE_HOME: '/var/state' }, '/home/u'), '/var/state/conclave/install-launch.json')
})

test('unset, empty or relative XDG_STATE_HOME falls back to ~/.local/state, as the spec says', () => {
  const want = '/home/u/.local/state/conclave'
  assert.equal(installLaunchStateDir({}, '/home/u'), want)
  assert.equal(installLaunchStateDir({ XDG_STATE_HOME: '' }, '/home/u'), want)
  assert.equal(installLaunchStateDir({ XDG_STATE_HOME: '  ' }, '/home/u'), want)
  assert.equal(installLaunchStateDir({ XDG_STATE_HOME: 'state' }, '/home/u'), want, 'a relative value is ignored, not joined')
})

// ---------------------------------------------------------------------------------------------
// Installed or not

test('a launch through the install on PATH resolves to that install root', (t) => {
  // The real layout: PATH's `conclave` is a symlink to the sh launcher, and the process runs
  // the .ts entry beside it. Not the same file -- the same directory.
  const v1 = install(t, 'v1')
  const env = { PATH: pathWith(t, join(v1.root, 'bin', 'conclave')) }
  assert.equal(installedRoot(v1.entry, env), v1.root)
})

test('a checkout run directly, while a different install is on PATH, is not installed', (t) => {
  const v1 = install(t, 'v1')
  const checkout = install(t, 'checkout')
  const env = { PATH: pathWith(t, join(v1.root, 'bin', 'conclave')) }
  assert.equal(installedRoot(checkout.entry, env), undefined)
})

test('no conclave on PATH, an empty PATH, or a dangling link: not installed, and no throw', (t) => {
  const v1 = install(t, 'v1')
  assert.equal(installedRoot(v1.entry, { PATH: pathWith(t, undefined) }), undefined)
  assert.equal(installedRoot(v1.entry, { PATH: '' }), undefined)
  assert.equal(installedRoot(v1.entry, {}), undefined)
  assert.equal(installedRoot(v1.entry, { PATH: pathWith(t, join(v1.root, 'bin', 'gone')) }), undefined, 'dangling')
})

test('PATH is searched in order, like a shell, so the first conclave decides', (t) => {
  const v1 = install(t, 'v1')
  const v2 = install(t, 'v2')
  const first = pathWith(t, join(v1.root, 'bin', 'conclave'))
  const second = pathWith(t, join(v2.root, 'bin', 'conclave'))
  const env = { PATH: `${first}:${second}` }
  assert.equal(installedRoot(v1.entry, env), v1.root)
  assert.equal(installedRoot(v2.entry, env), undefined, 'v2 is on PATH but not what a shell would run')
})

test('a conclave on PATH that is not executable is skipped, as a shell would skip it', (t) => {
  // A stray file named `conclave` earlier on PATH -- a note, a download -- is not what a shell
  // runs, so it must not be what decides whether this launch is the install.
  const v1 = install(t, 'v1')
  const stray = tempDir(t, 'conclave-path-stray')
  writeFileSync(join(stray, 'conclave'), 'not a program', { mode: 0o644 })
  const real = pathWith(t, join(v1.root, 'bin', 'conclave'))
  assert.equal(installedRoot(v1.entry, { PATH: `${stray}:${real}` }), v1.root)
})

// ---------------------------------------------------------------------------------------------
// The four states

test('first: no record on the machine names this build and writes the record', (t) => {
  const v1 = install(t, 'v1')
  const m = machine(t, '0.5.1 (aaaaaaa)', join(v1.root, 'bin', 'conclave'), v1.entry)
  assert.ok(!existsSync(m.recordPath), 'fixture: fresh machine')

  const r = noteInstallLaunch(m.inputs)
  assert.deepEqual(r, { kind: 'first', build: '0.5.1 (aaaaaaa)', recorded: true })
  assert.deepEqual(readRecord(m.recordPath), { build: '0.5.1 (aaaaaaa)', root: v1.root })
})

test('unchanged: the same install as last time', (t) => {
  const v1 = install(t, 'v1')
  const m = machine(t, '0.5.1 (aaaaaaa)', join(v1.root, 'bin', 'conclave'), v1.entry)
  noteInstallLaunch(m.inputs)

  const r = noteInstallLaunch(m.again('0.5.1 (aaaaaaa)'))
  assert.deepEqual(r, {
    kind: 'unchanged',
    build: '0.5.1 (aaaaaaa)',
    previous: { build: '0.5.1 (aaaaaaa)', root: v1.root },
    recorded: true,
  })
})

test('changed: the install on PATH now resolves to a different directory, and both builds are named', (t) => {
  // The #356 case: a release cut elsewhere repointed the symlink between two launches.
  const v1 = install(t, 'v1')
  const v2 = install(t, 'v2')
  const m = machine(t, '0.5.1 (aaaaaaa)', join(v1.root, 'bin', 'conclave'), v1.entry)
  noteInstallLaunch(m.inputs)

  // Repoint: the same PATH directory, its `conclave` now leading to v2.
  const link = join(m.inputs.env['PATH']!, 'conclave')
  unlinkSync(link)
  symlinkSync(join(v2.root, 'bin', 'conclave'), link)

  const r = noteInstallLaunch(m.again('0.5.2 (bbbbbbb)', v2.entry))
  assert.equal(r.kind, 'changed')
  assert.equal(r.build, '0.5.2 (bbbbbbb)')
  assert.deepEqual((r as { previous: unknown }).previous, { build: '0.5.1 (aaaaaaa)', root: v1.root })
  assert.deepEqual(readRecord(m.recordPath), { build: '0.5.2 (bbbbbbb)', root: v2.root }, 'the record moves with the install')
})

test('changed: the same directory holding a different package version', (t) => {
  // Nothing installs in place today; this is the claim that the comparison is not ONLY the path.
  const v1 = install(t, 'v1')
  const m = machine(t, '0.5.1', join(v1.root, 'bin', 'conclave'), v1.entry)
  noteInstallLaunch(m.inputs)
  const r = noteInstallLaunch(m.again('0.5.2'))
  assert.equal(r.kind, 'changed')
})

test('a working tree on PATH that moved a commit is unchanged: the install did not move', (t) => {
  // The noise guard. A checkout symlinked onto PATH is that machine's install, and its build
  // string changes with every commit; comparing the commit would fire on nearly every run.
  const wt = install(t, 'worktree')
  const m = machine(t, '0.5.1 (aaaaaaa)', join(wt.root, 'bin', 'conclave'), wt.entry)
  noteInstallLaunch(m.inputs)
  const r = noteInstallLaunch(m.again('0.5.1 (bbbbbbb-dirty)'))
  assert.equal(r.kind, 'unchanged')
  assert.deepEqual(readRecord(m.recordPath), { build: '0.5.1 (bbbbbbb-dirty)', root: wt.root }, 'but the build named is the latest')
})

test('development: a direct launch neither notices nor writes, and leaves an existing record alone', (t) => {
  const v1 = install(t, 'v1')
  const checkout = install(t, 'checkout')
  const m = machine(t, '0.5.1 (aaaaaaa)', join(v1.root, 'bin', 'conclave'), v1.entry)
  noteInstallLaunch(m.inputs)
  const before = readFileSync(m.recordPath, 'utf8')

  const r = noteInstallLaunch(m.again('0.5.1 (zzzzzzz-dirty)', checkout.entry))
  assert.deepEqual(r, { kind: 'development', build: '0.5.1 (zzzzzzz-dirty)' })
  assert.equal(readFileSync(m.recordPath, 'utf8'), before, 'the record is not touched')
})

test('development on a fresh machine writes nothing at all', (t) => {
  const v1 = install(t, 'v1')
  const checkout = install(t, 'checkout')
  const m = machine(t, '0.5.1 (aaaaaaa)', join(v1.root, 'bin', 'conclave'), checkout.entry)
  assert.equal(noteInstallLaunch(m.inputs).kind, 'development')
  assert.ok(!existsSync(installLaunchStateDir(m.inputs.env, m.inputs.home)), 'not even the directory')
})

test('an entry file that does not exist is development, not a throw', (t) => {
  const v1 = install(t, 'v1')
  const m = machine(t, '0.5.1', join(v1.root, 'bin', 'conclave'), join(v1.root, 'bin', 'missing.ts'))
  assert.equal(noteInstallLaunch(m.inputs).kind, 'development')
})

// ---------------------------------------------------------------------------------------------
// The record cannot fail a run

for (const [what, content] of [
  ['not JSON', 'v0.5.1 aaaaaaa\n'],
  ['empty', ''],
  ['a JSON string', '"0.5.1"'],
  ['JSON null', 'null'],
  ['an object missing root', '{"build":"0.5.1"}'],
  ['an object with the wrong types', '{"build":1,"root":["x"]}'],
  ['an object with empty strings', '{"build":"","root":""}'],
] as const) {
  test(`a garbage record (${what}) reads as no record, and is replaced`, (t) => {
    const v1 = install(t, 'v1')
    const m = machine(t, '0.5.1 (aaaaaaa)', join(v1.root, 'bin', 'conclave'), v1.entry)
    mkdirSync(installLaunchStateDir(m.inputs.env, m.inputs.home), { recursive: true })
    writeFileSync(m.recordPath, content)

    const r = noteInstallLaunch(m.inputs)
    assert.deepEqual(r, { kind: 'first', build: '0.5.1 (aaaaaaa)', recorded: true })
    assert.deepEqual(readRecord(m.recordPath), { build: '0.5.1 (aaaaaaa)', root: v1.root })
  })
}

test('an unreadable record (a directory where the file should be) is first, and the failed write is reported', (t) => {
  // A directory, not a chmod: root reads a 000 file happily, and CI has run this as root.
  const v1 = install(t, 'v1')
  const m = machine(t, '0.5.1 (aaaaaaa)', join(v1.root, 'bin', 'conclave'), v1.entry)
  mkdirSync(m.recordPath, { recursive: true })

  const r = noteInstallLaunch(m.inputs)
  assert.deepEqual(r, { kind: 'first', build: '0.5.1 (aaaaaaa)', recorded: false })
})

test('an unwritable state directory (a file where the directory should be) still answers, unrecorded', (t) => {
  const v1 = install(t, 'v1')
  const m = machine(t, '0.5.1 (aaaaaaa)', join(v1.root, 'bin', 'conclave'), v1.entry)
  writeFileSync(installLaunchStateDir(m.inputs.env, m.inputs.home), 'not a directory')

  const r = noteInstallLaunch(m.inputs)
  assert.deepEqual(r, { kind: 'first', build: '0.5.1 (aaaaaaa)', recorded: false })
})

test('a write that fails leaves the previous record in place, and the launch still compares against it', (t) => {
  // The write is tmp+rename. A directory squatting on the tmp path makes the write fail without
  // touching the file that is there, so a launch that cannot record itself still says what
  // changed -- and the next one that can will compare against a record that was never lost.
  const v1 = install(t, 'v1')
  const m = machine(t, '0.5.1 (aaaaaaa)', join(v1.root, 'bin', 'conclave'), v1.entry)
  noteInstallLaunch(m.inputs)
  mkdirSync(`${m.recordPath}.tmp.${process.pid}`, { recursive: true })

  const r = noteInstallLaunch(m.again('0.5.2 (bbbbbbb)'))
  assert.deepEqual(r, {
    kind: 'changed',
    build: '0.5.2 (bbbbbbb)',
    previous: { build: '0.5.1 (aaaaaaa)', root: v1.root },
    recorded: false,
  })
  assert.deepEqual(readRecord(m.recordPath), { build: '0.5.1 (aaaaaaa)', root: v1.root }, 'the old record survives')
})

// ---------------------------------------------------------------------------------------------
// Behind the newest release (#474)
//
// Real git against fixture repositories, because what is under test is the question asked of
// git -- which repository, which tags, which order -- and a stand-in would answer whatever the
// test told it to. The failure cases use a fake `git` on the launch's own PATH, which is the
// PATH the query runs with.

const REAL_GIT_DIR = dirname(execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim())

function gitIn(dir: string, ...a: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: dir, encoding: 'utf8' })
}

/** An install root that is its own git repository carrying `tags`. */
function taggedInstall(t: TestContext, tags: readonly string[]): { root: string; entry: string } {
  const v = install(t, 'release')
  gitIn(v.root, 'init', '-q')
  gitIn(v.root, 'add', '.')
  gitIn(v.root, 'commit', '-qm', 'release')
  for (const tag of tags) gitIn(v.root, 'tag', tag)
  return v
}

/** A launch of `v` through PATH, with real git reachable after the install's own bin. */
function launchOf(
  t: TestContext,
  v: { root: string; entry: string },
  build: string,
  opts: { gitDir?: string; env?: Record<string, string>; gitTimeoutMs?: number } = {},
): InstallLaunchInputs {
  const bin = pathWith(t, join(v.root, 'bin', 'conclave'))
  const env = { ...opts.env, PATH: `${bin}:${opts.gitDir ?? REAL_GIT_DIR}`, XDG_STATE_HOME: tempDir(t, 'conclave-state') }
  return { build, entry: v.entry, env, home: tempDir(t, 'conclave-home'), ...(opts.gitTimeoutMs ? { gitTimeoutMs: opts.gitTimeoutMs } : {}) }
}

const behindOf = (r: InstallLaunch) => (r.kind === 'development' ? undefined : r.behind)

/** A directory holding only a `git` that runs `body`. */
function fakeGit(t: TestContext, body: string): string {
  const dir = tempDir(t, 'conclave-fake-git')
  writeFileSync(join(dir, 'git'), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  return dir
}

test('#474 behind: an install older than the newest release names both, skipping an RC that sorts above it', (t) => {
  const v = taggedInstall(t, ['v0.5.75', 'v0.5.76', 'v0.6.0-rc1'])
  // The premise, asked of git rather than assumed: `-v:refname` puts the RC FIRST, so a reader
  // that took the top line would report a pre-release as the newest release.
  assert.equal(gitIn(v.root, 'tag', '--sort=-v:refname').split('\n')[0], 'v0.6.0-rc1')
  const r = noteInstallLaunch(launchOf(t, v, '0.5.75 (0eabc47)'))
  assert.equal(r.kind, 'first', 'the move notice is unaffected')
  assert.deepEqual(behindOf(r), { installed: '0.5.75', newest: 'v0.5.76' })
})

test('#474 behind is carried by every installed kind: unchanged and changed as well as first', (t) => {
  // The eight days #474 is about were all `unchanged` launches.
  const v = taggedInstall(t, ['v0.5.76'])
  const w = taggedInstall(t, ['v0.5.76'])
  const inputs = launchOf(t, v, '0.5.75 (abc)')
  noteInstallLaunch(inputs)
  const again = noteInstallLaunch(inputs)
  assert.equal(again.kind, 'unchanged')
  assert.deepEqual(behindOf(again), { installed: '0.5.75', newest: 'v0.5.76' })
  // The same state directory, a different install on PATH: a move, and still behind.
  const moved = noteInstallLaunch({ ...launchOf(t, w, '0.5.75 (abc)'), env: { ...launchOf(t, w, '0.5.75 (abc)').env, XDG_STATE_HOME: inputs.env['XDG_STATE_HOME'] } })
  assert.equal(moved.kind, 'changed')
  assert.deepEqual(behindOf(moved), { installed: '0.5.75', newest: 'v0.5.76' })
})

test('#474 behind is decided by numbers, not by string order', (t) => {
  // As strings, "0.5.10" < "0.5.9". As versions it is newer.
  const v = taggedInstall(t, ['v0.5.9', 'v0.5.10'])
  assert.deepEqual(behindOf(noteInstallLaunch(launchOf(t, v, '0.5.9 (abc)'))), { installed: '0.5.9', newest: 'v0.5.10' })
})

test('#474 fields beyond Number precision are still compared exactly', (t) => {
  // 2^53 + 1 rounds to 2^53 as a Number, and 400 digits round to Infinity: both pairs would
  // compare EQUAL and an older install would stay silent.
  const big = '9007199254740993'
  const bigOlder = '9007199254740992'
  const long = '9'.repeat(399) + '1'
  const longOlder = '9'.repeat(399) + '0'
  for (const [older, newer] of [[bigOlder, big], [longOlder, long]] as const) {
    const tag = `v0.5.${newer}`
    // A loose ref is a FILE named for the tag, and 405 bytes is past the 255-byte filename limit,
    // so git refuses to create it. `packed-refs` has no such limit and git reads it like any
    // other ref store; the short case stays an ordinary tag.
    const v = tag.length < 200 ? taggedInstall(t, [tag]) : taggedInstall(t, [])
    if (tag.length >= 200) {
      const head = gitIn(v.root, 'rev-parse', 'HEAD').trim()
      writeFileSync(join(v.root, '.git', 'packed-refs'), `${head} refs/tags/${tag}\n`)
      assert.equal(gitIn(v.root, 'tag').trim(), tag, 'git lists the packed tag')
    }
    assert.deepEqual(
      behindOf(noteInstallLaunch(launchOf(t, v, `0.5.${older} (abc)`))),
      { installed: `0.5.${older}`, newest: `v0.5.${newer}` },
      `${older.length} digits`,
    )
    // And level is still level at that size, so the case above is not "always behind".
    assert.equal(behindOf(noteInstallLaunch(launchOf(t, v, `0.5.${newer} (abc)`))), undefined)
  }
})

test('#474 an install level with or ahead of the newest release is silent', (t) => {
  const v = taggedInstall(t, ['v0.5.75', 'v0.5.76'])
  for (const build of ['0.5.76 (abc)', '0.5.77 (abc)', '0.6.0 (abc)', '1.0.0 (abc)']) {
    // `0.6.0` against `v0.5.76` is the case that needs the field-by-field comparison to STOP at
    // the first field that differs: a lower patch must not outvote a higher minor.
    const r = noteInstallLaunch(launchOf(t, v, build))
    assert.equal(r.kind, 'first')
    assert.ok(!('behind' in r), `${build}: no behind key at all`)
  }
})

test('#474 a build whose version is not a plain major.minor.patch is silent', (t) => {
  const v = taggedInstall(t, ['v9.9.9'])
  for (const build of ['dev (abc)', '0.6.0-rc1 (abc)', '', '0.5 (abc)']) {
    assert.equal(behindOf(noteInstallLaunch(launchOf(t, v, build))), undefined, `build ${JSON.stringify(build)}`)
  }
})

test('#474 an install that is not a repository is silent, even inside one that has newer tags', (t) => {
  // An npm install is a directory somewhere under a prefix, and a prefix can sit inside
  // somebody's dotfiles repository. Git walks up by default and would answer with THAT
  // repository's tags.
  const parent = tempDir(t, 'conclave-parent-repo')
  gitIn(parent, 'init', '-q')
  gitIn(parent, 'commit', '-q', '--allow-empty', '-m', 'x')
  gitIn(parent, 'tag', 'v9.9.9')
  const root = join(parent, 'nested', 'conclave')
  mkdirSync(join(root, 'bin'), { recursive: true })
  writeFileSync(join(root, 'bin', 'conclave'), '#!/bin/sh\n', { mode: 0o755 })
  writeFileSync(join(root, 'bin', 'conclave.ts'), '')
  const r = noteInstallLaunch(launchOf(t, { root, entry: join(root, 'bin', 'conclave.ts') }, '0.5.75 (abc)'))
  assert.equal(r.kind, 'first', 'it is still an installed launch')
  assert.equal(behindOf(r), undefined)
})

test("#474 an inherited GIT_DIR cannot make another repository's tags the install's", (t) => {
  const v = taggedInstall(t, ['v0.5.75'])
  const other = tempDir(t, 'conclave-other-repo')
  gitIn(other, 'init', '-q')
  gitIn(other, 'commit', '-q', '--allow-empty', '-m', 'x')
  gitIn(other, 'tag', 'v9.9.9')
  const r = noteInstallLaunch(launchOf(t, v, '0.5.75 (abc)', { env: { GIT_DIR: join(other, '.git') } }))
  assert.equal(behindOf(r), undefined)
})

test('#474 no git, a failing git, and output with no release tag in it are all silent', (t) => {
  const v = taggedInstall(t, ['v9.9.9'])
  const cases: Record<string, string> = {
    'no git on PATH': tempDir(t, 'conclave-no-git'),
    // Prints a newer release AND fails: the exit status, not the output, decides.
    'a git that fails': fakeGit(t, 'echo v9.9.9\nexit 1'),
    'malformed output': fakeGit(t, 'printf "garbage\\nv9.9.9-rc1\\n v9.9.9\\nv09.9.9\\n"'),
  }
  for (const [name, gitDir] of Object.entries(cases)) {
    const r = noteInstallLaunch(launchOf(t, v, '0.5.75 (abc)', { gitDir }))
    assert.equal(r.kind, 'first', `${name}: still an ordinary launch`)
    assert.equal(behindOf(r), undefined, name)
  }
})

test('#474 a git that hangs is abandoned within the bound, as silence', (t) => {
  const v = taggedInstall(t, ['v9.9.9'])
  // `exec`, so the timeout's signal reaches the sleeping process itself and not a shell that
  // would leave it holding the pipe open.
  // An ABSOLUTE sleep: the launch's PATH is the fixture's, and a bare `sleep` would fail at
  // once and pass this test without ever hanging.
  const sleep = execFileSync('sh', ['-c', 'command -v sleep'], { encoding: 'utf8' }).trim()
  const started = Date.now()
  const r = noteInstallLaunch(launchOf(t, v, '0.5.75 (abc)', { gitDir: fakeGit(t, `exec '${sleep}' 10`), gitTimeoutMs: 200 }))
  const took = Date.now() - started
  assert.equal(behindOf(r), undefined)
  assert.ok(took >= 200, `it really waited for the hang (${took}ms), so the fake did hang`)
  assert.ok(took < 5000, `returned in ${took}ms, not after the hang`)
})

test('#474 a development launch never runs git; an installed one does', (t) => {
  const v = taggedInstall(t, ['v9.9.9'])
  const checkout = install(t, 'checkout')
  const marker = join(tempDir(t, 'conclave-git-marker'), 'ran')
  // A shell builtin: the launch's PATH is the fixture's, so `touch` would not be found.
  const spy = fakeGit(t, `: > '${marker}'\nexit 1`)

  const dev = noteInstallLaunch({ ...launchOf(t, v, '0.5.75 (abc)', { gitDir: spy }), entry: checkout.entry })
  assert.equal(dev.kind, 'development')
  assert.ok(!existsSync(marker), 'a development launch must not invoke git')

  // The control: the same spy IS reached by an installed launch, so its silence above meant
  // something.
  noteInstallLaunch(launchOf(t, v, '0.5.75 (abc)', { gitDir: spy }))
  assert.ok(existsSync(marker), 'an installed launch asks git')
})

// ---------------------------------------------------------------------------------------------
// Rendering

test('#474 the behind line follows whatever the move notice says, and names the repair', () => {
  const behind = { installed: '0.5.75', newest: 'v0.5.76' }
  const previous = { build: '0.5.74 (x)', root: '/r/v0.5.74' }
  const unchanged = installLaunchNotice({ kind: 'unchanged', build: '0.5.75 (a)', previous, recorded: true, behind })
  assert.equal(unchanged.length, 1, 'an unchanged install that is behind is no longer silent')
  assert.match(unchanged[0]!, /install behind: 0\.5\.75 is installed, v0\.5\.76 is released/)
  assert.match(unchanged[0]!, /scripts\/release\.sh --install-only/)

  const changed = installLaunchNotice({ kind: 'changed', build: '0.5.75 (a)', previous, recorded: true, behind })
  assert.equal(changed.length, 3)
  assert.match(changed[0]!, /install moved:/)
  assert.match(changed[2]!, /install behind:/)

  const first = installLaunchNotice({ kind: 'first', build: '0.5.75 (a)', recorded: true, behind })
  assert.deepEqual(first.map((l) => /install behind:/.test(l)), [false, true])

  assert.deepEqual(installLaunchNotice({ kind: 'unchanged', build: '0.5.75 (a)', previous, recorded: true }), [])
})
