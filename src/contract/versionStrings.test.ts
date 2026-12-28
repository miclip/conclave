/**
 * Every version string in `README.md` and `scripts/install.sh` is declared, one by one (#423).
 *
 * Those two files hold version strings of two kinds that look identical. A POINTER names the
 * current release (the installer URL, the release directory) and has to move at every release.
 * A HISTORICAL claim names the release where something happened and must never move. Cutting a
 * release means editing version strings in exactly these files, so the habit carried
 * `README.md`'s "before v0.5.33" along with the pointers: fourteen releases in a row, each time
 * set to the version being cut. The behaviour it describes changed once, in `3351a37` (#258),
 * first released in v0.5.33.
 *
 * So no version string here gets a default. Each occurrence has to match exactly one declaration
 * below, and each declaration has to match exactly one occurrence, which means a new string has
 * to be classified when it is written. Pointers must equal `package.json`, which catches a
 * pointer someone forgot to move. Historical strings must equal their pinned value AND differ
 * from `package.json`. "Differs from current" on its own would pass a figure that was bumped to
 * some other wrong value, so the value is pinned.
 *
 * The pointer list is `VERSION_POINTERS`, the same list `scripts/release.sh` moves, so the guard
 * and the release cannot disagree about which strings are pointers. HISTORICAL also holds the
 * versions `install.sh`'s comments use as examples (`v0.10.0 sorts below v0.2.0`): they are not
 * about any release, but they are fixed text that a release must not move, which is the whole of
 * what this list asserts. Only a claim about when something changed carries a commit.
 */

import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { VERSION_POINTERS, type PointerDeclaration as Declaration } from './versionBump.ts'

const REPO = join(import.meta.dirname, '..', '..')
const SCANNED = ['README.md', 'scripts/install.sh'] as const

interface Occurrence {
  file: string
  line: number
  /** The text before the version string on its line. Declarations are matched against it. */
  before: string
  /** Exactly as written, including any leading `v`. */
  text: string
}

// A declaration matches an occurrence when the text before the occurrence on its line ENDS with
// the declaration's `before`. It is the text before the string, so a pointer keeps matching
// after its value moves.

interface Historical extends Declaration {
  value: string
  why: string
  /** A claim about when something changed names the change. An example names nothing. */
  since?: {
    commit: string
    issue: number
    /** The first release that contains `commit`. */
    tag: string
  }
}

/** Must equal `package.json`'s version. Shared with the release: see `versionBump.ts`. */
const POINTERS = VERSION_POINTERS

/** Must equal `value` and differ from `package.json`'s version. */
const HISTORICAL: readonly Historical[] = [
  {
    file: 'README.md',
    before: 'A registration written before ',
    value: 'v0.5.33',
    since: { commit: '3351a37', issue: 258, tag: 'v0.5.33' },
    why: 'a project registers conclave through PATH, not through a path into the install tree',
  },
  // Examples in `install.sh`'s comments.
  { file: 'scripts/install.sh', before: '# script from ', value: 'v0.3.0', why: 'a baked-in tag goes stale' },
  { file: 'scripts/install.sh', before: '# script from v0.3.0 that installs ', value: 'v0.2.0', why: 'a baked-in tag goes stale' },
  { file: 'scripts/install.sh', before: 'is a refspec, not a version test: `', value: 'v0.6.0-rc1', why: 'a pre-release matches `v*`' },
  { file: 'scripts/install.sh', before: 'reliably have. Without it ', value: 'v0.10.0', why: 'lexical sort puts it low' },
  { file: 'scripts/install.sh', before: 'Without it v0.10.0 sorts below ', value: 'v0.2.0', why: 'lexical sort puts it low' },
  { file: 'scripts/install.sh', before: '# `', value: 'v1.2.3-rc1', why: 'a glob passed a pre-release' },
]

/**
 * A semantic version, with an optional leading `v` and an optional pre-release. It must not be
 * part of a longer dotted number or word: `1.2.3.4` is not a version, and `v9x.9y.9z` (which
 * `install.sh` gives as a non-version) has to stay out.
 */
const SEMVER = /(?<![\w.])v?\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?![\w-]|\.\d)/g

function scan(file: string, text: string): Occurrence[] {
  const found: Occurrence[] = []
  text.split('\n').forEach((content, index) => {
    for (const match of content.matchAll(SEMVER)) {
      found.push({ file, line: index + 1, before: content.slice(0, match.index), text: match[0] })
    }
  })
  return found
}

