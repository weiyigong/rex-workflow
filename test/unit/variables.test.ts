/** 3c.2: inserting variables into templated fields: what is offered, and where it goes. */
import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Screen } from '../../src/canvas/buffer.ts';
import { WorkflowDoc } from '../../src/canvas/editor.ts';
import { RefPicker } from '../../src/canvas/refPicker.ts';
import { palette } from '../../src/canvas/renderer.ts';
import { type TextEdit, drawEdit, editClick, editKey, editWheel, insertRef, newEdit, pasteText, showCursor } from '../../src/canvas/textEdit.ts';
import { generateWorkflow } from '../../src/cli/new.ts';
import { isTemplated, referencesFor } from '../../src/schema/references.ts';
import { NODE_FIELDS, RUN_FIELDS, SHELL_RUN_VARS } from '../../src/schema/template.ts';
import { TEMPLATED_FIELDS, validateWorkflow } from '../../src/schema/validate.ts';
import type { Workflow } from '../../src/schema/workflow.ts';
import { type Harness, ch, editorHarness, named, opts, savedFile } from './helpers/editorHarness.ts';

let apps: Harness[] = [];
delete process.env.REX_BLOCK; // never the live server's panes
afterEach(() => {
  for (const h of apps) h.close();
  apps = [];
});

/** plan → code (worktree) → check, back to code on failure → gate → report; `side` runs beside code. */
const FLOW = {
  version: 1,
  name: 'mine',
  params: { test_cmd: 'npm test', lang: '' },
  agents: { claude: { provider: 'claude' } },
  nodes: [
    { id: 'start', type: 'start' },
    { id: 'plan', label: 'Planner', type: 'agent', agent: 'claude', workspace: 'scratch', prompt: 'Plan it', data_schema: { risk: { type: 'string' } } },
    { id: 'code', type: 'agent', agent: 'claude', prompt: 'Do it', reentry_prompt: 'Again' },
    { id: 'side', type: 'agent', agent: 'claude', prompt: 'Beside' },
    { id: 'check', type: 'shell', cmd: 'true' },
    { id: 'both', type: 'join' },
    { id: 'ask', type: 'gate', confirm_label: 'Sure?' },
    { id: 'report', type: 'report', template: 'Done' },
    { id: 'done', type: 'end' },
  ],
  edges: [
    { from: 'start.out', to: 'plan' },
    { from: 'plan.done', to: 'code' },
    { from: 'plan.done', to: 'side' },
    { from: 'code.done', to: 'check' },
    { from: 'check.fail', to: 'code', loop: true, max_traversals: 2 },
    { from: 'check.ok', to: 'both' },
    { from: 'side.done', to: 'both' },
    { from: 'both.out', to: 'ask' },
    { from: 'ask.approved', to: 'report' },
    { from: 'ask.rejected', to: 'report' },
    { from: 'report.out', to: 'done' },
  ],
};
const parsed = (raw: unknown): Workflow => {
  const v = validateWorkflow(raw, opts);
  expect(v.diagnostics.filter((d) => d.level === 'error')).toEqual([]);
  return v.workflow!;
};
const offered = (id: string, raw: unknown = FLOW) => referencesFor(parsed(raw), id).map((r) => r.text);

