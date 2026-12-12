/**
 * Which slash commands the advisor may ask a seat to run, per adapter (#200).
 *
 * The rule these policies apply is stated on `CommandPolicy` in `./types.ts` and is not
 * restated here, because a rule written twice is a rule that will be two rules. What is here
 * is the application of it to four CLIs, and the evidence for each line.
 *
 * ALL FOUR BUILT-INS ARE COVERED, in two different ways, and the difference is not filing.
 * Claude and Codex hold a pty with a composer, so a command is a thing that could be typed
 * and the question is whether it may be -- they get `declared` lists, read out of their
 * installed bundles. OpenCode and Kimi run one process per turn with the prompt in argv and
 * no interactive session between turns, so there is nowhere to type a command at all -- they
 * get `unsupported`, which is a statement about the transport rather than about any verb.
 *
 * HOW THE LITERALS WERE DERIVED, and why they look nothing alike across the two:
 *
 *   Claude Code is a bundled JavaScript program, and through 2.1.337 it declared each command
 *   as an object literal -- `name:"compact"`, its aliases and its description all searchable
 *   together. From 2.1.340 the bundle is compiled and its strings pooled: names, aliases and
 *   property keys sit in runs of unrelated identifiers with nothing to say what belongs to
 *   what (`...reserved-namecommands_DEPRECATEDuserElsewhereinkpost-textsupportsNonInteractive
 *   disableNonInteractive...`), so neither `name:"rewind"` nor a bare `rewind` (182 hits) is
 *   evidence of anything (#419).
 *
 *   So a Claude `source` is THE DESCRIPTION THE COMPOSER SHOWS BESIDE THE COMMAND when its
 *   name is typed -- read off the live composer, then found in the bundle. Argued rather than
 *   assumed, because #419's caution stands: a description is prose, and prose gets reworded
 *   (`/clear`'s was, between 2.1.260 and 2.1.336). What it has over every alternative:
 *
 *     - It is the one part of a declaration that survived the change of bundle form: present
 *       once, as plain text, in 2.1.340 and 2.1.341, as it was inside the object literal
 *       before. Names and aliases did not survive it as declarations. A few aliases survive in
 *     PROSE instead, and those are pinned: see `CommandAlias.source` and the entries for
 *     `/loop` and `/clear` (#424).
 *     - It is the COMPOSER's text, and the composer is the only way conclave delivers a
 *       command. Several commands ship a second, `claude -p` declaration with its own
 *       description (`/goal`, `/model`, `/config`); quoting that one checks a code path no
 *       seat of ours uses.
 *     - A reader can check it by eye: type the name, read the line.
 *     - A rewording fails loudly, in the safe direction. It cannot pass silently over a
 *       removed command, which is the failure this guard exists for.
 *
 *   ENCODING. The bundle stores a string that contains any non-ASCII character as UTF-16LE,
 *   and the test searches the UTF-8 encoding of `source`. Every source below is ASCII, and
 *   each composer description is too. A future source with an em-dash or a curly quote would
 *   be reported missing while present, so look for it in UTF-16LE before believing it gone.
 *   `/goal`'s `claude -p` description is exactly such a string.
 *
 *   Codex is a Rust binary. Its command NAMES are interned into a packed string table with no
 *   separators -- `...logoutquitexitrolloutps...` -- and every short name in it also occurs
 *   somewhere else in a 220MB binary, so searching for `compact` proves precisely nothing.
 *   What is specific is each command's DESCRIPTION, which is long, unique, and unambiguously
 *   the slash-command help text. Those are what the Codex entries pin, and the two entries
 *   whose evidence is only the name table say so and quote the interned run.
 *
 * WHAT THIS FILE DOES NOT DO. It grants no command. Nothing submits anything to a seat on the
 * strength of an entry here: `ruleOnCommand` answers a question and the wiring that would act
 * on the answer -- the wait for the turn boundary, the unenveloped submit, the routing-log
 * record -- is not written. Declared first and separately on purpose, so the policy and its
 * evidence land in one reviewable step rather than as a footnote to the change that first
 * needs them.
 */

