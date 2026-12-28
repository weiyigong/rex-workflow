import { afterEach, describe, expect, it } from 'vitest';
import { Screen } from '../../src/canvas/buffer.ts';
import { addList, drawAddList, drawToolbox, editorLayout, hitAddList, hitChrome, hotspotAt, scanHotspots } from '../../src/canvas/chrome.ts';
import { PixelTier } from '../../src/canvas/pixels.ts';
import { PRESETS } from '../../src/canvas/presets.ts';
import { buildScene, palette } from '../../src/canvas/renderer.ts';
import type { SpriteFrame } from '../../src/canvas/sprites.ts';
import { type Harness, ch, editorHarness, savedFile } from './helpers/editorHarness.ts';
import { graphOf } from './helpers/graph.ts';

const p = palette(true);
const layout = (cols: number, rows: number, o: Partial<{ toolbox: 'open' | 'closed'; drawer: boolean }> = {}) => editorLayout(cols, rows, { toolbox: 'open', ...o });

/** The SGR string stored for a cell (Screen keeps it private; tests read it to check styles). */
const sgrAt = (scr: Screen, x: number, y: number): string => (scr as unknown as { back: { sgr: string }[] }).back[y * scr.cols + x]!.sgr;
const rowText = (scr: Screen, y: number): string => scr.dump().split('\n')[y] ?? '';

