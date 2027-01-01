/**
 * One pending gate as the person who decides it sees it: the choices, what to read first, what landing
 * would do, and how far the decision has come. No terminal, file system or Rex in here, so it runs in
 * any host. It decides nothing itself: it only makes the params of `gate_decide`, and always for the one
 * (node, iter) it was opened on, of the one run: another run may get the same id once the first is deleted.
 */
import { attentionNode } from '../schema/attention.ts';
import { isWithheld, wordOf } from '../schema/fileNames.ts';
import { roundLimit } from '../schema/rounds.ts';
import { type AuditRoute, type ConfirmInfo, type DiffStatus, type EdgeDelivery, type FocusTarget, type IpcMethods, type NodeView, type RunSnapshot, orderedArtifacts } from '../schema/ipc.ts';

type GateDecide = IpcMethods['gate_decide'];
type RawChoice = NonNullable<NodeView['choices']>[number];

export interface ChoiceRow {
  id: string;
  label: string;
  keys: string[];
  feedback: 'none' | 'optional' | 'required';
  landing: boolean;
  leads: string | null;
}

/** Where a choice leads: `loop` is how far that way back is used up, and `over` that it is, so the run goes on to `to` instead, or (`stops`) nowhere. */
export interface Way {
  to: NodeView | undefined;
  id: string;
  loop: { count: number; max: number } | null;
  over: boolean;
  stops: boolean;
}

export interface Evidence {
  label: string;
  file: string;
}

/** What the daemon wants confirmed. `version` and `token` (as `confirm_sha`: the commit shown, or 'none') go back to it. */
export interface LandingAudit {
  version: string;
  question: string;
  branch: string | null;
  /** What `branch` was at when this was asked. */
  base: string | null;
  sha: string | null;
  commits: string | null;
  /** Where the choice leads, as the daemon said along with the rest. */
  then: string[];
  diff: DiffStatus | null;
  tests: ConfirmInfo['tests']['status'];
  /** Of each test step at this commit. */
  outcomes: ConfirmInfo['tests']['outcomes'];
  overrides: string[];
  ackRequired: boolean;
  token: string;
}

type Choosing = { kind: 'choosing' };
type Writing = { kind: 'writing'; choice: ChoiceRow };
/** `terms`: what the choice meant when it was sent (`termsOf`). */
type Confirming = { kind: 'confirming'; choice: ChoiceRow; audit: LandingAudit; acked: boolean; terms: string | null };
/** Every step is a new object, so a view can tell that the step changed. */
export type Phase =
  | Choosing
  | Writing
  | Confirming
  | { kind: 'sending'; choice: ChoiceRow; from: Choosing | Writing | Confirming; goneWhy: string | null; terms: string | null }
  | { kind: 'stale'; why: string }
  | { kind: 'decided'; choice: ChoiceRow };

/** What the canvas itself does with a letter (`a` routes, `d` decide, `i` details, and the keys on its last row): the same everywhere, so it is no choice's key anywhere. */
const RESERVED: ReadonlySet<string> = new Set(['a', 'd', 'i', 'p', 'r', 'v', 'L', '?']);

/** Space uses the control in use, so it is no choice's key either. Digits always choose. */
export function choiceFor<T extends Pick<RawChoice, 'key'>>(choices: readonly T[], key: string): T | undefined {
  return (/^[1-9]$/.test(key) ? choices[Number(key) - 1] : undefined) ?? (key === ' ' || RESERVED.has(key) ? undefined : choices.find((c) => c.key === key));
}

export const shortSha = (sha: string) => sha.slice(0, 10);
const usedUp = (e: RunSnapshot['edges'][number]) => e.loop && e.traversals >= (e.max ?? 1);
/** What a delivery stands for: a join passes on what made it fire. */
const sources = (d: EdgeDelivery): EdgeDelivery[] => d.via?.flatMap(sources) ?? [d];
const baseName = (file: string) => file.slice(file.lastIndexOf('/') + 1);

