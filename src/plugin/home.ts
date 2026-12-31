/**
 * The Home block: what needs you, the active runs, saved workflows, ways to begin one, and what ran last.
 * It shows and opens things only. A launch, the editor and the demo are the terminal programs that they
 * always were, each in a new tab, so all the questions they ask before a run are asked there.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Style, fit, fitFields, textWidth } from '../canvas/buffer.ts';
import { commandLines, durationHolds, elapsedMs } from '../canvas/graphModel.ts';
import { MORE_TEMPLATES, START_TEMPLATES, TEMPLATE_HINTS, age, recentRuns, repairHint } from '../canvas/homeData.ts';
import type { Palette } from '../canvas/renderer.ts';
import { type RunStart, isRegistered, repoLabels, runName, sameRun } from '../schema/attention.ts';
import type { RunSnapshot } from '../schema/ipc.ts';
import { Discovery, type DiscoveryOptions } from './discovery.ts';
import { runSummary } from './monitor.ts';
import type { Program } from './navigator.ts';
import { type Waiting, activeRepos, namesOf, needLines, waiting } from './needsYou.ts';
import type { BlockContext } from './rexProtocol.ts';
import { type BlockDeps, type Entry, type Go, type Identity, type Line, StepListBlock } from './stepList.ts';

interface Row {
  mark: string;
  tone: keyof Pick<Palette, 'ok' | 'error' | 'dim' | 'working'>;
  name: string;
  /** Where it is, if that is to be said. */
  place?: string | undefined;
  /** What else is said about it, in `w` columns. */
  more: (w: number) => string;
}

/** Where the hints of the ways to begin stand, counted from the name. */
const HINT_AT = 10;
const OPEN_FOR = commandLines("rex block new com.rexwf.home '{\"repo\":\"<folder>\"}'", 56);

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

interface Item {
  entry: Entry;
  row: Row;
  refreshIn?: Line['refreshIn'];
}

const blank: Line = { selectable: false, entry: null, draw: () => {} };

export class HomeBlock extends StepListBlock {
  protected readonly name = 'Home';
  protected readonly views = ['all', 'runs'] as const;
  protected override readonly edits = true;
  protected override readonly decidesOnOpen = true;
  protected override readonly worksOffline = true;
  private readonly repo: string | null;
  private readonly found: Discovery;
  /** What to call each repository on the screen, the same in every section. */
  private names = new Map<string, string>();
  /** The ids that are of one run for the daemon and of another one for the registry. */
  private torn: ReadonlySet<string> = new Set();

  constructor(ctx: BlockContext, deps: BlockDeps & { discovery?: DiscoveryOptions }, options: Record<string, unknown>, saved: unknown) {
    super(ctx, deps, saved);
    this.repo = repoOption(options.repo);
    this.found = new Discovery(this.repo, () => this.update(), deps.discovery);
  }

  override close(): void {
    this.found.stop();
    super.close();
  }

  /** What is in files is known from the first look on. */
  protected override tells(what: Identity): boolean {
    return super.tells(what) || (this.feed.link === 'offline' && /^(wf|create|recent):/.test(what.key));
  }

  protected override async refresh(): Promise<object> {
    this.found.read();
    this.update();
    return super.refresh();
  }

  /**
   * The active runs that the daemon tells of. While it is there, it wins over the registry: it says at once what
   * changes, and the registry is read only now and then. Once it is gone, only the registry goes on being read, and so
   * wins for each run that it has: what the daemon said last is shown where both mean the same run and it did not end.
   */
  private told(): RunSnapshot[] {
    const all = [...this.feed.runs.values()].filter((r) => r.state !== 'ended');
    const { index } = this.found;
    return this.feed.link === 'live' ? all : all.filter((r) => !index[r.run_id] || (index[r.run_id]!.status === 'active' && isRegistered(index[r.run_id]!, r)));
  }

