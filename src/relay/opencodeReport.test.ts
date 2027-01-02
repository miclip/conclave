/**
 * What an OpenCode seat says reaches the other seat as it was written, and is its closing message
 * alone (#612).
 *
 * The real adapter in both seats and the real relay. The adapter streams a reply in slices, one
 * every flush, and the relay used to rebuild the report by joining them. Read from what each
 * peer's server was POSTed, which is the last place the text could change.
 *
 *   node --test src/relay/opencodeReport.test.ts
 */

import { strict as assert } from 'node:assert'
import { execFileSync, spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { OpenCodeApiAdapter } from '../adapters/opencodeApi/adapter.ts'
import { answeredPrompt, fakeOpenCode, partAdds } from '../adapters/opencodeApi/fakeServer.ts'
import { OPENCODE_CAPABILITIES } from '../conformance/capabilities.ts'
import { AgentRegistry } from '../registry/registry.ts'
import { NO_DEADLINE_CLOCKS } from '../registry/types.ts'
import { tempDir } from '../testkit/tempDir.ts'
import { envelope } from './message.ts'
import { Relay } from './relay.ts'

type Steps = Parameters<typeof answeredPrompt>[2]
/** `slow` sends each delta only once the one before has come out, so no two share a flush.
 *  `hangs` stops before the last event, so the turn never ends by itself. `unclosed` leaves out the
 *  events that close a part with its whole text, and `withdrawn` has them close it with none.
 *  `stray` adds output that is never said to be anything. */
interface Reply { steps: Steps; slow?: boolean; hangs?: boolean; unclosed?: boolean; withdrawn?: boolean; stray?: boolean }
type StreamEvent = { type: string; properties: { part?: { type: string; text?: string; time?: { end?: number } } } }
const text = (...deltas: string[]): Steps => [[['text', ...deltas]]]
/** A remark, a tool, and then the reply: what a model that looks before it answers does. */
const afterTool = (remark: string, reply: string): Steps => [[['text', remark], ['tool']], [['text', reply]]]
const plain = (reply: string): Reply => ({ steps: text(reply) })

interface SeatOptions {
  idleMs?: number
  /** As when a seat's transcript cannot be read: its snapshot has no text. */
  mute?: boolean
}

/** A seat on a stand-in server, which answers its briefing and then each prompt in turn. */
function opencodeSeat(t: TestContext, role: string, replies: Reply[], { idleMs, mute }: SeatOptions = {}) {
  const prompts: string[] = []
  let heard = (): void => {}
  const create = async (cwd: string) => {
    const fake = fakeOpenCode(`ses_${role}`)
    const port = await fake.port
    t.after(() => fake.close())
    fake.hooks.onPost = (route, res, body) => {
      if (route !== 'prompt_async') return false
      const posted = JSON.parse(body) as { messageID: string; parts: { text: string }[] }
      const prompt = posted.parts.map((p) => p.text).join('\n')
      prompts.push(prompt)
      res.writeHead(204).end()
      const reply = replies[prompts.length - 1] ?? plain('NONE')
      let events = answeredPrompt(`ses_${role}`, { id: posted.messageID, text: prompt }, reply.steps) as StreamEvent[]
      const closes = ({ properties: { part } }: StreamEvent): boolean => part?.time?.end !== undefined
      if (reply.unclosed) events = events.filter((e) => !closes(e))
      if (reply.withdrawn) for (const e of events.filter(closes)) e.properties.part!.text = ''
      if (reply.stray) {
        const place = { sessionID: `ses_${role}`, messageID: `${posted.messageID}_reply_0`, partID: 'prt_stray' }
        events.splice(-3, 0, partAdds(place, 'SECRET') as StreamEvent)
      }
      setImmediate(async () => {
        for (const e of reply.hangs ? events.slice(0, -3) : events) {
          fake.push(e)
          if (reply.slow && e.type === 'message.part.delta') await new Promise<void>((r) => (heard = r))
        }
      })
      return true
    }
    const script = `console.log('listening on http://127.0.0.1:${port}'); setInterval(() => {}, 1000)`
    const session = await OpenCodeApiAdapter.start({
      cwd,
      role,
      ...(idleMs === undefined ? {} : { idleMs }),
      spawnFn: () => spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] }),
    })
    if (mute) {
      const snapshot = session.snapshot.bind(session)
      session.snapshot = async () => {
        const snap = await snapshot()
        return { ...snap, turns: snap.turns.map(({ assistantText: _a, report: _r, ...turn }) => turn) }
      }
    }
    return session
  }
  return { create, prompts, heard: () => heard() }
}
type OpencodeSeat = ReturnType<typeof opencodeSeat>

