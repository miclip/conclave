---
name: conclave
description: Drive a conclave run as the operator - start it, read what it is doing, answer the decisions it raises, and act on how it ended. Use when running or supervising conclave sessions, or when a conclave run has paused, refused to start, or ended non-zero.
---

# Operating conclave

Conclave runs two or more agent sessions against one goal: an **advisor** that holds the thread and **implementer** seats that do the work, optionally a **reviewer**. You are the operator. Your job is to start it, answer what it asks, and act on how it ended.

Everything here is about judgement. `conclave --help` and `/help` inside the console carry the full syntax; reach for them when you need a flag, not to decide what to do.

## Starting a run

```
conclave session "<goal>" --implementers "claude, claude"
```

`session` keeps a pause open and waits for you. `relay` returns an outcome and ends at the first pause point, so a pause has nowhere to suspend to — **use `session` unless you specifically want a run that cannot be resumed.**

**A session outlives its run.** Driven from a fifo, it does what it does at a terminal: when a run ends it waits for the next goal, with the same participants, and the process does not exit. `conclave status` reads `starting`, with the finished run's `outcome`. Write the next goal into the fifo for another run, or end the session yourself: close the fifo (kill the holder) or write `/exit`. Waiting for the process to exit, or for `state` to read `ended`, waits forever until you do. Closing the fifo while a run is still going is different: that run is torn down as `control_channel_closed`.

`--dry-run` prints the plan and starts nothing. It is the answer to "is this invocation what I meant", and it costs a moment.

**Ceilings put the intended shape of the run into the record.** `--rounds 6` is a claim about the work, not a budget: a run that hits a ceiling ends loudly and non-zero, so a stop is never mistaken for a finish. Set them because you have a view about how long the work should take. Absent means no limit, which is a real and sometimes correct choice.

## Stopping where you want to look

A pause is normally the run telling you something went wrong. A **checkpoint** is the other
direction: you say in advance where the interesting moment is, and the run stops there.

```
conclave session "<goal>" --checkpoint "the parser lands and its tests pass"
/checkpoint the parser lands and its tests pass
```

The flag arms the first run; `/checkpoint` arms one on a run already going, and works over the
open control channel exactly as `/continue` does — write the line into the fifo. **It needs a
milestone and a run**: an empty value is refused rather than treated as clearing one, and with no
run started there is no advisor turn to carry the notice, so that is refused too and points you
at the flag.

**Reach for one when the risk is finishing too early, not when something is going wrong.** The
advisor decides when the work is done, and it decides from what the implementers report. A
checkpoint is how you say *"before you call this finished, stop and let me see the tree"* — after
the schema change lands, before the migration runs, once the parser passes but before it is
wired up.

**The advisor signals with ordinary prose**, a whole reply reading `MILESTONE: <what it is
reporting>`. That is deliberate and it is why this works on every adapter: a slash command is a
Claude Code affordance typed into one seat, so a checkpoint expressed that way would be armable
on every run and reportable on only some of them. Nothing is dispatched on that turn.

**While a checkpoint is armed the advisor's `DONE` does not end the run.** It is refused, the
advisor is told why, and it is asked again. That is the whole value: a run that could finish
before the checkpoint fired would be a checkpoint that silently was not there, and its record
would read exactly like a run whose milestone was genuinely reached.

**One shot.** Answering the pause spends it — `/continue` or a plain message alike, since a plain
message at a pause resumes — and the run carries on with nothing armed. `>both <message>` leaves a
note without spending it.
`/abort` there does not spend it — ending a run is not the same decision as accepting the
milestone. Arming a second checkpoint replaces the first and says which it replaced; if you arm
one while another is paused, continuing answers the one you were shown and the new one stays
armed for the next phase.

`--checkpoint` is on `session` only. `relay` ends the run at every pause, so a checkpoint there
would stop the run it was meant to interrupt with nobody able to release it.

### What `status --json` says about it

The `checkpoint` block is the **currently live** checkpoint, and it is absent entirely on a run
that armed none. `state` is the whole reading:

- `armed` — you asked; nothing has answered. The run cannot end on `DONE` yet
- `signalled` — the **advisor** judged the milestone reached and said so. The pause is in front
  of you and `signalledAt` says when. This is not acceptance
- `continued` — **you** looked and let the run go on. `continuedAt` says when, and `signalledAt`
  is still there, so the record keeps saying who judged what

A run that ends with `state: armed` — nothing ever signalled — also says so in its own
`outcome.detail`: *"the operator's checkpoint was NOT reached"*. A run that ends after a signal
makes no such claim, because the milestone did arrive and you chose to stop rather than accept
it. **So a missing signal is never something you have to notice by its absence**, on any ending:
`done`, a ceiling, an abort or a teardown.

