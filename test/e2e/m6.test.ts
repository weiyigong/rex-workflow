/**
 * M6 acceptance (DESIGN-M6 §8, test 77) on the isolated Rex server: author
 * start → agent → shell → gate → report → done in `rex-wf canvas --edit`, insert a step on a line, pan and
 * fit, open a step's form, undo, redo, lay out, validate and run.
 *
 * Every step and line is made with the mouse alone (block.event press / motion / release in cells), out of the
 * toolbox. UX.6 has no toolbar: undo and run are clicked on the last row, and what has no place there is a key
 * (`t` toolbox, `0` fit, `U` redo, `L` layout, `V` validate). The only text typed is the task of the run.
 * Every cell comes from `rex capture`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BIN, SERVER, type Env, events, isolatedServerOk, makeEnv, teardown, waitFor } from './harness.ts';

const ok = isolatedServerOk();
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const rex = (args: string[], input?: string) => execFileSync('rex', ['-S', SERVER, '--autostart=false', ...args], { encoding: 'utf8', input, timeout: 15_000 });
const capture = (b: string) => rex(['capture', '-s', b, '-b', b]);
const typeKeys = (b: string, text: string) => rex(['send', '-s', b, '-b', b, text]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const TOOLBOX = 19; // columns of the open toolbox

interface Cell {
  x: number;
  y: number;
}

/** Screen rows as code-point arrays (an index is a column: the editor's glyphs are all one cell wide). */
const rows = (b: string): string[][] => capture(b).split('\n').map((l) => [...l]);
/** The info line, right under the graph. */
const infoRow = (rs: string[][]) => rs.findLastIndex((r) => r.join('').trim()) - 1;
/** Markers have no name on the canvas. */
const MARKS: Record<string, string> = { start: '○', done: '◎', report_1: '≡' };

/** The first cell where `text` starts (rows top-down), optionally only left of column `maxX`. */
function findText(b: string, text: string, maxX = Infinity): Cell | null {
  const rs = rows(b);
  const want = [...text];
  for (let y = 0; y < rs.length; y++) {
    const r = rs[y]!;
    for (let x = 0; x + want.length <= r.length && x < maxX; x++) if (want.every((c, i) => r[x + i] === c)) return { x, y };
  }
  return null;
}

/** The first cell of a node's name, or its marker. */
function titleCell(b: string, node: string): Cell {
  const rs = rows(b);
  const id = MARKS[node] ?? node;
  for (let y = 2; y < infoRow(rs); y++) {
    const r = rs[y]!;
    for (let x = TOOLBOX; x + id.length <= r.length; x++)
      if (r.slice(x, x + id.length).join('') === id && !/\w/.test(r[x - 1] ?? ' ') && !/\w/.test(r[x + id.length] ?? ' ')) return { x, y };
  }
  throw new Error(`${id} not on screen:\n${capture(b)}`);
}
const visible = (b: string, id: string) => {
  try {
    titleCell(b, id);
    return true;
  } catch {
    return false;
  }
};

/** A toolbox row (left of the graph): `Agent`, `Command`, … */
function toolCell(b: string, label: string): Cell {
  const c = findText(b, label, TOOLBOX);
  if (!c) throw new Error(`toolbox ${label} not on screen:\n${capture(b)}`);
  return c;
}

/** A cell in the middle of the way from `id` to the next step. */
function lineAfter(b: string, id: string): Cell {
  const t = titleCell(b, id);
  const r = rows(b)[t.y]!;
  const x = r.findIndex((ch, i) => i > t.x && ch === '─' && /[─+]/.test(r[i + 1] ?? ''));
  if (x < 0) throw new Error(`no line after ${id}:\n${capture(b)}`);
  return { x: x + 1, y: t.y };
}

/** A blank cell of the graph with blank neighbours, away from every box and line. */
function emptyCell(b: string, o: { minX?: number; maxX?: number } = {}): Cell {
  const rs = rows(b);
  for (let y = infoRow(rs) - 3; y > 3; y--)
    for (let x = o.minX ?? 20; x < (o.maxX ?? 150); x++) {
      let blank = true;
      for (let dy = -2; dy <= 2 && blank; dy++) for (let dx = -4; dx <= 4 && blank; dx++) blank = (rs[y + dy]?.[x + dx] ?? ' ') === ' ';
      if (blank) return { x, y };
    }
  throw new Error(`no empty canvas:\n${capture(b)}`);
}

