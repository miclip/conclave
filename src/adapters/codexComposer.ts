/**
 * Whether Codex's composer is what the next keystroke goes to, read off its screen (#601).
 *
 * Raw mode does not answer that: codex-cli 0.180.0 negotiates it before asking a signed-out user
 * to pick a sign-in method, where Enter chooses one. Nor does a menu being on screen: the recap is
 * drawn above a composer that still has the cursor, and with it open a paste and Enter submitted
 * the prompt. What told the recorded screens apart is where the CURSOR is, so that is the test: shown,
 * and inside the box the composer is drawn as. No menu is listed here, and no placeholder or footer
 * wording is needed to recognise the ordinary composer, because both change between releases. The
 * glyph may change too, and then the footer is what vouches for the box; see `vouchedFor`.
 *
 * Older releases draw no box (#606). With nothing to be inside, the wording is all there is to go
 * on, so for those it is required exactly; see `unboxed`.
 *
 * Recorded in `spikes/pty/fixtures/codex-0.180.0-startup.json`, and the older ones in
 * `codex-0.170.0-startup.json` and `codex-0.153.4-startup.json` beside it. The limit of it: a menu
 * that took the keyboard and left a visible cursor inside an intact composer would read as the composer.
 */

import { rowText, type Cell, type Screen } from '../process/terminalScreen.ts'

/** The composer's prompt glyph, on 0.180.0. */
const GLYPH = '\u203a'

/** Where the composer's text starts: past the glyph and its space, and the indent below them. */
const TEXT_COL = 2

/** A rule across the screen from its first column, in any of the horizontal line weights. */
function isRule(row: Cell[]): boolean {
  const text = rowText(row)
  return text.length >= row.length / 2 && /^([\u2500\u2501\u2550\u254c\u254d\u2504\u2505\u2508\u2509])\1*$/.test(text)
}

export function composerHasCursor(screen: Screen): boolean {
  return screen.cursorVisible && (boxed(screen) || unboxed(screen))
}

function boxed({ grid, cursor }: Screen): boolean {
  if (cursor.col < TEXT_COL) return false
  // The box AROUND THE CURSOR, not the last one drawn: a history above may hold rules and prompts
  // of its own, and a composer the cursor has left may still be on screen.
  let top = cursor.row
  while (top >= 0 && !isRule(grid[top]!)) top--
  let bottom = cursor.row
  while (bottom < grid.length && !isRule(grid[bottom]!)) bottom++
  if (top < 0 || bottom >= grid.length || top === bottom) return false
  const first = grid[top + 1]!
  if (first[1]?.ch !== ' ') return false
  return first[0]!.ch === GLYPH || vouchedFor(grid.slice(top + 1, bottom), grid.slice(bottom + 1), cursor.col)
}

/**
 * A box whose glyph is not the recorded one, which on its own is any field that asks for a line.
 *
 * Taken for the composer only when EMPTY -- one row, nothing solid after the glyph, the cursor at
 * the edit point -- and with the footer 0.180.0 draws under an empty composer below it. That footer
 * goes away once there is text, so a filled box under a new glyph has nothing to vouch for it and
 * is refused. So is `>`, the mark the recorded sign-in screen selects its options with.
 */
function vouchedFor(body: Cell[][], below: Cell[][], cursorCol: number): boolean {
  const row = body[0]!
  return (
    body.length === 1 &&
    cursorCol === TEXT_COL &&
    /[^\s\p{L}\p{N}>]/u.test(row[0]!.ch) &&
    rowText(row.slice(TEXT_COL), { skipDim: true }) === '' &&
    below.some((r) => rowText(r).includes('? for shortcuts'))
  )
}

/** What 0.170.0 and 0.153.4 draw, dim, in an empty composer. */
const PLACEHOLDER = 'Ask Codex to do anything'

/** The banner's title row, alone on its row; 0.153.4 draws a box round the banner. */
const BANNER = /^(?:\u2502| ) >_ OpenAI Codex \(v\d[^\s()]*\)(?:\s*\u2502)?$/

/** A banner row whose value has not arrived: 0.170.0's directory, or 0.153.4's model or directory. */
const LOADING = /^[\u2502\s]*(?:(?:model|directory):\s+)?loading(?:\s|$)/

/** The footers recorded under it: the shortcuts hint, or the model and the directory. */
const FOOTER = /^ {2}(?:(?:\u2190 for agents \u00b7 )?\? for shortcuts|\S.* \u00b7 [~/].*)$/

/**
 * The composer as 0.170.0 and 0.153.4 draw it: no rules, a blank row either side.
 *
 * Without the box this is a `\u203a` row, which is also how their menus mark a choice, so every part
 * recorded around it has to be there: the cursor at the edit point of an EMPTY composer, the exact
 * placeholder in dim, the banner above and a known footer below. One holding text is refused.
 *
 * A banner still loading is refused too. 0.153.4 draws a focused composer under one and then, for
 * a retired model, replaces it with a menu that says Enter confirms its choice; the recorded
 * composer it went on to keep had its model filled in by then.
 */
function unboxed({ grid, cursor }: Screen): boolean {
  const { row, col } = cursor
  const text = (r: number) => (grid[r] ? rowText(grid[r]) : '')
  if (col !== TEXT_COL || text(row) !== `${GLYPH} ${PLACEHOLDER}`) return false
  if (rowText(grid[row]!, { skipDim: true }) !== GLYPH) return false
  if (text(row - 1) !== '' || text(row + 1) !== '' || !FOOTER.test(text(row + 2))) return false
  let banner = row - 1
  while (banner >= 0 && !BANNER.test(text(banner))) banner--
  if (banner < 0) return false
  return !grid.slice(banner + 1, row).some((r) => LOADING.test(rowText(r)))
}

/**
 * Whether Codex is part way through a frame, by the synchronized-update brackets it draws inside.
 * They do not nest: one end closes however many begins came before it, and the recorded boot has
 * two. What is on screen then is neither the old screen nor the new one, so a cursor in the
 * composer is evidence of nothing until the frame ends.
 */
export function frameOpen(raw: string): boolean {
  return raw.lastIndexOf('\x1b[?2026h') > raw.lastIndexOf('\x1b[?2026l')
}
