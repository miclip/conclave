/**
 * Which directory a Claude seat keeps its settings, skills, transcripts and trust in (#617).
 *
 * ONE ANSWER, taken from the environment the CHILD gets. `childenv.ts` used to strip
 * `CLAUDE_CONFIG_DIR`, so a seat used `~/.claude` whatever the operator had chosen.
 *
 * The rules are Claude's, measured on 2.1.358 and recorded in `docs/design/claude-config-dir.md`.
 * They are not Codex's (`codexHome.ts`), and three differences matter here:
 *
 *   missing                 Claude creates it, so it is not refused
 *   `link/..`               resolved as text, not through the link
 *   explicit `~/.claude`    NOT the same as unset: `.claude.json` is then inside it, not beside it
 *
 * A `settings.json` can set the variable too, and it is read after `.claude.json` has been found, so
 * everything moves EXCEPT that file and the trust in it. Where the operator also set the variable, or
 * a seat's own `--settings` does it, that is refused. Where only user settings do it, it works today
 * and goes on working, with a warning.
 *
 * NOT FOLLOWED: managed settings, and a second redirection in the settings of the directory the first
 * one named. A missing directory that Claude will be unable to create is not foreseen either.
 */
import { lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

type Env = Record<string, string | undefined>

/**
 * What a relative value looked like before it was anchored, so a refusal can quote it.
 *
 * Kept per environment OBJECT, and believed only while the value is still the one it was anchored to.
 * Keyed by the value alone, one caller's spelling was quoted to another who had typed it absolute.
 */
const asTyped = new WeakMap<Env, { anchored: string; typed: string }>()

const typedIn = (env: Env): string | undefined => {
  const was = asTyped.get(env)
  return was?.anchored === env['CLAUDE_CONFIG_DIR'] ? was?.typed : undefined
}

/**
 * Make a relative `CLAUDE_CONFIG_DIR` absolute, once, against the directory conclave was invoked from.
 *
 * Claude resolves it against its own working directory, and seats run in several. Called where
 * `anchorCodexHome` is, for the reasons given there. `copiedFrom` is the environment this one took its
 * value from, if it did, so that a child's copy can still say what the operator typed.
 */
export function anchorClaudeConfigDir(env: Env = process.env, cwd: string = process.cwd(), copiedFrom?: Env): void {
  const value = env['CLAUDE_CONFIG_DIR']
  if (value && !isAbsolute(value)) {
    const anchored = `${cwd}/${value}`
    env['CLAUDE_CONFIG_DIR'] = anchored
    asTyped.set(env, { anchored, typed: value })
    return
  }
  const typed = copiedFrom && typedIn(copiedFrom)
  if (value && typed !== undefined) asTyped.set(env, { anchored: value, typed })
  else asTyped.delete(env)
}

export interface ClaudeDirs {
  /** Where settings, skills, transcripts and sessions are. It need not exist yet. */
  configDir: string
  /** The file holding folder trust, as a message should name it. */
  configFile: string
  /** Set when `configFile` is not with the rest, which the operator should hear about. */
  split?: string
}

/**
 * The directories a Claude started with this environment, directory and arguments will use.
 *
 * Throws where Claude would run without its configuration or only half moved, naming the variable, the
 * directories and the file that caused it. Reads each settings file once, and nothing but this one
 * value from it is ever put in a message.
 */
export function claudeDirs(env: Env = process.env, cwd: string = process.cwd(), args: readonly string[] = []): ClaudeDirs {
  const home = env['HOME'] || homedir()
  const at = (value: string) => resolve(cwd, value)
  const named = new Map<string, string | undefined>()
  const namedInFile = (path: string) => {
    if (!named.has(path)) named.set(path, namedIn(readOrNothing(path)))
    return named.get(path)
  }

  const value = env['CLAUDE_CONFIG_DIR']
  const start = value ? at(value) : join(home, '.claude')
  const set = value ? `CLAUDE_CONFIG_DIR is set to ${typedIn(env) ?? value}` : undefined
  if (set) refuseUnusable(start, set, 'unset it to use ~/.claude')

  const configFile = configFileIn(start, set !== undefined)
  let configDir = start
  let split: string | undefined

  const settings = join(start, 'settings.json')
  const user = namedInFile(settings)
  if (user !== undefined && !sameDirectory(at(user), start)) {
    configDir = at(user)
    const there = `${settings} sets CLAUDE_CONFIG_DIR to ${user}`
    if (set) throw new Error(conflict(`${set} (${start})`, there, configDir, configFile, 'Remove one, or make them name the same directory.'))
    refuseUnusable(configDir, there, 'remove it from that file to use ~/.claude')
    split =
      `${there}, and the shell does not set it, so claude is split between two places: folder trust is in ` +
      `${configFile}, and settings, skills and transcripts are in ${configDir}`
  }

  for (const given of settingsArguments(args)) {
    const inline = given.trimStart().startsWith('{')
    const moved = inline ? namedIn(given) : namedInFile(resolve(cwd, given))
    if (moved === undefined || sameDirectory(at(moved), configDir)) continue
    const from = inline ? "the seat's own --settings argument" : `${resolve(cwd, given)}, given to the seat as --settings,`
    throw new Error(
      conflict(`This seat would use ${configDir}`, `${from} sets CLAUDE_CONFIG_DIR to ${moved}`, at(moved), configFile,
        'Set CLAUDE_CONFIG_DIR in the shell instead.'),
    )
  }
  return { configDir, configFile, ...(split === undefined ? {} : { split }) }
}

const conflict = (one: string, other: string, moved: string, configFile: string, fix: string): string =>
  `${one}, but ${other} (${moved}). Claude would move there and leave its folder trust in ${configFile}, ` +
  `so the seat is not started. ${fix}`

function refuseUnusable(dir: string, said: string, otherwise: string): void {
  let wrong: string | undefined
  try {
    const stat = statSync(dir, { throwIfNoEntry: false })
    if (stat?.isDirectory()) return
    if (stat) wrong = `${realpathSync(dir)}, which is not a directory`
    else if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) {
      wrong = `a link (${dir}) to ${readlinkSync(dir)}, which does not exist`
    } else return
  } catch (e) {
    wrong = `${dir}, which cannot be read (${(e as NodeJS.ErrnoException).code})`
  }
  throw new Error(
    `${said}. That is ${wrong}. Claude would run without its settings or save no transcript, so it is ` +
      `not started. Point CLAUDE_CONFIG_DIR at a directory, or ${otherwise}.`,
  )
}

