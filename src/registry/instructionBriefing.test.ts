/**
 * The briefing renderer is a pure function of two inputs, and each guard below pins one of the
 * ways that stops being true.
 *
 * The block is not wired into a run yet. That is the reason to pin it now rather than after:
 * every property here is one an edit made under pressure to ship a briefing would quietly drop,
 * and a briefing is the hardest artefact in this system to notice being wrong -- nobody sees it
 * but the advisor, and the advisor cannot tell a capability it was never told about from one the
 * seat does not have.
 *
 *   node --test src/registry/instructionBriefing.test.ts
 */

import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import {
  CAPABILITY_DESCRIPTORS,
  instructionBriefingForSeats,
  instructionCapabilityBriefing,
  type CapabilityDescriptor,
} from './instructionBriefing.ts'
import { EVIDENCE_LEVELS } from '../contract/outcome.ts'
import { CLAUDE_COMMAND_POLICY } from './commandPolicy.ts'
import type { CommandPolicy, GradedClaim, InstructionCapabilities } from './types.ts'

const claim = (over: Partial<GradedClaim> = {}): GradedClaim => ({
  supported: true,
  evidence: 'inferred_from_documented_event',
  source: 'a literal in the installed binary',
  sourceVersion: '1.0.0',
  ...over,
})

/**
 * Every capability declared supported, with the keys written in the REVERSE of the render
 * order. A renderer that iterated the declaration instead of the descriptors would order its
 * block by however this literal happened to be typed, and would pass a test whose fixture was
 * written in the convenient order.
 */
const ALL_SUPPORTED: InstructionCapabilities = {
  autonomousLoop: claim(),
  boundedIteration: claim(),
  asyncPromptSubmission: claim(),
  sessionBackgrounding: claim(),
  turnBoundedLifetime: claim(),
  backgroundTasks: claim(),
  subagents: claim(),
}

test('the seven canonical terms render in the descriptors’ order, not the declaration’s', () => {
  assert.deepEqual(
    CAPABILITY_DESCRIPTORS.map((d) => d.key),
    [
      'subagents',
      'backgroundTasks',
      'turnBoundedLifetime',
      'sessionBackgrounding',
      'asyncPromptSubmission',
      'boundedIteration',
      'autonomousLoop',
    ],
    'all seven §4a terms, with the three background rows adjacent and escalating in scope',
  )
  const text = instructionCapabilityBriefing(CAPABILITY_DESCRIPTORS, ALL_SUPPORTED)
  // The withheld rows are NAMED, so marking another `notInstructable` has to fail HERE rather than
  // quietly shrink the set the loop below iterates. The filter itself is proven from a fixture, below.
  const offered = CAPABILITY_DESCRIPTORS.filter((d) => !('notInstructable' in d))
  assert.deepEqual(
    CAPABILITY_DESCRIPTORS.filter((d) => 'notInstructable' in d).map((d) => d.key),
    ['sessionBackgrounding'],
    'the only capability no seat is offered (#619)',
  )
  const at = offered.map((d) => {
    const i = text.indexOf(d.instruction)
    assert.notEqual(i, -1, `${d.key} must be rendered at all`)
    return i
  })
  assert.deepEqual(at, [...at].sort((a, b) => a - b), 'rendered in descriptor order')
})

/**
 * A descriptor table no production row is in, so the `notInstructable` filter can be proven on
 * data this file controls.
 *
 * Which production row is withheld is a judgement that can change, as `autonomousLoop`'s did
 * (#432), and the filter has to hold whichever it is. The keys are borrowed because `key` must name
 * an `InstructionCapabilities` field; every word a block could print is invented, so a hit in the
 * text can only have come from this table. `src/relay/capabilityBriefing.test.ts` has the run-level
 * counterpart, on the row production does withhold.
 */
const FIXTURE_DESCRIPTORS: readonly CapabilityDescriptor[] = [
  { key: 'subagents', term: 'fixture term that is offered', instruction: 'do the offered fixture thing' },
  {
    key: 'boundedIteration',
    term: 'fixture term that is withheld',
    instruction: 'do the withheld fixture thing',
    notInstructable: 'a reason this fixture invented',
  },
]
const [OFFERED, WITHHELD] = FIXTURE_DESCRIPTORS as [CapabilityDescriptor, CapabilityDescriptor]

