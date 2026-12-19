/**
 * Undo/redo for the canvas editor: whole-document JSON snapshots (workflows are small), with
 * coalescing so a drag (many moves of one node) is one undo step.
 */
export class History {
  private undoStack: { state: string; tag: string | null }[] = [];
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
    this.redoStack = [];
    if (tag !== null && top && top.tag === tag) return;
    this.undoStack.push({ state: before, tag });
    if (this.undoStack.length > this.limit) this.undoStack.shift();
  }

  /** Close the current coalescing run (the next change starts a new undo step). */
  seal(): void {
    const top = this.undoStack.at(-1);
    if (top) top.tag = null;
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
