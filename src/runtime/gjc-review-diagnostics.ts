import type { AgentSessionEvent } from "@gajae-code/coding-agent/session/agent-session";
import type { SubagentLifecyclePayload, SubagentProgressPayload } from "@gajae-code/coding-agent/task/types";
import { sha256Hex } from "../contracts/canonical.js";
import { REVIEW_AXES, type ReviewAxis } from "../review/axes.js";
import {
  REVIEW_ADJUDICATION_RECEIPT_LIMIT,
  type ReviewAdjudicationDetail,
  type ReviewAdjudicationReceipt,
} from "./gjc-review-adjudication.js";
import {
  emptyReviewControlRecovery,
  REVIEW_CONTROL_ACTIONS,
  REVIEW_CONTROL_OUTCOMES,
  REVIEW_CONTROL_PHASES,
  REVIEW_CONTROL_PROOFS,
  REVIEW_CONTROL_RECOVERY_LIMIT,
  REVIEW_CONTROL_WATCHDOG_REASONS,
  REVIEW_CRITIC_FAILURE_CAUSES,
  REVIEW_CRITIC_REJECTIONS,
  REVIEW_PROVIDER_FAILURE_CLASSES,
  REVIEW_TASK_REFUSALS,
  type ReviewCriticEvidenceSummary,
} from "./gjc-review-evidence.js";
import {
  emptySteeringSummary,
  REVIEW_STEERING_REASONS,
  REVIEW_STEERING_TURN_LIMIT,
  type ReviewSteeringSummary,
} from "./gjc-review-steering.js";
import {
  emptyWatchdogCounts,
  REVIEW_CRITIC_WATCHDOG_REASONS,
  type ReviewCriticWatchdogCounts,
} from "./gjc-review-watchdog.js";
import { parseReviewProgress, type ReviewProgress, ReviewProgressTracker } from "./review-progress.js";

const ROLES = ["coordinator", "critic", "executor", "planner", "architect", "researcher", "other"] as const;
const STAGES = [
  "startup",
  "activation",
  "prompt",
  "turn",
  "tool",
  "delegation",
  "retry_wait",
  "compaction",
  "idle",
  "terminal",
  "disposal",
] as const;
const STATUSES = ["unknown", "pending", "running", "completed", "failed", "aborted", "paused"] as const;
const TOOLS = ["read", "find", "search", "bash", "task", "subagent", "other"] as const;
const EVENTS = [
  "agent_start",
  "agent_end",
  "agent_failed",
  "turn_start",
  "turn_end",
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "auto_retry_start",
  "auto_retry_end",
  "auto_compaction_start",
  "auto_compaction_end",
  "lifecycle",
  "progress",
  "other",
] as const;
const OUTCOMES = ["running", "completed", "error", "aborted"] as const;
export const REVIEW_DIAGNOSTIC_CHILD_RUN_LIMIT = 64;
const MAX_NUMBER = Number.MAX_SAFE_INTEGER;
const MAX_MS = 365 * 24 * 60 * 60 * 1_000;
const CHILD_STATUSES = ["running", "completed", "failed", "aborted", "paused"] as const;
const REVIEW_ADJUDICATION_RESTORATIONS = ["blocked", "unapplied", "check", "baseline"] as const;
type Role = (typeof ROLES)[number];
type Stage = (typeof STAGES)[number];
type Status = (typeof STATUSES)[number];
type Outcome = (typeof OUTCOMES)[number];

export interface ReviewDiagnosticAggregate {
  role: Role;
  observations: number;
  firstObservedAtMs: number | null;
  lastObservedAtMs: number | null;
  stage: Stage;
  stageStartedAtMs: number;
  stageDurationsMs: number[];
  status: Status;
  events: number[];
  tools: Array<{ name: (typeof TOOLS)[number]; started: number; ended: number; errors: number }>;
  lifecycle: { started: number; completed: number; failed: number; aborted: number; paused: number };
  terminal: {
    completed: number;
    cancelled: number;
    paused: number;
    maintenance: number;
    unspecified: number;
    failed: number;
  };
  assistantStops: { stop: number; length: number; toolUse: number; error: number; aborted: number; other: number };
}

export interface ReviewDiagnosticChildRun {
  idDigest: string;
  role: Role;
  startedAtMs: number;
  endedAtMs: number | null;
  status: (typeof CHILD_STATUSES)[number];
}

/** SDK observations, not proof of provider computation or complete child drain.
 * Child aggregates describe the latest observation for a role; concurrent children can overlap.
 * Child runs pair lifecycle starts/ends only; overflow/unmatched events prevent full reconciliation.
 * Relative times are host monotonic observations, never producer-supplied timestamps.
 */
/** Result of the review process's own `PR_SET_DUMPABLE=0` call. */
export const REVIEW_HARDENING_RESULTS = ["applied", "failed"] as const;
type Hardening = (typeof REVIEW_HARDENING_RESULTS)[number];

export type ReviewPreviewOutcome = "attempted" | "rejected" | "conflictReturned";

/** Fixed counters for coordinator preview calls; absent until one is observed. */
export interface ReviewPreviewDiagnostics {
  attempted: boolean;
  rejected: boolean;
  conflictReturned: boolean;
}

