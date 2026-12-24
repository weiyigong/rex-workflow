/**
 * Same-host attach guard against real Rex: a pane that `rex split --host` put on a second isolated server
 * (its own state dir, so its own host_id) is refused on every attach path that a person can reach, and its
 * reply can still be read. That case needs a Rex with `split --host` (1.1); the first runs on 1.0 too.
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkHost } from '../../src/engine/sameHost.ts';
import { RexClient } from '../../src/engine/rexClient.ts';
import { FAKE, SERVER, attachedPanes, cli, events, fakeLog, isolatedServerOk, makeEnv, status, teardown, waitFor } from './harness.ts';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const rexAt = (server: string, args: string[], input?: string) => execFileSync('rex', ['-S', server, '--autostart=false', ...args], { encoding: 'utf8', input, timeout: 15_000, stdio: ['pipe', 'pipe', 'pipe'] });
const api = <T>(server: string, method: string, params: object) => JSON.parse(rexAt(server, ['api', 'call', method, '-'], JSON.stringify(params))) as T;

/** Whether both this `rex` and the server can put a pane on another host. */
function canSplitToHost(): boolean {
  return isolatedServerOk() && rexAt(SERVER, ['split', '--help']).includes('--host') && /"host": /.test(rexAt(SERVER, ['api', 'describe', 'session.list_blocks']));
}

/** A second isolated server, listed as a host of the first one. Returns the host's label. */
async function otherHost(): Promise<string> {
  const dir = fs.realpathSync(fs.mkdtempSync('/tmp/rexwf-host-')); // short: a socket path has a length limit
  const server = `unix://${dir}/rex.sock`;
  fs.writeFileSync(path.join(dir, 'init.lua'), '');
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^REX_(SERVER|BLOCK|SESSION|CONFIG)$/.test(k)) delete env[k];
  const child: ChildProcess = spawn('rex', ['server', 'run', '--config', path.join(dir, 'init.lua'), '--restore=false', '--no-fs', '--listen', server, '--state-dir', path.join(dir, 'state')], { env, stdio: 'ignore' });
  cleanups.push(async () => {
    const gone = new Promise((r) => child.once('exit', r));
    if (child.exitCode === null && child.kill('SIGTERM')) await gone;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await waitFor('the second server', () => !!api(server, 'server.status', {}), 15_000, 200);
  const label = path.basename(dir);
  const { host } = api<{ host: { id: string } }>(SERVER, 'hosts.put', { host: { label, endpoints: [server] } });
  cleanups.push(() => void api(SERVER, 'hosts.remove', { id: host.id }));
  return label;
}

const wf = {
  version: 1,
  name: 'same-host',
  agents: { helper: { provider: 'claude' } },
  nodes: [
    { id: 'start', type: 'start' },
    { id: 'helper', type: 'agent', agent: 'helper', target: 'attach', pack: false, prompt: 'Help with {{run.input}}' },
    { id: 'done', type: 'end' },
  ],
  edges: [
    { from: 'start.out', to: 'helper' },
    { from: 'helper.done', to: 'done' },
  ],
};

describe.skipIf(!isolatedServerOk())('same-host attach guard (isolated Rex servers)', () => {
  it('server.status names the host its own blocks report, by host_id and not instance_id', async () => {
    const e = makeEnv('hostid', wf);
    const panes = attachedPanes(e, ['local']);
    cleanups.push(panes.close);
    const rex = new RexClient({ server: SERVER });
    const st = api<{ host_id: string; instance_id: string }>(SERVER, 'server.status', {});
    expect(st.host_id).not.toBe(st.instance_id);
    expect(await rex.localHost()).toEqual({ kind: 'known', host_id: st.host_id });
    expect((await rex.listBlocks(panes.session)).map((b) => b.host_id)).toEqual([st.host_id]);
    expect(await checkHost(rex, panes.blocks.local!)).toEqual({ kind: 'same' });
  });

  it.skipIf(!canSplitToHost())('a pane split onto another host is never offered, bound or rebound, and its reply can be read', async () => {
    const e = makeEnv('samehost', wf, { helper: { hang: true } });
    const panes = attachedPanes(e, ['local', 'spare']);
    cleanups.push(panes.close);
    const { local, spare } = panes.blocks as { local: string; spare: string };
    const host = await otherHost();
    // Rex refuses a split (409, nothing created) while the new session is still changing: ask again.
    const remote = await waitFor('the split', () => rexAt(SERVER, ['split', '--host', host, '-s', panes.session, '--label', 'remote', '--focus=false', '--shell=none', '--env', `FAKE_LOG=${e.fakeLog}`, '--', '/bin/sh', '-c', 'echo "Use a lexer."; exec "$0" "$1"', process.execPath, FAKE]).trim(), 10_000, 200);
    const rex = new RexClient({ server: SERVER });
    await waitFor('the remote agent', async () => (await rex.programStatus(remote)).length > 0, 15_000);
    expect(await checkHost(rex, remote)).toMatchObject({ kind: 'other' });

    const listed = async (...more: string[]) => {
      const r = await cli(e, ['panes', '--json', '--session', panes.session, ...more]);
      expect(r.code, r.stderr).toBe(0);
      return (JSON.parse(r.stdout) as { block_id: string }[]).map((p) => p.block_id).sort();
    };
    await waitFor('the local agents', async () => (await listed()).length === 2, 15_000);
    expect(await listed()).toEqual([local, spare].sort());
    expect(await listed('--any-host')).toEqual([local, spare, remote].sort());

    for (const cmd of [['preview', 'wf'], ['run', 'wf', '--input', 'x', '--run-id', 'refused']]) {
      const r = await cli(e, [...cmd, '--bind', `helper=${remote}`]);
      expect(r.code).not.toBe(0);
      expect(r.stdout + r.stderr).toMatch(/that pane runs on another host/);
    }

    const copies = path.join(e.dir, 'copies');
    const copy = await cli(e, ['replies', '--all', '--out', copies, remote]);
    expect(copy.code, copy.stderr).toBe(0);
    expect(fs.readFileSync(path.join(copies, '1-remote.txt'), 'utf8')).toContain('Use a lexer.');

    const runId = 'samehost-run';
    cleanups.push(() => teardown(e, runId));
    const started = await cli(e, ['run', 'wf', '--input', 'x', '--run-id', runId, '--bind', `helper=${local}`]);
    expect(started.code, started.stderr).toBe(0);
    await waitFor('delivered to the local pane', () => fakeLog(e).some((l) => l.ev === 'hang'), 20_000);
    const rebind = await cli(e, ['recover', '--run', runId, 'helper', 'rebind', '--block', remote]);
    expect(rebind.code).not.toBe(0);
    expect(rebind.stderr).toMatch(/runs on another host .*pick a pane on this host/);
    expect((await status(e, runId)).bindings).toEqual({ helper: local });
    const moved = await cli(e, ['recover', '--run', runId, 'helper', 'rebind', '--block', spare]);
    expect(moved.code, moved.stderr).toBe(0);
    await waitFor('delivered to the spare pane', () => events(e, runId).some((x) => x.t === 'send_done' && x.block_id === spare), 20_000);
    expect(events(e, runId).some((x) => 'block_id' in x && x.block_id === remote)).toBe(false);
  }, 120_000);
});
