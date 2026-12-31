/** What Home lists besides the live runs, read from files only: saved workflows and recent runs. */
import fs from 'node:fs';
import path from 'node:path';
import type { TemplateName } from '../cli/new.ts';
import { validateFile } from '../cli/workflowFiles.ts';
import type { RunPaths } from '../engine/paths.ts';
import { checkFile, realDir } from '../engine/runFiles.ts';
import { type RunIndexEntry, entryPaths } from '../engine/runsIndex.ts';
import type { NodeView, RunSnapshot } from '../schema/ipc.ts';
import { isWorkflowShape } from './editor.ts';
import { runBadge, statesOf } from './graphModel.ts';

export interface WorkflowCheck {
  ok: boolean;
  /** The workflow's `name` (for the run id), when it parsed. */
  name?: string;
  /** First error, for a ✗ row. */
  error?: string;
  /** What it consists of, as "2 agent steps · 1 decision": nothing about how a run of it would go. */
  shape?: string;
}

/** Why the editor cannot even open a workflow file, or null. */
function unreadable(file: string): string | null {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return firstLine((e as Error).message);
  }
  return isWorkflowShape(raw) ? null : 'it has no nodes and edges of a workflow';
}

export interface WorkflowEntry extends WorkflowCheck {
  file: string;
  base: string;
  /** The editor can open it, also when it is not valid. */
  editable: boolean;
}

/** For a file that only a text editor can mend. What to do comes first: a small pane cuts off the end. */
export const repairHint = (w: WorkflowEntry): string => `Repair ${w.file} in a text editor — the canvas cannot open it: ${w.error ?? 'not a workflow'}`;

export const TEMPLATE_HINTS: Record<TemplateName, string> = {
  solo: 'one agent in a worktree → checks → land gate',
  pair: 'coder + reviewer on another model → land gate',
  discuss: 'two agents trade rounds → synthesis report',
  panel: 'several agents in parallel → synthesized report',
  team: 'planner → parallel coders → reviewer → land',
  race: 'several models race; a judge picks the winner',
  lead: 'a lead agent dispatches a helper pool each round',
  gated: 'team with plan, escalation and land gates',
};

/** The templates that Home offers by name. The others are in the menu behind "More…". */
export const START_TEMPLATES = ['solo', 'discuss', 'panel'] as const satisfies TemplateName[];
export const MORE_TEMPLATES = (Object.keys(TEMPLATE_HINTS) as TemplateName[]).filter((t) => !(START_TEMPLATES as readonly string[]).includes(t));

/** The agent steps and the decisions of a workflow, counted. Undefined where it has neither. */
function shapeOf(nodes: readonly { type: string }[]): string | undefined {
  const count = (type: string, one: string) => {
    const n = nodes.filter((x) => x.type === type).length;
    return n ? [`${n} ${one}${n === 1 ? '' : 's'}`] : [];
  };
  return [...count('agent', 'agent step'), ...count('gate', 'decision')].join(' · ') || undefined;
}

export const firstLine = (s: string | null | undefined) => (s ?? '').split('\n')[0]!.trim();

/** `native: false` starts no agent program to ask which agents it has: a native agent's name is then taken as it is. */
export function checkWorkflow(repo: string, file: string, o: { native?: boolean } = {}): WorkflowCheck {
  const r = validateFile(repo, file, o);
  const err = r.diagnostics.find((d) => d.level === 'error');
  return { ok: r.ok, name: r.workflow?.name, shape: r.workflow && shapeOf(r.workflow.nodes), error: err ? `${err.at ? `${err.at}: ` : ''}${err.message}` : undefined };
}

const listDir = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir).sort();
  } catch {
    return [];
  }
};

const versionOf = (file: string): string => {
  try {
    const st = fs.statSync(file);
    return st.isFile() ? `${st.mtimeMs}:${st.size}` : '';
  } catch {
    return '';
  }
};

/** The workflows in `.rex-wf/workflows/` of a repository. Each is checked again only when it changed. */
type Checked = Omit<WorkflowEntry, 'file' | 'base'>;

export class WorkflowScan {
  readonly repo: string;
  private readonly check: (file: string) => WorkflowCheck;
  private readonly checked = new Map<string, { stamp: string; check: Checked }>();

  constructor(repo: string, check: (file: string) => WorkflowCheck = (file) => checkWorkflow(repo, file)) {
    this.repo = repo;
    this.check = check;
  }

  /** Check this one again: it may also depend on things outside the repository, such as native agents. */
  forget(file: string): void {
    this.checked.delete(file);
  }

