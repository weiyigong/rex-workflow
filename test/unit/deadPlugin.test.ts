/** The plugin goes away under a run: its Canvas block stays, empty, and the run gets a canvas in a terminal beside it, whatever it is doing. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BlockPresentationHost } from '../../src/engine/presentationHost.ts';
import { RunHost, createRun } from '../../src/engine/reconciler.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';
import { newRepo, until } from './helpers/engine.ts';

let tmp = '';
const hosts: RunHost[] = [];
beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-dead-')));
  vi.stubEnv('REX_WF_STATE_DIR', path.join(tmp, 'state'));
});
afterEach(() => hosts.splice(0).forEach((h) => h.dispose()));
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const wait = (dir: string) => `while [ ! -f ${dir}/go ]; do [ -d ${dir} ] || exit 9; sleep 0.05; done`;
/** What the run is doing when the plugin goes. */
const DOING = {
  working: (dir: string) => ({ nodes: [{ id: 'step', type: 'shell', cwd: 'repo', cmd: wait(dir) }], edges: [{ from: 'start.out', to: 'step' }, { from: 'step.ok', to: 'done' }] }),
  held: () => ({ nodes: [{ id: 'step', type: 'shell', cwd: 'repo', cmd: 'exit 3' }], edges: [{ from: 'start.out', to: 'step' }, { from: 'step.ok', to: 'done' }] }),
  deciding: () => ({ nodes: [{ id: 'step', type: 'gate', choices: [{ id: 'yes', label: 'Yes' }] }], edges: [{ from: 'start.out', to: 'step' }, { from: 'step.yes', to: 'done' }] }),
  finishing: (dir: string) => ({
    nodes: [{ id: 'report', type: 'report', template: 'done' }, { id: 'step', type: 'shell', cwd: 'repo', cmd: wait(dir) }],
    edges: [{ from: 'start.out', to: 'report' }, { from: 'report.out', to: 'step' }, { from: 'step.ok', to: 'done' }],
  }),
} as const;
const reached = {
  working: (h: RunHost) => h.core.node('step').phase === 'active',
  held: (h: RunHost) => h.core.state.holds.size > 0,
  deciding: (h: RunHost) => h.core.node('step').phase === 'active',
  finishing: (h: RunHost) => h.core.node('report').phase === 'done' && h.core.node('step').phase === 'active',
};

let n = 0;
async function runIn(doing: keyof typeof DOING, o: { canvases?: () => boolean } = {}) {
  const dir = path.join(tmp, `c${++n}`);
  const repo = newRepo(path.join(dir, 'repo'));
  const { nodes, edges } = DOING[doing](dir);
  const workflow = WorkflowSchema.parse({ version: 1, name: 'dead', nodes: [{ id: 'start', type: 'start' }, ...nodes, { id: 'done', type: 'end' }], edges });
  await createRun({ repo, runId: `dead-${n}`, workflow, agents: {}, source: null, input: '', params: {}, bindings: {}, worktreesRoot: path.join(dir, 'wt') });
  const blocks = new Map<string, string>();
  const made: string[] = [];
  let up = true;
  const make = (layout: unknown) => {
    const native = JSON.stringify(layout).includes('com.rexwf.canvas');
    if (native && !up) throw new Error('the plugin is not running');
    const id = `b${blocks.size + 1}`;
    blocks.set(id, native ? 'com.rexwf.canvas' : 'terminal');
    made.push(blocks.get(id)!);
    return id;
  };
  const rex = {
    server: undefined,
    serverStatus: async () => ({ api_revision: 69, plugins: [{ name: 'rex-wf', pid: 5, version: '0.3.2', creators: up ? ['com.rexwf'] : [], ...(up ? {} : { availability: { state: 'unavailable', message: 'crashed' } }) }] }),
    offers: async (f: string) => up && f === 'com.rexwf.canvas',
    createSession: async (_: string, w: { layout: unknown }) => ({ session_id: 's1', block_ids: [make(w.layout)] }),
    newWindow: async (_: string, w: { layout: unknown }) => ({ window_id: 'w2', block_ids: [make(w.layout)] }),
    listBlocks: async () => [...blocks].map(([block_id, flavor]) => ({ block_id, flavor })),
    blockExists: async (b: string) => blocks.has(b),
    closeBlock: async (b: string) => void blocks.delete(b),
    sessionExists: async () => true,
    sessionOf: async () => 's1',
    moveWindowFirst: async () => {},
    view: async () => ({ windows: [] }),
    process: async () => ({ foreground: { pid: 1, name: 'node' } }),
  } as any;
  const presentation = new BlockPresentationHost({ rex, reviveMs: 0 } as never);
  const h = RunHost.open(repo, `dead-${n}`, { rex, presentation, ...(o.canvases ? { hasCanvas: o.canvases } : {}) });
  hosts.push(h);
  await until(h, doing, () => reached[doing](h) && !!h.core.state.rexSession);
  expect(made).toEqual(['com.rexwf.canvas']);
  const passes = async (count = 3) => {
    for (let i = 0; i < count; i++) {
      (h as any).lastCanvasCheck = 0;
      await until(h, 'a pass', () => true);
      await h.kick();
      await until(h, 'a pass', () => true);
    }
  };
  return { h, made, blocks, passes, 
    /** Long enough ago that nobody goes by the last look, when it was well. */
    down: () => { up = false; (presentation as any).looked.clear(); },
    end: () => fs.writeFileSync(path.join(dir, 'go'), '') };
}
const STATES = ['working', 'held', 'deciding', 'finishing'] as const;

describe.each(STATES)('while the run is %s', (doing) => {
  it('it gets one terminal canvas, and the dead block is left to the user', async () => {
    const t = await runIn(doing);
    t.down();
    await t.passes();
    expect(t.made).toEqual(['com.rexwf.canvas', 'terminal']);
    expect([...t.blocks.keys()]).toEqual(['b1', 'b2']);
    expect(t.h.snapshot().canvas_block).toBe('b2');
  });

  it('it gets none while the plugin is well, or while the user has another canvas of it open', async () => {
    const well = await runIn(doing);
    await well.passes();
    const other = await runIn(doing, { canvases: () => true });
    other.down();
    await other.passes();
    expect([well.made, other.made]).toEqual([['com.rexwf.canvas'], ['com.rexwf.canvas']]);
  });
});

it.each([['working', 1], ['held', 1], ['deciding', 2], ['finishing', 2]] as const)('a canvas that the user closed while the run is %s: %i canvas(es) in all', async (doing, count) => {
  const t = await runIn(doing);
  t.blocks.clear();
  await t.passes();
  expect(t.made).toHaveLength(count);
});

it('a run that is over gets none', async () => {
  const t = await runIn('working');
  t.end();
  await until(t.h, 'the end', () => t.h.ended);
  t.down();
  await t.passes();
  expect(t.made).toEqual(['com.rexwf.canvas']);
});
