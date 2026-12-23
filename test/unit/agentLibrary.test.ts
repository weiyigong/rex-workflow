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
  const h = editorHarness(file, { repo, cols: 140, rows: 45, toolbox: true });
  apps.push(h);
  return { repo, file, h };
}
const type = async (h: Harness, s: string) => {
  for (const c of s) await h.key(ch(c));
};
const keys = (h: Harness): string[] => h.a.form.view.model.rows().flatMap((r: any) => r.items.flatMap((i: any) => i.key ?? []));
const draftAgent = (h: Harness) => h.a.form.view.model.draft.agentOf('w');
/** Save the agent form that is open. */
const save = async (h: Harness) => {
  while (h.a.mode.form.current !== 'save') await h.key(named('down'));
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
  it('all 26+ agents of a project are searchable and selectable from the form', async () => {
    const { h, repo } = setup();
    h.a.openForm('w');
    await h.use('agent');
    expect(h.a.mode.kind).toBe('agents');
    const names = h.a.mode.picker.rows().filter((r: any) => r.kind === 'agent').map((r: any) => r.entry.native ?? r.entry.name);
    expect(names).toEqual(expect.arrayContaining(['lead', 'helper', 'team_01', 'team_14', 'native-1', 'native-12', 'claude', 'codex', 'agy']));
    expect(names.length).toBeGreaterThanOrEqual(2 + 14 + 12 + 3);
    await type(h, 'team_13');
    await h.key(named('enter'));
    expect(h.a.mode.kind).toBe('form');
    expect(h.a.doc.node('w').agent).toBe('lead'); // not before Apply
    expect(h.dump()).toContain('from the project library');
    await h.use('apply');
    expect(h.a.doc.node('w').agent).toBe('team_13');
    expect(h.a.doc.json.agents.team_13).toBeUndefined(); // the library's, not copied
    h.a.openForm('w');
    await h.use('agent');
    await type(h, 'native-12');
    await h.key(named('enter'));
    await h.use('apply');
    expect(h.a.doc.agentOf('w')).toMatchObject({ provider: 'claude', native: 'native-12' });
    expect(h.a.doc.validate().ok).toBe(true);
    expect(fs.readdirSync(path.join(repo, '.rex-wf', 'agents'))).toHaveLength(14); // picking writes no file
    await h.key(ch('u'));
    await h.key(ch('u'));
    expect(h.a.doc.node('w').agent).toBe('lead');
  });

  it('settings stay on the step, marked, with a way back; the provider decides which there are', async () => {
    const { h } = setup();
    const before = h.a.doc.text();
    h.a.openForm('w');
    expect(keys(h)).toEqual(expect.arrayContaining(['provider', 'native', 'model', 'effort', 'mode', 'prompt', 'sec:role', 'sec:place', 'saveAgent']));
    await h.fill('model', 'sonnet');
    h.click(h.textCell('○ max'));
    expect(h.a.form.view.model.draft.node('w').agent).toEqual({ use: 'lead', model: 'sonnet', effort: 'max' });
    expect(h.a.form.view.model.draft.json.agents.lead.model).toBe('opus');
    expect(h.dump()).toMatch(/Model +sonnet .*overridden \[ Reset \]/);
    expect(h.dump()).toMatch(/Permissions .*inherited/);
    await h.use('sec:role');
    h.a.form.view.focus = 'instructions';
    h.a.onPaste('Be brief.\nBe kind.');
    await h.key(named('tab'));
    expect(h.a.form.view.model.draft.node('w').agent).toEqual({ use: 'lead', model: 'sonnet', effort: 'max', instructions: 'Be brief.\nBe kind.' });
    // Another provider: its own settings only, the role kept. Back again: what it had.
    h.click(h.textCell('○ Codex'));
    expect(draftAgent(h)).toMatchObject({ provider: 'codex', instructions: 'Be brief.\nBe kind.' });
    expect(draftAgent(h).model).toBeUndefined();
    expect(h.dump()).toMatch(/Effort +set in the codex profile/);
    h.click(h.textCell('○ Claude'));
    expect(h.a.form.view.model.draft.node('w').agent).toEqual({ use: 'lead', model: 'sonnet', effort: 'max', instructions: 'Be brief.\nBe kind.' });
    await h.use('reset:model');
    expect(draftAgent(h).model).toBe('opus');
    await h.use('apply');
    expect(h.a.doc.validate().ok).toBe(true);
    expect(h.a.doc.node('w').agent).toEqual({ use: 'lead', effort: 'max', instructions: 'Be brief.\nBe kind.' });
    await h.key(ch('u'));
    expect(h.a.doc.text()).toBe(before);
  });

  it('manual permissions and tool limits survive or stop a change of provider', async () => {
    const { h } = setup();
    h.a.doc.setAgentSetting('w', 'mode', 'manual');
    h.a.openForm('w');
    h.click(h.textCell('○ Agy'));
    expect(draftAgent(h)).toMatchObject({ provider: 'agy', mode: 'manual' });
    await h.esc();
    await h.esc();
    h.a.doc.json.agents.lead = { ...FULL };
    h.a.openForm('w');
    h.click(h.textCell('○ Codex'));
    expect(draftAgent(h).provider).toBe('claude');
    expect(h.dump().replace(/[\s│]+/g, ' ')).toContain('codex cannot enforce its tools/disallowed_tools');
  });

  it('save as reusable writes the effective agent under a new name; duplicating keeps the step\'s own settings; only an explicit edit changes a library file', async () => {
    const { h, repo } = setup();
    h.a.doc.json.agents.lead = { ...FULL };
    h.a.doc.setAgentSetting('w', 'model', 'sonnet');
    h.a.openForm('w');
    await h.use('saveAgent');
    expect(h.a.mode.form.name).toBe('lead');
    for (let i = 0; i < 4; i++) await h.key(named('backspace'));
    await type(h, 'strict');
    await save(h);
    expect(h.a.mode.kind).toBe('form');
    expect(readProjectAgent(repo, 'strict')).toEqual({ ...FULL, model: 'sonnet' });
    expect(h.a.form.view.model.draft.node('w').agent).toBe('strict');
    await h.use('apply');
    expect(h.a.doc.node('w').agent).toBe('strict');
    expect(h.a.doc.agentOf('w')).toMatchObject({ ...FULL, model: 'sonnet' });

    // An override on the step, applied: the library file stays as it was.
    h.a.openForm('w');
    await h.fill('model', 'haiku');
    await h.use('apply');
    expect(readProjectAgent(repo, 'strict')).toEqual({ ...FULL, model: 'sonnet' });
    // Saving that under the library's own name is refused, too.
    h.a.openForm('w');
    await h.use('saveAgent');
    expect(h.a.mode.form.name).toBe('w_agent');
    h.a.mode.form.name = 'strict';
    await save(h);
    expect(h.dump()).toContain('strict.json already exists');
    await h.esc();

    await h.use('copyAgent');
    expect(h.a.mode.form.name).toBe('strict_copy');
    await save(h);
    expect(readProjectAgent(repo, 'strict_copy')).toEqual({ ...FULL, model: 'sonnet' });
    expect(h.a.form.view.model.draft.node('w').agent).toEqual({ use: 'strict_copy', model: 'haiku' });

    await h.use('editAgent');
    expect(h.dump()).toContain('Edit strict_copy for every step that uses it');
    h.a.mode.form.def = { ...h.a.mode.form.def, native: 'other' };
    await save(h);
    expect(readProjectAgent(repo, 'strict_copy')).toEqual({ ...FULL, model: 'sonnet', native: 'other' });
    expect(readProjectAgent(repo, 'strict')).toEqual({ ...FULL, model: 'sonnet' });
    expect(draftAgent(h)).toMatchObject({ native: 'other', model: 'haiku' });
  });

  it('a library name another node\'s workflow agent holds is refused in the form, with nothing written', async () => {
    const { h, repo } = setup();
    const id = h.a.doc.addNode('agent', { x: 0, y: 0 });
    h.a.doc.useAgent(id, 'helper');
    h.a.rebuild();
    h.a.openForm('w');
    await h.use('saveAgent');
    h.a.mode.form.name = 'helper';
    await save(h);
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
    expect(h.a.form.view.model.runIn).toBe('pane');
    for (const k of ['native', 'model', 'effort', 'mode', 'sec:place']) expect(keys(h)).not.toContain(k);
    await h.fill('slot', 'my_claude');
    await h.use('apply');
    expect(h.a.doc.node('agent_1')).toMatchObject({ target: 'attach', slot: 'my_claude' });
    expect(h.a.doc.validate().ok).toBe(true);
    // Turning a spawned node into an attached one takes its launch settings along, in one step.
    h.a.doc.setAgentSetting('w', 'model', 'sonnet');
    h.a.doc.setNodeField('w', 'workspace', 'scratch');
    h.a.doc.setNodeField('w', 'target', 'attach');
    expect(h.a.doc.node('w')).toMatchObject({ agent: 'lead', target: 'attach' });
    expect(h.a.doc.validate().ok).toBe(true);
  });

  it('every control of the form can be reached in a 24-row pane, by Tab and by the wheel', async () => {
    const { h } = setup();
    h.a.scr.resize(80, 24);
    h.a.openForm('w');
    for (const s of ['role', 'outs', 'place', 'more']) await h.use(`sec:${s}`);
    const v = h.a.form.view;
    v.focus = v.stops()[0].item.key;
    v.follow = true;
    const seen = new Set<string>();
    for (let i = v.stops().length; i > 0; i--) {
      h.a.render();
      const c = v.layout().placed.find((p: any) => p.item.key === v.focus);
      if (c) expect(c.y >= v.scroll && c.y < v.scroll + v.body.h, v.focus).toBe(true);
      seen.add(v.focus);
      await h.key(named('tab'));
    }
    expect([...seen].sort()).toEqual(v.stops().map((s: any) => s.item.key).sort());
    for (let i = 0; i < 40; i++) h.wheel({ x: 40, y: 3 }, 1);
    h.a.render();
    expect(h.dump()).toContain('Title');
  });
});
