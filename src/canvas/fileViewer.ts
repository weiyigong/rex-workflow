/**
 * Each canvas has one Rex file viewer. It opens, or shows another
 * file, only when the user picks one: selecting a step never touches it, and one that the user closed stays closed
 * until the next pick. No screen and no run in here, so that any host can have one: it keeps `block`, the id of the
 * viewer, for the host to save (`onBlock`) and to hand back after a restart.
 */
import fs from 'node:fs';
import { textWidth } from './buffer.ts';
import { clip } from './inspectorRows.ts';
import { type FileCheck, GONE } from '../engine/runFiles.ts';
import { FILE_VIEWER, type RexClient, RexError, type ViewerItem, isBlockClosedError, reasonOf } from '../engine/rexClient.ts';

export type ViewerRex = Pick<RexClient, 'offers' | 'newFileViewer' | 'viewerOpen' | 'viewerIndex' | 'viewerReload' | 'closeBlock'>;

/** A file that the user picked, among the files of its step. */
export interface FilePick {
  /** What it is a file of, in words. */
  step: string;
  items: readonly ViewerItem[];
  index: number;
  /** Instead of `check` of the viewer, until it is open: what the step itself says of its files may change meanwhile. */
  check?: (file: string) => FileCheck;
}

/** What the viewer refused, and what is on screen instead. */
export interface Refusal {
  asked: { step: string; file: string };
  why: string;
  stays: { step: string; file: string } | null;
  /** It is the file on screen, which is not to be read again: the viewer has it as it was. */
  again?: boolean;
  /** There is a viewer from before a restart, and nobody here knows what it shows. */
  unknown?: boolean;
}

/** `merged`: a later pick took its place, or the viewer or its canvas was closed meanwhile: nothing more is to be done for it. `unavailable`: read it some other way (`why`: what went wrong, if anything did). */
export type PickOutcome = { status: 'shown' | 'refused' | 'merged' } | { status: 'unavailable'; why: string };

export interface FileViewerOptions {
  rex: ViewerRex;
  /** The block that the viewer opens beside. */
  beside: string;
  /** Is this file being written now? */
  live?: (file: string) => boolean;
  /** May this file be read now (`checkFile`)? Asked every time before Rex is told to read it. */
  check?: (file: string) => FileCheck;
  /** A viewer kept from before. */
  block?: string | null;
  /** Whether that is a file viewer still. Asked once, before it is told anything. */
  isViewer?: (id: string) => Promise<boolean>;
  /** The id to keep changed. */
  onBlock?: (id: string | null) => void;
  /** Something here changed that a view shows. */
  onChange?: () => void;
  /** There is a new `refused`. */
  onRefuse?: () => void;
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
  /** `id` was only read from somewhere: it may be anything, or nothing. */
  private unproven: boolean;
  /** A pane that was made here and has not shown anything yet. It is closed unless a pick gets to use it. */
  private unused: string | null = null;
  /** Rex's answer to whether it has such viewers. Asked once; an error is no answer. */
  private offered: boolean | null = null;
  /** The latest pick that is not sent yet. */
  private wanted: { pick: FilePick; turn: number; done: (r: PickOutcome) => void } | null = null;
  /** Counts what the user asked for. `refusedTurn`: which of these the refusal is about. */
  private turns = 0;
  private refusedTurn = 0;
  /** The work on the picks, and a reload that is under way. The two never speak to a viewer at the same time. */
  private busy = false;
  private working: Promise<void> | null = null;
  private reloading: Promise<void> | null = null;
  /** What was opened last, the file as it was when the viewer last read it, and whether it is known to be another now. */
  private shown: { pick: FilePick; stamp: string | null; behind: boolean; refused: string | null; denied: Refusal | null } | null = null;
  private refusal: Refusal | null = null;
  private readAt = -Infinity;
  private lookedAt = -Infinity;
  /** Goes up when the viewer or the canvas is closed: an answer to what was asked before that changes nothing any more. */
  private life = 0;
  private disposed = false;

