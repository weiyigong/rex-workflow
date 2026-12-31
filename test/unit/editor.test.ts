import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { midRow } from '../../src/canvas/shapes.ts';
import { MANUAL, savedFile as savedFileOf } from './helpers/editorHarness.ts';
import { structuredLayout } from '../../src/canvas/autoLayout.ts';
import { edgeId, parseEdgeFrom } from '../../src/schema/workflow.ts';
import { WorkflowDoc, renameTemplateRefs } from '../../src/canvas/editor.ts';
import { EditorApp } from '../../src/canvas/editorApp.ts';
import { History } from '../../src/canvas/history.ts';
import { NodeFormModel, parseMaxTraversals } from '../../src/canvas/nodeFormModel.ts';
import { previewLines } from '../../src/canvas/launchBox.ts';
import { type Key, Term } from '../../src/canvas/term.ts';
import { launcherArgv } from '../../src/cli/launch.ts';
import { generateWorkflow } from '../../src/cli/new.ts';
import type { ProviderProbe } from '../../src/engine/providers/detect.ts';
import type { ProgramRecord } from '../../src/engine/rexClient.ts';
import { PROVIDERS, type Provider } from '../../src/schema/agents.ts';

const savedManual = () => savedFileOf(MANUAL);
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

  it('L hands a manual layout to the structured one: one undo step, undo restores every position', () => {
    const doc = WorkflowDoc.load(savedManual(), opts); // hand-placed, as saved before 3b
    author(doc);
    const before = JSON.stringify(doc.json.nodes.map((n) => n.ui));
    expect(doc.manualLayout).toBe(true);
    doc.autoLayout();
    expect(doc.manualLayout).toBe(false);
    expect(doc.json.nodes.every((n) => n.ui === undefined)).toBe(true);
    // ranks go left to right: start < coder < test < review < done
    const { boxes } = structuredLayout(
      doc.json.nodes.map((n) => ({ id: n.id, type: n.type, label: n.label ?? n.id })),
      doc.json.edges.map((e) => ({ id: edgeId(e), ...((f) => ({ from: f.node, port: f.port }))(parseEdgeFrom(e.from)), to: e.to, loop: !!e.loop })),
    );
    const x = (id: string) => boxes.get(id)!.x;
    expect(x('start')).toBeLessThan(x('coder'));
    expect(x('coder')).toBeLessThan(x('test'));
    expect(x('test')).toBeLessThan(x('review'));
    expect(x('review')).toBeLessThan(x('done'));
    expect(doc.undo()).toBe(true);
    expect(JSON.stringify(doc.json.nodes.map((n) => n.ui))).toBe(before);
    expect(doc.redo()).toBe(true);
    expect(JSON.stringify(doc.json.nodes.map((n) => n.ui))).toBe(JSON.stringify(doc.json.nodes.map(() => undefined)));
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
    const { boxes: pos } = structuredLayout(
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
    expect(Math.abs(pos.get('a')!.y - pos.get('b')!.y)).toBeGreaterThanOrEqual(5);
    // The one before and the one after a pair sit on the pair's middle.
    const mid = (id: string) => pos.get(id)!.y + midRow(pos.get(id)!);
    expect(Math.abs(mid('s') - (mid('a') + mid('b')) / 2)).toBeLessThanOrEqual(0.5);
    expect(mid('j')).toBe(mid('s'));
    expect(pos.get('s')!.x).toBeLessThan(pos.get('a')!.x);
  });
});

