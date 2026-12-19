import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GATE_NAMES, NewError, TEMPLATE_NAMES, generateWorkflow, runNew } from '../../src/cli/new.ts';
import { AgentDefinitionSchema } from '../../src/schema/agents.ts';
import { type ValidateOptions, formatDiagnostic, validateWorkflow } from '../../src/schema/validate.ts';

const FIXTURES = path.join(import.meta.dirname, '..', 'fixtures', 'templates');
const FORK = { forkProviders: ['claude', 'codex'] } as const satisfies ValidateOptions;

type Raw = Record<string, any>;

const fixture = (name: string): Raw => JSON.parse(fs.readFileSync(path.join(FIXTURES, `${name}.json`), 'utf8'));
const errorsOf = (wf: unknown, opts: ValidateOptions = FORK): string[] =>
  validateWorkflow(wf, opts).diagnostics.filter((d) => d.level === 'error').map(formatDiagnostic);
const node = (wf: Raw, id: string): Raw | undefined => wf.nodes.find((n: Raw) => n.id === id);
const nodeIds = (wf: Raw): string[] => wf.nodes.map((n: Raw) => n.id);
const edgeKeys = (wf: Raw): string[] => wf.edges.map((e: Raw) => `${e.from}->${e.to}`);
/** Provider an agent node resolves to through the workflow's own agent map. */
const providerOf = (wf: Raw, id: string): string => wf.agents[node(wf, id)!.agent].provider;

describe('generateWorkflow — defaults reproduce the fixtures', () => {
  for (const name of TEMPLATE_NAMES) {
    it(`${name} equals test/fixtures/templates/${name}.json`, () => {
      expect(generateWorkflow(name, {})).toStrictEqual(fixture(name));
    });
  }

  it('team --gates plan,escalate,land equals gated.json', () => {
    expect(generateWorkflow('team', { gates: ['plan', 'escalate', 'land'] })).toStrictEqual(fixture('gated'));
  });

  it('gate order does not matter', () => {
    expect(generateWorkflow('team', { gates: ['land', 'plan', 'escalate'] })).toStrictEqual(fixture('gated'));
  });

  it('gated is the team preset', () => {
    expect(generateWorkflow('gated', {})).toStrictEqual(generateWorkflow('team', { gates: [...GATE_NAMES] }));
  });

  it('explicit default coders equal the defaults', () => {
    expect(generateWorkflow('race', { coders: ['claude', 'agy', 'codex'] })).toStrictEqual(fixture('race'));
    expect(generateWorkflow('team', { coders: ['claude', 'agy'] })).toStrictEqual(fixture('team'));
    expect(generateWorkflow('discuss', { coders: ['claude', 'agy'] })).toStrictEqual(fixture('discuss'));
  });

  it('returns a fresh object each call', () => {
    const a = generateWorkflow('discuss', {}) as Raw;
    a.nodes[1].verdicts.reply.exclusive = false;
    expect(generateWorkflow('discuss', {})).toStrictEqual(fixture('discuss'));
  });
});

const EIGHT = ['claude', 'agy', 'codex', 'claude', 'agy', 'codex', 'claude', 'agy'];
const SCALED = ['panel', 'team', 'race', 'lead', 'gated'] as const;
const SCALED_LISTS = [['codex'], ['agy', 'claude'], ['codex', 'agy', 'claude'], ['agy', 'agy', 'codex', 'claude', 'codex'], EIGHT];
const FIXED = { solo: 1, pair: 2, discuss: 2 } as const;
const FIXED_LISTS = [['codex'], ['agy'], ['agy', 'codex'], ['codex', 'claude']];

