#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { RUN_ID_RE } from '../schema/io.ts';
import { fit, textWidth } from '../canvas/buffer.ts';
import { duration, waitText } from '../canvas/graphModel.ts';
import type { HomeStart } from '../canvas/homeApp.ts';
import type { DaemonFeature, FocusTarget, RunSnapshot } from '../schema/ipc.ts';
import { formatDiagnostic, usesRunField } from '../schema/validate.ts';
import { replay } from '../engine/core.ts';
import { readEvents } from '../engine/eventLog.ts';
import { readJson } from '../engine/fsutil.ts';
import { currentBranch, repoRoot, workspaceAt } from '../engine/git.ts';
import { attachRefusal, binPath, connectDaemon, replaceDaemon } from '../engine/ipcClient.ts';
import { defaultWorktreesRoot } from '../engine/paths.ts';
import { FORK_PROVIDERS } from '../engine/providers/index.ts';
import { PlanDriftError, createRun, ensureRunsExcluded } from '../engine/reconciler.ts';
import { dropDraft } from '../engine/replies.ts';
import { RexClient } from '../engine/rexClient.ts';
import { findRunRepo, readRunsIndex, runPathsOf } from '../engine/runsIndex.ts';
import { runControl, runRecover } from './controls.ts';
import { DoneError, runDone } from './done.ts';
import { runHooks } from './hooks.ts';
import { PANEL_SLOT, TEMPLATE_NAMES, runNew } from './new.ts';
import { runInitLua } from './initLua.ts';
import { runSignal } from './signal.ts';
import { signalHelp } from '../schema/signal.ts';
import { type Workflow, WorkflowSchema, isJsonShell, parseFrozenWorkflow } from '../schema/workflow.ts';
import { versionLine } from '../version.ts';
import { cleanPanes, cleanText, endedRun, joinSnapshotRefs, worksInWorktree } from './runQueries.ts';
import { NOTES_MS, abandonRun, launchNotes } from './runStart.ts';
import { choiceFor, expandLastArgs, rememberChoice } from './choices.ts';
import { checkExpectedPlan, parseLaunchArgs, previewWithWorkflow, refusalCode, resolveSource, runPreviewCli, sourceSpec } from './preview.ts';
import { CliError, WORKFLOW_NAME_RE, activeRuns, decideCanvasTarget, decideNoArgs, loadRepoAgents, newRunId, resolveWorkflowFile, validateFile } from './workflowFiles.ts';

function exactTarget(node: string | undefined, iter: string | undefined, pendingGate?: boolean, anyState?: boolean): FocusTarget {
  const n = Number(iter);
  if (!node || !iter || !/^[0-9]+$/.test(iter) || !Number.isSafeInteger(n) || n < 1) {
    throw new CliError('use --node <id> with --iter <positive integer>', 2);
  }
  return { node_id: node, iter: n, ...(pendingGate ? { pending_gate: true } : {}), ...(anyState ? { any_state: true } : {}) };
}

/** `RUN_ID_RE`, in words. */
const RUN_ID_RULE = '3 to 41 characters: a lowercase letter (a-z) or a digit, then lowercase letters, digits or hyphens';

