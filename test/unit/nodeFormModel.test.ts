/**
 * UX.2: the forms' model, without any drawing. What each control changes in the document, that a form
 * edits a copy until it is applied, and that one apply is one undo step.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { type RawWorkflow, WorkflowDoc, mergeWorkflow } from '../../src/canvas/editor.ts';
import { EdgeFormModel, type FormModel, type FormRow, type Item, NodeFormModel, type NodeFormOptions } from '../../src/canvas/nodeFormModel.ts';
import type { PaneInfo } from '../../src/engine/panes.ts';
import { opts, savedFile, tmpFile } from './helpers/editorHarness.ts';

const LIMITED = { provider: 'claude', tools: ['Read'] };
/** start → plan → code → test → ok → done; code can also ask for changes (back to plan). */
const WF = {
  version: 1,
  name: 'mine',
  agents: { lead: { provider: 'claude', model: 'opus', effort: 'high', instructions: 'Lead.' }, cx: { provider: 'codex' }, limited: LIMITED },
  nodes: [
    { id: 'start', type: 'start' },
    { id: 'plan', type: 'agent', agent: 'lead', prompt: 'Plan {{run.input}}' },
    { id: 'code', type: 'agent', agent: { use: 'lead', effort: 'max' }, prompt: 'Do {{nodes.plan.path}}', verdicts: ['done', 'changes'] },
    { id: 'test', type: 'shell', cmd: 'npm test' },
    { id: 'ok', type: 'gate' },
    { id: 'done', type: 'end' },
  ],
  edges: [
    { from: 'start.out', to: 'plan' },
    { from: 'plan.done', to: 'code' },
    { from: 'code.done', to: 'test' },
    { from: 'code.changes', to: 'plan', loop: true, max_traversals: 3 },
    { from: 'test.ok', to: 'ok' },
    { from: 'ok.approved', to: 'done' },
    { from: 'ok.rejected', to: 'code', loop: true, max_traversals: 2 },
  ],
};
const load = (wf: object = WF) => WorkflowDoc.load(savedFile(wf), { ...opts });
const form = (doc: WorkflowDoc, id: string, o: Partial<NodeFormOptions> = {}) => new NodeFormModel(doc, id, { natives: () => [], ...o });
const items = (m: FormModel): Item[] => m.rows().flatMap((r) => r.items);
const keys = (m: FormModel): string[] => items(m).flatMap((i) => ('key' in i ? [i.key] : []));
const item = (m: FormModel, key: string): any => {
  const i = items(m).find((x) => 'key' in x && x.key === key);
  if (!i) throw new Error(`no ${key} in ${keys(m).join(' ')}`);
  return i;
};
const rowOf = (m: FormModel, key: string): FormRow => m.rows().find((r) => r.items.some((i) => 'key' in i && i.key === key))!;
const words = (r: FormRow): string => r.items.map((i) => ('text' in i ? i.text : 'label' in i ? i.label : '')).join(' ');
const edges = (doc: WorkflowDoc): string[] => doc.json.edges.map((e) => `${e.from}->${e.to}`);
const errors = (doc: WorkflowDoc) => doc.validate().diagnostics.filter((d) => d.level === 'error').map((d) => d.message);
const pane = (block_id: string, label: string, provider: string | null): PaneInfo => ({ block_id, label, provider, session_id: 's1', session_label: 'work', state: 'idle', fg: provider }) as unknown as PaneInfo;

