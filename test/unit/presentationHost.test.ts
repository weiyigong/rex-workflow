/** Where a run is shown: the terminal canvas always, and the Monitor block only on a healthy plugin. */
import { describe, expect, it, vi } from 'vitest';
import { BlockPresentationHost, type HostRexClient, type PresentedRun, TerminalPresentationHost, canvasLayout, pluginCapability } from '../../src/engine/presentationHost.ts';
import type { ServerStatus } from '../../src/engine/rexClient.ts';
import { attentionNode } from '../../src/schema/attention.ts';
import type { CanvasFocus, CanvasFocusResult, RunSnapshot } from '../../src/schema/ipc.ts';

const run: PresentedRun = { run_id: 'r1', repo: '/repo', session: 'session:s', canvas: 'block:canvas', bin: '/bin/rex-wf', path: '/tools' };
const healthy: ServerStatus = { api_revision: 69, plugins: [{ name: 'rex-wf', pid: 5, version: '0.1.0', creators: ['com.rexwf'] }] };
const place = { session: 's', tab: '1', pane: 'p' };

function fakeRex(over: Partial<Record<keyof HostRexClient, unknown>> = {}) {
  const calls: [string, ...unknown[]][] = [];
  const blocks = new Set(['block:canvas']);
  const answers: Record<string, unknown> = {
    server: null,
    createSession: () => ({ session_id: 'session:s', block_ids: ['block:canvas'] }),
    newWindow: () => (blocks.add('block:new'), { window_id: 'window:new', block_ids: ['block:new'] }),
    newBlockSplit: () => ({ block_ids: ['block:monitor'] }),
    moveWindowFirst: () => undefined,
    blockExists: (b: string) => blocks.has(b),
    closeBlock: (b: string) => void blocks.delete(b),
    process: () => ({ foreground: { name: 'node', pid: 9 } }),
    sendSubmit: () => undefined,
    sessionExists: () => true,
    sessionOf: () => 'session:from',
    view: () => ({ windows: [{ window_id: 'window:first' }] }),
    jump: (_from: string, to: string) => ({ status: blocks.has(to) ? 'focused' : 'closed' }),
    serverStatus: () => healthy,
    ...over,
  };
  const rex = Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, typeof v === 'function' ? async (...a: unknown[]) => (calls.push([k, ...a]), v(...a)) : v])) as unknown as HostRexClient;
  return { rex, calls, blocks, names: () => calls.map((c) => c[0]) };
}
const settle = () => new Promise((r) => setTimeout(r, 5));
const current = (...handled: string[]): CanvasFocusResult => ({ status: 'current', handled }) as CanvasFocusResult;
const stale = { status: 'stale', handled: [] } as unknown as CanvasFocusResult;
const gate = { node_id: 'gate', iter: 2, pending_gate: true };

