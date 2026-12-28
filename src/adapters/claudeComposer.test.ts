/**
 * Reading Claude Code's composer off the screen (#560), against what 2.1.358 actually drew.
 *
 * The recording is raw pty output from the installed CLI, one entry per keystroke group, made by
 * two ad-hoc probe runs on 2026-12-28 (see the fixture's `note`). Replaying it here pins the
 * reader to the program's real redraws -- partial updates, erases, cursor moves -- rather than to
 * a picture of them, which is the only kind of test that could notice the reader being wrong
 * about a frame it has never seen.
 *
 * What it cannot notice is a NEWER CLI drawing differently. That is the probe's job, and the
 * reader is built to read such a screen as `unknown`, which refuses the retry rather than typing.
 */

import { strict as assert } from 'node:assert'
import test from 'node:test'
import { readFileSync } from 'node:fs'

import { readComposer } from './claude.ts'
import { renderScreen, rowText } from '../process/terminalScreen.ts'

interface Recording {
  version: string
  cols: number
  rows: number
  recordings: { name: string; phases: { name: string; sent: string; raw: string }[] }[]
}

const FIXTURE = JSON.parse(
  readFileSync(new URL('../../spikes/pty/fixtures/claude-2.1.358-composer.json', import.meta.url), 'utf8'),
) as Recording

/** The screen as it stood after `phase` of `recording`: everything up to and including it. */
function upTo(recording: string, phase: string): string {
  const rec = FIXTURE.recordings.find((r) => r.name === recording)
  assert.ok(rec, `no recording ${recording}`)
  const at = rec.phases.findIndex((p) => p.name === phase)
  assert.notEqual(at, -1, `no phase ${phase} in ${recording}`)
  return rec.phases.slice(0, at + 1).map((p) => p.raw).join('')
}

/** The reading without its offset, which only says where in the stream the box was drawn. */
function bare(r: ReturnType<typeof readComposer>): Record<string, unknown> {
  const { drawnAt: _, ...rest } = r
  return rest
}

const read = (recording: string, phase: string) =>
  bare(readComposer(upTo(recording, phase), FIXTURE.cols, FIXTURE.rows))

const RULE = '\u2500'.repeat(60)
/** A one-row composer box holding `row` after the glyph, with the cursor left at `col` (1-based). */
const box = (row: string, col: number, show = true) =>
  `${RULE}\r\n\u276f ${row}\r\n${RULE}\r\n  footer\x1b[2;${col}H${show ? '\x1b[?25h' : '\x1b[?25l'}`

test('#560 the recording is of the version the fix comment names', () => {
  assert.equal(FIXTURE.version, '2.1.358')
})

test('#560 a fresh composer showing its DIM placeholder reads as empty', () => {
  // `❯ Try "refactor session.ts"`, drawn faint. Read as text, it would have the retry Ctrl+C an
  // empty composer -- which arms "ctrl+c again to exit" -- and then refuse a healthy seat.
  assert.deepEqual(read('editing-keys', 'boot'), { state: 'empty' })
})

test('#560 the prompt Esc put back after interrupting a turn reads as that prompt', () => {
  // The defect itself, as the CLI drew it: submitted, interrupted 600 ms later, restored.
  assert.deepEqual(read('esc-and-ctrl-c', 'escAfterSubmit'), { state: 'text', text: 'say only the word ok' })
})

test('#560 and after one Ctrl+C the composer reads empty, with no placeholder', () => {
  // After a turn the empty composer is a bare glyph. Both forms of empty have to read empty.
  assert.deepEqual(read('esc-and-ctrl-c', 'ctrlC_restored'), { state: 'empty' })
})

test('#560 a multiline composer reads as every line of it', () => {
  assert.deepEqual(read('editing-keys', 'pasted3'), {
    state: 'text',
    text: 'alpha line one\nbravo line two\ncharlie line three',
  })
  // And Ctrl+C clears all five lines of a longer one in one keystroke, which is why it is the key.
  assert.equal(read('esc-and-ctrl-c', 'pasted2').state, 'text')
  assert.deepEqual(read('esc-and-ctrl-c', 'ctrlC_full'), { state: 'empty' })
})

test('#560 Ctrl+A then Ctrl+K leaves the lines above the cursor, and reads as NOT empty', () => {
  // Measured on expanded text: the last line is emptied and the box keeps three rows. A reader
  // that only looked at the glyph row would call this empty and the re-send would land after
  // two lines of the cancelled prompt.
  const after = read('editing-keys', 'ctrlK')
  assert.equal(after.state, 'text')
  assert.equal(after['text'], 'alpha line one\nbravo line two\n')
  // A second Ctrl+A, Ctrl+K drew nothing at all: the pair cannot finish the job either.
  assert.deepEqual(read('editing-keys', 'ctrlAK2'), after)
})

test('#560 Ctrl+U is line-local too', () => {
  const after = read('editing-keys', 'ctrlU')
  assert.equal(after['text'], 'alpha line one\nbravo line two\ndelta one\n')
})