/** Fixed counters for optional post-verification equivalence work. */
export const REVIEW_EQUIVALENCE_COUNTERS = [
  "originUnique",
  "originAmbiguous",
  "premergeMultiKey",
  "premergeSameTitle",
  "premergeSyntheticUnion",
  "requested",
  "confirmed",
  "rejected",
  "integrated",
  "fallback",
  "cutoff",
  "unintegrated",
  "confirmationNotRequired",
  "confirmationMissing",
] as const;
export type ReviewEquivalenceCounter = (typeof REVIEW_EQUIVALENCE_COUNTERS)[number];
export type ReviewEquivalenceDiagnostics = Record<ReviewEquivalenceCounter, number>;

export interface ReviewExecutionDiagnostics {
  schema: "parang.review-execution-diagnostics.v2";
  sessionId: string | null;
  outcome: Outcome;
  stage: Stage;
  elapsedMs: number;
  abortRequested: boolean;
  terminalAssistantAccepted: boolean;
  /**
   * `failed` means this child was inspectable through `/proc` while it held
   * provider context; it is recorded, never silently ignored. Absent in files
   * written before the field existed.
   */
  hardening?: Hardening;
  /**
   * The critic evidence rule that rejected, if any, and how many initial task
   * calls the SDK answered without scheduling a critic. Absent in files written
   * before the field existed.
   */
  criticEvidence?: ReviewCriticEvidenceSummary;
  /**
   * Follow-up turns the review process sent the coordinator, by fixed reason.
   * Absent in files written before the field existed.
   */
  steering?: ReviewSteeringSummary;
  /**
   * Critics the review process's watchdog cancelled, by reason (`stall`,
   * `runtime`). The gate counts the same critic by its own cause, normally
   * `interrupted`, when it was one of the required axes. Absent in files written
   * before the field existed.
   */
  criticWatchdog?: ReviewCriticWatchdogCounts;
  /**
   * Bounded, rolling progress diagnostics for a later host classifier. Absent
   * in files written before the field existed.
   */
  progress?: ReviewProgress;
  /**
   * Fixed adjudication outcome receipt; absent when the gate emitted none.
   * Absent in files written before the field existed.
   */
  adjudication?: ReviewAdjudicationReceipt;
  adjudicationDetail?: ReviewAdjudicationDetail;
  /**
   * Coordinator preview outcomes observed by the host. Absent until a preview
   * outcome is observed, and in files written before the field existed.
   */
  preview?: ReviewPreviewDiagnostics;
  /**
   * Fixed equivalence work counters. Absent until one is observed, and in files
   * written before the field existed.
   */
  equivalence?: ReviewEquivalenceDiagnostics;
  observedEvents: number;
  counterLimit: number;
  eventNames: typeof EVENTS;
  stageNames: typeof STAGES;
  aggregates: ReviewDiagnosticAggregate[];
  childLifecycle: {
    runLimit: number;
    omittedEvents: number;
    unmatchedEvents: number;
    runs: ReviewDiagnosticChildRun[];
  };
}

function increment(value: number): number {
  return Math.min(MAX_NUMBER, value + 1);
}
function sumCounters(values: number[]): number {
  return values.reduce((sum, value) => Math.min(MAX_NUMBER, sum + value), 0);
}
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function allowed<T extends string>(value: unknown, names: readonly T[], fallback: T): T {
  return names.includes(value as T) ? (value as T) : fallback;
}
const REVIEW_ADJUDICATION_RECEIPT_KEYS = [
  "overflow",
  "exact",
  "logical",
  "multiKey",
  "sameTitle",
  "missing",
  "restoration",
] as const;

/** Strict shared boundary for the fixed, non-secret adjudication receipt. */
export function parseReviewAdjudicationReceipt(value: unknown): ReviewAdjudicationReceipt {
  const raw = record(value);
  if (
    !raw ||
    Object.keys(raw).length !== REVIEW_ADJUDICATION_RECEIPT_KEYS.length ||
    REVIEW_ADJUDICATION_RECEIPT_KEYS.some((key) => !Object.hasOwn(raw, key))
  )
    throw new TypeError("Invalid review adjudication receipt");
  for (const key of ["overflow", "exact", "logical", "multiKey", "sameTitle"] as const)
    if (typeof raw[key] !== "boolean") throw new TypeError("Invalid review adjudication receipt");
  const missing = raw.missing;
  if (
    typeof missing !== "number" ||
    !Number.isSafeInteger(missing) ||
    missing < 0 ||
    missing > REVIEW_ADJUDICATION_RECEIPT_LIMIT
  )
    throw new TypeError("Invalid review adjudication receipt");
  const restoration = raw.restoration;
  if (
    restoration !== null &&
    (typeof restoration !== "string" || !(REVIEW_ADJUDICATION_RESTORATIONS as readonly string[]).includes(restoration))
  )
    throw new TypeError("Invalid review adjudication receipt");
  if (
    restoration !== null &&
    (raw.overflow !== false ||
      raw.exact !== false ||
      raw.logical !== false ||
      raw.multiKey !== false ||
      raw.sameTitle !== false ||
      missing !== 0)
  )
    throw new TypeError("Invalid review adjudication receipt");
  return {
    overflow: raw.overflow as boolean,
    exact: raw.exact as boolean,
    logical: raw.logical as boolean,
    multiKey: raw.multiKey as boolean,
    sameTitle: raw.sameTitle as boolean,
    missing,
    restoration: restoration as ReviewAdjudicationReceipt["restoration"],
  };
}

function adjudicationDetailKeys(receipt: ReviewAdjudicationReceipt | undefined) {
  if (receipt?.multiKey) return ["titleOnly", "citationOnly", "mixed"] as const;
  if (receipt?.restoration === "unapplied")
    return ["site", "axes", "disposition", "blocked", "ambiguous", "unmatched"] as const;
  return [] as const;
}

