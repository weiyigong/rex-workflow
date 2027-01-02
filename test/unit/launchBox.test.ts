import { describe, expect, it } from 'vitest';
import { ATTACH_NOTICE, type LaunchPreview } from '../../src/cli/preview.ts';
import { Screen, wrap } from '../../src/canvas/buffer.ts';
import { ConfirmBox } from '../../src/canvas/launchBox.ts';
import { palette } from '../../src/canvas/renderer.ts';
import { boxWidth } from '../../src/canvas/widgets.ts';

const ATTACHED = { attach: [{}] } as unknown as LaunchPreview;
const PLAN = ['Run discuss (template discuss)', '', ...Array.from({ length: 9 }, (_, i) => `step ${i}`)];
const KEYS = '[S/Enter] Start · [Esc] cancel';

describe('the confirmation of a launch in open panes', () => {
  /** The box in panes of one size after the other, and which lines of the notice, as it was wrapped there, were on the screen. */
  function box() {
    const b = new ConfirmBox();
    const seen = new Map<string, Set<string>>();
    let size: readonly [number, number] = [80, 24];
    const draw = () => {
      const scr = new Screen(...size);
      b.draw(scr, palette(true), ATTACHED, PLAN, KEYS);
      const lines = wrap(ATTACH_NOTICE, boxWidth(scr));
      const rows = scr.dump().split('\n').map((l) => l.replace(/[│ ]+$/, '').replace(/^[│ ]+/, ''));
      const shown = seen.get(lines.join('\n')) ?? new Set();
      for (const l of lines) if (rows.includes(l)) shown.add(l);
      seen.set(lines.join('\n'), shown);
      expect(b.read && ![...seen].some(([text, got]) => got.size === text.split('\n').length), `${size} read too soon`).toBe(false);
    };
    return {
      b,
      resize: (to: readonly [number, number]) => ((size = to), draw()),
      more: () => (b.reveal(), draw()),
      home: () => ((b.scroll.top = 0), draw()),
    };
  }

  it('Start waits until every word of the notice was on the screen in one and the same wrapping, however the pane is resized meanwhile', () => {
    const sizes = [5, 6, 7].flatMap((rows) => [22, 24, 28, 33, 34, 36, 38, 42, 58].map((cols) => [cols, rows] as const));
    for (const from of sizes) {
      for (const to of sizes) {
        for (const [steps, back] of [[0, false], [1, false], [1, true], [2, false], [2, true]] as const) {
          const { b, resize, more, home } = box();
          resize(from);
          for (let i = 0; i < steps; i++) more();
          if (back) home();
          resize(to);
          for (let i = 0; i < 12 && !b.read; i++) more();
          expect(b.read, `${from} to ${to}`).toBe(true);
        }
      }
    }
  });

  it('what was read stays read where only the height changes', () => {
    const { b, resize, more } = box();
    resize([33, 5]);
    more();
    resize([33, 6]);
    more();
    expect(b.read).toBe(true);
  });
});
