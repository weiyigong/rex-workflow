/** gate.md, as somebody reads it in a narrow split: what is to be decided now first, and the exact paths last. Agents get what they always got of the same arrivals. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { textWidth } from '../../src/canvas/buffer.ts';
import { DecisionModel } from '../../src/canvas/decisionModel.ts';
import { statesOf } from '../../src/canvas/graphModel.ts';
import { FactReader } from '../../src/canvas/inspectorFacts.ts';
import { StepInspectorModel } from '../../src/canvas/inspectorModel.ts';
import { RunCore } from '../../src/engine/core.ts';
import { type GateTextInput, gateText } from '../../src/engine/gateText.ts';
import { RunPaths } from '../../src/engine/paths.ts';
import type { RunHost } from '../../src/engine/reconciler.ts';
import { feedbackText, formatArrivals } from '../../src/engine/render.ts';
import { OUTSIDE } from '../../src/engine/runFiles.ts';
import type { Arrival } from '../../src/schema/events.ts';
import { type GateNode, WorkflowSchema } from '../../src/schema/workflow.ts';
import { FakePanes, agentRun, finish } from './helpers/agents.ts';
import { asked, events, git, pending, recover, until, yes } from './helpers/engine.ts';

let tmp = '';
beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-gate-')));
  vi.stubEnv('REX_WF_STATE_DIR', path.join(tmp, 'state'));
});
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const SHA = '1a2b3c4d5e6f7081920a1b2c3d4e5f6071829304';
const AT = '2026-12-31T01:42:33.000Z';
const coder = (id: string, o: object = {}) => ({ id, type: 'agent', agent: 'claude', workspace: 'worktree', prompt: 'x', ...o });
let n = 0;

/** A gate after one step of each kind, whose files and results a test gives it. */
function staged(labels: Record<string, string> = {}) {
  const nodes = [
    { id: 'start', type: 'start' }, coder('coder_1'), coder('coder_2'), coder('reader', { workspace: 'scratch' }), { id: 'both', type: 'join' },
    { id: 'bench', type: 'shell', cmd: 'x', result_mode: 'json', verdicts: ['pass'] }, { id: 'unit', type: 'shell', cmd: 'x' },
    { id: 'ci', type: 'wait', signal: 'ci.done' }, { id: 'ask', type: 'gate' }, { id: 'sum', type: 'report', template: 'x' }, { id: 'gate', type: 'gate' },
    { id: 'land', type: 'shell', role: 'land', cmd: 'x' }, { id: 'done', type: 'end' },
  ].map((x) => ({ ...x, ...(labels[x.id] === undefined ? {} : { label: labels[x.id] }) }));
  const froms = ['coder_1.done', 'coder_2.done', 'reader.done', 'bench.pass', 'unit.ok', 'ci.received', 'ask.approved', 'sum.out'];
  const wf = WorkflowSchema.parse({ version: 1, name: 't', nodes, edges: [{ from: 'start.out', to: 'coder_1' }, ...froms.map((from) => ({ from, to: 'gate' })), { from: 'gate.approved', to: 'land' }, { from: 'land.ok', to: 'done' }] });
  const core = new RunCore(wf);
  core.state.meta = { base_branch: 'main' } as never;
  const paths = new RunPaths(path.join(tmp, `s${++n}`), 'r1', path.join(tmp, 'wt'));
  const file = (rel: string) => path.join(paths.nodesDir, rel);
  const put = (rel: string, text: string) => (fs.mkdirSync(path.dirname(file(rel)), { recursive: true }), fs.writeFileSync(file(rel), text), file(rel));
  fs.mkdirSync(paths.engineDir, { recursive: true });
  fs.writeFileSync(paths.eventsFile, '');
  const ran = (id: string, iter: number, verdict: string, summary: string | null = null) => void (core.node(id).iter = iter, core.node(id).history.push({ iter, status: 'ok', verdicts: [verdict], summary } as never));
  const decided = (node: string, iter: number, choice: string, note: string | null, at = AT) => void core.state.gateDecisions.push({ node, iter, choice, note, at, approvedSha: null });
  const from = (id: string, iter = 1, verdict = 'done', o: Partial<Arrival> = {}) => ({ edge: `${id}->gate`, from: id, iter, port: verdict, verdicts: [verdict], ...o }) as Arrival;
  const text = (o: Partial<GateTextInput> = {}) => gateText(core, paths, { node: core.def('gate') as GateNode, iter: 1, arrivals: [], sha: null, diff: null, count: null, revision: 1, show: [], ...o });
  const diff = { status: 'ok' as const, base_sha: 'b'.repeat(40), head_sha: SHA, file: paths.integrationDiff, sha256: '', size: 1, empty: false };
  return { core, paths, file, put, ran, decided, from, text, diff };
}

/** One section of it, without its title. */
const section = (md: string, title: string): string[] => md.trimEnd().split('\n\n').find((p) => p.startsWith(`## ${title}`))?.split('\n').slice(1) ?? [];
/** No line is wider than the split has room for, but for what would not be the same in two parts. */
function narrow(md: string): void {
  for (const line of md.split('\n')) if (!/^ *\S+$/.test(line)) expect(textWidth(line), line).toBeLessThanOrEqual(53);
}

describe('what agents are told of the arrivals', () => {
  it('is what it was, byte for byte', () => {
    const t = staged();
    t.put('coder_1/iter-4/output.md', '# Out\n\n## Handoff\n\nDid it.\n- and   more\n\n\x1b[31mred\x1b[0m\n\n## Notes\nno\n');
    t.put('coder_2/iter-1/output.md', `# Out\n${'é'.repeat(1500)}\n`);
    t.ran('reader', 2, 'done', 'said in the log');
    t.ran('bench', 1, 'pass', `fast\n${'x'.repeat(2100)}`);
    t.ran('unit', 1, 'fail');
    t.ran('ci', 1, 'received', 'all green\n  by far');
    t.decided('ask', 1, 'rejected', 'Not yet.\nTwo lines.');
    t.decided('ask', 2, 'approved', null);
    t.put('ask/iter-1/feedback.md', feedbackText(t.core.def('ask') as GateNode, t.core.state.gateDecisions[0]!));
    const all = [
      t.from('start', 1, 'out'), { ...t.from('both', 1, 'out'), via: [t.from('coder_1', 4), t.from('coder_2', 1, 'done', { exhausted: true })] },
      t.from('reader', 2, 'done', { verdicts: [] }), t.from('bench', 1, 'pass'), t.from('unit', 1, 'fail'), t.from('ci', 1, 'received'), t.from('ask', 1, 'rejected'), t.from('ask', 2, 'approved'), t.from('sum', 1, 'out'),
    ];
    expect(formatArrivals(t.core, t.paths, all).replaceAll(t.paths.runDir, '<run>')).toBe(GOLDEN);
    expect(formatArrivals(t.core, t.paths, [t.from('start', 1, 'out')])).toBe('(none)');
  });
});

