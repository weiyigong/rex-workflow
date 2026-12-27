/**
 * The Home block: what needs you, the active runs, saved workflows, ways to begin one, and what ran last.
 * It shows and opens things only. A launch, the editor and the demo are the terminal programs that they
 * always were, each in a new tab, so all the questions they ask before a run are asked there.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Style, fit, textWidth } from '../canvas/buffer.ts';
import { TEMPLATE_HINTS, age, recentRuns, runFiles } from '../canvas/homeData.ts';
import type { Palette } from '../canvas/renderer.ts';
import { needsAttention } from '../schema/attention.ts';
import type { NodeView, RunSnapshot } from '../schema/ipc.ts';
import { Discovery, type DiscoveryOptions } from './discovery.ts';
import type { ActionName } from './keymap.ts';
import { isLive, runSummary } from './monitor.ts';
import type { Outcome, Program, Step } from './navigator.ts';
import { byStart, needLines, waitingSteps } from './needsYou.ts';
import type { BlockContext } from './rexProtocol.ts';
import { type BlockDeps, type Entry, type Line, StepListBlock, type Where } from './stepList.ts';

type Go = () => Promise<Outcome>;
/** An entry that is no step, and where it leads. A text says why it leads nowhere. */
interface Place extends Entry {
  open: Go | string;
  canvas?: Go;
  edit?: Go;
}

interface Row {
  mark: string;
  tone: keyof Pick<Palette, 'ok' | 'error' | 'dim' | 'working' | 'accent'>;
  name: string;
  more: string;
}

