/** UX.7: the one Rex file viewer beside a canvas, against a Rex that answers when the test says so. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type FilePick, FileViewerCoordinator, type FileViewerOptions, RELOAD_MS, refusalText } from '../../src/canvas/fileViewer.ts';
import { RexClient, RexError, type ViewerAnswer } from '../../src/engine/rexClient.ts';
import { NOW, Run, gatedRun, key, openRun } from './helpers/calm.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const pick = (step: string, ...files: string[]): FilePick => ({ step, index: 0, items: files.map((f) => ({ name: f, path: `/run/${step}/${f}` })) });
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

/** A Rex with its viewers. `answer`: what the next calls say; `hold`: they wait until `go()`. */
function rex(o: { offers?: boolean | Error; answer?: (method: string, file: string) => ViewerAnswer } = {}) {
  const calls: string[] = [];
  const open = new Set<string>();
  let made = 0;
  let gate: (() => void)[] | null = null;
  const wait = () => (gate ? new Promise<void>((r) => gate!.push(r)) : Promise.resolve());
  const t = {
    calls, open,
    hold: () => void (gate = []),
    go: async () => { const g = gate ?? []; gate = null; g.forEach((r) => r()); await flush(); },
    offers: vi.fn(async () => { if (o.offers instanceof Error) throw o.offers; return o.offers ?? true; }),
    newFileViewer: async (beside: string) => { await wait(); const id = `block:v${++made}`; open.add(id); calls.push(`new ${beside}`); return id; },
    viewerOpen: async (id: string, items: readonly { name: string }[], index: number): Promise<ViewerAnswer> => {
      calls.push(`open ${id} ${items.map((i) => i.name).join(',')} #${index}`);
      await wait();
      return !open.has(id) ? { status: 'closed' } : (o.answer?.('open', items[index]!.name) ?? { status: 'ok' });
    },
    viewerReload: async (id: string): Promise<ViewerAnswer> => {
      calls.push(`reload ${id}`);
      await wait();
      return !open.has(id) ? { status: 'closed' } : (o.answer?.('reload', '') ?? { status: 'ok' });
    },
    closeBlock: async (id: string) => { calls.push(`close ${id}`); open.delete(id); },
  };
  return t;
}

function viewer(r = rex(), o: Partial<FileViewerOptions> = {}) {
  const clock = { now: 0 };
  const stamps = new Map<string, number>();
  const blocks: (string | null)[] = [];
  const v = new FileViewerCoordinator({ rex: r, beside: 'block:me', now: () => clock.now, stamp: (f) => String(stamps.get(f) ?? 0), onBlock: (b) => blocks.push(b), ...o });
  const grow = (f: string) => stamps.set(f, (stamps.get(f) ?? 0) + 1);
  return { r, v, clock, blocks, grow };
}

describe('one viewer', () => {
  it('opens beside the canvas with the first pick, and shows every later one in the same block', async () => {
    const { r, v, blocks } = viewer();
    expect(r.calls).toEqual([]);
    expect(await v.pick(pick('coder', 'output.md', 'diff.patch'))).toEqual({ status: 'shown' });
    expect(await v.pick({ ...pick('test', 'shell.log', 'prompt.md'), index: 1 })).toEqual({ status: 'shown' });
    expect(r.calls).toEqual(['new block:me', 'open block:v1 output.md,diff.patch #0', 'open block:v1 shell.log,prompt.md #1']);
    expect([v.block, v.file, blocks]).toEqual(['block:v1', '/run/test/prompt.md', ['block:v1']]);
    expect(r.offers).toHaveBeenCalledTimes(1);
  });

  it('goes on in one that was kept from before', async () => {
    const r = rex();
    r.open.add('block:old');
    const { v, blocks } = viewer(r, { block: 'block:old' });
    await v.pick(pick('coder', 'output.md'));
    expect(r.calls).toEqual(['open block:old output.md #0']);
    expect(blocks).toEqual([]);
  });

  it('merges picks that come fast: the last one is what stays, whatever Rex answers when', async () => {
    const { r, v } = viewer();
    r.hold();
    const all = ['a', 'b', 'c', 'd'].map((f) => v.pick(pick('s', f)));
    await flush();
    await r.go();
    expect((await Promise.all(all)).map((x) => x.status)).toEqual(['merged', 'merged', 'merged', 'shown']);
    expect(r.calls).toEqual(['new block:me', 'open block:v1 d #0']);

    r.calls.length = 0;
    r.hold();
    const slow = v.pick(pick('s', 'slow'));
    await flush();
    const next = [v.pick(pick('s', 'x')), v.pick(pick('s', 'last'))];
    await r.go();
    expect([(await slow).status, ...(await Promise.all(next)).map((x) => x.status)]).toEqual(['shown', 'merged', 'shown']);
    expect(r.calls).toEqual(['open block:v1 slow #0', 'open block:v1 last #0']);
    expect(v.file).toBe('/run/s/last');
  });
});

