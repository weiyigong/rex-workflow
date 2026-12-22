import { describe, expect, it } from 'vitest';
import { Screen } from '../../src/canvas/buffer.ts';
import { drawChrome, editorLayout, hitChrome, hotspotAt, scanHotspots, toolbarButtons } from '../../src/canvas/chrome.ts';
import { type EditorLayout, type ToolAction } from '../../src/canvas/interaction.ts';
import { PixelTier } from '../../src/canvas/pixels.ts';
import { PRESETS } from '../../src/canvas/presets.ts';
import { buildScene, palette } from '../../src/canvas/renderer.ts';
import type { SpriteFrame } from '../../src/canvas/sprites.ts';
import type { RunSnapshot } from '../../src/schema/ipc.ts';

const p = palette(true);
const HEAD = ' mine · editing mine.json · saved ';
const layout = (cols: number, rows: number, o: Partial<{ toolbox: 'auto' | 'open' | 'collapsed'; inspector: boolean; head: string; status: 'saved' | 'saving' | 'conflict' }> = {}) =>
  editorLayout(cols, rows, { toolbox: 'auto', inspector: false, head: HEAD, ...o });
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
    expect(L.inspector).toBe(null);
    expect([L.ruleRow, L.infoRow, L.barRow]).toEqual([42, 43, 44]);
    expect([L.cols, L.rows]).toEqual([180, 45]);
  });

  it('editorLayout: inspector open at 100 cols → graph {19,1,35,26}; at 80 cols toolbox collapses to keep ≥ 30', () => {
    const L = layout(100, 30, { inspector: true });
    expect(L.graph).toEqual({ x: 19, y: 1, w: 35, h: 26 });
    expect(L.toolbox.state).toBe('open');
    expect(L.inspector).toEqual({ x: 54, y: 0, w: 46, h: 27 });
    expect(L.toolbar).toEqual({ x: 0, y: 0, w: 54, h: 1 });
    const N = layout(80, 30, { inspector: true });
    expect(N.toolbox.state).toBe('collapsed');
    expect(N.graph).toEqual({ x: 4, y: 1, w: 30, h: 26 });
    expect(N.graph.w).toBeGreaterThanOrEqual(30);
    // An explicit 'open' preference is still forced to collapse; without the inspector it stays open.
    expect(layout(80, 30, { inspector: true, toolbox: 'open' }).toolbox.state).toBe('collapsed');
    expect(layout(80, 30, { toolbox: 'open' }).toolbox.state).toBe('open');
  });

  it('editorLayout: <70 cols collapsed, <40 cols hidden, <10 rows no toolbar (graph.y = 0)', () => {
    expect(layout(70, 30).toolbox.state).toBe('open');
    const c = layout(69, 30);
    expect(c.toolbox).toMatchObject({ state: 'collapsed', w: 4 });
    expect(c.graph).toEqual({ x: 4, y: 1, w: 65, h: 26 });
    expect(layout(60, 30, { toolbox: 'open' }).toolbox.state).toBe('open');
    expect(layout(80, 30, { toolbox: 'collapsed' }).toolbox.state).toBe('collapsed');
    const h = layout(39, 30, { toolbox: 'open' });
    expect(h.toolbox).toMatchObject({ state: 'hidden', w: 0 });
    expect(h.graph.x).toBe(0);
    const s = layout(120, 9);
    expect(s.toolbar).toBe(null);
    expect(s.buttons).toEqual([]);
    expect(s.header).toBe(null);
    expect(s.graph).toEqual({ x: 19, y: 0, w: 101, h: 6 });
    expect(s.toolbox).toMatchObject({ y: 0, h: 6 });
    expect(layout(120, 10).toolbar).not.toBe(null);
  });

  it('toolbarButtons: full labels when all seven fit (≥66), compact [u] [U] [L] [0] [V] [R▶] [?] below, drops ? then Fit (then Layout, Redo, Validate, Undo; Run last) when too narrow', () => {
    const full = toolbarButtons(180);
    expect(full.map((b) => b.label).join(' ')).toBe('[ Undo ] [ Redo ] [ Layout ] [ Fit ] [ Validate ] [ Run ▶ ] [ ? ]');
    expect(full[0]!.x).toBe(1);
    for (let i = 1; i < full.length; i++) expect(full[i]!.x).toBe(full[i - 1]!.x + full[i - 1]!.w + 1);
    // Full labels need 66 cells (65 from x=1); narrower, all seven compact ones (never fewer buttons
    // on a wider toolbar).
    expect(toolbarButtons(66).map((b) => b.label).join(' ')).toBe('[ Undo ] [ Redo ] [ Layout ] [ Fit ] [ Validate ] [ Run ▶ ] [ ? ]');
    expect(toolbarButtons(65).map((b) => b.label).join(' ')).toBe('[u] [U] [L] [0] [V] [R▶] [?]');
    expect(toolbarButtons(180, { compact: true }).map((b) => b.label).join(' ')).toBe('[u] [U] [L] [0] [V] [R▶] [?]');
    const compact = toolbarButtons(61);
    expect(compact.map((b) => b.label).join(' ')).toBe('[u] [U] [L] [0] [V] [R▶] [?]');
    expect(toolbarButtons(29).map((b) => b.action)).toContain('help');
    expect(toolbarButtons(28).map((b) => b.action)).toEqual(['undo', 'redo', 'layout', 'fit', 'validate', 'run']);
    expect(toolbarButtons(24).map((b) => b.action)).toEqual(['undo', 'redo', 'layout', 'validate', 'run']);
    expect(toolbarButtons(20).map((b) => b.action)).toEqual(['undo', 'redo', 'validate', 'run']);
    expect(toolbarButtons(12).map((b) => b.action)).toEqual(['undo', 'run']);
    expect(toolbarButtons(5).map((b) => b.action)).toEqual(['run']);
    for (const w of [10, 24, 28, 40, 62, 100]) for (const b of toolbarButtons(w)) expect(b.x + b.w).toBeLessThanOrEqual(w);
  });

  it('header: full at 180 cols contains "editing mine.json", shortened form, null when no room; never overlaps a button', () => {
    const L = layout(180, 45);
    expect(L.header!.text).toBe(HEAD);
    expect(L.header!.text).toContain('editing mine.json');
    expect(L.header!.x).toBe(180 - HEAD.length - 1); // right-aligned as before M6
    // Inspector open at 100 cols: 54-col toolbar, compact buttons, the short form.
    expect(layout(100, 30, { inspector: true }).header!.text).toBe(' saved ');
    expect(layout(100, 30, { inspector: true, head: ' mine · editing mine.json · saving… ', status: 'saving' }).header!.text).toBe(' saving… ');
    expect(layout(100, 30, { inspector: true, head: ' mine · editing mine.json · CONFLICT (s to resolve) ', status: 'conflict' }).header!.text).toBe(' CONFLICT (s) ');
    expect(layout(34, 30).header).toBe(null); // 29-col button row + 2 gap leaves no room for " saved "
    for (let cols = 20; cols <= 200; cols++) {
      for (const inspector of [false, true]) {
        const M = layout(cols, 30, { inspector });
        if (!M.header || !M.toolbar) continue;
        const last = M.buttons.at(-1)!;
        expect(M.header.x).toBeGreaterThanOrEqual(last.x + last.w + 2);
        expect(M.header.x + M.header.text.length).toBeLessThanOrEqual(M.toolbar.w);
      }
    }
  });

  it('header: a CONFLICT takes compact labels, then fewer buttons, before it gives up the toolbar', () => {
    const conflict = ' mine · editing mine.json · CONFLICT (s to resolve) ';
    // 80 cols: full labels end at 66, no room for the 14-col short form; compact labels make room.
    const L = layout(80, 24, { head: conflict, status: 'conflict' });
    expect(L.header!.text).toBe(' CONFLICT (s) ');
    expect(L.buttons.map((b) => b.label).join(' ')).toBe('[u] [U] [L] [0] [V] [R▶] [?]');
    // 40 cols: even compact needs 29; buttons go (? and Fit) so the conflict shows.
    const N = layout(40, 24, { head: conflict, status: 'conflict' });
    expect(N.header!.text).toBe(' CONFLICT (s) ');
    expect(N.buttons.map((b) => b.action)).toEqual(['undo', 'redo', 'layout', 'validate', 'run']);
    // No conflict: the buttons win (the editor puts the header on the rule row instead).
    expect(layout(70, 24).buttons.map((b) => b.label)).toContain('[ Undo ]');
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
    const T = layout(100, 15); // 11 rows: the toggle and all ten items, no headings
    expect(hitChrome(T, 1, T.toolbox.y)).toEqual({ kind: 'toolboxToggle' });
    PRESETS.forEach((t, i) => expect(hitChrome(T, 1, T.toolbox.y + 1 + i)).toEqual({ kind: 'tool', preset: t.id }));
  });

  it('hitChrome: each button span, header, toggle row, every tool row (open and collapsed), inert blanks, null inside graph', () => {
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
    for (const st of ['open', 'collapsed'] as const) {
      const T = layout(180, 45, { toolbox: st });
      for (let x = 0; x < T.toolbox.w; x++) {
        expect(hitChrome(T, x, 1)).toEqual({ kind: 'toolboxToggle' });
        const rows = Array.from({ length: 40 }, (_, y) => hitChrome(T, x, 2 + y)!);
        expect(rows.filter((t) => t.kind === 'tool')).toEqual(PRESETS.map((t) => ({ kind: 'tool', preset: t.id })));
        expect(hitChrome(T, x, 2)).toEqual(st === 'open' ? { kind: 'inert' } : { kind: 'tool', preset: 'agent' }); // the AI heading
        expect(hitChrome(T, x, 41)).toEqual({ kind: 'inert' });
      }
      expect(hitChrome(T, T.toolbox.w, 2)).toBe(null); // first graph column
      expect(hitChrome(T, 100, 20)).toBe(null);
      expect(hitChrome(T, 5, 42)).toBe(null); // footer: not chrome
    }
    const H = layout(30, 20);
    expect(hitChrome(H, 0, 2)).toBe(null); // hidden toolbox: the graph starts at x=0
    // The inspector is not chrome; its row-0 cells are outside the (narrower) toolbar.
    const I = layout(100, 30, { inspector: true });
    expect(hitChrome(I, 60, 0)).toBe(null);
  });

  it('drawChrome: no ─ │ ╭ ╮ ╰ ╯ anywhere in toolbar or toolbox (both states)', () => {
    for (const st of ['open', 'collapsed'] as const) {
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
    const tb = scr.dump().split('\n').slice(1, 19).map((l) => l.slice(0, 19).trimEnd());
    expect(tb).toEqual([
      ' Add nodes «',
      ' AI', ' ◉  Agent', ' ◈  Custom Agent', ' ↗  Existing Agent',
      ' Automation', ' >_ Command', ' #! Script', ' ✓  Test',
      ' Control', ' ◇  Human Gate', ' ⊕  Join',
      ' Output', ' ≡  Report', ' ◎  End',
      '', ' drag onto a line', ' or click a +',
    ]);
    expect(rowText(scr, 0)).toContain('[ Run ▶ ]');
    expect(rowText(scr, 0)).toContain('editing mine.json');
    const C = layout(180, 45, { toolbox: 'collapsed' });
    const sc = new Screen(180, 45);
    drawChrome(sc, p, C, ST);
    expect(sc.dump().split('\n').slice(1, 12).map((l) => l.slice(0, 4).trimEnd())).toEqual([' »', ' ◉', ' ◈', ' ↗', ' >_', ' #!', ' ✓', ' ◇', ' ⊕', ' ≡', ' ◎']);
    // Short toolbox: no headings or hints, nothing past h.
    const S = layout(180, 15);
    const ss = new Screen(180, 15);
    drawChrome(ss, p, S, ST);
    expect(S.toolbox.h).toBe(11);
    expect(ss.dump()).not.toMatch(/drag onto|Automation/);
    expect(ss.dump()).toContain('◎  End');
    expect(rowText(ss, 12).slice(0, 19).trim()).toBe('');
    // Hidden: nothing drawn in the graph rows.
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
    const snap: RunSnapshot = {
      run_id: 'r1', repo: '/x', workflow: 'wf', state: 'running', detail: '', rex_session: null, canvas_block: null, started_at: null, workflow_changed: false,
      nodes: [
        { id: 'start', type: 'start', status: 'done', iter: 1, label: 'start' },
        { id: 'done', type: 'end', status: 'not reached', iter: 0, label: 'done' },
      ],
      edges: [{ id: 'e1', from: 'start', port: 'out', to: 'done', loop: false, max: null, traversals: 0, on_exhausted: null }],
      holds: [], overrides: [], paused: false, generation: 1,
    };
    const px = new PixelTier();
    const frames: SpriteFrame[] = [];
    (px as unknown as { layer: unknown }).layer = { enabled: true, frame: (f: SpriteFrame) => (frames.push(f), '') };
    const view = { ox: 4, oy: 2, selected: null };
    px.frame(snap, buildScene(snap), view, p, { cols: 167, rows: 41, left: 13, top: 1 }, false);
    px.frame(snap, buildScene(snap), view, p, { cols: 167, rows: 41, left: 13, top: 1 }, true);
    px.frame(snap, buildScene(snap), view, p, { cols: 80, rows: 21 }, false); // app.ts: unchanged call
    expect(frames.map((f) => f.view)).toEqual([
      { ox: 4, oy: 2, cols: 167, rows: 41, left: 13, top: 1 },
      { ox: 4, oy: 2, cols: 167, rows: 0, left: 13, top: 1 },
      { ox: 4, oy: 2, cols: 80, rows: 21, left: 0, top: 0 },
    ]);
  });
});
