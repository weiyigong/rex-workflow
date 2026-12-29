/** Everything that shows files of a run outside the canvas: only what really is in the folder of the run is read, and what is not says so. */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Screen } from '../../src/canvas/buffer.ts';
import { DecisionModel } from '../../src/canvas/decisionModel.ts';
import { FileView } from '../../src/canvas/fileView.ts';
import { runFiles } from '../../src/canvas/homeData.ts';
import { FactReader } from '../../src/canvas/inspectorFacts.ts';
import { isWritten } from '../../src/canvas/inspectorModel.ts';
import { palette } from '../../src/canvas/renderer.ts';
import { GONE, NO_FILE, OUTSIDE, PAGER_COPY_SH, copyForPager, readChecked } from '../../src/engine/runFiles.ts';
import { runPathsOf } from '../../src/engine/runsIndex.ts';
import { Navigator } from '../../src/plugin/navigator.ts';
import type { NodeView, RunSnapshot } from '../../src/schema/ipc.ts';
import { GATE, RUN, decision, node } from './helpers/decision.ts';
import { events, newRun, pending, until } from './helpers/engine.ts';
import { settle, setupBlocks } from './helpers/plugin.ts';

const SECRET = 'TOP-SECRET-7f3a';
let tmp = '';
let repo = '';
let root = '';
let secret = '';
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-contain-')));
  vi.stubEnv('REX_WF_STATE_DIR', path.join(tmp, 'state'));
  repo = path.join(tmp, 'repo');
  root = path.join(repo, '.rex-wf', 'runs', 'r1');
  secret = path.join(tmp, 'secret.txt');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(secret, SECRET);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const at = (f: string) => {
  const p = path.join(root, f);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  return p;
};
/** What a step can leave in the place of a file, and what is then said of it. */
const TRAPS: [string, (p: string) => void, string][] = [
  ['nothing', () => {}, GONE],
  ['a link out of the run', (p) => fs.symlinkSync(secret, p), OUTSIDE],
  ['a link to a link out of the run', (p) => (fs.symlinkSync(secret, `${p}.2`), fs.symlinkSync(`${p}.2`, p)), OUTSIDE],
  ['a folder', (p) => void fs.mkdirSync(p), NO_FILE],
  ['a FIFO, which would never end', (p) => void execFileSync('mkfifo', [p]), NO_FILE],
];
const shown = (v: FileView) => {
  const s = new Screen(120, 40);
  v.draw(s, palette(true));
  return s.dump();
};

describe.each(TRAPS)('%s', (_what, trap, why) => {
  it('is not read, and that is said instead', () => {
    const file = at('nodes/a/iter-1/output.md');
    trap(file);
    expect(() => readChecked(file, root, () => 'read')).toThrow(why);
    const text = shown(new FileView('Output', [file], root));
    expect(text).toContain('▸ output.md');
    expect(text).toContain(why);
    expect(text).not.toContain(SECRET);
  });

  it('is told in the pager among the others, and is no reason to open another file', () => {
    const [file, good] = [at('nodes/a/iter-1/output.md'), at('nodes/b/iter-1/output.md')];
    trap(file);
    fs.writeFileSync(good, 'fine');
    const copy = copyForPager([file, good], root);
    try {
      const texts = copy.names.map((n) => fs.readFileSync(path.join(copy.dir, n), 'utf8'));
      expect(texts).toEqual([expect.stringContaining(why), 'fine']);
      expect(texts[0]).toContain('rex-wf did not open this file');
      expect(texts.join()).not.toContain(SECRET);
    } finally {
      fs.rmSync(copy.dir, { recursive: true });
    }
    expect(() => copyForPager([file], root)).toThrow(why);
  });

  it('is not among the reports of a finished run in Home, or is said to be refused there', () => {
    const p = runPathsOf(repo, 'r1');
    fs.mkdirSync(path.join(p.nodesDir, 'report', 'iter-1'), { recursive: true });
    fs.mkdirSync(path.dirname(p.summaryFile), { recursive: true });
    fs.writeFileSync(p.summaryFile, 'the summary');
    trap(path.join(p.nodesDir, 'report', 'iter-1', 'report.md'));
    const r = runFiles({ run_id: 'r1', repo, workflow: 'w', status: 'ended', started_at: '2026-01-01T00:00:00.000Z' });
    expect(r.root).toBe(root);
    const text = shown(new FileView('Reports', r.files, r.root));
    expect(text).toContain('the summary');
    expect(text).not.toContain(SECRET);
    expect(text.includes(why)).toBe(why !== GONE);
  });

  it('is not read for the Inspector', () => {
    const file = at('nodes/coder/iter-2/output.md');
    trap(file);
    const snap = { ...decision(), repo } as RunSnapshot;
    const coder = snap.nodes.find((n) => n.id === 'coder')!;
    Object.assign(coder, { artifact: file, artifacts: [] });
    const facts = new FactReader();
    expect(JSON.stringify([facts.text(file), facts.of(snap)])).not.toContain(SECRET);
  });
});

