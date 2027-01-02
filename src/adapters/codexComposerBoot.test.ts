/**
 * Codex is ready when its COMPOSER has the cursor, not when raw mode is negotiated (#601).
 *
 * A signed-out Codex negotiates raw mode and then waits on "Press enter to continue", so a seat
 * judged by that marker alone is handed back with its first prompt aimed at a sign-in option. The
 * recap menu is the opposite case: it is drawn above a live composer, and a paste plus Enter with
 * it open was measured submitting the prompt. So neither "raw mode" nor "no menu on screen" is the
 * question, and nothing here may be settled by pressing a key to find out.
 *
 * Everything goes through the real `start()`, against a stand-in that draws what it is told and
 * logs every byte it is sent. Recorded screens come from codex-cli 0.180.0, and where a test says so
 * from the older releases that draw no box (#606); the rest are CONSTRUCTED by `frame`, whose layout is checked against the recording first.
 */
import { strict as assert } from 'node:assert'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test, { describe } from 'node:test'

import { PtyProcess } from '../process/pty.ts'
import { renderScreen, rowText } from '../process/terminalScreen.ts'
import { sendOutcome } from '../testkit/sendOutcome.ts'
import { containAdapterRunDirs, suiteTempDir } from '../testkit/tempDir.ts'
import { CodexPtyHookAdapter } from './codex.ts'

containAdapterRunDirs()
const DIR = suiteTempDir('orch-codex-composer-boot')

// ---- the recording

interface Recording {
  recordings: { name: string; phases: { name: string; raw: string }[] }[]
}
/** Everything Codex had written by the end of `phase`, which is what its screen is made of. */
function recorded(name: string, phase: string, version = '0.180.0'): string {
  const file = new URL(`../../spikes/pty/fixtures/codex-${version}-startup.json`, import.meta.url)
  const { recordings } = JSON.parse(readFileSync(file, 'utf8')) as Recording
  const phases = recordings.find((r) => r.name === name)?.phases ?? []
  const end = phases.findIndex((p) => p.name === phase)
  assert.ok(end >= 0, `no recorded phase ${version} ${name}/${phase}`)
  return phases.slice(0, end + 1).map((p) => p.raw).join('')
}

// ---- the stand-in

interface Script {
  /** Every time here is from when boot's own deadline started, not from when this child got going. */
  steps: { at: number; write: string }[]
  /** Written over and over from `from` on, so the terminal never goes quiet. */
  repeat?: { from: number; every: number; write: string; then?: { after: number; write: string } }
  exit?: { at: number; code: number }
}

/**
 * Longer than any ready window here, and finite. A boot that overruns its window meets a dead
 * child and says so, which fails the test by its message rather than by a stopwatch.
 */
const LIFETIME_MS = 9_000

const STAND_IN = `#!/usr/bin/env node
const fs = require('node:fs')
const script = JSON.parse(fs.readFileSync(__filename + '.json', 'utf8'))
process.stdin.setRawMode(true)
process.stdin.on('data', function (d) { fs.appendFileSync(__filename + '.input', d) })
function begin() {
  if (!fs.existsSync(__filename + '.began')) return setTimeout(begin, 5)
  const since = Date.now() - fs.statSync(__filename + '.began').mtimeMs
  const after = function (ms, f) { setTimeout(f, Math.max(0, ms - since)) }
  for (const s of script.steps) after(s.at, function () { process.stdout.write(s.write) })
  const r = script.repeat
  function again() {
    process.stdout.write(r.write)
    if (r.then) setTimeout(function () { process.stdout.write(r.then.write) }, r.then.after)
  }
  if (r) after(r.from, function () { setInterval(again, r.every) })
  const end = script.exit || { at: ${LIFETIME_MS}, code: 0 }
  after(end.at, function () { process.exit(end.code) })
}
begin()
`

let made = 0
function standIn(script: Script): string {
  const file = join(DIR, `codex-${++made}`)
  writeFileSync(file, STAND_IN)
  chmodSync(file, 0o755)
  writeFileSync(`${file}.json`, JSON.stringify(script))
  return file
}
const inputTo = (file: string): string => (existsSync(`${file}.input`) ? readFileSync(`${file}.input`, 'utf8') : '')

