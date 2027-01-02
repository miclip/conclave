# Conclave

A REPL over coding-agent CLIs. One advises, one or more implement, a human steers.

The children are the real Claude Code, Codex, OpenCode and Kimi CLIs, unmodified. Their
harness, auth and usage accounting are the same as when you type at them yourself. Conclave
never speaks to a model API and never holds a model API key.

There is no orchestrator model and no summariser. The dispatcher is code.

![The conclave console: a goal routed to the advisor, the advisor instructing the implementer, the implementer narrating to the human and reporting to the advisor](docs/images/console.png)

`conclave demo` — scripted participants, real rendering.

The goal goes to the advisor only, and the advisor decides what the implementer needs to
know. The implementer then says two different things to two audiences: `implementer → you`
is narration, printed live; `implementer → advisor` is the report.

In the vocabulary that settled on this in 2026: conclave is loop engineering, and at more
than one seat it is graph engineering. Both mappings, and what they leave out, are in
[`docs/DESIGN.md`](docs/DESIGN.md) — along with why it is shaped this way and what has been
measured.

## Supported REPLs

| agent id | CLI | how it is driven | registration it needs |
|---|---|---|---|
| `claude` | Claude Code | pty + hooks + transcript | generated `--settings`, and the folder trusted — both answered for you |
| `codex` | Codex CLI | pty + hooks + transcript | project `.codex/hooks.json`, and those hooks trusted in your user config |
| `opencode` | OpenCode | `serve` + HTTP API + SSE | none |
| `kimi` | Kimi CLI (needs a provider; access waitlisted) | `--print --output-format stream-json` | none |

Any of the four can take either seat:

```sh
conclave relay "<goal>" --advisor codex --implementer claude
```

The four are not equally well understood, and `npm run conformance` prints the difference
rather than hiding it. Claude Code and Codex announce turn completion through hooks;
OpenCode announces it in its output stream; **Kimi's print mode announces nothing**, so its
completions are inferred and graded accordingly. Kimi also cannot mediate permissions —
`--print` auto-approves for the invocation.

**Kimi needs a provider configured.** Without one the CLI exits 1 having printed
`LLM not set`, which grades as `unknown_abnormal_end (assumed)` from the exit code alone:

```sh
conclave session "<goal>" --implementer kimi \
  --implementer-args "--config-file ~/.kimi-conclave.toml"
```

### Registration

Claude Code and Codex need Conclave's hook registration; OpenCode and Kimi need none. A
session installs it for you, and Codex's trust gate is answered before launch:

```sh
conclave config install     # write the hook registration for this project
conclave config check       # is it present, current, and trusted
```

The registration invokes `conclave` from PATH, so it does not name a release directory and
does not go stale when you upgrade. A Claude seat inside a run does not use it: the seat's
hooks come from the generated `--settings`, pinned to the run's release, and the project
registration stands aside for that seat so no event is delivered twice. A registration written before v0.5.33 does name one;
`config check` reports it as `STALE` and `config install` replaces it.

If you set `CODEX_HOME`, Codex seats use that directory's login, config, hooks and trust instead of
`~/.codex`. A relative value means the directory you started Conclave from. The directory must
exist; Codex refuses one that does not, so Conclave does too.

