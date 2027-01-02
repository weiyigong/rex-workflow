import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { type AgentDefinition, AgentDefinitionSchema, type AgentRef, PROVIDERS, type Provider, effortsOf, resolveAgent } from '../schema/agents.ts';
import { shownValue } from '../schema/redact.ts';
import { formatDiagnostic, validateWorkflow } from '../schema/validate.ts';
import { repoRoot } from '../engine/git.ts';
import { FORK_PROVIDERS } from '../engine/providers/index.ts';
import { nativeAgentLookup } from '../engine/providers/native.ts';
import { availableProviders, noProviderReason, providerOverride, providerOverrideWarning } from '../engine/providers/detect.ts';
import { CliError, kv, roleFlags } from './workflowFiles.ts';

/**
 * `rex-wf new <template>`: builds the built-in topologies in code, so
 * `--coders` can scale the parallel stages. generateWorkflow with no options reproduces
 * test/fixtures/templates/<name>.json exactly; `rex-wf new` also passes the installed agent CLIs
 * (detectProviders), so its output depends on what this machine has.
 *
 * `--coders` entries are either a built-in provider (`claude`, `agy`, `codex`), which gets an
 * agent definition in the workflow, or any other name, which is taken as a reference to an agent
 * definition the user keeps in `.rex-wf/agents/<name>.json`: the node points at that name and the
 * workflow defines nothing for it, so `validate` reports it if the definition does not exist.
 */

export const TEMPLATE_NAMES = ['solo', 'pair', 'discuss', 'panel', 'team', 'race', 'lead', 'gated'] as const;
export type TemplateName = (typeof TEMPLATE_NAMES)[number];
/**
 * What `run` and `preview` can generate: the templates, plus `synthesize`, which only means something
 * together with the replies of one launch, so `new` does not write it and no list of templates offers it.
 */
export type LaunchTemplate = TemplateName | 'synthesize';
export const GATE_NAMES = ['plan', 'escalate', 'land'] as const;
export type GateName = (typeof GATE_NAMES)[number];

export interface NewOptions {
  coders?: string[];
  gates?: string[];
  plan?: boolean;
  attach?: boolean;
  /**
   * panel --attach: who writes the synthesis. `panel_<n>` (default `panel_1`) reuses that panelist's open
   * pane; `new` starts a fresh agent in a scratch checkout (needs a Git repository).
   */
  synthesizer?: string;
  /** discuss: how many rounds at most before the synthesis (a round: both agents spoke). */
  maxRounds?: number;
  /**
   * Installed providers in preference order (detectProviders). Defaults that are not installed get
   * replaced (see Picker); absent = every default as written (the fixtures).
   */
  providers?: readonly Provider[];
  /** Explicit agent per role (TEMPLATE_ROLES of the template): a provider or a `.rex-wf/agents/` name. */
  roles?: Record<string, string>;
  /** Settings of single steps (`--model <role>=…` and so on), over those of the agent that does it. */
  models?: Record<string, string>;
  efforts?: Record<string, string>;
  /** `--profile`: a native agent of Claude or Agy, or a profile of Codex. */
  profiles?: Record<string, string>;
}

/** The flags that set something of one role, where NewOptions has them, and the field of an agent that they set. */
export const ROLE_SETTINGS = [['model', 'models', 'model'], ['effort', 'efforts', 'effort'], ['profile', 'profiles', 'native']] as const;
export type RoleSettings = Pick<NewOptions, 'models' | 'efforts' | 'profiles'>;

/** Only the settings among these options, and of them only those that set something. */
export const roleSettingsOf = (o: RoleSettings): RoleSettings =>
  Object.fromEntries(ROLE_SETTINGS.flatMap(([, of]) => (o[of] && Object.keys(o[of]).length ? [[of, { ...o[of] }]] : [])));

/** Roles `--role <id>=<agent>` can set, per template (team/gated: resolve_conflicts follows reviewer). */
export const TEMPLATE_ROLES: Record<LaunchTemplate, readonly string[]> = {
  solo: ['worker'],
  pair: ['coder', 'reviewer'],
  discuss: ['agent_a', 'agent_b'],
  panel: ['synthesize'],
  team: ['planner', 'reviewer'],
  gated: ['planner', 'reviewer'],
  race: ['judge'],
  lead: ['lead', 'researcher'],
  synthesize: ['synthesize'],
};

/** An attached panel's slots and node ids: `panel_1`, `panel_2`, … */
export const PANEL_SLOT = /^panel_([1-9]\d*)$/;

/**
 * The roles `--role` can set for this launch: the template's own, plus one per numbered slot of an
 * attached panel (each open pane is its own agent; the pane's provider becomes the slot's role).
 */
export function isTemplateRole(template: LaunchTemplate, id: string, opts: Pick<NewOptions, 'attach'>): boolean {
  return TEMPLATE_ROLES[template].includes(id) || (template === 'panel' && !!opts.attach && Number(PANEL_SLOT.exec(id)?.[1] ?? 0) <= MAX_CODERS && PANEL_SLOT.test(id));
}

/** Bad template name, flag or `--coders` list (a usage error, exit code 2). */
export class NewError extends Error {}

export const MAX_CODERS = 8;
/** The loop needs a second round to exist; for one answer from each agent there is `panel`. */
const ROUNDS = { min: 2, max: 20, dflt: 4 };

/** `--max-rounds <n>` as typed. */
export function parseMaxRounds(s: string): number {
  const n = /^\d{1,3}$/.test(s.trim()) ? Number(s) : NaN;
  checkMaxRounds(n, s);
  return n;
}
function checkMaxRounds(n: number, given: string | number = n): void {
  if (!Number.isInteger(n) || n < ROUNDS.min || n > ROUNDS.max) throw new NewError(`--max-rounds: "${given}" is not a whole number from ${ROUNDS.min} to ${ROUNDS.max}${n === 1 ? ' (for one answer from each agent, use panel)' : ''}`);
}
const CODER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

type Json = Record<string, unknown>;

const isProvider = (name: string): name is Provider => (PROVIDERS as readonly string[]).includes(name);
const isTemplate = (name: string): name is TemplateName => (TEMPLATE_NAMES as readonly string[]).includes(name);
export const isLaunchTemplate = (name: string): name is LaunchTemplate => name === 'synthesize' || isTemplate(name);

/** codex takes effort through its profile only, so its definition carries none. */
function agentDef(provider: Provider): Json {
  return provider === 'codex' ? { provider, mode: 'auto' } : { provider, effort: 'high', mode: 'auto' };
}

/**
 * Agent choices for this machine. Without `providers` every default stays as written. With it, a
 * default provider that is not installed becomes the first installed built-in provider named in
 * `--coders`, else the first installed one (pair with only codex: codex, codex). Explicit `--coders`
 * and `--role` values are kept as given, installed or not (the launch preview flags those).
 */
class Picker {
  private readonly providers: readonly Provider[] | undefined;
  private readonly fallback: Provider | undefined;
  private readonly roles: Readonly<Record<string, string>>;
  /** Custom agent names `--coders` / `--role` refer to (definitions in .rex-wf/agents/). */
  readonly custom: ReadonlySet<string>;

  constructor(opts: NewOptions) {
    this.providers = opts.providers;
    this.roles = opts.roles ?? {};
    this.custom = new Set([...(opts.coders ?? []), ...Object.values(this.roles)].filter((n) => !isProvider(n)));
    const installed = (c: string): c is Provider => isProvider(c) && !!opts.providers?.includes(c);
    this.fallback = opts.coders?.find(installed) ?? opts.providers?.[0];
  }

  avail(p: Provider): string {
    return !this.providers || this.providers.includes(p) ? p : this.fallback!;
  }

  defaults(list: readonly Provider[]): string[] {
    return list.map((p) => this.avail(p));
  }

  /** A fixed role's agent: `--role` override, else its default provider (made available). */
  role(id: string, dflt: Provider): string {
    return this.roles[id] ?? this.avail(dflt);
  }

  /** `--role` override for a role that `--coders` otherwise fills. */
  override(id: string): string | undefined {
    return this.roles[id];
  }
}

