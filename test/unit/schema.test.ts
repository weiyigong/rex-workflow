import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { type AgentDefinition, AgentDefinitionSchema, launchSignature, resolveAgent } from '../../src/schema/agents.ts';
import { Graph } from '../../src/schema/graph.ts';
import {
  type InputJson,
  InputJsonSchema,
  checkDoneRequest,
  effectiveVerdicts,
  formatTicket,
  parseTicket,
} from '../../src/schema/io.ts';
import { NONE, type TemplateRef, parseRef, parseTemplate, renderTemplate } from '../../src/schema/template.ts';
import {
  type Diagnostic,
  type ValidateOptions,
  formatDiagnostic,
  parseWorkflowOrThrow,
  validateWorkflow,
} from '../../src/schema/validate.ts';
import { type GateNode, WorkflowSchema } from '../../src/schema/workflow.ts';

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const FIXTURES = path.join(import.meta.dirname, '..', 'fixtures', 'templates');
/** M0_SPIKE_RESULTS §2.5: fork is enabled for claude and codex, never agy. */
const FORK = { forkProviders: ['claude', 'codex'] } as const satisfies ValidateOptions;

// Raw (pre-zod) workflow JSON is deliberately loose so tests can build invalid inputs.
type Raw = Record<string, any>;

const AGENTS = {
  a: { provider: 'claude' },
  a_hi: { provider: 'claude', effort: 'high' },
  g: { provider: 'agy' },
  x: { provider: 'codex' },
};

function wf(nodes: Raw[], edges: Raw[], extra: Raw = {}): Raw {
  return { version: 1, name: 't', agents: AGENTS, nodes, edges, ...extra };
}

const start = { id: 'start', type: 'start' };
const done = { id: 'done', type: 'end' };
const agent = (id: string, extra: Raw = {}): Raw => ({ id, type: 'agent', agent: 'a', prompt: `do ${id}`, ...extra });
const shell = (id: string, extra: Raw = {}): Raw => ({ id, type: 'shell', cmd: 'true', ...extra });

/** start -> w -> done */
function minimal(w: Raw = {}): Raw {
  return wf([start, agent('w', w), done], [{ from: 'start.out', to: 'w' }, { from: 'w.done', to: 'done' }]);
}

/** start -> w -> t(shell) -> done, plus extra edges/nodes. */
function withShell(extraEdges: Raw[] = [], extraNodes: Raw[] = []): Raw {
  return wf(
    [start, agent('w'), shell('t'), done, ...extraNodes],
    [{ from: 'start.out', to: 'w' }, { from: 'w.done', to: 't' }, { from: 't.ok', to: 'done' }, ...extraEdges],
  );
}

function diags(input: unknown, opts: ValidateOptions = FORK): Diagnostic[] {
  return validateWorkflow(input, opts).diagnostics;
}
function errors(input: unknown, opts: ValidateOptions = FORK): string[] {
  return diags(input, opts).filter((d) => d.level === 'error').map((d) => d.code);
}
function warnings(input: unknown, opts: ValidateOptions = FORK): string[] {
  return diags(input, opts).filter((d) => d.level === 'warning').map((d) => d.code);
}

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

describe('validateWorkflow — built-in templates', () => {
  const files = fs.readdirSync(FIXTURES).filter((f) => f.endsWith('.json')).sort();

  it('finds the fixture templates', () => {
    expect(files.length).toBeGreaterThanOrEqual(10);
  });

  for (const f of files) {
    it(`${f} validates with no errors`, () => {
      const raw = JSON.parse(fs.readFileSync(path.join(FIXTURES, f), 'utf8'));
      const r = validateWorkflow(raw, FORK);
      expect(r.diagnostics.filter((d) => d.level === 'error').map(formatDiagnostic)).toEqual([]);
      expect(r.ok).toBe(true);
      expect(r.workflow?.name).toBe(raw.name);
    });
  }
});

// ---------------------------------------------------------------------------
// validator: structure
// ---------------------------------------------------------------------------

describe('validateWorkflow — sanity', () => {
  it('accepts the minimal workflow and applies defaults', () => {
    const r = validateWorkflow(minimal(), FORK);
    expect(r.diagnostics).toEqual([]);
    expect(r.ok).toBe(true);
    const w = r.workflow!.nodes.find((n) => n.id === 'w');
    expect(w).toMatchObject({ target: 'spawn', on_reentry: 'continue', pack: true, quiet_after_sec: 600 });
    expect(r.workflow!.nodes.find((n) => n.id === 'done')).toMatchObject({ outcome: 'completed' });
    expect(r.agents.a).toMatchObject({ provider: 'claude', mode: 'auto', env: [], extra_args: [] });
  });

  it('reports zod schema errors with a JSON path and no workflow', () => {
    const r = validateWorkflow(minimal({ id: 'Bad-Id' }), FORK);
    expect(r.ok).toBe(false);
    expect(r.workflow).toBeUndefined();
    expect(r.diagnostics.every((d) => d.code === 'schema')).toBe(true);
    expect(r.diagnostics.some((d) => d.at === 'nodes.1.id')).toBe(true);
  });

  it('rejects unknown keys (strict objects)', () => {
    expect(errors(minimal({ bogus: 1 }))).toEqual(['schema']);
    expect(errors({ ...minimal(), extra_top: true })).toEqual(['schema']);
  });

  it('rejects version != 1 and malformed edge.from', () => {
    expect(errors({ ...minimal(), version: 2 })).toContain('schema');
    const bad = minimal();
    bad.edges[0].from = 'start';
    expect(errors(bad)).toContain('schema');
  });

  it('rejects env values (names only) and absolute/escaping requires_files paths', () => {
    expect(errors({ ...minimal(), agents: { a: { provider: 'claude', env: ['FOO=bar'] } } })).toContain('schema');
    expect(errors(minimal({ requires_files: ['/etc/passwd'] }))).toContain('schema');
    expect(errors(minimal({ requires_files: ['a/../../x'] }))).toContain('schema');
    expect(errors(minimal({ requires_files: ['tasks/x.md'] }))).toEqual([]);
  });
});

describe('validateWorkflow — node ids and counts', () => {
  it('duplicate node id', () => {
    const w = minimal();
    w.nodes.push(agent('w'));
    expect(errors(w)).toContain('duplicate_node');
  });

  it('reserved node id "integration"', () => {
    const w = wf([start, agent('integration'), done], [{ from: 'start.out', to: 'integration' }, { from: 'integration.done', to: 'done' }]);
    const d = diags(w).find((x) => x.code === 'reserved_id');
    expect(d).toMatchObject({ level: 'error', at: 'integration' });
  });

  it('zero start nodes', () => {
    const w = wf([agent('w'), done], [{ from: 'w.done', to: 'done' }]);
    expect(errors(w)).toContain('start_count');
  });

  it('two start nodes', () => {
    const w = minimal();
    w.nodes.push({ id: 'start2', type: 'start' });
    w.edges.push({ from: 'start2.out', to: 'w' });
    expect(errors(w)).toContain('start_count');
  });

  it('no end with outcome completed', () => {
    const w = minimal();
    w.nodes[2] = { id: 'done', type: 'end', outcome: 'stopped' };
    expect(errors(w)).toContain('no_completed_end');
  });

  it('end defaults to outcome completed', () => {
    expect(errors(minimal())).not.toContain('no_completed_end');
  });
});

