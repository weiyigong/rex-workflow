/**
 * The Home block: what needs you, the active runs, saved workflows, ways to begin one, and what ran last.
 * It shows and opens things only. A launch, the editor and the demo are the terminal programs that they
 * always were, each in a new tab, so all the questions they ask before a run are asked there.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Style, fit, textWidth } from '../canvas/buffer.ts';
import { durationHolds, elapsedMs } from '../canvas/graphModel.ts';
import { TEMPLATE_HINTS, age, recentRuns, repairHint, runFiles } from '../canvas/homeData.ts';
import type { Palette } from '../canvas/renderer.ts';
import { repoLabels, runName } from '../schema/attention.ts';
import type { RunSnapshot } from '../schema/ipc.ts';
import { Discovery, type DiscoveryOptions } from './discovery.ts';
import type { ActionName } from './keymap.ts';
import { runSummary } from './monitor.ts';
import type { Program } from './navigator.ts';
import { activeRepos, needLines, waiting } from './needsYou.ts';
import type { BlockContext } from './rexProtocol.ts';
import { type BlockDeps, type Entry, type Go, type Line, StepListBlock } from './stepList.ts';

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

/** An active run: as the daemon tells it now, as it told it before it went away, or only as the registry has it. */
interface Active {
  run_id: string;
  workflow: string;
  repo: string;
  started_at: string | null;
  run: RunSnapshot | null;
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

  /**
   * One list for the header and the section. Without a daemon it is what the daemon said last, as far as the
   * registry does not know better, and the runs that only the registry has.
   */
  private active(): Active[] {
    const { runs, link } = this.feed;
    const all: Active[] = [...runs.values()].filter((r) => r.state !== 'ended').map((run) => ({ run_id: run.run_id, workflow: run.workflow, repo: run.repo, started_at: run.started_at, run }));
    const { index } = this.found;
    const told = link === 'live' ? all : all.filter(({ run_id, repo }) => !index[run_id] || (index[run_id].status === 'active' && index[run_id].repo === repo));
    const now = link === 'live' ? told : [
      ...told,
      ...Object.values(index).filter((e) => e.status === 'active' && !told.some((a) => a.run_id === e.run_id)).map(({ run_id, workflow, repo, started_at }) => ({ run_id, workflow, repo, started_at, run: null })),
    ];
    return now.filter((a) => !this.repo || a.repo === this.repo)
      .sort((a, b) => (a.started_at ?? '').localeCompare(b.started_at ?? '') || a.run_id.localeCompare(b.run_id));
  }

  protected summary(): string {
    const needs = waiting(this.feed.runs.values()).length;
    const n = this.active().length;
    return [...(this.repo ? [path.basename(this.repo)] : []), `${needs} waiting`, `${n} active ${n === 1 ? 'run' : 'runs'}`].join(' · ');
  }

  protected filterName(): string {
    return this.filter ? 'runs' : 'all';
  }

  protected empty(): string {
    return '';
  }

  private start(label: string, args: string[], cwd: string): Go {
    const program: Program = { label, args, cwd };
    return () => this.navigator.start(this.ctx.id, program);
  }

  protected build(): Line[] {
    const lines = [...this.warnings(), ...this.needs(), ...this.running()];
    return this.filter ? lines : [...lines, ...this.workflows(), ...this.create(), ...this.recent()];
  }

  // --- the sections ---------------------------------------------------------------------------------

  private warnings(): Line[] {
    const { warning } = this.found;
    return warning ? [
      { selectable: false, entry: null, draw: (r, y) => this.scr.text(r.x + 1, y, fit(`⚠ ${warning}`, r.w - 2), { fg: this.p.needs }) },
      { selectable: false, entry: null, draw: () => {} },
    ] : [];
  }

  private needs(): Line[] {
    const all = waiting(this.feed.runs.values());
    // This Home's own repository is on the screen also when it has no run.
    const labels = repoLabels([...activeRepos(this.feed.runs.values()), ...(this.repo ? [this.repo] : [])]);
    const { link, seenAt } = this.feed;
    const none = link === 'live' ? 'Nothing needs you.'
      : link === 'connecting' ? 'Connecting to the rex-wf daemon…'
      : seenAt === null ? 'The rex-wf daemon is not running. It starts with the next run.' : 'Nothing needed you when the rex-wf daemon was last there.';
    return this.section('Needs You', all.length, all.flatMap((w) => needLines(w, { scr: this.scr, p: this.p, toRun: (run) => this.toRun(run), now: this.now }, labels.get(w.run.repo))), none);
  }