  /** Those, and without a daemon the ones that only the registry has. One list for the header and the section. */
  private active(): Active[] {
    const told = this.told().map((run): Active => ({ run_id: run.run_id, workflow: run.workflow, repo: run.repo, started_at: run.started_at, run }));
    const now = this.feed.link === 'live' ? told : [
      ...told,
      ...Object.values(this.found.index).filter((e) => e.status === 'active' && !told.some((a) => a.run_id === e.run_id)).map(({ run_id, workflow, repo, started_at }) => ({ run_id, workflow, repo, started_at, run: null })),
    ];
    return now.filter((a) => !this.repo || a.repo === this.repo)
      .sort((a, b) => (a.started_at ?? '').localeCompare(b.started_at ?? '') || a.run_id.localeCompare(b.run_id));
  }

  protected summary(): string[] {
    const repo = this.repo ? [path.basename(this.repo)] : [];
    if (this.feed.link !== 'live') return repo;
    const needs = waiting(this.told()).length;
    const n = this.active().length;
    return [...repo, needs ? `${needs} waiting` : 'nothing waiting', ...(n ? [`${n} active ${n === 1 ? 'run' : 'runs'}`] : [])];
  }

  /** With the filter on: all else always has a way to begin. */
  protected empty(): string {
    return this.repo ? `No active run in ${path.basename(this.repo)}.` : 'No active run.';
  }

  protected override showsRuns(): boolean {
    return waiting(this.told()).length > 0 || this.active().some((a) => a.run);
  }

  private start(label: string, args: string[], cwd: string): Go {
    const program: Program = { label, args, cwd };
    return () => this.navigator.start(this.ctx.id, program);
  }

  protected build(): Line[] {
    const { index, repos } = this.found;
    this.torn = new Set([...this.feed.runs.values()].filter((r) => r.state !== 'ended' && index[r.run_id] && !isRegistered(index[r.run_id]!, r)).map((r) => r.run_id));
    this.names = repoLabels([
      ...(this.repo ? [this.repo] : []), ...activeRepos(this.told()),
      ...[...this.active(), ...repos, ...recentRuns(index, this.repo)].map((x) => x.repo),
    ]);
    const all = [...this.warnings(), this.needs(), this.running(), ...(this.filter ? [] : [this.workflows(), this.create(), this.recent()])];
    return all.filter((s) => s.length).flatMap((s, i) => (i ? [blank, ...s] : s)).map((l) => this.withheld(l));
  }

  /**
   * A run is opened by its id. While that means two runs, a row still says what is known of one of them, but it is
   * nothing to select, so a selection of either one is lost.
   */
  private withheld(l: Line): Line {
    return l.entry?.run && this.torn.has(l.entry.run.run_id) ? { ...l, selectable: false, entry: null } : l;
  }

  // --- the sections ---------------------------------------------------------------------------------

  private warnings(): Line[][] {
    const { warning, missing } = this.found;
    return [
      warning ? this.prose(`⚠ ${warning}`, this.p.needs) : [],
      missing ? [...this.prose(`There is no folder ${this.repo}. Open Home with one that exists:`, this.p.muted), ...this.openFor()] : [],
    ];
  }

  private openFor(): Line[] {
    return OPEN_FOR.map((text) => ({ selectable: false, entry: null, draw: (r, y) => void this.scr.text(r.x + 2, y, text, { fg: this.p.dim }) }));
  }

  private needs(): Line[] {
    const all = waiting(this.told());
    // This Home's own repository is on the screen also when it has no run.
    const several = namesOf([...activeRepos(this.told()), ...(this.repo ? [this.repo] : [])]);
    const lines = needLines(all, { scr: this.scr, p: this.inks(), toRun: (run) => this.toRun(run), now: this.clock }, several && this.names);
    return this.section('Needs you', [...lines, ...this.elsewhere(all)]);
  }

