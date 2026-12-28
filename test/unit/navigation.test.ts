import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasApp } from '../../src/canvas/app.ts';
import { type Key, type Mouse, Term } from '../../src/canvas/term.ts';
import { canvasReturnsFile, forgetReturns, readReturns, rememberReturn } from '../../src/engine/canvasReturn.ts';
import { type JumpResult, RexClient, RexError } from '../../src/engine/rexClient.ts';
import type { NodeView, RunSnapshot } from '../../src/schema/ipc.ts';

const CANVAS = 'block:canvas';
let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rex-wf-nav-'));
  vi.stubEnv('REX_WF_STATE_DIR', tmp);
  vi.stubEnv('REX_BLOCK', CANVAS);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const choices = [{ id: 'approved', label: 'Approve', key: 'y', note: 'none', landing: false }] as NodeView['choices'];
const NODES: Partial<NodeView>[] = [
  { id: 'live', type: 'agent', status: 'working', block_id: 'block:live', session_id: 'agent-resume-id', provider: 'codex' },
  { id: 'done', type: 'agent', status: 'done', block_id: 'block:done' },
  { id: 'gate', type: 'gate', status: 'waiting on you', choices },
  { id: 'shell', type: 'shell', status: 'pass' },
  { id: 'report', type: 'report', status: 'out' },
];
const snap = (nodes = NODES): RunSnapshot => ({
  run_id: 'r1', repo: '/repo', workflow: 'wf', state: 'running', detail: '', rex_session: null, canvas_block: null, started_at: null, workflow_changed: false,
  nodes: nodes.map((n) => ({ id: 'x', type: 'agent', status: 'working', iter: 1, label: n.id ?? 'x', ...n }) as NodeView),
  edges: [], holds: [], overrides: [], generation: 1,
}) as RunSnapshot;

const FOCUSED: JumpResult = { status: 'focused', origin: { session_id: 'session:here', window_id: 'window:c' } };
const settle = () => new Promise((r) => setImmediate(r));

function app(jump: () => Promise<JumpResult> = async () => FOCUSED, nodes = NODES) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const jumps: [string | null, string][] = [];
  const viewed: string[] = [];
  const a = new CanvasApp('r1') as any;
  a.inspectorOn = false; // as after `i`
  a.term = new Term({ isTTY: false, off() {}, pause() {} } as unknown as NodeJS.ReadStream, { write() {}, off() {} } as unknown as NodeJS.WriteStream);
  a.term.probeTheme = async () => ({});
  a.ipc = { call: async (method: string, params: Record<string, unknown>) => (calls.push({ method, params }), { ok: true }), close() {} };
  a.rex = {
    jump: async (from: string | null, to: string) => (jumps.push([from, to]), jump()),
    openBlocks: async () => new Set(['block:live', 'block:done']),
  };
  a.read = async (n: NodeView) => void viewed.push(n.id);
  a.scr.resize(140, 40);
  a.update(snap(nodes));
  const mouse = (x: number, y: number, o: Partial<Mouse> = {}) => a.onMouse({ x, y, button: 0, release: false, drag: false, wheel: 0, ...o } satisfies Mouse);
  /** A cell inside the node's box (Graph) or on its row (List). */
  const at = (id: string): [number, number] => {
    if (a.listView) return [6, a.listRect().y + a.listRows.findIndex((n: NodeView) => n.id === id)];
    const [b, area] = [a.seen.boxes.get(id), a.graphRect()];
    return [b.x - a.view.ox + area.x + Math.floor(b.w / 2), b.y - a.view.oy + area.y + Math.floor(b.h / 2)];
  };
  const click = async (id: string) => {
    const [x, y] = at(id);
    mouse(x, y);
    mouse(x, y, { release: true });
    await settle();
  };
  return { a, calls, jumps, viewed, mouse, at, click };
}