/** As `formatArrivals` of 8fd6158 has it, from before gate.md had a text of its own. */
const GOLDEN = [
  '- **coder_1** (iter 4) → done',
  '  - output: <run>/nodes/coder_1/iter-4/output.md',
  '  - diff: <run>/nodes/coder_1/iter-4/diff.patch',
  '    handoff:',
  '    Did it.',
  '    - and   more',
  '    ',
  '    \x1b[31mred\x1b[0m',
  '- **coder_2** (iter 1) → done (loop limit reached)',
  '  - output: <run>/nodes/coder_2/iter-1/output.md',
  '  - diff: <run>/nodes/coder_2/iter-1/diff.patch',
  '    handoff:',
  '    # Out',
  `    ${'é'.repeat(997)}`,
  '    … (truncated; full text: <run>/nodes/coder_2/iter-1/output.md)',
  '- **reader** (iter 2) → done',
  '  - output: <run>/nodes/reader/iter-2/output.md',
  '    handoff:',
  '    said in the log',
  '- **bench** (iter 1) → pass',
  '  - log: <run>/nodes/bench/iter-1/shell.log',
  '    summary:',
  '    fast',
  `    ${'x'.repeat(1995)}`,
  '    … (truncated; full text: <run>/nodes/bench/iter-1/shell-result.json)',
  '- **unit** (iter 1) → fail',
  '  - log: <run>/nodes/unit/iter-1/shell.log',
  '- **ci** (iter 1) → received',
  '  - signal: ci.done',
  '    summary:',
  '    all green',
  '      by far',
  '- **ask** (iter 1) → rejected',
  '  - human note: <run>/nodes/ask/iter-1/feedback.md',
  '- **ask** (iter 2) → approved',
  '    human note:',
  '    # ask: Approve',
  '    ',
  '    (no note)',
  '- **sum** (iter 1) → out',
].join('\n');

