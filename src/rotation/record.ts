/**
 * The mechanical half of a handoff.
 *
 * §7a says a replacement proves it can continue rather than saying so. Proof needs
 * something to compare against, and that something cannot be prose: the advisor writes
 * the narrative, but "the tests pass" from a model is a claim, and this file is where the
 * claim gets a checkable counterpart.
 *
 * So the record is captured by the orchestrator, at the moment the old session is
 * quiesced, and re-captured at acceptance. It carries HEAD, the working tree, digests of
 * the files the handoff names, and the exit status of the verification commands. The
 * authority table is the reason for the split — the arbiter owns checkable facts, and
 * neither participant is asked to vouch for these.
 *
 * Divergences are graded rather than boolean. A `required` check whose exit code changed means
 * the repository no longer does what was recorded and the transfer must not proceed. Output
 * that differs while the exit code holds usually means a timing line moved, and treating
 * that as failure would make rotation refuse to work for no reason — so it is reported,
 * caveated, and left to the caller.
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describeStalled, describeUncontained, endingOf, MAX_CHECK_BUFFER, type CheckEnding } from '../process/checkEnding.ts'
import { runInGroup } from '../process/groupRunner.ts'

/**
 * How much a check's reproduction says about the transferred artifact.
 *
 * DECLARED BY THE ORCHESTRATOR, never by a participant. A replacement that classified its
 * own checks would be grading its own transfer, which is the evidence-into-judgement
 * collapse the whole rotation transaction exists to prevent: the point of the arbiter
 * capture is that acceptance rests on something the replacement cannot author.
 *
 *   required       must reproduce. A mismatch rolls the rotation back.
 *   informational  exercises the artifact, but not as a gate. A mismatch is reported and
 *                  the rotation proceeds.
 *   unrelated      does not exercise the transferred artifact at all. Run and recorded for
 *                  the history, and a mismatch says nothing about the transfer.
 *
 * `informational` and `unrelated` behave identically in code and are deliberately still two
 * words, because they license different conclusions. An informational mismatch is a fact
 * about the work that a reader should weigh; an unrelated one is noise, and calling it
 * informational would invite someone to read meaning into it.
 */
export type CheckRelevance = 'required' | 'informational' | 'unrelated'

/**
 * A check as configured: a command, and what its result is allowed to decide.
 *
 * A bare string is `required`, which is what every check was before relevance existed.
 * Silently downgrading an existing configuration would weaken a gate someone was relying on.
 */
export type CheckSpec = string | { command: string; relevance: CheckRelevance }

export function checkCommand(spec: CheckSpec): string {
  return typeof spec === 'string' ? spec : spec.command
}

export function checkRelevance(spec: CheckSpec): CheckRelevance {
  return typeof spec === 'string' ? 'required' : spec.relevance
}

export interface CheckResult {
  command: string
  /** As declared when the check was configured. Carried so acceptance need not re-derive it. */
  relevance: CheckRelevance
  /**
   * The raw status, kept for compatibility. `null` for several different endings, and 0 for a
   * check that handled the timeout's SIGTERM and exited cleanly; `ending` tells them apart.
   */
  exitCode: number | null
  /** Always set by `runCheck`. Absent only on records written before it existed. */
  ending?: CheckEnding
  /** Digest of normalized output. A weak signal on purpose — see `normalize`. */
  outputDigest: string
  /** Kept for the record, never compared: it is expected to differ every run. */
  durationMs: number
}

export interface FileState {
  path: string
  /** `null` means the file was absent, which is itself a fact worth recording. */
  digest: string | null
}

export interface RepoRecord {
  root: string
  head: string | undefined
  branch: string | undefined
  /** `git status --porcelain`, minus Conclave's own bookkeeping. */
  dirty: string[]
  files: FileState[]
  checks: CheckResult[]
  at: number
}

export type DivergenceSeverity =
  /** The recorded state is not reproducible. A transfer must not be accepted on this. */
  | 'blocking'
  /** Real, reported, and not sufficient on its own to refuse — the caller decides. */
  | 'advisory'

export interface Divergence {
  severity: DivergenceSeverity
  kind:
    | 'head_moved'
    | 'file_changed'
    | 'file_appeared'
    | 'file_vanished'
    | 'check_exit_changed'
    | 'check_missing'
    | 'check_output_changed'
    | 'tree_changed'
  detail: string
}

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16)
}

/**
 * Strip what is expected to differ between two runs of the same command.
 *
 * Deliberately conservative. Over-normalizing would let a genuinely different result
 * digest identically, which is the failure this whole file exists to catch; the digest is
 * graded advisory precisely because this cannot be made exact.
 */
