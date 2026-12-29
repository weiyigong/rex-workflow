import { z } from 'zod';
import { AgentDefinitionSchema, AgentRefSchema } from './agents.ts';
import { PROTOCOL_VERSION } from './ipc.ts';

/** SPEC §2.3 node id grammar. `integration` is reserved. */
export const NODE_ID_RE = /^[a-z][a-z0-9_]{0,31}$/;
export const RESERVED_NODE_IDS = ['integration'] as const;
/** Verdict / gate-choice ids become ports and env-var fragments, so they share a conservative grammar. */
export const PORT_ID_RE = /^[a-z][a-z0-9_]{0,31}$/;

const NodeId = z.string().regex(NODE_ID_RE, 'node id must match ^[a-z][a-z0-9_]{0,31}$');
const PortId = z.string().regex(PORT_ID_RE, 'port id must match ^[a-z][a-z0-9_]{0,31}$');
const Ui = z.record(z.string(), z.unknown()).optional();
const noNul = (s: string) => !s.includes('\0');
const RelPath = z
  .string()
  .min(1)
  .refine(noNul, 'must not contain NUL')
  .refine((p) => !p.startsWith('/') && !p.split('/').includes('..'), 'must be a relative path inside the iteration folder');

/**
 * `schema`, which has names of the file's own as keys, but no `__proto__`, as JSON can hold one: zod would leave
 * that out without a word, and what the file declares would not be what runs.
 */
export function noProto<S extends z.ZodType>(schema: S): S {
  const checked = z.preprocess((v, ctx) => {
    if (typeof v === 'object' && v !== null && Object.hasOwn(v, '__proto__')) ctx.addIssue({ code: 'custom', path: ['__proto__'], message: '"__proto__" cannot be a name here' });
    return v;
  }, schema);
  return checked as unknown as S; // what may go in is the same
}

export const VerdictSpecSchema = z.strictObject({
  exclusive: z.boolean().default(false),
  requires_data: z.array(z.string().min(1)).default([]),
  requires_files: z.array(RelPath).default([]),
});
export type VerdictSpec = z.infer<typeof VerdictSpecSchema>;

/**
 * One field of what a step reports. Whatever its type, a run keeps its value as text (`{{nodes.<id>.data.<key>}}`,
 * `$WF_DATA_<ID>_<KEY>`): a number as JavaScript writes it, a boolean as `true` or `false`.
 */
export const DataFieldSchema = z
  .strictObject({
    type: z.enum(['string', 'number', 'boolean', 'node_ref']),
    of: z.array(z.string()).optional(),
  })
  .refine((f) => !f.of || f.type === 'string' || f.type === 'node_ref', { path: ['of'], message: 'of lists the texts or steps to choose from: a number or boolean has none' });
export type DataField = z.infer<typeof DataFieldSchema>;
/** Keys that `shell` steps may report: they become parts of variable names. */
export const DATA_KEY_RE = /^[a-z][a-z0-9_]{0,31}$/;

const PackItem = z.enum(['instruction_bridge', 'repo_map', 'brief', 'arrivals']);
export type PackItemName = z.infer<typeof PackItem>;

const base = { id: NodeId, label: z.string().optional(), ui: Ui };

export const StartNodeSchema = z.strictObject({ ...base, type: z.literal('start') });

export const AgentNodeSchema = z.strictObject({
  ...base,
  type: z.literal('agent'),
  agent: AgentRefSchema,
  target: z.enum(['spawn', 'attach']).default('spawn'),
  slot: z.string().regex(NODE_ID_RE).optional(),
  workspace: z.enum(['worktree', 'scratch', 'integration', 'shared']).optional(),
  at: z.string().optional(),
  refresh: z.enum(['none', 'integration']).optional(),
  session: z
    .string()
    .regex(/^(new|reuse:[a-z][a-z0-9_]{0,31}|fork:[a-z][a-z0-9_]{0,31})$/, 'session must be "new", "reuse:<node>" or "fork:<node>"')
    .optional(),
  on_reentry: z.enum(['continue', 'fresh']).default('continue'),
  pack: z.union([z.boolean(), z.array(PackItem)]).default(true),
  writes_brief: z.boolean().default(false),
  notes: z.boolean().optional(),
  prompt: z.string().min(1),
  reentry_prompt: z.string().min(1).optional(),
  verdicts: noProto(z.union([z.array(PortId).min(1), z.record(PortId, VerdictSpecSchema)])).optional(),
  data_schema: noProto(z.record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), DataFieldSchema)).optional(),
  requires_files: z.array(RelPath).default([]),
  quiet_after_sec: z.number().int().min(0).default(600),
});

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Why a `shell` step may not set env var `name`, or null. The engine's own names carry facts of the run. */
export function envNameProblem(name: string): string | null {
  if (!ENV_NAME_RE.test(name)) return `"${name}" is not an environment variable name (letters, digits and _, not starting with a digit)`;
  if (name === '__proto__') return '"__proto__" cannot be a name here';
  return /^(REX_)?WF_/.test(name) ? `${name} is set by rex-wf: WF_… and REX_WF_… names are reserved` : null;
}

