/** What a wait step and those who send it a signal agree on. */
import type { NodeView } from './ipc.ts';
import type { DataField, WaitNode } from './workflow.ts';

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

/** What a field of a signal takes, in the words of the hint. */
const fieldType = (f: DataField): string => (f.type === 'node_ref' ? 'step' : f.type);

/** The declared data of a wait step and what each takes; undefined: it declares none. */
export function signalFields(node: Pick<WaitNode, 'data_schema'>): Record<string, string> | undefined {
  const fields = Object.entries(node.data_schema ?? {}).map(([k, f]) => [k, fieldType(f)]);
  return fields.length ? Object.fromEntries(fields) : undefined;
}

/**
 * The command that sends iteration `iter` of `node` its signal, to be copied. The id in it belongs to that
 * iteration alone, so sending it twice by mistake does no harm. Its data has no values, not even a `=`:
 * `rex-wf signal` refuses the command until each is filled in, where a placeholder would pass for a text.
 * `startedAt` tells the run from a later one that has the same id: an old job must not send that one on.
 */
export function signalCommand(runId: string, startedAt: string | null, node: Pick<WaitNode, 'id' | 'data_schema'>, iter: number): string {
  const data = Object.keys(node.data_schema ?? {}).map((k) => ` --data ${k}`);
  return `rex-wf signal --run ${runId}${startedAt ? ` --started-at ${startedAt}` : ''} --node ${node.id} --iter ${iter} --signal-id ${node.id}-${iter}${data.join('')}`;
}

/** Data as the command of a daemon from before had it: a placeholder that a shell or the run would take for a value. */
const PLACEHOLDER = / --data ([a-z][a-z0-9_]*)=('?)<(string|number|boolean|step)>\2(?= |$)/g;

/** The command to show of a step that waits, and how to fill in its data (null: it has none). Also for that of an older daemon. */
export function signalHelp(wait: NonNullable<NodeView['wait']>): { command: string; fill: string | null } {
  const old: Record<string, string> = {};
  const command = wait.command.replace(PLACEHOLDER, (_all, key: string, _quote, type: string) => ((old[key] = type), ` --data ${key}`));
  const fields = Object.entries(wait.data ?? old).map(([k, type]) => `${k}: ${type}`);
  return { command, fill: fields.length ? `fill each --data with =VALUE (${fields.join(', ')})` : null };
}
