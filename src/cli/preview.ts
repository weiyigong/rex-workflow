/**
 * Launch preview (M5b): what a run would do, before anything is written. The single source of truth
 * for `rex-wf preview`, `rex-wf run`, Home, the editor's Run and the Lua palette: `run` starts exactly
 * `workflow_json` of the preview it builds. Strictly read-only: no files, no daemon, no runs.json, no
 * .git/info/exclude, no worktrees, no panes (Rex is only asked about panes named by `--bind`).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { type AgentDefinition, type Provider, agentRefName, effortsOf, resolveAgent } from '../schema/agents.ts';
import type { WorkspaceKind } from '../schema/events.ts';
import { nonGitRefusal } from '../schema/gitNeeds.ts';
import { Graph } from '../schema/graph.ts';
import { redactSecrets, redactUrl, shownParam } from '../schema/redact.ts';
import { displayCommand, shownArgs, testCmdParam, testCommand } from '../schema/shell.ts';
import { parseTemplate } from '../schema/template.ts';
import { type Diagnostic, formatDiagnostic, validateWorkflow } from '../schema/validate.ts';
import { type NotificationHook, type Workflow, agentWorkspace } from '../schema/workflow.ts';
import { currentBranch, revParse, workspaceAt } from '../engine/git.ts';
import { type ProviderProbe, detectProviders, noProviderReason, providerOverride, providerOverrideWarning } from '../engine/providers/detect.ts';
import { FORK_PROVIDERS, adapterFor } from '../engine/providers/index.ts';
import { AUTO, type Grant } from '../engine/providers/types.ts';
import { providerOfProcess } from '../engine/panes.ts';
import { readReplies } from '../engine/replies.ts';
import { type HostRex, checkHost, localHostOf } from '../engine/sameHost.ts';
import { instructionsFilePath } from '../engine/prompt.ts';
import { isShellName } from '../engine/procs.ts';
import { RexClient } from '../engine/rexClient.ts';
import { type RunInput, type RunInputInfo, inputInfos, inputLine, readIncludes, sourceRefusal } from '../engine/runInputs.ts';
import { type ScriptDigest, hookOfKey, scriptDigests, scriptLine, uncommittedScripts } from '../engine/scriptFiles.ts';
import { type LaunchTemplate, MAX_CODERS, NewError, type NewOptions, PANEL_SLOT, TEMPLATE_NAMES, generateWorkflow, isLaunchTemplate, isTemplateRole, parseMaxRounds, roleSettingProblems, ROLE_SETTINGS, setParamDefaults, settingFlags } from './new.ts';
import { CliError, kv, loadRepoAgents, resolveWorkflowFile } from './workflowFiles.ts';

export type PreviewSource =
  | { kind: 'template'; name: LaunchTemplate; opts: NewOptions } // opts.providers is filled by buildPreview
  | { kind: 'file'; path: string };

/** The Rex calls the attach check needs (RexClient fits; tests pass a fake). */
export interface PaneProbe extends HostRex {
  blockExists(blockId: string): Promise<boolean>;
  process(blockId: string): Promise<{ foreground?: { name: string } | null }>;
}

export type Layout = 'stage-splits' | 'tabs';

/** What a launch reads besides the workflow; frozen into the run and part of plan_sha. */
export interface LaunchFiles {
  /** The folder of copied replies `template:synthesize` works on (`rex-wf replies`). */
  replies?: string;
  /** Files the agents may read (`--include`). */
  include?: string[];
}

export interface PreviewInput {
  repo: string;
  source: PreviewSource;
  params?: Record<string, string>;
  bindings?: Record<string, string>;
  files?: LaunchFiles;
  /** `--layout` override (a run flag; shown so the preview is what run starts). */
  layout?: Layout;
  detect?: () => ProviderProbe[];
  rex?: PaneProbe;
}

export type Placement = 'worktree' | 'scratch' | 'integration' | 'shared' | 'attach';

export interface PreviewRole {
  node: string;
  provider: Provider | null;
  agent: string;
  placement: Placement;
  session: string;
  slot: string | null;
}

/**
 * `wrong_agent`: the pane runs something other than the slot's agent (the engine would not type into
 * it); `duplicate`: the pane is already bound to an earlier slot (each slot needs its own pane);
 * `reply_source`: a reply was copied from it, so nothing may be typed there; `other_host`: it runs on
 * another machine than the Rex server, whose agent cannot read the task file.
 */
export type AttachStatus = 'unbound' | 'ok' | 'missing' | 'shell' | 'wrong_agent' | 'duplicate' | 'reply_source' | 'other_host';

export interface PreviewAttach {
  slot: string;
  nodes: string[];
  block_id: string | null;
  status: AttachStatus;
  foreground: string | null;
}

/** One `role: "test"` step. `cmd` is for people (`displayCommand`): never what is run. */
export interface PreviewTestStep {
  node: string;
  cmd: string;
  status: 'skipped' | 'planned';
  reason: string;
}

/**
 * Every test step (`nodes`, in workflow order) and their aggregate: `planned` if any step runs a
 * real command, `skipped` only if every step is a no-op, `none` without a test step. `node`/`cmd`
 * are the step that stands for the aggregate (the first planned one; for skipped, the first whose
 * whole command is a param, so its hint and editor name the right param).
 */
export interface PreviewTests {
  node: string | null;
  cmd: string | null;
  status: 'skipped' | 'planned' | 'none';
  reason: string;
  nodes: PreviewTestStep[];
  /**
   * Every test step whose whole command is one param (`{{params.test_cmd}}`), in workflow order, with
   * that param's declared default: what a launcher offers as "test command". Independent of `node`,
   * so a fixed `make lint` in front of the param step does not hide it.
   */
  editable: { node: string; param: string; declared: string }[];
}

/** One notification hook as a confirmation shows it: what is run or called, and never the value of a header or variable. */
export interface PreviewHook {
  id: string;
  label: string | null;
  enabled: boolean;
  events: string[];
  type: 'command' | 'webhook';
  /** The command as it could be typed, or the address, without the secrets that can be told in it. */
  target: string;
  /** Names of the variables or headers it is given. */
  given: string[];
  timeout_sec: number;
  /** How often it is sent again by itself (only what its receiver takes twice as one). */
  max_retries: number;
}

/** What of a run executes something or changes files, besides rex-wf's own Git worktrees. In no text is a secret shown (`redactSecrets`). */
export interface PreviewEffects {
  /** Every shell step, with the params filled in. `env`: only the names. */
  commands: { node: string; command: string; cwd: string; env: string[] }[];
  /** Done once in each new checkout, before anything else in it. */
  setup: { commands: string[]; copy_untracked: string[] };
  /**
   * What each agent may do without being asked. `attached`: it runs already, with what it was started with. `flags`: what
   * its program is given for that, also by the workflow (`extra_args`). `grants`: everything that rex-wf itself allows it, in
   * both modes, as the launch has it; the paths that only a run knows are `<checkout>`, `<run>` and `rex-wf`.
   */
  agents: { node: string; mode: 'auto' | 'manual' | 'attached'; flags: string[]; grants: Grant[]; tools: string[] | null; denied: string[]; mcp: string[]; env: string[]; shares: string | null }[];
}

