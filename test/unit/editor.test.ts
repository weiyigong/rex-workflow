import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { autoLayout } from '../../src/canvas/autoLayout.ts';
import { WorkflowDoc, renameTemplateRefs } from '../../src/canvas/editor.ts';
import { EditorApp, parseMaxTraversals } from '../../src/canvas/editorApp.ts';
import { History } from '../../src/canvas/history.ts';
import { inspectorFields, parseFieldInput } from '../../src/canvas/inspector.ts';
import { type Key, Term } from '../../src/canvas/term.ts';

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-ed-')), '.rex-wf', 'workflows', 'mine.json');
const opts = { forkProviders: ['claude'] as const };

/** M3a acceptance (model half): a 5-node workflow with a loop and a gate, from scratch. */
function author(doc: WorkflowDoc) {
  doc.deleteEdge('start.out->done');
  const coder = doc.addNode('agent', { x: 120, y: 40 }, 'coder');
  doc.setNodeField(coder, 'prompt', 'Implement: {{run.input}}');
  const test = doc.addNode('shell', { x: 260, y: 40 }, 'test');
  doc.setNodeField(test, 'cmd', 'npm test');
  doc.setNodeField(test, 'role', 'test');
  doc.setNodeField(test, 'cwd', 'integration'); // role: test qualifies the integration SHA
  const gate = doc.addNode('gate', { x: 400, y: 40 }, 'review');
  doc.connect('start', 'out', coder);
  doc.connect(coder, 'done', test);
  doc.connect(test, 'ok', gate);
  const back = doc.connect(test, 'fail', coder);
  doc.connect(gate, 'approved', 'done');
  const back2 = doc.connect(gate, 'rejected', coder);
  return { back, back2 };
}

