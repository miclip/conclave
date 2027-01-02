# What Claude Code does with `CLAUDE_CONFIG_DIR` (#617)

Measured on Claude Code 2.1.358, macOS, on 2027-01-02, before any code was changed. This records
what the program did, not what Conclave should do about it.

Each statement is marked:

- **[M]** measured by running the installed program, signed out, in temporary directories
- **[D]** the official documentation, read the same day; not measured
- **[S]** text found in the installed binary; not measured

## The path matrix

`H` is a temporary `HOME`, `W` the working directory. `H/.claude` and the chosen directory each held
a `settings.json` with hooks, a skill and a `.claude.json`, under different names, so the output
shows which was read. Every row is `claude -p`. **[M]**

| `CLAUDE_CONFIG_DIR` | Directory used | `.claude.json` | Created? |
| :- | :- | :- | :- |
| unset | `H/.claude` | `H/.claude.json` | |
| empty | `H/.claude` | `H/.claude.json` | |
| absolute | that directory | inside it | |
| relative, `relcfg` | `W/relcfg` | inside it | |
| trailing slash | that directory | inside it | |
| symlink to a directory | the link's target | inside it | |
| literal `~/cfg` | `W/~/cfg`, never `H/cfg` | inside it | yes, if missing |
| missing, absolute and nested | that directory | inside it | yes, with its parents |
| missing, relative | `W/nope` | inside it | yes |
| `H/.claude`, given explicitly | `H/.claude` | **`H/.claude/.claude.json`** | the file, if missing |
| a regular file | nothing | nothing | no |
| symlink to nothing | nothing | nothing | no |
| `link/..` | the directory holding the link, not the parent of its target | inside it | |

- **Claude never refused and never fell back to `~/.claude`.** With a regular file or a dangling link
  it said nothing on stderr, loaded no user settings, hooks or skills, and saved no transcript.
- **Giving the default directory explicitly is not the same as leaving the variable unset.**
  `.claude.json` moves from beside the directory to inside it, and trust moves with it.
- **`link/..` is resolved as text.** Codex resolves it through the link, which is why `codexHome.ts` avoids
  normalising; the same code would name the wrong directory here.
- **Claude passes the value to its hooks as typed**, relative and `~` values included. The
  `transcript_path` in a hook payload is then relative too (`relcfg/projects/…`).

## What follows the directory

| Item | Follows it? | Evidence |
| :- | :- | :- |
| `settings.json` and the hooks in it | yes | **[M]** only the chosen directory's hooks fired |
| skills | yes | **[M]** only the chosen directory's skill was listed |
| transcripts, `projects/<slug>/<id>.jsonl` | yes | **[M]** |
| `sessions/<pid>.json` | yes | **[M]** seen in the interactive UI while it ran |
| `session-env`, `backups`, `plans`, `debug`, `plugins` | yes | **[M]** |
| `.claude.json` | yes, inside it | **[M]** |
| folder trust | yes, it is in `.claude.json` | **[M]** below |
| `~/.local/state/claude/locks` | no, stays under `HOME` | **[M]** |
| `child-logs` | no, stays in `~/.claude` | **[D]** |

### Trust

Measured in the interactive UI, in a pty, with nothing typed. "Dialog" means "Trust this folder?"
was shown and no hook ran. **[M]**

| `CLAUDE_CONFIG_DIR` | Folder trusted in | Result |
| :- | :- | :- |
| unset | `H/.claude.json` | no dialog |
| unset | the other directory only | dialog |
| absolute | the chosen directory's `.claude.json` | no dialog |
| absolute | `H/.claude.json` only | dialog |
| relative | the chosen directory's `.claude.json` | no dialog |
| `H/.claude`, explicitly | `H/.claude/.claude.json` | no dialog |
| `H/.claude`, explicitly | `H/.claude.json` only | dialog |

A missing directory, `~/cfg`, a regular file and a dangling link all showed the first-run welcome
screen instead. The probe had no network, so that screen stopped at a connection error.

### The older `.config.json`