describe('the terminal host', () => {
  it('opens a session with the canvas, which a shell keeps open', async () => {
    const f = fakeRex();
    expect(await new TerminalPresentationHost({ rex: f.rex }).open(run, { title: 'wf r1', key: 'k' })).toEqual({ session: 'session:s', canvas: 'block:canvas' });
    expect(f.calls).toEqual([['createSession', 'wf r1', { label: 'workflow', layout: canvasLayout(f.rex, run) }, 'k']]);
    expect(JSON.stringify(f.calls)).toContain('\\"$0\\" canvas --run');
  });

  it('finds the canvas, and takes it as there when Rex cannot say', async () => {
    expect(await new TerminalPresentationHost({ rex: fakeRex().rex }).find(run)).toBe('block:canvas');
    expect(await new TerminalPresentationHost({ rex: fakeRex({ blockExists: () => false }).rex }).find(run)).toBeNull();
    expect(await new TerminalPresentationHost({ rex: fakeRex({ blockExists: () => { throw new Error('down'); } }).rex }).find(run)).toBe('block:canvas');
    expect(await new TerminalPresentationHost({ rex: fakeRex().rex }).find({ ...run, canvas: null })).toBeNull();
  });

  it('focuses the exact step in the canvas that took it, its own one first', async () => {
    const f = fakeRex();
    f.blocks.add('block:other');
    const navigate = vi.fn(async (_: CanvasFocus) => current('block:other', 'block:canvas'));
    expect(await new TerminalPresentationHost({ rex: f.rex, navigate }).focus('block:me', run, gate)).toEqual({ status: 'focused', block_id: 'block:canvas', opened: false });
    expect(navigate.mock.calls).toEqual([[{ run_id: 'r1', ...gate }]]);
    expect(f.calls).toEqual([['jump', 'block:me', 'block:canvas']]);
  });

  it('does nothing at all for a stale step', async () => {
    const f = fakeRex();
    expect(await new TerminalPresentationHost({ rex: f.rex, navigate: async () => stale }).focus('block:me', run, gate)).toEqual({ status: 'stale' });
    expect(f.calls).toEqual([]);
  });

  it('says where the canvas is when no app can be sent there', async () => {
    const f = fakeRex({ jump: () => ({ status: 'manual', reason: 'no app', place }) });
    expect(await new TerminalPresentationHost({ rex: f.rex, navigate: async () => current('block:canvas') }).focus('block:me', run, gate))
      .toEqual({ status: 'manual', block_id: 'block:canvas', opened: false, reason: 'no app', place });
  });

  it('opens one canvas on the step when none shows the run, however often it is asked', async () => {
    const f = fakeRex();
    f.blocks.clear();
    const navigate = vi.fn(async (_: CanvasFocus) => (f.blocks.has('block:new') ? current('block:new') : current()));
    const host = new TerminalPresentationHost({ rex: f.rex, navigate });
    const both = await Promise.all([host.focus('block:me', run, gate), host.focus('block:me', run, gate)]);
    expect(both.map((r) => [r.status, 'opened' in r && r.opened])).toEqual([['focused', true], ['focused', false]]);
    const opened = f.calls.filter((c) => c[0] === 'newWindow');
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject(['newWindow', 'session:s', { focus: false }]);
    expect(JSON.stringify(opened[0])).toContain('"--node","gate","--iter","2","--pending-gate"');
  });

  it('closes the new canvas again when the step was decided meanwhile', async () => {
    const f = fakeRex();
    f.blocks.clear();
    const navigate = async (p: CanvasFocus) => (p.canvas_id ? stale : current());
    expect(await new TerminalPresentationHost({ rex: f.rex, navigate }).focus('block:me', run, gate)).toEqual({ status: 'stale' });
    expect(f.calls).toContainEqual(['closeBlock', 'block:new']);
    expect(f.names()).not.toContain('jump');
  });

  it('does not claim that a new canvas shows the step before the canvas says so', async () => {
    const f = fakeRex();
    f.blocks.clear();
    const host = new TerminalPresentationHost({ rex: f.rex, navigate: async () => current(), registerMs: 250 });
    await expect(host.focus('block:me', run, gate)).rejects.toThrow('did not show the step in time');
    expect(f.names()).not.toContain('jump');
    expect(f.blocks.size).toBe(0); // not one more with each try
  });

  it('opens it in the session of the caller when the run has none left', async () => {
    const f = fakeRex({ sessionExists: () => false });
    f.blocks.clear();
    const navigate = async (p: CanvasFocus) => (p.canvas_id ? current('block:new') : current());
    await new TerminalPresentationHost({ rex: f.rex, navigate }).focus('block:me', run, gate);
    expect(f.calls.find((c) => c[0] === 'newWindow')![1]).toBe('session:from');
  });

  it('restores a canvas that was closed, as the first tab', async () => {
    const f = fakeRex();
    f.blocks.clear();
    expect(await new TerminalPresentationHost({ rex: f.rex }).restore(run, { key: 'k2' })).toEqual({ session: 'session:s', canvas: 'block:new' });
    expect(f.calls.find((c) => c[0] === 'newWindow')).toMatchObject(['newWindow', 'session:s', { focus: false, idempotencyKey: 'k2' }]);
    expect(f.calls).toContainEqual(['moveWindowFirst', 'session:s', 'window:new', 'window:first']);
  });

  it('starts the canvas again only at an idle shell prompt', async () => {
    const shell = { process: () => ({ foreground: { name: 'zsh', pid: 9 } }) };
    const ps = (...rows: [number, number][]) => async () => new Map(rows.map(([pid, ppid]) => [pid, { pid, ppid } as never]));
    const typed = async (over: object, processes: () => Promise<any>) => {
      const f = fakeRex(over);
      expect(await new TerminalPresentationHost({ rex: f.rex, processes }).restore(run, { key: 'k' })).toBeNull();
      return f.calls.filter((c) => c[0] === 'sendSubmit').map((c) => c[2]);
    };
    expect(await typed(shell, ps([9, 1]))).toEqual(["'/bin/rex-wf' canvas --run r1"]);
    expect(await typed(shell, ps([9, 1], [10, 9]))).toEqual([]);
    expect(await typed(shell, async () => null)).toEqual([]);
    expect(await typed({}, ps([9, 1]))).toEqual([]);
  });

  it('closes its canvas', async () => {
    const f = fakeRex();
    await new TerminalPresentationHost({ rex: f.rex }).close(run);
    expect(f.calls).toContainEqual(['closeBlock', 'block:canvas']);
  });
});

