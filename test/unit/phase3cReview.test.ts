/** Phase 3c Codex review regressions, numbered as in the review (2 and part of 13: daemonProtocol.test.ts, 13: home.test.ts). */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateWorkflow } from '../../src/cli/new.ts';
import { runReplies } from '../../src/cli/replies.ts';
import { lastAnswer } from '../../src/engine/lastAnswer.ts';
import { Notifier, writeNotifyPrefs } from '../../src/engine/notify.ts';
import type { RunPaths } from '../../src/engine/paths.ts';
import { RunHost, createRun } from '../../src/engine/reconciler.ts';
import { type ReplyRex, captureReply, newDraftDir, readReplies, saveReplies } from '../../src/engine/replies.ts';
import type { RexClient } from '../../src/engine/rexClient.ts';
import { type RunInput, readIncludes } from '../../src/engine/runInputs.ts';
import { LOG_TAIL_BYTES, LogTail } from '../../src/engine/shellLog.ts';
import type { NodeView, RunSnapshot } from '../../src/schema/ipc.ts';
import { referencesFor } from '../../src/schema/references.ts';
import { parseTemplate } from '../../src/schema/template.ts';
import { parseWorkflowOrThrow } from '../../src/schema/validate.ts';
import { type Harness, ch, editorHarness, named, savedFile } from './helpers/editorHarness.ts';
import { recover } from './helpers/engine.ts';

let tmp: string;
let hosts: RunHost[] = [];
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-3c6-')));
  vi.stubEnv('REX_WF_STATE_DIR', path.join(tmp, 'state'));
  fs.mkdirSync(path.join(tmp, 'state'), { mode: 0o755 }); // as anything but the daemon and Home makes it
  vi.stubEnv('REX_WF_FAKE_AGENT', undefined);
  vi.stubEnv('REX_BLOCK', undefined);
});
afterEach(() => {
  for (const h of hosts) h.dispose();
  hosts = [];
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const until = async (what: () => boolean) => {
  for (let i = 0; i < 100 && !what(); i++) await new Promise((r) => setTimeout(r, 30));
  expect(what()).toBe(true);
};

/** Panes by id; a name of `zsh` is a pane without an agent. Any other Rex call answers null. */
interface Tab { label: string; fg: string; pid: number; text?: string; state?: string }
function fakeRex(tabs: Record<string, Tab>, over: Record<string, unknown> = {}) {
  const known: Record<string | symbol, unknown> = {
    server: null,
    localHost: async () => ({ kind: 'legacy' }),
    createSession: async () => ({ session_id: 's', block_ids: ['canvas'], window_id: 'w' }),
    sessionExists: async () => true,
    listSessions: async () => [{ session_id: 's', label: 'work' }],
    listBlocks: async () => Object.entries(tabs).map(([block_id, t]) => ({ block_id, label: t.label })),
    view: async () => ({ windows: [] }),
    sessionOf: async () => 's',
    blockExists: async (b: string) => b === 'canvas' || b in tabs,
    process: async (b: string) => ({ foreground: tabs[b] ? { pid: tabs[b].pid, name: tabs[b].fg } : null }),
    programStatus: async (b: string) => (tabs[b] && tabs[b].fg !== 'zsh' ? [{ state: tabs[b].state ?? 'idle', updated_at: new Date().toISOString(), owner: { pid: tabs[b].pid, name: tabs[b].fg } }] : []),
    capture: async (b: string) => tabs[b]!.text ?? '',
    screen: async () => 'primary',
    ...over,
  };
  return new Proxy(known, { get: (t, k) => (k in t ? t[k] : k === 'then' ? undefined : async () => null) }) as unknown as RexClient & ReplyRex;
}
const TABS = (): Record<string, Tab> => ({
  a: { label: 'Ada', fg: 'claude', pid: 11, text: 'Use a lexer.' },
  b: { label: 'Bob', fg: 'codex', pid: 12, text: 'Use a grammar.' },
  c: { label: 'Cyd', fg: 'claude', pid: 13, text: 'hello' },
  d: { label: 'Dee', fg: 'claude', pid: 14, text: 'hello' },
});

async function replies(): Promise<RunInput[]> {
  const dir = newDraftDir();
  const rex = fakeRex(TABS());
  saveReplies(dir, [{ capture: await captureReply(rex, 'a') }, { capture: await captureReply(rex, 'b') }]);
  return readReplies(dir);
}
let seq = 0;
/** A synthesis by the open agent in pane c. */
async function synthesis(o: { git?: boolean; inputs?: RunInput[]; input?: string } = {}): Promise<{ paths: RunPaths; runId: string; repo: string }> {
  const repo = path.join(tmp, `repo-${++seq}`);
  fs.mkdirSync(repo);
  if (o.git) {
    const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'ignore' });
    git('init', '-q', '-b', 'main');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  }
  const { workflow, agents } = parseWorkflowOrThrow(generateWorkflow('synthesize', { attach: true }), {});
  const runId = `syn-${seq}`;
  const { paths } = await createRun({ repo, workspaceKind: o.git ? 'git' : 'non-git', runId, workflow, agents, source: null, input: o.input ?? 'Which one?', inputs: o.inputs ?? [], params: {}, bindings: { synthesize: 'c' }, worktreesRoot: path.join(tmp, 'wt') });
  return { paths, runId, repo };
}
function open(r: { repo: string; runId: string }, rex: RexClient, onUpdate?: (s: RunSnapshot) => void): RunHost {
  const h = RunHost.open(r.repo, r.runId, { rex, timing: { deadGraceMs: 0 }, ...(onUpdate ? { onUpdate } : {}) });
  hosts.push(h);
  return h;
}

