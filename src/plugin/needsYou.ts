/** The Needs You block: what waits for the user in all runs. */
import { type Screen, fit, fitFields, textWidth } from '../canvas/buffer.ts';
import { stepNames } from '../canvas/shapes.ts';
import { elapsedMs, waitAge, waitAgeHolds } from '../canvas/graphModel.ts';
import type { Palette } from '../canvas/renderer.ts';
import { ATTENTION, type AttentionKind, attentionKind, attentionLine, attentionReason, isStalled, needsAttention, repoLabels, runName } from '../schema/attention.ts';
import type { NodeView, RunSnapshot } from '../schema/ipc.ts';
import { isPendingGate } from './navigator.ts';
import { type Entry, type Go, type Line, StepListBlock, stepEntry } from './stepList.ts';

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

/** The repositories that a list of what waits is about: of all the runs, also of those where nothing does. */
export const activeRepos = (runs: Iterable<RunSnapshot>): string[] => [...runs].filter((r) => r.state !== 'ended').map((r) => r.repo);

export interface Place {
  scr: Screen;
  p: Palette;
  toRun(run: RunSnapshot): Go | string;
  now(): number;
}

/** From this many columns on, an entry says its kind in words as well. */
const WIDE_W = 76;

const width = (parts: readonly string[]) => textWidth(parts.join(' · '));

/** What one entry says beside its kind. */
interface Words {
  /** The step, the repository and the run: together they tell it from every other entry. Empty: a run that stalled has no step, and one repository needs no name. */
  names: readonly [step: string, repo: string, run: string];
  iter: string | null;
  provider: string | null;
}

/**
 * The parts of an entry in `room` columns. What matters least is left out first: the provider, the iteration, the age.
 * Only then are names cut, and so that no two entries read the same (`all`: the names of each). There may be room for none.
 */
function arrange({ names, iter, provider }: Words, age: string, room: number, all: readonly Words['names'][]): { parts: string[]; age: string } {
  /** The step comes first, or the run that has none. */
  const place = ([step, repo, run]: readonly string[]) => (names[0] ? [step!, repo!, run!] : [run!, repo!]).filter(Boolean);
  for (const [more, time] of [[[iter, provider], age], [[iter], age], [[], age], [[], '']] as const) {
    const parts = [...place(names), ...more.flatMap((x) => x ?? [])];
    if (width(parts) + (time ? textWidth(time) + 2 : 0) <= room) return { parts, age: time };
  }
  const shortest = [0, 1, 2].sort((a, b) => textWidth(names[a]!) - textWidth(names[b]!)); // so that as many as can be are whole
  // A name that cannot have a cell goes with the mark before it: the repository first, as the id of the run says more.
  const [step, repo, run] = names;
  for (const some of [[step, repo, run], [step, '', run], [step, '', '']]) {
    const count = place(some).length;
    const cells = room - 3 * (count - 1);
    if (count && cells >= count) return { parts: place(fitFields(some, all, cells, shortest)), age: '' };
  }
  return { parts: [], age: '' };
}

/** What waits, where and for how long, and on the line below why. `repos`: what to call them, where they are to be told apart. */
export function needLines(all: readonly Waiting[], { scr, p: plain, toRun, now }: Place, repos: ReadonlyMap<string, string> | null): Line[] {
  const wide = scr.cols >= WIDE_W;
  const indent = wide ? 14 : 4;
  const called = new Map([...new Set(all.map((w) => w.run))].map((run) => [run, stepNames(run.nodes)]));
  const names = all.map(({ run, node }): Words['names'] => [node ? called.get(run)!.get(node.id)! : '', repos?.get(run.repo) ?? '', runName(run)]);
  return all.flatMap(({ run, node }, nth): Line[] => {
    // Another iteration of a gate is another decision, so it is another entry.
    const entry: Entry = node ? stepEntry({ key: `${run.run_id}/${node.id}@${node.iter}`, run, node }) : {
      key: `stalled:${run.run_id}`, run, name: runName(run), verb: 'canvas', ways: { open: toRun(run), canvas: toRun(run) },
      data: { kind: 'stalled', run_id: run.run_id, workflow: run.workflow, repo: run.repo },
    };
    const kind: AttentionKind = (node && attentionKind(node)) ?? 'stalled';
    const { glyph, word, tone } = ATTENTION[kind];
    const waited = () => elapsedMs(node && waitsSince(node), now());
    const words: Words = { names: names[nth]!, iter: node && node.iter > 1 ? `iter ${node.iter}` : null, provider: node?.provider || null };
    const stalled = `Nothing in the run can go on${typeof toRun(run) === 'string' ? '' : '. Open its canvas to recover it'}`;
    const why = node ? (wide ? attentionReason(node) : attentionLine(node)) : wide ? stalled : `${word} · ${stalled}`;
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
          if (selected) scr.text(r.x, y, '❯', { fg: p.accent, bg });
          scr.text(r.x + 2, y, wide ? `${glyph} ${word}` : glyph, { fg: p[tone], bold: true, bg });
          const ms = waited();
          const { parts: [name = '', ...place], age } = arrange(words, ms === null ? '' : waitAge(ms), r.w - indent, names);
          const end = r.x + r.w;
          const x = scr.text(r.x + indent, y, fit(name, r.w - indent), { fg: p.fg, bold: true, bg });
          if (place.length) scr.text(x, y, fit(` · ${place.join(' · ')}`, end - x), { fg: p.dim, bg });
          if (age) scr.text(end - textWidth(age), y, age, { fg: p.dim, bg });
        },
      },
      {
        selectable: false,
        entry,
        draw: (r, y, { selected }) => {
          const p = selected ? plain.sel : plain;
          scr.text(r.x + indent, y, fit(why, r.w - indent), { fg: p.muted, bg: selected ? p.selBg : null });
        },
      },
    ];
  });
}

/** What to call the repositories of these paths, if that says anything: null where they are all the same one. */
export function namesOf(repos: Iterable<string>): Map<string, string> | null {
  const labels = repoLabels(repos);
  return new Set(labels.values()).size > 1 ? labels : null;
}

export class NeedsYouBlock extends StepListBlock {
  protected readonly name = 'Needs You';
  protected readonly views = ['all', 'decisions'] as const;

  private waiting(): Waiting[] {
    return waiting(this.feed.runs.values(), this.filter);
  }

  protected summary(): string[] {
    const n = this.waiting().length;
    if (this.feed.link === 'live') return [`${n} ${this.filter ? 'to decide' : 'waiting'}`];
    return n ? [`${n} last known`] : [];
  }

  protected empty(): string {
    return this.filter ? 'No decision waits for you.' : 'Nothing needs you.';
  }

  protected build(): Line[] {
    const place = { scr: this.scr, p: this.inks(), toRun: (run: RunSnapshot) => this.toRun(run), now: this.clock };
    return needLines(this.waiting(), place, namesOf(activeRepos(this.feed.runs.values())));
  }
}
