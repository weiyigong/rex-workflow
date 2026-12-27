/**
 * What the graph views draw: nodes, edges and the selection, without a run or a workflow document behind
 * them. The live monitor builds it from a run snapshot, the editor from its document; layout, cells and
 * sprites read nothing else. Everything that shapes the layout (titles, kinds, priorities, label widths)
 * is fixed by the workflow: a status, a badge or a count never moves a box or a line.
 */
import type { DeliveryKind, NodeView, RunSnapshot } from '../schema/ipc.ts';
import type { Diagnostic } from '../schema/validate.ts';
import { FAILURE_PORT, type NodeType } from '../schema/workflow.ts';
import { fit, textWidth } from './buffer.ts';

export type BadgeTone = 'working' | 'quiet' | 'needs' | 'gate' | 'queued' | 'dim' | 'ok' | 'error';

/** How a node is doing. */
export interface GraphBadge {
  icon: string;
  text: string;
  tone: BadgeTone;
  /** The same in at most seven columns, for a box too narrow for `text`. */
  short?: string;
  /** It waits for the user. */
  calls?: boolean;
  /** Iteration, from the second on. */
  times?: number;
  /** How long a node at work has been at it. */
  elapsed?: string;
}

export type EndOutcome = 'completed' | 'stopped' | 'failed';

export interface GraphNode {
  id: string;
  kind: NodeType;
  title: string;
  /** What it runs, shown while it has no badge. */
  subtitle: string | null;
  provider: string | null;
  badge: GraphBadge | null;
  /** Not part of the action (yet): drawn dimmed. */
  muted: boolean;
  diagnostics: Pick<Diagnostic, 'level' | 'message'>[];
  /** End nodes: how the run ends there. */
  outcome: EndOutcome | null;
  /** The pane it runs in, if any. */
  block: string | null;
  /** `x`/`y`: legacy manual position. `order`: its place among the reordered nodes of its column. */
  ui: { x?: number; y?: number; order?: number } | null;
}

/** `failure`: leaves on the port a node type fails with. `exhausted`: taken when a loop has run out. */
export type GraphEdgeKind = 'forward' | 'failure' | 'exhausted' | 'loop';

export interface GraphEdge {
  id: string;
  from: string;
  port: string;
  to: string;
  kind: GraphEdgeKind;
  /** Place of its port among the ports its node declares: the first is the expected way on. */
  priority: number;
  /** Shown on the line; null when it would say nothing. */
  label: string | null;
  /** The label names the only way forward (its alternatives are loops, which say so): the first to go when space is short. */
  labelOptional: boolean;
  counter: { count: number; max: number | null } | null;
}

export interface GraphViewModel {
  nodes: GraphNode[];
  edges: GraphEdge[];
  selection: string | null;
}

/** Suffix of the id of a loop's `on_exhausted` route, drawn as an edge of its own. */
const EXHAUSTED = '~exhausted';

/** The workflow edge a drawn edge stands for (a loop's exhaustion route belongs to the loop). */
export const workflowEdgeId = (id: string): string => (id.endsWith(EXHAUSTED) ? id.slice(0, -EXHAUSTED.length) : id);

/** The drawn edge a delivery travels. */
export const drawnEdgeId = (edgeId: string, kind: DeliveryKind): string => (kind === 'exhausted' ? edgeId + EXHAUSTED : edgeId);

export const MAX_EDGE_LABEL = 24;