/** Runs either `cmd` (a shell reads it) or `argv` (no shell: each element reaches the program as it is). */
export const ShellNodeSchema = z
  .strictObject({
    ...base,
    type: z.literal('shell'),
    cmd: z.string().min(1).refine(noNul, 'must not contain NUL').optional(),
    argv: z.array(z.string().refine(noNul, 'must not contain NUL')).min(1, 'argv needs at least the program to run').optional(),
    cwd: z
      .string()
      .regex(/^(repo|integration|run|iteration|worktree:[a-z][a-z0-9_]{0,31})$/, 'cwd must be "repo", "integration", "run", "iteration" or "worktree:<node>"')
      .default('repo'),
    subdir: z
      .string()
      .min(1)
      .refine((p) => noNul(p) && !p.startsWith('/') && !p.split('/').includes('..'), 'must be a relative path without ".." (a folder under cwd)')
      .optional(),
    env: z.record(z.string(), z.string().refine(noNul, 'must not contain NUL')).optional(),
    role: z.enum(['normal', 'test', 'land']).default('normal'),
    timeout_sec: z.number().int().positive().default(600),
    /** `json`: after exit 0, what the command wrote to `$WF_RESULT_FILE` says where the run goes on and with which data. */
    result_mode: z.enum(['exit_code', 'json']).default('exit_code'),
    verdicts: noProto(z.union([z.array(PortId).min(1), z.record(PortId, VerdictSpecSchema)])).optional(),
    data_schema: noProto(z.record(z.string().regex(DATA_KEY_RE, 'a data key must match ^[a-z][a-z0-9_]{0,31}$'), DataFieldSchema)).optional(),
  })
  .superRefine((n, ctx) => {
    const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message });
    if (n.cmd !== undefined && n.argv !== undefined) issue(['argv'], 'a shell step has either cmd or argv, not both');
    if (n.cmd === undefined && n.argv === undefined) issue(['cmd'], 'a shell step needs cmd (a command line) or argv (a program and its arguments)');
    if (n.argv?.[0] !== undefined && !n.argv[0].trim()) issue(['argv', 0], 'argv[0] is the program to run: it cannot be empty');
    else if (n.argv?.[0]?.startsWith('-')) issue(['argv', 0], 'argv[0] is the program to run: it cannot start with "-"');
    for (const name of Object.keys(n.env ?? {})) {
      const bad = envNameProblem(name);
      if (bad) issue(['env', name], bad);
    }
  });

export const JoinNodeSchema = z.strictObject({
  ...base,
  type: z.literal('join'),
  mode: z.enum(['all', 'dispatched']).default('all'),
  dispatcher: NodeId.optional(),
});

export const GateChoiceSchema = z.strictObject({
  id: PortId,
  label: z.string().min(1),
  note: z.enum(['none', 'optional', 'required']).default('none'),
  confirm: z.boolean().optional(),
  key: z.string().length(1).optional(),
});
export type GateChoice = z.infer<typeof GateChoiceSchema>;

export const GateShowSchema = z.union([
  z.literal('integration_diff'),
  z.strictObject({ node: NodeId, artifact: z.enum(['output', 'diff', 'log']).default('output') }),
]);
export type GateShow = z.infer<typeof GateShowSchema>;

export const DEFAULT_GATE_CHOICES: GateChoice[] = [
  { id: 'approved', label: 'Approve', note: 'none', key: 'y' },
  { id: 'rejected', label: 'Reject', note: 'optional', key: 'n' },
];

export const GateNodeSchema = z.strictObject({
  ...base,
  type: z.literal('gate'),
  show: z.array(GateShowSchema).default([]),
  choices: z.array(GateChoiceSchema).min(1).optional(),
  confirm_label: z.string().optional(),
});

export const ReportNodeSchema = z.strictObject({
  ...base,
  type: z.literal('report'),
  template: z.string().min(1),
});

