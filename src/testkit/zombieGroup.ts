/**
 * A process group holding a zombie that stays one, for tests of when a group counts as gone.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'

/** An awk program over `pid ppid pgid stat` rows: exits 0 once the parent has left and its child is a zombie. */
export const ZOMBIE_READY = `
  $1 == parent && $3 != group { left = 1 }
  $2 == parent && $3 == group && $4 ~ /^Z/ { zombie = 1 }
  END { exit !(left && zombie) }`

/**
 * Leaves the group holding one zombie and nothing else: the child exits, and its parent has moved
 * to a session of its own, does not reap it, and is recorded in the file `parent`. Shell, to be run
 * by the group's leader.
 *
 * The shell waits to see both in the process table, because ending the group while the parent is
 * still in it kills the parent, and the zombie is reaped with it (#589). `/bin/ps` by its path: the
 * tests that use this put a broken `ps` first on PATH. Each of the 200 tries sleeps 0.05s.
 * `forkAfterS` is for showing that the wait is what makes this safe on a slow machine.
 */
export const zombie = (forkAfterS = 0) => `perl -MPOSIX -e 'sleep ${forkAfterS}; if (!fork) { exit } POSIX::setsid(); sleep 12' >/dev/null 2>&1 & parent=$!; echo $parent > parent
tries=0
until /bin/ps -A -o pid=,ppid=,pgid=,stat= | awk -v group=$$ -v parent=$parent '${ZOMBIE_READY}'
do
  tries=$((tries + 1))
  if [ $tries -ge 200 ]; then echo 'the zombie fixture was never ready' >&2; exit 1; fi
  sleep 0.05
done`

/**
 * Kill the zombie's parent, by the pid it recorded in `dir`, however the test ends: it has left the
 * group, so nothing that ends the group reaches it. Call it straight after the run.
 */
export function endZombieParentAfter(t: TestContext, dir: string): void {
  const parent = Number(readFileSync(join(dir, 'parent'), 'utf8').trim())
  if (!(parent > 1)) throw new Error('the zombie fixture did not record its parent')
  t.after(() => {
    try {
      process.kill(parent, 'SIGKILL')
    } catch (e) {
      // Already gone, if the fixture failed while the parent was still in the group.
      if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e
    }
  })
}
