/**
 * The composer reader's own conditions, one at a time (#601).
 *
 * `codexComposerBoot.test.ts` proves what boot does with the answer. Here each refusal is ONE
 * change away from a screen that is accepted, so a refusal can only be that change's doing.
 */
import { strict as assert } from 'node:assert'
import test from 'node:test'

import { renderScreen } from '../process/terminalScreen.ts'
import { composerHasCursor, frameOpen, screenLines } from './codexComposer.ts'

const COLS = 40
const RULE = '─'.repeat(COLS)
const dim = (s: string) => `\x1b[2m${s}\x1b[22m`
const HINT = '  ? for shortcuts'

/** `rows` from the top of a 40x12 screen, with the cursor at a zero-based `[row, col]`. */
function screen(rows: string[], [row, col]: [number, number], shown = true) {
  const raw = rows.map((r, i) => `\x1b[${i + 1};1H${r}`).join('')
  return renderScreen(`${raw}\x1b[${row + 1};${col + 1}H\x1b[?25${shown ? 'h' : 'l'}`, COLS, 12)
}
const reads = (rows: string[], cursor: [number, number], shown = true) => composerHasCursor(screen(rows, cursor, shown))

test('#601 the recorded glyph: a shown cursor, in the text, in the box', () => {
  const box = ['banner', RULE, '› draft', '  more', RULE]
  assert.equal(reads(box, [2, 2]), true, 'the base every refusal below is one change from')
  assert.equal(reads(box, [3, 6]), true, 'on a continuation row')

  assert.equal(reads(box, [2, 2], false), false, 'cursor hidden')
  assert.equal(reads(box, [2, 1]), false, 'cursor left of the text')
  assert.equal(reads(box, [0, 2]), false, 'cursor above the box')
  assert.equal(reads(box, [1, 2]), false, 'cursor on the upper rule, with the glyph row just under it')
  assert.equal(reads(box, [4, 2]), false, 'cursor on the lower rule')
  assert.equal(reads(box, [6, 2]), false, 'cursor below the box')
  assert.equal(reads(['banner', '', ...box.slice(2)], [2, 2]), false, 'no upper rule')
  assert.equal(reads(box.slice(2), [0, 2]), false, 'no upper rule, with the prompt on the top row')
  assert.equal(reads([...box.slice(0, 4), ''], [2, 2]), false, 'no lower rule')
  assert.equal(reads(['banner', RULE, '›draft', '  more', RULE], [2, 2]), false, 'no space after the glyph')
  assert.equal(reads(['banner', RULE, '> draft', '  more', RULE], [2, 2]), false, 'another glyph, holding text')
  assert.equal(reads(['banner', RULE, 'intro', '› draft', RULE], [3, 2]), false, 'a first row that is not the prompt')
})

test('#601 what counts as a rule', () => {
  const under = (rule: string) => reads([rule, '› draft', rule], [1, 2])
  for (const ch of '─━═╌╍┄┅┈┉') assert.equal(under(ch.repeat(COLS)), true, ch)
  assert.equal(under('─'.repeat(COLS / 2)), true, 'half the width')
  assert.equal(under('─'.repeat(COLS / 2 - 1)), false, 'less than half')
  assert.equal(under(' ' + '─'.repeat(COLS - 1)), false, 'not from the first column')
  assert.equal(under('─'.repeat(COLS - 1) + 'x'), false, 'with something else in it')
  assert.equal(under('─━'.repeat(COLS / 2)), false, 'in two weights')
  assert.equal(under('a'.repeat(COLS)), false, 'not a line at all')
  // A draft may hold a line of its own, indented as every continuation row is.
  assert.equal(reads([RULE, '› draft', '  ' + '─'.repeat(COLS - 2), '  end', RULE], [3, 2]), true)
})

test('#601 the box read is the one around the cursor', () => {
  const live = [RULE, '› live', RULE]
  const other = [RULE, '  not a prompt', RULE]
  assert.equal(reads([...other, ...live], [4, 2]), true)
  assert.equal(reads([...live, ...other], [4, 2]), false, 'a composer elsewhere on screen does not vouch')
  assert.equal(reads([...other, ...live.slice(0, 2)], [4, 2]), false, 'nor does a rule above close the box')
})

test('#601 another glyph: empty, at the edit point, over the shortcuts footer', () => {
  const box = (row: string, footer = HINT) => [RULE, row, RULE, footer]
  assert.equal(reads(box(`❯ ${dim('anything')}`), [1, 2]), true, 'the base')
  assert.equal(reads(box('❯'), [1, 2]), true, 'with no placeholder')

  assert.equal(reads(box(`❯ ${dim('anything')}`, '  enter to submit'), [1, 2]), false, 'another footer')
  assert.equal(reads([HINT, ...box(`❯ ${dim('anything')}`, '')], [2, 2]), false, 'the hint above the box')
  assert.equal(reads(box(`❯ ${dim('anything')}`), [1, 3]), false, 'past the edit point')
  assert.equal(reads(box('❯ anything'), [1, 2]), false, 'solid text')
  assert.equal(reads([RULE, `❯ ${dim('a')}`, dim('  b'), RULE, HINT], [1, 2]), false, 'two rows')
  for (const glyph of ['>', 'y', '1', ' ', 'é']) {
    assert.equal(reads(box(`${glyph} ${dim('anything')}`), [1, 2]), false, JSON.stringify(glyph))
  }
})

test('#601 a frame is open from its begin to the next end, and begins do not nest', () => {
  const [B, E] = ['\x1b[?2026h', '\x1b[?2026l']
  assert.equal(frameOpen('no frames at all'), false)
  assert.equal(frameOpen(`${B}x`), true)
  assert.equal(frameOpen(`${B}x${E}`), false)
  assert.equal(frameOpen(`${B}x${B}y${E}`), false)
  assert.equal(frameOpen(`${B}x${E}${B}`), true)
  assert.equal(frameOpen(`${E}`), false)
})

test('#601 the quoted screen is every row with words on it, in order', () => {
  const rows = ['  First', RULE, '⣿⣿⣀', '', '  ↑↓ · ›', '› 2', 'да']
  assert.deepEqual(screenLines(screen(rows, [0, 0])), ['First', '› 2', 'да'])
})
