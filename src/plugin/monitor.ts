/** The compact Monitor block: the steps under way in one run, or in all of them. */
import { fitApart, textWidth, wrap } from '../canvas/buffer.ts';
import { commandLines, duration, statesOf } from '../canvas/graphModel.ts';
import { drawRunRow, runColumns } from '../canvas/listView.ts';
import { stepNames } from '../canvas/shapes.ts';
import { needsAttention, repoLabels, runName } from '../schema/attention.ts';
import type { RunSnapshot } from '../schema/ipc.ts';
import { signalHelp } from '../schema/signal.ts';
import { type Step, isLive, isPendingGate, openPaneOf } from './navigator.ts';
import { byStart } from './needsYou.ts';
import type { BlockContext } from './rexProtocol.ts';
import { type BlockDeps, type Identity, type Line, StepListBlock, stepEntry } from './stepList.ts';

export function monitorSteps(run: RunSnapshot, all: boolean): Step[] {
  // Follows a step through its iterations. Not a decision: the next one is another, as in Needs You.
  return run.nodes.filter((n) => all || isLive(n)).map((node) => ({ key: `${run.run_id}/${node.id}${isPendingGate(node) ? `@${node.iter}` : ''}`, run, node }));
}

function summaryParts(run: RunSnapshot, now: number): { state: string; done: string; needs: string | null; time: string } {
  const steps = run.nodes.filter((n) => n.type !== 'start' && n.type !== 'end');
  const states = statesOf(run);
  const done = steps.filter((n) => n.finished_at && !isLive(n) && states.get(n.id)?.phase === 'done').length;
  const waiting = run.nodes.filter(needsAttention).length;
  // The snapshot has no end time of the run: the last step to finish has it.
  const last = run.nodes.map((n) => n.finished_at ?? '').sort().at(-1) || null;
  return {
    state: run.state === 'ended' ? `ended: ${run.detail}` : run.paused ? 'paused' : run.state,
    done: `${done}/${steps.length} done`,
    needs: waiting ? `${waiting} ${waiting === 1 ? 'needs' : 'need'} you` : null,
    time: duration({ started_at: run.started_at, finished_at: run.state === 'ended' ? last : null }, now),
  };
}

/** How a run is doing, or as much of that as fits whole in `w` columns. How long it has taken always does. */
export function runSummary(run: RunSnapshot, now: number, w = Infinity): string {
  const { state, done, needs, time } = summaryParts(run, now);
  const ways = [[state, done, needs, time], [state, needs, time], [needs ?? state, time]].map((parts) => parts.filter((x) => x !== null).join(' · '));
  return ways.find((text) => textWidth(text) <= w) ?? time;
}

export class MonitorBlock extends StepListBlock {
  protected readonly name: string;
  protected readonly views = ['live', 'all'] as const;
  private readonly runId: string | null;
  private readonly unpin: () => void;

  constructor(ctx: BlockContext, deps: BlockDeps, options: Record<string, unknown>, saved: unknown) {
    super(ctx, deps, saved);
    this.runId = typeof options.run === 'string' && options.run ? options.run : null;
    this.name = this.runId ?? 'Monitor';
    this.unpin = this.runId ? deps.feed.pin(this.runId) : () => {};
  }

  override close(): void {
    this.unpin();
    super.close();
  }

  private shown(): RunSnapshot[] {
    if (this.runId) return [...this.feed.runs.values()].filter((r) => r.run_id === this.runId);
    return [...this.feed.runs.values()].filter((r) => r.state !== 'ended').sort(byStart);
  }

  /** A run that ended is asked for by itself, and comes later. */
  protected override tells(what: Identity): boolean {
    return super.tells(what) && (!this.runId || this.shown().length > 0);
  }

  protected override observe(): void {
    if (this.runId) void this.feed.lookup(this.runId);
  }

  protected summary(): string[] {
    const runs = this.shown();
    if (this.runId) return runs[0] ? [runSummary(runs[0], this.clock())] : [];
    const n = `${runs.length} ${runs.length === 1 ? 'run' : 'runs'}`;
    if (this.feed.link === 'live') return [n];
    return runs.length ? [`${n} last known`] : [];
  }

  protected override blank(): string {
    // That is over, whether or not the daemon is there.
    return this.runId && this.shown()[0]?.state === 'ended' ? 'The run has ended.' : super.blank();
  }

  protected empty(): string {
    if (!this.runId) return 'No run is active.';
    return this.shown().length ? 'No step is under way.' : `The daemon does not know a run ${this.runId}.`;
  }

  /** The header and most rows have a time with seconds. */
  protected override refreshIn(): number | null {
    return this.shown().some((r) => r.state !== 'ended') ? 1000 : null;
  }

  protected build(): Line[] {
    const p = this.inks();
    const runs = this.shown();
    const called = new Map(runs.map((r) => [r, stepNames(r.nodes)]));
    const cols = runColumns(runs.flatMap((r) => r.nodes), this.scr.cols, [...called.values()].flatMap((names) => [...names.values()]));
    const repos = repoLabels(runs.map((r) => r.repo));
    const nameOf = (run: RunSnapshot) => `${repos.get(run.repo)} · ${runName(run)}`;
    const names = runs.map(nameOf);
    return runs.flatMap((run, nth): Line[] => {
      const states = statesOf(run);
      const openPanes = new Set(run.nodes.flatMap((n) => (isLive(n) && openPaneOf(n)) || []));
      const steps = monitorSteps(run, this.filter).flatMap((step): Line[] => {
        const entry = stepEntry(step);
        // Under a step that waits for a signal, the command that sends it: nothing else tells what to do there.
        const help = step.node.wait && signalHelp(step.node.wait);
        const how = help ? [...commandLines(help.command, this.scr.cols - 6), ...(help.fill ? wrap(help.fill, this.scr.cols - 6) : [])] : [];
        return [
          { selectable: true, entry, draw: (r, y, { selected }) => drawRunRow(this.scr, p, r, cols, { ...step.node, state: states.get(step.node.id) }, y, selected, this.clock(), { names: called.get(run), ...(openPaneOf(step.node) ? { openPanes } : {}) }) },
          ...how.map((text, i): Line => ({ selectable: false, entry, draw: (r, y, { selected }) => void this.scr.text(/[^ ]\\$/.test(how[i - 1] ?? '') ? r.x : r.x + 4, y, text, selected ? { fg: p.sel.pillFg, bg: p.selBg } : { fg: p.dim }) })), // a word that goes on starts at the edge: a space before it would break the command
        ];
      });
      if (this.runId) return steps;
      const plain = (draw: Line['draw']): Line => ({ selectable: false, entry: null, draw });
      const header = plain((r, y) => {
        const room = r.w - 2;
        const name = nameOf(run);
        const how = runSummary(run, this.clock(), room - textWidth(name) - 2);
        this.scr.text(r.x + 2, y, fitApart(name, names, room - textWidth(how) - 2), { fg: p.fg, bold: true });
        this.scr.text(r.x + r.w - textWidth(how), y, how, { fg: p.dim });
      });
      return [...(nth ? [plain(() => {})] : []), header, ...steps];
    });
  }
}
