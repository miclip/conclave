/**
 * PTY process lifecycle.
 *
 * Byte-level behaviour is ported from spikes/common/ptydriver.py, which drove real
 * Claude Code and Codex sessions successfully. The parts that look arbitrary are not:
 * each was established by a spike and is cited below. The public surface is new; the
 * spike's architecture deliberately does not come with it.
 *
 * This module moves BYTES and owns process lifetime. It does not know what any of those
 * bytes mean -- what is matched here only proves a child is alive and negotiated a terminal,
 * never semantics or turn boundaries.
 */

import { EventEmitter } from 'node:events'
import type { Env } from './childenv.ts'

// Neither CLI uses the alternate screen buffer: Claude Code 2.1.222 and Codex 0.146.0
// both render inline with cursor-addressed redraws. Bracketed paste is the reliable
// "this is a real interactive raw-mode UI" signal -- a piped or headless run has no
// reason to enable it. Testing for ?1049h reports a false negative on both.
//
// `kittyKeyboard` is a PATTERN where the others are literals, and that is not decoration
// (#239). It was the literal ESC[>7u and neither CLI has ever sent that: both emit ESC[>5u,
// measured on Claude Code 2.1.261 and Codex 0.153.4. The number is a flags BITMASK, so
// naming one combination of bits is the kind of claim that goes stale by itself -- an
// upstream may legitimately change which bits it asks for, which is how 7 became wrong.
// What is decisive is that the protocol was negotiated at all, so the value is not read.
//
// The dead literal cost nothing YET, and that is the hazard rather than the reassurance:
// `isInteractive` is an OR over three markers and the other two still match, so detection
// kept giving the right answer by way of its neighbours. It becomes load-bearing the moment
// that OR narrows -- and the failure would then read as "interactivity detection broke"
// rather than as a constant that was wrong from the day it was written.
export const TUI_MARKERS: Record<string, string | RegExp> = {
  altScreen: '[?1049h',
  bracketedPaste: '[?2004h',
  focusEvents: '[?1004h',
  hideCursor: '[?25l',
  // eslint-disable-next-line no-control-regex
  kittyKeyboard: /\x1b\[>[0-9;]*u/,
}

export const DECISIVE_TUI_MARKERS = ['bracketedPaste', 'focusEvents', 'kittyKeyboard'] as const

const ANSI_RE =
  // eslint-disable-next-line no-control-regex
  /\[[0-9;?>=]*[ -/]*[@-~]|[\]P^_].*?(?:|\\)|[@-Z\\-_]/gs

export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '')
}

/** TUIs wrap and redraw, so a literal match against raw output gives false negatives. */
export function squash(s: string): string {
  return stripAnsi(s).replace(/\s+/g, '')
}

/**
 * A pty buffer with escape sequences removed and whitespace collapsed.
 *
 * Shared, because there were two copies and they had already drifted: one wrote the OSC
 * alternative as an EMPTY character class followed by a literal bracket, which matches
 * nothing, so terminal-title writes survived into text that was then pattern-matched. A
 * title containing "trust this folder" would have been read as the folder-trust dialog.
 */
export function plainScreen(raw: string): string {
  return raw
    .replace(/\u001b\[[0-9;?]*[a-zA-Z]|\u001b[()][A-Z0-9]|\u001b[\]][^\u0007]*\u0007/g, ' ')
    .replace(/[^\S\n]+/g, ' ')
}

export interface PtyOptions {
  file: string
  args: string[]
  cwd: string
  /** Required and fully constructed. See process/childenv.ts -- never process.env. */
  env: Env
  rows?: number
  cols?: number
}

export type ExitReason = 'graceful' | 'sigterm' | 'sigkill' | 'spontaneous'

export interface ExitInfo {
  exitCode: number
  signal?: number | undefined
  reason: ExitReason
}

/** How the process ended, from the adapter's point of view. */
export interface PtyProcessEvents {
  data: [string]
  exit: [ExitInfo]
}

export class PtyProcess extends EventEmitter<PtyProcessEvents> {
  #pty: any
  #buffer = ''
  #lastOutputAt = Date.now()
  #alive = true
  #exit: ExitInfo | undefined
  #requestedReason: ExitReason | undefined
  #markers = new Set<string>()
  // The grid the child is drawing on, which is what turns `output` into a screen (#560).
  #cols: number
  #rows: number

  private constructor(pty: any, cols: number, rows: number) {
    super()
    this.#pty = pty
    this.#cols = cols
    this.#rows = rows
    pty.onData((chunk: string) => {
      this.#buffer += chunk
      this.#lastOutputAt = Date.now()
      for (const [name, seq] of Object.entries(TUI_MARKERS)) {
        if (this.#markers.has(name)) continue
        if (typeof seq === 'string' ? chunk.includes(seq) : seq.test(chunk)) this.#markers.add(name)
      }
      this.emit('data', chunk)
    })
    pty.onExit(({ exitCode, signal }: { exitCode: number; signal?: number }) => {
      this.#alive = false
      this.#exit = {
        exitCode,
        signal,
        // An exit we did not ask for is spontaneous, and that distinction matters:
        // close() must not manufacture an outcome for a child that died on its own.
        reason: this.#requestedReason ?? 'spontaneous',
      }
      this.emit('exit', this.#exit!)
    })
  }

  static async spawn(opts: PtyOptions): Promise<PtyProcess> {
    const { default: pty } = await import('node-pty')
    const cols = opts.cols ?? 120
    const rows = opts.rows ?? 40
    const child = pty.spawn(opts.file, opts.args, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd: opts.cwd,
      env: opts.env,
    })
    return new PtyProcess(child, cols, rows)
  }

