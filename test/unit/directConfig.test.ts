/**
 * UX.2 in the editor: one click opens one form, everything ordinary is set in it with the mouse or the
 * keyboard, and the graph has the whole pane. Raw SGR mouse bytes into an EditorApp with no terminal.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PRESETS } from '../../src/canvas/presets.ts';
import { generateWorkflow } from '../../src/cli/new.ts';
import { type Harness, afterAutosave, ch, editorHarness, launchSetup, named, savedFile, toolCell, until } from './helpers/editorHarness.ts';

let apps: Harness[] = [];
const prevBlock = process.env.REX_BLOCK;
delete process.env.REX_BLOCK; // never the live server's panes
afterEach(() => {
  for (const h of apps) h.close();
  apps = [];
  if (prevBlock === undefined) delete process.env.REX_BLOCK;
  else process.env.REX_BLOCK = prevBlock;
  delete process.env.REX_BLOCK;
});
const WF = {
  version: 1,
  name: 'mine',
  agents: { lead: { provider: 'claude', effort: 'high' } },
  nodes: [
    { id: 'start', type: 'start' },
    { id: 'plan', type: 'agent', agent: 'lead', prompt: 'Plan {{run.input}}' },
    { id: 'code', type: 'agent', agent: 'lead', prompt: 'Do it', verdicts: ['done', 'changes'] },
    { id: 'ok', type: 'gate' },
    { id: 'done', type: 'end' },
  ],
  edges: [
    { from: 'start.out', to: 'plan' },
    { from: 'plan.done', to: 'code' },
    { from: 'code.done', to: 'ok', label: 'Ready' },
    { from: 'code.changes', to: 'plan', loop: true, max_traversals: 3, label: 'Again' },
    { from: 'ok.approved', to: 'done' },
    { from: 'ok.rejected', to: 'code', loop: true, max_traversals: 2 },
  ],
};
const open = (wf: object = WF, o: { cols?: number; rows?: number; toolbox?: boolean } = {}): Harness => {
  const h = editorHarness(savedFile(wf), { cols: 110, rows: 45, ...o });
  apps.push(h);
  return h;
};
const ctrl = (c: string) => ({ kind: 'char' as const, ch: c, ctrl: true, alt: false });
const edges = (h: Harness): string[] => h.a.doc.json.edges.map((e: { from: string; to: string }) => `${e.from}->${e.to}`);
const undoDepth = (h: Harness): number => h.a.doc.history.undoStack.length;
const draft = (h: Harness, id: string) => h.a.form.view.model.draft.node(id);
/** Choose the row with `text` in the open list. */
const choose = (h: Harness, text: string) => h.click(h.textCell(` ${text}`, h.a.form.view.picker.title));