describe('generateWorkflow — --coders', () => {
  for (const name of SCALED) {
    for (const coders of SCALED_LISTS) {
      it(`${name} --coders ${coders.join(',')} validates`, () => {
        const wf = generateWorkflow(name, { coders }) as Raw;
        expect(errorsOf(wf)).toEqual([]);
      });
    }
  }

  for (const [name, roles] of Object.entries(FIXED)) {
    for (const coders of FIXED_LISTS.filter((l) => l.length <= roles)) {
      it(`${name} --coders ${coders.join(',')} validates`, () => {
        expect(errorsOf(generateWorkflow(name, { coders }))).toEqual([]);
      });
    }
    it(`${name} rejects more than ${roles} coder(s)`, () => {
      expect(() => generateWorkflow(name, { coders: ['claude', 'agy', 'codex'] })).toThrow(NewError);
    });
  }

  it('panel scales panelists, providers and the report', () => {
    const wf = generateWorkflow('panel', { coders: ['agy', 'codex', 'codex', 'agy'] }) as Raw;
    expect(nodeIds(wf).filter((id) => id.startsWith('panel_'))).toEqual(['panel_1', 'panel_2', 'panel_3', 'panel_4']);
    expect(['panel_1', 'panel_2', 'panel_3', 'panel_4'].map((id) => node(wf, id)!.agent)).toEqual(['agy', 'codex', 'codex', 'agy']);
    expect(Object.keys(wf.agents).sort()).toEqual(['agy', 'claude', 'codex']);
    expect(node(wf, 'synthesize')!.agent).toBe('claude');
    expect(node(wf, 'report')!.template).toContain('{{nodes.panel_4.path}}');
    // Panelists stack 100 apart; the main row is centred on the stack.
    expect(['panel_1', 'panel_2', 'panel_3', 'panel_4'].map((id) => node(wf, id)!.ui.y)).toEqual([40, 140, 240, 340]);
    expect(node(wf, 'join_panel')!.ui.y).toBe(190);
  });

  it('team scales coders, subtasks, revise verdicts and edges', () => {
    const wf = generateWorkflow('team', { coders: ['codex', 'agy', 'claude'] }) as Raw;
    const coders = ['coder_1', 'coder_2', 'coder_3'];
    expect(coders.map((c) => providerOf(wf, c))).toEqual(['codex', 'agy', 'claude']);
    expect(wf.agents.coder_1).toEqual({ provider: 'codex', mode: 'auto' });
    expect(node(wf, 'planner')!.requires_files).toEqual(coders.map((c) => `subtasks/${c}.md`));
    expect(Object.keys(node(wf, 'reviewer')!.verdicts)).toEqual(['pass', 'revise_1', 'revise_2', 'revise_3']);
    expect(edgeKeys(wf)).toContain('reviewer.revise_3->coder_3');
    expect(edgeKeys(wf)).toContain('planner.done->coder_3');
    expect(node(wf, 'report')!.template).toContain('`{{nodes.coder_3.branch}}`');
    expect(coders.map((c) => node(wf, c)!.ui.y)).toEqual([60, 220, 380]);
    expect(node(wf, 'reviewer')!.ui.y).toBe(220);
  });

  it('team with one coder', () => {
    const wf = generateWorkflow('team', { coders: ['agy'] }) as Raw;
    expect(nodeIds(wf).filter((id) => id.startsWith('coder_'))).toEqual(['coder_1']);
    expect(Object.keys(node(wf, 'reviewer')!.verdicts)).toEqual(['pass', 'revise_1']);
    expect(errorsOf(wf)).toEqual([]);
  });

  it('race scales coders and the judge data schema', () => {
    const wf = generateWorkflow('race', { coders: ['codex', 'codex'] }) as Raw;
    expect(node(wf, 'judge')!.data_schema.winner.of).toEqual(['coder_1', 'coder_2']);
    expect(node(wf, 'judge')!.prompt).toContain('winner=<coder_1|coder_2>');
    expect(Object.keys(wf.agents).sort()).toEqual(['claude', 'codex']);
    expect(node(wf, 'judge')!.agent).toBe('claude');
  });

  it('lead scales the helper pool and dispatch verdicts', () => {
    const wf = generateWorkflow('lead', { coders: ['codex', 'claude', 'agy'] }) as Raw;
    expect(Object.keys(node(wf, 'lead')!.verdicts)).toEqual(['to_research', 'to_helper_1', 'to_helper_2', 'to_helper_3', 'finish']);
    expect(node(wf, 'lead')!.verdicts.to_helper_3).toEqual({ requires_files: ['tasks/helper_3.md'] });
    expect(node(wf, 'lead')!.prompt).toContain('(to_research, to_helper_1, to_helper_2, to_helper_3)');
    expect(['helper_1', 'helper_2', 'helper_3'].map((h) => providerOf(wf, h))).toEqual(['codex', 'claude', 'agy']);
    expect(providerOf(wf, 'researcher')).toBe('agy');
    expect(edgeKeys(wf)).toContain('helper_3.done->join_round');
  });

  it('fixed-role templates cycle a short list over their roles', () => {
    const wf = generateWorkflow('pair', { coders: ['codex'] }) as Raw;
    expect([providerOf(wf, 'coder'), providerOf(wf, 'reviewer')]).toEqual(['codex', 'codex']);
    const solo = generateWorkflow('solo', { coders: ['agy'] }) as Raw;
    expect(solo.agents).toEqual({ worker: { provider: 'agy', effort: 'high', mode: 'auto' } });
  });

  it('caps scaled templates at 8 coders', () => {
    expect(() => generateWorkflow('panel', { coders: [...EIGHT, 'claude'] })).toThrow(/1\.\.8/);
  });

  it('rejects empty or malformed coder names', () => {
    expect(() => generateWorkflow('team', { coders: [] })).toThrow(NewError);
    expect(() => generateWorkflow('team', { coders: ['claude', ''] })).toThrow(NewError);
    expect(() => generateWorkflow('team', { coders: ['has space'] })).toThrow(NewError);
  });
});

