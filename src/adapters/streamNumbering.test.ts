/** What `StreamNumbering` does with two sources, apart from the adapters that feed it (#596). */

import { strict as assert } from 'node:assert'
import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import type { AgentEvent, UnnumberedEvent } from '../contract/session.ts'
import { guaranteesFor } from '../contract/session.ts'
import { tempDir } from '../testkit/tempDir.ts'
import { TranscriptSessionView, type ViewEvent } from '../transcript/reconcile.ts'
import { event } from './codexByHand.fixture.ts'
import { StreamNumbering } from './streamNumbering.ts'

const base = { at: 0, provisional: false }
const error: UnnumberedEvent = { ...base, type: 'error', message: 'ours', fatal: false }
const said = (seq: number): AgentEvent => ({ ...base, type: 'message', role: 'assistant', text: `said ${seq}`, seq })
const withdrawing = (...replaces: number[]): UnnumberedEvent & { replaces: number[] } =>
  ({ ...base, type: 'revision', reason: 'rewrite', replaces, provenance: [] })
const replacesOf = (e: AgentEvent) => (e.type === 'revision' ? e.replaces : undefined)

test('#596 two sources share one sequence, and each withdraws in its own numbers', () => {
  const n = new StreamNumbering()
  const view = {}
  const seqs = [n.own(error), n.fromView(view, said(1)), n.own(error), n.fromView(view, said(2))].map((e) => e.seq)
  assert.deepEqual(seqs, [1, 2, 3, 4])
  // The same list from each: the adapter's is the stream's already.
  assert.deepEqual(replacesOf(n.own(withdrawing(1, 2))), [1, 2])
  assert.deepEqual(replacesOf(n.fromView(view, { ...withdrawing(1, 2), seq: 3 } as AgentEvent)), [2, 4])
})

test('#596 what was never delivered is left out of a withdrawal', () => {
  const n = new StreamNumbering()
  const view = {}
  n.own(error)
  n.fromView(view, said(2))
  // 1 and 3 were the view's lifecycle events, and 1 is somebody else's number on the stream.
  const e = n.fromView(view, { ...withdrawing(1, 2, 3), seq: 4 } as AgentEvent)
  assert.deepEqual(replacesOf(e), [2])
})

test('#596 a target can be named again for as long as its history lasts', () => {
  const n = new StreamNumbering()
  const view = {}
  n.own(error)
  n.fromView(view, said(1))
  n.fromView(view, said(2))
  const withdraw = (seq: number, targets: number[], over: { endsHistory?: true } = {}) => {
    const e = n.fromView(view, { ...withdrawing(...targets), seq, ...over } as ViewEvent)
    assert.ok(!('endsHistory' in e), 'which is between the view and this, and not for the stream')
    return replacesOf(e)
  }
  assert.deepEqual(withdraw(3, [1, 1]), [2, 2], 'twice in one')
  assert.deepEqual(withdraw(4, [1]), [2])
  assert.deepEqual(withdraw(5, [2]), [3])
  assert.deepEqual(withdraw(6, [1]), [2], 'and again after one that did not name it')
  assert.equal(n.held(view), 2)
  assert.deepEqual(withdraw(7, [1, 2], { endsHistory: true }), [2, 3], 'translated first, and then let go')
  assert.equal(n.held(view), 0)
})

test('#596 a replacement view is not confused with the one before it', () => {
  const n = new StreamNumbering()
  const [before, after] = [{}, {}]
  n.fromView(before, said(1))
  n.fromView(after, said(1))
  assert.deepEqual(replacesOf(n.fromView(after, { ...withdrawing(1), seq: 2 } as AgentEvent)), [2])
  // A read of the old one, landing late.
  assert.deepEqual(replacesOf(n.fromView(before, { ...withdrawing(1), seq: 2 } as AgentEvent)), [1])
})

test('#596 rewrites banked together each withdraw what came before them, and nothing accumulates', async (t) => {
  const path = join(tempDir(t, 'orch-numbering'), 'rollout.jsonl')
  const history = (first: string) =>
    event({ type: 'task_started', turn_id: 'a' }) + event({ type: 'user_message', message: first }) + event({ type: 'agent_message', message: 'one' })
  const view = new TranscriptSessionView({ path, agent: 'codex', sessionId: 's', cwd: '/', guarantees: guaranteesFor('mediated') })
  const n = new StreamNumbering()
  const out: AgentEvent[] = [n.own(error)]
  const deliver = async () => {
    const batch = await view.poll()
    for (const e of batch) if (e.type !== 'turn_start' && e.type !== 'turn_end') out.push(n.fromView(view, e))
    return batch.filter((e) => e.type === 'revision').length
  }
  writeFileSync(path, history('v0'))
  await deliver()
  appendFileSync(path, event({ type: 'agent_message', message: 'two' }))
  await deliver()

  const sizes: number[] = []
  for (let round = 1; round <= 5; round++) {
    // `snapshot()` reads and banks, so that both rewrites are in the batch the next poll hands over.
    for (const half of ['a', 'b']) {
      writeFileSync(path, history(`v${round}${half}`))
      await view.snapshot()
    }
    assert.equal(await deliver(), 2, 'precondition: one batch, two rewrites')
    sizes.push(n.held(view))
  }

  out.forEach((e, i) => assert.equal(e.seq, i + 1))
  let standing: number[] = []
  for (const e of out) {
    if (e.type === 'message') standing.push(e.seq)
    if (e.type !== 'revision') continue
    assert.deepEqual(e.replaces, standing)
    standing = []
  }
  assert.deepEqual(sizes, sizes.map(() => sizes[0]), 'the same after five rounds as after one')
})