// The adapter always asks for the default grid, so a size is imposed where the pty is made. And the
// stand-in is told when boot's clock started, which is when it first waits on the pty: six spawns at
// once were measured holding this process for up to a second, and a time taken before them is not it.
const sizes = new Map<string, { cols: number; rows: number }>()
const spawn = PtyProcess.spawn
PtyProcess.spawn = async (opts) => {
  const pty = await spawn.call(PtyProcess, { ...opts, ...sizes.get(opts.file) })
  const wait = pty.waitForOutput.bind(pty)
  pty.waitForOutput = (predicate, ms) => {
    writeFileSync(`${opts.file}.began`, '')
    return wait(predicate, ms)
  }
  return pty
}

interface Size {
  cols: number
  rows: number
}
const DEFAULT: Size = { cols: 120, rows: 40 }

function startOn(file: string, readyTimeoutMs: number, size: Size): Promise<CodexPtyHookAdapter> {
  sizes.set(file, size)
  return CodexPtyHookAdapter.start({ cwd: DIR, role: 'implementer', command: file, readyTimeoutMs })
}

function visible(raw: string, { cols, rows }: Size): string {
  return renderScreen(raw, cols, rows).grid.map((r) => rowText(r)).join('\n')
}

/** Boot resolves, with `shows` on screen by then, having typed nothing to get there. */
async function accepts(script: Script, shows: string, { ready = 8_000, size = DEFAULT } = {}): Promise<void> {
  const file = standIn(script)
  const s = await startOn(file, ready, size)
  try {
    const screen = visible(s.pty.output, size)
    assert.ok(screen.includes(shows), `start() resolved before ${JSON.stringify(shows)} was on screen:\n${screen}`)
    assert.equal(s.isReady, true)
    assert.equal(inputTo(file), '', 'boot must not type at the child')
  } finally {
    await s.close('abandoned')
  }
}

async function failure(script: Script, ready: number, size: Size): Promise<{ message: string; file: string }> {
  const file = standIn(script)
  const e = await startOn(file, ready, size).then(
    async (s) => {
      await s.close('abandoned')
      return undefined
    },
    (err: unknown) => err,
  )
  assert.ok(e instanceof Error, 'start() handed back a seat whose composer does not have the cursor')
  return { message: e.message, file }
}

/** How each refusal says what it saw. */
const SAYS = {
  signIn: /^codex is asking you to sign in/,
  trust: /^codex is asking whether to trust this directory/,
  model: /^codex is asking which model to use/,
  unknown: /its screen is not one recognised as its composer/,
  unfinished: /part way through drawing its screen/,
}

/**
 * Boot rejects on a LIVE child that is showing something else, and the error can be acted on:
 * what kind of screen it is, and where to go and run it. None of the screen's own words are in it.
 */
async function rejects(script: Script, says: RegExp, { ready = 3_000, size = DEFAULT } = {}): Promise<void> {
  const { message, file } = await failure(script, ready, size)
  assert.equal(inputTo(file), '', 'boot must not type at a screen it does not recognise')
  assert.doesNotMatch(message, /exited/, 'the child was alive')
  assert.match(message, says)
  const drawn = visible(script.steps.map((s) => s.write).join(''), size)
  for (const line of drawn.split('\n').map((l) => l.trim())) {
    if (/\p{L}{3}/u.test(line)) assert.ok(!message.includes(line), `quotes the screen's ${JSON.stringify(line)}: ${message}`)
  }
  assert.match(message, /run `codex` in /i, 'names the thing to do')
  assert.ok(message.includes(DIR), 'and the directory to do it in')
  assert.doesNotMatch(message, /never negotiated/, 'it did negotiate; that is the point')
}

// ---- constructed screens

const NEGOTIATE = '\x1b[?2004h\x1b[>5u\x1b[?1004h'
const PLACEHOLDER = 'Ask Codex to do anything'

interface Frame extends Partial<Size> {
  /** Drawn from the top of the screen. */
  above?: string[]
  /** Composer rows, or undefined for a screen with no composer. */
  body?: string[] | undefined
  faint?: boolean
  glyph?: string
  rule?: string
  /** Drawn under the composer. */
  below?: string[]
  /** One-based, as the terminal counts. Defaults to the composer's edit point. */
  cursor?: [row: number, col: number]
  hidden?: boolean
}

