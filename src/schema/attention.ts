import type { FocusTarget, NodeView, RunSnapshot } from './ipc.ts';

/** An agent that has gone quiet. The status of a finished step is its verdict, which may have that name too. */
export const isQuiet = (n: Pick<NodeView, 'status' | 'finished_at'>): boolean => n.status === 'quiet' && !n.finished_at;

export const needsAttention = (n: NodeView): boolean => attentionKind(n) !== null;

/** Nothing in the run can go on, and no step of it says what it waits for: the user has to recover it. */
export const isStalled = (s: Pick<RunSnapshot, 'state' | 'detail'>): boolean => s.state === 'paused' && s.detail === 'stalled';

/** What somebody has to do about a step, or (`stalled`) about a whole run. */
export type AttentionKind = 'decision' | 'blocked' | 'quiet' | 'hold' | 'stalled';

/** How every list marks it: a glyph of its own and a word, so that it needs no colour. */
export const ATTENTION: Record<AttentionKind, { glyph: string; word: string }> = {
  decision: { glyph: '◇', word: 'decision' },
  blocked: { glyph: '◉', word: 'blocked' },
  quiet: { glyph: '◉', word: 'quiet' },
  hold: { glyph: '⚠', word: 'hold' },
  stalled: { glyph: '⊘', word: 'stalled' },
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

export function attentionReason(n: NodeView): string {
  const detail = (n.detail ?? '').split('\n')[0]!.trim();
  const holds = n.holds?.map((h) => {
    const reason = h.reason.replace(/_/g, ' ');
    const info = h.detail.split('\n')[0]!.trim();
    return info ? `${reason}: ${info}` : reason;
  }).join(' · ');
  if (holds) return [holds, detail].filter(Boolean).join(' · ');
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
