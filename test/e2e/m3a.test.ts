/**
 * M3a acceptance (IMPLEMENTATION_PLAN §M3a): author a 5-node workflow with a loop and a gate from
 * scratch inside `rex-wf canvas --edit`, validate, run it, and undo an `L` auto-layout. Driven by
 * key presses and an injected mouse drag (block.event) on the isolated Rex server.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BIN, SERVER, events, ipc, isolatedServerOk, makeEnv, teardown, waitFor } from './harness.ts';

const ok = isolatedServerOk();
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const rex = (args: string[], input?: string) => execFileSync('rex', ['-S', SERVER, '--autostart=false', ...args], { encoding: 'utf8', input, timeout: 15_000 });
const capture = (b: string) => rex(['capture', '-s', b, '-b', b]);
const typeKeys = (b: string, text: string) => rex(['send', '-s', b, '-b', b, text]);
const press = (b: string, ...keys: string[]) => rex(['send-key', '-s', b, '-b', b, ...keys]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const mouse = (session: string, b: string, action: 'press' | 'motion' | 'release', x: number, y: number) =>
  rex(['api', 'call', '-s', session, 'block.event', '-'], JSON.stringify({ session_id: session, block_id: b, event: { type: 'mouse', payload: { action, button: 'left', buttons: { left: action !== 'release' }, x, y } } }));

/** Selected node id: first word of the line under the ──── rule. */
function selected(b: string): string {
  const lines = capture(b).split('\n');
  const i = lines.findLastIndex((l) => /^─{20,}/.test(l));
  return (lines[i + 1] ?? '').trim().split(/\s+/)[0] ?? '';
}

async function select(b: string, id: string): Promise<void> {
  for (let i = 0; i < 12; i++) {
    if (selected(b) === id) return;
    press(b, 'tab');
    await sleep(200);
  }
  throw new Error(`could not select ${id}:\n${capture(b)}`);
}

/** In connect mode: Tab the target cursor onto `id`, then Enter. */
async function target(b: string, id: string): Promise<void> {
  for (let i = 0; i < 12; i++) {
    const m = capture(b).match(/Connect \S+ → (\S+)/);
    if (m?.[1] === id) {
      press(b, 'enter');
      await sleep(250);
      return;
    }
    press(b, 'tab');
    await sleep(200);
  }
  throw new Error(`could not target ${id}:\n${capture(b)}`);
}

/** Screen cell where a node's name starts, from the captured screen. */
function titleCell(b: string, id: string): { x: number; y: number } {
  const lines = capture(b).split('\n');
  for (let y = 0; y < lines.length; y++) {
    const row = [...lines[y]!];
    const x = row.findIndex((_, i) => row.slice(i, i + id.length).join('') === id && !/\w/.test(row[i - 1] ?? ' ') && !/\w/.test(row[i + id.length] ?? ' '));
    if (x >= 0) return { x, y };
  }
  throw new Error(`${id} not on screen`);
}

