/**
 * The same-host rule: a task is a file on this machine, so rex-wf never types into a pane that
 * `rex split --host` put on another one, on any attach path. Reading replies from such a pane stays allowed.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PanePicker } from '../../src/canvas/panePicker.ts';
import { type PaneProbe, buildPreview, checkAttachSlots } from '../../src/cli/preview.ts';
import { generateWorkflow } from '../../src/cli/new.ts';
import { listPanes, recheckPane } from '../../src/engine/panes.ts';
import { RunHost, createRun } from '../../src/engine/reconciler.ts';
import { type ReplyRex, captureReply } from '../../src/engine/replies.ts';
import { type LocalHost, RexClient } from '../../src/engine/rexClient.ts';
import { AgentDefinitionSchema } from '../../src/schema/agents.ts';
import { WorkflowSchema } from '../../src/schema/workflow.ts';
import { recover } from './helpers/engine.ts';

const HERE = 'host-here';
const THERE = 'host-there';
const known: LocalHost = { kind: 'known', host_id: HERE };
const legacy: LocalHost = { kind: 'legacy' };
const failing: LocalHost = { kind: 'unavailable', error: 'timed out' };

let tmp = '';
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ['REX_WF_STATE_DIR', 'REX_WF_FAKE_AGENT', 'REX_WF_REX_BIN', 'REX_WF_REX_SERVER'];
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rexwf-same-host-'));
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.REX_WF_STATE_DIR = path.join(tmp, 'state');
  delete process.env.REX_WF_FAKE_AGENT;
  // Any accidental real Rex call fails instead of reaching a server.
  process.env.REX_WF_REX_BIN = '/nonexistent/rex';
  process.env.REX_WF_REX_SERVER = '/nonexistent/rex.sock';
});
afterAll(() => {
  for (const k of ENV_KEYS) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface Pane { host_id?: string; fg: { pid: number; name: string }; state: string }

/** In-memory Rex: `here` on this host, `there` split onto another one, both idle claude agents. */
class FakeRex {
  server = null;
  host: LocalHost = known;
  sent: { block: string; text: string }[] = [];
  /** Runs while the host is being asked for. */
  duringLookup: (() => unknown) | null = null;
  panes: Record<string, Pane> = {
    here: { host_id: HERE, fg: { pid: 11, name: 'claude' }, state: 'idle' },
    there: { host_id: THERE, fg: { pid: 12, name: 'claude' }, state: 'idle' },
  };
  async localHost() {
    const during = this.duringLookup;
    this.duringLookup = null;
    await during?.();
    return this.host;
  }
  async listSessions() {
    return [{ session_id: 's', label: 'work' }];
  }
  async listBlocks() {
    return Object.entries(this.panes).map(([block_id, p]) => ({ block_id, label: block_id, placement: 'placed', ...(p.host_id ? { host_id: p.host_id } : {}) }));
  }
  async sessionOf() {
    return 's';
  }
  async blockExists(b: string) {
    return b === 'canvas' || b in this.panes;
  }
  async process(b: string) {
    return { foreground: this.panes[b]?.fg ?? null };
  }
  async programStatus(b: string) {
    const p = this.panes[b];
    return p ? [{ state: p.state, updated_at: '2026-01-01T00:00:00Z', owner: p.fg }] : [];
  }
  async screen() {
    return 'primary' as const;
  }
  async capture() {
    return 'Use a lexer.\n';
  }
  async sendSubmit(block: string, text: string) {
    this.sent.push({ block, text });
  }
  async createSession() {
    return { session_id: 'run', block_ids: ['canvas'], window_id: 'w' };
  }
  async sessionExists() {
    return true;
  }
  async view() {
    return { windows: [] };
  }
  async moveWindowFirst() {}
}
/** A Rex that reports no hosts anywhere. */
function legacyRex(): FakeRex {
  const rex = new FakeRex();
  rex.host = legacy;
  for (const p of Object.values(rex.panes)) delete p.host_id;
  return rex;
}
const ids = (panes: { block_id: string }[]) => panes.map((p) => p.block_id);

