import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CanvasApp } from '../../src/canvas/app.ts';
import { Screen } from '../../src/canvas/buffer.ts';
import { WorkflowDoc } from '../../src/canvas/editor.ts';
import { EditorApp } from '../../src/canvas/editorApp.ts';
import { NO_PANES, PanePicker, rowText } from '../../src/canvas/panePicker.ts';
import { palette } from '../../src/canvas/renderer.ts';
import { type Key, type Mouse, Term } from '../../src/canvas/term.ts';
import type { PaneRex } from '../../src/engine/panes.ts';
import type { ProgramRecord } from '../../src/engine/rexClient.ts';
import { DaemonVersionError } from '../../src/engine/ipcClient.ts';
import type { NodeView, RunSnapshot } from '../../src/schema/ipc.ts';
import { until } from './helpers/editorHarness.ts';

const ch = (c: string): Key => ({ kind: 'char', ch: c, ctrl: false, alt: false });
const named = (name: 'enter' | 'esc' | 'down' | 'up'): Key => ({ kind: 'key', name, shift: false });
const click = (x: number, y: number): Mouse => ({ button: 0, x, y, release: false, drag: false, wheel: 0 });

interface P {
  block: string;
  session: string;
  label: string;
  fg: string | null;
  state?: string;
  app?: string;
}

/** Panes keyed by block id; deleting one makes it "gone". */
function fakeRex(panes: P[], labels: Record<string, string> = { s1: 'work', s2: 'agents' }) {
  const live = new Map(panes.map((p, i) => [p.block, { ...p, pid: 100 + i }]));
  const calls: string[] = [];
  const rex: PaneRex = {
    listSessions: async () => Object.entries(labels).map(([session_id, label]) => ({ session_id, label })),
    listBlocks: async (s: string) => [...live.values()].filter((p) => p.session === s).map((p) => ({ block_id: p.block, label: p.label, placement: 'placed' })),
    process: async (b: string) => {
      const p = live.get(b);
      if (!p) throw new Error('block not found');
      return { foreground: p.fg ? { pid: p.pid, name: p.fg } : null };
    },
    programStatus: async (b: string) => {
      const p = live.get(b);
      return p?.state ? [{ state: p.state, updated_at: '', owner: { pid: p.pid, name: p.fg ?? '' }, ...(p.app ? { app: p.app } : {}) } as ProgramRecord] : [];
    },
    blockExists: async (b: string) => {
      calls.push(`exists ${b}`);
      return live.has(b);
    },
    sessionOf: async (b: string) => live.get(b)?.session ?? null,
  };
  return { rex, live, calls };
}

const PANES: P[] = [
  { block: 'b-cl', session: 's1', label: 'Claude', fg: 'claude', state: 'idle' },
  { block: 'b-fa', session: 's2', label: 'A', fg: 'node', state: 'working', app: 'fake' },
  { block: 'b-fb', session: 's2', label: 'B', fg: 'node', state: 'blocked', app: 'fake' },
  { block: 'b-sh', session: 's1', label: 'zsh', fg: 'zsh' },
];

const screenOf = (pk: PanePicker, cols = 100, rows = 24) => {
  const scr = new Screen(cols, rows);
  pk.draw(scr, palette(true));
  return { scr, text: scr.dump() };
};