`generation` numbers the armings within the run, and the `operator_checkpoint` pause carries
`checkpoint: {generation, milestone}` of its own. After a re-arm those two deliberately differ —
the pause is about the one you were shown, the block is about the one now live.

`checkpointHistory` holds the older generations, oldest first, and says what became of each. It is
absent until one checkpoint has succeeded another. Its states read as above: an `armed` one has
neither stamp, a `signalled` one has `signalledAt`, and only a `continued` one has `continuedAt`
as well. An entry can still change: if you arm B while A's pause is open, the `/continue` that
answers A marks A's entry `continued` and leaves B armed. To ask whether a milestone was ever reached, read both: `checkpoint` alone answers only
for the latest.

## Reading a run without scraping the console

```
conclave status --json
conclave events --follow
```

`status` answers what it is doing now: seats, what each is working on, the current pause with its evidence, per-turn verdicts. `events --follow` is the same run as NDJSON and **wakes you at a decision point instead of making you poll** — prefer it to a loop around `status`.

Two fields, and they are not the same question:

- `state` is what the session last said about itself
- `alive` is whether its process exists

`state: running` with `alive: false` is a crashed run, not a busy one. The record names that pair `abandoned`. A liveness question is answered by `alive`, never by `state`.

## Answering a pause

At a pause, **a plain message is the answer** — you do not need a command. The run resumes on it.

```
/continue                    resume with nothing further to say
/continue <text>             resume, and say that
/continue force              resume even though a child reads mid-turn
```

`force` is the whole word and nothing after it; anything else is a message rather than an override.

For a multi-line answer, open a block **on its own line**. A command cannot open one:

```
<<EOF
first line

third line
EOF
```

Everything up to a line reading exactly `EOF` is one message, blank lines and all. Any word works as the tag. `>implementer <<EOF` sends the block to one seat.

## Reaching a human when you are the operator

When a run is `--operator agent`, **you** are the operator, and the seats escalate to you. What
you do not get by default is a way to reach the person whose project this is — so a question only
they can answer has nowhere to go, and the run stalls on it or the seat gives up and flags it.

**Assume you have no human channel.** `conclave notify` is EXPERIMENTAL and off unless the
project has opted in, and in most projects it has not. Do not plan a run around reaching a person
until you have checked the three things below. An operator that plans around a channel it has not
checked finds out it never had one at the moment it has a question, which in an unattended run is
also when nobody is there to answer.

Check these before you plan, in this order:

1. **The project has opted in.** `.conclave/config.json` has `"experimental": true` under
   `notify`, as in `{"notify":{"experimental":true,"transport":"even-realities"}}`. Without
   it, `tell` and `ask` refuse with "notify is EXPERIMENTAL and is not enabled in this
   project". Turning it on is the project owner's decision; do not turn it on yourself.
2. **A transport that reaches a person is named**, in that file or with `--transport`.
   `even-realities` is the only one. `fake` is test plumbing: it accepts a question and answers
   nothing. An opted-in project that names no transport gets a different refusal, "notify needs
   --transport", which has a different fix.
3. **The broker is up and the device can reach it.** `conclave notify broker status` answers
   whether or not the project has opted in. It prints the broker's pid and the device address,
   and says so if that address is loopback, which the glasses cannot reach. The broker speaks a
   protocol owned by a third-party app that may change without notice. Whether a device is
   actually paired is not something conclave can see.

Only when all three hold is a probe worth sending: `conclave notify tell "probe" --transport
even-realities --run <id>` at the START of a run is what shows the device is really there. Once
it has worked, these are the commands:

```
conclave notify tell "<headline>" --transport <name>     say something; expect no answer
conclave notify ask  "<headline>" --transport <name> --options a:Yes,b:No
                                                         ask, and wait for one of those
conclave notify vetoes                                   collect answers that arrived late
conclave notify log                                      what was asked, answered, and by whom
```

`log` and `vetoes` read what already happened and work without the opt-in too.

If any check fails, that is not a blocker. It means an escalation stops at you, and the run
should be driven on your own judgement rather than waiting for an answer nobody will send.

**Conclave never sends these for you.** It does not turn pauses into messages, deliberately: you
have the context that decides whether a human is needed, and it does not. The cost of that design
is that an unasked question is simply never asked.

**Ask for the things an outside view settles**, which is the same rule the seats are given for
escalating to you: a premise in the goal that looks wrong, acceptance criteria you cannot make
observable, a choice between two defensible designs where intent decides. Not permission, and not
progress.

**What travels is deliberately thin.** An allow-list decides which fields reach a transport at
all, and the headline is cut to what the surface can show — no file contents, no diffs, no tool
output. Write the headline as a POINTER: enough to decide whether to look, not a summary someone
might approve on instead of looking.

