/**
 * What the Step Inspector says about one step, in rows of any width: how it is doing, why, what to do about it, its
 * files, and every route. It follows from the run's snapshot and from a few facts on disk (`RunFacts`) alone. No
 * screen, no files and no Rex in here, so every host shows the same.
 */
import { attentionReason, isQuiet, reportedError } from '../schema/attention.ts';
import { type OwnedFile, WITHHELD, folderOf, isWithheld, namesOf as fileNames, shownBase, stepFile } from '../schema/fileNames.ts';
import { type DeliveryKind, type EdgeDelivery, type NodeView, type RunSnapshot, orderedArtifacts } from '../schema/ipc.ts';
import { displayCommand } from '../schema/shell.ts';
import { signalHelp } from '../schema/signal.ts';
import { FAILURE_PORT, type NodeType } from '../schema/workflow.ts';
import { stageTitle } from './calm.ts';
import { type ControlId, commonName, decisionPage } from './inspectorDecision.ts';
import type { DecisionModel } from './decisionModel.ts';
import { type CardState, atWork, awaitsSignal, commandLines, duration, humanize, waitText } from './graphModel.ts';
import { GAP, type Piece, type Row, type StepFile, clip, fileRow, heading, linesOf, pair, piece, prose, title } from './inspectorRows.ts';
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
  /** Of a join: `dispatched` waits only for the steps that its dispatcher started this time. */
  mode?: string;
  show?: ('integration_diff' | { node: string; artifact?: 'output' | 'diff' | 'log' })[];
}

/** `lines`: of a diff, what it adds and removes. `denied`: it is there, but is not to be read, and why. */
export interface FileFact {
  size: number;
  denied?: string;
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

type Edge = RunSnapshot['edges'][number];
/** An edge into a join, and the step that it comes from. */
interface Feed { e: Edge; from: NodeView }
/** A file before it has its name. `whose`: say whose it is beside the name, where that does not. `size`: said where there is nothing else to say. */
interface Found extends OwnedFile { path: string | null; note: string; whose?: boolean; size?: string }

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
  /** The keys that open the decision, as they are bound now. */
  keys?: readonly string[];
}

export class StepInspectorModel {
  private readonly o: InspectorInput;
  private readonly facts: RunFacts;
  readonly node: NodeView;
  /** All of its files, also those that nobody can open, under names that tell them apart. */
  readonly files: StepFile[];

  constructor(o: InspectorInput) {
    this.o = o;
    this.node = o.node;
    this.facts = o.facts ?? NO_FACTS;
    const found = this.filesOf();
    const names = fileNames(found);
    this.files = found.map((f, i) => {
      const owner = f.whose && names[i] === f.base ? f.owner : null;
      return { name: names[i]!, note: [owner, f.note || (owner ? '' : f.size)].filter(Boolean).join('  '), path: f.path };
    });
  }

  /**
   * All that there is to read of the step, and which of it `item` is (without one, the first; for a decision that is the
   * first that it is about). -1: `wanted` is not there any more, and nothing else is to take its place.
   */
  pickOf(item: string | null): { files: StepFile[]; index: number; wanted: string | null } {
    const files = this.files.filter((f) => f.path !== null);
    const wanted = (item ? fileOf(item) : this.o.decision?.evidence[0]?.file) ?? files[0]?.path ?? null;
    return { files, index: files.findIndex((f) => f.path === wanted), wanted };
  }

