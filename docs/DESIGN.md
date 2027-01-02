# Conclave — design and provenance

Why the system is shaped the way it is, and the record of what was measured to get there.
Moved out of the README, which is for people who want to run it: this is for people who
want to know whether to trust it, or who are about to change it.

The design itself lives in [`DESIGN-BRIEF.md`](../DESIGN-BRIEF.md), with corrections folded
in as they were found. Each spike keeps its own `FINDINGS.md` recording what was measured,
including the parts that contradicted expectations.

---

## The premise

Two models with different training and different harness prompts have different blind
spots. The advisor answers architectural questions while the implementer holds the
implementation context, and never accumulates that context itself.

Different *models*, specifically. Two instances of one model, given no shared context, still
share their priors — this project has watched two of them make the same wrong call about the
same code independently, and a third model in the advisor seat is what caught it. Fresh
context decorrelates reasoning; it does not decorrelate training.

That is also the argument for putting the expensive model where the judgement is rather than
where the volume is. The implementer reads files, runs suites and edits; the advisor reads a
report and writes an instruction. Those are not the same token bill.

It is not a coding agent, and not an API harness. The children are the real CLIs: Claude
Code and Codex on subscription auth, OpenCode and Kimi on whatever credential each of them
wants. That distinction is the line the project holds — a CLI may need an API key, Conclave may
not have one. It is not consensus-by-committee either. Two models that cannot run the
code converge on whoever sounds most confident, so the design resists agreement-seeking.
The reasoning is in [`DESIGN-BRIEF.md`](../DESIGN-BRIEF.md).

---

## Loop engineering, and graph engineering

Two names the field settled on in mid-2026, after most of this was already built. They are
useful here for the same reason any vocabulary is: they say what kind of thing this is to
someone who has not read the code.

**Loop engineering** is designing the cycle an agent repeats — run, verify, retry, stop — so
that a human is not the one deciding each next instruction. **Graph engineering** is what you
reach for when one loop is not enough: specialised nodes, edges that route work between them,
and shared state travelling along those edges. Every node in a graph is still a loop.

Conclave is the first and has grown into the second:

| the term | what it is here |
|---|---|
| the loop | goal → advisor → instruction → implementer → report → advisor |
| who closes it | code. There is no orchestrator model and no summariser |
| verify | `--checks`, required, and a rotation rolled back when a replacement cannot reproduce them |
| stop | four ceilings, two deadlines, and a graded verdict with the evidence behind it |
| nodes | seats, in roles the operator defines |
| edges | the task queue, and the advisor's own routing decisions |
| shared state | the integration tree, checked after every merge and not only per seat |

The advisor is the node the goal is delivered to, and it is the one deciding which edge is
taken next: it is inside the loop rather than a step in it. That is the whole reason the goal
is routed to it alone — a node that routes work has to know what the work is for, and one that
merely executes does not.

Routing is all it is. The goal is written in full to every run's own `status.json`, in the
working directory all the seats share, and that record is deliberately inspectable because it
is the only account a crashed run leaves. So the advisor's choice about how much of the goal an
instruction carries is a choice about scope and sequencing — never a confidentiality boundary,
and never a way to buy an unbiased review from a seat that has not been told the destination.
A seat with shell access to the repository cannot be given a boundary the tool can enforce, and
the briefings say so rather than implying otherwise; `src/relay/goalDisclosure.test.ts` pins
both the wording and the fact behind it.

What the vocabulary does not capture is the part this project is actually about. A graph says
which node ran; it does not say whether to believe what came back. `outcomes/` grades every
turn by the evidence available for it — a `Stop` hook proves completion, a clock reading does
not — and a run that cannot be graded better than `reasoned_but_unverified` says so. The
routing is the easy half.

---

## The ideas that shaped it

**A ranked committee, not a panel of peers.** `human > advisor > implementer`. Rank breaks
ties; it does not buy silence. The implementer is told plainly that the advisor outranks it
on process and that silent compliance is worse than disagreement — and it uses that. Asked
to put a test somewhere `package.json`'s own glob would never discover, it refused and said
why.

**Prose only, symmetrically.** Participants exchange full narration and never tool calls,
diffs, or reasoning traces — exactly what a human following along would see. The advisor
shares the working directory, so it can verify any claim rather than believing it.