  private running(): Line[] {
    const live = this.feed.link === 'live';
    const rows = this.active().map((a) => {
      const { run_id, workflow, repo, run } = a;
      // Without a daemon the canvas starts it, and only when it is asked for.
      const go = live && run ? this.toRun(run) : this.start('rex-wf canvas', ['canvas', '--run', run_id], repo);
      const more = (now: RunSnapshot | null) => (live && now ? runSummary(now, this.now()) : now ? `was ${now.state} before the daemon went away` : 'state unknown without the daemon');
      return this.row({
        key: `run:${run_id}`, name: run_id, button: ' open canvas ', ways: { open: go, canvas: go },
        data: { kind: 'run', run_id, workflow, repo, state: run?.state ?? null, detail: run?.detail ?? null, current: live },
      }, () => ({ mark: live ? '●' : '○', tone: live ? 'working' : 'dim', name: runName(a), more: [path.basename(repo), more(run)].join(' · ') }), () => {
        const ms = live ? elapsedMs(run?.started_at, this.now()) : null;
        return ms === null ? null : durationHolds(ms);
      });
    });
    return this.section('Active Runs', rows.length, rows, 'No run is active.');
  }

  private workflows(): Line[] {
    const { repos } = this.found;
    const rows = repos.flatMap(({ repo, workflows }) => workflows.map((w) => {
      const invalid = w.editable ? `${w.base} is not valid${w.error ? `: ${w.error}` : ''}. Edit it first` : repairHint(w);
      const place: Entry = {
        key: `wf:${w.file}`, name: w.base, button: w.ok ? ' run ' : ' invalid ',
        ways: {
          open: w.ok ? this.start(`run ${w.base}`, ['home', '--run', w.file], repo) : invalid,
          edit: w.editable ? this.start(`edit ${w.base}`, ['canvas', '--edit', w.file], repo) : invalid,
        },
        data: { kind: 'workflow', name: w.base, file: w.file, repo, valid: w.ok, editable: w.editable, error: w.error ?? null },
      };
      return this.row(place, () => ({ mark: w.ok ? '✓' : '✗', tone: w.ok ? 'ok' : 'error', name: w.base, more: [...(this.repo ? [] : [path.basename(repo)]), ...(w.ok ? [] : [w.error ?? 'not valid'])].join(' · ') }));
    }));
    const none = this.found.missing ? `There is no folder ${this.repo}. Open Home with one that exists:\nrex block new com.rexwf.home '{"repo":"<folder>"}'` : this.repo ? `${path.basename(this.repo)} has no saved workflow yet.` : 'No repository with saved workflows had a run yet. Open Home with one:\nrex block new com.rexwf.home \'{"repo":"<folder>"}\'';
    return this.section('Saved Workflows', rows.length, rows, none);
  }

  private create(): Line[] {
    const repo = this.found.missing ? undefined : (this.repo ?? this.found.repos[0]?.repo);
    const at = repo && !this.repo ? ` in ${path.basename(repo)}` : '';
    const item = (id: string, name: string, more: string, args: string[], cwd: string) =>
      this.row({ key: `create:${id}`, name, button: ' open ', ways: { open: this.start(`rex-wf ${args.join(' ')}`, args, cwd) }, data: { kind: 'create', name, repo: repo ?? null } }, () => ({ mark: '+', tone: 'accent', name, more }));
    return this.section('Create', null, [
      // The repository is part of the key: when another one ran last, the selected entry must not turn into its.
      ...(repo ? [
        item(`new:${repo}`, `New workflow${at}`, 'name it, then draw it', ['home', '--new'], repo),
        item(`template:${repo}`, `From a template${at}`, Object.keys(TEMPLATE_HINTS).join(', '), ['home', '--template'], repo),
        item(`more:${repo}`, `More ways to begin${at}`, 'open agents, combined replies', ['home'], repo),
      ] : []),
      item('demo', 'Try the demo', 'a sample run with fake agents', ['demo'], repo ?? os.homedir()),
    ], '');
  }

  private recent(): Line[] {
    const rows = recentRuns(this.found.index, this.repo).map((e) => this.row({
      key: `recent:${e.run_id}`, name: e.run_id, button: ' read ',
      ways: {
        open: async () => {
          const { files, root } = runFiles(e);
          return files.length ? this.showFiles(`the summary of ${e.run_id}`, files, root) : { status: 'failed', message: `${e.run_id} left no summary` };
        },
      },
      data: { kind: 'recent', run_id: e.run_id, workflow: e.workflow, repo: e.repo, started_at: e.started_at },
    }, () => ({ mark: '■', tone: 'dim', name: runName(e), more: [...(this.repo ? [] : [path.basename(e.repo)]), age(this.now() - Date.parse(e.started_at))].join(' · ') })));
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

  private row(place: Entry, look: () => Row, refreshIn?: Line['refreshIn']): Line {
    return {
      selectable: true,
      entry: place,
      refreshIn,
      draw: (r, y, { selected }) => {
        const { scr } = this;
        const p = selected ? this.p.sel : this.p;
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
