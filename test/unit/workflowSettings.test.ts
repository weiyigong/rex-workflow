/** Phase 4c: the workflow's own settings and its notification hooks, in the editor's form: no JSON, one undo step, nothing on the canvas. */
import fs from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkflowDoc } from '../../src/canvas/editor.ts';
import { PRESETS } from '../../src/canvas/presets.ts';
import { WorkflowSettingsModel, headersText, parseHeaders } from '../../src/canvas/workflowSettingsModel.ts';
import { validateWorkflow } from '../../src/schema/validate.ts';
import { type Harness, afterAutosave, ch, editorHarness, named, opts, savedFile } from './helpers/editorHarness.ts';

let apps: Harness[] = [];
afterEach(() => {
  for (const h of apps) h.close();
  apps = [];
});
const WF = { version: 1, name: 'mine', nodes: [{ id: 'start', type: 'start' }, { id: 'a', type: 'shell', cmd: 'true' }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'a' }, { from: 'a.ok', to: 'done' }] };
const PING = { id: 'ping', events: ['gate', 'finish'], target: { type: 'command', argv: ['./ping.sh', '--now'] } };
const doc = (more: object = {}) => WorkflowDoc.load(savedFile({ ...WF, ...more }), opts);
const model = (more: object = {}, at?: string) => {
  const d = doc(more);
  return { d, m: new WorkflowSettingsModel(d, at === undefined ? {} : { at }) };
};
type Row = ReturnType<WorkflowSettingsModel['rows']>[number];
const keys = (m: WorkflowSettingsModel) => m.rows().flatMap((r) => r.items.flatMap((i) => ('key' in i ? [i.key] : [])));
const rowOf = (m: WorkflowSettingsModel, key: string): Row => m.rows().find((r) => r.items.some((i) => 'key' in i && i.key === key))!;
const type = (m: WorkflowSettingsModel, key: string, value: string) => {
  expect(keys(m)).toContain(key);
  m.type(key, value);
  m.settle();
};
const hooks = (d: WorkflowDoc) => d.json.notifications as any[];

