/** The pipe protocol of Rex API revision 69, against a stand-in for Rex. */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scrubEnv } from '../../src/plugin/env.ts';
import { Keymap, keyName } from '../../src/plugin/keymap.ts';
import { type BoundAction, type BlockContext, type KeyBinding, MethodError, type PluginBlock, type PluginDef, type Size, defaultKeys, pluginPipes, reportedKeys, welcome } from '../../src/plugin/rexProtocol.ts';
import { pluginDef, prepareEnv } from '../../src/plugin/index.ts';
import { DaemonFeed } from '../../src/plugin/daemonFeed.ts';
import { fakeRex, run, settle, setupBlocks } from './helpers/plugin.ts';

/** Records what Rex told it. */
class Probe implements PluginBlock {
  got: [string, unknown?, unknown?][] = [];
  keys: KeyBinding[] = [];
  readonly ctx: BlockContext;
  readonly options: object;
  readonly saved: unknown;
  constructor(ctx: BlockContext, options: object, saved: unknown) {
    this.ctx = ctx;
    this.options = options;
    this.saved = saved;
  }
  open(s: Size) { this.got.push(['open', s]); this.ctx.write('hi'); }
  resize(s: Size) { this.got.push(['resize', s]); }
  input(d: string, actions?: BoundAction[]) { this.got.push(actions ? ['input', d, actions] : ['input', d]); if (d === 'boom') throw new Error('a bug'); }
  keysChanged(k: KeyBinding[]) { this.keys = k; }
  call(method: string, args: Record<string, unknown>) {
    if (args.fail) throw new MethodError('conflict', 'not now');
    return { method, args };
  }
  save() { return { selected: 'a' }; }
  close(o: { permanent: boolean }): void | Promise<void> { this.got.push(['close', o.permanent]); }
}

let blocks: Probe[] = [];
const def: PluginDef = {
  version: '9.9.9', creator: 'com.rexwf', title: 'T', description: 'D',
  flavors: [{ name: 'probe', title: 'Probe', description: 'P', create: (c, o, s) => { const b = new Probe(c, o, s); blocks.push(b); return b; } }],
  events: {},
  methods: {
    go: { title: 'Go There', description: 'Goes.', category: 'Workflow', keywords: 'jump' },
    down: { title: 'Down', description: 'Moves.', category: 'Workflow', repeats: true },
  },
  keys: [{ key: 'enter', action: 'go' }, { key: 'j', action: 'down' }],
};

let rexes: ReturnType<typeof fakeRex>[] = [];
const rexWith = (d: PluginDef = def) => {
  const r = fakeRex(d);
  rexes.push(r);
  return r;
};
afterEach(() => {
  rexes.forEach((r) => r.cleanup());
  rexes = [];
  blocks = [];
});

