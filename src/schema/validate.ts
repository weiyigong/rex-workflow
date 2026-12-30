import { z } from 'zod';
import {
  type AgentDefinition,
  AgentDefinitionSchema,
  LAUNCH_ONLY_FIELDS,
  PROVIDER_EFFORTS,
  TOOL_ENFORCING_PROVIDERS,
  agentRefName,
  canRunDone,
  launchSignature,
  resolveAgent,
} from './agents.ts';
import { Graph } from './graph.ts';
import { shownValue } from './redact.ts';
import { argvOf, nodeArg, shellTexts, testCmdParam } from './shell.ts';
import { type NodeField, SHELL_RESULT_VAR, type TemplateRef, parseTemplate } from './template.ts';
import { checkoutPathProblem,
  type AgentNode,
  type DataField,
  type ShellNode,
  type VerdictSpec,
  type Workflow,
  type WorkflowNode,
  DATA_KEY_RE,
  RESERVED_NODE_IDS,
  WorkflowSchema,
  agentVerdicts,
  agentWorkspace,
  gateChoices,
  isJsonShell,
  nodePorts,
  parseCwd,
  parseSession,
  shellVerdicts,
} from './workflow.ts';

export interface Diagnostic {
  level: 'error' | 'warning';
  code: string;
  message: string;
  /** Node id, edge id (`a.port->b`), or JSON path. */
  at?: string;
}

export interface ValidateOptions {
  /** Shared agent definitions from `.rex-wf/agents/*.json` (workflow `agents` take precedence). */
  repoAgents?: Record<string, AgentDefinition>;
  /** Returns false if a native agent/profile name is not installed on this machine. */
  nativeAgentExists?: (provider: AgentDefinition['provider'], name: string) => boolean;
  /** Providers whose adapter supports `session: "fork:<node>"` (gated by M0-S2 / M0-S4). */
  forkProviders?: readonly AgentDefinition['provider'][];
}

export interface ValidationResult {
  ok: boolean;
  workflow?: Workflow;
  agents: Record<string, AgentDefinition>;
  diagnostics: Diagnostic[];
}

function zodDiagnostics(err: z.ZodError): Diagnostic[] {
  return err.issues.map((i) => ({
    level: 'error' as const,
    code: 'schema',
    message: i.message,
    at: i.path.map(String).join('.') || undefined,
  }));
}

