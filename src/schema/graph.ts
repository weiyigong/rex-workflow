import {
  type Workflow,
  type WorkflowEdge,
  type WorkflowNode,
  type GateNode,
  agentWorkspace,
  edgeId,
  gateChoices,
  parseEdgeFrom,
  sessionRootOf,
} from './workflow.ts';

export interface GraphEdge {
  id: string;
  from: string;
  port: string;
  to: string;
  loop: boolean;
  maxTraversals: number | undefined;
  onExhausted: string | undefined;
  raw: WorkflowEdge;
}

/**
 * Indexed view of a workflow graph.
 * - forward: non-loop edges plus `on_exhausted` routes (u → target); MUST be a DAG.
 * - full: every edge plus exhaust routes (used for reachability / dominance).
 */
export class Graph {
  readonly nodes = new Map<string, WorkflowNode>();
  readonly edges: GraphEdge[] = [];
  readonly out = new Map<string, GraphEdge[]>();
  readonly inc = new Map<string, GraphEdge[]>();
  readonly forwardSucc = new Map<string, Set<string>>();
  readonly forwardPred = new Map<string, Set<string>>();
  readonly fullSucc = new Map<string, Set<string>>();
  readonly fullPred = new Map<string, Set<string>>();

  readonly wf: Workflow;

  constructor(wf: Workflow) {
    this.wf = wf;
    for (const n of wf.nodes) {
      this.nodes.set(n.id, n);
      this.out.set(n.id, []);
      this.inc.set(n.id, []);
      for (const m of [this.forwardSucc, this.forwardPred, this.fullSucc, this.fullPred]) m.set(n.id, new Set());
    }
    for (const raw of wf.edges) {
      const { node, port } = parseEdgeFrom(raw.from);
      const e: GraphEdge = {
        id: edgeId(raw),
        from: node,
        port,
        to: raw.to,
        loop: raw.loop,
        maxTraversals: raw.max_traversals,
        onExhausted: raw.on_exhausted,
        raw,
      };
      this.edges.push(e);
      if (!this.nodes.has(node) || !this.nodes.has(raw.to)) continue; // reported by validator
      this.out.get(node)!.push(e);
      this.inc.get(raw.to)!.push(e);
      this.link(this.fullSucc, this.fullPred, node, raw.to);
      if (!raw.loop) this.link(this.forwardSucc, this.forwardPred, node, raw.to);
      const ex = raw.on_exhausted;
      if (raw.loop && ex && ex !== 'blocked' && this.nodes.has(ex)) {
        this.link(this.forwardSucc, this.forwardPred, node, ex);
        this.link(this.fullSucc, this.fullPred, node, ex);
      }
    }
  }

  private link(succ: Map<string, Set<string>>, pred: Map<string, Set<string>>, a: string, b: string) {
    succ.get(a)!.add(b);
    pred.get(b)!.add(a);
  }

  get start(): WorkflowNode | undefined {
    return this.wf.nodes.find((n) => n.type === 'start');
  }

  node(id: string): WorkflowNode {
    const n = this.nodes.get(id);
    if (!n) throw new Error(`unknown node "${id}"`);
    return n;
  }

  outEdges(id: string, port?: string): GraphEdge[] {
    const all = this.out.get(id) ?? [];
    return port === undefined ? all : all.filter((e) => e.port === port);
  }

  inEdges(id: string): GraphEdge[] {
    return this.inc.get(id) ?? [];
  }

  /** The node whose pane and checkout `id` works in: the end of its `session: reuse:` chain, itself without one. */
  sessionRoot(id: string): string {
    return sessionRootOf(id, (x) => this.nodes.get(x));
  }

  /** The agent step whose own worktree `id` works in; null when it has none (another workspace, or an open pane). */
  worktreeOwner(id: string): string | null {
    const own = (n: WorkflowNode | undefined) => n?.type === 'agent' && n.target !== 'attach' && agentWorkspace(n) === 'worktree';
    const root = this.sessionRoot(id);
    return own(this.nodes.get(id)) && own(this.nodes.get(root)) ? root : null;
  }

