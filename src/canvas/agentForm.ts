/**
 * The custom agent form, shared by the editor and Home: name, provider and the provider's own settings,
 * saved as `.rex-wf/agents/<name>.json`. It starts from a definition and keeps every field it does not
 * show (env, tools, MCP servers, …), so saving an agent again loses nothing. A modal like AgentPicker.
 */
import { type AgentDefinitionInput, PROVIDERS, type Provider, effortsOf } from '../schema/agents.ts';
import { type Screen, fit, fitTail } from './buffer.ts';
import { type NativeAgents, agentProblem, defaultDef, toolProblem } from './agentLibrary.ts';
import type { Palette } from './renderer.ts';
import { type Key, type Mouse, cleanPaste, isPrintable } from './term.ts';
import { type Rect, drawBox, dropLast } from './widgets.ts';

type FormKey = 'name' | 'provider' | 'native' | 'model' | 'effort' | 'mode' | 'instructions' | 'save';

export type AgentFormResult = { kind: 'save'; name: string; def: AgentDefinitionInput } | { kind: 'cancel' } | { kind: 'write'; text: string } | null;

export interface AgentFormOptions {
  title: string;
  name?: string;
  def?: AgentDefinitionInput;
  natives: NativeAgents;
  /** Enter on the instructions asks the host to open $EDITOR ({kind:'write'}, answered by `setInstructions`). */
  canWrite?: boolean;
}

const SHOWN = new Set(['provider', 'native', 'model', 'effort', 'mode', 'instructions', 'instructions_file']);
const LABEL_W = 20;

export class AgentForm {
  name: string;
  def: AgentDefinitionInput;
  field = 0;
  /** Why the last save was refused. */
  error: string | null = null;
  private readonly o: AgentFormOptions;
  private rows: Rect | null = null;
  /** Installed native agents per provider. Listing them can run a slow command, so once each, and never while drawing. */
  private readonly installed = new Map<Provider, readonly string[]>();

  constructor(o: AgentFormOptions) {
    this.o = o;
    this.name = o.name ?? '';
    this.def = { ...(o.def ?? defaultDef('claude')) };
  }

  fields(): FormKey[] {
    const all: FormKey[] = ['name', 'provider', 'native', 'model', 'effort', 'mode', 'instructions', 'save'];
    // Codex takes its effort from the profile.
    return effortsOf(this.def.provider).length ? all : all.filter((k) => k !== 'effort');
  }

  get current(): FormKey {
    const f = this.fields();
    return f[Math.min(this.field, f.length - 1)]!;
  }

  private text(k: FormKey): string {
    if (k === 'name') return this.name;
    if (k === 'save') return '';
    return this.def[k] ?? '';
  }

  private set(k: FormKey, v: string): void {
    this.error = null;
    if (k === 'name') this.name = v;
    else if (k === 'provider') {
      if (v === this.def.provider) return;
      const { native: _n, model: _m, effort: _e, ...rest } = this.def;
      this.def = { ...rest, ...defaultDef(v as Provider) };
      this.error = toolProblem(this.def);
    } else if (k !== 'save') {
      const def: Record<string, unknown> = { ...this.def };
      if (v === '') delete def[k];
      else def[k] = v;
      if (k === 'instructions') delete def.instructions_file;
      this.def = def as unknown as AgentDefinitionInput;
    }
  }

  setInstructions(text: string): void {
    this.set('instructions', text);
  }

  /** What ←/→ step through: every choice, or the installed native agents ('' first: none). */
  private options(k: FormKey): string[] {
    if (k === 'provider') return [...PROVIDERS];
    if (k === 'effort') return ['', ...effortsOf(this.def.provider)];
    if (k === 'mode') return ['auto', 'manual'];
    if (k === 'native') return ['', ...(this.installed.get(this.def.provider) ?? [])];
    return [];
  }

  private step(k: FormKey, d: 1 | -1): void {
    const list = this.options(k);
    if (list.length < 2) return;
    const at = list.indexOf(this.text(k) || (k === 'mode' ? 'auto' : ''));
    this.set(k, list[(Math.max(0, at) + d + list.length) % list.length]!);
  }

  private typed(k: FormKey): boolean {
    return k === 'name' || k === 'native' || k === 'model' || k === 'instructions';
  }

  private submit(): AgentFormResult {
    this.error = agentProblem(this.name, this.def);
    return this.error ? null : { kind: 'save', name: this.name, def: this.def };
  }

  private activate(): AgentFormResult {
    const k = this.current;
    if (k === 'save') return this.submit();
    if (k === 'instructions' && this.o.canWrite) return { kind: 'write', text: this.text(k) };
    this.move(1);
    return null;
  }

  private move(d: 1 | -1): void {
    const n = this.fields().length;
    this.select((Math.min(this.field, n - 1) + d + n) % n);
  }