describe('what is offered', () => {
  it('only steps that run before this one, or in an earlier pass of its loop', () => {
    const of = (id: string) => [...new Set(offered(id).flatMap((t) => /nodes\.(\w+)\./.exec(t)?.[1] ?? []))].sort();
    expect(of('plan')).toEqual([]);
    expect(of('side')).toEqual(['plan']);
    expect(of('code')).toEqual(['check', 'code', 'plan']); // check and itself: from the last pass
    expect(of('report')).toEqual(['ask', 'check', 'code', 'plan', 'side']);
    const detail = (id: string, text: string) => referencesFor(parsed(FLOW), id).find((r) => r.text === text)!.detail;
    expect(detail('code', '{{nodes.check.log}}')).toContain('from the last pass');
    expect(detail('report', '{{nodes.check.log}}')).not.toContain('from the last pass');
    expect(detail('code', '{{nodes.plan.path}}')).toContain('Planner');
  });

  it('only what that type of step leaves behind', () => {
    const fields = (src: string) => offered('report').flatMap((t) => new RegExp(`nodes\\.${src}\\.(.*)}}`).exec(t)?.[1] ?? []);
    expect(fields('plan')).toEqual(['path', 'dir', 'data.risk']); // a scratch checkout: no commit, no diff
    expect(fields('code')).toEqual(['path', 'dir', 'diff', 'ref', 'branch']);
    expect(fields('check')).toEqual(['dir', 'log']);
    expect(fields('ask')).toEqual(['path', 'dir']);
    expect(fields('both')).toEqual([]);
  });

  it('a step that continues another agent has what that agent\'s checkout has', () => {
    const raw = structuredClone(FLOW) as any;
    raw.nodes.find((n: any) => n.id === 'side').session = 'reuse:plan';
    raw.nodes.find((n: any) => n.id === 'side').workspace = 'scratch';
    expect(offered('report', raw).filter((t) => t.includes('nodes.side'))).toEqual(['{{nodes.side.path}}', '{{nodes.side.dir}}']);
  });

  it('shell variables in a command only, and discussion variables in a discussion only', () => {
    const shell = offered('check');
    for (const v of ['$WF_BASE_SHA', '$WF_REF_CODE', '$WF_BRANCH_CODE', '$WF_DATA_PLAN_RISK']) expect(shell).toContain(v);
    for (const v of ['$WF_REF_PLAN', '$WF_REF_SIDE', '$WF_REF_CHECK']) expect(shell).not.toContain(v);
    expect(offered('code').some((t) => t.startsWith('$'))).toBe(false);
    expect(shell.some((t) => t.includes('discussion'))).toBe(false);
    const discuss = generateWorkflow('discuss', { coders: ['claude', 'codex'] });
    expect(offered('report', discuss)).toContain('{{discussion.reason}}');
    expect(offered('ask')).not.toContain('{{arrivals}}');
    expect(offered('ask')).toContain('{{params.test_cmd}}');
  });

  it('says what a run outside Git leaves unset', () => {
    const raw = { ...FLOW, nodes: [{ id: 'start', type: 'start' }, { id: 'a', type: 'agent', agent: 'claude', target: 'attach', slot: 'a', prompt: 'x' }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'a' }, { from: 'a.done', to: 'done' }] };
    const d = (r: string, wf: unknown) => referencesFor(parsed(wf), wf === raw ? 'a' : 'code').find((x) => x.text === r)!.detail;
    expect(d('{{run.base_branch}}', raw)).toContain('only in a Git repository');
    expect(d('{{run.id}}', raw)).not.toContain('Git');
    expect(d('{{run.base_branch}}', FLOW)).not.toContain('Git');
  });

  it('leaves out a shell variable two data fields share', () => {
    const raw = structuredClone(FLOW) as any;
    raw.nodes[1].data_schema = { a_b: { type: 'string' } };
    raw.nodes.splice(2, 0, { id: 'plan_a', type: 'agent', agent: 'claude', prompt: 'x', data_schema: { b: { type: 'string' } } });
    raw.edges[1] = { from: 'plan.done', to: 'plan_a' };
    raw.edges.push({ from: 'plan_a.done', to: 'code' });
    expect(offered('check', raw)).not.toContain('$WF_DATA_PLAN_A_B');
    expect(offered('check', raw)).toEqual(expect.arrayContaining(['{{nodes.plan.data.a_b}}', '{{nodes.plan_a.data.b}}']));
  });

  // The validator is the judge, in both directions, on the workflows people start from.
  const TEMPLATES = [
    ['mine', FLOW],
    ...(['solo', 'pair', 'discuss', 'panel', 'team', 'race', 'lead', 'gated'] as const).map((t) => [t, generateWorkflow(t)] as const),
  ] as const;
  it.each(TEMPLATES)('%s: exactly what the validator accepts without a complaint', (_name, raw) => {
    const wf = parsed(raw);
    const complaints = (id: string, field: string, text: string) => {
      const nodes = (raw as any).nodes.map((n: any) => (n.id === id ? { ...n, [field]: text } : n));
      return validateWorkflow({ ...(raw as object), nodes }, opts).diagnostics.filter((d) => /^(template_|shell_ref|data_env)/.test(d.code) && (d.at === id || d.at === `${id}.${field}`));
    };
    const all = [
      'arrivals', 'feedback', 'iter', 'node.id', 'discussion.reason', 'params.nope',
      ...RUN_FIELDS.map((f) => `run.${f}`),
      ...Object.keys(wf.params).map((k) => `params.${k}`),
      ...wf.nodes.flatMap((n) => NODE_FIELDS.map((f) => `nodes.${n.id}.${f}`)),
    ].map((p) => `{{${p}}}`);
    for (const n of wf.nodes) {
      const field = TEMPLATED_FIELDS[n.type]?.[0];
      if (!field) continue;
      const list = referencesFor(wf, n.id).map((r) => r.text);
      expect(new Set(list).size).toBe(list.length);
      for (const text of list) expect(complaints(n.id, field, text), `${n.id}: ${text}`).toEqual([]);
      const own = (t: string) => t.startsWith(`{{nodes.${n.id}.`); // its own result outside a loop is accepted, and empty: not offered
      for (const text of all) if (!own(text) && !complaints(n.id, field, text).length) expect(list, `${n.id}: ${text}`).toContain(text);
      if (n.type === 'shell') expect(list).toEqual(expect.arrayContaining(SHELL_RUN_VARS.map((v) => `$${v}`)));
    }
  });

  it('the validator now says when a step has no such file', () => {
    const at = (text: string) => {
      const raw = structuredClone(FLOW) as any;
      raw.nodes.find((n: any) => n.id === 'report').template = text;
      const v = validateWorkflow(raw, opts);
      return [v.ok, ...v.diagnostics.filter((d) => d.at === 'report.template').map((d) => d.code)];
    };
    expect(at('{{nodes.check.path}}')).toEqual([true, 'template_no_field']);
    expect(at('{{nodes.plan.diff}}')).toEqual([true, 'template_no_snapshot']);
    expect(at('{{nodes.check.data.x}}')).toEqual([false, 'template_data_key']); // judged by its exit code
    expect(at('{{nodes.code.diff}} {{nodes.check.log}}')).toEqual([true]);
  });

  it('works on an empty prompt and beside other steps\' empty ones; says what else is wrong', () => {
    const raw = structuredClone(FLOW) as any;
    raw.nodes[1].prompt = '';
    raw.nodes[2].prompt = '';
    const doc = WorkflowDoc.load(savedFile(raw), opts);
    const before = doc.text();
    expect(doc.references('code').map((r) => r.text)).toContain('{{nodes.plan.path}}');
    expect(doc.text()).toBe(before);
    raw.nodes[4].timeout_sec = 'soon';
    expect(() => WorkflowDoc.load(savedFile(raw), opts).references('code')).toThrow(/nodes\.4\.timeout_sec/);
  });

  it('knows the templated fields', () => {
    expect(isTemplated('agent', 'prompt') && isTemplated('agent', 'reentry_prompt') && isTemplated('shell', 'cmd') && isTemplated('report', 'template') && isTemplated('gate', 'confirm_label')).toBe(true);
    expect(isTemplated('agent', 'agent.instructions') || isTemplated('agent', 'id') || isTemplated('start', 'id')).toBe(false);
  });
});

