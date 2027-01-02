/**
 * What each built-in agent can be INSTRUCTED to do, and what that claim was read from.
 *
 * Separate from `src/conformance/capabilities.ts` on purpose, and the separation is not
 * filing. That file holds `AdapterCapabilities`, which `checkAdapter` grades against captured
 * recordings; these claims have no recording and cannot get one by that route, so keeping them
 * out of the graded structure is what stops them looking checked by association. See
 * `InstructionCapabilities` in `./types.ts` for the argument in full.
 *
 * HOW THESE WERE DERIVED. Each claim was read off the copy of the CLI installed on the machine
 * these adapters were measured against, by one of five routes: the CLI's own `--help`, a string
 * in its shipped bundle or binary, `codex features list`, `opencode agent list`, or the Python
 * package `kimi-cli` installs. Every `source` below quotes closely enough to be searched for
 * again, and every one was re-run against the installed binary rather than transcribed.
 *
 * WHY EVERY GRADE IS `inferred_from_documented_event`. That level is "Derived from an event the
 * vendor documents or the binary declares, not yet seen". No claim here has been produced in a
 * run with a fixture captured, so NONE of them is `observed`, and none may be promoted to it by
 * anything short of a recording. An advertisement is not a behaviour.
 *
 * WHY THE ABSENCES ARE ABSENCES. A capability with no entry is UNRESOLVED, not refuted: it was
 * not advertised in any source searched, which proves nothing about whether the CLI can do it.
 * `undefined` is the honest spelling of that, and it is why no field here carries
 * `supported: false` -- a declared `false` would assert a gap nobody established. Notably
 * `turnBoundedLifetime` is absent for all four: every one of them advertises starting background
 * work and not one of them advertises when it ends.
 *
 * WHEN THIS GOES STALE. Each `sourceVersion` is the version literal that CLI prints for itself,
 * verbatim, so a freshness check is a string comparison against `--version` and needs no parser.
 * When the installed version moves, these claims are STALE and their `evidence` is unchanged --
 * see `GradedClaim`. Re-derive by re-running the routes named above; nothing watches these four
 * CLIs on our behalf, and `SubagentStart` arriving between Claude Code 2.1.224 and 2.1.251 is
 * what that drift looks like when it happens.
 */

import type { InstructionCapabilities } from './types.ts'

/**
 * Verbatim `claude --version`. Moved from 2.1.340 on 2027-01-01 (#619), after all four Claude claims
 * below -- `subagents`, `backgroundTasks`, `sessionBackgrounding` and `autonomousLoop` -- were
 * checked against 2.1.358.
 */
const CLAUDE_VERSION = '2.1.358 (Claude Code)'
/**
 * Verbatim `codex --version`. Moved from 0.153.4 on 2027-01-01 (#594), after all three Codex claims
 * below -- `subagents`, `backgroundTasks` and `autonomousLoop` -- were checked against 0.180.0.
 */
const CODEX_VERSION = 'codex-cli 0.180.0'
/** Verbatim `opencode --version`. */
const OPENCODE_VERSION = '1.18.27'
/** Verbatim `kimi --version`. */
const KIMI_VERSION = 'kimi, version 1.49.0'

