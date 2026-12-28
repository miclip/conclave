/**
 * What a terminal would SHOW after a stream of output -- the visible grid, not the bytes.
 *
 * Needed because neither CLI prints its screen: both redraw in place with cursor addressing,
 * so the same composer that holds `alpha one` may arrive as `alpha\x1b[9Gone`, an erase, and
 * a redraw three rows up. Matching the raw stream (or `plainScreen`, which only deletes the
 * escapes) answers "was this text ever written", which is a different question from "is it on
 * screen now" -- and the second is the one #560 needs answered about the composer.
 *
 * Deliberately small. It implements what the two CLIs were measured emitting on their redraw
 * path (cursor movement, erase in line and display, scrolling at the bottom, save/restore, and
 * the dim attribute, which is how Claude Code draws its composer placeholder) and ignores
 * everything else rather than guessing at it. A sequence it does not model can only make a
 * reading WRONG, so callers must treat what this returns as evidence to be checked against a
 * shape they expect, and refuse when the shape is not there -- never as the screen itself.
 *
 * Wide characters are counted as one column. That misplaces text on a row holding an emoji or
 * CJK; the rows the composer reader looks at hold neither unless the composer's own text does,
 * and then the reading is of text being present, which is the safe direction to be wrong in.
 */

export interface Cell {
  ch: string
  /** SGR 2 (faint). Claude Code draws the empty composer's placeholder this way. */
  dim: boolean
  /**
   * Offset in the raw stream of the sequence that last wrote or erased this cell, or -1 if
   * nothing has. What lets a caller ask whether a region was drawn AFTER some keystroke rather
   * than left over from before it -- the same picture, and different evidence (#560).
   */
  at: number
}

export interface Screen {
  grid: Cell[][]
  /** Where the cursor was left, zero-based. Claude Code parks it at the composer's edit point. */
  cursor: { row: number; col: number }
  /** DECTCEM. Hidden while a frame is being drawn, shown once it is done. */
  cursorVisible: boolean
}

