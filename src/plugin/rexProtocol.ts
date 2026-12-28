/**
 * The pipe protocol between Rex and an external block plugin (`rex.plugin{ command = … }`). Rex does not
 * document it: this file has all that rex-wf knows about it, measured on API revision 69,
 * and refuses every other revision.
 *
 * Control messages are JSON lines on two inherited descriptors (`REX_PLUGIN_PIPES=in,out`). Each open
 * terminal is a Unix socket: the plugin sends 0x01 and a 16-byte token and then plain terminal output;
 * Rex sends frames of a type byte, a big-endian length and a body.
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { Duplex, Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { TESTED_API_REVISION } from './contract.ts';

export interface Size {
  cols: number;
  rows: number;
  /** Of a cell, in pixels. */
  cellW: number;
  cellH: number;
}

export interface KeyBinding {
  /** As Rex writes it: `enter`, `j`, `ctrl+f`. */
  key: string;
  action: string;
  title: string;
  args?: Record<string, unknown>;
}

/** A method that a key the user pressed is bound to, whoever bound it. */
export interface BoundAction {
  method: string;
  args?: Record<string, unknown>;
}

export interface MethodDef {
  title: string;
  description: string;
  category: string;
  /** More words to find it by in the Command Palette. */
  keywords?: string;
  /** Holding the key down repeats it. */
  repeats?: boolean;
  input_schema?: object;
}

export interface BlockContext {
  readonly id: string;
  /** Where it was made. It may have been moved since. */
  readonly session?: string;
  /** Terminal output. Dropped while no terminal is open. */
  write(s: string): void;
  emit(name: string, payload: object): void;
  /** Ask Rex to save the block soon: the presentation state changed. */
  checkpoint(): void;
}

export interface PluginBlock {
  /** A terminal opened, possibly in place of an earlier one: start it from nothing. */
  open(size: Size): void;
  resize(size: Size): void;
  /** Its terminal was closed, or another one is about to take its place. What is written in here still goes to the old one. */
  detach?(): void;
  /**
   * `actions`: what the key in `data` is bound to, for the block to do or to leave (in a text field it is
   * text). Undefined when Rex does not say: a key release, or input that did not come from a keyboard.
   */
  input(data: string, actions?: BoundAction[]): void;
  /** The keys that work now, for whoever uses the block. Called before `open`, and when they change. */
  keysChanged(keys: KeyBinding[]): void;
  call(method: string, args: Record<string, unknown>): unknown;
  /** Presentation preferences only: Rex writes them to disk. */
  save(): unknown;
  /**
   * `permanent`: the block is gone. Else only this process ends, and Rex brings the block back in the next one.
   * Of what still goes on after this, the end of the process waits for a moment.
   */
  close(o: { permanent: boolean }): void | Promise<void>;
}

export interface FlavorDef {
  name: string;
  title: string;
  description: string;
  options_schema?: object;
  create(ctx: BlockContext, options: Record<string, unknown>, saved: unknown): PluginBlock;
}

export interface PluginDef {
  version: string;
  creator: string;
  title: string;
  description: string;
  flavors: FlavorDef[];
  events: Record<string, object>;
  methods: Record<string, MethodDef>;
  /** Default shortcuts. The user changes them with `rex.bind` and `rex.unbind`. */
  keys: { key: string; action: string }[];
}

