/**
 * Undo/redo for the canvas editor: whole-document JSON snapshots (workflows are small), with
 * coalescing so a drag (many moves of one node) is one undo step.
 */
export class History {
  /** `redo`: the redo stack this entry's record cleared, given back if the entry is dropped (dropTop). */
  private undoStack: { state: string; tag: string | null; redo?: string[] }[] = [];
  private redoStack: string[] = [];
  private readonly limit: number;

  constructor(limit = 200) {
    this.limit = limit;
  }

  /**
   * Record `before` (the state prior to a change). Consecutive records with the same non-null `tag`
   * coalesce into the first one (e.g. `move:<node>` while dragging).
   */
  record(before: string, tag: string | null = null): void {
    const top = this.undoStack.at(-1);
    const redo = this.redoStack;
    this.redoStack = [];
    if (tag !== null && top && top.tag === tag) return;
    this.undoStack.push(tag !== null && redo.length ? { state: before, tag, redo } : { state: before, tag });
    if (this.undoStack.length > this.limit) this.undoStack.shift();
  }

  /** Close the current coalescing run (the next change starts a new undo step). */
  seal(): void {
    const top = this.undoStack.at(-1);
    if (top) top.tag = null;
  }

  /**
   * Pop the top entry iff its tag === tag; returns its snapshot; never pushes to redo. The redo stack
   * its record cleared comes back (an abandoned drag leaves history exactly as it found it).
   */
  dropTop(tag: string): string | null {
    const top = this.undoStack.at(-1);
    if (!top || top.tag !== tag) return null;
    this.undoStack.pop();
    if (top.redo) this.redoStack = top.redo;
    return top.state;
  }

  undo(current: string): string | null {
    const top = this.undoStack.pop();
    if (!top) return null;
    this.redoStack.push(current);
    return top.state;
  }

  redo(current: string): string | null {
    const next = this.redoStack.pop();
    if (next === undefined) return null;
    this.undoStack.push({ state: current, tag: null });
    return next;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  clear(): void {
    this.undoStack = [];
    this.redoStack = [];
  }
}