describe('1 · what a run was given is private', () => {
  const filesUnder = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(path.join(dir, e.name)) : e.isFile() ? [path.join(dir, e.name)] : []));
  /** Another account can reach it: it is readable, and so is every folder above it (up to the test's own). */
  const exposed = (f: string): boolean => {
    if (!(fs.statSync(f).mode & 0o077)) return false;
    for (let d = path.dirname(f); d !== tmp; d = path.dirname(d)) if (!(fs.statSync(d).mode & 0o077)) return false;
    return true;
  };
  it.each([['a Git repository', true], ['a plain folder', false]])('no file that holds a reply can be read by another account, in %s', async (_where, git) => {
    const r = await synthesis({ git, inputs: await replies() });
    const holding = () => filesUnder(tmp).filter((f) => fs.readFileSync(f, 'utf8').includes('Use a lexer.'));
    expect(holding().map((f) => path.basename(f))).toContain('events.jsonl');
    expect(holding().filter(exposed)).toEqual([]);
    const host = open(r, fakeRex(TABS()));
    void host.kick();
    await until(() => host.core.node('synthesize').send === 'done');
    await host.stop();
    expect(holding().map((f) => path.basename(f))).toContain('prompt.md');
    expect(fs.existsSync(r.paths.summaryFile)).toBe(true);
    expect([...holding(), r.paths.summaryFile].filter(exposed)).toEqual([]);
  });

  it('nor can a run with included files, nor any other run', async () => {
    const f = path.join(tmp, 'notes.md');
    fs.writeFileSync(f, 'secret');
    const mode = (p: RunPaths) => fs.statSync(p.runDir).mode & 0o777;
    expect(mode((await synthesis({ inputs: readIncludes([f], tmp).inputs })).paths)).toBe(0o700);
    expect(mode((await synthesis()).paths)).toBe(0o700);
  });
});

describe('3 · which tabs are protected is known without the manifest', () => {
  const manifest = (p: RunPaths) => path.join(p.runDir, 'inputs', 'manifest.json');
  /** As an earlier version wrote it: no sources in the event log. */
  const older = (p: RunPaths) => {
    const [first, ...rest] = fs.readFileSync(p.eventsFile, 'utf8').split('\n');
    const { reply_sources: _, ...ev } = JSON.parse(first!);
    fs.writeFileSync(p.eventsFile, [JSON.stringify(ev), ...rest].join('\n'));
  };
  const rebind = (r: { repo: string; runId: string }, block: string) => recover(open(r, fakeRex(TABS())), 'synthesize', 'rebind', { block_id: block });

  it('a lost or broken one does not open the tabs the replies came from, nor close the others', async () => {
    for (const spoil of [(f: string) => fs.unlinkSync(f), (f: string) => fs.writeFileSync(f, '{'), (f: string) => fs.writeFileSync(f, '{}')]) {
      const r = await synthesis({ inputs: await replies() });
      spoil(manifest(r.paths));
      await expect(rebind(r, 'b')).rejects.toThrow(/tab "Bob" is one of the tabs the replies were copied from/);
      await expect(rebind(r, 'd')).resolves.toBe('rebind synthesize');
    }
  });

  it('a run of an earlier version goes by its manifest, and takes no tab without a usable one', async () => {
    const whole = await synthesis({ inputs: await replies() });
    older(whole.paths);
    await expect(rebind(whole, 'a')).rejects.toThrow(/tab "Ada" is one of the tabs/);
    await expect(rebind(whole, 'd')).resolves.toBe('rebind synthesize');
    for (const text of [null, '{', 'null', '{}', '{"inputs":[{"kind":"reply","name":"Ada"}]}']) {
      const r = await synthesis({ inputs: await replies() });
      older(r.paths);
      if (text === null) fs.unlinkSync(manifest(r.paths));
      else fs.writeFileSync(manifest(r.paths), text);
      await expect(rebind(r, 'd'), String(text)).rejects.toThrow(/cannot tell which tabs this run copied replies from/);
    }
  });

  it('a run that never had replies rebinds as before', async () => {
    const now = await synthesis({ input: 'What does QUOTED REPLIES (2) mean?' });
    await expect(rebind(now, 'd')).resolves.toBe('rebind synthesize');
    const before = await synthesis({ input: 'What does QUOTED REPLIES (2) mean?' });
    older(before.paths);
    await expect(rebind(before, 'd')).resolves.toBe('rebind synthesize');
  });
});

