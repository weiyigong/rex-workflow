/**
 * What moves in a run view, and when. Knows no terminal and has no clock: every method is given the time.
 * It moves only what the snapshots prove: the edges that activated a working node, and deliveries that
 * happened while someone watched. Where a token will go next is never guessed.
 */
import type { DeliveryKind, EdgeDelivery, NodeView, RunSnapshot } from '../schema/ipc.ts';
import { type CardState, atWork, statesOf } from './graphModel.ts';

/** Time between animation frames. */
export const FRAME_MS = 125;
const PULSE_MS = 700;
const CHECK_MS = 900;
/** Half a beat of an attention pulse, and how many of them there are (soft, lit, soft, lit, ...). */
const BEAT_MS = 250;
const BEATS = 6;
/** A flow dot rests, then travels, once per period. */
const FLOW_MS = 2400;
const FLOW_REST_MS = 1200;
const SPINNER = [...'⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'];

export interface Marker {
  /** The workflow edge, as deliveries name it. */
  edgeId: string;
  kind: DeliveryKind;
  /** `flow`: feeds a node at work (quiet, recurring). `pulse`: was delivered just now (bright, once). */
  tone: 'flow' | 'pulse';
  /** How far along the edge, 0 to 1 in the direction of the delivery. */
  at: number;
}

/** What to show over the still picture. */
export interface MotionFrame {
  spinner: { glyph: string; nodes: string[] };
  /** `soft`: the unlit half of an attention pulse (lit is how a still picture shows it). `check`: just finished well. */
  badges: Map<string, 'soft' | 'check'>;
  markers: Marker[];
}

/** Statuses of a node that has not finished well; any other names the verdicts of one that has. Those of a wait step alone are verdicts like any other elsewhere. */
const NOT_GOOD = new Set(['working', 'needs you', 'waiting on you', 'quiet', 'idle', 'queued', 'not reached', 'error', 'fail', 'cancelled', 'superseded']);
const WAIT_NOT_GOOD = new Set(['waiting', 'timeout']);
/** `state`: what its card says, where that is known: one that sent the run back, or stopped it, is over, but has no `✓`. */
export const finishedWell = (n: Pick<NodeView, 'type' | 'status'>, state?: CardState | null): boolean => state?.phase !== 'turned' && !NOT_GOOD.has(n.status) && !(n.type === 'wait' && WAIT_NOT_GOOD.has(n.status));
const calls = (status: string) => status === 'needs you' || status === 'waiting on you';

type Way = Pick<EdgeDelivery, 'edgeId' | 'kind'>;

/** Everything that is in motion, also where it rests for a moment: badges by node, and edges. */
export interface Moving {
  badges: Map<string, 'spin' | 'soft' | 'check'>;
  ways: Way[];
}

const wayKey = (w: Way) => `${w.kind} ${w.edgeId}`;

export class MotionModel {
  private readonly reduced: boolean;
  private focused = true;
  private snap: RunSnapshot | null = null;
  /** The highest delivery sequence seen. */
  private seen = 0;
  private pulses: (Way & { from: number })[] = [];
  /** Nodes whose badge pulses, and since when. */
  private badges = new Map<string, { as: 'soft' | 'check'; from: number }>();

  constructor(o: { reduced: boolean }) {
    this.reduced = o.reduced;
  }

  /** The next snapshot is where watching starts (again): nothing in it is news. */
  rebase(): void {
    this.snap = null;
  }

  setFocused(on: boolean): void {
    this.focused = on;
    if (!on) this.drop();
  }

  observe(s: RunSnapshot, now: number): void {
    const last = s.transitions?.at(-1)?.sequence ?? 0;
    const before = last < this.seen ? null : this.snap;
    const { seen } = this;
    this.snap = s;
    this.seen = last;
    if (!before) this.drop();
    if (!before || this.reduced || !this.focused) return;
    this.pulses = this.pulses.filter((p) => now - p.from < PULSE_MS);
    for (const t of s.transitions ?? []) if (t.sequence > seen) this.pulses.push({ edgeId: t.edgeId, kind: t.kind, from: now });
    const old = new Map(before.nodes.map((n) => [n.id, n]));
    const [states, were] = [statesOf(s), statesOf(before)];
    const well = (n: NodeView, of: typeof states) => finishedWell(n, of.get(n.id));
    for (const n of s.nodes) {
      const o = old.get(n.id);
      // Where it went may be told after its verdict.
      if (this.badges.get(n.id)?.as === 'check' && !well(n, states)) this.badges.delete(n.id);
      if (!o || (o.status === n.status && o.iter === n.iter)) continue;
      this.badges.delete(n.id);
      if (calls(n.status)) this.badges.set(n.id, { as: 'soft', from: now });
      else if (well(n, states) && (o.iter !== n.iter || !well(o, were))) this.badges.set(n.id, { as: 'check', from: now });
    }
  }

  /** What there is to animate. While none of it can be seen, no timer is needed. */
  inMotion(now: number): Moving {
    const out: Moving = { badges: new Map(), ways: [] };
    if (this.reduced || !this.focused) return out;
    for (const [id, { as, from }] of this.badges) if (now - from < lasts(as)) out.badges.set(id, as);
    out.ways.push(...this.pulses.filter((p) => now - p.from < PULSE_MS));
    for (const n of this.working()) {
      out.badges.set(n.id, 'spin');
      out.ways.push(...feeding(n.arrivals ?? []));
    }
    return out;
  }

  moving(now: number): boolean {
    const { badges, ways } = this.inMotion(now);
    return badges.size > 0 || ways.length > 0;
  }

  frame(now: number): MotionFrame {
    const out: MotionFrame = { spinner: { glyph: SPINNER[Math.floor(now / FRAME_MS) % SPINNER.length]!, nodes: [] }, badges: new Map(), markers: [] };
    if (this.reduced || !this.focused) return out;
    const working = this.working();
    out.spinner.nodes = working.map((n) => n.id);
    for (const [id, { as, from }] of this.badges) {
      if (now - from < lasts(as) && (as === 'check' || Math.floor((now - from) / BEAT_MS) % 2 === 0)) out.badges.set(id, as);
    }
    const pulses = this.pulses.filter((p) => now - p.from < PULSE_MS);
    const taken = new Set(pulses.map(wayKey));
    for (const n of working) {
      const phase = (now - (Date.parse(n.started_at ?? '') || 0)) % FLOW_MS;
      if (phase < FLOW_REST_MS) continue;
      for (const w of feeding(n.arrivals ?? [])) {
        if (taken.has(wayKey(w))) continue;
        taken.add(wayKey(w));
        out.markers.push({ edgeId: w.edgeId, kind: w.kind, tone: 'flow', at: (phase - FLOW_REST_MS) / (FLOW_MS - FLOW_REST_MS) });
      }
    }
    // The last frame of a pulse shows it at the end of its edge.
    for (const p of pulses) out.markers.push({ edgeId: p.edgeId, kind: p.kind, tone: 'pulse', at: Math.min(1, (now - p.from) / (PULSE_MS - FRAME_MS)) });
    return out;
  }

  private drop(): void {
    this.pulses = [];
    this.badges.clear();
  }

  private working(): NodeView[] {
    return this.snap && this.snap.state !== 'ended' ? this.snap.nodes.filter(atWork) : [];
  }
}

const lasts = (as: 'soft' | 'check') => (as === 'check' ? CHECK_MS : BEAT_MS * BEATS);

/** The deliveries that activated a node, with those behind a join. */
const feeding = (arrivals: EdgeDelivery[]): EdgeDelivery[] => arrivals.flatMap((a) => [a, ...feeding(a.via ?? [])]);
