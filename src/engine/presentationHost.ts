/**
 * Where a run is shown in Rex: its canvas, and what may stand beside it.
 *
 * The canvas in a terminal pane is the default and the fallback, and can do everything. On a Rex that runs the
 * opt-in rex-wf plugin, the same canvas is a block of its own (`com.rexwf.canvas`) instead. The engine opens and
 * restores presentations; the plugin finds and focuses them. Both go through here.
 */
import { CANVAS, CREATOR, OTHER_STATE, PLUGIN_NAME, TESTED_API_REVISION, flavorName, otherProtocol, speaksWithPlugin } from '../plugin/contract.ts';
import type { CanvasFocus, CanvasFocusResult, FocusTarget } from '../schema/ipc.ts';
import { stateId } from './paths.ts';
import { type ProcRow, descendants, isShellName, psSnapshot } from './procs.ts';
import { type LayoutNode, type PanePlace, type RexClient, RexError, type ServerStatus, TERMINAL, hasOnlyTerminals, shellBlock } from './rexClient.ts';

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

/**
 * What keeps the plugin from showing a run. `unknown`: Rex did not say, which is no proof that there is no plugin.
 * `revision`: another Rex than the one that this was tested with. `foreign`: the plugin has the runs of another state
 * folder. `down`: it does not run. `outdated`: it runs, and does not speak with this rex-wf.
 */
export type NoCanvas = 'unknown' | 'unregistered' | 'revision' | 'foreign' | 'down' | 'outdated';
export type Capability = { ok: true; version: string | null } | { ok: false; cause: NoCanvas; why: string };
export type Health = 'healthy' | 'unavailable' | 'unknown';

/** What `restore` asks right before it does something that is seen: Rex may take a while to answer what comes before. */
export interface RestoreOptions {
  /** The same for every try to replace one canvas: when an answer of Rex is lost, the next try gets the window that is there. */
  key: string;
  /** The run still goes on, and has the canvas that it was asked for. */
  active?: () => boolean;
  /** Besides that, no other canvas shows the run (`made`: but for this one, which was just opened for it). */
  wanted?: (made?: string) => boolean;
}

export interface PresentationHost {
  readonly kind: 'terminal' | 'block';
  /** Can this host show runs on the connected Rex now? */
  probe(): Promise<Capability>;
  /** Give a run its Rex session and canvas. Safe to repeat with the same `key`. */
  open(run: PresentedRun, o: { title: string; key: string }): Promise<Presentation>;
  /** The run's canvas pane, if it is still there. */
  find(run: PresentedRun): Promise<string | null>;
  /** The canvas pane is there and stays empty: what draws it has been gone for a while. Not so for one that was closed. */
  lost(run: PresentedRun): Promise<boolean>;
  /** Select exactly `(node, iter)` in a canvas of the run and take the user there from their pane `from`. */
  focus(from: string | null, run: PresentedRun, target: FocusTarget): Promise<FocusOutcome>;
  close(run: PresentedRun): Promise<void>;
  /** Bring back a canvas that the user quit or closed. Null: nothing new to record. Without a `canvas`: what was opened is closed again. */
  restore(run: PresentedRun, o: RestoreOptions): Promise<Presentation | null>;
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
  /** How long the plugin has to be gone before a run gets a terminal in place of its canvas block. */
  reviveMs?: number;
}

/** Nobody needs the canvas any more that was to be opened. */
class NotWanted extends Error {}

/** There is a canvas, so what went wrong is no reason to open another one. */
class CanvasStays extends Error {}

const REGISTER_MS = 10_000;
const REGISTER_POLL_MS = 200;
/** A plugin that is restarted is back in a second or two, with all its blocks. */
const REVIVE_MS = 10_000;
/** What was found counts this long: whoever asks twice in a row does one thing with both answers. */
const ONE_LOOK_MS = 1000;
const HEALTHY_MS = 10_000;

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

/**
 * The same as a block of the plugin, which has the rest from the daemon that it is connected to. That has to be the one
 * of this process: a plugin with another state folder refuses to make the block (`state_id`), and so there is none.
 */
export function nativeLayout(run: PresentedRun, target?: FocusTarget): LayoutNode {
  const at = target && { node: target.node_id, iter: target.iter, ...(target.pending_gate ? { pending_gate: true } : {}), ...(target.any_state ? { any_state: true } : {}) };
  return { block: { flavor: flavorName(CANVAS), label: 'rex-wf canvas', options: { run: run.run_id, repo: run.repo, state_id: stateId(), ...at } } };
}

