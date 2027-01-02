/** `com.rexwf.canvas`: the canvas of the terminal in a Rex block, as a person, a script, the daemon and Rex see it. */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cardDecider } from '../../src/plugin/decider.ts';
import { CANVAS_METHODS, type CanvasDaemon, CanvasLink } from '../../src/plugin/canvasLink.ts';
import { readCanvasPreferences, readOptions } from '../../src/plugin/canvasBlock.ts';
import { runControl } from '../../src/plugin/control.ts';
import { only } from '../../src/plugin/daemonFeed.ts';
import { writeNotifyPrefs } from '../../src/engine/notify.ts';
import { readReturns } from '../../src/engine/canvasReturn.ts';
import { daemonSocket, stateId } from '../../src/engine/paths.ts';
import type { ViewerAnswer } from '../../src/engine/rexClient.ts';
import { type CanvasFocusEvent, type IpcEvent, type NodeView, PROTOCOL_VERSION, type RunSnapshot, targetOf } from '../../src/schema/ipc.ts';
import { SHA, decision, needs } from './helpers/decision.ts';
import { type BlockSetup, run, settle, setupBlocks } from './helpers/plugin.ts';

let repo: string;
const inRun = (f: string) => path.join(repo, '.rex-wf', 'runs', 'r1', f);
const put = (f: string, text = 'text\n') => {
  fs.mkdirSync(path.dirname(inRun(f)), { recursive: true });
  fs.writeFileSync(inRun(f), text);
  return inRun(f);
};
beforeEach(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-canvasblock-')));
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-28T10:00:00Z') });
  vi.stubEnv('REX_WF_STATE_DIR', path.join(repo, 'state'));
  vi.stubEnv('REX_BLOCK', 'block:of-the-process'); // the plugin is in no pane: nothing may go by this
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  fs.rmSync(repo, { recursive: true, force: true });
});
/** The user takes their time. */
const later = () => void vi.setSystemTime(Date.now() + 2500);

const started_at = '2026-12-28T09:59:00.000Z';
const CODER: Partial<NodeView> = { id: 'coder', type: 'agent', label: 'Coder', status: 'working', iter: 2, provider: 'claude', block_id: 'block:coder', started_at };
/** What the terminal's own tests decide on, in this repository. */
const landing = (gate: Partial<NodeView> = {}): RunSnapshot => ({ ...decision({ gate: { artifact: put('nodes/land_gate/iter-1/gate.md', '# Gate\n\nIntegration: `abc`\n'), artifacts: [inRun('nodes/land_gate/iter-1/gate.md')], ...gate } }), repo });
const working = (nodes: Partial<NodeView>[] = [CODER], over: Partial<RunSnapshot> = {}) => run('r1', nodes, { repo, workflow: 'wf', ...over });

/** A Rex with a file viewer, which does nothing else. `answer`: what the viewer says to the next file. */
function viewerRex(o: { offers?: boolean; answer?: () => ViewerAnswer; wait?: Promise<void> } = {}) {
  const calls: string[] = [];
  const open = new Set<string>(['block:coder']);
  /** Of blocks that are no viewers. */
  const flavors: Record<string, string> = {};
  let made = 0;
  return {
    calls, open, flavors,
    offers: async () => o.offers ?? true,
    openBlocks: async (ids: string[]) => new Set(ids.filter((b) => open.has(b))),
    blockExists: async (b: string) => open.has(b),
    newFileViewer: async (beside: string) => { calls.push(`new ${beside}`); await o.wait; const id = `block:v${++made}`; open.add(id); return id; },
    viewerOpen: async (id: string, items: { name: string }[], index: number): Promise<ViewerAnswer> => { calls.push(`open ${id} ${items[index]!.name}`); return open.has(id) ? (o.answer?.() ?? { status: 'ok' }) : { status: 'closed' }; },
    viewerReload: async (): Promise<ViewerAnswer> => ({ status: 'ok' }),
    closeBlock: async (id: string) => { calls.push(`close ${id}`); open.delete(id); },
    jump: async (from: string, to: string) => { calls.push(`jump ${from} ${to}`); return { status: 'focused', origin: { session_id: 'session:s', window_id: null } }; },
    sessionOf: async () => 'session:s',
    listBlocks: async () => [{ block_id: 'b', window_id: 'window:w' }, ...[...open].map((block_id) => ({ block_id, window_id: 'window:w', flavor: flavors[block_id] ?? (block_id === 'block:coder' ? 'com.superlogical.terminal.shell' : 'com.superlogical.viewer.file') }))],
    newFloating: async (_s: string, _w: string, spec: { argv: string[] }) => void calls.push(`floating ${JSON.stringify(spec.argv)}`),
  };
}

/** The daemon as the canvas's own connection has it. */
function links() {
  const calls: { method: string; params: any }[] = [];
  const conns: { push(e: IpcEvent): void; drop(): void; closed: boolean }[] = [];
  const t = {
    calls, conns, refuse: false,
    join: async (): Promise<CanvasDaemon> => {
      const events: ((e: IpcEvent) => void)[] = [];
      const closers: (() => void)[] = [];
      const conn = { closed: false, push: (e: IpcEvent) => events.forEach((fn) => fn(e)), drop: () => { if (!conn.closed) { conn.closed = true; closers.forEach((fn) => fn()); } } };
      if (t.refuse) throw new Error('connect ENOENT');
      conns.push(conn);
      return only({ call: (async (method: string, params: unknown) => (calls.push({ method, params }), { ok: true })) as never, onEvent: (fn) => void events.push(fn), onClose: (fn) => void closers.push(fn), close: () => conn.drop() }, CANVAS_METHODS);
    },
    /** The daemon asks the canvas for a step. Its answer. */
    focus: async (snapshot: RunSnapshot | null, target: object, canvas_id = 'b'): Promise<boolean | undefined> => {
      const request_id = calls.length + 1000;
      conns.at(-1)!.push({ event: 'canvas_focus', request_id, run_id: 'r1', canvas_id, snapshot, ...target } as CanvasFocusEvent);
      await settle();
      return calls.find((c) => c.method === 'canvas_focus_ack' && c.params.request_id === request_id)?.params.selected;
    },
  };
  return t;
}

async function canvas(runs: RunSnapshot[], o: BlockSetup & { options?: object; size?: [number, number] } = {}) {
  const link = links();
  const rex = viewerRex();
  const t = await setupBlocks(runs, { rex, join: link.join, ...o });
  const b = await t.open('b', 'canvas', o.options ?? { run: 'r1' }, ...(o.size ?? [140, 40]));
  await settle();
  const app = () => b.block.app as any;
  /** A key as a person at Rex presses it, bound as by default. */
  const key = async (k: string) => {
    later();
    const names: Record<string, string> = { '\r': 'enter', '\x1b[B': 'down', '\x1b[A': 'up' };
    const bound = (BOUND as Record<string, string>)[names[k] ?? k];
    await b.press(k, bound ? [{ method: bound }] : []);
  };
  const keys = async (...all: string[]) => { for (const k of all) await key(k); };
  const actions = (type: string) => t.rex.sent.filter((m) => m.action?.type === type).map((m) => m.action.payload);
  const saved = (): any => b.block.save();
  return { ...t, b, app, key, keys, link, rexCalls: rex.calls, openBlocks: rex.open, saved, wire: t.rex, events: (name: string) => actions('event').filter((e) => e.name === name).map((e) => e.payload), footer: () => b.lines().at(-1)! };
}
const ESC = '\x1b[27u';
const BOUND = { enter: 'open_selected', o: 'open_selected', d: 'decide_selected', c: 'focus_selected', e: 'edit_selected', f: 'toggle_filter', r: 'refresh', '?': 'toggle_help', j: 'select_next', k: 'select_previous', down: 'select_next', up: 'select_previous', L: 'toggle_view', a: 'toggle_routes', i: 'toggle_inspector', v: 'view_files' };

