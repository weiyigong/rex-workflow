/**
 * M3a editing model: a workflow document (`.rex-wf/workflows/<name>.json`, never a run's frozen copy)
 * with structural edits, undo/redo, validation and two-way file sync. Pure: no terminal I/O.
 *
 * The document is kept as raw JSON so fields the editor does not know survive a round-trip.
 */
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from '../engine/fsutil.ts';
import { CLI_NODE_ARG_RE, type Diagnostic, cliNodeArgIsLocal, SHELL_ENV_RE, TEMPLATED_FIELDS, type ValidateOptions, validateWorkflow } from '../schema/validate.ts';

/** Dangling shell references are part of workflow validation (`rex-wf validate` / `run` see them too). */
export { shellRefDiagnostics } from '../schema/validate.ts';
import { AGENT_SCALAR_OVERRIDE_KEYS, type AgentDefinition, type AgentDefinitionInput, type AgentOverride, type AgentRef, type Provider, agentRefName, resolveAgent } from '../schema/agents.ts';
import { type Reference, referencesFor } from '../schema/references.ts';
import { NODE_ID_RE, type NodeType, WorkflowNodeSchema, WorkflowSchema, edgeId, nodePorts, parseEdgeFrom } from '../schema/workflow.ts';
import { toolProblem } from './agentLibrary.ts';
import { isManualLayout } from './autoLayout.ts';
import { History } from './history.ts';
import type { ConnectCheck, InsertSubject } from './interaction.ts';
import type { Preset } from './presets.ts';

export type RawNode = { id: string; type: NodeType; label?: string; ui?: Record<string, unknown> } & Record<string, unknown>;
export type RawEdge = { from: string; to: string; loop?: boolean; max_traversals?: number; on_exhausted?: string; label?: string; ui?: Record<string, unknown> } & Record<string, unknown>;
export type RawWorkflow = { version: 1; name: string; nodes: RawNode[]; edges: RawEdge[] } & Record<string, unknown>;

export const DEFAULT_MAX_TRAVERSALS = 3;

/** Node fields that hold `{{…}}` templates (a rename rewrites their `{{nodes.<id>.…}}` refs). */
const TEMPLATE_FIELDS = Object.values(TEMPLATED_FIELDS).flat();

/**
 * The minimum shape the editor relies on: an object with `nodes` and `edges` arrays, each node an
 * object with a string `id`, each edge an object with string `from` and `to`. Anything else (null,
 * an array, a half-written file) is never loaded into the document.
 */
export function isWorkflowShape(x: unknown): x is RawWorkflow {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return false;
  const { nodes, edges } = x as { nodes?: unknown; edges?: unknown };
  if (!Array.isArray(nodes) || !Array.isArray(edges)) return false;
  const obj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
  return nodes.every((n) => obj(n) && typeof n.id === 'string') && edges.every((e) => obj(e) && typeof e.from === 'string' && typeof e.to === 'string');
}

/** A loop edge's `on_exhausted` node, if it routes to one (`blocked` and empty are not routes). */
function exhaustTarget(e: RawEdge): string | null {
  return e.loop && typeof e.on_exhausted === 'string' && e.on_exhausted && e.on_exhausted !== 'blocked' ? e.on_exhausted : null;
}

/** Parse a workflow file's text; null when it is not JSON or not workflow-shaped. */
function parseWorkflow(text: string): RawWorkflow | null {
  try {
    const v: unknown = JSON.parse(text);
    return isWorkflowShape(v) ? v : null;
  } catch {
    return null;
  }
}

const canonical = (wf: RawWorkflow): string => JSON.stringify(wf, null, 2) + '\n';

/** Rewrite `{{nodes.<id>.…}}` references in a template (whitespace inside the braces kept). */
export function renameTemplateRefs(tpl: string, id: string, to: string): string {
  return tpl.replace(/\{\{(\s*)([^{}]*?)(\s*)\}\}/g, (whole, a: string, ref: string, b: string) => {
    const parts = ref.split('.');
    if (parts.length < 3 || parts[0] !== 'nodes' || parts[1] !== id) return whole;
    parts[1] = to;
    return `{{${a}${parts.join('.')}${b}}}`;
  });
}

/** Data keys a node declares (`data_schema`), i.e. the `<KEY>`s of its `WF_DATA_<ID>_<KEY>` vars. */
const dataKeys = (n: RawNode | undefined): string[] =>
  n && typeof n.data_schema === 'object' && n.data_schema !== null && !Array.isArray(n.data_schema) ? Object.keys(n.data_schema) : [];

/**
 * Rewrite references to node `id` that the engine resolves by name inside commands: the generated
 * env vars (`$WF_REF_<ID>`, `$WF_BRANCH_<ID>`, `$WF_DATA_<ID>_<KEY>` for the node's declared `keys`)
 * and the literal argument of `rex-wf ref|refs|branch <id>` (not with `--run <other run>`, where it names
 * a node of that run). Anything else is left alone; a reference that no longer names a node is reported
 * by `shellRefDiagnostics`.
 */
