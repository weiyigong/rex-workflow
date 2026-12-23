/**
 * Phase 3b Codex review regressions: at least one test per fixed finding, numbered as in the first
 * review; those of the second one follow as 2.1 to 2.5.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentForm } from '../../src/canvas/agentForm.ts';
import { agentProblem } from '../../src/canvas/agentLibrary.ts';
import { Screen } from '../../src/canvas/buffer.ts';
import { WorkflowDoc } from '../../src/canvas/editor.ts';
import { inspectorFields } from '../../src/canvas/inspector.ts';
import { exitRun, routeCells } from '../../src/canvas/layout.ts';
import { edgeAt, edgeIndex } from '../../src/canvas/overlay.ts';
import { PRESETS } from '../../src/canvas/presets.ts';
import { palette } from '../../src/canvas/renderer.ts';
import { portRows } from '../../src/canvas/shapes.ts';
import { toScreen } from '../../src/canvas/viewport.ts';
import { generateWorkflow } from '../../src/cli/new.ts';
import { type Harness, ch, editorHarness, launchSetup, named, opts, savedFile, toolCell, until } from './helpers/editorHarness.ts';

let apps: Harness[] = [];
let tmps: string[] = [];
const prevBlock = process.env.REX_BLOCK;
delete process.env.REX_BLOCK; // never the live server's panes
afterEach(() => {
  for (const h of apps) h.close();
  for (const t of tmps) fs.rmSync(t, { recursive: true, force: true });
  apps = [];
  tmps = [];
  if (prevBlock === undefined) delete process.env.REX_BLOCK;
  else process.env.REX_BLOCK = prevBlock;
  delete process.env.REX_BLOCK;
});
const open = (wf: object, o: { cols?: number; rows?: number } = {}): Harness => {
  const h = editorHarness(savedFile(wf), { cols: 150, rows: 45, ...o });
  apps.push(h);
  return h;
};
const flow = (agents: object, agent: unknown, extra: object = {}) => ({
  version: 1,
  name: 'mine',
  agents,
  nodes: [{ id: 'start', type: 'start' }, { id: 'w', type: 'agent', agent, prompt: 'p', ...extra }, { id: 'done', type: 'end' }],
  edges: [{ from: 'start.out', to: 'w' }, { from: 'w.done', to: 'done' }],
});
const docOf = (wf: object) => WorkflowDoc.load(savedFile(wf), opts);
const edges = (h: Harness): string[] => h.a.doc.json.edges.map((e: { from: string; to: string }) => `${e.from}->${e.to}`);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('1 · switching a node to another provider', () => {
  it('keeps asking for permission and keeps the role, wherever they were set', () => {
    for (const [def, ref] of [
      [{ provider: 'claude', mode: 'manual', instructions_file: 'role.md' }, 'lead'],
      [{ provider: 'claude' }, { use: 'lead', mode: 'manual', instructions_file: 'role.md' }],
    ] as const) {
      const doc = docOf(flow({ lead: def }, ref));
      const before = doc.text();
      doc.setAgentProvider('w', 'codex');
      expect(doc.agentOf('w')).toMatchObject({ provider: 'codex', mode: 'manual', instructions_file: 'role.md' });
      expect(doc.validate().ok).toBe(true);
      expect((doc.json.agents as any).codex).toEqual({ provider: 'codex' }); // the shared definition is left alone
      expect(doc.undo()).toBe(true);
      expect(doc.text()).toBe(before);
    }
  });

  it('keeps inline instructions of the definition; never loosens a stricter target; adds no permission mode to an attach node', () => {
    const doc = docOf(flow({ lead: { provider: 'claude', instructions: 'Be strict.' }, codex: { provider: 'codex', mode: 'manual', instructions_file: 'other.md' } }, 'lead'));
    doc.setAgentProvider('w', 'codex');
    expect(doc.agentOf('w')).toMatchObject({ mode: 'manual', instructions: 'Be strict.' });
    expect(doc.agentOf('w')!.instructions_file).toBeUndefined();
    const at = docOf(flow({ lead: { provider: 'claude', mode: 'manual' } }, 'lead', { target: 'attach' }));
    at.setAgentProvider('w', 'codex');
    expect(at.node('w')!.agent).toBe('codex');
    expect(at.validate().ok).toBe(true);
  });
});

describe('2 · a branch beside the target of an exhausted loop', () => {
  const wf = (on_exhausted?: string) => ({
    version: 1,
    name: 'mine',
    nodes: [{ id: 'start', type: 'start' }, ...['prep', 'check', 'fix'].map((id) => ({ id, type: 'shell', cmd: 'true' })), { id: 'done', type: 'end' }],
    edges: [
      { from: 'start.out', to: 'prep' },
      { from: 'prep.ok', to: 'check' },
      { from: 'check.ok', to: 'fix' },
      { from: 'check.fail', to: 'prep', loop: true, max_traversals: 2, ...(on_exhausted ? { on_exhausted } : {}) },
      { from: 'fix.ok', to: 'done' },
    ],
  });

  it('is refused with the reason, offers no +, and changes nothing', async () => {
    const h = open(wf('fix'));
    expect(h.a.doc.validate().ok).toBe(true);
    const before = h.a.doc.text();
    expect(h.a.doc.branchCheck('fix', { type: 'shell' })).toMatch(/check\.fail->prep goes to fix when exhausted/);
    expect(h.a.slotsNow().some((s: any) => s.kind === 'branch' && s.beside === 'fix')).toBe(false);
    h.a.view.selected = 'fix';
    await h.key(ch('b'));
    expect(h.a.mode.kind).toBe('normal');
    expect(h.a.message).toMatchObject({ error: true });
    expect(h.a.message.text).toContain('when exhausted');
    expect(h.a.doc.text()).toBe(before);
  });

  it('is still allowed when that loop just stops, or goes elsewhere', () => {
    for (const to of [undefined, 'blocked', 'done']) expect(docOf(wf(to)).branchCheck('fix', { type: 'shell' }), String(to)).toBeNull();
  });
});

describe('3 · Existing Agent', () => {
  const drop = async (down: number) => {
    process.env.REX_BLOCK = 'b-editor';
    const s = launchSetup(flow({ lead: { provider: 'claude', instructions: 'Lead.' } }, 'lead'));
    apps.push(s.h);
    const { h } = s;
    h.a.scr.resize(150, 45);
    h.drag(toolCell(h, 'existing'), h.edgeCell('w.done->done'));
    await until(() => h.a.mode.kind === 'panes' && h.a.mode.picker.panes);
    for (let i = 0; i < down; i++) await h.key(named('down'));
    await h.key(named('enter'));
    await until(() => h.a.mode.kind === 'normal');
    return h;
  };

  it('runs on the provider of the pane picked for it, and saves no block id', async () => {
    const h = await drop(1); // Claude, Codex
    expect(h.a.doc.node('agent_1')).toMatchObject({ target: 'attach', slot: 'codex', agent: 'codex' });
    expect(h.a.doc.agentOf('agent_1')).toEqual({ provider: 'codex' }); // not the other agent's role
    expect(h.a.doc.validate().ok).toBe(true);
    expect(h.a.doc.text()).not.toContain('b-cx');
    await h.key(ch('u')); // slot and provider are one step
    expect(h.a.doc.node('agent_1').slot).toBeUndefined();
    expect(h.a.doc.node('agent_1').agent).toBe('lead');
  });

  it('keeps the agent it has when the pane runs the same provider', async () => {
    const h = await drop(0);
    expect(h.a.doc.node('agent_1')).toMatchObject({ slot: 'claude', agent: 'lead' });
  });
});

it('4 · turning a node into an attach node takes at and refresh along, in the same undo step', () => {
  for (const [placed, gone] of [[{ workspace: 'scratch', at: 'base' }, 'at'], [{ workspace: 'worktree', refresh: 'integration' }, 'refresh']] as const) {
    const doc = docOf(flow({ lead: { provider: 'claude' } }, 'lead', placed));
    const before = doc.text();
    doc.setNodeField('w', 'target', 'attach');
    expect(doc.node('w')).not.toHaveProperty(gone);
    expect(doc.node('w')).not.toHaveProperty('workspace');
    expect(doc.validate().diagnostics.filter((d) => d.level === 'error')).toEqual([]);
    doc.undo();
    expect(doc.text()).toBe(before);
  }
});

describe('5 · $EDITOR from the agent form', () => {
  const edited = async (write: string | null) => {
    process.env.REX_BLOCK = 'b-editor';
    const h = open(flow({ lead: { provider: 'claude', instructions_file: 'role.md' } }, 'lead'));
    let file = '';
    h.a.rex = { sessionOf: async () => 's1', newSplit: async (_s: string, _b: string, o: { argv: string[] }) => ((file = o.argv[3]!), { block_ids: ['ed'] }), focus: async () => undefined, blockExists: async () => false };
    h.a.agentForm(h.a.doc.node('w'), { title: 't', name: 'x', def: { provider: 'claude', instructions_file: 'role.md' } }, () => undefined);
    const form: AgentForm = h.a.mode.form;
    while (form.current !== 'instructions') await h.key(named('down'));
    await h.key(named('enter'));
    await until(() => file);
    tmps.push(path.dirname(file));
    if (write !== null) fs.writeFileSync(file, write);
    await until(() => !fs.existsSync(file));
    return form.def;
  };

  it('looking and leaving keeps instructions_file; so does a final newline the editor adds', async () => {
    expect(await edited(null)).toEqual({ provider: 'claude', instructions_file: 'role.md' });
    expect(await edited('\n')).toEqual({ provider: 'claude', instructions_file: 'role.md' });
  });

  it('written text replaces it', async () => {
    expect(await edited('Be kind.\n')).toEqual({ provider: 'claude', instructions: 'Be kind.' });
  });
});

it('6 · the form lists native agents once per provider, and never while drawing', () => {
  const asked: string[] = [];
  let drawing = false;
  const form = new AgentForm({ title: 't', name: 'x', natives: (p) => (expect(drawing).toBe(false), asked.push(p), p === 'agy' ? ['one', 'two'] : ['c']) });
  const scr = new Screen(100, 30);
  const draw = () => {
    drawing = true;
    form.draw(scr, palette(true));
    drawing = false;
    return scr.dump();
  };
  draw();
  form.key(named('down')); // provider
  form.key(named('right')); // agy
  expect(form.def.provider).toBe('agy');
  form.key(named('down')); // native
  for (const c of 'my_agent') {
    form.key(ch(c));
    expect(draw()).toContain('2 installed');
  }
  form.key({ kind: 'char', ch: 'u', ctrl: true, alt: false });
  form.key(named('right'));
  expect(form.def.native).toBe('one');
  form.key(named('up'));
  form.key(named('down'));
  expect(asked).toEqual(['agy']);
  form.key(named('up'));
  form.key(named('left')); // claude
  form.key(named('down'));
  expect(draw()).toContain('1 installed');
  expect(asked).toEqual(['agy', 'claude']);
});

it('7 · a provider with a typo: the inspector and the form open, edit and close', async () => {
  for (const provider of ['cladue', 'constructor', undefined]) {
    const h = open(flow({ lead: { ...(provider ? { provider } : {}), effort: 'high' } }, 'lead'));
    h.a.view.selected = 'w';
    await h.key(ch('e'));
    expect(h.dump()).toContain('Inspect w');
    const fields = inspectorFields(h.a.doc.node('w'), h.a.doc.agentOf('w')).map((f) => f.key);
    expect(fields).not.toContain('agent.effort');
    await h.key(named('esc'));
    expect(h.a.mode.kind).toBe('normal');
    await h.key(ch('e'));
    h.a.mode.field = fields.indexOf('agent.save');
    await h.key(named('enter'));
    expect(h.a.mode.kind).toBe('agentForm');
    h.a.render();
    await h.key(named('esc'));
    h.a.mode = { kind: 'inspect', node: 'w', field: fields.indexOf('agent.provider') };
    await h.key(named('enter'));
    await h.key(ch('1'));
    expect(h.a.doc.agentOf('w')!.provider).toBe('claude');
    await h.key(ch('q'));
    expect(h.a.mode.kind).toBe('normal');
  }
});

describe('8 · the line out of a gate', () => {
  const GATED = {
    version: 1,
    name: 'mine',
    nodes: [{ id: 'start', type: 'start' }, { id: 'review_gate', type: 'gate' }, { id: 'fix', type: 'shell', cmd: 'true' }, { id: 'done', type: 'end' }],
    edges: [{ from: 'start.out', to: 'review_gate' }, { from: 'review_gate.approved', to: 'done' }, { from: 'review_gate.rejected', to: 'fix' }, { from: 'fix.ok', to: 'done' }],
  };

  it('a drop anywhere on it, from the diamond on, inserts into that edge', () => {
    for (const id of ['review_gate.approved->done', 'review_gate.rejected->fix']) {
      const { a } = open(GATED);
      const r = a.scene.routes.find((q: any) => q.edge.id === id);
      const cells = routeCells(exitRun(r, a.scene.boxes));
      expect(cells.length).toBeGreaterThan(4);
      for (const [i, [x, y]] of cells.entries()) {
        const h = open(GATED);
        const at = toScreen(h.a.view, h.a.layout().graph, x, y);
        // The line, or the exit's name on it.
        const l = r.label;
        const named = !!l && y === l.y && x >= l.x && x < l.x + l.text.length;
        if (i < cells.length - 2) expect([...h.dump().split('\n')[at.y]!][at.x], `${id} ${i}`).toBe(named ? l.text[x - l.x] : '─');
        h.drag(toolCell(h, 'command'), at);
        expect(edges(h), `${id} ${i}`).toEqual(expect.arrayContaining([`${id.split('->')[0]}->command_1`, `command_1.ok->${id.split('->')[1]}`]));
      }
    }
  });

  it('every line cell a template draws in a gate is a drop target of its own edge', () => {
    let seen = 0;
    const { a } = open(generateWorkflow('gated'), { cols: 200, rows: 60 });
    const idx = edgeIndex(a.scene);
    for (const r of a.scene.routes)
      for (const [x, y] of routeCells(exitRun(r, a.scene.boxes))) {
        seen++;
        expect(idx.has(`${x},${y}`)).toBe(true);
      }
    expect(seen).toBeGreaterThan(0);
  });
});

it('9 · coming back to the editor after a theme change repaints text and sprites in the new theme', async () => {
  const h = open(flow({ lead: { provider: 'claude' } }, 'lead'));
  const seen: string[] = [];
  const { a } = h;
  const setTheme = a.pixels.setTheme.bind(a.pixels);
  a.pixels.setTheme = (t: any) => (seen.push(`theme:${t.dark ? 'dark' : 'light'}`), setTheme(t));
  a.pixels.invalidate = () => seen.push('invalidate');
  const frame = a.pixels.frame.bind(a.pixels);
  a.pixels.frame = (...args: any[]) => (seen.push(`frame:${args[3].barBg === palette(false).barBg ? 'light' : 'dark'}`), frame(...args));
  h.feed('\x1b[I');
  h.feed('\x1b]10;rgb:1111/1111/1111\x07\x1b]11;rgb:ffff/ffff/ffff\x07\x1b[?62c');
  await until(() => seen.includes('frame:light'));
  expect(seen).toEqual(['theme:light', 'invalidate', 'frame:light']);
  expect(a.p).toEqual(palette(false));
  // A terminal that does not answer: the theme stays, the images are still sent again.
  seen.length = 0;
  h.feed('\x1b[I');
  await until(() => seen.length === 2);
  expect(seen).toEqual(['invalidate', 'frame:light']);
});

describe('10 · menus of more than ten items', () => {
  /** The edge menu of the busiest node of `lead` with eight helpers. */
  const busy = async () => {
    const h = open(generateWorkflow('lead', { coders: Array.from({ length: 8 }, () => 'claude') }), { rows: 50 });
    const count = (id: string) => h.a.doc.json.edges.filter((e: any) => e.from.startsWith(`${id}.`) || e.to === id).length;
    const id = h.a.doc.json.nodes.map((n: any) => n.id).sort((p: string, q: string) => count(q) - count(p))[0];
    expect(count(id)).toBeGreaterThan(10);
    h.a.view.selected = id;
    await h.key(ch('x'));
    h.a.render();
    return { h, labels: h.a.mode.items.map((i: any) => i.label) as string[] };
  };
  const rowOf = (h: Harness, label: string) => h.dump().split('\n').findIndex((l) => l.includes(`] ${label} `));

  it('every item is reached by its own row, by key and by click', async () => {
    const { labels } = await busy();
    for (const how of ['key', 'click'] as const)
      for (const [i, label] of labels.entries()) {
        const { h } = await busy();
        for (let p = 0; p < Math.floor(i / 9); p++) await h.key(ch('0'));
        const row = rowOf(h, label);
        const digit = /\[(\d)\]/.exec(h.dump().split('\n')[row]!)![1]!;
        if (how === 'key') await h.key(ch(digit));
        else h.click({ x: 75, y: row });
        await until(() => h.a.mode.title?.startsWith('Edge '));
        expect(h.a.mode.title, how).toBe(`Edge ${label.split('  (')[0]}`);
      }
  });

  it('no digit shows twice; [0] pages on and back, one page for a double-click', async () => {
    const { h, labels } = await busy();
    const digits = () => [...h.dump().matchAll(/│ \[(\d)\] /g)].map((m) => m[1]!);
    expect(digits()).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '0']);
    expect(rowOf(h, labels[9]!)).toBe(-1);
    h.dblclick({ x: 75, y: rowOf(h, `more: 10–${Math.min(18, labels.length)} of ${labels.length}`) });
    await wait(0);
    expect(h.a.mode.from).toBe(9);
    expect(rowOf(h, labels[9]!)).toBeGreaterThan(0);
    while (h.a.mode.from) await h.key(ch('0'));
    expect(rowOf(h, labels[0]!)).toBeGreaterThan(0);
  });
});