describe('a file that is being written', () => {
  const LOG = '/run/test/shell.log';

  it('is read again at most once a second, only while it grows, and not once its step is over', async () => {
    let live = true;
    const { r, v, clock, grow } = viewer(rex(), { live: (f) => live && f === LOG });
    await v.pick(pick('test', 'shell.log'));
    r.calls.length = 0;
    for (; clock.now < 5000; clock.now += 100) {
      if (clock.now < 3000) grow(LOG);
      await v.tick();
    }
    const n = r.calls.length;
    expect(r.calls.every((c) => c === 'reload block:v1')).toBe(true);
    expect(n).toBeGreaterThanOrEqual(3);
    expect(n).toBeLessThanOrEqual(5000 / RELOAD_MS);
    expect(v.behind).toBe(false);

    live = false;
    grow(LOG);
    clock.now += 5000;
    await v.tick();
    expect(r.calls).toHaveLength(n);
    expect(v.behind).toBe(true); // the Inspector says so
  });

  it('is left alone once another file is picked, or while an answer is still to come', async () => {
    const { r, v, clock, grow } = viewer(rex(), { live: (f) => f === LOG });
    await v.pick(pick('test', 'shell.log'));
    grow(LOG);
    clock.now += RELOAD_MS;
    r.hold();
    const first = v.tick();
    clock.now += RELOAD_MS;
    grow(LOG);
    await v.tick();
    await r.go();
    await first;
    expect(r.calls.filter((c) => c.startsWith('reload'))).toHaveLength(1);
    await v.pick(pick('coder', 'output.md'));
    r.calls.length = 0;
    grow(LOG);
    clock.now += 10 * RELOAD_MS;
    await v.tick();
    expect(r.calls).toEqual([]);
  });
});

describe('what does not work out', () => {
  it('a refused file: the old one stays, and both are named with their steps', async () => {
    const { r, v } = viewer(rex({ answer: (_, f) => (f === 'gone.md' ? { status: 'refused', why: 'cannot open gone.md' } : { status: 'ok' }) }));
    await v.pick(pick('coder', 'output.md'));
    expect(await v.pick(pick('reviewer', 'gone.md'))).toEqual({ status: 'refused' });
    const said = refusalText(v.refused!);
    expect(said.asked).toBe('Rex cannot show gone.md of reviewer: cannot open gone.md');
    expect(said.stays).toBe('Still shown: output.md of coder');
    expect(said.line).toContain('gone.md of reviewer · still shown: output.md of coder');
    expect([v.file, v.block]).toEqual(['/run/coder/output.md', 'block:v1']);
    await v.pick(pick('reviewer', 'output.md'));
    expect(v.refused).toBeNull();
    expect(r.calls.filter((c) => c.startsWith('new'))).toHaveLength(1);
  });

  it('a first file that is refused leaves no empty pane behind', async () => {
    const { r, v } = viewer(rex({ answer: () => ({ status: 'refused', why: 'no' }) }));
    expect(await v.pick(pick('coder', 'gone.md'))).toEqual({ status: 'refused' });
    expect([r.calls.at(-1), v.block]).toEqual(['close block:v1', null]);
    expect(refusalText(v.refused!).stays).toBe('Nothing else is open in the viewer');
  });

  it('one that the user closed stays closed until the next pick', async () => {
    const LOG = '/run/test/shell.log';
    const { r, v, clock, grow, blocks } = viewer(rex(), { live: () => true });
    await v.pick(pick('test', 'shell.log'));
    r.open.clear();
    for (let i = 0; i < 5; i++) {
      grow(LOG);
      clock.now += 2 * RELOAD_MS;
      await v.tick();
    }
    expect(r.calls).toEqual(['new block:me', 'open block:v1 shell.log #0', 'reload block:v1']);
    expect([v.block, v.file, blocks]).toEqual([null, null, ['block:v1', null]]);
    expect(await v.pick(pick('test', 'shell.log'))).toEqual({ status: 'shown' });
    expect(v.block).toBe('block:v2');
    // Closed, and nothing noticed yet.
    r.open.clear();
    expect(await v.pick(pick('test', 'shell.log'))).toEqual({ status: 'shown' });
    expect([v.block, [...r.open]]).toEqual(['block:v3', ['block:v3']]);
  });

  it('a Rex without such viewers is asked once; one that does not answer is asked again', async () => {
    const none = viewer(rex({ offers: false }));
    for (let i = 0; i < 3; i++) expect(await none.v.pick(pick('s', 'a'))).toEqual({ status: 'unavailable', why: '' });
    expect(none.r.offers).toHaveBeenCalledTimes(1);
    expect(none.r.calls).toEqual([]);
    const down = viewer(rex({ offers: new Error('no server\nmore') }));
    for (let i = 0; i < 2; i++) expect(await down.v.pick(pick('s', 'a'))).toEqual({ status: 'unavailable', why: 'no server' });
    expect(down.r.offers).toHaveBeenCalledTimes(2);
  });
});

