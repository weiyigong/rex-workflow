/** One pushed connection for all blocks, slow retries, and no way to change a run. */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonFeed, READ_ONLY_METHODS, readOnly } from '../../src/plugin/daemonFeed.ts';
import { fakeDaemon, run } from './helpers/plugin.ts';

const gate = (id = 'gate') => ({ id, type: 'gate', status: 'waiting on you' });
const feeds: (() => void)[] = [];
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  feeds.splice(0).forEach((stop) => stop());
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const start = (d: ReturnType<typeof fakeDaemon>) => {
  const feed = new DaemonFeed({ connect: d.connect });
  const seen = vi.fn();
  const stop = feed.watch(seen);
  feeds.push(stop);
  return { feed, seen, stop };
};

describe('the shared feed', () => {
  it('subscribes once for any number of blocks, and reads the status once', async () => {
    const d = fakeDaemon([run('r1', [gate()])]);
    const { feed } = start(d);
    const others = [1, 2, 3].map(() => feed.watch(() => {}));
    await tick();
    expect(feed.link).toBe('live');
    expect([...feed.runs.keys()]).toEqual(['r1']);
    expect(d.connects).toBe(1);
    expect(d.calls).toEqual([{ method: 'subscribe', params: {} }, { method: 'status', params: {} }]);
    others.forEach((stop) => stop());
    expect(d.conns[0]!.closed).toBe(false);
  });

  it('never polls: an hour of pushes and silence asks for no second status', async () => {
    const d = fakeDaemon([run('r1', [gate()])]);
    const { feed, seen } = start(d);
    await tick();
    for (let i = 0; i < 100; i++) {
      await tick(2000);
      d.push(run('r1', [{ ...gate(), detail: String(i) }]));
    }
    expect(d.calls).toHaveLength(2); // not even a heartbeat while there is news
    expect(feed.runs.get('r1')!.nodes[0]!.detail).toBe('99');
    expect(seen.mock.calls.length).toBeGreaterThanOrEqual(100);
    await tick(3_600_000);
    expect(d.asked('status')).toBe(1);
    expect(d.asked('hello')).toBeGreaterThan(100);
    expect(d.asked('hello')).toBeLessThanOrEqual(181);
  });

  it('keeps the last runs while offline, retries ever more slowly, and catches up by itself', async () => {
    const d = fakeDaemon([run('r1', [gate()])]);
    const { feed } = start(d);
    await tick();
    d.up = false;
    d.conns[0]!.drop();
    await tick();
    expect(feed).toMatchObject({ link: 'offline' });
    expect(feed.runs.size).toBe(1);
    const before = d.connects;
    await tick(60_000);
    expect(d.connects - before).toBeLessThanOrEqual(8);
    expect(feed.why).toBe('daemon not running');
    d.runs = [run('r2', [gate()])];
    d.up = true;
    await tick(15_000);
    expect(feed.link).toBe('live');
    expect([...feed.runs.keys()]).toEqual(['r2']);
  });

  it('refresh while offline tries at once', async () => {
    const d = fakeDaemon([]);
    d.up = false;
    const { feed } = start(d);
    await tick(40_000);
    d.up = true;
    await feed.refresh();
    await tick();
    expect(feed.link).toBe('live');
  });

  it('notices a daemon that is there but says nothing any more', async () => {
    const d = fakeDaemon([]);
    const { feed } = start(d);
    await tick();
    d.up = false;
    const conn = d.conns[0]!;
    conn.closed = true; // no close event: calls fail
    await tick(20_000);
    expect(feed.link).toBe('offline');
  });

  it('disconnects with the last block, and connects again for the next', async () => {
    const d = fakeDaemon([run('r1', [gate()])]);
    const { feed, stop } = start(d);
    await tick();
    stop();
    expect(d.conns[0]!.closed).toBe(true);
    expect(feed.runs.size).toBe(0);
    await tick(60_000);
    expect(d.connects).toBe(1);
    feeds.push(feed.watch(() => {}));
    await tick();
    expect(d.connects).toBe(2);
    expect(feed.link).toBe('live');
  });

  it('looks a run that is not listed up once per connection', async () => {
    const d = fakeDaemon([run('old', [], { state: 'ended' })]);
    const { feed } = start(d);
    await tick();
    expect(feed.runs.size).toBe(0);
    for (let i = 0; i < 5; i++) await feed.lookup('old');
    for (let i = 0; i < 5; i++) await feed.lookup('none');
    expect(feed.runs.get('old')!.state).toBe('ended');
    expect(d.asked('status')).toBe(3);
  });

  it('does not focus through a lost connection', async () => {
    const d = fakeDaemon([]);
    d.up = false;
    const { feed } = start(d);
    await tick();
    await expect(feed.focus({ run_id: 'r', node_id: 'n', iter: 1 })).rejects.toThrow('not running');
  });
});