  rows(w: number, o: { textRows?: number; active?: boolean; using?: ControlId | null } = {}): Row<ItemId>[] {
    const { decision } = this.o;
    if (decision) return decisionPage(decision, w, { active: !!o.active, using: o.using, keys: this.o.keys ?? ['Enter', 'd'], textRows: o.textRows ?? 0, files: this.files, notice: this.viewerRows(w), routes: this.routes(w), meta: this.meta(w), reason: this.gateReason(decision, w) });
    const n = this.node;
    return [
      ...title(n.label, stateWords(n, this.o.state), w),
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
    const said = reportedError(n);
    if (holds.length) return [...(said ? prose(said, w, 'fg') : []), ...holds.flatMap((h) => [...prose(`${humanize(h.reason)}.`, w, 'fg', true), ...prose(h.detail.trim(), w).slice(0, 6)])];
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
      const { command, fill } = signalHelp(wait);
      // As it stands, a row that starts further in would cut a long word in two when it is copied.
      out.push({ l: [piece('  Send it with', 'fg')], r: [piece('enter', 'fg', true)], id: 'signal' }, ...commandLines(command, w).map((t): Row<never> => ({ l: [piece(t, 'fg')] })), GAP, ...(fill ? [...prose(`${fill[0]!.toUpperCase()}${fill.slice(1)}.`, w), GAP] : []), ...prose(until, w));
    }
    const def = this.facts.step(n.id);
    if (n.type === 'shell' && def && (def.cmd !== undefined || def.argv)) {
      const rows = linesOf(displayCommand({ ...def }, this.facts.params).trim(), w - 4);
      out.push(heading('Command'), ...rows.slice(0, 5).map((t, i): Row<never> => ({ l: [piece(i ? '    ' : '  $ ', 'dim'), piece(i === 4 && rows.length > 5 ? clip(`${t} …`, w - 4) : t)] })));
      out.push(...linesOf([def.cwd ?? 'repo', ...(def.subdir ? [def.subdir] : [])].join('/'), w - 7).map((t, i): Row<never> => ({ l: [piece(i ? '       ' : '  cwd  ', 'dim'), piece(t, 'muted')] })));
    }
    const next = this.next();
    if (next) out.push(...(out.length ? [GAP] : []), heading('Next'), ...prose(next, w));
    return out;
  }

  private usage(): Row<never>[] {
    const { usage: u } = this.node;
    if (!u) return [];
    return [heading('Usage'), { l: [piece('  time', 'muted')], r: [piece(duration(this.node, this.o.now))] }, { l: [piece('  tokens', 'muted')], r: [piece(`in ${tokens(u.input + Math.max(0, u.cache_read) + Math.max(0, u.cache_write))} · out ${tokens(u.output)}`)] }];
  }

  // --- files -------------------------------------------------------------------

  private filesOf(): Found[] {
    const { decision, snap } = this.o;
    const n = this.node;
    if (decision) {
      const found = decision.evidence.map(({ file }) => this.told(file, true));
      return [...found, ...this.missing(new Set(decision.evidence.map((e) => e.file)))];
    }
    const own = orderedArtifacts(n);
    // The task that it was given comes last: what it made of it is what people look for.
    own.sort((a, b) => Number(base(a) === 'prompt.md') - Number(base(b) === 'prompt.md'));
    const out = own.filter((f) => this.facts === NO_FACTS || this.facts.file(f)).map((f) => this.told(f, false));
    const main = MAIN[n.type];
    if (main && !n.artifact && !n.refused_artifacts?.some((r) => base(r.file) === main)) out.unshift(unwritten(main, n, n.iter && !n.finished_at ? 'not written yet' : n.started_at && n.finished_at ? 'none' : 'not run yet'));
    if (snap.state === 'ended' && this.facts.summary && (n.type === 'report' || n.type === 'end')) out.push({ ...unwritten(base(this.facts.summary), null, 'of the run'), path: this.facts.summary });
    return out;
  }

  /** `whose`: also say which step it is of. */
  private told(file: string, whose: boolean): Found {
    const { snap, viewer } = this.o;
    const name = base(file);
    const [, id, iter] = IN_STEP.exec(file) ?? [];
    const owner = snap.nodes.find((n) => (id ? n.id === id : n.artifact === file));
    const fact = this.facts.file(file);
    const found = { base: name, owner: owner?.label ?? id ?? null, iter: Number(iter ?? 1), folder: folderOf(file) };
    if (isWithheld(this.node, file)) return { ...found, note: WITHHELD, path: null };
    if (!fact && this.facts !== NO_FACTS) return { ...found, note: 'not there any more', path: null };
    if (fact?.denied) return { ...found, note: fact.denied, path: null };
    // First of all, as also a file that is still written may be behind in the viewer: Rex refused to read it again.
    const note = viewer?.file === file && viewer.behind ? 'changed · open again'
      : isWritten(snap, file) ? 'writing'
      : name === 'gate.md' ? 'summary'
      : name === 'prompt.md' ? 'its task'
      : fact?.lines ? `+${fact.lines.added} −${fact.lines.removed}` : '';
    return { ...found, note, whose: whose && !!owner && owner.id !== this.node.id, size: fact ? sizeOf(fact.size) : '', path: file };
  }

