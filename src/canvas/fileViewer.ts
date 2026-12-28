/**
 * Each canvas has one Rex file viewer. It opens, or shows another
 * file, only when the user picks one: selecting a step never touches it, and one that the user closed stays closed
 * until the next pick. No screen and no run in here, so that any host can have one: it keeps `block`, the id of the
 * viewer, for the host to save (`onBlock`) and to hand back after a restart.
 */
import fs from 'node:fs';
import { FILE_VIEWER, type RexClient, type ViewerItem } from '../engine/rexClient.ts';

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

/** `merged`: a later pick took its place before it was sent. `unavailable`: read it some other way (`why`: what went wrong, if anything did). */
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
const firstLine = (e: unknown) => (e as Error).message.split('\n')[0]!;

export class FileViewerCoordinator {
  private readonly o: FileViewerOptions;
  private id: string | null;
  /** Rex's answer to whether it has such viewers. Asked once; an error is no answer. */
  private offered: boolean | null = null;
  /** The latest pick that is not sent yet. */
  private wanted: { pick: FilePick; done: (r: PickOutcome) => void } | null = null;
  private working = false;
  /** What was opened last, and the file as it was when the viewer last read it. */
  private shown: { pick: FilePick; stamp: string | null } | null = null;
  private refusal: Refusal | null = null;
  private readAt = -Infinity;
  private reloading = false;

  constructor(o: FileViewerOptions) {
    this.o = o;
    this.id = o.block ?? null;
  }

  get block(): string | null {
    return this.id;
  }

  /** The file that was opened last, while its viewer is there. */
  get file(): string | null {
    return this.shown ? this.shown.pick.items[this.shown.pick.index]!.path : null;
  }

  get refused(): Refusal | null {
    return this.refusal;
  }

  /** Did the file change since the viewer read it? */
  get behind(): boolean {
    return !!this.shown && this.stamp(this.file!) !== this.shown.stamp;
  }

  /** Picks are sent one after the other, and those that come meanwhile are one: the last of them. So no slow answer brings back an earlier file. */
  pick(pick: FilePick): Promise<PickOutcome> {
    return new Promise((done) => {
      this.wanted?.done({ status: 'merged' });
      this.wanted = { pick, done };
      if (!this.working) void this.work();
    });
  }

  private async work(): Promise<void> {
    this.working = true;
    for (let w = this.take(); w; w = this.take()) {
      let r: PickOutcome;
      try {
        r = await this.show(w.pick);
      } catch (e) {
        r = { status: 'unavailable', why: firstLine(e) };
      }
      w.done(r);
      this.o.onChange?.();
    }
    this.working = false;
  }

  private take() {
    const w = this.wanted;
    this.wanted = null;
    return w;
  }

  private async show(pick: FilePick): Promise<PickOutcome> {
    if (this.offered === null) this.offered = await this.o.rex.offers(FILE_VIEWER);
    if (!this.offered) return { status: 'unavailable', why: '' };
    // It may have been closed since: then there is a new one, once.
    for (let fresh = false; ; fresh = true) {
      if (!this.id) {
        this.keep(await this.o.rex.newFileViewer(this.o.beside));
        fresh = true;
      }
      if (this.wanted) return { status: 'merged' };
      const file = pick.items[pick.index]!.path;
      const stamp = this.stamp(file);
      const at = this.now();
      const r = await this.o.rex.viewerOpen(this.id!, pick.items, pick.index);
      if (r.status === 'ok') {
        this.shown = { pick, stamp };
        this.refusal = null;
        this.readAt = at;
        return { status: 'shown' };
      }
      if (r.status === 'refused') {
        this.refusal = { asked: place(pick), why: r.why, stays: this.shown && place(this.shown.pick) };
        // Nothing was ever shown in it, so it is only an empty pane.
        if (!this.shown && fresh) await this.discard();
        return { status: 'refused' };
      }
      this.closed();
      if (fresh) throw new Error('the viewer was closed at once');
    }
  }

  private async discard(): Promise<void> {
    const id = this.id!;
    this.keep(null);
    await this.o.rex.closeBlock(id).catch(() => undefined);
  }

  /** To be called every now and then: reads the file on screen again while it is being written. */
  async tick(): Promise<void> {
    const { shown, id } = this;
    if (!shown || !id || this.working || this.reloading || this.now() - this.readAt < RELOAD_MS) return;
    const file = this.file!;
    if (!this.o.live?.(file)) return;
    const stamp = this.stamp(file);
    if (stamp === shown.stamp) return;
    this.readAt = this.now();
    this.reloading = true;
    try {
      const r = await this.o.rex.viewerReload(id);
      // Another file may have been picked meanwhile.
      if (this.id !== id || this.shown !== shown) return;
      if (r.status === 'closed') this.closed();
      else shown.stamp = stamp;
    } catch {
      // Rex does not answer now: the next one tries again.
    } finally {
      this.reloading = false;
    }
  }

  /** The user closed the viewer. It opens again only with the next pick. */
  closed(): void {
    if (!this.id) return;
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

/** The refusal in words: what was asked for, and what is still there. `line`: both in one, what matters first. */
export function refusalText(r: Refusal): { asked: string; stays: string; line: string } {
  return {
    line: `Cannot show ${r.asked.file} of ${r.asked.step} · ${r.stays ? `still shown: ${r.stays.file} of ${r.stays.step}` : 'nothing else is open'} · ${r.why}`,
    asked: `Rex cannot show ${r.asked.file} of ${r.asked.step}: ${r.why}`,
    stays: r.stays ? `Still shown: ${r.stays.file} of ${r.stays.step}` : 'Nothing else is open in the viewer',
  };
}
