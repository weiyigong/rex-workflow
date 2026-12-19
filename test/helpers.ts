import fs from 'node:fs';
import path from 'node:path';
import { RunCore } from '../src/engine/core.ts';
import type { NewEvent, RunEvent } from '../src/schema/events.ts';
import { parseWorkflowOrThrow } from '../src/schema/validate.ts';
import type { Workflow } from '../src/schema/workflow.ts';

export const FIXTURES = path.join(import.meta.dirname, 'fixtures', 'templates');

export function loadTemplate(name: string): Workflow {
  const raw = JSON.parse(fs.readFileSync(path.join(FIXTURES, `${name}.json`), 'utf8'));
  return parseWorkflowOrThrow(raw, { forkProviders: ['claude'] }).workflow;
}

export type Responder = (node: string, iter: number, core: RunCore) => { verdicts: string[]; data?: Record<string, string>; status?: 'ok' | 'error' } | 'hang';

/**
 * Drive a core like the reconciler would, but with scripted completions. Every agent/shell/gate/report
 * activation is completed immediately via `respond`. Returns the event log and the core.
 */
export function simulate(wf: Workflow, respond: Responder, opts: { maxSteps?: number } = {}) {
  const core = new RunCore(wf);
  const log: RunEvent[] = [];
  let clock = 0;
  const emit = (e: NewEvent) => {
    const ev = { ...e, at: new Date(Date.UTC(2026, 0, 1, 0, 0, clock++)).toISOString() } as RunEvent;
    log.push(ev);
    core.apply(ev);
  };
  emit({
    t: 'run_started',
    run_id: 'r-test-01',
    workflow_name: wf.name,
    repo: '/repo',
    base_branch: 'main',
    base_sha: 'base000',
    input: 'do it',
    params: {},
    bindings: {},
    rex_session: null,
    worktrees_root: '/wt',
    workflow_sha256: 'x',
    bin: '/bin/rex-wf',
  });
  const hanging = new Set<string>();
  for (let step = 0; step < (opts.maxSteps ?? 500); step++) {
    if (core.readyToEnd()) {
      emit({ t: 'run_ended', outcome: core.state.endReached!.outcome, end_node: core.state.endReached!.node });
      break;
    }
    const { activate } = core.schedule();
    if (!activate.length) {
      // Complete one active (non-hanging) node, if any.
      const act = core.activeNodes().find((n) => !hanging.has(`${n.id}:${n.iter}`)) ?? core.pendingGates()[0];
      if (!act) break;
      completeOne(act.id);
      continue;
    }
    for (const id of activate) emit(core.activationEvent(id));
    for (const id of activate) {
      const n = core.node(id);
      if (n.phase === 'active') completeOne(id);
    }
  }
  function completeOne(id: string) {
    const n = core.node(id);
    if (n.phase !== 'active') return;
    const r = respond(id, n.iter, core);
    if (r === 'hang') {
      hanging.add(`${id}:${n.iter}`);
      return;
    }
    if (n.type === 'gate') {
      emit({ t: 'gate_decided', node: id, iter: n.iter, choice: r.verdicts[0]!, note: null, approved_sha: null, confirmed: true });
    }
    emit({ t: 'node_completed', node: id, iter: n.iter, generation: n.activeGen!, status: r.status ?? 'ok', verdicts: r.verdicts, data: r.data ?? {} });
  }
  return { core, log, emit };
}

/** Default happy-path responder: agents `done` (or first verdict), shells `ok`, gates first choice, reports `out`. */
export function happy(overrides: Record<string, (iter: number, core: RunCore) => ReturnType<Responder>> = {}): Responder {
  return (node, iter, core) => {
    const o = overrides[node];
    if (o) return o(iter, core);
    const def = core.def(node);
    switch (def.type) {
      case 'shell':
        return { verdicts: ['ok'] };
      case 'report':
        return { verdicts: ['out'] };
      case 'gate':
        return { verdicts: [core.gateChoiceIds(node)[0]!] };
      case 'agent': {
        const ports = Object.keys(def.verdicts && !Array.isArray(def.verdicts) ? def.verdicts : { done: 1 });
        return { verdicts: [Array.isArray(def.verdicts) ? def.verdicts[0]! : ports[0]!] };
      }
      default:
        return { verdicts: ['out'] };
    }
  };
}

export function iterations(core: RunCore, node: string): number {
  return core.node(node).history.filter((h) => h.status !== 'superseded' && h.status !== 'cancelled').length;
}