describe('the canvas in a block', () => {
  it('is the canvas of the terminal: graph, Inspector and keys', async () => {
    const t = await canvas([working()]);
    expect(t.b.lines()[0]).toMatch(/wf · r1 · running.*● live/);
    expect(t.b.screen()).toContain('Coder');
    expect(t.b.lines()[1]).toContain('┬'); // the Inspector's own line
    expect(t.footer()).toMatch(/a routes · i hide inspector · L list · \? help/);
    expect(t.footer()).not.toMatch(/quit/);
  });

  it('draws in full on every terminal it is given, and on every size', async () => {
    const t = await canvas([working()]);
    const again = await t.attach('b', 140, 40);
    expect(again.stream).not.toBe(t.b.stream);
    expect(again.stream.text()).toContain('Coder');
    expect(again.stream.text()).toContain('\x1b[?1049h');
    const before = again.stream.text().length;
    const body = Buffer.alloc(16);
    [120, 30, 9, 18].forEach((n, i) => body.writeUInt32BE(n, i * 4));
    again.stream.frame(2, body);
    await settle();
    expect(again.stream.text().slice(before)).toContain('Coder');
    expect(again.lines()).toHaveLength(30);
    await again.press('L', [{ method: 'toggle_view' }]);
    expect((await again.list()).view).toBe('list'); // the new terminal has the keyboard
  });

  it('never takes more room than one block may have', async () => {
    const t = await canvas([working()], { size: [4_000_000_000, 4_000_000_000] });
    const size = () => [t.app().scr.cols, t.app().scr.rows];
    expect(size()).toEqual([512, 128]);
    const body = Buffer.alloc(16);
    for (const [cols, rows, want] of [[0, 0, [1, 1]], [1, 0xffffffff, [1, 256]], [100, 30, [100, 30]]] as const) {
      [cols, rows, 9, 18].forEach((n, i) => body.writeUInt32BE(n, i * 4));
      t.b.stream.frame(2, body);
      await settle();
      expect(size()).toEqual(want);
    }
    await t.b.type('\x1b[48;9999;9999;1;1t'); // the terminal's own report
    expect(size()).toEqual([512, 128]);
  });

  it('writes no status record, and takes the colours that the terminal has', async () => {
    const t = await canvas([landing(), working([{ ...CODER, id: 'x', status: 'needs you' }], { run_id: 'r2' })]);
    t.daemon.push({ ...landing(), state: 'ended', detail: 'completed' });
    await settle();
    expect(t.b.stream.text()).not.toContain('\x1b]7501');
    expect(t.b.stream.text()).toContain('\x1b]11;?');
    const dark = t.app().p.fg;
    await t.b.type('\x1b[?997;2n'); // light, while it is on
    await t.b.type('\x1b]10;rgb:2626/2525/2222\x07\x1b]11;rgb:fafa/f9f9/f5f5\x07\x1b[?62c');
    await t.b.type('\x1b]10;rgb:2626/2525/2222\x07\x1b]11;rgb:fafa/f9f9/f5f5\x07\x1b[?62c');
    expect(t.app().theme.dark).toBe(false);
    expect(t.app().p.fg).not.toBe(dark);
  });

  it('stays when q or Ctrl-C is pressed: the pane is closed by Rex', async () => {
    const t = await canvas([working()]);
    await t.keys('q');
    await t.b.type('\x03');
    expect(t.app().closed).toBe(false);
    expect(t.b.lines()[0]).toContain('● live');
    await t.keys('?');
    expect(t.b.screen()).toMatch(/close the pane +the run keeps going/);
    expect(t.b.screen()).not.toContain('quit the canvas');
  });

  it('runs nothing while no terminal is open, and still answers', async () => {
    const t = await canvas([working()]);
    expect(t.app().beats.length).toBeGreaterThan(0);
    t.b.stream.sock.destroy();
    await settle();
    expect([t.app().beats, t.app().nextFrame, t.app().shown]).toEqual([[], null, false]);
    t.daemon.push(landing());
    await settle();
    expect((await t.b.list()).steps.map((s: any) => s.node_id)).toContain('land_gate');
    expect(await t.link.focus(landing(), { node_id: 'land_gate', iter: 1, pending_gate: true })).toBe(true);
    const again = await t.attach('b', 140, 40);
    expect(again.screen()).toContain('Approve');
  });

  it('leaves nothing behind when it closes', async () => {
    const t = await canvas([working()]);
    const { timers } = { timers: t.app().beats.length };
    expect(timers).toBeGreaterThan(0);
    await t.wire.request({ type: 'block.close', block_id: 'b' });
    await settle();
    expect(t.app().beats).toEqual([]);
    expect(t.link.conns.every((c) => c.closed)).toBe(true);
    expect(t.daemon.conns.every((c) => c.closed)).toBe(true); // the last block
    expect((t.feed as any).pins.size).toBe(0);
    expect(t.b.stream.text()).toContain('\x1b[?1049l');
    const sent = t.wire.sent.length;
    t.app().render();
    expect(t.wire.sent.length).toBe(sent);
  });

  it('a bug in it takes down neither the plugin nor the block', async () => {
    const log = vi.fn();
    const t = await canvas([working()]);
    t.app().host.fault = log;
    const drawInfo = vi.spyOn(t.app(), 'drawInfo').mockImplementation(() => { throw new Error('a bug'); });
    t.daemon.push(working([{ ...CODER, label: 'Other' }]));
    await settle();
    expect(log).toHaveBeenCalled();
    expect(t.wire.exits).toEqual([]);
    drawInfo.mockRestore();
    t.daemon.push(working([{ ...CODER, label: 'Better' }]));
    await settle();
    expect(t.b.screen()).toContain('Better');
  });

  it('takes no image along to another terminal, nor leaves one under what is over the graph', async () => {
    const t = await canvas([working()]);
    const { app } = t;
    await vi.waitFor(() => expect(app().pixels.layer).not.toBeNull(), { timeout: 3000 }); // the terminal was asked
    await t.keys('g');
    expect(t.b.screen()).toContain('pixel tier unavailable');
    app().pixels.supported = true;
    await t.keys('g');
    expect(app().pixels.on).toBe(true);
    const since = (n: number) => t.b.stream.text().slice(n);
    expect(since(0)).toMatch(/\x1b_Ga=t/);
    let at = t.b.stream.text().length;
    await t.keys('?');
    expect(since(at)).toMatch(/\x1b_Ga=d/);
    await t.keys('x');
    at = t.b.stream.text().length;
    await t.wire.request({ type: 'block.close', block_id: 'b' });
    expect(since(at)).toMatch(/\x1b_Ga=d,d=I/);
  });
});

describe('the run it shows', () => {
  it('comes pushed, in one read, however much happens', async () => {
    const t = await canvas([working()]);
    for (const status of ['needs you', 'working', 'done']) {
      t.daemon.push(working([{ ...CODER, status }]));
      await settle();
      expect((await t.b.list()).steps[0].status).toBe(status);
    }
    expect(t.daemon.asked('status')).toBe(1);
  });

  it('is the active one when none is named, that of its own session first', async () => {
    const old = { ...working(), rex_session: 'session:s', started_at: '2026-12-01T00:00:00Z' };
    const other = run('r2', [CODER], { rex_session: 'session:other', started_at: '2026-12-02T00:00:00Z' });
    const t = await canvas([other, old], { options: {} });
    expect((await t.b.list()).run.run_id).toBe('r1');
    expect(t.saved().run).toBe('r1');
    const u = await canvas([other, { ...old, rex_session: 'session:x' }], { options: {} });
    expect((await u.b.list()).run.run_id).toBe('r2');
    u.daemon.push({ ...other, state: 'ended', detail: 'completed' }); // it stays with it
    await settle();
    expect((await u.b.list()).run).toMatchObject({ run_id: 'r2', state: 'ended' });
  });

  it('is waited for: no run, no such run, no daemon', async () => {
    const none = await canvas([], { options: {} });
    expect(none.b.screen()).toContain('No run is active. This canvas shows the next one that starts.');
    expect(await none.b.list()).toMatchObject({ link: 'live', run: null, steps: [], selected: null, viewer: null });
    await none.keys('p', 'S', 'd', 'v', '\r', 'L');
    expect(none.b.screen()).toContain('No run is active');
    none.daemon.push(working());
    await settle();
    expect(none.b.lines()[0]).toContain('r1');

    const no = await canvas([working()], { options: { run: 'gone' } });
    expect(no.b.screen()).toContain('There is no run gone.');
    expect(no.daemon.asked('status')).toBe(2);
    no.daemon.push(run('other', [CODER]));
    await settle();
    expect(no.daemon.asked('status')).toBe(2); // not with every change
    expect(no.b.screen()).toContain('There is no run gone.');
  });

  it.each([['none is named', undefined, 'Canvas'], ['a run is named', { run: 'r1' }, 'Canvas · r1']])('without one its header is that of the other blocks, and says how current it is, where %s', async (_what, options, title) => {
    const t = await setupBlocks([], { rex: viewerRex() });
    t.daemon.up = false;
    const head = (b: { lines(): string[] }, link: string) => {
      expect(b.lines()[0]!.trim().replace(/ {2,}/, '|')).toBe(`${title}|${link}`);
      expect(b.lines()[0]).toMatch(/^ \S.*\S$/); // to the right end
    };
    const b = await t.open('b', 'canvas', options, 58, 12);
    await vi.waitFor(() => expect(t.feed.link).toBe('offline'));
    head(b, '○ offline');
    expect(b.lines()[1]).toBe('─'.repeat(58));
    expect(b.lines()[2]).toMatch(/^ {2}The rex-wf daemon is not running\. It starts with/);
    // As low as the lists have none, the line under the header is for what there is to say.
    const low = await t.open('low', 'canvas', options, 58, 9);
    head(low, '○ offline');
    expect(low.lines()[1]).toContain('  The rex-wf daemon is not running.');

    t.feed.link = 'connecting';
    b.block.update();
    head(b, '… connecting');
    expect(b.lines()[2]).toContain('Connecting to the rex-wf daemon…');

    t.daemon.up = true;
    await vi.waitFor(() => expect(t.feed.link).toBe('live'));
    await settle();
    head(b, '● live');
    expect(b.lines()[2]).toContain(options ? 'There is no run r1.' : 'No run is active.');

    // It was there, so there is a time at which it was.
    t.daemon.up = false;
    t.daemon.conns.at(-1)!.drop();
    await vi.waitFor(() => expect(t.feed.link).toBe('offline'));
    const time = new Date(t.feed.seenAt!).toTimeString().slice(0, 5);
    head(b, `○ offline · ${time}`);
    expect(b.lines()[2]).toContain('The rex-wf daemon stopped.');
    const narrow = await t.open('narrow', 'canvas', options, 24, 12);
    expect(narrow.lines()[0]).toMatch(/^ Canvas.* ○ offline$/);
  });

  it('says that the daemon is gone, starts none, and goes on when it is back', async () => {
    const t = await canvas([working()]);
    t.daemon.up = false;
    t.daemon.conns.at(-1)!.drop();
    await settle();
    expect(t.b.lines()[0]).toContain('○ offline');
    expect(t.link.conns.at(-1)!.closed).toBe(true);
    expect(await t.b.call('focus_node', { node: 'coder', any_state: true })).toMatchObject({ status: 'stale' });
    expect(await t.b.call('decide_selected')).toMatchObject({ status: 'refused' });
    t.daemon.up = true;
    t.daemon.runs = [working([{ ...CODER, label: 'After' }])];
    await vi.waitFor(() => expect(t.b.lines()[0]).toContain('● live'));
    expect(t.b.screen()).toContain('After');
    await settle();
    expect(t.link.calls.filter((c) => c.method === 'subscribe')).toHaveLength(2);
  });

  it.each([false, true])('stands still from when the daemon was last heard, wherever it shows how long something takes (as a list: %s)', async (asList) => {
    const wait: Partial<NodeView> = { id: 'ci', type: 'wait', label: 'CI', status: 'waiting', provider: null, started_at, wait: { signal: 'ci.done', deadline: '2026-12-28T11:00:00.000Z', command: 'rex-wf signal', data: [] } as never };
    const nodes: Partial<NodeView>[] = [CODER, wait, { id: 'ok', type: 'gate', label: 'OK?', status: 'waiting on you', provider: null, started_at }];
    const t = await canvas([working(nodes)]);
    if (asList) await t.b.call('toggle_view');
    /** With each step in use, as each has times of its own beside it. */
    const all = async () => {
      const seen = [];
      for (const n of nodes) {
        await t.b.call('focus_node', { node: n.id, any_state: true });
        t.app().select(n.id);
        t.app().mode = { kind: 'normal' };
        t.app().message = null;
        t.app().render();
        seen.push(t.b.screen());
      }
      return seen;
    };
    const live = await all();
    expect(live[0]).toContain('1m00s');
    t.daemon.up = false;
    t.daemon.conns.at(-1)!.drop();
    await vi.waitFor(() => expect(t.feed.link).toBe('offline'));
    expect(t.b.lines()[0]).toContain(`○ offline · ${new Date(t.feed.seenAt!).toTimeString().slice(0, 5)}   0/`);
    const still = await all();
    vi.setSystemTime(Date.now() + 10 * 60_000);
    expect(await all()).toEqual(still);
    const same = (s: string) => s.split('\n').slice(1).join('\n').replace(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/g, '●');
    expect(still.map(same)).toEqual(live.map(same));
    expect(still.join()).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);
    // What the user is told goes away as ever.
    t.app().flash('told');
    expect(t.footer()).toContain('told');
    vi.setSystemTime(Date.now() + 7000);
    await vi.waitFor(() => expect(t.footer()).not.toContain('told'), 3000);
    expect(t.app().nextFrame).toBeNull();

    t.daemon.up = true;
    await vi.waitFor(() => expect(t.b.lines()[0]).toContain('● live'));
    const [coder] = await all();
    expect(coder).toMatch(/ 11m\d\ds /);
    expect(coder).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);
  });

  it('is there again without showing as news what happened meanwhile', async () => {
    const t = await canvas([working([{ ...CODER, status: 'quiet' }, { id: 'ok', type: 'gate', label: 'OK?', status: 'not reached', provider: null }])]);
    t.daemon.up = false;
    t.daemon.conns.at(-1)!.drop();
    await vi.waitFor(() => expect(t.feed.link).toBe('offline'));
    t.daemon.runs = [working([{ ...CODER, status: 'quiet' }, { id: 'ok', type: 'gate', label: 'OK?', status: 'waiting on you', provider: null, started_at }])];
    t.daemon.up = true;
    await vi.waitFor(() => expect(t.b.lines()[0]).toContain('● live'));
    expect(t.b.screen()).toContain('⚠ you');
    expect(t.app().nextFrame).toBeNull();
    t.daemon.push(working([CODER]));
    await settle();
    expect(t.app().nextFrame).not.toBeNull();
  });

  it('on a narrow pane its header has no room for that time', async () => {
    const t = await canvas([working([CODER], { run_id: 'r1' })], { size: [40, 20] });
    t.daemon.up = false;
    t.daemon.conns.at(-1)!.drop();
    await vi.waitFor(() => expect(t.feed.link).toBe('offline'));
    expect(t.b.lines()[0]).toMatch(/^ wf · r1.* ○ offline {3}0\/1 main path$/);
  });

  it('can be deleted: then nothing in it can be decided', async () => {
    const t = await canvas([landing()]);
    await t.keys('d');
    t.daemon.remove('r1');
    await vi.waitFor(() => expect(t.b.screen()).toContain('run r1 is gone'));
    expect(t.app().card().model.phase.kind).toBe('stale');
  });

  it('is refused with options that mean nothing, before there is a block', async () => {
    const t = await setupBlocks([]);
    for (const options of [{ bogus: 1 }, { run: 5 }, { run: '' }, { iter: 2 }, { node: 'a', iter: 0 }, { node: 'a', iter: 1.5 }, { node: 'a', pending_gate: 'yes' }, { repo: '/repo' }, { run: 'r'.repeat(513) }, { run: 'r', repo: '/r'.repeat(300) }, { run: 'r', node: 'n'.repeat(513) }]) {
      expect((await t.rex.create('x', 'canvas', options)).error, JSON.stringify(options)).toMatchObject({ code: 'bad_request' });
    }
    expect(readOptions({ run: 'r', node: 'n', iter: 2, pending_gate: true, any_state: false })).toEqual({ run: 'r', repo: null, target: { node_id: 'n', iter: 2, pending_gate: true } });
  });
});