import type { CommandDeclaration, CommandPolicy } from './types.ts'

/** Verbatim `claude --version` on the machine every Claude literal below was read from. */
const CLAUDE_VERSION = '2.1.346 (Claude Code)'
/** Verbatim `codex --version` on the machine every Codex literal below was read from. */
const CODEX_VERSION = 'codex-cli 0.147.0'

export const CLAUDE_COMMAND_POLICY: CommandPolicy = {
  kind: 'declared',
  sourceVersion: CLAUDE_VERSION,
  commands: [
    {
      command: '/compact',
      description:
        'Summarises the conversation so far and frees the context it was using. Reach for it when a seat has been running long and its context is filling.',
      disposition: 'allowed',
      reason:
        'Housekeeping, and continuity-preserving by its own description: it summarises the conversation rather than dropping it, so nothing the relay believes about this seat stops being true.',
      // Gated on the `DISABLE_COMPACT` environment variable, which the operator may have set.
      // The 2.1.337 declaration made its `isEnabled` depend on it. 2.1.341 no longer shows
      // which object reads it, but it still names it in its own refusal: "compaction is
      // switched off in this session (DISABLE_COMPACT), for /compact and plugins alike". So the
      // command can be present and still refuse to run. That is one of the two ways an allowed
      // command can fail where no adapter observes it.
      source: 'Free up context by summarizing the conversation so far',
    },
    {
      command: '/goal',
      description:
        'Sets a condition the seat checks before it stops. The seat starts a turn of its own on the condition the moment it is typed, and anything else in the same reply is delivered only after that turn ends -- so state the work in the condition, not beside it. That turn is not charged to `--max-turns`. If the condition is still unmet when it ends, the goal ordinarily pauses and the seat does not continue on its own: the next instruction you send opens an ordinary turn, charged to `--max-turns` like any other. Reach for it when the work has a finish line the seat might stop short of.',
      disposition: 'allowed',
      // Verbatim `argumentHint` from the composer's declaration (2.1.337, the last bundle
      // whose declarations are readable). Present once in 2.1.341, beside the composer
      // description below. The briefing renders it.
      argumentHint: '[<condition> | clear]',
      // ALLOWED, AS `/loop` IS, and the two cost different things. `/loop` has the seat
      // dispatch its own SUBSEQUENT turns, indefinitely. A goal
      // opens ONE turn, and the relay knows which: it is typed at a boundary, the seat opens a
      // turn for it, and the relay tracks that turn and waits for it to end before its next
      // send (#300).
      //
      // This used to say a goal "extends the turn already running", and both #300 runs are
      // what that cost. It cannot: commands are typed between turns, so there is no turn
      // running to extend. Measured on 2.1.270 -- `/goal <condition>` dispatches
      // `UserPromptSubmit` with its own `prompt_id`. The CLI tells the model to "immediately
      // start (or continue) working toward it — treat the condition itself as your directive
      // and do not pause to ask the user what to do" -- verbatim, once, in 2.1.341 and 2.1.346,
      // stored as UTF-16LE. So the command's turn is a WORKING turn the relay did not dispatch:
      // it is the raw echo of our own `submitRaw`, never marked `unsolicited`
      // (`hookRedelivery.test.ts`, #434), so it is not charged to `--max-turns`, and nothing
      // collects its report -- the `/loop` caveat, for one turn.
      //
      // ORDINARILY ONE TURN (#434). This used to say the seat "keeps working toward" the
      // condition and that a goal's remaining cost was duration. Neither holds in general. A goal
      // still unmet when its turn ends is ordinarily PAUSED, not continued: 2.1.346 says "Send a
      // message to continue, or run /goal clear" beside "Goal paused", and its pause reasons
      // include "goal checks kept finding it unmet this turn" -- the goal is re-checked WITHIN
      // the turn, then the turn ends. The seat then waits, and the next turn is the relay's
      // following send: an ordinary exchange, charged to `--max-turns` at `#exchangeTurn` like
      // any other.
      //
      // THE EXCEPTION, UNMEASURED. One pause reason says it resumes by itself, after "usage limit
      // reached": "continues automatically when it resets" (its separators are a one-byte
      // Latin-1 middle dot, so a UTF-8 search for the whole line finds nothing). The bundle does
      // not say what that resumption looks like from outside, and the accounting turns on it:
      // if it keeps the goal's turn open, nothing new is charged; if it dispatches a new
      // `UserPromptSubmit`, the charge depends on how the adapter classifies that prompt, which
      // has not been observed. What settles it: hook-log a `/goal` turn through a usage-limit
      // reset and read what the CLI posts.
      reason:
        'Sets a condition the seat checks before it stops. Typed at a turn boundary, it opens a working turn of its own, which the relay tracks and waits out before its next send (#300); that command turn is not charged to `--max-turns` and its report is not collected. An unmet goal ordinarily does not keep the seat working: Claude Code pauses it ("Goal paused", "Send a message to continue"), so the next instruction the relay sends opens an ordinary turn, charged to `--max-turns` like any other (#434). A usage-limit pause is the exception, which Claude Code says resumes automatically when the limit resets; whether that resumption is charged is unmeasured until a `/goal` turn is hook-logged through a reset.',
      // TWO DECLARATIONS, and this used to quote the wrong one. 2.1.337 declares `/goal` twice
      // in one module. The composer's (`export default`, `local-jsx`) is "Set a goal Claude
      // checks before stopping", with the argument hint. A separate `goalNonInteractive`
      // carries `supportsNonInteractive:!0`, `thinClientDispatch:"post-text"` and "Set a goal
      // — keep working until the condition is met". That second one is the `claude -p` path.
      // Conclave types into the composer, so the first is the command a seat runs. This entry
      // cited the second's `supportsNonInteractive` as evidence about the first.
      //
      // From 2.1.340 the two attributes are pooled identifiers, once each, attached to
      // nothing a byte search can see. That does not matter here: neither is a claim about the
      // command we type. The `-p` variant does still work: `claude -p "/goal clear"` on 2.1.341
      // answers "No goal set" with zero model turns.
      //
      // `SLASH_TOKEN` rules on every slash-token in the line, so a condition carrying a
      // space-preceded slash earns a refusal naming that token -- the documented over-match,
      // and a safe outcome with a poor message.
      source: 'Set a goal Claude checks before stopping',
    },
    {
      command: '/loop',
      description:
        'Repeats a prompt or command on an interval -- `/loop 5m /foo` -- so the seat drives its own subsequent turns rather than waiting to be asked again. Those turns count against `--max-turns` like any other, but nothing collects their reports, so the run cannot say what those turns did.',
      disposition: 'allowed',
      // DELEGATION, not a loss of control, and the distinction is who chose it: a run reaches
      // this only when the operator permitted the command and the advisor then decided to hand
      // the loop to its seat -- sanctioned twice.
      //
      // The accounting argument this was allowed OVER has since been answered rather than
      // merely accepted. A looped turn used to land after `#exchangeTurn` returned and be
      // charged to nothing; #208 charges it, so the turn ceiling is true again. What remains
      // uncollected is the REPORT of such a turn, which is why the description says so.
      //
      // It was refused here first, on the accounting alone. That made conclave's own missing
      // feature read as a fact about the command, and withheld it from the briefing so the
      // advisor could not weigh the trade for itself. #208 is the feature; it is worth having
      // and it is not a precondition for this.
      reason:
        'Hands the seat a prompt to repeat on an interval, so it drives its own subsequent turns. Those turns are now charged like any other (#208), so the turn ceiling stays true; what is still lost is their reports, which nothing collects.',
      // As the composer renders it: typing `/loop` shows `[interval] [prompt]` beside it.
      argumentHint: '[interval] [prompt]',
      // REFUSED FIRST, and on accounting alone. #200 read it as a work-mode change and it is
      // one, but a turn the seat gave itself then landed after `Relay#exchangeTurn` returned and
      // was charged to `#turnsTaken` nowhere. #208 charges it; the refusal went with the gap.
      //
      // A SKILL rather than a built-in command, which matters twice. It is shipped in the
      // bundle, so it is not an operator install -- but skill availability is per session and
      // nothing here observes it, so "the bundle ships it" is weaker than "this seat has it".
      //
      // The source is the skill's `menuDescription` through 2.1.337. The composer shows it,
      // and the skill's longer `description` ("Run a prompt or slash command on a recurring
      // interval...") does not appear there.
      source: 'Repeat a prompt or command on an interval (e.g. /loop 5m /foo)',
      // `/proactive` IS `/loop`. On 2.1.345, typing `/proactive` offers
      // `/loop (proactive)   Repeat a prompt or command on an interval (e.g. /loop 5m /foo)`.
      // Declared so that it is ruled as `/loop` is. Undeclared, it was refused as unknown while
      // `/loop` was allowed, so one command got two contradictory rulings (#424).
      //
      // The literal pairs the two slash forms, once each in 2.1.340, 2.1.341 and 2.1.345, in
      // the notice about a project file being left out: "a project file named /loop or
      // /proactive". It names them as the two names a project file may not take; it does not
      // say "alias". That is weaker than `/clear`'s literal, but it is a check that can FAIL for
      // the alias, which #427 said no alias had after 2.1.340. The bare word `proactive` is
      // common in the bundle and proves nothing.
      aliases: [{ command: '/proactive', source: 'a project file named /loop or /proactive' }],
    },
    {
      command: '/clear',
      description:
        'Starts a new session with empty context. Loops carry over, and the previous session stays resumable in /resume.',
      disposition: 'refused',
      reason:
        'Discards continuity. Its own description says the session is replaced by an empty one; the relay would go on addressing a seat it believes has the run behind it.',
      // The Claude adapter would FOLLOW this one: it reassigns `#transcriptPath` on every
      // `SessionStart`, and Claude Code dispatches one on a clear. So the parser survives and
      // the RELAY's belief does not, which is the more dangerous half -- an adapter reporting
      // healthy turns against a context that no longer contains the work being discussed.
      //
      // "LOOPS CARRY OVER" is new since this was first read. It leaves the refusal as it was
      // and adds a hazard to it: a `/loop` the seat was running would go on firing into the
      // emptied context, and every turn it starts is charged to the run (#208) as work the
      // relay believes continues the conversation it was having. READ FROM THE DESCRIPTION,
      // not observed -- the clause is 2.1.341's own wording and the consequence is inferred
      // from it. Nobody has run a `/loop` across a `/clear` to watch what happens.
      //
      // ALIASES, refused with this reason (#424). Until then they were undeclared, so they
      // were refused under the "nobody looked" reason rather than this one. On 2.1.345, typing
      // `/reset` offers `/clear (reset)` and typing `/new` offers `/clear (new)`, both with the
      // description above. The literal states the relationship outright, once each in 2.1.340,
      // 2.1.341 and 2.1.345: "'clear' is the /clear command (or its /reset and /new aliases)".
      source: 'Start a new session with empty context; loops carry over, and the old one stays in /resume',
      aliases: [
        { command: '/reset', source: 'the /clear command (or its /reset and /new aliases)' },
        { command: '/new', source: 'the /clear command (or its /reset and /new aliases)' },
      ],
    },
    {
      command: '/rewind',
      description:
        'Restores an earlier checkpoint of the conversation and the files it changed.',
      disposition: 'refused',
      reason:
        'Discards continuity backwards. It restores the conversation to an earlier point, so turns the relay has already recorded, attributed and reported stop having happened -- the run report would describe a history the seat no longer has.',
      // Its aliases are the tell: `checkpoint` and `undo`. Worse than `/clear` for
      // attribution rather than better, because the seat afterwards looks continuous and is
      // not, so nothing about it reads as an event worth investigating.
      //
      // The aliases have NO BYTE EVIDENCE from 2.1.340 on, so their sources are `null` and the
      // test checks only that they are listed as unsourced. 2.1.337 declares
      // `aliases:["checkpoint","undo"]`. In 2.1.340 and 2.1.341 no form of either sits near
      // `rewind` or near each other. What establishes them is the live composer: on 2.1.345,
      // typing `/checkpoint` offers `/rewind (checkpoint)` and typing `/undo` offers
      // `/rewind (undo)`, with this description. Re-check it by hand when this moves.
      source: 'Restore earlier code, conversation, or both',
      aliases: [
        { command: '/checkpoint', source: null },
        { command: '/undo', source: null },
      ],
    },
    {
      command: '/exit',
      description:
        'Ends the CLI session.',
      disposition: 'refused',
      reason:
        'Ends the seat. Every later instruction the relay routes to it is routed to a process that is gone, and the run finds out through a deadline rather than through the command.',
      // The description is a getter in 2.1.337: "Exit the CLI", or "Detach from this
      // background session (it keeps running)" when the session is a background one. Both are
      // present once in 2.1.341. The first is what a seat's composer shows.
      source: 'Exit the CLI',
      // `/quit` used to be an entry of its own, carrying `/exit`'s `source`, so its bundle check
      // passed whenever `/exit` existed and could not fail for the alias (#427). It is an alias
      // here with a `null` source. 2.1.337 declares `aliases:["quit"]` on `/exit`. From 2.1.340
      // the alias is a bare pooled word with nothing tying it to `/exit`: `exitquit`,
      // `quitexit` and every quoted form are absent, and `quit` alone is too common to mean
      // anything. It is established by the live composer only: on 2.1.345, typing `/quit`
      // offers `/exit (quit)   Exit the CLI`.
      aliases: [{ command: '/quit', source: null }],
    },
    {
      command: '/model',
      description:
        'Changes which model the seat runs on.',
      disposition: 'refused',
      reason:
        'Alters operator configuration, and uniquely among these it makes an existing report FALSE rather than merely stale: the launch model is recorded once and never revised, so a mid-run switch leaves the report naming a model that is no longer the one answering.',
      // The CLI would tell us. 2.1.258 dispatches `PreModelSwitch` and `PostModelSwitch`, and
      // `HOOK_EVENTS` in `src/adapters/claude.ts` registers neither, so today a switch is
      // unobserved as well as unrecorded. Registering them would make the switch VISIBLE; it
      // would not make the launch-model report true, because that report is about launch.
      //
      // TWO DECLARATIONS, as with `/goal`, and this used to quote the `claude -p` one: "Set
      // the AI model for Claude Code", `supportsNonInteractive:!0`. The composer's is a getter,
      // `Switch model (currently <model>)`. The source is its fixed prefix, because the rest
      // is whatever model the seat is on.
      source: 'Switch model (currently ',
    },
    {
      command: '/config',
      description:
        'Opens the settings interface.',
      disposition: 'refused',
      reason:
        'Alters operator configuration. The settings a seat launched under are the operator’s choices, and an advisor that can rewrite them is deciding how the run is set up rather than how the work is done.',
      // `ConfigChange` is dispatched by 2.1.258 and registered by nothing here either.
      //
      // The composer's declaration. 2.1.337 also declares a `claude -p` `/config` ("Set a
      // setting by key"), and both carry `aliases:["settings"]`. From 2.1.340 there is no
      // literal tying `settings` to `/config`, so the alias's source is `null`. It is
      // established by the live composer only: on 2.1.345, typing `/settings` offers
      // `/config (settings)   Open settings`.
      source: 'Open settings',
      aliases: [{ command: '/settings', source: null }],
    },
    {
      command: '/permissions',
      description:
        'Manages the allow and deny rules governing what the seat may run.',
      disposition: 'refused',
      reason:
        'Alters operator configuration, and the part of it the operator is most entitled to hold: which tools the seat may use. An advisor that can widen the allow rules can grant itself, through the seat, capabilities the human declined to grant.',
      // `aliases:["allowed-tools"]` in 2.1.337. From 2.1.340 there is no byte form tying it to
      // `/permissions`: every `allowed-tools` in the bundle is skill frontmatter, so its source
      // is `null`. It is established by the live composer only: on 2.1.345, typing
      // `/allowed-tools` offers `/permissions (allowed-tools)` with this description.
      source: 'Manage allow and deny tool permission rules',
      aliases: [{ command: '/allowed-tools', source: null }],
    },
    {
      command: '/hooks',
      description:
        'Shows the hook configuration for tool events.',
      disposition: 'refused',
      reason:
        'Alters operator configuration, and specifically the configuration conclave’s own evidence rests on: the adapter generates a hook registration and learns that a turn ended because `Stop` fires. A seat able to edit its hooks is a seat able to remove the thing that reports it finishing.',
      // The sharpest of the configuration refusals, and the only one that would break the
      // orchestrator rather than merely misdescribe it: with `Stop` unregistered there is no
      // turn-completion signal at all, and #36's symptom is a seat that runs a turn and never
      // reports finishing it until the watchdog says so.
      source: 'View hook configurations for tool events',
    },
  ],
}