describe.skipIf(!ok)('M3a acceptance (isolated Rex server)', () => {
  it('authors start→agent→shell→gate→end with two loops, validates, undoes and redoes, and runs it', async () => {
    const e = makeEnv('m3a', { version: 1, name: 'wf', nodes: [{ id: 'start', type: 'start' }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'done' }] }, { agent_1: { delay: 0.3 } });
    const file = path.join(e.repo, '.rex-wf', 'workflows', 'mine.json');
    const env = Object.fromEntries(Object.entries(e.env).filter(([k, v]) => v !== undefined && /^(REX_WF_|REX_SERVER|FAKE_|PATH|HOME|SHELL|TERM|USER|LANG)/.test(k))) as Record<string, string>;
    const out = rex(['api', 'call', 'session.create', '-'], JSON.stringify({
      label: `m3a ${path.basename(e.dir)}`,
      initial_windows: [{ window_label: 'edit', layout: { block: { flavor: 'com.superlogical.terminal.shell', label: 'editor', options: { command: [BIN, 'canvas', '--edit', 'mine'], cwd: e.repo, env, size: { columns: 180, rows: 45 }, exit: { on_completion: false } } } } }],
    }));
    const r = JSON.parse(out) as { session_id: string; initial_windows?: { block_ids: string[] }[] };
    const session = r.session_id;
    const ed = r.initial_windows![0]!.block_ids[0]!;
    cleanups.push(() => {
      try {
        rex(['kill', session]);
      } catch {
        /* gone */
      }
    });
    await waitFor('editor up', () => capture(ed).includes('editing mine.json'), 20_000);
    expect(fs.existsSync(file)).toBe(true);

    // Replace start → done with: start → agent_1 → command_1 → gate_1 → done, plus two loops.
    await select(ed, 'start');
    typeKeys(ed, 'x'); // its one line, start.out->done
    await waitFor('form of the line', () => capture(ed).includes('[ Delete line ]'), 5000);
    const del = titleCell(ed, '[ Delete line ]');
    mouse(session, ed, 'press', del.x + 3, del.y);
    mouse(session, ed, 'release', del.x + 3, del.y);
    await waitFor('line deleted', () => capture(ed).includes('deleted start.out->done'), 5000);
    for (const k of ['1', '4', '7']) {
      typeKeys(ed, 'a');
      await sleep(200);
      typeKeys(ed, k); // agent, command, gate
      await sleep(300);
    }
    const connect = async (from: string, portKey: string | null, to: string, loop = false) => {
      await select(ed, from);
      typeKeys(ed, 'c');
      await sleep(250);
      if (portKey) {
        typeKeys(ed, portKey);
        await sleep(250);
      }
      await target(ed, to);
      if (loop) {
        // The form of the new line, on its limit; 3 is fine.
        await waitFor('loop form', () => /at most +3 +times, then/.test(capture(ed)), 5000);
        press(ed, 'escape');
        await waitFor('loop form closed', () => !capture(ed).includes('times, then'), 5000);
      }
    };
    await connect('start', null, 'agent_1');
    await connect('agent_1', '1', 'command_1'); // done
    await connect('command_1', '1', 'gate_1'); // ok
    await connect('command_1', '2', 'agent_1', true); // fail ↺
    await connect('gate_1', '1', 'done'); // approved
    await connect('gate_1', '2', 'agent_1', true); // rejected ↺
    const saved = () => JSON.parse(fs.readFileSync(file, 'utf8')) as { nodes: { id: string; ui?: { x: number; y: number } }[]; edges: { from: string; to: string; loop?: boolean; max_traversals?: number }[] };
    await waitFor('six edges saved', () => saved().edges.length === 6, 5000);
    expect(saved().nodes.map((n) => n.id).sort()).toEqual(['agent_1', 'command_1', 'done', 'gate_1', 'start']);
    expect(saved().edges.filter((x) => x.loop).map((x) => `${x.from}->${x.to}`).sort()).toEqual(['command_1.fail->agent_1', 'gate_1.rejected->agent_1']);
    expect(saved().edges.find((x) => x.loop)!.max_traversals).toBe(3);

    // Mouse: a node with no sibling has no other place to go: dragging it changes nothing on disk.
    const text = () => fs.readFileSync(file, 'utf8');
    const before = text();
    const c = titleCell(ed, 'gate_1');
    mouse(session, ed, 'press', c.x, c.y);
    for (let i = 1; i <= 6; i++) mouse(session, ed, 'motion', c.x + i, c.y + (i > 4 ? 2 : 0));
    mouse(session, ed, 'release', c.x + 6, c.y + 2);
    await sleep(500);
    expect(text()).toBe(before);
    expect(saved().nodes.every((n) => !n.ui)).toBe(true);

    // Validate.
    typeKeys(ed, 'V');
    await waitFor('valid', () => capture(ed).includes('valid ✓'), 5000);
    execFileSync(BIN, ['validate', file], { cwd: e.repo, env: e.env, encoding: 'utf8' });

    // Undo takes the last connection back; redo restores the file.
    typeKeys(ed, 'u');
    await waitFor('undo saved', () => saved().edges.length === 5, 5000);
    typeKeys(ed, 'U');
    await waitFor('redo saved', () => text() === before, 5000);

    // Run it from the editor (R → task input → preview confirmation (M5b) → a split runs `rex-wf run`).
    typeKeys(ed, 'R');
    await waitFor('run prompt', () => capture(ed).includes('Run it: task input'), 5000);
    typeKeys(ed, 'make it so');
    press(ed, 'enter');
    await waitFor('launch confirmation', () => capture(ed).includes('[Enter/S] start'), 10_000);
    press(ed, 'enter');
    const runsDir = path.join(e.repo, '.rex-wf', 'runs');
    const runId = await waitFor('run created', () => (fs.existsSync(runsDir) ? fs.readdirSync(runsDir)[0] : undefined), 30_000);
    cleanups.push(() => teardown(e, runId));
    // The run pane must inherit the editor's rex-wf environment (fake agent, test state dir).
    const spawned = await waitFor('agent spawned', () => events(e, runId).find((x) => x.t === 'spawn_done'), 30_000);
    expect((spawned as { argv: string[] }).argv[0]).toMatch(/fake-agent\.mjs$/);
    await waitFor('gate pending', () => events(e, runId).some((x) => x.t === 'node_activated' && x.node === 'gate_1'), 60_000);
    expect(ipc<{ ok: boolean }>(e, 'gate_decide', { run_id: runId, node: 'gate_1', iter: 1, choice: 'approved', note: null, confirm_sha: null }).ok).toBe(true);
    await waitFor('run ended', () => events(e, runId).find((x) => x.t === 'run_ended'), 30_000);
    expect(events(e, runId).find((x) => x.t === 'run_ended')).toMatchObject({ outcome: 'completed', end_node: 'done' });
    const order = events(e, runId).filter((x) => x.t === 'node_activated').map((x) => (x as { node: string }).node);
    expect(order).toEqual(['agent_1', 'command_1', 'gate_1']);
  }, 180_000);
});