export const OTHER_RUN = 'a different run now has this id';
/** The gate still waits, but what was confirmed is not what the choice does now. */
const CHANGED = 'What you confirm changed: review it again';

/** Not only the same id. The start is not known of a run that has only just begun. */
export function sameRun(a: Pick<RunSnapshot, 'run_id' | 'repo' | 'started_at'>, b: Pick<RunSnapshot, 'run_id' | 'repo' | 'started_at'>): boolean {
  return a.run_id === b.run_id && a.repo === b.repo && (!a.started_at || !b.started_at || a.started_at === b.started_at);
}

/**
 * The files that a gate was about so far. One that is gone from the disk is gone from the next snapshot too, but still is
 * what the user means by its place: nothing else may take that. `extra`: only there while the workflow picks nothing.
 */
export interface SeenEvidence {
  picked: boolean;
  files: readonly { file: string; extra: boolean }[];
}

/** `now`, and what `was` there before, each after the one that it came after. */
function withSeen(was: SeenEvidence, now: SeenEvidence): SeenEvidence {
  const picked = was.picked || now.picked;
  const files = [...now.files];
  was.files.forEach((f, i) => {
    if (files.some((x) => x.file === f.file)) return;
    files.splice(i ? files.findIndex((x) => x.file === was.files[i - 1]!.file) + 1 : 0, 0, f);
  });
  return { picked, files: picked ? files.filter((f) => !f.extra) : files };
}

export class DecisionModel {
  readonly runId: string;
  readonly repo: string;
  readonly startedAt: string | null;
  readonly node: string;
  readonly iter: number;
  phase: Phase = { kind: 'choosing' };
  draft: string;
  notice: { text: string; error: boolean } | null = null;
  review: string | null = null;
  private lastWaiting: RunSnapshot;
  private known: SeenEvidence;

  /** `seen`: what another model of this very iteration knew. */
  constructor(snap: RunSnapshot, target: Pick<FocusTarget, 'node_id' | 'iter'>, draft = '', seen: SeenEvidence = { picked: false, files: [] }) {
    this.runId = snap.run_id;
    this.repo = snap.repo;
    this.startedAt = snap.started_at;
    this.node = target.node_id;
    this.iter = target.iter;
    this.draft = draft;
    this.known = seen;
    this.lastWaiting = snap;
    this.observe(snap);
  }

  private get gate(): NodeView | undefined {
    return this.lastWaiting.nodes.find((n) => n.id === this.node);
  }

  private labelOf(id: string): string {
    return this.lastWaiting.nodes.find((n) => n.id === id)?.label ?? id;
  }

  get label(): string {
    return this.labelOf(this.node);
  }

  get choices(): ChoiceRow[] {
    const all = this.gate?.choices ?? [];
    return all.map((c, i) => ({
      id: c.id,
      label: c.label,
      keys: [...new Set([String(i + 1), c.key ?? ''])].filter((k) => k && choiceFor(all, k) === c),
      feedback: c.note === 'optional' || c.note === 'required' ? c.note : 'none',
      landing: c.landing,
      leads: this.leads(c.id),
    }));
  }

  choiceFor(key: string): ChoiceRow | undefined {
    const c = choiceFor(this.gate?.choices ?? [], key);
    return c && this.choices.find((r) => r.id === c.id);
  }

  /** The edges that a choice takes now. `on`: where its loop goes instead, once it is `over`. */
  private taken(port: string) {
    const out = this.lastWaiting.edges.filter((e) => e.from === this.node && e.port === port);
    // The engine takes the loops of one choice together: once one is used up, none of them is taken.
    const spent = out.some(usedUp);
    return out.filter((e) => !e.loop || !spent || usedUp(e)).map((e) => {
      const over = e.loop && spent;
      return { e, over, on: over && e.on_exhausted && e.on_exhausted !== 'blocked' ? e.on_exhausted : null };
    });
  }

  waysOf(port: string): Way[] {
    return this.taken(port).map(({ e, over, on }) => {
      const id = on ?? e.to;
      return { id, to: this.lastWaiting.nodes.find((n) => n.id === id), loop: e.loop ? { count: e.traversals, max: e.max ?? 1 } : null, over, stops: over && !on };
    });
  }