/** Collects the workflow's `agents` map while templates pick an agent ref for each node. */
class Roster {
  readonly defs: Json = {};
  private readonly custom: ReadonlySet<string>;

  constructor(pk: Picker) {
    this.custom = pk.custom;
  }

  /**
   * A per-role definition (`coder_1`, `reviewer`, ...) for a provider; a custom name is referenced as
   * is. Workflow definitions win over .rex-wf/agents/, so a key that is also a custom agent's name
   * (`--role planner=reviewer`) gets a free one instead (`reviewer_claude`) rather than shadow it.
   */
  role(key: string, name: string): string {
    if (!isProvider(name)) return name;
    let k = key;
    for (let i = 1; this.custom.has(k) || Object.hasOwn(this.defs, k); i++) k = i === 1 ? `${key}_${name}` : `${key}_${name}_${i}`;
    this.defs[k] = agentDef(name);
    return k;
  }

  /** A definition keyed by the provider's own name (panel and race); a custom name is referenced as is. */
  shared(name: string): string {
    if (isProvider(name) && !(name in this.defs)) this.defs[name] = agentDef(name);
    return name;
  }
}

const edge = (from: string, to: string): Json => ({ from, to });
const loop = (from: string, to: string, max: number, onExhausted: string): Json => ({
  from,
  to,
  loop: true,
  max_traversals: max,
  on_exhausted: onExhausted,
});
const ids = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}_${i + 1}`);
const andList = (xs: string[]) => (xs.length < 3 ? xs.join(' and ') : `${xs.slice(0, -1).join(', ')}, and ${xs.at(-1)}`);

const TEST_NODE = (): Json => ({
  id: 'test',
  type: 'shell',
  cwd: 'integration',
  role: 'test',
  cmd: '{{params.test_cmd}}',
});
const LAND_NODE = (): Json => ({
  id: 'land',
  type: 'shell',
  cwd: 'repo',
  role: 'land',
  cmd: 'git merge --ff-only "$WF_APPROVED_SHA"',
});
const done = (): Json => ({ id: 'done', type: 'end', outcome: 'completed' });
const aborted = (): Json => ({ id: 'aborted', type: 'end', outcome: 'stopped' });
const LAND_SHOW = (node: string) => ['integration_diff', { node }, { node: 'test', artifact: 'log' }];

/**
 * Providers for a template with fixed roles. A shorter list cycles over the roles
 * (`pair --coders claude` makes both coder and reviewer claude); a longer one is an error.
 */
function fixedRoles(template: string, roles: string[], defaults: string[], coders: string[] | undefined): string[] {
  const list = coders ?? defaults;
  if (list.length > roles.length) {
    throw new NewError(`${template} takes at most ${roles.length} coder${roles.length > 1 ? 's' : ''} (${roles.join(', ')}); got ${list.length}`);
  }
  return roles.map((_, i) => list[i % list.length]!);
}

function scaledRoles(template: string, defaults: string[], coders: string[] | undefined): string[] {
  const list = coders ?? defaults;
  if (list.length > MAX_CODERS) throw new NewError(`${template} takes 1..${MAX_CODERS} coders; got ${list.length}`);
  return list;
}

// ---------------------------------------------------------------------------
// templates
// ---------------------------------------------------------------------------

function solo(coders: string[] | undefined, pk: Picker): Json {
  const [worker] = fixedRoles('solo', ['worker'], pk.defaults(['claude']), coders);
  const r = new Roster(pk);
  const agent = r.role('worker', pk.override('worker') ?? worker!);
  return {
    version: 1,
    name: 'solo',
    params: { test_cmd: 'true' },
    agents: r.defs,
    nodes: [
      { id: 'start', type: 'start' },
      {
        id: 'worker',
        type: 'agent',
        agent,
        workspace: 'worktree',
        on_reentry: 'continue',
        notes: true,
        prompt: 'Task: {{run.input}}\n\nImplement the task in this worktree, verify your changes, and summarize in output.md.',
        reentry_prompt:
          'Previous check or review did not pass.\n\nArrivals:\n{{arrivals}}\nFeedback: {{feedback}}\n\nFix the issues in this worktree and update output.md.',
      },
      {
        id: 'integrate',
        type: 'shell',
        cwd: 'integration',
        cmd: 'set -e; git reset --hard "$WF_BASE_SHA"; git merge --no-ff --no-edit "$WF_REF_WORKER"',
      },
      TEST_NODE(),
      {
        id: 'land_gate',
        type: 'gate',
        show: LAND_SHOW('worker'),
        confirm_label: 'Land changes onto {{run.base_branch}}?',
      },
      LAND_NODE(),
      {
        id: 'report',
        type: 'report',
        template:
          '# Solo Run Complete ({{run.id}})\n\n- **Landed:** `{{run.approved_sha}}` on `{{run.base_branch}}`\n- **Tests:** {{run.test_status}}\n- **Deliverable:** {{nodes.worker.path}}\n- **Diff:** {{run.integration_diff}}\n',
      },
      done(),
    ],
    edges: [
      edge('start.out', 'worker'),
      edge('worker.done', 'integrate'),
      edge('integrate.ok', 'test'),
      edge('test.ok', 'land_gate'),
      loop('test.fail', 'worker', 3, 'blocked'),
      edge('land_gate.approved', 'land'),
      loop('land_gate.rejected', 'worker', 2, 'blocked'),
      edge('land.ok', 'report'),
      edge('report.out', 'done'),
    ],
  };
}

function pair(coders: string[] | undefined, pk: Picker): Json {
  const [coder, reviewer] = fixedRoles('pair', ['coder', 'reviewer'], pk.defaults(['claude', 'agy']), coders);
  const r = new Roster(pk);
  const coderAgent = r.role('coder', pk.override('coder') ?? coder!);
  const reviewerAgent = r.role('reviewer', pk.override('reviewer') ?? reviewer!);
  return {
    version: 1,
    name: 'pair',
    params: { test_cmd: 'true' },
    agents: r.defs,
    nodes: [
      { id: 'start', type: 'start' },
      {
        id: 'coder',
        type: 'agent',
        agent: coderAgent,
        workspace: 'worktree',
        on_reentry: 'continue',
        notes: true,
        prompt: 'Task: {{run.input}}\n\nImplement the task cleanly in this worktree and summarize your changes in output.md.',
        reentry_prompt:
          'Review/human feedback arrived:\n{{arrivals}}\nFeedback: {{feedback}}\n\nAddress every point in this worktree and update output.md.',
      },
      {
        id: 'reviewer',
        type: 'agent',
        agent: reviewerAgent,
        workspace: 'scratch',
        at: 'coder',
        on_reentry: 'continue',
        verdicts: { pass: { exclusive: true }, revise: { exclusive: true } },
        prompt:
          "Task: {{run.input}}\nCoder deliverable: {{nodes.coder.path}}\nDiff: {{nodes.coder.diff}}\n\nYou are checked out at the coder's snapshot. Inspect the code and run tests if helpful. Write your review to output.md and emit --verdict pass or --verdict revise.",
        reentry_prompt:
          'Coder updated its implementation:\n{{arrivals}}\n\nRe-review the updated snapshot, update output.md, and emit --verdict pass or --verdict revise.',
      },
      {
        id: 'integrate',
        type: 'shell',
        cwd: 'integration',
        cmd: 'set -e; git reset --hard "$WF_BASE_SHA"; git merge --no-ff --no-edit "$WF_REF_CODER"',
      },
      TEST_NODE(),
      {
        id: 'land_gate',
        type: 'gate',
        show: LAND_SHOW('reviewer'),
        confirm_label: 'Land pair changes onto {{run.base_branch}}?',
      },
      LAND_NODE(),
      {
        id: 'report',
        type: 'report',
        template:
          '# Pair Run Complete ({{run.id}})\n\n- **Landed:** `{{run.approved_sha}}` on `{{run.base_branch}}`\n- **Tests:** {{run.test_status}}\n- **Review:** {{nodes.reviewer.path}}\n- **Diff:** {{run.integration_diff}}\n',
      },
      done(),
    ],
    edges: [
      edge('start.out', 'coder'),
      edge('coder.done', 'reviewer'),
      loop('reviewer.revise', 'coder', 3, 'blocked'),
      edge('reviewer.pass', 'integrate'),
      edge('integrate.ok', 'test'),
      edge('test.ok', 'land_gate'),
      loop('test.fail', 'coder', 2, 'blocked'),
      edge('land_gate.approved', 'land'),
      loop('land_gate.rejected', 'coder', 2, 'blocked'),
      edge('land.ok', 'report'),
      edge('report.out', 'done'),
    ],
  };
}

/**
 * `--attach` binds both debaters to already-running Rex panes (slots `agent_a` / `agent_b`).
 * Attach nodes take no `workspace` or `session`; `synthesize` reuses agent_a's pane through its slot.
 */
function discuss(coders: string[] | undefined, attach: boolean, maxRounds: number, pk: Picker): Json {
  const [a, b] = fixedRoles('discuss', ['agent_a', 'agent_b'], pk.defaults(['claude', 'agy']), coders);
  const r = new Roster(pk);
  const agentA = r.role('agent_a', pk.override('agent_a') ?? a!);
  const agentB = r.role('agent_b', pk.override('agent_b') ?? b!);
  const placement = (slot: string): Json => (attach ? { target: 'attach', slot } : { workspace: 'scratch' });
  const verdicts = { reply: { exclusive: true }, agree: { exclusive: true } };
  return {
    version: 1,
    name: 'discuss',
    agents: r.defs,
    nodes: [
      { id: 'start', type: 'start' },
      {
        id: 'agent_a',
        type: 'agent',
        agent: agentA,
        ...placement('agent_a'),
        on_reentry: 'continue',
        notes: true,
        verdicts,
        prompt: 'Topic: {{run.input}}\n\nWrite your initial position, trade-offs, and open questions to output.md. Emit --verdict reply.',
        reentry_prompt:
          'New input arrived:\n{{arrivals}}\nFeedback: {{feedback}}\n\nRespond concisely in output.md. Emit --verdict agree if you have converged, or --verdict reply to continue.',
      },
      {
        id: 'agent_b',
        type: 'agent',
        agent: agentB,
        ...placement('agent_b'),
        on_reentry: 'continue',
        notes: true,
        verdicts: structuredClone(verdicts),
        prompt:
          'Topic: {{run.input}}\nPeer opening: {{nodes.agent_a.path}}\n\nCritique, refine, and propose alternatives in output.md. Emit --verdict agree if converged, or --verdict reply.',
        reentry_prompt: 'Peer replied:\n{{arrivals}}\n\nRespond in output.md. Emit --verdict agree if converged, or --verdict reply.',
      },
      {
        id: 'synthesize',
        type: 'agent',
        agent: agentA,
        ...(attach ? { target: 'attach', slot: 'agent_a' } : { workspace: 'scratch', session: 'reuse:agent_a' }),
        prompt:
          'The discussion has ended: {{discussion.reason}} (consensus: {{discussion.consensus}}; completed exchanges: {{discussion.exchanges}}).\nLatest arrivals:\n{{arrivals}}\n\nWrite a clean summary (agreements, open disagreements, remaining trade-offs, concrete recommendations) to output.md. If the consensus is unresolved, say so first and set out each position; do not present it as agreed.',
      },
      {
        id: 'gate',
        type: 'gate',
        show: [{ node: 'synthesize' }],
        choices: [
          { id: 'approve', label: 'Accept synthesis' },
          { id: 'another_round', label: 'Run another round', note: 'required' },
          { id: 'stop', label: 'Stop discussion' },
        ],
      },
      {
        id: 'report',
        type: 'report',
        template:
          '# Discussion Report ({{run.id}})\n\n- **Ended:** {{discussion.reason}}\n- **Consensus:** {{discussion.consensus}}\n- **Completed exchanges:** {{discussion.exchanges}}\n- **Synthesis:** {{nodes.synthesize.path}}\n- **Last A:** {{nodes.agent_a.path}}\n- **Last B:** {{nodes.agent_b.path}}\n',
      },
      done(),
      aborted(),
    ],
    edges: [
      edge('start.out', 'agent_a'),
      edge('agent_a.reply', 'agent_b'),
      edge('agent_a.agree', 'synthesize'),
      edge('agent_b.agree', 'synthesize'),
      loop('agent_b.reply', 'agent_a', maxRounds - 1, 'synthesize'), // the first round comes before the loop
      edge('synthesize.done', 'gate'),
      edge('gate.approve', 'report'),
      loop('gate.another_round', 'agent_a', 2, 'blocked'),
      edge('gate.stop', 'aborted'),
      edge('report.out', 'done'),
    ],
  };
}

function panel(coders: string[] | undefined, pk: Picker): Json {
  const list = scaledRoles('panel', pk.defaults(['claude', 'agy', 'codex']), coders);
  const r = new Roster(pk);
  const agents = list.map((c) => r.shared(c));
  return panelGraph(r, agents, () => ({ workspace: 'scratch' }), { agent: r.shared(pk.role('synthesize', 'claude')), workspace: 'scratch' });
}

/**
 * `panel --attach` ("Ask open agents"): every panelist is an open pane bound to its own numbered slot.
 * The synthesis reuses one of those panes unless `--synthesizer new` starts a fresh agent. A reused
 * panelist judges its own answer, so the prompt and the report say which one it is.
 */
function attachedPanel(o: NewOptions, pk: Picker): Json {
  const list = scaledRoles('panel', pk.defaults(['claude', 'agy', 'codex']), o.coders);
  const slots = ids('panel', list.length);
  const beyond = Object.keys(o.roles ?? {}).find((k) => PANEL_SLOT.test(k) && !slots.includes(k));
  if (beyond) throw new NewError(`--role ${beyond}: this panel has ${list.length} open agent${list.length === 1 ? '' : 's'} (${slots.join(', ')}); name one agent per pane with --coders`);
  const by = o.synthesizer ?? 'panel_1';
  if (by !== 'new' && !slots.includes(by)) throw new NewError(`--synthesizer: "${by}" is not one of this panel's open agents (${slots.join(', ')}) or "new"`);
  if (by !== 'new' && o.roles?.synthesize) throw new NewError(`--role synthesize: ${by}'s open agent writes the synthesis; pass --synthesizer new to start a separate one`);
  const r = new Roster(pk);
  const agents = slots.map((id, i) => r.shared(pk.override(id) ?? list[i]!));
  const synth: Json = by === 'new' ? { agent: r.shared(pk.role('synthesize', 'claude')), workspace: 'scratch' } : { agent: agents[slots.indexOf(by)]!, target: 'attach', slot: by };
  return panelGraph(r, agents, (slot) => ({ target: 'attach', slot }), synth, by === 'new' ? null : by);
}

