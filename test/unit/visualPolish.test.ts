/** What a look at the real pixels found: text cut without a word, and fills that stop short or stick out. */
import { describe, expect, it } from 'vitest';
import { Screen } from '../../src/canvas/buffer.ts';
import { editorLayout } from '../../src/canvas/chrome.ts';
import { DecisionCard } from '../../src/canvas/decisionCard.ts';
import { DecisionModel } from '../../src/canvas/decisionModel.ts';
import { WorkflowDoc } from '../../src/canvas/editor.ts';
import { FormView } from '../../src/canvas/formView.ts';
import { commandLines, graphOfRun, signalFits, waitText } from '../../src/canvas/graphModel.ts';
import { drawRunList } from '../../src/canvas/listView.ts';
import { NodeFormModel } from '../../src/canvas/nodeFormModel.ts';
import { buildScene, drawGraph, palette } from '../../src/canvas/renderer.ts';
import { figureSpan, outlineGlyphs } from '../../src/canvas/shapes.ts';
import { drawEdit, editClick, editKey, newEdit } from '../../src/canvas/textEdit.ts';
import { commitsOver, landingText } from '../../src/engine/render.ts';
import type { NodeView } from '../../src/schema/ipc.ts';
import { decision, needs } from './helpers/decision.ts';
import { opts, savedFile } from './helpers/editorHarness.ts';
import { run, setupBlocks } from './helpers/plugin.ts';

const P = palette(true);
const sgrAt = (scr: Screen, x: number, y: number): string[] => {
  const s = (scr as unknown as { back: { sgr: string }[] }).back[y * scr.cols + x]!.sgr;
  return s.match(/[34]8;(?:5;\d+|2;\d+;\d+;\d+)|\d+/g) ?? [];
};
const bgAt = (scr: Screen, x: number, y: number): string | null => sgrAt(scr, x, y).find((s) => s.startsWith('48;')) ?? null;

describe('a line of text that is wider than its field', () => {
  const drawn = (text: string, focused: boolean, w = 16) => {
    const scr = new Screen(w + 2, 1);
    drawEdit(scr, P, { x: 1, y: 0, w, h: 1 }, newEdit(text), { multiline: false, focused, bg: P.selBg, fg: null });
    return scr.dump().split('\n')[0]!.slice(1).trimEnd();
  };

  it('shows its start and a … while it is not in use, and follows the cursor while it is', () => {
    expect(drawn('deployment_region', false)).toBe('deployment_regi…');
    expect(drawn('coverage_percent', false)).toBe('coverage_percent'); // it just fits
    expect(drawn('漢字漢字漢字漢字漢字', false)).toBe('漢字漢字漢字漢…');
    expect(drawn('deployment_region', true)).toMatch(/^ployment_region/);
  });
});

describe('a character of two columns', () => {
  it.each(['漢', '👩‍💻'])('%s: the cursor on it stays inside the field', (wide) => {
    const w = 34;
    const size = { multiline: false, width: w };
    for (const text of ['a'.repeat(33) + wide + 'bc', 'a'.repeat(32) + wide, wide.repeat(30)]) {
      const e = newEdit(text);
      const scr = new Screen(w + 2, 1);
      const draw = (focused: boolean) => {
        scr.fill(0, 0, w + 2, 1, '#');
        drawEdit(scr, P, { x: 1, y: 0, w, h: 1 }, e, { multiline: false, focused, bg: P.selBg, fg: null });
        expect([scr.get(0, 0), scr.get(w + 1, 0)], `${text} at ${e.pos}`).toEqual(['#', '#']);
      };
      draw(false);
      editClick(e, w - 1, 0, size, false); // on the …, or on the last character
      draw(true);
      if (text.endsWith('bc')) {
        expect(e.pos).toBe(33);
        expect(scr.get(w - 1, 0)).toBe(wide);
        // A click counts from what is drawn: on the character itself it changes nothing.
        editClick(e, w - 1, 0, size);
        expect(e.pos).toBe(33);
      }
      for (const name of ['home', 'end'] as const) {
        editKey(e, { kind: 'key', name, shift: false }, size);
        for (let i = 0; i < 40; i++) {
          draw(true);
          editKey(e, { kind: 'key', name: name === 'home' ? 'right' : 'left', shift: false }, size);
        }
      }
    }
  });
});

