/**
 * A command policy is a list of permissions to type text into ANOTHER PROGRAM, so every line
 * of it is a claim about that program with an expiry date.
 *
 *   node --test src/registry/commandPolicy.test.ts
 *
 * The guard that matters most is the one against silent decay, and it is the same one
 * `hookEventNames.test.ts` runs for the same reason: neither an allowance nor a refusal
 * produces an error when the command it names stops existing. An allowance goes on permitting
 * a command that does nothing; a refusal goes on guarding against a hazard that is gone, while
 * reading to any later reader as evidence that someone checked. So every CONSIDERED command on
 * both pty adapters, refusals included, is searched for in the installed bundle on every run.
 *
 * What this cannot prove is that a command WORKS -- that needs a live seat, and no adapter
 * reads the composer's error text in any case. It proves the weaker and more perishable
 * thing: that the name is still one the installed program knows.
 *
 * The THIRD state gets its own guards below. `unsupported` and absence both refuse every
 * command, so nothing about the refusal itself distinguishes them, and the tests have to.
 */

import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { defaultRegistry } from './builtin.ts'
import {
  CLAUDE_COMMAND_POLICY,
  CODEX_COMMAND_POLICY,
  NO_COMPOSER_COMMAND_POLICY,
  ruleOnCommand,
} from './commandPolicy.ts'
import { ABSENT_LITERAL_CANARY, installedBundle } from './installedBundle.ts'
import type { CommandPolicy } from './types.ts'

/** Narrow to the declared arm, failing with a useful message rather than a type error. */
function declared(policy: CommandPolicy | undefined, who: string) {
  assert.ok(policy, `${who} must carry a policy`)
  assert.equal(policy.kind, 'declared', `${who} must declare a list, not ${policy.kind}`)
  return policy as Extract<CommandPolicy, { kind: 'declared' }>
}

// NO VERSION COLUMN, deliberately. #201 removed the comparison against a hardcoded copy of
// each policy's pin, because a copy only proves the file agrees with itself; the literals were
// left behind and drifted until #425. The pin lives beside the literals it was read from, in
// `commandPolicy.ts`. Do not reintroduce one here.
const PINNED: ReadonlyArray<readonly [string, Extract<CommandPolicy, { kind: 'declared' }>]> = [
  ['claude', CLAUDE_COMMAND_POLICY as Extract<CommandPolicy, { kind: 'declared' }>],
  ['codex', CODEX_COMMAND_POLICY as Extract<CommandPolicy, { kind: 'declared' }>],
]

for (const [command, policy] of PINNED) {
  test(`every command the ${command} policy considered is one the installed ${command} still has`, (t) => {
    // Asserted BEFORE the skip below, deliberately. Everything after it degrades to a skip on
    // a machine without that CLI installed, and a guard that can be skipped must not be the
    // only thing standing between an emptied list and a green run.
    assert.ok(
      policy.commands.length >= 9,
      `the search below is worthless over a list this short; it must cover every ${command} command considered`,
    )

    const found = installedBundle(command)
    if ('why' in found) {
      t.diagnostic(`skipped: ${found.why}`)
      return
    }
    t.diagnostic(`checked against ${found.at} (${found.bytes.byteLength}B)`)

    assert.equal(
      found.bytes.includes(ABSENT_LITERAL_CANARY),
      false,
      'the canary was found, so the search matches anything and the assertions below are vacuous',
    )

    // Refusals are searched exactly as allowances are. A refusal naming a command the CLI no
    // longer has is stale in the more dangerous direction: it looks like a live guard.
    const missing = policy.commands.filter((c) => !found.bytes.includes(c.source))
    assert.deepEqual(
      missing.map((c) => `${c.command} (${c.disposition})`),
      [],
      `these declarations were read from a ${command} that is no longer the installed one, so each must be re-derived against it -- an allowance that permits nothing and a refusal that guards nothing both read as checked`,
    )

    // And every alias that HAS a literal naming its relationship to the primary (#424). The
    // ones with `null` cannot be searched for, and are listed by name in a test below instead.
    const missingAliases = policy.commands.flatMap((c) =>
      (c.aliases ?? [])
        .filter((a) => a.source !== null && !found.bytes.includes(a.source))
        .map((a) => `${a.command} -> ${c.command}`),
    )
    assert.deepEqual(
      missingAliases,
      [],
      `the literal tying each of these aliases to its command is gone from the installed ${command}, so the alias must be re-checked in the composer and either re-sourced or marked null`,
    )
  })

  test(`the ${command} policy records ONE version its literals were read from`, () => {
    // #201: this compared the pin against a hardcoded copy of itself, and passed while the pin
    // sat two releases behind the installed CLI. Both sides said the same thing, so it proved
    // the file agreed with itself and nothing about the program it describes.
    //
    // What the pin is FOR is saying when someone last looked. Whether the declarations are still
    // true is answered by the bundle search above, which needs no version to do it -- and must
    // not depend on one, because every contributor's install moves on its own schedule.
    assert.match(policy.sourceVersion, /\S/, `${command} must record the version its literals came from`)
    for (const c of policy.commands) {
      assert.ok(c.source.length > 0, `${c.command} must carry a literal the search above can find`)
    }
  })
}

