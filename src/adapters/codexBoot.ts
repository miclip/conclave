/**
 * When Codex's screen settles whether its seat is ready, and what is said when it is not (#601, #606).
 *
 * A seat is ready when its COMPOSER has the cursor and the child has stopped drawing. Both, because
 * Codex draws its composer several frames before it has finished starting, and what comes next may
 * take the cursor away. Anything else on screen is one of these:
 *
 *   a prompt    A menu, a sign-in page, a question, a notice to press Enter at. No amount of waiting
 *               answers it, and the first prompt's Enter might. Refused as soon as a finished frame
 *               shows it, whatever the operator said: their word is for a screen nobody recognises.
 *   unknown     Something finished, with words on it, that is neither. Refused once it has not
 *               changed for `STILL_MS`, or, if the operator said to, taken for the composer then.
 *   blank       Nothing to judge. Waited on to the deadline.
 *
 * NOTHING IS TYPED to find out which. A key pressed to clear a screen nobody recognised is the
 * defect itself. The recap needs none: a prompt pasted under it was measured submitting as itself on
 * 0.180.0, and a composer with the cursor is ready whatever is drawn above it.
 *
 * Time is handed in and never read here.
 */
import { rowText, type Screen } from '../process/terminalScreen.ts'
import { composerHasCursor } from './codexComposer.ts'

/** How long Codex must write nothing before its composer is taken as the one it settled on. */
const QUIET_MS = 1_200

/** What is kept of the ready window for a frame in progress to finish. Codex draws one in far less. */
const FRAME_MS = 500

/**
 * How long an unknown screen must go without changing before it is judged.
 *
 * The slowest composer seen on a loaded machine took 422 ms, with a placeholder key and a provider
 * on loopback. That is a LOWER bound: a real login adds network time and account screens before the
 * composer. So this is over 35 times it, and the error it risks is waiting too long.
 */
const STILL_MS = 15_000

export type PromptKind = 'sign-in' | 'trust' | 'model' | 'selection' | 'continue'

export type Refusal =
  | { kind: PromptKind }
  /** Not recognised, and unchanged for `STILL_MS`. */
  | { kind: 'unknown'; shape: string }
  /** Not recognised, and the window ended before it had been still for that long. */
  | { kind: 'changing'; shape: string }
  | { kind: 'blank' }
  /** The window ended inside a frame, so what is on screen is neither the old screen nor the new. */
  | { kind: 'unfinished' }

export type Outcome =
  | { kind: 'ready' }
  /** Not recognised: the operator's word for it, used. */
  | { kind: 'assumed'; shape: string }
  | { kind: 'refused'; reason: Refusal }
  /** Ask again at the child's next output, or at `until`. */
  | { kind: 'wait'; until: number }

export interface Look {
  now: number
  lastOutputAt: number
  /** Whether the last frame has ended; see `frameOpen`. An open one is never judged. */
  finished: boolean
  screen: Screen
}

export class BootDecision {
  readonly #deadline: number
  readonly #assume: boolean
  /** When the unbroken run of finished frames with the composer focused began. */
  #heldSince: number | undefined
  /** The unknown screen being waited on, and when it was first seen like this. */
  #unknown: { content: string; since: number; shape: string } | undefined

  constructor(opts: { deadline: number; assumeComposer: boolean }) {
    this.#deadline = opts.deadline
    this.#assume = opts.assumeComposer
  }

