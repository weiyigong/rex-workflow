/** The Needs You block: what waits for the user in all runs. */
import { type Screen, fit, textWidth } from '../canvas/buffer.ts';
import { elapsedMs, waitAge, waitAgeHolds } from '../canvas/graphModel.ts';
import type { Palette } from '../canvas/renderer.ts';
import { attentionReason, isStalled, needsAttention, runName } from '../schema/attention.ts';
import type { NodeView, RunSnapshot } from '../schema/ipc.ts';
import { isPendingGate } from './navigator.ts';
import { type Entry, type Go, type Line, StepListBlock, stepEntry } from './stepList.ts';

export type Need = 'decision' | 'agent' | 'hold' | 'stalled';
export const needOf = (n: NodeView): Need => (n.holds?.length ? 'hold' : isPendingGate(n) ? 'decision' : 'agent');

/** Oldest run first, so that what is new does not move what the user is about to click. */
export const byStart = (a: RunSnapshot, b: RunSnapshot): number => (a.started_at ?? '').localeCompare(b.started_at ?? '') || a.run_id.localeCompare(b.run_id);

/** A step that waits, or (without one) a whole run that is stalled. */
export interface Waiting {
  run: RunSnapshot;
  node: NodeView | null;
}

export function waiting(runs: Iterable<RunSnapshot>, decisionsOnly = false): Waiting[] {
  return [...runs].filter((r) => r.state !== 'ended').sort(byStart).flatMap((run): Waiting[] => [
    ...(isStalled(run) && !decisionsOnly ? [{ run, node: null }] : []),
    ...run.nodes.filter((n) => needsAttention(n) && (!decisionsOnly || isPendingGate(n))).map((node) => ({ run, node })),
  ]);
}

/**
 * Since when a step has waited for the user. Null when nothing says so: an agent that asks or has gone quiet worked
 * before that, and its step has only the time it began. Older daemons do not say when a hold was raised.
 */
export function waitsSince(n: NodeView): string | null {
  if (n.holds?.length) return n.holds.flatMap((h) => h.at ?? []).sort()[0] ?? null;
  return isPendingGate(n) ? (n.started_at ?? null) : null;
}

/**
 * What to call each of these repositories: its folder, with as many of those above it as tell it from the others. Two
 * spellings of a path have one name. By the paths alone, as it is asked with every change.
 */
export function repoLabels(repos: Iterable<string>): Map<string, string> {
  const paths = new Map([...repos].map((repo) => [repo, repo.split('/').filter(Boolean)]));
  const end = (folders: string[], n: number) => folders.slice(-n).join('/');
  const name = (repo: string, folders: string[]): string => {
    if (!folders.length) return repo ? '/' : 'unknown repository';
    let n = 1;
    while (n < folders.length && [...paths.values()].some((o) => end(o, n) === end(folders, n) && end(o, Infinity) !== end(folders, Infinity))) n++;
    return end(folders, n);
  };
  return new Map([...paths].map(([repo, folders]) => [repo, name(repo, folders)]));
}

/** The repositories that a list of what waits is about: of all the runs, also of those where nothing does. */
export const activeRepos = (runs: Iterable<RunSnapshot>): string[] => [...runs].filter((r) => r.state !== 'ended').map((r) => r.repo);

const TAG: Record<Need, string> = { decision: 'DECISION', agent: 'AGENT', hold: 'HOLD', stalled: 'STALLED' };
const TONE = { decision: 'gate', agent: 'quiet', hold: 'needs', stalled: 'needs' } as const satisfies Record<Need, keyof Palette>;

export interface Place {
  scr: Screen;
  p: Palette;
  toRun(run: RunSnapshot): Go | string;
  now(): number;
}

/** What waits, where and for how long, and on the line below why. */
export function needLines({ run, node }: Waiting, { scr, p: plain, toRun, now }: Place, repo?: string): Line[] {
  // Another iteration of a gate is another decision, so it is another entry.
  const entry: Entry = node ? stepEntry({ key: `${run.run_id}/${node.id}@${node.iter}`, run, node }) : {
    key: `stalled:${run.run_id}`, name: runName(run), button: ' go to canvas ', ways: { open: toRun(run), canvas: toRun(run) },
    data: { kind: 'stalled', run_id: run.run_id, workflow: run.workflow, repo: run.repo },
  };
  const need = node ? needOf(node) : 'stalled';
  const since = node && waitsSince(node);
  const waited = () => elapsedMs(since, now());
  const where = [
    ...(repo ? [repo] : []), ...(node ? [runName(run)] : []), ...(node && node.iter > 1 ? [`iter ${node.iter}`] : []), ...(node?.provider ? [node.provider] : []),
  ].join(' · ');
  const why = node ? attentionReason(node) : 'Nothing in the run can go on. Open its canvas to recover it';
  return [
    {
      selectable: true,
      entry,
      refreshIn: () => {
        const ms = waited();
        return ms === null ? null : waitAgeHolds(ms);
      },
      draw: (r, y, { selected }) => {
        const p = selected ? plain.sel : plain;
        const bg = selected ? p.selBg : null;
        scr.text(r.x, y, selected ? '› ' : '  ', { fg: p.accent, bg });
        const ms = waited();
        const age = ms === null ? '' : ` · ${waitAge(ms)}`;
        // The names give way, not the time.
        const end = r.x + r.w - textWidth(age);
        let x = scr.text(r.x + 2, y, TAG[need], { fg: p[TONE[need]], bold: true, bg }) + 1;
        x = scr.text(x, y, fit(entry.name, end - x), { bold: true, bg });
        const place = fit(where, end - x - 1);
        if (place) x = scr.text(x + 1, y, place, { fg: p.dim, bg });
        scr.text(x, y, fit(age, r.x + r.w - x), { fg: p.dim, bg });
      },
    },
    {
      selectable: false,
      entry,
      draw: (r, y, { selected }) => {
        const p = selected ? plain.sel : plain;
        scr.text(r.x + 4, y, fit(why, r.w - 5), { fg: p.dim, bg: selected ? p.selBg : null });
      },
    },
  ];
}

export class NeedsYouBlock extends StepListBlock {
  protected readonly name = 'Needs You';

  private active(): RunSnapshot[] {
    return [...this.feed.runs.values()].filter((r) => r.state !== 'ended');
  }

  protected summary(): string {
    const runs = this.active();
    const n = waiting(runs, this.filter).length;
    return `${n} ${this.filter ? 'to decide' : 'waiting'} · ${runs.length} ${runs.length === 1 ? 'run' : 'runs'}`;
  }

  protected filterName(): string {
    return this.filter ? 'decisions' : 'all';
  }

  protected empty(): string {
    return this.filter ? 'No decision waits for you.' : 'Nothing needs you.';
  }

  protected build(): Line[] {
    const labels = repoLabels(activeRepos(this.feed.runs.values()));
    const several = new Set(labels.values()).size > 1;
    return waiting(this.feed.runs.values(), this.filter).flatMap((w) => needLines(w, { scr: this.scr, p: this.p, toRun: (run) => this.toRun(run), now: this.now }, several ? labels.get(w.run.repo) : undefined));
  }
}
