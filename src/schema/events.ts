/**
 * `runs/<run>/engine/events.jsonl` record types (ARCHITECTURE §2).
 *
 * The log is the replay source of truth. Facts (completions, decisions) are logged; routing
 * (tokens, joins, loop invalidation) is DERIVED deterministically from facts by `RunCore.apply`,
 * so replaying the same log always reproduces the same state. External side effects are bracketed
 * by `*_intent` / `*_done` / `*_failed` records (write-ahead intent logging).
 */

/** What a run was launched in: a Git repository, or a plain folder (attach-only report runs). */
export type WorkspaceKind = 'git' | 'non-git';

export interface Arrival {
  /** Edge id `<from>.<port>-><to>`. */
  edge: string;
  from: string;
  port: string;
  iter: number;
  /** Activation generation of the producing iteration. */
  generation: number;
  verdicts: string[];
  loop: boolean;
  /** True when this token was routed by a loop's on_exhausted target instead of the loop edge. */
  exhausted?: boolean;
  /** For tokens emitted by a join: the inputs that arrived for this round. */
  via?: Arrival[];
}

export interface Usage {
  input: number;
  cache_read: number;
  cache_write: number;
  output: number;
}

/** Outcome of a `role: test` shell: `skipped` when its command was a no-op (see isNoopTestCmd). */
export type TestStatus = 'passed' | 'failed' | 'skipped';

export type HoldReason =
  | 'unconnected_port'
  | 'loop_exhausted'
  | 'send_unknown'
  | 'shell_unknown'
  | 'shell_result_invalid'
  | 'spawn_failed'
  | 'startup_timeout'
  | 'dead_agent'
  | 'no_done_after_nudge'
  | 'base_moved'
  | 'wrong_branch'
  | 'bare_resumed'
  | 'missing_attach'
  | 'pane_not_ready'
  | 'workspace_failed'
  | 'snapshot_failed'
  | 'fork_parent_edited'
  | 'gate_stale_sha'
  | 'error';

export interface OverrideRecord {
  kind: 'test_override' | 'manual_complete' | 'gate_override' | 'untested_ack';
  node: string;
  sha: string | null;
  note: string | null;
}

export interface RunMeta {
  run_id: string;
  workflow_name: string;
  /** The run's working directory: the repo root, or the launch folder when `workspace_kind` is `non-git`. */
  repo: string;
  /** Absent for Git runs. Outside Git there is no base: `base_branch` and `base_sha` are empty. */
  workspace_kind?: WorkspaceKind;
  base_branch: string;
  base_sha: string;
  input: string;
  params: Record<string, string>;
  bindings: Record<string, string>;
  rex_session: string | null;
  worktrees_root: string;
  workflow_sha256: string;
  bin: string;
  /**
   * PATH of the `rex-wf run` that created the run (the one its launch preview resolved providers
   * on). Agent, canvas and shell panes get it, not the long-lived daemon's; agent and canvas panes
   * without its empty and relative entries, which provider detection ignores. Absent in older runs.
   */
  path?: string | null;
  /** The tabs whose replies the run was given (none: empty): never a pane of this run. Absent in older runs. */
  reply_sources?: { name: string; source: string }[];
}

type At = { at: string };

export type RunEvent = At &
  (
    | ({ t: 'run_started' } & RunMeta)
    | { t: 'rex_session'; session_id: string; canvas_block: string | null }
    | { t: 'node_activated'; node: string; iter: number; generation: number; arrivals: Arrival[]; reason?: 'token' | 'retry' | 'restart' }
    | { t: 'spawn_intent'; node: string; iter: number; key: string; session_id?: string | null }
    | { t: 'spawn_done'; node: string; iter: number; block_id: string; session_id?: string | null; argv?: string[] }
    | { t: 'spawn_failed'; node: string; iter: number; error: string }
    | { t: 'send_intent'; node: string; iter: number; block_id: string }
    | { t: 'send_done'; node: string; iter: number; block_id: string }
    | { t: 'send_failed'; node: string; iter: number; error: string }
    | { t: 'nudge_sent'; node: string; iter: number }
    | { t: 'shell_intent'; node: string; iter: number }
    | { t: 'shell_started'; node: string; iter: number; pid: number }
    | { t: 'shell_done'; node: string; iter: number; exit_code: number | null; timed_out: boolean }
    | {
        t: 'node_completed';
        node: string;
        iter: number;
        generation: number;
        status: 'ok' | 'error';
        verdicts: string[];
        data: Record<string, string>;
        summary?: string | null;
        error?: string | null;
        session_id?: string | null;
        snapshot?: { sha: string; ref: string } | null;
        test_sha?: string | null;
        /** Absent in logs written before M5a: derived on replay (core.ts). */
        test_status?: TestStatus;
        usage?: Usage | null;
        manual?: boolean;
      }
    /** A signal that a wait step took: written before its `node_completed`, so that its id counts as used whatever happens then. */
    | { t: 'signal_received'; node: string; iter: number; signal_id: string; data: Record<string, string>; summary?: string | null }
    /**
     * A decision, whole: with `completion` this one record also completes the gate and says what was overridden by it, so
     * there is no log in which one of these is there and another is not. Logs from before 0.3.2 have no `completion`:
     * there the overrides come right before it, and a `node_completed` right after it.
     */
    | {
        t: 'gate_decided';
        node: string;
        iter: number;
        choice: string;
        note: string | null;
        approved_sha: string | null;
        confirmed: boolean;
        /** Of the audit that was accepted (null: the choice asked for no confirm). */
        audit_version?: string | null;
        overrides?: OverrideRecord[];
        /** What feedback.md says: the choice in words, and the note as it was written. */
        feedback?: { source: string; note: string | null };
        completion?: { generation: number; verdicts: string[] };
      }
    | { t: 'hold'; id: string; node: string; iter: number; reason: HoldReason; detail: string; edge?: string }
    | { t: 'hold_cleared'; id: string; action: string }
    /** An attach slot was (re)bound to a pane (Rebind). */
    | { t: 'slot_bound'; slot: string; block_id: string }
    /** The run's base SHA moved on purpose: after landing, or a Re-integrate on the new base. */
    | { t: 'base_rebased'; sha: string; reason: 'landed' | 'reintegrate' }
    | { t: 'loop_reset'; edge: string }
    | { t: 'node_reactivate'; node: string; reason: 'retry' | 'restart' }
    | { t: 'node_cancelled'; node: string; iter: number; reason: string }
    /** `orphan`: never logged, set by `settleLog` when an engine died before the decision that it belongs to. */
    | ({ t: 'override'; orphan?: true } & OverrideRecord)
    | { t: 'session_changed'; node: string; session_id: string | null; block_id: string | null }
    | { t: 'brief_published'; node: string; iter: number; sha: string | null }
    | { t: 'run_paused' }
    | { t: 'run_resumed' }
    | { t: 'run_stopped' }
    | { t: 'run_ended'; outcome: 'completed' | 'stopped' | 'failed'; end_node: string | null }
  );

export type RunEventType = RunEvent['t'];
export type EventOf<T extends RunEventType> = Extract<RunEvent, { t: T }>;
/** An event before the log stamps `at`. */
export type NewEvent = RunEvent extends infer E ? (E extends At ? Omit<E, 'at'> : never) : never;