describe('RexClient.localHost', () => {
  /** A `rex` whose every call runs this shell script. */
  const client = (script: string) => {
    const bin = path.join(fs.mkdtempSync(path.join(tmp, 'bin-')), 'rex');
    fs.writeFileSync(bin, '#!/bin/sh\ncat > /dev/null\n' + script + '\n', { mode: 0o755 });
    return new RexClient({ bin });
  };

  it('is the host_id of server.status, never its instance_id', async () => {
    expect(await client('echo \'{"instance_id":"i","host_id":"h"}\'').localHost()).toEqual({ kind: 'known', host_id: 'h' });
  });

  it('is legacy only when the server answered: without a host_id, or that it has no such method', async () => {
    expect(await client('echo \'{"instance_id":"i"}\'').localHost()).toEqual(legacy);
    expect(await client('echo "no handler (status=404 code=method_not_found)" >&2; exit 1').localHost()).toEqual(legacy);
  });

  // Rex 1.0.2 (revision 41) cannot run a block on another host; a 1.1 without a state directory can, and names no host.
  it('is not legacy when a Rex that can run panes elsewhere does not name its host', async () => {
    const answering = (revision: number) => client(`echo '{"instance_id":"i","api_revision":${revision}}'`).localHost();
    expect(await answering(41)).toEqual(legacy);
    for (const revision of [42, 65]) expect(await answering(revision)).toMatchObject({ kind: 'unavailable', error: expect.stringContaining('does not say which host it runs on') });
  });

  it('is unavailable when the lookup itself failed', async () => {
    expect(await client('echo "context deadline exceeded" >&2; exit 1').localHost()).toMatchObject({ kind: 'unavailable', error: expect.stringContaining('deadline exceeded') });
    expect(await client('echo garbage').localHost()).toMatchObject({ kind: 'unavailable' });
    expect(await client('true').localHost()).toMatchObject({ kind: 'unavailable' });
  });

  it('listBlocks keeps the host of each block', async () => {
    expect(await client('echo \'{"blocks":[{"block_id":"b","host_id":"h"}]}\'').listBlocks('s')).toEqual([{ block_id: 'b', host_id: 'h' }]);
  });
});