  /** What the gate is to show, but no step has made yet. */
  private missing(there: ReadonlySet<string>): Found[] {
    const out: Found[] = [];
    const def = this.facts.step(this.node.id);
    if (def && ![...there].some((f) => base(f) === 'gate.md')) out.push(unwritten('gate.md', null, 'not written yet'));
    for (const s of def?.show ?? []) {
      const n = typeof s === 'string' ? null : this.o.snap.nodes.find((x) => x.id === s.node);
      const what = typeof s === 'string' ? 'diff' : (s.artifact ?? 'output');
      const file = typeof s === 'string' ? 'integration.diff' : shownBase(n?.type, what);
      if ([...there].some((f) => base(f) === file && (!n || f.includes(`/nodes/${n.id}/`)))) continue;
      const it = { ...unwritten(file, n, n?.iter ? 'none' : 'not run yet'), whose: true };
      if (!out.some((x) => x.base === it.base && x.folder === it.folder)) out.push(it);
    }
    return out;
  }

  private fileRows(w: number): Row<ItemId>[] {
    return this.files.length ? [heading('Files'), ...this.files.flatMap((f) => fileRow<ItemId>(f, w, `file:${f.path}`))] : [];
  }

  // --- what comes next, and the routes -------------------------------------------

  private readonly fed = new Map<string, Feed[]>();

  /** What leads into a join, or into one before it. A way back leads there too, but no further: a loop may go through the join itself. */
  private into(id: string): Feed[] {
    const known = this.fed.get(id);
    if (known) return known;
    this.fed.set(id, []); // while it is being told, it leads into nothing
    const all = this.o.snap.edges.filter((e) => e.to === id).flatMap((e): Feed[] => {
      const from = this.o.snap.nodes.find((n) => n.id === e.from);
      return !from ? [] : from.type === 'join' && !e.loop ? this.into(from.id) : [{ e, from }];
    });
    const out = [...new Set(all)];
    this.fed.set(id, out);
    return out;
  }

  /** The steps that a join waits for, instead of it. */
  private before(id: string): NodeView[] {
    const n = this.o.snap.nodes.find((x) => x.id === id);
    return n?.type === 'join' ? [...new Set(this.into(id).filter((x) => !x.e.loop).map((x) => x.from))] : n ? [n] : [];
  }

  /**
   * The steps that a join waits for in this round. Where a step before them picks which of them start (a lead with its
   * helpers), those that did, or `null` as long as nobody can tell.
   */
  private round(id: string): NodeView[] | null {
    const all = this.before(id);
    const mode = this.facts.step(id)?.mode;
    const { edges } = this.o.snap;
    const ports = (x: NodeView) => edges.filter((e) => e.to === x.id && !e.loop).map((e) => ({ from: e.from, port: e.port }));
    const picked = mode ? mode === 'dispatched' : all.some((x) => all.some((y) => x !== y && ports(x).some((p) => ports(y).some((q) => p.from === q.from && p.port !== q.port))));
    if (!picked) return all;
    const here = all.filter((x) => this.inRound(x));
    return here.length ? here : null;
  }

  /** Was it started by what is still the latest iteration of the step before it? */
  private inRound(n: NodeView): boolean {
    const { edges, nodes } = this.o.snap;
    if (!n.iter || n.status === 'not reached' || n.status === 'superseded') return false;
    return (n.arrivals ?? []).every((d) => {
      const from = edges.find((e) => e.id === d.edgeId)?.from;
      return (nodes.find((x) => x.id === from)?.iter ?? d.fromIteration) === d.fromIteration;
    });
  }

  /** The steps that a join starts, instead of it. */
  private after(id: string, seen = new Set<string>()): NodeView[] {
    const { nodes, edges } = this.o.snap;
    const n = nodes.find((x) => x.id === id);
    if (n?.type !== 'join' || seen.has(id)) return n ? [n] : [];
    seen.add(id);
    const on = edges.filter((e) => e.from === id && !e.loop).flatMap((e) => this.after(e.to, seen));
    return on.length ? [...new Set(on)] : [n];
  }