test('a capability this orchestrator cannot act on stays declared and renders nothing', () => {
  const both = { subagents: claim(), boundedIteration: claim() }
  const text = instructionCapabilityBriefing(FIXTURE_DESCRIPTORS, both)

  // The withheld row is DECLARED SUPPORTED and still absent: the mark, not the claim, drops it.
  assert.ok(text.includes(`${OFFERED.term} — ${OFFERED.instruction}.`), 'its neighbour renders')
  assert.ok(!text.includes(WITHHELD.instruction), 'its instruction never reaches the advisor')
  assert.ok(!text.includes(WITHHELD.term), 'and neither does its term')

  // THE CONTROL that makes the absence mean something. The same row with the mark removed,
  // under the same declaration, renders -- so it is the mark doing the dropping, and not a key
  // the declaration happens to miss or a term the renderer happens not to print.
  const unmarked: CapabilityDescriptor = { key: WITHHELD.key, term: WITHHELD.term, instruction: WITHHELD.instruction }
  assert.ok(
    instructionCapabilityBriefing([OFFERED, unmarked], both).includes(WITHHELD.instruction),
    'unmarked, the very same row is offered',
  )

  // INDISTINGUISHABLE IN THE OUTPUT from the two other ways a row is not offered, byte for byte.
  // Distinct in the data -- a mark on the descriptor, a `false` on the claim, a missing key --
  // and one rendering, because none of the three is something to tell the advisor.
  const withheldOnly = instructionCapabilityBriefing(FIXTURE_DESCRIPTORS, { boundedIteration: claim() })
  assert.equal(withheldOnly, '', 'a seat whose only claim is withheld costs no briefing at all')
  assert.equal(
    text,
    instructionCapabilityBriefing(FIXTURE_DESCRIPTORS, { subagents: claim(), boundedIteration: claim({ supported: false }) }),
    'withheld reads exactly as declared false',
  )
  assert.equal(
    text,
    instructionCapabilityBriefing(FIXTURE_DESCRIPTORS, { subagents: claim() }),
    'and exactly as not declared at all',
  )

  // The closing sentence had to move with it. "Anything not listed is simply not claimed for
  // that seat" is FALSE the moment a claimed capability is withheld, and it is false in the
  // worst direction: it invites the advisor to conclude a gap in the seat from our own choice.
  assert.doesNotMatch(text, /not claimed for that seat/, 'the block does not deny the claim exists')
})

/**
 * A policy with one of each disposition, so a test can tell "rendered the allowed one" from
 * "rendered whatever it was given". Both entries are invented: the real ones are argued in
 * `commandPolicy.ts` and pinned against the installed CLIs there, and repeating a real verb
 * here would make this test fail the day that argument is revisited.
 */
const POLICY: CommandPolicy = {
  kind: 'declared',
  sourceVersion: 'test',
  commands: [
    { command: '/allowed', disposition: 'allowed', description: 'what the seat gets out of it.', reason: 'a mode change this test invented.', source: 'test' },
    { command: '/forbidden', disposition: 'refused', description: 'what this invented command does.', reason: 'a refusal this test invented.', source: 'test' },
  ],
}

