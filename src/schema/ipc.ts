/**
 * Daemon socket protocol: newline-delimited JSON over `~/.local/state/rex-wf/daemon.sock` (0600).
 * Request:  { id, method, params }      Response: { id, ok: true, result } | { id, ok: false, error }
 * Events (subscriptions): { event: 'run_update', run_id, snapshot }
 */
import type { TestStatus } from './events.ts';

/**
 * 3: canvas registration and acknowledged focus events.
 * 2: gate_decide `ack_untested` + ConfirmInfo `ack_required` (skipped tests). A protocol-1 daemon would
 * treat a no-op test as passed and land without the acknowledgment, so clients refuse it (connectDaemon).
 */
export const PROTOCOL_VERSION = 4;

/**
 * What a daemon of this protocol may or may not do yet (`hello`). `reply_sources`: it never binds a run to
 * a tab the run's replies were copied from, even when `inputs/manifest.json` is lost. `same_host`: it never
 * types into an attached pane of another host. `shell_argv`: it knows a shell step's `argv`, `env`, `subdir`
 * and every `cwd`; an older one cannot read a workflow that has them. `shell_result_json`: likewise a shell
 * step's `result_mode: "json"`, and data fields that are numbers or booleans. `notify_hooks`: likewise a
 * workflow's `notifications`; it also has `hook_retry`. `wait_signal`: likewise a `wait` step; it also has
 * `signal`. `native_canvas`: it opens a run in a `com.rexwf.canvas` block where Rex has one; an older one may open a
 * terminal with a Monitor below it, whatever the plugin can do.
 */
export const DAEMON_FEATURES = ['notify', 'reply_sources', 'same_host', 'shell_argv', 'shell_result_json', 'notify_hooks', 'wait_signal', 'native_canvas'] as const;
export type DaemonFeature = (typeof DAEMON_FEATURES)[number];

export interface RunRef {
  run_id: string;
}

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
  start_run: { params: { repo: string; run_id: string }; result: { ok: true } };
  status: { params: { run_id?: string; repo?: string }; result: { runs: RunSnapshot[] } };
  pause: { params: RunRef; result: { ok: true } };
  resume: { params: RunRef; result: { ok: true } };
  stop: { params: RunRef; result: { ok: true } };
  gate_decide: {
    /**
     * `ack_untested`: the SHA whose skipped tests the user acknowledged (ConfirmInfo.ack_required).
     * `expected_*`: of the run that the user saw. The daemon refuses when another one has the id now.
     */
    params: RunRef & { node: string; iter: number; choice: string; note?: string | null; confirm_sha?: string | null; ack_untested?: string | null; expected_repo?: string | null; expected_started_at?: string | null };
    result: { ok: true } | { ok: false; needs_confirm: ConfirmInfo };
  };
  /** `expected_iter`: the iteration that the user saw. Refused when the step is in another one now. */
  recover: {
    params: RunRef & { node: string; action: 'resume' | 'restart' | 'retry' | 'complete' | 'rebind' | 'clear' | 'reintegrate'; port?: string; block_id?: string; hold?: string; provider?: string; expected_iter?: number | null };
    result: { ok: true; detail?: string };
  };
  /** Send notifications again that failed or whose outcome is unknown: `delivery_id`, or all of them. Answers once that is on disk. */
  hook_retry: { params: RunRef & { delivery_id?: string; all?: boolean }; result: { ok: true; queued: string[] } };
  /**
   * Something outside has happened that iteration `iter` of a wait step waits for. `duplicate`: it was told that before, by this very `signal_id`.
   * `expected_started_at`: when the run began that the sender means. Refused when another run has the id now.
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

export interface ConfirmInfo {
  choice: string;
  label: string;
  approved_sha: string | null;
  commit_count: number | null;
  tests: string;
  overrides: string[];
  text: string;
  test_status?: TestStatus | 'not run' | 'n/a';
  /** Tests were skipped at this SHA: landing needs `ack_untested` = approved_sha, not just confirm_sha. */
  ack_required?: boolean;
}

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
  /** `seq`: which raising of this hold it is (absent from older daemons). */
  holds?: { id: string; seq?: number; reason: string; detail: string }[];
  manual_ports?: string[];
  /** A finished node whose completion routing stopped (nothing went downstream) in the current round: Retry/Restart apply. */
  rerunnable?: boolean;
  /** Attach slot (attach agent nodes only). */
  slot?: string | null;
  choices?: { id: string; label: string; key?: string; note: string; landing: boolean }[];
  usage?: { input: number; cache_read: number; cache_write: number; output: number } | null;
  ui?: { x?: number; y?: number; order?: number } | null;
  /** A wait step that is waiting now: for which signal, until when (null: for as long as it takes), and what to call to send it. */
  wait?: { signal: string; deadline: string | null; command: string };
  /** End nodes: how the run ends there (absent from older daemons). */
  outcome?: 'completed' | 'stopped' | 'failed';
  /** Main artifact path of the latest iteration (output.md / shell.log / report.md / feedback.md). */
  artifact?: string | null;
  /** Extra artifacts (diff.patch, gate.md) for the viewer. */
  artifacts?: string[];
};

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
  holds: { id: string; seq?: number; node: string; reason: string; detail: string }[];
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
