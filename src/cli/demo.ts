import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { CanvasApp, type CanvasIpc, type CanvasMethod } from '../canvas/app.ts';
import { sha256 } from '../engine/fsutil.ts';
import { landingText } from '../engine/render.ts';
import type { IpcMethods, NodeView, RunSnapshot } from '../schema/ipc.ts';
import { CliError } from './workflowFiles.ts';

const SHA = 'deca7ed123456789012345678901234567890abc';
const BASE_SHA = 'ba5eba11123456789012345678901234567890ab';
const now = () => new Date().toISOString();

function node(id: string, type: string, label: string): NodeView {
  return { id, type, label, status: 'not reached', iter: 0, arrivals: [] };
}

/** One scripted run. The only clock advances working nodes. Holds and approvals wait indefinitely. */
export class DemoDriver implements CanvasIpc {
  private readonly coder = node('coder', 'agent', 'Coder');
  private readonly test = node('test', 'shell', 'Test title');
  private readonly gate = node('gate', 'gate', 'Review diff');
  private readonly land = node('land', 'shell', 'Land on main');
  private readonly end = node('end', 'end', 'End');
  private readonly snap: RunSnapshot;
  private readonly pace: number;
  private readonly diff: string;
  private readonly failed: string;
  private readonly passed: string;
  private timer?: NodeJS.Timeout;
  private update?: (s: RunSnapshot) => void;
  private confirming = false;