export class TerminalPresentationHost implements PresentationHost {
  readonly kind: PresentationHost['kind'] = 'terminal';
  protected readonly rex: HostRexClient;
  protected readonly deps: HostDeps;
  /** What `focus` is doing, by run: a second request waits, and then finds the canvas that the first one opened. */
  private readonly busy = new Map<string, Promise<unknown>>();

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

  /** Rex could not make the best one. */
  protected refused(_e: unknown): void {}

  private async first<T>(run: PresentedRun, target: FocusTarget | undefined, make: (layout: LayoutNode) => Promise<T>): Promise<T> {
    const [...left] = await this.layouts(run, target);
    for (;;) {
      const layout = left.shift()!;
      try {
        return await make(layout);
      } catch (e) {
        if (!left.length || e instanceof CanvasStays || e instanceof NotWanted) throw e;
        this.refused(e);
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

  /** A canvas in a terminal draws itself: when that ends, there is a shell. */
  async lost(_run: PresentedRun): Promise<boolean> {
    return false;
  }

  /** One after the other for each run: whether it has a canvas is only known until somebody opens one. */
  async focus(from: string | null, run: PresentedRun, target: FocusTarget): Promise<FocusOutcome> {
    const { navigate } = this.deps;
    if (!navigate) throw new Error('this presentation host cannot reach the daemon');
    const key = JSON.stringify([run.repo, run.run_id]);
    const work = (this.busy.get(key) ?? Promise.resolve()).then(() => this.goTo(from, run, target, navigate));
    const over = work.catch(() => undefined);
    this.busy.set(key, over);
    try {
      return await work;
    } finally {
      if (this.busy.get(key) === over) this.busy.delete(key);
    }
  }

  private async goTo(from: string | null, run: PresentedRun, target: FocusTarget, navigate: NonNullable<HostDeps['navigate']>): Promise<FocusOutcome> {
    const r = await navigate({ run_id: run.run_id, ...target });
    if (r.status !== 'current') return { status: 'stale' };
    for (const canvas of [...r.handled].sort((a, b) => Number(b === run.canvas) - Number(a === run.canvas))) {
      const there = await this.go(from, canvas, false);
      if (there) return there;
    }
    return this.first(run, target, (layout) => this.openAt(from, run, target, navigate, layout));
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
    try {
      let shown = false;
      for (const end = Date.now() + (this.deps.registerMs ?? REGISTER_MS); !shown && Date.now() < end; ) {
        const r = await navigate({ run_id: run.run_id, canvas_id: canvas, ...target });
        if (r.status !== 'current') {
          await this.takeBack(run, canvas, 'the step was decided meanwhile'); // nobody asked for this canvas
          return { status: 'stale' };
        }
        shown = r.handled.includes(canvas);
        if (!shown) await new Promise((done) => setTimeout(done, REGISTER_POLL_MS));
      }
      if (!shown) throw new Error('the new canvas did not show the step in time');
    } catch (e) {
      // Each try would leave another one behind.
      if (await this.takeBack(run, canvas, reasonOf(e))) throw e;
      throw new CanvasStays(`${reasonOf(e)}, and it could not be closed`);
    }
    // From here on the run has its canvas, whether or not the user can be sent there.
    const there = await this.go(from, canvas, true).catch((e: unknown) => {
      throw new CanvasStays(`the canvas is open, but could not be focused: ${reasonOf(e)}`);
    });
    if (!there) throw new Error('the canvas closed right after it was opened');
    return there;
  }

  /** Close a canvas that was just opened. False: it is still there, as far as Rex says. */
  private async takeBack(run: PresentedRun, canvas: string, why: string): Promise<boolean> {
    try {
      await this.rex.closeBlock(canvas);
      return true;
    } catch (e) {
      if (!(await this.rex.blockExists(canvas).catch(() => true))) return true;
      this.deps.log?.(`[${run.run_id}] ${canvas} was not closed (${why}): ${reasonOf(e)}`);
      return false;
    }
  }

  async close(run: PresentedRun): Promise<void> {
    if (run.canvas && (await this.rex.blockExists(run.canvas))) await this.rex.closeBlock(run.canvas);
  }

  async restore(run: PresentedRun, o: RestoreOptions): Promise<Presentation | null> {
    const { active = () => true, wanted = () => true } = o;
    const canvas = await this.find(run);
    if (canvas) {
      // Relaunch the canvas if the user quit it back to the shell prompt.
      try {
        const fg = (await this.rex.process(canvas)).foreground;
        // Only an idle shell prompt (no children) may receive the command; never type into a live canvas.
        // No snapshot (ps unavailable) is no proof the shell is idle: type nothing.
        const ps = fg && isShellName(fg.name) ? await this.processes() : null;
        if (fg && ps && !descendants(ps, fg.pid).length && (await this.isTerminal(canvas)) && active()) await this.rex.sendSubmit(canvas, `'${run.bin}' canvas --run ${run.run_id}`);
      } catch {
        /* best effort */
      }
      return null;
    }
    if (!run.session || !(await this.rex.sessionExists(run.session))) return null;
    const { session } = run;
    const w = await this.first(run, undefined, async (layout) => {
      // All of this took a while: the canvas may be back, the run over, or somebody may have opened another canvas.
      if ((await this.find(run)) || !wanted()) throw new NotWanted();
      return this.rex.newWindow(session, { label: 'workflow', layout, focus: false, idempotencyKey: o.key });
    }).catch((e: unknown) => {
      if (e instanceof NotWanted) return null;
      throw e;
    });
    if (!w) return null;
    const view = await this.rex.view(run.session).catch(() => null);
    const first = view?.windows?.[0]?.window_id ?? null;
    if (first && first !== w.window_id) await this.rex.moveWindowFirst(run.session, w.window_id, first).catch(() => undefined);
    const made = w.block_ids[0] ?? null;
    // With the key of a window that was closed since, Rex answers with that one.
    const there = !!made && (await this.rex.blockExists(made).catch(() => true));
    if (there && wanted(made)) return { session, canvas: made };
    if (there) await this.takeBack(run, made, 'the run is over, or has another canvas');
    return { session, canvas: null };
  }

  protected async infoOf(block: string) {
    const session = await this.rex.sessionOf(block);
    return session ? (await this.rex.listBlocks(session)).find((b) => b.block_id === block) : undefined;
  }

  /** A canvas block would take what is sent to it as keys. Rex 1.0 names no types, as it has only terminals; any other Rex has to say so. */
  private async isTerminal(block: string): Promise<boolean> {
    const at = await this.infoOf(block);
    if (!at) return false;
    return at.flavor ? at.flavor === TERMINAL : hasOnlyTerminals(this.rex);
  }

  private async processes(): Promise<Map<number, ProcRow> | null> {
    const m = await (this.deps.processes ?? psSnapshot)().catch(() => null);
    return m?.size ? m : null;
  }
}

type PluginStatus = NonNullable<ServerStatus['plugins']>[number];

/** Whether the rex-wf plugin is registered with, and healthy on, the Rex that answered `status`. */
export function pluginCapability(status: ServerStatus | null): Capability {
  if (!status) return { ok: false, cause: 'unknown', why: 'Rex did not answer' };
  const plugins: unknown = status.plugins ?? [];
  if (!Array.isArray(plugins)) return { ok: false, cause: 'unknown', why: 'what Rex says of its plugins cannot be read' };
  const plugin = (plugins as (PluginStatus | null)[]).find((p) => p?.name === PLUGIN_NAME);
  if (!plugin) return { ok: false, cause: 'unregistered', why: `no "${PLUGIN_NAME}" plugin is registered` };
  const revision = status.api_revision ?? 0;
  if (revision !== TESTED_API_REVISION) return { ok: false, cause: 'revision', why: `Rex API revision ${revision} was not tested with the plugin (${TESTED_API_REVISION} was)` };
  if (plugin.availability?.state === 'unavailable' || !plugin.creators?.includes(CREATOR)) {
    const why = plugin.last_error?.plugin_message ?? plugin.last_error?.message ?? plugin.availability?.message;
    return { ok: false, cause: String(why).includes(OTHER_STATE) ? 'foreign' : 'down', why: String(why ?? 'the plugin is not running') };
  }
  // It runs, but its feed refuses this daemon: its blocks would stay empty.
  if (!speaksWithPlugin(plugin.version)) return { ok: false, cause: 'outdated', why: otherProtocol(plugin.version) };
  return { ok: true, version: plugin.version ?? null };
}

/** The plugin of a Rex that uses another state folder, by its process. The hosts of all runs share one client. */
const foreign = new WeakMap<object, number>();

/**
 * The canvas as a block of the plugin, wherever that is there, and else what the terminal host does. Registering the
 * plugin is the opt-in. Rex is asked each time, because the daemon outlives Rex upgrades and plugin crashes, and a
 * plugin that was started by an older rex-wf has no canvas until it is restarted.
 */
export class BlockPresentationHost extends TerminalPresentationHost {
  override readonly kind = 'block';
  /** Whether a block is of the plugin: it stays what it was made as. */
  private readonly native = new Map<string, boolean>();
  /** Of canvas blocks, what was found last, and when. `dead`: for how long Rex says that they have no plugin. */
  private readonly looked = new Map<string, { health: Health; at: number; dead: number; gone: boolean }>();
  /** Of the plugin that Rex named last. */
  private pid: number | null = null;

  override async probe(): Promise<Capability> {
    try {
      const status = await this.rex.serverStatus();
      this.pid = status?.plugins?.find((p) => p.name === PLUGIN_NAME)?.pid ?? null;
      return pluginCapability(status);
    } catch (e) {
      return { ok: false, cause: 'unknown', why: reasonOf(e) };
    }
  }

  /** Whether Rex has the canvas block now. `unavailable` only where it said so: no answer, or a late one, tells nothing. */
  private async health(): Promise<Health> {
    const asked = this.probe().then(async (can): Promise<Health> => {
      if (!can.ok) return can.cause === 'unknown' ? 'unknown' : 'unavailable';
      return (await this.rex.offers(flavorName(CANVAS))) ? 'healthy' : 'unavailable';
    }).catch((): Health => 'unknown');
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<Health>((resolve) => (timer = setTimeout(resolve, PROBE_MS, 'unknown')));
    return Promise.race([asked, late]).finally(() => clearTimeout(timer));
  }

  protected override async layouts(run: PresentedRun, target?: FocusTarget): Promise<LayoutNode[]> {
    const terminal = await super.layouts(run, target);
    // A run never waits for its canvas to be a better one.
    return (await this.health()) === 'healthy' && foreign.get(this.rex) !== this.pid ? [nativeLayout(run, target), ...terminal] : terminal;
  }

  /** A plugin keeps its state folder as long as it runs, so what it says of that is asked once. */
  protected override refused(e: unknown): void {
    if (this.pid !== null && String(e instanceof RexError ? `${e.message} ${e.stderr}` : e).includes(OTHER_STATE)) foreign.set(this.rex, this.pid);
  }

  override async lost(run: PresentedRun): Promise<boolean> {
    if (!run.canvas || this.native.get(run.canvas) === false) return false;
    const was = this.looked.get(run.canvas);
    if (was?.health === 'healthy' && Date.now() - was.at < HEALTHY_MS) return false; // a run works for hours: Rex is not asked each time
    return (await this.look(run.canvas)) === 'dead';
  }

  /**
   * A canvas block without its plugin is an empty pane, however long Rex keeps it. One that stays like that is not there:
   * then the run gets a canvas in a terminal, unless it has another one, which the engine knows (`canvases` of the daemon).
   */
  override async find(run: PresentedRun): Promise<string | null> {
    return run.canvas && (await this.look(run.canvas)) === 'there' ? run.canvas : null;
  }

  /**
   * `closed`: Rex says that the pane is not there. `dead`: it is there, and Rex said for long enough that it has no plugin.
   * What Rex does not say counts for neither, and that time does not count: then the canvas is taken to be there.
   */
  private async look(canvas: string): Promise<'there' | 'closed' | 'dead'> {
    const there = await this.rex.blockExists(canvas).catch(() => null);
    if (there === false) {
      this.looked.delete(canvas);
      return 'closed';
    }
    // The engine asks every few seconds for as long as a gate waits, and each question to Rex is a process.
    if (there && !this.native.has(canvas)) {
      const at = await this.infoOf(canvas).catch(() => undefined);
      if (at) this.native.set(canvas, at.flavor === flavorName(CANVAS));
    }
    if (this.native.get(canvas) === false) return 'there';
    const was = this.looked.get(canvas);
    if (there && was && Date.now() - was.at < (was.health === 'healthy' ? HEALTHY_MS : ONE_LOOK_MS)) return was.gone ? 'dead' : 'there';
    const health = there && this.native.has(canvas) ? await this.health() : 'unknown';
    const at = Date.now();
    const dead = health === 'healthy' ? 0 : (was?.dead ?? 0) + (health === 'unavailable' && was?.health === 'unavailable' ? at - was.at : 0);
    const gone = health === 'unavailable' && dead >= (this.deps.reviveMs ?? REVIVE_MS);
    this.looked.set(canvas, { health, at, dead, gone });
    return gone ? 'dead' : 'there';
  }
}
