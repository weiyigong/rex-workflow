/**
 * `rex-wf` (no args) and `rex-wf canvas` with no single active run: the Home screen. One scrollable
 * list of what needs you, active runs, this repo's workflows, ways to create one, and recent runs.
 *
 * Home never acts in place: `run()` resolves to a HomeExit and the CLI (runHome) performs that step
 * in the same terminal (canvas, editor, pager, `rex-wf run`), then shows Home again. So it works the
 * same inside or outside Rex. The daemon is contacted only while an active run exists.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { attentionReason, needsAttention } from '../schema/attention.ts';
import type { FocusTarget, IpcEvent, NodeView, RunSnapshot } from '../schema/ipc.ts';
import { type IpcClient, connectDaemon } from '../engine/ipcClient.ts';
import type { RunPaths } from '../engine/paths.ts';
import { recheckPane } from '../engine/panes.ts';
import type { ProviderProbe } from '../engine/providers/detect.ts';
import { FORK_PROVIDERS } from '../engine/providers/index.ts';
import { type Capture, type ReplyRex, captureReply, dropDraft, newDraftDir, saveReplies } from '../engine/replies.ts';
import { RexClient } from '../engine/rexClient.ts';
import { MAX_REPLIES } from '../engine/runInputs.ts';
import { type RunIndexEntry, entryPaths, readRunsIndex } from '../engine/runsIndex.ts';
import { type AgentDefinitionInput, PROVIDERS } from '../schema/agents.ts';
import { type LaunchTemplate, MAX_CODERS, TEMPLATE_NAMES, TEMPLATE_ROLES, type TemplateName } from '../cli/new.ts';
import { type LaunchFiles, type LaunchPreview, type PreviewSource, buildPreview, previewArgs } from '../cli/preview.ts';
import { WORKFLOW_NAME_RE, activeRuns, loadRepoAgents, newRunId, validateFile } from '../cli/workflowFiles.ts';
import { Screen, fit, fitTail, textWidth } from './buffer.ts';
import { blockingErrors, firstError, previewLines, slotsToPick, testParamOf } from './launchBox.ts';
import { type AgentEntry, agentEntries, installedAgents, projectAgents, saveProjectAgent } from './agentLibrary.ts';
import { AgentForm, type AgentFormResult } from './agentForm.ts';
import { AgentPicker, type AgentPick } from './agentPicker.ts';
import { PanePicker, type PickResult } from './panePicker.ts';
import { type Palette, palette, statusStyle } from './renderer.ts';
import { ReplyReview } from './replyReview.ts';
import { type Key, type Mouse, Term, cleanPaste } from './term.ts';
import { type Theme, ThemeProbe } from './theme.ts';
import { type BoxScroll, type ListRow, type ListState, type Rect, boxScrollKey, boxScrollWheel, clampList, drawBox, drawList, inputKey, listClick, listKey, listWheel, newBoxScroll, newList } from './widgets.ts';


export type HomeExit =
  | { kind: 'quit' }
  | { kind: 'canvas'; runId: string; focus?: FocusTarget }
  | { kind: 'edit'; file: string }
  | { kind: 'pager'; files: string[] }
  /** `runId`: the id passed to `rex-wf run --run-id`, so `then: 'canvas'` knows which canvas to open. */
  | { kind: 'exec'; argv: string[]; cwd: string; then?: 'canvas'; runId?: string };

export type HomeIpc = Pick<IpcClient, 'call' | 'onEvent' | 'close'>;

