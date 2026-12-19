// Narrow subpath: the SDK barrel imports telemetry, which installs postmortem
// signal handlers that would exit the review worker with 143 on SIGTERM.
import { dispatchedToolIdentity, isNonDispatchedToolEvent } from "@gajae-code/agent-core/tool-dispatch-identity";
import type { FallbackTriggerClass } from "@gajae-code/ai/utils/fallback-transport";
import type { AgentSession, AgentSessionEvent } from "@gajae-code/coding-agent/session/agent-session";

export const REVIEW_CRITIC_EVIDENCE_ERROR = "Review required critic evidence is incomplete or invalid";
/** Which rule rejected, as a fixed non-secret code for retained diagnostics. */
export const REVIEW_CRITIC_REJECTIONS = [
  "task_request",
  "task_context",
  "task_shape",
  "task_repeat",
  "subagent_action",
  "child_agent",
  "child_unadmitted",
  "child_id",
  "child_repeat",
  "child_order",
  /** No longer produced: a failed critic now needs a replacement. Kept for earlier files. */
  "child_failed",
  "child_status",
  /** No longer produced: a critic that completes without a submission now needs a replacement. Kept for earlier files. */
  "child_yield",
  "incomplete",
  /** A replacement task call named an axis that does not need one. */
  "replacement_axis",
  /** A replacement task call exceeded the per-axis replacement bound. */
  "replacement_limit",
] as const;
export type ReviewCriticRejection = (typeof REVIEW_CRITIC_REJECTIONS)[number];
/**
 * Why the SDK answered an initial task call without scheduling a critic, as a
 * fixed code taken from the start of its answer; the answer text is not kept.
 */
export const REVIEW_TASK_REFUSALS = [
  "spawn_gate",
  "unknown_agent",
  "agent_disabled",
  "invalid_tasks",
  "invalid_task_ids",
  "repository_binding",
  "isolation",
  "spawn_denied",
  "background_unavailable",
  "execution_failed",
  "other",
] as const;
export type ReviewTaskRefusal = (typeof REVIEW_TASK_REFUSALS)[number];
const TASK_REFUSAL_PREFIXES: ReadonlyArray<readonly [string, ReviewTaskRefusal]> = [
  ["Task spawn gate rejected", "spawn_gate"],
  ["Unknown agent", "unknown_agent"],
  ["Invalid task ids", "invalid_task_ids"],
  ["Invalid tasks", "invalid_tasks"],
  ["Session repository binding rejected", "repository_binding"],
  ["Task isolation is disabled", "isolation"],
  ["Isolated task execution requires", "isolation"],
  ["Cannot spawn", "spawn_denied"],
  ["Subagent background execution is unavailable", "background_unavailable"],
  ["Task execution failed", "execution_failed"],
];
function taskRefusal(result: unknown): ReviewTaskRefusal {
  const content = record(result)?.content;
  const first = Array.isArray(content) ? record(content[0]) : undefined;
  const text = typeof first?.text === "string" ? first.text : "";
  if (/^Agent "[^"]*" is disabled in settings/.test(text)) return "agent_disabled";
  return TASK_REFUSAL_PREFIXES.find(([prefix]) => text.startsWith(prefix))?.[1] ?? "other";
}
/**
 * Why a critic failed, aborted or paused, read from the fields the SDK leaves
 * on its final progress. The progress carries no error text, so each code names
 * the SDK branch that is consistent with those fields, not a confirmed root cause.
 */
