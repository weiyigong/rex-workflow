/** `rex-wf signal`: tells a waiting step of a run that what it waits for has happened. For scripts, CI jobs and people alike. */
import { parseArgs } from 'node:util';
import { connectDaemon } from '../engine/ipcClient.ts';
import { findRunRepo } from '../engine/runsIndex.ts';
import type { DaemonFeature } from '../schema/ipc.ts';
import { signalIdProblem } from '../schema/signal.ts';
import { DATA_KEY_RE } from '../schema/workflow.ts';
import { CliError } from './workflowFiles.ts';

export const SIGNAL_USAGE = 'usage: rex-wf signal --run <id> --node <id> --iter <n> --signal-id <unique> [--data k=v]... [--summary <text>] [--json]';

export interface SignalRequest {
  run_id: string;
  node: string;
  iter: number;
  signal_id: string;
  data: Record<string, string>;
  summary: string | null;
}

/**
 * What the arguments say, or a CliError. The run and the iteration are never guessed: whoever sends a signal
 * may be far away from the run, and one that reaches the wrong step cannot be taken back.
 */
export function parseSignalArgs(args: readonly string[]): SignalRequest & { json: boolean } {
  const bad = (why: string) => new CliError(`${why}\n${SIGNAL_USAGE}`, 2);
  const options = { run: { type: 'string' }, node: { type: 'string' }, iter: { type: 'string' }, 'signal-id': { type: 'string' }, data: { type: 'string', multiple: true }, summary: { type: 'string' }, json: { type: 'boolean' } } as const;
  const read = () => {
    try {
      return parseArgs({ args: [...args], options }).values;
    } catch (e) {
      throw bad((e as Error).message);
    }
  };
  const v = read();
  for (const k of ['run', 'node', 'iter', 'signal-id'] as const) if (v[k] === undefined) throw bad(`--${k} is needed`);
  const iter = Number(v.iter);
  if (!/^[0-9]+$/.test(v.iter!) || !Number.isSafeInteger(iter) || iter < 1) throw bad(`--iter must be a positive integer (got "${v.iter}")`);
  const id = signalIdProblem(v['signal-id']);
  if (id) throw bad(`--signal-id: ${id}`);
  const data = new Map<string, string>();
  for (const kv of v.data ?? []) {
    const eq = kv.indexOf('=');
    const key = kv.slice(0, eq);
    if (eq <= 0) throw bad(`--data expects KEY=VALUE (got "${kv}")`);
    if (!DATA_KEY_RE.test(key)) throw bad(`--data: the key "${key}" must match ${DATA_KEY_RE.source}`);
    if (data.has(key)) throw bad(`--data ${key} is given twice`);
    data.set(key, kv.slice(eq + 1));
  }
  return { run_id: v.run!, node: v.node!, iter, signal_id: v['signal-id']!, data: Object.fromEntries(data), summary: v.summary ?? null, json: !!v.json };
}

export async function runSignal(args: readonly string[], out: (s: string) => void = (s) => void process.stdout.write(s)): Promise<number> {
  const { json, ...req } = parseSignalArgs(args);
  if (!findRunRepo(req.run_id)) throw new CliError(`run "${req.run_id}" not found`);
  const c = await connectDaemon();
  try {
    const known: DaemonFeature = 'wait_signal';
    if (!c.daemon.features.includes(known)) throw new CliError(`the running rex-wf daemon is an older version that does not know wait steps. Stop it: kill ${c.daemon.pid} (it restarts on demand and picks its runs up again), then send this again`);
    const r = await c.call('signal', req);
    if (json) out(`${JSON.stringify({ status: r.status, run_id: req.run_id, node: r.node, iter: r.iter, signal: r.signal, signal_id: req.signal_id })}\n`);
    else out(`${r.status}: ${r.status === 'duplicate' ? `${req.signal_id} had already reached` : `${r.signal} to`} ${r.node} iteration ${r.iter} of ${req.run_id}${r.status === 'duplicate' ? '; nothing changed' : ''}\n`);
  } finally {
    c.close();
  }
  return 0;
}