function copyAdjudicationDetail(value: unknown, receipt: ReviewAdjudicationReceipt | undefined) {
  const raw = record(value);
  if (!raw) return undefined;
  const detail: Record<string, boolean> = {};
  for (const key of adjudicationDetailKeys(receipt)) {
    const flag = raw[key];
    if (!Object.hasOwn(raw, key) || typeof flag !== "boolean") return undefined;
    detail[key] = flag;
  }
  return Object.values(detail).includes(true) ? (detail as ReviewAdjudicationDetail) : undefined;
}

export function parseReviewAdjudicationDetail(
  value: unknown,
  receipt: ReviewAdjudicationReceipt | undefined,
): ReviewAdjudicationDetail {
  const raw = record(value);
  const detail = copyAdjudicationDetail(raw, receipt);
  if (!raw || !detail || Object.keys(raw).length !== Object.keys(detail).length)
    throw new TypeError("Invalid review adjudication detail");
  return detail;
}

/** Strict boundary for the fixed preview outcome booleans; unknown keys and unpaired flags fail. */
export function parseReviewPreviewDiagnostics(value: unknown): ReviewPreviewDiagnostics {
  const raw = record(value);
  if (!raw) throw new TypeError("Invalid review preview diagnostics");
  const keys = ["attempted", "rejected", "conflictReturned"] as const;
  if (Object.keys(raw).length !== keys.length || keys.some((key) => !Object.hasOwn(raw, key)))
    throw new TypeError("Invalid review preview diagnostics");
  const attempted = raw.attempted;
  const rejected = raw.rejected;
  const conflictReturned = raw.conflictReturned;
  if (typeof attempted !== "boolean" || typeof rejected !== "boolean" || typeof conflictReturned !== "boolean")
    throw new TypeError("Invalid review preview diagnostics");
  if (!attempted && (rejected || conflictReturned)) throw new TypeError("Invalid review preview diagnostics");
  return { attempted, rejected, conflictReturned };
}

function aggregate(role: Role): ReviewDiagnosticAggregate {
  return {
    role,
    observations: 0,
    firstObservedAtMs: null,
    lastObservedAtMs: null,
    stage: "startup",
    stageStartedAtMs: 0,
    stageDurationsMs: STAGES.map(() => 0),
    status: "unknown",
    events: EVENTS.map(() => 0),
    tools: TOOLS.map((name) => ({ name, started: 0, ended: 0, errors: 0 })),
    lifecycle: { started: 0, completed: 0, failed: 0, aborted: 0, paused: 0 },
    terminal: { completed: 0, cancelled: 0, paused: 0, maintenance: 0, unspecified: 0, failed: 0 },
    assistantStops: { stop: 0, length: 0, toolUse: 0, error: 0, aborted: 0, other: 0 },
  };
}

/** Fixed counters and a bounded lifecycle roster. No raw ID, event, message, tool argument or output is retained. */
export class ReviewDiagnosticsObserver {
  private readonly startedAt: number;
  private lastCheckpointAt = -1_000;
  private dirty = true;
  private readonly progress = new ReviewProgressTracker();
  private readonly data: ReviewExecutionDiagnostics = {
    schema: "parang.review-execution-diagnostics.v2",
    sessionId: null,
    outcome: "running",
    stage: "startup",
    elapsedMs: 0,
    abortRequested: false,
    terminalAssistantAccepted: false,
    criticEvidence: {
      rejection: null,
      unscheduledInitialCalls: 0,
      lastRefusal: null,
      criticFailures: {
        total: 0,
        replacements: 0,
        byCause: Object.fromEntries(REVIEW_CRITIC_FAILURE_CAUSES.map((cause) => [cause, 0])) as Record<
          (typeof REVIEW_CRITIC_FAILURE_CAUSES)[number],
          number
        >,
        byFailureClass: Object.fromEntries(REVIEW_PROVIDER_FAILURE_CLASSES.map((name) => [name, 0])) as Record<
          (typeof REVIEW_PROVIDER_FAILURE_CLASSES)[number],
          number
        >,
      },
      controlRecovery: emptyReviewControlRecovery(),
    },
    steering: emptySteeringSummary(),
    criticWatchdog: emptyWatchdogCounts(),
    progress: this.progress.data,
    observedEvents: 0,
    counterLimit: MAX_NUMBER,
    eventNames: EVENTS,
    stageNames: STAGES,
    aggregates: ROLES.map(aggregate),
    childLifecycle: {
      runLimit: REVIEW_DIAGNOSTIC_CHILD_RUN_LIMIT,
      omittedEvents: 0,
      unmatchedEvents: 0,
      runs: [],
    },
  };

  constructor(
    private readonly write: (snapshot: ReviewExecutionDiagnostics) => void,
    private readonly now: () => number = () => performance.now(),
  ) {
    this.startedAt = now();
  }

  setSessionId(value: unknown): void {
    // SDK session.sessionId is public. Keep only canonical random UUIDs, never arbitrary IDs.
    if (typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
      this.data.sessionId = value.toLowerCase();
    }
  }

  /** Records the child's own `/proc` posture; the caller observes, the host decides. */
  setHardening(applied: boolean): void {
    this.data.hardening = applied ? "applied" : "failed";
    this.dirty = true;
  }