export interface HomeOptions {
  /** Git root of the cwd, or null outside a repo (Home then lists runs of every repo). */
  repo: string | null;
  /** The folder Home was started in when it is outside Git: open agents can still be asked from there. */
  workdir?: string;
  branch?: string | null;
  bin: string;
  connect?: () => Promise<HomeIpc>;
  rex?: { blockExists(block: string): Promise<boolean> };
  readIndex?: () => Record<string, RunIndexEntry>;
  now?: () => number;
  term?: Term;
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

export interface WorkflowCheck {
  ok: boolean;
  /** The workflow's `name` (for the run id), when it parsed. */
  name?: string;
  /** First error, for a ✗ row. */
  error?: string;
}

type Section = 'needs' | 'running' | 'workflows' | 'create' | 'recent';

type ActResult = HomeExit | void;
type Act = () => ActResult | Promise<ActResult>;

interface Row extends ListRow {
  kind: 'header' | 'blank' | 'info' | 'item';
  /** Stable identity, so the selection survives a refresh that reorders or inserts rows. */
  key: string;
  section?: Section;
  text: string;
  count?: number;
  badge?: { text: string; color: string };
  sub?: string;
  note?: string;
  noteColor?: string;
  enter?: Act;
  run?: Act;
  edit?: Act;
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
  /** `scroll`: the confirmation's position when it does not fit (↑↓ PgUp PgDn, the wheel). */
  | { kind: 'launch'; l: Launch; scroll: BoxScroll };

/**
 * One Run / From template in progress. Nothing is written until Start (which execs `rex-wf run`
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

interface WorkflowEntry extends WorkflowCheck {
  file: string;
  base: string;
}

const RECENT_MAX = 10;
const CLOSED = Symbol('home closed');
const TEMPLATE_HINTS: Record<TemplateName, string> = {
  solo: 'one agent in a worktree → checks → land gate',
  pair: 'coder + reviewer on another model → land gate',
  discuss: 'two agents trade rounds → synthesis report',
  panel: 'several agents in parallel → synthesized report',
  team: 'planner → parallel coders → reviewer → land',
  race: 'several models race; a judge picks the winner',
  lead: 'a lead agent dispatches a helper pool each round',
  gated: 'team with plan, escalation and land gates',
};

const firstLine = (s: string | null | undefined) => (s ?? '').split('\n')[0]!.trim();

/** Keep the leading repo name and the trailing run suffix / #iter visible in narrow inbox rows. */
function fitDestination(sub: string, width: number): string {
  if (textWidth(sub) <= width) return sub;
  const sep = sub.indexOf(' · ');
  if (sep > 0 && width >= 8) {
    const head = sub.slice(0, sep);
    const tail = sub.slice(sep + 3);
    const left = fit(head, Math.min(textWidth(head), Math.max(4, Math.floor((width - 3) * 0.4))));
    const rightBudget = width - textWidth(left) - 3;
    if (rightBudget >= 4) return `${left} · ${fitTail(tail, rightBudget)}`;
  }
  return fitTail(sub, width);
}
/** Templates whose parallel roles `--coders` sizes (the others take their coders through --role). */
const SCALED = new Set<LaunchTemplate>(['panel', 'team', 'gated', 'race', 'lead']);
const CODER_NODE = /^(panel|coder|helper)_\d+$/;
const CANCELLED = 'cancelled: nothing was started or written';
const COMBINE = { text: 'Combine replies…', sub: 'one agent combines what open agents already answered' };

export class HomeApp {
  private readonly o: HomeOptions;
  private readonly term: Term;
  private readonly scr = new Screen(80, 24);
  private readonly connect: () => Promise<HomeIpc>;
  private readonly rex: { blockExists(block: string): Promise<boolean> };
  private readonly readIndex: () => Record<string, RunIndexEntry>;
  private readonly now: () => number;
  private readonly validate: (file: string) => WorkflowCheck;
  private p: Palette = palette(true);
  private readonly themes = new ThemeProbe();
  private mode: Mode = { kind: 'normal' };
  private message: { text: string; error: boolean; at: number } | null = null;
  private list: ListState = newList();
  private selKey: string | null = null;
  private rows: Row[] = [];
  private index: Record<string, RunIndexEntry> = Object.create(null);
  private snaps = new Map<string, RunSnapshot>();
  private workflows: WorkflowEntry[] = [];
  private readonly checked = new Map<string, { stamp: string; check: WorkflowCheck }>();
  private ipc: HomeIpc | null = null;
  private connecting = false;
  private daemonError: string | null = null;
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