describe('11 · tool restrictions a provider cannot enforce', () => {
  it('are refused with the reason; without them, or on claude, the agent is fine', () => {
    for (const provider of ['codex', 'agy'] as const) {
      expect(agentProblem('x', { provider, tools: ['Read'] })).toBe(`${provider} cannot enforce its tools: only claude can`);
      expect(agentProblem('x', { provider, disallowed_tools: ['Write'] })).toMatch(/disallowed_tools/);
      expect(agentProblem('x', { provider, tools: [], disallowed_tools: [] })).toBeNull();
    }
    expect(agentProblem('x', { provider: 'claude', tools: ['Read', 'Bash'], disallowed_tools: ['Write'] })).toBeNull();
  });

  it('the form says so on the switch, does not save, and saves again once back on claude', () => {
    const form = new AgentForm({ title: 't', name: 'x', def: { provider: 'claude', tools: ['Read', 'Bash'], disallowed_tools: ['Write'] }, natives: () => [] });
    form.key(named('down'));
    form.key(named('left')); // codex
    expect(form.def.provider).toBe('codex');
    const scr = new Screen(80, 24);
    form.draw(scr, palette(true));
    expect(scr.dump()).toContain("codex cannot enforce its tools/disallowed_tools: only claude can");
    const save = () => {
      while (form.current !== 'save') form.key(named('down'));
      return form.key(named('enter'));
    };
    expect(save()).toBeNull();
    expect(form.error).toMatch(/cannot enforce/);
    while (form.current !== 'provider') form.key(named('up'));
    form.key(named('right')); // claude
    expect(form.error).toBeNull();
    expect(save()).toMatchObject({ kind: 'save', def: { provider: 'claude', tools: ['Read', 'Bash'], disallowed_tools: ['Write'] } });
  });
});

