/** A Rex server and a daemon as the plugin sees them, without either. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import type { ReadOnlyDaemon } from '../../../src/plugin/daemonFeed.ts';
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
