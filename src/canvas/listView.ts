import { attentionReason, needsAttention } from '../schema/attention.ts';
import type { NodeView } from '../schema/ipc.ts';
import { type Screen, type Style, fit } from './buffer.ts';
import { duration, runBadge, waitText } from './graphModel.ts';
import { type Palette, badgeStyle, statusStyle } from './renderer.ts';
import { type ListRow, type ListState, type Rect, drawList } from './widgets.ts';

export { duration };
export const elapsed = (n: NodeView, now: number): string => duration(n, now);

/** Where a row of `r` says how its node is doing, its icon first. */
export function rowBadge(n: NodeView, r: Rect, p: Palette, selected: boolean, soft = false): { x: number; text: string; style: Style } {
  const b = runBadge(n);
  return { x: r.x + 2, text: r.w < 72 ? b.icon : fit(`${b.icon} ${b.text}`, 18), style: badgeStyle(b, p, selected ? p.selBg : null, soft) };
}

/** One node of a run in the columns of `r`, on line `y`: its state, time and provider, its name, and what it waits for. */
export function drawRunRow(scr: Screen, p: Palette, r: Rect, n: NodeView, y: number, selected: boolean, now: number, openPanes?: ReadonlySet<string>): void {
  const { color, badge } = statusStyle(n, p);
  const bg = selected ? p.selBg : undefined;
  const label = n.label || n.id;
  const reason = (needsAttention(n) ? null : waitText(n, now)) ?? attentionReason(n);
  const text = reason || (r.w < 72 ? badge.slice(2) : '');
  const labelWidth = text ? Math.max(4, Math.floor(r.w / 4)) : Math.max(4, r.w - 20);
  const state = rowBadge(n, r, p, selected);
  scr.text(r.x, y, selected ? '› ' : '  ', { fg: p.accent, bg });
  let x = scr.text(state.x, y, state.text, state.style);
  x = scr.text(x, y, ' ' + elapsed(n, now) + ' ', { fg: p.dim, bg });
  if (n.provider) x = scr.text(x, y, fit(n.provider, r.w < 44 ? 6 : 14) + ' ', { fg: p.dim, bg });
  if (n.block_id && openPanes?.has(n.block_id)) x = scr.text(x, y, '↗ ', { fg: p.accent, bg });
  x = scr.text(x, y, fit(label, labelWidth), { bold: selected, bg });
  if (text) scr.text(x + 1, y, fit(text, r.x + r.w - x - 1), { fg: needsAttention(n) ? color : p.dim, bg });
}

export function drawRunList(scr: Screen, p: Palette, r: Rect, st: ListState, nodes: readonly (NodeView & ListRow)[], now: number, openPanes?: ReadonlySet<string>): void {
  drawList(scr, p, r, st, nodes, (n, y, selected) => drawRunRow(scr, p, r, n, y, selected, now, openPanes));
}
