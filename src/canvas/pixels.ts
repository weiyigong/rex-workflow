/**
 * Pixel tier for both canvases (M3b, 3b.4): Kitty sprites behind the cells text, toggled with `g`.
 * `REX_WF_PIXELS` says how a canvas starts: `1` in pixels (when the terminal has Kitty graphics), `0` in
 * cells, `auto` (the default) in pixels only when that is known to look right.
 */
import type { GraphViewModel } from './graphModel.ts';
import type { Palette, Pan, Scene } from './renderer.ts';
import { SpriteLayer, oversizedEdges, sceneToSprites } from './sprites.ts';
import type { Term } from './term.ts';
import type { Theme } from './theme.ts';

/**
 * Has a person checked the pixel tier in the real Rex app?
 * The isolated server can only prove the protocol, not the picture, so until then `auto` stays in cells.
 */
export const PIXELS_SIGNED_OFF = false;

export type PixelMode = 'auto' | '1' | '0';

export function pixelMode(env: NodeJS.ProcessEnv = process.env): PixelMode {
  const v = env.REX_WF_PIXELS?.trim();
  return v === '1' || v === '0' ? v : 'auto';
}

/** Does a canvas start in pixels? `auto` also wants the real cell size and background: no guesses. */
export function startsInPixels(mode: PixelMode, t: { kitty: boolean; cell: unknown; bg: unknown }, signedOff = PIXELS_SIGNED_OFF): boolean {
  if (!t.kitty || mode === '0') return false;
  return mode === '1' || (signedOff && !!t.cell && !!t.bg);
}

const EMPTY = { nodes: [], edges: [], view: { ox: 0, oy: 0, cols: 0, rows: 0 } };

export class PixelTier {
  private layer: SpriteLayer | null = null;
  private supported = false;
  /** What the user chose with `g`: also for a terminal that comes in place of this one. */
  private chosen: boolean | null = null;
  private theme: Theme = { fg: null, bg: null, dark: true };
  /** The cell size changed and no frame has been drawn since. */
  private cellChanged = false;
  /** Goes up with each terminal that comes or goes: what an earlier one answers then is about nothing here. */
  private turn = 0;

  /**
   * Probe Kitty graphics + cell size (after the theme probe). `onCellSize` runs when a later report
   * (a font-size change) changed the cell size while pixels are on: the caller re-renders.
   */
  async init(term: Term, theme: Theme, onCellSize?: () => void): Promise<void> {
    this.theme = theme;
    const turn = ++this.turn;
    const g = await term.probeGraphics();
    if (turn !== this.turn) return;
    this.supported = g.kitty;
    this.layer = new SpriteLayer({ enabled: this.chosen === null ? startsInPixels(pixelMode(), { ...g, bg: theme.bg }) : g.kitty && this.chosen, ...(g.cell ? { cell: g.cell } : {}) });
    term.on('cellsize', (c) => {
      if (turn !== this.turn || !this.layer?.setCellSize(c) || !this.layer.enabled) return;
      // Deferred: a mode-2048 report is followed at once by 'resize', whose render already redraws
      // at the new size; render only if no frame was drawn since.
      this.cellChanged = true;
      setImmediate(() => this.cellChanged && onCellSize?.());
    });
  }

  /** The next frame redraws whatever the new colours change. */
  setTheme(theme: Theme): void {
    this.theme = theme;
  }

  /** Pixel mode on: the cells renderer leaves borders and edge lines to the sprites. */
  get on(): boolean {
    return !!this.layer?.enabled;
  }

  /** `g`: returns a message for the status bar. */
  toggle(): string {
    if (!this.layer || !this.supported) return 'pixel tier unavailable: this terminal does not answer the Kitty graphics probe';
    this.chosen = this.layer.toggle();
    return this.chosen ? 'pixel tier (g: back to cells)' : 'cells tier (g: pixels)';
  }

  /** Edges the sprites cannot draw (too large): drawGraph keeps their cell glyphs in pixel mode. */
  glyphEdges(scene: Scene | null): Set<string> {
    return this.layer?.enabled && scene ? oversizedEdges(scene, this.layer.cellSize) : new Set();
  }

  /** After a resize, reconnect, focus-in or anything that may have wiped images (M0-10). */
  invalidate(): void {
    this.layer?.invalidateAll();
  }

  /**
   * Sprite commands for this frame ('' when unchanged). `overlay`: a filled box is open, hide sprites.
   * `area` is the graph rect in screen cells: `left`/`top` place (and crop) the sprites there, so they
   * never reach the editor's toolbar or toolbox (M6).
   */
  frame(g: GraphViewModel | null, scene: Scene | null, view: Pan, p: Palette, area: { cols: number; rows: number; left?: number; top?: number }, overlay: boolean): string {
    if (!this.layer) return '';
    this.cellChanged = false;
    const f = g && scene ? sceneToSprites(g, scene, view, p, this.theme, { cols: area.cols, rows: overlay ? 0 : area.rows, left: area.left, top: area.top }) : EMPTY;
    return this.layer.frame(f);
  }

  /** The terminal is to go: what takes every image off it. In cells until the next `init`. */
  close(): string {
    this.turn++;
    const gone = this.clear();
    this.layer = null;
    return gone;
  }

  clear(): string {
    return this.layer?.clear() ?? '';
  }
}
