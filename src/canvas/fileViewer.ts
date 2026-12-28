/**
 * Each canvas has one Rex file viewer. It opens, or shows another
 * file, only when the user picks one: selecting a step never touches it, and one that the user closed stays closed
 * until the next pick. No screen and no run in here, so that any host can have one: it keeps `block`, the id of the
 * viewer, for the host to save (`onBlock`) and to hand back after a restart.
 */
import fs from 'node:fs';
import { textWidth } from './buffer.ts';
import { clip } from './inspectorRows.ts';
import { FILE_VIEWER, type RexClient, RexError, type ViewerItem, isBlockClosedError, reasonOf } from '../engine/rexClient.ts';

export type ViewerRex = Pick<RexClient, 'offers' | 'newFileViewer' | 'viewerOpen' | 'viewerReload' | 'closeBlock'>;

/** A file that the user picked, among the files of its step. */
export interface FilePick {
  /** What it is a file of, in words. */
  step: string;
  items: readonly ViewerItem[];
  index: number;
}

/** What the viewer refused, and what is on screen instead. */
export interface Refusal {
  asked: { step: string; file: string };
  why: string;
  stays: { step: string; file: string } | null;
}

/** `merged`: a later pick took its place, or the viewer or its canvas was closed meanwhile: nothing more is to be done for it. `unavailable`: read it some other way (`why`: what went wrong, if anything did). */
export type PickOutcome = { status: 'shown' | 'refused' | 'merged' } | { status: 'unavailable'; why: string };

export interface FileViewerOptions {
  rex: ViewerRex;
  /** The block that the viewer opens beside. */
  beside: string;
  /** Is this file being written now? */
  live?: (file: string) => boolean;
  /** A viewer kept from before. */
  block?: string | null;
  /** The id to keep changed. */
  onBlock?: (id: string | null) => void;
  /** Something here changed that a view shows. */
  onChange?: () => void;
  now?: () => number;
  /** Changes whenever the file does. */
  stamp?: (file: string) => string | null;
}

/** A file that is being written is read again this often at most. */
export const RELOAD_MS = 1000;

const stampOf = (file: string): string | null => {
  try {
    const s = fs.statSync(file);
    return `${s.ino} ${s.size} ${s.mtimeMs}`;
  } catch {
    return null;
  }
};
const place = (p: FilePick) => ({ step: p.step, file: p.items[p.index]!.name });

export class FileViewerCoordinator {
  private readonly o: FileViewerOptions;
  private id: string | null;
  /** A pane that was made here and has not shown anything yet. It is closed unless a pick gets to use it. */
  private unused: string | null = null;
  /** Rex's answer to whether it has such viewers. Asked once; an error is no answer. */
  private offered: boolean | null = null;
  /** The latest pick that is not sent yet. */
  private wanted: { pick: FilePick; done: (r: PickOutcome) => void } | null = null;
  /** The work on the picks, and a reload that is under way. The two never speak to a viewer at the same time. */
  private busy = false;
  private working: Promise<void> | null = null;
  private reloading: Promise<void> | null = null;
  /** What was opened last, the file as it was when the viewer last read it, and whether it is known to be another now. */
  private shown: { pick: FilePick; stamp: string | null; behind: boolean; refused: string | null } | null = null;
  private refusal: Refusal | null = null;
  private readAt = -Infinity;
  private lookedAt = -Infinity;
  /** Goes up when the viewer or the canvas is closed: an answer to what was asked before that changes nothing any more. */
  private life = 0;
  private disposed = false;

  constructor(o: FileViewerOptions) {
    this.o = o;
    this.id = o.block ?? null;
  }

  get block(): string | null {
    return this.id;
  }

  /** The file that was opened last, while its viewer is there. In the viewer itself the user may have gone on to another one. */
  get file(): string | null {
    return this.shown ? this.shown.pick.items[this.shown.pick.index]!.path : null;
  }