  private select(i: number): void {
    this.field = i;
    const { provider } = this.def;
    if (this.current === 'native' && !this.installed.has(provider)) this.installed.set(provider, this.o.natives(provider));
  }

  key(k: Key): AgentFormResult {
    const f = this.current;
    if (k.kind === 'char') {
      if (k.ctrl && k.ch === 'u' && this.typed(f)) this.set(f, '');
      else if (!k.ctrl && !k.alt && isPrintable(k.ch)) {
        if (this.typed(f)) this.set(f, this.text(f) + k.ch);
        else if (k.ch === ' ' && f !== 'save') this.step(f, 1);
      }
      return null;
    }
    if (k.name === 'esc') return { kind: 'cancel' };
    if (k.name === 'enter') return this.activate();
    if (k.name === 'up' || k.name === 'backtab') this.move(-1);
    else if (k.name === 'down' || k.name === 'tab') this.move(1);
    else if (k.name === 'left') this.step(f, -1);
    else if (k.name === 'right') this.step(f, 1);
    else if (k.name === 'backspace' && this.typed(f)) this.set(f, dropLast(this.text(f)));
    return null;
  }

  paste(text: string): void {
    const f = this.current;
    if (this.typed(f)) this.set(f, this.text(f) + cleanPaste(text, f === 'instructions'));
  }

  mouse(m: Mouse): AgentFormResult {
    const r = this.rows;
    if (!r || m.release || m.drag || m.wheel || m.button !== 0) return null;
    if (m.x < r.x || m.x >= r.x + r.w || m.y < r.y || m.y >= r.y + r.h) return null;
    const i = m.y - r.y;
    if (i >= this.fields().length) return null;
    const again = i === this.field;
    this.select(i);
    if (this.current === 'save') return this.submit();
    if (!again) return null;
    if (this.typed(this.current)) return this.current === 'instructions' ? this.activate() : null;
    this.step(this.current, 1);
    return null;
  }

  private label(k: FormKey): string {
    if (k === 'native') return this.def.provider === 'codex' ? 'profile' : 'native agent';
    return { name: 'name', provider: 'provider', model: 'model', effort: 'effort', mode: 'permissions', instructions: 'role instructions', save: '' }[k];
  }

  private shown(k: FormKey): string {
    const v = this.text(k);
    if (k === 'save') return '[ Save agent ]';
    if (k === 'mode') return v || 'auto';
    if (k !== 'instructions') return v;
    if (this.def.instructions_file !== undefined) return `(from ${this.def.instructions_file})`;
    return v.replace(/\n/g, ' ⏎ ');
  }

  private hint(k: FormKey): string {
    if (k === 'save') return `Enter saves .rex-wf/agents/${this.name || '<name>'}.json · Esc cancel`;
    if (k === 'native') return `${Math.max(0, this.options(k).length - 1)} installed: ←→ steps through them, or type a name · Esc cancel`;
    if (k === 'instructions') return this.o.canWrite ? 'Enter opens $EDITOR · or type a line here · Esc cancel' : 'type them, or paste several lines · Esc cancel';
    return `${this.typed(k) ? 'type to edit' : '←→ change'} · ↑↓ field · Esc cancel`;
  }

  draw(scr: Screen, p: Palette): void {
    const fields = this.fields();
    const kept = Object.keys(this.def).filter((k) => !SHOWN.has(k));
    const inner = Math.min(scr.cols - 8, 72);
    const lines = [this.o.title, '', ...fields.map(() => ''), '', fit(this.error ?? (kept.length ? `Also kept: ${kept.join(', ')}` : ''), inner), this.hint(this.current)];
    const box = drawBox(scr, p, lines, { minWidth: inner });
    if (!box) {
      this.rows = null;
      return;
    }
    const { x, y, w, h } = box.inner;
    this.rows = { x, y: y + 2, w, h: Math.min(fields.length, Math.max(0, h - 2)) };
    fields.forEach((k, i) => {
      if (i >= this.rows!.h) return;
      const sel = k === this.current;
      const st = { bg: sel ? p.selBg : p.barBg, fg: p.fg, bold: sel };
      const ry = y + 2 + i;
      scr.fill(x, ry, w, 1, ' ', st);
      scr.text(x, ry, fit(this.label(k), LABEL_W - 2), { ...st, fg: p.dim, bold: false });
      const v = this.shown(k);
      const tail = sel && this.typed(k) ? '█' : '';
      const text = sel && !this.typed(k) && k !== 'save' ? `‹ ${v || 'default'} ›` : v;
      scr.text(x + LABEL_W, ry, (tail ? fitTail(text, w - LABEL_W - 1) : fit(text || (k === 'name' ? '(required)' : '(default)'), w - LABEL_W)) + tail, { ...st, fg: v ? (k === 'save' ? p.accent : p.fg) : p.dim });
    });
    if (this.error) scr.text(x, y + 3 + fields.length, fit(this.error, w), { bg: p.barBg, fg: p.error, bold: true });
  }
}