async function started(t: TestContext, advisor: OpencodeSeat, implementers: OpencodeSeat[], opts: Partial<Parameters<typeof Relay.start>[0]> = {}) {
  const dir = tempDir(t, 'conclave-report')
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: dir })
  writeFileSync(join(dir, 'a.txt'), 'a\n')
  git('init', '-q')
  git('add', '.')
  git('commit', '-qm', 'init')
  const registry = new AgentRegistry()
  const left = [...implementers]
  registry.register({
    id: 'opencode',
    displayName: 'OpenCode (stand-in)',
    capabilities: OPENCODE_CAPABILITIES,
    deadlines: NO_DEADLINE_CLOCKS,
    launch: { command: process.execPath, baseArgs: [] },
    create: (resolved, ctx) => (resolved.role.id === 'advisor' ? advisor : left.shift()!).create(ctx.cwd),
  })
  const relay = await Relay.start({
    registry,
    cwd: dir,
    lead: { id: 'advisor', agent: 'opencode', role: 'advisor' },
    implementer: { id: 'implementer', agent: 'opencode', role: 'implementer' },
    maxAdvisorTurns: 6,
    transcriptSettleMs: 50,
    transcriptSalvageMs: 50,
    sendPreconditionMs: 100,
    ...opts,
  })
  t.after(() => relay.stop())
  const said: string[] = []
  void (async () => {
    for await (const e of relay.observe()) {
      if (e.type !== 'activity' || e.event.type !== 'message') continue
      if (e.participant === 'implementer') said.push(e.event.text)
      ;(e.participant === 'advisor' ? advisor : implementers[0]!).heard()
    }
  })()
  return { relay, said }
}

const HEADER = `${envelope({ from: 'implementer', fromRank: 'implementer', fromRole: 'implementer', kind: 'report', text: '' })}\n\n`
/** Every byte the advisor was sent as a report, one entry for each prompt that carried one. */
const reportsTo = (advisor: OpencodeSeat): string[] => advisor.prompts.flatMap((p) => p.split(HEADER).slice(1))
const notes = (relay: Relay): string => relay.log.filter((m) => m.kind === 'note').map((m) => m.text).join('\n')
/** What is said of a report or an instruction that had to be rebuilt from the stream. */
const REBUILT = /reconstructed|rebuilt/

const ACK = plain('ack')
const INSTRUCT = plain('Change the parser.')
const DONE = plain('DONE')

for (const [what, deltas] of [
  ['a sentence', ['I changed the par', 'ser and', ' its tests.']],
  ['a fence and a table', ['Ran:\n\n```ts\n  a(\n', '\n  )\n``', '`\n\n| a | b |\n|--', '-|---|\n| 1 | 2 |']],
] as const) {
  test(`#612 ${what} streamed over several flushes reaches the other seat as it was written`, { timeout: 30_000 }, async (t) => {
    const advisor = opencodeSeat(t, 'advisor', [INSTRUCT, DONE])
    const implementer = opencodeSeat(t, 'implementer', [ACK, { steps: text(...deltas), slow: true }])
    const { relay, said } = await started(t, advisor, [implementer])
    assert.equal((await relay.run('Get the parser changed.')).reason, 'done')
    assert.deepEqual(said.slice(1, 1 + deltas.length), deltas, 'precondition: each delta was emitted by itself')
    assert.deepEqual(reportsTo(advisor), [deltas.join('')])
    assert.doesNotMatch(advisor.prompts.join('\n') + notes(relay), REBUILT, 'nothing was lost, and nothing says so')
  })
}

