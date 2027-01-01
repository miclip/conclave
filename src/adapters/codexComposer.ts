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
 * Recorded in `spikes/pty/fixtures/codex-0.180.0-startup.json`. The limit of it: a menu that took
 * the keyboard and left a visible cursor inside an intact composer would read as the composer.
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

export function composerHasCursor({ grid, cursor, cursorVisible }: Screen): boolean {
  if (!cursorVisible || cursor.col < TEXT_COL) return false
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

/**
 * What the screen says, for an error: its rows top to bottom, without the blank ones and the ones
 * that are only line art.
 *
 * Every row and not a tail of the stream. Codex repaints only the cells that changed, so the
 * stream's last lines are fragments, and it still holds screens that are gone.
 */
export function screenLines({ grid }: Screen): string[] {
  return grid.map((row) => rowText(row).trim()).filter((line) => /[\p{L}\p{N}]/u.test(line))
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
