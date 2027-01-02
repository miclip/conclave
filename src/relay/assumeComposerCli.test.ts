/**
 * `--assume-codex-composer` and `--ready-timeout` on both real front-ends, observed where a seat is
 * created (#606).
 *
 * Asserted on ARRIVAL, seat by seat, because a flag that is parsed and dropped looks the same at
 * every earlier point. `--ready-timeout` was one: the console parsed it into an option
 * `SessionOptions` did not have, so only `relay` ever honoured it.
 *
 * The seats are fakes that behave as the Codex adapter does where it matters here: one that was
 * given the option AND met a screen it did not recognise says so in `startupNotices`. What the real
 * adapter does with the option is in `src/adapters/codexBootOverride.test.ts`.
 */
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import test, { type TestContext } from 'node:test'

import { main } from '../../bin/conclave.ts'
import { AgentRegistry } from '../registry/registry.ts'
import { NO_DEADLINE_CLOCKS, type CreateParticipantContext } from '../registry/types.ts'
import { FakeRotationSession } from '../rotation/fakeSession.ts'
import { endAfterRunEnded } from '../testkit/afterRun.ts'
import { tempDir } from '../testkit/tempDir.ts'
import { Relay } from './relay.ts'

const FLAG = '--assume-codex-composer'
const WARNING = 'the screen was assumed to be the composer'
const SEATS = ['advisor', 'implementer', 'implementer-2', 'reviewer']

function tempRepo(t: TestContext): string {
  const dir = tempDir(t, 'conclave-assume')
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
  git('init', '--quiet')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  writeFileSync(join(dir, '.gitignore'), '.conclave/\n')
  writeFileSync(join(dir, 'work.ts'), 'export const answer = 42\n')
  git('add', '.')
  git('commit', '-m', 'init', '--quiet')
  return dir
}

type Created = { id: string; ctx: CreateParticipantContext }

/** `strange` is whether the seats meet a screen they do not recognise. */
function registryOf(created: Created[], strange: boolean, sessions: Record<string, FakeRotationSession[]> = {}): AgentRegistry {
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
        created.push({ id: resolved.spec.id, ctx })
        const session =
          sessions[agent]?.shift() ?? new FakeRotationSession(resolved.spec.id, agent, agent === 'fake-lead' ? ['DONE', 'DONE'] : [])
        return Object.assign(session, { startupNotices: strange && ctx.assumeCodexComposer ? [WARNING] : undefined })
      },
    })
  }
  return registry
}

interface Ran {
  created: Created[]
  text: string
  /** The run record: every `note` in the newest log under `.conclave/runs`. */
  notes: string[]
  log: string
}

async function run(front: 'relay' | 'session', repo: string, flags: string[], strange = true): Promise<Ran> {
  const created: Created[] = []
  const said: string[] = []
  const input = new PassThrough()
  const [before, log, error] = [process.cwd(), console.log, console.error]
  console.log = console.error = (...a: unknown[]) => void said.push(a.map(String).join(' '))
  const runs = join(repo, '.conclave', 'runs')
  const logs = () => {
    try {
      return readdirSync(runs).filter((f) => f.endsWith('.ndjson'))
    } catch {
      return []
    }
  }
  const earlier = new Set(logs())
  try {
    process.chdir(repo)
    const running = main(
      [front, 'do some work', '--advisor', 'fake-lead', '--implementers', 'fake-impl,fake-impl', '--reviewer', 'fake-impl', '--rounds', '2', ...flags],
      {
        registry: registryOf(created, strange),
        input,
        output: new Writable({ write: (c, _e, cb) => (said.push(String(c)), cb()) }),
        installLaunch: () => ({ kind: 'first', build: 'test', recorded: true }),
      },
    )
    await endAfterRunEnded(running, input, { text: () => said.join('\n'), dir: repo })
  } finally {
    process.chdir(before)
    console.log = log
    console.error = error
  }
  const fresh = logs().filter((f) => !earlier.has(f))
  assert.equal(fresh.length, 1, `one run record: ${fresh.join(', ')}`)
  const file = join(runs, fresh[0]!)
  const notes = readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { kind: string; text: string })
    .filter((m) => m.kind === 'note')
    .map((m) => m.text)
  return { created, text: said.join('\n').replace(/\x1b\[[0-9;]*m/g, ''), notes, log: file }
}

const given = (r: Ran) => r.created.map((c) => [c.id, c.ctx.assumeCodexComposer])
const warnings = (r: Ran) => r.notes.filter((n) => n.includes(WARNING))

