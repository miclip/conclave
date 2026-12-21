/**
 * A whole session in a process of its own, whose teardown awaits something nothing references (#493).
 *
 *   node src/testkit/unheldTeardown.fixture.ts <repo>
 *
 * Driven by `src/repl/session.test.ts`. `runSession` promises that the process cannot drain and
 * exit partway through its teardown, before `ended` is written. That is a claim about a process
 * with nothing else on its loop, so it cannot be asked inside the test runner, whose own pipes
 * keep the loop alive whatever the console does.
 *
 * Two things here are load-bearing:
 *
 *   - `main()` is NOT awaited at the top level. Node reports an unsettled top-level await as exit
 *     13; the hazard is a process that leaves with 0 and says nothing.
 *   - The launcher must give this process files or nothing for stdio. A pipe or an IPC channel is
 *     a handle, and would hold the loop open on the console's behalf.
 *
 * `RESOURCES_PREFIX` marks the line saying what was keeping the loop alive when the wait began, so
 * the test can tell when something other than the console has started doing it.
 */

import { realpathSync, writeSync } from 'node:fs'
import { PassThrough, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { NO_DEADLINE_CLOCKS } from '../registry/types.ts'
import { AgentRegistry } from '../registry/registry.ts'
import { runSession } from '../repl/session.ts'
import { FakeRotationSession } from '../rotation/fakeSession.ts'
import { endAfterRunEnded } from './afterRun.ts'

export const RESOURCES_PREFIX = 'unheld teardown, active resources: '

function registry(): AgentRegistry {
  const r = new AgentRegistry()
  const seats = {
    codex: new FakeRotationSession('advisor', 'codex', ['Do it.', 'DONE']),
    claude: new FakeRotationSession('impl', 'claude', ['ack', 'Did it.']),
  }
  for (const [agent, session] of Object.entries(seats)) {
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
      create: async () => session,
    })
  }
  return r
}

async function main(dir: string): Promise<number> {
  // Written through as it arrives, so the log holds whatever was said before a silent exit.
  let text = ''
  const output = new Writable({
    write(chunk, _encoding, done) {
      text += String(chunk)
      writeSync(1, String(chunk))
      done()
    },
  })
  const input = new PassThrough()
  const running = runSession({
    cwd: dir,
    goal: 'Keep the work moving.',
    lead: 'codex',
    implementer: 'claude',
    rounds: 3,
    checks: [],
    registry: registry(),
    input,
    output,
    beforeEndedRecorded: async () => {
      writeSync(1, `\n${RESOURCES_PREFIX}${JSON.stringify(process.getActiveResourcesInfo())}\n`)
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 200).unref()
      })
    },
  })
  return endAfterRunEnded(running, input, { text: () => text, dir })
}

/**
 * Only when this file IS the program: the test imports it for `RESOURCES_PREFIX`.
 *
 * NOT `import.meta.main`, which Node added in v24.2.0. `engines` says >=24.0.0 and CI runs 24.0.2,
 * where it is `undefined`: `main()` never runs and the child exits 0 having done nothing. Realpath
 * on both sides, as `invokedDirectly` in `bin/conclave.ts` does it.
 */
function invokedDirectly(): boolean {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (invokedDirectly()) {
  const dir = process.argv[2]
  if (!dir) throw new Error('usage: unheldTeardown.fixture.ts <repo>')
  void main(dir).then((code) => {
    process.exitCode = code
  })
}