/** An app on `wf` with a fake Rex: Claude and Codex panes, in that order. */
const withPanes = (wf: Record<string, unknown>): Harness => {
  process.env.REX_BLOCK = 'b-editor';
  const { h } = launchSetup(wf);
  apps.push(h);
  h.a.scr.resize(150, 45);
  h.a.rebuild();
  return h;
};
/** Pick pane `i` in the open pane picker. */
const pickPane = async (h: Harness, i: number) => {
  await until(() => h.a.mode.kind === 'panes' && h.a.mode.picker.panes);
  for (let k = 0; k < i; k++) await h.key(named('down'));
  await h.key(named('enter'));
};
const inspect = async (h: Harness, node: string, key: string) => {
  h.a.view.selected = node;
  h.a.mode = { kind: 'inspect', node, field: inspectorFields(h.a.doc.node(node), h.a.doc.agentOf(node)).findIndex((f) => f.key === key) };
  await h.key(named('enter'));
};
const LIMITED = { provider: 'claude', instructions: 'Read only.', tools: ['Read', 'Bash'], disallowed_tools: ['Write'] };

describe('2.1 · switching a node whose agent limits its tools', () => {
  it('is refused in the inspector with the reason, and changes nothing', async () => {
    for (const ref of ['lead', { use: 'lead', model: 'opus' }]) {
      const h = open(flow({ lead: LIMITED }, ref));
      const before = h.a.doc.text();
      await inspect(h, 'w', 'agent.provider');
      await h.key(ch('3')); // codex
      expect(h.a.doc.text()).toBe(before);
      expect(h.a.doc.canUndo).toBe(false);
      expect(h.a.mode).toMatchObject({ kind: 'inspect', node: 'w' });
      expect(h.dump()).toContain('codex cannot enforce its tools/disallowed_tools: only claude can');
      expect(() => h.a.doc.setAgentProvider('w', 'agy')).toThrow('agy cannot enforce its tools/disallowed_tools: only claude can');
      expect(h.a.doc.text()).toBe(before);
    }
  });

  it('still works without limits, and for the provider it runs on', () => {
    const doc = docOf(flow({ lead: { provider: 'claude', tools: [] }, tight: LIMITED }, 'lead'));
    doc.setAgentProvider('w', 'codex');
    expect(doc.agentOf('w')!.provider).toBe('codex');
    doc.useAgent('w', 'tight');
    doc.setAgentProvider('w', 'claude');
    expect(doc.node('w')!.agent).toBe('tight');
  });
});