/** Parse + statically validate a workflow (SPEC §2.3 rules, ARCHITECTURE §3.2 dispatched-join rules). */
export function validateWorkflow(input: unknown, opts: ValidateOptions = {}): ValidationResult {
  const parsed = WorkflowSchema.safeParse(input);
  if (!parsed.success) return { ok: false, agents: {}, diagnostics: zodDiagnostics(parsed.error) };
  const wf = parsed.data;
  const agents: Record<string, AgentDefinition> = { ...(opts.repoAgents ?? {}), ...wf.agents };
  const diags: Diagnostic[] = [];
  const err = (code: string, message: string, at?: string) => diags.push({ level: 'error', code, message, at });
  const warn = (code: string, message: string, at?: string) => diags.push({ level: 'warning', code, message, at });

  // ---- nodes: ids, counts ---------------------------------------------------
  const seen = new Set<string>();
  for (const n of wf.nodes) {
    if (seen.has(n.id)) err('duplicate_node', `duplicate node id "${n.id}"`, n.id);
    seen.add(n.id);
    if ((RESERVED_NODE_IDS as readonly string[]).includes(n.id)) err('reserved_id', `node id "${n.id}" is reserved`, n.id);
  }
  const starts = wf.nodes.filter((n) => n.type === 'start');
  if (starts.length !== 1) err('start_count', `workflow must have exactly 1 start node (found ${starts.length})`);
  if (!wf.nodes.some((n) => n.type === 'end' && n.outcome === 'completed')) {
    err('no_completed_end', 'workflow needs at least one end node with outcome "completed"');
  }

  // Not in the schema: a run that was begun with such a path has to be read again, and does not copy it.
  wf.workspace_setup.copy_untracked.forEach((rel, i) => {
    const bad = checkoutPathProblem(rel);
    if (bad) err('copy_untracked_path', `copy_untracked ${JSON.stringify(rel)} ${bad}`, `workspace_setup.copy_untracked.${i}`);
  });

  // ---- notification hooks (no part of the graph) ------------------------------
  const hooks = new Set<string>();
  wf.notifications.forEach((h, i) => {
    if (hooks.has(h.id)) err('duplicate_hook', `duplicate notification hook id "${h.id}"`, `notifications.${i}.id`);
    hooks.add(h.id);
    const texts = h.target.type === 'command' ? [...h.target.argv, ...Object.values(h.target.env ?? {})] : [h.target.url, ...Object.values(h.target.headers ?? {})];
    if (texts.some((t) => /\{\{[^{}]*\}\}/.test(t))) {
      warn('hook_template', `hook "${h.id}" has a {{…}}, which is sent as it is written: what happened is in the JSON a hook gets (${h.target.type === 'command' ? 'on stdin' : 'as the body'})`, `notifications.${i}.target`);
    }
  });

  const g = new Graph(wf);
  // Before the edges, whose ports depend on it.
  for (const n of wf.nodes) if (n.type === 'shell') validateShellResult(n, g, err);

  // ---- edges ------------------------------------------------------------------
  const edgeKeys = new Set<string>();
  for (const e of g.edges) {
    const src = g.nodes.get(e.from);
    if (!src) {
      err('edge_unknown_node', `edge source node "${e.from}" does not exist`, e.id);
      continue;
    }
    const dst = g.nodes.get(e.to);
    if (!dst) err('edge_unknown_node', `edge target node "${e.to}" does not exist`, e.id);
    if (dst?.type === 'start') err('edge_into_start', 'start node cannot have incoming edges', e.id);
    const ports = nodePorts(src);
    if (![...ports.main, ...ports.optional].includes(e.port)) {
      err('edge_unknown_port', `node "${e.from}" (${src.type}) has no port "${e.port}" (ports: ${[...ports.main, ...ports.optional].join(', ') || 'none'})`, e.id);
    }
    if (edgeKeys.has(e.id)) err('duplicate_edge', `duplicate edge ${e.id}`, e.id);
    edgeKeys.add(e.id);
    if (e.loop) {
      if (e.maxTraversals === undefined) err('loop_needs_max', 'loop edges require max_traversals', e.id);
      const ex = e.onExhausted;
      if (ex !== undefined && ex !== 'blocked' && !g.nodes.has(ex)) {
        err('on_exhausted_unknown', `on_exhausted target "${ex}" does not exist`, e.id);
      } else if (ex !== undefined && g.nodes.get(ex)?.type === 'join') {
        // A join's expected inputs are its incoming edges; an exhaustion route is an alternative to the
        // loop source's other deliveries, so a join can neither wait for it nor safely fire without it.
        err('on_exhausted_join', `on_exhausted cannot target join "${ex}"; route it to the join's successor or to a gate`, e.id);
      }
    } else {
      if (e.maxTraversals !== undefined) err('max_without_loop', 'max_traversals is only valid on loop: true edges', e.id);
      if (e.onExhausted !== undefined) err('exhausted_without_loop', 'on_exhausted is only valid on loop: true edges', e.id);
    }
  }
  for (const n of wf.nodes) {
    if (n.type === 'end' && g.outEdges(n.id).length) err('end_outgoing', 'end nodes cannot have outgoing edges', n.id);
  }
  // ---- shell env references (reported with any graph error, so a rename/delete shows at once) ----
  diags.push(...shellRefDiagnostics(wf));
  if (diags.some((d) => d.level === 'error')) return { ok: false, workflow: wf, agents, diagnostics: diags };

  // ---- DAG (forward = non-loop + on_exhausted routes) -------------------------
  const { cyclic } = g.forwardTopo();
  if (cyclic.length) {
    err('forward_cycle', `graph without loop: true edges (plus on_exhausted routes) must be a DAG; cycle through: ${cyclic.join(', ')} — mark the back-edge loop: true`);
  }

  // ---- reachability -------------------------------------------------------------
  const start = starts[0];
  if (start) {
    const fromStart = g.fullReach(start.id);
    const ends = wf.nodes.filter((n) => n.type === 'end').map((n) => n.id);
    const canEnd = g.reach(ends, g.fullPred);
    for (const n of wf.nodes) {
      if (!fromStart.has(n.id)) err('unreachable', `node "${n.id}" is not reachable from start`, n.id);
      else if (!canEnd.has(n.id)) err('no_path_to_end', `node "${n.id}" cannot reach an end node`, n.id);
    }
  }

  // ---- main ports connected ----------------------------------------------------
  for (const n of wf.nodes) {
    for (const p of nodePorts(n).main) {
      if (!g.outEdges(n.id, p).length) err('unconnected_port', `main port "${n.id}.${p}" is not connected`, n.id);
    }
  }

  // ---- per-type rules ---------------------------------------------------------------
  const dom = g.dominators();
  const forkProviders = opts.forkProviders ?? [];
  for (const n of wf.nodes) {
    if (n.type === 'agent') validateAgentNode(n, g, agents, dom, forkProviders, opts, err, warn);
    if (n.type === 'join') validateJoin(n, g, err);
    if (n.type === 'gate') {
      const ids = new Set<string>();
      for (const c of gateChoices(n)) {
        if (ids.has(c.id)) err('duplicate_choice', `duplicate gate choice "${c.id}"`, n.id);
        ids.add(c.id);
      }
      const keys = gateChoices(n).map((c) => c.key).filter(Boolean);
      if (new Set(keys).size !== keys.length) err('duplicate_choice_key', 'gate choice keys must be unique', n.id);
      for (const s of n.show) {
        if (s !== 'integration_diff' && !g.nodes.has(s.node)) err('show_unknown_node', `gate shows unknown node "${s.node}"`, n.id);
      }
    }
    if (n.type === 'shell') validateShellNode(n, g, err, warn);
    if (n.type === 'wait') {
      validateOutcomes(n, {}, g, err);
      if (!n.timeout_sec && g.outEdges(n.id, 'timeout').length) warn('wait_timeout_unused', `"${n.id}.timeout" is connected, but the step waits for as long as it takes (timeout_sec is 0): it never leaves there. Set timeout_sec, or take the line away`, n.id);
    }
    if (n.type === 'shell' && n.role === 'land' && n.cwd !== 'repo') err('land_cwd', 'role: "land" shells must run with cwd: "repo"', n.id);
    if (n.type === 'shell' && n.role === 'land' && n.subdir !== undefined) err('land_subdir', 'role: "land" shells run in the root of the repository: subdir is not allowed', n.id);
    // A test result is recorded against the integration HEAD SHA that a land gate then accepts.
    if (n.type === 'shell' && n.role === 'test' && n.cwd !== 'integration') err('test_cwd', 'role: "test" shells must run with cwd: "integration" (their result qualifies the integration SHA)', n.id);
  }
  // A landing shell must sit behind a gate.
  const gateIds = new Set(wf.nodes.filter((x) => x.type === 'gate').map((x) => x.id));
  for (const n of wf.nodes) {
    if (n.type === 'shell' && n.role === 'land' && start && g.fullReach(start.id, gateIds).has(n.id)) {
      err('land_without_gate', `land node "${n.id}" is reachable from start without passing a gate`, n.id);
    }
  }

  // ---- shared-session chains ----------------------------------------------------
  validateSessionChains(wf, g, dom, err);

  // ---- templates --------------------------------------------------------------------
  for (const n of wf.nodes) {
    for (const [field, tpl] of templateFields(n)) validateTemplate(tpl, n, field, g, err, warn);
  }

  // ---- fan-out without join (warning) ----------------------------------------------
  const joins = new Set(wf.nodes.filter((n) => n.type === 'join').map((n) => n.id));
  const endIds = new Set(wf.nodes.filter((n) => n.type === 'end').map((n) => n.id));
  for (const n of wf.nodes) {
    const byPort = new Map<string, string[]>();
    for (const e of g.outEdges(n.id)) if (!e.loop) byPort.set(e.port, [...(byPort.get(e.port) ?? []), e.to]);
    const fanTargets = [...byPort.values()].filter((t) => t.length > 1).flat();
    // Non-exclusive verdicts of one agent may fire together, so their targets run in parallel too.
    const parallelPorts = n.type === 'agent' ? Object.entries(agentVerdicts(n)).filter(([, v]) => !v.exclusive).map(([k]) => k) : [];
    const multiTargets = parallelPorts.length > 1 ? parallelPorts.flatMap((p) => byPort.get(p) ?? []) : [];
    const targets = [...new Set([...fanTargets, ...multiTargets])];
    if (targets.length < 2) continue;
    for (const t of targets) {
      const r = g.forwardReach(t, joins);
      if ([...r].some((x) => endIds.has(x))) {
        warn('fanout_without_join', `parallel branch "${n.id}" → "${t}" can reach an end without passing a join`, n.id);
      }
    }
  }

  return { ok: !diags.some((d) => d.level === 'error'), workflow: wf, agents, diagnostics: diags };
}