describe('where it goes', () => {
  const W = 40;
  const size = { multiline: true, width: W - 1, page: 5 };
  const edit = (text: string, pos: number): TextEdit => ({ ...newEdit(text), pos });
  const show = (e: TextEdit, w = W, h = 8) => {
    const scr = new Screen(w + 2, h + 2);
    showCursor(e, h, { ...size, width: w - 1 });
    drawEdit(scr, palette(true), { x: 1, y: 1, w, h }, e, { multiline: true, focused: true, bg: '1;1;1', fg: null });
    return scr.dump();
  };
  const press = (e: TextEdit, ...keys: string[]) => keys.map((k) => editKey(e, named(k as 'left'), size)).at(-1);

  it('puts the text in at the position; braces keep a shell name apart from what follows', () => {
    expect(insertRef('ab', 1, '{{run.id}}')).toEqual({ text: 'a{{run.id}}b', end: 11 });
    expect(insertRef('x ', 2, '$WF_BASE').text).toBe('x $WF_BASE');
    expect(insertRef('/x', 0, '$WF_BASE').text).toBe('$WF_BASE/x');
    expect(insertRef('_x', 0, '$WF_BASE').text).toBe('$' + '{WF_BASE}_x');
    // Never into a variable that is there: beside it, on the nearer side.
    expect(insertRef('a {{run.input}} b', 4, '{{iter}}').text).toBe('a {{iter}}{{run.input}} b');
    expect(insertRef('a {{run.input}} b', 13, '{{iter}}').text).toBe('a {{run.input}}{{iter}} b');
  });

  it('moves by character and line; at the first and the last row the form takes over', () => {
    const text = 'one two\n\nend';
    const e = newEdit(text);
    expect(e.pos).toBe(text.length);
    press(e, 'up');
    expect(e.pos).toBe(8); // the empty line
    press(e, 'left');
    expect(e.pos).toBe(7);
    expect(press(e, 'up')).toBeNull();
    expect(press(e, 'down')).toBe('moved');
    press(e, 'down');
    expect(e.pos).toBe(9); // the empty line put the cursor at column 0
    expect(press(e, 'down')).toBeNull();
    expect(e.text).toBe(text);
  });

  it('types, deletes and pastes at the cursor; one line takes no newline', () => {
    const e = edit('ab👩‍💻c', 2);
    expect(editKey(e, ch('x'), size)).toBe('changed');
    press(e, 'right', 'backspace');
    expect([e.text, e.pos]).toEqual(['abxc', 3]);
    press(e, 'enter', 'delete');
    expect([e.text, e.pos]).toEqual(['abx\n', 4]);
    pasteText(e, 'one\r\ntwo\x1b[31m', true);
    expect(e.text).toMatch(/^abx\none\ntwo/);
    expect(e.text).not.toContain('\x1b');
    const one = edit('ab', 1);
    expect(editKey(one, named('enter'), { multiline: false, width: 10 })).toBeNull();
    pasteText(one, 'x\ny', false);
    expect(one.text).not.toContain('\n');
  });

  it('every position is reached once each way, through wrapped lines, wide characters and tabs', () => {
    const text = 'aé漢字👩‍💻\tb'.repeat(9) + '\n\n' + 'x'.repeat(130) + '\n';
    const e = edit(text, 0);
    const walk = (k: string) => {
      const at = [e.pos];
      for (;;) {
        press(e, k);
        if (e.pos === at.at(-1)) return at;
        at.push(e.pos);
      }
    };
    const right = walk('right');
    expect(right.at(-1)).toBe(text.length);
    expect(walk('left')).toEqual([...right].reverse());
  });

  it('a click places the cursor; a long text scrolls to it, at any size', () => {
    const text = Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n');
    const e = newEdit(text);
    expect(show(e)).toContain('line 59');
    expect(editWheel(e, -5, 8, size)).toBe(true);
    editClick(e, 5, 0, size); // rows 47…54 show now
    expect(e.pos).toBe(text.indexOf('line 47') + 5);
    for (const [c, r] of [[20, 8], [10, 5], [3, 2], [200, 60]] as const) expect(() => show(e, c, r)).not.toThrow();
  });

  it('control characters in the text never reach the screen', () => {
    expect(show(edit('a\x1b[31mb\x07', 0))).toContain('a·[31mb·');
  });

  it('searches by name, step and description', () => {
    const pk = new RefPicker('t', referencesFor(parsed(FLOW), 'report'));
    const names = () => pk.rows().flatMap((r) => (r.kind === 'ref' ? [r.ref.text] : []));
    for (const c of 'check log') pk.key(ch(c));
    expect(names()).toEqual(['{{nodes.check.log}}']);
    expect(pk.key(named('enter'))).toMatchObject({ kind: 'pick', ref: { text: '{{nodes.check.log}}' } });
    expect(pk.key(named('esc'))).toBeNull();
    expect(names().length).toBeGreaterThan(20);
    for (const c of 'zzz') pk.key(ch(c));
    expect(pk.key(named('enter'))).toBeNull();
    pk.key(named('esc'));
    expect(pk.key(named('esc'))).toEqual({ kind: 'cancel' });
  });
});

