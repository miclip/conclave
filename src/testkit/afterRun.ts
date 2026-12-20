/**
 * End a non-interactive console's input AFTER its run has ended -- never before -- and prove it.
 *
 * ## The rule (#472)
 *
 * A console driven from a stream outlives its run and ends at EOF, exactly as one at a terminal
 * outlives its run and ends at `/exit`. So a test that awaits `runSession` has to end the input
 * itself, and WHEN it does so decides which test it is:
 *
 *   - after the run's `run ended:` summary: the session ends cleanly with the run's own outcome,
 *     and the test exercises what it was written for;
 *   - before it: stdin reaches EOF mid-run, #191 tears the run down as `control_channel_closed`
 *     (or `control_channel_closed_on_answer`), and the test is now exercising the teardown.
 *
 * The second goes green just as easily, because most console assertions are about output that
 * was already produced before the EOF arrived. A repair that ended the input at the wrong moment
 * would silently convert the test into a different one. This helper exists so that cannot happen
 * quietly: it waits for the summary, only then ends the input, and FAILS if the session's record
 * says the run was torn down by its control channel anyway.
 *
 * Tests that are ABOUT #191 -- ending the input mid-run on purpose -- do not use this.
 */
import { strict as assert } from 'node:assert'
import { Writable } from 'node:stream'
import { resolveSession } from '../workspace/sessionRecord.ts'
import { waitFor } from './waitFor.ts'

/** The two endings #191 gives a run whose control channel closed under it. */
export const CONTROL_CHANNEL_CLOSED = new Set(['control_channel_closed', 'control_channel_closed_on_answer'])

/** The summary line the console draws when a run reaches its ending (`supervise`). */
const SUMMARY = /run ended: /g

/** What the console prints, and only prints, when EOF wins against a run still going. */
const MID_RUN_EOF = /stdin reached EOF while the run was still going/

const summaries = (text: string): number => text.match(SUMMARY)?.length ?? 0

/**
 * Await `running` with its input ended after `runs` more runs have printed their summary.
 *
 * Counted from the moment of the call, so a console that has already ended earlier runs is
 * waited on for the NEXT ones rather than satisfied by an old summary. Returns the exit code.
 *
 * If `running` settles before the summary appears (a refusal, a throw), the wait stops there
 * and the assertions below still run against whatever was recorded.
 */
export async function endAfterRunEnded(
  running: Promise<number>,
  input: { end(): unknown },
  opts: { text: () => string; dir: string; runs?: number; within?: number },
): Promise<number> {
  const target = summaries(opts.text()) + (opts.runs ?? 1)
  let settled = false
  void running.then(
    () => (settled = true),
    () => (settled = true),
  )
  await waitFor(() => settled || summaries(opts.text()) >= target, {
    within: opts.within ?? 30_000,
    describe: `${opts.runs ?? 1} run(s) to print their "run ended:" summary`,
  })
  input.end()
  const code = await running
  assertNotTornDown(opts.dir, opts.text())
  return code
}

/**
 * Fail if the session in `dir` ended on #191's teardown, in the record or on the console.
 *
 * The record is the authority; the console line is the backstop for a run whose record does not
 * carry an outcome at all.
 */
export function assertNotTornDown(dir: string, text: string): void {
  const found = resolveSession(dir)
  const reason = 'session' in found ? found.session.status.outcome?.reason : undefined
  assert.ok(
    reason === undefined || !CONTROL_CHANNEL_CLOSED.has(reason),
    `the input was ended before the run finished: the record says ${reason}, so this test exercised ` +
      `#191's teardown instead of what it was written for`,
  )
  assert.doesNotMatch(text, MID_RUN_EOF, 'the console diagnosed a mid-run EOF, so the input was ended too early')
}

/**
 * A console output that keeps what was written, for a launcher that used to throw it away.
 *
 * `endAfterRunEnded` needs to see the run's summary, and a test driving `main(['session', ...])`
 * into a sink had nothing to look at. Collecting it changes nothing the test asserts.
 */
export function textSink(): { stream: Writable; text: () => string } {
  const chunks: string[] = []
  const stream = new Writable({
    write(c, _e, cb) {
      chunks.push(String(c))
      cb()
    },
  })
  return { stream, text: () => chunks.join('') }
}