export interface LaunchPreview {
  version: 1;
  ok: boolean;
  /** The machine the run and its panes are on (a run never spans hosts). */
  host: string;
  /** Where the run works: the repo root, or the launch folder (canonical path) outside Git. */
  repo: string;
  workspace_kind: WorkspaceKind;
  /** `host · dir · branch@HEAD`, or `host · dir · non-Git directory`. */
  location: string;
  source: { kind: 'template' | 'file'; name: string; file: string | null };
  workflow: { name: string; lands_code: boolean };
  base: { branch: string | null; sha: string | null };
  providers: { detected: ProviderProbe[]; used: Provider[]; missing: Provider[] };
  roles: PreviewRole[];
  attach: PreviewAttach[];
  tests: PreviewTests;
  landing: { gate: string; target_branch: string } | null;
  /** How long its agents may talk (absent without a discussion, and from older previews). `reopens`: the choices of a gate that let them talk again. */
  discussion?: { max_rounds: number; is_default: boolean; conclusion: string; reopens: { gate: string; label: string; max: number }[] };
  params: { declared: Record<string, string>; effective: Record<string, string> };
  /** The resolved agent definition of every agent node, by node id. */
  agents: Record<string, AgentDefinition>;
  /**
   * sha256 (hex) of the instructions file of every agent node whose definition uses
   * `instructions_file` (absent when the file cannot be read): the definition holds only its path.
   */
  instructions_digests: Record<string, string>;
  /**
   * The local script files each shell node (or hook, as `hook:<id>`) names, with the sha256 of what they hold (absent for a node
   * that names none): the workflow holds only their paths.
   */
  script_digests: Record<string, ScriptDigest[]>;
  /** What the run tells the outside, by a command or a web request, besides its steps (absent from older previews). */
  hooks?: PreviewHook[];
  /** What the run executes and what its agents may do (absent from older previews). */
  effects?: PreviewEffects;
  /** What the run is given besides its task (the texts themselves are not here); empty for most runs. */
  inputs: RunInputInfo[];
  summary: string;
  diagnostics: Diagnostic[];
  /** Source flags reproducing this preview: `rex-wf run <args…> --input …` starts exactly workflow_json. */
  args: string[];
  workflow_json: Record<string, unknown> | null;
  /** planSha of this preview: `run --expect-plan=<plan_sha>` refuses to start anything else. */
  plan_sha: string;
}

const NAMES: Record<Provider, string> = { claude: 'Claude', agy: 'Agy', codex: 'Codex' };

// ---------------------------------------------------------------------------
// flags shared by `rex-wf preview` and `rex-wf run`
// ---------------------------------------------------------------------------

const LAUNCH_OPTIONS = {
  coders: { type: 'string' },
  role: { type: 'string', multiple: true },
  gates: { type: 'string' },
  plan: { type: 'boolean' },
  attach: { type: 'boolean' },
  synthesizer: { type: 'string' },
  'max-rounds': { type: 'string' },
  model: { type: 'string', multiple: true },
  effort: { type: 'string', multiple: true },
  profile: { type: 'string', multiple: true },
  param: { type: 'string', multiple: true },
  bind: { type: 'string', multiple: true },
  replies: { type: 'string' },
  include: { type: 'string', multiple: true },
  layout: { type: 'string' },
  input: { type: 'string' },
  'input-file': { type: 'string' },
  'run-id': { type: 'string' },
  json: { type: 'boolean' },
  last: { type: 'boolean' },
  'expect-plan': { type: 'string' },
} as const;

export interface LaunchArgs {
  /** `template:<name>`, `workflow:<name>`, a bare name or a path; null when only `--last` was given. */
  spec: string | null;
  /** Template flags only (coders, roles, gates, plan, attach, synthesizer). */
  opts: NewOptions;
  params: Record<string, string>;
  bindings: Record<string, string>;
  files: LaunchFiles;
  layout?: Layout;
  input?: string;
  inputFile?: string;
  runId?: string;
  /** `run` only (preview ignores it): the plan_sha the user confirmed. */
  expectPlan?: string;
  json: boolean;
  last: boolean;
}

const splitList = (s: string) => s.split(',').map((x) => x.trim());

/** Parse `preview` / `run` arguments (one parser, so both accept the same flags). Usage errors exit 2. */
export function parseLaunchArgs(args: readonly string[]): LaunchArgs {
  let parsed;
  try {
    parsed = parseArgs({ args: [...args], allowPositionals: true, strict: true, options: LAUNCH_OPTIONS });
  } catch (e) {
    throw new CliError((e as Error).message, 2);
  }
  const { values: v, positionals } = parsed;
  if (positionals.length > 1) throw new CliError(`expected one workflow or template, got ${positionals.join(' ')}`, 2);
  if (v.layout !== undefined && v.layout !== 'stage-splits' && v.layout !== 'tabs') throw new CliError('--layout must be stage-splits or tabs', 2);
  if (v.coders !== undefined && !splitList(v.coders).every(Boolean)) throw new CliError('--coders needs a comma-separated list of agents', 2);
  if (v.gates !== undefined && !splitList(v.gates).some(Boolean)) throw new CliError('--gates needs at least one of plan, escalate, land', 2);
  const roles = kv(v.role, '--role');
  let maxRounds: number | undefined;
  try {
    if (v['max-rounds'] !== undefined) maxRounds = parseMaxRounds(v['max-rounds']);
  } catch (e) {
    throw new CliError((e as Error).message, 2);
  }
  const opts: NewOptions = {
    ...(v.coders !== undefined ? { coders: splitList(v.coders) } : {}),
    ...(Object.keys(roles).length ? { roles } : {}),
    ...(v.gates !== undefined ? { gates: splitList(v.gates).filter(Boolean) } : {}),
    ...(v.plan ? { plan: true } : {}),
    ...(v.attach ? { attach: true } : {}),
    ...(v.synthesizer !== undefined ? { synthesizer: v.synthesizer } : {}),
    ...(maxRounds !== undefined ? { maxRounds } : {}),
    ...settingFlags(v),
  };
  if (v.input !== undefined && v['input-file'] !== undefined) throw new CliError('--input and --input-file both give the task: use one of them', 2);
  return {
    spec: positionals[0] ?? null,
    opts,
    params: kv(v.param, '--param'),
    bindings: kv(v.bind, '--bind'),
    files: { ...(v.replies !== undefined ? { replies: v.replies } : {}), ...(v.include?.length ? { include: v.include } : {}) },
    ...(v.layout ? { layout: v.layout as Layout } : {}),
    ...(v.input !== undefined ? { input: v.input } : {}),
    ...(v['input-file'] !== undefined ? { inputFile: v['input-file'] } : {}),
    ...(v['run-id'] !== undefined ? { runId: v['run-id'] } : {}),
    ...(v['expect-plan'] !== undefined ? { expectPlan: v['expect-plan'] } : {}),
    json: !!v.json,
    last: !!v.last,
  };
}

const hasTemplateFlags = (o: NewOptions) => o.coders !== undefined || !!o.roles || o.gates !== undefined || !!o.plan || !!o.attach || o.synthesizer !== undefined || o.maxRounds !== undefined || ROLE_SETTINGS.some(([, of]) => o[of]);

/**
 * What a spec names: `template:<t>` / `workflow:<name>` force one kind; a bare name is a saved
 * workflow (`.rex-wf/workflows/<name>.json` or a path) first, else a template.
 */
export function resolveSource(repo: string, spec: string, opts: NewOptions = {}): PreviewSource {
  const template = (name: string): PreviewSource => {
    if (!isLaunchTemplate(name)) throw new CliError(`unknown template "${name}" (choose from ${TEMPLATE_NAMES.join(', ')})`, 2);
    return { kind: 'template', name, opts };
  };
  const file = (p: string): PreviewSource => {
    if (hasTemplateFlags(opts)) throw new CliError(`--coders, --role, --gates, --plan, --attach, --synthesizer, --max-rounds, --model, --effort and --profile apply to templates only; ${spec} is a saved workflow${isLaunchTemplate(spec) ? ` (use template:${spec} for the template)` : ''}`, 2);
    return { kind: 'file', path: p };
  };
  // A plain name means .rex-wf/workflows/<name>(.json) only: a stray file called `race` in the
  // current folder must not shadow the template. Paths (a "/" or ".json") are files as given.
  const dir = path.join(repo, '.rex-wf', 'workflows');
  const saved = (name: string) => [path.join(dir, `${name}.json`), path.join(dir, name)].find((f) => fs.statSync(f, { throwIfNoEntry: false })?.isFile()) ?? null;
  const isPath = (s: string) => s.includes('/') || s.endsWith('.json');
  if (spec.startsWith('template:')) return template(spec.slice('template:'.length));
  if (spec.startsWith('workflow:')) {
    const name = spec.slice('workflow:'.length);
    if (isPath(name)) return file(resolveWorkflowFile(repo, name));
    const found = saved(name);
    if (!found) throw new CliError(`workflow "${name}" not found in ${dir}`);
    return file(found);
  }
  if (isLaunchTemplate(spec)) {
    const found = saved(spec);
    return found ? file(found) : template(spec);
  }
  let found: string | null = null;
  try {
    found = resolveWorkflowFile(repo, spec);
  } catch {
    /* not a saved workflow */
  }
  if (found) return file(found);
  throw new CliError(`workflow "${spec}" not found: not a saved workflow (.rex-wf/workflows/) or a template (${TEMPLATE_NAMES.join(', ')})`);
}