**A human message carries an audience.** Addressed to one participant or all, and the
audience travels *on the message* rather than as orchestrator state: a mode can be left set
by mistake, an addressed message cannot be mis-delivered by forgetting to change it back.
Visibility is derived from provenance, not topology — an ordinary advisor-to-implementer
instruction is normal traffic, not hidden influence, and only a deliberately withheld human
message is `restricted`.

Withholding is an instrument with a cost, and the cost showed up live. A constraint sent to
the implementer alone produced work the advisor had not asked for, and the advisor
escalated rather than overruling:

> ESCALATE: The implementer refuses to remove `subtract`, citing a direct human instruction
> that is not present in the advisor-visible history; human confirmation is needed.

That is the mitigation working. Asides cannot be kept private — an aside that shapes an
artifact leaks through the artifact — so the guarantee is that the asymmetry stays
**attributable**: `audit()` and `asymmetryAt(seq)` say who was informed and who was not, so
a later divergence can be checked against the record instead of guessed at.

**A pause is a state, not a return value.** `relay.run()` is the unattended form and every
pause point is terminal for it. `relay.start()` returns a handle whose pauses *suspend* the
loop holding everything it had, because restarting a run from the goal is not resuming —
it replays work and hands consumed state to participants that have moved past it.

Rotation is safe at exactly that suspended point and nowhere else: no turn is in flight, so
replacing the implementer cannot race a send.

