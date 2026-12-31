/**
 * The agent picker, shared by the editor and Home: type to search, scroll through every agent, pick
 * one, or create a new one. A modal the host keeps in one of its modes (as PanePicker): it forwards
 * keys, pastes and the mouse, and calls `draw`.
 */
import { type Screen, fit, textWidth } from './buffer.ts';
import { type AgentEntry, GROUP_TITLE, searchAgents } from './agentLibrary.ts';
import type { Palette } from './renderer.ts';
import { type Key, type Mouse, isPrintable } from './term.ts';
import { type ListRow, type ListState, type Rect, chosen, clampList, drawBox, drawList, dropLast, listClick, listKey, listWheel, newList } from './widgets.ts';

export type AgentPick = { kind: 'pick'; entry: AgentEntry } | { kind: 'create'; name: string } | { kind: 'cancel' } | null;

type Row = ListRow & ({ kind: 'group'; title: string } | { kind: 'agent'; entry: AgentEntry } | { kind: 'create' });

export interface AgentPickerOptions {
  title: string;
  entries: readonly AgentEntry[];
  /** Label of the last row; null leaves it out. */
  create?: string | null;
  /** Name to start on. */
  current?: string | null;
}

export class AgentPicker {
  readonly title: string;
  query = '';
  readonly list: ListState = newList();
  private entries: readonly AgentEntry[];
  private readonly create: string | null;
  private listRect: Rect | null = null;

  constructor(o: AgentPickerOptions) {
    this.title = o.title;
    this.entries = o.entries;
    this.create = o.create === undefined ? '+ Create custom agent…' : o.create;
    const at = this.rows().findIndex((r) => r.kind === 'agent' && r.entry.name === o.current);
    this.list.cursor = at >= 0 ? at : this.rows().findIndex((r) => r.selectable);
  }

  /** More entries arrived (a slow provider listing): the search and the selected agent stay. */
  setEntries(entries: readonly AgentEntry[]): void {
    const cur = this.rows()[this.list.cursor];
    this.entries = entries;
    const at = this.rows().findIndex((r) => (cur?.kind === 'agent' ? r.kind === 'agent' && r.entry.name === cur.entry.name : r.kind === cur?.kind));
    if (at >= 0) this.list.cursor = at;
  }

  rows(): Row[] {
    const out: Row[] = [];
    let last = '';
    for (const entry of searchAgents(this.entries, this.query)) {
      if (entry.group !== last) out.push({ kind: 'group', title: GROUP_TITLE[entry.group], selectable: false });
      last = entry.group;
      out.push({ kind: 'agent', entry, selectable: true });
    }
    if (this.create !== null) out.push({ kind: 'create', selectable: true });
    return out;
  }

  selected(): AgentEntry | null {
    const r = this.rows()[this.list.cursor];
    return r?.kind === 'agent' ? r.entry : null;
  }

  private search(q: string): null {
    this.query = q;
    this.list.scroll = 0;
    // The best match, not merely the first: "codex" means the provider before an agent that mentions it.
    const rows = this.rows();
    const t = q.trim().toLowerCase();
    const named = (test: (name: string) => boolean) => rows.findIndex((r) => r.kind === 'agent' && [r.entry.name, r.entry.native ?? ''].some((n) => test(n.toLowerCase())));
    const best = t ? [named((n) => n === t), named((n) => n.startsWith(t))].find((i) => i >= 0) : undefined;
    this.list.cursor = best ?? Math.max(0, rows.findIndex((r) => r.selectable));
    chosen(this.list);
    return null;
  }

  private pick(): AgentPick {
    const r = this.rows()[this.list.cursor];
    if (r?.kind === 'agent') return { kind: 'pick', entry: r.entry };
    return r?.kind === 'create' ? { kind: 'create', name: this.query.trim().replace(/[^A-Za-z0-9_.-]+/g, '_') } : null;
  }

  key(k: Key): AgentPick {
    if (k.kind === 'key') {
      // Esc first takes back the search, then closes.
      if (k.name === 'esc') return this.query ? this.search('') : { kind: 'cancel' };
      if (k.name === 'backspace') return this.search(dropLast(this.query));
    } else {
      if (!k.ctrl && !k.alt && isPrintable(k.ch)) return this.search(this.query + k.ch);
      return null;
    }
    return listKey(this.list, this.rows(), k, this.listRect?.h ?? 10, { vi: false }) === 'enter' ? this.pick() : null;
  }

  paste(text: string): void {
    this.search(this.query + text.replace(/\s+/g, ' '));
  }

  mouse(m: Mouse): AgentPick {
    if (!this.listRect) return null;
    const rows = this.rows();
    if (m.wheel) {
      listWheel(this.list, rows, this.listRect.h, m.wheel);
      return null;
    }
    return listClick(this.list, rows, this.listRect, m) === 'activate' ? this.pick() : null;
  }

  draw(scr: Screen, p: Palette): void {
    const rows = this.rows();
    const all: Row[] = this.entries.map((entry) => ({ kind: 'agent', entry, selectable: true }));
    const nameW = Math.min(34, Math.max(12, ...all.map((r) => (r.kind === 'agent' ? textWidth(shownName(r.entry)) : 0))));
    const inner = Math.min(scr.cols - 8, Math.max(textWidth(this.title), nameW + 32));
    const h = Math.max(1, Math.min(scr.rows - 9, Math.max(6, rows.length)));
    const found = rows.filter((r) => r.kind === 'agent').length;
    const lines = [this.title, '', ...Array<string>(h).fill(''), '', 'type to search · ↑↓ select · Enter pick · Esc cancel'];
    const box = drawBox(scr, p, lines, { minWidth: inner });
    if (!box) {
      this.listRect = null;
      return;
    }
    const bg = { bg: p.barBg };
    const { x, y, w } = box.inner;
    const count = found === this.entries.length ? `${found} agents` : `${found} of ${this.entries.length}`;
    scr.text(x, y + 1, fit(`Search: ${this.query}█`, w - textWidth(count) - 1), { ...bg, fg: p.accent, bold: true });
    scr.text(x + w - textWidth(count), y + 1, count, { ...bg, fg: p.dim });
    const r: Rect = { x, y: y + 2, w, h: Math.max(1, Math.min(h, box.inner.h - 4)) };
    this.listRect = r;
    clampList(this.list, rows, r.h, true);
    drawList(
      scr,
      p,
      r,
      this.list,
      rows,
      (row, ry, sel) => {
        if (row.kind === 'group') return void scr.text(r.x, ry, fit(row.title, r.w - 1), { ...bg, fg: p.dim, bold: true });
        const st = { bg: sel ? p.selBg : p.barBg, fg: p.fg, bold: sel };
        if (row.kind === 'create') return void scr.text(r.x, ry, fit(` ${this.create}`, r.w - 1), { ...st, fg: p.accent });
        const e = row.entry;
        scr.text(r.x + 1, ry, fit(shownName(e), nameW), st);
        if (nameW + 3 < r.w - 1) scr.text(r.x + nameW + 3, ry, fit(e.detail, r.w - nameW - 4), { ...st, fg: (sel ? p.sel : p).dim, bold: false });
      },
      { bg: p.barBg },
    );
  }
}

const shownName = (e: AgentEntry) => e.native ?? e.name;
