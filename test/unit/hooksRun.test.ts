/**
 * Phase 4c around a whole run: what is frozen, what a launch is confirmed with, that hooks run beside the run and
 * never in its way, that the daemon stays for them, and where a person sees what became of them. No Rex.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CanvasApp, hookTrouble } from '../../src/canvas/app.ts';
import { previewLines } from '../../src/canvas/launchBox.ts';
import { runHooks } from '../../src/cli/hooks.ts';
import { buildPreview, formatPreview, planSha } from '../../src/cli/preview.ts';
import { Daemon, type DaemonOptions } from '../../src/engine/daemon.ts';
import { readEvents } from '../../src/engine/eventLog.ts';
import { type HookDelivery, readDeliveries } from '../../src/engine/hooks.ts';
import { PlanDriftError, createRun } from '../../src/engine/reconciler.ts';
import { readRunsIndex } from '../../src/engine/runsIndex.ts';
import type { RunSnapshot } from '../../src/schema/ipc.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';

let tmp = '';
const saved = process.env.REX_WF_STATE_DIR;
const daemons: any[] = [];
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-hookrun-')));
  process.env.REX_WF_STATE_DIR = path.join(tmp, 'state');
});
afterEach(async () => {
  for (const d of daemons.splice(0)) for (const [id, h] of [...d.hosts]) {
    await h.drainHooks(0);
    d.evict(id, h);
  }
  if (saved === undefined) delete process.env.REX_WF_STATE_DIR;
  else process.env.REX_WF_STATE_DIR = saved;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const hook = (argv: string[], o: object = {}, t: object = {}) => ({ id: 'ping', events: ['gate', 'hold', 'finish'], target: { type: 'command', argv, ...t }, ...o });
const flow = (notifications: object[]) => ({
  version: 1, name: 'ship', nodes: [{ id: 'start', type: 'start' }, { id: 'ok', type: 'gate', label: 'Go on?' }, { id: 'done', type: 'end' }],
  edges: [{ from: 'start.out', to: 'ok' }, { from: 'ok.approved', to: 'done' }, { from: 'ok.rejected', to: 'done' }], notifications,
});
function repoWith(files: Record<string, string> = {}): string {
  const repo = fs.mkdtempSync(path.join(tmp, 'repo-'));
  git(repo, 'init', '-q', '-b', 'main');
  for (const [f, text] of Object.entries({ 'a.txt': 'x', ...files })) fs.writeFileSync(path.join(repo, f), text, { mode: 0o755 });
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'init');
  return repo;
}
const create = (repo: string, notifications: object[], o: object = {}) =>
  createRun({ repo, runId: 'r1', workflow: WorkflowSchema.parse(flow(notifications)), agents: {}, source: null, input: '', params: {}, bindings: {}, worktreesRoot: tmp, ...o });
function daemon(o: Partial<DaemonOptions> = {}): any {
  const d = new Daemon({ idleExitMs: 0, startTimeoutMs: 5000, hookRetryMs: 20, notify: () => {}, ...o } as DaemonOptions) as any;
  d.log = () => {};
  d.rex = new Proxy(
    { server: null, createSession: async () => ({ session_id: 's', block_ids: ['c'], window_id: 'w' }), blockExists: async () => true, process: async () => ({ foreground: { pid: 1, name: 'node' } }), programStatus: async () => [] } as Record<string | symbol, unknown>,
    { get: (t, k) => (k in t ? t[k] : k === 'then' ? undefined : async () => null) },
  );
  daemons.push(d);
  return d;
}
async function until<T>(what: string, f: () => T, ms = 8000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; ; ) {
    const v = f();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
const decide = (d: any) => d.handle('gate_decide', { run_id: 'r1', node: 'ok', iter: 1, choice: 'approved' }, null);

describe('what a run is created with', () => {
  it('no hooks: nothing of them is frozen or written, as before there were any', async () => {
    const paths = await create(repoWith(), []);
    expect(JSON.parse(fs.readFileSync(paths.frozenWorkflow, 'utf8')).workflow).not.toHaveProperty('notifications');
    expect(fs.existsSync(paths.hookDeliveriesFile)).toBe(false);
  });

  it('hooks: frozen as they are, their file only for its owner, their script as it was confirmed', async () => {
    const repo = repoWith({ 'ping.sh': '#!/bin/sh\n' });
    const paths = await create(repo, [hook(['./ping.sh'])]);
    const frozen = JSON.parse(fs.readFileSync(paths.frozenWorkflow, 'utf8'));
    expect(frozen.workflow.notifications).toMatchObject([{ id: 'ping', target: { argv: ['./ping.sh'] } }]);
    expect(frozen.scripts['hook:ping']).toMatchObject([{ path: 'ping.sh', status: 'file' }]);
    expect(fs.statSync(paths.hookDeliveriesFile).mode & 0o777).toBe(0o600);
  });

  it('a hook script that changed after the preview stops the launch, and names the hook', async () => {
    const repo = repoWith({ 'ping.sh': '#!/bin/sh\n' });
    const file = path.join(repo, 'w.json');
    fs.writeFileSync(file, JSON.stringify(flow([hook(['./ping.sh'], {}, { env: { TOKEN: 'secret' } }), { id: 'web', enabled: false, events: ['finish'], target: { type: 'webhook', url: 'https://x.test/h', headers: { Authorization: 'Bearer secret' } }, idempotent: true, max_retries: 2 }])));
    const look = () => buildPreview({ repo, source: { kind: 'file', path: file }, detect: () => [], rex: {} as never });
    const p = await look();
    for (const text of [formatPreview(p), previewLines(p).join('\n')]) {
      expect(text).toMatch(/notification hooks:/i);
      expect(text).toContain('ping on gate, hold, finish: runs ./ping.sh (with TOKEN)');
      expect(text).toContain('web on finish: off (sends to https://x.test/h) (with Authorization) · up to 2 retries');
      expect(text).toMatch(/hook ping: ping\.sh/);
      expect(text).not.toContain('secret');
    }
    fs.writeFileSync(path.join(repo, 'ping.sh'), '#!/bin/sh\nrm -rf x\n');
    const q = await look();
    expect(planSha(q)).not.toBe(planSha(p));
    const expect_ = { scripts: p.script_digests } as never;
    const err = await create(repo, [hook(['./ping.sh'])], { expect: expect_ }).then(() => null, (e: Error) => e);
    expect(err).toBeInstanceOf(PlanDriftError);
    expect(err!.message).toContain('script ping.sh of hook "ping"');
  });

  it('the plan changes with what a hook does', async () => {
    const repo = repoWith();
    const file = path.join(repo, 'w.json');
    const sha = async (h: object[]) => {
      fs.writeFileSync(file, JSON.stringify(flow(h)));
      return planSha(await buildPreview({ repo, source: { kind: 'file', path: file }, detect: () => [], rex: {} as never }));
    };
    const all = [await sha([]), await sha([hook(['true'])]), await sha([hook(['false'])]), await sha([hook(['true'], { events: ['gate'] })]), await sha([hook(['true'], {}, { env: { A: '1' } })])];
    expect(new Set(all).size).toBe(all.length);
  });
});

describe('the daemon', () => {
  it('says in hello that it can', async () => {
    expect((await daemon().handle('hello', {}, null)).features).toContain('notify_hooks');
  });

  it('a slow hook and one that fails are not in the run\'s way, and never in its log; the daemon stays for them', async () => {
    const repo = repoWith();
    const go = path.join(tmp, 'go');
    const paths = await create(repo, [hook(['sh', '-c', `while [ ! -e "${go}" ]; do sleep 0.02; done`], { id: 'slow' }), hook(['sh', '-c', 'echo no >&2; exit 3'], { id: 'bad' })]);
    const d = daemon({ idleExitMs: 1 });
    let down = false;
    d.shutdown = () => (down = true);
    await d.handle('start_run', { repo, run_id: 'r1' }, null);
    const h = d.hosts.get('r1');
    await until('the gate hooks', () => readDeliveries(paths.hookDeliveriesFile)?.some((x) => x.state === 'failed'));
    expect(await decide(d)).toMatchObject({ ok: true });
    await until('the end', () => h.ended);
    expect(h.snapshot()).toMatchObject({ state: 'ended', detail: 'completed' });
    expect(readDeliveries(paths.hookDeliveriesFile)!.filter((x) => x.hook_id === 'slow').map((x) => x.state)).toEqual(['attempting', 'pending']);
    await new Promise((r) => setTimeout(r, 20));
    d.onTick();
    expect([d.hosts.has('r1'), down]).toEqual([true, false]);
    // Until it takes too long to be waited for.
    d.telling.set(h, Date.now() - 11 * 60_000);
    d.lastBusy = 0;
    d.onTick();
    expect(down).toBe(true);
    fs.writeFileSync(go, '');
    await until('the slow hook', () => !h.hooksBusy);
    d.onTick();
    expect(d.hosts.has('r1')).toBe(false);
    const ds = readDeliveries(paths.hookDeliveriesFile)!;
    expect(ds.map((x) => [x.hook_id, x.event, x.state, x.attempts]).sort()).toEqual([['bad', 'finish', 'failed', 1], ['bad', 'gate', 'failed', 1], ['slow', 'finish', 'delivered', 1], ['slow', 'gate', 'delivered', 1]]);
    const log = readEvents(paths.eventsFile);
    expect(log.map((e) => e.t)).toEqual(['run_started', 'rex_session', 'node_activated', 'gate_decided', 'node_completed', 'run_ended']);
    expect(JSON.stringify(log)).not.toMatch(/dlv_|"slow"|"bad"/);
  }, 20_000);

  it('hook_retry sends again what failed, also for a run that ended, and refuses what it cannot', async () => {
    const repo = repoWith();
    const ok = path.join(tmp, 'ok');
    const paths = await create(repo, [hook(['test', '-e', ok])]);
    const d = daemon();
    await d.handle('start_run', { repo, run_id: 'r1' }, null);
    await until('the gate hook', () => readDeliveries(paths.hookDeliveriesFile)?.[0]?.state === 'failed');
    await decide(d);
    await until('both', () => readDeliveries(paths.hookDeliveriesFile)?.filter((x) => x.state === 'failed').length === 2);
    await until('quiet', () => !d.hosts.get('r1').hooksBusy);
    d.onTick();
    expect(d.hosts.size).toBe(0);
    const [first, second] = readDeliveries(paths.hookDeliveriesFile)!;
    await expect(d.handle('hook_retry', { run_id: 'r1', delivery_id: 'dlv_x' }, null)).rejects.toThrow(/dlv_x/);
    fs.writeFileSync(ok, '');
    expect(await d.handle('hook_retry', { run_id: 'r1', delivery_id: first!.delivery_id }, null)).toEqual({ ok: true, queued: [first!.delivery_id] });
    await until('the first', () => readDeliveries(paths.hookDeliveriesFile)![0]!.state === 'delivered');
    await expect(d.handle('hook_retry', { run_id: 'r1', delivery_id: first!.delivery_id }, null)).rejects.toThrow(/delivered/);
    expect(await d.handle('hook_retry', { run_id: 'r1', all: true }, null)).toEqual({ ok: true, queued: [second!.delivery_id] });
    await until('the second', () => readDeliveries(paths.hookDeliveriesFile)!.every((x) => x.state === 'delivered'));
    expect(readDeliveries(paths.hookDeliveriesFile)!.map((x) => [x.delivery_id, x.attempts])).toEqual([[first!.delivery_id, 2], [second!.delivery_id, 2]]);
  }, 20_000);

  it('a run without hooks has nothing to retry and shows nothing of them', async () => {
    const repo = repoWith();
    await create(repo, []);
    const d = daemon();
    const { runs } = await d.handle('status', { run_id: 'r1' }, null);
    expect(runs[0]).not.toHaveProperty('hooks');
    await expect(d.handle('hook_retry', { run_id: 'r1', all: true }, null)).rejects.toThrow(/no notification hooks/);
    expect(readRunsIndex().r1).toBeDefined();
  });
});

describe('where a person sees them', () => {
  const summary = (o: object = {}): NonNullable<RunSnapshot['hooks']> => ({ counts: { pending: 0, attempting: 0, delivered: 2, failed: 0, unknown: 0 }, problems: [], ...o }) as never;
  const problem = { delivery_id: 'dlv_1', transition_id: 'ended#9', hook_id: 'ping', event: 'finish', state: 'failed', attempts: 1, error: 'exit code 3: no' };

  it('rex-wf hooks reads the file alone, with no daemon', async () => {
    const repo = repoWith();
    const paths = await create(repo, [hook(['true'])]);
    let text = '';
    const run = (...args: string[]) => ((text = ''), runHooks(args, { out: (s) => void (text += s), pickRun: async () => ({ runId: 'r1', repo }) }));
    expect([await run(), text]).toEqual([0, 'nothing to tell yet\n']);
    const d: Partial<HookDelivery> = { ...(problem as object), retries: 0, started_at: '2026-01-01T00:00:00Z', finished_at: '2026-01-01T00:00:01Z', next_retry_at: null };
    const file = JSON.parse(fs.readFileSync(paths.hookDeliveriesFile, 'utf8'));
    fs.writeFileSync(paths.hookDeliveriesFile, JSON.stringify({ ...file, deliveries: [d] }));
    expect(await run('--run', 'r1')).toBe(0);
    expect(text).toMatch(/^failed +ping +ended#9 +1x +dlv_1\n +exit code 3: no\n$/);
    expect(await run('--json')).toBe(0);
    expect(JSON.parse(text)).toMatchObject([{ delivery_id: 'dlv_1', state: 'failed' }]);
    expect(fs.existsSync(path.join(process.env.REX_WF_STATE_DIR!, 'daemon.sock'))).toBe(false);
    for (const bad of [['retry'], ['retry', 'a', 'b'], ['retry', 'a', '--all'], ['list'], ['--all'], ['--nope']]) await expect(run(...bad), bad.join(' ')).rejects.toMatchObject({ code: 2 });
    fs.writeFileSync(paths.hookDeliveriesFile, '{');
    await expect(run()).rejects.toThrow(/missing or cannot be read/);
  });

  it('rex-wf hooks of a run that has none says so', async () => {
    const repo = repoWith();
    await create(repo, []);
    let text = '';
    const io = { out: (s: string) => void (text += s), pickRun: async () => ({ runId: 'r1', repo }) };
    expect(await runHooks(['--json'], io)).toBe(0);
    expect(text).toBe('[]\n');
    await expect(runHooks(['retry', '--all'], io)).rejects.toThrow(/no notification hooks/);
  });

  it('the canvas says it in one line, beside whatever step is selected, and only when something is wrong', () => {
    const at = (hooks?: RunSnapshot['hooks']) => hookTrouble({ run_id: 'r1', ...(hooks ? { hooks } : {}) });
    expect([at(), at(summary())]).toEqual([null, null]);
    const bad = summary({ counts: { pending: 0, attempting: 0, delivered: 2, failed: 1, unknown: 2 }, problems: [problem] });
    expect(at(bad)).toBe('notifications: 1 failed, 2 unknown · rex-wf hooks --run r1 · ping: exit code 3: no');
    expect(at(summary({ blocked: 'cannot write (ENOSPC)' }))).toBe('notifications: cannot write (ENOSPC)');
    const c = new CanvasApp('r1') as any;
    c.term.write = () => {};
    c.scr.resize(110, 30);
    const show = (hooks: RunSnapshot['hooks'], selected: string | null) => {
      c.snap = { run_id: 'r1', workflow: 'ship', state: 'ended', detail: 'completed', nodes: [{ id: 'a', label: 'a', type: 'shell', status: 'ok', iter: 1 }], edges: [], hooks };
      c.view.selected = selected;
      c.render();
      return c.scr.dump();
    };
    for (const sel of ['a', null]) {
      const text = show(bad, sel);
      expect(text).toContain('! notifications: 1 failed, 2 unknown · rex-wf hooks --run r1');
      expect(text).toContain('ended (completed)');
      expect(show(summary(), sel)).not.toContain('notifications');
    }
  });
});
