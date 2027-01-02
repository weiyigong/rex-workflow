import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { GATE_NAMES, NewError, TEMPLATE_NAMES, TEMPLATE_ROLES, generateWorkflow, runNew } from '../../src/cli/new.ts';
import { AgentDefinitionSchema, PROVIDERS } from '../../src/schema/agents.ts';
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

  it('carries no positions: the canvas lays templates out itself', () => {
    for (const name of TEMPLATE_NAMES) expect((generateWorkflow(name, {}) as Raw).nodes.some((n: Raw) => 'ui' in n), name).toBe(false);
  });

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
  });

  it.each([['team', {}], ['team', { gates: ['land'] }], ['gated', {}]] as const)('%s %o: a coder that goes on is given the plan and the subtask of its own, as at the start', (name, o) => {
    const coders = ['coder_1', 'coder_2', 'coder_3'];
    const wf = generateWorkflow(name, { coders: ['claude', 'agy', 'codex'], ...o } as never) as Raw;
    const refs = (text: string) => text.match(/\{\{nodes\.planner\.[^}]+\}\}\S*/g);
    for (const c of coders) {
      const { prompt, reentry_prompt } = node(wf, c)!;
      expect(refs(reentry_prompt)).toEqual(['{{nodes.planner.path}}', `{{nodes.planner.dir}}/subtasks/${c}.md`]);
      expect(refs(prompt)).toEqual(refs(reentry_prompt));
      for (const given of ['{{arrivals}}', '{{feedback}}']) expect(reentry_prompt).toContain(given);
    }
    for (const file of ['output.md', 'brief.md', ...coders.map((c) => `subtasks/${c}.md`)]) expect(node(wf, 'planner')!.reentry_prompt).toContain(file);
    expect(errorsOf(wf)).toEqual([]);
  });

  it.each(['team', 'gated'] as const)('%s: the reviewer, whose checkout is the base, is told so and given the snapshot of each coder', (name) => {
    const coders = ['coder_1', 'coder_2', 'coder_3'];
    const { prompt, at } = node(generateWorkflow(name, { coders: ['claude', 'agy', 'codex'] }) as Raw, 'reviewer')!;
    expect(at ?? 'base').toBe('base');
    expect(prompt.match(/^- coder_\d+: .*$/gm)).toEqual(coders.map((c) => `- ${c}: {{nodes.${c}.ref}}`));
    for (const said of ['starts at the base commit', 'only at the snapshot of that coder', 'say in output.md what remains unverified', 'stay authoritative']) expect(prompt).toContain(said);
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

  it('a custom agent named like a generated role definition is not shadowed by it', () => {
    const reviewer = { reviewer: AgentDefinitionSchema.parse({ provider: 'codex', mode: 'auto' }) };
    const wf = generateWorkflow('team', { roles: { planner: 'reviewer' } }) as Raw;
    expect(node(wf, 'planner')!.agent).toBe('reviewer');
    expect(wf.agents.reviewer).toBeUndefined();
    expect(node(wf, 'reviewer')!.agent).toBe('reviewer_claude');
    expect(wf.agents.reviewer_claude).toEqual({ provider: 'claude', effort: 'high', mode: 'auto' });
    const v = validateWorkflow(wf, { ...FORK, repoAgents: reviewer });
    expect(v.ok).toBe(true);
    expect(v.agents[node(wf, 'planner')!.agent]!.provider).toBe('codex');
    // Through --coders too (team's coder_1 key), and the fallback key itself is never shadowed.
    const c = generateWorkflow('team', { coders: ['codex'], roles: { planner: 'coder_1', reviewer: 'coder_1_codex' } }) as Raw;
    expect(node(c, 'planner')!.agent).toBe('coder_1');
    expect(node(c, 'reviewer')!.agent).toBe('coder_1_codex');
    expect(node(c, 'coder_1')!.agent).toBe('coder_1_codex_2');
    expect(Object.keys(c.agents)).toEqual(['coder_1_codex_2']);
  });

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
  it('--attach only on discuss and panel, --synthesizer only on an attached panel', () => {
    for (const t of TEMPLATE_NAMES.filter((t) => t !== 'discuss' && t !== 'panel')) {
      expect(() => generateWorkflow(t, { attach: true })).toThrow(/--attach only applies to discuss and panel/);
    }
    expect(() => generateWorkflow('discuss', { attach: true, synthesizer: 'new' })).toThrow(/--synthesizer only applies to panel --attach/);
    expect(() => generateWorkflow('panel', { synthesizer: 'new' })).toThrow(/--synthesizer only applies to panel --attach/);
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
  // Every provider "installed", so the defaults are the fixtures whatever this machine has on PATH.
  const run = (...args: string[]) => runNew(args, { out: (s) => (out += s), err: (s) => (err += s), cwd: dir, repo: dir, env: { REX_WF_PROVIDERS: 'claude,agy,codex' } });
  const runWith = (providers: string, ...args: string[]) => runNew(args, { out: (s) => (out += s), err: (s) => (err += s), cwd: dir, repo: dir, env: { REX_WF_PROVIDERS: providers } });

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

  it('only codex installed: no claude or agy agent in any template', async () => {
    for (const t of ['panel', 'team', 'race', 'lead', 'pair', 'discuss', 'solo', 'gated']) {
      out = '';
      expect(await runWith('codex', t)).toBe(0);
      const wf = JSON.parse(out);
      expect(providersOf(wf), t).toEqual(['codex']);
      expect(out, t).not.toMatch(/"(claude|agy)"/);
    }
    out = '';
    expect(await runWith('codex', 'race', '--plan')).toBe(0);
    expect(providersOf(JSON.parse(out))).toEqual(['codex']);
  });

  it('no agent CLI on PATH: warns and keeps the template defaults', async () => {
    expect(await runWith('none', 'team')).toBe(0);
    expect(JSON.parse(out)).toStrictEqual(fixture('team'));
    expect(err).toMatch(/warning: REX_WF_PROVIDERS="none" names no known agent CLI \(claude, agy, codex\); using the template's default agents/);
    err = '';
    out = '';
    expect(await runNew(['team'], { out: (s) => (out += s), err: (s) => (err += s), cwd: dir, repo: dir, env: { PATH: dir } })).toBe(0);
    expect(err).toMatch(/warning: no agent CLI found on PATH: claude, agy, codex; using the template's default agents/);
  });

  it('REX_WF_PROVIDERS: names are case-insensitive, split on commas or spaces; unknown ones are warned about', async () => {
    expect(await runWith('Codex', 'solo')).toBe(0);
    expect(providersOf(JSON.parse(out))).toEqual(['codex']);
    expect(err).toBe('');
    out = '';
    expect(await runWith('codex agy', 'pair')).toBe(0);
    expect(providersOf(JSON.parse(out)).every((p) => p === 'codex' || p === 'agy')).toBe(true);
    out = '';
    expect(await runWith('bogus', 'solo')).toBe(0);
    expect(err).toMatch(/warning: REX_WF_PROVIDERS="bogus": ignoring "bogus" \(known: claude, agy, codex, or none\)/);
    expect(err).toMatch(/names no known agent CLI/);
  });

  it('--role sets one role; a bad role is a usage error', async () => {
    expect(await run('panel', '--role', 'synthesize=codex')).toBe(0);
    expect(node(JSON.parse(out), 'synthesize')!.agent).toBe('codex');
    out = '';
    expect(await run('team', '--role', 'planner=agy', '--role', 'reviewer=codex')).toBe(0);
    const wf = JSON.parse(out);
    expect([providerOf(wf, 'planner'), providerOf(wf, 'reviewer'), providerOf(wf, 'resolve_conflicts')]).toEqual(['agy', 'codex', 'codex']);
    out = '';
    expect(await run('team', '--role', 'judge=codex')).toBe(2);
    expect(err).toMatch(/team has no role "judge" \(roles: planner, reviewer\)/);
    expect(await run('team', '--role', 'planner')).toBe(2);
    expect(err).toMatch(/--role must be KEY=VALUE/);
    expect(out).toBe('');
  });

  it('--param sets workflow param defaults; unknown params are usage errors', async () => {
    expect(await run('solo', '--param', 'test_cmd=pnpm test')).toBe(0);
    expect(JSON.parse(out).params).toEqual({ test_cmd: 'pnpm test' });
    out = '';
    expect(await run('solo', '--param', 'nope=1')).toBe(2);
    expect(err).toMatch(/unknown param "nope" \(solo declares: test_cmd\)/);
    expect(await run('discuss', '--param', 'test_cmd=x')).toBe(2);
    expect(err).toMatch(/discuss declares: none/);
    expect(out).toBe('');
  });

  it('--out writes the --role / --param variant (Save as workflow)', async () => {
    expect(await runWith('codex', 'pair', '--role', 'reviewer=claude', '--param', 'test_cmd=make test', '--out', 'wf.json')).toBe(0);
    const wf = JSON.parse(fs.readFileSync(path.join(dir, 'wf.json'), 'utf8'));
    expect([providerOf(wf, 'coder'), providerOf(wf, 'reviewer')]).toEqual(['codex', 'claude']);
    expect(wf.params.test_cmd).toBe('make test');
  });

  it('the CLI detects providers from REX_WF_PROVIDERS', () => {
    const bin = path.join(import.meta.dirname, '..', '..', 'bin', 'rex-wf');
    const env: NodeJS.ProcessEnv = { ...process.env, REX_WF_PROVIDERS: 'codex' };
    delete env.REX_WF_FAKE_AGENT;
    const text = execFileSync(bin, ['new', 'panel'], { cwd: dir, env, encoding: 'utf8' });
    expect(providersOf(JSON.parse(text))).toEqual(['codex']);
  });
});

/** Every provider the workflow's agent nodes resolve to (through its own agents map). */
const providersOf = (wf: Raw): string[] =>
  [...new Set(wf.nodes.filter((n: Raw) => n.type === 'agent').map((n: Raw) => wf.agents[n.agent]?.provider ?? `custom:${n.agent}`))].sort() as string[];

describe('generateWorkflow — providers (detection)', () => {
  it('all providers installed: byte-identical to the fixtures', () => {
    for (const name of TEMPLATE_NAMES) expect(generateWorkflow(name, { providers: [...PROVIDERS] })).toStrictEqual(fixture(name));
  });

  it('a missing default becomes the first installed provider', () => {
    const pair = generateWorkflow('pair', { providers: ['claude', 'codex'] }) as Raw;
    expect([providerOf(pair, 'coder'), providerOf(pair, 'reviewer')]).toEqual(['claude', 'claude']);
    const panel = generateWorkflow('panel', { providers: ['agy', 'codex'] }) as Raw;
    expect(['panel_1', 'panel_2', 'panel_3', 'synthesize'].map((id) => node(panel, id)!.agent)).toEqual(['agy', 'agy', 'codex', 'agy']);
    const lead = generateWorkflow('lead', { providers: ['codex', 'agy'] }) as Raw;
    expect(['lead', 'researcher', 'helper_1', 'helper_2'].map((id) => providerOf(lead, id))).toEqual(['codex', 'agy', 'codex', 'agy']);
  });

  it('installed defaults stay; fixed roles follow the first installed --coders provider', () => {
    const race = generateWorkflow('race', { coders: ['codex', 'codex'], providers: ['claude', 'codex'] }) as Raw;
    expect(node(race, 'judge')!.agent).toBe('claude');
    const panel = generateWorkflow('panel', { coders: ['agy'], providers: ['codex', 'agy'] }) as Raw;
    expect(node(panel, 'synthesize')!.agent).toBe('agy');
    const team = generateWorkflow('team', { coders: ['my_bot', 'codex'], providers: ['agy', 'codex'] }) as Raw;
    expect([providerOf(team, 'planner'), providerOf(team, 'reviewer')]).toEqual(['codex', 'codex']);
  });

  it('explicit --coders and --role are kept even when not installed', () => {
    const solo = generateWorkflow('solo', { coders: ['claude'], providers: ['codex'] }) as Raw;
    expect(providerOf(solo, 'worker')).toBe('claude');
    const panel = generateWorkflow('panel', { providers: ['codex'], roles: { synthesize: 'claude' } }) as Raw;
    expect(node(panel, 'synthesize')!.agent).toBe('claude');
    expect(['panel_1', 'panel_2', 'panel_3'].map((id) => node(panel, id)!.agent)).toEqual(['codex', 'codex', 'codex']);
  });

  it('only codex: every template uses codex alone and validates', () => {
    for (const name of TEMPLATE_NAMES) {
      const wf = generateWorkflow(name, { providers: ['codex'] }) as Raw;
      expect(providersOf(wf), name).toEqual(['codex']);
      expect(errorsOf(wf), name).toEqual([]);
    }
    expect(providersOf(generateWorkflow('discuss', { attach: true, providers: ['codex'] }) as Raw)).toEqual(['codex']);
  });

  it('no provider installed is an error', () => {
    expect(() => generateWorkflow('solo', { providers: [] })).toThrow(/no agent CLI found \(claude, agy, codex\) on PATH/);
  });
});

describe('generateWorkflow — roles', () => {
  it('each template accepts its own roles', () => {
    for (const name of TEMPLATE_NAMES) {
      const roles = Object.fromEntries(TEMPLATE_ROLES[name].map((r) => [r, 'codex']));
      const wf = generateWorkflow(name, { roles }) as Raw;
      for (const r of TEMPLATE_ROLES[name]) expect(providerOf(wf, r), `${name} ${r}`).toBe('codex');
      expect(errorsOf(wf), name).toEqual([]);
    }
  });

  it('a role beats --coders for that role; discuss synthesize follows agent_a', () => {
    const pair = generateWorkflow('pair', { coders: ['agy'], roles: { reviewer: 'codex' } }) as Raw;
    expect([providerOf(pair, 'coder'), providerOf(pair, 'reviewer')]).toEqual(['agy', 'codex']);
    const discuss = generateWorkflow('discuss', { roles: { agent_a: 'codex' } }) as Raw;
    expect(providerOf(discuss, 'synthesize')).toBe('codex');
    const race = generateWorkflow('race', { plan: true, roles: { judge: 'agy' } }) as Raw;
    expect([node(race, 'judge')!.agent, node(race, 'planner')!.agent]).toEqual(['agy', 'agy']);
  });

  it('a role may name a .rex-wf/agents/ definition', () => {
    const wf = generateWorkflow('lead', { roles: { researcher: 'my_bot' } }) as Raw;
    expect(node(wf, 'researcher')!.agent).toBe('my_bot');
    expect(wf.agents.researcher).toBeUndefined();
  });

  it('rejects unknown roles and malformed names', () => {
    expect(() => generateWorkflow('solo', { roles: { coder: 'codex' } })).toThrow(/solo has no role "coder" \(roles: worker\)/);
    expect(() => generateWorkflow('race', { roles: { judge: 'bad name' } })).toThrow(NewError);
  });
});