// Each Claude claim was run once against 2.1.358 (#619), on Sonnet 5.6 with user settings left out:
// the three in-session ones through `ClaudePtyHookAdapter`, as a seat is, and `--bg` from a shell.
// No fixture is committed, so the grades stay.
export const CLAUDE_INSTRUCTION_CAPABILITIES: InstructionCapabilities = {
  subagents: {
    supported: true,
    evidence: 'inferred_from_documented_event',
    // The tool is `Agent`, renamed from `Task` in 2.1.63; the docs say `Task(...)` still works as an
    // alias in settings and agent definitions.
    //
    // NOT AWAITED BY DEFAULT. Subagents run in the background by default from 2.1.198, and fork mode,
    // on in a terminal from 2.1.232, removes Claude's option to wait for one (`web-fetch` excepted).
    // `CLAUDE_CODE_FORK_SUBAGENT=0` gives it back. Observed: asked to delegate and report, the seat
    // ended its turn with "I'll tell you its reply when it finishes" and the reply came in a second
    // turn, opened by a `<task-notification>`. Told not to end the turn without the reply, it polled
    // the subagent's output file and reported in the same turn. One run of each; the second shows
    // that it can be done, not that it always will be.
    source: '`claude --help`: `--agents <json-or-file>  JSON object defining custom agents, or with --print the path to a file that holds one`; "To delegate work to a subagent, use the Agent tool" and "Subagents run in the background; you\'ll be notified when one completes" in the installed bundle',
    // The second probe is the limit above. If it goes, the briefing's advice to ask for the wait
    // needs measuring again.
    probes: [
      'To delegate work to a subagent, use the Agent tool',
      "Subagents run in the background; you'll be notified when one completes",
    ],
    sourceVersion: CLAUDE_VERSION,
  },
  backgroundTasks: {
    supported: true,
    evidence: 'inferred_from_documented_event',
    // Sourced from the bundle rather than from `--help`. `--help` offers only `claude agents`,
    // "Manage background agents", and those are the detached SESSIONS `--bg` starts -- which is
    // `sessionBackgrounding` below, not this. `run_in_background` is the in-turn form, a Bash
    // parameter, and it is the same shape as the literal kimi advertises for the same capability.
    //
    // Observed: `sleep 25` outlived the turn that started it, and its completion opened another turn.
    // The docs give such a command no time limit in a terminal session.
    // `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` removes the parameter.
    source: '`run_in_background` in the installed bundle: "Set to true to run this command in the background", "A command started with run_in_background keeps running after your reply ends"',
    probes: [
      'Set to true to run this command in the background',
      'A command started with run_in_background keeps running after your reply ends',
    ],
    sourceVersion: CLAUDE_VERSION,
  },
  sessionBackgrounding: {
    supported: true,
    evidence: 'inferred_from_documented_event',
    // A LAUNCH FLAG, and that is all that was observed: `claude --bg` returned an id in half a
    // second, and `attach`, detach, `logs`, `stop` and `rm` each worked on it. The docs call the
    // feature a research preview, and require the folder to be trusted already when no dialog can be
    // shown. Detaching a session that is already running (`/background`) was not tried.
    //
    // NOT OFFERED TO THE ADVISOR: `notInstructable` in `./instructionBriefing.ts`. A seat that
    // detached itself would leave the relay watching a process that is no longer doing the work, and
    // conclave has no way to attach again. The claim stays because it is true of the CLI.
    source: '`claude --help`: `--bg, --background  Start the session in the background and return immediately. Prints the id that `claude attach`, `logs`, `stop` and `rm` take; `claude agents` lists them`, with `claude attach <id|name>`',
    // Not the bare `--background`: the bundle also carries sudo's flag list (`--askpass --bell
    // --background --preserve-env ...`), which a bare search would pass on alone.
    probes: ['--bg, --background', 'Start the session in the background and return immediately'],
    sourceVersion: CLAUDE_VERSION,
  },
  autonomousLoop: {
    supported: true,
    evidence: 'inferred_from_documented_event',
    // The self-paced loop is `ScheduleWakeup`, a tool. Observed: a wakeup set for 60 seconds opened
    // an unsolicited turn 72 seconds after the first one ended, and that turn did the scheduled work.
    // Only the main conversation can schedule one: a subagent gets "ScheduleWakeup refused: Only the
    // main conversation can schedule a wakeup in this session". A seat is the main conversation.
    //
    // The probe is the event for a wakeup that FIRED. The refusal would outlive the capability, and
    // `<<autonomous-loop>>tools:ScheduleWakeup` is two unrelated strings that happen to be adjacent
    // in the bundle's string pool.
    //
    // Bounds: the docs end both kinds of loop 30 days after they start (7 before 2.1.330). In the
    // bundle the number is interpolated, "Recurring tasks auto-expire after ", and can be off: "Age
    // at which a recurring job ends; 0 = never". The dynamic loop's own ending, "Wakeup not
    // scheduled. The loop reached its maximum duration", is a UTF-16 string, so a UTF-8 probe cannot
    // see it. `ScheduleWakeup`'s "Clamped to [60, 3600]" bounds the interval between iterations, not
    // how many there are. No iteration cap like kimi's below was found. Whether these are the same
    // kind of bound as kimi's is open: see #407. `CLAUDE_CODE_DISABLE_CRON=1` turns off `/loop` and
    // `CronCreate`.
    source: '`ScheduleWakeup` tool in the installed bundle: "a ScheduleWakeup (dynamic /loop) wakeup has fired", "Seconds from now to wake up. Clamped to [60, 3600]"',
    probes: ['a ScheduleWakeup (dynamic /loop) wakeup has fired', 'Seconds from now to wake up. Clamped to [60, 3600]'],
    sourceVersion: CLAUDE_VERSION,
  },
}

