import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunPaths } from '../../src/engine/paths.ts';
import { previewLines, testParamOf } from '../../src/canvas/launchBox.ts';
import { type HomeExit, HomeApp, type HomeIpc, type HomeOptions, type HomeSteps, defaultHomeSteps, runHome } from '../../src/canvas/homeApp.ts';
import { palette } from '../../src/canvas/renderer.ts';
import type { Key, Mouse, Term } from '../../src/canvas/term.ts';
import { TOKENS, contrast, hexRgb } from '../../src/canvas/theme.ts';
import { TEMPLATE_NAMES, generateWorkflow } from '../../src/cli/new.ts';
import type { ReplyRex } from '../../src/engine/replies.ts';
import type { ProviderProbe } from '../../src/engine/providers/detect.ts';
import type { ProgramRecord } from '../../src/engine/rexClient.ts';
import { PROVIDERS, type Provider } from '../../src/schema/agents.ts';
import { decideCanvasTarget, decideNoArgs } from '../../src/cli/workflowFiles.ts';
import type { RunIndexEntry } from '../../src/engine/runsIndex.ts';
import type { IpcEvent, NodeView, RunSnapshot } from '../../src/schema/ipc.ts';
import { snapped } from './helpers/rexTheme.ts';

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
  async settle() {}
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

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** Make `repo` a git repo with one commit (previews need a base commit). */
function gitRepo(): void {
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'hello\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
}

/**
 * `wf` with a second test step after `test`: a fixed `make lint` (test.ok → lint → where test went).
 * `testDefault` (unless null) becomes the default of params.test_cmd, which `test` consists of.
 */
function withLint(wf: any, testDefault: string | null): any {
  const test = wf.nodes.find((n: any) => n.id === 'test');
  const lint = { ...test, id: 'lint', cmd: 'make lint' };
  const edges = wf.edges.flatMap((e: any) => (e.from === 'test.ok' ? [{ ...e, from: 'lint.ok' }, { from: 'test.ok', to: 'lint' }] : [e]));
  return { ...wf, params: testDefault === null ? wf.params : { ...wf.params, test_cmd: testDefault }, nodes: [...wf.nodes, lint], edges };
}

/** Everything a launch could write: the repo's files (and git state), as text to compare. */
function repoState(): string {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const f of fs.readdirSync(d).sort()) {
      const p = path.join(d, f);
      if (fs.statSync(p).isDirectory()) walk(p);
      else out.push(`${path.relative(repo, p)}:${fs.readFileSync(p).length}`);
    }
  };
  walk(repo);
  return out.join('\n');
}

const only = (...ps: Provider[]) => (): ProviderProbe[] => PROVIDERS.map((provider) => ({ provider, installed: ps.includes(provider), path: null }));

/** Rex panes keyed by block id for the picker (deleting one makes it "gone"). */
function fakePanes() {
  const panes = [
    { block: 'b-cl', session: 's1', label: 'Claude', fg: 'claude', state: 'idle' },
    { block: 'b-cx', session: 's1', label: 'Codex', fg: 'codex', state: 'idle' },
    { block: 'b-sh', session: 's1', label: 'zsh', fg: 'zsh', state: '' },
  ];
  const live = new Map(panes.map((p, i) => [p.block, { ...p, pid: 100 + i }]));
  const rex: ReplyRex = {
    listSessions: async () => [{ session_id: 's1', label: 'work' }],
    listBlocks: async (s: string) => [...live.values()].filter((p) => p.session === s).map((p) => ({ block_id: p.block, label: p.label, placement: 'placed' })),
    process: async (b: string) => {
      const p = live.get(b);
      if (!p) throw new Error('block not found');
      return { foreground: { pid: p.pid, name: p.fg } };
    },
    programStatus: async (b: string) => {
      const p = live.get(b);
      return p?.state ? [{ state: p.state, updated_at: '', owner: { pid: p.pid, name: p.fg } } as ProgramRecord] : [];
    },
    blockExists: async (b: string) => live.has(b),
    sessionOf: async (b: string) => live.get(b)?.session ?? null,
    capture: async (b: string) => `${live.get(b)!.label}: use a lexer\n\nold question\n`,
    screen: async (b: string) => (b === 'b-cl' ? 'alternate' : 'primary'),
  };
  return { rex, live };
}

const type = async (a: any, text: string) => {
  for (const c of text) await a.onKey(ch(c));
};

type Ctx = { a: any; term: FakeTerm; index: Record<string, RunIndexEntry>; calls: { method: string; params: unknown }[]; events: ((e: IpcEvent) => void)[]; connects: number };