**A console outlives its run, wherever its input comes from.** At a terminal that was always
so: participants stay alive between tasks, so the next instruction does not pay for a fresh
pair of sessions or lose what the first pair had in context. A console driven from a stream
used to end with its first run instead (#472), on the reading that a script has no way to say
"I am finished" except by closing its input, so waiting for that after the work was done would
hang every caller that never closed it. The first half is true, and it is an argument for
waiting rather than against it: closing the input is a perfectly good way to say "finished".
The callers that would hang were the test suite and nothing else, and every one of them can
close its stream. Meanwhile the arrangement the docs recommend for an agent operator, a fifo
with its write end held open, got one task per session, and `/abort`'s promise to "stay here
for the next one" was false on exactly the path agents use.

So EOF decides, and the session never has to guess in advance whether its input can still
deliver. When EOF arrives, either a run is in flight, which is #191's case: the run is torn
down and recorded as `control_channel_closed`, because no further command can reach it. Or
none is, and the session ends with the last run's own outcome. No `fstat`, no fifo-versus-pipe
test and no opt-in flag: an operator holding the write end open has already said they mean to
keep talking. The cost lands on the operator's script, which now ends the session itself, by
closing the fifo or sending `/exit`, instead of waiting for an exit that no longer comes.

**Rotation is a transaction.** Quiesce the old implementer → the advisor authors the
narrative handoff → the orchestrator captures the checkable record (HEAD, file digests,
verification exit codes) → the replacement *demonstrates* it can reproduce that record →
only then is the original terminated. On any failure the original is unquiesced and the
work is not stranded between two sessions.

Two things are deliberately not trusted. The advisor cannot see files or tests, so it
writes the narrative and never the record. The replacement's report that the checks pass is
a claim about facts the arbiter owns, so it is compared against an independent run — and a
replacement reporting a *mismatch* has performed a successful transfer. The failure being
caught is one that reports agreement it never observed.

Rotation verifies **continuity, not health**: a check failing identically before and after
is a reproduced state, and refusing over it would strand exactly the session that most
needs replacing.

**A seat outlives its sessions; a session's numbers do not.** Event numbers restart with each
session, and turn keys may repeat. The seat's history joins every session it has held, for anyone
reading back. Whatever asks a live question by number or key asks the session that said it: which
verdict was withdrawn, whether a turn is still open, whether the operator already chose to wait.

**Degradation is mechanical; the complaint is a claim.** Compaction is observable and
already parsed. An implementer asking for a fresh session may be reporting exhaustion or
reflexing, so the complaint is checked against the signal rather than believed or
overridden. Compaction alone is sufficient — a model may compact without noticing.

And the response is not automatic. `compaction → rotation candidate` is the default: the run
pauses and the human decides. Defaulting to automatic rotation would encode *"compaction
predicts degradation"* as settled on the strength of evidence that only shows *"rotation
works"* — two different claims, and only the second has evidence. See
[`spikes/experiments/03-compaction-degradation.md`](../spikes/experiments/03-compaction-degradation.md).

**A terminal event is never bare.** `Stop` proves normal completion and nothing else.
Every terminal statement carries an outcome, a confidence grade (`proven` / `inferred` /
`assumed` / `uncertain`) and a provenance chain, so downstream code cannot quietly upgrade
an inference into a fact. Three statements that are easy to collapse are kept apart:

- `in_progress` — no terminal evidence exists
- `unknown_abnormal_end` — evidence the turn ended, but not why
- `cancelled` — cancellation is known, because we mediated the input that caused it

A watchdog therefore never returns `cancelled`. Silence supports only the first.

**A revision means the claim changed.** Evidence keeps arriving after a turn has ended, and most of
it agrees: closing a session reads the transcript record of every turn a hook already ended. That
evidence goes into the verdict `snapshot()` returns, and so into the run report, but it withdraws
nothing. An ending is withdrawn and replaced when its outcome, confidence or model refusal changes,
or when it was reported with the transport still open and the transport has since closed. Closed
means a send is allowed again. After a cancellation it does not mean the child confirmed stopping.

**Never parse the screen.** Both CLIs render inline with cursor-addressed redraws, so
accumulated stdout contains every intermediate frame with no way to tell which was final.
Screen bytes prove a child is alive and help a human debug. Nothing else.

**`events()` and `snapshot()` are separate** because transcripts are not append-only.
Compaction rewrites history, so a live stream is provisional and may withdraw what it
already said; the snapshot is rebuilt from what the transcript currently says and is
always authoritative. A consumer folding the event stream must converge with the
snapshot — asserted live after every flow, which is how two real bugs were caught.

**Adapters are allowed to differ, and the contract records how.** They disagree on
readiness, correlation key, transcript structure and cancellation observability:

| | Claude Code 2.1.222 | Codex 0.146.0 |
|---|---|---|
| readiness | `SessionStart` at boot, blocks first turn | no hook until the first turn; the composer holding the cursor (0.180.0) |
| correlation | `prompt_id` | `turn_id` |
| completion | `Stop` | `Stop` **and** `task_complete` |
| cancellation | nothing recorded, anywhere | `turn_aborted` with a reason |
| `Stop` on cancellation | no | no |

**A Codex seat starts on a screen, so a redrawn screen can refuse it (#606).** Codex reports no
hook until the first turn, so its adapter reads the terminal: a recognised composer is accepted, a
recognised menu or sign-in is refused at once, and anything else is unknown. Unknown is refused
after 15 s without change, or accepted then under `--assume-codex-composer`. That flag is the
operator's statement about a screen Conclave cannot identify. It does not reach one Conclave can, and
an unfamiliar menu is not one Conclave can, which is why the operator has to look first.

Measured 2027-01-01 from spawn to a focused composer, 0.180.0, five starts each way, with a dummy key
and a loopback provider in temporary homes:

| | ms |
|---|---|
| idle | 407, 320, 318, 334, 324 |
| ten CPU workers | 356, 356, 422, 327, 343 |

These are lower bounds. A real login adds network time and account screens before the composer, and
none was used. So the 15 s is a margin, over 35 times the slowest start, and not a measured limit:
on an unknown screen, waiting too long costs seconds and answering too early types into it. Spinners,
trailing dots, clocks and elapsed times do not count as change, or an animated screen would never be
still. Words, counts, percentages and rows moving do, and restart the 15 s. The ready deadline never
shortens it.

Two older releases, installed from npm with `--ignore-scripts`, draw the composer without the box and
were refused before this. 0.153.4 also shows a composer briefly and then replaces it with a model
migration menu. 0.170.0 redrew its footer 3.046 s after spawn, having been still since 0.390 s, so a
short quiet spell does not show that Codex has finished drawing. Both are recorded in
`spikes/pty/fixtures`. The other menu layouts the tests use were constructed and not recorded.

Signed out, 0.180.0 is refused in 0.97 s, with the flag (0.975 s) or without it (0.966 s), if its
hooks are already trusted. If they are not, a separate hook-trust step runs first, and the same
refusals took 69.36 s and 69.31 s (#626).

Claude Code does not share the problem. Its readiness is the `SessionStart` hook, so a redrawn
composer cannot refuse it and the flag means nothing to it. It does share the slow refusal: from
reading the code, onboarding that holds `SessionStart` back can use the whole ready window (#627).

**Claims are graded, not asserted.** The conformance suite grades every outcome per
adapter as `observed` / `observed_historically` / `inferred_from_documented_event` /
`reasoned_but_unverified` / `unsupported`, and *fails* a claim of `observed` with no
fixture — or one whose only fixture came from an older CLI version. Finding evidence
produces a recommendation, never an automatic upgrade.

---

---

---

## A seat is a terminal session, and that turns out to buy more than fidelity

The PTY adapters exist because hooks and transcripts are what a real session emits, and driving
one through a pseudo-terminal was the honest way to observe a turn rather than infer it. That was
the whole reason. A consequence showed up later that was not designed for.

**Some capabilities are gated on a session being interactive, not on permissions or
configuration.** Measured on Claude Code: a `claude -p` session lists 41 tools and `Artifact` is
not among them; an interactive session in a terminal has it. The split is print mode versus a real
session, and nothing an operator can pass to the headless form closes it.

A conclave seat is `claude` running interactively under a pty. So it sits on the interactive side
of that line — which matters most exactly where no terminal exists. A CI job has no TTY, so
headless is normally the only option and anything gated this way is simply unavailable there.
Driving a real session under a pty is the one route that keeps it.

That reframes what the CI-facing work is for. Making conclave usable from a GitHub Actions runner
is not a second use case competing with the primary one; it is the only way to get a
terminal-grade session into an environment that has no terminal. Issues that block it — an
environment sanitiser stripping the token a seat authenticates with, a readiness window too short
for a cold runner — are blocking a capability with no alternative, rather than an inconvenience
with a workaround.

**What is measured and what is not.** The tool list on both sides of the split is measured. That a
conclave seat inherits the interactive side follows from it being an interactive session rather
than from a test — nothing here yet asserts it, and the general claim is about the
interactive/print boundary rather than about conclave specifically. A test that drives a seat and
reads back its own tool list would close that, and until one exists this paragraph is the honest
extent of it.

## What works

- Four CLIs under one `AgentSession` contract. Claude Code and Codex have eight live
  acceptance flows each; OpenCode and Kimi are graded against recorded runs.
- A two-party relay: prose only in both directions, a ranked committee, and human asides
  addressed to one participant with an audit trail of who was excluded.
- Pauses as decision points — rotation candidate, advisor escalation, authority conflict,
  and an implementer question that would change the build — resolved from the console or from
  `RunHandle`.
- A pause you schedule rather than one the run raises. `--checkpoint "<milestone>"`, or
  `/checkpoint` mid-run, names a place you want to look; the advisor is briefed to report
  reaching it in ordinary prose, and the run stops there. Every other pause is the
  orchestrator noticing something wrong. This one is you saying in advance where the
  interesting moment is, which is a thing an operator wants far more often than a thing
  going wrong.
  It fails closed, and that is the whole of what makes it worth having. While a checkpoint is
  armed the advisor's `DONE` does not end the run: it is refused, and the advisor is told why
  and asked again. A run that could finish before the checkpoint fired would be a checkpoint
  that silently was not there — and its record would be indistinguishable from a run whose
  milestone was genuinely reached and released. For the same reason, a run that ends by any
  route with the checkpoint still armed says so in its own outcome, so a missing signal is
  never an absence you have to notice. One shot: continuing past the pause spends it, aborting
  there does not, because ending a run is not the same decision as accepting the milestone.
  The signal is a reply beginning `MILESTONE:`, which is prose — so every adapter supports it,
  where a slash command would have been armable on every run and reportable on only one CLI.
  Console only: `relay` ends the run at every pause, so a checkpoint there would stop the run
  it was meant to interrupt with nobody able to release it.
- Rotation as a transaction: quiesce the old implementer, the advisor authors a handoff,
  the replacement reproduces the verification, and it rolls back if it cannot. Both
  branches proven live, rollback included.
- Subagents, which both participants may use as they judge. A subagent that modifies
  anything works in its own git worktree.
- Concurrent implementers. Seats run at the same time, each in its own worktree, dispatched
  by a task queue rather than by rounds — so a seat that finishes in four minutes does not
  wait for one taking forty. Completed work merges into the integration tree; a conflict
  becomes a repair task on the seat that produced it rather than a question for you, and
  that seat's work stays on its own branch throughout.
- Checks against the *integration* tree, not only per seat. Two seats can produce work that
  merges without conflict and fails together — one moves lines the other's new test cited.
  A failure after a mid-run merge is a repair task naming both contributing tasks; after the
  final merge it is a reported outcome, because no seat is left to fix it.
- Seat-local rotation. A degraded seat is replaced without disturbing the others, verified
  in its own worktree, and an acceptance failure with no observable output at all stops
  retrying rather than rolling back repeatedly.
- A reviewer seat, opt-in with `--reviewer`. Rank implementer, so its rejection creates work
  rather than authority. It reads the diff and the tree, never the producing seat's summary.
- The advisor can tell you something without stopping the run. A line beginning `NOTE:` is
  recorded for you and withheld from the implementer, while the rest of the reply is still
  the instruction. `ESCALATE` remains for when it actually needs an answer before continuing.
- Subagent work is named rather than shown as a raw tool call, and the run records whether
  delegation happened without any worktree being created — the shape a violation of the
  worktree rule takes. It is reported, never enforced: the repository cannot tell a
  subagent's write from its parent's.
- A seat that is not supposed to write, writing. Roles declare `mutatesWorkspace`, and it was
  a declaration nothing ever looked at; the per-turn tree diff already taken for a lost report
  is the same diff that notices. When paths appear during the turn of a seat whose role declares
  it does not write — an advisor or a reviewer, or any role a project defines that way — the run
  says so and carries on. What a role declares is read from the registry that seats it, not from
  a list of built-ins, so a role a project registers is checked exactly as a built-in one is.
  Reported, never enforced, on the same terms as the worktree rule above — on a shared root the
  diff cannot name who wrote a file, and it can only see paths that BECAME dirty, so its
  silence is not a clean bill of health. The run
  report omits the key entirely when nothing was observed rather than reporting an empty array,
  because an empty array would claim a search this instrument cannot perform.
- Unresolved items carried into the summary. A participant ending a report with a line
  beginning `FLAG:` has it lifted verbatim into the final lines, so a run that completed
  while something stayed unchecked does not read as unqualified success.
- Build-changing scope questions paused for a human answer. A line beginning `UNANSWERED:`
  in an implementer report means it had to choose a build-changing direction without an
  answer; the run pauses until the human settles it, while choices about how to build remain
  the implementer’s. It is distinct from `FLAG:`, which only qualifies the result.
- Outcomes graded by evidence, and the four agents do not offer the same evidence. `Stop`
  proves normal completion on Claude Code and Kimi, `step_finish reason=stop` on OpenCode,
  `task_complete` on Codex; anything weaker is labelled as what it is. A run exiting 0 is
  not evidence a turn finished, and is not treated as any. `npm run conformance` prints
  each agent's claims with what backs them.
- Reasoning kept out of the conversation. It counts as a seat working, and its text is never
  shown, recorded or routed. Claude Code marks it in the transcript. OpenCode streams it in
  events identical to a reply's, and only the type of the part each belongs to tells them
  apart, so text whose part has not been identified is held, within a limit, rather than shown
  on a guess. If it never is, it is withheld and the operator is told so, without quoting it.
- One seat receives the other's closing message, not its narration. Remarks made before a tool call
  go to the operator: they are on the console, in the session record and in `conclave events`. An
  OpenCode seat follows this since #612. Until then the other seat was sent everything it had said,
  cut wherever the stream was flushed and marked as reconstructed. What a turn had said when it
  timed out, was cancelled or failed is not a closing message, and is still marked as narration.

`--operator agent` tells the advisor a machine is answering escalations: ask readily, but
about premises and unobservable criteria rather than permission — and treat the answer as an
opinion with authority over the goal, not as independent confirmation. It is declared rather
than detected, because an agent and a human at a terminal are indistinguishable from inside
the relay.

The goal is linted before anything starts — an ask with nothing observable in it cannot be
graded better than `reasoned_but_unverified` however well the work goes, and a goal is the
last artefact you can fix for free. Warnings by default; `--strict-goal` refuses.

So is the seating. A seat whose CLI is not installed, or which names a model its CLI does not
have, is refused before anything is spawned, registered or written — not twelve minutes later
as a watchdog, and not on the first turn as an abnormal exit. Only the agents this run seats
are checked.

`--dry-run` resolves configuration, checks and arguments and starts nothing. It is on both
commands and prints the same plan line for line; on the console it stops above the session
lock, so it registers no hooks, writes no permission mode, takes no lock and creates no
participant, and it says the goal would be asked for when you gave it none. It is refused
together with `--bypass` there, because applying that would leave a permission mode written by
an invocation that started nothing and skipping it would print launch arguments the real run
would not use. `relay` refuses to run outside a git repository unless you pass `--force` —
attribution and rotation both diff the tree, so neither means anything without one.

`--rounds` bounds how many times the advisor gets to steer — one pass of the loop is one
advisor turn — and it is the only bound a run has unless you set another. Four ceilings are
separate from it, and all four stop a run that is still going and exit non-zero, because a
silent stop is indistinguishable from a run that simply finished:

| ceiling | bounds |
|---|---|
| `--max-turns` | advisor turns, whatever they cost |
| `--max-minutes` | time the run spends WORKING |
| `--max-queue-depth` | messages waiting to be delivered |
| `--max-concurrent-seats` | seats working at once |

Passing `--max-turns` when you meant `--rounds` is accepted and bounds something else, so
every launch prints what each ceiling is set to and `status --json` carries them. That is the
whole reason they are printed: two of these are easy to confuse with `--rounds`, and a run
bounded by something other than what you typed looks identical from outside to one that was
not bounded at all.

`--max-minutes` counts the time the run is WORKING: time suspended at a pause, waiting on an
operator who may be asleep, is not charged to it. A ceiling exists to stop a run that has gone
wrong, and a run interrupted overnight has not gone wrong.

A ceiling bounds the RUN; a deadline bounds a TURN. `--turn-timeout` is how long a seat's turn
may take before the adapter grades it `timed_out`, and `--silence-timeout` is how long it may
go without saying anything at all. The second is the one that matters for a child that stopped
working: a stalled turn stops writing its transcript long before it stops being late, so the
silence clock reaches it in minutes where the absolute one would take the better part of an
hour. Both are resolved once and printed in the launch banner, the run report and
`status --json`, so a run that ended at a deadline can say which deadline.

`--check-timeout` bounds neither: it is how long one check COMMAND may run, at rotation and
against the merged tree alike. It has a default, 600 seconds, because a hung check must not hang
the run. It is a flag because that default is a guess about somebody else's test suite: this
project's own was measured at 685 seconds, so a multi-seat run here ended `integration_failed`
on a tree that passed (#448). Raising the default would only move the guess, and lengthen the
wait on a genuine hang for every project whose suite is quick. One value covers every check in
the run, and it is per command rather than a total, so adding a second check does not shorten
the first. An unusable value is refused at launch, because `0` would mean no limit at all and
anything else would surface only once there was work waiting to be verified. The limit is printed
at launch whether or not it was set, because the run that needs the flag is the one whose
operator did not know there was a limit. The process that enforces the limit is bounded as well,
so a check whose runner stalls ends `runner_stalled` instead of holding the run (#587).

Three more flags exist for reproducing a fault rather than for ordinary use. `--settle` widens
how long a turn's transcript is given to catch up with the hook that ended it, and `--salvage`
how much longer an empty report buys before it is treated as lost — the transcript lags a long
turn the same way whoever is watching does. `--record` tees the rendered bytes to a file, so a
display fault can be read in the bytes rather than guessed at from a screenshot.

Every message is recorded to `.conclave/runs/` as it happens, and `--resume <log>` replays it
into both seats. `relay` ends at every pause point by design, so the normal way a long run
stops is with work still in flight — resuming continues it rather than having you transcribe
what was established into a new goal, where anything you miss is silently re-derived or
silently lost.

`conclave relay --json` prints the run as a structured record rather than prose: the outcome,
each turn's verdict with the confidence and provenance behind it, the rotation counters, and
anything a participant flagged as unresolved. Every human-facing line moves to stderr, so
stdout parses in full. That is the interface an agent driving Conclave needs — confirming a
run should not mean grepping a transcript.

### Notify is experimental and opt-in

The tension first, because the gate partly reverses recent work. #351 made the choice of
transport honest: there is no default, so an agent can no longer reach test plumbing without
meaning to. #353 made that choice configurable, so it is written down once rather than on every
call. Both fixed real defects in how notify fails, and neither is wasted. But neither makes the
channel dependable. The one transport that reaches a person still needs a paired device, a
running broker with machine-global state, and a protocol owned by a third-party app that can
change without notice. So the gate is "we learned more since", not the next step of a plan those
fixes were part of.

The gate covers `tell` and `ask` only, because they are the verbs that reach a person, and they
are what an agent plans around. An agent that reads that a channel exists will plan on it, so the
thing to stop is planning on a channel nobody switched on. The refusal says what notify is, that
it is off in this project, and the JSON that switches it on, and it is a different sentence from
the one an opted-in project with no transport gets. If the opt-in failed as "no transport", the
fix it suggested would be to name one, that would hit the gate again, and the operator would be
back to finding out at the moment of need, which is exactly the #351 failure.

`broker`, `log` and `vetoes` stay ungated because they are diagnostics and history, not ways of
sending. `broker status` is what someone uses to find out why notify does not work, and gating
the tool that tells you what is wrong is its own trap. `broker stop` has to be able to put down a
broker started before a project opted out. `log` and `vetoes` read what already happened: a
project that stops using notify still has its record and any late answers to account for.

### One device, many runs

A pair of glasses is one device on one address, and a run is not. Several runs on one machine,
each an operating agent, each needing the human at different moments, all have to reach the same
port — and the process that holds it cannot be any of them, because it has to outlive whichever
finishes first. So the port is held by a broker: one process, started by the first run that needs
it, found by the rest, and gone when it is no longer needed.

What the device test removed from that design is most of it. The protocol routes every answer by
the session it names, and a session is a run, so the broker has nothing to discover and nothing
to look up: a run **connects** to the broker's socket and writes what it is — id, goal, working
directory, last activity — and that connection *is* its registration. There is no registry file
to go stale, no naming convention for a second run to collide with, and no liveness check to
write, because a run that dies takes its socket with it and leaves the list the moment the kernel
notices. The broker holds a promise per outstanding question, resolved by the answer that names
its run, and writes the answer to the socket that asked. That is the whole of it.

The one judgement in it is how long the broker stays after the last run lets go. Zero would make
it pointless — `conclave notify ask` lives exactly as long as its question, and a broker that
died with it would be rebound by the next question a second later, dropping the device's
connection between the two, which is exactly the "working answer that looks like a failure" the
lifetime work had just removed. Forever would be a daemon nobody asked for, holding a port they
may want back. Sixty seconds bridges consecutive questions from one run, and one run finishing
as another starts, while bounding how long an unattended broker holds the port; and because it is
a judgement, `CONCLAVE_EVEN_LINGER_MS` moves it. Nothing about this is quiet: the run that starts
the broker prints what it started and how to stop it, and `conclave notify broker status` reads
the same facts back from the broker itself rather than from anything written down.

One more interval sits at the other end of a run's life. The confirmation the bridge echoes after
an answer never reached the operator, and the surface was blamed for it — wrongly, as an
experiment showed: it displays notifications fine. What was happening was a race. A write
settling means the kernel has the bytes, not that the app has drawn them, and the run let go of
its socket — and with it the device's stream — the instant it had its answer. So an answered run
prints its answer and then holds the socket for 300 ms before letting go: several render frames
plus scheduling margin, below what reads as a slow command, and it delays the exit rather than
the answer. It is deliberately conditional — a `tell` closes at once, and nothing in the broker
or the bridge waits — because it exists for a teardown that would otherwise race the render, and
a stream that is not closing has nothing to race.

The third interval was found once the second worked. With the confirmation landing, the operator
answered, read `Received`, and watched the thread vanish from the list: the session had been the
socket, and the socket was gone. The app reconnects to the stream it was holding, gets 404, and
falls back to a list the thread is no longer on. So the run leaving and the session closing are
now two events thirty seconds apart: the session stays on the bridge, buffer and all, listed as
`idle` — the run's last word about itself minus a status it is no longer there to have — and a
reconnect inside that window gets its stream and its replay. It is not the confirmation grace,
which is a transmission margin measured in render frames that holds every *run* open, and it is
not the broker linger, which holds the *port* for the next invocation; it is how long a finished
thread is worth a line on a display that shows a few. A retained session is not a run: it does
not hold the broker up, and only a broker shutting down closes it at once. A run that leaves
with a question still outstanding is retained like any other: its question is settled `skip` on
the bridge — the run's end of it went with the socket, and a session must not read `awaiting`
for a run that is not there — and the thread stays, question frame included, so what the
operator was looking at does not vanish because the run did. `CONCLAVE_EVEN_SESSION_LINGER_MS`
moves it, and zero is the old behaviour.

### When saying the label is choosing it

The glasses do not render options. Three frame shapes were tried, then the vendor's own harness
emitting its own native frame, and none produced a tappable choice; so on that surface every
answer is text, and a dozen device tests went by with `--options` offered and never once
presented. The inbound design's rule is that prose is a message and only a tap is an action,
and the rule exists for a reason — a transcription of "continue, force it" must not become
`/continue force`. Reading "Merge / Hold" and saying "merge" is not that case. The operator was
shown a choice and named one side of it; calling that a message loses the choice they evidently
made, and the record would show a question asked and never answered.

So the broker resolves it, and the resolution is narrow by construction: the whole label and
nothing more, trimmed and compared without case, matching exactly one option. "Merge it" is a
message; "go" against two options both shown as `Go` is a message; only the label itself is the
option. It is the broker's to do and not a transport's, because a transport that maps labels in
memory forgets them the moment its process ends — which is every `conclave notify vetoes`,
since the late-answer check is its own invocation and never saw the `tell`. The record is the
only witness to what was shown, so it now keeps the labels beside the ids, and a veto typed as
the label attaches to its decision from the record alone. And because this is a step from prose
to selection, it stays visible: a resolved label keeps the text beside the id, a tap has the id
alone, and six months later the log can still say which happened.

Two smaller things fell out of the same finding. A transport now declares whether it can show a
choice at all, next to how many characters it can show and whether anything can come back — so
`notify` knows rather than every caller assuming, which is how a dozen tests went by unnoticed.
And for a surface that cannot, the broker folds the labels into the headline, `Merge? — Yes /
No`, so the operator is told what they are choosing between; the question is kept whole and the
choices are cut to whatever room remains, because a question with its choices cut is still a
question and choices with their question cut are not. The structured options travel regardless,
since an answer is routed by them.

---

## How this was built

Empirically, and the record is deliberately unflattering. Every design claim traces to a
fixture, and where a fixture contradicted the design the design changed. A few examples,
all documented in the FINDINGS files and commit messages:

- The brief asserted both CLIs use the alternate screen buffer. Neither does — which
  strengthened the "never parse the screen" conclusion by a different route.
- Spawning an agent from inside an agent session leaks `CLAUDE_CODE_CHILD_SESSION`, and
  Claude Code then writes **no transcript at all**. Silent data loss that would have
  surfaced much later as a phantom parser bug.
- Two spike checks passed against the TUI echoing the harness's own typed input. Both
  were false positives; prompts now ask for a token the model must *compute*.
- `PermissionRequest` fires when the dialog **opens**, so inferring refusal from "no
  `Stop` yet" closed turns while the user was still being asked.
- Abandonment emitted a verdict the tracker never held, so `events()` and `snapshot()`
  disagreed. Caught by the convergence assertion, on the adapter that had one.
- The orchestrator ran `git add -A` during a live relay and swept ~600 lines of a
  participant's work into an unrelated commit. The rule that followed is now *enforced*
  rather than written down, because a rule that lives only in prose is one the person who
  wrote it breaks.

The first live runs of the relay found four more, none of which the offline suite could
see. The pattern is worth stating: **every one was a case where the code did something
defensible in isolation and wrong in context.**

- The advisor's `DONE` returned immediately, discarding any queued human message — so the
  advisor could end a session out from under a human instruction that had never been
  delivered. The brief's own §7a says the human outranks that.
- `close('abandoned')` recorded that observation was lost and walked away *without
  terminating the child*. The epistemic caution was about the turns; the code applied it to
  cleanup, and a rolled-back replacement outlived its test by 26 minutes. The OpenCode adapter,
  written later, made the same mistake (#607). Both modes of close now stop the turn and then the
  server. Stopping the turn matters because a tool runs in a process group of its own and outlives
  the server, so OpenCode is asked to end it first (#629). Two things can still be left running: the
  tool of a server that is stuck and never answers, and a process that detached itself. Conclave
  does not search for either, because that is how the wrong process gets killed.
- A replacement reported `...before doing any work.CHECK 1: exit 0` and was told it had
  reported nothing, because the parser required a line start. A newline the model does not
  control decided that a correct answer was no answer.
- A run that paused with nobody listening hung until a harness timeout filed an
  orchestration deadlock as an agent turn overrunning — both agents idle, nothing
  scheduled. `result()` now rejects when a pause arrives with no watcher: not a timeout,
  but the observation that the promise provably cannot settle.

Diagnosing that last one took three wrong readings first — a process table grepped with a
pattern that could not match, an inspector probe that silently loaded a second copy of the
module graph, and reporter output invisible because a buffered pipe cannot flush while the
process it reads from cannot exit. Each made the system look broken in a way it was not.
The rule that survived: correlate process, filesystem and phase before diagnosing, and
validate a probe against something that must be true before trusting what it says is absent.

Requirements and design direction throughout came from the human; the implementation and
the empirical work were done by Claude (Opus 5) in Claude Code.
