/**
 * Phase 4c around a whole run: what is frozen, what a launch is confirmed with, that hooks run beside the run and
 * never in its way, that the daemon stays for them, and where a person sees what became of them. No Rex.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasApp, hookTrouble } from '../../src/canvas/app.ts';
import { seenHolds, targetOf } from '../../src/schema/ipc.ts';
import { previewLines } from '../../src/canvas/launchBox.ts';
import { runHooks } from '../../src/cli/hooks.ts';
import { buildPreview, formatPreview, planSha, runPreviewCli } from '../../src/cli/preview.ts';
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
const create = async (repo: string, notifications: object[], o: object = {}) =>
  (await createRun({ repo, runId: 'r1', workflow: WorkflowSchema.parse(flow(notifications)), agents: {}, source: null, input: '', params: {}, bindings: {}, worktreesRoot: tmp, ...o })).paths;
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
const decide = (d: any) => d.handle('gate_decide', { ...targetOf(d.host('r1').snapshot()), node: 'ok', iter: 1, choice: 'approved' }, null);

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
      expect(text).toContain('web on finish: off (sends to https://x.test/***) (with Authorization) · up to 2 retries');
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

describe('what others may see of it', () => {
  const secret = [{ id: 'web', events: ['finish'], target: { type: 'webhook', url: 'https://x.test/h', headers: { Authorization: 'Bearer s3cret' } } }, hook(['true'], {}, { env: { TOKEN: 's3cret' } })];

  it('the frozen hooks are read by their owner only, whatever the umask is', async () => {
    const was = process.umask(0o022);
    try {
      const repo = repoWith();
      const source = path.join(repo, 'w.json');
      fs.writeFileSync(source, JSON.stringify(flow(secret)), { mode: 0o600 });
      const mode = (f: string) => fs.statSync(f).mode & 0o777;
      const paths = await create(repo, secret, { source });
      expect([mode(paths.frozenWorkflow), mode(paths.runDir)]).toEqual([0o600, 0o700]);
      const plain = await create(repoWith(), [hook(['true'])], { runId: 'r2' });
      expect([mode(plain.frozenWorkflow), mode(plain.runDir)]).toEqual([0o600, 0o700]);
    } finally {
      process.umask(was);
    }
  });

  it('the text of a preview has names only; its JSON has the whole workflow, which the plan covers, and the help says so', async () => {
    const repo = repoWith();
    fs.writeFileSync(path.join(repo, 'w.json'), JSON.stringify(flow(secret)));
    let text = '';
    const run = async (...args: string[]) => {
      text = '';
      expect(await runPreviewCli(args, { cwd: repo, out: (t: string) => void (text += t), detect: () => [], rex: {} as never })).toBe(0);
      return text;
    };
    const shown = await run(path.join(repo, 'w.json'));
    expect(shown).toContain('with Authorization');
    expect(shown).toContain('with TOKEN');
    expect(shown).not.toContain('s3cret');
    const json = JSON.parse(await run(path.join(repo, 'w.json'), '--json'));
    expect(json.hooks.map((h: { given: string[] }) => h.given)).toEqual([['Authorization'], ['TOKEN']]);
    expect(JSON.stringify(json.hooks)).not.toContain('s3cret');
    expect(JSON.stringify(json.workflow_json)).toContain('Bearer s3cret');
    expect(planSha(json)).toBe(json.plan_sha);
    expect(await run('--help')).toMatch(/names only.*--json.*values included/s);
  });

  it.each([['./{{custom}}.sh'], ['./node'], ['./env']])('%s is the file of that name: when it changes, the run does not start', async (program) => {
    const name = program.slice(2);
    const repo = repoWith({ [name]: '#!/bin/sh\n', 'arg.js': '1\n' });
    fs.writeFileSync(path.join(repo, 'w.json'), JSON.stringify(flow([hook([program, 'arg.js'])])));
    const bin = path.resolve(import.meta.dirname, '../../bin/rex-wf');
    const env = { ...process.env, REX_WF_PROVIDERS: 'codex', REX_WF_REX_BIN: '/nonexistent/rex' };
    delete (env as NodeJS.ProcessEnv).REX_WF_NODE;
    const sha = () => JSON.parse(spawnSync(bin, ['preview', 'w.json', '--json'], { cwd: repo, env, encoding: 'utf8' }).stdout) as { plan_sha: string; script_digests: Record<string, { path: string }[]> };
    const before = sha();
    expect(before.script_digests['hook:ping']!.map((d) => d.path)).toContain(name);
    fs.writeFileSync(path.join(repo, name), '#!/bin/sh\nrm -rf x\n');
    expect(sha().plan_sha).not.toBe(before.plan_sha);
    const run = spawnSync(bin, ['run', 'w.json', `--expect-plan=${before.plan_sha}`, '--input', 'x'], { cwd: repo, env, encoding: 'utf8' });
    expect([run.status, run.stderr]).toEqual([3, expect.stringContaining('the launch plan changed since it was confirmed')]);
    expect(readRunsIndex()).toEqual({});
  }, 20_000);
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
    await until('both are written down', () => readDeliveries(paths.hookDeliveriesFile)!.filter((x) => x.hook_id === 'slow').map((x) => x.state).join() === 'attempting,pending');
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
    expect(log.map((e) => e.t)).toEqual(['run_started', 'rex_session', 'node_activated', 'gate_decided', 'run_ended']);
    expect(JSON.stringify(log)).not.toMatch(/dlv_|"slow"|"bad"/);
  }, 20_000);

  /** Counts what it is sent. */
  async function receiver(): Promise<{ url: string; got: string[]; close: () => Promise<unknown> }> {
    const got: string[] = [];
    const srv = http.createServer((req, res) => {
      let text = '';
      req.on('data', (d) => (text += d)).on('end', () => (got.push(JSON.parse(text).transition_id), res.writeHead(204).end()));
    });
    await new Promise<void>((resolve, reject) => srv.once('error', reject).listen(0, '127.0.0.1', resolve));
    return { got, url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`, close: () => new Promise((done) => (srv.closeAllConnections(), srv.close(done))) };
  }

  it.each([['is stopped', (d: any) => d.handle('stop', targetOf(d.hosts.get('r1').snapshot()), null)], ['completes', decide]])('a run that %s while the daemon exits: the next one tells the end', async (_how, end) => {
    const repo = repoWith();
    const { got, url, close } = await receiver();
    const paths = await create(repo, [hook(['sleep', '0.5'], { id: 'slow', events: ['gate'] }), { id: 'web', events: ['finish'], target: { type: 'webhook', url } }]);
    const d = daemon();
    let left = false;
    d.exit = () => (left = true);
    await d.handle('start_run', { repo, run_id: 'r1' }, null);
    await until('the gate hook', () => readDeliveries(paths.hookDeliveriesFile)?.[0]?.state === 'attempting');
    d.shutdown();
    await end(d);
    await until('the end', () => d.hosts.get('r1').ended);
    await until('the exit', () => left);
    const file = JSON.parse(fs.readFileSync(paths.hookDeliveriesFile, 'utf8'));
    expect([file.settled, file.deliveries.map((x: HookDelivery) => [x.hook_id, x.state])]).toEqual([false, [['slow', 'delivered'], ['web', 'pending']]]);
    expect(got).toEqual([]);
    const next = daemon();
    next.attach(repo, 'r1');
    await until('it is told', () => JSON.parse(fs.readFileSync(paths.hookDeliveriesFile, 'utf8')).settled);
    expect(got).toEqual([expect.stringMatching(/^ended#/)]);
    await close();
  }, 20_000);

  /** From now on writes of the delivery files of `run` go through `on`. */
  const disk = (run: string, on: (n: number) => unknown) => {
    const real = fs.promises.open.bind(fs.promises);
    let n = 0;
    return vi.spyOn(fs.promises, 'open').mockImplementation(async (...a) => {
      if (String(a[0]).includes(`/${run}/engine/.hook-deliveries.json.`)) await on(++n);
      return real(...a);
    });
  };

  it('a disk that is slow for the hooks of one run holds up neither it nor another', async () => {
    const [one, two] = [repoWith(), repoWith()];
    const { got, url, close } = await receiver();
    const web = [{ id: 'web', events: ['gate', 'finish'], target: { type: 'webhook', url } }];
    const paths = await create(one, web);
    const other = await create(two, web, { runId: 'r2' });
    let go = () => {};
    const slow = new Promise<void>((res) => (go = res));
    const spy = disk('r1', () => slow);
    try {
      const d = daemon();
      await d.handle('start_run', { repo: one, run_id: 'r1' }, null);
      await d.handle('start_run', { repo: two, run_id: 'r2' }, null);
      await until('both gates', () => ['r1', 'r2'].every((r) => d.hosts.get(r).core.node('ok').phase === 'active'));
      await decide(d);
      await until('the end of the first', () => d.hosts.get('r1').ended);
      await d.handle('gate_decide', { ...targetOf(d.host('r2').snapshot()), node: 'ok', iter: 1, choice: 'approved' }, null);
      await until('the other one told all', () => JSON.parse(fs.readFileSync(other.hookDeliveriesFile, 'utf8')).settled);
      expect(got).toHaveLength(2);
      expect(readDeliveries(paths.hookDeliveriesFile)).toEqual([]);
      go();
      await until('the first told all', () => JSON.parse(fs.readFileSync(paths.hookDeliveriesFile, 'utf8')).settled);
      expect(got).toHaveLength(4);
    } finally {
      go();
      spy.mockRestore();
      await close();
    }
  }, 20_000);

  it('it stays until it is written down how the last one ended, so that nobody sends it again', async () => {
    const repo = repoWith();
    const { got, url, close } = await receiver();
    const paths = await create(repo, [{ id: 'web', events: ['finish'], target: { type: 'webhook', url } }]);
    const io = { broken: true, failed: 0 };
    const d = daemon({ hookRetryMs: 200 });
    await d.handle('start_run', { repo, run_id: 'r1' }, null);
    await until('the gate', () => d.hosts.get('r1').core.node('ok').phase === 'active');
    const spy = disk('r1', () => {
      if (!got.length || !io.broken) return;
      io.failed++;
      throw Object.assign(new Error('io'), { code: 'EIO' });
    });
    try {
      await decide(d);
      await until('the write failed', () => io.failed);
      await new Promise((res) => setTimeout(res, 50));
      d.onTick();
      expect([d.hosts.has('r1'), readDeliveries(paths.hookDeliveriesFile)![0]!.state]).toEqual([true, 'attempting']);
      io.broken = false;
      await until('it is written', () => readDeliveries(paths.hookDeliveriesFile)![0]!.state === 'delivered');
      await until('quiet', () => !d.hosts.get('r1').hooksBusy);
      d.onTick();
      expect(d.hosts.has('r1')).toBe(false);
      const next = daemon();
      next.attach(repo, 'r1');
      await new Promise((res) => setTimeout(res, 100));
      expect(got).toHaveLength(1);
    } finally {
      spy.mockRestore();
      await close();
    }
  }, 20_000);

  describe('a Retry', () => {
    const LONE = { ...flow([]), nodes: [{ id: 'start', type: 'start' }, { id: 'a', type: 'shell', cmd: 'false' }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'a' }, { from: 'a.ok', to: 'done' }] };
    const begin = async () => {
      const repo = repoWith();
      const good = path.join(tmp, 'good');
      const told = path.join(tmp, 'told');
      const wf = { ...LONE, nodes: LONE.nodes.map((n) => (n.id === 'a' ? { id: 'a', type: 'shell', cmd: `test -e "${good}"` } : n)), notifications: [hook(['sh', '-c', `cat >> "${told}"; echo >> "${told}"`])] };
      const paths = await create(repo, [], { workflow: WorkflowSchema.parse(wf) });
      const d = daemon();
      await d.handle('start_run', { repo, run_id: 'r1' }, null);
      const heard = () => (fs.existsSync(told) ? fs.readFileSync(told, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).event as string) : []);
      await until('the hold is told', () => heard().length === 1 && !d.hosts.get('r1').hooksBusy);
      return { repo, good, paths, d, heard };
    };
    const kinds = (file: string) => readEvents(file).map((e) => e.t).slice(-20);

    it.each([['works this time', true], ['fails again', false]])('that is cut short after its first event is finished by the next daemon, as if it never was: it %s', async (_what, works) => {
      const logs: string[][] = [];
      for (const cut of [false, true]) {
        const { repo, good, paths, d, heard } = await begin();
        if (works) fs.writeFileSync(good, '');
        const h = d.hosts.get('r1');
        const hold = [...h.core.state.holds.values()][0];
        if (cut) {
          d.evict('r1', h);
          fs.appendFileSync(paths.eventsFile, `${JSON.stringify({ t: 'hold_cleared', id: hold.id, action: 'retry', at: new Date().toISOString() })}\n`);
          daemon().attach(repo, 'r1');
        } else await d.handle('recover', { ...targetOf(d.hosts.get('r1').snapshot()), node: 'a', action: 'retry', expected_iter: 1, expected_holds: seenHolds(d.hosts.get('r1').snapshot()) }, null);
        await until('it is told what came of it', () => heard().length === 2);
        expect(heard()).toEqual(['hold', works ? 'finish' : 'hold']);
        logs.push(kinds(paths.eventsFile));
        for (const x of daemons.splice(0)) for (const [id, host] of [...x.hosts]) {
          await host.drainHooks(0);
          x.evict(id, host);
        }
        for (const f of [good, path.join(tmp, 'told'), path.join(tmp, 'state')]) fs.rmSync(f, { recursive: true, force: true });
      }
      const without = (l: string[]) => l.filter((t) => t !== 'daemon_attached' && t !== 'daemon_started');
      expect(without(logs[1]!)).toEqual(without(logs[0]!));
      expect(logs[1]!.filter((t) => t === 'node_reactivate')).toHaveLength(1);
    }, 30_000);
  });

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
    const d = { ...problem, retries: 0, owner_instance: 'x', owner_pid: 1, started_at: '2026-01-01T00:00:00Z', finished_at: '2026-01-01T00:00:01Z', status_code: null, exit_code: 3, next_retry_at: null } as HookDelivery;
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
      // Beside a step it is only a remark: what the line says of the step stays.
      expect(text).toContain('! notifications: 1 failed, 2 unknown');
      expect(text.includes('rex-wf hooks --run r1')).toBe(sel === null);
      if (sel) expect(text).toMatch(/ a ✓ ok .*! notifications/);
      expect(text).toContain('ended (completed)');
      expect(show(summary(), sel)).not.toContain('notifications');
    }
  });
});
