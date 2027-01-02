import { dirname, join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
/**
 * Codex hook trust — a configuration/deployment invariant, not lifecycle evidence.
 *
 * Codex gates hooks behind a content-hash trust decision. A registered hook whose
 * `trustStatus` is not `trusted` is loaded, listed, and never executed -- silently, from
 * a driver's point of view. Spike 2 lost a full scenario run to this: hooks were
 * correctly registered, `hooks/list` showed them enabled, and no hook ever fired.
 *
 * Editing hooks.json re-hashes it and re-prompts, so this is not a one-time setup step.
 * Any change to the adapter's own hook wiring invalidates trust on every project that
 * uses it.
 *
 * Nothing here produces or influences turn outcomes. It answers a readiness question --
 * "will this session's hooks actually run" -- and its result must never be folded into
 * an evidence grade. A trusted hook is not evidence that a turn completed.
 */

import { execFileSync, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { legacyInstallRootOf } from '../config/legacyRegistration.ts'
import { sanitizedCopy } from '../process/childenv.ts'
import { PtyProcess, squash } from '../process/pty.ts'
import { codexConfigLabel, codexConfigPath, codexHome } from './codexHome.ts'

/**
 * Substring identifying hooks this project installed, used to tell ours apart from any
 * the user has configured. Kept here so the registry preflight, the installer and the
 * tests cannot drift apart -- they did once, when the sidecar moved off the spike's
 * Python client and the diagnostic silently reported "no matching hooks are loaded".
 *
 * It has moved a second time, and for the same reason it is worth pinning: since #258 the
 * sidecar invokes `conclave hook codex` rather than a path into an install directory, so a
 * match on `src/hooks/client.ts` would now find nothing in a freshly-registered project.
 * That spelling is not gone -- it is what an adapter writes for a RUN's own seat hooks,
 * which stay version-pinned on purpose -- but those are per-run settings the Codex sidecar
 * never carries, so nothing here needs to match both.
 *
 * A sidecar still carrying the old spelling is therefore correctly reported as unmatched:
 * it is a registration from before the upgrade, and `diagnoseHookTrust` names it as such
 * instead of leaving the reader to conclude their sidecar is missing.
 */
export const CONCLAVE_HOOK_MATCH = 'conclave hook'

export type HookTrustStatus = 'managed' | 'untrusted' | 'trusted' | 'modified'

/**
 * Four separate booleans, deliberately not collapsed.
 *
 * `enabled` says nothing about whether a hook is permitted to execute. Codex reports an
 * untrusted hook as loaded AND enabled, and never runs it. A doctor command or panel
 * that renders `enabled` as "working" would reproduce the original silent failure in a
 * nicer UI, which is why `executable` is a distinct field computed here rather than a
 * judgement left to each caller.
 *
 *   loaded      Codex parsed and registered the handler
 *   enabled     not switched off by configuration
 *   trusted     the trust decision covers this handler's current content
 *   executable  loaded && enabled && trusted -- the ONLY one that means "will run"
 *
 * Trust is per *normalised handler definition*, not per sidecar file. So formatting changes are
 * harmless, unrelated handlers do not disturb an existing decision, and a change invalidates
 * only the handler it touched. All three measured against codex-cli 0.153.4.
 *
 * WHAT COUNTS AS THE DEFINITION IS WIDER THAN IT LOOKS, and this sentence used to enumerate it
 * as "(command, type, async, timeout)" — which is where the trap was (#243). `statusMessage`
 * participates too, and the shipped template sets one on all seven hooks. So the single field a
 * maintainer would most confidently read as cosmetic — the text Codex shows while the hook runs
 * — re-invalidates trust on every project when edited, exactly as a changed command would. Read
 * beside "formatting changes are harmless", the old list did not merely omit a field; it
 * licensed the edit.
 *
 * Measured rather than reasoned, on the real sidecar and restored byte-for-byte: reformatting
 * the whole file to 8-space indent changed none of the seven hashes; rewording ONE
 * `statusMessage` changed exactly that handler's hash and no other.
 *
 * So the rule and not the list: the hash covers the handler's SEMANTIC CONTENT as Codex
 * normalises it, INCLUDING fields that look cosmetic. Any content edit to a handler costs a
 * re-trust. The enumeration is deliberately gone — it was arrived at by probing rather than from
 * a published schema, and a list derived that way reads as exhaustive while being a sample.
 * `statusMessage` was found because the template sets it; nothing establishes that it is the
 * last such field.
 *
 * The top-level `description` is NOT hashed — measured the same way — which is why the template
 * can carry a warning about this without invalidating anything.
 */
export interface CodexHookStatus {
  /** Codex's own key for this hook, and what a `hooks.state` entry is keyed by. */
  key?: string | undefined
  eventName: string
  handlerType: string
  source: string
  trustStatus: HookTrustStatus
  loaded: boolean
  enabled: boolean
  trusted: boolean
  executable: boolean
  timeoutSec?: number
  sourcePath?: string
  command?: string
  currentHash?: string
}

/** `managed` is trust conferred by policy rather than by a user decision. */
function isTrusted(status: HookTrustStatus): boolean {
  return status === 'trusted' || status === 'managed'
}

export interface CodexHookReport {
  cwd: string
  hooks: CodexHookStatus[]
  errors: { path: string; message: string }[]
  warnings: string[]
}

/**
 * Read hook configuration as Codex itself sees it, via the app-server `hooks/list` RPC.
 *
 * Reading our own hooks.json would only tell us what we wrote. This reports what was
 * actually loaded -- including silently ignored fields and the trust decision -- and it
 * costs no model tokens, so it can run while an account is rate-limited.
 */
export async function readCodexHooks(cwd: string, timeoutMs = 30_000): Promise<CodexHookReport> {
  // Asked first: a Codex that refuses its directory exits at once, and the RPC below would spend its
  // whole timeout finding that out (#602).
  codexHome()
  const env = sanitizedCopy(process.env as Record<string, string>)
  const proc = spawn('codex', ['app-server'], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] })
  const rl = createInterface({ input: proc.stdout })

  // A spawn that never starts emits an asynchronous 'error' event rather than throwing, and
  // unhandled it takes the whole process down with a stack trace (#270). `kimi.ts` learned this
  // and says so at its own spawn: "spawn opencode ENOENT killed a run outright, with no verdict,
  // no summary and no routing log". This site never did, so a Codex CLI that is not on PATH ends
  // conclave with `Error: spawn codex ENOENT` and eight lines of node internals -- during hook
  // DIAGNOSIS, which is a thing this tool does on the operator's behalf before any work starts.
  //
  // Resolved rather than rejected. Every caller of this already handles a report it could not
  // read, and the diagnosis downstream ("Codex reports no hooks") is one an operator can act on;
  // turning a missing binary into a throw here would put the burden of catching it on each of
  // them instead, which is the same distribution of responsibility `preflightWarnings` argues
  // against for refusals and warnings.
  let spawnFailed: string | undefined
  proc.on('error', (err: NodeJS.ErrnoException) => {
    spawnFailed =
      err.code === 'ENOENT'
        ? 'codex is not on PATH (spawn ENOENT), so its hooks cannot be read here'
        : `codex could not be started: ${err.message}`
    // The INTERFACE, not the stream: destroying `proc.stdout` leaves the reader waiting forever,
    // which is the mistake kimi.ts records having made and repaired.
    rl.close()
    // And settle whatever is already waiting, rather than letting it run out the timeout. A
    // first version checked `spawnFailed` before the first RPC and called that the guard; the
    // event is asynchronous, so the check ran first every time and the real answer arrived
    // `timeoutMs` later. Answering the pending calls here is what makes the failure immediate,
    // and it needs no new plumbing: an `error` field is what every caller already inspects.
    for (const [id, resolve] of pending) {
      pending.delete(id)
      resolve({ id, error: { message: spawnFailed } })
    }
  })

  const pending = new Map<number, (msg: any) => void>()
  rl.on('line', (line) => {
    let msg: any
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    const resolve = pending.get(msg.id)
    if (resolve) {
      pending.delete(msg.id)
      resolve(msg)
    }
  })

  const rpc = (id: number, method: string, params: unknown) =>
    new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`codex app-server: ${method} timed out`))
      }, timeoutMs)
      pending.set(id, (msg) => {
        clearTimeout(timer)
        resolve(msg)
      })
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })

  try {
    await rpc(1, 'initialize', {
      clientInfo: { name: 'conclave', version: '0', title: 'Conclave' },
    })
    // If the event has already fired, answer from it. This is a fast path and NOT the guard --
    // the event is asynchronous and usually arrives after this line. What actually catches a
    // missing binary is the handler settling pending calls, plus the catch below (#270).
    if (spawnFailed !== undefined) {
      return { cwd, hooks: [], errors: [{ path: 'codex', message: spawnFailed }], warnings: [] }
    }
    const res = await rpc(2, 'hooks/list', { cwds: [cwd] })
    if (res.error) throw new Error(`hooks/list failed: ${JSON.stringify(res.error)}`)

    const entry = res.result.data[0] ?? { cwd, hooks: [], errors: [], warnings: [] }
    return {
      cwd: entry.cwd,
      hooks: (entry.hooks ?? []).map((h: any): CodexHookStatus => {
        const trusted = isTrusted(h.trustStatus)
        return {
          eventName: h.eventName,
          handlerType: h.handlerType,
          source: h.source,
          trustStatus: h.trustStatus,
          // It appeared in hooks/list, so Codex parsed and registered it.
          loaded: true,
          enabled: Boolean(h.enabled),
          trusted,
          executable: Boolean(h.enabled) && trusted,
          timeoutSec: h.timeoutSec,
          sourcePath: h.sourcePath,
          command: h.command ?? undefined,
          currentHash: h.currentHash,
          key: h.key,
        }
      }),
      errors: entry.errors ?? [],
      warnings: entry.warnings ?? [],
    }
  } catch (err) {
    // The pre-check above is a fast path, not the guard: `spawnFailed` is set from an
    // ASYNCHRONOUS 'error' event, so on a missing binary the check may run before the event
    // fires and the RPC then spends the whole timeout before throwing. This is where a spawn
    // that never started is actually answered -- and only that: anything else is rethrown,
    // because a `hooks/list` that failed for its own reasons is a different diagnosis and
    // swallowing it here would hide it behind "codex is not on PATH", which would be false.
    if (spawnFailed === undefined) throw err
    return { cwd, hooks: [], errors: [{ path: 'codex', message: spawnFailed }], warnings: [] }
  } finally {
    proc.kill('SIGTERM')
  }
}