export const REVIEW_CRITIC_FAILURE_CAUSES = [
  /** `setupFailure`: the child failed before its first provider request. */
  "setup_failure",
  /** The last yield is `{ error }`: the critic gave up on its own task. */
  "yield_aborted",
  /** `retryFailure` with an attempt: provider auto-retry gave up. */
  "retry_exhausted",
  /** `retryFailure` at attempt 0: the SDK could not publish the child output. */
  "output_publication",
  /** A successful yield without data. */
  "null_yield",
  /** A yield with data that still ended failed and needs a replacement: the SDK placeholder check. */
  "yield_rejected",
  /** Failed with no yield and no other fact: a provider or local error, or an empty no-yield exit. */
  "no_yield",
  /** Completed without a successful yield that carries data, such as prose only. */
  "no_submission",
  /** The SDK scheduled the rest of the task call but could not start this critic. */
  "not_scheduled",
  /** Aborted without a yielded abort: the parent signal or an aborted provider stream. */
  "interrupted",
  /** The child paused. */
  "paused",
  /** Only a lifecycle status was seen, which carries no failure fields. */
  "unknown",
  /**
   * Ended failed after a successful, non-placeholder yield with data, such as a
   * terminal provider failure after the submission or the SDK's output schema
   * check. The submission stands: the axis counts as completed, not replaced.
   * Absent from files written by 0.2.4 and earlier.
   */
  "submitted_then_failed",
] as const;
export type ReviewCriticFailureCause = (typeof REVIEW_CRITIC_FAILURE_CAUSES)[number];
/** The SDK's typed provider failure classes, counted for `retry_exhausted`. */
export const REVIEW_PROVIDER_FAILURE_CLASSES = [
  "rate_limit",
  "quota",
  "auth",
  "credential",
  "server",
  "unknown",
  "other",
] as const satisfies readonly FallbackTriggerClass[];
type UnlistedProviderFailureClass = Exclude<FallbackTriggerClass, (typeof REVIEW_PROVIDER_FAILURE_CLASSES)[number]>;
// Fails to compile if the pinned SDK adds a class this list does not name.
export const REVIEW_PROVIDER_FAILURE_CLASSES_COMPLETE: [UnlistedProviderFailureClass] extends [never] ? true : never =
  true;
/** Counts only; every key is always present. */
export interface ReviewCriticFailures {
  /** Critics of the five axes that failed, aborted or paused before every axis completed. */
  total: number;
  /** Replacement critics the SDK scheduled. */
  replacements: number;
  byCause: Record<ReviewCriticFailureCause, number>;
  /** `retry_exhausted` failures by the SDK's class of the last failed attempt, when it typed one. */
  byFailureClass: Record<FallbackTriggerClass, number>;
}
export const REVIEW_CONTROL_RECOVERY_LIMIT = 16;
export const REVIEW_CONTROL_PHASES = ["launch", "initial_cohort", "replacement"] as const;
export type ReviewControlPhase = (typeof REVIEW_CONTROL_PHASES)[number];
export const REVIEW_CONTROL_ACTIONS = ["steer", "resume", "pause", "cancel", "missing_or_unknown"] as const;
export type ReviewControlAction = (typeof REVIEW_CONTROL_ACTIONS)[number];
export const REVIEW_CONTROL_PROOFS = ["blocked_before_dispatch", "dispatched", "unknown"] as const;
export type ReviewControlProof = (typeof REVIEW_CONTROL_PROOFS)[number];
export const REVIEW_CONTROL_OUTCOMES = ["none", "pending", "recovered", "rejected"] as const;
export type ReviewControlOutcome = (typeof REVIEW_CONTROL_OUTCOMES)[number];
export const REVIEW_CONTROL_WATCHDOG_REASONS = ["stall", "runtime"] as const;
export type ReviewControlWatchdogReason = (typeof REVIEW_CONTROL_WATCHDOG_REASONS)[number];
export interface ReviewCriticControlAttempt {
  /** Monotonic positive observation order; continuity is not required. */
  order: number;
  phase: ReviewControlPhase;
  action: ReviewControlAction;
  proof: ReviewControlProof;
  missingAxes: ReviewCriticAxis[];
  watchdog: ReviewControlWatchdogReason | null;
}
export interface ReviewCriticControlRecovery {
  limit: number;
  omittedAttempts: number;
  attempts: ReviewCriticControlAttempt[];
  replacement: { scheduled: number; axes: ReviewCriticAxis[] };
  outcome: ReviewControlOutcome;
}
export function emptyReviewControlRecovery(): ReviewCriticControlRecovery {
  return {
    limit: REVIEW_CONTROL_RECOVERY_LIMIT,
    omittedAttempts: 0,
    attempts: [],
    replacement: { scheduled: 0, axes: [] },
    outcome: "none",
  };
}
export interface ReviewCriticEvidenceSummary {
  rejection: ReviewCriticRejection | null;
  /** Task calls before every axis completed (initial or replacement) that the SDK answered without scheduling a critic. */
  unscheduledInitialCalls: number;
  /** Why the SDK answered the last of those calls so. */
  lastRefusal: ReviewTaskRefusal | null;
  criticFailures: ReviewCriticFailures;
  controlRecovery: ReviewCriticControlRecovery;
}