describe('a file that is swapped for a link', () => {
  it('after it was listed is refused when it is opened, by every one that opens it', () => {
    const file = at('nodes/a/iter-1/output.md');
    fs.writeFileSync(file, 'fine');
    expect(readChecked(file, root, (fd) => fs.readFileSync(fd, 'utf8'))).toBe('fine');
    fs.rmSync(file);
    fs.symlinkSync(secret, file);
    expect(shown(new FileView('Output', [file], root))).toContain(OUTSIDE);
    expect(() => copyForPager([file], root)).toThrow(OUTSIDE);
  });

  it('after it was opened makes no difference: what was checked is what is read', () => {
    const file = at('nodes/a/iter-1/output.md');
    fs.writeFileSync(file, 'fine');
    expect(readChecked(file, root, (fd) => (fs.rmSync(file), fs.symlinkSync(secret, file), fs.readFileSync(fd, 'utf8')))).toBe('fine');
  });

  it('or its folder is, between the check and the opening', () => {
    const file = at('nodes/a/iter-1/output.md');
    fs.writeFileSync(file, 'fine');
    fs.mkdirSync(path.join(tmp, 'evil'));
    fs.writeFileSync(path.join(tmp, 'evil', 'output.md'), SECRET);
    const open = fs.openSync;
    const spy = vi.spyOn(fs, 'openSync').mockImplementation(((f: string, ...rest: never[]) => {
      if (f === file) {
        fs.renameSync(path.dirname(file), path.join(tmp, 'was'));
        fs.symlinkSync(path.join(tmp, 'evil'), path.dirname(file));
      }
      return (open as Function)(f, ...rest);
    }) as never);
    try {
      expect(() => readChecked(file, root, (fd) => fs.readFileSync(fd, 'utf8'))).toThrow();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('the pager', () => {
  it('gets private copies, which cannot be swapped and are gone afterwards', () => {
    const file = at('nodes/a/iter-1/output.md');
    fs.writeFileSync(file, 'fine');
    const copy = copyForPager([file], root);
    const mode = (p: string) => fs.statSync(p).mode & 0o777;
    expect([mode(copy.dir), mode(path.join(copy.dir, copy.names[0]!))]).toEqual([0o700, 0o600]);
    fs.rmSync(file);
    fs.symlinkSync(secret, file);
    expect(execFileSync('/bin/sh', ['-c', PAGER_COPY_SH, 'sh', copy.dir, ...copy.names], { cwd: copy.dir, env: { ...process.env, PAGER: 'cat' }, encoding: 'utf8' })).toBe('fine');
    expect(fs.existsSync(copy.dir)).toBe(false);
  });

  it('of a block is never given a path of the run, and no pane is opened for a file that is refused', async () => {
    const file = at('nodes/a/iter-1/output.md');
    const panes: { argv: string[]; cwd: string }[] = [];
    const rex = new Proxy({}, { get: (_, k) => async (...a: any[]) => {
      const spec = a.flat(3).find((x) => x && typeof x === 'object' && JSON.stringify(x).includes('/bin/sh'));
      if (spec) panes.push(JSON.parse(JSON.stringify(spec)));
      return k === 'sessionOf' ? 's' : k === 'listBlocks' ? [{ block_id: 'b', window_id: 'w' }] : {};
    } });
    const nav = new Navigator(rex as never, {} as never, { bin: '/bin/rex-wf' });
    fs.symlinkSync(secret, file);
    await expect(nav.view('b', 'Output', [file], root)).rejects.toThrow(OUTSIDE);
    expect(panes).toEqual([]);
    fs.rmSync(file);
    fs.writeFileSync(file, 'fine');
    await nav.view('b', 'Output', [file], root);
    expect(panes).toHaveLength(1);
    const text = JSON.stringify(panes);
    expect(text).not.toContain(root);
    fs.rmSync(/[^"' ]*rexwf-view-\w+/.exec(text)![0], { recursive: true });
  });
});

describe('a card and a list of the plugin', () => {
  const KEYS = [{ method: 'decide_selected', default: true }];
  const open = async (artifact: string, view?: () => Promise<void>) => {
    const run = { ...decision({ gate: { artifact, artifacts: [artifact] } }), started_at: '2026-01-01T00:00:00.000Z', repo } as RunSnapshot;
    const t = await setupBlocks([run], view ? { view } : {});
    return { t, b: await t.open('b', 'needs_you', {}, 110, 40) };
  };

  it.each(TRAPS.slice(1))('show nothing of %s, say why, and offer no other file for it', async (_what, trap, why) => {
    const file = at('nodes/land_gate/iter-1/gate.md');
    trap(file);
    const { t, b } = await open(file);
    await b.press('d', KEYS);
    expect(b.screen()).toContain('Your decision');
    expect(b.screen()).not.toContain(SECRET);
    await b.press('v');
    await settle();
    expect(b.screen()).toContain(why.split(':')[0]);
    expect(t.viewed).toEqual([]);
  });

  it('look again right before a file is shown in the block', async () => {
    const file = at('nodes/land_gate/iter-1/gate.md');
    fs.writeFileSync(file, 'fine');
    const { b } = await open(file, async () => {
      fs.rmSync(file);
      fs.symlinkSync(secret, file);
      throw new Error('no such tab');
    });
    await b.press('d', KEYS);
    await b.press('v');
    await settle();
    expect(b.screen()).not.toContain(SECRET);
    expect(b.screen()).toContain(OUTSIDE.split(':')[0]);
  });
});

describe('a run', () => {
  const wf = {
    version: 1, name: 'own',
    nodes: [{ id: 'start', type: 'start' }, { id: 'gate', type: 'gate', choices: [{ id: 'yes', label: 'Yes' }] }, { id: 'done', type: 'end' }],
    edges: [{ from: 'start.out', to: 'gate' }, { from: 'gate.yes', to: 'done' }],
  };

  it('is private to its user, whatever the umask is', async () => {
    const was = process.umask(0);
    try {
      const { host } = await newRun(path.join(tmp, 'own'), 'own-1', wf);
      const mode = (p: string) => fs.statSync(p).mode & 0o777;
      expect([mode(host.paths.runDir), mode(host.paths.eventsFile)]).toEqual([0o700, 0o600]);
      expect(events(host).length).toBeGreaterThan(0);
      host.dispose();
    } finally {
      process.umask(was);
    }
  });

  it('names no file as one to open that leads out of it', async () => {
    const { host } = await newRun(path.join(tmp, 'own'), 'own-2', wf);
    await until(host, 'the gate', () => pending(host, 'gate'));
    const file = path.join(host.paths.iterDir('gate', 1), 'gate.md');
    const view = () => host.snapshot().nodes.find((n) => n.id === 'gate')!;
    expect(view()).toMatchObject({ artifact: file });
    fs.rmSync(file);
    fs.symlinkSync(secret, file);
    expect(view()).toMatchObject({ artifact: null, refused_artifacts: [{ file, why: OUTSIDE }] });
    expect(view().artifacts).not.toContain(file);
    host.dispose();
  });

  it('keeps the place of a file that is refused: first in a decision, and still written where a step is at work', () => {
    const [file, other] = [GATE.artifact!, `${RUN}/integration.diff`];
    const refused = { artifact: null, artifacts: [other], refused_artifacts: [{ file, why: OUTSIDE }] };
    const target = { node_id: GATE.id, iter: 1 };
    const order = (m: DecisionModel) => m.evidence.map((x) => x.file).filter((f) => f === file || f === other);
    const was = new DecisionModel(decision({ gate: { artifacts: [file, other] } }), target);
    expect(order(was)).toEqual([file, other]);
    was.observe(decision({ gate: refused }));
    expect(order(was)).toEqual([file, other]);
    expect(order(new DecisionModel(decision({ gate: refused }), target))).toEqual([file, other]);

    const log = `${RUN}/nodes/test/iter-1/shell.log`;
    const at = (over: Partial<NodeView>): RunSnapshot => ({ ...decision({ nodes: [node('test', { type: 'shell', status: 'working', finished_at: null, ...over })] }), state: 'running' });
    expect([{ artifact: log }, { refused_artifacts: [{ file: log, why: OUTSIDE }] }, {}].map((x) => isWritten(at(x), log))).toEqual([true, true, false]);
  });
});
