/**
 * What an OpenCode seat reasons reaches nobody, followed through a whole run (#609).
 *
 * The real adapter in both seats, the real relay and console, and a server that streams reasoning
 * as 1.18.27 was recorded to. A word appears in the reasoning and nowhere else, so wherever it is
 * found is a leak. A word from the reply is looked for in the same places, or a search that reads
 * nothing would pass.
 *
 *   node --test src/repl/opencodeReasoning.test.ts
 */

import { strict as assert } from 'node:assert'
import { execFileSync, spawn } from 'node:child_process'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { OpenCodeApiAdapter } from '../adapters/opencodeApi/adapter.ts'
import { answeredPrompt, fakeOpenCode } from '../adapters/opencodeApi/fakeServer.ts'
import { OPENCODE_CAPABILITIES } from '../conformance/capabilities.ts'
import { AgentRegistry } from '../registry/registry.ts'
import { NO_DEADLINE_CLOCKS } from '../registry/types.ts'
import { endAfterRunEnded } from '../testkit/afterRun.ts'
import { tempDir } from '../testkit/tempDir.ts'
import { resolveSession } from '../workspace/sessionRecord.ts'
import { runSession } from './session.ts'

/** One per seat, so a leak says whose it is. */
const SECRET = { advisor: 'ADVISORTHOUGHT', implementer: 'IMPLEMENTERTHOUGHT' } as const
const INSTRUCTION = 'Read notes.txt and say what it holds.'
const BEFORE_TOOL = 'Reading the notes now.'
const ANSWER = 'The kettle is blue.\n\nNothing else was touched.'

type Role = keyof typeof SECRET
type Step = ReadonlyArray<readonly [type: string, ...deltas: string[]]>

/** A seat on a stand-in server that reasons before everything `reply` has it say. */
async function opencodeSeat(t: TestContext, role: Role, reply: (prompt: string, turn: number) => string[]) {
  const fake = fakeOpenCode(`ses_${role}`)
  const port = await fake.port
  const prompts: string[] = []
  const script = `console.log('listening on http://127.0.0.1:${port}'); setInterval(() => {}, 1000)`
  t.after(() => fake.close())
  fake.hooks.onPost = (route, res, body) => {
    if (route !== 'prompt_async') return false
    const posted = JSON.parse(body) as { messageID: string; parts: { text: string }[] }
    const text = posted.parts.map((p) => p.text).join('\n')
    prompts.push(text)
    res.writeHead(204).end()
    const steps = reply(text, prompts.length).map((said): Step => [
      ['reasoning', 'I should think. ', SECRET[role], ' Settled.'],
      ['text', ...said.split(/(?<=\. )/)],
    ])
    setImmediate(() => answeredPrompt(`ses_${role}`, { id: posted.messageID, text }, steps).forEach(fake.push))
    return true
  }
  const create = (cwd: string) =>
    OpenCodeApiAdapter.start({
      cwd,
      role,
      spawnFn: () => spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] }),
    })
  return { create, prompts }
}

const filesUnder = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((f) => (f.isDirectory() ? filesUnder(join(dir, f.name)) : [join(dir, f.name)]))