/** The spec that names a source unambiguously: `template:<t>` or the workflow file's absolute path. */
export function sourceSpec(source: PreviewSource): string {
  return source.kind === 'template' ? `template:${source.name}` : path.resolve(source.path);
}

/**
 * CLI flags for a source, in the form parseLaunchArgs reads back: `[spec, ...flags]`. Home, the
 * editor and Lua start `rex-wf run <these> --input …` to run exactly what was previewed. A string
 * source is used as the spec verbatim; `opts` defaults to a template source's own options.
 * Provider detection is not a flag: run detects again.
 */
export function previewArgs(
  source: PreviewSource | string,
  opts: NewOptions = typeof source !== 'string' && source.kind === 'template' ? source.opts : {},
  params: Readonly<Record<string, string>> = {},
  bindings: Readonly<Record<string, string>> = {},
  layout?: Layout,
  files: Readonly<LaunchFiles> = {},
): string[] {
  const out = [typeof source === 'string' ? source : sourceSpec(source)];
  if (opts.coders !== undefined) out.push(`--coders=${opts.coders.join(',')}`);
  for (const [k, v] of Object.entries(opts.roles ?? {})) out.push(`--role=${k}=${v}`);
  if (opts.gates !== undefined) out.push(`--gates=${opts.gates.join(',')}`);
  if (opts.plan) out.push('--plan');
  if (opts.attach) out.push('--attach');
  if (opts.synthesizer !== undefined) out.push(`--synthesizer=${opts.synthesizer}`);
  if (opts.maxRounds !== undefined) out.push(`--max-rounds=${opts.maxRounds}`);
  for (const [flag, of] of ROLE_SETTINGS) for (const [k, v] of Object.entries(opts[of] ?? {})) out.push(`--${flag}=${k}=${v}`);
  for (const [k, v] of Object.entries(params)) out.push(`--param=${k}=${v}`);
  for (const [k, v] of Object.entries(bindings)) out.push(`--bind=${k}=${v}`);
  if (layout) out.push(`--layout=${layout}`);
  if (files.replies !== undefined) out.push(`--replies=${path.resolve(files.replies)}`);
  for (const f of files.include ?? []) out.push(`--include=${path.resolve(f)}`);
  return out;
}

// ---------------------------------------------------------------------------
// attach slots
// ---------------------------------------------------------------------------

/**
 * Non-throwing `--bind` check: every attach slot (`slot ?? id` of attach nodes) with its binding
 * status, plus diagnostics for unknown, unbound, gone, other-host or shell-only panes, a pane running another
 * agent than the slot's (`providerOf` its nodes; the engine's own rule, so it would never type
 * there), and one pane bound to two slots. Rex is only asked when a slot is bound.
 */
export async function checkAttachSlots(
  wf: Pick<Workflow, 'nodes'>,
  bindings: Readonly<Record<string, string>>,
  rex: () => PaneProbe,
  providerOf: (node: string) => Provider | null = () => null,
): Promise<{ attach: PreviewAttach[]; diagnostics: Diagnostic[] }> {
  const slots = new Map<string, string[]>();
  for (const n of wf.nodes) {
    if (n.type !== 'agent' || n.target !== 'attach') continue;
    const s = n.slot ?? n.id;
    slots.set(s, [...(slots.get(s) ?? []), n.id]);
  }
  const diagnostics: Diagnostic[] = [];
  for (const k of Object.keys(bindings)) {
    if (!slots.has(k)) {
      diagnostics.push({ level: 'error', code: 'attach_unknown_slot', message: `--bind ${k}: the workflow has no attach slot "${k}" (slots: ${[...slots.keys()].join(', ') || 'none'})` });
    }
  }
  let probe: PaneProbe | null = null;
  const attach = await Promise.all(
    [...slots].map(async ([slot, nodes]): Promise<PreviewAttach> => {
      const block = bindings[slot] || null;
      const row = (status: AttachStatus, foreground: string | null = null): PreviewAttach => ({ slot, nodes, block_id: block, status, foreground });
      const fail = (code: string, message: string) => diagnostics.push({ level: 'error', code, message, at: nodes[0] });
      if (!block) {
        fail('attach_unbound', `attach slot ${slot} is not bound to a pane: --bind ${slot}=<block_id>`);
        return row('unbound');
      }
      probe ??= rex();
      try {
        if (!(await probe.blockExists(block))) {
          fail('attach_missing', `--bind ${slot}=${block}: no such pane`);
          return row('missing');
        }
        const host = await checkHost(probe, block);
        if (host.kind === 'other') {
          fail('attach_other_host', `--bind ${slot}=${block}: that pane ${host.why}; pick a pane on this host`);
          return row('other_host');
        }
        if (host.kind === 'unknown') throw new Error(host.why);
        const fg = (await probe.process(block)).foreground ?? null;
        if (!fg || isShellName(fg.name)) {
          fail('attach_not_agent', `--bind ${slot}=${block}: no agent is running in that pane (foreground: ${fg?.name ?? 'none'}); start it first`);
          return row('shell', fg?.name ?? null);
        }
        const name = fg.name.slice(fg.name.lastIndexOf('/') + 1);
        const wrong = [...new Set(nodes.map(providerOf))].find((p): p is Provider => !!p && !adapterFor(p).processNames.includes(name));
        if (wrong) {
          fail('attach_wrong_agent', `--bind ${slot}=${block}: that pane runs ${name}, not a ${wrong} agent (${nodes.join(', ')} ${nodes.length === 1 ? 'is' : 'are'} ${wrong}); pick a ${wrong} pane or change the agent`);
          return row('wrong_agent', fg.name);
        }
        return row('ok', fg.name);
      } catch (e) {
        fail('attach_missing', `--bind ${slot}=${block}: cannot check the pane (${(e as Error).message.split('\n')[0]})`);
        return row('missing');
      }
    }),
  );
  const owner = new Map<string, string>();
  for (const a of attach) {
    if (!a.block_id) continue;
    const first = owner.get(a.block_id);
    if (first === undefined) {
      owner.set(a.block_id, a.slot);
      continue;
    }
    diagnostics.push({ level: 'error', code: 'attach_duplicate', message: `--bind ${a.slot}=${a.block_id}: that pane is already bound to slot ${first}; each slot needs its own pane`, at: a.nodes[0]! });
    a.status = 'duplicate';
  }
  return { attach, diagnostics };
}

/** One Rex answer per block for a whole preview (the template's pane agents, then the slot check). */
function memoProbe(make: () => PaneProbe): PaneProbe {
  let base: PaneProbe | null = null;
  const get = () => (base ??= make());
  const exists = new Map<string, Promise<boolean>>();
  const procs = new Map<string, ReturnType<PaneProbe['process']>>();
  let host: ReturnType<typeof localHostOf> | null = null;
  return {
    localHost: () => (host ??= localHostOf(get())),
    sessionOf: async (b) => (await get().sessionOf?.(b)) ?? null,
    listBlocks: async (s) => (await get().listBlocks?.(s)) ?? [],
    blockExists: (b) => {
      if (!exists.has(b)) exists.set(b, get().blockExists(b));
      return exists.get(b)!;
    },
    process: (b) => {
      if (!procs.has(b)) procs.set(b, get().process(b));
      return procs.get(b)!;
    },
  };
}

/**
 * A template's attach slots follow the agent already running in the pane picked for them (a codex
 * pane makes that debater codex), unless `--role` names the agent: the engine only types into a
 * pane whose foreground is the slot's own provider.
 */
async function paneRoles(name: LaunchTemplate, opts: NewOptions, bindings: Readonly<Record<string, string>>, probe: PaneProbe): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (!opts.attach) return out;
  for (const [slot, block] of Object.entries(bindings)) {
    if (!block || !isTemplateRole(name, slot, opts) || opts.roles?.[slot]) continue;
    const fg = await probe.process(block).then(
      (r) => r.foreground?.name ?? null,
      () => null,
    );
    const p = fg ? providerOfProcess(fg) : null;
    if (p) out[slot] = p;
  }
  return out;
}

/**
 * The options a template launch is generated from: an attached panel started without `--coders` has one
 * panelist per pane bound to it (`--bind panel_1=… --bind panel_2=…`), so nobody has to name agents
 * that their panes already tell. `fromPanes` then says which agent each slot is.
 */
