/**
 * Where a run is shown in Rex: its canvas, and what may stand beside it.
 *
 * The canvas in a terminal pane is the default and the fallback, and can do everything. On a Rex that runs the
 * opt-in rex-wf plugin, the same canvas is a block of its own (`com.rexwf.canvas`) instead. The engine opens and
 * restores presentations; the plugin finds and focuses them. Both go through here.
 */
import { CANVAS, CREATOR, PLUGIN_NAME, TESTED_API_REVISION, flavorName } from '../plugin/contract.ts';
import type { CanvasFocus, CanvasFocusResult, FocusTarget } from '../schema/ipc.ts';
import { type ProcRow, descendants, isShellName, psSnapshot } from './procs.ts';
import { type LayoutNode, type PanePlace, type RexClient, type ServerStatus, TERMINAL, shellBlock } from './rexClient.ts';

/** A run that has a presentation, or had one. */
export interface PresentedRun {
  run_id: string;
  repo: string;
  /** Its Rex session. */
  session: string | null;
  /** Its canvas pane, as recorded last. */
  canvas: string | null;
  /** The rex-wf that its canvas runs, and the PATH for the canvas's own children. */
  bin: string;
  path?: string;
}

/** What `open` and `restore` made: the engine records it. */
export interface Presentation {
  session: string;
  canvas: string | null;
}

export type FocusOutcome =
  /** `opened`: no canvas showed the run, so a new one was opened. */
  | { status: 'focused'; block_id: string; opened: boolean }
  /** The target does not wait there any more. No focus changed. */
  | { status: 'stale' }
  /** The canvas shows the target, but the user has to go there themselves. */
  | { status: 'manual'; block_id: string; opened: boolean; reason: string; place: PanePlace };

export type Capability = { ok: true; version: string | null } | { ok: false; why: string };

export interface PresentationHost {
  readonly kind: 'terminal' | 'block';
  /** Can this host show runs on the connected Rex now? */
  probe(): Promise<Capability>;
  /** Give a run its Rex session and canvas. Safe to repeat with the same `key`. */
  open(run: PresentedRun, o: { title: string; key: string }): Promise<Presentation>;
  /** The run's canvas pane, if it is still there. */
  find(run: PresentedRun): Promise<string | null>;
  /** Select exactly `(node, iter)` in a canvas of the run and take the user there from their pane `from`. */
  focus(from: string | null, run: PresentedRun, target: FocusTarget): Promise<FocusOutcome>;
  close(run: PresentedRun): Promise<void>;
  /** Bring back a canvas that the user quit or closed. Null: nothing new to record. */
  restore(run: PresentedRun, o: { key: string }): Promise<Presentation | null>;
}

export type HostRexClient = Pick<
  RexClient,
  'server' | 'offers' | 'createSession' | 'newWindow' | 'listBlocks' | 'moveWindowFirst' | 'blockExists' | 'closeBlock' | 'process' | 'sendSubmit' | 'sessionExists' | 'sessionOf' | 'view' | 'jump' | 'serverStatus'
>;

export interface HostDeps {
  rex: HostRexClient;
  /** The daemon's `canvas_focus`: it knows which canvases are open and what still waits. */
  navigate?: (p: CanvasFocus) => Promise<CanvasFocusResult>;
  /** All processes; null when they cannot be listed. */
  processes?: () => Promise<Map<number, ProcRow> | null>;
  log?: (msg: string) => void;
  /** How long a canvas that was just opened may take to say that it shows the target. */
  registerMs?: number;
}

const REGISTER_MS = 10_000;
const REGISTER_POLL_MS = 200;

const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : String(e)).split('\n')[0]!;

/** What a rex-wf program in a new pane needs of this process's environment, which Rex does not pass on. */
export function paneEnv(rex: Pick<RexClient, 'server'>, path?: string): Record<string, string> {
  const env: Record<string, string> = { REX_WF_NODE_BIN: process.execPath };
  if (path) env.PATH = path;
  const server = rex.server ?? process.env.REX_SERVER;
  if (server) env.REX_SERVER = server;
  // The program may be what starts the next daemon, so it gets the e2e hook too.
  for (const k of ['REX_WF_STATE_DIR', 'REX_WF_REX_SERVER', 'REX_WF_FAKE_AGENT', 'REX_WF_REDUCE_MOTION']) if (process.env[k]) env[k] = process.env[k]!;
  return env;
}

/** The canvas of `run`, started on `target` when one is given. */
export function canvasLayout(rex: Pick<RexClient, 'server'>, run: PresentedRun, target?: FocusTarget): LayoutNode {
  const env = { REX_WF_RUN: run.run_id, REX_WF_RUN_REPO: run.repo, ...paneEnv(rex, run.path) };
  if (target) {
    const flags = [...(target.pending_gate ? ['--pending-gate'] : []), ...(target.any_state ? ['--any-state'] : [])];
    const argv = [run.bin, 'canvas', '--run', run.run_id, '--node', target.node_id, '--iter', String(target.iter), ...flags];
    return shellBlock({ label: 'rex-wf canvas', argv, cwd: run.repo, env });
  }
  // After `q` the pane drops to a login shell, so the engine can relaunch the canvas in place.
  const argv = ['/bin/sh', '-c', '"$0" canvas --run "$1"; exec "${SHELL:-/bin/zsh}" -l', run.bin, run.run_id];
  return shellBlock({ label: 'rex-wf canvas', argv, cwd: run.repo, env, keepOpen: true });
}

