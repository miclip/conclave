/**
 * `--check-timeout` on both real front-ends, observed at the process boundary (#448).
 *
 * The relay could always be given a check time limit; no invocation could reach it. So nothing
 * here reads source or stops at an options object: both commands are driven through `main(...)`
 * with two seats and a merge, and what is asserted is the limit the merged tree's check was
 * actually run under. Waiting out 600 s to prove a default is not a test anybody runs, and a
 * flag that is parsed and dropped looks the same at every earlier point.
 *
 *   node --test src/relay/checkTimeoutCli.test.ts
 */

import { strict as assert } from 'node:assert'
import childProcess, { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { FLAG_SURFACE, main } from '../../bin/conclave.ts'
import { parseCheckTimeout } from '../config/cliFlags.ts'
import type { RunReport } from './report.ts'
import { formatSession, formatSessionJson } from '../workspace/sessionView.ts'
import { readSession } from '../workspace/sessionRecord.ts'
import { GROUP_RUNNER_HELPER, type GroupRequest } from '../process/groupRunner.ts'
import { AgentRegistry } from '../registry/registry.ts'
import { NO_DEADLINE_CLOCKS } from '../registry/types.ts'
import { FakeRotationSession } from '../rotation/fakeSession.ts'
import { tempDir } from '../testkit/tempDir.ts'
import { waitFor } from '../testkit/waitFor.ts'
import { endAfterRunEnded } from '../testkit/afterRun.ts'

const FRONTS = ['relay', 'session'] as const

function tempRepo(t: TestContext): string {
  const dir = tempDir(t, 'conclave-checktimeout')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
  git('init', '--quiet')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  writeFileSync(join(dir, '.gitignore'), '.conclave/\n*.log\n')
  writeFileSync(join(dir, 'README.md'), '# hello')
  git('add', '.')
  git('commit', '-m', 'init', '--quiet')
  return dir
}

/** An advisor with one instruction to give, and seats that write a file so there IS a merge. */
function registryOf(created: string[], seats: FakeRotationSession[] = [], handoff = 'DONE'): AgentRegistry {
  const registry = new AgentRegistry()
  for (const agent of ['fake-lead', 'fake-impl']) {
    registry.register({
      id: agent,
      displayName: agent,
      capabilities: {
        agent,
        readinessSignal: 'unknown',
        turnKeySource: 'prompt_id',
        outcomes: {
          completed: 'observed',
          cancelled: 'reasoned_but_unverified',
          permission_refused: 'reasoned_but_unverified',
          process_exited: 'reasoned_but_unverified',
          timed_out: 'reasoned_but_unverified',
          transport_lost: 'reasoned_but_unverified',
          unknown_abnormal_end: 'reasoned_but_unverified',
        },
      },
      deadlines: NO_DEADLINE_CLOCKS,
      launch: { command: agent, baseArgs: [] },
      async create(resolved, ctx) {
        created.push(resolved.spec.id)
        if (agent === 'fake-lead') {
          return new FakeRotationSession('lead-1', agent, ['Do the thing.', handoff, 'DONE', 'DONE'])
        }
        const given = seats.shift()
        if (given) return given
        const seat = new FakeRotationSession(resolved.spec.id, agent, ['ack', 'Did it.', 'NONE', 'NONE'])
        seat.onSend = () => writeFileSync(join(ctx.cwd, `${resolved.spec.id}.txt`), 'work\n')
        return seat
      },
    })
  }
  return registry
}

interface Ran {
  repo: string
  code: number
  text: string
  /** stdout alone: under `--json`, the document and nothing else. */
  out: string
  created: string[]
  /** The limit handed to the runner for every run of exactly `check`, in order. */
  timeouts: unknown[]
}

async function run(
  t: TestContext,
  front: 'relay' | 'session',
  check: string,
  flags: readonly string[],
  /** One seat made of these sessions in turn, with a console typed at by `drive`. */
  rotating?: { seats: FakeRotationSession[]; handoff: string; drive: (input: PassThrough, text: () => string) => Promise<void> },
): Promise<Ran> {
  const repo = tempRepo(t)
  const created: string[] = []
  const said: string[] = []
  const out: string[] = []
  const timeouts: unknown[] = []
  const input = new PassThrough()
  const before = process.cwd()
  const [log, error, spawnSync] = [console.log, console.error, childProcess.spawnSync]
  // Recorded and passed through, so the check really runs under the limit being reported.
  childProcess.spawnSync = ((...args: unknown[]) => {
    if ((args[1] as unknown[] | undefined)?.[0] === GROUP_RUNNER_HELPER) {
      const request = JSON.parse((args[2] as { input: string }).input) as GroupRequest
      if (request.command === check) timeouts.push(request.timeoutMs)
    }
    return (spawnSync as (...a: unknown[]) => unknown)(...args)
  }) as typeof spawnSync
  syncBuiltinESMExports()
  console.error = (...a: unknown[]) => void said.push(a.map(String).join(' '))
  console.log = (...a: unknown[]) => {
    out.push(a.map(String).join(' '))
    said.push(out.at(-1)!)
  }
  try {
    process.chdir(repo)
    const running = main(
      [front, 'do some work', '--advisor', 'fake-lead', '--implementers', rotating ? 'fake-impl' : 'fake-impl,fake-impl',
        '--rounds', '3', '--checks', check, ...flags],
      {
        registry: registryOf(created, rotating?.seats, rotating?.handoff),
        input,
        output: new Writable({ write: (c, _e, cb) => (said.push(String(c)), cb()) }),
        installLaunch: () => ({ kind: 'first', build: 'test', recorded: true }),
      },
    )
    // The input is ended after the run's own ending, never before (#472); `drive` types into it
    // meanwhile exactly as it always did.
    const [code] = await Promise.all([
      endAfterRunEnded(running, input, { text: () => said.join('\n'), dir: repo }),
      rotating?.drive(input, () => said.join('\n')),
    ])
    return { repo, code, text: said.join('\n'), out: out.join('\n'), created, timeouts }
  } finally {
    process.chdir(before)
    console.log = log
    console.error = error
    childProcess.spawnSync = spawnSync
    syncBuiltinESMExports()
  }
}

/** Every `check:` line a launch or a plan printed, colour and column padding removed. */
function checkLines(text: string): string[] {
  return text
    .replace(/\x1b\[[0-9;]*m/g, '')
    .split('\n')
    .map((l) => l.trim().replace(/\s+/g, ' '))
    .filter((l) => l.startsWith('check:'))
}

/** What `conclave status` says about the finished run, in both of its forms. */
function reportedInStatus(repo: string, expected: unknown, prose: string): void {
  const ids = readdirSync(join(repo, '.conclave', 'sessions'))
  assert.equal(ids.length, 1)
  const s = readSession(repo, ids[0]!)!
  const doc = JSON.parse(formatSessionJson(s)) as { participants: { role: string; rotation?: { checkTimeout: unknown } }[] }
  const seats = doc.participants.filter((p) => p.role === 'implementer')
  assert.equal(seats.length, 2)
  for (const p of seats) assert.deepEqual(p.rotation?.checkTimeout, expected)
  assert.deepEqual(checkLines(formatSession(s, Date.now())), [`check: ${prose}`, `check: ${prose}`])
}

test('--check-timeout is on exactly the commands that take --checks', () => {
  for (const [name, surface] of Object.entries(FLAG_SURFACE)) {
    assert.equal(surface.valued.includes('check-timeout'), surface.valued.includes('checks'), name)
  }
})

for (const front of FRONTS) {
  test(`${front}: without --check-timeout a check gets 600 seconds`, { timeout: 60_000 }, async (t) => {
    const r = await run(t, front, 'exit 0', [])
    assert.equal(r.code, 0, r.text)
    assert.ok(r.timeouts.length > 0, 'the merged tree was never checked, so this proves nothing')
    assert.deepEqual([...new Set(r.timeouts)], [600_000])
    // The bound REPORTED is the bound the check was just seen to run under.
    assert.deepEqual(checkLines(r.text), ['check: --check-timeout unset — 600s per check'])
    reportedInStatus(r.repo, { configuredMs: null, effectiveMs: 600_000 }, '--check-timeout unset — 600s per check')
  })

  test(`${front}: --check-timeout reaches the check, in milliseconds`, { timeout: 60_000 }, async (t) => {
    const r = await run(t, front, 'exit 0', ['--check-timeout', '1200.5'])
    assert.equal(r.code, 0, r.text)
    assert.ok(r.timeouts.length > 0, 'the merged tree was never checked, so this proves nothing')
    assert.deepEqual([...new Set(r.timeouts)], [1_200_500])
    assert.deepEqual(checkLines(r.text), ['check: --check-timeout 1200.5s — 1200.5s per check'])
    reportedInStatus(r.repo, { configuredMs: 1_200_500, effectiveMs: 1_200_500 }, '--check-timeout 1200.5s — 1200.5s per check')
  })

  test(`${front}: a check that outlives --check-timeout is stopped and the run is not a success`, { timeout: 60_000 }, async (t) => {
    const r = await run(t, front, 'echo started >> check.log; sleep 5; echo finished >> check.log', [
      '--check-timeout',
      '0.5',
    ])
    assert.match(r.text, /ended: integration_failed/)
    assert.equal(r.code, 1, r.text)
    // The limit typed is the limit the failure names. Unwrapped: the console breaks long lines.
    assert.match(r.text.replace(/\s+/g, ' '), /timed out: killed at its 500 ms time limit/)
    const ran = readFileSync(join(r.repo, 'check.log'), 'utf8')
    assert.match(ran, /started/)
    assert.doesNotMatch(ran, /finished/, 'the check ran to completion, so the limit was not applied')
  })

  test(`${front}: --dry-run states the check limit once, configured or default`, { timeout: 60_000 }, async (t) => {
    for (const [flags, expected] of [
      [[], 'check: --check-timeout unset — 600s per check'],
      [['--check-timeout', '1200'], 'check: --check-timeout 1200s — 1200s per check'],
    ] as const) {
      const r = await run(t, front, 'exit 0', [...flags, '--dry-run'])
      assert.equal(r.code, 0, r.text)
      assert.deepEqual(r.created, [], 'a dry run must start nothing')
      assert.deepEqual(checkLines(r.text), [expected])
    }
  })

  test(`${front}: a limit with no checks says it bounds nothing`, { timeout: 60_000 }, async (t) => {
    const r = await run(t, front, '', ['--check-timeout', '1200', '--dry-run'])
    assert.equal(r.code, 0, r.text)
    assert.deepEqual(checkLines(r.text), ['check: --check-timeout 1200s — no checks to bound'])
  })

  test(`${front}: an unusable --check-timeout is refused before anything starts`, { timeout: 60_000 }, async (t) => {
    for (const bad of ['0', '-5', 'abc', '10s', '', ' ', 'NaN', 'Infinity', '1e999', '1e300']) {
      const r = await run(t, front, 'exit 0', ['--check-timeout', bad])
      assert.equal(r.code, 1, `"${bad}" was accepted`)
      assert.match(r.text, /--check-timeout needs a positive, finite number of seconds/, `"${bad}"`)
      assert.deepEqual(r.created, [], `"${bad}" started a participant`)
      assert.ok(!existsSync(join(r.repo, '.conclave')), `"${bad}" left something in the project`)
    }
  })
}

for (const [flags, expected] of [
  [[], { configuredMs: null, effectiveMs: 600_000 }],
  [['--check-timeout', '1200.5'], { configuredMs: 1_200_500, effectiveMs: 1_200_500 }],
] as const) {
  for (const check of ['exit 0', '']) {
    const name = `${flags.join(' ') || 'no limit typed'}, ${check ? 'with checks' : 'without checks'}`
    test(`relay --json reports the check limit its dry run promised: ${name}`, { timeout: 60_000 }, async (t) => {
      const plan = await run(t, 'relay', check, [...flags, '--json', '--dry-run'])
      const real = await run(t, 'relay', check, [...flags, '--json'])
      assert.equal(plan.code, 0, plan.text)
      assert.equal(real.code, 0, real.text)
      const report = JSON.parse(real.out) as RunReport
      assert.deepEqual(report.checkTimeout, JSON.parse(plan.out).checkTimeout)
      // Named as well as compared, so the two cannot agree by both losing the field.
      assert.deepEqual(report.checkTimeout, expected)
      // And the limit reported is the one the checks ran under, when there were any.
      assert.deepEqual([...new Set(real.timeouts)], check ? [expected.effectiveMs] : [])
    })
  }
}

test('a report written before checkTimeout existed is still a RunReport of the same schema', { timeout: 60_000 }, async (t) => {
  const r = await run(t, 'relay', 'exit 0', ['--json'])
  const { checkTimeout, ...rest } = JSON.parse(r.out) as RunReport
  assert.ok(checkTimeout, 'a current report carries the field, so removing it makes an older one')
  // The assignment is half the test, and `npm run typecheck` is what runs it: it stops compiling
  // if the field becomes required, which would tell a reader that every report on disk has it.
  const older: RunReport = rest
  assert.equal(older.checkTimeout, undefined)
  // Literal, not REPORT_SCHEMA: older reports say 1, and an additive field must not change that.
  assert.equal(older.schema, 1)
})

for (const [flags, ms] of [
  [[], 600_000],
  [['--check-timeout', '1200'], 1_200_000],
] as const) {
  test(`a rotation's checks get ${ms} ms when ${flags.join(' ') || 'no limit'} was typed`, { timeout: 60_000 }, async (t) => {
    // One seat, so there is no merge and every spawn of the check belongs to the rotation.
    const old = new FakeRotationSession('old', 'fake-impl', ['ack', 'Did it.', 'And again.'])
    old.compactOnTurn = 1
    const r = await run(t, 'session', 'exit 0', flags, {
      seats: [old, new FakeRotationSession('fresh', 'fake-impl', Array(3).fill('CHECK 1: exit 0\n\nIt matches.'))],
      handoff: '## BRIEF\nKeep going.\n\n## STATE\nHalf done.\n\n## NEXT\nFinish it.\n',
      drive: async (input, text) => {
        await waitFor(() => /paused rotation_candidate/.test(text()), { within: 20_000, describe: 'the pause' })
        input.write('/rotate\n')
        await waitFor(() => /rotated into|rolled back/.test(text()), {
          within: 20_000,
          describe: 'the rotation to finish',
        })
        input.write('/abort\n')
      },
    })
    // Twice: recorded at handoff, then reproduced by the replacement. One would leave half unproved.
    assert.equal(r.timeouts.length, 2, r.text)
    assert.deepEqual([...new Set(r.timeouts)], [ms])
  })
}

test('the limit is always a whole number of milliseconds, and never zero', () => {
  // The runner reads 0 as no limit at all.
  assert.deepEqual(parseCheckTimeout('600'), { ms: 600_000 })
  assert.deepEqual(parseCheckTimeout('1.1'), { ms: 1100 })
  assert.deepEqual(parseCheckTimeout('0.0015'), { ms: 2 })
  assert.deepEqual(parseCheckTimeout('0.0001'), { ms: 1 })
})
