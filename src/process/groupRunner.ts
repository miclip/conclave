/**
 * Run a shell command in a process group of its own, and end the group before returning.
 *
 * `spawnSync`'s `timeout` signals the shell and nothing the shell started, so a check stopped at
 * its limit left its test suite running, and writing, in a checkout the run had moved on from
 * (#463). Signalling a group needs `detached` and an event loop, and the callers -- `capture`,
 * review and `integrateSeat` -- need a synchronous answer. So the loop is in a helper process,
 * `src/process/groupRunnerHelper.ts`, and this waits for that.
 *
 * A group is gone when no member is left in any state but zombie. A zombie has already exited: it
 * runs nothing, writes nothing and holds no file open, and all that remains is an entry its parent
 * has not collected. A group that is not gone, or cannot be shown to be, comes back `uncontained`,
 * and no check passes with that (`not_contained` in `src/process/checkEnding.ts`).
 *
 * What it cannot reach: a process that left the group (`setsid`, a daemon, a job started under
 * `set -m`), and the group itself if the helper is killed with SIGKILL.
 */

import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { Uncontained } from './checkEnding.ts'

export const GROUP_RUNNER_HELPER = fileURLToPath(new URL('./groupRunnerHelper.ts', import.meta.url))

export interface GroupRequest {
  command: string
  cwd: string
  /** 0 is no limit, as it is to `spawnSync`. */
  timeoutMs: number
  /** Bytes of stdout and stderr TOGETHER, which is how `spawnSync` counts `maxBuffer`. */
  maxBuffer: number
}

/** The helper's first line of output. The captured stdout and then stderr follow it, as bytes. */
export interface GroupReport {
  status: number | null
  signal: string | null
  /** An errno name, as `spawnSync` would have put on its `error`. */
  errorCode?: string
  stdoutBytes: number
  uncontained?: Uncontained
}

/** The part of `spawnSync`'s result the check runners read, with the same meanings. */
export interface GroupResult {
  status: number | null
  signal: string | null
  error?: Error
  stdout: string
  stderr: string
  uncontained?: Uncontained
}

export function runInGroup(request: GroupRequest): GroupResult {
  // The request goes over stdin because a command can be longer than one argument may be, and it
  // is the shell that has to be refused for that rather than the helper. No `execArgv`: an
  // `--eval` or `--inspect-brk` this process was given is not the helper's.
  const r = spawnSync(process.execPath, [GROUP_RUNNER_HELPER], {
    input: JSON.stringify(request),
    maxBuffer: Infinity,
  })
  const none = { status: null, signal: null, stdout: '', stderr: '' }
  if (r.error) return { ...none, error: r.error }
  const headerEnd = r.stdout.indexOf('\n')
  if (headerEnd < 0) {
    if (r.signal) return { ...none, signal: r.signal }
    const why = r.stderr.toString('utf8').trim()
    return { ...none, error: new Error(`the check runner exited ${r.status} without a report: ${why}`) }
  }
  const report = JSON.parse(r.stdout.toString('utf8', 0, headerEnd)) as GroupReport
  const body = r.stdout.subarray(headerEnd + 1)
  return {
    status: report.status,
    signal: report.signal,
    ...(report.errorCode === undefined
      ? {}
      : {
          error: Object.assign(new Error(`spawnSync /bin/sh ${report.errorCode}`), { code: report.errorCode }),
        }),
    stdout: body.toString('utf8', 0, report.stdoutBytes),
    stderr: body.toString('utf8', report.stdoutBytes),
    ...(report.uncontained ? { uncontained: report.uncontained } : {}),
  }
}