const bare = (version: string): string => version.replace(/^v/, '')

interface Registry {
  pointers: readonly Declaration[]
  historical: readonly Historical[]
}

/** Every problem with these occurrences against this registry. Empty means it holds. */
function faults(occurrences: readonly Occurrence[], registry: Registry, current: string): string[] {
  const declared = [
    ...registry.pointers.map((d) => ({ kind: 'pointer' as const, d, value: undefined as string | undefined })),
    ...registry.historical.map((d) => ({ kind: 'historical' as const, d, value: d.value as string | undefined })),
  ]
  const at = (o: Occurrence): string => `${o.file}:${o.line} ${o.text}`
  const label = (e: (typeof declared)[number]): string => `${e.kind} ${e.d.file} after ${JSON.stringify(e.d.before)}`
  const problems: string[] = []
  const used = new Map<(typeof declared)[number], number>()

  for (const o of occurrences) {
    const matches = declared.filter((e) => e.d.file === o.file && o.before.endsWith(e.d.before))
    for (const e of matches) used.set(e, (used.get(e) ?? 0) + 1)
    if (matches.length === 0) {
      problems.push(`undeclared: ${at(o)} — add it to POINTERS or HISTORICAL`)
      continue
    }
    if (matches.length > 1) {
      problems.push(`ambiguous: ${at(o)} matches ${matches.map(label).join('; ')}`)
      continue
    }
    const e = matches[0]!
    if (e.kind === 'pointer') {
      if (bare(o.text) !== bare(current)) problems.push(`pointer not at the current release ${current}: ${at(o)}`)
      continue
    }
    if (o.text !== e.value) problems.push(`${e.kind} moved from its pinned ${e.value}: ${at(o)}`)
    if (bare(o.text) === bare(current)) problems.push(`${e.kind} equals the current release ${current}: ${at(o)}`)
  }
  for (const e of declared) {
    const count = used.get(e) ?? 0
    if (count === 0) problems.push(`stale declaration, matches nothing: ${label(e)}`)
    if (count > 1) problems.push(`declaration matches ${count} occurrences: ${label(e)}`)
  }
  return problems
}

const CURRENT: string = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version
const REAL: Registry = { pointers: POINTERS, historical: HISTORICAL }

test('every version string in README.md and scripts/install.sh is declared and holds its value', () => {
  const occurrences = SCANNED.flatMap((file) => scan(file, readFileSync(join(REPO, file), 'utf8')))
  assert.ok(occurrences.length > 0, 'the scanner found no version strings at all')
  assert.deepEqual(faults(occurrences, REAL, CURRENT), [])
})

test('a historical claim is pinned to the commit that justifies it, which its release contains', (t) => {
  const claims = HISTORICAL.flatMap((h) => (h.since ? [h.since] : []))
  assert.ok(claims.length > 0, 'v0.5.33 lost the commit that justifies it')
  for (const h of claims) {
    const git = (...args: string[]) => spawnSync('git', args, { cwd: REPO, encoding: 'utf8' })
    // A shallow CI checkout has no tags, and then there is nothing to check against.
    if (git('rev-parse', '-q', '--verify', `refs/tags/${h.tag}^{commit}`).status !== 0) {
      t.skip(`tag ${h.tag} is not in this checkout, so ${h.commit}'s ancestry cannot be checked`)
      continue
    }
    assert.equal(git('cat-file', '-e', `${h.commit}^{commit}`).status, 0, `${h.commit} (#${h.issue}) is not a commit`)
    const ancestry = git('merge-base', '--is-ancestor', h.commit, h.tag)
    assert.equal(ancestry.status, 0, `${h.commit} (#${h.issue}) is not in ${h.tag}: ${ancestry.stderr}`)
  }
})

// --- The scanner and the registry, proven on fixtures ---

test('scan: finds v-prefixed, bare and pre-release versions, with their position on the line', () => {
  const found = scan('f', 'a v1.2.3 b\nx 10.20.30, y v0.6.0-rc1`.\nend v0.5.33.')
  assert.deepEqual(
    found.map((o) => [o.line, o.before, o.text]),
    [
      [1, 'a ', 'v1.2.3'],
      [2, 'x ', '10.20.30'],
      [2, 'x 10.20.30, y ', 'v0.6.0-rc1'],
      [3, 'end ', 'v0.5.33'],
    ],
  )
})

