/**
 * Phase 3b against real Rex panes on the isolated server only: structured layout and authoring with the
 * mouse, the custom agent library, shapes in the live monitor, and how each REX_WF_PIXELS value starts.
 * What the pixel tier looks like needs a person in the Rex app: images do not appear in `rex capture`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { generateWorkflow } from '../../src/cli/new.ts';
import { BIN, type Env, SERVER, cli, events, isolatedServerOk, makeEnv, teardown, waitFor } from './harness.ts';

const ok = isolatedServerOk();
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const rex = (args: string[], input?: string) => execFileSync('rex', ['-S', SERVER, '--autostart=false', ...args], { encoding: 'utf8', input, timeout: 15_000 });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Cell = { x: number; y: number };
type Wf = { agents?: Record<string, unknown>; nodes: { id: string; type: string; agent?: unknown; ui?: Record<string, unknown> }[]; edges: { from: string; to: string }[] };

/** `rex-wf <args>` in its own session, driven by real key and mouse events. */
function open(e: Env, args: string[], size = { columns: 160, rows: 45 }, extra: Record<string, string> = {}) {
  const env = { ...Object.fromEntries(Object.entries(e.env).filter(([k, v]) => v !== undefined && /^(REX_WF_|REX_SERVER|FAKE_|PATH|HOME|SHELL|TERM|USER|LANG)/.test(k))), ...extra };
  const r = JSON.parse(rex(['api', 'call', 'session.create', '-'], JSON.stringify({
    label: `3b ${path.basename(e.dir)}`,
    initial_windows: [{ window_label: 'canvas', layout: { block: { flavor: 'com.superlogical.terminal.shell', label: 'canvas', options: { command: [BIN, ...args], cwd: e.repo, env, size, exit: { on_completion: false } } } } }],
  }))) as { session_id: string; initial_windows: { block_ids: string[] }[] };
  const s = r.session_id;
  const b = r.initial_windows[0]!.block_ids[0]!;
  let rows = size.rows;
  const close = () => {
    try {
      rex(['kill', s]);
    } catch {
      /* gone */
    }
  };
  cleanups.push(close);
  const screen = () => rex(['capture', '-s', b, '-b', b]).replace(/\n$/, '').split('\n').slice(-rows).map((l) => [...l]);
  const text = () => screen().map((l) => l.join('')).join('\n');
  const ev = (action: 'press' | 'motion' | 'release', c: Cell) =>
    rex(['api', 'call', '-s', s, 'block.event', '-'], JSON.stringify({ session_id: s, block_id: b, event: { type: 'mouse', payload: { action, button: 'left', buttons: { left: action !== 'release' }, x: c.x, y: c.y } } }));
  const shows = (what: string | RegExp, ms = 10_000) =>
    waitFor(`${what} on screen`, () => (typeof what === 'string' ? text().includes(what) : what.test(text())), ms, 150).catch((err: Error) => { throw new Error(`${err.message}\n${text()}`); });
  /** First cell of `what` at or right of `minX`, as a whole word when it is one. */
  const find = (what: string, minX = 0): Cell => {
    const word = /\w/;
    const want = [...what];
    const rs = screen();
    for (let y = 0; y < rs.length; y++) {
      const l = rs[y]!;
      for (let x = minX; x + want.length <= l.length; x++)
        if (want.every((c, i) => l[x + i] === c) && !(word.test(want[0]!) && word.test(l[x - 1] ?? ' ')) && !(word.test(want.at(-1)!) && word.test(l[x + want.length] ?? ' '))) return { x, y };
    }
    throw new Error(`${what} not on screen:\n${text()}`);
  };
  return {
    session: s, block: b, screen, text, shows, find, close,
    type: (t: string) => rex(['send', '-s', b, '-b', b, t]),
    key: (k: string) => rex(['send-key', '-s', b, '-b', b, k]),
    resize: (columns: number, r2: number) => {
      rows = r2;
      rex(['api', 'call', '-s', s, 'com.superlogical.terminal.resize', '-'], JSON.stringify({ session_id: s, block_id: b, args: { columns, rows: r2 } }));
    },
    click: async (c: Cell) => {
      ev('press', c);
      ev('release', c);
      await sleep(250);
    },
    drag: async (from: Cell, to: Cell) => {
      ev('press', from);
      for (let i = 1; i <= 5; i++) ev('motion', { x: Math.round(from.x + ((to.x - from.x) * i) / 5), y: Math.round(from.y + ((to.y - from.y) * i) / 5) });
      ev('release', to);
      await sleep(250);
    },
  };
}
type Pane = ReturnType<typeof open>;