const FIELDS = ['coverage_percent', 'duration_seconds', 'deployment_region'];
const ONE_LINE = /Text .*Number .*True\/false .*Step +\[ ✕ \]/;
const LONE_X = /^[ │]*\[ ✕ \][ │]*$/;
function dataForm(w: number, fields = FIELDS) {
  const doc = WorkflowDoc.load(savedFile({
    version: 1, name: 'mine',
    nodes: [{ id: 'start', type: 'start' }, { id: 'w', type: 'wait', signal: 'ci.green', data_schema: Object.fromEntries(fields.map((k) => [k, { type: 'string' }])) }, { id: 'done', type: 'end' }],
    edges: [{ from: 'start.out', to: 'w' }, { from: 'w.received', to: 'done' }],
  }), { ...opts });
  const v = new FormView(new NodeFormModel(doc, 'w', { natives: () => [] }));
  const scr = new Screen(w, 60);
  const draw = () => (scr.clear(), v.draw(scr, P, { drawer: { x: 0, y: 0, w, h: 60 } }), scr.dump().split('\n'));
  return { v, scr, draw };
}

describe('the data fields of a step', () => {
  it('take one line each in the drawer of a wide editor, with their whole names', () => {
    for (const cols of [200, 214, 240, 400]) {
      const { draw } = dataForm(editorLayout(cols, 60, { toolbox: 'open', drawer: true, head: '' }).drawer!.w);
      const lines = draw();
      for (const k of FIELDS) expect(lines.find((l) => l.includes(k)), `${cols} ${k}\n${lines.join('\n')}`).toMatch(ONE_LINE);
    }
  });

  it('never leave the ✕ on a line of its own, however wide the drawer is', () => {
    for (let cols = 145; cols <= 260; cols++) {
      const { draw } = dataForm(editorLayout(cols, 60, { toolbox: 'open', drawer: true, head: '' }).drawer!.w);
      expect(draw().filter((l) => LONE_X.test(l)), `${cols}`).toEqual([]);
    }
  });

  it('nor in a popup, where the name gives up to four columns for all of it to stay on one line', () => {
    for (let cols = 40; cols <= 144; cols++) {
      const { v } = dataForm(90);
      const scr = new Screen(cols, 60);
      v.draw(scr, P);
      const lines = scr.dump().split('\n');
      expect(lines.filter((l) => LONE_X.test(l)), `${cols}`).toEqual([]);
      // From 88 on all of it fits; a name of 16 is whole at each of these widths, one of 17 from 89 on.
      for (const k of FIELDS) {
        const line = lines.find((l) => l.includes(k.slice(0, 15)))!;
        expect(ONE_LINE.test(line), `${cols} ${line}`).toBe(cols >= 88);
        if (cols >= 88) expect(line.includes(k), `${cols} ${line}`).toBe(k.length <= 16 || cols >= 89);
      }
    }
  });

  it('the one in use stays in view when the drawer gets narrower or wider, but one that was scrolled away from stays away', () => {
    const fields = Array.from({ length: 12 }, (_, i) => `field_${String(i).padStart(2, '0')}`);
    const H = 14;
    for (const [from, to] of [[200, 199], [199, 200]] as const) for (const k of fields) {
      const { v } = dataForm(90, fields);
      const lines = (cols: number, h = H) => {
        const { w } = editorLayout(cols, 60, { toolbox: 'open', drawer: true, head: '' }).drawer!;
        const scr = new Screen(w, H);
        v.draw(scr, P, { drawer: { x: 0, y: 0, w, h } });
        return scr.dump();
      };
      const wheel = (d: -1 | 1) => v.mouse({ x: 5, y: 5, button: 0, release: false, drag: false, wheel: d });
      lines(from);
      while (v.focus !== `data:${k}`) v.key({ kind: 'key', name: 'tab', shift: false });
      expect(lines(from)).toContain(k);
      for (const cols of [to, from, to]) expect(lines(cols), `${from} to ${cols}`).toContain(k);
      lines(to, 5); // too low for a form
      expect(lines(from)).toContain(k);
      for (let i = 0; i < 20; i++) (wheel(k < 'field_06' ? 1 : -1), lines(from));
      expect(lines(from)).not.toContain(k); // the same width: the wheel had its way
      // At the top there is the same whatever the width is.
      if (k >= 'field_06') expect(lines(to)).not.toContain(k);
    }
  });

  it('a click puts the cursor on the character that was drawn there', () => {
    const name = 'a_name_that_is_much_too_long_for_it';
    const { v, draw } = dataForm(90, [name]);
    const lines = draw();
    const y = lines.findIndex((l) => l.includes('a_name_that_is_much…'));
    const x = lines[y]!.indexOf('a_name');
    const click = (at: number) => v.mouse({ x: x + at, y, button: 0, release: false, drag: false, wheel: 0 });
    const pos = () => (v as unknown as { edits: Map<string, { pos: number }> }).edits.get(`data:${name}`)!.pos;
    click(7);
    expect([v.focus, pos()]).toEqual([`data:${name}`, 7]);
    // In use, it is scrolled to its cursor, and a click counts from there.
    v.key({ kind: 'key', name: 'end', shift: false });
    expect(draw()[y]).not.toContain('a_name');
    click(0);
    expect(pos()).toBe(name.length - 19);
  });
});

