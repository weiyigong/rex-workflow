/** The Home block: what it lists, what it opens, and that looking at it starts and writes nothing. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateWorkflow } from '../../src/cli/new.ts';
import { RunPaths } from '../../src/engine/paths.ts';
import type { RunIndexEntry } from '../../src/engine/runsIndex.ts';
import { Discovery } from '../../src/plugin/discovery.ts';
import { Navigator } from '../../src/plugin/navigator.ts';
import { stepToShow } from '../../src/plugin/navigator.ts';
import type { NodeView, RunSnapshot } from '../../src/schema/ipc.ts';
import { type BlockSetup, run, settle, setupBlocks } from './helpers/plugin.ts';

const choices = [{ id: 'approve', label: 'Approve', note: 'none', landing: false }] as NodeView['choices'];
const GATE: Partial<NodeView> = { id: 'gate', type: 'gate', label: 'Plan gate', status: 'waiting on you', choices };
const WORKING: Partial<NodeView> = { id: 'work', type: 'agent', label: 'Worker', status: 'working', provider: 'claude', block_id: 'block:work', started_at: '2026-01-01T00:00:00.000Z' };

let tmp: string;
let repo: string;
let other: string;
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-homeblock-')));
  [repo, other] = [path.join(tmp, 'my-app'), path.join(tmp, 'other-app')];
  for (const r of [repo, other]) for (const dir of ['.git', '.rex-wf/workflows']) fs.mkdirSync(path.join(r, dir), { recursive: true });
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const save = (name: string, content: string | object = generateWorkflow('solo'), where = repo): string => {
  const file = path.join(where, '.rex-wf', 'workflows', `${name}.json`);
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
};
/** What there is to begin in a Git repository. */
const START = (at: string) => [...['solo', 'discuss', 'panel', 'template', 'new', 'attach'].map((k) => `create:${k}:${at}`), 'create:demo'];
const entry = (run_id: string, over: Partial<RunIndexEntry> = {}): RunIndexEntry => ({ run_id, repo, workflow: 'wf', status: 'ended', started_at: '2026-01-01T00:00:00.000Z', ...over });

interface HomeSetup extends BlockSetup { runs?: RunSnapshot[]; index?: RunIndexEntry[]; options?: object; down?: boolean; rows?: number }
async function home(o: HomeSetup = {}) {
  const index: Record<string, RunIndexEntry> = Object.fromEntries((o.index ?? []).map((e) => [e.run_id, e]));
  const t = await setupBlocks(o.runs ?? [], { ...o, discovery: { readIndex: () => index, pollMs: 20, ...o.discovery } });
  if (o.down) t.daemon.up = false;
  const b = await t.open('h', 'home', o.options ?? { repo }, 110, o.rows ?? 40);
  const keys = async (): Promise<string[]> => (await b.list()).items.map((i: any) => i.key);
  return { t, b, index, keys, select: (key: string) => b.call('select', { key }) };
}

