/**
 * Review finding: a daemon started before M5a (protocol 1) knows nothing of the skipped-test
 * acknowledgment, so a new CLI / canvas must refuse it (with how to restart it) instead of handing it
 * runs and gate decisions. A stand-in daemon socket answers `hello` (no real daemon, no Rex).
 */
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Daemon } from '../../src/engine/daemon.ts';
import { DaemonVersionError, connectDaemon } from '../../src/engine/ipcClient.ts';
import { daemonLogFile, daemonSocket } from '../../src/engine/paths.ts';
import { PROTOCOL_VERSION } from '../../src/schema/ipc.ts';

let stateDir = '';
let server: net.Server | null = null;
const saved = process.env.REX_WF_STATE_DIR;

beforeEach(() => {
  // Short path: Unix socket paths are limited to ~104 bytes.
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rwp-'));
  process.env.REX_WF_STATE_DIR = stateDir;
});

const conns = new Set<net.Socket>();

afterEach(async () => {
  for (const s of conns) s.destroy();
  conns.clear();
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = null;
  if (saved === undefined) delete process.env.REX_WF_STATE_DIR;
  else process.env.REX_WF_STATE_DIR = saved;
  fs.rmSync(stateDir, { recursive: true, force: true });
});

/** A daemon stand-in that answers every request like `hello` of the given protocol. */
async function fakeDaemon(protocol: number, pid = 4242): Promise<void> {
  server = net.createServer((sock) => {
    conns.add(sock);
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('data', (d: string) => {
      buf += d;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const req = JSON.parse(buf.slice(0, nl)) as { id: number };
        buf = buf.slice(nl + 1);
        sock.write(JSON.stringify({ id: req.id, ok: true, result: { protocol, pid, version: '0.1.0' } }) + '\n');
      }
    });
    sock.on('error', () => {});
  });
  await new Promise<void>((r) => server!.listen(daemonSocket(), () => r()));
}

describe('daemon protocol negotiation', () => {
  it('the protocol was bumped for the untested-landing acknowledgment', () => {
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(2);
  });

  it('refuses a pre-ack daemon (protocol 1) with restart instructions, and does not try to start another', async () => {
    await fakeDaemon(1, 4242);
    const err = await connectDaemon().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DaemonVersionError);
    expect((err as Error).message).toBe(`rex-wf daemon is an older version (protocol 1, this rex-wf needs ${PROTOCOL_VERSION}); stop it: kill 4242 (it restarts on demand)`);
    // startDaemonProcess() would have opened the daemon log: the old daemon holds the lock anyway.
    expect(fs.existsSync(daemonLogFile())).toBe(false);
  });

  it('a newer daemon is refused too', async () => {
    await fakeDaemon(PROTOCOL_VERSION + 1, 7);
    await expect(connectDaemon()).rejects.toThrow(`rex-wf daemon is a newer version (protocol ${PROTOCOL_VERSION + 1}, this rex-wf needs ${PROTOCOL_VERSION}); stop it: kill 7 (it restarts on demand)`);
  });

  it('a daemon speaking this protocol is accepted', async () => {
    await fakeDaemon(PROTOCOL_VERSION);
    const c = await connectDaemon();
    c.close();
  });

  it('rex-wf run with a pre-ack daemon refuses before registering the run (nothing left to replay)', async () => {
    await fakeDaemon(1, 4242);
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'rwp-repo-'));
    try {
      const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'ignore' });
      git('init', '-q', '-b', 'main');
      fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
      git('add', '-A');
      git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
      const env: NodeJS.ProcessEnv = { ...process.env, REX_WF_PROVIDERS: 'codex', REX_WF_STATE_DIR: stateDir, REX_WF_REX_BIN: '/nonexistent/rex' };
      delete env.REX_WF_FAKE_AGENT;
      delete env.REX_WF_NODE;
      const bin = path.join(import.meta.dirname, '..', '..', 'bin', 'rex-wf');
      // Async: the stand-in daemon lives in this process and must keep answering.
      const r = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
        const child = execFile(bin, ['run', 'template:solo', '--input', 'x', '--run-id=r-old'], { cwd: repo, env }, (_e, _out, stderr) => resolve({ code: child.exitCode, stderr }));
      });
      expect(r.code).not.toBe(0);
      expect(r.stderr).toContain('rex-wf daemon is an older version (protocol 1');
      expect(r.stderr).toContain('kill 4242');
      // Nothing registered: no run directory and no runs.json entry a later daemon would replay.
      expect(fs.existsSync(path.join(repo, '.rex-wf', 'runs', 'r-old'))).toBe(false);
      expect(fs.existsSync(path.join(stateDir, 'runs.json')) ? fs.readFileSync(path.join(stateDir, 'runs.json'), 'utf8') : '').not.toContain('r-old');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }, 30_000);

  it('the daemon reports the current protocol in hello', async () => {
    const d = new Daemon({ idleExitMs: 0 });
    const handle = (d as unknown as { handle(m: string, p: unknown, s: unknown, f: unknown): Promise<{ protocol: number; pid: number }> }).handle.bind(d);
    expect(await handle('hello', { protocol: PROTOCOL_VERSION, client: 'cli' }, null, () => undefined)).toMatchObject({ protocol: PROTOCOL_VERSION, pid: process.pid });
  });
});