describe.each([false, true])('a click on the canvas (List view: %s)', (list) => {
  const open = (...o: Parameters<typeof app>) => {
    const t = app(...o);
    if (list) t.a.setListView(true);
    return t;
  };

  it('enters a live or finished agent pane by its block id and remembers the way back', async () => {
    const t = open();
    await t.click('live');
    expect(t.jumps).toEqual([[CANVAS, 'block:live']]);
    expect(readReturns()).toMatchObject([{ target: 'block:live', block_id: CANVAS, session_id: 'session:here', window_id: 'window:c', run_id: 'r1', selected_node: 'live' }]);
    await t.click('done');
    expect(t.jumps.at(-1)).toEqual([CANVAS, 'block:done']);
    expect(readReturns().map((r) => r.target)).toEqual(['block:done', 'block:live']);
  });

  it.each([[140, true], [140, false], [84, true]])('only selects a finished step in %i columns (Inspector: %s); Enter and `v` open its files', async (cols, inspector) => {
    const t = open();
    t.a.inspectorOn = inspector;
    t.a.scr.resize(cols, 40);
    t.a.render();
    for (const id of ['shell', 'report']) {
      await t.click(id);
      expect([t.a.view.selected, t.viewed, t.a.mode.kind]).toEqual([id, [], 'normal']);
      vi.setSystemTime(Date.now() + 1000);
    }
    await t.a.onKey({ kind: 'char', ch: 'v', ctrl: false, alt: false });
    expect(t.viewed).toEqual(['report']);
    if (cols === 140 && inspector) return; // there Enter goes into the Inspector
    await t.a.onKey({ kind: 'key', name: 'enter', shift: false });
    expect(t.viewed).toEqual(['report', 'report']);
  });

  it('opens the card of a gate and never decides, however often it is clicked', async () => {
    const t = open();
    await t.click('gate');
    const { card } = t.a.mode;
    expect(card.model).toMatchObject({ node: 'gate', iter: 1 });
    for (let i = 0; i < 3; i++) await t.click('gate');
    for (let x = 0; x < 140; x += 5) {
      t.mouse(x, 39);
      t.mouse(x, 39, { release: true });
    }
    await settle();
    expect(t.a.mode.card).toBe(card);
    expect(card.model.phase.kind).toBe('choosing');
    expect(t.calls).toEqual([]);
  });

  it('acts on the release only, once for a double click, and only for the primary button', async () => {
    const t = open();
    const [x, y] = t.at('live');
    t.mouse(x, y);
    await settle();
    expect(t.jumps).toEqual([]);
    t.mouse(x, y, { release: true });
    await t.click('live');
    expect(t.jumps).toHaveLength(1);
    t.mouse(...t.at('done'), { button: 2 });
    t.mouse(...t.at('done'), { button: 2, release: true });
    await settle();
    expect(t.jumps).toHaveLength(1);
  });

  it.each<[string, (t: ReturnType<typeof app>, x: number, y: number) => unknown]>([
    ['a drag', (t, x, y) => t.mouse(x + 1, y, { drag: true })],
    ['a scroll', (t, x, y) => t.mouse(x, y, { wheel: 1 })],
    ['losing focus', (t) => t.a.onFocus(false)],
    ['a key press', (t) => t.a.onKey({ kind: 'key', name: 'esc', shift: false } satisfies Key)],
  ])('is cancelled by %s', async (_what, interrupt) => {
    const t = open();
    const [x, y] = t.at('live');
    t.mouse(x, y);
    await interrupt(t, x, y);
    t.mouse(x, y, { release: true });
    await settle();
    expect(t.jumps).toEqual([]);
    await t.click('live');
    expect(t.jumps).toHaveLength(1);
  });

  it('does not act when the node moved to another iteration or pane under the pointer', async () => {
    for (const change of [{ iter: 2 }, { block_id: 'block:other' }]) {
      const t = open();
      const [x, y] = t.at('live');
      t.mouse(x, y);
      t.a.update(snap(NODES.map((n) => (n.id === 'live' ? { ...n, ...change } : n))));
      t.mouse(x, y, { release: true });
      await settle();
      expect(t.jumps).toEqual([]);
      expect(t.a.message.text).toMatch(/live changed while you clicked/);
    }
  });

  it('ignores the header, the footer and anything under an open box', async () => {
    const t = open();
    t.a.view.selected = null;
    for (const y of [0, 1, 37, 38, 39]) {
      t.mouse(30, y);
      t.mouse(30, y, { release: true });
    }
    t.a.mode = { kind: 'help' };
    await t.click('live');
    expect(t.a.view.selected).toBeNull();
    expect(t.jumps).toEqual([]);
  });

  it('marks agents whose pane is open with ↗', async () => {
    const t = open();
    expect(t.a.scr.dump()).not.toContain('↗');
    await t.a.refreshPanes();
    // The graph says it of the step it is about, the list of every one.
    if (list) return expect(t.a.scr.dump().split('↗')).toHaveLength(3);
    expect(t.a.scr.dump()).not.toContain('↗'); // the gate
    for (const id of ['live', 'done']) {
      t.a.select(id);
      t.a.render();
      expect(t.a.scr.dump().split('\n').at(-2)).toMatch(new RegExp(`${id} .*↗`));
    }
  });
});