describe('hello', () => {
  it('answers revision 69 with a welcome', async () => {
    const rex = rexWith();
    rex.hello();
    await settle();
    expect(rex.sent).toEqual([welcome(def)]);
    expect(rex.sent[0]).toMatchObject({ type: 'welcome', api_revision: 69, version: '9.9.9' });
  });

  it.each([68, 70, undefined])('says bye to revision %s and exits cleanly', async (revision) => {
    const rex = rexWith();
    rex.send({ type: 'hello', api_revision: revision, data_endpoint: '/x' });
    await settle();
    expect(rex.sent).toHaveLength(1);
    expect(rex.sent[0]).toMatchObject({ type: 'bye', reason: expect.stringContaining('revision 69 only') });
    expect(rex.exits).toEqual([0]);
  });

  it('declares action, actions and default keys for every titled method of the real plugin', () => {
    const real = pluginDef({ feed: new DaemonFeed(), navigator: {} as never, submit: (async () => {}) as never, canvas: { rex: {} as never } });
    const [creator] = (welcome(real) as any).creators;
    expect(creator.name).toBe('com.rexwf');
    expect(creator.flavors.map((f: any) => f.name)).toEqual(['needs_you', 'monitor', 'home', 'canvas']);
    for (const f of creator.flavors) expect(f).toMatchObject({ ui: ['terminal'], bound_actions: true });
    expect(creator.flavors[2].options_schema.properties).toHaveProperty('repo');
    expect(creator.flavors[3]).toMatchObject({ title: 'Workflow: Canvas', options_schema: { additionalProperties: false } });
    expect(Object.fromEntries(Object.entries<any>(creator.flavors[3].options_schema.properties).map(([k, v]) => [k, v.type]))).toEqual({ run: 'string', repo: 'string', state_id: 'string', node: 'string', iter: 'integer', pending_gate: 'boolean', any_state: 'boolean' });
    // A card is opened by a method, and used by a person: no method carries a choice.
    expect(Object.keys(creator.api.methods).filter((m) => /decide|gate|approve/.test(m))).toEqual(['decide_selected']);
    expect(creator.api.methods.decide_selected.input_schema).toEqual({ type: 'object', additionalProperties: false });
    expect(Object.keys(creator.api.methods)).toEqual(expect.arrayContaining(['list', 'select', 'open_selected', 'focus_selected', 'refresh', 'toggle_help']));
    for (const [name, m] of Object.entries<any>(creator.api.methods)) {
      expect(m.action).toMatchObject({ title: expect.any(String), category: 'Workflow', description: expect.any(String) });
      expect(m.actions).toHaveLength(1);
      expect(m.actions[0]).toMatchObject({ name, title: m.action.title, category: m.action.category, description: m.action.description });
    }
    for (const k of creator.api.keys) expect(k.title).toBe(creator.api.methods[k.action].action.title);
    expect(creator.api.keys).toContainEqual({ key: 'enter', action: 'open_selected', title: expect.any(String) });
    for (const [key, action] of [['L', 'toggle_view'], ['a', 'toggle_routes'], ['i', 'toggle_inspector'], ['v', 'view_files']]) expect(creator.api.keys).toContainEqual({ key, action, title: expect.any(String) });
    expect(new Set(creator.api.keys.map((k: any) => k.key)).size).toBe(creator.api.keys.length);
  });
});

describe('requests', () => {
  it('creates, calls, saves and restores a block', async () => {
    const rex = rexWith();
    rex.hello();
    expect(await rex.create('b1', 'probe', { run: 'r' })).toEqual({ type: 'reply', id: 1 });
    expect(blocks[0]).toMatchObject({ options: { run: 'r' }, saved: null });
    expect((await rex.call('b1', 'go', { a: 1 })).result).toEqual({ method: 'go', args: { a: 1 } });
    await rex.request({ type: 'block.snapshot', block_id: 'b1', dir: rex.dir });
    expect(fs.readdirSync(rex.dir)).toEqual(['state.json']);
    const again = rexWith();
    again.hello();
    await again.request({ type: 'block.restore', block_id: 'b1', flavor: 'probe', options: { run: 'r' }, dir: rex.dir });
    expect(blocks[1]).toMatchObject({ options: { run: 'r' }, saved: { selected: 'a' } });
  });

  it('restores from nothing when the saved state is missing or broken', async () => {
    const rex = rexWith();
    fs.writeFileSync(path.join(rex.dir, 'state.json'), '{"sel');
    await rex.request({ type: 'block.restore', block_id: 'b1', flavor: 'probe', dir: rex.dir });
    await rex.request({ type: 'block.restore', block_id: 'b2', flavor: 'probe', dir: '/nonexistent' });
    expect(blocks.map((b) => b.saved)).toEqual([null, null]);
  });

  it('answers with an error code instead of failing', async () => {
    const rex = rexWith();
    await rex.create('b1', 'probe');
    expect((await rex.create('b2', 'other')).error.code).toBe('not_found');
    expect((await rex.call('b1', 'toString')).error.code).toBe('not_found');
    expect((await rex.call('gone', 'go')).error.code).toBe('not_found');
    expect((await rex.call('b1', 'go', { fail: true })).error).toEqual({ code: 'conflict', message: 'not now' });
    expect((await rex.request({ type: 'block.dance' })).error.code).toBe('bad_request');
    expect(await rex.request({ type: 'ping' })).toEqual({ type: 'reply', id: 7 });
  });

  it('survives lines that are not JSON, split UTF-8 and messages it does not know', async () => {
    const rex = rexWith();
    rex.input.write('not json\n\n');
    rex.send({ type: 'stopping' });
    rex.send({ type: 'cancel', id: 99 });
    await rex.create('b1', 'probe');
    const line = Buffer.from(JSON.stringify({ id: 50, type: 'block.call', block_id: 'b1', method: 'go', args: { s: 'é漢' } }) + '\n');
    const cut = line.indexOf(Buffer.from('漢')) + 1;
    rex.input.write(line.subarray(0, cut));
    await settle();
    rex.input.write(line.subarray(cut));
    await settle();
    expect(rex.sent.find((m) => m.id === 50).result.args.s).toBe('é漢');
    expect(rex.sent.some((m) => m.id === 99)).toBe(false);
    expect(rex.logs).toHaveLength(1);
  });

  it('sends checkpoints and numbered events for a block', async () => {
    const rex = rexWith();
    await rex.create('b1', 'probe');
    blocks[0]!.ctx.checkpoint();
    blocks[0]!.ctx.emit('selection_changed', { key: 'k' });
    blocks[0]!.ctx.emit('selection_changed', { key: 'l' });
    // Rex 1.1.0-preview.4 takes a snapshot for this one, and ignores a top-level `checkpoint` message.
    expect(rex.sent[1]).toEqual({ type: 'block.action', block_id: 'b1', seq: 1, action: { type: 'checkpoint', payload: {} } });
    expect(rex.sent.slice(2).map((m) => [m.seq, m.action.type, m.action.payload.payload.key])).toEqual([[2, 'event', 'k'], [3, 'event', 'l']]);
  });
});

