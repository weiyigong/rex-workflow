/** `rex-wf signal`: tells a waiting step of a run that what it waits for has happened. For scripts, CI jobs and people alike. */
import { parseArgs } from 'node:util';
import { connectDaemon } from '../engine/ipcClient.ts';
import { findRunRepo } from '../engine/runsIndex.ts';
import { RUN_ID_RE } from '../schema/io.ts';
import type { DaemonFeature } from '../schema/ipc.ts';
import { isoTime, signalIdProblem } from '../schema/signal.ts';
import { DATA_KEY_RE, NODE_ID_RE } from '../schema/workflow.ts';
import { CliError } from './workflowFiles.ts';

export const SIGNAL_USAGE = 'usage: rex-wf signal --run <id> [--started-at <iso>] --node <id> --iter <n> --signal-id <unique> [--data k=v]... [--summary <text>] [--json]';

const MANY = { type: 'string', multiple: true } as const;
const ISO_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/;

/** When a run began, as `--started-at` says it: the same moment as its snapshot writes it. Null: that is no such time. */
export const startOption = (at: string): string | null => (ISO_RE.test(at) ? isoTime(Date.parse(at)) : null);

export interface SignalRequest {
  run_id: string;
  node: string;
  iter: number;
  signal_id: string;
  data: Record<string, string>;
  summary: string | null;
  /** When the run began that is meant; left out: whichever has the id now. */
  expected_started_at?: string;
}

/**
 * What the arguments say, or a CliError. The run and the iteration are never guessed: whoever sends a signal
 * may be far away from the run, and one that reaches the wrong step cannot be taken back. For the same reason
 * two different values for one of them are refused, where the last one would win otherwise.
 */
export function parseSignalArgs(args: readonly string[]): SignalRequest & { json: boolean } {
  const bad = (why: string) => new CliError(`${why}\n${SIGNAL_USAGE}`, 2);
  const options = { run: MANY, 'started-at': MANY, node: MANY, iter: MANY, 'signal-id': MANY, data: MANY, summary: MANY, json: { type: 'boolean' } } as const;
  const read = () => {
    try {
      return parseArgs({ args: [...args], options }).values;
    } catch (e) {
      throw bad((e as Error).message);
    }
  };
  const given = read();
  const one = (k: 'run' | 'started-at' | 'node' | 'iter' | 'signal-id' | 'summary'): string | undefined => {
    const values = new Set(given[k]);
    if (values.size > 1) throw bad(`--${k} is given twice, with different values`);
    return [...values][0];
  };
  const v = { run: one('run'), node: one('node'), iter: one('iter'), 'signal-id': one('signal-id'), summary: one('summary'), 'started-at': one('started-at') };
  for (const k of ['run', 'node', 'iter', 'signal-id'] as const) if (v[k] === undefined) throw bad(`--${k} is needed`);
  if (!RUN_ID_RE.test(v.run!)) throw bad(`--run: "${v.run}" cannot be the id of a run`);
  if (!NODE_ID_RE.test(v.node!)) throw bad(`--node: "${v.node}" cannot be the id of a step`);
  const iter = Number(v.iter);
  if (!/^[0-9]+$/.test(v.iter!) || !Number.isSafeInteger(iter) || iter < 1) throw bad(`--iter must be a positive integer (got "${v.iter}")`);
  const id = signalIdProblem(v['signal-id']);
  if (id) throw bad(`--signal-id: ${id}`);
  const at = v['started-at'];
  const started = at === undefined ? null : startOption(at);
  if (at !== undefined && !started) throw bad(`--started-at must be the time at which the run began, as rex-wf status shows it (got "${at}")`);
  const data = new Map<string, string>();
  for (const kv of given.data ?? []) {
    const eq = kv.indexOf('=');
    const key = kv.slice(0, eq);
    if (eq <= 0) throw bad(`--data expects KEY=VALUE (got "${kv}")`);
    if (!DATA_KEY_RE.test(key)) throw bad(`--data: the key "${key}" must match ${DATA_KEY_RE.source}`);
    if (data.has(key)) throw bad(`--data ${key} is given twice`);
    data.set(key, kv.slice(eq + 1));
  }
  return { run_id: v.run!, node: v.node!, iter, signal_id: v['signal-id']!, data: Object.fromEntries(data), summary: v.summary ?? null, ...(started ? { expected_started_at: started } : {}), json: !!given.json };
}

export async function runSignal(args: readonly string[], out: (s: string) => void = (s) => void process.stdout.write(s), warn: (s: string) => void = (s) => void process.stderr.write(s)): Promise<number> {
  const { json, ...req } = parseSignalArgs(args);
  if (!findRunRepo(req.run_id)) throw new CliError(`run "${req.run_id}" not found`);
  if (!req.expected_started_at) warn(`warning: without --started-at this is for whichever run has the id ${req.run_id} now, also a later one than the one you mean. rex-wf status shows the whole command\n`);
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
