/**
 * Conformance checking, graded rather than pass/fail.
 *
 * A binary suite would force every outcome into "supported" or "broken", and the honest
 * answer for most of them is neither: the mechanism is designed, sometimes documented,
 * and not yet witnessed. Grading by evidence keeps that distinction visible instead of
 * letting a reasoned claim inherit the credibility of a tested one.
 *
 * The suite's job is therefore to check claims against fixtures:
 *
 *   claimed `observed`  -> a real recording must exist, or the claim is downgraded
 *   claimed weaker      -> report it; a fixture found is a prompt to upgrade the claim
 *   claimed unsupported -> no fixture may exist
 *
 * It never upgrades a claim on its own. Finding evidence produces a recommendation,
 * because deciding that a fixture really demonstrates an outcome is a judgement about
 * the fixture, not a property of the file's existence.
 *
 * A recommendation that has been considered and turned down is recorded on the claim as a
 * declined upgrade, pinned to the fixture it was decided against (#338). Declined ones are
 * reported apart from live ones, so the live count means what it says. A different fixture
 * is a live recommendation again -- the decision on file was about another recording -- and
 * a decline with nothing left to decline is a failure until it is removed.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { AdapterCapabilities } from '../contract/session.ts'
import type { EvidenceLevel, Outcome } from '../contract/outcome.ts'
import { OUTCOMES } from '../contract/outcome.ts'
import { codexHome, codexHomeProblem } from '../deployment/codexHome.ts'
import { classify, evidence, emptyTranscriptState } from '../outcomes/classify.ts'
import { parseCodex } from '../transcript/parse.ts'

const ROOT = join(import.meta.dirname, '..', '..')
const JOURNAL = join(ROOT, 'spikes', 'hooks', 'journal', 'hook-journal.ndjson')
const RESULTS = join(ROOT, 'spikes', 'hooks', 'results.ndjson')

/** One entry of `AdapterCapabilities.declinedUpgrades`: a recommendation considered and turned down. */
type DeclinedUpgrade = NonNullable<NonNullable<AdapterCapabilities['declinedUpgrades']>[Outcome]>

export interface FixtureEvidence {
  found: boolean
  where?: string | undefined
  /** CLI version that produced the fixture, when the transcript records it. */
  cliVersion?: string | undefined
  /** True when the fixture predates the installed CLI. */
  historical?: boolean | undefined
}

export interface ConformanceRow {
  agent: string
  outcome: Outcome
  claimed: EvidenceLevel
  fixture: FixtureEvidence
  verdict:
    | 'ok'
    | 'unsupported_claim'
    | 'upgrade_available'
    | 'upgrade_declined'
    | 'stale_decline'
    | 'contradiction'
  note?: string | undefined
  /** Present on `upgrade_declined` rows: the decision, carried into the report with its reason. */
  declined?: DeclinedUpgrade | undefined
}

export interface ConformanceReport {
  rows: ConformanceRow[]
  /** `unsupported_claim`, `contradiction` and `stale_decline`: each needs a person to act. */
  failures: ConformanceRow[]
  /** Live `upgrade_available` rows only. A declined one is not a recommendation. */
  recommendations: ConformanceRow[]
  /** `upgrade_declined` rows: considered, turned down, reason attached. */
  declined: ConformanceRow[]
}

/**
 * Version of the installed CLI, so a fixture can be compared against what is actually
 * running. Cached: this shells out.
 */
const versionCache = new Map<string, string>()

export function currentVersion(agent: string): string {
  const hit = versionCache.get(agent)
  if (hit) return hit
  let v = 'unknown'
  try {
    v = execFileSync(agent, ['--version'], { encoding: 'utf8', timeout: 30_000 })
      .trim()
      .split('\n')[0]!
  } catch {
    /* CLI absent or unwilling; unknown compares unequal to everything */
  }
  versionCache.set(agent, v)
  return v
}

/** Compare on the version number alone: "codex-cli 0.146.0" vs "0.146.0". */
export function sameVersion(a: string, b: string): boolean {
  const num = (s: string) => s.match(/\d+\.\d+\.\d+/)?.[0]
  const na = num(a)
  const nb = num(b)
  return na !== undefined && na === nb
}

function readNdjson(path: string): Record<string, any>[] {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .flatMap((l) => {
      try {
        return [JSON.parse(l)]
      } catch {
        return []
      }
    })
}

/**
 * Replay the recorded step-2/3 runs through the classifier and see which outcomes real
 * recordings actually produce. This is the same corpus the classifier was validated
 * against, used here to answer a different question: not "is the rule right" but "did
 * we ever witness this".
 */
