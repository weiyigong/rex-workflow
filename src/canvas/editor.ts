/**
 * M3a editing model: a workflow document (`.rex-wf/workflows/<name>.json`, never a run's frozen copy)
 * with structural edits, undo/redo, validation and two-way file sync. Pure: no terminal I/O.
 *
 * The document is kept as raw JSON so fields the editor does not know survive a round-trip.
 */
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from '../engine/fsutil.ts';
import { CLI_NODE_ARG_RE, type Diagnostic, cliNodeArgIsLocal, SHELL_ENV_RE, type ValidateOptions, validateWorkflow } from '../schema/validate.ts';

/** Dangling shell references are part of workflow validation (`rex-wf validate` / `run` see them too). */
export { shellRefDiagnostics } from '../schema/validate.ts';
import { NODE_ID_RE, type NodeType, WorkflowNodeSchema, edgeId, nodePorts, parseEdgeFrom } from '../schema/workflow.ts';
import { autoLayout } from './autoLayout.ts';
import { History } from './history.ts';
import type { ConnectCheck, InsertSubject } from './interaction.ts';

export type RawNode = { id: string; type: NodeType; label?: string; ui?: Record<string, unknown> } & Record<string, unknown>;
export type RawEdge = { from: string; to: string; loop?: boolean; max_traversals?: number; on_exhausted?: string; label?: string; ui?: Record<string, unknown> } & Record<string, unknown>;
export type RawWorkflow = { version: 1; name: string; nodes: RawNode[]; edges: RawEdge[] } & Record<string, unknown>;

export const DEFAULT_MAX_TRAVERSALS = 3;

/** Node fields that hold `{{…}}` templates (a rename rewrites their `{{nodes.<id>.…}}` refs). */
const TEMPLATE_FIELDS = ['prompt', 'reentry_prompt', 'cmd', 'template', 'confirm_label'] as const;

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

/**
 * Edges for `L`: every edge, plus each exhaustion route as a forward step (as in schema/graph.ts), so
 * its target ranks after the loop source. A route that would close a forward cycle (an invalid
 * document) is left out: ranks over a cycle would grow without bound.
 */
function layoutEdges(edges: RawEdge[]): { id: string; from: string; port: string; to: string; loop: boolean }[] {
  const out = edges.map((e) => {
    const { node, port } = parseEdgeFrom(e.from);
    return { id: edgeId(e), from: node, port, to: e.to, loop: !!e.loop };
  });
  const succ = new Map<string, string[]>();
  for (const e of out) if (!e.loop) succ.set(e.from, [...(succ.get(e.from) ?? []), e.to]);
  const reaches = (from: string, to: string) => {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length) {
      const id = stack.pop()!;
      if (id === to) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      stack.push(...(succ.get(id) ?? []));
    }
    return false;
  };
  edges.forEach((e, i) => {
    const ex = exhaustTarget(e);
    const own = out[i]!;
    if (!ex || reaches(ex, own.from)) return;
    out.push({ id: `${own.id}~exhausted`, from: own.from, port: own.port, to: ex, loop: false });
    succ.set(own.from, [...(succ.get(own.from) ?? []), ex]);
  });
  return out;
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
        { id: 'start', type: 'start', ui: { x: 16, y: 40 } },
        { id: 'done', type: 'end', ui: { x: 240, y: 40 } },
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

  addNode(type: NodeType, at: { x: number; y: number }, id?: string): string {
    const nid = id ?? this.freshId(type === 'end' ? 'end' : type);
    if (!NODE_ID_RE.test(nid) || nid === 'integration') throw new Error(`invalid node id "${nid}"`);
    if (this.node(nid)) throw new Error(`node "${nid}" already exists`);
    if (type === 'start' && this.wf.nodes.some((n) => n.type === 'start')) throw new Error('a workflow has exactly one start node');
    this.change(null, () => {
      const n: RawNode = { ...newNodeTemplate(type, nid), ui: { x: Math.round(at.x), y: Math.round(at.y) } };
      if (type === 'agent') n.agent = this.defaultAgent();
      this.wf.nodes.push(n);
    });
    return nid;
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
  useAgent(id: string, name: string, def?: { provider: 'claude' | 'agy' | 'codex'; native?: string; model?: string; effort?: string }): void {
    const n = this.need(id);
    if (n.type !== 'agent') throw new Error(`${id} is not an agent node`);
    this.change(null, () => {
      const agents = ((this.wf.agents as Record<string, unknown> | undefined) ??= {});
      if (def && !Object.hasOwn(agents, name) && !Object.hasOwn(this.vopts.repoAgents ?? {}, name)) agents[name] = { ...def };
      n.agent = name;
    });
  }

  /** Delete a node with its edges and every reference to it (on_exhausted, session, at, dispatcher). */
  deleteNode(id: string): void {
    this.need(id);
    this.change(null, () => {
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
    this.change(null, () => {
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
    this.change(null, () => {
      this.wf.edges = this.wf.edges.filter((e) => edgeId(e) !== id);
    });
  }

  /** `L`: lay every node out by rank (one undo step). */
  autoLayout(): void {
    const pos = autoLayout(
      this.wf.nodes.map((n) => ({ id: n.id, type: n.type, label: n.label ?? n.id })),
      layoutEdges(this.wf.edges),
    );
    this.change(null, () => {
      for (const n of this.wf.nodes) {
        const p = pos.get(n.id);
        if (p) n.ui = { ...(n.ui ?? {}), x: p.x, y: p.y };
      }
    });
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
   * Pin the shown layout before a mouse edit: when some node lacks ui.x/y, the renderer lays every
   * node out by rank, so every node in `pos` (scene px) gets that position written to ui.x/y (other ui
   * keys kept); nodes already positioned are re-pinned too, or they would jump back to their stale
   * ui. No-op if all positioned. One undo step on its own; none inside `transact`.
   */
  pinLayout(pos: ReadonlyMap<string, { x: number; y: number }>): void {
    const positioned = (n: RawNode) => typeof n.ui?.x === 'number' && typeof n.ui?.y === 'number';
    if (this.wf.nodes.every(positioned)) return;
    this.change(null, () => {
      for (const n of this.wf.nodes) {
        const p = pos.get(n.id);
        if (p) n.ui = { ...(n.ui ?? {}), x: Math.max(0, Math.round(p.x)), y: Math.max(0, Math.round(p.y)) };
      }
    });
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
    this.change(null, () => {
      this.wf.edges.splice(i, 1, into, out);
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
