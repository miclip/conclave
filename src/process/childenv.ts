/**
 * Adapter invariant: a child agent CLI never inherits this process's environment.
 *
 * Ported from spikes/common/childenv.py. Spawning from inside an agent session leaks the
 * parent's session markers, and Claude Code responds to CLAUDE_CODE_CHILD_SESSION by silently
 * disabling transcript persistence -- writing no session file at all. Since the transcript IS
 * the adapter's recovery and audit path, an inherited environment is silent data loss that
 * surfaces much later looking like a parser bug.
 *
 * THAT IS MODE-DEPENDENT, and the mode it holds in is the one this adapter drives (#238).
 * Measured on 2.1.261, twice each:
 *
 *   interactive pty (`entrypoint: cli`)   set -> NO transcript written.  unset -> written.
 *   `claude --print` (`entrypoint: sdk-cli`)  set -> written.  unset -> written.
 *
 * Said explicitly because the easy way to check this claim is `--print`, where it is FALSE --
 * and a reader who checks it that way concludes the guard is obsolete and removes something
 * that is preventing silent data loss in the mode that matters. The turn ran in every case, so
 * what is suppressed is persistence, not the child.
 *
 * The variable is not vestigial: it appears 20 times in the installed 2.1.263 bundle, and
 * `childenvClaims.test.ts` checks that against the binary rather than restating it here. Plain
 * `grep` on the bundle finds nothing -- it is a Mach-O executable -- which is a trap worth
 * knowing for anyone re-checking this by hand.
 *
 * The environment is constructed, never inherited. There is deliberately no default
 * that reaches for process.env behind the caller's back.
 */

import { anchorClaudeConfigDir } from '../deployment/claudeConfigDir.ts'
import { anchorCodexHome } from '../deployment/codexHome.ts'

export const PARENT_AGENT_PREFIXES = [
  'CLAUDE',
  'CODEX',
  'ANTHROPIC_',
  'OPENAI_',
  'CURSOR_',
  'AIDER_',
  'COPILOT_',
] as const

export const PARENT_AGENT_EXACT = new Set(['AI_AGENT', 'AGENT_SESSION_ID', 'CI'])

/**
 * Credentials, which are the operator's and must reach the child (#268).
 *
 * THE PREFIX LIST CANNOT TELL TWO DIFFERENT THINGS APART. What the invariant above is about is
 * SESSION MARKERS -- state describing the parent's own session, of which
 * `CLAUDE_CODE_CHILD_SESSION` is the one with teeth, silently disabling transcript persistence
 * in exactly the mode this adapter drives. A credential is not that. It says who the operator
 * is, not that a session is already in progress, and a child that does not get one cannot work
 * at all.
 *
 * `CLAUDE_CODE_OAUTH_TOKEN` starts with `CLAUDE`, so the prefix test dropped it. On a
 * workstation that is invisible: the CLI falls back to keychain credentials and nobody notices.
 * A CI runner has no keychain, so the token in the environment is the ONLY credential, and the
 * seat comes up at a login prompt and spends its whole turn there -- observed as a 12m01s turn
 * ending `timed_out` with both seats reporting `Not logged in · Please run /login`.
 *
 * EXACT MATCHES ONLY, and checked before the prefixes. A prefix here would re-open the hole in
 * the other direction: `CLAUDE_CODE_` covers the session marker as readily as the token.
 *
 * Each name is verified present in the installed bundle rather than assumed, the same way
 * `childenvClaims.test.ts` checks the marker itself. Measured on 2.1.267: OAUTH_TOKEN 61
 * occurrences, ANTHROPIC_API_KEY 74, ANTHROPIC_AUTH_TOKEN 38, ANTHROPIC_BASE_URL 56.
 *
 * `ANTHROPIC_BASE_URL` is not a credential and is here deliberately: it is where the credential
 * is valid. An operator behind a gateway who passes a token without it sends that token to the
 * wrong endpoint, which fails in a way that looks like a bad token rather than a missing URL.
 *
 * NO CODEX OR OPENAI CREDENTIAL NAMES. Not because a Codex seat does not need one, but because the
 * installed `codex` is a JS shim that launches a native binary elsewhere, so the same check
 * that verified the four above returns nothing for it. Adding names on the strength of what
 * they are probably called is how an allowlist comes to contain a variable nothing reads --
 * and this one is a hole in a security boundary, so it holds only what has been shown to exist.
 */
export const AUTH_PASSTHROUGH = new Set([
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
])

/**
 * Where the operator keeps an agent's configuration, which a child must be told (#602, #617).
 *
 * `CODEX_HOME` is a choice and not a session marker. Stripped with the rest of the `CODEX` prefix, it
 * left every Codex seat on `~/.codex` whatever the operator had set. Passed on, a seat uses the
 * chosen directory's login, config, hooks and trust. `CLAUDE_CONFIG_DIR` is the same thing for Claude.
 *
 * Every child built here receives both, whichever agent it is. A seat that does not read one may still
 * start the program that does, or a nested conclave, and it has to mean the same directory there.
 *
 * A relative value is made absolute in the child's copy, because the child may run elsewhere and
 * the agent would resolve it there. Under the CLI it already is, and this changes nothing; a caller
 * that never went through `main` gets the directory `codexHome` or `claudeDirs` resolves for it.
 *
 * Exact names only, for the reason given above, and separate from `AUTH_PASSTHROUGH` because that
 * list is credentials, and is checked against the Claude binary, which never mentions `CODEX_HOME`.
 */