test('a Codex source literal is specific enough to mean something, which a bare name would not be', (t) => {
  // The reason the Codex entries pin descriptions rather than names, made into a check rather
  // than left as an assertion in a comment. Codex is a Rust binary that interns its command
  // names into a packed table, and every short name in it also occurs elsewhere in 300MB. If
  // `compact` alone were treated as evidence, the guard above would pass on a binary that had
  // dropped the command entirely.
  const found = installedBundle('codex')
  if ('why' in found) {
    t.diagnostic(`skipped: ${found.why}`)
    return
  }
  // The demonstration: the bare name is present in a context that has nothing to do with the
  // command, so a name search cannot distinguish a live command from a coincidence.
  assert.ok(
    found.bytes.includes('compact'),
    'if even this were absent the point below would be moot, and the /compact entry would already have failed above',
  )
  const description = CODEX_COMMAND_POLICY.kind === 'declared'
    ? CODEX_COMMAND_POLICY.commands.find((c) => c.command === '/compact')?.source
    : undefined
  assert.equal(
    description,
    'summarize conversation to prevent hitting the context limit',
    'the /compact entry must pin the description, not the name, or it proves nothing about the command',
  )
})

test('Claude allows exactly the work-mode changes and refuses exactly the rest', () => {
  // Read through the registry rather than off the constant, so the WIRING is pinned too.
  const policy = declared(defaultRegistry().get('claude').commandPolicy, 'claude')
  const by = (d: string) => policy.commands.filter((c) => c.disposition === d).map((c) => c.command).sort()

  assert.deepEqual(
    by('allowed'),
    ['/compact', '/goal', '/loop'],
    'the seat may be asked to summarise its conversation, to hold a condition before stopping, and to repeat a prompt on an interval; /loop’s turns are charged like any other since #208, so the turn ceiling stays true and what is still lost is their reports, which nothing collects',
  )
  assert.deepEqual(
    by('refused'),
    ['/clear', '/config', '/exit', '/hooks', '/model', '/permissions', '/rewind'],
    'each of these either ends or discards the continuity the relay believes it has, or changes what the operator configured',
  )
})

test('Codex allows exactly /compact, and refuses exactly the rest', () => {
  const policy = declared(defaultRegistry().get('codex').commandPolicy, 'codex')
  const by = (d: string) => policy.commands.filter((c) => c.disposition === d).map((c) => c.command).sort()

  assert.deepEqual(
    by('allowed'),
    ['/compact'],
    'the same rule as Claude applied to a different command surface: /compact summarises rather than discards',
  )
  assert.deepEqual(
    by('refused'),
    ['/agents', '/archive', '/cd', '/clear', '/config', '/daemon', '/delete', '/exit', '/experimental', '/fast', '/fork', '/goal', '/hooks', '/init', '/logout', '/memories', '/model', '/new', '/permissions', '/persistent', '/presets', '/quit', '/rc', '/resume', '/review', '/side', '/subagents', '/worktree'],
    'each ends the seat, moves it off the thread the relay tracks, strands its next instruction, or rewrites what the operator configured',
  )
})

test('the two pty policies apply one rule, not two: /compact and /model land the same way on both', () => {
  // The rule lives on `CommandPolicy` and is applied per CLI. If the same verb came out
  // differently on two adapters with no reason given, the rule would not be doing the deciding.
  for (const [agent, policy] of PINNED) {
    const compact = policy.commands.find((c) => c.command === '/compact')
    const model = policy.commands.find((c) => c.command === '/model')
    assert.equal(compact?.disposition, 'allowed', `${agent} /compact is a work-mode change`)
    assert.equal(model?.disposition, 'refused', `${agent} /model rewrites operator configuration`)
  }
})