/** An error that Rex passes on to the caller of a method with its code. */
export class MethodError extends Error {
  readonly code: 'bad_request' | 'not_found' | 'conflict';
  constructor(code: MethodError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

const NO_ARGS = { type: 'object', additionalProperties: false };

/**
 * The answer to `hello`. With `bound_actions`, a key that is bound to a method arrives as input, with a
 * frame before it that names the method. Without, Rex calls the method for each key the user bound, and an
 * open text field never sees that key. Each titled method says what it is twice: without `actions` it is missing from
 * the Command Palette, and without `action` Rex drops its shortcuts from `keys_changed`.
 */
export function welcome(def: PluginDef): object {
  const methods = Object.fromEntries(Object.entries(def.methods).map(([name, m]) => {
    const action = { title: m.title, category: m.category, description: m.description, ...(m.repeats ? { repeats: true } : {}) };
    return [name, { description: m.description, input_schema: m.input_schema ?? NO_ARGS, action, actions: [{ name, ...action, ...(m.keywords ? { keywords: m.keywords } : {}) }] }];
  }));
  return {
    type: 'welcome',
    api_revision: TESTED_API_REVISION,
    version: def.version,
    creators: [{
      name: def.creator,
      title: def.title,
      description: def.description,
      flavors: def.flavors.map((f) => ({ name: f.name, title: f.title, description: f.description, options_schema: f.options_schema ?? NO_ARGS, ui: ['terminal'], bound_actions: true })),
      api: { events: def.events, methods, keys: defaultKeys(def).map(({ key, action, title }) => ({ key, action, title })) },
    }],
  };
}

export function defaultKeys(def: Pick<PluginDef, 'keys' | 'methods'>): KeyBinding[] {
  return def.keys.map((k) => ({ ...k, title: def.methods[k.action]!.title }));
}

/**
 * The bindings a `keys_changed` event reports. Without `keys` nobody owns the block and the defaults
 * apply; an empty list means that every key was unbound. A rebound key comes without a title.
 */
export function reportedKeys(def: Pick<PluginDef, 'keys' | 'methods'>, payload: unknown): KeyBinding[] {
  const keys = (payload as { keys?: unknown } | null | undefined)?.keys;
  if (!Array.isArray(keys)) return defaultKeys(def);
  return keys.flatMap((k: { key?: unknown; action?: unknown; title?: unknown; args?: unknown }) => {
    if (typeof k?.key !== 'string' || typeof k.action !== 'string') return [];
    const title = def.methods[k.action]?.title ?? (typeof k.title === 'string' ? k.title : null);
    if (title === null) return [];
    return [{ key: k.key, action: k.action, title, ...(k.args && typeof k.args === 'object' ? { args: k.args as Record<string, unknown> } : {}) }];
  });
}

type Msg = { type?: string; id?: number; block_id?: string } & Record<string, any>;

interface Entry {
  block: PluginBlock;
  /** Of the last `block.action`. */
  seq: number;
  stream: TerminalStream | null;
}

/** Longer than any frame of input: the two ends no longer agree on where frames start. */
const MAX_FRAME = 16 * 1024 * 1024;

/** One open terminal of a block. */
class TerminalStream {
  readonly id: number;
  sent = 0;
  private readonly sock: Duplex;
  private buf: Buffer = Buffer.alloc(0);
  private readonly text = new StringDecoder('utf8');
  /** From the frame before the next input. */
  private actions: BoundAction[] | undefined;
  private readonly on: { input(d: string, actions?: BoundAction[]): void; resize(s: Size): void; closed(): void };

  constructor(id: number, sock: Duplex, token: string, on: TerminalStream['on']) {
    const secret = Buffer.from(token, 'base64url');
    if (secret.length !== 16) throw new Error('terminal.open has no 16-byte token');
    this.id = id;
    this.sock = sock;
    this.on = on;
    sock.on('error', () => {
      /* the viewer is gone; Rex opens another one when it needs it */
    });
    sock.write(Buffer.concat([Buffer.from([1]), secret]));
    sock.on('data', (d: Buffer) => this.read(d));
    sock.on('close', () => on.closed());
  }

  private read(d: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    while (this.buf.length >= 5) {
      const len = this.buf.readUInt32BE(1);
      if (len > MAX_FRAME) return void this.sock.destroy();
      if (this.buf.length < 5 + len) return;
      const type = this.buf[0];
      const body = this.buf.subarray(5, 5 + len);
      this.buf = this.buf.subarray(5 + len);
      if (type === 1) {
        const text = this.text.write(body);
        if (!text) continue; // the first bytes of a character: what it is bound to is still to be used
        const { actions } = this;
        this.actions = undefined;
        this.on.input(text, actions);
      } else if (type === 5) this.actions = boundActions(body.toString('utf8'));
      else if (type === 2 && len >= 16) this.on.resize({ cols: body.readUInt32BE(0), rows: body.readUInt32BE(4), cellW: body.readUInt32BE(8), cellH: body.readUInt32BE(12) });
      // 3 is a flag, and 4 names the client that the next input is from: not needed.
    }
  }

  write(s: string): void {
    if (!this.sock.writable) return;
    this.sent += Buffer.byteLength(s);
    this.sock.write(s);
  }

  end(): void {
    this.sock.end();
  }
}

/** Of a frame like `{"actions":[{"method":"refresh","default":true}]}`; `{}` for a key that is bound to nothing. */
function boundActions(json: string): BoundAction[] | undefined {
  try {
    const { actions } = JSON.parse(json) as { actions?: { method?: unknown; args?: unknown }[] };
    return (Array.isArray(actions) ? actions : []).flatMap((a) =>
      typeof a?.method === 'string' ? [{ method: a.method, ...(a.args && typeof a.args === 'object' ? { args: a.args as Record<string, unknown> } : {}) }] : []);
  } catch {
    return undefined;
  }
}

/** The outside of the plugin process, which tests replace. */
export interface PluginIO {
  input: Readable;
  send(line: string): void;
  connect(endpoint: string): Duplex;
  /** Everything sent before is written out first. */
  exit(code: number): void;
  log(msg: string): void;
}

/** The descriptors of `REX_PLUGIN_PIPES`, which is removed from `env`. Null when Rex did not start this. */
export function pluginPipes(env: NodeJS.ProcessEnv = process.env): { input: number; output: number } | null {
  const m = /^(\d+),(\d+)$/.exec(env.REX_PLUGIN_PIPES ?? '');
  delete env.REX_PLUGIN_PIPES;
  return m ? { input: Number(m[1]), output: Number(m[2]) } : null;
}

export function pipeIO(pipes: { input: number; output: number }): PluginIO {
  const out = fs.createWriteStream('', { fd: pipes.output });
  const exit = (code: number) => void out.end(() => process.exit(code));
  out.on('error', () => process.exit(0)); // Rex is gone
  return {
    input: fs.createReadStream('', { fd: pipes.input }),
    send: (line) => void out.write(line),
    connect: (endpoint) => net.connect(endpoint),
    exit,
    log: (msg) => void process.stderr.write(`rex-wf plugin: ${msg}\n`),
  };
}

const STATE_FILE = 'state.json';
/** How long the end of the process waits for blocks that have something to put away. */
const LAST_WORD_MS = 2500;

export class PluginConnection {
  private readonly def: PluginDef;
  private readonly io: PluginIO;
  private readonly blocks = new Map<string, Entry>();
  /** What blocks that were closed still put away. */
  private readonly closing = new Set<Promise<void>>();
  private endpoint = '';
  private ended = false;

  constructor(def: PluginDef, io: PluginIO) {
    this.def = def;
    this.io = io;
    const text = new StringDecoder('utf8');
    let buf = '';
    io.input.on('data', (d: Buffer | string) => {
      buf += typeof d === 'string' ? d : text.write(d);
      for (let nl; (nl = buf.indexOf('\n')) >= 0; ) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) this.receive(line);
      }
    });
    io.input.on('end', () => this.exit()); // Rex went away without a word
    io.input.on('error', () => this.exit());
  }

