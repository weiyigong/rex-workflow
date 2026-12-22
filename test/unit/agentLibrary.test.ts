/**
 * Phase 3b.2: the shared agent library (picker, form, project files) in the editor and Home.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agentEntries, agentFile, agentProblem, projectAgents, readProjectAgent, saveProjectAgent, searchAgents } from '../../src/canvas/agentLibrary.ts';
import { AgentForm } from '../../src/canvas/agentForm.ts';
import { AgentPicker } from '../../src/canvas/agentPicker.ts';
import { Screen } from '../../src/canvas/buffer.ts';
import { inspectorFields } from '../../src/canvas/inspector.ts';
import { palette } from '../../src/canvas/renderer.ts';
import { type AgentDefinitionInput, AgentDefinitionSchema } from '../../src/schema/agents.ts';
import { type Harness, ch, editorHarness, named, toolCell } from './helpers/editorHarness.ts';

let apps: Harness[] = [];
delete process.env.REX_BLOCK; // asking for an attach slot would list the live server's tabs
afterEach(() => {
  for (const h of apps) h.close();
  apps = [];
});

const FULL: AgentDefinitionInput = {
  provider: 'claude',
  native: 'reviewer',
  model: 'opus',
  effort: 'max',
  mode: 'manual',
  instructions: 'Be strict.\nCite lines.',
  env: ['GH_TOKEN'],
  tools: ['Read', 'Bash'],
  disallowed_tools: ['Write'],
  mcp_config: ['mcp.json'],
  setting_sources: 'user',
  extra_args: ['--verbose'],
  ui: { color: 'red' },
};

/** A repo with 14 project agents and 12 native Claude agents, and a workflow with two of its own. */
function setup() {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-lib-')));
  for (let i = 1; i <= 14; i++) saveProjectAgent(repo, `team_${String(i).padStart(2, '0')}`, { provider: i % 2 ? 'claude' : 'agy', effort: 'low' });
  fs.mkdirSync(path.join(repo, '.claude', 'agents'), { recursive: true });
  for (let i = 1; i <= 12; i++) fs.writeFileSync(path.join(repo, '.claude', 'agents', `native-${i}.md`), `---\nname: native-${i}\ndescription: d\n---\nhi\n`);
  const file = path.join(repo, '.rex-wf', 'workflows', 'mine.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const wf = {
    version: 1,
    name: 'mine',
    agents: { lead: { provider: 'claude', model: 'opus' }, helper: { provider: 'codex' } },
    nodes: [{ id: 'start', type: 'start' }, { id: 'w', type: 'agent', agent: 'lead', prompt: 'p' }, { id: 'done', type: 'end' }],
    edges: [{ from: 'start.out', to: 'w' }, { from: 'w.done', to: 'done' }],
  };
  fs.writeFileSync(file, JSON.stringify(wf, null, 2) + '\n');
  const h = editorHarness(file, { repo, cols: 140, rows: 40 });
  apps.push(h);
  return { repo, file, h };
}
const type = async (h: Harness, s: string) => {
  for (const c of s) await h.key(ch(c));
};
/** Open the inspector on `node` at `field` and press Enter. */
const editField = async (h: Harness, node: string, key: string) => {
  const n = h.a.doc.node(node);
  h.a.view.selected = node;
  h.a.mode = { kind: 'inspect', node, field: inspectorFields(n, h.a.doc.agentOf(node)).findIndex((f) => f.key === key) };
  await h.key(named('enter'));
};

