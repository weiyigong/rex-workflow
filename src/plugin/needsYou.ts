/** The Needs You block: what waits for the user in all runs. */
import { type Screen, fit } from '../canvas/buffer.ts';
import { waitAge } from '../canvas/graphModel.ts';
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

/** What to call each of these repositories: its folder, with as many of those above it as tell it from the others. */
export function repoLabels(repos: Iterable<string>): Map<string, string> {
  const all = [...new Set(repos)];
  const end = (repo: string, n: number) => repo.split('/').filter(Boolean).slice(-n).join('/');
  return new Map(all.map((repo) => {
    let n = 1;
    while (end(repo, n) !== end(repo, Infinity) && all.some((o) => o !== repo && end(o, n) === end(repo, n))) n++;
    return [repo, end(repo, n)];
  }));
}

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
  const where = [
    ...(repo ? [repo] : []), ...(node ? [runName(run)] : []), ...(node && node.iter > 1 ? [`iter ${node.iter}`] : []), ...(node?.provider ? [node.provider] : []),
  ];
  const why = node ? attentionReason(node) : 'Nothing in the run can go on. Open its canvas to recover it';
  return [
    {
      selectable: true,
      entry,
      draw: (r, y, { selected }) => {
        const p = selected ? plain.sel : plain;
        const bg = selected ? p.selBg : null;
        scr.text(r.x, y, selected ? '› ' : '  ', { fg: p.accent, bg });
        let x = scr.text(r.x + 2, y, TAG[need], { fg: p[TONE[need]], bold: true, bg }) + 1;
        x = scr.text(x, y, fit(entry.name, r.w - x), { bold: true, bg }) + 1;
        const age = node ? waitAge(node, now()) : '';
        scr.text(x, y, fit([...where, ...(age ? [age] : [])].join(' · '), r.x + r.w - x), { fg: p.dim, bg });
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

  protected ticking(): boolean {
    return waiting(this.active(), this.filter).some(({ node }) => !!node && waitAge(node, this.now()) !== '');
  }

  protected build(): Line[] {
    const runs = this.active();
    const labels = repoLabels(runs.map((r) => r.repo));
    return waiting(runs, this.filter).flatMap((w) => needLines(w, { scr: this.scr, p: this.p, toRun: (run) => this.toRun(run), now: this.now }, labels.size > 1 ? labels.get(w.run.repo) : undefined));
  }
}