// Mirrors the SDK placeholder-yield check (`findPlaceholderYieldPath` and its
// helpers in task/executor.ts, not exported in 0.22.2), including the JSON-string
// normalization it runs first. A test pins it against `finalizeSubprocessOutput`.
const PLACEHOLDER_YIELD_PATTERNS = [
  /^see (?:the )?message body(?:\b|[\s—:.,-])/i,
  /^(?:complete\s+\w+\s+)?returned inline(?:\b|[\s—:.,-])/i,
  /^leader persists(?:\b|[\s—:.,-])/i,
  /^caller persists(?:\b|[\s—:.,-])/i,
];
const PLACEHOLDER_YIELD_FIELDS = new Set(["artifactmarkdown", "finalmarkdown", "fullplan", "markdown", "planmarkdown"]);
function placeholderString(value: string): boolean {
  const trimmed = value.trim();
  return (
    trimmed.length > 0 && trimmed.length <= 500 && PLACEHOLDER_YIELD_PATTERNS.some((pattern) => pattern.test(trimmed))
  );
}
function placeholderPath(value: unknown, depth: number, inspectStrings: boolean): boolean {
  if (typeof value === "string") return inspectStrings && placeholderString(value);
  if (!value || typeof value !== "object" || depth > 4) return false;
  if (Array.isArray(value)) return value.some((item) => placeholderPath(item, depth + 1, false));
  return Object.entries(value).some(([key, item]) =>
    placeholderPath(item, depth + 1, PLACEHOLDER_YIELD_FIELDS.has(key.replace(/[^a-z0-9]/gi, "").toLowerCase())),
  );
}
/** Whether the SDK rejects this successful yield's data as a placeholder for the real payload. */
export function placeholderYield(data: unknown): boolean {
  let value: unknown = data ?? null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("["))
      try {
        value = JSON.parse(trimmed) as unknown;
      } catch {}
  }
  return placeholderPath(value, 0, true);
}

function lastYield(progress: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const yielded = record(progress?.extractedToolData)?.yield;
  return Array.isArray(yielded) ? record(yielded.at(-1)) : undefined;
}

/**
 * A failed critic whose submission stands: no setup or retry failure, and its
 * last yield is a successful one with data that is not a placeholder. The SDK
 * then still hands the coordinator that data in the critic's output; only its
 * exit status is a failure (a terminal failure after the yield, or a schema the
 * coordinator set). Reads the yield's status, and its data only for the
 * placeholder check; nothing is kept.
 */
function submittedThenFailed(status: unknown, progress: Record<string, unknown> | undefined): boolean {
  if (status !== "failed" || !progress) return false;
  if (progress.setupFailure !== undefined && progress.setupFailure !== null) return false;
  if (record(progress.retryFailure)) return false;
  const last = lastYield(progress);
  return (
    last?.status === "success" &&
    last.data !== null &&
    last.data !== undefined &&
    (last.error === null || last.error === undefined) &&
    !placeholderYield(last.data)
  );
}

/** Fixed codes only: no error message or assignment is read, and yield data only for the placeholder check. */
function failureCause(
  status: unknown,
  progress: Record<string, unknown> | undefined,
): { cause: ReviewCriticFailureCause; failureClass?: FallbackTriggerClass } {
  if (!progress) return { cause: "unknown" };
  if (progress.setupFailure !== undefined && progress.setupFailure !== null) return { cause: "setup_failure" };
  const last = lastYield(progress);
  if (last?.status === "aborted") return { cause: "yield_aborted" };
  const retry = record(progress.retryFailure);
  if (retry) {
    if (retry.attempt === 0) return { cause: "output_publication" };
    const failureClass = REVIEW_PROVIDER_FAILURE_CLASSES.find((name) => name === retry.failureClass);
    return { cause: "retry_exhausted", ...(failureClass && { failureClass }) };
  }
  if (last?.status === "success") {
    if (last.data === null || last.data === undefined) return { cause: "null_yield" };
    if (status === "failed") return { cause: "yield_rejected" };
  }
  if (status === "paused") return { cause: "paused" };
  if (status === "aborted") return { cause: "interrupted" };
  return { cause: status === "failed" && !last ? "no_yield" : "unknown" };
}