describe('4 · a tab whose agent changed during the copy', () => {
  it.each([['another agent', { fg: 'codex', pid: 99 }], ['the same agent started again', { fg: 'claude', pid: 99 }], ['another program in the same process', { fg: 'codex', pid: 11 }]])('%s: refused', async (_what, now) => {
    const tabs = TABS();
    const rex = fakeRex(tabs, { capture: async () => (Object.assign(tabs.a!, now), 'half of two') });
    await expect(captureReply(rex, 'a')).rejects.toThrow(/"Ada" .*changed while it was copied.*again/);
  });
});

describe('5 · an input box with nothing above it', () => {
  const RULE = '─'.repeat(40);
  const SCREENS = {
    codex: ['› Unsubmitted draft', '', '  gpt-x high · ~/repo'],
    claude: [RULE, '❯ Unsubmitted draft', RULE, '  80% context left'],
    agy: [RULE, '> Unsubmitted draft', RULE, '? for shortcuts'],
  } as const;
  it.each(['codex', 'claude', 'agy'] as const)('%s: the draft is not a reply; only --all takes it', async (provider) => {
    const lines = SCREENS[provider];
    const x = lastAnswer(lines, provider);
    expect(lines.slice(x.from, x.to + 1)).toEqual([]);
    const rex = fakeRex({ a: { label: 'Ada', fg: provider, pid: 1, text: lines.join('\n') }, b: { label: 'Bob', fg: 'claude', pid: 2, text: 'fine' } });
    const dir = path.join(tmp, 'out');
    await expect(runReplies(['--out', dir, 'a', 'b'], { rex, out: () => undefined })).rejects.toThrow(/a: "Ada" .*no answer.*--all.*nothing was copied/);
    expect(fs.existsSync(dir)).toBe(false);
    await runReplies(['--out', dir, '--all', 'a'], { rex, out: () => undefined });
    expect(readReplies(dir)[0]!.text).toBe(lines.join('\n'));
  });
});

describe('6, 7 · the end of a log', () => {
  const file = () => path.join(tmp, 'shell.log');
  const held = (t: LogTail) => t.lines.reduce((n, l) => n + Buffer.byteLength(l) + 1, 0);

  it('6: stays within the byte limit over many reads', () => {
    const t = new LogTail(file());
    const block = (`${'é'.repeat(499)}\n`).repeat(800); // 799 KB
    for (let i = 0; i < 4; i++) {
      fs.appendFileSync(file(), block);
      t.poll();
    }
    expect(held(t)).toBeLessThanOrEqual(LOG_TAIL_BYTES);
    expect(held(t)).toBeGreaterThan(LOG_TAIL_BYTES / 2);
    expect([t.cut, t.first + t.lines.length]).toEqual([true, 3200]);
    // An unfinished line that grows counts once.
    fs.writeFileSync(file(), '');
    const u = new LogTail(file(), { maxBytes: 100 });
    for (let i = 0; i < 9; i++) {
      fs.appendFileSync(file(), '0123456789');
      u.poll();
    }
    expect([u.lines, u.cut]).toEqual([['0123456789'.repeat(9)], false]);
  });

  it('7: one line longer than the limit shows its end', () => {
    fs.writeFileSync(file(), `${'x'.repeat(1_500_000)} the end\n`);
    const t = new LogTail(file());
    t.poll();
    expect(t.lines).toHaveLength(1);
    expect(t.lines[0]).toMatch(/x the end$/);
    expect(t.lines[0]!.length).toBeLessThanOrEqual(16 * 1024);
    expect(t.cut).toBe(true);
    fs.appendFileSync(file(), 'next\n');
    t.poll();
    expect(t.lines.at(-1)).toBe('next');
  });
});

