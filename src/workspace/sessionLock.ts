/**
 * A record that participant sessions are live, and what the tree looked like before they
 * started.
 *
 * This exists because of a specific failure. During a relay run the orchestrator ran
 * `git add -A` and swept ~600 lines of a live implementer's work into two commits about
 * something else. That is the shared-workspace hazard the brief records in §5c — walked
 * into by the operator, not by either agent. The advisor is launched read-only; nothing
 * constrained the human.
 *
 * A rule that lives only in prose is a rule the person who wrote it breaks. So: the tree
 * state is recorded at session start, and Conclave's own tooling refuses broad staging
 * while participants are live.
 *
 * Deliberately NOT a git hook. A hook would also block the implementer from committing
 * its own work, which is legitimate — and possibly necessary, since an advisor in a
 * separate worktree can only see committed state. The guard belongs on the operator's
 * path, not on everyone's.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { writeAtomic } from '../config/install.ts'
import { resolveSession } from './sessionRecord.ts'

/**
 * Who is live. NOT where they are working, and not what they wrote.
 *
 * The distinction is the whole limitation of this file and it is easy to lose. A seat
 * named here is known to exist; its edits are still located the only way this module can
 * locate anything -- `git status --porcelain` in `repoRoot`. A participant working in a
 * separate worktree is therefore invisible to `guard()` no matter how carefully it is
 * registered here, because its dirty paths are in a checkout this porcelain never runs in.
 *
 * And within the shared checkout the list still cannot ATTRIBUTE. Two participants live,
 * one dirty file: the report names both and says the file "may be a participant's work".
 * Nothing in `LockedParticipant` closes that gap, and adding a field would not close it
 * either -- attribution needs a record of writes, which is a different mechanism from a
 * record of who is running.
 *
 * So this stays `{ id, agent }`. It answers "is someone live, and who", which is the
 * question `assertSafeToStage` actually asks.
 */
export interface LockedParticipant {
  id: string
  agent: string
}

export interface LiveSession {
  /** The orchestrator process. Used to detect a lock left behind by a crash. */
  pid: number
  startedAt: number
  participants: LockedParticipant[]
  /** `git status --porcelain` at session start: what was already dirty before them. */
  treeAtStart: string[]
}

export const LOCK_RELATIVE = '.conclave/session.lock'

export function lockPath(repoRoot: string): string {
  return join(repoRoot, LOCK_RELATIVE)
}

/** Conclave's own bookkeeping directory, which must never be reported as anyone's work. */
const OWN_STATE = '.conclave/'