describe('one click, one form', () => {
  it('a click on any step opens its form in place of every menu; Esc closes it and changes nothing', async () => {
    const h = open();
    const before = h.a.doc.text();
    for (const n of WF.nodes) {
      h.click(h.cellOf(n.id));
      expect(h.a.mode.kind, n.id).toBe('form');
      expect(h.a.view.selected).toBe(n.id);
      expect(h.formText()).toContain(`${n.id} · `);
      await h.esc();
      expect(h.a.mode.kind).toBe('normal');
    }
    // A double click opens it once, and its second half is for nothing in the form.
    h.dblclick(h.cellOf('plan'));
    expect(h.a.mode.kind).toBe('form');
    expect(h.a.form.view.model.dirty).toBe(false);
    expect(h.a.doc.text()).toBe(before);
    expect(undoDepth(h)).toBe(0);
  });

  it('a popup at normal widths, a drawer from 145 columns; both stay inside any pane', () => {
    for (const [cols, rows] of [[40, 12], [80, 24], [100, 40], [144, 45], [145, 45], [200, 50]] as const) {
      const h = open(WF, { cols, rows });
      h.a.openForm('code');
      h.a.render();
      const r = h.a.form.view.rect;
      expect(r.x, `${cols}`).toBeGreaterThanOrEqual(0);
      expect(r.x + r.w).toBeLessThanOrEqual(cols);
      expect(r.y + r.h).toBeLessThanOrEqual(rows);
      expect(!!h.a.layout().drawer, `${cols}`).toBe(cols >= 145);
      if (cols >= 145) expect(r.x + r.w).toBe(cols);
      expect(h.formText()).toContain('[ Apply ]');
      expect(h.formText()).toContain('[ Cancel ]');
    }
  });

  it('beside the drawer the graph still answers: a click on another step goes to that one', () => {
    const h = open(WF, { cols: 180 });
    h.click(h.cellOf('plan'));
    h.click(h.cellOf('code'));
    expect(h.a.form.id).toBe('code');
  });

  it('empty canvas closes the form; one with changes says so first and keeps them until the next time', async () => {
    const h = open();
    h.click(h.cellOf('plan'));
    h.click({ x: 1, y: 40 });
    expect(h.a.mode.kind).toBe('normal');
    h.click(h.cellOf('plan'));
    h.click(h.textCell('○ Manual'));
    h.click({ x: 1, y: 40 });
    expect(h.a.mode.kind).toBe('form');
    expect(h.formText()).toMatch(/not applied|changes/i);
    h.click(h.textCell('[ Apply ]'));
    expect(h.a.mode.kind).toBe('normal');
    expect(h.a.doc.node('plan').agent).toEqual({ use: 'lead', mode: 'manual' });
  });

  it('Esc leaves a list first, then the form', async () => {
    const h = open();
    h.a.openForm('plan');
    await h.use('pick:model');
    expect(h.a.form.view.picker).toBeTruthy();
    await h.esc();
    expect(h.a.form.view.picker).toBeNull();
    expect(h.a.mode.kind).toBe('form');
    await h.esc();
    expect(h.a.mode.kind).toBe('normal');
  });
});