const USAGE = `rex-wf — visual multi-agent workflows in Rex

  rex-wf                     Home: what needs you, runs, workflows, templates (in a terminal)
  rex-wf home [--run <workflow> | --new | --template [name]]   (Home, also while one run is active; or begin a launch,
                             a new workflow, or a template: the preview of that one, or the list)
  rex-wf demo [--fast]       Practice recovery and approval with no agents or repo edits
  rex-wf doctor [--json] [--config <path>]   Check the environment without making changes
  rex-wf preview <workflow|template> [template flags] [--param k=v]... [--bind slot=block]... [--json] | preview --last
                             (what a run would do: agents, worktrees, tests, landing; writes nothing)
  rex-wf run <workflow|template> [--input "..." | --input-file f] [template flags] [--param k=v]... [--bind slot=block]... [--layout stage-splits|tabs] [--run-id id] [--expect-plan=<plan_sha>] | run --last ...
                             (a bare name is a saved workflow first; template:<name> / workflow:<name> force it;
                              template flags: --coders, --role, --model, --effort, --profile, --gates, --plan, --attach, --synthesizer, --max-rounds, as for new;
                              --model agent_a=opus (--effort, --profile too): one setting for one role; to keep settings, write
                              .rex-wf/agents/<name>.json and pass --role agent_a=<name>;
                              --include file (repeatable): give the agents a frozen copy of a text file;
                              --run-id: ${RUN_ID_RULE};
                              --expect-plan: preview's whole plan_sha; exit 3 and start nothing if the plan changed;
                              outside Git only report workflows between open agents run: discuss --attach, panel --attach, synthesize --attach)
  rex-wf replies --out <folder> <block>...   (copy what open agents already answered, sending them nothing; then
                             trim or delete the files and rex-wf run synthesize --replies <folder> [--attach --bind synthesize=block])
  rex-wf new <template> [--coders a,b,...] [--role id=agent]... [--model id=m]... [--effort id=e]... [--profile id=p]... [--gates plan,escalate,land] [--attach [--synthesizer panel_n|new]] [--max-rounds n] [--plan] [--param k=v]... [--out file] [--force]
  rex-wf validate <workflow.json>
  rex-wf panes [--json] [--session S] [--any-host]   (open agent panes an attach slot can bind to;
                             --any-host: also those on other hosts, which replies can only read)
  rex-wf status [--run <id> | --all] [--json]   (--all: the active runs of every folder, also where REX_WF_RUN is set)
  rex-wf notify [--gate rex,macos,sound|none] [--hold ...] [--finish ...]   (how you are told; no flags: show)
  rex-wf hooks [--run <id>] [--json] | hooks retry [--run <id>] <delivery_id | --all>
                             (what became of the workflow's notification hooks; send those again that failed or are unknown)
  rex-wf canvas [--run <id> [--node <id> --iter <n>]] | canvas --edit <workflow>
                             (no --run and not exactly one active run here: Home)
  rex-wf log <node> [--run <id>] [--iter <n>]   (follow a Command/Script/Test log; closing it stops nothing)
  rex-wf focus [--run <id>] [--canvas <id>] --node <id> --iter <n>  (navigation result as JSON)
  rex-wf signal --run <id> [--started-at <iso>] --node <id> --iter <n> --signal-id <unique> [--data k=v]... [--summary "..."] [--json]
                             (tell a waiting Wait step that what it waits for has happened; safe to send again
                             with the same --signal-id; rex-wf status shows the exact command.
                             --started-at: refuse a later run that has the same id)
  rex-wf pause|resume|stop [--run <id>] [--started-at <iso>]
  rex-wf recover [--run <id>] [--started-at <iso>] [--iter <n>] <node> <resume|restart|retry|complete|clear|reintegrate|rebind> [--port P] [--hold H] [--block B]
                             (--started-at, --iter: refuse a later run with the same id, or a later iteration of the step)
  rex-wf done <ticket> [--verdict V]... [--data K=V]... [--summary "..."] [--output-stdin] [--error "..."] [--amend]
  rex-wf ref <node> | refs <join> | branch <node>   (inside a run: REX_WF_RUN or --run)
  rex-wf clean [--run <id>] [--yes]
  rex-wf init-lua [--print] [--yes] [--config <path>] [--keys none|leader|direct] [--leader <key>] [--node <path>] [--server <addr>] [--state-dir <dir>] [--plugin] [--update | --uninstall | --rollback [backup-path]]
  rex-wf plugin              (the Rex 1.1 blocks: Home, Needs You, Monitor, Canvas; Rex starts it, see init-lua --plugin)
  rex-wf daemon
  rex-wf --version | -V      The version and build of this rex-wf (starts nothing)
`;

/** What a command's `--help` says: its own part of USAGE. Null: there is no such command. */
function helpOf(cmd: string): string | null {
  const parts = USAGE.split(/\n(?=  \S)/).slice(1);
  const own = parts.filter((x) => {
    const line = x.split('\n')[0]!;
    return line.trimStart().split(/\s+/)[1]?.split('|').includes(cmd) || line.includes(` | ${cmd} <`);
  });
  if (!own.length) return null;
  return `usage:\n${own.join('\n').trimEnd()}\n${cmd === 'run' ? 'The roles of each template, and an agent with settings of its own: rex-wf new --help\n' : ''}`;
}

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    let s = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => (s += d));
    process.stdin.on('end', () => resolve(s));
    process.stdin.on('error', reject);
  });
}

/** Resolve `--run`, REX_WF_RUN, or the single active run of this repo. */
async function pickRun(explicit: string | undefined): Promise<{ runId: string; repo: string }> {
  const id = explicit ?? process.env.REX_WF_RUN;
  if (id) {
    const repo = findRunRepo(id);
    if (!repo) throw new CliError(`run "${id}" not found`);
    return { runId: id, repo };
  }
  let repo: string | null = null;
  try {
    repo = await repoRoot(process.cwd());
  } catch {
    /* not in a repo */
  }
  const active = Object.values(readRunsIndex()).filter((e) => e.status === 'active' && (!repo || e.repo === repo));
  if (active.length === 1) return { runId: active[0]!.run_id, repo: active[0]!.repo };
  if (!active.length) throw new CliError('no active run here (pass --run <id>)');
  throw new CliError(`several active runs (pass --run): ${active.map((e) => e.run_id).join(', ')}`);
}

const isTty = () => !!(process.stdout.isTTY && process.stdin.isTTY);