/** WCAG contrast of two colours of the 256-colour palette. */
function contrast(a: string, b: string): number {
  const light = (s: string) => {
    const n = Number(s.split(';')[2]);
    const cube = (i: number) => (i ? 55 + 40 * i : 0);
    const c = n >= 232 ? Array(3).fill(8 + 10 * (n - 232)) : [Math.floor((n - 16) / 36), Math.floor((n - 16) / 6) % 6, (n - 16) % 6].map(cube);
    const [r, g, bl] = c.map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl + 0.05;
  };
  const [x, y] = [light(a), light(b)];
  return Math.max(x, y) / Math.min(x, y);
}

const COMMAND = 'rex-wf signal --run r1 --started-at 2026-01-01T00:00:00.000Z --node ci --iter 1 --signal-id w-1 --data build=<string>';
const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const waiting = (o: Partial<NodeView> = {}, signal = 'ci.green'): NodeView =>
  ({ id: 'ci', type: 'wait', label: 'CI checks', status: 'waiting', iter: 1, started_at: '2026-01-01T00:00:00.000Z', finished_at: null, detail: '', wait: { signal, deadline: '2026-01-01T00:05:00.000Z', command: COMMAND }, ...o }) as NodeView;
const NOW = T0 + 133_000; // 2m47s before the deadline

