import type { AgentDefinition, Provider } from '../../schema/agents.ts';
import type { Usage } from '../../schema/events.ts';

export interface LaunchContext {
  /** Absolute `rex-wf` launcher path (no spaces). */
  bin: string;
  /** One-line pointer, e.g. `[rex-wf r1:worker:1] Read /abs/prompt.md and follow it.` */
  pointer: string;
  /** `runs/<run>/nodes` — the only extra writable dir an agent gets (never `engine/`). */
  nodesDir: string;
  /** Checkout the agent works in. */
  cwd: string;
  /** Pre-assigned session id when the provider supports it (claude). */
  sessionId: string | null;
  /** Resolved agent definition. */
  agent: AgentDefinition;
  /** Absolute instructions file to pass natively (fresh claude sessions only). */
  instructionsFile: string | null;
  /** Resume an existing session (full flags, never bare). */
  resumeSessionId?: string | null;
  /** Fork from parent session (claude only, after M0-S2). */
  forkFromSessionId?: string | null;
  /** MCP config file exposing `done` (for no-Bash tool sets). */
  mcpDoneConfig?: string | null;
}

/** What an agent may do beyond what the user's own settings of its program allow, or by which rules it asks. */
export interface Grant {
  /** What its program is given for that: `launchArgv` has exactly these, in this order, next to each other. */
  args: string[];
  /** The same in words. */
  says: string;
}

/** The words for what `autoArgs` are. */
export const AUTO = 'works without asking';

/** What of a launch the grants depend on; all of it is known before a run is started, but for the paths. */
export type GrantContext = Pick<LaunchContext, 'bin' | 'nodesDir' | 'cwd' | 'agent' | 'mcpDoneConfig'>;

export interface ProviderAdapter {
  readonly id: Provider;
  /** CLI binary name. */
  readonly binary: string;
  /** What `mode: "auto"` adds to its command line. Without it the agent asks as the user's own settings of it say. */
  readonly autoArgs: readonly string[];
  /** Every grant of a launch, in both modes. `launchArgv` is made from the same ones. */
  grants(ctx: GrantContext): Grant[];
  /** argv (no shell) for a fresh launch / resume / fork. Prompt pointer travels in argv (zero race). */
  launchArgv(ctx: LaunchContext): string[];
  /** Whether resume / fork are supported by this adapter (M0-S1/S2/S4/S5). */
  readonly supportsResume: boolean;
  readonly supportsFork: boolean;
  /** Pre-assign session ids at launch (claude `--session-id`). */
  readonly preassignsSessionId: boolean;
  /** Env var names carrying the session id inside the agent's tool shells. */
  readonly sessionEnvVars: readonly string[];
  /** Whether instructions are routed natively (claude: --append-system-prompt-file on fresh sessions). */
  readonly nativeInstructions: boolean;
  /** Instruction files the CLI loads natively from the repo (M0-S7); others get bridged in the Context Pack. */
  readonly nativeInstructionFiles: readonly string[];
  /** Foreground process names that mean "the agent is running in this pane". */
  readonly processNames: readonly string[];
  /** Per-session token usage, or null when unavailable (M0-S9). */
  usage(sessionId: string, cwd: string, sinceIso?: string | null): Promise<Usage | null>;
  /** Discover installed native agent / profile names (validation + the editor's lists); null = cannot tell. */
  nativeAgents(repo: string): string[] | null;
}
