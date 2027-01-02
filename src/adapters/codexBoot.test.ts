/**
 * What boot decides about Codex's screen, and when (#601, #606), on a clock the test owns.
 *
 * `BootDecision` is given the time and never reads it, so fifteen seconds here are arithmetic.
 * `codexComposerBoot.test.ts` and `codexBootOverride.test.ts` drive it through the real `start()`.
 *
 * Recorded: the sign-in and model screens, the recap, and the composers. CONSTRUCTED: the rest, the
 * trust, hook and device-code screens among them. Their words are in the 0.153.4, 0.170.0 and 0.180.0
 * binaries; their layout here is a guess from the recorded ones.
 */
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { renderScreen, ScreenModel } from '../process/terminalScreen.ts'
import { BootDecision, describeScreen, refusalMessage, type Outcome } from './codexBoot.ts'
import { frameOpen } from './codexComposer.ts'

const COLS = 120
const ROWS = 40
const END = '\x1b[?2026l'
const STILL = 15_000
const WINDOW = 60_000

function recorded(version: string, name: string, phase: string): string {
  const file = new URL(`../../spikes/pty/fixtures/codex-${version}-startup.json`, import.meta.url)
  const { recordings } = JSON.parse(readFileSync(file, 'utf8')) as {
    recordings: { name: string; phases: { name: string; raw: string }[] }[]
  }
  const phases = recordings.find((r) => r.name === name)!.phases
  return phases.slice(0, phases.findIndex((p) => p.name === phase) + 1).map((p) => p.raw).join('')
}

type Step = [at: number, write: string]

/** Play `steps` to a decision, waking when there is output or when the decision asked to be. */
function play(steps: Step[], { assume = false, window = WINDOW } = {}): { outcome: Outcome; at: number } {
  const decision = new BootDecision({ deadline: window, assumeComposer: assume })
  const model = new ScreenModel(COLS, ROWS)
  const left = [...steps]
  let raw = ''
  let now = 0
  let lastOutputAt = 0
  for (let looks = 0; looks < 10_000; looks++) {
    while (left.length > 0 && left[0]![0] <= now) {
      raw += left.shift()![1]
      lastOutputAt = now
    }
    const o = decision.look({ now, lastOutputAt, finished: !frameOpen(raw), screen: model.render(raw, COLS, ROWS) })
    if (o.kind !== 'wait') return { outcome: o, at: now }
    assert.ok(o.until > now && o.until <= window, `asked to be woken at ${o.until}, from ${now}`)
    now = Math.min(o.until, left[0]?.[0] ?? Infinity)
  }
  throw new Error('no decision')
}

/** One whole frame: cleared, `rows` from the top, the cursor hidden unless placed. */
function screen(rows: string[], cursor?: [number, number]): string {
  const body = rows.map((r, i) => `\x1b[${i + 1};1H${r}`).join('')
  const end = cursor ? `\x1b[${cursor[0] + 1};${cursor[1] + 1}H\x1b[?25h` : ''
  return `\x1b[?2026h\x1b[?25l\x1b[H\x1b[2J${body}${end}${END}`
}
const refused = (steps: Step[], opts = {}) => {
  const { outcome, at } = play(steps, opts)
  assert.equal(outcome.kind, 'refused', JSON.stringify(outcome))
  return { reason: outcome.kind === 'refused' ? { kind: outcome.reason.kind } : undefined, at }
}

const NOTICE = ['  A notice nobody has seen before', '', '  It goes on']
const RULE = '─'.repeat(COLS)
const COMPOSER = screen([RULE, '› \x1b[2mAsk Codex to do anything\x1b[22m', RULE, '  ? for shortcuts'], [1, 2])

