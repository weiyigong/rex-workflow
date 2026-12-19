import type { Provider } from '../../schema/agents.ts';
import { agyAdapter } from './agy.ts';
import { claudeAdapter } from './claude.ts';
import { codexAdapter } from './codex.ts';
import type { LaunchContext, ProviderAdapter } from './types.ts';

export type { LaunchContext, ProviderAdapter } from './types.ts';

const ADAPTERS: Record<Provider, ProviderAdapter> = {
  claude: claudeAdapter,
  agy: agyAdapter,
  codex: codexAdapter,
};

/**
 * Test hook: `REX_WF_FAKE_AGENT=/abs/script` replaces every provider's launch argv with
 * `[script, pointer]` so end-to-end tests drive real panes without spending model tokens.
 */
export function adapterFor(p: Provider): ProviderAdapter {
  const real = ADAPTERS[p];
  const fake = process.env.REX_WF_FAKE_AGENT;
  if (!fake) return real;
  return {
    ...real,
    binary: fake,
    processNames: [...real.processNames, 'node', 'sh', 'bash', path_basename(fake)],
    launchArgv(ctx: LaunchContext) {
      return [fake, ctx.pointer];
    },
    async usage() {
      return null;
    },
  };
}

function path_basename(p: string): string {
  return p.slice(p.lastIndexOf('/') + 1);
}

/** Session id from the agent's tool-shell environment (captured by `rex-wf done`). Never dumps other env. */
export function sessionIdFromEnv(provider: string | null, env: NodeJS.ProcessEnv): string | null {
  // Only the node's own provider: a parent's CLAUDE_CODE_SESSION_ID can leak into other panes (M0-S8).
  const order: Provider[] = provider && Object.hasOwn(ADAPTERS, provider) ? [provider as Provider] : [];
  for (const p of order) {
    for (const v of ADAPTERS[p].sessionEnvVars) {
      const val = env[v];
      if (val) return val;
    }
  }
  return null;
}

export const FORK_PROVIDERS: Provider[] = (Object.keys(ADAPTERS) as Provider[]).filter((p) => ADAPTERS[p].supportsFork);