/** What a `wait` step waits for, by the name its sender knows it by. */
export const SIGNAL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;

/** Waits until `rex-wf signal` says that something outside has happened. It has no pane and no process. */
export const WaitNodeSchema = z.strictObject({
  ...base,
  type: z.literal('wait'),
  signal: z.string().min(1).max(64).regex(SIGNAL_NAME_RE, 'signal must be 1 to 64 letters, digits, ".", "_", ":" or "-", starting with a letter or digit'),
  /** Seconds from its start until it leaves on `timeout`; 0: it waits for as long as it takes. */
  timeout_sec: z.number().int().min(0).default(0),
  data_schema: noProto(z.record(z.string().regex(DATA_KEY_RE, 'a data key must match ^[a-z][a-z0-9_]{0,31}$'), DataFieldSchema)).optional(),
});

export const EndNodeSchema = z.strictObject({
  ...base,
  type: z.literal('end'),
  outcome: z.enum(['completed', 'stopped', 'failed']).default('completed'),
});

export const WorkflowNodeSchema = z.discriminatedUnion('type', [
  StartNodeSchema,
  AgentNodeSchema,
  ShellNodeSchema,
  JoinNodeSchema,
  GateNodeSchema,
  ReportNodeSchema,
  WaitNodeSchema,
  EndNodeSchema,
]);

export const WorkflowEdgeSchema = z.strictObject({
  from: z.string().regex(/^[a-z][a-z0-9_]{0,31}\.[a-z][a-z0-9_]{0,31}$/, 'edge.from must be "<node>.<port>"'),
  to: NodeId,
  loop: z.boolean().default(false),
  max_traversals: z.number().int().positive().optional(),
  on_exhausted: z.string().optional(),
  label: z.string().optional(),
  ui: Ui,
});

const checkoutParts = (rel: string): string[] => rel.split('/').filter((p) => p !== '' && p !== '.');

/**
 * Why `rel` cannot be under `workspace_setup.copy_untracked`, or null: it names a file or folder of the checkout, by its
 * path from there. Whether it really leads there is looked at when it is copied (`setupCheckout`).
 */
export function checkoutPathProblem(rel: string): string | null {
  const parts = checkoutParts(rel);
  if (!noNul(rel)) return 'must not contain NUL';
  if (rel.startsWith('/') || /^[a-z]:/i.test(rel)) return 'must be a path in the checkout, not an absolute one or one with a drive';
  // A name on one system and a way up on another: which one is meant cannot be told.
  if (rel.includes('\\')) return 'must not contain "\\": folders are separated by "/"';
  if (parts.includes('..')) return 'must not contain ".."';
  if (!parts.length || !rel.trim()) return 'must name a file or folder in the checkout, not all of it';
  return parts[0]!.toLowerCase() === '.git' ? 'must not be in .git: a checkout has its own' : null;
}

/**
 * The names on the way to `rel` in the one form that all of `./a//b/`, `a/b/.` and `a/b` have. With a "/" at its end a
 * path is where a link leads to, and no longer the link.
 */
export const checkoutPath = (rel: string): string => checkoutParts(rel).join('/');

/** What a run copies into its checkouts, each path as `checkoutPath`. One that is refused stays as it was written. */
export const copiedPaths = (wf: { workspace_setup: { copy_untracked: readonly string[] } }): string[] =>
  wf.workspace_setup.copy_untracked.map((rel) => (checkoutPathProblem(rel) ? rel : checkoutPath(rel)));

export const WorkspaceSetupSchema = z.strictObject({
  commands: z.array(z.string().min(1)).default([]),
  copy_untracked: z.array(z.string().min(1)).default([]),
});

export const ContextConfigSchema = z.strictObject({
  pack: z
    .strictObject({
      budget_kb: z.number().positive().default(24),
      instruction_bridge: z.boolean().default(true),
      repo_map: z.boolean().default(true),
    })
    .default({ budget_kb: 24, instruction_bridge: true, repo_map: true }),
});

// -----------------------------------------------------------------------------
// Notification hooks: what a run tells the outside. No part of the graph: nothing in it waits for one.
// -----------------------------------------------------------------------------

/** `gate`: one waits on you. `hold`: any hold was raised, or the run stalled. `finish`: the run ended. */
export const HOOK_EVENTS = ['gate', 'hold', 'finish'] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];
export const HOOK_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;
export const DEFAULT_IDEMPOTENCY_HEADER = 'Idempotency-Key';
/** Seconds a hook may take. */
export const HOOK_TIMEOUT = { command: 30, webhook: 15 } as const;
const HookTimeout = z.number().int().min(1).max(300);