describe('generateWorkflow — custom agent names', () => {
  const repoAgents = { my_bot: AgentDefinitionSchema.parse({ provider: 'claude', model: 'opus' }) };

  it('references an unknown name instead of defining it', () => {
    const wf = generateWorkflow('team', { coders: ['claude', 'my_bot'] }) as Raw;
    expect(node(wf, 'coder_2')!.agent).toBe('my_bot');
    expect(wf.agents.coder_2).toBeUndefined();
    expect(wf.agents.my_bot).toBeUndefined();
    expect(errorsOf(wf, { ...FORK, repoAgents })).toEqual([]);
    expect(validateWorkflow(wf, FORK).diagnostics.map((d) => d.code)).toContain('unknown_agent');
  });

  for (const name of TEMPLATE_NAMES) {
    it(`${name} validates with a repo-defined agent`, () => {
      const coders = name === 'solo' ? ['my_bot'] : ['my_bot', 'agy'];
      expect(errorsOf(generateWorkflow(name, { coders }), { ...FORK, repoAgents })).toEqual([]);
    });
  }

  it('discuss synthesize follows agent_a to the custom agent', () => {
    const wf = generateWorkflow('discuss', { coders: ['my_bot', 'agy'] }) as Raw;
    expect(node(wf, 'synthesize')!.agent).toBe('my_bot');
  });
});

describe('generateWorkflow — discuss --attach', () => {
  const wf = generateWorkflow('discuss', { attach: true }) as Raw;

  it('binds agent_a / agent_b to attach slots without workspace or session', () => {
    for (const id of ['agent_a', 'agent_b']) {
      const n = node(wf, id)!;
      expect(n.target).toBe('attach');
      expect(n.slot).toBe(id);
      expect(n).not.toHaveProperty('workspace');
      expect(n).not.toHaveProperty('session');
    }
  });

  it('runs synthesize in agent_a’s attached pane', () => {
    const s = node(wf, 'synthesize')!;
    expect(s.target).toBe('attach');
    expect(s.slot).toBe('agent_a');
    expect(s.agent).toBe('agent_a');
    expect(s).not.toHaveProperty('workspace');
    expect(s).not.toHaveProperty('session');
  });

  it('keeps everything else from the spawned variant', () => {
    const strip = (w: Raw) =>
      w.nodes.map(({ target, slot, workspace, session, ...rest }: Raw) => rest);
    const spawned = fixture('discuss');
    expect(strip(wf)).toEqual(strip(spawned));
    expect(wf.edges).toEqual(spawned.edges);
    expect(wf.agents).toEqual(spawned.agents);
  });

  it('validates', () => {
    expect(errorsOf(wf)).toEqual([]);
    expect(errorsOf(generateWorkflow('discuss', { attach: true, coders: ['codex'] }))).toEqual([]);
  });
});