export const CODEX_COMMAND_POLICY: CommandPolicy = {
  kind: 'declared',
  sourceVersion: CODEX_VERSION,
  commands: [
    {
      command: '/compact',
      description:
        'Summarises the conversation to stay under the context limit.',
      disposition: 'allowed',
      reason:
        'The same housekeeping allowance as on Claude, and on the same ground: it summarises the conversation to stay under the context limit rather than discarding it.',
      // This one needed settling rather than assuming, because Codex's `/new` is refused below
      // for starting a fresh rollout that the adapter's latched transcript path cannot follow,
      // and a `/compact` that did the same would have to be refused for the same reason.
      //
      // It does not. `compacted` is a RECORD TYPE within the rollout -- it sits in the
      // installed binary's record enum beside `session_meta`, `response_item`, `turn_context`
      // and `event_msg`, and conclave's own Codex parser already counts it by reading
      // `d.type === 'compacted'` out of the transcript it is tailing (`parseCodex` in
      // `src/transcript/parse.ts`). A compaction that began a new rollout could not be counted
      // from the old one, so the file the adapter holds open survives the command.
      source: 'summarize conversation to prevent hitting the context limit',
    },
    {
      command: '/review',
      description:
        'Reviews the changes currently in the tree and reports what it finds. Reach for it when work is finished and wants checking before it is handed on.',
      disposition: 'allowed',
      reason:
        'A work-mode change: it puts the seat into reviewing its own changes. Nothing about the thread, its rollout or its history is replaced, so the relay’s belief about the seat survives it.',
      source: 'review my current changes and find issues',
    },
    {
      command: '/new',
      description:
        'Starts a new chat, ending the current conversation.',
      disposition: 'refused',
      reason:
        'Discards continuity, and on Codex it also breaks the PARSER, which is why this refusal is stronger than its Claude counterpart rather than merely parallel to it. `CodexPtyHookAdapter.#onHook` latches the transcript path the first time a hook carries one and never revises it, so a new chat leaves the adapter tailing a rollout the session has stopped writing to: no `task_complete` ever appears again and every later turn resolves by deadline.',
      source: 'start a new chat during a conversation',
    },
    {
      command: '/fork',
      description:
        'Forks the current chat into a second one.',
      disposition: 'refused',
      reason:
        'Discards continuity by the same route as `/new`: the fork is a different thread with a different rollout, and the latched transcript path still points at the one that was left behind.',
      source: 'fork the current chat',
    },
    {
      command: '/archive',
      description:
        'Archives this session and exits.',
      disposition: 'refused',
      reason:
        'Ends the seat. Its own description says the session is archived AND exited, so it is `/exit` with a filing step attached.',
      source: 'archive this session and exit',
    },
    {
      command: '/quit',
      description:
        'Ends the CLI session.',
      disposition: 'refused',
      reason: 'Ends the seat.',
      // Evidence of a different KIND from the entries above, and weaker, so it is spelled out
      // rather than dressed up: Codex interns its command names into a packed table, and this
      // is the run of that table containing `quit` and `exit` adjacently. It pins that the two
      // names are still in the command table; it does not pin what either one does.
      source: 'logoutquitexitrollout',
    },
    {
      command: '/exit',
      description:
        'Ends the CLI session.',
      disposition: 'refused',
      reason: 'Ends the seat.',
      source: 'logoutquitexitrollout',
    },
    {
      command: '/model',
      description:
        'Chooses the model and the reasoning effort it runs at.',
      disposition: 'refused',
      reason:
        'Alters operator configuration, and falsifies the immutable launch-model report exactly as it does on Claude. On Codex it moves the reasoning effort with the model, so one command changes two things the run report states as launch facts.',
      source: 'choose what model and reasoning effort to use',
    },
    {
      command: '/permissions',
      description:
        'Chooses what the seat is allowed to do.',
      disposition: 'refused',
      reason:
        'Alters operator configuration, and on Codex it changes what the ADAPTER is asked to decide: this seat mediates approvals through `decidePermission`, so rewriting the approval policy rewrites the questions conclave answers on the operator’s behalf.',
      source: '/permissions - choose what Codex is allowed to do',
    },
  ],
}