  /**
   * Whether `id`, which waits for the worktree of `root`, can come before `root` ever started while `root`
   * is only reached through `id`: then neither goes on.
   */
  waitsForever(id: string, root: string): boolean {
    const start = this.start?.id;
    return !!start && this.fullReach(start, new Set([root])).has(id) && !this.fullReach(start, new Set([id])).has(root);
  }

  /** Nodes reachable from `from` (inclusive) following `adj`, never expanding through `stop` nodes. */
  reach(from: Iterable<string>, adj: Map<string, Set<string>>, stop: ReadonlySet<string> = new Set()): Set<string> {
    const seen = new Set<string>();
    const stack = [...from];
    while (stack.length) {
      const n = stack.pop()!;
      if (seen.has(n)) continue;
      seen.add(n);
      if (stop.has(n)) continue;
      for (const m of adj.get(n) ?? []) if (!seen.has(m)) stack.push(m);
    }
    return seen;
  }

  forwardReach(from: string | Iterable<string>, stop?: ReadonlySet<string>): Set<string> {
    return this.reach(typeof from === 'string' ? [from] : from, this.forwardSucc, stop);
  }

  fullReach(from: string | Iterable<string>, stop?: ReadonlySet<string>): Set<string> {
    return this.reach(typeof from === 'string' ? [from] : from, this.fullSucc, stop);
  }

  /** Kahn topological sort of the forward graph. Returns null order + cycle members if it is not a DAG. */
  forwardTopo(): { order: string[]; cyclic: string[] } {
    const indeg = new Map<string, number>();
    for (const id of this.nodes.keys()) indeg.set(id, this.forwardPred.get(id)!.size);
    const queue = [...this.nodes.keys()].filter((id) => indeg.get(id) === 0);
    const order: string[] = [];
    while (queue.length) {
      const n = queue.shift()!;
      order.push(n);
      for (const m of this.forwardSucc.get(n)!) {
        const d = indeg.get(m)! - 1;
        indeg.set(m, d);
        if (d === 0) queue.push(m);
      }
    }
    const cyclic = [...this.nodes.keys()].filter((id) => !order.includes(id));
    return { order, cyclic };
  }

  /** Longest-path rank from start on the forward DAG (used for stage batching and auto-layout). */
  ranks(): Map<string, number> {
    const { order } = this.forwardTopo();
    const rank = new Map<string, number>();
    for (const n of order) {
      let r = 0;
      for (const p of this.forwardPred.get(n)!) r = Math.max(r, (rank.get(p) ?? 0) + 1);
      rank.set(n, r);
    }
    return rank;
  }

  /** Dominator sets over the full graph from `start` (node d dominates n if every path start→n visits d). */
  dominators(): Map<string, Set<string>> {
    const start = this.start?.id;
    const all = [...this.nodes.keys()];
    const dom = new Map<string, Set<string>>();
    const reachable = start ? this.fullReach(start) : new Set<string>();
    for (const n of all) dom.set(n, n === start ? new Set([n]) : new Set(reachable));
    let changed = true;
    while (changed) {
      changed = false;
      for (const n of all) {
        if (n === start || !reachable.has(n)) continue;
        let next: Set<string> | undefined;
        for (const p of this.fullPred.get(n)!) {
          if (!reachable.has(p)) continue;
          const dp = dom.get(p)!;
          next = next ? new Set([...next].filter((x: string) => dp.has(x))) : new Set(dp);
        }
        next ??= new Set<string>();
        next.add(n);
        const cur = dom.get(n)!;
        if (next.size !== cur.size || [...next].some((x) => !cur.has(x))) {
          dom.set(n, next);
          changed = true;
        }
      }
    }
    return dom;
  }

