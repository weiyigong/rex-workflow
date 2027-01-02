/** What the Inspector reads from the files of a run: the real ones, only those that are in the run, and no more often than it has to. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Screen } from '../../src/canvas/buffer.ts';
import { palette } from '../../src/canvas/renderer.ts';
import { DecisionDesk } from '../../src/canvas/decisionDesk.ts';
import { FactReader, MAX_FIRST_LINE } from '../../src/canvas/inspectorFacts.ts';
import { StepInspectorModel } from '../../src/canvas/inspectorModel.ts';
import { DecisionModel } from '../../src/canvas/decisionModel.ts';
import { namesOf, stepFile } from '../../src/schema/fileNames.ts';
import { CardPanel, type PanelHost } from '../../src/plugin/cardPanel.ts';
import { NO_FILE, OUTSIDE, checkFile, runRoot } from '../../src/engine/runFiles.ts';
import { statesOf } from '../../src/canvas/graphModel.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';
import type { RunSnapshot } from '../../src/schema/ipc.ts';
import { NOW, type OpenRun, Run, gatedRun, key, openRun, teamRun, templateOf } from './helpers/calm.ts';

let base: string;
let repo: string;
let dir: string;
beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-facts-')));
  repo = path.join(base, 'repo');
  dir = path.join(repo, '.rex-wf', 'runs', 'r1');
  fs.mkdirSync(dir, { recursive: true });
  vi.stubEnv('REX_WF_STATE_DIR', path.join(base, 'state'));
  vi.stubEnv('REX_BLOCK', '');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(base, { recursive: true });
});

const put = (f: string, s: string) => {
  const p = path.join(dir, f);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, s);
  return p;
};
const link = (f: string, to: string) => {
  const p = path.join(dir, f);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.symlinkSync(to, p);
  return p;
};
const PATCH = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1,2 @@\n-a\n+b\n+c\n';
/** The workflow as `createRun` writes it (engine/reconciler.ts, `FrozenWorkflow`). */
const freeze = (workflow: unknown) => put('engine/workflow.json', JSON.stringify({ workflow, agents: { claude: { command: ['claude'] } }, source: '/w.json', source_sha256: 'x', instructions: {}, scripts: {} }));
const started = (o: object = {}) => `${JSON.stringify({ t: 'run_started', input: 'x', params: { what: 'title spec' }, ...o })}\n`;
const at = (run: Run) => Object.assign(run.snap, { repo, holds: [], overrides: [], generation: 1 }) as RunSnapshot;
const open = (run: Run, cols = 140, rows = 40) => { at(run); return openRun(run, cols, rows, { inspector: true }); };
const said = (t: OpenRun) => t.screen().slice(2, -2).map((l) => l.slice(l.lastIndexOf('│') + 1).trim()).join(' ').replace(/\s+/g, ' ');
const page = (run: Run, id: string, facts = new FactReader()) => {
  const snap = at(run);
  const node = run.node(id);
  const decision = node.status === 'waiting on you' ? new DecisionModel(snap, { node_id: id, iter: node.iter }) : null;
  return new StepInspectorModel({ snap, node, state: statesOf(snap, NOW).get(id), now: NOW, decision, facts: facts.of(snap) });
};