const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/** What the HTTP client writes itself; a second one breaks the request. */
const OWN_HEADERS = /^(host|connection|keep-alive|content-length|transfer-encoding|te|trailer|upgrade|expect)$/i;

/** Why a webhook may not send a header of this name, or null. */
export function headerNameProblem(name: string): string | null {
  if (!HEADER_NAME_RE.test(name)) return `${JSON.stringify(name)} is not an HTTP header name`;
  if (name === '__proto__') return '"__proto__" cannot be a name here';
  return OWN_HEADERS.test(name) ? `${name} is set by the HTTP client` : null;
}

/**
 * Why a workflow may not give a webhook a header of this name, or null. `key`: the header its delivery id goes
 * in. Names are the same in any case, and two of one name could hide what the hook has to say itself.
 */
export function hookHeaderProblem(name: string, key?: string): string | null {
  const is = name.toLowerCase();
  if (is === 'content-type') return `${name} is set by the hook: what it sends is always JSON`;
  if (is === DEFAULT_IDEMPOTENCY_HEADER.toLowerCase() || is === key?.toLowerCase()) return `${name} holds the delivery id: it cannot be a header of your own`;
  return headerNameProblem(name);
}

/** Why the delivery id cannot go in a header of this name, or null. */
export function idempotencyHeaderProblem(name: string): string | null {
  return name.toLowerCase() === 'content-type' ? `${name} is set by the hook: what it sends is always JSON` : headerNameProblem(name);
}

/** Why `url` cannot be a webhook's, or null. */
export function hookUrlProblem(url: string): string | null {
  if (!/^https?:\/\//i.test(url)) return 'url must start with http:// or https://';
  try {
    const u = new URL(url);
    return u.username || u.password ? 'url cannot hold a user name or password: send them in a header' : null;
  } catch {
    return 'url is not a valid address';
  }
}

const CommandTargetSchema = z
  .strictObject({
    type: z.literal('command'),
    /** Run as it is, in the repository: no shell reads it, and nothing of the run is put into it. */
    argv: z.array(z.string().refine(noNul, 'must not contain NUL')).min(1, 'argv needs at least the program to run'),
    env: noProto(z.record(z.string(), z.string().refine(noNul, 'must not contain NUL'))).optional(),
    timeout_sec: HookTimeout.default(HOOK_TIMEOUT.command),
  })
  .superRefine((t, ctx) => {
    const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message });
    if (t.argv[0] !== undefined && !t.argv[0].trim()) issue(['argv', 0], 'argv[0] is the program to run: it cannot be empty');
    else if (t.argv[0]?.startsWith('-')) issue(['argv', 0], 'argv[0] is the program to run: it cannot start with "-"');
    for (const name of Object.keys(t.env ?? {})) {
      const bad = envNameProblem(name);
      if (bad) issue(['env', name], bad);
    }
  });

const WebhookTargetSchema = z
  .strictObject({
    type: z.literal('webhook'),
    url: z.string(),
    headers: noProto(z.record(z.string(), z.string().regex(/^[\t\x20-\x7e\x80-\xff]*$/, 'a header value is one line of Latin-1 text'))).optional(),
    timeout_sec: HookTimeout.default(HOOK_TIMEOUT.webhook),
    /** The header with the delivery id. Always sent when the hook is idempotent, else only when it is named here. */
    idempotency_header: z.string().optional(),
  })
  .superRefine((t, ctx) => {
    const issue = (path: string[], message: string) => ctx.addIssue({ code: 'custom', path, message });
    const url = hookUrlProblem(t.url);
    if (url) issue(['url'], url);
    const seen = new Set<string>();
    for (const name of Object.keys(t.headers ?? {})) {
      const bad = hookHeaderProblem(name, t.idempotency_header) ?? (seen.has(name.toLowerCase()) ? `${name} is there twice` : null);
      if (bad) issue(['headers', name], bad);
      seen.add(name.toLowerCase());
    }
    const key = t.idempotency_header;
    const bad = key === undefined ? null : idempotencyHeaderProblem(key);
    if (bad) issue(['idempotency_header'], bad);
  });