describe('canvas_focus', () => {
  it('has the block as an open canvas of its run, on a connection that can say yes or no and nothing else', async () => {
    const t = await canvas([working()]);
    expect(t.link.calls).toEqual([{ method: 'subscribe', params: { run_id: 'r1', canvas_id: 'b' } }]);
    const d = await t.link.join();
    expect(CANVAS_METHODS).toEqual(['hello', 'status', 'subscribe', 'canvas_focus', 'canvas_focus_ack']);
    for (const m of ['gate_decide', 'pause', 'resume', 'stop', 'recover', 'start_run', 'node_done', 'shutdown']) await expect((d.call as any)(m, {})).rejects.toThrow('not allowed');
    expect(Object.keys(d).sort()).toEqual(['call', 'close', 'onClose', 'onEvent']);
  });

  it('opens exactly this decision, guarded: a key that was meant for something else decides nothing', async () => {
    const submit = vi.fn();
    const plan = (iter: number) => working([CODER, { id: 'plan', type: 'gate', label: 'Plan gate', status: 'waiting on you', iter, choices: [{ id: 'approve', label: 'Approve', note: 'none', landing: false }], started_at }]);
    const t = await canvas([plan(2)], { submit });
    expect(await t.link.focus(plan(2), { node_id: 'plan', iter: 2, pending_gate: true })).toBe(true);
    expect((await t.b.list())).toMatchObject({ selected: 'r1/plan@2', deciding: 'r1/plan@2' });
    for (const k of ['1', '1', '\r']) {
      await t.key(k);
      expect(submit).not.toHaveBeenCalled();
    }
    expect(t.b.screen()).toContain('Press Enter again to continue');
  });

  it('refuses a step that has moved on, and puts no other one in its place', async () => {
    const t = await canvas([landing()]);
    expect(await t.link.focus(landing(), { node_id: 'land_gate', iter: 2, pending_gate: true })).toBe(false);
    expect(await t.link.focus(landing(), { node_id: 'coder', iter: 2 })).toBe(false);
    expect(await t.link.focus(landing({ status: 'approved' }), { node_id: 'land_gate', iter: 1, pending_gate: true })).toBe(false);
    expect(await t.b.list()).toMatchObject({ selected: null, deciding: null });
    expect(await t.link.focus(landing(), { node_id: 'land_gate', iter: 1 }, 'other')).toBeUndefined(); // not this canvas
  });

  it('begins on the step of its options, once, and not again when Rex brings it back', async () => {
    const options = { run: 'r1', node: 'land_gate', iter: 1, pending_gate: true };
    const t = await canvas([landing()], { options });
    expect((await t.b.list()).deciding).toBe('r1/land_gate@1');
    await t.keys(ESC);
    t.daemon.push(landing());
    await settle();
    expect((await t.b.list()).deciding).toBeNull();
    fs.writeFileSync(path.join(t.wire.dir, 'state.json'), JSON.stringify(t.saved()));
    await t.wire.request({ type: 'block.restore', session_id: 'session:s', block_id: 'b', creator: 'com.rexwf', flavor: 'canvas', options, dir: t.wire.dir });
    const again = await t.attach('b', 140, 40);
    expect((await again.list())).toMatchObject({ deciding: null, selected: 'r1/land_gate@1' });
    const late = await canvas([landing()], { options: { ...options, iter: 3 } });
    expect(await late.b.list()).toMatchObject({ deciding: null, selected: null });
    expect(late.b.screen()).toContain('Stale target');
  });

  it('comes back by itself when its connection is lost, slower each time, and never after it was closed', async () => {
    const l = links();
    const link = new CanvasLink({ run_id: 'r1', canvas_id: 'b', focus: () => true, connect: l.join, retryMs: 10, retryMaxMs: 40 });
    link.follow(true);
    link.follow(true);
    await settle();
    expect(l.conns).toHaveLength(1);
    l.refuse = true;
    l.conns[0]!.drop();
    await new Promise((r) => setTimeout(r, 30));
    l.refuse = false;
    await vi.waitFor(() => expect(l.conns).toHaveLength(2));
    link.close();
    expect(l.conns[1]!.closed).toBe(true);
    await new Promise((r) => setTimeout(r, 60));
    expect(l.conns).toHaveLength(2);
  });

  it('connects to the real daemon when nothing else is given, as in the plugin', async () => {
    const dir = path.join(repo, 'state');
    fs.mkdirSync(dir, { recursive: true });
    const asked: string[] = [];
    const server = net.createServer((sock) => {
      sock.on('error', () => {});
      sock.on('data', (data) => {
        for (const line of String(data).split('\n').filter(Boolean)) {
          const m = JSON.parse(line);
          asked.push(m.method);
          sock.write(`${JSON.stringify({ id: m.id, ok: true, result: { ok: true, protocol: PROTOCOL_VERSION } })}\n`);
        }
      });
    });
    await new Promise<void>((r) => server.listen(daemonSocket(), r));
    const link = new CanvasLink({ run_id: 'r1', canvas_id: 'b', focus: () => true, connect: undefined });
    try {
      link.follow(true);
      await vi.waitFor(() => expect(asked).toContain('subscribe'));
    } finally {
      link.close();
      server.close();
    }
  });

  it('hears of a step only after what the feed was sent before', async () => {
    const order: string[] = [];
    const l = links();
    const link = new CanvasLink({ run_id: 'r1', canvas_id: 'b', focus: () => (order.push('focus'), true), connect: l.join });
    link.follow(true);
    await settle();
    const done = l.focus(null, { node_id: 'x', iter: 1 });
    order.push('feed');
    await done;
    link.close();
    expect(order).toEqual(['feed', 'focus']);
  });
});