describe('M6 chrome', () => {
  it('editorLayout: 180x45 open toolbox, two header rows, graph {20,3,159,40}, info and key rows 43/44', () => {
    const L = layout(180, 45);
    expect(L.head).toEqual({ x: 0, y: 0, w: 180, h: 2 });
    expect(L.toolbox).toEqual({ x: 0, y: 2, w: 19, h: 41, state: 'open' });
    expect(L.graph).toEqual({ x: 20, y: 3, w: 159, h: 40 });
    expect(L.drawer).toBe(null);
    expect([L.infoRow, L.barRow]).toEqual([43, 44]);
    expect([L.cols, L.rows]).toEqual([180, 45]);
    // Closed, the graph has the whole width but for a blank column at each side.
    expect(layout(180, 45, { toolbox: 'closed' })).toMatchObject({ graph: { x: 1, y: 3, w: 178, h: 40 }, toolbox: { w: 0, state: 'closed' } });
  });

  it('editorLayout: a form is a drawer beside the graph from 145 cols on; below, the graph keeps its width', () => {
    for (const cols of [40, 80, 144]) {
      const N = layout(cols, 30, { toolbox: 'closed', drawer: true });
      expect(N.drawer).toBe(null);
      expect(N.graph.w).toBe(cols - 2);
    }
    for (const cols of [145, 170, 240]) {
      const L = layout(cols, 45, { toolbox: 'closed', drawer: true });
      expect(L.drawer!.w).toBeGreaterThanOrEqual(66);
      expect(L.graph.w).toBeGreaterThanOrEqual(76);
      expect(L.drawer).toEqual({ x: L.graph.w + 2, y: 2, w: cols - L.graph.w - 2, h: 41 });
      expect(L.head.w).toBe(cols);
    }
  });

  it('editorLayout: no room for the toolbox under 40 cols, <10 rows no hairline (the graph right under the header)', () => {
    expect(layout(40, 30).toolbox.state).toBe('open');
    const h = layout(39, 30);
    expect(h.toolbox).toMatchObject({ state: 'closed', w: 0 });
    expect(h.graph.x).toBe(1);
    const s = layout(120, 9);
    expect(s.head.h).toBe(1);
    expect(s.graph).toEqual({ x: 20, y: 1, w: 99, h: 6 });
    expect(s.toolbox).toMatchObject({ y: 1, h: 6 });
    expect(layout(120, 10).head.h).toBe(2);
    for (let rows = 9; rows < 50; rows++) expect(layout(120, rows).graph.y + layout(120, rows).graph.h).toBe(layout(120, rows).infoRow);
  });

  describe('header and keys', () => {
    let apps: Harness[] = [];
    afterEach(() => (apps.forEach((h) => h.close()), (apps = [])));
    const open = (cols: number, rows = 30) => (apps.push(editorHarness(savedFile(), { cols, rows })), apps.at(-1)!);
    const row = (h: Harness, y: number) => h.dump().split('\n')[y]!.trimEnd();

    it('one line over a hairline: the workflow left, how it is doing right; no brackets anywhere', () => {
      const h = open(180, 45);
      expect(row(h, 0)).toMatch(/^ mine · editing {20,}2 steps · ✓ saved$/);
      expect(h.dump().split('\n')[1]).toBe('─'.repeat(180));
      expect([row(h, 0), row(h, 43), row(h, 44)].join('')).not.toMatch(/[[\]]/);
      h.a.doc.addNode('gate', { x: 480, y: 300 });
      h.a.rebuild();
      expect(row(h, 0)).toMatch(/3 steps · \d issues? · unsaved$/);
      for (let cols = 40; cols <= 200; cols += 7) expect(row(open(cols), 0), `${cols}`).toMatch(/✓ saved$/);
    });

    it('a CONFLICT is always on screen, and a click on it opens its dialog', () => {
      for (let cols = 31; cols <= 200; cols += 13) {
        const h = open(cols, 24);
        h.a.conflict = true;
        const at = row(h, 0).indexOf('CONFLICT');
        expect(at, `${cols}`).toBeGreaterThan(0);
        h.click({ x: at + 2, y: 0 });
        expect(h.a.mode.kind, `${cols}`).toBe('conflict');
      }
    });

    it('a saved, valid document has nothing to click there', () => {
      const h = open(100);
      for (let x = 0; x < 100; x += 3) h.click({ x, y: 0 });
      expect(h.a.mode.kind).toBe('normal');
      expect(h.a.message).toBeNull();
    });

    it('at most seven keys, the ones that do something now: save when there is something to save, undo when there is', async () => {
      const h = open(120);
      expect(row(h, 29)).toBe(' + add · enter edit · c connect · a routes · i inspector · r run · ? help');
      h.a.doc.addNode('gate', { x: 480, y: 300 });
      h.a.rebuild();
      expect(row(h, 29)).toBe(' + add · enter edit · c connect · a routes · i inspector · u undo · s save · ? help');
      h.a.view.selected = null;
      h.a.followed = null;
      await h.key(ch('a'));
      h.a.view.selected = null;
      expect(row(h, 29)).toContain('a fewer routes');
    });

    it('a narrow pane drops keys from the end, never help, and never half of one', () => {
      const all = row(open(200), 29).trim().split(' · ');
      for (let cols = 12; cols <= 80; cols++) {
        const keys = row(open(cols), 29).trim().split(' · ');
        expect(keys.at(-1), `${cols}`).toBe('? help');
        expect(all, `${cols}`).toEqual(expect.arrayContaining(keys));
      }
    });

    it('every key shown is what a click on it does', async () => {
      const at = (h: Harness, words: string) => ({ x: row(h, 29).indexOf(words), y: 29 });
      for (const [words, check] of [
        ['+ add', (h: Harness) => h.a.mode.kind === 'add'],
        ['enter edit', (h: Harness) => h.a.form?.id === 'start'],
        ['c connect', (h: Harness) => h.a.mode.kind === 'target'],
        ['a routes', (h: Harness) => h.a.allRoutes],
        ['? help', (h: Harness) => h.a.mode.kind === 'help'],
      ] as const) {
        const h = open(120);
        expect(check(h), words).toBe(false);
        h.click(at(h, words));
        await new Promise((r) => setTimeout(r));
        expect(check(h), words).toBe(true);
      }
    });
  });

  it('toolbox: a short pane drops the headings, then the toggle row, before any item', () => {
    for (const rows of [9, 8]) {
      const L = layout(100, rows);
      expect(L.toolbox.h).toBe(rows - 3);
      PRESETS.slice(0, L.toolbox.h).forEach((t, i) => expect(hitChrome(L, 1, L.toolbox.y + i)).toEqual({ kind: 'tool', preset: t.id }));
    }
    const T = layout(100, 16); // 12 rows: the toggle and all eleven items, no headings
    expect(hitChrome(T, 1, T.toolbox.y)).toEqual({ kind: 'toolboxToggle' });
    PRESETS.forEach((t, i) => expect(hitChrome(T, 1, T.toolbox.y + 1 + i)).toEqual({ kind: 'tool', preset: t.id }));
  });

  it('hitChrome: the state in the header, toggle row, every tool row, inert blanks, null inside graph', () => {
    const L = layout(180, 45);
    expect(hitChrome(L, 150, 0, 150)).toEqual({ kind: 'header' });
    expect(hitChrome(L, 179, 0, 150)).toEqual({ kind: 'header' });
    expect(hitChrome(L, 149, 0, 150)).toEqual({ kind: 'inert' });
    expect(hitChrome(L, 160, 1, 150)).toEqual({ kind: 'inert' }); // the hairline
    expect(hitChrome(L, 160, 0)).toEqual({ kind: 'inert' }); // nothing to show there
    const T = layout(180, 45);
    for (let x = 0; x < T.toolbox.w; x++) {
      expect(hitChrome(T, x, 2)).toEqual({ kind: 'toolboxToggle' });
      const rows = Array.from({ length: 40 }, (_, y) => hitChrome(T, x, 3 + y)!);
      expect(rows.filter((t) => t.kind === 'tool')).toEqual(PRESETS.map((t) => ({ kind: 'tool', preset: t.id })));
      expect(hitChrome(T, x, 3)).toEqual({ kind: 'inert' }); // the AI heading
      expect(hitChrome(T, x, 42)).toEqual({ kind: 'inert' });
    }
    expect(hitChrome(T, T.toolbox.w, 2)).toBe(null); // first graph column
    expect(hitChrome(T, 100, 20)).toBe(null);
    expect(hitChrome(T, 5, 43)).toBe(null); // footer: not chrome
    const H = layout(30, 20);
    expect(hitChrome(H, 0, 2)).toBe(null); // no toolbox: the graph starts at x=0
    // A form's drawer is not chrome.
    const I = layout(170, 30, { drawer: true });
    expect(hitChrome(I, I.drawer!.x + 5, 5)).toBe(null);
  });

  it('drawToolbox: no ─ │ ╭ ╮ ╰ ╯ anywhere in it', () => {
    for (const [cols, rows] of [[180, 45], [100, 30], [61, 12]] as const) {
      const L = layout(cols, rows);
      const scr = new Screen(cols, rows);
      scr.fill(0, 0, cols, rows - 2, '─'); // whatever was there is covered
      drawToolbox(scr, p, L, 'gate');
      const lines = scr.dump().split('\n');
      for (let y = L.toolbox.y; y < L.toolbox.y + L.toolbox.h; y++) expect(lines[y]!.slice(0, L.toolbox.w)).not.toMatch(/[─│╭╮╰╯]/);
    }
    // The toolbox as specified: four groups of presets.
    const L = layout(180, 45);
    const scr = new Screen(180, 45);
    drawToolbox(scr, p, L, null);
    const tb = scr.dump().split('\n').slice(2, 21).map((l) => l.slice(0, 19).trimEnd());
    expect(tb).toEqual([
      ' Add nodes «',
      ' AI', ' ◉  Agent', ' ◈  Custom Agent', ' ↗  Existing Agent',
      ' Automation', ' >_ Command', ' #! Script', ' ✓  Test',
      ' Control', ' ◇  Human Gate', ' ⊕  Join', ' ◷  Wait / Signal',
      ' Output', ' ≡  Report', ' ◎  End',
      '', ' drag onto a line', ' or click a +',
    ]);
    // Short toolbox: no headings or hints, nothing past h.
    const S = layout(180, 15);
    const ss = new Screen(180, 15);
    drawToolbox(ss, p, S, null);
    expect(S.toolbox.h).toBe(11);
    expect(ss.dump()).not.toMatch(/drag onto|Automation/);
    expect(ss.dump()).toContain('◎  End');
    expect(rowText(ss, 13).slice(0, 19).trim()).toBe('');
    // Closed: nothing drawn in the graph rows.
    const H = layout(39, 20);
    const sh = new Screen(39, 20);
    drawToolbox(sh, p, H, null);
    expect(sh.dump().trim()).toBe('');
  });

  it('the item being dragged is lit, and only that one', () => {
    const scr = new Screen(180, 45);
    drawToolbox(scr, p, layout(180, 45), 'command');
    expect(sgrAt(scr, 5, 8)).toContain(p.selBg); // " >_ Command" row
    expect(sgrAt(scr, 5, 7)).not.toContain(p.selBg);
    expect(sgrAt(scr, 18, 8)).toContain(p.barBg); // the gutter column stays barBg
  });

  it('the Add step list opens at a cell, or in the corner of the graph, fits any pane, and every row is what a click there gives', () => {
    for (const [cols, rows] of [[180, 45], [80, 24], [60, 18], [40, 14]] as const) {
      const L = layout(cols, rows, { toolbox: 'closed' });
      for (const places of [['on its own'], ['after: into plan.done → code', 'before: into start.out → plan', 'on its own']])
        for (const near of [null, { x: cols - 2, y: rows - 4 }]) {
          const a = addList(L, places, near);
          const { x, y, w, h } = a.rect;
          expect(x >= 0 && x + w <= cols && y >= L.head.h && y + h <= L.infoRow, `${cols}x${rows}`).toBe(true);
          if (!near) expect(x).toBe(L.graph.x);
          const scr = new Screen(cols, rows);
          drawAddList(scr, p, a, 0, null);
          const got = a.rows.map((_, i) => hitAddList(a, x + 2, y + 1 + i));
          const tools = got.flatMap((t) => (t.kind === 'tool' ? [t.preset] : []));
          expect(tools).toEqual(PRESETS.slice(0, tools.length).map((t) => t.id));
          expect(got.filter((t) => t.kind === 'addPlace')).toEqual((places.length > 1 ? places : []).map((_, place) => ({ kind: 'addPlace', place })));
          a.rows.forEach((r, i) => r.kind === 'item' && expect(rowText(scr, y + 1 + i)).toContain(`[${r.preset.key}] `));
          if (rows >= 24) expect(tools).toHaveLength(PRESETS.length);
          expect(hitAddList(a, x, y)).toEqual({ kind: 'inert' });
          expect(hitAddList(a, x - 1, y)).toEqual({ kind: 'outside' });
        }
    }
  });

  it('scanHotspots: "[1] done" full-row, "[Enter/S] Start   [Esc] cancel" two spans, "[y] yes   [n/Esc] no" → y/n, "[Enter] ok" → enter; "[ Undo ]" ignored', () => {
    const scr = new Screen(80, 12);
    // A menu box, as box()/drawBox draw it.
    const r = { x: 10, y: 1, w: 40, h: 6 };
    scr.text(10, 1, '╭' + '─'.repeat(38) + '╮');
    for (let y = 2; y < 6; y++) {
      scr.put(10, y, '│');
      scr.put(49, y, '│');
    }
    scr.text(10, 6, '╰' + '─'.repeat(38) + '╯');
    scr.text(12, 2, 'Connect agent_1 → done: which port?');
    scr.text(12, 3, '[1] done');
    scr.text(12, 4, '[Enter/S] Start   [Esc] cancel');
    scr.text(12, 5, '[ Undo ] [ Redo ]');
    const hs = scanHotspots(scr, r);
    expect(hs).toEqual([
      { x: 10, y: 3, w: 40, key: { kind: 'char', ch: '1', ctrl: false, alt: false } },
      { x: 12, y: 4, w: 15, key: { kind: 'key', name: 'enter', shift: false } },
      { x: 30, y: 4, w: 12, key: { kind: 'key', name: 'esc', shift: false } },
    ]);
    expect(hotspotAt(hs, 10, 3)!.key).toMatchObject({ ch: '1' });
    expect(hotspotAt(hs, 49, 3)!.key).toMatchObject({ ch: '1' });
    expect(hotspotAt(hs, 26, 4)!.key).toMatchObject({ name: 'enter' });
    expect(hotspotAt(hs, 27, 4)).toBe(null); // the 3-space gap
    expect(hotspotAt(hs, 41, 4)!.key).toMatchObject({ name: 'esc' });
    expect(hotspotAt(hs, 42, 4)).toBe(null);
    expect(hotspotAt(hs, 20, 5)).toBe(null);
    // Bar rows (confirm, input), scanned as a 1-row rect.
    const bar = new Screen(80, 3);
    bar.text(1, 0, 'Delete agent_1?   [y] yes   [n/Esc] no');
    bar.text(1, 1, 'Loop max traversals: 3█   [Enter] ok  [Esc] cancel');
    const yn = scanHotspots(bar, { x: 0, y: 0, w: 80, h: 1 });
    expect(yn.map((h) => [h.key.kind === 'char' ? h.key.ch : h.key.name, h.x, h.w])).toEqual([['y', 19, 7], ['n', 29, 10]]);
    const ok = scanHotspots(bar, { x: 0, y: 1, w: 80, h: 1 });
    expect(ok.map((h) => [h.key.kind === 'char' ? h.key.ch : h.key.name, h.x, h.w])).toEqual([['enter', 27, 10], ['esc', 39, 12]]);
    // Only cells inside r are read; toolbar labels with spaces never match.
    const tb = new Screen(80, 1);
    tb.text(1, 0, '[ Undo ] [ Redo ] [ Layout ]');
    expect(scanHotspots(tb, { x: 0, y: 0, w: 80, h: 1 })).toEqual([]);
    expect(scanHotspots(bar, { x: 0, y: 0, w: 20, h: 1 })).toEqual([]);
    // Wide glyphs before a token keep column indexes right.
    const wide = new Screen(40, 1);
    wide.text(0, 0, '日本 [y] yes');
    expect(scanHotspots(wide, { x: 0, y: 0, w: 40, h: 1 })).toEqual([{ x: 5, y: 0, w: 7, key: { kind: 'char', ch: 'y', ctrl: false, alt: false } }]);
  });

  it('PixelTier.frame forwards left/top to sceneToSprites (and rows 0 under overlay)', () => {
    const graph = graphOf({ nodes: [{ id: 'start', type: 'start' }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'done' }] });
    const px = new PixelTier();
    const frames: SpriteFrame[] = [];
    (px as unknown as { layer: unknown }).layer = { enabled: true, frame: (f: SpriteFrame) => (frames.push(f), '') };
    const view = { ox: 4, oy: 2, selected: null };
    px.frame(graph, buildScene(graph), view, p, { cols: 167, rows: 41, left: 13, top: 1 }, false);
    px.frame(graph, buildScene(graph), view, p, { cols: 167, rows: 41, left: 13, top: 1 }, true);
    px.frame(graph, buildScene(graph), view, p, { cols: 80, rows: 21 }, false); // app.ts: unchanged call
    expect(frames.map((f) => f.view)).toEqual([
      { ox: 4, oy: 2, cols: 167, rows: 41, left: 13, top: 1 },
      { ox: 4, oy: 2, cols: 167, rows: 0, left: 13, top: 1 },
      { ox: 4, oy: 2, cols: 80, rows: 21, left: 0, top: 0 },
    ]);
  });
});
