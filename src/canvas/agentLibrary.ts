/**
 * The agent library both the editor and Home choose from: the workflow's own agents, the project's
 * `.rex-wf/agents/*.json`, and each provider's default and installed native agents/profiles.
 */
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from '../engine/fsutil.ts';
import { adapterFor } from '../engine/providers/index.ts';
import { type AgentDefinition, type AgentDefinitionInput, AgentDefinitionSchema, PROVIDERS, PROVIDER_EFFORTS, type Provider, TOOL_ENFORCING_PROVIDERS } from '../schema/agents.ts';

export type AgentGroup = 'workflow' | 'project' | Provider;

export interface AgentEntry {
  group: AgentGroup;
  /** Name to store in a node's `agent` field (or a template role). */
  name: string;
  provider: Provider | null;
  /** Second column: provider, native agent, model. */
  detail: string;
  /** Native entries: the installed agent/profile name. */
  native?: string;
  /** Provider defaults and natives: the definition to add when the name is not defined yet. */
  def?: AgentDefinitionInput;
}

export const GROUP_TITLE: Record<AgentGroup, string> = {
  workflow: 'This workflow',
  project: 'Project library (.rex-wf/agents)',
  claude: 'Claude',
  codex: 'Codex',
  agy: 'Agy',
};

/** Same names `--role` / `--coders` accept. */
export const AGENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

type SomeDef = { provider?: string; native?: string; model?: string; effort?: string };

const detailOf = (d: SomeDef) => [d.provider ?? '?', d.native, d.model, d.effort].filter(Boolean).join(' · ');
const providerOf = (d: SomeDef) => ((PROVIDERS as readonly string[]).includes(d.provider ?? '') ? (d.provider as Provider) : null);

/** A provider's plain definition (codex takes its effort from the profile). */
export function defaultDef(provider: Provider): AgentDefinitionInput {
  return provider === 'codex' ? { provider } : { provider, effort: 'high' };
}

/**
 * Another provider for `def`: native agent, model and effort belong to the old one and go; the rest stays
 * (role, permissions, tool limits, which `toolProblem` then judges).
 */
export function switchProvider(def: AgentDefinitionInput, provider: Provider): AgentDefinitionInput {
  if (def.provider === provider) return def;
  const { native: _n, model: _m, effort: _e, ...rest } = def;
  return { ...rest, ...defaultDef(provider) };
}

/** What a provider calls an agent installed for it: codex has profiles, which also set the effort. */
export const nativeWord = (provider: string | undefined) => (provider === 'codex' ? 'profile' : 'native agent');

/** Whether an agent may act without asking, as every form words it. */
export const PERMISSIONS = [
  { value: 'auto', label: 'Automatic' },
  { value: 'manual', label: 'Manual' },
] as const;

export type NativeAgents = (provider: Provider) => string[];

/** Installed native agents of a provider; [] when they cannot be listed. */
export function installedAgents(repo: string): NativeAgents {
  return (provider) => {
    try {
      return [...(adapterFor(provider).nativeAgents(repo) ?? [])].sort((a, b) => a.localeCompare(b));
    } catch {
      return [];
    }
  };
}

/** Every agent there is to pick, grouped; none is left out. */
export function agentEntries(o: { workflow?: Record<string, SomeDef>; project?: Record<string, SomeDef>; natives: NativeAgents; installed?: (provider: Provider) => boolean }): AgentEntry[] {
  const out: AgentEntry[] = [];
  const workflow = o.workflow ?? {};
  const known = { ...o.project, ...workflow };
  for (const [name, d] of Object.entries(workflow)) out.push({ group: 'workflow', name, provider: providerOf(d), detail: detailOf(d) });
  for (const [name, d] of Object.entries(o.project ?? {})) if (!Object.hasOwn(workflow, name)) out.push({ group: 'project', name, provider: providerOf(d), detail: detailOf(d) });
  for (const provider of ['claude', 'codex', 'agy'] as const) {
    // A definition that already has the provider's name is that entry.
    const missing = o.installed && !o.installed(provider) ? ' · not installed' : '';
    if (!Object.hasOwn(known, provider)) out.push({ group: provider, name: provider, provider, detail: `default${missing}`, def: defaultDef(provider) });
    for (const native of o.natives(provider)) {
      let name = `${provider}_${native.replace(/[^A-Za-z0-9_.-]/g, '_')}`;
      const same = known[name];
      if (same?.provider === provider && same.native === native) continue; // listed above, by that name
      for (let i = 2; Object.hasOwn(known, name) || out.some((e) => e.name === name); i++) name = `${provider}_${native.replace(/[^A-Za-z0-9_.-]/g, '_')}_${i}`;
      out.push({ group: provider, name, provider, native, detail: `native ${provider === 'codex' ? 'profile' : 'agent'}${missing}`, def: { provider, native } });
    }
  }
  return out;
}

