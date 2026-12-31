import { describe, expect, it } from 'vitest';
import { Screen } from '../../src/canvas/buffer.ts';
import { palette } from '../../src/canvas/renderer.ts';
import type { Key, Mouse } from '../../src/canvas/term.ts';
import { type ListRow, boxScrollKey, boxScrollWheel, clampList, drawBox, drawList, dropLast, inputKey, listClick, listHit, listKey, listWheel, newBoxScroll, newList } from '../../src/canvas/widgets.ts';

const ch = (c: string, extra: Partial<Extract<Key, { kind: 'char' }>> = {}): Key => ({ kind: 'char', ch: c, ctrl: false, alt: false, ...extra });
const named = (name: Extract<Key, { kind: 'key' }>['name']): Key => ({ kind: 'key', name, shift: false });
const click = (x: number, y: number, extra: Partial<Mouse> = {}): Mouse => ({ button: 0, x, y, release: false, drag: false, wheel: 0, ...extra });

type R = ListRow & { t: string };
/** `#` rows are headers; everything else is selectable. */
const rows = (...ts: string[]): R[] => ts.map((t) => ({ t, selectable: !t.startsWith('#') }));
// 0:#A 1:a1 2:a2 3:# (blank) 4:#B 5:b1 6:b2 7:b3 8:#C 9:c1
const SECTIONS = rows('#A', 'a1', 'a2', '#', '#B', 'b1', 'b2', 'b3', '#C', 'c1');

