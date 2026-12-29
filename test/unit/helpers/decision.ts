/** A run that waits at its land gate, and what the daemon answers when a choice needs a confirm. */
import { vi } from 'vitest';
import type { RunHost } from '../../../src/engine/reconciler.ts';
import type { ConfirmInfo, EdgeDelivery, GateAnswer, NodeView, RunSnapshot } from '../../../src/schema/ipc.ts';
import { landingText } from '../../../src/engine/render.ts';

/** Later on a fake clock: the same key is then pressed again, not held down. */
export const later = () => void vi.setSystemTime(Date.now() + 2100);

export const SHA = '1a2b3c4d5e6f7a8b9c0d1a2b3c4d5e6f7a8b9c0d';
export const RUN = '/repo/.rex-wf/runs/r1';

export const node = (id: string, over: Partial<NodeView> = {}): NodeView =>
  ({ id, type: 'agent', label: id, status: 'done', iter: 1, finished_at: '2026-01-01T00:00:00Z', ...over });

export const edge = (from: string, port: string, to: string, over: Partial<RunSnapshot['edges'][number]> = {}): RunSnapshot['edges'][number] =>
  ({ id: `${from}.${port}->${to}`, from, port, to, loop: false, max: null, traversals: 0, on_exhausted: null, ...over });

export const delivery = (edgeId: string, fromIteration = 1, over: Partial<EdgeDelivery> = {}): EdgeDelivery => ({ edgeId, fromIteration, generation: 1, kind: 'forward', ...over });

export const GATE = node('land_gate', {
  type: 'gate', label: 'Land gate', status: 'waiting on you', finished_at: null,
  artifact: `${RUN}/nodes/land_gate/iter-1/gate.md`,
  artifacts: [`${RUN}/nodes/land_gate/iter-1/gate.md`, `${RUN}/integration.diff`, `${RUN}/nodes/coder/iter-2/output.md`],
  choices: [
    { id: 'approved', label: 'Approve', key: 'y', note: 'none', landing: true },
    { id: 'rejected', label: 'Reject', key: 'n', note: 'optional', landing: false },
    { id: 'retry', label: 'Run the tests again', key: 't', note: 'required', landing: false },
  ],
});

export function decision(o: { gate?: Partial<NodeView>; nodes?: NodeView[]; edges?: RunSnapshot['edges'] } = {}): RunSnapshot {
  const nodes = [
    node('coder', { label: 'Coder', iter: 2 }),
    node('test', { type: 'shell', label: 'Test', status: 'ok', detail: 'passed on retry\nmore', artifact: `${RUN}/nodes/test/iter-1/shell.log` }),
    node('land', { type: 'shell', label: 'Land on main', status: 'not reached', iter: 0, finished_at: null }),
    node('end', { type: 'end', label: 'End', status: 'not reached', iter: 0, finished_at: null }),
  ];
  return {
    run_id: 'r1', repo: '/repo', workflow: 'wf', state: 'paused', detail: 'gate', rex_session: null, canvas_block: null, started_at: null, workflow_changed: false,
    nodes: [...(o.nodes ?? nodes), { ...GATE, ...o.gate }],
    edges: o.edges ?? [
      edge('coder', 'done', 'test'), edge('test', 'ok', 'land_gate'), edge('land_gate', 'approved', 'land'),
      edge('land_gate', 'rejected', 'coder', { loop: true, max: 3, traversals: 1 }), edge('land_gate', 'retry', 'test', { loop: true, max: 2 }), edge('land', 'ok', 'end'),
    ],
    holds: [], overrides: [], generation: 1,
  };
}

/** Asks, then sends what a client sends that was shown the answer and said yes: `sha` and `ack` for it to say something else than it was shown. */
export async function agree(host: Pick<RunHost, 'gateDecide'>, gate: string, iter: number, choice: string, note: string | null = null, sha?: string, ack?: string): Promise<GateAnswer> {
  const first = await host.gateDecide(gate, iter, choice, note);
  if (first.ok) return first;
  const { audit_version, integration_sha } = first.needs_confirm;
  return host.gateDecide(gate, iter, choice, note, { confirm_sha: sha ?? integration_sha ?? 'none', audit_version, ack_untested: ack ?? null });
}

export const AUDIT = 'audit-1';
export const BASE = 'ba5e000000000000000000000000000000000000';

/** The daemon's question. `test_status` and `ack_required` for short. */
export function needs({ test_status = 'passed', ack_required = false, ...over }: Partial<ConfirmInfo> & { test_status?: ConfirmInfo['tests']['status']; ack_required?: boolean } = {}): { ok: false; needs_confirm: ConfirmInfo } {
  const info = {
    audit_version: AUDIT, choice: 'approved', label: 'Approve', question: 'Land changes onto main?', branch: 'main', base_sha: BASE, integration_sha: SHA as string | null, commit_count: 3,
    diff_status: { status: 'ok' as const, base_sha: BASE, head_sha: over.integration_sha ?? SHA, file: '/r/engine/integration.diff', sha256: 'd'.repeat(64), size: 9, empty: false }, routes: [{ edge: 'land_gate.approved->land', to: 'land', kind: 'forward' as const }],
    tests: { status: test_status, outcomes: [] }, overrides: [], requires_ack: ack_required, ...over,
  };
  return { ok: false, needs_confirm: { ...info, text: over.text ?? landingText(info.question, info.integration_sha, info.commit_count, 'main', info.tests.status, info.overrides, info.requires_ack) } };
}