/** Claude uses an older `.config.json`, when it is there and not empty, instead of `.claude.json`. */
function configFileIn(dir: string, chosen: boolean): string {
  const older = join(dir, '.config.json')
  if (readOrNothing(older)) return chosen ? older : '~/.claude/.config.json'
  return chosen ? join(dir, '.claude.json') : '~/.claude.json'
}

/** A file that cannot be read says nothing. Nor does a malformed one, which Claude reports itself. */
function readOrNothing(path: string): string {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return ''
  }
}

/** An empty value leaves the environment's standing, so it names nothing. */
function namedIn(settings: string): string | undefined {
  try {
    const value: unknown = JSON.parse(settings)?.env?.CLAUDE_CONFIG_DIR
    return typeof value === 'string' && value ? value : undefined
  } catch {
    return undefined
  }
}

function* settingsArguments(args: readonly string[]): Generator<string> {
  for (const [i, arg] of args.entries()) {
    if (arg === '--settings' && args[i + 1] !== undefined) yield args[i + 1]!
    else if (arg.startsWith('--settings=')) yield arg.slice('--settings='.length)
  }
}

/** By where they lead, so a link or a trailing slash is not a second directory. */
function sameDirectory(a: string, b: string): boolean {
  const real = (path: string) => {
    try {
      return realpathSync(path)
    } catch {
      return path
    }
  }
  return real(a) === real(b)
}