describe('2.2 · picking another pane for an attach slot in the inspector', () => {
  it('takes the provider of the pane too, keeps the role, and is one undo step', async () => {
    const h = withPanes(flow({ lead: { provider: 'claude', instructions: 'Lead.' } }, 'lead', { target: 'attach', slot: 'mine' }));
    const before = h.a.doc.text();
    await inspect(h, 'w', 'slot');
    await pickPane(h, 1);
    await until(() => h.a.mode.kind === 'inspect');
    expect(h.a.doc.node('w').slot).toBe('codex');
    expect(h.a.doc.agentOf('w')).toMatchObject({ provider: 'codex', instructions: 'Lead.' });
    expect(h.a.doc.validate().ok).toBe(true);
    expect(h.a.doc.text()).not.toContain('b-cx');
    h.a.doc.undo();
    expect(h.a.doc.text()).toBe(before);
  });

  it('is refused whole, slot included, when the new provider cannot enforce the tool limits', async () => {
    const h = withPanes(flow({ lead: LIMITED }, 'lead', { target: 'attach', slot: 'mine' }));
    const before = h.a.doc.text();
    await inspect(h, 'w', 'slot');
    await pickPane(h, 1);
    await until(() => h.a.mode.kind === 'inspect');
    expect(h.a.doc.text()).toBe(before);
    expect(h.a.message).toMatchObject({ error: true, text: 'codex cannot enforce its tools/disallowed_tools: only claude can' });
    // A pane of its own provider is fine.
    await inspect(h, 'w', 'slot');
    await pickPane(h, 0);
    await until(() => h.a.doc.node('w').slot === 'claude');
    expect(h.a.doc.node('w').agent).toBe('lead');
  });
});

