/** `rex-wf pause|resume|stop|recover`: each names the very run and iteration that it is for, so that the daemon can refuse another one. */
import { parseArgs } from 'node:util';
import { type IpcClient, connectDaemon } from '../engine/ipcClient.ts';
import { type RunSnapshot, type RunTarget, seenHolds, targetOf } from '../schema/ipc.ts';
import { startOption } from './signal.ts';
import { CliError } from './workflowFiles.ts';

const ACTIONS = ['resume', 'restart', 'retry', 'complete', 'clear', 'reintegrate', 'rebind'] as const;
type Action = (typeof ACTIONS)[number];

export interface ControlDeps {
  pickRun: (id: string | undefined) => Promise<{ runId: string; repo: string }>;
  connect?: () => Promise<Pick<IpcClient, 'call' | 'close'>>;
  out?: (s: string) => void;
}

/** The run as it is now. `startedAt`: when the one began that is meant; the daemon refuses if that is not this one. */
async function pinned(c: Pick<IpcClient, 'call'>, run: { runId: string; repo: string }, startedAt: string | undefined): Promise<{ target: RunTarget; snap: RunSnapshot }> {
  const snap = (await c.call('status', { run_id: run.runId })).runs[0];
  if (!snap) throw new CliError(`run "${run.runId}" not found`);
  return { target: targetOf({ run_id: run.runId, repo: run.repo, started_at: startedAt ?? snap.started_at }), snap };
}

const started = (at: string | undefined): string | undefined => {
  if (at === undefined) return undefined;
  const iso = startOption(at);
  if (!iso) throw new CliError(`--started-at must be the time at which the run began, as rex-wf status --json shows it (got "${at}")`, 2);
  return iso;
};

const START = { 'started-at': { type: 'string' } } as const;

export async function runControl(method: 'pause' | 'resume' | 'stop', args: string[], deps: ControlDeps): Promise<number> {
  const { values } = parseArgs({ args, options: { run: { type: 'string' }, ...START } });
  const at = started(values['started-at']);
  const run = await deps.pickRun(values.run);
  const c = await (deps.connect ?? connectDaemon)();
  try {
    await c.call(method, (await pinned(c, run, at)).target);
  } finally {
    c.close();
  }
  (deps.out ?? print)(`${method}: ${run.runId}\n`);
  return 0;
}

export async function runRecover(args: string[], deps: ControlDeps): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { run: { type: 'string' }, port: { type: 'string' }, hold: { type: 'string' }, block: { type: 'string' }, iter: { type: 'string' }, ...START } });
  const [node, action] = positionals;
  if (!node || !ACTIONS.includes(action as Action)) throw new CliError(`usage: rex-wf recover [--run <id>] [--started-at <iso>] [--iter <n>] <node> <${ACTIONS.join('|')}> [--port P] [--hold HOLD_ID] [--block BLOCK_ID]`, 2);
  if (action === 'rebind' && !values.block) throw new CliError('rebind needs --block <block_id>', 2);
  const at = started(values['started-at']);
  const want = values.iter === undefined ? null : Number(values.iter);
  if (want !== null && (!/^[0-9]+$/.test(values.iter!) || !Number.isSafeInteger(want) || want < 1)) throw new CliError(`--iter must be a positive integer (got "${values.iter}")`, 2);
  const run = await deps.pickRun(values.run);
  const c = await (deps.connect ?? connectDaemon)();
  try {
    const { target, snap } = await pinned(c, run, at);
    const now = snap.nodes.find((n) => n.id === node);
    if (!now) throw new CliError(`unknown node "${node}"`);
    // `--hold` says which one to clear; what the run was held by as this looked at it goes along, whatever is asked for.
    const r = await c.call('recover', { ...target, node, action: action as Action, port: values.port, hold: values.hold, block_id: values.block, expected_iter: want ?? now.iter, expected_holds: seenHolds(snap) });
    (deps.out ?? print)(`${r.detail ?? 'ok'}\n`);
  } finally {
    c.close();
  }
  return 0;
}

const print = (s: string): void => void process.stdout.write(s);
