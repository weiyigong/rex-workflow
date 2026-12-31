/**
 * `rex-wf` (no args) and `rex-wf canvas` with no single active run: the Home screen. One scrollable
 * list of what needs you, active runs, this repo's workflows, ways to create one, and recent runs.
 *
 * Home never acts in place: `run()` resolves to a HomeExit and the CLI (runHome) performs that step
 * in the same terminal (canvas, editor, pager, `rex-wf run`), then shows Home again. So it works the
 * same inside or outside Rex. The daemon is contacted only while an active run exists, and never started by
 * looking at Home: opening or starting a run does that.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ATTENTION, type AttentionKind, attentionKind, attentionReason, isRegistered, isStalled, repoLabels, runName, sameRun, type RunStart } from '../schema/attention.ts';
import type { FocusTarget, IpcEvent, NodeView, RunSnapshot } from '../schema/ipc.ts';
import { type IpcClient, connectDaemon } from '../engine/ipcClient.ts';
import { recheckPane } from '../engine/panes.ts';
import type { ProviderProbe } from '../engine/providers/detect.ts';
import { FORK_PROVIDERS } from '../engine/providers/index.ts';
import { type Capture, type ReplyRex, captureReply, dropDraft, newDraftDir, saveReplies } from '../engine/replies.ts';
import { RexClient } from '../engine/rexClient.ts';
import { PAGER_COPY_SH, copyForPager } from '../engine/runFiles.ts';
import { MAX_REPLIES } from '../engine/runInputs.ts';
import { type RunIndexEntry, entryPaths, readRunsIndex, sameDir } from '../engine/runsIndex.ts';
import { type AgentDefinitionInput, PROVIDERS } from '../schema/agents.ts';
import { type LaunchTemplate, MAX_CODERS, TEMPLATE_NAMES, TEMPLATE_ROLES, type TemplateName } from '../cli/new.ts';
import { type LaunchFiles, type LaunchPreview, type PreviewSource, buildPreview, previewArgs } from '../cli/preview.ts';
import { WORKFLOW_NAME_RE, activeRuns, loadRepoAgents, newRunId } from '../cli/workflowFiles.ts';
import { Screen, fit, fitApart, fitFields, fitTail, textWidth, wrap } from './buffer.ts';
import { MORE_TEMPLATES, Readable, START_TEMPLATES, TEMPLATE_HINTS, type WorkflowCheck, type WorkflowEntry, WorkflowScan, age, firstLine, progress, recentRuns, repairHint, runFiles } from './homeData.ts';
import { ConfirmBox, NO_ROOM, blockingErrors, firstError, previewLines, slotsToPick, testParamOf } from './launchBox.ts';
import { type AgentEntry, agentEntries, installedAgents, projectAgents, saveProjectAgent } from './agentLibrary.ts';
import { AgentForm, type AgentFormResult } from './agentForm.ts';
import { AgentPicker, type AgentPick } from './agentPicker.ts';
import { PanePicker, type PickResult } from './panePicker.ts';
import { type Palette, inkOnSelected, palette } from './renderer.ts';
import { ReplyReview } from './replyReview.ts';
import { stepNames } from './shapes.ts';
import { type Key, type Mouse, Term, cleanPaste } from './term.ts';
import { type Theme, ThemeProbe } from './theme.ts';
import { type LinkState, type ListRow, type ListState, MIN_HAIRLINE_ROWS, type Rect, boxScrollKey, boxScrollWheel, chosen, clampList, clockTime, drawBox, drawHeader, drawKeys, drawList, inputKey, linkSeg, listClick, listHit, listKey, listWheel, newList, note } from './widgets.ts';


export type HomeExit =
  | { kind: 'quit' }
  | { kind: 'canvas'; runId: string; focus?: FocusTarget }
  | { kind: 'edit'; file: string }
  | { kind: 'pager'; files: string[]; root: string | null }
  /** `runId`: the id passed to `rex-wf run --run-id`, so `then: 'canvas'` knows which canvas to open. */
  | { kind: 'exec'; argv: string[]; cwd: string; then?: 'canvas'; runId?: string };

/** `run`: preview and launch a saved workflow; `new`: name one and draw it; `template`: preview that one, or pick one. */
export type HomeStart = { kind: 'run'; file: string } | { kind: 'new' } | { kind: 'template'; name?: TemplateName };

export type HomeIpc = Pick<IpcClient, 'call' | 'onEvent' | 'close'> & Partial<Pick<IpcClient, 'onClose'>>;

export interface HomeOptions {
  /** Git root of the cwd, or null outside a repo (Home then lists runs of every repo). */
  repo: string | null;
  /** The folder Home was started in when it is outside Git: open agents can still be asked from there. */
  workdir?: string;
  branch?: string | null;
  bin: string;
  /** Default: to a daemon that runs. Looking at Home starts none; a run, or the canvas of one, does. */
  connect?: () => Promise<HomeIpc>;
  rex?: { blockExists(block: string): Promise<boolean> };
  readIndex?: () => Record<string, RunIndexEntry>;
  now?: () => number;
  term?: Term;
  /** Begin with this, as if it had been picked from the list. */
  start?: HomeStart;
  /** ✓/✗ for a saved workflow (default: the CLI's validateFile). */
  validate?: (file: string) => WorkflowCheck;
  /** runs.json re-poll interval (ms). */
  pollMs?: number;
  /** Environment checked for REX_WF_NODE (default process.env). */
  env?: NodeJS.ProcessEnv;
  /** Provider detection for launch previews (default: PATH scan). */
  detect?: () => ProviderProbe[];
  /** Rex for the pane picker and pane checks (default: a RexClient, made when first needed). */
  panes?: ReplyRex;
}

type Section = 'needs' | 'active' | 'workflows' | 'start' | 'recent';

type ActResult = HomeExit | void;
type Act = () => ActResult | Promise<ActResult>;

interface Row extends ListRow {
  /** `notice`: a line above all sections. */
  kind: 'header' | 'blank' | 'info' | 'notice' | 'item';
  /** Stable identity, so the selection survives a refresh that reorders or inserts rows. */
  key: string;
  /** The run it is about: another run can have the same id, and so the same key. */
  of?: RunStart;
  section?: Section;
  /** The name, for an item. */
  text: string;
  /** What to call it when it is gone, where its text alone does not say which one it was. */
  name?: string;
  /** How it is: a glyph, its colour, and (but for a workflow and a way to start) a word. */
  mark?: { glyph: string; color: string; word?: string };
  /** Where a step is that needs somebody: this tells it from the same step of another run. */
  place?: { repo: string; run: string; iter: string };
  /** Facts about it. */
  sub?: string;
  /** What Enter does now, in the words of the footer. Null where it opens nothing. */
  does?: () => string | null;
  enter?: Act;
  run?: Act;
  edit?: Act;
  /** The editor cannot open it: `edit` only says why. */
  uneditable?: boolean;
}

type MenuItem = ListRow & { label: string; hint: string; run: Act };

/** `back`: where Esc goes (default: the list). */
type Mode =
  | { kind: 'normal' }
  | { kind: 'help' }
  | { kind: 'menu'; title: string; items: MenuItem[]; list: ListState; back?: () => void }
  /** `submit` returns 'stay' to keep the prompt open (the error is flashed above it). */
  | { kind: 'input'; title: string; buf: string; required?: string; back?: () => void; submit: (text: string) => ActResult | 'stay' | Promise<ActResult | 'stay'> }
  | { kind: 'busy'; text: string }
  | { kind: 'panes'; picker: PanePicker; done: (r: Exclude<PickResult, null>) => ActResult | Promise<ActResult> }
  | { kind: 'agents'; picker: AgentPicker; done: (r: Exclude<AgentPick, null>) => ActResult | Promise<ActResult> }
  /** `save` throws to keep the form open (its message shows there). */
  | { kind: 'agentForm'; form: AgentForm; save: (name: string, def: AgentDefinitionInput) => ActResult | Promise<ActResult>; back: () => void }
  | { kind: 'review'; review: ReplyReview; done: (keep: boolean) => ActResult | Promise<ActResult> }
  | { kind: 'launch'; l: Launch; box: ConfirmBox };

/**
 * One launch of a workflow or a template in progress. Nothing is written until Start (which execs `rex-wf run`
 * with these flags) or Save as workflow (which writes `preview.workflow_json`).
 */
interface Launch {
  /** A template's opts never carry `providers`: preview and run detect them. */
  source: PreviewSource;
  title: string;
  params: Record<string, string>;
  /** Attach slot → picked block (only ever passed as --bind; never saved). */
  bindings: Record<string, string>;
  labels: Record<string, string>;
  /** Only for `synthesize`: the folder of copied replies, and the tabs they came from (never to be written to). */
  replies?: { dir: string; sources: string[] };
  preview: LaunchPreview;
  /** Asked at Start, kept if a pane must be picked again. */
  task: string | null;
}

const CLOSED = Symbol('home closed');
/** Columns: the marker of the selected row, the glyph, a name with nothing between, a name after the word of a state. */
const GLYPH_X = 2;
const NAME_X = 4;
const STATE_NAME_X = 14;
/** From a name to what is said about it, where the names are short. */
const HINT_GAP = 10;
/** A reason that has less than this says nothing. */
const MIN_REASON = 10;

type Item = Omit<Row, 'kind' | 'selectable' | 'section'> & { selectable?: false };

/** One run, by all that is known of it: when it began may be told in one place only. */
const known = (a: RunStart, b?: RunStart | null): RunStart => (a.started_at || !b ? a : b);

/** Templates whose parallel roles `--coders` sizes (the others take their coders through --role). */
const SCALED = new Set<LaunchTemplate>(['panel', 'team', 'gated', 'race', 'lead']);
const CODER_NODE = /^(panel|coder|helper)_\d+$/;
const CANCELLED = 'cancelled: nothing was started or written';