function claudeFixtureOutcomes(): Map<Outcome, FixtureEvidence> {
  const byRun = new Map<string, { hooks: string[]; payloads: Record<string, any> }>()
  for (const r of readNdjson(JOURNAL)) {
    if (!r.run_id || r.phase !== 'fired') continue
    const e = byRun.get(r.run_id) ?? { hooks: [], payloads: {} }
    e.hooks.push(r.event)
    try {
      e.payloads[r.event] = JSON.parse(r.body ?? '{}')
    } catch {
      /* older records may lack a body */
    }
    byRun.set(r.run_id, e)
  }

  const found = new Map<Outcome, FixtureEvidence>()
  for (const res of readNdjson(RESULTS)) {
    const h = byRun.get(res.run_id)
    if (!h) continue
    const obs = res.obs ?? {}
    // Runs that did not exercise the scenario they are named for are not evidence.
    if ('saw_prompt' in obs || obs.note) continue

    const got = classify(
      evidence({
        agent: 'claude',
        hooks: h.hooks,
        hookPayloads: h.payloads,
        transcript: emptyTranscriptState(),
        process: {
          alive: res.scenario !== 'sigterm' && res.scenario !== 'sigkill',
          howEnded: obs.ended,
        },
        orchestrator: {
          sentCancel: res.scenario === 'interrupted',
          sentPermissionDecision: res.scenario === 'permission_denied' ? 'deny' : undefined,
          inputIsMediated: true,
        },
      }),
    )
    if (got.state !== 'in_progress' && !found.has(got.state)) {
      // Claude fixtures all come from the currently installed CLI; the journal records
      // the version the run was made against.
      const cliVersion = String(
        Object.values(h.payloads)[0]?.['cli_version'] ?? currentVersion('claude'),
      )
      found.set(got.state, {
        found: true,
        where: `${res.scenario} run ${String(res.run_id).slice(-10)}`,
        cliVersion,
        historical: !sameVersion(cliVersion, currentVersion('claude')),
      })
    }
  }
  return found
}

/**
 * Codex evidence comes from the live fixture run (spikes/codex/runs), falling back to
 * historical rollouts for anything the run did not cover.
 *
 * The distinction is the point of the temporal grade: a 2026-02 rollout proves the record
 * existed in 0.104.0, while a run recorded against the installed CLI proves current
 * behaviour.
 */
function codexFixtureOutcomes(): Map<Outcome, FixtureEvidence> {
  const found = new Map<Outcome, FixtureEvidence>()
  const current = currentVersion('codex')

  // --- live fixtures, current version ---------------------------------------------
  const runsDir = join(ROOT, 'spikes', 'codex', 'runs')
  if (existsSync(runsDir)) {
    for (const name of readdirSync(runsDir).filter((f) => f.endsWith('.json') && f !== 'summary.json')) {
      let obs: any
      try {
        obs = JSON.parse(readFileSync(join(runsDir, name), 'utf8'))
      } catch {
        continue
      }
      const events: string[] = (obs.hooks ?? []).map((h: any) => h.event)
      const aborts: string[] = obs.transcript?.abortReasons ?? []
      const evidence = (where: string): FixtureEvidence => ({
        found: true,
        where,
        cliVersion: current,
        historical: false,
      })

      if (obs.scenario === 'completed' && events.includes('Stop') && !found.has('completed')) {
        found.set('completed', evidence(`Stop + task_complete in ${name}`))
      }
      // A run only evidences cancellation if it actually aborted -- the first attempt
      // finished before the interrupt landed and recorded task_complete instead.
      if (obs.scenario === 'cancelled' && aborts.length > 0 && !found.has('cancelled')) {
        found.set('cancelled', evidence(`turn_aborted=${aborts[0]} in ${name}`))
      }
      // Refusal needs BOTH the permission event and the abort: turn_aborted alone is
      // indistinguishable from a user cancellation.
      if (
        obs.scenario === 'permission_deny' &&
        events.includes('PermissionRequest') &&
        aborts.length > 0 &&
        !found.has('permission_refused')
      ) {
        found.set('permission_refused', evidence(`PermissionRequest + turn_aborted in ${name}`))
      }
      // Death is evidenced by the ABSENCE of any terminal record alongside a killed
      // process, so this asserts what is missing rather than what is present.
      if (
        obs.scenario === 'process_exit' &&
        !events.includes('Stop') &&
        !events.includes('SessionEnd') &&
        aborts.length === 0 &&
        !(obs.transcript?.eventTypes ?? {})['task_complete'] &&
        !found.has('process_exited')
      ) {
        found.set('process_exited', evidence(`no terminal record after SIGTERM in ${name}`))
      }
    }
  }

  // --- historical rollouts, for anything the live run did not cover -----------------
  // A directory Codex refuses holds no evidence, and another one's is not evidence about it (#602).
  if (codexHomeProblem()) return found
  const root = join(codexHome(), 'sessions')
  if (!existsSync(root)) return found

  const files: string[] = []
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) files.push(p)
    }
  }
  walk(root)
  files.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)

  for (const f of files) {
    if (found.has('completed') && found.has('cancelled')) break
    const records = readFileSync(f, 'utf8')
      .split('\n')
      .filter((l) => l.trim())
      .flatMap((l) => {
        try {
          return [JSON.parse(l)]
        } catch {
          return []
        }
      })
    const meta = records.find((r) => r.type === 'session_meta')
    const cliVersion = String(meta?.payload?.cli_version ?? 'unknown')
    const historical = !sameVersion(cliVersion, current)
    for (const t of parseCodex(records).turns) {
      if (t.state === 'completed' && !found.has('completed')) {
        found.set('completed', {
          found: true,
          where: `task_complete in ${f.split('/').pop()}`,
          cliVersion,
          historical,
        })
      }
      if (t.state === 'cancelled' && !found.has('cancelled')) {
        found.set('cancelled', {
          found: true,
          where: `turn_aborted in ${f.split('/').pop()}`,
          cliVersion,
          historical,
        })
      }
    }
  }
  return found
}

