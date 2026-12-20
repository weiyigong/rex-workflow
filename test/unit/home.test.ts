import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEMO_MESSAGE, type HomeExit, HomeApp, type HomeIpc, type HomeOptions, type HomeSteps, defaultHomeSteps, runHome } from '../../src/canvas/homeApp.ts';
import type { Key, Mouse, Term } from '../../src/canvas/term.ts';
import { generateWorkflow } from '../../src/cli/new.ts';
import { decideCanvasTarget, decideNoArgs } from '../../src/cli/workflowFiles.ts';
import type { RunIndexEntry } from '../../src/engine/runsIndex.ts';
import type { IpcEvent, NodeView, RunSnapshot } from '../../src/schema/ipc.ts';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const ch = (c: string): Key => ({ kind: 'char', ch: c, ctrl: false, alt: false });
const named = (name: Extract<Key, { kind: 'key' }>['name']): Key => ({ kind: 'key', name, shift: false });
const click = (x: number, y: number): Mouse => ({ button: 0, x, y, release: false, drag: false, wheel: 0 });

/** A terminal stand-in: events are emitted by the test; enter/leave only count. */
class FakeTerm extends EventEmitter {
  cols = 100;
  rows = 30;
  out: string[] = [];
  entered = 0;
  left = 0;
  enter() {
    this.entered++;
  }
  leave() {
    this.left++;
  }
  write(s: string) {
    this.out.push(s);
  }
  async probeTheme() {
    return { fg: null, bg: null };
  }
}

function entry(run_id: string, repo: string, extra: Partial<RunIndexEntry> = {}): RunIndexEntry {
  return { run_id, repo, workflow: run_id.split('-')[0]!, status: 'active', started_at: '2026-12-20T11:00:00Z', ...extra };
}

function snap(run_id: string, repo: string, nodes: Partial<NodeView>[], extra: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    run_id,
    repo,
    workflow: run_id.split('-')[0]!,
    state: 'running',
    detail: '',
    rex_session: null,
    canvas_block: null,
    started_at: null,
    workflow_changed: false,
    nodes: nodes.map((n) => ({ id: 'x', type: 'agent', status: 'working', iter: 1, label: n.id ?? 'x', ...n }) as NodeView),
    edges: [],
    holds: [],
    overrides: [],
    generation: 1,
    ...extra,
  };
}