describe('the Monitor', () => {
  it('fills the whole of a selected step, its command included, and nothing of another one', async () => {
    const t = await setupBlocks([run('r1', [waiting(), waiting({ id: 'other', label: 'Other' })])], { now: () => NOW });
    for (const [cols, rows] of [[46, 24], [46, 5], [100, 20]] as const) {
      const b = await t.open(`b${cols}x${rows}`, 'monitor', { run: 'r1' }, cols, rows);
      const { scr, p } = b.block as { scr: Screen; p: typeof P };
      const lines = b.lines();
      const first = b.line('CI checks') - 1;
      const other = b.line('Other') - 1;
      const end = other > 0 ? other : rows - 1;
      expect(end - first).toBeGreaterThan(2);
      const button = lines[first]!.search(/ (go to )?canvas /);
      for (let y = first; y < end; y++) for (let x = 0; x < (y === first ? button : cols); x++) expect(bgAt(scr, x, y), `${cols}x${rows} ${x},${y}`).toBe(p.selBg);
      if (other > 0) for (let y = other; y < rows - 1; y++) for (let x = 0; x < cols; x++) expect(bgAt(scr, x, y), `${cols}x${rows} ${x},${y}`).toBeNull();
    }
  });

  it('46×13: the signal and the time that is left both show, selected or not', async () => {
    const t = await setupBlocks([run('r1', [waiting(), waiting({ id: 'other', label: 'Other' })])], { now: () => NOW });
    const b = await t.open('small', 'monitor', { run: 'r1' }, 46, 13);
    const row = (name: string) => b.lines()[b.line(name) - 1]!;
    expect(row('CI checks')).toMatch(/^› ◷ CI checks ci\.green · 2m47s left +canvas$/);
    expect(row('Other')).toMatch(/Other ci\.green · 2m47s left/);
    await b.click(44, b.line('CI checks'));
    expect(t.went).toEqual([['open', 'small', 'r1/ci']]);
    // To the left of the short button is the row, not what a long one would cover.
    await b.call('select', { key: 'r1/other' });
    await b.click(34, b.line('CI checks'));
    expect((await b.list()).selected).toBe('r1/ci');
    expect(t.went).toHaveLength(1);
  });

  it('buttons say where they go in full only where there is room', async () => {
    const t = await setupBlocks([run('r1', [waiting(), { id: 'a', label: 'Coder', status: 'working', started_at: '2026-01-01T00:00:00.000Z', block_id: 'block:a' }, { id: 'g', type: 'gate', label: 'Plan', status: 'waiting on you' }])], { now: () => NOW });
    for (const [cols, said] of [[59, [' canvas ', ' pane ', ' decide ']], [60, [' go to canvas ', ' go to pane ', ' decide ']]] as const) {
      const b = await t.open(`w${cols}`, 'monitor', { run: 'r1' }, cols, 20);
      for (const [i, name] of ['CI checks', 'Coder', 'Plan'].entries()) {
        const { key } = (await b.list()).items[i];
        await b.call('select', { key });
        expect(b.screen()).toContain(name);
        const row = b.lines()[b.line(name) - 1]!.padEnd(cols);
        expect(row.endsWith(` ${said[i]}`), row).toBe(true);
        expect(row.includes('go to')).toBe(said[i]!.includes('go to'));
      }
    }
  });

  it('leaves out how long it has waited only in its own narrow rows: the List of a canvas always says it', async () => {
    const n = waiting({ started_at: '2026-01-01T00:00:00.000Z', wait: { signal: 'deployment.production.eu-west-1.finished', deadline: '2026-01-01T00:25:00.000Z', command: COMMAND } });
    const now = T0 + 733_000;
    for (const cols of [80, 60, 46]) {
      const scr = new Screen(cols, 2);
      drawRunList(scr, P, { x: 0, y: 0, w: cols, h: 2 }, { cursor: 0, scroll: 0 }, [{ ...n, selectable: true }], now);
      expect(scr.dump(), `${cols}`).toMatch(/12m13s CI checks deploy.*… · 12m47s left/);
    }
    const t = await setupBlocks([run('r1', [n])], { now: () => now });
    const b = await t.open('m', 'monitor', { run: 'r1' }, 46, 13);
    const row = b.lines()[b.line('CI checks') - 1]!;
    expect(row).toMatch(/◷ CI checks d.*… · 12m47s left/);
    expect(row).not.toContain('12m13s');
  });

  it.each(['left', 'no', 'time', 'limit', 'm'])('a signal named %s is not taken for the words after it', async (signal) => {
    const at = (deadline: string | null) => waiting({ wait: { signal, deadline, command: COMMAND } });
    const n = at('2026-01-01T00:25:00.000Z');
    const now = T0 + 733_000;
    const t = await setupBlocks([run('r1', [n])], { now: () => now });
    const b = await t.open('m', 'monitor', { run: 'r1' }, 46, 13);
    expect(b.lines()[b.line('CI checks') - 1]).toContain(` ${signal} · 12m47s left`);
    for (const x of [n, at(null)]) for (let w = 1; w < 40; w++) {
      const text = waitText(x, now, w)!;
      expect(signalFits(x, now, w), `${w} ${text}`).toBe(new RegExp(`^(for signal )?${signal} `).test(text));
    }
  });

  it('a scroll mark is never put over the time that is left', async () => {
    const working = (id: string): Partial<NodeView> => ({ id, label: id, status: 'working', started_at: '2026-01-01T00:00:00.000Z' });
    const t = await setupBlocks([run('r1', [working('first'), waiting({}, 'deployment.production.eu-west-1.finished'), working('last')])], { now: () => NOW });
    // Its own command is below it: only a block with room for that and one step more has it at the top.
    for (const [rows, select, mark] of [[4, 'first', '↓'], [commandLines(COMMAND, 40).length + 4, 'last', '↑']] as const) {
      const b = await t.open(`b${rows}`, 'monitor', { run: 'r1' }, 46, rows);
      await b.call('select', { key: `r1/${select}` });
      expect(b.lines()[b.line('CI checks') - 1]).toMatch(new RegExp(`… · 2m47s left${mark}$`));
    }
  });

  it('a button is not lit any more when the block got another size under the pointer', async () => {
    const t = await setupBlocks([run('r1', [waiting()])], { now: () => NOW });
    const b = await t.open('m', 'monitor', { run: 'r1' }, 60, 20);
    const y = b.line('CI checks');
    const lit = (cols: number) => bgAt(b.block.scr, cols - 3, y - 1) === b.block.p.accent.replace(/^38;/, '48;');
    await b.type(`\x1b[<35;48;${y}M`);
    expect(lit(60)).toBe(true);
    b.block.resize({ cols: 59, rows: 20 });
    expect(b.lines()[y - 1]).toMatch(/ canvas$/);
    expect(lit(59)).toBe(false);
    await b.type(`\x1b[<35;57;${y}M`);
    expect(lit(59)).toBe(true);
  });

  it('the command under a selected step is written to be read, under another one it is dim', async () => {
    const t = await setupBlocks([run('r1', [waiting(), waiting({ id: 'other', label: 'Other' })])], { now: () => NOW });
    const b = await t.open('m', 'monitor', { run: 'r1' }, 46, 24);
    for (const dark of [true, false]) {
      const p = (b.block.p = palette(dark));
      b.block.update();
      const lines = b.lines();
      const other = b.line('Other') - 1;
      const command = lines.flatMap((l, y) => (y > b.line('CI checks') - 1 && y !== other && y < lines.length - 1 && l.trim() ? [y] : []));
      expect(command.length).toBeGreaterThan(4);
      for (const y of command) for (let x = 0; x < lines[y]!.length; x++) if (lines[y]![x] !== ' ')
        expect(sgrAt(b.block.scr, x, y), `${x},${y}`).toEqual(y < other ? [p.pillFg, p.selBg] : [p.dim]);
      expect(contrast(p.pillFg, p.selBg)).toBeGreaterThan(6);
    }
  });

  it('a wait gives up its words first, then the end of the name, and the time last', () => {
    const at = (w: number, n = waiting()) => waitText(n, NOW, w);
    expect(at(33)).toBe('for signal ci.green · 2m47s left');
    expect(at(31)).toBe('ci.green · 2m47s left');
    expect(at(18)).toBe('ci.g… · 2m47s left');
    expect(at(10)).toBe('2m47s left');
    const open = waiting({ wait: { signal: 'ci.green', deadline: null, command: COMMAND } });
    expect(at(14, open)).toBe('ci.green · no…');
  });
});

