/**
 * What every host of a decision card needs besides the card: the review file it shows, the feedback kept
 * from a card that was closed, and the one way out of it to the daemon. The canvas and the Rex blocks
 * share it, so that a decision takes the same steps wherever it is made. Nothing here is ever saved.
 */
import path from 'node:path';
import type { IpcMethods, NodeView, RunSnapshot } from '../schema/ipc.ts';
import { DecisionCard } from './decisionCard.ts';
import { DecisionModel, type SeenEvidence, sameRun } from './decisionModel.ts';
import { readHead } from './fileView.ts';
import { HeldKeys } from './heldKeys.ts';
import { checkFile, runRoot } from '../engine/runFiles.ts';
import type { Key } from './term.ts';

type GateDecide = IpcMethods['gate_decide'];
/** Sends what `card` asks for. The card is in its `sending` step then. */
export type Submit = (params: GateDecide['params'], card: DecisionCard) => Promise<GateDecide['result']>;

const REVIEW_BYTES = 64 * 1024;

type RunId = Pick<RunSnapshot, 'run_id' | 'repo' | 'started_at'>;

interface Draft {
  run: RunId;
  node: string;
  iter: number;
  text: string;
}

const draftKey = (run: string, node: string, iter: number) => JSON.stringify([run, node, iter]);
const runOf = (m: DecisionModel): RunId => ({ run_id: m.runId, repo: m.repo, started_at: m.startedAt });

export class DecisionDesk {
  private readonly submit: Submit;
  /** Cards whose decision is under way, shown or not: the answer belongs to them alone. */
  private readonly sending = new Set<DecisionCard>();
  /** Feedback written on cards that were closed. */
  private readonly drafts = new Map<string, Draft>();
  /** What each gate that waits was about so far, whether a card is open or not. */
  private readonly evidence = new Map<string, { run: RunId; node: string; iter: number; seen: SeenEvidence }>();
  private readonly now: () => number;
  private readonly sample: () => boolean;
  /** Shared by all cards, and told of every key that the host takes itself. */
  private readonly keys: HeldKeys;

  /** `sample`: is the run one without a daemon, whose files are in its own folder? */
  constructor(submit: Submit, now: () => number = Date.now, sample: () => boolean = () => false) {
    this.submit = submit;
    this.sample = sample;
    this.now = now;
    this.keys = new HeldKeys(now);
  }

  /** A key that came while no card took it. True: it may still be held down from before. */
  saw(k: Key): boolean {
    return this.keys.press(k);
  }

  /** The runs that something is kept or under way for. */
  get runs(): Set<string> {
    return new Set([...[...this.drafts.values()].map((d) => d.run.run_id), ...[...this.sending].map((c) => c.model.runId)]);
  }

  /** A card for exactly this iteration of a gate. One closed while its decision was under way still waits for the answer. */
  card(run: RunSnapshot, gate: Pick<NodeView, 'id' | 'iter'>, o: { guarded?: boolean; key?: string; on?: string } = {}): DecisionCard {
    const open = [...this.sending].find(({ model: m }) => m.isOf(run) && m.node === gate.id && m.iter === gate.iter);
    if (open) {
      if (o.guarded) open.armGuard(); // the answer may bring up a step that one key decides
      return open;
    }
    const kept = this.drafts.get(draftKey(run.run_id, gate.id, gate.iter));
    const draft = kept && sameRun(kept.run, run) ? kept.text : undefined;
    const card = new DecisionCard(this.model(run, gate, draft), { ...o, now: this.now, keys: this.keys });
    this.readReview(card);
    return card;
  }

  /** The decision of this iteration of a gate, with all the files that it was about so far. */
  model(run: RunSnapshot, gate: Pick<NodeView, 'id' | 'iter'>, draft?: string): DecisionModel {
    const key = draftKey(run.run_id, gate.id, gate.iter);
    const kept = this.evidence.get(key);
    const m = new DecisionModel(run, { node_id: gate.id, iter: gate.iter }, draft, kept && sameRun(kept.run, run) ? kept.seen : undefined);
    this.evidence.set(key, { run: runOf(m), node: gate.id, iter: gate.iter, seen: m.seen });
    return m;
  }

  /** The run changed, or (null) is gone. `shown`: the card on the screen, whichever run it is of. */
  observe(runId: string, run: RunSnapshot | null, shown: DecisionCard | null): void {
    for (const kept of [this.drafts, this.evidence]) for (const [key, d] of kept) {
      if (d.run.run_id !== runId) continue;
      if (!run || run.state === 'ended' || !sameRun(d.run, run) || !run.nodes.some((n) => n.status === 'waiting on you' && n.id === d.node && n.iter === d.iter)) kept.delete(key);
    }
    if (run && run.state !== 'ended') for (const n of run.nodes) if (n.type === 'gate' && n.status === 'waiting on you') this.model(run, n);
    for (const card of new Set([...this.sending, ...(shown ? [shown] : [])])) {
      if (card.model.runId !== runId) continue;
      card.model.observe(run);
      this.readReview(card);
    }
  }

  /** The daemon writes gate.md a moment after the gate starts to wait, and again when the integration moves. */
  private readReview({ model }: DecisionCard): void {
    const file = model.evidence.find((e) => path.basename(e.file) === 'gate.md')?.file;
    try {
      const at = file && checkFile(file, runRoot({ repo: model.repo, run_id: model.runId }, this.sample()));
      model.review = file && at && at.status === 'ok' ? readHead(file, { maxBytes: REVIEW_BYTES }).lines.join('\n') : null;
    } catch {
      model.review = null;
    }
  }

  /** After each key, click and paste: what is written so far outlives the card. */
  keepDraft({ model: m }: DecisionCard): void {
    if (m.phase.kind === 'writing') this.drafts.set(draftKey(m.runId, m.node, m.iter), { run: runOf(m), node: m.node, iter: m.iter, text: m.draft });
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