  get refused(): Refusal | null {
    return this.refusal;
  }

  /** Has the file changed since the viewer read it? As of the last `tick`. */
  get behind(): boolean {
    return !!this.shown?.behind;
  }

  /** Picks are sent one after the other, and those that come meanwhile are one: the last of them. So no slow answer brings back an earlier file. */
  pick(pick: FilePick): Promise<PickOutcome> {
    if (this.disposed) return Promise.resolve({ status: 'merged' });
    return new Promise((done) => {
      this.wanted?.done({ status: 'merged' });
      this.wanted = { pick, done };
      if (!this.busy) this.working = this.work();
    });
  }

  private async work(): Promise<void> {
    this.busy = true;
    for (let w = this.take(); w; w = this.take()) {
      const { life } = this;
      let r: PickOutcome;
      try {
        await this.reloading;
        r = this.over(life) ? { status: 'merged' } : await this.show(w.pick, life);
      } catch (e) {
        r = { status: 'unavailable', why: reasonOf(e) };
      }
      // The next pick, if there is one, uses it.
      if (!this.wanted) await this.tidy();
      w.done(r.status !== 'shown' && this.over(life) ? { status: 'merged' } : r);
      if (!this.disposed) this.o.onChange?.();
    }
    this.busy = false;
  }

  private take() {
    const w = this.wanted;
    this.wanted = null;
    return w;
  }

  /** Is what began in `life` not wanted any more? */
  private over(life: number): boolean {
    return life !== this.life || this.wanted !== null;
  }

  private async show(pick: FilePick, life: number): Promise<PickOutcome> {
    const merged: PickOutcome = { status: 'merged' };
    this.offered ??= await this.o.rex.offers(FILE_VIEWER);
    if (this.over(life)) return merged;
    if (!this.offered) return { status: 'unavailable', why: '' };
    // It may have been closed since: then there is a new one, once.
    for (let again = false; ; again = true) {
      if (!this.id) {
        const made = await this.o.rex.newFileViewer(this.o.beside);
        this.unused = made;
        if (this.disposed) return merged; // `tidy` closes it
        this.keep(made);
        again = true;
      }
      if (this.over(life)) return merged;
      const id = this.id!;
      const file = pick.items[pick.index]!.path;
      const stamp = this.stamp(file);
      const at = this.now();
      const r = await this.o.rex.viewerOpen(id, pick.items, pick.index);
      if (r.status === 'ok' && this.unused === id) this.unused = null; // it is the user's now, whatever happens here
      if (life !== this.life) return merged;
      if (r.status === 'ok') {
        this.shown = { pick, stamp, behind: false, refused: null };
        this.refusal = null;
        this.readAt = this.lookedAt = at;
        return { status: 'shown' };
      }
      if (r.status === 'refused') {
        if (this.wanted) return merged;
        this.refusal = { asked: place(pick), why: r.why, stays: this.shown && place(this.shown.pick) };
        return { status: 'refused' };
      }
      this.gone();
      if (this.wanted) return merged;
      if (again) throw new Error('the viewer was closed at once');
    }
  }

  /** Close a pane that nothing was ever shown in. If Rex does not do it now, it is kept, for the next pick or the next try. */
  private async tidy(): Promise<void> {
    const id = this.unused;
    if (!id) return;
    this.unused = null;
    if (this.id === id) this.keep(null);
    try {
      await this.o.rex.closeBlock(id);
    } catch (e) {
      if (e instanceof RexError && isBlockClosedError(e.stderr)) return;
      this.unused = id;
      if (!this.id && !this.disposed) this.keep(id);
    }
  }

