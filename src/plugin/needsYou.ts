/** The Needs You block: what waits for the user in all runs. */
import { fit } from '../canvas/buffer.ts';
import { attentionReason, needsAttention } from '../schema/attention.ts';
import type { NodeView, RunSnapshot } from '../schema/ipc.ts';
import { type Step, isPendingGate } from './navigator.ts';
import { type Line, StepListBlock } from './stepList.ts';

export type Need = 'decision' | 'agent' | 'hold';
export const needOf = (n: NodeView): Need => (n.holds?.length ? 'hold' : isPendingGate(n) ? 'decision' : 'agent');

/** Oldest run first, so that what is new does not move what the user is about to click. */
export const byStart = (a: RunSnapshot, b: RunSnapshot): number => (a.started_at ?? '').localeCompare(b.started_at ?? '') || a.run_id.localeCompare(b.run_id);

/** Another iteration of a gate is another decision, so it is another step. */
export function waitingSteps(runs: Iterable<RunSnapshot>, decisionsOnly = false): Step[] {
  return [...runs].filter((r) => r.state !== 'ended').sort(byStart).flatMap((run) =>
    run.nodes.filter((n) => needsAttention(n) && (!decisionsOnly || isPendingGate(n))).map((node) => ({ key: `${run.run_id}/${node.id}@${node.iter}`, run, node })));
}

const TAG: Record<Need, string> = { decision: 'DECISION', agent: 'AGENT', hold: 'HOLD' };

export class NeedsYouBlock extends StepListBlock {
  protected readonly name = 'Needs You';

  protected summary(): string {
    const runs = [...this.feed.runs.values()].filter((r) => r.state !== 'ended');
    const waiting = waitingSteps(runs, this.filter).length;
    return `${waiting} ${this.filter ? 'to decide' : 'waiting'} · ${runs.length} ${runs.length === 1 ? 'run' : 'runs'}`;
  }

  protected filterName(): string {
    return this.filter ? 'decisions' : 'all';
  }

  protected empty(): string {
    return this.filter ? 'No decision waits for you.' : 'Nothing needs you.';
  }

  protected ticking(): boolean {
    return false;
  }

  protected build(): Line[] {
    return waitingSteps(this.feed.runs.values(), this.filter).flatMap((step): Line[] => {
      const need = needOf(step.node);
      return [
        {
          selectable: true,
          step,
          draw: (r, y, { selected }) => {
            const { scr, p } = this;
            const bg = selected ? p.selBg : null;
            const color = { decision: p.gate, agent: p.quiet, hold: p.needs }[need];
            scr.text(r.x, y, selected ? '› ' : '  ', { fg: p.accent, bg });
            let x = scr.text(r.x + 2, y, TAG[need], { fg: color, bold: true, bg }) + 1;
            x = scr.text(x, y, fit(step.node.label || step.node.id, r.w - x), { bold: true, bg }) + 1;
            const where = [step.run.run_id, ...(step.node.iter > 1 ? [`iter ${step.node.iter}`] : []), ...(step.node.provider ? [step.node.provider] : [])].join(' · ');
            scr.text(x, y, fit(where, r.x + r.w - x), { fg: p.dim, bg });
          },
        },
        {
          selectable: false,
          step,
          draw: (r, y, { selected }) => {
            this.scr.text(r.x + 4, y, fit(attentionReason(step.node), r.w - 5), { fg: this.p.dim, bg: selected ? this.p.selBg : null });
          },
        },
      ];
    });
  }
}