describe('validateWorkflow — edges', () => {
  it('unknown edge target / source node', () => {
    const w = minimal();
    w.edges.push({ from: 'w.done', to: 'nowhere' });
    expect(diags(w).find((d) => d.code === 'edge_unknown_node')).toMatchObject({ at: 'w.done->nowhere' });
    const w2 = minimal();
    w2.edges.push({ from: 'ghost.out', to: 'done' });
    expect(errors(w2)).toContain('edge_unknown_node');
  });

  it('unknown port', () => {
    const w = minimal();
    w.edges.push({ from: 'w.bogus', to: 'done' });
    expect(errors(w)).toContain('edge_unknown_port');
  });

  it('optional ports (agent error, shell fail) are valid edge sources', () => {
    const w = withShell([{ from: 'w.error', to: 'done' }, { from: 't.fail', to: 'done' }]);
    expect(errors(w)).toEqual([]);
  });

  it('edge into start', () => {
    const w = withShell([{ from: 't.fail', to: 'start', loop: true, max_traversals: 1 }]);
    expect(errors(w)).toContain('edge_into_start');
  });

  it('duplicate edge', () => {
    const w = minimal();
    w.edges.push({ from: 'w.done', to: 'done' });
    expect(errors(w)).toContain('duplicate_edge');
  });

  it('loop edge without max_traversals', () => {
    expect(errors(withShell([{ from: 't.fail', to: 'w', loop: true }]))).toContain('loop_needs_max');
    expect(errors(withShell([{ from: 't.fail', to: 'w', loop: true, max_traversals: 2 }]))).toEqual([]);
  });

  it('on_exhausted / max_traversals on a non-loop edge', () => {
    expect(errors(withShell([{ from: 't.fail', to: 'done', on_exhausted: 'blocked' }]))).toContain('exhausted_without_loop');
    expect(errors(withShell([{ from: 't.fail', to: 'done', max_traversals: 2 }]))).toContain('max_without_loop');
  });

  it('on_exhausted naming an unknown node', () => {
    const w = withShell([{ from: 't.fail', to: 'w', loop: true, max_traversals: 2, on_exhausted: 'ghost' }]);
    expect(errors(w)).toContain('on_exhausted_unknown');
  });

  it('end node with an outgoing edge', () => {
    const w = minimal();
    w.edges.push({ from: 'done.out', to: 'w' });
    expect(errors(w)).toContain('end_outgoing');
  });

  it('edge-level errors short-circuit before graph rules', () => {
    // unknown port + an unreachable node: only the edge error is reported
    const w = minimal();
    w.edges.push({ from: 'w.bogus', to: 'done' });
    w.nodes.push({ id: 'orphan', type: 'end', outcome: 'stopped' });
    const e = errors(w);
    expect(e).toContain('edge_unknown_port');
    expect(e).not.toContain('unreachable');
  });
});