describe('the settings form', () => {
  it('sets what the workflow says about itself; a default is not written', () => {
    const { d, m } = model({ max_parallel: 2, x_own: { kept: true } });
    type(m, 'name', ' ship it ');
    type(m, 'description', 'Builds and tells');
    type(m, 'max_parallel', '');
    type(m, 'max_panes_per_tab', '5');
    m.set('layout', 'tabs');
    expect(m.apply(d)).toBeNull();
    expect(d.json).toEqual({ ...WF, name: 'ship it', description: 'Builds and tells', max_panes_per_tab: 5, layout: 'tabs', x_own: { kept: true } });
    for (const [key, bad] of [['name', ' '], ['max_parallel', '0'], ['max_panes_per_tab', '9'], ['max_parallel', '1.5']] as const) {
      const n = new WorkflowSettingsModel(d);
      n.type(key, bad);
      expect(rowOf(n, key).problem?.level).toBe('error');
      expect(n.apply(d)).toBe('fix what is marked first');
    }
  });

  it('adds a command and a webhook, field by field, as one undo step', () => {
    const { d, m } = model();
    const before = d.text();
    m.press('add:command');
    type(m, 'h:0:id', 'ping');
    type(m, 'h:0:label', 'Ping me');
    m.set('h:0:on.gate', '');
    type(m, 'h:0:program', './ping.sh');
    type(m, 'h:0:args', '--now\n$(not a shell)\n""\n');
    type(m, 'h:0:env', 'TOKEN=abc');
    type(m, 'h:0:timeout', '5');
    m.press('add:webhook');
    type(m, 'h:1:url', 'https://x.test/hook');
    type(m, 'h:1:headers', 'Authorization: Bearer a:b\nX-Team: core');
    m.set('h:1:idempotent', 'on');
    type(m, 'h:1:retries', '3');
    type(m, 'h:1:key', 'X-Id');
    m.set('h:1:enabled', '');
    expect(m.rows().filter((r) => r.problem)).toEqual([]);
    expect(d.text()).toBe(before);
    expect(m.apply(d)).toBeNull();
    expect(hooks(d)).toEqual([
      { id: 'ping', label: 'Ping me', events: ['hold', 'finish'], target: { type: 'command', argv: ['./ping.sh', '--now', '$(not a shell)', ''], env: { TOKEN: 'abc' }, timeout_sec: 5 } },
      { id: 'notify', enabled: false, events: ['gate', 'hold', 'finish'], target: { type: 'webhook', url: 'https://x.test/hook', headers: { Authorization: 'Bearer a:b', 'X-Team': 'core' }, idempotency_header: 'X-Id' }, idempotent: true, max_retries: 3 },
    ]);
    expect(d.validate()).toMatchObject({ ok: true });
    expect(d.json.nodes).toEqual(WF.nodes);
    expect(d.undo()).toBe(true);
    expect(d.text()).toBe(before);
    expect(d.canUndo).toBe(false);
    expect(d.redo()).toBe(true);
    expect(hooks(d)).toHaveLength(2);
  });

  it('keeps what it does not know, and changes only what is edited', () => {
    const own = { ...PING, x: 1, target: { ...PING.target, y: { z: 2 } } };
    const { d, m } = model({ notifications: [own, { ...PING, id: 'other' }] });
    m.press('h:0:');
    type(m, 'h:0:args', '--later');
    expect(m.apply(d)).toBeNull();
    expect(hooks(d)).toEqual([{ ...own, target: { ...own.target, argv: ['./ping.sh', '--later'] } }, { ...PING, id: 'other' }]);
    // Seen and left alone: no change at all.
    const again = new WorkflowSettingsModel(d);
    again.press('h:0:');
    expect(again.dirty).toBe(false);
  });

  it('a kind that is changed back brings back what it had', () => {
    const { d, m } = model({ notifications: [{ ...PING, target: { ...PING.target, timeout_sec: 9 } }] });
    m.press('h:0:');
    m.set('h:0:type', 'webhook');
    expect(m.draft.json.notifications).toEqual([{ ...PING, target: { type: 'webhook', url: '', timeout_sec: 9 } }]);
    m.set('h:0:type', 'command');
    expect(m.dirty).toBe(false);
    expect(d.canUndo).toBe(false);
  });

  it('says what is wrong where it is: when typed, and on the line of a closed hook', () => {
    const { m } = model({ notifications: [PING, { ...PING, max_retries: 2 }, { id: 'web', events: [], target: { type: 'webhook', url: 'https://x.test', headers: { 'a b': 'c' } } }] });
    expect(rowOf(m, 'h:1:').problem?.text).toMatch(/max_retries needs idempotent/);
    expect(rowOf(m, 'h:2:').problem?.level).toBe('error');
    for (const n of [0, 1, 2]) m.press(`h:${n}:`);
    expect(rowOf(m, 'h:1:retries').problem?.text).toMatch(/needs idempotent/);
    expect(rowOf(m, 'h:2:on.gate').problem?.text).toMatch(/at least one event/);
    expect(rowOf(m, 'h:2:headers').problem?.text).toMatch(/not an HTTP header name/);
    for (const [key, bad, why] of [
      ['h:0:id', 'Ping', /small letters/], ['h:0:id', 'web', /another hook is web/], ['h:0:program', 'say hi', /only the program/], ['h:0:env', 'X', /NAME=value/], ['h:0:env', 'WF_X=1', /reserved/],
      ['h:0:timeout', '301', /1 to 300/], ['h:2:url', 'ftp://x', /http/], ['h:2:headers', 'x', /Name: value/], ['h:2:headers', 'a: 1\nA: 2', /twice/], ['h:1:retries', '6', /0 to 5/],
    ] as const) {
      m.type(key, bad);
      expect(rowOf(m, key).problem?.text, key).toMatch(why);
    }
    expect(m.stuck).not.toBeNull();
  });

  it('two hooks of one name, a program that is missing and a template are shown at their control', () => {
    const { m } = model({ notifications: [PING, PING, { ...PING, id: 'c', target: { type: 'command', argv: [''] } }] });
    for (const n of [1, 2]) m.press(`h:${n}:`);
    expect(rowOf(m, 'h:2:program').problem?.text).toMatch(/cannot be empty/);
    type(m, 'h:2:program', 'say');
    expect(rowOf(m, 'h:1:id').problem?.text).toMatch(/duplicate notification hook id/);
    type(m, 'h:1:id', 'ping2');
    type(m, 'h:2:args', '{{run.id}}');
    expect(rowOf(m, 'h:2:args').problem).toMatchObject({ level: 'warning', text: expect.stringMatching(/sent as it is written/) });
  });

  it('text that is refused stays with its hook when another one is deleted', () => {
    const { d, m } = model({ notifications: [PING, { ...PING, id: 'two' }] });
    m.press('h:1:');
    m.type('h:1:timeout', 'soon');
    m.press('h:0:');
    m.press('h:0:delete');
    expect(rowOf(m, 'h:1:timeout').items[0]).toMatchObject({ value: 'soon' });
    type(m, 'h:1:timeout', '7');
    expect(m.apply(d)).toBeNull();
    expect(hooks(d)).toEqual([{ ...PING, id: 'two', target: { ...PING.target, timeout_sec: 7 } }]);
    const last = new WorkflowSettingsModel(d);
    last.press('h:0:');
    last.press('h:0:delete');
    expect(last.apply(d)).toBeNull();
    expect(d.json).toEqual(WF); // as if there had never been one
  });

  it.each([['a word', 'soon'], ['an object', { a: 1 }], ['null', null]])('%s where the list should be is shown and replaced only when asked', (_what, notifications) => {
    const { d, m } = model({ notifications });
    expect(keys(m)).toContain('reset');
    expect(keys(m)).not.toContain('add:command');
    expect(m.rows().some((r) => r.problem)).toBe(true);
    expect(m.dirty).toBe(false);
    m.press('reset');
    m.press('add:command');
    expect(m.apply(d)).toBeNull();
    expect(hooks(d)).toHaveLength(1);
  });

  it('whatever is in the list, the form opens, and leaves alone what it is not asked to change', () => {
    const odd = [7, null, {}, { id: 3, events: 'gate', target: 'x' }, { id: 'a', events: ['gate', 'later', 4], target: { type: 'pager', argv: 'x' }, enabled: 'yes' }, { id: 'b', events: ['gate'], target: { type: 'command', argv: [1, { a: 1 }], env: ['x'], timeout_sec: 'long' } }, { id: 'c', events: ['gate'], target: { type: 'webhook', url: 5, headers: 'x' } }];
    const { d, m } = model({ notifications: odd });
    odd.forEach((_, i) => m.press(`h:${i}:`));
    expect(m.rows().length).toBeGreaterThan(20);
    expect(m.dirty).toBe(false);
    m.set('h:4:on.hold', 'on');
    m.set('h:3:type', 'command');
    m.press('h:0:delete');
    expect(m.apply(d)).toBeNull();
    expect(hooks(d)).toEqual([null, {}, { id: 3, events: 'gate', target: { type: 'command', argv: [''] } }, { ...(odd[4] as object), events: expect.arrayContaining(['gate', 'hold', 'later', 4]) }, odd[5], odd[6]]);
  });

  it('a change of the file while it is open is kept, unless both changed the hooks', () => {
    const { d, m } = model({ notifications: [PING] });
    m.press('h:0:');
    type(m, 'h:0:id', 'pong');
    d.setNodeField('a', 'cmd', 'false');
    expect(m.apply(d)).toBeNull();
    expect([hooks(d)[0].id, d.node('a')!.cmd]).toEqual(['pong', 'false']);
    const n = new WorkflowSettingsModel(d);
    n.press('add:command');
    d.setField('notifications', undefined);
    expect(n.apply(d)).toMatch(/notifications changed in the file too/);
    expect(n.rows().length).toBeGreaterThan(5);
    expect(n.apply(d)).toBeNull();
    expect(hooks(d)).toHaveLength(2);
  });

  it('a header that cannot be is refused and stays, never dropped', () => {
    const web = { id: 'web', events: ['finish'], target: { type: 'webhook', url: 'https://x.test/h', idempotency_header: 'X-Id' } };
    for (const [line, why] of [['__proto__: test', /__proto__/], ['content-type: text/plain', /always JSON/], ['idempotency-KEY: 1', /delivery id/], ['x-id: 1', /delivery id/]] as const) {
      const { m, d } = model({ notifications: [web] }, 'h:0:');
      if (!keys(m).includes('h:0:headers')) m.press('h:0:');
      type(m, 'h:0:headers', `X-Team: core\n${line}`);
      expect(rowOf(m, 'h:0:headers').problem?.text, line).toMatch(why);
      expect(m.apply(d)).toBe('fix what is marked first');
      expect(hooks(d)).toEqual([web]);
    }
  });

  it('headers are written as they are read', () => {
    const h = { Authorization: 'Bearer a:b', 'X-Empty': '' };
    expect(parseHeaders(headersText(h))).toEqual(h);
  });
});