test('the block also lists the seat’s allowed commands, and teaches how to ask for one', () => {
  // A command is not a capability and the block must not let them blur: a capability is
  // something the seat can be TOLD to do inside its turn, a command is something the
  // orchestrator TYPES into its composer between turns. The advisor acts on the difference --
  // one goes in the instruction, the other on a line of its own.
  const text = instructionCapabilityBriefing(CAPABILITY_DESCRIPTORS, ALL_SUPPORTED, undefined, POLICY)

  // Rendered from the policy's own words, in the shape the capability bullets use.
  // #206: THE DESCRIPTION, not the reason. The two were one field, and the briefing rendered
  // the wrong one -- an advisor deciding whether to ask for a command was handed the argument
  // for why conclave permits it. That matters most where it is least visible: the advisor need
  // not share a vendor with the seat it is briefing, so this string is not a reminder of
  // something it already knows, it is the entire basis of the decision.
  assert.ok(
    text.includes('  - /allowed — what the seat gets out of it.'),
    'an allowed command is rendered as its verb and what it DOES',
  )
  assert.ok(
    !text.includes('a mode change this test invented.'),
    'and the disposition’s justification is for reviewers and the refusal path, not the menu',
  )

  // A transport with no composer offers no verb, so it must add NOTHING -- not its reason, not
  // a heading, not a blank line. Byte equality with the same call given no policy at all is the
  // strong form: a weaker check passes while the run pays a paragraph for a seat that cannot
  // take a command.
  assert.equal(
    instructionCapabilityBriefing(CAPABILITY_DESCRIPTORS, ALL_SUPPORTED, undefined, {
      kind: 'unsupported',
      reason: 'this transport has nowhere to type a command',
    }),
    instructionCapabilityBriefing(CAPABILITY_DESCRIPTORS, ALL_SUPPORTED),
    'an unsupported transport adds nothing at all to the block',
  )

  // THE SYNTAX, on a line of its own and drawn from the list. `COMMAND_MARKER` matches a line
  // whose payload follows the marker, so an example shown mid-sentence teaches a line that is
  // never lifted; an example naming a verb this seat lacks teaches one that is always refused.
  assert.match(text, /^COMMAND: \/allowed$/m, 'the example is a standalone line naming a command this seat has')

  // The three things a request is NOT, each stated because an advisor that assumes the opposite
  // misreads what happened: it waits for a boundary, it is not applied when written, and
  // nothing checks it afterwards.
  assert.match(text, /held until the seat reaches a TURN BOUNDARY/, 'a request is queued, not applied')
  assert.match(text, /does not take effect at the moment you ask/, 'and is not immediate')
  assert.match(
    text,
    /the submission is recorded, the outcome is not/,
    'and its result is never confirmed, because no adapter reads the composer',
  )
})

test('an alias is not a menu item: the briefing lists each allowed command once, by its own name', () => {
  // #424. An alias resolves to its command, so listing it would offer the advisor the same
  // command twice under two names, with nothing to say they are one.
  const aliased: CommandPolicy = {
    kind: 'declared',
    sourceVersion: 'test',
    commands: [{ ...POLICY.commands[0]!, aliases: [{ command: '/second-name', source: null }] }],
  }
  const text = instructionCapabilityBriefing(CAPABILITY_DESCRIPTORS, ALL_SUPPORTED, undefined, aliased)
  assert.ok(text.includes('  - /allowed — what the seat gets out of it.'), 'the command is listed')
  assert.ok(!text.includes('/second-name'), 'its alias is not')

  // And on the real policy, where the duplicate would have been `/proactive` beside `/loop`.
  const claude = instructionCapabilityBriefing(CAPABILITY_DESCRIPTORS, ALL_SUPPORTED, undefined, CLAUDE_COMMAND_POLICY)
  assert.match(claude, /^ {2}- \/loop /m)
  assert.ok(!claude.includes('/proactive'), '/proactive is not offered as a second /loop')
})

test('a command that takes an argument is briefed with it, and one that takes none is not', () => {
  // A command briefed without the argument it requires teaches a line that parses, delivers,
  // and does nothing -- and because no adapter reads what the composer did with a submitted
  // command, that silent nothing is indistinguishable from success at every point this run
  // can observe. The hint is the only thing standing between the advisor and that.
  const withArg: CommandPolicy = {
    kind: 'declared',
    sourceVersion: 'test',
    commands: [
      { command: '/takes', disposition: 'allowed', description: 'takes one.', reason: 'allowed because the reviewer said so.', source: 'x', argumentHint: '[<condition>]' },
      { command: '/bare', disposition: 'allowed', description: 'takes none.', reason: 'allowed because the reviewer said so.', source: 'x' },
    ],
  }
  const text = instructionCapabilityBriefing(CAPABILITY_DESCRIPTORS, ALL_SUPPORTED, undefined, withArg)

  assert.ok(
    text.includes('  - /takes [<condition>] — takes one.'),
    'a command with a hint renders it between the verb and the reason',
  )
  // The absent case is the other half of the claim: an undefined hint must add no separator
  // and no empty brackets, or every command without one is briefed as though it were broken.
  assert.ok(
    text.includes('  - /bare — takes none.'),
    'a command with no hint renders exactly as it did before hints existed',
  )
})