function porcelain(repoRoot: string): string[] {
  try {
    // stderr discarded, not inherited. Outside a repository git writes `fatal: not a git
    // repository` straight to the operator's terminal, and the `catch` below has already
    // decided that case is fine — so the only thing the message did was print an alarming
    // line, unattributed and mid-banner, for a condition being handled.
    return execFileSync('git', ['status', '--porcelain'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split('\n')
      .filter((l) => l.trim())
      // The lock lives inside the repository, so acquiring one dirties the tree. Without
      // this the guard reports itself as a participant edit in any checkout that has not
      // gitignored .conclave/ -- which is every checkout on its first run.
      .filter((l) => !l.slice(3).startsWith(OWN_STATE))
  } catch {
    return []
  }
}

export function acquire(repoRoot: string, participants: LockedParticipant[]): LiveSession {
  const lock: LiveSession = {
    pid: process.pid,
    startedAt: Date.now(),
    participants,
    treeAtStart: porcelain(repoRoot),
  }
  const p = lockPath(repoRoot)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, JSON.stringify(lock, null, 2))
  return lock
}

export function release(repoRoot: string): void {
  rmSync(lockPath(repoRoot), { force: true })
}

/**
 * Add a participant to a lock this process already owns.
 *
 * A seat can arrive after `acquire()` -- a rotation, a seat added mid-run -- and until it
 * is in the lock the guard's message names a set of live participants that is missing one
 * of them. An operator reading "participants are live: advisor" while three are working is
 * being told something false by the guard that exists to stop them acting on false beliefs.
 *
 * Three refusals, and each is a different fact about the lock rather than three shades of
 * "no":
 *
 *   absent    -- there is no session to join. Writing one here would forge a `treeAtStart`
 *                out of a tree that has already been worked in, which is worse than no lock:
 *                every path dirtied since the real session began would silently become
 *                "already dirty at start" and drop out of `changedSinceStart`.
 *   stale     -- the owning process is gone. `read()` reports a stale lock and does not obey
 *                it; appending to one would be obeying it, and would relaunch a crashed
 *                run's bookkeeping as if it were live.
 *   not ours  -- another live orchestrator owns this file. Two writers and a
 *                read-modify-write is a lost update, and the update lost is the record of
 *                who is live.
 *
 * Checked in that order deliberately. A dead pid is also not `process.pid`, so ownership
 * alone would report "another process owns this" about a process that does not exist --
 * true, useless, and it sends the operator looking for a running orchestrator.
 */
export function appendParticipant(
  repoRoot: string,
  participant: LockedParticipant,
): LiveSession {
  const found = read(repoRoot)
  if (!found) {
    throw new Error(
      `no session lock at ${LOCK_RELATIVE} to add ${participant.id} to. ` +
        `Acquire the lock at session start; a lock written now would record a tree that ` +
        `participants have already changed as the tree they started from.`,
    )
  }
  if (found.stale) {
    throw new Error(
      `refusing to add ${participant.id} to a stale session lock: pid ${found.session.pid} ` +
        `is gone, likely a crashed run. Remove ${LOCK_RELATIVE} once you have accounted ` +
        `for its files, then acquire a new one.`,
    )
  }
  if (found.session.pid !== process.pid) {
    throw new Error(
      `refusing to add ${participant.id} to a session lock owned by pid ` +
        `${found.session.pid}; this process is ${process.pid}. Only the orchestrator that ` +
        `acquired the lock may write it.`,
    )
  }

  // Spread rather than assign field by field: `LiveSession` gains fields, and a lock
  // rewritten by a build that predates one would drop it silently -- the reader would see
  // a well-formed lock missing `treeAtStart`, and `guard()` would report every dirty path
  // in the tree as new since session start.
  const updated: LiveSession = {
    ...found.session,
    participants: [...found.session.participants, participant],
  }
  // Atomic by rename, because the guard's readers are not synchronised with its writers.
  // `guard()` runs from the operator's tooling on a tree with agents in it; a reader that
  // caught a truncated lock would get a JSON parse error, `read()` would swallow it as a
  // corrupt lock, and `assertSafeToStage` would wave through the `git add -A` this whole
  // module exists to refuse. Old-or-new is the property that matters; complete is not
  // enough on its own.
  writeAtomic(lockPath(repoRoot), JSON.stringify(updated, null, 2))
  return updated
}

/**
 * Read the lock, treating one left by a dead process as absent.
 *
 * This matters more than it looks: the run that motivated all of this ended by *crashing*,
 * and a crash-proof guard that refuses forever after a crash would be abandoned within a
 * day. A stale lock is reported so it can be explained, not obeyed.
 */
export function read(repoRoot: string): { session: LiveSession; stale: boolean } | undefined {
  const p = lockPath(repoRoot)
  if (!existsSync(p)) return undefined
  let session: LiveSession
  try {
    session = JSON.parse(readFileSync(p, 'utf8'))
  } catch {
    return undefined
  }
  let alive = false
  try {
    process.kill(session.pid, 0)
    alive = true
  } catch {
    alive = false
  }
  return { session, stale: !alive }
}

/**
 * How long this run has been waiting for its operator, or `undefined` when it is not waiting.
 *
 * The pid check is what stops this describing SOME session in the project: `listSessions` orders
 * by recency and the lock names the process guard is reporting on, so a stale record from an
 * earlier run cannot be attributed to the live one.
 */
function pauseLine(repoRoot: string, pid: number): string | undefined {
  let found
  try {
    found = resolveSession(repoRoot)
  } catch {
    return undefined
  }
  if (!('session' in found)) return undefined
  const status = found.session.status
  if (status.pid !== pid) return undefined
  const pause = status.pause
  if (!pause) return undefined
  const mins = Math.max(0, Math.round((Date.now() - pause.at) / 60_000))
  const waited = mins < 1 ? 'less than a minute' : mins === 1 ? '1 minute' : `${mins} minutes`
  return (
    `PAUSED, not working: waiting for an operator answer for ${waited} (${pause.reason}). ` +
    `Answer it by typing the answer, or \`/continue [message]\` -- either resumes the run; ` +
    `\`>both <message>\` only queues a note and leaves it paused.`
  )
}

export interface GuardReport {
  live: boolean
  stale: boolean
  session?: LiveSession
  /** Paths dirty now that were clean when the session started. */
  changedSinceStart: string[]
  messages: string[]
}

/**
 * The report as JSON, for a caller that parses the guard rather than reads it.
 *
 * The mirror of `formatInstallResultJson`: same information as the prose, JSON on stdout,
 * exit code untouched. Every field of the report is emitted rather than a hand-picked
 * subset, so a consumer gating on the guard sees what the prose reader sees — including
 * `session`, which names who is live and when they started. `session` is simply absent
 * when there is no lock; `live: false, stale: false` is the machine-readable form of the
 * prose "no participant sessions are live".
 */
export function formatGuardReportJson(r: GuardReport): string {
  return JSON.stringify(r, null, 2)
}

export function guard(repoRoot: string): GuardReport {
  const found = read(repoRoot)
  if (!found) {
    return { live: false, stale: false, changedSinceStart: [], messages: [] }
  }

  const before = new Set(found.session.treeAtStart.map((l) => l.slice(3)))
  const changedSinceStart = porcelain(repoRoot)
    .map((l) => l.slice(3))
    .filter((path) => !before.has(path))

  const messages: string[] = []
  if (found.stale) {
    messages.push(
      `a session lock from pid ${found.session.pid} is present but that process is gone — ` +
        `likely a crashed run. Remove ${LOCK_RELATIVE} once you have accounted for the files below.`,
    )
  } else {
    messages.push(
      `participants are live: ${found.session.participants.map((p) => `${p.id} (${p.agent})`).join(', ')}`,
    )
    // ...AND WHETHER THEY ARE WORKING OR WAITING FOR THE OPERATOR (#228).
    //
    // "Participants are live" was true of a run parked at a pause and true of one doing the
    // work, which made it useless to the reader who most needs it. Two sessions sat at
    // `implementer_unanswered` for hours -- one of them unnoticed with four operator messages
    // queued behind it -- while guard reported them healthy throughout. #126 is the same shape
    // one layer down: an agent operator polled for 73 minutes and was told `running,
    // pause: none`.
    //
    // Read from the STATUS RECORD rather than the lock, because that is where the answer
    // already is. Putting it in the lock would mean a second writer for a fact one file already
    // holds, and the lock exists to survive a crash rather than to describe a run.
    //
    // Silent when there is no pause and silent when the record cannot be read: guard's job here
    // is to add what it knows, and a run whose record is missing is a case `sessionStaleness`
    // and the `status` command already speak to at more length than one guard line should.
    const paused = pauseLine(repoRoot, found.session.pid)
    if (paused) messages.push(paused)
  }
  if (changedSinceStart.length > 0) {
    // Named as a SNAPSHOT, because that is the honest description and the thing a reader
    // gets wrong. This is `git status --porcelain` at the instant guard ran, minus what was
    // already dirty at session start — so it is a diff, not a record of writes.
    //
    // Reported live: guard listed a file that a `git status` moments later did not. The
    // natural conclusion is that one of them is wrong. Neither is: the participant reverted
    // or finished the file in between, and a tree with agents working in it moves between
    // any two commands. Saying "when this ran" is what makes the two accounts reconcilable
    // instead of contradictory.
    messages.push(
      `${changedSinceStart.length} path(s) dirty when this ran, beyond what was already ` +
        `dirty at session start, and may be a participant's work in progress:\n  ` +
        `${changedSinceStart.join('\n  ')}`,
    )
    if (!found.stale) {
      messages.push(
        `this is a snapshot — participants are live, so \`git status\` a moment later can ` +
          `legitimately differ`,
      )
    }
  }

  return {
    live: !found.stale,
    stale: found.stale,
    session: found.session,
    changedSinceStart,
    messages,
  }
}

/**
 * Throw rather than stage broadly while participants are live.
 *
 * Only ever called from Conclave's own tooling. A live participant's edits are
 * indistinguishable from the operator's at the filesystem level, which is exactly why
 * `git add -A` was able to do what it did.
 */
export function assertSafeToStage(repoRoot: string): void {
  const report = guard(repoRoot)
  if (!report.live) return
  throw new Error(
    `refusing a broad workspace mutation while participants are live.\n  ${report.messages.join('\n  ')}\n` +
      `  Stage explicitly, or stop the session first.`,
  )
}