describe('a form edits a copy', () => {
  it('nothing reaches the document before apply; apply is one undo step, whatever was changed', () => {
    const doc = load();
    const before = doc.text();
    const m = form(doc, 'code');
    m.type('id', 'coder');
    m.settle();
    m.type('model', 'sonnet');
    m.set('run_in', 'new');
    m.press('add:out');
    m.type('name:outcome_1', 'blocked_by_user');
    m.settle();
    m.set('new:blocked_by_user', 'ok');
    m.set('ex:coder.changes->plan', 'test');
    expect(doc.text()).toBe(before);
    expect(m.dirty).toBe(true);
    expect(m.apply(doc)).toBeNull();
    expect(doc.node('coder')).toMatchObject({ agent: { use: 'lead', effort: 'max', model: 'sonnet' }, verdicts: ['done', 'changes', 'blocked_by_user'] });
    expect(edges(doc)).toEqual(expect.arrayContaining(['plan.done->coder', 'coder.blocked_by_user->ok', 'ok.rejected->coder']));
    expect(doc.edge('coder.changes->plan')).toMatchObject({ on_exhausted: 'test' });
    expect(errors(doc)).toEqual([]);
    expect(doc.undo()).toBe(true);
    expect(doc.text()).toBe(before);
    expect(doc.canUndo).toBe(false);
  });

  it('an unchanged form is no edit, and neither is a change taken back', () => {
    const doc = load();
    for (const n of WF.nodes) {
      const m = form(doc, n.id);
      for (const k of ['role', 'outs', 'place', 'more']) if (keys(m).includes(`sec:${k}`)) m.press(`sec:${k}`);
      expect(m.dirty, n.id).toBe(false);
      expect(m.apply(doc)).toBeNull();
    }
    const m = form(doc, 'plan');
    m.set('mode', 'manual');
    expect(m.dirty).toBe(true);
    m.press('reset:mode');
    expect(m.apply(doc)).toBeNull();
    expect(doc.canUndo).toBe(false);
  });

  it('text that cannot stand is kept as typed, marked, and holds the form back', () => {
    const doc = load();
    const m = form(doc, 'code');
    m.press('sec:outs');
    for (const [key, bad, why] of [
      ['id', 'Not An Id', /lower-case letters/],
      ['id', 'plan', /exists|already/],
      ['max:code.changes->plan', '0', /whole number/],
      ['name:changes', 'done', /done/],
    ] as const) {
      const was = item(m, key).value;
      m.type(key, bad);
      expect(rowOf(m, key).problem, `${key}=${bad}`).toMatchObject({ level: 'error', text: expect.stringMatching(why) });
      expect(item(m, key).value).toBe(bad);
      expect(m.apply(doc)).toBe('fix what is marked first');
      expect(m.stuck).toBe(key);
      m.type(key, was);
      expect(rowOf(m, key).problem).toBeUndefined();
    }
    expect(m.apply(doc)).toBeNull();
    expect(doc.canUndo).toBe(false);
  });

  it('an edit of the file meanwhile is kept; the same thing changed twice asks once more', () => {
    const doc = load();
    const m = form(doc, 'plan');
    m.type('prompt', 'Mine');
    doc.setNodeField('test', 'cmd', 'make');
    expect(m.apply(doc)).toBeNull();
    expect(doc.node('plan')!.prompt).toBe('Mine');
    expect(doc.node('test')!.cmd).toBe('make');
    const again = form(doc, 'plan');
    again.type('prompt', 'Mine 2');
    doc.setNodeField('plan', 'prompt', 'Theirs');
    expect(again.apply(doc)).toMatch(/changed in the file too: Apply again/);
    expect(doc.node('plan')!.prompt).toBe('Theirs');
    expect(again.apply(doc)).toBeNull();
    expect(doc.node('plan')!.prompt).toBe('Mine 2');
  });
});