const TRUST = ['  Do you trust the contents of this directory?', '', '› 1. Yes, continue', '  2. No, quit', '', '  Press enter to continue']
const HOOKS = ['  Hooks need review', '  1 hook is new or changed.', '', '› 1. Review hooks', '  2. Trust all and continue', '', '  Press enter to confirm']
const DEVICE = [
  '  Finish signing in via your browser',
  '',
  '  1. Open this link in your browser and sign in',
  '     https://auth.openai.com/codex/device',
  '',
  '  2. Enter this one-time code after you are signed in (expires in 15 minutes)',
  '     ABCD-12345',
]
const UPDATE = ['  Update available', '', '  1. Update now', '› 2. Skip', '  3. Skip until next version', '', '  Press enter to continue']

// ---- menus

const MENUS: [string, string, string][] = [
  ['the recorded sign-in', recorded('0.180.0', 'signed-out', 'sign-in'), 'sign-in'],
  ['the recorded model migration', recorded('0.153.4', 'model-migration', 'menu'), 'model'],
  ['directory trust', screen(TRUST), 'trust'],
  ['directory trust, its key hint reworded', screen([...TRUST.slice(0, 5), '  something new']), 'trust'],
  ['hook trust', screen(HOOKS), 'trust'],
  ['an update offer', screen(UPDATE), 'selection'],
  ['a menu with no numbers', screen(['  Pick one', '', '› First', '  Second', '', '  ↑↓ choose · enter select · esc dismiss']), 'selection'],
  ['a menu with its last choice selected', screen(['  Pick one', '', '  First', '› Second', '', '  ↑↓ choose · enter select']), 'selection'],
  ['a menu with the cursor in it', screen(TRUST, [2, 2]), 'trust'],
  ['a menu of one', screen(['  Notice', '', '› 1. Only this', '', '  Press enter to continue']), 'selection'],
  ['a menu with nothing marked', screen(['  1. This', '  2. That', '', '  Press enter to continue']), 'continue'],

  ['the device-code page', screen(DEVICE), 'sign-in'],
  ['the device-code page, still preparing', screen(['  Preparing device code login']), 'sign-in'],
  ['the browser sign-in page', screen(['⠋ Finish signing in via your browser', '', "  If the link doesn't open automatically, press c to copy it:"]), 'sign-in'],
  ['the API key page', screen(['  Use your own OpenAI API key for usage-based billing', '', '  Paste or type your API key below.'], [3, 2]), 'sign-in'],
  ['a trust question with no choices', screen(['  Do you trust the contents of this directory? [y/N]'], [0, 52]), 'trust'],
  ['a trust question under the directory it is about', screen(['> You are in /somewhere', '', '  Do you trust the contents of this directory? Working with', '  untrusted contents comes with higher risk']), 'trust'],
  ['a notice to press Enter at', screen(['  Something changed', '', '  Press Enter to continue.']), 'continue'],
  ['the same with a visible cursor', screen(['  Something changed', '  Press Enter to continue'], [1, 25]), 'continue'],

  ['a menu in a box, the cursor on its choice', screen(['  Pick', RULE, '› 1. This', '  2. That', RULE, '  Press enter to confirm'], [2, 2]), 'selection'],
  ['the same, its key hint inside', screen([RULE, '› 1. This', '  2. That', '  Press enter to confirm', RULE], [1, 2]), 'selection'],
  ['the same, without numbers', screen([RULE, '› This', '  That', RULE, '  ↑↓ choose · enter select'], [1, 2]), 'selection'],
  ['the same, with one choice', screen([RULE, '› Continue', RULE, '  Press enter to continue'], [1, 2]), 'selection'],
  ['trust in a box, no hint, the cursor on its choice', screen(['  Do you trust the contents of this directory?', RULE, '› 1. Yes, continue', '  2. No, quit', RULE], [2, 2]), 'trust'],
  ['trust all in the box, no hint, the cursor on its choice', screen([RULE, '› 1. Review hooks', '  2. Trust all and continue', RULE], [1, 2]), 'trust'],
  ['a menu in a box with sides', screen(['╭' + '─'.repeat(30) + '╮', '│ › 1. This                    │', '│   2. That                    │', '╰' + '─'.repeat(30) + '╯', '  Press enter to confirm'], [1, 4]), 'selection'],
  ['trust in a box with sides', screen(['╭' + '─'.repeat(50) + '╮', '│ Do you trust the contents of this directory?     │', '│ › 1. Yes, continue                               │', '│   2. No, quit                                    │', '╰' + '─'.repeat(50) + '╯'], [2, 4]), 'trust'],

  ['a menu marked with a heavy angle', screen(['❯ 1. This', '  2. That', '  Press enter to confirm', '  and then more']), 'selection'],
  ['a menu with a short divider under its title', screen(['• Started', '  Try new model', '  ───', '› 1. This', '  2. That']), 'model'],
  ['a known menu, its last choice selected and no hint', screen(['• Started', '  1. Try new model', '› 2. Something else']), 'model'],
  ['a menu on a sign-in page', screen(['  Finish signing in via your browser', '', '› 1. Copy it', '  2. Go back', '', '  Press enter to confirm']), 'sign-in'],

  // Each wording by itself, so that none is only ever seen beside another that would do.
  ...['select', 'confirm', 'continue', 'choose', 'retry'].map((w): [string, string, string] => [`a notice to press Enter to ${w}`, screen([`  Press enter to ${w}`]), 'continue']),
  ...(
    [
      ['sign-in', ['Choose how you want to use Codex', 'Sign in with ChatGPT', 'Sign in with Device Code']],
      ['trust', ['Do you trust the contents of this directory?', 'Hooks need review', 'Trust all and continue']],
      ['model', ['Try new model', 'Use existing model']],
    ] as const
  ).flatMap(([kind, words]) =>
    // Under a row of conversation, where a page is not read and only a menu's own parts are.
    words.map((w): [string, string, string] => [`a menu known only by "${w}"`, screen(['• Started', '', `  ${w}`, '› 1. This', '  2. That']), kind]),
  ),
  ...(
    [
      [
        'sign-in',
        [
          'Finish signing in via your browser',
          'Preparing device code login',
          'Open this link in your browser',
          'Enter this one-time code',
          '2. Enter this one-time code',
          'Paste or type your API key below.',
          'Follow these steps to sign in',
          'Sign in to your gateway',
          'Sign in with ChatGPT to continue',
          'Sign in with ChatGPT to use Codex',
        ],
      ],
      ['trust', ['Do you trust the contents of this directory?', 'Hooks need review']],
    ] as const
  ).flatMap(([kind, words]) => words.map((w): [string, string, string] => [`a page that says only "${w}"`, screen([`  ${w}`]), kind])),
]
for (const [name, raw, kind] of MENUS) {
  test(`#606 ${name} is refused as it is drawn, override or not`, () => {
    for (const assume of [false, true]) {
      assert.deepEqual(refused([[0, 'starting'], [300, raw]], { assume }), { reason: { kind }, at: 300 })
    }
  })
}