/**
 * OpenCode and Kimi, which have no composer to type a command into.
 *
 * One shared constant because the reason is identical and STRUCTURAL rather than a coincidence
 * of two lists agreeing. Both adapters run one process per turn -- `opencode run --format json`
 * with the prompt after `--`, `kimi --print` with `stdio: ['ignore', ...]` so stdin is not even
 * connected -- and between turns there is no child at all. `InputQueue`, the thing that types
 * into a composer, is imported by `src/adapters/claude.ts` and `src/adapters/codex.ts` and by
 * no other adapter; `commandPolicy.test.ts` pins that, so this reason cannot quietly stop being
 * true while the sentence goes on being here.
 *
 * This is NOT the same answer as declaring every command refused. A refusal says the verb was
 * considered and rejected; this says the question does not arise, and the repair is a different
 * adapter rather than a different list.
 */
/** Verbatim `opencode --version` on the machine these were read from. */
const OPENCODE_VERSION = '1.18.27'

/**
 * What an OpenCode seat driven through its API may be asked to run (#217).
 *
 * READ OFF THE SERVER, not grepped out of a binary. `GET /command` returns this registry with a
 * name, a source and a description for each entry, so this is the one agent whose command list
 * can be ASKED FOR at runtime rather than pinned to a version and left to go stale -- the failure
 * that produced #196, #201, #202 and #205. What is declared here is the stock set; a project may
 * define more, and `OpenCodeClient.commands()` is how a run would find them.
 *
 * NOT THE TUI'S SLASH COMMANDS. `/compact`, `/clear` and `/model` are not in this registry and
 * are not reachable this way; compaction is `/session/{id}/summarize`, whose payload is
 * unestablished. Anyone extending this list should ask the server rather than assume a `/name`
 * works because the TUI accepts it.
 *
 * SYNCHRONOUS, unlike a prompt: a valid name holds the connection until the command has run.
 */