  /**
   * A composer that never stops being redrawn is accepted without the quiet, because a footer that
   * animates is no reason to lose the seat. What stands in for the quiet is focus HELD as long:
   * every finished frame seen over `QUIET_MS` had it. That is decided in the window's last
   * `FRAME_MS`, since its end may fall inside a frame. A composer that appears later than that has
   * shown nothing of the kind, and is judged by the screen at the deadline itself.
   *
   * An unknown screen gets no such allowance. The window ending is not evidence that it is still,
   * and a look that came late counts nothing after the deadline.
   */
  look({ now, lastOutputAt, finished, screen }: Look): Outcome {
    if (finished) {
      const prompt = this.#read(screen, now)
      if (prompt) return { kind: 'refused', reason: { kind: prompt } }
    }
    const quietAt = lastOutputAt + QUIET_MS
    const lastLook = this.#deadline - FRAME_MS
    const wake = [quietAt, lastLook, this.#deadline]
    if (finished && this.#heldSince !== undefined) {
      const held = now - this.#heldSince >= QUIET_MS
      if (now >= quietAt || (held && now >= lastLook) || now >= this.#deadline) return { kind: 'ready' }
    }
    if (finished && this.#unknown) {
      const { since, shape } = this.#unknown
      if (Math.min(now, this.#deadline) - since >= STILL_MS) {
        return this.#assume ? { kind: 'assumed', shape } : { kind: 'refused', reason: { kind: 'unknown', shape } }
      }
      wake.push(since + STILL_MS)
    }
    if (now >= this.#deadline) return { kind: 'refused', reason: this.#outOfTime(finished) }
    return { kind: 'wait', until: Math.min(...wake.filter((t) => t > now)) }
  }

  /** Take in a finished screen, and return what it is asking, if it is asking something. */
  #read(screen: Screen, now: number): PromptKind | undefined {
    const rows = rowsOf(screen)
    const composer = composerHasCursor(screen)
    const prompt = composer ? menuInBox(rows, screen.cursor.row) : promptOn(rows)
    if (composer && !prompt) {
      this.#heldSince ??= now
      this.#unknown = undefined
      return undefined
    }
    this.#heldSince = undefined
    if (prompt) return prompt
    const content = contentOf(screen)
    if (!hasWords(content)) this.#unknown = undefined
    else if (this.#unknown?.content !== content) this.#unknown = { content, since: now, shape: describeScreen(screen) }
    return undefined
  }

  #outOfTime(finished: boolean): Refusal {
    if (!finished) return { kind: 'unfinished' }
    return this.#unknown ? { kind: 'changing', shape: this.#unknown.shape } : { kind: 'blank' }
  }
}

// ---- reading a screen

const hasWords = (text: string): boolean => /[\p{L}\p{N}]/u.test(text)

/** The screen's rows, without the left side of any box drawn round them. Nothing here reads to the end of one. */
const rowsOf = ({ grid }: Screen): string[] => grid.map((r) => rowText(r).replace(/^\s*[\u2502\u2503\u2551] ?/, ''))

const isRule = (row: string): boolean => /^\s*[\u2500-\u257f]{8,}\s*$/.test(row)

/** A selected choice: the mark, a space, and the choice. Sign-in marks with `>`, the others `\u203a`. */
const SELECTED = /^ {0,2}[\u203a>\u276f] (\S.*)$/

const NUMBERED = /^ {0,2}[\u203a>\u276f] \d+\. /

/** The key legend under a menu, as its own row. Prose that mentions the key does not start this way. */
const KEY_HINT = /^\s*(?:[^.]*[\u00b7,] *)?(?:press )?enter (?:to )?(?:select|confirm|continue|choose|retry)\b/i

// All the wording below is in the 0.153.4, 0.170.0 and 0.180.0 binaries.

/** What tells one menu from another, anywhere in it. */
const TITLES: [PromptKind, RegExp][] = [
  ['sign-in', /choose how you want to use codex|sign in with (?:chatgpt|device code)/i],
  ['trust', /do you trust the contents of this directory|hooks need review|trust all and continue/i],
  ['model', /try new model|use existing model/i],
]

/**
 * What a page with no menu opens a row with. Only at the start of one, after at most a number or a
 * spinner, because anywhere else it is somebody talking about it.
 */
const PAGES: [PromptKind, RegExp][] = (
  [
    [
      'sign-in',
      'finish signing in|preparing device code login|open this link in|enter this one-time code|paste or type your api key' +
        '|follow these steps to sign in|sign in to your gateway|sign in with chatgpt to (?:continue|use)',
    ],
    ['trust', 'do you trust the contents of this directory|hooks need review'],
  ] as const
).map(([kind, words]) => [kind, new RegExp(`^[^\\p{L}\\p{N}\\u2022\\u203a]*(?:\\d+\\. )?(?:${words})`, 'iu')])

/** A row of conversation: something Codex said, or a prompt it was given, which is not a choice. */
const SPOKEN = /^ {0,2}(?:\u2022 |\u203a (?!\d+\. ))/

const titled = (kinds: [PromptKind, RegExp][], rows: string[]): PromptKind | undefined =>
  kinds.find(([, words]) => rows.some((r) => words.test(r)))?.[0]

/**
 * What the screen is asking, where no composer has the cursor.
 *
 * This refuses at once and cannot be overridden, and a resumed history may quote any of it. So a
 * menu has to have a menu's parts, and a page without them is read only where nothing on screen is
 * conversation. What is only a little like one is left to be waited on.
 */
function promptOn(rows: string[]): PromptKind | undefined {
  const menu = menuOn(rows)
  if (rows.some((r) => SPOKEN.test(r))) return menu
  const page = titled(PAGES, rows)
  if (page || menu) return page ?? menu
  // A key legend that is the last thing said: nothing is below it for the cursor to be in.
  if (!KEY_HINT.test(rows.findLast(hasWords) ?? '')) return undefined
  return rows.some((r) => SELECTED.test(r)) ? 'selection' : 'continue'
}

/**
 * A menu outside any composer: a marked choice, another choice beside it, and either the key legend
 * below them or, if they are numbered, the wording of a menu that is known. A prompt of two rows
 * that quotes the wording has the rest of it.
 *
 * Read within one block, which a rule ends and so does another marked row.
 */
function menuOn(rows: string[]): PromptKind | undefined {
  const ends = (r: number) => r < 0 || r >= rows.length || isRule(rows[r]!) || SELECTED.test(rows[r]!)
  for (let at = 0; at < rows.length; at++) {
    if (!SELECTED.test(rows[at]!)) continue
    let top = at
    while (!ends(top - 1)) top--
    let bottom = at
    while (!ends(bottom + 1) && !KEY_HINT.test(rows[bottom]!)) bottom++
    const block = rows.slice(top, bottom + 1)
    if (!hasSibling(rows, at, block)) continue
    const hinted = KEY_HINT.test(rows[bottom]!)
    if (hinted || NUMBERED.test(rows[at]!)) {
      const known = titled(TITLES, block)
      if (known || hinted) return known ?? 'selection'
    }
  }
  return undefined
}

/**
 * A menu drawn as the composer is, between two rules with the cursor in it.
 *
 * Only the box and the row of words either side of it are read: a composer is not a menu for what is
 * quoted above it, and the recap's own key legend is above one. A list typed into a composer looks
 * the same between the rules, so it takes the legend or known wording to make this a menu.
 */
function menuInBox(rows: string[], cursorRow: number): PromptKind | undefined {
  let top = cursorRow
  while (top >= 0 && !isRule(rows[top]!)) top--
  let bottom = cursorRow
  while (bottom < rows.length && !isRule(rows[bottom]!)) bottom++
  if (top < 0 || bottom >= rows.length) return undefined
  const body = rows.slice(top + 1, bottom)
  const above = rows.slice(0, top).findLast(hasWords) ?? ''
  const below = rows.slice(bottom + 1).find(hasWords) ?? ''
  const known = titled(TITLES, [above, ...body])
  if (KEY_HINT.test(below)) return known ?? 'selection'
  if (!hasSibling(rows, top + 1, body)) return undefined
  return known ?? (body.some((r) => KEY_HINT.test(r)) ? 'selection' : undefined)
}

/** A numbered choice needs the number either side of its own; any other, a row next to it at the same indent, which the key legend is not. */
function hasSibling(rows: string[], at: number, block: string[]): boolean {
  const choice = SELECTED.exec(rows[at]!)?.[1]
  if (!choice) return false
  const n = Number(/^(\d+)\. /.exec(choice)?.[1] ?? NaN)
  if (Number.isNaN(n)) return [rows[at - 1], rows[at + 1]].some((r) => r !== undefined && /^ {2}\S/.test(r) && !KEY_HINT.test(r))
  return block.some((r) => {
    const other = Number(/^\s*(\d+)\. \S/.exec(r)?.[1] ?? NaN)
    return Math.abs(other - n) === 1
  })
}

/**
 * What a screen says, without what moves on a screen that is doing nothing: spinners, trailing dots,
 * clocks and elapsed times. Anything else that differs is a change, a percentage or a count included,
 * since those mean it is getting somewhere.
 */
function contentOf({ grid }: Screen): string {
  return grid
    .map((row) =>
      rowText(row)
        .replace(/[\u2800-\u28ff\u25d0-\u25d3\u25f4-\u25f7\u2022\u25cf\u25cb\u25e6\u2219\u00b7\u2722\u2733\u2736\u273b\u273d]/g, ' ')
        .replace(/(^|\s)[|/\\-](?=\s|$)/g, '$1')
        .replace(/(?<![\w.:-])\d{1,2}:\d{2}(?::\d{2})?(?:\s?[ap]m)?(?![\w:])/gi, ' ')
        .replace(/(?<![\w.-])\d+(?:\.\d+)?\s?(?:ms|s|m|h)(?!\w)/g, ' ')
        .replace(/(?:\.{1,3}|\u2026)(?=\s|$)/g, '')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .join('\n')
}

/**
 * A screen by its shape. Its words stay out of it, and out of every message here: a screen nobody
 * recognised may hold a sign-in code, a path or somebody's prompt, and these messages are kept in
 * the run's record.
 */
export function describeScreen({ grid, cursor, cursorVisible }: Screen): string {
  const rows = grid.map((r) => rowText(r))
  const n = rows.filter(hasWords).length
  const version = rows.map((r) => /OpenAI Codex \(v(\d+(?:\.\d+)*)/.exec(r)?.[1]).find((v) => v)
  return [
    `${n} row${n === 1 ? '' : 's'} of text`,
    `${rows.some((r) => /^\s*\u203a/.test(r)) ? 'a' : 'no'} \`\u203a\` row`,
    cursorVisible ? `the cursor on row ${cursor.row + 1} at column ${cursor.col + 1}` : 'no cursor shown',
    ...(version ? [`the banner of codex ${version}`] : []),
  ].join(', ')
}

// ---- saying so

/** `conclave`'s flag for `assumeCodexComposer`. */
const FLAG = '`--assume-codex-composer`'
const STILL = `${STILL_MS / 1000} seconds`
const SLOW = 'Raise the window with --ready-timeout SECONDS if the seat is merely slow.'
const UNTYPED = 'so a prompt sent to it could answer something else. Nothing was typed at it.'

const ASKING: Record<PromptKind, string> = {
  'sign-in': 'asking you to sign in',
  trust: 'asking whether to trust this directory or its hooks',
  model: 'asking which model to use',
  selection: 'waiting for a choice from a menu',
  continue: 'waiting for Enter to be pressed',
}

export function refusalMessage(reason: Refusal, cwd: string): string {
  const byHand = `Run \`codex\` in ${cwd} by hand`
  const isComposer = `If what it shows by hand is a composer ready for a prompt, start again with ${FLAG}`
  switch (reason.kind) {
    case 'blank':
      return (
        'codex negotiated an interactive terminal and its screen is blank. Run `codex doctor` to check the ' +
        `installation, config, auth and runtime, and \`codex login status\` to check its credentials. ${SLOW}`
      )
    case 'unfinished':
      return `codex is up, but the ready window ended while it was part way through drawing its screen, ${UNTYPED} ${SLOW} ${byHand} to see what it draws.`
    case 'unknown':
      return (
        `codex is up, but its screen is not one recognised as its composer and has not changed for ${STILL}, ${UNTYPED} ` +
        `The screen, described and not quoted: ${reason.shape}. ${byHand} to see it, and settle anything it asks. ${isComposer}.`
      )
    case 'changing':
      return (
        'codex is up, but its screen is not one recognised as its composer, and the ready window ended before it had ' +
        `been still for ${STILL}, ${UNTYPED} The screen, described and not quoted: ${reason.shape}. ${SLOW} ` +
        `${byHand} to see it, and settle anything it asks. ${isComposer}; ${FLAG} also needs those ${STILL}, inside the window.`
      )
    default: {
      const settle = reason.kind === 'sign-in' ? `Run \`codex login\`, or run \`codex\` in ${cwd} by hand and sign in there` : `${byHand} and answer it`
      return (
        `codex is ${ASKING[reason.kind]}, ${UNTYPED} ${settle}, then start again. ` +
        `${FLAG} cannot get past this: it is only for a screen that is not recognised.`
      )
    }
  }
}

/** For the operator, when their word is what the seat was accepted on. */
export function assumedMessage(shape: string): string {
  return (
    `codex's screen was not recognised as its composer. It had not changed for ${STILL} and ${FLAG} was given, so ` +
    `prompts will be typed at it as if it were. The screen, described and not quoted: ${shape}.`
  )
}

// ---- sign-in text, where the terminal's last words are quoted

/** The pages that show a link, a code or a key, by wording that survives being drawn in pieces. */
const SIGN_IN_PAGE = /one-timecode|finishsigningin|openthislinkin|openthefollowinglink|stepstosignin|pasteortypeyourapikey/i

/** A credential or a link that carries one, whatever is round it. A code only as a row of its own. */
const CREDENTIAL =
  /\bsk-[\w-]{8,}|\beyJ[\w-]{10,}|\bBearer\s+\S{8,}|https?:\/\/\S*(?:[?&](?:code|state|token|client_id|code_challenge)=|\/device\b)|^\W*[A-Z0-9]{4}-[A-Z0-9]{4,5}\W*$/m

/**
 * Whether what a terminal wrote, as plain text, holds something a sign-in would.
 *
 * The page's wording is looked for in all of it and not only in the last rows, because those may be
 * the code alone. An error that merely mentions signing in is a diagnosis and is not this.
 */
export function holdsSignIn(text: string): boolean {
  return SIGN_IN_PAGE.test(text.replace(/\s+/g, '')) || CREDENTIAL.test(text)
}
