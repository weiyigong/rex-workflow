#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { type AgentDefinition, AgentDefinitionSchema } from '../schema/agents.ts';
import { RUN_ID_RE } from '../schema/io.ts';
import type { RunSnapshot } from '../schema/ipc.ts';
import { formatDiagnostic, validateWorkflow } from '../schema/validate.ts';
import { agentWorkspace } from '../schema/workflow.ts';
import { replay } from '../engine/core.ts';
import { readEvents } from '../engine/eventLog.ts';
import { readJson } from '../engine/fsutil.ts';
import { repoRoot, revParse } from '../engine/git.ts';
import { binPath, connectDaemon } from '../engine/ipcClient.ts';
import { RunPaths, defaultWorktreesRoot } from '../engine/paths.ts';
import { FORK_PROVIDERS, adapterFor } from '../engine/providers/index.ts';
import { createRun, ensureRunsExcluded } from '../engine/reconciler.ts';
import { RexClient } from '../engine/rexClient.ts';
import { isShellName } from '../engine/procs.ts';
import { findRunRepo, readRunsIndex } from '../engine/runsIndex.ts';
import { DoneError, runDone } from './done.ts';
import { runNew } from './new.ts';
import { runInitLua } from './initLua.ts';
import { WorkflowSchema } from '../schema/workflow.ts';
import { flattenArrivals } from '../engine/render.ts';

const USAGE = `rex-wf — visual multi-agent workflows in Rex

  rex-wf run <workflow> [--input "..."] [--param k=v]... [--bind slot=block]... [--layout stage-splits|tabs] [--run-id id]
  rex-wf new <template> [--coders a,b,...] [--gates plan,escalate,land] [--attach] [--plan] [--out file] [--force]
  rex-wf validate <workflow.json>
  rex-wf status [--run <id>] [--json]
  rex-wf canvas [--run <id>] | canvas --edit <workflow>   (author a workflow; created if missing)
  rex-wf pause|resume|stop [--run <id>]
  rex-wf recover --run <id> <node> <resume|restart|retry|complete|clear|reintegrate|rebind> [--port P] [--block B]
  rex-wf done <ticket> [--verdict V]... [--data K=V]... [--summary "..."] [--output-stdin] [--error "..."] [--amend]
  rex-wf ref <node> | refs <join> | branch <node>   (inside a run: REX_WF_RUN or --run)
  rex-wf clean [--run <id>] [--yes]
  rex-wf init-lua [--print] [--yes] [--config <path>] [--keys none|leader|direct] [--leader <key>] [--node <path>] [--update | --uninstall]
  rex-wf daemon
`;

class CliError extends Error {
  readonly code: number;
  constructor(msg: string, code = 1) {
    super(msg);
    this.code = code;
  }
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

function kv(list: string[] | undefined, what: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of list ?? []) {
    const i = item.indexOf('=');
    if (i <= 0) throw new CliError(`${what} must be KEY=VALUE (got "${item}")`, 2);
    out[item.slice(0, i)] = item.slice(i + 1);
  }
  return out;
}