describe('a terminal', () => {
  it('says what a key is bound to, for that key only', async () => {
    const rex = rexWith();
    rex.hello();
    await rex.create('b1', 'probe');
    await rex.open('b1');
    const s = rex.streams[0]!;
    s.frame(5, '{"actions":[{"method":"down","default":true},{"method":"go","args":{"n":1}},{"method":5}]}');
    s.frame(1, 'j');
    s.frame(1, '\x1b[106;1:3u');
    s.frame(5, '{}');
    s.frame(1, 'q');
    s.frame(5, 'not json');
    s.frame(1, 'z');
    await settle();
    expect(blocks[0]!.got.filter((g) => g[0] === 'input')).toEqual([['input', 'j', [{ method: 'down' }, { method: 'go', args: { n: 1 } }]], ['input', '\x1b[106;1:3u'], ['input', 'q', []], ['input', 'z']]);
  });

  it('introduces itself with the token, and reads input and sizes from frames however they are cut', async () => {
    const rex = rexWith();
    await rex.create('b1', 'probe');
    await rex.open('b1', 80, 24);
    const s = rex.streams[0]!;
    expect(Buffer.concat(s.out).subarray(0, 17)).toEqual(Buffer.concat([Buffer.from([1]), Buffer.alloc(16, 7)]));
    expect(s.text()).toBe('hi');
    const size = Buffer.alloc(16);
    [120, 40, 9, 18].forEach((n, i) => size.writeUInt32BE(n, i * 4));
    s.frame(2, size);
    s.frame(3, Buffer.from([1]));
    s.frame(4, '{"client":"c"}');
    s.frame(9, 'from the future');
    const bytes = Buffer.from('漢');
    s.sock.push(Buffer.from([1, 0, 0]));
    s.sock.push(Buffer.from([0, 1, bytes[0]!]));
    s.frame(1, bytes.subarray(1));
    await settle();
    expect(blocks[0]!.got).toEqual([
      ['open', { cols: 80, rows: 24, cellW: 9, cellH: 18 }],
      ['resize', { cols: 120, rows: 40, cellW: 9, cellH: 18 }],
      ['input', '漢'],
    ]);
  });

  it('a new stream replaces the old one, whose input no longer counts', async () => {
    const rex = rexWith();
    await rex.create('b1', 'probe');
    await rex.open('b1');
    await rex.open('b1');
    rex.streams[0]!.frame(1, 'old');
    rex.streams[1]!.frame(1, 'new');
    await settle();
    expect(blocks[0]!.got.filter(([k]) => k === 'input')).toEqual([['input', 'new']]);
  });

  it("one block's bug stays its own", async () => {
    const rex = rexWith();
    await rex.create('b1', 'probe');
    await rex.open('b1');
    rex.streams[0]!.frame(1, 'boom');
    rex.streams[0]!.frame(1, 'x');
    await settle();
    expect(blocks[0]!.got.at(-1)).toEqual(['input', 'x']);
    expect(rex.logs[0]).toContain('a bug');
    expect(rex.exits).toEqual([]);
  });
});