describe('what Home lists', () => {
  it('has everything in its sections, the most urgent first', async () => {
    const plan = save('plan');
    const { b, keys } = await home({
      runs: [run('r1', [GATE, WORKING], { repo }), run('r2', [GATE], { repo: other, started_at: '2026-01-02T00:00:00.000Z' })],
      index: [entry('old-1'), entry('old-2', { started_at: '2026-01-03T00:00:00.000Z' }), entry('elsewhere', { repo: other })],
    });
    const screen = b.screen();
    expect(b.lines().filter((l) => /^ {2}[A-Z]/.test(l)).map((l) => l.trim())).toEqual(['Needs you', 'Active runs', 'Workflows', 'Start', 'Recent']);
    // What needs you is of all repositories, and says of which. The rest is of this one.
    expect(await keys()).toEqual(['r1/gate@1', 'r2/gate@1', 'run:r1', `wf:${plan}`, ...START(repo), 'recent:old-2', 'recent:old-1']);
    expect(screen).toMatch(/decision  Plan gate · other-app · wf · r2/);
    expect(b.lines()[0]).toMatch(/^ Home · my-app · 2 waiting · 1 active run +● live$/);
    expect(screen).toMatch(/● wf · r1 +running · 0\/2 done · 1 needs you/);
  });

  it('without a repository, has the workflows of those used last', async () => {
    const [a, z] = [save('a'), save('z', undefined, other)];
    fs.mkdirSync(path.join(tmp, 'bare'));
    const { b, keys, t } = await home({ options: {}, index: [entry('x1', { started_at: '2026-01-01T00:00:00.000Z' }), entry('x2', { repo: other, started_at: '2026-02-01T00:00:00.000Z' }), entry('x3', { repo: path.join(tmp, 'bare'), started_at: '2026-03-01T00:00:00.000Z' }), entry('x4', { repo: tmp, workspace_kind: 'non-git' })] });
    expect((await keys()).filter((k) => k.startsWith('wf:'))).toEqual([`wf:${z}`, `wf:${a}`]);
    await b.call('select', { key: `create:template:${other}` });
    await b.go('open_selected');
    expect(t.started).toEqual([{ label: 'rex-wf home --template', args: ['home', '--template'], cwd: other }]);
  });

  it('says what is missing where there is nothing', async () => {
    const { b } = await home();
    expect(b.lines()[0]).toMatch(/^ Home · my-app · nothing waiting +● live$/);
    // No heading over nothing: what can be done comes first.
    expect(b.lines()[2]).toBe('  Start');
    expect(b.screen()).not.toMatch(/\(0\)|Needs you|Active runs|Workflows|Recent/);
    const none = await home({ options: {} });
    expect(none.b.screen()).toContain('{"repo":"<folder>"}');
    expect((await none.b.list()).items.map((i: any) => i.key)).toEqual([`create:attach:${os.homedir()}`, 'create:demo']);
  });

  it('follows runs that are pushed, and files as they change, without being asked', async () => {
    const { t, b, index } = await home();
    t.daemon.push(run('r1', [GATE], { repo }));
    await settle();
    expect(b.screen()).toContain('Plan gate');
    save('later');
    await vi.waitFor(() => expect(b.screen()).toMatch(/✓ later/));
    save('later', '{"nodes": 5}');
    await vi.waitFor(() => expect(b.screen()).toMatch(/✗ later/));
    index.done = entry('done');
    await vi.waitFor(() => expect(b.screen()).toMatch(/■ wf · done/));
    expect(t.daemon.asked('status')).toBe(1);
  });

  it('checks a workflow once per version, and starts no agent program for it', async () => {
    save('plan');
    const check = vi.fn(() => ({ ok: true }));
    const { b } = await home({ discovery: { check } });
    for (let i = 0; i < 5; i++) await b.call('refresh');
    expect(check).toHaveBeenCalledTimes(1);
    // An agent named by agy would be looked up by running agy. Here its name is taken as it is.
    const bin = path.join(tmp, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'agy'), `#!/bin/sh\ntouch '${tmp}/started'\n`, { mode: 0o755 });
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    const wf = generateWorkflow('solo') as any;
    wf.agents[Object.keys(wf.agents)[0]!] = { provider: 'agy', native: 'reviewer' };
    save('native', wf);
    const real = await home();
    vi.unstubAllEnvs();
    expect(real.b.screen()).toMatch(/✓ native/);
    expect(fs.existsSync(path.join(tmp, 'started'))).toBe(false);
  });

  it('draws at every size without going over the edge', async () => {
    save('a-very-long-name-'.repeat(3));
    const { t } = await home({ runs: [run('r1', [GATE, WORKING], { repo })], index: [entry('o')] });
    for (const [cols, rows] of [[1, 1], [20, 4], [30, 9], [60, 12], [300, 90]] as const) {
      const b = await t.open(`h${cols}`, 'home', { repo }, cols, rows);
      expect(b.lines()).toHaveLength(rows);
      await b.call('toggle_help');
      await b.call('toggle_help');
      await b.type('\x1b[F');
    }
    expect(t.rex.logs).toEqual([]);
  });
});

describe('without a daemon', () => {
  it('shows what the files say, starts nothing, and is live once there is one', async () => {
    const file = save('plan');
    const { t, b, keys } = await home({ down: true, index: [entry('r9', { status: 'active' })] });
    expect(b.lines()[0]).toMatch(/^ Home · my-app +○ offline$/);
    expect(b.screen()).toMatch(/○ wf · r9 +state unknown( |$)/);
    expect((await keys()).slice(0, 2)).toEqual(['run:r9', `wf:${file}`]);
    expect(t.started).toEqual([]);
    // Only an explicit opening starts the canvas, which starts the daemon.
    await b.call('select', { key: 'run:r9' });
    await b.go('open_selected');
    expect(t.started).toEqual([{ label: 'rex-wf canvas', args: ['canvas', '--run', 'r9'], cwd: repo }]);
    t.daemon.up = true;
    await vi.waitFor(() => expect(b.lines()[0]).toContain('● live'));
    expect(b.screen()).not.toContain('r9');
  });
});