describe('the workflow that a run froze', () => {
  const NODES = {
    review_gate: { type: 'gate', show: ['integration_diff', { node: 'script' }, { node: 'script', artifact: 'log' }, { node: 'plan_gate' }, { node: 'report' }, { node: 'coder_1', artifact: 'diff' }, { node: 'coder_2' }] },
    script: { type: 'shell', cmd: 'npm test -- {{params.what}}', cwd: 'integration', subdir: 'app' },
  };
  const run = () => {
    const r = gatedRun();
    r.snap.nodes.push({ id: 'script', type: 'shell', label: 'script', status: 'not reached', iter: 0 });
    return r;
  };

  it('is read from its envelope: the command, filled in, and where it runs', () => {
    freeze({ nodes: Object.entries(NODES).map(([id, n]) => ({ id, ...n })) });
    put('engine/events.jsonl', started());
    const t = open(run());
    t.a.listView = true; // no edge leads to it, so only the list has it
    t.a.select('script');
    t.a.render();
    expect(said(t)).toContain('$ npm test -- title spec');
    expect(said(t)).toContain('integration/app');
  });

  it('is what the schema makes of a real template', () => {
    const wf = WorkflowSchema.parse(templateOf('gated'));
    freeze(wf);
    const facts = new FactReader();
    for (const n of wf.nodes) expect(facts.of(at(gatedRun())).step(n.id)).toMatchObject({ id: n.id, type: n.type });
    expect(page(gatedRun(), 'review_gate', facts).files.find((f) => f.name === 'gate.md')).toEqual({ name: 'gate.md', note: 'not written yet', path: null });
  });

  it('names what a gate is to show as the daemon does: a script by its output or its log, a gate by its feedback', () => {
    freeze({ nodes: Object.entries(NODES).map(([id, n]) => ({ id, ...n })) });
    const files = () => page(run(), 'review_gate').files.map((f) => `${f.name}: ${f.note}`);
    expect(files()).toEqual(['gate.md: not written yet', 'integration.diff: not run yet', 'script · output.md: not run yet', 'shell.log: script  not run yet', 'feedback.md: plan_gate  none', 'report.md: report  not run yet', 'diff.patch: coder_1  none', 'coder_2 · i4 · output.md: none']);
    const r = run();
    Object.assign(r.node('review_gate'), { artifacts: [put('nodes/script/iter-1/output.md', 'x'), put('nodes/plan_gate/iter-1/feedback.md', 'y'), put('integration.diff', PATCH)] });
    const now = page(r, 'review_gate').files;
    expect(now.filter((f) => f.path).map((f) => f.name)).toEqual(['script · output.md', 'feedback.md', 'integration.diff']);
    expect(now.filter((f) => !f.path).map((f) => f.name)).toEqual(['gate.md', 'shell.log', 'report.md', 'diff.patch', 'coder_2 · i4 · output.md']);
  });

  it('tells files of one name apart by whose they are, also those that are refused, gone or not written yet, and under the same names for the viewer', () => {
    const show = ['coder_1', 'coder_2', 'coder_3', 'script', 'script'].map((node) => ({ node, artifact: node === 'script' ? 'output' : 'diff' }));
    freeze({ nodes: [{ id: 'review_gate', type: 'gate', show: [...show, { node: 'plan_gate' }] }] });
    const r = run();
    r.snap.nodes.push({ id: 'coder_3', type: 'agent', label: 'coder_3', status: 'not reached', iter: 0 } as never);
    const [one, two] = [put('nodes/coder_1/iter-4/diff.patch', PATCH), put('nodes/coder_2/iter-4/diff.patch', PATCH)];
    const out = put('nodes/coder_1/iter-4/output.md', 'x'.repeat(2100));
    Object.assign(r.node('review_gate'), { artifacts: [one, two, out, put('nodes/plan_gate/iter-1/feedback.md', 'y')] });
    const told = () => page(r, 'review_gate').files.map((f) => `${f.name}: ${f.note}`);
    expect(told()).toEqual([
      'coder_1 · i4 · diff.patch: +2 −1', 'coder_2 · i4 · diff.patch: +2 −1', 'coder_1 · i4 · output.md: 2.1k', 'feedback.md: plan_gate',
      'gate.md: not written yet', 'coder_3 · diff.patch: not run yet', 'script · output.md: not run yet',
    ]);
    const model = page(r, 'review_gate');
    expect(model.pickOf(null).files).toEqual(model.files.slice(0, 4));
    // Whatever takes the place of one, the name of the other stays.
    fs.rmSync(one);
    fs.rmSync(two);
    link('nodes/coder_2/iter-4/diff.patch', '/etc/hosts');
    expect(told().slice(0, 2)).toEqual(['coder_1 · i4 · diff.patch: not there any more', `coder_2 · i4 · diff.patch: ${OUTSIDE}`]);
  });

  it('goes by the folder where two steps have one label, and never cuts a name in a narrow Inspector', () => {
    freeze({ nodes: [{ id: 'review_gate', type: 'gate', show: [{ node: 'planner', artifact: 'diff' }] }] });
    const r = run();
    const long = 'The coder who writes the whole of the';
    for (const [id, label] of [['coder_1', 'Coder'], ['coder_2', '\x1b[1m Coder\x1b[0m\n'], ['planner', `${long} front`], ['reviewer', `${long} back`]] as const) r.node(id).label = label;
    const files = ['coder_1/iter-4', 'coder_2/iter-4', 'reviewer/iter-4'].map((f) => put(`nodes/${f}/diff.patch`, PATCH));
    Object.assign(r.node('review_gate'), { artifact: put('nodes/review_gate/iter-1/gate.md', ''), artifacts: files });
    const model = page(r, 'review_gate');
    expect(model.files.map((f) => f.name)).toEqual(['gate.md', 'coder_1/iter-4 · diff.patch', 'coder_2/iter-4 · diff.patch', `${long} back · i4 · diff.patch`, `${long} front · diff.patch`]);
    const rows = model.rows(36);
    const text = (ps: { text: string }[] = []) => ps.map((p) => p.text).join('');
    const of = rows.filter((x) => x.id === `see:${files[2]}`);
    expect(of.map((x) => text(x.l)).join(' ').replace(/\s+/g, ' ').trim()).toBe(`${long} back · i4 · diff.patch`);
    expect(of.every((x) => x.l.every((p) => p.text.length <= 36))).toBe(true);
    expect(text(of.at(-1)!.r)).toBe('+2 −1');
    expect(rows.filter((x) => text(x.l).includes('front'))[0]!.id).toBeUndefined();
  });
});

