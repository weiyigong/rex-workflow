/** A Rex server and a daemon as the plugin sees them, without either. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import { afterEach } from 'vitest';
import type { Submit } from '../../../src/canvas/decisionDesk.ts';
import type { RexClient } from '../../../src/engine/rexClient.ts';
import type { CanvasDeps } from '../../../src/plugin/canvasBlock.ts';
import { DaemonFeed, type ReadOnlyDaemon } from '../../../src/plugin/daemonFeed.ts';
import type { DiscoveryOptions } from '../../../src/plugin/discovery.ts';
import { pluginDef } from '../../../src/plugin/index.ts';
import type { Outcome, Program, Step } from '../../../src/plugin/navigator.ts';
import { PluginConnection, type PluginDef } from '../../../src/plugin/rexProtocol.ts';
import type { CanvasFocus, CanvasFocusResult, IpcEvent, NodeView, RunSnapshot } from '../../../src/schema/ipc.ts';

export const settle = () => new Promise((r) => setTimeout(r, 5));

export function run(run_id: string, nodes: Partial<NodeView>[], over: Partial<RunSnapshot> = {}): RunSnapshot {
  return {
    run_id, repo: '/repo', workflow: 'wf', state: 'running', detail: '', rex_session: 'session:s', canvas_block: 'block:canvas', started_at: '2026-01-01T00:00:00.000Z', workflow_changed: false,
    nodes: nodes.map((n) => ({ id: 'x', type: 'agent', status: 'working', iter: 1, label: '', ...n }) as NodeView),
    edges: [], holds: [], overrides: [], ...over,
  } as RunSnapshot;
}

/** The other end of the pipes and of the terminal sockets. */
export function fakeRex(def: PluginDef) {
  const input = new PassThrough();
  const sent: any[] = [];
  const exits: number[] = [];
  const logs: string[] = [];
  const streams: { out: Buffer[]; sock: Duplex; frame(type: number, body: Buffer | string): void; text(): string }[] = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-plugin-'));
  let id = 0;
  new PluginConnection(def, {
    input,
    send: (line) => sent.push(JSON.parse(line)),
    connect: () => {
      const out: Buffer[] = [];
      const sock = new Duplex({ read() {}, write: (d: Buffer, _e, done) => (out.push(Buffer.from(d)), done()) });
      const frame = (type: number, body: Buffer | string) => {
        const b = Buffer.from(body as string);
        const head = Buffer.alloc(5);
        head[0] = type;
        head.writeUInt32BE(b.length, 1);
        sock.push(Buffer.concat([head, b]));
      };
      streams.push({ out, sock, frame, text: () => Buffer.concat(out).subarray(17).toString() });
      return sock;
    },
    exit: (code) => exits.push(code),
    log: (m) => logs.push(m),
  });
  const send = (m: object) => input.write(JSON.stringify(m) + '\n');
  const request = async (m: object) => {
    const mine = ++id;
    send({ id: mine, ...m });
    for (let i = 0; i < 200; i++) {
      const r = sent.find((x) => x.type === 'reply' && x.id === mine);
      if (r) return r;
      await settle();
    }
    throw new Error('no reply');
  };
  return {
    input, sent, exits, logs, streams, dir, send, request,
    hello: (api_revision = 69) => send({ type: 'hello', api_revision, rex_version: '1.1.0', name: 'rex-wf', data_endpoint: '/nowhere' }),
    create: (block_id: string, flavor: string, options?: object) => request({ type: 'block.create', session_id: 'session:s', block_id, creator: 'com.rexwf', flavor, ...(options ? { options } : {}) }),
    open: (block_id: string, columns = 100, rows = 20) => request({ type: 'terminal.open', block_id, stream_id: streams.length + 1, token: Buffer.alloc(16, 7).toString('base64url'), size: { columns, rows, cell_width: 9, cell_height: 18 } }),
    call: (block_id: string, method: string, args: object = {}) => request({ type: 'block.call', block_id, method, args }),
    event: (block_id: string, type: string, payload: object, seq = 1) => send({ type: 'block.event', block_id, seq, event: { type, payload } }),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

/** A daemon that answers from `runs`, and records what it was asked. */
export function fakeDaemon(runs: RunSnapshot[]) {
  const calls: { method: string; params: any }[] = [];
  const conns: { push(e: IpcEvent): void; drop(): void; closed: boolean }[] = [];
  const d = {
    runs, calls, conns,
    up: true,
    connects: 0,
    focus: (_: CanvasFocus): CanvasFocusResult => ({ status: 'current', handled: ['block:canvas'] }) as CanvasFocusResult,
    /** What `connectDaemon` would return. */
    connect: async (): Promise<ReadOnlyDaemon> => {
      d.connects++;
      if (!d.up) throw Object.assign(new Error('connect ENOENT'), { code: 'ENOENT' });
      const events: ((e: IpcEvent) => void)[] = [];
      const closers: (() => void)[] = [];
      const conn = {
        closed: false,
        push: (e: IpcEvent) => events.forEach((fn) => fn(e)),
        drop: () => {
          if (conn.closed) return;
          conn.closed = true;
          closers.forEach((fn) => fn());
        },
      };
      conns.push(conn);
      return {
        call: async (method: string, params: any) => {
          calls.push({ method, params });
          if (conn.closed) throw new Error('daemon connection closed');
          if (method === 'status') return { runs: d.runs.filter((r) => (params.run_id ? r.run_id === params.run_id : r.state !== 'ended')) };
          if (method === 'canvas_focus') return d.focus(params);
          return { ok: true };
        },
        onEvent: (fn: (e: IpcEvent) => void) => void events.push(fn),
        onClose: (fn: () => void) => void closers.push(fn),
        close: () => conn.drop(),
      } as ReadOnlyDaemon;
    },
    /** The run's folder is gone. */
    remove: (run_id: string) => {
      d.runs = d.runs.filter((r) => r.run_id !== run_id);
      conns.at(-1)!.push({ event: 'run_removed', run_id });
    },
    /** A pushed update of a run. */
    push: (r: RunSnapshot) => {
      d.runs = [...d.runs.filter((x) => x.run_id !== r.run_id), r];
      conns.at(-1)!.push({ event: 'run_update', run_id: r.run_id, snapshot: r } as IpcEvent);
    },
    asked: (method: string) => calls.filter((c) => c.method === method).length,
  };
  return d;
}

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((fn) => fn()));

export interface BlockSetup {
  outcome?: (where: string, s: Step) => Promise<Outcome> | Outcome;
  submit?: Submit;
  view?: (label: string, files: string[]) => Promise<void>;
  start?: (p: Program) => Promise<Outcome>;
  discovery?: DiscoveryOptions;
  now?: () => number;
  /** What a canvas block needs besides. */
  rex?: object;
  control?: CanvasDeps['canvas']['connect'];
  join?: CanvasDeps['canvas']['join'];
}

/** The whole plugin on a fake Rex and a fake daemon, and what a person at a block can do. */
export async function setupBlocks(runs: RunSnapshot[], o: BlockSetup | BlockSetup['outcome'] = {}) {
  const s: BlockSetup = typeof o === 'function' ? { outcome: o } : o;
  const outcome = s.outcome ?? ((): Outcome => ({ status: 'focused', message: 'there' }));
  const daemon = fakeDaemon(runs);
  const went: [string, string, string][] = [];
  const started: Program[] = [];
  const viewed: [string, string[]][] = [];
  const said: string[] = [];
  const feed = new DaemonFeed({ connect: daemon.connect, retryMs: 20, retryMaxMs: 40 });
  const go = (where: string) => async (from: string, step: Step) => (went.push([where, from, step.key]), outcome(where, step));
  const base = pluginDef({
    feed,
    navigator: {
      open: go('open'), canvas: go('canvas'),
      start: async (_, p) => (started.push(p), s.start?.(p) ?? { status: 'focused', message: `opened ${p.label}` }),
      view: async (_, label, files) => (viewed.push([label, files]), s.view?.(label, files)),
    },
    submit: s.submit ?? (async () => { throw new Error('nothing may be decided here'); }),
    discovery: { readIndex: () => ({}), ...s.discovery },
    ...(s.now ? { now: s.now } : {}),
    canvas: { rex: { openBlocks: async () => new Set(), ...s.rex } as unknown as RexClient, log: (m) => void said.push(m), ...(s.control ? { connect: s.control } : {}), join: s.join ?? (async () => { throw new Error('no daemon'); }) },
  });
  const made = new Map<string, any>();
  const def: PluginDef = { ...base, flavors: base.flavors.map((f) => ({ ...f, create: (ctx, opts, saved) => { const b = f.create(ctx, opts, saved); made.set(ctx.id, b); return b; } })) };
  const rex = fakeRex(def);
  rex.hello();
  const attach = async (id: string, cols = 100, rows = 20) => {
    await rex.open(id, cols, rows);
    await settle();
    const stream = rex.streams.at(-1)!;
    const screen = (): string => (made.get(id).scr ?? made.get(id).app.scr).dump();
    const lines = () => screen().split('\n');
    const at = (text: string): [number, number] => {
      const y = lines().findIndex((l) => l.includes(text));
      if (y < 0) throw new Error(`no "${text}" in\n${screen()}`);
      return [lines()[y]!.indexOf(text) + 1, y + 1];
    };
    const type = async (d: string) => { stream.frame(1, d); await settle(); };
    const click = (x: number, y: number) => type(`\x1b[<0;${x};${y}M\x1b[<0;${x};${y}m`);
    return {
      block: made.get(id), stream, screen, lines, type, click,
      line: (what: string) => lines().findIndex((l) => l.includes(what)) + 1,
      clickOn: async (text: string) => { const [x, y] = at(text); await click(x + 1, y); },
      /** A key as Rex sends it: what it is bound to, the key, and later its release. */
      press: async (key: string, actions: { method: string; args?: object }[] = [], code = key === '\r' ? 13 : key === '\x1b[27u' ? 27 : key.toLowerCase().codePointAt(0)!) => {
        stream.frame(5, JSON.stringify(actions.length ? { actions } : {}));
        stream.frame(1, key);
        stream.frame(1, `\x1b[${code};1:3u`);
        await settle();
      },
      list: async () => (await rex.call(id, 'list')).result,
      call: async (m: string, a?: object) => (await rex.call(id, m, a)).result,
      error: async (m: string, a?: object) => (await rex.call(id, m, a)).error,
      /** Starts the action, and says how it ended. */
      go: async (m: string) => {
        const first = (await rex.call(id, m)).result;
        if (first.status !== 'opening') return first;
        await settle();
        return (await rex.call(id, 'list')).result.last;
      },
      checkpoints: () => rex.sent.filter((m) => m.action?.type === 'checkpoint').length,
    };
  };
  const open = async (id: string, flavor: string, options?: object, cols?: number, rows?: number) => {
    await rex.create(id, flavor, options);
    return attach(id, cols, rows);
  };
  cleanups.push(() => {
    for (const b of made.values()) b.close();
    rex.cleanup();
  });
  return { daemon, feed, rex, went, started, viewed, said, open, attach };
}