type Report = (code: string, message: string, at?: string) => void;

/**
 * Per-node shell env names the engine generates (SPEC §2.3 shell nodes: `WF_REF_<ID>`, `WF_BRANCH_<ID>`,
 * `WF_DATA_<ID>_<KEY>`, ids uppercased). Matched as whole identifiers, so `$WF_REF_A` never
 * matches inside `$WF_REF_A_2`; `$X`, `${X}`, `"$X"` and `${X:-…}` all contain the bare name.
 */
export const SHELL_ENV_RE = /(?<![A-Za-z0-9_])WF_(REF|BRANCH|DATA)_([A-Z0-9_]+)(?![A-Za-z0-9_])/g;

/**
 * `rex-wf ref|refs|branch <node>` (or via `$REX_WF_BIN`) with a literal node-id argument, optionally
 * quoted and optionally after `--run <id>`. Named groups: head (binary + subcommand + options), run (the
 * `--run` value before the id, if any), q (quote), id. Use `cliNodeArgIsLocal` to tell whether the
 * argument names a node of this workflow.
 */
export const CLI_NODE_ARG_RE =
  /(?<head>(?:(?<![A-Za-z0-9_-])rex-wf|"\$REX_WF_BIN"|"\$\{REX_WF_BIN\}"|\$REX_WF_BIN|\$\{REX_WF_BIN\})\s+(?:ref|refs|branch)(?:\s+--run(?:=|\s+)(?<run>[^\s;&|)]+))?\s+)(?<q>["']?)(?<id>[A-Za-z0-9_]+)\k<q>(?![A-Za-z0-9_$-])/g;

/** A `--run` value that is the current run (the engine sets REX_WF_RUN in every command it runs). */
const THIS_RUN_RE = /^"?\$(?:REX_WF_RUN|\{REX_WF_RUN\})"?$/;

/**
 * Does a CLI_NODE_ARG_RE match (its `--run` value before the id, and the command text after the match)
 * address the current run? `--run <other>`, before or after the id, looks the id up in another run, so it
 * is no reference to this workflow's nodes; `--run "$REX_WF_RUN"` (or none) is.
 */
export function cliNodeArgIsLocal(runBefore: string | undefined, after: string): boolean {
  const run = runBefore ?? /^[^;&|\n)]*?\s--run(?:=|\s+)([^\s;&|)]+)/.exec(after)?.[1];
  return run === undefined || THIS_RUN_RE.test(run);
}

/** The part of a workflow the shell-reference checks read (a parsed Workflow or the editor's raw JSON). */
type ShellRefInput = { nodes: readonly { id: string; type: string; cmd?: unknown; argv?: unknown; result_mode?: unknown; verdicts?: unknown; data_schema?: unknown }[] };

const keyed = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** Whether a node says which data it reports. One that does not may report any key, also besides those its verdicts require. */
const listsData = (n: { data_schema?: unknown }): boolean => Object.keys(keyed(n.data_schema)).length > 0;

/**
 * Data keys that node `n` (parsed, or the editor's raw JSON) is known to report: the fields of its
 * `data_schema` and what its verdicts require. The `<KEY>`s of its `WF_DATA_<ID>_<KEY>` vars that have an owner.
 */
export function declaredKeys(n: { id: string; verdicts?: unknown; data_schema?: unknown }): string[] {
  const required = Object.values(keyed(n.verdicts)).flatMap((v) => keyed(v).requires_data);
  return [...new Set([...Object.keys(keyed(n.data_schema)), ...required.filter((k) => typeof k === 'string')])];
}

/** One reading of `$WF_DATA_<name>`: data `key` of node `id`. `declared`: the node says so; else it only may report it. */
export interface DataOwner {
  id: string;
  key: string;
  declared: boolean;
}

/** Whether node `n` may report any data key, as nothing in it says which. */
const anyData = (n: ShellRefInput['nodes'][number]): boolean => (n.type === 'agent' || n.type === 'wait' || (n.type === 'shell' && n.result_mode === 'json')) && !listsData(n);

/** Every data field that `WF_DATA_<name>` can stand for: ids and keys both may have `_` in them. */
export function dataOwners(nodes: ShellRefInput['nodes'], name: string): DataOwner[] {
  return nodes.flatMap((n): DataOwner[] => {
    const prefix = `${n.id.toUpperCase()}_`;
    if (!name.startsWith(prefix)) return [];
    const said = declaredKeys(n).filter((k) => prefix + k.toUpperCase() === name);
    if (said.length) return said.map((key) => ({ id: n.id, key, declared: true }));
    const key = name.slice(prefix.length).toLowerCase();
    return anyData(n) && DATA_KEY_RE.test(key) ? [{ id: n.id, key, declared: false }] : [];
  });
}

/**
 * The one field that `WF_DATA_<name>` stands for, or null when that cannot be told. A field that a node
 * declares comes before one that another node only may report.
 */