  get pid(): number {
    return this.#pty.pid
  }

  get alive(): boolean {
    return this.#alive
  }

  get exitInfo(): ExitInfo | undefined {
    return this.#exit
  }

  get output(): string {
    return this.#buffer
  }

  /** When the child last wrote anything, or when it was spawned if it has not. */
  get lastOutputAt(): number {
    return this.#lastOutputAt
  }

  /** The terminal size the child was given, and last resized to. */
  get size(): { cols: number; rows: number } {
    return { cols: this.#cols, rows: this.#rows }
  }

  get markers(): string[] {
    return [...this.#markers]
  }

  /** True once the child has negotiated a raw-mode interactive UI. */
  get isInteractive(): boolean {
    return DECISIVE_TUI_MARKERS.some((m) => this.#markers.has(m))
  }

  /**
   * True once the child has advertised BRACKETED PASTE specifically.
   *
   * Deliberately not `isInteractive`, which any of three decisive markers satisfies. A child
   * that negotiated focus events or the kitty keyboard protocol has said nothing about how it
   * treats ESC[200~, and wrapping a payload in a framing the receiver does not parse would put
   * the literal escape sequences into its composer. Only this marker licenses that.
   */
  get bracketedPaste(): boolean {
    return this.#markers.has('bracketedPaste')
  }

  write(data: string): void {
    if (!this.#alive) throw new Error('write to a dead pty')
    this.#pty.write(data)
  }

  resize(cols: number, rows: number): void {
    if (!this.#alive) return
    this.#pty.resize(cols, rows)
    this.#cols = cols
    this.#rows = rows
  }

  /** Resolves when `predicate` sees the accumulated output, or on timeout/exit. */
  waitForOutput(predicate: (all: string) => boolean, timeoutMs: number): Promise<boolean> {
    if (predicate(this.#buffer)) return Promise.resolve(true)
    return new Promise((resolve) => {
      const done = (v: boolean) => {
        clearTimeout(timer)
        this.off('data', onData)
        this.off('exit', onExit)
        resolve(v)
      }
      const onData = () => {
        if (predicate(this.#buffer)) done(true)
      }
      const onExit = () => done(predicate(this.#buffer))
      const timer = setTimeout(() => done(false), timeoutMs)
      this.on('data', onData)
      this.on('exit', onExit)
    })
  }

  /**
   * Resolves at the child's next output or its exit, or after `ms`. Ask only of a live child.
   *
   * The time running out is reported one turn of the event loop later, after any output that is
   * already waiting to be read: when this process has been held up, timers run before reads do.
   */
  waitForActivity(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this.off('data', done)
        this.off('exit', done)
        resolve()
      }
      const timer = setTimeout(() => setImmediate(done), ms)
      this.on('data', done)
      this.on('exit', done)
    })
  }

  /**
   * Resolves once the child has emitted nothing for `quietMs`. Spike-grade only: it samples the
   * buffer once per `quietMs`, so the answer can come nearly two intervals after the last output,
   * and overrun `maxWaitMs` by one. A caller with a deadline wants `lastOutputAt`.
   */
  async waitQuiet(quietMs: number, maxWaitMs: number): Promise<boolean> {
    const deadline = Date.now() + maxWaitMs
    let lastLength = -1
    while (Date.now() < deadline) {
      lastLength = this.#buffer.length
      await new Promise((r) => setTimeout(r, quietMs))
      if (!this.#alive) return false
      if (this.#buffer.length === lastLength) return true
    }
    return false
  }

  /**
   * Always SIGTERM and wait before escalating. SIGKILL leaves no transcript at all,
   * while SIGTERM leaves a truncated but real one -- verified in spike 3. Escalating
   * early discards the only durable record of the session.
   */
  async terminate(opts: { graceMs?: number; killAfterMs?: number } = {}): Promise<ExitInfo> {
    const { graceMs = 5000, killAfterMs = 5000 } = opts
    if (!this.#alive) return this.#exit!

    const exited = new Promise<ExitInfo>((resolve) => this.once('exit', resolve))

    this.#requestedReason = 'sigterm'
    try {
      this.#pty.kill('SIGTERM')
    } catch {
      /* already gone */
    }

    const timedOut = Symbol('timeout')
    const first = await Promise.race([
      exited,
      new Promise<typeof timedOut>((r) => setTimeout(() => r(timedOut), graceMs)),
    ])
    if (first !== timedOut) return first as ExitInfo

    this.#requestedReason = 'sigkill'
    try {
      this.#pty.kill('SIGKILL')
    } catch {
      /* already gone */
    }
    const second = await Promise.race([
      exited,
      new Promise<typeof timedOut>((r) => setTimeout(() => r(timedOut), killAfterMs)),
    ])
    if (second === timedOut) {
      throw new Error(`pty ${this.pid} survived SIGKILL`)
    }
    return second as ExitInfo
  }
}
