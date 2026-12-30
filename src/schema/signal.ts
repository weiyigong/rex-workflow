/** What a wait step and those who send it a signal agree on. */
import type { WaitNode } from './workflow.ts';

export const MAX_SIGNAL_ID = 200;

/** Why `id` cannot be the id of a signal, or null. The sender makes it up: one per thing that happened. */
export function signalIdProblem(id: unknown): string | null {
  if (typeof id !== 'string' || !id) return 'signal id is empty: give each signal an id of its own';
  if (id.length > MAX_SIGNAL_ID) return `signal id is too long: at most ${MAX_SIGNAL_ID} characters`;
  return /[\s\p{Cc}\p{Cf}\p{Cs}]/u.test(id) ? 'signal id cannot contain spaces or control characters' : null;
}

/** When a wait step that began at `activatedAt` gives up (ms); null: never. From the log, so the same for every daemon that takes the run up. */
export function waitDeadline(node: Pick<WaitNode, 'timeout_sec'>, activatedAt: string): number | null {
  return node.timeout_sec > 0 ? Date.parse(activatedAt) + node.timeout_sec * 1000 : null;
}

/** `ms` as a snapshot has it; null also for a time so far away that no date can say it. */
export const isoTime = (ms: number | null): string | null => (ms !== null && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : null);

/**
 * The command that sends iteration `iter` of `node` its signal, to be copied. The id in it belongs to that
 * iteration alone, so sending it twice by mistake does no harm; each `<…>` has to be filled in first. They
 * are quoted, because a bare `<` makes a shell read a file.
 * `startedAt` tells the run from a later one that has the same id: an old job must not send that one on.
 */
export function signalCommand(runId: string, startedAt: string | null, node: Pick<WaitNode, 'id' | 'data_schema'>, iter: number): string {
  const data = Object.entries(node.data_schema ?? {}).map(([k, f]) => ` --data ${k}='<${f.type === 'node_ref' ? 'step' : f.type}>'`);
  return `rex-wf signal --run ${runId}${startedAt ? ` --started-at ${startedAt}` : ''} --node ${node.id} --iter ${iter} --signal-id ${node.id}-${iter}${data.join('')}`;
}
