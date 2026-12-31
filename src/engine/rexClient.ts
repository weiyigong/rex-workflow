import { type ChildProcess, execFile, spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { shellQuote } from '../schema/shell.ts';

/** Shell-flavor block spec for layouts (M0-8 verified shape). */
export interface BlockSpec {
  label: string;
  argv: string[];
  cwd: string;
  env?: Record<string, string>;
  /** Keep the pane after its program exits (spawned agent panes: false; canvas: false). */
  keepOpen?: boolean;
  size?: { columns: number; rows: number };
}

export type LayoutNode = { block: Record<string, unknown> } | { split: { direction: 'horizontal' | 'vertical'; ratio?: number; before: LayoutNode; after: LayoutNode } };

export interface ProgramRecord {
  id?: string;
  state: string;
  kind?: string;
  msg?: string;
  title?: string;
  app?: string;
  effective_app?: string;
  updated_at: string;
  owner?: { pid: number; name: string };
}

export interface ProcessInfo {
  foreground?: { pid: number; name: string; path?: string; argv0?: string; cwd?: string; script?: string } | null;
  last_exit?: { exit_code?: number; error?: string } | null;
  [k: string]: unknown;
}

export interface RexEvent {
  session_id: string | null;
  type: string;
  block_id?: string;
  name?: string;
  payload: Record<string, unknown>;
}

/** Where a pane is, in words a person can follow in the Rex app. */
export interface PanePlace {
  session: string;
  tab: string;
  pane: string;
}

export type JumpResult =
  | { status: 'focused'; origin: { session_id: string; window_id: string | null } }
  | { status: 'closed' }
  /** Nothing was focused: the user has to go there themselves. */
  | { status: 'manual'; reason: string; place: PanePlace };

export interface BlockInfo {
  block_id: string;
  label?: string;
  placement?: string;
  window_id?: string;
  /** The machine and account the block runs as (`split --host`: not the server's). */
  host_id?: string;
  /** Its full block type, e.g. `com.superlogical.terminal.shell`. */
  flavor?: string;
}

/** `server.status`, as far as rex-wf reads it. */
export interface ServerStatus {
  host_id?: string;
  /** Left out when it is 0. */
  api_revision?: number;
  /** Rex 1.1: the block plugins of the config, running or not. */
  plugins?: {
    name: string;
    pid?: number;
    version?: string;
    creators?: string[] | null;
    restarts?: number;
    availability?: { state?: string; reason?: string; message?: string };
    last_error?: { message?: string; plugin_message?: string; at?: string };
  }[] | null;
}

/** The server's own `host_id`. `legacy`: it has none, and cannot run a block elsewhere. `unavailable`: it could not be told now. */
export type LocalHost = { kind: 'known'; host_id: string } | { kind: 'legacy' } | { kind: 'unavailable'; error: string };

/** Rex's own viewer of files (Rex 1.1): text, diffs, images, and a list to step through. */
export const FILE_VIEWER = 'com.superlogical.viewer.file';

export interface ViewerItem {
  name: string;
  path: string;
}

/** `closed`: there is no such block any more. `refused`: it cannot show the file, and what it showed before stays. */
export type ViewerAnswer = { status: 'ok' } | { status: 'closed' } | { status: 'refused'; why: string };

/** A viewer answers in milliseconds. One that does not must not hold up the next file for long. */
const VIEWER_TIMEOUT_MS = 6000;

/** `cannot open a.md: permission denied`: Rex's words without the path, which is known and long. */
const refusalOf = (stderr: string): string =>
  stderr.trim().split('\n')[0]!.replace(/^Error: (stream response "[^"]*" failed: )?/, '').replace(/ \(status=\d+ code=\w+\)$/, '').replace(/: (?:open|stat|lstat|read) \/.*: (?=[^:]+$)/, ': ');

/** Does Rex say that there is no such block (any more)? A file that is not there is something else, and so is a server that is not. */
export const isBlockClosedError = (stderr: string): boolean => !/\bcode=refused\b/.test(stderr) && /not found|no such(?! file)|unknown block|no open block has ID/i.test(stderr);

const MAX_REASON = 160;

/** Why a call went wrong, for a person: in a few words, without the command, its files or the paths, all of which can be long. */
export function reasonOf(e: unknown): string {
  const said = e instanceof RexError ? refusalOf(e.stderr) : e instanceof Error ? e.message : String(e);
  // What Node says of a program that said nothing itself is all of its arguments.
  const line = /^Command failed/.test(said) ? 'Rex did not answer' : said.trim().split('\n')[0]!.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').trim();
  return line.length > MAX_REASON ? `${line.slice(0, MAX_REASON - 1)}…` : line || 'Rex gave no reason';
}

/** API revision of Rex 1.0.2, which creates every block on its own host. Later ones may not (`split --host`). */
const LAST_LOCAL_ONLY_REVISION = 41;

/** `types`: what `rex block types --json` says. */
export const offersFlavor = (types: unknown, flavor: string): boolean =>
  !!(types as { creators?: { flavors?: { flavor?: string }[] | null }[] | null } | null)?.creators?.some((c) => c.flavors?.some((f) => f.flavor === flavor));

/** Does this Rex say that it is a 1.0, which has nothing but terminals and names no types of blocks? */
export async function hasOnlyTerminals(rex: Pick<RexClient, 'serverStatus'>): Promise<boolean> {
  try {
    const r = await rex.serverStatus();
    return !!r && !r.plugins && (r.api_revision ?? 0) <= LAST_LOCAL_ONLY_REVISION;
  } catch (e) {
    return e instanceof RexError && /method_not_found/.test(e.stderr);
  }
}

interface RexClientInfo {
  client_id: string;
  connection_state?: string;
  info?: { kind?: string; label?: string };
}

export class RexError extends Error {
  readonly args: string[];
  readonly stderr: string;
  constructor(args: string[], stderr: string) {
    super(`rex ${args.join(' ')}: ${stderr.trim() || 'failed'}`);
    this.args = args;
    this.stderr = stderr;
  }
}

/** Equal-size nested split layout: explicit ratio 1/k per level (M0-8: default 0.5 would give 50/25/25). */
export function equalSplit(blocks: LayoutNode[], direction: 'horizontal' | 'vertical' = 'horizontal'): LayoutNode {
  if (blocks.length === 0) throw new Error('empty layout');
  if (blocks.length === 1) return blocks[0]!;
  const [first, ...rest] = blocks;
  return { split: { direction, ratio: 1 / blocks.length, before: first!, after: equalSplit(rest, direction) } };
}

/** The type of a block with a shell or a program in it. */
export const TERMINAL = 'com.superlogical.terminal.shell';

export function shellBlock(b: BlockSpec): LayoutNode {
  const options: Record<string, unknown> = { command: b.argv, cwd: b.cwd };
  if (b.env && Object.keys(b.env).length) options.env = b.env;
  if (b.size) options.size = b.size;
  if (b.keepOpen) options.exit = { on_completion: false };
  return { block: { flavor: TERMINAL, label: b.label, options } };
}

/** The options that send `rex` to this server, and keep it from starting another one. */
const serverArgs = (server: string | null | undefined): string[] => (server ? ['-S', server, '--autostart=false'] : []);

/** The program and the server of a command that a person is to type. No server: the usual one. */
export interface RexTarget {
  bin?: string;
  server?: string | null;
}

/** Control and direction characters, which would break a command over lines or show it as another one. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const octal = (c: string): string => [...Buffer.from(c)].map((b) => `\\${b.toString(8).padStart(3, '0')}`).join('');
const typed = (word: string): string => (word.search(UNSEEN) < 0 ? shellQuote(word) : `$'${word.replace(/[\\']/g, '\\$&').replace(UNSEEN, octal)}'`);

/** `rex <args>` for a person to type, on one line. */
export function rexCommand(args: readonly string[], { bin, server }: RexTarget = {}): string {
  const program = typed(bin || 'rex');
  // A shell takes a bare `my=rex` in front for a variable.
  return [program === bin && bin.includes('=') ? `'${bin}'` : program, ...[...serverArgs(server), ...args].map(typed)].join(' ');
}

/** Whether a server is on this machine, as far as its address says. */
export const isLocalServer = (server: string | null | undefined): boolean => !server || /^(?:unix:|\/)/.test(server);

/** What to run for Rex to read its config again. It takes that on its own machine only. */
export const reloadCommand = (to: RexTarget): string =>
  isLocalServer(to.server) ? rexCommand(['config', 'reload'], to) : `rex config reload on the machine of the Rex server ${typed(to.server!)} (it refuses that from another one)`;

/**
 * The server that `rex` goes to with this environment, or null for the usual one. Rex sets REX_SERVER in all its panes,
 * so the address that the usual one has on macOS names no other server. Any other spelling of it is kept.
 */
export function namedServer(env: NodeJS.ProcessEnv, platform: string = process.platform): string | null {
  const usual = platform === 'darwin' ? pathToFileURL(path.join(env.HOME || os.homedir(), 'Library', 'Application Support', 'rex', 'server.sock')).href.replace(/^file:/, 'unix:') : null;
  return env.REX_WF_REX_SERVER || (env.REX_SERVER === usual ? null : env.REX_SERVER) || null;
}

/** Where the commands for the user go: to the server that they named (`server`), or else to that of the environment. */
export const rexTarget = (env: NodeJS.ProcessEnv, server?: string, platform?: string): RexTarget =>
  ({ bin: env.REX_WF_REX_BIN, server: server?.trim() || namedServer(env, platform) });

/**
 * Thin wrapper over the `rex` CLI (never the socket directly). Every block-scoped call passes the
 * FULL block id as `-s` too, since a block id alone does not select a foreign session (M0-1).
 */
export class RexClient {
  readonly bin: string;
  readonly server: string | null;
  private readonly autostart: boolean;
  private readonly signal: AbortSignal | undefined;

  /**
   * `autostart: false` never starts a missing local server, even without `server` (read-only
   * callers such as the launch preview and `rex-wf panes`: no server simply means no panes).
   * `signal`: ends every call that is under way, and refuses later ones.
   */
  constructor(opts: { bin?: string; server?: string | null; autostart?: boolean; signal?: AbortSignal } = {}) {
    this.bin = opts.bin ?? process.env.REX_WF_REX_BIN ?? 'rex';
    this.server = opts.server ?? process.env.REX_WF_REX_SERVER ?? null;
    this.autostart = opts.autostart ?? true;
    this.signal = opts.signal;
  }

  /** `rex <args>` for a person to type: by this program, and at the server that it asks, also where only the environment names that. */
  shellCommand(args: readonly string[]): string {
    return rexCommand(args, { bin: this.bin, server: this.server || namedServer(process.env) });
  }

  private baseArgs(): string[] {
    if (this.server) return serverArgs(this.server);
    return this.autostart ? [] : ['--autostart=false'];
  }

  run(args: string[], input?: string, timeoutMs = 20_000): Promise<string> {
    const full = [...this.baseArgs(), ...args];
    return new Promise((resolve, reject) => {
      const child = execFile(this.bin, full, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, ...(this.signal ? { signal: this.signal } : {}) }, (err, stdout, stderr) => {
        if (err) return reject(new RexError(full, stderr || err.message));
        resolve(stdout);
      });
      if (input !== undefined) child.stdin?.end(input);
      else child.stdin?.end();
    });
  }

  async json<T>(args: string[], input?: string, timeoutMs?: number): Promise<T> {
    const out = await this.run(args, input, timeoutMs);
    const t = out.trim();
    return (t ? JSON.parse(t) : null) as T;
  }

  api<T = unknown>(method: string, params: Record<string, unknown>, session?: string): Promise<T> {
    return this.json<T>(['api', 'call', ...(session ? ['-s', session] : []), method, '-'], JSON.stringify(params));
  }

  blockCall<T = unknown>(blockId: string, method: string, params: Record<string, unknown> = {}): Promise<T> {
    return this.json<T>(['block', 'call', '-s', blockId, '-b', blockId, method, '-'], JSON.stringify(params));
  }

  async createSession(label: string, firstWindow: { label: string; layout: LayoutNode }, idempotencyKey?: string): Promise<{ session_id: string; block_ids: string[]; window_id: string }> {
    const r = await this.api<{ session_id: string; initial_windows?: { window_id: string; block_ids: string[] }[]; windows?: { window_id: string; block_ids: string[] }[] }>('session.create', {
      label,
      ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
      initial_windows: [{ window_label: firstWindow.label, layout: firstWindow.layout }],
    });
    const w = r.initial_windows?.[0] ?? r.windows?.[0];
    return { session_id: r.session_id, block_ids: w?.block_ids ?? [], window_id: w?.window_id ?? '' };
  }

  newWindow(session: string, opts: { label: string; layout: LayoutNode; focus?: boolean; idempotencyKey?: string }): Promise<{ window_id: string; block_ids: string[] }> {
    return this.api('session.new_window', {
      session_id: session,
      window_label: opts.label,
      focus: opts.focus ?? false,
      ...(opts.idempotencyKey ? { idempotency_key: opts.idempotencyKey } : {}),
      layout: opts.layout,
    }, session);
  }

  newSplit(session: string, anchorBlock: string, spec: BlockSpec, direction: 'right' | 'below' = 'right', idempotencyKey?: string): Promise<{ block_ids: string[] }> {
    const node = shellBlock(spec) as { block: Record<string, unknown> };
    return this.api('session.new_split', {
      session_id: session,
      anchor_id: anchorBlock,
      direction: direction === 'right' ? 'horizontal' : 'vertical',
      side: 'after',
      focus: false,
      ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
      layout: node,
    }, session);
  }

  /** Floating pane over `windowId` (e.g. `$PAGER` / `$EDITOR`), centered at 80% of the window. */
  newFloating(session: string, windowId: string, spec: BlockSpec): Promise<{ block_ids?: string[] }> {
    return this.api('session.new_layer', { session_id: session, window_id: windowId, bounds: [0.1, 0.08, 0.8, 0.84], focus: true, layout: shellBlock(spec) }, session);
  }

  async listBlocks(session: string): Promise<BlockInfo[]> {
    const r = await this.api<{ blocks: BlockInfo[] | null }>('session.list_blocks', { session_id: session }, session);
    return r.blocks ?? [];
  }

  serverStatus(): Promise<ServerStatus | null> {
    return this.api<ServerStatus | null>('server.status', {});
  }

  /**
   * The host blocks of this server run on unless they were split onto another one. Asked every time: a
   * long-lived daemon outlives a Rex upgrade. (`instance_id` is another thing: it changes per server start.)
   */
  async localHost(): Promise<LocalHost> {
    try {
      const r = await this.serverStatus();
      if (!r) return { kind: 'unavailable', error: 'server.status answered nothing' };
      if (r.host_id) return { kind: 'known', host_id: r.host_id };
      if ((r.api_revision ?? 0) <= LAST_LOCAL_ONLY_REVISION) return { kind: 'legacy' };
      return { kind: 'unavailable', error: 'the Rex server does not say which host it runs on (it has no state directory)' };
    } catch (e) {
      if (e instanceof RexError && /method_not_found/.test(e.stderr)) return { kind: 'legacy' };
      return { kind: 'unavailable', error: (e as Error).message.split('\n')[0]! };
    }
  }

  /** Every session on the server (`session.list` → `{sessions:[{session_id, label}]}`). */
  async listSessions(): Promise<{ session_id: string; label?: string }[]> {
    const r = await this.api<{ sessions?: { session_id: string; label?: string }[] | null }>('session.list', {});
    return r?.sessions ?? [];
  }

  async sessionOf(blockId: string): Promise<string | null> {
    try {
      const r = await this.api<{ results: { status: string; target?: { session_id?: string } }[] }>('target.resolve', { kinds: ['session'], queries: [blockId] });
      const res = r.results?.[0];
      return res?.status === 'resolved' ? (res.target?.session_id ?? null) : null;
    } catch {
      return null;
    }
  }

  async blockExists(blockId: string): Promise<boolean> {
    try {
      await this.blockCall(blockId, 'size');
      return true;
    } catch (e) {
      if (e instanceof RexError && isBlockClosedError(e.stderr)) return false;
      throw e;
    }
  }

  async programStatus(blockId: string): Promise<ProgramRecord[]> {
    const r = await this.blockCall<{ records: ProgramRecord[] | null }>(blockId, 'program_status');
    return r.records ?? [];
  }

  process(blockId: string): Promise<ProcessInfo> {
    return this.blockCall<ProcessInfo>(blockId, 'process');
  }

  /** The pane's text, soft-wrapped lines joined: scrollback and screen, or the screen alone of a full-screen program. */
  capture(blockId: string): Promise<string> {
    return this.run(['capture', '-s', blockId, '-b', blockId, '--trim', '--unwrap']);
  }

  /** `alternate`: a full-screen program is drawing, and Rex keeps no scrollback of it. null: not said. */
  async screen(blockId: string): Promise<'primary' | 'alternate' | null> {
    const { screen } = await this.blockCall<{ screen?: unknown }>(blockId, 'modes');
    return screen === 'primary' || screen === 'alternate' ? screen : null;
  }

  async sendSubmit(blockId: string, text: string): Promise<void> {
    await this.run(['send', '-s', blockId, '-b', blockId, '--submit', text]);
  }

  async focus(blockId: string): Promise<void> {
    await this.run(['focus', '-s', blockId, blockId]);
  }

  /** Which of these panes still exist (one call for all of them). */
  async openBlocks(blockIds: readonly string[]): Promise<Set<string>> {
    if (!blockIds.length) return new Set();
    const r = await this.api<{ results?: { query: string; status: string }[] | null }>('target.resolve', { kinds: ['session'], queries: blockIds });
    return new Set((r.results ?? []).filter((x) => x.status === 'resolved').map((x) => x.query));
  }

  /**
   * The app the user is working in `blockId` from: the pane's owner (the app that last typed into it),
   * or the only app attached to its session when it has no owner. null when that is not certain.
   */
  async originatingApp(blockId: string, session: string): Promise<string | null> {
    const { owner } = await this.blockCall<{ owner?: string | null }>(blockId, 'size');
    const apps = (await this.clientsOf(session)).filter((c) => c.info?.kind === 'app' && c.connection_state !== 'lost');
    if (owner) return apps.some((c) => c.client_id === owner) ? owner : null;
    return apps.length === 1 ? apps[0]!.client_id : null;
  }

  /**
   * Take the user from their pane `from` to the pane `to`, whose session is looked up from its id.
   * In the same session this is a server-side focus. For another session the user's own app has to
   * switch first, which needs Remote Control: if it is off, or the app is not certain, no focus
   * changes anywhere and the result says where the pane is.
   */
  async jump(from: string | null, to: string): Promise<JumpResult> {
    if (!(await this.blockExists(to))) return { status: 'closed' };
    const [here, there] = await Promise.all([from ? this.sessionOf(from) : null, this.sessionOf(to)]);
    if (!there) throw new Error(`could not find the session of pane ${to}`);
    const blocks = await this.listBlocks(there);
    const target = blocks.find((b) => b.block_id === to);
    if (from && here === there) {
      await this.focus(to);
      return { status: 'focused', origin: { session_id: here, window_id: blocks.find((b) => b.block_id === from)?.window_id ?? null } };
    }
    const manual = async (reason: string): Promise<JumpResult> => {
      const [sessions, view] = await Promise.all([this.listSessions().catch(() => []), this.view(there).catch(() => null)]);
      const windows = view?.windows ?? [];
      const at = windows.findIndex((w) => w.window_id === target?.window_id);
      return {
        status: 'manual',
        reason,
        place: {
          session: sessions.find((s) => s.session_id === there)?.label || there,
          tab: at < 0 ? '(not in a tab)' : [at + 1, windows[at]!.label].filter(Boolean).join(': '),
          pane: target?.label || to,
        },
      };
    };
    const app = from && here ? await this.originatingApp(from, here) : null;
    if (!app) return manual('rex-wf cannot tell which Rex app you are using');
    try {
      await this.selectSession(app, there, target?.window_id);
    } catch (e) {
      const why = (e instanceof RexError ? e.stderr : (e as Error).message).trim().split('\n')[0]!.replace(/^Error: /, '');
      return manual(`the Rex app did not switch sessions (is Remote Control on?): ${why}`);
    }
    await this.focus(to);
    const origin = (await this.listBlocks(here!)).find((b) => b.block_id === from);
    return { status: 'focused', origin: { session_id: here!, window_id: origin?.window_id ?? null } };
  }

  /** Does this server make blocks of the type `flavor`? */
  async offers(flavor: string): Promise<boolean> {
    return offersFlavor(await this.json(['block', 'types', '--json'], undefined, VIEWER_TIMEOUT_MS), flavor);
  }

  /** An empty file viewer on the right of `beside`, which keeps the focus and 60 % of the space. */
  async newFileViewer(beside: string): Promise<string> {
    const out = await this.run(['block', 'new', '-s', beside, '-b', beside, '--split=right', '--ratio', '40', '--focus=false', '--json', FILE_VIEWER], undefined, VIEWER_TIMEOUT_MS);
    const id = (JSON.parse(out) as { block_ids?: string[] }).block_ids?.[0];
    if (!id) throw new Error('Rex made no viewer');
    return id;
  }

  /** Show `items[index]` in a file viewer; `[` and `]` step through the others there. */
  viewerOpen(viewer: string, items: readonly ViewerItem[], index: number): Promise<ViewerAnswer> {
    return this.viewerCall(viewer, 'open', { items: items.map((i) => ({ kind: 'file', name: i.name, path: i.path })), index });
  }

  /** Read the file on screen again: the viewer does not notice by itself that it changed. */
  viewerReload(viewer: string): Promise<ViewerAnswer> {
    return this.viewerCall(viewer, 'reload', {});
  }

  /**
   * Which file is on screen in a viewer that was given `count` of them: the user may have gone on to another one there. Rex
   * has no call for that, but the first line that the viewer draws says it (`shell.log · 1 of 3`). Null: it cannot be told,
   * as also where nobody has looked at the viewer yet.
   */
  async viewerIndex(viewer: string, count: number): Promise<number | null> {
    if (count === 1) return 0;
    try {
      const out = await this.run(['block', 'call', '-s', viewer, '-b', viewer, 'format', '{"trim":true}'], undefined, VIEWER_TIMEOUT_MS);
      const at = / · (\d+) of (\d+)(?:\s|$)/.exec(((JSON.parse(out) as { content?: string } | null)?.content ?? '').trimStart().split('\n')[0]!);
      return at && Number(at[2]) === count && Number(at[1]) >= 1 && Number(at[1]) <= count ? Number(at[1]) - 1 : null;
    } catch {
      return null;
    }
  }

  private async viewerCall(viewer: string, method: 'open' | 'reload', params: Record<string, unknown>): Promise<ViewerAnswer> {
    try {
      const out = (await this.run(['block', 'call', '-s', viewer, '-b', viewer, method, JSON.stringify(params)], undefined, VIEWER_TIMEOUT_MS)).trim();
      return out && (JSON.parse(out) as { declined?: boolean } | null)?.declined ? { status: 'refused', why: 'it shows no files of this kind' } : { status: 'ok' };
    } catch (e) {
      if (!(e instanceof RexError)) throw e;
      if (/\bcode=refused\b/.test(e.stderr)) return { status: 'refused', why: refusalOf(e.stderr) };
      if (isBlockClosedError(e.stderr)) return { status: 'closed' };
      throw e;
    }
  }

  /** `at`: the session that it is known to be in. Rex refuses when it is not there any more. */
  async closeBlock(blockId: string, at?: string): Promise<void> {
    const session = at ?? (await this.sessionOf(blockId));
    await this.api('block.close', { session_id: session ?? undefined, block_id: blockId }, session ?? undefined);
  }

  async setBlockLabel(blockId: string, label: string): Promise<void> {
    const session = await this.sessionOf(blockId);
    if (session) await this.api('session.set_block_label', { session_id: session, block_id: blockId, label }, session);
  }

  moveWindowFirst(session: string, windowId: string, beforeWindowId: string | null): Promise<unknown> {
    return this.api('session.move_window', { session_id: session, window_id: windowId, before_window_id: beforeWindowId }, session);
  }

  async view(session: string): Promise<{ windows?: { window_id: string; label?: string }[]; active_window_id?: string }> {
    return this.api('session.view', { session_id: session }, session);
  }

  async sessionExists(session: string): Promise<boolean> {
    try {
      await this.view(session);
      return true;
    } catch {
      return false;
    }
  }

  async clientsOf(session: string): Promise<RexClientInfo[]> {
    const r = await this.json<{ clients?: RexClientInfo[] | null }>(['client', 'ls', '-s', session, '--json']);
    return r?.clients ?? [];
  }

  async selectSession(client: string, session: string, windowId?: string): Promise<void> {
    await this.run(['-C', client, 'do', 'session.select', `session_id=${session}`, ...(windowId ? [`window_id=${windowId}`] : [])]);
  }
}

/**
 * One `rex events --all --json` stream filtered to the sessions we care about (M0-1 option A).
 * Noisy event kinds are dropped early. The stream is restarted with backoff if it exits.
 */
export class RexEventStream {
  private child: ChildProcess | null = null;
  private stopped = false;
  private backoff = 500;
  readonly sessions = new Set<string>();
  private readonly onEvent: (e: RexEvent) => void;
  private readonly client: RexClient;

  static readonly NOISE = new Set(['client_joined', 'client_left', 'client_connected', 'client_disconnected', 'title_changed', 'size_changed', 'block_owner_changed', 'session_view_changed']);

  constructor(client: RexClient, onEvent: (e: RexEvent) => void) {
    this.client = client;
    this.onEvent = onEvent;
  }

  start(): void {
    if (this.child || this.stopped) return;
    const args = [...(this.client.server ? ['-S', this.client.server, '--autostart=false'] : []), 'events', '--all', '--json'];
    const child = spawn(this.client.bin, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    this.child = child;
    const rl = readline.createInterface({ input: child.stdout! });
    rl.on('line', (line) => {
      this.backoff = 500;
      const e = parseRexEvent(line);
      if (!e || RexEventStream.NOISE.has(e.name ?? e.type)) return;
      if (e.session_id && this.sessions.size && !this.sessions.has(e.session_id) && e.type !== 'session_destroyed') return;
      this.onEvent(e);
    });
    child.on('exit', () => {
      this.child = null;
      if (this.stopped) return;
      setTimeout(() => this.start(), this.backoff).unref();
      this.backoff = Math.min(this.backoff * 2, 15_000);
    });
  }

  stop(): void {
    this.stopped = true;
    this.child?.kill();
  }
}

/** Normalize the nested `rex events --json` envelope (M0-1 shapes). */
export function parseRexEvent(line: string): RexEvent | null {
  let o: { type?: string; payload?: Record<string, unknown> };
  try {
    o = JSON.parse(line);
  } catch {
    return null;
  }
  if (!o.type) return null;
  if (o.type === 'session_event') {
    const p = o.payload as { session_id?: string; event?: { type?: string; payload?: Record<string, unknown> } };
    const inner = p?.event;
    if (!inner?.type) return null;
    if (inner.type === 'block_event') {
      const bp = inner.payload as { block_id?: string; name?: string; payload?: Record<string, unknown> };
      return { session_id: p.session_id ?? null, type: 'block_event', block_id: bp.block_id, name: bp.name, payload: bp.payload ?? {} };
    }
    const bid = (inner.payload as { block_id?: string } | undefined)?.block_id;
    return { session_id: p.session_id ?? null, type: inner.type, name: inner.type, ...(bid ? { block_id: bid } : {}), payload: inner.payload ?? {} };
  }
  const sid = (o.payload as { session_id?: string; session?: { session_id?: string } } | undefined);
  return { session_id: sid?.session_id ?? sid?.session?.session_id ?? null, type: o.type, name: o.type, payload: o.payload ?? {} };
}
