/**
 * What can be inserted into a templated field: every reference the validator accepts there without a
 * complaint, with a word on what it holds. Candidates come from the template grammar and the workflow;
 * `refProblems` and `shellRefDiagnostics` decide, so this list cannot drift from validation.
 */
import { gitNeeds } from './gitNeeds.ts';
import { Graph } from './graph.ts';
import { DISCUSSION_FIELDS, type DiscussionField, NODE_FIELDS, type NodeField, RUN_FIELDS, type RunField, SHELL_RESULT_VAR, SHELL_RUN_VARS, type ShellRunVar, type TemplateRef, nodeShellVar, parseTemplate } from './template.ts';
import { TEMPLATED_FIELDS, refProblems, shellRefDiagnostics } from './validate.ts';
import { type Workflow, type WorkflowNode, agentVerdicts, isJsonShell, shellVerdicts } from './workflow.ts';

export interface Reference {
  /** `{{…}}`, or `$WF_…` for a shell command. */
  text: string;
  group: string;
  detail: string;
}

const RUN_DETAIL: Record<RunField, string> = {
  id: 'the run id',
  repo: 'folder: the repository it runs for',
  input: 'the task text the run was started with',
  base_branch: 'the branch the run started from',
  base_sha: 'the commit the run started from',
  integration_branch: 'the branch results are merged on',
  integration_diff: 'file: the merged changes',
  approved_sha: 'the commit a land gate approved',
  test_status: 'the test result at the approved commit',
};

const DISCUSSION_DETAIL: Record<DiscussionField, string> = {
  exchanges: 'completed exchanges',
  reason: 'why the discussion ended',
  consensus: 'converged or unresolved',
};

const SHELL_DETAIL: Record<ShellRunVar, string> = {
  WF_RUN_ID: 'the run id',
  WF_BASE: 'the branch the run started from',
  WF_BASE_SHA: 'the commit the run started from',
  WF_INTEGRATION_BRANCH: 'the branch results are merged on',
  WF_INTEGRATION_DIR: 'the checkout results are merged in',
  WF_NODES_DIR: 'folder with every step\'s results',
  WF_NODE_ITER_DIR: 'this step\'s own result folder',
  WF_APPROVED_SHA: 'the commit a land gate approved',
};

/** Unset in a run outside Git. */
const GIT_ONLY = new Set<string>(['base_branch', 'base_sha', 'integration_branch', 'integration_diff', 'approved_sha', 'test_status', 'WF_BASE', 'WF_BASE_SHA', 'WF_INTEGRATION_BRANCH', 'WF_INTEGRATION_DIR', 'WF_APPROVED_SHA']);

const NODE_DETAIL: Record<NodeField, string> = {
  path: 'file: its output',
  dir: 'its result folder',
  diff: 'file: its changes',
  log: 'file: its log',
  ref: 'the commit with its changes',
  branch: 'its branch',
};

function nodeDetail(src: WorkflowNode, field: NodeField): string {
  if (field === 'path' && src.type === 'gate') return 'file: the note left at the gate';
  if (field === 'path' && src.type === 'report') return 'file: the report';
  return NODE_DETAIL[field];
}

export function isTemplated(type: string, field: string): boolean {
  return (TEMPLATED_FIELDS as Record<string, readonly string[] | undefined>)[type]?.includes(field) ?? false;
}

/**
 * Everything that can be inserted into a templated field of node `id`. `$WF_…` names only for its `cmd`:
 * no shell reads `argv` or `env`, so there a variable would stay as written.
 */
export function referencesFor(wf: Workflow, id: string, field = 'cmd'): Reference[] {
  const g = new Graph(wf);
  const n = g.node(id);
  const git = gitNeeds(wf).length > 0;
  const noGit = (name: string) => (!git && GIT_ONLY.has(name) ? ' (only in a Git repository)' : '');
  const out: Reference[] = [];
  const shell: Reference[] = [];
  const add = (ref: TemplateRef, path: string, group: string, detail: string) => {
    // A key may hold what the grammar cannot carry (a dot, a brace): read it back as a run would.
    const text = `{{${path}}}`;
    const [read] = parseTemplate(text);
    if (!read?.ok || read.raw !== path || refProblems(ref, path, n, g).length) return;
    out.push({ text, group, detail });
    const name = n.type === 'shell' ? nodeShellVar(ref) : null;
    if (name && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) addShell(name, detail);
  };
  const addShell = (name: string, detail: string) => {
    // The command under test alone: what other commands of the workflow get wrong is not about this name.
    const nodes = wf.nodes.map((x) => (x.type !== 'shell' ? x : { id: x.id, type: x.type, result_mode: x.result_mode, data_schema: x.data_schema, cmd: x.id === id ? `$${name}` : 'true' }));
    if (!shellRefDiagnostics({ nodes }).some((d) => d.level === 'error')) shell.push({ text: `$${name}`, group: 'Shell variables', detail });
  };

  add({ kind: 'arrivals' }, 'arrivals', 'This step', 'the results that started it');
  add({ kind: 'feedback' }, 'feedback', 'This step', 'file: what sent the work back (in a loop)');
  add({ kind: 'iter' }, 'iter', 'This step', 'which pass this is: 1, 2, …');
  add({ kind: 'node_id' }, 'node.id', 'This step', 'its id');
  for (const f of RUN_FIELDS) add({ kind: 'run', field: f }, `run.${f}`, 'Run', RUN_DETAIL[f] + noGit(f));
  for (const [key, v] of Object.entries(wf.params)) add({ kind: 'param', key }, `params.${key}`, 'Parameters', v ? `default: ${v.replace(/\s+/g, ' ')}` : 'no default');
  for (const f of DISCUSSION_FIELDS) add({ kind: 'discussion', field: f }, `discussion.${f}`, 'Discussion', DISCUSSION_DETAIL[f]);
  if (isJsonShell(n)) addShell(SHELL_RESULT_VAR, 'file: where this step writes its verdict and data');
  if (n.type === 'shell') for (const v of SHELL_RUN_VARS) addShell(v, SHELL_DETAIL[v] + noGit(v));

  // The nearest steps first. One that only reaches this node through a loop has results from the second pass on.
  const { order, cyclic } = g.forwardTopo();
  for (const src of [...cyclic, ...order].reverse().map((x) => g.node(x))) {
    if (src.id === id && ![...g.fullSucc.get(id)!].some((s) => g.fullReach(s).has(id))) continue; // no loop: it has no earlier pass
    const from = [src.label, src.id !== id && g.forwardReach(src.id).has(id) ? null : 'from the last pass of the loop'].filter(Boolean);
    const say = (d: string) => [d, ...from].join(' · ');
    const group = `Results of ${src.id}${src.id === id ? ' (this step)' : ''}`;
    for (const f of NODE_FIELDS) add({ kind: 'nodes', node: src.id, field: f }, `nodes.${src.id}.${f}`, group, say(nodeDetail(src, f)));
    const verdicts = src.type === 'agent' ? agentVerdicts(src) : isJsonShell(src) ? shellVerdicts(src) : null;
    if (!verdicts) continue;
    // Without a data_schema a step may report any key; the ones its verdicts require are known.
    const schema = (src as { data_schema?: object }).data_schema;
    const keys = schema ? Object.keys(schema) : [...new Set(Object.values(verdicts).flatMap((v) => v.requires_data))];
    for (const key of keys) add({ kind: 'nodes_data', node: src.id, key }, `nodes.${src.id}.data.${key}`, group, say('data it reports'));
  }
  return field === 'cmd' ? [...out, ...shell] : out;
}