/** Entries matching every word typed (in the name, the native name, the provider, the model or the group). */
export function searchAgents(entries: readonly AgentEntry[], query: string): AgentEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return entries.filter((e) => {
    const text = `${e.name} ${e.native ?? ''} ${e.provider ?? ''} ${e.detail} ${GROUP_TITLE[e.group]}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

// ---------------------------------------------------------------------------
// .rex-wf/agents/<name>.json
// ---------------------------------------------------------------------------

export function agentFile(repo: string, name: string): string {
  return path.join(repo, '.rex-wf', 'agents', `${name}.json`);
}

/** The definition as written in the project library, every field kept; null when there is none. */
export function readProjectAgent(repo: string, name: string): AgentDefinitionInput | null {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(agentFile(repo, name), 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`.rex-wf/agents/${name}.json: ${(e as Error).message}`);
  }
  const r = AgentDefinitionSchema.safeParse(raw);
  if (!r.success) throw new Error(`.rex-wf/agents/${name}.json: ${r.error.issues.map((i) => i.message).join('; ')}`);
  return raw as AgentDefinitionInput;
}

/** Every readable project agent (a broken file is skipped: it must not hide the others). */
export function projectAgents(repo: string): Record<string, AgentDefinition> {
  const out: Record<string, AgentDefinition> = {};
  let files: string[] = [];
  try {
    files = fs.readdirSync(path.join(repo, '.rex-wf', 'agents')).filter((f) => f.endsWith('.json')).sort();
  } catch {
    return out;
  }
  for (const f of files) {
    try {
      const r = AgentDefinitionSchema.safeParse(JSON.parse(fs.readFileSync(path.join(repo, '.rex-wf', 'agents', f), 'utf8')));
      if (r.success) out[f.slice(0, -5)] = r.data;
    } catch {
      /* unreadable: skipped */
    }
  }
  return out;
}

/** Tool restrictions `def` keeps that its provider cannot enforce (no run would accept them), or null. */
export function toolProblem(def: AgentDefinitionInput): string | null {
  const kept = (['tools', 'disallowed_tools'] as const).filter((k) => def[k]?.length);
  if (!kept.length || TOOL_ENFORCING_PROVIDERS.includes(def.provider)) return null;
  return `${def.provider} cannot enforce its ${kept.join('/')}: only ${TOOL_ENFORCING_PROVIDERS.join(', ')} can`;
}

/** Why `name` / `def` cannot be a project agent, or null. */
export function agentProblem(name: string, def: AgentDefinitionInput): string | null {
  if (!AGENT_NAME_RE.test(name)) return 'name: letters, digits, _ . - (up to 64, starting with a letter or digit)';
  if ((PROVIDERS as readonly string[]).includes(name)) return `"${name}" is a provider; choose another name`;
  const r = AgentDefinitionSchema.safeParse(def);
  if (!r.success) return r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
  if (def.instructions !== undefined && def.instructions_file !== undefined) return 'set either instructions or instructions_file, not both';
  const efforts = PROVIDER_EFFORTS[def.provider];
  if (def.effort !== undefined && efforts.length && !efforts.includes(def.effort)) return `effort for ${def.provider}: ${efforts.join(', ')}`;
  return toolProblem(def);
}

/** Write `.rex-wf/agents/<name>.json`. Refuses to replace another definition unless `overwrite`. */
export function saveProjectAgent(repo: string, name: string, def: AgentDefinitionInput, o: { overwrite?: boolean } = {}): string {
  const bad = agentProblem(name, def);
  if (bad) throw new Error(bad);
  const file = agentFile(repo, name);
  if (!o.overwrite && fs.existsSync(file)) throw new Error(`.rex-wf/agents/${name}.json already exists`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify(def, null, 2) + '\n');
  return file;
}