export const REVIEW_CRITIC_AXES = ["A1", "A2", "A3", "A4", "A5"] as const;
export type ReviewCriticAxis = (typeof REVIEW_CRITIC_AXES)[number];
/**
 * Where the gate stands once the coordinator's turn has ended, without latching
 * a rejection: what, if anything, the coordinator still has to do.
 */
export type ReviewCriticGateState =
  | { kind: "accepted" }
  /** A rule rejected; the review cannot recover in this session. */
  | { kind: "rejected" }
  /** No critic was ever scheduled: the initial five-task call is still due. */
  | { kind: "launch" }
  /** These axes have no completed critic and none running, and each may still be relaunched. */
  | { kind: "relaunch"; axes: ReviewCriticAxis[] }
  /** An axis needs a critic but its relaunch bound is spent. */
  | { kind: "exhausted" }
  /** Critics are still running or unsettled, or the last final message came before they finished. */
  | { kind: "await"; settled: boolean };
const AXES = REVIEW_CRITIC_AXES;
type Axis = ReviewCriticAxis;
type PreCohortSubagentAction = "allowed" | "control" | "malformed";
function preCohortSubagentAction(action: unknown): PreCohortSubagentAction {
  if (action === "list" || action === "inspect" || action === "await") return "allowed";
  if (action === "steer" || action === "resume" || action === "pause" || action === "cancel") return "control";
  return "malformed";
}
/** Replacement critics allowed per axis after its initial critic. */
export const REVIEW_CRITIC_REPLACEMENT_LIMIT = 2;
interface AxisCritic {
  /** The current critic of this axis; null until one is bound, and again once a replacement is requested. */
  id: string | null;
  started: boolean;
  submitted: boolean;
  progressCompleted: boolean;
  lifecycleCompleted: boolean;
  /** The current critic failed and no replacement has been requested. */
  needsReplacement: boolean;
  /** The current critic ended failed but its submission stands (`submitted_then_failed`). */
  recovered: boolean;
  replacements: number;
  /** Earlier critics of this axis that failed or were replaced; their late events are ignored. */
  retired: Set<string>;
  /** This axis's state before its pending replacement call, restored if the SDK schedules nothing. */
  previous: Omit<AxisCritic, "retired" | "previous"> | null;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Trusted root-SDK observations, never checkpoint-file or model-text authority.
 * Only critic identities, fixed counters and closed flags live in memory; no assignments, messages or result data are retained.
 * Yield data is read only for the SDK's placeholder check, never kept.
 * This proves dispatch/submission/completion, not semantic quality or independent reasoning.
 */
export class ReviewCriticEvidence {
  private admitted = false;
  /** The validated task call before every axis completed whose result has not arrived yet; `axes` is set for a replacement. */
  private pending: { id: string; axes: Axis[] | null } | null = null;
  private validatedCalls = 0;
  private unscheduled = 0;
  private lastRefusal: ReviewTaskRefusal | null = null;
  private readonly failures: ReviewCriticFailures = {
    total: 0,
    replacements: 0,
    byCause: Object.fromEntries(REVIEW_CRITIC_FAILURE_CAUSES.map((cause) => [cause, 0])) as Record<
      ReviewCriticFailureCause,
      number
    >,
    byFailureClass: Object.fromEntries(REVIEW_PROVIDER_FAILURE_CLASSES.map((name) => [name, 0])) as Record<
      FallbackTriggerClass,
      number
    >,
  };
  private rejection: ReviewCriticRejection | null = null;
  private controlOrder = 0;
  private readonly controlAttempts: ReviewCriticControlAttempt[] = [];
  private controlOmittedAttempts = 0;
  private controlReplacementScheduled = 0;
  private readonly controlReplacementAxes: Axis[] = [];
  private watchdogReason: ReviewControlWatchdogReason | null = null;
  private failed = false;
  /** Every axis has a successfully yielded critic that completed, or failed with its submission standing. */
  private initialComplete = false;
  private candidateReady = false;
  private readonly critics = new Map<Axis, AxisCritic>(
    AXES.map((axis) => [
      axis,
      {
        id: null,
        started: false,
        submitted: false,
        progressCompleted: false,
        lifecycleCompleted: false,
        needsReplacement: false,
        recovered: false,
        replacements: 0,
        retired: new Set<string>(),
        previous: null,
      },
    ]),
  );