export class HomeApp {
  private readonly o: HomeOptions;
  private readonly term: Term;
  private readonly scr = new Screen(80, 24);
  private readonly connect: () => Promise<HomeIpc>;
  private readonly rex: { blockExists(block: string): Promise<boolean> };
  private readonly readIndex: () => Record<string, RunIndexEntry>;
  private readonly now: () => number;
  private readonly scan: WorkflowScan | null;
  private p: Palette = palette(true);
  private readonly themes = new ThemeProbe();
  private mode: Mode = { kind: 'normal' };
  private message: { text: string; error: boolean; at: number } | null = null;
  /** The place in the list: of the selected row while there is one, and else of where it was. */
  private list: ListState = newList();
  /**
   * What the user is on. Once it was seen gone it has no key, and nothing is selected until somebody selects, also when it
   * comes back: no key opens what was not chosen. Null: nothing was listed yet.
   */
  private sel: { key: string | null; of?: Row['of']; name: string } | null = null;
  /** The wheel has the list, until something is selected again. */
  private wheeled = false;
  private rows: Row[] = [];
  private index: Record<string, RunIndexEntry> = Object.create(null);
  /** What the daemon said of each run. Null: it has none with that id. */
  private snaps = new Map<string, RunSnapshot | null>();
  /**
   * Which run of the daemon each one of the registry is, as first seen while it was active. Their starts can differ a
   * little, but from then on the daemon has to go on telling the same one, also when it ends: another start is another
   * run, however close.
   */
  private readonly paired = new Map<string, { entry: RunStart; run: RunStart }>();
  /** Runs that ended, as the registry has them, whose id another run was seen to have. That holds until the registry has another one. */
  private readonly outdated = new Map<string, RunStart>();
  /** What was pushed during each `status` call under way. */
  private readonly inFlight = new Set<Map<string, RunSnapshot | null>>();
  private workflows: WorkflowEntry[] = [];
  private readonly readable = new Readable();
  private ipc: HomeIpc | null = null;
  private connecting = false;
  /** Why there is no connection. Null as well before the first attempt has ended. */
  private daemonError: string | null = null;
  /** When the daemon last said how the runs are. */
  private seenAt: number | null = null;
  /** Why runs.json could not be read just now. What was read before stays. */
  private registryError: string | null = null;
  private menuRect: Rect | null = null;
  private closed = true;
  private restored = false;
  private fatal: unknown = null;
  private result: HomeExit = { kind: 'quit' };
  private resolveClosed: () => void = () => {};
  private closedP: Promise<void> = Promise.resolve();
  private paneClient: ReplyRex | null = null;
  /** Copied replies on their way to a launch (engine/replies.ts). */
  private draft: string | null = null;
  /** Bumped by Esc while a preview is being built: its result is then dropped. */
  private launchSeq = 0;
  /** What to begin with, once. */
  private first: HomeStart | null;

  constructor(o: HomeOptions) {
    this.o = o;
    this.term = o.term ?? new Term();
    this.connect = o.connect ?? (() => connectDaemon({ autostart: false }));
    this.rex = o.rex ?? new RexClient();
    this.readIndex = o.readIndex ?? readRunsIndex;
    this.now = o.now ?? Date.now;
    this.scan = o.repo ? new WorkflowScan(o.repo, o.validate) : null;
    this.first = o.start ?? null;
  }

  /** Show a message the next time Home is drawn (a sub-step that failed reports here). */
  notify(text: string, error = false): void {
    this.message = { text, error, at: this.now() };
  }

  /**
   * Runs until the user quits or picks something to open; may be called again afterwards (the
   * selection is kept). Whatever ends it leaves the terminal restored.
   */
  async run(): Promise<HomeExit> {
    this.closed = false;
    this.restored = false;
    this.fatal = null;
    this.result = { kind: 'quit' };
    this.mode = { kind: 'normal' };
    this.daemonError = null; // it is asked anew
    this.closedP = new Promise<void>((r) => (this.resolveClosed = r));
    // Also while the terminal settles for another app: nothing opens then.
    const onExit = () => {
      this.result = { kind: 'quit' };
      this.quit();
      this.restore();
    };
    const signals = ['SIGTERM', 'SIGHUP', 'SIGINT'] as const;
    process.on('exit', onExit);
    for (const sig of signals) process.on(sig, onExit);
    const timers: NodeJS.Timeout[] = [];
    const term = this.term;
    const onKey = (k: Key) => void this.onKey(k).catch((e: Error) => this.flash(e.message, true));
    const onMouse = (m: Mouse) => this.guard(() => this.onMouse(m));
    const onPaste = (t: string) => this.guard(() => this.onPaste(t));
    const onResize = ({ cols, rows }: { cols: number; rows: number }) => this.guard(() => (this.scr.resize(cols, rows), this.render()));
    const setTheme = (t: Theme | null) => t && (this.p = palette(t.dark, t));
    const onTheme = (dark: boolean) => void (this.closed || this.themes.read(term, dark).then((t) => this.guard(() => setTheme(t) && this.render())));
    try {
      term.on('theme', onTheme);
      term.enter();
      // Each time it opens: the theme may have changed while a canvas had the terminal.
      setTheme(await this.untilClosed(this.themes.read(term, null, 400)));
      this.scr.resize(term.cols, term.rows);
      term.on('key', onKey);
      term.on('mouse', onMouse);
      term.on('paste', onPaste);
      term.on('resize', onResize);
      term.on('hangup', onExit);
      this.refresh();
      this.maybeConnect();
      this.render();
      this.begin();
      timers.push(setInterval(() => void this.tick().catch((e: Error) => this.flash(e.message, true)), this.o.pollMs ?? 2000));
      timers.push(
        setInterval(
          () =>
            this.guard(() => {
              if (this.message && this.now() - this.message.at > 6000) {
                this.message = null;
                this.render();
              }
            }),
          1000,
        ),
      );
      await this.closedP;
    } catch (e) {
      if (e !== CLOSED) this.fatal ??= e;
    } finally {
      for (const t of timers) clearInterval(t);
      this.quit();
      this.ipc?.close();
      this.ipc = null;
      term.off('theme', onTheme);
      term.off('key', onKey);
      term.off('mouse', onMouse);
      term.off('paste', onPaste);
      term.off('resize', onResize);
      if (!this.restored) await term.settle();
      this.restore();
      term.off('hangup', onExit);
      process.off('exit', onExit);
      for (const sig of signals) process.off(sig, onExit);
    }
    if (this.fatal) throw this.fatal;
    return this.result;
  }

  private async untilClosed<T>(p: Promise<T>): Promise<T> {
    const r = await Promise.race([p, this.closedP.then(() => CLOSED)]);
    if (r === CLOSED) throw CLOSED;
    return r as T;
  }

  private guard(fn: () => unknown): void {
    try {
      fn();
    } catch (e) {
      this.flash((e as Error)?.message ?? String(e), true);
    }
  }