describe('what is saved', () => {
  it('is how it looks, with each change, and nothing else', async () => {
    const t = await canvas([landing(), working([CODER], { run_id: 'r2' })]);
    expect(t.saved()).toEqual({ run: 'r1', repo, listView: false, allRoutes: false, inspectorOn: true, selected: null, viewerBlockId: null });
    expect(t.b.checkpoints()).toBe(1);
    for (const [k, want] of [['a', { allRoutes: true }], ['L', { listView: true }], ['i', { inspectorOn: false }]] as const) {
      const before = t.b.checkpoints();
      await t.keys(k);
      expect(t.saved()).toMatchObject(want);
      expect(t.b.checkpoints()).toBe(before + 1);
    }
    await t.b.call('select', { key: 'r1/coder@2' });
    expect(t.saved().selected).toBe('coder');
    expect(t.events('selection_changed')).toEqual([{ key: 'r1/coder@2' }]);
    const before = t.b.checkpoints();
    t.daemon.push(landing({ detail: 'x' }));
    await settle();
    expect(t.b.checkpoints()).toBe(before); // that a run goes on is nothing to save
  });

  it('never has a draft, a decision, what a run does or where an agent is', async () => {
    const t = await canvas([working([{ ...CODER, status: 'needs you', session_id: 'agent-session-1' }, { ...landing().nodes.at(-1)!, status: 'waiting on you' }])]);
    await t.keys('d', '3', '\r');
    for (const c of 'my secret words') await t.b.press(c);
    expect(t.b.screen()).toContain('my secret words');
    const all = JSON.stringify(t.saved());
    expect(Object.keys(t.saved()).sort()).toEqual(['allRoutes', 'inspectorOn', 'listView', 'repo', 'run', 'selected', 'viewerBlockId']);
    for (const no of ['secret', 'retry', 'approved', 'needs you', 'waiting', 'block:coder', 'agent-session', 'choices']) expect(all).not.toContain(no);
    expect(JSON.stringify(await t.b.list())).not.toContain('secret');
  });

  it('is read with care', () => {
    expect(readCanvasPreferences('x')).toEqual({ run: null, repo: null, selected: null, viewerBlockId: null });
    expect(readCanvasPreferences({ listView: 'yes', allRoutes: true, selected: 5, run: 'r'.repeat(600), repo: ['/repo'], viewerBlockId: '--help', draft: 'x' })).toEqual({ allRoutes: true, run: null, repo: null, selected: null, viewerBlockId: null });
  });

  it('brings a canvas back as it was, with the run that it had found', async () => {
    const saved = { run: 'r1', repo, listView: true, allRoutes: true, inspectorOn: false, selected: 'coder', viewerBlockId: null };
    const t = await setupBlocks([working(), run('r9', [CODER], { started_at: '2027-01-01T00:00:00Z' })], { rex: viewerRex() });
    fs.writeFileSync(path.join(t.rex.dir, 'state.json'), JSON.stringify(saved));
    const restore = (dir: string) => t.rex.request({ type: 'block.restore', session_id: 'session:s', block_id: 'b', creator: 'com.rexwf', flavor: 'canvas', options: {}, dir });
    await restore(t.rex.dir);
    const b = await t.attach('b', 140, 40);
    expect(await b.list()).toMatchObject({ run: { run_id: 'r1' }, view: 'list', all_routes: true, inspector: { on: false }, selected: 'r1/coder@2' });
    expect(b.block.save()).toEqual(saved);
    // One that is not there any more is not waited for: nobody had named it.
    fs.writeFileSync(path.join(t.rex.dir, 'state.json'), JSON.stringify({ ...saved, run: 'deleted' }));
    await restore(t.rex.dir);
    await vi.waitFor(async () => expect((await b.list()).run?.run_id).toBe('r9'));
  });
});

describe('files', () => {
  const step = () => ({ ...CODER, status: 'done', block_id: null, finished_at: started_at, artifact: put('nodes/coder/iter-2/output.md'), artifacts: [put('nodes/coder/iter-2/diff.patch')] });

  it('open in one viewer beside the block, whose id is saved', async () => {
    const t = await canvas([working([step()])]);
    await t.b.call('select', { key: 'coder' });
    await t.keys('v');
    expect(t.rexCalls).toEqual(['new b', 'open block:v1 output.md']);
    expect(t.saved().viewerBlockId).toBe('block:v1');
    const n = t.b.checkpoints();
    expect(await t.b.call('open_file', { file: 'diff.patch' })).toEqual({ status: 'opening', key: 'r1/coder@2' });
    await settle();
    expect(t.rexCalls.at(-1)).toBe('open block:v1 diff.patch');
    expect(t.b.checkpoints()).toBe(n);
    expect(await t.b.list()).toMatchObject({ viewer: { block_id: 'block:v1', file: inRun('nodes/coder/iter-2/diff.patch'), refused: null }, last: { status: 'shown' }, opening: null });
    expect(t.events('opened')).toEqual([{ status: 'shown', message: 'diff.patch of Coder' }]);
  });

  /** The plugin was restarted: the block comes back with what was saved. */
  async function restored(o: { gone?: boolean } = {}) {
    const rex = viewerRex();
    if (!o.gone) rex.open.add('block:kept');
    const t = await setupBlocks([working([step()])], { rex });
    fs.writeFileSync(path.join(t.rex.dir, 'state.json'), JSON.stringify({ run: 'r1', selected: 'coder', viewerBlockId: 'block:kept' }));
    await t.rex.request({ type: 'block.restore', session_id: 'session:s', block_id: 'b', creator: 'com.rexwf', flavor: 'canvas', options: { run: 'r1' }, dir: t.rex.dir });
    const b = await t.attach('b', 140, 40);
    await settle();
    return { ...t, b, calls: rex.calls };
  }

  it('open in the same viewer after a restart', async () => {
    const t = await restored();
    expect((await t.b.list()).viewer).toEqual({ block_id: 'block:kept', file: null, behind: false, refused: null });
    await t.b.call('view_files');
    await settle();
    expect(t.calls).toEqual(['open block:kept output.md']);
    expect(t.b.block.save().viewerBlockId).toBe('block:kept');
  });

  it('a viewer that the user closed meanwhile stays closed until the next pick', async () => {
    const t = await restored({ gone: true });
    expect(t.b.block.save().viewerBlockId).toBeNull();
    expect(t.b.checkpoints()).toBeGreaterThan(0);
    await t.b.call('select_next');
    expect(t.calls).toEqual([]);
    await t.b.call('view_files');
    await settle();
    expect(t.calls).toEqual(['new b', 'open block:v1 output.md']);
  });

  it('a viewer in use stays when the canvas closes, and an empty one goes', async () => {
    const t = await canvas([working([step()])]);
    await t.b.call('select', { key: 'coder' });
    await t.keys('v');
    await t.b.block.close();
    expect([...t.openBlocks]).toContain('block:v1');

    let go = () => {};
    const rex = viewerRex({ wait: new Promise((r) => (go = r)) });
    const u = await canvas([working([step()])], { rex });
    await u.b.call('select', { key: 'coder' });
    expect(await u.b.call('view_files')).toMatchObject({ status: 'opening' });
    // The process ends: Rex is told that it did only when the empty pane is gone.
    u.wire.send({ type: 'shutdown' });
    await settle();
    expect(u.wire.exits).toEqual([]);
    go();
    await vi.waitFor(() => expect(u.wire.exits).toEqual([0]));
    expect(rex.calls).toEqual(['new b', 'close block:v1']);
  });

  it('does not hold up the end of the process for a Rex that does not answer', async () => {
    const t = await canvas([working([step()])], { rex: viewerRex({ wait: new Promise(() => {}) }) });
    await t.b.call('select', { key: 'coder' });
    await t.b.call('view_files');
    t.wire.send({ type: 'shutdown' });
    await vi.waitFor(() => expect(t.wire.exits).toEqual([0]), { timeout: 3000 });
  });

  it('never leave the run: a link, a file elsewhere or of another step is refused at once', async () => {
    const s = step();
    fs.writeFileSync(path.join(repo, 'secret.txt'), 'no');
    fs.symlinkSync(path.join(repo, 'secret.txt'), inRun('nodes/coder/iter-2/link.md'));
    const t = await canvas([working([{ ...s, artifacts: [inRun('nodes/coder/iter-2/link.md')] }, { ...CODER, id: 'other', label: 'Other', artifact: put('nodes/other/iter-1/output.md') }])]);
    await t.b.call('select', { key: 'coder' });
    for (const file of [path.join(repo, 'secret.txt'), '/etc/passwd', inRun('nodes/other/iter-1/output.md'), 'link.md', '../../secret.txt']) {
      expect(await t.b.call('open_file', { file }), file).toMatchObject({ status: 'refused' });
    }
    expect(await t.b.call('open_file', { index: 9 })).toMatchObject({ status: 'refused' });
    for (const args of [{}, { file: 'output.md', index: 0 }, { index: -1 }, { path: 'x' }]) expect((await t.b.error('open_file', args)).code).toBe('bad_request');
    expect(t.rexCalls).toEqual([]);
  });

  it('open in the pager of the user where Rex has no viewer', async () => {
    const t = await canvas([working([step()])], { rex: viewerRex({ offers: false }) });
    await t.b.call('select', { key: 'coder' });
    await t.b.call('view_files');
    await settle();
    expect((await t.b.list())).toMatchObject({ last: { status: 'shown' }, viewer: null });
  });

  it('a call never waits for Rex', async () => {
    const t = await canvas([working([step()])], { rex: viewerRex({ wait: new Promise(() => {}) }) });
    await t.b.call('select', { key: 'coder' });
    expect(await t.b.call('view_files')).toEqual({ status: 'opening', key: 'r1/coder@2' });
    expect(await t.b.list()).toMatchObject({ opening: 'r1/coder@2', last: null });
    expect(await t.b.call('toggle_view')).toEqual({ view: 'list' });
  });
});

