/**
 * A Codex session whose hooks and rollouts are written by the test, for what a real CLI does and
 * the fake child cannot be told to (#586, #590).
 *
 * Shapes and order are codex-cli 0.180.0's, as recorded. The fake child only provides a live pty,
 * and answers `send()`.
 */

import { strict as assert } from 'node:assert'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import type { AgentEvent } from '../contract/session.ts'
import { tempDir } from '../testkit/tempDir.ts'
import { CodexPtyHookAdapter, type CodexAdapterOptions } from './codex.ts'
import { installFakeClis } from './fakeCli.ts'

const { dir: RUN } = installFakeClis()
// The fake child posts a SessionStart at boot and Codex does not. Without this it names no
// transcript, so the first hook to name one is the test's.
delete process.env['ORCH_FAKE_TRANSCRIPT']

export const MAIN = '01a2d172-f160-75a0-8450-01a8f22f3806'
export const REVIEWER = '01a2d172-fd6a-7c21-acc0-95a61fa5fd42'
export const DECOY = '01a2d173-28ff-7042-b955-9c39e392e720'
export const REVIEW_TURN = '01a2d172-fd77-7f21-98b0-2b71528156ec'
export const TURN = '01a2d173-6062-7a71-929f-49fccb55e2e8'

export const line = (type: string, payload: Record<string, unknown>): string =>
  JSON.stringify({ type, timestamp: new Date(0).toISOString(), payload }) + '\n'
export const event = (payload: Record<string, unknown>): string => line('event_msg', payload)
/** `session_id` is the main thread's in a reviewer's file too; only `id` names the thread. */
export const meta = (id: string, sessionId = id): string => line('session_meta', { id, session_id: sessionId })
export const ordinaryTurn = (message: string): string =>
  event({ type: 'task_started', turn_id: TURN }) +
  event({ type: 'user_message', message: 'say it' }) +
  event({ type: 'agent_message', message }) +
  event({ type: 'task_complete', turn_id: TURN, last_agent_message: message })

export interface Sessions {
  root: string
  today: string
  file: (id: string, time?: string, day?: string) => string
}

export function sessions(t: TestContext): Sessions {
  const root = join(tempDir(t, 'orch-codex-binding'), 'sessions')
  const today = join(root, '2027', '01', '01')
  mkdirSync(today, { recursive: true })
  return {
    root,
    today,
    file: (id, time = '06-31-40', day = today) => join(day, `rollout-2027-01-01T${time}-${id}.jsonl`),
  }
}

/** The reviewer's rollout, newer than the main one and carrying the main thread's session id. */
export function writeReviewer(s: Sessions): string {
  const path = s.file(REVIEWER, '06-31-43')
  writeFileSync(
    path,
    meta(REVIEWER, MAIN) +
      event({ type: 'task_started', turn_id: REVIEW_TURN }) +
      event({ type: 'agent_message', message: 'reviewer json' }),
  )
  return path
}

export async function until(what: string, holds: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!holds()) {
    assert.ok(Date.now() < deadline, `timed out waiting for: ${what}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

export async function start(t: TestContext, over: Partial<CodexAdapterOptions> = {}) {
  const session = await CodexPtyHookAdapter.start({
    cwd: RUN,
    role: 'implementer',
    watchdogMs: 600_000,
    readyTimeoutMs: 20_000,
    cancelEvidenceBudgetMs: 3_000,
    cancelEvidencePollMs: 50,
    ...over,
  })
  const seen: AgentEvent[] = []
  const reading = (async () => {
    for await (const e of session.events()) seen.push(e)
  })()
  t.after(async () => {
    await session.close('abandoned')
    await reading
  })
  let n = 0
  const hook = (name: string, turnId: string | undefined, transcript: string, extra = {}): void => {
    session.receiver.emit('delivery', {
      deliveryId: `by-hand-${++n}`,
      agent: 'codex',
      event: name,
      sessionId: MAIN,
      turnKey: turnId,
      payload: { hook_event_name: name, session_id: MAIN, turn_id: turnId, transcript_path: transcript, ...extra },
      firedAt: Date.now() / 1000,
      hookPid: 1,
    })
  }
  const messages = (): string[] => seen.flatMap((e) => (e.type === 'message' ? [e.text] : []))
  const ended = (key: string): boolean => seen.some((e) => e.type === 'turn_end' && String(e.turnKey) === key)
  return { session, seen, hook, messages, ended, reading }
}