  /** Copies only the gate's fixed rule codes and counters. */
  setCriticEvidence(summary: ReviewCriticEvidenceSummary): void {
    const current = this.data.criticEvidence;
    if (
      current?.rejection === summary.rejection &&
      current.unscheduledInitialCalls === summary.unscheduledInitialCalls &&
      current.lastRefusal === summary.lastRefusal &&
      JSON.stringify(current.criticFailures) === JSON.stringify(summary.criticFailures) &&
      JSON.stringify(current.controlRecovery) === JSON.stringify(summary.controlRecovery)
    )
      return;
    this.data.criticEvidence = JSON.parse(JSON.stringify(summary)) as ReviewCriticEvidenceSummary;
    this.dirty = true;
  }

  /** Copies only the watchdog's fixed cancellation counters. */
  setCriticWatchdog(counts: ReviewCriticWatchdogCounts): void {
    if (JSON.stringify(this.data.criticWatchdog) === JSON.stringify(counts)) return;
    this.data.criticWatchdog = { stall: counts.stall, runtime: counts.runtime };
    this.dirty = true;
  }

  /** Copies only the fixed steering counters. */
  setSteering(summary: ReviewSteeringSummary): void {
    if (JSON.stringify(this.data.steering) === JSON.stringify(summary)) return;
    this.data.steering = JSON.parse(JSON.stringify(summary)) as ReviewSteeringSummary;
    this.dirty = true;
  }

  /** Copy only fixed receipt and detail fields, detached from the caller's objects. */
  setAdjudication(receipt: ReviewAdjudicationReceipt, detail?: ReviewAdjudicationDetail): void {
    const next: ReviewAdjudicationReceipt = {
      overflow: receipt.overflow,
      exact: receipt.exact,
      logical: receipt.logical,
      multiKey: receipt.multiKey,
      sameTitle: receipt.sameTitle,
      missing: receipt.missing,
      restoration: receipt.restoration,
    };
    const nextDetail = copyAdjudicationDetail(detail, next);
    if (
      JSON.stringify(this.data.adjudication) === JSON.stringify(next) &&
      JSON.stringify(this.data.adjudicationDetail) === JSON.stringify(nextDetail)
    )
      return;
    this.data.adjudication = next;
    if (nextDetail) this.data.adjudicationDetail = nextDetail;
    else delete this.data.adjudicationDetail;
    this.dirty = true;
  }

  /** Records one coordinator preview outcome; rejected and conflict outcomes imply an attempt. */
  observePreview(outcome: ReviewPreviewOutcome): void {
    if (!this.data.preview) this.data.preview = { attempted: false, rejected: false, conflictReturned: false };
    const preview = this.data.preview;
    preview.attempted = true;
    if (outcome === "rejected") preview.rejected = true;
    else if (outcome === "conflictReturned") preview.conflictReturned = true;
    this.dirty = true;
  }

  /** Records one fixed equivalence counter; unknown values and raw text are ignored. */
  observeEquivalence(counter: string): void {
    if (!(REVIEW_EQUIVALENCE_COUNTERS as readonly string[]).includes(counter)) return;
    if (!this.data.equivalence) {
      this.data.equivalence = Object.fromEntries(
        REVIEW_EQUIVALENCE_COUNTERS.map((name) => [name, 0]),
      ) as ReviewEquivalenceDiagnostics;
    }
    const key = counter as ReviewEquivalenceCounter;
    this.data.equivalence[key] = increment(this.data.equivalence[key]);
    this.dirty = true;
  }

  private elapsed(): number {
    return Math.min(MAX_MS, Math.max(0, Math.floor(this.now() - this.startedAt)));
  }

  private transition(target: ReviewDiagnosticAggregate, stage: Stage): boolean {
    if (target.stage === stage) return false;
    const at = this.elapsed();
    const index = STAGES.indexOf(target.stage);
    target.stageDurationsMs[index] = Math.min(
      MAX_MS,
      target.stageDurationsMs[index]! + Math.max(0, at - target.stageStartedAtMs),
    );
    target.stage = stage;
    target.stageStartedAtMs = at;
    if (target.role === "coordinator") this.data.stage = stage;
    return true;
  }

  stage(stage: Stage): void {
    this.data.stage = stage;
    this.transition(this.data.aggregates[0]!, stage);
    this.dirty = true;
    this.checkpoint(true);
  }

  abort(): void {
    this.data.abortRequested = true;
    this.dirty = true;
    this.checkpoint(true);
  }

  finish(outcome: Exclude<Outcome, "running">, terminalAssistantAccepted = false): void {
    this.data.outcome = outcome;
    this.data.terminalAssistantAccepted = terminalAssistantAccepted;
    this.data.aggregates[0]!.status = outcome === "error" ? "failed" : outcome;
    this.progress.finish(this.elapsed());
    this.stage("terminal");
  }

  /** The review process sets this so retired or synthetic child snapshots cannot count axes. */
  useEvidenceAcceptedAxes(): void {
    this.progress.useEvidenceAcceptedAxes();
  }

  /** Records required axes the evidence gate accepted; never synthetic or rejected yields. */
  observeAcceptedAxes(axes: readonly ReviewAxis[]): void {
    if (this.progress.observeAcceptedAxes(axes, this.elapsed())) this.dirty = true;
  }

  observeSession(event: AgentSessionEvent): void {
    this.progress.observeCoordinatorEvent(event, this.elapsed());
    this.observeEvent("coordinator", event);
  }

  observeChildEvent(payload: unknown): void {
    const envelope = record(payload);
    if (envelope) this.observeEvent(this.childRole(envelope.agent), envelope.event);
  }

  private childRole(value: unknown): Role {
    return allowed(value, ROLES.slice(1), "other");
  }