describe('8, 9 · notifications', () => {
  beforeEach(() => writeNotifyPrefs({ gate: ['macos'], hold: ['macos'], finish: ['macos'] }));

  it('8: a hold that is cleared and raised again in one pass is told again, and a restart repeats neither', async () => {
    const r = await synthesis();
    const tabs = TABS();
    tabs.c!.fg = 'zsh';
    const sent: string[] = [];
    const follow = () => {
      const n = new Notifier({ send: (_c, x) => void sent.push(x.body) });
      n.follow(r.paths.engineDir);
      return open(r, fakeRex(tabs), (s) => n.update(r.paths.engineDir, s));
    };
    const host = follow();
    void host.kick();
    await until(() => sent.length === 1);
    await recover(host, 'synthesize', 'clear', {});
    await until(() => sent.length === 2);
    expect(host.snapshot().holds).toHaveLength(1);
    await host.kick();
    host.dispose();
    const again = follow();
    await again.kick();
    expect(again.snapshot().holds).toEqual(host.snapshot().holds);
    expect(sent).toHaveLength(2);
  });

  it('8: a hold told of by the version before is not told again', () => {
    const dir = path.join(tmp, 'engine');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'notified.json'), '["hold/w:1:dead_agent"]');
    const sent: string[] = [];
    const n = new Notifier({ send: (_c, x) => void sent.push(x.body) });
    const held = (seq: number) => ({ run_id: 'r', workflow: 'w', state: 'running', detail: '', nodes: [{ id: 'w', label: 'w', type: 'agent', status: 'working', iter: 1, holds: [{ id: 'w:1:dead_agent', reason: 'dead_agent', detail: '', seq }] } as NodeView] }) as unknown as RunSnapshot;
    n.update(dir, held(7));
    n.update(dir, held(7));
    expect(sent).toEqual([]);
    n.update(dir, held(9));
    expect(sent).toHaveLength(1);
  });

  it('9: nothing is sent that could not be recorded; it is once the record can be written', () => {
    const dir = path.join(tmp, 'engine');
    fs.mkdirSync(dir);
    const sent: string[] = [];
    const log: string[] = [];
    const n = new Notifier({ send: (_c, x) => void sent.push(x.body), log: (m) => log.push(m) });
    const s = { run_id: 'r', workflow: 'w', state: 'running', detail: '', nodes: [{ id: 'g', label: 'Go?', type: 'gate', status: 'waiting on you', iter: 1 }] } as unknown as RunSnapshot;
    fs.chmodSync(dir, 0o500);
    try {
      n.follow(dir);
      for (let i = 0; i < 3; i++) n.update(dir, s);
      expect(sent).toEqual([]);
      expect(log.filter((l) => /cannot write/.test(l))).toHaveLength(1); // not once per pass
    } finally {
      fs.chmodSync(dir, 0o700);
    }
    n.update(dir, s);
    n.update(dir, s);
    expect(sent).toEqual([expect.stringMatching(/^Run \S+ · Go\?: your decision$/)]);
  });
});

describe('10 · the variable picker', () => {
  it('offers only what can be written: keys the grammar takes, and names a shell can read', () => {
    const keys = ['ok', 'task.id', 'build-id', 'a}b', 'x '];
    const { workflow } = parseWorkflowOrThrow({
      version: 1,
      name: 'w',
      agents: { claude: { provider: 'claude' } },
      nodes: [
        { id: 'start', type: 'start' },
        { id: 'a', type: 'agent', agent: 'claude', workspace: 'scratch', prompt: 'p', verdicts: { done: { requires_data: keys } } },
        { id: 'sh', type: 'shell', cmd: 'true' },
        { id: 'done', type: 'end' },
      ],
      edges: [{ from: 'start.out', to: 'a' }, { from: 'a.done', to: 'sh' }, { from: 'sh.ok', to: 'done' }],
    }, {});
    const offered = referencesFor(workflow, 'sh').map((r) => r.text);
    expect(offered.filter((t) => t.includes('.data.'))).toEqual(['{{nodes.a.data.ok}}', '{{nodes.a.data.build-id}}']);
    expect(offered.filter((t) => t.startsWith('$WF_DATA_'))).toEqual(['$WF_DATA_A_OK']);
    for (const t of offered) {
      if (t.startsWith('$')) expect(t).toMatch(/^\$[A-Za-z_]\w*$/);
      else expect(parseTemplate(t), t).toMatchObject([{ ok: true, start: 0, end: t.length }]);
    }
  });
});