// CSI with its private-marker prefix, params and final byte; OSC to BEL or ST; two-byte ESCs,
// Fp (`ESC 7`, `ESC 8`) included -- they were missed once, and printed as a stray `7` and `8`.
const TOKEN =
  // eslint-disable-next-line no-control-regex
  /\x1b\[([<>?=]?)([0-9;:]*)[ -/]*([@-~])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[P^_][^\x1b]*\x1b\\|\x1b[()*+][0-9A-Za-z]|\x1b[0-~]|[\x00-\x1f\x7f]|[^\x00-\x1f\x7f\x1b]+/g

/** Everything a terminal carries from one byte to the next. */
interface State {
  cols: number
  rows: number
  grid: Cell[][]
  r: number
  c: number
  dim: boolean
  saved: { r: number; c: number }
  // xterm's deferred wrap: writing the last column parks the cursor there, and only the NEXT
  // printable character wraps. Without it a full-width rule pushes the row below it down.
  pendingWrap: boolean
  visible: boolean
}

function blankRow(cols: number, at = -1): Cell[] {
  return Array.from({ length: cols }, () => ({ ch: ' ', dim: false, at }))
}

function freshState(cols: number, rows: number): State {
  return {
    cols,
    rows,
    grid: Array.from({ length: rows }, () => blankRow(cols)),
    r: 0,
    c: 0,
    dim: false,
    saved: { r: 0, c: 0 },
    pendingWrap: false,
    visible: true,
  }
}

/**
 * A copy that shares no mutable structure. Cells are never mutated in place -- every write
 * replaces the cell object -- so copying the rows is enough to keep the two apart.
 */
function cloneState(s: State): State {
  return { ...s, grid: s.grid.map((row) => row.slice()), saved: { ...s.saved } }
}

function snapshot(s: State): Screen {
  return { grid: s.grid, cursor: { row: s.r, col: s.c }, cursorVisible: s.visible }
}

/**
 * Whether the token at `p` could still become a different token once more of the stream arrives.
 *
 * Two ways. A token that reaches the end of what has arrived may be extended -- a text run, most
 * obviously. And a sequence that has not completed is tokenized as a FALLBACK -- a bare ESC, or
 * ESC and one byte -- with whatever followed it rendered as text; when its terminator arrives,
 * the same bytes are one sequence and the text was never there. An OSC title split after 70,000
 * characters did exactly that to a cached screen, filling rows with title text a fresh render
 * does not show. No length makes that safe, so the test is of the bytes, not of a margin: is
 * everything from `p` to the end still a prefix of a sequence that could complete?
 */
function provisional(raw: string, p: number, t: string): boolean {
  if (p + t.length >= raw.length) return true
  // Only a FALLBACK can be an open sequence, and a fallback is a bare ESC or ESC and one byte;
  // a complete sequence is longer and has already matched as itself.
  if (t.charCodeAt(0) !== 0x1b || t.length > 2) return false
  const reaches = (re: RegExp) => {
    re.lastIndex = p
    const m = re.exec(raw)
    return m !== null && m.index + m[0].length === raw.length
  }
  if (t.length === 1) return reaches(/\x1b[()*+]?/y)
  switch (t[1]) {
    case '[': return reaches(/\x1b\[[<>?=]?[0-9;:]*[ -/]*/y)
    case ']': return reaches(/\x1b\][^\x07\x1b]*\x1b?/y)
    case 'P': case '^': case '_': return reaches(/\x1b[P^_][^\x1b]*\x1b?/y)
    default: return false
  }
}

/**
 * Apply the tokens of `raw` from offset `from`, which must be a token boundary, and return where
 * it stopped: the next boundary.
 *
 * With `commit`, stops before the first `provisional` token, so what has been applied is final:
 * the same state rendering the whole eventual stream from the start would reach at that offset.
 * Without it, applies everything, which is the screen as it stands now. Offsets stamped on cells
 * are offsets into `raw`, so they mean the same thing however the work was split.
 */
function apply(s: State, raw: string, from: number, commit: boolean): number {
  const { cols, rows, grid } = s
  let now = 0
  const erased = (): Cell => ({ ch: ' ', dim: false, at: now })
  const clampR = (n: number) => Math.max(0, Math.min(rows - 1, n))
  const clampC = (n: number) => Math.max(0, Math.min(cols - 1, n))
  const lineFeed = () => {
    if (s.r === rows - 1) {
      grid.shift()
      grid.push(blankRow(cols, now))
    } else {
      s.r += 1
    }
  }

  const re = new RegExp(TOKEN.source, 'g')
  re.lastIndex = from
  let at = from
  for (let m = re.exec(raw); m !== null; m = re.exec(raw)) {
    // Every character matches some alternative, so tokens are contiguous from `from`.
    if (commit && provisional(raw, m.index, m[0])) break
    at = m.index + m[0].length
    const t = m[0]
    const final = m[3]
    now = m.index
    if (final !== undefined) {
      s.pendingWrap = false
      if (m[1]) {
        // Private-marker CSIs set modes; none of them move text. DECTCEM is the one read.
        if (m[1] === '?' && /(^|;)25($|;)/.test(m[2] ?? '') && (final === 'h' || final === 'l')) s.visible = final === 'h'
        continue
      }
      const params = (m[2] ?? '').split(/[;:]/).map((p) => (p === '' ? undefined : Number(p)))
      const n = params[0]
      const k = n === undefined || n === 0 ? 1 : n
      switch (final) {
        case 'A': s.r = clampR(s.r - k); break
        case 'B': case 'e': s.r = clampR(s.r + k); break
        case 'C': case 'a': s.c = clampC(s.c + k); break
        case 'D': s.c = clampC(s.c - k); break
        case 'E': s.r = clampR(s.r + k); s.c = 0; break
        case 'F': s.r = clampR(s.r - k); s.c = 0; break
        case 'G': case '`': s.c = clampC(k - 1); break
        case 'd': s.r = clampR(k - 1); break
        case 'H': case 'f':
          s.r = clampR((n ?? 1) - 1)
          s.c = clampC((params[1] ?? 1) - 1)
          break
        case 'K': {
          const lo = n === 1 || n === 2 ? 0 : s.c
          const hi = n === 1 ? s.c + 1 : cols
          for (let i = lo; i < hi && i < cols; i++) grid[s.r]![i] = erased()
          break
        }
        case 'J': {
          if (n === 2 || n === 3) {
            for (let i = 0; i < rows; i++) grid[i] = blankRow(cols, now)
          } else if (n === 1) {
            for (let i = 0; i < s.r; i++) grid[i] = blankRow(cols, now)
            for (let i = 0; i <= s.c && i < cols; i++) grid[s.r]![i] = erased()
          } else {
            for (let i = s.c; i < cols; i++) grid[s.r]![i] = erased()
            for (let i = s.r + 1; i < rows; i++) grid[i] = blankRow(cols, now)
          }
          break
        }
        case 'r': s.r = 0; s.c = 0; break // DECSTBM homes the cursor
        case 'm':
          for (const p of params.length ? params : [0]) {
            if (p === undefined || p === 0 || p === 22) s.dim = false
            else if (p === 2) s.dim = true
          }
          break
        default:
          break
      }
      continue
    }
    if (t === '\x1b7') { s.saved = { r: s.r, c: s.c }; continue }
    if (t === '\x1b8') { s.r = s.saved.r; s.c = s.saved.c; s.pendingWrap = false; continue }
    if (t === '\x1bM') { s.r = clampR(s.r - 1); continue }
    if (t.charCodeAt(0) === 0x1b) continue
    if (t === '\r') { s.c = 0; s.pendingWrap = false; continue }
    if (t === '\n' || t === '\x0b' || t === '\x0c') { lineFeed(); s.pendingWrap = false; continue }
    if (t === '\b') { s.c = clampC(s.c - 1); s.pendingWrap = false; continue }
    if (t.length === 1 && (t.charCodeAt(0) < 0x20 || t === '\x7f')) continue
    for (const ch of t) {
      if (s.pendingWrap) {
        s.c = 0
        lineFeed()
        s.pendingWrap = false
      }
      grid[s.r]![s.c] = { ch, dim: s.dim, at: now }
      if (s.c === cols - 1) s.pendingWrap = true
      else s.c += 1
    }
  }
  return at
}

export function renderScreen(raw: string, cols: number, rows: number): Screen {
  const s = freshState(cols, rows)
  apply(s, raw, 0, false)
  return snapshot(s)
}

/**
 * `renderScreen` over a stream that only grows, without re-rendering all of it every time (#560).
 *
 * `PtyProcess.output` is the whole session and is never truncated, and the #174 retry reads the
 * composer on every 50 ms poll. Rendering 20 MB from the start was measured at 215-322 ms per
 * call, which turns a 4 s wait into a busy loop. This keeps the terminal state at a committed
 * offset and renders only from there, on a copy: the result is the screen `renderScreen(raw)`
 * would give, cell offsets included, and the history is never cut.
 *
 * What is committed is only what can no longer change -- see `provisional`. A sequence still
 * open stays uncommitted, however long, and is re-read on every call until it completes or
 * becomes impossible. That is correct and can be slow: a stream that opens an OSC and never
 * closes it is rendered from that point on every read. Neither CLI does that.
 *
 * A stream that got SHORTER is not this one, and a new size is a different terminal; either
 * starts over from offset 0 rather than guessing.
 */
export class ScreenModel {
  #state: State
  #committed = 0
  #seen = 0

  constructor(cols: number, rows: number) {
    this.#state = freshState(cols, rows)
  }

  /** The offset committed state has reached. */
  get committedAt(): number {
    return this.#committed
  }

  render(raw: string, cols: number, rows: number): Screen {
    if (cols !== this.#state.cols || rows !== this.#state.rows || raw.length < this.#seen) {
      this.#state = freshState(cols, rows)
      this.#committed = 0
    }
    this.#seen = raw.length
    this.#committed = apply(this.#state, raw, this.#committed, true)
    const view = cloneState(this.#state)
    apply(view, raw, this.#committed, false)
    return snapshot(view)
  }
}

/** A row as text, trailing blanks dropped. */
export function rowText(row: Cell[], { skipDim = false } = {}): string {
  return row
    .map((cell) => (skipDim && cell.dim ? ' ' : cell.ch))
    .join('')
    .replace(/\s+$/, '')
}