describe('a selected wait in cells', () => {
  it('is filled inside its outline only', () => {
    for (const dark of [true, false]) {
      const p = palette(dark);
      const g = graphOfRun({ nodes: [waiting()], edges: [] }, 'ci', NOW);
      const scene = buildScene(g, { cols: 60 });
      const b = scene.boxes.get('ci')!;
      const scr = new Screen(60, 10);
      drawGraph(scr, g, scene, { ox: 0, oy: 0 }, p, 10);
      const outline = outlineGlyphs(b);
      expect(outline.map((o) => scr.get(b.x + o.x, b.y + o.y))).toEqual(outline.map((o) => o.ch));
      for (let y = 0; y < b.h; y++) for (let x = 0; x < b.w; x++) {
        const inside = y > 0 && y < b.h - 1 && x > 0 && x < b.w - 1;
        expect(bgAt(scr, b.x + x, b.y + y), `${x},${y}`).toBe(inside ? p.selBg : null);
      }
    }
  });

  it('other shapes are filled as before', () => {
    const g = graphOfRun({ nodes: [waiting({ type: 'agent', wait: undefined })], edges: [] }, 'ci', NOW);
    const scene = buildScene(g, { cols: 60 });
    const b = scene.boxes.get('ci')!;
    const scr = new Screen(60, 10);
    drawGraph(scr, g, scene, { ox: 0, oy: 0 }, P, 10);
    for (let y = 0; y < b.h; y++) for (let [x, end] = figureSpan(b, y)!; x <= end; x++) expect(bgAt(scr, b.x + x, b.y + y)).toBe(P.selBg);
  });
});