describe('11 · one $EDITOR per field', () => {
  let h: Harness;
  afterEach(() => h.close());
  const flow = { version: 1, name: 'mine', agents: { claude: { provider: 'claude' } }, nodes: [{ id: 'start', type: 'start' }, { id: 'w', type: 'agent', agent: 'claude', prompt: 'p' }, { id: 'done', type: 'end' }], edges: [{ from: 'start.out', to: 'w' }, { from: 'w.done', to: 'done' }] };
  /** Rex whose split waits for `go`. */
  function setup() {
    vi.stubEnv('REX_BLOCK', 'b-editor');
    h = editorHarness(savedFile(flow), { cols: 150, rows: 45 });
    const s = { splits: 0, there: true, go: (_e?: Error) => {} };
    h.a.rex = {
      sessionOf: async () => 's1',
      newSplit: () => (s.splits++, new Promise((ok, no) => (s.go = (e) => (e ? no(e) : ok({ block_ids: ['ed'] }))))),
      focus: async () => undefined,
      blockExists: async () => s.there,
    };
    return s;
  }
  /** Open the step's form and press the prompt's `Open in $EDITOR`. */
  const edit = async () => {
    if (!h.a.form) h.a.openForm('w');
    await h.use('editor:prompt');
  };

  it('a second one is refused while the first opens and while it is open; a failure or closing it lets go', async () => {
    const s = setup();
    await edit();
    await until(() => s.splits === 1);
    await edit();
    await new Promise((r) => setTimeout(r, 20));
    expect(s.splits).toBe(1);
    expect(h.dump()).toContain('w.prompt is open in your editor');
    // Nothing else edits it meanwhile: not typing, not a variable, not the form opened again.
    await h.esc();
    h.a.openForm('w');
    h.a.form.view.focus = 'prompt';
    await h.key(ch('x'));
    expect(h.a.form.view.model.dirty).toBe(false);
    expect(h.dump()).toContain('open in your editor: save and close it there first');
    s.go(new Error('no room'));
    await until(() => h.a.inEditor.size === 0);

    await edit();
    await until(() => s.splits === 2);
    s.go();
    await new Promise((r) => setTimeout(r, 20));
    await edit();
    expect(s.splits).toBe(2);
    s.there = false;
    await vi.waitFor(() => expect(h.a.inEditor.size).toBe(0), 5000);
    await edit();
    await until(() => s.splits === 3);
    s.go();
  });

  it('nor do the role instructions of one agent form open twice', async () => {
    const s = setup();
    h.a.openForm('w');
    await h.use('saveAgent');
    const m = h.a.mode;
    expect(m.kind).toBe('agentForm');
    h.a.onAgentForm(m, { kind: 'write', text: 'role' });
    await until(() => s.splits === 1);
    h.a.onAgentForm(m, { kind: 'write', text: 'role' });
    await new Promise((r) => setTimeout(r, 20));
    expect(s.splits).toBe(1);
    s.go();
  });
});

describe('12 · the copy limit is in bytes', () => {
  it('keeps at most 1 MB, whole characters, and says it was cut', async () => {
    const line = '世'.repeat(300);
    const text = Array.from({ length: 2000 }, () => line).join('\n'); // 0.6 M characters, 1.8 MB
    const c = await captureReply(fakeRex({ a: { label: 'Ada', fg: 'codex', pid: 1, text } }), 'a');
    expect(Buffer.byteLength(c.lines.join('\n'))).toBeLessThanOrEqual(LOG_TAIL_BYTES);
    expect(Buffer.byteLength(c.lines.join('\n'))).toBeGreaterThan(LOG_TAIL_BYTES - 2000);
    expect(c.lines.join('')).toMatch(/^世+$/);
    expect(c.cut).toMatch(/^only the last [\d,]+ lines were copied$/);
  });
});

describe('13 · copies that cannot be removed', () => {
  it('do not stop the next ones', () => {
    const old = newDraftDir();
    fs.writeFileSync(path.join(old, '1-ada.txt'), 'x');
    fs.chmodSync(old, 0o500);
    fs.utimesSync(old, 1, 1);
    try {
      expect(fs.existsSync(newDraftDir())).toBe(true);
    } finally {
      fs.chmodSync(old, 0o700);
    }
  });
});