/**
 * One agent combines replies that open agents already gave. `{{run.input}}` holds the task and the quoted
 * replies (engine/runInputs.ts). `--attach`: an open agent does it, never one of those that replied.
 */
function synthesize(coders: string[] | undefined, attach: boolean, pk: Picker): Json {
  const [by] = fixedRoles('synthesize', ['synthesize'], pk.defaults(['claude']), coders);
  const r = new Roster(pk);
  return {
    version: 1,
    name: 'synthesize',
    agents: r.defs,
    nodes: [
      { id: 'start', type: 'start' },
      {
        id: 'synthesize',
        type: 'agent',
        agent: r.shared(pk.override('synthesize') ?? by!),
        ...(attach ? { target: 'attach', slot: 'synthesize' } : { workspace: 'scratch' }),
        prompt:
          'Task: {{run.input}}\n\nThe quoted replies end here. Do the task at the top with them and write the result to output.md: what they agree on, where they disagree and which side has the better evidence, and ranked recommendations. Say which reply each point comes from. Where a reply may be cut off, say what you could not see instead of guessing it.',
      },
      { id: 'report', type: 'report', template: '# Synthesis Report ({{run.id}})\n\n- **Synthesis:** {{nodes.synthesize.path}}\n' },
      done(),
    ],
    edges: [edge('start.out', 'synthesize'), edge('synthesize.done', 'report'), edge('report.out', 'done')],
  };
}

