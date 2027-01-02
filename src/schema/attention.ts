import type { FocusTarget, NodeView, RunSnapshot } from './ipc.ts';

/** An agent that has gone quiet. The status of a finished step is its verdict, which may have that name too. */
export const isQuiet = (n: Pick<NodeView, 'status' | 'finished_at'>): boolean => n.status === 'quiet' && !n.finished_at;

export const needsAttention = (n: NodeView): boolean => attentionKind(n) !== null;

/** Nothing in the run can go on, and no step of it says what it waits for: the user has to recover it. */
export const isStalled = (s: Pick<RunSnapshot, 'state' | 'detail'>): boolean => s.state === 'paused' && s.detail === 'stalled';

/** What somebody has to do about a step, or (`stalled`) about a whole run. */
export type AttentionKind = 'decision' | 'blocked' | 'quiet' | 'hold' | 'stalled';

/** How every list marks it: a glyph of its own and a word, so that it needs no colour, and the ink of the palette for both. */
export const ATTENTION: Record<AttentionKind, { glyph: string; word: string; tone: 'needs' | 'error' }> = {
  decision: { glyph: '◇', word: 'decision', tone: 'needs' },
  blocked: { glyph: '◉', word: 'blocked', tone: 'needs' },
  quiet: { glyph: '◉', word: 'quiet', tone: 'needs' },
  hold: { glyph: '⚠', word: 'hold', tone: 'error' },
  stalled: { glyph: '⊘', word: 'stalled', tone: 'needs' },
};

/** Null for a step that needs nobody. A hold comes before what the step itself says: nothing goes on until it is cleared. */
export function attentionKind(n: NodeView): Exclude<AttentionKind, 'stalled'> | null {
  if (n.holds?.length) return 'hold';
  if (n.status === 'waiting on you') return 'decision';
  if (n.status === 'needs you') return 'blocked';
  return isQuiet(n) ? 'quiet' : null;
}

/** How an inbox names a run. The usual id begins with the workflow's name; one that the user chose needs it beside it. */
export const runName = (r: Pick<RunSnapshot, 'run_id' | 'workflow'>): string =>
  (!r.workflow || r.run_id.startsWith(`${r.workflow}-`) ? r.run_id : `${r.workflow} · ${r.run_id}`);

/** Whether both are one run and not two with the same id: an id is free again once its run was deleted. */
export const sameRun = (a: RunStart, b: RunStart): boolean =>
  a.run_id === b.run_id && a.repo === b.repo && (!a.started_at || !b.started_at || Date.parse(a.started_at) === Date.parse(b.started_at));
/** How long after its entry in the registry a run's log could begin, before both were given one time. */
const REGISTERED_MS = 5000;
/** Whether `run`, as the daemon tells of it, is the one that the registry has as `entry`. */
export const isRegistered = (entry: RunStart, run: RunStart): boolean => {
  const after = Date.parse(run.started_at ?? '') - Date.parse(entry.started_at ?? '');
  return sameRun(entry, after > 0 && after <= REGISTERED_MS ? { ...run, started_at: entry.started_at } : run);
};
export type RunStart = Pick<RunSnapshot, 'run_id' | 'repo'> & { started_at?: string | null };

/**
 * What to call each of these repositories: its folder, with as many of those above it as tell it from the others. Two
 * spellings of a path have one name. By the paths alone, as it is asked with every change.
 */
export function repoLabels(repos: Iterable<string>): Map<string, string> {
  const paths = new Map([...repos].map((repo) => [repo, repo.split('/').filter(Boolean)]));
  const end = (folders: string[], n: number) => folders.slice(-n).join('/');
  const name = (repo: string, folders: string[]): string => {
    if (!folders.length) return repo ? '/' : 'unknown repository';
    let n = 1;
    while (n < folders.length && [...paths.values()].some((o) => end(o, n) === end(folders, n) && end(o, Infinity) !== end(folders, Infinity))) n++;
    return end(folders, n);
  };
  return new Map([...paths].map(([repo, folders]) => [repo, name(repo, folders)]));
}

/** The node of a focus target, if it is still valid. Shared by the canvas, the daemon and the plugin, so that they agree. */
export function attentionNode(s: RunSnapshot | null, target: FocusTarget): NodeView | undefined {
  if (!s || s.state === 'ended') return;
  return s.nodes.find((n) => n.id === target.node_id && n.iter === target.iter &&
    (target.pending_gate ? n.type === 'gate' && n.status === 'waiting on you' : target.any_state || needsAttention(n)));
}

/** How the detail of an agent begins that gave up where no edge leads on: what follows are its own words. */
export const AGENT_REPORTED = 'agent reported: ';

/** Whether the run is held because step `id` failed in iteration `iter` and nothing is connected to its `error`. */
export const heldByError = (id: string, iter: number, holds: NodeView['holds']): boolean =>
  !!holds?.some((h) => h.reason === 'unconnected_port' && h.id === `${id}:${iter}:unconnected:error`);

/** What an agent said of the error that holds the run. Null: no agent did. */
export const reportedError = (n: NodeView): string | null =>
  (n.type === 'agent' && n.detail?.startsWith(AGENT_REPORTED) && heldByError(n.id, n.iter, n.holds) ? n.detail : null);

export function attentionReason(n: NodeView): string {
  const detail = (n.detail ?? '').split('\n')[0]!.trim();
  const holds = n.holds?.map((h) => {
    const reason = h.reason.replace(/_/g, ' ');
    const info = h.detail.split('\n')[0]!.trim();
    return info ? `${reason}: ${info}` : reason;
  }).join(' · ');
  // What the agent said tells more than that its error leads nowhere, and a row is cut at its end.
  if (holds) return (reportedError(n) ? [detail, holds] : [holds, detail]).filter(Boolean).join(' · ');
  // What the decision is about comes first: a row is cut at its end, and the choices are on the card anyway.
  if (n.status === 'waiting on you') return [detail, n.choices?.map((c) => c.label).join(' / ')].filter(Boolean).join(' · ') || 'your decision';
  return detail || (needsAttention(n) ? n.status : '');
}

/**
 * The reason, for a row that has only the glyph beside it: the word goes in front where the reason does not begin with
 * it. A decision names its choices, which says as much.
 */
export function attentionLine(n: NodeView): string {
  const kind = attentionKind(n);
  const why = attentionReason(n);
  if (!kind || kind === 'decision') return why;
  const { word } = ATTENTION[kind];
  if (why === n.status) return word;
  return why.startsWith(word) ? why : `${word} · ${why}`;
}
