/**
 * M6 gesture tracker (DESIGN-M6 §2.4): turns SGR cell mouse events (`?1000h ?1002h ?1006h`: press,
 * motion while a button is held, release, wheel) into press / drag / click / double-click events.
 * Pure: no I/O; the clock is injected.
 *
 * - The target `t` of every event after a press is the PRESS target (the gesture's subject); the
 *   event's x/y say where the pointer is now, so the app hit-tests a drop itself.
 * - A drag starts at the first motion to a cell other than the press cell. A release in another
 *   cell with no motion seen (a lost motion report) is a drag too: dragStart, then dragEnd.
 * - Buttons are reported, never filtered (the app decides what each one does).
 */
import type { GestureEvent } from './interaction.ts';
import type { Mouse } from './term.ts';

interface Held<T> {
  t: T;
  x: number;
  y: number;
  button: number;
  at: number;
}

export class GestureTracker<T> {
  private readonly now: () => number;
  private readonly doubleMs: number;
  private readonly key: (t: T) => string;
  /** The press being tracked (its release not seen yet). */
  private held: Held<T> | null = null;
  private drag = false;
  /** After cancel(): motion is ignored and the next release ends the gesture silently. */
  private swallow = false;
  /** Last reported pointer cell of the held press. */
  private lastX = 0;
  private lastY = 0;
  /** The previous single click, while it can still become a double click. */
  private prev: { key: string; button: number; at: number } | null = null;

  constructor(o: { now: () => number; doubleMs: number; key: (t: T) => string }) {
    this.now = o.now;
    this.doubleMs = o.doubleMs;
    this.key = o.key;
  }

  /** wheel events return [] (the app handles wheel before calling feed). */
  feed(m: Mouse, hit: (x: number, y: number) => T): GestureEvent<T>[] {
    if (m.wheel !== 0) return [];
    if (m.release) return this.release(m);
    if (m.drag) return this.motion(m);
    const out = this.held ? this.abort() : [];
    const t = hit(m.x, m.y);
    this.held = { t, x: m.x, y: m.y, button: m.button, at: this.now() };
    this.lastX = m.x;
    this.lastY = m.y;
    out.push({ kind: 'press', t, x: m.x, y: m.y, button: m.button });
    return out;
  }

  /** Esc: dragCancel if a press is held (then swallow until release). */
  cancel(): GestureEvent<T> | null {
    const h = this.held;
    if (!h || this.swallow) return null;
    this.swallow = true;
    this.drag = false;
    this.prev = null;
    return { kind: 'dragCancel', t: h.t };
  }

  /** focus-out: dragAbort if dragging; idle otherwise. */
  abort(): GestureEvent<T>[] {
    const h = this.held;
    const out: GestureEvent<T>[] = h && this.drag ? [{ kind: 'dragAbort', t: h.t, x: this.lastX, y: this.lastY }] : [];
    this.reset();
    return out;
  }

  /** non-null between press and release (or until the swallowed release). */
  get active(): T | null {
    return this.held ? this.held.t : null;
  }

  get dragging(): boolean {
    return this.drag;
  }

  private reset(): void {
    this.held = null;
    this.drag = false;
    this.swallow = false;
    this.prev = null;
  }

  private motion(m: Mouse): GestureEvent<T>[] {
    const h = this.held;
    if (!h || this.swallow) return [];
    if (m.x === this.lastX && m.y === this.lastY) return [];
    this.lastX = m.x;
    this.lastY = m.y;
    if (this.drag) return [{ kind: 'dragMove', t: h.t, x: m.x, y: m.y, button: h.button }];
    this.drag = true;
    this.prev = null;
    return [{ kind: 'dragStart', t: h.t, x0: h.x, y0: h.y, x: m.x, y: m.y, button: h.button }];
  }

  private release(m: Mouse): GestureEvent<T>[] {
    const h = this.held;
    if (!h) return [];
    if (this.swallow) {
      this.reset();
      return [];
    }
    const out: GestureEvent<T>[] = [];
    if (!this.drag && (m.x !== h.x || m.y !== h.y)) out.push(...this.motion({ ...m, release: false, drag: true }));
    if (this.drag) {
      out.push({ kind: 'dragEnd', t: h.t, x: m.x, y: m.y, button: h.button });
      this.reset();
      return out;
    }
    const key = this.key(h.t);
    const p = this.prev;
    const count: 1 | 2 = p && p.key === key && p.button === h.button && h.at - p.at <= this.doubleMs ? 2 : 1;
    this.held = null;
    this.prev = count === 1 ? { key, button: h.button, at: this.now() } : null;
    out.push({ kind: 'click', t: h.t, x: m.x, y: m.y, button: h.button, count });
    return out;
  }
}