function normalize(output: string): string {
  return output
    // ANSI, which both CLIs emit and neither guarantees stable.
    .replace(/\[[0-9;?]*[A-Za-z]/g, '')
    // Durations: `(1234ms)`, `123.45ms`, `duration_ms 12`.
    .replace(/\d+(\.\d+)?\s*ms\b/g, '<ms>')
    .replace(/duration_ms[:\s]+\d+(\.\d+)?/g, 'duration_ms <ms>')
    // Absolute paths, which differ between checkouts and worktrees.
    .replace(/\/[^\s:]*\/(?=[\w.-]+\.[a-z]{2,4}\b)/g, '<path>/')
    // ISO timestamps.
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g, '<time>')
    .trim()
}

function git(root: string, args: string[]): string | undefined {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  if (r.status !== 0) return undefined
  return r.stdout.trim()
}

/** Conclave's own state is not anyone's work, and rotation writes to it. */
const OWN_STATE = '.conclave/'

export interface CaptureOptions {
  root: string
  /** Paths, repo-relative, whose exact content the handoff depends on. */
  files: string[]
  /** Verification commands, run through a shell from `root`. */
  checks: CheckSpec[]
  /** Per-check ceiling. A hung check must not hang the transaction. */
  checkTimeoutMs?: number
}

/** What a check gets when nothing configured a limit. Reported at launch by `checkTimeout.ts`. */
export const DEFAULT_CHECK_TIMEOUT_MS = 600_000

export function runCheck(root: string, spec: CheckSpec, timeoutMs: number): CheckResult {
  const command = checkCommand(spec)
  const started = Date.now()
  const r = runInGroup({ command, cwd: root, timeoutMs, maxBuffer: MAX_CHECK_BUFFER })
  return {
    command,
    relevance: checkRelevance(spec),
    // A signalled or un-launchable command has no exit code, and recording 0 or 1 for it
    // would make an unrunnable check compare equal to a passing or failing one.
    exitCode: r.status,
    ending: endingOf(r, timeoutMs),
    outputDigest: digest(normalize(`${r.stdout}${r.stderr}`)),
    durationMs: Date.now() - started,
  }
}

export function capture(opts: CaptureOptions): RepoRecord {
  const { root } = opts
  const timeout = opts.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS
  return {
    root,
    head: git(root, ['rev-parse', 'HEAD']),
    branch: git(root, ['rev-parse', '--abbrev-ref', 'HEAD']),
    dirty: (git(root, ['status', '--porcelain']) ?? '')
      .split('\n')
      .filter((l) => l.trim())
      .filter((l) => !l.slice(3).startsWith(OWN_STATE)),
    files: opts.files.map((path) => ({
      path,
      digest: existsSync(join(root, path)) ? digest(readFileSync(join(root, path), 'utf8')) : null,
    })),
    checks: opts.checks.map((c) => runCheck(root, c, timeout)),
    at: Date.now(),
  }
}

/**
 * The ending to compare, or `undefined` when the record cannot say what it was.
 *
 * A record written before `ending` existed has only `exitCode`. A number is taken as a completed
 * exit, which is how it was always read, and that is sometimes wrong: a check that handled the
 * timeout's SIGTERM and exited 0 was recorded as 0, and nothing left in the record says it timed
 * out. That evidence cannot be recovered here. `null` was several endings, so it is none of them.
 */
function recordedEnding(c: CheckResult): CheckEnding | undefined {
  if (c.ending) return c.ending
  return c.exitCode === null ? undefined : { kind: 'exited', code: c.exitCode }
}

/**
 * What each recorded command is allowed to decide, as declared at handoff.
 *
 * One command can be configured under two relevances. The strictest declaration wins, because a
 * second, looser mention must not ungate a check that was also asked for as a gate. A record
 * without the field predates it, when every check was `required`.
 */
function recordedRelevance(checks: CheckResult[]): Map<string, CheckRelevance> {
  const strictness: CheckRelevance[] = ['unrelated', 'informational', 'required']
  const out = new Map<string, CheckRelevance>()
  for (const c of checks) {
    const declared = (c.relevance as CheckRelevance | undefined) ?? 'required'
    const held = out.get(c.command)
    if (held === undefined || strictness.indexOf(declared) > strictness.indexOf(held)) out.set(c.command, declared)
  }
  return out
}