describe('how Rex is called', () => {
  const client = (run: (args: string[]) => string) => {
    const calls: string[][] = [];
    const c = new RexClient() as any;
    c.run = async (args: string[]) => (calls.push(args), run(args));
    return { c: c as RexClient, calls };
  };
  const refuse = (stderr: string) => () => { throw new RexError(['block', 'call'], stderr); };

  it('asks for the split and the files as Rex wants them', async () => {
    const { c, calls } = client((a) => (a[1] === 'new' ? '{"block_ids":["block:v"]}' : a[1] === 'types' ? '{"creators":[{"flavors":null},{"flavors":[{"flavor":"com.superlogical.viewer.file"}]}]}' : '{}'));
    expect(await c.offers('com.superlogical.viewer.file')).toBe(true);
    expect(await c.offers('com.superlogical.viewer.other')).toBe(false);
    expect(await c.newFileViewer('block:me')).toBe('block:v');
    expect(await c.viewerOpen('block:v', [{ name: 'a.md', path: '/a.md' }], 0)).toEqual({ status: 'ok' });
    expect(calls.slice(2)).toEqual([
      ['block', 'new', '-s', 'block:me', '-b', 'block:me', '--split=right', '--ratio', '40', '--focus=false', '--json', 'com.superlogical.viewer.file'],
      ['block', 'call', '-s', 'block:v', '-b', 'block:v', 'open', '{"items":[{"kind":"file","name":"a.md","path":"/a.md"}],"index":0}'],
    ]);
  });

  it('tells a refusal from a viewer that is gone, and from anything else', async () => {
    const gone = client(refuse('Error: block target "block:v" not found: session scope: no open block has ID "block:v"'));
    expect(await gone.c.viewerReload('block:v')).toEqual({ status: 'closed' });
    const no = client(refuse('Error: stream response "control-4" failed: cannot open gone.md: stat /x/gone.md: no such file or directory (status=403 code=refused)'));
    expect(await no.c.viewerOpen('block:v', [], 0)).toEqual({ status: 'refused', why: 'cannot open gone.md: no such file or directory' });
    await expect(client(refuse('Error: conflict (status=409 code=conflict)')).c.viewerReload('block:v')).rejects.toThrow();
    expect(await client(() => '{"declined":true}').c.viewerOpen('block:v', [], 0)).toMatchObject({ status: 'refused' });
  });
});