function boundPanelOptions(name: LaunchTemplate, opts: NewOptions, bindings: Readonly<Record<string, string>>): NewOptions {
  if (name !== 'panel' || !opts.attach || opts.coders) return opts;
  const n = Math.max(0, ...Object.keys(bindings).map((k) => Number(PANEL_SLOT.exec(k)?.[1] ?? 0)));
  return n && n <= MAX_CODERS ? { ...opts, coders: Array.from({ length: n }, () => 'claude') } : opts;
}

/** `/Users/me/x` as `~/x`. */
const tilde = (dir: string): string => {
  const home = os.homedir();
  return dir === home || dir.startsWith(home + path.sep) ? `~${dir.slice(home.length)}` : dir;
};

// ---------------------------------------------------------------------------
// the preview
// ---------------------------------------------------------------------------

/** buildPreview plus the validated workflow and agent map that `run` hands to createRun. */
export interface PreviewResult {
  preview: LaunchPreview;
  workflow?: Workflow;
  agents: Record<string, AgentDefinition>;
  /** `preview.inputs` with their texts, as read when their digests were taken. */
  inputs: RunInput[];
}

export async function buildPreview(i: PreviewInput): Promise<LaunchPreview> {
  return (await previewWithWorkflow(i)).preview;
}

export async function previewWithWorkflow(i: PreviewInput): Promise<PreviewResult> {
  const diagnostics: Diagnostic[] = [];
  const err = (code: string, message: string, at?: string) => diagnostics.push({ level: 'error', code, message, ...(at ? { at } : {}) });
  const params = i.params ?? {};
  const bindings = i.bindings ?? {};

  const detected = (i.detect ?? (() => detectProviders()))();
  const available = detected.filter((p) => p.installed).map((p) => p.provider);
  // Only real detection reads REX_WF_PROVIDERS (an injected detect is the whole truth).
  const override = i.detect ? null : providerOverride();
  const overrideWarning = providerOverrideWarning(override);
  if (overrideWarning) diagnostics.push({ level: 'warning', code: 'providers_override', message: overrideWarning });
  // Read-only: never start a Rex server just to look at panes.
  const probe = memoProbe(() => i.rex ?? new RexClient({ autostart: false }));

  // Working directory and base commit (read-only git queries).
  let repo = i.repo;
  let kind: WorkspaceKind = 'git';
  let branch: string | null = null;
  let sha: string | null = null;
  try {
    ({ dir: repo, kind } = await workspaceAt(i.repo));
    if (kind === 'git') {
      branch = await currentBranch(repo);
      sha = await revParse(repo, 'HEAD');
      if (!sha) err('no_commits', `${repo} has no commits yet; commit something first (runs start from a commit)`);
    }
  } catch (e) {
    err('not_a_repo', `cannot tell whether ${i.repo} is in a Git repository: ${(e as Error).message.split('\n')[0]}`);
  }

  // The workflow JSON that Start would run / Save would write.
  let raw: Record<string, unknown> | null = null;
  let declared: Record<string, string> = {};
  if (i.source.kind === 'template') {
    const opts = boundPanelOptions(i.source.name, i.source.opts, bindings);
    const fromPanes = await paneRoles(i.source.name, opts, bindings, probe);
    const roles = { ...fromPanes, ...i.source.opts.roles };
    try {
      raw = generateWorkflow(i.source.name, {
        ...opts,
        ...(Object.keys(roles).length ? { roles } : {}),
        ...(available.length ? { providers: available } : { providers: undefined }),
      });
    } catch (e) {
      if (!(e instanceof NewError)) throw e;
      err('bad_options', e.message);
    }
  } else {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(i.source.path, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>;
      else err('invalid_json', `${i.source.path}: not a JSON object`);
    } catch (e) {
      err('invalid_json', `${i.source.path}: ${(e as Error).message}`);
    }
  }
  if (raw) {
    declared = { ...((raw.params ?? {}) as Record<string, string>) };
    const unknown = Object.keys(params).filter((k) => !Object.hasOwn(declared, k));
    for (const k of unknown) err('unknown_param', `unknown param "${k}" (declared: ${Object.keys(declared).join(', ') || 'none'})`);
    // A template is generated for this launch, so --param becomes its default (what Save writes too);
    // a saved workflow stays as written and gets the params at run time.
    if (i.source.kind === 'template' && !unknown.length) setParamDefaults(raw, params);
    if (i.layout) raw.layout = i.layout;
  }
  const effective = { ...declared, ...params };

  let workflow: Workflow | undefined;
  let agents: Record<string, AgentDefinition> = {};
  if (raw) {
    let repoAgents: Record<string, AgentDefinition> = {};
    try {
      repoAgents = loadRepoAgents(repo);
    } catch (e) {
      err('repo_agents', (e as Error).message);
    }
    const cache = new Map<Provider, string[] | null>();
    const v = validateWorkflow(raw, {
      repoAgents,
      forkProviders: FORK_PROVIDERS,
      // Only workflows that name a native agent get here; true = cannot tell. Claude and Codex read
      // their config files, so they are checked whatever REX_WF_PROVIDERS says. Agy lists its agents
      // by running `agy agents`, which needs agy really on PATH; the e2e fake agent has none to list.
      nativeAgentExists: (provider, name) => {
        if (process.env.REX_WF_FAKE_AGENT) return true;
        if (provider === 'agy' && !onRealPath('agy')) return true;
        if (!cache.has(provider)) cache.set(provider, adapterFor(provider).nativeAgents(repo));
        const list = cache.get(provider);
        return list == null ? true : list.includes(name);
      },
    });
    const cannot = i.source.kind === 'template' ? roleSettingProblems(raw, i.source.opts, v.agents) : [];
    diagnostics.push(...v.diagnostics.filter((d) => d.code !== 'effort_ignored' || !cannot.some((x) => x.at === d.at)));
    for (const x of cannot) err('bad_options', x.message, x.at);
    workflow = v.ok ? v.workflow : undefined;
    agents = v.agents;
  }

  const roles: PreviewRole[] = [];
  const nodeAgents: Record<string, AgentDefinition> = {};
  const instructionsDigests: Record<string, string> = {};
  for (const n of workflow?.nodes ?? []) {
    if (n.type !== 'agent') continue;
    const attach = n.target === 'attach';
    const def = resolveAgent(n.agent, agents);
    if (def) nodeAgents[n.id] = def;
    // The file createRun freezes for the agent; a missing one stays as before (no diagnostic).
    const f = def ? instructionsFilePath(def, repo) : null;
    if (f) {
      try {
        instructionsDigests[n.id] = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
      } catch {
        /* unreadable: the agent is told so */
      }
    }
    roles.push({
      node: n.id,
      provider: def?.provider ?? null,
      agent: agentRefName(n.agent),
      placement: attach ? 'attach' : (agentWorkspace(n) ?? 'worktree'),
      session: n.session ?? 'new',
      slot: attach ? (n.slot ?? n.id) : null,
    });
  }

  // Providers that must be launched here (attached panes already run theirs).
  const used: Provider[] = [];
  const usedBy = new Map<Provider, string[]>();
  for (const r of roles) {
    if (r.placement === 'attach' || !r.provider) continue;
    if (!usedBy.has(r.provider)) used.push(r.provider);
    usedBy.set(r.provider, [...(usedBy.get(r.provider) ?? []), r.node]);
  }
  const missing = used.filter((p) => !available.includes(p));
  for (const p of missing) {
    const nodes = usedBy.get(p)!;
    const fix = i.source.kind === 'template' ? 'install it or pick another agent with --coders / --role' : 'install it or change the agent in the workflow';
    const none = available.length ? '' : ` (${noProviderReason(override)})`;
    err('provider_not_installed', `${p} is not installed${none}; used by ${nodes.join(', ')}: ${fix}`, nodes[0]);
  }

  const inputs: RunInput[] = [];
  const combines = i.source.kind === 'template' && i.source.name === 'synthesize';
  if (combines && i.files?.replies === undefined) err('replies', 'synthesize combines replies that open agents already gave: copy them with rex-wf replies --out <folder> <block>…, then pass --replies <folder>');
  else if (!combines && i.files?.replies !== undefined) err('replies', '--replies only applies to template:synthesize');
  else if (i.files?.replies !== undefined) {
    try {
      inputs.push(...readReplies(i.files.replies));
    } catch (e) {
      err('replies', `--replies: ${(e as Error).message}`);
    }
  }
  if (i.files?.include?.length) {
    const inc = readIncludes(i.files.include, repo);
    inputs.push(...inc.inputs);
    for (const e of inc.errors) err('include', `--include: ${e}`);
    if (workflow && !workflow.nodes.some((n) => n.type === 'agent' && parseTemplate(n.prompt).some((r) => r.ok && r.ref.kind === 'run' && r.ref.field === 'input'))) {
      diagnostics.push({ level: 'warning', code: 'include_unused', message: 'no agent of this workflow gets the task ({{run.input}}), which is where the included files are named: nobody will know of them' });
    }
  }
  for (const x of inputs) if (x.kind === 'reply' && x.cut) diagnostics.push({ level: 'warning', code: 'reply_cut', message: `the reply from "${x.name}" may be cut off: ${x.cut}` });

  const providerOf = (node: string) => roles.find((r) => r.node === node)?.provider ?? null;
  const { attach, diagnostics: attachDiags } = workflow ? await checkAttachSlots(workflow, bindings, () => probe, providerOf) : { attach: [], diagnostics: [] };
  diagnostics.push(...attachDiags);
  for (const a of attach) {
    const from = inputs.find((x) => x.kind === 'reply' && x.source === a.block_id);
    if (!from) continue;
    diagnostics.push({ level: 'error', code: 'attach_reply_source', message: `--bind ${a.slot}=${a.block_id}: ${sourceRefusal(from)}`, at: a.nodes[0]! });
    a.status = 'reply_source';
  }

  // Outside Git only an attach-only report workflow runs: say what needs the repository, before anything is created.
  const refusal = kind === 'non-git' && workflow ? nonGitRefusal(workflow, repo) : null;
  if (refusal) err('not_a_repo', refusal);
  const own = ownSynthesis(roles);
  if (own) diagnostics.push({ level: 'warning', code: 'synthesis_bias', message: `the synthesis is written by ${own}'s open agent, which also judges its own answer; ${kind === 'git' ? '--synthesizer new starts a separate agent instead' : 'a separate synthesizer needs a Git repository'}`, at: 'synthesize' });

  const tests = testPlan(workflow, effective, declared);
  if (tests.status === 'skipped') {
    diagnostics.push({ level: 'warning', code: 'tests_skipped', message: skippedTestsNote(tests, workflow), ...(tests.node ? { at: tests.node } : {}) });
  }

  const scripts = workflow ? scriptDigests(workflow, effective, repo, sha) : {};
  for (const [node, ds] of Object.entries(scripts)) for (const d of ds) diagnostics.push(...scriptProblem(workflow!, node, d));
  for (const x of workflow && sha ? uncommittedScripts(workflow, effective, repo, scripts) : []) {
    const message = x.committed
      ? `${x.path} has changes that are not committed: this step runs in a checkout, which gets the committed file`
      : `${x.path} is not committed, so the checkout this step runs in does not get it: commit it, or list it under workspace_setup.copy_untracked`;
    diagnostics.push({ level: 'warning', code: 'script_uncommitted', message, at: x.node });
  }

  const target = branch ?? 'HEAD';
  let landing: LaunchPreview['landing'] = null;
  let landsCode = false;
  let discussion: LaunchPreview['discussion'];
  if (workflow) {
    const g = new Graph(workflow);
    discussion = discussionPlan(workflow, g, i.source.kind === 'template' && i.source.opts.maxRounds === undefined);
    const gate = workflow.nodes.find((n) => n.type === 'gate' && g.landingChoices(n).length);
    if (gate) landing = { gate: gate.id, target_branch: target };
    landsCode = !!gate || workflow.nodes.some((n) => n.type === 'shell' && n.role === 'land');
  }
  // The run would record "HEAD" as the branch to land on, and its land step could never pass.
  if (landsCode && sha && branch === null) {
    err('detached_head', `${repo} is on a detached HEAD (${sha.slice(0, 10)}); this workflow lands code on a branch: check out that branch first (git switch <branch>)`);
  }

  const name = workflow?.name ?? (typeof raw?.name === 'string' ? raw.name : i.source.kind === 'template' ? i.source.name : path.basename(i.source.path, '.json'));
  const source = i.source.kind === 'template' ? { kind: 'template' as const, name: i.source.name, file: null } : { kind: 'file' as const, name: path.basename(i.source.path, '.json'), file: path.resolve(i.source.path) };
  const preview: Omit<LaunchPreview, 'plan_sha'> = {
    version: 1,
    ok: !diagnostics.some((d) => d.level === 'error'),
    host: os.hostname().replace(/\.local$/, ''),
    repo,
    workspace_kind: kind,
    location: '',
    source,
    workflow: { name, lands_code: landsCode },
    base: { branch, sha },
    providers: { detected, used, missing },
    roles,
    attach,
    tests,
    landing,
    ...(discussion ? { discussion } : {}),
    params: { declared, effective },
    agents: nodeAgents,
    instructions_digests: instructionsDigests,
    script_digests: scripts,
    ...(workflow?.notifications.length ? { hooks: workflow.notifications.map(previewHook) } : {}),
    ...(workflow ? { effects: effectsOf(workflow, nodeAgents, effective) } : {}),
    inputs: inputInfos(inputs),
    summary: summarize({ template: i.source.kind === 'template' ? i.source.name : name, replies: inputs.filter((x) => x.kind === 'reply').length, maxRounds: i.source.kind === 'template' ? i.source.opts.maxRounds : undefined, roles, attach, tests, landing, landsCode, executes: !!workflow && (workflow.nodes.some((n) => n.type === 'shell' || n.type === 'agent') || workflow.notifications.some((h) => h.enabled)), target }),
    diagnostics,
    args: previewArgs(i.source, i.source.kind === 'template' ? stripProviders(i.source.opts) : {}, params, bindings, i.layout, i.files),
    workflow_json: raw,
  };
  preview.location = [preview.host, tilde(repo), kind === 'non-git' ? 'non-Git directory' : `${branch ?? 'HEAD'}@${sha?.slice(0, 10) ?? 'no commits'}`].join(' · ');
  return { preview: { ...preview, plan_sha: planSha(preview) }, ...(workflow ? { workflow } : {}), agents, inputs };
}