  private exit(): void {
    if (this.ended) return;
    this.ended = true;
    this.io.exit(0);
  }

  private send(m: object): void {
    if (!this.ended) this.io.send(JSON.stringify(m) + '\n');
  }

  private bye(reason: string): void {
    this.send({ type: 'bye', reason });
    this.exit();
  }

  private receive(line: string): void {
    if (this.ended) return;
    let m: Msg;
    try {
      m = JSON.parse(line) as Msg;
    } catch {
      return this.io.log(`skipped a message that is not JSON (${line.length} characters)`);
    }
    switch (m.type) {
      case 'hello':
        return this.hello(m);
      case 'block.event':
        this.event(m);
        return this.send({ type: 'ack', block_id: m.block_id, seq: m.seq });
      case 'shutdown':
        return void this.shutdown();
      case 'cancel': // names a request that is under way: it is answered when it is done
        return;
    }
    if (m.id === undefined) return; // `stopping`, and whatever else needs no answer
    void this.answer(m, m.id);
  }

  private hello(m: Msg): void {
    if (m.api_revision !== TESTED_API_REVISION) {
      return this.bye(`rex-wf ${this.def.version} was tested with Rex API revision ${TESTED_API_REVISION} only, and this server has ${String(m.api_revision)}. Runs keep their canvas in a terminal pane.`);
    }
    this.endpoint = String(m.data_endpoint ?? '');
    this.send(welcome(this.def));
  }

  private event(m: Msg): void {
    const e = this.blocks.get(m.block_id ?? '');
    if (e && m.event?.type === 'keys_changed') this.guard(() => e.block.keysChanged(reportedKeys(this.def, m.event.payload)));
  }

  private async shutdown(): Promise<void> {
    for (const [block_id, e] of this.blocks) {
      this.close(e, false);
      if (e.stream) this.send({ type: 'data.closed', block_id, stream_id: e.stream.id, code: 7, count: e.stream.sent, message: 'the plugin is shutting down' });
      e.stream?.end();
    }
    this.blocks.clear();
    if (this.closing.size) await Promise.race([Promise.all(this.closing), new Promise((r) => setTimeout(r, LAST_WORD_MS).unref())]);
    this.bye('shutdown');
  }

