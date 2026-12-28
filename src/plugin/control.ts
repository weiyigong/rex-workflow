/**
 * What a person does to a run in a canvas block, but for decisions (those go through decider.ts): pause, resume, stop
 * and recovery. The feed's connection cannot carry it, and no method of a block leads here: only the canvas's own keys
 * and menus do.
 */
import type { Control } from '../canvas/app.ts';
import { type IpcClient, connectDaemon } from '../engine/ipcClient.ts';

const CONTROLS: readonly string[] = ['pause', 'resume', 'stop', 'recover'];

export interface ControlOptions {
  /** Whether what the canvas shows is current. */
  live: () => boolean;
  connect?: () => Promise<Pick<IpcClient, 'call' | 'close'>>;
}

export function runControl({ live, connect = () => connectDaemon({ autostart: false }) }: ControlOptions): Control {
  return async (method, params, check) => {
    if (!CONTROLS.includes(method)) throw new Error(`a canvas block cannot send ${method}`);
    const current = () => {
      if (!live()) throw new Error('No connection to the rex-wf daemon, so nothing was changed');
      check();
    };
    current();
    // A connection for this one request: nothing that could change a run stays open.
    const daemon = await connect().catch((e: NodeJS.ErrnoException) => {
      throw e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? new Error('The rex-wf daemon is not running, so nothing was changed') : e;
    });
    try {
      current(); // connecting took time, and the run may be gone, or another one
      return await daemon.call(method, params);
    } finally {
      daemon.close();
    }
  };
}