describe('one list of active runs', () => {
  const header = (b: { lines(): string[] }) => Number(/(\d+) active run/.exec(b.lines()[0]!)?.[1] ?? NaN);
  const section = (b: { lines(): string[] }) => {
    const from = b.lines().indexOf('  Active runs');
    return b.lines().slice(from + 1).findIndex((l) => !l);
  };

  it('is not counted in the header when the daemon was never there: the registry may be old', async () => {
    const { b } = await home({ down: true, index: [entry('r1', { status: 'active' }), entry('r2', { status: 'active' }), entry('r3'), entry('x', { status: 'active', repo: other })] });
    expect([header(b), section(b)], b.screen()).toEqual([NaN, 2]);
    expect(b.screen()).not.toContain('●');
  });

  it('keeps the runs of a daemon that went away as old ones, and opening one starts its canvas', async () => {
    const { t, b, index, keys } = await home({ runs: [run('r1', [WORKING], { repo }), run('r2', [WORKING], { repo })], index: [entry('r1', { status: 'active' }), entry('r2', { status: 'active' }), entry('r3', { status: 'active' })] });
    expect([header(b), section(b)]).toEqual([2, 2]); // the daemon knows better than the registry
    t.daemon.up = false;
    t.daemon.conns.at(-1)!.drop();
    await vi.waitFor(() => expect(t.feed.link).toBe('offline'));
    await vi.waitFor(() => expect([header(b), section(b)], b.screen()).toEqual([NaN, 3]));
    expect(b.screen()).not.toContain('●');
    expect(b.screen()).toContain('was running');
    for (const id of ['r1', 'r3']) {
      await b.call('select', { key: `run:${id}` });
      await b.go('open_selected');
      expect(t.started.at(-1)).toEqual({ label: 'rex-wf canvas', args: ['canvas', '--run', id], cwd: repo });
    }
    expect(t.went).toEqual([]);
    // One that ended meanwhile is no longer active, whatever was heard last.
    index.r1 = entry('r1');
    await vi.waitFor(async () => expect(await keys()).toEqual(expect.arrayContaining(['recent:r1', 'run:r2', 'run:r3'])));
    expect(await keys()).not.toContain('run:r1');
    expect(section(b)).toBe(2);
  });
});

describe('two runs of one id, of which the daemon tells one and the registry the other', () => {
  const T1 = '2026-01-01T00:00:00.000Z';
  const T2 = '2026-01-02T00:00:00.000Z';
  const old = (over: Partial<RunSnapshot> = {}) => run('solo-1', [GATE, { ...WORKING, status: 'needs you' }], { repo, started_at: T1, ...over });
  const at = (over: Partial<RunIndexEntry> = {}) => entry('solo-1', { status: 'active', started_at: T1, ...over });
  const KEYS = ['solo-1/gate@1', 'solo-1/work@1', 'run:solo-1'];
  type Setup = Awaited<ReturnType<typeof home>>;
  const offline = async ({ t }: Setup) => {
    t.daemon.up = false;
    t.daemon.conns.at(-1)!.drop();
    await vi.waitFor(() => expect(t.feed.link).toBe('offline'));
  };
  /** No key and no click does anything with it, and nothing of the run can be selected. */
  async function inert({ t, b, keys }: Setup, what: string) {
    expect((await b.list()).selected, what).toBeNull();
    expect((await keys()).filter((k) => k.includes('solo-1')), what).toEqual([]);
    for (const [key, method] of [['\r', 'open_selected'], ['c', 'focus_selected'], ['d', 'decide_selected']] as const) await b.press(key, [{ method }]);
    for (const row of b.lines().flatMap((l, i) => (l.includes('solo-1') ? [i + 1] : []))) for (const x of [8, 108]) for (let i = 0; i < 2; i++) await b.click(x, row);
    expect([t.went, t.started, t.viewed, (await b.list()).deciding, (await b.list()).selected], what).toEqual([[], [], [], null, null]);
  }

  it.each(['another start', 'another repository'])('while the daemon is away, the registry is right, and what was selected is gone: %s', async (what) => {
    const over = what === 'another start' ? { started_at: T2 } : { repo: other };
    for (const key of KEYS) {
      const h = await home({ options: {}, runs: [old()], index: [at()] });
      await h.select(key);
      await offline(h);
      if (key.startsWith('run:')) expect((await h.b.list()).selected).toBe(key); // both mean the same one until here
      h.index['solo-1'] = at(over);
      await vi.waitFor(async () => expect((await h.b.list()).selected).toBeNull());
      // Only what the registry has: no gate, and nothing of what the daemon said of the other one.
      expect(h.b.screen()).not.toMatch(/Plan gate|was running/);
      expect(h.b.screen()).toMatch(new RegExp(`○ wf · solo-1 +${path.basename(over.repo ?? repo)} · state unknown`));
      await inert(h, key);
      // The daemon that is there again tells of the same one. That selects nothing.
      h.t.daemon.runs = [old(over)];
      h.t.daemon.up = true;
      await vi.waitFor(async () => expect(await h.keys()).toEqual(expect.arrayContaining(KEYS)));
      expect((await h.b.list()).selected).toBeNull();
      await h.b.press('\r', [{ method: 'open_selected' }]);
      expect([h.t.went, h.t.started]).toEqual([[], []]);
      await h.select('run:solo-1');
      await h.b.go('open_selected');
      expect(h.t.went).toEqual([['canvas', 'h', 'run:solo-1']]);
    }
  });

  it('while the daemon is there it is right, whichever of the two is read first', async () => {
    for (const first of ['daemon', 'registry']) for (const key of KEYS) {
      const h = await home({ options: {}, runs: [old()], index: [at()] });
      await h.select(key);
      if (first === 'daemon') {
        h.t.daemon.push(old({ repo: other, started_at: T2 }));
        await settle();
      } else {
        h.index['solo-1'] = at({ repo: other, started_at: T2 });
        await vi.waitFor(async () => expect((await h.b.list()).selected).toBeNull());
      }
      expect(h.b.screen()).toMatch(new RegExp(`● wf · solo-1 +${path.basename(first === 'daemon' ? other : repo)} · running`));
      expect(h.b.screen()).toContain('Plan gate');
      if (first === 'registry') await inert(h, `${first} ${key}`);
      expect((await h.b.list()).selected, `${first} ${key}`).toBeNull();
      h.index['solo-1'] = at({ repo: other, started_at: T2 });
      if (first === 'registry') h.t.daemon.push(old({ repo: other, started_at: T2 }));
      await vi.waitFor(async () => expect(await h.keys()).toEqual(expect.arrayContaining(KEYS)));
      expect((await h.b.list()).selected).toBeNull();
      await h.b.press('\r', [{ method: 'open_selected' }]);
      expect([h.t.went, h.t.started]).toEqual([[], []]);
    }
  });

  it('but a run whose log began moments after it was registered is one run, live and offline', async () => {
    const h = await home({ options: {}, runs: [old({ started_at: '2026-01-01T00:00:01.300Z' })], index: [at()] });
    for (const down of [false, true]) {
      if (down) await offline(h);
      await h.select('run:solo-1');
      expect(h.b.screen()).toContain('Plan gate');
      expect(h.b.screen()).not.toContain('state unknown');
    }
  });

  it('nor is a row that only the registry had the one that the daemon then tells of', async () => {
    const h = await home({ options: {}, down: true, runs: [old({ repo: other, started_at: T2 })], index: [at()], discovery: { pollMs: 10_000 } });
    await vi.waitFor(() => expect(h.t.feed.link).toBe('offline'));
    await h.select('run:solo-1');
    h.t.daemon.up = true;
    await vi.waitFor(() => expect(h.t.feed.link).toBe('live'));
    await settle();
    expect(h.b.screen()).toMatch(/● wf · solo-1 +other-app · running/);
    await inert(h, 'daemon');
  });

  it.each([T2, '2026-01-01T00:00:01.300Z'])('and one that ended under that id has no summary to read while the other one is there (%s)', async (started_at) => {
    const h = await home({ options: {}, index: [at({ status: 'ended' })] });
    const { summaryFile } = new RunPaths(repo, 'solo-1');
    fs.mkdirSync(path.dirname(summaryFile), { recursive: true });
    fs.writeFileSync(summaryFile, 'It went well.\n');
    await h.select('recent:solo-1');
    h.t.daemon.push(old({ started_at }));
    await settle();
    expect(h.b.screen()).not.toContain('■');
    if (started_at === T2) return inert(h, 'recent');
    // That close to it the active one can be chosen, and what was selected is gone all the same.
    expect((await h.b.list()).selected).toBeNull();
    await h.b.press('\r', [{ method: 'open_selected' }]);
    expect([h.t.went, h.t.started, h.t.viewed]).toEqual([[], [], []]);
  });
});