describe('generateWorkflow — race --plan', () => {
  const wf = generateWorkflow('race', { plan: true }) as Raw;

  it('adds a scratch planner between start and the coders', () => {
    const p = node(wf, 'planner')!;
    expect(p).toMatchObject({ type: 'agent', agent: 'claude', workspace: 'scratch', writes_brief: true });
    expect(edgeKeys(wf)).toContain('start.out->planner');
    for (const c of ['coder_1', 'coder_2', 'coder_3']) {
      expect(edgeKeys(wf)).toContain(`planner.done->${c}`);
      expect(edgeKeys(wf)).not.toContain(`start.out->${c}`);
      expect(node(wf, c)!.prompt).toContain('{{nodes.planner.path}}');
    }
    expect(node(wf, 'judge')!.prompt).toContain('{{nodes.planner.path}}');
  });

  it('shifts everything after start one column right', () => {
    const base = fixture('race');
    for (const n of base.nodes as Raw[]) {
      const dx = n.id === 'start' ? 0 : 180;
      expect(node(wf, n.id)!.ui).toEqual({ x: n.ui.x + dx, y: n.ui.y });
    }
  });

  it('validates with any coder list', () => {
    expect(errorsOf(wf)).toEqual([]);
    for (const coders of SCALED_LISTS) expect(errorsOf(generateWorkflow('race', { plan: true, coders }))).toEqual([]);
  });
});

describe('generateWorkflow — team gate subsets', () => {
  const subsets = [['plan'], ['escalate'], ['land'], ['plan', 'escalate'], ['plan', 'land'], ['escalate', 'land']];

  for (const gates of subsets) {
    for (const coders of [undefined, ['agy'], ['codex', 'claude', 'agy']]) {
      it(`team --gates ${gates.join(',')}${coders ? ` --coders ${coders.join(',')}` : ''} validates`, () => {
        const wf = generateWorkflow('team', { gates, coders }) as Raw;
        expect(errorsOf(wf)).toEqual([]);
        const ids = nodeIds(wf);
        expect(ids.includes('plan_gate')).toBe(gates.includes('plan'));
        expect(ids.includes('review_gate')).toBe(gates.includes('escalate'));
        expect(ids.includes('test_gate')).toBe(gates.includes('escalate'));
        expect(ids).toContain('aborted');
        const choices = (node(wf, 'land_gate')!.choices ?? []).map((c: Raw) => c.id);
        expect(choices).toEqual(gates.includes('land') ? ['land', 'revise', 'replan', 'stop'] : []);
      });
    }
  }

  it('plan only: coders start from the plan gate', () => {
    const wf = generateWorkflow('team', { gates: ['plan'] }) as Raw;
    expect(edgeKeys(wf)).toContain('plan_gate.approve->coder_1');
    expect(edgeKeys(wf)).not.toContain('planner.done->coder_1');
    expect(edgeKeys(wf)).toContain('land_gate.rejected->planner');
  });

  it('escalate only: review loops exhaust into review_gate, test failures into test_gate', () => {
    const wf = generateWorkflow('team', { gates: ['escalate'] }) as Raw;
    const rev = wf.edges.find((e: Raw) => e.from === 'reviewer.revise_1');
    expect(rev.on_exhausted).toBe('review_gate');
    expect(edgeKeys(wf)).toContain('test.fail->test_gate');
    expect(edgeKeys(wf)).toContain('planner.done->coder_1');
  });

  it('land only: multi-choice land gate, no other gates', () => {
    const wf = generateWorkflow('team', { gates: ['land'] }) as Raw;
    expect(edgeKeys(wf)).toEqual(expect.arrayContaining(['land_gate.land->land', 'land_gate.replan->planner', 'land_gate.revise->coder_2']));
    expect(wf.edges.find((e: Raw) => e.from === 'reviewer.revise_1').on_exhausted).toBe('blocked');
  });

  it('gated scales with --coders', () => {
    const wf = generateWorkflow('gated', { coders: ['agy', 'agy', 'codex'] }) as Raw;
    expect(errorsOf(wf)).toEqual([]);
    expect(node(wf, 'review_gate')!.show).toContainEqual({ node: 'coder_3', artifact: 'diff' });
    expect(edgeKeys(wf)).toEqual(expect.arrayContaining(['plan_gate.approve->coder_3', 'test_gate.retry->coder_3', 'land_gate.revise->coder_3']));
  });
});