  /**
   * End run(). Synchronous and idempotent. The terminal is restored at once, unless something else opens in
   * it: then run() does that, once the terminal owes Home no reply.
   */
  private quit(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.result.kind === 'quit') this.restore();
    this.resolveClosed();
  }

  /** Synchronous and idempotent: also for a process that exits. */
  private restore(): void {
    if (this.restored) return;
    this.restored = true;
    const left = this.result.kind !== 'exec' ? this.dropDraft() : null; // else the started command still reads it
    this.term.leave();
    if (left) process.stderr.write(`rex-wf: ${left}\n`);
  }

  private exit(e: HomeExit): void {
    this.result = e;
    this.quit();
  }

  private flash(text: string, error = false): void {
    this.message = { text, error, at: this.now() };
    this.render();
  }

  // ---------------------------------------------------------------------------
  // Data
  // ---------------------------------------------------------------------------

  private active(repo = this.o.repo): RunIndexEntry[] {
    return activeRuns(this.index, repo).sort((a, b) => b.started_at.localeCompare(a.started_at));
  }

  /** Re-read runs.json and the workflows folder (validation is cached per file version). */
  private refresh(): void {
    const before = this.index;
    try {
      this.index = this.readIndex();
      this.registryError = null;
      // Of a run that is not active any more nothing is told, and a daemon that is not there has nothing newer than the registry.
      const live = new Map(this.active(null).map((e) => [e.run_id, e]));
      for (const [id, s] of [...this.snaps]) {
        const e = live.get(id);
        if (!e && s && this.index[id] && this.reused(this.index[id])) continue;
        if (!e || (s ? !this.ipc && !isRegistered(e, s) : before[id] && !sameRun(before[id], e))) this.snaps.delete(id);
      }
      const listed = (e: RunStart) => !!this.index[e.run_id] && sameRun(e, this.index[e.run_id]!);
      for (const [id, { entry }] of [...this.paired]) if (!listed(entry)) this.paired.delete(id);
      for (const [id, e] of [...this.outdated]) if (!listed(e)) this.outdated.delete(id);
    } catch (e) {
      this.registryError = firstLine((e as Error).message);
    }
    this.workflows = this.scan?.read() ?? [];
    this.readable.forget(); // a report may have been written since
  }

  /** Connect to the daemon in the background, only while an active run exists. */
  private maybeConnect(): void {
    if (this.closed || this.ipc || this.connecting || !this.active(null).length) return;
    this.connecting = true;
    void (async () => {
      const p = this.connect();
      let c: HomeIpc | null = null;
      try {
        c = await this.untilClosed(p);
        c.onEvent((e) => this.guard(() => this.onIpcEvent(e)));
        await this.untilClosed(c.call('subscribe', {})); // before `status`, so that no change falls between them
        const snaps = await this.untilClosed(this.readSnaps(c));
        this.ipc = c;
        this.daemonError = null;
        this.setSnaps(snaps);
        const now = c;
        c.onClose?.(() => this.guard(() => this.lost(now, 'daemon connection closed')));
      } catch (e) {
        if (e === CLOSED) {
          if (c) c.close();
          else p.then((x) => x.close(), () => undefined);
          return;
        }
        c?.close();
        const { code, message } = e as NodeJS.ErrnoException;
        this.daemonError = code === 'ENOENT' || code === 'ECONNREFUSED' ? 'it is not running; opening a run starts it' : firstLine(message);
      } finally {
        this.connecting = false;
      }
      this.render();
    })();
  }

  /** A connection that ended says nothing any more, and nothing asks it again while no run is active. */
  private lost(c: HomeIpc, why: string): void {
    if (this.closed || this.ipc !== c) return;
    this.ipc = null;
    this.daemonError = firstLine(why);
    c.close();
    this.render();
  }

  /**
   * All runs of the daemon, and that it has none of the other active ones. What it pushed since it was asked is newer
   * than its answer. Both can come in one chunk, and the push is then handled before whoever awaits the answer goes on.
   */
  private async readSnaps(c: HomeIpc, timeoutMs?: number): Promise<Map<string, RunSnapshot | null>> {
    const pushed = new Map<string, RunSnapshot | null>();
    this.inFlight.add(pushed);
    try {
      const asked = this.active(null).map((e) => [e.run_id, null] as const);
      const { runs } = await c.call('status', {}, timeoutMs);
      return new Map([...asked, ...runs.map((s) => [s.run_id, s] as const), ...pushed]);
    } finally {
      this.inFlight.delete(pushed);
    }
  }

  private setSnaps(snaps: Map<string, RunSnapshot | null>): void {
    this.snaps = snaps;
    this.seenAt = this.now();
  }

  private onIpcEvent(e: IpcEvent): void {
    if (this.closed || (e.event !== 'run_update' && e.event !== 'run_removed')) return;
    const snap = e.event === 'run_update' ? e.snapshot : null;
    // What was selected of it is gone, also where its row stays until the registry was read again. A run that ended has a row of its own.
    if (!snap && this.sel?.of?.run_id === e.run_id && this.index[e.run_id]?.status === 'active') this.lose();
    for (const snaps of [this.snaps, ...this.inFlight]) snaps.set(e.run_id, snap);
    this.seenAt = this.now();
    this.render();
  }

  /** The 2 s poll: new / ended runs, workflow edits, a daemon that went away, our pane closing. */
  private async tick(): Promise<void> {
    if (this.closed) return;
    const self = process.env.REX_BLOCK;
    if (self && !(await this.rex.blockExists(self).catch(() => true))) return this.quit();
    if (this.closed) return;
    this.refresh();
    this.render(); // the daemon may take its time, and a click is for what is on the screen
    const c = this.ipc;
    if (c && this.active(null).length) {
      try {
        const snaps = await this.readSnaps(c, 3000);
        if (this.ipc === c) this.setSnaps(snaps);
      } catch (e) {
        this.lost(c, (e as Error).message);
      }
    }
    // Drawn first: an attempt that fails at once, as every one does without a daemon, is not worth a flicker.
    this.render();
    this.maybeConnect();
  }

  // ---------------------------------------------------------------------------
  // Rows
  // ---------------------------------------------------------------------------

  private link(): LinkState {
    if (this.ipc) return 'live';
    return this.connecting || (this.daemonError === null && this.active(null).length) ? 'connecting' : 'offline';
  }

  /** What the daemon said is shown, and it is not there any more. */
  private stale(): boolean {
    return !this.ipc && this.daemonError !== null;
  }

  private pairOf(e: RunIndexEntry): RunStart | null {
    const pair = this.paired.get(e.run_id);
    return pair && sameRun(pair.entry, e) ? pair.run : null;
  }

  /**
   * What the daemon said of a run in the registry. Not of another run that has its id now: one of the two is behind then,
   * and as a run is opened by its id alone, neither is offered until both agree.
   */
  private snapOf(e: RunIndexEntry): RunSnapshot | null {
    const s = this.snaps.get(e.run_id);
    if (!s || !isRegistered(e, s)) return null;
    const known = this.pairOf(e);
    if (known && !sameRun(known, s)) return null;
    if (!known?.started_at) this.paired.set(e.run_id, { entry: e, run: { run_id: s.run_id, repo: s.repo, started_at: s.started_at } });
    return s;
  }

  /**
   * The daemon told of another run with the id of `e`, which ended: what there is to read under that id is of the other
   * one. Not if that began before `e`: then `e` is the one that took the id, and the daemon, or what is left of it, is behind.
   */
  private reused(e: RunIndexEntry): boolean {
    const s = this.snaps.get(e.run_id);
    const behind = !!s?.started_at && Date.parse(s.started_at) < Date.parse(e.started_at);
    const pair = this.pairOf(e);
    if (s && !behind && !sameRun(pair?.started_at ? pair : e, s)) this.outdated.set(e.run_id, e);
    const old = this.outdated.get(e.run_id);
    return !!old && sameRun(old, e);
  }

  private buildRows(): Row[] {
    const rows: Row[] = [];
    const p = this.p;
    const { repo } = this.o;
    const plain = (kind: Exclude<Row['kind'], 'item'>, key: string, text: string, section?: Section) => rows.push({ kind, key, text, section, selectable: false });
    /** A section without rows is not there at all. */
    const section = (id: Section, title: string, items: Item[], info: string[] = []) => {
      if (!items.length && !info.length) return;
      if (rows.length) plain('blank', `blank:${id}`, '');
      plain('header', `header:${id}`, title, id);
      for (const r of items) rows.push({ kind: 'item', selectable: true, section: id, ...r });
      info.forEach((text, i) => plain('info', `info:${id}:${i}`, text, id));
    };
    const lines = (text: string, x: number) => wrap(text, Math.max(10, this.scr.cols - 1 - x));
    const inbox = this.active(null);
    const active = this.active();
    const recent = recentRuns(this.index, repo);
    const labels = repoLabels([...inbox, ...recent].map((e) => e.repo).concat(repo ?? []));
    const labelOf = (r: string) => labels.get(r) ?? path.basename(r);
    const stale = this.stale();
    const tone = (color: string) => (stale ? p.dim : color);

    const needs: Item[] = [];
    for (const e of inbox) {
      const s = this.snapOf(e);
      if (!s || s.state === 'ended') continue;
      const mark = (kind: AttentionKind) => ({ ...ATTENTION[kind], color: tone(p[ATTENTION[kind].tone]) });
      const place = { repo: labelOf(e.repo), run: runName(s) };
      const of = known(e, s);
      const does = () => 'canvas';
      if (isStalled(s)) {
        needs.push({
          key: `needs:${s.run_id}:stalled`, of, text: s.workflow, name: s.run_id, mark: mark('stalled'), place: { ...place, iter: '' },
          sub: 'open the canvas to recover', does, enter: () => ({ kind: 'canvas', runId: s.run_id }),
        });
      }
      const names = stepNames(s.nodes);
      for (const n of s.nodes) {
        const kind = attentionKind(n);
        if (!kind) continue;
        const step = names.get(n.id)!;
        const focus = { node_id: n.id, iter: n.iter, ...(n.type === 'gate' && n.status === 'waiting on you' ? { pending_gate: true } : {}) };
        const why = attentionReason(n);
        needs.push({
          key: `needs:${s.run_id}:${n.id}:${n.iter}`, of, text: step, name: `${step} of ${s.run_id}`, mark: mark(kind), place: { ...place, iter: ` #${n.iter}` },
          ...(why === n.status ? {} : { sub: why }), does, enter: () => ({ kind: 'canvas', runId: s.run_id, focus }),
        });
      }
    }
    /** The daemon is there and has no such run. While it is not, nothing is known of the run. */
    const absent = (e: RunIndexEntry) => !!this.ipc && this.snaps.get(e.run_id) === null;
    const unknown = inbox.some((e) => !this.snapOf(e) && !absent(e));
    const unreached = this.daemonError !== null && !this.ipc;

    if (this.registryError !== null) lines(`⚠ The registry of runs cannot be read, so runs may be missing or old: ${this.registryError}`, GLYPH_X).forEach((text, i) => plain('notice', `notice:registry:${i}`, text));
    if (stale && this.seenAt !== null && (needs.length || active.some((e) => this.snapOf(e)))) plain('notice', 'notice:stale', `Last known, ${clockTime(this.seenAt)}. The daemon is offline.`);

    section('needs', 'Needs you', needs, !unknown ? [] : lines(unreached ? `daemon not reachable (${this.daemonError}); retrying…` : 'checking the active runs…', NAME_X));

    section('active', 'Active runs', active.map((e) => {
      const s = this.snapOf(e);
      const other = !s && !!this.snaps.get(e.run_id);
      const gone = absent(e);
      const mark = !s ? { glyph: '○', word: gone || other ? 'unknown' : 'active', color: p.dim }
        : s.state === 'paused' ? { glyph: '‖', word: 'paused', color: tone(p.needs) }
        : s.state === 'ended' ? { glyph: '■', word: 'ended', color: p.dim } : { glyph: '●', word: s.state, color: tone(p.working) };
      const sub = [...(repo ? [] : [labelOf(e.repo)]), ...(s ? [progress(s)] : []), ...(s?.detail ? [s.detail] : []), ...(gone ? ['the daemon does not have it'] : other ? ['the daemon has another run with this id'] : [])].join(' · ');
      return {
        key: `run:${e.run_id}`, of: known(e, s), text: runName(s ?? e), mark, sub,
        ...(other ? { selectable: false } : { does: () => 'canvas', enter: () => ({ kind: 'canvas', runId: e.run_id }) }),
      };
    }));

    section('workflows', 'Workflows', this.workflows.map((w) => ({
      // By its path alone: the editor saves a new file in its place, so nothing else tells one that was edited from one that was made anew.
      key: `wf:${w.file}`,
      text: w.base,
      mark: w.ok ? { glyph: '✓', color: p.ok } : { glyph: '✗', color: p.error },
      sub: w.ok ? w.shape : ['invalid', ...(w.error ? [w.error] : [])].join(' · '),
      does: () => (w.ok ? 'preview' : null),
      enter: () => this.runFlow(w),
      run: () => this.runFlow(w),
      edit: () => (w.editable ? { kind: 'edit', file: w.file } : this.flash(repairHint(w), true)),
      uneditable: !w.editable,
    })));

    if (!repo) {
      if (rows.length) plain('blank', 'blank:git', '');
      lines('Not in a Git repository: cd into one to see and run its workflows.', GLYPH_X).forEach((text, i) => plain('notice', `notice:git:${i}`, text));
    }
    const way = (id: string, text: string, sub: string, does: string, enter: Act) => ({ key: `start:${id}`, text, sub, mark: { glyph: '+', color: p.dim }, does: () => does, enter });
    const combine = way('replies', 'Combine replies…', 'one agent combines what open agents already answered', 'choose a tab', () => this.combineReplies());
    section('start', 'Start', [
      ...(repo ? [
        ...START_TEMPLATES.map((t) => way(t, `${t[0]!.toUpperCase()}${t.slice(1)}`, TEMPLATE_HINTS[t], t === 'solo' ? 'preview' : 'choose agents', () => this.openTemplate(t))),
        way('more', 'More…', MORE_TEMPLATES.join(', '), 'list templates', () => this.templateMenu()),
        way('new', 'New…', 'name a workflow, then draw it', 'name it', () => this.newWorkflow()),
        combine,
      ] : this.o.workdir ? [
        way('ask', 'Ask open agents…', 'agents open in Rex answer; one of them writes the report', 'pick agents', () => this.askOpenAgents()),
        way('attach', 'Discuss between open agents…', 'two agents open in Rex trade rounds → report', 'pick agents', () => this.openLaunch({ kind: 'template', name: 'discuss', opts: { attach: true } }, 'discuss')),
        combine,
      ] : []),
      way('demo', 'Try demo', 'a sample run with fake agents', 'start the demo', () => ({ kind: 'exec', argv: [this.o.bin, 'demo'], cwd: repo ?? process.cwd() })),
    ]);

    section('recent', 'Recent', recent.filter((e) => !this.reused(e)).map((e) => ({
      key: `recent:${e.run_id}`, of: e, text: runName(e), mark: { glyph: '■', word: 'ended', color: p.dim },
      sub: [...(repo ? [] : [labelOf(e.repo)]), age(this.now() - Date.parse(e.started_at))].filter(Boolean).join(' · '),
      does: () => (this.readable.has(e) ? 'summary' : null), enter: () => this.viewRecent(e),
    })));
    return rows;
  }

  /** Rebuild the rows. The selection is what was chosen, never a place; only a first look selects by itself. */
  private layout(): Row[] {
    const rows = (this.rows = this.buildRows());
    const { h } = this.listRect();
    const at = rows.indexOf(this.selected()!);
    if (at >= 0) {
      this.list.cursor = at;
      if (this.sel!.of) this.sel!.of = known(this.sel!.of, rows[at]!.of);
    } else this.lose();
    if (this.wheeled) this.list.scroll = Math.max(0, Math.min(this.list.scroll, rows.length - h));
    else clampList(this.list, rows, h, true);
    if (!this.sel) this.selectCursor();
    return rows;
  }

  /** What was selected is gone, for good. */
  private lose(): void {
    if (this.sel) this.sel = { key: null, name: this.sel.name };
  }

  private selectCursor(): void {
    const r = this.rows[this.list.cursor];
    if (r?.selectable) this.select(r);
  }

  private select(r: Row): void {
    this.sel = { key: r.key, of: r.of, name: r.name ?? r.text };
    this.wheeled = false;
    chosen(this.list);
  }

  private hairline(): boolean {
    return this.scr.rows >= MIN_HAIRLINE_ROWS;
  }

  private listRect(): Rect {
    const y = this.hairline() ? 2 : 1;
    return { x: 0, y, w: this.scr.cols, h: Math.max(1, this.scr.rows - y - 1) };
  }

  /** The selected row, if it is still listed. Never another one in its place. */
  private selected(): Row | null {
    const { key, of } = this.sel ?? {};
    return this.rows.find((r) => r.selectable && r.key === key && (!of || !r.of || sameRun(of, r.of))) ?? null;
  }

  private open(way: 'enter' | 'run' | 'edit'): Promise<void> | void {
    const row = this.selected();
    if (row) {
      // Scrolled away: shown first, so that nothing opens that nobody sees.
      const { cursor, scroll } = this.list;
      if (this.wheeled && (cursor < scroll || cursor >= scroll + this.listRect().h)) {
        this.wheeled = false;
        return this.render();
      }
      return this.act(row[way]);
    }
    const why = ' went away: choose a row';
    if (this.sel) this.flash(fit(this.sel.name, Math.max(8, this.scr.cols - 2 - why.length)) + why, true);
  }

  /** Whether `k` moves the selection. Without one, the first step only selects what is nearest to where it was. */
  private move(k: Key): boolean {
    const step = (k.kind === 'key' && (k.name === 'up' || k.name === 'down')) || (k.kind === 'char' && !k.ctrl && !k.alt && (k.ch === 'j' || k.ch === 'k'));
    if (step && !this.selected()) clampList(this.list, this.rows, this.listRect().h);
    else if (listKey(this.list, this.rows, k, this.listRect().h) !== 'moved') return false;
    this.selectCursor();
    return true;
  }

  // ---------------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------------

  private begin(): void {
    const start = this.first;
    this.first = null;
    if (!start) return;
    void this.act(() => {
      if (!this.o.repo) return this.flash('this needs a Git repository', true);
      if (start.kind === 'new') return this.newWorkflow();
      if (start.kind === 'template') return start.name ? this.openTemplate(start.name) : this.templateMenu();
      // The file itself first: another one may be a link to it.
      const file = path.resolve(start.file);
      const w = this.workflows.find((x) => path.resolve(x.file) === file) ?? this.workflows.find((x) => sameDir(x.file, file));
      if (!w) return this.flash(`${start.file} is not one of this repository's workflows`, true);
      this.sel = { key: `wf:${w.file}`, name: w.base };
      return this.runFlow(w);
    }).catch((e: Error) => this.flash(e.message, true));
  }

  private runFlow(w: WorkflowEntry): Promise<ActResult> | void {
    if (!w.ok) {
      // Validation also depends on things outside the file (native agent profiles): check again
      // before refusing, so a fix made elsewhere counts without restarting Home.
      this.scan?.forget(w.file);
      this.workflows = this.scan?.read() ?? [];
      w = this.workflows.find((x) => x.file === w.file) ?? w;
    }
    if (!w.editable) return this.flash(repairHint(w), true);
    if (!w.ok) return this.flash(`${w.base} is invalid${w.error ? `: ${w.error}` : ''} (e edits it)`, true);
    // Same refusal as `rex-wf run` (which still enforces it: exec keeps REX_WF_NODE), said before the preview.
    if (this.nested()) return;
    return this.openLaunch({ kind: 'file', path: w.file }, w.base);
  }

  /** Flashes and returns true inside a workflow node pane (REX_WF_NODE): runs do not nest. */
  private nested(): boolean {
    const node = (this.o.env ?? process.env).REX_WF_NODE;
    if (node) this.flash(`workflow runs do not nest: this terminal is workflow node "${node}" (REX_WF_NODE is set)`, true);
    return !!node;
  }

  /** A new file under .rex-wf/workflows/, or null (and an error) for a bad or taken name. */
  private workflowTarget(raw: string): string | null {
    const name = raw.trim().replace(/\.json$/, '');
    if (!WORKFLOW_NAME_RE.test(name)) {
      this.flash('a name is letters, digits, "_", "." or "-" (up to 64), starting with a letter or digit', true);
      return null;
    }
    const file = path.join(this.o.repo!, '.rex-wf', 'workflows', `${name}.json`);
    if (fs.existsSync(file)) {
      this.flash(`.rex-wf/workflows/${name}.json already exists: pick another name (or Esc, then e on it to edit)`, true);
      return null;
    }
    return file;
  }

  private newWorkflow(): void {
    this.mode = {
      kind: 'input',
      title: 'New workflow name',
      buf: '',
      required: 'type a name (Esc cancels)',
      submit: (name) => {
        const file = this.workflowTarget(name);
        return file ? { kind: 'edit', file } : 'stay';
      },
    };
    this.render();
  }

  /** To the preview of a template. Discuss and Panel first ask which agents; `back`: where Esc goes from there. */
  private openTemplate(t: TemplateName, back?: () => void): ActResult | Promise<ActResult> {
    if (t === 'discuss') return this.discussMenu(back);
    if (t === 'panel') return this.panelMenu(back);
    return this.openLaunch({ kind: 'template', name: t, opts: {} }, t);
  }

  private templateMenu(): void {
    const items: MenuItem[] = TEMPLATE_NAMES.map((t) => ({ selectable: true, label: t, hint: TEMPLATE_HINTS[t], run: () => this.openTemplate(t, () => this.templateMenu()) }));
    this.mode = { kind: 'menu', title: 'New workflow from a template', items, list: newList() };
    this.render();
  }

  /** Discuss: borrow two agents already open in Rex panes (attach slots), or start two new ones. */
  private discussMenu(back?: () => void): void {
    const items: MenuItem[] = [
      { selectable: true, label: 'Use open agents', hint: 'pick two agent panes already running in Rex', run: () => this.openLaunch({ kind: 'template', name: 'discuss', opts: { attach: true } }, 'discuss') },
      { selectable: true, label: 'Start new agents', hint: 'rex-wf starts both agents in new panes', run: () => this.openLaunch({ kind: 'template', name: 'discuss', opts: {} }, 'discuss') },
    ];
    this.mode = { kind: 'menu', title: 'Discuss: which agents?', items, list: newList(), ...(back ? { back } : {}) };
    this.render();
  }

  /** Panel: ask agents already open in Rex panes (one numbered slot each), or start new ones. */
  private panelMenu(back?: () => void): void {
    const items: MenuItem[] = [
      { selectable: true, label: 'Ask open agents', hint: 'pick the agent panes already running in Rex', run: () => this.askOpenAgents() },
      { selectable: true, label: 'Start new agents', hint: 'rex-wf starts every panelist in a new pane', run: () => this.openLaunch({ kind: 'template', name: 'panel', opts: {} }, 'panel') },
    ];
    this.mode = { kind: 'menu', title: 'Panel: which agents?', items, list: newList(), ...(back ? { back } : {}) };
    this.render();
  }

  /** `panel --attach`: pick panes until `d`, then who writes the synthesis, then the usual confirmation. */
  private askOpenAgents(): void {
    if (this.nested()) return;
    const l: Launch = { source: { kind: 'template', name: 'panel', opts: { attach: true } }, title: 'panel', params: {}, bindings: {}, labels: {}, preview: null as unknown as LaunchPreview, task: null };
    this.pickPanelist(l, []);
  }

  private pickPanelist(l: Launch, agents: string[]): void {
    const slot = `panel_${agents.length + 1}`;
    const enough = agents.length >= 2;
    const picker = new PanePicker({
      rex: this.paneRex(),
      title: `Ask open agents: pick agent ${agents.length + 1}${enough ? `, or d when done (${agents.length} chosen)` : ''}`,
      exclude: Object.values(l.bindings),
      actions: enough ? [{ key: 'd', hint: `done: ask these ${agents.length}` }] : [],
      onChange: () => this.render(),
    });
    const chosen = (list: string[]) => {
      if (l.source.kind === 'template') l.source.opts.coders = list;
      this.synthesizerMenu(l);
    };
    this.mode = {
      kind: 'panes',
      picker,
      done: (r) => {
        if (r.kind === 'action') return chosen(agents);
        if (r.kind !== 'pick') return this.flash(CANCELLED);
        l.bindings[slot] = r.pane.block_id;
        l.labels[slot] = r.pane.label;
        const next = [...agents, r.pane.provider ?? 'claude'];
        return next.length < MAX_CODERS ? this.pickPanelist(l, next) : chosen(next);
      },
    };
    void picker.refresh();
    this.render();
  }

  /** Who writes an attached panel's synthesis: one of its open agents or (in a Git repo) a new one. */
  private synthesizerMenu(l: Launch, back?: () => void): void {
    if (l.source.kind !== 'template') return;
    const opts = l.source.opts;
    const set = (synthesizer: string) => {
      opts.synthesizer = synthesizer;
      if (synthesizer !== 'new' && opts.roles) delete opts.roles.synthesize;
      return this.showLaunch(l);
    };
    const items: MenuItem[] = (opts.coders ?? []).map((c, i) => {
      const slot = `panel_${i + 1}`;
      return { selectable: true, label: `${slot}: ${l.labels[slot] ?? c}`, hint: 'this open agent; it also judges its own answer', run: () => set(slot) };
    });
    if (this.o.repo) items.push({ selectable: true, label: 'A new agent', hint: 'rex-wf starts a separate one in a scratch checkout', run: () => set('new') });
    this.mode = { kind: 'menu', title: 'Who writes the synthesis?', items, list: newList(), ...(back ? { back } : {}) };
    this.render();
  }

  /**
   * `synthesize`: copy replies that open agents already gave (one tab at a time: pick, read and trim), then
   * who combines them, then the usual confirmation. The tabs are only ever read.
   */
  private combineReplies(): void {
    if (this.nested()) return;
    this.pickReply([]);
  }

  private pickReply(kept: { capture: Capture; text: string }[], error?: string): ActResult | Promise<ActResult> {
    const n = kept.length;
    if (n === MAX_REPLIES) return this.combineMenu(kept);
    const picker = new PanePicker({
      rex: this.paneRex(),
      title: `Combine replies: copy from which tab?${n ? ` (${n} copied, d when done)` : ' (it is only read)'}`,
      exclude: kept.map((r) => r.capture.pane.block_id),
      anyHost: true,
      actions: n ? [{ key: 'd', hint: `done: combine ${n === 1 ? 'this one' : `these ${n}`}` }] : [],
      onChange: () => this.render(),
    });
    this.mode = {
      kind: 'panes',
      picker,
      done: async (r) => {
        if (r.kind === 'action') return this.combineMenu(kept);
        if (r.kind !== 'pick') return this.flash(CANCELLED);
        const seq = ++this.launchSeq;
        this.mode = { kind: 'busy', text: `Copying from "${r.pane.label}"…` };
        this.render();
        const got = await captureReply(this.paneRex(), r.pane.block_id, r.pane.label).catch((e: Error) => firstLine(e.message));
        if (seq !== this.launchSeq || this.mode.kind !== 'busy' || this.closed) return;
        if (typeof got === 'string') return this.pickReply(kept, `${got} — pick another`);
        const review = new ReplyReview(got);
        this.mode = { kind: 'review', review, done: (keep) => this.pickReply(keep ? [...kept, { capture: got, text: review.text() }] : kept) };
        this.render();
      },
    };
    void (error ? picker.fail(error) : picker.refresh());
    this.render();
  }

  /** Freeze the kept texts, then a new agent or (always outside Git) an open one that gave none of them. */
  private combineMenu(kept: { capture: Capture; text: string }[]): ActResult | Promise<ActResult> {
    const left = this.dropDraft();
    if (left) this.flash(left, true);
    const dir = (this.draft = newDraftDir());
    saveReplies(dir, kept);
    const go = (attach: boolean) => {
      const l: Launch = { source: { kind: 'template', name: 'synthesize', opts: attach ? { attach } : {} }, title: 'synthesize', params: {}, bindings: {}, labels: {}, replies: { dir, sources: kept.map((r) => r.capture.pane.block_id) }, preview: null as unknown as LaunchPreview, task: null };
      return this.showLaunch(l);
    };
    if (!this.o.repo) return go(true);
    const items: MenuItem[] = [
      { selectable: true, label: 'A new agent', hint: 'rex-wf starts one in a scratch checkout', run: () => go(false) },
      { selectable: true, label: 'An open agent', hint: 'pick one that gave none of these replies', run: () => go(true) },
    ];
    this.mode = { kind: 'menu', title: 'Who combines the replies?', items, list: newList() };
    this.render();
  }

  /** Returns what to warn of when it is still there. */
  private dropDraft(): string | null {
    const left = this.draft ? dropDraft(this.draft) : null;
    this.draft = null;
    return left;
  }

  // ---------------------------------------------------------------------------
  // Launch: preview → panes for attach slots → confirm (Start / Edit settings / Save as workflow)
  // ---------------------------------------------------------------------------

  /** Where launches run: the repo, or the folder Home was started in. */
  private dir(): string {
    return this.o.repo ?? this.o.workdir ?? process.cwd();
  }

  private paneRex(): ReplyRex {
    return (this.paneClient ??= this.o.panes ?? new RexClient({ autostart: false }));
  }

  private openLaunch(source: PreviewSource, title: string): Promise<ActResult> {
    const l = { source, title, params: {}, bindings: {}, labels: {}, preview: null as unknown as LaunchPreview, task: null };
    return this.showLaunch(l);
  }

  /** Rebuild the preview (read-only); false when it failed or Esc cancelled it meanwhile. */
  private async repreview(l: Launch): Promise<boolean> {
    const seq = ++this.launchSeq;
    this.mode = { kind: 'busy', text: `Checking what ${l.title} would do…` };
    this.render();
    let p: LaunchPreview;
    try {
      p = await buildPreview({ repo: this.dir(), source: l.source, params: l.params, bindings: l.bindings, files: launchFiles(l), rex: this.paneRex(), ...(this.o.detect ? { detect: this.o.detect } : {}) });
    } catch (e) {
      if (seq === this.launchSeq && this.mode.kind === 'busy' && !this.closed) {
        this.mode = { kind: 'normal' };
        this.flash(`preview failed: ${firstLine((e as Error).message)}`, true);
      }
      return false;
    }
    // Quit, or Esc while it ran: drop it.
    if (seq !== this.launchSeq || this.mode.kind !== 'busy' || this.closed) return false;
    l.preview = p;
    return true;
  }

  /**
   * Preview, then a picker per attach slot that needs a pane (unbound, or bound to one that is gone,
   * runs no or the wrong agent, or serves another slot: that binding is dropped and its picker says
   * why) when nothing else is wrong, then the confirm box.
   */
  private async showLaunch(l: Launch): Promise<ActResult> {
    if (!(await this.repreview(l))) return;
    return this.confirmBox(l);
  }

  /** The confirm box for l.preview (after the pickers its attach slots need), `note` flashed on it. */
  private confirmBox(l: Launch, note?: string): Promise<ActResult> | void {
    const slots = slotsToPick(l.preview);
    if (slots.length && !blockingErrors(l.preview).length) {
      for (const { slot } of slots) {
        delete l.bindings[slot];
        delete l.labels[slot];
      }
      return this.pickSlots(l, slots, 0);
    }
    this.mode = { kind: 'launch', l, box: new ConfirmBox() };
    if (note) return this.flash(note, true);
    this.message = null;
    this.render();
  }

  private pickSlots(l: Launch, slots: { slot: string; error: string | null }[], i: number): Promise<ActResult> | void {
    if (i >= slots.length) return this.showLaunch(l);
    const { slot, error } = slots[i]!;
    const step = slots.length > 1 ? ` (${i + 1} of ${slots.length})` : '';
    this.pickSlot(l, slot, error ? { step, error: `${error} — pick another` } : { step }, () => this.pickSlots(l, slots, i + 1));
  }

  /** The shared pane picker for one slot; panes picked for the other slots are not offered. */
  private pickSlot(l: Launch, slot: string, o: { step?: string; error?: string }, next: () => ActResult | Promise<ActResult>): void {
    const exclude = [...Object.entries(l.bindings).flatMap(([s, b]) => (s === slot ? [] : [b])), ...(l.replies?.sources ?? [])];
    const picker = new PanePicker({ rex: this.paneRex(), title: `${l.title}: the agent pane for slot "${slot}"${o.step ?? ''}`, exclude, onChange: () => this.render() });
    this.mode = {
      kind: 'panes',
      picker,
      done: (r) => {
        if (r.kind !== 'pick') return this.flash(CANCELLED);
        l.bindings[slot] = r.pane.block_id;
        l.labels[slot] = r.pane.label;
        return next();
      },
    };
    void (o.error ? picker.fail(o.error) : picker.refresh());
    this.render();
  }

  private backToLaunch(l: Launch): void {
    this.mode = { kind: 'launch', l, box: new ConfirmBox() };
  }

  private onLaunchKey(m: Extract<Mode, { kind: 'launch' }>, k: Key): Promise<void> | void {
    const l = m.l;
    if (boxScrollKey(m.box.scroll, k)) return this.render();
    if (k.kind === 'key' && k.name === 'esc') {
      this.mode = { kind: 'normal' };
      return this.render();
    }
    if (k.kind === 'key' && k.name === 'enter') return this.confirmed(m);
    if (k.kind !== 'char' || k.ctrl || k.alt) return;
    const c = k.ch.toLowerCase();
    if (c === 's') return this.confirmed(m);
    if (c === 'e') return this.settingsMenu(l);
    if (c === 'w') return this.saveAs(l);
    if (c === 'q' || c === 'n') {
      this.mode = { kind: 'normal' };
      return this.render();
    }
  }

  /** Start, but first show what has to be known before it. */
  private confirmed({ l, box }: Extract<Mode, { kind: 'launch' }>): Promise<void> | void {
    if (box.read) return this.act(() => this.start(l));
    if (!box.reveal()) return this.flash(NO_ROOM, true);
    this.message = null;
    this.render();
  }

  /**
   * Start: the task (asked once), a re-check of every picked pane (a gone one reopens its picker),
   * a fresh preview that must match the confirmed plan (else the new one is shown to confirm), then
   * `rex-wf run <source flags> [--bind …] --expect-plan … --input … --run-id …` in this terminal,
   * then its canvas.
   * The re-check shows a busy box: Esc there (as anywhere before the exec) starts nothing.
   */
  private async start(l: Launch): Promise<ActResult> {
    if (!l.preview.ok) return this.flash(`cannot start: ${firstError(l.preview)}`, true);
    if (this.nested()) return;
    if (l.task === null) {
      const ask = l.replies ? { title: 'What to do with the replies (empty: just combine them)' } : { title: `Task for ${l.title}`, required: 'type the task for the agents (Esc cancels)' };
      this.mode = { kind: 'input', ...ask, buf: '', back: () => this.backToLaunch(l), submit: (t) => ((l.task = t), this.start(l)) };
      return this.render();
    }
    if (Object.keys(l.bindings).length) {
      const seq = ++this.launchSeq;
      this.mode = { kind: 'busy', text: `Checking the panes for ${l.title}…` };
      this.render();
      const cancelled = () => seq !== this.launchSeq || this.mode.kind !== 'busy' || this.closed;
      for (const [slot, block] of Object.entries(l.bindings)) {
        const r = await recheckPane(this.paneRex(), block, { label: l.labels[slot] });
        if (cancelled()) return;
        // A new pane can mean another agent: the plan is confirmed again before it starts.
        if (!r.ok) return this.pickSlot(l, slot, { error: `${r.reason ?? `pane ${block} is not usable`} — pick another` }, () => this.showLaunch(l));
      }
    }
    // Start only what was confirmed: the workflow file, a repo agent, the base commit or a pane's
    // agent may have changed since. The run itself refuses another plan too (--expect-plan).
    const confirmed = l.preview.plan_sha;
    if (!(await this.repreview(l))) return;
    if (l.preview.plan_sha !== confirmed) return this.confirmBox(l, 'the plan changed since you confirmed it: check it, then Start again');
    if (!l.preview.ok) return this.confirmBox(l);
    const opts = l.source.kind === 'template' ? l.source.opts : {};
    const runId = newRunId(l.preview.workflow.name);
    const argv = [this.o.bin, 'run', ...previewArgs(l.source, opts, l.params, l.bindings, undefined, launchFiles(l)), `--expect-plan=${l.preview.plan_sha}`, `--input=${l.task}`, `--run-id=${runId}`];
    return { kind: 'exec', argv, cwd: this.dir(), then: 'canvas', runId };
  }

  /** Edit settings: the agent per role (templates), the coders, the test command; each re-previews. */
  private settingsMenu(l: Launch): void {
    const p = l.preview;
    const items: MenuItem[] = [];
    const item = (label: string, hint: string, run: Act) => items.push({ selectable: true, label, hint, run });
    if (l.source.kind === 'template') {
      const src = l.source;
      for (const role of TEMPLATE_ROLES[src.name]) {
        const r = p.roles.find((x) => x.node === role);
        if (r?.placement === 'attach') continue;
        item(role, `${src.opts.roles?.[role] ?? r?.provider ?? r?.agent ?? '?'} (change the agent)`, () => this.roleMenu(l, role));
      }
      if (src.name === 'panel' && src.opts.attach) item('synthesizer', `${src.opts.synthesizer ?? 'panel_1'} (who writes the synthesis)`, () => this.synthesizerMenu(l, () => this.settingsMenu(l)));
      else if (SCALED.has(src.name)) {
        const coders = src.opts.coders ?? p.roles.filter((r) => CODER_NODE.test(r.node)).map((r) => r.provider ?? r.agent);
        item('coders', `${coders.join(', ') || '?'} (the parallel agents)`, () => this.codersPrompt(l, coders));
      }
    }
    // The step the test command fills (not necessarily the aggregate's tests.node); say what it runs.
    const tp = testParamOf(p);
    const step = tp && p.tests.nodes.find((t) => t.node === tp.node);
    if (tp) item('test command', !step || step.status === 'skipped' ? '(none: tests are skipped)' : step.cmd, () => this.testPrompt(l, tp));
    if (!items.length) return this.flash(`${l.title} has nothing to set here: e edits the workflow itself`, true);
    this.mode = { kind: 'menu', title: `Settings for ${l.title}`, items, list: newList(), back: () => this.backToLaunch(l) };
    this.render();
  }

  /** The agent for a template role: the same library the editor offers (a template has no agents of its own). */
  private roleMenu(l: Launch, role: string): void {
    if (l.source.kind !== 'template') return;
    const repo = this.o.repo;
    if (!repo) return this.flash('new agents need a Git repository', true);
    const opts = l.source.opts;
    const installed = new Set(l.preview.providers.detected.filter((d) => d.installed).map((d) => d.provider));
    const natives = installedAgents(repo);
    const use = (name: string) => {
      opts.roles = { ...opts.roles, [role]: name };
      return this.showLaunch(l);
    };
    const picker = new AgentPicker({
      title: `Agent for ${role}`,
      entries: agentEntries({ project: projectAgents(repo), natives, installed: (p) => installed.has(p) }),
      current: opts.roles?.[role] ?? l.preview.roles.find((r) => r.node === role)?.provider ?? null,
    });
    const create = (name: string) => {
      const form = new AgentForm({ title: `New custom agent for ${role}`, name, natives });
      const save = (n: string, def: AgentDefinitionInput) => {
        saveProjectAgent(repo, n, def);
        return use(n);
      };
      this.mode = { kind: 'agentForm', form, save, back: () => this.settingsMenu(l) };
    };
    this.mode = {
      kind: 'agents',
      picker,
      done: (r) => {
        if (r.kind === 'cancel') return this.settingsMenu(l);
        if (r.kind === 'create') return create(r.name);
        return use(this.roleAgent(repo, r.entry));
      },
    };
    this.render();
  }

  /** The name `--role` takes for an entry: a native agent becomes a project agent first. */
  private roleAgent(repo: string, e: AgentEntry): string {
    if (!e.native || !e.def) return e.name;
    saveProjectAgent(repo, e.name, e.def);
    this.flash(`added .rex-wf/agents/${e.name}.json for the native agent "${e.native}"`);
    return e.name;
  }

  private codersPrompt(l: Launch, current: string[]): void {
    if (l.source.kind !== 'template') return;
    const opts = l.source.opts;
    this.mode = {
      kind: 'input',
      title: `Coders (comma list: ${PROVIDERS.join(', ')} or agent names)`,
      buf: current.join(', '),
      required: 'name at least one agent (Esc cancels)',
      back: () => this.settingsMenu(l),
      submit: (t) => {
        opts.coders = t.split(',').map((x) => x.trim()).filter(Boolean);
        return this.showLaunch(l);
      },
    };
    this.render();
  }

  private testPrompt(l: Launch, { node, param }: { node: string; param: string }): void {
    const skipped = l.preview.tests.nodes.find((t) => t.node === node)?.status !== 'planned';
    const cur = skipped ? '' : (l.preview.params.effective[param] ?? '');
    this.mode = {
      kind: 'input',
      title: 'Test command (empty: no tests)',
      buf: cur,
      back: () => this.settingsMenu(l),
      submit: (t) => {
        l.params[param] = t;
        return this.showLaunch(l);
      },
    };
    this.render();
  }

  /** Save as workflow: writes exactly the previewed workflow_json (never over an existing file), then edits it. */
  private saveAs(l: Launch): void {
    if (l.replies) return this.flash('nothing to save: the replies belong to this launch', true);
    if (l.source.kind !== 'template') return this.flash(`${l.title} is already a saved workflow (e edits it)`, true);
    if (!this.o.repo) return this.flash('saving a workflow needs a git repo: nothing is written to this folder', true);
    const wf = l.preview.workflow_json;
    if (!wf) return this.flash(`nothing to save: ${firstError(l.preview)}`, true);
    this.mode = {
      kind: 'input',
      title: 'Save as .rex-wf/workflows/<name>.json, name',
      buf: l.source.name,
      required: 'type a name (Esc cancels)',
      back: () => this.backToLaunch(l),
      submit: (name) => {
        const file = this.workflowTarget(name);
        if (!file) return 'stay';
        fs.mkdirSync(path.dirname(file), { recursive: true });
        try {
          // 'wx': never overwrite, even a file that appeared since the name was checked.
          fs.writeFileSync(file, JSON.stringify(wf, null, 2) + '\n', { flag: 'wx' });
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
          this.flash(`${path.basename(file)} already exists: pick another name`, true);
          return 'stay';
        }
        return { kind: 'edit', file };
      },
    };
    this.render();
  }

  /** A picker result: the mode closes first (so `done` may open another), unless nothing was decided. */
  private async onPicked(m: Extract<Mode, { kind: 'panes' }>, r: PickResult): Promise<void> {
    if (this.mode !== m || !r) return this.render();
    this.mode = { kind: 'normal' };
    await this.act(() => m.done(r));
    this.render();
  }

  private async onAgentPick(m: Extract<Mode, { kind: 'agents' }>, r: AgentPick): Promise<void> {
    if (this.mode !== m || !r) return this.render();
    this.mode = { kind: 'normal' };
    await this.act(() => m.done(r));
    this.render();
  }

  private async onAgentForm(m: Extract<Mode, { kind: 'agentForm' }>, r: AgentFormResult): Promise<void> {
    if (this.mode !== m || !r) return this.render();
    if (r.kind === 'cancel') {
      this.mode = { kind: 'normal' };
      m.back();
    } else if (r.kind === 'save') {
      try {
        await this.act(() => m.save(r.name, r.def));
      } catch (e) {
        this.mode = m;
        m.form.error = (e as Error).message;
      }
    }
    this.render();
  }

  private viewRecent(e: RunIndexEntry): HomeExit | void {
    if (this.reused(e)) {
      this.lose();
      return this.render();
    }
    const paths = entryPaths(e);
    const { files, root } = runFiles(e);
    if (!files.length) return this.flash(`${e.run_id}: no summary yet (${e.artifacts_dir ? paths.summaryFile : path.relative(e.repo, paths.summaryFile)})`, true);
    return { kind: 'pager', files, root };
  }

  private async act(a: Act | undefined): Promise<void> {
    const r = await a?.();
    if (r && !this.closed) this.exit(r);
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  private render(): void {
    if (this.closed) return;
    const scr = this.scr;
    const p = this.p;
    scr.clear();
    const rows = this.layout();
    const { repo, branch } = this.o;
    drawHeader(scr, p, [
      { text: 'Home', fg: p.fg, bold: true },
      { text: ` · ${repo ? `${path.basename(repo)}${branch ? ` (${branch})` : ''}` : 'not in a Git repository'}`, fg: p.muted },
    ], [linkSeg(p, this.link(), this.seenAt)], this.hairline());
    const r = this.listRect();
    drawList(scr, p, r, this.list, rows, (row, y, sel) => this.drawRow(row, y, sel, r), { focused: this.selected() !== null && (this.mode.kind === 'normal' || this.mode.kind === 'input') });
    if (this.mode.kind === 'launch') this.drawLaunch(this.mode.l, this.mode.box); // before the last row, which says what Enter does then
    this.drawBar();
    this.menuRect = null;
    if (this.mode.kind === 'help') drawBox(scr, p, HELP, { keepLast: true });
    if (this.mode.kind === 'menu') this.drawMenu(this.mode);
    if (this.mode.kind === 'busy') drawBox(scr, p, [this.mode.text, '', 'Esc cancel'], { wrap: true });
    if (this.mode.kind === 'panes' || this.mode.kind === 'agents') this.mode.picker.draw(scr, p);
    if (this.mode.kind === 'agentForm') this.mode.form.draw(scr, p);
    if (this.mode.kind === 'review') this.mode.review.draw(scr, p);
    const out = scr.flush();
    if (out) this.term.write(out);
  }

  private drawRow(row: Row, y: number, sel: boolean, r: Rect): void {
    const scr = this.scr;
    if (row.kind === 'header') return void scr.text(GLYPH_X, y, fit(row.text, r.w - GLYPH_X), { fg: this.p.dim });
    if (row.kind === 'notice') return void scr.text(GLYPH_X, y, row.text, { fg: row.text.startsWith('⚠') ? this.p.needs : this.p.muted });
    if (row.kind === 'info') return void scr.text(NAME_X, y, row.text, { fg: this.p.muted });
    if (row.kind !== 'item' || !row.mark) return;
    const p = sel ? this.p.sel : this.p;
    const bg = sel ? p.selBg : null;
    const end = r.x + r.w - 1; // the last column holds the scroll marks
    const { glyph, word, color } = row.mark;
    const ink = { bg, fg: sel ? inkOnSelected(this.p, color) : color };
    if (sel) scr.text(0, y, '❯', { bg, fg: p.fg, bold: true });
    scr.text(GLYPH_X, y, glyph, ink);
    if (word) scr.text(NAME_X, y, fit(word, STATE_NAME_X - NAME_X - 1), ink);
    const x = word ? STATE_NAME_X : NAME_X;
    const room = Math.max(1, end - x);
    const same = this.rows.filter((o) => o.kind === 'item' && o.section === row.section);
    const names = same.map((o) => o.text);
    const nameW = Math.max(...names.map(textWidth));
    const cell = (at: number, text: string, fg: string, bold = false) => scr.text(at, y, text, { bg, fg, bold });
    const name = (w: number) => cell(x, fitApart(row.text, names, w), p.fg, sel);
    const more = (at: number, fg: string) => {
      if (row.sub && end - at >= Math.min(MIN_REASON, textWidth(row.sub))) cell(at, fit(row.sub, end - at), fg);
    };
    if (!row.place) {
      // The facts of a section stand in one column, as far as the names let them.
      const column = x + (row.section === 'start' ? HINT_GAP - 2 : Math.min(Math.floor(room / 2), Math.max(HINT_GAP - 2, nameW)));
      return more(Math.max(name(room), column) + 2, p.dim);
    }
    const places = same.flatMap((o) => o.place ?? []);
    const placeW = Math.max(...places.map(placeWidth));
    if (nameW + placeW + 4 + MIN_REASON <= room) {
      name(nameW);
      cell(x + nameW + 2, placeText(row.place), p.dim);
      return more(x + nameW + 2 + placeW + 2, p.muted);
    }
    // No room for columns: the reason goes first, then what the names can lose without being read as one another.
    const fields = (o: Row) => [o.text, o.place!.repo, o.place!.run];
    const { iter } = row.place;
    const [text, repo, run] = fitFields(fields(row), same.map(fields), room - 5 - textWidth(iter), [0, 2, 1]);
    const at = cell(x, text!, p.fg, sel);
    more(cell(at + 2, placeText({ repo: repo!, run: run!, iter }), p.dim) + 2, p.muted);
  }

  private drawBar(): void {
    const scr = this.scr;
    const p = this.p;
    const y = scr.rows - 1;
    const m = this.mode;
    const width = scr.cols - 2;
    const strong = { fg: p.accent, bold: true };
    if (m.kind === 'input') {
      const head = `${m.title}: `;
      const tail = '█   [Enter] ok  [Esc] cancel';
      scr.text(1, y, fit(head + fitTail(m.buf, width - textWidth(head) - textWidth(tail)) + tail, width), strong);
      // The prompt owns the bar: an error about the typed text goes on the row above it.
      if (!this.message) return;
      scr.fill(0, y - 1, scr.cols, 1);
      scr.text(1, y - 1, fit(this.message.text, width), { fg: this.message.error ? p.error : p.fg, bold: true });
    } else if (this.message) scr.text(1, y, fit(this.message.text, width), { fg: this.message.error ? p.error : p.fg, bold: true });
    else if (m.kind === 'menu') scr.text(1, y, fit('↑↓ select  ·  Enter pick  ·  Esc cancel', width), { fg: p.dim });
    else if (m.kind === 'busy') scr.text(1, y, fit(`${m.text}  ·  Esc cancel`, width), { fg: p.dim });
    else if (m.kind === 'panes' || m.kind === 'agents') scr.text(1, y, fit(m.picker.title, width), strong);
    else if (m.kind === 'launch') scr.text(1, y, fit(m.box.read ? launchKeys(m.l) : '[S/Enter] more · [Esc] cancel', width), strong);
    else {
      const row = this.selected();
      const does = row?.does?.();
      drawKeys(scr, p, y, [
        ...(row ? [] : [note('↑↓', 'select')]),
        ...(does ? [note('enter', does)] : []),
        ...(row?.edit && !row.uneditable ? [note('e', 'edit')] : []),
        note('q', 'quit'),
        note('?', 'help'),
      ]);
    }
  }

  private drawMenu(m: Extract<Mode, { kind: 'menu' }>): void {
    const scr = this.scr;
    const p = this.p;
    const labelW = Math.max(...m.items.map((it) => textWidth(it.label)));
    const line = (it: MenuItem) => `${it.label.padEnd(labelW)}   ${it.hint}`;
    const shown = Math.max(1, Math.min(m.items.length, scr.rows - 8));
    const lines = [m.title, '', ...Array<string>(shown).fill(''), '', 'Enter pick · Esc cancel'];
    const box = drawBox(scr, p, lines, { minWidth: Math.max(...m.items.map((it) => textWidth(line(it)))) });
    if (!box) return;
    const r: Rect = { x: box.inner.x, y: box.inner.y + 2, w: box.inner.w, h: Math.min(shown, Math.max(1, box.inner.h - 4)) };
    clampList(m.list, m.items, r.h);
    drawList(scr, p, r, m.list, m.items, (it, y, sel) => scr.text(r.x, y, fit(line(it), r.w - 1), { bg: sel ? p.selBg : p.barBg, fg: p.fg, bold: sel }), { bg: p.barBg });
    this.menuRect = r;
  }

  /** The confirmation box: what would run (the preview), the task once given, and the choices. */
  private drawLaunch(l: Launch, box: ConfirmBox): void {
    const kind = l.source.kind === 'template' ? `template ${l.source.name}` : 'workflow';
    const lines = [`Run ${l.title} (${kind})`, '', ...previewLines(l.preview, l.labels)];
    if (l.task !== null) lines.push(`Task: ${l.task}`);
    box.draw(this.scr, this.p, l.preview, lines, launchKeys(l));
  }

  // ---------------------------------------------------------------------------
  // Input
  // ---------------------------------------------------------------------------

  private onPaste(text: string): void {
    if (this.mode.kind === 'agents') return this.mode.picker.paste(text), this.render();
    if (this.mode.kind === 'agentForm') return this.mode.form.paste(text), this.render();
    if (this.mode.kind !== 'input') return this.flash('paste ignored: only a text prompt takes pasted text', true);
    this.mode.buf += cleanPaste(text, false);
    this.render();
  }

  private onMouse(m: Mouse): void {
    const mode = this.mode;
    if (mode.kind === 'help') {
      if (!m.release && !m.wheel) this.mode = { kind: 'normal' };
      return this.render();
    }
    if (mode.kind === 'menu') {
      const r = this.menuRect;
      if (!r) return;
      if (m.wheel) listWheel(mode.list, mode.items, r.h, m.wheel);
      else {
        const hit = listClick(mode.list, mode.items, r, m);
        if (hit === 'activate') {
          const it = mode.items[mode.list.cursor];
          this.mode = { kind: 'normal' };
          return void this.act(it?.run).catch((e: Error) => this.flash(e.message, true));
        }
      }
      return this.render();
    }
    if (mode.kind === 'panes') {
      void mode.picker
        .mouse(m)
        .then((r) => this.onPicked(mode, r))
        .catch((e: Error) => this.flash(e.message, true));
      return;
    }
    if (mode.kind === 'agents' || mode.kind === 'agentForm') {
      const done = mode.kind === 'agents' ? this.onAgentPick(mode, mode.picker.mouse(m)) : this.onAgentForm(mode, mode.form.mouse(m));
      return void done.catch((e: Error) => this.flash(e.message, true));
    }
    if (mode.kind === 'review') return mode.review.mouse(m), this.render();
    if (mode.kind === 'launch') {
      if (!m.wheel) return;
      boxScrollWheel(mode.box.scroll, m.wheel);
      return this.render();
    }
    if (mode.kind !== 'normal') return;
    const r = this.listRect();
    if (m.wheel) {
      const max = Math.max(0, this.rows.length - r.h);
      this.list.scroll = Math.max(0, Math.min(max, this.list.scroll + m.wheel * 3));
      this.wheeled = true;
      return this.render();
    }
    if (m.release || m.drag || m.button !== 0 || m.y >= this.scr.rows - 1) return; // the last row has the keys, however low the pane is
    this.render(); // as for a key
    const i = listHit(this.list, this.rows, r, m);
    const row = i === null ? undefined : this.rows[i];
    if (!row?.selectable) return;
    if (row === this.selected() && !this.list.slid) return void this.act(row.enter).catch((e: Error) => this.flash(e.message, true));
    this.select(row);
    this.render();
  }

  private async onKey(k: Key): Promise<void> {
    const m = this.mode;
    if (k.kind === 'char' && k.ctrl && k.ch === 'c') return this.quit();
    if (m.kind === 'help') {
      this.mode = { kind: 'normal' };
      return this.render();
    }
    if (m.kind === 'menu') {
      const digit = k.kind === 'char' && !k.ctrl && /^[1-9]$/.test(k.ch) && Number(k.ch) <= m.items.length ? Number(k.ch) : 0;
      if (digit) m.list.cursor = digit - 1;
      const r = digit ? 'enter' : listKey(m.list, m.items, k, this.menuRect?.h ?? m.items.length);
      if (r === 'esc' || (k.kind === 'char' && k.ch === 'q')) {
        this.mode = { kind: 'normal' };
        m.back?.();
      } else if (r === 'enter') {
        const it = m.items[m.list.cursor];
        this.mode = { kind: 'normal' };
        return this.act(it?.run);
      }
      return this.render();
    }
    if (m.kind === 'input') {
      const r = inputKey(m.buf, k);
      m.buf = r.buf;
      if (r.action === 'cancel') {
        this.mode = { kind: 'normal' };
        m.back?.();
      } else if (r.action === 'submit') {
        const text = m.buf.trim();
        if (!text && m.required) return this.flash(m.required, true);
        this.message = null;
        const out = await m.submit(text);
        if (out === 'stay') return this.render();
        if (this.mode === m) this.mode = { kind: 'normal' };
        if (out && !this.closed) return this.exit(out);
      }
      return this.render();
    }
    if (m.kind === 'busy') {
      if ((k.kind === 'key' && k.name === 'esc') || (k.kind === 'char' && k.ch === 'q')) {
        this.launchSeq++;
        this.mode = { kind: 'normal' };
        this.flash(CANCELLED);
      }
      return;
    }
    if (m.kind === 'panes') return this.onPicked(m, await m.picker.key(k));
    if (m.kind === 'agents') return this.onAgentPick(m, m.picker.key(k));
    if (m.kind === 'agentForm') return this.onAgentForm(m, m.form.key(k));
    if (m.kind === 'launch') return this.onLaunchKey(m, k);
    if (m.kind === 'review') {
      const r = m.review.key(k);
      if (r) return this.act(() => m.done(r === 'keep'));
      return this.render();
    }
    // normal
    this.render(); // what a key is for, and what is on the screen, are the same then
    if (this.move(k)) return this.render();
    if (k.kind === 'key') {
      if (k.name === 'esc') return this.quit();
      if (k.name === 'enter') return this.open('enter');
      return;
    }
    if (k.ctrl || k.alt) return;
    if (k.ch === 'q') return this.quit();
    if (k.ch === '?') {
      this.mode = { kind: 'help' };
      return this.render();
    }
    if (k.ch === 'r') return this.open('run');
    if (k.ch === 'e') return this.open('edit');
  }
}