/**
 * OpenCode evidence, from the recorded stdout of `run --format json`.
 *
 * Simpler than the other two by a wide margin, and the simplicity is the finding rather
 * than a gap: there is no journal to correlate and no transcript to reconcile, because the
 * agent states its own terminal condition in the stream. A `step_finish` carrying
 * `reason: "stop"` IS the completion record; every intermediate step carries
 * `reason: "tool-calls"` instead, which is why keying on `stop` finds the last step rather
 * than all of them. (Kept from the run-per-turn docblock removed in #339, which was the only
 * record of the discriminator this reader depends on.)
 *
 * Only `completed` can be witnessed this way today. The other outcomes need a run that was
 * killed, timed out or lost, and none has been captured -- so they stay claimed at
 * `reasoned_but_unverified` and this function reports nothing for them, which is what keeps
 * the claim honest.
 */
function openCodeFixtureOutcomes(): Map<Outcome, FixtureEvidence> {
  const found = new Map<Outcome, FixtureEvidence>()
  const dir = join(ROOT, 'spikes', 'opencode', 'fixtures')
  if (!existsSync(dir)) return found

  for (const file of readdirSync(dir).filter((f) => f.endsWith('.ndjson'))) {
    for (const line of readFileSync(join(dir, file), 'utf8').split('\n')) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('{')) continue
      let record: { type?: string; part?: { reason?: string } }
      try {
        record = JSON.parse(trimmed)
      } catch {
        continue
      }
      if (record.type === 'step_finish' && record.part?.reason === 'stop') {
        found.set('completed', {
          found: true,
          where: `step_finish reason=stop in ${file}`,
          cliVersion: OPENCODE_FIXTURE_VERSION,
          historical: false,
        })
      }
    }
  }
  return found
}

/**
 * The OpenCode the fixtures were recorded against.
 *
 * Hardcoded rather than probed. `opencode --version` reports whatever is installed now,
 * which says nothing about what produced a file on disk -- and a fixture silently
 * re-attributed to a newer CLI is exactly the false reassurance `historical` exists to
 * prevent.
 */
const OPENCODE_FIXTURE_VERSION = '1.18.15'

/**
 * Kimi evidence, from a recorded `--output-format stream-json` run.
 *
 * The witness for `completed` is an assistant message carrying no tool calls -- the model
 * finishing rather than continuing. Weaker than OpenCode's announced `reason: "stop"`, which
 * is why the capability records confidence `inferred`; the fixture proves the outcome is
 * producible and parsed, not that the agent declared it.
 */
function kimiFixtureOutcomes(): Map<Outcome, FixtureEvidence> {
  const found = new Map<Outcome, FixtureEvidence>()
  const dir = join(ROOT, 'spikes', 'kimi', 'fixtures')
  if (!existsSync(dir)) return found
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.ndjson'))) {
    for (const line of readFileSync(join(dir, file), 'utf8').split('\n')) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('{')) continue
      let record: { role?: string; tool_calls?: unknown[] }
      try {
        record = JSON.parse(trimmed)
      } catch {
        continue
      }
      if (record.role === 'assistant' && (record.tool_calls ?? []).length === 0) {
        found.set('completed', {
          found: true,
          where: `terminal assistant message in ${file}`,
          cliVersion: KIMI_FIXTURE_VERSION,
          historical: false,
        })
      }
    }
  }
  return found
}