  constructor(o: HomeOptions) {
    this.o = o;
    this.term = o.term ?? new Term();
    this.connect = o.connect ?? (() => connectDaemon());
    this.rex = o.rex ?? new RexClient();
    this.readIndex = o.readIndex ?? readRunsIndex;
    this.now = o.now ?? Date.now;
    this.validate = o.validate ?? ((file) => defaultCheck(o.repo ?? path.dirname(file), file));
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
    const setTheme = (t: Theme | null) => t && (this.p = palette(t.dark));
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
      this.render();
      this.maybeConnect();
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
    this.index = this.readIndex();
    const live = new Set(this.active(null).map((e) => e.run_id));
    for (const id of [...this.snaps.keys()]) if (!live.has(id)) this.snaps.delete(id);
    this.workflows = this.scanWorkflows();
  }

  private scanWorkflows(): WorkflowEntry[] {
    if (!this.o.repo) return [];
    const dir = path.join(this.o.repo, '.rex-wf', 'workflows');
    let names: string[];
    try {
      names = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
    } catch {
      return [];
    }
    const out: WorkflowEntry[] = [];
    const agents = this.agentsStamp();
    for (const f of names) {
      const file = path.join(dir, f);
      let stamp: string;
      try {
        const st = fs.statSync(file);
        if (!st.isFile()) continue;
        stamp = `${st.mtimeMs}:${st.size}|${agents}`;
      } catch {
        continue;
      }
      let c = this.checked.get(file);
      if (!c || c.stamp !== stamp) {
        let check: WorkflowCheck;
        try {
          check = this.validate(file);
        } catch (e) {
          // validateFile prefixes parse errors with the path; the row already names the file.
          check = { ok: false, error: firstLine((e as Error).message).replace(`${file}: `, '') };
        }
        c = { stamp, check };
        this.checked.set(file, c);
      }
      out.push({ file, base: f.slice(0, -5), ...c.check });
    }
    return out;
  }

  /** The version of .rex-wf/agents/ (validation resolves agent names there): a change revalidates every workflow. */
  private agentsStamp(): string {
    const dir = path.join(this.o.repo!, '.rex-wf', 'agents');
    try {
      return fs
        .readdirSync(dir)
        .sort()
        .map((f) => {
          try {
            const st = fs.statSync(path.join(dir, f));
            return `${f}:${st.mtimeMs}:${st.size}`;
          } catch {
            return f;
          }
        })
        .join(',');
    } catch {
      return '';
    }
  }

  /** Connect to the daemon in the background, only while an active run exists (never autostart it otherwise). */
  private maybeConnect(): void {
    if (this.closed || this.ipc || this.connecting || !this.active(null).length) return;
    this.connecting = true;
    void (async () => {
      const p = this.connect();
      let c: HomeIpc | null = null;
      try {
        c = await this.untilClosed(p);
        c.onEvent((e) => this.guard(() => this.onIpcEvent(e)));
        const st = await this.untilClosed(c.call('status', {}));
        await this.untilClosed(c.call('subscribe', {}));
        this.ipc = c;
        this.daemonError = null;
        this.setSnaps(st.runs);
      } catch (e) {
        if (e === CLOSED) {
          if (c) c.close();
          else p.then((x) => x.close(), () => undefined);
          return;
        }
        c?.close();
        this.daemonError = firstLine((e as Error).message);
      } finally {
        this.connecting = false;
      }
      this.render();
    })();
  }

  private setSnaps(runs: RunSnapshot[]): void {
    for (const s of runs) this.snaps.set(s.run_id, s);
  }

  private onIpcEvent(e: IpcEvent): void {
    if (this.closed || e.event !== 'run_update') return;
    this.snaps.set(e.run_id, e.snapshot);
    this.render();
  }

  /** The 2 s poll: new / ended runs, workflow edits, a daemon that went away, our pane closing. */
  private async tick(): Promise<void> {
    if (this.closed) return;
    const self = process.env.REX_BLOCK;
    if (self && !(await this.rex.blockExists(self).catch(() => true))) return this.quit();
    if (this.closed) return;
    this.refresh();
    if (this.ipc && this.active(null).length) {
      try {
        this.setSnaps((await this.ipc.call('status', {}, 3000)).runs);
      } catch (e) {
        this.ipc.close();
        this.ipc = null;
        this.daemonError = firstLine((e as Error).message);
      }
    }
    this.maybeConnect();
    this.render();
  }

  // ---------------------------------------------------------------------------
  // Rows
  // ---------------------------------------------------------------------------

