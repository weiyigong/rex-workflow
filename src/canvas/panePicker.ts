/**
 * The live pane picker any full-screen app can host: a modal list of open agent panes across Rex
 * sessions (`session · pane · provider · state`). The host keeps a `PanePicker` in one of its modes,
 * forwards keys / mouse to it and calls `draw` while that mode is on. Picking re-checks the pane
 * first; a pane that is gone keeps the picker open with the reason. Nothing here stores a block id.
 */
import { type PaneInfo, type PaneRex, listPanes, paneAgent, recheckPane } from '../engine/panes.ts';
import { type Screen, fit, textWidth, wrap } from './buffer.ts';
import type { Palette } from './renderer.ts';
import type { Key, Mouse } from './term.ts';
import { type ListRow, type ListState, type Rect, clampList, drawBox, drawList, listClick, listKey, listWheel, newList } from './widgets.ts';

export const NO_PANES = 'No agent panes are open. Start an agent (claude, codex, agy) in a Rex pane, then press r.';

export interface PanePickerOptions {
  rex: PaneRex;
  title: string;
  /** Blocks not to offer (e.g. the pane already chosen for the other Discuss slot). */
  exclude?: readonly string[];
  /** Only this session's panes. */
  session?: string;
  /** Offer panes on other hosts too: only when the pane is read, never typed into. */
  anyHost?: boolean;
  /** The caller's own pane, never offered (default REX_BLOCK). */
  self?: string | null;
  /** Extra single-key choices the host handles (shown in the hint line), e.g. `{key:'t', hint:'type a name'}`. */
  actions?: readonly { key: string; hint: string }[];
  /** Only a key picks: a click selects. */
  byKey?: boolean;
  /** Called after an async change (list loaded, recheck done) so the host redraws. */
  onChange?: () => void;
}

export type PickResult = { kind: 'pick'; pane: PaneInfo } | { kind: 'cancel' } | { kind: 'action'; key: string } | null;

type Row = ListRow & { pane: PaneInfo };

export class PanePicker {
  readonly title: string;
  /** null until the first listing finishes. */
  panes: PaneInfo[] | null = null;
  readonly list: ListState = newList();
  /** Why the last pick or listing failed (shown in the box until the next pick). */
  error: string | null = null;
  busy: 'loading' | 'checking' | null = null;
  private readonly o: PanePickerOptions;
  private readonly exclude: Set<string>;
  private listRect: Rect | null = null;
  private seq = 0;
  private closed = false;

  constructor(o: PanePickerOptions) {
    this.o = o;
    this.title = o.title;
    this.exclude = new Set(o.exclude ?? []);
  }

  /** Selectable rows: the listed panes minus the excluded ones. */
  rows(): Row[] {
    return (this.panes ?? []).filter((p) => !this.exclude.has(p.block_id)).map((pane) => ({ pane, selectable: true }));
  }

  selected(): PaneInfo | null {
    return this.rows()[this.list.cursor]?.pane ?? null;
  }

  /** (Re)list the panes; keeps the cursor on the same pane when it is still there. */
  async refresh(): Promise<void> {
    const seq = ++this.seq;
    const keep = this.selected()?.block_id;
    this.busy = 'loading';
    this.o.onChange?.();
    let panes: PaneInfo[] | null = null;
    let err: string | null = null;
    try {
      panes = await listPanes(this.o.rex, { ...(this.o.session ? { session: this.o.session } : {}), ...(this.o.self !== undefined ? { self: this.o.self } : {}), ...(this.o.anyHost ? { anyHost: true } : {}) });
    } catch (e) {
      err = `cannot list Rex panes: ${(e as Error).message.split('\n')[0]}`;
    }
    if (seq !== this.seq || this.closed) return;
    this.busy = null;
    if (panes) this.panes = panes;
    else {
      this.panes ??= [];
      this.error = err;
    }
    const at = keep ? this.rows().findIndex((r) => r.pane.block_id === keep) : -1;
    this.list.cursor = Math.max(0, at);
    clampList(this.list, this.rows(), this.listRect?.h ?? 10);
    this.o.onChange?.();
  }

  /** The host's own later check failed (e.g. the daemon refused the pane): show why and relist. */
  fail(reason: string): Promise<void> {
    this.closed = false;
    this.error = reason;
    return this.refresh();
  }

  async key(k: Key): Promise<PickResult> {
    if (this.closed) return null;
    if ((k.kind === 'key' && k.name === 'esc') || (k.kind === 'char' && !k.ctrl && !k.alt && k.ch === 'q')) return this.cancel();
    if (this.busy === 'checking') return null;
    if (k.kind === 'char' && !k.ctrl && !k.alt) {
      if (k.ch === 'r') {
        this.error = null;
        await this.refresh();
        return null;
      }
      if (this.o.actions?.some((a) => a.key === k.ch)) return { kind: 'action', key: k.ch };
    }
    const rows = this.rows();
    const r = listKey(this.list, rows, k, this.listRect?.h ?? Math.max(1, rows.length));
    if (r === 'enter') return this.pick();
    if (r === 'moved') this.o.onChange?.();
    return null;
  }