test('#609 an OpenCode seat’s reasoning reaches neither the other seat, the console nor the record', async (t) => {
  const dir = tempDir(t, 'conclave-reasoning')
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: dir })
  writeFileSync(join(dir, '.gitignore'), '.conclave/\n')
  writeFileSync(join(dir, 'notes.txt'), 'The kettle is blue.\n')
  git('init', '-q')
  git('add', '.')
  git('commit', '-qm', 'init')

  const advisor = await opencodeSeat(t, 'advisor', (_prompt, turn) => [turn === 1 ? INSTRUCTION : 'DONE'])
  const implementer = await opencodeSeat(t, 'implementer', (prompt) =>
    prompt.includes(INSTRUCTION) ? [BEFORE_TOOL, ANSWER] : /unresolved/.test(prompt) ? ['NONE'] : ['ack'],
  )
  const registry = new AgentRegistry()
  registry.register({
    id: 'opencode',
    displayName: 'OpenCode (stand-in)',
    capabilities: OPENCODE_CAPABILITIES,
    deadlines: NO_DEADLINE_CLOCKS,
    launch: { command: process.execPath, baseArgs: [] },
    create: (resolved, ctx) => (resolved.role.id === 'advisor' ? advisor : implementer).create(ctx.cwd),
  })

  let shown = ''
  const output = Object.assign(
    new Writable({
      write(c, _e, cb) {
        shown += String(c)
        cb()
      },
    }),
    { columns: 100 },
  )
  const input = new PassThrough()
  const running = runSession({
    cwd: dir, goal: 'Say what the notes hold.', lead: 'opencode', implementer: 'opencode', rounds: 3, checks: [], registry, input, output,
  })
  // A run that goes wrong can pause, and a paused console waits on its input for ever. Ended whatever
  // happens, or a failure here would be a file that never exits.
  t.after(async () => {
    input.end()
    await running.catch(() => undefined)
  })
  await endAfterRunEnded(running, input, { text: () => shown, dir, within: 12_000 })

  const found = resolveSession(dir)
  assert.ok('session' in found, 'the run recorded a session')
  const eventsText = readFileSync(found.session.status.eventsPath, 'utf8')
  const events = eventsText.trim().split('\n').map((l) => JSON.parse(l) as Record<string, any>)
  const runs = filesUnder(join(dir, '.conclave', 'runs'))
  const activity = events.filter((e) => e['type'] === 'activity')
  const report = advisor.prompts.find((p) => p.includes('kettle')) ?? ''

  const cli = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, '../../bin/conclave.ts'), 'events'], { cwd: dir, encoding: 'utf8' })

  const places: Record<string, string> = {
    'messages the seats emitted': JSON.stringify(activity.filter((e) => e['event'].type === 'message')),
    'messages the relay routed': runs.map((f) => readFileSync(f, 'utf8')).join('\n'),
    'the report sent to the advisor': report,
    'the instruction sent to the implementer': implementer.prompts.find((p) => p.includes('notes.txt')) ?? '',
    'the console': shown,
    'events.ndjson': eventsText,
    '`conclave events`': cli,
    'every file of the run': filesUnder(join(dir, '.conclave')).map((f) => readFileSync(f, 'utf8')).join('\n'),
  }
  // A search that could not have found anything would pass, so each place must hold something said.
  for (const [place, text] of Object.entries(places)) assert.match(text, /kettle|notes\.txt/, `precondition: ${place} was read`)

  const thinking = activity.filter((e) => e['event'].type === 'thinking')
  assert.deepEqual(
    {
      leaks: Object.entries(places).flatMap(([place, text]) =>
        Object.entries(SECRET).flatMap(([seat, word]) => (text.includes(word) ? [`${seat} in ${place}`] : [])),
      ),
      outcome: events.findLast((e) => e['type'] === 'run_end')?.['reason'],
      // The closing message, and not the remark before the tool, which the operator still has (#612).
      report: report.split('\n\n').slice(-2).join('\n\n'),
      remarkReached: Object.keys(places).filter((place) => places[place]!.includes(BEFORE_TOOL)),
      thoughtBy: [...new Set(thinking.map((e) => e['participant']))].sort(),
      thinkingCarries: [...new Set(thinking.flatMap((e) => Object.keys(e['event'])))].sort(),
    },
    {
      leaks: [],
      outcome: 'done',
      report: ANSWER,
      remarkReached: ['messages the seats emitted', 'the console', 'events.ndjson', '`conclave events`', 'every file of the run'],
      thoughtBy: ['advisor', 'implementer'],
      thinkingCarries: ['at', 'provisional', 'seq', 'turnKey', 'type'],
    },
  )
})