/**
 * Where Codex looks for a project's `.codex/hooks.json`, which is not always the project
 * directory itself.
 *
 * Codex resolves project configuration from the repository's main worktree. Render the
 * sidecar into a LINKED worktree and Codex never reads it: `hooks/list` reports whatever
 * the main worktree has -- possibly nothing, possibly another checkout's stale command
 * path -- and the registration that was just written has no effect at all. That failure
 * is invisible from the linked worktree, because the file is right there and looks
 * installed.
 *
 * The command string still points at `conclaveRoot` (see `render`); only the file's
 * location follows the main worktree. So a linked worktree runs Conclave's hook code from
 * a sidecar its sibling owns, which is the honest description of what Codex supports.
 */
export function resolveCodexProjectRoot(checkoutRoot: string): string {
  const dotGit = join(checkoutRoot, '.git')
  // A linked worktree is exactly the case where `.git` is a FILE pointing into the main
  // worktree's admin directory. A normal checkout has a directory, and a non-repository
  // has neither -- both are already their own project root, so do not spawn git to ask.
  if (!existsSync(dotGit) || statSync(dotGit).isDirectory()) return checkoutRoot

  let commonDir: string
  try {
    commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: checkoutRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return checkoutRoot
  }
  if (!commonDir) return checkoutRoot

  const mainRoot = dirname(commonDir)
  // A submodule also has a `.git` file, and its common directory lives under the
  // superproject's `.git/modules/<name>` -- whose parent is not a worktree at all.
  // Requiring the result to look like a checkout keeps that case on the safe path.
  return existsSync(join(mainRoot, '.git')) ? mainRoot : checkoutRoot
}