describe('validateWorkflow — graph rules', () => {
  it('forward cycle without loop: true', () => {
    const e = errors(withShell([{ from: 't.fail', to: 'w' }]));
    expect(e).toContain('forward_cycle');
    const msg = diags(withShell([{ from: 't.fail', to: 'w' }])).find((d) => d.code === 'forward_cycle')!.message;
    expect(msg).toContain('w');
    expect(msg).toContain('t');
  });

  it('on_exhausted routes count as forward edges for the DAG rule', () => {
    const w = withShell([{ from: 't.fail', to: 'w', loop: true, max_traversals: 1, on_exhausted: 'w' }]);
    expect(errors(w)).toContain('forward_cycle');
  });

  it('unreachable node', () => {
    const w = minimal();
    w.nodes.push({ id: 'orphan', type: 'end', outcome: 'stopped' });
    expect(diags(w).find((d) => d.code === 'unreachable')).toMatchObject({ level: 'error', at: 'orphan' });
  });

  it('node that cannot reach an end', () => {
    // w.error -> s1 -> s2 -(loop)-> s1 : s1/s2 never reach an end.
    const w = wf(
      [start, agent('w'), shell('s1'), shell('s2'), done],
      [
        { from: 'start.out', to: 'w' },
        { from: 'w.done', to: 'done' },
        { from: 'w.error', to: 's1' },
        { from: 's1.ok', to: 's2' },
        { from: 's2.ok', to: 's1', loop: true, max_traversals: 1 },
      ],
    );
    const e = diags(w).filter((d) => d.code === 'no_path_to_end').map((d) => d.at);
    expect(e.sort()).toEqual(['s1', 's2']);
  });

  it('unconnected main port', () => {
    const w = minimal({ verdicts: ['done', 'other'] });
    expect(diags(w).find((d) => d.code === 'unconnected_port')?.message).toContain('w.other');
  });

  it('unconnected optional ports are fine', () => {
    expect(errors(withShell())).toEqual([]);
  });

  it('warns on fan-out that can reach an end without a join', () => {
    const w = wf(
      [start, agent('b1'), agent('b2'), done],
      [
        { from: 'start.out', to: 'b1' },
        { from: 'start.out', to: 'b2' },
        { from: 'b1.done', to: 'done' },
        { from: 'b2.done', to: 'done' },
      ],
    );
    const r = validateWorkflow(w, FORK);
    expect(r.ok).toBe(true);
    expect(warnings(w)).toContain('fanout_without_join');
  });

  it('no fan-out warning when branches meet at a join', () => {
    const w = wf(
      [start, agent('b1'), agent('b2'), { id: 'j', type: 'join' }, done],
      [
        { from: 'start.out', to: 'b1' },
        { from: 'start.out', to: 'b2' },
        { from: 'b1.done', to: 'j' },
        { from: 'b2.done', to: 'j' },
        { from: 'j.out', to: 'done' },
      ],
    );
    expect(diags(w)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// validator: agent nodes
// ---------------------------------------------------------------------------

describe('validateWorkflow — agent definitions', () => {
  it('unknown agent', () => {
    expect(errors(minimal({ agent: 'nobody' }))).toEqual(['unknown_agent']);
    expect(errors(minimal({ agent: { use: 'nobody', effort: 'high' } }))).toEqual(['unknown_agent']);
  });

  it('repoAgents supply definitions; workflow agents take precedence', () => {
    const w = minimal({ agent: 'shared' });
    expect(errors(w)).toEqual(['unknown_agent']);
    const repoAgents: Record<string, AgentDefinition> = { shared: AgentDefinitionSchema.parse({ provider: 'codex' }) };
    expect(errors(w, { ...FORK, repoAgents })).toEqual([]);
    const r = validateWorkflow(minimal(), { ...FORK, repoAgents: { a: AgentDefinitionSchema.parse({ provider: 'agy' }) } });
    expect(r.agents.a!.provider).toBe('claude');
  });

  it('bad effort for provider', () => {
    const bad = (provider: string, effort: string) => ({ ...minimal(), agents: { a: { provider, effort } } });
    expect(errors(bad('claude', 'none'))).toEqual(['bad_effort']); // claude has no "none"
    expect(errors(bad('claude', 'xhigh'))).toEqual([]);
    expect(errors(bad('agy', 'none'))).toEqual([]);
    expect(errors(bad('agy', 'ultra'))).toEqual(['bad_effort']);
    // codex takes effort via profile: warning, not error
    expect(errors(bad('codex', 'high'))).toEqual([]);
    expect(warnings(bad('codex', 'high'))).toContain('effort_ignored');
  });

  it('bad effort introduced by a node override', () => {
    expect(errors(minimal({ agent: { use: 'a', effort: 'none' } }))).toEqual(['bad_effort']);
  });

  it('tools / disallowed_tools on agy or codex are unenforceable', () => {
    const t = (def: Raw) => ({ ...minimal(), agents: { a: def } });
    expect(errors(t({ provider: 'agy', tools: ['Read'] }))).toEqual(['tools_unenforceable']);
    expect(errors(t({ provider: 'codex', disallowed_tools: ['Bash'] }))).toEqual(['tools_unenforceable']);
    expect(errors(t({ provider: 'claude', tools: ['Read', 'Bash'], disallowed_tools: ['Edit'] }))).toEqual([]);
    // codex review: a claude agent without Bash cannot run `rex-wf done`
    expect(errors(t({ provider: 'claude', tools: ['Read'], disallowed_tools: ['Bash'] }))).toEqual(['done_unreachable']);
    // empty lists are not a restriction
    expect(errors(t({ provider: 'agy', tools: [], disallowed_tools: [] }))).toEqual([]);
  });

  it('instructions and instructions_file together', () => {
    const w = { ...minimal(), agents: { a: { provider: 'claude', instructions: 'x', instructions_file: 'y.md' } } };
    expect(errors(w)).toEqual(['instructions_both']);
    // a node override of one source replaces the other
    const w2 = { ...minimal({ agent: { use: 'a', instructions: 'override' } }), agents: { a: { provider: 'claude', instructions_file: 'y.md' } } };
    expect(errors(w2)).toEqual([]);
  });

  it('native agent not found on this machine', () => {
    const w = { ...minimal(), agents: { a: { provider: 'claude', native: 'reviewer' } } };
    const seen: [string, string][] = [];
    const opts: ValidateOptions = { ...FORK, nativeAgentExists: (p, n) => (seen.push([p, n]), false) };
    const d = diags(w, opts).find((x) => x.code === 'native_not_found');
    expect(d?.message).toBe("native agent 'reviewer' not found on this machine");
    expect(seen).toEqual([['claude', 'reviewer']]);
    expect(errors(w, { ...FORK, nativeAgentExists: () => true })).toEqual([]);
    expect(errors(w, FORK)).toEqual([]); // no checker: not checked
  });

  it('warns about auto-mode agents in the shared checkout', () => {
    expect(warnings(minimal({ workspace: 'shared' }))).toContain('shared_auto');
  });
});

describe('validateWorkflow — attach nodes', () => {
  it('launch-only override fields are rejected on attach', () => {
    for (const k of ['model', 'effort', 'mode', 'native'] as const) {
      const val = k === 'mode' ? 'manual' : k === 'effort' ? 'high' : 'x';
      const e = diags(minimal({ target: 'attach', agent: { use: 'a', [k]: val } }));
      const d = e.find((x) => x.code === 'attach_launch_field');
      expect(d?.message, k).toContain(`"${k}"`);
    }
  });

  it('instructions overrides are allowed on attach', () => {
    expect(errors(minimal({ target: 'attach', agent: { use: 'a', instructions: 'be nice' } }))).toEqual([]);
  });

  it('attach with an isolated workspace or a session', () => {
    expect(errors(minimal({ target: 'attach', workspace: 'worktree' }))).toContain('attach_workspace');
    expect(errors(minimal({ target: 'attach', workspace: 'shared' }))).not.toContain('attach_workspace');
    expect(errors(minimal({ target: 'attach', session: 'new' }))).toContain('attach_session');
  });

  it('slot is only valid with target attach', () => {
    expect(errors(minimal({ slot: 'pane' }))).toEqual(['slot_without_attach']);
    expect(errors(minimal({ target: 'attach', slot: 'pane' }))).toEqual([]);
  });

  it('two attach nodes sharing a slot must form a chain', () => {
    const par = wf(
      [start, agent('p1', { target: 'attach', slot: 's' }), agent('p2', { target: 'attach', slot: 's' }), { id: 'j', type: 'join' }, done],
      [
        { from: 'start.out', to: 'p1' },
        { from: 'start.out', to: 'p2' },
        { from: 'p1.done', to: 'j' },
        { from: 'p2.done', to: 'j' },
        { from: 'j.out', to: 'done' },
      ],
    );
    expect(errors(par)).toContain('shared_session_concurrent');
    const seq = wf(
      [start, agent('p1', { target: 'attach', slot: 's' }), agent('p2', { target: 'attach', slot: 's' }), done],
      [{ from: 'start.out', to: 'p1' }, { from: 'p1.done', to: 'p2' }, { from: 'p2.done', to: 'done' }],
    );
    expect(errors(seq)).toEqual([]);
  });
});

describe('validateWorkflow — workspace rules', () => {
  /** start -> up(worktree agent) -> s(agent, extra) -> done */
  const two = (up: Raw, s: Raw) =>
    wf([start, agent('up', up), agent('s', s), done], [{ from: 'start.out', to: 'up' }, { from: 'up.done', to: 's' }, { from: 's.done', to: 'done' }]);

  it('at requires workspace scratch', () => {
    expect(errors(two({}, { at: 'base' }))).toEqual(['at_without_scratch']);
  });

  it('at: base / integration / worktree ancestor are valid', () => {
    expect(errors(two({}, { workspace: 'scratch', at: 'base' }))).toEqual([]);
    expect(errors(two({}, { workspace: 'scratch', at: 'integration' }))).toEqual([]);
    expect(errors(two({ workspace: 'worktree' }, { workspace: 'scratch', at: 'up' }))).toEqual([]);
  });

  it('at: unknown node', () => {
    expect(errors(two({}, { workspace: 'scratch', at: 'ghost' }))).toEqual(['at_unknown']);
  });

  it('at: must be an ancestor (not self, not a descendant)', () => {
    expect(errors(two({}, { workspace: 'scratch', at: 's' }))).toEqual(['at_not_ancestor']);
    expect(errors(two({ workspace: 'scratch', at: 's' }, {}))).toEqual(['at_not_ancestor']);
  });

  it('at: ancestor must be a worktree agent', () => {
    expect(errors(two({ workspace: 'scratch' }, { workspace: 'scratch', at: 'up' }))).toEqual(['at_no_snapshot']);
    expect(errors(two({}, { workspace: 'scratch', at: 'start' }))).toEqual(['at_no_snapshot']);
  });

  it('refresh requires a worktree', () => {
    expect(errors(minimal({ workspace: 'scratch', refresh: 'integration' }))).toEqual(['refresh_without_worktree']);
    expect(errors(minimal({ workspace: 'scratch', refresh: 'none' }))).toEqual([]);
    expect(errors(minimal({ refresh: 'integration' }))).toEqual([]); // default worktree
  });
});

describe('validateWorkflow — session reuse / fork', () => {
  /** start -> up -> s -> done */
  const two = (up: Raw, s: Raw, agents: Raw = AGENTS) => ({
    ...wf([start, agent('up', up), agent('s', s), done], [{ from: 'start.out', to: 'up' }, { from: 'up.done', to: 's' }, { from: 's.done', to: 'done' }]),
    agents,
  });

  it('valid reuse chain', () => {
    expect(errors(two({}, { session: 'reuse:up' }))).toEqual([]);
  });

  it('reuse of a non-agent / unknown node', () => {
    expect(errors(two({}, { session: 'reuse:start' }))).toContain('session_target');
    expect(errors(two({}, { session: 'reuse:ghost' }))).toContain('session_target');
  });

  it('reuse of a descendant or self is not an ancestor', () => {
    expect(errors(two({ session: 'reuse:s' }, {}))).toContain('session_not_ancestor');
    expect(errors(two({}, { session: 'reuse:s' }))).toContain('session_not_ancestor');
  });

  it('reuse target must dominate (be on every path)', () => {
    // start -> {p, q}; p -> r; q -> r; r reuses p: p is not on the q path.
    const w = wf(
      [start, agent('p'), agent('q'), agent('r', { session: 'reuse:p' }), done],
      [
        { from: 'start.out', to: 'p' },
        { from: 'start.out', to: 'q' },
        { from: 'p.done', to: 'r' },
        { from: 'q.done', to: 'r' },
        { from: 'r.done', to: 'done' },
      ],
    );
    expect(errors(w)).toContain('session_not_ancestor');
  });

  it('reuse needs the same provider and launch settings', () => {
    expect(errors(two({}, { session: 'reuse:up', agent: 'g' }))).toContain('session_provider');
    expect(errors(two({}, { session: 'reuse:up', agent: 'a_hi' }))).toEqual(['reuse_launch_mismatch']);
    expect(errors(two({}, { session: 'reuse:up', agent: { use: 'a', model: 'opus' } }))).toEqual(['reuse_launch_mismatch']);
    // instructions are not part of the launch signature
    expect(errors(two({}, { session: 'reuse:up', agent: { use: 'a', instructions: 'hi' } }))).toEqual([]);
  });

  it('reuse needs the same workspace kind', () => {
    expect(errors(two({}, { session: 'reuse:up', workspace: 'scratch' }))).toEqual(['reuse_workspace']);
  });

  it('reuse of an attach node is rejected', () => {
    expect(errors(two({ target: 'attach' }, { session: 'reuse:up' }))).toContain('session_target_attach');
  });

  it('two reusers of the same root running concurrently', () => {
    const w = wf(
      [start, agent('root'), agent('r1', { session: 'reuse:root' }), agent('r2', { session: 'reuse:root' }), { id: 'j', type: 'join' }, done],
      [
        { from: 'start.out', to: 'root' },
        { from: 'root.done', to: 'r1' },
        { from: 'root.done', to: 'r2' },
        { from: 'r1.done', to: 'j' },
        { from: 'r2.done', to: 'j' },
        { from: 'j.out', to: 'done' },
      ],
    );
    expect(errors(w)).toEqual(['shared_session_concurrent']);
  });

  it('fork on claude and codex is accepted when enabled', () => {
    expect(errors(two({}, { session: 'fork:up' }))).toEqual([]);
    expect(errors(two({ agent: 'x' }, { session: 'fork:up', agent: 'x' }))).toEqual([]);
    expect(errors(two({}, { session: 'fork:up', workspace: 'scratch' }))).toEqual([]);
  });

  it('fork on agy is rejected with forkProviders [claude, codex]', () => {
    expect(errors(two({ agent: 'g' }, { session: 'fork:up', agent: 'g' }))).toEqual(['fork_unsupported']);
  });

  it('fork is rejected when no provider is fork-enabled (default options)', () => {
    expect(errors(two({}, { session: 'fork:up' }), {})).toEqual(['fork_unsupported']);
  });

  it('fork must not change native or pass --system-prompt flags', () => {
    expect(errors(two({}, { session: 'fork:up', agent: { use: 'a', native: 'other' } }))).toEqual(['fork_native']);
    const agents = { ...AGENTS, sp: { provider: 'claude', extra_args: ['--append-system-prompt-file', 'x.md'] } };
    expect(errors(two({}, { session: 'fork:up', agent: 'sp' }, agents))).toEqual(['fork_system_prompt']);
    const agents2 = { ...AGENTS, sp: { provider: 'claude', extra_args: ['--system-prompt', 'x'] } };
    expect(errors(two({}, { session: 'fork:up', agent: 'sp' }, agents2))).toEqual(['fork_system_prompt']);
  });

  it('fork needs its own worktree or scratch checkout', () => {
    expect(errors(two({}, { session: 'fork:up', workspace: 'integration' }))).toEqual(['fork_workspace']);
    expect(errors(two({}, { session: 'fork:up', workspace: 'shared' }))).toContain('fork_workspace');
  });

  it('fork across providers is rejected', () => {
    expect(errors(two({ agent: 'x' }, { session: 'fork:up' }))).toContain('session_provider');
  });
});

describe('validateWorkflow — verdicts & data', () => {
  it('reserved "error" verdict', () => {
    const w = wf([start, agent('w', { verdicts: ['error'] }), done], [{ from: 'start.out', to: 'w' }, { from: 'w.error', to: 'done' }]);
    expect(errors(w)).toContain('reserved_verdict');
  });

  it('requires_data must be declared in data_schema (when one exists)', () => {
    const v = { pass: { requires_data: ['winner'] } };
    const w = (ds?: Raw) =>
      wf([start, agent('w', { verdicts: v, ...(ds ? { data_schema: ds } : {}) }), done], [{ from: 'start.out', to: 'w' }, { from: 'w.pass', to: 'done' }]);
    expect(errors(w({ other: { type: 'string' } }))).toEqual(['requires_data_unknown']);
    expect(errors(w({ winner: { type: 'string' } }))).toEqual([]);
    expect(errors(w())).toEqual([]);
  });

  it('data_schema node_ref naming an unknown node', () => {
    expect(errors(minimal({ data_schema: { pick: { type: 'node_ref', of: ['ghost'] } } }))).toEqual(['data_ref_unknown']);
    expect(errors(minimal({ data_schema: { pick: { type: 'node_ref', of: ['w', 'start'] } } }))).toEqual([]);
  });

  it('verdict ids must match the port grammar', () => {
    expect(errors(minimal({ verdicts: ['Bad'] }))).toContain('schema');
    expect(errors(minimal({ verdicts: [] }))).toContain('schema');
  });
});

// ---------------------------------------------------------------------------
// validator: joins
// ---------------------------------------------------------------------------

describe('validateWorkflow — dispatched joins', () => {
  const lead = agent('lead', { verdicts: { to_a: {}, to_b: {}, finish: { exclusive: true } } });
  const baseEdges = [
    { from: 'start.out', to: 'lead' },
    { from: 'lead.to_a', to: 'ha' },
    { from: 'lead.to_b', to: 'hb' },
    { from: 'lead.finish', to: 'done' },
    { from: 'ha.done', to: 'j' },
    { from: 'hb.done', to: 'j' },
    { from: 'j.out', to: 'lead', loop: true, max_traversals: 3 },
  ];
  const disp = (extraNodes: Raw[] = [], extraEdges: Raw[] = [], join: Raw = { mode: 'dispatched', dispatcher: 'lead' }, edges = baseEdges) =>
    wf([start, lead, agent('ha'), agent('hb'), { id: 'j', type: 'join', ...join }, done, ...extraNodes], [...edges, ...extraEdges]);

  it('valid dispatched join', () => {
    expect(errors(disp())).toEqual([]);
  });

  it('dispatched requires a dispatcher', () => {
    expect(errors(disp([], [], { mode: 'dispatched' }))).toEqual(['dispatched_needs_dispatcher']);
  });

  it('dispatcher is only valid with mode dispatched', () => {
    expect(errors(disp([], [], { dispatcher: 'lead' }))).toEqual(['dispatcher_without_mode']);
  });

  it('unknown dispatcher', () => {
    expect(errors(disp([], [], { mode: 'dispatched', dispatcher: 'ghost' }))).toEqual(['dispatcher_unknown']);
  });

  it('rule 1: join input not reachable from dispatcher (and uncovered)', () => {
    const e = errors(disp([agent('other')], [{ from: 'start.out', to: 'other' }, { from: 'other.done', to: 'j' }]));
    expect(e).toContain('dispatch_rule1');
    expect(e).toContain('dispatch_uncovered');
  });

  it('rule 2: branches must be disjoint', () => {
    const e = errors(disp([], [{ from: 'lead.to_b', to: 'ha' }]));
    expect(e).toContain('dispatch_rule2');
  });

  it('rule 3: forward edge entering a branch from outside', () => {
    // pre is not dispatched by lead but feeds ha.
    const e = errors(disp([agent('pre')], [{ from: 'start.out', to: 'pre' }, { from: 'pre.done', to: 'ha' }]));
    expect(e).toEqual(['dispatch_rule3']);
  });

  it('rule 4: branch returning to the dispatcher without the join', () => {
    const e = errors(disp([], [{ from: 'ha.error', to: 'lead', loop: true, max_traversals: 1 }]));
    expect(e).toEqual(['dispatch_rule4']);
  });
});

// ---------------------------------------------------------------------------
// validator: gates & land
// ---------------------------------------------------------------------------

describe('validateWorkflow — gates & landing', () => {
  /** start -> w -> gate -> {land -> done | stop} */
  const gated = (gate: Raw = {}, land: Raw = {}, choices?: Raw[]) => {
    const g: Raw = { id: 'gate', type: 'gate', ...gate };
    if (choices) g.choices = choices;
    return wf(
      [start, agent('w'), g, shell('land', { role: 'land', ...land }), done, { id: 'stop', type: 'end', outcome: 'stopped' }],
      [
        { from: 'start.out', to: 'w' },
        { from: 'w.done', to: 'gate' },
        { from: 'gate.approved', to: 'land' },
        { from: 'gate.rejected', to: 'stop' },
        { from: 'land.ok', to: 'done' },
      ],
    );
  };

  it('valid default gate + land', () => {
    expect(errors(gated())).toEqual([]);
  });

  it('duplicate gate choice ids', () => {
    const c = [
      { id: 'approved', label: 'A' },
      { id: 'approved', label: 'A again' },
      { id: 'rejected', label: 'R' },
    ];
    expect(errors(gated({}, {}, c))).toContain('duplicate_choice');
  });

  it('duplicate gate choice keys', () => {
    const c = [
      { id: 'approved', label: 'A', key: 'y' },
      { id: 'rejected', label: 'R', key: 'y' },
    ];
    expect(errors(gated({}, {}, c))).toEqual(['duplicate_choice_key']);
  });

  it('gate show naming an unknown node', () => {
    expect(errors(gated({ show: ['integration_diff', { node: 'ghost' }] }))).toEqual(['show_unknown_node']);
    expect(errors(gated({ show: ['integration_diff', { node: 'w', artifact: 'diff' }] }))).toEqual([]);
  });

  it('land shell must run in the repo checkout', () => {
    expect(errors(gated({}, { cwd: 'integration' }))).toEqual(['land_cwd']);
  });

  it('land shell reachable without passing a gate', () => {
    const w = wf(
      [start, agent('w'), shell('land', { role: 'land' }), done],
      [{ from: 'start.out', to: 'w' }, { from: 'w.done', to: 'land' }, { from: 'land.ok', to: 'done' }],
    );
    expect(errors(w)).toEqual(['land_without_gate']);
  });

  it('land behind a gate on one path but not another', () => {
    const w = gated();
    w.edges.push({ from: 'w.error', to: 'land' });
    expect(errors(w)).toEqual(['land_without_gate']);
  });
});

// ---------------------------------------------------------------------------
// validator: templates
// ---------------------------------------------------------------------------

describe('validateWorkflow — templates', () => {
  it('unknown template variable', () => {
    const d = diags(minimal({ prompt: 'Do {{run.nope}}' })).find((x) => x.code === 'template_unknown');
    expect(d).toMatchObject({ level: 'error', at: 'w.prompt' });
  });

  it('undeclared param', () => {
    expect(errors(minimal({ prompt: '{{params.test_cmd}}' }))).toEqual(['template_param']);
    expect(errors({ ...minimal({ prompt: '{{params.test_cmd}}' }), params: { test_cmd: 'true' } })).toEqual([]);
  });

  // BUG (src/schema/validate.ts:429): `ref.key in wf.params` sees Object.prototype members, so
  // {{params.constructor}} passes validation; the engine (src/engine/render.ts `meta.params[key]`) would then
  // render the inherited function's source text into the prompt.
  it('params named like an Object.prototype member are still undeclared', () => {
    expect(errors(minimal({ prompt: '{{params.constructor}}' }))).toEqual(['template_param']);
  });

  // BUG (src/schema/validate.ts:304): same `in` check for requires_data against data_schema.
  it('requires_data named like an Object.prototype member must be declared in data_schema', () => {
    const w = wf(
      [start, agent('w', { verdicts: { pass: { requires_data: ['constructor'] } }, data_schema: { x: { type: 'string' } } }), done],
      [{ from: 'start.out', to: 'w' }, { from: 'w.pass', to: 'done' }],
    );
    expect(errors(w)).toEqual(['requires_data_unknown']);
  });

  it('unknown node in nodes.<id>', () => {
    expect(errors(minimal({ prompt: '{{nodes.ghost.path}}' }))).toEqual(['template_node']);
    expect(errors(minimal({ prompt: '{{nodes.ghost.data.x}}' }))).toEqual(['template_node']);
  });

  it('nodes.<id> must be able to reach the current node', () => {
    const w = wf(
      [start, agent('p', { prompt: 'see {{nodes.q.path}}' }), agent('q'), { id: 'j', type: 'join' }, done],
      [
        { from: 'start.out', to: 'p' },
        { from: 'start.out', to: 'q' },
        { from: 'p.done', to: 'j' },
        { from: 'q.done', to: 'j' },
        { from: 'j.out', to: 'done' },
      ],
    );
    expect(errors(w)).toEqual(['template_unreachable']);
  });

  it('checks shell cmd, report template, reentry_prompt and gate confirm_label', () => {
    const w = wf(
      [
        start,
        agent('w', { reentry_prompt: '{{bogus}}' }),
        shell('t', { cmd: '{{params.missing}}' }),
        { id: 'r', type: 'report', template: '{{nodes.ghost.path}}' },
        { id: 'g', type: 'gate', confirm_label: '{{run.whatever}}' },
        done,
        { id: 'stop', type: 'end', outcome: 'stopped' },
      ],
      [
        { from: 'start.out', to: 'w' },
        { from: 'w.done', to: 't' },
        { from: 't.ok', to: 'g' },
        { from: 'g.approved', to: 'r' },
        { from: 'g.rejected', to: 'stop' },
        { from: 'r.out', to: 'done' },
      ],
    );
    const at = diags(w).filter((d) => d.level === 'error').map((d) => `${d.code}@${d.at}`);
    expect(at.sort()).toEqual(['template_node@r.template', 'template_param@t.cmd', 'template_unknown@g.confirm_label', 'template_unknown@w.reentry_prompt']);
  });

  it('warns about ref/branch of non-worktree nodes and missing data keys', () => {
    const w = wf(
      [start, agent('up', { workspace: 'scratch', data_schema: { k: { type: 'string' } } }), agent('w', { prompt: '{{nodes.up.ref}} {{nodes.up.data.nope}} {{nodes.up.log}}' }), done],
      [{ from: 'start.out', to: 'up' }, { from: 'up.done', to: 'w' }, { from: 'w.done', to: 'done' }],
    );
    const r = validateWorkflow(w, FORK);
    expect(r.ok).toBe(true);
    expect(warnings(w).sort()).toEqual(['template_data_key', 'template_log', 'template_no_snapshot']);
  });
});

describe('parseWorkflowOrThrow / formatDiagnostic', () => {
  it('throws listing every error', () => {
    const w = minimal({ agent: 'nobody' });
    expect(() => parseWorkflowOrThrow(w, FORK)).toThrow(/invalid workflow:\nerror: \[w\] agent "nobody".*\(unknown_agent\)/);
  });

  it('returns warnings separately on success', () => {
    const r = parseWorkflowOrThrow(minimal({ workspace: 'shared' }), FORK);
    expect(r.workflow.name).toBe('t');
    expect(r.warnings.map((d) => d.code)).toEqual(['shared_auto']);
  });

  it('formats with and without location', () => {
    expect(formatDiagnostic({ level: 'error', code: 'c', message: 'm', at: 'n' })).toBe('error: [n] m (c)');
    expect(formatDiagnostic({ level: 'warning', code: 'c', message: 'm' })).toBe('warning: m (c)');
  });
});

// ---------------------------------------------------------------------------
// io: tickets & done requests
// ---------------------------------------------------------------------------

describe('tickets', () => {
  it('format/parse round trip', () => {
    const t = { runId: 'r7-abc', nodeId: 'judge_1', iter: 12 };
    expect(formatTicket(t)).toBe('r7-abc:judge_1:12');
    expect(parseTicket(formatTicket(t))).toEqual(t);
  });

  it('trims surrounding whitespace', () => {
    expect(parseTicket('  abc:n:1\n')).toEqual({ runId: 'abc', nodeId: 'n', iter: 1 });
  });

  it('accepts run ids of length 3..41', () => {
    expect(parseTicket(`${'a'.repeat(3)}:n:1`)).not.toBeNull();
    expect(parseTicket(`${'a'.repeat(41)}:n:1`)).not.toBeNull();
    expect(parseTicket(`${'a'.repeat(42)}:n:1`)).toBeNull();
    expect(parseTicket('ab:n:1')).toBeNull();
  });

  it.each([
    ['', 'empty'],
    ['abc:n', 'missing iter'],
    ['abc:n:0', 'iter 0'],
    ['abc:n:01', 'leading zero'],
    ['abc:n:-1', 'negative iter'],
    ['abc:n:1.5', 'fractional iter'],
    ['ABC:n:1', 'uppercase run id'],
    ['-abc:n:1', 'run id starting with dash'],
    ['abc:N:1', 'uppercase node'],
    ['abc:1n:1', 'node starting with digit'],
    [`abc:${'n'.repeat(33)}:1`, 'node id too long'],
    ['abc:n:1:extra', 'extra segment'],
    ['abc:n:1 x', 'trailing garbage'],
  ])('rejects %j (%s)', (s) => {
    expect(parseTicket(s)).toBeNull();
  });
});

function input(over: Partial<Record<keyof InputJson, unknown>> = {}): InputJson {
  return InputJsonSchema.parse({
    ticket: 'run-1:judge:1',
    run_id: 'run-1',
    node_id: 'judge',
    iter: 1,
    generation: 0,
    verdicts: { done: {} },
    created_at: '2026-01-01T00:00:00Z',
    ...over,
  });
}
const NODE_IDS = ['start', 'coder_1', 'coder_2', 'judge'];
const none = () => false;
const all = () => true;

describe('checkDoneRequest', () => {
  it('single verdict is auto-filled when omitted', () => {
    expect(checkDoneRequest(input(), { verdicts: [], data: {} }, none, NODE_IDS)).toEqual([]);
  });

  it('multiple verdicts: a --verdict is required', () => {
    const i = input({ verdicts: { pass: {}, fail: {} } });
    const p = checkDoneRequest(i, { verdicts: [], data: {} }, none, NODE_IDS);
    expect(p).toHaveLength(1);
    expect(p[0]).toMatch(/--verdict is required.*pass, fail/);
  });

  it('unknown verdict', () => {
    const p = checkDoneRequest(input(), { verdicts: ['nope'], data: {} }, none, NODE_IDS);
    expect(p).toEqual(['unknown verdict "nope" (allowed: done)']);
  });

  it('exclusive verdicts cannot be combined', () => {
    const i = input({ verdicts: { a: {}, b: {}, finish: { exclusive: true } } });
    expect(checkDoneRequest(i, { verdicts: ['a', 'b'], data: {} }, none, NODE_IDS)).toEqual([]);
    const p = checkDoneRequest(i, { verdicts: ['a', 'finish'], data: {} }, none, NODE_IDS);
    expect(p).toHaveLength(1);
    expect(p[0]).toContain('"finish" is exclusive');
    expect(checkDoneRequest(i, { verdicts: ['finish'], data: {} }, none, NODE_IDS)).toEqual([]);
  });

  it('duplicate verdicts are deduplicated (exclusive verdict given twice is fine)', () => {
    const i = input({ verdicts: { finish: { exclusive: true }, other: {} } });
    expect(checkDoneRequest(i, { verdicts: ['finish', 'finish'], data: {} }, none, NODE_IDS)).toEqual([]);
  });

  it('requires_data', () => {
    const i = input({ verdicts: { pass: { requires_data: ['winner'] } }, data_schema: { winner: { type: 'string' } } });
    expect(checkDoneRequest(i, { verdicts: ['pass'], data: {} }, none, NODE_IDS)).toEqual(['verdict "pass" requires --data winner=...']);
    expect(checkDoneRequest(i, { verdicts: ['pass'], data: { winner: 'x' } }, none, NODE_IDS)).toEqual([]);
    // requires_data also applies to an auto-filled single verdict
    expect(checkDoneRequest(i, { verdicts: [], data: {} }, none, NODE_IDS)).toEqual(['verdict "pass" requires --data winner=...']);
  });

  it('requires_files: node-level and per-verdict, checked through existsInIter', () => {
    const i = input({ verdicts: { to_h: { requires_files: ['tasks/h.md'] }, other: {} }, requires_files: ['plan.md'] });
    const asked: string[] = [];
    const exists = (f: string) => (asked.push(f), f === 'plan.md');
    const p = checkDoneRequest(i, { verdicts: ['to_h'], data: {} }, exists, NODE_IDS);
    expect(p).toEqual(['required file missing: tasks/h.md']);
    expect(asked.sort()).toEqual(['plan.md', 'tasks/h.md']);
    // a verdict that doesn't require the file
    expect(checkDoneRequest(i, { verdicts: ['other'], data: {} }, exists, NODE_IDS)).toEqual([]);
    expect(checkDoneRequest(i, { verdicts: ['to_h'], data: {} }, all, NODE_IDS)).toEqual([]);
  });

  it('node_ref data validated against "of"', () => {
    const i = input({ data_schema: { winner: { type: 'node_ref', of: ['coder_1', 'coder_2'] } } });
    expect(checkDoneRequest(i, { verdicts: [], data: { winner: 'coder_2' } }, none, NODE_IDS)).toEqual([]);
    const p = checkDoneRequest(i, { verdicts: [], data: { winner: 'judge' } }, none, NODE_IDS);
    expect(p).toEqual(['data winner="judge" must name one of: coder_1, coder_2']);
  });

  it('node_ref without "of" is validated against all node ids', () => {
    const i = input({ data_schema: { winner: { type: 'node_ref' } } });
    expect(checkDoneRequest(i, { verdicts: [], data: { winner: 'judge' } }, none, NODE_IDS)).toEqual([]);
    expect(checkDoneRequest(i, { verdicts: [], data: { winner: 'ghost' } }, none, NODE_IDS)).toHaveLength(1);
  });

  it('string data with an enum', () => {
    const i = input({ data_schema: { level: { type: 'string', of: ['low', 'high'] } } });
    expect(checkDoneRequest(i, { verdicts: [], data: { level: 'low' } }, none, NODE_IDS)).toEqual([]);
    expect(checkDoneRequest(i, { verdicts: [], data: { level: 'mid' } }, none, NODE_IDS)).toEqual(['data level="mid" must be one of: low, high']);
    const free = input({ data_schema: { note: { type: 'string' } } });
    expect(checkDoneRequest(free, { verdicts: [], data: { note: 'anything' } }, none, NODE_IDS)).toEqual([]);
  });

  it('unknown data keys are rejected only when a data_schema exists', () => {
    expect(checkDoneRequest(input(), { verdicts: [], data: { free: 'x' } }, none, NODE_IDS)).toEqual([]);
    const i = input({ data_schema: { winner: { type: 'string' } } });
    const p = checkDoneRequest(i, { verdicts: [], data: { free: 'x' } }, none, NODE_IDS);
    expect(p).toEqual(['unknown data key "free" (declared: winner)']);
  });

  // BUG (src/schema/io.ts:120-122): `input.verdicts[v]` resolves inherited Object.prototype members, so an
  // unknown verdict named like one ("toString") yields a function as `spec` and `spec.requires_data` is not
  // iterable: checkDoneRequest throws a TypeError instead of reporting `unknown verdict "toString"`.
  it('unknown verdict named like an Object.prototype member is reported, not thrown', () => {
    const p = checkDoneRequest(input(), { verdicts: ['toString'], data: {} }, none, NODE_IDS);
    expect(p).toEqual(['unknown verdict "toString" (allowed: done)']);
  });

  // BUG (src/schema/io.ts:106): `input.data_schema[k]` resolves inherited members, so `--data constructor=x`
  // passes against a declared data_schema instead of being reported as an unknown key.
  it('data key named like an Object.prototype member is unknown when a data_schema exists', () => {
    const i = input({ data_schema: { winner: { type: 'string' } } });
    const p = checkDoneRequest(i, { verdicts: [], data: { constructor: 'x' } }, none, NODE_IDS);
    expect(p).toEqual(['unknown data key "constructor" (declared: winner)']);
  });

  // BUG (src/schema/io.ts:122): `k in req.data` sees inherited members, so requires_data ["constructor"]
  // is satisfied by an empty --data set.
  it('requires_data is not satisfied by inherited Object.prototype members', () => {
    const i = input({ verdicts: { done: { requires_data: ['constructor'] } } });
    const p = checkDoneRequest(i, { verdicts: [], data: {} }, none, NODE_IDS);
    expect(p).toEqual(['verdict "done" requires --data constructor=...']);
  });

  it('reports several problems at once', () => {
    const i = input({ verdicts: { pass: { requires_data: ['w'], requires_files: ['x.md'] } }, data_schema: { w: { type: 'string', of: ['a'] } } });
    const p = checkDoneRequest(i, { verdicts: ['pass', 'nope'], data: { z: '1' } }, none, NODE_IDS);
    expect(p).toHaveLength(4);
  });
});

describe('effectiveVerdicts', () => {
  it('fills the only allowed verdict when none requested', () => {
    expect(effectiveVerdicts(input(), [])).toEqual(['done']);
  });
  it('does not fill when several verdicts are allowed', () => {
    expect(effectiveVerdicts(input({ verdicts: { a: {}, b: {} } }), [])).toEqual([]);
  });
  it('keeps requested verdicts, deduplicated, in order', () => {
    expect(effectiveVerdicts(input({ verdicts: { a: {}, b: {} } }), ['b', 'a', 'b'])).toEqual(['b', 'a']);
  });
});

// ---------------------------------------------------------------------------
// template
// ---------------------------------------------------------------------------

describe('template parsing & rendering', () => {
  it('parseRef recognises every variable family', () => {
    const ok = (p: string): TemplateRef => {
      const r = parseRef(p);
      if (!r.ok) throw new Error(r.error);
      return r.ref;
    };
    expect(ok('run.input')).toEqual({ kind: 'run', field: 'input' });
    expect(ok('params.x')).toEqual({ kind: 'param', key: 'x' });
    expect(ok('node.id')).toEqual({ kind: 'node_id' });
    expect(ok('iter')).toEqual({ kind: 'iter' });
    expect(ok('arrivals')).toEqual({ kind: 'arrivals' });
    expect(ok('feedback')).toEqual({ kind: 'feedback' });
    expect(ok('nodes.w.branch')).toEqual({ kind: 'nodes', node: 'w', field: 'branch' });
    expect(ok('nodes.w.data.k')).toEqual({ kind: 'nodes_data', node: 'w', key: 'k' });
  });

  it.each(['run.nope', 'run', 'params', 'params.a.b', 'node.label', 'iter.x', 'nodes.w', 'nodes.w.bogus', 'nodes.w.data', 'nodes..path', 'foo', ''])(
    'parseRef rejects %j',
    (p) => {
      expect(parseRef(p).ok).toBe(false);
    },
  );

  it('parseTemplate reports positions and tolerates inner whitespace', () => {
    const tpl = 'a {{ run.id }} b {{nope}}';
    const refs = parseTemplate(tpl);
    expect(refs).toHaveLength(2);
    expect(refs[0]).toMatchObject({ raw: 'run.id', ok: true, start: 2, end: 14 });
    expect(tpl.slice(refs[0]!.start, refs[0]!.end)).toBe('{{ run.id }}');
    expect(refs[1]).toMatchObject({ raw: 'nope', ok: false });
  });

  it('renders resolved values', () => {
    const out = renderTemplate('id={{run.id}} it={{ iter }} p={{params.k}}', (r) =>
      r.kind === 'run' ? 'R1' : r.kind === 'iter' ? '3' : r.kind === 'param' ? `P:${r.key}` : undefined,
    );
    expect(out).toBe('id=R1 it=3 p=P:k');
  });

  it('missing values (undefined, null, empty) render as (none)', () => {
    expect(NONE).toBe('(none)');
    expect(renderTemplate('{{feedback}}|{{arrivals}}|{{nodes.x.path}}', (r) => (r.kind === 'feedback' ? undefined : r.kind === 'arrivals' ? null : ''))).toBe(
      '(none)|(none)|(none)',
    );
  });

  it('unknown refs are left verbatim (including whitespace)', () => {
    const tpl = 'keep {{ foo.bar }} and {{run.nope}} and {{nodes.w}}';
    expect(renderTemplate(tpl, () => 'X')).toBe(tpl);
  });

  it('does not re-expand substituted values', () => {
    expect(renderTemplate('{{run.input}}', () => '{{run.id}}')).toBe('{{run.id}}');
  });
});

// ---------------------------------------------------------------------------
// agents
// ---------------------------------------------------------------------------

describe('resolveAgent', () => {
  const defs: Record<string, AgentDefinition> = {
    coder: AgentDefinitionSchema.parse({ provider: 'claude', model: 'sonnet', effort: 'high', instructions_file: 'coder.md', tools: ['Read'] }),
    writer: AgentDefinitionSchema.parse({ provider: 'agy', instructions: 'inline' }),
  };

  it('a string ref returns the definition as-is; unknown names give undefined', () => {
    expect(resolveAgent('coder', defs)).toBe(defs.coder);
    expect(resolveAgent('ghost', defs)).toBeUndefined();
    expect(resolveAgent({ use: 'ghost', model: 'x' }, defs)).toBeUndefined();
  });

  it('scalar overrides replace; other fields are kept; base not mutated', () => {
    const r = resolveAgent({ use: 'coder', effort: 'max', model: 'opus', mode: 'manual' }, defs)!;
    expect(r).toMatchObject({ provider: 'claude', model: 'opus', effort: 'max', mode: 'manual', instructions_file: 'coder.md', tools: ['Read'] });
    expect(defs.coder).toMatchObject({ model: 'sonnet', effort: 'high', mode: 'auto' });
  });

  it('instructions override replaces instructions_file', () => {
    const r = resolveAgent({ use: 'coder', instructions: 'be brief' }, defs)!;
    expect(r.instructions).toBe('be brief');
    expect(r.instructions_file).toBeUndefined();
    expect('instructions_file' in r).toBe(false);
    expect(defs.coder!.instructions_file).toBe('coder.md');
  });

  it('instructions_file override replaces instructions', () => {
    const r = resolveAgent({ use: 'writer', instructions_file: 'w.md' }, defs)!;
    expect(r.instructions_file).toBe('w.md');
    expect(r.instructions).toBeUndefined();
    expect(defs.writer!.instructions).toBe('inline');
  });

  it('override without instructions keeps the base instructions source', () => {
    expect(resolveAgent({ use: 'writer', effort: 'low' }, defs)!.instructions).toBe('inline');
  });

  it('launchSignature covers launch settings and restrictions, not instructions', () => {
    const base = defs.coder!;
    expect(launchSignature({ ...base, instructions: 'x' })).toBe(launchSignature(base));
    expect(launchSignature({ ...base, tools: [] })).not.toBe(launchSignature(base)); // codex review: tools are enforced at launch
    expect(launchSignature({ ...base, effort: 'low' })).not.toBe(launchSignature(base));
    expect(launchSignature({ ...base, native: 'n' })).not.toBe(launchSignature(base));
    expect(launchSignature({ ...base, mode: 'manual' })).not.toBe(launchSignature(base));
  });
});

// ---------------------------------------------------------------------------
// graph
// ---------------------------------------------------------------------------

describe('Graph', () => {
  /**
   * start -> a ; a.done -> b, c ; b,c -> j ; j -> t(shell)
   * t.ok -> g(gate) ; g.approved -> land -> done ; g.rejected -> a (loop)
   * t.fail -> a (loop, on_exhausted: stop)
   */
  const raw = wf(
    [
      start,
      agent('a'),
      agent('b'),
      agent('c'),
      { id: 'j', type: 'join' },
      shell('t'),
      { id: 'g', type: 'gate' },
      shell('land', { role: 'land' }),
      done,
      { id: 'stop', type: 'end', outcome: 'stopped' },
    ],
    [
      { from: 'start.out', to: 'a' },
      { from: 'a.done', to: 'b' },
      { from: 'a.done', to: 'c' },
      { from: 'b.done', to: 'j' },
      { from: 'c.done', to: 'j' },
      { from: 'j.out', to: 't' },
      { from: 't.ok', to: 'g' },
      { from: 't.fail', to: 'a', loop: true, max_traversals: 2, on_exhausted: 'stop' },
      { from: 'g.approved', to: 'land' },
      { from: 'g.rejected', to: 'a', loop: true, max_traversals: 1 },
      { from: 'land.ok', to: 'done' },
    ],
  );
  const parsed = WorkflowSchema.parse(raw);
  const g = new Graph(parsed);

  it('the sample graph is itself valid', () => {
    expect(errors(raw)).toEqual([]);
  });

  it('indexes edges by port', () => {
    expect(g.outEdges('a').map((e) => e.to).sort()).toEqual(['b', 'c']);
    expect(g.outEdges('t', 'fail')).toHaveLength(1);
    expect(g.outEdges('t', 'fail')[0]).toMatchObject({ id: 't.fail->a', loop: true, maxTraversals: 2, onExhausted: 'stop' });
    expect(g.inEdges('a').map((e) => e.id).sort()).toEqual(['g.rejected->a', 'start.out->a', 't.fail->a']);
    expect(g.start?.id).toBe('start');
    expect(() => g.node('ghost')).toThrow(/unknown node/);
  });

  it('forwardTopo: every node once, respecting forward edges (incl. exhaust routes)', () => {
    const { order, cyclic } = g.forwardTopo();
    expect(cyclic).toEqual([]);
    expect([...order].sort()).toEqual([...g.nodes.keys()].sort());
    const pos = (id: string) => order.indexOf(id);
    for (const [u, vs] of g.forwardSucc) for (const v of vs) expect(pos(u), `${u}->${v}`).toBeLessThan(pos(v));
    expect(pos('t')).toBeLessThan(pos('stop')); // exhaust route t -> stop is forward
    expect(pos('a')).toBeLessThan(pos('t')); // loop edge t -> a is not
  });

  it('forwardTopo reports cycle members', () => {
    const cyc = WorkflowSchema.parse(withShell([{ from: 't.fail', to: 'w' }]));
    const { cyclic } = new Graph(cyc).forwardTopo();
    expect(cyclic.sort()).toEqual(['done', 't', 'w']);
  });

  it('ranks: longest path from start', () => {
    const r = g.ranks();
    expect(r.get('start')).toBe(0);
    expect(r.get('a')).toBe(1);
    expect(r.get('b')).toBe(2);
    expect(r.get('j')).toBe(3);
    expect(r.get('done')).toBe(7);
  });

  it('invalidationSet follows forward edges only (plus exhaust routes)', () => {
    expect([...g.invalidationSet('a')].sort()).toEqual(['a', 'b', 'c', 'done', 'g', 'j', 'land', 'stop', 't']);
    expect([...g.invalidationSet('b')].sort()).toEqual(['b', 'done', 'g', 'j', 'land', 'stop', 't']);
    expect(g.invalidationSet('t').has('a')).toBe(false);
    expect(g.invalidationSet('t').has('stop')).toBe(true);
    expect([...g.invalidationSet('done')]).toEqual(['done']);
  });

  it('dominators', () => {
    const dom = g.dominators();
    const d = (id: string) => [...dom.get(id)!].sort();
    expect(d('start')).toEqual(['start']);
    expect(d('a')).toEqual(['a', 'start']); // back edges into a don't add dominators
    expect(d('b')).toEqual(['a', 'b', 'start']);
    expect(d('j')).toEqual(['a', 'j', 'start']); // neither b nor c dominates the join
    expect(d('land')).toEqual(['a', 'g', 'j', 'land', 'start', 't']);
    expect(d('stop')).toEqual(['a', 'j', 'start', 'stop', 't']);
  });

  it('landingChoices: choices that reach a land shell without another gate', () => {
    expect(g.landingChoices(g.node('g') as GateNode)).toEqual(['approved']);
  });

  it('landingChoices stops at a second gate', () => {
    const w = WorkflowSchema.parse(
      wf(
        [start, { id: 'g1', type: 'gate' }, { id: 'g2', type: 'gate' }, shell('land', { role: 'land' }), done, { id: 'stop', type: 'end', outcome: 'stopped' }],
        [
          { from: 'start.out', to: 'g1' },
          { from: 'g1.approved', to: 'g2' },
          { from: 'g1.rejected', to: 'stop' },
          { from: 'g2.approved', to: 'land' },
          { from: 'g2.rejected', to: 'stop' },
          { from: 'land.ok', to: 'done' },
        ],
      ),
    );
    const gg = new Graph(w);
    expect(gg.landingChoices(gg.node('g1') as GateNode)).toEqual([]);
    expect(gg.landingChoices(gg.node('g2') as GateNode)).toEqual(['approved']);
  });

  it('dispatchBranches groups nodes per dispatcher port', () => {
    const w = WorkflowSchema.parse(
      wf(
        [start, agent('lead', { verdicts: { to_a: {}, to_b: {}, finish: { exclusive: true } } }), agent('ha'), agent('hb'), shell('hb2'), { id: 'j', type: 'join', mode: 'dispatched', dispatcher: 'lead' }, done],
        [
          { from: 'start.out', to: 'lead' },
          { from: 'lead.to_a', to: 'ha' },
          { from: 'lead.to_b', to: 'hb' },
          { from: 'hb.done', to: 'hb2' },
          { from: 'lead.finish', to: 'done' },
          { from: 'ha.done', to: 'j' },
          { from: 'hb2.ok', to: 'j' },
          { from: 'j.out', to: 'lead', loop: true, max_traversals: 3 },
        ],
      ),
    );
    const b = new Graph(w).dispatchBranches('j', 'lead');
    expect([...b.keys()].sort()).toEqual(['to_a', 'to_b']);
    expect([...b.get('to_a')!]).toEqual(['ha']);
    expect([...b.get('to_b')!].sort()).toEqual(['hb', 'hb2']);
  });

  it('edges to unknown nodes are kept in edges but not indexed', () => {
    const w = WorkflowSchema.parse(wf([start, done], [{ from: 'start.out', to: 'ghost' }, { from: 'start.out', to: 'done' }]));
    const gg = new Graph(w);
    expect(gg.edges).toHaveLength(2);
    expect(gg.outEdges('start').map((e) => e.to)).toEqual(['done']);
  });
});
