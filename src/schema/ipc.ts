/**
 * Daemon socket protocol: newline-delimited JSON over `~/.local/state/rex-wf/daemon.sock` (0600).
 * Request:  { id, method, params }      Response: { id, ok: true, result } | { id, ok: false, error }
 * Events (subscriptions): { event: 'run_update', run_id, snapshot }
 */
import type { TestStatus } from './events.ts';

/**
 * 5: a landing or confirmed choice carries the `audit_version` of the page that was read, and pause, resume, stop and
 * recover name the run they mean. An older daemon would drop both without a word, so neither side talks to the other.
 * 3: canvas registration and acknowledged focus events.
 * 2: gate_decide `ack_untested` + ConfirmInfo `ack_required` (skipped tests). A protocol-1 daemon would
 * treat a no-op test as passed and land without the acknowledgment, so clients refuse it (connectDaemon).
 */
export const PROTOCOL_VERSION = 5;

/**
 * Since this protocol one record of a run's log is a whole decision (`gate_decided` with its `completion`). An engine from
 * before it would read such a log as if the gate still waited. So the frozen workflow of a run says `min_protocol` before
 * the first such record is written, which those engines refuse as an unknown field.
 */
export const WHOLE_DECISIONS = 5;

/**
 * What a daemon of this protocol may or may not do yet (`hello`). `reply_sources`: it never binds a run to
 * a tab the run's replies were copied from, even when `inputs/manifest.json` is lost. `same_host`: it never
 * types into an attached pane of another host. `shell_argv`: it knows a shell step's `argv`, `env`, `subdir`
 * and every `cwd`; an older one cannot read a workflow that has them. `shell_result_json`: likewise a shell
 * step's `result_mode: "json"`, and data fields that are numbers or booleans. `notify_hooks`: likewise a
 * workflow's `notifications`; it also has `hook_retry`. `wait_signal`: likewise a `wait` step; it also has
 * `signal`. `native_canvas`: it opens a run in a `com.rexwf.canvas` block where Rex has one; an older one may open a
 * terminal with a Monitor below it, whatever the plugin can do. `landing_audit_v2`: it answers with a typed audit and
 * decides only on the version of it that was read. `pinned_controls`: it refuses a control that names another run.
 */
export const DAEMON_FEATURES = ['notify', 'reply_sources', 'same_host', 'shell_argv', 'shell_result_json', 'notify_hooks', 'wait_signal', 'native_canvas', 'landing_audit_v2', 'pinned_controls'] as const;
export type DaemonFeature = (typeof DAEMON_FEATURES)[number];

export interface RunRef {
  run_id: string;
}

/**
 * The one run that a control is meant for, as the snapshot it was chosen on told it: another run may have got the id
 * since. `expected_started_at` is `RunSnapshot.started_at`, when the run began by its own log. (runs.json says the same,
 * but for a run made by an older version: there it is a little earlier.) The daemon refuses a control without them.
 */
export interface RunTarget extends RunRef {
  expected_repo: string;
  expected_started_at: string;
}

export const targetOf = (s: Pick<RunSnapshot, 'run_id' | 'repo'> & { started_at: string | null }): RunTarget => ({ run_id: s.run_id, expected_repo: s.repo, expected_started_at: s.started_at ?? '' });

/** One hold, as it was raised at one time: raised again it has another `seq`. */
export interface SeenHold {
  id: string;
  seq: number;
}

/** What the user of a snapshot saw of the run's holds, for `recover`. */
export const seenHolds = (s: Pick<RunSnapshot, 'holds'>): SeenHold[] => s.holds.map((h) => ({ id: h.id, seq: h.seq ?? -1 }));

export interface FocusTarget {
  node_id: string;
  iter: number;
  /** An inbox gate choice expires as soon as it leaves the decision prompt. */
  pending_gate?: boolean;
  /** Also valid while the step needs nobody (a monitor shows every step). An older daemon ignores this and answers `stale`. */
  any_state?: boolean;
}

export type CanvasFocus = FocusTarget & (
  | { run_id: string; canvas_id?: string }
  | { canvas_id: string; run_id?: string }
);