export function renameShellRefs(text: string, id: string, to: string, keys: readonly string[] = []): string {
  const ID = id.toUpperCase();
  const TO = to.toUpperCase();
  const data = new Set(keys.map((k) => `${ID}_${k.toUpperCase()}`));
  return text
    .replace(SHELL_ENV_RE, (whole, kind: string, rest: string) => {
      if (kind !== 'DATA') return rest === ID ? `WF_${kind}_${TO}` : whole;
      return data.has(rest) ? `WF_DATA_${TO}${rest.slice(ID.length)}` : whole;
    })
    .replace(CLI_NODE_ARG_RE, (whole: string, ...rest: unknown[]) => {
      const { head, run, q, id: arg } = rest.at(-1) as { head: string; run?: string; q: string; id: string };
      const after = (rest.at(-2) as string).slice((rest.at(-3) as number) + whole.length);
      return arg === id && cliNodeArgIsLocal(run, after) ? `${head}${q}${to}${q}` : whole;
    });
}

/** What saveIfUnchanged did: wrote the file, or refused because the file changed on disk. */
export type SaveResult = 'saved' | 'conflict';

/** Defaults for a node added with `a` (valid on their own, ready to edit in the inspector). */
export function newNodeTemplate(type: NodeType, id: string): RawNode {
  switch (type) {
    case 'agent':
      return { id, type, agent: 'claude', prompt: `Describe the task for ${id}.\n\nTask: {{run.input}}` };
    case 'shell':
      return { id, type, cmd: 'true' };
    case 'gate':
      return { id, type };
    case 'report':
      return { id, type, template: `# Report ({{run.id}})\n\n{{arrivals}}\n` };
    case 'join':
      return { id, type };
    case 'end':
      return { id, type };
    case 'start':
      return { id, type };
  }
}

export interface ConnectResult {
  edge: string;
  /** The new edge closes a cycle: it was made a loop back-edge (ask for max_traversals). */
  loop: boolean;
}

export class WorkflowDoc {
  readonly file: string;
  private wf: RawWorkflow;
  private readonly history = new History();
  /** The file's content as of the last load/save/reload, in this document's canonical form. */
  private lastSaved: string;
  /** mtime of the file when lastSaved was taken (0: not on disk yet). */
  private lastMtimeMs = 0;
  private readonly vopts: ValidateOptions;

  private constructor(file: string, wf: RawWorkflow, vopts: ValidateOptions) {
    this.file = file;
    this.wf = wf;
    this.vopts = vopts;
    this.lastSaved = this.text();
  }

