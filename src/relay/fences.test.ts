/**
 * `fencedLines`: CommonMark fence recognition, with an unclosed fence read as prose (#531).
 *
 *   node --test src/relay/fences.test.ts
 */

import { strict as assert } from 'node:assert'
import test from 'node:test'
import { fencedLines } from './fences.ts'

/** The fenced indexes of a document given as lines, sorted, for a readable diff. */
function fenced(...lines: string[]): number[] {
  return [...fencedLines(lines.join('\n'))].sort((a, b) => a - b)
}

test('a backtick fence covers its opener, its body and its closer', () => {
  assert.deepEqual(fenced('before', '```', 'UNANSWERED: quoted', '```', 'after'), [1, 2, 3])
})

test('a tilde fence is a fence', () => {
  assert.deepEqual(fenced('before', '~~~', 'UNANSWERED: quoted', '~~~', 'after'), [1, 2, 3])
})

test('an info string on the opener is allowed', () => {
  assert.deepEqual(fenced('```ts', 'x', '```'), [0, 1, 2])
  assert.deepEqual(fenced('~~~ `still` fine', 'x', '~~~'), [0, 1, 2], 'a tilde info string may hold backticks')
})

test('a closer longer than the opener closes it', () => {
  assert.deepEqual(fenced('```', 'x', '`````', 'after'), [0, 1, 2])
})

test('a closer shorter than the opener does not close it', () => {
  // The four-backtick block is how a report quotes a block that itself contains ``` lines.
  assert.deepEqual(fenced('````', '```', 'UNANSWERED: quoted', '```', '````', 'after'), [0, 1, 2, 3, 4])
})

test('a closer of the other character does not close it', () => {
  assert.deepEqual(fenced('```', '~~~', 'UNANSWERED: quoted', '```', 'after'), [0, 1, 2, 3])
  assert.deepEqual(fenced('~~~', '```', 'UNANSWERED: quoted', '~~~', 'after'), [0, 1, 2, 3])
})

test('a closer with text after the run does not close it', () => {
  assert.deepEqual(fenced('```', '``` not a closer', 'x', '```  ', 'after'), [0, 1, 2, 3], 'trailing spaces are allowed')
})

test('fences indented by up to three spaces count; four spaces is indented code, not a fence', () => {
  assert.deepEqual(fenced('- item', '  ```', '  UNANSWERED: quoted', '  ```'), [1, 2, 3])
  assert.deepEqual(fenced('   ```', 'x', '   ```'), [0, 1, 2])
  assert.deepEqual(fenced('    ```', 'UNANSWERED: real', '    ```'), [])
  assert.deepEqual(fenced('\t```', 'UNANSWERED: real', '\t```'), [], 'a tab is four columns of indent')
  // Against a closer that WOULD qualify, so it is the opener's indent that is refused, not the closer's.
  assert.deepEqual(fenced('    ```', 'UNANSWERED: real', '```'), [])
  assert.deepEqual(fenced('\t```', 'UNANSWERED: real', '```'), [])
})

test('the closer\'s indent is independent of the opener\'s', () => {
  assert.deepEqual(fenced('```', 'x', '   ```'), [0, 1, 2])
  assert.deepEqual(fenced('```', 'x', '    ```', 'y'), [], 'a closer indented four spaces closes nothing')
})

test('fewer than three is not a fence', () => {
  assert.deepEqual(fenced('``', 'UNANSWERED: real', '``'), [])
  assert.deepEqual(fenced('~~', 'UNANSWERED: real', '~~'), [])
  // Against a three-run closer, so it is the two-run opener that is refused, not the closer.
  assert.deepEqual(fenced('``', 'UNANSWERED: real', '```'), [])
  assert.deepEqual(fenced('~~', 'UNANSWERED: real', '~~~'), [])
})

test('a backtick run with a backtick after it is an inline code span, not an opener', () => {
  assert.deepEqual(fenced('```code``` inline', 'UNANSWERED: real', '```'), [])
})

test('an unclosed fence opens nothing: the lines after it are prose, so a real marker survives', () => {
  // CommonMark would run this block to the end of the document and swallow the question.
  assert.deepEqual(fenced('Here is the output:', '```', 'some output', '', 'UNANSWERED: a real question?'), [])
})

test('an unclosed opener does not stop a later fence that does close', () => {
  // The ~~~ never closes; the ``` pair after it still fences its line.
  assert.deepEqual(fenced('~~~', 'prose', '```', 'quoted', '```', 'UNANSWERED: real'), [2, 3, 4])
})

test('two fences, with prose between them that stays prose', () => {
  assert.deepEqual(fenced('```', 'a', '```', 'UNANSWERED: real', '~~~', 'b', '~~~'), [0, 1, 2, 4, 5, 6])
})

test('CRLF text gives the same answer as LF', () => {
  assert.deepEqual([...fencedLines('x\r\n```\r\nq\r\n```\r\ny')].sort(), [1, 2, 3])
})

test('text with no fence has no fenced lines', () => {
  assert.deepEqual(fenced('UNANSWERED: real', 'FLAG: real'), [])
  assert.deepEqual(fenced(''), [])
})