If you set `CLAUDE_CONFIG_DIR`, Claude seats and `conclave skill install` use that directory instead of
`~/.claude`; a relative value is taken the same way, and Claude creates a missing directory. On macOS a
custom directory [needs its own login](https://code.claude.com/docs/en/authentication#credential-management),
even if you are signed in with `~/.claude`.

`config check` answers for the directory it is run from. To ask which projects are affected:

```sh
conclave config check --scan ~/projects    # exits 1 if any still name a release directory
```

Read the exit code from the command, not from a pipe. `conclave … | head` reports `head`'s
status and silently discards the gate — three people made that exact mistake on this command
in one evening, so it is worth writing down:

```sh
conclave config check --scan ~/projects > /tmp/stale.txt; echo $?
```

Those registrations keep working while the directory they name still exists, which is why
nothing reports them. They stop together the moment it goes. Codex hashes the
command string, so that replacement costs one re-trust — and no further ones, because
later releases render the same bytes.

## Install

Node 24 or newer.

```sh
curl -fsSL https://raw.githubusercontent.com/miclip/conclave/v0.5.80/scripts/install.sh | sh
```

Clones the repository into `~/.local/share/conclave`, checks the newest tagged release out
into its own directory under `~/.local/share/conclave-releases/`, compiles `node-pty` there,
and symlinks `conclave` into `~/.local/bin`. Re-running installs the newer version beside the
one you are on and moves the symlink, so upgrading does not disturb a run already in flight.
Old versions are kept; nothing removes them unless you ask.
`CONCLAVE_REF` installs a specific ref; `CONCLAVE_PREFIX` and `CONCLAVE_BINDIR` move where it
lands.

By hand:

```sh
git clone https://github.com/miclip/conclave.git && cd conclave
npm install
ln -sf "$PWD/bin/conclave" ~/.local/bin/conclave
```

## Using it

Run it in the project you want worked on. Conclave registers its own hooks there; the
project needs nothing installed.

```sh
cd ~/some/project
conclave session "make the failing test pass" --checks "npm test"
```

The goal is optional — start with none and the first thing you type becomes it.

`--goal-file <path>` reads the goal out of a file instead, whole and multi-line. An argv is not
private: `ps` shows it to everyone on the machine and the shell writes it to its history, and the
goal is the whole brief. Giving the goal both ways is refused rather than reconciled, and so is
an empty file. With `--detach` the child is handed the flag and the path, not the text, so the
goal is in neither process's argv — the file has to still be there a moment later when the child
reads it.

`--checks` enables rotation: a degraded implementer is replaced by one that reproduces the
verification first. Those checks are required, and a replacement that cannot reproduce one
is rolled back. `--checks-informational` and `--checks-unrelated` run and report without
gating the transfer. Relevance is declared by you, never by a participant.

With more than one seat the same checks also run against the merged tree after every merge,
including the last. A failure mid-run becomes a repair task naming both contributing tasks;
after the final merge the run ends `integration_failed` and exits non-zero.

`--check-timeout <seconds>` is how long each check command may run before it is killed, which
counts as not passing. The default is 600; raise it if your suite is slower than that, e.g.
`--checks "npm test" --check-timeout 1200`. It does nothing without checks.
Every launch, dry run and `conclave status` says what the limit is.

### Seats

A run with more than one seat gives each its own agent and launch arguments in one flag:

```sh
conclave relay "<goal>" --advisor codex \
  --implementers "claude --model opus-5, opencode -m opencode/kimi-k2.7-code"
```

The comma is the seat boundary and the first word of each entry is the agent, or the name
of a [role](#roles). Everything after it belongs to that seat alone. Seats are named
`implementer`, `implementer-2`, … An argument containing a comma cannot be written here —
put it in `.conclave/config.json`, which is keyed by agent.

`--implementer-args`, `--advisor-args` and `--reviewer-args` apply to every seat of that
kind, and a seat's own arguments are applied after them so the seat's spelling wins.

Extra seats are opt-in, and what they turn on — worktrees, a merge boundary, a clean-base
refusal — turns on with them. One implementer creates no worktrees at all: the seat works in
your checkout, on your branch, and the merge is a no-op.

`--reviewer` adds a reviewer seat. It reads the diff and the tree, never the producing
seat's summary, and its rejection creates a repair task rather than authority.

### At the console

```
<text>                 to both, at human rank
>advisor <text>        to the advisor only
>implementer <text>    to the implementer only
>implementer-2 <text>  any seat, by the id it answers to — `/state` names them, and tab
                       completes them
@src/relay/relay.ts    a path. Tab completes both sigils.

/pause  /continue [message | force]  /wait [minutes]  /rotate [reason]  /abort
/checkpoint <milestone>
/allow [who]  /deny [who]
/state  /log [n]  /queue  /audit  /help  /exit
```

At a pause you may also just answer: a reply is delivered and resumes the run.
`/continue <message>` is the same thing said the other way round. `force` is the whole word
and nothing after it, so `/continue force it through` is a message, not an override.
`/continue` refuses while the child is measurably busy; `force` overrides it. `/wait`
records that you looked and chose to wait.

`/checkpoint <milestone>` stops the run where you say rather than where it goes wrong. The
advisor is told what to watch for and how to report it, the run pauses when it does, and until
then `DONE` will not end the run. One shot: answering that pause spends it — `/continue` or a
plain message alike; `>both <message>` leaves a note without spending it — and a second
`/checkpoint` replaces the first. `--checkpoint "<milestone>"` arms one at launch, before the
first turn. Console only — `relay` ends the run at every pause, so a checkpoint there would stop
it dead with nobody able to release it.

During a run an addressed line is queued and delivered at the next turn boundary: sent
mid-turn, it could join the running turn instead of starting its own. Between runs the participants are still alive and an addressed
line is asked directly, so you get the answer back.

Permission prompts appear as `! advisor needs a permission decision for Bash — /allow or
/deny` and are answered from the console.

### Bounds

`--rounds` bounds how many times the advisor gets to steer, and is the only bound a run has
unless you set another. Four ceilings are separate from it, and all four stop a run that is
still going and exit non-zero:

| ceiling | bounds |
|---|---|
| `--max-turns` | advisor turns, whatever they cost |
| `--max-minutes` | time the run spends working; time suspended at a pause is not charged |
| `--max-queue-depth` | messages waiting to be delivered |
| `--max-concurrent-seats` | seats working at once |

A ceiling bounds the run; a deadline bounds a turn. `--turn-timeout` is how long a turn may
take before it is graded `timed_out`; `--silence-timeout` is how long it may go without
saying anything. Every launch prints what each bound is set to, and `status --json` carries
them.

`--ready-timeout` is how long a seat may take to start, 60 seconds unless set.

If a Codex seat is refused because its screen is not recognised, run `codex` in that directory and,
if what you see is a composer ready for a prompt, start again with `--assume-codex-composer`. It
cannot get past a menu or sign-in Conclave recognises, but one it does not recognise would be typed
into, so look first.

Three flags exist for reproducing a fault rather than for ordinary use: `--settle` widens
how long a transcript is given to catch up with the hook that ended a turn, `--salvage` how
much longer an empty report buys, and `--record` tees the rendered bytes to a file.

`--dry-run` resolves configuration, checks and arguments and starts nothing. `--strict-goal`
refuses a goal with nothing observable in it instead of warning. `relay` refuses to run
outside a git repository unless you pass `--force`.

Every message is recorded to `.conclave/runs/` as it happens, and `--resume <log>` replays
it into both seats.

## Configuration

`.conclave/config.json`, per project, gitignored.

```json
{ "permissions": "bypass" }
```

Launches each CLI in its most permissive mode: `--dangerously-skip-permissions` for Claude
Code, `--dangerously-bypass-approvals-and-sandbox` for Codex, `--auto` for OpenCode. The
models then run commands in your working directory without asking, and the console reports
it at the top of the session. Each CLI's own wording is quoted in `src/config/project.ts`.

**Kimi has no entry**, because `kimi --print` auto-approves for the invocation and
`"permissions": "ask"` cannot be honoured for it.

Per agent:

```json
{ "permissions": "ask", "agents": { "claude": { "permissions": "bypass" } } }
```

`--bypass` on `relay` or `session` writes it for you, and `--bypass claude` scopes it to one
agent. It merges rather than replaces. Set `"permissions": "ask"` to undo.

The same file opts the project in to `conclave notify`, which is EXPERIMENTAL and off without
it, and names the transport it uses when a call does not say:

```json
{ "notify": { "experimental": true, "transport": "even-realities" } }
```

`experimental` must be `true` or `false`; absent is `false`. `--transport` on the call still
wins; see [Driving it as an agent](#driving-it-as-an-agent) for the precedence, the
prerequisites and what may go there.

### Roles

A role is a job a seat does, defined once and referenced by name:

```json
{
  "roles": {
    "frontend": {
      "description": "front-end UI work; React and Tailwind only, never touches migrations",
      "agent": "claude",
      "model": "sonnet"
    },
    "backend": { "description": "API handlers and migrations" }
  }
}
```

```sh
conclave session "<goal>" --implementers "frontend, backend"
```

`agent` and `model` are defaults the invocation overrides, so
`--implementers "frontend --model opus-5"` runs the same job on a different model. The
description is bounded at 400 characters: the advisor is told which seat is for what, and
the seat is told what its own job is.

An entry is looked up as a role first and as an agent otherwise, so `--implementers "claude"`
means what it always did. A role named after an agent or after a built-in (`advisor`,
`implementer`, `reviewer`, `arbiter`) is refused, and so is a name that is neither, at
startup and with both lists.

Roles live in this file, so they do not travel with the repository.

### Turning things off

Two maps switch off what a seat is offered. Both are optional, and a project with neither is
the run it was before they existed.

```json
{
  "capabilities": { "subagents": false },
  "commands": { "/compact": false }
}
```

`capabilities` withholds a capability from the advisor's briefing, by its canonical name
(`subagents`, `backgroundTasks`, `turnBoundedLifetime`, `sessionBackgrounding`,
`asyncPromptSubmission`, `boundedIteration`, `autonomousLoop`). `sessionBackgrounding` is never
offered, so withholding it changes nothing. `commands` withholds a slash
command: it disappears from the briefing and is refused if the advisor asks for it anyway,
with a reason saying the operator declined it.

The advisor is told at startup which commands its seat allows, and may ask for one on a line
of its own. What a Claude seat allows by default:

| command | what it costs |
| --- | --- |
| `/compact` | nothing the run depends on: the conversation is summarised, not dropped |
| `/goal [<condition> \| clear]` | one uncounted turn, and its report. The seat opens a turn of its own on the condition and works until it holds; the relay waits for that turn to end before sending anything else, does not count it against `--max-turns`, and collects no report from it. `deadlines` still bounds it |
| `/loop [interval] [prompt]` | **the record.** The seat drives its own subsequent turns. They count against `--max-turns` and `--rounds` like any other, but nothing collects their reports, so what they did is not in the run record |

A Codex seat allows `/compact`, without an argument.

`/loop` is the one to think about before leaving it on. It is allowed because a loop the
operator permitted and the advisor then chose to delegate is work sanctioned twice, not work
nobody asked for. It used to cost the turn ceiling as well; it no longer does — those turns are
counted like any other. What it still costs is the record: nothing collects a looped turn's
report, so the run cannot say what those turns did. `{"commands": {"/loop": false}}` takes it
away.

**Both are deny-only. The only value is `false`.** Writing `true` is refused at startup, and
so is a name nothing declares. Config may narrow what an adapter declares and may never widen
it: a capability is listed because someone read it off the installed CLI, and a command is
allowed because someone weighed what it costs and wrote the cost down. `"/clear": true` is refused with the
reason `/clear` is refused for — it discards the continuity the relay believes the seat has —
rather than being accepted and ignored.

Denying something already refused or unsupported changes nothing. See
`src/registry/operatorDenied.ts` for the argument.

## Driving it as an agent

Use `conclave session`, not `conclave relay`. `relay` returns an outcome, so it has nowhere
to suspend to and every pause point ends the run. `--operator agent` does not change that.

```sh
conclave session "<goal>" --operator agent   # stdin stays open; the driver writes to it
conclave status --json                       # state: paused, with reason, evidence, options
```

A composed goal is often long and often quotes something. `--goal-file <path>` takes it from a
file instead of the argv, which avoids the quoting entirely and keeps the text out of `ps` and
out of the shell history.

A run stops for two different reasons and they are not both pauses. `blocked` is the one field
that reports either:

```jsonc
"blocked": { "kind": "pause", "since": 0, "reason": "advisor_escalated", "authority": "operator" }
"blocked": { "kind": "permission", "since": 0, "participant": "implementer", "tool": "Bash" }
```

A permission prompt leaves `state` at `running` — `paused` is set only alongside a pause — so a
watcher written against `state` or `pause` sees a healthy run for as long as the prompt is
outstanding. Two agent operators wrote one and lost time to it; the second, having got prompts
answered automatically, stopped watching and missed the escalation instead.

`blocked` says what is being waited on. It does not say whether a machine may answer it: a prompt
for `gh pr view` and one for `rm -rf` arrive identically, and the driver is the one that can tell
them apart. Answer permission prompts from a list you wrote; stop on an escalation, which is by
construction the case where judgement was asked for.

**Answer the seat that asked, which is not always the one you expect.** `/allow` and `/deny` take
a participant, and an unanswered prompt is simply re-asked — so a loop that names the wrong seat
answers nothing and keeps answering it. Take the name from the record rather than assuming:

```sh
WHO=$(conclave status --json | jq -r .blocked.participant)
echo "/allow $WHO" > ctl
```

An agent driver that hardcoded `/allow implementer` answered the same advisor prompt six times in
one run before noticing `participant`.

Every seat carries the same tools. The advisor is not a supervisor with a smaller surface — it
reads files and runs commands like any other seat, and it will raise permission decisions of its
own. So a driver that means "only the implementer may publish" has to deny the advisor
explicitly; assuming it will not ask is how the wrong seat's prompt goes unanswered.

Neither of conclave's clocks measures the run. The silence clock is armed against a turn and
disarmed when it ends; the ceilings are evaluated at turn boundaries, because a run cannot be
interrupted mid-turn without discarding the turn's work. So a run that starts no turn is measured
by nothing, and `progress` is what to bound instead of the log file's mtime:

```jsonc
"progress": { "state": "idle", "since": 0 }   // in_turn | paused | abandoned | idle
```

`since` moves when the state changes, not when the record is rewritten — `updatedAt` is a
heartbeat and cannot answer this. Gate on `state` as well: a run that ended CLEANLY is idle too,
and stays that way in the directory forever, so bound `state == "running" && progress.state ==
"idle"`. A `paused` run is waiting for a person on purpose and is not the same condition.

The two endings read differently. A run that drained and stopped ends `idle`; a run torn down with
a turn still open ends `abandoned`. That is terminal evidence — the seat was cut off mid-turn and
nothing is going to finish it — never a claim that work is still going on, which is what `in_turn`
on an ended run would have said. It needs no `state` gate: only an ended run reaches it.

Do not confuse it with the top-level `abandoned`, which answers a different question and can never
be true at the same time: that one is a run still claiming to be RUNNING with nobody home — no
ending was written at all. `progress.state == "abandoned"` is a run that did write its ending.

Conclave reports this and acts on none of it. It ends no run for being idle, the same way it sends
no notification for being blocked.

`--operator agent` changes what the advisor is told about who is answering — escalate
readily about premises and ambiguous criteria, never about permission — and is recorded in
the run report.

The seats escalate to the driving agent. When that agent needs the human whose project this
is, `conclave notify` is an EXPERIMENTAL channel to them, and it is off unless the project opts
in. It reaches a person only when all four of these hold:

1. **The project has opted in** with `"experimental": true` under `notify` in
   `.conclave/config.json`.
2. **The transport is `even-realities`**, the only one that reaches a person.
3. **An Even Realities device is paired** with this machine.
4. **A broker is running**, speaking a protocol owned by a third-party app that may change
   without notice.

Without the opt-in, `tell` and `ask` refuse with `notify is EXPERIMENTAL and is not enabled in
this project` and print the JSON that enables it. That refusal is different from the one an
opted-in project with no transport gets (`notify needs --transport`), because the two have
different fixes. `broker status|stop`, `log` and `vetoes` work whether or not the project has
opted in. The broker commands are how you find out why notify is not working, and a project that
opted out still has its record and any late answers.

```sh
conclave notify tell "<headline>" --transport <name>     # say it; no answer expected
conclave notify ask  "<headline>" --transport <name> --options a:Yes,b:No
conclave notify vetoes --transport <name>                # answers that arrived late
conclave notify log                                      # what was asked, answered, by whom
```

Even when opted in, there is no default transport. A call names one with `--transport`, or the
project names one once in `.conclave/config.json`:

```json
{ "notify": { "experimental": true, "transport": "even-realities" } }
```

```sh
conclave notify ask "<headline>" --options a:Yes,b:No    # valid only because the file names one
```

The flag wins over the file, the file stands in when the flag is absent, and with neither
`notify` refuses and lists the names. A name in the file is checked when the file is read, so a
typo is refused with the names by the first command that opens it, not by an unattended run's
first question. `fake` is among the names and is test plumbing — it takes a question and answers
nothing — so a name in that list is not the same thing as a channel to a person. It may be
configured, and that means what naming it on the call means: a stub is what you want.
`even-realities` is the one that reaches a person.

`--transport even-realities --run <id>` puts the question on a pair of Even Realities glasses,
listed there as the run. The first run that needs the device starts a broker — one process that
holds the port for every run on the machine, announced on stderr with its pid, socket, device
address, token and stop command — and exits 60 seconds after the last run disconnects.
`conclave notify broker status|stop` reads those facts back or ends it now. `CONCLAVE_EVEN_PORT`
(3456), `CONCLAVE_EVEN_TOKEN`, `CONCLAVE_EVEN_HOST` (loopback unless told otherwise),
`CONCLAVE_EVEN_SOCKET` and `CONCLAVE_EVEN_LINGER_MS` move each of those. They are environment
variables and not keys in `.conclave/config.json` on purpose: the device's address and token are
facts about the machine, shared by every project that reaches the same glasses, and that file is
per project. An answered `ask` prints
its answer and then holds the device for 300 ms (`CONCLAVE_EVEN_CONFIRM_GRACE_MS`) so the glasses
can show the confirmation before the run lets go. Once it has, the thread stays listed as `idle`
for 30 seconds (`CONCLAVE_EVEN_SESSION_LINGER_MS`; `0` removes it at once) so the app can go back
to it, and then it is gone.

Conclave never sends these by itself. It does not turn pauses into messages, because the agent
driving the run has the context that decides whether a human is needed and conclave does not —
so an unasked question is never asked. An allow-list decides which fields reach a transport, and
the headline is cut to what the surface can show: no file contents, no diffs, no tool output.
Write it as a pointer rather than a summary someone might approve on instead of looking. An
option that was not offered is refused rather than passed through, and free text comes back as a
message, never as a command — with one exception: text that is exactly an offered label (the
whole label, trimmed, case-insensitively, matching one option) is that option. The answer then
carries both `option` and `text`, so a said label and a tapped button stay distinguishable in
the log; a phrase that only starts with a label, or a label two options share, stays a message.
The glasses cannot render options at all and say so (`canPresentOptions: false`): the labels are
folded into the headline for them — `Merge? — Yes / No`, the choices cut before the question is —
and every answer from that transport arrives as text for the broker to resolve.

Commands arrive on stdin as lines: `/continue`, `/rotate`, `/abort`, `/checkpoint`, `/allow`,
`/deny`, or a message addressed with `>advisor` / `>implementer`. Nothing needs scraping off the
console.

Stdin has to stay open. A redirect from a file, or a pipe from one `echo`, delivers everything
and then closes, and EOF while a run is still going tears that run down as
`control_channel_closed`, which exits non-zero. Give it a fifo and hold the write end open:

```sh
mkfifo ctl; : > conclave-ctl-holder
tail -f conclave-ctl-holder > ctl &                   # holds it open; never exits on its own
holder=$!                                             # so you can end the session later
conclave session "<goal>" --checks "npm test" --operator agent < ctl > run.log 2>&1 &

echo '/continue' > ctl                                # from any later shell
```

The holder is findable as `tail -f conclave-ctl-holder`; cleanup aimed at `tail -f /dev/null`
will not match it.

The session outlives its run, as it does at a terminal. When a run ends, the session waits for
the next goal, with the same participants, and does not exit on its own. End it yourself:

```sh
echo 'the next goal' > ctl                            # another run in the same session
kill $holder                                          # EOF: the session ends, on the last run's outcome
echo '/exit' > ctl                                    # or this, the same as at a terminal
```

A script that waits for the process to exit, or for `state` to read `ended`, waits until it does
one of those.

`relay` and `session` exit 1 when the run ended `transport_failed`, `peer_busy`,
`invariant_violated`, `ceiling`, `integration_failed`, `control_channel_closed` or
`control_channel_closed_on_answer`, and 0 on any other ending, including `escalated` and
`stopped`. A session's code is that of the last run it started, whichever `--operator` it had; one
that never started a run exits 0.

**Do not ask whether a run is alive with a process check.** `pgrep -f 'conclave session'` matches
any shell, watcher or tool invocation whose own command line contains those words, and those
outlive the run — so a finished run looks live, its log has stopped growing and its CPU is at
zero, which reads exactly like a wedged one. An operator lost three and a half hours to that,
and reported a stall in a run that had ended cleanly twenty minutes in.

Ask the record instead. `alive` is whether the orchestrator's process exists, checked at every
read and never taken from the file:

```sh
conclave status --json | jq -r '.state, .alive, .progress.state'
# ended  false  idle        <- finished cleanly
# ended  false  abandoned   <- ended with a turn still open; the seat was cut off
# running true  in_turn     <- working
# running true  idle        <- alive and between turns; bound this one yourself
# starting true idle        <- a run finished; the session waits for the next goal, and
#                              .outcome says how that run ended
```

Bound `state == "running" && progress.state == "idle"` if you want to catch a run that is alive
and getting nowhere; `progress.since` moves when the state changes and never when the record is
rewritten. A cleanly ended run reads `idle` too, forever, which is why the `state` half matters;
`abandoned` is the other ending and never means a seat is still working.

Ask it about the fifo too. The holder is a second process that can die on its own, and the run
goes on looking healthy when it does:

```sh
conclave status --json | jq -r '.stdin'
# held          <- commands written to ctl still reach this run
# closed        <- the write end is gone; nothing more can arrive, and a pause raised from
#                  here on can never be answered
# not_attached  <- a console at a keyboard: no fifo to lose
# null          <- the record's producer reads no commands (relay), or predates the field
```

`conclave status` without `--json` says the same thing in words, and shouts about `closed`.

One line is one message, so a multi-paragraph answer needs framing. `<<TAG` opens a block
and a line equal to `TAG` closes it:

```sh
printf '>implementer <<EOF\n%s\nEOF\n' "$(cat answer.txt)" > ctl
```

`conclave relay --json` prints the run as a structured record: the outcome, each turn's
verdict with its confidence and provenance, the rotation counters, and anything a
participant flagged. Every human-facing line moves to stderr, so stdout parses in full.

## Watching a session from somewhere else

Every session writes what it is doing to `.conclave/sessions/<id>/`, continuously, so it can
be read from another terminal, over ssh, or after the process is gone.

```sh
conclave relay --goal-file goal.txt --detach   # the goal is in neither argv; see Using it
conclave relay "<goal>" --detach   # prints a session id and gives you your terminal back
conclave sessions                  # every session in this project, newest first
conclave status                    # the newest one not yet ended; an id or prefix picks another
conclave events <id> --follow      # its NDJSON stream: routed messages and adapter events
conclave guard                     # are participants live, and what changed since they started
```

`guard` exits non-zero while a participant is live, so a commit helper can gate on it.

`status` reports who is in each seat, what each is working on, whether either is stopped at
a permission prompt, the pause with its evidence and options, and the outcome once there is
one. `--json` gives the same record as data.

With no id, `status` describes the newest session not yet ended — so a run blocked on a prompt
is the one answered even when a newer run has already finished — and the newest of all only when
every session has ended. When it passes over a newer ended session it says so: a `note:` line
first, and `skippedEndedSession` with that session's id under `--json`. The key is absent when
nothing was skipped.

Liveness is never read from the file, and never from a process check — see the warning under
the fifo recipe above. Every read checks the pid, so a run whose process is gone shows as
**abandoned** rather than as whatever it last claimed. A live session rewrites
its record every 30 seconds whether anything changed or not, so `updatedAt` means when the
file was last written. `status --json` grows a `stale` key only once the record has stopped
moving.

A detached run's stdout and stderr go to `stdio.log` in the same directory.

### Pruning old records

```sh
conclave sessions --prune              # ended, dead, and last updated over 7 days ago
conclave sessions --prune --days 30    # a longer horizon
conclave sessions --prune --days 0     # everything that qualifies, however recent
```

Pruning removes the whole session directory, and only for records meeting all three
conditions: the session ended, its process is no longer live, and it last updated before the
cutoff. Every id is printed before the first deletion, and each record is re-checked against
its pid immediately before its own removal.

Never removed, however old: a live session, a run that never said `ended`, anything at or
inside the cutoff, a record that cannot be read, and a directory with no `status.json`.

The argument list is read strictly — `--days` must be zero or more, and anything
unrecognised, repeated or positional is refused before a single record is chosen.

## Worktrees

Concurrent seats each work in their own git worktree under `.conclave/worktrees/`, and a
concurrent run refuses to start against a dirty tree, untracked files included.

Claude's hook registration is per-checkout, so linked worktrees are independent. Codex's is
not: it resolves project configuration from the **main** worktree, so one sidecar serves
every worktree of a project. A linked worktree still needs an empty `.codex/` directory as a
trigger, which `config install` creates.

The registrations themselves name no directory — they run whatever `conclave` resolves to on
PATH when a hook fires. So they are identical in every worktree and every project, and the
`conclave` on PATH must be new enough to understand `hook`; an older one fails every hook
with `unknown command: hook`, which `config install` and `config check` check for and say.

A second checkout of Conclave registering the same project used to be a conflict, because
each rendered its own path into the shared sidecar. It no longer is: every checkout renders
the same bytes, so neither can take the file over from the other or invalidate its trust.

In a seat worktree `config check` reports `not_applicable` and exits zero, because there is
no registration there to compare.

## As a library

`relay.run(goal)` is the unattended form, where every pause ends the run. `relay.start(goal)`
suspends and hands back.

```ts
const relay = await Relay.start({
  registry: defaultRegistry(),
  cwd: repo,
  lead:        { id: 'advisor',     agent: 'codex',  role: 'advisor' },
  implementer: { id: 'implementer', agent: 'claude', role: 'implementer' },
})
```

## Layout

```
bin/        the CLI
src/        adapters, relay, console, registry, outcomes, workspace
docs/       design and provenance
spikes/     experiments, each with its own FINDINGS.md
```

[`src/README.md`](src/README.md) describes the modules,
[`DESIGN-BRIEF.md`](DESIGN-BRIEF.md) holds the design argument, and
[`docs/NOTES.md`](docs/NOTES.md) the working notes. Each experiment in
[`spikes/`](spikes/experiments) keeps its own `FINDINGS.md`, including the one that
falsified its own hypothesis. Open work is in
[issues](https://github.com/miclip/conclave/issues).

## Requirements

Node 24 or newer, git, and whichever agent CLIs you seat. A missing one is refused before
the run starts, naming the seat, the command and how to install it. Only the agents this run
seats are checked.

```sh
npm test                    # typecheck and the offline suite
npm run conformance         # what each adapter claims, graded by evidence
```

Live suites spawn real sessions and consume quota, so they are opt-in: `test:live`,
`test:live:codex`, `test:live:relay`, `test:live:pause`, `test:live:rotate`,
`test:live:rollback`, and `test:codex`.

## Not built

No cost or token accounting. Conclave drives your CLI on your subscription, so spend stays
with your account. The record names the model and launch args per seat, which is the join
key if you want that accounting yourself.

## License

[Functional Source License 1.1, Apache 2.0 Future License](LICENSE) (`FSL-1.1-ALv2`).

Use it, read it, change it, redistribute it — at work, on client projects, in research. The
one thing it withholds is a **Competing Use**: offering Conclave to others as a commercial
product or service that substitutes for it. Two years after each version is released, that
version becomes Apache 2.0 unconditionally.

So it is source-available rather than OSI open source, and calling it "open source" would be
inaccurate while the current terms apply.