type Place = NonNullable<Row['place']>;
const placeText = (o: Place): string => `${o.repo} · ${o.run}${o.iter}`;
const placeWidth = (o: Place): number => textWidth(placeText(o));

const HELP = [
  'rex-wf Home',
  '',
  '↑↓ jk PgUp PgDn Home End   select (the wheel only scrolls)',
  'Enter, or a click on the selected row, opens it:',
  "  Needs you, Active runs   the run's canvas",
  '  Workflows                preview, then Start (asks for the task)',
  '  Start                    a template (preview, then Start, Edit',
  '                           settings or Save as workflow) · a new workflow',
  '                           · combine replies agents already gave · demo',
  "  Recent                   the run's summary in $PAGER",
  'e                          edit the selected workflow',
  'q / Esc                    quit (runs keep going)',
  '',
  'press any key',
];

const launchFiles = (l: Launch): LaunchFiles => (l.replies ? { replies: l.replies.dir } : {});

function launchKeys(l: Launch): string {
  const keys = ['[S/Enter] Start', '[E] Edit settings'];
  if (l.source.kind === 'template' && !l.replies && l.preview.workspace_kind === 'git') keys.push('[W] Save as workflow');
  keys.push('[Esc] cancel');
  return keys.join(' · ');
}

// ---------------------------------------------------------------------------
// The CLI loop: Home, then the step it asked for, then Home again.
// ---------------------------------------------------------------------------

