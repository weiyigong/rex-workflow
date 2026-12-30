import type { Provider } from '../../schema/agents.ts';
import { detectProviders } from './detect.ts';
import { adapterFor } from './index.ts';

/** Whether the provider's CLI is on the real PATH (REX_WF_PROVIDERS and the fake agent aside). */
const onRealPath = (provider: Provider): boolean => !!detectProviders({ PATH: process.env.PATH }).find((d) => d.provider === provider)?.path;

/**
 * Whether a native agent or profile is there, for `validateWorkflow`; true also where that cannot be told. Claude and Codex
 * read their config files, so they are checked whatever REX_WF_PROVIDERS says. Agy lists its agents by running `agy agents`,
 * which needs agy really on PATH; the e2e fake agent has none to list.
 */
export function nativeAgentLookup(repo: string): (provider: Provider, name: string) => boolean {
  const cache = new Map<Provider, string[] | null>();
  return (provider, name) => {
    if (process.env.REX_WF_FAKE_AGENT) return true;
    if (provider === 'agy' && !onRealPath('agy')) return true;
    if (!cache.has(provider)) cache.set(provider, adapterFor(provider).nativeAgents(repo));
    return cache.get(provider)?.includes(name) ?? true;
  };
}