/** The Home screen and whatever it opens, in this terminal, until the user quits Home. */
async function openHome(start?: HomeStart): Promise<number> {
  const repo = await repoRoot(process.cwd()).catch(() => null);
  const branch = repo ? await currentBranch(repo).catch(() => null) : null;
  const { HomeApp, defaultHomeSteps, runHome } = await import('../canvas/homeApp.ts');
  const bin = binPath();
  const workdir = await workspaceAt(process.cwd()).then((w) => w.dir, () => undefined);
  const sig = await runHome(new HomeApp({ repo, branch, bin, ...(workdir ? { workdir } : {}), ...(start ? { start } : {}) }), defaultHomeSteps({ repo, bin }));
  return sig ? 128 + (os.constants.signals[sig] ?? 0) : 0;
}

function loadCore(repo: string, runId: string) {
  const p = runPathsOf(repo, runId);
  const frozen = readJson<{ workflow: unknown }>(p.frozenWorkflow);
  if (!frozen) throw new CliError(`run ${runId}: no frozen workflow`);
  const wf = parseFrozenWorkflow(frozen);
  return replay(wf, readEvents(p.eventsFile));
}

/** Text of others on one line of a terminal: what would break or reorder the line is spelled out. */
const oneLine = (s: string): string =>
  s.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]|\p{Bidi_Control}/gu, (c) => ({ '\n': '\\n', '\r': '\\r', '\t': '\\t' })[c] ?? `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** The first line of what a step says, up to 80 columns of it, and a `…` for what is left out. A report says where its file is: a part of a path is of no use. */
function detailText(n: Pick<RunSnapshot['nodes'][number], 'type' | 'detail'>): string {
  const detail = String(n.detail);
  if (n.type === 'report') return oneLine(detail);
  const [first = '', ...rest] = detail.split(/\r?\n/);
  const line = oneLine(first);
  // The `…` that `fit` adds is one column more.
  if (textWidth(line) > 80) return fit(`${line}…`, 81);
  return rest.some((l) => l.trim()) ? `${line}…` : line;
}

function printSnapshot(s: RunSnapshot): void {
  const lines = [`${s.run_id}  ${s.workflow}  ${s.state}${s.detail ? ` (${s.detail})` : ''}${s.workflow_changed ? '  [workflow changed since run started]' : ''}`];
  for (const n of s.nodes) {
    const tok = n.usage ? `  in ${n.usage.input} cr ${n.usage.cache_read} out ${n.usage.output}` : '';
    lines.push(`  ${n.id.padEnd(18)} ${n.type.padEnd(7)} ${String(n.status).padEnd(14)} ${n.iter ? `iter ${n.iter}` : ''}${n.provider ? `  ${n.provider}` : ''}${tok}${n.detail && !n.wait ? `  — ${detailText(n)}` : ''}`);
    if (s.state !== 'ended' && n.type === 'gate' && n.status === 'waiting on you') lines.push(`      open it: rex-wf canvas --run ${s.run_id} --node ${n.id} --iter ${n.iter} --pending-gate`);
    for (const h of n.holds ?? []) lines.push(`      hold ${h.reason}: ${h.detail}`);
    if (n.wait) {
      const { command, fill } = signalHelp(n.wait);
      lines.push(`      waiting ${duration(n, Date.now())} ${waitText(n, Date.now())}`, `      send it: ${command}`, ...(fill ? [`      ${fill}`] : []));
    }
  }
  lines.push(...hookLines(s).map((l) => `  ${l}`));
  for (const w of s.warnings ?? []) lines.push(`  warning: ${w}`);
  process.stdout.write(lines.join('\n') + '\n');
}

/** What the notification hooks of the workflow came to (`rex-wf notify` is something else: alerts on this machine), when it has any: they never change its state, so this is where one that failed shows. */
function hookLines({ hooks: h, run_id }: RunSnapshot): string[] {
  if (!h) return [];
  const n = HOOK_STATES.filter((k) => h.counts[k]).map((k) => `${h.counts[k]} ${k}`);
  const lines = [`workflow hooks: ${n.join(', ') || 'none yet'}`];
  for (const d of h.problems) lines.push(`    ${d.state} ${d.hook_id} ${d.transition_id}: ${d.error ?? ''}${d.next_retry_at ? ` (sent again at ${d.next_retry_at})` : ''}`);
  if (h.blocked) lines.push(`    ${h.blocked}`);
  if (h.problems.some((d) => !d.next_retry_at)) lines.push(`    send again: rex-wf hooks retry --run ${run_id} --all`);
  return lines;
}
const HOOK_STATES = ['delivered', 'attempting', 'pending', 'failed', 'unknown'] as const;

async function main(argv: string[]): Promise<number> {
  const cmd = argv[0];
  const rest = argv.slice(1);
  // Before anything else: help needs no repository, no daemon and no Rex. `new`, `preview` and `init-lua` have more to say.
  const args = rest.includes('--') ? rest.slice(0, rest.indexOf('--')) : rest;
  if (cmd !== undefined && (args.includes('--help') || args.includes('-h'))) {
    if (cmd === 'preview') return runPreviewCli(['--help']);
    const help = cmd === 'new' || cmd === 'init-lua' ? null : helpOf(cmd);
    if (help !== null) {
      process.stdout.write(help);
      return 0;
    }
  }
  switch (cmd) {
    case undefined:
      if (decideNoArgs(isTty()) === 'home') return openHome();
      process.stdout.write(USAGE);
      return 0;

    case '-h':
    case '--help':
    case 'help':
      process.stdout.write(USAGE);
      return 0;

    case '-V':
    case '--version':
      process.stdout.write(`${versionLine()}\n`);
      return 0;

    case 'new':
      return runNew(rest);

    case 'home': {
      // parseArgs has no option whose value may be left out: the name is a positional, also as --template=<name>.
      const args = rest.flatMap((a) => (a.startsWith('--template=') ? ['--template', a.slice('--template='.length)] : [a]));
      const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { run: { type: 'string' }, new: { type: 'boolean' }, template: { type: 'boolean' } } });
      const [name] = positionals;
      if (positionals.length > (values.template ? 1 : 0)) throw new CliError(`rex-wf home does not take "${positionals.at(-1)}"`, 2);
      const template = TEMPLATE_NAMES.find((t) => t === name);
      if (name !== undefined && !template) throw new CliError(`unknown template "${name}" (choose from ${TEMPLATE_NAMES.join(', ')})`, 2);
      if (!isTty()) throw new CliError('rex-wf home needs a terminal', 2);
      if ([values.run, values.new, values.template].filter((v) => v !== undefined).length > 1) throw new CliError('use one of --run, --new and --template', 2);
      if (values.new) return openHome({ kind: 'new' });
      if (values.template) return openHome({ kind: 'template', ...(template ? { name: template } : {}) });
      if (values.run === undefined) return openHome();
      return openHome({ kind: 'run', file: resolveWorkflowFile(await repoRoot(process.cwd()), values.run) });
    }

    case 'demo': {
      const { runDemo } = await import('./demo.ts');
      return runDemo(rest);
    }

    case 'doctor': {
      const { runDoctor } = await import('./doctor.ts');
      return runDoctor(rest);
    }

    case 'init-lua':
      return runInitLua(rest);

    case 'validate': {
      const { positionals } = parseArgs({ args: rest, allowPositionals: true });
      if (!positionals[0]) throw new CliError('usage: rex-wf validate <workflow.json>', 2);
      const repo = await repoRoot(process.cwd()).catch(() => process.cwd());
      const r = validateFile(repo, resolveWorkflowFile(repo, positionals[0]));
      for (const d of r.diagnostics) process.stdout.write(formatDiagnostic(d) + '\n');
      process.stdout.write(r.ok ? 'ok\n' : 'invalid\n');
      return r.ok ? 0 : 1;
    }

    case 'preview': {
      const repo = await workspaceAt(process.cwd()).then((w) => w.dir, () => process.cwd());
      return runPreviewCli(expandLastArgs(repo, rest));
    }

    case 'run': {
      if (process.env.REX_WF_NODE) throw new CliError('refusing to start a workflow run from inside a workflow node (REX_WF_NODE is set)', 2);
      const { dir: repo, kind: workspaceKind } = await workspaceAt(process.cwd());
      const a = parseLaunchArgs(expandLastArgs(repo, rest));
      if (a.json) throw new CliError('--json applies to rex-wf preview only', 2);
      if (!a.spec) throw new CliError('usage: rex-wf run <workflow|template> --input "..."', 2);
      // Through the launch preview, so the CLI, Home, the editor and Lua start the same workflow.
      const source = resolveSource(repo, a.spec, a.opts);
      const { preview, workflow: wf, agents, inputs } = await previewWithWorkflow({ repo, source, params: a.params, bindings: a.bindings, files: a.files, ...(a.layout ? { layout: a.layout } : {}) });
      // A launcher's confirmation showed a plan; start that one only (the workflow file, repo agents,
      // base commit or installed CLIs may have changed while the dialog was open).
      checkExpectedPlan(preview, a.expectPlan);
      for (const d of preview.diagnostics) process.stderr.write((d.code === 'tests_skipped' ? d.message : formatDiagnostic(d)) + '\n');
      if (!preview.ok || !wf) throw new CliError(`not starting ${preview.workflow.name}: fix the error(s) above`, refusalCode(preview));
      const input = a.inputFile ? fs.readFileSync(a.inputFile, 'utf8') : (a.input ?? '');
      const runId = a.runId ?? newRunId(wf.name);
      if (!RUN_ID_RE.test(runId)) throw new CliError(`invalid run id "${runId}": --run-id takes ${RUN_ID_RULE}`, 2);
      // Reach a compatible daemon before registering the run: a refused (e.g. older-protocol) daemon
      // holds the lock, so a run registered first could not be stopped and would be replayed later.
      let c: Awaited<ReturnType<typeof connectDaemon>>;
      try {
        c = await connectDaemon();
      } catch (e) {
        throw new CliError(`could not start run ${runId}: ${(e as Error).message}`);
      }
      const attaches = wf.nodes.some((n) => n.type === 'agent' && n.target === 'attach');
      // A daemon that runs since before this was known would take a tab a reply came from on a rebind.
      const guard: DaemonFeature = 'reply_sources';
      if (inputs.some((x) => x.kind === 'reply') && attaches && !c.daemon.features.includes(guard)) {
        c.close();
        throw new CliError(`could not start run ${runId}: the running rex-wf daemon is an older version that does not know which tabs to keep out of when an open agent combines replies; ${replaceDaemon(c.daemon.pid)}, then start this again; in a Git repository a new agent can combine them without that`);
      }
      const refusal = attaches ? attachRefusal(c.daemon) : null;
      if (refusal) {
        c.close();
        throw new CliError(`could not start run ${runId}: ${refusal.message}, then start this again`);
      }
      const argv: DaemonFeature = 'shell_argv';
      const newer = wf.nodes.find((n) => n.type === 'shell' && (n.argv || n.env || n.subdir !== undefined || !['repo', 'integration'].includes(n.cwd)));
      const repoVar = usesRunField(wf, 'repo'); // it would be left as it is written
      if ((newer || repoVar) && !c.daemon.features.includes(argv)) {
        c.close();
        const what = newer ? `how ${newer.id} is to be run (argv, env, subdir or its cwd)` : `{{run.repo}}, which ${repoVar} uses`;
        throw new CliError(`could not start run ${runId}: the running rex-wf daemon is an older version that does not know ${what}; ${replaceDaemon(c.daemon.pid)}, then start this again`);
      }
      const reports: DaemonFeature = 'shell_result_json';
      const typed = (n: Workflow['nodes'][number]) => n.type === 'agent' && Object.values(n.data_schema ?? {}).some((f) => f.type === 'number' || f.type === 'boolean');
      const structured = wf.nodes.find((n) => isJsonShell(n) || typed(n));
      if (structured && !c.daemon.features.includes(reports)) {
        c.close();
        const what = isJsonShell(structured) ? `the JSON result of ${structured.id} (result_mode)` : `the number and boolean data fields of ${structured.id}`;
        throw new CliError(`could not start run ${runId}: the running rex-wf daemon is an older version that does not know ${what}; ${replaceDaemon(c.daemon.pid)}, then start this again`);
      }
      const hooks: DaemonFeature = 'notify_hooks';
      if (wf.notifications.length && !c.daemon.features.includes(hooks)) {
        c.close();
        throw new CliError(`could not start run ${runId}: the running rex-wf daemon is an older version that does not know the notification hooks of ${wf.name} (${wf.notifications.map((h) => h.id).join(', ')}); ${replaceDaemon(c.daemon.pid)}, then start this again`);
      }
      const waits = wf.nodes.find((n) => n.type === 'wait');
      const signals: DaemonFeature = 'wait_signal';
      if (waits && !c.daemon.features.includes(signals)) {
        c.close();
        throw new CliError(`could not start run ${runId}: the running rex-wf daemon is an older version that does not know wait steps (${waits.id}); ${replaceDaemon(c.daemon.pid)}, then start this again`);
      }
      // The base, instructions files and scripts were previewed (and confirmed) before the daemon was reached:
      // createRun refuses, registering nothing, when they changed in between.
      const confirmed = { ...(preview.base.sha ? { base: { branch: preview.base.branch, sha: preview.base.sha } } : {}), instructions: preview.instructions_digests, scripts: preview.script_digests };
      let started_at: string;
      try {
        if (workspaceKind === 'git') await ensureRunsExcluded(repo);
        ({ started_at } = await createRun({ repo, workspaceKind, runId, workflow: wf, agents, source: source.kind === 'file' ? source.path : null, input, inputs, params: a.params, bindings: a.bindings, worktreesRoot: defaultWorktreesRoot(repo), expect: confirmed }));
      } catch (e) {
        c.close();
        if (e instanceof PlanDriftError) throw new CliError(e.message, 3);
        throw e;
      }
      try {
        await c.call('start_run', { repo, run_id: runId, expected_started_at: started_at }, 120_000);
      } catch (e) {
        c.close();
        // Never leave a run registered as active that the user was told did not start: it would start
        // later on its own (and a re-run of this command would start a second one).
        const how = await abandonRun(repo, runId, started_at);
        const suffix = `; run ${runId} was stopped`;
        const why = (e as Error).message.endsWith(suffix) ? (e as Error).message.slice(0, -suffix.length) : (e as Error).message;
        throw new CliError(`could not start run ${runId}: ${why}\n${how}`);
      }
      const left = a.files.replies ? dropDraft(a.files.replies) : null; // the run holds its own copy now
      if (left) process.stderr.write(`warning: ${left}\n`);
      const st = await c.call('status', { run_id: runId });
      c.close();
      const snap = st.runs[0];
      // Run sessions are labelled "<workflow name> <run id>" (reconciler createSession).
      process.stdout.write(`started ${runId}${snap?.rex_session ? ` in Rex session "${wf.name} ${runId}" (${snap.rex_session})` : ''}\n`);
      process.stdout.write(`  open it: rex-wf canvas --run ${runId}\n`);
      if (snap) for (const l of await launchNotes(new RexClient({ autostart: false, signal: AbortSignal.timeout(NOTES_MS) }), snap)) process.stdout.write(`  ${l}\n`);
      try {
        // An attached panel is remembered by the agents its panes ran (the panes themselves never are).
        if (source.kind === 'template' && source.name === 'panel' && source.opts.attach) {
          source.opts = { ...source.opts, coders: preview.roles.filter((r) => PANEL_SLOT.test(r.node)).map((r) => r.provider ?? r.agent) };
        }
        // Replies belong to one launch, so there is nothing to run again.
        if (sourceSpec(source) !== 'template:synthesize') rememberChoice(repo, choiceFor(repo, source, a.params, a.layout));
      } catch {
        /* a lost "last choice" must not fail a started run */
      }
      return 0;
    }

    case 'done': {
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          verdict: { type: 'string', multiple: true },
          data: { type: 'string', multiple: true },
          summary: { type: 'string' },
          'output-stdin': { type: 'boolean' },
          error: { type: 'string' },
          amend: { type: 'boolean' },
          'no-wake': { type: 'boolean' },
        },
      });
      if (!positionals[0]) throw new CliError('usage: rex-wf done <ticket> [--verdict V] [--summary "..."]', 2);
      const msg = await runDone(
        {
          ticket: positionals[0],
          verdicts: values.verdict ?? [],
          data: values.data ?? [],
          summary: values.summary,
          outputStdin: !!values['output-stdin'],
          error: values.error,
          amend: !!values.amend,
          noWake: !!values['no-wake'],
        },
        readStdin,
      );
      process.stdout.write(msg + '\n');
      return 0;
    }

    case 'status': {
      const { values } = parseArgs({ args: rest, options: { run: { type: 'string' }, json: { type: 'boolean' }, all: { type: 'boolean' } } });
      if (values.all && values.run !== undefined) throw new CliError('cannot combine --all with --run', 2);
      const c = await connectDaemon();
      // The shell that a canvas leaves behind has REX_WF_RUN. All runs are all runs there too: somebody may be about to stop the daemon.
      const run = values.all ? undefined : values.run || process.env.REX_WF_RUN;
      const about = run ? { run_id: run } : values.all ? {} : { repo: await repoRoot(process.cwd()).catch(() => undefined) };
      const { runs }: { runs: RunSnapshot[] } = await c.call('status', about);
      c.close();
      if (values.json) process.stdout.write(JSON.stringify(runs, null, 2) + '\n');
      else if (!runs.length) process.stdout.write('no active runs\n');
      else for (const s of runs) printSnapshot(s);
      return 0;
    }

    case 'focus': {
      const { values } = parseArgs({ args: rest, options: { run: { type: 'string' }, canvas: { type: 'string' }, node: { type: 'string' }, iter: { type: 'string' }, 'pending-gate': { type: 'boolean' } } });
      const target = exactTarget(values.node, values.iter, values['pending-gate']);
      const address = values.run ? { run_id: values.run, canvas_id: values.canvas } : values.canvas ? { canvas_id: values.canvas } : null;
      if (!address) throw new CliError('use --run <id> or --canvas <id>', 2);
      const c = await connectDaemon();
      try {
        const r = await c.call('canvas_focus', { ...address, ...target }, 4000);
        process.stdout.write(JSON.stringify(r) + '\n');
      } finally {
        c.close();
      }
      return 0;
    }

    case 'canvas': {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { run: { type: 'string' }, once: { type: 'boolean' }, text: { type: 'boolean' }, edit: { type: 'string' }, node: { type: 'string' }, iter: { type: 'string' }, 'pending-gate': { type: 'boolean' }, 'any-state': { type: 'boolean' } } });
      const focus = values.node !== undefined || values.iter !== undefined || values['pending-gate'] || values['any-state'] ? exactTarget(values.node, values.iter, values['pending-gate'], values['any-state']) : undefined;
      const interactive = isTty() && !values.once && !values.text;
      if (focus && (!values.run || !interactive || values.edit !== undefined)) throw new CliError('exact focus needs interactive canvas --run <id> --node <id> --iter <n>', 2);
      if (values.edit !== undefined) {
        // Authoring (M3a): `.rex-wf/workflows/<name>.json` (created when missing); never a run's frozen copy.
        if (!process.stdout.isTTY || !process.stdin.isTTY) throw new CliError('rex-wf canvas --edit needs a terminal', 2);
        const repo = await repoRoot(process.cwd()).catch(() => process.cwd());
        let file: string;
        try {
          file = resolveWorkflowFile(repo, values.edit);
        } catch {
          if (!WORKFLOW_NAME_RE.test(values.edit)) throw new CliError(`workflow "${values.edit}" not found`);
          file = path.join(repo, '.rex-wf', 'workflows', `${values.edit.replace(/\.json$/, '')}.json`);
        }
        if (file.includes(`${path.sep}.rex-wf${path.sep}runs${path.sep}`)) throw new CliError("a run's frozen workflow is read-only; edit the workflow under .rex-wf/workflows/ instead", 2);
        const { EditorApp } = await import('../canvas/editorApp.ts');
        const vopts = { repoAgents: loadRepoAgents(repo), forkProviders: FORK_PROVIDERS };
        await new EditorApp({ file, name: path.basename(file, '.json'), repo, bin: binPath(), vopts }).run();
        process.exit(0);
      }
      const here = await repoRoot(process.cwd()).catch(() => null);
      const target = decideCanvasTarget({ explicit: values.run ?? positionals[0], envRun: process.env.REX_WF_RUN, interactive, active: activeRuns(readRunsIndex(), here) });
      if (target.kind === 'home') process.exit(await openHome());
      if (target.kind === 'error') throw new CliError(target.message);
      const { runId } = target.kind === 'explicit' ? await pickRun(target.id) : target;
      if (interactive) {
        const { CanvasApp } = await import('../canvas/app.ts');
        await new CanvasApp(runId, focus).run();
        process.exit(0);
      }
      // Text fallback (no TTY, --once, --text).
      const c = await connectDaemon();
      // Streaming: when the reader goes away (`| head -n 1` exits: EPIPE, which the global handler
      // below only swallows), drop the subscription and end instead of waiting forever.
      let gone = false;
      const readerGone = () => {
        if (gone) return;
        gone = true;
        c.close();
        exitWhenFlushed(0);
      };
      if (!values.once) {
        process.stdout.once('close', readerGone);
        process.stdout.on('error', (e: NodeJS.ErrnoException) => (e.code === 'EPIPE' || e.code === 'ERR_STREAM_DESTROYED') && readerGone());
      }
      const draw = (s: RunSnapshot) => {
        if (process.stdout.destroyed) return;
        if (!values.once) process.stdout.write('\x1b[H\x1b[J');
        printSnapshot(s);
      };
      const st = await c.call('status', { run_id: runId });
      if (st.runs[0]) draw(st.runs[0]);
      if (values.once) {
        c.close();
        return 0;
      }
      c.onEvent((e) => e.event === 'run_update' && e.run_id === runId && draw(e.snapshot));
      await c.call('subscribe', { run_id: runId });
      await new Promise(() => {});
      return 0;
    }

    case 'log': {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { run: { type: 'string' }, iter: { type: 'string' } } });
      const node = positionals[0];
      if (!node) throw new CliError('usage: rex-wf log <node> [--run <id>] [--iter <n>]', 2);
      if (!isTty()) throw new CliError('rex-wf log needs a terminal', 2);
      const { runId, repo } = await pickRun(values.run);
      const core = loadCore(repo, runId);
      if (!core.state.nodes.has(node)) throw new CliError(`unknown node "${node}"`);
      const def = core.def(node);
      if (def.type !== 'shell') throw new CliError(`${node} is not a Command, Script or Test: it has no log`);
      const iter = values.iter === undefined ? core.node(node).iter : exactTarget(node, values.iter).iter;
      if (!iter) throw new CliError(`${node} has not run yet`);
      const { LogView, runLogView } = await import('../canvas/logView.ts');
      await runLogView(new LogView(runPathsOf(repo, runId), node, iter, def.label ?? node));
      return 0;
    }

    case 'hooks':
      return runHooks(rest, { pickRun });

    case 'signal':
      return runSignal(rest);

    case 'pause':
    case 'resume':
    case 'stop':
      return runControl(cmd, rest, { pickRun });

    case 'recover':
      return runRecover(rest, { pickRun });

    case 'ref':
    case 'branch':
    case 'refs': {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { run: { type: 'string' } } });
      const id = positionals[0];
      if (!id) throw new CliError(`usage: rex-wf ${cmd} <node>`, 2);
      const { runId, repo } = await pickRun(values.run);
      const core = loadCore(repo, runId);
      const paths = runPathsOf(repo, runId);
      const isWorktree = (nid: string) => worksInWorktree(core, nid);
      if (!core.state.nodes.has(id)) throw new CliError(`unknown node "${id}"`);
      if (cmd === 'branch') {
        if (!isWorktree(id)) throw new CliError(`${id} has no worktree branch`);
        process.stdout.write(paths.branch(core.sessionRootId(id)) + '\n');
        return 0;
      }
      if (cmd === 'ref') {
        const sha = core.node(id).completed?.snapshot?.sha;
        if (!isWorktree(id) || !sha) throw new CliError(`${id} has no snapshot ref`);
        process.stdout.write(sha + '\n');
        return 0;
      }
      if (core.def(id).type !== 'join') throw new CliError(`${id} is not a join`);
      // Print nothing on failure: integration commands must not merge an incomplete set.
      const { shas, missing } = await joinSnapshotRefs(core, paths, id);
      if (missing.length) throw new CliError(`missing snapshot ref(s) for ${id}: ${missing.join(', ')}`);
      process.stdout.write(shas.map((s) => s + '\n').join(''));
      return 0;
    }

    case 'panes': {
      const { values } = parseArgs({ args: rest, options: { json: { type: 'boolean' }, session: { type: 'string' }, 'any-host': { type: 'boolean' } } });
      const { listPanes, paneAgent } = await import('../engine/panes.ts');
      const panes = await listPanes(new RexClient({ autostart: false }), { ...(values.session ? { session: values.session } : {}), anyHost: !!values['any-host'] });
      if (values.json) process.stdout.write(JSON.stringify(panes, null, 2) + '\n');
      else if (!panes.length) process.stdout.write('no agent panes are open\n');
      else for (const p of panes) process.stdout.write(`${p.block_id}  ${p.session_label ?? p.session_id} · ${p.label} · ${paneAgent(p)} · ${p.state}\n`);
      return 0;
    }

    case 'notify': {
      const { runNotify } = await import('./notify.ts');
      return runNotify(rest);
    }

    case 'replies': {
      const { runReplies } = await import('./replies.ts');
      return runReplies(rest);
    }

    case 'clean': {
      const { values } = parseArgs({ args: rest, options: { run: { type: 'string' }, yes: { type: 'boolean' } } });
      const { runId, repo } = await pickRun(values.run);
      const r = await cleanPanes(new RexClient(), runId, endedRun(runId, runPathsOf(repo, runId).eventsFile), undefined, !values.yes);
      process.stdout.write(cleanText(runId, r, !values.yes));
      return r.failed.length ? 1 : 0;
    }

    case 'daemon': {
      const { runDaemon } = await import('../engine/daemon.ts');
      await runDaemon();
      await new Promise(() => {});
      return 0;
    }

    case 'plugin': {
      const { values } = parseArgs({ args: rest, options: { path: { type: 'string' }, server: { type: 'string' }, 'state-dir': { type: 'string' } } });
      const { runPlugin } = await import('../plugin/index.ts');
      if (!runPlugin({ dirs: values.path, server: values.server, stateDir: values['state-dir'] })) throw new CliError('rex-wf plugin is started by Rex, from the line that rex-wf init-lua --plugin adds', 2);
      await new Promise(() => {});
      return 0;
    }

    default:
      throw new CliError(`unknown command "${cmd}"\n\n${USAGE}`, 2);
  }
}

/**
 * process.exit once stdout and stderr are written out: on a pipe (async on macOS) exiting drops
 * whatever is still queued, e.g. the tail of `preview --json` or `status --json`.
 */
function exitWhenFlushed(code: number): void {
  let pending = 2;
  const done = () => --pending === 0 && process.exit(code);
  for (const s of [process.stdout, process.stderr]) {
    if (s.destroyed) done(); // its reader went away (EPIPE): nothing left to drain
    else s.write('', done);
  }
}

// A reader that stops early (`rex-wf preview x --json | head`) closes the pipe: what is left
// cannot be shown, which is not a failure of the command (and must not cut it short), so the
// command finishes and exits with its own code instead of crashing on `write EPIPE`.
for (const s of [process.stdout, process.stderr]) {
  s.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code !== 'EPIPE' && e.code !== 'ENOTCONN' && e.code !== 'ERR_STREAM_DESTROYED') throw e;
  });
}

main(process.argv.slice(2)).then(
  (code) => {
    if (process.argv[2] !== 'daemon' && process.argv[2] !== 'canvas') exitWhenFlushed(code);
  },
  (e: Error) => {
    const code = e instanceof DoneError ? e.exitCode : e instanceof CliError ? e.code : 1;
    process.stderr.write(`rex-wf: ${e.message}\n`);
    exitWhenFlushed(code);
  },
);
