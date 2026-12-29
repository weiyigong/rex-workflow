/** `rex-wf hooks`: what became of a run's notifications, and sending those again that did not get there. */
import { parseArgs } from 'node:util';
import { type HookDelivery, readDeliveries } from '../engine/hooks.ts';
import { readJson } from '../engine/fsutil.ts';
import { connectDaemon } from '../engine/ipcClient.ts';
import { runPathsOf } from '../engine/runsIndex.ts';
import type { DaemonFeature } from '../schema/ipc.ts';
import { frozenWorkflowOf } from '../schema/workflow.ts';
import { CliError } from './workflowFiles.ts';

export const HOOKS_USAGE = 'usage: rex-wf hooks [--run <id>] [--json] | hooks retry [--run <id>] <delivery_id | --all>';

export interface HooksIO {
  out?: (s: string) => void;
  /** Finds the run that is meant when none, or an id, is given. */
  pickRun: (explicit: string | undefined) => Promise<{ runId: string; repo: string }>;
  /** How long `retry` waits to see how it went (default: as long as the slowest hook may take, and a little). */
  waitMs?: number;
}

function table(ds: readonly HookDelivery[]): string {
  const rows = ds.map((d) => [d.state, d.hook_id, d.transition_id, `${d.attempts}x`, d.delivery_id]);
  const w = [0, 1, 2, 3].map((i) => Math.max(...rows.map((r) => r[i]!.length)));
  return ds.map((d, i) => {
    const more = [d.error, d.next_retry_at ? `sent again at ${d.next_retry_at}` : null].filter(Boolean).join('; ');
    return `${rows[i]!.map((c, j) => (j < 4 ? c.padEnd(w[j]!) : c)).join('  ')}\n${more ? `    ${more}\n` : ''}`;
  }).join('');
}

export async function runHooks(args: readonly string[], io: HooksIO): Promise<number> {
  const out = io.out ?? ((s: string) => void process.stdout.write(s));
  let values: { run?: string; json?: boolean; all?: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({ args: [...args], allowPositionals: true, options: { run: { type: 'string' }, json: { type: 'boolean' }, all: { type: 'boolean' } } }));
  } catch (e) {
    throw new CliError(`${(e as Error).message}\n${HOOKS_USAGE}`, 2);
  }
  const retry = positionals[0] === 'retry';
  const id = positionals[1];
  if (retry ? positionals.length > 2 || !id === !values.all : positionals.length || values.all) throw new CliError(HOOKS_USAGE, 2);
  const { runId, repo } = await io.pickRun(values.run);
  const paths = runPathsOf(repo, runId);
  const file = paths.hookDeliveriesFile;
  const { notifications: hooks = [] } = frozenWorkflowOf(readJson(paths.frozenWorkflow)) as { notifications?: { target?: { timeout_sec?: number } }[] };
  if (!hooks.length) {
    if (retry) throw new CliError(`run ${runId} has no notification hooks`);
    out(values.json ? '[]\n' : `run ${runId} has no notification hooks\n`);
    return 0;
  }
  const read = () => {
    const ds = readDeliveries(file, runId);
    if (!ds) throw new CliError(`${file} is missing or cannot be read; the daemon marks what was sent before as unknown when it next opens the run`);
    return ds;
  };
  if (!retry) {
    const ds = read();
    out(values.json ? `${JSON.stringify(ds, null, 2)}\n` : ds.length ? table(ds) : 'nothing to tell yet\n');
    return 0;
  }
  const c = await connectDaemon();
  let queued: string[];
  try {
    const known: DaemonFeature = 'notify_hooks';
    if (!c.daemon.features.includes(known)) throw new CliError(`the running rex-wf daemon is an older version that does not know notification hooks. Stop it: kill ${c.daemon.pid} (it restarts on demand and picks its runs up again), then try again`);
    ({ queued } = await c.call('hook_retry', { run_id: runId, ...(id ? { delivery_id: id } : { all: true }) }));
  } finally {
    c.close();
  }
  if (!queued.length) {
    out(values.json ? '[]\n' : 'nothing failed and nothing is unknown\n');
    return 0;
  }
  const longest = Math.max(...hooks.map((h) => h.target?.timeout_sec ?? 30));
  const mine = () => read().filter((d) => queued.includes(d.delivery_id));
  const under = (d: HookDelivery) => d.state === 'pending' || d.state === 'attempting';
  let now = mine();
  for (const end = Date.now() + (io.waitMs ?? (longest + 10) * 1000); now.some(under) && Date.now() < end; now = mine()) await new Promise((r) => setTimeout(r, 150));
  out(values.json ? `${JSON.stringify(now, null, 2)}\n` : table(now));
  return now.every((d) => d.state === 'delivered') ? 0 : 1;
}
