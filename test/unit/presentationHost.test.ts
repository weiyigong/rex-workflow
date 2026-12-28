/** Where a run is shown: in a canvas block of a healthy plugin that has one, else in a terminal. */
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
    offers: () => false,
    listBlocks: () => [{ block_id: 'block:canvas', flavor: 'com.superlogical.terminal.shell' }],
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

const native = (options: object) => ({ block: { flavor: 'com.rexwf.canvas', label: 'rex-wf canvas', options } });
/** A Rex whose plugin has the canvas. `refuse`: what it says when it is to make one. */
function withCanvas(over: Parameters<typeof fakeRex>[0] = {}, refuse: string | null = null) {
  const isNative = (layout: unknown) => JSON.stringify(layout).includes('com.rexwf.canvas');
  const f = fakeRex({
    offers: (flavor: string) => flavor === 'com.rexwf.canvas',
    createSession: (_: string, w: { layout: unknown }) => {
      if (refuse && isNative(w.layout)) throw new Error(refuse);
      return { session_id: 'session:s', block_ids: ['block:canvas'] };
    },
    newWindow: (_: string, w: { layout: unknown }) => {
      if (refuse && isNative(w.layout)) throw new Error(refuse);
      const id = isNative(w.layout) ? 'block:native' : 'block:new';
      f.blocks.add(id);
      return { window_id: 'window:new', block_ids: [id] };
    },
    ...over,
  });
  return f;
}
const layouts = (f: ReturnType<typeof fakeRex>, call = 'newWindow') => f.calls.filter((c) => c[0] === call).map((c) => (c[2] as { layout: unknown }).layout);