describe('keys_changed', () => {
  const shown = (b: Probe) => b.keys.map((k) => `${k.key}:${k.action}:${k.title}`);
  it('takes the reported keys with local titles, none when all are unbound, and the defaults without an owner', async () => {
    const rex = rexWith();
    await rex.create('b1', 'probe');
    const [b] = blocks as [Probe];
    expect(b.keys).toEqual(defaultKeys(def));
    rex.event('b1', 'keys_changed', { keys: [{ key: 'x', action: 'go' }, { key: 'j', action: 'down', title: 'Down' }, { key: 'q', action: 'unknown' }] }, 7);
    await settle();
    expect(shown(b)).toEqual(['x:go:Go There', 'j:down:Down']);
    expect(rex.sent).toContainEqual({ type: 'ack', block_id: 'b1', seq: 7 });
    rex.event('b1', 'keys_changed', { keys: [] });
    await settle();
    expect(b.keys).toEqual([]);
    rex.event('b1', 'keys_changed', {});
    await settle();
    expect(b.keys).toEqual(defaultKeys(def));
  });

  it('acknowledges every event, also those it does not use', async () => {
    const rex = rexWith();
    rex.event('nobody', 'session_attached', {}, 3);
    await settle();
    expect(rex.sent).toEqual([{ type: 'ack', block_id: 'nobody', seq: 3 }]);
  });

  it('keeps the arguments of a binding', () => {
    expect(reportedKeys(def, { keys: [{ key: 'x', action: 'go', args: { key: 'k' } }] })).toEqual([{ key: 'x', action: 'go', title: 'Go There', args: { key: 'k' } }]);
  });
});

describe('the end', () => {
  it('shutdown closes blocks and streams, then says bye', async () => {
    const rex = rexWith();
    await rex.create('b1', 'probe');
    await rex.open('b1');
    rex.send({ type: 'shutdown', grace_ms: 1000 });
    await settle();
    expect(rex.sent.slice(-2)).toEqual([
      { type: 'data.closed', block_id: 'b1', stream_id: 1, code: 7, count: 2, message: expect.any(String) },
      { type: 'bye', reason: 'shutdown' },
    ]);
    expect(blocks[0]!.got.at(-1)).toEqual(['close', false]); // Rex brings it back in the next process
    expect(rex.exits).toEqual([0]);
  });

  it('exits when Rex is gone', async () => {
    const rex = rexWith();
    rex.input.end();
    await settle();
    expect(rex.exits).toEqual([0]);
  });
});

describe('a block that says something while it is being made', () => {
  const early: PluginDef = { ...def, flavors: [{ ...def.flavors[0]!, create: (c, o, s) => {
    if ((o as { bad?: boolean }).bad) { c.checkpoint(); throw new MethodError('bad_request', 'no'); }
    const b = new Probe(c, o, s);
    c.checkpoint();
    c.emit('selection_changed', { key: 'first' });
    blocks.push(b);
    return b;
  } }] };

  it('is heard, in that order, once it is there', async () => {
    const rex = rexWith(early);
    await rex.create('b1', 'probe');
    const said = rex.sent.filter((m) => m.type === 'block.action').map((m) => [m.block_id, m.seq, m.action.type]);
    expect(said).toEqual([['b1', 1, 'checkpoint'], ['b1', 2, 'event']]);
    blocks[0]!.ctx.checkpoint();
    expect(rex.sent.at(-1)).toMatchObject({ seq: 3 });
  });

  it('says nothing when it was not made', async () => {
    const rex = rexWith(early);
    expect((await rex.create('b1', 'probe', { bad: true })).error.code).toBe('bad_request');
    expect(rex.sent.filter((m) => m.type === 'block.action')).toEqual([]);
  });
});