describe('without a daemon', () => {
  it('the real connection finds none and starts none', async () => {
    vi.useRealTimers();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rwf-'));
    vi.stubEnv('REX_WF_STATE_DIR', dir);
    const feed = new DaemonFeed({ retryMs: 20, retryMaxMs: 50 });
    const stop = feed.watch(() => {});
    await vi.waitFor(() => expect(feed.link).toBe('offline'));
    await new Promise((r) => setTimeout(r, 400));
    expect(feed.why).toBe('daemon not running');
    expect(fs.readdirSync(dir)).toEqual([]);
    stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a closed socket ends the real connection', async () => {
    vi.useRealTimers();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rwf-'));
    vi.stubEnv('REX_WF_STATE_DIR', dir);
    const { daemonSocket } = await import('../../src/engine/paths.ts');
    const { PROTOCOL_VERSION } = await import('../../src/schema/ipc.ts');
    const socks: net.Socket[] = [];
    const srv = net.createServer((s) => {
      socks.push(s);
      s.on('data', (d) => {
        for (const line of d.toString().split('\n').filter(Boolean)) {
          const { id, method } = JSON.parse(line);
          s.write(JSON.stringify({ id, ok: true, result: method === 'hello' ? { protocol: PROTOCOL_VERSION, pid: 1, version: '0' } : { runs: [] } }) + '\n');
        }
      });
    });
    await new Promise<void>((r) => srv.listen(daemonSocket(), r));
    const feed = new DaemonFeed({ retryMs: 60_000 });
    const stop = feed.watch(() => {});
    await vi.waitFor(() => expect(feed.link).toBe('live'));
    srv.close();
    socks.forEach((s) => s.destroy());
    await vi.waitFor(() => expect(feed.link).toBe('offline'));
    stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('read-only', () => {
  it('passes on four methods and refuses the rest before anything is sent', async () => {
    const call = vi.fn(async () => ({}));
    const link = readOnly({ call, onEvent() {}, onClose() {}, close() {} } as never);
    expect([...READ_ONLY_METHODS]).toEqual(['hello', 'status', 'subscribe', 'canvas_focus']);
    for (const m of READ_ONLY_METHODS) await link.call(m, {} as never);
    expect(call).toHaveBeenCalledTimes(4);
    for (const m of ['gate_decide', 'recover', 'start_run', 'run_start', 'stop', 'run_stop', 'pause', 'resume', 'wake', 'shutdown', 'canvas_focus_ack'])
      await expect(link.call(m as never, {} as never)).rejects.toThrow('read-only');
    expect(call).toHaveBeenCalledTimes(4);
    expect(Object.isFrozen(link)).toBe(true);
    expect(Object.keys(link).sort()).toEqual(['call', 'close', 'onClose', 'onEvent']);
  });

  it('only the feed connects to the daemon, and no file of the plugin names a method that changes a run', () => {
    const dir = path.join(import.meta.dirname, '..', '..', 'src', 'plugin');
    for (const f of fs.readdirSync(dir)) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      expect(src, f).not.toMatch(/['"`.](gate_decide|recover|start_run|run_start|run_stop|shutdown_daemon|pause_run|startDaemonProcess|canvas_focus_ack)\b/);
      if (f !== 'daemonFeed.ts') expect(src, f).not.toMatch(/\b(IpcClient|connectDaemon|daemonSocket)\b/);
      expect(src, f).not.toContain('docs/discussion');
    }
  });
});