export function dataOwner(nodes: ShellRefInput['nodes'], name: string): DataOwner | null {
  const all = dataOwners(nodes, name);
  const said = all.filter((o) => o.declared);
  const of = said.length ? said : all;
  return of.length === 1 ? of[0]! : null;
}

/**
 * Shell commands that name a node which does not exist (a node was renamed or deleted, or a typo):
 * `$WF_REF_X` / `$WF_BRANCH_X` / `$WF_DATA_X_K` with no node `x` (declaring `k`), or
 * `rex-wf ref|refs|branch x` with no node `x`. These are blocking: the variable would be unset, or
 * the command would fail, only once the run reaches it. An agent without a data_schema accepts any
 * data key (`rex-wf done --data`), and so do a command with `result_mode: "json"` and a wait step
 * (`rex-wf signal --data`), so every `$WF_DATA_<ID>_<KEY>` of such a node is accepted.
 *
 * Also reported: known data fields (`declaredKeys`) whose env names coincide (node `a` key `b_c` and node `a_b` key
 * `c` are both `WF_DATA_A_B_C`), since the engine sets one and silently drops the other. An error when
 * a command uses that name, a warning otherwise. Where one of them only may be reported, by a node that does not
 * say what it reports, it is a warning at the command that uses the name.
 */
export function shellRefDiagnostics(wf: ShellRefInput): Diagnostic[] {
  const ids = new Set(wf.nodes.map((n) => n.id));
  const ups = new Set(wf.nodes.map((n) => n.id.toUpperCase()));
  const envOwners = new Map<string, string[]>();
  for (const n of wf.nodes) {
    for (const k of declaredKeys(n)) {
      const name = `${n.id.toUpperCase()}_${k.toUpperCase()}`;
      envOwners.set(name, [...(envOwners.get(name) ?? []), `${n.id}.${k}`]);
    }
  }
  const anyKey = wf.nodes.filter(anyData).map((n) => `${n.id.toUpperCase()}_`);
  const out: Diagnostic[] = [];
  const used = new Set<string>();
  for (const n of wf.nodes) {
    if (n.type !== 'shell') continue;
    const bad = new Set<string>();
    const vague = new Set<string>();
    // Of `argv`, only what it hands to a shell: another argument that looks like such a name is just text.
    for (const text of shellTexts(n)) {
      for (const m of text.matchAll(SHELL_ENV_RE)) {
        const [name, kind, rest] = m as unknown as [string, string, string];
        if (kind === 'DATA') {
          used.add(rest);
          const owners = dataOwners(wf.nodes, rest);
          if (owners.length > 1 && owners.some((o) => !o.declared)) vague.add(rest);
        }
        const known = kind === 'DATA' ? envOwners.has(rest) || anyKey.some((p) => rest.length > p.length && rest.startsWith(p)) : ups.has(rest);
        if (!known) bad.add(`$${name}`);
      }
      for (const m of text.matchAll(CLI_NODE_ARG_RE)) {
        const { head, run, id } = m.groups as { head: string; run?: string; id: string };
        if (!ids.has(id) && cliNodeArgIsLocal(run, text.slice(m.index + m[0].length))) bad.add(`${head.trim()} ${id}`);
      }
    }
    for (const name of vague) {
      const owners = dataOwners(wf.nodes, name);
      out.push({
        level: 'warning',
        code: 'data_env_collision',
        message: `$WF_DATA_${name} may be ${owners.map((o) => `data ${o.key} of ${o.id}`).join(' or ')}: if both are reported, only one value is in it. Write ${explicitly(owners)} instead`,
        at: n.id,
      });
    }
    const argv = argvOf(n) ?? [];
    const named = nodeArg(argv);
    if (named && !argv[named.at]!.includes('{{') && !ids.has(argv[named.at]!)) bad.add(named.call);
    for (const ref of bad)
      out.push({
        level: 'error',
        code: 'shell_ref_unknown',
        message: `${argvOf(n) ? 'argv' : 'cmd'} uses ${ref}, but no node ${ref.startsWith('$WF_DATA_') ? 'declares that data field' : 'has that id'} (renamed or deleted?)`,
        at: n.id,
      });
  }
  for (const [name, owners] of envOwners) {
    if (owners.length < 2) continue;
    out.push({
      level: used.has(name) ? 'error' : 'warning',
      code: 'data_env_collision',
      message: `data fields ${owners.join(' and ')} share the shell env name WF_DATA_${name}; only one value reaches shell commands (rename a node or a key${used.has(name) ? `, or write ${explicitly(dataOwners(wf.nodes, name))}` : ''})`,
      at: owners[1]!.split('.')[0],
    });
  }
  return out;
}

/** How a command says which of `owners` it means. */
const explicitly = (owners: readonly DataOwner[]): string => owners.map((o) => `{{nodes.${o.id}.data.${o.key}}}`).join(' or ');

/** The rules of `verdicts` and `data_schema` that agents, commands and wait steps share. */
function validateOutcomes(n: { id: string; data_schema?: Record<string, DataField> }, verdicts: Record<string, VerdictSpec>, g: Graph, err: Report) {
  const schema = n.data_schema;
  for (const [v, spec] of Object.entries(verdicts)) {
    for (const k of spec.requires_data) {
      if (schema && !Object.hasOwn(schema, k)) err('requires_data_unknown', `verdict "${v}" requires data "${k}" not declared in data_schema`, n.id);
    }
  }
  for (const [k, f] of Object.entries(schema ?? {})) {
    if (f.type !== 'node_ref') continue;
    for (const ref of f.of ?? []) if (!g.nodes.has(ref)) err('data_ref_unknown', `data_schema.${k}.of names unknown node "${ref}"`, n.id);
  }
}