test('#612 a reply cut at random reaches the other seat as it was written', { timeout: 90_000 }, async (t) => {
  let seed = 612
  const random = (below: number): number => (seed = (seed * 48271) % 2147483647) % below
  const cut = (whole: string): string[] => {
    const cuts = [0, 1 + random(whole.length - 1), 1 + random(whole.length - 1), whole.length].sort((x, y) => x - y)
    return cuts.slice(1).map((c, i) => whole.slice(cuts[i], c)).filter(Boolean)
  }
  const replies = [
    'Ran it:\n\n```ts\nconst a = 1\n\n  return `${a}`\n```\n\nPassed.',
    '| a | b |\n|---|---|\n| 1 | `x|y` |\n\nThat is all.',
    '- one\n  - two\n\n1. three\n   four',
    '@seat impl-1:\nDo this.\n\n@role reviewer: Read it.',
    '\n  lead \t and   trail\r\n\r\n end',
    'naïve café 👩‍💻 日本語 é ✓',
  ]
  const advisor = opencodeSeat(t, 'advisor', [...replies.map((_, i) => plain(`Step ${i}.`)), DONE])
  // Never closed: the closing event has the whole text, and would hide what the deltas came to.
  const implementer = opencodeSeat(t, 'implementer', [ACK, ...replies.map((r) => ({ steps: text(...cut(r)), slow: true, unclosed: true }))])
  const { relay } = await started(t, advisor, [implementer], { maxAdvisorTurns: replies.length + 1 })
  assert.equal((await relay.run('Get the parser changed.')).reason, 'done')
  assert.deepEqual(reportsTo(advisor), replies)
})