/** A whole screen: cleared, drawn, and the cursor left where the child would leave it. */
function frame(f: Frame): string {
  const cols = f.cols ?? DEFAULT.cols
  const rows = f.rows ?? DEFAULT.rows
  const below = f.below ?? ['  GPT-6 Astra low · /workspace/repo', '  ← for agents · ? for shortcuts']
  const put = (row: number, text: string) => `\x1b[${row};1H${text}`
  let out = '\x1b[?2026h\x1b[?25l\x1b[H\x1b[2J' + (f.above ?? []).map((l, i) => put(i + 1, l)).join('')
  let cursor = f.cursor ?? [1, 1]
  if (f.body) {
    const top = rows - below.length - f.body.length - 1
    const rule = (f.rule ?? '─').repeat(cols)
    out += put(top, rule)
    f.body.forEach((l, i) => {
      out += put(top + 1 + i, (i === 0 ? `${f.glyph ?? '›'} ` : '  ') + (f.faint ? `\x1b[2m${l}\x1b[22m` : l))
    })
    out += put(top + 1 + f.body.length, rule)
    below.forEach((l, i) => (out += put(top + 2 + f.body!.length + i, l)))
    cursor = f.cursor ?? [top + f.body.length, f.faint ? 3 : 3 + f.body.at(-1)!.length]
  }
  return out + `\x1b[${cursor[0]};${cursor[1]}H${f.hidden ? '' : '\x1b[?25h'}\x1b[?2026l`
}
const composer = (f: Frame = {}): string => frame({ body: [PLACEHOLDER], faint: true, ...f })

const SIGN_IN = [
  '  Choose how you want to use Codex.',
  '',
  '> 1. Sign in with ChatGPT',
  '  2. Sign in with Device Code',
  '',
  '  Press enter to continue',
]
const NOTICE = ['  A notice nobody has seen before', '  It asks for nothing that is recognised']
const at = (ms: number, write: string) => ({ at: ms, write })
/** Negotiated, and then one screen that stays put. */
const still = (screen: string): Script => ({ steps: [at(0, NEGOTIATE + screen)] })

test('#601 the constructed composer has the recorded one\'s shape', () => {
  // Otherwise the constructed cases below would be testing this file's idea of Codex.
  const shape = (raw: string) => {
    const { grid, cursor, cursorVisible } = renderScreen(raw, DEFAULT.cols, DEFAULT.rows)
    const box = grid.slice(35, 38)
    return { rows: box.map((r) => rowText(r)), solid: box.map((r) => rowText(r, { skipDim: true })), cursor, cursorVisible }
  }
  assert.deepEqual(shape(composer()), shape(recorded('recap-dismissed', 'after-esc')))
  const filled = frame({ body: ['Reply with exactly CONTROL and nothing else. No tools.'] })
  assert.deepEqual(shape(filled), shape(recorded('recap-dismissed', 'filled')))
})

