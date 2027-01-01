/**
 * The thread that talks to the helper while `runInGroup` blocks: it starts the helper, feeds it the
 * request, follows its progress lines and passes back what it wrote. It sets no deadline and kills
 * nothing. `runInGroup` does both, so that a thread which stalls is covered as well.
 */

import { spawn } from 'node:child_process'
import { workerData } from 'node:worker_threads'
import { GROUP_RUNNER_HELPER, HELPER_PID, PGID, PHASE, readProgress, type HelperResult, type WorkerInput } from './groupRunner.ts'

const { request, shared, port } = workerData as WorkerInput

function advance(phase: number): void {
  Atomics.store(shared, PHASE.slot, phase)
  Atomics.notify(shared, PHASE.slot)
}

function finish(result: HelperResult): void {
  port.postMessage(result)
  advance(PHASE.done)
}

function start(): void {
  // No `execArgv`: an `--eval` or `--inspect-brk` this process was given is not the helper's.
  const helper = spawn(process.execPath, [GROUP_RUNNER_HELPER], { stdio: 'pipe' })
  Atomics.store(shared, HELPER_PID, helper.pid ?? 0)
  const stdout: Buffer[] = []
  const stderr: Buffer[] = []
  let failed: Error | undefined
  let head = Buffer.alloc(0)
  let started = false
  helper.stdout.on('data', (chunk: Buffer) => {
    stdout.push(chunk)
    if (started) return
    head = Buffer.concat([head, chunk])
    const { pgid } = readProgress(head)
    if (pgid === undefined) return
    started = true
    Atomics.store(shared, PGID, pgid)
    advance(PHASE.started)
  })
  helper.stderr.on('data', (chunk: Buffer) => stderr.push(chunk))
  helper.on('error', (e) => (failed = e))
  // Collected, so its pid may now be another process's.
  helper.on('exit', () => Atomics.store(shared, HELPER_PID, 0))
  // A helper that ends without reading its request is reported by how it ended, not by this.
  helper.stdin.on('error', () => {})
  helper.on('close', (status, signal) =>
    finish({
      status,
      signal,
      stdout: Buffer.concat(stdout),
      stderr: Buffer.concat(stderr).toString('utf8'),
      ...(failed ? { error: failed } : {}),
    }),
  )
  // Over stdin because a command can be longer than one argument may be, and it is the shell that
  // has to be refused for that rather than the helper.
  helper.stdin.end(JSON.stringify(request))
}

// `runInGroup` may have given up before this thread got here, and then nothing may be started.
if (Atomics.compareExchange(shared, PHASE.slot, PHASE.idle, PHASE.spawning) === PHASE.idle) {
  try {
    start()
  } catch (e) {
    finish({ status: null, signal: null, stdout: Buffer.alloc(0), stderr: '', error: e as Error })
  }
}