/** The folder that the option names, as the registry of runs writes it. */
function repoOption(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const dir = path.resolve(os.homedir(), value.trim().replace(/^~(?=\/|$)/, os.homedir()));
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

/** The step to show when a whole run is opened: what waits for the user, else what is under way, else what began last. */
export function stepToShow(run: RunSnapshot): Step | null {
  const begun = run.nodes.filter((n) => n.iter > 0);
  const latest = [...begun].sort((a, b) => (b.started_at ?? '').localeCompare(a.started_at ?? ''))[0];
  const node: NodeView | undefined = begun.find(needsAttention) ?? begun.find(isLive) ?? latest;
  return node ? { key: `run:${run.run_id}`, run, node } : null;
}

export class HomeBlock extends StepListBlock {
  protected readonly name = 'Home';
  protected override readonly footer: ActionName[] = ['open_selected', 'decide_selected', 'edit_selected', 'focus_selected', 'toggle_filter', 'refresh', 'toggle_help'];
  protected override readonly decidesOnOpen = true;
  protected override readonly worksOffline = true;
  private readonly repo: string | null;
  private readonly found: Discovery;

  constructor(ctx: BlockContext, deps: BlockDeps & { discovery?: DiscoveryOptions }, options: Record<string, unknown>, saved: unknown) {
    super(ctx, deps, saved);
    this.repo = repoOption(options.repo);
    this.found = new Discovery(this.repo, () => this.update(), deps.discovery);
  }

  override close(): void {
    this.found.stop();
    super.close();
  }

  protected override async refresh(): Promise<object> {
    this.found.read();
    this.update();
    return super.refresh();
  }

  private active(): RunSnapshot[] {
    return [...this.feed.runs.values()].filter((r) => r.state !== 'ended' && (!this.repo || r.repo === this.repo)).sort(byStart);
  }

  protected summary(): string {
    const waiting = waitingSteps(this.feed.runs.values()).length;
    const n = this.active().length;
    return [...(this.repo ? [path.basename(this.repo)] : []), `${waiting} waiting`, `${n} active ${n === 1 ? 'run' : 'runs'}`].join(' · ');
  }

  protected filterName(): string {
    return this.filter ? 'runs' : 'all';
  }

  protected empty(): string {
    return '';
  }

  protected ticking(): boolean {
    return this.active().length > 0;
  }

  protected override way(e: Entry, where: Where): Go | string {
    if (e.step) return super.way(e, where);
    const place = e as Place;
    return (where === 'open' ? place.open : place[where]) ?? super.way(e, where);
  }

  private start(label: string, args: string[], cwd: string): Go {
    const program: Program = { label, args, cwd };
    return () => this.navigator.start(this.ctx.id, program);
  }

  protected build(): Line[] {
    const lines = [...this.needs(), ...this.running()];
    return this.filter ? lines : [...lines, ...this.workflows(), ...this.create(), ...this.recent()];
  }

  // --- the sections ---------------------------------------------------------------------------------

  private needs(): Line[] {
    const steps = waitingSteps(this.feed.runs.values());
    const { link, seenAt } = this.feed;
    const none = link === 'live' ? 'Nothing needs you.'
      : link === 'connecting' ? 'Connecting to the rex-wf daemon…'
      : seenAt === null ? 'The rex-wf daemon is not running. It starts with the next run.' : 'Nothing needed you when the rex-wf daemon was last there.';
    return this.section('Needs You', steps.length, steps.flatMap((s) => needLines(s, this.scr, this.p, path.basename(s.run.repo))), none);
  }

  private running(): Line[] {
    const live = this.active();
    const rows = live.map((run) => {
      const step = stepToShow(run);
      const go = step ? () => this.navigator.canvas(this.ctx.id, step) : 'The run has only just begun: try again in a moment';
      return this.row({
        key: `run:${run.run_id}`, name: run.run_id, button: ' open canvas ', open: go, ...(typeof go === 'string' ? {} : { canvas: go }),
        data: { kind: 'run', run_id: run.run_id, workflow: run.workflow, repo: run.repo, state: run.state, detail: run.detail },
      }, () => ({ mark: '●', tone: 'working', name: run.run_id, more: [path.basename(run.repo), runSummary(run, this.now())].join(' · ') }));
    });
    // Without a daemon the registry still knows them. Their canvas starts it, and only when it is asked for.
    const known = new Set(this.feed.runs.keys());
    const asleep = this.feed.link === 'live' ? [] : Object.values(this.found.index)
      .filter((e) => e.status === 'active' && !known.has(e.run_id) && (!this.repo || e.repo === this.repo))
      .sort((a, b) => a.started_at.localeCompare(b.started_at));
    for (const e of asleep) {
      const go = this.start('rex-wf canvas', ['canvas', '--run', e.run_id], e.repo);
      rows.push(this.row({
        key: `run:${e.run_id}`, name: e.run_id, button: ' open canvas ', open: go, canvas: go,
        data: { kind: 'run', run_id: e.run_id, workflow: e.workflow, repo: e.repo, state: null, detail: null },
      }, () => ({ mark: '○', tone: 'dim', name: e.run_id, more: `${path.basename(e.repo)} · state unknown without the daemon` })));
    }
    return this.section('Active Runs', rows.length, rows, 'No run is active.');
  }

  private workflows(): Line[] {
    const { repos } = this.found;
    const rows = repos.flatMap(({ repo, workflows }) => workflows.map((w) => {
      const place: Place = {
        key: `wf:${w.file}`, name: w.base, button: w.ok ? ' run ' : ' invalid ',
        open: w.ok ? this.start(`run ${w.base}`, ['home', '--run', w.file], repo) : `${w.base} is not valid${w.error ? `: ${w.error}` : ''}. Edit it first`,
        edit: this.start(`edit ${w.base}`, ['canvas', '--edit', w.file], repo),
        data: { kind: 'workflow', name: w.base, file: w.file, repo, valid: w.ok, error: w.error ?? null },
      };
      return this.row(place, () => ({ mark: w.ok ? '✓' : '✗', tone: w.ok ? 'ok' : 'error', name: w.base, more: [...(this.repo ? [] : [path.basename(repo)]), ...(w.ok ? [] : [w.error ?? 'not valid'])].join(' · ') }));
    }));
    const none = this.repo ? `${path.basename(this.repo)} has no saved workflow yet.` : 'No repository with saved workflows had a run yet. Open Home with one:\nrex block new com.rexwf.home \'{"repo":"<folder>"}\'';
    return this.section('Saved Workflows', rows.length, rows, none);
  }

  private create(): Line[] {
    const repo = this.repo ?? this.found.repos[0]?.repo;
    const at = repo && !this.repo ? ` in ${path.basename(repo)}` : '';
    const item = (id: string, name: string, more: string, args: string[], cwd: string) =>
      this.row({ key: `create:${id}`, name, button: ' open ', open: this.start(`rex-wf ${args.join(' ')}`, args, cwd), data: { kind: 'create', name, repo: repo ?? null } }, () => ({ mark: '+', tone: 'accent', name, more }));
    return this.section('Create', null, [
      ...(repo ? [
        item('new', `New workflow${at}`, 'name it, then draw it', ['home', '--new'], repo),
        item('template', `From a template${at}`, Object.keys(TEMPLATE_HINTS).join(', '), ['home', '--template'], repo),
        item('more', `More ways to begin${at}`, 'open agents, combined replies', ['home'], repo),
      ] : []),
      item('demo', 'Try the demo', 'a sample run with fake agents', ['demo'], repo ?? os.homedir()),
    ], '');
  }

  private recent(): Line[] {
    const rows = recentRuns(this.found.index, this.repo).map((e) => this.row({
      key: `recent:${e.run_id}`, name: e.run_id, button: ' read ',
      open: async () => {
        const files = runFiles(e);
        return files.length ? this.showFiles(`the summary of ${e.run_id}`, files) : { status: 'failed', message: `${e.run_id} left no summary` };
      },
      data: { kind: 'recent', run_id: e.run_id, workflow: e.workflow, repo: e.repo, started_at: e.started_at },
    }, () => ({ mark: '■', tone: 'dim', name: e.run_id, more: [...(this.repo ? [] : [path.basename(e.repo)]), age(this.now() - Date.parse(e.started_at))].join(' · ') })));
    return this.section('Recent Runs', rows.length, rows, 'No run has ended yet.');
  }

  // --- their lines ----------------------------------------------------------------------------------

  /** `none`: the lines to show without rows. */
  private section(title: string, count: number | null, rows: Line[], none: string): Line[] {
    const plain = (draw: Line['draw']): Line => ({ selectable: false, entry: null, draw });
    const { scr, p } = this;
    return [
      plain((r, y) => {
        const x = scr.text(r.x + 1, y, title, { bold: true, fg: p.accent });
        if (count !== null) scr.text(x + 1, y, `(${count})`, { fg: p.dim });
      }),
      ...(rows.length ? rows : none.split('\n').map((text) => plain((r, y) => scr.text(r.x + 2, y, fit(text, r.w - 3), { fg: p.dim })))),
      plain(() => {}),
    ];
  }

  private row(place: Place, look: () => Row): Line {
    return {
      selectable: true,
      entry: place,
      draw: (r, y, { selected }) => {
        const { scr, p } = this;
        const { mark, tone, name, more } = look();
        const on: Style = { bg: selected ? p.selBg : null };
        scr.text(r.x, y, selected ? '› ' : '  ', { ...on, fg: p.accent });
        const x = scr.text(r.x + 2, y, mark, { ...on, fg: p[tone] }) + 1;
        const w = Math.min(textWidth(name), Math.max(8, r.w - 4));
        scr.text(x, y, fit(name, w), { ...on, bold: true });
        const at = x + w + 2;
        if (at < r.x + r.w) scr.text(at, y, fit(more, r.x + r.w - at), { ...on, fg: p.dim });
      },
    };
  }
}
