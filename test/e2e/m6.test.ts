/**
 * M6 acceptance (DESIGN-M6 §8, test 77) on the isolated Rex server: author
 * start → agent → shell → gate → report → done in `rex-wf canvas --edit` with the mouse only
 * (block.event press / motion / release in cells), insert on an edge, pan and fit, double-click to
 * inspect, Undo / Redo / Layout from the toolbar, Validate and Run ▶. Every cell comes from
 * `rex capture`; the only typed text is the run's task.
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

interface Cell {
  x: number;
  y: number;
}

/** Screen rows as code-point arrays (an index is a column: the editor's glyphs are all one cell wide). */
const rows = (b: string): string[][] => capture(b).split('\n').map((l) => [...l]);
const ruleRow = (rs: string[][]) => rs.findLastIndex((r) => /^─{20,}/.test(r.join('')));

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

/** A node box's title cell (`<icon> <id>`). */
function titleCell(b: string, id: string): Cell {
  const rs = rows(b);
  for (let y = 0; y < rs.length; y++) {
    const r = rs[y]!;
    for (let x = 0; x + id.length + 2 <= r.length; x++)
      if (/[◉$◇≡⊕▶■]/.test(r[x]!) && r[x + 1] === ' ' && r.slice(x + 2, x + 2 + id.length).join('') === id && !/[\w]/.test(r[x + 2 + id.length] ?? ' ') && x >= 13) return { x, y };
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

/** A toolbox row (left of the graph): `◉ Agent`, `$ Shell`, … */
function toolCell(b: string, label: string): Cell {
  const c = findText(b, label, 13);
  if (!c) throw new Error(`toolbox ${label} not on screen:\n${capture(b)}`);
  return c;
}

/**
 * A `─` cell on the line leaving `id`'s right side (cells tier): on the box's rows, past its right
 * border (`│ ║ ├ ╟`), the middle of the first run of ≥ 3 `─`.
 */
function lineAfter(b: string, id: string): Cell {
  const t = titleCell(b, id);
  const rs = rows(b);
  for (const dy of [0, 1, -1, 2]) {
    const r = rs[t.y + dy];
    if (!r) continue;
    let x = t.x;
    while (x < r.length && !/[│║├╟]/.test(r[x]!)) x++;
    x++;
    let n = 0;
    while (r[x + n] === '─') n++;
    if (n >= 3) return { x: x + Math.floor(n / 2), y: t.y + dy };
  }
  throw new Error(`no line after ${id}:\n${capture(b)}`);
}

/** A blank cell of the graph with blank neighbours, away from every box and line. */
function emptyCell(b: string, o: { minX?: number; maxX?: number } = {}): Cell {
  const rs = rows(b);
  const rule = ruleRow(rs);
  for (let y = rule - 3; y > 2; y--)
    for (let x = o.minX ?? 20; x < (o.maxX ?? 150); x++) {
      let blank = true;
      for (let dy = -2; dy <= 2 && blank; dy++) for (let dx = -4; dx <= 4 && blank; dx++) blank = (rs[y + dy]?.[x + dx] ?? ' ') === ' ';
      if (blank) return { x, y };
    }
  throw new Error(`no empty canvas:\n${capture(b)}`);
}

describe.skipIf(!ok)('M6 acceptance (isolated Rex server)', () => {
  it('M6 acceptance (isolated Rex server): authors start→agent→shell→gate→report→done by mouse, inserts on an edge, pans/fits, double-click inspects, Undo/Redo, Validate and Run ▶', async () => {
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
    const button = (label: string): Cell => {
      const c = findText(ed, label);
      if (!c || c.y !== 0) throw new Error(`no toolbar button ${label}:\n${capture(ed)}`);
      return { x: c.x + 2, y: 0 };
    };
    type Wf = { nodes: { id: string; type: string; ui?: { x: number; y: number } }[]; edges: { from: string; to: string; loop?: boolean }[] };
    const saved = () => JSON.parse(fs.readFileSync(file, 'utf8')) as Wf;
    const hasEdges = (...want: string[]) => () => {
      const got = saved().edges.map((x) => `${x.from}->${x.to}`);
      return want.every((w) => got.includes(w));
    };
    /** Toolbar Layout, waiting for the new positions to be saved (lays the next drop target out cleanly). */
    const layout = async () => {
      const pre = JSON.stringify(saved().nodes.map((n) => n.ui));
      await click(button('[ Layout ]'));
      await waitFor('layout saved', () => JSON.stringify(saved().nodes.map((n) => n.ui)) !== pre || null, 5000).catch(() => undefined);
      await sleep(1600); // never a double click with the next click
    };

    // 1. Up, with the toolbar.
    await waitFor('editor up', () => capture(ed).includes('editing m6.json') && capture(ed).includes('[ Run ▶ ]'), 20_000);
    expect(fs.existsSync(file)).toBe(true);
    expect(capture(ed)).toContain('Add nodes «');

    // 2. ◉ Agent onto the start → done line.
    await drag(toolCell(ed, '◉ Agent'), lineAfter(ed, 'start'));
    await waitFor('agent inserted', hasEdges('start.out->agent_1', 'agent_1.done->done'), 5000);
    expect(saved().edges).toHaveLength(2);
    await layout();

    // 3. $ Shell onto empty canvas, then the (unconnected) shell_1 onto the agent_1 → done line.
    await drag(toolCell(ed, '$ Shell'), emptyCell(ed, { minX: 40 }));
    await waitFor('shell added', () => saved().nodes.some((n) => n.id === 'shell_1' && n.ui), 5000);
    expect(saved().edges).toHaveLength(2);
    await drag(titleCell(ed, 'shell_1'), lineAfter(ed, 'agent_1'), { steps: 8 });
    await waitFor('shell inserted', hasEdges('agent_1.done->shell_1', 'shell_1.ok->done'), 5000);
    await layout();

    // 4. ◇ Gate onto the shell_1 → done line.
    await drag(toolCell(ed, '◇ Gate'), lineAfter(ed, 'shell_1'));
    await waitFor('gate inserted', hasEdges('shell_1.ok->gate_1', 'gate_1.approved->done'), 5000);
    await layout();

    // 5. ≡ Report onto empty canvas; gate_1's free ● (rejected) onto it; report_1's ● onto done.
    await drag(toolCell(ed, '≡ Report'), emptyCell(ed, { minX: 60 }));
    await waitFor('report added', () => saved().nodes.some((n) => n.id === 'report_1'), 5000);
    const gt = titleCell(ed, 'gate_1');
    const dot = (() => {
      const rs = rows(ed);
      for (const dy of [0, 1, -1, 2]) {
        const r = rs[gt.y + dy] ?? [];
        for (let x = gt.x; x < r.length - 2; x++) if (/[║╟]/.test(r[x]!) && r[x + 1] === '─' && r[x + 2] === '●') return { x: x + 2, y: gt.y + dy };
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
        for (let x = t.x; x < r.length - 2; x++) if (/[│├]/.test(r[x]!) && r[x + 1] === '─' && r[x + 2] === '●') return { x: x + 2, y: t.y + dy };
      }
      throw new Error(`no free handle on report_1:\n${capture(ed)}`);
    })();
    await drag(rdot, titleCell(ed, 'done'));
    await waitFor('report → done', hasEdges('report_1.out->done'), 5000);
    expect(saved().nodes.map((n) => n.id).sort()).toEqual(['agent_1', 'done', 'gate_1', 'report_1', 'shell_1', 'start']);
    await sleep(500);

    // 6. Pan: empty canvas 10 columns left moves every title 10 columns left; the file is untouched.
    const bytes = fs.readFileSync(file, 'utf8');
    const before = titleCell(ed, 'done');
    const from = emptyCell(ed, { minX: 40 });
    await drag(from, { x: from.x - 10, y: from.y }, { steps: 5 });
    await waitFor('panned', () => titleCell(ed, 'done').x === before.x - 10, 5000);
    expect(titleCell(ed, 'done').y).toBe(before.y);
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    await click(button('[ Fit ]'));
    await waitFor('all six visible', () => ['start', 'agent_1', 'shell_1', 'gate_1', 'report_1', 'done'].every((id) => visible(ed, id)), 5000);
    await sleep(1600);

    // 7. Double-click gate_1 inspects it; a click on empty canvas closes the inspector.
    const g1 = titleCell(ed, 'gate_1');
    ev(session, ed, 'press', g1);
    ev(session, ed, 'release', g1);
    ev(session, ed, 'press', g1);
    ev(session, ed, 'release', g1);
    await waitFor('inspector', () => capture(ed).includes('Inspect gate_1 (gate)'), 5000);
    await sleep(1600);
    await click(emptyCell(ed, { minX: 20, maxX: 120 }));
    await waitFor('inspector closed', () => !capture(ed).includes('Inspect gate_1'), 5000);
    await sleep(1600);

    // 8. Layout changes the positions; Undo restores the exact file; Redo re-applies it.
    const pre = fs.readFileSync(file, 'utf8');
    const preUi = JSON.stringify(saved().nodes.map((n) => [n.id, n.ui]));
    await click(button('[ Layout ]'));
    await waitFor('layout saved', () => JSON.stringify(saved().nodes.map((n) => [n.id, n.ui])) !== preUi, 5000);
    const post = await waitFor('layout settled', async () => {
      const a = fs.readFileSync(file, 'utf8');
      await sleep(400);
      return a === fs.readFileSync(file, 'utf8') ? a : null;
    });
    await click(button('[ Undo ]'));
    await waitFor('undo saved', () => fs.readFileSync(file, 'utf8') === pre, 5000);
    await click(button('[ Redo ]'));
    await waitFor('redo saved', () => fs.readFileSync(file, 'utf8') === post, 5000);
    await sleep(1600);

    // 9. Validate: valid, or a diagnostics menu whose first row (clicked) closes it and selects.
    await click(button('[ Validate ]'));
    const verdict = await waitFor('validated', () => (capture(ed).includes('valid ✓') ? 'valid' : capture(ed).includes('[1] ') ? 'menu' : null), 5000);
    if (verdict === 'menu') {
      const row = findText(ed, '[1] ')!;
      await click({ x: row.x + 4, y: row.y });
      await waitFor('menu closed', () => !capture(ed).includes('[1] '), 5000);
    }
    execFileSync(BIN, ['validate', file], { cwd: e.repo, env: e.env, encoding: 'utf8' });

    // 10. Run ▶ → task (typed) → [Enter] ok → [Enter/S] Start → the run starts.
    await click(button('[ Run ▶ ]'));
    await waitFor('run prompt', () => capture(ed).includes('Run it: task input'), 10_000);
    typeKeys(ed, 'make it so');
    await waitFor('task typed', () => capture(ed).includes('make it so'), 5000);
    const okBtn = findText(ed, '[Enter] ok')!;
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
    await pixelCheck(e, open, ev);
  }, 300_000);
});

async function pixelCheck(
  e: Env,
  open: (name: string, extra?: Record<string, string>) => { session: string; ed: string },
  ev: (s: string, b: string, action: 'press' | 'motion' | 'release', c: Cell) => string,
): Promise<void> {
  const { session, ed } = open('m6p', { REX_WF_PIXELS: '1' });
  const file = path.join(e.repo, '.rex-wf', 'workflows', 'm6p.json');
  await waitFor('pixel editor up', () => capture(ed).includes('editing m6p.json'), 20_000);
  await sleep(800);
  // No Kitty graphics on this server: the editor stays in cells (decoupled tier); nothing to check.
  if (/[╭╮╰╯]/.test(capture(ed))) {
    console.warn('m6 pixel sub-check: pixel tier unavailable on this server (editor stayed in cells), skipped');
    return;
  }
  const s = titleCell(ed, 'start');
  const d = titleCell(ed, 'done');
  const target = { x: Math.round((s.x + 8 + d.x) / 2), y: s.y }; // the start → done line runs on the title row
  const tool = toolCell(ed, '◉ Agent');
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
  const lines = screen.split('\n');
  const above = lines.slice(0, lines.findLastIndex((l) => /^─{20,}/.test(l))).join('\n');
  expect(above).not.toMatch(/[─│┌┐└┘▶▲]{2,}|[─│]/);
}