describe('listing and re-checking panes', () => {
  it('only panes of this host can be attached; reading takes any', async () => {
    const rex = new FakeRex();
    expect(ids(await listPanes(rex, { self: null }))).toEqual(['here']);
    expect(ids(await listPanes(rex, { self: null, anyHost: true }))).toEqual(['here', 'there']);
    expect((await recheckPane(rex, 'here')).ok).toBe(true);
    expect(await recheckPane(rex, 'there')).toMatchObject({ ok: false, reason: expect.stringMatching(/runs on another host \(host-there/) });
    expect((await recheckPane(rex, 'there', { anyHost: true })).ok).toBe(true);
  });

  it('offers nothing to attach while the host cannot be told, but still reads', async () => {
    const rex = new FakeRex();
    rex.host = failing;
    await expect(listPanes(rex, { self: null })).rejects.toThrow('cannot tell which panes run on this host: timed out');
    expect((await recheckPane(rex, 'here')).reason).toMatch(/cannot tell which host it runs on: timed out/);
    expect(ids(await listPanes(rex, { self: null, anyHost: true }))).toEqual(['here', 'there']);
  });

  it('a pane whose host a capable Rex does not name is not taken for a local one', async () => {
    const rex = new FakeRex();
    delete rex.panes.here!.host_id;
    expect(await listPanes(rex, { self: null })).toEqual([]);
    expect((await recheckPane(rex, 'here')).reason).toMatch(/Rex did not say/);
  });

  it('takes every pane of a Rex that reports no hosts', async () => {
    const rex = legacyRex();
    expect(ids(await listPanes(rex, { self: null }))).toEqual(['here', 'there']);
    expect((await recheckPane(rex, 'there')).ok).toBe(true);
  });

  it('a reply is still copied from a pane on another host', async () => {
    const rex = new FakeRex();
    expect((await captureReply(rex as ReplyRex, 'there')).lines).toEqual(['Use a lexer.']);
    const picker = new PanePicker({ rex, title: 'Combine', self: null, anyHost: true });
    await picker.refresh();
    expect(ids(picker.panes!)).toEqual(['here', 'there']);
    picker.list.cursor = 1;
    expect(await picker.key({ kind: 'key', name: 'enter' } as never)).toMatchObject({ kind: 'pick', pane: { block_id: 'there' } });
    expect(rex.sent).toEqual([]);
  });

  it('the picker of an attach slot does not offer it', async () => {
    const picker = new PanePicker({ rex: new FakeRex(), title: 'Slot', self: null });
    await picker.refresh();
    expect(ids(picker.panes!)).toEqual(['here']);
  });
});

describe('--bind', () => {
  const wf = WorkflowSchema.parse(generateWorkflow('discuss', { attach: true }));
  const bind = { agent_a: 'here', agent_b: 'there' };
  const check = async (rex: PaneProbe) => {
    const { attach, diagnostics } = await checkAttachSlots(wf, bind, () => rex);
    return { status: attach.map((a) => a.status), codes: diagnostics.map((d) => d.code), text: diagnostics.map((d) => d.message).join('\n') };
  };

  it('refuses a pane on another host, and says why', async () => {
    const r = await check(new FakeRex());
    expect(r).toMatchObject({ status: ['ok', 'other_host'], codes: ['attach_other_host'] });
    expect(r.text).toMatch(/--bind agent_b=there: that pane runs on another host .* pick a pane on this host/);
  });

  it('accepts nothing while the host cannot be told, and everything on a legacy Rex', async () => {
    const rex = new FakeRex();
    rex.host = failing;
    const r = await check(rex);
    expect(r).toMatchObject({ status: ['missing', 'missing'], codes: ['attach_missing', 'attach_missing'] });
    expect(r.text).toMatch(/cannot tell which host it runs on: timed out/);
    expect(await check(legacyRex())).toMatchObject({ status: ['ok', 'ok'], codes: [] });
    // A probe that knows nothing of hosts at all.
    const { blockExists, process } = new FakeRex();
    const panes = new FakeRex().panes;
    expect(await check({ blockExists: blockExists.bind({ panes } as never), process: process.bind({ panes } as never) })).toMatchObject({ status: ['ok', 'ok'] });
  });

  it('the launch preview asks the same', async () => {
    const dir = path.join(tmp, 'plain');
    fs.mkdirSync(dir, { recursive: true });
    const detect = () => [{ provider: 'claude' as const, installed: true, path: null }];
    const p = await buildPreview({ repo: dir, source: { kind: 'template', name: 'discuss', opts: { attach: true } }, bindings: bind, detect, rex: new FakeRex() });
    expect(p.ok).toBe(false);
    expect(p.attach.map((a) => a.status)).toEqual(['ok', 'other_host']);
  });
});

const flow = {
  version: 1,
  name: 'attach',
  nodes: [
    { id: 'start', type: 'start' },
    { id: 'helper', type: 'agent', agent: 'claude', target: 'attach', pack: false, prompt: 'Help with {{run.input}}' },
    { id: 'done', type: 'end' },
  ],
  edges: [
    { from: 'start.out', to: 'helper' },
    { from: 'helper.done', to: 'done' },
  ],
};
let seq = 0;
async function run(rex: FakeRex, block: string, nudgeAfterMs = 20) {
  const repo = path.join(tmp, `case-${++seq}`);
  fs.mkdirSync(repo, { recursive: true });
  const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  const runId = `same-host-${seq}`;
  await createRun({ repo, runId, workflow: WorkflowSchema.parse(flow), agents: { claude: AgentDefinitionSchema.parse({ provider: 'claude' }) }, source: null, input: 'x', params: {}, bindings: { helper: block }, worktreesRoot: path.join(repo, 'wt') });
  return RunHost.open(repo, runId, { rex: rex as unknown as RexClient, timing: { deadGraceMs: 0, nudgeAfterMs } });
}
const holds = (host: RunHost) => [...host.core.state.holds.values()];
/** Passes that each poll the agents too (normally at most every 1.5 s). */
async function passes(host: RunHost, n = 6): Promise<void> {
  for (let i = 0; i < n; i++) {
    (host as unknown as { lastPoll: number }).lastPoll = 0;
    await host.kick();
    await new Promise((r) => setTimeout(r, 30));
  }
}
async function until(host: RunHost, what: string, pred: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (pred()) return;
    await passes(host, 1);
  }
  throw new Error(`timed out waiting for ${what}; holds: ${JSON.stringify(holds(host))}`);
}