export const CODEX_INSTRUCTION_CAPABILITIES: InstructionCapabilities = {
  subagents: {
    supported: true,
    evidence: 'inferred_from_documented_event',
    // The feature rows are measured against 0.180.0, with an empty HOME and CODEX_HOME. The claim
    // rests on `multi_agent`, which is deprecated but still on by default: in the tagged source,
    // `codex-rs/features/src/lib.rs` gives `Feature::Collab` `Stage::Deprecated` and
    // `default_enabled: true`. `multi_agent_v2` is stable but off unless opted into, so it does
    // not carry the claim. `multi_agent_mode` is a removed flag, kept as a no-op.
    //
    // The rows are defaults, not the whole gate. In `codex-rs/core/src/config/mod.rs`, with v2
    // off, `agents.enabled = false` disables multi-agent whatever `multi_agent` says, and a
    // version the selected model names is used ahead of the `multi_agent` flag.
    //
    // Run once against 0.180.0, isolated, with `codex exec` on a scripted localhost Responses
    // endpoint: the `multi_agent_v1` tools spawned a child, awaited its "done" and closed it,
    // inside one parent turn. The script chose those calls, so this shows the tools work, not that
    // a model would reach for them: `spawn_agent` tells it not to unless the user or applicable
    // AGENTS.md/skill instructions explicitly ask. No fixture is committed, so the grade stays.
    //
    // Starting and waiting are separate tools, so waiting is the model's choice too.
    source: '`codex features list`: `multi_agent  deprecated  true`, `multi_agent_mode  removed  false`, `multi_agent_v2  stable  false`; `spawn_agent`, `wait_agent`, `close_agent` in the installed binary',
    probes: ['spawn_agent', 'wait_agent', 'close_agent'],
    sourceVersion: CODEX_VERSION,
  },
  backgroundTasks: {
    supported: true,
    evidence: 'inferred_from_documented_event',
    // The source and the probe are the same string, so nothing else cross-checks it -- these are
    // the neighbours that do, measured against 0.180.0. "Interacted with background terminal: "
    // sits beside it in the binary, "... and N more running" is there too, and config carries
    // `background_terminal_max_timeout`. In the tagged source all three strings are in
    // `codex-rs/tui/src/history_cell/exec.rs`; that path itself is no longer in the binary.
    //
    // The mechanism is `exec_command`, which returns a session id if the command outlives
    // `yield_time_ms`, and `write_stdin`, which polls or feeds that session. Run once against
    // 0.180.0 on the scripted endpoint described above: `exec_command` returned a running session
    // and `write_stdin` collected its output. The run asked for a 100 ms yield; off Windows the
    // tagged source raises anything shorter to 250. No fixture is committed, so the grade stays.
    source: '"Waited for background terminal: " in the installed binary',
    probes: ['Waited for background terminal: '],
    sourceVersion: CODEX_VERSION,
  },
  autonomousLoop: {
    supported: true,
    evidence: 'inferred_from_documented_event',
    // Measured against 0.180.0: a model-facing `create_goal` tool ("The concrete objective to
    // start pursuing. This starts a new active goal..."), a `goals/continuation.md` prompt
    // ("Continue working toward the active thread goal."), and the harness submitting the next
    // turn itself. In the tagged source that is `continue_if_idle` in
    // `codex-rs/ext/goal/src/runtime.rs`: when the thread goes idle with its goal still active, it
    // calls `start_goal_turn_if_idle`. So the goal is not merely persisted across turns.
    //
    // CONDITION: the loop has to be asked for. The tool's own description says "Create a goal only
    // when explicitly requested by the user or system/developer instructions; do not infer goals
    // from ordinary tasks." That is an instruction to the model, not a check the harness makes.
    //
    // Run once against 0.180.0 on the scripted endpoint described above, with a goal explicitly
    // requested: `goals.create_goal`, a final reply, then a new turn nobody typed, in which
    // `goals.update_goal` completed the goal. No fixture is committed, so the grade stays.
    //
    // Only an ACTIVE goal is continued, so whatever changes its status ends the loop. Two of those
    // are easy to confuse:
    //   - The per-goal `token_budget` is ENFORCED: at the budget the harness marks the goal
    //     `budget_limited`. It is optional, and the model is told to omit it unless asked.
    //   - The "blocked audit" is MODEL-DIRECTED: the prompt tells the model to mark a goal blocked
    //     once the same blocker has repeated for three consecutive goal turns. The harness does not
    //     judge or count that.
    // Separately, the harness stops a goal itself on a usage limit, on a turn error, and through two
    // narrow guards in `codex-rs/ext/goal/src/accounting.rs`, each tripping at a count of three:
    //   - Goal turns in which the default-namespace `exec` handler (not `exec_command`) ran and
    //     failed, and no tool succeeded. Any successful tool call resets the count; a call that
    //     completes reporting `success: false` does not add to it.
    //   - Consecutive AUTOMATIC continuations with no activity at all that ended in an empty final
    //     message or were interrupted. A turn the user started never counts, and any activity resets.
    // So neither three failed commands nor three empty replies is enough by itself. Both are
    // failure guards, not an iteration limit: none was found for a goal that keeps making progress,
    // unlike kimi's below. Whether a token budget is the same kind of bound is open: see #409.
    //
    // NOT the `/goal` command, which shares only the name. On 0.180.0 that opens persistent mode's
    // model picker, and `./commandPolicy.ts` refuses it. This claim is about the model calling
    // `create_goal`, so that refusal does not withdraw it.
    source: '`create_goal` tool and "...counting the original/user-triggered turn and any automatic goal continuations" in the installed binary',
    probes: ['create_goal', 'automatic goal continuations'],
    sourceVersion: CODEX_VERSION,
  },
}