test('#606 a menu is not read out of a frame that has not finished', () => {
  const raw = screen(TRUST)
  assert.deepEqual(refused([[100, raw.slice(0, -END.length)], [2_000, END]]), { reason: { kind: 'trust' }, at: 2_000 })
})

test('#606 a menu that replaces an unknown screen is refused as the menu', () => {
  assert.deepEqual(refused([[0, screen(NOTICE)], [14_000, screen(TRUST)]], { assume: true }), { reason: { kind: 'trust' }, at: 14_000 })
})

test('#601 no finished frame of a recorded start is refused, the recap over its composer included', () => {
  for (const [version, name, phase] of [
    ['0.180.0', 'recap-dismissed', 'recap'],
    ['0.180.0', 'recap-dismissed', 'after-esc'],
    ['0.180.0', 'recap-paste-enter', 'pasted'],
    ['0.170.0', 'composer', 'composer'],
    ['0.153.4', 'composer', 'composer'],
  ] as const) {
    const frames = recorded(version, name, phase).split(END)
    assert.ok(frames.length > 2, 'the recording holds several frames')
    const steps = frames.map((f, i): Step => [i * 30, i < frames.length - 1 ? f + END : f])
    const { outcome, at } = play(steps, { assume: true })
    assert.deepEqual(outcome, { kind: 'ready' }, `${version} ${name}: ready as its composer, not assumed`)
    assert.equal(at, (frames.length - (frames.at(-1) === '' ? 2 : 1)) * 30 + 1_200 + (frames.at(-1) === '' ? 30 : 0))
  }
})