/** Whether a command may report verdicts and data, and what it declares of them. */
function validateShellResult(n: ShellNode, g: Graph, err: Report) {
  if (n.result_mode !== 'json') {
    for (const k of ['verdicts', 'data_schema'] as const) if (n[k] !== undefined) err(`${k}_without_json`, `${k} needs result_mode: "json": a command that is judged by its exit code only has ok and fail`, n.id);
    return;
  }
  if (n.role !== 'normal') return err('result_mode_role', `role: "${n.role}" goes by the exit code alone: result_mode: "json" is not allowed`, n.id);
  const verdicts = shellVerdicts(n);
  if (!Object.keys(verdicts).length) err('no_verdict', 'verdicts is empty: declare one, or leave it out for "ok"', n.id);
  // Its result file can hold no other key, so such a verdict could never be reported.
  for (const [v, spec] of Object.entries(verdicts)) {
    for (const k of spec.requires_data) if (!DATA_KEY_RE.test(k)) err('requires_data_key', `verdict "${v}" requires data "${k}": a data key must match ${DATA_KEY_RE.source}`, n.id);
  }
  if (Object.hasOwn(verdicts, 'fail')) err('reserved_verdict', '"fail" is a reserved port (a nonzero exit or a timeout)', n.id);
  validateOutcomes(n, verdicts, g, err);
}