  private readonly reportedAxes = new Set<Axis>();

  constructor(
    private readonly statuses: () => ReturnType<AgentSession["getSubagentLifecycleStatuses"]>,
    private readonly onAcceptedAxes?: (axes: readonly ReviewCriticAxis[]) => void,
  ) {}

  private reject(reason: ReviewCriticRejection): never {
    this.failed = true;
    this.rejection ??= reason;
    throw new Error(REVIEW_CRITIC_EVIDENCE_ERROR);
  }

  summary(): ReviewCriticEvidenceSummary {
    const hasControlAttempts = this.controlAttempts.length > 0 || this.controlOmittedAttempts > 0;
    return {
      rejection: this.rejection,
      unscheduledInitialCalls: this.unscheduled,
      lastRefusal: this.lastRefusal,
      criticFailures: {
        ...this.failures,
        byCause: { ...this.failures.byCause },
        byFailureClass: { ...this.failures.byFailureClass },
      },
      controlRecovery: {
        limit: REVIEW_CONTROL_RECOVERY_LIMIT,
        omittedAttempts: this.controlOmittedAttempts,
        attempts: this.controlAttempts.map((attempt) => ({ ...attempt, missingAxes: [...attempt.missingAxes] })),
        replacement: hasControlAttempts
          ? { scheduled: this.controlReplacementScheduled, axes: [...this.controlReplacementAxes] }
          : { scheduled: 0, axes: [] },
        outcome: !hasControlAttempts
          ? "none"
          : this.rejection !== null
            ? "rejected"
            : this.initialComplete
              ? "recovered"
              : "pending",
      },
    };
  }

  /** Records the latest host watchdog cancellation reason for later control observations. */
  observeWatchdog(reason: ReviewControlWatchdogReason): void {
    this.watchdogReason = reason;
  }

  private recordControlAttempt(action: ReviewControlAction, proof: ReviewControlProof): void {
    this.controlOrder = Math.min(Number.MAX_SAFE_INTEGER, this.controlOrder + 1);
    if (this.controlAttempts.length >= REVIEW_CONTROL_RECOVERY_LIMIT) {
      this.controlOmittedAttempts = Math.min(Number.MAX_SAFE_INTEGER, this.controlOmittedAttempts + 1);
      return;
    }
    const missingAxes = this.pendingAxes();
    const phase: ReviewControlPhase = !this.admitted
      ? "launch"
      : missingAxes.length > 0
        ? "replacement"
        : "initial_cohort";
    this.controlAttempts.push({
      order: this.controlOrder,
      phase,
      action,
      proof,
      missingAxes: [...missingAxes],
      watchdog: this.watchdogReason,
    });
  }

  /** Whether the five-axis initial cohort has not yet qualified; controls are forbidden until it does. */
  initialCohortPending(): boolean {
    return !this.initialComplete;
  }

  /**
   * Axes that have no completed critic and none running: every axis before the
   * initial cohort is scheduled, then the axes whose critic failed and has not
   * been relaunched. An axis whose replacement bound is spent stays listed;
   * see `replacementsLeft`.
   */
  pendingAxes(): Axis[] {
    if (this.initialComplete) return [];
    if (!this.admitted) return [...AXES];
    return AXES.filter((axis) => this.critics.get(axis)!.needsReplacement);
  }

  replacementsLeft(axis: Axis): number {
    return REVIEW_CRITIC_REPLACEMENT_LIMIT - this.critics.get(axis)!.replacements;
  }