describe('a run that stalled', () => {
  const stalled = () => run('my-name', [{ id: 'a', status: 'fail' }], { repo, state: 'paused', detail: 'stalled' });

  it.each(['home', 'needs_you'])('needs you as a whole, under the name of its workflow (%s)', async (flavor) => {
    const { t, b: h } = await home({ runs: [stalled()] });
    const b = flavor === 'home' ? h : await t.open('n', flavor);
    expect(b.lines()[0]).toContain('1 waiting');
    expect(b.screen()).toMatch(/⊘ stalled   wf · my-name/);
    expect((await b.list()).items[0]).toMatchObject({ key: 'stalled:my-name', kind: 'stalled', run_id: 'my-name' });
    await b.call('select', { key: 'stalled:my-name' });
    await b.go('open_selected');
    expect(t.went).toEqual([['canvas', flavor === 'home' ? 'h' : 'n', 'run:my-name']]);
    expect(await b.call('decide_selected')).toMatchObject({ status: 'refused' });
  });

  it('is no decision', async () => {
    const { t } = await home({ runs: [stalled()] });
    const b = await t.open('n', 'needs_you');
    await b.call('toggle_filter');
    expect((await b.list()).items).toEqual([]);
  });

  it('says the workflow only where the id does not', async () => {
    const { b } = await home({ runs: [run('wf-20260101-abc', [GATE], { repo }), run('mine', [GATE], { repo })], index: [entry('old'), entry('wf-old')] });
    expect(b.screen()).toMatch(/Plan gate · wf-20260101-abc/);
    expect(b.screen()).toMatch(/Plan gate · wf · mine/);
    expect(b.screen()).toMatch(/■ wf · old/);
    expect(b.screen()).toMatch(/■ wf-old/);
  });
});

