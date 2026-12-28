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
    feed.pin('old');
    await tick();
    expect(feed.runs.size).toBe(0);
    for (let i = 0; i < 5; i++) await feed.lookup('old');
    for (let i = 0; i < 5; i++) await feed.lookup('none');
    expect(feed.runs.get('old')!.state).toBe('ended');
    expect(d.asked('status')).toBe(3);
  });

  it('waits between tries also when the failed connection closes late', async () => {
    let connects = 0;
    const feed = new DaemonFeed({
      retryMs: 1000,
      connect: async () => {
        connects++;
        const closers: (() => void)[] = [];
        return {
          call: async (method: string) => {
            if (method === 'status') throw new Error('status failed');
            return { ok: true };
          },
          onEvent() {},
          onClose: (fn: () => void) => void closers.push(fn),
          close: () => void setTimeout(() => closers.forEach((fn) => fn()), 5), // as a socket does
        } as never;
      },
    });
    feeds.push(feed.watch(() => {}));
    await tick(900);
    expect(connects).toBe(1);
    await tick(200); // 1.1 s: after 1 s
    expect(connects).toBe(2);
    await tick(1800); // 2.9 s: not before 3 s
    expect(connects).toBe(2);
    await tick(300);
    expect(connects).toBe(3);
  });

  it('forgets a run that was removed, and one that ended unless a block shows it', async () => {
    const d = fakeDaemon([run('gone', [gate()]), run('r1', [gate()]), run('r2', [gate()])]);
    const { feed } = start(d);
    const unpin = [feed.pin('r2'), feed.pin('r2')];
    await tick();
    d.remove('gone');
    d.push(run('r1', [], { state: 'ended' }));
    d.push(run('r2', [], { state: 'ended' }));
    expect([...feed.runs.keys()]).toEqual(['r2']);
    await feed.refresh(); // the daemon does not list it any more
    expect(feed.runs.get('r2')!.state).toBe('ended');
    unpin[0]!();
    unpin[0]!();
    expect(feed.runs.size).toBe(1);
    unpin[1]!();
    expect(feed.runs.size).toBe(0);
    // Another block for it, on the same connection.
    feed.pin('r2');
    await feed.lookup('r2');
    expect(feed.runs.get('r2')!.state).toBe('ended');
    expect(d.asked('status')).toBe(3);
  });

  it('does not grow with the runs that ended', async () => {
    const d = fakeDaemon([]);
    const { feed } = start(d);
    await tick();
    for (let i = 0; i < 200; i++) {
      d.push(run(`r${i}`, [gate()]));
      d.push(run(`r${i}`, [], { state: 'ended' }));
    }
    expect(feed.runs.size).toBe(0);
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

describe('a push in the same chunk as the answer to status', () => {
  /** A real client on a real socket. `answer` gives all that is written, at once, for a `status`. */
  async function live(answer: (status: (runs: object[]) => string, push: (e: object) => string, n: number) => string) {
    vi.useRealTimers();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rwf-'));
    vi.stubEnv('REX_WF_STATE_DIR', dir);
    const { daemonSocket } = await import('../../src/engine/paths.ts');
    const { PROTOCOL_VERSION } = await import('../../src/schema/ipc.ts');
    let n = 0;
    const srv = net.createServer((s) => s.on('error', () => {}).on('data', (data) => {
      for (const line of data.toString().split('\n').filter(Boolean)) {
        const { id, method } = JSON.parse(line);
        const reply = (result: object) => JSON.stringify({ id, ok: true, result }) + '\n';
        s.write(method === 'status' ? answer((runs) => reply({ runs }), (e) => JSON.stringify(e) + '\n', ++n) : reply(method === 'hello' ? { protocol: PROTOCOL_VERSION, pid: 1, version: '0' } : { ok: true }));
      }
    }));
    await new Promise<void>((r) => srv.listen(daemonSocket(), r));
    const feed = new DaemonFeed();
    feed.pin('r1');
    const stop = feed.watch(() => {});
    feeds.push(() => {
      stop();
      srv.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    await vi.waitFor(() => expect(feed.link).toBe('live'));
    return feed;
  }
  const at = (state: string, generation: number) => ({ ...run('r1', [gate()], { state }), generation });
  const update = (r: object) => ({ event: 'run_update', run_id: 'r1', snapshot: r });

  it('is not lost: the run has ended', async () => {
    const feed = await live((status, push) => status([at('running', 3)]) + push(update(at('ended', 3))));
    expect(feed.runs.get('r1')!.state).toBe('ended');
  });

  it('is not lost on a refresh or for a removed run either', async () => {
    const feed = await live((status, push, n) => status([at('running', 1)]) + (n === 1 ? push(update(at('running', 2))) : push({ event: 'run_removed', run_id: 'r1' })));
    expect((feed.runs.get('r1') as unknown as { generation: number }).generation).toBe(2);
    await feed.refresh();
    expect(feed.runs.has('r1')).toBe(false);
  });

  it('does not bring back what is older than the answer', async () => {
    const feed = await live((status, push) => push(update(at('running', 2))) + status([at('ended', 2)]));
    expect(feed.runs.get('r1')!.state).toBe('ended');
    const other = await live((status, push) => push(update(at('running', 2))) + status([at('running', 5)]));
    expect((other.runs.get('r1') as unknown as { generation: number }).generation).toBe(5);
  });
});

describe('read-only', () => {
  it('passes on four methods and refuses the rest before anything is sent', async () => {
    const call = vi.fn(async () => ({}));
    const link = readOnly({ call, onEvent() {}, onClose() {}, close() {} } as never);
    expect([...READ_ONLY_METHODS]).toEqual(['hello', 'status', 'subscribe', 'canvas_focus']);
    for (const m of READ_ONLY_METHODS) await link.call(m, {} as never);
    expect(call).toHaveBeenCalledTimes(4);
    const all = [...fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'src', 'schema', 'ipc.ts'), 'utf8').match(/export (?:interface|type) IpcMethods[^{]*\{([\s\S]*?)\n\}/)![1]!.matchAll(/^  (\w+): \{/gm)].map((m) => m[1]!);
    for (const m of ['gate_decide', 'recover', 'stop', 'pause', 'resume', 'start_run', 'canvas_focus_ack']) expect(all, 'as the daemon spells it').toContain(m);
    for (const m of all.filter((x) => !(READ_ONLY_METHODS as readonly string[]).includes(x)))
      await expect(link.call(m as never, {} as never)).rejects.toThrow('read-only');
    expect(call).toHaveBeenCalledTimes(4);
    expect(Object.isFrozen(link)).toBe(true);
    expect(Object.keys(link).sort()).toEqual(['call', 'close', 'onClose', 'onEvent']);
  });

  // UX.4a had no file that could decide. UX.4b adds exactly one, which only takes what a decision card sends
  // (test/unit/pluginCards.test.ts). The feed, the list and the methods still cannot.
  // UX.8 added two: canvasLink.ts only answers whether a step was selected, and control.ts only takes what the canvas
  // sends for a person's key (test/unit/canvasBlock.test.ts).
  it('four files connect to the daemon, and only the decider and the control of the canvas can change a run', () => {
    const may: Record<string, string[]> = { 'decider.ts': ['gate_decide'], 'control.ts': ['pause', 'resume', 'stop', 'recover'], 'canvasLink.ts': ['canvas_focus_ack'] };
    const dir = path.join(import.meta.dirname, '..', '..', 'src', 'plugin');
    const using = new Set<string>();
    for (const f of fs.readdirSync(dir)) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      // As an argument or in a list; as the name of a key's hint it goes nowhere.
      const named = new Set([...src.matchAll(/(?:\(|\[|, |=> )['"`](gate_decide|recover|pause|resume|stop|start_run|canvas_focus_ack)['"`]/g)].map((m) => m[1]));
      expect([...named], f).toEqual(may[f] ?? []);
      expect(src, f).not.toMatch(/startDaemonProcess/);
      if (/\b(IpcClient|connectDaemon|daemonSocket)\b/.test(src)) using.add(f);
      for (const m of src.matchAll(/connectDaemon\(([^)]*)\)/g)) expect(m[1], f).toBe('{ autostart: false }');
      if (/\bcardDecider\b/.test(src)) expect(['decider.ts', 'index.ts'], f).toContain(f);
      if (/\brunControl\b/.test(src)) expect(['control.ts', 'canvasBlock.ts'], f).toContain(f);
      expect(src, f).not.toContain('docs/discussion');
    }
    expect([...using].sort()).toEqual(['canvasBlock.ts', 'canvasLink.ts', 'control.ts', 'daemonFeed.ts', 'decider.ts']);
  });
});