// ---------------------------------------------------------------------------
// Review fixes: file sync never loses an outside edit; rename keeps refs; form edits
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

  it('object-form verdicts are rows, and applying the form unchanged is no edit', () => {
    const doc = WorkflowDoc.create(tmpFile(), 'mine', opts);
    const id = doc.addNode('agent', { x: 0, y: 0 }, 'rev');
    doc.setNodeField(id, 'verdicts', { approved: { exclusive: true }, changes: {} });
    const before = doc.text();
    const m = new NodeFormModel(doc, id, { natives: () => [] });
    m.press('sec:outs');
    const items = m.rows().flatMap((r) => r.items);
    expect(items.filter((i: any) => i.key?.startsWith('name:')).map((i: any) => i.value)).toEqual(['approved', 'changes']);
    expect(items.filter((i: any) => i.key?.startsWith('only:')).map((i: any) => i.value)).toEqual([true, false]);
    expect(JSON.stringify(m.rows())).not.toContain('exclusive\\":');
    expect(m.apply(doc)).toBeNull();
    expect(doc.text()).toBe(before);
  });

  it('max traversals must be a whole number ≥ 1', () => {
    expect(() => parseMaxTraversals('0')).toThrow(/≥ 1/);
    expect(() => parseMaxTraversals('-2')).toThrow();
    expect(() => parseMaxTraversals('2.5')).toThrow();
    expect(parseMaxTraversals(' 4 ')).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// EditorApp (no terminal, no Rex): conflict handling, forms, pixels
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

describe('EditorApp forms and $EDITOR (review fixes)', () => {
  const ctrlS: Key = { kind: 'char', ch: 's', ctrl: true, alt: false };
  /** The control `key` of the open form, with `text` typed into it instead of what it had. */
  const type = async (a: any, key: string, text: string) => {
    a.form.view.focus = key;
    await a.onKey({ kind: 'char', ch: 'u', ctrl: true, alt: false });
    for (const x of text) await a.onKey(ch(x));
  };

  it('clearing the step name is refused; the node keeps its id', async () => {
    const { a } = editorApp(savedFile());
    a.openForm('done');
    await type(a, 'id', '');
    await a.onKey(ctrlS);
    expect(a.mode.kind).toBe('form');
    a.render();
    expect(a.scr.dump()).toContain('✗ lower-case letters, digits and _');
    expect(a.doc.node('done')).toBeDefined();
    expect(a.doc.node('undefined')).toBeUndefined();
    a.closed = true;
  });

  it('edge max traversals: 0 is refused, and each applied value is its own undo step', async () => {
    const { a } = editorApp(savedFile());
    a.doc.addNode('shell', { x: 100, y: 40 }, 'sh');
    const r = a.doc.connect('sh', 'fail', 'sh');
    const apply = async (t: string) => {
      if (a.mode.kind !== 'form') a.openEdge(r.edge);
      await type(a, `max:${r.edge}`, t);
      await a.onKey(ctrlS);
    };
    await apply('0');
    expect(a.mode.kind).toBe('form');
    expect(a.doc.edge(r.edge).max_traversals).toBe(3);
    await apply('5');
    await apply('7');
    expect(a.doc.edge(r.edge).max_traversals).toBe(7);
    a.doc.undo();
    expect(a.doc.edge(r.edge).max_traversals).toBe(5);
    a.closed = true;
  });

  it('the loop form after connect seals its edit too', async () => {
    const { a } = editorApp(savedFile());
    a.doc.addNode('shell', { x: 100, y: 40 }, 'sh');
    a.connect('sh', 'fail', 'sh');
    expect(a.mode.kind).toBe('form');
    await type(a, 'max:sh.fail->sh', '4');
    await a.onKey(ctrlS);
    a.openEdge('sh.fail->sh');
    await type(a, 'max:sh.fail->sh', '9');
    await a.onKey(ctrlS);
    a.doc.undo();
    expect(a.doc.edge('sh.fail->sh').max_traversals).toBe(4);
    a.closed = true;
  });

  describe('$EDITOR', () => {
    const prevBlock = process.env.REX_BLOCK;
    let tmp = '';
    afterEach(() => {
      if (prevBlock === undefined) delete process.env.REX_BLOCK;
      else process.env.REX_BLOCK = prevBlock;
      if (tmp) fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
      tmp = '';
    });
    /** Open the text `key` of step `id` in an editor that never runs: `tmp` is its file, `quit()` ends it. */
    const edit = async (id: string, type: 'agent' | 'report', key: string) => {
      const { a } = editorApp(savedFile());
      a.doc.addNode(type, { x: 100, y: 40 }, id);
      let live = true;
      a.rex = {
        sessionOf: async () => 'session:1',
        newSplit: async (_s: string, _b: string, o: { argv: string[] }) => ((tmp = o.argv[3]!), { block_ids: ['block:ed'] }),
        focus: async () => undefined,
        blockExists: async () => live,
      };
      process.env.REX_BLOCK = 'block:me';
      a.openForm(id);
      a.form.view.focus = `editor:${key}`;
      await a.onKey(named('enter'));
      for (let i = 0; i < 100 && !tmp; i++) await tick();
      return { a, quit: async () => ((live = false), await new Promise((r) => setTimeout(r, 700))) };
    };

    it('an unchanged text (the editor added a newline) is no edit', async () => {
      const { a, quit } = await edit('coder', 'agent', 'prompt');
      const before = a.doc.text();
      fs.appendFileSync(tmp, '\n');
      await quit();
      expect(a.form.view.model.dirty).toBe(false);
      expect(a.doc.text()).toBe(before);
      a.closed = true;
    });

    it('goes into the open form, and Apply keeps it; a final newline it had stays', async () => {
      const { a, quit } = await edit('rep', 'report', 'template');
      expect(a.doc.node('rep').template.endsWith('\n')).toBe(true);
      fs.writeFileSync(tmp, '# new');
      await quit();
      expect(a.doc.node('rep').template).not.toContain('# new');
      await a.onKey(ctrlS);
      expect(a.doc.node('rep').template).toBe('# new\n');
      a.closed = true;
    });

    it('goes to the document when the form was closed meanwhile, whatever dialog is open', async () => {
      const { a, quit } = await edit('coder', 'agent', 'prompt');
      await a.onKey(named('esc'));
      a.mode = { kind: 'conflict' };
      fs.writeFileSync(tmp, 'my long prompt\n');
      await quit();
      expect(a.doc.node('coder').prompt).toBe('my long prompt');
      expect(a.mode.kind).toBe('conflict');
      a.closed = true;
    });

    it('is kept in its temp file (and named) when applying it fails', async () => {
      const { a, quit } = await edit('coder', 'agent', 'prompt');
      await a.onKey(named('esc'));
      fs.writeFileSync(tmp, 'my long prompt\n');
      a.doc.deleteNode('coder'); // gone while the editor was open
      await quit();
      expect(fs.readFileSync(tmp, 'utf8')).toBe('my long prompt\n');
      expect(a.message.text).toContain(tmp);
      expect(a.message.error).toBe(true);
      a.closed = true;
    });
  });

  it('pixel sprites are clipped to the graph area beside the drawer; the graph has the whole width without it', () => {
    const { a } = editorApp(savedFile());
    a.scr.resize(170, 30);
    const areas: { cols: number; left?: number; top?: number }[] = [];
    a.pixels.frame = (_s: unknown, _sc: unknown, _v: unknown, _p: unknown, area: { cols: number }) => (areas.push(area), '');
    a.render();
    a.openForm('start');
    a.render();
    a.render();
    const w = a.layout().drawer.w;
    expect(w).toBeGreaterThan(0);
    expect([areas[0], areas.at(-1)!].map((x) => [x!.cols, x!.left, x!.top])).toEqual([
      [168, 1, 3],
      [168 - w, 1, 3],
    ]);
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
    await new Promise((r) => setTimeout(r, 400)); // the theme probe times out too
    expect(invalidated).toBe(1);
    a.doc.moveNode('start', 300, 300);
    (added[0] as () => void)();
    await done;
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).nodes[0].ui).toEqual({ x: 300, y: 300 });
    expect(log.join('')).toContain('\x1b[?1049l');
    for (const s of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const) expect(listeners(s)).toEqual(before[s]);
  });
});

