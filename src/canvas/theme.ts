/** Follows the colours of the terminal: they can change at any time, also while a canvas has the focus. */
import { type Rgb, type Term, isDark } from './term.ts';

export interface Theme {
  fg: Rgb | null;
  /** Null when the terminal did not say. */
  bg: Rgb | null;
  dark: boolean;
}

export class ThemeProbe {
  private asked = 0;
  /** The last report that no read has settled yet: a read that a later one replaced leaves it to that one. */
  private reported: boolean | null = null;

  /**
   * The colours of now. Null when the terminal says nothing about them (what is known stays), and for
   * every read but the last of those that overlap, so that an old answer never replaces a newer one.
   * `reported`: the terminal just said that it is dark (or light), which names no colours but beats silence.
   */
  async read(term: Pick<Term, 'probeTheme'>, reported: boolean | null = null, timeoutMs = 250): Promise<Theme | null> {
    const turn = ++this.asked;
    this.reported = reported ?? this.reported;
    let t = await term.probeTheme(timeoutMs);
    // A late answer to an earlier probe has the colours from before the change: ask once more.
    if (turn === this.asked && t.bg && this.reported !== null && isDark(t.bg) !== this.reported) t = await term.probeTheme(timeoutMs);
    if (turn !== this.asked) return null;
    const dark = t.bg ? isDark(t.bg) : this.reported;
    this.reported = null;
    return dark === null ? null : { fg: t.fg ?? null, bg: t.bg ?? null, dark };
  }
}
