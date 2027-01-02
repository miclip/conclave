/**
 * Which bytes `installedBundle` hands back, over install trees built here.
 *
 * Every guard that checks a claim against "the installed CLI" trusts this lookup to have found
 * the release PATH runs. Reading another release that is also on disk passes or fails those
 * guards on a program nobody is running, and looks exactly like a correct answer, so each tree
 * below holds more than one candidate and gives each its own bytes.
 *
 *   node --test src/registry/installedBundle.test.ts
 */

import { strict as assert } from 'node:assert'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { tempDir } from '../testkit/tempDir.ts'
import { installedBundle, MIN_BUNDLE_BYTES } from './installedBundle.ts'

const SHIM = '#!/bin/sh\nexec something-else "$@"\n'

/** Bytes big enough to be a program, and distinguishable from every other program here. */
function program(mark: string): Buffer {
  return Buffer.alloc(MIN_BUNDLE_BYTES, mark)
}

function executable(path: string, bytes: Buffer | string): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, bytes, { mode: 0o755 })
  return path
}

/** `installedBundle(command)` with PATH holding only a `command` linked to `target`. */
function lookup(root: string, command: string, target: string): ReturnType<typeof installedBundle> {
  const bin = join(root, 'bin')
  mkdirSync(bin)
  symlinkSync(target, join(bin, command))
  const saved = process.env.PATH
  process.env.PATH = bin
  try {
    return installedBundle(command)
  } finally {
    if (saved === undefined) delete process.env.PATH
    else process.env.PATH = saved
  }
}

/** The found file and the one character its bytes are made of, which is short enough to diff. */
function summary(found: ReturnType<typeof installedBundle>): { at: string; mark: string } | { why: string } {
  if ('why' in found) return found
  return { at: found.at, mark: found.bytes.every((b) => b === found.bytes[0]) ? String.fromCharCode(found.bytes[0]!) : 'mixed' }
}

/** The native installer's `versions` directory, with a bundle for each release and its link. */
function claudeReleases(t: TestContext, releases: Readonly<Record<string, string>>) {
  const root = tempDir(t, 'installed-bundle')
  const versions = join(root, 'share', 'claude', 'versions')
  const at: Record<string, string> = {}
  for (const [version, mark] of Object.entries(releases)) {
    const inside = join('bundles', `${version}@2e91923ba1d1.d4fece9a`, 'claude.app', 'Contents', 'MacOS', 'claude')
    at[version] = executable(join(versions, inside), program(mark))
    symlinkSync(inside, join(versions, version))
  }
  return { root, versions, at }
}

const launcherReason = (real: string): string =>
  `${real} is ${SHIM.length} bytes, so it launches Claude Code rather than being it, and nothing here says which release it launches`

test('#619 the active Claude bundle is read, not an older or newer one beside it', (t) => {
  const { root, versions, at } = claudeReleases(t, { '3.4.4': 'o', '3.4.5': 'a', '3.5.0': 'n' })
  assert.deepEqual(summary(lookup(root, 'claude', join(versions, '3.4.5'))), { at: at['3.4.5'], mark: 'a' })
})

test('#619 an active plain-file Claude is read, not a bundle beside it', (t) => {
  const { root, versions } = claudeReleases(t, { '3.4.4': 'o', '3.5.0': 'n' })
  const active = executable(join(versions, '3.4.5'), program('a'))
  assert.deepEqual(summary(lookup(root, 'claude', active)), { at: active, mark: 'a' })
})

test('#619 a small active Claude is a reason, never the bytes of an inactive release', (t) => {
  const { root, versions } = claudeReleases(t, { '3.4.4': 'o', '3.5.0': 'n' })
  const active = executable(join(versions, '3.4.5'), SHIM)
  assert.deepEqual(summary(lookup(root, 'claude', active)), { why: launcherReason(active) })
})

test('#619 a small Claude inside a package is a reason too, whatever that package contains', (t) => {
  const root = tempDir(t, 'installed-bundle')
  const pkg = join(root, 'project')
  executable(join(pkg, 'package.json'), '{}')
  executable(join(pkg, 'vendor', 'claude'), program('n'))
  const shim = executable(join(pkg, 'scripts', 'claude'), SHIM)
  assert.deepEqual(summary(lookup(root, 'claude', shim)), { why: launcherReason(shim) })
})

test('the npm Codex launcher still leads to the platform binary its own package ships', (t) => {
  const root = tempDir(t, 'installed-bundle')
  const modules = join(root, 'lib', 'node_modules')
  const pkg = join(modules, '@openai', 'codex')
  executable(join(pkg, 'package.json'), '{}')
  const launcher = executable(join(pkg, 'bin', 'codex.js'), SHIM)
  const platform = executable(
    join(pkg, 'node_modules', '@openai', 'codex-darwin-arm64', 'vendor', 'aarch64-apple-darwin', 'bin', 'codex'),
    program('a'),
  )
  executable(join(modules, '@other', 'codex', 'codex'), program('n'))
  assert.deepEqual(summary(lookup(root, 'codex', launcher)), { at: platform, mark: 'a' })
})

test('a Codex launcher with no platform binary beneath its package says so', (t) => {
  const root = tempDir(t, 'installed-bundle')
  const pkg = join(root, 'lib', 'node_modules', '@openai', 'codex')
  executable(join(pkg, 'package.json'), '{}')
  const launcher = executable(join(pkg, 'bin', 'codex.js'), SHIM)
  assert.deepEqual(summary(lookup(root, 'codex', launcher)), {
    why: `${launcher} is a shim and no bundle was found beneath its package`,
  })
})