  private observe(role: Role, name: (typeof EVENTS)[number]): ReviewDiagnosticAggregate {
    this.dirty = true;
    this.data.observedEvents = increment(this.data.observedEvents);
    const target = this.data.aggregates[ROLES.indexOf(role)]!;
    const at = this.elapsed();
    if (target.observations === 0 && role !== "coordinator") target.stageStartedAtMs = at;
    target.observations = increment(target.observations);
    target.firstObservedAtMs ??= at;
    target.lastObservedAtMs = at;
    const index = EVENTS.indexOf(name);
    target.events[index] = increment(target.events[index]!);
    return target;
  }

  private observeEvent(role: Role, value: unknown): void {
    const event = record(value);
    if (!event) return;
    const name = allowed(event.type, EVENTS, "other");
    const target = this.observe(role, name);
    let stage: Stage | undefined;
    switch (name) {
      case "agent_start":
        target.status = "running";
        stage = "turn";
        break;
      case "turn_start":
        stage = "turn";
        break;
      case "turn_end":
        stage = "idle";
        break;
      case "tool_execution_start": {
        const tool = target.tools[TOOLS.indexOf(allowed(event.toolName, TOOLS, "other"))]!;
        tool.started = increment(tool.started);
        stage = tool.name === "task" || tool.name === "subagent" ? "delegation" : "tool";
        break;
      }
      case "tool_execution_end": {
        const tool = target.tools[TOOLS.indexOf(allowed(event.toolName, TOOLS, "other"))]!;
        tool.ended = increment(tool.ended);
        if (event.isError === true) tool.errors = increment(tool.errors);
        stage = "turn";
        break;
      }
      case "auto_retry_start":
        stage = "retry_wait";
        break;
      case "auto_retry_end":
        stage = "turn";
        break;
      case "auto_compaction_start":
        stage = "compaction";
        break;
      case "auto_compaction_end":
        stage = "turn";
        break;
      case "message_end": {
        const message = record(event.message);
        if (message?.role === "assistant") {
          const reason = allowed(
            message.stopReason,
            ["stop", "length", "toolUse", "error", "aborted", "other"] as const,
            "other",
          );
          target.assistantStops[reason] = increment(target.assistantStops[reason]);
          if (reason === "error" || reason === "aborted") {
            target.status = reason === "error" ? "failed" : "aborted";
          }
        }
        break;
      }
      case "agent_failed":
        target.terminal.failed = increment(target.terminal.failed);
        target.status = "failed";
        stage = "terminal";
        break;
      case "agent_end": {
        const reason = allowed(
          event.stopReason,
          ["completed", "cancelled", "paused", "maintenance", "unspecified"] as const,
          "unspecified",
        );
        target.terminal[reason] = increment(target.terminal[reason]);
        if (reason === "cancelled") target.status = "aborted";
        else if (reason === "paused") target.status = "paused";
        else if (reason === "completed" && target.status !== "failed") target.status = "completed";
        stage = "terminal";
        break;
      }
    }
    if (stage) this.transition(target, stage);
    // All SDK traffic is debounced, including terminal floods. Host finish/abort/stage force durability.
    this.checkpoint();
  }

  private observeChildLifecycle(role: Role, id: unknown, status: (typeof CHILD_STATUSES)[number]): void {
    const lifecycle = this.data.childLifecycle;
    // Bound hashing work and never retain arbitrary SDK identity text.
    if (
      typeof id !== "string" ||
      id.length === 0 ||
      id.length > 512 ||
      Buffer.from(id, "utf8").toString("utf8") !== id
    ) {
      lifecycle.omittedEvents = increment(lifecycle.omittedEvents);
      return;
    }
    const digest = sha256Hex(id);
    const active = lifecycle.runs.find((run) => run.idDigest === digest && run.endedAtMs === null);
    if (status === "running") {
      if (active || lifecycle.runs.some((run) => run.idDigest === digest && run.role !== role)) {
        lifecycle.unmatchedEvents = increment(lifecycle.unmatchedEvents);
      } else if (lifecycle.runs.length === REVIEW_DIAGNOSTIC_CHILD_RUN_LIMIT) {
        lifecycle.omittedEvents = increment(lifecycle.omittedEvents);
      } else {
        lifecycle.runs.push({ idDigest: digest, role, startedAtMs: this.elapsed(), endedAtMs: null, status });
      }
    } else if (active && active.role === role) {
      active.endedAtMs = this.elapsed();
      active.status = status;
    } else {
      // Includes ends for overflowed starts. No fabricated start time or silently paired duplicate.
      lifecycle.unmatchedEvents = increment(lifecycle.unmatchedEvents);
    }
  }

  observeLifecycle(value: unknown): void {
    const payload = record(value) as Partial<SubagentLifecyclePayload> | undefined;
    if (!payload) return;
    const target = this.observe(this.childRole(payload.agent), "lifecycle");
    const status = allowed(payload.status, ["started", "completed", "failed", "aborted", "paused"] as const, "started");
    if (!["started", "completed", "failed", "aborted", "paused"].includes(payload.status as string)) {
      this.data.childLifecycle.unmatchedEvents = increment(this.data.childLifecycle.unmatchedEvents);
      this.checkpoint();
      return;
    }
    target.lifecycle[status] = increment(target.lifecycle[status]);
    target.status = status === "started" ? "running" : status;
    this.observeChildLifecycle(target.role, payload.id, status === "started" ? "running" : status);
    this.progress.observeLifecycle(value, target.role, this.elapsed());
    this.transition(target, status === "started" ? "turn" : "terminal");
    this.checkpoint();
  }