describe('what goes to which terminal', () => {
  /** Says goodbye to its terminal, as a canvas does. */
  class Polite extends Probe {
    detach() { this.ctx.write('BYE'); this.got.push(['detach']); }
  }
  const polite: PluginDef = { ...def, flavors: [{ ...def.flavors[0]!, create: (c, o, s) => { const b = new Polite(c, o, s); blocks.push(b); return b; } }] };

  it('the end of one goes to that one, also when the next one is there already', async () => {
    const rex = rexWith(polite);
    await rex.create('b1', 'probe');
    await rex.open('b1');
    await rex.open('b1');
    await settle();
    expect(rex.streams.map((s) => s.text())).toEqual(['hiBYE', 'hi']);
    expect(blocks[0]!.got.map(([k]) => k)).toEqual(['open', 'detach', 'open']);
  });

  it('a block that is made again under its id lets go of the terminal of the old one', async () => {
    const rex = rexWith(polite);
    await rex.create('b1', 'probe');
    await rex.open('b1');
    await rex.create('b1', 'probe');
    await settle();
    expect(blocks[0]!.got.at(-1)).toEqual(['close', false]);
    expect(rex.streams[0]!.sock.writableEnded).toBe(true);
    await rex.open('b1');
    rex.streams[0]!.frame(1, 'old');
    rex.streams[1]!.frame(1, 'new');
    await settle();
    expect(blocks[0]!.got.filter(([k]) => k === 'input')).toEqual([]);
    expect(blocks[1]!.got.filter(([k]) => k === 'input')).toEqual([['input', 'new']]);
    expect(rex.streams[0]!.text()).toBe('hi');
  });

  it('a list that has no terminal draws nothing until it has one again', async () => {
    const t = await setupBlocks([run('r1', [{ id: 'a', label: 'Alpha', status: 'needs you' }])]);
    const b = await t.open('m', 'monitor', { run: 'r1' });
    b.block.detach();
    const text = b.stream.text();
    t.daemon.push(run('r1', [{ id: 'a', label: 'Beta', status: 'needs you' }]));
    await new Promise((r) => setTimeout(r, 1200)); // it draws the time each second
    expect(b.stream.text()).toBe(text);
    expect((await t.attach('m')).screen()).toContain('Beta');
  });
});

describe('what a closed block still puts away', () => {
  const slow = (done: () => Promise<void>): PluginDef => ({ ...def, flavors: [{ ...def.flavors[0]!, create: (c, o, s) => {
    const b = new Probe(c, o, s);
    b.close = (x) => { b.got.push(['close', x.permanent]); return done(); };
    blocks.push(b);
    return b;
  } }] });

  it('holds up no reply, but the end of the process', async () => {
    let done!: () => void;
    const rex = rexWith(slow(() => new Promise((r) => (done = r))));
    await rex.create('b1', 'probe');
    expect((await rex.request({ type: 'block.close', block_id: 'b1' })).error).toBeUndefined();
    expect(blocks[0]!.got).toEqual([['close', true]]);
    rex.send({ type: 'shutdown' });
    await settle();
    await settle();
    expect(rex.exits).toEqual([]);
    done();
    await settle();
    expect(rex.exits).toEqual([0]);
    expect(rex.sent.at(-1)).toEqual({ type: 'bye', reason: 'shutdown' });
  });

  it('does not hold it up for ever, nor when it fails', async () => {
    const rex = rexWith(slow(() => new Promise(() => {})));
    await rex.create('b1', 'probe');
    await rex.request({ type: 'block.close', block_id: 'b1' });
    const began = Date.now();
    rex.send({ type: 'shutdown' });
    await vi.waitFor(() => expect(rex.exits).toEqual([0]), { timeout: 4000 });
    expect(Date.now() - began).toBeLessThan(3000);
    const bad = rexWith(slow(async () => { throw new Error('Rex is gone'); }));
    await bad.create('b1', 'probe');
    await bad.request({ type: 'block.close', block_id: 'b1' });
    bad.send({ type: 'shutdown' });
    await settle();
    expect(bad.exits).toEqual([0]);
    expect(bad.logs.join('\n')).toContain('Rex is gone');
  });
});