describe('generateWorkflow — flag misuse', () => {
  it('rejects unknown templates', () => {
    expect(() => generateWorkflow('nope', {})).toThrow(/unknown template/);
  });
  it('--attach only on discuss', () => {
    for (const t of TEMPLATE_NAMES.filter((t) => t !== 'discuss')) {
      expect(() => generateWorkflow(t, { attach: true })).toThrow(/--attach only applies to discuss/);
    }
  });
  it('--plan only on race', () => {
    for (const t of TEMPLATE_NAMES.filter((t) => t !== 'race')) {
      expect(() => generateWorkflow(t, { plan: true })).toThrow(/--plan only applies to race/);
    }
  });
  it('--gates only on team', () => {
    for (const t of TEMPLATE_NAMES.filter((t) => t !== 'team' && t !== 'gated')) {
      expect(() => generateWorkflow(t, { gates: ['plan'] })).toThrow(/--gates only applies to team/);
    }
    expect(() => generateWorkflow('gated', { gates: ['plan'] })).toThrow(/preset/);
  });
  it('rejects unknown gates', () => {
    expect(() => generateWorkflow('team', { gates: ['plan', 'review'] })).toThrow(/unknown gate "review"/);
  });
});

describe('runNew', () => {
  let dir: string;
  let out: string;
  let err: string;
  const run = (...args: string[]) => runNew(args, { out: (s) => (out += s), err: (s) => (err += s), cwd: dir, repo: dir });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rex-wf-new-'));
    out = '';
    err = '';
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('prints the workflow to stdout', async () => {
    expect(await run('team')).toBe(0);
    expect(JSON.parse(out)).toStrictEqual(fixture('team'));
    expect(err).toBe('');
  });

  it('parses --coders and --gates lists', async () => {
    expect(await run('team', '--coders', 'agy, codex', '--gates', 'plan,escalate,land')).toBe(0);
    expect(JSON.parse(out)).toStrictEqual(generateWorkflow('gated', { coders: ['agy', 'codex'] }));
  });

  it('writes --out, creating parent folders', async () => {
    expect(await run('discuss', '--attach', '--out', 'a/b/discuss.json')).toBe(0);
    const file = path.join(dir, 'a', 'b', 'discuss.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toStrictEqual(generateWorkflow('discuss', { attach: true }));
    expect(out).toContain('wrote a/b/discuss.json');
  });

  it('refuses to overwrite without --force', async () => {
    const file = path.join(dir, 'wf.json');
    fs.writeFileSync(file, 'keep');
    expect(await run('solo', '--out', file)).toBe(1);
    expect(err).toMatch(/already exists.*--force/);
    expect(fs.readFileSync(file, 'utf8')).toBe('keep');
    expect(await run('solo', '--out', file, '--force')).toBe(0);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toStrictEqual(fixture('solo'));
  });

  it('rejects flags that do not apply, with exit code 2', async () => {
    expect(await run('pair', '--attach')).toBe(2);
    expect(err).toMatch(/--attach only applies to discuss/);
    err = '';
    expect(await run('team', '--plan')).toBe(2);
    expect(err).toMatch(/--plan only applies to race/);
    err = '';
    expect(await run('race', '--gates', 'plan')).toBe(2);
    expect(err).toMatch(/--gates only applies to team/);
    err = '';
    expect(await run('team', '--gates', '')).toBe(2);
    expect(out).toBe('');
  });

  it('rejects unknown options, missing or extra templates', async () => {
    expect(await run('team', '--nope')).toBe(2);
    expect(await run()).toBe(2);
    expect(await run('team', 'race')).toBe(2);
    expect(await run('bogus')).toBe(2);
    expect(out).toBe('');
  });

  it('--help prints usage', async () => {
    expect(await run('--help')).toBe(0);
    expect(out).toMatch(/usage: rex-wf new/);
  });

  it('refuses to write a workflow naming an undefined custom agent', async () => {
    expect(await run('team', '--coders', 'claude,my_bot', '--out', 'wf.json')).toBe(1);
    expect(err).toMatch(/unknown_agent/);
    expect(err).toMatch(/\.rex-wf\/agents\/my_bot\.json/);
    expect(fs.existsSync(path.join(dir, 'wf.json'))).toBe(false);
  });

  it('accepts a custom agent defined in .rex-wf/agents/', async () => {
    fs.mkdirSync(path.join(dir, '.rex-wf', 'agents'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.rex-wf', 'agents', 'my_bot.json'), JSON.stringify({ provider: 'agy' }));
    expect(await run('team', '--coders', 'claude,my_bot', '--out', 'wf.json')).toBe(0);
    expect(node(JSON.parse(fs.readFileSync(path.join(dir, 'wf.json'), 'utf8')), 'coder_2')!.agent).toBe('my_bot');
  });
});
