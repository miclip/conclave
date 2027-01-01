/**
 * What the tracker reports, as against what it holds (#592).
 *
 * A verdict is rebuilt on two paths, and each must keep the newest evidence, report a change in
 * what is claimed, and say nothing about a change in why.
 */

import { strict as assert } from 'node:assert'
import test from 'node:test'
import type { Verdict } from '../contract/outcome.ts'
import { emptyTranscriptState, type TranscriptState } from './classify.ts'
import { TurnVerdictTracker } from './tracker.ts'

const PATHS = {
  observeTranscript: (t: TurnVerdictTracker, s: TranscriptState) => t.observeTranscript(s),
  resetTranscript: (t: TurnVerdictTracker, s: TranscriptState) => t.resetTranscript(s),
}
const transcript = (over: Partial<TranscriptState>): TranscriptState => ({ ...emptyTranscriptState(), exists: true, ...over })
const details = (v: Verdict | undefined) => v?.provenance.map((p) => p.detail)
const grade = (v: Verdict | undefined) => v && [v.outcome, v.confidence, v.modelRefusal]

const errored = (modelRefusal?: TranscriptState['modelRefusal']) =>
  transcript({ taskComplete: true, taskCompleteError: 'no such model', modelRefusal })
const CODE = { code: 'model_not_found' }

for (const [path, apply] of Object.entries(PATHS)) {
  test(`#592 ${path}: evidence that only adds to a verdict is kept, and not reported`, () => {
    const t = new TurnVerdictTracker({ agent: 'codex' })
    assert.deepEqual(details(t.observeHook('Stop')?.verdict), ['Stop'])
    assert.equal(apply(t, transcript({ finalStopReason: 'end_turn' })), undefined)
    assert.deepEqual(details(t.verdict), ['Stop', 'stop_reason=end_turn'])
    // The same number of details, one of them different.
    assert.equal(apply(t, transcript({ finalStopReason: 'stop_sequence' })), undefined)
    assert.deepEqual(details(t.verdict), ['Stop', 'stop_reason=stop_sequence'])
  })

  const aborted = transcript({ turnAbortedReason: 'interrupted' })
  for (const [change, before, after, from, to] of [
    ['outcome', (t) => t.observeHook('Stop'), aborted, ['completed', 'proven', undefined], ['cancelled', 'proven', undefined]],
    [
      'confidence',
      (t) => t.observeOrchestrator({ sentCancel: true, inputIsMediated: true }),
      aborted,
      ['cancelled', 'assumed', undefined],
      ['cancelled', 'proven', undefined],
    ],
    ...([
      ['refusal code, newly known', undefined, CODE],
      ['refusal code', CODE, { code: 'model_retired' }],
      ['refusal subreason', CODE, { ...CODE, subreason: 'not_in_catalog' }],
      ['refusal, no longer known', CODE, undefined],
    ] as const).map(
      ([name, a, b]) =>
        [
          name,
          (t: TurnVerdictTracker) => apply(t, errored(a)),
          errored(b),
          ['unknown_abnormal_end', 'proven', a],
          ['unknown_abnormal_end', 'proven', b],
        ] as const,
    ),
  ] as readonly (readonly [string, (t: TurnVerdictTracker) => unknown, TranscriptState, unknown[], unknown[]])[]) {
    test(`#592 ${path}: a changed ${change} still withdraws the verdict`, () => {
      const t = new TurnVerdictTracker({ agent: 'codex' })
      before(t)
      const update = apply(t, after)
      assert.deepEqual(grade(update?.supersedes), from)
      assert.deepEqual(grade(update?.verdict), to)
      assert.equal(t.verdict, update?.verdict)
    })
  }
}

test('#592 a verdict withdrawn after a silent change is the one that was standing', () => {
  const t = new TurnVerdictTracker({ agent: 'codex' })
  t.resetTranscript(transcript({ turnAbortedReason: 'interrupted' }))
  t.resetTranscript(transcript({ turnAbortedReason: 'replaced' }))
  const update = t.resetTranscript(emptyTranscriptState())
  assert.equal(update?.verdict, undefined)
  assert.deepEqual(details(update?.supersedes), ['turn_aborted reason=replaced'])
  assert.equal(t.settled, false)
})