describe('in the form of a step', () => {
  const open = (raw: object = FLOW) => {
    const h = editorHarness(savedFile(raw), { cols: 100, rows: 45 });
    apps.push(h);
    return h;
  };
  const type = async (h: Harness, s: string) => {
    for (const c of s) await h.key(ch(c));
  };

  it('+ Insert variable, search, Enter: in at the cursor, the next one after it; Apply is one undo step', async () => {
    const h = open();
    const before = h.a.doc.text();
    h.a.openForm('code');
    h.a.form.view.focus = 'prompt'; // "Do it", the cursor at its end
    await h.key(named('left'));
    await h.key(named('left'));
    await h.use('var:prompt');
    expect(h.dump()).toContain('Insert a variable into code.prompt');
    await type(h, 'plan path');
    await h.key(named('enter'));
    expect(h.value('prompt')).toBe('Do {{nodes.plan.path}}it');
    expect(h.a.form.view.focus).toBe('prompt'); // typing goes on after it
    await type(h, ', ');
    await h.use('var:prompt');
    await type(h, 'iter');
    await h.key(named('enter'));
    await h.use('apply');
    expect(h.a.doc.node('code').prompt).toBe('Do {{nodes.plan.path}}, {{iter}}it');
    await type(h, 'u');
    expect(h.a.doc.text()).toBe(before);
    await type(h, 'U');
    expect(h.a.doc.node('code').prompt).toBe('Do {{nodes.plan.path}}, {{iter}}it');
  });

  it('by mouse, pasted search and all; Esc in the list changes nothing', async () => {
    const h = open();
    h.a.openForm('check');
    h.click(h.textCell('+ Insert variable'));
    h.a.onPaste('WF_REF_CODE');
    await h.esc(); // the search
    await h.esc(); // the list
    expect([h.a.form.view.picker, h.a.form.view.model.dirty]).toEqual([null, false]);
    h.click(h.textCell('+ Insert variable'));
    h.a.onPaste('WF_REF_CODE');
    h.click(h.textCell('$WF_REF_CODE', 'Search:'));
    expect(h.value('cmd')).toContain('$WF_REF_CODE');
  });

  it('a preview says what each variable stands for, and which is none', async () => {
    const h = open();
    h.a.openForm('code');
    await h.key(named('esc'));
    h.a.openForm('code');
    h.a.form.view.put('prompt', 'Read {{nodes.plan.path}} and {{nodes.nope.path}}');
    await h.use('preview:prompt');
    expect(h.dump()).toMatch(/Read ‹[^›]+› and/);
    expect(h.dump().replace(/\s+/g, ' ')).toContain('✗ {{nodes.nope.path}}');
  });

  it('lets go of the field when the editor pane closes, even if its file cannot be read back', async () => {
    const h = open();
    const before = process.env.REX_BLOCK;
    process.env.REX_BLOCK = 'b-editor';
    let file = '';
    let there = true;
    h.a.rex = { sessionOf: async () => 's1', newSplit: async (_s: string, _b: string, o: { argv: string[] }) => ((file = o.argv[3]!), { block_ids: ['ed'] }), focus: async () => undefined, blockExists: async () => there };
    try {
      h.a.openForm('code');
      await h.use('editor:prompt');
      await vi.waitFor(() => expect(h.a.inEditor.has('code.prompt') && file).toBeTruthy());
      fs.chmodSync(file, 0);
      there = false;
      await vi.waitFor(() => expect(h.dump()).toContain('code.prompt not applied'), 5000);
      expect(h.a.inEditor.size).toBe(0);
      h.a.form.view.focus = 'prompt';
      await type(h, '!');
      expect(h.a.form.view.model.dirty).toBe(true);
    } finally {
      if (before === undefined) delete process.env.REX_BLOCK;
      else process.env.REX_BLOCK = before;
    }
  });

  it('what is saved in $EDITOR goes to the open form, or to the file when the form was closed, but never over another edit', async () => {
    const before = process.env.REX_BLOCK;
    process.env.REX_BLOCK = 'b-editor';
    try {
      for (const how of ['open', 'closed', 'changed'] as const) {
        const h = open();
        let file = '';
        let there = true;
        h.a.rex = { sessionOf: async () => 's1', newSplit: async (_s: string, _b: string, o: { argv: string[] }) => ((file = o.argv[3]!), { block_ids: ['ed'] }), focus: async () => undefined, blockExists: async () => there };
        h.a.openForm('code');
        await h.use('editor:prompt');
        await vi.waitFor(() => expect(file).toBeTruthy());
        if (how !== 'open') await h.esc();
        if (how === 'changed') h.a.doc.setNodeField('code', 'prompt', 'other text');
        const was = h.a.doc.text();
        fs.writeFileSync(file, 'Do it\nwell\n');
        there = false;
        await vi.waitFor(() => expect(h.a.inEditor.size).toBe(0), 5000);
        h.a.render();
        if (how === 'open') {
          expect(h.value('prompt')).toBe('Do it\nwell');
          expect(h.a.doc.text()).toBe(was);
        } else if (how === 'closed') {
          expect(h.a.doc.node('code').prompt).toBe('Do it\nwell');
          h.a.doc.undo();
          expect(h.a.doc.text()).toBe(was);
        } else {
          expect(h.a.doc.text()).toBe(was);
          expect(h.a.message.text).toContain(`your text is kept in ${file}`);
        }
      }
    } finally {
      if (before === undefined) delete process.env.REX_BLOCK;
      else process.env.REX_BLOCK = before;
    }
  });

  it('draws at any size', async () => {
    const h = open();
    h.a.openForm('report');
    await h.use('var:template');
    for (const [c, r] of [[80, 24], [40, 12], [12, 6], [4, 3]] as const) {
      h.a.scr.resize(c, r);
      expect(() => h.a.render()).not.toThrow();
    }
    h.a.scr.resize(80, 24);
    expect(h.dump()).toContain('Search:');
  });
});
