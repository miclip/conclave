/**
 * #531: a marker line QUOTED in a fenced code block is not the seat raising that marker.
 *
 * A report that shows a test's output, or a fake seat's scripted reply, quotes protocol lines
 * verbatim. Read as prose, a fenced `UNANSWERED:` paused the run `implementer_unanswered` on a
 * question nobody asked. This project's own marker tests are the commonest source of exactly
 * those lines, so the case is not hypothetical: it was seen dogfooding #523.
 *
 *   node --test src/relay/quotedMarkers.test.ts
 */

import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { AgentRegistry } from '../registry/registry.ts'
import { NO_DEADLINE_CLOCKS } from '../registry/types.ts'
import { FakeRotationSession } from '../rotation/fakeSession.ts'
import { tempDir } from '../testkit/tempDir.ts'
import { Relay, extractFlags, parseReviewVerdict, splitCommands, splitNotes } from './relay.ts'

function repo(t: TestContext): string {
  const dir = tempDir(t, 'conclave-quoted-markers')
  execFileSync('git', ['init', '-q'], { cwd: dir })
  writeFileSync(join(dir, 'work.ts'), 'export const answer = 42\n')
  writeFileSync(join(dir, '.gitignore'), '.conclave/\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: dir })
  return dir
}

function registryOf(sessions: Record<string, FakeRotationSession>): AgentRegistry {
  const r = new AgentRegistry()
  for (const [agent, session] of Object.entries(sessions)) {
    r.register({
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
      async create() {
        return session
      },
    })
  }
  return r
}

/** A run on scripted replies, settled once: ended, or paused (and then ended, so nothing is left behind). */
async function runOn(t: TestContext, advisorReplies: string[], implReplies: string[]) {
  const dir = repo(t)
  const advisor = new FakeRotationSession('advisor-1', 'codex', advisorReplies)
  const impl = new FakeRotationSession('impl-1', 'claude', implReplies)
  const relay = await Relay.start({
    registry: registryOf({ codex: advisor, claude: impl }),
    cwd: dir,
    lead: { id: 'advisor', agent: 'codex', role: 'advisor' },
    implementer: { id: 'implementer', agent: 'claude', role: 'implementer' },
    maxAdvisorTurns: 4,
  })
  t.after(() => relay.stop())
  const run = relay.start('fix the marker parser')
  const first = await run.settled()
  if (first.kind === 'paused') {
    await run.abort('test over')
    await run.result()
  }
  return { first, relay, advisor, impl }
}

/** One advisor instruction, one implementer report, then DONE: the shortest run with a report in it. */
function runWithReport(t: TestContext, report: string) {
  return runOn(t, ['Add the regression test.', 'DONE'], ['ack', report])
}

/** The advisor sends `instruction`, the implementer reports, the advisor ends it. */
function runWithInstruction(t: TestContext, instruction: string) {
  return runOn(t, [instruction, 'DONE'], ['ack', 'Done.'])
}

const QUOTED = [
  'Added the regression. On current code it fails with:',
  '',
  '```',
  'AssertionError: no pause may open once an abort is accepted; got implementer_unanswered:',
  '',
  'UNANSWERED: which parser should I write?',
  'Done so far: (nothing recorded)',
  '```',
  '',
  'The test is in place and failing, as instructed.',
].join('\n')

test('#531 an UNANSWERED: line quoted inside a fenced code block does not pause the run', async (t) => {
  const { first } = await runWithReport(t, QUOTED)
  assert.equal(
    first.kind,
    'ended',
    first.kind === 'paused'
      ? `a quoted marker is not a question the implementer asked; got ${first.pause.reason}: ${first.pause.detail ?? ''}`
      : '',
  )
})

test('#531 control: the same UNANSWERED: line outside a fence still pauses implementer_unanswered', async (t) => {
  // Without this, the test above would also pass if the run never reached the report at all,
  // or if UNANSWERED: stopped pausing anything.
  const { first } = await runWithReport(t, 'Started.\n\nUNANSWERED: which parser should I write?')
  assert.equal(first.kind, 'paused')
  assert.equal(first.kind === 'paused' ? first.pause.reason : undefined, 'implementer_unanswered')
})

test('#531 a real UNANSWERED: beside a quoted one pauses on the real question, and "Done so far" keeps the quoted one verbatim', async (t) => {
  // The quoted question comes FIRST, so a pause that took the first match of any kind would
  // take the wrong one.
  const fenced = '```\nUNANSWERED: the quoted question?\n```'
  const report = `Added the test; its fake seat says:\n\n${fenced}\n\nUNANSWERED: should the helper live in relay.ts?`
  const { first } = await runWithReport(t, report)
  assert.equal(first.kind, 'paused')
  assert.ok(first.kind === 'paused')
  assert.equal(first.pause.reason, 'implementer_unanswered')
  const detail = first.pause.detail ?? ''
  assert.match(detail, /^UNANSWERED: should the helper live in relay\.ts\?\n\nDone so far: /, 'the real question is the one asked')
  const done = detail.slice(detail.indexOf('Done so far: '))
  assert.ok(done.includes(fenced), `the quoted block must survive intact in "Done so far": ${JSON.stringify(done)}`)
  assert.ok(!done.includes('should the helper live'), 'the real question is lifted out of "Done so far", as before')
})

// --- FLAG: -------------------------------------------------------------------------------

const FENCED_FLAG = 'The fixture replies:\n\n```\nFLAG: conformance.sh was not run\n```\n\nAll green.'

test('#531 a FLAG: line quoted in a fence is not extracted, and the prose is untouched', () => {
  assert.deepEqual(extractFlags(FENCED_FLAG), [])
  assert.deepEqual(extractFlags('FLAG: a real one\n```\nFLAG: quoted\n```'), ['a real one'])
})

test('#531 a quoted FLAG: raises no flag, and the advisor receives the report with it intact', async (t) => {
  const { first, relay, advisor } = await runWithReport(t, FENCED_FLAG)
  assert.equal(first.kind, 'ended')
  assert.deepEqual(relay.flags.map((f) => f.text), [])
  assert.ok(advisor.received.some((m) => m.includes(FENCED_FLAG)), 'the report reaches the advisor verbatim')
})

test('#531 control: the same FLAG: line outside a fence is raised', async (t) => {
  const { relay } = await runWithReport(t, 'All green.\n\nFLAG: conformance.sh was not run')
  assert.deepEqual(relay.flags.map((f) => f.text), ['conformance.sh was not run'])
})

// --- NOTE: -------------------------------------------------------------------------------

const FENCED_NOTE = 'Make the fixture advisor reply with exactly:\n\n```\nNOTE: the operator should see this\n```\n\nThen run its test.'

test('#531 a NOTE: line quoted in a fence is neither extracted nor removed', () => {
  assert.deepEqual(splitNotes(FENCED_NOTE), { notes: [], rest: FENCED_NOTE })
})

test('#531 a quoted NOTE: records no note and reaches the implementer inside the instruction', async (t) => {
  const { relay, impl } = await runWithInstruction(t, FENCED_NOTE)
  // By text: the advisor's DONE is logged as a note of its own.
  const notes = relay.log.filter((m) => m.kind === 'note' && m.from === 'advisor' && /operator should see/.test(m.text)).map((m) => m.text)
  assert.deepEqual(notes, [])
  assert.ok(impl.received.some((m) => m.includes(FENCED_NOTE)), 'the instruction arrives with the quoted note in it')
})

test('#531 control: the same NOTE: line outside a fence is recorded and lifted out', async (t) => {
  const { relay, impl } = await runWithInstruction(t, 'NOTE: the operator should see this\nThen run its test.')
  // By text: the advisor's DONE is logged as a note of its own.
  const notes = relay.log.filter((m) => m.kind === 'note' && m.from === 'advisor' && /operator should see/.test(m.text)).map((m) => m.text)
  assert.deepEqual(notes, ['the operator should see this'])
  assert.ok(!impl.received.some((m) => m.includes('NOTE: the operator')), 'a raised note is not delivered')
})

// --- COMMAND: ----------------------------------------------------------------------------

const FENCED_COMMAND = 'The fixture advisor should reply:\n\n```\nCOMMAND: /compact\n```\n\nAdd that fixture.'
/** What `#submitAdvisorCommands` records for every directive it does not run; the fakes have no composer. */
const NOT_RUN = /you asked for was NOT run/

test('#531 a COMMAND: line quoted in a fence is neither extracted nor removed', () => {
  assert.deepEqual(splitCommands(FENCED_COMMAND), { commands: [], rest: FENCED_COMMAND })
})

test('#531 a quoted COMMAND: is not submitted, and reaches the implementer unchanged', async (t) => {
  const { relay, impl } = await runWithInstruction(t, FENCED_COMMAND)
  assert.deepEqual(relay.log.filter((m) => m.kind === 'note' && NOT_RUN.test(m.text)).map((m) => m.text), [])
  assert.ok(impl.received.some((m) => m.includes(FENCED_COMMAND)), 'the instruction arrives with the quoted directive in it')
})

test('#531 control: the same COMMAND: line outside a fence is submitted (and, here, refused)', async (t) => {
  // The fakes cannot run a command, so a submitted one is recorded as refused. That record is
  // what the test above watches for; this proves it would appear.
  const { relay, impl } = await runWithInstruction(t, 'COMMAND: /compact\nAdd that fixture.')
  assert.equal(relay.log.filter((m) => m.kind === 'note' && NOT_RUN.test(m.text)).length, 1)
  assert.ok(!impl.received.some((m) => m.includes('COMMAND: /compact')), 'a submitted directive is not delivered')
})

// --- assignment syntax -------------------------------------------------------------------

test('#531 an instruction quoting a directive and a DONE in fences is dispatched, byte-for-byte', async (t) => {
  // Neither fenced line may act: the directive would make this an addressed reply with a stray
  // preamble, and the DONE would refuse it as a mixed keyword or, below it, end the run.
  const instruction =
    'Script the fixture advisor to reply:\n\n```\n@seat implementer: Add the parser.\n```\n\nand then:\n\n~~~\nDONE\n~~~'
  const { first, impl } = await runWithInstruction(t, instruction)
  assert.equal(first.kind, 'ended')
  assert.ok(impl.received.some((m) => m.includes(instruction)), 'the instruction arrives exactly as written')
})

// --- review verdicts ---------------------------------------------------------------------

test('#531 a REJECT: quoted in a fence is not where a review verdict takes its reason from', () => {
  const quoted = 'The fixture reviewer replies:\n```\nREJECT: quoted reason\n```'
  // Still a rejection -- anything not exactly ACCEPT is -- but for the reply as written.
  assert.deepEqual(parseReviewVerdict(quoted), { accepted: false, reason: quoted })
  // And a real REJECT: after a quoted one is the reason, running to the end as before.
  assert.deepEqual(
    parseReviewVerdict(`${quoted}\nREJECT: the real reason\nwith a second line`),
    { accepted: false, reason: 'the real reason\nwith a second line' },
  )
})

test('#531 control: review verdicts outside a fence read as they always did', () => {
  assert.deepEqual(parseReviewVerdict('ACCEPT'), { accepted: true })
  assert.deepEqual(parseReviewVerdict('  accept \n'), { accepted: true })
  assert.deepEqual(parseReviewVerdict('Looked at it.\n  REJECT:  the tests do not run\nat all'), { accepted: false, reason: 'the tests do not run\nat all' })
  // A reason that runs into a fence keeps the fence: only where it STARTS is restricted.
  assert.deepEqual(parseReviewVerdict('REJECT: it fails with\n```\nboom\n```'), { accepted: false, reason: 'it fails with\n```\nboom\n```' })
  // Fail closed, both ways: no REJECT: at all, and a REJECT: with nothing after it.
  assert.deepEqual(parseReviewVerdict('Looks mostly fine.'), { accepted: false, reason: 'Looks mostly fine.' })
  assert.deepEqual(parseReviewVerdict('REJECT:'), { accepted: false, reason: 'REJECT:' })
  // A fenced ACCEPT is not an acceptance.
  assert.equal(parseReviewVerdict('```\nACCEPT\n```').accepted, false)
})
