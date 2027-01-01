/**
 * Which rollout file belongs to a Codex thread, decided by the thread's id (#590).
 *
 * A Codex hook names two things that are not always about the same thread. `/review` runs its
 * reviewer in a thread of its own, and that thread's hooks carry the MAIN thread's `session_id`
 * beside the REVIEWER's `transcript_path`. Measured on codex-cli 0.180.0.
 *
 * A rollout is named `rollout-<local time>-<thread id>.jsonl`, and its first record is a
 * `session_meta` whose `payload.id` is that same id. `payload.session_id` is NOT the thread's id:
 * a reviewer's rollout carries the main thread's there, so reading it would accept exactly the
 * file this exists to refuse.
 *
 * Never by recency. The reviewer's file is the newer of the two, and another session's may be
 * newer than either.
 */

import { open, readdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const ROLLOUT = new RegExp(`^rollout-.*-(${UUID})\\.jsonl$`, 'i')
/** `<sessions>/YYYY/MM/DD`, the directory a rollout is filed under. */
const DAY_DIR = /[\\/]\d{4}[\\/]\d{2}[\\/]\d{2}$/

/** The thread id in a rollout's filename, or undefined when it is not named like a rollout. */
export function rolloutThreadId(path: string): string | undefined {
  return ROLLOUT.exec(basename(path))?.[1]?.toLowerCase()
}

/**
 * Whether `path` is demonstrably some OTHER thread's rollout.
 *
 * Only a filename that carries a different id says so. One that carries none is no evidence
 * either way, and the hook's word stands.
 */
export function isForeignRollout(path: string, threadId: string): boolean {
  const named = rolloutThreadId(path)
  return named !== undefined && threadId !== '' && named !== threadId.toLowerCase()
}

/**
 * The rollout of `threadId`, given the path of any rollout in the same sessions directory.
 *
 * Undefined means "not there yet": no such file, or one whose first record is not written out.
 * Callers retry; nothing is substituted. Never rejects.
 */
export async function findRollout(threadId: string, near: string): Promise<string | undefined> {
  const day = dirname(near)
  const first = await findIn(day, threadId)
  if (first !== undefined || !DAY_DIR.test(day)) return first
  // A rollout is filed under the day its thread STARTED, so a session left open past midnight has
  // its main rollout in a different directory from a reviewer started today.
  for (const other of await dayDirs(dirname(dirname(dirname(day))))) {
    if (other === day) continue
    const found = await findIn(other, threadId)
    if (found !== undefined) return found
  }
  return undefined
}

async function findIn(dir: string, threadId: string): Promise<string | undefined> {
  for (const name of await names(dir)) {
    const path = join(dir, name)
    if (rolloutThreadId(name) !== threadId.toLowerCase()) continue
    if ((await recordedThreadId(path)) === threadId.toLowerCase()) return path
  }
  return undefined
}

/** Newest first, which is only the order they are looked in: the id still decides. */
async function dayDirs(sessions: string): Promise<string[]> {
  const out: string[] = []
  const numeric = async (dir: string, shape: RegExp): Promise<string[]> =>
    (await names(dir)).filter((n) => shape.test(n)).sort().reverse()
  for (const year of await numeric(sessions, /^\d{4}$/)) {
    for (const month of await numeric(join(sessions, year), /^\d{2}$/)) {
      for (const day of await numeric(join(sessions, year, month), /^\d{2}$/)) {
        out.push(join(sessions, year, month, day))
      }
    }
  }
  return out
}

async function names(dir: string): Promise<string[]> {
  try {
    return await readdir(dir)
  } catch {
    return []
  }
}

/** `session_meta.payload.id`, or undefined while the first record is absent or half written. */
async function recordedThreadId(path: string): Promise<string | undefined> {
  try {
    const file = await open(path, 'r')
    try {
      for await (const line of file.readLines({ autoClose: false })) {
        const record = JSON.parse(line)
        const id = record?.type === 'session_meta' ? record.payload?.id : undefined
        return typeof id === 'string' ? id.toLowerCase() : undefined
      }
    } finally {
      await file.close()
    }
  } catch {
    // Missing, unreadable or mid-write: all "not yet" to a caller that retries.
  }
  return undefined
}
