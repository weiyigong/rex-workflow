/**
 * Takes the user from a block to an agent's pane, to an exact step in a run's canvas, or to a rex-wf program
 * in a new tab. It decides nothing. All of it asks Rex, so no method of a block may wait for it.
 */
import fs from 'node:fs';
import { openFloatingPane } from '../canvas/filePane.ts';
import { needsAttention } from '../schema/attention.ts';
import type { HoldReason } from '../schema/events.ts';
import type { FocusTarget, NodeView, RunSnapshot } from '../schema/ipc.ts';
import { type PresentationHost, paneEnv } from '../engine/presentationHost.ts';
import { PAGER_COPY_SH, type PagerCopy, copyForPager } from '../engine/runFiles.ts';
import { type PanePlace, type RexClient, shellBlock } from '../engine/rexClient.ts';

/** A step of a run, as a list shows it. */
export interface Step {
  /** Names it across updates and restarts. */
  key: string;
  run: RunSnapshot;
  node: NodeView;
}

export interface Outcome {
  /** `manual`: the user has to go there themselves. */
  status: 'focused' | 'manual' | 'stale' | 'busy' | 'failed';
  message: string;
  block_id?: string;
  place?: PanePlace;
}

export const isPendingGate = (n: NodeView): boolean => n.type === 'gate' && n.status === 'waiting on you';
/** Under way, about to start, or waiting for the user. */
export const isLive = (n: NodeView): boolean => needsAttention(n) || n.status === 'queued' || (!!n.started_at && !n.finished_at);

/** The step to show when a whole run is opened: what waits for the user, else what is under way, else what began last. */
export function stepToShow(run: RunSnapshot): Step | null {
  const begun = run.nodes.filter((n) => n.iter > 0);
  const latest = [...begun].sort((a, b) => (b.started_at ?? '').localeCompare(a.started_at ?? ''))[0];
  const node = begun.find(needsAttention) ?? begun.find(isLive) ?? latest;
  return node ? { key: `run:${run.run_id}`, run, node } : null;
}

export const stepName = (s: Step): string => `${s.node.label || s.node.id} · iter ${s.node.iter} of ${s.run.run_id}`;

/** The agent pane that `open` goes to, if the step has one. */
export const paneOf = (n: NodeView): string | null => (n.type === 'agent' ? (n.block_id ?? null) : null);

/** Holds that say that this pane is gone, or that the agent in it is. The step keeps the id of the pane. */
const PANE_GONE: ReadonlySet<string> = new Set<HoldReason>(['dead_agent', 'missing_attach']);
/** That pane as long as nothing says that it is gone. `open` tries the other ones, too: a pane may be back. */
export const openPaneOf = (n: NodeView): string | null => (n.holds?.some((h) => PANE_GONE.has(h.reason)) ? null : paneOf(n));

export function focusTargetOf(n: NodeView): FocusTarget {
  const at = { node_id: n.id, iter: n.iter };
  if (isPendingGate(n)) return { ...at, pending_gate: true };
  return needsAttention(n) ? at : { ...at, any_state: true };
}

const manual = (what: string, place: PanePlace, reason: string): string => `${what} is in session "${place.session}", tab ${place.tab}, pane "${place.pane}" (${reason})`;

/** A rex-wf command that needs a terminal. */
export interface Program {
  /** For the tab and the pane. */
  label: string;
  args: string[];
  cwd: string;
}

type NavigatorRex = Pick<RexClient, 'jump' | 'server' | 'sessionOf' | 'listBlocks' | 'newWindow' | 'newFloating'>;

export class Navigator {
  private readonly rex: NavigatorRex;
  private readonly host: Pick<PresentationHost, 'focus'>;
  private readonly launch: { bin: string; path?: string };

  constructor(rex: NavigatorRex, host: Pick<PresentationHost, 'focus'>, launch: { bin: string; path?: string }) {
    this.rex = rex;
    this.host = host;
    this.launch = launch;
  }

  /** An agent's pane while there is one; else the step in the canvas. */
  async open(from: string, s: Step): Promise<Outcome> {
    const pane = paneOf(s.node);
    if (pane) {
      const r = await this.rex.jump(from, pane);
      if (r.status === 'focused') return { status: 'focused', message: `opened ${stepName(s)}`, block_id: pane };
      if (r.status === 'manual') return { status: 'manual', message: manual(s.node.label || s.node.id, r.place, r.reason), block_id: pane, place: r.place };
    }
    return this.canvas(from, s);
  }

  async canvas(from: string, s: Step): Promise<Outcome> {
    if (s.run.state === 'ended') return { status: 'stale', message: `${s.run.run_id} has ended; rex-wf canvas --run ${s.run.run_id} shows it` };
    if (!s.node.iter) return { status: 'stale', message: `${s.node.label || s.node.id} has not started yet` };
    const { run } = s;
    const r = await this.host.focus(from, { run_id: run.run_id, repo: run.repo, session: run.rex_session, canvas: run.canvas_block, ...this.launch }, focusTargetOf(s.node));
    if (r.status === 'stale') return { status: 'stale', message: `${stepName(s)} ${needsAttention(s.node) ? 'no longer needs you' : 'has moved on'}` };
    if (r.status === 'manual') return { status: 'manual', message: manual('the canvas', r.place, r.reason), block_id: r.block_id, place: r.place };
    return { status: 'focused', message: `showing ${stepName(s)} in ${r.opened ? 'a new' : 'its'} canvas`, block_id: r.block_id };
  }

  /** Run it in a new tab of the block's session, and go there. The tab closes when it ends well. */
  async start(from: string, p: Program): Promise<Outcome> {
    const session = await this.rex.sessionOf(from);
    if (!session) throw new Error('the session of this block was not found');
    const argv = ['/bin/sh', '-c', '"$0" "$@" || { printf "\\nPress Enter to close this tab. "; read -r _; }', this.launch.bin, ...p.args];
    const w = await this.rex.newWindow(session, { label: p.label, layout: shellBlock({ label: p.label, argv, cwd: p.cwd, env: paneEnv(this.rex, this.launch.path) }), focus: true });
    return { status: 'focused', message: `opened ${p.label}`, ...(w.block_ids[0] ? { block_id: w.block_ids[0] } : {}) };
  }

  /**
   * Files of a run to read, in a pager over the block. The pager is the one that the pane's own environment names, and
   * what it gets are copies of what was checked once Rex had said where the pane goes. `root`: of `runRoot`.
   */
  async view(from: string, label: string, files: string[], root: string | null): Promise<void> {
    let copy: PagerCopy | null = null;
    try {
      await openFloatingPane(this.rex, from, () => {
        copy = copyForPager(files, root);
        return { label: `view ${label}`, argv: ['/bin/sh', '-c', PAGER_COPY_SH, 'sh', copy.dir, ...copy.names], cwd: copy.dir };
      });
    } catch (e) {
      if (copy) fs.rmSync((copy as PagerCopy).dir, { recursive: true, force: true }); // no pane does it
      throw e;
    }
  }
}
