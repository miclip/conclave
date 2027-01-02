/**
 * A refusal graded from our own keystroke must not release the #174 retry on Codex (#599).
 *
 * The retry types into the seat once the CHILD has said the corrupted turn ended. A refusal is
 * `inferred` from the moment we deny it, with nothing read from the transcript, so confidence
 * cannot stand in for that.
 */

import { strict as assert } from 'node:assert'
import { appendFileSync } from 'node:fs'
import test from 'node:test'
import { containAdapterRunDirs } from '../testkit/tempDir.ts'
import { CodexPtyHookAdapter } from './codex.ts'
import { installFakeClis } from './fakeCli.ts'
import { sendOutcome } from '../testkit/sendOutcome.ts'

containAdapterRunDirs()
const { dir: RUN } = installFakeClis()
process.env['ORCH_FAKE_LOSE'] = 'tail:9'
process.env['ORCH_FAKE_LOSE_TURNS'] = '1'

test('#599 codex: denying a corrupted turn does not count as the child ending it', async (t) => {
  const session = await CodexPtyHookAdapter.start({
    cwd: RUN,
    role: 'implementer',
    readyTimeoutMs: 20_000,
    watchdogMs: 600_000,
    cancelEvidenceBudgetMs: 800,
    cancelEvidencePollMs: 50,
    promptRecoveryMs: 2_500,
  })
  t.after(() => session.close('abandoned'))
  // In the same tick as the corrupted prompt's own hook, so the turn has asked before the
  // recovery cancels it.
  let asked = false
  session.receiver.on('delivery', (d) => {
    if (asked || d.event !== 'UserPromptSubmit') return
    asked = true
    session.receiver.emit('delivery', {
      ...d,
      deliveryId: 'by-hand-ask',
      event: 'PermissionRequest',
      payload: { ...d.payload, hook_event_name: 'PermissionRequest', tool_name: 'Bash' },
    })
    void session.decidePermission('deny')
  })
  const error = await session
    .send('a message the transport will mangle exactly once', { kind: 'orchestrator' })
    .then(() => undefined, (e: Error) => e)
  assert.ok(asked, `precondition: the corrupted turn asked and was denied. ${sendOutcome({ error: error?.message })}`)
  assert.ok(error, 'nothing the child sent or wrote says that turn ended')
  assert.match(error.message, /never confirmed that turn/)
  assert.equal(session.inputLog.filter((a) => a.kind === 'submit').length, 1, 'and the message was not typed again')
})

test('#599 codex: the rollout recording that the corrupted turn was aborted releases the retry', async (t) => {
  // No Stop: Codex raises no hook for an interrupted turn, so its rollout is the only witness.
  const session = await CodexPtyHookAdapter.start({
    cwd: RUN,
    role: 'implementer',
    readyTimeoutMs: 20_000,
    watchdogMs: 600_000,
    cancelEvidenceBudgetMs: 800,
    cancelEvidencePollMs: 50,
    promptRecoveryMs: 4_000,
  })
  t.after(() => session.close('abandoned'))
  let first: string | undefined
  session.receiver.on('delivery', (d) => {
    if (first !== undefined || d.event !== 'UserPromptSubmit') return
    first = String(d.turnKey)
    for (const payload of [{ type: 'task_started', turn_id: first }, { type: 'turn_aborted', turn_id: first, reason: 'interrupted' }]) {
      appendFileSync(process.env['ORCH_FAKE_TRANSCRIPT']!, JSON.stringify({ type: 'event_msg', payload }) + '\n')
    }
  })
  await session.send('a message the transport will mangle exactly once', { kind: 'orchestrator' })
  assert.ok(first)
  assert.equal(session.inputLog.filter((a) => a.kind === 'submit').length, 2, 'typed again, once')
})
