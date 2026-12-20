/**
 * `conclave demo` without a terminal (#472).
 *
 * Since #472 a console with a held input outlives its run, so a demo launched from a script with
 * nobody to type `/exit` would wait forever for an EOF its caller may never send. The demo
 * supplies its own input when stdin is not a terminal, and ends it only after the run has
 * recorded its outcome. The shortcut -- an input that is already closed -- is the defect this
 * guards against: it arrives while the run is still going, and #191 tears the run down as
 * `control_channel_closed`.
 *
 * Driven through the real binary in a child process, because what is under test is how the
 * process ends: a demo that hung would never let `runDemo` return, and one torn down by its own
 * input would still exit 0.
 */
import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { resolveSession } from '../workspace/sessionRecord.ts'

const BIN = join(import.meta.dirname, '..', '..', 'bin', 'conclave.ts')

/** Run `conclave demo` with this stdin, and how it ended. Fails rather than hangs past `ms`. */
async function demo(stdin: 'pipe' | 'ignore', ms = 90_000): Promise<{ code: number | null; text: string }> {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', BIN, 'demo'], {
    stdio: [stdin, 'pipe', 'pipe'],
  })
  let text = ''
  child.stdout?.on('data', (d) => (text += d))
  child.stderr?.on('data', (d) => (text += d))
  // HELD, deliberately: the pipe's write end stays open and is never ended, which is the input
  // that used to end the demo with its run and would now hang it if the demo relied on EOF.
  const timer = setTimeout(() => child.kill('SIGKILL'), ms)
  const code = await new Promise<number | null>((resolve) => child.on('exit', (c) => resolve(c)))
  clearTimeout(timer)
  return { code, text: text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '') }
}

/** The record the demo wrote, found through the temporary directory its banner names. */
function recordOf(text: string) {
  const dir = text.match(new RegExp(`(${tmpdir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^\\s]*conclave-demo-[A-Za-z0-9]+|/[^\\s]*conclave-demo-[A-Za-z0-9]+)`))?.[1]
  assert.ok(dir, `the demo must name its working directory:\n${text}`)
  const found = resolveSession(dir)
  assert.ok('session' in found, `the demo must have recorded its session in ${dir}`)
  return found.session.status
}

for (const stdin of ['pipe', 'ignore'] as const) {
  test(`#472 a demo with no terminal (${stdin === 'pipe' ? 'a held pipe' : 'no stdin'}) exits after its run ends, not before and not never`, async () => {
    const { code, text } = await demo(stdin)
    assert.equal(code, 0, `the demo must exit on its own, and cleanly:\n${text.slice(-1500)}`)
    assert.match(text, /run ended: done/, 'the run reached its own ending first')
    assert.doesNotMatch(text, /stdin reached EOF while the run was still going/, 'and was not torn down by its input')
    const status = recordOf(text)
    assert.equal(status.outcome?.reason, 'done', 'the record ends on the run, not on a lost control channel')
    assert.equal(status.state, 'ended')
  })
}
