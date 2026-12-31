/** The compact Monitor block: the steps under way in one run, or in all of them. */
import { fit, wrap } from '../canvas/buffer.ts';
import { commandLines, duration, statesOf } from '../canvas/graphModel.ts';
import { drawRunRow, runColumns } from '../canvas/listView.ts';
import { needsAttention } from '../schema/attention.ts';
import type { RunSnapshot } from '../schema/ipc.ts';
import { signalHelp } from '../schema/signal.ts';
import { type Step, isLive, isPendingGate, paneOf } from './navigator.ts';
import { byStart } from './needsYou.ts';
import type { BlockContext } from './rexProtocol.ts';
import { type BlockDeps, type Line, StepListBlock, stepEntry } from './stepList.ts';

export function monitorSteps(run: RunSnapshot, all: boolean): Step[] {
  // Follows a step through its iterations. Not a decision: the next one is another, as in Needs You.
  return run.nodes.filter((n) => all || isLive(n)).map((node) => ({ key: `${run.run_id}/${node.id}${isPendingGate(node) ? `@${node.iter}` : ''}`, run, node }));
}

export function runSummary(run: RunSnapshot, now: number): string {
  const steps = run.nodes.filter((n) => n.type !== 'start' && n.type !== 'end');
  const states = statesOf(run);
  const done = steps.filter((n) => n.finished_at && !isLive(n) && states.get(n.id)?.phase === 'done').length;
  const waiting = run.nodes.filter(needsAttention).length;
  const state = run.state === 'ended' ? `ended: ${run.detail}` : run.paused ? 'paused' : run.state;
  // The snapshot has no end time of the run: the last step to finish has it.
  const last = run.nodes.map((n) => n.finished_at ?? '').sort().at(-1) || null;
  const time = duration({ started_at: run.started_at, finished_at: run.state === 'ended' ? last : null }, now);
  return [state, `${done}/${steps.length} done`, ...(waiting ? [`${waiting} ${waiting === 1 ? 'needs' : 'need'} you`] : []), time].join(' · ');
}

export class MonitorBlock extends StepListBlock {
  protected readonly name: string;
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

  protected override observe(): void {
    if (this.runId) void this.feed.lookup(this.runId);
  }

  protected summary(): string {
    const runs = this.shown();
    if (this.runId) return runs[0] ? runSummary(runs[0], this.now()) : '';
    return `${runs.length} active ${runs.length === 1 ? 'run' : 'runs'}`;
  }

  protected filterName(): string {
    return this.filter ? 'all' : 'live';
  }

  protected empty(): string {
    const run = this.runId ? this.shown()[0] : null;
    if (run) return run.state === 'ended' ? 'The run has ended.' : 'No step is under way.';
    return this.runId ? `The daemon does not know a run ${this.runId}.` : 'No run is active.';
  }

  /** The header and most rows have a time with seconds. */
  protected override refreshIn(): number | null {
    return this.shown().some((r) => r.state !== 'ended') ? 1000 : null;
  }

  protected build(): Line[] {
    const runs = this.shown();
    const cols = runColumns(runs.flatMap((r) => r.nodes), this.scr.cols);
    return runs.flatMap((run): Line[] => {
      const states = statesOf(run);
      const openPanes = new Set(run.nodes.flatMap((n) => (isLive(n) && paneOf(n)) || []));
      const steps = monitorSteps(run, this.filter).flatMap((step): Line[] => {
        const entry = stepEntry(step);
        // Under a step that waits for a signal, the command that sends it: nothing else tells what to do there.
        const help = step.node.wait && signalHelp(step.node.wait);
        const how = help ? [...commandLines(help.command, this.scr.cols - 6), ...(help.fill ? wrap(help.fill, this.scr.cols - 6) : [])] : [];
        return [
          { selectable: true, entry, draw: (r, y, { selected }) => drawRunRow(this.scr, this.p, r, cols, { ...step.node, state: states.get(step.node.id) }, y, selected, this.now(), { openPanes }) },
          ...how.map((text, i): Line => ({ selectable: false, entry, draw: (r, y, { selected }) => void this.scr.text(/[^ ]\\$/.test(how[i - 1] ?? '') ? r.x : r.x + 4, y, text, selected ? { fg: this.p.sel.pillFg, bg: this.p.selBg } : { fg: this.p.dim }) })), // a word that goes on starts at the edge: a space before it would break the command
        ];
      });
      if (this.runId) return steps;
      const header: Line = {
        selectable: false,
        entry: null,
        draw: (r, y) => {
          const x = this.scr.text(r.x + 1, y, fit(run.run_id, Math.floor(r.w / 2)), { bold: true });
          this.scr.text(x + 2, y, fit(runSummary(run, this.now()), r.x + r.w - x - 3), { fg: this.p.dim });
        },
      };
      return [header, ...steps];
    });
  }
}