export const NotificationHookSchema = z
  .strictObject({
    id: z.string().regex(HOOK_ID_RE, 'hook id must match ^[a-z][a-z0-9_-]{0,31}$'),
    label: z.string().optional(),
    enabled: z.boolean().default(true),
    events: z.array(z.enum(HOOK_EVENTS)).min(1, 'choose at least one event'),
    target: z.discriminatedUnion('type', [CommandTargetSchema, WebhookTargetSchema]),
    /** The receiver takes the same delivery id twice as one. Only then is anything sent again without being asked. */
    idempotent: z.boolean().default(false),
    max_retries: z.number().int().min(0).max(5).default(0),
  })
  .refine((h) => h.idempotent || !h.max_retries, { path: ['max_retries'], message: 'max_retries needs idempotent: true, else a retry could do the same thing twice' });
export type NotificationHook = z.infer<typeof NotificationHookSchema>;

export const WorkflowSchema = z.strictObject({
  $schema: z.string().optional(),
  version: z.literal(1),
  name: z.string().min(1).max(64),
  description: z.string().optional(),
  layout: z.enum(['stage-splits', 'tabs']).default('stage-splits'),
  max_panes_per_tab: z.number().int().min(1).max(8).default(3),
  max_parallel: z.number().int().min(1).default(4),
  params: z.record(z.string().regex(/^[a-z][a-z0-9_]*$/), z.string()).default({}),
  workspace_setup: WorkspaceSetupSchema.default({ commands: [], copy_untracked: [] }),
  context: ContextConfigSchema.default({ pack: { budget_kb: 24, instruction_bridge: true, repo_map: true } }),
  agents: z.record(z.string().min(1), AgentDefinitionSchema).default({}),
  nodes: z.array(WorkflowNodeSchema).min(1),
  edges: z.array(WorkflowEdgeSchema),
  notifications: z.array(NotificationHookSchema).default([]),
  ui: Ui,
});

/**
 * The workflow in what a run froze (`engine/workflow.json`), as it was written there. `min_protocol` is not of the
 * workflow: it says from which protocol on an engine can read the run. Throws when this one cannot.
 */
export function frozenWorkflowOf(frozen: unknown): Record<string, unknown> {
  const { min_protocol: min = 0, ...wf } = ((frozen as { workflow?: unknown } | null)?.workflow ?? {}) as Record<string, unknown>;
  if (typeof min !== 'number' || !(min <= PROTOCOL_VERSION)) throw new Error(`this run needs a newer rex-wf: it was decided on by one of protocol ${String(min)}, and this one has protocol ${PROTOCOL_VERSION}. Upgrade rex-wf, or end the run with the one that it was decided on with`);
  return wf;
}

/** The same, checked. Every reader of a run goes through here. */
export const parseFrozenWorkflow = (frozen: unknown): Workflow => WorkflowSchema.parse(frozenWorkflowOf(frozen));

export type WorkflowInput = z.input<typeof WorkflowSchema>;
export type Workflow = z.infer<typeof WorkflowSchema>;
export type WorkflowNode = z.infer<typeof WorkflowNodeSchema>;
export type WorkflowEdge = z.infer<typeof WorkflowEdgeSchema>;
export type StartNode = z.infer<typeof StartNodeSchema>;
export type AgentNode = z.infer<typeof AgentNodeSchema>;
export type ShellNode = z.infer<typeof ShellNodeSchema>;
export type JoinNode = z.infer<typeof JoinNodeSchema>;
export type GateNode = z.infer<typeof GateNodeSchema>;
export type ReportNode = z.infer<typeof ReportNodeSchema>;
export type WaitNode = z.infer<typeof WaitNodeSchema>;
export type EndNode = z.infer<typeof EndNodeSchema>;
export type NodeType = WorkflowNode['type'];

export type AgentWorkspace = 'worktree' | 'scratch' | 'integration' | 'shared';

/** Effective workspace for an agent node: spawned defaults to worktree; attach has none. */
export function agentWorkspace(node: AgentNode): AgentWorkspace | null {
  if (node.target === 'attach') return node.workspace ?? null;
  return node.workspace ?? 'worktree';
}

/** Verdicts as a map: a shorthand list becomes objects. */
function verdictMap(v: AgentNode['verdicts'], byDefault: string): Record<string, VerdictSpec> {
  if (v && !Array.isArray(v)) return v;
  return Object.fromEntries((v ?? [byDefault]).map((k) => [k, { exclusive: false, requires_data: [], requires_files: [] }]));
}

/** Normalized verdict map for an agent node (default `["done"]`). */
export const agentVerdicts = (node: AgentNode): Record<string, VerdictSpec> => verdictMap(node.verdicts, 'done');