describe.skipIf(!ok)('M6 acceptance (isolated Rex server)', () => {
  it('M6 acceptance (isolated Rex server): authors start→agent→shell→gate→report→done by mouse, inserts on an edge, pans/fits, opens a form, undoes, redoes, validates and runs', async ({ task }) => {
    const e = makeEnv('m6', { version: 1, name: 'wf', nodes: [{ id: 'start', type: 'start' }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'done' }] }, { agent_1: { delay: 0.3 } });
    const env = Object.fromEntries(Object.entries({ ...e.env, REX_WF_DOUBLE_CLICK_MS: '1500' }).filter(([k, v]) => v !== undefined && /^(REX_WF_|REX_SERVER|FAKE_|PATH|HOME|SHELL|TERM|USER|LANG)/.test(k))) as Record<string, string>;
    const open = (name: string, extra: Record<string, string> = {}) => {
      const out = rex(['api', 'call', 'session.create', '-'], JSON.stringify({
        label: `m6 ${name} ${path.basename(e.dir)}`,
        initial_windows: [{ window_label: 'edit', layout: { block: { flavor: 'com.superlogical.terminal.shell', label: 'editor', options: { command: [BIN, 'canvas', '--edit', name], cwd: e.repo, env: { ...env, ...extra }, size: { columns: 180, rows: 45 }, exit: { on_completion: false } } } } }],
      }));
      const r = JSON.parse(out) as { session_id: string; initial_windows?: { block_ids: string[] }[] };
      cleanups.push(() => {
        try {
          rex(['kill', r.session_id]);
        } catch {
          /* gone */
        }
      });
      return { session: r.session_id, ed: r.initial_windows![0]!.block_ids[0]! };
    };
    const { session, ed } = open('m6');
    const file = path.join(e.repo, '.rex-wf', 'workflows', 'm6.json');
    const ev = (s: string, b: string, action: 'press' | 'motion' | 'release', c: Cell) =>
      rex(['api', 'call', '-s', s, 'block.event', '-'], JSON.stringify({ session_id: s, block_id: b, event: { type: 'mouse', payload: { action, button: 'left', buttons: { left: action !== 'release' }, x: c.x, y: c.y } } }));
    const drag = async (from: Cell, to: Cell, o: { steps?: number; s?: string; b?: string; hold?: boolean } = {}) => {
      const s = o.s ?? session;
      const b = o.b ?? ed;
      const steps = o.steps ?? 5;
      ev(s, b, 'press', from);
      for (let i = 1; i <= steps; i++) ev(s, b, 'motion', { x: Math.round(from.x + ((to.x - from.x) * i) / steps), y: Math.round(from.y + ((to.y - from.y) * i) / steps) });
      if (!o.hold) ev(s, b, 'release', to);
      await sleep(300);
    };
    const click = async (c: Cell, o: { s?: string; b?: string } = {}) => {
      ev(o.s ?? session, o.b ?? ed, 'press', c);
      ev(o.s ?? session, o.b ?? ed, 'release', c);
      await sleep(300);
    };
    /** A key on the bottom line. */
    const hint = (label: string): Cell => {
      const c = findText(ed, label);
      if (!c || c.y !== infoRow(rows(ed)) + 1) throw new Error(`no key ${label}:\n${capture(ed)}`);
      return c;
    };
    type Wf = { nodes: { id: string; type: string; ui?: { x: number; y: number } }[]; edges: { from: string; to: string; loop?: boolean }[] };
    const saved = () => JSON.parse(fs.readFileSync(file, 'utf8')) as Wf;
    const hasEdges = (...want: string[]) => () => {
      const got = saved().edges.map((x) => `${x.from}->${x.to}`);
      return want.every((w) => got.includes(w));
    };
    /** Every edit lays the graph out by itself; Fit brings the next drop target into view. */
    const layout = async () => {
      typeKeys(ed, '0');
      await sleep(1600); // never a double click with the next click
    };

    // 1. Up, with its keys.
    await waitFor('editor up', () => capture(ed).includes('m6 · editing') && capture(ed).includes('r run'), 20_000);
    expect(fs.existsSync(file)).toBe(true);
    expect(capture(ed)).not.toContain('Add nodes');
    typeKeys(ed, 't');
    await waitFor('toolbox', () => capture(ed).includes('Add nodes «'), 5000);

    // 2. Agent onto the start → done line.
    await drag(toolCell(ed, '◉  Agent'), lineAfter(ed, 'start'));
    await waitFor('agent inserted', hasEdges('start.out->agent_1', 'agent_1.done->done'), 5000);
    expect(saved().edges).toHaveLength(2);
    await layout();

    // 3. Command onto empty canvas, then the (unconnected) command_1 onto the agent_1 → done line.
    await drag(toolCell(ed, '>_ Command'), emptyCell(ed, { minX: 40 }));
    await waitFor('command added', () => saved().nodes.some((n) => n.id === 'command_1'), 5000);
    expect(saved().edges).toHaveLength(2);
    await drag(titleCell(ed, 'command_1'), lineAfter(ed, 'agent_1'), { steps: 8 });
    await waitFor('command inserted', hasEdges('agent_1.done->command_1', 'command_1.ok->done'), 5000);
    await layout();

    // 4. Human Gate onto the command_1 → done line.
    await drag(toolCell(ed, '◇  Human Gate'), lineAfter(ed, 'command_1'));
    await waitFor('gate inserted', hasEdges('command_1.ok->gate_1', 'gate_1.approved->done'), 5000);
    await layout();

    // 5. Report onto empty canvas; gate_1's free ● (rejected) onto it; report_1's ● onto done.
    await drag(toolCell(ed, '≡  Report'), emptyCell(ed, { minX: 60 }));
    await waitFor('report added', () => saved().nodes.some((n) => n.id === 'report_1'), 5000);
    const gt = titleCell(ed, 'gate_1');
    const dot = (() => {
      const rs = rows(ed);
      for (const dy of [0, 1, -1, 2]) {
        const r = rs[gt.y + dy] ?? [];
        for (let x = gt.x; x < r.length - 2; x++) if (/[│├]/.test(r[x]!) && r[x + 1] === '─' && r[x + 2] === '●') return { x: x + 2, y: gt.y + dy };
      }
      throw new Error(`no free handle on gate_1:\n${capture(ed)}`);
    })();
    const rp = titleCell(ed, 'report_1');
    await drag(dot, rp, { steps: 5, hold: true });
    const mid = capture(ed);
    expect(mid).toContain('Connect gate_1.rejected →');
    expect(mid).toContain('◆');
    ev(session, ed, 'release', rp);
    await waitFor('gate rejected → report', hasEdges('gate_1.rejected->report_1'), 5000);
    // report_1 was dropped low on the canvas, where the line into it can run over its free handle's
    // `─●` cells (a handle only draws on blank cells): lay out so its ● is visible to find.
    await layout();
    const rdot = (() => {
      const rs = rows(ed);
      const t = titleCell(ed, 'report_1');
      for (const dy of [0, 1, -1, 2]) {
        const r = rs[t.y + dy] ?? [];
        for (let x = t.x; x < r.length - 2; x++) if (r[x] === '≡' && r[x + 1] === '─' && r[x + 2] === '●') return { x: x + 2, y: t.y + dy };
      }
      throw new Error(`no free handle on report_1:\n${capture(ed)}`);
    })();
    await drag(rdot, titleCell(ed, 'done'));
    await waitFor('report → done', hasEdges('report_1.out->done'), 5000);
    expect(saved().nodes.map((n) => n.id).sort()).toEqual(['agent_1', 'command_1', 'done', 'gate_1', 'report_1', 'start']);
    // Structured layout: the file holds no positions, whatever the pane.
    expect(saved().nodes.every((n) => !n.ui)).toBe(true);
    await sleep(500);

    // 6. Pan: empty canvas 10 columns left moves every title 10 columns left; the file is untouched.
    const bytes = fs.readFileSync(file, 'utf8');
    const before = titleCell(ed, 'done');
    const from = emptyCell(ed, { minX: 40 });
    await drag(from, { x: from.x - 10, y: from.y }, { steps: 5 });
    await waitFor('panned', () => titleCell(ed, 'done').x === before.x - 10, 5000);
    expect(titleCell(ed, 'done').y).toBe(before.y);
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    typeKeys(ed, '0');
    await waitFor('all six visible', () => ['start', 'agent_1', 'command_1', 'gate_1', 'report_1', 'done'].every((id) => visible(ed, id)), 5000);
    await sleep(1600);

    // 7. A click on gate_1 opens its form; a click on empty canvas closes it.
    await click(titleCell(ed, 'gate_1'));
    await waitFor('form', () => capture(ed).includes('gate_1 · human gate'), 5000);
    await sleep(1600);
    await click(emptyCell(ed, { minX: 20, maxX: 95 }));
    await waitFor('form closed', () => !capture(ed).includes('gate_1 · human gate'), 5000);
    await sleep(1600);

    // 8. Undo takes the last edit back whole; Redo restores the exact file; Layout has nothing to move.
    const post = fs.readFileSync(file, 'utf8');
    await click(hint('u undo'));
    await waitFor('undo saved', () => !hasEdges('report_1.out->done')(), 5000);
    typeKeys(ed, 'U');
    await waitFor('redo saved', () => fs.readFileSync(file, 'utf8') === post, 5000);
    typeKeys(ed, 'L');
    await sleep(1600);
    expect(fs.readFileSync(file, 'utf8')).toBe(post);

    // 9. Validate: valid, or a diagnostics menu whose first row (clicked) closes it and selects.
    typeKeys(ed, 'V');
    const verdict = await waitFor('validated', () => (capture(ed).includes('valid ✓') ? 'valid' : capture(ed).includes('[1] ') ? 'menu' : null), 5000);
    if (verdict === 'menu') {
      const row = findText(ed, '[1] ')!;
      await click({ x: row.x + 4, y: row.y });
      await waitFor('menu closed', () => !capture(ed).includes('[1] '), 5000);
    }
    execFileSync(BIN, ['validate', file], { cwd: e.repo, env: e.env, encoding: 'utf8' });

    // 10. `r run` → task (typed) → enter ok → [Enter/S] Start → the run starts.
    await click(hint('r run'));
    await waitFor('run prompt', () => capture(ed).includes('Run it: task input'), 10_000);
    typeKeys(ed, 'make it so');
    await waitFor('task typed', () => capture(ed).includes('make it so'), 5000);
    const okBtn = findText(ed, 'enter ok')!;
    await click({ x: okBtn.x + 1, y: okBtn.y });
    await waitFor('launch confirmation', () => capture(ed).includes('[Enter/S] Start'), 15_000);
    const start = findText(ed, '[Enter/S] Start')!;
    await click({ x: start.x + 1, y: start.y });
    const runsDir = path.join(e.repo, '.rex-wf', 'runs');
    const runId = await waitFor('run created', () => (fs.existsSync(runsDir) ? fs.readdirSync(runsDir)[0] : undefined), 30_000);
    cleanups.push(() => teardown(e, runId));
    await waitFor('run started', () => events(e, runId).find((x) => x.t === 'run_started'), 30_000);
    const spawned = await waitFor('agent spawned', () => events(e, runId).find((x) => x.t === 'spawn_done'), 30_000);
    expect((spawned as { argv: string[] }).argv[0]).toMatch(/fake-agent\.mjs$/);

    // 11. Pixel tier: the toolbox drop works and the idle screen has no line glyphs above the rule.
    const gap = await pixelCheck(e, open, ev);
    if (gap) task.meta.unexercised = gap;
  }, 300_000);
});