/** For Rex to say whether it has a canvas block. It takes a few hundredths of a second. */
const PROBE_MS = 2500;

/** The same as a block of the plugin, which has the rest from the daemon and from its own environment. */
export function nativeLayout(run: PresentedRun, target?: FocusTarget): LayoutNode {
  const at = target && { node: target.node_id, iter: target.iter, ...(target.pending_gate ? { pending_gate: true } : {}), ...(target.any_state ? { any_state: true } : {}) };
  return { block: { flavor: flavorName(CANVAS), label: 'rex-wf canvas', options: { run: run.run_id, ...at } } };
}

export class TerminalPresentationHost implements PresentationHost {
  readonly kind: PresentationHost['kind'] = 'terminal';
  protected readonly rex: HostRexClient;
  private readonly deps: HostDeps;
  /** Canvases being opened by `focus`, by run: a second request waits, and then finds the first one's. */
  private readonly opening = new Map<string, Promise<unknown>>();

  constructor(deps: HostDeps) {
    this.deps = deps;
    this.rex = deps.rex;
  }

  async probe(): Promise<Capability> {
    return { ok: true, version: null };
  }

  /** The canvases that a run can have here, the best first. The next one is for when Rex cannot make it. */
  protected async layouts(run: PresentedRun, target?: FocusTarget): Promise<LayoutNode[]> {
    return [canvasLayout(this.rex, run, target)];
  }

  private async first<T>(run: PresentedRun, target: FocusTarget | undefined, make: (layout: LayoutNode) => Promise<T>): Promise<T> {
    const [...left] = await this.layouts(run, target);
    for (;;) {
      const layout = left.shift()!;
      try {
        return await make(layout);
      } catch (e) {
        if (!left.length) throw e;
        this.deps.log?.(`[${run.run_id}] no canvas block, so a terminal: ${reasonOf(e)}`);
      }
    }
  }

  async open(run: PresentedRun, o: { title: string; key: string }): Promise<Presentation> {
    // With one key for all: if Rex did make the first one after all, that is what it answers with.
    const r = await this.first(run, undefined, (layout) => this.rex.createSession(o.title, { label: 'workflow', layout }, o.key));
    return { session: r.session_id, canvas: r.block_ids[0] ?? null };
  }

  async find(run: PresentedRun): Promise<string | null> {
    // When Rex cannot say, the pane counts as there: a second canvas is worse than a late one.
    return run.canvas && (await this.rex.blockExists(run.canvas).catch(() => true)) ? run.canvas : null;
  }

  async focus(from: string | null, run: PresentedRun, target: FocusTarget): Promise<FocusOutcome> {
    const { navigate } = this.deps;
    if (!navigate) throw new Error('this presentation host cannot reach the daemon');
    while (this.opening.has(run.run_id)) await this.opening.get(run.run_id);
    const r = await navigate({ run_id: run.run_id, ...target });
    if (r.status !== 'current') return { status: 'stale' };
    for (const canvas of [...r.handled].sort((a, b) => Number(b === run.canvas) - Number(a === run.canvas))) {
      const there = await this.go(from, canvas, false);
      if (there) return there;
    }
    if (this.opening.has(run.run_id)) return this.focus(from, run, target);
    const work = this.first(run, target, (layout) => this.openAt(from, run, target, navigate, layout));
    this.opening.set(run.run_id, work.catch(() => undefined));
    try {
      return await work;
    } finally {
      this.opening.delete(run.run_id);
    }
  }

  private async go(from: string | null, canvas: string, opened: boolean): Promise<FocusOutcome | null> {
    const j = await this.rex.jump(from, canvas);
    if (j.status === 'closed') return null;
    if (j.status === 'focused') return { status: 'focused', block_id: canvas, opened };
    return { status: 'manual', block_id: canvas, opened, reason: j.reason, place: j.place };
  }

  /** Open a canvas on the target without the focus, and go there once it shows the target. */
  private async openAt(from: string | null, run: PresentedRun, target: FocusTarget, navigate: NonNullable<HostDeps['navigate']>, layout: LayoutNode): Promise<FocusOutcome> {
    const session = run.session && (await this.rex.sessionExists(run.session)) ? run.session : from && (await this.rex.sessionOf(from));
    if (!session) throw new Error(`run ${run.run_id} has no Rex session to open its canvas in`);
    const w = await this.rex.newWindow(session, { label: 'workflow', layout, focus: false });
    const canvas = w.block_ids[0];
    if (!canvas) throw new Error('Rex opened no canvas pane');
    let shown = false;
    for (const end = Date.now() + (this.deps.registerMs ?? REGISTER_MS); !shown && Date.now() < end; ) {
      const r = await navigate({ run_id: run.run_id, canvas_id: canvas, ...target });
      if (r.status !== 'current') {
        await this.rex.closeBlock(canvas).catch(() => undefined); // decided meanwhile: nobody asked for this canvas
        return { status: 'stale' };
      }
      shown = r.handled.includes(canvas);
      if (!shown) await new Promise((done) => setTimeout(done, REGISTER_POLL_MS));
    }
    if (!shown) {
      await this.rex.closeBlock(canvas).catch(() => undefined); // each try would leave another one behind
      throw new Error('the new canvas did not show the step in time');
    }
    const there = await this.go(from, canvas, true);
    if (!there) throw new Error('the canvas closed right after it was opened');
    return there;
  }