describe('decisions', () => {
  /** The daemon asks for the commit first. */
  const decided = () => {
    const sent: any[] = [];
    const connect = async () => ({ call: (async (method: string, params: any) => (sent.push({ method, params }), params.confirm_sha ? { ok: true } : needs())) as never, close: () => void sent.push('close') });
    return { sent, connect };
  };
  async function atGate(o: Parameters<typeof canvas>[1] = {}) {
    const d = decided();
    let live = true;
    const t = await canvas([landing()], { submit: cardDecider({ live: () => live, connect: d.connect }), ...o });
    return { ...t, sent: d.sent, offline: () => (live = false) };
  }

  it('are made in the Inspector in two steps, each on a connection of its own', async () => {
    const t = await atGate();
    await t.keys('d');
    expect(t.sent).toEqual([]);
    expect(t.app().inline).toBe(true);
    await t.key('y');
    expect(t.sent).toEqual([]);
    expect(t.b.screen()).toContain('Enter · Approve');
    await t.key('\r');
    expect(t.sent.map((x) => x.method ?? x)).toEqual(['gate_decide', 'close']);
    expect(t.sent[0].params.confirm_sha ?? null).toBeNull();
    expect(t.b.screen()).toContain(SHA.slice(0, 8));
    await t.key('y');
    expect(t.sent.map((x) => x.method ?? x)).toEqual(['gate_decide', 'close', 'gate_decide', 'close']);
    expect(t.sent[2].params).toMatchObject({ run_id: 'r1', node: 'land_gate', iter: 1, choice: 'approved', confirm_sha: SHA });
    expect((await t.b.list()).deciding).toBeNull();
  });

  it('are made on the card in a pane that is too small for that', async () => {
    const t = await atGate({ size: [90, 28] });
    await t.keys('d', 'y', '\r');
    expect(t.app().inline).toBe(false);
    expect(t.b.screen()).toContain('Confirm: Approve');
    expect(t.sent).toHaveLength(2);
  });

  it('take a key of their own: one that is held down goes no further', async () => {
    const t = await atGate();
    await t.keys('d', 'y');
    later();
    for (const [key, repeat, sent] of [['y', '\x1b[121;1:2u', 0], ['\r', '\x1b[13;1:2u', 1], ['y', '\x1b[121;1:2u', 1]] as const) {
      for (let i = 0; i < 5; i++) {
        t.b.stream.frame(5, '{}');
        t.b.stream.frame(1, i ? repeat : key);
        t.b.stream.frame(1, key);
        await settle();
      }
      expect(t.sent.filter((x) => x.method), key).toHaveLength(sent);
    }
  });

  it('a key that is bound to opening them, and held down, is not their first key', async () => {
    const t = await atGate();
    later();
    for (let i = 0; i < 4; i++) {
      t.b.stream.frame(5, JSON.stringify({ actions: [{ method: 'decide_selected' }] }));
      t.b.stream.frame(1, 'y');
      await settle();
    }
    expect((await t.b.list()).deciding).toBe('r1/land_gate@1');
    expect(t.sent).toEqual([]);
  });

  it('a double click makes one step', async () => {
    const t = await atGate();
    await t.keys('d');
    later();
    const y = t.b.lines().findIndex((l) => /\[?1\]? *Approve|Approve/.test(l.slice(100))) + 1;
    expect(y).toBeGreaterThan(0);
    for (let i = 0; i < 2; i++) { // it selects, however often
      await t.b.click(112, y);
      await t.b.click(112, y);
      expect(t.app().card().using).toBe('pick:approved');
      expect(t.sent).toEqual([]);
      later();
    }
    const at = t.b.lines().findIndex((l) => l.includes('Enter · Approve'));
    const x = t.b.lines()[at]!.indexOf('Enter · Approve') + 2;
    await t.b.click(x, at + 1);
    await t.b.click(x, at + 1);
    expect(t.sent.filter((s) => s.method)).toHaveLength(1);
  });

  it('end when the gate moves on, also in the same iteration', async () => {
    const t = await atGate();
    await t.keys('d', 'y', '\r');
    expect(t.app().card().model.phase.kind).toBe('confirming');
    t.daemon.push(landing({ status: 'approved', finished_at: started_at }));
    await settle();
    await t.keys('y');
    expect(t.sent.filter((x) => x.params?.confirm_sha)).toEqual([]);
    expect(t.app().card().model.phase.kind).toBe('stale');
  });

  it('are not sent without a daemon', async () => {
    const t = await atGate();
    await t.keys('d');
    t.offline();
    await t.keys('y', '\r');
    expect(t.sent).toEqual([]);
    expect(t.b.screen().replace(/\s+/g, ' ')).toMatch(/No connection to the/);
  });

  it('cannot be made by a call: every method there is, with a card open and without', async () => {
    const submit = vi.fn();
    const connect = vi.fn();
    const t = await canvas([landing()], { submit, control: connect });
    const { methods } = (t.wire.sent.find((m) => m.type === 'welcome').creators[0].api);
    for (const open of [false, true]) {
      if (open) expect(await t.b.call('decide_selected')).toEqual({ status: 'shown', key: 'r1/land_gate@1' });
      for (const m of Object.keys(methods)) for (const args of [{}, { choice: 'approved' }, { confirm: true }, { key: 'land_gate' }, { node: 'land_gate' }]) await t.wire.call('b', m, args);
    }
    await settle();
    expect(submit).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it('nor does any call to any block, or their links to the daemon, send what changes a run', async () => {
    const [submit, control] = [vi.fn(), vi.fn()];
    const t = await canvas([working([CODER, landing().nodes.at(-1)!])], { submit, control });
    const { methods } = (t.wire.sent.find((m) => m.type === 'welcome').creators[0].api);
    for (const flavor of ['needs_you', 'monitor', 'home']) await t.open(flavor, flavor, flavor === 'monitor' ? { run: 'r1' } : {});
    for (const id of ['b', 'needs_you', 'monitor', 'home']) for (const m of [...Object.keys(methods), 'pause', 'resume', 'stop', 'recover', 'gate_decide', 'start_run']) {
      if (!methods[m]) expect((await t.wire.call(id, m, { run_id: 'r1' })).error.code, `${id} ${m}`).toBe('not_found');
      else await t.wire.call(id, m, {});
    }
    await settle();
    expect(submit).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
    const sent = new Set([...t.daemon.calls, ...t.link.calls].map((c) => c.method));
    for (const m of sent) expect(CANVAS_METHODS as readonly string[]).toContain(m);
    expect(sent).toContain('subscribe');
  });

  it('opened by a call they are guarded, and what is written stays when something else is asked for', async () => {
    const submit = vi.fn(async () => needs() as never);
    const t = await canvas([landing()], { submit });
    await t.b.call('open_selected');
    expect((await t.b.list()).deciding).toBe('r1/land_gate@1');
    await t.b.press('y');
    expect(submit).not.toHaveBeenCalled();
    await t.keys('t', 't', 't');
    for (const c of 'note') await t.b.press(c);
    for (const m of ['toggle_view', 'toggle_help', 'open_selected', 'select_next', 'toggle_inspector']) expect((await t.b.error(m)).code, m).toBe('conflict');
    expect(t.b.screen()).toContain('note');
  });

  it('several: the one that is selected, else none', async () => {
    const two = working([CODER, ...['a', 'b'].map((id) => ({ ...landing().nodes.at(-1)!, id, label: `Gate ${id}`, status: 'waiting on you' }))]);
    const t = await canvas([two]);
    await t.b.call('select', { key: 'coder' });
    expect(await t.b.call('decide_selected')).toMatchObject({ status: 'refused', message: expect.stringContaining('2 decisions') });
    await t.b.call('select', { key: 'b' });
    expect(await t.b.call('decide_selected')).toEqual({ status: 'shown', key: 'r1/b@1' });
  });
});

describe('what changes a run', () => {
  const controls = () => {
    const sent: string[] = [];
    return { sent, connect: async () => ({ call: (async (m: string, p: any) => (sent.push(`${m} ${p.run_id}${p.action ? ` ${p.action}` : ''}`), { ok: true, detail: 'done' })) as never, close: () => void sent.push('close') }) };
  };
  const held = () => working([{ ...CODER, status: 'needs you', holds: [{ id: 'h', reason: 'dead_agent', detail: 'gone' }] as never }]);

  it('is a person at the canvas: p, S and y, and the menu of r', async () => {
    const c = controls();
    const t = await canvas([held()], { control: c.connect });
    await t.keys('p');
    expect(c.sent.splice(0)).toEqual(['pause r1', 'close']);
    await t.keys('p');
    expect(c.sent.splice(0)).toEqual(['resume r1', 'close']);
    await t.keys('S', 'n', 'S');
    expect(c.sent).toEqual([]);
    await t.keys('y');
    expect(c.sent.splice(0)).toEqual(['stop r1', 'close']);
    await t.b.call('select', { key: 'coder' });
    await t.keys('r');
    expect(t.b.screen()).toContain('Recover Coder');
    await t.keys('2');
    expect(c.sent).toEqual(['recover r1 restart', 'close']);
  });

  it('is never a script that writes into the block', async () => {
    const c = controls();
    const t = await canvas([held()], { control: c.connect });
    await t.b.type('p');
    await t.keys('S');
    await t.b.type('y');
    await t.keys(ESC);
    await t.b.call('select', { key: 'coder' });
    await t.keys('r');
    await t.b.type('2');
    expect(c.sent).toEqual([]);
    expect(t.b.screen()).toContain('only a key press changes the run');
  });

  it('goes nowhere but where it should, and only while the canvas is current', async () => {
    const c = controls();
    let live = true;
    const call = runControl({ live: () => live, connect: c.connect }) as any;
    for (const m of ['gate_decide', 'shutdown', 'hello', 'start_run', 'toString']) await expect(call(m, {})).rejects.toThrow('cannot send');
    live = false;
    await expect(call('pause', targetOf({ run_id: 'r1', repo: '/repo', started_at: 't0' }))).rejects.toThrow('nothing was changed');
    expect(c.sent).toEqual([]);
    const none = runControl({ live: () => true, connect: async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); } });
    await expect(none('pause', targetOf({ run_id: 'r1', repo: '/repo', started_at: 't0' }), () => {})).rejects.toThrow('daemon is not running');
  });
});

