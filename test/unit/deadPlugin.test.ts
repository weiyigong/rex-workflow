/**
 * The plugin goes away under a run: its Canvas block stays, empty, and the run gets a canvas in a terminal beside it, whatever
 * it is doing. The clock is the test's own; the steps of the run are real.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BlockPresentationHost } from '../../src/engine/presentationHost.ts';
import { RunHost, createRun } from '../../src/engine/reconciler.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';
import { events, newRepo, until } from './helpers/engine.ts';

let tmp = '';
const hosts: RunHost[] = [];
beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-dead-')));
  vi.stubEnv('REX_WF_STATE_DIR', path.join(tmp, 'state'));
});
beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }));
afterEach(() => {
  hosts.splice(0).forEach((h) => h.dispose());
  vi.useRealTimers();
});
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const NATIVE = 'com.rexwf.canvas';
const TERMINAL = 'com.superlogical.terminal.shell';
const wait = (file: string) => `while [ ! -f ${file} ]; do [ -d ${path.dirname(file)} ] || exit 9; sleep 0.05; done`;
const step = (id: string, cmd: string) => ({ id, type: 'shell', cwd: 'repo', cmd });
const gate = (id: string) => ({ id, type: 'gate', choices: [{ id: 'yes', label: 'Yes' }] });
const report = { id: 'report', type: 'report', template: 'done' };
/** Steps one after the other. `go` and `on` are files that end a step. */
const chain = (...nodes: { id: string; type: string }[]) => ({
  nodes, edges: [{ from: 'start.out', to: nodes[0]!.id }, ...nodes.map((n, i) => ({ from: `${n.id}.${n.type === 'shell' ? 'ok' : n.type === 'gate' ? 'yes' : 'out'}`, to: nodes[i + 1]?.id ?? 'done' }))],
});
/** What the run is doing when the plugin goes. */
const DOING = {
  working: (dir: string) => chain(step('step', wait(`${dir}/go`))),
  held: () => chain(step('step', 'exit 3')),
  deciding: () => chain(gate('step')),
  finishing: (dir: string) => chain(report, step('step', wait(`${dir}/go`))),
  'about to ask': (dir: string) => chain(step('step', wait(`${dir}/go`)), gate('ask')),
  'about to report': (dir: string) => chain(step('step', wait(`${dir}/go`)), report, step('after', wait(`${dir}/on`))),
} as const;
const reached = (h: RunHost, doing: keyof typeof DOING) => (doing === 'held' ? h.core.state.holds.size > 0 : h.core.node('step').phase === 'active');