/** The panelist whose open pane also writes an attached panel's synthesis (`panel_1`), or null. */
function ownSynthesis(roles: readonly PreviewRole[]): string | null {
  const s = roles.find((r) => r.node === 'synthesize' && r.placement === 'attach');
  return roles.find((r) => r !== s && r.slot !== null && r.slot === s?.slot && PANEL_SLOT.test(r.node))?.node ?? null;
}

/** Whether the provider's CLI is on the real PATH (REX_WF_PROVIDERS and the fake agent aside). */
function onRealPath(provider: Provider): boolean {
  return !!detectProviders({ PATH: process.env.PATH }).find((d) => d.provider === provider)?.path;
}

/** JSON with every object's keys sorted, so equal plans hash equally whatever the key order. */
function canonicalJson(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, (x as Record<string, unknown>)[k]])) : x,
  );
}

/**
 * sha256 of what a confirmation agreed to: the working directory and its kind, the workflow, effective params, pane bindings, base
 * commit, each agent node's resolved definition and instructions file contents, the script files that shell
 * nodes and notification hooks name, the roles, and what the run is given besides its task. A
 * launcher passes it to `run --expect-plan`, which refuses if a saved workflow, repo agent,
 * instructions file, script, base commit or detected provider changed in between. Works on a preview read
 * back from JSON.
 */
export function planSha(p: Pick<LaunchPreview, 'repo' | 'workspace_kind' | 'workflow_json' | 'params' | 'attach' | 'base' | 'agents' | 'roles' | 'instructions_digests'> & Partial<Pick<LaunchPreview, 'inputs' | 'script_digests'>>): string {
  const bindings = Object.fromEntries(p.attach.flatMap((a) => (a.block_id ? [[a.slot, a.block_id]] : [])));
  const plan = {
    workdir: p.repo,
    workspace_kind: p.workspace_kind,
    workflow_json: p.workflow_json,
    params: p.params.effective,
    bindings,
    base: { branch: p.base.branch, sha: p.base.sha },
    agents: p.agents,
    instructions: p.instructions_digests,
    roles: p.roles,
    ...(p.script_digests && Object.keys(p.script_digests).length ? { scripts: p.script_digests } : {}),
    ...(p.inputs?.length ? { inputs: p.inputs } : {}),
  };
  return crypto.createHash('sha256').update(canonicalJson(plan)).digest('hex');
}