function loadRepoAgents(repo: string): Record<string, AgentDefinition> {
  const dir = path.join(repo, '.rex-wf', 'agents');
  const out: Record<string, AgentDefinition> = {};
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return out;
  }
  for (const f of files) {
    const parsed = AgentDefinitionSchema.safeParse(readJson(path.join(dir, f)));
    if (!parsed.success) throw new CliError(`.rex-wf/agents/${f}: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
    out[f.slice(0, -5)] = parsed.data;
  }
  return out;
}

function resolveWorkflowFile(repo: string, arg: string): string {
  const candidates = [arg, path.join(repo, '.rex-wf', 'workflows', arg), path.join(repo, '.rex-wf', 'workflows', `${arg}.json`)];
  for (const c of candidates) if (fs.existsSync(c) && fs.statSync(c).isFile()) return path.resolve(c);
  throw new CliError(`workflow "${arg}" not found (tried ${candidates.join(', ')})`);
}

function validateFile(repo: string, file: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new CliError(`${file}: ${(e as Error).message}`);
  }
  const cache = new Map<string, string[] | null>();
  return validateWorkflow(raw, {
    repoAgents: loadRepoAgents(repo),
    forkProviders: FORK_PROVIDERS,
    nativeAgentExists: (provider, name) => {
      if (!cache.has(provider)) cache.set(provider, adapterFor(provider).nativeAgents(repo));
      const list = cache.get(provider);
      return list === null || list === undefined ? true : list.includes(name);
    },
  });
}

function newRunId(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'run';
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  const rand = Math.random().toString(36).slice(2, 6);
  const id = `${slug}-${stamp}-${rand}`.replace(/^-/, 'r');
  return RUN_ID_RE.test(id) ? id : `run-${stamp}-${rand}`;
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

function loadCore(repo: string, runId: string) {
  const p = new RunPaths(repo, runId);
  const frozen = readJson<{ workflow: unknown }>(p.frozenWorkflow);
  if (!frozen) throw new CliError(`run ${runId}: no frozen workflow`);
  const wf = WorkflowSchema.parse(frozen.workflow);
  return replay(wf, readEvents(p.eventsFile));
}

function printSnapshot(s: RunSnapshot): void {
  const lines = [`${s.run_id}  ${s.workflow}  ${s.state}${s.detail ? ` (${s.detail})` : ''}${s.workflow_changed ? '  [workflow changed since run started]' : ''}`];
  for (const n of s.nodes) {
    const tok = n.usage ? `  in ${n.usage.input} cr ${n.usage.cache_read} out ${n.usage.output}` : '';
    lines.push(`  ${n.id.padEnd(18)} ${n.type.padEnd(7)} ${String(n.status).padEnd(14)} ${n.iter ? `iter ${n.iter}` : ''}${n.provider ? `  ${n.provider}` : ''}${tok}${n.detail ? `  — ${String(n.detail).split('\n')[0]!.slice(0, 80)}` : ''}`);
    for (const h of n.holds ?? []) lines.push(`      hold ${h.reason}: ${h.detail}`);
  }
  for (const w of s.warnings ?? []) lines.push(`  warning: ${w}`);
  process.stdout.write(lines.join('\n') + '\n');
}

async function main(argv: string[]): Promise<number> {
  const cmd = argv[0];
  const rest = argv.slice(1);
  switch (cmd) {
    case undefined:
    case '-h':
    case '--help':
    case 'help':
      process.stdout.write(USAGE);
      return 0;

    case 'new':
      return runNew(rest);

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

    case 'run': {
      if (process.env.REX_WF_NODE) throw new CliError('refusing to start a workflow run from inside a workflow node (REX_WF_NODE is set)', 2);
      const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          input: { type: 'string' },
          param: { type: 'string', multiple: true },
          bind: { type: 'string', multiple: true },
          layout: { type: 'string' },
          'run-id': { type: 'string' },
          'input-file': { type: 'string' },
        },
      });
      if (!positionals[0]) throw new CliError('usage: rex-wf run <workflow> --input "..."', 2);
      const repo = await repoRoot(process.cwd());
      const file = resolveWorkflowFile(repo, positionals[0]);
      const r = validateFile(repo, file);
      for (const d of r.diagnostics) process.stderr.write(formatDiagnostic(d) + '\n');
      if (!r.ok || !r.workflow) throw new CliError('workflow is invalid');
      const wf = r.workflow;
      if (values.layout) {
        if (values.layout !== 'stage-splits' && values.layout !== 'tabs') throw new CliError('--layout must be stage-splits or tabs', 2);
        wf.layout = values.layout;
      }
      const params = kv(values.param, '--param');
      for (const k of Object.keys(params)) if (!(k in wf.params)) throw new CliError(`unknown param "${k}" (declared: ${Object.keys(wf.params).join(', ') || 'none'})`, 2);
      const input = values['input-file'] ? fs.readFileSync(values['input-file'], 'utf8') : (values.input ?? '');
      const runId = values['run-id'] ?? newRunId(wf.name);
      if (!RUN_ID_RE.test(runId)) throw new CliError(`invalid run id "${runId}"`, 2);
      const bindings = kv(values.bind, '--bind');
      await checkBindings(wf, bindings);
      await ensureRunsExcluded(repo);
      await createRun({ repo, runId, workflow: wf, agents: r.agents, source: file, input, params, bindings, worktreesRoot: defaultWorktreesRoot(repo) });
      const c = await connectDaemon();
      await c.call('start_run', { repo, run_id: runId }, 120_000);
      const st = await c.call('status', { run_id: runId });
      c.close();
      const snap = st.runs[0];
      process.stdout.write(`started ${runId}${snap?.rex_session ? ` in Rex session ${snap.rex_session}` : ''}\n`);
      if (snap?.rex_session) process.stdout.write(`  open it: rex attach ${snap.rex_session}   (or: rex-wf canvas --run ${runId})\n`);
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
      const c = await connectDaemon();
      let runs: RunSnapshot[];
      if (values.run || process.env.REX_WF_RUN) runs = (await c.call('status', { run_id: values.run ?? process.env.REX_WF_RUN })).runs;
      else {
        const repo = values.all ? undefined : await repoRoot(process.cwd()).catch(() => undefined);
        runs = (await c.call('status', { repo })).runs;
      }
      c.close();
      if (values.json) process.stdout.write(JSON.stringify(runs, null, 2) + '\n');
      else if (!runs.length) process.stdout.write('no active runs\n');
      else for (const s of runs) printSnapshot(s);
      return 0;
    }

    case 'canvas': {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { run: { type: 'string' }, once: { type: 'boolean' }, text: { type: 'boolean' }, edit: { type: 'string' } } });
      if (values.edit !== undefined) {
        // Authoring (M3a): `.rex-wf/workflows/<name>.json` (created when missing); never a run's frozen copy.
        if (!process.stdout.isTTY || !process.stdin.isTTY) throw new CliError('rex-wf canvas --edit needs a terminal', 2);
        const repo = await repoRoot(process.cwd()).catch(() => process.cwd());
        let file: string;
        try {
          file = resolveWorkflowFile(repo, values.edit);
        } catch {
          if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(values.edit)) throw new CliError(`workflow "${values.edit}" not found`);
          file = path.join(repo, '.rex-wf', 'workflows', `${values.edit.replace(/\.json$/, '')}.json`);
        }
        if (file.includes(`${path.sep}.rex-wf${path.sep}runs${path.sep}`)) throw new CliError("a run's frozen workflow is read-only; edit the workflow under .rex-wf/workflows/ instead", 2);
        const { EditorApp } = await import('../canvas/editorApp.ts');
        const vopts = { repoAgents: loadRepoAgents(repo), forkProviders: FORK_PROVIDERS };
        await new EditorApp({ file, name: path.basename(file, '.json'), repo, bin: binPath(), vopts }).run();
        process.exit(0);
      }
      const { runId } = await pickRun(values.run ?? positionals[0]);
      if (process.stdout.isTTY && process.stdin.isTTY && !values.once && !values.text) {
        const { CanvasApp } = await import('../canvas/app.ts');
        await new CanvasApp(runId).run();
        process.exit(0);
      }
      // Text fallback (no TTY, --once, --text).
      const c = await connectDaemon();
      const draw = (s: RunSnapshot) => {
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

    case 'pause':
    case 'resume':
    case 'stop': {
      const { values } = parseArgs({ args: rest, options: { run: { type: 'string' } } });
      const { runId } = await pickRun(values.run);
      const c = await connectDaemon();
      await c.call(cmd, { run_id: runId });
      c.close();
      process.stdout.write(`${cmd}: ${runId}\n`);
      return 0;
    }

    case 'recover': {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { run: { type: 'string' }, port: { type: 'string' }, hold: { type: 'string' }, block: { type: 'string' } } });
      const [node, action] = positionals;
      const actions = ['resume', 'restart', 'retry', 'complete', 'clear', 'reintegrate', 'rebind'] as const;
      if (!node || !actions.includes(action as (typeof actions)[number])) throw new CliError(`usage: rex-wf recover <node> <${actions.join('|')}> [--port P] [--block BLOCK_ID]`, 2);
      if (action === 'rebind' && !values.block) throw new CliError('rebind needs --block <block_id>', 2);
      const { runId } = await pickRun(values.run);
      const c = await connectDaemon();
      const r = await c.call('recover', { run_id: runId, node, action: action as (typeof actions)[number], port: values.port, hold: values.hold, block_id: values.block });
      c.close();
      process.stdout.write(`${r.detail ?? 'ok'}\n`);
      return 0;
    }

    case 'ref':
    case 'branch':
    case 'refs': {
      const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { run: { type: 'string' } } });
      const id = positionals[0];
      if (!id) throw new CliError(`usage: rex-wf ${cmd} <node>`, 2);
      const { runId, repo } = await pickRun(values.run);
      const core = loadCore(repo, runId);
      const paths = new RunPaths(repo, runId);
      const isWorktree = (nid: string) => {
        const d = core.def(core.sessionRootId(nid)); // reuse nodes work in their chain root's checkout
        return core.def(nid).type === 'agent' && d.type === 'agent' && agentWorkspace(d) === 'worktree';
      };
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
      const jdef = core.def(id);
      if (jdef.type !== 'join') throw new CliError(`${id} is not a join`);
      // mode "all": every current input, including siblings cached from an earlier round (a
      // single-coder revise must not drop the other coder's work). "dispatched": this round's inputs.
      const held = core.state.joins.get(id);
      const inputs = jdef.mode === 'all' ? core.graph.inEdges(id).flatMap((e) => (held?.get(e.id) ? [held.get(e.id)!.arrival] : [])) : core.node(id).arrivals;
      const out: string[] = [];
      for (const a of flattenArrivals(inputs)) {
        if (!isWorktree(a.from)) continue;
        // The snapshot of the very iteration the join holds, not the input's latest completion.
        const sha = await revParse(paths.repo, paths.snapRef(a.from, a.iter)).catch(() => null);
        if (sha) out.push(sha);
      }
      process.stdout.write(out.map((s) => s + '\n').join(''));
      return 0;
    }

    case 'clean': {
      const { values } = parseArgs({ args: rest, options: { run: { type: 'string' }, yes: { type: 'boolean' } } });
      const { runId, repo } = await pickRun(values.run);
      const core = loadCore(repo, runId);
      const blocks = [...core.state.nodes.values()].map((n) => n.blockId).filter((b): b is string => !!b);
      const bindings = new Set(Object.values(core.state.meta?.bindings ?? {}));
      const spawned = blocks.filter((b) => !bindings.has(b));
      if (!values.yes) {
        process.stdout.write(`would close ${spawned.length} spawned pane(s) of ${runId}; re-run with --yes to confirm (branches and worktrees are kept)\n`);
        return 0;
      }
      const rex = new RexClient();
      for (const b of spawned) await rex.closeBlock(b).catch(() => undefined);
      process.stdout.write(`closed ${spawned.length} pane(s)\n`);
      return 0;
    }

    case 'daemon': {
      const { runDaemon } = await import('../engine/daemon.ts');
      await runDaemon();
      await new Promise(() => {});
      return 0;
    }

    default:
      throw new CliError(`unknown command "${cmd}"\n\n${USAGE}`, 2);
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    if (process.argv[2] !== 'daemon' && process.argv[2] !== 'canvas') process.exit(code);
  },
  (e: Error) => {
    const code = e instanceof DoneError ? e.exitCode : e instanceof CliError ? e.code : 1;
    process.stderr.write(`rex-wf: ${e.message}\n`);
    process.exit(code);
  },
);

/** Every attach slot must be bound at run start to a live pane running an agent (SPEC §2.2). */
async function checkBindings(wf: import('../schema/workflow.ts').Workflow, bindings: Record<string, string>): Promise<void> {
  const slots = new Set<string>();
  for (const n of wf.nodes) if (n.type === 'agent' && n.target === 'attach') slots.add(n.slot ?? n.id);
  for (const k of Object.keys(bindings)) if (!slots.has(k)) throw new CliError(`--bind ${k}: the workflow has no attach slot "${k}" (slots: ${[...slots].join(', ') || 'none'})`, 2);
  const missing = [...slots].filter((s) => !bindings[s]);
  if (missing.length) throw new CliError(`bind every attach slot: ${missing.map((s) => `--bind ${s}=<block_id>`).join(' ')}`, 2);
  if (!slots.size) return;
  const rex = new RexClient();
  for (const [slot, block] of Object.entries(bindings)) {
    if (!(await rex.blockExists(block).catch(() => false))) throw new CliError(`--bind ${slot}=${block}: no such pane`, 2);
    const fg = (await rex.process(block)).foreground;
    if (!fg || isShellName(fg.name)) throw new CliError(`--bind ${slot}=${block}: no agent is running in that pane (foreground: ${fg?.name ?? 'none'}); start it first`, 2);
  }
}