  /** Reads the gate between coordinator turns; unlike `assertAccepted`, never rejects. */
  state(): ReviewCriticGateState {
    if (this.failed) return { kind: "rejected" };
    const settled = this.initialComplete && this.settled();
    if (settled && this.candidateReady) return { kind: "accepted" };
    if (!this.admitted) return { kind: "launch" };
    const axes = this.pendingAxes();
    if (axes.length === 0) return { kind: "await", settled };
    return axes.every((axis) => this.replacementsLeft(axis) > 0) ? { kind: "relaunch", axes } : { kind: "exhausted" };
  }

  private settled(): boolean {
    return this.statuses().every((status) => status === "completed" || status === "failed" || status === "cancelled");
  }

  /**
   * Validates a task call made after the initial cohort was scheduled and before
   * every axis completed. It may name an axis whose critic failed, or one whose
   * critic ended failed after a submission that stands: the SDK reports that one
   * failed, so the coordinator may relaunch it, and the new critic then counts.
   */
  private replacement(ids: unknown[]): Axis[] {
    if (ids.some((id) => !AXES.includes(id as Axis)) || new Set(ids).size !== ids.length) this.reject("task_shape");
    const axes = ids as Axis[];
    if (
      axes.some((axis) => {
        const critic = this.critics.get(axis)!;
        return !critic.needsReplacement && !critic.recovered;
      })
    )
      this.reject("replacement_axis");
    if (axes.some((axis) => this.critics.get(axis)!.replacements >= REVIEW_CRITIC_REPLACEMENT_LIMIT))
      this.reject("replacement_limit");
    for (const axis of axes) {
      const critic = this.critics.get(axis)!;
      const { retired, previous: _, ...state } = critic;
      critic.previous = state;
      // An axis whose critic was never scheduled has no identity to retire.
      if (critic.id !== null) retired.add(critic.id);
      Object.assign(critic, {
        id: null,
        started: false,
        submitted: false,
        progressCompleted: false,
        lifecycleCompleted: false,
        needsReplacement: false,
        recovered: false,
        replacements: critic.replacements + 1,
      });
    }
    return axes;
  }