/** `run --expect-plan`: refuse (exit 3, showing the plan as it is now) when the plan changed. What is no whole plan_sha says nothing about that. */
export function checkExpectedPlan(p: LaunchPreview, expected: string | undefined): void {
  if (expected === undefined || expected === p.plan_sha) return;
  if (!/^[0-9a-f]{64}$/.test(expected)) {
    const what = /^[0-9a-f]+$/i.test(expected) ? `${expected.length} hex digits` : 'no plan_sha';
    throw new CliError(`--expect-plan needs the full 64-character plan_sha that rex-wf preview prints (lowercase hex); this is ${what}, so the plan was not compared and nothing was started`, 2);
  }
  throw new CliError(`the launch plan changed since it was confirmed; nothing was started. It is now:\n${formatPreview(p).trimEnd()}`, 3);
}

function stripProviders(o: NewOptions): NewOptions {
  const { providers: _, ...rest } = o;
  return rest;
}

/** What keeps a script from running as it is now: only warnings, since an earlier step may put it right. */
function scriptProblem(wf: Workflow, at: string, d: ScriptDigest): Diagnostic[] {
  const n = wf.nodes.find((x) => x.id === at);
  const warn = (code: string, message: string): Diagnostic[] => [{ level: 'warning', code, message, at }];
  if (hookOfKey(at) !== null && d.status === 'missing') return warn('script_missing', `${d.path} does not exist: this notification fails unless a step creates it`);
  if (d.status === 'missing') return warn('script_missing', `${d.path} does not exist: this step fails unless an earlier one creates it`);
  if (d.status === 'not_a_file') return warn('script_not_a_file', `${d.path} is not a file`);
  if (d.status === 'unreadable') return warn('script_unreadable', `${d.path} cannot be read, so a change of it would not be noticed`);
  if (d.not_executable) return warn('script_not_executable', `${d.path} is run as a program but is not executable: chmod +x it, or name what runs it (bash ${d.path})`);
  // Nothing but the command itself can put a file into a folder that is made for it.
  if (d.status === 'later' && n?.type === 'shell' && n.cwd === 'iteration' && n.argv) return warn('script_missing', `${d.path} cannot be there: the step's own folder is empty when it starts. Run it in the repository, or give its full path`);
  return [];
}

function testPlan(wf: Workflow | undefined, params: Record<string, string>, declared: Record<string, string>): PreviewTests {
  const nodes: PreviewTestStep[] = [];
  const editable: PreviewTests['editable'] = [];
  for (const n of wf?.nodes ?? []) {
    if (n.type !== 'shell' || n.role !== 'test') continue;
    const param = testCmdParam(n);
    if (param !== null) editable.push({ node: n.id, param, declared: declared[param] ?? '' });
    const cmd = displayCommand(n, params);
    if (!testCommand(n, params)?.noop) nodes.push({ node: n.id, cmd, status: 'planned', reason: 'runs at the integrated commit before landing' });
    else nodes.push({ node: n.id, cmd, status: 'skipped', reason: `no test command (${param ? `${param}=` : ''}${JSON.stringify(cmd)})` });
  }
  if (!nodes.length) return { node: null, cmd: null, status: 'none', reason: 'no test step', nodes, editable };
  const planned = nodes.filter((t) => t.status === 'planned');
  if (planned.length) {
    const reason = planned.length === 1 ? planned[0]!.reason : `${planned.length} test steps run at the integrated commit before landing`;
    return { node: planned[0]!.node, cmd: planned[0]!.cmd, status: 'planned', reason, nodes, editable };
  }
  const lead = nodes.find((t) => editable.some((e) => e.node === t.node)) ?? nodes[0]!;
  const reason = nodes.length === 1 ? lead.reason : `no test command in any test step (${nodes.map((t) => `${t.node}: ${t.reason.replace(/^no test command \((.*)\)$/, '$1')}`).join('; ')})`;
  return { node: lead.node, cmd: lead.cmd, status: 'skipped', reason, nodes, editable };
}

export { testCmdParam };

/** What to say about skipped tests (the preview warning and `run`'s stderr line). */
export function skippedTestsNote(t: PreviewTests, wf?: Pick<Workflow, 'nodes'>): string {
  const n = wf?.nodes.find((x) => x.id === t.node);
  const p = n?.type === 'shell' ? testCmdParam(n) : null;
  return `tests: SKIPPED, ${t.reason}; landing will ask you to acknowledge untested code${p ? ` (pass --param ${p}="<command>" to run tests)` : ''}`;
}

// ---------------------------------------------------------------------------
// summary line
// ---------------------------------------------------------------------------