/** The Kimi the fixtures were recorded against. Hardcoded, for the reason above. */
const KIMI_FIXTURE_VERSION = '1.49.0'

/**
 * Outcomes captured as a hand-recorded fixture rather than derived from a transcript corpus.
 *
 * Some outcomes leave nothing in a transcript to find. `transport_lost` means the adapter
 * stopped observing, so by construction there is no record of it in the file it stopped
 * reading -- the evidence is the VERDICT the adapter produced, which is what these hold.
 */
function recordedFixtures(agent: string): Map<Outcome, FixtureEvidence> {
  const found = new Map<Outcome, FixtureEvidence>()
  // Each agent's evidence lives beside the rest of its evidence. `spikes/hooks/fixtures` is
  // the pty adapters' corpus; the headless ones have their own directories.
  const dirs = [join(ROOT, 'spikes', 'hooks', 'fixtures'), join(ROOT, 'spikes', agent, 'fixtures')]
  for (const dir of dirs) {
  if (!existsSync(dir)) continue
  for (const file of readdirSync(dir).filter((f) => f.startsWith(`${agent}-`) && f.endsWith('.json'))) {
    try {
      const rec = JSON.parse(readFileSync(join(dir, file), 'utf8')) as {
        cliVersion?: string
        turn?: { state?: string }
      }
      const state = rec.turn?.state
      if (!state) continue
      found.set(state as Outcome, {
        found: true,
        where: `${state} captured in ${file}`,
        cliVersion: rec.cliVersion,
        historical: false,
      })
    } catch {
      // A malformed fixture is not evidence. Silence here is right: the suite's job is to
      // report what IS supported, and an unreadable file supports nothing.
    }
  }
  }
  return found
}

export function fixtureOutcomesFor(agent: string): Map<Outcome, FixtureEvidence> {
  if (agent === 'claude') return new Map([...claudeFixtureOutcomes(), ...recordedFixtures('claude')])
  if (agent === 'codex') return new Map([...codexFixtureOutcomes(), ...recordedFixtures('codex')])
  if (agent === 'opencode') {
    return new Map([...openCodeFixtureOutcomes(), ...recordedFixtures('opencode')])
  }
  if (agent === 'kimi') return new Map([...kimiFixtureOutcomes(), ...recordedFixtures('kimi')])
  return new Map()
}

export function checkAdapter(caps: AdapterCapabilities): ConformanceRow[] {
  const fixtures = fixtureOutcomesFor(caps.agent)
  const rows: ConformanceRow[] = []

  for (const outcome of OUTCOMES) {
    const claimed = caps.outcomes[outcome]
    const fixture: FixtureEvidence = fixtures.get(outcome) ?? { found: false }
    const witnessed = fixture.found

    let verdict: ConformanceRow['verdict'] = 'ok'
    let note: string | undefined

    if (claimed === 'observed' && !witnessed) {
      verdict = 'unsupported_claim'
      note = 'claimed observed, but no recording produces this outcome'
    } else if (claimed === 'observed' && fixture.historical) {
      // The distinction the temporal grade exists for: a fixture from an older CLI
      // proves the record and the parser shape existed, not that the installed version
      // still emits it under the same circumstances.
      verdict = 'unsupported_claim'
      note =
        `claimed observed, but the only fixture is from ${fixture.cliVersion} ` +
        `and ${caps.agent} is now ${currentVersion(caps.agent)}; claim observed_historically`
    } else if (claimed === 'observed_historically' && !witnessed) {
      verdict = 'unsupported_claim'
      note = 'claimed observed_historically, but no recording produces this outcome'
    } else if (claimed === 'observed_historically' && witnessed && !fixture.historical) {
      verdict = 'upgrade_available'
      note = 'the fixture matches the installed CLI; consider claiming observed'
    } else if (claimed === 'unsupported' && witnessed) {
      verdict = 'contradiction'
      note = 'claimed unsupported, yet a recording produces it'
    } else if (
      claimed !== 'observed' &&
      claimed !== 'observed_historically' &&
      claimed !== 'unsupported' &&
      witnessed
    ) {
      verdict = 'upgrade_available'
      note = fixture.historical
        ? 'a recording from an older CLI produces this; consider observed_historically'
        : 'a recording produces this; review the fixture and consider claiming observed'
    }

    const declined = caps.declinedUpgrades?.[outcome]
    let row: ConformanceRow = { agent: caps.agent, outcome, claimed, fixture, verdict, note }
    if (declined) row = applyDecline(row, declined)
    rows.push(row)
  }
  return rows
}

