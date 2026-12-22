import { afterEach, describe, expect, it } from 'vitest';
import { attachablePanes } from '../../src/canvas/inspector.ts';
import { type PaneRex, listPanes, paneAgent, providerOfProcess, recheckPane } from '../../src/engine/panes.ts';
import { type ProgramRecord, RexError } from '../../src/engine/rexClient.ts';

interface FakePane {
  block_id: string;
  label?: string;
  placement?: string;
  fg?: { pid: number; name: string } | null;
  records?: ProgramRecord[];
}

/** In-memory Rex: sessions of panes; a pane missing from every session is "gone". */
class FakeRex implements PaneRex {
  sessions: { session_id: string; label?: string; panes: FakePane[] }[] = [];
  calls: string[] = [];
  sessionsFail = false;

  session(id: string, label: string | undefined, ...panes: FakePane[]): this {
    this.sessions.push({ session_id: id, ...(label ? { label } : {}), panes });
    return this;
  }

  private find(block: string): { s: FakeRex['sessions'][number]; p: FakePane } | null {
    for (const s of this.sessions) for (const p of s.panes) if (p.block_id === block) return { s, p };
    return null;
  }

  async listSessions() {
    this.calls.push('listSessions');
    if (this.sessionsFail) throw new RexError(['api'], 'connect: no such file');
    return this.sessions.map((s) => ({ session_id: s.session_id, ...(s.label ? { label: s.label } : {}) }));
  }

  async listBlocks(session: string) {
    const s = this.sessions.find((x) => x.session_id === session);
    if (!s) throw new RexError(['api'], 'session not found');
    return s.panes.map((p) => ({ block_id: p.block_id, ...(p.label ? { label: p.label } : {}), ...(p.placement ? { placement: p.placement } : {}), window_id: 'w' }));
  }

  async process(block: string) {
    const f = this.find(block);
    if (!f) throw new RexError(['block'], 'block not found');
    return { foreground: f.p.fg ?? null };
  }

  async programStatus(block: string) {
    const f = this.find(block);
    if (!f) throw new RexError(['block'], 'block not found');
    return f.p.records ?? [];
  }

  async blockExists(block: string) {
    return !!this.find(block);
  }

  async sessionOf(block: string) {
    return this.find(block)?.s.session_id ?? null;
  }
}

const rec = (pid: number, state: string, extra: Partial<ProgramRecord> = {}): ProgramRecord => ({ state, updated_at: '2026-01-01T00:00:00Z', owner: { pid, name: 'x' }, ...extra });