test('#606 what looks a little like a menu is waited on, not refused on sight', () => {
  const near: [string, string[]][] = [
    ['numbers that do not follow', ['› 1. This', '  5. That', '', '  Press enter to continue', '  and then more']],
    ['no key hint and no known title', ['  Pick', '› 1. This', '  2. That']],
    ['the hint above the choices', ['  Press enter to continue', '› 1. This', '  2. That']],
    ['the hint inside a sentence', ['  You may need to press enter to continue']],
    ['the title inside a sentence', ['  It asked: do you trust the contents of this directory?']],
    ['a prompt that quotes the hint', ['› what does this mean:', '  Press enter to continue']],
    ['a prompt that quotes the title', ['› what does this mean:', '  Do you trust the contents of this directory?']],
    ['a history that quotes the hint', ['› an earlier prompt', '  of two rows', '', '• It said: press enter to continue']],
    ['a history that quotes the hint on a row of its own', ['• It printed:', '  Press enter to continue']],
    ['a history that quotes the title', ['• It printed:', '  Do you trust the contents of this directory?']],
    ['a history that quotes the device-code page', ['• It printed:', ...DEVICE]],
    ['a mark part way along a row', ['  See › 1. This', '  2. That', '  Press enter to continue', '  and then more']],
    ['a row at the margin under a marked one', ['› This', 'That', '  Press enter to continue', '  and then more']],
    ['two marked rows, the number that follows the first under the second', ['› 1. This', '› 5. Other', '  2. That', '  Press enter to continue', '  and then more']],
    ['a bullet in a list, deeper than conversation', ['    • Finish signing in to your account']],
    ['a history that quotes a menu, its hint across a rule', ['• It printed:', RULE, '› 1. This', '  2. That', RULE, '  Press enter to continue']],
  ]
  for (const [name, rows] of near) {
    const { reason, at } = refused([[0, screen(rows)]])
    assert.equal(reason!.kind, 'unknown', name)
    assert.equal(at, STILL, name)
  }
})

test('#601 a composer with the cursor is ready whatever is quoted or drawn above it, and whatever it holds', () => {
  const FOOTER = '  ? for shortcuts'
  const held: [string, string[], [number, number]][] = [
    ['under a recap', ['  Your recap', '› Watch now', '  Not now', '  ↑↓ choose · enter select · esc dismiss', RULE, '› ', RULE, FOOTER], [5, 2]],
    ['under a quoted trust question', ['• It printed:', '  Do you trust the contents of this directory?', RULE, '› ', RULE, FOOTER], [3, 2]],
    ['under a quoted hint', ['• It printed:', '  Press enter to continue', RULE, '› draft', RULE, FOOTER], [3, 7]],
    ['holding a numbered list', [RULE, '› 1. do this', '  2. do that', RULE, FOOTER], [2, 12]],
    ['holding a numbered list, under a trust question further up', ['• It printed:', '  Do you trust the contents of this directory?', '  and more', RULE, '› 1. do this', '  2. do that', RULE, FOOTER], [5, 12]],
    [
      'with no box, under a history that lists a known menu',
      ['› 1. Try new model', '  2. Use existing model', '', '  >_ OpenAI Codex (v0.170.0)', '', '› \x1b[2mAsk Codex to do anything\x1b[22m', '', FOOTER],
      [5, 2],
    ],
    ['holding two rows', [RULE, '› do this', '  and that', RULE], [2, 10]],
  ]
  for (const [name, rows, cursor] of held) {
    assert.deepEqual(play([[0, screen(rows, cursor)]]), { outcome: { kind: 'ready' }, at: 1_200 }, name)
  }
})