describe('2.3 · a slot name another provider already uses', () => {
  const taken = (extra: object) => flow({ lead: { provider: 'claude' } }, 'lead', { target: 'attach', ...extra });
  const drop = (h: Harness) => h.drag(toolCell(h, 'existing'), h.edgeCell('w.done->done'));

  it('is numbered when it comes from a pane label', async () => {
    const h = withPanes(taken({ slot: 'codex' }));
    drop(h);
    await pickPane(h, 1);
    await until(() => h.a.doc.node('agent_1').slot);
    expect(h.a.doc.node('agent_1')).toMatchObject({ slot: 'codex_2', agent: 'codex' });
    expect(h.a.doc.node('w')).toMatchObject({ slot: 'codex', agent: 'lead' });
    expect(h.a.message.text).toBe('run with --bind codex_2=b-cx');
    expect(h.a.doc.validate().ok).toBe(true);
  });

  it('is shared as before by nodes of the same provider', async () => {
    const h = withPanes(taken({ slot: 'claude' }));
    drop(h);
    await pickPane(h, 0);
    await until(() => h.a.doc.node('agent_1').slot);
    expect(h.a.doc.node('agent_1').slot).toBe('claude');
  });

  it('counts a node with no slot by its id, keeps names valid, and passes other taken numbers', () => {
    const long = 'a'.repeat(40);
    const attach = (id: string, slot?: string) => ({ id, type: 'agent', agent: 'lead', target: 'attach', prompt: 'p', ...(slot ? { slot } : {}) });
    const wf = taken({});
    const doc = docOf({ ...wf, nodes: [...wf.nodes, attach('x', 'w_2'), attach('y', 'a'.repeat(32)), attach('new')] });
    expect(doc.freeSlot('new', 'w', 'codex')).toBe('w_3');
    expect(doc.freeSlot('new', 'w', 'claude')).toBe('w');
    expect(doc.freeSlot('w', 'w', 'codex')).toBe('w'); // its own
    expect(doc.freeSlot('new', long, 'codex')).toBe(`${'a'.repeat(30)}_2`);
  });

  it('is asked again, with the reason, when typed', async () => {
    const h = open({ ...taken({ slot: 'review' }), agents: { lead: { provider: 'claude' }, codex: { provider: 'codex' } } });
    const id = h.a.doc.addPreset(PRESETS.find((p) => p.id === 'existing')!);
    h.a.doc.useAgent(id, 'codex');
    h.a.rebuild();
    const before = h.a.doc.text();
    await inspect(h, id, 'slot');
    h.a.mode.buf = 'review';
    await h.key(named('enter'));
    expect(h.a.mode).toMatchObject({ kind: 'input', buf: 'review' });
    expect(h.dump()).toContain('slot "review" is w\'s (claude): choose another name');
    expect(h.a.doc.text()).toBe(before);
    h.a.mode.buf = 'review_b';
    await h.key(named('enter'));
    expect(h.a.mode.kind).toBe('inspect');
    expect(h.a.doc.node(id).slot).toBe('review_b');
  });
});