/** A `$WF_…` that a person meant a shell to fill in. */
const SHELL_VAR_RE = /\$\{?(WF_[A-Z][A-Z0-9_]*)/;
const RESULT_VAR_RE = new RegExp(`(?<![A-Za-z0-9_])${SHELL_RESULT_VAR}(?![A-Za-z0-9_])`);

function validateShellNode(n: ShellNode, g: Graph, err: Report, warn: Report) {
  const cwd = parseCwd(n.cwd);
  if (cwd.kind === 'worktree') {
    const t = g.nodes.get(cwd.node);
    // A step that reuses a session works in the worktree of the step that owns it.
    const root = t && g.worktreeOwner(t.id);
    if (!t) err('cwd_unknown_node', `cwd: "${n.cwd}" names an unknown node`, n.id);
    else if (t.type !== 'agent') err('cwd_not_agent', `cwd: "${n.cwd}": "${t.id}" is a ${t.type} node; only agents work in a worktree`, n.id);
    else if (!root) {
      const at = t.target !== 'attach' && agentWorkspace(t) === 'worktree' ? (g.node(g.sessionRoot(t.id)) as AgentNode) : t;
      const where = at.target === 'attach' ? 'in a pane that is already open' : `with workspace: "${agentWorkspace(at)}"`;
      err('cwd_no_worktree', `cwd: "${n.cwd}": "${t.id}" runs ${where}, so it has no worktree of its own`, n.id);
    } else if (g.waitsForever(n.id, root)) err('cwd_never', `"${n.id}" runs in the worktree of "${root}", which only starts after "${n.id}": neither could ever run`, n.id);
    else if (!g.fullReach(root).has(n.id)) warn('cwd_not_after', `"${n.id}" runs in the worktree of "${root}", but does not come after it: there may be no worktree yet`, n.id);
  }
  for (const [name, v] of Object.entries(n.env ?? {})) {
    const ref = /\$(\{[A-Za-z_]\w*\}|[A-Za-z_]\w*)/.exec(v)?.[0];
    if (ref) warn('env_no_shell', `${ref} stays as written: no shell reads the values of env. Use a {{…}} variable, or set it in cmd`, `${n.id}.env.${name}`);
  }
  const read = new Set(shellTexts(n));
  if (!isJsonShell(n) && [...read].some((t) => RESULT_VAR_RE.test(t))) warn('result_file_unset', `$${SHELL_RESULT_VAR} is not set: only a step with result_mode: "json" has one`, n.id);
  const argv = n.argv;
  if (!argv) return;
  argv.forEach((a, i) => {
    const v = SHELL_VAR_RE.exec(a);
    if (v && !read.has(a)) warn('argv_no_shell', `${v[0]}${v[0].includes('{') ? '}' : ''} stays as written: no shell reads argv. ${v[1] === SHELL_RESULT_VAR ? 'The program finds it in its environment' : 'Use a {{…}} variable, or cmd'}`, `${n.id}.argv.${i}`);
  });
  if (/\s/.test(argv[0]!.replace(/\{\{[^{}]*\}\}/g, '')) && !argv[0]!.includes('/')) warn('argv_program_spaces', `"${argv[0]}" is run as the name of one program: put each argument in an element of its own`, `${n.id}.argv.0`);
  if (argv.length === 1 && testCmdParam(n)) warn('argv_one_param', `${argv[0]!.trim()} is run as the name of one program: a value with arguments (npm test) is not found. Use cmd for a command line`, `${n.id}.argv.0`);
}

function validateAgentNode(
  n: AgentNode,
  g: Graph,
  agents: Record<string, AgentDefinition>,
  dom: Map<string, Set<string>>,
  forkProviders: readonly AgentDefinition['provider'][],
  opts: ValidateOptions,
  err: Report,
  warn: Report,
) {
  const name = agentRefName(n.agent);
  const def = resolveAgent(n.agent, agents);
  if (!def) {
    err('unknown_agent', `agent "${name}" is not defined in workflow agents or .rex-wf/agents/`, n.id);
    return;
  }
  const reparsed = AgentDefinitionSchema.safeParse(def);
  if (!reparsed.success) for (const i of reparsed.error.issues) err('agent_override', i.message, n.id);
  if (def.instructions !== undefined && def.instructions_file !== undefined) {
    err('instructions_both', `agent "${name}" sets both instructions and instructions_file`, n.id);
  }
  if (def.effort !== undefined) {
    const allowed = PROVIDER_EFFORTS[def.provider];
    if (!allowed.length) warn('effort_ignored', `provider "${def.provider}" takes effort via its profile; "effort" is ignored`, n.id);
    else if (!allowed.includes(def.effort)) err('bad_effort', `effort "${shownValue(def.effort)}" is not valid for ${def.provider} (${allowed.join(', ')})`, n.id);
  }
  const restricts = (def.tools?.length ?? 0) > 0 || (def.disallowed_tools?.length ?? 0) > 0;
  if (restricts && !TOOL_ENFORCING_PROVIDERS.includes(def.provider)) {
    err('tools_unenforceable', `provider "${def.provider}" cannot enforce tools/disallowed_tools; move the restriction into a native agent definition`, n.id);
  } else if (n.target !== 'attach' && !canRunDone(def)) {
    err('done_unreachable', `agent "${name}" restricts its tools so it cannot run \`rex-wf done\` (keep "Bash" in tools and do not disallow all of Bash)`, n.id);
  }
  if (def.native && opts.nativeAgentExists && !opts.nativeAgentExists(def.provider, def.native)) {
    err('native_not_found', `native agent '${shownValue(def.native)}' not found on this machine`, n.id);
  }

  const session = parseSession(n.session);
  const ws = agentWorkspace(n);
  if (n.target === 'attach') {
    if (n.workspace && n.workspace !== 'shared') err('attach_workspace', `workspace "${n.workspace}" is invalid on attach nodes`, n.id);
    if (n.session !== undefined) err('attach_session', 'session is invalid on attach nodes', n.id);
    if (typeof n.agent !== 'string') {
      for (const k of LAUNCH_ONLY_FIELDS) {
        if ((n.agent as Record<string, unknown>)[k] !== undefined) err('attach_launch_field', `launch-only field "${k}" is invalid on attach nodes`, n.id);
      }
    }
  } else {
    if (n.slot !== undefined) err('slot_without_attach', 'slot is only valid with target: "attach"', n.id);
  }
  if (n.at !== undefined) {
    if (ws !== 'scratch') err('at_without_scratch', 'at is only valid with workspace: "scratch"', n.id);
    else if (n.at !== 'base' && n.at !== 'integration') {
      if (!g.nodes.has(n.at)) err('at_unknown', `at: "${n.at}" names an unknown node`, n.id);
      else if (!g.fullReach(n.at).has(n.id) || n.at === n.id) err('at_not_ancestor', `at: "${n.at}" must be an ancestor of "${n.id}"`, n.id);
      else {
        const anc = g.nodes.get(n.at)!;
        if (anc.type !== 'agent' || agentWorkspace(anc) !== 'worktree') {
          err('at_no_snapshot', `at: "${n.at}" must be a worktree agent (only worktree nodes produce snapshots)`, n.id);
        }
      }
    }
  }
  if (n.refresh !== undefined && n.refresh !== 'none' && ws !== 'worktree') {
    err('refresh_without_worktree', 'refresh is only valid with workspace: "worktree"', n.id);
  }
  if (ws === 'shared' && n.target === 'spawn' && def.mode === 'auto') {
    warn('shared_auto', 'an auto-mode agent in the shared main checkout can edit your working tree directly', n.id);
  }

  if (session.kind !== 'new') {
    const t = g.nodes.get(session.target);
    if (!t || t.type !== 'agent') {
      err('session_target', `session target "${session.target}" must be an agent node`, n.id);
    } else {
      const tdef = resolveAgent(t.agent, agents);
      if (t.target === 'attach') err('session_target_attach', 'session cannot reuse/fork an attach node (use a shared slot instead)', n.id);
      if (!dom.get(n.id)?.has(t.id) || t.id === n.id) {
        err('session_not_ancestor', `session target "${t.id}" must be an ancestor on every path to "${n.id}"`, n.id);
      }
      if (tdef && tdef.provider !== def.provider) err('session_provider', `session ${session.kind} requires the same provider (${tdef.provider} vs ${def.provider})`, n.id);
      if (session.kind === 'reuse') {
        if (tdef && launchSignature(tdef) !== launchSignature(def)) {
          err('reuse_launch_mismatch', 'session reuse requires identical launch settings (provider, model, native, mode, effort, tools, disallowed_tools, mcp_config, setting_sources, env, extra_args)', n.id);
        }
        if (agentWorkspace(t) !== ws) err('reuse_workspace', `session reuse requires the same workspace kind (${agentWorkspace(t)} vs ${ws})`, n.id);
      } else {
        if (!forkProviders.includes(def.provider)) err('fork_unsupported', `session fork is not enabled for provider "${def.provider}"`, n.id);
        if (tdef && (tdef.native ?? null) !== (def.native ?? null)) err('fork_native', 'a forked node cannot change native (it inherits the parent system prompt)', n.id);
        if (def.extra_args.some((a) => /^--(append-)?system-prompt/.test(a))) {
          err('fork_system_prompt', 'a forked node cannot pass --system-prompt*/--append-system-prompt* (ignored by forks)', n.id);
        }
        if (ws !== 'worktree' && ws !== 'scratch') err('fork_workspace', 'a forked node needs its own worktree or scratch checkout', n.id);
      }
    }
  }

  // verdicts & data
  const verdicts = agentVerdicts(n);
  if ('error' in verdicts) err('reserved_verdict', '"error" is a reserved port (rex-wf done --error)', n.id);
  validateOutcomes(n, verdicts, g, err);
  if (n.writes_brief && ws === null) warn('brief_attach', 'writes_brief on an attach node relies on the attached agent following the finish protocol', n.id);
}

function validateJoin(n: Extract<WorkflowNode, { type: 'join' }>, g: Graph, err: Report) {
  const inc = g.inEdges(n.id);
  if (n.mode === 'all') {
    if (n.dispatcher !== undefined) err('dispatcher_without_mode', 'dispatcher is only valid with mode: "dispatched"', n.id);
    return;
  }
  if (!n.dispatcher) {
    err('dispatched_needs_dispatcher', 'mode: "dispatched" requires dispatcher', n.id);
    return;
  }
  const d = g.nodes.get(n.dispatcher);
  if (!d) {
    err('dispatcher_unknown', `dispatcher "${n.dispatcher}" does not exist`, n.id);
    return;
  }
  const fromD = g.forwardReach(d.id);
  // Rule 1: every incoming source reachable from dispatcher.
  for (const e of inc) {
    if (!fromD.has(e.from)) err('dispatch_rule1', `join input "${e.from}" is not reachable from dispatcher "${d.id}"`, n.id);
  }
  // Branches: per dispatcher port, nodes reachable from its targets that can still reach the join.
  const branches = g.dispatchBranches(n.id, d.id);
  // Rule 2: disjoint.
  const owner = new Map<string, string>();
  for (const [p, b] of branches) {
    for (const x of b) {
      const prev = owner.get(x);
      if (prev) err('dispatch_rule2', `node "${x}" belongs to dispatcher branches "${prev}" and "${p}"`, n.id);
      owner.set(x, p);
    }
  }
  // Rule 3: no forward edge enters a branch from outside it.
  for (const [p, b] of branches) {
    for (const x of b) {
      for (const e of g.inEdges(x)) {
        if (e.loop) continue;
        const inside = b.has(e.from) || (e.from === d.id && e.port === p);
        if (!inside) err('dispatch_rule3', `edge ${e.id} enters dispatcher branch "${p}" from outside`, n.id);
      }
    }
  }
  // Rule 4: the only path back to dispatcher from a branch goes through the join.
  for (const [p, b] of branches) {
    const r = g.fullReach(b, new Set([n.id]));
    if (r.has(d.id)) err('dispatch_rule4', `branch "${p}" can return to dispatcher "${d.id}" without passing join "${n.id}"`, n.id);
  }
  // Every join input should be covered by some branch.
  for (const e of inc) {
    if (!owner.has(e.from)) err('dispatch_uncovered', `join input "${e.from}" is not inside any dispatcher branch`, n.id);
  }
}

/**
 * Can one completion of `nodeId` fire both `p` and `q`? A port always fires all its edges; distinct ports
 * fire together only on an agent, and only non-exclusive verdicts (never with `error`). A gate fires one
 * choice, a shell one verdict or `fail`; other nodes have a single port.
 */
function coFire(g: Graph, nodeId: string, p: string, q: string): boolean {
  if (p === q) return true;
  const n = g.nodes.get(nodeId);
  if (n?.type !== 'agent' || p === 'error' || q === 'error') return false;
  const v = agentVerdicts(n);
  return !v[p]?.exclusive && !v[q]?.exclusive;
}

/**
 * Is there a point where one token wave splits into two live tokens, one heading for `x` and one that
 * reaches `y` without passing `x`? Splits are a node's distinct forward out-edges (on_exhausted routes
 * included) to different targets that one completion fires together (see coFire). The `y` side does not
 * expand through `x`, nor through a join that waits for an input only `x`'s completion can produce (one of
 * its inputs comes from a node `x` dominates): such a join passes nothing before `x` completed. That holds
 * for `dispatched` joins too: when the wave carrying `x`'s token fired, the join waits for `x`'s branch.
 * A split upstream of a join that dominates both `x` and `y` is ignored: its tokens can reach `x` or `y`
 * only through that join, which turns the wave back into one token (later splits are checked on their own).
 */
function concurrentSplit(g: Graph, dom: Map<string, Set<string>>, x: string, y: string): boolean {
  const gated = new Set<string>([x]);
  for (const n of g.nodes.values()) {
    if (n.type === 'join' && g.inEdges(n.id).some((e) => dom.get(e.from)?.has(x))) gated.add(n.id);
  }
  // Joins every path to both x and y passes: tokens split upstream of one have reconverged into one there.
  const syncs = [...g.nodes.values()].filter((j) => j.type === 'join' && dom.get(x)?.has(j.id) && dom.get(y)?.has(j.id)).map((j) => g.forwardReach(j.id));
  for (const n of g.nodes.values()) {
    if (syncs.some((below) => !below.has(n.id))) continue;
    const outs: { port: string; to: string }[] = [];
    for (const port of new Set(g.outEdges(n.id).map((e) => e.port))) for (const to of g.portDestinations(n.id, port, false)) outs.push({ port, to });
    for (const a of outs) {
      if (!g.forwardReach(a.to).has(x)) continue;
      for (const b of outs) {
        if (a.to === b.to || !coFire(g, n.id, a.port, b.port)) continue;
        if (g.forwardReach(b.to, gated).has(y) && b.to !== x) return true;
      }
    }
  }
  return false;
}

/**
 * Nodes sharing a session (a `reuse:` chain) or an attach slot share one pane, so they must form a single
 * chain (SPEC §2.5): never two live tokens for one pane at once. A pair is fine when
 * - one dominates the other (every path from start to the later node passes through the earlier one), or
 * - one reaches the other and no split sends a token to the later node around the earlier one while the
 *   earlier one has a token of the same wave (with a fan-out `root → {b, c}` plus `b → c`, `c` would
 *   receive root's direct token while `b` runs: that shortcut is rejected), or
 * - neither reaches the other and they are mutually exclusive: no split fires tokens towards both (say
 *   the two choices of a gate, or two exclusive verdicts).
 * Re-entries through loops are not analysed here: the scheduler serializes a pane group at runtime (one
 * member active at a time), which covers what no static rule can exclude.
 */
function validateSessionChains(wf: Workflow, g: Graph, dom: Map<string, Set<string>>, err: Report) {
  // Group nodes by their session root (reuse targets) and by shared attach slot.
  const groups = new Map<string, string[]>();
  for (const n of wf.nodes) {
    if (n.type !== 'agent') continue;
    const key = n.target === 'attach' ? `slot:${n.slot ?? n.id}` : `session:${g.sessionRoot(n.id)}`;
    groups.set(key, [...(groups.get(key) ?? []), n.id]);
  }
  for (const [key, members] of groups) {
    if (members.length < 2) continue;
    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) {
        const a = members[i]!;
        const b = members[j]!;
        if (dom.get(b)?.has(a) || dom.get(a)?.has(b)) continue;
        const aFirst = g.forwardReach(a).has(b);
        const bFirst = !aFirst && g.forwardReach(b).has(a);
        // Ordered pairs: x before y (the forward graph is a DAG); unordered ones: either way round.
        const concurrent = bFirst ? concurrentSplit(g, dom, b, a) : concurrentSplit(g, dom, a, b);
        if (concurrent) {
          err('shared_session_concurrent', `nodes "${a}" and "${b}" share ${key} but can run concurrently (must form a single chain)`, b);
        }
      }
    }
  }
}