/** The `+` nearest right of (or, `under`, below) a node's name. */
function slot(p: Pane, node: string, under = false): Cell {
  const t = p.find(node);
  const all = p.screen().flatMap((l, y) => l.flatMap((ch, x) => (ch === '+' && y > 0 ? [{ x, y }] : [])));
  const near = under ? all.filter((c) => c.y > t.y + 1 && c.y <= t.y + 5 && c.x >= t.x - 1 && c.x < t.x + 14) : all.filter((c) => c.x > t.x + node.length - 1 && Math.abs(c.y - t.y) <= 2);
  near.sort((a, b) => (under ? a.y - b.y : a.x - b.x));
  if (!near[0]) throw new Error(`no + ${under ? 'under' : 'after'} ${node}:\n${p.text()}`);
  return near[0];
}
/** Select a step by its key; its `+` marks then show. */
const pick = async (p: Pane, node: string) => {
  for (let i = 0; i < 12 && !p.text().trimEnd().split('\n').at(-2)!.startsWith(` ${node} `); i++) {
    p.key('tab');
    await sleep(250);
  }
};
/** Click a menu row by its label. */
const choose = async (p: Pane, label: string) => {
  await p.shows(`] ${label}`);
  const at = p.find(`] ${label}`);
  await p.click({ x: at.x + 3, y: at.y });
};

const plain = { version: 1, name: 'wf', nodes: [{ id: 'start', type: 'start' }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'done' }] };