describe('controls', () => {
  it('pills are set by one click each; Apply saves them all as one undo step', async () => {
    const h = open();
    const before = h.a.doc.text();
    h.click(h.cellOf('plan'));
    h.click(h.textCell('○ xhigh'));
    h.click(h.textCell('○ Manual'));
    expect(h.dump()).toContain('● xhigh');
    expect(h.dump()).toContain('● Manual');
    expect(h.a.doc.text()).toBe(before);
    h.click(h.textCell('[ Apply ]'));
    expect(h.a.doc.node('plan').agent).toEqual({ use: 'lead', effort: 'xhigh', mode: 'manual' });
    expect(undoDepth(h)).toBe(1);
    await afterAutosave();
    expect(h.saved().nodes[1].agent).toEqual({ use: 'lead', effort: 'xhigh', mode: 'manual' });
    h.click(h.cellOf('plan'));
    h.click(h.textCell('[ Reset ]', 'Effort'));
    h.click(h.textCell('[ Reset ]', 'Permissions'));
    h.click(h.textCell('[ Apply ]'));
    expect(h.a.doc.text()).toBe(before);
  });

  it('the cursor always stands on a control that is there', async () => {
    const h = open({ ...WF, nodes: WF.nodes.map((n) => (n.id === 'code' ? { ...n, session: 'reuse:plan' } : n)) });
    h.a.openForm('code');
    expect(h.value(h.a.form.view.focus)).toBe('plan');
    await h.use('sec:outs');
    await h.fill('name:changes', 'more');
    await h.esc(); // takes the new name, and asks about the changes
    expect(h.a.mode.kind).toBe('form');
    h.a.render();
    expect(h.a.form.view.focus).toBe('name:more');
  });

  it('text is typed in its box, with the cursor where it was clicked', async () => {
    const h = open();
    h.click(h.cellOf('plan'));
    h.click(h.textCell('plan', 'Step name'));
    const c = h.textCell('plan', 'Step name');
    h.click({ x: c.x + 1, y: c.y }); // before the "a"
    for (const k of [ch('x'), named('right'), ch('y')]) await h.key(k);
    expect(h.value('id')).toBe('plxayn');
    for (const k of [named('backspace'), named('left'), named('backspace')]) await h.key(k);
    expect(h.value('id')).toBe('plan');
  });

  it('what is wrong stands beside its control for as long as it is, and holds Apply back', async () => {
    const h = open();
    h.a.openForm('plan');
    await h.fill('id', 'code');
    await h.key(ctrl('s'));
    expect(h.a.mode.kind).toBe('form');
    for (let i = 0; i < 3; i++) {
      const lines = h.dump().split('\n');
      const y = lines.findIndex((l) => l.includes('Step name'));
      expect(lines[y + 1]).toMatch(/✗ .*code/);
      await h.key(named('tab'));
    }
    await h.fill('id', 'planner');
    expect(h.formText()).not.toContain('✗');
    await h.key(ctrl('s'));
    expect(edges(h)).toContain('planner.done->code');
  });

  it('every step type can be set up with no bottom-line prompt, no JSON and no numbered list of fields', async () => {
    const wf = {
      ...WF,
      nodes: [...WF.nodes, { id: 'sh', type: 'shell', cmd: 'true' }, { id: 'all', type: 'join' }, { id: 'rep', type: 'report', template: 'R' }],
      edges: [...WF.edges, { from: 'code.error', to: 'sh' }, { from: 'sh.ok', to: 'all' }, { from: 'all.out', to: 'rep' }, { from: 'rep.out', to: 'done' }],
    };
    const h = open(wf, { rows: 60 });
    for (const n of wf.nodes) {
      h.a.openForm(n.id);
      const v = h.a.form.view;
      for (const s of v.stops().map((q: any) => q.item).filter((i: any) => i.kind === 'section')) await h.use(s.key);
      for (const s of v.stops().map((q: any) => q.item)) {
        if (['agent', 'saveAgent', 'copyAgent', 'editAgent', 'apply', 'cancel', 'delete'].includes(s.key) || s.kind === 'section') continue;
        if (!v.stops().some((q: any) => q.item.key === s.key)) continue; // gone with an earlier change
        v.focus = s.key;
        await h.key(named(s.kind === 'text' || s.kind === 'area' ? 'down' : 'enter'));
        expect(h.a.mode.kind, `${n.id} ${s.key}`).toBe('form');
        if (v.picker) await h.esc();
        const t = h.formText();
        expect(t, `${n.id} ${s.key}`).not.toMatch(/\[[1-9]\] |[{,]\s*"[a-z_]+":/);
      }
      h.a.dropForm();
    }
  });

  it('the agent library opens from the form and comes back to it', async () => {
    const h = open();
    h.a.openForm('plan');
    await h.use('agent');
    expect(h.a.mode.kind).toBe('agents');
    await h.esc();
    expect(h.a.mode.kind).toBe('form');
    await h.use('agent');
    const codex = h.textCell('codex', 'Agent for plan');
    h.click(codex);
    if (h.a.mode.kind === 'agents') await h.key(named('enter'));
    expect(h.a.mode.kind).toBe('form');
    expect(h.a.doc.node('plan').agent).toBe('lead');
    expect(h.a.form.view.model.dirty).toBe(true);
  });
});

describe('long text in the form', () => {
  it('several lines, pasted at the cursor, and a variable put where the cursor is', async () => {
    const h = open();
    h.a.openForm('code');
    h.click(h.textCell('Do it'));
    expect(h.a.form.view.focus).toBe('prompt');
    await h.key(named('enter'));
    h.a.onPaste('first\r\nsecond\x1b[31m\tend');
    const t = h.value('prompt') as string;
    expect(t.replace('\n', '')).toContain('first\nsecond');
    expect(t).not.toMatch(/[\x1b\r]/);
    // The cursor goes to the start of what was written; the variable lands there.
    await h.key(named('up'));
    await h.key({ kind: 'char', ch: 'a', ctrl: true, alt: false });
    await h.use('var:prompt');
    expect(h.a.form.view.picker.title).toContain('Insert a variable');
    for (const x of 'run.input') await h.key(ch(x));
    await h.key(named('enter'));
    expect(h.a.form.view.picker).toBeNull();
    expect(h.a.form.view.focus).toBe('prompt');
    expect(h.value('prompt')).toMatch(/\{\{run\.input\}\}/);
    await h.key(ctrl('s'));
    expect(h.a.doc.node('code').prompt).toContain('{{run.input}}');
    expect(h.a.doc.node('code').prompt.split('\n').length).toBeGreaterThan(1);
    expect(undoDepth(h)).toBe(1);
  });

  it('a variable goes in after the space typed before it, also in an optional text', async () => {
    const h = open();
    h.a.openForm('ok');
    await h.use('sec:more');
    await h.fill('confirm_label', 'Ship ');
    await h.use('var:confirm_label');
    for (const x of 'run.id') await h.key(ch(x));
    await h.key(named('enter'));
    expect(h.value('confirm_label')).toBe('Ship {{run.id}}');
  });

  it('a text longer than its box scrolls to the cursor and with the wheel', async () => {
    const h = open();
    h.a.openForm('code');
    h.a.form.view.focus = 'prompt';
    h.a.onPaste(Array.from({ length: 60 }, (_, i) => `\nline ${i}`).join(''));
    expect(h.dump()).toContain('line 59');
    expect(h.dump()).not.toContain('Do it');
    const at = h.textCell('line 58');
    for (let i = 0; i < 30; i++) h.wheel(at, -1);
    expect(h.dump()).toContain('Do it');
    expect(h.a.mode.kind).toBe('form');
  });

  it('Preview shows the prompt with its variables explained', async () => {
    const h = open();
    h.a.openForm('plan');
    h.click(h.textCell('[ Preview ]'));
    expect(h.formText()).toMatch(/Plan ‹[^›]+›/);
    h.click(h.textCell('[ Hide preview ]'));
    expect(h.formText()).not.toContain('‹');
  });
});

describe('outcomes and routing in the form', () => {
  it('a new verdict, where it goes and how often, by mouse, in one undo step', async () => {
    const h = open(WF, { rows: 60 });
    const before = h.a.doc.text();
    h.click(h.cellOf('code'));
    h.click(h.textCell('▸ Outputs & routing'));
    h.click(h.textCell('[ + Add outcome ]'));
    await h.fill('name:outcome_1', 'replan');
    await h.key(named('tab'));
    h.a.render();
    await h.use('new:replan');
    choose(h, 'plan');
    expect(draft(h, 'code').verdicts).toEqual(['done', 'changes', 'replan']);
    await h.fill('max:code.replan->plan', '4');
    await h.key(named('tab'));
    await h.use('ex:code.replan->plan');
    choose(h, 'ok');
    expect(h.a.doc.text()).toBe(before);
    h.click(h.textCell('[ Apply ]'));
    expect(h.a.doc.edge('code.replan->plan')).toMatchObject({ loop: true, max_traversals: 4, on_exhausted: 'ok' });
    expect(undoDepth(h)).toBe(1);
    await h.key(ch('u'));
    expect(h.a.doc.text()).toBe(before);
  });

  it('gate choices likewise', async () => {
    const h = open(WF, { rows: 60 });
    const before = h.a.doc.text();
    h.click(h.cellOf('ok'));
    await h.fill('label:approved', 'Ship it');
    h.click(h.textCell('○ Note required', 'Choice 2'));
    await h.use('to:ok.rejected->code');
    choose(h, 'plan');
    h.click(h.textCell('[ Apply ]'));
    expect(h.a.doc.node('ok').choices).toMatchObject([{ id: 'approved', label: 'Ship it' }, { id: 'rejected', note: 'required' }]);
    expect(edges(h)).toContain('ok.rejected->plan');
    expect(undoDepth(h)).toBe(1);
    await h.key(ch('u'));
    expect(h.a.doc.text()).toBe(before);
  });

  it('a click on the name of a line opens its own small form beside it', async () => {
    const h = open(WF, { cols: 160 });
    await h.key(ch('a')); // loops show for the selected step, or all of them
    h.click(h.textCell('Again'));
    expect(h.a.form.id).toBe('code.changes->plan');
    expect(h.a.layout().drawer).toBeFalsy();
    await h.fill('label', 'Once more');
    await h.fill('max:code.changes->plan', '6');
    await h.key(named('tab'));
    await h.use('ex:code.changes->plan');
    choose(h, 'done');
    await h.use('apply');
    expect(h.a.doc.edge('code.changes->plan')).toMatchObject({ label: 'Once more', max_traversals: 6, on_exhausted: 'done' });
    expect(undoDepth(h)).toBe(1);
    h.click(h.textCell('Once more'));
    h.click(h.textCell('[ Delete line ]'));
    expect(h.a.doc.edge('code.changes->plan')).toBeUndefined();
    await h.key(ch('u'));
    expect(h.a.doc.edge('code.changes->plan')).toBeTruthy();
  });

  it('a double-click on ✕ drops one outcome, not the next one too', async () => {
    const h = open({ ...WF, nodes: WF.nodes.map((n) => (n.id === 'code' ? { ...n, verdicts: ['done', 'changes', 'two', 'three'] } : n)) }, { rows: 60 });
    h.a.openForm('code');
    await h.use('sec:outs');
    h.dblclick(h.textCell('✕', 'two'));
    expect(draft(h, 'code').verdicts).toHaveLength(3);
  });
});

describe('open panes in the form', () => {
  it('lists them in the form; the picked one gives provider and slot, and its id is never saved', async () => {
    process.env.REX_BLOCK = 'b-editor';
    const { h } = launchSetup(WF);
    apps.push(h);
    h.a.openForm('plan');
    h.click(h.textCell('○ Existing pane'));
    await until(() => h.a.form.view.model.panes);
    expect(h.formText()).toContain('Codex');
    expect(h.formText()).not.toContain('zsh'); // no agent runs there
    expect(h.formText()).not.toMatch(/Permissions|Effort|Workspace/);
    await h.use('pane:b-cx');
    await h.use('apply');
    expect(h.a.doc.node('plan')).toMatchObject({ target: 'attach', slot: 'codex' });
    expect(h.a.doc.agentOf('plan').provider).toBe('codex');
    expect(h.a.message.text).toBe('run with --bind codex=b-cx');
    expect(h.a.doc.text()).not.toMatch(/b-cx|b-cl/);
  });

  it('Apply names no pane to bind once the step runs another provider than the picked one', async () => {
    process.env.REX_BLOCK = 'b-editor';
    const { h } = launchSetup(WF);
    apps.push(h);
    h.a.openForm('plan');
    h.click(h.textCell('○ Existing pane'));
    await until(() => h.a.form.view.model.panes);
    await h.use('pane:b-cx');
    h.click(h.textCell('○ Claude'));
    await h.use('apply');
    expect(h.a.doc.agentOf('plan').provider).toBe('claude');
    expect(h.a.message.text).not.toContain('--bind');
  });

  it('outside Rex it says there are none, and the slot can still be named', async () => {
    const h = open();
    h.a.openForm('plan');
    h.click(h.textCell('○ Existing pane'));
    await until(() => h.a.form.view.model.panes);
    expect(h.formText()).toContain('none: start an agent');
    await h.fill('slot', 'planner');
    await h.use('apply');
    expect(h.a.doc.node('plan')).toMatchObject({ target: 'attach', slot: 'planner' });
  });

  it('Reuse earlier step takes the step from a list', async () => {
    const h = open();
    h.a.openForm('code');
    h.click(h.textCell('○ Reuse earlier step'));
    expect(h.formText()).toMatch(/Earlier step \[ plan ▾ \]/);
    await h.use('apply');
    expect(h.a.doc.node('code').session).toBe('reuse:plan');
  });
});

describe('the pane belongs to the graph', () => {
  it('no toolbox by default: the graph has the whole width, with one key to add', () => {
    for (const cols of [60, 80, 120, 200]) {
      const h = open(WF, { cols, rows: 30 });
      const L = h.a.layout();
      expect(L.toolbox.state).toBe('closed');
      expect([L.graph.x, L.graph.w]).toEqual([1, cols - 2]);
      expect(h.dump().split('\n')[L.barRow]).toContain('+ add');
      expect(L.drawer).toBeFalsy();
    }
  });

  it('+ → a kind of step: into the line after the selected step, or before it, or unconnected', async () => {
    const h = open();
    h.select('plan');
    h.click(h.textCell('+ add'));
    expect(h.a.mode).toMatchObject({ kind: 'add', place: 0 });
    expect(h.a.mode.places.map((p: any) => p.line)).toEqual(['plan.done->code', 'start.out->plan', null]);
    for (const p of PRESETS) expect(h.dump(), p.label).toContain(p.label);
    h.click(h.textCell(PRESETS.find((p) => p.id === 'command')!.label, 'plan.done'));
    expect(edges(h)).toEqual(expect.arrayContaining(['plan.done->command_1', 'command_1.ok->code']));
    expect(h.a.view.selected).toBe('command_1');
    expect(undoDepth(h)).toBe(1);
    // Tab goes through the places: before it, then on its own.
    const command = ch(String((PRESETS.findIndex((p) => p.id === 'command') + 1) % 10));
    for (const k of [ch('+'), named('tab'), command]) await h.key(k);
    expect(edges(h)).toEqual(expect.arrayContaining(['plan.done->command_2', 'command_2.ok->command_1']));
    await h.key(ch('u'));
    h.select('command_1');
    for (const k of [ch('+'), named('tab'), named('tab')]) await h.key(k);
    expect(h.a.mode.places[h.a.mode.place].line).toBeNull();
    await h.key(command);
    expect(h.a.doc.node('command_2')).toBeTruthy();
    expect(edges(h).some((e) => e.includes('command_2'))).toBe(false);
  });

  it('a step dragged out of the open list goes onto the line it is dropped on', () => {
    const h = open();
    h.select('done');
    h.click(h.textCell('+ add'));
    h.a.render();
    const from = h.textCell(PRESETS.find((p) => p.id === 'command')!.label);
    h.drag(from, h.edgeCell('ok.approved->done'));
    expect(edges(h)).toEqual(expect.arrayContaining(['ok.approved->command_1', 'command_1.ok->done']));
    expect(h.a.mode.kind).toBe('normal');
  });

  it('t keeps the toolbox open for those who want it, and drags out of it work as before', async () => {
    const h = open();
    await h.key(ch('t'));
    const L = h.a.layout();
    expect(L.toolbox.state).toBe('open');
    expect(L.graph.x).toBe(L.toolbox.w + 1);
    h.drag(toolCell(h, 'command'), h.edgeCell('ok.approved->done'));
    expect(edges(h)).toContain('ok.approved->command_1');
    await h.key(ch('t'));
    expect(h.a.layout().graph.x).toBe(1);
  });

  it('the chrome over the graph has one line: the hairline under the header', () => {
    const h = open(generateWorkflow('discuss', {}), { cols: 140 });
    const L = h.a.layout();
    const over = h.dump().split('\n').slice(0, L.graph.y);
    expect(over[1]).toBe('─'.repeat(140));
    expect(over[0]! + over[2]!).not.toMatch(/[─│╭╮╰╯]/);
  });
});

it('nothing of a form reaches the disk but through Apply', async () => {
  const h = open();
  const disk = fs.readFileSync(h.a.o.file, 'utf8');
  h.a.openForm('plan');
  await h.fill('prompt', 'changed');
  await afterAutosave();
  expect(fs.readFileSync(h.a.o.file, 'utf8')).toBe(disk);
  expect(fs.existsSync(path.join(path.dirname(path.dirname(h.a.o.file)), 'agents'))).toBe(false);
});