// ---- the unknown screen

test('#606 an unknown screen is refused once it has been still for 15 s, and not before', () => {
  const { reason, at } = refused([[700, screen(NOTICE)]])
  assert.equal(at, 700 + STILL)
  assert.equal(reason!.kind, 'unknown')
})

test('#606 with the override the same screen is taken for the composer, at the same moment', () => {
  const { outcome, at } = play([[700, screen(NOTICE)]], { assume: true })
  assert.equal(outcome.kind, 'assumed')
  assert.equal(at, 700 + STILL)
})

test('#606 the override changes nothing for a composer that is recognised', () => {
  for (const assume of [false, true]) assert.deepEqual(play([[500, COMPOSER]], { assume }), { outcome: { kind: 'ready' }, at: 1_700 })
})

test('#606 a composer that arrives while an unknown screen is waited on is ready', () => {
  assert.deepEqual(play([[0, screen(NOTICE)], [14_999, COMPOSER]]), { outcome: { kind: 'ready' }, at: 16_199 })
})

/** `draw(i)` every 100 ms over the whole window, from the first. */
const every = (draw: (i: number) => string[]): Step[] =>
  Array.from({ length: WINDOW / 100 }, (_, i): Step => [i * 100, screen(draw(i))])

test('#606 a spinner or a clock does not count as change', () => {
  const two = (n: number) => String(n % 60).padStart(2, '0')
  const moving: [string, (i: number) => string][] = [
    ['braille spinner', (i) => `  ${'⠋⠙⠹⠸⠼⠴⠦⠧'[i % 8]} Working`],
    ['circle spinner', (i) => `  ${'◐◓◑◒'[i % 4]} Working`],
    ['a dot that blinks', (i) => `  ${i % 2 ? '•' : ' '} Working`],
    ['ascii spinner', (i) => `  ${'|/-\\'[i % 4]} Working`],
    ['trailing dots', (i) => `  Working${'.'.repeat(i % 4)}`],
    ['wall clock', (i) => `  Working 12:${two(Math.floor(i / 10))}:${two(i)}`],
    ['wall clock with am and pm', (i) => `  Working ${9 + (i % 4)}:00 ${i % 4 < 3 ? 'AM' : 'PM'}`],
    ['elapsed seconds', (i) => `  Working (${i}s • esc to interrupt)`],
    ['elapsed minutes and seconds', (i) => `  Working (${Math.floor(i / 60)}m ${two(i)}s)`],
    ['elapsed milliseconds', (i) => `  Working ${100 + i}ms`],
    ['elapsed hours', (i) => `  Working ${i}h`],
    ['an ellipsis that comes and goes', (i) => `  Working${i % 2 ? '…' : ''}`],
    ['padding that shifts', (i) => `  Working${' '.repeat(1 + (i % 3))}still`],
    ['a fraction of a second', (i) => `  Working ${(i / 10).toFixed(1)}s`],
  ]
  for (const [name, row] of moving) {
    assert.notEqual(row(0), row(1), `${name} moves`)
    const { reason, at } = refused(every((i) => [...NOTICE, row(i)]))
    assert.equal(reason!.kind, 'unknown', name)
    assert.equal(at, STILL, name)
  }
})

