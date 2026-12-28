/**
 * Makes a canvas block known to the daemon as an open canvas of its run, as a canvas in a terminal does: whatever
 * takes the user to a step (`canvas_focus`: the other blocks, the engine, `rex-wf`, the Lua actions) then finds it.
 * The daemon has one canvas for each connection, so this one is apart from the feed's. It can say whether the step was
 * selected, and nothing more: like the feed it changes no run and starts no daemon.
 */
import { connectDaemon } from '../engine/ipcClient.ts';
import type { CanvasFocusEvent } from '../schema/ipc.ts';
import { type LimitedDaemon, READ_ONLY_METHODS, only } from './daemonFeed.ts';

export const CANVAS_METHODS = [...READ_ONLY_METHODS, 'canvas_focus_ack'] as const;
export type CanvasDaemon = LimitedDaemon<(typeof CANVAS_METHODS)[number]>;

export const connectCanvas = async (): Promise<CanvasDaemon> => only(await connectDaemon({ autostart: false }), CANVAS_METHODS);

export interface LinkOptions {
  run_id: string;
  /** The block. */
  canvas_id: string;
  /** Select what the event names. False: it does not wait there any more. */
  focus: (e: CanvasFocusEvent) => boolean;
  /** What went wrong in there. It is no answer to the daemon. */
  fault?: (e: unknown) => void;
  connect?: () => Promise<CanvasDaemon>;
  /** Wait before it tries again; it doubles up to `retryMaxMs`. */
  retryMs?: number;
  retryMaxMs?: number;
}

const CALL_MS = 5000;

export class CanvasLink {
  private readonly o: Required<LinkOptions>;
  private daemon: CanvasDaemon | null = null;
  /** Replaced with each connection, null while there is to be none: what belongs to another one is over. */
  private turn: object | null = null;
  private timer: NodeJS.Timeout | null = null;
  private wait: number;

  constructor({ connect = connectCanvas, retryMs = 500, retryMaxMs = 10_000, fault = () => {}, ...o }: LinkOptions) {
    this.o = { connect, retryMs, retryMaxMs, fault, ...o };
    this.wait = this.o.retryMs;
  }

  /** `live`: the feed reaches the daemon, and the run goes on. To be told as often as you like. */
  follow(live: boolean): void {
    if (!live) this.close();
    else if (!this.turn && !this.timer) void this.join();
  }

  close(): void {
    this.turn = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.wait = this.o.retryMs;
    this.daemon?.close();
    this.daemon = null;
  }

  private async join(): Promise<void> {
    const turn = (this.turn = {});
    const { run_id, canvas_id, connect } = this.o;
    try {
      const d = await connect();
      if (turn !== this.turn) return d.close();
      this.daemon = d;
      d.onClose(() => this.lost(turn));
      // What the feed was sent before this event may be read only after it, and must not undo it: that comes first.
      d.onEvent((e) => void (e.event === 'canvas_focus' && e.canvas_id === canvas_id && setImmediate(() => this.answer(turn, d, e))));
      await d.call('subscribe', { run_id, canvas_id }, CALL_MS);
      if (turn === this.turn) this.wait = this.o.retryMs;
    } catch {
      this.lost(turn);
    }
  }

  private answer(turn: object, d: CanvasDaemon, e: CanvasFocusEvent): void {
    if (turn !== this.turn) return;
    let selected = false;
    try {
      selected = this.o.focus(e);
    } catch (err) {
      this.o.fault(err); // nobody is above this, and all blocks are in one process
    }
    if (turn !== this.turn) return;
    void d.call('canvas_focus_ack', { request_id: e.request_id, selected }, CALL_MS).catch(() => undefined);
  }

  private lost(turn: object): void {
    if (turn !== this.turn) return;
    this.turn = null;
    this.daemon?.close();
    this.daemon = null;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.join();
    }, this.wait);
    this.wait = Math.min(this.o.retryMaxMs, this.wait * 2);
  }
}
