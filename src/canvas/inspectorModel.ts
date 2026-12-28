/**
 * What the Step Inspector says about one step, in rows of any width: how it is doing, why, what to do about it, its
 * files, and every route. It follows from the run's snapshot and from a few facts on disk (`RunFacts`) alone. No
 * screen, no files and no Rex in here, so every host shows the same.
 */
import { attentionReason, isQuiet } from '../schema/attention.ts';
import type { EdgeDelivery, NodeView, RunSnapshot } from '../schema/ipc.ts';
import { renderParamsOnly } from '../schema/template.ts';
import { commandText } from '../schema/shell.ts';
import { FAILURE_PORT, type NodeType } from '../schema/workflow.ts';
import { fit, wrap } from './buffer.ts';
import { stageTitle } from './calm.ts';
import { type ControlId, commonName, decisionPage } from './inspectorDecision.ts';
import type { DecisionModel } from './decisionModel.ts';
import { type CardState, atWork, awaitsSignal, commandLines, duration, humanize, waitText } from './graphModel.ts';
import { GAP, type Piece, type Row, type StepFile, fileRow, heading, pair, piece, prose } from './inspectorRows.ts';
import { ICON } from './renderer.ts';

/** A step as the workflow that the run froze has it. All of it may be missing. */
export interface StepDef {
  cmd?: string;
  argv?: string[];
  cwd?: string;
  subdir?: string;
  role?: string;
  workspace?: string;
  prompt?: string;
  show?: ('integration_diff' | { node: string; artifact?: 'output' | 'diff' | 'log' })[];
}

/** `lines`: of a diff, what it adds and removes. */
export interface FileFact {
  size: number;
  lines: { added: number; removed: number } | null;
}

/** What only the files of the run know. */
export interface RunFacts {
  step(id: string): StepDef | undefined;
  params: Record<string, string>;
  /** Null: there is no such file. */
  file(file: string): FileFact | null;
  /** The summary of a run that is over, if it has one. */
  summary: string | null;
}

export const NO_FACTS: RunFacts = { step: () => undefined, params: {}, file: () => null, summary: null };

/** What the keyboard can be on. A file goes by its path: another one that comes meanwhile moves none of them. */
export type ItemId = `file:${string}` | 'signal' | ControlId;

/** What the file viewer refused, and what it shows. */
export interface ViewerNote {
  refused: { asked: string; stays: string } | null;
  /** The file in it, and whether it has changed since it was read. */
  file: string | null;
  behind: boolean;
}

