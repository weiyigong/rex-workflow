/** A Rex whose panes run agents that do nothing by themselves, and in which any question can be left without an answer for a while. */
import fs from 'node:fs';
import path from 'node:path';
import { type HostOptions, RunHost, createRun } from '../../../src/engine/reconciler.ts';
import type { LayoutNode, ProgramRecord, RexClient } from '../../../src/engine/rexClient.ts';
import { AgentDefinitionSchema } from '../../../src/schema/agents.ts';
import { WorkflowSchema } from '../../../src/schema/workflow.ts';
import { newRepo } from './engine.ts';

interface Pane { argv: string[]; fg: { pid: number; name: string } | null; records: ProgramRecord[] }

export class FakePanes {
  server = undefined;
  panes = new Map<string, Pane>();
  sent: { block: string; text: string }[] = [];
  closed: string[] = [];
  private readonly held = new Map<string, () => Promise<void>>();
  private n = 0;

  add(name = 'claude'): string {
    const id = `blk-${++this.n}`;
    const pid = 70_000 + this.n;
    this.panes.set(id, { argv: [], fg: { pid, name }, records: [{ state: 'idle', updated_at: new Date().toISOString(), owner: { pid, name } }] });
    return id;
  }
  /** The agent in it ended: only its shell is there. */
  quit(block: string): void {
    Object.assign(this.panes.get(block)!, { fg: { pid: 60_000, name: 'zsh' }, records: [] });
  }
  /** The next `question` about `block` is not answered before `go()`. */
  hold(question: 'blockExists' | 'process', block: string): Held {
    const h = heldBack();
    this.held.set(`${question} ${block}`, h.wait);
    return h;
  }
  private async asked(question: string, block: string): Promise<void> {
    const wait = this.held.get(`${question} ${block}`);
    this.held.delete(`${question} ${block}`);
    await wait?.();
  }

  async createSession() { return { session_id: 'sess-1', block_ids: ['blk-canvas'], window_id: 'w0' }; }
  async sessionExists() { return true; }
  async blockExists(b: string) { await this.asked('blockExists', b); return b === 'blk-canvas' || this.panes.has(b); }
  async process(b: string) { await this.asked('process', b); return { foreground: this.panes.get(b)?.fg ?? null }; }
  async programStatus(b: string) { return this.panes.get(b)?.records ?? []; }
  async sendSubmit(block: string, text: string) { this.sent.push({ block, text }); }
  async newWindow(_session: string, o: { layout: LayoutNode }) {
    const block_ids: string[] = [];
    const walk = (l: LayoutNode): void => {
      if (!('block' in l)) return void (walk(l.split.before), walk(l.split.after));
      const id = this.add();
      this.panes.get(id)!.argv = (l.block as unknown as { options: { command: string[] } }).options.command;
      block_ids.push(id);
    };
    walk(o.layout);
    return { block_ids, window_id: 'w1' };
  }
  async listBlocks() { return [...this.panes.keys()].map((block_id) => ({ block_id })); }
  async closeBlock(b: string) { this.closed.push(b); this.panes.delete(b); }
  async view() { return { windows: [] }; }
  async moveWindowFirst() {}
  async focus() {}
}

export interface Held { /** It has been asked. */ asked: Promise<void>; go: () => void; wait: () => Promise<void> }
export function heldBack(): Held {
  let go = () => {};
  let ask = () => {};
  const free = new Promise<void>((r) => { go = r; });
  const asked = new Promise<void>((r) => { ask = r; });
  return { asked, go, wait: () => (ask(), free) };
}

const PROCS: HostOptions['procs'] = { snapshot: async () => new Map(), openFiles: async () => [] };
export async function agentRun(dir: string, runId: string, raw: object, rex: FakePanes, bindings: Record<string, string> = {}): Promise<{ repo: string; host: RunHost }> {
  const repo = newRepo(path.join(dir, 'repo'));
  await createRun({ repo, runId, workflow: WorkflowSchema.parse(raw), agents: { claude: AgentDefinitionSchema.parse({ provider: 'claude' }) }, source: null, input: 'x', params: {}, bindings, worktreesRoot: path.join(dir, `wt-${runId}`) });
  return { repo, host: RunHost.open(repo, runId, { rex: rex as unknown as RexClient, timing: { deadGraceMs: 0 }, procs: PROCS }) };
}

/** What `rex-wf done` writes. */
export function finish(host: RunHost, node: string, iter: number, over: object = {}): void {
  const dir = host.paths.iterDir(node, iter);
  const { ticket, generation } = JSON.parse(fs.readFileSync(path.join(dir, 'input.json'), 'utf8')) as { ticket: string; generation: number };
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({
    ticket, generation, status: 'ok', verdicts: ['done'], data: {}, summary: 'finished', error: null, session_id: null, brief_sha: null, output_path: null, artifacts: [], completed_at: new Date().toISOString(), ...over,
  }));
}