  private buildRows(): Row[] {
    const rows: Row[] = [];
    const p = this.p;
    const header = (section: Section, text: string, count?: number) => {
      if (rows.length) rows.push({ kind: 'blank', key: `blank:${section}`, text: '', selectable: false });
      rows.push({ kind: 'header', key: `header:${section}`, section, text, count, selectable: false });
    };
    const info = (section: Section, text: string) => rows.push({ kind: 'info', key: `info:${section}:${text}`, section, text, selectable: false });
    const item = (r: Omit<Row, 'kind' | 'selectable'>) => rows.push({ kind: 'item', selectable: true, ...r });
    const active = this.active();
    const repoName = (r: string) => path.basename(r);

    // 1. Needs you
    const needs: Omit<Row, 'kind' | 'selectable'>[] = [];
    const inbox = this.active(null);
    for (const e of inbox) {
      const s = this.snaps.get(e.run_id);
      if (!s || s.state === 'ended') continue;
      const workflow = s.run_id.startsWith(`${s.workflow}-`) ? '' : `${s.workflow} · `;
      const where = `${repoName(s.repo)} · ${workflow}${s.run_id}`;
      const open = () => ({ kind: 'canvas', runId: s.run_id }) as HomeExit;
      if (s.state === 'paused' && s.detail === 'stalled') {
        needs.push({ key: `needs:${s.run_id}:stalled`, section: 'needs', text: 'run stalled', badge: { text: '⚠ stalled', color: p.needs }, sub: where, note: 'open canvas to recover', noteColor: p.needs, enter: open });
      }
      for (const n of s.nodes) {
        if (!needsAttention(n)) continue;
        const st = n.holds?.length && n.status !== 'needs you' ? { badge: '⚠ held', color: p.needs } : statusStyle(n, p);
        const focus = { node_id: n.id, iter: n.iter, ...(n.type === 'gate' && n.status === 'waiting on you' ? { pending_gate: true } : {}) };
        needs.push({
          key: `needs:${s.run_id}:${n.id}:${n.iter}`, section: 'needs', text: n.label,
          badge: { text: st.badge, color: st.color }, sub: `${where} #${n.iter}`,
          note: attentionReason(n), noteColor: st.color,
          enter: () => ({ kind: 'canvas', runId: s.run_id, focus }),
        });
      }
    }
    header('needs', 'Needs you', needs.length);
    for (const r of needs) item(r);
    if (!needs.length) {
      if (!inbox.length) info('needs', 'Nothing needs you.');
      else if (this.daemonError && !this.ipc && !this.snaps.size) info('needs', `daemon not reachable (${this.daemonError}); retrying…`);
      else if (!this.snaps.size) info('needs', 'checking the active runs…');
      else info('needs', 'Nothing needs you right now.');
    }

    // 2. Running
    header('running', 'Running', active.length);
    for (const e of active) {
      const s = this.snaps.get(e.run_id);
      const color = !s ? p.dim : s.state === 'paused' ? (s.detail === 'you paused' ? p.quiet : p.needs) : s.state === 'ended' ? p.ok : p.working;
      const sub = [e.run_id, repoName(e.repo), s ? progress(s, p) : null].filter(Boolean).join(' · ');
      const note = s?.detail ? s.detail : undefined;
      item({ key: `run:${e.run_id}`, section: 'running', text: e.workflow, badge: { text: `● ${s?.state ?? 'active'}`, color }, sub, note, noteColor: color, enter: () => ({ kind: 'canvas', runId: e.run_id }) });
    }
    if (!active.length) info('running', this.o.repo ? 'No active runs. Pick a workflow below and press Enter to run it.' : 'No active runs.');

    // 3. Workflows
    const repo = this.o.repo;
    header('workflows', 'Workflows', repo ? this.workflows.length : undefined);
    if (!repo) info('workflows', 'Not in a git repo: cd into one and run rex-wf to see and run its workflows.');
    else {
      for (const w of this.workflows) {
        item({
          key: `wf:${w.file}`,
          section: 'workflows',
          text: w.base,
          badge: w.ok ? { text: '✓', color: p.ok } : { text: '✗', color: p.error },
          sub: w.ok ? undefined : 'invalid',
          note: w.ok ? undefined : w.error,
          noteColor: p.error,
          enter: () => this.runFlow(w),
          run: () => this.runFlow(w),
          edit: () => ({ kind: 'edit', file: w.file }),
        });
      }
      if (!this.workflows.length) info('workflows', 'No workflows yet. Create one below, or press Enter on From template…');
    }

    // 4. Create
    header('create', 'Create');
    if (repo) {
      item({ key: 'create:new', section: 'create', text: '+ New workflow', sub: 'name it, then draw it on the canvas editor', enter: () => this.newWorkflow() });
      item({ key: 'create:template', section: 'create', text: 'From template…', sub: TEMPLATE_NAMES.join(', '), enter: () => this.templateMenu() });
      item({ key: 'create:replies', section: 'create', ...COMBINE, enter: () => this.combineReplies() });
    } else {
      info('create', 'Creating workflows needs a git repo: cd into one first.');
      if (this.o.workdir) {
        item({ key: 'create:ask', section: 'create', text: 'Ask open agents…', sub: 'agents open in Rex answer; one of them writes the report', enter: () => this.askOpenAgents() });
        item({ key: 'create:discuss', section: 'create', text: 'Discuss between open agents…', sub: 'two agents open in Rex trade rounds → report', enter: () => this.openLaunch({ kind: 'template', name: 'discuss', opts: { attach: true } }, 'discuss') });
        item({ key: 'create:replies', section: 'create', ...COMBINE, enter: () => this.combineReplies() });
      }
    }
    item({ key: 'create:demo', section: 'create', text: 'Try demo', sub: 'a sample run with fake agents', enter: () => ({ kind: 'exec', argv: [this.o.bin, 'demo'], cwd: repo ?? process.cwd() }) });

    // 5. Recent
    const recent = Object.values(this.index)
      .filter((e) => e.status === 'ended' && (!repo || e.repo === repo))
      .sort((a, b) => b.started_at.localeCompare(a.started_at))
      .slice(0, RECENT_MAX);
    header('recent', 'Recent', recent.length);
    for (const e of recent) {
      const sub = [e.run_id, repo ? null : repoName(e.repo), age(this.now() - Date.parse(e.started_at))].filter(Boolean).join(' · ');
      item({ key: `recent:${e.run_id}`, section: 'recent', text: e.workflow, badge: { text: '■ ended', color: p.dim }, sub, enter: () => this.viewRecent(e) });
    }
    if (!recent.length) info('recent', 'No finished runs yet.');
    return rows;
  }