export type CanvasFocusResult = { status: 'current' | 'stale'; handled: string[] };

export type IpcMethods = {
  hello: { params: { protocol: number; client: string }; result: { protocol: number; pid: number; version: string; /** Absent from daemons older than the first one. */ features?: string[]; /** `buildId` of the code it runs (absent from older daemons). */ build?: string } };
  wake: { params: { run_id?: string; reason?: string }; result: { ok: true } };
  /** `expected_started_at`: when the run began that is to start. Refused when another one has the id by now. */
  start_run: { params: { repo: string; run_id: string; expected_started_at?: string }; result: { ok: true } };
  status: { params: { run_id?: string; repo?: string }; result: { runs: RunSnapshot[] } };
  pause: { params: RunTarget; result: { ok: true } };
  resume: { params: RunTarget; result: { ok: true } };
  stop: { params: RunTarget; result: { ok: true } };
  gate_decide: {
    /**
     * `audit_version`: of the ConfirmInfo that the user read and accepts. A choice that needs a confirm is decided only
     * on the version that still holds, and with its commit (`confirm_sha`).
     * `ack_untested`: the SHA whose skipped tests the user acknowledged (ConfirmInfo.requires_ack).
     */
    params: RunTarget & { node: string; iter: number; choice: string; note?: string | null; confirm_sha?: string | null; audit_version?: string | null; ack_untested?: string | null };
    result: GateAnswer;
  };
  /**
   * `expected_iter`: the iteration that the user saw (0: the step had not begun, which only a rebind can be meant for).
   * Refused when the step is in another one now. `expected_holds`: every hold of the run that the user saw (`seenHolds`),
   * each with the number of the event that raised it. Refused when this would get rid of any other one, or when one that
   * it is about is gone. `hold`: do it to this one alone. None but `hold`, `port` and `block_id` may be left out.
   */
  recover: {
    params: RunTarget & { node: string; action: 'resume' | 'restart' | 'retry' | 'complete' | 'rebind' | 'clear' | 'reintegrate'; port?: string; block_id?: string; hold?: string; provider?: string; expected_iter: number; expected_holds: SeenHold[] };
    result: { ok: true; detail?: string };
  };
  /** Send notifications again that failed or whose outcome is unknown: `delivery_id`, or all of them. Answers once that is on disk. */
  hook_retry: { params: RunRef & { delivery_id?: string; all?: boolean }; result: { ok: true; queued: string[] } };
  /**
   * Something outside has happened that iteration `iter` of a wait step waits for. `duplicate`: it was told that before, by this very `signal_id`.
   * `expected_started_at`: when the run began that the sender means. Refused when another run has the id now. Left out,
   * the signal is for whichever run has the id: the commands that rex-wf itself writes down never leave it out.
   */
  signal: {
    params: RunRef & { node: string; iter: number; signal_id: string; data?: Record<string, string>; summary?: string | null; expected_started_at?: string | null };
    result: { status: 'delivered' | 'duplicate'; node: string; iter: number; signal: string };
  };
  subscribe: { params: { run_id?: string; canvas_id?: string }; result: { ok: true } };
  canvas_focus: { params: CanvasFocus; result: CanvasFocusResult };
  canvas_focus_ack: { params: { request_id: number; selected: boolean }; result: { ok: true } };
  shutdown: { params: Record<string, never>; result: { ok: true } };
};

export type IpcMethod = keyof IpcMethods;

export interface IpcRequest<M extends IpcMethod = IpcMethod> {
  id: number;
  method: M;
  params: IpcMethods[M]['params'];
}

export type IpcResponse = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string };

/**
 * What became of the diff that a gate shows for review. An empty one (`empty`: nothing changed) is a result like any
 * other; `failed` means that Git could not make it, so that nobody can have reviewed the commit. What is approved is the
 * very text in `file`, told by its digest.
 */
export type DiffStatus =
  | { status: 'ok'; base_sha: string; head_sha: string; file: string; sha256: string; size: number; empty: boolean }
  | { status: 'failed'; base_sha: string; head_sha: string; error: string };

