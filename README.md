# rex-wf

rex-wf runs visual multi-agent workflows inside [Rex](https://www.superlogical.com/rex). You
describe a topology in `workflow.json`: planners, coders, reviewers, shell steps, joins and human
gates. rex-wf then:

- spawns Claude Code, Codex and Antigravity (`agy`) agents in real Rex panes, or borrows panes
  where agents already run;
- passes work between them through files on disk;
- integrates their commits;
- lands the result on your base branch only after you approve the exact commit.

You watch and steer the run from a canvas, an ordinary Rex pane. You can also use the
**Workflow** commands in the Rex command palette.

- [Install](#install)
- [Quickstart](#quickstart)
- [The canvas](#the-canvas)
- [Templates](#templates)
- [How agents share context](#how-agents-share-context)
- [Attach slots](#attach-slots-borrowing-panes-you-already-have)
- [Landing safety](#landing-safety)
- [Recovery](#recovery)
- [Optional: Rex palette actions](#optional-rex-palette-actions-plain-lua)
- [Optional: agent skill](#optional-agent-skill-for-attached-panes)
- [Troubleshooting](#troubleshooting)

## Install

Requirements:
- macOS or Linux.
- **Node 26 or later.** rex-wf is TypeScript that Node runs directly, so there is no build step.
- Rex, tested with 1.0.2-preview.3.
- git.
- At least one agent CLI: `claude`, `codex` or `agy`.

```sh
git clone <this repo> ~/src/rex-workflow
cd ~/src/rex-workflow
pnpm install                     # or: npm install   (one runtime dependency: zod)
ln -s "$PWD/bin/rex-wf" ~/.local/bin/rex-wf   # any folder on your PATH; the launcher follows symlinks
rex-wf --help
```

Check a change with `pnpm check`, which runs `tsc` and then `vitest`.

## Quickstart

Run these in the git repo you want the agents to work on:

```sh
cd ~/code/my-app
rex-wf new solo --out .rex-wf/workflows/solo.json
rex-wf validate solo
rex-wf run solo --input "Add a --verbose flag to the CLI" --param test_cmd="npm test"
```

`run` freezes a copy of the workflow and creates a Rex session for the run, with the canvas in the
first tab. Then it starts scheduling. It prints the run id, the Rex session's name and id, and how
to open the canvas:

```text
started solo-1219-0930-ab12 in Rex session "solo solo-1219-0930-ab12" (session:…)
  open it: rex-wf canvas --run solo-1219-0930-ab12
```

Or run `rex-wf` with no arguments for Home, which lists what needs you, running and recent runs,
this repo's workflows and the templates, and opens any of them in the same terminal.

Other run options:
- `--param k=v`, repeatable. It sets a declared param; the code-landing templates declare
  `test_cmd`. Its default `true` runs no tests: the run records them as SKIPPED (also for an
  empty value), and the land gate then asks you to acknowledge landing untested code for that
  exact commit (`A` in the canvas). A new commit is refused as never tested until the test step
  runs on it again; only then can you acknowledge it. If the test step runs after the land gate,
  the gate cannot ask, so the land step holds instead of landing skipped tests.
- `--input-file <path>` instead of `--input`.
- `--bind slot=<block_id>`. See [attach slots](#attach-slots-borrowing-panes-you-already-have).
- `--layout stage-splits|tabs`.
- `--run-id <id>`.

`rex-wf run` refuses to start inside a workflow node, where `REX_WF_NODE` is set, so agents
cannot start nested runs.

Where things live:
- `.rex-wf/workflows/`: your workflows.
- `.rex-wf/runs/<run>/`: run state, events and each node's `prompt.md`, `input.json`, `output.md`
  and `result.json`. rex-wf adds it to `.git/info/exclude`.
- `../.rex-wf-worktrees/<repo>/<run>/`: agent worktrees, kept outside the repo so watchers
  ignore them. Override with `REX_WF_WORKTREES`.

Day-to-day commands:

```sh
rex-wf                                   # Home: needs you, running, workflows, create, recent (in a terminal)
rex-wf status [--run <id>] [--json]      # runs, node states, holds, token usage
rex-wf canvas [--run <id>]               # open the canvas (text mode with --once / --text); Home unless exactly one run is active
rex-wf canvas --edit <workflow>          # author a workflow on the canvas (created if missing)
rex-wf pause|resume|stop [--run <id>]    # stop never kills running agents
rex-wf clean [--run <id>] [--yes]        # close the run's spawned panes; keeps branches, worktrees, attached panes
rex-wf ref <node> | refs <join> | branch <node>   # snapshot SHAs and branches (inside a run)
```

## The canvas

The canvas is an ordinary Rex pane. It uses Rex's tabs, splits, zoom, theme and font. Press `?`
for the cheat sheet:

| Key | Action |
|---|---|
| arrows, `hjkl`, click, `Tab` / `Shift-Tab` | select a node |
| `Enter` | agent: focus its pane · shell: open its log · gate: decide |
| `1`–`9`, `y` / `n` | decide a pending gate (landing choices ask you to confirm) |
| `v` | view the output, log, report or diff in a floating pager |
| `r` | [recovery menu](#recovery) |
| `p` / `S` | pause or resume scheduling / stop the run |
| `q` | quit the canvas (the run keeps going) |

When a node starts needing you, the canvas selects it once you have stopped typing for a few
seconds. A key pressed just after the selection moved on its own is never taken as a gate
decision.

Pending gates and held nodes also appear in Rex's Activity sidebar through OSC 7501.

## Templates

`rex-wf new <template> [--coders a,b,...] [--gates plan,escalate,land] [--plan] [--attach] [--out file] [--force]`
generates and validates a ready-to-run workflow. Without `--out` it prints to stdout.

| Template | Kind | What it does |
|---|---|---|
| `solo` | lands code | One agent in a worktree → check loop (max 3) → land gate → land |
| `pair` | lands code | Coder + reviewer on a different model, revise loop → test → land gate → land |
| `discuss` | report | Two agents trade bounded rounds (`reply` / `agree`) → synthesize → gate → report. `--attach` borrows your panes |
| `panel` | report | Several agents review or research in parallel → synthesize → report |
| `team` | lands code | Planner → parallel worktree coders → reviewer (targeted revise loops) → integrate → test → land gate → land |
| `race` | lands code | Several models solve the same task in parallel (optional `--plan`) → judge picks a winner → integrate → test → land |
| `lead` | lands code | A head agent dispatches a fixed helper pool each round → per-round integrate → 8-round cap → land |
| `gated` | lands code | `team --gates plan,escalate,land`: plan gate, review-exhaustion gate, test-failure gate, multi-choice land gate |

`--coders` takes `claude`, `agy` or `codex`, or the name of an agent defined in
`.rex-wf/agents/<name>.json`. It accepts 1–N coders for panel, team, race and lead. See
[docs/TEMPLATES.md](docs/TEMPLATES.md) for each graph.

## How agents share context

rex-wf keeps **state on disk and treats provider sessions as caches**. Any node can be resumed,
restarted fresh, or switched to another provider without losing run state.

**Context Pack.** Every `prompt.md` opens with these parts, in this order:
1. Instruction bridge.
2. Repo map.
3. Brief.
4. Arrivals.
5. Task.

The pack is 24 KB by default. Configure it with `context.pack`, or per node with `pack`.

**Instruction bridging.** Each CLI loads some instruction files natively. The pack adds the files
it would miss, labelled as conventions written for another tool:

| Provider | Loads natively | Bridged by rex-wf |
|---|---|---|
| claude | `CLAUDE.md`, `AGENTS.md` | `GEMINI.md` |
| codex | `AGENTS.md` | `CLAUDE.md`, `GEMINI.md` |
| agy | `AGENTS.md`, `GEMINI.md` | `CLAUDE.md` |

**Briefs.** A node with `writes_brief: true`, such as a planner, must write a non-empty `brief.md`
on its first iteration. It holds `path + symbol` references, invariants, build and test commands,
and approaches that were ruled out. `rex-wf done` stamps it with the writer's commit SHA and
publishes it to `nodes/_context/brief.md`. Every later prompt includes it.

**Arrivals.** Each upstream node's `## Handoff` section from its `output.md`. A long one is cut
off, with a pointer to the full file.

**Warm re-entry.** A node that continues in the same live session gets only what it has not seen:
- new or changed pack items;
- new arrivals;
- the task;
- a pointer to its original prompt.

When the session changed, for example after `/clear` or a respawn, it gets the full pack again.

**Session reuse and fork.**
- `session: "reuse:<node>"` keeps a pane and its session across stages. It works on all three CLIs.
- `session: "fork:<node>"` forks a parent's session into a new worktree. It works on claude and
  codex only.

`rex-wf status` and `engine/summary.md` report token usage per node: input, cache read, cache write
and output.

## Attach slots (borrowing panes you already have)

An agent node with `target: "attach"` runs in a pane you started, not in one rex-wf spawns.
`rex-wf new discuss --attach` makes the two debaters attach slots, `agent_a` and `agent_b`.

```sh
# In each pane, before starting the agent, note its block id:
echo $REX_BLOCK          # or find it with: rex block ls
claude                   # start the agent you want to borrow

rex-wf new discuss --attach --out .rex-wf/workflows/discuss.json
rex-wf run discuss --input "Should we split the API package?" \
  --bind agent_a=<block id of pane A> --bind agent_b=<block id of pane B>
```

Every slot must be bound when the run starts, to a live pane with an agent in the foreground. A
pane showing a bare shell is refused.

Attached agents get their role and instructions inside `prompt.md`. The optional
[skill](#optional-agent-skill-for-attached-panes) teaches them the finish protocol up front.

If a borrowed pane dies, rebind the slot from the canvas: `r`, then **Rebind slot**. Or run
`rex-wf recover --run <id> <node> rebind --block <block_id>`.

`rex-wf clean` never closes attached panes.

## Landing safety

Code-landing templates end in an integration branch, a test step, a land gate and a `land` step.
rex-wf never lands unless you approve the exact commit:

1. Coder snapshots are merged onto `wf/<run>/integration`, and the tests run there.
2. The land gate shows the **actual integrated diff**, pinned to the integration commit's SHA.
3. Any choice that can reach `land` without passing another gate opens a **2-step confirm bar**.
   It shows the commit count, the short SHA, the test status and every override, such as
   "Tests: FAILED, overridden by you at 14:02". Press `y` to confirm, or `n` / `Esc` to cancel.
   Templates cannot turn this off.
4. The approval is pinned to that SHA (`WF_APPROVED_SHA`). If the integration branch moved after
   the gate opened, the decision is refused, and gate.md and the diff are regenerated for you to
   review again.
5. `land` checks that the main checkout is on the base branch, then runs
   `git merge --ff-only "$WF_APPROVED_SHA"`. It never force-merges, and a conflicting dirty tree
   stops it.

**Overrides.** When you choose an override path at a test gate, or complete a node by hand, the
run records it per SHA, and the confirm bar shows it.

There is **no** `approve` or `reject` CLI command. Gates are decided only by a keypress in the
canvas, so agents cannot approve their own work. This guards against mistakes. It is not an OS
security boundary.

## Recovery

Select a stuck node and press `r`:

| Menu item | When |
|---|---|
| **Resume session** | The pane died or never started. Resumes the same session with full launch flags. |
| **Restart fresh from disk** | Starts a new session rebuilt from the Context Pack, `notes.md`, handoffs and arrivals. |
| **Retry the command** | Shell nodes. |
| **Complete manually → fire "port"** | You did the work yourself. It is logged as an override and never offered on gates. |
| **Re-integrate on the new base** / **Stop the run** | The base branch moved; see below. |
| **Clear the hold (I fixed it)** | After you fixed the cause of a hold. |
| **Rebind slot "x" to another pane…** | Attach nodes. |

From a shell, run `rex-wf recover --run <id> <node> <resume|restart|retry|complete|clear|reintegrate|rebind> [--port P] [--block B]`.

## Optional: Rex palette actions (plain Lua)

`rex/lua/rex_workflow/init.lua` is a single plain-Lua module. It has no plugin manager and no
background process, and it changes no Rex settings. It adds five palette actions in the
**Workflow** category. Start with **Workflow: Open**:

| Action | What it does |
|---|---|
| `workflow_open` (**Workflow: Open**) | The main entry point. Opens the rex-wf home screen (`rex-wf` with no arguments) in a new window, in the focused pane's folder, or focuses the Home pane an earlier `workflow_open` placed in this session (a `workflow_canvas` pane that fell back to Home is not reused). Home lists what needs you, running runs, this repo's workflows, templates and recent runs. |
| `workflow_canvas` | Opens `rex-wf canvas` in this session, or focuses it if it is already open. Unless exactly one run is active, that shows Home. |
| `workflow_run` | Lists `.rex-wf/workflows/*.json` of the focused pane's repo, asks for the task, and starts `rex-wf run` in a new pane, which stays open so you can read errors. Once the engine has created the run's session, it switches you to it. |
| `workflow_gates` | Picks a gate that is waiting on you and jumps to that run's canvas. It **never decides**, and it takes no decision argument. |
| `workflow_focus_blocked` | Focuses the next pane that needs you: first blocked or held agents, then quiet agents, then the canvas for pending gates. Press it again to cycle. Attached panes in other sessions work too. |

Install it with consent. The installer shows the two lines before it writes anything, and backs up
your `init.lua` first:

```sh
rex-wf init-lua --print            # show the lines only
rex-wf init-lua                    # show them, then ask y/N (refuses without a TTY unless --yes)
rex-wf init-lua --yes --keys leader            # also bind ctrl+alt+shift+w then o / c / r / g / b
rex-wf init-lua --update           # replace the block after moving the checkout or node
rex-wf init-lua --uninstall        # remove the block (backup kept as init.lua.bak-<timestamp>)
rex config check && rex config reload          # you load it; rex-wf never reloads Rex
```

The block goes between `-- >>> rex-wf` / `-- <<< rex-wf <<<` marker comments in Rex's
`init.lua`. That file is `$REX_CONFIG`, else `$XDG_CONFIG_HOME/rex/init.lua`, else
`~/.config/rex/init.lua`. Use `--config <path>` to choose another file. The block looks like this:

```lua
package.path = "/abs/rex-workflow/rex/lua/?.lua;/abs/rex-workflow/rex/lua/?/init.lua;" .. package.path
require("rex_workflow").setup({ bin = "/abs/rex-workflow/bin/rex-wf", node = "/opt/homebrew/bin/node" })
```

`node` is recorded because the Rex server may run without your shell's `PATH`. Change it with
`--node <path>`.

`setup` also accepts these options:
- `keys`: `false` (palette only, the default), `"leader"` (`o` home, `c` canvas, `r`, `g`, `b`),
  `"direct"` (`ctrl+alt+shift+o` home, `ctrl+alt+shift+w` canvas, `ctrl+alt+shift+r/g/b`), or a
  table that maps each action to a key.
- `leader`: the leader key, `ctrl+alt+shift+w` by default.
- `state_dir`: the rex-wf state folder.
- `server`: a Rex server address, for an isolated server only. rex-wf and the panes the actions
  open get it as `REX_SERVER` and `REX_WF_REX_SERVER`. `rex-wf init-lua --server <addr>` writes it.

Limits of the Rex Lua API (Rex 1.0.2-preview.3):
- There is no notification call, so messages appear as a one-item palette list. Empty states
  ("no gate is waiting on you", "nothing needs you right now") are shown in the palette when an
  app is connected. The
  action also returns `{ message, shown, reason }`, so `rex do workflow_gates` run without a
  connected app prints the message with `reason: "no_client"` instead of succeeding silently.
- Config files have no `rex.sleep`, so `workflow_run` waits for the new session by running `sleep`
  through `rex.exec` (12 seconds at most).
- `workflow_gates` brings the run's canvas forward, but it cannot move the canvas' selection. The
  canvas selects the first pending gate on open; press `Tab` to reach another one.
- The actions read `runs.json` first. They run `rex-wf status --all --json` only when a run is
  active, so a palette action never starts the daemon for nothing.

## Optional: agent skill for attached panes

`skills/rex-wf/SKILL.md` teaches an agent the rex-wf finish protocol:
- how to recognize a `[rex-wf <ticket>]` pointer;
- how to read `prompt.md` and `input.json`, and write `output.md` and `brief.md`;
- `rex-wf done` flags, exit codes and `--amend` rules;
- never start a run, never decide a gate.

Spawned panes do not need it, because their `prompt.md` has the same rules. It helps agents in
panes you attach. Nothing installs it for you; copy or link it yourself if you want it:

```sh
# Claude Code (personal skills folder; or use <repo>/.claude/skills/ for one project)
mkdir -p ~/.claude/skills && ln -s "$PWD/skills/rex-wf" ~/.claude/skills/rex-wf
```

For other agent CLIs, point their instructions (for example `AGENTS.md`) at the file, or paste it
there.

## Troubleshooting

**Daemon.**
- Every command starts the per-user daemon on demand. `rex-wf done` does not start it inside the
  codex sandbox.
- The daemon exits after about 10 minutes with no active run.
- Its socket, pid and log are `daemon.sock`, `daemon.pid` and `daemon.log` in
  `~/.local/state/rex-wf/`.
- When a run looks frozen, read `daemon.log`, then run `rex-wf status`, which restarts the daemon
  if needed. Active runs are replayed from their event logs when the daemon starts.

**`REX_WF_STATE_DIR`.** This moves the state folder: `runs.json`, the daemon socket and the log.
Every rex-wf process must see the same value:
- your shell;
- the panes, which rex-wf passes it to;
- the Lua actions, through `setup({ state_dir = … })`.

If they differ, you get "run not found" or a second daemon.

**An isolated Rex server.** To try rex-wf without touching your everyday Rex sessions, start a
second server and point both rex-wf and its panes at it:

```sh
rex server run --listen unix:///tmp/rexwf-iso/rex.sock --state-dir /tmp/rexwf-iso/state &
export REX_SERVER=unix:///tmp/rexwf-iso/rex.sock     # panes and your rex CLI
export REX_WF_REX_SERVER=$REX_SERVER                 # the engine's rex calls
export REX_WF_STATE_DIR=/tmp/rexwf-iso/rexwf         # a separate daemon and runs.json
```

The engine passes `REX_SERVER` to every pane it spawns.

**Agent status and OSC 7501.** Agents report `working`, `blocked` and `done` to Rex with OSC 7501.
rex-wf reads those reports with these rules:
- **`blocked`** counts only after it has lasted 3 seconds, because agy shows a brief sign-in
  blocked state at every launch. Then the node shows **needs you**.
- **`quiet`** means no activity signal moved for `quiet_after_sec` (600 by default; `0` turns it
  off). The signals are status changes, transcript growth, CPU time and tool subprocesses. A quiet
  node is only flagged, never killed.
- **Startup watchdog.** If an agent sends no report for 45 seconds after spawning, it shows
  **needs you** ("startup prompt?"). Claude sends no report while a trust prompt or an add-dir
  prompt is open. Focus the pane (`Enter` on the node, or `workflow_focus_blocked`) and answer
  the prompt.
- **codex** reports `startup/trust` and `startup/hooks` as blocked. Untrusted codex hooks stop
  every launch until you trust them once in a codex session.

**"Base branch moved since run start."** Someone committed to the base branch during the run. The
whole run holds. In the canvas recovery menu, choose:
- **Re-integrate on the new base**: re-bases the run and rebuilds the integration. Any earlier
  approval is dropped, because a new integration needs a new approval.
- **Stop the run.**

**The palette actions are missing or fail.**
- Run `rex config check`. It must list `workflow_open` and the other four actions with no
  errors.
- Then run `rex config reload`.
- "could not run …/rex-wf" or a missing `node` usually means the path recorded in `init.lua` is
  stale. Run `rex-wf init-lua --update`.

**Nested runs.** "refusing to start a workflow run from inside a workflow node" means
`REX_WF_NODE` is set. Start runs from your own shell, not from an agent's pane.
