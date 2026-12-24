/**
 * Which lines of a seat's prose sit inside a fenced code block (#531).
 *
 * The line markers a seat can raise (`UNANSWERED:`, `FLAG:`) are protocol, and a report that
 * QUOTES one, in a block showing a test's output for instance, is not raising it. This answers
 * the one question the marker readers need: is this line quoted?
 *
 * Fences are recognised as CommonMark defines them (spec 0.31, "Fenced code blocks"):
 * - the opener is a run of 3 or more backticks, or 3 or more tildes, indented by at most three
 *   spaces. A backtick opener's info string may not contain a backtick, because such a line is
 *   an inline code span rather than a fence;
 * - the closer is a run of the SAME character, at least as long as the opener's, indented by at
 *   most three spaces, with nothing after it but spaces and tabs. So a ```` ``` ```` line does
 *   not close a `~~~` block, and it does not close a ```` ```` ```` block either.
 *
 * One deliberate departure from the spec: an UNCLOSED fence. CommonMark runs an unclosed block
 * to the end of the document. Here an opener that has no valid closer opens nothing, and the
 * lines after it are read as ordinary prose. The reason is which way an error falls. If a stray
 * or truncated ```` ``` ```` silenced everything after it, a genuine `UNANSWERED:` written
 * further down would be dropped and the run would carry on without the answer it needed: the
 * seat loses authority it was given, and nobody sees that happen. Reading the would-be block as
 * prose fails the other way: at worst a quoted marker counts again, which is the #531 behaviour,
 * an unwanted pause the operator can see and dismiss. A missed question costs more than an extra
 * pause, so an unclosed fence settles on the extra pause.
 *
 * A known gap that fails the same safe way: a fence nested in a container that indents it four
 * spaces or more (a sub-list item, a blockquote's `> `) is not recognised, so its lines count as
 * prose. Recognising those means parsing container blocks, which this does not do.
 */

const OPENER = /^ {0,3}(`{3,}|~{3,})(.*)$/
const CLOSER = /^ {0,3}(`{3,}|~{3,})[ \t]*$/

/**
 * The 0-based indexes of the lines of `text`, split on `\n`, that belong to a closed fenced
 * code block, opener and closer lines included. A trailing `\r` on a line is ignored, so CRLF
 * text gives the same answer.
 */
export function fencedLines(text: string): ReadonlySet<number> {
  const lines = text.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l))
  const fenced = new Set<number>()
  let i = 0
  while (i < lines.length) {
    const open = OPENER.exec(lines[i]!)
    // A backtick run followed by more backticks on the line is an inline code span, not a fence.
    if (!open || (open[1]![0] === '`' && open[2]!.includes('`'))) {
      i++
      continue
    }
    const run = open[1]!
    let close = -1
    for (let j = i + 1; j < lines.length; j++) {
      const c = CLOSER.exec(lines[j]!)
      if (c && c[1]![0] === run[0] && c[1]!.length >= run.length) {
        close = j
        break
      }
    }
    if (close === -1) {
      // Unclosed: this opener opens nothing (see the comment at the top). Keep scanning from the
      // next line, where a fence that does close can still start.
      i++
      continue
    }
    for (let k = i; k <= close; k++) fenced.add(k)
    i = close + 1
  }
  return fenced
}