test('a seat with commands and no declared capabilities gets the command half alone', () => {
  // The two fields were read off each CLI by different routes at different times, so a seat
  // with one and not the other is ordinary rather than a corner. What must not happen is a
  // capability heading over nothing -- a block announcing a list it has no rows for.
  const commandOnly = instructionCapabilityBriefing(CAPABILITY_DESCRIPTORS, undefined, undefined, POLICY)
  assert.doesNotMatch(
    commandOnly,
    /CAN BE INSTRUCTED TO DO THE FOLLOWING/,
    'no capability heading for a seat that declared no capabilities',
  )
})

test('the words come from the descriptors passed in, not from a table inside the renderer', () => {
  // The renderer must be a function OF the descriptors. If it reaches for the canonical table
  // instead, a future caller that wants a different framing -- for a seat rather than the
  // advisor, say -- silently gets the advisor's words back.
  const synthetic: CapabilityDescriptor[] = [
    { key: 'subagents', term: 'made up', instruction: 'do the SYNTHETIC thing this test invented' },
  ]
  const text = instructionCapabilityBriefing(synthetic, { subagents: claim() })
  assert.ok(text.includes('do the SYNTHETIC thing this test invented'), 'renders what it was given')
  const canonical = CAPABILITY_DESCRIPTORS.find((d) => d.key === 'subagents')
  assert.ok(canonical)
  assert.ok(!text.includes(canonical.instruction), 'and nothing it was not given')
  assert.ok(!text.includes(canonical.term), 'the canonical term is not reached for either')
})

test('an absent declaration and a declared false are both silent, exactly', () => {
  // Exactly `''`, not a heading over an empty list: the caller concatenates unconditionally, so
  // an empty block is a paragraph of briefing tokens charged to a run that claims nothing.
  // Absence and a declared false render the same on purpose -- neither is something the advisor
  // should be told the seat can do -- while staying different in the data.
  assert.equal(instructionCapabilityBriefing(CAPABILITY_DESCRIPTORS, undefined), '')
  assert.equal(instructionCapabilityBriefing(CAPABILITY_DESCRIPTORS, {}), '')
  assert.equal(
    instructionCapabilityBriefing(CAPABILITY_DESCRIPTORS, {
      subagents: claim({ supported: false }),
      autonomousLoop: claim({ supported: false }),
    }),
    '',
    'a declaration of nothing but false is as silent as no declaration',
  )
  const mixed = instructionCapabilityBriefing(CAPABILITY_DESCRIPTORS, {
    subagents: claim({ supported: false }),
    backgroundTasks: claim(),
  })
  const dropped = CAPABILITY_DESCRIPTORS.find((d) => d.key === 'subagents')
  assert.ok(dropped)
  assert.ok(!mixed.includes(dropped.instruction), 'the false one is dropped from a block that renders')
})

test('the renderer cannot tell one agent from another', () => {
  // Two halves, because there are two ways an id could get in. The first is a literal branch,
  // which the source scan catches. The second is subtler and is the one an edit would actually
  // reach for: the declaration itself carries `source` and `sourceVersion` strings that NAME the
  // CLI they were read from, so a renderer can identify an agent without ever seeing its id.
  const readFromOne = instructionCapabilityBriefing(CAPABILITY_DESCRIPTORS, {
    subagents: claim({ source: '`--agents` in one CLI’s help', sourceVersion: '2.1.252 (A Vendor)' }),
  })
  const readFromAnother = instructionCapabilityBriefing(CAPABILITY_DESCRIPTORS, {
    subagents: claim({ source: 'a description file in another CLI’s package', sourceVersion: 'v, version 9' }),
  })
  assert.equal(readFromOne, readFromAnother, 'provenance changes the claim, never the rendering')

  const source = readFileSync(join(import.meta.dirname, 'instructionBriefing.ts'), 'utf8')
  for (const id of ['claude', 'codex', 'opencode', 'kimi']) {
    assert.ok(
      !new RegExp(id, 'i').test(source),
      `the renderer must not name '${id}': an id check here is a second capability table in prose`,
    )
  }
})