describe('PanePicker', () => {
  it('lists agent panes across sessions as "session · pane · provider · state" and picks one with Enter after a recheck', async () => {
    const { rex, calls } = fakeRex(PANES);
    const pk = new PanePicker({ rex, title: 'Pick a pane', self: null });
    expect(screenOf(pk).text).toContain('Looking for agent panes…');
    await pk.refresh();
    const { text } = screenOf(pk);
    expect(text).toContain('Pick a pane');
    expect(text).toMatch(/work\s+· Claude · claude · idle/);
    expect(text).toMatch(/agents · A\s+· fake\s+· working/);
    expect(text).toMatch(/agents · B\s+· fake\s+· blocked/);
    expect(text).not.toContain('zsh');
    expect(text).toContain('↑↓ select · Enter pick · r refresh · Esc cancel');
    expect(await pk.key(named('down'))).toBeNull();
    const r = await pk.key(named('enter'));
    expect(r).toMatchObject({ kind: 'pick', pane: { block_id: 'b-fa', session_label: 'agents', provider: null, app: 'fake' } });
    expect(calls).toEqual(['exists b-fa']);
    // Closed after a pick: further keys do nothing.
    expect(await pk.key(named('enter'))).toBeNull();
  });

  it('a pane that went away keeps the picker open with the reason and a fresh list', async () => {
    const { rex, live } = fakeRex(PANES);
    const pk = new PanePicker({ rex, title: 't', self: null });
    await pk.refresh();
    live.delete('b-cl');
    expect(await pk.key(named('enter'))).toBeNull();
    expect(pk.error).toBe('pane "Claude" is gone — pick another');
    expect(pk.rows().map((r) => r.pane.block_id)).toEqual(['b-fa', 'b-fb']);
    expect(screenOf(pk).text).toContain('pane "Claude" is gone — pick another');
    expect(await pk.key(named('enter'))).toMatchObject({ kind: 'pick', pane: { block_id: 'b-fa' } });
  });

  it('an agent that exited (only the shell left) is refused at pick time too', async () => {
    const { rex, live } = fakeRex(PANES);
    const pk = new PanePicker({ rex, title: 't', self: null });
    await pk.refresh();
    live.get('b-cl')!.fg = 'zsh';
    expect(await pk.key(named('enter'))).toBeNull();
    expect(pk.error).toMatch(/has no agent running \(only zsh\) — pick another/);
  });

  it('excludes already-chosen panes; r refreshes and keeps the cursor on the same pane', async () => {
    const { rex, live } = fakeRex(PANES);
    const pk = new PanePicker({ rex, title: 't', self: null, exclude: ['b-fa'] });
    await pk.refresh();
    expect(pk.rows().map((r) => r.pane.block_id)).toEqual(['b-cl', 'b-fb']);
    await pk.key(named('down'));
    expect(pk.selected()?.block_id).toBe('b-fb');
    live.set('b-new', { block: 'b-new', session: 's1', label: 'Codex', fg: 'codex', state: 'idle', pid: 999 });
    await pk.key(ch('r'));
    expect(pk.rows().map((r) => r.pane.block_id)).toEqual(['b-cl', 'b-new', 'b-fb']);
    expect(pk.selected()?.block_id).toBe('b-fb');
  });

  it('empty state tells the user what to do; r finds an agent started meanwhile', async () => {
    const { rex, live } = fakeRex([{ block: 'b-sh', session: 's1', label: 'zsh', fg: 'zsh' }]);
    const pk = new PanePicker({ rex, title: 't', self: null });
    await pk.refresh();
    const inner = screenOf(pk, 120)
      .text.split('\n')
      .map((l) => l.replace(/^[\s│]+|[\s│]+$/g, ''))
      .join(' ');
    expect(inner).toContain(NO_PANES);
    expect(inner).toContain('r refresh · Esc cancel');
    expect(inner).not.toContain('Enter pick');
    expect(await pk.key(named('enter'))).toBeNull();
    live.set('b-cl', { block: 'b-cl', session: 's1', label: 'Claude', fg: 'claude', state: 'idle', pid: 7 });
    await pk.key(ch('r'));
    expect(pk.rows()).toHaveLength(1);
  });

  it('Esc (or q) cancels; host actions are returned by key', async () => {
    const { rex } = fakeRex(PANES);
    const pk = new PanePicker({ rex, title: 't', self: null, actions: [{ key: 't', hint: 'type a name' }] });
    await pk.refresh();
    expect(screenOf(pk).text).toContain('t type a name · Esc cancel');
    expect(await pk.key(ch('t'))).toEqual({ kind: 'action', key: 't' });
    expect(await pk.key(named('esc'))).toEqual({ kind: 'cancel' });
    const pk2 = new PanePicker({ rex, title: 't', self: null });
    expect(await pk2.key(ch('q'))).toEqual({ kind: 'cancel' });
  });

  it('a listing error is shown in the box', async () => {
    const { rex } = fakeRex(PANES);
    rex.listSessions = async () => {
      throw new Error('rex api call session.list: connect ECONNREFUSED');
    };
    const pk = new PanePicker({ rex, title: 't', self: null });
    await pk.refresh();
    expect(pk.error).toBe('cannot list Rex panes: rex api call session.list: connect ECONNREFUSED');
    expect(screenOf(pk).text).toContain('cannot list Rex panes');
  });

  it('mouse: click selects, a click on the selected row picks', async () => {
    const { rex } = fakeRex(PANES);
    const pk = new PanePicker({ rex, title: 't', self: null });
    await pk.refresh();
    const { scr } = screenOf(pk);
    const lines = scr.dump().split('\n');
    const y = lines.findIndex((l) => l.includes('· B '));
    const x = lines[y]!.indexOf('agents');
    expect(await pk.mouse(click(x, y))).toBeNull();
    expect(pk.selected()?.block_id).toBe('b-fb');
    expect(await pk.mouse(click(x, y))).toMatchObject({ kind: 'pick', pane: { block_id: 'b-fb' } });
  });

  it('rowText aligns the columns', () => {
    const pane = { block_id: 'b', session_id: 's', session_label: 'work', label: 'Claude', foreground: 'claude', provider: 'claude' as const, app: null, state: 'idle' as const };
    expect(rowText(pane)).toBe('work · Claude · claude · idle');
  });
});