describe('the block host', () => {
  it('opens a run in a canvas block, and nothing beside it', async () => {
    const f = withCanvas();
    const host = new BlockPresentationHost({ rex: f.rex });
    expect(await host.probe()).toEqual({ ok: true, version: '0.1.0' });
    expect(await host.open(run, { title: 't', key: 'k' })).toEqual({ session: 'session:s', canvas: 'block:canvas' });
    expect(f.calls.filter((c) => c[0] === 'createSession')).toEqual([['createSession', 't', { label: 'workflow', layout: native({ run: 'r1' }) }, 'k']]);
    expect(f.names()).toEqual(['serverStatus', 'serverStatus', 'offers', 'createSession']);
  });

  const broken: [string, () => unknown, RegExp][] = [
    ['Rex 1.0', () => ({ host_id: 'h' }), /no "rex-wf" plugin/],
    ['no plugin', () => ({ api_revision: 69, plugins: [] }), /no "rex-wf" plugin/],
    ['another revision', () => ({ ...healthy, api_revision: 70 }), /revision 70 was not tested/],
    ['a crashed plugin', () => ({ api_revision: 69, plugins: [{ name: 'rex-wf', creators: [], availability: { state: 'unavailable', message: 'the plugin crashed' } }] }), /crashed/],
    ['a plugin that said bye', () => ({ api_revision: 69, plugins: [{ name: 'rex-wf', availability: { state: 'unavailable' }, last_error: { message: 'gone', plugin_message: 'not my revision' } }] }), /not my revision/],
    ['no answer', () => { throw new Error('connection refused'); }, /connection refused/],
  ];
  it.each(broken)('is the terminal host in everything: %s', async (_name, serverStatus, why) => {
    const f = withCanvas({ serverStatus });
    const host = new BlockPresentationHost({ rex: f.rex, navigate: async (p) => (p.canvas_id ? current('block:new') : current()) });
    const can = await host.probe();
    expect(can.ok || can.why).toMatch(why);
    expect(await host.open(run, { title: 't', key: 'k' })).toEqual({ session: 'session:s', canvas: 'block:canvas' });
    expect(layouts(f, 'createSession')).toEqual([canvasLayout(f.rex, run)]);
    f.blocks.clear();
    expect(await host.restore(run, { key: 'k2' })).toEqual({ session: 'session:s', canvas: 'block:new' });
    expect(await host.focus('block:me', run, gate)).toMatchObject({ status: 'focused', block_id: 'block:new', opened: true });
    expect(layouts(f)).toEqual([canvasLayout(f.rex, run), canvasLayout(f.rex, run, gate)]);
  });

  it.each([['has none', () => false], ['cannot be asked', () => { throw new Error('timed out'); }]])('is the terminal host where a healthy but older plugin %s', async (_n, offers) => {
    const f = withCanvas({ serverStatus: () => ({ ...healthy, plugins: [{ ...healthy.plugins![0]!, version: '0.2.0' }] }), offers });
    const host = new BlockPresentationHost({ rex: f.rex });
    expect(await host.probe()).toEqual({ ok: true, version: '0.2.0' });
    await host.open(run, { title: 't', key: 'k' });
    expect(f.calls).toContainEqual(['offers', 'com.rexwf.canvas']);
    expect(layouts(f, 'createSession')).toEqual([canvasLayout(f.rex, run)]);
  });

  it.each(['serverStatus', 'offers'])('does not wait for a Rex that never answers (%s)', async (what) => {
    vi.useFakeTimers();
    try {
      const f = withCanvas({ [what]: () => new Promise(() => {}) });
      const open = new BlockPresentationHost({ rex: f.rex }).open(run, { title: 't', key: 'k' });
      await vi.advanceTimersByTimeAsync(2500);
      expect(await open).toEqual({ session: 'session:s', canvas: 'block:canvas' });
      expect(layouts(f, 'createSession')).toEqual([canvasLayout(f.rex, run)]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks again each time: a plugin that was restarted has the canvas from then on', async () => {
    let has = false;
    const f = withCanvas({ offers: () => has });
    const host = new BlockPresentationHost({ rex: f.rex });
    await host.open(run, { title: 't', key: 'k' });
    has = true;
    await host.open(run, { title: 't', key: 'k2' });
    expect(layouts(f, 'createSession')).toEqual([canvasLayout(f.rex, run), native({ run: 'r1' })]);
  });

  it('opens a terminal, with the same key, when Rex cannot make the block', async () => {
    const f = withCanvas({}, 'creating "com.rexwf.canvas": it hangs\nmore');
    const log = vi.fn();
    const host = new BlockPresentationHost({ rex: f.rex, log, navigate: async (p) => (p.canvas_id ? current('block:new') : current()) });
    expect(await host.open(run, { title: 't', key: 'k' })).toEqual({ session: 'session:s', canvas: 'block:canvas' });
    expect(f.calls.filter((c) => c[0] === 'createSession').map((c) => c[3])).toEqual(['k', 'k']);
    expect(layouts(f, 'createSession')).toEqual([native({ run: 'r1' }), canvasLayout(f.rex, run)]);
    f.blocks.clear();
    expect(await host.restore(run, { key: 'k2' })).toEqual({ session: 'session:s', canvas: 'block:new' });
    f.blocks.clear();
    expect(await host.focus('block:me', run, gate)).toMatchObject({ status: 'focused', block_id: 'block:new', opened: true });
    expect(log.mock.calls).toEqual(Array(3).fill(['[r1] no canvas block, so a terminal: creating "com.rexwf.canvas": it hangs']));
  });

  it('says so when a terminal cannot be opened either', async () => {
    const f = withCanvas({ createSession: () => { throw new Error('Rex is gone'); } });
    await expect(new BlockPresentationHost({ rex: f.rex }).open(run, { title: 't', key: 'k' })).rejects.toThrow('Rex is gone');
  });

  it('focuses a canvas that is open, in a block or in a terminal, and opens none', async () => {
    const f = withCanvas();
    f.blocks.add('block:other');
    const host = new BlockPresentationHost({ rex: f.rex, navigate: async () => current('block:other', 'block:canvas') });
    expect(await host.find(run)).toBe('block:canvas');
    expect(await host.focus('block:me', run, gate)).toEqual({ status: 'focused', block_id: 'block:canvas', opened: false });
    expect(f.names()).toEqual(['blockExists', 'jump']);
  });

  it('opens a canvas block on the step when no canvas shows the run, and goes there once it does', async () => {
    const f = withCanvas();
    f.blocks.clear();
    let asked = 0;
    const navigate = vi.fn(async (p: CanvasFocus) => (p.canvas_id && ++asked > 1 ? current('block:native') : current()));
    const host = new BlockPresentationHost({ rex: f.rex, navigate });
    expect(await host.focus('block:me', run, gate)).toEqual({ status: 'focused', block_id: 'block:native', opened: true });
    expect(layouts(f)).toEqual([native({ run: 'r1', node: 'gate', iter: 2, pending_gate: true })]);
    expect(navigate.mock.calls.at(-1)).toEqual([{ run_id: 'r1', canvas_id: 'block:native', ...gate }]);
    expect(f.calls.at(-1)).toEqual(['jump', 'block:me', 'block:native']);
  });

  it('closes the new block again when the step was decided meanwhile, and opens no terminal for it', async () => {
    const f = withCanvas();
    f.blocks.clear();
    const host = new BlockPresentationHost({ rex: f.rex, navigate: async (p) => (p.canvas_id ? stale : current()) });
    expect(await host.focus('block:me', run, gate)).toEqual({ status: 'stale' });
    expect(f.calls.filter((c) => c[0] === 'closeBlock')).toEqual([['closeBlock', 'block:native']]);
    expect(layouts(f)).toHaveLength(1);
    expect(f.names()).not.toContain('jump');
  });

  it('closes a block that never says that it shows the step, and opens a terminal', async () => {
    const f = withCanvas();
    f.blocks.clear();
    const host = new BlockPresentationHost({ rex: f.rex, registerMs: 50, navigate: async (p) => (p.canvas_id === 'block:new' ? current('block:new') : current()) });
    expect(await host.focus('block:me', run, gate)).toMatchObject({ status: 'focused', block_id: 'block:new', opened: true });
    expect([...f.blocks]).toEqual(['block:new']);
  });

  it('brings back a canvas that was closed as a block, in the first tab', async () => {
    const f = withCanvas();
    f.blocks.clear();
    expect(await new BlockPresentationHost({ rex: f.rex }).restore(run, { key: 'k2' })).toEqual({ session: 'session:s', canvas: 'block:native' });
    expect(f.calls.find((c) => c[0] === 'newWindow')).toEqual(['newWindow', 'session:s', { label: 'workflow', layout: native({ run: 'r1' }), focus: false, idempotencyKey: 'k2' }]);
    expect(f.calls).toContainEqual(['moveWindowFirst', 'session:s', 'window:new', 'window:first']);
  });

  it('never types into a canvas block, whatever Rex says that runs in it', async () => {
    const processes = async () => new Map([[9, { pid: 9, ppid: 1 } as never]]);
    const process = () => ({ foreground: { name: 'zsh', pid: 9 } });
    const typed = async (blocks: unknown) => {
      const f = withCanvas({ process, listBlocks: typeof blocks === 'function' ? blocks : () => blocks });
      expect(await new BlockPresentationHost({ rex: f.rex, processes }).restore(run, { key: 'k' })).toBeNull();
      return f.calls.filter((c) => c[0] === 'sendSubmit').length;
    };
    expect(await typed([{ block_id: 'block:canvas', flavor: 'com.rexwf.canvas' }])).toBe(0);
    expect(await typed([])).toBe(0);
    expect(await typed(() => { throw new Error('timed out'); })).toBe(0);
    expect(await typed([{ block_id: 'block:canvas', flavor: 'com.superlogical.terminal.shell' }])).toBe(1);
    expect(await typed([{ block_id: 'block:canvas' }])).toBe(1); // Rex 1.0
  });

  it('closes its canvas, whatever it is', async () => {
    const f = withCanvas();
    f.blocks.add('block:mine');
    await new BlockPresentationHost({ rex: f.rex }).close(run);
    expect([...f.blocks]).toEqual(['block:mine']);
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
