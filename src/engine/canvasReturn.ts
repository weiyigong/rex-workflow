/**
 * Where "Workflow: Return to canvas" goes back to. A canvas records itself here each time it sends the
 * user to an agent pane; the Lua palette action reads the file (it runs in Rex, not in the canvas).
 * Newest first, one entry per target pane. Live pane ids only: a canvas removes its entries on quit.
 */
import path from 'node:path';
import { readJson, withFileLock, writeJsonAtomic } from './fsutil.ts';
import { stateDir } from './paths.ts';

export interface CanvasReturn {
  /** The agent pane the canvas opened. */
  target: string;
  /** The canvas pane. */
  block_id: string;
  session_id: string;
  window_id: string | null;
  run_id: string;
  selected_node: string;
  at: string;
}

const MAX_ENTRIES = 32;

export const canvasReturnsFile = (): string => path.join(stateDir(), 'canvas-returns.json');

export function readReturns(): CanvasReturn[] {
  try {
    const returns = readJson<{ returns?: CanvasReturn[] }>(canvasReturnsFile())?.returns;
    return Array.isArray(returns) ? returns : [];
  } catch {
    return [];
  }
}

/** Several canvases may write: read and replace under one short lock. */
function change(fn: (all: CanvasReturn[]) => CanvasReturn[]): void {
  const file = canvasReturnsFile();
  withFileLock(`${file}.lock`, () => writeJsonAtomic(file, { version: 1, returns: fn(readReturns()).slice(0, MAX_ENTRIES) }, 0o600), { timeoutMs: 1000 });
}

export function rememberReturn(r: CanvasReturn): void {
  change((all) => [r, ...all.filter((x) => x.target !== r.target)]);
}

/** The canvas is closing: nothing can return to it any more. */
export function forgetReturns(canvas: string): void {
  if (readReturns().some((x) => x.block_id === canvas)) change((all) => all.filter((x) => x.block_id !== canvas));
}