for (const front of ['relay', 'session'] as const) {
  test(`#606 ${front}: the flag reaches every seat, and each that used it is named on screen and in the record`, async (t) => {
    const r = await run(front, tempRepo(t), [FLAG])
    assert.deepEqual(given(r), SEATS.map((id) => [id, true]))
    assert.deepEqual(warnings(r), SEATS.map((id) => `${id}: ${WARNING}`))
    for (const id of SEATS) assert.ok(r.text.includes(`${id}: ${WARNING}`), `${id} is not on screen:\n${r.text}`)
  })

  test(`#606 ${front}: given and not needed, it says nothing`, async (t) => {
    const r = await run(front, tempRepo(t), [FLAG], false)
    assert.deepEqual(given(r), SEATS.map((id) => [id, true]))
    assert.deepEqual(warnings(r), [])
    assert.ok(!r.text.includes(WARNING))
  })

  test(`#606 ${front}: it is off unless given, and a resumed run has to be given it again`, async (t) => {
    const repo = tempRepo(t)
    const first = await run(front, repo, [FLAG])
    assert.equal(warnings(first).length, SEATS.length, 'the run being resumed used it')

    const resumed = await run(front, repo, ['--resume', first.log])
    assert.deepEqual(given(resumed), SEATS.map((id) => [id, undefined]))
    assert.deepEqual(warnings(resumed), [])

    const again = await run(front, repo, ['--resume', first.log, FLAG])
    assert.deepEqual(given(again), SEATS.map((id) => [id, true]))
    assert.equal(warnings(again).length, SEATS.length)
  })

  test(`#624 ${front}: --ready-timeout reaches every seat, in milliseconds`, async (t) => {
    const r = await run(front, tempRepo(t), ['--ready-timeout', '7'])
    assert.deepEqual(r.created.map((c) => [c.id, c.ctx.readyTimeoutMs]), SEATS.map((id) => [id, 7_000]))
    assert.deepEqual(given(r), SEATS.map((id) => [id, undefined]), 'and brings nothing else with it')
  })
}

// ---- rotation, which starts a session without joining it

const HANDOFF = ['BRIEF', 'STATE', 'DECISIONS', 'EVIDENCE', 'FILES', 'DISAGREEMENT', 'NEXT']
  .map((h) => `## ${h}\n${h === 'FILES' ? '- work.ts' : h === 'DECISIONS' || h === 'DISAGREEMENT' ? '- none' : 'As it stands.'}`)
  .join('\n\n')
const ACCEPTED = 'CHECK 1: exit 0\n\nRead work.ts and ran the check. It matches.'

async function rotated(t: TestContext, { assume, strange, handoff = HANDOFF }: { assume: boolean; strange: boolean; handoff?: string }) {
  const created: Created[] = []
  const relay = await Relay.start({
    registry: registryOf(created, strange, {
      'fake-lead': [new FakeRotationSession('lead', 'fake-lead', [handoff])],
      'fake-impl': [new FakeRotationSession('old', 'fake-impl'), new FakeRotationSession('fresh', 'fake-impl', [ACCEPTED])],
    }),
    cwd: tempRepo(t),
    lead: { id: 'advisor', agent: 'fake-lead', role: 'advisor' },
    implementer: { id: 'implementer', agent: 'fake-impl', role: 'implementer' },
    rotation: { checks: ['exit 0'] },
    ...(assume ? { assumeCodexComposer: true } : {}),
  })
  t.after(() => relay.stop())
  const before = relay.log.length
  const result = await relay.rotateImplementer('it went stale')
  const notes = relay.log.slice(before).filter((m) => m.kind === 'note' && m.text.includes(WARNING)).map((m) => m.text)
  return { result, notes, replacement: created.at(-1)!, count: created.length }
}

test('#606 a rotation replacement is given the option, and what it says at boot is recorded against its seat', async (t) => {
  const r = await rotated(t, { assume: true, strange: true })
  assert.equal(r.result.status, 'rotated')
  assert.equal(r.count, 3)
  assert.deepEqual([r.replacement.id, r.replacement.ctx.assumeCodexComposer], ['implementer', true])
  assert.deepEqual(r.notes, [`implementer (replacement): ${WARNING}`])
})

test('#606 a replacement that recognised its composer says nothing, and one not given the option is not', async (t) => {
  const quiet = await rotated(t, { assume: true, strange: false })
  assert.equal(quiet.result.status, 'rotated')
  assert.deepEqual(quiet.notes, [])
  const off = await rotated(t, { assume: false, strange: true })
  assert.equal(off.result.status, 'rotated')
  assert.equal(off.replacement.ctx.assumeCodexComposer, undefined)
  assert.deepEqual(off.notes, [])
})