/** The fields of each node type in which `{{…}}` is a variable. */
export const TEMPLATED_FIELDS: Readonly<Partial<Record<WorkflowNode['type'], readonly string[]>>> = {
  agent: ['prompt', 'reentry_prompt'],
  shell: ['cmd', 'argv', 'env'],
  report: ['template'],
  gate: ['confirm_label'],
};

/** Each text of a templated field: a list or a map (`argv`, `env`) has one per element (`argv.2`, `env.NAME`). */
function templateFields(n: WorkflowNode): [string, string][] {
  return (TEMPLATED_FIELDS[n.type] ?? []).flatMap((f): [string, string][] => {
    const v = (n as Record<string, unknown>)[f];
    if (typeof v === 'object' && v !== null) return Object.entries(v).flatMap(([k, x]): [string, string][] => (typeof x === 'string' && x ? [[`${f}.${k}`, x]] : []));
    return typeof v === 'string' && v ? [[f, v]] : [];
  });
}

/** The first step that uses `{{run.<field>}}` in any of its texts, or null. */
export function usesRunField(wf: Pick<Workflow, 'nodes'>, field: string): string | null {
  return wf.nodes.find((n) => templateFields(n).some(([, t]) => parseTemplate(t).some((r) => r.ok && r.ref.kind === 'run' && r.ref.field === field)))?.id ?? null;
}

