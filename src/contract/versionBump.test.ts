/**
 * `planBump` refuses rather than guessing, and refuses whole (#423).
 *
 * The release tests prove a real cut moves only the pointers. They do not reach these two
 * properties: both survived mutation with every release test green.
 */

import { strict as assert } from 'node:assert'
import test from 'node:test'
import { planBump, type PointerDeclaration } from './versionBump.ts'

const POINTERS: readonly PointerDeclaration[] = [
  { file: 'a.md', before: 'url/' },
  { file: 'b.sh', before: 'dir/' },
]

const manifests = (version: string): Record<string, string> => ({
  'package.json': JSON.stringify({ version }, null, 2) + '\n',
  'package-lock.json': JSON.stringify({ version, packages: { '': { version } } }, null, 2) + '\n',
})

const reader = (files: Record<string, string>) => (file: string) => files[file]

test('planBump: a valid tree moves every pointer and both manifests', () => {
  const tree = { ...manifests('1.0.0'), 'a.md': 'x url/v1.0.0 y\n', 'b.sh': 'dir/v1.0.0\n' }
  const { files, problems } = planBump(reader(tree), '1.0.0', '1.0.1', POINTERS)
  assert.deepEqual(problems, [])
  assert.equal(files.get('a.md'), 'x url/v1.0.1 y\n')
  assert.equal(files.get('b.sh'), 'dir/v1.0.1\n')
  assert.equal(JSON.parse(files.get('package.json')!).version, '1.0.1')
})

test('planBump: a pointer that appears twice is refused, not bumped once', () => {
  // Bumping the first and accepting would leave the second at the old release, which is the
  // "forgot to move a pointer" bug, or it would move a second string nobody declared.
  const tree = { ...manifests('1.0.0'), 'a.md': 'url/v1.0.0\nurl/v1.0.0\n', 'b.sh': 'dir/v1.0.0\n' }
  const { problems } = planBump(reader(tree), '1.0.0', '1.0.1', POINTERS)
  assert.deepEqual(problems, ['a.md: expected the pointer "url/v1.0.0" once, found it 2 times'])
})

test('planBump: one bad pointer means nothing at all is returned to write', () => {
  // Everything else is valid and would plan cleanly; the bump must still be all or nothing.
  const tree = { ...manifests('1.0.0'), 'a.md': 'url/v0.9.9\n', 'b.sh': 'dir/v1.0.0\n' }
  const { files, problems } = planBump(reader(tree), '1.0.0', '1.0.1', POINTERS)
  assert.deepEqual(problems, ['a.md: expected the pointer "url/v1.0.0" once, found it 0 times'])
  assert.equal(files.size, 0, `nothing to write, but got ${[...files.keys()].join(', ')}`)
})