describe('#601 a composer with the cursor in it is ready', { concurrency: 6 }, () => {
  const T = { timeout: 30_000 }

  test('recorded: the recap above the composer, which nothing dismisses', T, () =>
    accepts({ steps: [at(0, recorded('recap-dismissed', 'recap'))] }, 'Your 2026 Codex Recap'))

  test('recorded: the plain composer', T, () =>
    accepts({ steps: [at(0, recorded('recap-dismissed', 'after-esc'))] }, PLACEHOLDER))

  test('recorded: a composer already holding text', T, () =>
    accepts({ steps: [at(0, recorded('recap-dismissed', 'filled'))] }, 'Reply with exactly CONTROL'))

  test('the first send after the recap is the prompt and Enter, and nothing before it', T, async () => {
    // Also what shows that the stand-in's empty input log elsewhere means nothing was sent.
    const file = standIn({ steps: [at(0, recorded('recap-dismissed', 'recap'))] })
    const s = await startOn(file, 8_000, DEFAULT)
    try {
      let outcome: { error: string | undefined } | undefined
      void s.send('say it', { kind: 'orchestrator' }).then(
        () => void (outcome = { error: undefined }),
        (e: Error) => void (outcome = { error: e.message }),
      )
      const until = Date.now() + 5_000
      while (!inputTo(file).endsWith('\r') && Date.now() < until) await new Promise((r) => setTimeout(r, 25))
      assert.equal(inputTo(file), '\x1b[200~say it\x1b[201~\r', `what the child was sent. ${sendOutcome(outcome)}`)
    } finally {
      await s.close('abandoned')
    }
  })

  // The child does not live as long as this window, so a boot that waits it out finds it dead.
  const LONG = { ready: 20_000 }
  test('a quiet composer does not wait the window out', T, () => accepts(still(composer()), PLACEHOLDER, LONG))

  test('a draft of several lines, with the cursor on the last', T, () =>
    accepts(still(frame({ body: ['first line', 'second line', 'third'] })), 'second line'))

  test('slow: a splash that sits still for longer than the quiet wait, then the composer', T, () =>
    accepts({ steps: [at(0, NEGOTIATE + frame({ above: ['  loading'], hidden: true })), at(2_200, composer())] }, PLACEHOLDER, LONG))

  test('slow: one composer frame arriving in pieces, each after a long pause', T, () => {
    const whole = composer()
    const cut = whole.indexOf(PLACEHOLDER) + 4
    return accepts(
      { steps: [at(0, NEGOTIATE), at(1_500, whole.slice(0, cut)), at(3_000, whole.slice(cut))] },
      PLACEHOLDER,
    )
  })

  for (const size of [{ cols: 40, rows: 14 }, { cols: 80, rows: 24 }, { cols: 200, rows: 60 }]) {
    test(`${size.cols}x${size.rows}`, T, () => accepts(still(composer(size)), PLACEHOLDER, { size }))
  }

  const HISTORY = [
    '› an earlier prompt',
    '• It printed:',
    '─'.repeat(DEFAULT.cols),
    '> 1. Sign in with ChatGPT',
    '─'.repeat(DEFAULT.cols),
    '  Press enter to continue',
    '› Watch now',
  ]
  const looks: [string, Frame][] = [
    ['another placeholder', { body: ['Describe a task or press / for commands'] }],
    ['no placeholder at all', { body: [''] }],
    ['a heavier rule', { rule: '━' }],
    ['another footer', { below: ['  some-later-model · 98% left', '  something new · and its key', '  and a third row'] }],
    ['no footer', { below: [] }],
    ['a banner above it', { above: ['  >_ OpenAI Codex (v9.9.9)', '', '  New: a thing you can try'] }],
    ['a resumed history that quotes menus and rules', { above: HISTORY }],
  ]
  for (const [name, f] of looks) {
    test(`drift: ${name}`, T, () => accepts(still(composer(f)), f.body ? `› ${f.body[0]}`.trimEnd() : (f.above?.at(-1) ?? PLACEHOLDER)))
  }
})

describe('#601 a composer under another glyph needs the shortcuts footer to vouch for it', { concurrency: 6 }, () => {
  const T = { timeout: 30_000 }
  for (const glyph of ['\u276f', '\u00bb']) {
    test(`${glyph} over the recorded footer, with the cursor at the empty edit point`, T, () =>
      accepts(still(composer({ glyph })), `${glyph} ${PLACEHOLDER}`))
  }

  const OTHER = { below: ['  enter to submit · esc to go back'] }
  const fields: [string, Frame][] = [
    ['its own footer', { ...OTHER, body: ['Name this device'] }],
    ['the shortcuts hint only in the history above', { ...OTHER, above: ['  ? for shortcuts'] }],
    ['a solid choice where the placeholder would be', { body: ['1. Yes, continue'], faint: false, cursor: [37, 3] }],
    ['the cursor somewhere past the edit point', { cursor: [37, 12] }],
    ['a second row', { body: ['Yes', 'No'], cursor: [36, 3] }],
  ]
  for (const [name, f] of fields) {
    test(`not with ${name}`, T, () => rejects(still(composer({ glyph: '\u276f', ...f })), SAYS.unknown))
  }
  test('not when the glyph is part of a word', T, () => rejects(still(composer({ glyph: 'y' })), SAYS.unknown))
})