describe('WorkflowDoc (M3a editing model)', () => {
  it('authors a 5-node workflow with a loop and a gate from scratch; it validates and saves', () => {
    const file = tmpFile();
    const doc = WorkflowDoc.create(file, 'mine', opts);
    const { back, back2 } = author(doc);
    expect(back).toEqual({ edge: 'test.fail->coder', loop: true });
    expect(back2.loop).toBe(true);
    expect(doc.edge('test.fail->coder')).toMatchObject({ loop: true, max_traversals: 3 });
    const v = doc.validate();
    expect(v.diagnostics.filter((d) => d.level === 'error')).toEqual([]);
    expect(v.ok).toBe(true);
    expect(doc.json.nodes).toHaveLength(5);
    doc.save();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).edges).toHaveLength(6);
    expect(doc.dirty).toBe(false);
  });

  it('L auto-layout is one undo step and undo restores every position', () => {
    const doc = WorkflowDoc.create(tmpFile(), 'mine', opts);
    author(doc);
    const before = JSON.stringify(doc.json.nodes.map((n) => n.ui));
    doc.autoLayout();
    const after = doc.json.nodes.map((n) => n.ui as { x: number; y: number });
    expect(JSON.stringify(after)).not.toBe(before);
    // ranks go left to right: start < coder < test < review < done
    const x = (id: string) => (doc.node(id)!.ui as { x: number }).x;
    expect(x('start')).toBeLessThan(x('coder'));
    expect(x('coder')).toBeLessThan(x('test'));
    expect(x('test')).toBeLessThan(x('review'));
    expect(x('review')).toBeLessThan(x('done'));
    expect(doc.undo()).toBe(true);
    expect(JSON.stringify(doc.json.nodes.map((n) => n.ui))).toBe(before);
    expect(doc.redo()).toBe(true);
    expect(JSON.stringify(doc.json.nodes.map((n) => n.ui))).toBe(JSON.stringify(after));
  });

  it('a drag (many moves) is one undo step; seal starts a new one', () => {
    const doc = WorkflowDoc.create(tmpFile(), 'mine', opts);
    const start = doc.node('start')!.ui;
    for (let i = 1; i <= 10; i++) doc.moveNode('start', 16 + i * 8, 40);
    doc.seal();
    doc.moveNode('start', 500, 500);
    doc.undo();
    expect(doc.node('start')!.ui).toEqual({ x: 96, y: 40 });
    doc.undo();
    expect(doc.node('start')!.ui).toEqual(start);
    expect(doc.undo()).toBe(false);
  });

  it('delete and rename keep references consistent', () => {
    const doc = WorkflowDoc.create(tmpFile(), 'mine', opts);
    author(doc);
    doc.setEdgeField('test.fail->coder', 'on_exhausted', 'review');
    doc.renameNode('review', 'gate1');
    expect(doc.edge('test.fail->coder')!.on_exhausted).toBe('gate1');
    expect(doc.edge('test.ok->gate1')).toBeDefined();
    expect(doc.edge('gate1.approved->done')).toBeDefined();
    doc.deleteNode('gate1');
    expect(doc.json.edges.some((e) => e.from.startsWith('gate1.') || e.to === 'gate1')).toBe(false);
    expect(doc.edge('test.fail->coder')!.on_exhausted).toBeUndefined();
    expect(doc.orphans()).toEqual(new Set(['done']));
  });

  it('rejects bad edits', () => {
    const doc = WorkflowDoc.create(tmpFile(), 'mine', opts);
    expect(() => doc.addNode('start', { x: 0, y: 0 })).toThrow(/one start/);
    expect(() => doc.addNode('agent', { x: 0, y: 0 }, 'Bad-Id')).toThrow(/invalid node id/);
    expect(() => doc.connect('done', 'out', 'start')).toThrow();
    expect(() => doc.connect('start', 'nope', 'done')).toThrow(/no port/);
    expect(() => doc.connect('start', 'out', 'done')).toThrow(/already exists/);
  });

  it('two-way sync: reloads outside edits when clean, reports a conflict when both changed', async () => {
    const file = tmpFile();
    const doc = WorkflowDoc.create(file, 'mine', opts);
    doc.save();
    const other = JSON.parse(fs.readFileSync(file, 'utf8'));
    other.description = 'edited elsewhere';
    await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(file, JSON.stringify(other, null, 2) + '\n');
    expect(doc.syncFromDisk()).toBe('reloaded');
    expect(doc.json.description).toBe('edited elsewhere');
    expect(doc.syncFromDisk()).toBe('unchanged');
    doc.moveNode('start', 1, 1);
    other.description = 'again';
    await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(file, JSON.stringify(other, null, 2) + '\n');
    expect(doc.syncFromDisk()).toBe('conflict');
    expect(doc.json.description).toBe('edited elsewhere');
  });

  it('diagnostics are grouped by node for inline markers', () => {
    const doc = WorkflowDoc.create(tmpFile(), 'mine', opts);
    doc.addNode('agent', { x: 0, y: 0 }, 'lonely');
    doc.setNodeField('lonely', 'prompt', '');
    const by = doc.diagnosticsByTarget();
    expect([...by.keys()]).toContain('lonely');
  });
});

describe('History', () => {
  it('coalesces by tag and clears redo on a new change', () => {
    const h = new History();
    h.record('a', 't');
    h.record('b', 't');
    expect(h.undo('c')).toBe('a');
    expect(h.redo('a')).toBe('c');
    h.record('c');
    expect(h.canRedo).toBe(false);
  });
});

describe('autoLayout', () => {
  it('centres columns and keeps boxes apart', () => {
    const pos = autoLayout(
      [
        { id: 's', type: 'start', label: 's' },
        { id: 'a', type: 'agent', label: 'a' },
        { id: 'b', type: 'agent', label: 'b' },
        { id: 'j', type: 'join', label: 'j' },
      ],
      [
        { id: '1', from: 's', port: 'out', to: 'a', loop: false },
        { id: '2', from: 's', port: 'out', to: 'b', loop: false },
        { id: '3', from: 'a', port: 'done', to: 'j', loop: false },
        { id: '4', from: 'b', port: 'done', to: 'j', loop: false },
      ],
    );
    expect(pos.get('a')!.x).toBe(pos.get('b')!.x);
    expect(Math.abs(pos.get('a')!.y - pos.get('b')!.y)).toBeGreaterThanOrEqual(6 * 20);
    expect(pos.get('s')!.x).toBeLessThan(pos.get('a')!.x);
  });
});