  /** If the discussion that this gate is about begins at step `id`: how many rounds it has each time, where that is one number. */
  discussionFrom(id: string): { rounds: number | null } | null {
    if (!/(^|; )discussion: /.test(this.gate?.detail ?? '')) return null;
    const { nodes, edges } = this.lastWaiting;
    if (!edges.some((e) => e.loop && e.to === id && e.from !== this.node && !!e.on_exhausted && e.on_exhausted !== 'blocked')) return null;
    const gates = new Set(nodes.filter((n) => n.type === 'gate').map((n) => n.id));
    return { rounds: roundLimit(edges.map((e) => ({ ...e, max: e.max ?? undefined })), id, (x) => gates.has(x)) };
  }

  /**
   * Where the daemon says that the choice leads, in words. It answers for itself: what the graph shows may be older than
   * the page to confirm, and a loop may have been used up since.
   */
  private wordsOf(routes: readonly AuditRoute[]): string[] {
    const to = (id: string) => {
      const n = this.lastWaiting.nodes.find((x) => x.id === id);
      return `→ ${this.labelOf(id)}${n?.type === 'end' ? ' (ends the run)' : ''}`;
    };
    const words = routes.map((r) => {
      const used = `${r.traversals ?? 0}/${r.max ?? 1} used`;
      if (r.kind === 'forward') return r.to === null ? 'nowhere: the run stops here' : to(r.to);
      if (r.kind === 'loop') return `↺ ${this.labelOf(r.to ?? '')} · ${used}`;
      return r.to === null ? `no retries left (${used}): ${routes.some((x) => x.to !== null) ? 'going back stops on a hold' : 'the run stops here'}` : `${to(r.to)}, no retries left (${used})`;
    });
    return words.length ? words : ['nowhere: the run stops here'];
  }

  private leads(port: string): string | null {
    const back = (e: { to: string; traversals: number; max: number | null }) => `↺ ${this.labelOf(e.to)} · ${e.traversals}/${e.max ?? 1} used`;
    const taken = this.taken(port);
    const ways = taken.map(({ e, over, on }) => {
      if (!e.loop) return `→ ${this.labelOf(e.to)}`;
      if (!over) return back(e);
      return on ? `→ ${this.labelOf(on)} (${back(e)})` : `${back(e)}: ${taken.some((x) => !x.over || x.on) ? 'going back stops on a hold' : 'the run stops here'}`;
    });
    return ways.length ? ways.join(', ') : null;
  }

  /** The steps whose results the gate is about: those that activated it, or could have where the daemon does not say. */
  private before(): NodeView[] {
    const { nodes, edges } = this.lastWaiting;
    const arrivals = this.gate?.arrivals;
    if (!arrivals) return this.upstream();
    const from = arrivals.flatMap(sources).flatMap((d) => {
      const id = edges.find((e) => e.id === d.edgeId)?.from;
      // A step that has run again since shows the results of its new iteration.
      return nodes.filter((n) => n.id === id && n.type !== 'start' && n.iter === d.fromIteration);
    });
    return [...new Set(from)];
  }

  private upstream(id = this.node, seen = new Set([this.node])): NodeView[] {
    return this.lastWaiting.edges.filter((e) => e.to === id || (e.on_exhausted === id && usedUp(e))).flatMap((e) => {
      if (seen.has(e.from)) return [];
      seen.add(e.from);
      const n = this.lastWaiting.nodes.find((x) => x.id === e.from);
      if (n?.type === 'join') return this.upstream(n.id, seen);
      return n?.finished_at && n.type !== 'start' ? [n] : [];
    });
  }

  get evidence(): Evidence[] {
    return this.seen.files.map(({ file }) => ({ label: this.nameOf(file), file }));
  }

  /** Is it an evidence of this gate that is not to be read now, whatever is on the disk? */
  withholds(file: string): boolean {
    return isWithheld(this.gate, file);
  }