describe('only what is in the run is read', () => {
  it.each([
    ['a link out of it', (f: string) => { fs.writeFileSync(path.join(base, 'secret'), 'SECRET\n'); return link(f, path.join(base, 'secret')); }, OUTSIDE],
    ['a link to a folder', (f: string) => { fs.mkdirSync(path.join(dir, 'sub')); return link(f, path.join(dir, 'sub')); }, NO_FILE],
    ['a folder', (f: string) => { const p = path.join(dir, f); fs.mkdirSync(p, { recursive: true }); return p; }, NO_FILE],
  ])('%s is named, but neither counted, previewed nor opened', async (_n, make, why) => {
    const diff = make('nodes/coder_1/iter-4/diff.patch');
    const root = runRoot({ repo, run_id: 'r1' });
    expect(checkFile(diff, root)).toEqual({ status: 'denied', why });
    const run = gatedRun();
    const output = put('nodes/coder_1/iter-4/output.md', 'fine');
    Object.assign(run.node('coder_1'), { artifact: output, artifacts: [diff] });
    const read = vi.spyOn(fs, 'readFileSync');
    const t = open(run);
    t.a.select('coder_1');
    t.a.render();
    expect(said(t).replace(/\s/g, '')).toContain(`diff.patch${why}`.replace(/\s/g, ''));
    expect(read.mock.calls.filter(([f]) => String(f).includes('secret') || String(f) === diff)).toEqual([]);
    for (const k of ['v', key('esc')] as const) await t.press(k);
    // Neither beside the others, nor when it is asked for by itself, in Rex or without.
    for (const self of ['', 'block:me']) {
      vi.stubEnv('REX_BLOCK', self);
      const floated: any[] = [];
      Object.assign(t.a.rex, { sessionOf: async () => 's', listBlocks: async () => [{ block_id: 'block:me', window_id: 'w' }], newFloating: async (...x: unknown[]) => void floated.push(x) });
      await t.press('v');
      if (self) expect(floated.map((x) => x[2].argv.slice(5))).toEqual([['./nodes/coder_1/iter-4/output.md']]);
      else expect(t.screen().join('\n')).not.toMatch(/SECRET|▸ diff\.patch/);
      await t.press(key('esc'));
      floated.length = 0;
      await t.a.read(t.a.node('coder_1'), `file:${diff}`);
      expect([t.a.mode.kind === 'file', floated]).toEqual([false, []]);
      expect(t.screen().at(-1)).toContain(`diff.patch is ${why}`);
    }
  });

  it('a review file that leads out of it is not shown on the card', () => {
    fs.writeFileSync(path.join(base, 'secret'), 'SECRET\n');
    const run = gatedRun();
    Object.assign(run.node('review_gate'), { artifact: link('nodes/review_gate/iter-1/gate.md', path.join(base, 'secret')) });
    const card = new DecisionDesk(async () => ({ ok: true })).card(at(run), run.node('review_gate'));
    expect(card.model.review).toBeNull();
    const t = open(run);
    expect(t.screen().join('\n')).not.toContain('SECRET');
    expect(t.a.facts.text(run.node('review_gate').artifact)).toBeNull();
  });

  it('a link that stays in it is as good as a file, also where the run itself is behind one', () => {
    const real = put('nodes/coder_1/iter-1/real.md', 'x');
    const inside = link('nodes/coder_1/iter-1/output.md', real);
    fs.symlinkSync(repo, path.join(base, 'alias'));
    const alias = path.join(base, 'alias');
    expect(checkFile(inside, runRoot({ repo: alias, run_id: 'r1' }))).toEqual({ status: 'ok', real });
    expect(checkFile(path.join(alias, path.relative(repo, inside)), runRoot({ repo, run_id: 'r1' }))).toEqual({ status: 'ok', real });
    expect(checkFile(path.join(dir, '..', 'r10', 'x'), runRoot({ repo, run_id: 'r1' }))).toEqual({ status: 'gone' });
    fs.mkdirSync(path.join(dir, '..', 'r10'));
    fs.writeFileSync(path.join(dir, '..', 'r10', 'x'), '');
    expect(checkFile(path.join(dir, '..', 'r10', 'x'), runRoot({ repo, run_id: 'r1' }))).toEqual({ status: 'denied', why: OUTSIDE });
  });

  it('the files of a sample are those in its own folder', () => {
    const f = path.join(repo, 'diff.patch');
    fs.writeFileSync(f, PATCH);
    expect(checkFile(f, runRoot({ repo, run_id: 'demo' }, true)).status).toBe('ok');
    const run = gatedRun();
    expect(new FactReader().of(at(run), true).file(f)).toMatchObject({ lines: { added: 2, removed: 1 } });
    expect(new FactReader().of(at(run), true).file(path.join(base, 'secret'))).toBeNull();
  });
});