// ---------------------------------------------------------------------------
// Review fixes: file sync never loses an outside edit; rename keeps refs; inspector edits
// ---------------------------------------------------------------------------

const tick = () => new Promise((r) => setTimeout(r, 20)); // a distinct mtime for the next write
const fourSpaces = (v: unknown) => JSON.stringify(v, null, 4); // another writer's formatting, no final newline

/** A two-agent workflow whose second agent refers to the first by template and node_ref. */
function refWorkflow(doc: WorkflowDoc) {
  doc.deleteEdge('start.out->done');
  doc.addNode('agent', { x: 120, y: 40 }, 'coder');
  doc.addNode('agent', { x: 240, y: 40 }, 'rev');
  doc.setNodeField('rev', 'prompt', 'Review {{nodes.coder.path}} and {{ nodes.coder.diff }}; not {{nodes.coderx.path}}');
  doc.setNodeField('rev', 'data_schema', { who: { type: 'node_ref', of: ['coder', 'rev'] } });
  doc.connect('start', 'out', 'coder');
  doc.connect('coder', 'done', 'rev');
  doc.connect('rev', 'done', 'done');
}

describe('WorkflowDoc file sync (review fixes)', () => {
  it('saveIfUnchanged refuses to overwrite an outside edit made since the last sync; save() is the explicit override', async () => {
    const file = tmpFile();
    const doc = WorkflowDoc.create(file, 'mine', opts);
    doc.save();
    await tick();
    const other = { ...JSON.parse(fs.readFileSync(file, 'utf8')), description: 'outside' };
    fs.writeFileSync(file, JSON.stringify(other, null, 2) + '\n');
    doc.moveNode('start', 99, 99); // e.g. a drag released before the next 1 s poll
    expect(doc.saveIfUnchanged()).toBe('conflict');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).description).toBe('outside');
    expect(doc.syncFromDisk()).toBe('conflict'); // the poll still sees it: nothing was recorded as synced
    expect(doc.syncFromDisk()).toBe('conflict');
    doc.save();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).description).toBeUndefined();
    expect(doc.syncFromDisk()).toBe('unchanged');
  });

  it('saveIfUnchanged writes when the file only changed formatting, or was touched', async () => {
    const file = tmpFile();
    const doc = WorkflowDoc.create(file, 'mine', opts);
    doc.save();
    await tick();
    fs.writeFileSync(file, fourSpaces(JSON.parse(fs.readFileSync(file, 'utf8'))));
    doc.moveNode('start', 50, 50);
    expect(doc.saveIfUnchanged()).toBe('saved');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).nodes[0].ui).toEqual({ x: 50, y: 50 });
  });

  it('a reload stores the normalized text: other formatting leaves the doc clean and the next outside edit reloads too', async () => {
    const file = tmpFile();
    const doc = WorkflowDoc.create(file, 'mine', opts);
    doc.save();
    const wf = JSON.parse(fs.readFileSync(file, 'utf8'));
    await tick();
    fs.writeFileSync(file, fourSpaces({ ...wf, description: 'one' }));
    expect(doc.syncFromDisk()).toBe('reloaded');
    expect(doc.dirty).toBe(false);
    await tick();
    fs.writeFileSync(file, fourSpaces({ ...wf, description: 'two' }));
    expect(doc.syncFromDisk()).toBe('reloaded');
    expect(doc.json.description).toBe('two');
    expect(doc.dirty).toBe(false);
  });

  it('never loads JSON that is not workflow-shaped (sync, take, load); a fixed file then reloads', async () => {
    const file = tmpFile();
    const doc = WorkflowDoc.create(file, 'mine', opts);
    doc.save();
    const good = fs.readFileSync(file, 'utf8');
    for (const bad of ['{"version":1,"name":"x"}', 'null', '[]', '{"nodes":[1],"edges":[]}', '{"nodes":[{"type":"end"}],"edges":[]}', '{"nodes":[],"edges":[{"from":1}]}', '{ "nodes": [']) {
      await tick();
      fs.writeFileSync(file, bad);
      expect(doc.syncFromDisk()).toBe('conflict');
      expect(() => doc.takeDisk()).toThrow(/not valid workflow JSON/);
      expect(() => WorkflowDoc.load(file, opts)).toThrow();
      expect(doc.node('start')).toBeDefined();
      expect(doc.orphans()).toEqual(new Set());
    }
    await tick();
    fs.writeFileSync(file, good.replace('"mine"', '"fixed"'));
    expect(doc.syncFromDisk()).toBe('reloaded');
    expect(doc.json.name).toBe('fixed');
  });
});

