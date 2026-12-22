/**
 * `plainScreen`, the renderer both PTY adapters quote and pattern-match screens through (#505).
 *
 * Its escape stripping was covered by every folder-trust test; its whitespace collapsing was
 * covered by none -- breaking it left the whole suite green, because each caller re-collapses
 * or trims afterwards. Pinned directly so the shared function's own contract is what is checked.
 */
import { strict as assert } from 'node:assert'
import test from 'node:test'

import { plainScreen } from './pty.ts'

test('#505 plainScreen collapses runs of horizontal whitespace to one space and keeps newlines', () => {
  assert.equal(plainScreen('a \t  b\n\n c\t\td   \ne'), 'a b\n\n c d \ne')
})

test('#505 plainScreen replaces each escape with a space, and the spaces it leaves collapse too', () => {
  assert.equal(plainScreen('trust\u001b[20Gthis\u001b[25G  folder\u001b]0;title\u0007!'), 'trust this folder !')
})