describe('list widget', () => {
  it('starts on the first selectable row and skips headers when moving', () => {
    const st = newList();
    clampList(st, SECTIONS, 5);
    expect(st.cursor).toBe(1);
    expect(listKey(st, SECTIONS, named('down'), 5)).toBe('moved');
    expect(st.cursor).toBe(2);
    listKey(st, SECTIONS, ch('j'), 5);
    expect(st.cursor).toBe(5); // over the blank row and the #B header
    listKey(st, SECTIONS, ch('k'), 5);
    expect(st.cursor).toBe(2);
    listKey(st, SECTIONS, named('up'), 5);
    listKey(st, SECTIONS, named('up'), 5);
    expect(st.cursor).toBe(1); // stays on the first item
  });

  it('j/k only with vi keys; Enter / Esc are reported; other keys are not handled', () => {
    const st = newList();
    clampList(st, SECTIONS, 5);
    expect(listKey(st, SECTIONS, ch('j'), 5, { vi: false })).toBe(null);
    expect(st.cursor).toBe(1);
    expect(listKey(st, SECTIONS, named('enter'), 5)).toBe('enter');
    expect(listKey(st, SECTIONS, named('esc'), 5)).toBe('esc');
    expect(listKey(st, SECTIONS, ch('x'), 5)).toBe(null);
  });

  it('Home / End / PgUp / PgDn land on items, and scroll keeps the cursor visible', () => {
    const st = newList();
    clampList(st, SECTIONS, 4);
    listKey(st, SECTIONS, named('end'), 4);
    expect(st.cursor).toBe(9);
    expect(st.scroll).toBe(6); // rows 6..9 shown
    listKey(st, SECTIONS, named('home'), 4);
    expect(st.cursor).toBe(1);
    expect(st.scroll).toBe(0); // the #A header above the first item is shown too
    listKey(st, SECTIONS, named('pgdn'), 4); // 1 + 3 = 4, a header: on to b1
    expect(st.cursor).toBe(5);
    listKey(st, SECTIONS, named('pgdn'), 4); // 5 + 3 = 8, a header: on to c1
    expect(st.cursor).toBe(9);
    listKey(st, SECTIONS, named('pgup'), 4); // 9 - 3 = 6
    expect(st.cursor).toBe(6);
    expect(st.scroll).toBeLessThanOrEqual(6);
    expect(st.scroll + 4).toBeGreaterThan(6);
  });

  it('scrolling up onto the first item of a section reveals its header', () => {
    const st = { cursor: 9, scroll: 6 };
    clampList(st, SECTIONS, 4);
    listKey(st, SECTIONS, named('up'), 4); // b3 is visible: no scroll
    expect([st.cursor, st.scroll]).toEqual([7, 6]);
    listKey(st, SECTIONS, named('up'), 4); // b2 visible
    listKey(st, SECTIONS, named('up'), 4); // b1 at row 5 is above the view: show #B (4) and the blank (3) too
    expect([st.cursor, st.scroll]).toEqual([5, 3]);
  });

  it('wheel scrolls the view and drags the cursor into it', () => {
    const st = newList();
    clampList(st, SECTIONS, 4);
    listWheel(st, SECTIONS, 4, 1);
    expect(st.scroll).toBe(3);
    expect(st.cursor).toBe(5); // first item in rows 3..6
    listWheel(st, SECTIONS, 4, 1);
    expect(st.scroll).toBe(6); // clamped to the end
    expect(st.cursor).toBe(6);
    listWheel(st, SECTIONS, 4, -1);
    listWheel(st, SECTIONS, 4, -1);
    expect(st.scroll).toBe(0);
    expect(st.cursor).toBe(2); // last item in rows 0..3
  });

  it('a click selects a row; a click on the selected row activates it; headers and the outside are ignored', () => {
    const st = newList();
    const r = { x: 2, y: 3, w: 20, h: 5 };
    clampList(st, SECTIONS, r.h);
    expect(listHit(st, SECTIONS, r, { x: 2, y: 3 })).toBe(0);
    expect(listHit(st, SECTIONS, r, { x: 1, y: 3 })).toBe(null);
    expect(listHit(st, SECTIONS, r, { x: 2, y: 8 })).toBe(null);
    expect(listClick(st, SECTIONS, r, click(5, 3))).toBe(null); // #A header
    expect(listClick(st, SECTIONS, r, click(5, 5))).toBe('select'); // a2
    expect(st.cursor).toBe(2);
    expect(listClick(st, SECTIONS, r, click(5, 5))).toBe('activate');
    expect(listClick(st, SECTIONS, r, click(5, 4, { release: true }))).toBe(null);
    expect(listClick(st, SECTIONS, r, click(5, 4, { button: 2 }))).toBe(null);
    expect(st.cursor).toBe(2);
    // With the view scrolled, a click maps through the scroll offset.
    st.scroll = 5;
    expect(listClick(st, SECTIONS, r, click(5, 4))).toBe('select');
    expect(st.cursor).toBe(6);
  });

  it('a row that the pointer did not go to is selected by the first click there and activated by the next one', () => {
    const st = newList();
    const scr = new Screen(20, 12);
    const at = (y: number, h: number) => ({ x: 0, y, w: 20, h });
    const draw = (r: ReturnType<typeof at>) => drawList(scr, palette(true), r, st, SECTIONS, () => {});
    clampList(st, SECTIONS, 4);
    draw(at(0, 4)); // a1 is in line 1, and shown as selected
    const twice = (r: ReturnType<typeof at>, y: number) => {
      draw(r);
      expect(listClick(st, SECTIONS, r, click(1, y))).toBe('select');
      clampList(st, SECTIONS, r.h, true);
      draw(r);
      expect(listClick(st, SECTIONS, r, click(1, y))).toBe('activate');
    };
    twice(at(1, 4), 2); // the list moved
    listWheel(st, SECTIONS, 4, 1); // over a1, and b1 is the first of the rows in view
    expect(st).toMatchObject({ cursor: 5, scroll: 3 });
    twice(at(1, 4), 3);
    st.scroll = 5;
    twice(at(1, 4), 1); // its header stays out of view
    // What a key selected was chosen, wherever that put it.
    listKey(st, SECTIONS, named('end'), 4);
    draw(at(1, 4));
    expect(listClick(st, SECTIONS, at(1, 4), click(1, 4))).toBe('activate');
  });

  it('drawList highlights the cursor row and marks rows hidden above and below', () => {
    const scr = new Screen(12, 4);
    const p = palette(true);
    const st = { cursor: 5, scroll: 4 };
    const seen: [string, number, boolean][] = [];
    drawList(scr, p, { x: 0, y: 0, w: 12, h: 3 }, st, SECTIONS, (row, y, sel) => {
      seen.push([row.t, y, sel]);
      scr.text(1, y, row.t);
    });
    expect(seen).toEqual([
      ['#B', 0, false],
      ['b1', 1, true],
      ['b2', 2, false],
    ]);
    expect(scr.dump().split('\n')).toEqual([' #B        ↑', ' b1', ' b2        ↓', '']);
    expect(scr.flush()).toContain(p.selBg);
  });

  it('an empty list or one with no items keeps the cursor at 0', () => {
    const st = newList();
    clampList(st, [], 3);
    expect(st).toEqual({ cursor: 0, scroll: 0 });
    const hdr = rows('#A', '#B');
    clampList(st, hdr, 3);
    expect(st.cursor).toBe(0);
    expect(listKey(st, hdr, named('down'), 3)).toBe('moved');
    expect(st.cursor).toBe(0);
  });
});