  observeProgress(value: unknown): void {
    const payload = record(value) as Partial<SubagentProgressPayload> | undefined;
    const progress = record(payload?.progress);
    if (!payload || !progress) return;
    const target = this.observe(this.childRole(payload.agent), "progress");
    target.status = allowed(progress.status, STATUSES, "unknown");
    if (record(progress.retryState)) this.transition(target, "retry_wait");
    else if (typeof progress.currentTool === "string") {
      this.transition(
        target,
        progress.currentTool === "task" || progress.currentTool === "subagent" ? "delegation" : "tool",
      );
    } else if (target.status === "running") this.transition(target, "turn");
    else if (["completed", "failed", "aborted", "paused"].includes(target.status)) this.transition(target, "terminal");
    this.progress.observeProgress(value, target.role, this.elapsed());
    this.checkpoint(this.progress.takeUrgentCheckpoint());
  }

  snapshot(): ReviewExecutionDiagnostics {
    this.data.elapsedMs = this.elapsed();
    // Copy only our fixed, sanitized structure; callers cannot mutate observer state.
    const snapshot = JSON.parse(JSON.stringify(this.data)) as ReviewExecutionDiagnostics;
    for (const target of snapshot.aggregates) {
      if (target.role !== "coordinator" && target.observations === 0) continue;
      const index = STAGES.indexOf(target.stage);
      target.stageDurationsMs[index] = Math.min(
        MAX_MS,
        target.stageDurationsMs[index]! + Math.max(0, snapshot.elapsedMs - target.stageStartedAtMs),
      );
    }
    return snapshot;
  }

  checkpoint(force = false): void {
    const at = this.elapsed();
    if (!force && ((!this.dirty && this.data.outcome !== "running") || at - this.lastCheckpointAt < 1_000)) return;
    const producerSeq = this.progress.nextProducerSeq();
    const snapshot = this.snapshot();
    if (snapshot.progress) snapshot.progress.producerSeq = producerSeq;
    this.write(snapshot);
    this.progress.commitProducerSeq(producerSeq);
    this.lastCheckpointAt = at;
    this.dirty = false;
  }
}

export function parseReviewEquivalenceDiagnostics(value: unknown): ReviewEquivalenceDiagnostics {
  const raw = record(value);
  if (
    !raw ||
    Object.keys(raw).length !== REVIEW_EQUIVALENCE_COUNTERS.length ||
    REVIEW_EQUIVALENCE_COUNTERS.some((key) => !Object.hasOwn(raw, key))
  )
    throw new TypeError("Invalid review equivalence diagnostics");
  const result = {} as ReviewEquivalenceDiagnostics;
  for (const key of REVIEW_EQUIVALENCE_COUNTERS) {
    const count = raw[key];
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > MAX_NUMBER)
      throw new TypeError("Invalid review equivalence diagnostics");
    result[key] = count;
  }
  return result;
}