function describeEnding(e: CheckEnding | undefined): string {
  switch (e?.kind) {
    case undefined:
      return 'ending unknown'
    case 'exited':
      return `exited ${e.code}`
    case 'timed_out':
      return `timed out at its ${e.limitMs} ms limit`
    case 'signalled':
      return `was killed by ${e.signal}`
    case 'output_overflow':
      return `was stopped for printing more than ${e.limitBytes} bytes`
    case 'not_launched':
      return `could not be launched (${e.message})`
    case 'runner_stalled':
      return describeStalled(e)
    case 'not_contained':
      return `${describeEnding(e.ended)} but ${describeUncontained(e)}`
  }
}

/**
 * What changed between the record and now.
 *
 * Empty means the observed state reproduces the recorded one. Anything `blocking` means
 * it does not, and a transfer accepted over it would be exactly the silent failure §7a's
 * step 6 exists to prevent.
 *
 * A check reproduces only if it ran to completion both times. Two timeouts are not a match: each
 * says the check never answered, so there is no result for the second run to have reproduced.
 *
 * Whether that blocks is the RECORDED relevance's to say, not the observed one's: the handoff is
 * what the transfer is held to. Only `required` blocks; the others are reported, and labelled so
 * a reader can see why they did not.
 */
export function compare(recorded: RepoRecord, observed: RepoRecord): Divergence[] {
  const out: Divergence[] = []

  if (recorded.head !== observed.head) {
    out.push({
      severity: 'blocking',
      kind: 'head_moved',
      detail: `HEAD was ${recorded.head ?? 'unknown'}, is now ${observed.head ?? 'unknown'}`,
    })
  }

  const before = new Map(recorded.files.map((f) => [f.path, f.digest]))
  for (const f of observed.files) {
    if (!before.has(f.path)) continue
    const was = before.get(f.path)!
    if (was === f.digest) continue
    if (was === null) {
      out.push({ severity: 'blocking', kind: 'file_appeared', detail: `${f.path} did not exist when the handoff was recorded` })
    } else if (f.digest === null) {
      out.push({ severity: 'blocking', kind: 'file_vanished', detail: `${f.path} has been removed since the handoff was recorded` })
    } else {
      out.push({ severity: 'blocking', kind: 'file_changed', detail: `${f.path} changed since the handoff was recorded (${was} → ${f.digest})` })
    }
  }

  const dirtyBefore = new Set(recorded.dirty)
  const newlyDirty = observed.dirty.filter((l) => !dirtyBefore.has(l))
  if (newlyDirty.length > 0) {
    // Advisory: a quiesced implementer writes nothing, but the human shares this tree and
    // is entitled to keep working in it. Blocking here would make rotation depend on the
    // operator sitting still.
    out.push({
      severity: 'advisory',
      kind: 'tree_changed',
      detail: `${newlyDirty.length} path(s) not dirty at handoff: ${newlyDirty.map((l) => l.slice(3)).join(', ')}`,
    })
  }

  const checksBefore = new Map(recorded.checks.map((c) => [c.command, c]))
  const relevance = recordedRelevance(recorded.checks)
  const severityOf = (command: string): DivergenceSeverity =>
    relevance.get(command) === 'required' ? 'blocking' : 'advisory'
  const label = (command: string): string =>
    relevance.get(command) === 'required' ? '' : ` [${relevance.get(command)}]`
  for (const c of observed.checks) {
    const was = checksBefore.get(c.command)
    if (!was) continue
    const then = recordedEnding(was)
    const now = recordedEnding(c)
    if (then?.kind !== 'exited' || now?.kind !== 'exited') {
      out.push({
        severity: severityOf(c.command),
        kind: 'check_exit_changed',
        detail: `\`${c.command}\` did not run to completion both times: at handoff, ${describeEnding(then)}; now, ${describeEnding(now)}${label(c.command)}`,
      })
    } else if (then.code !== now.code) {
      out.push({
        severity: severityOf(c.command),
        kind: 'check_exit_changed',
        detail: `\`${c.command}\` exited ${then.code} at handoff, ${now.code} now${label(c.command)}`,
      })
    } else if (was.outputDigest !== c.outputDigest) {
      out.push({
        severity: 'advisory',
        kind: 'check_output_changed',
        detail: `\`${c.command}\` still exits ${now.code} but its output differs; the digest is normalized, not exact${label(c.command)}`,
      })
    }
  }
  for (const command of checksBefore.keys()) {
    if (!observed.checks.some((c) => c.command === command)) {
      out.push({
        severity: severityOf(command),
        kind: 'check_missing',
        detail: `\`${command}\` was recorded but not re-run${label(command)}`,
      })
    }
  }

  return out
}

export function blocking(ds: Divergence[]): Divergence[] {
  return ds.filter((d) => d.severity === 'blocking')
}