/** `own`: the panelist that also synthesizes. */
function panelGraph(r: Roster, agents: unknown[], placement: (id: string) => Json, synth: Json, own: string | null = null): Json {
  const list = agents;
  const panelists = ids('panel', agents.length);
  return {
    version: 1,
    name: 'panel',
    agents: r.defs,
    nodes: [
      { id: 'start', type: 'start' },
      ...panelists.map((id, i) => ({
        id,
        type: 'agent',
        agent: agents[i],
        ...placement(id),
        prompt: 'Question / review target: {{run.input}}\n\nProvide an independent analysis in output.md.',
      })),
      { id: 'join_panel', type: 'join' },
      {
        id: 'synthesize',
        type: 'agent',
        ...synth,
        prompt: `Question: {{run.input}}\n\nPanel submissions:\n{{arrivals}}\n\nSynthesize consensus points, key disagreements, and ranked recommendations into output.md.${
          own ? ` Say which panelist each point comes from. One of the submissions (${own}) is your own: hold it to the same standard as the others, and do not drop a disagreement with it.` : ''
        }`,
      },
      {
        id: 'report',
        type: 'report',
        template: `# Panel Report ({{run.id}})\n\n- **Synthesis:** {{nodes.synthesize.path}}\n- **Panelists:** ${panelists.map((p) => `{{nodes.${p}.path}}`).join(', ')}\n${own ? `- **Synthesis by:** ${own}, one of the panelists (it judged its own answer too)\n` : ''}`,
      },
      done(),
    ],
    edges: [
      ...panelists.map((p) => edge('start.out', p)),
      ...panelists.map((p) => edge(`${p}.done`, 'join_panel')),
      edge('join_panel.out', 'synthesize'),
      edge('synthesize.done', 'report'),
      edge('report.out', 'done'),
    ],
  };
}

/**
 * `team`, optionally with human gates. Any gate switches to the `gated` wording and name, so the
 * full set `plan,escalate,land` reproduces gated.json:
 * - `plan`: `plan_gate` between planner and coders.
 * - `escalate`: `review_gate` when review loops run out, `test_gate` when tests fail.
 * - `land`: a multi-choice `land_gate` (land / revise / replan / stop) instead of approve/reject.
 */
function team(coders: string[] | undefined, gates: ReadonlySet<GateName>, pk: Picker): Json {
  const list = scaledRoles('team', pk.defaults(['claude', 'agy']), coders);
  const gated = gates.size > 0;
  const planGate = gates.has('plan');
  const escalate = gates.has('escalate');
  const landGate = gates.has('land');
  const n = list.length;
  const coderIds = ids('coder', n);
  const revises = ids('revise', n);
  const subtasks = coderIds.map((c) => `subtasks/${c}.md`);

  // The coders and the reviewer are given the plan, and not the task.
  const agreed = 'Where it matters to more than one subtask, the plan says which signatures are shared, how a failure is reported, whether an index counts from 0 or from 1, and which subtask owns which file. Name the relevant checks in output.md, and copy into it all that the task says about testing, limits as well as a full run that it asks for: the reviewer reads the plan, not the task.';
  const renew = `Write output.md, brief.md, and ${subtasks.join(' + ')} anew, each of them complete and in line with the others: the coders go by these files and no longer by the earlier ones. ${agreed}`;
  const planNow = (id: string) => `Plan: {{nodes.planner.path}}\nSubtask: {{nodes.planner.dir}}/subtasks/${id}.md`;

  const r = new Roster(pk);
  const plannerAgent = r.role('planner', pk.role('planner', 'claude'));
  const coderAgents = list.map((c, i) => r.role(coderIds[i]!, c));
  const reviewerAgent = r.role('reviewer', pk.role('reviewer', 'claude'));

  const branches = coderIds.map((c) => `\`{{nodes.${c}.branch}}\``).join(', ');
  const toCoders = (from: string, max: number, onExhausted: string) => coderIds.map((c) => loop(from, c, max, onExhausted));

  const nodes: Json[] = [
    { id: 'start', type: 'start' },
    {
      id: 'planner',
      type: 'agent',
      agent: plannerAgent,
      workspace: 'scratch',
      writes_brief: true,
      requires_files: subtasks,
      prompt: gated
        ? `Task: {{run.input}}\n\nWrite output.md (plan), brief.md (Context for implementers), and ${subtasks.join(' + ')}.\n\n${agreed}`
        : `Task: {{run.input}}\n\nWrite:\n1. output.md (overall plan)\n2. brief.md (Context for implementers: path + symbol, invariants, build/test commands, ruled-out approaches)\n3. ${andList(subtasks)} (${n === 1 ? 'the implementation subtask' : 'independent, non-overlapping subtasks'}).\n\n${agreed}`,
      reentry_prompt: gated
        ? `Human requested plan revisions.\nFeedback: {{feedback}}\n\n${renew}`
        : `Human requested a revised plan.\nFeedback: {{feedback}}\n\n${renew}`,
    },
  ];
  if (planGate) {
    nodes.push({
      id: 'plan_gate',
      type: 'gate',
      show: [{ node: 'planner' }],
      choices: [
        { id: 'approve', label: 'Approve plan & start coders' },
        { id: 'revise_plan', label: 'Revise plan', note: 'required' },
        { id: 'stop', label: 'Stop' },
      ],
    });
  }
  coderIds.forEach((id, i) => {
    nodes.push({
      id,
      type: 'agent',
      agent: coderAgents[i],
      workspace: 'worktree',
      on_reentry: 'continue',
      notes: true,
      prompt: gated
        ? `${planNow(id)}\n\nImplement cleanly in this worktree and summarize in output.md.`
        : `Plan: {{nodes.planner.path}}\nYour subtask: {{nodes.planner.dir}}/subtasks/${id}.md\n\nImplement your subtask cleanly in this worktree and summarize in output.md.`,
      reentry_prompt: `Revision requested:\n{{arrivals}}\nFeedback: {{feedback}}\n\n${planNow(id)}\n\nRead both again: the latest plan and your assigned subtask are authoritative over earlier notes. Update your implementation and output.md.`,
    });
  });
  const reviseFlags = revises.map((v) => `--verdict ${v}`).join(' / ');
  // It works on the base: the work of the coders is merged only after it.
  const snapshots = `Coder snapshots:\n${coderIds.map((c) => `- ${c}: {{nodes.${c}.ref}}`).join('\n')}`;
  const checks = 'Keep to the limits on testing that the task or the plan sets. Your checkout starts at the base commit, without the work of any coder. Run a check that depends on the changes of a coder only at the snapshot of that coder: in your own checkout, `git checkout --detach <snapshot>`. Leave the worktrees of the coders as they are. A check that needs the work of several coders together is for the integration: run none of these here, and say in output.md what remains unverified. Within this, run the relevant checks that the plan names, and explain any other focused probe that you run. Run a full test suite only where that is asked for explicitly: otherwise name the risk that remains. The tests configured for the integration run after you and stay authoritative.';
  nodes.push(
    { id: 'join_coders', type: 'join' },
    {
      id: 'reviewer',
      type: 'agent',
      agent: reviewerAgent,
      workspace: 'scratch',
      verdicts: { pass: { exclusive: true }, ...Object.fromEntries(revises.map((v) => [v, {}])) },
      prompt: gated
        ? `Plan: {{nodes.planner.path}}\nCoder arrivals:\n{{arrivals}}\n${snapshots}\n\nInspect all diffs. ${checks}\n\nWrite review to output.md and emit --verdict pass or ${reviseFlags}.`
        : `Plan: {{nodes.planner.path}}\nCoder arrivals:\n{{arrivals}}\n${snapshots}\n\nInspect all diffs for correctness, edge cases, and cross-subtask consistency. ${checks}\n\nWrite notes to output.md. Emit --verdict pass, or ${reviseFlags}${n === 2 ? ' (or both)' : n > 2 ? ' (or several)' : ''}.`,
    },
    {
      id: 'integrate',
      type: 'shell',
      cwd: 'integration',
      cmd: 'set -e; refs=$("$REX_WF_BIN" refs join_coders) || exit 1; git reset --hard "$WF_BASE_SHA"; for sha in $refs; do git merge --no-ff --no-edit "$sha"; done',
    },
    {
      id: 'resolve_conflicts',
      type: 'agent',
      agent: reviewerAgent,
      workspace: 'integration',
      prompt: gated
        ? 'Merge conflicts occurred (log: {{nodes.integrate.log}}). Resolve conflicts in this integration worktree, finish merging refs from `"$REX_WF_BIN" refs join_coders`, commit cleanly, and summarize in output.md.'
        : 'Merging coder snapshots hit conflicts (log: {{nodes.integrate.log}}). Resolve all conflicts in this integration worktree, finish merging any remaining refs from `"$REX_WF_BIN" refs join_coders`, commit cleanly, and summarize in output.md.',
    },
  );
  if (escalate) {
    nodes.push({
      id: 'review_gate',
      type: 'gate',
      show: [{ node: 'reviewer' }, ...coderIds.map((c) => ({ node: c, artifact: 'diff' }))],
      choices: [
        { id: 'retry', label: 'Send coders back to fix', note: 'required' },
        { id: 'accept', label: 'Accept diffs & integrate anyway', note: 'optional', confirm: true },
        { id: 'stop', label: 'Stop' },
      ],
    });
  }
  nodes.push(TEST_NODE());
  if (escalate) {
    nodes.push({
      id: 'test_gate',
      type: 'gate',
      show: LAND_SHOW('reviewer'),
      choices: [
        { id: 'retry', label: 'Send coders back to fix', note: 'required' },
        { id: 'retest', label: 'Re-run tests (after manual fix)' },
        { id: 'override', label: 'Override & proceed to land gate', note: 'required', confirm: true },
        { id: 'stop', label: 'Stop' },
      ],
    });
  }
  nodes.push(
    {
      id: 'land_gate',
      type: 'gate',
      show: LAND_SHOW('reviewer'),
      ...(landGate
        ? {
            choices: [
              { id: 'land', label: 'Land it' },
              { id: 'revise', label: 'Revise within plan', note: 'required' },
              { id: 'replan', label: 'Replan shared changes', note: 'required' },
              { id: 'stop', label: 'Stop' },
            ],
          }
        : {}),
      confirm_label: 'Land integrated commits onto {{run.base_branch}}?',
    },
    LAND_NODE(),
    {
      id: 'report',
      type: 'report',
      template: gated
        ? `# Gated Run Complete ({{run.id}})\n\n- **Landed:** \`{{run.approved_sha}}\` on \`{{run.base_branch}}\`\n- **Tests:** {{run.test_status}}\n- **Review:** {{nodes.reviewer.path}}\n- **Diff:** {{run.integration_diff}}\n- **Coder branches:** ${branches}\n`
        : `# Team Run Complete ({{run.id}})\n\n- **Landed:** \`{{run.approved_sha}}\` onto \`{{run.base_branch}}\`\n- **Tests:** {{run.test_status}}\n- **Review:** {{nodes.reviewer.path}}\n- **Integrated diff:** {{run.integration_diff}}\n- **Coder branches:** ${branches}\n`,
    },
    done(),
  );
  // Every gate offers `stop`, so any gate brings the `aborted` end.
  if (gated) nodes.push(aborted());

  const edges: Json[] = [edge('start.out', 'planner')];
  if (planGate) {
    edges.push(
      edge('planner.done', 'plan_gate'),
      ...coderIds.map((c) => edge('plan_gate.approve', c)),
      loop('plan_gate.revise_plan', 'planner', 3, 'blocked'),
      edge('plan_gate.stop', 'aborted'),
    );
  } else {
    edges.push(...coderIds.map((c) => edge('planner.done', c)));
  }
  edges.push(
    ...coderIds.map((c) => edge(`${c}.done`, 'join_coders')),
    edge('join_coders.out', 'reviewer'),
    ...coderIds.map((c, i) => loop(`reviewer.${revises[i]}`, c, 3, escalate ? 'review_gate' : 'blocked')),
  );
  if (escalate) {
    edges.push(...toCoders('review_gate.retry', 2, 'blocked'), edge('review_gate.accept', 'integrate'), edge('review_gate.stop', 'aborted'));
  }
  edges.push(
    edge('reviewer.pass', 'integrate'),
    edge('integrate.ok', 'test'),
    edge('integrate.fail', 'resolve_conflicts'),
    edge('resolve_conflicts.done', 'test'),
    edge('test.ok', 'land_gate'),
  );
  if (escalate) {
    edges.push(
      edge('test.fail', 'test_gate'),
      ...toCoders('test_gate.retry', 2, 'blocked'),
      loop('test_gate.retest', 'test', 3, 'blocked'),
      edge('test_gate.override', 'land_gate'),
      edge('test_gate.stop', 'aborted'),
    );
  }
  if (landGate) {
    edges.push(
      edge('land_gate.land', 'land'),
      ...toCoders('land_gate.revise', 2, 'blocked'),
      loop('land_gate.replan', 'planner', 2, 'blocked'),
      edge('land_gate.stop', 'aborted'),
    );
  } else {
    edges.push(edge('land_gate.approved', 'land'), loop('land_gate.rejected', 'planner', 2, 'blocked'));
  }
  edges.push(edge('land.ok', 'report'), edge('report.out', 'done'));

  return { version: 1, name: gated ? 'gated' : 'team', params: { test_cmd: 'true' }, agents: r.defs, nodes, edges };
}

