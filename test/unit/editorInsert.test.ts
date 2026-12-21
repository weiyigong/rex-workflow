import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { type RawWorkflow, WorkflowDoc } from '../../src/canvas/editor.ts';
import { History } from '../../src/canvas/history.ts';
import type { NodeType } from '../../src/schema/workflow.ts';

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-ins-')), '.rex-wf', 'workflows', 'mine.json');
const opts = { forkProviders: ['claude'] as const };
const fresh = () => WorkflowDoc.create(tmpFile(), 'mine', opts);

/** A document loaded from raw JSON (for shapes the edit API cannot make, e.g. nodes without ui). */
function load(wf: Omit<RawWorkflow, 'version' | 'name'>): WorkflowDoc {
  const file = tmpFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, name: 'mine', ...wf }, null, 2));
  return WorkflowDoc.load(file, opts);
}

const edgeIds = (d: WorkflowDoc) => d.json.edges.map((e) => `${e.from}->${e.to}`);

describe('WorkflowDoc M6 model (transact, pin, connect/insert checks, abandonMove)', () => {
  it('transact: three edits are one undo step; nested change() does not record; tagged transact coalesces with prior moveNode of the same tag', () => {
    const d = fresh();
    const t0 = d.text();
    const id = d.transact(null, () => {
      const a = d.addNode('agent', { x: 100, y: 40 });
      d.moveNode(a, 120, 80);
      d.setNodeField(a, 'label', 'Coder');
      return a;
    });
    expect(id).toBe('agent_1');
    expect(d.node('agent_1')).toMatchObject({ label: 'Coder', ui: { x: 120, y: 80 } });
    expect(d.undo()).toBe(true);
    expect(d.text()).toBe(t0);
    expect(d.canUndo).toBe(false); // the three edits recorded nothing of their own
    expect(d.redo()).toBe(true);
    expect(d.node('agent_1')).toMatchObject({ label: 'Coder' });

    // nested transact runs inside the outer one: still one step
    const t1 = d.text();
    d.transact(null, () => {
      d.moveNode('agent_1', 200, 200);
      d.transact('x', () => d.moveNode('agent_1', 300, 300));
    });
    d.undo();
    expect(d.text()).toBe(t1);
    d.redo();

    // a no-op transact records nothing
    const t2 = d.text();
    const steps = () => {
      let n = 0;
      const back = d.text();
      while (d.undo()) n++;
      while (d.redo());
      expect(d.text()).toBe(back);
      return n;
    };
    const before = steps();
    expect(d.transact(null, () => 7)).toBe(7);
    expect(steps()).toBe(before);
    expect(d.text()).toBe(t2);

    // tagged transact coalesces into the drag's move entry: one u undoes the moves and the edit
    const t3 = d.text();
    d.moveNode('agent_1', 10, 10);
    d.moveNode('agent_1', 20, 20);
    d.transact('move:agent_1', () => d.setNodeField('agent_1', 'label', 'Moved'));
    d.seal();
    d.undo();
    expect(d.text()).toBe(t3);
    d.redo();

    // a throwing transaction leaves the document as before and records nothing
    const t4 = d.text();
    const n4 = steps();
    expect(() =>
      d.transact(null, () => {
        d.addNode('shell', { x: 0, y: 0 });
        d.addNode('start', { x: 0, y: 0 }); // a second start: refused
      }),
    ).toThrow(/exactly one start/);
    expect(d.text()).toBe(t4);
    expect(steps()).toBe(n4);
    // and change() records again afterwards
    d.addNode('shell', { x: 0, y: 0 });
    expect(steps()).toBe(n4 + 1);
  });

  it('canRedo reflects the redo stack', () => {
    const d = fresh();
    expect(d.canRedo).toBe(false);
    d.addNode('gate', { x: 0, y: 0 });
    expect(d.canRedo).toBe(false);
    d.undo();
    expect(d.canRedo).toBe(true);
    d.redo();
    expect(d.canRedo).toBe(false);
    d.undo();
    d.addNode('shell', { x: 0, y: 0 }); // a new edit clears redo
    expect(d.canRedo).toBe(false);
  });

  it('pinLayout writes ui only for nodes lacking it; no-op when all positioned', () => {
    // all positioned: nothing changes, nothing recorded
    const d = fresh();
    const t0 = d.text();
    d.pinLayout(new Map([['start', { x: 999, y: 999 }], ['done', { x: 1, y: 1 }]]));
    expect(d.text()).toBe(t0);
    expect(d.canUndo).toBe(false);

    // none positioned: every node gets the shown (scene) position, other ui keys kept
    const p = load({
      nodes: [
        { id: 'start', type: 'start' },
        { id: 'a', type: 'shell', cmd: 'true', ui: { color: 'red' } },
        { id: 'done', type: 'end' },
      ],
      edges: [
        { from: 'start.out', to: 'a' },
        { from: 'a.ok', to: 'done' },
      ],
    });
    const pos = new Map([
      ['start', { x: 16, y: 40 }],
      ['a', { x: 224.4, y: 40 }],
      ['done', { x: 432, y: 40 }],
    ]);
    p.pinLayout(pos);
    expect(p.node('start')!.ui).toEqual({ x: 16, y: 40 });
    expect(p.node('a')!.ui).toEqual({ color: 'red', x: 224, y: 40 });
    expect(p.node('done')!.ui).toEqual({ x: 432, y: 40 });
    p.undo();
    expect(p.node('start')!.ui).toBeUndefined();

    // partly positioned: the renderer shows the rank layout for every node, so the positioned node is
    // re-pinned to where it is shown too (otherwise it would jump back to its stale ui)
    const q = load({
      nodes: [
        { id: 'start', type: 'start', ui: { x: 500, y: 500 } },
        { id: 'done', type: 'end' },
      ],
      edges: [{ from: 'start.out', to: 'done' }],
    });
    q.pinLayout(new Map([['start', { x: 16, y: 40 }], ['done', { x: 224, y: 40 }]]));
    expect(q.json.nodes.map((n) => n.ui)).toEqual([{ x: 16, y: 40 }, { x: 224, y: 40 }]);
    // a second pin is a no-op (all positioned now)
    const tq = q.text();
    q.pinLayout(new Map([['start', { x: 0, y: 0 }]]));
    expect(q.text()).toBe(tq);
  });

  it('connectCheck matches connect() messages; self-drop reason; loop flag for a cycle', () => {
    const d = fresh();
    const sh = d.addNode('shell', { x: 100, y: 40 });
    const ag = d.addNode('agent', { x: 200, y: 40 });
    const cases: [string, string, string][] = [
      ['nope', 'out', 'done'],
      ['start', 'out', 'nope'],
      ['done', 'out', sh],
      [sh, 'ok', 'start'],
      ['start', 'bogus', sh],
      ['start', 'out', 'done'],
    ];
    for (const [f, p, t] of cases) {
      const c = d.connectCheck(f, p, t);
      expect(c.ok).toBe(false);
      const reason = c.ok ? '' : c.reason;
      expect(reason).not.toBe('');
      expect(() => d.connect(f, p, t)).toThrow(reason);
    }
    expect(d.connectCheck('done', 'out', sh)).toEqual({ ok: false, reason: 'end nodes have no outputs' });
    expect(d.connectCheck(sh, 'ok', 'start')).toEqual({ ok: false, reason: 'nothing connects into start' });
    expect(d.connectCheck('start', 'out', 'done')).toEqual({ ok: false, reason: 'edge start.out->done already exists' });

    // self-drop: refused for the mouse, connect() still makes the self-loop
    expect(d.connectCheck(sh, 'fail', sh)).toEqual({ ok: false, reason: 'drop on another node (c makes self-loops)' });
    expect(d.connect(sh, 'fail', sh)).toEqual({ edge: `${sh}.fail->${sh}`, loop: true });

    // forward edge, then a cycle-closing edge is ok + loop
    expect(d.connectCheck(sh, 'ok', ag)).toEqual({ ok: true, loop: false });
    d.connect(sh, 'ok', ag);
    expect(d.connectCheck(ag, 'done', sh)).toEqual({ ok: true, loop: true });
    expect(d.connect(ag, 'done', sh).loop).toBe(true);

    // port null: the first port
    expect(d.connectCheck('start', null, sh)).toEqual({ ok: true, loop: false });
    expect(d.connectCheck(sh, null, ag)).toEqual({ ok: false, reason: `edge ${sh}.ok->${ag} already exists` });
    expect(d.connectCheck(ag, null, 'done')).toEqual({ ok: true, loop: false });
    // checks never edit
    const t = d.text();
    d.connectCheck(ag, null, 'done');
    expect(d.text()).toBe(t);
  });

  it('insertOnEdge start.out->done with agent/shell/gate/join/report → ports done/ok/approved/out/out; at original index; label kept, ui dropped; validate().ok unchanged', () => {
    const want: Record<string, string> = { agent: 'done', shell: 'ok', gate: 'approved', join: 'out', report: 'out' };
    for (const type of ['agent', 'shell', 'gate', 'join', 'report'] as NodeType[]) {
      const d = load({
        nodes: [
          { id: 'start', type: 'start', ui: { x: 16, y: 40 } },
          { id: 'side', type: 'shell', cmd: 'true', ui: { x: 16, y: 200 } },
          { id: 'done', type: 'end', ui: { x: 400, y: 40 } },
        ],
        edges: [
          { from: 'side.ok', to: 'done' },
          { from: 'start.out', to: 'done', label: 'main', ui: { bend: 3 }, extra: 1 },
          { from: 'side.fail', to: 'done' },
        ],
      });
      const ok0 = d.validate().ok;
      const n = d.addNode(type, { x: 200, y: 40 });
      expect(d.insertCheck('start.out->done', { node: n })).toBeNull();
      const r = d.insertOnEdge('start.out->done', n);
      expect(r).toEqual({ into: `start.out->${n}`, out: `${n}.${want[type]}->done`, port: want[type] });
      expect(edgeIds(d)).toEqual(['side.ok->done', `start.out->${n}`, `${n}.${want[type]}->done`, 'side.fail->done']);
      expect(d.json.edges[1]).toEqual({ from: 'start.out', to: n, label: 'main', extra: 1 });
      expect(d.json.edges[2]).toEqual({ from: `${n}.${want[type]}`, to: 'done' });
      expect(d.validate().ok).toBe(ok0);
      // the node is connected now: inserting it again is refused
      expect(d.insertCheck(r.out, { node: n })).toBe('only an unconnected node can be dropped onto an edge');
    }
  });

  it('insertCheck reasons: missing/~exhausted, loop, end, start, connected node, endpoint, duplicate', () => {
    const d = fresh();
    const sh = d.addNode('shell', { x: 100, y: 40 });
    const ag = d.addNode('agent', { x: 200, y: 40 });
    const lone = d.addNode('gate', { x: 300, y: 40 });
    const end2 = d.addNode('end', { x: 300, y: 200 });
    d.deleteEdge('start.out->done');
    d.connect('start', 'out', sh);
    d.connect(sh, 'ok', ag);
    d.connect(ag, 'done', 'done');
    const back = d.connect(ag, 'error', sh).edge; // a loop back-edge
    d.setEdgeField(back, 'on_exhausted', 'done');

    expect(d.insertCheck('nope->x', { type: 'shell' })).toBe('no such edge');
    expect(d.insertCheck(`${back}~exhausted`, { type: 'shell' })).toBe('no such edge');
    expect(d.insertCheck(back, { type: 'shell' })).toBe("can't insert into a loop edge");
    expect(d.insertCheck(back, { node: lone })).toBe("can't insert into a loop edge");
    expect(d.insertCheck(`start.out->${sh}`, { type: 'end' })).toBe('an end node has no outputs');
    expect(d.insertCheck(`start.out->${sh}`, { node: end2 })).toBe('an end node has no outputs');
    expect(d.insertCheck(`start.out->${sh}`, { type: 'start' })).toBe("start can't be inserted");
    expect(d.insertCheck(`${sh}.ok->${ag}`, { node: 'start' })).toBe("start can't be inserted");
    expect(d.insertCheck(`start.out->${sh}`, { node: ag })).toBe('only an unconnected node can be dropped onto an edge');
    // an endpoint is connected by definition, so the connected rule answers first
    expect(d.insertCheck(`start.out->${sh}`, { node: sh })).toBe('only an unconnected node can be dropped onto an edge');
    // only named by on_exhausted counts as connected
    const ex = d.addNode('report', { x: 0, y: 300 });
    d.setEdgeField(back, 'on_exhausted', ex);
    expect(d.insertCheck(`start.out->${sh}`, { node: ex })).toBe('only an unconnected node can be dropped onto an edge');
    expect(d.insertCheck(`start.out->${sh}`, { node: 'ghost' })).toBe('no node "ghost"');
    // the fine ones
    expect(d.insertCheck(`start.out->${sh}`, { node: lone })).toBeNull();
    for (const t of ['agent', 'shell', 'gate', 'join', 'report'] as NodeType[]) expect(d.insertCheck(`${sh}.ok->${ag}`, { type: t })).toBeNull();
    // insertOnEdge throws the reason and changes nothing
    const t0 = d.text();
    expect(() => d.insertOnEdge(back, lone)).toThrow("can't insert into a loop edge");
    expect(() => d.insertOnEdge(`start.out->${sh}`, ag)).toThrow('only an unconnected node');
    expect(d.text()).toBe(t0);
  });

  it('insertCheck: an edge added to the node behind the editor (hand edit) makes it ineligible', () => {
    // The endpoint and duplicate guards sit behind the connected rule: a node with no edges is never an
    // endpoint, and A.p->N or N.q->B existing would make N connected. So an edge appearing makes it ineligible.
    const d = load({
      nodes: [
        { id: 'start', type: 'start', ui: { x: 0, y: 0 } },
        { id: 'n', type: 'shell', cmd: 'true', ui: { x: 0, y: 0 } },
        { id: 'done', type: 'end', ui: { x: 0, y: 0 } },
      ],
      edges: [{ from: 'start.out', to: 'done' }],
    });
    expect(d.insertCheck('start.out->done', { node: 'n' })).toBeNull();
    d.json.edges.push({ from: 'n.ok', to: 'done' });
    expect(d.insertCheck('start.out->done', { node: 'n' })).toBe('only an unconnected node can be dropped onto an edge');
  });

  it('insertOnEdge inside transact with addNode: one u restores the exact prior text; U redoes', () => {
    const d = fresh();
    d.addNode('agent', { x: 100, y: 200 }); // some history before
    d.save();
    const before = d.text();
    const id = d.transact(null, () => {
      d.pinLayout(new Map());
      const n = d.addNode('shell', { x: 120, y: 40 });
      if (d.insertCheck('start.out->done', { node: n }) === null) d.insertOnEdge('start.out->done', n);
      return n;
    });
    const after = d.text();
    expect(edgeIds(d)).toEqual([`start.out->${id}`, `${id}.ok->done`]);
    expect(d.undo()).toBe(true);
    expect(d.text()).toBe(before);
    expect(d.canRedo).toBe(true);
    expect(d.redo()).toBe(true);
    expect(d.text()).toBe(after);

    // the move-insert flavour: a drag's coalesced moves + the insert are one step
    const lone = d.addNode('gate', { x: 0, y: 300 });
    d.seal();
    const pre = d.text();
    d.transact(`move:${lone}`, () => d.moveNode(lone, 50, 60));
    d.moveNode(lone, 80, 60);
    d.transact(`move:${lone}`, () => d.insertOnEdge(`${id}.ok->done`, lone));
    d.seal();
    expect(edgeIds(d)).toContain(`${lone}.approved->done`);
    d.undo();
    expect(d.text()).toBe(pre);
  });

  it('abandonMove restores the pre-drag doc and leaves canUndo as before the drag; dropTop only pops a matching tag', () => {
    const d = fresh();
    expect(d.canUndo).toBe(false);
    const t0 = d.text();
    d.transact('move:start', () => {
      d.pinLayout(new Map());
      d.moveNode('start', 40, 80);
    });
    d.moveNode('start', 48, 80);
    expect(d.abandonMove('start')).toBe(true);
    expect(d.text()).toBe(t0);
    expect(d.canUndo).toBe(false);
    expect(d.canRedo).toBe(false);
    expect(d.abandonMove('start')).toBe(false); // nothing left to drop

    // with history before the drag: only the drag's entry goes
    d.addNode('shell', { x: 100, y: 100 });
    const t1 = d.text();
    d.moveNode('done', 300, 40);
    expect(d.abandonMove('start')).toBe(false); // another node's drag
    expect(d.abandonMove('done')).toBe(true);
    expect(d.text()).toBe(t1);
    expect(d.canUndo).toBe(true);
    d.undo();
    expect(d.text()).toBe(t0);

    // a sealed drag is a finished step: never abandoned
    d.moveNode('done', 320, 40);
    d.seal();
    expect(d.abandonMove('done')).toBe(false);

    // History.dropTop directly
    const h = new History();
    expect(h.dropTop('move:a')).toBeNull();
    h.record('s0', null);
    h.record('s1', 'move:a');
    h.record('s1b', 'move:a'); // coalesced
    expect(h.dropTop('move:b')).toBeNull();
    expect(h.dropTop('move:a')).toBe('s1');
    expect(h.canRedo).toBe(false);
    expect(h.dropTop('move:a')).toBeNull(); // top is now the untagged s0
    expect(h.undo('cur')).toBe('s0');
    expect(h.canRedo).toBe(true);
    // dropTop never touches redo
    h.record('s2', 'move:c');
    h.undo('cur2');
    h.redo('x');
    expect(h.dropTop('move:c')).toBeNull(); // redo pushes untagged entries
  });
});