describe('the agent of a step', () => {
  it('essentials first; the rest is behind four headings that say what is in them', () => {
    const m = form(load(), 'code');
    expect(keys(m)).toEqual([
      'id', 'run_in', 'agent', 'saveAgent', 'provider', 'native', 'pick:native', 'model', 'pick:model', 'effort', 'reset:effort', 'mode',
      'prompt', 'var:prompt', 'preview:prompt', 'sec:role', 'sec:outs', 'sec:place', 'sec:more',
    ]);
    expect(item(m, 'sec:role').summary).toBe('Lead.');
    expect(item(m, 'sec:outs').summary).toBe('done → test · changes → plan');
    m.press('sec:place');
    expect(keys(m)).toEqual(expect.arrayContaining(['workspace', 'talk']));
    m.press('sec:place');
    expect(keys(m)).not.toContain('workspace');
  });

  it('inherited and overridden: a setting is the step\'s own until Reset, and the shared agent never changes', () => {
    const doc = load();
    const m = form(doc, 'code');
    expect(words(rowOf(m, 'model'))).toContain('inherited');
    expect(words(rowOf(m, 'effort'))).toContain('overridden');
    m.press('reset:effort');
    expect(item(m, 'effort').value).toBe('high');
    m.set('pick:model', 'haiku');
    m.set('mode', 'manual');
    m.type('instructions', 'Only code.');
    m.settle();
    expect(m.draft.node('code')!.agent).toEqual({ use: 'lead', model: 'haiku', mode: 'manual', instructions: 'Only code.' });
    for (const k of ['model', 'mode', 'instructions']) m.press(`reset:${k}`);
    expect(m.draft.node('code')!.agent).toBe('lead');
    m.apply(doc);
    expect(doc.json.agents).toEqual(WF.agents);
  });

  it('a library file is never written by a form', () => {
    const file = tmpFile();
    const lib = path.join(path.dirname(path.dirname(file)), 'agents');
    fs.mkdirSync(lib, { recursive: true });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const saved = JSON.stringify({ provider: 'claude', model: 'opus' });
    fs.writeFileSync(path.join(lib, 'writer.json'), saved);
    const { agents: _, ...rest } = WF;
    fs.writeFileSync(file, JSON.stringify({ ...rest, nodes: WF.nodes.map((n) => (n.type === 'agent' ? { ...n, agent: 'writer' } : n)) }));
    const doc = WorkflowDoc.load(file, { ...opts, repoAgents: { writer: { provider: 'claude', model: 'opus' } } as never });
    const m = form(doc, 'plan');
    expect(words(rowOf(m, 'agent'))).toContain('from the project library');
    expect(keys(m)).toEqual(expect.arrayContaining(['copyAgent', 'editAgent']));
    m.type('model', 'haiku');
    m.set('provider', 'codex');
    m.set('provider', 'claude');
    m.apply(doc);
    doc.save();
    expect(doc.agentOf('plan')).toMatchObject({ provider: 'claude', model: 'haiku' });
    expect(doc.agentOf('code')).toMatchObject({ model: 'opus' });
    expect(fs.readFileSync(path.join(lib, 'writer.json'), 'utf8')).toBe(saved);
    expect(fs.readdirSync(lib)).toEqual(['writer.json']);
  });

  it('another provider keeps the role and asking for permission, and gives each provider its settings back', () => {
    const m = form(load(), 'code');
    m.set('mode', 'manual');
    m.set('provider', 'codex');
    expect(m.draft.agentOf('code')).toMatchObject({ provider: 'codex', mode: 'manual', instructions: 'Lead.' });
    expect(m.draft.agentOf('code')!.model).toBeUndefined();
    // Codex takes its effort from its profile: shown, not chosen.
    expect(keys(m)).not.toContain('effort');
    expect(words(m.rows().find((r) => r.label === 'Effort')!)).toMatch(/set in the codex profile/);
    m.set('provider', 'claude');
    expect(m.draft.node('code')!.agent).toEqual({ use: 'lead', effort: 'max', mode: 'manual' });
  });

  it('a provider that cannot enforce the tool limits is refused beside the pills', () => {
    const doc = load({ ...WF, nodes: WF.nodes.map((n) => (n.id === 'code' ? { ...n, agent: 'limited' } : n)) });
    const m = form(doc, 'code');
    for (const p of ['codex', 'agy']) {
      m.set('provider', p);
      expect(rowOf(m, 'provider').problem).toEqual({ text: `${p} cannot enforce its tools: only claude can`, level: 'error' });
      expect(item(m, 'provider').value).toBe('claude');
    }
    expect(m.dirty).toBe(false);
    m.set('mode', 'manual'); // the next change clears it
    expect(rowOf(m, 'provider').problem).toBeUndefined();
  });
});