  /** In one or two sentences, what has to happen for the run to come here or to go on from here. */
  private next(): string | null {
    const n = this.node;
    const { snap } = this.o;
    if (snap.state === 'ended') return null;
    if (n.holds?.length || n.rerunnable || isQuiet(n) || n.status === 'needs you') return 'Press r for what can be done about it.';
    const { edges } = snap;
    if (!n.iter || n.status === 'idle' || n.status === 'queued' || n.status === 'not reached') {
      if (n.status === 'queued') return 'It starts as soon as it can.';
      const into = edges.filter((e) => e.to === n.id && !e.loop);
      const one = into.length === 1 ? snap.nodes.find((x) => x.id === into[0]!.from) : undefined;
      if (one?.type === 'join') return `Starts ${this.afterJoin(one.id)}.`;
      const from = [...new Set(into.flatMap((e) => this.before(e.from)))].filter((x) => x.type !== 'start');
      if (!from.length) return null;
      if (from.length === 1 && from[0]!.type === 'gate') return `Starts after your decision at ${from[0]!.label}.`;
      return `Starts after ${from.map((x) => x.label).join(' or ')} finishes.`;
    }
    if (n.finished_at || n.type === 'gate') return null;
    const ways = edges.filter((e) => e.from === n.id);
    const ahead = ways.filter((e) => !e.loop && e.port !== FAILURE_PORT[n.type as NodeType]).sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
    // Together what happens together: a planner may start all of the coders with one verdict.
    const told = new Map<string, { joins: string | null; starts: NodeView[]; more: string[] }>();
    for (const e of ahead) {
      const joins = this.isJoin(e.to) && this.before(e.to).length > 1 ? e.to : null;
      const when = joins ? this.afterJoin(joins, n) : n.type === 'wait' || ways.some((x) => x.port !== e.port) ? condition(e.port) : 'once it is done';
      const it = told.get(when) ?? { joins, starts: [], more: [] };
      told.set(when, it);
      for (const to of this.after(e.to)) {
        if (to.type === 'gate') it.more.push(`you decide at ${to.label}`);
        else if (to.type === 'end') it.more.push('the run ends');
        else if (!it.starts.includes(to)) it.starts.push(to);
      }
    }
    return [...told].map(([when, { joins, starts, more }]) => {
      const does = join([...(starts.length ? [`${namesOf(starts)} ${starts.length > 1 ? 'start' : 'starts'}`] : []), ...new Set(more)]);
      const done = joins ? (this.round(joins) ?? []).filter((x) => x.id !== n.id && x.finished_at) : [];
      // The names of steps stay as they are; only words of ours begin a sentence.
      return `${starts.length ? does : does.replace(/^./, (c) => c.toUpperCase())} ${when}.${done.length ? ` ${join(done.map((x) => x.label))} ${done.length > 1 ? 'are' : 'is'} done.` : ''}`;
    }).join(' ') || null;
  }

  private isJoin(id: string): boolean {
    return this.o.snap.nodes.some((n) => n.id === id && n.type === 'join');
  }

  /** `after both coders finish`: what a join waits for, as far as that is known. `n`: a step that is at work in it, so it counts. */
  private afterJoin(id: string, n?: NodeView): string {
    const all = this.round(id);
    if (!all) return `after those of ${join(this.before(id).map((x) => x.label))} that are started finish`;
    const of = n && !all.includes(n) ? [...all, n] : all;
    return `after ${namesOf(of)} ${of.length > 1 ? 'finish' : 'finishes'}`;
  }