describe('delivering the task', () => {
  it('goes to a pane of this host, and to any pane of a legacy Rex', async () => {
    for (const [rex, block] of [[new FakeRex(), 'here'], [legacyRex(), 'there']] as const) {
      const host = await run(rex, block);
      await until(host, 'delivered', () => rex.sent.length > 0);
      expect(rex.sent[0]).toMatchObject({ block, text: expect.stringContaining('prompt.md') });
      expect(holds(host)).toEqual([]);
    }
  });

  it('never goes to another host: held, and Clear cannot override it, with or without the hold id', async () => {
    const rex = new FakeRex();
    const host = await run(rex, 'there');
    await until(host, 'held', () => holds(host).length > 0);
    const [h] = holds(host);
    expect(h).toMatchObject({ node: 'helper', reason: 'missing_attach', detail: expect.stringMatching(/\(there\) runs on another host .* Rebind the slot to a pane on this host/) });
    await expect(recover(host, 'helper', 'clear', {})).rejects.toThrow(/cannot be cleared: .*another host/);
    await expect(recover(host, 'helper', 'clear', { hold: h!.id })).rejects.toThrow(/cannot be cleared: .*another host/);
    await recover(host, 'helper', 'retry', {}); // drops the hold, and is held again
    await until(host, 'held again', () => holds(host).length > 0);
    rex.host = failing; // a failed lookup does not soften what is known
    await passes(host);
    expect(holds(host).map((x) => x.detail)).toEqual([expect.stringContaining('runs on another host')]);
    expect(rex.sent).toEqual([]);
    rex.host = known;
    await recover(host, 'helper', 'rebind', { block_id: 'here' });
    await until(host, 'delivered after the rebind', () => rex.sent.length > 0);
    expect(rex.sent.map((s) => s.block)).toEqual(['here']);
    expect(holds(host)).toEqual([]);
  });

  it('consent to deliver into an unready process never covers another host', async () => {
    const rex = new FakeRex();
    rex.panes.here!.state = 'starting'; // no idle report: the hold that "Clear" consents to
    const host = await run(rex, 'here');
    await until(host, 'unconfirmed hold', () => holds(host).some((h) => h.id.includes(':unconfirmed@')));
    rex.panes.here!.host_id = THERE;
    await recover(host, 'helper', 'clear', { hold: holds(host)[0]!.id });
    await passes(host);
    expect(rex.sent).toEqual([]);
    expect(holds(host).map((h) => h.detail)).toEqual([expect.stringContaining('runs on another host')]);
  });

  it('waits out a failed host lookup: held, not delivered by Clear, sent once the host is known', async () => {
    const rex = new FakeRex();
    rex.host = failing;
    const host = await run(rex, 'here');
    await until(host, 'held', () => holds(host).length > 0);
    expect(holds(host)[0]!.detail).toMatch(/cannot tell which host it runs on: timed out.*checked again by itself/);
    await recover(host, 'helper', 'clear', {});
    await passes(host);
    expect(rex.sent).toEqual([]);
    expect(holds(host)).toHaveLength(1);
    rex.host = known;
    await until(host, 'delivered', () => rex.sent.length > 0);
    expect(holds(host)).toEqual([]);
  });

  it('drops the lookup hold as soon as the host is known, even while the pane is still busy', async () => {
    const rex = new FakeRex();
    rex.host = failing;
    rex.panes.here!.state = 'working';
    const host = await run(rex, 'here');
    await until(host, 'held', () => holds(host).length > 0);
    rex.host = known;
    await until(host, 'no hold', () => holds(host).length === 0);
    expect(rex.sent).toEqual([]);
  });
});

describe('rebinding a slot', () => {
  it('refuses a pane on another host, or one whose host cannot be told', async () => {
    const rex = new FakeRex();
    rex.panes.here!.state = 'working';
    const host = await run(rex, 'here');
    await passes(host, 2);
    await expect(recover(host, 'helper', 'rebind', { block_id: 'there' })).rejects.toThrow(/pane there runs on another host .*pick a pane on this host/);
    rex.host = failing;
    await expect(recover(host, 'helper', 'rebind', { block_id: 'here' })).rejects.toThrow(/cannot tell which host it runs on: timed out; try again/);
    expect(host.core.state.bindings.get('helper')).toBe('here');
    expect(rex.sent).toEqual([]);
  });
});

