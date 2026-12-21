/**
 * M3b pixel tier for both canvases: Kitty sprites behind the cells text, toggled with `g`.
 * Off by default (cells tier) until a human has checked it in Rex (M0-4); `REX_WF_PIXELS=1` starts on.
 */
import type { RunSnapshot } from '../schema/ipc.ts';
import type { Palette, Scene, ViewState } from './renderer.ts';
import { SpriteLayer, oversizedEdges, sceneToSprites } from './sprites.ts';
import type { Rgb, Term } from './term.ts';

const EMPTY = { nodes: [], edges: [], view: { ox: 0, oy: 0, cols: 0, rows: 0 } };

export class PixelTier {
  private layer: SpriteLayer | null = null;
  private supported = false;
  private dark = true;
  private fg: Rgb | null = null;
  /** The cell size changed and no frame has been drawn since. */
  private cellChanged = false;

  /**
   * Probe Kitty graphics + cell size (after the theme probe). `onCellSize` runs when a later report
   * (a font-size change) changed the cell size while pixels are on: the caller re-renders.
   */
  async init(term: Term, theme: { fg: Rgb | null; dark: boolean }, onCellSize?: () => void): Promise<void> {
    this.dark = theme.dark;
    this.fg = theme.fg;
    const g = await term.probeGraphics();
    this.supported = g.kitty;
    this.layer = new SpriteLayer({ enabled: g.kitty && process.env.REX_WF_PIXELS === '1', ...(g.cell ? { cell: g.cell } : {}) });
    term.on('cellsize', (c) => {
      if (!this.layer?.setCellSize(c) || !this.layer.enabled) return;
      // Deferred: a mode-2048 report is followed at once by 'resize', whose render already redraws
      // at the new size; render only if no frame was drawn since.
      this.cellChanged = true;
      setImmediate(() => this.cellChanged && onCellSize?.());
    });
  }

  setTheme(theme: { fg: Rgb | null; dark: boolean }): void {
    if (theme.dark !== this.dark) this.layer?.invalidateAll();
    this.dark = theme.dark;
    this.fg = theme.fg;
  }

  /** Pixel mode on: the cells renderer leaves borders and edge lines to the sprites. */
  get on(): boolean {
    return !!this.layer?.enabled;
  }

  /** `g`: returns a message for the status bar. */
  toggle(): string {
    if (!this.layer || !this.supported) return 'pixel tier unavailable: this terminal does not answer the Kitty graphics probe';
    return this.layer.toggle() ? 'pixel tier (g: back to cells)' : 'cells tier (g: pixels)';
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
  frame(snap: RunSnapshot | null, scene: Scene | null, view: ViewState, p: Palette, area: { cols: number; rows: number; left?: number; top?: number }, overlay: boolean): string {
    if (!this.layer) return '';
    this.cellChanged = false;
    const f = snap && scene ? sceneToSprites(snap, scene, view, p, { dark: this.dark, fg: this.fg }, { cols: area.cols, rows: overlay ? 0 : area.rows, left: area.left, top: area.top }) : EMPTY;
    return this.layer.frame(f);
  }

  clear(): string {
    return this.layer?.clear() ?? '';
  }
}
