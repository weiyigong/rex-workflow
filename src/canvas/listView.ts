import { attentionReason, needsAttention } from '../schema/attention.ts';
import type { NodeView } from '../schema/ipc.ts';
import { type Screen, type Style, fit, textWidth } from './buffer.ts';
import { type CardState, duration, runBadge, signalFits, waitText } from './graphModel.ts';
import { type Palette, badgeStyle, toneColor } from './renderer.ts';
import { type ListRow, type ListState, type Rect, drawList } from './widgets.ts';

export { duration };
export const elapsed = (n: NodeView, now: number): string => duration(n, now);

/** A node, and what its card says where the deliveries of its run are known (`statesOf`). */
export type RunRow = NodeView & { state?: CardState | null };

/** Where a row of `r` says how its node is doing, its icon first. Of a step that went well, only the `✓` (`mark`) is green. */
export function rowBadge(n: RunRow, r: Rect, p: Palette, selected: boolean, soft = false): { x: number; text: string; style: Style; mark: Style } {
  const b = runBadge(n, n.state);
  if (selected) p = p.sel;
  const mark = badgeStyle(b, p, selected ? p.selBg : null, soft);
  return { x: r.x + 2, text: r.w < 72 ? b.icon : fit(`${b.icon} ${b.text}`, 18), style: b.tone === 'ok' ? { ...mark, fg: p.muted } : mark, mark };
}

export interface RunRowOptions {
  openPanes?: ReadonlySet<string>;
  /** Where the name of the signal that a step waits for has no room, leave out how long it has waited. */
  signalFirst?: boolean;
  /** The keyboard is somewhere else: the row in use has its mark, and no fill. */
  aside?: boolean;
}

/** One node of a run in the columns of `r`, on line `y`: its state, time and provider, its name, and what it waits for. */
export function drawRunRow(scr: Screen, p: Palette, r: Rect, n: RunRow, y: number, selected: boolean, now: number, o: RunRowOptions = {}): void {
  const badge = runBadge(n, n.state);
  const bg = selected && !o.aside ? p.selBg : undefined;
  if (bg) p = p.sel;
  const label = n.label || n.id;
  const waits = needsAttention(n) ? null : waitText(n, now);
  let text = (waits ?? attentionReason(n)) || (r.w < 72 ? badge.text : '');
  const labelWidth = text ? Math.max(4, Math.floor(r.w / 4)) : Math.max(4, r.w - 20);
  const state = rowBadge(n, r, p, !!bg);
  let time = ` ${elapsed(n, now)} `;
  if (waits) {
    const room = r.x + r.w - state.x - textWidth(state.text) - textWidth(fit(label, labelWidth)) - 1;
    if (o.signalFirst && !signalFits(n, now, room - textWidth(time))) time = ' ';
    text = waitText(n, now, room - textWidth(time))!;
  }
  const end = r.x + r.w;
  /** Nothing is written past the end of the row: beside it is the Inspector. */
  const put = (x: number, t: string, style: Style) => (x < end ? scr.text(x, y, fit(t, end - x), style, end - x) : x);
  put(r.x, selected ? '› ' : '  ', { fg: p.accent, bg });
  let x = put(state.x, state.text, state.style);
  if (badge.tone === 'ok') put(state.x, badge.icon, state.mark);
  x = put(x, time, { fg: p.dim, bg });
  if (n.provider) x = put(x, `${fit(n.provider, r.w < 44 ? 6 : 14)} `, { fg: p.dim, bg });
  if (n.block_id && o.openPanes?.has(n.block_id)) x = put(x, '↗ ', { fg: p.accent, bg });
  x = put(x, fit(label, Math.min(labelWidth, end - x)), { bold: selected, bg });
  if (text) put(x + 1, text, { fg: needsAttention(n) ? toneColor(badge.tone, p) : p.dim, bg });
}

export function drawRunList(scr: Screen, p: Palette, r: Rect, st: ListState, nodes: readonly (RunRow & ListRow)[], now: number, openPanes?: ReadonlySet<string>, aside = false): void {
  drawList(scr, p, r, st, nodes, (n, y, _raised, i) => drawRunRow(scr, p, r, n, y, i === st.cursor, now, { openPanes, aside }), { focused: !aside });
}
