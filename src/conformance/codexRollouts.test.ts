/**
 * Historical Codex evidence comes from the sessions of the directory Codex uses (#602).
 *
 * In this checkout the recorded fixtures already answer for both outcomes a rollout can witness, so
 * the rollouts are never reached and the wrong root went unnoticed. The suite is therefore run from
 * a copy of `src` with no fixtures beside it, which is the only state in which the question is asked.
 */
import { strict as assert } from 'node:assert'
import { cpSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { scene } from '../deployment/codexHome.fixture.ts'
import { tempDir } from '../testkit/tempDir.ts'

const ROOT = join(import.meta.dirname, '..', '..')

function rollout(codexDir: string, name: string): void {
  const dir = join(codexDir, 'sessions', '2027', '01', '01')
  mkdirSync(dir, { recursive: true })
  const event = (payload: object) => ({ type: 'event_msg', payload })
  const records = [
    { type: 'session_meta', payload: { id: name, cli_version: '0.1.0' } },
    event({ type: 'task_started', turn_id: 'T' }),
    event({ type: 'user_message', message: 'say it' }),
    event({ type: 'task_complete', turn_id: 'T', last_agent_message: 'said' }),
  ]
  writeFileSync(join(dir, `rollout-${name}.jsonl`), records.map((r) => JSON.stringify(r)).join('\n') + '\n')
}

test('#602 historical rollouts are found under CODEX_HOME, and under ~/.codex only without it', async (t) => {
  const s = scene(t)
  rollout(join(s.home, '.codex'), 'fallback')
  rollout(s.codexHome, 'active')

  const bare = tempDir(t, 'codex-home-bare-suite')
  cpSync(join(ROOT, 'src'), join(bare, 'src'), { recursive: true })
  cpSync(join(ROOT, 'package.json'), join(bare, 'package.json'))
  symlinkSync(join(ROOT, 'node_modules'), join(bare, 'node_modules'))
  const suite = JSON.stringify(pathToFileURL(join(bare, 'src', 'conformance', 'suite.ts')).href)
  const where = `(async () => (await import(${suite})).fixtureOutcomesFor('codex').get('completed')?.where ?? 'none')()`

  const [active, unset, missing] = await Promise.all([
    s.run(where, s.codexHome),
    s.run(where, undefined),
    s.run(where, join(s.codexHome, 'missing')),
  ])
  assert.equal(active, 'task_complete in rollout-active.jsonl')
  assert.equal(unset, 'task_complete in rollout-fallback.jsonl')
  assert.equal(missing, 'none', 'a directory Codex refuses holds no evidence, and another is not consulted')
})