  /** Rebuild the rows, keeping the selection on the same item when it still exists. */
  private layout(): Row[] {
    const rows = this.buildRows();
    const i = this.selKey ? rows.findIndex((r) => r.selectable && r.key === this.selKey) : -1;
    if (i >= 0) this.list.cursor = i;
    clampList(this.list, rows, this.listRect().h);
    this.rows = rows;
    this.remember();
    return rows;
  }

  private remember(): void {
    const r = this.rows[this.list.cursor];
    this.selKey = r?.selectable ? r.key : null;
  }

  private listRect(): Rect {
    return { x: 0, y: 2, w: this.scr.cols, h: Math.max(1, this.scr.rows - 3) };
  }

  private selected(): Row | null {
    const r = this.rows[this.list.cursor];
    return r?.selectable ? r : null;
  }

  // ---------------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------------

  private runFlow(w: WorkflowEntry): Promise<ActResult> | void {
    if (!w.ok) {
      // Validation also depends on things outside the file (native agent profiles): check again
      // before refusing, so a fix made elsewhere counts without restarting Home.
      this.checked.delete(w.file);
      this.workflows = this.scanWorkflows();
      w = this.workflows.find((x) => x.file === w.file) ?? w;
    }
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

  private templateMenu(): void {
    const items: MenuItem[] = TEMPLATE_NAMES.map((t) => ({ selectable: true, label: t, hint: TEMPLATE_HINTS[t], run: () => (t === 'discuss' ? this.discussMenu() : t === 'panel' ? this.panelMenu() : this.openLaunch({ kind: 'template', name: t, opts: {} }, t)) }));
    this.mode = { kind: 'menu', title: 'New workflow from a template', items, list: newList() };
    this.render();
  }

  /** Discuss: borrow two agents already open in Rex panes (attach slots), or start two new ones. */
  private discussMenu(): void {
    const items: MenuItem[] = [
      { selectable: true, label: 'Use open agents', hint: 'pick two agent panes already running in Rex', run: () => this.openLaunch({ kind: 'template', name: 'discuss', opts: { attach: true } }, 'discuss') },
      { selectable: true, label: 'Start new agents', hint: 'rex-wf starts both agents in new panes', run: () => this.openLaunch({ kind: 'template', name: 'discuss', opts: {} }, 'discuss') },
    ];
    this.mode = { kind: 'menu', title: 'Discuss: which agents?', items, list: newList(), back: () => this.templateMenu() };
    this.render();
  }

  /** Panel: ask agents already open in Rex panes (one numbered slot each), or start new ones. */
  private panelMenu(): void {
    const items: MenuItem[] = [
      { selectable: true, label: 'Ask open agents', hint: 'pick the agent panes already running in Rex', run: () => this.askOpenAgents() },
      { selectable: true, label: 'Start new agents', hint: 'rex-wf starts every panelist in a new pane', run: () => this.openLaunch({ kind: 'template', name: 'panel', opts: {} }, 'panel') },
    ];
    this.mode = { kind: 'menu', title: 'Panel: which agents?', items, list: newList(), back: () => this.templateMenu() };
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
    this.mode = { kind: 'launch', l, scroll: newBoxScroll() };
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
    this.mode = { kind: 'launch', l, scroll: newBoxScroll() };
  }

  private onLaunchKey(m: Extract<Mode, { kind: 'launch' }>, k: Key): Promise<void> | void {
    const l = m.l;
    if (boxScrollKey(m.scroll, k)) return this.render();
    if (k.kind === 'key' && k.name === 'esc') {
      this.mode = { kind: 'normal' };
      return this.render();
    }
    if (k.kind === 'key' && k.name === 'enter') return this.act(() => this.start(l));
    if (k.kind !== 'char' || k.ctrl || k.alt) return;
    const c = k.ch.toLowerCase();
    if (c === 's') return this.act(() => this.start(l));
    if (c === 'e') return this.settingsMenu(l);
    if (c === 'w') return this.saveAs(l);
    if (c === 'q' || c === 'n') {
      this.mode = { kind: 'normal' };
      return this.render();
    }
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
    const paths = entryPaths(e);
    const files = [paths.summaryFile, ...reportFiles(paths)].filter((f) => fs.existsSync(f));
    if (!files.length) return this.flash(`${e.run_id}: no summary yet (${e.artifacts_dir ? paths.summaryFile : path.relative(e.repo, paths.summaryFile)})`, true);
    return { kind: 'pager', files };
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
    const repo = this.o.repo;
    const head = repo ? `rex-wf · ${path.basename(repo)}${this.o.branch ? ` (${this.o.branch})` : ''}` : 'rex-wf · not in a git repo';
    scr.text(1, 0, fit(head, scr.cols - 2), { bold: true, fg: p.accent });
    if (this.ipc) {
      const live = '● live';
      scr.text(Math.max(0, scr.cols - textWidth(live) - 1), 0, live, { fg: p.ok });
    }
    const r = this.listRect();
    drawList(scr, p, r, this.list, rows, (row, y, sel) => this.drawRow(row, y, sel, r), { focused: this.mode.kind === 'normal' || this.mode.kind === 'input' });
    this.drawBar();
    this.menuRect = null;
    if (this.mode.kind === 'help') drawBox(scr, p, HELP, { keepLast: true });
    if (this.mode.kind === 'menu') this.drawMenu(this.mode);
    if (this.mode.kind === 'busy') drawBox(scr, p, [this.mode.text, '', 'Esc cancel'], { wrap: true });
    if (this.mode.kind === 'panes' || this.mode.kind === 'agents') this.mode.picker.draw(scr, p);
    if (this.mode.kind === 'agentForm') this.mode.form.draw(scr, p);
    if (this.mode.kind === 'review') this.mode.review.draw(scr, p);
    if (this.mode.kind === 'launch') this.drawLaunch(this.mode.l, this.mode.scroll);
    const out = scr.flush();
    if (out) this.term.write(out);
  }

  private drawRow(row: Row, y: number, sel: boolean, r: Rect): void {
    const scr = this.scr;
    const p = this.p;
    const bg = sel ? { bg: p.selBg } : {};
    const end = r.x + r.w - 1; // the last column holds the scroll marks
    if (row.kind === 'header') {
      const x = scr.text(r.x + 1, y, row.text, { bold: true, fg: p.accent });
      if (row.count !== undefined) scr.text(x + 1, y, `(${row.count})`, { fg: p.dim });
      return;
    }
    if (row.kind === 'info') {
      scr.text(r.x + 3, y, fit(row.text, end - r.x - 3), { fg: p.dim });
      return;
    }
    if (row.kind !== 'item') return;
    let x = r.x + 3;
    if (row.badge) {
      scr.text(x, y, fit(row.badge.text, 15), { ...bg, fg: row.badge.color, bold: sel });
      x += row.section === 'workflows' ? 2 : 16;
    }
    x = scr.text(x, y, fit(row.text, Math.max(1, end - x)), { ...bg, fg: p.fg, bold: true });
    const subWidth = row.section === 'needs' && row.note ? Math.floor((end - x - 2) * 0.6) : end - x - 2;
    if (row.sub && subWidth > 0) {
      const sub = row.section === 'needs' ? fitDestination(row.sub, subWidth) : fit(row.sub, subWidth);
      x = scr.text(x + 2, y, sub, { ...bg, fg: p.dim });
    }
    if (row.note && x + 2 < end) scr.text(x + 2, y, fit(row.note, end - x - 2), { ...bg, fg: row.noteColor ?? p.dim });
  }

  private drawBar(): void {
    const scr = this.scr;
    const p = this.p;
    const y = scr.rows - 1;
    const bar = { bg: p.barBg };
    scr.fill(0, y, scr.cols, 1, ' ', bar);
    const m = this.mode;
    const width = scr.cols - 2;
    let text: string;
    let style: { bg: string; fg: string | null; bold?: boolean } = { ...bar, fg: p.dim };
    if (m.kind === 'input') {
      const head = `${m.title}: `;
      const tail = '█   [Enter] ok  [Esc] cancel';
      text = head + fitTail(m.buf, width - textWidth(head) - textWidth(tail)) + tail;
      style = { ...bar, fg: p.accent, bold: true };
      // The prompt owns the bar: an error about the typed text goes on the row above it.
      if (this.message) scr.text(1, y - 1, fit(this.message.text, width), { fg: this.message.error ? p.needs : p.ok, bold: true });
    } else if (this.message) {
      text = this.message.text;
      style = { ...bar, fg: this.message.error ? p.needs : p.ok, bold: true };
    } else if (m.kind === 'menu') {
      text = '↑↓ select  ·  Enter pick  ·  Esc cancel';
    } else if (m.kind === 'busy') {
      text = `${m.text}  ·  Esc cancel`;
    } else if (m.kind === 'panes' || m.kind === 'agents') {
      text = m.picker.title;
      style = { ...bar, fg: p.accent, bold: true };
    } else if (m.kind === 'launch') {
      text = launchKeys(m.l);
      style = { ...bar, fg: p.accent, bold: true };
    } else {
      const row = this.selected();
      const hints = ['↑↓ select'];
      if (row?.section === 'workflows') hints.push('Enter/r run', 'e edit');
      else if (row?.section === 'needs' || row?.section === 'running') hints.push('Enter open canvas');
      else if (row?.section === 'recent') hints.push('Enter view summary');
      else if (row) hints.push('Enter choose');
      hints.push('? help', 'q quit');
      text = hints.join('  ·  ');
    }
    scr.text(1, y, fit(text, width), style);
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
  private drawLaunch(l: Launch, scroll: BoxScroll): void {
    const kind = l.source.kind === 'template' ? `template ${l.source.name}` : 'workflow';
    const lines = [`Run ${l.title} (${kind})`, '', ...previewLines(l.preview, l.labels)];
    if (l.task !== null) lines.push(`Task: ${l.task}`);
    lines.push('', launchKeys(l));
    drawBox(this.scr, this.p, lines, { wrap: true, keepLast: true, scroll });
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
      boxScrollWheel(mode.scroll, m.wheel);
      return this.render();
    }
    if (mode.kind !== 'normal') return;
    const r = this.listRect();
    if (m.wheel) {
      listWheel(this.list, this.rows, r.h, m.wheel);
      this.remember();
      return this.render();
    }
    const hit = listClick(this.list, this.rows, r, m);
    if (!hit) return;
    this.remember();
    if (hit === 'activate') return void this.act(this.selected()?.enter).catch((e: Error) => this.flash(e.message, true));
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
    const rows = this.layout();
    const r = listKey(this.list, rows, k, this.listRect().h);
    this.remember();
    if (r === 'esc') return this.quit();
    if (r === 'enter') return this.act(this.selected()?.enter);
    if (r === 'moved') return this.render();
    if (k.kind !== 'char' || k.ctrl || k.alt) return;
    if (k.ch === 'q') return this.quit();
    if (k.ch === '?') {
      this.mode = { kind: 'help' };
      return this.render();
    }
    const row = this.selected();
    if (k.ch === 'r' && row?.run) return this.act(row.run);
    if (k.ch === 'e' && row?.edit) return this.act(row.edit);
  }
}

const HELP = [
  'rex-wf Home',
  '',
  '↑↓ / jk / PgUp PgDn / Home End   move (wheel scrolls)',
  'Enter / click a selected row       open it:',
  '   Needs you, Running              the run\'s canvas',
  '   Workflows                       preview, then Start (asks for the task); e edits it',
  '   Create                          new workflow · from a template (preview, then',
  '                                   Start, Edit settings or Save as workflow) ·',
  '                                   combine replies agents already gave · demo',
  '   Recent                          the run\'s summary in $PAGER',
  'q / Esc                            quit (runs keep going)',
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

/** `done/total` over the work nodes (start / end markers do not count). */
function progress(s: RunSnapshot, p: Palette): string {
  const work = s.nodes.filter((n: NodeView) => n.type !== 'start' && n.type !== 'end');
  const done = work.filter((n) => statusStyle(n, p).badge.startsWith('✓')).length;
  return `${done}/${work.length} done`;
}

function age(ms: number): string {
  if (!Number.isFinite(ms)) return '';
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** The latest report.md of every report node of a run. */
function reportFiles(paths: RunPaths): string[] {
  const out: string[] = [];
  let nodes: string[];
  try {
    nodes = fs.readdirSync(paths.nodesDir).filter((n) => !n.startsWith('_')).sort();
  } catch {
    return out;
  }
  for (const n of nodes) {
    let iters: number[];
    try {
      iters = fs
        .readdirSync(paths.nodeDir(n))
        .map((d) => /^iter-(\d+)$/.exec(d)?.[1])
        .filter((d): d is string => d !== undefined)
        .map(Number)
        .sort((a, b) => b - a);
    } catch {
      continue;
    }
    for (const i of iters) {
      const f = path.join(paths.iterDir(n, i), 'report.md');
      if (fs.existsSync(f)) {
        out.push(f);
        break;
      }
    }
  }
  return out;
}

function defaultCheck(repo: string, file: string): WorkflowCheck {
  const r = validateFile(repo, file);
  const err = r.diagnostics.find((d) => d.level === 'error');
  return { ok: r.ok, name: r.workflow?.name, error: err ? `${err.at ? `${err.at}: ` : ''}${err.message}` : undefined };
}

// ---------------------------------------------------------------------------
// The CLI loop: Home, then the step it asked for, then Home again.
// ---------------------------------------------------------------------------

export interface HomeSteps {
  canvas(runId: string, focus?: FocusTarget): Promise<void>;
  edit(file: string): Promise<void>;
  pager(files: string[]): Promise<void> | void;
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
        else if (exit.kind === 'pager') await steps.pager(exit.files);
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
    pager(files) {
      const pager = process.env.PAGER || 'less -R';
      foreground(() => spawnSync('/bin/sh', ['-c', `${pager} "$@"`, 'sh', ...files], { stdio: 'inherit' }));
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
