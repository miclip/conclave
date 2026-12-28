/**
 * What a release rewrites, and nothing else (#423).
 *
 *   node src/contract/versionBump.ts <from> <to>     # in the repository being released
 *
 * `scripts/release.sh` used to `sed s/<current>/<next>/g` across `README.md` and
 * `scripts/install.sh`, so every string that happened to equal the current version moved with
 * the release. That included a historical claim ("before v0.5.33") which equalled the current
 * version only because the previous fourteen releases had swept it along. Now a release moves
 * the declared POINTERS and the two manifests' own version fields, and refuses rather than
 * guessing when one of them is not where it is declared to be.
 *
 * `VERSION_POINTERS` is also the pointer list `versionStrings.test.ts` checks the documents
 * against, so what a release moves and what the guard calls a pointer are the same list.
 */

import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface PointerDeclaration {
  file: string
  /** The text immediately before the version string, which is written with a leading `v`. */
  before: string
}

/** Must equal `package.json`'s version, and are what a release moves. */
export const VERSION_POINTERS: readonly PointerDeclaration[] = [
  { file: 'README.md', before: 'https://raw.githubusercontent.com/miclip/conclave/' },
  { file: 'scripts/install.sh', before: 'https://raw.githubusercontent.com/miclip/conclave/' },
  { file: 'scripts/install.sh', before: '~/.local/share/conclave-releases/' },
]

const count = (text: string, needle: string): number => text.split(needle).length - 1

/**
 * The new contents of every file the release changes, or the reasons it cannot be done. Nothing
 * is returned to write unless every change applies, so a failed bump leaves the tree as it was.
 */
export function planBump(
  read: (file: string) => string | undefined,
  from: string,
  to: string,
  pointers: readonly PointerDeclaration[] = VERSION_POINTERS,
): { files: Map<string, string>; problems: string[] } {
  const files = new Map<string, string>()
  const problems: string[] = []
  const current = (file: string): string | undefined => files.get(file) ?? read(file)

  const pkg = current('package.json')
  if (pkg === undefined) problems.push('package.json is missing')
  else {
    const json = JSON.parse(pkg)
    if (json.version !== from) problems.push(`package.json is at ${json.version}, not ${from}`)
    json.version = to
    files.set('package.json', JSON.stringify(json, null, 2) + (pkg.endsWith('\n') ? '\n' : ''))
  }

  const lock = current('package-lock.json')
  if (lock === undefined) problems.push('package-lock.json is missing')
  else {
    const json = JSON.parse(lock)
    const root = json.packages?.['']
    if (json.version !== from) problems.push(`package-lock.json is at ${json.version}, not ${from}`)
    if (root?.version !== from) problems.push(`package-lock.json packages[""] is at ${root?.version}, not ${from}`)
    json.version = to
    if (root) root.version = to
    files.set('package-lock.json', JSON.stringify(json, null, 2) + (lock.endsWith('\n') ? '\n' : ''))
  }

  for (const p of pointers) {
    const text = current(p.file)
    if (text === undefined) {
      problems.push(`${p.file} is missing`)
      continue
    }
    const old = `${p.before}v${from}`
    const found = count(text, old)
    if (found !== 1) {
      problems.push(`${p.file}: expected the pointer ${JSON.stringify(old)} once, found it ${found} times`)
      continue
    }
    files.set(p.file, text.replace(old, `${p.before}v${to}`))
  }

  return problems.length > 0 ? { files: new Map(), problems } : { files, problems }
}

/**
 * NOT `import.meta.main`: Node added it in v24.2.0, `engines` says >=24.0.0 and CI runs 24.0.2,
 * where it is `undefined` and the bump would exit 0 having rewritten nothing. Same test as
 * `invokedDirectly` in `bin/conclave.ts`.
 */
function invokedDirectly(): boolean {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (invokedDirectly()) {
  const [from, to] = process.argv.slice(2)
  if (!from || !to) {
    console.error('usage: node src/contract/versionBump.ts <from> <to>')
    process.exit(2)
  }
  const cwd = process.cwd()
  const read = (file: string) => (existsSync(join(cwd, file)) ? readFileSync(join(cwd, file), 'utf8') : undefined)
  const { files, problems } = planBump(read, from, to)
  if (problems.length > 0) {
    for (const p of problems) console.error(`release: ${p}`)
    console.error('release: nothing was rewritten')
    process.exit(1)
  }
  for (const [file, text] of files) writeFileSync(join(cwd, file), text)
}