describe('listPanes', () => {
  const prevFake = process.env.REX_WF_FAKE_AGENT;
  afterEach(() => {
    if (prevFake === undefined) delete process.env.REX_WF_FAKE_AGENT;
    else process.env.REX_WF_FAKE_AGENT = prevFake;
  });

  it('lists placed non-shell panes of every session with session label, provider and state', async () => {
    const rex = new FakeRex()
      .session(
        's1',
        'work',
        { block_id: 'b-sh', label: 'shell', fg: { pid: 1, name: '-zsh' } },
        { block_id: 'b-vim', label: 'notes', fg: { pid: 2, name: 'vim' } },
        { block_id: 'b-cl', label: 'Claude', fg: { pid: 3, name: 'claude' }, records: [rec(3, 'idle')] },
        { block_id: 'b-float', label: 'float', placement: 'floating', fg: { pid: 4, name: 'claude' } },
        { block_id: 'b-me', label: 'me', fg: { pid: 5, name: 'node' } },
      )
      .session('s2', undefined, { block_id: 'b-cx', label: 'Codex', placement: 'placed', fg: { pid: 6, name: '/opt/bin/codex' }, records: [rec(6, 'working')] }, { block_id: 'b-empty', label: 'empty', fg: null });
    const panes = await listPanes(rex, { self: 'b-me' });
    expect(panes.map((p) => p.block_id)).toEqual(['b-cl', 'b-vim', 'b-cx']); // agents first within a session; session order kept
    expect(panes[0]).toEqual({ block_id: 'b-cl', session_id: 's1', session_label: 'work', label: 'Claude', pid: 3, foreground: 'claude', provider: 'claude', app: null, state: 'idle' });
    expect(panes[1]).toMatchObject({ provider: null, state: 'unknown' });
    expect(panes[2]).toMatchObject({ session_label: null, provider: 'codex', state: 'working' });
    expect(paneAgent(panes[1]!)).toBe('vim');
  });

  it('skips the caller own pane (REX_BLOCK by default)', async () => {
    const prev = process.env.REX_BLOCK;
    process.env.REX_BLOCK = 'b-me';
    try {
      const rex = new FakeRex().session('s1', 'x', { block_id: 'b-me', fg: { pid: 1, name: 'node' } }, { block_id: 'b-other', fg: { pid: 2, name: 'claude' } });
      expect((await listPanes(rex)).map((p) => p.block_id)).toEqual(['b-other']);
    } finally {
      if (prev === undefined) delete process.env.REX_BLOCK;
      else process.env.REX_BLOCK = prev;
    }
  });

  it('state: the record owned by the foreground pid, a blocked one winning; stale records of other pids ignored', async () => {
    const rex = new FakeRex().session(
      's1',
      'x',
      { block_id: 'b1', fg: { pid: 10, name: 'codex' }, records: [rec(10, 'idle'), rec(10, 'blocked', { id: 'trust' })] },
      { block_id: 'b2', fg: { pid: 11, name: 'claude' }, records: [rec(99, 'idle'), rec(11, 'working', { id: 'sub' })] },
      { block_id: 'b3', fg: { pid: 12, name: 'agy' }, records: [rec(12, 'weird')] },
    );
    const panes = await listPanes(rex, { self: null });
    expect(panes.map((p) => [p.provider, p.state])).toEqual([
      ['codex', 'blocked'],
      ['claude', 'unknown'],
      ['agy', 'unknown'],
    ]);
  });

  it('provider comes from the real adapters only: under REX_WF_FAKE_AGENT a node pane is not every provider', async () => {
    process.env.REX_WF_FAKE_AGENT = '/abs/fake-agent.mjs';
    expect(providerOfProcess('node')).toBeNull();
    expect(providerOfProcess('/usr/local/bin/claude')).toBe('claude');
    const rex = new FakeRex().session(
      's1',
      'agents',
      { block_id: 'b-fake', label: 'A', fg: { pid: 20, name: 'node' }, records: [rec(20, 'idle', { app: 'fake' })] },
      { block_id: 'b-canvas', label: 'rex-wf canvas', fg: { pid: 21, name: 'node' }, records: [rec(21, 'blocked', { id: 'n1' })] },
      { block_id: 'b-wrapped', label: 'W', fg: { pid: 22, name: 'node' }, records: [rec(22, 'done', { app: 'codex' })] },
    );
    const panes = await listPanes(rex, { self: null });
    // Known provider (from the record's app) first, then a pane reporting some app, then the rest.
    expect(panes.map((p) => [p.block_id, p.provider, p.app, p.state])).toEqual([
      ['b-wrapped', 'codex', 'codex', 'done'],
      ['b-fake', null, 'fake', 'idle'],
      ['b-canvas', null, null, 'blocked'],
    ]);
    expect(paneAgent(panes[1]!)).toBe('fake');
    expect(paneAgent(panes[2]!)).toBe('node');
  });

  it('--session restricts to one session and still names it', async () => {
    const rex = new FakeRex().session('s1', 'one', { block_id: 'a', fg: { pid: 1, name: 'claude' } }).session('s2', 'two', { block_id: 'b', fg: { pid: 2, name: 'claude' } });
    const panes = await listPanes(rex, { session: 's2', self: null });
    expect(panes.map((p) => [p.block_id, p.session_label])).toEqual([['b', 'two']]);
  });

  it('throws when the sessions cannot be listed (no Rex server); a session that vanished mid-listing is skipped', async () => {
    const rex = new FakeRex().session('s1', 'x', { block_id: 'a', fg: { pid: 1, name: 'claude' } });
    rex.sessionsFail = true;
    await expect(listPanes(rex, { self: null })).rejects.toThrow(/no such file/);
    rex.sessionsFail = false;
    const orig = rex.listSessions.bind(rex);
    rex.listSessions = async () => [...(await orig()), { session_id: 'gone' }];
    expect((await listPanes(rex, { self: null })).map((p) => p.block_id)).toEqual(['a']);
  });

  it('inspector.attachablePanes keeps its shape on top of listPanes', async () => {
    const rex = new FakeRex().session('s1', 'x', { block_id: 'a', label: 'vim', fg: { pid: 1, name: 'vim' } }, { block_id: 'b', fg: { pid: 2, name: 'claude' } }, { block_id: 'c', fg: { pid: 3, name: 'zsh' } });
    const prev = process.env.REX_BLOCK;
    delete process.env.REX_BLOCK;
    try {
      expect(await attachablePanes(rex as never, 's1')).toEqual([
        { block_id: 'b', label: 'b', foreground: 'claude' },
        { block_id: 'a', label: 'vim', foreground: 'vim' },
      ]);
    } finally {
      if (prev !== undefined) process.env.REX_BLOCK = prev;
    }
  });
});

describe('recheckPane', () => {
  const rex = () => new FakeRex().session('s1', 'work', { block_id: 'b-ok', label: 'Claude', fg: { pid: 3, name: 'claude' }, records: [rec(3, 'idle')] }, { block_id: 'b-sh', label: 'term', fg: { pid: 4, name: 'zsh' } }, { block_id: 'b-none', fg: null });

  it('ok for a live agent pane, with its current info', async () => {
    expect(await recheckPane(rex(), 'b-ok')).toEqual({ ok: true, pane: { block_id: 'b-ok', session_id: 's1', session_label: 'work', label: 'Claude', pid: 3, foreground: 'claude', provider: 'claude', app: null, state: 'idle' } });
  });

  it('names why a pane cannot be bound: gone, only a shell, nothing running, Rex unreachable', async () => {
    expect(await recheckPane(rex(), 'b-gone', { label: 'A' })).toEqual({ ok: false, reason: 'pane "A" is gone' });
    expect(await recheckPane(rex(), 'b-sh')).toEqual({ ok: false, reason: 'pane b-sh has no agent running (only zsh)' });
    expect(await recheckPane(rex(), 'b-none')).toEqual({ ok: false, reason: 'pane b-none has no program running' });
    const broken = rex();
    broken.blockExists = async () => {
      throw new RexError(['block'], 'connection refused');
    };
    expect((await recheckPane(broken, 'b-ok')).reason).toMatch(/^cannot check pane b-ok: .*connection refused/);
  });
});