/** What `{{nodes.<id>.<field>}}` can name for this node: the files and Git state its type leaves behind (engine nodeInfo). */
export function nodeResultFields(n: WorkflowNode, g: Graph): readonly NodeField[] {
  switch (n.type) {
    case 'agent': {
      const root = g.nodes.get(g.sessionRoot(n.id));
      const worktree = agentWorkspace(n) === 'worktree' && root?.type === 'agent' && agentWorkspace(root) === 'worktree';
      return worktree ? ['path', 'dir', 'diff', 'ref', 'branch'] : ['path', 'dir'];
    }
    case 'shell':
      return ['log', 'dir'];
    case 'gate':
    case 'report':
      return ['path', 'dir'];
    default:
      return [];
  }
}

export interface RefProblem {
  level: Diagnostic['level'];
  code: string;
  message: string;
}

/**
 * What is wrong with using `ref` in a templated field of node `n` (nothing: it can have a value there).
 * The one rule for the validator and for what the editor offers to insert (references.ts).
 * `raw`: the reference as written, for the messages.
 */
export function refProblems(ref: TemplateRef, raw: string, n: WorkflowNode, g: Graph): RefProblem[] {
  const out: RefProblem[] = [];
  const err = (code: string, message: string) => void out.push({ level: 'error', code, message });
  const warn = (code: string, message: string) => void out.push({ level: 'warning', code, message });
  if (ref.kind === 'param' && !Object.hasOwn(g.wf.params, ref.key)) err('template_param', `{{params.${ref.key}}} is not declared in params`);
  if (ref.kind === 'discussion' && !g.discussion()) {
    err('template_discussion', `{{${raw}}} needs a discussion loop (an agent whose loop edge and \`agree\` verdict end at the same node)`);
  }
  if (ref.kind === 'nodes' || ref.kind === 'nodes_data') {
    const src = g.nodes.get(ref.node);
    if (!src) {
      err('template_node', `{{${raw}}} names unknown node "${ref.node}"`);
      return out;
    }
    if (!g.fullReach(ref.node).has(n.id)) err('template_unreachable', `{{${raw}}}: "${n.id}" is not reachable from "${ref.node}"`);
    if (ref.kind === 'nodes' && !nodeResultFields(src, g).includes(ref.field)) {
      if (ref.field === 'log') warn('template_log', `{{${raw}}}: only shell nodes have a log`);
      else if (ref.field === 'ref' || ref.field === 'branch' || ref.field === 'diff') warn('template_no_snapshot', `{{${raw}}}: "${ref.node}" is not a worktree agent, so it has no ${ref.field}`);
      else warn('template_no_field', `{{${raw}}}: a ${src.type} node leaves no ${ref.field}${src.type === 'shell' ? ' (use log)' : ''}`);
    }
    if (ref.kind === 'nodes_data') {
      if (src.type === 'shell' && !isJsonShell(src)) warn('template_data_key', `{{${raw}}}: "${ref.node}" reports no data: that takes result_mode: "json"`);
      else if (src.type !== 'agent' && src.type !== 'shell' && src.type !== 'wait') warn('template_data_key', `{{${raw}}}: only agents, commands and wait steps report data`);
      else if (src.data_schema && !Object.hasOwn(src.data_schema, ref.key)) warn('template_data_key', `{{${raw}}}: "${ref.key}" is not in ${ref.node}.data_schema`);
    }
  }
  if ((ref.kind === 'arrivals' || ref.kind === 'feedback' || ref.kind === 'iter' || ref.kind === 'node_id') && n.type !== 'agent' && n.type !== 'report' && n.type !== 'shell') {
    warn('template_context', `{{${raw}}} has no meaning on a ${n.type} node`);
  }
  return out;
}

function validateTemplate(tpl: string, n: WorkflowNode, field: string, g: Graph, err: Report, warn: Report) {
  const at = `${n.id}.${field}`;
  for (const r of parseTemplate(tpl)) {
    if (!r.ok) err('template_unknown', r.error, at);
    else for (const p of refProblems(r.ref, r.raw, n, g)) (p.level === 'error' ? err : warn)(p.code, p.message, at);
  }
}

/** Convenience for CLI/tests: throws with a readable message when invalid. */
export function parseWorkflowOrThrow(input: unknown, opts?: ValidateOptions): { workflow: Workflow; agents: Record<string, AgentDefinition>; warnings: Diagnostic[] } {
  const r = validateWorkflow(input, opts);
  if (!r.ok || !r.workflow) {
    const msg = r.diagnostics.filter((d) => d.level === 'error').map(formatDiagnostic).join('\n');
    throw new Error(`invalid workflow:\n${msg}`);
  }
  return { workflow: r.workflow, agents: r.agents, warnings: r.diagnostics.filter((d) => d.level === 'warning') };
}

export function formatDiagnostic(d: Diagnostic): string {
  return `${d.level}: ${d.at ? `[${d.at}] ` : ''}${d.message} (${d.code})`;
}