describe('#601 raw mode without a focused composer is not ready', { concurrency: 6 }, () => {
  const T = { timeout: 30_000 }

  test('recorded: the signed-out screen', T, () =>
    rejects({ steps: [at(0, recorded('signed-out', 'sign-in'))] }, SAYS.signIn))

  test('a sign-in screen that replaced a composer', T, () =>
    rejects({ steps: [at(0, NEGOTIATE + composer()), at(500, frame({ above: SIGN_IN, hidden: true }))] }, SAYS.signIn))

  test('an unknown screen with a visible cursor of its own', T, () =>
    rejects(still(frame({ above: ['  A notice nobody has seen before', '  Continue? [y/N]'], cursor: [2, 20] })), SAYS.unknown))

  test('a field between rules that is not the composer', T, () =>
    rejects(still(frame({ above: ['  Paste your API key'], body: [''], glyph: '>' })), SAYS.unknown))

  for (const size of [{ cols: 40, rows: 14 }, { cols: 200, rows: 60 }]) {
    test(`sign-in at ${size.cols}x${size.rows}`, T, () =>
      rejects(still(frame({ ...size, above: SIGN_IN, hidden: true })), SAYS.signIn, { size }))
  }

  const MENU = ['  Do you trust the contents of this directory?', '› 1. Yes, continue', '  2. No, quit', '  Press enter to continue']
  test('a menu that hid the cursor, over a composer still on screen', T, () =>
    rejects(still(composer({ above: MENU, hidden: true })), SAYS.trust))

  test('a menu that took the cursor, over a composer still on screen', T, () =>
    rejects(still(composer({ above: MENU, cursor: [2, 3] })), SAYS.trust))

  test('a menu that takes the cursor after the composer was first drawn', T, () =>
    rejects({ steps: [at(0, NEGOTIATE + composer()), at(700, composer({ above: MENU, cursor: [2, 3] }))] }, SAYS.trust))
})

describe('#606 the releases that draw no box round the composer', { concurrency: 6 }, () => {
  const T = { timeout: 30_000 }
  for (const version of ['0.170.0', '0.153.4']) {
    test(`recorded: the ${version} composer`, T, () =>
      accepts({ steps: [at(0, recorded('composer', 'composer', version))] }, PLACEHOLDER))
  }

  const migration = recorded('model-migration', 'menu', '0.153.4')

  test('recorded: the 0.153.4 model migration menu, which replaced a composer', T, () =>
    rejects({ steps: [at(0, migration)] }, SAYS.model))

  test('the same menu, arriving after its composer had been still for longer than the quiet wait', T, () => {
    // Recorded 50 ms apart. What says the composer is not settled is its banner, still loading.
    const cut = migration.indexOf('\x1b[?1049h')
    assert.ok(cut > 0)
    const before = migration.slice(0, cut)
    assert.ok(visible(before, DEFAULT).includes(PLACEHOLDER), 'the first part is the composer')
    return rejects({ steps: [at(0, before), at(2_000, migration.slice(cut))] }, SAYS.model)
  })
})

describe('#601 one ready deadline covers the whole of boot', { concurrency: 6 }, () => {
  const T = { timeout: 30_000 }
  // Not a menu: one of those ends boot on sight, and says nothing about the deadline.
  const BLOCKED = frame({ above: NOTICE, hidden: true })

  test('a late marker and a screen that never goes quiet end at the window, not after it', T, () =>
    rejects({ steps: [at(1_500, NEGOTIATE + BLOCKED)], repeat: { from: 1_600, every: 200, write: BLOCKED } }, SAYS.unknown))

  test('a composer that arrives after the window does not count, however late the marker was', T, () =>
    rejects({ steps: [at(2_000, NEGOTIATE + BLOCKED), at(4_200, composer())] }, SAYS.unknown))

  test('nor does one that arrives before a quiet wait begun inside the window would end', T, () =>
    rejects({ steps: [at(0, NEGOTIATE), at(2_500, BLOCKED), at(3_300, composer())] }, SAYS.unknown))

  /** A composer every 300 ms, each frame seen half drawn first, with the cursor hidden as it is then. */
  const redrawn = (until: number) => {
    const whole = composer()
    const cut = whole.indexOf(PLACEHOLDER)
    return Array.from({ length: until / 300 }, (_, i) => (i + 1) * 300).flatMap((ms) => [
      at(ms, whole.slice(0, cut)),
      at(ms + 60, whole.slice(cut)),
    ])
  }

  test('focus held for long enough early in the window does not end the wait', T, () =>
    rejects({ steps: [at(0, NEGOTIATE), ...redrawn(1_800), at(2_100, BLOCKED)] }, SAYS.unknown))

  test('focus held until the end is enough, whatever frame is open at the deadline itself', T, () =>
    accepts({ steps: [at(0, NEGOTIATE), ...redrawn(2_400), at(2_850, '\x1b[?2026h')] }, PLACEHOLDER, { ready: 3_000 }))

  // The window is 3000 ms, so these land inside its last 500.
  const LATE = 2_700
  const SOON_AFTER = 2_850

  test('a first composer just before the deadline is not ready if it loses focus by then', T, () =>
    rejects({ steps: [at(0, NEGOTIATE), at(LATE, composer()), at(SOON_AFTER, BLOCKED)] }, SAYS.unknown))

  test('nor is one that had focus earlier, lost it, and has it back for a moment', T, () =>
    rejects(
      { steps: [at(0, NEGOTIATE), at(600, composer()), at(1_500, composer()), at(2_200, BLOCKED), at(LATE, composer()), at(SOON_AFTER, BLOCKED)] },
      SAYS.unknown,
    ))

  test('a first composer just before the deadline is ready if it still has focus there', T, () =>
    accepts({ steps: [at(0, NEGOTIATE), at(LATE, composer())] }, PLACEHOLDER, { ready: 3_000 }))

  test('a composer whose screen never goes quiet is ready by the window', T, () =>
    accepts({ steps: [at(0, NEGOTIATE + composer())], repeat: { from: 100, every: 200, write: composer() } }, PLACEHOLDER, { ready: 3_000 }))
})