describe('in the editor', () => {
  const open = (wf: object = WF, o: { cols?: number; rows?: number } = {}) => {
    const h = editorHarness(savedFile(wf), { cols: 100, rows: 45, ...o });
    apps.push(h);
    return h;
  };
  const say = async (h: Harness, s: string) => { for (const c of s) await h.key(ch(c)); };

  it.each([[180], [100], [80]])('`,` and the toolbar open it at %d columns; Esc leaves everything as it was', async (cols) => {
    const h = open(WF, { cols });
    const text = h.a.doc.text();
    await h.key(ch(','));
    expect(h.formText()).toMatch(/Workflow settings.*\+ Command hook.*\+ Webhook/);
    await h.esc();
    expect(h.a.form).toBeNull();
    const b = h.a.layout().buttons.find((x: { action: string }) => x.action === 'settings');
    h.click({ x: b.x + 1, y: 0 });
    expect(h.a.form.view.model).toBeInstanceOf(WorkflowSettingsModel);
    await h.esc();
    expect(h.a.doc.text()).toBe(text);
  });

  it('a hook made there is saved, is one undo step, and adds nothing to the graph or to the steps on offer', async () => {
    const h = open();
    const graph = h.graphText();
    const before = h.a.doc.text();
    await h.key(ch(','));
    await h.use('add:command');
    await h.fill('h:0:program', './ping.sh');
    h.a.form.view.focus = 'h:0:on.gate';
    await h.key(ch(' '));
    await h.key({ kind: 'char', ch: 's', ctrl: true, alt: false });
    expect(h.dump()).toContain('updated the workflow settings (u undoes)');
    await afterAutosave();
    expect(h.graphText()).toBe(graph);
    expect(h.saved().notifications).toEqual([{ id: 'notify', events: ['hold', 'finish'], target: { type: 'command', argv: ['./ping.sh'] } }]);
    expect(h.saved().nodes).toEqual(WF.nodes);
    expect(validateWorkflow(h.saved()).ok).toBe(true);
    await h.key(ch('u'));
    expect(h.a.doc.text()).toBe(before);
    await h.key(ch('U'));
    expect(h.a.doc.json.notifications).toHaveLength(1);
    expect(PRESETS.map((p) => p.id).join()).not.toMatch(/hook|notif/);
  });

  it('closing it asks first when something would be lost; what it cannot take yet keeps it open', async () => {
    const h = open();
    await h.key(ch(','));
    await h.use('add:webhook');
    await h.fill('h:0:url', 'nowhere');
    await h.key({ kind: 'char', ch: 's', ctrl: true, alt: false });
    expect(h.a.form).not.toBeNull();
    expect(h.formText()).toContain('must start with http');
    await h.esc();
    expect(h.a.form).not.toBeNull();
    await h.esc();
    expect(h.a.form).toBeNull();
    expect(h.a.doc.json.notifications).toBeUndefined();
  });

  it('what was refused in a hook is neither lost nor passed over when the hook is folded away', async () => {
    const web = { id: 'web', events: ['finish'], target: { type: 'webhook', url: 'https://x.test/h' } };
    const h = open({ ...WF, notifications: [web, PING] });
    const before = h.a.doc.text();
    await h.key(ch(','));
    await h.use('h:0:');
    await h.fill('h:0:url', 'https://');
    await h.use('h:0:');
    expect(h.formText()).not.toContain('URL');
    expect(h.formText()).toMatch(/http/); // the closed hook says that something is wrong in it
    await h.fill('name', 'renamed');
    const apply = () => h.key({ kind: 'char', ch: 's', ctrl: true, alt: false });
    await apply();
    expect(h.a.form).not.toBeNull();
    expect(h.a.doc.text()).toBe(before);
    expect(h.a.form.view.focus).toBe('h:0:url');
    expect(h.dump()).toContain('fix what is marked first');
    await h.fill('h:0:url', 'https://y.test/h');
    await apply();
    expect(h.a.form).toBeNull();
    expect(h.a.doc.json).toMatchObject({ name: 'renamed', notifications: [{ target: { url: 'https://y.test/h' } }, PING] });
  });

  it('V leads from a problem of a hook to that hook', async () => {
    const h = open({ ...WF, notifications: [PING, { ...PING, id: 'two', max_retries: 1 }] });
    await h.key(ch('V'));
    expect(h.dump()).toContain('notifications.1.max_retries');
    await say(h, '1');
    expect(h.a.form.view.focus).toBe('h:1:retries');
    expect(h.formText()).toContain('max_retries needs idempotent: true');
    await h.key(named('esc'));
  });

  it('nothing of a file is lost that cannot be shown', async () => {
    const h = open({ ...WF, notifications: { not: 'a list' } });
    await h.key(ch(','));
    expect(h.formText()).toContain('something else than a list');
    await h.key({ kind: 'char', ch: 's', ctrl: true, alt: false });
    await afterAutosave();
    expect(JSON.parse(fs.readFileSync(h.a.o.file, 'utf8')).notifications).toEqual({ not: 'a list' });
  });
});