  read(): WorkflowEntry[] {
    const dir = path.join(this.repo, '.rex-wf', 'workflows');
    const agentDir = path.join(this.repo, '.rex-wf', 'agents');
    // The check resolves agent names there, so a change of an agent checks every workflow again.
    const agents = listDir(agentDir).map((f) => `${f}:${versionOf(path.join(agentDir, f))}`).join(',');
    return listDir(dir).filter((f) => f.endsWith('.json')).flatMap((f): WorkflowEntry[] => {
      const file = path.join(dir, f);
      const version = versionOf(file);
      if (!version) return [];
      const stamp = `${version}|${agents}`;
      let c = this.checked.get(file);
      if (c?.stamp !== stamp) {
        c = { stamp, check: this.checkOne(file) };
        this.checked.set(file, c);
      }
      return [{ file, base: f.slice(0, -5), ...c.check }];
    });
  }

  private checkOne(file: string): Checked {
    const why = unreadable(file);
    if (why) return { ok: false, editable: false, error: why };
    try {
      return { ...this.check(file), editable: true };
    } catch (e) {
      // validateFile prefixes parse errors with the path; the row already names the file.
      return { ok: false, editable: true, error: firstLine((e as Error).message).replace(`${file}: `, '') };
    }
  }
}

const RECENT_MAX = 10;

/** The runs that ended last, of one repository or of all. */
export function recentRuns(index: Record<string, RunIndexEntry>, repo: string | null): RunIndexEntry[] {
  return Object.values(index)
    .filter((e) => e.status === 'ended' && (!repo || e.repo === repo))
    .sort((a, b) => b.started_at.localeCompare(a.started_at))
    .slice(0, RECENT_MAX);
}

/**
 * What there is to read about a run that ended: its summary and its reports, and the folder that they have to be in. One
 * that is not to be opened (a link out of the run) is among them, for whoever shows them to say so.
 */
export function runFiles(e: RunIndexEntry): { files: string[]; root: string | null } {
  const paths = entryPaths(e);
  const root = realDir(paths.runDir);
  return { files: [paths.summaryFile, ...reportFiles(paths, root)].filter((f) => checkFile(f, root).status !== 'gone'), root };
}

/**
 * Whether there is anything to read about a run that ended. Looked up once for each, so that a list can be drawn again
 * without reading folders, until `forget` or `again`, or until its files are looked up to be opened.
 */
export class Readable {
  private readonly known = new Map<string, { e: RunIndexEntry; has: boolean }>();
  private static key = (e: RunIndexEntry): string => JSON.stringify([e.run_id, e.repo, e.started_at]);

  has(e: RunIndexEntry): boolean {
    return this.known.get(Readable.key(e))?.has ?? this.files(e).files.length > 0;
  }

  /** What there is now, to open it. */
  files(e: RunIndexEntry): ReturnType<typeof runFiles> {
    const found = runFiles(e);
    this.known.set(Readable.key(e), { e, has: found.files.length > 0 });
    return found;
  }

  /** Look again at each one that was asked about and is still in the registry. True: one of them has something now, or nothing any more. */
  again(index: Record<string, RunIndexEntry>): boolean {
    let changed = false;
    for (const [key, { e, has }] of [...this.known]) {
      const now = index[e.run_id];
      if (now?.status !== 'ended' || Readable.key(now) !== key) this.known.delete(key);
      else if (this.files(now).files.length > 0 !== has) changed = true;
    }
    return changed;
  }

  forget(): void {
    this.known.clear();
  }
}

/** `done/total` over the work nodes (start / end markers do not count). */
export function progress(s: RunSnapshot): string {
  const work = s.nodes.filter((n: NodeView) => n.type !== 'start' && n.type !== 'end');
  const states = statesOf(s);
  const done = work.filter((n) => runBadge(n, states.get(n.id)).icon === '✓').length;
  return `${done}/${work.length} done`;
}

export function age(ms: number): string {
  if (!Number.isFinite(ms)) return '';
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** The latest report.md of every report node of a run. */
function reportFiles(paths: RunPaths, root: string | null): string[] {
  const out: string[] = [];
  let nodes: string[];
  try {
    nodes = fs.readdirSync(paths.nodesDir).filter((n) => !n.startsWith('_')).sort();
  } catch {
    return out;
  }
  for (const n of nodes) {
    let iters: number[];
    try {
      iters = fs
        .readdirSync(paths.nodeDir(n))
        .map((d) => /^iter-(\d+)$/.exec(d)?.[1])
        .filter((d): d is string => d !== undefined)
        .map(Number)
        .sort((a, b) => b - a);
    } catch {
      continue;
    }
    for (const i of iters) {
      const f = path.join(paths.iterDir(n, i), 'report.md');
      if (checkFile(f, root).status !== 'gone') {
        out.push(f);
        break;
      }
    }
  }
  return out;
}
