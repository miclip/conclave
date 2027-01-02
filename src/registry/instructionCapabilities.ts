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

/** Verbatim `claude --version`. */
const CLAUDE_VERSION = '2.1.340 (Claude Code)'
/**
 * Verbatim `codex --version`. Moved from 0.153.4 on 2027-01-01 (#594), after all three Codex claims
 * below -- `subagents`, `backgroundTasks` and `autonomousLoop` -- were checked against 0.180.0.
 */
const CODEX_VERSION = 'codex-cli 0.180.0'
/** Verbatim `opencode --version`. */
const OPENCODE_VERSION = '1.18.27'
/** Verbatim `kimi --version`. */
const KIMI_VERSION = 'kimi, version 1.49.0'

export const CLAUDE_INSTRUCTION_CAPABILITIES: InstructionCapabilities = {
  subagents: {
    supported: true,
    evidence: 'inferred_from_documented_event',
    // Measured against 2.1.340: the subagent tool is named `Agent`. "To delegate work to a
    // subagent, use the Agent tool instead", "Subagents started through the Agent tool in this
    // session", and `tools:Agent` in the pooled tool-name list. `Task` survives only in a few
    // older strings ("can be invoked via the Task tool", "Subagent type for Task tool
    // subagents", a planning prompt's "Use the Task tool to spawn parallel agents"); whether it
    // is still accepted as an alias was not established. Neither bare name discriminates:
    // `Task` matches inside `TaskStop`, `TaskCreate`, `TaskOutput` and JSC's `SharedTask`, and
    // the only quoted `"Agent"` is Node's `http.Agent`. So the probe is the program naming the
    // TOOL, in the phrase it uses for it.
    source: '`claude --help`: `--agents <json-or-file>  JSON object defining custom agents, or with --print the path to a file that holds one`; "the Agent tool" in the installed bundle',
    // Not the `--help` line: that text is generated and its spacing shifts between builds, so a
    // search on it fails for formatting rather than for truth.
    probes: ['--agents', 'the Agent tool'],
    sourceVersion: CLAUDE_VERSION,
  },
  backgroundTasks: {
    supported: true,
    evidence: 'inferred_from_documented_event',
    // Sourced from the bundle rather than from `--help`. `--help` offers only `claude agents`,
    // "Manage background agents", and those are the detached SESSIONS `--bg` starts -- which is
    // `sessionBackgrounding` below, not this. `run_in_background` is the in-turn form, and it is
    // the same shape as the literal kimi advertises for the same capability.
    source: '`run_in_background` in the installed bundle',
    probes: ['run_in_background'],
    sourceVersion: CLAUDE_VERSION,
  },
  sessionBackgrounding: {
    supported: true,
    evidence: 'inferred_from_documented_event',
    source: '`claude --help`: `--bg, --background  Start the session in the background and return immediately. Prints the id that `claude attach`, `logs`, `stop` and `rm` take; `claude agents` lists them`, with `claude attach <id|name>`',
    // Not the bare `--background`: 2.1.340 also carries sudo's flag list (`--askpass --bell
    // --background --preserve-env ...`), which a bare search would pass on alone.
    probes: ['--bg, --background'],
    sourceVersion: CLAUDE_VERSION,
  },
  autonomousLoop: {
    supported: true,
    evidence: 'inferred_from_documented_event',
    // Measured against 2.1.340. `ProposeGoalTool` is gone from the bundle. The self-paced loop is
    // `ScheduleWakeup`, a tool: `<<autonomous-loop>>tools:ScheduleWakeup`, "Session-scoped cron
    // tasks (CronCreate, ScheduleWakeup, /loop) that will wake this session later", "a
    // ScheduleWakeup (dynamic /loop) wakeup has fired". The probe is the tool's own refusal
    // message, "ScheduleWakeup refused: `prompt` is required...", not the bare name, which also
    // occurs inside the identifier `ScheduleWakeupInputError` and would pass on that alone.
    //
    // Bounds advertised: recurring/cron loops auto-expire by age -- `recurringMaxAgeMs`,
    // "Recurring tasks auto-expire after ", "auto-expired after ", "-day limit when scheduling
    // recurring jobs" -- and that age is configurable to off: "Age at which a recurring job ends;
    // 0 = never". The number of days is interpolated, so it cannot be read from the string. The
    // dynamic loop has a duration bound too: "Wakeup not scheduled. The loop reached its maximum
    // duration — the loop has ended" (a UTF-16 string, so a UTF-8 probe cannot see it; the
    // duration is not in it). `ScheduleWakeup`'s "Clamped to [60, 3600]" bounds the interval
    // between iterations, not how many there are. No iteration cap like kimi's below was found.
    // Whether these are the same kind of bound as kimi's is open: see #407.
    source: '`ScheduleWakeup` tool ("ScheduleWakeup refused: ") and `<<autonomous-loop>>` in the installed bundle',
    probes: ['ScheduleWakeup refused: ', 'autonomous-loop'],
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