export const OPENCODE_INSTRUCTION_CAPABILITIES: InstructionCapabilities = {
  subagents: {
    supported: true,
    evidence: 'inferred_from_documented_event',
    source: '`opencode agent list`: `explore (subagent)` and `general (subagent)`; their descriptions "Fast agent specialized for exploring codebases." and "...Use this agent to execute multiple units of work in parallel." in the installed binary',
    // Waits by default: the task tool is synchronous unless called with `background: true`, which is
    // refused unless the flag in `backgroundTasks` below is set. Read from the bundle, not run.
    //
    // No probes until 1.18.27, so #201 checked nothing about this row. `general`'s description
    // opens "General-purpose agent for researching complex questions...", which is close to a
    // description in claude's bundle; its last sentence is probed instead.
    probes: ['Fast agent specialized for exploring codebases.', 'Use this agent to execute multiple units of work in parallel.'],
    sourceVersion: OPENCODE_VERSION,
  },
  backgroundTasks: {
    supported: true,
    evidence: 'inferred_from_documented_event',
    // Measured against 1.18.27: still `experimental.`-prefixed. It is the API identifier summarised
    // "Background subagents": "Detach any synchronous subagents currently blocking the session and
    // continue them in the background." It is also gated: off by default, and the task tool refuses
    // `background: true` with "Background subagents require
    // OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true". Advertised, which is all this row claims.
    source: '`experimental.session.background` and `OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS` in the installed bundle',
    probes: ['experimental.session.background', 'OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS'],
    sourceVersion: OPENCODE_VERSION,
  },
  asyncPromptSubmission: {
    supported: true,
    evidence: 'inferred_from_documented_event',
    // As of this pass, no claude, codex or kimi row declares this. The probe does NOT
    // discriminate between agents: kimi's tree matches `session.prompt_async` through
    // prompt_toolkit's `PromptSession.prompt_async()`, a TUI call that prompts the user. So it
    // proves presence in opencode's bundle and says nothing about the others.
    source: '`session.prompt_async` in the installed bundle',
    probes: ['session.prompt_async'],
    sourceVersion: OPENCODE_VERSION,
  },
  boundedIteration: {
    supported: true,
    evidence: 'inferred_from_documented_event',
    // Measured against 1.18.27: the sentence is verbatim, inside a longer `CRITICAL - MAXIMUM
    // STEPS REACHED` prompt telling the model to stop using tools and summarise. The bound itself
    // is the per-agent `steps` config, "Maximum number of agentic iterations before forcing
    // text-only response" (`maxSteps` is deprecated in its favour). It defaults to
    // `Y.steps??1/0`, which is unlimited, and compaction passes count toward it. It caps steps
    // WITHIN a run, not turns across a session as kimi's `--max-ralph-iterations` does: a measured
    // difference, not a ruling on whether they are the same capability.
    source: '"The maximum number of steps allowed for this task has been reached. Tools are disabled until next user input." in the installed bundle',
    probes: ['The maximum number of steps allowed for this task has been reached.'],
    sourceVersion: OPENCODE_VERSION,
  },
  // `autonomousLoop` is ABSENT, i.e. unresolved, not refuted. Measured against 1.18.27:
  //   - No goal, ralph, schedule, cron, `/loop` or idle-work mechanism. `autonomousLoop`,
  //     `autonomous-loop`, `create_goal`, `/loop`, `ScheduleWakeup`, `Ralph`, `recurring` and
  //     `auto_continue` have no hits in opencode's own code.
  //   - The only turn the harness starts itself is `TaskTool.injectBackgroundResult`: once per
  //     background task, it prompts the parent session with that subagent's result. It carries
  //     no objective forward, and it is gated by `OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS`,
  //     off by default. Read from the code, NOT run. Whether it counts is #411.
  //   - `experimental.compaction.autocontinue` is a plugin hook, on by default: after AUTOMATIC
  //     compaction it writes a synthetic user message and the same `run` goes round again. No
  //     new prompt call is made.
  //   - `experimental.continue_loop_on_deny` keeps one run's step loop going after a denied tool
  //     call, up to the agent's `steps`.
  //   - `doom_loop` is a permission asked after 3 identical tool calls in one assistant message:
  //     a guard against repetition that dispatches nothing.
}