test('the block says these are instructions, and keeps the three background senses apart', () => {
  // The prose requirement, pinned because it is the whole point of the block. An advisor that
  // reads this as a list of things the ORCHESTRATOR does, or that reads "background" as one
  // capability, has been misinformed by a briefing that looks fine.
  const text = instructionCapabilityBriefing(CAPABILITY_DESCRIPTORS, ALL_SUPPORTED)
  assert.match(text, /CAN BE INSTRUCTED TO/, 'framed as what the seat can be told to do')
  assert.match(text, /the seated agent can be TOLD to do/, 'and said again in plain words')
  assert.match(text, /not a record of what it has already done/, 'distinguished from a record of the past')

  const say = (key: CapabilityDescriptor['key']): string => {
    const d = CAPABILITY_DESCRIPTORS.find((c) => c.key === key)
    assert.ok(d, `${key} must have a descriptor`)
    return d.instruction
  }
  assert.match(say('backgroundTasks'), /says nothing whatsoever about when that task ends/i)
  assert.match(say('turnBoundedLifetime'), /by the time the turn ends/i)
  assert.match(say('sessionBackgrounding'), /not a way to run a task in the background/i)
})

test('the block states no evidence level and no freshness', () => {
  // `GradedClaim` admits every level `EVIDENCE_LEVELS` holds, `observed` included. A sentence
  // asserting that everything listed is an unwatched advertisement is therefore not a caution
  // but a FALSEHOOD waiting on the first fixture -- and false in the direction that understates
  // something already proven. Grades are per claim and readable there; this block must not
  // summarise them, because a generic renderer has no idea which grades it was handed.
  const text = instructionCapabilityBriefing(CAPABILITY_DESCRIPTORS, ALL_SUPPORTED)
  for (const level of EVIDENCE_LEVELS) {
    assert.ok(!text.includes(level), `the block must not name the grade '${level}'`)
  }
  assert.doesNotMatch(text, /advertis|watched|guarantee|fixture|stale/i, 'nor say it in words')
  // Nor promise BEHAVIOUR. A supported claim says the capability is advertised, so "what the
  // model at that seat will act on" -- which stood here -- asserted compliance the declaration
  // never carried. An advisor reading that would treat a failure to comply as a bug in the run
  // rather than as a claim that did not hold up.
  assert.doesNotMatch(text, /will act on|always|guaranteed|reliably/i, 'and promises no compliance')

  // The property behind the wording: the same capabilities at any grade read the same. A
  // renderer that summarised grades would have to differ across these, and one that asserts a
  // single grade unconditionally is caught by the scan above.
  const rendered = new Set(
    EVIDENCE_LEVELS.map((evidence) =>
      instructionCapabilityBriefing(CAPABILITY_DESCRIPTORS, { subagents: claim({ evidence }) }),
    ),
  )
  assert.equal(rendered.size, 1, 'the block is the same at every evidence level')
})

test('one seat renders the singular block, byte for byte', () => {
  // A run with one seat has nothing to disambiguate, so it must not pay for the distinction.
  // Byte equality with the singular renderer is the strong form of that: no preamble, no label,
  // nothing at all that a one-seat run did not have before seats were plural.
  const alone = instructionCapabilityBriefing(CAPABILITY_DESCRIPTORS, ALL_SUPPORTED)
  const composed = instructionBriefingForSeats(CAPABILITY_DESCRIPTORS, [
    { id: 'implementer', declared: ALL_SUPPORTED },
  ])
  assert.equal(composed, alone)
  assert.ok(!composed.includes('implementer'), 'a lone seat is not labelled with its own id')
})