describe('WorkflowDoc rename and field edits (review fixes)', () => {
  it('renameNode rewrites {{nodes.<id>.…}} refs and data_schema node_ref lists; the workflow stays valid', () => {
    const doc = WorkflowDoc.create(tmpFile(), 'mine', opts);
    refWorkflow(doc);
    const errors = () => doc.validate().diagnostics.filter((d) => d.level === 'error' && !d.message.includes('coderx'));
    expect(errors()).toEqual([]);
    doc.renameNode('coder', 'impl');
    expect(doc.node('rev')!.prompt).toBe('Review {{nodes.impl.path}} and {{ nodes.impl.diff }}; not {{nodes.coderx.path}}');
    expect(doc.node('rev')!.data_schema).toEqual({ who: { type: 'node_ref', of: ['impl', 'rev'] } });
    expect(errors()).toEqual([]);
    expect(doc.undo()).toBe(true);
    expect(doc.node('rev')!.prompt).toContain('{{nodes.coder.path}}');
  });

  it('renameTemplateRefs touches only nodes.<id>.… references', () => {
    expect(renameTemplateRefs('{{nodes.a.data.x}} {{nodes.ab.path}} {{run.input}} {{nodes.a}}', 'a', 'b')).toBe('{{nodes.b.data.x}} {{nodes.ab.path}} {{run.input}} {{nodes.a}}');
  });

  it('an empty id is refused (never renamed to "undefined")', () => {
    const doc = WorkflowDoc.create(tmpFile(), 'mine', opts);
    expect(() => doc.setNodeField('done', 'id', undefined)).toThrow(/id is required/);
    expect(() => doc.setNodeField('done', 'id', '  ')).toThrow(/id is required/);
    expect(() => doc.renameNode('done', '')).toThrow(/id is required/);
    expect(doc.node('undefined')).toBeUndefined();
    expect(doc.node('done')).toBeDefined();
  });

  it('object-form verdicts are edited as JSON and survive an unchanged Enter', () => {
    const verdicts = { approved: { exclusive: true }, changes: {} };
    const node = { id: 'rev', type: 'agent' as const, verdicts };
    const f = inspectorFields(node).find((x) => x.key === 'verdicts')!;
    expect(f.kind).toBe('json');
    expect(parseFieldInput(f, JSON.stringify(verdicts))).toEqual(verdicts);
    const list = inspectorFields({ id: 'a', type: 'agent', verdicts: ['done'] }).find((x) => x.key === 'verdicts')!;
    expect(list.kind).toBe('list');
    expect(parseFieldInput(list, 'done, blocked')).toEqual(['done', 'blocked']);
    expect(parseFieldInput(list, JSON.stringify(verdicts))).toEqual(verdicts); // never split into garbage
  });

  it('max traversals must be a whole number ≥ 1', () => {
    expect(() => parseMaxTraversals('0')).toThrow(/≥ 1/);
    expect(() => parseMaxTraversals('-2')).toThrow();
    expect(() => parseMaxTraversals('2.5')).toThrow();
    expect(parseMaxTraversals(' 4 ')).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// EditorApp (no terminal, no Rex): conflict handling, prompts, inspector, pixels
// ---------------------------------------------------------------------------

const ch = (c: string): Key => ({ kind: 'char', ch: c, ctrl: false, alt: false });
const named = (name: 'enter' | 'esc'): Key => ({ kind: 'key', name, shift: false });

function editorApp(file: string) {
  const log: string[] = [];
  const a = new EditorApp({ file, name: 'mine', repo: path.dirname(file), bin: '/nonexistent/rex-wf', vopts: opts, stderr: (s) => log.push(`stderr:${s}`) }) as any;
  a.term = new Term({ isTTY: false, off() {}, pause() {} } as unknown as NodeJS.ReadStream, { write: (s: string) => log.push(s), off() {} } as unknown as NodeJS.WriteStream);
  a.term.active = true; // as if entered, so leave() writes the restore sequence
  a.scr.resize(100, 30);
  a.rebuild();
  return { a, log };
}

async function outsideEdit(file: string, f: (wf: Record<string, unknown>) => void): Promise<void> {
  await tick();
  const wf = JSON.parse(fs.readFileSync(file, 'utf8'));
  f(wf);
  fs.writeFileSync(file, JSON.stringify(wf, null, 2) + '\n');
}

async function outsideWrite(file: string, text: string): Promise<void> {
  await tick();
  fs.writeFileSync(file, text);
}

const savedFile = () => {
  const file = tmpFile();
  WorkflowDoc.create(file, 'mine', opts).save();
  return file;
};

describe('EditorApp conflicts (review fixes)', () => {
  let apps: { a: any }[] = [];
  afterEach(() => {
    for (const { a } of apps) if (!a.closed) a.closed = true; // never leave a pending autosave behind
    apps = [];
  });
  const open = (file: string) => {
    const r = editorApp(file);
    apps.push(r);
    return r;
  };

  it('autosave after an outside edit enters the conflict instead of overwriting it', async () => {
    const file = savedFile();
    const { a } = open(file);
    await outsideEdit(file, (wf) => void (wf.description = 'outside'));
    a.doc.moveNode('start', 300, 300);
    a.autosave();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).description).toBe('outside');
    expect(a.conflict).toBe(true);
    expect(a.mode.kind).toBe('conflict');
  });

  it('quit with an unresolved conflict keeps the file, writes yours to a side file and says so after leaving the alt screen', async () => {
    const file = savedFile();
    const { a, log } = open(file);
    await outsideEdit(file, (wf) => void (wf.description = 'outside'));
    a.doc.moveNode('start', 300, 300);
    a.syncTick();
    expect(a.conflict).toBe(true);
    a.quit();
    const side = `${file}.canvas-conflict.json`;
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).description).toBe('outside');
    expect(JSON.parse(fs.readFileSync(side, 'utf8')).nodes[0].ui).toEqual({ x: 300, y: 300 });
    const note = log.findIndex((l) => l.startsWith('stderr:'));
    expect(log[note]).toContain(side);
    expect(log.findIndex((l) => l.includes('\x1b[?1049l'))).toBeLessThan(note);
  });

  it('quit without a conflict, but with an outside edit since the last poll, also keeps both versions', async () => {
    const file = savedFile();
    const { a, log } = open(file);
    a.doc.moveNode('start', 300, 300);
    await outsideEdit(file, (wf) => void (wf.description = 'outside'));
    a.quit();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).description).toBe('outside');
    expect(fs.existsSync(`${file}.canvas-conflict.json`)).toBe(true);
    expect(log.some((l) => l.startsWith('stderr:'))).toBe(true);
  });

  it('a clean quit saves and writes no side file', () => {
    const file = savedFile();
    const { a, log } = open(file);
    a.doc.moveNode('start', 300, 300);
    a.quit();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).nodes[0].ui).toEqual({ x: 300, y: 300 });
    expect(fs.existsSync(`${file}.canvas-conflict.json`)).toBe(false);
    expect(log.some((l) => l.startsWith('stderr:'))).toBe(false);
  });

  it('Esc leaves the conflict pending; s reopens it; a later clean reload clears it and autosave resumes', async () => {
    const file = savedFile();
    const { a } = open(file);
    await outsideWrite(file, '{ "nodes": [ broken'); // a syntax error saved elsewhere, canvas clean
    a.syncTick();
    expect(a.conflict).toBe(true);
    await a.onKey(named('esc'));
    expect(a.mode.kind).toBe('normal');
    expect(a.conflict).toBe(true);
    await a.onKey(ch('s'));
    expect(a.mode.kind).toBe('conflict');
    expect(fs.readFileSync(file, 'utf8')).toContain('broken'); // s did not write
    await a.onKey(named('esc'));
    await outsideWrite(file, JSON.stringify({ ...a.doc.json, description: 'fixed' }, null, 2));
    a.syncTick();
    expect(a.conflict).toBe(false);
    expect(a.doc.json.description).toBe('fixed');
    a.doc.moveNode('start', 200, 200);
    a.autosave();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).nodes[0].ui).toEqual({ x: 200, y: 200 });
  });

  it('the conflict also clears when the file goes back to what the canvas last saw', async () => {
    const file = savedFile();
    const { a } = open(file);
    const original = fs.readFileSync(file, 'utf8');
    a.doc.moveNode('start', 300, 300);
    await outsideEdit(file, (wf) => void (wf.description = 'outside'));
    a.syncTick();
    expect(a.conflict).toBe(true);
    await tick();
    fs.writeFileSync(file, original);
    a.syncTick();
    expect(a.conflict).toBe(false);
    expect(a.saveTimer).not.toBe(null); // our pending edit is saved again
  });

  it('R in a conflict asks for the choice and writes nothing', async () => {
    const file = savedFile();
    const { a } = open(file);
    a.doc.moveNode('start', 300, 300);
    await outsideEdit(file, (wf) => void (wf.description = 'outside'));
    a.syncTick();
    await a.onKey(named('esc'));
    await a.onKey(ch('R'));
    expect(a.mode.kind).toBe('conflict');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).description).toBe('outside');
  });

  it('R saves through the same check: an outside edit since the last poll becomes a conflict, not an overwrite', async () => {
    const file = savedFile();
    const { a } = open(file);
    a.doc.moveNode('start', 300, 300);
    await outsideEdit(file, (wf) => void (wf.description = 'outside'));
    await a.onKey(ch('R'));
    expect(a.conflict).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).description).toBe('outside');
  });

  it('r (take the file) keeps the conflict when the file cannot be read; w then writes yours', async () => {
    const file = savedFile();
    const { a } = open(file);
    a.doc.moveNode('start', 300, 300);
    await outsideWrite(file, '{ broken');
    a.syncTick();
    await expect(a.onKey(ch('r'))).rejects.toThrow(/not valid workflow JSON/);
    expect(a.conflict).toBe(true);
    expect(a.mode.kind).toBe('conflict');
    expect(a.doc.dirty).toBe(true);
    a.changed();
    expect(a.saveTimer).toBe(null); // no autosave while the conflict is open
    expect(fs.readFileSync(file, 'utf8')).toBe('{ broken');
    await a.onKey(ch('w'));
    expect(a.conflict).toBe(false);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).nodes[0].ui).toEqual({ x: 300, y: 300 });
  });

  it('r takes a readable file and clears the conflict', async () => {
    const file = savedFile();
    const { a } = open(file);
    a.doc.moveNode('start', 300, 300);
    await outsideEdit(file, (wf) => void (wf.description = 'outside'));
    a.syncTick();
    await a.onKey(ch('r'));
    expect(a.conflict).toBe(false);
    expect(a.doc.json.description).toBe('outside');
    expect(a.doc.dirty).toBe(false);
  });

  it('guard never rethrows, even when drawing the error fails', () => {
    const { a } = open(savedFile());
    a.render = () => {
      throw new Error('draw failed');
    };
    expect(() =>
      a.guard(() => {
        throw new Error('handler failed');
      }),
    ).not.toThrow();
    expect(a.message.text).toBe('handler failed');
  });
});