// ---------------------------------------------------------------------------
// EditorApp R: preview → a pane per attach slot → task → confirm → launcher split
// ---------------------------------------------------------------------------

describe('EditorApp R (launch preview + pane picker)', () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const only = (...ps: Provider[]) => (): ProviderProbe[] => PROVIDERS.map((provider) => ({ provider, installed: ps.includes(provider), path: null }));
  const BIN = '/abs/bin/rex-wf';
  const prevBlock = process.env.REX_BLOCK;
  let apps: any[] = [];
  afterEach(() => {
    for (const a of apps) a.closed = true;
    apps = [];
    if (prevBlock === undefined) delete process.env.REX_BLOCK;
    else process.env.REX_BLOCK = prevBlock;
  });

  /** A git repo with one commit and `wf` saved as .rex-wf/workflows/<name>.json. */
  function setup(wf: Record<string, unknown>, detect = only('claude', 'agy')) {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-edr-')));
    git(repo, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
    git(repo, 'add', '-A');
    git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
    const file = path.join(repo, '.rex-wf', 'workflows', `${String(wf.name)}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(wf, null, 2) + '\n');
    const a = new EditorApp({ file, name: String(wf.name), repo, bin: BIN, vopts: opts, detect }) as any;
    a.term = new Term({ isTTY: false, off() {}, pause() {} } as unknown as NodeJS.ReadStream, { write: () => true, off() {} } as unknown as NodeJS.WriteStream);
    a.scr.resize(120, 40);
    a.rebuild();
    apps.push(a);
    const live = new Map([
      ['b-cl', { session: 's1', label: 'Claude', fg: 'claude', pid: 11 }],
      ['b-cx', { session: 's1', label: 'Codex', fg: 'codex', pid: 12 }],
      ['b-sh', { session: 's1', label: 'zsh', fg: 'zsh', pid: 13 }],
    ]);
    const splits: { session: string; block: string; spec: any; dir: string }[] = [];
    a.rex = {
      listSessions: async () => [{ session_id: 's1', label: 'work' }],
      listBlocks: async (s: string) => [...live].filter(([, p]) => p.session === s).map(([block_id, p]) => ({ block_id, label: p.label, placement: 'placed' })),
      process: async (b: string) => {
        const p = live.get(b);
        if (!p) throw new Error('block not found');
        return { foreground: { pid: p.pid, name: p.fg } };
      },
      programStatus: async (b: string) => {
        const p = live.get(b);
        return p ? [{ state: 'idle', updated_at: '', owner: { pid: p.pid, name: p.fg } } as ProgramRecord] : [];
      },
      blockExists: async (b: string) => live.has(b) || b === 'b-editor',
      sessionOf: async (b: string) => (b === 'b-editor' ? 's1' : (live.get(b)?.session ?? null)),
      newSplit: async (session: string, block: string, spec: any, dir: string) => (splits.push({ session, block, spec, dir }), { block_ids: ['b-run'] }),
    };
    const snapshot = () => {
      const out: string[] = [];
      const walk = (d: string) => {
        for (const f of fs.readdirSync(d).sort()) {
          const p = path.join(d, f);
          if (fs.statSync(p).isDirectory()) walk(p);
          else out.push(`${path.relative(repo, p)}:${fs.readFileSync(p, 'utf8').length}`);
        }
      };
      walk(repo);
      return out.join('\n');
    };
    return { a, repo, file, live, splits, snapshot };
  }

  const type = async (a: any, text: string) => {
    for (const c of text) await a.onKey(ch(c));
  };
  const box = (a: any) => {
    a.render();
    return a.scr
      .dump()
      .split('\n')
      .map((l: string) => l.replace(/^.*│ | *│$/g, ''))
      .join(' ');
  };

  it('an attach workflow: a picker per slot (distinct panes), the task, the confirm box, then an auto-closing launcher split with --bind per slot', async () => {
    process.env.REX_BLOCK = 'b-editor';
    const { a, repo, file, splits, snapshot } = setup(generateWorkflow('discuss', { attach: true, coders: ['claude', 'codex'] }));
    const before = snapshot();
    await a.onKey(ch('R'));
    expect(a.mode.kind).toBe('panes');
    expect(a.mode.picker.title).toBe('Run discuss: the agent pane for slot "agent_a" (1 of 2)');
    await a.mode.picker.refresh();
    expect(a.mode.picker.rows().map((r: any) => r.pane.block_id)).toEqual(['b-cl', 'b-cx']);
    await a.onKey(named('enter'));
    expect(a.mode.picker.title).toBe('Run discuss: the agent pane for slot "agent_b" (2 of 2)');
    await a.mode.picker.refresh();
    expect(a.mode.picker.rows().map((r: any) => r.pane.block_id)).toEqual(['b-cx']);
    await a.onKey(named('enter'));
    expect(a.mode).toMatchObject({ kind: 'input', title: 'Run it: task input' });
    await type(a, 'split the API?');
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('launch');
    const text = box(a);
    expect(text).toContain('Run discuss?');
    expect(text).toContain('2 agents talk in open panes · no managed merge');
    expect(text).toContain('open pane "Claude"');
    expect(text).toContain('open pane "Codex"');
    expect(text).toContain('Task: split the API?');
    expect(text).toContain('[Enter/S] Start');
    expect(splits).toEqual([]);
    expect(snapshot()).toBe(before);
    const sha = a.mode.l.preview.plan_sha;
    await a.onKey(named('enter'));
    expect(splits).toHaveLength(1);
    const { spec, dir, session, block } = splits[0]!;
    expect([session, block, dir]).toEqual(['s1', 'b-editor', 'below']);
    expect(spec.argv).toEqual(launcherArgv(BIN, ['run', file, '--bind=agent_a=b-cl', '--bind=agent_b=b-cx', `--expect-plan=${sha}`, '--input=split the API?']));
    expect(spec.keepOpen).toBe(false);
    expect(spec.cwd).toBe(repo);
    expect(a.mode.kind).toBe('normal');
    expect(a.message.text).toMatch(/^run started in the pane below/);
  });

  it('the launcher exits (closing the pane) when the run starts, and stays as a shell when it fails', () => {
    const argv = launcherArgv('/usr/bin/true', ['run', 'x']);
    expect(spawnSync(argv[0]!, argv.slice(1), { encoding: 'utf8' }).status).toBe(0);
    const fail = launcherArgv('/usr/bin/false', ['run', 'x']);
    // SHELL=echo stands in for the login shell the pane would keep.
    const r = spawnSync(fail[0]!, fail.slice(1), { encoding: 'utf8', env: { ...process.env, SHELL: '/bin/echo' } });
    expect(r.stdout).toContain('rex-wf: run failed (exit 1). Close this pane when done.');
    expect(r.stdout.trim().endsWith('-l')).toBe(true);
  });

  it('cancel at every step (each picker, the task, the confirm box) starts and writes nothing', async () => {
    process.env.REX_BLOCK = 'b-editor';
    const { a, splits, snapshot } = setup(generateWorkflow('discuss', { attach: true, coders: ['claude', 'codex'] }));
    const before = snapshot();
    const toPicker = async (n: number) => {
      await a.onKey(ch('R'));
      for (let i = 0; i < n; i++) {
        await a.mode.picker.refresh();
        await a.onKey(named('enter'));
      }
    };
    await toPicker(0);
    await a.onKey(named('esc'));
    expect(a.mode.kind).toBe('normal');
    expect(a.message.text).toBe('run cancelled: nothing was started');
    await toPicker(1);
    await a.onKey(named('esc'));
    expect(a.mode.kind).toBe('normal');
    await toPicker(2);
    expect(a.mode.kind).toBe('input');
    await a.onKey(named('esc'));
    expect(a.mode.kind).toBe('normal');
    await toPicker(2);
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('launch');
    await a.onKey(named('esc'));
    expect(a.mode.kind).toBe('normal');
    expect(a.message.text).toBe('run cancelled: nothing was started');
    expect(splits).toEqual([]);
    expect(snapshot()).toBe(before);
  });

  it('a pane that closed before Start reopens its picker with the reason; the run starts with the new pick', async () => {
    process.env.REX_BLOCK = 'b-editor';
    const { a, file, live, splits } = setup(generateWorkflow('discuss', { attach: true, coders: ['claude', 'codex'] }));
    await a.onKey(ch('R'));
    await a.mode.picker.refresh();
    await a.onKey(named('enter'));
    await a.mode.picker.refresh();
    await a.onKey(named('enter'));
    await a.onKey(named('enter')); // empty task is allowed in the editor
    expect(a.mode.kind).toBe('launch');
    live.delete('b-cl');
    await a.onKey(ch('S'));
    expect(splits).toEqual([]);
    expect(a.mode.kind).toBe('panes');
    await new Promise((r) => setImmediate(r));
    expect(a.mode.picker.error).toBe('pane "Claude" is gone — pick another');
    live.set('b-cl2', { session: 's1', label: 'Claude 2', fg: 'claude', pid: 20 });
    await a.mode.picker.refresh();
    expect(a.mode.picker.rows().map((r: any) => r.pane.block_id)).toEqual(['b-cl2']); // b-cx is agent_b's
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('launch');
    const sha = a.mode.l.preview.plan_sha;
    await a.onKey(named('enter'));
    expect(splits[0]!.spec.argv).toEqual(launcherArgv(BIN, ['run', file, '--bind=agent_a=b-cl2', '--bind=agent_b=b-cx', `--expect-plan=${sha}`, '--input=']));
  });

  it('Esc while Start re-checks the panes starts nothing (no split, no picker reopened later)', async () => {
    process.env.REX_BLOCK = 'b-editor';
    const { a, splits, live } = setup(generateWorkflow('discuss', { attach: true, coders: ['claude', 'codex'] }));
    await a.onKey(ch('R'));
    await a.mode.picker.refresh();
    await a.onKey(named('enter'));
    await a.mode.picker.refresh();
    await a.onKey(named('enter'));
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('launch');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const exists = a.rex.blockExists;
    a.rex.blockExists = async (b: string) => (await gate, exists(b));
    live.delete('b-cx'); // a failed re-check must not reopen a picker after the cancel either
    const pending = a.onKey(named('enter'));
    expect(a.mode.kind).toBe('busy');
    await a.onKey(ch('x')); // other keys do nothing while busy
    expect(a.mode.kind).toBe('busy');
    await a.onKey(named('esc'));
    expect(a.mode.kind).toBe('normal');
    expect(a.message.text).toBe('run cancelled: nothing was started');
    release();
    await pending;
    expect(splits).toEqual([]);
    expect(a.mode.kind).toBe('normal');
  });

  it('R: keys typed while the preview is built never reach the document; Esc drops the preview', async () => {
    process.env.REX_BLOCK = 'b-editor';
    const { a, splits } = setup(generateWorkflow('solo'), only('claude'));
    const nodes = a.doc.json.nodes.length;
    const pending = a.onKey(ch('R'));
    expect(a.mode.kind).toBe('busy');
    await a.onKey(ch('a'));
    await a.onKey(ch('d'));
    expect(a.mode.kind).toBe('busy');
    await a.onKey(named('esc'));
    await pending;
    expect(a.mode.kind).toBe('normal');
    expect(a.doc.json.nodes.length).toBe(nodes);
    expect(splits).toEqual([]);
  });

  it('a picked pane running another agent than its slot is picked again, with the reason', async () => {
    process.env.REX_BLOCK = 'b-editor';
    const { a, file, splits } = setup(generateWorkflow('discuss', { attach: true })); // agent_a claude, agent_b agy
    await a.onKey(ch('R'));
    await a.mode.picker.refresh();
    await a.onKey(named('enter')); // b-cl for agent_a
    await a.mode.picker.refresh();
    await a.onKey(named('enter')); // b-cx (codex) for agent_b
    await a.onKey(named('enter')); // task
    expect(a.mode.kind).toBe('panes');
    expect(a.mode.picker.title).toBe('Run discuss: the agent pane for slot "agent_b"');
    await new Promise((r) => setImmediate(r));
    expect(a.mode.picker.error).toBe('--bind agent_b=b-cx: that pane runs codex, not a agy agent (agent_b is agy); pick a agy pane or change the agent — pick another');
    expect(splits).toEqual([]);
    await a.onKey(named('esc'));
    expect(a.mode.kind).toBe('normal');
    expect(file).toBeTruthy();
  });

  it('a workflow without attach slots goes straight to the task; the split has no --bind', async () => {
    process.env.REX_BLOCK = 'b-editor';
    const { a, file, splits } = setup(generateWorkflow('solo'), only('claude'));
    await a.onKey(ch('R'));
    expect(a.mode).toMatchObject({ kind: 'input', title: 'Run it: task input' });
    await type(a, '-v flag');
    await a.onKey(named('enter'));
    expect(box(a)).toContain('Claude · new worktree · tests skipped · approval before merge to main');
    const sha = a.mode.l.preview.plan_sha;
    await a.onKey(ch('s'));
    expect(splits[0]!.spec.argv).toEqual(launcherArgv(BIN, ['run', file, `--expect-plan=${sha}`, '--input=-v flag']));
  });

  it('Start runs only the confirmed plan: a file changed on disk meanwhile shows the new confirmation; the split is pinned to it', async () => {
    process.env.REX_BLOCK = 'b-editor';
    const wf = generateWorkflow('solo') as any;
    const { a, file, splits } = setup(wf, only('claude'));
    await a.onKey(ch('R'));
    await type(a, 'go');
    await a.onKey(named('enter'));
    expect(box(a)).toContain('Tests: SKIPPED');
    const confirmed = a.mode.l.preview.plan_sha;
    // The saved test command changes outside the editor while the box is open.
    fs.writeFileSync(file, JSON.stringify({ ...wf, params: { ...wf.params, test_cmd: 'npm test' } }, null, 2) + '\n');
    await a.onKey(named('enter'));
    expect(splits).toEqual([]);
    expect(a.mode.kind).toBe('launch');
    expect(a.message).toMatchObject({ error: true, text: expect.stringMatching(/^the plan changed since you confirmed it/) });
    expect(box(a)).toContain('Tests: npm test');
    const fresh = a.mode.l.preview.plan_sha;
    expect(fresh).not.toBe(confirmed);
    await a.onKey(named('enter'));
    expect(splits[0]!.spec.argv).toEqual(launcherArgv(BIN, ['run', file, `--expect-plan=${fresh}`, '--input=go']));
  });

  it('an overflowing confirmation scrolls at 80x24: every test command and the base can be brought into view; Start still works', async () => {
    process.env.REX_BLOCK = 'b-editor';
    // A seven-coder team with two test steps: test ({{params.test_cmd}}) then a fixed make lint.
    const team = generateWorkflow('team', { coders: Array(7).fill('claude') }) as any;
    const test = team.nodes.find((n: any) => n.id === 'test');
    const wf = {
      ...team,
      name: 'big',
      params: { test_cmd: 'npm test' },
      nodes: [...team.nodes, { ...test, id: 'lint', cmd: 'make lint' }],
      edges: team.edges.flatMap((e: any) => (e.from === 'test.ok' ? [{ ...e, from: 'lint.ok' }, { from: 'test.ok', to: 'lint' }] : [e])),
    };
    const { a, repo, splits } = setup(wf, only('claude'));
    a.scr.resize(80, 24);
    const sha = git(repo, 'rev-parse', 'HEAD');
    await a.onKey(ch('R'));
    await type(a, 'go');
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('launch');
    expect(box(a)).not.toContain('Use empty prompts'); // it starts its own agents
    const all = [...new Set(['test: npm test', 'lint: make lint', `main@${sha.slice(0, 10)}`, ...previewLines(a.mode.l.preview).filter((l) => !l.startsWith('Runs in')).map((l) => l.trimEnd().slice(0, 40)).filter(Boolean)])];
    const seen = new Set<string>();
    const look = () => {
      a.render();
      const t = a.scr.dump();
      expect(t).toContain('[Enter/S] Start'); // the keys stay in view
      for (const w of all) if (t.includes(w)) seen.add(w);
      return t;
    };
    expect(look()).toContain('↓ more');
    for (let i = 0; i < 40 && look().includes('↓ more'); i++) await a.onKey({ kind: 'key', name: i % 2 ? 'down' : 'pgdn', shift: false });
    expect(look()).toContain('↑ more');
    expect([...seen].sort()).toEqual([...all].sort());
    await a.onKey({ kind: 'key', name: 'home', shift: false });
    expect(look()).not.toContain('↑ more');
    a.onMouse({ button: 0, x: 40, y: 12, release: false, drag: false, wheel: 1 });
    expect(look()).toContain('↑ more');
    expect(a.mode.kind).toBe('launch');
    expect(splits).toEqual([]);
    await a.onKey(ch('S'));
    expect(splits).toHaveLength(1);
  });

  it('the launcher split gets the PATH the preview resolved tools with', async () => {
    process.env.REX_BLOCK = 'b-editor';
    const { a, splits } = setup(generateWorkflow('solo'), only('claude'));
    await a.onKey(ch('R'));
    await a.onKey(named('enter'));
    await a.onKey(named('enter'));
    expect(splits[0]!.spec.env.PATH).toBe(process.env.PATH);
  });

  it('errors a pane pick cannot fix open the problems menu; nothing is picked or started', async () => {
    process.env.REX_BLOCK = 'b-editor';
    const { a, splits } = setup(generateWorkflow('solo'), only('codex'));
    await a.onKey(ch('R'));
    expect(a.mode.kind).toBe('menu');
    expect(a.mode.title).toBe('Cannot run solo: 1 problem(s)');
    expect(a.mode.items[0].label).toMatch(/^✗ worker: claude is not installed/);
    await a.onKey(ch('1'));
    expect(a.view.selected).toBe('worker');
    expect(splits).toEqual([]);
  });

  it('outside Rex it says the equivalent command, with a --bind per attach slot', async () => {
    delete process.env.REX_BLOCK;
    const { a, file, splits } = setup(generateWorkflow('discuss', { attach: true, coders: ['claude', 'codex'] }));
    await a.onKey(ch('R'));
    expect(a.message).toMatchObject({ error: true, text: `not in a Rex pane; run it yourself: rex-wf run ${file} --input="…" --bind agent_a=<block> --bind agent_b=<block>` });
    expect(a.mode.kind).toBe('normal');
    expect(splits).toEqual([]);
  });
});
