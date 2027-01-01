/** UX.7: the one Rex file viewer beside a canvas, against a Rex that answers when the test says so. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type FilePick, FileViewerCoordinator, type FileViewerOptions, RELOAD_MS, refusalLine, refusalText } from '../../src/canvas/fileViewer.ts';
import { RexClient, RexError, type ViewerAnswer, isBlockClosedError, reasonOf } from '../../src/engine/rexClient.ts';
import { needs } from './helpers/decision.ts';
import { type FileCheck, NO_FILE, OUTSIDE } from '../../src/engine/runFiles.ts';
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
      t.at = index;
      return !open.has(id) ? { status: 'closed' } : (o.answer?.('open', items[index]!.name) ?? { status: 'ok' });
    },
    /** Which file is on screen: the user can go on to another one in the viewer. */
    at: null as number | null,
    viewerIndex: async (_id: string, _count: number): Promise<number | null> => t.at,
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

  it('does not know what one that was kept shows: a first pick that is refused says so, and leaves it open', async () => {
    const r = rex({ answer: (_, file) => (file === 'gone.md' ? { status: 'refused', why: 'no' } : { status: 'ok' }) });
    r.open.add('block:old');
    const { v } = viewer(r, { block: 'block:old' });
    expect(await v.pick(pick('coder', 'gone.md'))).toEqual({ status: 'refused' });
    expect(refusalText(v.refused!)).toEqual({ asked: 'Cannot show gone.md of coder: no', stays: 'Previous viewer contents unknown; kept open' });
    expect(refusalLine(v.refused!, 200)).toBe('Cannot show gone.md of coder · previous viewer contents unknown; kept open · no');
    expect([v.block, r.open.has('block:old')]).toEqual(['block:old', true]);
    // The same of what the canvas refuses itself.
    v.refuse({ step: 'b', file: 'b.md' }, OUTSIDE);
    expect(refusalText(v.refused!).stays).toBe('Previous viewer contents unknown; kept open');
    await v.pick(pick('coder', 'output.md'));
    await v.pick(pick('coder', 'gone.md'));
    expect(refusalText(v.refused!).stays).toBe('Last opened from here: output.md of coder');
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
    expect(said.asked).toBe('Cannot show gone.md of reviewer: cannot open gone.md');
    expect(said.stays).toBe('Last opened from here: output.md of coder');
    expect(refusalLine(v.refused!, 200)).toBe('Cannot show gone.md of reviewer · last opened: output.md of coder · cannot open gone.md');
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

/** A promise that the test ends. */
function later<T>() {
  let [yes, no] = [(_: T) => {}, (_: Error) => {}];
  const p = new Promise<T>((a, b) => ([yes, no] = [a, b]));
  return { p, yes, no };
}
const REFUSE = { status: 'refused', why: 'too large' } as const;

describe('when things cross', () => {
  it('a pane that is ready only after a later pick is used by that one, and closed if that is refused', async () => {
    for (const refused of [false, true]) {
      const { r, v } = viewer(rex({ answer: () => (refused ? REFUSE : { status: 'ok' }) }));
      r.hold();
      const a = v.pick(pick('a', 'a.md'));
      await flush();
      const b = v.pick(pick('b', 'b.md'));
      await r.go();
      expect([await a, await b]).toEqual([{ status: 'merged' }, { status: refused ? 'refused' : 'shown' }]);
      expect(r.calls).toEqual(['new block:me', 'open block:v1 b.md #0', ...(refused ? ['close block:v1'] : [])]);
      expect([v.block, r.open.size, v.refused?.stays ?? null]).toEqual(refused ? [null, 0, null] : ['block:v1', 1, null]);
    }
  });

  it('an empty pane that Rex does not close is not forgotten: tried again, or used by the next pick', async () => {
    let refuse = true;
    const r = rex({ answer: () => (refuse ? REFUSE : { status: 'ok' }) });
    const close = r.closeBlock;
    r.closeBlock = async (id) => { r.calls.push(`close ${id}?`); throw new RexError([], 'timed out'); };
    const { v, clock } = viewer(r);
    expect(await v.pick(pick('a', 'a.md'))).toEqual({ status: 'refused' });
    expect(v.block).toBe('block:v1');
    clock.now += RELOAD_MS;
    await v.tick();
    await v.tick(); // not at once again
    expect(r.calls.filter((c) => c === 'close block:v1?')).toHaveLength(2);
    refuse = false;
    expect(await v.pick(pick('b', 'b.md'))).toEqual({ status: 'shown' });
    clock.now += 10 * RELOAD_MS;
    await v.tick();
    expect(r.calls.filter((c) => /^(new|close)/.test(c))).toEqual(['new block:me', 'close block:v1?', 'close block:v1?']);

    refuse = true;
    const other = viewer(r);
    await other.v.pick(pick('c', 'c.md'));
    r.closeBlock = close;
    other.clock.now += RELOAD_MS;
    await other.v.tick();
    expect([other.v.block, r.open.has('block:v2')]).toEqual([null, false]);
  });

  it('one that is gone by itself is as good as closed', async () => {
    const r = rex({ answer: () => REFUSE });
    r.closeBlock = async (id) => { r.calls.push(`close ${id}`); throw new RexError([], `Error: no open block has ID "${id}"`); };
    const { v, clock } = viewer(r);
    await v.pick(pick('a', 'a.md'));
    clock.now += 5 * RELOAD_MS;
    await v.tick();
    expect([v.block, r.calls.filter((c) => c.startsWith('close'))]).toEqual([null, ['close block:v1']]);
  });

  it('quitting ends all of it: a pane that comes too late is closed, one with a file in it stays', async () => {
    const { r, v, blocks } = viewer();
    r.hold();
    const a = v.pick(pick('a', 'a.md'));
    await flush();
    const b = v.pick(pick('b', 'b.md'));
    const end = v.dispose();
    expect(await b).toEqual({ status: 'merged' });
    await r.go();
    await end;
    expect(await a).toEqual({ status: 'merged' });
    expect([r.calls, r.open.size, blocks]).toEqual([['new block:me', 'close block:v1'], 0, []]);
    expect(await v.pick(pick('c', 'c.md'))).toEqual({ status: 'merged' });
    expect(r.calls).toHaveLength(2);

    const kept = viewer();
    await kept.v.pick(pick('a', 'a.md'));
    await kept.v.dispose();
    kept.clock.now += 5 * RELOAD_MS;
    kept.grow('/run/a/a.md');
    await kept.v.tick();
    expect(kept.r.calls).toEqual(['new block:me', 'open block:v1 a.md #0']);
  });

  it('quitting while a file is opened in a new pane leaves it if Rex shows it, and closes it if not', async () => {
    for (const answer of [{ status: 'ok' }, REFUSE] as const) {
      const r = rex({ answer: () => answer });
      const wait = later<void>();
      const open = r.viewerOpen;
      r.viewerOpen = async (...a) => { await wait.p; return open(...a); };
      const { v } = viewer(r);
      const a = v.pick(pick('a', 'a.md'));
      await flush();
      const end = v.dispose();
      wait.yes();
      await end;
      expect([await a, r.open.size]).toEqual([{ status: 'merged' }, answer.status === 'ok' ? 1 : 0]);
    }
  });

  it('an answer from before the viewer was closed brings nothing back', async () => {
    const { r, v } = viewer();
    await v.pick(pick('a', 'a.md'));
    r.hold();
    const b = v.pick(pick('b', 'b.md'));
    const c = v.pick(pick('c', 'c.md'));
    await flush();
    r.open.clear();
    v.closed();
    expect([v.block, v.file]).toEqual([null, null]);
    await r.go();
    expect([await b, await c]).toEqual([{ status: 'merged' }, { status: 'merged' }]);
    expect([v.block, v.file, v.refused, r.calls.filter((x) => x.startsWith('new'))]).toEqual([null, null, null, ['new block:me']]);
    expect(await v.pick(pick('d', 'd.md'))).toEqual({ status: 'shown' });
    expect(v.block).toBe('block:v2');
  });

  it('an error for a pick that is not wanted any more is nobody\'s business', async () => {
    const r = rex();
    const first = later<ViewerAnswer>();
    const open = r.viewerOpen;
    r.viewerOpen = (id, items, i) => (items[0]!.name === 'a.md' ? first.p : open(id, items, i));
    const { v } = viewer(r);
    const a = v.pick(pick('a', 'a.md'));
    await flush();
    const b = v.pick(pick('b', 'b.md'));
    first.no(new Error('timed out'));
    expect([await a, await b]).toEqual([{ status: 'merged' }, { status: 'shown' }]);
    expect([v.file, v.refused]).toEqual(['/run/b/b.md', null]);
  });

  it('a file is never opened while another is read again, nor the other way round', async () => {
    const r = rex();
    let [at, most] = [0, 0];
    const slow = <A extends unknown[], T>(f: (...a: A) => Promise<T>) => async (...a: A) => { most = Math.max(most, ++at); await flush(); at--; return f(...a); };
    r.viewerOpen = slow(r.viewerOpen);
    r.viewerReload = slow(r.viewerReload);
    const { v, clock, grow } = viewer(r, { live: () => true });
    await v.pick(pick('a', 'a.md'));
    for (let i = 0; i < 6; i++) {
      grow('/run/a/a.md');
      grow('/run/b/b.md');
      clock.now += RELOAD_MS;
      const read = v.tick();
      const b = v.pick(pick(i % 2 ? 'a' : 'b', i % 2 ? 'a.md' : 'b.md'));
      void v.tick();
      await Promise.all([read, b]);
    }
    expect([most, v.file, r.calls.filter((c) => c.startsWith('reload')).length]).toEqual([1, '/run/a/a.md', 6]);
  });

  it('a file that Rex does not read again is said to be behind, once, and also when its step has ended', async () => {
    const changed = vi.fn();
    let writing = true;
    const { r, v, clock, grow } = viewer(rex({ answer: (m) => (m === 'reload' ? REFUSE : { status: 'ok' }) }), { live: () => writing, onChange: changed });
    await v.pick(pick('a', 'a.md'));
    changed.mockClear();
    grow('/run/a/a.md');
    for (let i = 0; i < 4; i++) { clock.now += RELOAD_MS; await v.tick(); }
    expect([v.behind, r.calls.filter((c) => c.startsWith('reload')).length, changed.mock.calls.length]).toEqual([true, 1, 1]);
    writing = false;
    clock.now += RELOAD_MS;
    await v.tick();
    expect(v.behind).toBe(true);
    await v.pick(pick('a', 'a.md'));
    expect(v.behind).toBe(false);
    // One whose step is over is only looked at.
    changed.mockClear();
    grow('/run/a/a.md');
    clock.now += RELOAD_MS;
    await v.tick();
    expect([v.behind, changed.mock.calls.length, r.calls.filter((c) => c.startsWith('reload')).length]).toEqual([true, 1, 1]);
  });

  describe('a file that is not to be read any more', () => {
    const OUT: FileCheck = { status: 'denied', why: OUTSIDE };
    const setup = async (live: boolean) => {
      const bad = new Map<string, FileCheck>();
      const [changed, refused] = [vi.fn(), vi.fn()];
      const x = viewer(rex(), { live: () => live, check: (f) => bad.get(f) ?? { status: 'ok', real: f }, onChange: changed, onRefuse: refused });
      await x.v.pick(pick('a', 'a.log', 'b.md'));
      changed.mockClear();
      const tick = async (n = 1) => { for (let i = 0; i < n; i++) { x.grow('/run/a/a.log'); x.clock.now += RELOAD_MS; await x.v.tick(); } };
      return { ...x, bad, changed, refused, tick, reloads: () => x.r.calls.filter((c) => c.startsWith('reload')).length };
    };

    it.each([['a link out of the run', OUT], ['gone', { status: 'gone' }], ['a folder', { status: 'denied', why: NO_FILE }]] as [string, FileCheck][])('is not, once it is %s; it is said once, and goes on when the file is back', async (_n, now) => {
      const t = await setup(true);
      await t.tick();
      expect(t.reloads()).toBe(1);
      t.changed.mockClear();
      t.bad.set('/run/a/a.log', now);
      await t.tick(3);
      expect([t.reloads(), t.v.file, t.v.behind, t.changed.mock.calls.length, t.refused.mock.calls.length]).toEqual([1, '/run/a/a.log', true, 1, 1]);
      const why = now.status === 'denied' ? now.why : 'not there any more';
      expect(refusalText(t.v.refused!)).toEqual({ asked: `Cannot show a.log of a again: ${why}`, stays: 'The viewer keeps what it read before' });
      expect(refusalLine(t.v.refused!, 200)).toBe(`Cannot show a.log of a again · the viewer keeps what it read before · ${why}`);
      expect(t.v.dismiss()).toBe(true);
      await t.tick(2);
      expect([t.reloads(), t.v.refused]).toEqual([1, null]); // read once is enough
      t.bad.clear();
      await t.tick();
      expect([t.reloads(), t.v.behind, t.v.refused]).toEqual([2, false, null]);
    });

    it('says nothing by itself once the step is over, as nothing is read again then; it only knows that the viewer is behind', async () => {
      const t = await setup(false);
      t.bad.set('/run/a/a.log', OUT);
      t.bad.set('/run/a/b.md', OUT);
      await t.tick(3);
      expect([t.reloads(), t.v.refused, t.v.behind, t.changed.mock.calls.length, t.refused.mock.calls.length]).toEqual([0, null, true, 1, 0]);
    });

    it.each([['over', false], ['at work', true]])('leaves the answer to a pick as it is, with the file that stays, while the step is %s', async (_n, live) => {
      const t = await setup(live);
      t.bad.set('/run/a/b.md', OUT);
      t.v.refuse({ step: 'a', file: 'b.md' }, OUTSIDE);
      const said = t.v.refused;
      expect(refusalText(said!).stays).toBe('Last opened from here: a.log of a');
      await t.tick(5);
      expect([t.v.refused, t.reloads()]).toEqual([said, 0]);
      expect(refusalLine(t.v.refused!, 200)).toBe(`Cannot show b.md of a · last opened: a.log of a · ${OUTSIDE}`);
      // The same for one that Rex would have got.
      expect(await t.v.pick({ ...pick('a', 'a.log', 'b.md'), index: 1 })).toEqual({ status: 'refused' });
      await t.tick(3);
      expect(t.v.refused).toEqual(said);
    });

    it('is read again only while it is what the user looks at in the viewer, and not while nobody can tell', async () => {
      const t = await setup(true);
      for (const [at, reloads, behind] of [[0, 1, false], [1, 1, true], [null, 1, true], [0, 2, false]] as const) {
        t.r.at = at;
        await t.tick();
        expect([t.reloads(), t.v.behind], String(at)).toEqual([reloads, behind]);
      }
      // It becomes a link while Rex says what is on screen.
      t.r.viewerIndex = async () => (t.bad.set('/run/a/a.log', OUT), 0);
      await t.tick();
      expect([t.reloads(), t.v.refused?.why]).toEqual([2, OUTSIDE]);
    });

    it('does not stay on screen if it was swapped right when Rex opened it', async () => {
      const { r, v } = viewer(rex(), { check: (f) => (swapped && f.endsWith('a.log') ? OUT : { status: 'ok', real: f }) });
      let swapped = false;
      const open = r.viewerOpen;
      r.viewerOpen = async (...a) => { swapped = true; return open(...a); };
      expect(await v.pick(pick('a', 'a.log', 'b.md'))).toEqual({ status: 'refused' });
      expect([v.refused, v.block, r.open.size]).toEqual([{ asked: { step: 'a', file: 'a.log' }, why: OUTSIDE, stays: null }, null, 0]);
    });

    describe('does not stay in the list beside the picked one, if that was swapped right when Rex opened them', () => {
      const setup = (answer?: (opens: number) => ViewerAnswer) => {
        let opens = 0;
        const r = rex({ answer: () => answer?.(opens) ?? { status: 'ok' } });
        const bad = new Set<string>();
        const x = viewer(r, { check: (f) => (bad.has(f) ? OUT : { status: 'ok', real: f }) });
        const open = r.viewerOpen;
        r.viewerOpen = async (...a) => { if (++opens === 1) bad.add('/run/a/b.md'); return open(...a); };
        return { ...x, bad };
      };

      it('the same viewer gets the list without it', async () => {
        const { r, v, blocks } = setup();
        expect(await v.pick({ ...pick('a', 'b.md', 'a.md', 'c.md'), index: 1 })).toEqual({ status: 'shown' });
        expect(r.calls).toEqual(['new block:me', 'open block:v1 b.md,a.md,c.md #1', 'open block:v1 a.md,c.md #0']);
        expect([v.file, v.refused, v.block, blocks]).toEqual(['/run/a/a.md', null, 'block:v1', ['block:v1']]);
      });

      it('or is closed, if Rex does not take that list', async () => {
        const { r, v } = setup((opens) => (opens === 1 ? { status: 'ok' } : { status: 'refused', why: 'permission denied' }));
        expect(await v.pick(pick('a', 'a.md', 'b.md'))).toEqual({ status: 'refused' });
        expect([v.file, v.block, r.open.size]).toEqual([null, null, 0]);
      });

      it('or goes on to what was picked meanwhile', async () => {
        const { r, v } = setup();
        const open = r.viewerOpen;
        let next: Promise<unknown> | null = null;
        r.viewerOpen = async (...a) => { next ??= v.pick(pick('c', 'c.md')); return open(...a); };
        expect(await v.pick(pick('a', 'a.md', 'b.md'))).toEqual({ status: 'merged' });
        expect(await next).toEqual({ status: 'shown' });
        expect(r.calls).toEqual(['new block:me', 'open block:v1 a.md,b.md #0', 'open block:v1 c.md #0']);
        expect([v.file, r.open.size]).toEqual(['/run/c/c.md', 1]);
      });
    });

    it('takes back what it said while the step was at work, also when the file is back only after it', async () => {
      let live = true;
      const bad = new Map<string, FileCheck>();
      const { r, v, clock } = viewer(rex(), { live: () => live, check: (f) => bad.get(f) ?? { status: 'ok', real: f } });
      const tick = async () => { clock.now += RELOAD_MS; await v.tick(); };
      await v.pick(pick('a', 'a.log', 'b.md'));
      bad.set('/run/a/b.md', OUT);
      await tick();
      expect(v.refused).toMatchObject({ again: true, asked: { file: 'b.md' } });
      live = false;
      await tick();
      expect(v.refused).toMatchObject({ again: true }); // it still is so
      bad.clear();
      await tick();
      expect([v.refused, r.calls.some((c) => c.startsWith('reload'))]).toEqual([null, false]);
    });

    it('reads nothing while another file of the pick leads out, as the user may have gone on to it in the viewer', async () => {
      const t = await setup(true);
      t.bad.set('/run/a/b.md', OUT);
      await t.tick(2);
      expect([t.reloads(), t.v.refused?.asked.file]).toEqual([0, 'b.md']);
      t.bad.set('/run/a/b.md', { status: 'gone' });
      await t.tick();
      expect(t.reloads()).toBe(1);
    });

    it('is not opened either if it became so while the pick waited, and the others go without theirs', async () => {
      const t = await setup(true);
      t.r.hold();
      const first = t.v.pick(pick('c', 'c.md'));
      const next = t.v.pick(pick('d', 'd.md', 'e.md'));
      t.bad.set('/run/d/d.md', OUT);
      await t.r.go();
      expect([await first, await next]).toEqual([{ status: 'merged' }, { status: 'refused' }]);
      expect(t.r.calls.some((c) => c.includes('d.md'))).toBe(false);
      expect(await t.v.pick({ ...pick('d', 'd.md', 'e.md'), index: 1 })).toEqual({ status: 'shown' });
      expect(t.r.calls.at(-1)).toBe('open block:v1 e.md #0');
      expect(t.v.file).toBe('/run/d/e.md');
    });

    it('makes no pane for it', async () => {
      const { r, v } = viewer(rex(), { check: () => OUT });
      expect(await v.pick(pick('a', 'a.md'))).toEqual({ status: 'refused' });
      expect([r.calls, v.refused]).toEqual([[], { asked: { step: 'a', file: 'a.md' }, why: OUTSIDE, stays: null }]);
    });
  });

  it('what the canvas refuses itself is told like what Rex refuses, and an earlier pick that shows later does not hide it', async () => {
    const told = vi.fn();
    const { r, v } = viewer(rex(), { onRefuse: told });
    expect(v.active).toBe(false);
    r.hold();
    const a = v.pick(pick('a', 'a.md'));
    await flush();
    expect(v.active).toBe(true);
    v.refuse({ step: 'b', file: 'b.md' }, OUTSIDE);
    expect(v.refused).toEqual({ asked: { step: 'b', file: 'b.md' }, why: OUTSIDE, stays: null });
    await r.go();
    expect(await a).toEqual({ status: 'shown' });
    expect(v.refused).toEqual({ asked: { step: 'b', file: 'b.md' }, why: OUTSIDE, stays: { step: 'a', file: 'a.md' } });
    expect([told.mock.calls.length, r.calls.length]).toEqual([1, 2]);
    await v.pick(pick('c', 'c.md'));
    expect(v.refused).toBeNull();
    await v.dispose();
    v.refuse({ step: 'b', file: 'b.md' }, OUTSIDE);
    expect([v.refused, v.active]).toEqual([null, false]);
  });

  it('a refusal goes with the next file that shows, when the viewer closes, and when the user has read it', async () => {
    const { r, v } = viewer(rex({ answer: (_, f) => (f === 'big' ? REFUSE : { status: 'ok' }) }));
    for (const end of [() => v.pick(pick('b', 'b.md')), () => v.closed(), () => expect([v.dismiss(), v.dismiss()]).toEqual([true, false])]) {
      await v.pick(pick('a', 'a.md'));
      await v.pick(pick('a', 'big'));
      expect(v.refused).toMatchObject({ stays: { file: 'a.md' } });
      await end();
      expect(v.refused).toBeNull();
    }
    expect(r.open.size).toBe(2);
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

  it('a block is closed only where Rex says that of the block', async () => {
    for (const s of ['block target "block:v" not found', 'session scope: no open block has ID "block:v"', 'Error: no such block']) expect(isBlockClosedError(s), s).toBe(true);
    for (const s of ['', 'timed out', 'open /x: no such file or directory', 'dial unix /x/rex.sock: connect: no such file or directory', 'file not found (status=403 code=refused)', 'Error: conflict (status=409 code=conflict)']) expect(isBlockClosedError(s), s).toBe(false);
    expect(await (client(refuse('Error: no open block has ID "block:v"')).c.blockExists('block:v'))).toBe(false);
    await expect(client(refuse('dial unix /x/rex.sock: connect: no such file or directory')).c.blockExists('block:v')).rejects.toThrow();
  });

  it('the reason of an error has no command, no paths of files, no control characters, and is short', () => {
    const args = ['-S', 'unix:///Users/someone/private/rex.sock', 'block', 'call', JSON.stringify({ items: Array.from({ length: 200 }, (_, i) => ({ path: `/Users/someone/private/${i}.md` })) })];
    for (const e of [new RexError(args, ''), new RexError(args, 'Error: timed out\nmore'), new RexError(args, 'Error: cannot open a.md: stat /Users/someone/private/a.md: permission denied (status=403 code=refused)'),
      new Error(`Command failed: rex ${args.join(' ')}`), new RexError(args, `Command failed: rex ${args.join(' ')}`), new Error('\x1b[31mred\x07'), new Error('x'.repeat(5000)), 'text', undefined]) {
      const r = reasonOf(e);
      expect(r).not.toMatch(/someone|[\x00-\x1f\x7f-\x9f]/);
      expect(r.length).toBeGreaterThan(0);
      expect(r.length).toBeLessThanOrEqual(160);
    }
    expect(reasonOf(new RexError(args, 'Error: timed out\nmore'))).toBe('timed out');
    expect(reasonOf(new Error(`Command failed: rex ${args.join(' ')}`))).toBe('Rex did not answer');
  });

  it('whether Rex has such viewers is asked with the short time limit of the viewer', async () => {
    const c = new RexClient() as any;
    const limits: unknown[] = [];
    c.run = async (_: string[], __: unknown, ms: unknown) => (limits.push(ms), '{"block_ids":["b"]}');
    await c.offers('x');
    await c.newFileViewer('b');
    await c.viewerReload('b');
    expect(new Set(limits)).toEqual(new Set([6000]));
  });
});

describe('in the canvas', () => {
  let dir: string;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    vi.stubEnv('REX_BLOCK', 'block:me');
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-viewer-'));
    vi.stubEnv('TMPDIR', dir); // for copies whose pager never runs
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true });
  });

  function canvas(r = rex(), size: [number, number] = [140, 40]) {
    const run: Run = gatedRun();
    Object.assign(run.snap, { repo: dir });
    const file = (id: string, name: string) => {
      const f = path.join(dir, '.rex-wf/runs/r1/nodes', id, 'iter-4', name);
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
    expect(screen.at(-2)).toMatch(/Cannot show diff\.patch of coder_1 · last opened: output\.md of coder_1 · too large/);
    const inspector = screen.slice(2, -2).map((l) => l.slice(102).trim()).join(' ');
    expect(inspector).toContain('Cannot show diff.patch of coder_1: too large');
    expect(inspector).toContain('Last opened from here: output.md of coder_1');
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

  it('goes to the graph and back with clicks while the viewer is open, and nothing opens by itself after the user closed it', async () => {
    const t = canvas();
    const click = async (id: string) => {
      const [b, area] = [t.a.seen.boxes.get(id), t.a.graphRect()];
      vi.setSystemTime(Date.now() + 1000);
      t.click(b.x - t.a.view.ox + area.x + 3, b.y - t.a.view.oy + area.y + 1);
      await flush();
      t.a.render();
    };
    t.a.select('coder_1');
    t.a.render();
    await t.press('v');
    await flush();
    const before = [...t.r.calls];
    for (const id of ['coder_2', 'reviewer', 'coder_1', 'coder_1']) {
      await click(id);
      expect([t.a.view.selected, t.a.mode.kind, t.a.message]).toEqual([id, 'normal', null]);
    }
    t.r.open.clear();
    t.a.viewer.closed();
    for (const id of ['coder_2', 'coder_1']) await click(id);
    expect([t.r.calls, t.floated]).toEqual([before, []]);
    // A click on the file itself opens it again, once.
    const y = t.screen().findIndex((l) => l.includes('diff.patch'));
    vi.setSystemTime(Date.now() + 1000);
    t.click(110, y);
    await flush();
    expect(t.r.calls.slice(before.length)).toEqual(['new block:me', 'open block:v2 output.md,diff.patch #1']);
  });

  it('a pick that a later one took the place of opens no pager, whatever became of it', async () => {
    const r = rex();
    const types = later<boolean>();
    r.offers = vi.fn(() => types.p);
    const t = canvas(r);
    t.a.select('coder_1');
    t.a.render();
    // Neither is waited for.
    void t.press('v');
    await flush();
    await t.press(key('tab'), key('down'));
    void t.press(key('enter'));
    await flush();
    types.no(new Error('timed out'));
    await flush();
    await flush();
    expect(t.floated.map((x: any) => x[2].argv.slice(5).map((f: string) => path.basename(f)))).toEqual([['diff.patch', 'output.md']]);
  });

  it('a pick when the canvas is quit opens nothing, and leaves no empty pane', async () => {
    const t = canvas();
    t.r.hold();
    t.a.select('coder_1');
    t.a.render();
    void t.press('v');
    await flush();
    t.a.closed = true;
    const end = t.a.lastWord();
    await t.r.go();
    await end;
    await flush();
    expect([t.r.calls, t.r.open.size, t.floated, t.a.mode.kind]).toEqual([['new block:me', 'close block:v1'], 0, [], 'normal']);
  });

  it('the Inspector says that a file is behind also while its step still writes it', async () => {
    const t = canvas(rex({ answer: (m) => (m === 'reload' ? REFUSE : { status: 'ok' }) }));
    t.a.select('coder_1');
    t.a.render();
    await t.press('v');
    await flush();
    const f = t.a.node('coder_1').artifact;
    Object.assign(t.a.node('coder_1'), { status: 'working', finished_at: null });
    fs.appendFileSync(f, 'more\n');
    vi.setSystemTime(Date.now() + RELOAD_MS);
    await t.a.viewer.tick();
    t.a.render();
    expect(t.screen().join('\n')).toMatch(/output\.md +changed · open again/);
  });

  const words = (t: ReturnType<typeof canvas>) => t.screen().slice(2, -2).map((l) => l.slice(l.lastIndexOf('│') + 1).trim()).join(' ').replace(/\s+/g, ' ');
  /** Puts a link that leads out of the run where `file` is. */
  const lead = (file: string) => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-out-'));
    fs.writeFileSync(path.join(out, 'x'), 'NOT OF THE RUN');
    fs.rmSync(file, { force: true });
    fs.symlinkSync(path.join(out, 'x'), file);
  };

  it('does not have an open log read again once a link out of the run is in its place', async () => {
    const t = canvas();
    t.a.select('coder_1');
    t.a.render();
    await t.press('v');
    await flush();
    const file = t.a.node('coder_1').artifact;
    Object.assign(t.a.node('coder_1'), { status: 'working', finished_at: null });
    const beat = async () => { vi.setSystemTime(Date.now() + RELOAD_MS); await t.a.viewer.tick(); };
    fs.appendFileSync(file, 'more\n');
    await beat();
    const before = [...t.r.calls];
    expect(before.at(-1)).toBe('reload block:v1');
    lead(file);
    for (let i = 0; i < 3; i++) await beat();
    expect(t.r.calls).toEqual(before);
    expect(t.screen().at(-2)).toContain('Cannot show output.md of coder_1 again · the viewer keeps what it read before · outside the run: not opened');
    expect(words(t)).toContain('Cannot show output.md of coder_1 again: outside the run: not opened');
    fs.rmSync(file);
    fs.writeFileSync(file, 'text\nmore\nand more\n');
    await beat();
    expect([t.r.calls.length, t.a.viewer.refused]).toEqual([before.length + 1, null]);
  });

  describe.each([['choosing', 100, 30], ['choosing', 140, 40], ['confirming', 100, 30], ['confirming', 140, 40]] as const)('while %s in %i × %i', (phase, cols, rows) => {
    it.each([['is missing', 'not there any more', (f: string) => fs.rmSync(f)], ['leads out of the run', OUTSIDE, lead]])('a picked file that %s is told in the Inspector and under the graph, with the one that stays', async (_n, why, spoil) => {
      const t = canvas(rex(), [cols, rows]);
      const gate = t.a.node('review_gate');
      const land = { id: 'accept', label: 'Accept & land', key: 'y', note: 'none', landing: true };
      Object.assign(gate, { choices: [land], artifacts: [t.a.node('coder_1').artifact] });
      const decided: unknown[] = [];
      t.a.ipc.call = async (_: string, params: any) => (decided.push(params.confirm_sha), needs({ choice: 'accept' }));
      await t.press('d');
      const pickOutput = async () => {
        await t.a.read(t.a.node('review_gate'), `see:${t.a.node('coder_1').artifact}`, t.a.mode.card.model, 'output');
        await flush();
      };
      await pickOutput();
      expect(t.r.calls.at(-1)).toContain('open block:v1 gate.md,output.md');
      if (phase === 'confirming') await t.press('y', key('enter'));
      expect(t.a.mode.card.model.phase.kind).toBe(phase);
      const before = [...t.r.calls];
      t.a.flash('something from before', true);
      spoil(gate.artifact);
      await t.press('v');
      await flush();
      t.a.render();
      expect(t.a.inline).toBe(true);
      expect(t.a.message).toBeNull();
      expect(t.screen().at(-2)).toMatch(/Cannot show gate\.md of review_\S* · last opened: output\.md of (coder_1|review_)/);
      expect(words(t)).toContain(`Cannot show gate.md of review_gate: ${why}`);
      expect(words(t)).toContain('Last opened from here: output.md of review_gate');
      expect([t.r.calls, t.floated, t.a.mode.kind]).toEqual([before, [], 'card']);
      // The next one that shows takes both away.
      t.a.flash('something from before', true);
      await pickOutput();
      expect([t.a.viewer.refused, t.a.message]).toEqual([null, null]);
      expect(decided.filter(Boolean)).toEqual([]);
    });
  });

  describe.each([[100, 30], [140, 40]] as const)('gate.md that is gone, also from the next snapshot, in %i × %i', (cols, rows) => {
    const setup = async () => {
      const t = canvas(rex(), [cols, rows]);
      const file = (f: string) => { const p = path.join(dir, '.rex-wf/runs/r1', f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'text\n'); return p; };
      const gate = t.run.node('review_gate');
      const [md, diff, output] = [gate.artifact!, file('engine/integration.diff'), t.run.node('coder_1').artifact!];
      Object.assign(gate, { choices: [{ id: 'accept', label: 'Accept & land', key: 'y', note: 'none', landing: true }], artifacts: [md, diff, output] });
      t.update(t.run);
      t.a.ipc.call = async () => needs({ choice: 'accept' });
      /** What the daemon says once it does not find the file any more, or does again. */
      const told = (there: boolean) => { Object.assign(gate, { artifact: there ? md : null, artifacts: [...(there ? [md] : []), diff, output] }); t.update(t.run); t.a.render(); };
      const refused = () => {
        t.a.render();
        expect(t.screen().at(-2)).toMatch(/Cannot show gate\.md of review_\S* · last opened: output\.md of review_/);
        expect(words(t)).toContain('Cannot show gate.md of review_gate: not there any more');
        expect(words(t)).toContain('Last opened from here: output.md of review_gate');
        expect(t.r.calls.at(-1)).toMatch(/^open block:v1 .*output\.md/);
        expect([t.r.calls.length, t.floated]).toEqual([2, []]);
      };
      const opened = async () => { await t.a.read(t.a.node('review_gate'), `see:${output}`, t.a.card()?.model); await flush(); };
      return { t, md, told, refused, opened };
    };

    it.each(['choosing', 'confirming'])('is what `v` asks for while %s, and nothing else opens in its place', async (phase) => {
      const { t, md, told, refused, opened } = await setup();
      await t.press('d');
      await opened();
      if (phase === 'confirming') await t.press('y', key('enter'));
      fs.rmSync(md);
      await t.press('v'); // before the snapshot
      await flush();
      refused();
      for (let i = 0; i < 2; i++) {
        told(false);
        expect(t.a.mode.card.model.phase.kind).toBe(phase);
        expect(t.a.mode.card.model.evidence.map((e: any) => path.basename(e.file))).toEqual(['gate.md', 'integration.diff', 'output.md']);
        t.a.viewer.dismiss();
        await t.press('v');
        await flush();
        refused();
      }
      if (phase === 'choosing') expect(words(t)).toMatch(/gate\.md not there any more/);
      // It is back: the same key opens it.
      fs.writeFileSync(md, 'text\n');
      told(true);
      await t.press('v');
      await flush();
      expect([t.r.calls.length, t.a.viewer.file, t.a.viewer.refused]).toEqual([3, md, null]);
    });

    it('nor when the decision was closed meanwhile, on the graph or once it is open again', async () => {
      const { t, md, told, refused, opened } = await setup();
      t.a.select('review_gate');
      t.a.render();
      await opened();
      fs.rmSync(md);
      told(false);
      await t.press('v');
      await flush();
      refused();
      t.a.viewer.dismiss();
      await t.press('d', 'v');
      await flush();
      expect(t.a.mode.kind).toBe('card');
      refused();
    });
  });

  it('a file that Rex refuses after one that the canvas refused is the one that is told', async () => {
    const t = canvas(rex({ answer: (_, f) => (f === 'diff.patch' ? REFUSE : { status: 'ok' }) }));
    t.a.select('coder_1');
    t.a.render();
    const [output, diff] = [t.a.node('coder_1').artifact, t.a.node('coder_1').artifacts[0]];
    await t.a.read(t.a.node('coder_2'), null);
    fs.rmSync(output);
    await t.a.read(t.a.node('coder_1'), `file:${output}`);
    expect(t.screen().at(-2)).toContain('Cannot show output.md of coder_1 · last opened: output.md of coder_2 · not there any more');
    t.a.flash('something from before', true);
    await t.a.read(t.a.node('coder_1'), `file:${diff}`);
    expect(t.screen().at(-2)).toContain('Cannot show diff.patch of coder_1 · last opened: output.md of coder_2 · too large');
    expect(t.screen().at(-1)).not.toContain('something from before');
  });

  describe('a file that this user may not read', () => {
    const closed = async (self: string, offers: boolean) => {
      vi.stubEnv('REX_BLOCK', self);
      const t = canvas(rex({ offers, answer: (_, f) => (f === 'output.md' ? { status: 'refused', why: 'permission denied' } : { status: 'ok' }) }));
      t.a.select('coder_1');
      t.a.render();
      const file = t.a.node('coder_1').artifact;
      fs.chmodSync(file, 0);
      return { t, file };
    };

    it.each([['in Rex without a file viewer', 'block:me'], ['outside Rex', '']])('%s: opens neither a pager nor the canvas\'s own view, and is told in its place beside the others', async (_n, self) => {
      const { t, file } = await closed(self, false);
      await t.press('v');
      await flush();
      expect([t.floated, t.a.mode.kind]).toEqual([[], 'normal']);
      expect(t.screen().at(-1)).toContain('output.md is not readable: permission denied');
      await t.a.read(t.a.node('coder_1'), `file:${t.a.node('coder_1').artifacts[0]}`);
      if (self) expect(t.floated.map((x: any) => x[2].argv.slice(5).map((f: string) => path.basename(f)))).toEqual([['diff.patch', 'output.md']]);
      else expect(t.screen().join('\n')).toMatch(/▸ diff\.patch[\s\S]*▸ output\.md[\s\S]*permission denied/);
      if (self) expect(fs.readFileSync(path.join((t.floated as any)[0][2].cwd, (t.floated as any)[0][2].argv[6]), 'utf8')).toContain('rex-wf did not open this file. output.md: not readable: permission denied');
      await t.press(key('esc'));
      // Readable again, it opens.
      fs.chmodSync(file, 0o600);
      await t.a.read(t.a.node('coder_1'), `file:${file}`);
      if (self) expect(t.floated).toHaveLength(2);
      else expect(t.a.mode.kind).toBe('file');
    });

    it('that becomes so while Rex fails to make a pane is not opened in the canvas either', async () => {
      const { t, file } = await closed('block:me', false);
      fs.chmodSync(file, 0o600);
      t.a.rex.sessionOf = async () => { fs.chmodSync(file, 0); throw new Error('no'); };
      await t.press('v');
      await flush();
      expect(t.a.mode.kind).toBe('normal');
      expect(t.screen().at(-1)).toContain('output.md is not readable');
    });

    it.each([['in a pane of Rex', false], ['in the canvas, when Rex cannot make one', true]])('nor one that leads out of the run by the time that it would open %s', async (_n, fails) => {
      const { t, file } = await closed('block:me', false);
      fs.chmodSync(file, 0o600);
      const secret = path.join(dir, 'secret.txt');
      fs.writeFileSync(secret, 'the secret\n');
      let go!: () => void;
      const slow = new Promise<void>((r) => (go = r));
      t.a.rex.sessionOf = async () => { await slow; if (fails) throw new Error('no'); return 's'; };
      const reading = t.a.read(t.a.node('coder_1'), `file:${file}`);
      await flush();
      fs.rmSync(file);
      fs.symlinkSync(secret, file);
      go();
      await reading;
      await flush();
      expect([t.floated, t.a.mode.kind]).toEqual([[], 'normal']);
      expect(t.screen().at(-1)).toContain('output.md is outside the run: not opened');
      expect(t.screen().join('\n')).not.toContain('the secret');
    });

    it('is Rex\'s to refuse where it has a viewer', async () => {
      const { t } = await closed('block:me', true);
      await t.press('v');
      await flush();
      expect(t.r.calls[1]).toBe('open block:v1 output.md,diff.patch #0');
      expect(t.a.viewer.refused).toMatchObject({ why: 'permission denied' });
      expect([t.floated, t.a.mode.kind]).toEqual([[], 'normal']);
    });
  });
});