/** Where a choice leads now: over which edge, to which step, and for a loop how often that was taken (`exhausted`: it is used up, so the run goes on to `to` instead, or nowhere: null). */
export interface AuditRoute {
  edge: string;
  to: string | null;
  kind: DeliveryKind;
  traversals?: number;
  max?: number;
}

/** All that somebody accepts who confirms a choice, as the daemon sees it now. Clients show it and send its version back. */
export interface ConfirmInfo {
  /** Of everything below, of the run, the gate, its iteration and the note, and of how often any of it changed so far. */
  audit_version: string;
  choice: string;
  label: string;
  question: string;
  /** What would be landed on; null when the choice is about no commit. */
  branch: string | null;
  base_sha: string | null;
  integration_sha: string | null;
  commit_count: number | null;
  /** Null when there is no integration branch, or the gate has no diff to show. */
  diff_status: DiffStatus | null;
  routes: AuditRoute[];
  tests: { status: TestStatus | 'not run' | 'n/a'; /** Each test step that ran at this commit. */ outcomes: { node: string; status: TestStatus }[] };
  overrides: string[];
  /** Tests were skipped at this SHA: landing needs `ack_untested` = integration_sha, not just confirm_sha. */
  requires_ack: boolean;
  /** The same in one line, for a client that only prints it. */
  text: string;
}

/**
 * `stale_audit`: somebody confirmed, but not what holds now (`why`). Nothing was decided, and `needs_confirm` is the page
 * to read and accept anew. Without it nobody confirmed yet.
 */
export type GateAnswer = { ok: true } | { ok: false; needs_confirm: ConfirmInfo; stale_audit?: { sent: string | null; why: string } };

/** How a token travelled: along its edge, back over a loop, or to the `on_exhausted` target of a used-up loop. */
export type DeliveryKind = 'forward' | 'loop' | 'exhausted';

/** One token that reached a node: the workflow edge it came over and the iteration of the edge's source that sent it. */
export interface EdgeDelivery {
  /** For `exhausted`: the loop that ran out (its token goes to `on_exhausted`, not to the loop's target). */
  edgeId: string;
  fromIteration: number;
  /** Activation generation of the sending iteration. */
  generation: number;
  kind: DeliveryKind;
  /** Sent by a join: what made it fire. An input kept from an earlier round is not in here. */
  via?: EdgeDelivery[];
}

/** One delivery as it happened. `sequence` grows by one per delivery of the run and is the same after a replay. */
export interface EdgeTransition extends Omit<EdgeDelivery, 'via'> {
  sequence: number;
}

/** The most transitions a snapshot carries: the latest ones, oldest first. */
export const MAX_TRANSITIONS = 64;

export type NodeView = {
  id: string;
  type: string;
  status: string;
  iter: number;
  label: string;
  /** What activated this iteration (empty: nothing yet; absent from older daemons, which cannot say). */
  arrivals?: EdgeDelivery[];
  /** Timing of this iteration, from the replayable node history. */
  started_at?: string | null;
  finished_at?: string | null;
  provider?: string | null;
  block_id?: string | null;
  session_id?: string | null;
  detail?: string | null;
  /** `seq`: which raising of this hold it is, `at`: when that was (both absent from older daemons). */
  holds?: { id: string; seq?: number; reason: string; detail: string; at?: string }[];
  manual_ports?: string[];
  /** A finished node whose completion routing stopped (nothing went downstream) in the current round: Retry/Restart apply. */
  rerunnable?: boolean;
  /** Attach slot (attach agent nodes only). */
  slot?: string | null;
  choices?: { id: string; label: string; key?: string; note: string; landing: boolean }[];
  usage?: { input: number; cache_read: number; cache_write: number; output: number } | null;
  ui?: { x?: number; y?: number; order?: number } | null;
  /** A wait step that is waiting now: for which signal, until when (null: for as long as it takes), and what to call to send it (shown by `signalHelp`), with what type of data. */
  wait?: { signal: string; deadline: string | null; command: string; data?: Record<string, string> };
  /** End nodes: how the run ends there (absent from older daemons). */
  outcome?: 'completed' | 'stopped' | 'failed';
  /** A gate's review diff, once it was tried (absent while it was not, for a gate without one, and from older daemons). */
  diff_status?: DiffStatus;
  /** Main artifact path of the latest iteration (output.md / shell.log / report.md / feedback.md). */
  artifact?: string | null;
  /** Extra artifacts (diff.patch, gate.md) for the viewer. */
  artifacts?: string[];
  /**
   * What is in the place of an artifact and is not to be opened (a link out of the run, not a file). Neither of the two
   * above names it. `at`: its place among all of them (`orderedArtifacts`).
   */
  refused_artifacts?: { file: string; why: string; at?: number }[];
};