const TYPE_WORDS: Record<string, string> = { gate: 'decision', shell: 'script', wait: 'wait' };
const base = (file: string) => file.slice(file.lastIndexOf('/') + 1);
const sizeOf = (n: number) => (n < 1000 ? String(n) : n < 1e6 ? `${(n / 1000).toFixed(1)}k` : `${(n / 1e6).toFixed(1)}M`);
const tokens = (n: number) => (n < 0 ? 'n/a' : sizeOf(n));
const flat = (d: EdgeDelivery): EdgeDelivery[] => [d, ...(d.via ?? []).flatMap(flat)];
const join = (names: string[]) => (names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** How a step is doing, as the first row says it. */
export function stateWords(n: NodeView, state: CardState | null | undefined): Piece[] {
  if (awaitsSignal(n)) return [piece('waiting', 'muted')];
  if (!state) return [piece(n.status === 'queued' ? 'queued' : 'not reached', 'dim')];
  if (state.alert === 'working') return [piece(n.status === 'idle' ? 'idle' : 'working', 'working')];
  if (state.alert) return [piece(state.text, state.alert, true)];
  if (state.phase === 'done') return n.type === 'shell' && state.text === 'skipped' ? [piece('skipped', 'muted')] : [piece('✓ ', 'ok'), piece(n.type === 'gate' ? state.text.replace(/^✓ /, '') : 'done', 'muted')];
  return [piece(state.text === 'stopped' || state.text === 'cancelled' ? `⊘ ${state.text}` : state.text, 'muted')];
}

export interface InspectorInput {
  snap: RunSnapshot;
  node: NodeView;
  state: CardState | null | undefined;
  now: number;
  facts?: RunFacts;
  /** The decision of this step, while it waits for one: with its review file read. */
  decision?: DecisionModel | null;
  viewer?: ViewerNote | null;
}

export class StepInspectorModel {
  private readonly o: InspectorInput;
  private readonly facts: RunFacts;
  readonly node: NodeView;
  readonly files: StepFile[];

  constructor(o: InspectorInput) {
    this.o = o;
    this.node = o.node;
    this.facts = o.facts ?? NO_FACTS;
    this.files = this.filesOf();
  }

  /** All that there is to read of the step, and which of it `item` is. */
  pickOf(item: string | null): { files: StepFile[]; index: number } {
    const files = this.files.filter((f) => f.path !== null);
    const at = item?.startsWith('see:') ? this.o.decision?.evidence[Number(item.slice(4))]?.file : item?.startsWith('file:') ? item.slice(5) : undefined;
    return { files, index: Math.max(0, files.findIndex((f) => f.path === at)) };
  }

  rows(w: number, o: { textRows?: number; active?: boolean } = {}): Row<ItemId>[] {
    const { decision } = this.o;
    if (decision) return decisionPage(decision, w, { active: !!o.active, textRows: o.textRows ?? 0, files: this.files, notice: this.viewerRows(w), routes: this.routes(w), meta: this.meta(w), reason: this.gateReason(decision, w) });
    const n = this.node;
    return [
      ...pair([piece(fit(n.label, w), 'fg', true)], stateWords(n, this.o.state), w),
      ...this.meta(w),
      ...this.viewerRows(w),
      ...section(this.reason(w)),
      ...section(this.action(w)),
      ...section(this.usage()),
      ...section(this.fileRows(w)),
      ...section(this.routes(w)),
    ];
  }

  // --- the parts ---------------------------------------------------------------

  private meta(w: number): Row<never>[] {
    const n = this.node;
    const def = this.facts.step(n.id);
    const { now } = this.o;
    const time = n.started_at ? duration(n, now) : null;
    const left = waitText(n, now)?.split(' · ').at(-1);
    const parts = [`${ICON[n.type as NodeType] ?? '·'} ${TYPE_WORDS[n.type] ?? n.type}`, n.provider, n.slot ? `slot ${n.slot}` : def?.workspace, awaitsSignal(n) && time ? `waiting ${time}` : n.status === 'waiting on you' && time ? `waiting ${minutes(n, now)}` : time, left, n.iter > 1 ? `try ${n.iter}` : null];
    return prose(parts.filter(Boolean).join(' · '), w);
  }

  private viewerRows(w: number): Row<never>[] {
    const r = this.o.viewer?.refused;
    return r ? [GAP, ...prose(r.asked, w, 'needs', true), ...prose(r.stays, w)] : [];
  }

  private gateReason(d: DecisionModel, w: number): Row<never>[] {
    const { said, more } = d.reasons;
    return [...said.slice(0, 3).flatMap((t) => prose(t, w, 'fg', true).slice(0, 4)), ...more.flatMap((t) => prose(t, w).slice(0, 4))];
  }

  private reason(w: number): Row<never>[] {
    const n = this.node;
    const holds = n.holds ?? [];
    if (holds.length) return holds.flatMap((h) => [...prose(`${humanize(h.reason)}.`, w, 'fg', true), ...prose(h.detail.trim(), w).slice(0, 6)]);
    if (n.wait) return prose(`Waits for signal ${n.wait.signal}.`, w, 'fg', true);
    if (isQuiet(n)) return [...prose('The agent has gone quiet.', w, 'fg', true), ...prose(attentionReason(n), w).slice(0, 4)];
    const told = n.detail?.trim();
    if (told && !told.startsWith('/')) return prose(told, w, n.finished_at ? 'fg' : 'muted').slice(0, 5);
    const prompt = this.facts.step(n.id)?.prompt;
    if (n.type === 'agent' && prompt) {
      // The first words that are the same in every run. What a variable stands for is in `prompt.md`.
      const plain = prompt.split('\n').map((l) => l.trim()).filter((l) => l && !l.includes('{{')).join(' ');
      const rows = prose(plain, w);
      return plain ? [...rows.slice(0, 3), ...(rows.length > 3 ? prose('…', w) : [])] : [];
    }
    return [];
  }

  private action(w: number): Row<ItemId>[] {
    const n = this.node;
    const { wait } = n;
    const out: Row<ItemId>[] = [];
    if (wait) {
      const until = wait.deadline ? `It gives up in ${duration({ started_at: new Date(this.o.now).toISOString(), finished_at: wait.deadline }, this.o.now)} and goes on over "timeout".` : 'It has no time limit.';
      // As it stands, a row that starts further in would cut a long word in two when it is copied.
      out.push({ l: [piece('  Send it with', 'fg')], r: [piece('enter', 'fg', true)], id: 'signal' }, ...commandLines(wait.command, w).map((t): Row<never> => ({ l: [piece(t, 'fg')] })), GAP, ...prose(until, w));
    }
    const def = this.facts.step(n.id);
    if (n.type === 'shell' && def && (def.cmd !== undefined || def.argv)) {
      const told = def.argv ? commandText({ argv: def.argv.map((a) => this.filled(a)) }) : this.filled(def.cmd!);
      const rows = wrap(told.trim(), w - 4);
      out.push(heading('Command'), ...rows.slice(0, 5).map((t, i): Row<never> => ({ l: [piece(i ? '    ' : '  $ ', 'dim'), piece(i === 4 && rows.length > 5 ? fit(`${t} …`, w - 4) : t)] })));
      out.push(...wrap([def.cwd ?? 'repo', ...(def.subdir ? [def.subdir] : [])].join('/'), w - 7).map((t, i): Row<never> => ({ l: [piece(i ? '       ' : '  cwd  ', 'dim'), piece(t, 'muted')] })));
    }
    const next = this.next();
    if (next) out.push(...(out.length ? [GAP] : []), heading('Next'), ...prose(next, w));
    return out;
  }

  private filled(text: string): string {
    return renderParamsOnly(text, this.facts.params) ?? text;
  }

  private usage(): Row<never>[] {
    const { usage: u } = this.node;
    if (!u) return [];
    return [heading('Usage'), { l: [piece('  time', 'muted')], r: [piece(duration(this.node, this.o.now))] }, { l: [piece('  tokens', 'muted')], r: [piece(`in ${tokens(u.input + Math.max(0, u.cache_read) + Math.max(0, u.cache_write))} · out ${tokens(u.output)}`)] }];
  }

  // --- files -------------------------------------------------------------------

  private filesOf(): StepFile[] {
    const { decision, snap } = this.o;
    const n = this.node;
    if (decision) {
      const found = decision.evidence.map(({ file }) => this.told(file, true));
      return [...found, ...this.missing(new Set(decision.evidence.map((e) => e.file)))];
    }
    const own = [...new Set([n.artifact, ...(n.artifacts ?? [])].filter((f): f is string => !!f))];
    // The task that it was given comes last: what it made of it is what people look for.
    own.sort((a, b) => Number(base(a) === 'prompt.md') - Number(base(b) === 'prompt.md'));
    const out = own.filter((f) => this.facts === NO_FACTS || this.facts.file(f)).map((f) => this.told(f, false));
    const main = MAIN[n.type];
    if (main && !n.artifact) out.unshift({ name: main, note: n.iter && !n.finished_at ? 'not written yet' : n.started_at && n.finished_at ? 'none' : 'not run yet', path: null });
    if (snap.state === 'ended' && this.facts.summary && (n.type === 'report' || n.type === 'end')) out.push({ name: base(this.facts.summary), note: 'of the run', path: this.facts.summary });
    return out;
  }

  /** `whose`: also say which step it is of. */
  private told(file: string, whose: boolean): StepFile {
    const { snap, viewer } = this.o;
    const name = base(file);
    const id = /\/nodes\/([^/]+)\/iter-\d+\/[^/]+$/.exec(file)?.[1];
    const owner = snap.nodes.find((n) => (id ? n.id === id : n.artifact === file && n.id !== this.node.id));
    const fact = this.facts.file(file);
    if (!fact && this.facts !== NO_FACTS) return { name, note: 'not there any more', path: null };
    const of = whose && owner && owner.id !== this.node.id ? owner.label : '';
    const lines = fact?.lines ? `+${fact.lines.added} −${fact.lines.removed}` : '';
    const what = isWritten(snap, file) ? 'writing'
      : viewer?.file === file && viewer.behind ? 'changed · open again'
      : name === 'gate.md' ? 'summary'
      : name === 'prompt.md' ? 'its task'
      : lines || (of ? '' : fact ? sizeOf(fact.size) : '');
    return { name, note: [of, what].filter(Boolean).join('  '), path: file };
  }

  /** What the gate is to show, but no step has made yet. */
  private missing(there: ReadonlySet<string>): StepFile[] {
    const out: StepFile[] = [];
    const def = this.facts.step(this.node.id);
    if (def && ![...there].some((f) => base(f) === 'gate.md')) out.push({ name: 'gate.md', note: 'not written yet', path: null });
    for (const s of def?.show ?? []) {
      const n = typeof s === 'string' ? null : this.o.snap.nodes.find((x) => x.id === s.node);
      const what = typeof s === 'string' ? 'diff' : (s.artifact ?? 'output');
      const file = typeof s === 'string' ? 'integration.diff' : what === 'diff' ? 'diff.patch' : what === 'log' ? 'shell.log' : MAIN[n?.type ?? ''] ?? 'output.md';
      if ([...there].some((f) => base(f) === file && (!n || f.includes(`/nodes/${n.id}/`)))) continue;
      const note = n?.iter ? 'none' : 'not run yet';
      out.push(what === 'log' && n ? { name: `${n.id}.log`, note, path: null } : { name: file, note: [n?.label, note].filter(Boolean).join('  '), path: null });
    }
    return out;
  }

  private fileRows(w: number): Row<ItemId>[] {
    return this.files.length ? [heading('Files'), ...this.files.flatMap((f) => fileRow<ItemId>(f, w, `file:${f.path}`))] : [];
  }

  // --- what comes next, and the routes -------------------------------------------

  /** The steps that a join waits for, instead of it. */
  private before(id: string): NodeView[] {
    const { nodes, edges } = this.o.snap;
    const n = nodes.find((x) => x.id === id);
    return n?.type === 'join' ? [...new Set(edges.filter((e) => e.to === id).flatMap((e) => this.before(e.from)))] : n ? [n] : [];
  }

  private after(id: string, seen = new Set<string>()): NodeView | undefined {
    const { nodes, edges } = this.o.snap;
    const n = nodes.find((x) => x.id === id);
    if (n?.type !== 'join' || seen.has(id)) return n;
    const on = edges.find((e) => e.from === id && !e.loop);
    return on ? this.after(on.to, seen.add(id)) : n;
  }

  /** In one or two sentences, what has to happen for the run to come here or to go on from here. */
  private next(): string | null {
    const n = this.node;
    const { snap } = this.o;
    if (snap.state === 'ended') return null;
    if (n.holds?.length || n.rerunnable || isQuiet(n) || n.status === 'needs you') return 'Press r for what can be done about it.';
    const { edges } = snap;
    if (!n.iter || n.status === 'idle' || n.status === 'queued' || n.status === 'not reached') {
      const into = edges.filter((e) => e.to === n.id && !e.loop);
      const from = [...new Set(into.flatMap((e) => this.before(e.from)))].filter((x) => x.type !== 'start');
      if (n.status === 'queued' || !from.length) return n.status === 'queued' ? 'It starts as soon as it can.' : null;
      const joined = into.length === 1 && snap.nodes.find((x) => x.id === into[0]!.from)?.type === 'join';
      if (from.length === 1 && from[0]!.type === 'gate') return `Starts after your decision at ${from[0]!.label}.`;
      return `Starts after ${joined ? namesOf(from) : from.map((x) => x.label).join(' or ')} ${from.length > 1 && joined ? 'finish' : 'finishes'}.`;
    }
    if (n.finished_at || n.type === 'gate') return null;
    const ways = edges.filter((e) => e.from === n.id);
    const on = ways.filter((e) => !e.loop && e.port !== FAILURE_PORT[n.type as NodeType]).sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))[0];
    const to = on && this.after(on.to);
    if (!on || !to) return null;
    const does = to.type === 'gate' ? `You decide at ${to.label}` : to.type === 'end' ? 'The run ends' : `${to.label} starts`;
    const all = this.before(on.to === to.id ? n.id : on.to);
    if (all.length > 1) {
      const through = all.filter((x) => x.id !== n.id && x.finished_at);
      return `${does} after ${namesOf(all)} finish.${through.length ? ` ${join(through.map((x) => x.label))} ${through.length > 1 ? 'are' : 'is'} done.` : ''}`;
    }
    const when = n.type === 'wait' ? 'when the signal comes' : ways.some((e) => e.port !== on.port) ? condition(on.port) : 'once it is done';
    return `${does} ${when}.`;
  }

  /** Every way to and from the step, drawn on the graph or not. What has not happened is said as a condition. */
  private routes(w: number): Row<never>[] {
    const { nodes, edges, transitions } = this.o.snap;
    const n = this.node;
    const kinds = new Map(nodes.map((x) => [x.id, x]));
    const came = (n.arrivals ?? []).flatMap(flat);
    const known = !!n.arrivals;
    const took = (id: string, kind?: string) => came.some((d) => d.edgeId === id && (!kind || d.kind === kind)) || (!known && !!transitions?.some((t) => t.edgeId === id && (!kind || t.kind === kind)));
    const rows: Row<never>[] = [];
    const said = new Set<string>();
    const say = (arrow: string, other: string, why: string) => {
      if (said.has(`${arrow}${other}${why}`)) return;
      said.add(`${arrow}${other}${why}`);
      rows.push(...pair([piece(`  ${arrow} `, 'dim'), piece(fit(other, w - 4), 'muted')], [piece(why, 'dim')], w));
    };
    // The choices of an open decision stand over the routes, by their numbers.
    const chosen = (e: RunSnapshot['edges'][number]) => {
      const from = kinds.get(e.from);
      const i = from?.type === 'gate' ? (from.choices ?? []).findIndex((c) => c.id === e.port) : -1;
      return from?.type !== 'gate' ? null : this.o.decision && from === n && i >= 0 ? `choice ${i + 1}` : `if you choose ${from.choices?.[i]?.label ?? humanize(e.port)}`;
    };
    const loop = (e: RunSnapshot['edges'][number]) => (chosen(e) ? `${chosen(e)} · ↺ ${e.traversals}/${e.max ?? '∞'}` : e.traversals ? `returned ↺ ${e.traversals}/${e.max ?? '∞'}` : `if sent back · ↺ 0/${e.max ?? '∞'}`);
    const only = (e: RunSnapshot['edges'][number]) => edges.every((x) => x.from !== e.from || x.port === e.port);
    const ahead = (e: RunSnapshot['edges'][number]) => {
      if (e.loop) return loop(e);
      return chosen(e) ?? (only(e) ? 'when done' : condition(e.port));
    };
    for (const e of edges) {
      if (e.to === n.id) {
        const all = this.before(e.from);
        const why = e.loop ? loop(e) : took(e.id) ? 'started it' : all.length > 1 ? afterAll(all.length) : ahead(e);
        for (const x of all) say('←', x.label, why);
      }
      if (e.on_exhausted === n.id) say('←', kinds.get(e.from)?.label ?? e.from, edges.some((x) => x.from === e.from && x.on_exhausted === n.id && took(x.id, 'exhausted')) ? `after ${retries(e.max)}` : 'if unresolved');
    }
    for (const e of edges) {
      if (e.from !== n.id) continue;
      const to = this.after(e.to);
      const all = this.before(e.to);
      const stop = to?.type === 'end' && to.outcome !== 'completed' && !!to.outcome;
      const stage = edges.filter((x) => x.from === e.from && x.port === e.port && x.loop === e.loop).map((x) => x.to);
      say(stop ? '⊘' : '→', (e.loop ? null : commonName(stage)) ?? to?.label ?? e.to, e.to !== to?.id && all.length > 1 ? afterAll(all.length) : ahead(e));
      if (e.on_exhausted && e.on_exhausted !== 'blocked') say('→', kinds.get(e.on_exhausted)?.label ?? e.on_exhausted, `after ↺ ${e.max ?? 1}/${e.max ?? 1}`);
      else if (e.loop) say('⊘', 'the run stops', `after ↺ ${e.max ?? 1}/${e.max ?? 1}`);
    }
    return rows.length ? [heading('Routes'), ...rows] : [];
  }
}

