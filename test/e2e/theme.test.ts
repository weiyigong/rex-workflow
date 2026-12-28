/**
 * The theme changes under an open canvas on the isolated Rex server (`set_theme`), which keeps the focus all
 * the while: Rex reports it (mode 2031), and text and sprites are drawn in the new colours. `rex capture`
 * shows no images, so the sprites are read from the bytes that the canvas wrote (`script` keeps them).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { generateWorkflow } from '../../src/cli/new.ts';
import { palette } from '../../src/canvas/renderer.ts';
import { BIN, SERVER, isolatedServerOk, makeEnv, recorded, waitFor } from './harness.ts';

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

const rex = (args: string[], input?: string) => execFileSync('rex', ['-S', SERVER, '--autostart=false', ...args], { encoding: 'utf8', input, timeout: 15_000 });
const THEMES = { dark: { background: '#1e1e22', foreground: '#dcdcdc' }, light: { background: '#faf9f5', foreground: '#141413' } };
type Look = keyof typeof THEMES;

function open(name: string, args: string[], extra: Record<string, string>) {
  const e = makeEnv(name, generateWorkflow('solo'));
  const log = path.join(e.dir, 'canvas.bytes');
  const env = { ...Object.fromEntries(Object.entries(e.env).filter(([k, v]) => v !== undefined && /^(REX_WF_|REX_SERVER|PATH|HOME|SHELL|TERM|USER|LANG)/.test(k))), REX_WF_REDUCE_MOTION: '1', ...extra };
  const r = JSON.parse(rex(['api', 'call', 'session.create', '-'], JSON.stringify({
    label: name,
    initial_windows: [{ window_label: 'canvas', layout: { block: { flavor: 'com.superlogical.terminal.shell', label: 'canvas', options: {
      command: recorded(log, [BIN, ...args]), cwd: e.repo, env, size: { columns: 160, rows: 45 }, exit: { on_completion: false },
    } } } }],
  }))) as { session_id: string; initial_windows: { block_ids: string[] }[] };
  cleanups.push(() => {
    try {
      rex(['kill', r.session_id]);
    } catch {
      /* gone */
    }
  });
  const b = r.initial_windows[0]!.block_ids[0]!;
  const bytes = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');
  return {
    text: () => rex(['capture', '-s', b, '-b', b]),
    type: (t: string) => rex(['send', '-s', b, '-b', b, t]),
    set: (look: Look) => rex(['api', 'call', 'com.superlogical.terminal.set_theme', '-'], JSON.stringify({ session_id: r.session_id, block_id: b, args: THEMES[look] })),
    mark: () => bytes().length,
    since: (mark: number) => bytes().slice(mark),
  };
}

/** How bright each image in `bytes` is where it is filled, 0 to 255: only the card of the selected step is. */
function fills(bytes: string): number[] {
  const out: number[] = [];
  let data = '';
  let size = 0;
  for (const [, keys, chunk] of bytes.matchAll(/\x1b_G([^;\x1b]*);([^\x1b]*)\x1b\\/g)) {
    const k = new Map(keys!.split(',').map((kv) => kv.split('=') as [string, string]));
    if (k.has('s')) [data, size] = ['', Number(k.get('s')) * Number(k.get('v'))];
    if (!size) continue; // the probe
    data += chunk;
    if (k.get('m') === '1') continue;
    const px = inflateSync(Buffer.from(data, 'base64'));
    let [n, sum] = [0, 0];
    for (let i = 0; i < px.length; i += 4) if (px[i + 3] === 255) (n++, (sum += 0.2126 * px[i]! + 0.7152 * px[i + 1]! + 0.0722 * px[i + 2]!));
    if (n > size * 0.3) out.push(sum / n);
    size = 0;
  }
  return out;
}

describe.skipIf(!isolatedServerOk())('A theme that changes under an open canvas (isolated Rex)', { timeout: 90_000 }, () => {
  it.each([
    ['the monitor', ['demo'], '1', 'Test failed'],
    ['the editor', ['canvas', '--edit', 'wf'], '1', '· editing'],
    ['the monitor', ['demo'], '0', 'Test failed'],
  ] as const)('%s (%s) redraws in the new colours, dark and light and back, in focus (REX_WF_PIXELS=%s)', async (_name, args, pixels, ready) => {
    const p = open(`theme-${args[0]}-${pixels}`, [...args], { REX_WF_PIXELS: pixels });
    await waitFor('the canvas', () => p.text().includes(ready), 30_000, 150);
    expect(p.since(0)).toContain('\x1b[?2031h');
    p.type('\x1b[I'); // in focus, and never out of it again
    p.set('dark');
    await new Promise((r) => setTimeout(r, 1000));
    p.type(args[0] === 'demo' ? '\x1b[D' : '\t'); // a step is selected
    await new Promise((r) => setTimeout(r, 1000));
    const screen = p.text();
    for (const look of ['light', 'dark', 'light'] as const) {
      const from = p.mark();
      p.set(look);
      const [now, old] = [palette(look === 'dark'), palette(look !== 'dark')];
      await waitFor(`${look} text`, () => p.since(from).includes(now.fg), 5000, 50);
      await new Promise((r) => setTimeout(r, 500));
      const wrote = p.since(from);
      expect(wrote).not.toContain(old.fg);
      const lit = fills(wrote);
      if (pixels === '1') expect(lit.length).toBeGreaterThanOrEqual(1);
      else expect(wrote).not.toContain('\x1b_G');
      for (const l of lit) look === 'dark' ? expect(l).toBeLessThan(100) : expect(l).toBeGreaterThan(180);
      expect(p.text()).toBe(screen); // the report typed nothing, and no text moved
    }
    p.type('q');
    await waitFor('the end', () => p.since(0).includes('\x1b[?2031l'), 10_000, 100);
  });
});
