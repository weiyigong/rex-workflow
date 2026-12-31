/** The Needs You block: what waits for the user in all runs. */
import { type Screen, fit, fitApart, textWidth } from '../canvas/buffer.ts';
import { elapsedMs, waitAge, waitAgeHolds } from '../canvas/graphModel.ts';
import type { Palette } from '../canvas/renderer.ts';
import { fitName } from '../canvas/shapes.ts';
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
/** Less than this of a name says nothing. */
const MIN_NAME = 8;

const width = (parts: readonly string[]) => textWidth(parts.join(' · '));

/** What one entry says beside its kind. The step comes first; a run that stalled has none. */
interface Words {
  step: string | null;
  /** Of the same run. */
  steps: readonly string[];
  repo: string | null;
  run: string;
  iter: string | null;
  provider: string | null;
}

/**
 * The parts of an entry in `room` columns. What matters least is left out first: the provider, the iteration, the age.
 * Only then are names cut, and so that no two entries read the same (`runs`, `repos`: all of the list).
 */
function arrange({ step, steps, repo, run, iter, provider }: Words, age: string, room: number, runs: readonly string[], repos: readonly string[]): { parts: string[]; age: string } {
  const place = step === null ? [run, ...(repo ? [repo] : [])] : [step, ...(repo ? [repo] : []), run];
  for (const [more, time] of [[[iter, provider], age], [[iter], age], [[], age], [[], '']] as const) {
    const parts = [...place, ...more.flatMap((x) => x ?? [])];
    if (width(parts) + (time ? textWidth(time) + 2 : 0) <= room) return { parts, age: time };
  }
  const inRepo = repo ? fitApart(repo, repos, Math.max(MIN_NAME, Math.min(textWidth(repo), room - 6 - 2 * MIN_NAME))) : null;
  const rest = room - (inRepo ? textWidth(inRepo) + 3 : 0);
  if (step === null) return { parts: [fitApart(run, runs, rest), ...(inRepo ? [inRepo] : [])], age: '' };
  const names = rest - 3;
  const most = Math.min(textWidth(run), names - MIN_NAME);
  let forRun = Math.min(most, Math.max(Math.floor(names / 2), names - textWidth(step)));
  const alike = (w: number) => runs.some((o) => o !== run && fitApart(o, runs, w) === fitApart(run, runs, w));
  while (forRun < most && alike(forRun)) forRun++;
  const forStep = names - Math.min(forRun, textWidth(run));
  const cut = fitName(step, forStep);
  const named = steps.some((o) => o !== step && fitName(o, forStep) === cut) ? fitApart(step, steps, forStep) : cut;
  return { parts: [named, ...(inRepo ? [inRepo] : []), fitApart(run, runs, forRun)], age: '' };
}

/** What waits, where and for how long, and on the line below why. `repos`: what to call them, where they are to be told apart. */
export function needLines(all: readonly Waiting[], { scr, p: plain, toRun, now }: Place, repos: ReadonlyMap<string, string> | null): Line[] {
  const wide = scr.cols >= WIDE_W;
  const indent = wide ? 14 : 4;
  const runs = [...new Set(all.map((w) => runName(w.run)))];
  const labels = repos ? [...new Set(repos.values())] : [];
  /** Two steps of a run may have one label. */
  const stepName = (run: RunSnapshot, n: NodeView) => (n.label && !run.nodes.some((o) => o.id !== n.id && o.label === n.label) ? n.label : n.id);
  return all.flatMap(({ run, node }): Line[] => {
    // Another iteration of a gate is another decision, so it is another entry.
    const entry: Entry = node ? stepEntry({ key: `${run.run_id}/${node.id}@${node.iter}`, run, node }) : {
      key: `stalled:${run.run_id}`, run, name: runName(run), verb: 'canvas', ways: { open: toRun(run), canvas: toRun(run) },
      data: { kind: 'stalled', run_id: run.run_id, workflow: run.workflow, repo: run.repo },
    };
    const kind: AttentionKind = (node && attentionKind(node)) ?? 'stalled';
    const { glyph, word } = ATTENTION[kind];
    const waited = () => elapsedMs(node && waitsSince(node), now());
    const words: Words = {
      step: node && stepName(run, node), steps: all.flatMap((w) => (w.run === run && w.node ? [stepName(run, w.node)] : [])),
      repo: repos?.get(run.repo) ?? null, run: runName(run), iter: node && node.iter > 1 ? `iter ${node.iter}` : null, provider: node?.provider || null,
    };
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
          scr.text(r.x + 2, y, wide ? `${glyph} ${word}` : glyph, { fg: p.needs, bold: true, bg });
          const ms = waited();
          const { parts: [name, ...place], age } = arrange(words, ms === null ? '' : waitAge(ms), r.w - indent, runs, labels);
          const end = r.x + r.w;
          const x = scr.text(r.x + indent, y, fit(name!, r.w - indent), { fg: p.fg, bold: true, bg });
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