describe('the automatic reminder', () => {
  /** The task was delivered; the agent then reports idle without a result. */
  async function delivered(before: (rex: FakeRex) => void, nudgeAfterMs?: number) {
    const rex = new FakeRex();
    const host = await run(rex, 'here', nudgeAfterMs);
    await until(host, 'delivered', () => host.core.node('helper').send === 'done');
    expect(rex.sent).toHaveLength(1);
    before(rex);
    return { rex, host };
  }

  it('is not typed into a pane on another host: the node is held for a rebind', async () => {
    const { rex, host } = await delivered((r) => void (r.panes.here!.host_id = THERE));
    await until(host, 'held', () => holds(host).length > 0);
    expect(holds(host)[0]).toMatchObject({ reason: 'missing_attach', detail: expect.stringContaining('runs on another host') });
    await expect(recover(host, 'helper', 'clear', {})).rejects.toThrow(/another host/);
    await passes(host);
    expect(rex.sent).toHaveLength(1);
    expect(host.core.node('helper').nudged).toBeFalsy();
  });

  it('is held, visibly, while the host cannot be told, then goes out once by itself', async () => {
    const { rex, host } = await delivered((r) => void (r.host = failing));
    await until(host, 'held', () => holds(host).length > 0);
    expect(holds(host)).toMatchObject([{ reason: 'missing_attach', detail: expect.stringMatching(/cannot tell which host it runs on: timed out.*checked again by itself/) }]);
    await recover(host, 'helper', 'clear', {}); // no consent to type: held again
    await until(host, 'held again', () => holds(host).length > 0);
    const held = holds(host);
    await passes(host);
    expect(holds(host)).toEqual(held); // the same hold, not raised (and notified) anew by every poll
    expect(rex.sent).toHaveLength(1);
    expect(host.core.node('helper').nudged).toBeFalsy();
    rex.host = known;
    await until(host, 'reminded', () => host.core.node('helper').nudged);
    expect(rex.sent).toHaveLength(2);
    expect(holds(host)).toEqual([]);
  });

  it('waits out a new idle period after such a hold, during which nobody watched the agent', async () => {
    const { rex, host } = await delivered((r) => void (r.host = failing), 600);
    await until(host, 'held', () => holds(host).length > 0);
    rex.host = known;
    await until(host, 'released', () => holds(host).length === 0);
    await passes(host, 2);
    expect(rex.sent).toHaveLength(1);
    await until(host, 'reminded', () => rex.sent.length === 2);
  });

  it('a failed lookup that turns out to be another host can no longer be cleared', async () => {
    const { rex, host } = await delivered((r) => void (r.host = failing));
    await until(host, 'held', () => holds(host).length > 0);
    rex.host = known;
    rex.panes.here!.host_id = THERE;
    await until(host, 'told apart', () => holds(host).some((h) => h.detail.includes('runs on another host')));
    expect(holds(host)).toHaveLength(1);
    await expect(recover(host, 'helper', 'clear', {})).rejects.toThrow(/cannot be cleared: .*another host/);
    await passes(host);
    expect(rex.sent).toHaveLength(1);
  });

  it('a pane that closes while its host cannot be told is reported as gone', async () => {
    const { rex, host } = await delivered((r) => void (r.host = failing));
    await until(host, 'held', () => holds(host).length > 0);
    delete rex.panes.here;
    await until(host, 'gone', () => holds(host).some((h) => h.detail.includes('is gone')));
    expect(holds(host)).toHaveLength(1);
  });

  describe('is not typed when, while its host was looked up,', () => {
    /** Runs `change` during the reminder's host lookup, and expects that nothing was typed. */
    async function changing(change: (rex: FakeRex, host: RunHost) => unknown) {
      const { rex, host } = await delivered(() => {});
      let looked = false;
      rex.duringLookup = async () => {
        await change(rex, host);
        looked = true;
      };
      await until(host, 'the lookup', () => looked);
      await passes(host);
      expect(rex.sent).toHaveLength(1);
      return { rex, host };
    }

    it('the run was stopped: nor is the ended run held, whatever the lookup said', async () => {
      for (const local of [known, failing]) {
        const { host } = await changing((r, h) => ((r.host = local), h.stop()));
        expect(host.core.state.ended?.outcome).toBe('stopped');
        expect(holds(host)).toEqual([]);
      }
    });

    it('the run was paused: it goes out after Resume', async () => {
      const { rex, host } = await changing((_, h) => h.pause());
      host.resume();
      await until(host, 'reminded', () => rex.sent.length === 2);
    });

    for (const state of ['blocked', 'working']) {
      it(`the agent became ${state}: it goes out once the agent is idle again`, async () => {
        const { rex, host } = await changing((r) => void (r.panes.here!.state = state));
        rex.panes.here!.state = 'idle';
        await until(host, 'reminded', () => rex.sent.length === 2);
      });
    }

    it('the agent recorded its result', async () => {
      const { host } = await changing((_, h) => {
        const result = { ticket: h.ticketOf('helper', 1), generation: h.core.node('helper').activeGen, status: 'ok', verdicts: ['done'], data: {}, summary: 'ok', error: null, session_id: null, brief_sha: null, output_path: null, artifacts: [], completed_at: '2026-01-01T00:00:00Z' };
        fs.writeFileSync(path.join(h.paths.iterDir('helper', 1), 'result.json'), JSON.stringify(result));
      });
      expect(host.core.node('helper').completed?.status).toBe('ok');
    });
  });
});