  /** Only the registry knows of these runs now, and it does not say whether they wait for somebody. */
  private elsewhere(shown: readonly Waiting[]): Line[] {
    if (!this.repo || this.feed.link !== 'offline') return [];
    const n = Object.values(this.found.index).filter((e) => e.status === 'active' && e.repo !== this.repo && !shown.some((w) => w.run.run_id === e.run_id)).length;
    if (!n) return [];
    const runs = n === 1 ? '1 active run in another repository: whether it needs' : `${n} active runs in other repositories: whether they need`;
    return this.prose(`${runs} you is not known while the daemon is offline.`, this.p.muted);
  }

  private running(): Line[] {
    const live = this.feed.link === 'live';
    return this.section('Active runs', this.rows(this.active().map((a): Item => {
      const { run_id, workflow, repo, run } = a;
      // Without a daemon the canvas starts it, and only when it is asked for.
      const go = live && run ? this.toRun(run) : this.start('rex-wf canvas', ['canvas', '--run', run_id], repo);
      const how = (w: number) => (live && run ? runSummary(run, this.now(), w) : run ? `was ${run.state}` : 'state unknown');
      return {
        entry: {
          key: `run:${run_id}`, run: a, name: run_id, verb: 'canvas', ways: { open: go, canvas: go },
          data: { kind: 'run', run_id, workflow, repo, state: run?.state ?? null, detail: run?.detail ?? null, current: live },
        },
        row: { mark: live ? '●' : '○', tone: live ? 'working' : 'dim', name: runName(a), place: this.place(repo), more: how },
        refreshIn: () => {
          const ms = live ? elapsedMs(run?.started_at, this.now()) : null;
          return ms === null ? null : durationHolds(ms);
        },
      };
    })));
  }

  private workflows(): Line[] {
    return this.section('Workflows', this.rows(this.found.repos.flatMap(({ repo, workflows }) => workflows.map((w): Item => {
      const invalid = w.editable ? `${w.base} is not valid${w.error ? `: ${w.error}` : ''}. Edit it first` : repairHint(w);
      return {
        entry: {
          key: `wf:${w.file}`, name: w.base, verb: 'preview',
          ways: {
            open: w.ok ? this.start(`run ${w.base}`, ['home', '--run', w.file], repo) : invalid,
            edit: w.editable ? this.start(`edit ${w.base}`, ['canvas', '--edit', w.file], repo) : invalid,
          },
          data: { kind: 'workflow', name: w.base, file: w.file, repo, valid: w.ok, editable: w.editable, error: w.error ?? null },
        },
        row: {
          mark: w.ok ? '✓' : '✗', tone: w.ok ? 'ok' : 'error', name: w.base, place: this.place(repo),
          more: () => (w.ok ? (w.shape ?? '') : (w.error ?? 'not valid')),
        },
      };
    }))));
  }

  /** Each opens a new tab with a preview, a question or the demo. A run only begins there. */
  private create(): Line[] {
    const { missing, startIn } = this.found;
    const item = (id: string, name: string, hint: string, verb: string, args: string[], cwd: string): Item => ({
      entry: { key: `create:${id}`, name, verb, ways: { open: this.start(`rex-wf ${args.join(' ')}`, args, cwd) }, data: { kind: 'create', name, repo: startIn } },
      row: { mark: '+', tone: 'dim', name, more: () => hint },
    });
    // The folder is part of the key: when another repository ran last, the selected entry must not turn into its.
    const folder = startIn ?? this.repo ?? os.homedir();
    const items = [
      ...(startIn ? [
        ...START_TEMPLATES.map((t) => item(`${t}:${startIn}`, `${t[0]!.toUpperCase()}${t.slice(1)}`, TEMPLATE_HINTS[t], t === 'solo' ? 'preview' : 'choose agents', ['home', '--template', t], startIn)),
        item(`template:${startIn}`, 'More…', MORE_TEMPLATES.join(', '), 'choose', ['home', '--template'], startIn),
        item(`new:${startIn}`, 'New…', 'name a workflow, then draw it', 'name', ['home', '--new'], startIn),
      ] : []),
      ...(missing ? [] : [item(`attach:${folder}`, 'Attach…', 'ask open agents, or combine their replies', 'open', ['home'], folder)]),
      item('demo', 'Try demo', 'a sample run with fake agents', 'try', ['demo'], missing ? os.homedir() : folder),
    ];
    const title = startIn && !this.repo ? `Start in ${this.names.get(startIn)}` : 'Start';
    const other = this.repo || startIn ? [] : [blank, ...this.prose('For the workflows of one repository:', this.p.dim), ...this.openFor()];
    return [...this.section(title, this.rows(items, HINT_AT)), ...other];
  }

