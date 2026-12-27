/**
 * The only way from the plugin to a decision. The feed's connection cannot carry one (daemonFeed.ts), and no
 * method of a block leads here: a DecisionDesk calls this when a person has gone through a card, and what is
 * not exactly what that card sends is refused. The daemon then checks it all once more.
 */
import type { DecisionCard } from '../canvas/decisionCard.ts';
import type { Submit } from '../canvas/decisionDesk.ts';
import { type IpcClient, connectDaemon } from '../engine/ipcClient.ts';

export interface DeciderOptions {
  /** Whether what the cards show is current. */
  live: () => boolean;
  connect?: () => Promise<Pick<IpcClient, 'call' | 'close'>>;
}

export function cardDecider({ live, connect = () => connectDaemon({ autostart: false }) }: DeciderOptions): Submit {
  const check = ({ model: m }: DecisionCard, params: Parameters<Submit>[0]) => {
    if (m.phase.kind !== 'sending' || params.run_id !== m.runId || params.node !== m.node || params.iter !== m.iter || params.choice !== m.phase.choice.id || params.expected_repo !== m.repo) {
      throw new Error('only a decision card can decide');
    }
    if (m.phase.goneWhy) throw new Error(`Nothing was decided: ${m.phase.goneWhy}`);
    if (!live()) throw new Error('No connection to the rex-wf daemon, so nothing was sent. Decide again when it is back');
  };
  return async (params, card) => {
    check(card, params);
    // A connection for this one request: nothing that could decide stays open.
    const daemon = await connect().catch((e: NodeJS.ErrnoException) => {
      throw e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? new Error('The rex-wf daemon is not running, so nothing was decided') : e;
    });
    try {
      check(card, params); // connecting took time, and the gate may have moved on
      return await daemon.call('gate_decide', params);
    } finally {
      daemon.close();
    }
  };
}