describe('drawBox', () => {
  it('centres a rounded box, wraps long lines when asked and keeps the last line', () => {
    const scr = new Screen(30, 10);
    const p = palette(true);
    const r = drawBox(scr, p, ['Title', 'a long line that has to wrap in the box', 'last'], { wrap: true });
    expect(r).not.toBeNull();
    const lines = scr.dump().split('\n');
    expect(lines.some((l) => l.includes('╭'))).toBe(true);
    expect(lines.join('\n')).toContain('a long line that has');
    expect(lines.join('\n')).toContain('last');
    const cut = new Screen(30, 6);
    drawBox(cut, p, ['T', '1', '2', '3', '4', '5', 'keys'], { keepLast: true });
    const text = cut.dump();
    expect(text).toContain('…');
    expect(text).toContain('keys');
  });

  it('scroll: an overflowing body scrolls between the fixed title and last line, with ↑/↓ more and the line range shown', () => {
    const p = palette(true);
    const lines = ['Title', ...Array.from({ length: 10 }, (_, i) => `l${i + 1}`), 'keys'];
    const st = newBoxScroll();
    const draw = () => {
      const scr = new Screen(50, 10); // box 8 rows: title, 4 body lines, keys
      drawBox(scr, p, lines, { scroll: st });
      return scr.dump();
    };
    const shown = (t: string) => lines.slice(1, -1).filter((l) => new RegExp(`│ ${l} `).test(t));
    let t = draw();
    expect([t.includes('Title'), t.includes('keys')]).toEqual([true, true]);
    expect(shown(t)).toEqual(['l1', 'l2', 'l3', 'l4']);
    expect(t).toContain('lines 1–4 of 10');
    expect(t).toContain('↓ more');
    expect(t).not.toContain('↑ more');
    expect(st).toMatchObject({ top: 0, page: 4, max: 6 });
    expect(boxScrollKey(st, named('down'))).toBe(true);
    t = draw();
    expect(shown(t)).toEqual(['l2', 'l3', 'l4', 'l5']);
    expect(t).toContain('↑ more');
    expect(boxScrollKey(st, named('pgdn'))).toBe(true);
    expect(st.top).toBe(4);
    boxScrollKey(st, named('end'));
    t = draw();
    expect(shown(t)).toEqual(['l7', 'l8', 'l9', 'l10']);
    expect(t).toContain('lines 7–10 of 10');
    expect(t).not.toContain('↓ more');
    boxScrollKey(st, named('down')); // already at the end
    expect(st.top).toBe(6);
    boxScrollKey(st, named('pgup'));
    expect(st.top).toBe(3);
    boxScrollKey(st, named('home'));
    expect(st.top).toBe(0);
    boxScrollWheel(st, 1);
    expect(st.top).toBe(3);
    boxScrollWheel(st, -1);
    expect(st.top).toBe(0);
    // Other keys are the caller's.
    expect(boxScrollKey(st, named('enter'))).toBe(false);
    expect(boxScrollKey(st, ch('s'))).toBe(false);
    // A body that fits: no marks, nothing to scroll.
    const small = newBoxScroll();
    const scr = new Screen(50, 10);
    drawBox(scr, p, ['T', 'a', 'keys'], { scroll: small });
    expect(scr.dump()).not.toMatch(/more|lines \d/);
    expect(small.max).toBe(0);
    expect(boxScrollKey(small, named('down'))).toBe(true);
    expect(small.top).toBe(0);
  });
});

describe('text input', () => {
  it('appends printable text, deletes graphemes, submits and cancels', () => {
    let s = inputKey('', ch('a')).buf;
    s = inputKey(s, ch('é')).buf;
    s = inputKey(s, ch('👍🏽')).buf;
    expect(s).toBe('aé👍🏽');
    s = inputKey(s, named('backspace')).buf;
    expect(s).toBe('aé');
    expect(inputKey(s, ch('\x07')).buf).toBe('aé');
    expect(inputKey(s, ch('u', { ctrl: true })).buf).toBe('');
    expect(inputKey(s, named('enter'))).toEqual({ buf: 'aé', action: 'submit' });
    expect(inputKey(s, named('esc'))).toEqual({ buf: 'aé', action: 'cancel' });
    expect(dropLast('')).toBe('');
  });
});
