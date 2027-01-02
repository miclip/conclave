/**
 * A message typed while Codex is working joins the turn that is running (#591).
 *
 * codex-cli 0.180.0 raises a second `UserPromptSubmit` for it, with the SAME `turn_id` and its own
 * text, and writes a second `UserMessage` under that turn.
 */

import { strict as assert } from 'node:assert'
import { appendFileSync, writeFileSync } from 'node:fs'
import test from 'node:test'
import { containAdapterRunDirs } from '../testkit/tempDir.ts'
import { event, MAIN, meta, sessions, start, TURN as A, until } from './codexByHand.fixture.ts'

containAdapterRunDirs()

// What is typed here starts with a slash, and this keeps the stand-in from raising hooks for it, so
// every hook is the test's and a send waits until the test answers it.
process.env['ORCH_FAKE_SWALLOW_SLASH'] = '1'

const B = '01a2d173-8a10-7c52-b1ce-5d0c0f3c8e11'

const item = (turnId: string, type: string, text: string): string =>
  event({ type: 'item_completed', turn_id: turnId, item: { type, content: [{ type: 'Text', text }] } })
const started = (turnId: string): string => event({ type: 'task_started', turn_id: turnId })
const answered = (turnId: string, text: string): string =>
  item(turnId, 'AgentMessage', text) + event({ type: 'task_complete', turn_id: turnId, last_agent_message: text })
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

test('#591 a second prompt joins the running turn, and the next turn is its own', async (t) => {
  const idleMs = 1_000
  const main = sessions(t).file(MAIN)
  writeFileSync(main, meta(MAIN))
  const { session, seen, hook, ended } = await start(t, { idleMs })
  const of = (key: string) => seen.filter((e) => 'turnKey' in e && String(e.turnKey) === key)
  /** What the consumer saw of one turn: how it started, what it said, how it ended. */
  const story = (key: string): string[] =>
    of(key).flatMap((e) =>
      e.type === 'turn_start' ? [`start ${e.prompt}`]
      : e.type === 'message' ? [`message ${e.text}`]
      : e.type === 'turn_end' ? [`end ${e.verdict.outcome}`]
      : [],
    )

  hook('UserPromptSubmit', A, main, { prompt: 'one' })
  // The rollout has nothing about the turn yet, so the hook's account of it stands in.
  assert.deepEqual((await session.snapshot()).turns.map((x) => x.prompt), ['one'])
  hook('PreToolUse', A, main, { tool_name: 'shell', tool_use_id: 'call-1' })
  hook('UserPromptSubmit', A, main, { prompt: 'two' })
  // And that hook redelivered (#302).
  hook('UserPromptSubmit', A, main, { prompt: 'two' })
  appendFileSync(main, started(A) + item(A, 'UserMessage', 'one') + item(A, 'UserMessage', 'two'))

  // The tool is still running, so silence is not evidence of anything. A turn that forgot the tool
  // when the second prompt came is ended by the silence clock here.
  await sleep(2.5 * idleMs)
  assert.deepEqual(story(A), ['start one'], 'one start, and the running tool still holds the silence clock')

  hook('PostToolUse', A, main, { tool_name: 'shell', tool_use_id: 'call-1' })
  appendFileSync(main, answered(A, 'answer A'))
  hook('Stop', A, main, { last_assistant_message: 'answer A' })
  await until('the first turn to end', () => ended(A))

  hook('UserPromptSubmit', B, main, { prompt: 'three' })
  appendFileSync(main, started(B) + item(B, 'UserMessage', 'three') + answered(B, 'answer B'))
  hook('Stop', B, main, { last_assistant_message: 'answer B' })
  await until('the second turn to end', () => ended(B))

  assert.deepEqual(story(A), ['start one', 'message answer A', 'end completed'])
  assert.deepEqual(story(B), ['start three', 'message answer B', 'end completed'])
  assert.deepEqual(seen.filter((e) => e.type === 'revision'), [], 'and nothing said of either was taken back')
  assert.deepEqual(
    (await session.snapshot()).turns.map((x) => [String(x.key), x.prompt, x.state, x.assistantText]),
    [
      [A, 'one\n\ntwo', 'completed', 'answer A'],
      [B, 'three', 'completed', 'answer B'],
    ],
  )
})