  /** Every way to and from the step, drawn on the graph or not. What has not happened is said as a condition. */
  private routes(w: number): Row<never>[] {
    const { nodes, edges, transitions } = this.o.snap;
    const n = this.node;
    const kinds = new Map(nodes.map((x) => [x.id, x]));
    const came = (n.arrivals ?? []).flatMap(flat);
    const known = !!n.arrivals;
    // Only what a delivery says has happened: a loop that ran out went elsewhere, and not every step before a join is part of each round.
    const took = (id: string, kind: DeliveryKind) => (known ? came : (transitions ?? [])).some((d) => d.edgeId === id && d.kind === kind);
    const rows: Row<never>[] = [];
    const said = new Set<string>();
    const say = (arrow: string, other: string, why: string) => {
      if (said.has(`${arrow}${other}${why}`)) return;
      said.add(`${arrow}${other}${why}`);
      rows.push(...pair([piece(`  ${arrow} `, 'dim'), piece(clip(other, w - 4), 'muted')], [piece(why, 'dim')], w));
    };
    // The choices of an open decision stand over the routes, by their numbers.
    const chosen = (e: Edge) => {
      const from = kinds.get(e.from);
      const i = from?.type === 'gate' ? (from.choices ?? []).findIndex((c) => c.id === e.port) : -1;
      return from?.type !== 'gate' ? null : this.o.decision && from === n && i >= 0 ? `choice ${i + 1}` : `if you choose ${from.choices?.[i]?.label ?? humanize(e.port)}`;
    };
    const used = (e: Edge) => `↺ ${e.traversals}/${e.max ?? '∞'}`;
    const back = (e: Edge, went: boolean) => (went ? `returned ${used(e)}` : chosen(e) ? `${chosen(e)} · ${used(e)}` : `if sent back · ${used(e)}`);
    /** It did come here: this iteration by it, as far as the daemon says what started it. */
    const cameBack = (e: Edge) => (known ? took(e.id, 'loop') : e.traversals > 0);
    const only = (e: Edge) => edges.every((x) => x.from !== e.from || x.port === e.port);
    const ahead = (e: Edge) => {
      if (e.loop) return back(e, e.traversals > 0 && !chosen(e));
      return chosen(e) ?? (only(e) ? 'when done' : condition(e.port));
    };
    for (const e of edges) {
      if (e.to === n.id) {
        const from = kinds.get(e.from);
        const started = took(e.id, 'forward');
        if (from?.type !== 'join' || e.loop) say('←', from?.label ?? e.from, e.loop ? back(e, cameBack(e)) : started ? 'started it' : ahead(e));
        else {
          const round = this.round(e.from);
          for (const { e: x, from: by } of this.into(e.from)) {
            say('←', by.label, x.loop ? back(x, started && cameBack(x))
              : started ? (took(x.id, 'forward') ? 'started it' : this.inRound(by) && by.finished_at ? 'done before' : 'not this time')
              : !round?.includes(by) ? 'if it is started' : round.length > 1 ? afterAll(round.length) : ahead(x));
          }
        }
      }
      if (e.on_exhausted === n.id) say('←', kinds.get(e.from)?.label ?? e.from, edges.some((x) => x.from === e.from && x.on_exhausted === n.id && took(x.id, 'exhausted')) ? `after ${retries(e.max)}` : 'if unresolved');
    }
    for (const e of edges) {
      if (e.from !== n.id) continue;
      const joins = this.isJoin(e.to) && this.before(e.to).length > 1;
      const all = this.round(e.to);
      const why = !joins || e.loop ? ahead(e) : !all ? 'after those started' : all.length > 1 ? afterAll(all.length) : ahead(e);
      const stage = edges.filter((x) => x.from === e.from && x.port === e.port && x.loop === e.loop).map((x) => x.to);
      const name = e.loop ? null : commonName(stage);
      if (name) say('→', name, why);
      else for (const to of this.after(e.to)) say(to.type === 'end' && to.outcome !== 'completed' && !!to.outcome ? '⊘' : '→', to.label, why);
      if (e.on_exhausted && e.on_exhausted !== 'blocked') say('→', kinds.get(e.on_exhausted)?.label ?? e.on_exhausted, `after ↺ ${e.max ?? 1}/${e.max ?? 1}`);
      else if (e.loop) say('⊘', edges.some((x) => !x.loop && x.from === e.from && x.port === e.port) ? 'loop stops on a hold' : 'the run stops', `after ↺ ${e.max ?? 1}/${e.max ?? 1}`);
    }
    return rows.length ? [heading('Routes'), ...rows] : [];
  }
}

/** A file that is not there, of step `n`. */
const unwritten = (name: string, n: NodeView | null | undefined, note: string): Found => ({ ...(n ? stepFile(n.id, n.label, n.iter, name) : { base: name, owner: null, iter: 1, folder: '' }), note, path: null });
/** `<step>` and `<iteration>` of a file that a step left. */
const IN_STEP = /\/nodes\/([^/]+)\/iter-(\d+)\/[^/]+$/;
/** The path of the file that an item stands for. */
export const fileOf = (item: string): string | undefined => /^(?:see|file):([\s\S]+)$/.exec(item)?.[1];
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

/** Is `file` the output of a step that is at work now? Also while something else is in its place: who shows it has to notice that. */
export function isWritten(snap: RunSnapshot | null, file: string): boolean {
  return snap?.state !== 'ended' && !!snap?.nodes.some((n) => (atWork(n) || n.status === 'idle' || isQuiet(n)) && !n.finished_at && (n.artifact === file || (n.artifacts ?? []).includes(file) || !!n.refused_artifacts?.some((r) => r.file === file)) && !/^(prompt|gate)\.md$/.test(base(file)));
}

/** What the Inspector says where a stage is in use: its counts stand for all of its steps. */
export function stageRows(members: readonly { node: NodeView; state: CardState | null | undefined }[], w: number): Row<never>[] {
  return [
    { l: [piece(stageTitle(members.map((m) => m.node.id)), 'fg', true)] },
    ...prose('Enter lists them.', w),
    GAP,
    ...members.flatMap(({ node, state }) => pair([piece(`  ${clip(node.label, w - 2)}`, 'muted')], stateWords(node, state), w)),
  ];
}
