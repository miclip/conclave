/**
 * Which directory Codex keeps its config, login, sessions, hooks and trust in (#602).
 *
 * ONE ANSWER, because two agreeing wrong ones looked like a right one. Conclave read and wrote
 * `~/.codex` while `childenv.ts` stripped `CODEX_HOME` from every child, so the two agreed with each
 * other and ignored the directory the operator had chosen. Both now follow it, and the consequence
 * is meant: with `CODEX_HOME` set, a Codex seat uses THAT directory's login, config, hooks and trust.
 *
 * The rules are Codex's, measured on codex-cli 0.180.0 and checked against the installed one by
 * `codexHomeClaims.test.ts`:
 *
 *   unset or empty          `~/.codex`
 *   set                     that directory, symlinks resolved, with or without a config in it
 *   missing, or not a dir   refused. Codex neither creates it nor falls back, so nor does this.
 */
import { realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

type Env = Record<string, string | undefined>

/**
 * Make a relative `CODEX_HOME` absolute, once, against the directory conclave was invoked from.
 *
 * Codex resolves a relative value against its own working directory, and conclave starts children
 * in several: a worktree per seat, for one. Passed on as typed, the value would give each seat a
 * different login, config and trust. This is what a `codex` typed in the same shell would use.
 *
 * Called first thing in `main`, before anything changes directory or creates a worktree, and it
 * writes to the environment so every child inherits the result, checks and git included. Called again
 * on each environment `childenv.ts` builds, for callers that do not go through `main`. An absolute
 * value is left exactly as it is, which is what makes the second call, and a conclave started from a
 * seat, harmless.
 *
 * Concatenated rather than `resolve`d: normalising `link/..` as text gives a different directory
 * from the one the system reaches through the link.
 */
export function anchorCodexHome(env: Env = process.env, cwd: string = process.cwd()): void {
  const value = env['CODEX_HOME']
  if (value && !isAbsolute(value)) env['CODEX_HOME'] = `${cwd}/${value}`
}

/** Why Codex would refuse to start with this `CODEX_HOME`, or undefined when it would not. */
export function codexHomeProblem(env: Env = process.env): string | undefined {
  const value = env['CODEX_HOME']
  if (!value) return undefined
  const stat = statSync(value, { throwIfNoEntry: false })
  if (stat?.isDirectory()) return undefined
  return (
    `CODEX_HOME is set to ${value}, which ${stat ? 'is not a directory' : 'does not exist'}. ` +
    `Codex will not start with it, and no other directory is used in its place. ` +
    `Create it, or point CODEX_HOME at your Codex directory, or unset it to use ~/.codex.`
  )
}

/** The directory Codex uses. Throws, naming `CODEX_HOME` and the path, where Codex would refuse. */
export function codexHome(env: Env = process.env): string {
  const problem = codexHomeProblem(env)
  if (problem) throw new Error(problem)
  const value = env['CODEX_HOME']
  // `.native`, because the other one normalises `link/..` as text before it looks at the link.
  return value ? realpathSync.native(value) : join(homedir(), '.codex')
}

/** The user-level config, where both trust decisions live. It need not exist yet. */
export function codexConfigPath(env: Env = process.env): string {
  return join(codexHome(env), 'config.toml')
}

/** The same file for a message: the familiar spelling by default, the real path when it was chosen. */
export function codexConfigLabel(env: Env = process.env): string {
  return env['CODEX_HOME'] ? codexConfigPath(env) : '~/.codex/config.toml'
}