test('#560 a screen with no composer box on it is UNKNOWN, never empty', () => {
  assert.equal(readComposer('', 100, 30).state, 'unknown')
  assert.equal(readComposer('some output with no box\r\n\u276f a glyph but no rules\r\n', 100, 30).state, 'unknown')
  // Opened and never closed: a frame torn mid-draw.
  const torn = `${'\u2500'.repeat(60)}\r\n\u276f text\r\n`
  assert.equal(readComposer(torn, 100, 30).state, 'unknown')
})

test('#560 the LAST box is the composer, not an earlier prompt echoed above it', () => {
  const screen = `${RULE}\r\n\u276f an old prompt\r\n${RULE}\r\nworking\r\n${box('', 3).replace(/\x1b\[2;/, '\x1b[6;')}`
  assert.deepEqual(bare(readComposer(screen, 100, 30)), { state: 'empty' })
})

test('#560 empty is PROVEN by a recorded layout: bare glyph, or the faint placeholder, cursor after the glyph', () => {
  assert.deepEqual(bare(readComposer(box('', 3), 100, 30)), { state: 'empty' })
  assert.deepEqual(bare(readComposer(box('\x1b[2mTry "anything at all"\x1b[22m', 3), 100, 30)), { state: 'empty' })
})

test('#560 a row of SPACES is not an empty composer: the cursor gives it away', () => {
  // Spaces draw exactly as an empty row does, and a reader that trimmed them would call this
  // empty and type after them. What differs is where 2.1.358 leaves the cursor: at the edit point.
  const spaces = bare(readComposer(box('    ', 7), 100, 30))
  assert.equal(spaces['state'], 'unknown')
  assert.match(String(spaces['why']), /cursor is at row 2, column 7/)
})

test('#560 faint text that is not the recorded placeholder is not empty either', () => {
  // Dim is how the placeholder is drawn, not a licence to ignore whatever else is dim.
  const other = bare(readComposer(box('\x1b[2mthe first line of an instruction\x1b[22m', 3), 100, 30))
  assert.equal(other['state'], 'unknown')
  assert.match(String(other['why']), /not a recorded placeholder/)
  // Half dim: the placeholder's shape, but part of it drawn solid, is input.
  assert.equal(bare(readComposer(box('\x1b[2mTry "x\x1b[22my"', 3), 100, 30))['state'], 'text')
  // The placeholder's words drawn SOLID are text someone typed.
  assert.equal(bare(readComposer(box('Try "refactor session.ts"', 3), 100, 30))['state'], 'text')
})

test('#560 a box of blank rows is a composer holding newlines, not an empty one', () => {
  // Every row blank, cursor parked after the glyph: it looks empty in each row it shows. The
  // height is the evidence -- the composer holds line breaks the re-send would land after.
  const tall = `${RULE}\r\n\u276f \r\n  \r\n${RULE}\r\n  footer\x1b[2;3H\x1b[?25h`
  assert.deepEqual(bare(readComposer(tall, 100, 30)), { state: 'text', text: '\n' })
})

test('#560 a blank row read mid-frame, cursor hidden, is unknown', () => {
  assert.equal(bare(readComposer(box('', 3, false), 100, 30))['state'], 'unknown')
})

test('#560 drawnAt says WHEN the box was last drawn, so a stale frame can be told from a fresh one', () => {
  const stale = box('', 3)
  const later = `${stale}\x1b[10;1Hsome output elsewhere`
  // Output after the frame that does not touch the box leaves it as old as it was.
  assert.equal(readComposer(later, 100, 30).drawnAt, readComposer(stale, 100, 30).drawnAt)
  const redrawn = `${stale}\x1b[2J\x1b[H${box('', 3)}`
  assert.ok(readComposer(redrawn, 100, 30).drawnAt >= stale.length, 'a redraw moves it past the old frame')
})

test('#560 a screen with no composer box on it is UNKNOWN, never empty', () => {
  assert.equal(readComposer('', 100, 30).state, 'unknown')
  assert.equal(readComposer('some output with no box\r\n\u276f a glyph but no rules\r\n', 100, 30).state, 'unknown')
  // Opened and never closed: a frame torn mid-draw.
  assert.equal(readComposer(`${RULE}\r\n\u276f text\r\n`, 100, 30).state, 'unknown')
})

test('#560 the screen model redraws in place: an erase and a rewrite leave only the rewrite', () => {
  // The shape Ink's diffs take, and what a byte-level match gets wrong.
  const { grid } = renderScreen('abcdef\r\nsecond\x1b[1A\r\x1b[Kxy', 20, 4)
  assert.equal(rowText(grid[0]!), 'xy')
  assert.equal(rowText(grid[1]!), 'second')
  // Dim is tracked per cell and reset by SGR 22 and 0.
  const dim = renderScreen('\x1b[2mfaint\x1b[22m bold\x1b[2m x\x1b[0m y', 20, 2).grid
  assert.equal(rowText(dim[0]!, { skipDim: true }), '      bold   y')
  // DECTCEM and the cursor are tracked, because the empty-composer proof rests on them.
  const s = renderScreen('ab\x1b[?25l\x1b[1;2H', 20, 2)
  assert.deepEqual([s.cursor, s.cursorVisible], [{ row: 0, col: 1 }, false])
})