/** Strict parent-side boundary: reject unknown keys, arbitrary strings, non-finite values and oversized JSON. */
export function parseReviewExecutionDiagnostics(value: unknown): ReviewExecutionDiagnostics {
  const invalid = (): never => {
    throw new TypeError("Invalid review execution diagnostics");
  };
  function object(input: unknown, keys: readonly string[]): Record<string, unknown> {
    const result = record(input);
    if (!result || Object.keys(result).length !== keys.length || keys.some((key) => !Object.hasOwn(result, key)))
      invalid();
    return result!;
  }
  /** Exact required keys plus a declared optional subset; unknown keys still fail. */
  function objectWithOptional(
    input: unknown,
    keys: readonly string[],
    optional: readonly string[],
  ): Record<string, unknown> {
    const result = record(input);
    const allowed = [...keys, ...optional];
    if (
      !result ||
      keys.some((key) => !Object.hasOwn(result, key)) ||
      Object.keys(result).some((key) => !allowed.includes(key)) ||
      optional.some((key) => Object.hasOwn(result, key) && result[key] === undefined)
    )
      invalid();
    return result!;
  }
  function number(input: unknown, max = MAX_NUMBER): void {
    if (typeof input !== "number" || !Number.isSafeInteger(input) || input < 0 || input > max) invalid();
  }
  function enumeration(input: unknown, names: readonly string[]): void {
    if (typeof input !== "string" || !names.includes(input)) invalid();
  }
  function axes(input: unknown): readonly string[] {
    if (!Array.isArray(input)) return invalid();
    const result: string[] = [];
    let previous = -1;
    for (const value of input) {
      if (typeof value !== "string") return invalid();
      const index = REVIEW_AXES.findIndex((axis) => axis === value);
      if (index <= previous) invalid();
      previous = index;
      result.push(value);
    }
    return result;
  }
  function counters(input: unknown, keys: readonly string[]): void {
    const values = object(input, keys);
    for (const key of keys) number(values[key]);
  }
  const requiredRootKeys = [
    "schema",
    "sessionId",
    "outcome",
    "stage",
    "elapsedMs",
    "abortRequested",
    "terminalAssistantAccepted",
    "observedEvents",
    "counterLimit",
    "eventNames",
    "stageNames",
    "aggregates",
    "childLifecycle",
  ] as const;
  const root = objectWithOptional(value, requiredRootKeys, [
    "hardening",
    "criticEvidence",
    "steering",
    "criticWatchdog",
    "progress",
    "adjudication",
    "adjudicationDetail",
    "preview",
    "equivalence",
  ]);
  if (Object.hasOwn(root, "preview")) {
    try {
      parseReviewPreviewDiagnostics(root.preview);
    } catch {
      invalid();
    }
  }
  if (Object.hasOwn(root, "equivalence")) {
    try {
      parseReviewEquivalenceDiagnostics(root.equivalence);
    } catch {
      invalid();
    }
  }
  try {
    const receipt = Object.hasOwn(root, "adjudication") ? parseReviewAdjudicationReceipt(root.adjudication) : undefined;
    if (Object.hasOwn(root, "adjudicationDetail")) parseReviewAdjudicationDetail(root.adjudicationDetail, receipt);
  } catch {
    invalid();
  }
  if (Object.hasOwn(root, "criticWatchdog")) counters(root.criticWatchdog, REVIEW_CRITIC_WATCHDOG_REASONS);
  if (Object.hasOwn(root, "steering")) {
    const steering = object(root.steering, ["turns", "byReason", "unresolved"]);
    number(steering.turns, REVIEW_STEERING_TURN_LIMIT);
    counters(steering.byReason, REVIEW_STEERING_REASONS);
    if (sumCounters(Object.values(steering.byReason as Record<string, number>)) !== steering.turns) invalid();
    if (steering.unresolved !== null) enumeration(steering.unresolved, REVIEW_STEERING_REASONS);
  }
  if (Object.hasOwn(root, "hardening")) enumeration(root.hardening, REVIEW_HARDENING_RESULTS);
  if (Object.hasOwn(root, "criticEvidence")) {
    // `criticFailures` is absent in files written before the field existed.
    const evidence = objectWithOptional(
      root.criticEvidence,
      ["rejection", "unscheduledInitialCalls", "lastRefusal"],
      ["criticFailures", "controlRecovery"],
    );
    if (evidence.rejection !== null) enumeration(evidence.rejection, REVIEW_CRITIC_REJECTIONS);
    number(evidence.unscheduledInitialCalls);
    if (evidence.lastRefusal !== null) enumeration(evidence.lastRefusal, REVIEW_TASK_REFUSALS);
    if (Object.hasOwn(evidence, "criticFailures")) {
      const failures = object(evidence.criticFailures, ["total", "replacements", "byCause", "byFailureClass"]);
      number(failures.total);
      number(failures.replacements);
      // Files written by 0.2.4 and earlier have no `submitted_then_failed` count.
      const byCauseValues = objectWithOptional(
        failures.byCause,
        REVIEW_CRITIC_FAILURE_CAUSES.filter((cause) => cause !== "submitted_then_failed"),
        ["submitted_then_failed"],
      );
      for (const count of Object.values(byCauseValues)) number(count);
      counters(failures.byFailureClass, REVIEW_PROVIDER_FAILURE_CLASSES);
      const byCause = failures.byCause as Record<string, number>;
      const byClass = failures.byFailureClass as Record<string, number>;
      if (sumCounters(Object.values(byCause)) !== failures.total) invalid();
      if (sumCounters(Object.values(byClass)) > byCause.retry_exhausted!) invalid();
    }
    if (Object.hasOwn(evidence, "controlRecovery")) {
      const recovery = object(evidence.controlRecovery, [
        "limit",
        "omittedAttempts",
        "attempts",
        "replacement",
        "outcome",
      ]);
      if (recovery.limit !== REVIEW_CONTROL_RECOVERY_LIMIT) invalid();
      number(recovery.omittedAttempts);
      const attempts = recovery.attempts;
      if (!Array.isArray(attempts) || attempts.length > REVIEW_CONTROL_RECOVERY_LIMIT) return invalid();
      let previousOrder = 0;
      for (const value of attempts) {
        const attempt = object(value, ["order", "phase", "action", "proof", "missingAxes", "watchdog"]);
        const order = attempt.order;
        if (typeof order !== "number") return invalid();
        number(order);
        if (order <= previousOrder) invalid();
        previousOrder = order;
        enumeration(attempt.phase, REVIEW_CONTROL_PHASES);
        enumeration(attempt.action, REVIEW_CONTROL_ACTIONS);
        enumeration(attempt.proof, REVIEW_CONTROL_PROOFS);
        axes(attempt.missingAxes);
        if (attempt.watchdog !== null) enumeration(attempt.watchdog, REVIEW_CONTROL_WATCHDOG_REASONS);
      }
      const replacement = object(recovery.replacement, ["scheduled", "axes"]);
      number(replacement.scheduled);
      const replacementAxes = axes(replacement.axes);
      if ((replacement.scheduled === 0) !== (replacementAxes.length === 0)) invalid();
      enumeration(recovery.outcome, REVIEW_CONTROL_OUTCOMES);
    }
  }
  if (root.schema !== "parang.review-execution-diagnostics.v2") invalid();
  if (
    root.sessionId !== null &&
    (typeof root.sessionId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(root.sessionId))
  )
    invalid();
  enumeration(root.outcome, OUTCOMES);
  enumeration(root.stage, STAGES);
  number(root.elapsedMs, MAX_MS);
  if (Object.hasOwn(root, "progress")) {
    try {
      parseReviewProgress(root.progress, root.elapsedMs as number);
    } catch {
      invalid();
    }
  }
  if (typeof root.abortRequested !== "boolean" || typeof root.terminalAssistantAccepted !== "boolean") invalid();
  number(root.observedEvents);
  if (
    root.counterLimit !== MAX_NUMBER ||
    !Array.isArray(root.eventNames) ||
    root.eventNames.length !== EVENTS.length ||
    EVENTS.some((name, index) => (root.eventNames as unknown[])[index] !== name)
  )
    invalid();
  if (
    !Array.isArray(root.stageNames) ||
    root.stageNames.length !== STAGES.length ||
    STAGES.some((name, index) => (root.stageNames as unknown[])[index] !== name)
  )
    invalid();
  if (!Array.isArray(root.aggregates) || root.aggregates.length !== ROLES.length) invalid();
  let observations = 0;
  for (let i = 0; i < ROLES.length; i += 1) {
    const item = object((root.aggregates as unknown[])[i], [
      "role",
      "observations",
      "firstObservedAtMs",
      "lastObservedAtMs",
      "stage",
      "stageStartedAtMs",
      "stageDurationsMs",
      "status",
      "events",
      "tools",
      "lifecycle",
      "terminal",
      "assistantStops",
    ]);
    if (item.role !== ROLES[i]) invalid();
    number(item.observations);
    observations = sumCounters([observations, item.observations as number]);
    enumeration(item.stage, STAGES);
    enumeration(item.status, STATUSES);
    number(item.stageStartedAtMs, root.elapsedMs as number);
    if (!Array.isArray(item.stageDurationsMs) || item.stageDurationsMs.length !== STAGES.length) invalid();
    for (const duration of item.stageDurationsMs as unknown[]) number(duration, root.elapsedMs as number);
    for (const key of ["firstObservedAtMs", "lastObservedAtMs"])
      if (item[key] !== null) number(item[key], root.elapsedMs as number);
    if ((item.observations === 0) !== (item.firstObservedAtMs === null && item.lastObservedAtMs === null)) invalid();
    if ((item.firstObservedAtMs === null) !== (item.lastObservedAtMs === null)) invalid();
    if (
      item.firstObservedAtMs !== null &&
      (item.lastObservedAtMs === null || (item.firstObservedAtMs as number) > (item.lastObservedAtMs as number))
    )
      invalid();
    if (!Array.isArray(item.events) || item.events.length !== EVENTS.length) invalid();
    for (const count of item.events as unknown[]) number(count);
    if (sumCounters(item.events as number[]) !== item.observations) invalid();
    if (!Array.isArray(item.tools) || item.tools.length !== TOOLS.length) invalid();
    for (let t = 0; t < TOOLS.length; t += 1) {
      const tool = object((item.tools as unknown[])[t], ["name", "started", "ended", "errors"]);
      if (tool.name !== TOOLS[t]) invalid();
      for (const key of ["started", "ended", "errors"]) number(tool[key]);
      if ((tool.errors as number) > (tool.ended as number)) invalid();
    }
    counters(item.lifecycle, ["started", "completed", "failed", "aborted", "paused"]);
    counters(item.terminal, ["completed", "cancelled", "paused", "maintenance", "unspecified", "failed"]);
    counters(item.assistantStops, ["stop", "length", "toolUse", "error", "aborted", "other"]);
  }
  if (observations !== root.observedEvents) invalid();
  const children = object(root.childLifecycle, ["runLimit", "omittedEvents", "unmatchedEvents", "runs"]);
  if (children.runLimit !== REVIEW_DIAGNOSTIC_CHILD_RUN_LIMIT) invalid();
  number(children.omittedEvents);
  number(children.unmatchedEvents);
  if (!Array.isArray(children.runs) || children.runs.length > REVIEW_DIAGNOSTIC_CHILD_RUN_LIMIT) invalid();
  const previous = new Map<string, Record<string, unknown>>();
  const counts = ROLES.map(() => ({ started: 0, completed: 0, failed: 0, aborted: 0, paused: 0 }));
  for (const value of children.runs as unknown[]) {
    const run = object(value, ["idDigest", "role", "startedAtMs", "endedAtMs", "status"]);
    if (typeof run.idDigest !== "string" || !/^[0-9a-f]{64}$/.test(run.idDigest)) invalid();
    enumeration(run.role, ROLES.slice(1));
    enumeration(run.status, CHILD_STATUSES);
    number(run.startedAtMs, root.elapsedMs as number);
    if (run.endedAtMs !== null) {
      number(run.endedAtMs, root.elapsedMs as number);
      if ((run.endedAtMs as number) < (run.startedAtMs as number)) invalid();
    }
    if ((run.status === "running") !== (run.endedAtMs === null)) invalid();
    const prior = previous.get(run.idDigest as string);
    if (
      prior &&
      (prior.role !== run.role || prior.endedAtMs === null || (prior.endedAtMs as number) > (run.startedAtMs as number))
    )
      invalid();
    previous.set(run.idDigest as string, run);
    const count = counts[ROLES.indexOf(run.role as Role)]!;
    count.started += 1;
    if (run.status !== "running") count[run.status as Exclude<(typeof CHILD_STATUSES)[number], "running">] += 1;
  }
  for (let i = 1; i < ROLES.length; i += 1) {
    const aggregate = (root.aggregates as ReviewDiagnosticAggregate[])[i]!;
    const count = counts[i]!;
    for (const key of ["started", "completed", "failed", "aborted", "paused"] as const) {
      if (count[key] > aggregate.lifecycle[key]) invalid();
      if (children.omittedEvents === 0 && children.unmatchedEvents === 0 && count[key] !== aggregate.lifecycle[key])
        invalid();
    }
  }
  if (root.terminalAssistantAccepted === true && root.outcome !== "completed") invalid();
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > 32_768) invalid();
  return JSON.parse(json) as ReviewExecutionDiagnostics;
}