  observeSession(event: AgentSessionEvent): void {
    if (event.type === "tool_execution_start") {
      this.candidateReady = false;
      if (event.toolName === "task") {
        const args = record(event.args);
        const tasks = args?.tasks;
        // Only the initial cohort and axis replacements are axis evidence, so only
        // they must be independent critics. A later followup or countercheck may
        // carry any agent or context: the SDK's spawn allowlist still admits only
        // critics, and no later critic counts toward an axis.
        if (!this.initialComplete) {
          if (args?.agent !== "critic" || !Array.isArray(tasks) || tasks.length === 0) this.reject("task_request");
          if (tasks.some((task) => record(task)?.inheritContext !== "none")) this.reject("task_context");
          if (this.pending !== null) this.reject("task_repeat");
          const ids = tasks.map((task) => record(task)?.id);
          let axes: Axis[] | null = null;
          if (this.admitted) axes = this.replacement(ids);
          else if (tasks.length !== AXES.length || AXES.some((axis) => ids.filter((id) => id === axis).length !== 1))
            this.reject("task_shape");
          this.pending = { id: event.toolCallId, axes };
          this.validatedCalls += 1;
        }
      } else if (event.toolName === "subagent" && !this.initialComplete) {
        const rawAction = record(event.args)?.action;
        const kind = preCohortSubagentAction(rawAction);
        if (kind !== "allowed") {
          const action: ReviewControlAction =
            rawAction === "steer" || rawAction === "resume" || rawAction === "pause" || rawAction === "cancel"
              ? rawAction
              : "missing_or_unknown";
          // Proof comes only from the SDK's own non-dispatch/dispatch identity, never
          // from the absence of a veto or a rejected execution.
          const proof: ReviewControlProof = isNonDispatchedToolEvent(event)
            ? "blocked_before_dispatch"
            : dispatchedToolIdentity(event)
              ? "dispatched"
              : "unknown";
          this.recordControlAttempt(action, proof);
          // Only an exact, SDK-marked synthetic event proves no control reached the
          // subagent tool. Missing identity, a clone, or a malformed action fails closed.
          if (kind === "malformed" || proof !== "blocked_before_dispatch") this.reject("subagent_action");
        }
      }
    }
    if (event.type === "tool_execution_end" && this.pending !== null && event.toolCallId === this.pending.id) {
      const { axes } = this.pending;
      this.pending = null;
      // The SDK reports scheduled children as background jobs. A call it answers
      // without one (spawn gate, unknown agent, binding refusal) launched nothing,
      // so it consumes neither the single initial cohort nor a replacement; a
      // corrected call may follow.
      const details = record(record(event.result)?.details);
      const scheduled = details?.async !== undefined;
      if (scheduled) this.admitted = true;
      // A scheduled call may still fail to start some of its critics; the SDK
      // answers each with a failed receipt under the task's id. Those axes need
      // a relaunch like a failed critic.
      const unstarted = new Set<Axis>();
      if (scheduled && Array.isArray(details.results))
        for (const receipt of details.results.map(record))
          if (
            receipt?.status === "failed" &&
            AXES.includes(receipt.id as Axis) &&
            (!axes || axes.includes(receipt.id as Axis))
          )
            unstarted.add(receipt.id as Axis);
      for (const axis of unstarted) {
        const critic = this.critics.get(axis)!;
        if (critic.id === null && !critic.needsReplacement) {
          this.failures.total += 1;
          this.failures.byCause.not_scheduled += 1;
          critic.needsReplacement = true;
        }
      }
      if (axes) {
        // Axes confirmed scheduled: not a failed receipt, or a child independently
        // observed before a no-async result. Both summaries count these axes.
        const scheduledAxes = axes.filter((axis) => {
          const critic = this.critics.get(axis)!;
          return critic.id !== null || (scheduled && !unstarted.has(axis));
        });
        this.failures.replacements += scheduledAxes.length;
        this.controlReplacementScheduled = Math.min(
          Number.MAX_SAFE_INTEGER,
          this.controlReplacementScheduled + scheduledAxes.length,
        );
        for (const axis of scheduledAxes)
          if (!this.controlReplacementAxes.includes(axis)) {
            this.controlReplacementAxes.push(axis);
            this.controlReplacementAxes.sort((a, b) => AXES.indexOf(a) - AXES.indexOf(b));
          }
        if (!scheduled)
          for (const axis of axes) {
            const critic = this.critics.get(axis)!;
            // A child reported before the result proves that axis was scheduled.
            if (critic.id !== null) continue;
            // Nothing was scheduled: the axis returns to its state before the call.
            Object.assign(critic, critic.previous);
            if (critic.id !== null) critic.retired.delete(critic.id);
          }
      }
      if (!scheduled && (axes || !this.admitted)) {
        this.unscheduled += 1;
        this.lastRefusal = taskRefusal(event.result);
      }
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
      this.candidateReady =
        event.message.stopReason !== "error" &&
        event.message.stopReason !== "aborted" &&
        !event.message.content.some((part) => part.type === "toolCall") &&
        this.initialComplete &&
        this.settled();
    }
  }

  private initial(value: unknown, progress: boolean): AxisCritic | undefined {
    const payload = record(value);
    if (!payload || payload.agent !== "critic") this.reject("child_agent");
    // A child of a validated initial call proves it was scheduled, even before its result arrives.
    // Two cohorts still cannot both qualify: each axis binds to one child identity at a time.
    if (!this.admitted && this.validatedCalls === 0) this.reject("child_unadmitted");
    this.admitted = true;
    if (this.initialComplete) return undefined;
    const state = progress ? record(payload.progress) : payload;
    const id = state?.id;
    if (typeof id !== "string" || id.length > 512) this.reject("child_id");
    // In-memory sessions can have a generated namespace. SDK indices are not array positions.
    const match = /(?:^|\.)[0-9]+-(A[1-5])$/.exec(id);
    if (!match) this.reject("child_id");
    const critic = this.critics.get(match[1] as Axis)!;
    // A failed critic's late events neither count nor block its replacement.
    if (critic.retired.has(id)) return undefined;
    // A new identity binds only to an axis whose replacement was requested.
    if (critic.id !== null && critic.id !== id) this.reject("child_id");
    critic.id = id;
    return critic;
  }

