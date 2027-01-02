# rex-wf

rex-wf runs visual multi-agent workflows inside [Rex](https://www.superlogical.com/rex). You
describe a topology in `workflow.json`: planners, coders, reviewers, shell steps, joins and human
gates. rex-wf then:

- spawns Claude Code, Codex and Antigravity (`agy`) agents in real Rex panes, or borrows panes
  where agents already run;
- passes work between them through files on disk;
- integrates their commits;
- lands the result on your base branch only after you approve the exact commit.

You watch and steer the run from a canvas in a Rex pane. You can also use the
**Workflow** commands in the Rex command palette.

> **Before you start.** Run workflows only from sources you trust. Shell steps and auto-mode agents can change
> files before the land gate. Native Canvas requires Rex 1.1.0-preview.4 (API 69) with a matching plugin and
> daemon. Default Rex Activity (`OSC 7501`) alerts require a terminal canvas; native-only runs use Needs You or
> opt-in macOS/sound [notifications](#notifications).

- [Install](#install)
- [Try the demo](#try-the-demo)
- [A first real run with zero tokens](#a-first-real-run-with-zero-tokens)
- [Check the installation](#check-the-installation)
- [Upgrade and roll back](#upgrade-and-roll-back)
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

rex-wf runs from a source checkout, on macOS or Linux. What you need depends on how far you go:

| For | You need |
|---|---|
| The [demo](#try-the-demo) | **Node 26 or later** (it runs the TypeScript directly, there is no build step), Git to get the source, and pnpm |
| Real runs | also **Rex** (tested with 1.0.2-preview.3 and 1.1.0-preview.4). Workflows with agents need at least one agent CLI: `claude`, `codex` or `agy` |
| Optional [native blocks](#optional-blocks-for-rex-11), with the canvas as a Rex block | **Rex 1.1.0-preview.4 (API 69)**, exactly |
| `doctor` and `init-lua` on Linux | also Bubblewrap at `/usr/bin/bwrap`: they run `rex config check` in it, so that checking a config changes nothing |

```sh
git clone https://github.com/weiyigong/rex-workflow.git ~/src/rex-workflow
cd ~/src/rex-workflow
pnpm install --frozen-lockfile   # exactly what pnpm-lock.yaml names; package.json pins the pnpm version

mkdir -p ~/.local/bin
ln -sf "$PWD/bin/rex-wf" ~/.local/bin/rex-wf   # any folder on your PATH; the launcher follows symlinks

cd ~ && rex-wf --version         # from outside the checkout: rex-wf 0.1.0 (build …)
```

If the shell does not find `rex-wf`, `~/.local/bin` is not on your `PATH`: add
`export PATH="$HOME/.local/bin:$PATH"` to your shell's startup file and open a new terminal.

`git clone` gives you the latest `main`. For an installation that you can repeat, check out a commit and note it
(`git checkout <commit>`). `rex-wf --version` names it: the build is the commit, with `-dirty` when the code was
changed, or a hash of the code (`src-…`) in an export without `.git`.

Check a change with `pnpm check`, which runs `tsc` and then `vitest`. `pnpm verify:release --full` also runs every
end-to-end suite on isolated Rex servers of its own, and writes a manifest of what passed, failed, was skipped or could
not be checked on this machine (`--quick`: without those suites).

## Try the demo

Run `rex-wf demo` in an interactive terminal, pick **Try demo** in Home, or choose
**Workflow: Run… → Try a sample run** in Rex. The demo needs only Node and the installed
project dependencies. It works outside Git, spends zero tokens and leaves the repo and
run history untouched.

1. Watch the simulated coder rename an inbox. Press `L` to switch between Graph and List.
2. When **Test title** fails, press `v` to read the log and diff. In Rex, use `:n` for the
   next file and `q` to close the pager. Outside Rex, press `Esc` to close the inline view.
3. Press `r`, then `1` to retry. To practice an override instead, choose `2` to complete
   manually. The confirmation will still show the failed test and the override.
4. At **Review diff**, press `d`. You decide on the right, beside the graph, or on a card over it in a
   small pane. The diff and the log are listed there too. Press `y` to see the sample commit and its test result. Press `y` again to confirm, or `n`
   to go back. After simulated landing, the run reads **ended**. Press `q` to quit and discard the
   temporary files.

`rex-wf demo --fast` shortens the automatic steps. The failed check and approval still wait for you.

## A first real run with zero tokens

[examples/zero-token-smoke.json](examples/zero-token-smoke.json) is a real run on the real daemon: a command writes a
file, a gate shows it to you, you decide, and a report ends the run. It has no agent and no merge. From a shell in Rex,
this runs it in a new Git repository of its own, and changes no other one:

```sh
(
  set -e
  for v in $(env | sed -n 's/^\(GIT_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done   # no other repository
  smoke_dir=$(mktemp -d "${TMPDIR:-/tmp}/rexwf-smoke.XXXXXX")
  cd "$smoke_dir"
  git init -q
  git -c user.name=me -c user.email=me@example.com commit -q --allow-empty -m init
  rex-wf doctor || true          # "launch" says whether the canvas will be a native block or a terminal
  rex-wf run ~/src/rex-workflow/examples/zero-token-smoke.json
  echo "The smoke repository is $smoke_dir"
)
```

1. The run gets a Rex session of its own, `zero-token-smoke …`, with the canvas in it. Go there, or run the
   `rex-wf canvas --run …` that the command printed.
2. Select **Look at the result**, the gate that waits for you, and press `v` to read its files: `gate.md`, `output.md` and
   `shell.log`. They open beside the canvas in the [file viewer](#files-beside-the-canvas) of Rex 1.1
   (`com.superlogical.viewer.file`) if its file methods are on, that is without `--no-fs`, and else in a pager.
3. Press `d` to decide. `y` finishes with a report. `n` stops the run: it opens a note, which may stay empty, and
   `Ctrl-S` sends it. Until then nothing is decided.
4. `git status` in the smoke repository is still clean. The files of the run are in its `.rex-wf/runs/`, which Git
   ignores through `.git/info/exclude`.
5. When the run has ended, close its Rex session and delete the folder that the last line named, and only that one.

`doctor` may still fail on `providers` when no agent CLI is installed. This run does not need one.

## Check the installation

`rex-wf doctor` checks Node 26+, the Rex CLI and server API, provider paths, state directory
permissions, `runs.json`, the running daemon, how a run would open, notifications, Lua actions, recorded executables and
shortcut conflicts. It changes nothing and never starts either server.

- **daemon** warns when the daemon that runs now is not of this checkout: another version or build, or one from
  before they were announced. It goes on with its old code until it restarts. It also warns when nobody can tell which
  build the daemon has.
- **launch** says how a run that you start now would open:
  - `native com.rexwf.canvas`;
  - `terminal canvas`, with every reason that is known: a Rex with another API revision, a plugin that is not
    registered or does not run, a Canvas block that Rex does not offer, or a plugin that runs with another state folder;
  - `unconfirmed`, with what could not be found out. A daemon that does not say `native_canvas` may open either, and
    so may a run whose plugin cannot be asked for its state folder.
- **notifications** says what tells you of a gate, a hold and the end of a run. It warns when runs open as a native Canvas
  and `rex` is all that you have for one of them, because then nothing alerts you: see [Notifications](#notifications).

See [Upgrade and roll back](#upgrade-and-roll-back) for what to do about the first two.

Use `--config <path>` to override `REX_CONFIG`. Use `--json` to get `{ ok, checks }` with a name, status, message and any
fix hint for each check. The exit code is 1 if a check fails and 0 otherwise.

One provider is enough. Missing optional providers, offline Rex, absent Lua setup and
shortcut conflicts produce warnings. Missing Rex or no providers produces a failure.
Doctor checks literal `rex.bind` calls against direct, leader and custom workflow keys.
When available, the server keymap also covers computed bindings in the loaded config.
The server may still be using an older config or a different file.

Rex probes run with file writes denied because even reading the server identity can create
local state, and checking Lua executes the config. This uses `/usr/bin/sandbox-exec` on
macOS or `/usr/bin/bwrap` (Bubblewrap) on Linux. If this protection is unavailable, the
check fails. The installer uses the same protection for validation.

## Upgrade and roll back

The daemon and the plugin go on with the code that they were started from, but the panes of a run start new programs
from the checkout. So finish what is active first, and do not change the checkout under a run:

1. `env -u REX_WF_RUN rex-wf status --all`: let the active runs of every repository finish, or stop them. (Before 5.0
   `--all` alone showed one run only in a shell that has `REX_WF_RUN`, such as the one that a canvas leaves behind.)
2. Close the canvases and the rex-wf blocks, which keep the daemon running. It exits after about 10 minutes without
   them and without a run. To stop it at once, when **no run is active**: `kill <pid>`, with
   the pid that `rex-wf doctor` shows under `daemon` (`daemon.pid` may name a daemon that is long gone).
3. Note where you are, then update:
   ```sh
   cd ~/src/rex-workflow
   git rev-parse HEAD                              # to roll back to
   git fetch && git checkout <commit>              # or: git pull
   pnpm install --frozen-lockfile
   ```
4. With the [native blocks](#optional-blocks-for-rex-11), restart the plugin: `rex config reload` keeps the old one.
   ```sh
   rex api call server.plugin_restart '{"name":"rex-wf"}'
   ```
5. Open Home, Needs You, Monitor and Canvas blocks from before again. They keep their old list of actions until then.
6. `rex-wf --version` names the commit, and in `rex-wf doctor` `daemon` and `launch` should pass. There is a `plugin` line
   only with the native blocks in `init.lua`, and it should pass too.

To **roll back**, do steps 1 to 5 with the commit that you noted, and check with `git rev-parse HEAD` that it is that one.
It has the commit, not what you had changed yourself. An older commit may not have `rex-wf --version`, or the `launch` line in
`doctor`: that is no failed rollback. It has `rex-wf --help` and the other lines of `doctor`. Without the native blocks
runs open in a terminal canvas, before and after.

An older version may not know a step or an event that a newer one wrote: it is meant for new runs, not to go on with
those of the newer one. What counts is the commit, or the protocol of the daemon that `rex-wf doctor` shows. The version of the
package (`rex-wf --version`) has been 0.1.0 all along, and that of the Rex plugin (0.3.2 here) says nothing about the daemon.
Protocol 5 writes a decision and what follows from it as one record, which an older daemon does not know: it would wait at that
gate again. A run in which one was written says so, and an older daemon refuses to open it. So before you go back to a commit with
protocol 4 or less, finish or stop every active run. The other way is fine: protocol 5 goes on with the runs of every version
before it, by the rules (such as the file modes) that they were started with.

A client and a daemon with different protocols refuse each other, and say which of the two to restart. Protocol 5 came with
the checks that must not be dropped in silence: what a landing confirms, and which run a control is meant for. The daemon
changes nothing for a connection that did not say that it speaks the same one. If the checkout or `node` moved, run `rex-wf init-lua --update` with the options you use.

## Quickstart

Run these in the git repo you want the agents to work on:

```sh
cd ~/code/my-app
rex-wf new solo --out .rex-wf/workflows/solo.json
```

**Now tell it how to install.** Agents work in new Git worktrees, and the tests run in another one. These have only what is
committed: no `node_modules`, no virtual environment. In a project with dependencies `npm test` fails there until the workflow
installs them. Add this to `.rex-wf/workflows/solo.json`, with the commands of your project:

```json
"workspace_setup": { "commands": ["npm ci"] }
```

Then check it and start it:

```sh
rex-wf validate solo
rex-wf run solo --input "Add a --verbose flag to the CLI" --param test_cmd="npm test"
```

`commands` run once in each new checkout. Give a real `test_cmd` too: its default, `true`, tests nothing, and the run then
says that the tests were SKIPPED. If a checkout needs files that are not committed, `"copy_untracked": ["<path>"]` beside
`commands` copies the listed paths from your own checkout. A path starts at the top of the checkout: an absolute one, one with
`..` or `\`, and a link that leads out of either checkout are refused. In a folder that is copied, such links are left out, with a
warning. Nothing is removed for a copy: where the new checkout has a file and yours a folder, or the other way round, the step stops.
It copies files whether or not Git ignores them, and only warns when it does not: an agent could then commit them. Agents can read what you list, so think twice about secrets such as `.env`.

**In a clean clone** the files that Git ignores are not there to be copied either: a path in `copy_untracked` that your own
checkout lacks is only a warning, and the agent starts without it. So install for each checkout, and fail early:

1. Put the ignored files that the task needs into your own checkout, and only those that the agents may read.
2. List them in `copy_untracked`. They are copied before the `commands` run.
3. Let the first command check each path that has to be there, and the next ones install:

```json
"workspace_setup": {
  "copy_untracked": ["data/cases.tar"],
  "commands": [
    "test -s data/cases.tar || { echo 'missing: data/cases.tar' >&2; exit 1; }",
    "python3 -m venv .venv && .venv/bin/pip install -e '.[test]'"
  ]
}
```

A command that fails stops the step on a hold before its agent starts. The hold shows the command and what it wrote to
stderr, hence the `>&2`. What the commands install, here `.venv`, belongs in `.gitignore`: agents' new files are committed otherwise. Do not link one installation into all
checkouts, as an agent that changes it changes it for the others.

A Command step with `"cwd": "repo"` runs in your own checkout, where no setup runs and nothing is copied. Put a step before it
that checks what it needs, and connect only the `ok` of that one to it:

```json
{ "id": "ready", "type": "shell", "cwd": "repo", "cmd": "test -s data/cases.tar && test -x .venv/bin/python" }
```

`run` freezes a copy of the workflow and creates a Rex session for the run, with the canvas in the
first tab. Then it starts scheduling. It prints the run id, the Rex session's name and id, and how
to open the canvas:

```text
started solo-1219-0930-ab12 in Rex session "solo solo-1219-0930-ab12" (session:…)
  open it: rex-wf canvas --run solo-1219-0930-ab12
```

Or run `rex-wf` with no arguments for Home, which lists what needs you, the active runs, this repo's
workflows, ways to start, and recent runs, and opens any of them in the same terminal. A section with
nothing in it is left out. **Start** has the templates Solo, Discuss and Panel; **More…** lists all
templates, and **New…** begins an empty workflow. `rex-wf home --template` opens that same list, and
`rex-wf home --template solo` the preview of that one.

The right end of the first line says how current the list is: `● live`, `… connecting`, or `○ offline`.
Home connects to the daemon only while a run is active. When the daemon goes away, the time beside
`○ offline` is when it last said something. Rows that came from it stay, without their colours, and
only where there are such rows, `Last known, 14:05. The daemon is offline.` stands over the list. While
Home is connected, a run that is registered as active and that the daemon does not have is `unknown`.
So is a run while the daemon has another one with its id: Home shows nothing of that one and opens
neither, until the registry and the daemon agree, which they usually do within seconds.

If the selected row goes away, for example because somebody decided that gate elsewhere, nothing is
selected, and no key opens anything until you choose a row with a key or a click. That holds also when
the same row comes back, or when another run with the same id takes its place. A click on the selected
row opens it, but where that row is on another line than where you chose it, because the list changed or
scrolled or the pane has another size, the first click only selects. The mouse wheel only scrolls: where
the selected row is out of sight, the first key for it shows it, and the next one acts.

Running a workflow or a template from Home first shows the [preview](#preview-and-running-a-template-without-saving-it)
in a box: the summary, each role's agent, the tests and any problems. Nothing is written until you
choose:
- `S` or `Enter` starts it. Home asks for the task, then runs `rex-wf run` in the same terminal and
  opens the run's canvas.
- `E` edits the settings, then shows the preview again. You can change the agent for each role, the
  coders, and the test command (leave it empty to skip tests).
- `W` saves a template as `.rex-wf/workflows/<name>.json` and opens it in the editor. It never
  overwrites a file.
- `Esc` cancels.

For Discuss and Panel, Home first asks whether to use agents already open in Rex panes or start new
ones. For agents already open, and for any workflow with attach slots, you pick a pane for each slot
from a list of open agent panes across your Rex sessions. A panel has as many slots as you pick
panes: press `d` when done, then choose who writes the synthesis. Each slot needs a different pane. Before the
run starts, each picked pane is checked again; if it has closed, the list opens again so you can
pick another. The box from which you start such a run also says `Use empty prompts. These panes will
receive tasks.`: rex-wf cannot see whether something is already typed in a pane, and never clears it.
Start waits until all of that was on the screen. In a pane too small to show it at once, `Enter` first
scrolls through it, and begins again where another width of the pane broke its lines in other places.

In the editor (`rex-wf canvas --edit`), `R` works the same way: the preview, a pane for each attach
slot, the task, and a confirmation. The run then starts in a split below the editor. The split
closes once the run has started, and stays open if the run fails, so you can read the error.
Outside Rex, `R` shows the `rex-wf run … --bind …` command to run instead.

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

Outside a Git repository, Home offers **Ask open agents…**, **Discuss between open agents…** and
[**Combine replies…**](#combining-replies-you-already-have). See [runs outside Git](#runs-outside-git).

`rex-wf run` refuses to start inside a workflow node, where `REX_WF_NODE` is set, so agents
cannot start nested runs.

Where things live:
- `.rex-wf/workflows/`: your workflows.
- `.rex-wf/runs/<run>/`: run state, events and each node's `prompt.md`, `input.json`, `output.md`
  and `result.json`. rex-wf adds it to `.git/info/exclude`.
- `~/.local/state/rex-wf/runs/<run>/`: the same for a run [outside Git](#runs-outside-git).
- `../.rex-wf-worktrees/<repo>/<run>/`: agent worktrees, kept outside the repo so watchers
  ignore them. Override with `REX_WF_WORKTREES`.

Day-to-day commands:

```sh
rex-wf                                   # Home: needs you, active runs, workflows, start, recent (in a terminal)
rex-wf status [--run <id> | --all] [--json]  # runs, node states, holds, token usage (--all: every active run, also where REX_WF_RUN is set)
rex-wf canvas [--run <id>]               # open the canvas (text mode with --once / --text); Home unless exactly one run is active
rex-wf canvas --run <id> --node <id> --iter <n>  # select an exact pending item (status prints it for a gate, with --pending-gate)
rex-wf canvas --edit <workflow>          # author a workflow on the canvas (created if missing)
rex-wf signal --run <id> [--started-at <iso>] --node <id> --iter <n> --signal-id <unique> [--data k=v]...   # tell a Wait step to go on
rex-wf pause|resume|stop [--run <id>] [--started-at <iso>]    # stop never kills running agents
rex-wf recover [--run <id>] [--started-at <iso>] [--iter <n>] <node> <action>    # see Recovery
rex-wf clean [--run <id>] [--yes]        # close the panes that a run that is over opened; keeps branches, worktrees, attached panes, and panes that another active run uses
rex-wf ref <node> | refs <join> | branch <node>   # snapshot SHAs and branches (inside a run)
rex-wf panes [--json] [--session S] [--any-host]  # open agent panes an attach slot can bind to (--any-host: also those only replies can read)
rex-wf replies --out <folder> <block>... # copy what open agents already answered (they are sent nothing)
```

`pause`, `resume`, `stop` and `recover` are for one very run: the canvas and the CLI name its folder and when it began, and the
daemon refuses them if another run has the id by now, or if the step is in another iteration. In a script, take `started_at`
from `rex-wf status --json` and give it as `--started-at`, so that a run that took the id in the meantime is left alone.

`clean` is for a run that has ended or was stopped, and refuses any other. It says of each pane whether it was `closed`, was
already `gone`, is `protected` or `failed`, with the reason. Without `--yes` it says the same of what it would do, and closes
nothing. A pane is protected if another active run uses it, if you moved it to another session, if the command runs in it,
and also if that cannot be told: the run did not record its session, or the log of any active run is missing or not whole.
It exits with 1 if one could not be closed.

### Preview, and running a template without saving it

```sh
rex-wf preview solo                      # what a run would do; writes nothing
rex-wf preview pair --param test_cmd="npm test" --json
rex-wf run template:solo --input "Add a --verbose flag"   # no .rex-wf/workflows/ file needed
rex-wf preview --last                    # the last thing started in this repo
```

`preview` prints a one-line summary (for example
`Codex · new worktree · tests skipped · approval before merge to main`), the agent and placement of
each role, every test step, attach slots and any problems, and exits 1 when the run could not start:
an agent CLI that is not installed, a repo with no commits, an unknown `--param`, an attach slot that
is unbound or whose pane is gone. It also lists what the run executes and may change: each shell command and where it runs, the
setup and the copied files of a new checkout, what each agent may do without asking, and the notification hooks. Values that look
like a token, a password or a header are shown as `***`, and so is a param whose name says that it is one (`api_token`, `db_password`);
that is a help, no guarantee, and `--json` still has the params and the workflow with their values. `no managed merge` means that rex-wf
itself merges nothing at the end, not that nothing changes: a command or an agent can still change files. Tests count as skipped only when every test step is a no-op
(`true`, an empty command); one real command among them is the plan. `--json` prints the same as a
`version: 1` object, including the exact `workflow_json` that `run` would start, each test step
under `tests.nodes`, and `plan_sha`, a fingerprint of the workflow, params, pane bindings, folder,
base commit, each agent's resolved definition and the scripts that steps name. `plan_sha` freezes this plan, and not the text of
the task, nor files that the task or an agent names: those are read later, as they are then. To give agents a frozen file, use `--include`. It also says where the run would happen:
`host · dir · branch@HEAD`, or `non-Git directory`. It creates no files, worktrees or panes.

`run` and `preview` take the same flags. A bare name is a saved workflow first
(`.rex-wf/workflows/<name>.json` or a path), else a template; `template:<name>` and
`workflow:<name>` force one. Templates take the `new` flags (`--coders`, `--role id=agent`,
`--model`, `--effort`, `--profile`, `--gates`, `--plan`, `--attach`, `--synthesizer`, `--max-rounds`), and `--param` sets their defaults. `run` goes through the preview
and refuses to start when it reports an error. `run --expect-plan=<plan_sha>` (what Home, the editor
and the palette pass after you confirm) also refuses, with exit code 3 and the plan as it is now, if
anything in the plan changed since that preview, e.g. the saved workflow, a `.rex-wf/agents/` file or
the base commit. A preview that is ready ends with this flag on a line of its own, ready to copy. It takes all 64
characters: a shorter one is refused with exit code 2, without comparing anything. The plan does not cover the text of
the task. `--input` and `--input-file` together are refused. After a run starts, the choice (never pane ids) is remembered per repo in
`~/.local/state/rex-wf/choices.json` for `--last`.

Templates pick agent CLIs that are installed. rex-wf looks for `claude`, `agy` and `codex` on
`PATH`. A template default that is missing is replaced by the first installed CLI named in
`--coders`, else by the first installed one, so with only Codex every role uses Codex.
`--coders` and `--role` are used as given, and the preview flags any that are missing.
`REX_WF_PROVIDERS=codex,agy` overrides the scan (case-insensitive, commas or spaces; unknown
names are reported).

`--include <file>` (repeat it for more) gives the agents a copy of a text file next to the task, for a
template or a saved workflow. The task text names each copy; the agents open the ones they need. The
copies are taken when the run starts and are part of the plan you confirm, so a file that changes after
the preview stops the start. A file that is missing, not UTF-8 text or too big (256 KB each, 1 MB and 20
files together) is an error in the preview. `--last` does not repeat `--include`. The folder of such a run can
only be opened by your account.

With open agents (`--attach`), each slot follows the agent already running in the pane picked for
it, and the preview refuses a pane that runs another agent than its slot's, or one pane picked for
two slots. A panel started with `--bind` and without `--coders` has one panelist per bound slot. A code-landing workflow is refused on a detached `HEAD`: check out a branch first.

## The canvas

The canvas is a Rex pane: a terminal program, or a [block of the plugin](#optional-blocks-for-rex-11) with the same keys. It uses Rex's tabs, splits, zoom, theme and font. Press `?`
for the cheat sheet:

| Key | Action |
|---|---|
| arrows, `hjkl` | select a node |
| `i` | show or hide the [Inspector](#the-inspector) |
| `Tab` | go into the Inspector. Without it, `Tab` / `Shift-Tab` go from node to node |
| `L` | switch between Graph and List |
| `a` | show every route, or only those that matter now |
| `d` | open the decision that waits. When several wait, it always asks which: `1`–`9`, or the arrows and `Enter` |
| `Enter` or click | agent: go to its pane (`↗` in the list, or on the line over the keys, marks an open one) · a running shell: its [live log](#live-logs) · gate: open its [decision card](#decide-a-gate) (opening it never decides) · a stage that is one card with counts: the list of its members (`Esc` goes back) · any other step: a click only selects it, and `Enter` goes into the Inspector or, without it, opens the files |
| `Esc` | follow the run again, or go to the step that the bottom row names |
| `v` | read the files of the step in use [beside the canvas](#files-beside-the-canvas), if it has any |
| `r` | [recovery menu](#recovery) |
| `p` / `S` | pause or resume scheduling / stop the run |
| `q` | in a terminal: quit the canvas (the run keeps going; while it is active and a gate waits or a report is done, rex-wf tries to bring the canvas back, and `rex-wf canvas --run <id>` always opens it; while steps work or are held, it stays closed). In a [Canvas block](#optional-blocks-for-rex-11): nothing, close the pane instead |

A click acts when you release the button on the same node. Dragging, scrolling, resizing or leaving
the pane cancels it. If the agent's pane is closed, the canvas offers its output (`v`) and recovery
(`r`). If the pane is in another Rex session, the canvas asks your Rex app to switch, which needs
Remote Control. When that is off, or it is unclear which app you are using, nothing moves and the
canvas names the session, tab and pane to go to. Run **Workflow: Return to canvas** from the palette
to come back to it as you left it.

**Graph** shows the workflow ([how to read it](#reading-the-graph)). **List** shows a row per node: its state,
name and provider (`↗`: its pane is open), what it waits for or why it is blocked, and its elapsed time. Below 72 columns
the state is its glyph alone and the provider is left out. Use the wheel, arrow keys or `j` / `k` to navigate.

Open a **Needs you** row in Home to jump to the exact node iteration, or use
`rex-wf canvas --run <id> --node <id> --iter <n>`. A stale target shows a notice. After an exact
jump to a gate its decision card is open. It asks you to press the first key that goes on, such as
`Enter`, again. A canvas in a terminal also shows pending gates and holds in Rex’s Activity sidebar (OSC 7501).
A [Canvas block](#optional-blocks-for-rex-11) cannot: see [Notifications](#notifications).

### The Inspector

In a pane of 96 columns or more, the right side tells about the step in use: how it is doing and why, its
command or what comes next, its files, and every route to and from it with the retries so far. `i` hides it
and shows it again; the selection stays.

The keyboard is in one place at a time. `Tab`, `d` or a click on a row goes into the Inspector: `❯` is then on
the row in use, `↑` `↓` go on and `Enter` opens it. If that row is out of sight, the first `Enter` only brings it
back. Where there is more text than room, `↑` `↓`, `PgUp` / `PgDn` or the wheel scroll. `Esc` goes back one step:
from the landing page or the note to the choices, to the graph, and to following the run.

### Files beside the canvas

In Rex 1.1 or later, a file that you pick (`Enter` or a click in the Inspector, `v`, or a file on the decision
card) opens in Rex's file viewer (`com.superlogical.viewer.file`), in a split on the right. The keyboard stays in the
canvas. This needs the file methods of the Rex server: one that was started with `--no-fs` has none, and the files open
in a pager.

- There is one viewer for each canvas. The next file that you pick takes its place, together with the other files of that step
  (`[` and `]` in the viewer). Selecting another step changes nothing in it.
- `gate.md` is the review file of a gate. It has, in this order: the integration commit with its tests, the overrides, how
  the discussion ended, what the steps before the gate said, what you decided at this gate before, the choices, and at the
  end the exact paths of the files that the gate is about. A part that has nothing to say is left out. A file that the
  gate is to show but that cannot be opened is named with the reason, without its path.
- The Inspector and the viewer offer the same files as `gate.md`. What the workflow has the gate show is always among
  them, also the changes of one agent. Changes that it does not select are added only where the gate has nothing of its
  own to show. Where a text was cut, `gate.md` also names the file that has all of it, which may be the event log.
- Where two files have the same name, the step comes first in all three: `coder_1 · diff.patch`, and
  `coder_1 · i2 · diff.patch` from its second iteration.
- A file that a step is writing is read again about once a second, until the step ends. If it grew after that,
  or Rex could not read it again, the Inspector says `changed · open again`.
- While the viewer is open, the Inspector needs a pane of 100 columns. In a narrower one it makes room, and comes back
  when you close the viewer or widen the pane. `d` opens a decision in any pane.
- If a file cannot be shown, the canvas and the Inspector say which one, and which one was last opened from the canvas.
  `Esc` on the graph dismisses that.
- Only files that are in the folder of the run are opened, counted or previewed. A link that a step left there and that
  leads somewhere else is named, and stays closed. If such a link takes the place of the file in the viewer, that file
  is not read again: the viewer keeps what it had.
- Close the viewer when you like. It opens again only with the next file that you pick.

In an older Rex, or with `--no-fs`, the files open in a floating pager, and outside Rex in the canvas. The demo always uses those.

### Decide a gate

In a pane of 100 × 30 or more with the Inspector on, you decide in the Inspector. Otherwise, or when the facts of
a landing do not fit there, a card opens over the graph. Both take the same steps and keys. Nothing is selected at
first, and `Enter` then decides nothing. In both, `Esc` goes from the note back to the choices, and from those back to the
graph; if the pane changes its size meanwhile, you go on in the other one, and choose with a key press of its own.

A pending gate opens a card with a summary of the review, buttons for the files behind it, and the
choices with where each one leads.

- Select a choice with `1`–`9`, with its letter, with the arrow keys or with a click. This sends nothing: the choice is
  filled and marked with `❯`, and a button names what `Enter` does with it, for example `Enter · Accept`. Its key or a
  click on it again changes nothing. To go on, press `Enter` or `Space`, or click the button. A letter that the
  canvas uses itself (`a`, `d`, `i`, `p`, `r`, `v`) is never the key of a choice: use its number.
- A choice that goes back says how often it still can. One with no reopens or retries left warns before you write a note:
  it stops the run on a hold, and the note starts nothing. If the choice has other ways that go on all the same, it names
  them too.
- Some choices take feedback. Write it on the card, on as many lines as you need, and press `Ctrl-S`
  to send it. On the card, `Tab` goes to its buttons and files. Closing the card keeps your text until the gate is
  decided or moves on.
- Landing choices show the commit, its tests and every override. Press `y` to confirm. When no tests
  ran at that commit, press `A` to accept that first. If the run changes what the choice leads to while you confirm it,
  you are asked to review it again. A second click right after one that went a step further does nothing.
- A key that you hold down takes one step only. To use the same key for the next step, let go and press
  it again. Where the terminal does not report that you let go (Rex does not for the main `Enter` key),
  wait 2 seconds first or go on another way, for example with `Space` or the mouse.
- `v` opens the review file. `Esc` goes back from the confirm step, and closes the card from the
  choices. Neither decides anything.

If the gate moves on while its card is open, the card says **STALE** and decides nothing more. In a
pane smaller than 24 × 8 the card does not decide either.

### Notifications

`rex-wf notify` shows how you are told that a gate waits, a hold was raised or a run finished, and by which ways that can
reach you from a Canvas block and from a terminal canvas. It says what is set up, not what was delivered. With flags it sets it for this machine:

```sh
rex-wf notify --gate rex,macos,sound --finish macos   # --hold as before
rex-wf notify --gate rex,macos --hold rex,macos --finish none   # only when a run needs you
rex-wf notify --gate rex,sound --hold rex,sound --finish none   # the same with a sound, without Script Editor
rex-wf notify --gate rex --hold rex --finish rex      # back to the default: Rex only
```

`rex` is the Activity sidebar and needs an open canvas in a terminal: Rex takes no status from a Canvas block. Where runs
open in one, you see what waits in the **Workflow: Needs You** block, agents that wait still show in the sidebar by their own
panes, and `macos` or `sound` tells you the rest. For all of it: `rex-wf notify --gate rex,macos --hold rex,macos --finish rex,macos`.
`rex-wf run` says so when a run opens there, a new Canvas block has it in its last row until you do something in it, and `rex-wf doctor` lists
each event that nothing tells you of.
An alert names the workflow, the run and the step, never the task or what an agent wrote. On Linux there is no `macos` or
`sound`: use Needs You, a terminal canvas with Rex's Activity, or a [hook](#notification-hooks). `macos` (a notification) and `sound` are off until
you turn them on; they come from the background process, so they also work with the canvas closed, and
once per event however many canvases are open. Changes apply at once. macOS shows the notifications as
coming from Script Editor and may first ask you to allow them; if they are not allowed there, nothing says so, and what waits is
still in Needs You and the canvas. A notification that fails is only logged in the state folder; the run goes on. What you have been told is written to the run's folder first. While that
is not possible, nothing is sent; it is tried again as the run goes on. A hold that is cleared and raised again is told again.

#### Notification hooks

A workflow can also tell a program or a web address. Hooks belong to the workflow, not to a step: add them
under **Workflow settings** (`,`) in the editor, or in the file:

```json
"notifications": [
  { "id": "pager", "events": ["gate", "hold"], "target": { "type": "command", "argv": ["./notify.sh", "--now"] } },
  { "id": "chat", "events": ["finish"], "idempotent": true, "max_retries": 3,
    "target": { "type": "webhook", "url": "https://example.com/hook", "headers": { "X-Team": "core" } } }
]
```

- **Events**: `gate` (a gate waits for you), `hold` (a step is held, a loop ran out, an output leads nowhere, or
  the run stalled), `finish` (the run completed, failed or was stopped).
- **Command**: `argv` runs as it is written, in the project folder, with no shell and no `{{…}}`. The
  notification is JSON on stdin; `WF_HOOK_DELIVERY_ID`, `WF_HOOK_EVENT`, `WF_HOOK_ID`, `WF_RUN_ID` and
  `WF_WORKFLOW` are in the environment. `env` adds more. `timeout_sec` is 30 unless you set it (up to 300).
- **Webhook**: the same JSON as one `POST`. Any 2xx answer is a delivery; redirects are not followed.
  `timeout_sec` is 15 unless you set it. `Content-Type`, `Idempotency-Key` and your `idempotency_header` are
  the hook's own: `headers` cannot set them.
- **In order**: a hook is told one thing after the other. While one waits to be repeated, the next waits too;
  other hooks go on.
- **Sent once**: a delivery that failed (the program could not start or ended with another exit code than 0, the
  address refused) is not repeated by itself. One that was cut short, that took too long after it was begun, or
  whose command was ended by a signal is `unknown`, because it may have arrived. If the receiver takes the same delivery id twice as one, set `idempotent` and
  `max_retries` (up to 5): rex-wf then repeats it under the same id (`Idempotency-Key`, or `idempotency_header`).
- **Never in the way**: the run does not wait for hooks, and one that fails does not fail the run. `rex-wf status`
  and the canvas say so.

```sh
rex-wf hooks --run <id> [--json]                    # what became of each, also after the run ended
rex-wf hooks retry --run <id> <delivery_id | --all> # send again what failed or is unknown
```

The preview, the launch confirmation and the one of Rex's command palette list the hooks, and the names (not the
values) of `env` and `headers`. `rex-wf preview --json` also has the whole workflow in `workflow_json`, values
included, because `plan_sha` covers it: treat that output as secret when a hook holds one. The values are plain text
in the workflow file and in the run's folder (which only you can read): do not commit a secret there; let a command
read it from where you keep it.

### Live logs

Click a running Command, Script or Test (or press `Enter` on it) to follow its log in a floating pane,
with its status and elapsed time. When the step ends, the pane shows the exit code and stays open until
you close it.

- `↑` `↓`, `PgUp` / `PgDn` or the wheel scroll back; `G` follows the end again; `q` or `Esc` closes.
- Closing the pane, or the canvas, never stops the command. Stopping the run does not either: the pane
  then says so and goes on.
- The pane stays on the iteration you opened. After a retry it says which one replaced it; click the
  step again for the new log.
- Only the end of a very large log is shown (the last 5,000 lines or 1 MB), with the path of the whole file.
- Colours and other control sequences in the output are removed.

Outside Rex the log opens inside the canvas. `rex-wf log <node> [--run <id>] [--iter <n>]` opens it from
any terminal. The log of a step that has ended is among its files: `v`, or `Enter` in the Inspector.

### Editing with the mouse

`rex-wf canvas --edit <workflow>` (or `Edit` on Home) opens the editor. Everything below also has a
key; `?` lists both.

The editor lays the graph out for you after every change. Positions are worked out when the graph is
drawn, to suit the width of the pane, and are not saved: opening or resizing never changes the file.

- **Keys** (bottom row): `+` add, `enter` edit, `c` connect, `a` all routes, `u` undo, `s` save or `r` run, `?` for the
  rest: `U` redo, `L` layout, `0` fit, `,` settings, `V` validate, `d` delete. You can click a key there. The top row says how
  many steps there are, what is wrong, and whether the file is saved.
- **Workflow settings** (`,`): name, description, how agents are laid out, how many run at
  once, and the [notification hooks](#notification-hooks). `Ctrl-S` applies them as one undo step.
- **Set up a step**: click it (or `e` / `Enter`). Its form opens, as a popup, or beside the graph from
  145 columns. See [Setting up a step](#setting-up-a-step).
- **Insert**: select a step, then click a `+` on one of its lines to put a step there, or the `+` under its card to add a
  branch beside it. Where one line leads to several steps, drop a step on the name of the branch that you mean. Each change, with its connections, is one undo step.
- **Name a line**: click its label for the line's form: where it goes, label, loop limit, what happens
  when the loop runs out, delete (`x` lists every line of the selected node). A line without a label of
  its own shows its output's name where there is a choice.
- **Add a step**: `+` lists what there is. Click an item, or press its key, to put it after the
  selected step, before it, or on its own (`Tab` or a click at the top of the list chooses), or drag it onto a
  line or a `+`. `t` keeps the list open as a toolbox on the left. The items are starting points for
  the same few node types:

  | Group | Items |
  |---|---|
  | AI | **Agent** · **Custom Agent** (pick or create one) · **Existing Agent** (a pane you already have open) |
  | Automation | **Command** · **Script** (several lines) · **Test** (its result shows at the land gate) |
  | Control | **Human Gate** · **Join** · **Wait / Signal** |
  | Output | **Report** · **End** |
- **Connect**: drag a node's `├─●` handle onto another node. Each handle is one output port (`●`
  on the border when a line runs right next to it). A connection that closes a cycle becomes a loop
  and opens its form on the limit.
- **Reorder**: drag a node up or down among its parallel siblings (`J` / `K`). Drag a node with no
  edges onto a line to insert it into that edge.
- **Pan**: drag empty space, use the wheel, or drag with the middle button. `0` fits the
  graph in the pane (there is no zoom). Panning is never saved.
- **Menus**: `[1]`, `[Enter] ok`, `[y] yes` and the other bracketed keys are clickable. A click outside
  a menu closes it.
- `Esc` while dragging cancels the drag.
- **Older files** in which every node has saved coordinates keep them, and dragging moves a node
  freely. `L` (**Layout**) switches such a file to automatic layout in one undo step.

### Setting up a step

Everything about a step is in its one form. Nothing changes until **[ Apply ]** (`Ctrl-S`), which is one
undo step. **[ Cancel ]** drops the changes. `Esc` or a click on empty canvas closes the form too, but
asks once when there are changes. `i` opens the form of the selected step and closes it again, except in a
text, where it is a letter. `Tab` goes from control to control, `←` `→` change a choice, and what is wrong is
written under its control until it is put right.

- **Agent**: a name from the agent list. Model, effort, permissions and role instructions show whether
  they are *inherited* from that agent or *overridden* for this step; **[ Reset ]** goes back. Changing a step
  never changes the shared agent: only **Edit for every step** does.
- **Run in**: a new pane; an existing pane, picked from the agent panes that are open now (the file
  keeps a slot name, not the pane, and you confirm the pane when you run it); or the pane of an earlier
  step.
- **Task**, and other long texts: type or paste several lines. **+ Insert variable** lists what you can
  use there and puts it at the cursor: results of the steps that run before it
  (`{{nodes.coder.diff}}`), the run, its parameters, and in a command also `$WF_…`. The list only has
  what `rex-wf validate` accepts at that step. Put quotes around shell variables that may hold spaces.
  **Preview** says what each variable stands for, and **Open in $EDITOR** opens a pane for longer work.
- **Outputs & routing**: each outcome an agent can report, where it goes, and for a loop how often and
  what then. A gate has the same for its choices, with their notes and keys; a command for success and
  failure, or for [its own verdicts](#verdicts-and-data-of-a-command).

### Commands and scripts

A command step runs one of these. Its form shows them as **Run**:

- **Inline script** (`cmd`): text that `sh -c` reads.
- **Script file** (`argv`): a file, what runs it (**Auto** goes by its `#!` line and its name) and its
  arguments, one per line.
- **Command + arguments** (`argv`): a program and its arguments, one per line.

```json
{ "id": "bench", "type": "shell", "argv": ["python3", "scripts/bench.py", "--name", "{{run.input}}"],
  "cwd": "worktree:coder", "subdir": "tools", "env": { "MODE": "fast" } }
```

No shell reads `argv` or `env`: spaces, quotes, `$` and `*` arrive as they are, so `{{…}}` works there and
`$WF_…` does not. In the form, a line in double quotes is a JSON string: `""` is an empty argument. A
command with `{{…}}` is not converted between an inline script and arguments, since its values would then be
read as shell text, or no longer be; the form starts an empty one, and has the old one when you go back.

| Runs in | `cwd` | |
|---|---|---|
| Repository | `repo` | the default; landing always runs here |
| Merged results | `integration` | test steps always run here |
| Agent worktree | `worktree:<step>` | sees that agent's files, also those not committed |
| Run folder | `run` | `{{run.repo}}/…` names a file of the repository |
| Step iteration | `iteration` | a new folder for each pass |

`subdir` is a folder inside that one; a link that leads out of it is refused. In an agent's worktree a
command never runs at the same time as that agent, a step that reuses its session or another command there:
the later one shows `queued`. What a command changes there is part of the agent's next result.

A command that timed out, or that a Retry replaces, is ended before its step goes on or starts again, also
when the daemon was restarted meanwhile. If rex-wf cannot tell whether a process is still that command, it
holds the step and names the process instead of ending it.

Script files that a command names are part of the launch plan. The preview lists them with their SHA-256,
and `run --expect-plan` refuses (exit 3) when one changed since. For a step in the merged results or an
agent's worktree that is the committed file, because the checkout is made from the commit; the preview warns
of edits that are not committed. A script edited while the run is under way is still run, with a warning. This reads the command, not the script: files that a script loads itself,
and names that only a run can fill in, are not covered.

#### Verdicts and data of a command

By default a command's exit code decides: 0 goes to `ok`, anything else and a timeout to `fail`. With
**Result: Structured JSON** (`"result_mode": "json"`) the command says itself how it went, and hands values to
later steps:

```json
{ "id": "bench", "type": "shell", "argv": ["python3", "scripts/bench.py"], "result_mode": "json",
  "verdicts": ["pass", "regress", "invalid"],
  "data_schema": { "latency_ms": { "type": "number" }, "passed": { "type": "boolean" } } }
```

Before it exits with 0, it writes one JSON object to the file named by `$WF_RESULT_FILE`. Write another file
first and rename it, so that a crash leaves no half of one:

```python
out = os.environ["WF_RESULT_FILE"]
with open(out + ".tmp", "w") as f:
    json.dump({"verdict": "pass", "data": {"latency_ms": 12.4, "passed": True}, "summary": "12.4 ms"}, f)
os.replace(out + ".tmp", out)
```

- `verdict` is one of `verdicts` (without any: `ok`), and each has its own line to a next step. `data` and
  `summary` may be left out. A step that has `{{arrivals}}` is told the summary, unless the command failed.
- `data_schema` names the fields and their types: `string`, `number`, `boolean`, or `node_ref` (the id of a
  step). Agents may use them too. Later steps read a value as text: `{{nodes.bench.data.latency_ms}}`, or
  `$WF_DATA_BENCH_LATENCY_MS` in shell text.
- As with agents, a verdict may need `requires_data` and `requires_files` (files in `$WF_NODE_ITER_DIR`).
- Nothing is read before the command has ended. A nonzero exit or a timeout is always `fail`, whatever the
  file says. The time limit holds also while no daemon runs: a command that goes on past it is ended all the same.
- After exit 0, a file that is missing, larger than 256 KiB, not such an object, or not what the step declares
  holds the step, and the hold says why. Fix the command and **Retry**; or correct the file and **Clear the
  hold**, which reads it again; or complete the step by hand with one of its verdicts.
- Test and landing steps always go by their exit code.

### Waiting for something outside

A **Wait / Signal** step (`"type": "wait"`) stops its path until something outside the run has happened: a cluster
job, a CI pipeline, a deployment. It has no pane and no process, so it can wait for weeks, and it does not call
for you.

```json
{ "id": "job", "type": "wait", "signal": "cluster.finished", "timeout_sec": 604800,
  "data_schema": { "energy": { "type": "number" } } }
```

Whatever it waits for says so with one command, for example at the end of the job script:

```sh
rex-wf signal --run <id> --started-at <iso> --node job --iter 1 --signal-id "$JOB_ID" --data energy=-12.4 --summary "converged"
```

`rex-wf status`, the canvas (`Enter` on the step) and the Monitor block show that command for the step that waits.
The data that the step declares is in it by name only (`--data energy`), with the types beside it: add `=` and the value to
each, or leave one out. Until then `rex-wf signal` refuses the command.
In a small pane, scroll it with `↑` `↓` in the canvas, and with `PgUp` `PgDn` or the wheel in the Monitor.
It starts the daemon if none runs, and has to be run on the same machine.

- **Two ways on**: `received`, and `timeout` once `timeout_sec` seconds have passed (`0`, the default: no limit).
  The time counts from the start of the step, also while no daemon runs.
- **Once**: give each signal an id of its own. The same id for the same iteration again answers `duplicate`,
  exits 0 and changes nothing, so a sender may repeat it. The same id for another step or iteration is refused.
- **Never the wrong run**: the command that is shown has `--started-at`, the time at which the run began. With it,
  a signal is refused when a later run has the same id by then. Copy it from there. A script that leaves it out
  signals **whichever run has the id now**, also a later one than it was written for: `rex-wf signal` then warns on
  stderr, and sends it. Every other control (`pause`, `resume`, `stop`, `recover`, a decision) always goes to the
  very run that was seen.
- **Never the wrong round**: a signal for an iteration that does not wait now (not reached yet, over, timed out)
  is refused with the reason and a nonzero exit. It is not kept for later.
- **Data** is checked against `data_schema`. Without one, any key goes that matches `^[a-z][a-z0-9_]{0,31}$`: a
  lower-case letter, then up to 31 lower-case letters, digits or `_`, as in `--data final_energy_ev=-12.4` (not
  `finalEnergy` or `final-energy`). Each key once; its value is any text. Bad data is refused and the step waits on.
  A field that the signal leaves out is not an error. Later steps read `{{nodes.job.data.energy}}` or
  `$WF_DATA_JOB_ENERGY`, and those with `{{arrivals}}` are told the summary. If such a variable may stand for the
  data of two steps (`$WF_DATA_A_B_C`: `b_c` of `a`, or `c` of `a_b`), validation says so: write `{{nodes.a.data.b_c}}`.
- **By hand**: `r` on the step completes it on either way.

### Custom agents

Wherever you choose an agent, in the editor or for a role on Home, the same list opens. Type to
search it. It holds the workflow's own agents, the project library in `.rex-wf/agents/`, and each
provider's default and installed agents or profiles.

**+ Create custom agent** asks for a name, provider, model, effort, permissions and role instructions
and saves `.rex-wf/agents/<name>.json`, ready for any workflow in the repo. In a step's form, **Save as
reusable** does the same with the step's current settings. Settings the form does not show, such as
`env` and `mcp_config`, are kept when you save an agent again.

### Reading the graph

Every step has the same quiet card. A small sign says what it is, and the second line says how it is doing. Only
what is at work (`●`, blue), needs you (amber) or failed (red) has a strong colour.

| Sign | Step | Sign | Point on the way |
|---|---|---|---|
| `◉` | agent | `○` | start |
| `>_` | command, script, test | `⊕` | join, on the border of its stage |
| `◇` | gate | `≡` | report |
| `◷` | wait | `◎` `⊘` | end, a way to stop the run |

The way the run goes when all goes well is one straight line. Steps that run in parallel stand in one frame,
`Parallel · 3`. A step that repairs something is above the step it answers, and a gate that a failure leads to is
below it. A run draws the last transition and the routes of the step you select (`Esc` follows the run again); **`a`** draws
every route, and no card moves. Where the pane is too narrow, whole steps are left out and counted on the line:
`‹ 2 ─`, `─ 3 ›`, or `end ›`. Click one of these to go there.

`g` switches between text characters (**cells**) and drawn cards and lines (**pixels**), in terminals with
Kitty graphics. `REX_WF_PIXELS` sets how a canvas starts:

| Value | Starts in |
|---|---|
| `auto` (default) | cells for now, until the drawn ones have been checked by eye in the Rex app |
| `1` | pixels, if the terminal supports them |
| `0` | cells |

In the run monitor, a spinner turns on each step at work, and a quiet dot runs along the lines that
started it. A bright dot crosses a line once when a step hands over, also back along a loop. A step that
starts to need you blinks a few times, and one that finishes well shows its check mark for a moment.
Nothing moves while the run waits or has ended, or while another pane has the focus.
`REX_WF_REDUCE_MOTION=1` turns all of this off; states and times still update.

The canvas gets mouse events per cell, with no hover, so handles and targets are shown only while
you drag. Set `REX_WF_DOUBLE_CLICK_MS` (100–3000, default 400) if double-clicks are missed.

## Templates

`rex-wf new <template> [--coders a,b,...] [--role id=agent]... [--model id=m]... [--effort id=e]... [--profile id=p]... [--gates plan,escalate,land] [--plan] [--attach] [--synthesizer panel_<n>|new] [--max-rounds n] [--param k=v]... [--out file] [--force]`
generates and validates a ready-to-run workflow. Without `--out` it prints to stdout.

| Template | Kind | What it does |
|---|---|---|
| `solo` | lands code | One agent in a worktree → check loop (max 3) → land gate → land |
| `pair` | lands code | Coder + reviewer, revise loop → test → land gate → land |
| `discuss` | report | Two agents trade bounded rounds (`reply` / `agree`) → synthesize → gate → report. `--max-rounds 2`..`20` sets the limit (default 4; a round is one message from each). `--attach` borrows your panes |
| `panel` | report | Several agents review or research in parallel → synthesize → report. `--attach` asks agents you have open |
| `team` | lands code | Planner → parallel worktree coders → reviewer (targeted revise loops) → integrate → test → land gate → land |
| `race` | lands code | Several models solve the same task in parallel (optional `--plan`) → judge picks a winner → integrate → test → land |
| `lead` | lands code | A head agent dispatches a fixed helper pool each round → per-round integrate → 8-round cap → land |
| `gated` | lands code | `team --gates plan,escalate,land`: plan gate, review-exhaustion gate, test-failure gate, multi-choice land gate |

See [examples/attached-panel.json](examples/attached-panel.json) for a three-pane panel that
reuses open tabs (replayed with scripted agents by `sh test/e2e/run-project-cases.sh`).

`pair` reviews with another model only when it has one: by default `claude` codes and `agy` reviews, and an agent CLI that is
not installed is replaced by one that is. With one CLI both roles use it. Choose them yourself with
`--role coder=… --role reviewer=…`; the preview names the agent of each role.

`--model`, `--effort` and `--profile` set one thing for one role, over its agent, in `new`, `preview` and `run` (repeat
them for more, with one value of each for a role). `--last` keeps them for every role whose agent stays the same, also when
you change the others with `--coders` or `--role`:

```sh
rex-wf run discuss --coders claude,codex --model agent_a=opus --effort agent_a=xhigh --profile agent_b=deep
```

- The role is a step that rex-wf starts an agent for, also `coder_1` or `panel_2`. A step that goes on in its session, such
  as `synthesize` of `discuss`, gets the same. An open pane keeps the settings that it was started with.
- `--profile` is a native agent of Claude or Agy, or a profile of Codex (`$CODEX_HOME/<name>.config.toml`). Codex takes its
  effort from there only (`model_reasoning_effort`), so `--effort` is refused for it.
- For settings to use again, write `.rex-wf/agents/deep.json`, e.g. `{"provider": "claude", "model": "opus", "effort": "xhigh"}`,
  and pass `--role agent_a=deep`. They are for templates only: a saved workflow has its settings in its file.

The preview and the box that Home shows before a run name the model, effort and profile of every role. `(default)` means that
rex-wf passes nothing and the settings of the agent CLI decide.

`--coders` takes `claude`, `agy` or `codex`, or the name of an agent defined in
`.rex-wf/agents/<name>.json`. It accepts 1–N coders for panel, team, race and lead. To see a
template's full graph, print it with `rex-wf new <template>`.

## How agents share context

rex-wf keeps **state on disk and treats provider sessions as caches**. Any node can be resumed or
restarted fresh without losing run state. It keeps its provider: to use another one, start a new run.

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
# Start the agents you want to borrow in Rex panes (claude, codex, agy), then list them:
rex-wf panes             # <block id>  <session> · <pane> · <agent> · <state>   (--json for scripts)

rex-wf run template:discuss --attach --input "Should we split the API package?" \
  --bind agent_a=<block id of pane A> --bind agent_b=<block id of pane B>
```

`rex-wf new panel --attach` asks agents you already have open the same question. Its slots are
`panel_1`, `panel_2` and so on, one per `--coders` entry or per bound pane:

```sh
rex-wf run template:panel --attach --input "Which parser should we use?" \
  --bind panel_1=<block id> --bind panel_2=<block id> --bind panel_3=<block id>
```

The synthesis goes to one of the panelists, by default `panel_1`. That agent then judges its own
answer too, so the preview and the report both say so. `--synthesizer panel_2` picks another one, and
`--synthesizer new` starts a separate agent (only in a Git repository).

Every slot must be bound when the run starts, to a live pane with an agent in the foreground. A
pane showing a bare shell is refused. So is a pane that `rex split --host` runs on another machine: a task
is a file here, which an agent there cannot read. While Rex does not say which host a pane is on (Rex 1.1
cannot without a state directory), nothing is typed into it and Rex is asked again. Home, the editor's `R` and **Workflow: Run…** in the Rex
palette let you pick the panes from a list instead of typing block ids; block ids are never saved
in a workflow file or in the remembered choice.

Attached agents get their role and instructions inside `prompt.md`. The optional
[skill](#optional-agent-skill-for-attached-panes) teaches them the finish protocol up front.

If a borrowed pane dies, rebind the slot from the canvas: `r`, then **Rebind slot**, then pick the
pane from the list. Or run `rex-wf recover --run <id> <node> rebind --block <block_id>`.

`rex-wf clean` never closes attached panes, nor a pane of this run that another active run has borrowed.

### Combining replies you already have

When several open agents have already answered, **Combine replies…** in Home copies those answers and has
one other agent combine them. The tabs are only read: nothing is typed into them, then or later in the run.

1. Pick a tab that has answered. One that is working or waiting for you is refused.
2. Read the copy. It opens with the tab's **last answer** selected (what the agent wrote since your last
   message, its steps included); the rest is dimmed and left out. `s` and `e` set the first and last
   line to keep, `a` takes everything, `Enter` keeps the selection, `x` leaves the tab out.
3. Pick more tabs (up to 8), then `d`.
4. Choose who combines them: a new agent (in a Git repository), or an open agent that gave none of them.
5. Check the preview and start.

A full-screen agent such as Claude Code keeps only its visible screen in Rex, so only that can be copied.
The copy, the preview and the prompt then say that the reply **may be cut off**.

What is copied is text selected from the terminal, not a file that the agent wrote: an answer that only sums up a longer one
is copied as the summary. So read each copy before you combine it. Where several agents are to do work that others build on,
start a [`panel`](#templates) instead: each panelist writes an `output.md` in the results of the run, and the synthesis is given those files.

The last answer is found by the marks Claude Code, Codex and Agy draw around prompts and the input box.
If its start is not recognised, everything before it is kept and the copy says so: read it before you
start, since a whole session can hold your account's email and earlier prompts. The number of lines kept
and copied is shown in the copy, the preview and the prompt. A tab that shows nothing above its input box has
no answer: an unsent draft in the box is never taken for one. `a` in Home and `--all` below still copy
everything. If the agent in a tab is replaced or started again during the copy, you are asked to pick it again.

The run keeps the copies in its results, so its folder can only be opened by your account. Two refusals
protect the tabs the answers came from:
- An open agent is not started on the replies while a rex-wf daemon from before this was added is running. Finish
  or stop its active runs first, with the rex-wf that started it, and stop it only when **no run is active**: see
  [Upgrade and roll back](#upgrade-and-roll-back).
- A run that has lost the record of where its replies came from takes no other pane.

From the command line:

```sh
rex-wf panes --any-host                                  # the block ids; a tab on another host can be read too
rex-wf replies --out /tmp/answers <block id> <block id>   # the last answer of each tab, one text file per tab; trim or delete the files
rex-wf replies --all --out /tmp/sessions <block id>       # everything the tab holds
rex-wf preview synthesize --replies /tmp/answers
rex-wf run synthesize --replies /tmp/answers --input "Which design is safer?"
rex-wf run synthesize --replies /tmp/answers --attach --bind synthesize=<block id>   # an open agent does it
```

The texts are part of the plan you confirm (`plan_sha`), are stored with the run under `inputs/`, and never
go into a workflow file. The agent gets them as quoted material that it must not take instructions
from, and `{{…}}` in them is left as it is. Together they may be at most 128 KB.

### Runs outside Git

A report workflow between open agents also runs in a plain folder, for example `~/Projects`:
`discuss --attach`, `panel --attach` with a panelist as synthesizer, `synthesize --attach`, or your own workflow whose
agents are all attached. rex-wf writes nothing into that folder and does not scan it: run files go to
`~/.local/state/rex-wf/runs/<run>/`, and prompts carry no repo map and no bridged instruction files.
Anything that needs a repository (new agents, worktrees, integration, landing) is refused with the
nodes that need it, before anything is created.

Attached agents pass their answer to `rex-wf done … --output-stdin`, and rex-wf writes the files.
The command still runs inside the agent's own sandbox. Codex's default sandbox only allows writes
below its folder, so outside Git it blocks `done`, which then tells the agent to ask you to approve
running it outside the sandbox. To avoid the question, start that Codex with
`codex --add-dir ~/.local/state/rex-wf/runs`; it can then write to the files of every run outside Git.

## Landing safety

Code-landing templates end in an integration branch, a test step, a land gate and a `land` step.
rex-wf never lands unless you approve the exact commit:

1. Coder snapshots are merged onto `wf/<run>/integration`, and the tests run there.
2. The land gate shows the **actual integrated diff**, pinned to the integration commit's SHA.
3. Any choice that can reach `land` without passing another gate asks you to **confirm in a second
   step** on the [decision card](#decide-a-gate). It shows the commit, the number of commits, the test
   status and every override. Press `y` to confirm, or `n` / `Esc` to go back. Templates cannot turn
   this off.
4. The approval is pinned to that SHA (`WF_APPROVED_SHA`). If the integration branch moved after
   the gate opened, the decision is refused, and gate.md and the diff are regenerated for you to
   review again.
5. `land` checks that the main checkout is on the base branch, then runs
   `git merge --ff-only "$WF_APPROVED_SHA"`. It never force-merges, and a conflicting dirty tree
   stops it.

**Overrides.** When you choose an override path at a test gate, or complete a node by hand, the
run records it per SHA, and the confirm step shows it.

There is **no** `approve` or `reject` CLI command. Gates are decided only by a key or a click
on the card in the canvas, so agents cannot approve their own work. This guards against mistakes. It
is not an OS security boundary.

## Recovery

Select a stuck node and press `r`:

| Menu item | When |
|---|---|
| **Resume session** | The pane died or never started. Resumes the same session with full launch flags. |
| **Restart fresh from disk** | Starts a new session rebuilt from the Context Pack, `notes.md`, handoffs and arrivals. |
| **Retry the command** | Shell nodes. |
| **Complete manually → fire "port"** | You did the work yourself. It is logged as an override and never offered on gates. |
| **Re-integrate on the new base** / **Stop the run** | The base branch moved; see below. |
| **Clear the hold (I fixed it)** | After you fixed the cause of a hold, such as a result file that could not be used. |
| **Rebind slot "x" to another pane…** | Attach nodes. |

From a shell, run `rex-wf recover --run <id> <node> <resume|restart|retry|complete|clear|reintegrate|rebind> [--port P] [--block B]`.

## Optional: Rex palette actions (plain Lua)

`rex/lua/rex_workflow/init.lua` is a single plain-Lua module. It has no plugin manager and no
background process, and it changes no Rex settings. It adds six palette actions in the
**Workflow** category. Start with **Workflow: Open**:

| Action | What it does |
|---|---|
| `workflow_open` (**Workflow: Open**) | The main entry point. Opens the rex-wf home screen (`rex-wf` with no arguments) in a new window, in the focused pane's folder, or focuses the Home pane an earlier `workflow_open` placed in this session (a `workflow_canvas` pane that fell back to Home is not reused). Home lists what needs you, running runs, this repo's workflows, templates and recent runs. |
| `workflow_canvas` | Opens `rex-wf canvas` in this session, or focuses it if it is already open. Unless exactly one run is active, that shows Home. |
| `workflow_run` | Works in any folder, and in a git repo with no `.rex-wf` yet. It lists this repo's last started choice first ("Last: Solo (codex)"), then the saved `.rex-wf/workflows/*.json`, then Solo, Pair, Discuss, Panel, More templates… (team, gated, race, lead) and Try a sample run. It shows `rex-wf preview --json` before anything is written. If more than one agent CLI is installed, it asks which one runs the template. For Discuss it asks "Use open agents" (pick two different open agent panes; their ids are passed as `--bind` and never saved) or "Start new agents". For Panel it asks "Ask open agents" (pick two or more panes, then who writes the synthesis) or new agents. Outside a Git repository it offers only these two with open agents, and the sample run. Then it asks for the task and shows a confirmation titled with the preview summary, with one row per role naming its agent and, for open agents, the pane picked for it (`agent_a → Codex · pane "work"`; a node reusing another's session says `shares worker's worktree`): **Start**, **Edit settings** (agent, and the test command when a test step is exactly one `{{params.<name>}}`, the first such step even when other test steps run fixed commands; leave the command empty to skip tests), **Save as workflow** (`rex-wf new … --out .rex-wf/workflows/<name>.json`, which never overwrites; agents inferred from picked panes are saved as `--role`, the panes are not) or **Cancel**. Start re-checks the chosen panes (a pane that is gone is picked again) and runs `rex-wf run … --expect-plan=<plan_sha>` in a new window, so the run refuses to start if the plan changed since you confirmed it. The window closes when the run starts and stays open as a shell if the run fails. Once the engine has created the run's session, it switches you to it. Sessions on another host are refused. |
| `workflow_gates` | Selects the exact pending gate and iteration in its canvas. Decisions stay in the canvas. |
| `workflow_needs_you` (**Workflow: Needs You…**) | Shows blocked, quiet and held nodes and pending gates across runs with repo, workflow, reason and destination. |
| `workflow_focus_blocked` | Focuses the next pane that needs you: first blocked or held agents, then quiet agents, then the canvas for pending gates. Press it again to cycle. Attached panes in other sessions work too. |
| `workflow_return_canvas` (**Workflow: Return to canvas**) | Goes back to the canvas that opened this agent pane, in any session on this machine, as you left it. From any other pane it goes to the canvas you left last. Bind a key with `keys = { workflow_return_canvas = "…" }`. |

Install it with consent. The installer shows the two lines before it writes anything, and backs up
your `init.lua` first:

```sh
rex-wf init-lua --print            # show the lines only
rex-wf init-lua                    # show them, then ask y/N (refuses without a TTY unless --yes)
rex-wf init-lua --plugin           # also register the blocks for Rex 1.1 (see below)
rex-wf init-lua --yes --keys leader            # also bind ctrl+alt+shift+w then o / c / r / g / b
rex-wf init-lua --update           # replace the block after moving the checkout or node
rex-wf init-lua --uninstall        # remove the block (backup kept as init.lua.bak-<timestamp>)
rex-wf init-lua --rollback --print # preview restoring the latest backup
rex-wf init-lua --rollback         # restore it after confirmation
rex-wf init-lua --rollback /path/to/init.lua.bak-20261221-120000
rex config reload                  # optional, when you are ready
```

The installer shows removed and added lines before asking. `--yes` accepts the change
without prompting. Rollback restores the **whole file**, including unrelated edits in
the backup. Each change backs up the current file beside its real target, preserves a
symlinked config and replaces the target atomically. If Rex is installed, the installer
runs `rex config check` on the result. A failed check restores the previous file or
removes a newly created one. If Rex is missing, check the config after installing Rex.
Only you decide when to reload.

The block goes between `-- >>> rex-wf` / `-- <<< rex-wf <<<` marker comments in Rex's
`init.lua`. That file is `$REX_CONFIG`, else `$XDG_CONFIG_HOME/rex/init.lua`, else
`~/.config/rex/init.lua`. Use `--config <path>` to choose another file. The block looks like this:

```lua
package.path = "/abs/rex-workflow/rex/lua/?.lua;/abs/rex-workflow/rex/lua/?/init.lua;" .. package.path
require("rex_workflow").setup({ bin = "/abs/rex-workflow/bin/rex-wf", node = "/opt/homebrew/bin/node" })
```

`node` is recorded because the Rex server may run without your shell's `PATH`. Change it with
`--node <path>`. The palette actions run rex-wf on exactly this node (the checkout's entry point,
as `bin/rex-wf` does, or `bin` itself with `REX_WF_NODE_BIN` set to it), even when an earlier
folder on `PATH` holds another one, and so does the run Home or the editor starts; the rex-wf a run's
panes and shell steps start (`rex-wf done`, `"$REX_WF_BIN" refs`, the canvas) runs on the daemon's
node, passed as `REX_WF_NODE_BIN`. For the same reason
the folders holding `rex`, `claude`, `codex` and `agy` on your `PATH` are recorded as
`path = "…"`, in your `PATH` order; run `rex-wf init-lua --update` after installing one elsewhere.

`setup` also accepts these options:
- `keys`: `false` (palette only, the default), `"leader"` (`o` home, `c` canvas, `r`, `g`, `b`),
  `"direct"` (`ctrl+alt+shift+o` home, `ctrl+alt+shift+w` canvas, `ctrl+alt+shift+r/g/b`), or a
  table that maps each action to a key.
- `leader`: the leader key, `ctrl+alt+shift+w` by default.
- `state_dir`: the rex-wf state folder. `rex-wf init-lua --state-dir <dir>` writes it.
- `server`: a Rex server address, for an isolated server only. rex-wf and the panes the actions
  open get it as `REX_SERVER` and `REX_WF_REX_SERVER`. `rex-wf init-lua --server <addr>` writes it.
- `env`: extra environment (string values) for rex-wf and the panes the actions open, for example
  `env = { REX_WF_PROVIDERS = "codex" }` to offer only Codex even when other agent CLIs are on PATH.

Limits of the Rex Lua API (Rex 1.0.2-preview.3):
- There is no notification call, so messages appear as a one-item palette list. Empty states
  ("no gate is waiting on you", "nothing needs you right now") are shown in the palette when an
  app is connected. The
  action also returns `{ message, shown, reason }`, so `rex do workflow_gates` run without a
  connected app prints the message with `reason: "no_client"` instead of succeeding silently.
- Config files have no `rex.sleep`, so `workflow_run` waits for the new session by running `sleep`
  through `rex.exec` (12 seconds at most).
- A Rex action has 30 seconds, so `workflow_run` runs one `rex-wf preview` per confirmation (plus one
  after the agent or pane picks), with short exec timeouts (`preview_timeout`, `panes_timeout`,
  `save_timeout` setup options). Each prompt can also be answered by an action argument (`cwd`,
  `workflow`, `preset` (a template, or `last` for the repo's remembered choice), `coders`,
  `test_cmd`, `input`, `confirm` = start|save|cancel, `save_as`, `attach` = open|new, `synthesizer`,
  `bind` = the panes' block ids in slot order, comma-separated; `bind_a` and `bind_b` still work). When no app is connected to answer a prompt, it returns
  `{ failed = true, reason = "no_client" }` and starts nothing. A scripted call (`rex do`) never
  switches sessions; from the palette, the app moves to the new run's session.
- The gate and Needs You pickers select the item in an existing canvas and bring its pane forward.
  They open an exact-target canvas when needed and refresh the picker if the choice becomes stale.
- The actions read `runs.json` first. They run `rex-wf status --all --json` only when a run is
  active, so a palette action never starts the daemon for nothing.

## Optional: blocks for Rex 1.1

`rex-wf init-lua --plugin` adds a third line, which registers the rex-wf plugin with Rex:

```lua
if rex.plugin then rex.plugin{ name = "rex-wf", command = { "/opt/homebrew/bin/node", …, "plugin" } } end
```

After `rex config reload` Rex has four more block types:

| Block | What it shows |
|---|---|
| **Workflow: Home** (`com.rexwf.home`) | What needs you, active runs, saved workflows with what they consist of, what you can start (Solo, Discuss, Panel, `More…` for the list of all templates, a new workflow, open agents, the demo), and recent runs. A part with nothing in it is left out. `{"repo":"<folder>"}` limits all but what needs you to one repository. Without it, you see the active and recent runs of all, and the workflows of those used last. |
| **Workflow: Needs You** (`com.rexwf.needs_you`) | Decisions, blocked or quiet agents, holds and stalled runs, in all repositories: which step of which run, for how long a decision or a hold has waited, and on the line below what it is about. With entries from several repositories, it says which one each is in. |
| **Workflow: Monitor** (`com.rexwf.monitor`) | The live steps of one run (`{"run":"<id>"}`), or of all active runs: state, name, provider, and time or what each waits for, in the same columns as the list of the canvas. |
| **Workflow: Canvas** (`com.rexwf.canvas`) | The canvas of one run (`{"run":"<id>"}`), or of the active run when you name none. |

**A run now opens in a Canvas block**, and so does one that you open from Home, Needs You or Monitor. It is the canvas that
you know from the terminal: graph, list, Inspector, decisions and the file viewer beside it, with the same keys. It
replaces the terminal pane and the Monitor that a new run had below it.

```sh
rex block new com.rexwf.home '{"repo":"~/code/my-app"}'
rex block new com.rexwf.needs_you
rex block new com.rexwf.monitor '{"run":"my-run"}'
rex block new com.rexwf.canvas '{"run":"my-run"}'
rex block call -b <block> list '{}'               # the same as data
```

In Home, Needs You and Monitor:

| Key | Action |
|---|---|
| `Enter`, `o` | Go to the agent's pane, or to the decision in the run's canvas. In Home: open the decision card, the canvas of a run, the launch of a workflow, or the summary of a run that ended, if it left one |
| `d` | Open the decision card in the block |
| `c` | Show the step, or the run, in the canvas |
| `e` | Home: edit the selected workflow |
| `↑` `↓` `k` `j` | Select |
| `f` | Needs You: decisions only. Monitor: all steps. Home: runs only |
| `r` | Read all runs again |
| `?` | Show the keys |

The Canvas block has the keys of the canvas. Six of them can be bound to other keys as well: `L` graph or list, `a` all routes,
`i` Inspector, `v` files, `d` decide and `?` help. `r` is recovery there, as in the terminal, unless you bind it to
something else. `q` does nothing: close the pane instead. `?` lists the keys that you have now. A key that you bind to something
that only the lists can do, such as `com.rexwf.toggle_filter`, does nothing in a canvas.

- Click to select. Click again, or on the button of a row, to open. The selected row has a button, and so has the one under the
  pointer where the terminal tells of it: a click on that one selects the row and opens it at once. The button says what it
  does: `review` opens the card of a decision, `canvas` and `pane` go there. A row that leads nowhere now has none. A click on a
  key in the footer does the same as the key.
- When something else comes under a pointer that stands still, the first click there opens nothing. That is another row, which
  the click selects, or a row or a key of the footer that now leads somewhere else, also if that is only another pane or step.
  The next click does what it says.
- When the selected row leaves the list (it was decided, its run ended, the filter hides it), or another run has its id,
  nothing is selected until you select again: with a key that moves in the list, a click, or `select` from a script. That
  holds also when the row comes back. For as long as the daemon and `runs.json` have two different runs under one id, Home
  shows one of them, and it cannot be selected or opened there.
- The footer has only the keys that do something for the selected row now, as many as fit. `?` lists them all. Where a pane is too
  narrow for `enter review · c canvas`, a word can stand there without its key: a click on it does the same.
- `pane` and `↗` are for an agent whose pane is not known to be gone. After a hold that says it is, the row leads to the canvas.
- **You decide on the card, or in the Inspector of a Canvas block, and nowhere else.** It is the card of the canvas, with the same steps: a landing
  shows its commit and asks again, untested code has to be accepted for that commit, and a card whose turn is
  over says `STALE`. While it is open, all keys are for the card, also those that you bound to something else.
- No action or method of the blocks takes a choice, and one that is called with an argument it does not have
  does nothing. `decide_selected` only opens the card.
- A key that was already down when a card opened, or when it asked for the next step, counts for nothing while
  it keeps repeating: let go of it first, or wait 2 seconds. When the card was not opened by your own key or click (a script called `decide_selected`, or
  typed `d` into the block with `write` or `rex send`), press the first choice key twice. A program with
  access to your Rex can still type into an open card, as into any pane.
- A card sends nothing while the daemon is away, and keeps your text. A decision is only for the run that the
  card shows, also when another run later gets the same id.
- What you write on a card stays in memory. It is gone when the plugin or Rex restarts, and it is never in the
  state that Rex saves.
- Home opens a launch, the editor and the demo as the usual terminal programs, each in a new tab. They ask
  what they always ask before anything runs.
- All actions are in the Command Palette and `rex actions` as `com.rexwf.<name>`. Change a key with
  `rex.bind("x", "com.rexwf.open_selected")` or `rex.unbind("c", "com.rexwf.focus_selected")`. The
  footer and the help follow.
- In a Canvas block, pause, resume, stop and recovery need a key press of its own: one that Rex reports as such, not held
  down, and not one of several at once. Text that a program writes into the block (`rex send`, `rex block call … write`)
  changes nothing there, a click only says which key to press, and no method does it either. This keeps out accidents. It is
  no protection from a program that has access to your Rex: what Rex passes on as a key press counts as yours,
  whoever made it. Text from `rex send` never does; for `rex send-key` Rex does not promise either.
- What a Canvas block asks about a run (stop, recovery, another pane) is over when that run is removed or replaced, or when
  the step begins another iteration.
- A script can read a Canvas block with `list`, and point it to a step or a file: `select`, `focus_node`
  (`{"node":"<id>","iter":2}`), `open_file` (`{"file":"diff.patch"}` or `{"index":0}`), `view_files`, `toggle_view`,
  `toggle_routes`, `toggle_inspector`. `refresh` answers at once, and `refreshing` in `list` says when it is over. `focus_node` answers `stale` when the step does not need you any more (`"any_state":true`
  takes it anyway). `open_file` takes only the files of the selected step that are in the folder of the run, and
  refuses a name that two of them have: give the path or the index.
- Called from a script, `open_selected`, `focus_selected` and `edit_selected` answer `opening` at once. The outcome is
  then in `last` of `list`, and in the block's `opened` event. On a decision in Home, `open_selected` opens the
  card and answers `shown` or `refused` instead.
- The blocks never start the daemon. Without one they say `○ offline` and connect by themselves when it is there again. Until then
  the runs that it told of stay, if there were any, under `Last known, 14:05. The daemon is offline.`: their times stand still, and
  only what works without the daemon has a key or a button. The header has that time, too, unless the title is too long for
  both. A canvas, in a block or in a terminal, says it in its header only (`○ offline · 14:05`) and keeps its picture: no
  time, wait or spinner in it goes on until the daemon is back. A block that never had a list does not say that nothing
  waits or runs, as it cannot know. Home still lists workflows, past runs, and the active ones as they were last known (`○`).
  Opening one starts its canvas, and that starts the daemon. `rex-wf` in a terminal does not start it by itself either.
- A block keeps its filter and its selection, with the run that it is of, when Rex or the plugin restarts. A selection that is
  gone, or whose run is another one by then, does not come back, and nothing else is selected in its place. A Canvas block also keeps its run, graph or list, all routes,
  Inspector and which file viewer is its own, so the next file opens in that same viewer. Nothing else is saved.
- The plugin keeps only a short list of environment variables, such as `PATH` and `HOME`. Tokens and
  passwords are not on it.
- `--server` and `--state-dir` (or `$REX_WF_STATE_DIR` in the shell that runs `init-lua --plugin`) are
  written into the plugin's command, so it finds them however Rex was started.
- For a pane in another session, turn on Remote Control. Otherwise the block says where the pane is.
- An open block keeps the daemon running, also when no run is active.

Rex does not document this plugin protocol, so the plugin works with the tested API revision only
(69, Rex 1.1.0-preview.4). With any other Rex, or when the plugin is not running, runs have their
canvas in a terminal pane as before, you decide there, and `rex-wf` in a terminal is Home. The same goes for a run
whose Canvas block Rex cannot make, and for one that you start with another `REX_WF_STATE_DIR` than the plugin has: the
plugin knows only the runs of its own state folder, and says so. The editor (`rex-wf canvas --edit`) is always a terminal program.

**When the plugin goes away under a run**, its Canvas block is empty until the plugin is back, which takes a restarted one a
second or two. rex-wf puts a terminal canvas beside it, but not at once: it looks every few seconds for as long as the run is active,
whether steps work, are held, a gate waits or a report is done, and the plugin has to be gone for 10 seconds from the first look
that finds it missing (which can be 10 seconds late). Only time in which Rex says that the plugin is missing counts. It does so
once, and not if the run has another canvas open, also one that you open meanwhile, or once the run has ended. You need not wait: `rex-wf canvas --run <id>` opens the canvas in any
terminal, also over SSH and outside Rex. This is only for a block that lost its plugin: a canvas that you closed yourself
comes back when a gate waits or a report is done, and not before.

After you update rex-wf, restart the plugin and the daemon: see [Upgrade and roll back](#upgrade-and-roll-back). A plugin from
before 0.3.2 runs on after the update, but it cannot talk to this daemon: until you restart it, runs open in a terminal, a run
that has a Canvas block gets a terminal canvas beside it, and `rex-wf doctor` says so.

`rex-wf doctor` reports the state of the plugin once it is configured, and how a run would open now. To remove it, run
`rex-wf init-lua --update` without `--plugin`, and with the other options you use.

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
- Run commands start the per-user daemon on demand. `demo`, `doctor` and `init-lua` never
  start it. `rex-wf done` does not start it inside the codex sandbox.
- The daemon exits after about 10 minutes with no active run and nobody watching. An open canvas, Home, Needs You or Monitor
  keeps it running, also when no run is active: `q` in a terminal, or closing the pane of a block, lets go of it.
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
- Run `rex config check`. It must list `workflow_open` and the other five actions with no
  errors.
- Then run `rex config reload`.
- "could not run …/rex-wf" or a missing `node` usually means the path recorded in `init.lua` is
  stale. Run `rex-wf init-lua --update`.

**Nested runs.** "refusing to start a workflow run from inside a workflow node" means
`REX_WF_NODE` is set. Start runs from your own shell, not from an agent's pane.

## License

[MIT](LICENSE)
