import { describe, expect, it } from 'vitest';
import { GestureTracker } from '../../src/canvas/gesture.ts';
import type { GestureEvent } from '../../src/canvas/interaction.ts';
import type { Mouse } from '../../src/canvas/term.ts';

/** Targets are plain strings: the cell's column picks one ("a" for x < 10, "b" otherwise). */
const hit = (x: number) => (x < 10 ? 'a' : 'b');

function rig(doubleMs = 400) {
  let clock = 1000;
  const g = new GestureTracker<string>({ now: () => clock, doubleMs, key: (t) => t });
  const m = (o: Partial<Mouse> & { x: number; y: number }): Mouse => ({ button: 0, release: false, drag: false, wheel: 0, ...o });
  const feed = (mm: Mouse) => g.feed(mm, hit);
  return {
    g,
    tick: (ms: number) => void (clock += ms),
    press: (x: number, y: number, button = 0) => feed(m({ x, y, button })),
    move: (x: number, y: number, button = 0) => feed(m({ x, y, button, drag: true })),
    release: (x: number, y: number, button = 0) => feed(m({ x, y, button, release: true })),
    wheel: (x: number, y: number, wheel: -1 | 1) => feed(m({ x, y, wheel })),
  };
}

const kinds = (evs: GestureEvent<string>[]) => evs.map((e) => (e.kind === 'click' ? `click${e.count}` : e.kind));

/** press + release in one cell, then `gap` ms until the next press. */
function click(r: ReturnType<typeof rig>, x: number, y = 3, gap = 0): string[] {
  const out = [...kinds(r.press(x, y)), ...kinds(r.release(x, y))];
  r.tick(gap);
  return out;
}

