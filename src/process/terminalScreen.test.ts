/**
 * `ScreenModel` must give exactly the screen `renderScreen` gives over the same stream (#560).
 *
 * The model exists for cost -- the retry polls the composer every 50 ms over a stream that is
 * the whole session -- and a cheaper answer that is sometimes different is not an optimisation.
 * So the property pinned here is equality, cell offsets included, at split points chosen to land
 * inside escape sequences and text runs -- including sequences far longer than any fixed margin
 * a cache might be tempted to trust, which is how the first version of this was wrong.
 */

import { strict as assert } from 'node:assert'
import test from 'node:test'
import { readFileSync } from 'node:fs'

import { renderScreen, rowText, ScreenModel } from './terminalScreen.ts'

interface Recording {
  recordings: { phases: { raw: string }[] }[]
}
const FIXTURE = JSON.parse(
  readFileSync(new URL('../../spikes/pty/fixtures/claude-2.1.358-composer.json', import.meta.url), 'utf8'),
) as Recording
/** Every recorded frame of the real CLI, in order: cursor moves, erases, SGR, OSC titles. */
const RECORDED = FIXTURE.recordings.flatMap((r) => r.phases.map((p) => p.raw)).join('')

/** A small deterministic PRNG, so a failure names a split point that reproduces. */
function lcg(seed: number): () => number {
  let x = seed
  return () => {
    x = (x * 1103515245 + 12345) % 2 ** 31
    return x / 2 ** 31
  }
}

test('#560 the model equals a from-scratch render at every prefix, over the real recording', () => {
  const stream = RECORDED.repeat(3)
  const model = new ScreenModel(100, 30)
  const next = lcg(560)
  let at = 0
  let checked = 0
  while (at < stream.length) {
    at = Math.min(stream.length, at + 1 + Math.floor(next() * 400))
    const prefix = stream.slice(0, at)
    assert.deepEqual(model.render(prefix, 100, 30), renderScreen(prefix, 100, 30), `diverged at offset ${at}`)
    checked++
  }
  assert.ok(checked > 100, `the walk checked ${checked} prefixes`)
  assert.ok(model.committedAt > stream.length - 200, 'and committed state really was used')
})

test('#560 a sequence split at EVERY byte renders as if it had arrived whole', () => {
  // SGR, CSI with params, an OSC title, a charset select, a deferred wrap at the last column.
  const stream =
    'abc\x1b[2mfaint\x1b[22m\x1b]0;a title\x07\x1b(B\x1b[12;34Hxy\x1b[?25l' +
    `${'w'.repeat(20)}z\x1b[?25h\x1b[3A\x1b[K\r\nend`
  for (let cut = 1; cut < stream.length; cut++) {
    const model = new ScreenModel(20, 6)
    model.render(stream.slice(0, cut), 20, 6)
    assert.deepEqual(model.render(stream, 20, 6), renderScreen(stream, 20, 6), `split at ${cut}`)
  }
})

test('#560 committed state keeps up, so a read costs what is new and not the session', () => {
  const stream = RECORDED.repeat(40)
  const model = new ScreenModel(100, 30)
  model.render(stream, 100, 30)
  // Everything but a token or two at the very end -- nothing in the recording is left open.
  assert.ok(model.committedAt > stream.length - 64, `committed only to ${model.committedAt} of ${stream.length}`)
})

test('#560 a sequence still OPEN is never committed, however long it is', () => {
  // The regression: an OSC title split after 70,000 characters. Committed on length alone, its
  // opener became a bare ESC and its body rows of text; when the BEL arrived a fresh render
  // showed none of it, and the cached one still did. A composer drawn under it read as text.
  const long = 'T'.repeat(70_000)
  const cases: [string, string, string][] = [
    ['an OSC title, ended by BEL', `\x1b]0;${long}`, '\x07'],
    ['an OSC title, ended by ST split across reads', `\x1b]0;${long}\x1b`, '\\'],
    ['a CSI with a very long parameter string', `\x1b[${'1;'.repeat(35_000)}`, 'm'],
    ['a DCS string', `\x1bP${long}`, '\x1b\\'],
    ['a charset select', '\x1b', '(B'],
  ]
  for (const [what, open, close] of cases) {
    const head = `before${open}`
    const whole = `${head}${close}after`
    const model = new ScreenModel(100, 30)
    assert.deepEqual(model.render(head, 100, 30), renderScreen(head, 100, 30), `${what}: while open`)
    assert.ok(model.committedAt <= 'before'.length, `${what}: nothing from the opener on was committed`)
    assert.deepEqual(model.render(whole, 100, 30), renderScreen(whole, 100, 30), `${what}: once closed`)
    assert.equal(rowText(model.render(whole, 100, 30).grid[0]!), 'beforeafter', `${what}: and none of it is on screen`)
  }
})

test('#560 a sequence that can NEVER complete does not hold the commit back', () => {
  // An OSC whose body meets an ESC that is not ST is malformed for good: no later byte changes
  // how it tokenizes, so waiting on it would only make every later read re-render it.
  const stream = `x\x1b]0;broken\x1bQ${'y'.repeat(1000)}\r\n`
  const model = new ScreenModel(100, 30)
  assert.deepEqual(model.render(stream, 100, 30), renderScreen(stream, 100, 30))
  assert.ok(model.committedAt > 1000, `committed only to ${model.committedAt}`)
})

test('#560 ESC 7 and ESC 8 save and restore the cursor rather than printing a 7 and an 8', () => {
  // Claude Code opens every session with ESC 7 ESC [ r ESC 8. A tokenizer that took ESC only
  // with a byte from @ to ~ split them into a bare ESC and a printed digit.
  assert.equal(rowText(renderScreen('\x1b7ab\x1b8c', 20, 2).grid[0]!), 'cb')
})

test('#560 a new size, or a stream that got shorter, starts over rather than guessing', () => {
  const model = new ScreenModel(100, 30)
  const stream = RECORDED.repeat(2)
  model.render(stream, 100, 30)
  assert.deepEqual(model.render(stream, 80, 24), renderScreen(stream, 80, 24), 'resized')
  const other = RECORDED.slice(0, 5000)
  assert.deepEqual(model.render(other, 80, 24), renderScreen(other, 80, 24), 'a different, shorter stream')
})