  constructor(dir: string, pace: number) {
    this.pace = pace;
    const sample = (name: string, text: string) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, text + '\n', { flag: 'wx' });
      return file;
    };
    this.diff = sample('diff.patch', '--- a/title.ts\n+++ b/title.ts\n@@ -1 +1 @@\n-export const title = "Inbox";\n+export const title = "Team inbox";');
    this.failed = sample('failed.log', '$ pnpm test\nFAIL title.test.ts: preview server timed out\nRetry the check once the server is ready.');
    this.passed = sample('passed.log', '$ pnpm test\nPASS title.test.ts: shows Team inbox\n1 passed');
    const start = node('start', 'start', 'Start');
    const nodes = [start, this.coder, this.test, this.gate, this.land, this.end];
    const t = now();
    Object.assign(start, { status: 'out', iter: 1, started_at: t, finished_at: t });
    Object.assign(this.coder, { status: 'working', iter: 1, started_at: t, provider: 'simulated', detail: 'Rename the inbox' });
    this.snap = {
      run_id: 'demo', workflow: 'Simulated', repo: dir, rex_session: null, canvas_block: null,
      started_at: t, workflow_changed: false, generation: 0, nodes, holds: [], overrides: [], transitions: [],
      state: 'running', detail: '0 tokens · no repo changes',
      edges: nodes.slice(1).map((n, i) => ({
        id: 'e' + i, from: nodes[i]!.id, to: n.id, port: ['out', 'done', 'ok', 'approved', 'ok'][i]!,
        loop: false, max: null, traversals: 0, on_exhausted: null,
      })),
    };
    this.deliver(this.coder);
  }

  async subscribeCanvas(_run: string, _canvas: string, update: (s: RunSnapshot) => void) {
    this.update = update;
    this.publish();
    return { ok: true } as const;
  }

  close(): void {
    clearTimeout(this.timer);
    this.update = undefined;
  }

  private publish(): void {
    clearTimeout(this.timer);
    const s = this.snap;
    s.generation++;
    this.update?.(structuredClone(s)); // Canvas compares the previous snapshot to the next one.
    if (this.update && !s.paused && s.state === 'running') this.timer = setTimeout(() => this.advance(), this.pace);
  }

  /** The step before `to` hands over to it. */
  private deliver(to: NodeView): void {
    const { nodes, edges, generation } = this.snap;
    const transitions = this.snap.transitions!;
    const edge = edges.find((e) => e.to === to.id)!;
    const sent = { edgeId: edge.id, fromIteration: nodes.find((n) => n.id === edge.from)!.iter, generation, kind: 'forward' as const };
    to.arrivals = [sent];
    transitions.push({ ...sent, sequence: transitions.length + 1 });
  }

  private runTest(): void {
    Object.assign(this.test, { status: 'working', iter: this.test.iter + 1, started_at: now(), finished_at: null, detail: 'pnpm test', artifact: null });
    this.snap.state = 'running';
    this.snap.detail = 'checking the new title';
  }

  private review(): void {
    this.deliver(this.gate);
    Object.assign(this.gate, {
      iter: 1, status: 'waiting on you', started_at: now(), artifact: this.diff, artifacts: [this.test.artifact],
      choices: [{ id: 'approved', label: 'Approve', key: 'y', note: 'none', landing: true },
        { id: 'rejected', label: 'Reject', key: 'n', note: 'none', landing: false }],
    });
    this.snap.state = 'paused';
    this.snap.detail = 'Review · Enter to decide';
  }

  private advance(): void {
    const { coder, test, land, end, snap } = this;
    const finished_at = now();
    if (coder.status === 'working') {
      Object.assign(coder, { status: 'done', finished_at, artifact: this.diff });
      this.deliver(test);
      this.runTest();
    } else if (test.status === 'working' && test.iter === 1) {
      const hold = { id: 'test:1:failed', reason: 'check_failed', detail: 'timeout · v log · r recover' };
      Object.assign(test, { status: 'needs you', finished_at, holds: [hold], manual_ports: ['ok'], detail: null, artifact: this.failed, artifacts: [this.diff] });
      snap.holds = [{ ...hold, node: test.id }];
      snap.state = 'paused';
      snap.detail = 'Test failed · v log · r recover';
    } else if (test.status === 'working') {
      Object.assign(test, { status: 'ok', finished_at, artifact: this.passed, detail: 'passed on retry' });
      this.review();
    } else if (land.status === 'working') {
      Object.assign(land, { status: 'ok', finished_at });
      Object.assign(end, { status: 'completed', iter: 1, started_at: finished_at, finished_at });
      this.deliver(end);
      snap.state = 'ended';
      snap.detail = 'completed · q to quit';
    }
    this.publish();
  }

  private recover({ node, action, port }: IpcMethods['recover']['params']) {
    if (node !== 'test' || !this.test.holds?.length || !['retry', 'complete', 'clear'].includes(action)) throw new Error('Wait for the failed Test, then press r');
    if (action === 'complete' && port !== 'ok') throw new Error('Unknown test port');
    this.snap.holds = [];
    this.test.holds = [];
    this.test.manual_ports = [];
    if (action === 'complete') {
      this.snap.overrides.push('manual_complete test @ ' + SHA.slice(0, 10));
      Object.assign(this.test, { status: 'ok', detail: 'failed · manual override' });
      this.review();
    } else this.runTest();
    this.publish();
    return { ok: true, detail: action === 'complete' ? 'Override recorded · Enter to decide' : 'Retrying Test' } as const;
  }

  private decide({ node, iter, choice, confirm_sha, audit_version }: IpcMethods['gate_decide']['params']): IpcMethods['gate_decide']['result'] {
    const { gate, snap } = this;
    if (node !== gate.id || iter !== gate.iter || gate.status !== 'waiting on you') throw new Error('Review is no longer waiting');
    if (choice === 'approved') {
      const version = `demo:${iter}:${snap.overrides.length}`;
      if (!this.confirming || confirm_sha !== SHA || audit_version !== version) {
        this.confirming = true;
        const tests = snap.overrides.length ? 'failed' : 'passed';
        return { ok: false, needs_confirm: {
          audit_version: version, choice, label: 'Approve', question: 'Approve', branch: 'main', base_sha: BASE_SHA, integration_sha: SHA, commit_count: 2,
          diff_status: { status: 'ok', base_sha: BASE_SHA, head_sha: SHA, file: this.diff, size: fs.statSync(this.diff).size, sha256: sha256(fs.readFileSync(this.diff)), empty: false }, routes: [{ edge: 'gate.approved->land', to: 'land', kind: 'forward' }],
          tests: { status: tests, outcomes: [{ node: 'test', status: tests }] }, overrides: [...snap.overrides], requires_ack: false,
          text: landingText('Approve', SHA, 2, 'main', tests, snap.overrides),
        } };
      }
      Object.assign(this.land, { status: 'working', iter: 1, started_at: now() });
      this.deliver(this.land);
      snap.state = 'running';
      snap.detail = 'simulating landing';
    } else if (choice === 'rejected') {
      snap.state = 'ended';
      snap.detail = 'rejected · q to quit';
    } else throw new Error('Unknown decision');
    Object.assign(gate, { status: choice, finished_at: now() });
    this.publish();
    return { ok: true };
  }

  async call<M extends CanvasMethod>(method: M, params: IpcMethods[M]['params']): Promise<IpcMethods[M]['result']> {
    const s = this.snap;
    if (!this.update || s.state === 'ended' || !('run_id' in params) || params.run_id !== s.run_id) throw new Error('No active demo');
    if (method === 'recover' && 'action' in params) return this.recover(params);
    if (method === 'gate_decide' && 'choice' in params) return this.decide(params);
    if (method === 'stop') {
      s.state = 'ended';
      s.detail = 'stopped';
      s.holds = [];
      for (const n of s.nodes) if (n.started_at && (!n.finished_at || n.holds?.length)) {
        Object.assign(n, { status: 'cancelled', finished_at: now(), holds: [], manual_ports: [] });
      }
    } else if (method === 'pause' || method === 'resume') s.paused = method === 'pause';
    else throw new Error('Unsupported demo action');
    this.publish();
    return { ok: true };
  }
}

export async function runDemo(args: string[]): Promise<number> {
  const { values } = parseArgs({ args, options: { fast: { type: 'boolean' } } });
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new CliError('rex-wf demo needs an interactive terminal (no Rex or Git required)', 2);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rex-wf-demo-'));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  process.once('exit', cleanup);
  try {
    await new CanvasApp('demo').run(new DemoDriver(dir, values.fast ? 80 : 1800));
  } finally {
    process.off('exit', cleanup);
    cleanup();
  }
  return 0;
}