/** What Rex says of the plugin. */
type Plugin = 'well' | 'crashed' | 'of before the upgrade' | 'no word';
let n = 0;
async function runIn(doing: keyof typeof DOING) {
  const dir = path.join(tmp, `c${++n}`);
  const repo = newRepo(path.join(dir, 'repo'));
  const { nodes, edges } = DOING[doing](dir);
  const workflow = WorkflowSchema.parse({ version: 1, name: 'dead', nodes: [{ id: 'start', type: 'start' }, ...nodes, { id: 'done', type: 'end' }], edges });
  await createRun({ repo, runId: `dead-${n}`, workflow, agents: {}, source: null, input: '', params: {}, bindings: {}, worktreesRoot: path.join(dir, 'wt') });
  const blocks = new Map<string, string>();
  const made: string[] = [];
  /** What Rex opened, by its key: it answers a second request for it with the same. */
  const windows = new Map<string, string>();
  const keys: string[] = [];
  const t = {
    plugin: 'well' as Plugin,
    /** Blocks in which a canvas is connected to the daemon. */
    connected: new Set<string>(),
    /** What a call of Rex does before it answers, or instead of that. */
    before: {} as Record<string, () => unknown>,
    after: {} as Record<string, () => unknown>,
  };
  const make = (layout: { block: { flavor?: string } }) => {
    const native = layout.block.flavor === NATIVE;
    if (native && t.plugin === 'crashed') throw new Error('the plugin is not running');
    const id = `b${made.length + 1}`;
    blocks.set(id, native ? NATIVE : TERMINAL);
    made.push(blocks.get(id)!);
    return id;
  };
  const status = () => (t.plugin === 'no word' ? null : { api_revision: 69, plugins: [{
    name: 'rex-wf', pid: 5, version: t.plugin === 'of before the upgrade' ? '0.3.1' : '0.3.2',
    ...(t.plugin === 'crashed' ? { creators: [], availability: { state: 'unavailable', message: 'crashed' } } : { creators: ['com.rexwf'] }),
  }] });
  const answers: Record<string, (...a: any[]) => unknown> = {
    serverStatus: status,
    offers: (f: string) => t.plugin !== 'crashed' && f === NATIVE,
    createSession: (_: string, w) => ({ session_id: 's1', block_ids: [make(w.layout)] }),
    newWindow: (_: string, w) => {
      keys.push(w.idempotencyKey);
      if (!windows.has(w.idempotencyKey)) windows.set(w.idempotencyKey, make(w.layout));
      return { window_id: 'w2', block_ids: [windows.get(w.idempotencyKey)!] };
    },
    listBlocks: () => [...blocks].map(([block_id, flavor]) => ({ block_id, flavor })),
    blockExists: (b: string) => blocks.has(b),
    closeBlock: (b: string) => void blocks.delete(b),
    sessionExists: () => true,
    sessionOf: () => 's1',
    moveWindowFirst: () => undefined,
    view: () => ({ windows: [] }),
    process: () => ({ foreground: { pid: 1, name: 'node' } }),
  };
  const rex = { server: undefined, ...Object.fromEntries(Object.entries(answers).map(([k, f]) => [k, async (...a: unknown[]) => {
    await t.before[k]?.();
    const r = f(...a);
    await t.after[k]?.();
    return r;
  }])) } as any;
  const h = RunHost.open(repo, `dead-${n}`, { rex, presentation: new BlockPresentationHost({ rex }), hasCanvas: (except) => [...t.connected].some((b) => b !== except && blocks.has(b)) });
  hosts.push(h);
  await until(h, doing, () => reached(h, doing) && !!h.core.state.rexSession);
  expect(made).toEqual([NATIVE]);
  const pass = async () => {
    await h.kick();
    await until(h, 'a pass', () => true);
  };
  return Object.assign(t, {
    h, made, blocks, keys, pass,
    /** The clock goes on, and the engine looks as often as it does. */
    async later(ms: number) {
      for (let left = ms; left > 0; left -= 1000) {
        vi.setSystemTime(Date.now() + Math.min(1000, left));
        await pass();
      }
    },
    touch: (file: string) => fs.writeFileSync(path.join(dir, file), ''),
    canvases: () => events(h).flatMap((e) => (e.t === 'rex_session' ? [e.canvas_block] : [])),
  });
}
const STATES = ['working', 'held', 'deciding', 'finishing'] as const;
/** Up to when the last good look counts, and then as long as a plugin may take to come back. */
const [CACHED, GRACE] = [10_000, 10_000];

describe.each(STATES)('while the run is %s', (doing) => {
  it.each(['crashed', 'of before the upgrade'] as const)('it gets one terminal canvas once the plugin has been gone for a while (%s), and the dead block is left to the user', async (plugin) => {
    const t = await runIn(doing);
    await t.later(3000);
    t.plugin = plugin;
    await t.later(GRACE - 1000);
    expect(t.made).toEqual([NATIVE]);
    await t.later(CACHED + 5000);
    expect(t.made).toEqual([NATIVE, TERMINAL]);
    expect([...t.blocks]).toEqual([['b1', NATIVE], ['b2', TERMINAL]]);
    expect(t.h.snapshot().canvas_block).toBe('b2');
    await t.later(60_000);
    expect([t.made.length, t.canvases()]).toEqual([2, ['b1', 'b2']]);
  });

  it('it gets none while the plugin is well, or while Rex does not say', async () => {
    const t = await runIn(doing);
    await t.later(30_000);
    t.plugin = 'no word';
    await t.later(60_000);
    expect(t.made).toEqual([NATIVE]);
  });

  it('it gets none for as long as the user has another canvas of it open, and one when that is closed', async () => {
    const t = await runIn(doing);
    t.blocks.set('mine', TERMINAL);
    t.connected.add('mine');
    t.plugin = 'crashed';
    await t.later(60_000);
    expect([t.made, t.canvases()]).toEqual([[NATIVE], ['b1']]);
    t.blocks.delete('mine');
    await t.later(4000);
    expect(t.made).toEqual([NATIVE, TERMINAL]);
  });
});

it.each([['about to ask', 'ask', 'active'], ['about to report', 'report', 'done']] as const)('a run that is %s when the plugin goes, and does so before the time is up, gets its one terminal no sooner', async (doing, node, phase) => {
  const t = await runIn(doing);
  await t.later(CACHED);
  t.plugin = 'crashed';
  await t.later(4000);
  t.touch('go');
  await until(t.h, node, () => t.h.core.node(node).phase === phase);
  await t.later(5000);
  expect(t.made).toEqual([NATIVE]);
  await t.later(9000);
  expect([t.made, t.canvases()]).toEqual([[NATIVE, TERMINAL], ['b1', 'b2']]);
  await t.later(30_000);
  expect(t.made).toHaveLength(2);
});