describe.skipIf(!ok)('Phase 3b acceptance (isolated Rex)', () => {
  it('3b.1–3b.2 · a template opens and resizes without a byte changing; +, branch drop and sibling drag author it, each one undo step', async () => {
    const wf = generateWorkflow('panel', {});
    const e = makeEnv('p3b-edit', plain, {}, {}, (repo) => fs.writeFileSync(path.join(repo, '.rex-wf', 'workflows', 'panel.json'), `${JSON.stringify(wf, null, 2)}\n`));
    const file = path.join(e.repo, '.rex-wf', 'workflows', 'panel.json');
    const bytes = fs.readFileSync(file, 'utf8');
    const stat = () => { const s = fs.statSync(file); return [s.ino, s.mtimeMs]; };
    const before = stat();
    const saved = () => JSON.parse(fs.readFileSync(file, 'utf8')) as Wf;
    const edges = () => saved().edges.map((x) => `${x.from}->${x.to}`);
    const p = open(e, ['canvas', '--edit', 'panel']);
    await p.shows('panel · editing', 20_000);
    for (const [cols, rows] of [[80, 24], [100, 30], [120, 40], [160, 45]] as const) {
      p.resize(cols, rows);
      await waitFor(`${cols} columns`, () => p.screen().some((l) => l.length === cols && l.join('').startsWith('────')), 10_000);
      await sleep(400);
      expect(p.text()).toContain('panel_1');
    }
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    expect(stat()).toEqual(before);
    p.type('t'); // the toolbox, to drag out of
    await p.shows('Add nodes «');
    p.type('0');
    await sleep(300);

    const undone = async () => {
      p.type('u');
      await waitFor('one undo restores the file', () => fs.readFileSync(file, 'utf8') === bytes, 5000);
    };
    // A gate into synthesize → report, from the + on that line.
    await pick(p, 'synthesize');
    await p.click(slot(p, 'synthesize'));
    await p.shows('Insert into synthesize.done → report');
    await choose(p, 'Human Gate');
    await waitFor('gate inserted', () => edges().includes('synthesize.done->gate_1') && edges().includes('gate_1.approved->report'), 5000);
    expect(saved().nodes.some((n) => n.ui)).toBe(false);
    await undone();

    // A test step beside the panel, dropped on the + under its last member.
    await pick(p, 'panel_3');
    await p.drag(p.find('Test'), slot(p, 'panel_3', true));
    await waitFor('branch added', () => edges().includes('start.out->test_1') && edges().includes('test_1.ok->join_panel'), 5000).catch((err) => { throw new Error(`${err.message}\n${p.text()}\n${edges()}`); });
    expect(saved().nodes.some((n) => n.ui)).toBe(false);
    await undone();

    // panel_3 dragged above panel_1: an order, never a position.
    const top = p.find('panel_1');
    await p.drag(p.find('panel_3'), { x: top.x, y: top.y - 2 });
    await waitFor('reordered', () => saved().nodes.find((n) => n.id === 'panel_3')?.ui?.order === 0, 5000);
    expect(saved().nodes.some((n) => 'x' in (n.ui ?? {}))).toBe(false);
    await waitFor('panel_3 drawn first', () => p.find('panel_3').y < p.find('panel_1').y, 5000);
    await undone();
  }, 120_000);

  it('3b.2 · 24 project agents are all found by typing; a new custom agent is saved, used, and reopens with every field', async () => {
    const e = makeEnv('p3b-lib', plain, {}, {}, (repo) => {
      fs.mkdirSync(path.join(repo, '.rex-wf', 'agents'), { recursive: true });
      for (let i = 1; i <= 24; i++) fs.writeFileSync(path.join(repo, '.rex-wf', 'agents', `helper_${i}.json`), JSON.stringify({ provider: i % 2 ? 'claude' : 'codex' }));
    });
    const file = path.join(e.repo, '.rex-wf', 'workflows', 'wf.json');
    const agent = () => (JSON.parse(fs.readFileSync(file, 'utf8')) as Wf).nodes.find((n) => n.type === 'agent')?.agent;
    let p = open(e, ['canvas', '--edit', 'wf']);
    await p.shows('wf · editing', 20_000);
    await p.click(slot(p, '○'));
    await choose(p, 'Custom Agent');
    await p.shows('type to search');
    p.type('poet');
    await p.shows('+ Create custom agent');
    p.key('enter');
    await p.shows('[ Save agent ]');
    const field = async (label: string, value: string) => {
      await p.click(p.find(label, 40));
      p.type(value);
      await p.shows(value);
    };
    await field('model', 'opus');
    await field('role instructions', 'Answer in rhyme.');
    await p.click(p.find('[ Save agent ]'));
    const lib = path.join(e.repo, '.rex-wf', 'agents', 'poet.json');
    const want = { provider: 'claude', model: 'opus', effort: 'high', instructions: 'Answer in rhyme.' };
    await waitFor('agent saved', () => fs.existsSync(lib) && agent() === 'poet', 5000);
    expect(JSON.parse(fs.readFileSync(lib, 'utf8'))).toEqual(want);
    p.close();

    p = open(e, ['canvas', '--edit', 'wf']);
    await p.shows('wf · editing', 20_000);
    await p.click(p.find('agent_1'));
    await p.shows('agent_1 · agent');
    for (const s of ['poet', 'opus', 'high', 'Answer in rhyme.', 'from the project library', 'inherited']) expect(p.text()).toContain(s);
    // Another agent, far down the list, by typing.
    await sleep(600);
    await p.click({ x: p.find('[ poet').x + 3, y: p.find('[ poet').y });
    await p.shows('type to search');
    p.type('helper_23');
    p.key('enter');
    await p.shows('[ helper_23');
    expect(agent()).toBe('poet');
    await p.click({ x: p.find('[ Apply ]').x + 3, y: p.find('[ Apply ]').y });
    await waitFor('agent changed', () => agent() === 'helper_23', 5000);
    expect((await cli(e, ['validate', file])).code).toBe(0);
    expect(JSON.parse(fs.readFileSync(lib, 'utf8'))).toEqual(want);
  }, 120_000);

  it('3b.3 · a live run shows cards and their states; a click on a gate opens its card and decides nothing', async () => {
    const wf = {
      version: 1, name: 'wf', agents: { coder: { provider: 'claude' } },
      nodes: [{ id: 'start', type: 'start' }, { id: 'work', type: 'agent', agent: 'coder', prompt: '{{run.input}}' }, { id: 'sign', type: 'gate' }, { id: 'done', type: 'end', outcome: 'completed' }],
      edges: [{ from: 'start.out', to: 'work' }, { from: 'work.done', to: 'sign' }, { from: 'sign.approved', to: 'done' }, { from: 'sign.rejected', to: 'done' }],
    };
    const e = makeEnv('p3b-run', wf, { work: { delay: 0.3 } });
    const run = 'shapes';
    cleanups.push(() => teardown(e, run));
    const started = await cli(e, ['run', 'wf', '--input', 'x', '--run-id', run]);
    expect(started.code, started.stderr).toBe(0);
    const p = open(e, ['canvas', '--run', run]);
    await p.shows('◆ your call', 30_000);
    const text = p.text();
    for (const s of ['○', '◎', '◇ sign', '⚠ you', '◉ work', /✓ \d+s/]) expect(text).toMatch(s);
    await p.click(p.find('◇ sign'));
    await p.shows('◇ your decision · iter 1');
    await sleep(500);
    expect(events(e, run).filter((x) => x.t === 'gate_decided')).toEqual([]);
    p.type('y');
    await p.shows('Enter · ');
    await sleep(2100); // pressed again, not held down
    expect(events(e, run).filter((x) => x.t === 'gate_decided')).toEqual([]);
    p.type('y');
    await waitFor('approved by key', () => events(e, run).some((x) => x.t === 'gate_decided'), 15_000);
    await waitFor('run ended', () => events(e, run).some((x) => x.t === 'run_ended'), 30_000);
  }, 120_000);

  it('3b.4 · REX_WF_PIXELS: 0 and auto start in cells, 1 in pixels; g switches any of them, text always stays', async ({ task }) => {
    const e = makeEnv('p3b-px', plain, {}, {}, (repo) => fs.writeFileSync(path.join(repo, '.rex-wf', 'workflows', 'duo.json'), JSON.stringify(generateWorkflow('solo', {}), null, 2)));
    const file = path.join(e.repo, '.rex-wf', 'workflows', 'duo.json');
    const bytes = fs.readFileSync(file, 'utf8');
    const above = (p: Pane) => p.text().trimEnd().split('\n').slice(2, -2).join('\n'); // the graph alone
    const outline = /[╭╮╰╯╱╲║═]/;
    for (const mode of ['0', 'auto', '1']) {
      const p = open(e, ['canvas', '--edit', 'duo'], { columns: 180, rows: 40 }, { REX_WF_PIXELS: mode });
      await p.shows('· editing', 20_000);
      await sleep(600);
      const cells = outline.test(above(p));
      if (mode !== '1') expect(cells, mode).toBe(true);
      p.type('g');
      await p.shows(/pixel tier|cells tier/);
      if (p.text().includes('pixel tier unavailable')) {
        task.meta.unexercised = 'the pixel half: the editor says that the pixel tier is unavailable on this server';
        expect(cells, `${mode} without pixels`).toBe(true);
        p.close();
        continue; // the other modes stay in cells too, and the file is as it was
      }
      if (mode === '1') {
        expect(cells, 'REX_WF_PIXELS=1 starts in pixels').toBe(false);
        p.type('g');
        await p.shows('pixel tier (g: back to cells)');
      }
      await waitFor(`${mode}: outlines are sprites`, () => !outline.test(above(p)), 5000);
      const t = above(p);
      expect(t).not.toMatch(/[─│┌┐└┘▶▲]{2,}|[─│]/);
      for (const s of ['○', '◎', '◉ worker', '>_ test', '◇ land_gate']) expect(t).toContain(s);
      p.type('g');
      await waitFor(`${mode}: cells back`, () => outline.test(above(p)), 5000);
      p.close();
    }
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
  }, 120_000);
});
