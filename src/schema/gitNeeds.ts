import { type Workflow, agentWorkspace, parseCwd } from './workflow.ts';

const WORKSPACE: Record<string, string> = {
  worktree: 'starts an agent in a new worktree',
  scratch: 'starts an agent in a scratch checkout of HEAD',
  integration: 'starts an agent in the integration checkout',
  shared: 'starts an agent in the main checkout',
};

/**
 * What a workflow needs a Git repository for, per node; empty for an attach-only report workflow,
 * which can run in any folder: every agent is an open pane, and nothing is checked out, integrated or
 * landed.
 */
export function gitNeeds(wf: Pick<Workflow, 'nodes'>): { node: string; why: string }[] {
  const out: { node: string; why: string }[] = [];
  for (const n of wf.nodes) {
    let why: string | null = null;
    if (n.type === 'agent' && n.target !== 'attach') why = n.session?.startsWith('reuse:') ? `continues the agent ${n.session.slice('reuse:'.length)} starts` : WORKSPACE[agentWorkspace(n) ?? 'worktree']!;
    else if (n.type === 'shell' && n.role === 'land') why = 'lands code on a branch';
    else if (n.type === 'shell' && n.cwd === 'integration') why = 'runs in the integration checkout';
    else if (n.type === 'shell' && n.cwd.startsWith('worktree:')) why = `runs in ${(parseCwd(n.cwd) as { node: string }).node}'s worktree`;
    else if (n.type === 'gate' && n.show.includes('integration_diff')) why = 'shows the integration diff';
    if (why) out.push({ node: n.id, why });
  }
  return out;
}

/** Why `wf` cannot run in `dir`, which is not in a Git repository; null when it can. */
export function nonGitRefusal(wf: Pick<Workflow, 'nodes' | 'name'>, dir: string): string | null {
  const needs = gitNeeds(wf);
  if (!needs.length) return null;
  const shown = needs.slice(0, 3).map((x) => `${x.node} ${x.why}`);
  if (needs.length > shown.length) shown.push(`${needs.length - shown.length} more`);
  return `${dir} is not in a Git repository, and ${wf.name} needs one: ${shown.join('; ')}. Run it from a repository; outside Git only report workflows between open agents run (discuss --attach, panel --attach, synthesize --attach)`;
}