/** A HomeApp drawn without run(): `a.closed = false` so render() draws; data is loaded with refresh(). `live`: the daemon is there. */
function home(o: { index?: RunIndexEntry[]; snaps?: RunSnapshot[]; live?: boolean; repo?: string | null; opts?: Partial<HomeOptions> } = {}): Ctx {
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
  // The tests may themselves run inside a workflow node pane; pass opts.env to test the nested-run refusal.
  const env = { ...process.env };
  delete env.REX_WF_NODE;
  ctx.a = new HomeApp({
    repo: o.repo === undefined ? repo : o.repo,
    branch: 'main',
    bin: '/abs/bin/rex-wf',
    term: term as unknown as Term,
    readIndex: () => Object.assign(Object.create(null), index),
    now: () => NOW,
    connect: async () => {
      ctx.connects++;
      return ipc;
    },
    rex: { blockExists: async () => true },
    env,
    ...o.opts,
  });
  const a = ctx.a;
  a.closed = false;
  a.scr.resize(100, 30);
  a.refresh();
  if (o.snaps) a.setSnaps(new Map(o.snaps.map((s) => [s.run_id, s])));
  if (o.live) a.ipc = ipc;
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
  const RULE = '─'.repeat(100);
  const START = [
    '  Start',
    '  + Solo      one agent in a worktree → checks → land gate',
    '  + Discuss   two agents trade rounds → synthesis report',
    '  + Panel     several agents in parallel → synthesized report',
    '  + More…     pair, team, race, lead, gated',
    '  + New…      name a workflow, then draw it',
    '  + Combine replies…  one agent combines what open agents already answered',
    '  + Try demo  a sample run with fake agents',
  ];
  const right = (left: string, link: string, cols = 100) => left.padEnd(cols - 1 - link.length) + link;

  it('0 runs, no workflows: the ways to start, and no section that is empty', () => {
    const { a } = home();
    expect(dump(a)).toEqual([
      right(' Home · my-app (main)', '○ offline'),
      RULE,
      START[0],
      START[1]!.replace(' ', '❯'),
      ...START.slice(2),
      ...Array(19).fill(''),
      ' enter preview · q quit · ? help',
    ]);
    expect(selectedText(a)).toBe('Solo');
  });

  it('1 active run: needs you, running with progress, workflows with ✓/✗ and what they consist of, recent', () => {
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
    const { a } = home({ index: runs, snaps, live: true });
    const lines = dump(a);
    expect(lines.slice(0, 26)).toEqual([
      right(' Home · my-app (main)', '● live'),
      RULE,
      '  Needs you',
      '❯ ⚠ hold      check  my-app · solo-1220-1100-ab12 #1  dead agent: pane closed',
      '  ◇ decision  Land?  my-app · solo-1220-1100-ab12 #1  your decision',
      '',
      '  Active runs',
      '  ● running   solo-1220-1100-ab12  1/3 done',
      '',
      '  Workflows',
      expect.stringMatching(/^ {2}✗ broken {4}invalid · \S/),
      '  ✓ solo      1 agent step · 1 decision',
      '',
      ...START,
      '',
      '  Recent',
      '  ■ ended     pair-1219-0900-cd34  1d ago',
      '',
      '',
    ]);
    expect(selectedText(a)).toBe('check');
    expect(lines.at(-1)).toBe(' enter canvas · q quit · ? help');
  });

  it('N active runs of this repo (other repos filtered out); stalled runs need you', () => {
    const other = path.join(tmp, 'other');
    const runs = [entry('a-1220-1000-aaaa', repo, { started_at: '2026-12-20T10:00:00Z' }), entry('b-1220-1100-bbbb', repo), entry('c-1220-1100-cccc', other)];
    const snaps = [snap('a-1220-1000-aaaa', repo, [{ id: 'w', status: 'ok' }], { state: 'paused', detail: 'stalled' }), snap('b-1220-1100-bbbb', repo, [{ id: 'w' }], { state: 'paused', detail: 'you paused' })];
    const { a } = home({ index: runs, snaps, live: true });
    const lines = dump(a);
    expect(lines.slice(2, 10)).toEqual([
      '  Needs you',
      '❯ ⊘ stalled   a  my-app · a-1220-1000-aaaa  open the canvas to recover',
      '    checking the active runs…', // the daemon has said nothing of the one elsewhere
      '',
      '  Active runs',
      '  ‖ paused    b-1220-1100-bbbb  0/1 done · you paused',
      '  ‖ paused    a-1220-1000-aaaa  1/1 done · stalled',
      '',
    ]);
    expect(lines.join('\n')).not.toContain('c-1220');
  });

  it('preserves distinct run suffixes, repo names and gate iterations in an 80-column inbox', () => {
    const ids = ['solo-feature-review-1220-1100-ab12', 'solo-feature-review-1220-1100-cd34'];
    const { a } = home({
      index: ids.map((id) => entry(id, repo)),
      snaps: ids.map((id, i) => snap(id, repo, [{ id: 'land', label: 'Land changes?', type: 'gate', status: 'waiting on you', iter: i + 1 }])),
    });
    a.scr.resize(80, 24);
    const rows = dump(a).slice(3, 5);
    expect(rows[0]).toMatch(/my-app · solo-\S*ab12 #1$/);
    expect(rows[1]).toMatch(/my-app · solo-\S*cd34 #2$/);

    const api = path.join(tmp, 'api');
    const web = path.join(tmp, 'web');
    const cross = home({
      index: [entry('api-feature-checkout-release-2026', api), entry('web-feature-checkout-release-2026', web)],
      snaps: [
        snap('api-feature-checkout-release-2026', api, [{ id: 'land', label: 'Land changes?', type: 'gate', status: 'waiting on you', iter: 1 }]),
        snap('web-feature-checkout-release-2026', web, [{ id: 'land', label: 'Land changes?', type: 'gate', status: 'waiting on you', iter: 1 }]),
      ],
    });
    cross.a.scr.resize(80, 24);
    const crossRows = dump(cross.a).slice(3, 5);
    expect(crossRows[0]).toContain('api · ');
    expect(crossRows[1]).toContain('web · ');
    expect(crossRows[0]).toContain('release-2026 #1');
    expect(crossRows[1]).toContain('release-2026 #1');
  });

  it('active runs before the daemon answers: "checking", then why it does not', () => {
    const { a } = home({ index: [entry('a-1220-1000-aaaa', repo)] });
    expect(dump(a)[0]).toBe(right(' Home · my-app (main)', '… connecting'));
    expect(dump(a).slice(2, 7)).toEqual(['  Needs you', '    checking the active runs…', '', '  Active runs', '❯ ○ active    a-1220-1000-aaaa']);
    a.daemonError = 'connect ENOENT';
    expect(dump(a)[0]).toBe(right(' Home · my-app (main)', '○ offline'));
    expect(dump(a)[3]).toBe('    daemon not reachable (connect ENOENT); retrying…');
  });

  it('says that nothing is known of a run elsewhere, also when no run is active here', () => {
    const { a } = home({ index: [entry('a-1220-1000-aaaa', path.join(tmp, 'other'))] });
    a.daemonError = 'connect ENOENT';
    expect(dump(a).slice(2, 6)).toEqual(['  Needs you', '    daemon not reachable (connect ENOENT); retrying…', '', '  Start']);
  });

  it.each([58, 132])('outside a git repo: runs of every repo, one line about Git, and only what works there (%i columns)', (cols) => {
    const r2 = path.join(tmp, 'web');
    const runs = [entry('a-1220-1000-aaaa', repo, { started_at: '2026-12-20T10:00:00Z' }), entry('b-1220-1100-bbbb', r2), entry('z-1218-1100-zzzz', r2, { status: 'ended', started_at: '2026-12-18T11:00:00Z' })];
    const { a } = home({ index: runs, repo: null, live: true, opts: { workdir: tmp }, snaps: [snap('a-1220-1000-aaaa', repo, [{ id: 'w' }]), snap('b-1220-1100-bbbb', r2, [{ id: 'w', status: 'needs you', detail: 'asks a question' }])] });
    a.scr.resize(cols, 30);
    const wide = cols > 100;
    expect(dump(a).slice(0, wide ? 21 : 22)).toEqual([
      right(' Home · not in a Git repository', '● live', cols),
      '─'.repeat(cols),
      '  Needs you',
      `❯ ◉ blocked   w  web · b-1220-1100-bbbb #1  ${wide ? 'asks a question' : 'asks a quest…'}`,
      '',
      '  Active runs',
      '  ● running   b-1220-1100-bbbb  web · 0/1 done',
      '  ● running   a-1220-1000-aaaa  my-app · 0/1 done',
      '',
      ...(wide ? ['  Not in a Git repository: cd into one to see and run its workflows.'] : ['  Not in a Git repository: cd into one to see and run its', '  workflows.']),
      '',
      '  Start',
      wide ? '  + Ask open agents…  agents open in Rex answer; one of them writes the report' : '  + Ask open agents…  agents open in Rex answer; one of …',
      wide ? '  + Discuss between open agents…  two agents open in Rex trade rounds → report' : '  + Discuss between open agents…  two agents open in Rex…',
      wide ? '  + Combine replies…  one agent combines what open agents already answered' : '  + Combine replies…  one agent combines what open agent…',
      '  + Try demo  a sample run with fake agents',
      '',
      '  Recent',
      '  ■ ended     z-1218-1100-zzzz  web · 2d ago',
      '',
      '',
    ]);
  });

  it('only shows the 10 newest ended runs', () => {
    const runs = Array.from({ length: 12 }, (_, i) => entry(`r-1201-10${String(i).padStart(2, '0')}-aaaa`, repo, { status: 'ended', started_at: `2026-12-01T10:${String(i).padStart(2, '0')}:00Z` }));
    const { a } = home({ index: runs });
    const text = dump(a).join('\n');
    expect(text.match(/■ ended/g)).toHaveLength(10);
    expect(text).toContain('r-1201-1011-aaaa');
    expect(text).not.toContain('r-1201-1001-aaaa');
    expect(text.indexOf('r-1201-1011')).toBeLessThan(text.indexOf('r-1201-1010'));
  });
});

describe('what Home says about how current it is', () => {
  const A = 'solo-1220-1100-ab12';
  const gate: Partial<NodeView> = { id: 'land_gate', type: 'gate', status: 'waiting on you' };
  const at = (ms: number) => new Date(ms).toTimeString().slice(0, 5);
  const claims = /Nothing needs you|No active|No run|\(0\)|\b0 (waiting|active)|idle/;

  it.each([58, 132])('without a daemon and before any news it says so, and claims nothing (%i columns)', (cols) => {
    writeWorkflow('ship', generateWorkflow('pair'));
    const { a } = home({ index: [entry(A, repo)] });
    a.daemonError = 'it is not running; opening a run starts it';
    a.scr.resize(cols, 30);
    const lines = dump(a);
    expect(lines[0]).toMatch(/^ Home · my-app \(main\) +○ offline$/);
    expect(lines.join(' ').replace(/ +/g, ' ')).toContain('daemon not reachable (it is not running; opening a run starts it); retrying…');
    expect(lines).toContain('❯ ○ active    solo-1220-1100-ab12');
    expect(lines).toContain('  ✓ ship      2 agent steps · 1 decision');
    expect(lines.join('\n')).not.toMatch(claims);
  });

  it('a workflow without a known shape has only its name', () => {
    writeWorkflow('ship', generateWorkflow('pair'));
    const { a } = home({ opts: { validate: () => ({ ok: true }) } });
    expect(dump(a).slice(2, 5)).toEqual(['  Workflows', '❯ ✓ ship', '']);
  });

  it.each([58, 132])('after the daemon went away the last known rows stay, marked as such and without their accents (%i columns)', (cols) => {
    let now = NOW;
    const { a } = home({ index: [entry(A, repo)], snaps: [snap(A, repo, [gate])], live: true, opts: { now: () => now } });
    a.scr.resize(cols, 30);
    const color = (y: number) => a.scr.back[y * cols + 2].sgr as string;
    const rowOf = (word: string) => dump(a).findIndex((l) => l.includes(word));
    expect(color(rowOf('● running'))).toBe(a.p.working);
    now += 25 * 60_000;
    a.lost(a.ipc, 'daemon connection closed');
    const lines = dump(a);
    expect(lines[0]).toMatch(new RegExp(`○ offline · ${at(NOW)}$`)); // when it last said something, not now
    expect(lines[2]).toBe(`  Last known, ${at(NOW)}. The daemon is offline.`);
    expect(lines[5]).toContain('◇ decision  land_gate');
    expect(color(rowOf('● running'))).toBe(a.p.dim);
    // Of a run that began since, nothing is known.
    a.index['new-1220-1220-cccc'] = entry('new-1220-1220-cccc', repo);
    expect(dump(a).join(' ').replace(/ +/g, ' ')).toContain('daemon not reachable (daemon connection closed); retrying…');
    // Once no run is active any more, nothing on the screen is from the daemon.
    for (const e of Object.values(a.index) as RunIndexEntry[]) e.status = 'ended';
    a.refresh();
    expect(dump(a).join('\n')).not.toMatch(/Last known|daemon/);
    expect(dump(a).join('\n')).not.toMatch(claims);
  });

  it('notices that the connection ended also while no run is active', async () => {
    let end = () => {};
    const ctx = home({ index: [entry(A, repo)] });
    const ipc: HomeIpc = { call: (async () => ({ runs: [] })) as unknown as HomeIpc['call'], onEvent() {}, close() {}, onClose: (fn) => void (end = fn) };
    ctx.a.connect = async () => ipc;
    ctx.a.maybeConnect();
    await vi.waitFor(() => expect(dump(ctx.a)[0]).toContain('● live'));
    ctx.index[A]!.status = 'ended';
    ctx.a.refresh();
    end();
    expect(dump(ctx.a)[0]).toContain(`○ offline · ${at(NOW)}`);
  });

  it.each([58, 132])('a registry that cannot be read is said, what was known stays, and it is read again (%i columns)', async (cols) => {
    let broken = true;
    const index = { [A]: entry(A, repo), old: entry('old', repo, { status: 'ended' }) };
    const { a } = home({ opts: { readIndex: () => { if (broken) throw new Error('Unexpected end of JSON input\nmore'); return index; } } });
    a.scr.resize(cols, 30);
    const text = () => dump(a).join(' ').replace(/ +/g, ' ');
    const said = '⚠ The registry of runs cannot be read, so runs may be missing or old: Unexpected end of JSON input';
    expect(text()).toContain(said);
    expect(text()).not.toMatch(claims);
    expect(text()).toContain('+ Solo');
    broken = false;
    await a.tick();
    expect(text()).not.toContain('registry');
    expect(text()).toContain(`${A} `);
    broken = true;
    await a.tick();
    expect(a.closed).toBe(false);
    expect(text()).toContain(said);
    expect(text()).toContain(`${A} `);
  });

  it('starts with a registry that cannot be read', async () => {
    const { a, term } = home();
    a.closed = true;
    a.readIndex = () => { throw new Error('EACCES'); };
    const p = a.run();
    await vi.waitFor(() => expect(term.listenerCount('key')).toBe(1));
    expect(dump(a)[2]).toContain('⚠ The registry of runs cannot be read');
    term.emit('key', ch('q'));
    await expect(p).resolves.toEqual({ kind: 'quit' });
  });
});

describe('what the daemon says of the runs', () => {
  const A = 'solo-1220-1100-aaaa';
  const B = 'solo-1220-1000-bbbb';
  const gate = (over: Partial<NodeView> = {}): Partial<NodeView> => ({ id: 'land_gate', type: 'gate', status: 'waiting on you', ...over });
  const update = (s: RunSnapshot): IpcEvent => ({ event: 'run_update', run_id: s.run_id, snapshot: s });
  const removed = (run_id: string): IpcEvent => ({ event: 'run_removed', run_id });

  /** Home connected to a daemon that has `runs`, and answers `status` when `hold` lets it. */
  async function connected(runs: RunSnapshot[], hold: { answer?: Promise<void> } = {}) {
    const daemon = { runs, push: (_e: IpcEvent) => {}, hold };
    const ipc: HomeIpc = {
      call: (async (method: string) => {
        if (method !== 'status') return { ok: true };
        const now = daemon.runs;
        await daemon.hold.answer;
        return { runs: now };
      }) as HomeIpc['call'],
      onEvent: (fn) => void (daemon.push = fn),
      close() {},
    };
    const { a } = home({ index: [entry(A, repo), entry(B, repo, { started_at: '2026-12-20T10:00:00Z' })], opts: { connect: async () => ipc } });
    a.closedP = new Promise(() => {}); // it is open, as after run()
    a.maybeConnect();
    if (!hold.answer) await vi.waitFor(() => expect(dump(a)[0]).toContain('● live'));
    return { a, daemon };
  }
  const waiting = (a: any) => dump(a).filter((l) => l.includes('◇ decision'));

  it('a run it says is gone is not shown as it was, however often it is asked, and Enter opens nothing', async () => {
    const { a, daemon } = await connected([snap(A, repo, [gate()])]);
    await a.onKey(named('home'));
    expect(waiting(a)).toEqual([expect.stringMatching(/^❯ .*aaaa/)]);
    daemon.runs = [];
    daemon.push(removed(A));
    for (let i = 0; i < 2; i++) {
      expect(waiting(a)).toEqual([]);
      expect(dump(a)[0]).toContain('● live');
      await a.onKey(named('enter'));
      expect(a.closed).toBe(false);
      await a.tick();
    }
  });

  it('nor one that a full answer leaves out, and what it says instead claims nothing and waits for nothing', async () => {
    const { a, daemon } = await connected([snap(A, repo, [gate()]), snap(B, repo, [gate()])]);
    daemon.runs = [snap(B, repo, [gate()])];
    await a.tick();
    expect(waiting(a)).toEqual([expect.stringContaining(B)]);
    const lines = dump(a);
    expect(lines.join('\n')).not.toMatch(/checking|not reachable/);
    expect(lines).toContain(`❯ ○ unknown   ${A}  the daemon does not have it`);
    // Offline again, that is not known any more either.
    a.lost(a.ipc, 'daemon connection closed');
    expect(dump(a).join('\n')).toContain('daemon not reachable (daemon connection closed); retrying…');
    expect(dump(a)).toContain(`❯ ○ active    ${A}`);
    expect(waiting(a)).toHaveLength(1); // the last that was heard of the other one stays
  });

  it.each(['the first answer', 'a later one'])('what it pushed while %s was under way is newer than that', async (which) => {
    let release = () => {};
    const answer = new Promise<void>((r) => (release = r));
    const first = which === 'the first answer';
    const { a, daemon } = await connected([snap(A, repo, [gate()])], first ? { answer } : {});
    let asked: Promise<void> | undefined;
    if (!first) {
      daemon.hold = { answer };
      asked = a.tick();
    }
    await new Promise((r) => setImmediate(r));
    daemon.push(removed(A));
    daemon.push(update(snap(B, repo, [gate({ iter: 2 })])));
    release();
    await asked;
    await vi.waitFor(() => expect(dump(a)[0]).toContain('● live'));
    await new Promise((r) => setImmediate(r));
    expect(waiting(a)).toEqual([expect.stringContaining(`${B} #2`)]);
  });
});

describe('the rows of Home', () => {
  const nodes: Partial<NodeView>[] = [
    { id: 'land_gate', type: 'gate', status: 'waiting on you' },
    { id: 'coder', status: 'needs you', detail: 'asks which parser to use' },
    { id: 'reviewer', status: 'quiet' },
    { id: 'check', holds: [{ id: 'h', reason: 'dead_agent', detail: 'pane closed' }] },
  ];
  const busy = () => {
    writeWorkflow('ship', generateWorkflow('pair'));
    writeWorkflow('empty', { nodes: [], edges: [] });
    writeWorkflow('torn', '{');
    const id = 'solo-1220-1100-ab12';
    return home({ index: [entry(id, repo), entry('late-1220-1000-ffff', repo, { started_at: '2026-12-20T10:00:00Z' }), entry('pair-1219-0900-cd34', repo, { status: 'ended' })], snaps: [snap(id, repo, nodes, { state: 'paused', detail: 'stalled' })], live: true });
  };

  it.each([58, 80])('two different ones never read the same at %i columns', (cols) => {
    const long = 'fix-the-login-redirect-on-expired-sessions';
    const ids = [`${long}-1220-1100-ab12`, `${long}-1220-1100-cd34`, `${long}-1220-1101-ab12`, `${long}-1219-1100-ab12`, 'solo-1220-1100-ab12'];
    const repos = [repo, path.join(tmp, 'clients/north/storefront-web'), path.join(tmp, 'clients/south/storefront-web'), repo, path.join(tmp, 'clients/south/storefront-api')];
    const gates = ['review_of_the_frontend_components', 'review_of_the_backend_components'].map((id): Partial<NodeView> => ({ id, type: 'gate', status: 'waiting on you' }));
    const { a } = home({ index: ids.map((id, i) => entry(id, repos[i]!)), snaps: ids.map((id, i) => snap(id, repos[i]!, gates, { state: 'paused', detail: 'stalled' })), live: true });
    a.scr.resize(cols, 40);
    const rows = dump(a).map((l) => l.slice(2)).filter((l) => /^[◇⊘●‖] /.test(l));
    expect(rows).toHaveLength(ids.length * 3 + 2);
    expect(new Set(rows).size).toBe(rows.length);
    for (const l of rows) expect(l.length).toBeLessThanOrEqual(cols - 2);
  });

  describe('at 58 columns no two of them look the same, whichever is selected', () => {
    const gate = (id: string, label = id): Partial<NodeView> => ({ id, label, type: 'gate', status: 'waiting on you' });
    const nightly = ['a', 'b'].flatMap((x) => ['a', 'b'].map((y) => `nightly-prod-${x}-deployment-${y}-baseline`));
    const shared = () => path.join(tmp, 'very-long-repository-name-shared');
    const mate = 'integration_test_of_the_whole_storefront';
    it.each<[string, () => Parameters<typeof home>[0]]>([
      ['one gate in runs whose ids differ in two places', () => ({
        index: [entry('solo-1220-1100-ab12', repo), ...nightly.map((id) => entry(id, shared()))],
        snaps: [snap('solo-1220-1100-ab12', repo, [gate('land_gate')]), ...nightly.map((id) => snap(id, shared(), [gate('land_gate')]))],
      })],
      ['steps whose names differ in the middle', () => ({
        index: [entry('nightly-1220-1100-ab12', shared())],
        snaps: [snap('nightly-1220-1100-ab12', shared(), [gate('integration_test_alpha_linux'), gate('integration_test_bravo_linux')])],
      })],
      ['steps with one label', () => ({
        index: [entry('nightly-1220-1100-ab12', shared())],
        snaps: [snap('nightly-1220-1100-ab12', shared(), [gate('approve_api', 'Approve the release'), gate('approve_web', 'Approve the release')])],
      })],
      ['steps, runs and repositories that all differ in two places', () => ({
        index: nightly.map((id, i) => entry(id, `${shared()}-${i % 2}-of-${i >> 1}-storefronts`)),
        snaps: nightly.map((id, i) => snap(id, `${shared()}-${i % 2}-of-${i >> 1}-storefronts`, ['a', 'b'].flatMap((x) => ['a', 'b'].map((y) => gate(`integration_test_${x}_of_${y}_linux`))))),
      })],
      ['runs that are active, and runs that ended', () => ({
        repo: null,
        index: ['a', 'b'].flatMap((x) => ['a', 'b'].flatMap((y) => (['active', 'ended'] as const).map((status) => entry(`${mate}-${x}-on-${y}-${status}`, shared(), { status })))),
      })],
      ['workflows', () => {
        for (const x of ['a', 'b']) for (const y of ['a', 'b']) writeWorkflow(`${mate}_${x}_on_${y}_linux`, generateWorkflow('solo'));
        return {};
      }],
    ])('%s', async (_what, given) => {
      const { a } = home({ live: true, ...given() });
      a.scr.resize(58, 60);
      dump(a);
      const items = a.rows.filter((r: any) => r.kind === 'item').length;
      for (let i = 0; i < items; i++) {
        const lines = dump(a).slice(2, -1);
        const shown = lines.filter((l) => /^[ ❯] [◇●○■✓✗+] /.test(l)).map((l) => l.slice(2));
        expect(shown).toHaveLength(items);
        expect(new Set(shown).size, shown.join('\n')).toBe(items);
        expect(lines.filter((l) => l.startsWith('❯'))).toHaveLength(1);
        await a.onKey(named('down'));
      }
    });
  });

  it('the footer names what the keys do for each of them, and nothing that does not work', async () => {
    const { a } = busy();
    const said: Record<string, string> = {};
    for (;;) {
      const name = selectedText(a);
      if (name in said) break;
      said[name] = dump(a).at(-1)!.trim();
      await a.onKey(named('down'));
    }
    expect(said).toEqual({
      solo: 'enter canvas · q quit · ? help',
      land_gate: 'enter canvas · q quit · ? help',
      coder: 'enter canvas · q quit · ? help',
      reviewer: 'enter canvas · q quit · ? help',
      check: 'enter canvas · q quit · ? help',
      'solo-1220-1100-ab12': 'enter canvas · q quit · ? help',
      'late-1220-1000-ffff': 'enter canvas · q quit · ? help',
      empty: 'e edit · q quit · ? help',
      ship: 'enter preview · e edit · q quit · ? help',
      torn: 'q quit · ? help',
      Solo: 'enter preview · q quit · ? help',
      Discuss: 'enter choose agents · q quit · ? help',
      Panel: 'enter choose agents · q quit · ? help',
      'More…': 'enter list templates · q quit · ? help',
      'New…': 'enter name it · q quit · ? help',
      'Combine replies…': 'enter choose a tab · q quit · ? help',
      'Try demo': 'enter start the demo · q quit · ? help',
      'pair-1219-0900-cd34': 'q quit · ? help',
    });
  });

  it('with the selection gone the footer has only the keys that select', async () => {
    const { a } = busy();
    await select(a, 'ship');
    fs.rmSync(path.join(repo, '.rex-wf', 'workflows', 'ship.json'));
    a.refresh();
    const lines = dump(a);
    expect(lines.at(-1)).toBe(' ↑↓ select · q quit · ? help');
    expect(lines.filter((l) => l.startsWith('❯'))).toEqual([]);
  });

  it('without colour the selected row and every state can be told', () => {
    const { a } = busy();
    a.scr.resize(100, 40);
    const lines = dump(a);
    expect(lines.filter((l) => l.startsWith('❯'))).toHaveLength(1);
    const marks = lines.map((l) => l.slice(2, 14).trimEnd()).filter((l) => /^[^\w\s─+] [a-z]/.test(l));
    expect(marks).toEqual(['⊘ stalled', '◇ decision', '◉ blocked', '◉ quiet', '⚠ hold', '‖ paused', '○ active', '✗ empty', '✓ ship', '✗ torn', '■ ended']);
    expect(lines.filter((l) => l.startsWith('  ✗')).every((l) => l.includes('invalid'))).toBe(true);
  });

  it('under 10 rows there is no rule, and the list begins under the header', () => {
    const { a } = home();
    a.scr.resize(58, 9);
    expect(dump(a)[1]).toBe('  Start');
    a.scr.resize(58, 10);
    expect(dump(a).slice(1, 3)).toEqual(['─'.repeat(58), '  Start']);
  });

  it.each(['dark', 'light'] as const)('a hold has the ink of what failed, selected or not, and the other kinds that of what needs somebody (%s)', async (theme) => {
    const { a } = busy();
    a.p = palette(theme === 'dark');
    a.scr.resize(100, 40);
    const p = a.p;
    const seen: string[] = [];
    for (let i = 0; i < 5; i++) {
      dump(a).forEach((l, y) => {
        const word = /^[ ❯] (?:⚠ (hold)|[◇◉⊘] (decision|blocked|quiet|stalled)) /.exec(l);
        if (!word) return;
        const on = l.startsWith('❯');
        const ink = (on ? p.sel : p)[word[1] ? 'error' : 'needs'];
        for (const x of [2, 4]) expect(a.scr.back[y * 100 + x].sgr, l).toContain(ink);
        if (on) seen.push((word[1] ?? word[2])!);
      });
      await a.onKey(named('down'));
    }
    expect(seen).toEqual(['stalled', 'decision', 'blocked', 'quiet', 'hold']);
  });

  it.each(['dark', 'light'] as const)('all text can be read in the %s theme, as sent and as Rex may draw it', async (theme) => {
    const { a } = busy();
    a.p = palette(theme === 'dark');
    a.scr.resize(100, 40);
    const hex = (sgr: string, layer: 38 | 48) => {
      const m = new RegExp(`${layer};2;(\\d+);(\\d+);(\\d+)`).exec(sgr);
      return m && `#${m.slice(1).map((v) => Number(v).toString(16).padStart(2, '0')).join('')}`;
    };
    const check = () => {
      a.render();
      let filled = 0;
      (a.scr.back as { ch: string; sgr: string }[]).forEach((c, i) => {
        const bg = hex(c.sgr, 48) ?? TOKENS[theme].canvas;
        if (hex(c.sgr, 48)) filled++;
        // The rule under the header and the dots between the keys say nothing.
        if (!c.ch.trim() || c.ch === '─' || (c.ch === '·' && i >= 39 * 100)) return;
        const fg = hex(c.sgr, 38)!;
        for (const ink of [fg, snapped(theme, fg)]) expect(contrast(hexRgb(ink), hexRgb(bg)), `${c.ch} ${ink} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      });
      expect(filled).toBe(100); // the selected row, from edge to edge, and nothing else
    };
    for (let i = 0; i < 18; i++) {
      check();
      await a.onKey(named('down'));
    }
    a.flash('something went wrong', true);
    check();
    a.message = null;
    a.lost(a.ipc, 'gone');
    check();
  });
});

describe('Home navigation and actions', () => {
  it('arrow keys skip headers and guidance rows; End / Home jump; the selection survives a refresh', async () => {
    writeWorkflow('solo', generateWorkflow('solo'));
    const { a, index } = home({ index: [entry('pair-1219-0900-cd34', repo, { status: 'ended' })] });
    expect(selectedText(a)).toBe('solo');
    await a.onKey(named('down'));
    expect(selectedText(a)).toBe('Solo');
    for (let i = 0; i < 7; i++) await a.onKey(ch('j'));
    expect(selectedText(a)).toBe('pair-1219-0900-cd34');
    await a.onKey(ch('j'));
    expect(selectedText(a)).toBe('pair-1219-0900-cd34');
    await a.onKey(named('home'));
    expect(selectedText(a)).toBe('solo');
    await a.onKey(named('end'));
    expect(selectedText(a)).toBe('pair-1219-0900-cd34');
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
    expect(a.result).toEqual({ kind: 'canvas', runId: 'solo-1220-1100-ab12', focus: { node_id: 'g', iter: 1, pending_gate: true } });
    expect(a.closed).toBe(true);
    const b = home({ index: runs }).a;
    expect(selectedText(b)).toBe('solo-1220-1100-ab12');
    await b.onKey(named('enter'));
    expect(b.result).toEqual({ kind: 'canvas', runId: 'solo-1220-1100-ab12' });
  });

  it('jumps to a specific gate from another repo while Running remains repo-scoped', async () => {
    const other = path.join(tmp, 'other-repo');
    const { a } = home({
      index: [entry('other-run', other)],
      snaps: [snap('other-run', other, [
        { id: 'first', type: 'gate', status: 'waiting on you' },
        { id: 'second', type: 'gate', status: 'waiting on you', iter: 7 },
      ])],
    });
    expect(dump(a).join('\n')).toMatch(/other-repo · other-run #7/);
    expect(dump(a)).not.toContain('  Active runs');
    await a.onKey(named('down'));
    await a.onKey(named('enter'));
    expect(a.result).toEqual({ kind: 'canvas', runId: 'other-run', focus: { node_id: 'second', iter: 7, pending_gate: true } });
  });

  it('Enter on a workflow previews it; Start asks for the task, then execs rex-wf run and opens the run\'s canvas', async () => {
    gitRepo();
    const file = writeWorkflow('solo', generateWorkflow('solo'));
    const before = repoState();
    const { a } = home({ opts: { detect: only('claude') } });
    expect(selectedText(a)).toBe('solo');
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('launch');
    const box = dump(a).join('\n');
    expect(box).toContain('Run solo (workflow)');
    expect(box).toContain('Claude · new worktree · tests skipped · approval before merge to main');
    expect(box).toContain('Tests: SKIPPED');
    expect(dump(a).at(-1)).toContain('[S/Enter] Start · [E] Edit settings · [Esc] cancel');
    const sha = a.mode.l.preview.plan_sha;
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('input');
    expect(dump(a).at(-1)).toContain('Task for solo: █');
    await a.onKey(named('enter')); // empty: refused, prompt stays
    expect(a.mode.kind).toBe('input');
    expect(a.message.text).toMatch(/type the task/);
    await type(a, 'fix it');
    expect(repoState()).toBe(before); // nothing written before Start
    await a.onKey(named('enter'));
    const r = a.result as Extract<HomeExit, { kind: 'exec' }>;
    expect(r.kind).toBe('exec');
    expect(r.then).toBe('canvas');
    expect(r.cwd).toBe(repo);
    expect(r.runId).toMatch(/^solo-\d{4}-\d{4}-[a-z0-9]{1,4}$/);
    expect(r.argv).toEqual(['/abs/bin/rex-wf', 'run', file, `--expect-plan=${sha}`, '--input=fix it', `--run-id=${r.runId}`]);
  });

  it('Start runs only the confirmed plan: a workflow changed meanwhile shows the new confirmation instead of starting', async () => {
    gitRepo();
    const wf = generateWorkflow('solo') as any;
    const file = writeWorkflow('solo', wf);
    const { a } = home({ opts: { detect: only('claude') } });
    await a.onKey(named('enter'));
    expect(dump(a).join('\n')).toContain('Tests: SKIPPED');
    const confirmed = a.mode.l.preview.plan_sha;
    expect(confirmed).toMatch(/^[0-9a-f]{64}$/);
    // Someone sets a real test command while the confirmation is open.
    writeWorkflow('solo', { ...wf, params: { ...wf.params, test_cmd: 'rm -rf build && npm test' } });
    await a.onKey(named('enter'));
    await type(a, 'fix it');
    await a.onKey(named('enter'));
    expect(a.result).toEqual({ kind: 'quit' }); // nothing started
    expect(a.mode.kind).toBe('launch');
    expect(a.message).toMatchObject({ error: true, text: expect.stringMatching(/^the plan changed since you confirmed it/) });
    expect(dump(a).join('\n')).toContain('Tests: rm -rf build && npm test');
    const fresh = a.mode.l.preview.plan_sha;
    expect(fresh).not.toBe(confirmed);
    // Start on the new confirmation runs it, pinned to what was shown (the task is kept).
    await a.onKey(named('enter'));
    const r = a.result as Extract<HomeExit, { kind: 'exec' }>;
    expect(r.argv).toEqual(['/abs/bin/rex-wf', 'run', file, `--expect-plan=${fresh}`, '--input=fix it', `--run-id=${r.runId}`]);
  });

  it('a workflow whose missing agent is added while Home is open becomes runnable (no restart)', async () => {
    gitRepo();
    const wf = generateWorkflow('solo') as any;
    writeWorkflow('ext', { ...wf, name: 'ext', agents: {}, nodes: wf.nodes.map((n: any) => (n.id === 'worker' ? { ...n, agent: 'ext' } : n)) });
    const { a } = home({ opts: { detect: only('claude') } });
    expect(selectedText(a)).toBe('ext');
    expect(a.workflows[0].ok).toBe(false);
    await a.onKey(named('enter'));
    expect(a.message.text).toMatch(/^ext is invalid/);
    // The agent definition appears; the workflow file itself is untouched.
    fs.mkdirSync(path.join(repo, '.rex-wf', 'agents'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.rex-wf', 'agents', 'ext.json'), JSON.stringify({ provider: 'claude' }));
    await a.onKey(named('enter')); // Run revalidates an invalid workflow
    expect(a.mode.kind).toBe('launch');
    expect(a.mode.l.preview.ok).toBe(true);
    expect(a.workflows[0].ok).toBe(true);
    // A refresh notices agent changes too: removing it marks the row invalid again.
    await a.onKey(named('esc'));
    fs.rmSync(path.join(repo, '.rex-wf', 'agents', 'ext.json'));
    a.refresh();
    expect(a.workflows[0].ok).toBe(false);
  });

  it('test command editing only for a test step that is exactly one param reference', async () => {
    gitRepo();
    const wf = generateWorkflow('solo') as any;
    const withCmd = (cmd: string, params: Record<string, string>) => ({ ...wf, params, nodes: wf.nodes.map((n: any) => (n.id === 'test' ? { ...n, cmd } : n)) });
    writeWorkflow('part', withCmd('make {{params.suite}}', { suite: 'unit' }));
    writeWorkflow('whole', withCmd(' {{ params.suite }} ', { suite: 'make unit' }));
    const { a } = home({ opts: { detect: only('claude') } });
    await select(a, 'part');
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('launch');
    await a.onKey(ch('e'));
    expect(a.mode.kind).toBe('launch');
    expect(a.message).toMatchObject({ error: true, text: expect.stringMatching(/has nothing to set here/) });
    await a.onKey(named('esc'));
    await select(a, 'whole');
    await a.onKey(named('enter'));
    await a.onKey(ch('e'));
    expect(a.mode.items.map((i: any) => i.label)).toEqual(['test command']);
    await a.onKey(named('enter'));
    expect(a.mode).toMatchObject({ kind: 'input', buf: 'make unit' });
  });

  it('mixed test steps: {{params.test_cmd}} (default true) plus a fixed make lint still offers the test command', async () => {
    gitRepo();
    writeWorkflow('mixed', withLint(generateWorkflow('solo') as any, 'true'));
    const { a } = home({ opts: { detect: only('claude') } });
    await select(a, 'mixed');
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('launch');
    expect(a.mode.l.preview.tests.node).toBe('lint'); // the aggregate's representative is the fixed step
    const pv = a.mode.l.preview;
    expect(testParamOf(pv)).toEqual({ node: 'test', param: 'test_cmd' });
    // A preview from an older rex-wf (no `editable`) falls back to the representative step.
    expect(testParamOf({ ...pv, tests: { ...pv.tests, editable: undefined } })).toBeNull();
    expect(testParamOf({ ...pv, tests: { ...pv.tests, node: 'test', editable: undefined } })).toEqual({ node: 'test', param: 'test_cmd' });
    await a.onKey(ch('e'));
    expect(a.mode.kind).toBe('menu');
    expect(a.mode.items.map((i: any) => [i.label, i.hint])).toEqual([['test command', '(none: tests are skipped)']]);
    await a.onKey(named('enter'));
    expect(a.mode).toMatchObject({ kind: 'input', title: 'Test command (empty: no tests)', buf: '' });
    await type(a, 'npm test');
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('launch');
    expect(a.mode.l.preview.params.effective.test_cmd).toBe('npm test');
    await a.onKey(ch('e'));
    expect(a.mode.items.map((i: any) => [i.label, i.hint])).toEqual([['test command', 'npm test']]);
    await a.onKey(named('enter'));
    expect(a.mode).toMatchObject({ kind: 'input', buf: 'npm test' });
  });

  it('an overflowing confirmation scrolls at 80x24: every test command and the base can be brought into view; Start still works', async () => {
    gitRepo();
    const sha = git(repo, 'rev-parse', 'HEAD');
    const team = generateWorkflow('team', { coders: Array(7).fill('claude') }) as any;
    writeWorkflow('big', withLint({ ...team, name: 'big', params: { test_cmd: 'npm test' } }, null));
    const { a, term } = home({ opts: { detect: only('claude') } });
    term.cols = 80;
    term.rows = 24;
    a.scr.resize(80, 24);
    await select(a, 'big');
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('launch');
    // Every line of the preview (its start: the summary wraps), the test commands and the base above all.
    const wanted = ['test: npm test', 'lint: make lint', `main@${sha.slice(0, 10)}`];
    const all = [...new Set([...wanted, ...previewLines(a.mode.l.preview).filter((l) => !l.startsWith('Runs in')).map((l) => l.trimEnd().slice(0, 40)).filter(Boolean)])];
    const seen = new Set<string>();
    const look = () => {
      const t = dump(a).join('\n');
      expect(t).toContain('[S/Enter] Start'); // the keys stay in view
      for (const w of all) if (t.includes(w)) seen.add(w);
      return t;
    };
    const first = look();
    expect(first).toContain('↓ more'); // it does not fit
    expect(first).not.toContain('↑ more');
    expect(first).toMatch(/lines 1–\d+ of \d+/);
    for (let i = 0; i < 40 && !look().includes('↑ more'); i++) await a.onKey(named('down'));
    expect(a.mode.kind).toBe('launch');
    for (let i = 0; i < 10 && look().includes('↓ more'); i++) await a.onKey(named('pgdn'));
    const last = look();
    expect(last).not.toContain('↓ more');
    expect([...seen].sort()).toEqual([...all].sort());
    // PgUp / the wheel scroll back; Esc-free keys still act on the box.
    await a.onKey(named('pgup'));
    await a.onKey(named('pgup'));
    await a.onKey(named('pgup'));
    expect(look()).not.toContain('↑ more');
    a.onMouse({ ...click(40, 12), wheel: 1 });
    expect(look()).toContain('↑ more');
    a.onMouse({ ...click(40, 12), wheel: -1 });
    expect(look()).not.toContain('↑ more');
    expect(a.mode.kind).toBe('launch');
    await a.onKey(ch('s'));
    expect(a.mode).toMatchObject({ kind: 'input', title: 'Task for big' });
  });

  it('inside a workflow node pane (REX_WF_NODE) Run is refused up front: runs do not nest', async () => {
    writeWorkflow('solo', generateWorkflow('solo'));
    const { a } = home({ opts: { env: { REX_WF_NODE: 'coder' } } });
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('normal');
    expect(a.message).toMatchObject({ error: true, text: expect.stringMatching(/do not nest.*"coder"/) });
    expect(a.closed).toBe(false);
  });

  // Dogfooding [P2]: `pnpm test` inside a rex-wf worker pane inherits REX_WF_NODE; the harness must not.
  it('the home() harness ignores an inherited REX_WF_NODE; an explicit one still blocks nesting', async () => {
    writeWorkflow('solo', generateWorkflow('solo'));
    const saved = process.env.REX_WF_NODE;
    process.env.REX_WF_NODE = 'worker';
    try {
      const { a } = home({ opts: { detect: only('claude') } });
      await a.onKey(named('enter'));
      expect(a.mode.kind).toBe('launch');
      const nested = home({ opts: { env: { REX_WF_NODE: 'worker' } } }).a;
      await nested.onKey(named('enter'));
      expect(nested.mode.kind).toBe('normal');
      expect(nested.message).toMatchObject({ error: true, text: expect.stringMatching(/do not nest.*"worker"/) });
    } finally {
      if (saved === undefined) delete process.env.REX_WF_NODE;
      else process.env.REX_WF_NODE = saved;
    }
  });

  it.each(['{', '{"nodes": 5}'])('neither runs nor edits a file that is no workflow: %s', async (content) => {
    const file = writeWorkflow('broken', content);
    const { a } = home({ opts: { detect: only('claude') } });
    expect(selectedText(a)).toBe('broken');
    for (const key of [named('enter'), ch('e'), ch('r')]) {
      a.message = { text: '', error: false };
      await a.onKey(key);
      expect(a.message).toMatchObject({ error: true, text: expect.stringContaining(file) });
      expect(a.message.text).toContain(`Repair ${file} in a text editor`);
    }
    expect(a.closed).toBe(false);
  });

  it('r runs and e edits a workflow; an invalid one is not run; a preview error refuses Start', async () => {
    const solo = writeWorkflow('solo', generateWorkflow('solo'));
    writeWorkflow('broken', { nodes: [], edges: [] });
    const { a } = home({ opts: { detect: only('claude') } });
    expect(selectedText(a)).toBe('broken');
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('normal');
    expect(a.message.error).toBe(true);
    expect(a.message.text).toMatch(/^broken is invalid: .*\(e edits it\)$/);
    await a.onKey(ch('j'));
    await a.onKey(ch('r'));
    // Not a git repo: the box says why and Start is refused.
    expect(a.mode.kind).toBe('launch');
    expect(dump(a).map((l) => l.replace(/^.*│ | *│$/g, '')).join(' ')).toMatch(/✗ \S+my-app is not in a Git repository, and solo\s+needs one: worker starts an agent in a new worktree/);
    await a.onKey(ch('S'));
    expect(a.mode.kind).toBe('launch');
    expect(a.message).toMatchObject({ error: true, text: expect.stringMatching(/^cannot start: .*is not in a Git repository/) });
    await a.onKey(named('esc'));
    expect(a.mode.kind).toBe('normal');
    expect(a.closed).toBe(false);
    await a.onKey(ch('e'));
    expect(a.result).toEqual({ kind: 'edit', file: solo });
  });

  it('New…: a name opens the editor on a new file; a taken or bad name keeps the prompt', async () => {
    writeWorkflow('taken', generateWorkflow('solo'));
    const { a } = home();
    await select(a, 'New…');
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

  it('More…: pick a template, preview it, Save as workflow writes exactly the preview and opens it; never overwritten', async () => {
    gitRepo();
    const { a } = home({ opts: { detect: only('claude', 'agy', 'codex') } });
    await select(a, 'More…');
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('menu');
    const box = dump(a).join('\n');
    expect(box).toContain('New workflow from a template');
    expect(box).toContain('pair      coder + reviewer on another model');
    await a.onKey(named('down'));
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('launch');
    const preview = a.mode.l.preview;
    expect(dump(a).join('\n')).toContain('Claude coder + Agy reviewer');
    expect(dump(a).at(-1)).toContain('[W] Save as workflow');
    const file = path.join(repo, '.rex-wf', 'workflows', 'pair.json');
    expect(fs.existsSync(file)).toBe(false); // nothing is written before Save
    await a.onKey(ch('W'));
    expect(a.mode).toMatchObject({ kind: 'input', buf: 'pair' });
    await a.onKey(named('enter'));
    expect(a.result).toEqual({ kind: 'edit', file });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(preview.workflow_json);
    expect(preview.workflow_json).toEqual(generateWorkflow('pair'));

    // Again with the same name: refused, the file is untouched; Esc goes back to the box.
    fs.writeFileSync(file, 'mine');
    const b = home({ opts: { detect: only('claude', 'agy', 'codex') } }).a;
    await select(b, 'More…');
    await b.onKey(named('enter'));
    await b.onKey(ch('2')); // digits pick too
    expect(b.mode.kind).toBe('launch');
    await b.onKey(ch('w'));
    await b.onKey(named('enter'));
    expect(b.mode.kind).toBe('input');
    expect(b.message.text).toMatch(/pair\.json already exists/);
    expect(fs.readFileSync(file, 'utf8')).toBe('mine');
    await b.onKey(named('esc'));
    expect(b.mode.kind).toBe('launch');
    await b.onKey(named('esc'));
    expect(b.mode.kind).toBe('normal');
    expect(b.closed).toBe(false);
  });

  it('the template menu works with the mouse and Esc; Discuss asks which agents first', async () => {
    const { a } = home();
    await select(a, 'More…');
    await a.onKey(named('enter'));
    a.render();
    const r = a.menuRect;
    a.onMouse(click(r.x + 1, r.y + 2)); // discuss
    expect(a.mode.list.cursor).toBe(2);
    a.onMouse(click(r.x + 1, r.y + 2));
    await new Promise((res) => setImmediate(res));
    expect(a.mode).toMatchObject({ kind: 'menu', title: 'Discuss: which agents?' });
    expect(a.mode.items.map((i: any) => i.label)).toEqual(['Use open agents', 'Start new agents']);
    await a.onKey(named('esc')); // back to the template menu
    expect(a.mode).toMatchObject({ kind: 'menu', title: 'New workflow from a template' });
    await a.onKey(named('esc'));
    expect(a.mode.kind).toBe('normal');
  });

  it('More… → Solo: Start execs rex-wf run with the template flags (nothing saved)', async () => {
    gitRepo();
    const before = repoState();
    const { a } = home({ opts: { detect: only('codex') } });
    await select(a, 'More…');
    await a.onKey(named('enter'));
    await a.onKey(ch('1'));
    expect(a.mode.kind).toBe('launch');
    expect(a.mode.l.preview.summary).toBe('Codex · new worktree · tests skipped · approval before merge to main');
    expect(dump(a).join('\n')).toContain('Run solo (template solo)');
    const sha = a.mode.l.preview.plan_sha;
    await a.onKey(ch('s'));
    await type(a, 'add a flag');
    await a.onKey(named('enter'));
    const r = a.result as Extract<HomeExit, { kind: 'exec' }>;
    expect(r).toMatchObject({ kind: 'exec', cwd: repo, then: 'canvas' });
    expect(r.argv).toEqual(['/abs/bin/rex-wf', 'run', 'template:solo', `--expect-plan=${sha}`, '--input=add a flag', `--run-id=${r.runId}`]);
    expect(repoState()).toBe(before);
  });

  it('Edit settings changes the agent and the test command, re-previews, and Start / Save carry them', async () => {
    gitRepo();
    const { a } = home({ opts: { detect: only('claude', 'codex') } });
    await select(a, 'More…');
    await a.onKey(named('enter'));
    await a.onKey(ch('1')); // solo
    expect(a.mode.l.preview.summary).toMatch(/^Claude · /);
    await a.onKey(ch('E'));
    expect(a.mode).toMatchObject({ kind: 'menu', title: 'Settings for solo' });
    expect(a.mode.items.map((i: any) => i.label)).toEqual(['worker', 'test command']);
    await a.onKey(named('enter')); // worker
    expect(a.mode).toMatchObject({ kind: 'agents', picker: { title: 'Agent for worker' } });
    await type(a, 'agy');
    expect(dump(a).join('\n')).toMatch(/agy\s+default · not installed/);
    await a.onKey(named('esc')); // clears the search
    await type(a, 'codex');
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('launch');
    expect(a.mode.l.preview.summary).toBe('Codex · new worktree · tests skipped · approval before merge to main');
    await a.onKey(ch('e'));
    await a.onKey(ch('2')); // test command
    expect(a.mode).toMatchObject({ kind: 'input', title: 'Test command (empty: no tests)', buf: '' });
    await type(a, 'pnpm test');
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('launch');
    expect(a.mode.l.preview.summary).toBe('Codex · new worktree · tests: pnpm test · approval before merge to main');
    expect(dump(a).join('\n')).toContain('Tests: pnpm test');
    const wf = a.mode.l.preview.workflow_json;
    expect(wf.params.test_cmd).toBe('pnpm test');

    // Esc in a settings menu goes back to the box.
    await a.onKey(ch('e'));
    await a.onKey(named('esc'));
    expect(a.mode.kind).toBe('launch');

    await a.onKey(ch('w'));
    a.mode.buf = 'mine';
    await a.onKey(named('enter'));
    const file = path.join(repo, '.rex-wf', 'workflows', 'mine.json');
    expect(a.result).toEqual({ kind: 'edit', file });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(wf);
  });

  it('a role takes any library agent: a project one, a native one (saved first), or a new one', async () => {
    gitRepo();
    fs.mkdirSync(path.join(repo, '.claude', 'agents'), { recursive: true });
    for (let i = 1; i <= 20; i++) fs.writeFileSync(path.join(repo, '.claude', 'agents', `native-${i}.md`), `---\nname: native-${i}\ndescription: d\n---\nhi\n`);
    fs.mkdirSync(path.join(repo, '.rex-wf', 'agents'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.rex-wf', 'agents', 'strict.json'), JSON.stringify({ provider: 'codex' }));
    const { a } = home({ opts: { detect: only('claude', 'codex') } });
    await select(a, 'More…');
    await a.onKey(named('enter'));
    await a.onKey(ch('1')); // solo
    const pick = async (name: string) => {
      await a.onKey(ch('e'));
      await a.onKey(ch('1')); // worker
      await type(a, name);
      await a.onKey(named('enter'));
    };
    await pick('strict');
    expect(a.mode.l.source.opts.roles).toEqual({ worker: 'strict' });
    expect(a.mode.l.preview.summary).toMatch(/^Codex · /);
    await pick('native-17');
    expect(a.mode.l.source.opts.roles).toEqual({ worker: 'claude_native-17' });
    expect(JSON.parse(fs.readFileSync(path.join(repo, '.rex-wf', 'agents', 'claude_native-17.json'), 'utf8'))).toEqual({ provider: 'claude', native: 'native-17' });
    expect(a.mode.l.preview.roles.find((r: any) => r.node === 'worker').agent).toBe('claude_native-17');
    await pick('poet'); // no match: + Create custom agent…
    expect(a.mode).toMatchObject({ kind: 'agentForm', form: { name: 'poet' } });
    await a.onKey(named('up'));
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('launch');
    expect(a.mode.l.source.opts.roles).toEqual({ worker: 'poet' });
    // The settings menu comes back on Esc.
    await a.onKey(ch('e'));
    await a.onKey(ch('1'));
    await a.onKey(named('esc'));
    expect(a.mode).toMatchObject({ kind: 'menu', title: 'Settings for solo' });
  });

  it('Edit settings → Start passes --role and --param to rex-wf run', async () => {
    gitRepo();
    const { a } = home({ opts: { detect: only('claude', 'codex') } });
    await select(a, 'More…');
    await a.onKey(named('enter'));
    await a.onKey(ch('1'));
    await a.onKey(ch('e'));
    await a.onKey(ch('1'));
    await type(a, 'codex');
    await a.onKey(named('enter'));
    await a.onKey(ch('e'));
    await a.onKey(ch('2'));
    await type(a, 'npm test');
    await a.onKey(named('enter'));
    const sha = a.mode.l.preview.plan_sha;
    await a.onKey(named('enter')); // Start
    await type(a, 'go');
    await a.onKey(named('enter'));
    expect(a.result.argv).toEqual(['/abs/bin/rex-wf', 'run', 'template:solo', '--role=worker=codex', '--param=test_cmd=npm test', `--expect-plan=${sha}`, '--input=go', `--run-id=${a.result.runId}`]);
  });

  it('Discuss with open agents: two distinct panes from the picker become --bind flags; a pane gone at Start is picked again', async () => {
    gitRepo();
    const { rex, live } = fakePanes();
    const before = repoState();
    const { a } = home({ opts: { detect: only('claude'), panes: rex } });
    await select(a, 'More…');
    await a.onKey(named('enter'));
    await a.onKey(ch('3')); // discuss
    await a.onKey(ch('1')); // Use open agents
    expect(a.mode.kind).toBe('panes');
    expect(a.mode.picker.title).toBe('discuss: the agent pane for slot "agent_a" (1 of 2)');
    await a.mode.picker.refresh();
    expect(a.mode.picker.rows().map((r: any) => r.pane.block_id)).toEqual(['b-cl', 'b-cx']);
    expect(dump(a).join('\n')).toMatch(/work · Claude · claude · idle/);
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('panes');
    expect(a.mode.picker.title).toBe('discuss: the agent pane for slot "agent_b" (2 of 2)');
    await a.mode.picker.refresh();
    expect(a.mode.picker.rows().map((r: any) => r.pane.block_id)).toEqual(['b-cx']); // distinct
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('launch');
    expect(a.mode.l.preview.ok).toBe(true);
    expect(a.mode.l.preview.summary).toBe('2 agents talk in open panes · no managed merge');
    const box = dump(a).join('\n');
    expect(box).toContain('open pane "Claude"');
    expect(box).toContain('open pane "Codex"');
    await a.onKey(named('enter'));
    await type(a, 'split the API?');
    live.delete('b-cx'); // the agent_b pane closes before Start
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('panes');
    await new Promise((res) => setImmediate(res));
    expect(a.mode.picker.error).toBe('pane "Codex" is gone — pick another');
    live.set('b-new', { block: 'b-new', session: 's1', label: 'Agy', fg: 'agy', state: 'idle', pid: 7 });
    await a.mode.picker.refresh();
    expect(a.mode.picker.rows().map((r: any) => r.pane.block_id)).toEqual(['b-new']);
    await a.onKey(named('enter'));
    // Another pane can mean another agent: the plan is shown again to confirm (the task is kept).
    expect(a.result).toEqual({ kind: 'quit' });
    expect(a.mode.kind).toBe('launch');
    expect(dump(a).join('\n')).toContain('open pane "Agy" · Agy');
    const sha = a.mode.l.preview.plan_sha;
    await a.onKey(named('enter'));
    const r = a.result as Extract<HomeExit, { kind: 'exec' }>;
    expect(r.argv).toEqual(['/abs/bin/rex-wf', 'run', 'template:discuss', '--attach', '--bind=agent_a=b-cl', '--bind=agent_b=b-new', `--expect-plan=${sha}`, '--input=split the API?', `--run-id=${r.runId}`]);
    expect(repoState()).toBe(before);
  });

  /** From the first pane picker: pick panes in listed order `n` times. */
  const pickPanes = async (a: any, n: number) => {
    for (let i = 0; i < n; i++) {
      expect(a.mode.kind).toBe('panes');
      await a.mode.picker.refresh();
      await a.onKey(named('enter'));
    }
  };

  it('Panel, ask open agents: panes one by one until d, then who synthesizes; no agent is named and no block id typed', async () => {
    gitRepo();
    const { rex, live } = fakePanes();
    live.set('b-ag', { block: 'b-ag', session: 's1', label: 'Agy', fg: 'agy', state: 'idle', pid: 7 });
    const before = repoState();
    const { a } = home({ opts: { detect: only('claude'), panes: rex } });
    await select(a, 'More…');
    await a.onKey(named('enter'));
    await a.onKey(ch('4')); // panel
    await a.onKey(ch('1')); // Ask open agents
    await pickPanes(a, 1);
    await a.mode.picker.refresh();
    await a.onKey(ch('d')); // not with one agent
    expect(a.mode.picker.title).toBe('Ask open agents: pick agent 2');
    await a.onKey(named('enter'));
    expect(a.mode.picker.title).toBe('Ask open agents: pick agent 3, or d when done (2 chosen)');
    await a.onKey(ch('d'));
    expect(a.mode).toMatchObject({ kind: 'menu', title: 'Who writes the synthesis?' });
    expect(a.mode.items.map((i: any) => i.label)).toEqual(['panel_1: Claude', 'panel_2: Codex', 'A new agent']);
    await a.onKey(ch('2'));
    expect(a.mode.kind).toBe('launch');
    expect(a.mode.l.preview.ok).toBe(true);
    const box = dump(a).map((l) => l.match(/│(.*)│/)?.[1]!.trim() ?? l).join(' ');
    expect(box).toContain('2 open agents + synthesis (Codex, reuses panel_2) · no managed merge');
    expect(box).toMatch(/Runs in: .*my-app · main@[0-9a-f]{10}/);
    expect(box).toContain("written by panel_2's open agent, which also judges its own answer");
    // Edit settings: another synthesizer.
    await a.onKey(ch('e'));
    expect(a.mode.items.map((i: any) => i.label)).toEqual(['synthesizer']);
    await a.onKey(ch('1'));
    await a.onKey(ch('3')); // A new agent
    expect(a.mode.l.preview.roles.at(-1)).toMatchObject({ node: 'synthesize', placement: 'scratch' });
    expect(a.mode.l.preview.diagnostics).toEqual([]);
    const sha = a.mode.l.preview.plan_sha;
    await a.onKey(named('enter'));
    await type(a, 'why?');
    await a.onKey(named('enter'));
    const r = a.result as Extract<HomeExit, { kind: 'exec' }>;
    expect(r.argv).toEqual(['/abs/bin/rex-wf', 'run', 'template:panel', '--coders=claude,codex', '--attach', '--synthesizer=new', '--bind=panel_1=b-cl', '--bind=panel_2=b-cx', `--expect-plan=${sha}`, '--input=why?', `--run-id=${r.runId}`]);
    expect(repoState()).toBe(before);
  });

  it('outside Git: open agents can be asked and discuss, nothing else is offered or saved', async () => {
    const { rex } = fakePanes();
    const { a } = home({ repo: null, opts: { detect: only('claude'), panes: rex, workdir: repo } });
    a.render();
    expect(a.rows.filter((r: any) => r.section === 'start' && r.selectable).map((r: any) => r.text)).toEqual(['Ask open agents…', 'Discuss between open agents…', 'Combine replies…', 'Try demo']);
    await select(a, 'Ask open agents…');
    await a.onKey(named('enter'));
    await pickPanes(a, 2);
    await a.onKey(ch('d'));
    expect(a.mode.items.map((i: any) => i.label)).toEqual(['panel_1: Claude', 'panel_2: Codex']); // a new one needs a repo
    await a.onKey(ch('1'));
    expect(a.mode.l.preview).toMatchObject({ ok: true, workspace_kind: 'non-git' });
    // The box wraps lines: join its rows (between the two borders) again.
    const box = dump(a).map((l) => l.match(/│(.*)│/)?.[1]!.trim() ?? l).join(' ').replace(/\s+/g, ' ');
    expect(box).toMatch(/Runs in: .* · \S+my-app · non-Git directory/);
    expect(box).not.toContain('Save as workflow');
    await a.onKey(ch('w'));
    expect(a.message).toMatchObject({ error: true, text: expect.stringContaining('needs a git repo') });
    await a.onKey(named('enter'));
    await type(a, 'why?');
    await a.onKey(named('enter'));
    expect(a.result).toMatchObject({ kind: 'exec', cwd: repo, then: 'canvas' });
    expect(fs.readdirSync(repo)).toEqual([]);
  });

  describe('Combine replies', () => {
    const saved = process.env.REX_WF_STATE_DIR;
    beforeEach(() => void (process.env.REX_WF_STATE_DIR = path.join(tmp, 'state')));
    afterEach(() => void (saved === undefined ? delete process.env.REX_WF_STATE_DIR : (process.env.REX_WF_STATE_DIR = saved)));
    const drafts = () => (fs.existsSync(path.join(tmp, 'state', 'drafts')) ? fs.readdirSync(path.join(tmp, 'state', 'drafts')) : []);
    const pickFirst = async (a: any) => {
      expect(a.mode.kind).toBe('panes');
      await a.mode.picker.refresh();
      await a.onKey(named('enter'));
    };

    it('copies tab by tab, shows what may be cut, trims, leaves out, and starts exactly the previewed text', async () => {
      gitRepo();
      const { rex, live } = fakePanes();
      const before = repoState();
      const { a } = home({ opts: { detect: only('claude'), panes: rex } });
      await select(a, 'Combine replies…');
      await a.onKey(named('enter'));
      await a.mode.picker.refresh();
      await a.onKey(ch('d')); // nothing copied yet
      expect(a.mode.picker.title).toBe('Combine replies: copy from which tab? (it is only read)');
      await a.onKey(named('enter'));
      expect(a.mode.kind).toBe('review');
      const shown = dump(a).join('\n');
      expect(shown).toContain('Reply from "Claude" (claude) · keeping all 3 lines');
      expect(shown).toMatch(/! May be cut off: this agent is full-screen/);
      expect(shown).toContain('Claude: use a lexer');
      // The cursor starts on the last line: end the reply on the first one instead.
      await a.onKey(named('home'));
      await a.onKey(ch('e'));
      expect(dump(a).join('\n')).toContain('keeping 1 of 3 lines');
      await a.onKey(named('enter'));
      // The next tab is busy at first, then its reply is left out, then taken.
      live.get('b-cx')!.state = 'working';
      await pickFirst(a);
      await a.mode.picker.refresh();
      expect(dump(a).join('\n')).toContain('"Codex" is still working');
      live.get('b-cx')!.state = 'done';
      await pickFirst(a);
      expect(dump(a).join('\n')).not.toContain('cut off');
      await a.onKey(ch('x'));
      expect(a.mode.picker.title).toBe('Combine replies: copy from which tab? (1 copied, d when done)');
      await pickFirst(a);
      await a.onKey(named('enter'));
      expect(drafts()).toEqual([]);
      await a.onKey(ch('d'));
      expect(a.mode.items.map((i: any) => i.label)).toEqual(['A new agent', 'An open agent']);
      await a.onKey(ch('1'));
      expect(a.mode.kind).toBe('launch');
      const dir = path.join(tmp, 'state', 'drafts', drafts()[0]!);
      const p = a.mode.l.preview;
      expect(p.inputs.map((x: any) => [x.name, x.trimmed, !!x.cut])).toEqual([['Claude', true, true], ['Codex', false, false]]);
      const box = dump(a).map((l) => l.match(/│(.*)│/)?.[1]!.trim() ?? l).join(' ');
      expect(box).toContain('2 copied replies + synthesis (Claude, a new agent) · no managed merge');
      expect(box).toContain('reply from "Claude" (claude) · 19 B · 1 of 3 lines');
      expect(box).toContain('the reply from "Claude" may be cut off');
      expect(box).not.toContain('Save as workflow');
      await a.onKey(named('enter'));
      await a.onKey(named('enter')); // no task: just combine them
      expect(a.result.argv).toEqual(['/abs/bin/rex-wf', 'run', 'template:synthesize', `--replies=${dir}`, `--expect-plan=${p.plan_sha}`, '--input=', `--run-id=${a.result.runId}`]);
      expect(fs.readFileSync(path.join(dir, '1-claude.txt'), 'utf8')).toBe('Claude: use a lexer\n');
      expect(repoState()).toBe(before);
    });

    it('opens with the latest answer selected; a takes everything', async () => {
      gitRepo();
      const { rex } = fakePanes();
      const text = ['someone@example.com', '› Old?', '', '• Old.', ...Array.from({ length: 60 }, (_, i) => `  old ${i}`), '› New?', '', '• New answer.', '  More.', '', '›', '', '  model · ~/x'].join('\n');
      const { a } = home({ opts: { detect: only('claude'), panes: { ...rex, capture: async () => text, screen: async () => 'primary' } } });
      await select(a, 'Combine replies…');
      await a.onKey(named('enter'));
      await a.mode.picker.refresh();
      await a.onKey(named('down'));
      await a.onKey(named('enter'));
      const shown = dump(a).join('\n');
      expect(shown).toContain('Reply from "Codex" (codex) · keeping 2 of 72 lines');
      expect(shown).toContain('The last answer is selected');
      expect(shown).toMatch(/▌ • New answer\.\s*\n▌ {3}More\./);
      expect(shown).toMatch(/\n {2}› New\?/); // what is left out stays in sight
      expect(a.mode.review.text()).toBe('• New answer.\n  More.');
      await a.onKey(ch('a'));
      expect(dump(a).join('\n')).toContain('keeping all 72 lines');
      expect(a.mode.review.text()).toBe(text);
    });

    it('copies that cannot be removed never keep Home from closing and restoring the terminal', async () => {
      const { rex } = fakePanes();
      const { a, term } = home({ repo: null, opts: { detect: only('claude'), panes: rex, workdir: repo } });
      await select(a, 'Combine replies…');
      await a.onKey(named('enter'));
      await pickFirst(a);
      await a.onKey(named('enter'));
      await a.mode.picker.refresh();
      await a.onKey(ch('d'));
      const said = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      fs.chmodSync(a.draft, 0o500);
      const dir = a.draft as string;
      try {
        a.quit();
        expect([a.closed, term.left]).toEqual([true, 1]);
        expect(said.mock.calls.join('')).toContain('could not be removed');
        expect(fs.existsSync(dir)).toBe(true);
      } finally {
        said.mockRestore();
        fs.chmodSync(dir, 0o700);
      }
    });

    it('a tab that shows only its input box gives nothing until lines are picked', async () => {
      gitRepo();
      const { rex } = fakePanes();
      const text = '› Unsubmitted draft\n\n  model · ~/x';
      const { a } = home({ opts: { detect: only('claude'), panes: { ...rex, capture: async () => text, screen: async () => 'primary' } } });
      await select(a, 'Combine replies…');
      await a.onKey(named('enter'));
      await a.mode.picker.refresh();
      await a.onKey(named('down'));
      await a.onKey(named('enter'));
      expect(dump(a).join('\n')).toContain('This tab shows no answer above its input box. [x] leaves it out, [a] takes all.');
      expect(dump(a)[0]).toContain('keeping 0 of 3 lines, 0 B');
      await a.onKey(named('enter'));
      expect([a.mode.kind, a.mode.review.text()]).toEqual(['review', '']);
      await a.onKey(ch('a'));
      expect(dump(a).join('\n')).not.toContain('no answer');
      expect(a.mode.review.text()).toBe(text);
    });

    it('outside Git an open agent combines them, never one that gave a reply; leaving removes the copies', async () => {
      const { rex, live } = fakePanes();
      const { a } = home({ repo: null, opts: { detect: only('claude'), panes: rex, workdir: repo } });
      await select(a, 'Combine replies…');
      await a.onKey(named('enter'));
      await pickFirst(a);
      await a.onKey(named('enter'));
      await a.mode.picker.refresh();
      await a.onKey(ch('d'));
      expect(a.mode.picker.title).toContain('slot "synthesize"');
      await a.mode.picker.refresh();
      expect(a.mode.picker.rows().map((r: any) => r.pane.block_id)).toEqual(['b-cx']); // not b-cl
      await a.onKey(named('enter'));
      expect(a.mode.l.preview).toMatchObject({ ok: true, workspace_kind: 'non-git' });
      expect(drafts()).toHaveLength(1);
      await a.onKey(named('esc'));
      await a.onKey(ch('q'));
      expect(a.closed).toBe(true);
      expect(drafts()).toEqual([]);
      expect(fs.readdirSync(repo)).toEqual([]);
      expect(live.size).toBe(3);
    });
  });

  const discussBox = async (a: any) => {
    await select(a, 'More…');
    await a.onKey(named('enter'));
    await a.onKey(ch('3')); // discuss
    await a.onKey(ch('1')); // Use open agents
    await a.mode.picker.refresh();
    await a.onKey(named('enter'));
    await a.mode.picker.refresh();
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('launch');
  };

  it('says to leave the prompts of open panes empty, wherever a box that does not fit is scrolled to', async () => {
    gitRepo();
    const notice = 'Use empty prompts. These panes will receive tasks.';
    const { a } = home({ opts: { detect: only('claude'), panes: fakePanes().rex } });
    a.scr.resize(80, 24);
    await discussBox(a);
    for (const [key, more] of [['end', '↑ more'], ['home', '↓ more']] as const) {
      await a.onKey(named(key));
      const lines = dump(a);
      expect(lines.join('\n')).toContain(more);
      const at = lines.findIndex((l) => l.includes(notice));
      expect(at).toBeGreaterThan(0);
      expect(lines[at + 1]).toContain('[S/Enter] Start');
    }
    // Not where rex-wf starts the agents itself.
    await a.onKey(named('esc'));
    await a.act(() => a.openLaunch({ kind: 'template', name: 'discuss', opts: {} }, 'discuss'));
    expect(a.mode.kind).toBe('launch');
    expect(dump(a).join('\n')).not.toContain('Use empty prompts');
  });

  const NOTICE = 'Use empty prompts. These panes will receive tasks.';
  it.each([[80, 24], [58, 8], [58, 7], [58, 6], [58, 5], [30, 7], [20, 7], [16, 5]])('a box of any size starts nothing before all of that was on the screen (%ix%i)', async (cols, rows) => {
    gitRepo();
    const { a } = home({ opts: { detect: only('claude'), panes: fakePanes().rex } });
    await discussBox(a);
    const { l } = a.mode;
    a.mode = { kind: 'normal' };
    a.scr.resize(cols, rows);
    a.confirmBox(l);
    const words = NOTICE.split(' ');
    let read = 0; // how many of the words were on the screen, one after the other
    const look = () => {
      const seen = dump(a).join(' ').split(/[ │]+/);
      for (let at = 0; read < words.length && (at = seen.indexOf(words[read]!, at)) >= 0; at++) read++;
    };
    look();
    if (rows > 6) expect(dump(a).join('\n')).toContain(' lines 1–'); // the plan can still be read
    if (cols === 58 && rows > 5) expect(read).toBe(words.length); // without a key
    for (let i = 0; i < 20 && a.mode.kind === 'launch'; i++) {
      const start = dump(a).at(-1)!.includes('[S/Enter] St');
      expect(start).toBe(read === words.length);
      await a.onKey(i % 2 ? ch('s') : named('enter'));
      expect(a.mode.kind).toBe(start ? 'input' : 'launch');
      look();
    }
    expect(a.mode.kind).toBe('input');
  });

  it.each([[58, 4], [58, 3], [12, 24]])('where there is no room for that, Start says so and starts nothing (%ix%i)', async (cols, rows) => {
    gitRepo();
    const { a } = home({ opts: { detect: only('claude'), panes: fakePanes().rex } });
    await discussBox(a);
    const { l } = a.mode;
    a.mode = { kind: 'normal' };
    a.scr.resize(cols, rows);
    a.confirmBox(l);
    for (const k of [named('enter'), ch('s'), named('enter')]) {
      await a.onKey(k);
      expect(a.mode.kind).toBe('launch');
      expect(dump(a).at(-1)).toContain(cols > 12 ? 'Too small to show what to know first: enlarge this pane' : 'Too small');
    }
    a.scr.resize(58, 20);
    a.message = null;
    dump(a);
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('input');
  });

  it('a wider pane that moves a word to a line that was read already does not skip it', async () => {
    gitRepo();
    const { a } = home({ opts: { detect: only('claude'), panes: fakePanes().rex } });
    a.scr.resize(33, 5);
    await discussBox(a);
    await a.onKey(named('enter'));
    expect(dump(a).join('\n')).toContain('Use empty prompts. These');
    await a.onKey(named('home'));
    a.scr.resize(38, 5);
    expect(dump(a).join('\n')).not.toContain('Use empty');
    await a.onKey(named('enter'));
    expect(dump(a).join('\n')).toContain('Use empty prompts. These panes');
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('launch');
    expect(dump(a).join('\n')).toContain('will receive tasks.');
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('input');
  });

  it('a box without that starts at once in the smallest pane', async () => {
    gitRepo();
    const { a } = home({ opts: { detect: only('claude') } });
    a.scr.resize(58, 5);
    await a.act(() => a.openLaunch({ kind: 'template', name: 'solo', opts: {} }, 'solo'));
    expect(dump(a).at(-1)).toContain('[S/Enter] Start');
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('input');
  });

  it('Esc while Start re-checks the panes (twice, out of the box too) starts nothing', async () => {
    gitRepo();
    const { rex, live } = fakePanes();
    const { a } = home({ opts: { detect: only('claude'), panes: rex } });
    await discussBox(a);
    await a.onKey(named('enter'));
    await type(a, 'do it');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const exists = rex.blockExists;
    rex.blockExists = async (b: string) => (await gate, exists(b));
    live.delete('b-cx'); // nor may a failed re-check reopen a picker after the cancel
    const pending = a.onKey(named('enter'));
    expect(a.mode.kind).toBe('busy');
    await a.onKey(named('esc'));
    expect(a.mode.kind).toBe('normal');
    expect(a.message.text).toBe('cancelled: nothing was started or written');
    await a.onKey(named('esc')); // Home's own Esc would quit: that is the user's call, not the run's
    release();
    await pending;
    expect(a.result).toEqual({ kind: 'quit' });
    expect(a.mode.kind).toBe('normal');
  });

  it('a bound pane refused by a re-preview (gone, or another agent) reopens its picker with the reason', async () => {
    gitRepo();
    const { rex, live } = fakePanes();
    const { a } = home({ opts: { detect: only('claude'), panes: rex } });
    await discussBox(a);
    const l = a.mode.l;
    // Roles follow the picked panes: agent_a claude, agent_b codex.
    expect(l.preview.roles.map((r: any) => [r.node, r.provider])).toEqual([
      ['agent_a', 'claude'],
      ['agent_b', 'codex'],
      ['synthesize', 'claude'],
    ]);
    expect(dump(a).join('\n')).toContain('open pane "Codex" · Codex');
    live.delete('b-cx');
    await a.act(() => a.showLaunch(l)); // what Edit settings does after a change
    expect(a.mode.kind).toBe('panes');
    expect(a.mode.picker.title).toBe('discuss: the agent pane for slot "agent_b"');
    await new Promise((res) => setImmediate(res));
    expect(a.mode.picker.error).toBe('--bind agent_b=b-cx: no such pane — pick another');
    expect(l.bindings).toEqual({ agent_a: 'b-cl' });
    live.set('b-ag', { block: 'b-ag', session: 's1', label: 'Agy', fg: 'agy', state: 'idle', pid: 9 });
    await a.mode.picker.refresh();
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('launch');
    expect(a.mode.l.bindings).toEqual({ agent_a: 'b-cl', agent_b: 'b-ag' });
    expect(a.mode.l.preview.ok).toBe(true);
  });

  it('cancel at every launch step: nothing is written and Home stays', async () => {
    gitRepo();
    const { rex } = fakePanes();
    const before = repoState();
    const { a } = home({ opts: { detect: only('claude'), panes: rex } });
    const toDiscuss = async () => {
      await select(a, 'More…');
      await a.onKey(named('enter'));
      await a.onKey(ch('3'));
      await a.onKey(ch('1'));
    };
    await toDiscuss();
    await a.onKey(named('esc')); // first picker
    expect(a.mode.kind).toBe('normal');
    expect(a.message.text).toBe('cancelled: nothing was started or written');
    await toDiscuss();
    await a.mode.picker.refresh();
    await a.onKey(named('enter'));
    await a.onKey(ch('q')); // second picker
    expect(a.mode.kind).toBe('normal');
    await toDiscuss();
    await a.mode.picker.refresh();
    await a.onKey(named('enter'));
    await a.mode.picker.refresh();
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('launch');
    await a.onKey(named('enter'));
    expect(a.mode.kind).toBe('input');
    await a.onKey(named('esc')); // task prompt → back to the box
    expect(a.mode.kind).toBe('launch');
    await a.onKey(ch('w'));
    await a.onKey(named('esc')); // save name prompt → back to the box
    expect(a.mode.kind).toBe('launch');
    await a.onKey(named('esc')); // the box
    expect(a.mode.kind).toBe('normal');
    // Esc while the preview is being built drops it.
    const pending = a.act(() => a.openLaunch({ kind: 'template', name: 'solo', opts: {} }, 'solo'));
    expect(a.mode.kind).toBe('busy');
    await a.onKey(named('esc'));
    await pending;
    expect(a.mode.kind).toBe('normal');
    expect(a.closed).toBe(false);
    expect(repoState()).toBe(before);
  });

  it.each([true, false])('Try demo hands off the terminal (in repo: %s)', async (inside) => {
    const { a } = home({ repo: inside ? repo : null });
    await select(a, 'Try demo');
    await a.onKey(named('enter'));
    expect(a.closed).toBe(true);
    expect(a.result).toEqual({ kind: 'exec', argv: ['/abs/bin/rex-wf', 'demo'], cwd: inside ? repo : process.cwd() });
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
    await select(a, 'solo-1218-0900-ef56');
    expect(dump(a).at(-1)).toBe(' q quit · ? help'); // it left nothing to read
    await a.onKey(named('enter'));
    expect(a.message.text).toMatch(/solo-1218-0900-ef56: no summary yet/);
    await a.onKey(named('up'));
    await a.onKey(named('enter'));
    expect(a.result).toEqual({ kind: 'pager', files: [path.join(run, 'engine', 'summary.md'), path.join(run, 'nodes', 'report', 'iter-2', 'report.md')], root: fs.realpathSync(run) });
  });

  it('drawing again reads nothing from the disk to say what a recent run has to read, and the next look at the runs does', async () => {
    const e = entry('pair-1219-0900-cd34', repo, { status: 'ended' });
    const run = path.join(repo, '.rex-wf', 'runs', e.run_id);
    for (let i = 0; i < 10; i++) fs.mkdirSync(path.join(run, 'nodes', `n${i}`, 'iter-1'), { recursive: true });
    const { a } = home({ index: [e] });
    await select(a, e.run_id);
    expect(dump(a).at(-1)).toBe(' q quit · ? help');
    const reads = (['readdirSync', 'statSync', 'lstatSync', 'realpathSync', 'openSync', 'existsSync'] as const).map((f) => vi.spyOn(fs, f));
    try {
      for (let i = 0; i < 3; i++) dump(a);
      expect(reads.map((f) => f.mock.calls.length)).toEqual([0, 0, 0, 0, 0, 0]);
    } finally {
      for (const f of reads) f.mockRestore();
    }
    // Written since: Enter looks for itself, and the footer with the next poll.
    fs.writeFileSync(path.join(run, 'nodes', 'n3', 'iter-1', 'report.md'), 'r');
    await a.tick();
    expect(dump(a).at(-1)).toBe(' enter summary · q quit · ? help');
    fs.rmSync(path.join(run, 'nodes', 'n3'), { recursive: true });
    await a.onKey(named('enter'));
    expect([a.closed, a.message.text]).toEqual([false, expect.stringContaining('no summary yet')]);
  });

  it('mouse: a click selects, a click on the selected row activates, headers do nothing, the wheel scrolls', async () => {
    const { a } = home();
    const lines = dump(a);
    const y = lines.findIndex((l) => l.includes('Try demo'));
    a.onMouse(click(5, lines.findIndex((l) => l === '  Start')));
    expect(selectedText(a)).toBe('Solo');
    a.onMouse(click(5, y));
    expect(selectedText(a)).toBe('Try demo');
    expect(a.message).toBeNull();
    a.onMouse(click(5, y));
    await Promise.resolve();
    expect(a.result).toMatchObject({ kind: 'exec', argv: ['/abs/bin/rex-wf', 'demo'] });
    const other = home().a;
    other.scr.resize(100, 8);
    dump(other);
    other.onMouse({ ...click(5, 3), wheel: 1 });
    expect(other.list.scroll).toBeGreaterThan(0);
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

describe('a selected row that goes away', () => {
  const A = 'solo-1220-1100-aaaa';
  const B = 'solo-1220-1000-bbbb';
  const gate = (over: Partial<NodeView> = {}): Partial<NodeView> => ({ id: 'land_gate', type: 'gate', status: 'waiting on you', ...over });
  const twoGates = () => {
    const ctx = home({ index: [entry(A, repo), entry(B, repo, { started_at: '2026-12-20T10:00:00Z' })], snaps: [snap(A, repo, [gate()]), snap(B, repo, [gate()])] });
    dump(ctx.a);
    /** The first gate is decided somewhere else: the same gate of the other run takes its row. */
    const decided = () => ctx.a.onIpcEvent({ event: 'run_update', run_id: A, snapshot: snap(A, repo, [gate({ status: 'approved', finished_at: '2026-12-20T11:30:00Z' })]) });
    return { ...ctx, decided };
  };
  const rowOf = (a: any, text: string) => dump(a).findIndex((l) => l.includes('land_gate') && l.includes(text));
  const onB = { kind: 'canvas', runId: B, focus: { node_id: 'land_gate', iter: 1, pending_gate: true } };

  it('Enter opens nothing in its place, and says what is gone', async () => {
    const { a, decided } = twoGates();
    decided();
    await a.onKey(named('enter'));
    expect([a.closed, a.result]).toEqual([false, { kind: 'quit' }]);
    expect(dump(a).at(-1)).toMatch(/land_gate.*aaaa went away: choose a row/);
    // Nor after the list was read again.
    a.refresh();
    await a.onKey(named('enter'));
    expect(a.closed).toBe(false);
  });

  it.each([['down', named('down')], ['up', named('up')], ['j', ch('j')], ['k', ch('k')]])('the first move (%s) selects the nearest row and opens nothing; Enter then opens that', async (_name, key) => {
    const { a, decided } = twoGates();
    decided();
    await a.onKey(key);
    expect(a.closed).toBe(false);
    await a.onKey(named('enter'));
    expect(a.result).toEqual(onB);
  });

  it('that only moved is not opened by the click that was for the row in its place before; the next click opens it', async () => {
    const { a } = twoGates();
    const at = (run: string) => dump(a).findIndex((l) => l.includes('land_gate') && l.includes(run.slice(-4)));
    const y = at(A);
    a.onMouse(click(8, at(B)));
    expect(dump(a)[at(B)]).toMatch(/^❯/);
    a.snaps.set(A, snap(A, repo, [gate({ status: 'approved' })]));
    expect(at(B)).toBe(y); // under the pointer now, and still selected
    a.onMouse(click(8, y));
    await Promise.resolve();
    expect([a.closed, dump(a)[y]!.startsWith('❯')]).toEqual([false, true]);
    a.onMouse(click(8, y));
    await vi.waitFor(() => expect(a.result).toMatchObject({ kind: 'canvas', runId: B }));
  });

  describe('that comes to be under a pointer which stands still', () => {
    /** Five gates in five runs, the newest first, in a pane that is too low for all of them. */
    const RUNS = [0, 1, 2, 3, 4].map((i) => `solo-1220-1${4 - i}00-run${i}`);
    const five = (rows: number) => {
      const { a } = home({ index: RUNS.map((r, i) => entry(r, repo, { started_at: `2026-12-20T1${4 - i}:00:00Z` })), snaps: RUNS.map((r) => snap(r, repo, [gate()])) });
      a.scr.resize(58, rows);
      dump(a);
      return a;
    };
    const lineOf = (a: any, run: string) => dump(a).findIndex((l) => l.includes('decision') && l.includes(run.slice(-4)));
    /** One click there opens nothing and leaves `run` selected where it is. The next one opens it. */
    const twice = async (a: any, y: number, run: string) => {
      expect(lineOf(a, run)).toBe(y);
      a.onMouse(click(8, y));
      await Promise.resolve();
      expect([a.closed, a.result]).toEqual([false, { kind: 'quit' }]);
      expect(lineOf(a, run)).toBe(y);
      expect(dump(a)[y]).toMatch(/^❯/);
      a.onMouse(click(8, y));
      await Promise.resolve();
      expect(a.result).toEqual({ ...onB, runId: run });
    };

    it('as the pane grows from 9 to 10 rows, which puts a rule over the list', async () => {
      const { a } = twoGates();
      a.scr.resize(58, 9);
      await a.onKey(named('home'));
      const y = rowOf(a, 'bbbb');
      a.scr.resize(58, 10);
      await twice(a, y, A);
    });

    it('by the wheel, three lines over the first gate', async () => {
      const a = five(10);
      for (let i = 0; i < 3; i++) await a.onKey(named('down'));
      a.list.scroll = 0;
      const y = lineOf(a, RUNS[0]!);
      expect(lineOf(a, RUNS[3]!)).toBe(y + 3);
      a.onMouse({ ...click(8, y), wheel: 1 });
      await twice(a, y, RUNS[3]!);
    });

    it('by the wheel, to the first line of the list: the click does not take it away to show its heading', async () => {
      const { a } = twoGates();
      a.scr.resize(58, 8);
      dump(a);
      for (let i = 0; i < 3; i++) a.onMouse({ ...click(8, 1), wheel: 1 });
      const [, first] = dump(a);
      expect(first).toContain('+ Solo');
      a.onMouse(click(8, 1));
      expect(dump(a)[1]).toBe(first!.replace(/^ /, '❯'));
      a.onMouse(click(8, 1));
      expect(a.mode.kind).toBe('busy');
    });

    it('while the help covers the list, or something else has the terminal', async () => {
      const { a, term } = twoGates();
      a.scr.resize(58, 9);
      await a.onKey(named('home'));
      const y = rowOf(a, 'bbbb');
      await a.onKey(ch('?'));
      a.scr.resize(58, 10);
      dump(a);
      a.onMouse(click(8, y)); // closes the help
      await twice(a, y, A);

      // Opened, and back in a pane that is a row lower: the list begins a line higher.
      const at = rowOf(a, 'aaaa');
      Object.assign(term, { cols: 58, rows: 9 });
      a.connect = () => new Promise(() => {});
      const p = a.run();
      await vi.waitFor(() => expect(term.listenerCount('mouse')).toBe(1));
      expect(rowOf(a, 'aaaa')).toBe(at - 1);
      term.emit('mouse', click(8, at - 1));
      await new Promise((r) => setImmediate(r));
      expect(a.closed).toBe(false);
      term.emit('mouse', click(8, at - 1));
      expect(await p).toEqual({ ...onB, runId: A });
    });

    it('in a menu, as the pane grows', async () => {
      gitRepo();
      const { a } = home({ opts: { detect: only('claude') } });
      a.templateMenu();
      const at = () => dump(a).findIndex((l) => l.includes('│ solo '));
      const y = at();
      a.scr.resize(100, 40);
      const now = at();
      expect(now).toBeGreaterThan(y);
      a.onMouse(click(40, now));
      expect(a.mode.kind).toBe('menu');
      a.onMouse(click(40, now));
      expect(a.mode.kind).toBe('busy');
    });
  });

  it('is not opened by a click on the keys, which are in its place in two rows', async () => {
    const { a } = twoGates();
    a.scr.resize(58, 2);
    await a.onKey(named('home'));
    expect(dump(a)[1]).toContain('quit');
    a.onMouse(click(8, 1));
    await Promise.resolve();
    expect(a.closed).toBe(false);
  });

  it('a click where it was only selects what is there now; the next click opens that', async () => {
    const { a, decided } = twoGates();
    const y = rowOf(a, 'aaaa');
    decided();
    expect(rowOf(a, 'bbbb')).toBe(y);
    a.onMouse(click(10, y));
    await Promise.resolve();
    expect(a.closed).toBe(false);
    a.onMouse(click(10, y));
    await Promise.resolve();
    expect(a.result).toEqual(onB);
  });

  it.each(['e', 'r'])('%s does nothing to the workflow that takes the place of a removed one', async (key) => {
    gitRepo();
    const alpha = writeWorkflow('alpha', generateWorkflow('solo'));
    writeWorkflow('beta', generateWorkflow('solo'));
    const { a } = home({ opts: { detect: only('claude') } });
    await select(a, 'alpha');
    fs.rmSync(alpha);
    a.refresh();
    await a.onKey(ch(key));
    expect([a.closed, a.mode.kind]).toEqual([false, 'normal']);
    expect(dump(a).at(-1)).toContain('alpha went away: choose a row');
  });

  /** Nothing is selected, and no key opens anything until a row is chosen. */
  const lost = async (a: any, name: string) => {
    expect(dump(a).filter((l) => l.startsWith('❯'))).toEqual([]);
    expect(dump(a).at(-1)).toContain('↑↓ select · q quit');
    for (const k of [named('enter'), ch('r'), ch('e')]) {
      await a.onKey(k);
      expect([a.closed, a.mode.kind]).toEqual([false, 'normal']);
      expect(dump(a).at(-1)).toContain(`${name} went away: choose a row`);
    }
  };

  it('is not selected again when it comes back: only a key or a click that selects does that', async () => {
    const back = () => {
      const { a, decided } = twoGates();
      decided();
      a.onIpcEvent({ event: 'run_update', run_id: A, snapshot: snap(A, repo, [gate()]) });
      return a;
    };
    const a = back();
    await lost(a, `land_gate of ${A}`);
    await a.onKey(named('down'));
    expect(a.closed).toBe(false);
    await a.onKey(named('enter'));
    expect(a.result).toEqual({ ...onB, runId: A });

    const b = back();
    const y = rowOf(b, 'aaaa');
    b.onMouse(click(10, y));
    await Promise.resolve();
    expect([b.closed, dump(b)[y]!.slice(0, 3)]).toEqual([false, '❯ ◇']);
    b.onMouse(click(10, y));
    await Promise.resolve();
    expect(b.result).toEqual({ ...onB, runId: A });
  });

  describe.each([
    ['another repository', (e: RunIndexEntry) => ({ ...e, repo: path.join(tmp, 'other') })],
    ['another start', (e: RunIndexEntry) => ({ ...e, started_at: '2026-12-20T11:45:00Z' })],
  ])('a run with the same id from %s', (_what, other) => {
    const old = () => entry(A, repo);
    const snapOf = (e: RunIndexEntry) => snap(e.run_id, e.repo, [gate()], { started_at: e.started_at });

    it('does not take the place of a selected step, also when nobody saw the first one go', async () => {
      const { a, index } = home({ index: [old()], snaps: [snapOf(old())], live: true, repo: null });
      dump(a);
      index[A] = other(old());
      a.refresh();
      expect(dump(a).join('\n')).not.toContain('land_gate'); // nothing is known of the steps of this one
      a.onIpcEvent({ event: 'run_update', run_id: A, snapshot: snapOf(index[A]!) });
      await lost(a, `land_gate of ${A}`);
    });

    it('nor when the daemon says so before the registry was read again', async () => {
      const { a } = home({ index: [old()], snaps: [snapOf(old())], live: true, repo: null });
      dump(a);
      a.onIpcEvent({ event: 'run_update', run_id: A, snapshot: snapOf(other(old())) });
      await lost(a, `land_gate of ${A}`);
    });

    /** The daemon has the other run while the registry has the first one still, or the other way round. */
    const between = (a: any) => {
      const lines = dump(a);
      expect(lines.join('\n')).not.toMatch(/land_gate|decision/);
      expect(lines.join('\n')).toContain('checking the active runs…');
      expect(lines.find((l) => l.includes('○'))).toMatch(new RegExp(`^  ○ unknown   ${A} .*the daemon has another run with this id`));
    };

    it('nor of one that was selected before the daemon said anything of it, and neither can be opened until both agree', async () => {
      const { a, index } = home({ index: [old()], live: true, repo: null });
      expect(dump(a).find((l) => l.startsWith('❯'))).toContain(`○ active    ${A}`);
      a.onIpcEvent({ event: 'run_update', run_id: A, snapshot: snapOf(other(old())) });
      between(a);
      await lost(a, A);
      // It cannot be chosen either.
      const y = dump(a).findIndex((l) => l.includes('○ unknown'));
      for (let i = 0; i < 2; i++) a.onMouse(click(8, y));
      await Promise.resolve();
      expect([a.closed, dump(a)[y]!.slice(0, 3)]).toEqual([false, '  ○']);
      await a.onKey(named('down'));
      expect(dump(a).find((l) => l.startsWith('❯'))).toContain('Try demo');
      // The registry was read again: now it is that run which is listed, and chosen as any other one.
      index[A] = other(old());
      a.refresh();
      const shown = dump(a).findIndex((l) => l.includes('◇ decision'));
      expect(dump(a)[shown]).toContain(path.basename(index[A]!.repo));
      for (const closed of [false, true]) {
        a.onMouse(click(8, shown));
        await Promise.resolve();
        expect(a.closed).toBe(closed);
      }
      expect(a.result).toEqual({ ...onB, runId: A });
    });

    it('nor while the registry is ahead of the daemon, and what an offline daemon said of the first one is dropped', async () => {
      const { a, index } = home({ index: [old()], snaps: [snapOf(old())], live: true, repo: null });
      await select(a, A);
      index[A] = other(old());
      a.refresh();
      between(a);
      await lost(a, A);
      a.lost(a.ipc, 'daemon connection closed');
      a.refresh();
      expect(dump(a).slice(1).find((l) => l.includes('○'))).toMatch(new RegExp(`^  ○ active    ${A}`));
      expect(dump(a).join('\n')).not.toContain('land_gate ');
      a.message = null;
      await lost(a, A);
    });

    it.each(['active', 'ended'] as const)('nor of a selected run that is %s', async (status) => {
      const e = { ...old(), status };
      const { a, index } = home({ index: [e], repo: null });
      await select(a, A);
      index[A] = other(e);
      a.refresh();
      await lost(a, A);
    });
  });

  it('a run whose log began moments after it was registered is one run, and one that began before that or later is another', async () => {
    for (const [started_at, same] of [['2026-12-20T11:00:01.300Z', true], ['2026-12-20T11:00:06Z', false], ['2026-12-20T10:59:59Z', false]] as const) {
      const { a } = home({ index: [entry(A, repo, { started_at: '2026-12-20T11:00:00Z' })], snaps: [snap(A, repo, [], { started_at })], live: true });
      expect(dump(a).some((l) => l.includes(`● running   ${A}`)), started_at).toBe(same);
      expect(dump(a).some((l) => l.includes('another run with this id')), started_at).toBe(!same);
    }
  });

  describe('once the daemon said when a run began, another start is another run, however close', () => {
    const [T, NEXT] = ['2026-12-20T11:00:00.000Z', '2026-12-20T11:00:01.300Z'];
    const push = (a: any, started_at: string) => a.onIpcEvent({ event: 'run_update', run_id: A, snapshot: snap(A, repo, [gate()], { started_at }) });
    const start = () => home({ index: [entry(A, repo, { started_at: T })], snaps: [snap(A, repo, [gate()], { started_at: T })], live: true });

    it('for a selected gate', async () => {
      const { a, index } = start();
      expect(dump(a).find((l) => l.startsWith('❯'))).toContain('◇ decision');
      push(a, NEXT);
      await lost(a, `land_gate of ${A}`);
      expect(dump(a).join('\n')).toContain('the daemon has another run with this id');
      // The registry has it now, too: it is there to be chosen, and still not selected.
      index[A] = entry(A, repo, { started_at: NEXT });
      a.refresh();
      expect(dump(a).join('\n')).toContain('◇ decision');
      a.message = null;
      await lost(a, `land_gate of ${A}`);
    });

    it('for a selected run that the daemon removed in between', async () => {
      const { a } = start();
      await select(a, A);
      a.onIpcEvent({ event: 'run_removed', run_id: A });
      await lost(a, A);
      push(a, NEXT);
      a.message = null;
      await lost(a, A);
    });

    it('also for one that was chosen again after it was removed', async () => {
      const { a } = start();
      dump(a);
      a.onIpcEvent({ event: 'run_removed', run_id: A });
      await a.onKey(named('home'));
      expect(dump(a).find((l) => l.startsWith('❯'))).toContain(`○ unknown   ${A}`);
      push(a, NEXT);
      await lost(a, A);
    });
  });

  it('a click while the daemon is asked for its runs is for what the registry says by then', async () => {
    const T = '2026-12-20T11:00:00Z';
    const { a, index } = home({ index: [entry(A, repo, { started_at: T })], snaps: [snap(A, repo, [gate()], { started_at: T })], live: true });
    const y = dump(a).findIndex((l) => l.startsWith('❯'));
    index[A] = entry(A, repo, { started_at: '2026-12-20T11:01:30Z' });
    let answer!: (r: { runs: RunSnapshot[] }) => void;
    a.ipc.call = () => new Promise((r) => (answer = r));
    const ticked = a.tick();
    await vi.waitFor(() => expect(answer).toBeDefined());
    expect(a.scr.dump()).not.toContain('◇ decision'); // on the screen, without anything else that draws it
    for (let i = 0; i < 2; i++) a.onMouse(click(10, y));
    await Promise.resolve();
    expect(a.closed).toBe(false);
    answer({ runs: [snap(A, repo, [gate()], { started_at: '2026-12-20T11:01:30Z' })] });
    await ticked;
    await lost(a, `land_gate of ${A}`);
  });

  it.each(['2026-12-20T11:00:01.300Z', '2026-12-20T11:45:00Z'])('a run that ended is not to be read while the daemon has another one with its id (%s)', async (started_at) => {
    const T = '2026-12-20T11:00:00Z';
    const { a, index } = home({ index: [entry(A, repo, { status: 'ended', started_at: T }), entry(B, repo)], live: true });
    const { summaryFile } = new RunPaths(repo, A);
    fs.mkdirSync(path.dirname(summaryFile), { recursive: true });
    fs.writeFileSync(summaryFile, 'Of the other one.\n');
    await select(a, A);
    a.onIpcEvent({ event: 'run_update', run_id: A, snapshot: snap(A, repo, [], { started_at }) });
    for (let i = 0; i < 2; i++) {
      expect(dump(a).join('\n')).not.toContain('■');
      a.message = null;
      await lost(a, A);
      a.refresh(); // the registry is still behind
    }
    index[A] = entry(A, repo, { started_at });
    a.refresh();
    expect(dump(a).join('\n')).toContain(`● running   ${A}`);
  });

  describe('a run that ended, once the daemon told of another one with its id', () => {
    const later = (state: string) => snap(A, repo, [], { started_at: '2026-12-20T11:01:30Z', state });
    /** Two runs are listed, and there is something to read under the id of the one that ended. */
    const setup = (o: object = {}) => {
      const c = home({ index: [entry(A, repo, { status: 'ended', started_at: '2026-12-20T11:00:00Z' }), entry(B, repo)], ...o });
      const { summaryFile } = new RunPaths(repo, A);
      fs.mkdirSync(path.dirname(summaryFile), { recursive: true });
      fs.writeFileSync(summaryFile, 'Of the other one.\n');
      return c;
    };
    const hidden = async (a: any) => {
      expect(dump(a).join('\n')).not.toContain('■');
      a.message = null;
      await lost(a, A);
    };

    it.each(['running', 'ended'])('is not to be read, also before the first answer about all runs is there (%s)', async (state) => {
      let answer!: (r: { runs: RunSnapshot[] }) => void;
      let tell!: (e: unknown) => void;
      const ipc = { call: async (m: string) => (m === 'status' ? new Promise((r) => (answer = r)) : { ok: true }), onEvent: (fn: typeof tell) => (tell = fn), close() {} };
      const { a } = setup({ opts: { connect: async () => ipc as unknown as HomeIpc } });
      a.closedP = new Promise(() => {}); // as while it runs
      await select(a, A);
      a.maybeConnect();
      await vi.waitFor(() => expect(answer).toBeDefined());
      tell({ event: 'run_update', run_id: A, snapshot: later(state) });
      expect(a.ipc).toBeNull();
      await hidden(a);
      answer({ runs: [snap(B, repo, [])] });
      await vi.waitFor(() => expect(a.ipc).toBe(ipc));
      await hidden(a);
    });

    it('is not to be read when that one has ended, too, whatever is or is not told of it after that', async () => {
      const { a, index } = setup({ live: true });
      await select(a, A);
      a.onIpcEvent({ event: 'run_update', run_id: A, snapshot: later('ended') });
      await hidden(a);
      a.refresh();
      await hidden(a);
      a.setSnaps(new Map([[B, snap(B, repo, [])]]));
      await hidden(a);
      a.onIpcEvent({ event: 'run_removed', run_id: A });
      await hidden(a);
      a.lost(a.ipc, 'daemon connection closed');
      a.refresh();
      await hidden(a);
      // The registry has the other one now: that is to be read.
      index[A] = entry(A, repo, { status: 'ended', started_at: '2026-12-20T11:01:30Z' });
      a.refresh();
      await select(a, A);
      await a.onKey(named('enter'));
      expect(a.result).toMatchObject({ kind: 'pager' });
    });

    const T = '2026-12-20T11:00:00.000Z';
    const at = (started_at: string, over: Partial<RunSnapshot> = {}) => snap(A, repo, [], { started_at, ...over });
    const reads = async (a: any) => {
      await select(a, A);
      expect(dump(a).find((l) => l.startsWith('❯'))).toContain('■ ended');
      await a.onKey(named('enter'));
      expect(a.result).toMatchObject({ kind: 'pager' });
    };

    it.each([true, false])('but what was known of an earlier one says nothing against the one that the registry has by now (offline: %s)', async (offline) => {
      const { a, index } = setup({ index: [entry(A, repo, { started_at: T }), entry(B, repo)], snaps: [at(T)], live: true });
      dump(a);
      const { ipc } = a;
      if (offline) a.lost(ipc, 'daemon connection closed');
      index[A] = entry(A, repo, { status: 'ended', started_at: '2026-12-20T11:01:30Z' });
      a.refresh();
      expect(dump(a).join('\n')).toContain('■ ended');
      a.ipc = ipc;
      a.setSnaps(new Map([[A, at(T)]])); // a daemon that did not notice yet
      expect(dump(a).join('\n')).toContain('■ ended');
      a.onIpcEvent({ event: 'run_update', run_id: A, snapshot: later('ended') });
      await reads(a);
    });

    it('and one that was seen under way is still that one when it ends, though its log began later than its entry; no other one is, however close', async () => {
      const [LOG, NEXT] = ['2026-12-20T11:00:01.300Z', '2026-12-20T11:00:02.000Z'];
      const ended = () => {
        const c = setup({ index: [entry(A, repo, { started_at: T }), entry(B, repo)], snaps: [at(LOG)], live: true });
        expect(dump(c.a).join('\n')).toContain(`● running   ${A}`);
        c.a.onIpcEvent({ event: 'run_update', run_id: A, snapshot: at(LOG, { state: 'ended' }) });
        c.index[A] = entry(A, repo, { status: 'ended', started_at: T });
        c.a.refresh();
        expect(dump(c.a).join('\n')).toContain('■ ended');
        return c.a;
      };
      const a = ended();
      a.setSnaps(new Map([[A, at(LOG, { state: 'ended' })]]));
      dump(a);
      a.setSnaps(new Map([[B, snap(B, repo, [])]]));
      a.refresh();
      await reads(a);
      for (const state of ['running', 'ended']) {
        const b = ended();
        await select(b, A);
        b.onIpcEvent({ event: 'run_update', run_id: A, snapshot: at(NEXT, { state }) });
        await hidden(b);
      }
    });

    it('is looked at once more before its files are', async () => {
      const { a } = setup({ live: true });
      await select(a, A);
      const { enter } = a.selected();
      a.snaps.set(A, later('ended'));
      expect(enter()).toBeUndefined();
      await hidden(a);
      expect(a.closed).toBe(false);
    });
  });

  it('a run without a start in the registry is the one that the daemon has, until that one has another start', async () => {
    const { a } = home({ index: [entry(A, repo, { started_at: '' })], live: true });
    await a.onKey(named('home'));
    const push = (started_at: string) => a.onIpcEvent({ event: 'run_update', run_id: A, snapshot: snap(A, repo, [], { started_at }) });
    push('2026-12-20T11:00:00Z');
    expect(dump(a).find((l) => l.startsWith('❯'))).toContain(`● running   ${A}`);
    push('2026-12-20T11:45:00Z');
    await lost(a, A);
  });

  it('a workflow that was gone and is there again is not run or edited unasked', async () => {
    gitRepo();
    const file = writeWorkflow('alpha', generateWorkflow('solo'));
    const { a } = home({ opts: { detect: only('claude') } });
    await select(a, 'alpha');
    // Saved in the editor, which replaces the file: still the one that is selected.
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(generateWorkflow('pair')));
    fs.renameSync(`${file}.tmp`, file);
    a.refresh();
    expect(dump(a)).toContainEqual(expect.stringMatching(/^❯ ✓ alpha/));
    fs.rmSync(file);
    a.refresh();
    dump(a);
    writeWorkflow('alpha', generateWorkflow('solo'));
    a.refresh();
    await lost(a, 'alpha');
  });

  it('the wheel scrolls and selects nothing, no update takes the list back, and a key first shows the row it is for', async () => {
    const { a } = twoGates();
    a.scr.resize(100, 8);
    dump(a);
    for (let i = 0; i < 3; i++) a.onMouse({ ...click(5, 4), wheel: 1 });
    const seen = dump(a);
    expect(seen.join('\n')).not.toContain('land_gate');
    a.refresh();
    expect(dump(a)).toEqual(seen);
    for (const k of [named('enter'), ch('r'), ch('e')]) {
      a.onMouse({ ...click(5, 4), wheel: 1 });
      a.onMouse({ ...click(5, 4), wheel: 1 });
      expect(dump(a).join('\n')).not.toContain('land_gate');
      await a.onKey(k);
      expect([a.closed, dump(a).some((l) => l.startsWith('❯') && l.includes('land_gate'))]).toEqual([false, true]);
    }
    await a.onKey(named('enter'));
    expect(a.result).toEqual({ ...onB, runId: A });
  });

  it('stays gone when Home comes back from what it opened', async () => {
    const { a, term } = twoGates();
    const session = async (key: Key) => {
      a.closed = true;
      const p = a.run();
      await vi.waitFor(() => expect(term.listenerCount('key')).toBe(1));
      term.emit('key', key);
      return p;
    };
    expect(await session(named('enter'))).toMatchObject({ kind: 'canvas', runId: A });
    // Decided in that canvas.
    a.snaps.set(A, snap(A, repo, [gate({ status: 'approved' })]));
    a.connect = async () => { throw new Error('gone'); };
    const p = session(named('enter'));
    await vi.waitFor(() => expect(dump(a).at(-1)).toContain('went away: choose a row'));
    term.emit('key', ch('q'));
    expect(await p).toEqual({ kind: 'quit' });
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
    expect(ctx.calls.map((c) => c.method)).toEqual(['subscribe', 'status']);
    expect(ctx.calls[1]!.params).toEqual({});
    ctx.events[0]!({ event: 'run_update', run_id: id, snapshot: snap(id, repo, [{ id: 'g', type: 'gate', status: 'waiting on you' }]) });
    expect(dump(a)[3]).toContain('◇ decision');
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
      { kind: 'pager', files: ['/s.md'], root: '/' },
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

  // Codex re-review [P2] follow-up: Lua opens Home on the configured node (`init-lua --node /b/node`),
  // but Start ran bin/rex-wf, which ran the first `node` on PATH (an older /a/node) and so did the
  // daemon that run started. bin/rex-wf honours REX_WF_NODE_BIN: exec pins it to Home's own node.
  it('exec runs rex-wf on Home\'s own node, not the first node on PATH', () => {
    const shim = fs.mkdtempSync(path.join(tmp, 'oldnode-'));
    fs.writeFileSync(path.join(shim, 'node'), '#!/bin/sh\nexit 42\n', { mode: 0o755 });
    const bin = path.resolve(import.meta.dirname, '../../bin/rex-wf');
    const saved = { path: process.env.PATH, nodeBin: process.env.REX_WF_NODE_BIN };
    process.env.PATH = `${shim}${path.delimiter}${saved.path}`;
    process.env.REX_WF_NODE_BIN = path.join(shim, 'node');
    try {
      const steps = defaultHomeSteps({ repo: null, bin });
      expect(steps.exec(['/bin/sh', '-c', 'test "$REX_WF_NODE_BIN" = "$0" && exec "$1" help >/dev/null', process.execPath, bin], tmp)).toBe(0);
    } finally {
      process.env.PATH = saved.path;
      if (saved.nodeBin === undefined) delete process.env.REX_WF_NODE_BIN;
      else process.env.REX_WF_NODE_BIN = saved.nodeBin;
    }
  });

  // Review finding: Ctrl-C reaches the whole foreground process group; Home must survive it and come back.
  it('Home survives a SIGINT delivered while exec or the pager runs', () => {
    const src = path.resolve(import.meta.dirname, '../../src/canvas/homeApp.ts');
    fs.writeFileSync(path.join(tmp, 'f'), 'x');
    const script = [
      `const { defaultHomeSteps } = await import(${JSON.stringify(src)});`,
      `const s = defaultHomeSteps({ repo: null, bin: '/x' });`,
      `const code = s.exec(['/bin/sh', '-c', 'kill -INT $PPID; sleep 0.2; exit 4'], process.cwd());`,
      `process.env.PAGER = 'kill -INT $PPID; sleep 0.2; true';`,
      `s.pager([${JSON.stringify(path.join(tmp, 'f'))}], ${JSON.stringify(fs.realpathSync(tmp))});`,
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

describe('a pane on another host', () => {
  it('is offered to combine its reply, never for an attach slot', async () => {
    const { rex } = fakePanes();
    const listBlocks = rex.listBlocks;
    rex.localHost = async () => ({ kind: 'known', host_id: 'here' });
    rex.listBlocks = async (s) => (await listBlocks(s)).map((b) => ({ ...b, host_id: b.block_id === 'b-cx' ? 'there' : 'here' }));
    const offered = async (row: string) => {
      const { a } = home({ repo: null, opts: { detect: only('claude'), panes: rex, workdir: repo } });
      await select(a, row);
      await a.onKey(named('enter'));
      await a.mode.picker.refresh();
      return a.mode.picker.rows().map((r: any) => r.pane.block_id);
    };
    expect(await offered('Combine replies…')).toEqual(['b-cl', 'b-cx']);
    expect(await offered('Ask open agents…')).toEqual(['b-cl']);
    expect(await offered('Discuss between open agents…')).toEqual(['b-cl']);
  });
});

describe('Home that begins with something (rex-wf home --run, --new, --template)', () => {
  const begin = async (start: HomeOptions['start'], over: { repo?: null } = {}) => {
    const c = home({ ...over, opts: { start, detect: only('claude', 'codex') } });
    c.a.begin();
    await vi.waitFor(() => expect(c.a.mode.kind === 'busy').toBe(false));
    return c;
  };

  it('shows the preview of the workflow, and starts nothing by itself', async () => {
    gitRepo();
    const file = writeWorkflow('plan', generateWorkflow('solo'));
    const { a } = await begin({ kind: 'run', file });
    await vi.waitFor(() => expect(a.mode.kind).toBe('launch'));
    expect(a.closed).toBe(false);
    await a.onKey(named('esc'));
    expect(selectedText(a)).toBe('plan'); // back in the list, on it
    a.begin(); // once only: Home comes back here after each step
    expect(a.mode.kind).toBe('normal');
  });

  it('asks for a name, or lists the templates', async () => {
    expect((await begin({ kind: 'new' })).a.mode).toMatchObject({ kind: 'input', title: 'New workflow name' });
    expect((await begin({ kind: 'template' })).a.mode).toMatchObject({ kind: 'menu', title: 'New workflow from a template' });
  });

  it.each(TEMPLATE_NAMES)('opens the template %s by its name as the menu does, and starts nothing', async (name) => {
    gitRepo();
    const before = repoState();
    const { a } = await begin({ kind: 'template', name });
    if (name === 'discuss' || name === 'panel') {
      expect(a.mode).toMatchObject({ kind: 'menu', title: `${name === 'discuss' ? 'Discuss' : 'Panel'}: which agents?` });
      await a.onKey(ch('2')); // new ones
    }
    await vi.waitFor(() => expect(a.mode.kind).toBe('launch'));
    expect(dump(a).join('\n')).toContain(`Run ${name} (template ${name})`);
    expect([a.closed, repoState()]).toEqual([false, before]);
    await a.onKey(named('esc'));
    expect([a.closed, a.mode.kind]).toEqual([false, 'normal']);
  });

  it('Esc at the question which agents goes back to the list when no menu asked it', async () => {
    const { a } = await begin({ kind: 'template', name: 'discuss' });
    await a.onKey(named('esc'));
    expect(a.mode.kind).toBe('normal');
  });

  const cli = (...args: string[]) => {
    const r = spawnSync(process.execPath, ['--no-warnings', path.resolve(import.meta.dirname, '../../src/cli/index.ts'), 'home', ...args], { encoding: 'utf8', cwd: tmp, timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] });
    return [r.status, r.stderr.trim()];
  };
  it('rex-wf home --template takes a name that exists, or none', () => {
    const unknown = [2, `rex-wf: unknown template "sola" (choose from ${TEMPLATE_NAMES.join(', ')})`];
    expect(cli('--template', 'sola')).toEqual(unknown);
    expect(cli('--template=sola')).toEqual(unknown);
    expect(cli('solo')).toEqual([2, 'rex-wf: rex-wf home does not take "solo"']);
    expect(cli('--template', 'solo', 'pair')).toEqual([2, 'rex-wf: rex-wf home does not take "pair"']);
    // Nothing wrong with these but that there is no terminal here.
    for (const ok of [['--template'], ['--template', 'solo'], ['--template=solo']]) expect(cli(...ok)).toEqual([2, 'rex-wf: rex-wf home needs a terminal']);
  });

  it('takes the file itself, not a link to it that sorts first', async () => {
    gitRepo();
    const file = writeWorkflow('wf', generateWorkflow('solo'));
    const link = path.join(path.dirname(file), 'aa.json');
    fs.symlinkSync(file, link);
    for (const [asked, name] of [[file, 'wf'], [link, 'aa']] as const) {
      const { a } = await begin({ kind: 'run', file: asked });
      await vi.waitFor(() => expect(a.mode.kind).toBe('launch'));
      await a.onKey(named('esc'));
      expect(selectedText(a)).toBe(name);
    }
  });

  it('starts no daemon for an active run in the registry that has none', async () => {
    gitRepo();
    const state = path.join(tmp, 'state');
    vi.stubEnv('REX_WF_STATE_DIR', state);
    try {
      const file = writeWorkflow('plan', generateWorkflow('solo'));
      const c = home({ index: [entry('gone-1', repo)], opts: { start: { kind: 'run', file }, detect: only('claude'), connect: undefined } });
      c.a.closed = true;
      const over = c.a.run();
      await vi.waitFor(() => expect(c.a.mode.kind).toBe('launch'));
      await c.a.onKey(named('esc'));
      await vi.waitFor(() => expect(dump(c.a).join('\n')).toContain('it is not running; opening a run starts it'));
      expect(fs.existsSync(path.join(state, 'daemon.log'))).toBe(false);
      expect(fs.existsSync(state) ? fs.readdirSync(state) : []).toEqual([]);
      c.a.quit();
      await over;
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('says why it cannot', async () => {
    expect(dump((await begin({ kind: 'run', file: '/nowhere.json' })).a).at(-1)).toContain('/nowhere.json is not one of');
    expect(dump((await begin({ kind: 'new' }, { repo: null })).a).at(-1)).toContain('needs a Git repository');
  });
});