  /** To be called every now and then: reads the file on screen again while it is being written, and notices when another one has changed. */
  async tick(): Promise<void> {
    if (this.disposed || this.busy || this.reloading) return;
    const { shown, id } = this;
    const now = this.now();
    if (this.unused) {
      if (now - this.lookedAt < RELOAD_MS) return;
      this.lookedAt = now;
      // A pick that comes now waits for this as for a reload.
      return (this.reloading = this.tidy().finally(() => (this.reloading = null)));
    }
    if (!shown || !id || now - this.readAt < RELOAD_MS) return;
    const file = this.file!;
    const live = !!this.o.live?.(file);
    if (!live && now - this.lookedAt < RELOAD_MS) return;
    this.lookedAt = now;
    const stamp = this.stamp(file);
    if (stamp === shown.stamp) return void (shown.behind = false);
    if (!live || shown.refused === stamp) return this.fell(shown);
    this.readAt = now;
    return (this.reloading = this.reload(id, shown, stamp).finally(() => (this.reloading = null)));
  }

  private async reload(id: string, shown: NonNullable<FileViewerCoordinator['shown']>, stamp: string | null): Promise<void> {
    try {
      const r = await this.o.rex.viewerReload(id);
      if (this.disposed || this.id !== id || this.shown !== shown) return;
      if (r.status === 'closed') return this.gone();
      if (r.status === 'refused') {
        shown.refused = stamp;
        return this.fell(shown);
      }
      shown.stamp = stamp;
      shown.behind = false;
    } catch {
      // Rex does not answer now: the next one tries again.
    }
  }

  /** What the viewer has is not what the file says any more. */
  private fell(shown: NonNullable<FileViewerCoordinator['shown']>): void {
    if (shown.behind) return;
    shown.behind = true;
    this.o.onChange?.();
  }

  /** The user has read what was refused. */
  dismiss(): boolean {
    const had = !!this.refusal;
    this.refusal = null;
    return had;
  }

  /** Somebody saw that the viewer is closed. It opens again only with the next pick: none from before is worth anything now. */
  closed(): void {
    if (!this.id || this.disposed) return;
    this.life++;
    this.drop();
    this.gone();
  }

  /**
   * The canvas is closing. What is under way comes to nothing, and an empty pane goes; a viewer that shows something is
   * the user's and stays. Resolves once Rex has answered.
   */
  async dispose(): Promise<void> {
    if (!this.disposed) {
      this.disposed = true;
      this.life++;
      this.drop();
    }
    await this.working;
    await this.reloading;
    await this.tidy();
  }

  private drop(): void {
    this.wanted?.done({ status: 'merged' });
    this.wanted = null;
  }

  private gone(): void {
    if (this.unused === this.id) this.unused = null;
    this.shown = null;
    this.refusal = null;
    this.keep(null);
    this.o.onChange?.();
  }

  private keep(id: string | null): void {
    this.id = id;
    this.o.onBlock?.(id);
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private stamp(file: string): string | null {
    return (this.o.stamp ?? stampOf)(file);
  }
}

const MAX_NAME = 32;
/** A file and its step, whose name may be a long one. */
const named = (x: { step: string; file: string }, w = MAX_NAME) => `${clip(x.file, w)} of ${clip(x.step, w)}`;

/** The refusal in words: what was asked for, and what is still there. */
export function refusalText(r: Refusal): { asked: string; stays: string } {
  return {
    asked: `Rex cannot show ${named(r.asked)}: ${r.why}`,
    // In the viewer itself the user may have gone on to another of its files.
    stays: r.stays ? `Last opened from here: ${named(r.stays)}` : 'Nothing else is open in the viewer',
  };
}

/** Both in one line of `w` columns: the two files are named in any, and the reason has what is left. */
export function refusalLine(r: Refusal, w: number): string {
  const line = (n: number) => `Cannot show ${named(r.asked, n)} · ${r.stays ? `last opened: ${named(r.stays, n)}` : 'nothing else is open'}`;
  let n = MAX_NAME;
  while (n > 6 && textWidth(line(n)) > w) n--;
  return clip(`${line(n)} · ${r.why}`, w);
}