  /** Every file that the gate was about in this iteration, in its place, also if it is not there any more. */
  get seen(): SeenEvidence {
    const g = this.gate;
    // One that is refused is named too, in its place, and says why when it is opened.
    const own = g ? orderedArtifacts(g) : [];
    // Where the workflow picks nothing to show, the changes of the agents before the gate are part of what it is about.
    const picked = own.some((f) => f !== g?.artifact && baseName(f) !== 'gate.md' && baseName(f) !== 'prompt.md');
    const before = (n: NodeView) => orderedArtifacts(n).flatMap((file) => {
      if (baseName(file) === 'diff.patch') return [{ file, extra: true }];
      return file === n.artifact || n.refused_artifacts?.some((r) => r.file === file) ? [{ file, extra: false }] : [];
    });
    const all = [...own.map((file) => ({ file, extra: false })), ...this.before().flatMap(before)];
    const files = all.filter((f, i) => baseName(f.file) !== 'prompt.md' && all.findIndex((x) => x.file === f.file) === i);
    return withSeen(this.known, { picked, files });
  }

  private nameOf(file: string): string {
    const base = baseName(file);
    if (base === 'gate.md') return 'Review file';
    if (base === 'integration.diff') return 'Integration diff';
    const at = /\/nodes\/([^/]+)\/iter-(\d+)\/[^/]+$/.exec(file);
    return at ? `${this.labelOf(at[1]!)} ${wordOf(base)}${at[2] === '1' ? '' : ` · iter ${at[2]}`}` : base;
  }

  get summary(): string[] {
    const detail = this.gate?.detail?.trim();
    const told = this.review === null
      ? this.before().map((n) => `${n.label}: ${[n.status, n.detail?.split('\n')[0]].filter(Boolean).join(' · ')}`)
      : excerpt(this.review);
    // The review has it on lines of its own.
    const words = (t: string) => t.replace(/[;\s]+/g, ' ');
    return detail && !words(this.review ?? '').includes(words(detail.replace(/^discussion: /, ''))) ? [detail, ...told] : told;
  }

  /** Why somebody has to decide: what the steps before the gate said, and which ways back ran out. */
  get reasons(): { said: string[]; more: string[] } {
    const gate = this.gate;
    const from = this.before().filter((n) => n.detail?.trim() && !n.detail.startsWith('/'));
    const own = gate?.detail?.trim().split('\n')[0];
    const said = [...(own ? [own] : []), ...from.map((n) => `${from.length > 1 || n.type === 'shell' ? `${n.label}: ` : ''}${n.detail!.trim().split('\n')[0]}`)];
    const { edges, transitions } = this.lastWaiting;
    const last = (transitions ?? []).filter((t) => t.kind === 'exhausted');
    const ran = (gate?.arrivals ? gate.arrivals.flatMap(sources).filter((d) => d.kind === 'exhausted') : last).map((d) => d.edgeId);
    const more = edges.filter((e) => e.on_exhausted === this.node && ran.includes(e.id)).map((e) => `${this.labelOf(e.to)} used ${(e.max ?? 1) === 1 ? 'its only retry' : `all ${e.max} retries`}.`);
    return said.length || more.length ? { said, more: [...new Set(more)] } : { said: [], more: this.summary.slice(0, 4) };
  }

  /** Whether `snap` is of the very run that this was opened on. */
  isOf(snap: Pick<RunSnapshot, 'run_id' | 'repo' | 'started_at'>): boolean {
    return sameRun({ run_id: this.runId, repo: this.repo, started_at: this.startedAt }, snap);
  }

