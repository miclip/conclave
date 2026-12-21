/**
 * The fifo recipe as conclave prints it, taken out of what was RENDERED and run for real (#489).
 *
 * The recipe is printed in three places -- the README, `conclave help`, and the warning the
 * console writes when stdin reaches EOF mid-run -- and each used to be pinned by a regex on its
 * spelling. A spelling pin cannot say whether the command works, and it cannot notice that the
 * three surfaces have drifted apart. So the tests that guard the recipe take it from the text an
 * operator actually reads, EXECUTE it the way an operator would (`... &`, then `$!`), and look
 * at the process it left behind in the real process table.
 *
 * #489 is why the process table matters. The holder used to be `tail -f /dev/null`, which is
 * indistinguishable from every other `tail -f /dev/null` on a machine, and a routine
 * `pkill -f "tail -f /dev/null$"` killed a live session's control channel. The property is
 * that the documented holder can be FOUND by its own name and is NOT found by that cleanup --
 * which is a claim about `ps`, not about the README, so it is checked against `ps`.
 */

import { strict as assert } from 'node:assert'
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..', '..')

/** The commands of one printed recipe, from `mkfifo` up to and including the backgrounded holder. */
export interface FifoRecipe {
  /** Everything run before the holder: creating the fifo and whatever the holder reads. */
  setup: string[]
  /** The holder command as printed, without its trailing `&`, e.g. `tail -f x > ctl`. */
  holder: string
  /** The holder's own command line, its redirect removed: what `ps` shows for it. */
  holderArgv: string
  /** The fifo the holder writes into, relative to where the recipe runs. */
  fifo: string
}

const ANSI = /\x1b\[[0-9;]*m/g

/**
 * The recipe in `text`, starting at its `mkfifo` and ending at the first `&` that backgrounds a
 * command (`2>&1` is not one: a backgrounding `&` is followed by whitespace, a backtick or the
 * end of the line).
 *
 * `wrapped` is for prose the console has wrapped to its width: a line break there is not a
 * command separator, so runs of whitespace collapse first. In a code block -- the README, help
 * -- a line break IS a separator, and `#` comments are dropped.
 */
export function extractFifoRecipe(text: string, where: string, opts: { wrapped?: boolean } = {}): FifoRecipe {
  let plain = text.replace(ANSI, '')
  const at = plain.search(/\bmkfifo /)
  assert.notEqual(at, -1, `${where} must still document the fifo recipe`)
  plain = plain.slice(at)
  if (opts.wrapped) plain = plain.replace(/\s+/g, ' ')
  else plain = plain.split('\n').map((l) => l.replace(/(^|\s)#.*$/, '')).join('\n')
  const amp = plain.search(/&(?=[\s`]|$)/)
  assert.notEqual(amp, -1, `${where} must background its holder with &`)
  const commands = plain
    .slice(0, amp)
    .split(/[;\n]/)
    .map((c) => c.trim())
    .filter(Boolean)
  const holder = commands.pop()
  assert.ok(holder, `${where} must print a holder command`)
  const redirect = /\s*>\s*(\S+)$/.exec(holder)
  assert.ok(redirect, `${where}: the holder must redirect into the fifo: ${holder}`)
  return { setup: commands, holder, holderArgv: holder.slice(0, redirect.index).trim(), fifo: redirect[1] ?? '' }
}

export function readmeText(): string {
  return readFileSync(join(ROOT, 'README.md'), 'utf8')
}

/** `conclave help`, rendered by the CLI rather than read out of its source. */
export function renderedHelp(): string {
  const r = spawnSync(process.execPath, [join(ROOT, 'bin', 'conclave.ts'), 'help'], {
    encoding: 'utf8',
    timeout: 60_000,
  })
  assert.equal(r.status, 0, 'conclave help must succeed')
  return r.stdout
}

/**
 * Run the recipe in `dir` exactly as printed -- setup, then `holder &` -- and return `$!`.
 *
 * The holder BLOCKS in its redirect until something opens the fifo's read end, which is how a
 * fifo works and is what `< ctl` does for a real session; until then its command line is still
 * the shell's. So the caller opens the read end before asking the process table about it. The
 * returned pid is the caller's to kill: `killHolder` in a `t.after`.
 */
export async function startFifoRecipe(dir: string, recipe: FifoRecipe): Promise<number> {
  const script = [...recipe.setup, `${recipe.holder} &`, 'echo $!'].join('\n')
  const sh = spawn('sh', ['-c', script], { cwd: dir, stdio: ['ignore', 'pipe', 'inherit'] })
  let out = ''
  // Not 'close': the backgrounded holder inherits this pipe and keeps it until its redirect
  // opens, which is not until a reader arrives. The first line is all there is to wait for.
  const firstLine = new Promise<string>((resolve, reject) => {
    sh.stdout.on('data', (d: Buffer) => {
      out += String(d)
      if (out.includes('\n')) resolve(out.slice(0, out.indexOf('\n')))
    })
    const bail = setTimeout(() => reject(new Error(`the recipe never printed $!: ${script}`)), 10_000)
    bail.unref()
  })
  const [code, line] = await Promise.all([new Promise<number | null>((r) => sh.once('exit', r)), firstLine])
  assert.equal(code, 0, `the recipe must run: ${script}`)
  const pid = Number(line.trim())
  assert.ok(Number.isInteger(pid) && pid > 0, `the recipe must leave a background job: ${JSON.stringify(line)}`)
  return pid
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export function killHolder(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // already gone
  }
}

/**
 * What `pid` IS: its own command line from `ps -o args=`, trimmed. A `pgrep` match says only
 * that SOME process's command line contains a string -- and the shell that started the holder
 * carries the whole recipe in its own `sh -c <script>`, so a match can be about the wrong
 * process. This is the identity a match is checked against. Empty when there is no such pid.
 */
export function psArgs(pid: number): string {
  const r = spawnSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() : ''
}

/** `pgrep -f <pattern>` against the real process table: the pids it matches, possibly none. */
export function pgrepFull(pattern: string): number[] {
  const r = spawnSync('pgrep', ['-f', pattern], { encoding: 'utf8' })
  if (r.status === 1) return []
  assert.equal(r.status, 0, `pgrep -f ${pattern} failed: ${r.stderr}`)
  return r.stdout.split('\n').filter(Boolean).map(Number)
}

/** A literal string as a `pgrep -f` (extended regex) pattern. */
export function literalPattern(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