test('more than one seat labels every block, even when only one of them declares', () => {
  // The gate is the SEAT COUNT, not how many blocks came back non-empty. Two seats where only
  // one declares is precisely the case an unlabelled block misleads: the advisor reads one list
  // and has no way to tell which of its two seats it describes.
  const one = instructionBriefingForSeats(CAPABILITY_DESCRIPTORS, [
    { id: 'implementer', declared: ALL_SUPPORTED },
    { id: 'implementer-2', declared: undefined },
  ])
  assert.match(one, /SEAT implementer CAN BE INSTRUCTED TO/, 'the declaring seat is named')
  assert.doesNotMatch(one, /SEAT implementer-2 CAN BE INSTRUCTED TO/, 'the silent seat gets no block')
  assert.match(one, /EACH BLOCK BELOW IS ATTRIBUTED TO ONE SEAT/, 'the lists are attributed, not merged')
  // And the preamble claims ONLY that. Saying the seats differ would be a claim about the run
  // that this function cannot make -- two seats on one agent take identical instructions.
  assert.doesNotMatch(
    one,
    /DO NOT ALL TAKE THE SAME|not interchangeable|seats? .{0,12}differ/i,
    'and claims no more',
  )

  // beta's claim has to be a SUPPORTED one. Given only a false claim, beta renders nothing,
  // `indexOf('SEAT beta')` is -1 and the slice below silently stops asserting anything.
  const both = instructionBriefingForSeats(CAPABILITY_DESCRIPTORS, [
    { id: 'alpha', declared: { subagents: claim() } },
    { id: 'beta', declared: { boundedIteration: claim() } },
  ])
  const say = (key: CapabilityDescriptor['key']): string => {
    const d = CAPABILITY_DESCRIPTORS.find((c) => c.key === key)
    assert.ok(d)
    return d.instruction
  }
  const betaAt = both.indexOf('SEAT beta')
  assert.notEqual(betaAt, -1, "beta's block exists to be told apart from alpha's")
  const alphaBlock = both.slice(both.indexOf('SEAT alpha'), betaAt)
  assert.ok(alphaBlock.includes(say('subagents')), "alpha's block holds alpha's claim")
  assert.ok(!alphaBlock.includes(say('boundedIteration')), "and not beta's")
})

test('seats that declare nothing supported compose to nothing at all', () => {
  const nothing = [
    [],
    [{ id: 'a', declared: undefined }],
    [{ id: 'a', declared: {} }, { id: 'b', declared: undefined }],
    [
      { id: 'a', declared: { subagents: claim({ supported: false }) } },
      { id: 'b', declared: { autonomousLoop: claim({ supported: false }) } },
    ],
  ] as const
  for (const seats of nothing) {
    assert.equal(instructionBriefingForSeats(CAPABILITY_DESCRIPTORS, seats), '', 'no preamble either')
  }
})

test('#619 the subagent line asks for the wait rather than promising it', () => {
  // It used to say subagents ARE "awaited and reconciled INSIDE one turn". Claude Code 2.1.358 in a
  // terminal starts them in the background and ends the turn; the answer arrives in a later turn,
  // whose report nobody collects. The seat does wait when told to, so the advisor must be told to ask.
  const text = instructionCapabilityBriefing(CAPABILITY_DESCRIPTORS, { subagents: claim() })
  assert.doesNotMatch(text, /which are spawned, awaited and reconciled/, 'no seat is promised to wait by itself')
  assert.match(text, /say in the instruction to wait for them/i)
  assert.match(text, /if it is not told to wait, its turn can end before they answer/, 'the consequence, stated')
  // The line is shared and the CLIs differ: OpenCode and Kimi wait unless asked not to. So it may
  // not say what seats in general do, only that it varies.
  assert.match(text, /Whether a seat waits without being told depends on its CLI/)
})

test('every bullet names the canonical term it is describing', () => {
  // `term` is the §4a vocabulary and was declared but never rendered, which made it decoration
  // -- a field nothing reads drifts from the thing it names and no test notices. It is the name
  // the matrix, the design and this repository all use for the capability, so an advisor that
  // has read either can line up what it is being told with what it has read.
  // Pinned as LITERALS. Asserting `text.includes(`${d.term} — ...`)` alone reads the term off
  // the descriptor on both sides of the comparison, so it holds however the term is spelled --
  // a test that cannot fail, which a mutation of 'bounded subagent delegation' proved by
  // killing nothing. The vocabulary is the point, so the vocabulary is what is written down.
  assert.deepEqual(
    CAPABILITY_DESCRIPTORS.map((d) => d.term),
    [
      'bounded subagent delegation',
      'background task execution',
      'turn-bounded lifetime',
      'whole-session backgrounding',
      'async prompt submission',
      'bounded agentic iteration',
      'autonomous cross-turn continuation',
    ],
    'the §4a vocabulary, verbatim',
  )
  const text = instructionCapabilityBriefing(CAPABILITY_DESCRIPTORS, ALL_SUPPORTED)
  for (const d of CAPABILITY_DESCRIPTORS) {
    if ('notInstructable' in d) continue
    assert.ok(
      text.includes(`${d.term} — ${d.instruction}.`),
      `${d.key} must be rendered as its term followed by its instruction`,
    )
  }
})