  private recent(): Line[] {
    // What there is to read under its id is of the run that has it now.
    const reused = (e: RunStart) => this.feed.link === 'live' && this.told().some((r) => r.run_id === e.run_id && !sameRun(e, r));
    return this.section('Recent', this.rows(recentRuns(this.found.index, this.repo).filter((e) => !reused(e)).map((e): Item => ({
      entry: {
        key: `recent:${e.run_id}`, run: e, name: e.run_id, verb: 'read', ready: () => this.found.readable.has(e),
        ways: {
          open: async () => {
            const { files, root } = this.found.readable.files(e);
            return files.length ? this.showFiles(`the summary of ${e.run_id}`, files, root) : { status: 'failed', message: `${e.run_id} left no summary` };
          },
        },
        data: { kind: 'recent', run_id: e.run_id, workflow: e.workflow, repo: e.repo, started_at: e.started_at },
      },
      row: { mark: '■', tone: 'dim', name: runName(e), place: this.place(e.repo), more: () => age(this.now() - Date.parse(e.started_at)) },
    }))));
  }

  // --- their lines ----------------------------------------------------------------------------------

  /** Where something is. A Home for one repository says so in its header, and nowhere else. */
  private place(repo: string): string | undefined {
    return this.repo ? undefined : this.names.get(repo);
  }

  private section(title: string, lines: Line[]): Line[] {
    return lines.length ? [{ selectable: false, entry: null, draw: (r, y) => void this.scr.text(r.x + 2, y, title, { fg: this.p.muted }) }, ...lines] : [];
  }

  /**
   * What is said about each stands in one column, `at` columns after the names begin. A longer name moves only its own,
   * and so does a place that needs the room: the two together tell a row from every other one.
   */
  private rows(items: Item[], at = Math.min(Math.floor(this.scr.cols * 0.4), Math.max(0, ...items.map((i) => textWidth(i.row.name))) + 2)): Line[] {
    const { scr } = this;
    const fields = items.map(({ row }) => [row.name, row.place ?? '']);
    return items.map(({ entry, row, row: { mark, tone, more }, refreshIn }, nth) => ({
      selectable: true,
      entry,
      refreshIn,
      draw: (r, y, { selected }) => {
        const p = selected ? this.p.sel : this.p;
        const on: Style = { bg: selected ? p.selBg : null };
        if (selected) scr.text(r.x, y, '❯', { ...on, fg: p.accent });
        scr.text(r.x + 2, y, mark, { ...on, fg: p[tone] });
        const [from, end] = [r.x + 4, r.x + r.w];
        // The name and the place with two columns between, or the name alone.
        const both = !!fields[nth]![1] && end - from >= 4;
        const [name, place] = fitFields(both ? fields[nth]! : [row.name, ''], fields, end - from - (both ? 2 : 0)) as [string, string];
        const then = scr.text(from, y, name, { ...on, fg: p.fg, bold: selected }) + 2;
        const x = Math.max(then, Math.min(from + at, place ? end - textWidth(place) : Infinity));
        const facts = place ? scr.text(x, y, place, { ...on, fg: p.dim }) + 3 : x;
        const about = facts < end ? fit(more(end - facts), end - facts) : '';
        if (about) scr.text(facts - (place ? 3 : 0), y, place ? ` · ${about}` : about, { ...on, fg: p.dim });
      },
    }));
  }
}