let tmp: string;
let repo: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-home-'));
  repo = path.join(tmp, 'my-app');
  fs.mkdirSync(repo);
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function writeWorkflow(name: string, content: string | object): string {
  const dir = path.join(repo, '.rex-wf', 'workflows');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.json`);
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  return file;
}

type Ctx = { a: any; term: FakeTerm; index: Record<string, RunIndexEntry>; calls: { method: string; params: unknown }[]; events: ((e: IpcEvent) => void)[]; connects: number };

/** A HomeApp drawn without run(): `a.closed = false` so render() draws; data is loaded with refresh(). */
function home(o: { index?: RunIndexEntry[]; snaps?: RunSnapshot[]; repo?: string | null; opts?: Partial<HomeOptions> } = {}): Ctx {
  const term = new FakeTerm();
  const index: Record<string, RunIndexEntry> = Object.create(null);
  for (const e of o.index ?? []) index[e.run_id] = e;
  const ctx: Ctx = { a: null, term, index, calls: [], events: [], connects: 0 };
  const ipc: HomeIpc = {
    call: (async (method: string, params: unknown) => {
      ctx.calls.push({ method, params });
      if (method === 'status') return { runs: o.snaps ?? [] };
      return { ok: true };
    }) as HomeIpc['call'],
    onEvent: (fn) => void ctx.events.push(fn),
    close() {},
  };
  ctx.a = new HomeApp({
    repo: o.repo === undefined ? repo : o.repo,
    branch: 'main',
    bin: '/abs/bin/rex-wf',
    term: term as unknown as Term,
    readIndex: () => index,
    now: () => NOW,
    connect: async () => {
      ctx.connects++;
      return ipc;
    },
    rex: { blockExists: async () => true },
    ...o.opts,
  });
  const a = ctx.a;
  a.closed = false;
  a.scr.resize(100, 30);
  a.refresh();
  for (const s of o.snaps ?? []) a.snaps.set(s.run_id, s);
  return ctx;
}

const dump = (a: any): string[] => {
  a.render();
  return a.scr.dump().split('\n');
};
const selectedText = (a: any): string => {
  a.render();
  return a.rows[a.list.cursor].text;
};
/** Move the cursor onto the row whose text is `t` (by keys, so navigation is exercised too). */
async function select(a: any, t: string): Promise<void> {
  for (let i = 0; i < 40 && selectedText(a) !== t; i++) await a.onKey(named('down'));
  expect(selectedText(a)).toBe(t);
}

describe('Home rendering', () => {
  it('0 runs, no workflows: every section shows its empty state with guidance', () => {
    const { a } = home();
    expect(dump(a).slice(0, 26)).toEqual([
      ' rex-wf · my-app (main)',
      '',
      ' Needs you (0)',
      '   Nothing needs you.',
      '',
      ' Running (0)',
      '   No active runs. Pick a workflow below and press Enter to run it.',
      '',
      ' Workflows (0)',
      '   No workflows yet. Create one below, or press Enter on From template…',
      '',
      ' Create',
      '   + New workflow  name it, then draw it on the canvas editor',
      '   From template…  solo, pair, discuss, panel, team, race, lead, gated',
      '   Try demo  a sample run with fake agents',
      '',
      ' Recent (0)',
      '   No finished runs yet.',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
    ]);
    expect(dump(a).at(-1)).toBe(' ↑↓ select  ·  Enter choose  ·  ? help  ·  q quit');
    // The first selectable row is selected: + New workflow.
    expect(selectedText(a)).toBe('+ New workflow');
  });

  it('1 active run: needs you, running with progress, workflows with ✓/✗, recent', () => {
    writeWorkflow('solo', generateWorkflow('solo'));
    writeWorkflow('broken', '{ not json');
    const runs = [entry('solo-1220-1100-ab12', repo), entry('pair-1219-0900-cd34', repo, { status: 'ended', started_at: '2026-12-19T09:00:00Z' })];
    const snaps = [
      snap('solo-1220-1100-ab12', repo, [
        { id: 'start', type: 'start', status: 'ok' },
        { id: 'worker', status: 'ok' },
        { id: 'check', type: 'shell', status: 'working', holds: [{ id: 'h', reason: 'dead_agent', detail: 'pane closed\nmore' }] },
        { id: 'land_gate', type: 'gate', status: 'waiting on you', label: 'Land?' },
      ]),
    ];
    const { a } = home({ index: runs, snaps });
    const lines = dump(a);
    expect(lines.slice(0, 22)).toEqual([
      ' rex-wf · my-app (main)',
      '',
      ' Needs you (2)',
      '   ⚠ held          check  solo · solo-1220-1100-ab12  dead agent: pane closed',
      '   ◆ your call     Land?  solo · solo-1220-1100-ab12',
      '',
      ' Running (1)',
      '   ● running       solo  solo-1220-1100-ab12 · my-app · 1/3 done',
      '',
      ' Workflows (2)',
      expect.stringMatching(/^ {3}✗ broken {2}invalid {2}\S/),
      '   ✓ solo',
      '',
      ' Create',
      '   + New workflow  name it, then draw it on the canvas editor',
      '   From template…  solo, pair, discuss, panel, team, race, lead, gated',
      '   Try demo  a sample run with fake agents',
      '',
      ' Recent (1)',
      '   ■ ended         pair  pair-1219-0900-cd34 · 1d ago',
      '',
      '',
    ]);
    expect(selectedText(a)).toBe('check');
    expect(lines.at(-1)).toBe(' ↑↓ select  ·  Enter open canvas  ·  ? help  ·  q quit');
  });

  it('N active runs of this repo (other repos filtered out); stalled runs need you', () => {
    const other = path.join(tmp, 'other');
    const runs = [entry('a-1220-1000-aaaa', repo, { started_at: '2026-12-20T10:00:00Z' }), entry('b-1220-1100-bbbb', repo), entry('c-1220-1100-cccc', other)];
    const snaps = [snap('a-1220-1000-aaaa', repo, [{ id: 'w', status: 'ok' }], { state: 'paused', detail: 'stalled' }), snap('b-1220-1100-bbbb', repo, [{ id: 'w' }], { state: 'paused', detail: 'you paused' })];
    const { a } = home({ index: runs, snaps });
    const lines = dump(a);
    expect(lines.slice(2, 10)).toEqual([
      ' Needs you (1)',
      '   ⚠ stalled       run stalled  a · a-1220-1000-aaaa  nothing can run; open the canvas to recover',
      '',
      ' Running (2)',
      '   ● paused        b  b-1220-1100-bbbb · my-app · 0/1 done  you paused',
      '   ● paused        a  a-1220-1000-aaaa · my-app · 1/1 done  stalled',
      '',
      ' Workflows (0)',
    ]);
    expect(lines.join('\n')).not.toContain('c-1220');
  });

  it('active runs before the daemon answers: "checking", then live', () => {
    const { a } = home({ index: [entry('a-1220-1000-aaaa', repo)] });
    expect(dump(a).slice(2, 8)).toEqual([' Needs you (0)', '   checking the active runs…', '', ' Running (1)', '   ● active        a  a-1220-1000-aaaa · my-app', '']);
    a.daemonError = 'connect ENOENT';
    expect(dump(a)[3]).toBe('   daemon not reachable (connect ENOENT); retrying…');
  });

  it('outside a git repo: runs of every repo, guidance for workflows and create', () => {
    const r2 = path.join(tmp, 'web');
    const runs = [entry('a-1220-1000-aaaa', repo, { started_at: '2026-12-20T10:00:00Z' }), entry('b-1220-1100-bbbb', r2), entry('z-1218-1100-zzzz', r2, { status: 'ended', started_at: '2026-12-18T11:00:00Z' })];
    const { a } = home({ index: runs, repo: null, snaps: [snap('a-1220-1000-aaaa', repo, [{ id: 'w' }]), snap('b-1220-1100-bbbb', r2, [{ id: 'w', status: 'needs you', detail: 'asks a question' }])] });
    const lines = dump(a);
    expect(lines.slice(0, 20)).toEqual([
      ' rex-wf · not in a git repo',
      '',
      ' Needs you (1)',
      '   ⚠ needs you     w  b · b-1220-1100-bbbb  asks a question',
      '',
      ' Running (2)',
      '   ● running       b  b-1220-1100-bbbb · web · 0/1 done',
      '   ● running       a  a-1220-1000-aaaa · my-app · 0/1 done',
      '',
      ' Workflows',
      '   Not in a git repo: cd into one and run rex-wf to see and run its workflows.',
      '',
      ' Create',
      '   Creating workflows needs a git repo: cd into one first.',
      '   Try demo  a sample run with fake agents',
      '',
      ' Recent (1)',
      '   ■ ended         z  z-1218-1100-zzzz · web · 2d ago',
      '',
      '',
    ]);
  });

  it('only shows the 10 newest ended runs', () => {
    const runs = Array.from({ length: 12 }, (_, i) => entry(`r-1201-10${String(i).padStart(2, '0')}-aaaa`, repo, { status: 'ended', started_at: `2026-12-01T10:${String(i).padStart(2, '0')}:00Z` }));
    const { a } = home({ index: runs });
    const text = dump(a).join('\n');
    expect(text).toContain('Recent (10)');
    expect(text).toContain('r-1201-1011-aaaa');
    expect(text).not.toContain('r-1201-1001-aaaa');
    expect(text.indexOf('r-1201-1011')).toBeLessThan(text.indexOf('r-1201-1010'));
  });
});

describe('Home navigation and actions', () => {
  it('arrow keys skip headers and guidance rows; End / Home jump; the selection survives a refresh', async () => {
    writeWorkflow('solo', generateWorkflow('solo'));
    const { a, index } = home({ index: [entry('pair-1219-0900-cd34', repo, { status: 'ended' })] });
    expect(selectedText(a)).toBe('solo');
    await a.onKey(named('down'));
    expect(selectedText(a)).toBe('+ New workflow');
    await a.onKey(ch('j'));
    await a.onKey(ch('j'));
    await a.onKey(ch('j'));
    expect(selectedText(a)).toBe('pair');
    await a.onKey(ch('j'));
    expect(selectedText(a)).toBe('pair');
    await a.onKey(named('home'));
    expect(selectedText(a)).toBe('solo');
    await a.onKey(named('end'));
    expect(selectedText(a)).toBe('pair');
    await a.onKey(named('up'));
    expect(selectedText(a)).toBe('Try demo');
    // A new run appears above: the cursor stays on Try demo.
    index['new-1220-1100-xxxx'] = entry('new-1220-1100-xxxx', repo);
    a.refresh();
    expect(selectedText(a)).toBe('Try demo');
  });

  it('Enter on Needs you / Running opens that run\'s canvas', async () => {
    const runs = [entry('solo-1220-1100-ab12', repo)];
    const { a } = home({ index: runs, snaps: [snap('solo-1220-1100-ab12', repo, [{ id: 'g', type: 'gate', status: 'waiting on you' }])] });
    expect(selectedText(a)).toBe('g');
    await a.onKey(named('enter'));
    expect(a.result).toEqual({ kind: 'canvas', runId: 'solo-1220-1100-ab12' });
    expect(a.closed).toBe(true);
    const b = home({ index: runs }).a;
    expect(selectedText(b)).toBe('solo');
    await b.onKey(named('enter'));
    expect(b.result).toEqual({ kind: 'canvas', runId: 'solo-1220-1100-ab12' });
  });

  it('Enter on a workflow asks for the task, then execs rex-wf run and opens the run\'s canvas', async () => {
    const file = writeWorkflow('solo', generateWorkflow('solo'));
    const { a } = home();
    expect(selectedText(a)).toBe('solo');
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('input');
    expect(dump(a).at(-1)).toContain('Task for solo: █');
    await a.onKey(named('enter')); // empty: refused, prompt stays
    expect(a.mode.kind).toBe('input');
    expect(a.message.text).toMatch(/type the task/);
    for (const c of 'fix it') await a.onKey(ch(c));
    await a.onKey(named('enter'));
    const r = a.result as Extract<HomeExit, { kind: 'exec' }>;
    expect(r.kind).toBe('exec');
    expect(r.then).toBe('canvas');
    expect(r.cwd).toBe(repo);
    expect(r.runId).toMatch(/^solo-\d{4}-\d{4}-[a-z0-9]{1,4}$/);
    expect(r.argv).toEqual(['/abs/bin/rex-wf', 'run', file, '--input=fix it', `--run-id=${r.runId}`]);
  });

  it('inside a workflow node pane (REX_WF_NODE) Run is refused up front: runs do not nest', async () => {
    writeWorkflow('solo', generateWorkflow('solo'));
    const { a } = home({ opts: { env: { REX_WF_NODE: 'coder' } } });
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('normal');
    expect(a.message).toMatchObject({ error: true, text: expect.stringMatching(/do not nest.*"coder"/) });
    expect(a.closed).toBe(false);
  });

  it('r runs and e edits a workflow; an invalid one is not run', async () => {
    const solo = writeWorkflow('solo', generateWorkflow('solo'));
    writeWorkflow('broken', '{ not json');
    const { a } = home();
    expect(selectedText(a)).toBe('broken');
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('normal');
    expect(a.message.error).toBe(true);
    expect(a.message.text).toMatch(/^broken is invalid: .*\(e edits it\)$/);
    await a.onKey(ch('j'));
    await a.onKey(ch('r'));
    expect(a.mode.kind).toBe('input');
    await a.onKey(named('esc'));
    expect(a.mode.kind).toBe('normal');
    expect(a.closed).toBe(false);
    await a.onKey(ch('e'));
    expect(a.result).toEqual({ kind: 'edit', file: solo });
  });

  it('+ New workflow: a name opens the editor on a new file; a taken or bad name keeps the prompt', async () => {
    writeWorkflow('taken', generateWorkflow('solo'));
    const { a } = home();
    await select(a, '+ New workflow');
    await a.onKey(named('enter'));
    for (const c of 'taken') await a.onKey(ch(c));
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('input');
    expect(a.message.text).toMatch(/taken\.json already exists/);
    expect(dump(a).at(-2)).toContain('already exists');
    a.mode.buf = '../evil';
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('input');
    expect(a.message.text).toMatch(/a name is letters/);
    a.mode.buf = 'mine.json';
    await a.onKey(named('enter'));
    expect(a.result).toEqual({ kind: 'edit', file: path.join(repo, '.rex-wf', 'workflows', 'mine.json') });
    expect(fs.existsSync(path.join(repo, '.rex-wf', 'workflows', 'mine.json'))).toBe(false); // the editor creates it
  });

  it('From template…: pick a template, confirm the name, the file is written and opened; never overwritten', async () => {
    const { a } = home();
    await select(a, 'From template…');
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('menu');
    const box = dump(a).join('\n');
    expect(box).toContain('New workflow from a template');
    expect(box).toContain('pair      coder + reviewer on another model');
    await a.onKey(named('down'));
    await a.onKey(named('enter'));
    expect(a.mode).toMatchObject({ kind: 'input', buf: 'pair' });
    const file = path.join(repo, '.rex-wf', 'workflows', 'pair.json');
    expect(fs.existsSync(file)).toBe(false); // nothing is written before the name is confirmed
    await a.onKey(named('enter'));
    expect(a.result).toEqual({ kind: 'edit', file });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(generateWorkflow('pair'));

    // Again with the same name: refused, the file is untouched.
    fs.writeFileSync(file, 'mine');
    const b = home().a;
    await select(b, 'From template…');
    await b.onKey(named('enter'));
    await b.onKey(ch('2')); // digits pick too
    expect(b.mode).toMatchObject({ kind: 'input', buf: 'pair' });
    await b.onKey(named('enter'));
    expect(b.mode.kind).toBe('input');
    expect(b.message.text).toMatch(/pair\.json already exists/);
    expect(fs.readFileSync(file, 'utf8')).toBe('mine');
    await b.onKey(named('esc'));
    expect(b.mode.kind).toBe('normal');
    expect(b.closed).toBe(false);
  });

  it('the template menu works with the mouse and Esc', async () => {
    const { a } = home();
    await select(a, 'From template…');
    await a.onKey(named('enter'));
    a.render();
    const r = a.menuRect;
    a.onMouse(click(r.x + 1, r.y + 2)); // discuss
    expect(a.mode.list.cursor).toBe(2);
    a.onMouse(click(r.x + 1, r.y + 2));
    expect(a.mode).toMatchObject({ kind: 'input', buf: 'discuss' });
    await a.onKey(named('esc'));
    await a.onKey(named('enter'));
    await a.onKey(named('esc'));
    expect(a.mode.kind).toBe('normal');
  });

  it('Try demo flashes the M8 message', async () => {
    const { a } = home();
    await select(a, 'Try demo');
    await a.onKey(named('enter'));
    expect(a.message).toMatchObject({ text: DEMO_MESSAGE, error: false });
    expect(DEMO_MESSAGE).toBe('rex-wf demo is not available yet (planned for M8)');
    expect(dump(a).at(-1)).toBe(` ${DEMO_MESSAGE}`);
    expect(a.closed).toBe(false);
  });

  it('Recent opens the summary and the latest reports in the pager; without a summary it says so', async () => {
    const runs = [entry('pair-1219-0900-cd34', repo, { status: 'ended' }), entry('solo-1218-0900-ef56', repo, { status: 'ended', started_at: '2026-12-18T09:00:00Z' })];
    const run = path.join(repo, '.rex-wf', 'runs', 'pair-1219-0900-cd34');
    fs.mkdirSync(path.join(run, 'engine'), { recursive: true });
    fs.writeFileSync(path.join(run, 'engine', 'summary.md'), '# summary');
    for (const i of [1, 2]) {
      fs.mkdirSync(path.join(run, 'nodes', 'report', `iter-${i}`), { recursive: true });
      fs.writeFileSync(path.join(run, 'nodes', 'report', `iter-${i}`, 'report.md'), `r${i}`);
    }
    const { a } = home({ index: runs });
    await select(a, 'solo');
    await a.onKey(named('enter'));
    expect(a.message.text).toMatch(/solo-1218-0900-ef56: no summary yet/);
    await a.onKey(named('up'));
    await a.onKey(named('enter'));
    expect(a.result).toEqual({ kind: 'pager', files: [path.join(run, 'engine', 'summary.md'), path.join(run, 'nodes', 'report', 'iter-2', 'report.md')] });
  });

  it('mouse: a click selects, a click on the selected row activates, headers do nothing, the wheel scrolls', () => {
    const { a } = home();
    const lines = dump(a);
    const y = lines.findIndex((l) => l.includes('Try demo'));
    a.onMouse(click(5, lines.findIndex((l) => l.startsWith(' Create'))));
    expect(selectedText(a)).toBe('+ New workflow');
    a.onMouse(click(5, y));
    expect(selectedText(a)).toBe('Try demo');
    expect(a.message).toBeNull();
    a.onMouse(click(5, y));
    expect(a.message.text).toBe(DEMO_MESSAGE);
    a.scr.resize(100, 8);
    a.onMouse({ ...click(5, 3), wheel: 1 });
    expect(a.list.scroll).toBeGreaterThan(0);
  });

  it('q, Esc and Ctrl-C quit; ? opens help and any key closes it', async () => {
    const { a, term } = home();
    await a.onKey(ch('?'));
    expect(a.mode.kind).toBe('help');
    expect(dump(a).join('\n')).toContain('rex-wf Home');
    await a.onKey(ch('x'));
    expect(a.mode.kind).toBe('normal');
    await a.onKey(ch('q'));
    expect(a.closed).toBe(true);
    expect(a.result).toEqual({ kind: 'quit' });
    expect(term.left).toBe(1);
    for (const k of [named('esc'), { kind: 'char', ch: 'c', ctrl: true, alt: false } as Key]) {
      const b = home().a;
      await b.onKey(k);
      expect(b.closed).toBe(true);
      expect(b.result).toEqual({ kind: 'quit' });
    }
  });
});

describe('HomeApp.run()', () => {
  const tick = () => new Promise((r) => setImmediate(r));

  it('never contacts the daemon without an active run; q resolves quit and restores the terminal', async () => {
    const { a, term } = home();
    a.closed = true;
    const sigterm = process.listeners('SIGTERM').length;
    const p = a.run();
    await tick();
    expect(term.entered).toBe(1);
    term.emit('key', ch('q'));
    await expect(p).resolves.toEqual({ kind: 'quit' });
    expect(term.left).toBe(1);
    expect(process.listeners('SIGTERM').length).toBe(sigterm);
    expect(term.listenerCount('key')).toBe(0);
  });

  it('with an active run it connects after entering, loads status, subscribes and follows updates', async () => {
    const id = 'solo-1220-1100-ab12';
    const ctx = home({ index: [entry(id, repo)] });
    const { a, term } = ctx;
    a.closed = true;
    a.snaps.clear();
    const p = a.run();
    await tick();
    await tick();
    expect(ctx.connects).toBe(1);
    expect(ctx.calls.map((c) => c.method)).toEqual(['status', 'subscribe']);
    expect(ctx.calls[0]!.params).toEqual({ repo });
    ctx.events[0]!({ event: 'run_update', run_id: id, snapshot: snap(id, repo, [{ id: 'g', type: 'gate', status: 'waiting on you' }]) });
    expect(dump(a)[3]).toContain('◆ your call');
    expect(dump(a)[0]).toContain('● live');
    term.emit('key', ch('q'));
    await expect(p).resolves.toEqual({ kind: 'quit' });
  });

  it('q quits even while the daemon connection hangs', async () => {
    let closedLate = 0;
    let resolveConnect!: (c: HomeIpc) => void;
    const ctx = home({
      index: [entry('a-1220-1000-aaaa', repo)],
      opts: { connect: () => new Promise<HomeIpc>((r) => (resolveConnect = r)) },
    });
    const { a, term } = ctx;
    a.closed = true;
    const p = a.run();
    await tick();
    term.emit('key', ch('q'));
    await expect(p).resolves.toEqual({ kind: 'quit' });
    // A connection that arrives after quitting is closed, not leaked.
    resolveConnect({ call: vi.fn() as unknown as HomeIpc['call'], onEvent() {}, close: () => void closedLate++ });
    await tick();
    expect(closedLate).toBe(1);
  });

  it('can run again after an exit, keeping the selection', async () => {
    writeWorkflow('solo', generateWorkflow('solo'));
    const { a, term } = home();
    a.closed = true;
    let p = a.run();
    await tick();
    term.emit('key', ch('e'));
    await expect(p).resolves.toMatchObject({ kind: 'edit' });
    p = a.run();
    await tick();
    expect(selectedText(a)).toBe('solo');
    term.emit('key', named('esc'));
    await expect(p).resolves.toEqual({ kind: 'quit' });
    expect(term.entered).toBe(2);
  });
});

describe('runHome', () => {
  /** A fake signal source: `fire` delivers a signal to runHome's listeners. */
  function signalHub() {
    const ls = new Map<string, Set<() => void>>();
    return {
      on: (sig: string, fn: () => void) => void (ls.get(sig) ?? ls.set(sig, new Set()).get(sig)!).add(fn),
      off: (sig: string, fn: () => void) => void ls.get(sig)?.delete(fn),
      fire: (sig: string) => [...(ls.get(sig) ?? [])].forEach((fn) => fn()),
      count: () => [...ls.values()].reduce((n, s) => n + s.size, 0),
    };
  }

  it('runs each sub-step in turn and comes back to Home until quit', async () => {
    const exits: HomeExit[] = [
      { kind: 'edit', file: '/r/.rex-wf/workflows/a.json' },
      { kind: 'exec', argv: ['/bin/rex-wf', 'run', 'a.json', '--input=x', '--run-id=a-1'], cwd: '/r', then: 'canvas', runId: 'a-1' },
      { kind: 'exec', argv: ['/bin/rex-wf', 'run', 'b.json'], cwd: '/r', then: 'canvas', runId: 'b-1' },
      { kind: 'pager', files: ['/s.md'] },
      { kind: 'canvas', runId: 'c-1' },
      { kind: 'quit' },
    ];
    const log: string[] = [];
    const notes: string[] = [];
    const app = { run: async () => exits.shift()!, notify: (t: string) => void notes.push(t) };
    const steps: HomeSteps = {
      canvas: async (id) => void log.push(`canvas ${id}`),
      edit: async (f) => void log.push(`edit ${path.basename(f)}`),
      pager: (fs) => void log.push(`pager ${fs.join(',')}`),
      exec: (argv) => (log.push(`exec ${argv[2]}`), argv[2] === 'b.json' ? 3 : 0),
      pause: async (t) => void log.push(`pause ${t.trim().replace(/\s+/g, ' ')}`),
    };
    const hub = signalHub();
    await expect(runHome(app, steps, hub)).resolves.toBeNull();
    expect(log).toEqual([
      'edit a.json',
      'exec a.json',
      // The started line and any warnings stay readable before the canvas takes the screen.
      "pause press any key to open the run's canvas…",
      'canvas a-1',
      'exec b.json',
      'pause rex-wf: the command failed (exit 3). press any key to return to rex-wf Home…',
      'pager /s.md',
      'canvas c-1',
    ]);
    expect(notes).toEqual(['rex-wf run failed (exit 3)']);
    expect(hub.count()).toBe(0);
  });

  it('a sub-step that throws is reported on Home instead of ending it', async () => {
    const exits: HomeExit[] = [{ kind: 'canvas', runId: 'x' }, { kind: 'quit' }];
    const notes: [string, boolean][] = [];
    const app = { run: async () => exits.shift()!, notify: (t: string, e?: boolean) => void notes.push([t, !!e]) };
    const fail = async () => {
      throw new Error('daemon down\nstack');
    };
    await runHome(app, { canvas: fail, edit: fail, pager: () => {}, exec: () => 0, pause: async () => {} }, signalHub());
    expect(notes).toEqual([['canvas failed: daemon down', true]]);
  });

  // Review finding: the canvas / editor quit on SIGTERM / SIGHUP like on `q`; Home must not come back.
  it.each(['SIGTERM', 'SIGHUP'])('%s during the canvas or editor ends Home instead of showing it again', async (sig) => {
    for (const step of ['canvas', 'edit'] as const) {
      const hub = signalHub();
      let runs = 0;
      const exits: HomeExit[] = [step === 'canvas' ? { kind: 'canvas', runId: 'x' } : { kind: 'edit', file: '/r/a.json' }, { kind: 'quit' }];
      const app = { run: async () => (runs++, exits.shift()!), notify: () => {} };
      const sub = async () => hub.fire(sig); // the sub-app sees the signal, quits, and resolves normally
      await expect(runHome(app, { canvas: sub, edit: sub, pager: () => {}, exec: () => 0, pause: async () => {} }, hub)).resolves.toBe(sig);
      expect(runs).toBe(1);
      expect(hub.count()).toBe(0);
    }
  });

  it('a signal during the pause after a run ends the wait (the terminal leaves raw mode) and Home', async () => {
    const hub = signalHub();
    let runs = 0;
    const log: string[] = [];
    const app = { run: async () => (runs++, { kind: 'exec', argv: ['/bin/false'], cwd: '/r' }) as HomeExit, notify: () => {} };
    const steps: HomeSteps = {
      canvas: async () => {},
      edit: async () => {},
      pager: () => {},
      exec: () => 1,
      pause: (_t, stop) =>
        new Promise((resolve) => {
          stop.addEventListener('abort', () => (log.push('aborted'), resolve()));
          setTimeout(() => hub.fire('SIGTERM'), 5);
        }),
    };
    await expect(runHome(app, steps, hub)).resolves.toBe('SIGTERM');
    expect(log).toEqual(['aborted']);
    expect(runs).toBe(1);
  });

  it('a signal while a command runs: no canvas afterwards, Home ends', async () => {
    const hub = signalHub();
    const log: string[] = [];
    const app = { run: async () => ({ kind: 'exec', argv: ['/x/rex-wf', 'run'], cwd: '/r', then: 'canvas', runId: 'r-1' }) as HomeExit, notify: () => {} };
    const steps: HomeSteps = {
      canvas: async () => void log.push('canvas'),
      edit: async () => {},
      pager: () => {},
      exec: () => (hub.fire('SIGHUP'), 0),
      pause: async () => void log.push('pause'),
    };
    await expect(runHome(app, steps, hub)).resolves.toBe('SIGHUP');
    expect(log).toEqual([]);
  });
});

describe('defaultHomeSteps', () => {
  it('pause: a key restores cooked mode; so does an abort (signal) while waiting', async () => {
    const make = () => {
      const input = Object.assign(new EventEmitter(), { isTTY: true, raw: [] as boolean[], setRawMode: (b: boolean) => void input.raw.push(b), resume() {}, pause() {} });
      const out: string[] = [];
      const steps = defaultHomeSteps({ repo: null, bin: '/x', stdin: input as unknown as NodeJS.ReadStream, stdout: { write: (s: string) => out.push(s) } as unknown as NodeJS.WriteStream });
      return { input, out, steps };
    };
    const k = make();
    const p1 = k.steps.pause('hello ', new AbortController().signal);
    k.input.emit('data', Buffer.from('x'));
    await p1;
    expect(k.input.raw).toEqual([true, false]);
    expect(k.out.join('')).toBe('hello \n');
    expect(k.input.listenerCount('data')).toBe(0);

    const s = make();
    const ac = new AbortController();
    const p2 = s.steps.pause('bye ', ac.signal);
    ac.abort();
    await p2;
    expect(s.input.raw).toEqual([true, false]);
    expect(s.input.listenerCount('data')).toBe(0);
  });

  it('exec keeps REX_WF_NODE (rex-wf run refuses nested runs) and drops REX_WF_RUN', () => {
    const saved = { node: process.env.REX_WF_NODE, run: process.env.REX_WF_RUN };
    process.env.REX_WF_NODE = 'coder';
    process.env.REX_WF_RUN = 'r-1';
    try {
      const steps = defaultHomeSteps({ repo: null, bin: '/x' });
      expect(steps.exec(['/bin/sh', '-c', 'test "$REX_WF_NODE" = coder && test -z "$REX_WF_RUN"'], tmp)).toBe(0);
    } finally {
      for (const [k, v] of [['REX_WF_NODE', saved.node], ['REX_WF_RUN', saved.run]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  // Review finding: Ctrl-C reaches the whole foreground process group; Home must survive it and come back.
  it('Home survives a SIGINT delivered while exec or the pager runs', () => {
    const src = path.resolve(import.meta.dirname, '../../src/canvas/homeApp.ts');
    const script = [
      `const { defaultHomeSteps } = await import(${JSON.stringify(src)});`,
      `const s = defaultHomeSteps({ repo: null, bin: '/x' });`,
      `const code = s.exec(['/bin/sh', '-c', 'kill -INT $PPID; sleep 0.2; exit 4'], process.cwd());`,
      `process.env.PAGER = 'kill -INT $PPID; sleep 0.2; true';`,
      `s.pager(['/dev/null']);`,
      `setTimeout(() => console.log('alive ' + code), 200);`,
    ].join('\n');
    const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', script], { encoding: 'utf8', cwd: tmp, timeout: 20_000 });
    expect(r.signal).toBeNull();
    expect(r.stdout.trim()).toBe('alive 4');
  });
});

describe('decideNoArgs', () => {
  it('Home only in a terminal; usage otherwise', () => {
    expect(decideNoArgs(true)).toBe('home');
    expect(decideNoArgs(false)).toBe('usage');
  });
});

describe('decideCanvasTarget', () => {
  const run = (id: string) => entry(id, '/r');
  const cases: [string, Parameters<typeof decideCanvasTarget>[0], ReturnType<typeof decideCanvasTarget>][] = [
    ['explicit --run wins', { explicit: 'x', envRun: 'y', interactive: true, active: [] }, { kind: 'explicit', id: 'x' }],
    ['REX_WF_RUN (the run\'s own canvas pane)', { envRun: 'y', interactive: true, active: [run('a'), run('b')] }, { kind: 'explicit', id: 'y' }],
    ['one active run: its canvas', { interactive: true, active: [run('a')] }, { kind: 'run', runId: 'a', repo: '/r' }],
    ['one active run without a TTY: still its canvas (text)', { interactive: false, active: [run('a')] }, { kind: 'run', runId: 'a', repo: '/r' }],
    ['no active run, TTY: Home', { interactive: true, active: [] }, { kind: 'home' }],
    ['several active runs, TTY: Home', { interactive: true, active: [run('a'), run('b')] }, { kind: 'home' }],
    ['no active run, no TTY: the old error', { interactive: false, active: [] }, { kind: 'error', message: 'no active run here (pass --run <id>)' }],
    ['several, no TTY: the old error', { interactive: false, active: [run('a'), run('b')] }, { kind: 'error', message: 'several active runs (pass --run): a, b' }],
  ];
  it.each(cases)('%s', (_name, input, want) => {
    expect(decideCanvasTarget(input)).toEqual(want);
  });
});
