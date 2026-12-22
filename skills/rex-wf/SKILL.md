---
name: rex-wf
description: Use when a message starts with "[rex-wf <run>:<node>:<iter>]" (a rex-wf task pointer or reminder). Explains how to read the task's prompt.md and input.json, write output.md / brief.md, and finish with exactly one `rex-wf done <ticket>` call. Never start a workflow run or decide a gate.
---

# rex-wf: working as one node of a workflow

rex-wf runs multi-agent workflows in Rex. Each agent pane is one **node**. The engine gives a node
work by typing a one-line **task pointer** into its pane. You finish by running `rex-wf done` once.

Spawned panes already get these rules in every `prompt.md`. This skill is for **attached panes**,
where you started the agent yourself and a workflow borrows it. It is also a reminder when context
is short.

## 1. Recognise a task

A task pointer looks like this:

```text
[rex-wf fix-login-1219-0930-ab12:coder:1] Read /abs/repo/.rex-wf/runs/fix-login-1219-0930-ab12/nodes/coder/iter-1/prompt.md and follow it.
```

- The **ticket** is `<run>:<node>:<iter>`, here `fix-login-1219-0930-ab12:coder:1`. Copy it exactly.
- The pointer names the **iteration folder**, `…/nodes/<node>/iter-<n>/`. Everything you write for
  this task goes there.
- In spawned panes the same values are in the environment: `REX_WF_TICKET`, `REX_WF_NODE`,
  `REX_WF_RUN` and `REX_WF_BIN`. Attached panes do not have them; use the pointer text instead.
- A reminder looks like `[rex-wf <ticket>] You have not called … done …`. If you are finished,
  finish now (section 4). If not, keep working.
- A later pointer for the same node has a higher `<iter>`. It is a **new** task with a new ticket
  and folder. Its prompt.md may hold only what is new, and it names the original prompt.md for you to
  read again if you no longer have it.

## 2. Read the task

1. Read **`prompt.md`** in full. In order it holds the Context Pack, your Role, the Task, and the
   **Finish protocol**, which has the exact `done` command, the allowed verdicts and data fields.
   - The Context Pack holds bridged instruction files, a repo map, the planner's brief and the
     handoffs of upstream nodes ("arrivals").
2. **`input.json`** in the same folder is the machine-readable contract:
   - `verdicts`: the allowed verdicts. `exclusive` verdicts cannot be combined. `requires_data`
     lists `--data` keys you must pass. `requires_files` lists files you must write in the folder.
   - `data_schema`: the allowed `--data` keys. A `node_ref` key must name one of the nodes in `of`.
   - `requires_files`: files that must exist in the iteration folder before `done`.
   - `writes_brief`: `true` means you must also write `brief.md` (section 3).
   - `nodes`: upstream nodes' latest outputs: `path` (output.md), `diff`, `ref` (snapshot SHA),
     `branch` and `data`. Read these files when the task builds on them.
3. Work in the checkout that prompt.md names (`worktree`, `scratch` or `integration`). An attached
   pane works in its own folder. You do not need to commit, because the engine snapshots your
   checkout. Uncommitted edits in a `scratch` checkout are thrown away when the node runs again.

## 3. Write your results in the iteration folder

- **`output.md`** is required unless you pipe it with `--output-stdin`. In an attached pane pipe it:
  your sandbox may not let you write there, and the run may live outside your folder. End it with a
  `## Handoff` section that says what you did, what the next node needs, and any open issues. The
  next nodes see this section.
- **`brief.md`** is needed only when `writes_brief` is `true`. On iteration 1 it must be non-empty;
  later it is optional and updates the published brief. Write implementer context: `path + symbol`
  references, invariants, build and test commands, and approaches you ruled out. `done` stamps it
  with your checkout's commit SHA and publishes it to `nodes/_context/brief.md`.
- **Required files** from `requires_files`, and from the `requires_files` of each verdict you pick.
- Do not write anywhere else under `.rex-wf/runs/`, and never into another node's folder.

## 4. Finish with exactly one `done`

Use the `rex-wf` path that prompt.md prints, which is `$REX_WF_BIN` in spawned panes. `rex-wf`
may not be on your PATH.

```sh
rex-wf done <ticket> [--verdict V]... [--data K=V]... [--summary "<one line>"] [--output-stdin] [--error "<reason>"] [--amend]
```

- `--verdict V` can be repeated. Leave it out when only one verdict is allowed, because it is
  filled in for you. Repeat it only for verdicts that are not `exclusive`.
- `--data K=V` can be repeated, and every key must be in `data_schema`. Example:
  `--data winner=coder_2`.
- `--summary "…"` is one line, shown on the canvas.
- `--output-stdin` reads output.md from stdin: `… | rex-wf done <ticket> --output-stdin --summary "…"`.
- `--error "<reason>"` reports that you could not do the task. It needs no verdict. Use it
  rather than faking a verdict.

Examples:

```sh
"$REX_WF_BIN" done "$REX_WF_TICKET" --summary "Added retry to the login call; tests pass"
rex-wf done r7:judge:1 --verdict pass --data winner=coder_2 --summary "coder_2 handles errors best"
rex-wf done r7:reviewer:2 --verdict revise --summary "2 blocking issues, see output.md"
rex-wf done r7:coder:1 --error "the repo does not build on this machine: missing protoc"
```

How `done` responds:

| Exit | Meaning | What to do |
|---|---|---|
| 0 | Recorded. | Stop. Wait for the next pointer. |
| 2 | Rejected: an unknown verdict, missing `--data`, a missing file, an empty brief, a bad ticket, or your sandbox may not write to the run folder. | Fix exactly what it lists and run `done` again. For the sandbox, ask the user to approve running it outside. |
| 3 | The ticket was **SUPERSEDED** by a newer iteration. | Stop working on it. Nothing was recorded. |
| 4 | It is already done, or the engine already used the result. | Do not retry. See `--amend` below. |

"Daemon not reachable" after "recorded" is fine. The result is on disk, and the engine picks it up
from there.

### `--amend`

- Use it only to correct **your own** result for the **same** ticket, such as a wrong verdict or
  a forgotten `--data`, right after you called `done`.
- It works only until the engine consumes the result (`result.consumed` appears). After that,
  `done --amend` fails with exit 4 and the result stands. Say so in the pane, and the human can
  recover the node from the canvas.
- Never use `--amend` on a newer ticket. A new iteration always gets a plain `done`.

## 5. Never

- **Never start a workflow run**, such as `rex-wf run`, from inside a node. Spawned panes refuse it
  (`REX_WF_NODE` is set). In an attached pane the variable is missing, so the rule is yours to keep.
- **Never decide a gate.** There is no approve or reject command. Gates are decided only by a
  keypress in the canvas pane. Never send keys to the canvas or to other panes, and never call the
  daemon socket.
- Do not run `rex-wf recover`, `pause`, `resume`, `stop` or `clean`, and do not start other agents or
  panes. Those belong to the human.
- Do not call `done` before your files are written, and do not call it twice. Use `--amend` only
  to correct a result, as section 4 explains.
- After `done`, do not keep changing the checkout. The engine snapshots it once it consumes your
  result.