describe('library', () => {
  it('lists every workflow, project, default and native agent; search matches every word', () => {
    const natives = Array.from({ length: 30 }, (_, i) => `agent-${i}`);
    const all = agentEntries({
      workflow: { mine: { provider: 'claude' } },
      project: Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`p${i}`, { provider: 'codex', model: `m${i}` }])),
      natives: (p) => (p === 'claude' ? natives : []),
    });
    expect(all).toHaveLength(1 + 25 + 3 + 30);
    expect(new Set(all.map((e) => e.name)).size).toBe(all.length);
    for (const e of all) expect(searchAgents(all, e.native ?? e.name)).toContain(e);
    expect(searchAgents(all, 'codex m17').map((e) => e.name)).toEqual(['p17']);
    expect(searchAgents(all, 'nothing like it')).toEqual([]);
  });

  it('a native agent whose name is taken by another definition gets its own name; the same one is not listed twice', () => {
    const e = agentEntries({ project: { claude_a: { provider: 'claude', native: 'a' }, claude_b: { provider: 'codex' } }, natives: (p) => (p === 'claude' ? ['a', 'b'] : []) });
    expect(e.filter((x) => x.native === 'a')).toEqual([]);
    expect(e.find((x) => x.native === 'b')!.name).toBe('claude_b_2');
  });

  it('saving and reopening keeps every field; bad names, bad efforts and silent overwrites are refused', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-lib-'));
    expect(AgentDefinitionSchema.safeParse(FULL).success).toBe(true);
    saveProjectAgent(repo, 'strict', FULL);
    expect(readProjectAgent(repo, 'strict')).toEqual(FULL);
    expect(() => saveProjectAgent(repo, 'strict', { provider: 'agy' })).toThrow(/already exists/);
    expect(readProjectAgent(repo, 'strict')).toEqual(FULL);
    for (const bad of ['', '../x', 'a/b', '.hidden', 'claude']) expect(agentProblem(bad, FULL), bad).toBeTruthy();
    expect(agentProblem('ok', { provider: 'claude', effort: 'none' })).toMatch(/effort for claude/);
    fs.writeFileSync(agentFile(repo, 'broken'), '{');
    expect(Object.keys(projectAgents(repo))).toEqual(['strict']);
  });
});

describe('picker', () => {
  it('scrolls through all of a long list and finds any by typing', () => {
    const natives = Array.from({ length: 30 }, (_, i) => `agent-${String(i).padStart(2, '0')}`);
    const entries = agentEntries({ natives: (p) => (p === 'claude' ? natives : []) });
    const picker = new AgentPicker({ title: 'Agent for w', entries });
    const scr = new Screen(90, 24);
    const p = palette(true);
    const seen = new Set<string>();
    for (let i = 0; i < 40; i++) {
      scr.clear();
      picker.draw(scr, p);
      seen.add(picker.selected()?.name ?? '+');
      expect(scr.dump()).toContain(picker.selected()?.native ?? picker.selected()?.name ?? '+ Create custom agent');
      picker.key(named('down'));
    }
    expect(seen.size).toBe(entries.length + 1);
    for (const e of entries) {
      while (picker.query) picker.key(named('backspace'));
      for (const c of e.native ?? e.name) picker.key(ch(c));
      expect(picker.selected()).toBe(e);
      expect(picker.key(named('enter'))).toEqual({ kind: 'pick', entry: e });
    }
    picker.key(named('esc'));
    expect(picker.query).toBe('');
    expect(picker.key(named('esc'))).toEqual({ kind: 'cancel' });
    picker.paste('My new one');
    expect(picker.key(named('enter'))).toEqual({ kind: 'create', name: 'My_new_one' });
  });
});

describe('form', () => {
  it('reopened on a saved agent and saved again, it returns the same definition, hidden fields included', () => {
    const form = new AgentForm({ title: 't', name: 'strict', def: FULL, natives: () => [] });
    while (form.current !== 'save') form.key(named('down'));
    expect(form.key(named('enter'))).toEqual({ kind: 'save', name: 'strict', def: FULL });
    const scr = new Screen(100, 30);
    form.draw(scr, palette(true));
    for (const s of ['strict', 'claude', 'reviewer', 'opus', 'manual', 'Be strict. ⏎ Cite lines.', 'env, tools, disallowed_tools', '[ Save agent ]']) expect(scr.dump()).toContain(s);
  });

  it('shows only what the provider has; changing it drops the old provider\'s settings and keeps the role', () => {
    const form = new AgentForm({ title: 't', name: 'x', def: FULL, natives: (p) => (p === 'codex' ? ['deep'] : []) });
    form.key(named('down'));
    expect(form.current).toBe('provider');
    while (form.def.provider !== 'codex') form.key(named('right'));
    expect(form.fields()).not.toContain('effort');
    expect(form.def).toMatchObject({ provider: 'codex', instructions: FULL.instructions });
    expect(form.def.model ?? form.def.effort ?? form.def.native).toBeUndefined();
    form.key(named('down'));
    form.key(named('right'));
    expect(form.def.native).toBe('deep');
  });

  it('refuses to save without a usable name and says why', () => {
    const form = new AgentForm({ title: 't', natives: () => [] });
    form.key(named('up'));
    expect(form.current).toBe('save');
    expect(form.key(named('enter'))).toBeNull();
    expect(form.error).toMatch(/^name:/);
  });
});