/**
 * `--plan` puts a scratch `planner` (writes brief.md) between start and the coders.
 */
function race(coders: string[] | undefined, plan: boolean, pk: Picker): Json {
  const list = scaledRoles('race', pk.defaults(['claude', 'agy', 'codex']), coders);
  const r = new Roster(pk);
  const coderIds = ids('coder', list.length);
  const agents = list.map((c) => r.shared(c));
  const judge = r.shared(pk.role('judge', 'claude'));
  const planRef = plan ? 'Plan: {{nodes.planner.path}}\n' : '';
  const nodes: Json[] = [{ id: 'start', type: 'start' }];
  if (plan) {
    nodes.push({
      id: 'planner',
      type: 'agent',
      agent: judge,
      workspace: 'scratch',
      writes_brief: true,
      prompt:
        'Task: {{run.input}}\n\nWrite output.md (a precise implementation spec that every competing coder will follow independently) and brief.md (Context for implementers: path + symbol, invariants, build/test commands, ruled-out approaches).',
    });
  }
  nodes.push(
    ...coderIds.map((id, i) => ({
      id,
      type: 'agent',
      agent: agents[i],
      workspace: 'worktree',
      prompt: `Task: {{run.input}}\n${planRef}\nImplement a clean, well-tested solution in this worktree and summarize in output.md.`,
    })),
    { id: 'join_coders', type: 'join' },
    {
      id: 'judge',
      type: 'agent',
      agent: judge,
      workspace: 'scratch',
      verdicts: { pick: { exclusive: true, requires_data: ['winner'] }, none: { exclusive: true } },
      data_schema: { winner: { type: 'node_ref', of: coderIds } },
      prompt: `Task: {{run.input}}\n${planRef}\nCandidate arrivals:\n{{arrivals}}\n\nCompare all implementations, write your evaluation matrix to output.md, and emit \`--verdict pick --data winner=<${coderIds.join('|')}>\` (or \`--verdict none\` if no candidate is acceptable).`,
    },
    {
      id: 'integrate_winner',
      type: 'shell',
      cwd: 'integration',
      cmd: 'set -e; WIN_REF=$("$REX_WF_BIN" ref "$WF_DATA_JUDGE_WINNER"); git reset --hard "$WF_BASE_SHA"; git merge --no-ff --no-edit "$WIN_REF"',
    },
    TEST_NODE(),
    {
      id: 'land_gate',
      type: 'gate',
      show: LAND_SHOW('judge'),
      choices: [
        { id: 'land', label: 'Land winner' },
        { id: 'stop', label: 'Discard and stop' },
      ],
      confirm_label: 'Land winner ({{nodes.judge.data.winner}}) onto {{run.base_branch}}?',
    },
    LAND_NODE(),
    {
      id: 'report',
      type: 'report',
      template: `# Race Complete ({{run.id}})\n\n- **Winner:** \`{{nodes.judge.data.winner}}\` (landed \`{{run.approved_sha}}\` on \`{{run.base_branch}}\`)\n- **Tests:** {{run.test_status}}\n- **Judge matrix:** {{nodes.judge.path}}\n- **Diff:** {{run.integration_diff}}\n- **Preserved candidates:** ${coderIds.map((c) => `\`{{nodes.${c}.branch}}\``).join(', ')}\n`,
    },
    done(),
    aborted(),
  );
  return {
    version: 1,
    name: 'race',
    params: { test_cmd: 'true' },
    agents: r.defs,
    nodes,
    edges: [
      ...(plan ? [edge('start.out', 'planner'), ...coderIds.map((c) => edge('planner.done', c))] : coderIds.map((c) => edge('start.out', c))),
      ...coderIds.map((c) => edge(`${c}.done`, 'join_coders')),
      edge('join_coders.out', 'judge'),
      edge('judge.pick', 'integrate_winner'),
      edge('judge.none', 'aborted'),
      edge('integrate_winner.ok', 'test'),
      edge('test.ok', 'land_gate'),
      edge('land_gate.land', 'land'),
      edge('land_gate.stop', 'aborted'),
      edge('land.ok', 'report'),
      edge('report.out', 'done'),
    ],
  };
}

/**
 * `--coders` sets the helper pool (`helper_1..N`); `lead` (claude) and `researcher` (agy) keep their
 * defaults unless `--role` names others.
 */
function lead(coders: string[] | undefined, pk: Picker): Json {
  const list = scaledRoles('lead', pk.defaults(['claude', 'agy']), coders);
  const helpers = ids('helper', list.length);
  const r = new Roster(pk);
  const leadAgent = r.role('lead', pk.role('lead', 'claude'));
  const researcherAgent = r.role('researcher', pk.role('researcher', 'agy'));
  const helperAgents = list.map((c, i) => r.role(helpers[i]!, c));
  const dispatch = ['to_research', ...helpers.map((h) => `to_${h}`)];
  return {
    version: 1,
    name: 'lead',
    params: { test_cmd: 'true' },
    agents: r.defs,
    nodes: [
      { id: 'start', type: 'start' },
      {
        id: 'lead',
        type: 'agent',
        agent: leadAgent,
        workspace: 'scratch',
        at: 'integration',
        on_reentry: 'continue',
        writes_brief: true,
        notes: true,
        verdicts: {
          to_research: { requires_files: ['tasks/researcher.md'] },
          ...Object.fromEntries(helpers.map((h) => [`to_${h}`, { requires_files: [`tasks/${h}.md`] }])),
          finish: { exclusive: true },
        },
        prompt: `Goal: {{run.input}}\n\nYou are the head orchestrator. Write brief.md (shared context) and task files under tasks/ for whichever helper(s) you want to dispatch in parallel (${dispatch.join(', ')}), summarize in output.md, and emit those verdicts. Keep persistent plan state in notes.md.`,
        reentry_prompt:
          'Round results integrated onto wf/{{run.id}}/integration:\n{{arrivals}}\nFeedback: {{feedback}}\n\nUpdate notes.md, brief.md (if needed), and output.md. Dispatch the next subset of helpers or emit --verdict finish when ready for tests and landing.',
      },
      {
        id: 'researcher',
        type: 'agent',
        agent: researcherAgent,
        workspace: 'scratch',
        at: 'integration',
        on_reentry: 'continue',
        prompt: 'Lead task: {{nodes.lead.dir}}/tasks/researcher.md\n\nInvestigate and report findings in output.md.',
        reentry_prompt: 'New lead task: {{nodes.lead.dir}}/tasks/researcher.md\n\nInvestigate and update output.md.',
      },
      ...helpers.map((h, i) => ({
        id: h,
        type: 'agent',
        agent: helperAgents[i],
        workspace: 'worktree',
        refresh: 'integration',
        on_reentry: 'continue',
        notes: true,
        prompt: `Lead task: {{nodes.lead.dir}}/tasks/${h}.md\n\nImplement cleanly in this worktree and summarize in output.md.`,
        reentry_prompt: `Worktree refreshed to latest integration. New lead task: {{nodes.lead.dir}}/tasks/${h}.md\n\nImplement and update output.md.`,
      })),
      { id: 'join_round', type: 'join', mode: 'dispatched', dispatcher: 'lead' },
      {
        id: 'round_integrate',
        type: 'shell',
        cwd: 'integration',
        cmd: 'set -e; refs=$("$REX_WF_BIN" refs join_round) || exit 1; for sha in $refs; do git merge --no-ff --no-edit "$sha"; done',
      },
      {
        id: 'round_gate',
        type: 'gate',
        show: ['integration_diff', { node: 'lead' }],
        choices: [
          { id: 'continue', label: 'Allow 8 more rounds', note: 'optional' },
          { id: 'finish', label: 'Proceed to test & land' },
          { id: 'stop', label: 'Stop run' },
        ],
      },
      TEST_NODE(),
      {
        id: 'land_gate',
        type: 'gate',
        show: LAND_SHOW('lead'),
        choices: [
          { id: 'land', label: 'Land it' },
          { id: 'revise', label: 'Send back to lead', note: 'required' },
          { id: 'stop', label: 'Discard and stop' },
        ],
        confirm_label: 'Land lead integration onto {{run.base_branch}}?',
      },
      LAND_NODE(),
      {
        id: 'report',
        type: 'report',
        template:
          '# Lead Run Complete ({{run.id}})\n\n- **Landed:** `{{run.approved_sha}}` on `{{run.base_branch}}`\n- **Tests:** {{run.test_status}}\n- **Lead summary:** {{nodes.lead.path}}\n- **Diff:** {{run.integration_diff}}\n',
      },
      done(),
      aborted(),
    ],
    edges: [
      edge('start.out', 'lead'),
      edge('lead.to_research', 'researcher'),
      ...helpers.map((h) => edge(`lead.to_${h}`, h)),
      edge('lead.finish', 'test'),
      edge('researcher.done', 'join_round'),
      ...helpers.map((h) => edge(`${h}.done`, 'join_round')),
      edge('join_round.out', 'round_integrate'),
      loop('round_integrate.ok', 'lead', 8, 'round_gate'),
      loop('round_gate.continue', 'lead', 4, 'blocked'),
      edge('round_gate.finish', 'test'),
      edge('round_gate.stop', 'aborted'),
      edge('test.ok', 'land_gate'),
      loop('test.fail', 'lead', 3, 'blocked'),
      edge('land_gate.land', 'land'),
      loop('land_gate.revise', 'lead', 2, 'blocked'),
      edge('land_gate.stop', 'aborted'),
      edge('land.ok', 'report'),
      edge('report.out', 'done'),
    ],
  };
}

// ---------------------------------------------------------------------------
// entry points
// ---------------------------------------------------------------------------

function checkCoders(coders: string[] | undefined): void {
  if (coders === undefined) return;
  if (!coders.length) throw new NewError('--coders needs at least one agent');
  for (const c of coders) {
    if (!CODER_NAME_RE.test(c)) {
      throw new NewError(`--coders: "${c}" is not a provider (${PROVIDERS.join(', ')}) or a valid agent name`);
    }
  }
}

function checkRoles(template: LaunchTemplate, opts: NewOptions): void {
  const allowed = [...TEMPLATE_ROLES[template], ...(template === 'panel' && opts.attach ? ['panel_1, panel_2, …'] : [])];
  for (const [k, v] of Object.entries(opts.roles ?? {})) {
    if (!isTemplateRole(template, k, opts)) throw new NewError(`--role: ${template} has no role "${k}" (roles: ${allowed.join(', ')})`);
    if (!CODER_NAME_RE.test(v)) throw new NewError(`--role ${k}: "${v}" is not a provider (${PROVIDERS.join(', ')}) or a valid agent name`);
  }
}

function checkGates(gates: string[]): Set<GateName> {
  const out = new Set<GateName>();
  for (const g of gates) {
    if (!(GATE_NAMES as readonly string[]).includes(g)) throw new NewError(`--gates: unknown gate "${g}" (choose from ${GATE_NAMES.join(', ')})`);
    out.add(g as GateName);
  }
  return out;
}

type AgentNode = Json & { id: string; agent: AgentRef };
const agentNodes = (wf: Json): AgentNode[] => (wf.nodes as (Json & { type: string })[]).filter((n) => n.type === 'agent') as unknown as AgentNode[];

/** The step whose agent does `n` too: the one whose session it goes on in, or that has the same role. Its own id if none. */
function roleOf(wf: Json, n: AgentNode): string {
  if (n.id === 'resolve_conflicts') return 'reviewer';
  const of = typeof n.session === 'string' && n.session.startsWith('reuse:') ? agentNodes(wf).find((x) => x.id === (n.session as string).slice('reuse:'.length)) : undefined;
  return of ? roleOf(wf, of) : n.id;
}

/** `v` in a command to copy, or a gap to fill in where it is no plain word. */
const inHint = (v: string) => (/^[\w.:@+/-]+$/.test(v) && shownValue(v) === v ? v : '…');

/**
 * Which agent rex-wf starts for each role of a launch: the name of one of the user's own, or what rex-wf defines for a provider. For
 * comparing two launches, so the model, effort and profile of single roles are left out. Null: there is no such launch.
 */
export function roleAgents(template: string, { models: _m, efforts: _e, profiles: _p, ...opts }: NewOptions): Map<string, string> | null {
  try {
    const wf = builtWorkflow(template, opts);
    const defs = (wf.agents ?? {}) as Json;
    return new Map(agentNodes(wf).filter((n) => n.target !== 'attach').map((n) => {
      const name = n.agent as string;
      return [n.id, Object.hasOwn(defs, name) ? JSON.stringify(defs[name]) : name];
    }));
  } catch (e) {
    if (e instanceof NewError) return null;
    throw e;
  }
}

/** Puts the settings of single roles into the steps that they are for, and into those that go on in the same session. */
function setRoleSettings(template: string, wf: Json, opts: NewOptions): Json {
  const nodes = agentNodes(wf);
  const free = nodes.filter((n) => n.target !== 'attach' && roleOf(wf, n) === n.id).map((n) => n.id);
  for (const [flag, of, field] of ROLE_SETTINGS) {
    for (const [role, value] of Object.entries(opts[of] ?? {})) {
      const at = `--${flag} ${shownValue(role)}`;
      const n = nodes.find((x) => x.id === role);
      if (!n) throw new NewError(`${at}: ${template} has no role "${shownValue(role)}" (roles: ${free.join(', ') || 'none that rex-wf starts'})`);
      if (n.target === 'attach') throw new NewError(`${at}: this agent runs already in an open pane, with the model, effort and profile that it was started with; change them there`);
      const same = roleOf(wf, n);
      if (same !== role) throw new NewError(`${at}: ${same} does this step too${typeof n.session === 'string' ? ', in the same session' : ''}; use --${flag} ${same}=${inHint(value)}`);
      if (!value.trim() || value.startsWith('-') || /[\x00-\x1f\x7f-\x9f]/.test(value)) throw new NewError(`${at}: "${shownValue(value)}" is no ${flag}`);
      for (const x of nodes) if (roleOf(wf, x) === role) x.agent = { ...(typeof x.agent === 'string' ? { use: x.agent } : x.agent), [field]: value };
    }
  }
  return wf;
}

/** The settings that the agent of a role cannot take. This needs the agents of the repository too, so it is not known before. */
export function roleSettingProblems(wf: Json, opts: RoleSettings, agents: Readonly<Record<string, AgentDefinition>>): { at: string; message: string }[] {
  return Object.entries(opts.efforts ?? {}).flatMap(([role, effort]) => {
    const n = agentNodes(wf).find((x) => x.id === role);
    const provider = n && resolveAgent(n.agent, agents)?.provider;
    if (!provider || effortsOf(provider).length) return [];
    return [{ at: role, message: `--effort ${role}=${shownValue(effort)}: ${provider} takes its effort from a profile only. Put model_reasoning_effort = "${inHint(effort)}" into $CODEX_HOME/<name>.config.toml (~/.codex by default) and pass --profile ${role}=<name>` }];
  });
}

/** Build the workflow JSON for a built-in template. Throws NewError on a bad template, flag or coder list. */
export function generateWorkflow(template: string, opts: NewOptions = {}): Record<string, unknown> {
  return setRoleSettings(template, builtWorkflow(template, opts), opts);
}

function builtWorkflow(template: string, opts: NewOptions): Json {
  if (!isLaunchTemplate(template)) throw new NewError(`unknown template "${template}" (choose from ${TEMPLATE_NAMES.join(', ')})`);
  if (opts.attach && template !== 'discuss' && template !== 'panel' && template !== 'synthesize') throw new NewError(`--attach only applies to discuss and panel (not ${template})`);
  if (opts.synthesizer !== undefined && !(template === 'panel' && opts.attach)) throw new NewError('--synthesizer only applies to panel --attach');
  if (opts.maxRounds !== undefined) {
    if (template !== 'discuss') throw new NewError(`--max-rounds only applies to discuss (not ${template})`);
    checkMaxRounds(opts.maxRounds);
  }
  if (opts.plan && template !== 'race') {
    throw new NewError(`--plan only applies to race (not ${template})${template === 'team' || template === 'gated' ? `; ${template} always has a planner` : ''}`);
  }
  if (opts.gates?.length && template !== 'team') {
    throw new NewError(
      template === 'gated'
        ? '--gates does not apply to gated, the preset for team --gates plan,escalate,land; use team --gates <subset> instead'
        : `--gates only applies to team (not ${template})`,
    );
  }
  checkCoders(opts.coders);
  checkRoles(template, opts);
  if (opts.providers && !opts.providers.length) throw new NewError(`no agent CLI found (${PROVIDERS.join(', ')}) on PATH`);
  const pk = new Picker(opts);
  switch (template) {
    case 'solo':
      return solo(opts.coders, pk);
    case 'pair':
      return pair(opts.coders, pk);
    case 'discuss':
      return discuss(opts.coders, opts.attach === true, opts.maxRounds ?? ROUNDS.dflt, pk);
    case 'panel':
      return opts.attach ? attachedPanel(opts, pk) : panel(opts.coders, pk);
    case 'team':
      return team(opts.coders, checkGates(opts.gates ?? []), pk);
    case 'gated':
      return team(opts.coders, new Set(GATE_NAMES), pk);
    case 'race':
      return race(opts.coders, opts.plan === true, pk);
    case 'lead':
      return lead(opts.coders, pk);
    case 'synthesize':
      return synthesize(opts.coders, opts.attach === true, pk);
  }
}

/**
 * `--param k=v`: set the workflow's param defaults (e.g. test_cmd). Returns the names the workflow
 * does not declare (nothing is set then).
 */
export function setParamDefaults(wf: Record<string, unknown>, params: Readonly<Record<string, string>>): string[] {
  const declared = (wf.params ?? {}) as Record<string, string>;
  const unknown = Object.keys(params).filter((k) => !Object.hasOwn(declared, k));
  if (!unknown.length && Object.keys(params).length) wf.params = { ...declared, ...params };
  return unknown;
}

export const NEW_USAGE = `usage: rex-wf new <${TEMPLATE_NAMES.join('|')}> [--coders claude,agy,...] [--role id=agent]... [--gates plan,escalate,land] [--plan] [--attach [--synthesizer panel_1|...|new]] [--max-rounds n] [--model role=m]... [--effort role=e]... [--profile role=p]... [--param k=v]... [--out <file>] [--force]

  --coders  agents for the coder roles, in order: claude, agy, codex, or the name of an
            agent defined in .rex-wf/agents/<name>.json (panel/team/race/lead: 1..${MAX_CODERS})
            (default: the template's agents, swapping in an installed CLI for a missing one)
  --role    the agent for one role (repeatable): solo worker; pair coder, reviewer;
            discuss agent_a, agent_b; panel synthesize (--attach: panel_1, ...); team/gated planner, reviewer;
            race judge; lead lead, researcher
  --model, --effort, --profile  one setting for one role (repeatable), over that of its agent, e.g.
            --model agent_a=opus --effort agent_a=xhigh --profile agent_b=deep. The role is a step that rex-wf
            starts an agent for, also coder_1, panel_2, helper_1; a step that goes on in its session has the same.
            --profile is a native agent of claude or agy, or a codex profile, which is what sets codex's effort
  --param   default for a workflow param, e.g. --param test_cmd="pnpm test"
  --gates   team only: human gates to add (gated = team --gates plan,escalate,land)
  --plan    race only: add a planner before the competing coders
  --attach  discuss, panel: ask agents already running in open Rex panes. Slots: discuss agent_a,
            agent_b; panel panel_1, panel_2, ... (one per --coders entry). The panes are bound when
            the workflow is run (--bind slot=<block_id>) and never saved
  --synthesizer  panel --attach only: panel_<n> has that open agent also write the synthesis (default
            panel_1; it judges its own answer), new starts a separate agent (needs a Git repository)
  --max-rounds  discuss only: rounds before the synthesis if the agents do not agree (${ROUNDS.min}..${ROUNDS.max}, default ${ROUNDS.dflt};
            a round is one message from each)

  An agent with settings of its own: write .rex-wf/agents/deep.json, e.g. {"provider": "claude", "model": "opus",
  "effort": "xhigh"}, and name it: --role agent_a=deep. Home and the editor have a form for it (the agent of a
  role > new custom agent). new, preview and run take the same flags.

  --out     write to this file (parent folders are created) instead of stdout
  --force   overwrite an existing --out file
`;

export interface NewIO {
  out?: (s: string) => void;
  err?: (s: string) => void;
  cwd?: string;
  /** Repo whose `.rex-wf/agents/` resolves custom agent names (default: git root of cwd, else cwd). */
  repo?: string;
  /** Environment for provider detection (default process.env; tests set REX_WF_PROVIDERS). */
  env?: NodeJS.ProcessEnv;
}

/** `--model`, `--effort` and `--profile` as given, for generateWorkflow. */
export const settingFlags = (v: { model?: string[]; effort?: string[]; profile?: string[] }): RoleSettings =>
  roleSettingsOf(Object.fromEntries(ROLE_SETTINGS.map(([flag, of]) => [of, roleFlags(v[flag], `--${flag}`, { once: true })])));

const splitList = (s: string) => s.split(',').map((x) => x.trim());

function loadRepoAgents(repo: string, warn: (s: string) => void): Record<string, AgentDefinition> {
  const dir = path.join(repo, '.rex-wf', 'agents');
  const out: Record<string, AgentDefinition> = {};
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return out;
  }
  for (const f of files) {
    try {
      const parsed = AgentDefinitionSchema.safeParse(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
      if (parsed.success) out[f.slice(0, -5)] = parsed.data;
      else warn(`warning: .rex-wf/agents/${f}: ${parsed.error.issues.map((i) => i.message).join('; ')}\n`);
    } catch (e) {
      warn(`warning: .rex-wf/agents/${f}: ${(e as Error).message}\n`);
    }
  }
  return out;
}

/** `rex-wf new`: generate, validate, then print or write a workflow. Returns the exit code. */
export async function runNew(args: string[], io: NewIO = {}): Promise<number> {
  const out = io.out ?? ((s: string) => void process.stdout.write(s));
  const err = io.err ?? ((s: string) => void process.stderr.write(s));
  const cwd = io.cwd ?? process.cwd();
  const fail = (msg: string, code: number) => {
    err(`rex-wf new: ${msg}\n`);
    return code;
  };

  let values: { coders?: string; role?: string[]; gates?: string; plan?: boolean; attach?: boolean; synthesizer?: string; 'max-rounds'?: string; model?: string[]; effort?: string[]; profile?: string[]; param?: string[]; out?: string; force?: boolean; help?: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      options: {
        coders: { type: 'string' },
        role: { type: 'string', multiple: true },
        gates: { type: 'string' },
        plan: { type: 'boolean' },
        attach: { type: 'boolean' },
        synthesizer: { type: 'string' },
        'max-rounds': { type: 'string' },
        model: { type: 'string', multiple: true },
        effort: { type: 'string', multiple: true },
        profile: { type: 'string', multiple: true },
        param: { type: 'string', multiple: true },
        out: { type: 'string', short: 'o' },
        force: { type: 'boolean', short: 'f' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (e) {
    return fail(`${(e as Error).message}\n${NEW_USAGE}`, 2);
  }
  if (values.help) {
    out(NEW_USAGE);
    return 0;
  }
  if (positionals.length !== 1) return fail(`expected exactly one template\n${NEW_USAGE}`, 2);
  const template = positionals[0]!;
  if (template === 'synthesize') return fail('synthesize works on replies copied for one launch, so there is no workflow to save: rex-wf replies --out <folder> <block>…, then rex-wf run synthesize --replies <folder>', 2);
  if (values.gates !== undefined && !splitList(values.gates).some(Boolean)) {
    return fail(`--gates needs at least one of ${GATE_NAMES.join(', ')}`, 2);
  }

  let roles: Record<string, string>;
  let params: Record<string, string>;
  let settings: RoleSettings;
  try {
    roles = roleFlags(values.role, '--role');
    settings = settingFlags(values);
    params = kv(values.param, '--param');
  } catch (e) {
    if (e instanceof CliError) return fail(e.message, 2);
    throw e;
  }
  const env = io.env ?? process.env;
  const providers = availableProviders(env);
  const override = providerOverride(env);
  const overrideWarning = providerOverrideWarning(override);
  if (overrideWarning) err(`warning: ${overrideWarning}\n`);
  if (!providers.length) err(`warning: ${noProviderReason(override)}; using the template's default agents\n`);

  let wf: Record<string, unknown>;
  try {
    wf = generateWorkflow(template, {
      coders: values.coders === undefined ? undefined : splitList(values.coders),
      gates: values.gates === undefined ? undefined : splitList(values.gates),
      plan: values.plan,
      attach: values.attach,
      ...(values.synthesizer !== undefined ? { synthesizer: values.synthesizer } : {}),
      ...(values['max-rounds'] !== undefined ? { maxRounds: parseMaxRounds(values['max-rounds']) } : {}),
      ...(providers.length ? { providers } : {}),
      ...(Object.keys(roles).length ? { roles } : {}),
      ...settings,
    });
  } catch (e) {
    if (e instanceof NewError) return fail(e.message, 2);
    throw e;
  }
  const unknownParams = setParamDefaults(wf, params);
  if (unknownParams.length) {
    const declared = Object.keys((wf.params ?? {}) as object);
    return fail(`unknown param ${unknownParams.map((k) => `"${k}"`).join(', ')} (${template} declares: ${declared.join(', ') || 'none'})`, 2);
  }

  const target = values.out === undefined ? null : path.resolve(cwd, values.out);
  if (target && fs.existsSync(target) && !values.force) return fail(`${values.out} already exists (pass --force to overwrite)`, 1);

  const repo = io.repo ?? (await repoRoot(cwd).catch(() => cwd));
  // A profile that was named here has to be here, as for a preview. One in an agent of the user's own may be for another machine.
  const named = new Set(Object.values(settings.profiles ?? {}));
  const isThere = nativeAgentLookup(repo);
  const result = validateWorkflow(wf, { repoAgents: loadRepoAgents(repo, err), forkProviders: FORK_PROVIDERS, nativeAgentExists: (p, name) => !named.has(name) || isThere(p, name) });
  const cannot = roleSettingProblems(wf, settings, result.agents);
  if (cannot.length) return fail(cannot.map((x) => x.message).join('\n'), 2);
  for (const d of result.diagnostics) err(formatDiagnostic(d) + '\n');
  if (!result.ok) {
    const custom = (values.coders === undefined ? [] : splitList(values.coders)).filter((c) => !isProvider(c));
    const hint = custom.length ? ` (define ${custom.map((c) => `.rex-wf/agents/${c}.json`).join(', ')} first)` : '';
    return fail(`generated workflow is invalid; nothing written${hint}`, 1);
  }

  const text = JSON.stringify(wf, null, 2) + '\n';
  if (!target) {
    out(text);
    return 0;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
  out(`wrote ${values.out}\n`);
  return 0;
}