If the configuration directory holds a non-empty `.config.json`, Claude reads and writes that
instead of `.claude.json`, with the variable set or unset, and warns on stderr when both exist. **[M]**

## A settings file can move the directory too

An `env` block naming `CLAUDE_CONFIG_DIR` was honoured in the user's `settings.json` and in
`--settings`. Hooks, skills, transcripts and sessions moved to the named directory, and
**`.claude.json` did not**: it stayed where the starting environment put it. The settings file won
over a value in the environment, unless it was empty. **[M]** The documentation says project and local settings cannot
set this variable. **[D]**

So the environment Claude is started with does not always decide where its transcripts are.

## What a seat did before #617 when only user settings set it

The case of someone who never set the variable in the shell. Measured by running this repository's
own adapter, unmodified at `ec6bdd8`, against the real program: generated `--settings` first, seat
arguments after it, hooks delivered to the adapter's receiver, and one prompt sent. Conclave ran in a
different directory from the seat except where stated. Signed out, so the reply was Claude's own
"Not logged in". **[M]**

| In `H/.claude/settings.json` | Boot and hooks | Trust read from, and written to | Transcript | Reader |
| :- | :- | :- | :- | :- |
| no override (control) | work | `H/.claude.json` | `H/.claude/projects` | works |
| absolute | work | `H/.claude.json` | chosen directory | works |
| relative | work | `H/.claude.json` | `W/relcfg/projects` | **finds nothing** |
| relative, Conclave run from the seat's directory | work | `H/.claude.json` | `W/relcfg/projects` | works |
| missing directory | work | `H/.claude.json` | the directory, created | works |
| empty string | work | `H/.claude.json` | `H/.claude/projects` | works |
| link to nothing | work | `H/.claude.json` | **never written**, though the hook names a path | finds nothing |
| regular file | **never ready**: Claude stops at a settings-error dialog | | | |
| (malformed `settings.json`) | **never ready**: the same dialog | | | |

**An absolute override worked, and had to keep working.** The seat does not work out where the
transcript is: it uses `transcript_path` from the `SessionStart` hook, which is absolute and right.
Trust is a separate matter. It is read from and written to `H/.claude.json`, and trust recorded only
in the chosen directory's file is ignored: the dialog appears, the adapter answers it, and the answer
goes to `H/.claude.json`.

**A relative override was half broken, silently.** `transcript_path` arrives relative to the
seat's directory and is opened relative to Conclave's. The reader reports no turns and no error, and
Claude's messages never reach the run. If Conclave's own directory holds a file at
that path, that file is read as the seat's transcript. The session snapshot still shows one turn, because the
adapter adds the turns it learned from hooks. Resolving the path against the seat's directory finds
the file.

### A seat's own `--settings`

**Any** `--settings` in a seat's arguments stops the seat from starting, with or without
`CLAUDE_CONFIG_DIR` in it. Claude did not load the generated file's hooks when a second `--settings`
followed it: the user's own hooks ran, the adapter's never reported, and boot failed after its
timeout with a message about first-run state. **[M]** This is not specific to the directory.

`--settings=<json>` moves the directory as `--settings <json>` does, and a relative file name after
`--settings` is found in Claude's working directory. **[M]** Both with `claude -p`.

## What Conclave does with this

`claudeDirs` in `src/deployment/claudeConfigDir.ts` is the one place it is decided.

- The variable is passed to every child. A relative value is made absolute once, against the directory
  Conclave was started from.
- A regular file or a link to nothing is refused before launch, whoever named it. A missing directory is
  left for Claude to create.
- Settings that move the directory away from the one the shell chose are refused, and so is a seat's own
  `--settings` that moves it at all. Two spellings of one directory are not a conflict.
- User settings alone go on working. The run is told that trust is in a different place, and a relative
  `transcript_path` is read from the seat's directory.

Not followed: managed settings, and a second redirection inside the directory the first one named. A
missing directory that Claude will not be able to create is not foreseen.

### Every place that assumed the default

Searched: every tracked file, for the directory, `.claude.json`, and paths built from the home directory.