export const DIRECTORY_PASSTHROUGH = new Set(['CODEX_HOME', 'CLAUDE_CONFIG_DIR'])

/** Not agent markers, but they change how a TUI renders or whether it colours output. */
export const TERMINAL_NOISE = new Set([
  'NO_COLOR',
  'FORCE_COLOR',
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  'COLORTERM',
  'TERM_SESSION_ID',
  'ITERM_SESSION_ID',
])

/**
 * Observed leaking from a Claude Code parent on 2026-08-05 (claude 2.1.222). Recorded so
 * a toolchain bump that renames them shows up as a diff rather than a mystery.
 */
export const KNOWN_PARENT_AGENT_VARS = [
  'CLAUDECODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_BRIDGE_SESSION_ID',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_ENABLE_TELEMETRY',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  'AI_AGENT',
] as const

/**
 * The ones whose leakage is destructive rather than merely untidy.
 *
 * Read by `assertClean`, so the failure says which it was. Every parent-agent variable is
 * stripped and any leak is a bug, but these two facts are not the same size: an inherited
 * CLAUDE_CODE_ENTRYPOINT is untidy, and an inherited CLAUDE_CODE_CHILD_SESSION means the run
 * that just started is writing no transcript at all -- which is the adapter's recovery and
 * audit path, and which fails much later looking like a parser bug.
 *
 * It was a bare exported constant that nothing read (#238): dead code asserting a fact, which
 * is the shape that rots without anything failing. It is wired now, and the fact is checked
 * against the installed binary in `childenvClaims.test.ts`.
 */
export const TRANSCRIPT_KILLING_VARS = ['CLAUDE_CODE_CHILD_SESSION'] as const

const ALLOWLIST_EXACT = new Set([
  'PATH', 'HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TZ',
  'LANG', 'LC_ALL', 'LC_CTYPE',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'no_proxy',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
])

const ALLOWLIST_PREFIXES = ['ORCH_'] as const

export type Env = Record<string, string>

export function isParentAgentVar(name: string): boolean {
  // BEFORE the prefixes, or the test below would drop a credential on its way past (#268), or the
  // operator's choice of directory (#602, #617).
  if (AUTH_PASSTHROUGH.has(name) || DIRECTORY_PASSTHROUGH.has(name)) return false
  return PARENT_AGENT_PREFIXES.some((p) => name.startsWith(p)) || PARENT_AGENT_EXACT.has(name)
}

export interface Discovery {
  present: string[]
  known: string[]
  /** Matches the parent-agent pattern but is not in KNOWN_PARENT_AGENT_VARS. */
  novel: string[]
}

export function discoverParentAgentVars(env: Env = process.env as Env): Discovery {
  const present = Object.keys(env).filter(isParentAgentVar).sort()
  const known = new Set<string>(KNOWN_PARENT_AGENT_VARS)
  return {
    present,
    known: present.filter((n) => known.has(n)),
    novel: present.filter((n) => !known.has(n)),
  }
}

export interface BuildOptions {
  extra?: Env
  rows?: number
  cols?: number
}

function terminalDefaults(rows: number, cols: number): Env {
  return { TERM: 'xterm-256color', COLUMNS: String(cols), LINES: String(rows) }
}

/**
 * Fail loudly rather than let a leak through.
 *
 * If this throws, the child would have run with a parent's markers. For most of them that is
 * an attribution problem; for `TRANSCRIPT_KILLING_VARS` it is silent data loss in the pty mode
 * this adapter drives -- see the header -- so the message says which kind was caught rather
 * than leaving that to be looked up.
 */
function assertClean(env: Env): Env {
  const leaked = Object.keys(env).filter(isParentAgentVar).sort()
  if (leaked.length > 0) {
    const destructive = leaked.filter((n) => (TRANSCRIPT_KILLING_VARS as readonly string[]).includes(n))
    const why = destructive.length
      ? ` — ${destructive.join(', ')} would have left the child writing no transcript at all in pty mode`
      : ''
    throw new Error(`parent-agent variables leaked into child env: ${leaked.join(', ')}${why}`)
  }
  return env
}

/** Denylist. Permissive: keeps proxies, cert bundles and toolchain shims working. */
export function sanitizedCopy(source: Env = process.env as Env, opts: BuildOptions = {}): Env {
  const { extra, rows = 40, cols = 120 } = opts
  const out: Env = {}
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue
    if (isParentAgentVar(k) || TERMINAL_NOISE.has(k)) continue
    out[k] = v
  }
  Object.assign(out, terminalDefaults(rows, cols), extra ?? {})
  anchorCodexHome(out)
  anchorClaudeConfigDir(out, process.cwd(), extra?.['CLAUDE_CONFIG_DIR'] === undefined ? source : undefined)
  return assertClean(out)
}

/** Allowlist. Strict: use when the child must be reproducible rather than merely working. */
export function allowlistEnv(source: Env = process.env as Env, opts: BuildOptions = {}): Env {
  const { extra, rows = 40, cols = 120 } = opts
  const out: Env = {}
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined || isParentAgentVar(k)) continue
    if (ALLOWLIST_EXACT.has(k) || ALLOWLIST_PREFIXES.some((p) => k.startsWith(p))) out[k] = v
  }
  Object.assign(out, terminalDefaults(rows, cols), extra ?? {})
  anchorCodexHome(out)
  anchorClaudeConfigDir(out, process.cwd(), extra?.['CLAUDE_CONFIG_DIR'] === undefined ? source : undefined)
  return assertClean(out)
}