test('scan: ignores longer dotted numbers, non-numeric fields and versions inside words', () => {
  assert.deepEqual(scan('f', '1.2.3.4 v9x.9y.9z 1.2 x1.2.3 1.2.3x').map((o) => o.text), [])
})

const REG: Registry = {
  pointers: [{ file: 'f', before: 'url/' }],
  historical: [
    { file: 'f', before: 'before ', value: 'v0.5.33', why: '' },
    { file: 'f', before: 'e.g. ', value: 'v0.10.0', why: '' },
  ],
}
const doc = (pointer: string, historical: string, example: string, extra = ''): Occurrence[] =>
  scan('f', `url/${pointer}/x\nbefore ${historical} it\ne.g. ${example} sorts${extra}`)

test('faults: a registry that matches holds', () => {
  assert.deepEqual(faults(doc('v1.0.0', 'v0.5.33', 'v0.10.0'), REG, '1.0.0'), [])
})

test('faults: a pointer left behind at an old release is caught', () => {
  assert.deepEqual(faults(doc('v0.9.9', 'v0.5.33', 'v0.10.0'), REG, '1.0.0'), [
    'pointer not at the current release 1.0.0: f:1 v0.9.9',
  ])
})

test('faults: a historical claim swept along to the current release is caught', () => {
  assert.deepEqual(faults(doc('v1.0.0', 'v1.0.0', 'v0.10.0'), REG, '1.0.0'), [
    'historical moved from its pinned v0.5.33: f:2 v1.0.0',
    'historical equals the current release 1.0.0: f:2 v1.0.0',
  ])
})

test('faults: a historical claim moved to some other wrong value is caught', () => {
  assert.deepEqual(faults(doc('v1.0.0', 'v0.5.40', 'v0.10.0'), REG, '1.0.0'), [
    'historical moved from its pinned v0.5.33: f:2 v0.5.40',
  ])
})

test('faults: a historical claim whose pin is the current release is caught', () => {
  assert.deepEqual(faults(doc('v0.5.33', 'v0.5.33', 'v0.10.0'), REG, '0.5.33'), [
    'historical equals the current release 0.5.33: f:2 v0.5.33',
  ])
})

test('faults: an example with no commit is held like any historical string', () => {
  assert.deepEqual(faults(doc('v1.0.0', 'v0.5.33', 'v1.0.0'), REG, '1.0.0'), [
    'historical moved from its pinned v0.10.0: f:3 v1.0.0',
    'historical equals the current release 1.0.0: f:3 v1.0.0',
  ])
})

test('faults: a version string nobody declared is caught', () => {
  assert.deepEqual(faults(doc('v1.0.0', 'v0.5.33', 'v0.10.0', ' then 2.0.0'), REG, '1.0.0'), [
    'undeclared: f:3 2.0.0 — add it to POINTERS or HISTORICAL',
  ])
})

test('faults: a declaration that matches nothing is caught as stale', () => {
  const stale: Registry = { ...REG, historical: [...REG.historical, { file: 'f', before: 'gone ', value: 'v0.1.0', why: '' }] }
  assert.deepEqual(faults(doc('v1.0.0', 'v0.5.33', 'v0.10.0'), stale, '1.0.0'), [
    'stale declaration, matches nothing: historical f after "gone "',
  ])
})

test('faults: a declaration in another file does not match', () => {
  const elsewhere: Registry = { ...REG, pointers: [{ file: 'g', before: 'url/' }] }
  assert.deepEqual(faults(doc('v1.0.0', 'v0.5.33', 'v0.10.0'), elsewhere, '1.0.0'), [
    'undeclared: f:1 v1.0.0 — add it to POINTERS or HISTORICAL',
    'stale declaration, matches nothing: pointer g after "url/"',
  ])
})

test('faults: one declaration matching two occurrences, or two declarations one occurrence, is caught', () => {
  const twice = scan('f', 'url/v1.0.0\nurl/v1.0.0\nbefore v0.5.33\ne.g. v0.10.0')
  assert.deepEqual(faults(twice, REG, '1.0.0'), ['declaration matches 2 occurrences: pointer f after "url/"'])

  const overlapping: Registry = { ...REG, pointers: [...REG.pointers, { file: 'f', before: '/' }] }
  assert.deepEqual(faults(doc('v1.0.0', 'v0.5.33', 'v0.10.0'), overlapping, '1.0.0'), [
    'ambiguous: f:1 v1.0.0 matches pointer f after "url/"; pointer f after "/"',
  ])
})
