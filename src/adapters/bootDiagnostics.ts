/**
 * The two facts both PTY adapters quote when a boot fails: how the child ended, and what its
 * terminal last showed.
 *
 * Shared because they are the same facts with the same traps, and the adapters had already
 * grown separate copies of the tail (a fix to one pty adapter has repeatedly failed to reach the
 * other). The exit status in particular has one correct rendering and one tempting wrong one.
 */
import { plainScreen, type ExitInfo } from '../process/pty.ts'

/**
 * How the child ended, for a parenthetical: `exit code 3`, `killed by signal 15`.
 *
 * A signal and an exit code are not both facts (#505). A child terminated by a signal has no
 * exit status at all, and node-pty reports `exitCode: 0` for one -- measured: a stand-in that
 * SIGTERMs itself arrives as `{ exitCode: 0, signal: 15 }`. Printing "exit code 0" beside it
 * invites exactly the misreading a boot-failure message exists to prevent, since 0 is success
 * everywhere else an operator looks. So the signal wins and the filler is not shown.
 */
export function exitStatusPhrase(exit: ExitInfo | undefined): string {
  // A message contract, not a state either adapter's call site produces today: `PtyProcess` sets
  // `#alive = false` and `#exit` in the same exit handler, so a dead pty always has its status.
  if (!exit) return 'exit status not recorded'
  return exit.signal ? `killed by signal ${exit.signal}` : `exit code ${exit.exitCode}`
}

/**
 * The last three non-blank lines the terminal showed, as plain text.
 *
 * THROUGH `plainScreen` FIRST: a raw pty buffer is mostly cursor moves, and quoting it produces
 * `\u001b[2G>\u001b[4GTry` -- noise wearing evidence's clothes. Trimmed at both ends because
 * `plainScreen` turns each escape into a space, so a line that began with a colour or cursor move
 * would otherwise be quoted with a stray leading blank.
 */
export function terminalTail(screen: string): string[] {
  return plainScreen(screen)
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .slice(-3)
}

/** ` Its terminal last showed: "a" / "b".`, or '' when it showed nothing. */
export function lastShowed(tail: readonly string[]): string {
  return tail.length > 0 ? ` Its terminal last showed: ${tail.map((l) => JSON.stringify(l)).join(' / ')}.` : ''
}