async function pixelCheck(
  e: Env,
  open: (name: string, extra?: Record<string, string>) => { session: string; ed: string },
  ev: (s: string, b: string, action: 'press' | 'motion' | 'release', c: Cell) => string,
): Promise<string | null> {
  const { session, ed } = open('m6p', { REX_WF_PIXELS: '1' });
  const file = path.join(e.repo, '.rex-wf', 'workflows', 'm6p.json');
  await waitFor('pixel editor up', () => capture(ed).includes('m6p · editing'), 20_000);
  await sleep(800);
  typeKeys(ed, 't');
  await sleep(300);
  // No Kitty graphics on this server: the editor stays in cells (decoupled tier); nothing to check.
  if (/[╭╮╰╯]/.test(capture(ed))) {
    return 'the pixel check at the end: this server has no Kitty graphics, so the editor stayed in cells';
  }
  const s = titleCell(ed, 'start');
  const d = titleCell(ed, 'done');
  const target = { x: Math.round((s.x + d.x) / 2), y: s.y }; // on the start → done line
  const tool = toolCell(ed, '◉  Agent');
  ev(session, ed, 'press', tool);
  for (let i = 1; i <= 5; i++) ev(session, ed, 'motion', { x: Math.round(tool.x + ((target.x - tool.x) * i) / 5), y: Math.round(tool.y + ((target.y - tool.y) * i) / 5) });
  ev(session, ed, 'release', target);
  await waitFor('pixel insert saved', () => {
    const got = (JSON.parse(fs.readFileSync(file, 'utf8')) as { edges: { from: string; to: string }[] }).edges.map((x) => `${x.from}->${x.to}`);
    return got.includes('start.out->agent_1') && got.includes('agent_1.done->done');
  }, 5000);
  await sleep(500);
  const screen = capture(ed);
  expect(screen).not.toMatch(/[╭╮╰╯]/);
  const above = screen.trimEnd().split('\n').slice(2, -2).join('\n');
  expect(above).toContain('◉ agent_1');
  expect(above).not.toMatch(/[─│┌┐└┘▶▲]{2,}|[─│]/);
  return null;
}