describe('a snapshot that does not say which run it is', () => {
  const NAMELESS: [string, object][] = [['no repo', { repo: undefined }], ['an empty repo', { repo: '' }], ['no id', { run_id: undefined }], ['an empty id', { run_id: '' }], ['neither', { repo: undefined, run_id: undefined }]];
  const cases = [false, true].flatMap((set) => NAMELESS.map(([what, over]) => [what, set ? 'with' : 'without', set, over] as const));

  it.each(cases)('%s, %s REX_WF_WORKTREES: no files, not those of another run either, also after a refresh', (_what, _word, set, over) => {
    vi.stubEnv('REX_WF_WORKTREES', set ? path.join(base, 'wt') : undefined);
    // Where the files of a run with an empty id would be.
    const summary = put('../engine/summary.md', 'of no run');
    put('../engine/events.jsonl', started());
    put('../engine/workflow.json', JSON.stringify({ workflow: templateOf('team') }));
    const run = teamRun();
    Object.assign(run.snap, { repo }, over);
    const facts = new FactReader();
    const look = () => {
      facts.begin();
      const f = facts.of(run.snap);
      return [f.summary, f.params, f.step('planner'), f.file(summary)];
    };
    const nothing = [null, {}, undefined, { size: 0, lines: null, denied: OUTSIDE }];
    expect(look()).toEqual(nothing);
    expect(facts.refresh()).toBe(false);
    expect(look()).toEqual(nothing);
    const node = run.node('coder_2');
    const rows = new StepInspectorModel({ snap: run.snap, node, state: statesOf(run.snap, NOW).get(node.id), now: NOW, facts: facts.of(run.snap) }).rows(40);
    expect(rows.flatMap((r) => r.l.map((p) => p.text))).toContain(node.label);
    // The header of a canvas names the run, so there it has an id, if only an empty one.
    if (typeof run.snap.run_id === 'string') expect(openRun(run, 140, 40, { inspector: true }).screen().join('\n')).toContain(node.label);
  });

  it.each([['with', true], ['without', false]])('%s REX_WF_WORKTREES a run that says it has its files, and a sample needs only its folder', (_word, set) => {
    vi.stubEnv('REX_WF_WORKTREES', set ? path.join(base, 'wt') : undefined);
    const summary = put('engine/summary.md', 'of r1');
    put('engine/events.jsonl', started());
    const facts = new FactReader();
    const named = facts.of(at(teamRun()));
    expect([named.summary, named.params]).toEqual([summary, { what: 'title spec' }]);
    for (const run_id of ['demo', '', undefined]) {
      const sample = new FactReader();
      const bare = Object.assign(teamRun().snap, { repo: dir, run_id }) as RunSnapshot;
      expect([sample.of(bare, true).file(summary), sample.refresh()]).toEqual([{ size: 5, lines: null }, false]);
      expect(sample.of(bare, true).file(summary)).toEqual({ size: 5, lines: null });
    }
  });
});

