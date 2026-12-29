/** A real RunHost over a temporary Git repository, with a Rex that only has the canvas pane: shell, gate and report steps, no agents. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { readEvents } from '../../../src/engine/eventLog.ts';
import { type RecoverOptions, type RunHost as Host, RunHost, createRun } from '../../../src/engine/reconciler.ts';
import type { RexClient } from '../../../src/engine/rexClient.ts';
import type { RunEvent } from '../../../src/schema/events.ts';
import { type ConfirmInfo, type GateAnswer, seenHolds } from '../../../src/schema/ipc.ts';
import { WorkflowSchema } from '../../../src/schema/workflow.ts';

export const fakeRex = {
  server: undefined,
  createSession: async () => ({ session_id: 'sess-1', block_ids: ['blk-canvas'] }),
  blockExists: async () => true,
  sessionExists: async () => true,
  process: async () => ({ foreground: null }),
} as unknown as RexClient;

export const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export function newRepo(repo: string): string {
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@t');
  git(repo, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'init');
  return repo;
}

export async function newRun(dir: string, runId: string, raw: object, repo = newRepo(path.join(dir, 'repo'))) {
  await createRun({ repo, runId, workflow: WorkflowSchema.parse(raw), agents: {}, source: null, input: 'x', params: {}, bindings: {}, worktreesRoot: path.join(dir, `wt-${runId}`) });
  return { repo, host: RunHost.open(repo, runId, { rex: fakeRex }) };
}

export async function until(host: RunHost, what: string, pred: () => boolean, ms = Number(process.env.UNTIL_MS ?? 20_000)): Promise<void> {
  const t0 = Date.now();
  const busy = () => (host as unknown as { running: boolean }).running;
  while (!pred() || busy()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}; holds: ${JSON.stringify([...host.core.state.holds.values()])}; steps: ${JSON.stringify([...host.core.state.nodes.values()].map((x) => [x.id, x.iter, x.phase]))}`);
    if (!busy()) await host.kick();
    await new Promise((r) => setTimeout(r, 30));
  }
}

/** As somebody does it who sees the run as it is now. */
export const recover = async (host: RunHost, node: string, action: Parameters<Host['recover']>[1], opts: Partial<RecoverOptions> = {}): Promise<string> =>
  host.recover(node, action, { expected_iter: host.core.node(node).iter, expected_holds: seenHolds({ holds: [...host.core.state.holds.values()] }), ...opts });

export const pending = (host: RunHost, id: string): boolean => host.core.node(id).phase === 'active';
export const events = (host: RunHost): RunEvent[] => readEvents(host.paths.eventsFile);

export function asked(r: GateAnswer): ConfirmInfo & { stale: string | null } {
  if (r.ok) throw new Error('expected the page to confirm');
  return { ...r.needs_confirm, stale: r.stale_audit?.why ?? null };
}

/** What a client sends that was shown `page` and said yes to it. */
export const yes = (page: ConfirmInfo, ack = false) => ({ confirm_sha: page.integration_sha ?? 'none', audit_version: page.audit_version, ack_untested: ack ? page.integration_sha : null });