  async close(run: PresentedRun): Promise<void> {
    if (run.canvas && (await this.rex.blockExists(run.canvas))) await this.rex.closeBlock(run.canvas);
  }

  async restore(run: PresentedRun, o: { key: string }): Promise<Presentation | null> {
    const canvas = await this.find(run);
    if (canvas) {
      // Relaunch the canvas if the user quit it back to the shell prompt.
      try {
        const fg = (await this.rex.process(canvas)).foreground;
        // Only an idle shell prompt (no children) may receive the command; never type into a live canvas.
        // No snapshot (ps unavailable) is no proof the shell is idle: type nothing.
        const ps = fg && isShellName(fg.name) ? await this.processes() : null;
        if (fg && ps && !descendants(ps, fg.pid).length && (await this.isTerminal(canvas))) await this.rex.sendSubmit(canvas, `'${run.bin}' canvas --run ${run.run_id}`);
      } catch {
        /* best effort */
      }
      return null;
    }
    if (!run.session || !(await this.rex.sessionExists(run.session))) return null;
    const { session } = run;
    const w = await this.first(run, undefined, (layout) => this.rex.newWindow(session, { label: 'workflow', layout, focus: false, idempotencyKey: o.key }));
    const view = await this.rex.view(run.session).catch(() => null);
    const first = view?.windows?.[0]?.window_id ?? null;
    if (first && first !== w.window_id) await this.rex.moveWindowFirst(run.session, w.window_id, first).catch(() => undefined);
    return { session: run.session, canvas: w.block_ids[0] ?? null };
  }

  /** A canvas block would take what is sent to it as keys. Rex 1.0 names no types: it has only terminals. */
  private async isTerminal(block: string): Promise<boolean> {
    const session = await this.rex.sessionOf(block);
    const at = session && (await this.rex.listBlocks(session)).find((b) => b.block_id === block);
    return !!at && (at.flavor ?? TERMINAL) === TERMINAL;
  }

  private async processes(): Promise<Map<number, ProcRow> | null> {
    const m = await (this.deps.processes ?? psSnapshot)().catch(() => null);
    return m?.size ? m : null;
  }
}

/** Whether the rex-wf plugin is registered with, and healthy on, the Rex that answered `status`. */
export function pluginCapability(status: ServerStatus | null): Capability {
  if (!status) return { ok: false, why: 'Rex did not answer' };
  const plugin = status.plugins?.find((p) => p.name === PLUGIN_NAME);
  if (!plugin) return { ok: false, why: `no "${PLUGIN_NAME}" plugin is registered` };
  const revision = status.api_revision ?? 0;
  if (revision !== TESTED_API_REVISION) return { ok: false, why: `Rex API revision ${revision} was not tested with the plugin (${TESTED_API_REVISION} was)` };
  if (plugin.availability?.state === 'unavailable' || !plugin.creators?.includes(CREATOR)) {
    const why = plugin.last_error?.plugin_message ?? plugin.last_error?.message ?? plugin.availability?.message;
    return { ok: false, why: why ?? 'the plugin is not running' };
  }
  return { ok: true, version: plugin.version ?? null };
}

/**
 * The canvas as a block of the plugin, wherever that is there, and else what the terminal host does. Registering the
 * plugin is the opt-in. Rex is asked each time, because the daemon outlives Rex upgrades and plugin crashes, and a
 * plugin that was started by an older rex-wf has no canvas until it is restarted.
 */
export class BlockPresentationHost extends TerminalPresentationHost {
  override readonly kind = 'block';

  override async probe(): Promise<Capability> {
    try {
      return pluginCapability(await this.rex.serverStatus());
    } catch (e) {
      return { ok: false, why: reasonOf(e) };
    }
  }

  /** A Rex that does not say so in time has none: a run never waits for its canvas to be a better one. */
  private async hasCanvas(): Promise<boolean> {
    const asked = this.probe().then((can) => can.ok && this.rex.offers(flavorName(CANVAS))).catch(() => false);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((resolve) => (timer = setTimeout(resolve, PROBE_MS, false)));
    return Promise.race([asked, late]).finally(() => clearTimeout(timer));
  }

  protected override async layouts(run: PresentedRun, target?: FocusTarget): Promise<LayoutNode[]> {
    const terminal = await super.layouts(run, target);
    return (await this.hasCanvas()) ? [nativeLayout(run, target), ...terminal] : terminal;
  }
}