| Place | What was done |
| :- | :- |
| `src/process/childenv.ts` | passes the variable on, by exact name |
| `src/adapters/claude.ts`, launch | checks one environment and launches with that same object |
| `src/adapters/claude.ts`, trust | three boot messages name the file really used. Conclave never opens it: Claude writes it when the dialog is answered |
| `src/adapters/claude.ts`, transcript | the path comes from the `SessionStart` hook alone, and a relative one is read from the seat's directory. There is **no fallback** that searches `projects/`: without a hook path there is no transcript view, and a failed read falls back to the last one that succeeded |
| `bin/conclave.ts`, `skill` and `skill install`, and the help | follow the resolver |
| hook settings | no change. The seat's are generated, and the project's `.claude/settings.json` belongs to the project and does not move |
| login | there is no Claude login check to correct |
| conformance suite | no change. Its search of old sessions is Codex's only |
| `.claude/skills/conclave/SKILL.md` | no change, it names no such path |
| `src/transcript/reconcile.test.ts`, `src/outcomes/classify.test.ts` | look for recorded transcripts through the resolver |
| `src/adapters/claude.live.test.ts`, `src/skill.test.ts` | redirected only `HOME`, which the variable outranks. Now isolated from it |
| `README.md` | describes the variable |
| `spikes/transcripts/characterize.py`, `spikes/transcripts/outcomes.py`, `spikes/pty/spike.py`, `tests/test_childenv.py` | **left on `~/.claude`.** Historical Python, run by hand. The two that start Claude strip the variable themselves, in `spikes/common/childenv.py` and `spike.py`, so what they start and what they read agree. The other two read old recordings |
| `DESIGN-BRIEF.md`, `spikes/**/FINDINGS.md`, recorded hook payloads | left. They record what was seen at the time |

## The login

Not probed. No login was attempted and the Keychain was blocked.

- On macOS the login is in the Keychain, and the entry is keyed to the directory: "a session with a
  different `CLAUDE_CONFIG_DIR` reads a different entry". **[D]** ([authentication][auth])
- `.credentials.json`, used where the Keychain is not, sits in the chosen directory. **[D]**
- "Each directory has its own settings, session history, and claude.ai login or API key." **[D]**
- The exception is a Claude Console sign-in without an API key. It is stored outside the directory,
  so separate directories share it. **[D]**
- The binary also contains `CLAUDE_SECURESTORAGE_CONFIG_DIR`. Its effect is unknown. **[S]**

A user who sets the variable should therefore expect a seat to need a login made with that directory,
even if `~/.claude` is signed in. Whether `H/.claude` given explicitly, a trailing slash or a symlink
finds the same Keychain entry as another spelling is **not known**.

[auth]: https://code.claude.com/docs/en/authentication.md#credential-management

## What a child of Claude receives

- With the variable unset, hooks did not receive it. **[M]** Nor did a Bash command in an ordinary
  2.1.358 session whose user had not set it. **[M]** So a Conclave started from inside a Claude
  session does not see a value the user never chose.
- With it set, or set by a settings `env` block, hooks received it. **[M]**
- `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` removes it from child processes. **[D]** A Conclave started
  from such a session would see it unset.

## How it was measured

The program ran under `sandbox-exec` with an environment built from nothing: a temporary `HOME`,
configuration and working directory, and no credentials. The sandbox denied all network access,
every write outside the run's own directory, reads of the real `~/.claude`, `~/.claude.json` and
Keychains, the `security` command, and the Keychain services. Those file and command denials were
tested. For the seat probe alone, loopback to that seat's own hook port was
allowed. `--bg` was not used.

The real `settings.json` hash, project keys and a two-level listing of `~/.claude` were recorded
first and compared after each run. Settings and keys never changed. The only listing differences
were rotated `.claude.json` backups, one directory named after the session doing this work and one
paste-cache file. Live sessions write those, and they are not sandboxed; the probes could not.

Not measured: Linux, MCP servers as children, and a signed-in session.