export interface HomeSteps {
  canvas(runId: string, focus?: FocusTarget): Promise<void>;
  edit(file: string): Promise<void>;
  /** `root`: the folder of the run that they are files of. */
  pager(files: string[], root: string | null): Promise<void> | void;
  /** Runs argv with the terminal; returns its exit status. */
  exec(argv: string[], cwd: string): Promise<number> | number;
  /** Print `text` and wait for a key (so the output of exec can be read); `stop` ends the wait early. */
  pause(text: string, stop: AbortSignal): Promise<void>;
}

/** Where runHome listens for the signals that end it (process; a fake in tests). */
export interface SignalSource {
  on(sig: NodeJS.Signals, fn: () => void): unknown;
  off(sig: NodeJS.Signals, fn: () => void): unknown;
}

const STOP_SIGNALS = ['SIGTERM', 'SIGHUP'] as const;

/**
 * Home, then the step it asked for, then Home again, until the user quits Home (null) or a SIGTERM /
 * SIGHUP arrives (that signal: the CLI exits 128+n). The canvas and editor quit on such a signal just
 * as on `q`, so without this loop-wide check a closed pane or a kill would bring Home back.
 */
export async function runHome(app: Pick<HomeApp, 'run' | 'notify'>, steps: HomeSteps, signals: SignalSource = process): Promise<NodeJS.Signals | null> {
  let stopped: NodeJS.Signals | null = null;
  const stop = new AbortController();
  const handlers = STOP_SIGNALS.map((sig) => {
    const fn = () => {
      stopped ??= sig;
      stop.abort();
    };
    signals.on(sig, fn);
    return [sig, fn] as const;
  });
  try {
    for (;;) {
      if (stopped) return stopped;
      const exit = await app.run();
      if (stopped) return stopped;
      if (exit.kind === 'quit') return null;
      try {
        if (exit.kind === 'canvas') {
          if (exit.focus) await steps.canvas(exit.runId, exit.focus);
          else await steps.canvas(exit.runId);
        }
        else if (exit.kind === 'edit') await steps.edit(exit.file);
        else if (exit.kind === 'pager') await steps.pager(exit.files, exit.root);
        else {
          const code = await steps.exec(exit.argv, exit.cwd);
          if (stopped) return stopped;
          const runId = code === 0 && exit.then === 'canvas' ? exit.runId : undefined;
          // Quitting the interactive demo returns straight to Home.
          if (code === 0 && exit.argv[1] === 'demo') continue;
          // Pause so what the command printed (the started line, validation warnings) stays readable.
          const said = code === 0 ? '\n' : `\nrex-wf: the command failed (exit ${code}).\n`;
          await steps.pause(`${said}press any key to ${runId ? "open the run's canvas" : 'return to rex-wf Home'}…`, stop.signal);
          if (stopped) return stopped;
          if (runId) await steps.canvas(runId);
          if (code !== 0) app.notify(`${path.basename(exit.argv[0] ?? 'command')} ${exit.argv[1] ?? ''} failed (exit ${code})`, true);
        }
      } catch (e) {
        app.notify(`${exit.kind} failed: ${firstLine((e as Error)?.message ?? String(e))}`, true);
      }
    }
  } finally {
    for (const [sig, fn] of handlers) signals.off(sig, fn);
  }
}

