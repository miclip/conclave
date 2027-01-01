/**
 * Run a shell command in a process group of its own, and end the group before returning.
 *
 * `spawnSync`'s `timeout` signals the shell and nothing the shell started, so a check stopped at
 * its limit left its test suite running, and writing, in a checkout the run had moved on from
 * (#463). Signalling a group needs `detached` and an event loop, and the callers -- `capture`,
 * review and `integrateSeat` -- need a synchronous answer. So the loop is in a helper process,
 * `src/process/groupRunnerHelper.ts`, and this waits for that.
 *
 * The wait is bounded, because a helper that stalled reading its request once held the whole
 * orchestrator (#587). `spawnSync` cannot do it: its one `timeout` would have to cover both the
 * start, which is always bounded, and the check, which at `timeoutMs: 0` is not. So a worker thread,
 * `src/process/groupRunnerWorker.ts`, runs the helper, and this thread waits on shared memory with a
 * separate bound for each. A helper that outstays one is killed and the result is `stalled`.
 *
 * A group is gone when no member is left in any state but zombie. A zombie has already exited: it
 * runs nothing, writes nothing and holds no file open, and all that remains is an entry its parent
 * has not collected. A group that is not gone, or cannot be shown to be, comes back `uncontained`,
 * and no check passes with that (`not_contained` in `src/process/checkEnding.ts`). That holds for a
 * helper that was killed too, by this or by anything else: its group is ended from here, and if it
 * died between launching the check and saying which group that was, containment is unverified.
 *
 * What it cannot reach: a process that left the group (`setsid`, a daemon, a job started under
 * `set -m`); a check whose helper died before naming its group, which is reported and may still be
 * running; the group, if the helper and this process are both killed; and, at `timeoutMs: 0`, a
 * helper that stalls after the check has started, because nothing then says how long is too long.
 */

import { fileURLToPath } from 'node:url'
import { MessageChannel, receiveMessageOnPort, Worker, type MessagePort } from 'node:worker_threads'
import type { Stalled, Uncontained } from './checkEnding.ts'
import { backstopMs, KILL_WAIT_MS, POLL_MS, remaining, signalGroup } from './groupCleanup.ts'

export const GROUP_RUNNER_HELPER = fileURLToPath(new URL('./groupRunnerHelper.ts', import.meta.url))
export const GROUP_RUNNER_WORKER = new URL('./groupRunnerWorker.ts', import.meta.url)

/** From asking for a check to being told it is running. Generous: it is for a stall, not a slow start. */
export const STARTUP_MS = 30_000
/** How long a killed helper's last output may take to arrive. */
const DRAIN_MS = 2_000

export interface GroupRequest {
  command: string
  cwd: string
  /** 0 is no limit, as it is to `spawnSync`. */
  timeoutMs: number
  /** Bytes of stdout and stderr TOGETHER, which is how `spawnSync` counts `maxBuffer`. */
  maxBuffer: number
}

/** The helper's first line of output after its progress. The captured stdout and then stderr follow it, as bytes. */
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
  /** The helper outstayed a bound and was killed. How the check ended is not known. */
  stalled?: Stalled
  stdout: string
  stderr: string
  uncontained?: Uncontained
}

/** Slots in the memory shared with the worker. `PHASE.slot` only moves forward, or to `abandoned`. */
export const PHASE = { slot: 0, abandoned: -1, idle: 0, spawning: 1, started: 2, done: 3 } as const
/** 0 until there is a helper, and again once it has ended. */
export const HELPER_PID = 1
export const PGID = 2

export interface WorkerInput {
  request: GroupRequest
  shared: Int32Array
  port: MessagePort
}

/** How the helper process ended and everything it wrote. */
export interface HelperResult {
  status: number | null
  signal: string | null
  /** Arrives as a plain `Uint8Array`, which is what a `Buffer` becomes when it is posted. */
  stdout: Uint8Array
  stderr: string
  error?: Error
}

/** What the helper's output says so far. `report` is where the report begins, once it is all there. */
export function readProgress(out: Buffer): { launching: boolean; pgid?: number; report?: number } {
  const first = /^launching\n(?:started (\d+)\n)?/.exec(out.toString('latin1', 0, 64))
  const at = first?.[0].length ?? 0
  return {
    launching: first !== null,
    ...(first?.[1] ? { pgid: Number(first[1]) } : {}),
    ...(out.indexOf('\n', at) < 0 ? {} : { report: at }),
  }
}

