/**
 * `L` auto-layout: rank columns over forward edges (loops ignored), rows ordered to reduce
 * crossings (barycentre sweeps), written back as `ui.x/ui.y` pixels (8 px per column, 20 per row:
 * the cells tier's grid, see layout.ts).
 */
import { type LEdge, type LNode, boxSize, ranks } from './layout.ts';

export const PX_PER_COL = 8;
export const PX_PER_ROW = 20;
const COL_W = 28; // cells between rank columns
const ROW_GAP = 2; // cells between stacked boxes

export function autoLayout(nodes: LNode[], edges: LEdge[]): Map<string, { x: number; y: number }> {
  const rank = ranks(nodes, edges);
  const cols = new Map<number, string[]>();
  for (const n of nodes) {
    const r = rank.get(n.id) ?? 0;
    cols.set(r, [...(cols.get(r) ?? []), n.id]);
  }
  const order = [...cols.keys()].sort((a, b) => a - b);
  const fwd = edges.filter((e) => !e.loop);
  const preds = new Map<string, string[]>();
  const succs = new Map<string, string[]>();
  for (const e of fwd) {
    preds.set(e.to, [...(preds.get(e.to) ?? []), e.from]);
    succs.set(e.from, [...(succs.get(e.from) ?? []), e.to]);
  }
  const pos = new Map<string, number>();
  const assign = () => {
    for (const r of order) cols.get(r)!.forEach((id, i) => pos.set(id, i));
  };
  assign();
  const bary = (id: string, nb: Map<string, string[]>): number | null => {
    const xs = (nb.get(id) ?? []).map((x) => pos.get(x)).filter((x): x is number => x !== undefined);
    return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
  };
  // A few down/up barycentre sweeps; stable for ties (keeps the original order).
  for (let sweep = 0; sweep < 4; sweep++) {
    const seq = sweep % 2 === 0 ? order.slice(1) : order.slice(0, -1).reverse();
    for (const r of seq) {
      const nb = sweep % 2 === 0 ? preds : succs;
      const ids = cols.get(r)!;
      const keyed = ids.map((id, i) => ({ id, k: bary(id, nb) ?? pos.get(id) ?? i, i }));
      keyed.sort((a, b) => a.k - b.k || a.i - b.i);
      cols.set(
        r,
        keyed.map((x) => x.id),
      );
      cols.get(r)!.forEach((id, i) => pos.set(id, i));
    }
  }
  const byId = new Map(nodes.map((n) => [n.id, n]));
  // Centre every column on the tallest one.
  const heights = new Map(order.map((r) => [r, cols.get(r)!.reduce((h, id) => h + boxSize(byId.get(id)!).h + ROW_GAP, -ROW_GAP)]));
  const tallest = Math.max(0, ...heights.values());
  const out = new Map<string, { x: number; y: number }>();
  for (const r of order) {
    let y = 2 + Math.floor((tallest - heights.get(r)!) / 2);
    for (const id of cols.get(r)!) {
      const { w, h } = boxSize(byId.get(id)!);
      const x = 2 + r * COL_W + Math.floor((COL_W - 4 - w) / 2);
      out.set(id, { x: x * PX_PER_COL, y: y * PX_PER_ROW });
      y += h + ROW_GAP;
    }
  }
  return out;
}
