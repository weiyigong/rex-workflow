/**
 * UX.2 acceptance on the isolated Rex server: a workflow is set up with the mouse in the forms of its
 * steps and lines, checked and run; open agent panes are listed in the form; the file holds no block id.
 * Every cell comes from `rex capture`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BIN, type Env, SERVER, cli, events, isolatedServerOk, makeEnv, teardown, waitFor } from './harness.ts';

const ok = isolatedServerOk();
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const rex = (args: string[], input?: string) => execFileSync('rex', ['-S', SERVER, '--autostart=false', ...args], { encoding: 'utf8', input, timeout: 15_000 });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Cell = { x: number; y: number };
type Wf = { agents?: object; nodes: Record<string, any>[]; edges: Record<string, any>[] };

/** A session of one pane running `command`. */
function session(label: string, command: string[], cwd: string, env: Record<string, string>, size = { columns: 120, rows: 45 }): { s: string; b: string } {
  const r = JSON.parse(rex(['api', 'call', 'session.create', '-'], JSON.stringify({
    label,
    initial_windows: [{ window_label: label, layout: { block: { flavor: 'com.superlogical.terminal.shell', label, options: { command, cwd, env, size, exit: { on_completion: false } } } } }],
  }))) as { session_id: string; initial_windows: { block_ids: string[] }[] };
  cleanups.push(() => {
    try {
      rex(['kill', r.session_id]);
    } catch {
      /* gone */
    }
  });
  return { s: r.session_id, b: r.initial_windows[0]!.block_ids[0]! };
}

/** The editor on workflow `wf`, driven by real key and mouse events. */
async function editor(e: Env, size?: { columns: number; rows: number }) {
  const env = Object.fromEntries(Object.entries(e.env).filter(([k, v]) => v !== undefined && /^(REX_WF_|REX_SERVER|FAKE_|PATH|HOME|SHELL|TERM|USER|LANG)/.test(k))) as Record<string, string>;
  const { s, b } = session(`ux2 ${path.basename(e.dir)}`, [BIN, 'canvas', '--edit', 'wf'], e.repo, env, size);
  const text = () => rex(['capture', '-s', b, '-b', b]);
  const shows = (what: string | RegExp, ms = 10_000) =>
    waitFor(`${what} on screen`, () => (typeof what === 'string' ? text().includes(what) : what.test(text())), ms, 150).catch((err: Error) => {
      throw new Error(`${err.message}\n${text()}`);
    });
  /** The first cell of `what`, from the first row that has `after` on. */
  const find = (what: string, after = ''): Cell => {
    const lines = text().split('\n').map((l) => [...l]);
    const want = [...what];
    const from = lines.findIndex((l) => l.join('').includes(after));
    for (let y = Math.max(0, from); y < lines.length; y++)
      for (let x = 0; x + want.length <= lines[y]!.length; x++) if (want.every((c, i) => lines[y]![x + i] === c)) return { x, y };
    throw new Error(`${what} not on screen:\n${text()}`);
  };
  const ev = (action: 'press' | 'motion' | 'release', c: Cell) =>
    rex(['api', 'call', '-s', s, 'block.event', '-'], JSON.stringify({ session_id: s, block_id: b, event: { type: 'mouse', payload: { action, button: 'left', buttons: { left: action !== 'release' }, x: c.x, y: c.y } } }));
  const click = async (what: string | Cell, after?: string) => {
    if (typeof what === 'string') await shows(what);
    const c = typeof what === 'string' ? find(what, after) : what;
    ev('press', { x: c.x + 1, y: c.y });
    ev('release', { x: c.x + 1, y: c.y });
    await sleep(500); // never a double click with the next one
  };
  await shows('wf · editing', 20_000);
  const file = path.join(e.repo, '.rex-wf', 'workflows', 'wf.json');
  return {
    s, b, text, shows, find, click, file,
    type: (t: string) => rex(['send', '-s', b, '-b', b, t]),
    key: (k: string) => rex(['send-key', '-s', b, '-b', b, k]),
    saved: () => JSON.parse(fs.readFileSync(file, 'utf8')) as Wf,
  };
}
const edges = (wf: Wf) => wf.edges.map((x) => `${x.from}->${x.to}`);