/**
 * A decline is a judgement about ONE recording. It covers the row only while the suite would
 * otherwise recommend upgrading on exactly that recording.
 *
 * A different recording is a live recommendation again: the decision on file was not about
 * it, so it fires normally, with the older decline named in the note so whoever decides next
 * knows one exists. A decline with nothing left to decline -- no fixture any more, or a claim
 * already upgraded past it -- is stale, and fails until it is removed. When the row is
 * already failing for its own reasons that failure is kept and the stale decline is noted
 * beside it, so the count is right and neither problem hides the other.
 */
function applyDecline(row: ConformanceRow, declined: DeclinedUpgrade): ConformanceRow {
  if (row.verdict === 'upgrade_available') {
    if (row.fixture.where === declined.fixture) {
      return {
        ...row,
        verdict: 'upgrade_declined',
        note: 'a recording produces this; the upgrade was considered and declined (reason below)',
        declined,
      }
    }
    return {
      ...row,
      note:
        `${row.note}; an earlier decline is pinned to "${declined.fixture}", ` +
        `not to this recording, and does not cover it`,
    }
  }
  const why = !row.fixture.found
    ? `the decline was made against "${declined.fixture}" but no recording produces ` +
      `this outcome now; remove the decline`
    : `the decline was made against "${declined.fixture}" but the claim is ` +
      `${row.claimed} and there is nothing to decline; remove the decline`
  if (row.verdict === 'unsupported_claim' || row.verdict === 'contradiction') {
    return { ...row, note: `${row.note}; also a stale decline: ${why}` }
  }
  return { ...row, verdict: 'stale_decline', note: `stale decline: ${why}` }
}

export function runConformance(all: AdapterCapabilities[]): ConformanceReport {
  const rows = all.flatMap(checkAdapter)
  return {
    rows,
    failures: rows.filter(
      (r) =>
        r.verdict === 'unsupported_claim' ||
        r.verdict === 'contradiction' ||
        r.verdict === 'stale_decline',
    ),
    recommendations: rows.filter((r) => r.verdict === 'upgrade_available'),
    declined: rows.filter((r) => r.verdict === 'upgrade_declined'),
  }
}

/** Wrap prose at a column, preserving the indent on every line. Reasons are paragraphs. */
export function wrapIndented(text: string, indent: string, width = 96): string[] {
  const lines: string[] = []
  let line = indent
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (line.length > indent.length && line.length + 1 + word.length > width) {
      lines.push(line)
      line = indent
    }
    line += (line.length > indent.length ? ' ' : '') + word
  }
  if (line.length > indent.length) lines.push(line)
  return lines
}

export function formatReport(report: ConformanceReport): string {
  const lines: string[] = []
  const pad = (s: string, n: number) => s.padEnd(n)
  lines.push(
    `${pad('agent', 8)} ${pad('outcome', 22)} ${pad('claimed', 32)} ${pad('verdict', 20)} fixture`,
  )
  for (const r of report.rows) {
    const fx = r.fixture.where
      ? `${r.fixture.where}${r.fixture.historical ? `  [from ${r.fixture.cliVersion}]` : ''}`
      : '-'
    lines.push(
      `${pad(r.agent, 8)} ${pad(r.outcome, 22)} ${pad(r.claimed, 32)} ${pad(r.verdict, 20)} ${fx}`,
    )
    if (r.note) lines.push(`${' '.repeat(8)} -> ${r.note}`)
  }
  lines.push('')
  lines.push(`${report.rows.length} claims, ${report.failures.length} failing`)
  // Always printed, zero included: the point of #338 is that this number means something,
  // and a line that appears only when non-zero cannot be read as "nothing is waiting".
  lines.push(`${report.recommendations.length} claim(s) could be upgraded:`)
  for (const r of report.recommendations) {
    lines.push(`  ${r.agent}/${r.outcome}: ${r.fixture.where}`)
  }
  if (report.declined.length) {
    lines.push(`${report.declined.length} upgrade(s) considered and declined:`)
    for (const r of report.declined) {
      lines.push(`  ${r.agent}/${r.outcome}: ${r.fixture.where}`)
      lines.push(...wrapIndented(r.declined!.why, '    '))
    }
  }
  return lines.join('\n')
}
