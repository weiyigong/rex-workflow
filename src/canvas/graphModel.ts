/**
 * What the graph views draw: nodes, edges and the selection, without a run or a workflow document behind
 * them. The live monitor builds it from a run snapshot, the editor from its document; layout, cells and
 * sprites read nothing else. Everything that shapes the layout (titles, kinds, priorities, label widths)
 * is fixed by the workflow: a status, a badge or a count never moves a box or a line.
 */
import { needsAttention } from '../schema/attention.ts';
import type { DeliveryKind, EdgeDelivery, NodeView, RunSnapshot } from '../schema/ipc.ts';
import type { Diagnostic } from '../schema/validate.ts';
import { FAILURE_PORT, type NodeType } from '../schema/workflow.ts';
import { fit, graphemes, textWidth } from './buffer.ts';

export type BadgeTone = 'working' | 'quiet' | 'needs' | 'gate' | 'queued' | 'dim' | 'muted' | 'ok' | 'error';

/** How a node is doing. */
export interface GraphBadge {
  icon: string;
  text: string;
  tone: BadgeTone;
  /** It waits for the user. */
  calls?: boolean;
}

/**
 * A card's second line: how the step is doing, in words and one tone. Only what is under way or wants someone
 * has a strong one (`alert`); a step that is through is quiet.
 */