/** Whether the run got as far as `phase` within `ms`. */
function reached(shared: Int32Array, phase: number, ms: number): boolean {
  const deadline = performance.now() + ms
  for (;;) {
    const now = Atomics.load(shared, PHASE.slot)
    if (now >= phase) return true
    const left = deadline - performance.now()
    if (left <= 0) return false
    Atomics.wait(shared, PHASE.slot, now, left)
  }
}

/** End the group of a helper that can no longer do it. No SIGTERM: the time for that has gone. */
function endOrphanedGroup(pgid: number): Uncontained | undefined {
  const pause = new Int32Array(new SharedArrayBuffer(4))
  const deadline = performance.now() + KILL_WAIT_MS
  signalGroup(pgid, 'SIGKILL')
  for (;;) {
    const left = remaining(pgid)
    if (!left || performance.now() >= deadline) return left
    Atomics.wait(pause, 0, 0, POLL_MS)
  }
}

/** What a helper that ended without a report left behind, once that has been ended if it can be. */
function settle(launching: boolean, pgid: number | undefined): { uncontained?: Uncontained } {
  if (pgid !== undefined) {
    const uncontained = endOrphanedGroup(pgid)
    return uncontained ? { uncontained } : {}
  }
  if (!launching) return {}
  return { uncontained: { survivors: [], verifyError: 'its runner died without saying which group it started' } }
}

export function runInGroup(request: GroupRequest, startupMs = STARTUP_MS): GroupResult {
  const shared = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT))
  const { port1, port2 } = new MessageChannel()
  const input: WorkerInput = { request, shared, port: port2 }
  const worker = new Worker(GROUP_RUNNER_WORKER, { workerData: input, transferList: [port2], execArgv: [] })
  worker.unref()
  // Already accounted for: a worker that fails never gets to `started`, and that is a stall. This is
  // only so that its `error` event, which arrives after the return, is not thrown.
  worker.on('error', () => {})
  const none = { status: null, signal: null, stdout: '', stderr: '' }

  let stalled: Stalled | undefined
  if (!reached(shared, PHASE.started, startupMs)) stalled = { phase: 'startup', limitMs: startupMs }
  else if (!reached(shared, PHASE.done, backstopMs(request.timeoutMs))) {
    stalled = { phase: 'check', limitMs: backstopMs(request.timeoutMs) }
  }
  try {
    if (stalled) {
      const phase = Atomics.compareExchange(shared, PHASE.slot, PHASE.idle, PHASE.abandoned)
      if (phase === PHASE.idle) return { ...none, stalled }
      const pid = Atomics.load(shared, HELPER_PID)
      // Signalling 0 would be signalling this process's own group.
      if (pid > 0) killHelper(pid)
      // Its last lines may be written and not yet read, and they say whether a check exists.
      reached(shared, PHASE.done, DRAIN_MS)
    }
    const r = (receiveMessageOnPort(port1) as { message: HelperResult } | undefined)?.message
    if (!r) return { ...none, ...(stalled ? { stalled } : {}), ...settle(true, Atomics.load(shared, PGID) || undefined) }
    const out = Buffer.from(r.stdout.buffer, r.stdout.byteOffset, r.stdout.byteLength)
    const { launching, pgid, report } = readProgress(out)
    if (stalled) return { ...none, stalled, ...settle(launching, pgid) }
    if (r.error) return { ...none, error: r.error }
    if (report === undefined) {
      const ended = r.signal
        ? { signal: r.signal }
        : { error: new Error(`the check runner exited ${r.status} without a report: ${r.stderr.trim()}`) }
      return { ...none, ...ended, ...settle(launching, pgid) }
    }
    return resultOf(out.subarray(report))
  } finally {
    port1.close()
    if (stalled) void worker.terminate()
  }
}

function killHelper(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Ended on its own since the bound passed, which the drain is about to show.
  }
}

/** A report and the output that follows it, as `spawnSync` would have returned them. */
function resultOf(out: Buffer): GroupResult {
  const headerEnd = out.indexOf('\n')
  const report = JSON.parse(out.toString('utf8', 0, headerEnd)) as GroupReport
  const body = out.subarray(headerEnd + 1)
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