describe('files that are not as they should be', () => {
  it('a registry that cannot be read at first: a warning, and all is there once it can', async () => {
    let broken = true;
    const { b } = await home({ discovery: { readIndex: () => { if (broken) throw new Error('Unexpected end of JSON input'); return { old: entry('old') }; } } });
    expect(b.screen()).toContain('⚠ The registry of runs cannot be read');
    expect(b.screen()).toContain('Unexpected end of JSON input');
    broken = false;
    await vi.waitFor(() => expect(b.screen()).toContain('wf · old'));
    expect(b.screen()).not.toContain('⚠');
  });

  it('a registry that breaks later takes neither its list nor the text on a card in another block', async () => {
    let broken = false;
    const { t, b } = await home({ runs: [run('r1', [{ ...GATE, choices: [{ id: 'n', label: 'No', key: 'n', note: 'optional', landing: false }] }], { repo })], discovery: { readIndex: () => { if (broken) throw new Error('torn'); return { old: entry('old') }; } } });
    const n = await t.open('n', 'needs_you', undefined, 100, 30);
    await n.press('d', [{ method: 'decide_selected' }]);
    await n.press('n');
    await n.press('\r');
    await n.type('\x1b[200~half a thought\x1b[201~');
    expect(n.screen()).toContain('half a thought');
    broken = true;
    await vi.waitFor(() => expect(b.screen()).toContain('⚠'));
    expect(b.screen()).toContain('wf · old');
    expect(n.screen()).toContain('half a thought');
    expect(t.rex.exits).toEqual([]);
  });

  it('entries of the registry that make no sense are left out', async () => {
    const { b, keys } = await home({ discovery: { readIndex: () => ({ bad: null, worse: { run_id: 5 }, nowhere: { ...entry('nowhere'), artifacts_dir: 5 }, old: entry('old') }) as never } });
    expect((await keys()).filter((k) => k.startsWith('recent:'))).toEqual(['recent:old']);
    expect(b.screen()).not.toContain('⚠');
  });

  it.each([['{', 'JSON'], ['{"nodes": 5}', 'no nodes and edges'], ['[]', 'no nodes and edges']])('a file that is no workflow opens no editor: %s', async (content, why) => {
    const file = save('bad', content);
    const { t, b, select } = await home();
    await select(`wf:${file}`);
    for (const m of ['open_selected', 'edit_selected'] as const) {
      const { status, message } = await b.go(m);
      expect(status).toBe('failed');
      expect(message).toContain(file);
      expect(message).toContain(why);
      expect(message).toContain(`Repair ${file} in a text editor`);
    }
    expect(t.started).toEqual([]);
  });

  it('says which file to repair, and how, within 80 columns, however long the path is', async () => {
    const file = save('a-name-that-is-rather-long', '{');
    const { t } = await home();
    const b = await t.open('narrow', 'home', { repo }, 80, 24);
    await b.call('select', { key: `wf:${file}` });
    await b.go('edit_selected');
    // The path is broken over lines.
    expect(b.screen().replace(/\s/g, ''), b.screen()).toContain(`Repair${file}inatexteditor`);
  });

  it.each(['missing', 'a file'])('a repository that is %s offers nothing to make there', async (how) => {
    const gone = path.join(tmp, 'gone');
    if (how === 'a file') fs.writeFileSync(gone, '');
    const { t, b, keys } = await home({ options: { repo: gone } });
    expect(await keys()).toEqual(['create:demo']);
    expect(b.screen()).toContain(`There is no folder ${gone}`);
    await b.call('select', { key: 'create:demo' });
    await b.go('open_selected');
    expect(t.started.map((p) => p.cwd)).toEqual([os.homedir()]);
    fs.rmSync(gone, { force: true });
    fs.mkdirSync(gone);
    await vi.waitFor(async () => expect(await keys()).toEqual([`create:attach:${gone}`, 'create:demo']));
  });
});