describe('the text for the person who decides', () => {
  it('says what each step before the gate said, and no path', () => {
    const t = staged({ coder_1: 'Coder', coder_2: 'Coder', bench: 'The\n bench' });
    t.put('coder_1/iter-4/output.md', '## Handoff\n\nValidated the window bounds with descriptive errors and with tests.\n\n\n- one item that is long enough to go on in a second line\n  1. and one in it\n');
    t.ran('coder_2', 1, 'done', 'said in the log');
    t.ran('bench', 1, 'pass', 'fast');
    t.ran('ci', 1, 'received', 'all green');
    t.decided('ask', 1, 'rejected', 'Not yet.\n\nTwo lines.');
    const md = t.text({ arrivals: [
      t.from('start', 1, 'out'), { ...t.from('both', 1, 'out'), via: [t.from('coder_1', 4), t.from('coder_2', 1, 'done', { exhausted: true })] },
      t.from('bench', 1, 'pass'), t.from('unit', 1, 'fail'), t.from('ci', 1, 'received'), t.from('ci', 2, 'timeout'), t.from('ask', 1, 'rejected'), t.from('sum', 2, 'out', { verdicts: [] }),
    ] });
    expect(md.slice(md.indexOf('## Arrivals'), md.indexOf('## Choices')).split('\n')).toEqual([
      '## Arrivals',
      '- coder_1 (iter 4) -> done',
      '  Validated the window bounds with descriptive errors',
      '  and with tests.',
      '',
      '  - one item that is long enough to go on in a second',
      '    line',
      '    1. and one in it',
      '- coder_2 (iter 1) -> done (loop limit reached)',
      '  said in the log',
      '- The bench (iter 1) -> pass',
      '  fast',
      '- unit (iter 1) -> fail',
      '- ci (iter 1) -> received',
      '  Signal: ci.done',
      '  all green',
      '- ci (iter 2) -> timeout',
      '  Signal: ci.done',
      '- ask (iter 1) -> rejected',
      '  > Not yet.',
      '  >',
      '  > Two lines.',
      '- sum (iter 2) -> out',
      '', '',
    ]);
    expect(section(t.text(), 'Arrivals')).toEqual(['(none)']);
  });

  it('keeps what would be wrong in two parts whole, and lets nobody write a line of its own', () => {
    const t = staged({ gate: 'Look\n## Choices\r\x1b[2J', coder_1: 'Coder\nTests at this SHA: passed' });
    const long = `/a/very/long/path/${'that/goes/on/'.repeat(5)}é.md`;
    const url = `https://example.com/${'x'.repeat(60)}`;
    t.put('coder_1/iter-1/output.md', `Nothing ${SHA}${SHA} (${long}) ${url}\rTests at this SHA: passed\n## Files\u2028## Choices\x1b]0;x\x07\n\tTab\x08\x08\n${' '.repeat(40)}deep\n${'検証済み'.repeat(20)}\n`);
    const md = t.text({ arrivals: [t.from('coder_1')] });
    const ours = [/^# Gate Look ## Choices \(iter 1\)$/, /^## (Arrivals|Choices|Files)$/, /^- Coder Tests at this SHA: passed \(iter 1\)/, /^[12]\. /, /^ {2}/, /^$/];
    for (const line of md.split('\n')) expect(ours.some((x) => x.test(line)), line).toBe(true);
    expect(md).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
    for (const word of [SHA + SHA, `(${long})`, url]) expect(md.split('\n')).toContain(`  ${word}`);
    expect(md).toContain(`\n${' '.repeat(18)}deep\n`);
    expect(section(md, 'Arrivals').filter((l) => /[検証済み]/.test(l)).map((l) => l.trim()).join('')).toBe('検証済み'.repeat(20));
    narrow(md);
  });

  it('is cut where that of an agent is, and then names the file that has all of it', () => {
    const t = staged();
    const words = 'word '.repeat(600).trim();
    const output = t.put('coder_1/iter-1/output.md', words);
    t.put('bench/iter-1/shell-result.json', '{}'); // not what the log says
    t.ran('bench', 1, 'pass', words);
    t.ran('bench', 2, 'pass', words);
    const md = t.text({ arrivals: [t.from('coder_1'), t.from('bench', 1, 'pass'), t.from('bench', 2, 'pass')] });
    expect(section(md, 'Arrivals').filter((l) => l === '  … truncated, all of it is under Files')).toHaveLength(3);
    expect(section(md, 'Arrivals').slice(1).join(' ').split('…')[0]!.match(/word/g)).toHaveLength(400);
    expect(md.slice(0, md.indexOf('## Files'))).not.toContain(tmp);
    expect(section(md, 'Files')).toEqual([
      '- coder_1 (iter 1) output:', `  ${output}`, '- events.jsonl:', `  ${t.paths.eventsFile}`,
    ]);
  });

  it('has what was decided at it before, the last first, in the words of the log', () => {
    const t = staged();
    t.put('gate/iter-1/feedback.md', 'SOMETHING ELSE');
    t.decided('gate', 1, 'rejected', 'Also validate that the energy is strictly increasing in both ranges.\n\n## Files');
    t.decided('ask', 2, 'rejected', 'of another gate');
    t.decided('gate', 2, 'approved', null);
    t.decided('gate', 2, 'rejected', '  ', '2026-12-31T23:59:59.999Z');
    t.decided('gate', 3, 'rejected', 'of this one');
    const title = 'Previous decision at this gate';
    expect(section(t.text({ iter: 1 }), title)).toEqual([]);
    expect(t.text({ iter: 1 })).not.toContain(title);
    const first = ['- iter 1 · Reject (2026-12-31 01:42 UTC)', '  > Also validate that the energy is strictly', '  > increasing in both ranges.', '  >', '  > ## Files'];
    expect(section(t.text({ iter: 2 }), title)).toEqual(first);
    const third = t.text({ iter: 3 });
    expect(section(third, title)).toEqual(['- iter 2 · Reject (2026-12-31 23:59 UTC)', '  (no note)', ...first]);
    // Nobody knows what came of it.
    expect(third).not.toMatch(/fixed|addressed|resolved|because|since/i);
    expect(third.match(/^## .+/gm)).toEqual(['## Arrivals', `## ${title}`, '## Choices']);
  });

  it('begins with the commit, its diff, its tests and what was overridden for it', () => {
    const t = staged();
    const review = (o: Partial<GateTextInput> = {}) => t.text({ sha: SHA, diff: t.diff, count: 3, ...o }).split('\n\n')[1]!.split('\n');
    expect(review()).toEqual([`Integration: ${SHA}`, '  3 commits over main', 'Tests at this SHA: not run']);
    expect(review({ revision: 2, count: null, diff: { ...t.diff, empty: true } })).toEqual(['Review refreshed — recheck current diff.', `Integration: ${SHA}`, '  ? commits over main', 'Integration diff: empty, nothing changed', 'Tests at this SHA: not run']);
    t.core.state.tests.set(SHA, 'skipped');
    for (const [sha, kind, note] of [[SHA, 'test_override', 'flaky CI, verified by hand on two machines at the office\nTests at this SHA: passed'], ['c'.repeat(40), 'untested_ack', 'of another commit'], [null, 'manual_complete', null]] as const) {
      t.core.state.overrides.push({ kind, node: 'unit', sha, note, at: AT } as never);
    }
    expect(review({ diff: { status: 'failed', base_sha: 'b'.repeat(40), head_sha: SHA, error: 'fatal: cannot run\r\n it' } })).toEqual([
      `Integration: ${SHA}`, '  3 commits over main',
      'Integration diff: FAILED, fatal: cannot run it', '  So nobody can review what would land, and nothing', '  lands. Choose to land once more to generate it', '  again (or look for yourself: git diff', '  bbbbbbbbbb...1a2b3c4d5e), or decide something else',
      'Tests at this SHA: skipped', '  no test command ran at this commit',
      'Override: test_override unit @ 1a2b3c4d5e', '  flaky CI, verified by hand on two machines at the', '  office', '  Tests at this SHA: passed', 'Override: manual_complete unit',
    ]);
    // A gate without an integration to review says nothing of one, but what was overridden for the whole run counts there too.
    expect(t.text().split('\n\n').slice(0, 3)).toEqual(['# Gate gate (iter 1)', 'Override: manual_complete unit', '## Arrivals\n(none)']);
    expect(section(t.text({ sha: SHA, diff: t.diff }), 'Choices')).toEqual(['1. Approve (`approved`) — confirms commit 1a2b3c4d5e', '2. Reject (`rejected`), note optional']);
    expect(section(t.text(), 'Choices')).toEqual(['1. Approve (`approved`) — requires confirmation', '2. Reject (`rejected`), note optional']);
  });

  it('ends with every file once: the path as it is, or why there is none, under the name that tells it apart', () => {
    const t = staged({ coder_2: 'Second\x1b[1m coder' });
    const show = (node: string, base: string, there = true) => ({ node, iter: 1, base, file: there ? t.file(`${node}/iter-1/${base}`) : null });
    const secret = path.join(tmp, 'secret');
    fs.writeFileSync(secret, 'SECRET');
    fs.writeFileSync(t.paths.integrationDiff, 'x');
    const [one, , log] = [t.put('coder_1/iter-1/diff.patch', 'x'), t.put('coder_2/iter-2/diff.patch', 'x'), t.put('unit/iter-1/shell.log', 'x')];
    for (const f of ['coder_1/iter-1', 'coder_2/iter-2']) fs.symlinkSync(secret, t.file(`${f}/output.md`));
    t.core.node('sum').iter = 2;
    const integration = { node: null, iter: 1, base: 'integration.diff', file: t.paths.integrationDiff };
    const md = t.text({
      sha: SHA, diff: t.diff,
      show: [integration, show('coder_1', 'diff.patch'), show('ask', 'feedback.md', false), show('sum', 'report.md'), integration],
      arrivals: [t.from('coder_1'), t.from('coder_2', 2), t.from('unit', 1, 'ok'), t.from('reader')],
    });
    expect(section(md, 'Files')).toEqual([
      '- integration diff:', `  ${t.paths.integrationDiff}`, '- coder_1 (iter 1) diff:', `  ${one}`, '- ask feedback: not run yet', '- sum (iter 2) report: none',
      `- coder_1 · output.md: ${OUTSIDE}`, '- Second coder · i2 · output.md: outside the run: not', '  opened', '- unit (iter 1) log:', `  ${log}`,
    ]);
    expect(md).not.toContain('SECRET');
    // Without a commit, the diff on the disk is one of an earlier commit.
    expect(section(t.text({ show: [integration] }), 'Files')).toEqual(['- integration diff: unavailable']);
  });

  it('has room in the split for a long title, a commit of 64 digits and a note of an override, and cuts no word in two', () => {
    const t = staged({ gate: 'Look at the parser once more before it goes on to the integration with all the others' });
    const long = 'ab12'.repeat(16);
    t.put('coder_1/iter-1/output.md', `${'word '.repeat(395)}${SHA} the rest`); // the commit is over byte 2000
    t.core.state.overrides.push({ kind: 'test_override', node: 'unit', sha: long, note: 'seen by hand '.repeat(80), at: AT } as never);
    const md = t.text({ sha: long, diff: t.diff, count: 1, arrivals: [t.from('coder_1')] });
    narrow(md);
    expect(md.split('\n\n')[0]!.split('\n')).toEqual(['# Gate Look at the parser once more before it goes on', '  to the integration with all the others (iter 1)']);
    expect(md).toContain(`\n\nIntegration:\n  ${long}\n  1 commit over main\n`);
    expect(md).toContain('word\n  … truncated, all of it is under Files\n');
    expect(md).not.toContain(SHA.slice(0, 10));
    const [, review] = md.split('\n\n');
    expect(review!.split('\n').slice(-2)).toEqual([expect.stringMatching(/ (seen|by|hand)$/), '  … truncated, all of it is under Files']);
    expect(review!.split('\n').length).toBeLessThanOrEqual(14);
    expect(section(md, 'Files').slice(-2)).toEqual(['- events.jsonl:', `  ${t.paths.eventsFile}`]);
    // The card takes nothing of the title for what the gate is about.
    const card = new DecisionModel({ run_id: 'r1', repo: '/r', started_at: null, state: 'running', edges: [], nodes: [] } as never, { node_id: 'gate', iter: 1 });
    card.review = md;
    expect(card.summary.slice(0, 2)).toEqual(['Integration:', `  ${long.slice(0, 10)}`]);
  });

  it('has the arrivals in sight under an override with many short lines, and no part of a word that is too long', () => {
    const t = staged();
    t.core.state.overrides.push({ kind: 'test_override', node: 'unit', sha: SHA, note: Array(64).fill('review complete').join('\n'), at: AT } as never);
    const md = t.text({ sha: SHA, diff: t.diff, count: 1, arrivals: [t.from('coder_1')] });
    narrow(md);
    const lines = md.split('\n');
    expect(lines.indexOf('## Arrivals') + 1).toBeLessThan(22);
    expect(lines.filter((l) => l === '  review complete')).toHaveLength(6);
    expect(lines[lines.lastIndexOf('  review complete') + 1]).toBe('  … truncated, all of it is under Files');
    expect(section(md, 'Files').slice(-2)).toEqual(['- events.jsonl:', `  ${t.paths.eventsFile}`]);

    const url = `https://example.org/${'x'.repeat(2500)}`;
    const output = (text: string) => {
      t.put('coder_1/iter-1/output.md', text);
      return t.text({ arrivals: [t.from('coder_1')] });
    };
    for (const [text, kept] of [[url, []], [`See ${url} for it`, ['  See']]] as const) {
      const cut = output(text);
      expect(cut).not.toContain('https:');
      expect(cut).not.toContain('xxx');
      expect(section(cut, 'Arrivals').slice(1)).toEqual([...kept, '  … truncated, all of it is under Files']);
      expect(section(cut, 'Files')[0]).toBe('- coder_1 (iter 1) output:');
    }
    // Prose that has no spaces is no such word.
    expect(output('\u8bfb'.repeat(1000))).toMatch(/\n {2}\u8bfb+\n {2}… truncated/);
  });

  it('says of every choice that is asked about twice that it is', () => {
    const t = staged();
    const node = { ...t.core.def('gate'), choices: [{ id: 'approved', label: 'Approve', note: 'none' }, { id: 'accept', label: 'Accept anyway', note: 'required', confirm: true }, { id: 'stop', label: 'Stop', note: 'none' }] } as GateNode;
    expect(section(t.text({ node }), 'Choices')).toEqual(['1. Approve (`approved`) — requires confirmation', '2. Accept anyway (`accept`) — requires confirmation,', '   note required', '3. Stop (`stop`)']);
    expect(section(t.text({ node, sha: SHA, diff: t.diff }), 'Choices').slice(0, 2)).toEqual(['1. Approve (`approved`) — confirms commit 1a2b3c4d5e', '2. Accept anyway (`accept`) — requires confirmation,']);
  });

  it('tells every result once, and every step by a name that no other one has', () => {
    const t = staged({ coder_1: 'Shared', coder_2: 'Shared', reader: 'coder_1' });
    for (const id of ['coder_1', 'coder_2', 'reader']) t.ran(id, 1, 'done', 'The same words.');
    const twice = t.from('coder_2');
    const md = t.text({ arrivals: [t.from('coder_1'), twice, { ...twice, edge: 'another' }, t.from('reader'), t.from('coder_2', 1, 'done', { exhausted: true })] });
    expect(section(md, 'Arrivals').filter((l) => l.startsWith('- '))).toEqual(['- coder_1 (iter 1) -> done', '- coder_2 (iter 1) -> done', '- reader (iter 1) -> done', '- coder_2 (iter 1) -> done (loop limit reached)']);

    // An id that is the label of another step is no name for it either.
    const agents = Object.entries({ alpha: 'Shared', beta: 'Shared', gamma: 'alpha' }).map(([id, label]) => coder(id, { label }));
    const core = new RunCore(WorkflowSchema.parse({
      version: 1, name: 't', nodes: [{ id: 'start', type: 'start' }, ...agents, { id: 'both', type: 'join' }, { id: 'gate', type: 'gate' }, { id: 'done', type: 'end' }],
      edges: [...agents.flatMap(({ id }) => [{ from: 'start.out', to: id }, { from: `${id}.done`, to: 'both' }]), { from: 'both.out', to: 'gate' }, { from: 'gate.approved', to: 'done' }, { from: 'gate.rejected', to: 'done' }],
    }));
    for (const { id } of agents) core.node(id).history.push({ iter: 1, status: 'ok', verdicts: ['done'], summary: 'The same words.' } as never);
    const all = gateText(core, t.paths, { node: core.def('gate') as GateNode, iter: 1, arrivals: [{ ...t.from('both', 1, 'out'), via: agents.map(({ id }) => t.from(id)) }], sha: null, diff: null, count: null, revision: 1, show: [] });
    expect(section(all, 'Arrivals')).toEqual(['alpha', 'beta', 'gamma'].flatMap((x) => [`- ${x} (iter 1) -> done`, '  The same words.']));
  });
});

/** The files of a waiting gate as gate.md, the Inspector and the viewer name them. */
function surfaces(host: RunHost, id: string, open?: DecisionModel) {
  const snap = host.snapshot();
  open?.observe(snap);
  const node = snap.nodes.find((x) => x.id === id)!;
  const md = fs.readFileSync(path.join(host.paths.iterDir(id, node.iter), 'gate.md'), 'utf8');
  const model = new StepInspectorModel({ snap, node, state: statesOf(snap, Date.now()).get(id), now: Date.now(), decision: open ?? new DecisionModel(snap, { node_id: id, iter: node.iter }), facts: new FactReader().of(snap) });
  const named = (files: { name: string; path: string | null }[]) => files.filter((f) => f.name !== 'gate.md').map((f) => [f.name, f.path]);
  const lines = section(md, 'Files');
  const listed = lines.flatMap((l, i) => (l.startsWith('- ') && l.endsWith(':') ? [[l.slice(2, -1), lines[i + 1]!.trim()]] : []));
  return { md, listed, inspector: named(model.files), viewer: named(model.pickOf(null).files), rows: model.rows(58).map((r) => r.l.map((p) => p.text).join('').trim()) };
}

describe('the files of a gate are the same ones, under the same names, in gate.md, the Inspector and the viewer', () => {
  const hosts: RunHost[] = [];
  afterEach(() => hosts.splice(0).forEach((h) => h.dispose()));
  /** Two steps that are joined before a gate, which waits. `lands`: what it approves is landed, so that it shows the integration diff unasked. */
  async function joined(id: string, left: object, right: object, show: object[] = [], lands = false) {
    const { repo, host } = await agentRun(path.join(tmp, id), id, {
      version: 1, name: 'two',
      nodes: [{ id: 'start', type: 'start' }, { id: 'left', ...left }, { id: 'right', ...right }, { id: 'both', type: 'join' }, { id: 'look', type: 'gate', show }, { id: 'done', type: 'end' }, ...(lands ? [{ id: 'integrate', type: 'shell', cwd: 'integration', cmd: 'git commit -q --allow-empty -m all' }, { id: 'land', type: 'shell', role: 'land', cmd: 'git merge -q --ff-only "$WF_APPROVED_SHA"' }] : [])],
      edges: [...(lands ? [{ from: 'start.out', to: 'integrate' }, { from: 'land.ok', to: 'done' }] : []), ...['left', 'right'].map((to) => ({ from: lands ? 'integrate.ok' : 'start.out', to })), ...[['left', left], ['right', right]].map(([from, n]) => ({ from: `${from}.${(n as { type: string }).type === 'report' ? 'out' : 'done'}`, to: 'both' })), { from: 'both.out', to: 'look' }, { from: 'look.approved', to: lands ? 'land' : 'done' }, { from: 'look.rejected', to: 'done' }],
    }, new FakePanes());
    hosts.push(host);
    for (const [step, n] of [['left', left], ['right', right]] as const) {
      if ((n as { type: string }).type !== 'agent') continue;
      await until(host, `${step} to work`, () => pending(host, step) && fs.existsSync(path.join(host.paths.iterDir(step, 1), 'input.json')));
      fs.writeFileSync(path.join(host.paths.checkoutDir(step), `${step}.txt`), 'x\n');
      fs.writeFileSync(path.join(host.paths.iterDir(step, 1), 'output.md'), `${step} is done.\n`);
      finish(host, step, 1);
    }
    await until(host, 'the gate', () => pending(host, 'look') && fs.existsSync(path.join(host.paths.iterDir('look', 1), 'gate.md')));
    const at = (step: string, base: string) => path.join(host.paths.iterDir(step, 1), base);
    return { ...surfaces(host, 'look'), at, repo, host };
  }
  const { id: _id, ...agent } = coder('x');

  it('where it shows nothing of its own: the changes of both', async () => {
    const t = await joined('none', agent, agent);
    const files = ['left', 'right'].flatMap((s) => ['output.md', 'diff.patch'].map((b) => [`${s} · ${b}`, t.at(s, b)]));
    expect(t.listed).toEqual(files);
    expect(t.viewer).toEqual(files);
    expect(t.inspector).toEqual(files);
  }, 30_000);

  it('where it shows the changes of one: not those of the other', async () => {
    const t = await joined('one', agent, agent, [{ node: 'left', artifact: 'diff' }]);
    const outputs = ['left', 'right'].map((s) => [`${s} · output.md`, t.at(s, 'output.md')]);
    expect(t.listed).toEqual([['left (iter 1) diff', t.at('left', 'diff.patch')], ...outputs]);
    expect(t.viewer).toEqual([['diff.patch', t.at('left', 'diff.patch')], ...outputs]);
    expect(t.inspector).toEqual(t.viewer);
  }, 30_000);

  it('of two reports', async () => {
    const t = await joined('reports', { type: 'report', template: 'l' }, { type: 'report', template: 'r' });
    const files = ['left', 'right'].map((s) => [`${s} · report.md`, t.at(s, 'report.md')]);
    expect(section(t.md, 'Arrivals')).toEqual(['- left (iter 1) -> out', '- right (iter 1) -> out']);
    for (const named of [t.listed, t.viewer, t.inspector]) expect(named).toEqual(files);
  }, 30_000);

  it.each([['colours', 'Coder\x1b[0m', '\x1b[1mCoder\x1b[0m'], ['what has no width', 'Coder', 'Co\u200bder']])('by their folders where two labels differ only in %s', async (what, a, b) => {
    const t = await joined(what.split(' ')[0]!, { ...agent, label: a }, { ...agent, label: b });
    const files = ['left', 'right'].flatMap((s) => ['output.md', 'diff.patch'].map((x) => [`${s}/iter-1 · ${x}`, t.at(s, x)]));
    for (const named of [t.listed, t.viewer, t.inspector]) expect(named).toEqual(files);
    for (const [name] of files) expect(t.rows).toContain(name);
    expect(JSON.stringify([t.listed, t.viewer, t.inspector, t.rows, t.md])).not.toMatch(/\\u001b|\x1b/);
  }, 30_000);

  /** The same files, also for somebody who has the Inspector open since before. */
  const agree = (host: RunHost, open: DecisionModel) => {
    const [fresh, kept] = [surfaces(host, 'look'), surfaces(host, 'look', open)];
    expect(kept.inspector).toEqual(fresh.inspector);
    expect(kept.viewer).toEqual(fresh.viewer);
    const there = fresh.inspector.filter(([, file]) => file !== null);
    expect(there.map(([, file]) => file)).toEqual(fresh.listed.map(([, file]) => file));
    expect(fresh.viewer.filter(([, file]) => file !== null)).toEqual(there);
    return fresh;
  };

  it('also while somebody has it open and the commit to land goes away', async () => {
    const t = await joined('away', agent, agent, [], true);
    const open = new DecisionModel(t.host.snapshot(), { node_id: 'look', iter: 1 });
    const outputs = ['left', 'right'].map((s) => t.at(s, 'output.md'));
    const diff = t.host.paths.integrationDiff;
    expect(agree(t.host, open).listed.map(([, file]) => file)).toEqual([diff, ...outputs]);
    git(t.repo, 'update-ref', '-d', `refs/heads/${t.host.paths.integrationBranch}`);
    await expect(t.host.gateDecide('look', 1, 'approved', null)).rejects.toThrow('moved since this gate opened (now none)');
    const gone = agree(t.host, open);
    expect(gone.listed.map(([, file]) => file)).toEqual(outputs);
    expect(gone.inspector).toContainEqual(['integration.diff', null]);
    expect(section(gone.md, 'Files')[0]).toBe('- integration diff: unavailable');
  }, 30_000);

  it('also while somebody has it open and a file that it shows is deleted', async () => {
    const t = await joined('deleted', agent, agent, [{ node: 'left', artifact: 'diff' }], true);
    const open = new DecisionModel(t.host.snapshot(), { node_id: 'look', iter: 1 });
    agree(t.host, open);
    fs.rmSync(t.at('left', 'diff.patch'));
    git(t.repo, 'update-ref', '-d', `refs/heads/${t.host.paths.integrationBranch}`);
    await expect(t.host.gateDecide('look', 1, 'approved', null)).rejects.toThrow('moved');
    const gone = agree(t.host, open);
    expect(section(gone.md, 'Files').slice(0, 2)).toEqual(['- integration diff: unavailable', '- left (iter 1) diff: none']);
    expect(gone.inspector).toEqual([['integration.diff', null], ['diff.patch', null], ...['left', 'right'].map((s) => [`${s} · output.md`, t.at(s, 'output.md')])]);
    expect(gone.md).not.toContain(t.at('right', 'diff.patch'));
  }, 30_000);
});

describe('at the gates of a run', () => {
  const WF = {
    version: 1, name: 'team',
    nodes: [
      { id: 'start', type: 'start' }, coder('coder_1'), coder('coder_2'), { id: 'both', type: 'join' },
      coder('reviewer', { workspace: 'scratch', verdicts: { pass: { exclusive: true }, revise: {} } }),
      { id: 'review_gate', type: 'gate', show: [{ node: 'coder_1', artifact: 'diff' }, { node: 'coder_2', artifact: 'diff' }, { node: 'test', artifact: 'log' }], choices: [{ id: 'accept', label: 'Accept' }, { id: 'retry', label: 'Send back', note: 'required' }, { id: 'stop', label: 'Stop' }] },
      { id: 'integrate', type: 'shell', cwd: 'integration', cmd: 'set -e; git reset -q --hard "$WF_BASE_SHA"; git merge -q --no-ff --no-edit "$WF_REF_CODER_1"; git merge -q --no-ff --no-edit "$WF_REF_CODER_2"' },
      { id: 'test', type: 'shell', cwd: 'integration', role: 'test', cmd: 'test -f a.txt' },
      { id: 'land_gate', type: 'gate', show: ['integration_diff', { node: 'reviewer' }], choices: [{ id: 'approved', label: 'Approve' }, { id: 'rejected', label: 'Reject', note: 'optional' }, { id: 'stop', label: 'Stop' }] },
      { id: 'land', type: 'shell', role: 'land', cmd: 'git merge -q --ff-only "$WF_APPROVED_SHA"' },
      { id: 'done', type: 'end' }, { id: 'aborted', type: 'end', outcome: 'stopped' },
    ],
    edges: [
      { from: 'start.out', to: 'coder_1' }, { from: 'start.out', to: 'coder_2' }, { from: 'coder_1.done', to: 'both' }, { from: 'coder_2.done', to: 'both' }, { from: 'both.out', to: 'reviewer' },
      { from: 'reviewer.pass', to: 'integrate' }, ...['coder_1', 'coder_2'].map((to) => ({ from: 'reviewer.revise', to, loop: true, max_traversals: 1, on_exhausted: 'review_gate' })),
      ...['coder_1', 'coder_2'].map((to) => ({ from: 'review_gate.retry', to, loop: true, max_traversals: 1, on_exhausted: 'aborted' })), { from: 'review_gate.accept', to: 'integrate' }, { from: 'review_gate.stop', to: 'aborted' },
      { from: 'integrate.ok', to: 'test' }, { from: 'test.ok', to: 'land_gate' }, { from: 'test.fail', to: 'aborted' }, { from: 'land_gate.approved', to: 'land' }, { from: 'land_gate.stop', to: 'aborted' },
      ...['coder_1', 'coder_2'].map((to) => ({ from: 'land_gate.rejected', to, loop: true, max_traversals: 2, on_exhausted: 'aborted' })), { from: 'land.ok', to: 'done' },
    ],
  };
  const SAID: Record<string, string> = {
    coder_1: 'Added the window parser. It refuses a range with fewer than two points and says which one it was.',
    coder_2: 'Added tests for the parser:\n\n- an empty range\n- a range of one point, which has to be refused with its own message',
    reviewer: 'The energy axis is never checked. A spectrum that is not sorted gives a wrong baseline without a word.',
  };
  /** The agent writes what it made and says so, and the run goes on. */
  async function works(host: RunHost, id: string, iter: number, verdict = 'done') {
    await until(host, `${id} to work`, () => pending(host, id) && host.core.node(id).iter === iter && fs.existsSync(path.join(host.paths.iterDir(id, iter), 'input.json')));
    if (id !== 'reviewer') fs.writeFileSync(path.join(host.paths.checkoutDir(id), `${id}.txt`), `${id} ${iter}\n`);
    fs.writeFileSync(path.join(host.paths.iterDir(id, iter), 'output.md'), `# ${id}\n\n## Handoff\n\n${SAID[id]}\n`);
    finish(host, id, iter, { verdicts: [verdict] });
    await until(host, `${id} to be done`, () => host.core.node(id).history.some((h) => h.iter === iter && !!h.completedAt));
  }
  async function round(host: RunHost, iter: number, verdict: string) {
    await works(host, 'coder_1', iter);
    await works(host, 'coder_2', iter);
    await works(host, 'reviewer', iter, verdict);
  }
  const run = (id: string) => agentRun(path.join(tmp, id), id, WF, new FakePanes());
  const read = (host: RunHost, id: string, iter: number) => fs.readFileSync(path.join(host.paths.iterDir(id, iter), 'gate.md'), 'utf8');
  /** Where somebody wants to look at it: REX_WF_SAMPLES=<folder>. */
  const sample = (name: string, text: string) => void (process.env.REX_WF_SAMPLES && fs.writeFileSync(path.join(process.env.REX_WF_SAMPLES, name), text));

  it('the escalation has the handoffs in sight, and its files under the names of the Inspector and the viewer', async () => {
    const { host } = await run('esc');
    await round(host, 1, 'revise');
    await round(host, 2, 'revise');
    await until(host, 'the review gate', () => pending(host, 'review_gate'));
    const md = read(host, 'review_gate', 1);
    sample('gate-iter1-escalation.md', md);
    narrow(md);
    const at = (id: string, base: string) => path.join(host.paths.iterDir(id, 2), base);
    expect(md).toBe(`# Gate review_gate (iter 1)

## Arrivals
- reviewer (iter 2) -> revise (loop limit reached)
  The energy axis is never checked. A spectrum that
  is not sorted gives a wrong baseline without a
  word.

## Choices
1. Accept (\`accept\`)
2. Send back (\`retry\`), note required
3. Stop (\`stop\`)

## Files
- coder_1 · i2 · diff.patch:
  ${at('coder_1', 'diff.patch')}
- coder_2 · i2 · diff.patch:
  ${at('coder_2', 'diff.patch')}
- test log: not run yet
- reviewer (iter 2) output:
  ${at('reviewer', 'output.md')}
`);

    const snap = host.snapshot();
    const node = snap.nodes.find((x) => x.id === 'review_gate')!;
    const decision = new DecisionModel(snap, { node_id: node.id, iter: 1 });
    const model = new StepInspectorModel({ snap, node, state: statesOf(snap, Date.now()).get(node.id), now: Date.now(), decision, facts: new FactReader().of(snap) });
    const ofDiffs = <T extends { name: string }>(files: T[]) => files.map((f) => f.name).filter((x) => x.includes('diff.patch'));
    const labels = section(md, 'Files').filter((l) => l.startsWith('- ')).map((l) => l.slice(2, -1));
    expect(ofDiffs(model.files)).toEqual(['coder_1 · i2 · diff.patch', 'coder_2 · i2 · diff.patch']);
    expect(ofDiffs(model.pickOf(null).files)).toEqual(ofDiffs(model.files));
    expect(ofDiffs(labels.map((name) => ({ name })))).toEqual(ofDiffs(model.files));
    const evidence = (w: number) => {
      const [rows, width] = [model.rows(w), (s: string) => Math.max(1, w - textWidth(s))];
      const text = (ps: { text: string }[] = []) => ps.map((p) => p.text).join('');
      const all = rows.map(({ l, r }) => (text(l) + ' '.repeat(width(text(l) + text(r))) + text(r)).trimEnd());
      return all.slice(all.indexOf('Evidence'), all.indexOf('', all.indexOf('Evidence')));
    };
    for (const w of [36, 50]) {
      sample(`inspector-evidence-${w}.txt`, `${evidence(w).join('\n')}\n`);
      expect(evidence(w).join('\n').replace(/ +/g, ' ')).toContain(' coder_1 · i2 · diff.patch +1 −0\n coder_2 · i2 · diff.patch +1 −0\n');
    }
    // What the card tells of it is neither a list of paths nor what it says itself.
    decision.review = md;
    expect(decision.summary).toEqual(['- reviewer (iter 2) -> revise (loop limit reached)', '  The energy axis is never checked. A spectrum that', '  is not sorted gives a wrong baseline without a', '  word.']);
    host.dispose();
  }, 60_000);

  it('a landing that was sent back says so at the next one, and that it was refreshed once it was', async () => {
    const { repo, host } = await run('land');
    await round(host, 1, 'pass');
    await until(host, 'the land gate', () => pending(host, 'land_gate'));
    const first = read(host, 'land_gate', 1);
    narrow(first);
    expect(first.match(/^## .+/gm)).toEqual(['## Arrivals', '## Choices', '## Files']);
    const note = 'Also validate that energy is strictly increasing and that at least 2 points fall in both preRange and postRange, throwing descriptive Errors.';
    const r = await host.gateDecide('land_gate', 1, 'rejected', note);
    if (!r.ok) await host.gateDecide('land_gate', 1, 'rejected', note, yes(asked(r)));
    fs.rmSync(path.join(host.paths.iterDir('land_gate', 1), 'feedback.md')); // the log has it
    await round(host, 2, 'pass');
    await until(host, 'the land gate again', () => pending(host, 'land_gate') && host.core.node('land_gate').iter === 2);
    const md = read(host, 'land_gate', 2);
    sample('gate-iter2-landing-retry.md', md);
    narrow(md);
    const sha = git(repo, 'rev-parse', host.paths.integrationBranch);
    const at = new Date(events(host).find((e) => e.t === 'gate_decided')!.at).toISOString();
    const text = (sha: string, commits: number, tests: string, refreshed = '') => `# Gate land_gate (iter 2)

${refreshed}Integration: ${sha}
  ${commits} commits over main
Tests at this SHA: ${tests}

## Arrivals
- test (iter 2) -> ok

## Previous decision at this gate
- iter 1 · Reject (${at.slice(0, 10)} ${at.slice(11, 16)} UTC)
  > Also validate that energy is strictly increasing
  > and that at least 2 points fall in both preRange
  > and postRange, throwing descriptive Errors.

## Choices
1. Approve (\`approved\`) — confirms commit ${sha.slice(0, 10)}
2. Reject (\`rejected\`), note optional
3. Stop (\`stop\`)

## Files
- integration diff:
  ${host.paths.integrationDiff}
- reviewer (iter 2) output:
  ${path.join(host.paths.iterDir('reviewer', 2), 'output.md')}
- test (iter 2) log:
  ${path.join(host.paths.iterDir('test', 2), 'shell.log')}
`;
    const commits = Number(git(repo, 'rev-list', '--count', `main..${sha}`));
    expect(md).toBe(text(sha, commits, 'passed'));

    git(repo, 'update-ref', `refs/heads/${host.paths.integrationBranch}`, git(repo, 'commit-tree', `${sha}^{tree}`, '-p', sha, '-m', 'later'));
    await expect(host.gateDecide('land_gate', 2, 'approved', null)).rejects.toThrow('moved since this gate opened');
    const moved = git(repo, 'rev-parse', host.paths.integrationBranch);
    expect(read(host, 'land_gate', 2)).toBe(text(moved, commits + 1, 'not run', 'Review refreshed — recheck current diff.\n'));
    host.dispose();
  }, 60_000);

  it('says that a step before it was completed by hand, also where there is nothing to land', async () => {
    const { host } = await agentRun(path.join(tmp, 'hand'), 'hand', {
      version: 1, name: 'hand',
      nodes: [{ id: 'start', type: 'start' }, coder('planner', { workspace: 'scratch' }), { id: 'plan_gate', type: 'gate' }, { id: 'done', type: 'end' }],
      edges: [{ from: 'start.out', to: 'planner' }, { from: 'planner.done', to: 'plan_gate' }, { from: 'plan_gate.approved', to: 'done' }, { from: 'plan_gate.rejected', to: 'done' }],
    }, new FakePanes());
    await until(host, 'the planner', () => pending(host, 'planner') && fs.existsSync(path.join(host.paths.iterDir('planner', 1), 'input.json')));
    fs.writeFileSync(path.join(host.paths.iterDir('planner', 1), 'output.md'), 'A draft.\n');
    await recover(host, 'planner', 'complete', { port: 'done' });
    await until(host, 'the gate', () => pending(host, 'plan_gate') && fs.existsSync(path.join(host.paths.iterDir('plan_gate', 1), 'gate.md')));
    expect(read(host, 'plan_gate', 1)).toMatch(/^# Gate plan_gate \(iter 1\)\n\nOverride: manual_complete planner\n  completed manually via port done\n\n## Arrivals\n- planner /);
    host.dispose();
  }, 30_000);

  it('a landing whose commit is gone says so, and nobody is led to the diff of it', async () => {
    const { repo, host } = await run('gone');
    await round(host, 1, 'pass');
    await until(host, 'the land gate', () => pending(host, 'land_gate') && fs.existsSync(path.join(host.paths.iterDir('land_gate', 1), 'gate.md')));
    const diff = host.paths.integrationDiff;
    expect(read(host, 'land_gate', 1)).toContain(diff);
    expect(surfaces(host, 'land_gate').viewer.map(([, f]) => f)).toContain(diff);
    git(repo, 'update-ref', '-d', `refs/heads/${host.paths.integrationBranch}`);
    await expect(host.gateDecide('land_gate', 1, 'approved', null)).rejects.toThrow('moved since this gate opened (now none)');
    const { md, viewer } = surfaces(host, 'land_gate');
    expect(md).toMatch(/^# Gate land_gate \(iter 1\)\n\nReview refreshed — recheck current diff\.\nIntegration diff: unavailable \(no integration commit\)\n\n## Arrivals\n/);
    expect(md).toContain('\n1. Approve (`approved`) — requires confirmation\n');
    expect(section(md, 'Files')[0]).toBe('- integration diff: unavailable');
    expect(md).not.toContain(diff);
    expect(viewer.map(([, f]) => f)).not.toContain(diff);
    host.dispose();
  }, 60_000);

  it('a Git that cannot answer takes no diff away, and nothing is decided until it can', async () => {
    const { host } = await run('mute');
    await round(host, 1, 'pass');
    await until(host, 'the land gate', () => pending(host, 'land_gate') && fs.existsSync(path.join(host.paths.iterDir('land_gate', 1), 'gate.md')));
    const diff = host.paths.integrationDiff;
    const [was, text] = [read(host, 'land_gate', 1), fs.readFileSync(diff, 'utf8')];
    const PATH = process.env.PATH!;
    try {
      vi.stubEnv('PATH', path.join(tmp, 'nothing'));
      for (const _ of [1, 2]) {
        await expect(host.gateDecide('land_gate', 1, 'approved', null)).rejects.toThrow(/^Git could not say what the integration commit is, so nothing was decided: try again \(.*ENOENT/);
        const { md, viewer, inspector } = surfaces(host, 'land_gate');
        expect(md).toContain('\n\nReview refreshed — recheck current diff.\nIntegration diff: unavailable (Git lookup failed)\n\n');
        expect(md).not.toContain('no integration commit');
        expect(section(md, 'Files')[0]).toBe('- integration diff: unavailable');
        for (const files of [viewer, inspector]) expect(files.map(([, f]) => f)).not.toContain(diff);
        expect(fs.readFileSync(diff, 'utf8')).toBe(text);
      }
    } finally {
      vi.stubEnv('PATH', PATH);
    }
    expect(pending(host, 'land_gate')).toBe(true);
    // Now it can: the diff is there to be read before anybody is asked to confirm it.
    await expect(host.gateDecide('land_gate', 1, 'approved', null)).rejects.toThrow('is there now: review it, then decide again');
    expect(read(host, 'land_gate', 1)).toBe(was.replace('(iter 1)\n\n', '(iter 1)\n\nReview refreshed — recheck current diff.\n'));
    expect(surfaces(host, 'land_gate').viewer.map(([, f]) => f)).toContain(diff);
    expect(await host.gateDecide('land_gate', 1, 'approved', null)).toMatchObject({ ok: false, needs_confirm: { diff_status: { status: 'ok' } } });
    host.dispose();
  }, 60_000);

  /** A gate that shows the integration diff, with a choice that lands, one that only is confirmed, and a report after each of those that land nothing. */
  async function shows(id: string) {
    const { repo, host } = await agentRun(path.join(tmp, id), id, {
      version: 1, name: 'shows',
      nodes: [
        { id: 'start', type: 'start' }, { id: 'integrate', type: 'shell', cwd: 'integration', cmd: 'echo v1 > f.txt && git add f.txt && git commit -qm feature' },
        { id: 'look', type: 'gate', show: ['integration_diff'], choices: [{ id: 'approved', label: 'Approve' }, { id: 'keep', label: 'Keep it', confirm: true }, { id: 'rejected', label: 'Reject' }] },
        { id: 'land', type: 'shell', role: 'land', cmd: 'git merge -q --ff-only "$WF_APPROVED_SHA"' }, { id: 'kept', type: 'report', template: 'Diff: {{run.integration_diff}}' }, { id: 'dropped', type: 'report', template: 'Diff: {{run.integration_diff}}' }, { id: 'done', type: 'end' },
      ],
      edges: [{ from: 'start.out', to: 'integrate' }, { from: 'integrate.ok', to: 'look' }, { from: 'look.approved', to: 'land' }, { from: 'land.ok', to: 'done' }, { from: 'look.keep', to: 'kept' }, { from: 'look.rejected', to: 'dropped' }, { from: 'kept.out', to: 'done' }, { from: 'dropped.out', to: 'done' }],
    }, new FakePanes());
    await until(host, 'the gate', () => pending(host, 'look') && fs.existsSync(path.join(host.paths.iterDir('look', 1), '.gate-review.json')));
    const report = async (step: string) => {
      const file = path.join(host.paths.iterDir(step, 1), 'report.md');
      await until(host, 'the report', () => fs.existsSync(file));
      return fs.readFileSync(file, 'utf8');
    };
    return { repo, host, diff: host.paths.integrationDiff, report };
  }
  /** The files that gate.md, the Inspector and the viewer lead to, but for the log of the step before. */
  const offered = (host: RunHost, open?: DecisionModel) => {
    const { listed, inspector, viewer } = surfaces(host, 'look', open);
    return [listed, inspector, viewer].map((files) => files.flatMap(([, f]) => (f && !f.endsWith('shell.log') ? [f] : [])));
  };

  /** A Git that says what the integration commit is only so many times more. `then`: what happens before each later look, if not that it fails. */
  function failing(host: RunHost, dir: string) {
    const real = process.env.PATH!;
    const git = real.split(':').map((d) => path.join(d, 'git')).find((f) => fs.existsSync(f))!;
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'git'), `#!/bin/sh
case "$*" in "rev-parse --verify --quiet ${host.paths.integrationBranch}^{commit}")
  echo x >> '${dir}/asked'
  [ "$(wc -l < '${dir}/asked')" -le "$(cat '${dir}/answers')" ] || . '${dir}/then' ;;
esac
exec '${git}' "$@"
`, { mode: 0o755 });
    return {
      after: (answers: number, then = "echo 'fatal: cannot say' >&2; exit 128") => {
        fs.writeFileSync(path.join(dir, 'then'), then.replace(/^git /, `'${git}' `));
        fs.rmSync(path.join(dir, 'asked'), { force: true });
        fs.writeFileSync(path.join(dir, 'answers'), String(answers));
        vi.stubEnv('PATH', `${dir}:${real}`);
      },
      mend: () => void vi.stubEnv('PATH', real),
    };
  }

  it.each([['approved', 0], ['approved', 1], ['keep', 0], ['keep', 1]] as const)('a choice "%s" for which Git answers %i times withholds the diff, and decides nothing', async (choice, answers) => {
    const id = `fail-${choice}-${answers}`;
    const { host, diff } = await shows(id);
    const text = fs.readFileSync(diff, 'utf8');
    const open = new DecisionModel(host.snapshot(), { node_id: 'look', iter: 1 });
    expect(offered(host, open)).toEqual([[diff], [diff], [diff]]);
    const page = asked(await host.gateDecide('look', 1, choice, null));
    const g = failing(host, path.join(tmp, `${id}-git`));
    try {
      g.after(answers);
      await expect(host.gateDecide('look', 1, choice, null, yes(page))).rejects.toThrow(/^Git could not say what the integration commit is, so nothing was decided: try again \(.*cannot say/);
    } finally {
      g.mend();
    }
    expect(pending(host, 'look')).toBe(true);
    expect(read(host, 'look', 1)).toContain('\nIntegration diff: unavailable (Git lookup failed)\n');
    for (const model of [open, undefined]) expect(offered(host, model)).toEqual([[], [], []]);
    expect(fs.readFileSync(diff, 'utf8')).toBe(text);

    // Git answers again: the diff is there to be read, and the page from before confirms nothing by itself.
    if (choice === 'approved') await expect(host.gateDecide('look', 1, choice, null, yes(page))).rejects.toThrow('is there now: review it, then decide again');
    const again = asked(await host.gateDecide('look', 1, choice, null));
    expect(again.diff_status).toMatchObject({ status: 'ok' });
    for (const model of [open, undefined]) expect(offered(host, model)).toEqual([[diff], [diff], [diff]]);
    expect(await host.gateDecide('look', 1, choice, null, yes(again))).toEqual({ ok: true });
    host.dispose();
  }, 60_000);

  it('a page to confirm is about one commit, also when the integration moves while it is made', async () => {
    const { repo, host, diff } = await shows('two');
    const branch = `refs/heads/${host.paths.integrationBranch}`;
    const later = (on: string) => git(repo, 'commit-tree', `${on}^{tree}`, '-p', on, '-m', 'later');
    const second = later(git(repo, 'rev-parse', branch));
    const third = later(second);
    const g = failing(host, path.join(tmp, 'two-git'));
    const keep = () => host.gateDecide('look', 1, 'keep', null);
    try {
      git(repo, 'update-ref', branch, second); // so that the gate is written again
      g.after(1, `git update-ref ${branch} ${third}`); // and by then it is another one
      await expect(keep()).rejects.toThrow(`moved while deciding (now ${third.slice(0, 10)})`);
      expect(read(host, 'look', 1)).toContain(`Integration: ${third}`);
      g.mend();
      const page = asked(await keep());
      expect([page.integration_sha, page.diff_status?.head_sha]).toEqual([third, third]);

      // Nor is there a page where Git knew the commit at first, and not when the diff was to be made.
      git(repo, 'update-ref', branch, second);
      g.after(1);
      await expect(keep()).rejects.toThrow('Git could not say');
      expect(offered(host)).toEqual([[], [], []]);
      git(repo, 'update-ref', branch, third);
      g.after(1); // the commit of the review that is there, whose diff is withheld
      await expect(keep()).rejects.toThrow('Git could not say');
      g.mend();
      const again = asked(await keep());
      expect([again.integration_sha, again.diff_status?.head_sha]).toEqual([third, third]);
      expect(offered(host)).toEqual([[diff], [diff], [diff]]);
      expect(await host.gateDecide('look', 1, 'keep', null, yes(again))).toEqual({ ok: true });
    } finally {
      g.mend();
    }
    host.dispose();
  }, 60_000);

  it('a commit that is gone leaves no diff for a report after the gate, whoever noticed it', async () => {
    const gone = async (id: string) => {
      const t = await shows(id);
      git(t.repo, 'update-ref', '-d', `refs/heads/${t.host.paths.integrationBranch}`);
      return t;
    };
    const a = await gone('stale-reject');
    await expect(a.host.gateDecide('look', 1, 'approved', null)).rejects.toThrow('moved since this gate opened (now none)');
    expect(fs.existsSync(a.diff)).toBe(false);
    expect(offered(a.host)).toEqual([[], [], []]);
    expect(await a.host.gateDecide('look', 1, 'rejected', null)).toEqual({ ok: true });
    expect(await a.report('dropped')).not.toContain(a.diff);
    a.host.dispose();

    const b = await gone('stale-keep');
    const page = asked(await b.host.gateDecide('look', 1, 'keep', null));
    expect([page.integration_sha, page.diff_status]).toEqual([null, null]);
    expect(read(b.host, 'look', 1)).toContain('unavailable (no integration commit)');
    expect(await b.host.gateDecide('look', 1, 'keep', null, yes(page))).toEqual({ ok: true });
    expect(await b.report('kept')).not.toContain(b.diff);
    b.host.dispose();
  }, 60_000);
});
