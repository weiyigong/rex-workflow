/** The terminal of a block, for the list blocks and the canvas alike: how large it may be, and what its keys are bound to. */
import { PassThrough } from 'node:stream';
import { Term } from '../canvas/term.ts';
import type { BlockContext, BoundAction } from './rexProtocol.ts';

/** All blocks share one process, so no terminal may ask for more than this. A larger one is drawn in part. */
const MAX_COLS = 512;
const MAX_ROWS = 256;
const MAX_CELLS = 65_536;

export function boundedSize(cols: number, rows: number): { cols: number; rows: number } {
  const within = (n: number, max: number) => (Number.isNaN(n) ? 1 : Math.max(1, Math.min(max, Math.floor(n))));
  const c = within(cols, MAX_COLS);
  return { cols: c, rows: Math.min(within(rows, MAX_ROWS), Math.floor(MAX_CELLS / c)) };
}

/** A terminal whose output Rex gets, and whose input comes from `BoundInput.feed`. */
export function blockTerm(ctx: Pick<BlockContext, 'write'>): Term {
  const output = new PassThrough({ encoding: 'utf8' });
  output.on('data', (s: string) => ctx.write(s));
  // Releases, so that a key that is held down is not taken for two (DecisionCard).
  return new Term(new PassThrough() as never, output as never, { releases: true });
}

/** What Rex says that the key now coming in is bound to: for that one key, also when it comes in parts. */
export class BoundInput {
  private bound: { actions: BoundAction[]; used: boolean } | null = null;

  feed(term: Term | null, data: string, actions?: BoundAction[]): void {
    if (actions) this.bound = { actions, used: false };
    else if (!term?.pending) this.bound = null;
    term?.feed(data);
    if (!term?.pending) this.bound = null; // it was no key, or it is done
  }

  /**
   * For the key that is complete now. `actions` undefined: Rex does not say. `seen`: Rex says that this key was pressed.
   * It says so of one key: more that came with it are bound to nothing, and nobody was seen to press them.
   */
  take(): { actions: BoundAction[] | undefined; seen: boolean } {
    const b = this.bound;
    if (!b) return { actions: undefined, seen: false };
    const { used } = b;
    b.used = true;
    return used ? { actions: [], seen: false } : { actions: b.actions, seen: true };
  }

  clear(): void {
    this.bound = null;
  }
}