test('/model is refused because the launch-model report is immutable, not merely because it is configuration', () => {
  // Called out on its own because it is the case with a victim: the other refusals leave the
  // run unable to describe the seat, while this one leaves the run describing it WRONGLY. The
  // launch model is recorded once and never revised, so a mid-run switch does not update that
  // record -- it falsifies it. Asserted on BOTH pty adapters, because the report is the same
  // report either way.
  for (const [agent, policy] of PINNED) {
    const entry = policy.commands.find((c) => c.command === '/model')
    assert.ok(entry, `${agent} must consider /model rather than leave it undeclared`)
    assert.equal(entry.disposition, 'refused')
    assert.match(
      entry.reason,
      /launch-model report|launch model is recorded once and never revised/,
      `${agent} must name the report that becomes false, or the refusal reads as taste`,
    )
  }
})

test('/loop names what it still costs, now that the accounting no longer costs anything', () => {
  // THE REVERSAL, TWICE. #200 declared /loop allowed as a work-mode change; it was then refused
  // on a clause that rule did not have -- a looped turn landed after `#exchangeTurn` returned
  // and was not charged to `--max-turns` (`--rounds` bounds advisor turns and never counted an
  // implementer turn). That was written down as a property of the command. It was a property of
  // the RELAY, and #208 fixed it: an unsolicited `turn_start` is charged like any other, so the
  // turn ceiling is true and the refusal lost its argument.
  //
  // What survives is a real cost of a different kind, and this test exists to keep the entry
  // naming it. `#exchangeTurn` returns on the first `turn_end` after its send, so a looped
  // turn's REPORT is not the report the relay collected: the run cannot say what those turns
  // did. An entry that kept the old counter prose would send the next reader to weigh an
  // argument that has already been answered.
  //
  // The DISPOSITION is not asserted here; the two lists above own it, and duplicating that
  // would mean no mutation could kill either alone.
  const policy = declared(defaultRegistry().get('claude').commandPolicy, 'claude')
  const entry = policy.commands.find((c) => c.command === '/loop')
  const reason = entry?.reason ?? ''
  assert.match(
    reason,
    /report/i,
    'the reason must name what is still lost -- the report -- rather than the counters #208 fixed',
  )
  assert.ok(
    !/not charged|charged to neither/i.test(reason),
    'and must not still claim the turns escape the turn ceiling, which stopped being true at #208',
  )

  // The ADVISOR's copy has to carry it too, and that is the half that actually reaches a
  // decision: `reason` is for reviewers and the refusal path, `description` is what the
  // briefing renders (#206). A cost stated only in the reason is a cost the advisor never sees.
  const description = entry?.description ?? ''
  assert.match(
    description,
    /report/i,
    'the description is what the advisor reads, so the cost it is being asked to spend belongs there',
  )
  // And stated as the cost it IS. Not "the events are lost" -- they reach the stream -- and not
  // anything the advisor could take as observability it lacks: what is missing is a collected
  // report, so the run itself cannot say what those turns did.
  assert.match(
    description,
    /the run cannot say what those turns did/,
    'the advisor-facing cost is that the run cannot say what those turns did',
  )
  // `--rounds` bounds ADVISOR turns (`boundOf`) and has never counted an implementer turn, so
  // naming it here would tell the advisor a self-started turn spends its budget (#432).
  assert.doesNotMatch(
    description,
    /--rounds/,
    'the description must not name --rounds, which never counted a seat turn',
  )
})

test('/hooks is refused on the ground that it can remove conclave’s own turn-completion evidence', () => {
  // The one configuration refusal that would break the orchestrator rather than misdescribe
  // it: the adapter learns a turn ended because `Stop` fires, and a seat that can edit its
  // hooks can unregister it.
  const entry = declared(CLAUDE_COMMAND_POLICY, 'claude').commands.find((c) => c.command === '/hooks')
  assert.ok(entry, '/hooks must be considered')
  assert.equal(entry.disposition, 'refused')
  assert.match(entry.reason, /Stop/, 'the reason must name the signal that would be lost')
})

test('/rewind is refused for discarding continuity backwards, which no other Claude refusal covers', () => {
  // `/clear` empties the context forwards; `/rewind` un-happens turns the relay has already
  // recorded and reported. Distinct enough to be its own entry rather than folded into /clear.
  const entry = declared(CLAUDE_COMMAND_POLICY, 'claude').commands.find((c) => c.command === '/rewind')
  assert.ok(entry, '/rewind must be considered')
  assert.equal(entry.disposition, 'refused')
  assert.match(entry.reason, /already recorded, attributed and reported/)
})