/**
 * A child run in the foreground with inherited stdio gets the terminal's Ctrl-C itself; Home, in the
 * same process group, must not die of it (that would orphan e.g. `less`, which survives SIGINT).
 */
function foreground<T>(fn: () => T): T {
  const ignore = () => {};
  process.on('SIGINT', ignore);
  process.on('SIGQUIT', ignore);
  try {
    return fn();
  } finally {
    process.off('SIGINT', ignore);
    process.off('SIGQUIT', ignore);
  }
}

/** The real steps: the canvas and editor in this terminal, $PAGER and `rex-wf run` with inherited stdio. */
export function defaultHomeSteps(o: { repo: string | null; bin: string; stdin?: NodeJS.ReadStream; stdout?: NodeJS.WriteStream }): HomeSteps {
  return {
    async canvas(runId, focus) {
      const { CanvasApp } = await import('./app.ts');
      await new CanvasApp(runId, focus).run();
    },
    async edit(file) {
      const repo = o.repo ?? path.dirname(path.dirname(path.dirname(file)));
      const { EditorApp } = await import('./editorApp.ts');
      const vopts = { repoAgents: loadRepoAgents(repo), forkProviders: FORK_PROVIDERS };
      await new EditorApp({ file, name: path.basename(file, '.json'), repo, bin: o.bin, vopts }).run();
    },
    pager(files, root) {
      const { dir, names } = copyForPager(files, root);
      try {
        foreground(() => spawnSync('/bin/sh', ['-c', PAGER_COPY_SH, 'sh', dir, ...names], { stdio: 'inherit', cwd: dir }));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    exec(argv, cwd) {
      // REX_WF_NODE stays: `rex-wf run` refuses inside a workflow node pane (no nested runs).
      const env = { ...process.env };
      delete env.REX_WF_RUN;
      // bin/rex-wf on Home's own node, not the first `node` on PATH (see runEnv).
      env.REX_WF_NODE_BIN = process.execPath;
      const r = foreground(() => spawnSync(argv[0]!, argv.slice(1), { stdio: 'inherit', cwd, env }));
      return r.status ?? 1;
    },
    pause(text, stop) {
      const input = o.stdin ?? process.stdin;
      const output = o.stdout ?? process.stdout;
      output.write(text);
      if (!input.isTTY || stop.aborted) return Promise.resolve();
      input.setRawMode(true);
      input.resume();
      return new Promise((resolve) => {
        // A key, or a signal that ends Home: either way the terminal leaves raw mode first.
        const done = () => {
          input.off('data', done);
          stop.removeEventListener('abort', done);
          input.setRawMode(false);
          input.pause();
          output.write('\n');
          resolve();
        };
        input.on('data', done);
        stop.addEventListener('abort', done);
      });
    },
  };
}
