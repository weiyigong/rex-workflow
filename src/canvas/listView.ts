import { ATTENTION, attentionKind, attentionLine, attentionReason, stepNames } from '../schema/attention.ts';
import type { NodeView } from '../schema/ipc.ts';
import { type Screen, type Style, fit, textWidth } from './buffer.ts';
import { type CardState, type GraphBadge, duration, runBadge, signalFits, waitText } from './graphModel.ts';
import { type Palette, badgeStyle, toneColor } from './renderer.ts';
import { fitNameApart } from './shapes.ts';
import { type ListRow, type ListState, type Rect, drawList } from './widgets.ts';

export { duration };
export const elapsed = (n: NodeView, now: number): string => duration(n, now);

/** A node, and what its card says where the deliveries of its run are known (`statesOf`). */
export type RunRow = NodeView & { state?: CardState | null };

/** From this many columns on, a list says states in words and has room for providers. */
const WIDE_W = 72;
/** Between two columns. */
const GAP = 2;

/** How wide the columns of a list of steps are. In a narrow list the state is its glyph alone. */
export interface RunColumns {
  wide: boolean;
  status: number;
  name: number;
  /** With the `↗` of an open pane. 0: there is no such column. */
  provider: number;
}

/**
 * For steps in a list of `w` columns, and what they are called there. Nothing here depends on how a step is doing: no
 * column moves while a run goes on.
 */
export function runColumns(nodes: readonly Pick<NodeView, 'id' | 'label' | 'provider'>[], w: number, names: Iterable<string> = stepNames(nodes).values()): RunColumns {
  const widest = (of: Iterable<string>) => [...of].reduce((max, s) => Math.max(max, textWidth(s)), 0);
  const wide = w >= WIDE_W;
  const provider = wide ? Math.min(14, widest(nodes.map((n) => n.provider ?? ''))) : 0;
  return { wide, status: wide ? 13 : 1, name: Math.min(widest(names), Math.max(8, Math.min(32, Math.floor(w * 0.3)))), provider: provider && provider + 2 };
}

/** The steps that only hold a run together. */
const PLUMBING: ReadonlySet<string> = new Set(['start', 'join', 'end']);

/** How a list marks a step: what it wants of somebody, or else how it is doing. */
function listBadge(n: RunRow): GraphBadge {
  const kind = attentionKind(n);
  if (kind) return { icon: ATTENTION[kind].glyph, text: ATTENTION[kind].word, tone: ATTENTION[kind].tone, calls: true };
  const b = runBadge(n, n.state);
  return PLUMBING.has(n.type) && b.tone !== 'error' ? { ...b, tone: 'dim' } : b;
}

/** Where a row of `r` says how its node is doing, its icon first. Of a step that went well, only the `✓` (`mark`) is green. */
export function rowBadge(n: RunRow, r: Rect, cols: RunColumns, p: Palette, selected: boolean, soft = false): { x: number; text: string; style: Style; mark: Style } {
  const b = listBadge(n);
  if (selected) p = p.sel;
  const mark = badgeStyle(b, p, selected ? p.selBg : null, soft);
  return { x: r.x + 2, text: cols.wide ? fit(`${b.icon} ${b.text}`, cols.status) : b.icon, style: b.tone === 'ok' ? { ...mark, fg: p.muted } : mark, mark };
}

export interface RunRowOptions {
  /** What the steps of the run are called (`stepNames`): none is cut so that it reads as another. */
  names?: ReadonlyMap<string, string>;
  openPanes?: ReadonlySet<string>;
  /** The keyboard is somewhere else: the row in use has its mark, and no fill. */
  aside?: boolean;
}

/** One node of a run in the columns of `r`, on line `y`: its state, name and provider, what it waits for or says, and its time. */
export function drawRunRow(scr: Screen, p: Palette, r: Rect, cols: RunColumns, n: RunRow, y: number, selected: boolean, now: number, o: RunRowOptions = {}): void {
  const badge = listBadge(n);
  const filled = selected && !o.aside;
  const ink = filled ? p.sel : p;
  const bg = filled ? p.selBg : undefined;
  const end = r.x + r.w;
  /** Nothing is written past the end of the row: beside it is the Inspector. */
  const put = (x: number, t: string, style: Style) => (x < end ? scr.text(x, y, fit(t, end - x), { ...style, bg }, end - x) : x);

  put(r.x, selected ? '❯' : ' ', { fg: ink.accent });
  const state = rowBadge(n, r, cols, p, filled);
  put(state.x, state.text, state.style);
  put(state.x, badge.icon, state.mark);
  let x = state.x + cols.status + (cols.wide ? GAP : 1);
  const plumbing = PLUMBING.has(n.type);
  put(x, fitNameApart(o.names?.get(n.id) ?? (n.label || n.id), o.names?.values() ?? [], cols.name), plumbing ? { fg: ink.dim } : { fg: ink.fg, bold: selected });
  x += cols.name + GAP;
  if (cols.provider) {
    const after = n.provider ? put(x, fit(n.provider, cols.provider - 2), { fg: ink.dim }) + 1 : x;
    if (n.block_id && o.openPanes?.has(n.block_id)) put(after, '↗', { fg: ink.accent });
    x += cols.provider + GAP;
  }

  const time = elapsed(n, now);
  const wants = attentionKind(n) !== null;
  let room = end - x - textWidth(time) - 1;
  // The name of the signal says more than how long it has been waited for.
  const timed = room >= 0 && (wants || signalFits(n, now, room));
  if (timed) put(end - textWidth(time), time, { fg: ink.dim });
  else room = end - x;
  if (room <= 0) return;
  const why = (!wants && waitText(n, now, room)) || (cols.wide ? attentionReason(n) : attentionLine(n)) || badge.text;
  if (state.text.endsWith(` ${why}`)) return; // it is there already
  put(x, fit(why, room), { fg: wants ? toneColor(badge.tone, ink) : ink.dim });
}

export function drawRunList(scr: Screen, p: Palette, r: Rect, st: ListState, nodes: readonly (RunRow & ListRow)[], now: number, openPanes?: ReadonlySet<string>, aside = false): void {
  const names = stepNames(nodes);
  const cols = runColumns(nodes, r.w, names.values());
  const row = { ...r, w: r.w - 1 }; // the last column is for the marks of what is above and below
  drawList(scr, p, r, st, nodes, (n, y, _raised, i) => drawRunRow(scr, p, row, cols, n, y, i === st.cursor, now, { names, openPanes, aside }), { focused: !aside });
}
