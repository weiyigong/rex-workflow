import { describe, expect, it } from 'vitest';
import { Screen } from '../../src/canvas/buffer.ts';
import { addList, drawAddList, drawChrome, editorLayout, hitAddList, hitChrome, hotspotAt, scanHotspots, toolbarButtons } from '../../src/canvas/chrome.ts';
import { type EditorLayout, type ToolAction } from '../../src/canvas/interaction.ts';
import { PixelTier } from '../../src/canvas/pixels.ts';
import { PRESETS } from '../../src/canvas/presets.ts';
import { buildScene, palette } from '../../src/canvas/renderer.ts';
import type { SpriteFrame } from '../../src/canvas/sprites.ts';
import { graphOf } from './helpers/graph.ts';

const p = palette(true);
const HEAD = ' mine · editing mine.json · saved ';
const layout = (cols: number, rows: number, o: Partial<{ toolbox: 'open' | 'closed'; drawer: boolean; head: string; status: 'saved' | 'saving' | 'conflict' }> = {}) =>
  editorLayout(cols, rows, { toolbox: 'open', head: HEAD, ...o });
type ChromeState = Parameters<typeof drawChrome>[3];
const ST: ChromeState = { enabled: true, canUndo: true, canRedo: true, valid: 'ok', pressed: null, activeTool: null, headColor: p.accent };

/** The SGR string stored for a cell (Screen keeps it private; tests read it to check styles). */
const sgrAt = (scr: Screen, x: number, y: number): string => (scr as unknown as { back: { sgr: string }[] }).back[y * scr.cols + x]!.sgr;
const rowText = (scr: Screen, y: number): string => scr.dump().split('\n')[y] ?? '';
const label = (L: EditorLayout, a: ToolAction) => L.buttons.find((b) => b.action === a);