export const OPENCODE_COMMAND_POLICY: CommandPolicy = {
  kind: 'declared',
  sourceVersion: OPENCODE_VERSION,
  commands: [
    {
      command: 'review',
      disposition: 'allowed',
      description:
        'Reviews the changes in the tree and reports what it finds. Reach for it when work is finished and wants checking before it is handed on.',
      reason:
        'Reads the tree and reports. It starts no session, discards no context and changes no operator configuration, so nothing the relay believes about this seat stops being true.',
      argumentHint: '[commit|branch|pr]',
      source: 'GET /command: name "review", description "review changes [commit|branch|pr], defaults to uncommitted"',
    },
    {
      command: 'init',
      disposition: 'refused',
      description: 'Creates or updates AGENTS.md for the repository, a guided setup of the instructions future sessions read.',
      reason:
        'Writes an instruction file that every later session in this repository reads. That is a change to the operator’s configuration made by a seat mid-run, and the run report states the operator’s setup as fact.',
      source: 'GET /command: name "init", description "guided AGENTS.md setup"',
    },
  ],
}

export const NO_COMPOSER_COMMAND_POLICY: CommandPolicy = {
  kind: 'unsupported',
  reason:
    'run-per-turn, no composer: one process per turn with the prompt in argv, no pty and no interactive session between turns, so there is nowhere to deliver a slash command',
}

