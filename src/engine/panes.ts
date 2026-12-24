/**
 * Live Rex panes an `attach` slot could bind to, across sessions, with the agent each one runs and
 * its OSC 7501 state. Read-only: lists and inspects, never writes or remembers a block id.
 */
import { PROVIDERS, type Provider } from '../schema/agents.ts';
import { isShellName } from './procs.ts';
import { agyAdapter } from './providers/agy.ts';
import { claudeAdapter } from './providers/claude.ts';
import { codexAdapter } from './providers/codex.ts';
import type { ProcessInfo, ProgramRecord, RexClient } from './rexClient.ts';
import { checkHost, compareHost, localHostOf } from './sameHost.ts';

export type PaneState = 'idle' | 'working' | 'blocked' | 'done' | 'unknown';

export interface PaneInfo {
  block_id: string;
  session_id: string;
  session_label: string | null;
  label: string;
  /** Process id of the foreground program. */
  pid?: number;
  /** Foreground program name as Rex reports it (e.g. `claude`, `node`). */
  foreground: string;
  /** From the foreground name (real adapters only), else the pane's own status record `app`. */
  provider: Provider | null;
  /** The `app` the pane's own status record names (e.g. `fake` for the test agent), if any. */
  app: string | null;
  state: PaneState;
}

/** The Rex calls pane listing needs (tests pass a fake). */
export type PaneRex = Pick<RexClient, 'listSessions' | 'listBlocks' | 'process' | 'programStatus' | 'blockExists' | 'sessionOf'> & Partial<Pick<RexClient, 'view' | 'localHost'>>;

// The REAL adapters' names: `adapterFor` adds node/sh/bash under REX_WF_FAKE_AGENT, which would make
// every node pane (a canvas, Home, the fake agent) look like all three providers at once.
const REAL: readonly [Provider, readonly string[]][] = [
  ['claude', claudeAdapter.processNames],
  ['agy', agyAdapter.processNames],
  ['codex', codexAdapter.processNames],
];

type Foreground = NonNullable<ProcessInfo['foreground']>;

const STATES = new Set<PaneState>(['idle', 'working', 'blocked', 'done']);

const base = (name: string) => name.slice(name.lastIndexOf('/') + 1);

export function providerOfProcess(name: string): Provider | null {
  const b = base(name);
  return REAL.find(([, names]) => names.includes(b))?.[0] ?? null;
}

/** Same rule as the engine: a `blocked` record of the process wins, else its id-less main record. */
function ownRecord(records: readonly ProgramRecord[], pid: number): ProgramRecord | null {
  const mine = records.filter((r) => r.owner?.pid === pid);
  return mine.find((r) => r.state === 'blocked') ?? mine.find((r) => !r.id) ?? null;
}

/** One block → PaneInfo, or null when it is gone, runs nothing, or runs a shell. */
async function inspect(rex: PaneRex, b: { block_id: string; label?: string }, session: string, sessionLabel: string | null, known?: Foreground): Promise<PaneInfo | null> {
  const fg = known ?? (await rex.process(b.block_id).catch(() => null))?.foreground;
  if (!fg?.name || isShellName(fg.name)) return null;
  const records = await rex.programStatus(b.block_id).catch(() => [] as ProgramRecord[]);
  const rec = ownRecord(records, fg.pid);
  const app = rec?.app ?? rec?.effective_app ?? null;
  const fromApp = app && (PROVIDERS as readonly string[]).includes(app) ? (app as Provider) : null;
  const state = rec && STATES.has(rec.state as PaneState) ? (rec.state as PaneState) : 'unknown';
  return { block_id: b.block_id, session_id: session, session_label: sessionLabel, label: b.label || b.block_id, pid: fg.pid, foreground: fg.name, provider: providerOfProcess(fg.name) ?? fromApp, app, state };
}

/** What Rex calls a pane and a tab that nobody named. */
const DEFAULT_PANE = 'shell';
const DEFAULT_TAB = /^Window [0-9a-f]{8}$/;

type NamedBlock = Awaited<ReturnType<RexClient['listBlocks']>>[number] & { tab: number };

/** A session's blocks, an unnamed one under its tab's name (or `tab <n>`); `tab`: its place among the tabs, from 1 (0: unknown). */
async function namedBlocks(rex: PaneRex, session: string): Promise<NamedBlock[]> {
  const [blocks, view] = await Promise.all([rex.listBlocks(session), (async () => rex.view?.(session))().catch(() => null)]);
  const windows = view?.windows ?? [];
  return blocks.map((b) => {
    const tab = windows.findIndex((w) => w.window_id === b.window_id) + 1;
    if ((b.label && b.label !== DEFAULT_PANE) || !tab) return { ...b, tab };
    const name = windows[tab - 1]!.label;
    return { ...b, tab, label: name && !DEFAULT_TAB.test(name) ? name : `tab ${tab}` };
  });
}