describe('EditorApp prompts and inspector (review fixes)', () => {
  it('clearing the id field is refused; the node keeps its id', async () => {
    const { a } = editorApp(savedFile());
    a.mode = { kind: 'inspect', node: 'done', field: 0 };
    await a.onKey(named('enter'));
    expect(a.mode).toMatchObject({ kind: 'input', buf: 'done' });
    a.mode.buf = '';
    await a.onKey(named('enter'));
    expect(a.message).toMatchObject({ text: 'id is required', error: true });
    expect(a.doc.node('done')).toBeDefined();
    expect(a.doc.node('undefined')).toBeUndefined();
    a.closed = true;
  });

  it('edge max traversals: 0 is refused, and each submitted value is its own undo step', async () => {
    const { a } = editorApp(savedFile());
    a.doc.addNode('shell', { x: 100, y: 40 }, 'sh');
    const r = a.doc.connect('sh', 'fail', 'sh');
    const prompt = async (t: string) => {
      a.oneEdgeMenu(r.edge);
      const item = a.mode.items.findIndex((i: { label: string }) => i.label.startsWith('Max traversals'));
      await a.onKey(ch(String(item + 1)));
      a.mode.buf = t;
      await a.onKey(named('enter'));
    };
    await prompt('0');
    expect(a.message.error).toBe(true);
    expect(a.doc.edge(r.edge).max_traversals).toBe(3);
    await prompt('5');
    await prompt('7');
    expect(a.doc.edge(r.edge).max_traversals).toBe(7);
    a.doc.undo();
    expect(a.doc.edge(r.edge).max_traversals).toBe(5);
    a.closed = true;
  });

  it('the loop prompt after connect seals its edit too', async () => {
    const { a } = editorApp(savedFile());
    a.doc.addNode('shell', { x: 100, y: 40 }, 'sh');
    a.connect('sh', 'fail', 'sh');
    expect(a.mode.kind).toBe('input');
    a.mode.buf = '4';
    await a.onKey(named('enter'));
    a.oneEdgeMenu('sh.fail->sh');
    const item = a.mode.items.findIndex((i: { label: string }) => i.label.startsWith('Max traversals'));
    await a.onKey(ch(String(item + 1)));
    a.mode.buf = '9';
    await a.onKey(named('enter'));
    a.doc.undo();
    expect(a.doc.edge('sh.fail->sh').max_traversals).toBe(4);
    a.closed = true;
  });

  it('object-form verdicts round-trip through the inspector unchanged', async () => {
    const { a } = editorApp(savedFile());
    a.doc.addNode('agent', { x: 100, y: 40 }, 'rev');
    const verdicts = { approved: { exclusive: true }, changes: {} };
    a.doc.setNodeField('rev', 'verdicts', verdicts);
    const field = inspectorFields(a.doc.node('rev')).findIndex((f) => f.key === 'verdicts');
    a.mode = { kind: 'inspect', node: 'rev', field };
    await a.onKey(named('enter'));
    expect(a.mode.buf).toBe(JSON.stringify(verdicts));
    await a.onKey(named('enter'));
    expect(a.doc.node('rev').verdicts).toEqual(verdicts);
    a.closed = true;
  });

  it('$EDITOR text: an unchanged file (editor added a newline) is no edit; a gone node throws; the mode is left alone', () => {
    const { a } = editorApp(savedFile());
    a.doc.addNode('report', { x: 100, y: 40 }, 'rep');
    const f = inspectorFields(a.doc.node('rep')).find((x) => x.key === 'template')!;
    const orig = a.doc.node('rep').template as string;
    expect(orig.endsWith('\n')).toBe(true);
    const back = () => (a.mode = { kind: 'inspect', node: 'rep', field: 2 });
    const before = a.doc.text();
    expect(a.applyEditorText('rep', f, orig, orig.replace(/\n$/, ''), back)).toBe('unchanged');
    expect(a.applyEditorText('rep', f, orig, orig + '\n'.replace('\n', ''), back)).toBe('unchanged');
    expect(a.doc.text()).toBe(before);
    a.mode = { kind: 'conflict' };
    expect(a.applyEditorText('rep', f, orig, '# new\n', back)).toBe('updated');
    expect(a.doc.node('rep').template).toBe('# new\n'); // the original's final newline kept
    expect(a.mode.kind).toBe('conflict');
    a.doc.deleteNode('rep');
    expect(() => a.applyEditorText('rep', f, orig, '# lost?\n', back)).toThrow(/no node/);
    a.closed = true;
  });

  it('$EDITOR text is kept in its temp file (and named) when applying it fails', async () => {
    const { a } = editorApp(savedFile());
    a.doc.addNode('agent', { x: 100, y: 40 }, 'coder');
    let tmp = '';
    a.rex = {
      sessionOf: async () => 'session:1',
      newSplit: async (_s: string, _b: string, o: { argv: string[] }) => ((tmp = o.argv[3]!), { block_ids: ['block:ed'] }),
      focus: async () => undefined,
      blockExists: async () => false,
    };
    const prevBlock = process.env.REX_BLOCK;
    process.env.REX_BLOCK = 'block:me';
    try {
      const f = inspectorFields(a.doc.node('coder')).find((x) => x.key === 'prompt')!;
      await a.editInEditor(a.doc.node('coder'), f, () => undefined);
      fs.writeFileSync(tmp, 'my long prompt\n');
      a.doc.deleteNode('coder'); // gone while the editor was open
      await new Promise((r) => setTimeout(r, 700));
      expect(fs.readFileSync(tmp, 'utf8')).toBe('my long prompt\n');
      expect(a.message.text).toContain(tmp);
      expect(a.message.error).toBe(true);
    } finally {
      if (prevBlock === undefined) delete process.env.REX_BLOCK;
      else process.env.REX_BLOCK = prevBlock;
      a.closed = true;
      if (tmp) fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
    }
  });

  it('pixel sprites are clipped to the graph area while the inspector is open', () => {
    const { a } = editorApp(savedFile());
    const areas: { cols: number }[] = [];
    a.pixels.frame = (_s: unknown, _sc: unknown, _v: unknown, _p: unknown, area: { cols: number }) => (areas.push(area), '');
    a.render();
    a.mode = { kind: 'inspect', node: 'start', field: 0 };
    a.render();
    expect(areas.map((x) => x.cols)).toEqual([100, 100 - 46]);
    a.closed = true;
  });
});