  /** R(v): nodes reachable from v along forward edges (ARCHITECTURE §3.2). */
  invalidationSet(v: string): Set<string> {
    return this.forwardReach(v);
  }

  /**
   * Dispatcher branches of a `dispatched` join: per dispatcher port, the nodes reachable from that
   * port's targets (forward) that can still reach the join, excluding the join itself.
   */
  dispatchBranches(joinId: string, dispatcher: string): Map<string, Set<string>> {
    const toJoin = this.reach([joinId], this.forwardPred);
    const branches = new Map<string, Set<string>>();
    const ports = new Set(this.outEdges(dispatcher).filter((e) => !e.loop).map((e) => e.port));
    for (const p of ports) {
      const targets = this.outEdges(dispatcher, p).filter((e) => !e.loop).map((e) => e.to);
      const b = new Set([...this.forwardReach(targets, new Set([joinId]))].filter((x) => x !== joinId && toJoin.has(x)));
      if (b.size) branches.set(p, b);
    }
    return branches;
  }

  /**
   * Nodes a token fired on `nodeId.port` can be delivered to: ordinary targets of its non-loop edges,
   * the `on_exhausted` target of each of its loop edges, and (with `loops`) the loop targets themselves.
   */
  portDestinations(nodeId: string, port: string, loops: boolean): string[] {
    const out = new Set<string>();
    for (const e of this.outEdges(nodeId, port)) {
      if (!e.loop || loops) out.add(e.to);
      if (e.loop && e.onExhausted && e.onExhausted !== 'blocked' && this.nodes.has(e.onExhausted)) out.add(e.onExhausted);
    }
    return [...out];
  }

  /**
   * Can a token fired on `nodeId.port` reach a `role: "land"` shell?
   * - `loops`: follow loop edges (from the port and downstream); otherwise forward edges + exhaustion routes only.
   * - `stopAtGates`: do not pass through another gate (a gate decides again before landing).
   */
  portReachesLand(nodeId: string, port: string, opts: { loops: boolean; stopAtGates: boolean }): boolean {
    const gates = new Set(opts.stopAtGates ? [...this.nodes.values()].filter((n) => n.type === 'gate').map((n) => n.id) : []);
    const seeds = this.portDestinations(nodeId, port, opts.loops);
    const seen = opts.loops ? this.fullReach(seeds, gates) : this.forwardReach(seeds, gates);
    return [...seen].some((id) => {
      const n = this.nodes.get(id);
      return !gates.has(id) && n?.type === 'shell' && n.role === 'land';
    });
  }

  /**
   * The bounded discussion loop of this workflow, if it has one (`discuss` and graphs of that shape): a
   * replier whose loop edge runs out into the same node its `agree` verdict goes to. `opener` starts each
   * exchange, `replier` completes it, `conclusion` runs when the discussion ends either way.
   */
  discussion(): { opener: string; replier: string; conclusion: string } | null {
    return this.discussions()[0] ?? null;
  }

  /** All of them, where a graph of somebody's own has several. */
  discussions(): { opener: string; replier: string; conclusion: string }[] {
    return this.edges.flatMap((e) => {
      if (!e.loop || !e.onExhausted || this.nodes.get(e.from)?.type !== 'agent') return [];
      if (!this.outEdges(e.from, 'agree').some((x) => !x.loop && x.to === e.onExhausted)) return [];
      return [{ opener: e.to, replier: e.from, conclusion: e.onExhausted }];
    });
  }

  /**
   * Gate choices from which a `role: "land"` shell is reachable without passing another gate, including
   * through the choice's own exhausted loop (engine-enforced 2-step confirm + pinned WF_APPROVED_SHA;
   * SPEC §2.3 gate rule).
   */
  landingChoices(gate: GateNode): string[] {
    return gateChoices(gate)
      .map((c) => c.id)
      .filter((c) => this.portReachesLand(gate.id, c, { loops: true, stopAtGates: true }));
  }
}