describe('entering an agent pane', () => {
  it('Enter does exactly what a click does', async () => {
    const t = app();
    t.a.view.selected = 'live';
    await t.a.onKey({ kind: 'key', name: 'enter', shift: false });
    expect(t.jumps).toEqual([[CANVAS, 'block:live']]);
  });

  it('offers output or recovery when the pane is closed', async () => {
    const t = app(async () => ({ status: 'closed' }));
    await t.click('done');
    expect(t.a.view.selected).toBe('done');
    expect(t.a.message.text).toMatch(/pane is closed · v view output · r recover/);
    expect(readReturns()).toEqual([]);
  });

  it('says where the pane is when the app cannot be switched', async () => {
    const t = app(async () => ({ status: 'manual', reason: 'Remote Control is off', place: { session: 'work', tab: '2: review', pane: 'codex' } }));
    await t.click('live');
    const text = t.a.scr.dump();
    for (const s of ['live is in another Rex session', 'work', '2: review', 'codex', 'Remote Control is off']) expect(text).toContain(s);
    expect(readReturns()).toEqual([]);
  });

  it('keeps the selection while the user is away, then lets it move again', async () => {
    const t = app(undefined, NODES.map((n) => (n.id === 'gate' ? { ...n, status: 'not reached' } : n)));
    await t.click('live');
    t.a.lastInputAt = 0;
    t.a.update(snap());
    expect(t.a.maybeFollow()).toBe(false);
    expect(t.a.view.selected).toBe('live');
    await t.a.onFocus(true); // back
    t.a.lastInputAt = 0;
    expect(t.a.maybeFollow()).toBe(true);
    expect(t.a.current()).toBe('gate');
  });

  it('forgets the way back when the canvas closes', () => {
    const entry = { session_id: 's', window_id: null, run_id: 'r1', selected_node: 'live', at: '' };
    rememberReturn({ ...entry, target: 'block:live', block_id: CANVAS });
    rememberReturn({ ...entry, target: 'block:x', block_id: 'block:other-canvas' });
    app().a.quit();
    expect(readReturns().map((r) => r.block_id)).toEqual(['block:other-canvas']);
    forgetReturns('block:other-canvas');
    expect(JSON.parse(fs.readFileSync(canvasReturnsFile(), 'utf8'))).toEqual({ version: 1, returns: [] });
  });
});