export interface CardState {
  text: string;
  tone: 'ok' | 'muted' | 'working' | 'needs' | 'error';
  alert: 'working' | 'needs' | 'error' | null;
  /** `done`: finished, and the run went on along its way. `turned`: finished, but it went another way. */
  phase: 'done' | 'turned' | 'active';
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
  /** In a run, what its card says; null for a step that is not reached (in this round). */
  state?: CardState | null;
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

/** Where a run is, for what a calm view shows of its routes. */
export interface RunTrace {
  /** Drawn edges of the last transition: one step may send several on at once. */
  latest: ReadonlySet<string>;
  /** Loops gone back over in this pass: they stay until the run goes on past the step that sent it back. */
  history: ReadonlySet<string>;
  /** Drawn edges that the run ever went along, as far as it is known. */
  travelled?: ReadonlySet<string>;
  ended: boolean;
}

export interface GraphViewModel {
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** The step the user picked. */
  selection: string | null;
  /** The keyboard is in the Inspector: the selected step is not raised, as only one place ever is. */
  aside?: boolean;
  /** The step the run is at, which a view without a selection keeps in sight. */
  follow?: string | null;
  /** Absent for a workflow that is being edited. */
  run?: RunTrace;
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

/** What a node's badge is told from. */
export type RunState = Pick<NodeView, 'type' | 'status' | 'iter' | 'finished_at' | 'holds' | 'outcome'>;

/** How a list marks a step that is over but did not take the run on along its way. */
const TURNED: Record<string, string> = { escalated: '→', 'sent back': '↺' };

/** The badge of a run's node. `state`: what its card says, where the deliveries are known. Both tell the same. */
export function runBadge(n: RunState, state?: CardState | null): GraphBadge {
  const b = statusBadge(n);
  if (n.type === 'end') return b; // it says itself how the run went
  if (state?.phase !== 'turned' || (b.tone !== 'ok' && b.tone !== 'error')) return b;
  return b.tone === 'error' ? { ...b, tone: 'dim' } : { icon: TURNED[state.text] ?? '⊘', text: state.text, tone: 'dim' };
}

function statusBadge(n: RunState): GraphBadge {
  const s = n.status;
  switch (s) {
    case 'needs you':
      return { icon: '⚠', text: s, tone: n.holds?.length ? 'error' : 'needs', calls: true };
    case 'waiting on you':
      return { icon: '◆', text: 'your call', tone: 'gate', calls: true };
    case 'quiet':
      return { icon: '◌', text: s, tone: 'quiet' };
    case 'working':
      return { icon: '●', text: s, tone: 'working' };
    case 'queued':
      return { icon: '…', text: s, tone: 'queued' };
    case 'not reached':
      return { icon: '·', text: s, tone: 'dim' };
    case 'error':
    case 'fail':
      return { icon: '✗', text: s, tone: 'error' };
    case 'cancelled':
      return { icon: '⊘', text: s, tone: 'dim' };
    case 'superseded':
      return { icon: '↷', text: s, tone: 'dim' };
  }
  if (awaitsSignal(n)) return { icon: '◷', text: s, tone: 'queued' }; // nothing works there, and nobody has to
  if (n.type === 'wait' && s === 'timeout') return { icon: '◷', text: s, tone: 'queued' }; // over: what comes next is its other way's
  if (s === 'idle' && n.iter) return { icon: '○', text: s, tone: 'working' };
  // An end that the run got to: only one that completes it is a success.
  if (n.type === 'end' && n.outcome === 'stopped') return { icon: '⊘', text: 'stopped', tone: 'muted' };
  if (n.type === 'end' && n.outcome === 'failed') return { icon: '✗', text: 'failed', tone: 'error' };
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
 * is longer than a line goes on at the very start of the next one, after a `\` with no space before it. What is
 * in single quotes stays in one piece, however long: in there a `\` and the end of a line are text.
 */
export function commandLines(cmd: string, w: number): string[] {
  const out: string[] = [];
  /** As much of `s` as goes into `room` columns, but no less than one piece of it. */
  const start = (s: string, room: number) => {
    let [n, cells] = [0, 0];
    for (const g of (s.match(/'[^']*'|[^']+|'/g) ?? []).flatMap((x) => (/^'.*'$/s.test(x) && x.length > 1 ? [x] : graphemes(x)))) {
      const c = textWidth(g);
      if (n && cells + c > room) break;
      n += g.length;
      cells += c;
    }
    return n;
  };
  let line = '';
  const words = cmd.match(/(?:'[^']*'|[^ ])+/g) ?? [];
  words.forEach((word, i) => {
    // What ends a line that another word follows: ` \`.
    const more = i < words.length - 1 ? 2 : 0;
    if (line && textWidth(line) + 1 + textWidth(word) + more > w) {
      out.push(`${line} \\`);
      line = word;
    } else line = line ? `${line} ${word}` : word;
    // Only ever a word alone on its line is too long. Inside a word the line ends with a `\` alone.
    while (textWidth(line) + more > w) {
      let n = start(line, w - 1);
      if (n >= line.length) n = start(line, w - 2);
      if (n >= line.length) break;
      out.push(`${line.slice(0, n)}\\`);
      line = line.slice(n);
    }
  });
  return [...out, line];
}

const [SECOND, MINUTE, HOUR, DAY] = [1000, 60_000, 3_600_000, 86_400_000];
/** From here on a time is told in days and hours: a signal may take weeks. */
const IN_DAYS = 2 * DAY;

/** Milliseconds from `start` to `end`, never fewer than 0. Null when one of them is not known. */
export function elapsedMs(start: string | null | undefined, end: number): number | null {
  const ms = start ? end - Date.parse(start) : NaN;
  return Number.isFinite(ms) ? Math.max(0, ms) : null;
}

/** Time from start to finish (or now), as "12s", "3m05s", "1h02m". */
export function duration(n: Pick<NodeView, 'started_at' | 'finished_at'>, now: number): string {
  const ms = elapsedMs(n.started_at, n.finished_at ? Date.parse(n.finished_at) : now);
  if (ms === null) return '–';
  const two = (x: number) => String(x).padStart(2, '0');
  if (ms < MINUTE) return `${Math.floor(ms / SECOND)}s`;
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)}m${two(Math.floor(ms / SECOND) % 60)}s`;
  if (ms >= IN_DAYS) return `${Math.floor(ms / DAY)}d${two(Math.floor(ms / HOUR) % 24)}h`;
  return `${Math.floor(ms / HOUR)}h${two(Math.floor(ms / MINUTE) % 60)}m`;
}

/** A wait of `ms`, to the minute: "<1m", "4m", "1h 2m", "2d 3h". */
export function waitAge(ms: number): string {
  if (ms < MINUTE) return '<1m';
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)}m`;
  if (ms >= IN_DAYS) return `${Math.floor(ms / DAY)}d ${Math.floor(ms / HOUR) % 24}h`;
  return `${Math.floor(ms / HOUR)}h ${Math.floor(ms / MINUTE) % 60}m`;
}

/** Milliseconds until `waitAge` says something else. */
export function waitAgeHolds(ms: number): number {
  const step = ms >= IN_DAYS ? HOUR : MINUTE;
  return step - (ms % step);
}

/** The same of `duration`, which has seconds in the first hour. */
export const durationHolds = (ms: number): number => (ms < HOUR ? SECOND : waitAgeHolds(ms));

type RunShape = Pick<RunSnapshot, 'nodes' | 'edges'> & Partial<Pick<RunSnapshot, 'transitions' | 'state'>>;

/** Every delivery that a snapshot tells of: the latest ones, and those that activated a node. */
function deliveriesOf(snap: RunShape): EdgeDelivery[] {
  const flat = (list: readonly EdgeDelivery[]): EdgeDelivery[] => list.flatMap((a) => [a, ...flat(a.via ?? [])]);
  return [...(snap.transitions ?? []), ...flat(snap.nodes.flatMap((n) => n.arrivals ?? []))];
}

/** What the card of `n` says. `sent`: the deliveries of its latest iteration. `stops`: one that ends the run short. */
function cardState(n: NodeView, sent: readonly { kind: DeliveryKind; stops: boolean }[], now?: number): CardState | null {
  const active = (text: string, alert: NonNullable<CardState['alert']>): CardState => ({ text, tone: alert, alert, phase: 'active' });
  const quiet = (text: string, phase: CardState['phase'], ok = false): CardState => ({ text: ok ? `✓ ${text}` : text, tone: ok ? 'ok' : 'muted', alert: null, phase });
  const time = now === undefined || !n.started_at ? '' : duration(n, now);
  const tries = n.iter > 1 ? ` · try ${n.iter}` : '';
  if (n.holds?.length) return active('on hold', 'error');
  // To the minute, as a card has no room for more; the last one counts its seconds.
  if (awaitsSignal(n)) return quiet(`◷ ${n.wait && now !== undefined ? timeLeft(n.wait, now).replace(/(\d+m)\d\ds /, '$1 ') : 'waiting'}`, 'active');
  if (atWork(n)) return active(`● ${time || 'working'}${tries}`, 'working');
  if (!n.finished_at) {
    switch (n.status) {
      case 'waiting on you':
      case 'needs you':
        return active('needs you', 'needs');
      case 'quiet':
        return active('gone quiet', 'needs');
      case 'idle':
        return n.iter && n.started_at ? active('● idle', 'working') : null;
      case 'queued':
        return quiet('queued', 'active');
    }
  }
  switch (n.status) {
    case 'not reached':
    case 'idle': // a loop went back past it: it runs again when the run gets here
    case 'queued':
      return null;
    case 'needs you':
    case 'waiting on you':
      return active('needs you', 'needs');
    case 'cancelled':
      return quiet('cancelled', 'turned');
    case 'superseded':
      return quiet('skipped', 'turned');
  }
  if (n.type === 'end' && n.outcome === 'stopped') return quiet('stopped', 'turned');
  if (n.type === 'end' && n.outcome === 'failed') return { text: 'failed', tone: 'error', alert: 'error', phase: 'turned' };
  const failed = n.status === 'error' || n.status === 'fail' || n.status === FAILURE_PORT[n.type as NodeType];
  const words = n.status === 'timeout' ? 'timed out' : 'failed';
  if (sent.some((d) => d.kind === 'exhausted')) return quiet('escalated', 'turned');
  if (sent.some((d) => d.kind === 'loop')) return quiet(failed ? words : 'sent back', 'turned');
  // A failure with a way on is that way's to deal with; one with none is where the run stands.
  if (failed) return sent.length ? quiet(words, 'turned') : active(words, 'error');
  if (n.type === 'shell' && n.detail?.startsWith('skipped')) return quiet('skipped', 'done');
  // It is over, but nothing of the way was gone with it.
  if (sent.some((d) => d.stops)) return quiet(n.type === 'gate' ? n.status.replace(/_/g, ' ') : 'stopped', 'turned');
  return quiet(n.type === 'gate' ? n.status.replace(/_/g, ' ') : time || 'done', 'done', true);
}

/** Where a delivery goes. */
const targetOf = (e: RunShape['edges'][number], kind: DeliveryKind): string => (kind === 'exhausted' ? (e.on_exhausted ?? e.to) : e.to);

/** What the card of each step says, by its id: the one account of a run that every view of it shares. */
export function statesOf(snap: RunShape, now?: number): Map<string, CardState | null> {
  const edges = new Map(snap.edges.map((e) => [e.id, e]));
  const short = new Set(snap.nodes.filter((n) => n.type === 'end' && n.outcome && n.outcome !== 'completed').map((n) => n.id));
  const sent = Map.groupBy(deliveriesOf(snap).flatMap((d) => {
    const e = edges.get(d.edgeId);
    return e ? [{ at: `${e.from}:${d.fromIteration}`, kind: d.kind, stops: short.has(targetOf(e, d.kind)) }] : [];
  }), (d) => d.at);
  return new Map(snap.nodes.map((n) => [n.id, cardState(n, sent.get(`${n.id}:${n.iter}`) ?? [], now)]));
}

/** How far each step is from the start, going only forward. */
function depthsOf(snap: RunShape): Map<string, number> {
  const depth = new Map(snap.nodes.map((n) => [n.id, 0]));
  const on = snap.edges.flatMap((e) => (!e.loop ? [[e.from, e.to] as const] : e.on_exhausted && depth.has(e.on_exhausted) ? [[e.from, e.on_exhausted] as const] : []));
  // A way on that leads back would raise it for ever.
  for (let i = 0, more = true; more && i < snap.nodes.length; i++) {
    more = false;
    for (const [from, to] of on) if (depth.get(to)! <= (depth.get(from) ?? 0)) {
      depth.set(to, depth.get(from)! + 1);
      more = true;
    }
  }
  return depth;
}

/** Where the run is: its last transition, and the loops it took before that in this pass. A join only hands on what came before. */
function traceOf(snap: RunShape): RunTrace {
  const kinds = new Map(snap.nodes.map((n) => [n.id, n.type]));
  const edges = new Map(snap.edges.map((e) => [e.id, e]));
  const all = (snap.transitions ?? []).filter((t) => edges.has(t.edgeId));
  // A step that is done early waits at the join: that is no transition of the run yet.
  const seen = all.filter((t) => kinds.get(edges.get(t.edgeId)!.to) !== 'join');
  const last = seen.at(-1);
  const from = last && edges.get(last.edgeId)!.from;
  const latest = seen.filter((t) => edges.get(t.edgeId)!.from === from && t.fromIteration === last!.fromIteration && t.generation === last!.generation);
  const depth = depthsOf(snap);
  const history = new Map<string, string>();
  for (const t of all) {
    const e = edges.get(t.edgeId)!;
    // The run went on from there, or from further on: what led back before it is over.
    for (const [id, source] of history) if ((source === e.from && t.kind === 'forward') || depth.get(e.from)! > depth.get(source)!) history.delete(id);
    if (t.kind === 'loop' || (t.kind === 'exhausted' && e.traversals)) history.set(t.edgeId, e.from);
  }
  return {
    latest: new Set(latest.map((t) => drawnEdgeId(t.edgeId, t.kind))),
    history: new Set(history.keys()),
    travelled: new Set([...snap.edges.filter((e) => e.loop && e.traversals).map((e) => e.id), ...deliveriesOf(snap).map((d) => drawnEdgeId(d.edgeId, d.kind))]),
    ended: snap.state === 'ended',
  };
}

/**
 * The step a run is at: what wants someone first, then what works, then the last one that was reached. Where that is
 * an end that stops the run short, the step that sent it there: the graph says it at that one.
 */
export function followOf(snap: Pick<RunSnapshot, 'nodes'> & Partial<Pick<RunSnapshot, 'edges' | 'transitions'>>): string | null {
  const at = (f: (n: NodeView) => boolean) => snap.nodes.find(f);
  const reached = snap.nodes.filter((n) => n.started_at && n.type !== 'start').sort((a, b) => Date.parse(a.started_at!) - Date.parse(b.started_at!)).at(-1);
  const is = at((n) => n.status === 'waiting on you') ?? at(needsAttention) ?? at((n) => atWork(n)) ?? at((n) => awaitsSignal(n)) ?? reached ?? snap.nodes[0];
  if (is?.type !== 'end' || !is.outcome || is.outcome === 'completed') return is?.id ?? null;
  const edges = new Map((snap.edges ?? []).map((e) => [e.id, e]));
  const into = [...(is.arrivals ?? []), ...(snap.transitions ?? [])].filter((d) => edges.has(d.edgeId) && targetOf(edges.get(d.edgeId)!, d.kind) === is.id).at(-1);
  return into ? edges.get(into.edgeId)!.from : is.id;
}

/** The live monitor's graph. `now`: nodes at work, and those that wait for a signal, say for how long. */
export function graphOfRun(snap: RunShape, selection: string | null = null, now?: number, follow: string | null = null): GraphViewModel {
  const kinds = new Map(snap.nodes.map((n) => [n.id, n.type]));
  const run = traceOf(snap);
  const states = statesOf(snap, now);
  return {
    nodes: snap.nodes.map((n) => ({
      id: n.id,
      kind: n.type as NodeType,
      title: n.label,
      subtitle: null,
      provider: n.provider ?? null,
      badge: runBadge(n, states.get(n.id)),
      state: states.get(n.id) ?? null,
      muted: n.status === 'not reached',
      diagnostics: [],
      outcome: n.outcome ?? null,
      block: n.block_id ?? null,
      ui: n.ui ?? null,
    })),
    edges: graphEdges(snap.edges.map((e) => ({ ...e, count: e.traversals })), (id) => kinds.get(id)),
    selection,
    follow,
    run,
  };
}