/** All files of a step in their order, the main one first, also those that are refused: each where it would be if it was not. */
export function orderedArtifacts(n: Pick<NodeView, 'artifact' | 'artifacts' | 'refused_artifacts'>): string[] {
  const out = [...new Set([n.artifact, ...(n.artifacts ?? [])].filter((f): f is string => !!f))];
  for (const r of [...(n.refused_artifacts ?? [])].sort((a, b) => (a.at ?? 0) - (b.at ?? 0))) if (!out.includes(r.file)) out.splice(r.at ?? 0, 0, r.file);
  return out;
}

/**
 * `pending`: not begun. `attempting`: begun, and how it ends is not known yet. `failed`: it did not get there.
 * `unknown`: it may have got there (the engine died meanwhile, or no answer came).
 */
export type HookDeliveryState = 'pending' | 'attempting' | 'delivered' | 'failed' | 'unknown';

/** One notification of one hook. */
export interface HookDeliverySummary {
  delivery_id: string;
  hook_id: string;
  event: 'gate' | 'hold' | 'finish';
  /** What it tells of: `gate/review/1#9`. */
  transition_id: string;
  state: HookDeliveryState;
  attempts: number;
  error: string | null;
  /** When it is sent again by itself; null: only when somebody asks for it. */
  next_retry_at: string | null;
}

export interface HooksSummary {
  counts: Record<HookDeliveryState, number>;
  /** Those that failed or are unknown, the latest last (at most MAX_HOOK_PROBLEMS). */
  problems: HookDeliverySummary[];
  /** Why nothing can be sent now: what is sent could not be written down first. */
  blocked?: string;
}
export const MAX_HOOK_PROBLEMS = 20;

export interface RunSnapshot {
  run_id: string;
  repo: string;
  workflow: string;
  state: string;
  detail: string;
  rex_session: string | null;
  canvas_block: string | null;
  started_at: string | null;
  workflow_changed: boolean;
  nodes: NodeView[];
  edges: {
    id: string;
    from: string;
    port: string;
    to: string;
    loop: boolean;
    max: number | null;
    traversals: number;
    on_exhausted: string | null;
    /** The label set in the workflow (absent when there is none, and from older daemons). */
    label?: string;
    /** Place of `port` among the ports its node declares (absent from older daemons). */
    priority?: number;
  }[];
  holds: { id: string; seq?: number; node: string; reason: string; detail: string; at?: string }[];
  /** The latest deliveries (at most MAX_TRANSITIONS). A client shows those past the last sequence it saw (absent from older daemons). */
  transitions?: EdgeTransition[];
  overrides: string[];
  /** Setup warnings (e.g. a copy_untracked file that is not gitignored), once each. */
  warnings?: string[];
  /** Scheduling paused by the user (independent of the derived state, which stays "running" while nodes are active). */
  paused?: boolean;
  /** What became of the run's notification hooks (absent when it has none, and from older daemons). */
  hooks?: HooksSummary;
  /** Attach slot → the pane it is bound to now (absent when the run has no bound slot). */
  bindings?: Record<string, string>;
  generation: number;
}

export type CanvasFocusEvent = FocusTarget & {
  event: 'canvas_focus';
  request_id: number;
  run_id: string;
  canvas_id: string;
  snapshot: RunSnapshot | null;
};
/** The run's folder was deleted: there will be no more updates of it. Older clients ignore this. */
export type RunRemovedEvent = { event: 'run_removed'; run_id: string };
export type IpcEvent = { event: 'run_update'; run_id: string; snapshot: RunSnapshot } | RunRemovedEvent | CanvasFocusEvent;