describe('keys', () => {
  const bind = async (t: Awaited<ReturnType<typeof canvas>>, keys: Record<string, string>) => {
    t.wire.event('b', 'keys_changed', { keys: Object.entries(keys).map(([key, action]) => ({ key, action })) });
    await settle();
  };

  it.each([['darwin', ' · macOS alerts: rex-wf doctor'], ['linux', '']] as const)('a block that was just opened says that it alerts nobody, before anybody asks for help (%s)', async (platform, more) => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
    const t = await canvas([landing()], { size: [180, 40] });
    expect(t.footer()).toMatch(new RegExp(`\\? help +No alerts from here \\(gate, hold, finish\\): see Needs You${more}$`));
    await t.keys('j'); // seen: the keys have the row for themselves again
    expect(t.footer()).not.toContain('alerts');
    const small = await canvas([landing()], { size: [62, 30] });
    expect(small.footer()).toMatch(/\? help +No alerts: see Needs You$/);
    writeNotifyPrefs({ gate: ['macos'], hold: ['macos'], finish: [] });
    const told = await canvas([landing()]);
    expect(told.footer().includes('alerts')).toBe(platform === 'linux');
  });

  it('a run without a gate has no gate to alert of, in the footer and in the help', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    const open = async () => {
      const t = await canvas([working()], { size: [220, 40] });
      const footer = t.footer();
      await t.b.call('toggle_help');
      return { footer, help: t.b.screen() };
    };
    const all = await open();
    expect(all.footer).toContain('No alerts from here (hold, finish): see Needs You');
    expect(all.help).toMatch(/alerts +none from a Canvas block \(hold, finish\)/);
    writeNotifyPrefs({ gate: ['rex'], hold: ['macos'], finish: ['macos'] });
    const none = await open();
    expect(none.footer).not.toContain('alerts');
    expect(none.help).not.toMatch(/alerts +none/);
    // One that is only going to come to its gate has it.
    const later = await canvas([landing({ status: 'not reached', iter: 0 })], { size: [220, 40] });
    expect(later.footer()).toContain('No alerts from here (gate): see Needs You');
  });

  it('the help says that a block alerts nobody, for as long as that is so', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    const t = await canvas([landing()]);
    const help = async () => {
      await t.b.call('toggle_help');
      const text = t.b.screen();
      await t.b.call('toggle_help');
      return text;
    };
    expect(await help()).toMatch(/alerts +none from a Canvas block \(gate, hold, finish\): see Needs You/);
    writeNotifyPrefs({ gate: ['rex', 'macos'], hold: ['sound'], finish: ['rex'] });
    expect(await help()).toMatch(/alerts +none from a Canvas block \(finish\)/);
    writeNotifyPrefs({ gate: ['macos'], hold: ['macos'], finish: [] });
    expect(await help()).not.toContain('alerts');
    expect(t.rexCalls).toEqual([]); // and it opens nothing for it
  });

  it('the footer and the help have the keys that the user has', async () => {
    const t = await canvas([landing()]);
    expect(t.footer()).toMatch(/L list/);
    const { L: _, a: __, ...rest } = BOUND;
    await bind(t, { ...rest, 'ctrl+g': 'toggle_view' });
    expect(t.footer()).toMatch(/ctrl\+g list/);
    expect(t.footer()).not.toMatch(/a routes/);
    await t.b.press('?', [{ method: 'toggle_help' }]);
    expect(t.b.screen()).toMatch(/ctrl\+g +switch between graph and list/);
    expect(t.b.screen()).toMatch(/\(no key\) +show every route/);
    expect(t.b.screen()).toMatch(/r +recovery/);
    t.wire.event('b', 'keys_changed', {}); // nobody has the block: the defaults
    await settle();
    await t.keys('x');
    expect(t.footer()).toMatch(/L list/);
  });

  it('do what they are bound to, and one that was unbound does nothing', async () => {
    const t = await canvas([working()]);
    await t.b.press('x', [{ method: 'toggle_view' }]);
    expect((await t.b.list()).view).toBe('list');
    await t.b.press('L');
    expect((await t.b.list()).view).toBe('list');
    await t.b.press('p', [{ method: 'toggle_view' }]); // a key of the canvas, taken for something else
    expect((await t.b.list()).view).toBe('graph');
    await t.b.press('\x1b[15~', [{ method: 'toggle_routes' }], 57368); // F5
    expect((await t.b.list()).all_routes).toBe(true);
    await t.b.press('z', [{ method: 'focus_node', args: { node: 'coder', any_state: true } }]);
    expect((await t.b.list()).selected).toBe('r1/coder@2');
    await t.b.press('z', [{ method: 'open_file', args: { nonsense: 1 } }]);
    expect(t.b.screen()).toContain('open_file does not take nonsense');
  });

  it('without a word from Rex the bindings of now count', async () => {
    const t = await canvas([working()]);
    await bind(t, { x: 'toggle_view' });
    await t.b.type('L');
    expect((await t.b.list()).view).toBe('graph');
    await t.b.type('x');
    expect((await t.b.list()).view).toBe('list');
  });

  it('what only the lists can do leaves a key to the canvas, and r is for recovery', async () => {
    const choices = [{ id: 'c', label: 'Continue', key: 'c', note: 'none', landing: false }] as NodeView['choices'];
    const t = await canvas([working([{ ...CODER, id: 'gate', type: 'gate', label: 'Gate', status: 'waiting on you', block_id: null, choices }, { ...CODER, status: 'needs you' }])]);
    await t.b.call('select', { key: 'gate' });
    await t.keys('c');
    expect((await t.b.list()).deciding).toBe('r1/gate@2');
    await t.keys(ESC, 'f', 'e');
    for (const m of ['focus_selected', 'edit_selected', 'toggle_filter']) expect((await t.b.error(m)).code).toBe('bad_request');
    await t.b.call('select', { key: 'coder' });
    await t.keys('r');
    expect(t.b.screen()).toContain('Recover Coder');
  });

  it('are text where text is written, whatever they are bound to', async () => {
    const t = await canvas([landing()]);
    await t.keys('d', 't', '\r');
    const text = 'oLaivdr?jkcefx1y';
    for (const c of text) await t.b.press(c, [{ method: (BOUND as Record<string, string>)[c] ?? 'toggle_view' }]);
    expect(t.b.screen()).toContain(text);
    expect((await t.b.list())).toMatchObject({ view: 'graph', all_routes: false, deciding: 'r1/land_gate@1', inspector: { on: true } });
    const small = await canvas([landing()], { size: [80, 24] });
    await small.keys('d', 't', '\r');
    for (const c of text) await small.b.press(c, [{ method: 'toggle_help' }]);
    expect(small.b.screen()).toContain(text);
  });

  it('of the canvas do nothing in the lists', async () => {
    const t = await canvas([landing()]);
    for (const flavor of ['needs_you', 'monitor', 'home']) {
      const b = await t.open(flavor, flavor);
      const [screen, list] = [b.screen(), await b.list()];
      for (const [k, method] of [['L', 'toggle_view'], ['a', 'toggle_routes'], ['i', 'toggle_inspector'], ['v', 'view_files']] as const) {
        await b.press(k, [{ method }]);
        await b.type(k);
        expect((await b.error(method)).code).toBe('bad_request');
      }
      expect(b.screen()).toBe(screen);
      expect((await b.list()).last).toEqual(list.last);
      await b.call('toggle_help');
      expect(b.screen()).not.toMatch(/Graph and List|Inspector|Routes/);
    }
  });
});

describe('for scripts', () => {
  it('list says what is shown', async () => {
    const t = await canvas([working([{ ...CODER, artifact: put('nodes/coder/iter-2/output.md') }, { id: 'test', type: 'shell', label: 'Test', status: 'not reached', iter: 0 }])]);
    await t.b.call('select', { key: 'coder' });
    expect(await t.b.list()).toMatchObject({
      link: 'live', run: { run_id: 'r1', workflow: 'wf', repo, state: 'running', paused: false }, view: 'graph', all_routes: false, selected: 'r1/coder@2', inspector: { on: true, shown: true },
      files: [{ index: 0, name: 'output.md', file: inRun('nodes/coder/iter-2/output.md') }], viewer: null, deciding: null, opening: null, last: null,
      steps: [{ key: 'r1/coder@2', node_id: 'coder', iter: 2, status: 'working' }, { key: 'r1/test@0', node_id: 'test' }],
    });
  });

  it('focus_node takes exactly one iteration, by default the one that is on', async () => {
    const t = await canvas([working([CODER, { ...CODER, id: 'blocked', status: 'needs you', iter: 3 }])]);
    expect(await t.b.call('focus_node', { node: 'blocked' })).toEqual({ status: 'focused', key: 'r1/blocked@3' });
    expect(await t.b.call('focus_node', { node: 'blocked', iter: 2 })).toMatchObject({ status: 'stale' });
    expect(await t.b.call('focus_node', { node: 'coder' })).toMatchObject({ status: 'stale' });
    expect(await t.b.call('focus_node', { node: 'coder', iter: 2, any_state: true })).toEqual({ status: 'focused', key: 'r1/coder@2' });
    expect(await t.b.call('focus_node', { node: 'nobody', any_state: true })).toMatchObject({ status: 'stale' });
    for (const args of [{}, { node: 5 }, { node: 'coder', iter: '2' }, { node: 'coder', choice: 'x' }]) expect((await t.b.error('focus_node', args)).code).toBe('bad_request');
  });

  it('switches, goes and reads', async () => {
    const t = await canvas([working([{ ...CODER, id: 'a', label: 'A' }, CODER])]);
    expect(await t.b.call('toggle_view')).toEqual({ view: 'list' });
    expect(await t.b.call('toggle_routes')).toEqual({ all_routes: true });
    expect(await t.b.call('toggle_inspector')).toEqual({ inspector: false, shown: false });
    expect(await t.b.call('toggle_help')).toEqual({ shown: true });
    expect(await t.b.call('toggle_help')).toEqual({ shown: false });
    await t.b.call('select', { key: 'r1/a@2' });
    expect(await t.b.call('select_next')).toEqual({ selected: 'r1/coder@2' });
    expect((await t.b.error('select', { key: 'r1/a@1' })).code).toBe('not_found');
    expect((await t.b.error('select')).code).toBe('bad_request');
    expect(await t.b.call('refresh')).toEqual({ link: 'live', items: 2, refreshing: true });
    expect(await t.b.call('open_selected')).toEqual({ status: 'opening', key: 'r1/coder@2' });
    await settle();
    expect(t.rexCalls).toEqual(['jump b block:coder']);
    expect((await t.b.list()).last).toEqual({ status: 'focused', message: 'focused Coder' });
  });
});