/**
 * A slash-token: a `/word` at the start of the line or after whitespace.
 *
 * Every one of them in a command line is ruled on, not just the first, because the first is
 * not the only one that runs. `/loop 5m /clear` is a `/loop` request by its leading token and
 * a repeating `/clear` by its effect, and a check that read only the head would let the rule's
 * plainest refusal through the middle of its plainest allowance.
 *
 * It over-matches a path -- `/usr/bin/x` reads as a `/usr` token -- and that is left alone.
 * The consequence is a refusal with a reason naming `/usr`, which is a bad message about a
 * safe outcome; the alternative is a matcher clever enough to be wrong in the other direction.
 */
const SLASH_TOKEN = /(?:^|\s)(\/[A-Za-z][\w:-]*)/g

/**
 * Every name an entry answers to: its own, then its aliases'. One definition, because the
 * ruling, the operator's denials and the config validator must agree on what counts as this
 * command, and three copies of the rule would not stay one rule (#424).
 */
export function commandNames(entry: CommandDeclaration): readonly string[] {
  return [entry.command, ...(entry.aliases ?? []).map((a) => a.command)]
}

/** What the policy says about a line the advisor asked for. */
export type CommandRuling =
  | { verdict: 'allowed'; command: string; line: string; reason: string }
  | { verdict: 'refused'; command: string | undefined; line: string; reason: string }

