import { attentionReason, needsAttention } from '../schema/attention.ts';
import type { NodeView } from '../schema/ipc.ts';
import { fit, type Screen } from './buffer.ts';
import { type Palette, statusStyle } from './renderer.ts';
import { type ListRow, type ListState, type Rect, drawList } from './widgets.ts';

export const elapsed = (n: NodeView, now: number): string => duration(n, now);

/** Time from start to finish (or now), as "12s", "3m05s", "1h02m". */
export function duration(n: Pick<NodeView, 'started_at' | 'finished_at'>, now: number): string {
  if (!n.started_at) return '–';
  const ms = (n.finished_at ? Date.parse(n.finished_at) : now) - Date.parse(n.started_at);
  if (!Number.isFinite(ms)) return '–';
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`;
  return `${Math.floor(seconds / 3600)}h${String(Math.floor(seconds / 60) % 60).padStart(2, '0')}m`;
}

export function drawRunList(scr: Screen, p: Palette, r: Rect, st: ListState, nodes: readonly (NodeView & ListRow)[], now: number, openPanes?: ReadonlySet<string>): void {
  drawList(scr, p, r, st, nodes, (n, y, selected) => {
    const { color, badge } = statusStyle(n, p);
    const bg = selected ? p.selBg : undefined;
    const label = n.label || n.id;
    const reason = attentionReason(n);
    const text = reason || (r.w < 72 ? badge.slice(2) : '');
    const labelWidth = text ? Math.max(4, Math.floor(r.w / 4)) : Math.max(4, r.w - 20);
    let x = scr.text(r.x, y, selected ? '› ' : '  ', { fg: p.accent, bg });
    x = scr.text(x, y, (r.w < 72 ? [...badge][0] : fit(badge, 18)) + ' ', { fg: color, bg });
    x = scr.text(x, y, elapsed(n, now) + ' ', { fg: p.dim, bg });
    if (n.provider) x = scr.text(x, y, fit(n.provider, r.w < 44 ? 6 : 14) + ' ', { fg: p.dim, bg });
    if (n.block_id && openPanes?.has(n.block_id)) x = scr.text(x, y, '↗ ', { fg: p.accent, bg });
    x = scr.text(x, y, fit(label, labelWidth), { bold: selected, bg });
    if (text) scr.text(x + 1, y, fit(text, r.x + r.w - x - 1), { fg: needsAttention(n) ? color : p.dim, bg });
  });
}