test('#612 text the server took back is not rebuilt from the stream', { timeout: 30_000 }, async (t) => {
  const advisor = opencodeSeat(t, 'advisor', [INSTRUCT, DONE, DONE])
  const implementer = opencodeSeat(t, 'implementer', [ACK, { steps: text('Never mind this.'), withdrawn: true }])
  const { relay, said } = await started(t, advisor, [implementer])
  await relay.run('Get the parser changed.')
  assert.ok(said.includes('Never mind this.'), 'precondition: it was streamed')
  assert.equal(advisor.prompts.some((p) => p.includes('Never mind this')), false, 'it was passed on to the advisor')
  assert.doesNotMatch(notes(relay), /rebuilt/)
  assert.match(notes(relay), /implementer's transcript yielded no report and all that was streamed was withdrawn during the turn/)
})

test('#612 a seat that answers the human, after the advisor is done, is passed on as narration too', { timeout: 30_000 }, async (t) => {
  const advisor = opencodeSeat(t, 'advisor', [DONE, DONE])
  const implementer = opencodeSeat(t, 'implementer', [ACK, { steps: text('Checked.'), stray: true }])
  const { relay } = await started(t, advisor, [implementer])
  relay.say('Check the README too.', { only: 'implementer' }, 'aside')
  assert.equal((await relay.run('Get the parser changed.')).reason, 'done')
  const notice = 'some of what implementer said could not be identified and was withheld, so the report below may be incomplete'
  assert.ok(advisor.prompts[1]!.includes(notice) && advisor.prompts[1]!.includes('Checked.'), advisor.prompts[1])
  assert.ok(notes(relay).includes(notice), notes(relay))
  assert.doesNotMatch(advisor.prompts[1]! + notes(relay), REBUILT)
})

test('#612 a report that had to be rebuilt says that, and not only why it would have been narration', { timeout: 30_000 }, async (t) => {
  const advisor = opencodeSeat(t, 'advisor', [INSTRUCT, DONE])
  const implementer = opencodeSeat(t, 'implementer', [ACK, { steps: text('Changed.'), stray: true }], { mute: true })
  const { relay } = await started(t, advisor, [implementer])
  await relay.run('Get the parser changed.')
  assert.match(advisor.prompts[1]!, /implementer's report below was lost and reconstructed/)
  assert.match(notes(relay), /implementer's report to the advisor was lost and reconstructed/)
})

for (const from of ['advisor', 'implementer'] as const) {
  test(`#612 an ${from} some of whose output was withheld is passed on as narration, and not as lost`, { timeout: 30_000 }, async (t) => {
    const partly = (reply: string): Reply => ({ steps: text(reply), stray: true })
    const advisor = opencodeSeat(t, 'advisor', [from === 'advisor' ? partly('Change the parser.') : INSTRUCT, DONE])
    const implementer = opencodeSeat(t, 'implementer', [ACK, from === 'implementer' ? partly('Changed.') : plain('Changed.')])
    const { relay } = await started(t, advisor, [implementer])
    assert.equal((await relay.run('Get the parser changed.')).reason, 'done')
    const told = (from === 'advisor' ? implementer : advisor).prompts[1]!
    const what = from === 'advisor' ? 'instruction' : 'report'
    assert.ok(told.includes(`some of what ${from} said could not be identified and was withheld, so the ${what} below may be incomplete`), told)
    assert.match(notes(relay), new RegExp(`some of what ${from} said could not be identified`))
    assert.doesNotMatch(advisor.prompts.join('\n') + implementer.prompts.join('\n') + notes(relay), /SECRET|lost and reconstructed|rebuilt/)
  })
}

test('#612 the other seat is sent the closing message, and the remark before the tool is still streamed', { timeout: 30_000 }, async (t) => {
  const advisor = opencodeSeat(t, 'advisor', [INSTRUCT, DONE])
  const implementer = opencodeSeat(t, 'implementer', [ACK, { steps: afterTool('Reading it now.', 'The parser is changed.') }])
  const { relay, said } = await started(t, advisor, [implementer])
  assert.equal((await relay.run('Get the parser changed.')).reason, 'done')
  assert.deepEqual(reportsTo(advisor), ['The parser is changed.'])
  assert.deepEqual(said.slice(1, 3), ['Reading it now.', 'The parser is changed.'])
})

test('#612 an advisor that looks at something before it says DONE ends the run', { timeout: 30_000 }, async (t) => {
  const advisor = opencodeSeat(t, 'advisor', [INSTRUCT, { steps: afterTool('Checking the diff first.', 'DONE') }])
  const implementer = opencodeSeat(t, 'implementer', [ACK, plain('Changed.')])
  const { relay } = await started(t, advisor, [implementer])
  assert.equal((await relay.run('Get the parser changed.')).reason, 'done')
  assert.equal(advisor.prompts.length, 2, 'it was not asked again')
  assert.ok(!implementer.prompts.some((p) => /Checking the diff|DONE/.test(p)), 'and none of it was sent on as work')
})

test('#612 an advisor that looks at something before it signals a checkpoint is heard', { timeout: 30_000 }, async (t) => {
  const advisor = opencodeSeat(t, 'advisor', [INSTRUCT, { steps: afterTool('Checking the diff first.', 'MILESTONE: the parser lands.') }, DONE])
  const implementer = opencodeSeat(t, 'implementer', [ACK, plain('Changed.')])
  const { relay } = await started(t, advisor, [implementer])
  const run = relay.start('Get the parser changed.', { checkpoint: 'the parser lands' })
  const pause = await run.untilPause()
  assert.equal(pause?.reason, 'operator_checkpoint')
  assert.match([pause.detail, ...pause.evidence].join('\n'), /the parser lands\./)
  assert.ok(!implementer.prompts.some((p) => /Checking the diff|MILESTONE/.test(p)))
  await run.continue()
  assert.equal((await run.result()).reason, 'done')
})

for (const mute of [false, true]) {
  test(`#612 an instruction given twice is ${mute ? 'suppressed when it had to be rebuilt' : 'sent twice, as it would be from any other advisor'}`, { timeout: 30_000 }, async (t) => {
    // #218 is for an instruction rebuilt from the stream, which every one of OpenCode's used to be.
    const advisor = opencodeSeat(t, 'advisor', [INSTRUCT, INSTRUCT, DONE], { mute })
    const implementer = opencodeSeat(t, 'implementer', [ACK, plain('Changed.'), plain('Changed again.')])
    const { relay } = await started(t, advisor, [implementer])
    assert.equal((await relay.run('Get the parser changed.')).reason, 'done')
    assert.equal(implementer.prompts.filter((p) => p.includes('Change the parser.')).length, mute ? 1 : 2)
    assert.equal(/suppressed instruction/.test(notes(relay)), mute)
    assert.equal(REBUILT.test(implementer.prompts.join('\n')), mute)
  })
}

test('#612 a report whose snapshot has no text is still rebuilt from the stream, and says it was', { timeout: 30_000 }, async (t) => {
  const advisor = opencodeSeat(t, 'advisor', [INSTRUCT, DONE])
  const implementer = opencodeSeat(t, 'implementer', [ACK, { steps: afterTool('Reading it now.', 'The parser is changed.') }], { mute: true })
  const { relay } = await started(t, advisor, [implementer])
  assert.equal((await relay.run('Get the parser changed.')).reason, 'done')
  assert.deepEqual(reportsTo(advisor), ['Reading it now.\n\nThe parser is changed.'])
  assert.match(advisor.prompts[1]!, /implementer's report below was lost and reconstructed from streamed narration/)
  assert.match(notes(relay), /implementer's transcript yielded no report, so the one below was rebuilt from the 2 message\(s\)/)
})

test('#612 what a turn had said when its deadline passed is sent on whole, and not as its closing statement', { timeout: 30_000 }, async (t) => {
  const advisor = opencodeSeat(t, 'advisor', [INSTRUCT, DONE])
  const implementer = opencodeSeat(t, 'implementer', [ACK, { steps: text('I changed the par', 'ser and'), slow: true, hangs: true }], { idleMs: 5_000 })
  const { relay } = await started(t, advisor, [implementer])
  const run = relay.start('Get the parser changed.')
  const pause = await run.untilPause()
  assert.equal(pause?.reason, 'turn_incomplete')
  assert.match(pause.detail, /timed_out/)
  await run.continue()
  await run.result()
  assert.deepEqual(reportsTo(advisor), ['I changed the parser and'])
  const notice = "implementer's turn had not finished when the report below was read"
  assert.ok(advisor.prompts[1]!.includes(notice) && notes(relay).includes(notice))
  assert.doesNotMatch(advisor.prompts[1]! + notes(relay), REBUILT, 'none of it was lost')
})

test('#612 a handoff written after a look at the tree is read whole, and the rotation goes through', { timeout: 30_000 }, async (t) => {
  const handoff = ['BRIEF', 'STATE', 'DECISIONS', 'EVIDENCE', 'FILES', 'DISAGREEMENT', 'NEXT']
    .map((h) => `## ${h}\n${h === 'FILES' ? '- a.txt' : h === 'DECISIONS' || h === 'DISAGREEMENT' ? '- none' : `As it stands: ${h}.`}`)
    .join('\n\n')
  const advisor = opencodeSeat(t, 'advisor', [{ steps: [[['text', '## STATE\nLooking first.'], ['tool']], [['text', handoff.slice(0, 40), handoff.slice(40)]]], slow: true }])
  const old = opencodeSeat(t, 'implementer', [ACK])
  const replacement = opencodeSeat(t, 'implementer', [{ steps: afterTool('Running it.', 'CHECK 1: exit 0\n\nIt matches.') }])
  const { relay } = await started(t, advisor, [old, replacement], { rotation: { checks: ['exit 0'] } })
  const result = await relay.rotateImplementer('it went stale')
  assert.equal(result.status, 'rotated', JSON.stringify(result.status === 'rolled_back' ? result.detail : ''))
  assert.equal(result.handoff?.narrative.currentState, 'As it stands: STATE.')
  assert.match(replacement.prompts.at(-1)!, /As it stands: BRIEF\./)
  assert.doesNotMatch(replacement.prompts.at(-1)!, /Looking first/)
})
