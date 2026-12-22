/** 3c.2: inserting variables into templated fields: what is offered, and where it goes. */
import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Screen } from '../../src/canvas/buffer.ts';
import { WorkflowDoc } from '../../src/canvas/editor.ts';
import { RefPicker, RefPlacer, insertRef } from '../../src/canvas/refPicker.ts';
import { palette } from '../../src/canvas/renderer.ts';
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
    expect(at('{{nodes.check.data.x}}')).toEqual([true, 'template_data_key']);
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
  const placer = (text: string, pos: number, ref = '{{run.id}}') => new RefPlacer({ field: 'w.prompt', text, ref, pos });
  const show = (pl: RefPlacer, cols = 60, rows = 20) => {
    const scr = new Screen(cols, rows);
    pl.draw(scr, palette(true));
    return scr.dump();
  };
  const press = (pl: RefPlacer, ...keys: string[]) => keys.forEach((k) => pl.key(named(k as 'left')));

  it('puts the text in at the position; braces keep a shell name apart from what follows', () => {
    expect(insertRef('ab', 1, '{{run.id}}')).toEqual({ text: 'a{{run.id}}b', end: 11 });
    expect(insertRef('x ', 2, '$WF_BASE').text).toBe('x $WF_BASE');
    expect(insertRef('/x', 0, '$WF_BASE').text).toBe('$WF_BASE/x');
    expect(insertRef('_x', 0, '$WF_BASE').text).toBe('$' + '{WF_BASE}_x');
  });

  it('moves by character and line, and never into a variable that is there', () => {
    const text = 'one {{run.input}} two\n\nend';
    const pl = placer(text, 99);
    expect(pl.pos).toBe(text.length);
    press(pl, 'up');
    expect(pl.pos).toBe(22);
    press(pl, 'left');
    expect(pl.pos).toBe(21);
    press(pl, 'left', 'left', 'left', 'left');
    expect(pl.pos).toBe(17);
    press(pl, 'left');
    expect(pl.pos).toBe(4);
    press(pl, 'right');
    expect(pl.pos).toBe(17);
    expect(placer(text, 6).pos).toBe(4);
    expect(placer(text, 15).pos).toBe(17);
    press(pl, 'down', 'down', 'down');
    expect(pl.pos).toBe(text.length - 3); // the empty line put the cursor at column 0
  });

  it('every position is reached once each way, through wrapped lines, wide characters and tabs', () => {
    const text = 'aé漢字👩‍💻\tb'.repeat(9) + '\n\n' + 'x'.repeat(130) + '\n';
    const pl = placer(text, 0);
    show(pl, 40, 16);
    const right = [pl.pos];
    for (;;) {
      press(pl, 'right');
      if (pl.pos === right.at(-1)) break;
      right.push(pl.pos);
    }
    expect(right.at(-1)).toBe(text.length);
    const left = [pl.pos];
    for (;;) {
      press(pl, 'left');
      if (pl.pos === left.at(-1)) break;
      left.push(pl.pos);
    }
    expect(left).toEqual([...right].reverse());
  });

  it('a click places the cursor; a long text scrolls to it, at any size', () => {
    const text = Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n');
    const pl = placer(text, text.length);
    expect(show(pl)).toContain('line 59');
    pl.mouse({ x: 0, y: 0, button: 0, wheel: -1 } as never);
    const d = show(pl).split('\n');
    const y = d.findIndex((l) => l.includes('line 50'));
    pl.mouse({ x: d[y]!.indexOf('line 50') + 5, y, button: 0, wheel: 0, release: false, drag: false } as never);
    expect(pl.pos).toBe(text.indexOf('line 50') + 5);
    for (const [c, r] of [[20, 8], [10, 5], [3, 2], [200, 60]] as const) expect(() => show(pl, c, r)).not.toThrow();
  });

  it('control characters in the text never reach the screen', () => {
    expect(show(placer('a\x1b[31mb\x07', 0))).toContain('a·[31mb·');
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

describe('in the inspector', () => {
  const open = (raw: object = FLOW) => {
    const h = editorHarness(savedFile(raw), { cols: 150, rows: 45 });
    apps.push(h);
    return h;
  };
  const at = (h: Harness, id: string, key: string) => {
    h.a.openInspector(id);
    h.a.mode.field = h.a.fieldsOf(h.a.doc.node(id)).findIndex((f: { key: string }) => f.key === key);
  };
  const type = async (h: Harness, s: string) => {
    for (const c of s) await h.key(ch(c));
  };

  it('v, search, Enter, move, Enter: one undo step; the next one goes in after it', async () => {
    const h = open();
    const before = h.a.doc.text();
    at(h, 'code', 'prompt');
    expect(h.dump()).toContain('[v] insert a variable');
    await type(h, 'v');
    expect(h.dump()).toContain('Insert a variable into code.prompt');
    await type(h, 'plan path');
    await h.key(named('enter'));
    expect(h.dump()).toContain('Where in code.prompt?  {{nodes.plan.path}}');
    await h.key(named('left'));
    await h.key(named('left'));
    await h.key(named('enter'));
    expect(h.a.doc.node('code').prompt).toBe('Do {{nodes.plan.path}}it');
    expect(h.a.mode.kind).toBe('inspect');
    await type(h, 'viter');
    await h.key(named('enter'));
    await h.key(named('enter'));
    expect(h.a.doc.node('code').prompt).toBe('Do {{nodes.plan.path}}{{iter}}it');
    await h.esc();
    await type(h, 'u');
    expect(h.a.doc.node('code').prompt).toBe('Do {{nodes.plan.path}}it');
    await type(h, 'u');
    expect(h.a.doc.text()).toBe(before);
    await type(h, 'U');
    expect(h.a.doc.node('code').prompt).toBe('Do {{nodes.plan.path}}it');
  });

  it('by mouse, pasted search and all; Esc at either step changes nothing', async () => {
    const h = open();
    const before = h.a.doc.text();
    at(h, 'check', 'cmd');
    const bar = h.dump().split('\n');
    const y = bar.findIndex((l) => l.includes('[v] insert'));
    h.click({ x: bar[y]!.indexOf('[v]') + 1, y });
    await new Promise((r) => setTimeout(r, 5));
    expect(h.a.mode.kind).toBe('refs');
    h.a.onPaste('WF_REF_CODE');
    const d = h.dump().split('\n');
    const ry = d.findIndex((l) => l.includes(' $WF_REF_CODE'));
    h.click({ x: d[ry]!.indexOf('$WF_REF_CODE') + 1, y: ry });
    expect(h.a.mode.placer.ref).toBe('$WF_REF_CODE');
    await h.esc();
    expect(h.a.mode.kind).toBe('inspect');
    await type(h, 'v');
    await h.esc();
    expect([h.a.mode.kind, h.a.doc.text()]).toEqual(['inspect', before]);
  });

  it('goes straight into an empty field; says no on a field without variables', async () => {
    const h = open();
    at(h, 'code', 'reentry_prompt');
    h.a.doc.setNodeField('code', 'reentry_prompt', undefined);
    await type(h, 'vfeedback');
    await h.key(named('enter'));
    expect(h.a.doc.node('code').reentry_prompt).toBe('{{feedback}}');
    at(h, 'code', 'session');
    await type(h, 'v');
    expect(h.a.mode.kind).toBe('inspect');
    expect(h.dump()).toContain('session takes no variables');
  });

  it('lets go of the field when the editor pane closes, even if its file cannot be read back', async () => {
    const h = open();
    const before = process.env.REX_BLOCK;
    process.env.REX_BLOCK = 'b-editor';
    let file = '';
    let there = true;
    h.a.rex = { sessionOf: async () => 's1', newSplit: async (_s: string, _b: string, o: { argv: string[] }) => ((file = o.argv[3]!), { block_ids: ['ed'] }), focus: async () => undefined, blockExists: async () => there };
    try {
      at(h, 'code', 'prompt');
      await h.key(named('enter'));
      await vi.waitFor(() => expect(h.a.inEditor.has('code.prompt')).toBe(true));
      fs.chmodSync(file, 0);
      there = false;
      await vi.waitFor(() => expect(h.dump()).toContain('code.prompt not applied'), 5000);
      expect(h.a.inEditor.size).toBe(0);
      at(h, 'code', 'prompt');
      await type(h, 'v');
      expect(h.a.mode.kind).toBe('refs');
    } finally {
      if (before === undefined) delete process.env.REX_BLOCK;
      else process.env.REX_BLOCK = before;
    }
  });

  it('keeps out of a field that is open in $EDITOR or changed meanwhile', async () => {
    const h = open();
    h.a.inEditor.add('code.prompt');
    at(h, 'code', 'prompt');
    await type(h, 'v');
    expect(h.dump()).toContain('is open in your editor');
    h.a.inEditor.clear();
    await type(h, 'viter');
    await h.key(named('enter'));
    h.a.doc.setNodeField('code', 'prompt', 'other text');
    await h.key(named('enter'));
    expect(h.a.doc.node('code').prompt).toBe('other text');
    expect(h.dump()).toContain('nothing was inserted');
  });

  it('draws at any size', async () => {
    const h = open();
    at(h, 'report', 'template');
    await type(h, 'v');
    for (const [c, r] of [[80, 24], [40, 12], [12, 6], [4, 3]] as const) {
      h.a.scr.resize(c, r);
      expect(() => h.a.render()).not.toThrow();
    }
    h.a.scr.resize(80, 24);
    expect(h.dump()).toContain('Search:');
  });
});
