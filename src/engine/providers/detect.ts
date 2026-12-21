import fs from 'node:fs';
import path from 'node:path';
import { PROVIDERS, type Provider } from '../../schema/agents.ts';
import { agyAdapter } from './agy.ts';
import { claudeAdapter } from './claude.ts';
import { codexAdapter } from './codex.ts';

/**
 * Which agent CLIs this machine can launch: a PATH scan for each adapter's binary (no exec, so it
 * is fast and side-effect free). The PATH is the caller's: Lua runs the CLI with the same
 * environment the panes get, so the scan sees what a launched pane will see.
 *
 * Overrides (tests, and users who want to steer the defaults):
 * - `REX_WF_PROVIDERS=codex,agy`: exactly these count as installed (path null); `none` = no provider.
 *   Names are case-insensitive, separated by commas or spaces; unknown names are ignored
 *   (providerOverride reports them).
 * - `REX_WF_FAKE_AGENT` (the e2e fake agent) with no REX_WF_PROVIDERS: every provider is installed.
 */

export interface ProviderProbe {
  provider: Provider;
  installed: boolean;
  path: string | null;
}

const BINARIES: Record<Provider, string> = { claude: claudeAdapter.binary, agy: agyAdapter.binary, codex: codexAdapter.binary };

/**
 * The PATH directories a provider is looked up in: absolute ones only. Empty and relative entries
 * name whatever the current directory happens to be (a pane's worktree, which agents write to), so
 * detection ignores them, and a run hands its panes the same filtered PATH (absolutePath).
 */
export function absolutePathDirs(envPath: string | undefined | null): string[] {
  return (envPath ?? '').split(path.delimiter).filter((dir) => dir !== '' && path.isAbsolute(dir));
}

/** `envPath` without its empty and relative entries (what detectProviders searched); null if none is left. */
export function absolutePath(envPath: string | undefined | null): string | null {
  const dirs = absolutePathDirs(envPath);
  return dirs.length ? dirs.join(path.delimiter) : null;
}

export function onPath(binary: string, envPath: string | undefined): string | null {
  for (const dir of absolutePathDirs(envPath)) {
    const file = path.join(dir, binary);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {
      /* not here */
    }
  }
  return null;
}

export interface ProviderOverride {
  /** The variable as set (trimmed). */
  raw: string;
  /** Known providers it names, in PROVIDERS order. */
  providers: Provider[];
  /** Names that are neither a provider nor `none`, as written. */
  unknown: string[];
}

/** `REX_WF_PROVIDERS` parsed, or null when it is unset or blank (detection scans PATH then). */
export function providerOverride(env: NodeJS.ProcessEnv = process.env): ProviderOverride | null {
  const raw = env.REX_WF_PROVIDERS?.trim();
  if (!raw) return null;
  const names = raw.split(/[\s,]+/).filter(Boolean);
  const lower = new Set(names.map((n) => n.toLowerCase()));
  return {
    raw,
    providers: PROVIDERS.filter((p) => lower.has(p)),
    unknown: names.filter((n) => n.toLowerCase() !== 'none' && !(PROVIDERS as readonly string[]).includes(n.toLowerCase())),
  };
}

/** What to say about a REX_WF_PROVIDERS that names something unknown (null when it is fine or unset). */
export function providerOverrideWarning(o: ProviderOverride | null): string | null {
  if (!o?.unknown.length) return null;
  return `REX_WF_PROVIDERS=${JSON.stringify(o.raw)}: ignoring ${o.unknown.map((n) => `"${n}"`).join(', ')} (known: ${PROVIDERS.join(', ')}, or none)`;
}

/** Why no provider counts as installed: the override names none, or none is on PATH. */
export function noProviderReason(o: ProviderOverride | null): string {
  return o ? `REX_WF_PROVIDERS=${JSON.stringify(o.raw)} names no known agent CLI (${PROVIDERS.join(', ')})` : `no agent CLI found on PATH: ${PROVIDERS.join(', ')}`;
}

export function detectProviders(env: NodeJS.ProcessEnv = process.env): ProviderProbe[] {
  const forced = providerOverride(env);
  if (forced) return PROVIDERS.map((provider) => ({ provider, installed: forced.providers.includes(provider), path: null }));
  const fake = !!env.REX_WF_FAKE_AGENT;
  return PROVIDERS.map((provider) => {
    const found = onPath(BINARIES[provider], env.PATH);
    return { provider, installed: fake || found !== null, path: found };
  });
}

/** Installed providers in PROVIDERS order (the generator's preference order). */
export function availableProviders(env: NodeJS.ProcessEnv = process.env): Provider[] {
  return detectProviders(env)
    .filter((p) => p.installed)
    .map((p) => p.provider);
}