  /** Null: the daemon does not have the run any more. */
  observe(snap: RunSnapshot | null): void {
    const p = this.phase;
    if (p.kind === 'stale' || p.kind === 'decided') return;
    const waits = snap && this.isOf(snap) && attentionNode(snap, { node_id: this.node, iter: this.iter, pending_gate: true });
    if (waits) {
      this.lastWaiting = snap;
      this.known = this.seen;
    }
    const why = waits ? null : this.whyGone(snap);
    if (p.kind === 'sending') { // the answer settles it
      // Once it is another run, what that one says later is not about this decision.
      if (p.goneWhy === OTHER_RUN) return;
      const changed = p.from.kind === 'confirming' && (p.goneWhy === CHANGED || this.termsOf(p.choice.id) !== p.terms);
      // Also when it is as it was again: the user confirmed neither the change nor the way back.
      if (changed && p.from.kind === 'confirming') p.from.acked = false;
      p.goneWhy = why ?? (changed ? CHANGED : null);
    }
    else if (why) this.phase = { kind: 'stale', why };
    else if (p.kind === 'confirming' && this.termsOf(p.choice.id) !== p.terms) this.changed(p.choice);
  }

  /** All that a choice of the waiting gate stands for now, as one text. Null: it is not offered. */
  private termsOf(id: string): string | null {
    const g = this.gate;
    const c = g?.choices?.find((x) => x.id === id);
    if (!g || !c) return null;
    const ways = this.waysOf(id).map((w) => [w.id, w.to?.type ?? null, w.to?.outcome ?? null, w.loop, w.over, w.stops]);
    return JSON.stringify([c.label, c.landing, c.note, ways, g.detail ?? null, g.arrivals ?? null, this.lastWaiting.overrides]);
  }

  /** What was to be confirmed is not what the choice does now: it is to be picked, and accepted, anew. */
  private changed({ id }: ChoiceRow): void {
    const now = this.choices.find((c) => c.id === id);
    if (!now) return void (this.phase = { kind: 'stale', why: 'the choice that you made is not offered any more' });
    this.phase = firstStep(now);
    this.notice = { text: 'What you would confirm changed: review it again', error: true };
  }

  private whyGone(snap: RunSnapshot | null): string {
    if (!snap) return 'the run has ended';
    if (!this.isOf(snap)) return OTHER_RUN;
    if (snap.state === 'ended') return `the run has ended${snap.detail ? ` (${snap.detail})` : ''}`;
    const n = snap.nodes.find((x) => x.id === this.node);
    if (!n) return 'this gate is no longer in the run';
    return n.iter === this.iter ? `this gate no longer waits (${n.status})` : `this gate moved on to iter ${n.iter}`;
  }

  pick(id: string): GateDecide['params'] | null {
    const p = this.phase;
    const choice = this.choices.find((c) => c.id === id);
    if (!choice || (p.kind !== 'choosing' && p.kind !== 'writing')) return null;
    this.notice = null;
    if (choice.feedback === 'none') return this.send(choice, p);
    this.phase = { kind: 'writing', choice };
    return null;
  }

  write(text: string): void {
    if (this.phase.kind !== 'writing') return;
    this.draft = text;
    this.notice = null;
  }

  submit(): GateDecide['params'] | null {
    const p = this.phase;
    if (p.kind !== 'writing' && p.kind !== 'confirming') return null;
    if (p.kind === 'writing' && p.choice.feedback === 'required' && !this.draft.trim()) return this.refuse(`"${p.choice.label}" needs feedback: write it first`);
    if (p.kind === 'confirming' && p.audit.ackRequired && !p.acked) return this.refuse('No tests ran at this commit: press A to accept that, then y');
    return this.send(p.choice, p);
  }

  private refuse(text: string): null {
    this.notice = { text, error: true };
    return null;
  }

  noteFor(choice: ChoiceRow): string | null {
    return choice.feedback === 'none' ? null : this.draft.trim() || null;
  }

  private send(choice: ChoiceRow, from: Choosing | Writing | Confirming): GateDecide['params'] {
    this.notice = null;
    this.phase = { kind: 'sending', choice, from, goneWhy: null, terms: this.termsOf(choice.id) };
    // The first step never claims a commit: only the daemon says what needs a confirm, and for which one.
    const audit = from.kind === 'confirming' ? from.audit : null;
    return {
      run_id: this.runId, node: this.node, iter: this.iter, choice: choice.id, note: this.noteFor(choice),
      confirm_sha: audit?.token ?? null, ...(audit ? { audit_version: audit.version } : {}), ...(audit?.ackRequired ? { ack_untested: audit.token } : {}),
      expected_repo: this.repo, expected_started_at: this.startedAt ?? '',
    };
  }