describe('in the editor', () => {
  it('all 26+ agents of a project are searchable and selectable from the inspector', async () => {
    const { h, repo } = setup();
    await editField(h, 'w', 'agent');
    expect(h.a.mode.kind).toBe('agents');
    const names = h.a.mode.picker.rows().filter((r: any) => r.kind === 'agent').map((r: any) => r.entry.native ?? r.entry.name);
    expect(names).toEqual(expect.arrayContaining(['lead', 'helper', 'team_01', 'team_14', 'native-1', 'native-12', 'claude', 'codex', 'agy']));
    expect(names.length).toBeGreaterThanOrEqual(2 + 14 + 12 + 3);
    await type(h, 'team_13');
    await h.key(named('enter'));
    expect(h.a.doc.node('w').agent).toBe('team_13');
    expect(h.a.doc.json.agents.team_13).toBeUndefined(); // the library's, not copied
    await editField(h, 'w', 'agent');
    await type(h, 'native-12');
    await h.key(named('enter'));
    expect(h.a.doc.agentOf('w')).toMatchObject({ provider: 'claude', native: 'native-12' });
    expect(h.a.doc.validate().ok).toBe(true);
    expect(fs.readdirSync(path.join(repo, '.rex-wf', 'agents'))).toHaveLength(14); // picking writes no file
    await h.key(named('esc'));
    await h.key(ch('u'));
    await h.key(ch('u'));
    expect(h.a.doc.node('w').agent).toBe('lead');
  });

  it('structured settings stay on the node; the provider decides which there are; unset, the definition shows through', async () => {
    const { h } = setup();
    const keys = () => inspectorFields(h.a.doc.node('w'), h.a.doc.agentOf('w')).map((f) => f.key);
    expect(keys()).toEqual(expect.arrayContaining(['agent.provider', 'agent.native', 'agent.model', 'agent.effort', 'agent.instructions', 'prompt', 'workspace', 'session', 'agent.save']));
    await editField(h, 'w', 'agent.model');
    expect(h.a.mode).toMatchObject({ kind: 'input', buf: 'opus' });
    h.a.mode.buf = 'sonnet';
    await h.key(named('enter'));
    expect(h.a.doc.node('w').agent).toEqual({ use: 'lead', model: 'sonnet' });
    expect(h.a.doc.json.agents.lead.model).toBe('opus');
    expect(h.dump()).toContain('sonnet  (this node)');
    await editField(h, 'w', 'agent.effort');
    expect(h.a.mode.items.map((i: any) => i.label)).toEqual(['low', 'medium', 'high', 'xhigh', 'max', '(as the agent defines it)']);
    await h.key(ch('5'));
    await editField(h, 'w', 'agent.instructions');
    await type(h, 'Be brief.\\nBe kind.');
    await h.key(named('enter'));
    expect(h.a.doc.node('w').agent).toEqual({ use: 'lead', model: 'sonnet', effort: 'max', instructions: 'Be brief.\nBe kind.' });
    expect(h.a.doc.validate().ok).toBe(true);
    // Another provider: its own settings only, the role kept.
    await editField(h, 'w', 'agent.provider');
    await h.key(ch('3')); // codex
    expect(h.a.doc.agentOf('w')).toMatchObject({ provider: 'codex', instructions: 'Be brief.\nBe kind.' });
    expect(h.a.doc.agentOf('w')!.model).toBeUndefined();
    expect(keys()).not.toContain('agent.effort');
    expect(h.a.doc.validate().ok).toBe(true);
    await h.key(named('esc'));
    await h.key(ch('u'));
    await editField(h, 'w', 'agent.model');
    h.a.mode.buf = '';
    await h.key(named('enter'));
    expect(h.a.doc.agentOf('w')!.model).toBe('opus');
  });

  it('save as reusable writes the node\'s effective agent and points the node at it; reopening shows every field', async () => {
    const { h, repo } = setup();
    h.a.doc.json.agents.lead = { ...FULL };
    h.a.doc.setAgentSetting('w', 'model', 'sonnet');
    await editField(h, 'w', 'agent.save');
    expect(h.a.mode.kind).toBe('agentForm');
    expect(h.a.mode.form.name).toBe('lead');
    for (let i = 0; i < 4; i++) await h.key(named('backspace'));
    await type(h, 'strict');
    while (h.a.mode.form?.current !== 'save') await h.key(named('down'));
    await h.key(named('enter'));
    expect(h.a.mode.kind).toBe('inspect');
    expect(h.a.doc.node('w').agent).toBe('strict');
    expect(readProjectAgent(repo, 'strict')).toEqual({ ...FULL, model: 'sonnet' });
    expect(h.a.doc.agentOf('w')).toMatchObject({ ...FULL, model: 'sonnet' });
    // Again, now as an edit of the library agent itself.
    await editField(h, 'w', 'agent.save');
    expect(h.a.mode.form.def).toEqual({ ...FULL, model: 'sonnet' });
    while (h.a.mode.form?.current !== 'save') await h.key(named('down'));
    await h.key(named('enter'));
    expect(h.a.mode.kind).toBe('inspect');
    expect(readProjectAgent(repo, 'strict')).toEqual({ ...FULL, model: 'sonnet' });
  });

  it('a library name another node\'s workflow agent holds is refused in the form, with nothing written', async () => {
    const { h, repo } = setup();
    const id = h.a.doc.addNode('agent', { x: 0, y: 0 });
    h.a.doc.useAgent(id, 'helper');
    h.a.rebuild();
    await editField(h, 'w', 'agent.save');
    h.a.mode.form.name = 'helper';
    while (h.a.mode.form.current !== 'save') await h.key(named('down'));
    await h.key(named('enter'));
    expect(h.a.mode.kind).toBe('agentForm');
    expect(h.dump()).toContain('its own "helper"');
    expect(readProjectAgent(repo, 'helper')).toBeNull();
  });

  it('dropping a Custom Agent asks which one; + Create makes, saves and uses it', async () => {
    const { h, repo } = setup();
    h.drag(toolCell(h, 'custom'), h.edgeCell('w.done->done'));
    expect(h.a.mode.kind).toBe('agents');
    await type(h, 'poet');
    await h.key(named('enter')); // nothing matches: + Create custom agent…
    expect(h.a.mode.kind).toBe('agentForm');
    expect(h.a.mode.form.name).toBe('poet');
    while (h.a.mode.form?.current !== 'instructions') await h.key(named('down'));
    await type(h, 'Rhyme.');
    await h.key(named('down'));
    await h.key(named('enter'));
    expect(h.a.mode.kind).toBe('normal');
    expect(readProjectAgent(repo, 'poet')).toEqual({ provider: 'claude', effort: 'high', instructions: 'Rhyme.' });
    expect(h.a.doc.node('agent_1').agent).toBe('poet');
    expect(h.a.doc.validate().ok).toBe(true);
  });

  it('an Existing Agent is an attach node: it asks for its slot, and has no launch settings', async () => {
    const { h } = setup();
    h.drag(toolCell(h, 'existing'), h.edgeCell('w.done->done'));
    await new Promise((r) => setImmediate(r));
    expect(h.a.mode).toMatchObject({ kind: 'input' });
    h.a.mode.buf = 'my_claude';
    await h.key(named('enter'));
    expect(h.a.doc.node('agent_1')).toMatchObject({ target: 'attach', slot: 'my_claude' });
    const keys = inspectorFields(h.a.doc.node('agent_1'), h.a.doc.agentOf('agent_1')).map((f) => f.key);
    expect(keys).toContain('slot');
    for (const k of ['agent.native', 'agent.model', 'agent.effort', 'workspace', 'session']) expect(keys).not.toContain(k);
    expect(h.a.doc.validate().ok).toBe(true);
    // Turning a spawned node into an attached one takes its launch settings along, in one step.
    h.a.doc.setAgentSetting('w', 'model', 'sonnet');
    h.a.doc.setNodeField('w', 'workspace', 'scratch');
    h.a.doc.setNodeField('w', 'target', 'attach');
    expect(h.a.doc.node('w')).toMatchObject({ agent: 'lead', target: 'attach' });
    expect(h.a.doc.validate().ok).toBe(true);
  });

  it('every inspector field can be reached in a 24-row pane', async () => {
    const { h } = setup();
    h.a.scr.resize(110, 24);
    h.a.view.selected = 'w';
    await h.key(ch('e'));
    const fields = inspectorFields(h.a.doc.node('w'), h.a.doc.agentOf('w'));
    for (let i = 0; i < fields.length; i++) {
      expect(h.dump()).toContain(` ${fields[h.a.mode.field]!.label}`);
      await h.key(named('down'));
    }
    for (let i = 0; i < fields.length - 1; i++) await h.key(named('down'));
    const last = fields.at(-1)!;
    const L = h.a.layout().inspector;
    const row = h.dump().split('\n').findIndex((l) => l.includes(` ${last.label}`));
    expect(h.a.hitAt(L.x + 4, row)).toEqual({ kind: 'inspectorRow', field: fields.length - 1 });
  });
});