  /** Nobody waits for what the block still has to do, but for the end of the process. */
  private close(e: Entry, permanent: boolean): void {
    this.guard(() => {
      const done = e.block.close({ permanent });
      if (!done) return;
      const over: Promise<void> = done.catch((err: Error) => this.io.log(err.stack ?? String(err))).finally(() => this.closing.delete(over));
      this.closing.add(over);
    });
  }

  private async answer(m: Msg, id: number): Promise<void> {
    try {
      const result = await this.request(m);
      this.send(result === undefined ? { type: 'reply', id } : { type: 'reply', id, result });
    } catch (e) {
      this.send({ type: 'reply', id, error: { code: e instanceof MethodError ? e.code : 'internal', message: (e as Error).message } });
    }
  }

  private request(m: Msg): unknown {
    if (m.type === 'ping') return;
    if (m.type === 'block.create' || m.type === 'block.restore') return this.create(m);
    const e = this.blocks.get(m.block_id ?? '');
    switch (m.type) {
      case 'block.close':
        if (e) this.close(e, true);
        e?.stream?.end();
        this.blocks.delete(m.block_id ?? '');
        return;
      case 'block.snapshot':
        if (!e) throw new MethodError('not_found', `no block ${m.block_id}`);
        fs.writeFileSync(path.join(m.dir, STATE_FILE), JSON.stringify(e.block.save()), { mode: 0o600 });
        return;
      case 'block.call':
        if (!e) throw new MethodError('not_found', `no block ${m.block_id}`);
        if (!Object.hasOwn(this.def.methods, m.method)) throw new MethodError('not_found', `no method ${m.method}`);
        return e.block.call(m.method, m.args ?? {});
      case 'terminal.open':
        if (!e) throw new MethodError('not_found', `no block ${m.block_id}`);
        return this.openTerminal(e, m);
    }
    throw new MethodError('bad_request', `rex-wf does not know the request ${String(m.type)}`);
  }

  private create(m: Msg): void {
    const block_id = String(m.block_id);
    const flavor = this.def.flavors.find((f) => f.name === m.flavor);
    if (!flavor) throw new MethodError('not_found', `no block type ${String(m.flavor)}`);
    let entry: Entry | null = null;
    /** What the block says while it is being made. */
    const early: [string, object][] = [];
    const act = (type: string, payload: object) => {
      if (entry) this.send({ type: 'block.action', block_id, seq: ++entry.seq, action: { type, payload } });
      else early.push([type, payload]);
    };
    const ctx: BlockContext = {
      id: block_id,
      ...(typeof m.session_id === 'string' ? { session: m.session_id } : {}),
      write: (s) => entry?.stream?.write(s),
      emit: (name, payload) => act('event', { name, payload }),
      // An action like any other: Rex ignores a `checkpoint` message of its own without a word.
      checkpoint: () => act('checkpoint', {}),
    };
    const old = this.blocks.get(block_id);
    if (old) {
      this.close(old, false); // the block goes on, as another object
      old.stream?.end();
      old.stream = null; // so that nothing from it counts any more
      this.blocks.delete(block_id);
    }
    const block = flavor.create(ctx, m.options ?? {}, m.type === 'block.restore' ? this.savedState(m.dir) : null);
    entry = { block, seq: 0, stream: null };
    this.blocks.set(block_id, entry);
    for (const [type, payload] of early) act(type, payload);
    block.keysChanged(defaultKeys(this.def));
  }

  private savedState(dir: unknown): unknown {
    try {
      return JSON.parse(fs.readFileSync(path.join(String(dir), STATE_FILE), 'utf8'));
    } catch {
      return null; // nothing saved, or not by us: start afresh
    }
  }

  private async openTerminal(e: Entry, m: Msg): Promise<void> {
    const size: Size = { cols: m.size.columns, rows: m.size.rows, cellW: m.size.cell_width, cellH: m.size.cell_height };
    const stream: TerminalStream = new TerminalStream(m.stream_id, this.io.connect(this.endpoint), String(m.token), {
      input: (d, actions) => e.stream === stream && this.guard(() => e.block.input(d, actions)),
      resize: (s) => e.stream === stream && this.guard(() => e.block.resize(s)),
      closed: () => {
        if (e.stream !== stream) return;
        e.stream = null;
        this.guard(() => e.block.detach?.());
      },
    });
    if (e.stream) this.guard(() => e.block.detach?.());
    e.stream?.end();
    e.stream = stream;
    e.block.open(size);
  }

  /** One block's bug must not take down the others: they share this process. */
  private guard(fn: () => void): void {
    try {
      fn();
    } catch (e) {
      this.io.log((e as Error).stack ?? String(e));
    }
  }
}