test('#606 any other change starts the wait again', () => {
  const pairs: [string, string, string][] = [
    ['a word', '  Loading one', '  Loading two'],
    ['a count', '  Step 1', '  Step 2'],
    ['a percentage', '  Fetched 10%', '  Fetched 20%'],
    ['a version', '  gpt-5.4', '  gpt-5.6'],
    ['a count of things whose name starts like a unit', '  5 servers', '  6 servers'],
    ['a name that ends like a time', '  gpt-5m', '  gpt-6m'],
    ['a place in a file', '  main.rs:10:12', '  main.rs:11:12'],
    ['a ratio', '  1:10x', '  1:20x'],
    ['which row is marked', '› First', '  First'],
    ['a row that went away', '  First', ''],
  ]
  for (const [name, a, b] of pairs) {
    const { at } = refused([[0, screen([...NOTICE, a])], [14_000, screen([...NOTICE, b])]])
    assert.equal(at, 14_000 + STILL, name)
  }
  const moved = refused([[0, screen(NOTICE)], [14_000, screen(['', ...NOTICE])]])
  assert.equal(moved.at, 14_000 + STILL, 'the same rows, one lower')
  const back = refused([[0, screen(NOTICE)], [5_000, screen(['  Something else'])], [5_100, screen(NOTICE)]])
  assert.equal(back.at, 5_100 + STILL, 'changed and changed back')
})

test('#606 a composer that had the cursor and lost it does not lend its time to what follows', () => {
  const { at } = refused([[0, screen(NOTICE)], [10_000, COMPOSER], [10_500, screen(NOTICE)]])
  assert.equal(at, 10_500 + STILL)
})

test('#606 a screen that went blank and came back starts the wait again', () => {
  const { at } = refused([[0, screen(NOTICE)], [5_000, screen([])], [5_100, screen(NOTICE)]])
  assert.equal(at, 5_100 + STILL)
})

test('#601 focus held for less than the quiet wait does not settle it in the last half second', () => {
  const from = WINDOW - 1_300
  const redrawn = Array.from({ length: 12 }, (_, i): Step => [from + i * 100, COMPOSER])
  assert.equal(refused([...redrawn, [WINDOW - 100, screen(NOTICE)]]).at, WINDOW, '800 ms held, and then lost')
})

test('#606 the deadline never stands in for the stillness, override or not', () => {
  for (const assume of [false, true]) {
    assert.deepEqual(refused([[0, screen(NOTICE)]], { assume, window: STILL - 1 }), { reason: { kind: 'changing' }, at: STILL - 1 })
    const late = refused([[WINDOW - STILL + 1, screen(NOTICE)]], { assume })
    assert.deepEqual(late, { reason: { kind: 'changing' }, at: WINDOW })
  }
  assert.equal(play([[WINDOW - STILL, screen(NOTICE)]], { assume: true }).outcome.kind, 'assumed', 'exactly enough')
})

test('#606 a look that comes late does not count the time after the deadline', () => {
  // This process was held up: the timer for 10 s runs at 16 s, and the screen has stood since 0.
  const at = (since: number, now: number) => {
    const decision = new BootDecision({ deadline: 10_000 + since, assumeComposer: true })
    const look = { lastOutputAt: since, finished: true, screen: renderScreen(screen(NOTICE), COLS, ROWS) }
    assert.equal(decision.look({ ...look, now: since }).kind, 'wait')
    return decision.look({ ...look, now })
  }
  const late = at(0, 16_000)
  assert.ok(late.kind === 'refused' && late.reason.kind === 'changing', JSON.stringify(late))

  const enough = new BootDecision({ deadline: STILL, assumeComposer: true })
  const look = { lastOutputAt: 0, finished: true, screen: renderScreen(screen(NOTICE), COLS, ROWS) }
  enough.look({ ...look, now: 0 })
  assert.equal(enough.look({ ...look, now: 20_000 }).kind, 'assumed', 'late, but it was still for 15 s inside the window')
})

test('#606 a blank screen is never assumed and never refused early', () => {
  for (const rows of [[], ['⣿⣿⣀', RULE], ['  ⠋'], ['  12:03']]) {
    assert.deepEqual(refused([[0, screen(rows)]], { assume: true }), { reason: { kind: 'blank' }, at: WINDOW }, JSON.stringify(rows))
  }
})