describe('what Home opens', () => {
  it('not a workflow that was made anew where the selected one was deleted, but still one that was edited', async () => {
    const file = save('plan');
    const { t, b, index, select } = await home({ discovery: { pollMs: 10_000 } });
    await select(`wf:${file}`);
    fs.renameSync(save('new', { ...generateWorkflow('solo'), description: 'edited' }), file); // as the editor saves
    await b.call('refresh');
    expect((await b.list()).selected).toBe(`wf:${file}`);
    fs.rmSync(file);
    await b.call('refresh');
    save('plan');
    await b.call('refresh');
    expect(b.screen()).toContain('✓ plan');
    for (const key of ['\r', 'e']) await b.press(key, [{ method: key === 'e' ? 'edit_selected' : 'open_selected' }]);
    expect([t.started, (await b.list()).selected, index]).toEqual([[], null, {}]);
  });

  it('never the same action in another repository, when that one ran last meanwhile', async () => {
    for (const r of [repo, other]) save('w', undefined, r);
    const { t, b, index, keys, select } = await home({ options: {}, index: [entry('a')] });
    await select(`create:new:${repo}`);
    index.b = entry('b', { repo: other, started_at: '2026-05-01T00:00:00.000Z' });
    await vi.waitFor(async () => expect(await keys()).toContain(`create:new:${other}`));
    expect((await b.list()).selected).not.toBe(`create:new:${other}`);
    await b.go('open_selected');
    expect(t.started.filter((p) => p.cwd === other)).toEqual([]);
  });

  it('the card of a decision, with enter or a second click, and its canvas with c', async () => {
    const submit = vi.fn();
    const { t, b, select } = await home({ runs: [run('r1', [GATE], { repo })], submit });
    await select('r1/gate@1');
    await b.press('\r', [{ method: 'open_selected' }]);
    expect((await b.list()).deciding).toBe('r1/gate@1');
    await b.press('\x1b[27u');
    await b.press('c', [{ method: 'focus_selected' }]);
    expect(t.went).toEqual([['canvas', 'h', 'r1/gate@1']]);
    expect(submit).not.toHaveBeenCalled();
  });

  it('the pane of an agent, and the canvas of a run at what waits there', async () => {
    const asking = { ...WORKING, status: 'needs you' as const };
    const { t, b, select } = await home({ runs: [run('r1', [{ id: 'start', type: 'start' }, WORKING, GATE], { repo }), run('r2', [asking], { repo })] });
    await select('r2/work@1');
    await b.go('open_selected');
    await select('run:r1');
    await b.go('open_selected');
    await b.go('focus_selected');
    expect(t.went).toEqual([['open', 'h', 'r2/work@1'], ['canvas', 'h', 'run:r1'], ['canvas', 'h', 'run:r1']]);
    expect(stepToShow(t.feed.runs.get('r1')!)!.node.id).toBe('gate');
    expect(stepToShow(run('x', [{ id: 'a', iter: 0 }]))).toBeNull();
  });

  it('launch, editor and demo, each in a tab of its own', async () => {
    const file = save('plan');
    const { t, b, select } = await home();
    await select(`wf:${file}`);
    await b.press('\r', [{ method: 'open_selected' }]);
    await b.press('e', [{ method: 'edit_selected' }]);
    await select(`create:new:${repo}`);
    await b.go('open_selected');
    await select('create:demo');
    await b.go('open_selected');
    expect(t.started.map((p) => [p.args, p.cwd])).toEqual([[['home', '--run', file], repo], [['canvas', '--edit', file], repo], [['home', '--new'], repo], [['demo'], repo]]);
    expect(await b.go('edit_selected')).toMatchObject({ status: 'failed', message: expect.stringContaining('only a saved workflow') });
    expect(await b.go('focus_selected')).toMatchObject({ status: 'failed' });
  });

  it('never makes a method wait for Rex', async () => {
    const file = save('plan');
    const { t, b, select } = await home({ start: () => new Promise(() => {}) });
    await select(`wf:${file}`);
    expect(await b.call('open_selected')).toEqual({ status: 'opening', key: `wf:${file}` });
    expect((await b.call('edit_selected')).status).toBe('busy');
    expect(await b.list()).toMatchObject({ opening: `wf:${file}`, last: null });
    expect(t.started).toHaveLength(1);
  });

  it('not a workflow that is not valid, but its editor', async () => {
    const file = save('bad', '{"version": 1, "name": "bad", "nodes": [], "edges": []}');
    const { t, b, select } = await home();
    await select(`wf:${file}`);
    expect(await b.go('open_selected')).toMatchObject({ status: 'failed', message: expect.stringMatching(/bad is not valid: .*Edit it first/) });
    expect(t.started).toEqual([]);
    expect((await b.go('edit_selected')).status).toBe('focused');
  });

  it('a run that ended has a key and a button only if it left something to read, which no drawing looks up again', async () => {
    const { summaryFile } = new RunPaths(repo, 'old');
    fs.mkdirSync(path.dirname(summaryFile), { recursive: true });
    fs.writeFileSync(summaryFile, 'It went well.\n');
    const { t, b, select } = await home({ index: [entry('old'), entry('bare', { started_at: '2025-01-01T00:00:00.000Z' })], discovery: { pollMs: 10_000 } });
    const footer = () => b.lines().at(-1)!.trim();
    await select('recent:old');
    expect(footer()).toBe('enter read · f runs · r refresh · ? help');
    await select('recent:bare');
    expect(footer()).toBe('f runs · r refresh · ? help');
    const y = b.line('wf · bare');
    await b.type(`\x1b[<35;8;${y}M`);
    expect(b.lines()[y - 1]).not.toMatch(/ read$/);
    // Of all the files, only what the runs left counts here: the rest is read by the clock, not by a drawing.
    const looks = vi.spyOn(fs, 'readdirSync');
    const stats = [vi.spyOn(fs, 'openSync'), vi.spyOn(fs, 'lstatSync'), vi.spyOn(fs, 'statSync'), vi.spyOn(fs, 'realpathSync')];
    for (let i = 0; i < 3; i++) b.block.draw();
    await b.type(`\x1b[<35;8;${b.line('wf · old')}M`);
    await b.type(`\x1b[<35;8;${y}M`);
    t.daemon.push(run('r1', [WORKING], { repo: other }));
    await settle();
    expect([looks, ...stats].map((s) => s.mock.calls.length)).toEqual([0, 0, 0, 0, 0]);
    vi.restoreAllMocks();
    // Opening it looks again, and so does what reads the files again.
    const late = new RunPaths(repo, 'bare').summaryFile;
    fs.mkdirSync(path.dirname(late), { recursive: true });
    fs.writeFileSync(late, 'Late.\n');
    expect(await b.go('open_selected')).toMatchObject({ status: 'focused' });
    await b.call('refresh');
    expect(footer()).toBe('enter read · f runs · r refresh · ? help');
    fs.rmSync(late);
    expect(await b.go('open_selected')).toMatchObject({ status: 'failed', message: 'bare left no summary' });
  });

  it('its key follows what it left, also when nothing else changes on the screen', async () => {
    const { summaryFile } = new RunPaths(repo, 'old');
    fs.mkdirSync(path.dirname(summaryFile), { recursive: true });
    const { t, b, select } = await home({ index: [entry('old'), entry('bare', { started_at: '2025-01-01T00:00:00.000Z' })] });
    const footer = () => b.lines().at(-1)!.trim();
    const drawn = () => b.stream.text().length;
    const polls = () => new Promise((r) => setTimeout(r, 100));
    await select('recent:old');
    for (let i = 0; i < 2; i++) {
      expect(footer()).toBe('f runs · r refresh · ? help');
      fs.writeFileSync(summaryFile, 'It went well.\n');
      await vi.waitFor(() => expect(footer()).toBe('enter read · f runs · r refresh · ? help'));
      const now = drawn();
      await polls();
      expect(drawn()).toBe(now); // nothing changed since, so nothing was drawn
      fs.rmSync(summaryFile);
      await vi.waitFor(() => expect(footer()).toBe('f runs · r refresh · ? help'));
    }
    expect(t.started).toEqual([]);
  });

  it('what a look at the files finds out is said by `read`, only of the runs that somebody asked about, and only while they are listed', () => {
    const index: Record<string, RunIndexEntry> = { old: entry('old'), bare: entry('bare') };
    const d = new Discovery(repo, () => {}, { readIndex: () => ({ ...index }), pollMs: 10_000 });
    const summary = (id: string) => {
      const { summaryFile } = new RunPaths(repo, id);
      fs.mkdirSync(path.dirname(summaryFile), { recursive: true });
      fs.writeFileSync(summaryFile, 'It went well.\n');
      return summaryFile;
    };
    expect(d.read()).toBe(false);
    expect(d.readable.has(index.old!)).toBe(false);
    summary('bare'); // nobody asked
    expect(d.read()).toBe(false);
    const file = summary('old');
    expect(d.read()).toBe(true);
    const looks = vi.spyOn(fs, 'readdirSync');
    expect(d.readable.has(index.old!)).toBe(true);
    expect(looks).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(d.read()).toBe(false);
    // What opening it finds is known from then on.
    fs.rmSync(file);
    expect(d.readable.files(index.old!).files).toEqual([]);
    expect([d.readable.has(index.old!), d.read()]).toEqual([false, false]);
    // Another run of that id was not asked about.
    index.old = entry('old', { started_at: '2026-03-01T00:00:00.000Z' });
    summary('old');
    expect([d.read(), d.read()]).toEqual([true, false]);
    d.stop();
  });

  it('a run that is not among the recent ones any more is not looked at again', () => {
    const at = (n: number) => entry(`r${n}`, { started_at: `2026-02-${String(n).padStart(2, '0')}T00:00:00.000Z` });
    const index: Record<string, RunIndexEntry> = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`r${i + 1}`, at(i + 1)]));
    const d = new Discovery(repo, () => {}, { readIndex: () => ({ ...index }), pollMs: 10_000 });
    for (const e of Object.values(index)) d.readable.has(e);
    index.r11 = at(11);
    d.read();
    const { summaryFile } = new RunPaths(repo, 'r1');
    fs.mkdirSync(path.dirname(summaryFile), { recursive: true });
    fs.writeFileSync(summaryFile, 'It went well.\n');
    expect(d.read()).toBe(false);
    const { summaryFile: recent } = new RunPaths(repo, 'r2');
    fs.mkdirSync(path.dirname(recent), { recursive: true });
    fs.writeFileSync(recent, 'It went well.\n');
    expect(d.read()).toBe(true);
    d.stop();
  });

  it('the summary of a run that ended, in the block itself where there is no pane', async () => {
    const { summaryFile } = new RunPaths(repo, 'old');
    fs.mkdirSync(path.dirname(summaryFile), { recursive: true });
    const { t, b, select } = await home({ index: [entry('old'), entry('bare')], view: async () => { throw new Error('no tab'); } });
    await select('recent:bare');
    expect(await b.go('open_selected')).toMatchObject({ status: 'failed', message: 'bare left no summary' });
    fs.writeFileSync(summaryFile, 'It went well.\n');
    await select('recent:old');
    await b.go('open_selected');
    expect(t.viewed).toHaveLength(1);
    expect(b.screen()).toContain('It went well.');
    await b.press('\x1b[27u');
    expect(b.lines()).toContain('  Recent');
  });
});