  static load(file: string, vopts: ValidateOptions = {}): WorkflowDoc {
    const wf: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isWorkflowShape(wf)) throw new Error(`${file}: not a workflow (nodes/edges arrays of objects with ids expected)`);
    const d = new WorkflowDoc(file, wf, vopts);
    d.lastMtimeMs = fs.statSync(file).mtimeMs;
    return d;
  }

  /** A new document with start → end (not written until `save`). */
  static create(file: string, name: string, vopts: ValidateOptions = {}): WorkflowDoc {
    const wf: RawWorkflow = {
      version: 1,
      name,
      nodes: [
        { id: 'start', type: 'start' },
        { id: 'done', type: 'end' },
      ],
      edges: [{ from: 'start.out', to: 'done' }],
    };
    const d = new WorkflowDoc(file, wf, vopts);
    d.lastSaved = '';
    return d;
  }

  get json(): RawWorkflow {
    return this.wf;
  }

  text(): string {
    return canonical(this.wf);
  }

  get dirty(): boolean {
    return this.text() !== this.lastSaved;
  }

  node(id: string): RawNode | undefined {
    return this.wf.nodes.find((n) => n.id === id);
  }

  edge(id: string): RawEdge | undefined {
    return this.wf.edges.find((e) => edgeId(e) === id);
  }

  /** Output ports of a node (main + optional), from its parsed form; [] when it does not parse yet. */
  ports(id: string): string[] {
    const n = this.node(id);
    if (!n) return [];
    const p = WorkflowNodeSchema.safeParse(n);
    if (!p.success) return n.type === 'end' ? [] : ['out'];
    const { main, optional } = nodePorts(p.data);
    return [...main, ...optional];
  }

  // -------------------------------------------------------------------------
  // Edits (each one undoable)
  // -------------------------------------------------------------------------

  /** Open `transact` calls: while > 0, change() edits without recording (the transaction records once). */
  private depth = 0;

  private change(tag: string | null, fn: () => void): void {
    if (this.depth) {
      fn();
      return;
    }
    const before = this.text();
    fn();
    if (this.text() !== before) this.history.record(before, tag);
  }

  /**
   * A structural edit: in a structured document no node keeps a stray position, so an edit can never
   * turn it into a legacy manual one (where every node has `ui.x`/`ui.y`), nor the other way round.
   */
  private restructure(fn: () => void): void {
    const manual = this.manualLayout;
    this.change(null, () => {
      fn();
      if (!manual) this.dropUi('x', 'y');
    });
  }

  private dropUi(...keys: string[]): void {
    for (const n of this.wf.nodes) {
      if (!n.ui || !keys.some((k) => Object.hasOwn(n.ui!, k))) continue;
      const ui = Object.fromEntries(Object.entries(n.ui).filter(([k]) => !keys.includes(k)));
      if (Object.keys(ui).length) n.ui = ui;
      else delete n.ui;
    }
  }

  /** Close a coalescing run (end of a drag). */
  seal(): void {
    this.history.seal();
  }

  /** Move a node to pixel coordinates; consecutive moves of one node are one undo step until `seal`. */
  moveNode(id: string, x: number, y: number): void {
    const n = this.need(id);
    this.change(`move:${id}`, () => {
      n.ui = { ...(n.ui ?? {}), x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y)) };
    });
  }

  /** `at` (ui pixels) counts only in a legacy manual layout; a structured one places the node itself. */
  addNode(type: NodeType, at: { x: number; y: number }, id?: string, fields: Readonly<Record<string, unknown>> = {}): string {
    const nid = id ?? this.freshId(type);
    if (!NODE_ID_RE.test(nid) || nid === 'integration') throw new Error(`invalid node id "${nid}"`);
    if (this.node(nid)) throw new Error(`node "${nid}" already exists`);
    if (type === 'start' && this.wf.nodes.some((n) => n.type === 'start')) throw new Error('a workflow has exactly one start node');
    this.restructure(() => {
      const n: RawNode = { ...newNodeTemplate(type, nid), ...fields };
      if (this.manualLayout) n.ui = { x: Math.round(at.x), y: Math.round(at.y) };
      if (type === 'agent') n.agent = this.defaultAgent();
      this.wf.nodes.push(n);
    });
    return nid;
  }

  /** A toolbox preset as a new node. */
  addPreset(preset: Preset, at: { x: number; y: number } = { x: 0, y: 0 }): string {
    return this.addNode(preset.type, at, this.freshId(preset.base), preset.fields);
  }

  /** `preset` as a new node on edge `eid`, one undo step. */
  insertPreset(eid: string, preset: Preset): string {
    return this.transact(null, () => {
      const id = this.addPreset(preset);
      this.insertOnEdge(eid, id);
      return id;
    });
  }

  /**
   * Where a branch parallel to `sibling` would run: from the output that feeds it to the one node every
   * branch of that output leads to. A lone branch gets a join first (`joinOn`: its line to that node),
   * so what follows still runs once. Null when the branches do not meet right after themselves.
   */
  branchPlan(sibling: string): { from: string; siblings: string[]; to: string; joinOn: string | null } | null {
    const fwd = this.wf.edges.filter((e) => !e.loop);
    const into = fwd.filter((e) => e.to === sibling);
    if (into.length !== 1) return null;
    const from = into[0]!.from;
    const siblings = fwd.filter((e) => e.from === from).map((e) => e.to);
    // Not beside a gate either: a second way round it would let the run go on without the decision.
    if (siblings.some((s) => ['end', 'join', 'start', 'gate', undefined].includes(this.node(s)?.type))) return null;
    if (this.exhaustedInto(siblings)) return null;
    const out = siblings.map((s) => fwd.filter((e) => parseEdgeFrom(e.from).node === s));
    const to = out[0]![0]?.to;
    if (to === undefined || siblings.includes(to) || !out.every((es) => es.length && es.every((e) => e.to === to))) return null;
    if (siblings.length > 1 || this.node(to)?.type === 'join') return { from, siblings, to, joinOn: null };
    // A new join after a step that loops would wait, on the second round, for a branch that did not run.
    if (this.wf.edges.some((e) => e.loop && (e.to === sibling || parseEdgeFrom(e.from).node === sibling))) return null;
    return out[0]!.length === 1 ? { from, siblings, to, joinOn: edgeId(out[0]![0]!) } : null;
  }

  /**
   * A loop that goes to one of `ids` when exhausted. That route starts this branch alone, so a join of it
   * with a parallel one would wait for ever.
   */
  private exhaustedInto(ids: readonly string[]): RawEdge | undefined {
    return this.wf.edges.find((e) => ids.includes(exhaustTarget(e) ?? ''));
  }

  /** Why no branch at all fits beside `sibling`, or null. */
  branchRefusal(sibling: string): string | null {
    if (this.branchPlan(sibling)) return null;
    const from = this.wf.edges.filter((e) => !e.loop && e.to === sibling).map((e) => e.from);
    const ex = this.exhaustedInto([sibling, ...this.wf.edges.filter((e) => !e.loop && from.includes(e.from)).map((e) => e.to)]);
    if (ex) return `no parallel branch beside ${sibling}: ${edgeId(ex)} goes to ${ex.on_exhausted} when exhausted, and a join would wait for the other branch`;
    return `no parallel branch fits beside ${sibling}`;
  }

  /** Reason `s` cannot become a branch beside `sibling`, or null. */
  branchCheck(sibling: string, s: InsertSubject): string | null {
    const no = this.branchRefusal(sibling);
    if (no) return no;
    const type = 'node' in s ? this.node(s.node)?.type : s.type;
    if (type === undefined) return 'no such node';
    if (type === 'end') return 'an end node has no outputs';
    if (type === 'start') return "start can't be inserted";
    if ('node' in s && this.wf.edges.some((e) => parseEdgeFrom(e.from).node === s.node || e.to === s.node || e.on_exhausted === s.node)) return 'only an unconnected node can become a branch';
    return null;
  }

  /** Run unconnected node `id` in parallel with `sibling`, below its last sibling. One undo step. */
  branchNode(sibling: string, id: string): void {
    const bad = this.branchCheck(sibling, { node: id });
    if (bad) throw new Error(bad);
    const plan = this.branchPlan(sibling)!;
    this.transact(null, () => {
      let to = plan.to;
      if (plan.joinOn) {
        to = this.addNode('join', { x: 0, y: 0 });
        this.insertOnEdge(plan.joinOn, to);
      }
      const port = this.ports(id)[0];
      if (port === undefined) throw new Error(`${id} has no outputs`);
      this.restructure(() => {
        const nodes = this.wf.nodes.filter((n) => n.id !== id);
        nodes.splice(Math.max(...plan.siblings.map((s) => nodes.findIndex((n) => n.id === s))) + 1, 0, this.need(id));
        this.wf.nodes = nodes;
        const orders = plan.siblings.map((s) => this.need(s).ui?.order).filter((o) => typeof o === 'number');
        if (orders.length) this.need(id).ui = { ...this.need(id).ui, order: Math.max(...orders) + 1 };
        const last = this.wf.edges.findLastIndex((e) => e.from === plan.from && !e.loop);
        this.wf.edges.splice(last + 1, 0, { from: plan.from, to: id });
        const lastOut = this.wf.edges.findLastIndex((e) => e.to === to && !e.loop);
        this.wf.edges.splice(lastOut + 1, 0, { from: `${id}.${port}`, to });
      });
    });
  }

  /** `preset` as a new branch beside `sibling`, one undo step. */
  branchPreset(sibling: string, preset: Preset): string {
    return this.transact(null, () => {
      const id = this.addPreset(preset);
      this.branchNode(sibling, id);
      return id;
    });
  }

  /** Give the nodes of one rank this top-to-bottom order (one undo step). */
  reorder(ids: readonly string[]): void {
    this.restructure(() => {
      ids.forEach((id, order) => {
        const n = this.need(id);
        n.ui = { ...n.ui, order };
      });
    });
  }

  /** Agent name for a new agent node: the workflow's first definition, a repo one, or a `claude` definition. */
  private defaultAgent(): string {
    const own = Object.keys((this.wf.agents as Record<string, unknown> | undefined) ?? {});
    if (own.length) return own[0]!;
    const repo = Object.keys(this.vopts.repoAgents ?? {});
    if (repo.length) return repo[0]!;
    this.wf.agents = { claude: { provider: 'claude', effort: 'high' } };
    return 'claude';
  }

  /**
   * Point an agent node at a provider/native agent (the inspector's picker): defines a workflow
   * agent named `name` when it does not exist yet.
   */
  useAgent(id: string, name: string, def?: AgentDefinitionInput): void {
    const n = this.need(id);
    if (n.type !== 'agent') throw new Error(`${id} is not an agent node`);
    this.change(null, () => {
      if (def && !Object.hasOwn(this.agents(), name)) (this.wf.agents = { ...(this.wf.agents as object | undefined) } as Record<string, unknown>)[name] = { ...def };
      n.agent = name;
    });
  }

  /** Agent definitions a node can name: the project library, shadowed by the workflow's own. */
  agents(): Record<string, AgentDefinition> {
    return { ...this.vopts.repoAgents, ...(this.wf.agents as Record<string, AgentDefinition> | undefined) };
  }

  /** The settings an agent node runs with (its definition plus the node's own overrides). */
  agentOf(id: string): AgentDefinition | undefined {
    const n = this.node(id);
    return n?.type === 'agent' && n.agent ? resolveAgent(n.agent as AgentRef, this.agents()) : undefined;
  }

  /**
   * Set one setting of this node's agent, leaving the shared definition alone (a node override). Unset, or
   * set to what the definition says, it goes; with none left the node names the definition again.
   */
  setAgentSetting(id: string, key: (typeof AGENT_SCALAR_OVERRIDE_KEYS)[number], value: string | undefined): void {
    const n = this.need(id);
    const name = agentRefName((n.agent as AgentRef | undefined) ?? '');
    if (n.type !== 'agent' || !name) throw new Error(`${id} names no agent yet`);
    this.change(`agent:${id}:${key}`, () => {
      const ref: Record<string, unknown> = typeof n.agent === 'object' ? { ...n.agent } : { use: name };
      delete ref[key];
      if (value !== undefined && value !== this.agents()[name]?.[key]) ref[key] = value;
      if (value !== undefined && key === 'instructions') delete ref.instructions_file;
      if (value !== undefined && key === 'instructions_file') delete ref.instructions;
      n.agent = Object.keys(ref).length > 1 ? ref : name;
    });
  }

  /** Point an agent node at the definition named after `provider` (added when missing), unless it runs on it already. */
  useProvider(id: string, provider: Provider): void {
    if (this.agentOf(id)?.provider === provider) return;
    let name: string = provider;
    for (let i = 2; this.agents()[name] && this.agents()[name]!.provider !== provider; i++) name = `${provider}_${i}`;
    this.useAgent(id, name, provider === 'codex' ? { provider } : { provider, effort: 'high' });
  }

  /**
   * Run this node on another provider, with the role instructions (text or file) it has now, and still
   * asking for permission if it does now; native agent, model and effort belong to the old provider and go.
   * Throws, changing nothing, where `providerProblem` says why not.
   */
  setAgentProvider(id: string, provider: Provider): void {
    const n = this.need(id);
    const was = this.agentOf(id) ?? (typeof n.agent === 'object' ? (n.agent as AgentOverride) : undefined);
    if (this.agentOf(id)?.provider === provider) return;
    const bad = this.providerProblem(id, provider);
    if (bad) throw new Error(bad);
    this.transact(null, () => {
      this.useProvider(id, provider);
      if (was?.instructions !== undefined) this.setAgentSetting(id, 'instructions', was.instructions);
      else if (was?.instructions_file !== undefined) this.setAgentSetting(id, 'instructions_file', was.instructions_file);
      // An attach node cannot set it: the permissions are those of the agent already running.
      if (was?.mode === 'manual' && n.target !== 'attach') this.setAgentSetting(id, 'mode', 'manual');
    });
  }

  /** Why this node cannot switch to `provider` (its agent's tool restrictions would be lost), or null. */
  providerProblem(id: string, provider: Provider): string | null {
    const def = this.agentOf(id);
    return def && def.provider !== provider ? toolProblem({ ...def, provider }) : null;
  }

  /** Why attach node `id`, running `provider`, cannot use `slot`: another node runs another provider in it (a slot is one pane). */
  slotConflict(id: string, slot: string, provider = this.agentOf(id)?.provider): string | null {
    for (const n of this.wf.nodes) {
      if (n.id === id || n.type !== 'agent' || n.target !== 'attach' || (n.slot ?? n.id) !== slot) continue;
      const other = this.agentOf(n.id)?.provider;
      if (provider && other && other !== provider) return `slot "${slot}" is ${n.id}'s (${other})`;
    }
    return null;
  }

  /** `base` as a slot name for attach node `id`, numbered (`base_2`, …) past those `slotConflict` refuses. */
  freeSlot(id: string, base: string, provider?: Provider): string {
    for (let i = 1; ; i++) {
      const tail = i > 1 ? `_${i}` : '';
      const slot = base.slice(0, 32 - tail.length) + tail; // NODE_ID_RE's length
      if (!this.slotConflict(id, slot, provider)) return slot;
    }
  }

  /**
   * The node's agent was saved to the project library as `name`: use it from there. A workflow definition
   * of the same name would shadow it, so it goes. Throws when other nodes still rely on that one.
   */
  useSavedAgent(id: string, name: string): void {
    const others = this.savedAgentConflict(id, name);
    if (others) throw new Error(others);
    this.change(null, () => {
      const agents = { ...(this.wf.agents as Record<string, unknown> | undefined) };
      delete agents[name];
      if (this.wf.agents) this.wf.agents = agents;
      this.need(id).agent = name;
    });
  }

  /** Why the library name `name` cannot be used from node `id`, or null. */
  savedAgentConflict(id: string, name: string): string | null {
    if (!Object.hasOwn((this.wf.agents as object | undefined) ?? {}, name)) return null;
    const used = this.wf.nodes.filter((n) => n.id !== id && n.type === 'agent' && n.agent && agentRefName(n.agent as AgentRef) === name).map((n) => n.id);
    return used.length ? `this workflow has its own "${name}", used by ${used.join(', ')}; choose another name` : null;
  }

  /** Delete a node with its edges and every reference to it (on_exhausted, session, at, dispatcher). */
  deleteNode(id: string): void {
    this.need(id);
    this.restructure(() => {
      this.wf.nodes = this.wf.nodes.filter((n) => n.id !== id);
      this.wf.edges = this.wf.edges.filter((e) => parseEdgeFrom(e.from).node !== id && e.to !== id);
      for (const e of this.wf.edges) if (e.on_exhausted === id) delete e.on_exhausted;
      for (const n of this.wf.nodes) {
        if (n.session === `reuse:${id}` || n.session === `fork:${id}`) delete n.session;
        if (n.at === id) delete n.at;
        if (n.dispatcher === id) delete n.dispatcher;
        if (Array.isArray(n.show)) n.show = (n.show as unknown[]).filter((s) => !(typeof s === 'object' && s && (s as { node?: string }).node === id));
      }
    });
  }

  /** Rename a node and every reference to it, including generated shell env names and `rex-wf ref` args. */
  renameNode(id: string, to: string): void {
    const n = this.need(id);
    if (!to) throw new Error('id is required');
    if (id === to) return;
    if (!NODE_ID_RE.test(to) || to === 'integration') throw new Error(`invalid node id "${to}"`);
    if (this.node(to)) throw new Error(`node "${to}" already exists`);
    const keys = dataKeys(n);
    this.change(null, () => {
      n.id = to;
      const node = (x: string) => (x === id ? to : x);
      for (const e of this.wf.edges) {
        const f = parseEdgeFrom(e.from);
        if (f.node === id) e.from = `${to}.${f.port}`;
        if (e.to === id) e.to = to;
        if (e.on_exhausted === id) e.on_exhausted = to;
      }
      for (const x of this.wf.nodes) {
        if (x.session === `reuse:${id}`) x.session = `reuse:${to}`;
        if (x.session === `fork:${id}`) x.session = `fork:${to}`;
        if (x.at === id) x.at = to;
        if (x.dispatcher === id) x.dispatcher = to;
        if (Array.isArray(x.show)) for (const s of x.show as { node?: string }[]) if (typeof s === 'object' && s && s.node === id) s.node = to;
        for (const k of TEMPLATE_FIELDS) if (typeof x[k] === 'string') x[k] = renameShellRefs(renameTemplateRefs(x[k], id, to), id, to, keys);
        const schema = x.data_schema;
        if (typeof schema === 'object' && schema !== null)
          for (const f of Object.values(schema as Record<string, unknown>))
            if (typeof f === 'object' && f !== null && Array.isArray((f as { of?: unknown }).of)) {
              const ff = f as { type?: unknown; of: unknown[] };
              if (ff.type === 'node_ref') ff.of = ff.of.map((v) => (typeof v === 'string' ? node(v) : v));
            }
      }
    });
  }

  /** Set (or with `undefined`, remove) a node field. `id`/`type` go through rename/replace. */
  setNodeField(id: string, key: string, value: unknown): void {
    const n = this.need(id);
    if (key === 'id') {
      if (typeof value !== 'string' || !value.trim()) throw new Error('id is required');
      return this.renameNode(id, value.trim());
    }
    if (key === 'type') throw new Error('a node type cannot change; add a new node instead');
    this.change(`field:${id}:${key}`, () => {
      if (value === undefined) delete n[key];
      else n[key] = value;
      // A test/land shell only validates with its required cwd (test_cwd / land_cwd): set it along (one undo step).
      // An attach node runs in a pane that is already open: what only a launch can set goes along.
      if (n.type === 'agent' && key === 'target' && value === 'attach') {
        for (const k of ['workspace', 'session', 'at', 'refresh']) delete n[k];
        if (typeof n.agent === 'object') {
          const { use, instructions, instructions_file } = n.agent as AgentOverride;
          const own = { ...(instructions !== undefined ? { instructions } : {}), ...(instructions_file !== undefined ? { instructions_file } : {}) };
          n.agent = Object.keys(own).length ? { use, ...own } : use;
        }
      } else if (n.type === 'agent' && key === 'target') delete n.slot;
      if (n.type === 'shell' && key === 'role' && (value === 'test' || value === 'land')) n.cwd = value === 'test' ? 'integration' : 'repo';
    });
  }

  /**
   * Connect `from.port` → `to`. An edge that would close a cycle of forward edges becomes a loop
   * back-edge with a default `max_traversals` (the UI then prompts for the real bound).
   */
  connect(from: string, port: string, to: string): ConnectResult {
    const c = this.checkConnect(from, port, to, true);
    if (!c.ok) throw new Error(c.reason);
    const e: RawEdge = { from: `${from}.${port}`, to };
    const id = edgeId(e);
    const loop = c.loop;
    this.restructure(() => {
      this.wf.edges.push(loop ? { ...e, loop: true, max_traversals: DEFAULT_MAX_TRAVERSALS } : e);
    });
    return { edge: id, loop };
  }

  setEdgeField(id: string, key: string, value: unknown): void {
    const e = this.edge(id);
    if (!e) throw new Error(`no edge ${id}`);
    this.change(`edge:${id}:${key}`, () => {
      if (value === undefined) delete e[key];
      else e[key] = value;
    });
  }

  deleteEdge(id: string): void {
    if (!this.edge(id)) throw new Error(`no edge ${id}`);
    this.restructure(() => {
      this.wf.edges = this.wf.edges.filter((e) => edgeId(e) !== id);
    });
  }

  /** Whether nodes sit where a legacy file put them; otherwise the shared structured layout places them. */
  get manualLayout(): boolean {
    return isManualLayout(this.wf.nodes);
  }

  /**
   * `L`: hand the workflow to the structured layout (one undo step): legacy coordinates and sibling
   * orders go, and every canvas lays the graph out from its structure.
   */
  autoLayout(): void {
    this.change(null, () => this.dropUi('x', 'y', 'order'));
  }

  undo(): boolean {
    const prev = this.history.undo(this.text());
    if (prev === null) return false;
    this.wf = JSON.parse(prev) as RawWorkflow;
    return true;
  }

  redo(): boolean {
    const next = this.history.redo(this.text());
    if (next === null) return false;
    this.wf = JSON.parse(next) as RawWorkflow;
    return true;
  }

  get canUndo(): boolean {
    return this.history.canUndo;
  }

  get canRedo(): boolean {
    return this.history.canRedo;
  }

  /**
   * fn as ONE undo step; nested change() calls inside do not record; tag coalesces like record().
   * A nested transact runs inside the outer one. If fn throws, the document is restored to its state
   * before the transaction (nothing recorded) and the error is rethrown.
   */
  transact<T>(tag: string | null, fn: () => T): T {
    if (this.depth) return fn();
    const before = this.text();
    this.depth++;
    try {
      const out = fn();
      if (this.text() !== before) this.history.record(before, tag);
      return out;
    } catch (e) {
      if (this.text() !== before) this.wf = JSON.parse(before) as RawWorkflow;
      throw e;
    } finally {
      this.depth--;
    }
  }

  /**
   * Reason a connect would fail, or ok + whether it becomes a loop. connect() delegates to it (same
   * messages). `port` null: the node's first port. Dropping a link on its own node is refused here
   * (the mouse rule); `connect` itself still makes self-loops.
   */
  connectCheck(from: string, port: string | null, to: string): ConnectCheck {
    return this.checkConnect(from, port, to, false);
  }

  private checkConnect(from: string, port: string | null, to: string, selfOk: boolean): ConnectCheck {
    const a = this.node(from);
    if (!a) return { ok: false, reason: `no node "${from}"` };
    const b = this.node(to);
    if (!b) return { ok: false, reason: `no node "${to}"` };
    if (!selfOk && from === to) return { ok: false, reason: 'drop on another node (c makes self-loops)' };
    if (a.type === 'end') return { ok: false, reason: 'end nodes have no outputs' };
    if (b.type === 'start') return { ok: false, reason: 'nothing connects into start' };
    const ports = this.ports(from);
    const p = port ?? ports[0];
    if (p === undefined) return { ok: false, reason: `${from} has no outputs` };
    if (ports.length && !ports.includes(p)) return { ok: false, reason: `${from} has no port "${p}" (ports: ${ports.join(', ')})` };
    const id = edgeId({ from: `${from}.${p}`, to });
    if (this.edge(id)) return { ok: false, reason: `edge ${id} already exists` };
    return { ok: true, loop: from === to || this.reaches(to, from) };
  }

  /** Reason a node cannot go into edge `eid`, or null. A `{type}` subject is a node not created yet. */
  insertCheck(eid: string, s: InsertSubject): string | null {
    const e = this.edge(eid);
    if (!e) return 'no such edge';
    if (e.loop) return "can't insert into a loop edge";
    const existing = 'node' in s ? this.node(s.node) : undefined;
    if ('node' in s && !existing) return `no node "${s.node}"`;
    const type = existing ? existing.type : (s as { type: NodeType }).type;
    if (type === 'end') return 'an end node has no outputs';
    if (type === 'start') return "start can't be inserted";
    if (!existing) return null; // a fresh node: no edges, never an endpoint, ports of its template
    const n = existing.id;
    if (this.wf.edges.some((x) => parseEdgeFrom(x.from).node === n || x.to === n || x.on_exhausted === n))
      return 'only an unconnected node can be dropped onto an edge';
    const { node: a, port: p } = parseEdgeFrom(e.from);
    if (n === a || n === e.to) return 'already on this edge';
    const q = this.ports(n)[0];
    if (q === undefined) return `${n} has no outputs`;
    for (const id of [edgeId({ from: `${a}.${p}`, to: n }), edgeId({ from: `${n}.${q}`, to: e.to })])
      if (this.edge(id)) return `edge ${id} already exists`;
    return null;
  }

  /**
   * A.p→B becomes A.p→N + N.q→B (q = ports(N)[0]) at the edge's array index. Throws insertCheck's
   * reason. The in-edge keeps the original's keys (label…) except `ui`. Callers wrap it in `transact`.
   */
  insertOnEdge(eid: string, node: string): { into: string; out: string; port: string } {
    const reason = this.insertCheck(eid, { node });
    if (reason) throw new Error(reason);
    const i = this.wf.edges.findIndex((x) => edgeId(x) === eid);
    const { ui: _ui, ...orig } = this.wf.edges[i]!;
    const port = this.ports(node)[0]!;
    const into: RawEdge = { ...orig, to: node };
    const out: RawEdge = { from: `${node}.${port}`, to: orig.to };
    const manual = this.manualLayout;
    this.restructure(() => {
      this.wf.edges.splice(i, 1, into, out);
      if (manual) return;
      // It takes the target's place among its siblings, so the others stay where they are.
      const n = this.need(node);
      const target = this.need(orig.to);
      this.wf.nodes = this.wf.nodes.filter((x) => x !== n);
      this.wf.nodes.splice(this.wf.nodes.indexOf(target), 0, n);
      if (typeof target.ui?.order === 'number') {
        const { order, ...ui } = target.ui;
        n.ui = { ...n.ui, order };
        target.ui = ui;
      }
    });
    return { into: edgeId(into), out: edgeId(out), port };
  }

  /**
   * Esc during a move drag (or a drag that ends where it began): restore the pre-drag document; no
   * history entry is left, and the redo stack the drag's first move cleared comes back.
   */
  abandonMove(id: string): boolean {
    const snap = this.history.dropTop(`move:${id}`);
    if (snap === null) return false;
    this.wf = JSON.parse(snap) as RawWorkflow;
    return true;
  }

  // -------------------------------------------------------------------------
  // Validation & analysis
  // -------------------------------------------------------------------------

  validate(): { ok: boolean; diagnostics: Diagnostic[] } {
    const r = validateWorkflow(this.wf, this.vopts);
    return { ok: r.ok, diagnostics: r.diagnostics };
  }

  /**
   * What can be inserted into a templated field of node `id`. An empty prompt or command is no reason to
   * offer nothing (that is when it is wanted most); any other schema error is, and is thrown.
   */
  references(id: string): Reference[] {
    const nodes = this.wf.nodes.map((n) => ({ ...n, ...Object.fromEntries((TEMPLATED_FIELDS[n.type as NodeType] ?? []).filter((f) => n[f] === '').map((f) => [f, ' '])) }));
    const r = WorkflowSchema.safeParse({ ...this.wf, nodes });
    if (!r.success) throw new Error(`fix this first: ${r.error.issues[0]!.path.join('.')}: ${r.error.issues[0]!.message}`);
    return referencesFor(r.data, id);
  }

  /** Diagnostics grouped by the node or edge they point at (`at`), for inline markers. */
  diagnosticsByTarget(): Map<string, Diagnostic[]> {
    const out = new Map<string, Diagnostic[]>();
    const ids = new Set([...this.wf.nodes.map((n) => n.id), ...this.wf.edges.map((e) => edgeId(e))]);
    for (const d of this.validate().diagnostics) {
      let key = d.at && ids.has(d.at) ? d.at : null;
      const m = d.at?.match(/^nodes\.(\d+)/);
      if (!key && m) key = this.wf.nodes[Number(m[1])]?.id ?? null;
      const em = d.at?.match(/^edges\.(\d+)/);
      if (!key && em) {
        const e = this.wf.edges[Number(em[1])];
        key = e ? edgeId(e) : null;
      }
      const k = key ?? '(workflow)';
      out.set(k, [...(out.get(k) ?? []), d]);
    }
    return out;
  }

  /** Nodes unreachable from start (drawn greyed), following edges and `on_exhausted` routes. */
  orphans(): Set<string> {
    const start = this.wf.nodes.find((n) => n.type === 'start');
    const seen = new Set<string>();
    if (start) {
      const stack = [start.id];
      while (stack.length) {
        const id = stack.pop()!;
        if (seen.has(id)) continue;
        seen.add(id);
        for (const e of this.wf.edges) {
          if (parseEdgeFrom(e.from).node !== id) continue;
          stack.push(e.to);
          const ex = exhaustTarget(e);
          if (ex) stack.push(ex);
        }
      }
    }
    return new Set(this.wf.nodes.map((n) => n.id).filter((id) => !seen.has(id)));
  }

  // -------------------------------------------------------------------------
  // File sync
  // -------------------------------------------------------------------------

  /**
   * Write the document (atomic), whatever is on disk: only for an explicit "keep mine" or a new file.
   * Invalid documents are saved too: authoring is incremental. Autosave and quit use saveIfUnchanged.
   */
  save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const t = this.text();
    writeFileAtomic(this.file, t);
    this.lastSaved = t;
    this.lastMtimeMs = fs.statSync(this.file).mtimeMs;
  }

  /**
   * Save only if the file still holds what this document last loaded or saved (by mtime, then by
   * content), so an edit made elsewhere since then is never overwritten. `conflict`: nothing written.
   */
  saveIfUnchanged(): SaveResult {
    let st: fs.Stats | null = null;
    try {
      st = fs.statSync(this.file);
    } catch {
      /* gone (or never written): nothing to overwrite */
    }
    if (st && st.mtimeMs !== this.lastMtimeMs) {
      const disk = parseWorkflow(fs.readFileSync(this.file, 'utf8'));
      const norm = disk ? canonical(disk) : null;
      if (norm !== this.lastSaved && norm !== this.text()) return 'conflict';
    }
    this.save();
    return 'saved';
  }

  /** Write this document's text next to the workflow (`<file>.canvas-conflict.json`) and return that path. */
  saveSideCopy(): string {
    const side = `${this.file}.canvas-conflict.json`;
    writeFileAtomic(side, this.text());
    return side;
  }

  /**
   * Pick up edits made to the file outside the canvas. Returns `reloaded` (the document now shows
   * them; one undo step brings the previous state back), `conflict` (both sides changed: nothing is
   * overwritten until the user chooses), or `unchanged`.
   */
  syncFromDisk(): 'reloaded' | 'conflict' | 'unchanged' {
    let st: fs.Stats;
    try {
      st = fs.statSync(this.file);
    } catch {
      return 'unchanged';
    }
    if (st.mtimeMs === this.lastMtimeMs) return 'unchanged';
    const parsed = parseWorkflow(fs.readFileSync(this.file, 'utf8'));
    const norm = parsed ? canonical(parsed) : null;
    if (norm !== null && (norm === this.lastSaved || norm === this.text())) {
      // Same content (reformatted, touched, or now equal to our edits): nothing to merge.
      this.lastSaved = norm;
      this.lastMtimeMs = st.mtimeMs;
      return 'unchanged';
    }
    // Half-written, invalid or not a workflow, or both sides changed: keep ours, the user decides.
    // The baseline is not advanced, so every later check still sees the difference.
    if (!parsed || this.dirty) return 'conflict';
    const before = this.text();
    this.wf = parsed;
    this.lastSaved = this.text();
    this.lastMtimeMs = st.mtimeMs;
    this.history.record(before);
    return 'reloaded';
  }

  /**
   * Replace the document with the file's content (dropping unsaved edits; one undo step brings them
   * back). Throws, changing nothing, when the file is not a readable workflow.
   */
  takeDisk(): void {
    const st = fs.statSync(this.file);
    const parsed = parseWorkflow(fs.readFileSync(this.file, 'utf8'));
    if (!parsed) throw new Error(`${path.basename(this.file)} on disk is not valid workflow JSON; fix it there, or keep yours`);
    const before = this.text();
    this.wf = parsed;
    this.lastSaved = this.text();
    this.lastMtimeMs = st.mtimeMs;
    this.history.record(before);
  }

  // -------------------------------------------------------------------------

  private need(id: string): RawNode {
    const n = this.node(id);
    if (!n) throw new Error(`no node "${id}"`);
    return n;
  }

  private freshId(prefix: string): string {
    for (let i = 1; ; i++) {
      const id = `${prefix}_${i}`;
      if (!this.node(id)) return id;
    }
  }

  /** Is `to` reachable from `from` over forward (non-loop) edges? */
  private reaches(from: string, to: string): boolean {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length) {
      const id = stack.pop()!;
      if (id === to) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      for (const e of this.wf.edges) if (!e.loop && parseEdgeFrom(e.from).node === id) stack.push(e.to);
    }
    return false;
  }
}