/** What an independent review of the block found: each of these went wrong before. */
describe('what a person did not do changes nothing', () => {
  const controls = (o: { wait?: () => Promise<void> } = {}) => {
    const sent: string[] = [];
    return { sent, connect: async () => {
      await o.wait?.();
      return { call: (async (m: string, p: any) => (sent.push(`${m} ${p.run_id}${p.action ? ` ${p.action}` : ''}`), { ok: true, detail: 'done' })) as never, close: () => {} };
    } };
  };
  const stuck = (over: Partial<NodeView> = {}): Partial<NodeView> => ({ ...CODER, slot: 'main', status: 'needs you', holds: [{ id: 'h', reason: 'dead_agent', detail: 'gone' }] as never, ...over });
  const PANES = { sessions: async () => [{ session_id: 'session:s', name: 's' }], listAgents: async () => [] };

  it('a click on "p resume" says which key to press', async () => {
    const c = controls();
    const t = await canvas([working([CODER], { state: 'paused', detail: 'you paused' })], { control: c.connect });
    await t.b.clickOn('p resume');
    expect(c.sent).toEqual([]);
    expect(t.b.screen()).toContain('Press p to resume');
    await t.keys('p');
    expect(c.sent).toEqual(['resume r1']);
  });

  it('a click on "r recover" opens no menu, and a raw r neither', async () => {
    const c = controls();
    const t = await canvas([working([stuck()])], { control: c.connect });
    await t.b.call('select', { key: 'coder' });
    await t.b.type('r');
    expect(t.app().mode.kind).toBe('normal');
    expect(t.b.screen()).toContain('only a key press changes the run');
    await t.keys('r');
    expect(t.app().mode.kind).toBe('menu');
    expect(c.sent).toEqual([]);
  });

  it('a click in the panes to rebind to only picks one: Enter, as a key, takes it', async () => {
    const c = controls();
    const t = await canvas([working([stuck()])], { control: c.connect });
    const a = t.app();
    const of = a.subject(a.node('coder'));
    const pane = { block_id: 'block:other' };
    const said: string[] = [];
    const picker = { key: async () => ({ kind: 'pick', pane }), mouse: async () => ({ kind: 'pick', pane }), fail: (m: string) => void said.push(m), refresh: async () => {}, draw() {}, close() {} };
    a.mode = { kind: 'panes', node: 'coder', iter: 2, slot: 'main', picker, of };
    await t.b.click(20, 10);
    expect(c.sent).toEqual([]);
    expect(new Set(said)).toEqual(new Set(['Press Enter to pick this pane']));
    await t.b.type('\r');
    expect(c.sent).toEqual([]);
    later();
    await t.b.press('\r', []);
    expect(c.sent).toEqual(['recover r1 rebind']);
  });

  it('one announcement is for one key', async () => {
    const c = controls();
    const t = await canvas([working([stuck()])], { control: c.connect });
    later();
    t.b.stream.frame(5, '{}');
    t.b.stream.frame(1, 'Sy');
    await settle();
    expect(c.sent).toEqual([]);
    await t.keys(ESC);
    // What comes after it, in a chunk of its own, has none either.
    later();
    t.b.stream.frame(5, '{}');
    t.b.stream.frame(1, 'S');
    t.b.stream.frame(1, 'y');
    await settle();
    expect(c.sent).toEqual([]);
    expect(t.app().mode.kind).toBe('stop');
  });

  it('a key that is held down pauses once, stops nothing and recovers nothing', async () => {
    const c = controls();
    const t = await canvas([working([stuck()])], { control: c.connect });
    /** Down, and down again without a release: as a terminal without release events has it. */
    const hold = async (k: string, n = 4) => {
      later();
      for (let i = 0; i < n; i++) {
        t.b.stream.frame(5, '{}');
        t.b.stream.frame(1, k);
        await settle();
      }
    };
    await hold('p');
    expect(c.sent.splice(0)).toEqual(['pause r1']);
    await t.b.call('select', { key: 'coder' });
    await t.keys('r');
    later();
    t.b.stream.frame(5, '{}');
    t.b.stream.frame(1, '\x1b[50;1:2u'); // a repeat of 2
    await settle();
    expect(c.sent).toEqual([]);
    await t.keys(ESC, 'S');
    t.b.stream.frame(5, '{}');
    t.b.stream.frame(1, '\x1b[121;1:2u'); // a repeat of y
    await settle();
    expect(c.sent).toEqual([]);
    expect(t.app().mode.kind).toBe('stop');
  });

  it.each(['p', 'S', 'r'])('%s, bound to what only the lists can do, is no key of the canvas', async (k) => {
    const c = controls();
    const t = await canvas([working([stuck()])], { control: c.connect });
    await t.b.call('select', { key: 'coder' });
    for (const method of ['toggle_filter', 'edit_selected', 'focus_selected']) {
      later();
      await t.b.press(k, [{ method }]);
      expect(t.app().mode.kind, method).toBe('normal');
    }
    expect(c.sent).toEqual([]);
    // Also without a word from Rex, by the bindings of now.
    t.wire.event('b', 'keys_changed', { keys: [{ key: k, action: 'toggle_filter' }] });
    await settle();
    await t.b.type(k);
    expect(t.app().mode.kind).toBe('normal');
    expect(t.b.screen()).not.toContain('only a key press');
  });

  it('a run that is gone, or replaced by another with its id, ends what is asked about it', async () => {
    const c = controls();
    for (const how of ['gone', 'replaced', 'other repo'] as const) for (const [open, kind] of [['S', 'stop'], ['r', 'menu']] as const) {
      const t = await canvas([working([stuck()])], { control: c.connect });
      await t.b.call('select', { key: 'coder' });
      await t.keys(open);
      expect(t.app().mode.kind).toBe(kind);
      if (how === 'gone') t.daemon.remove('r1');
      else t.daemon.push(working([stuck()], how === 'replaced' ? { started_at: '2026-12-28T09:59:59.000Z' } : { repo: '/elsewhere' }));
      await settle();
      expect(t.app().mode.kind, `${how} ${kind}`).toBe('normal');
      await t.keys(open === 'S' ? 'y' : '2');
      if (how === 'gone') await t.keys('p', 'S', 'y');
    }
    expect(c.sent).toEqual([]);
  });

  it('a run that changes while the daemon is being called gets nothing', async () => {
    for (const how of ['gone', 'replaced', 'offline'] as const) for (const all of [['p'], ['S', 'y'], ['r', '2']]) {
      let go!: () => void;
      const gate = new Promise<void>((r) => (go = r));
      const c = controls({ wait: () => gate });
      const t = await canvas([working([stuck()])], { control: c.connect });
      await t.b.call('select', { key: 'coder' });
      await t.keys(...all);
      if (how === 'gone') t.daemon.remove('r1');
      else if (how === 'replaced') t.daemon.push(working([stuck()], { started_at: '2026-12-28T09:59:59.000Z' }));
      else { t.daemon.up = false; t.daemon.conns.at(-1)!.drop(); }
      await settle();
      go();
      await settle();
      expect(c.sent, `${how} ${all.join(' ')}`).toEqual([]);
    }
  });

  it('text that goes on after somebody else led the user away is no command', async () => {
    for (const size of [[140, 40], [90, 28]] as [number, number][]) for (const choice of ['t', 'n']) {
      const c = controls();
      const s = landing();
      const two = { ...s, nodes: [...s.nodes, stuck({ id: 'other', label: 'Other', iter: 1 }) as NodeView] };
      const t = await canvas([two], { control: c.connect, size });
      await t.keys('d', choice, '\r');
      for (const k of 'my ') await t.b.press(k);
      expect(await t.link.focus(two, { node_id: 'other', iter: 1 })).toBe(true);
      for (const k of 'pSyr2p') await t.b.press(k);
      expect(c.sent, `${size} ${choice}`).toEqual([]);
      expect(t.app().mode.kind).toBe('normal');
      expect(t.b.screen()).toContain('Press Esc first');
      // Esc is deliberate, and what was written is there still.
      await t.keys(ESC, 'p');
      expect(c.sent).toEqual(['pause r1']);
      await t.b.call('select', { key: 'land_gate' });
      await t.keys('d', choice, '\r');
      expect(t.b.screen()).toContain('my');
    }
  });

  it('the panes to rebind to come from the menu, by keys alone', async () => {
    const c = controls();
    const t = await canvas([working([stuck()])], { control: c.connect, rex: { ...viewerRex(), ...PANES } });
    await t.b.call('select', { key: 'coder' });
    await t.keys('r');
    expect(t.app().mode.items.some((i: { label: string }) => /pane/i.test(i.label))).toBe(true);
  });
});

describe('the right run', () => {
  it('is refused where the daemon keeps its runs in another folder, before there is a block', async () => {
    const t = await setupBlocks([working()]);
    const no = await t.rex.create('x', 'canvas', { run: 'r1', repo, state_id: 'f'.repeat(32) });
    expect(no.error).toMatchObject({ code: 'bad_request', message: expect.stringContaining('another rex-wf state folder') });
    expect((await t.rex.create('y', 'canvas', { run: 'r1', repo, state_id: stateId() })).error).toBeUndefined();
    const b = await t.attach('y');
    const said = await b.list();
    expect(said).toMatchObject({ state_id: stateId(), run: { run_id: 'r1', repo } });
    expect(said.state_id).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(said.state_id)).not.toContain(repo);
  });

  it('is not one of another repository with the same id', async () => {
    const t = await canvas([working([CODER], { repo: '/elsewhere' })], { options: { run: 'r1', repo } });
    expect((await t.b.list()).run).toBeNull();
    expect(t.b.screen()).toContain('There is no run r1');
    expect(t.link.conns).toEqual([]); // so the daemon cannot take it for a canvas of that run
    t.daemon.push(working());
    await settle();
    expect((await t.b.list()).run).toMatchObject({ run_id: 'r1', repo });
    expect(await t.link.focus(working([CODER], { repo: '/elsewhere' }), { node_id: 'coder', iter: 2 })).toBe(false);
    expect((await t.b.list()).run).toMatchObject({ repo });
  });

  it('that it took by itself is saved at once, also when it was there before the block', async () => {
    const t = await canvas([working()], { options: {} });
    await t.rex.create('second', 'canvas', {});
    const mine = t.wire.sent.filter((m) => m.block_id === 'second' && m.action?.type === 'checkpoint');
    expect(mine.length).toBeGreaterThan(0);
    expect((await t.attach('second')).block.save()).toMatchObject({ run: 'r1', repo });
  });
});