  private complete(): void {
    this.initialComplete = [...this.critics.values()].every(
      (critic) => critic.started && critic.submitted && critic.progressCompleted && critic.lifecycleCompleted,
    );
    const satisfied = AXES.filter((axis) => {
      const critic = this.critics.get(axis)!;
      return critic.started && critic.submitted && critic.progressCompleted && critic.lifecycleCompleted;
    });
    const newly = satisfied.filter((axis) => !this.reportedAxes.has(axis));
    if (newly.length > 0) {
      for (const axis of newly) this.reportedAxes.add(axis);
      this.onAcceptedAxes?.(newly);
    }
  }

  /** Counts a critic outcome once per identity and leaves its axis for a replacement. */
  private fail(
    critic: AxisCritic,
    status: unknown,
    progress: Record<string, unknown> | undefined,
    known?: ReviewCriticFailureCause,
  ): void {
    if (!critic.needsReplacement) {
      const { cause, failureClass } = known ? { cause: known } : failureCause(status, progress);
      this.failures.total += 1;
      this.failures.byCause[cause] += 1;
      if (failureClass) this.failures.byFailureClass[failureClass] += 1;
    }
    critic.needsReplacement = true;
    critic.recovered = false;
    critic.submitted = false;
    critic.progressCompleted = false;
    critic.lifecycleCompleted = false;
  }

  observeLifecycle(value: unknown): void {
    if (record(value)?.status === "started") this.candidateReady = false;
    const critic = this.initial(value, false);
    if (!critic) return;
    const status = record(value)?.status;
    if (status === "started") {
      if (critic.started) this.reject("child_repeat");
      critic.started = true;
    } else if (status === "completed" || (status === "failed" && critic.recovered)) {
      // The SDK emits a critic's final progress before its lifecycle end, so a
      // failed critic whose submission stands is already marked `recovered`.
      if (!critic.started) this.reject("child_order");
      if (!critic.needsReplacement) critic.lifecycleCompleted = true;
    } else if (status === "failed" || status === "aborted" || status === "paused") this.fail(critic, status, undefined);
    else this.reject("child_status");
    this.complete();
  }

  observeProgress(value: unknown): void {
    const statusValue = record(record(value)?.progress)?.status;
    if (statusValue === "pending" || statusValue === "running") this.candidateReady = false;
    const critic = this.initial(value, true);
    if (!critic) return;
    const progress = record(record(value)?.progress);
    if (progress?.agent !== "critic") this.reject("child_agent");
    const status = progress.status;
    if (!critic.needsReplacement && submittedThenFailed(status, progress)) {
      if (!critic.started) this.reject("child_order");
      // Counted once per identity, so a repeated final progress adds nothing.
      if (!critic.recovered) {
        this.failures.total += 1;
        this.failures.byCause.submitted_then_failed += 1;
      }
      Object.assign(critic, { recovered: true, submitted: true, progressCompleted: true });
    } else if (status === "failed" || status === "aborted" || status === "paused") this.fail(critic, status, progress);
    else if (status === "completed") {
      if (!critic.started) this.reject("child_order");
      const yielded = record(progress.extractedToolData)?.yield;
      const last = Array.isArray(yielded) ? record(yielded.at(-1)) : undefined;
      if (
        last?.status !== "success" ||
        last.data === null ||
        last.data === undefined ||
        (last.error !== null && last.error !== undefined)
      )
        // Like a failed critic, a completion without a submission leaves its axis for a relaunch.
        this.fail(critic, status, progress, "no_submission");
      else if (!critic.needsReplacement) {
        critic.submitted = true;
        critic.progressCompleted = true;
      }
    } else if (status !== "pending" && status !== "running") this.reject("child_status");
    this.complete();
  }

  assertAccepted(): void {
    // An earlier rejection keeps its own rule.
    if (this.failed || !this.candidateReady || !this.initialComplete || !this.settled()) this.reject("incomplete");
  }
}