// ─────────────────────────── CanvasApp: Recover → "Rebind slot …" opens the picker

function snap(nodes: Partial<NodeView>[]): RunSnapshot {
  return {
    run_id: 'r1',
    repo: '/repo',
    workflow: 'wf',
    state: 'running',
    detail: '',
    rex_session: null,
    canvas_block: null,
    started_at: null,
    workflow_changed: false,
    nodes: nodes.map((n) => ({ id: 'x', type: 'agent', status: 'needs you', iter: 1, label: n.id ?? 'x', ...n }) as NodeView),
    edges: [],
    holds: [],
    overrides: [],
    generation: 1,
  } as RunSnapshot;
}

function canvas(reply: (params: Record<string, unknown>) => unknown = () => ({ ok: true, detail: 'rebound agent_a' })) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const a = new CanvasApp('r1') as any;
  a.term = new Term({ isTTY: false, off() {}, pause() {} } as unknown as NodeJS.ReadStream, { write: () => true, off() {} } as unknown as NodeJS.WriteStream);
  a.ipc = {
    call: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      return reply(params);
    },
    close() {},
  };
  a.scr.resize(100, 30);
  return { a, calls };
}

describe('CanvasApp Rebind uses the pane picker', () => {
  const prevBlock = process.env.REX_BLOCK;
  beforeEach(() => {
    process.env.REX_BLOCK = 'b-canvas';
  });
  afterEach(() => {
    if (prevBlock === undefined) delete process.env.REX_BLOCK;
    else process.env.REX_BLOCK = prevBlock;
  });

  const open = async (a: any) => {
    a.update(snap([{ id: 'agent_a', slot: 'a', block_id: 'b-fa' }, { id: 'agent_b', slot: 'b', block_id: 'b-fb' }]));
    a.view.selected = 'agent_a';
    a.recoverMenu();
    expect(a.mode.items[0].label).toBe('Rebind slot "a" to another pane…');
    await a.onKey(ch('1'));
    expect(a.mode.kind).toBe('panes');
    await a.mode.picker.refresh();
  };

  it('Enter rebinds the slot to the picked pane (never asks for a block id); the other slot\'s pane is not offered', async () => {
    const { a, calls } = canvas();
    const { rex } = fakeRex([...PANES, { block: 'b-canvas', session: 's1', label: 'rex-wf canvas', fg: 'node' }]);
    a.rex = rex;
    await open(a);
    expect(a.mode.picker.rows().map((r: any) => r.pane.block_id)).toEqual(['b-cl', 'b-fa']);
    a.render();
    const dump = a.scr.dump();
    expect(dump).toContain('Rebind slot "a" (agent_a) to a pane');
    expect(dump.split('\n').at(-1)).toContain('Rebind slot "a" to the pane you pick');
    await a.onKey(named('enter'));
    expect(calls).toEqual([{ method: 'recover', params: { run_id: 'r1', expected_repo: '/repo', expected_started_at: '', node: 'agent_a', action: 'rebind', block_id: 'b-cl', expected_iter: 1, expected_holds: [] } }]);
    expect(a.mode.kind).toBe('normal');
    expect(a.message.text).toBe('rebound agent_a');
  });

  it('the run\'s slot bindings decide what is taken, not the nodes\' last delivery pane', async () => {
    const { a } = canvas();
    a.rex = fakeRex(PANES).rex;
    // Slot b was rebound from b-fb to b-cl and its node was not reached again: its block_id is stale.
    a.update({ ...snap([{ id: 'agent_a', slot: 'a', block_id: 'b-fa' }, { id: 'agent_b', slot: 'b', block_id: 'b-fb' }]), bindings: { a: 'b-fa', b: 'b-cl' } });
    a.view.selected = 'agent_a';
    a.recoverMenu();
    await a.onKey(ch('1'));
    await a.mode.picker.refresh();
    expect(a.mode.picker.rows().map((r: any) => r.pane.block_id)).toEqual(['b-fa', 'b-fb']);
    await a.onKey(named('esc'));
    // A slot not reached yet (no block_id) still holds its pane.
    a.update({ ...snap([{ id: 'agent_a', slot: 'a', block_id: 'b-fa' }, { id: 'agent_b', slot: 'b', block_id: null }]), bindings: { a: 'b-fa', b: 'b-fb' } });
    a.recoverMenu();
    await a.onKey({ ...ch('1'), fresh: true });
    await a.mode.picker.refresh();
    expect(a.mode.picker.rows().map((r: any) => r.pane.block_id)).toEqual(['b-cl', 'b-fa']);
  });

  it('a pane the daemon refuses re-opens the picker with the reason', async () => {
    const { a, calls } = canvas(() => {
      throw new Error('pane b-cl has no agent running');
    });
    a.rex = fakeRex(PANES).rex;
    await open(a);
    await a.onKey(named('enter'));
    expect(calls).toHaveLength(1);
    expect(a.mode.kind).toBe('panes');
    expect(a.mode.picker.error).toBe('pane b-cl has no agent running — pick another');
    await a.onKey(named('esc'));
    expect(a.mode.kind).toBe('normal');
  });

  it('an older daemon that refuses every rebind closes the picker and says how to restart it', async () => {
    const { a } = canvas(() => {
      throw new DaemonVersionError('rex-wf daemon is an older version; stop it: kill 4242');
    });
    a.rex = fakeRex(PANES).rex;
    await open(a);
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('normal');
    expect(a.message).toMatchObject({ text: expect.stringContaining('kill 4242'), error: true });
  });

  it('a pane gone at pick time never reaches the daemon', async () => {
    const { a, calls } = canvas();
    const { rex, live } = fakeRex(PANES);
    a.rex = rex;
    await open(a);
    live.delete('b-cl');
    await a.onKey(named('enter'));
    expect(calls).toEqual([]);
    expect(a.mode.kind).toBe('panes');
    expect(a.mode.picker.error).toBe('pane "Claude" is gone — pick another');
  });
});