describe('canvas_focus and what is known already', () => {
  it('an older word of a run brings back no gate that is decided', async () => {
    const t = await canvas([landing()]);
    const old = landing();
    t.daemon.push(landing({ status: 'approved', finished_at: started_at }));
    await settle();
    expect(await t.link.focus(old, { node_id: 'land_gate', iter: 1, pending_gate: true })).toBe(false);
    expect((await t.b.list())).toMatchObject({ deciding: null });
    expect(t.app().snapshot.nodes.find((n: NodeView) => n.id === 'land_gate').status).toBe('approved');
  });

  it('a newer one counts before the feed has it, and the feed does not take it back', async () => {
    const before = working([{ ...CODER, iter: 1 }]);
    const t = await canvas([before]);
    const next = working([CODER, { id: 'g', type: 'gate', label: 'G', status: 'waiting on you', iter: 1, choices: landing().nodes.at(-1)!.choices! }], { generation: 2 } as never);
    expect(await t.link.focus(next, { node_id: 'g', iter: 1, pending_gate: true })).toBe(true);
    t.daemon.push({ ...before, generation: 1 } as RunSnapshot);
    await settle();
    expect((await t.b.list()).deciding).toBe('r1/g@1');
  });

  it('of a run that was removed meanwhile finds nothing', async () => {
    const t = await canvas([landing()]);
    t.daemon.remove('r1');
    await settle();
    expect(await t.link.focus(landing(), { node_id: 'land_gate', iter: 1, pending_gate: true })).not.toBe(true);
    expect((await t.b.list()).deciding).toBeNull();
  });

  it.each([['in the Inspector', [140, 40]], ['on the card', [90, 28]]] as [string, [number, number]][])('to the decision that is open %s guards it again, and keeps all that is in it', async (_n, size) => {
    const submit = vi.fn(async () => needs() as never);
    const t = await canvas([landing()], { submit, size });
    await t.keys('d', 'y', '\r');
    expect(submit).toHaveBeenCalledTimes(1);
    const { model } = t.app().card();
    expect(model.phase.kind).toBe('confirming');
    for (const again of [() => t.link.focus(landing(), { node_id: 'land_gate', iter: 1, pending_gate: true }), () => t.b.call('decide_selected'), () => t.b.call('focus_node', { node: 'land_gate', pending_gate: true })]) {
      later();
      await again();
      expect(t.app().card().model).toBe(model);
      await t.b.press('y');
      expect(submit).toHaveBeenCalledTimes(1);
      expect(t.b.screen().replace(/\s+/g, ' ')).toContain('Press y again to continue');
    }
    expect(model.phase.kind).toBe('confirming');
  });

  it('one that fails is one answer, and the other blocks go on', async () => {
    const t = await canvas([working()]);
    const other = await t.open('two', 'canvas', { run: 'r1' }, 140, 40);
    t.app().focusTarget = () => { throw new Error('a bug'); };
    const [mine] = t.link.conns;
    mine!.push({ event: 'canvas_focus', request_id: 7, run_id: 'r1', canvas_id: 'b', snapshot: working(), node_id: 'coder', iter: 2 } as CanvasFocusEvent);
    await settle();
    expect(t.link.calls.find((c) => c.method === 'canvas_focus_ack')?.params).toMatchObject({ request_id: 7, selected: false });
    expect(t.said.join('\n')).toContain('a bug');
    expect(t.wire.exits).toEqual([]);
    await other.press('L', [{ method: 'toggle_view' }]);
    expect((await other.list()).view).toBe('list');
  });
});

describe('files that are not what they were', () => {
  const step = (id: string, label: string) => ({ ...CODER, id, label, status: 'done', block_id: null, finished_at: started_at, artifact: put(`nodes/${id}/iter-2/output.md`) });

  it('a saved viewer that is the pane of an agent, or no viewer, is never used', async () => {
    for (const kept of ['block:coder', 'block:shell', 'b']) {
      const rex = viewerRex();
      rex.open.add('block:shell');
      rex.flavors['block:shell'] = 'com.superlogical.terminal.shell';
      const t = await setupBlocks([working([{ ...step('coder', 'Coder'), block_id: 'block:coder' }])], { rex });
      fs.writeFileSync(path.join(t.rex.dir, 'state.json'), JSON.stringify({ run: 'r1', selected: 'coder', viewerBlockId: kept }));
      await t.rex.request({ type: 'block.restore', session_id: 'session:s', block_id: 'b', creator: 'com.rexwf', flavor: 'canvas', options: { run: 'r1' }, dir: t.rex.dir });
      const b = await t.attach('b', 140, 40);
      await settle();
      await b.call('view_files');
      await settle();
      expect(rex.calls, kept).toEqual(['new b', 'open block:v1 output.md']);
      expect(b.block.save().viewerBlockId).toBe('block:v1');
      expect(b.checkpoints()).toBeGreaterThan(0);
    }
  });

  it('a pick that is refused is the last word, also after a slow one', async () => {
    let go!: () => void;
    const rex = viewerRex({ wait: new Promise<void>((r) => (go = r)) });
    const t = await canvas([working([step('coder', 'Coder')])], { rex });
    await t.b.call('select', { key: 'coder' });
    expect(await t.b.call('open_file', { index: 0 })).toMatchObject({ status: 'opening' });
    await settle();
    expect(await t.b.call('open_file', { file: '/etc/passwd' })).toMatchObject({ status: 'refused' });
    const said = (await t.b.list()).last;
    expect(said).toMatchObject({ status: 'refused' });
    expect(t.b.screen()).toContain('Cannot show passwd of Coder');
    go();
    await settle();
    expect((await t.b.list()).last).toEqual(said);
    expect((await t.b.list()).opening).toBeNull();
    expect(t.b.screen()).toContain('Cannot show passwd of Coder');
  });

  it('a name that several files have is no answer to which one', async () => {
    const s = { ...step('coder', 'Coder'), artifacts: [put('nodes/coder/iter-2/a/report.md'), put('nodes/coder/iter-2/b/report.md')] };
    const t = await canvas([working([s])]);
    await t.b.call('select', { key: 'coder' });
    const { files } = await t.b.list();
    expect(files.filter((f: { file: string }) => path.basename(f.file) === 'report.md')).toHaveLength(2);
    expect(await t.b.call('open_file', { file: 'report.md' })).toMatchObject({ status: 'refused', message: expect.stringContaining('the name of 2 files') });
    expect(t.b.screen()).toContain('report.md is the name of 2 files');
    expect(await t.b.call('open_file', { file: s.artifacts[1] })).toMatchObject({ status: 'opening' });
    await settle();
    expect(t.rexCalls.at(-1)).toBe('open block:v1 iter-2/b · report.md');
  });
});

describe('Return to the canvas', () => {
  it('still leads here after the plugin was restarted, and not once the block is closed', async () => {
    for (const permanent of [false, true]) {
      const t = await canvas([working()]);
      await t.b.call('select', { key: 'coder' });
      await t.b.call('open_selected');
      await settle();
      expect(readReturns()).toMatchObject([{ target: 'block:coder', block_id: 'b' }]);
      if (permanent) await t.wire.request({ type: 'block.close', block_id: 'b' });
      else {
        t.wire.send({ type: 'shutdown' });
        await vi.waitFor(() => expect(t.wire.exits).toEqual([0]), { timeout: 3000 });
      }
      expect(readReturns()).toHaveLength(permanent ? 0 : 1);
    }
  });
});

describe('what the block says of itself', () => {
  it('refresh is begun, not waited for, and one at a time', async () => {
    const t = await canvas([working()]);
    let done!: () => void;
    const refresh = vi.spyOn(t.feed, 'refresh').mockImplementation(() => new Promise<void>((r) => (done = r)));
    expect(await t.b.call('refresh')).toEqual({ link: 'live', items: 1, refreshing: true });
    expect(await t.b.call('refresh')).toMatchObject({ refreshing: true });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect((await t.b.list()).refreshing).toBe(true);
    done();
    await settle();
    expect((await t.b.list()).refreshing).toBe(false);
    refresh.mockRejectedValueOnce(new Error('too slow'));
    await t.b.call('refresh');
    await settle();
    expect(t.b.screen()).toContain('could not be read again: too slow');
  });

  it('the help has the keys of now, and none that means something else', async () => {
    const t = await canvas([working()]);
    t.wire.event('b', 'keys_changed', { keys: [{ key: 'p', action: 'toggle_view' }, { key: 'n', action: 'select_next' }, { key: 'l', action: 'toggle_filter' }] });
    await settle();
    await t.b.call('toggle_help');
    const said = t.b.screen();
    expect(said).toMatch(/\(no key\) +pause or resume/);
    expect(said).toMatch(/\bp +switch between graph and list/);
    expect(said).toMatch(/\bS +stop the run/);
    expect(said).toMatch(/\bn .*select a step/);
    expect(said).not.toMatch(/hjkl/);
  });

  it('a shortcut takes no more than a call does', async () => {
    const t = await canvas([working()]);
    const before = await t.b.list();
    for (const [method, args, why] of [['toggle_view', { x: 1 }, 'does not take x'], ['decide_selected', { choice: 'approved' }, 'does not take choice'], ['view_files', { file: 'a' }, 'does not take file'], ['select_next', { n: 2 }, 'does not take n'], ['open_selected', { force: true }, 'does not take force']] as const) {
      later();
      await t.b.press('z', [{ method, args }]);
      expect(t.b.screen(), method).toContain(why);
    }
    expect(await t.b.list()).toMatchObject({ view: before.view, selected: before.selected, deciding: null, last: before.last });
  });

  it('text that is too long is refused', async () => {
    const t = await canvas([working()]);
    expect((await t.b.error('select', { key: 'x'.repeat(513) })).message).toContain('too long');
    expect((await t.b.error('focus_node', { node: 'x'.repeat(513) })).message).toContain('too long');
  });

  it('a step in no stage that is listed is shown among all', async () => {
    const t = await canvas([working([{ ...CODER, id: 'a', label: 'A' }, { ...CODER, id: 'z', label: 'Zed' }])]);
    const a = t.app();
    a.stage = { name: 'build', members: ['a'] };
    a.listView = true;
    expect(await t.b.list()).toMatchObject({ view: 'list', stage: 'build' });
    await t.b.call('focus_node', { node: 'a', any_state: true });
    expect((await t.b.list()).stage).toBe('build');
    await t.b.call('focus_node', { node: 'z', any_state: true });
    expect(await t.b.list()).toMatchObject({ stage: null, selected: 'r1/z@2' });
    expect(t.b.screen()).toContain('Zed');
  });

  it('brought back as a list, its rows take a click before there was a graph', async () => {
    const t = await setupBlocks([working([{ ...CODER, id: 'a', label: 'Alpha' }, { ...CODER, id: 'z', label: 'Zed' }])], { rex: viewerRex() });
    fs.writeFileSync(path.join(t.rex.dir, 'state.json'), JSON.stringify({ run: 'r1', listView: true, inspectorOn: false }));
    await t.rex.request({ type: 'block.restore', session_id: 'session:s', block_id: 'b', creator: 'com.rexwf', flavor: 'canvas', options: { run: 'r1' }, dir: t.rex.dir });
    const b = await t.attach('b', 140, 40);
    await settle();
    await b.clickOn('Zed');
    expect(await b.list()).toMatchObject({ view: 'list', selected: 'r1/z@2' });
  });
});
