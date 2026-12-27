/**
 * Which keys may still be held down. A step that gives consent needs a key press of its own, and a key that
 * stays down keeps coming, also after another one was pressed meanwhile. So every key is followed by itself,
 * from the list to the card, its files and its confirm: whoever takes keys there shares one of these.
 */
import type { Key } from './term.ts';

/** Where the terminal reports no key releases: a key that comes again sooner may be held down (macOS waits up to 1.8 s before it repeats one). */
const HELD_MS = 2000;

/** Names the key itself: Shift may change while it is down. */
export const physicalKey = (k: Key): string => (k.kind === 'key' ? k.name : (k.ctrl ? '^' : '') + k.ch.toLowerCase());

export class HeldKeys {
  private readonly now: () => number;
  /** When each key came last. */
  private readonly seen = new Map<string, number>();

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** To be told of every key once. True: it may still be down from before, so this is no new press of it. */
  press(k: Key): boolean {
    const now = this.now();
    for (const [id, at] of this.seen) if (now - at >= HELD_MS) this.seen.delete(id);
    const id = physicalKey(k);
    const held = !!k.repeat || (!k.fresh && this.seen.has(id));
    this.seen.set(id, now);
    return held;
  }
}
