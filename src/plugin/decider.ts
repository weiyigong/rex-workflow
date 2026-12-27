/**
 * The only way from the plugin to a decision. The feed's connection cannot carry one (daemonFeed.ts), and no
 * method of a block leads here: a DecisionDesk calls this when a person has gone through a card, and what is
 * not exactly what that card sends is refused. The daemon then checks it all once more.
 */
import type { Submit } from '../canvas/decisionDesk.ts';
import { type IpcClient, connectDaemon } from '../engine/ipcClient.ts';

export function cardDecider(connect: () => Promise<Pick<IpcClient, 'call' | 'close'>> = () => connectDaemon({ autostart: false })): Submit {
  return async (params, card) => {
    const { model: m } = card;
    if (m.phase.kind !== 'sending' || params.run_id !== m.runId || params.node !== m.node || params.iter !== m.iter || params.choice !== m.phase.choice.id) {
      throw new Error('only a decision card can decide');
    }
    // A connection for this one request: nothing that could decide stays open.
    const daemon = await connect().catch((e: NodeJS.ErrnoException) => {
      throw e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? new Error('The rex-wf daemon is not running, so nothing was decided') : e;
    });
    try {
      return await daemon.call('gate_decide', params);
    } finally {
      daemon.close();
    }
  };
}
