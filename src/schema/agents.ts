import { z } from 'zod';

/** Built-in provider adapters shipped in v1 (SPEC §2.2). */
export const PROVIDERS = ['claude', 'agy', 'codex'] as const;
export const ProviderSchema = z.enum(PROVIDERS);
export type Provider = z.infer<typeof ProviderSchema>;

/** Effort values each provider accepts (SPEC §2.2 table). `codex` takes effort via its profile only. */
export const PROVIDER_EFFORTS: Record<Provider, readonly string[]> = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  agy: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
  codex: [],
};

/** The efforts of a provider named in a file; none for a name that is no provider (a typo). */
export function effortsOf(provider: unknown): readonly string[] {
  return PROVIDERS.includes(provider as Provider) ? PROVIDER_EFFORTS[provider as Provider] : [];
}

/** Providers whose adapter can enforce `tools` / `disallowed_tools` / `mcp_config` in v1. */
export const TOOL_ENFORCING_PROVIDERS: readonly Provider[] = ['claude'];

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const AgentDefinitionSchema = z.strictObject({
  provider: ProviderSchema,
  native: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  mode: z.enum(['auto', 'manual']).default('auto'),
  instructions: z.string().optional(),
  instructions_file: z.string().min(1).optional(),
  /** Environment variable NAMES only (forwarded like `rex --env NAME`); never values. */
  env: z
    .array(z.string().regex(ENV_NAME, 'env takes variable names only (no "=" or values)'))
    .default([]),
  tools: z.array(z.string().min(1)).optional(),
  disallowed_tools: z.array(z.string().min(1)).optional(),
  mcp_config: z.array(z.string().min(1)).default([]),
  setting_sources: z.string().nullable().default(null),
  extra_args: z.array(z.string()).default([]),
  /** Optional free-form canvas metadata. */
  ui: z.record(z.string(), z.unknown()).optional(),
});
export type AgentDefinition = z.infer<typeof AgentDefinitionSchema>;
export type AgentDefinitionInput = z.input<typeof AgentDefinitionSchema>;

/** Scalar fields a node may override on a named agent (overrides replace, never deep-merge). */
export const AGENT_SCALAR_OVERRIDE_KEYS = [
  'native',
  'model',
  'effort',
  'mode',
  'instructions',
  'instructions_file',
] as const;

export const AgentOverrideSchema = z.strictObject({
  use: z.string().min(1),
  native: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  mode: z.enum(['auto', 'manual']).optional(),
  instructions: z.string().optional(),
  instructions_file: z.string().min(1).optional(),
});
export type AgentOverride = z.infer<typeof AgentOverrideSchema>;

export const AgentRefSchema = z.union([z.string().min(1), AgentOverrideSchema]);
export type AgentRef = z.infer<typeof AgentRefSchema>;

/** Launch-only fields that are rejected on `target: "attach"` nodes (SPEC §2.2 attach-node rule). */
export const LAUNCH_ONLY_FIELDS = [
  'native',
  'model',
  'effort',
  'mode',
  'tools',
  'disallowed_tools',
  'mcp_config',
  'extra_args',
] as const;

export function agentRefName(ref: AgentRef): string {
  return typeof ref === 'string' ? ref : ref.use;
}

/** Resolve a node's agent reference against the merged agent map. Returns undefined if the name is unknown. */
export function resolveAgent(
  ref: AgentRef,
  agents: Readonly<Record<string, AgentDefinition>>,
): AgentDefinition | undefined {
  const base = agents[agentRefName(ref)];
  if (!base || typeof ref === 'string') return base;
  const merged: AgentDefinition = { ...base };
  for (const key of AGENT_SCALAR_OVERRIDE_KEYS) {
    const value = ref[key];
    if (value !== undefined) (merged as Record<string, unknown>)[key] = value;
  }
  // An override of one instructions source replaces the other.
  if (ref.instructions !== undefined) delete merged.instructions_file;
  if (ref.instructions_file !== undefined) delete merged.instructions;
  return merged;
}

/**
 * Launch settings that must match for `session: "reuse:<node>"` (SPEC §2.5). A reusing node only gets a
 * prompt sent into the existing pane, so everything enforced at launch — permission mode, tool sets and
 * denials, MCP servers, setting sources, forwarded env names, extra CLI args — must already be identical.
 * Set-like lists are normalized (order, duplicates, empty ≡ unset); `mcp_config` and `extra_args` are
 * order-sensitive CLI arguments and compared as given.
 */
export function launchSignature(def: AgentDefinition): string {
  const set = (xs: readonly string[] | undefined) => (xs?.length ? [...new Set(xs)].sort() : null);
  return JSON.stringify([
    def.provider,
    def.model ?? null,
    def.native ?? null,
    def.mode,
    def.effort ?? null,
    set(def.tools),
    set(def.disallowed_tools),
    def.mcp_config,
    def.setting_sources,
    set(def.env),
    def.extra_args,
  ]);
}

/**
 * Whether a tool-enforcing (claude) definition keeps a way to run `rex-wf done` — the Bash tool, which
 * the adapter pre-approves for `<bin> done`. `--tools` limits the available tool set (so Bash must be in
 * it, or the list must be `default`), and a blanket Bash denial removes it.
 */
export function canRunDone(def: AgentDefinition): boolean {
  if (!TOOL_ENFORCING_PROVIDERS.includes(def.provider)) return true;
  const tools = def.tools ?? [];
  if (tools.length && !tools.some((t) => t === 'Bash' || t === 'default')) return false;
  return !(def.disallowed_tools ?? []).some((t) => /^Bash(\(\s*(\*|:\*)?\s*\))?$/.test(t.trim()));
}