export const KIMI_INSTRUCTION_CAPABILITIES: InstructionCapabilities = {
  subagents: {
    supported: true,
    evidence: 'inferred_from_documented_event',
    // Waits by default: the same file says "Default to foreground execution" and offers
    // `run_in_background=true` for a task that "can continue independently". Read, not run.
    source: '`tools/agent/description.md` in the installed package: "Start a subagent instance to work on a focused task."; `subagent_type` throughout',
    sourceVersion: KIMI_VERSION,
  },
  backgroundTasks: {
    supported: true,
    evidence: 'inferred_from_documented_event',
    source: '`tools/shell/bash.md` in the installed package: `run_in_background=true` "will return a task ID instead of waiting for command completion"',
    sourceVersion: KIMI_VERSION,
  },
  boundedIteration: {
    supported: true,
    evidence: 'inferred_from_documented_event',
    source: '`kimi --help`: `--max-steps-per-turn  INTEGER RANGE [x>=1]  Maximum number of steps in one turn.`',
    sourceVersion: KIMI_VERSION,
  },
  autonomousLoop: {
    supported: true,
    evidence: 'inferred_from_documented_event',
    // The only one of the four where cross-turn continuation is a single documented integer,
    // and `-1` for unlimited is the reason #193's per-run deadlines are the only lever over it.
    source: '`kimi --help`: `--max-ralph-iterations  INTEGER RANGE [x>=-1]  Extra iterations after the first turn in Ralph mode. Use -1 for unlimited.`',
    sourceVersion: KIMI_VERSION,
  },
}