describe('in the canvas', () => {
  let dir: string;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    vi.stubEnv('REX_BLOCK', 'block:me');
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-viewer-'));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true });
  });

  function canvas(r = rex(), size: [number, number] = [140, 40]) {
    const run: Run = gatedRun();
    const file = (id: string, name: string) => {
      const f = path.join(dir, 'nodes', id, 'iter-4', name);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, name === 'diff.patch' ? 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1,2 @@\n-a\n+b\n+c\n' : 'text\n');
      return f;
    };
    Object.assign(run.node('coder_1'), { artifact: file('coder_1', 'output.md'), artifacts: [file('coder_1', 'diff.patch')] });
    Object.assign(run.node('coder_2'), { artifact: file('coder_2', 'output.md') });
    Object.assign(run.node('review_gate'), { choices: [{ id: 'retry', label: 'Send back', note: 'required', landing: false }], artifact: file('review_gate', 'gate.md') });
    const t = openRun(run, ...size, { inspector: true });
    const floated: unknown[] = [];
    t.a.rex = { ...r, openBlocks: async () => new Set(), sessionOf: async () => 's', listBlocks: async () => [{ block_id: 'block:me', window_id: 'w' }], newFloating: async (...x: unknown[]) => void floated.push(x) };
    t.a.live = true;
    return { ...t, r, floated, run };
  }

  it('shows a file that is picked, and nothing else that is done with the graph touches it', async () => {
    const t = canvas();
    t.a.select('coder_1');
    await t.press(key('tab'), key('down'), key('enter'));
    await flush();
    expect(t.r.calls).toEqual(['new block:me', 'open block:v1 output.md,diff.patch #1']);
    expect(t.a.mode.kind).toBe('inspect'); // the keyboard stays where it is
    await t.press(key('esc'), key('left'), key('right'), key('down'), 'a', 'i', 'i', 'L', key('down'), 'L', key('esc'));
    const [b, area] = [t.a.seen.boxes.get('coder_2'), t.a.graphRect()];
    t.click(b.x - t.a.view.ox + area.x + 3, b.y - t.a.view.oy + area.y + 1);
    await flush();
    expect(t.a.view.selected).toBe('coder_2');
    expect(t.r.calls).toHaveLength(2);
    await t.press('v');
    await flush();
    expect(t.r.calls.at(-1)).toBe('open block:v1 output.md #0');
    expect(t.floated).toEqual([]);
  });

  it('says in the Inspector and under the graph what was refused, and what stays', async () => {
    const t = canvas(rex({ answer: (_, f) => (f === 'diff.patch' ? { status: 'refused', why: 'too large' } : { status: 'ok' }) }));
    t.a.select('coder_1');
    await t.press(key('tab'), key('enter'));
    await flush();
    await t.press(key('down'), key('enter'));
    await flush();
    t.a.render();
    const screen = t.screen();
    expect(screen.at(-2)).toMatch(/Cannot show diff\.patch of coder_1 · still shown: output\.md of coder_1 · too large/);
    const inspector = screen.slice(2, -2).map((l) => l.slice(102).trim()).join(' ');
    expect(inspector).toContain('Rex cannot show diff.patch of coder_1: too large');
    expect(inspector).toContain('Still shown: output.md of coder_1');
  });

  it('a split that makes the pane narrow puts the viewer in the Inspector\'s place; `d` brings the decision', async () => {
    const t = canvas();
    await t.press(key('esc'), 'v');
    await flush();
    expect(t.screen().join()).toContain('│');
    t.a.scr.resize(84, 40);
    t.a.render();
    expect(t.a.dock()).toBeNull();
    expect(t.screen()[1]).toBe('─'.repeat(84));
    await t.press('d');
    expect(t.screen().join('\n')).toContain('Your decision · review_gate');
    await t.press(key('esc'));
    t.a.scr.resize(140, 40);
    vi.setSystemTime(Date.now() + 2100);
    await t.press('d');
    expect(t.screen().join('\n')).toContain('◇ your decision');
  });

  it('falls back to a pager, or outside Rex to the canvas', async () => {
    const t = canvas(rex({ offers: false }));
    t.a.select('coder_1');
    await t.press(key('tab'), key('down'), key('enter'));
    await flush();
    expect(t.floated).toHaveLength(1);
    expect((t.floated[0] as any)[2].argv.slice(-2).map((f: string) => path.basename(f))).toEqual(['diff.patch', 'output.md']);
    expect(t.r.calls).toEqual([]);
    vi.stubEnv('REX_BLOCK', '');
    await t.press(key('enter'));
    await flush();
    expect(t.a.mode.kind).toBe('file');
    expect(t.r.offers).toHaveBeenCalledTimes(1);
    await t.press(key('esc'));
    expect(t.a.mode.kind).toBe('inspect');
  });
});