  acknowledge(on: boolean): void {
    if (this.phase.kind !== 'confirming' || !this.phase.audit.ackRequired) return;
    this.phase.acked = on;
    this.notice = null;
  }

  back(): boolean {
    if (this.phase.kind !== 'confirming') return false;
    this.notice = null;
    this.phase = firstStep(this.phase.choice);
    return true;
  }

  /** From the feedback to the choices. What was written stays for when it is picked again. */
  unpick(): boolean {
    if (this.phase.kind !== 'writing') return false;
    this.notice = null;
    this.phase = { kind: 'choosing' };
    return true;
  }

  answered(r: GateDecide['result']): void {
    const p = this.phase;
    if (p.kind !== 'sending') return;
    if (r.ok) this.phase = { kind: 'decided', choice: p.choice };
    else if (p.goneWhy && p.goneWhy !== CHANGED) this.phase = { kind: 'stale', why: p.goneWhy };
    else if (p.goneWhy || p.terms !== this.termsOf(p.choice.id)) this.changed(p.choice);
    else {
      this.phase = { kind: 'confirming', choice: p.choice, audit: { ...auditOf(r.needs_confirm), then: this.wordsOf(r.needs_confirm.routes) }, acked: false, terms: p.terms };
      if (p.from.kind === 'confirming') this.notice = { text: 'What you confirm has changed: read it again', error: true };
    }
  }

  /** The request failed. It may still have arrived, so nothing here says that nothing was decided. */
  failed(message: string): void {
    const p = this.phase;
    if (p.kind !== 'sending') return;
    // Back to the first step even from the confirm: its commit may be an old one now.
    if (p.goneWhy === CHANGED) this.changed(p.choice);
    else this.phase = p.goneWhy ? { kind: 'stale', why: p.goneWhy } : firstStep(p.choice);
    this.notice = { text: message, error: true };
  }
}

const firstStep = (choice: ChoiceRow): Choosing | Writing => (choice.feedback === 'none' ? { kind: 'choosing' } : { kind: 'writing', choice });

function auditOf(info: ConfirmInfo): Omit<LandingAudit, 'then'> {
  const { integration_sha: sha, branch, commit_count: n } = info;
  return {
    version: info.audit_version,
    question: info.question,
    branch: sha && branch,
    base: info.base_sha,
    sha,
    commits: sha && branch ? `${n ?? '?'} ${n === 1 ? 'commit' : 'commits'} over ${branch}` : null,
    diff: info.diff_status,
    tests: info.tests.status,
    outcomes: info.tests.outcomes.map((o) => ({ ...o })),
    overrides: info.overrides,
    ackRequired: info.requires_ack,
    token: sha ?? 'none',
  };
}

/** What there is to say of the diff to review; null: it is as one expects it. */
export function diffWord(d: DiffStatus | null): string | null {
  if (d?.status === 'failed') return `could not be generated: ${d.error}`;
  return d?.empty ? 'empty: nothing changed' : null;
}

function excerpt(review: string): string[] {
  const out: string[] = [];
  let skip = false;
  let title = false; // a long one goes on in the next line
  for (const line of review.split('\n')) {
    title = line.startsWith('# ') || (title && !!line.trim());
    if (line.startsWith('## ')) skip = /^## (Review|Choices|Previous decision|Files)\b/.test(line);
    if (skip || title || line.startsWith('## ') || /^ +- (output|diff|log|human note): \//.test(line) || line.trim() === 'handoff:') continue;
    const text = line.replace(/\*\*|`/g, '').replace(/\b([0-9a-f]{10})(?:[0-9a-f]{30}|[0-9a-f]{54})\b/g, '$1').replace(/^ {4}/, '  ').trimEnd();
    if (text) out.push(text);
  }
  return out;
}