describe('2.4 · next to the line out of a gate', () => {
  const HALF = {
    version: 1,
    name: 'mine',
    nodes: [{ id: 'start', type: 'start' }, { id: 'review_gate', type: 'gate' }, { id: 'done', type: 'end' }],
    edges: [{ from: 'start.out', to: 'review_gate' }, { from: 'review_gate.approved', to: 'done' }],
  };

  it('a drop on any other row of the gate, such as its unconnected port, inserts nothing', () => {
    const { a } = open(HALF);
    const b = a.scene.boxes.get('review_gate');
    const r = a.scene.routes.find((q: any) => q.edge.id === 'review_gate.approved->done');
    const [[x0, line]] = exitRun(r, a.scene.boxes) as [[number, number]];
    expect(portRows(b).length).toBeGreaterThan(1);
    for (let y = b.y; y < b.y + b.h; y++)
      for (const x of [x0, x0 + 3, b.x + b.w - 1]) {
        const h = open(HALF);
        h.drag(toolCell(h, 'command'), toScreen(h.a.view, h.a.layout().graph, x, y));
        const inserted = edges(h).includes('review_gate.approved->command_1');
        expect(inserted, `${x},${y}`).toBe(y === line);
        if (y !== line) expect(edges(h)).toEqual(HALF.edges.map((e) => `${e.from}->${e.to}`));
      }
  });

  it('an excluded exit never gives way to the one beside it; outside the gate a near miss still counts', () => {
    const both = { ...HALF, edges: [...HALF.edges, { from: 'review_gate.rejected', to: 'done' }] };
    const { a } = open(both);
    const idx = edgeIndex(a.scene);
    const r = a.scene.routes.find((q: any) => q.edge.id === 'review_gate.approved->done');
    const [[x, y]] = exitRun(r, a.scene.boxes) as [[number, number]];
    expect(edgeAt(idx, x, y)).toBe('review_gate.approved->done');
    expect(edgeAt(idx, x, y, (e) => e === 'review_gate.approved->done')).toBeNull();
    const into = a.scene.routes.find((q: any) => q.edge.id === 'start.out->review_gate').points;
    expect(edgeAt(idx, into[0][0] + 1, into[0][1] - 1)).toBe('start.out->review_gate');
  });
});

it('2.5 · "blocked" is no node: a step of that name can still get a parallel branch', () => {
  const wf = (from: object) => ({
    version: 1,
    name: 'mine',
    nodes: [{ id: 'start', type: 'start' }, ...['prep', 'check', 'blocked'].map((id) => ({ id, type: 'shell', cmd: 'true' })), { id: 'done', type: 'end' }],
    edges: [{ from: 'start.out', to: 'prep' }, { from: 'prep.ok', to: 'check' }, { from: 'check.ok', to: 'blocked' }, { from: 'check.fail', to: 'prep', loop: true, max_traversals: 2, ...from }, { from: 'blocked.ok', to: 'done' }],
  });
  for (const on_exhausted of ['blocked', '']) {
    const doc = docOf(wf({ on_exhausted }));
    expect(doc.branchRefusal('blocked')).toBeNull();
    doc.branchPreset('blocked', PRESETS.find((p) => p.id === 'command')!);
    expect(doc.json.edges.map((e) => `${e.from}->${e.to}`)).toContain('check.ok->command_1');
  }
});