  async mouse(m: Mouse): Promise<PickResult> {
    if (this.closed || this.busy === 'checking' || !this.listRect) return null;
    const rows = this.rows();
    if (m.wheel) {
      listWheel(this.list, rows, this.listRect.h, m.wheel);
      this.o.onChange?.();
      return null;
    }
    const hit = listClick(this.list, rows, this.listRect, m);
    if (hit === 'activate' && !this.o.byKey) return this.pick();
    if (hit) this.o.onChange?.();
    return null;
  }

  private cancel(): PickResult {
    this.closed = true;
    this.seq++;
    return { kind: 'cancel' };
  }

  /** Re-check the selected pane right now; on failure stay open with the reason and a fresh list. */
  private async pick(): Promise<PickResult> {
    const pane = this.selected();
    if (!pane) return null;
    this.busy = 'checking';
    this.error = null;
    this.o.onChange?.();
    const r = await recheckPane(this.o.rex, pane.block_id, { label: pane.label, ...(this.o.anyHost ? { anyHost: true } : {}) });
    if (this.closed) return null;
    this.busy = null;
    if (!r.ok) {
      this.error = `${r.reason ?? `pane ${pane.label} is not usable`} — pick another`;
      await this.refresh();
      return null;
    }
    this.closed = true;
    const now = r.pane;
    return { kind: 'pick', pane: now ? { ...pane, foreground: now.foreground, provider: now.provider, app: now.app, state: now.state } : pane };
  }

  /** The modal box with the list (call from the host's render while its picker mode is on). */
  draw(scr: Screen, p: Palette): void {
    const rows = this.rows();
    const maxInner = Math.max(10, scr.cols - 8);
    const errLines = this.error ? wrap(this.error, maxInner) : [];
    const nav = rows.length ? ['↑↓ select', 'Enter pick'] : [];
    const hint = this.busy === 'checking' ? 'Checking the pane…' : [...nav, 'r refresh', ...(this.o.actions ?? []).map((a) => `${a.key} ${a.hint}`), 'Esc cancel'].join(' · ');
    let body: string[];
    let shown = 0;
    if (this.panes === null) body = ['Looking for agent panes…'];
    else if (!rows.length) {
      body = wrap(NO_PANES, Math.min(maxInner, 64));
      if (this.exclude.size && this.panes.length) body.push('(panes already chosen are not listed)');
    } else {
      shown = Math.max(1, Math.min(rows.length, scr.rows - 8 - errLines.length));
      body = Array<string>(shown).fill('');
    }
    const cols = columns(rows.map((r) => r.pane));
    const lines = [this.title, '', ...body, '', ...errLines, hint];
    const widest = rows.length ? Math.max(...rows.map((r) => textWidth(rowText(r.pane, cols)))) + 1 : 0;
    const box = drawBox(scr, p, lines, { minWidth: Math.min(widest, maxInner) });
    if (!box) return;
    const bg = { bg: p.barBg };
    if (errLines.length) errLines.forEach((l, i) => scr.text(box.inner.x, box.inner.y + 3 + body.length + i, fit(l, box.inner.w), { ...bg, fg: p.error, bold: true }));
    if (this.panes === null || !rows.length) {
      this.listRect = null;
      return;
    }
    const r: Rect = { x: box.inner.x, y: box.inner.y + 2, w: box.inner.w, h: Math.min(shown, Math.max(1, box.inner.h - 4 - errLines.length)) };
    this.listRect = r;
    clampList(this.list, rows, r.h);
    drawList(
      scr,
      p,
      r,
      this.list,
      rows,
      (row, y, sel) => {
        const st = { bg: sel ? p.selBg : p.barBg, fg: p.fg, bold: sel };
        const pre = rowText(row.pane, cols, false);
        const x = scr.text(r.x, y, fit(pre, r.w - 1), st);
        if (x < r.x + r.w - 1) scr.text(x, y, fit(row.pane.state, r.x + r.w - 1 - x), { ...st, fg: stateColor(row.pane.state, sel ? p.sel : p) });
      },
      { bg: p.barBg },
    );
  }
}

interface Cols {
  session: number;
  label: number;
  agent: number;
}

const CAP = 28;

function sessionName(p: PaneInfo): string {
  return p.session_label || p.session_id || '?';
}

function columns(panes: readonly PaneInfo[]): Cols {
  const w = (f: (p: PaneInfo) => string) => Math.min(CAP, Math.max(1, ...panes.map((p) => textWidth(f(p)))));
  return { session: w(sessionName), label: w((p) => p.label), agent: w(paneAgent) };
}

function pad(s: string, w: number): string {
  const t = fit(s, w);
  return t + ' '.repeat(Math.max(0, w - textWidth(t)));
}

/** `session label · pane label · provider · state`, columns aligned across the list. */
export function rowText(p: PaneInfo, c: Cols = columns([p]), withState = true): string {
  const pre = `${pad(sessionName(p), c.session)} · ${pad(p.label, c.label)} · ${pad(paneAgent(p), c.agent)} · `;
  return withState ? pre + p.state : pre;
}

function stateColor(s: PaneInfo['state'], p: Palette): string | null {
  return s === 'idle' || s === 'done' ? p.ok : s === 'working' ? p.working : s === 'blocked' ? p.needs : p.dim;
}