describe('what Home saves', () => {
  it('is the selection and the filter, each as soon as it is chosen', async () => {
    const file = save('plan');
    const { t, b, select, keys } = await home({ runs: [run('r1', [GATE], { repo })], index: [entry('old')] });
    const before = b.checkpoints();
    await select(`wf:${file}`);
    expect(b.checkpoints()).toBe(before + 1);
    const saved = async () => {
      await t.rex.request({ type: 'block.snapshot', block_id: 'h', dir: t.rex.dir });
      return JSON.parse(fs.readFileSync(path.join(t.rex.dir, 'state.json'), 'utf8'));
    };
    expect(await saved()).toEqual({ selected: `wf:${file}`, filter: false });
    await t.rex.request({ type: 'block.restore', block_id: 'again', flavor: 'home', options: { repo }, dir: t.rex.dir });
    await settle();
    expect((await t.rex.call('again', 'list')).result).toMatchObject({ selected: `wf:${file}`, filter: 'all' });
    // The filter hides it, and so it is no longer selected, whatever is shown later.
    expect(await b.call('toggle_filter')).toEqual({ filter: 'runs' });
    expect(b.checkpoints()).toBe(before + 2);
    expect(await keys()).toEqual(['r1/gate@1', 'run:r1']);
    expect(await saved()).toEqual({ selected: null, filter: true, lost: true });
    await b.call('toggle_filter');
    expect(await b.list()).toMatchObject({ selected: null, filter: 'all' });
  });

  it('shows the keys that work now, and names editing only here', async () => {
    save('plan');
    const { t, b } = await home();
    expect(b.lines().at(-1)).toBe(' enter preview · e edit · f runs · r refresh · ? help');
    t.rex.event('h', 'keys_changed', { keys: [{ key: 'x', action: 'edit_selected' }, { key: '?', action: 'toggle_help' }] });
    await settle();
    expect(b.lines().at(-1)).toBe(' x edit · ? help');
    await b.press('?', [{ method: 'toggle_help' }]);
    expect(b.screen()).toMatch(/x +Edit the Selected Workflow/);
    const n = await t.open('n', 'needs_you');
    expect(n.lines().at(-1)).not.toContain('edit');
  });

  it('changes its colours with the theme', async () => {
    const { b } = await home();
    const dark = JSON.stringify(b.block.p);
    await b.type('\x1b[?997;2n');
    await b.type('\x1b]10;rgb:0000/0000/0000\x1b\\\x1b]11;rgb:ffff/ffff/ffff\x1b\\\x1b[?62c');
    await vi.waitFor(() => expect(JSON.stringify(b.block.p)).not.toBe(dark));
  });
});