/** Those of a shell node with `result_mode: "json"` (default `["ok"]`). A run of it has exactly one. */
export const shellVerdicts = (node: ShellNode): Record<string, VerdictSpec> => verdictMap(node.verdicts, 'ok');

/**
 * Whether `node` is a command that reports its verdict and data in `$WF_RESULT_FILE`. Never a test or a
 * landing: what those did is told from their exit code and Git alone, also where nothing validated the file.
 */
export function isJsonShell(node: WorkflowNode | undefined): node is ShellNode & { result_mode: 'json'; role: 'normal' } {
  return node?.type === 'shell' && node.result_mode === 'json' && node.role === 'normal';
}

/** Whether `node` can report data that later steps read. */
export const reportsData = (node: WorkflowNode | undefined): boolean => node?.type === 'agent' || node?.type === 'wait' || isJsonShell(node);

export function gateChoices(node: GateNode): GateChoice[] {
  return node.choices ?? DEFAULT_GATE_CHOICES;
}

export type SessionMode = { kind: 'new' } | { kind: 'reuse'; target: string } | { kind: 'fork'; target: string };

export function parseSession(s: string | undefined): SessionMode {
  if (!s || s === 'new') return { kind: 'new' };
  const [kind, target] = s.split(':') as ['reuse' | 'fork', string];
  return { kind, target };
}

export type ShellCwd = { kind: 'repo' | 'integration' | 'run' | 'iteration' } | { kind: 'worktree'; node: string };

/** Where a `shell` step runs: `worktree:<node>` names the agent step whose checkout it is. */
export function parseCwd(cwd: unknown): ShellCwd {
  // The editor also reads files that say something else here: that is then a kind which is none of these.
  const s = cwd === undefined ? 'repo' : typeof cwd === 'string' ? cwd : JSON.stringify(cwd);
  return s.startsWith('worktree:') ? { kind: 'worktree', node: s.slice('worktree:'.length) } : { kind: s as 'repo' };
}

/**
 * The step whose pane and checkout `id` works in: the end of its `session: reuse:` chain, itself without
 * one. The one rule for validation, scheduling and checkouts. A chain that leads to no agent ends before
 * that; one that runs in a circle (validation refuses it) ends where it would close.
 */
export function sessionRootOf(id: string, node: (id: string) => WorkflowNode | undefined): string {
  const seen = new Set<string>();
  let cur = id;
  for (;;) {
    seen.add(cur);
    const n = node(cur);
    const s = n?.type === 'agent' ? parseSession(n.session) : null;
    if (s?.kind !== 'reuse' || seen.has(s.target) || node(s.target)?.type !== 'agent') return cur;
    cur = s.target;
  }
}

/** Ports a node emits on its own (main + failure ports). */
export function nodePorts(node: WorkflowNode): { main: string[]; optional: string[] } {
  switch (node.type) {
    case 'start':
      return { main: ['out'], optional: [] };
    case 'agent':
      return { main: Object.keys(agentVerdicts(node)), optional: [FAILURE_PORT.agent!] };
    case 'shell':
      return { main: isJsonShell(node) ? Object.keys(shellVerdicts(node)) : ['ok'], optional: [FAILURE_PORT.shell!] };
    case 'join':
      return { main: ['out'], optional: [] };
    case 'gate':
      return { main: gateChoices(node).map((c) => c.id), optional: [] };
    case 'report':
      return { main: ['out'], optional: [] };
    case 'wait':
      return { main: ['received'], optional: [FAILURE_PORT.wait!] };
    case 'end':
      return { main: [], optional: [] };
  }
}

/** The port a node type leaves on when it does not get what it is there for, for the types that have one. */
export const FAILURE_PORT: Partial<Record<NodeType, string>> = { agent: 'error', shell: 'fail', wait: 'timeout' };

/** Place of `port` among the ports `node` declares: the first is the expected way on. Undefined when it is not one of them. */
export function portPriority(node: WorkflowNode | undefined, port: string): number | undefined {
  if (!node) return undefined;
  const { main, optional } = nodePorts(node);
  const i = [...main, ...optional].indexOf(port);
  return i < 0 ? undefined : i;
}

export function parseEdgeFrom(from: string): { node: string; port: string } {
  const dot = from.indexOf('.');
  return { node: from.slice(0, dot), port: from.slice(dot + 1) };
}

/** Stable edge identity used by joins, traversal counters and event logs. */
export function edgeId(e: Pick<WorkflowEdge, 'from' | 'to'>): string {
  return `${e.from}->${e.to}`;
}
