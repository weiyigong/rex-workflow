/**
 * The colours of the canvas, and those of the terminal, which can change at any time, also while a canvas has
 * the focus.
 */
import { type Rgb, type Term, isDark } from './term.ts';

/**
 * Canvas colour tokens. Greys say almost everything. `working`, `attention` and `failed` are
 * for a step that is in that state, and `ok` for its ✓ alone. Rex can be set to draw text in the nearest colour of
 * its theme, so each of these is readable both as sent and as the colour it then becomes. `raised` fills a card or a
 * field, which has a border or a place of its own; `selected` is all that marks a row, so it is much stronger, and only
 * `inksOnSelected` can be read on it.
 */
export const TOKENS = {
  dark: {
    canvas: '#252626', card: '#2A2B2C', raised: '#353739', selected: '#46494D', hairline: '#484A4D', rail: '#777A7E', line: '#96999D',
    faint: '#9FA0A4', muted: '#B0B2B5', text: '#E8E8E5', working: '#83BDF1', attention: '#EDA35F', failed: '#F09A94', ok: '#86AE90',
  },
  light: {
    canvas: '#FAF9F5', card: '#F5F3ED', raised: '#EDEAE2', selected: '#CFCCC2', hairline: '#C8C9CE', rail: '#86888F', line: '#6F7178',
    faint: '#63656B', muted: '#4C4E54', text: '#262522', working: '#1C6CB0', attention: '#935A08', failed: '#B93630', ok: '#446F50',
  },
} as const;
export type Token = keyof (typeof TOKENS)['dark'];
export type Colours = Record<Token, Rgb>;

export const hexRgb = (hex: string): Rgb => ({ r: parseInt(hex.slice(1, 3), 16), g: parseInt(hex.slice(3, 5), 16), b: parseInt(hex.slice(5, 7), 16) });
const luminance = ({ r, g, b }: Rgb) => {
  const f = (v: number) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
/** WCAG contrast of two colours, 1 to 21. */
export const contrast = (a: Rgb, b: Rgb): number => {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
const mix = (a: Rgb, b: Rgb, t: number): Rgb => ({ r: Math.round(a.r + (b.r - a.r) * t), g: Math.round(a.g + (b.g - a.g) * t), b: Math.round(a.b + (b.b - a.b) * t) });

/** Backgrounds this near to Rex's own (per channel) take the tokens as they are, if these can all be read on them. */
const NEAR = 16;
const ON_BG = ['card', 'raised', 'hairline', 'rail', 'line', 'faint', 'muted'] as const;
const ON_ALL = ['text', 'faint', 'muted', 'working', 'attention', 'failed', 'ok'] as const;
/** Lines that say something. */
const LINES = ['rail', 'line'] as const;

/**
 * The colours to draw in. A terminal with a background of its own gets the greys from its own two colours, each as
 * strong against it as the token is against Rex's; what is then too weak to read moves on towards its text.
 */
export function coloursFor(dark: boolean, t: { fg: Rgb | null; bg: Rgb | null } = { fg: null, bg: null }): Colours {
  const own = Object.fromEntries(Object.entries(TOKENS[dark ? 'dark' : 'light']).map(([k, v]) => [k, hexRgb(v)])) as Colours;
  const { bg } = t;
  const clear = (b: Rgb) => ON_ALL.every((k) => contrast(own[k], b) >= 4.5) && LINES.every((k) => contrast(own[k], b) >= 3);
  if (!bg || ((['r', 'g', 'b'] as const).every((c) => Math.abs(bg[c] - own.canvas[c]) <= NEAR) && clear(bg))) return own;
  const pole = dark ? { r: 255, g: 255, b: 255 } : { r: 0, g: 0, b: 0 };
  const text = t.fg && contrast(t.fg, bg) >= 7 ? t.fg : contrast(own.text, bg) >= 7 ? own.text : pole;
  /** From `from` towards `to`, no further than `want` against every one of `on` takes. */
  const reach = (from: Rgb, to: Rgb, want: number, on: readonly Rgb[]) => {
    for (let i = 0; i <= 50; i++) {
      const c = mix(from, to, i / 50);
      if (on.every((b) => contrast(c, b) >= want)) return c;
    }
    return to;
  };
  const out: Colours = { ...own, canvas: bg, text };
  for (const k of ON_BG) out[k] = reach(bg, text, contrast(own[k], own.canvas), [bg]);
  for (const k of ON_ALL) out[k] = reach(out[k], k === 'text' ? pole : text, 4.5, [bg, out.card, out.raised]);
  for (const k of LINES) out[k] = reach(out[k], text, 3, [bg]);
  // As strong as Rex's own, or as the text can still be read on.
  const want = contrast(own.selected, own.canvas);
  out.selected = bg;
  for (let i = 1; i <= 50 && contrast(out.selected, bg) < want; i++) {
    const c = mix(bg, out.text, i / 50);
    if (contrast(out.text, c) < 4.5) break;
    out.selected = c;
  }
  return out;
}

/** With this much against `selected`, a hue can also be read as the colour of Rex's theme that it may become. */
const ON_SELECTED = 5.1;
/** The colours of text on a `selected` row: the greys are plain text there, and the hues move towards it as far as they have to. */
export function inksOnSelected(c: Colours): Colours {
  const hue = (from: Rgb): Rgb => {
    for (let i = 0; i <= 20; i++) {
      const m = mix(from, c.text, i / 20);
      if (contrast(m, c.selected) >= ON_SELECTED) return m;
    }
    return c.text;
  };
  return { ...c, faint: c.text, muted: c.text, working: hue(c.working), attention: hue(c.attention), failed: hue(c.failed), ok: hue(c.ok) };
}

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
