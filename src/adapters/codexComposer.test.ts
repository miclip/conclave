/**
 * The composer reader's own conditions, one at a time (#601).
 *
 * `codexComposerBoot.test.ts` proves what boot does with the answer. Here each refusal is ONE
 * change away from a screen that is accepted, so a refusal can only be that change's doing.
 */
import { strict as assert } from 'node:assert'
import test from 'node:test'

import { renderScreen } from '../process/terminalScreen.ts'
import { composerHasCursor, frameOpen } from './codexComposer.ts'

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

/**
 * The composer of the releases before the box, 0.170.0 and 0.153.4 as recorded (#606): the glyph,
 * the dim placeholder, and blank rows where the rules would be. `codexComposerBoot.test.ts` reads
 * the recordings themselves.
 */
const HOLDER = 'Ask Codex to do anything'
const EMPTY = `\x1b[1m›\x1b[22m ${dim(HOLDER)}`
const BANNER = `  >_ OpenAI Codex${dim(' (v0.170.0)')}`
/** Banner, where it is running, composer, footer. The composer is on row 4. */
const open = (o: { banner?: string; where?: string; above?: string; row?: string; under?: string; footer?: string } = {}) => [
  o.banner ?? BANNER,
  o.where ?? '     ~/repo',
  '',
  o.above ?? '',
  o.row ?? EMPTY,
  o.under ?? '',
  o.footer ?? HINT,
]
const AT: [number, number] = [4, 2]

test('#606 no box: the recorded composer, its banner above and its footer below', () => {
  assert.equal(reads(open(), AT), true, 'the base every refusal below is one change from')
  assert.equal(reads(open({ banner: '│ >_ OpenAI Codex (v0.153.4)  │', where: '│ directory: ~/repo │' }), AT), true, 'a boxed banner')
  assert.equal(reads(open({ footer: '  gpt-5.6 default · ~/repo' }), AT), true, 'the model and directory footer')
  assert.equal(reads(open({ footer: '  gpt-5.6 default · /srv/repo' }), AT), true, 'the same, outside home')
  assert.equal(reads(open({ footer: '  ← for agents · ? for shortcuts' }), AT), true, 'the longer shortcuts footer')
  assert.equal(reads(open({ where: '     ~/loading' }), AT), true, 'a directory that only ends in the word')
  assert.equal(reads(open({ where: '│ model:   loading-dock   /model to change │' }), AT), true, 'a model that only starts with it')
})

test('#606 no box: the cursor is shown, and at the edit point', () => {
  assert.equal(reads(open(), AT, false), false, 'hidden')
  assert.equal(reads(open(), [4, 1]), false, 'left of it')
  assert.equal(reads(open(), [4, 3]), false, 'past it')
  assert.equal(reads(open(), [3, 2]), false, 'on the row above')
  assert.equal(reads(open(), [5, 2]), false, 'on the row below')
})

test('#606 no box: the row is the glyph and the exact dim placeholder, and nothing else', () => {
  const row = (r: string) => reads(open({ row: r }), AT)
  assert.equal(row(`❯ ${dim(HOLDER)}`), false, 'another glyph')
  assert.equal(row(`> ${dim(HOLDER)}`), false, 'the sign-in mark')
  assert.equal(row(`›${dim(HOLDER)}`), false, 'no space')
  assert.equal(row(`›x${dim(HOLDER)}`), false, 'something in the space')
  assert.equal(row(dim(`› ${HOLDER}`)), false, 'a dim glyph, as a composer without focus might have')
  assert.equal(row(`› ${HOLDER}`), false, 'the placeholder typed, not drawn dim')
  assert.equal(row(`› ${dim(HOLDER.slice(0, -1))}g`), false, 'its last letter solid')
  assert.equal(row(`› ${dim('Ask Codex to do something')}`), false, 'another placeholder')
  assert.equal(row(`› ${dim(`${HOLDER} else`)}`), false, 'a longer one')
  assert.equal(row('› 1. Try new model'), false, 'a menu choice')
  assert.equal(row('›'), false, 'no placeholder')
})

test('#606 no box: the rows either side of it are blank', () => {
  assert.equal(reads(open({ above: '  Pick one' }), AT), false, 'above')
  assert.equal(reads(open({ under: '  2. Use existing model' }), AT), false, 'below')
  assert.equal(reads(open({ above: RULE }), AT), false, 'half a box: a rule above only')
  assert.equal(reads(open({ under: RULE }), AT), false, 'half a box: a rule below only')
})

test('#606 no box: the banner has to be there, above it, and done loading', () => {
  const banner = (b: string) => reads(open({ banner: b }), AT)
  assert.equal(banner(''), false, 'none')
  assert.equal(banner('  >_ OpenAI Codex'), false, 'without its version')
  assert.equal(banner('  Welcome to >_ OpenAI Codex (v0.170.0)'), false, 'inside another line')
  assert.equal(banner('  >_ OpenAI Codex (v0.170.0) has an update'), false, 'with more after it')
  assert.equal(reads([...open({ banner: '' }), BANNER], AT), false, 'below it')

  assert.equal(reads(open({ where: '     loading' }), AT), false, '0.170.0, still loading')
  assert.equal(reads(open({ where: '│ model:   loading   /model to change │' }), AT), false, '0.153.4, no model yet')
  assert.equal(reads(open({ where: '│ directory: loading                  │' }), AT), false, '0.153.4, no directory yet')
  // The banner that counts is the nearest: one left in the scrollback says nothing about this start.
  assert.equal(reads([BANNER, '     loading', ...open()], [6, 2]), true, 'an older banner that was loading')
  assert.equal(reads([BANNER, '     ~/repo', ...open({ where: '     loading' })], [6, 2]), false, 'an older one that was not')
})

test('#606 no box: the footer has to be a recorded one, two rows down', () => {
  const footer = (f: string) => reads(open({ footer: f }), AT)
  assert.equal(footer(''), false, 'none')
  assert.equal(footer('  press enter to confirm'), false, 'a menu\'s')
  assert.equal(footer('  press ? for shortcuts'), false, 'the hint inside another line')
  assert.equal(footer('  ? for shortcuts and more'), false, 'the hint with more after it')
  assert.equal(footer('? for shortcuts'), false, 'not indented')
  assert.equal(footer('  enter select · esc dismiss'), false, 'a dot with no directory after it')
  assert.equal(footer('   · ~/repo'), false, 'a directory with no model')
  assert.equal(reads([HINT, ...open({ footer: '' })], [5, 2]), false, 'the hint above it')
  assert.equal(reads([...open({ footer: '' }), HINT], AT), false, 'three rows down')
})