describe('the environment', () => {
  it('loses every token, provider setting and caller identity, and keeps what the plugin needs', () => {
    const keep = {
      PATH: '/bin', HOME: '/h', USER: 'u', SHELL: '/bin/sh', TERM: 'xterm', LANG: 'C', LC_ALL: 'C', TMPDIR: '/t', TZ: 'UTC', XDG_CONFIG_HOME: '/c', XDG_RUNTIME_DIR: '/x',
      REX_SERVER: 'unix:///s', REX_CONFIG: '/i', REX_BIN_DIR: '/r', REX_WF_STATE_DIR: '/w', REX_WF_REX_BIN: '/r/rex', REX_WF_REX_SERVER: 'unix:///s', REX_WF_NODE_BIN: '/n',
    };
    const gone = {
      ANTHROPIC_API_KEY: 'x', ANTHROPIC_BASE_URL: 'x', OPENAI_API_KEY: 'x', GEMINI_API_KEY: 'x', GOOGLE_APPLICATION_CREDENTIALS: 'x', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'x',
      CODEX_HOME: 'x', ANTIGRAVITY_X: 'x', AWS_SECRET_ACCESS_KEY: 'x', GITHUB_TOKEN: 'x', OSC7577_TOKEN: 'x',
      // Names that no list of what to drop would have.
      GITHUB_PAT: 'x', PGPASSWORD: 'x', DOCKER_AUTH_CONFIG: 'x', NPM_CONFIG__AUTH: 'x', XDG_TOKEN: 'x', LC_TOKEN_X: 'x', REX_WF_TOKEN: 'x', DATABASE_URL: 'x', NODE_OPTIONS: 'x',
      REX_BLOCK: 'x', REX_SESSION: 'x', REX_CLIENT: 'x', REX_WF_NODE: 'x', REX_WF_TICKET: 'x', REX_WF_RUN: 'x', REX_WF_RUN_REPO: 'x',
    };
    const env: NodeJS.ProcessEnv = { ...keep, ...gone };
    expect(scrubEnv(env).sort()).toEqual(Object.keys(gone).sort());
    expect(env).toEqual(keep);
  });

  it('follows the command line, for itself and for what it starts, whatever Rex was started with', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/bin', REX_SERVER: 'unix:///other', GITHUB_PAT: 'x' };
    prepareEnv({ dirs: '/tools', server: 'unix:///iso', stateDir: '/iso/wf' }, env);
    expect(env).toEqual({ PATH: '/tools:/bin', REX_SERVER: 'unix:///iso', REX_WF_REX_SERVER: 'unix:///iso', REX_WF_STATE_DIR: '/iso/wf' });
    const plain: NodeJS.ProcessEnv = { REX_SERVER: 'unix:///s' };
    prepareEnv({}, plain);
    expect(plain).toEqual({ REX_SERVER: 'unix:///s' });
  });

  it('takes the pipes from REX_PLUGIN_PIPES once', () => {
    const env: NodeJS.ProcessEnv = { REX_PLUGIN_PIPES: '3,4' };
    expect(pluginPipes(env)).toEqual({ input: 3, output: 4 });
    expect(env).toEqual({});
    expect(pluginPipes(env)).toBeNull();
    expect(pluginPipes({ REX_PLUGIN_PIPES: 'x' })).toBeNull();
  });
});

describe('the keymap', () => {
  it('names keys as Rex does, whatever the order of modifiers', () => {
    expect(keyName({ kind: 'key', name: 'pgdn' } as never)).toBe('pgdown');
    expect(keyName({ kind: 'char', ch: 'f', ctrl: true } as never)).toBe('ctrl+f');
    const m = new Keymap();
    m.set([{ key: 'alt+ctrl+f', action: 'refresh', title: '' }, { key: 'up', action: 'select_previous', title: '' }, { key: '+', action: 'toggle_help', title: '' }]);
    expect(m.find({ kind: 'char', ch: 'f', ctrl: true, alt: true } as never)?.action).toBe('refresh');
    expect(m.find({ kind: 'char', ch: '+' } as never)?.action).toBe('toggle_help');
    expect(m.find({ kind: 'char', ch: 'F' } as never)).toBeUndefined();
    expect(m.of('select_previous')).toEqual(['↑']);
  });
});