test('#606 an open frame is not judged, however long what came before it was still', () => {
  const open = '\x1b[?2026h'
  for (const assume of [false, true]) {
    assert.deepEqual(refused([[0, screen(NOTICE)], [14_000, open]], { assume }), { reason: { kind: 'unfinished' }, at: WINDOW })
  }
  const same = play([[0, screen(NOTICE)], [14_000, open], [20_000, END]], { assume: true })
  assert.deepEqual([same.outcome.kind, same.at], ['assumed', 20_000], 'and is once it ends with nothing changed')
  const other = refused([[0, screen(NOTICE)], [14_000, `${open}\x1b[1;1H  Another`], [20_000, END]])
  assert.equal(other.at, 20_000 + STILL, 'but starts again if it ends on something else')
})

// ---- what is said

const SECRET = ['  Device code ABCD-1234', '› 7. tell nobody', '  >_ OpenAI Codex (v0.999.1)', '  /Users/someone/private']

test('#606 a screen is described by its shape, and none of its words', () => {
  const at = (rows: string[], cursor?: [number, number]) => describeScreen(renderScreen(screen(rows, cursor), COLS, ROWS))
  assert.equal(at(SECRET), '4 rows of text, a `›` row, no cursor shown, the banner of codex 0.999.1')
  assert.equal(at(['  One'], [0, 5]), '1 row of text, no `›` row, the cursor on row 1 at column 6')
  assert.equal(at(['  >_ OpenAI Codex (v1.2.3-sk-secret)']), '1 row of text, no `›` row, no cursor shown, the banner of codex 1.2.3')
})

test('#606 what each refusal says to do', () => {
  const say = (reason: Parameters<typeof refusalMessage>[0]) => refusalMessage(reason, '/w')
  const FLAG = /`--assume-codex-composer`/
  const SLOW = /--ready-timeout SECONDS/

  assert.match(say({ kind: 'sign-in' }), /asking you to sign in.*Run `codex login`/)
  assert.match(say({ kind: 'trust' }), /whether to trust this directory or its hooks.*Run `codex` in \/w by hand/)
  assert.match(say({ kind: 'model' }), /asking which model to use.*Run `codex` in \/w by hand/)
  assert.match(say({ kind: 'selection' }), /waiting for a choice from a menu.*Run `codex` in \/w by hand/)
  assert.match(say({ kind: 'continue' }), /waiting for Enter.*Run `codex` in \/w by hand/)
  for (const reason of [{ kind: 'unknown', shape: 'S' }, { kind: 'changing', shape: 'S' }, { kind: 'unfinished' }] as const) {
    assert.match(say(reason), /Nothing was typed at it/, reason.kind)
  }
  for (const kind of ['sign-in', 'trust', 'model', 'selection', 'continue'] as const) {
    assert.match(say({ kind }), /Nothing was typed at it/)
    assert.match(say({ kind }), /`--assume-codex-composer` cannot get past this/, 'so nobody reaches for it')
    assert.doesNotMatch(say({ kind }), /start again with/, 'and it is not offered')
    assert.doesNotMatch(say({ kind }), SLOW, 'nor is a longer wait')
  }

  const unknown = say({ kind: 'unknown', shape: 'SHAPE' })
  assert.match(unknown, /not changed for 15 seconds.*SHAPE.*Run `codex` in \/w by hand.*start again with `--assume-codex-composer`/)
  assert.doesNotMatch(unknown, SLOW)
  const changing = say({ kind: 'changing', shape: 'SHAPE' })
  assert.match(changing, /before it had been still for 15 seconds.*SHAPE/)
  assert.match(changing, SLOW)
  assert.match(changing, /`--assume-codex-composer` also needs those 15 seconds/)
  assert.match(say({ kind: 'blank' }), /its screen is blank.*`codex doctor`.*--ready-timeout SECONDS/)
  assert.match(say({ kind: 'unfinished' }), /part way through drawing.*--ready-timeout SECONDS/)
  for (const kind of ['blank', 'unfinished'] as const) assert.doesNotMatch(say({ kind }), FLAG)
})