// ─────────────────────────── EditorApp: the form of an attach step names the slot after a picked pane

describe('EditorApp: an existing pane', () => {
  const prevBlock = process.env.REX_BLOCK;
  afterEach(() => {
    if (prevBlock === undefined) delete process.env.REX_BLOCK;
    else process.env.REX_BLOCK = prevBlock;
  });

  function editor() {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-pp-')), '.rex-wf', 'workflows', 'mine.json');
    const doc = WorkflowDoc.create(file, 'mine', { forkProviders: ['claude'] });
    const id = doc.addNode('agent', { x: 120, y: 40 }, 'helper');
    doc.setNodeField(id, 'prompt', 'Help');
    doc.setNodeField(id, 'target', 'attach');
    doc.save();
    const a = new EditorApp({ file, name: 'mine', repo: path.dirname(file), bin: '/nonexistent/rex-wf', vopts: { forkProviders: ['claude'] } }) as any;
    a.term = new Term({ isTTY: false, off() {}, pause() {} } as unknown as NodeJS.ReadStream, { write: () => true, off() {} } as unknown as NodeJS.WriteStream);
    a.scr.resize(100, 30);
    a.rebuild();
    return { a, file, id };
  }

  it('picks a live pane: the slot is named after it and only the name is saved', async () => {
    process.env.REX_BLOCK = 'b-editor';
    const { a, file, id } = editor();
    try {
      a.rex = fakeRex(PANES).rex;
      a.openForm(id);
      expect(a.scr.dump()).toBeDefined();
      await until(() => a.form.view.model.panes);
      a.render();
      expect(a.scr.dump()).toMatch(/○ .*Claude .* claude/);
      a.form.view.focus = 'pane:b-cl';
      await a.onKey(named('enter'));
      expect(a.form.view.model.draft.node(id).slot).toBe('claude');
      expect(a.scr.dump()).toMatch(/● .*Claude/);
      await a.onKey({ kind: 'char', ch: 's', ctrl: true, alt: false });
      expect(a.mode.kind).toBe('normal');
      expect(a.doc.node(id).slot).toBe('claude');
      expect(a.message.text).toBe('run with --bind claude=b-cl');
      a.doc.save();
      expect(fs.readFileSync(file, 'utf8')).not.toContain('b-cl');
    } finally {
      a.closed = true;
    }
  });

  it('the slot can be named by typing, inside Rex and outside it', async () => {
    for (const block of ['b-editor', undefined]) {
      if (block) process.env.REX_BLOCK = block;
      else delete process.env.REX_BLOCK;
      const { a, id } = editor();
      try {
        const { rex } = fakeRex(block ? PANES : []);
        if (!block) rex.listSessions = () => Promise.reject(new Error('asked Rex, outside of it'));
        a.rex = rex;
        a.openForm(id);
        await until(() => a.form.view.model.panes);
        a.form.view.focus = 'slot';
        for (const c of 'my_pane') await a.onKey(ch(c));
        await a.onKey({ kind: 'char', ch: 's', ctrl: true, alt: false });
        expect(a.doc.node(id).slot).toBe('my_pane');
        expect(a.message.text).toContain('updated helper');
      } finally {
        a.closed = true;
      }
    }
  });
});