/** Panes of one session that still share a name get their tab's number, or a count when that does not tell them apart. */
function tellApart(panes: readonly { p: PaneInfo; tab: number }[]): PaneInfo[] {
  return panes.map(({ p, tab }) => {
    const same = panes.filter((x) => x.p.session_id === p.session_id && x.p.label === p.label);
    if (same.length < 2) return p;
    const byTab = same.every((x) => x.tab) && new Set(same.map((x) => x.tab)).size === same.length;
    return { ...p, label: `${p.label} (${byTab ? `tab ${tab}` : same.findIndex((x) => x.p === p) + 1})` };
  });
}

/** Run `fn` over `xs` with at most `n` in flight (each Rex call is a `rex` process). */
async function mapLimit<T, R>(xs: readonly T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(xs.length);
  let next = 0;
  const worker = async () => {
    while (next < xs.length) {
      const i = next++;
      out[i] = await fn(xs[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, xs.length) }, worker));
  return out;
}

/**
 * Placed, non-shell panes of every session (or only `session`), minus the caller's own pane
 * (`self`, default REX_BLOCK). Session order is kept; within it, panes running a known agent come
 * first. Only panes on the Rex server's own host, the ones a slot can bind to, unless `anyHost` (to
 * read replies). Throws when the sessions cannot be listed (no Rex server) or the host cannot be told.
 */
export async function listPanes(rex: PaneRex, opts: { session?: string; self?: string | null; anyHost?: boolean } = {}): Promise<PaneInfo[]> {
  const self = opts.self === undefined ? (process.env.REX_BLOCK ?? null) : opts.self;
  let sessions: { session_id: string; label?: string }[];
  if (opts.session) {
    const all = await rex.listSessions().catch(() => []);
    sessions = [{ session_id: opts.session, label: all.find((s) => s.session_id === opts.session)?.label }];
  } else sessions = await rex.listSessions();
  const local = opts.anyHost ? null : await localHostOf(rex);
  if (local?.kind === 'unavailable') throw new Error(`cannot tell which panes run on this host: ${local.error}`);
  const blocks = (
    await mapLimit(sessions, 4, async (s) => {
      const bs = await namedBlocks(rex, s.session_id).catch(() => []);
      return bs.filter((b) => b.block_id !== self && (b.placement === undefined || b.placement === 'placed') && (!local || compareHost(local, b.host_id).kind === 'same')).map((b) => ({ b, s }));
    })
  ).flat();
  const live = await mapLimit(blocks, 8, async ({ b, s }) => ({ p: await inspect(rex, b, s.session_id, s.label || null), tab: b.tab }));
  const panes = tellApart(live.filter((x): x is { p: PaneInfo; tab: number } => x.p !== null));
  const rank = (p: PaneInfo) => (p.provider ? 0 : p.app ? 1 : 2);
  const order = new Map(sessions.map((s, i) => [s.session_id, i]));
  return panes
    .map((p, i) => ({ p, i }))
    .sort((a, b) => order.get(a.p.session_id)! - order.get(b.p.session_id)! || rank(a.p) - rank(b.p) || a.i - b.i)
    .map((x) => x.p);
}

export interface PaneCheck {
  ok: boolean;
  reason?: string;
  pane?: PaneInfo;
}

/** Is `blockId` still a live pane running a non-shell program, on this host unless `anyHost`? (Re-checked right before binding.) */
export async function recheckPane(rex: PaneRex, blockId: string, hint: { label?: string; anyHost?: boolean } = {}): Promise<PaneCheck> {
  const name = hint.label ? `"${hint.label}"` : blockId;
  let exists: boolean;
  try {
    exists = await rex.blockExists(blockId);
  } catch (e) {
    return { ok: false, reason: `cannot check pane ${name}: ${(e as Error).message.split('\n')[0]}` };
  }
  if (!exists) return { ok: false, reason: `pane ${name} is gone` };
  if (!hint.anyHost) {
    const host = await checkHost(rex, blockId);
    if (host.kind !== 'same') return { ok: false, reason: `pane ${name}: ${host.why}` };
  }
  const fg = (await rex.process(blockId).catch(() => null))?.foreground;
  if (!fg?.name) return { ok: false, reason: `pane ${name} has no program running` };
  if (isShellName(fg.name)) return { ok: false, reason: `pane ${name} has no agent running (only ${base(fg.name)})` };
  // Session and label are for display only: a failure here does not make the pane unusable.
  const session = await rex.sessionOf(blockId).catch(() => null);
  let label = hint.label;
  let sessionLabel: string | null = null;
  if (session) {
    label ??= (await namedBlocks(rex, session).catch(() => [])).find((b) => b.block_id === blockId)?.label;
    sessionLabel = (await rex.listSessions().catch(() => [])).find((s) => s.session_id === session)?.label || null;
  }
  const pane = await inspect(rex, { block_id: blockId, ...(label ? { label } : {}) }, session ?? '', sessionLabel, fg);
  return pane ? { ok: true, pane } : { ok: false, reason: `pane ${name} has no agent running` };
}

/** Provider column text: the provider, else the app the pane reports (e.g. `fake`), else the program. */
export function paneAgent(p: Pick<PaneInfo, 'provider' | 'app' | 'foreground'>): string {
  return p.provider ?? p.app ?? base(p.foreground);
}