**An answer is not an instruction.** An option you did not offer is refused rather than passed
through, and free text comes back as a MESSAGE — so "continue, force it" said out loud reaches
you as words, never as `/continue force`. The one thing conclave will resolve for you is text
that IS an offered label — the whole label, trimmed, case-insensitively, matching exactly one
option — because a surface that cannot show buttons leaves the operator to say the label. That
answer has both `option` and `text`; a tap has `option` alone; anything else has `text` alone,
and "merge it" or a label two options share is anything else. The log records who answered and
through which transport, and a human answer and an agent's are distinguishable in it afterwards.

A transport that cannot show a choice — the glasses render the question and nothing else —
declares it, and the labels are folded into the headline for it (`Merge? — Yes / No`), cut
before the question is. Nothing to do on your side; keep the labels short.

## Restricting a message, and the pause it can raise

`>advisor <text>` deliberately withholds that message from the other seats, and the record keeps saying so — `/audit` answers who was informed and who was excluded.

If a later instruction touches what a withheld message covered, the run raises an **`authority_conflict`** pause. It stops only the workstream carrying that instruction, and it is yours to answer rather than the advisor's — by construction, since the advisor is the seat the message was kept from.

**The repair the pause is asking for is to hand the withheld message over in full** to the seat that never saw it. Do that and the record moves: the conflict cites that message only against seats it is *still* withheld from. The routing log is unchanged — what happened at the original message still happened — so an audit answers the same historical question it always did.

Restrict a message when the reason to restrict it is real. Broadcasting to avoid a pause you can answer trades a decision you made for one you did not.

## Addressing seats

`>advisor`, `>implementer`, `>implementer-2` — any seat by the id it answers to; `/state` lists them. No prefix reaches everyone. A name no seat has is refused rather than broadcast.

## When it refuses to start

A refusal names the condition and the remedy, and several are forceable. **Read the remedy before deciding it is a wall.**

- **not inside a git repository** — conclave attributes work by diffing the tree, so this is meaningless outside one. `--force` starts anyway; a scratch directory is a real if unusual case.
- **low disk** — a run writes a worktree per seat plus a growing transcript. `--force` overrides it. Above the floor you may instead see a warning and the run starts.
- **participant sessions are live** — someone else's run owns this tree. This one is not forceable, and should not be: starting would overwrite their record of what was dirty before they began.
- **a file is deliberately mutated and was never restored** — a mutation-testing marker outlived its restore. `conclave mutations` says what, `conclave mutations restore <path>` puts it back. This warns rather than refuses.

## How it ended

`relay` and `session` exit non-zero on `transport_failed`, `peer_busy`, `invariant_violated`, `ceiling`, `integration_failed`, `control_channel_closed` and `control_channel_closed_on_answer`. Every other ending exits 0, including `escalated` and `stopped`, so a zero is not proof the goal was met: read the outcome. `--operator` makes no difference.

A session's code comes from the last run it started, and exists only once you end the session. An earlier failure followed by a good run exits 0, `/exit` after a failed run still exits non-zero, closing stdin exits non-zero only if a run was still going, and a session that never started a run exits 0.

Each ending says something different about where to look:

- `done` — finished
- `ceiling` — a limit you set was reached; the run stopped rather than failed
- `integration_failed` — the work finished and the tree does not pass its own checks
- `peer_busy` — a child stayed mid-turn through the whole send window. About pacing, not transport
- `transport_failed` — conclave lost the ability to observe a turn. This one is worth checking the CLI and the provider for
- `invariant_violated` — conclave contradicted itself. Nothing about the child, network or provider is wrong; the detail names the broken rule
- `escalated` — the agents wanted a human. `relay` only: a session pauses there instead, and ends `stopped` if you `/abort`
- `control_channel_closed` — stdin reached EOF while the run was still going, so it was torn down rather than finished. A redirect from a file, or a pipe from one `echo`, delivers everything and then closes; drive it through a fifo whose write end is held open instead
- `control_channel_closed_on_answer` — the same, arriving on the message that answered a pause. The message was delivered and both seats acted on it, and the write that delivered it closed the channel behind it. This is the one that looks healthy: everything visible says the answer landed

`status` is non-zero only for an abandoned run, because a run that ended badly still ended and its outcome is in the record.

## Mutation testing

`conclave mutations begin <path>` records a file's hash and keeps a copy before you break it; `mutations end <path>` verifies the restore against that hash and **keeps the marker if the file is not genuinely back**. Bare, it lists what is outstanding and exits non-zero while the tree holds a mutation or a marker it cannot read; a stale marker exits 0.

Use it whenever you deliberately break a file to prove a test fails — a crash in between otherwise leaves a reverted fix that looks exactly like work in progress.