describe('the way to a new tab', () => {
  const rexOf = (over: object = {}) => ({ server: 'unix:///tmp/x.sock', jump: vi.fn(), sessionOf: vi.fn(async () => 's1'), listBlocks: vi.fn(async () => [{ block_id: 'h', window_id: 'w1' }]), newWindow: vi.fn(async (_s: string, _o: any) => ({ window_id: 'w2', block_ids: ['b2'] })), newFloating: vi.fn(async (_s: string, _w: string, _b: any) => ({})), ...over });

  it('runs rex-wf in the session of the block, with the environment that it needs', async () => {
    vi.stubEnv('REX_WF_STATE_DIR', '/state');
    const rex = rexOf();
    const r = await new Navigator(rex as never, {} as never, { bin: '/abs/rex-wf', path: '/opt/bin:/bin' }).start('h', { label: 'edit plan', args: ['canvas', '--edit', 'a b.json'], cwd: '/repo' });
    vi.unstubAllEnvs();
    expect(r).toEqual({ status: 'focused', message: 'opened edit plan', block_id: 'b2' });
    const [session, o] = rex.newWindow.mock.calls[0]!;
    expect([session, o.label, o.focus]).toEqual(['s1', 'edit plan', true]);
    const { command, cwd, env } = o.layout.block.options;
    expect(command.slice(3)).toEqual(['/abs/rex-wf', 'canvas', '--edit', 'a b.json']);
    expect(cwd).toBe('/repo');
    expect(env).toMatchObject({ PATH: '/opt/bin:/bin', REX_SERVER: 'unix:///tmp/x.sock', REX_WF_STATE_DIR: '/state' });
    expect(env).not.toHaveProperty('REX_WF_RUN');
  });

  it('opens files over the tab of the block, and says when that tab is gone', async () => {
    const rex = rexOf();
    const nav = new Navigator(rex as never, {} as never, { bin: 'rex-wf' });
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-nav-')));
    const file = path.join(root, 'nodes', 'gate.md');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, 'review');
    await nav.view('h', 'Review file', [file], root);
    expect(rex.newFloating.mock.calls[0]!.slice(0, 2)).toEqual(['s1', 'w1']);
    const { label, argv, cwd } = rex.newFloating.mock.calls[0]![2];
    expect([label, argv.slice(3)]).toEqual(['view Review file', ['sh', cwd, './nodes/gate.md']]);
    // The pager gets a copy, which nothing in the run can change any more, and which goes with it.
    fs.writeFileSync(file, 'changed');
    expect(execFileSync(argv[0], argv.slice(1), { cwd, env: { PATH: process.env.PATH, PAGER: 'cat' }, encoding: 'utf8' })).toBe('review');
    expect(fs.existsSync(cwd)).toBe(false);
    await expect(nav.view('gone', 'x', [file], root)).rejects.toThrow('gone');
    fs.rmSync(root, { recursive: true });
  });
});