describe('M6 chrome', () => {
  it('editorLayout: 180x45 open toolbox, toolbar row 0, graph {19,1,161,41}, rule/info/bar rows 42/43/44', () => {
    const L = layout(180, 45);
    expect(L.toolbar).toEqual({ x: 0, y: 0, w: 180, h: 1 });
    expect(L.toolbox).toEqual({ x: 0, y: 1, w: 19, h: 41, state: 'open' });
    expect(L.graph).toEqual({ x: 19, y: 1, w: 161, h: 41 });
    expect(L.drawer).toBe(null);
    expect([L.ruleRow, L.infoRow, L.barRow]).toEqual([42, 43, 44]);
    expect([L.cols, L.rows]).toEqual([180, 45]);
    // Closed, the graph has the whole width.
    expect(layout(180, 45, { toolbox: 'closed' })).toMatchObject({ graph: { x: 0, y: 1, w: 180, h: 41 }, toolbox: { w: 0, state: 'closed' } });
  });

  it('editorLayout: a form is a drawer beside the graph from 145 cols on; below, the graph keeps its width', () => {
    for (const cols of [40, 80, 144]) {
      const N = layout(cols, 30, { toolbox: 'closed', drawer: true });
      expect(N.drawer).toBe(null);
      expect(N.graph.w).toBe(cols);
    }
    for (const cols of [145, 170, 240]) {
      const L = layout(cols, 45, { toolbox: 'closed', drawer: true });
      expect(L.drawer!.w).toBeGreaterThanOrEqual(66);
      expect(L.graph.w).toBeGreaterThanOrEqual(78);
      expect(L.drawer).toEqual({ x: L.graph.w, y: 1, w: cols - L.graph.w, h: 41 });
      expect(L.toolbar!.w).toBe(cols);
    }
  });

  it('editorLayout: no room for the toolbox under 40 cols, <10 rows no toolbar (graph.y = 0)', () => {
    expect(layout(40, 30).toolbox.state).toBe('open');
    const h = layout(39, 30);
    expect(h.toolbox).toMatchObject({ state: 'closed', w: 0 });
    expect(h.graph.x).toBe(0);
    const s = layout(120, 9);
    expect(s.toolbar).toBe(null);
    expect(s.buttons).toEqual([]);
    expect(s.header).toBe(null);
    expect(s.graph).toEqual({ x: 19, y: 0, w: 101, h: 6 });
    expect(s.toolbox).toMatchObject({ y: 0, h: 6 });
    expect(layout(120, 10).toolbar).not.toBe(null);
  });

  it('toolbarButtons: full labels from 105, all but Fit and Settings from 79, compact below with + Add step named down to 46, then ? Fit Layout Settings Redo Validate Undo Add go; Run last', () => {
    const FULL = '[+ Add step] [ Undo ] [ Redo ] [ Layout ] [ Fit ] [ Settings ] [ Validate ] [ Run ▶ ] [ ? ]';
    const labels = (w: number, o = {}) => toolbarButtons(w, o).map((b) => b.label).join(' ');
    const full = toolbarButtons(180);
    expect(labels(180)).toBe(FULL);
    expect(full[0]!.x).toBe(1);
    for (let i = 1; i < full.length; i++) expect(full[i]!.x).toBe(full[i - 1]!.x + full[i - 1]!.w + 1);
    expect(labels(105)).toBe(FULL);
    for (const w of [104, 79]) expect(labels(w)).toBe('[+ Add step] [ Undo ] [ Redo ] [ Layout ] [0] [,] [ Validate ] [ Run ▶ ] [ ? ]');
    for (const w of [78, 60, 46]) expect(labels(w)).toBe('[+ Add step] [u] [U] [L] [0] [,] [V] [R▶] [?]');
    expect(labels(180, { compact: true })).toBe('[+ Add step] [u] [U] [L] [0] [,] [V] [R▶] [?]');
    for (const w of [45, 37]) expect(labels(w)).toBe('[+] [u] [U] [L] [0] [,] [V] [R▶] [?]');
    const actions = (w: number) => toolbarButtons(w).map((b) => b.action);
    expect(actions(36)).toEqual(['add', 'undo', 'redo', 'layout', 'fit', 'settings', 'validate', 'run']);
    expect(actions(32)).toEqual(['add', 'undo', 'redo', 'layout', 'settings', 'validate', 'run']);
    expect(actions(28)).toEqual(['add', 'undo', 'redo', 'settings', 'validate', 'run']);
    expect(actions(24)).toEqual(['add', 'undo', 'redo', 'validate', 'run']);
    expect(actions(16)).toEqual(['add', 'undo', 'run']);
    expect(actions(12)).toEqual(['add', 'run']);
    expect(actions(5)).toEqual(['run']);
    for (const w of [10, 24, 28, 40, 62, 100]) for (const b of toolbarButtons(w)) expect(b.x + b.w).toBeLessThanOrEqual(w);
  });

  it('header: full at 180 cols contains "editing mine.json", shortened form, null when no room; never overlaps a button', () => {
    const L = layout(180, 45);
    expect(L.header!.text).toBe(HEAD);
    expect(L.header!.text).toContain('editing mine.json');
    expect(L.header!.x).toBe(180 - HEAD.length - 1); // right-aligned as before M6
    // At 100 cols the full labels leave room for the short form.
    expect(layout(100, 30).header!.text).toBe(' saved ');
    expect(layout(100, 30, { head: ' mine · editing mine.json · saving… ', status: 'saving' }).header!.text).toBe(' saving… ');
    expect(layout(100, 30, { head: ' mine · editing mine.json · CONFLICT (s to resolve) ', status: 'conflict' }).header!.text).toBe(' CONFLICT (s) ');
    expect(layout(38, 30).header).toBe(null); // the buttons leave no room for " saved "
    for (let cols = 20; cols <= 200; cols++) {
      const M = layout(cols, 30);
      if (!M.header || !M.toolbar) continue;
      const last = M.buttons.at(-1)!;
      expect(M.header.x).toBeGreaterThanOrEqual(last.x + last.w + 2);
      expect(M.header.x + M.header.text.length).toBeLessThanOrEqual(M.toolbar.w);
    }
  });

  it('header: a CONFLICT takes compact labels, then fewer buttons, before it gives up the toolbar', () => {
    const conflict = ' mine · editing mine.json · CONFLICT (s to resolve) ';
    // 80 cols: full labels end at 79, no room for the 14-col short form; compact labels make room.
    const L = layout(80, 24, { head: conflict, status: 'conflict' });
    expect(L.header!.text).toBe(' CONFLICT (s) ');
    expect(L.buttons.map((b) => b.label).join(' ')).toBe('[+ Add step] [u] [U] [L] [0] [,] [V] [R▶] [?]');
    // 40 cols: even compact needs 33; buttons go so the conflict shows.
    const N = layout(40, 24, { head: conflict, status: 'conflict' });
    expect(N.header!.text).toBe(' CONFLICT (s) ');
    expect(N.buttons.map((b) => b.action)).toEqual(['add', 'undo', 'redo', 'validate', 'run']);
    // No conflict: the buttons win (the editor puts the header on the rule row instead).
    expect(layout(80, 24).buttons.map((b) => b.label)).toContain('[ Undo ]');
    for (let cols = 31; cols <= 200; cols++) {
      const M = layout(cols, 24, { head: conflict, status: 'conflict' });
      expect(M.header?.text ?? '', `${cols}`).toContain('CONFLICT');
      const last = M.buttons.at(-1);
      if (last) expect(M.header!.x).toBeGreaterThanOrEqual(last.x + last.w + 2);
    }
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

  it('hitChrome: each button span, header, toggle row, every tool row, inert blanks, null inside graph', () => {
    const L = layout(180, 45, { head: ' mine · editing mine.json · CONFLICT (s to resolve) ', status: 'conflict' });
    for (const b of L.buttons) {
      expect(hitChrome(L, b.x, 0)).toEqual({ kind: 'button', action: b.action });
      expect(hitChrome(L, b.x + b.w - 1, 0)).toEqual({ kind: 'button', action: b.action });
      expect(hitChrome(L, b.x + b.w, 0)).toEqual({ kind: 'inert' }); // the gap after it
    }
    expect(hitChrome(L, 0, 0)).toEqual({ kind: 'inert' });
    expect(hitChrome(L, L.header!.x, 0)).toEqual({ kind: 'header' });
    expect(hitChrome(L, L.header!.x + L.header!.text.length - 1, 0)).toEqual({ kind: 'header' });
    expect(hitChrome(L, L.header!.x - 1, 0)).toEqual({ kind: 'inert' });
    // Without a conflict the header text is not clickable.
    const S = layout(180, 45);
    expect(hitChrome(S, S.header!.x + 2, 0)).toEqual({ kind: 'inert' });
    const T = layout(180, 45);
    for (let x = 0; x < T.toolbox.w; x++) {
      expect(hitChrome(T, x, 1)).toEqual({ kind: 'toolboxToggle' });
      const rows = Array.from({ length: 40 }, (_, y) => hitChrome(T, x, 2 + y)!);
      expect(rows.filter((t) => t.kind === 'tool')).toEqual(PRESETS.map((t) => ({ kind: 'tool', preset: t.id })));
      expect(hitChrome(T, x, 2)).toEqual({ kind: 'inert' }); // the AI heading
      expect(hitChrome(T, x, 41)).toEqual({ kind: 'inert' });
    }
    expect(hitChrome(T, T.toolbox.w, 2)).toBe(null); // first graph column
    expect(hitChrome(T, 100, 20)).toBe(null);
    expect(hitChrome(T, 5, 42)).toBe(null); // footer: not chrome
    const H = layout(30, 20);
    expect(hitChrome(H, 0, 2)).toBe(null); // no toolbox: the graph starts at x=0
    // A form's drawer is not chrome.
    const I = layout(170, 30, { drawer: true });
    expect(hitChrome(I, I.drawer!.x + 5, 5)).toBe(null);
  });

  it('drawChrome: no ─ │ ╭ ╮ ╰ ╯ anywhere in toolbar or toolbox (both states)', () => {
    for (const st of ['open', 'closed'] as const) {
      for (const [cols, rows] of [[180, 45], [100, 30], [61, 12]] as const) {
        const L = layout(cols, rows, { toolbox: st });
        const scr = new Screen(cols, rows);
        // Graph spill under the chrome is covered.
        scr.fill(0, 0, cols, rows - 3, '─');
        drawChrome(scr, p, L, { ...ST, activeTool: 'gate', pressed: 'undo' });
        const lines = scr.dump().split('\n');
        expect(lines[0]).not.toMatch(/[─│╭╮╰╯]/);
        expect(lines[0]).not.toMatch(/[─│┌┐└┘▶▲]{2,}/);
        expect(lines[0]!.startsWith('─')).toBe(false);
        if (st === 'closed') continue;
        for (let y = L.toolbox.y; y < L.toolbox.y + L.toolbox.h; y++) {
          const tb = lines[y]!.slice(0, L.toolbox.w);
          expect(tb).not.toMatch(/[─│╭╮╰╯]/);
          expect(lines[y]!.startsWith('─')).toBe(false);
        }
      }
    }
    // The toolbox as specified: four groups of presets.
    const L = layout(180, 45);
    const scr = new Screen(180, 45);
    drawChrome(scr, p, L, ST);
    const tb = scr.dump().split('\n').slice(1, 20).map((l) => l.slice(0, 19).trimEnd());
    expect(tb).toEqual([
      ' Add nodes «',
      ' AI', ' ◉  Agent', ' ◈  Custom Agent', ' ↗  Existing Agent',
      ' Automation', ' >_ Command', ' #! Script', ' ✓  Test',
      ' Control', ' ◇  Human Gate', ' ⊕  Join', ' ◷  Wait / Signal',
      ' Output', ' ≡  Report', ' ◎  End',
      '', ' drag onto a line', ' or click a +',
    ]);
    expect(rowText(scr, 0)).toContain('[ Run ▶ ]');
    expect(rowText(scr, 0)).toContain('editing mine.json');
    // Short toolbox: no headings or hints, nothing past h.
    const S = layout(180, 15);
    const ss = new Screen(180, 15);
    drawChrome(ss, p, S, ST);
    expect(S.toolbox.h).toBe(11);
    expect(ss.dump()).not.toMatch(/drag onto|Automation/);
    expect(ss.dump()).toContain('◎  End');
    expect(rowText(ss, 12).slice(0, 19).trim()).toBe('');
    // Closed: nothing drawn in the graph rows.
    const H = layout(39, 20);
    const sh = new Screen(39, 20);
    drawChrome(sh, p, H, ST);
    expect(sh.dump().split('\n').slice(1).join('').trim()).toBe('');
  });

  it('drawChrome: Undo/Redo dim when !canUndo/!canRedo; Validate colour by valid; pressed button reversed', () => {
    const L = layout(180, 45);
    const draw = (st: Partial<ChromeState>) => {
      const scr = new Screen(180, 45);
      drawChrome(scr, p, L, { ...ST, ...st });
      return (a: ToolAction) => sgrAt(scr, label(L, a)!.x + 2, 0);
    };
    const base = draw({});
    expect(base('undo')).not.toContain(p.dim);
    expect(base('redo')).not.toContain(p.dim);
    expect(base('run')).toContain(p.accent);
    expect(base('run').split(';')[0]).toBe('1'); // bold
    expect(base('validate')).toContain(p.ok);
    const dim = draw({ canUndo: false, canRedo: false });
    expect(dim('undo')).toContain(p.dim);
    expect(dim('redo')).toContain(p.dim);
    expect(dim('layout')).not.toContain(p.dim);
    expect(draw({ canUndo: false })('redo')).not.toContain(p.dim);
    expect(draw({ valid: 'warn' })('validate')).toContain(p.quiet);
    expect(draw({ valid: 'error' })('validate')).toContain(p.error);
    const off = draw({ enabled: false });
    for (const b of L.buttons) expect(off(b.action)).toContain(p.dim);
    const pressed = draw({ pressed: 'layout' });
    expect(pressed('layout')).toContain(p.selBg);
    expect(pressed('undo')).not.toContain(p.selBg);
    expect(pressed('undo')).toContain(p.barBg);
    // Header in its colour; the active tool row in selBg.
    const scr = new Screen(180, 45);
    drawChrome(scr, p, L, { ...ST, headColor: p.needs, activeTool: 'command' });
    expect(sgrAt(scr, L.header!.x + 2, 0)).toContain(p.needs);
    expect(sgrAt(scr, 5, 7)).toContain(p.selBg); // " >_ Command" row
    expect(sgrAt(scr, 5, 6)).not.toContain(p.selBg);
    expect(sgrAt(scr, 18, 7)).toContain(p.barBg); // the gutter column stays barBg
  });

  it('the Add step list hangs from its button, fits any pane, and every row is what a click there gives', () => {
    for (const [cols, rows] of [[180, 45], [80, 24], [60, 18], [40, 14]] as const) {
      const L = layout(cols, rows, { toolbox: 'closed' });
      for (const line of [null, 'plan.done → code'])
        for (const near of [null, { x: cols - 2, y: rows - 4 }]) {
          const a = addList(L, line, near);
          const { x, y, w, h } = a.rect;
          expect(x >= 0 && x + w <= cols && y >= (L.toolbar?.h ?? 0) && y + h <= L.ruleRow, `${cols}x${rows}`).toBe(true);
          if (!near) expect(x).toBe(label(L, 'add')!.x);
          const scr = new Screen(cols, rows);
          drawAddList(scr, p, a, 'canvas', null);
          const got = a.rows.map((_, i) => hitAddList(a, x + 2, y + 1 + i));
          const tools = got.flatMap((t) => (t.kind === 'tool' ? [t.preset] : []));
          expect(tools).toEqual(PRESETS.slice(0, tools.length).map((t) => t.id));
          expect(got.filter((t) => t.kind === 'addPlace')).toHaveLength(line ? 2 : 0);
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
