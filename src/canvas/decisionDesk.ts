/**
 * What every host of a decision card needs besides the card: the review file it shows, the feedback kept
 * from a card that was closed, and the one way out of it to the daemon. The canvas and the Rex blocks
 * share it, so that a decision takes the same steps wherever it is made. Nothing here is ever saved.
 */
import path from 'node:path';
import type { IpcMethods, NodeView, RunSnapshot } from '../schema/ipc.ts';
import { DecisionCard } from './decisionCard.ts';
import { DecisionModel } from './decisionModel.ts';
import { readHead } from './fileView.ts';

type GateDecide = IpcMethods['gate_decide'];
/** Sends what `card` asks for. The card is in its `sending` step then. */
export type Submit = (params: GateDecide['params'], card: DecisionCard) => Promise<GateDecide['result']>;

const REVIEW_BYTES = 64 * 1024;

interface Draft {
  run: string;
  node: string;
  iter: number;
  text: string;
}

const draftKey = (run: string, node: string, iter: number) => JSON.stringify([run, node, iter]);

export class DecisionDesk {
  private readonly submit: Submit;
  /** Cards whose decision is under way, shown or not: the answer belongs to them alone. */
  private readonly sending = new Set<DecisionCard>();
  /** Feedback written on cards that were closed. */
  private readonly drafts = new Map<string, Draft>();

  constructor(submit: Submit) {
    this.submit = submit;
  }

  /** The runs that something is kept or under way for. */
  get runs(): Set<string> {
    return new Set([...[...this.drafts.values()].map((d) => d.run), ...[...this.sending].map((c) => c.model.runId)]);
  }

  /** A card for exactly this iteration of a gate. One closed while its decision was under way still waits for the answer. */
  card(run: RunSnapshot, gate: Pick<NodeView, 'id' | 'iter'>, o: { guarded?: boolean; key?: string; now?: () => number } = {}): DecisionCard {
    const open = [...this.sending].find(({ model: m }) => m.runId === run.run_id && m.node === gate.id && m.iter === gate.iter);
    if (open) {
      if (o.key) open.saw({ kind: 'char', ch: o.key, ctrl: false, alt: false });
      return open;
    }
    const draft = this.drafts.get(draftKey(run.run_id, gate.id, gate.iter))?.text;
    const card = new DecisionCard(new DecisionModel(run, { node_id: gate.id, iter: gate.iter }, draft), o);
    this.readReview(card);
    return card;
  }

  /** The run changed. `shown`: the card on the screen, whichever run it is of. */
  observe(run: RunSnapshot, shown: DecisionCard | null): void {
    for (const [key, d] of this.drafts) {
      if (d.run === run.run_id && !run.nodes.some((n) => n.status === 'waiting on you' && n.id === d.node && n.iter === d.iter)) this.drafts.delete(key);
    }
    for (const card of new Set([...this.sending, ...(shown ? [shown] : [])])) {
      if (card.model.runId !== run.run_id) continue;
      card.model.observe(run);
      this.readReview(card);
    }
  }

  /** The daemon writes gate.md a moment after the gate starts to wait, and again when the integration moves. */
  private readReview({ model }: DecisionCard): void {
    const file = model.evidence.find((e) => path.basename(e.file) === 'gate.md')?.file;
    try {
      model.review = file ? readHead(file, { maxBytes: REVIEW_BYTES }).lines.join('\n') : null;
    } catch {
      model.review = null;
    }
  }

  /** After each key, click and paste: what is written so far outlives the card. */
  keepDraft({ model: m }: DecisionCard): void {
    if (m.phase.kind === 'writing') this.drafts.set(draftKey(m.runId, m.node, m.iter), { run: m.runId, node: m.node, iter: m.iter, text: m.draft });
  }

  /** Send what the card asks for, and tell the card. `failed`: why the request did not get through. */
  async send(card: DecisionCard, params: GateDecide['params']): Promise<{ decided: string | null; failed: string }> {
    const { model: m } = card;
    this.sending.add(card);
    let failed = '';
    try {
      m.answered(await this.submit(params, card));
    } catch (e) {
      failed = (e as Error).message;
      m.failed(failed);
    }
    this.sending.delete(card);
    if (m.phase.kind === 'decided') {
      this.drafts.delete(draftKey(m.runId, m.node, m.iter));
      return { decided: `${m.label}: ${m.phase.choice.label}`, failed };
    }
    this.readReview(card);
    return { decided: null, failed };
  }
}