describe('#601 a frame that has not finished says nothing about focus', { concurrency: 6 }, () => {
  const T = { timeout: 30_000 }
  const END = '\x1b[?2026l'
  /** Everything but the sequence that ends the frame: drawn, cursor placed and shown. */
  const unfinished = (whole: string): string => {
    assert.ok(whole.endsWith(END))
    return whole.slice(0, -END.length)
  }

  test('a redraw to sign-in, still open at the deadline, does not leave the old composer ready', T, () =>
    rejects(
      {
        steps: [
          at(0, NEGOTIATE + composer()),
          at(400, composer()),
          at(800, unfinished(frame({ above: SIGN_IN, hidden: true }))),
        ],
      },
      SAYS.unfinished,
    ))

  test('a composer whose frame stays open past the quiet wait is not ready', T, () =>
    rejects({ steps: [at(0, NEGOTIATE + unfinished(composer()))] }, SAYS.unfinished))

  test('and is once that frame ends', T, async () => {
    const file = standIn({ steps: [at(0, NEGOTIATE + unfinished(composer())), at(2_200, END)] })
    const s = await startOn(file, 8_000, DEFAULT)
    try {
      assert.ok(s.pty.output.endsWith(END), 'start() resolved on the open frame')
    } finally {
      await s.close('abandoned')
    }
  })

  test('a composer redrawn without pause is ready, though a frame is open more often than not', T, () =>
    accepts(
      {
        steps: [at(0, NEGOTIATE + composer())],
        repeat: { from: 100, every: 200, write: unfinished(composer()), then: { after: 130, write: END } },
      },
      PLACEHOLDER,
      { ready: 3_000 },
    ))
})

describe('#508 a child that dies during the composer wait is reported dead', { concurrency: 6 }, () => {
  const T = { timeout: 30_000 }
  const dead = async (script: Script, code: number) => {
    const began = Date.now()
    const { message } = await failure(script, 6_000, DEFAULT)
    assert.ok(Date.now() - began < 5_000, 'a dead child is noticed when it dies, not when the window ends')
    assert.ok(message.includes(`negotiated an interactive terminal and then exited (exit code ${code}) before boot finished`), message)
    assert.match(message, /raising --ready-timeout will not help/)
  }

  test('after drawing its composer', T, () => dead({ ...still(composer()), exit: { at: 800, code: 3 } }, 3))

  test('while showing a screen that is not one, past the quiet wait', T, () =>
    dead({ ...still(frame({ above: NOTICE, hidden: true })), exit: { at: 2_500, code: 4 } }, 4))
})

test('#601 output that arrived while this process was held up is read before the screen is judged', { timeout: 30_000 }, async () => {
  // Timers that came due during a stall run before the reads that did. So the quiet wait can end on
  // a screen whose replacement is already sitting in the pty. The stall is in an immediate because
  // after one in a timer, this loop would read before it looked at its timers again.
  const hold = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_000)
  const stall = setTimeout(() => setImmediate(hold), 700)
  try {
    await rejects({ steps: [at(0, NEGOTIATE + composer()), at(1_000, frame({ above: SIGN_IN, hidden: true }))] }, SAYS.signIn)
  } finally {
    clearTimeout(stall)
  }
})
