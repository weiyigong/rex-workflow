/**
 * M3b acceptance (automatable half, IMPLEMENTATION_PLAN §M3b): `g` toggles cells ↔ pixels instantly,
 * pixel mode keeps every label as crisp cell text while sprites replace borders and edge lines, and a
 * node with 3 connected edges drags in pixel mode. Whether the sprites *look* right needs a human
 * (M0-4): Kitty images do not appear in `rex capture`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BIN, SERVER, isolatedServerOk, makeEnv, waitFor } from './harness.ts';

const ok = isolatedServerOk();
const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

const rex = (args: string[], input?: string) => execFileSync('rex', ['-S', SERVER, '--autostart=false', ...args], { encoding: 'utf8', input, timeout: 15_000 });
const capture = (b: string) => rex(['capture', '-s', b, '-b', b]);
const typeKeys = (b: string, text: string) => rex(['send', '-s', b, '-b', b, text]);
const mouse = (session: string, b: string, action: 'press' | 'motion' | 'release', x: number, y: number) =>
  rex(['api', 'call', '-s', session, 'block.event', '-'], JSON.stringify({ session_id: session, block_id: b, event: { type: 'mouse', payload: { action, button: 'left', buttons: { left: action !== 'release' }, x, y } } }));

const WF = {
  version: 1,
  name: 'pix',
  agents: { claude: { provider: 'claude' } },
  nodes: [
    { id: 'start', type: 'start', ui: { x: 16, y: 40 } },
    { id: 'hub', type: 'agent', agent: 'claude', prompt: 'p', verdicts: ['a', 'b'], ui: { x: 200, y: 40 } },
    { id: 'left', type: 'end', ui: { x: 420, y: 20 } },
    { id: 'right', type: 'end', ui: { x: 420, y: 160 } },
  ],
  edges: [
    { from: 'start.out', to: 'hub' },
    { from: 'hub.a', to: 'left' },
    { from: 'hub.b', to: 'right' },
  ],
};

describe.skipIf(!ok)('M3b acceptance (isolated Rex server)', () => {
  it('g toggles pixels; text stays in cells; a 3-edge node drags in pixel mode; g back restores cells', async ({ task }) => {
    const e = makeEnv('m3b', { version: 1, name: 'wf', nodes: [{ id: 'start', type: 'start' }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'done' }] }, {}, {}, (repo) =>
      fs.writeFileSync(path.join(repo, '.rex-wf', 'workflows', 'pix.json'), JSON.stringify(WF, null, 2)),
    );
    const file = path.join(e.repo, '.rex-wf', 'workflows', 'pix.json');
    const env = Object.fromEntries(Object.entries(e.env).filter(([k, v]) => v !== undefined && /^(REX_WF_|REX_SERVER|FAKE_|PATH|HOME|TERM|LANG)/.test(k))) as Record<string, string>;
    const r = JSON.parse(
      rex(['api', 'call', 'session.create', '-'], JSON.stringify({ label: `m3b ${path.basename(e.dir)}`, initial_windows: [{ window_label: 'edit', layout: { block: { flavor: 'com.superlogical.terminal.shell', label: 'editor', options: { command: [BIN, 'canvas', '--edit', 'pix'], cwd: e.repo, env, size: { columns: 160, rows: 40 }, exit: { on_completion: false } } } } }] })),
    ) as { session_id: string; initial_windows: { block_ids: string[] }[] };
    const session = r.session_id;
    const ed = r.initial_windows[0]!.block_ids[0]!;
    cleanups.push(() => {
      try {
        rex(['kill', session]);
      } catch {
        /* gone */
      }
    });
    await waitFor('editor up', () => capture(ed).includes('pix · editing'), 20_000);
    const borders = () => (capture(ed).match(/[╭╮╰╯]/g) ?? []).length;
    expect(borders()).toBeGreaterThan(0);
    /** Both ends are there, each in its own place: markers have no name to tell them by. */
    const bothEnds = () => {
      const graph = capture(ed).trimEnd().split('\n').slice(2, -2);
      const ends = graph.flatMap((l, y) => [...l].flatMap((c, x) => (c === '◎' ? [{ x, y }] : [])));
      expect(ends).toHaveLength(2);
      expect(ends[0]!.x).toBe(ends[1]!.x); // `left` and `right` are 140 px apart, one above the other
      expect(ends[1]!.y).toBeGreaterThan(ends[0]!.y + 2);
    };
    bothEnds();

    const t0 = Date.now();
    typeKeys(ed, 'g');
    const msg = await waitFor('toggle message', () => capture(ed).match(/pixel tier \(g: back to cells\)|pixel tier unavailable/)?.[0], 5000);
    expect(Date.now() - t0).toBeLessThan(3000); // "instant" from the user's side (CLI round-trips included)
    if (msg.startsWith('pixel tier unavailable')) {
      task.meta.unexercised = 'the pixel tier: the editor says that it is unavailable on this server, so there are cells only (decoupled tier)';
      return;
    }

    // Pixel mode: borders and edge lines are sprites; every label is still cell text.
    await waitFor('borders gone', () => borders() === 0, 5000);
    const screen = capture(ed);
    for (const text of ['○', '◉ hub', '◎']) expect(screen).toContain(text);
    const graph = screen.trimEnd().split('\n').slice(2, -2).join('\n'); // between the header and the info line
    expect(graph).toContain('◉ hub');
    bothEnds();
    expect(graph).not.toMatch(/[─│┌┐└┘▶▲]{2,}|[─│]/);

    // Drag `hub` (3 connected edges) six columns right.
    const lines = screen.split('\n');
    const y = lines.findIndex((l) => l.includes('◉ hub'));
    // '◉ hub', not the first '◉': the M6 toolbox's '◉ Agent' row must never be mistaken for it.
    const cps = [...lines[y]!];
    const x = cps.findIndex((_, i) => cps.slice(i, i + 5).join('') === '◉ hub');
    mouse(session, ed, 'press', x, y);
    for (let i = 1; i <= 6; i++) mouse(session, ed, 'motion', x + i, y);
    mouse(session, ed, 'release', x + 6, y);
    await waitFor('drag saved', () => (JSON.parse(fs.readFileSync(file, 'utf8')).nodes.find((n: { id: string }) => n.id === 'hub').ui.x as number) === 200 + 6 * 8, 5000);

    typeKeys(ed, 'g');
    await waitFor('cells back', () => capture(ed).includes('cells tier (g: pixels)') && borders() > 0, 5000);
  }, 90_000);
});