describe('EditorApp.run (review fixes)', () => {
  it('quits on SIGTERM/SIGHUP/SIGINT (saving), re-sends sprites on focus-in, and removes its handlers', async () => {
    const file = savedFile();
    const { a, log } = editorApp(file);
    const input = { isTTY: false, setEncoding() {}, on() {}, off() {}, resume() {}, pause() {} };
    const output = { columns: 100, rows: 30, write: (s: string) => log.push(s), on() {}, off() {} };
    a.term = new Term(input as unknown as NodeJS.ReadStream, output as unknown as NodeJS.WriteStream);
    const listeners = (s: NodeJS.Signals): Function[] => process.listeners(s);
    const before = { SIGTERM: listeners('SIGTERM'), SIGHUP: listeners('SIGHUP'), SIGINT: listeners('SIGINT') };
    let invalidated = 0;
    const inv = a.pixels.invalidate.bind(a.pixels);
    a.pixels.invalidate = () => (invalidated++, inv());
    const done = a.run();
    await new Promise((r) => setTimeout(r, 1000)); // theme + graphics probes time out (no terminal answers)
    const added = listeners('SIGTERM').filter((l) => !before.SIGTERM.includes(l));
    expect(added).toHaveLength(1);
    expect(listeners('SIGHUP').length).toBe(before.SIGHUP.length + 1);
    a.term.emit('focus', true);
    expect(invalidated).toBe(1);
    a.doc.moveNode('start', 300, 300);
    (added[0] as () => void)();
    await done;
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).nodes[0].ui).toEqual({ x: 300, y: 300 });
    expect(log.join('')).toContain('\x1b[?1049l');
    for (const s of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const) expect(listeners(s)).toEqual(before[s]);
  });
});