  constructor(o: FileViewerOptions) {
    this.o = o;
    this.id = o.block ?? null;
    this.unproven = this.id !== null;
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

  /** Is there a viewer, or one on its way? Then this is where a refusal is told. */
  get active(): boolean {
    return !this.disposed && (this.id !== null || this.busy);
  }

  /** The user picked a file that is not even to be asked for. The viewer stays as it is. */
  refuse(asked: Refusal['asked'], why: string): void {
    if (this.disposed) return;
    this.record({ asked, why, ...this.stays() }, ++this.turns);
    this.o.onChange?.();
  }

  /** What the viewer goes on showing. Only its id is kept over a restart, so of one from before that is not known. */
  private stays(): Pick<Refusal, 'stays' | 'unknown'> {
    if (this.shown) return { stays: place(this.shown.pick) };
    return this.id !== null && this.id !== this.unused ? { stays: null, unknown: true } : { stays: null };
  }

  private record(r: Refusal, turn: number): void {
    this.refusal = r;
    this.refusedTurn = turn;
    this.o.onRefuse?.();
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
      this.wanted = { pick, turn: ++this.turns, done };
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
        r = this.over(life) ? { status: 'merged' } : await this.show(w.pick, w.turn, life);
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

  private async show(asked: FilePick, turn: number, life: number): Promise<PickOutcome> {
    const merged: PickOutcome = { status: 'merged' };
    this.offered ??= await this.o.rex.offers(FILE_VIEWER);
    if (this.over(life)) return merged;
    if (!this.offered) return { status: 'unavailable', why: '' };
    if (this.unproven && this.id) {
      const ok = await (this.o.isViewer?.(this.id) ?? true);
      if (life !== this.life) return merged;
      this.unproven = false;
      if (!ok) this.keep(null);
      if (this.over(life)) return merged;
    }
    // It may have been closed since: then there is a new one, once.
    for (let again = false; ; again = true) {
      // The files may be others than when they were picked.
      const why = this.denies(asked.items[asked.index]!.path, asked);
      if (why !== null) return this.no(asked, why, turn);
      if (!this.id) {
        const made = await this.o.rex.newFileViewer(this.o.beside);
        this.unused = made;
        if (this.disposed) return merged; // `tidy` closes it
        this.keep(made);
        again = true;
      }
      if (this.over(life)) return merged;
      const id = this.id!;
      const { path: file } = asked.items[asked.index]!;
      const now = this.denies(file, asked);
      if (now !== null) return this.no(asked, now, turn);
      const items = asked.items.filter((i) => this.denies(i.path, asked) === null);
      const pick = { step: asked.step, items, index: items.findIndex((i) => i.path === file) };
      if (pick.index < 0) return this.no(asked, this.denies(file, asked) ?? GONE, turn); // it changed between the two looks: no other one is opened for it
      const stamp = this.stamp(file);
      const at = this.now();
      const r = await this.o.rex.viewerOpen(id, pick.items, pick.index);
      if (r.status === 'ok' && this.unused === id) this.unused = null; // it is the user's now, whatever happens here
      if (life !== this.life) return merged;
      // Rex opened the path a moment after it was checked. If something else is there now, that may be what is on screen.
      const swapped = r.status === 'ok' ? (asked.check ?? this.o.check)?.(file) : null;
      if (swapped?.status === 'denied') {
        this.unused = id;
        this.shown = null;
        await this.tidy();
        return this.wanted ? merged : this.no(asked, swapped.why, turn);
      }
      // Nor may any of the others be there to go on to: the same again without them. Until then it shows nothing that counts.
      if (r.status === 'ok' && pick.items.some((i) => (asked.check ?? this.o.check)?.(i.path).status === 'denied')) {
        this.unused = id;
        this.shown = null;
        continue;
      }
      if (r.status === 'ok') {
        this.shown = { pick, stamp, behind: false, refused: null, denied: null };
        // What was refused after this pick is still news.
        if (this.refusal && this.refusedTurn > turn) this.refusal = { ...this.refusal, stays: place(pick), unknown: undefined };
        else this.refusal = null;
        this.readAt = this.lookedAt = at;
        return { status: 'shown' };
      }
      if (r.status === 'refused') {
        if (this.wanted) return merged;
        return this.no(pick, r.why, turn);
      }
      this.gone();
      if (this.wanted) return merged;
      if (again) throw new Error('the viewer was closed at once');
    }
  }

  private no(pick: FilePick, why: string, turn: number): PickOutcome {
    if (this.refusedTurn < turn) this.record({ asked: place(pick), why, ...this.stays() }, turn);
    return { status: 'refused' };
  }

  /** Why this file is not to be read now; null if it can be. `asked`: the pick that it would be opened for. */
  private denies(file: string, asked?: FilePick): string | null {
    const at = (asked?.check ?? this.o.check)?.(file);
    return !at || at.status === 'ok' ? null : at.status === 'gone' ? GONE : at.why;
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
    if (live && this.deny(shown)) return;
    // Rex is told nothing of a file whose step is over, so there is nothing new to say of it either.
    if (!live) {
      if (shown.denied && !this.barred(shown)) this.allow(shown);
      if (this.denies(file) !== null) return this.fell(shown);
    }
    const stamp = this.stamp(file);
    if (stamp === shown.stamp) return void (shown.behind = false);
    if (!live || shown.refused === stamp) return this.fell(shown);
    this.readAt = now;
    return (this.reloading = this.reload(id, shown, stamp).finally(() => (this.reloading = null)));
  }

  /** The file that keeps Rex from being told to read again what is on screen. */
  private barred({ pick }: NonNullable<FileViewerCoordinator['shown']>): { file: string; why: string } | null {
    const at = pick.items[pick.index]!;
    // In the viewer itself the user may have gone on to another file of the step, and that is the one it would read. One that is gone does no harm.
    const bad = this.denies(at.path) !== null ? at : pick.items.find((i) => this.o.check?.(i.path).status === 'denied');
    return bad ? { file: bad.name, why: this.denies(bad.path) ?? GONE } : null;
  }

  /** What was said of a file that could not be read again is over. */
  private allow(shown: NonNullable<FileViewerCoordinator['shown']>): void {
    if (this.refusal === shown.denied) this.refusal = null;
    shown.denied = null;
    this.o.onChange?.();
  }

  /**
   * Before a file that is being written is read again: is it not to be read any more? A step may have put a link in its
   * place, and Rex would follow it. Said once, and taken back when the file is as it should be again.
   */
  private deny(shown: NonNullable<FileViewerCoordinator['shown']>): boolean {
    const { pick } = shown;
    const no = this.barred(shown);
    const was = shown.denied;
    if (!no) {
      if (was) this.allow(shown);
      return false;
    }
    if (was?.asked.file === no.file && was.why === no.why) return true;
    shown.behind = true;
    shown.denied = { asked: { step: pick.step, file: no.file }, why: no.why, stays: place(pick), again: true };
    // The user asked for that very file and has the answer, which says more: also what stays.
    const told = this.refusal && !this.refusal.again && this.refusal.asked.file === no.file && this.refusal.asked.step === pick.step && this.refusal.why === no.why;
    if (!told) this.record(shown.denied, this.turns);
    this.o.onChange?.();
    return true;
  }

  /** Only while that very file is on screen: the viewer reads again whatever is there, and another one is none of ours to read. */
  private async reload(id: string, shown: NonNullable<FileViewerCoordinator['shown']>, stamp: string | null): Promise<void> {
    try {
      const at = await this.o.rex.viewerIndex(id, shown.pick.items.length);
      if (this.disposed || this.id !== id || this.shown !== shown) return;
      if (at !== shown.pick.index) return this.fell(shown); // it is asked again with the next look
      if (this.deny(shown)) return;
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
    this.unproven = false; // from here on it is one that was made here, or none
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
  if (r.again) return { asked: `Cannot show ${named(r.asked)} again: ${r.why}`, stays: 'The viewer keeps what it read before' };
  return {
    asked: `Cannot show ${named(r.asked)}: ${r.why}`,
    // In the viewer itself the user may have gone on to another of its files.
    stays: r.stays ? `Last opened from here: ${named(r.stays)}` : r.unknown ? 'Previous viewer contents unknown; kept open' : 'Nothing else is open in the viewer',
  };
}

/** Both in one line of `w` columns: the two files are named in any, and the reason has what is left. */
export function refusalLine(r: Refusal, w: number): string {
  const line = (n: number) => r.again ? `Cannot show ${named(r.asked, n)} again · the viewer keeps what it read before` : `Cannot show ${named(r.asked, n)} · ${r.stays ? `last opened: ${named(r.stays, n)}` : r.unknown ? 'previous viewer contents unknown; kept open' : 'nothing else is open'}`;
  let n = MAX_NAME;
  while (n > 6 && textWidth(line(n)) > w) n--;
  return clip(`${line(n)} · ${r.why}`, w);
}