describe('the confirmation of a landing', () => {
  it('counts one commit as one', () => {
    expect([0, 1, 2, null].map((n) => commitsOver(n, 'main'))).toEqual(['0 commits over main', '1 commit over main', '2 commits over main', '? commits over main']);
    expect(landingText('Land', 'abc', 1, 'main', 'passed', [])).toBe('Land: abc (1 commit over main); tests: passed');
  });

  it('reads the text of an older daemon too', () => {
    for (const said of ['1 commit over main', '1 commits over main']) {
      const m = new DecisionModel(decision(), { node_id: 'land_gate', iter: 1 });
      m.pick('approved');
      m.answered(needs({ text: `Land: 1a2b3c4d5e (${said}); tests: passed` }));
      expect(m.phase).toMatchObject({ kind: 'confirming', audit: { commits: '1 commit over main' } });
    }
  });

  it('Confirm is dim until untested code is accepted, and again when that is taken back', () => {
    const show = (o: Parameters<typeof needs>[0]) => {
      const m = new DecisionModel(decision(), { node_id: 'land_gate', iter: 1 });
      const card = new DecisionCard(m, {});
      const scr = new Screen(100, 30);
      m.pick('approved');
      m.answered(needs(o));
      return () => {
        scr.clear();
        card.draw(scr, P);
        const style = (text: string) => {
          const lines = scr.dump().split('\n');
          const y = lines.findIndex((l) => l.includes(text));
          const sgr = sgrAt(scr, lines[y]!.indexOf(text), y);
          return { fg: sgr.find((s) => s.startsWith('38;')), dim: sgr.includes('2') };
        };
        return { m, card, confirm: style('[ Confirm: '), back: style('[ Back ]') };
      };
    };
    const look = show({ test_status: 'skipped', ack_required: true });
    expect(look()).toMatchObject({ confirm: { fg: P.dim, dim: true }, back: { fg: P.accent, dim: false } });
    look().m.acknowledge(true);
    expect(look()).toMatchObject({ confirm: { fg: P.accent, dim: false }, back: { fg: P.accent, dim: false } });
    look().m.acknowledge(false);
    expect(look().confirm).toEqual({ fg: P.dim, dim: true });
    expect(show({})().confirm).toEqual({ fg: P.accent, dim: false }); // nothing to accept
  });
});