describe('the block host', () => {
  it('opens what the terminal host opens, and a Monitor below it', async () => {
    const f = fakeRex();
    const host = new BlockPresentationHost({ rex: f.rex });
    expect(await host.probe()).toEqual({ ok: true, version: '0.1.0' });
    expect(await host.open(run, { title: 't', key: 'k' })).toEqual({ session: 'session:s', canvas: 'block:canvas' });
    await settle();
    expect(f.calls.filter((c) => c[0] === 'newBlockSplit')).toEqual([
      ['newBlockSplit', 'session:s', 'block:canvas', { block: { flavor: 'com.rexwf.monitor', label: 'rex-wf monitor', options: { run: 'r1' } } }, { direction: 'below', ratio: expect.any(Number), idempotencyKey: 'k:monitor' }],
    ]);
  });

  const broken: [string, () => unknown, RegExp][] = [
    ['Rex 1.0', () => ({ host_id: 'h' }), /no "rex-wf" plugin/],
    ['no plugin', () => ({ api_revision: 69, plugins: [] }), /no "rex-wf" plugin/],
    ['another revision', () => ({ ...healthy, api_revision: 70 }), /revision 70 was not tested/],
    ['a crashed plugin', () => ({ api_revision: 69, plugins: [{ name: 'rex-wf', creators: [], availability: { state: 'unavailable', message: 'the plugin crashed' } }] }), /crashed/],
    ['a plugin that said bye', () => ({ api_revision: 69, plugins: [{ name: 'rex-wf', availability: { state: 'unavailable' }, last_error: { message: 'gone', plugin_message: 'not my revision' } }] }), /not my revision/],
    ['no answer', () => { throw new Error('connection refused'); }, /connection refused/],
  ];
  it.each(broken)('leaves the terminal canvas alone in its place: %s', async (_name, serverStatus, why) => {
    const f = fakeRex({ serverStatus });
    const host = new BlockPresentationHost({ rex: f.rex });
    const can = await host.probe();
    expect(can.ok || can.why).toMatch(why);
    expect(await host.open(run, { title: 't', key: 'k' })).toEqual({ session: 'session:s', canvas: 'block:canvas' });
    await settle();
    expect(f.names()).not.toContain('newBlockSplit');
  });

  it('does not wait for a plugin that hangs, and only logs one that fails', async () => {
    const hang = new BlockPresentationHost({ rex: fakeRex({ newBlockSplit: () => new Promise(() => {}) }).rex });
    expect((await hang.open(run, { title: 't', key: 'k' })).canvas).toBe('block:canvas');
    const log = vi.fn();
    const fail = new BlockPresentationHost({ rex: fakeRex({ newBlockSplit: () => { throw new Error('no such flavor\nmore'); } }).rex, log });
    expect((await fail.open(run, { title: 't', key: 'k' })).canvas).toBe('block:canvas');
    await settle();
    expect(log.mock.calls).toEqual([['[r1] no Monitor block: no such flavor']]);
  });

  it('finds, focuses and restores through the terminal host', async () => {
    const f = fakeRex();
    const host = new BlockPresentationHost({ rex: f.rex, navigate: async () => current('block:canvas') });
    expect(await host.find(run)).toBe('block:canvas');
    expect(await host.focus('block:me', run, gate)).toMatchObject({ status: 'focused', block_id: 'block:canvas' });
    expect(await host.restore(run, { key: 'k' })).toBeNull();
  });

  it('closes the Monitor that it added with the canvas, and no other', async () => {
    const f = fakeRex();
    f.blocks.add('block:monitor').add('block:mine'); // `mine`: a Monitor that the user opened
    const host = new BlockPresentationHost({ rex: f.rex });
    await host.open(run, { title: 't', key: 'k' });
    await settle();
    await host.close(run);
    expect(f.calls.filter((c) => c[0] === 'closeBlock').map((c) => c[1])).toEqual(['block:monitor', 'block:canvas']);
    expect([...f.blocks]).toEqual(['block:mine']);
  });

  it('closes a Monitor that is ready only after the run was closed', async () => {
    let ready = (_: object) => {};
    const f = fakeRex({ newBlockSplit: () => new Promise((r) => (ready = r)) });
    const host = new BlockPresentationHost({ rex: f.rex });
    await host.open(run, { title: 't', key: 'k' });
    await settle();
    await host.close(run);
    ready({ block_ids: ['block:monitor'] });
    await settle();
    expect(f.calls).toContainEqual(['closeBlock', 'block:monitor']);
  });
});

it('no status is no capability', () => {
  expect(pluginCapability(null).ok).toBe(false);
});

it('any_state makes a step that needs nobody a valid target, but no other iteration of it', () => {
  const s = { state: 'running', nodes: [{ id: 'a', type: 'agent', status: 'working', iter: 2 }] } as unknown as RunSnapshot;
  expect(attentionNode(s, { node_id: 'a', iter: 2 })).toBeUndefined();
  expect(attentionNode(s, { node_id: 'a', iter: 2, any_state: true })?.id).toBe('a');
  expect(attentionNode(s, { node_id: 'a', iter: 1, any_state: true })).toBeUndefined();
  expect(attentionNode({ ...s, state: 'ended' }, { node_id: 'a', iter: 2, any_state: true })).toBeUndefined();
  // A decision stays strict: `pending_gate` wins.
  expect(attentionNode(s, { node_id: 'a', iter: 2, any_state: true, pending_gate: true })).toBeUndefined();
});