const plain = { version: 1, name: 'wf', nodes: [{ id: 'start', type: 'start' }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'done' }] };

describe.skipIf(!ok)('UX.2 acceptance (isolated Rex)', () => {
  it('ux2.1 · steps are added, set up and routed in their forms, in one undo step each; the run follows them', async () => {
    const e = makeEnv('ux2', plain, { 'worker@1': { verdict: 'redo' }, worker: { verdict: 'done' } });
    const p = await editor(e);
    // The graph has the whole width; there is no toolbox and nothing on the bottom line but the keys.
    expect(p.text()).not.toContain('Add nodes');
    expect(p.find('○').x).toBeLessThan(19);

    // `+`: into the line after the selected step.
    p.type('+');
    await p.click('◉  Agent');
    await waitFor('agent inserted', () => edges(p.saved()).includes('start.out->agent_1'), 5000);
    const before = fs.readFileSync(p.file, 'utf8');

    // One click: its form. Name, permissions, a pasted prompt with a variable, a verdict that loops back.
    await p.click('agent_1');
    await p.shows('agent_1 · agent');
    for (const s of ['● New pane', '● Claude', '● Automatic', '[ Apply ]', '[ Cancel ]', '▸ Outputs & routing']) expect(p.text()).toContain(s);
    await p.click({ x: p.find('agent_1', 'Step name').x + 6, y: p.find('agent_1', 'Step name').y });
    p.type('\x15worker'); // Ctrl-U empties the box
    await p.click('○ Manual');
    await p.shows('● Manual');
    await p.click('Describe the task');
    p.type('\x15');
    p.type('\x1b[200~First line.\r\nSecond line for \x1b[201~');
    await p.shows('Second line for');
    await p.click('[ + Insert variable ]');
    await p.shows('Insert a variable into worker.prompt');
    p.type('run.input');
    p.key('enter');
    await p.shows('Second line for {{run.input}}');
    await p.click('▸ Outputs & routing');
    await p.click('[ + Add outcome ]');
    await p.click('outcome_1');
    p.type('\x15redo');
    await p.click('(pick a step)');
    await p.shows('Where redo goes');
    p.type('worker');
    p.key('enter');
    await p.shows('↺ at most');
    expect(fs.readFileSync(p.file, 'utf8')).toBe(before);
    await p.click('[ Apply ]');
    await waitFor('saved', () => p.saved().nodes.some((n) => n.id === 'worker'), 5000).catch((err: Error) => { throw new Error(`${err.message}\n${p.text()}`); });
    const node = p.saved().nodes.find((n) => n.id === 'worker')!;
    expect(node.prompt).toMatch(/First line\.\nSecond line for \{\{run\.input\}\}/);
    expect(node.verdicts).toEqual(['done', 'redo']);
    expect(node.agent).toMatchObject({ mode: 'manual' });
    expect(p.saved().edges.find((x) => x.from === 'worker.redo')).toMatchObject({ to: 'worker', loop: true, max_traversals: 3 });
    p.type('u');
    await waitFor('one undo takes it all back', () => fs.readFileSync(p.file, 'utf8') === before, 5000);
    p.type('U');
    await waitFor('redone', () => p.saved().nodes.some((n) => n.id === 'worker'), 5000);

    // The line: a label, then a click on that label for its limit.
    await p.click('worker');
    await p.click('▸ Outputs & routing');
    await p.shows('↺ at most');
    // Until the form is gone: an `x` right behind Escape would be read as Alt+x.
    await p.shows('[ Apply ]');
    p.key('escape');
    await waitFor('form closed', () => !p.text().includes('[ Apply ]'), 5000);
    p.type('x');
    await p.shows('Lines of worker');
    const row = p.find('worker.redo->worker');
    await p.click(row);
    await p.shows('Line worker.redo → worker');
    p.type('Once more');
    p.type('\x13'); // Ctrl-S applies
    await waitFor('label saved', () => p.saved().edges.find((x) => x.from === 'worker.redo')?.label === 'Once more', 5000);
    await sleep(500);
    await p.click('Once more');
    await p.shows('↺ at most');
    await p.click('3 ', '↺ at most');
    p.type('\x152');
    await p.click('[ Apply ]');
    await waitFor('limit saved', () => p.saved().edges.find((x) => x.from === 'worker.redo')?.max_traversals === 2, 5000);

    expect((await cli(e, ['validate', p.file])).code).toBe(0);
    cleanups.push(() => teardown(e, 'ux2'));
    const started = await cli(e, ['run', 'wf', '--input', 'the parser', '--run-id', 'ux2']);
    expect(started.code, started.stderr).toBe(0);
    await waitFor('run ended', () => events(e, 'ux2').some((x) => x.t === 'run_ended'), 60_000);
    expect(events(e, 'ux2').filter((x) => x.t === 'node_activated').map((x) => (x as { node: string }).node)).toEqual(['worker', 'worker']);
    const prompt = fs.readFileSync(path.join(e.repo, '.rex-wf', 'runs', 'ux2', 'nodes', 'worker', 'iter-1', 'prompt.md'), 'utf8');
    expect(prompt).toContain('Second line for the parser');
  }, 180_000);

  it('ux2.2 · an open pane is picked in the form: it gives the provider and the slot, never its id; Reuse picks an earlier step', async () => {
    const wf = {
      version: 1, name: 'wf', agents: { lead: { provider: 'claude' } },
      nodes: [{ id: 'start', type: 'start' }, { id: 'plan', type: 'agent', agent: 'lead', prompt: 'Plan' }, { id: 'code', type: 'agent', agent: 'lead', prompt: 'Code' }, { id: 'done', type: 'end' }],
      edges: [{ from: 'start.out', to: 'plan' }, { from: 'plan.done', to: 'code' }, { from: 'code.done', to: 'done' }],
    };
    const e = makeEnv('ux2-panes', wf);
    const agent = session('Reviewer', [process.execPath, '-e', "process.stdout.write('\\x1b]7501;state=idle:app=codex\\x07ready'); setInterval(() => {}, 1e9)"], e.dir, { PATH: process.env.PATH! });
    const p = await editor(e, { columns: 170, rows: 45 }); // wide: the form is a drawer beside the graph
    await p.click('code');
    await p.shows('code · agent');
    expect(p.find('code · agent').x).toBeGreaterThan(80);
    expect(p.text()).toContain('│ ◉ plan'); // the graph is still there
    await p.click('○ Reuse earlier step');
    await p.shows('[ plan ▾ ]');
    await p.click('[ Apply ]');
    await waitFor('reuse saved', () => p.saved().nodes.find((n) => n.id === 'code')!.session === 'reuse:plan', 5000);

    await p.click('plan');
    await p.shows('plan · agent');
    await p.click('○ Existing pane');
    await p.shows(/○ .*Reviewer/, 15_000);
    const row = p.text().split('\n').findIndex((l) => /○ .*Reviewer/.test(l));
    expect(p.text()).not.toMatch(/Permissions|Workspace & conversation/);
    await p.click({ x: [...p.text().split('\n')[row]!].lastIndexOf('○') + 2, y: row });
    await p.shows(/● .*Reviewer/);
    await p.click('[ Apply ]');
    await waitFor('pane saved', () => p.saved().nodes.find((n) => n.id === 'plan')!.target === 'attach', 5000);
    expect(p.saved().nodes.find((n) => n.id === 'plan')!.slot).toBe('reviewer');
    expect(p.text()).toContain('run with --bind reviewer=');
    expect(fs.readFileSync(p.file, 'utf8')).not.toContain(agent.b);
    const agents = JSON.stringify(p.saved().agents);
    expect(agents).toContain('codex');
  }, 120_000);
});