test('Codex /new is refused on parser evidence, not only on the general continuity clause', () => {
  // The Codex adapter latches its transcript path on the first hook that carries one and never
  // revises it, so a new chat is worse there than the same command would be on Claude, whose
  // adapter reassigns the path on every SessionStart. The refusal says so, because a reason
  // that generalised over both would hide the sharper failure.
  const entry = declared(CODEX_COMMAND_POLICY, 'codex').commands.find((c) => c.command === '/new')
  assert.ok(entry, '/new must be considered')
  assert.equal(entry.disposition, 'refused')
  assert.match(entry.reason, /latches the transcript path/)
})

test('the Codex parser really does latch its transcript path, so the reason above is not folklore', () => {
  // A claim about code in this repository, checked against that code. If the latch is ever
  // removed -- reassigning on every hook, as the Claude adapter does -- the /new reason stops
  // being true and this fails rather than going quietly stale.
  const src = readFileSync(join(import.meta.dirname, '..', 'adapters', 'codex.ts'), 'utf8')
  assert.match(
    src,
    /if \(d\.payload\['transcript_path'\] && !this\.#transcriptPath\)/,
    'the Codex adapter no longer latches the transcript path, so the /new refusal must be re-argued',
  )
})

test('Codex /compact is allowed on evidence that compaction stays inside the rollout being tailed', () => {
  // The one Codex allowance that had to be argued rather than assumed. `/new` is refused below
  // because it starts a rollout the latched transcript path cannot follow; a `/compact` that
  // did the same would have to be refused identically. It does not: `compacted` is a record
  // type WITHIN the rollout, and conclave's own Codex parser counts it by reading that type
  // out of the transcript it is already tailing. If that ever stops being how compaction
  // arrives, the allowance has to be re-argued, and this fails rather than going stale.
  const src = readFileSync(join(import.meta.dirname, '..', 'transcript', 'parse.ts'), 'utf8')
  assert.match(
    src,
    /d\.type === 'compacted'/,
    'the Codex parser no longer reads a compaction out of the rollout it is tailing, so /compact may now break the transcript latch the way /new does',
  )
  const entry = declared(CODEX_COMMAND_POLICY, 'codex').commands.find((c) => c.command === '/compact')
  assert.equal(entry?.disposition, 'allowed')
})

test('Codex /review is refused for its preset picker, and the form with instructions with it (#426)', () => {
  // Its description reads as a harmless work-mode change, which is how it came to be allowed.
  // The refusal rests on what the bare form does. The reason must also say why the other form is
  // refused with it, and must not claim that one still strands the seat: it ends now (#586).
  for (const line of ['/review', '/review check calc.py']) {
    const ruling = ruleOnCommand(CODEX_COMMAND_POLICY, line)
    assert.equal(ruling.verdict, 'refused', line)
    assert.match(ruling.reason, /picker/, 'the bare form')
    assert.match(ruling.reason, /covers a command in every form/, 'the form with instructions')
    assert.doesNotMatch(ruling.reason, /never sees it end|no `Stop`/, 'a failure that was fixed')
  }
})

test('Codex /goal is refused for its model picker, in both of its forms (#426)', () => {
  // Claude's /goal is allowed and shares only the name. Bare, this one opens a picker that
  // swallows the next instruction and changes the model; with text it is an ordinary message.
  for (const line of ['/goal', '/goal finish the work']) {
    const ruling = ruleOnCommand(CODEX_COMMAND_POLICY, line)
    assert.equal(ruling.verdict, 'refused', line)
    assert.match(ruling.reason, /model picker/, 'the bare form')
    assert.match(ruling.reason, /sent as an ordinary message/, 'the form with text')
  }
})

test('Codex /presets is refused because it can carry a command this policy never sees (#426)', () => {
  const ruling = ruleOnCommand(CODEX_COMMAND_POLICY, '/presets')
  assert.equal(ruling.verdict, 'refused')
  assert.match(ruling.reason, /get round this policy/)
})

test('Codex /compact tells the advisor it takes no argument (#426)', () => {
  // With one, Codex treats the line as an ordinary message. The description is the only text the
  // advisor sees, and it must not be briefed with a hint that contradicts it.
  const entry = declared(CODEX_COMMAND_POLICY, 'codex').commands.find((c) => c.command === '/compact')
  assert.match(entry?.description ?? '', /Takes no argument/)
  assert.equal(entry?.argumentHint, undefined)
})

test('Codex /btw is refused as /side, not as undeclared (#426)', () => {
  const ruling = ruleOnCommand(CODEX_COMMAND_POLICY, '/btw')
  assert.equal(ruling.verdict, 'refused')
  assert.equal(ruling.reason, ruleOnCommand(CODEX_COMMAND_POLICY, '/side').reason)
})

test('every declaration says why, and quotes what it was read from', () => {
  for (const [agent, policy] of PINNED) {
    for (const c of policy.commands) {
      assert.ok(c.command.startsWith('/'), `${agent} ${c.command} must be spelled as it would be typed`)
      assert.ok(c.reason.trim().length > 0, `${agent} ${c.command} must say which clause of the rule decides it`)
      assert.ok(c.source.trim().length > 0, `${agent} ${c.command} must quote what its existence was read from`)
    }
  }
})

test('a run-per-turn adapter declares unsupported, which is not the same answer as a refusal list', () => {
  // A statement about the transport rather than about any verb. Collapsing it into a list of
  // refusals would say someone weighed those commands and said no; collapsing it into absence
  // would say nobody looked. Both misdescribe a structural fact.
  //
  // KIMI ALONE since #217. OpenCode was the other one until its adapter was replaced with an API
  // transport that has somewhere to send a command -- which is the point of that change: the
  // `unsupported` answer was true of the shape conclave drove it through, not of the agent.
  const r = defaultRegistry()
  for (const agent of ['kimi']) {
    const policy = r.get(agent).commandPolicy
    assert.ok(policy, `${agent} must carry a policy`)
    assert.equal(policy.kind, 'unsupported', `${agent} has no composer to deliver a command to`)
    assert.match(policy.reason, /run-per-turn, no composer/)
  }
})

test('no built-in is left undeclared: all four say something', () => {
  const r = defaultRegistry()
  for (const agent of ['claude', 'codex', 'opencode', 'kimi']) {
    assert.ok(r.get(agent).commandPolicy, `${agent} must not be left in the "nobody looked" state`)
  }
})

test('the no-composer reason is true of the code, not just of the sentence', () => {
  // `InputQueue` is the thing that types into a composer. If the adapter carrying
  // `NO_COMPOSER_COMMAND_POLICY` ever acquires one, that policy stops being the right answer and
  // this fails rather than leaving a confident sentence guarding nothing.
  //
  // NARROWED TO THE CLAIM ITSELF since #217. It used to assert that exactly the two composer
  // adapters were the two with a declared list, which stopped being true when `opencode` gained
  // commands it delivers by POST -- a declared list without a composer, which the old assertion
  // had no way to express. What is checked now is the thing the policy actually says: no
  // composer.
  const src = readFileSync(join(import.meta.dirname, '..', 'adapters', 'kimi.ts'), 'utf8')
  assert.ok(
    !src.includes('InputQueue'),
    'kimi carries the no-composer policy, so it must not have acquired a composer',
  )
})

test('every adapter with a declared list can actually deliver one', () => {
  // The claim that has to hold or a policy describes a capability the code does not have: an
  // agent whose policy DECLARES commands must implement `submitRaw`, and one whose policy says
  // `unsupported` must not.
  //
  // "Exactly the two pty adapters, through `InputQueue`" was the rule until #217. It is not any
  // more: `opencode` delivers a command as a POST to `/session/{id}/command`, with no composer,
  // no queue and nothing typed. What survives is the pairing between what a policy says and what
  // the transport can do -- which is the thing worth pinning, and the reason the old rule
  // existed rather than the rule itself.
  const SOURCES: Record<string, string> = {
    claude: 'claude.ts',
    codex: 'codex.ts',
    opencode: 'opencodeApi/adapter.ts',
    kimi: 'kimi.ts',
  }
  const r = defaultRegistry()
  for (const [agent, file] of Object.entries(SOURCES)) {
    const src = readFileSync(join(import.meta.dirname, '..', 'adapters', file), 'utf8')
    const implementsIt = /async submitRaw\(/.test(src)
    const policy = r.get(agent).commandPolicy
    const declares = policy?.kind === 'declared'
    assert.equal(
      implementsIt,
      declares,
      declares
        ? `${agent} declares commands but has no submitRaw to deliver them`
        : `${agent} implements submitRaw but declares no commands, so nothing can reach it`,
    )
  }
})

test('a pty adapter types its commands through the SAME queue its prompts go through', () => {
  // Scoped to the pty adapters, where it means something. A command typed by a second write path
  // could interleave with a send at the same terminal, and the ordering the relay relies on is
  // the queue's. An adapter that POSTs has no such hazard -- there is no shared terminal to
  // interleave at -- which is the same reason it needs none of the prompt-fidelity machinery.
  for (const file of ['claude.ts', 'codex.ts']) {
    const src = readFileSync(join(import.meta.dirname, '..', 'adapters', file), 'utf8')
    assert.match(
      src,
      /async submitRaw\([\s\S]{0,900}?this\.#input\.submit\(/,
      `${file} must deliver a command through the existing input queue, not a second write path`,
    )
  }
})

test('an agent with no policy at all refuses every command, and says nobody looked', () => {
  const ruling = ruleOnCommand(undefined, '/compact')
  assert.equal(ruling.verdict, 'refused')
  assert.match(ruling.reason, /no command policy has been declared/)
})

test('an unsupported transport refuses every command for a different reason than an undeclared one', () => {
  // The distinction the union exists for. Both refuse; a caller that reported them
  // identically would make one of the two problems permanently invisible.
  const unsupported = ruleOnCommand(NO_COMPOSER_COMMAND_POLICY, '/compact')
  const undeclaredAgent = ruleOnCommand(undefined, '/compact')
  assert.equal(unsupported.verdict, 'refused')
  assert.match(unsupported.reason, /run-per-turn, no composer/)
  assert.notEqual(
    unsupported.reason,
    undeclaredAgent.reason,
    '"nowhere to type it" and "nobody read this CLI" must not arrive as the same explanation',
  )
})

test('an unsupported transport refuses even a command that is allowed elsewhere', () => {
  // /compact is allowed on both pty adapters. It is still refused here, because the refusal is
  // about the transport and not about the verb.
  assert.equal(ruleOnCommand(NO_COMPOSER_COMMAND_POLICY, '/compact').verdict, 'refused')
})

test('an allowed command is allowed, and the ruling carries the reason it was allowed for', () => {
  const ruling = ruleOnCommand(CLAUDE_COMMAND_POLICY, '  /compact focus on the failing test  ')
  assert.equal(ruling.verdict, 'allowed')
  assert.equal(ruling.command, '/compact')
  assert.equal(ruling.line, '/compact focus on the failing test', 'arguments survive; only the surrounding whitespace does not')
  assert.match(ruling.reason, /continuity-preserving/)
})

test('a command allowed on one adapter is refused on the other when only one declares it', () => {
  // The policy is per adapter, so the same line must not resolve the same way for both.
  //
  // ONE DIRECTION since #426. Codex's only allowance is /compact, which Claude allows too, so
  // there is no Codex-only allowance left to show the other one with.
  //
  // /proactive is Claude's alias of /loop. Asserted on the Codex side only: /loop's disposition belongs to the
  // list test above, and asserting it here would make that list untestable in isolation. That
  // constraint is about /loop specifically. /goal shows the two agents ruling differently on one
  // name, and there the Codex refusal is a declared one.
  assert.equal(ruleOnCommand(CLAUDE_COMMAND_POLICY, '/goal').verdict, 'allowed')
  assert.equal(ruleOnCommand(CODEX_COMMAND_POLICY, '/goal').verdict, 'refused')
  const other = ruleOnCommand(CODEX_COMMAND_POLICY, '/proactive')
  assert.equal(other.verdict, 'refused')
  assert.match(other.reason, /not declared in this agent’s command policy/, 'undeclared, not ruled against')
})

test('a refused command is refused with its own declared reason, not a generic one', () => {
  const ruling = ruleOnCommand(CLAUDE_COMMAND_POLICY, '/clear')
  assert.equal(ruling.verdict, 'refused')
  assert.equal(ruling.command, '/clear')
  assert.match(ruling.reason, /Discards continuity/)
})

test('an undeclared command is refused, and is distinguishable from a declared refusal', () => {
  // Fails closed. `/resume`, `/context`, `/cost` and everything else nobody considered land
  // here, and the reason says "not declared" rather than borrowing a rule that was never
  // applied to them.
  const ruling = ruleOnCommand(CLAUDE_COMMAND_POLICY, '/resume')
  assert.equal(ruling.verdict, 'refused')
  assert.match(ruling.reason, /not declared in this agent’s command policy/)
})

test('a refused command nested in an allowed one is refused', () => {
  // `/loop 5m /clear` leads with an allowance and carries the policy's plainest refusal in the
  // tail. A check that read only the head would let the second one through -- and this fixture
  // says it best, because the refused tail would run once per interval rather than once.
  //
  // It was given up for `/compact then /clear` while `/loop` was itself refused, on the grounds
  // that the ruling would stop at the head and prove nothing about the tail. `/loop` is allowed
  // on Claude, and the weaker fixture had outlived the reason for it (#446), so the original is
  // back. Both are kept, because one leads with a command taking an ARGUMENT and
  // the other with a bare one -- not because any fault is known to tell them apart: the one
  // mutation that reads only the head fails both, which is stated here rather than implied.
  const ruling = ruleOnCommand(CLAUDE_COMMAND_POLICY, '/loop 5m /clear')
  assert.equal(ruling.verdict, 'refused')
  assert.equal(ruling.command, '/clear', 'the ruling must name the token that decided it, not the one that led')
  const bareHead = ruleOnCommand(CLAUDE_COMMAND_POLICY, '/compact then /clear')
  assert.equal(bareHead.verdict, 'refused')
  assert.equal(bareHead.command, '/clear')
})

test('a line with no slash command is refused rather than treated as one', () => {
  const ruling = ruleOnCommand(CLAUDE_COMMAND_POLICY, 'compact')
  assert.equal(ruling.verdict, 'refused')
  assert.match(ruling.reason, /not a slash command/)
})

/**
 * Every alias whose only evidence is the live composer, by name (#424). Adding a `null` source
 * means adding it here too, so an unsourced alias is a visible decision rather than a default.
 */
const UNSOURCED_ALIASES = [
  'claude /allowed-tools -> /permissions',
  'claude /checkpoint -> /rewind',
  'claude /quit -> /exit',
  'claude /settings -> /config',
  'claude /undo -> /rewind',
  'codex /btw -> /side',
]

test('every alias with no bundle literal is listed by name, so none is added silently', () => {
  const unsourced = PINNED.flatMap(([agent, policy]) =>
    policy.commands.flatMap((c) =>
      (c.aliases ?? []).filter((a) => a.source === null).map((a) => `${agent} ${a.command} -> ${c.command}`),
    ),
  ).sort()
  assert.deepEqual(unsourced, UNSOURCED_ALIASES)
})

test('an alias source names the alias AND its command, so it cannot be the primary’s literal borrowed', () => {
  // The /quit failure (#427): a source that names only the primary is found whenever the
  // primary exists, so its search cannot fail for the alias. A literal that contains neither
  // slash form, or only one, is not evidence about the relationship.
  for (const [agent, policy] of PINNED) {
    for (const c of policy.commands) {
      for (const a of c.aliases ?? []) {
        if (a.source === null) continue
        assert.ok(a.source.includes(a.command), `${agent} ${a.command}: the source must name the alias`)
        assert.ok(a.source.includes(c.command), `${agent} ${a.command}: the source must name ${c.command}`)
      }
    }
  }
})

test('no name is declared twice in one policy, as a command or as an alias', () => {
  // `ruleOnCommand` keys one map by every name, so a duplicate would be ruled by whichever
  // entry happened to come last, silently.
  for (const [agent, policy] of PINNED) {
    const names = policy.commands.flatMap((c) => [c.command, ...(c.aliases ?? []).map((a) => a.command)])
      .map((n) => n.toLowerCase())
    assert.deepEqual(names.filter((n, i) => names.indexOf(n) !== i), [], `${agent} declares a name twice`)
  }
})

test('an alias of an allowed command is allowed, with the command’s reason (#424)', () => {
  // `/proactive` was refused as undeclared while `/loop` was allowed: one command, two
  // contradictory rulings.
  const loop = ruleOnCommand(CLAUDE_COMMAND_POLICY, '/loop 5m check the build')
  const ruling = ruleOnCommand(CLAUDE_COMMAND_POLICY, '/Proactive 5m check the build')
  assert.equal(ruling.verdict, 'allowed', 'resolved case-insensitively, as a command is')
  assert.equal(ruling.reason, loop.reason)
  assert.equal(ruling.command, '/loop', 'an allowance names the entry that allowed it')
  assert.equal(ruling.line, '/Proactive 5m check the build', 'and the line is submitted as typed')
})

test('an alias of a refused command is refused with the command’s reason, not as undeclared', () => {
  for (const [alias, primary] of [
    ['/reset', '/clear'],
    ['/new', '/clear'],
    ['/settings', '/config'],
    ['/quit', '/exit'],
    ['/checkpoint', '/rewind'],
    ['/undo', '/rewind'],
    ['/allowed-tools', '/permissions'],
  ] as const) {
    const ruling = ruleOnCommand(CLAUDE_COMMAND_POLICY, alias)
    assert.equal(ruling.verdict, 'refused', alias)
    assert.equal(ruling.command, alias, `${alias}: a refusal names the token the advisor typed`)
    assert.equal(ruling.reason, ruleOnCommand(CLAUDE_COMMAND_POLICY, primary).reason, `${alias} has ${primary}’s reason`)
  }
})

test('/goal states its accounting: its own turn is free, the turn after a pause is not, and the usage-limit resume is unknown (#434)', (t) => {
  // The entry used to say the seat "keeps working toward" the condition and that what a goal
  // cost beyond its own turn was duration. That told the advisor a goal buys continued work at
  // no charge. It ordinarily buys one turn: the command's own, which is the raw echo of
  // `submitRaw` and is never marked `unsolicited` (`hookRedelivery.test.ts`), so nothing charges
  // it. An unmet goal then PAUSES, and the seat waits for a message; the relay's next send opens
  // that turn, and a send is an exchange, charged at `#exchangeTurn`.
  //
  // NOT AN ABSOLUTE, and the entry must not read as one: a usage-limit pause says it resumes
  // automatically, and nothing yet shows whether that is the same turn or a new prompt, so
  // whether it is charged is stated as unmeasured rather than guessed in either direction.
  //
  // Asserted on both copies, because the description is what the briefing renders and the
  // reason is what a refusal path and a reviewer read (#206) -- a cost stated in one is a cost
  // the other hides.
  const policy = declared(defaultRegistry().get('claude').commandPolicy, 'claude')
  const entry = policy.commands.find((c) => c.command === '/goal')
  assert.ok(entry, 'claude must consider /goal')
  for (const [field, text] of [
    ['description', entry.description],
    ['reason', entry.reason],
  ] as const) {
    assert.match(
      text,
      /turn is not charged to `--max-turns`/,
      `${field}: the command's own turn is not charged -- say so, or the advisor prices it as a send`,
    )
    assert.match(
      text,
      /opens an ordinary turn, charged to `--max-turns` like any other/,
      `${field}: the turn after an unmet goal is an ordinary charged send, not a free continuation`,
    )
    assert.doesNotMatch(
      text,
      /keeps working|duration/i,
      `${field}: must not claim the seat keeps working on its own, or that the remaining cost is duration`,
    )
    assert.match(
      text,
      /ordinarily/,
      `${field}: the pause is the ordinary case, not the only one -- say so, or it reads as an absolute`,
    )
  }

  // THE ONE POINT WHERE THE TWO FIELDS DIFFER, deliberately. Every assertion above covers both,
  // because an accounting fact in one field only is a cost the other reader never sees. The
  // usage-limit resume is the exception: the advisor can do nothing with it -- it cannot cause
  // or avoid a usage-limit reset, and the resume's charge is unmeasured -- and the description
  // is rendered into the briefing on every run whose seat allows the command, so it would be
  // a sentence the advisor pays for on every run and can never act on. "Ordinarily" in the
  // description already says the pause is not absolute. The exception itself is for the
  // maintainer and the reviewer, so it lives in the comment and in `reason`.
  assert.match(
    entry.reason,
    /usage.limit[^.]*resumes automatically when the limit resets[^.]*(unmeasured|has not been measured)/,
    'reason: the usage-limit resume must be named, with its charge stated as unmeasured',
  )
  assert.doesNotMatch(
    entry.description,
    /usage.limit/i,
    'description: the usage-limit resume is not something the advisor can act on, so it stays out of the briefing',
  )

  // The pause is a claim about the installed CLI, so it expires like any other literal here.
  // ASCII fragments only: the bundle's own separators in these lines are a one-byte Latin-1
  // middle dot, which a UTF-8 search would never find.
  const found = installedBundle('claude')
  if ('why' in found) {
    t.diagnostic(`bundle half skipped: ${found.why}`)
    return
  }
  for (const literal of [
    'Send a message to continue, or run /goal clear',
    'goal checks kept finding it unmet this turn',
    // The exception's own evidence. If it goes, the entry is naming a resume that no longer exists.
    'continues automatically when it resets',
  ]) {
    assert.ok(
      found.bytes.includes(literal),
      `"${literal}" is gone from ${found.at}: re-check when an unmet goal pauses and when it resumes by itself, before trusting the accounting above`,
    )
  }
})