describe('GestureTracker (M6)', () => {
  it('GestureTracker: press+release same cell → click 1; second within window same key → click 2; 401 ms → 1; different key → 1; drag in between → 1; triple → 2,1', () => {
    let r = rig();
    const evs = [...r.press(2, 3), ...r.release(2, 3)];
    expect(evs[0]).toEqual({ kind: 'press', t: 'a', x: 2, y: 3, button: 0 });
    expect(evs[1]).toEqual({ kind: 'click', t: 'a', x: 2, y: 3, button: 0, count: 1 });

    // second within the window, same key (another cell of the same target counts)
    r.tick(200);
    expect(click(r, 4)).toEqual(['press', 'click2']);

    // exactly at the window edge still doubles; one ms past does not
    r = rig();
    click(r, 2, 3, 400);
    expect(click(r, 2)).toEqual(['press', 'click2']);
    r = rig();
    click(r, 2, 3, 401);
    expect(click(r, 2)).toEqual(['press', 'click1']);

    // different key
    r = rig();
    click(r, 2, 3, 100);
    expect(click(r, 12)).toEqual(['press', 'click1']);

    // different button
    r = rig();
    click(r, 2, 3, 100);
    expect([...kinds(r.press(2, 3, 1)), ...kinds(r.release(2, 3, 1))]).toEqual(['press', 'click1']);

    // a drag in between (press-drag-click)
    r = rig();
    click(r, 2, 3, 50);
    expect([...kinds(r.press(2, 3)), ...kinds(r.move(3, 3)), ...kinds(r.release(3, 3))]).toEqual(['press', 'dragStart', 'dragEnd']);
    r.tick(50);
    expect(click(r, 3)).toEqual(['press', 'click1']);

    // triple → 2 then 1; a fourth doubles again
    r = rig();
    expect([click(r, 2, 3, 50), click(r, 2, 3, 50), click(r, 2, 3, 50), click(r, 2, 3, 50)].map((c) => c[1])).toEqual(['click1', 'click2', 'click1', 'click2']);

    // the window is measured from the previous release to this press
    r = rig();
    r.press(2, 3);
    r.tick(1000); // a long hold
    r.release(2, 3);
    r.tick(300);
    expect(click(r, 2)).toEqual(['press', 'click2']);
  });

  it('GestureTracker: slop — same-cell motion ignored; first new cell → dragStart then dragMove; release → dragEnd', () => {
    const r = rig();
    r.press(2, 3);
    expect(r.move(2, 3)).toEqual([]);
    expect(r.g.dragging).toBe(false);
    expect(r.move(3, 4)).toEqual([{ kind: 'dragStart', t: 'a', x0: 2, y0: 3, x: 3, y: 4, button: 0 }]);
    expect(r.g.dragging).toBe(true);
    expect(r.move(3, 4)).toEqual([]);
    expect(r.move(12, 4)).toEqual([{ kind: 'dragMove', t: 'a', x: 12, y: 4, button: 0 }]);
    expect(r.move(13, 5)).toEqual([{ kind: 'dragMove', t: 'a', x: 13, y: 5, button: 0 }]);
    // the target stays the press target; x/y say where the drop is
    expect(r.release(13, 5)).toEqual([{ kind: 'dragEnd', t: 'a', x: 13, y: 5, button: 0 }]);
    expect(r.g.active).toBeNull();
    expect(r.g.dragging).toBe(false);

    // middle button drags carry button 1
    r.press(2, 3, 1);
    expect(r.move(2, 4, 1)).toMatchObject([{ kind: 'dragStart', button: 1 }]);
    expect(r.release(2, 4, 1)).toMatchObject([{ kind: 'dragEnd', button: 1 }]);

    // a release in another cell with no motion seen (lost motion report) is a drag, not a click
    r.press(2, 3);
    expect(r.release(14, 3)).toEqual([
      { kind: 'dragStart', t: 'a', x0: 2, y0: 3, x: 14, y: 3, button: 0 },
      { kind: 'dragEnd', t: 'a', x: 14, y: 3, button: 0 },
    ]);
  });

  it('GestureTracker: cancel → dragCancel and swallows motion + release; press while held → dragAbort then press; abort on focus', () => {
    const r = rig();
    expect(r.g.cancel()).toBeNull(); // idle
    r.press(2, 3);
    r.move(5, 3);
    expect(r.g.cancel()).toEqual({ kind: 'dragCancel', t: 'a' });
    expect(r.g.active).toBe('a'); // until the swallowed release
    expect(r.g.dragging).toBe(false);
    expect(r.g.cancel()).toBeNull(); // already cancelled
    expect(r.move(6, 3)).toEqual([]);
    expect(r.release(6, 3)).toEqual([]);
    expect(r.g.active).toBeNull();

    // cancel before any motion: the release is swallowed too (no click)
    r.press(2, 3);
    expect(r.g.cancel()).toMatchObject({ kind: 'dragCancel' });
    expect(r.release(2, 3)).toEqual([]);
    // and a cancelled press never pairs into a double click
    r.tick(50);
    expect(click(r, 2)).toEqual(['press', 'click1']);

    // a press while a drag is held (its release was lost): dragAbort at the last cell, then the press
    r.press(2, 3);
    r.move(4, 3);
    expect(r.press(12, 6)).toEqual([
      { kind: 'dragAbort', t: 'a', x: 4, y: 3 },
      { kind: 'press', t: 'b', x: 12, y: 6, button: 0 },
    ]);
    expect(r.g.active).toBe('b');
    // a press while a non-drag press is held: just the new press
    expect(r.press(2, 3)).toEqual([{ kind: 'press', t: 'a', x: 2, y: 3, button: 0 }]);
    // a press while swallowing: just the new press, tracked normally
    r.g.cancel();
    expect(kinds(r.press(12, 3))).toEqual(['press']);
    expect(kinds(r.release(12, 3))).toEqual(['click1']);

    // abort (focus-out): dragAbort while dragging, nothing otherwise; idle afterwards
    r.press(2, 3);
    r.move(3, 3);
    r.move(7, 8);
    expect(r.g.abort()).toEqual([{ kind: 'dragAbort', t: 'a', x: 7, y: 8 }]);
    expect(r.g.active).toBeNull();
    expect(r.g.dragging).toBe(false);
    expect(r.release(7, 8)).toEqual([]);
    r.press(2, 3);
    expect(r.g.abort()).toEqual([]);
    expect(r.g.active).toBeNull();
    expect(r.release(2, 3)).toEqual([]);
    expect(r.g.abort()).toEqual([]); // idle
  });

  it('GestureTracker: motion or release with no press ignored; wheel returns []', () => {
    const r = rig();
    expect(r.move(3, 3)).toEqual([]);
    expect(r.release(3, 3)).toEqual([]);
    expect(r.wheel(3, 3, 1)).toEqual([]);
    expect(r.wheel(3, 3, -1)).toEqual([]);
    expect(r.g.active).toBeNull();
    // wheel during a held press changes nothing
    r.press(2, 3);
    expect(r.wheel(2, 3, 1)).toEqual([]);
    expect(r.g.active).toBe('a');
    expect(kinds(r.release(2, 3))).toEqual(['click1']);
  });
});