const MAIN: Record<string, string> = { agent: 'output.md', shell: 'shell.log', report: 'report.md' };
/** How long a gate waits: in minutes, as nothing on the screen may move while the run rests. */
const minutes = (n: NodeView, now: number): string => (now - Date.parse(n.started_at!) < 60_000 ? '<1m' : duration(n, now).replace(/(m)\d+s$/, '$1'));
const retries = (max: number | null) => ((max ?? 1) === 1 ? '1 retry' : `${max} retries`);
/** `both coders`; steps that share no name go by their own. */
const namesOf = (all: NodeView[]): string => commonName(all.map((x) => x.id)) ?? join(all.map((x) => x.label));
const afterAll = (n: number) => `after ${n === 2 ? 'both' : `all ${n}`}`;

/** A verdict as what has to happen. */
function condition(port: string): string {
  if (/^(ok|pass|passed|approved?|land)$/.test(port)) return 'if it passes';
  if (/^(fail|failed|error)$/.test(port)) return 'if it fails';
  if (port === 'done' || port === 'out') return 'when done';
  if (port === 'received') return 'when the signal comes';
  if (port === 'timeout') return 'if it times out';
  return `if "${humanize(port)}"`;
}

const section = <R extends Row>(rows: R[]): (R | Row<never>)[] => (rows.length ? [GAP, ...rows] : []);

/** Is `file` the output of a step that is at work now? */
export function isWritten(snap: RunSnapshot | null, file: string): boolean {
  return snap?.state !== 'ended' && !!snap?.nodes.some((n) => (atWork(n) || n.status === 'idle' || isQuiet(n)) && !n.finished_at && (n.artifact === file || (n.artifacts ?? []).includes(file)) && !/^(prompt|gate)\.md$/.test(base(file)));
}

/** What the Inspector says where a stage is in use: its counts stand for all of its steps. */
export function stageRows(members: readonly { node: NodeView; state: CardState | null | undefined }[], w: number): Row<never>[] {
  return [
    { l: [piece(stageTitle(members.map((m) => m.node.id)), 'fg', true)] },
    ...prose('Enter lists them.', w),
    GAP,
    ...members.flatMap(({ node, state }) => pair([piece(`  ${fit(node.label, w - 2)}`, 'muted')], stateWords(node, state), w)),
  ];
}