describe('how often it reads', () => {
  const disk = () => ['statSync', 'lstatSync', 'existsSync', 'readFileSync', 'openSync', 'realpathSync'].map((m) => vi.spyOn(fs, m as 'statSync'));
  const calls = (spies: ReturnType<typeof disk>) => spies.reduce((n, s) => n + s.mock.calls.length, 0);
  const full = () => {
    freeze(WorkflowSchema.parse(templateOf('gated')));
    put('engine/events.jsonl', started());
    const run = gatedRun();
    Object.assign(run.node('coder_1'), { artifact: put('nodes/coder_1/iter-4/output.md', 'x'), artifacts: [put('nodes/coder_1/iter-4/diff.patch', PATCH)] });
    Object.assign(run.node('review_gate'), { artifact: put('nodes/review_gate/iter-1/gate.md', '# Gate\n') });
    return open(run);
  };

  it('a frame that shows the same again touches no disk, on any step and with a viewer', async () => {
    const t = full();
    t.a.viewer = { file: path.join(dir, 'nodes/coder_1/iter-4/output.md'), behind: false, refused: null, block: 'b', tick() {} };
    for (const id of ['coder_1', 'review_gate', 'planner']) {
      t.a.select(id);
      t.a.render();
      const spies = disk();
      for (let i = 0; i < 20; i++) t.a.render();
      expect(calls(spies), id).toBe(0);
      vi.restoreAllMocks();
    }
    await t.press('d');
    const spies = disk();
    for (let i = 0; i < 20; i++) t.a.render();
    expect(calls(spies)).toBe(0);
  });

  it('a refresh sees what is new, and says whether there is anything', () => {
    const t = full();
    t.a.select('coder_1');
    t.a.render();
    expect(said(t)).toContain('+2 −1');
    expect(t.a.facts.refresh()).toBe(false);
    put('nodes/coder_1/iter-4/diff.patch', `${PATCH}+d\n`);
    t.a.render();
    expect(said(t)).toContain('+2 −1');
    expect(t.a.facts.refresh()).toBe(true);
    t.a.render();
    expect(said(t)).toContain('+3 −1');
  });

  it('files of an earlier iteration are forgotten', () => {
    const facts = new FactReader();
    const run = gatedRun();
    let most = 0;
    for (let i = 1; i <= 50; i++) {
      Object.assign(run.node('coder_1'), { iter: i, artifact: put(`nodes/coder_1/iter-${i}/output.md`, 'x') });
      facts.begin();
      page(run, 'coder_1', facts).rows(36);
      facts.refresh();
      most = Math.max(most, facts.size);
    }
    expect(most).toBeLessThan(8);
  });

  it('the parameters are found behind a very long input, once', () => {
    put('engine/events.jsonl', started({ input: 'é'.repeat(700 * 1024) }) + '{"t":"x"}\n');
    const facts = new FactReader();
    expect(facts.of(at(gatedRun())).params).toEqual({ what: 'title spec' });
    const opened = vi.spyOn(fs, 'openSync');
    for (let i = 0; i < 5; i++) {
      fs.appendFileSync(path.join(dir, 'engine/events.jsonl'), '{"t":"y"}\n');
      facts.refresh();
      facts.of(at(gatedRun()));
    }
    expect(opened).not.toHaveBeenCalled();
  });

  it.each([['is larger than any input', () => 'x'.repeat(MAX_FIRST_LINE + 10), 1], ['is no event', () => '{"broken\n', 1], ['has no end yet', () => '{"t":"run_started"', 2]])('a first line that %s is not read again for nothing', (_n, line, reads) => {
    put('engine/events.jsonl', line());
    const opened = vi.spyOn(fs, 'openSync');
    const facts = new FactReader();
    for (let i = 0; i < 5; i++) {
      facts.of(at(gatedRun()));
      facts.refresh();
    }
    expect(facts.of(at(gatedRun())).params).toEqual({});
    expect(opened).toHaveBeenCalledTimes(1);
    fs.appendFileSync(path.join(dir, 'engine/events.jsonl'), ',"params":{"what":"late"}}\n');
    facts.refresh();
    expect(opened).toHaveBeenCalledTimes(reads);
    expect(facts.of(at(gatedRun())).params).toEqual(reads === 2 ? { what: 'late' } : {});
  });

  it('a gate that waits is drawn again only with the next minute; the list, and a step at work, go by the second', () => {
    const t = open(gatedRun());
    t.a.select('review_gate');
    t.a.render(); // it waits for 65 s
    const due = () => t.a.ticking() || t.a.minuteOf(Date.now()) !== t.a.minute;
    for (const s of [1, 20, 54]) {
      vi.setSystemTime(NOW + s * 1000);
      expect(due(), `${s} s`).toBe(false);
    }
    vi.setSystemTime(NOW + 55_000);
    expect(due()).toBe(true);
    t.a.render();
    expect([said(t).includes('waiting 2m'), due()]).toEqual([true, false]);
    t.a.setListView(true);
    expect(t.a.ticking()).toBe(true);
    expect(open(teamRun()).a.ticking()).toBe(true);
  });

  it('while nothing is at work its files are looked at every five seconds, and not at all without the Inspector', () => {
    const t = full();
    const refresh = vi.spyOn(t.a.facts, 'refresh');
    t.a.lookAgain();
    refresh.mockClear();
    for (let s = 1; s <= 20; s++) {
      vi.setSystemTime(Date.now() + 1000);
      t.a.lookAgain();
    }
    expect(refresh).toHaveBeenCalledTimes(4);
    t.a.toggleInspector();
    refresh.mockClear();
    vi.setSystemTime(Date.now() + 60_000);
    expect(t.a.lookAgain()).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('opens no integration diff that the daemon withholds, though there is one on the disk', async () => {
    const r = gatedRun();
    const diff = put('integration.diff', PATCH);
    Object.assign(r.node('review_gate'), { artifact: put('nodes/review_gate/iter-1/gate.md', 'x'), artifacts: [], refused_artifacts: [{ file: diff, why: 'unavailable', at: 1 }] });
    expect(page(r, 'review_gate').files.find((f) => f.name === 'integration.diff')).toEqual({ name: 'integration.diff', note: 'unavailable', path: null });
    const t = open(r);
    t.a.select('review_gate');
    expect(await t.a.openFile(diff)).toMatchObject({ status: 'refused', message: expect.stringContaining('unavailable') });

    // Nor does the card of a block, where it is all there is to read.
    Object.assign(r.node('review_gate'), { artifact: null });
    r.snap.edges = [];
    const snap = at(r);
    const view = vi.fn(async () => {});
    const panel = new CardPanel({ feed: { pin: () => () => {} }, submit: vi.fn(), view, now: () => Date.now(), changed() {}, say() {} } as unknown as PanelHost);
    panel.show({ key: 'k', run: snap, node: snap.nodes.find((x) => x.id === 'review_gate')! } as never, false);
    const scr = new Screen(100, 30);
    panel.draw(scr, palette(true));
    vi.setSystemTime(Date.now() + 5000); // it takes no key that was meant for what was there before
    panel.onKey({ kind: 'char', ch: 'v', ctrl: false, alt: false });
    panel.draw(scr, palette(true));
    expect(scr.dump()).toContain('integration.diff is unavailable');
    expect(view).not.toHaveBeenCalled();
  });

  it.each(['a new viewer', 'a viewer that is open', 'a pager', 'the canvas'])('opens no integration diff that is withheld while Rex makes room for it: %s', async (how) => {
    const r = gatedRun();
    const diff = put('integration.diff', PATCH);
    const md = put('nodes/review_gate/iter-1/gate.md', 'x');
    const shown = { artifact: md, artifacts: [md, diff], refused_artifacts: undefined };
    Object.assign(r.node('review_gate'), shown);
    const t = open(r);
    t.a.select('review_gate');
    /** The daemon says so just then. */
    const withhold = () => {
      Object.assign(r.node('review_gate'), { artifacts: [md], refused_artifacts: [{ file: diff, why: 'unavailable', at: 1 }] });
      at(r);
      t.update(r);
    };
    let late = withhold;
    const opened: string[][] = [];
    const closed: string[] = [];
    Object.defineProperty(t.a, 'self', { value: 'block:me' });
    t.a.live = true;
    t.a.rex = {
      openBlocks: async () => new Set(), offers: async () => how.includes('viewer'),
      newFileViewer: async () => { if (how === 'a new viewer') late(); return 'block:v'; },
      viewerOpen: async (_: string, items: { path: string }[], i: number) => {
        if (how === 'a viewer that is open') late();
        opened.push([items[i]!.path, ...items.map((x) => x.path)]);
        return { status: 'ok' };
      },
      closeBlock: async (id: string) => void closed.push(id),
      sessionOf: async () => { late(); if (how === 'the canvas') throw new Error('no tab'); return 's'; },
      listBlocks: async () => [{ block_id: 'block:me', window_id: 'w' }],
      newFloating: async (_s: string, _w: string, spec: { argv: string[] }) => void opened.push(spec.argv),
    };
    expect(await t.a.openFile(diff)).toEqual({ status: 'refused', message: expect.stringMatching(/integration\.diff .*unavailable$/) });
    // One that Rex had opened by then is closed again.
    if (how === 'a viewer that is open') expect(closed).toEqual(['block:v']);
    else expect(opened).toEqual([]);
    expect(t.a.mode.kind).not.toBe('file');

    // Another file of the gate is opened, without the one that is withheld.
    opened.length = 0;
    Object.assign(r.node('review_gate'), shown);
    t.update(r);
    late = withhold;
    expect(await t.a.openFile(md)).toMatchObject({ status: 'shown' });
    expect(opened).toHaveLength(how === 'a viewer that is open' ? 2 : how === 'the canvas' ? 0 : 1);
    expect(JSON.stringify(opened.slice(-1))).not.toContain('integration.diff');
    if (how === 'the canvas') expect(t.screen().join('\n')).not.toContain('▸ integration.diff');
  });

  it('goes by the folder also where that is what another step is called', () => {
    const three = [['left', 'Coder'], ['right', '\x1b[1mCoder\x1b[0m'], ['third', 'left/iter-1']] as const;
    expect(namesOf(three.map(([id, label]) => stepFile(id, label, 1, 'diff.patch')))).toEqual(['left/iter-1 · diff.patch', 'right/iter-1 · diff.patch', 'third/iter-1 · diff.patch']);
    // One that only looks like the name of a step that needs no folder keeps its own.
    expect(namesOf(([['left', 'Coder'], ['right', 'right/iter-1']] as const).map(([id, label]) => stepFile(id, label, 1, 'diff.patch')))).toEqual(['Coder · diff.patch', 'right/iter-1 · diff.patch']);

    const r = gatedRun();
    for (const [id, label] of [['coder_1', 'Coder'], ['coder_2', '\x1b[1mCoder\x1b[0m'], ['reviewer', 'coder_1/iter-1']] as const) r.node(id).label = label;
    const files = ['coder_1/iter-1', 'coder_2/iter-1', 'reviewer/iter-1'].map((f) => put(`nodes/${f}/diff.patch`, PATCH));
    Object.assign(r.node('review_gate'), { artifact: put('nodes/review_gate/iter-1/gate.md', ''), artifacts: files });
    const model = page(r, 'review_gate');
    const names = ['coder_1', 'coder_2', 'reviewer'].map((id) => `${id}/iter-1 · diff.patch`);
    expect(model.files.map((f) => f.name).slice(1, 4)).toEqual(names);
    expect(model.pickOf(null).files.map((f) => f.name).slice(1, 4)).toEqual(names);
  });
});