/** The sidecar file Codex will actually read for a project. */
export function codexSidecarPath(projectRoot: string): string {
  return join(resolveCodexProjectRoot(projectRoot), '.codex', 'hooks.json')
}

export interface TrustDiagnosis {
  ready: boolean
  /** Loaded and enabled, but not permitted to execute. */
  blocked: CodexHookStatus[]
  messages: string[]
}

/**
 * Read at diagnosis time rather than taken from the loaded report: Codex reports the
 * handlers it PARSED, and a sidecar it declined to load contributes nothing to compare
 * against. The file on disk is the only evidence available in exactly the case that needs
 * explaining. Unreadable reads as "not legacy" -- an unproven claim about the file is
 * worse here than the generic advice.
 */
function legacyRootOfSidecar(path: string): string | undefined {
  try {
    return legacyInstallRootOf(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * Turn a report into a launch-time readiness decision.
 *
 * The failure this prevents is the silent one: launching, watching no hooks arrive, and
 * concluding something is wrong with the lifecycle rather than with deployment state.
 * A session whose hooks cannot execute has no turn-completion signal at all, so its
 * lifecycle guarantees are knowingly absent before it starts -- which is a reason to
 * refuse to start it, not to start it and infer badly.
 */
export function diagnoseHookTrust(report: CodexHookReport, matchCommand?: string): TrustDiagnosis {
  const ours = matchCommand
    ? report.hooks.filter((h) => h.command?.includes(matchCommand))
    : report.hooks
  const blocked = ours.filter((h) => !h.executable)
  const messages: string[] = []

  for (const w of report.warnings) messages.push(`config warning: ${w}`)
  for (const e of report.errors) messages.push(`config error in ${e.path}: ${e.message}`)

  for (const h of blocked) {
    // Say all four states out loud. "enabled but not executable" is the whole point,
    // and a summary that omits it invites the reader to assume the hook works.
    //
    // THE REMEDY IS NAMED FIRST, and it is this tool's own (#262). This message used to offer
    // the Codex TUI and hand-editing the user-level `config.toml`, and never mentioned
    // `config install --trust` -- which exists, needs no TUI, and does every hook at once.
    // Read at the moment of failure by someone who will do exactly what it says, that sent
    // operators to quit their session for a terminal, or to paste keys into a GLOBAL config,
    // one paragraph per hook. An agent driving conclave followed it verbatim and interrupted
    // its human every time.
    //
    // `modified` and `untrusted` are told apart, because they are different situations even
    // though one command fixes both. `modified` means a decision was made and then invalidated
    // -- and after a `config install` the thing that invalidated it was conclave, rewriting the
    // handler it had itself registered. Telling that operator they have an untrusted hook
    // invites them to go looking for a decision they never made.
    const why =
      h.trustStatus === 'modified'
        ? `it WAS trusted, against a handler that no longer exists — the recorded hash does not ` +
          `match the handler now registered, which is what \`config install\` does when it rewrites one`
        : `it has never been trusted here`
    messages.push(
      `${h.eventName}: loaded=${h.loaded} enabled=${h.enabled} trusted=${h.trusted} ` +
        `executable=${h.executable} (trustStatus=${h.trustStatus}) — it is registered and ` +
        `enabled but will NOT run: ${why}. Fix all of them with \`conclave config install ` +
        `--trust\`, which records the trust with no TUI. Starting a session does it too. ` +
        `Only if both fail is there anything to do by hand: the Codex TUI, or ` +
        `[hooks.state."${h.sourcePath}:${snakeEvent(h.eventName)}:0:0"] in ${codexConfigLabel()}.`,
    )
  }
  if (ours.length === 0) {
    // Codex reports an untrusted DIRECTORY as an empty hook list: no error, no warning,
    // no hint that a decision is outstanding. Saying "check the sidecar file format" sent
    // the reader to inspect a file that is almost never the problem — and cannot be, when
    // the file is one this tool rendered moments earlier. Distinguish the two causes by
    // the only evidence available, which is whether the sidecar is there at all.
    const sidecar = codexSidecarPath(report.cwd)
    // A third cause, and the one an upgrade produces: the sidecar is present, parsed and
    // possibly trusted, but it was written by a Conclave old enough to name an install
    // directory in its command (#258). Nothing matches, and both messages below would then
    // be wrong -- one sends the reader to re-trust a directory that is already trusted, the
    // other says a file they are looking at is not there.
    const legacyRoot = existsSync(sidecar) ? legacyRootOfSidecar(sidecar) : undefined
    messages.push(
      legacyRoot
        ? `the Codex sidecar at ${sidecar} was written by an older Conclave and runs ` +
            `${legacyRoot}, which is one release rather than the installation. Its handlers ` +
            `are not this Conclave's, so none matched. Run \`conclave config install\` in ` +
            `${report.cwd} to replace it, then trust the new handlers once.`
        : existsSync(sidecar)
          ? `Codex loaded no hooks from ${sidecar}, which it reports the same way whether ` +
              `the sidecar is missing or the DIRECTORY is untrusted. The file is present, so ` +
              `this is the directory: run \`codex\` once in ${report.cwd} and accept the ` +
              `prompts — it asks about the directory first, then about the hooks.`
          : `no Codex sidecar at ${sidecar}; run \`conclave config install\` in ${report.cwd}`,
    )
  }

  return { ready: blocked.length === 0 && ours.length > 0, blocked, messages }
}

/** Launch precondition. Throws rather than starting a session with no lifecycle signal. */
export async function assertCodexHooksExecutable(cwd: string, matchCommand: string): Promise<void> {
  const diagnosis = diagnoseHookTrust(await readCodexHooks(cwd), matchCommand)
  if (diagnosis.ready) return
  throw new Error(
    `codex hooks are not executable in ${cwd}; refusing to start a session with no ` +
      `turn-completion signal.\n  ${diagnosis.messages.join('\n  ')}`,
  )
}

/**
 * Record Codex's two trust decisions directly, instead of driving a TUI to make them.
 *
 * Codex gates on two separate things and both live in the user's global config:
 *
 *   [projects."<cwd>"]                     trust_level  — may hooks load here at all
 *   [hooks.state."<key>"]                  trusted_hash — may THIS handler execute
 *
 * The second is unreachable until the first is granted: an untrusted directory reports an
 * empty hook list, so there are no keys or hashes to record. That is why this seeds the
 * directory, re-reads, and only then seeds the handlers — the same two passes the TUI
 * needs, for the same reason.
 *
 * OPT-IN, and it stays that way. This writes a file Conclave does not own, granting
 * command execution in a directory. `trustCodexHooks` remains the default because it goes
 * through the prompts Codex itself shows; this exists because those prompts require a
 * terminal, and every new project needing one is the largest obstacle to starting.
 *
 * Idempotent: an entry that already carries the right value is left alone, and the caller
 * is told exactly which lines were added.
 */
/**
 * What Codex has recorded about a directory, or undefined if it has never been asked.
 *
 * The check that was missing. `trustCodexHooks` returns `{prompted, askedAboutDirectory}`,
 * which says a prompt APPEARED and never what was DECIDED -- so a keystroke that lands on
 * the wrong option is indistinguishable from one that lands on the right one, until hook
 * trust fails a minute later and the message blames a directory that is now recorded as
 * decided. The docstring on `trustCodexHooks` already establishes that `prompted` is not
 * evidence a decision was recorded; the same scepticism was never applied to the directory.
 *
 * Reported from another project on 0.147.0, where a run left `trust_level = "untrusted"`
 * behind and then refused to start. Reading the file is cheap and settles it.
 */
export function recordedTrustLevel(cwd: string): string | undefined {
  const path = codexConfigPath()
  if (!existsSync(path)) return undefined
  const real = (() => {
    try {
      return realpathSync(cwd)
    } catch {
      return cwd
    }
  })()
  const escaped = real.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const m = new RegExp(`\\[projects\\."${escaped}"\\]\\s*\\n\\s*trust_level\\s*=\\s*"([^"]*)"`).exec(
    readFileSync(path, 'utf8'),
  )
  return m?.[1]
}

export async function seedCodexTrust(cwd: string): Promise<{ added: string[]; ready: boolean }> {
  // Throws before anything is written when `CODEX_HOME` names a directory Codex would refuse. The
  // `mkdirSync` below is for a default `~/.codex` that is not there yet, and never makes that one.
  const path = codexConfigPath()
  const added: string[] = []

  const read = () => (existsSync(path) ? readFileSync(path, 'utf8') : '')
  const upsert = (header: string, body: string): void => {
    const text = read()
    const escaped = header.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const existing = new RegExp(`${escaped}\\n${body.split(' = ')[0]} = "[^"]*"`)
    if (existing.test(text)) {
      const wanted = `${header}\n${body}`
      if (text.includes(wanted)) return
      writeFileSync(path, text.replace(existing, wanted))
    } else {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, `${text.replace(/\n*$/, '')}\n\n${header}\n${body}\n`)
    }
    added.push(header)
  }

  // The directory first. Realpath'd, because Codex records the resolved path and a symlink
  // would produce an entry that never matches.
  const real = existsSync(cwd) ? realpathSync(cwd) : cwd
  upsert(`[projects."${real}"]`, 'trust_level = "trusted"')

  // Now the handlers, which only appear once the directory is trusted.
  const report = await readCodexHooks(cwd)
  for (const h of report.hooks) {
    if (!h.key || !h.currentHash) continue
    upsert(`[hooks.state."${h.key}"]`, `trusted_hash = "${h.currentHash}"`)
  }

  const after = diagnoseHookTrust(await readCodexHooks(cwd), CONCLAVE_HOOK_MATCH)
  return { added, ready: after.ready }
}

/**
 * Answer the "Hooks need review" interstitial once, selecting "Trust all and continue".
 *
 * Bootstrap only -- not part of the transport, and it costs no model tokens. Codex
 * persists the decision to the USER-level config.toml, in `CODEX_HOME` or ~/.codex, as
 * `[hooks.state."<file>:<event>:<group>:<index>"] trusted_hash`, so this mutates global
 * state even though the hooks themselves are project-local.
 */
async function trustCodexHooksOnce(
  cwd: string,
  opts: { timeoutMs?: number } = {},
): Promise<{ prompted: boolean; askedAboutDirectory: boolean }> {
  const timeoutMs = opts.timeoutMs ?? 45_000
  const pty = await PtyProcess.spawn({
    file: 'codex',
    args: ['-c', 'check_for_update_on_startup=false', '-c', 'disable_paste_burst=true'],
    cwd,
    env: sanitizedCopy(process.env as Record<string, string>),
  })

  try {
    // A directory Codex has not seen before is asked about FIRST, and the hook review
    // prompt only follows once it is answered. Skipping this leaves the helper waiting
    // for a prompt that will never appear -- which is how a project the caller just
    // created silently fails to get trusted at all.
    const askedAboutDirectory = await pty.waitForOutput(
      (all) => squash(all).includes('Doyoutrustthecontentsofthisdirectory'),
      8_000,
    )
    if (askedAboutDirectory) {
      await new Promise((r) => setTimeout(r, 600))
      pty.write('1') // "Yes, continue"
      await new Promise((r) => setTimeout(r, 400))
      pty.write('\r')
      await new Promise((r) => setTimeout(r, 1200))
    }

    const prompted = await pty.waitForOutput(
      (all) => squash(all).includes('Hooksneedreview'),
      timeoutMs,
    )
    if (prompted) {
      await new Promise((r) => setTimeout(r, 1000))
      pty.write('2') // "Trust all and continue"
      await new Promise((r) => setTimeout(r, 500))
      pty.write('\r')
      await pty.waitQuiet(1500, 20_000)
      await new Promise((r) => setTimeout(r, 1500))
    }
    return { prompted, askedAboutDirectory }
  } finally {
    await pty.terminate()
  }
}

/**
 * Trust a project's directory AND its hooks, which takes TWO launches, not one.
 *
 * Codex will not load project hooks from a directory it has not been told to trust. So
 * the launch that answers the directory question cannot also answer the hook review: at
 * the moment that launch is running, the hooks do not exist as far as Codex is concerned.
 * The hook prompt string can still appear in that first launch's output, so `prompted`
 * is not evidence the decision was recorded -- measured on a fresh project, launch one
 * reported `prompted: true` and wrote ZERO `hooks.state` entries, and launch two wrote
 * all five.
 *
 * Relaunching is therefore keyed on `askedAboutDirectory`: if this launch had to answer
 * the directory question, the hooks were invisible to it and a second pass is required.
 * A project whose directory was already trusted needs one launch, and a fully trusted one
 * exits without prompting at all.
 */
export async function trustCodexHooks(
  cwd: string,
  opts: { timeoutMs?: number } = {},
): Promise<{ prompted: boolean; askedAboutDirectory: boolean; launches: number }> {
  let prompted = false
  let askedAboutDirectory = false
  let launches = 0

  // Two at most: the directory can only be untrusted once.
  for (let i = 0; i < 2; i++) {
    launches++
    const r = await trustCodexHooksOnce(cwd, opts)
    prompted ||= r.prompted
    askedAboutDirectory ||= r.askedAboutDirectory
    if (!r.askedAboutDirectory) break
  }

  return { prompted, askedAboutDirectory, launches }
}

/**
 * Wait until Codex reports our hooks as executable, because it records trust when it
 * EXITS.
 *
 * The write lands after the pty is gone, so a diagnosis run immediately after trusting
 * reads the old state and concludes the trust did not take. That is not a theoretical
 * race: it is what made a freshly trusted project refuse at the registry preflight and
 * then start fine on the next attempt, which is the worst possible presentation -- it
 * looks like flakiness in the session rather than a settled fact about Codex.
 */
export async function waitForCodexHooksExecutable(
  cwd: string,
  matchCommand: string,
  timeoutMs = 15_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const diagnosis = diagnoseHookTrust(await readCodexHooks(cwd), matchCommand)
    if (diagnosis.ready) return true
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, 1_000))
  }
}

/**
 * The event name as Codex writes it in `hooks.state` keys: snake_case, not lowercased.
 *
 * The remedy in `diagnoseHookTrust` used to print `sessionstart`, and Codex writes
 * `session_start` — so it named an entry that could never match. Verified against all five
 * entries Codex itself wrote for a trusted checkout.
 */
export function snakeEvent(eventName: string): string {
  return eventName.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
}