describe('where a step runs', () => {
  const PANES = [pane('b-cl', 'Claude', 'claude'), pane('b-cx', 'My Codex', 'codex')];

  it('an existing pane: only what can be set there, and the pane gives the provider and the slot, never its id', () => {
    const doc = load();
    const m = form(doc, 'code');
    m.set('run_in', 'pane');
    expect(m.panes).toBeNull();
    expect(words(m.rows().find((r) => r.label === 'Open panes')!)).toContain('looking for');
    m.panes = PANES;
    const all = keys(m);
    for (const k of ['native', 'model', 'mode', 'sec:place']) expect(all).not.toContain(k);
    expect(all).toEqual(expect.arrayContaining(['pane:b-cl', 'pane:b-cx', 'panes', 'slot', 'provider', 'prompt']));
    m.press('pane:b-cx');
    expect(item(m, 'pane:b-cx').value).toBe(true);
    expect(m.picked).toEqual({ block: 'b-cx', slot: 'my_codex' });
    expect(m.draft.node('code')).toMatchObject({ target: 'attach', slot: 'my_codex' });
    expect(m.draft.agentOf('code')).toMatchObject({ provider: 'codex', instructions: 'Lead.' });
    m.apply(doc);
    expect(doc.text()).not.toContain('b-cx');
    expect(errors(doc)).toEqual([]);
  });

  it('a slot of another provider is refused as typed, and numbered when a pane brings it', () => {
    const doc = load({ ...WF, nodes: WF.nodes.map((n) => (n.id === 'plan' ? { ...n, target: 'attach', slot: 'my_codex' } : n)) });
    const m = form(doc, 'code');
    m.panes = PANES;
    m.set('run_in', 'pane');
    m.press('pane:b-cx');
    expect(m.draft.node('code')!.slot).toBe('my_codex_2');
    m.type('slot', 'my_codex');
    expect(rowOf(m, 'slot').problem!.text).toMatch(/slot "my_codex" is plan's \(claude\): choose another name/);
    expect(m.apply(doc)).toBe('fix what is marked first');
  });

  it('coming back to a new pane brings back the workspace, the conversation and the agent', () => {
    const doc = load({ ...WF, nodes: WF.nodes.map((n) => (n.id === 'code' ? { ...n, workspace: 'scratch', at: 'base', session: 'fork:plan' } : n)) });
    const m = form(doc, 'code');
    const was = structuredClone(m.draft.node('code'));
    m.panes = PANES;
    m.set('run_in', 'pane');
    m.press('pane:b-cx');
    expect(m.draft.node('code')).not.toHaveProperty('workspace');
    m.set('run_in', 'new');
    expect(m.draft.node('code')).toEqual(was);
    m.set('run_in', 'reuse');
    m.set('run_in', 'new');
    expect(m.draft.node('code')).toEqual(was);
    expect(m.apply(doc)).toBeNull();
    expect(doc.canUndo).toBe(false);
  });

  it('reusing an earlier step picks the step itself, from those that can be reused', () => {
    const doc = load();
    const m = form(doc, 'code');
    m.set('run_in', 'reuse');
    expect(m.runIn).toBe('reuse');
    expect(m.draft.node('code')!.session).toBe('reuse:plan');
    expect(item(m, 'session').value).toBe('plan');
    expect(m.choices('session')!.list.map((c) => c.value)).toEqual(['plan']);
    for (const k of ['provider', 'model', 'effort', 'mode', 'agent', 'sec:place']) expect(keys(m)).not.toContain(k);
    expect(m.apply(doc)).toBeNull();
    expect(errors(doc)).toEqual([]);
    // The first step has none before it.
    const first = form(doc, 'plan');
    first.set('run_in', 'reuse');
    expect(first.runIn).toBe('new');
    expect(rowOf(first, 'run_in').problem!.text).toMatch(/no earlier/);
  });
});

describe('outcomes and routing', () => {
  it('a verdict is a row: its name, where it goes, exclusive, and the loop it makes; no JSON', () => {
    const doc = load();
    const m = form(doc, 'code');
    m.press('sec:outs');
    m.set('only:changes', 'on');
    expect(m.draft.node('code')!.verdicts).toEqual({ done: {}, changes: { exclusive: true } });
    m.type('name:changes', 'needs_work');
    m.settle();
    expect(m.draft.edge('code.needs_work->plan')).toMatchObject({ loop: true, max_traversals: 3 });
    m.type('max:code.needs_work->plan', '7');
    m.settle();
    expect(m.choices('ex:code.needs_work->plan')!.list.map((c) => c.value)).toEqual(expect.arrayContaining(['', 'test', 'ok', 'done']));
    m.set('ex:code.needs_work->plan', 'ok');
    m.set('to:code.done->test', 'ok');
    m.set('new:error', 'done');
    m.apply(doc);
    expect(doc.edge('code.needs_work->plan')).toMatchObject({ loop: true, max_traversals: 7, on_exhausted: 'ok' });
    expect(edges(doc)).toEqual(expect.arrayContaining(['code.done->ok', 'code.error->done']));
    expect(edges(doc)).not.toContain('code.done->test');
    expect(doc.undo()).toBe(true);
    expect(doc.canUndo).toBe(false);
  });

  it('sending an output back makes a bounded loop, forward again an ordinary line; nowhere takes it away', () => {
    const m = form(load(), 'test');
    m.set('to:test.ok->ok', 'plan');
    expect(m.draft.edge('test.ok->plan')).toMatchObject({ loop: true, max_traversals: 3 });
    expect(item(m, 'max:test.ok->plan').value).toBe('3');
    m.set('to:test.ok->plan', 'ok');
    expect(m.draft.edge('test.ok->ok')).toEqual({ from: 'test.ok', to: 'ok' });
    m.set('to:test.ok->ok', '');
    expect(m.draft.edge('test.ok->ok')).toBeUndefined();
    expect(rowOf(m, 'new:ok').problem!.text).toMatch(/not connected/);
  });

  it('one output to several steps', () => {
    const m = form(load(), 'test');
    m.set('also:ok', 'done');
    expect(edges(m.draft)).toEqual(expect.arrayContaining(['test.ok->ok', 'test.ok->done']));
  });

  it('dropping an outcome takes its lines along', () => {
    const m = form(load(), 'code');
    m.press('sec:outs');
    m.press('drop:changes');
    expect(m.draft.node('code')!.verdicts).toEqual(['done']);
    expect(edges(m.draft).some((e) => e.startsWith('code.changes'))).toBe(false);
  });

  it('gate choices: what they are called, where they go, whether a note is wanted, their key', () => {
    const doc = load();
    const m = form(doc, 'ok');
    m.type('label:approved', 'Ship it');
    m.settle();
    m.set('note:rejected', 'required');
    m.set('confirm:approved', 'on');
    m.type('key:rejected', 'n');
    m.settle();
    m.press('add:out');
    m.type('label:choice_1', 'Start over');
    m.settle(); // the port takes its name from what the choice is called
    m.set('new:start_over', 'plan');
    expect(m.apply(doc)).toBeNull();
    expect(doc.node('ok')!.choices).toMatchObject([
      { id: 'approved', label: 'Ship it', confirm: true },
      { id: 'rejected', note: 'required', key: 'n' },
      { id: 'start_over', label: 'Start over' },
    ]);
    expect(doc.edge('ok.start_over->plan')).toMatchObject({ loop: true, max_traversals: 3 });
    expect(errors(doc)).toEqual([]);
    doc.undo();
    expect(doc.node('ok')!.choices).toBeUndefined();
    expect(doc.canUndo).toBe(false);
  });

  it('what a gate shows is picked, not written', () => {
    const m = form(load(), 'ok');
    m.set('diff', 'on');
    m.set('shown:', 'code');
    m.set('part:1', 'diff');
    expect(m.draft.node('ok')!.show).toEqual(['integration_diff', { node: 'code', artifact: 'diff' }]);
    m.press('unshow:1');
    m.set('diff', '');
    expect(m.draft.node('ok')).not.toHaveProperty('show');
  });
});

describe('the other steps', () => {
  it('command, join, report, end and start have their own few fields', () => {
    const doc = load({
      ...WF,
      nodes: [...WF.nodes, { id: 'all', type: 'join' }, { id: 'rep', type: 'report', template: 'R' }],
      edges: [...WF.edges, { from: 'test.fail', to: 'all' }, { from: 'all.out', to: 'rep' }, { from: 'rep.out', to: 'done' }],
    });
    const has = (id: string, ...k: string[]) => expect(keys(form(doc, id)), id).toEqual(expect.arrayContaining(['id', ...k]));
    has('test', 'cmd', 'role', 'cwd', 'to:test.ok->ok', 'to:test.fail->all');
    has('all', 'mode', 'to:all.out->rep');
    has('rep', 'template', 'to:rep.out->done');
    has('done', 'outcome', 'label');
    has('start', 'to:start.out->plan');
    expect(form(doc, 'start').remove).toBeNull();

    const sh = form(doc, 'test');
    sh.set('role', 'test');
    sh.press('sec:more');
    sh.type('timeout_sec', '0');
    expect(rowOf(sh, 'timeout_sec').problem!.text).toMatch(/whole number/);
    sh.type('timeout_sec', '90');
    sh.settle();
    expect(sh.draft.node('test')).toMatchObject({ role: 'test', timeout_sec: 90 });
    const end = form(doc, 'done');
    end.set('outcome', 'failed');
    expect(end.draft.node('done')!.outcome).toBe('failed');
    end.set('outcome', 'completed');
    expect(end.dirty).toBe(false);
    const join = form(doc, 'all');
    join.set('mode', 'dispatched');
    expect(join.choices('dispatcher')!.list.map((c) => c.value)).toEqual(expect.arrayContaining(['code', 'test', 'ok']));
    join.set('dispatcher', 'test');
    expect(join.draft.node('all')).toMatchObject({ mode: 'dispatched', dispatcher: 'test' });
    join.set('mode', 'all');
    expect(join.dirty).toBe(false);
  });

  it('an emptied command is marked, not dropped', () => {
    const m = form(load(), 'test');
    m.type('cmd', '');
    m.settle();
    expect(m.draft.node('test')!.cmd).toBe('');
    expect(rowOf(m, 'cmd').problem).toMatchObject({ level: 'error', text: 'write something here' });
  });

  it('a preview puts what each variable stands for in its place, and says which are nothing', () => {
    const m = form(load(), 'code');
    m.type('prompt', 'Do {{nodes.plan.path}} and {{nodes.nope.output}}');
    m.press('preview:prompt');
    const t = items(m).map((i) => ('text' in i ? i.text : '')).find((x) => x.startsWith('Do '))!;
    expect(t).toMatch(/^Do ‹(?!✗)[^›]+› and ‹✗ \{\{nodes\.nope\.output\}\} is nothing this step can use›$/);
  });
});

describe('the form of a line', () => {
  it('label, where it goes, loop limit and what then; one undo step', () => {
    const doc = load();
    const before = doc.text();
    const m = new EdgeFormModel(doc, 'code.changes->plan');
    expect(keys(m)).toEqual(['to', 'label', 'loop', 'max:code.changes->plan', 'ex:code.changes->plan']);
    m.type('label', 'Try again');
    m.type('max:code.changes->plan', '5');
    m.settle();
    m.set('ex:code.changes->plan', 'done');
    expect(m.apply(doc)).toBeNull();
    expect(doc.edge('code.changes->plan')).toMatchObject({ label: 'Try again', max_traversals: 5, on_exhausted: 'done' });
    doc.undo();
    expect(doc.text()).toBe(before);
  });

  it('follows the line to another step, and leaves the loop behind when it goes forward', () => {
    const doc = load();
    const m = new EdgeFormModel(doc, 'code.changes->plan');
    m.set('to', 'ok');
    expect(m.edge).toBe('code.changes->ok');
    expect(m.draft.edge(m.edge)).toEqual({ from: 'code.changes', to: 'ok' });
    expect(keys(m)).toEqual(['to', 'label', 'loop']);
    m.set('to', 'code');
    expect(m.draft.edge(m.edge)).toMatchObject({ loop: true, max_traversals: 3 });
    expect(m.press('delete')).toEqual({ kind: 'delete' });
  });
});

describe('what the review of the forms found', () => {
  const PANES = [pane('b-cl', 'Claude', 'claude'), pane('b-cx', 'Codex', 'codex')];
  /** WF with other fields in step `id`, and other agents besides its own. */
  const withNode = (id: string, fields: object, agents: object = {}) => ({ ...WF, agents: { ...WF.agents, ...agents }, nodes: WF.nodes.map((n) => (n.id === id ? { ...n, ...fields } : n)) });
  const MANUAL = { use: 'lead', mode: 'manual', model: 'haiku' };

  it('a role written while the step was elsewhere comes along; the launch settings it left still come back', () => {
    for (const away of [['pane'], ['reuse'], ['reuse', 'pane']]) {
      const m = form(load(withNode('code', { agent: MANUAL })), 'code');
      for (const to of away) {
        m.set('run_in', to);
        if (to !== away.at(-1) || away.length === 1) m.type('instructions', 'Only code.');
      }
      m.set('run_in', 'new');
      expect(m.draft.node('code')!.agent, away.join()).toEqual({ ...MANUAL, instructions: 'Only code.' });
    }
    // The role taken back to the shared one goes too.
    const m = form(load(withNode('code', { agent: { ...MANUAL, instructions: 'Mine.' } })), 'code');
    m.set('run_in', 'pane');
    m.press('reset:instructions');
    m.set('run_in', 'new');
    expect(m.draft.node('code')!.agent).toEqual(MANUAL);
  });

  it('another provider or a copy of the agent chosen on an existing pane still asks for permission in a new one', () => {
    const m = form(load(withNode('code', { agent: MANUAL })), 'code');
    m.set('run_in', 'pane');
    m.set('provider', 'codex');
    m.set('run_in', 'new');
    expect(m.draft.agentOf('code')).toMatchObject({ provider: 'codex', mode: 'manual' });
    // An agent picked from the list is taken as it is.
    const as = form(load(withNode('code', { agent: MANUAL })), 'code');
    as.set('run_in', 'pane');
    as.useAgent('cx');
    as.set('run_in', 'new');
    expect(as.draft.node('code')!.agent).toBe('cx');
    // Also when it is the same one again, and with a role written after that.
    const again = form(load(withNode('code', { agent: MANUAL })), 'code');
    again.set('run_in', 'pane');
    again.useAgent('lead');
    again.type('instructions', 'Only code.');
    again.set('run_in', 'new');
    expect(again.draft.node('code')!.agent).toEqual({ use: 'lead', instructions: 'Only code.' });
  });

  it('a picked pane replaces only a default agent: one that was chosen keeps its tool limits and role', () => {
    const first = withNode('code', { agent: 'limited' });
    const m = form(load(first), 'code', { fresh: true });
    m.panes = PANES;
    m.set('run_in', 'pane');
    m.useAgent('limited'); // the same one, but now on purpose
    m.press('pane:b-cx');
    expect(rowOf(m, 'pane:b-cx').problem).toMatchObject({ level: 'error', text: 'codex cannot enforce its tools: only claude can' });
    expect(m.draft.node('code')!.agent).toBe('limited');
    expect(m.picked).toBeNull();
    const lead = form(load(), 'plan', { fresh: true });
    lead.panes = PANES;
    lead.useAgent('lead');
    lead.set('run_in', 'pane');
    lead.press('pane:b-cx');
    expect(lead.draft.agentOf('plan')).toMatchObject({ provider: 'codex', instructions: 'Lead.' });
    // Untouched, it is only a default, also from one pane to the next, and comes back with a new pane.
    const plain = form(load(first), 'code', { fresh: true });
    plain.panes = PANES;
    plain.set('run_in', 'pane');
    plain.press('pane:b-cx');
    expect(plain.draft.agentOf('code')).toEqual({ provider: 'codex' });
    plain.press('pane:b-cl');
    expect(plain.draft.agentOf('code')!.provider).toBe('claude');
    plain.set('run_in', 'new');
    expect(plain.draft.node('code')!.agent).toBe('limited');
  });

  it('a digit is no key for a gate choice: it picks the choice in that place', () => {
    const doc = load();
    const m = form(doc, 'ok');
    for (const k of ['1', '2', '9']) {
      m.type('key:approved', k);
      expect(rowOf(m, 'key:approved').problem).toMatchObject({ level: 'error', text: expect.stringMatching(/by its place/) });
      expect(m.apply(doc)).toBe('fix what is marked first');
    }
    m.type('key:approved', 'a');
    expect(m.apply(doc)).toBeNull();
    expect((doc.node('ok')!.choices as object[])[0]).toMatchObject({ id: 'approved', key: 'a' });
  });

  it('one line sent to two different steps, here and in the file, is asked about, never made two lines', () => {
    const doc = load();
    const m = form(doc, 'plan');
    m.set('to:plan.done->code', 'test');
    doc.route('plan.done->code', 'plan', 'done', 'ok');
    expect(m.apply(doc)).toMatch(/^plan\.done->code changed in the file too: Apply again/);
    expect(edges(doc)).toContain('plan.done->ok');
    expect(m.apply(doc)).toBeNull();
    expect(edges(doc).filter((e) => e.startsWith('plan.done'))).toEqual(['plan.done->test']);

    const wf = (...to: string[]) => ({ ...structuredClone(WF), edges: to.map((x) => ({ from: 'plan.done', to: x })) }) as unknown as RawWorkflow;
    const merged = (base: RawWorkflow, mine: RawWorkflow, theirs: RawWorkflow) => {
      const r = mergeWorkflow(base, mine, theirs);
      return [r.wf.edges.map((e) => e.to).sort(), r.clashes];
    };
    // To the same step, or two lines of one output each sent elsewhere: nothing to ask.
    expect(merged(wf('code'), wf('test'), wf('test'))).toEqual([['test'], []]);
    expect(merged(wf('code', 'test'), wf('ok', 'test'), wf('code', 'done'))).toEqual([['done', 'ok'], []]);
    // Only the line both moved is in question.
    expect(merged(wf('code', 'test'), wf('ok', 'test'), wf('plan', 'done'))).toEqual([['done', 'ok'], ['plan.done->code']]);
    // A second line added beside it is no answer to which one moved.
    expect(merged(wf('code'), wf('test'), wf('ok', 'done'))).toEqual([['test'], ['plan.done->code']]);
  });

  it('a line back over the way out of a used-up loop is a loop too', () => {
    const wf = structuredClone(WF) as { edges: Record<string, unknown>[] };
    // test is reached from code only when the loop to plan is used up.
    wf.edges = wf.edges.filter((e) => e.from !== 'code.done' && e.from !== 'ok.rejected');
    wf.edges.push({ from: 'code.done', to: 'done' }, { from: 'ok.rejected', to: 'done' });
    wf.edges.find((e) => e.from === 'code.changes')!.on_exhausted = 'test';
    const doc = load(wf);
    expect(errors(doc)).toEqual([]);
    const m = form(doc, 'ok');
    expect(m.choices('to:ok.rejected->done')!.list.find((c) => c.value === 'code')!.detail).toMatch(/a loop/);
    m.set('to:ok.rejected->done', 'code');
    expect(m.apply(doc)).toBeNull();
    expect(doc.edge('ok.rejected->code')).toMatchObject({ loop: true, max_traversals: 3 });
    expect(errors(doc)).toEqual([]);
  });

  it('a step without a role has none after it reuses a step or changes provider, whatever that agent has', () => {
    const agents = { bare: { provider: 'claude' }, codex: { provider: 'codex', instructions: 'Review.' } };
    const reuse = form(load(withNode('code', { agent: 'bare' }, agents)), 'code');
    reuse.set('run_in', 'reuse');
    expect(reuse.draft.node('code')!.agent).toEqual({ use: 'lead', instructions: '' });
    const other = form(load(withNode('code', { agent: 'bare' }, agents)), 'code');
    other.set('provider', 'codex');
    expect(other.draft.node('code')!.agent).toEqual({ use: 'codex', instructions: '' });
    // Nothing is written where there is nothing to keep out, and a file stays the file.
    const plain = form(load({ ...withNode('code', { agent: 'bare' }, agents), agents: { ...agents, lead: { provider: 'claude', effort: 'high' } } }), 'code');
    plain.set('run_in', 'reuse');
    expect(plain.draft.node('code')!.agent).toBe('lead');
    const file = form(load(withNode('code', { agent: { use: 'bare', instructions_file: 'role.md' } }, agents)), 'code');
    file.set('run_in', 'reuse');
    expect(file.draft.node('code')!.agent).toEqual({ use: 'lead', instructions_file: 'role.md' });
  });

  it('a picked pane is let go when the step no longer runs what is open in it', () => {
    const pick = () => {
      const m = form(load(), 'code');
      m.panes = PANES;
      m.set('run_in', 'pane');
      m.press('pane:b-cl');
      expect(m.picked).toEqual({ block: 'b-cl', slot: 'claude' });
      return m;
    };
    const pill = pick();
    pill.set('provider', 'codex');
    expect(pill.picked).toBeNull();
    expect(item(pill, 'pane:b-cl').value).toBe(false);
    const agent = pick();
    agent.useAgent('cx');
    expect(agent.picked).toBeNull();
    const same = pick();
    same.useAgent('limited');
    expect(same.picked).toEqual({ block: 'b-cl', slot: 'claude' });
  });

  it('an agent or a gate with no outcomes yet opens, and gets its first one', () => {
    for (const [id, fields] of [['plan', { verdicts: {} }], ['plan', { verdicts: [] }], ['ok', { choices: [] }]] as const) {
      const m = form(load(withNode(id, fields)), id);
      if (id === 'plan') m.press('sec:outs');
      expect(keys(m)).toContain('add:out');
      m.press('add:out');
      expect(keys(m)).toContain(id === 'plan' ? 'name:outcome_1' : 'name:choice_1');
    }
  });

  it('a space or line break at the end of an optional text stays until the text is emptied', () => {
    for (const [id, key, text] of [['code', 'reentry_prompt', 'Again: \n'], ['ok', 'confirm_label', 'Ship ']] as const) {
      const m = form(load(), id);
      m.press('sec:more');
      m.type(key, text);
      m.press(`var:${key}`); // settles what was typed
      expect(m.textOf(key)).toBe(text);
      m.type(key, '');
      m.settle();
      expect(m.draft.node(id)).not.toHaveProperty(key);
    }
  });

  it('a copy of a library agent made for another provider drops the settings of the old one', () => {
    const repoAgents: Record<string, unknown> = { writer: { provider: 'claude', model: 'opus' } };
    const own = { native: 'n', model: 'haiku', effort: 'max', mode: 'manual', instructions: 'Mine.' };
    const doc = WorkflowDoc.load(savedFile(withNode('code', { agent: { use: 'writer', ...own } })), { ...opts, repoAgents } as never);
    const copy = (def: object) => {
      const m = form(doc, 'code');
      repoAgents.writer_copy = def; // the agent form saved it
      m.useSavedAgent('writer_copy', { keep: true });
      return m.draft.node('code')!.agent;
    };
    expect(copy({ provider: 'codex' })).toEqual({ use: 'writer_copy', mode: 'manual', instructions: 'Mine.' });
    expect(copy({ provider: 'claude', model: 'opus' })).toEqual({ use: 'writer_copy', ...own });
  });
});