it('a run that ends before the time is up gets none', async () => {
  const t = await runIn('working');
  t.plugin = 'crashed';
  await t.later(CACHED + 5000);
  t.touch('go');
  await until(t.h, 'the end', () => t.h.ended);
  await t.later(30_000);
  expect(t.made).toEqual([NATIVE]);
});

it.each([['working', 1], ['held', 1], ['deciding', 2], ['finishing', 2]] as const)('a canvas that the user closed while the run is %s: %i canvas(es) in all', async (doing, count) => {
  const t = await runIn(doing);
  t.blocks.clear();
  await t.later(30_000);
  expect(t.made).toHaveLength(count);
});

describe('what happens while Rex is asked to open the terminal', () => {
  /** Stopped at `call`, with everything before it done. */
  async function heldAt(call: string, when: 'before' | 'after') {
    const t = await runIn('working');
    let reach = () => {};
    let release = () => {};
    const there = new Promise<void>((r) => (reach = r));
    const over = new Promise<void>((r) => (release = r));
    t.plugin = 'crashed';
    await t.later(CACHED + 5000);
    expect(t.made).toEqual([NATIVE]);
    t[when][call] = () => (reach(), over);
    vi.setSystemTime(Date.now() + GRACE);
    void t.h.kick();
    await there;
    return { t, go: async () => { delete t[when][call]; release(); await until(t.h, 'the rest', () => true); } };
  }
  const mine = (t: { blocks: Map<string, string>; connected: Set<string> }) => { t.blocks.set('mine', TERMINAL); t.connected.add('mine'); };

  it('the user opens a canvas before there is a window: none is opened', async () => {
    const { t, go } = await heldAt('sessionExists', 'before');
    mine(t);
    await go();
    await t.later(10_000);
    expect([t.made, t.canvases()]).toEqual([[NATIVE], ['b1']]);
  });

  it('the run is stopped before there is a window: none is opened', async () => {
    const { t, go } = await heldAt('sessionExists', 'before');
    await t.h.stop();
    await go();
    await t.later(10_000);
    expect([t.made, t.canvases()]).toEqual([[NATIVE], ['b1']]);
  });

  it('the plugin comes back before there is a window: none is opened', async () => {
    const { t, go } = await heldAt('sessionExists', 'before');
    t.plugin = 'well';
    vi.setSystemTime(Date.now() + 2000);
    await go();
    await t.later(10_000);
    expect(t.made).toEqual([NATIVE]);
  });

  it.each(['newWindow', 'view'])('the user opens a canvas while the window is made (%s): that one is closed again, and there is another once it is needed', async (call) => {
    const { t, go } = await heldAt(call, 'after');
    mine(t);
    await go();
    await t.later(10_000);
    expect([t.made, [...t.blocks.keys()], t.canvases()]).toEqual([[NATIVE, TERMINAL], ['b1', 'mine'], ['b1']]);
    t.blocks.delete('mine');
    await t.later(5000);
    expect([[...t.blocks.keys()], t.canvases()]).toEqual([['b1', 'b3'], ['b1', 'b3']]);
  });

  it.each(['newWindow', 'view'])('the run is stopped while the window is made (%s): it is closed again, and nothing is logged of it', async (call) => {
    const { t, go } = await heldAt(call, 'after');
    await t.h.stop();
    await go();
    await t.later(10_000);
    expect([[...t.blocks.keys()], t.canvases()]).toEqual([['b1'], ['b1']]);
    expect(events(t.h).at(-1)?.t).toBe('run_stopped');
  });

  it('the new canvas connects before Rex has answered: it is not taken for one of the user', async () => {
    const { t, go } = await heldAt('newWindow', 'after');
    t.connected.add('b2');
    await go();
    await t.later(10_000);
    expect([t.made, t.canvases()]).toEqual([[NATIVE, TERMINAL], ['b1', 'b2']]);
  });

  it('another pass meanwhile opens no second one', async () => {
    const { t, go } = await heldAt('newWindow', 'after');
    for (let i = 0; i < 5; i++) {
      vi.setSystemTime(Date.now() + 5000);
      await Promise.all([t.h.kick(), (t.h as any).ensureCanvas()]);
    }
    await go();
    await t.later(10_000);
    expect([t.made, t.keys.length]).toEqual([[NATIVE, TERMINAL], 1]);
  });

  it('the answer of Rex is lost, more than once: the next try gets the window that is there', async () => {
    const t = await runIn('working');
    let left = 3;
    t.after.newWindow = () => { if (left-- > 0) throw new Error('timed out'); };
    t.plugin = 'crashed';
    await t.later(CACHED + GRACE + 20_000);
    expect([t.made, t.canvases(), t.keys.length, new Set(t.keys).size]).toEqual([[NATIVE, TERMINAL], ['b1', 'b2'], 4, 1]);
  });
});