test('#591 a second prompt does not give the running turn a new deadline', async (t) => {
  const watchdogMs = 3_000
  const main = sessions(t).file(MAIN)
  writeFileSync(main, meta(MAIN))
  const { seen, hook, ended } = await start(t, { watchdogMs })
  hook('UserPromptSubmit', A, main, { prompt: 'one' })
  await sleep(2_000)
  hook('UserPromptSubmit', A, main, { prompt: 'two' })
  const second = Date.now()
  await until('the deadline', () => ended(A))

  const end = seen.find((e) => e.type === 'turn_end')
  assert.ok(end?.type === 'turn_end')
  assert.equal(end.verdict.outcome, 'timed_out')
  // A clock restarted by the second prompt cannot fire before a whole budget after it.
  assert.ok(end.at - second < watchdogMs - 250, `ended ${end.at - second}ms after the second prompt`)
})

/** How a send came out, without waiting out its own 60s bound when nothing answers it. */
const outcome = (send: Promise<unknown>): Promise<string> =>
  Promise.race([
    send.then((key) => `opened ${String(key)}`, (e: unknown) => `refused: ${String(e).slice(0, 200)}`),
    new Promise<string>((r) => setTimeout(() => r('never settled'), 8_000).unref()),
  ])

for (const [which, late] of [
  ['other text', 'typed as the turn was ending'],
  ['the very text being sent', '/the next instruction'],
] as const) {
  test(`#591 a late hook for a finished turn does not answer a send that is waiting (${which})`, async (t) => {
    const main = sessions(t).file(MAIN)
    writeFileSync(main, meta(MAIN))
    const { session, seen, hook, ended } = await start(t)
    hook('UserPromptSubmit', A, main, { prompt: 'one' })
    appendFileSync(main, started(A) + item(A, 'UserMessage', 'one') + answered(A, 'answer A'))
    hook('Stop', A, main, { last_assistant_message: 'answer A' })
    await until('the first turn to end', () => ended(A))

    const sent = outcome(session.send('/the next instruction', { kind: 'orchestrator' }))
    hook('UserPromptSubmit', A, main, { prompt: late })
    hook('UserPromptSubmit', B, main, { prompt: '/the next instruction' })
    assert.equal(await sent, `opened ${B}`)
    assert.deepEqual(
      seen.flatMap((e) => (e.type === 'turn_start' ? [[String(e.turnKey), e.prompt]] : [])),
      [[A, 'one'], [B, '/the next instruction']],
    )
  })
}

test('#591 a raw command and a send that join a running turn are each recognised, once', async (t) => {
  const main = sessions(t).file(MAIN)
  writeFileSync(main, meta(MAIN))
  const { session, seen, hook } = await start(t)
  const raw = [session.submitRaw('/first'), session.submitRaw('/second')]
  const sent = outcome(session.send('/the instruction', { kind: 'orchestrator' }))

  hook('UserPromptSubmit', A, main, { prompt: '/first' })
  // The hook that opened the turn, redelivered with the send still waiting, does not answer it.
  hook('UserPromptSubmit', A, main, { prompt: '/first' })
  // Our own command, so not the send arriving corrupted. Nor is its redelivery, which finds the
  // echo already used.
  hook('UserPromptSubmit', A, main, { prompt: '/second' })
  hook('UserPromptSubmit', A, main, { prompt: '/second' })
  hook('UserPromptSubmit', A, main, { prompt: '/the instruction' })

  assert.equal(await sent, `opened ${A}`)
  await Promise.all(raw)
  const starts = seen.flatMap((e) => (e.type === 'turn_start' ? [[e.prompt, e.unsolicited ?? false]] : []))
  assert.deepEqual(starts, [['/first', false]])
})