describe('RexClient.jump', () => {
  const APP = 'client:mac';
  /** A server with the canvas in session A and agent panes in A and B; every focus change is logged. */
  function client(o: { owner?: string | null; apps?: string[]; refuse?: string } = {}) {
    const rex = new RexClient({ bin: '/nonexistent/rex', server: 'unix:///nonexistent' });
    const did: string[] = [];
    const home: Record<string, string> = { [CANVAS]: 'session:A', 'block:near': 'session:A', 'block:far': 'session:B' };
    rex.run = async (args, input) => {
      const params = input ? JSON.parse(input) : {};
      if (args[0] === 'focus') return did.push(`focus ${args.at(-1)}`), '';
      if (args[0] === '-C') {
        if (o.refuse) throw new RexError(args, `Error: ${o.refuse}\n`);
        return did.push(`select ${args[1]} ${args.slice(4).join(' ')}`), '';
      }
      if (args[0] === 'client') return JSON.stringify({ clients: [...(o.apps ?? [APP]).map((client_id) => ({ client_id, info: { kind: 'app' } })), { client_id: 'client:cli', info: { kind: 'cli' } }] });
      if (args[0] === 'block') {
        if (!home[args[3]!]) throw new RexError(args, 'Error: block not found');
        return JSON.stringify({ owner: o.owner === undefined ? APP : o.owner });
      }
      const method = args.find((x) => /^(target|session)\./.test(x));
      if (method === 'target.resolve') return JSON.stringify({ results: params.queries.map((query: string) => (home[query] ? { query, status: 'resolved', target: { session_id: home[query] } } : { query, status: 'not_found' })) });
      if (method === 'session.list_blocks') return JSON.stringify({ blocks: Object.keys(home).filter((b) => home[b] === params.session_id).map((block_id) => ({ block_id, label: `label of ${block_id}`, placement: 'placed', window_id: `window:${block_id}` })) });
      if (method === 'session.list') return JSON.stringify({ sessions: [{ session_id: 'session:B', label: 'work' }] });
      if (method === 'session.view') return JSON.stringify({ windows: [{ window_id: 'window:first' }, { window_id: 'window:block:far', label: 'review' }] });
      throw new Error(`unexpected: ${args.join(' ')}`);
    };
    return { rex, did };
  }

  it('uses a server-side focus in the same session, whatever app is attached', async () => {
    const { rex, did } = client({ apps: [], owner: null });
    expect(await rex.jump(CANVAS, 'block:near')).toEqual({ status: 'focused', origin: { session_id: 'session:A', window_id: `window:${CANVAS}` } });
    expect(did).toEqual(['focus block:near']);
  });

  it('switches the app that owns the canvas pane, then focuses, for a foreign session', async () => {
    const { rex, did } = client({ apps: ['client:phone', APP] });
    expect((await rex.jump(CANVAS, 'block:far')).status).toBe('focused');
    expect(did).toEqual([`select ${APP} session_id=session:B window_id=window:block:far`, 'focus block:far']);
  });

  it.each<[string, Parameters<typeof client>[0], RegExp]>([
    ['Remote Control is off', { refuse: 'Remote Control is off' }, /Remote Control is off/],
    ['two apps are attached and none owns the canvas', { owner: null, apps: [APP, 'client:phone'] }, /cannot tell which Rex app/],
    ['no app is attached', { owner: null, apps: [] }, /cannot tell which Rex app/],
    ['the owner is not an attached app', { owner: 'client:cli' }, /cannot tell which Rex app/],
  ])('changes no focus and names the place when %s', async (_why, o, reason) => {
    const { rex, did } = client(o);
    expect(await rex.jump(CANVAS, 'block:far')).toEqual({ status: 'manual', reason: expect.stringMatching(reason), place: { session: 'work', tab: '2: review', pane: 'label of block:far' } });
    expect(did).toEqual([]);
  });

  it('reports a closed pane', async () => {
    const { rex, did } = client();
    expect(await rex.jump(CANVAS, 'block:gone')).toEqual({ status: 'closed' });
    expect(did).toEqual([]);
  });

  it('asks about all panes in one call', async () => {
    expect(await client().rex.openBlocks(['block:near', 'block:gone'])).toEqual(new Set(['block:near']));
  });
});