/**
 * Rule on one `COMMAND:` line against an agent's policy.
 *
 * Fails closed in all five ways it can fail -- no policy at all, a transport with no composer,
 * no slash command in the line, no entry for the command, or an entry that refuses -- and says
 * which. "Nobody read this CLI", "this seat has nowhere to type it" and "this verb is
 * forbidden" are the same OUTCOME and three different problems, and a caller that reported
 * them identically would make two of them permanently invisible.
 */
export function ruleOnCommand(policy: CommandPolicy | undefined, line: string): CommandRuling {
  const text = line.trim()
  if (!policy) {
    return {
      verdict: 'refused',
      command: undefined,
      line: text,
      reason: 'no command policy has been declared for this agent, so no command is permitted to it',
    }
  }
  if (policy.kind === 'unsupported') {
    return { verdict: 'refused', command: undefined, line: text, reason: policy.reason }
  }

  const tokens = [...text.matchAll(SLASH_TOKEN)].map((m) => m[1] as string)
  if (tokens.length === 0) {
    return {
      verdict: 'refused',
      command: undefined,
      line: text,
      reason: 'not a slash command: nothing in the line is a command this could be a request for',
    }
  }

  // Keyed by every name, so an alias reaches its primary's entry and is ruled by it: its
  // disposition and its reason. A refusal still names the token the advisor TYPED, as every
  // refusal below does, because that is the word the advisor will recognise in the message.
  const declared = new Map(
    policy.commands.flatMap((c) => commandNames(c).map((n) => [n.toLowerCase(), c] as const)),
  )
  const head = tokens[0] as string
  for (const token of tokens) {
    const entry: CommandDeclaration | undefined = declared.get(token.toLowerCase())
    if (!entry) {
      return {
        verdict: 'refused',
        command: token,
        line: text,
        reason: `${token} is not declared in this agent’s command policy, and an undeclared command is refused`,
      }
    }
    if (entry.disposition === 'refused') {
      return { verdict: 'refused', command: token, line: text, reason: entry.reason }
    }
  }

  // An allowance names the ENTRY that allowed it, as it always has: the declared spelling of
  // the primary, so `/PROACTIVE 5m x` is reported as a `/loop`. What is submitted is `line`,
  // unchanged, and the CLI resolves the alias itself.
  const headEntry = declared.get(head.toLowerCase()) as CommandDeclaration
  return { verdict: 'allowed', command: headEntry.command, line: text, reason: headEntry.reason }
}