function summarize(s: {
  template: string;
  replies: number;
  maxRounds: number | undefined;
  roles: PreviewRole[];
  attach: PreviewAttach[];
  tests: PreviewTests;
  landing: LaunchPreview['landing'];
  landsCode: boolean;
  /** A command, an agent or a notification hook can change something, whether rex-wf merges anything or not. */
  executes: boolean;
  target: string;
}): string {
  const by = new Map(s.roles.map((r) => [r.node, r]));
  const label = (r: PreviewRole | undefined) => (r ? (r.provider ? NAMES[r.provider] : r.agent) : '?');
  const group = (rs: PreviewRole[]) => [...new Set(rs.map(label))].join(', ');
  const many = (re: RegExp) => s.roles.filter((r) => re.test(r.node));
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const has = (...ids: string[]) => ids.every((id) => by.has(id));

  let who: string | null = null;
  let placed = false;
  switch (s.template) {
    case 'solo':
      if (has('worker')) who = label(by.get('worker'));
      break;
    case 'pair':
      if (has('coder', 'reviewer')) who = `${label(by.get('coder'))} coder + ${label(by.get('reviewer'))} reviewer`;
      break;
    case 'discuss':
      if (has('agent_a', 'agent_b')) {
        placed = true;
        who = by.get('agent_a')!.placement === 'attach' ? '2 agents talk in open panes' : `${label(by.get('agent_a'))} + ${label(by.get('agent_b'))} talk in new panes`;
        if (s.maxRounds !== undefined) who += `, at most ${s.maxRounds} rounds`;
      }
      break;
    case 'panel': {
      const p = many(/^panel_\d+$/);
      if (!p.length || !has('synthesize')) break;
      const own = ownSynthesis(s.roles);
      const attached = p[0]!.placement === 'attach';
      placed = attached;
      who = `${plural(p.length, attached ? 'open agent' : 'panelist')} + synthesis (${own ? `${label(by.get('synthesize'))}, reuses ${own}` : `${attached ? 'new ' : ''}${label(by.get('synthesize'))}`})`;
      break;
    }
    case 'team':
    case 'gated': {
      const c = many(/^coder_\d+$/);
      if (c.length && has('planner', 'reviewer')) who = `planner (${label(by.get('planner'))}) + ${plural(c.length, 'coder')} (${group(c)}) + reviewer (${label(by.get('reviewer'))})`;
      break;
    }
    case 'race': {
      const c = many(/^coder_\d+$/);
      if (c.length && has('judge')) who = `${plural(c.length, 'coder')} race (${group(c)}) + judge (${label(by.get('judge'))})`;
      break;
    }
    case 'lead': {
      const h = many(/^helper_\d+$/);
      if (has('lead', 'researcher')) who = `lead (${label(by.get('lead'))}) + researcher (${label(by.get('researcher'))}) + ${plural(h.length, 'helper')} (${group(h)})`;
      break;
    }
  }
  if (s.template === 'synthesize' && has('synthesize') && s.replies) {
    placed = true;
    who = `${s.replies} copied ${s.replies === 1 ? 'reply' : 'replies'} + synthesis (${label(by.get('synthesize'))}, ${by.get('synthesize')!.placement === 'attach' ? 'an open agent' : 'a new agent'})`;
  }
  if (who === null) who = s.roles.length === 1 ? label(s.roles[0]) : s.roles.length ? `${plural(s.roles.length, 'agent')} (${group(s.roles)})` : 'no agents';

  const parts = [who];
  if (!placed) {
    const wt = s.roles.filter((r) => r.placement === 'worktree').length;
    if (wt) parts.push(wt === 1 ? 'new worktree' : 'new worktrees');
    if (s.attach.length) parts.push(`${plural(s.attach.length, 'open pane')}`);
  }
  if (s.tests.status === 'skipped') parts.push('tests skipped');
  else if (s.tests.status === 'planned') {
    const cmds = s.tests.nodes.filter((t) => t.status === 'planned').map((t) => t.cmd).join('; ');
    parts.push(`tests: ${cmds.length > 40 ? `${cmds.slice(0, 39)}…` : cmds}`);
  }
  if (s.landing) parts.push(`approval before merge to ${s.landing.target_branch}`);
  else if (s.landsCode) parts.push(`merges to ${s.target}`);
  else parts.push(s.executes ? 'no managed merge' : 'report only');
  return parts.join(' · ');
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

/** Error codes that mean "bad command line" (exit 2 for `run`, as before the preview existed). */
const USAGE_CODES = new Set(['bad_options', 'unknown_param', 'attach_unknown_slot', 'attach_unbound', 'attach_missing', 'attach_other_host', 'attach_not_agent', 'attach_wrong_agent', 'attach_duplicate', 'attach_reply_source', 'replies', 'include']);

/** Exit code for a run refused by its preview: 2 for flag/binding problems, else 1. */
export function refusalCode(p: LaunchPreview): number {
  return p.diagnostics.some((d) => d.level === 'error' && USAGE_CODES.has(d.code)) ? 2 : 1;
}

function previewHook(h: NotificationHook): PreviewHook {
  const t = h.target;
  const [target, given] = t.type === 'command' ? [shownArgs(t.argv), Object.keys(t.env ?? {})] : [redactUrl(t.url), Object.keys(t.headers ?? {})];
  return { id: h.id, label: h.label ?? null, enabled: h.enabled, events: [...h.events], type: t.type, target, given, timeout_sec: t.timeout_sec, max_retries: h.max_retries };
}

/** The notification hooks, one line each: `ping on gate, finish: runs ./ping.sh --now`. */
export function hookPreviewLines(p: Pick<LaunchPreview, 'hooks'>): string[] {
  return (p.hooks ?? []).map((h) => {
    const does = h.type === 'command' ? `runs ${h.target}` : `sends to ${h.target}`;
    const with_ = h.given.length ? ` (with ${h.given.join(', ')})` : '';
    const more = h.max_retries ? ` · up to ${h.max_retries} ${h.max_retries === 1 ? 'retry' : 'retries'}` : '';
    return `${h.id} on ${h.events.join(', ')}: ${h.enabled ? does : `off (${does})`}${with_}${more}`.replace(/[\x00-\x1f\x7f-\x9f]|\p{Bidi_Control}/gu, '�');
  });
}

function effectsOf(wf: Workflow, agents: Readonly<Record<string, AgentDefinition>>, params: Record<string, string>): PreviewEffects {
  return {
    commands: wf.nodes.flatMap((n) => (n.type !== 'shell' ? [] : [{
      node: n.id, command: displayCommand(n, params), cwd: n.subdir ? `${n.cwd}/${n.subdir}` : n.cwd, env: Object.keys(n.env ?? {}),
    }])),
    setup: { commands: wf.workspace_setup.commands.map((c) => redactSecrets(c)), copy_untracked: [...wf.workspace_setup.copy_untracked] },
    agents: wf.nodes.flatMap((n): PreviewEffects['agents'] => {
      const a = agents[n.id];
      if (n.type !== 'agent' || !a) return [];
      const none = { flags: [], grants: [], tools: null, denied: [], mcp: [], env: [], shares: null };
      if (n.target === 'attach') return [{ node: n.id, mode: 'attached' as const, ...none }];
      return [{
        node: n.id, mode: a.mode, flags: [...(a.mode === 'auto' ? adapterFor(a.provider).autoArgs : []), ...(a.extra_args.length ? [shownArgs(a.extra_args)] : [])],
        grants: adapterFor(a.provider).grants({ bin: 'rex-wf', nodesDir: '<run>/nodes', cwd: '<checkout>', agent: a }),
        tools: a.tools?.length ? a.tools : null, denied: a.disallowed_tools ?? [], mcp: a.mcp_config.map((m) => (m.trimStart().startsWith('{') ? '(inline)' : m)), env: a.env,
        shares: n.session?.startsWith('reuse:') ? n.session.slice('reuse:'.length) : null,
      }];
    }),
  };
}

/** Where a shell step runs, in words. */
function cwdWords(cwd: string): string {
  const [root, ...sub] = cwd.split('/');
  const at = sub.length ? `/${sub.join('/')}` : '';
  if (root === 'repo') return `in the repository itself${at && ` (.${at})`}`;
  if (root === 'integration') return `in the integration checkout${at && ` (.${at})`}`;
  if (root === 'run' || root === 'iteration') return `in the folder of the ${root === 'run' ? 'run' : 'step'}${at && ` (.${at})`}`;
  return `in the checkout of ${root!.replace(/^worktree:/, '')}${at && ` (.${at})`}`;
}

/** One line for a terminal: a line break shows, and nothing else that a terminal would obey is left. */
const shownLine = (s: string) => s.replace(/\r?\n/g, ' ⏎ ').replace(/[\x00-\x1f\x7f-\x9f]|\p{Bidi_Control}/gu, '�');

/** What the run executes and may change, in sections (none for the preview of an older rex-wf). */
export function effectLines(p: Pick<LaunchPreview, 'effects'>): { title: string; lines: string[] }[] {
  const { effects: e } = p;
  if (!e) return [];
  const names = (what: string, xs: readonly string[]) => (xs.length ? [`${what} ${xs.join(', ')}`] : []);
  const agents = e.agents.map((a) => {
    if (a.mode === 'attached') return `${a.node}: an open agent, with the permissions that it was started with`;
    if (a.shares) return `${a.node}: goes on in the session of ${a.shares}, with its permissions`;
    const how = a.mode === 'auto' ? `auto, ${AUTO}` : 'manual, asks as your own settings of it say';
    return [`${a.node}: ${how}${a.flags.length ? ` (${a.flags.join(' ')})` : ''}`, ...a.grants.map((g) => g.says).filter((x) => x !== AUTO), ...names('tools', a.tools ?? []), ...names('never', a.denied), ...names('MCP', a.mcp), ...names('gets', a.env)].join(' · ');
  });
  return [
    { title: 'Commands', lines: e.commands.map((c) => [`${c.node}: ${c.command}`, cwdWords(c.cwd), ...names('with', c.env)].join(' · ')) },
    { title: 'Setup of each new checkout', lines: [...e.setup.commands.map((c) => `runs ${c}`), ...e.setup.copy_untracked.map((f) => `copies ${f} from your checkout`)] },
    { title: 'Agent permissions', lines: agents },
  ].filter((s) => s.lines.length).map((s) => ({ ...s, lines: s.lines.map(shownLine) }));
}

/** What a confirmation is good for, and what it is not. */
export const PLAN_NOTE = 'This confirms the workflow plan (steps, params, panes, agents, base commit, named scripts), not the text of the task or the files it names: those are read later, as they are then.';

/** How long the agents of a discussion may talk, and how often a gate can have them talk again. */
function discussionPlan(wf: Workflow, g: Graph, isDefault: boolean): LaunchPreview['discussion'] {
  const d = g.discussion();
  if (!d) return undefined;
  const loops = g.edges.filter((e) => e.loop && e.to === d.opener);
  const back = loops.find((e) => e.from === d.replier);
  if (!back) return undefined;
  const reopens = loops.flatMap((e) => {
    const n = wf.nodes.find((x) => x.id === e.from);
    if (n?.type !== 'gate') return [];
    return [{ gate: n.id, label: n.choices?.find((c) => c.id === e.port)?.label ?? e.port, max: e.maxTraversals ?? 1 }];
  });
  return { max_rounds: (back.maxTraversals ?? 1) + 1, is_default: isDefault, conclusion: d.conclusion, reopens }; // the first round comes before the loop
}

/** The same in words; none for a run without a discussion. */
export function discussionLines(p: Pick<LaunchPreview, 'discussion'>): string[] {
  const { discussion: d } = p;
  if (!d) return [];
  const again = d.reopens.map((r) => `"${r.label}" at ${r.gate} can reopen it ${r.max === 1 ? 'once' : `${r.max} times`}, for up to ${d.max_rounds} rounds each`);
  return [[`at most ${d.max_rounds} rounds${d.is_default ? ' (the default; --max-rounds sets it)' : ''} before ${d.conclusion}`, ...again].join('; ')].map(shownLine);
}

/** What an agent CLI is given by its own arguments, whatever its definition says of it. */
const SETS = /^(--model|-m|--effort|--profile|-p|--agent|--config|-c)(=|$)/;

/**
 * Which model, effort and profile a role gets, in words, for every list of roles. `(default)`: rex-wf passes nothing, so the
 * agent's own settings decide. It is said of the resolved definition, which the plan covers; the words are no part of it.
 */
export function roleSettings(p: Pick<LaunchPreview, 'agents'>, r: PreviewRole): string | null {
  if (r.placement === 'attach') return 'model, effort and profile as its pane was started, not set by rex-wf';
  if (r.session.startsWith('reuse:')) return `reuses ${r.session.slice('reuse:'.length)}, with its model, effort and profile`;
  const a = (p.agents as LaunchPreview['agents'] | undefined)?.[r.node];
  if (!a) return null;
  const effort = effortsOf(a.provider).length ? (a.effort ?? '(default)') : '(from its profile)';
  return shownLine([`model ${a.model ?? '(default)'}`, `effort ${effort}`, `profile ${a.native ?? '(default)'}`, ...(a.extra_args.some((x) => SETS.test(x)) ? ['its extra_args may say otherwise'] : [])].join(' · '));
}

/** The script files the run executes, one line each (a preview of an older rex-wf has none). */
export function scriptLines(p: Pick<LaunchPreview, 'workflow_json'> & Partial<Pick<LaunchPreview, 'script_digests'>>): string[] {
  return Object.entries(p.script_digests ?? {}).flatMap(([node, ds]) => ds.map((d) => scriptLine(node, d)));
}

/** Human-readable preview (summary, roles, tests, attach slots, diagnostics). */
export function formatPreview(p: LaunchPreview): string {
  const lines = [`${p.workflow.name} (${p.source.kind === 'template' ? 'template' : p.source.file}) in ${p.location}`, `  ${p.summary}`];
  if (p.roles.length) {
    lines.push('roles:');
    const w = Math.max(...p.roles.map((r) => r.node.length));
    for (const r of p.roles) {
      const reuse = r.placement !== 'attach' && r.session.startsWith('reuse:') ? r.session.slice('reuse:'.length) : null;
      // A reusing node runs in the target's checkout and branch (SPEC §2.5), not a new worktree.
      const where = r.placement === 'attach' ? `attach ${r.slot}` : reuse ? (r.placement === 'worktree' ? `shares ${reuse}'s worktree` : `${r.placement}, shares ${reuse}'s checkout`) : r.placement;
      lines.push(`  ${r.node.padEnd(w)}  ${(r.provider ?? r.agent).padEnd(6)}  ${where}${r.session !== 'new' ? `  session ${r.session}` : ''}${r.provider && p.providers.missing.includes(r.provider) && r.placement !== 'attach' ? '  (not installed)' : ''}`);
      const settings = roleSettings(p, r);
      if (settings) lines.push(`  ${''.padEnd(w)}  ${settings}`);
    }
  }
  for (const x of discussionLines(p)) lines.push(`discussion: ${x}`);
  for (const a of p.attach) lines.push(`attach ${a.slot} (${a.nodes.join(', ')}): ${a.status}${a.block_id ? ` ${a.block_id}` : ''}${a.foreground ? ` (${a.foreground})` : ''}`);
  for (const s of effectLines(p)) lines.push(`${s.title.toLowerCase()}:`, ...s.lines.map((x) => `  ${x}`));
  const scripts = scriptLines(p);
  if (scripts.length) lines.push('scripts:', ...scripts.map((x) => `  ${x}`));
  const hooks = hookPreviewLines(p);
  if (hooks.length) lines.push('notification hooks:', ...hooks.map((x) => `  ${x}`));
  if (p.inputs.length) lines.push('given to the run:', ...p.inputs.map((x) => `  ${inputLine(x)}`));
  if (p.tests.status === 'none') lines.push('tests: none (no test step)');
  else if (p.tests.status === 'skipped') lines.push(`tests: SKIPPED, ${p.tests.reason}`);
  else if (p.tests.nodes.length === 1) lines.push(`tests: ${p.tests.cmd}`);
  else lines.push(`tests: ${p.tests.reason}`);
  if (p.tests.nodes.length > 1) for (const t of p.tests.nodes) lines.push(`  ${t.node}: ${t.status === 'planned' ? t.cmd : `skipped (no-op ${JSON.stringify(t.cmd)})`}`);
  for (const [k, v] of Object.entries(p.params.effective)) if (p.params.declared[k] !== v) lines.push(`param ${shownParam(k, v)}`);
  for (const d of p.diagnostics) lines.push(formatDiagnostic(d));
  // The whole of it, on a line of its own: that is what --expect-plan takes.
  if (p.ok) lines.push(`plan ${p.plan_sha.slice(0, 12)}: ${PLAN_NOTE}`, 'To start this plan and no other, give rex-wf run the same arguments, the task and:', `--expect-plan=${p.plan_sha}`);
  lines.push(p.ok ? 'ready' : 'not ready');
  return lines.join('\n') + '\n';
}

export interface PreviewIO {
  /** Awaited, so a returned promise can hold the exit until the output is written. */
  out?: (s: string) => unknown;
  cwd?: string;
  detect?: () => ProviderProbe[];
  rex?: PaneProbe;
}

/**
 * `rex-wf preview <workflow|template> [flags] [--json]`: exit 0 when ready, 1 when not (the JSON is
 * printed either way). `args` must already have `--last` expanded (expandLastArgs).
 */
const PREVIEW_USAGE = 'usage: rex-wf preview <workflow|template> [--coders a,b] [--role k=p]... [--model k=m]... [--effort k=e]... [--profile k=p]... [--param k=v]... [--bind slot=block]... [--json] | preview --last';
const PREVIEW_HELP = `
Shows what a run would do; writes and starts nothing. "no managed merge" says that rex-wf itself merges nothing at the
end. It does not say that nothing changes: see the commands, the setup and what each agent may do.

--model, --effort and --profile set one thing for one role of a template (--model agent_a=opus). For settings to use
again, write .rex-wf/agents/<name>.json and pass --role agent_a=<name>. rex-wf new --help lists the roles.

plan_sha (--expect-plan, all 64 digits) covers the workflow, its params, panes, base commit, agents and the scripts that it names. It
does not cover the text of the task, nor files that the task or an agent names: those are read later, as they are then.

Secrets that can be told by their name or form are masked in the text, and so is a param whose name says that it is one
(token, password, api_key, …). Of a notification hook's env and headers it shows the names only. --json also has the
params and the whole workflow (params, args, workflow_json), values included: treat it as secret when they hold one.
`;

export async function runPreviewCli(args: readonly string[], io: PreviewIO = {}): Promise<number> {
  // Resolves once written: the CLI exits right after, and a pipe would lose the rest of the JSON.
  const out = io.out ?? ((s: string) => new Promise<void>((resolve) => process.stdout.write(s, () => resolve())));
  const cwd = io.cwd ?? process.cwd();
  if (args.includes('--help') || args.includes('-h')) {
    await out(`${PREVIEW_USAGE}\n${PREVIEW_HELP}`);
    return 0;
  }
  const a = parseLaunchArgs(args);
  if (!a.spec) throw new CliError(PREVIEW_USAGE, 2);
  const repo = await workspaceAt(cwd).then((w) => w.dir, () => cwd);
  const source = resolveSource(repo, a.spec, a.opts);
  const p = await buildPreview({ repo, source, params: a.params, bindings: a.bindings, files: a.files, ...(a.layout ? { layout: a.layout } : {}), ...(io.detect ? { detect: io.detect } : {}), ...(io.rex ? { rex: io.rex } : {}) });
  await out(a.json ? JSON.stringify(p, null, 2) + '\n' : formatPreview(p));
  return p.ok ? 0 : 1;
}