/** `another_round` → `Another round`. */
export function humanize(port: string): string {
  const s = port.replace(/_+/g, ' ').trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** A workflow edge as both sources know it. */
export interface EdgeSource {
  id: string;
  from: string;
  port: string;
  to: string;
  loop: boolean;
  max: number | null;
  count: number;
  on_exhausted: string | null;
  label?: string | null;
  /** See GraphEdge.priority; absent from a daemon that does not send it. */
  priority?: number;
}

/** Loops of one node that give up after the same count, for the same node, leave it as one line. */
const exhaustedPort = (e: EdgeSource) => `after ${e.max ?? '?'}>${e.on_exhausted}`;

/** The drawn edges of a workflow: its own, then the `on_exhausted` routes of its loops. */
export function graphEdges(edges: readonly EdgeSource[], kindOf: (node: string) => string | undefined): GraphEdge[] {
  const ports = new Map<string, string[]>();
  const forward = new Map<string, Set<string>>();
  const exhausts = (e: EdgeSource) => e.loop && !!e.on_exhausted && e.on_exhausted !== 'blocked';
  for (const e of edges) {
    const list = ports.get(e.from) ?? [];
    if (!list.includes(e.port)) list.push(e.port);
    ports.set(e.from, list);
    const ways = forward.get(e.from) ?? new Set();
    if (!e.loop) ways.add(e.port);
    if (exhausts(e)) ways.add(exhaustedPort(e));
    forward.set(e.from, ways);
  }
  const named = new Set<string>();
  const out: GraphEdge[] = [];
  const exhausted: GraphEdge[] = [];
  for (const e of edges) {
    // The editor opens files that are not valid (yet): a label may be anything there.
    const own = typeof e.label === 'string' ? e.label.replace(/\s+/g, ' ').trim() : '';
    const source = `${e.from}.${e.port}`;
    let label = own || null;
    // Lines of one output say its name once; an output with no alternative needs none.
    if (!label && (e.loop || (ports.get(e.from)!.length > 1 && !named.has(source)))) label = humanize(e.port);
    if (!e.loop) named.add(source);
    const priority = e.priority ?? ports.get(e.from)!.indexOf(e.port);
    out.push({
      id: e.id,
      from: e.from,
      port: e.port,
      to: e.to,
      kind: e.loop ? 'loop' : e.port === FAILURE_PORT[kindOf(e.from) as NodeType] ? 'failure' : 'forward',
      priority,
      label: label && fit(label, MAX_EDGE_LABEL),
      labelOptional: !own && !e.loop && forward.get(e.from)!.size === 1,
      counter: e.loop ? { count: e.count, max: e.max } : null,
    });
    if (exhausts(e)) {
      const port = exhaustedPort(e);
      const said = exhausted.some((x) => x.from === e.from && x.port === port);
      exhausted.push({ id: e.id + EXHAUSTED, from: e.from, port, to: e.on_exhausted!, kind: 'exhausted', priority, label: said ? null : `After ${e.max ?? '?'}`, labelOptional: false, counter: null });
    }
  }
  return [...out, ...exhausted];
}

/** The text of an edge's label, a space inside each end; a count keeps the width of its maximum. */
export function edgeText(e: GraphEdge): string | null {
  if (e.label === null) return null;
  if (!e.counter) return ` ${e.label} `;
  const { count, max } = e.counter;
  return ` ↺ ${e.label} · ${String(count).padStart(String(max ?? '').length)}/${max ?? '∞'} `;
}

/** The longest wording of a badge that fits `w` columns, cut when none does. */
export function badgeText(b: GraphBadge, w: number): string {
  const times = b.times ? ` ×${b.times}` : '';
  const full = `${b.icon} ${b.text}`;
  const short = `${b.icon} ${b.short ?? b.text}`;
  const timed = b.elapsed ? [`${full} ${b.elapsed}${times}`, `${b.icon} ${b.elapsed}${times}`, `${b.icon} ${b.elapsed}`] : [];
  return [...timed, full + times, short + times, full].find((s) => textWidth(s) <= w) ?? fit(short, w);
}

/** What a node's badge is told from. */
export type RunState = Pick<NodeView, 'type' | 'status' | 'iter' | 'finished_at'>;

/** The badge of a run's node. */
export function runBadge(n: RunState): GraphBadge {
  const badge = statusBadge(n);
  return n.iter > 1 ? { ...badge, times: n.iter } : badge;
}

function statusBadge(n: RunState): GraphBadge {
  const s = n.status;
  switch (s) {
    case 'needs you':
      return { icon: '⚠', text: s, short: 'you', tone: 'needs', calls: true };
    case 'waiting on you':
      return { icon: '◆', text: 'your call', short: 'decide', tone: 'gate', calls: true };
    case 'quiet':
      return { icon: '◌', text: s, tone: 'quiet' };
    case 'working':
      return { icon: '●', text: s, tone: 'working' };
    case 'queued':
      return { icon: '…', text: s, tone: 'queued' };
    case 'not reached':
      return { icon: '·', text: s, short: 'not yet', tone: 'dim' };
    case 'error':
    case 'fail':
      return { icon: '✗', text: s, tone: 'error' };
    case 'cancelled':
      return { icon: '⊘', text: s, short: 'cancel', tone: 'dim' };
    case 'superseded':
      return { icon: '↷', text: s, short: 'skipped', tone: 'dim' };
  }
  if (awaitsSignal(n)) return { icon: '◷', text: s, tone: 'working' };
  if (n.type === 'wait' && s === 'timeout') return { icon: '◷', text: s, tone: 'quiet' };
  if (s === 'idle' && n.iter) return { icon: '○', text: s, tone: 'working' };
  return { icon: '✓', text: s, tone: 'ok' }; // done, with its verdicts
}

/** Is its iteration under way? The status of one that is over names its verdicts, and a port may be called `working` too. */
export const atWork = (n: Pick<NodeView, 'status' | 'finished_at'>): boolean => n.status === 'working' && !n.finished_at;

/** Is it waiting for a signal now? Nothing of the run is at work there, and nobody has to do anything in it. */
export const awaitsSignal = (n: Pick<NodeView, 'type' | 'status' | 'finished_at'>): boolean => n.type === 'wait' && n.status === 'waiting' && !n.finished_at;

function timeLeft({ deadline }: NonNullable<NodeView['wait']>, now: number): string {
  if (!deadline) return 'no time limit';
  return Date.parse(deadline) > now ? `${duration({ started_at: new Date(now).toISOString(), finished_at: deadline }, now)} left` : 'its time is up';
}

/** Does `waitText` have room for the whole name of the signal in `w` columns? */
export function signalFits(n: Pick<NodeView, 'wait'>, now: number, w: number): boolean {
  const { wait } = n;
  // Where there is no limit, those words may be cut, but to more than a `…` right after the name.
  return !wait || textWidth(wait.signal) + (wait.deadline ? textWidth(` · ${timeLeft(wait, now)}`) : 2) <= w;
}

/**
 * What a waiting step waits for, and for how much longer; null for any other step. In fewer columns (`w`) than
 * that takes, the words before the signal go first, then the end of its name: never the time that is left.
 */
export function waitText(n: Pick<NodeView, 'wait'>, now: number, w = Infinity): string | null {
  const { wait } = n;
  if (!wait) return null;
  const left = timeLeft(wait, now);
  const full = `for signal ${wait.signal} · ${left}`;
  if (textWidth(full) <= w) return full;
  if (!wait.deadline) return fit(`${wait.signal} · ${left}`, w);
  const room = w - textWidth(` · ${left}`);
  return room > 0 ? `${fit(wait.signal, room)} · ${left}` : fit(left, w);
}

/**
 * `cmd` in lines of `w` columns that a shell still reads as one command, to be copied from a screen. A word that
 * is longer than a line goes on at the very start of the next one, after a `\` with no space before it.
 */
export function commandLines(cmd: string, w: number): string[] {
  const out: string[] = [];
  const room = Math.max(1, w - 1);
  let line = '';
  for (const word of cmd.split(' ')) {
    if (line && textWidth(line) + 1 + textWidth(word) + 2 > w) {
      out.push(`${line} \\`);
      line = word;
    } else line = line ? `${line} ${word}` : word;
    // Only ever a word alone on its line is too long. Room is left for what ends the line.
    for (; textWidth(line) + 2 > w && line.length > room; line = line.slice(room)) out.push(`${line.slice(0, room)}\\`);
  }
  return [...out, line];
}

/** Time from start to finish (or now), as "12s", "3m05s", "1h02m". */
export function duration(n: Pick<NodeView, 'started_at' | 'finished_at'>, now: number): string {
  if (!n.started_at) return '–';
  const ms = (n.finished_at ? Date.parse(n.finished_at) : now) - Date.parse(n.started_at);
  if (!Number.isFinite(ms)) return '–';
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`;
  if (seconds >= 172_800) return `${Math.floor(seconds / 86_400)}d${String(Math.floor(seconds / 3600) % 24).padStart(2, '0')}h`; // a signal may take weeks
  return `${Math.floor(seconds / 3600)}h${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}m`;
}

/** The live monitor's graph. `now`: nodes at work, and those that wait for a signal, say for how long. */
export function graphOfRun(snap: Pick<RunSnapshot, 'nodes' | 'edges'>, selection: string | null = null, now?: number): GraphViewModel {
  const kinds = new Map(snap.nodes.map((n) => [n.id, n.type]));
  return {
    nodes: snap.nodes.map((n) => ({
      id: n.id,
      kind: n.type as NodeType,
      title: n.label,
      subtitle: null,
      provider: n.provider ?? null,
      badge: now !== undefined && (atWork(n) || awaitsSignal(n)) && n.started_at ? { ...runBadge(n), elapsed: duration(n, now) } : runBadge(n),
      muted: n.status === 'not reached',
      diagnostics: [],
      outcome: n.outcome ?? null,
      block: n.block_id ?? null,
      ui: n.ui ?? null,
    })),
    edges: graphEdges(snap.edges.map((e) => ({ ...e, count: e.traversals })), (id) => kinds.get(id)),
    selection,
  };
}
