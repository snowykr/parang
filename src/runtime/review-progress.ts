import { sha256Hex } from "../contracts/canonical.js";
import { placeholderYield, REVIEW_CRITIC_AXES, type ReviewCriticAxis } from "./gjc-review-evidence.js";

const MAX_NUMBER = Number.MAX_SAFE_INTEGER;

export const REVIEW_PROGRESS_PHASES = [
  "unknown",
  "model_wait_or_stream",
  "tool_running",
  "awaiting_children",
  "retry_backoff",
  "validating_or_finalizing",
  "terminal",
] as const;
export type ReviewProgressPhase = (typeof REVIEW_PROGRESS_PHASES)[number];
export const REVIEW_PROGRESS_RETRY_KINDS = ["first_event_timeout", "idle_stream_stall", "upstream_error"] as const;
export type ReviewProgressRetryKind = (typeof REVIEW_PROGRESS_RETRY_KINDS)[number];
export const REVIEW_PROGRESS_CHILD_ROLES = [
  "critic",
  "executor",
  "planner",
  "architect",
  "researcher",
  "other",
] as const;
export type ReviewProgressChildRole = (typeof REVIEW_PROGRESS_CHILD_ROLES)[number];
export const REVIEW_PROGRESS_CHILD_STATUSES = ["running", "completed", "failed", "aborted", "paused"] as const;
export type ReviewProgressChildStatus = (typeof REVIEW_PROGRESS_CHILD_STATUSES)[number];
export const REVIEW_PROGRESS_CHILD_LIMIT = 16;

export interface ReviewProgressChild {
  idDigest: string;
  role: ReviewProgressChildRole;
  axis: ReviewCriticAxis | null;
  /** The pinned SDK does not expose a job generation on these channels; never guessed from index. */
  generation: number | null;
  phase: ReviewProgressPhase;
  status: ReviewProgressChildStatus;
  retryKind: ReviewProgressRetryKind | null;
  firstObservedAtMs: number;
  lastObservedAtMs: number;
  terminalAtMs: number | null;
}

export interface ReviewProgress {
  version: 1;
  producerSeq: number;
  milestoneSeq: number;
  phase: ReviewProgressPhase;
  phaseStartedAtMs: number;
  lastMilestoneAtMs: number | null;
  requiredAxesCompleted: number;
  childLimit: number;
  omittedChildren: number;
  children: ReviewProgressChild[];
}

export function emptyReviewProgress(): ReviewProgress {
  return {
    version: 1,
    producerSeq: 0,
    milestoneSeq: 0,
    phase: "unknown",
    phaseStartedAtMs: 0,
    lastMilestoneAtMs: null,
    requiredAxesCompleted: 0,
    childLimit: REVIEW_PROGRESS_CHILD_LIMIT,
    omittedChildren: 0,
    children: [],
  };
}

function increment(value: number): number {
  return Math.min(MAX_NUMBER, value + 1);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function validId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 512 &&
    Buffer.from(value, "utf8").toString("utf8") === value
  );
}

function progressRole(value: unknown): ReviewProgressChildRole {
  return REVIEW_PROGRESS_CHILD_ROLES.includes(value as ReviewProgressChildRole)
    ? (value as ReviewProgressChildRole)
    : "other";
}

function axisFor(role: ReviewProgressChildRole, id: string): ReviewCriticAxis | null {
  if (role !== "critic") return null;
  const match = /(?:^|\.)[0-9]+-(A[1-5])$/.exec(id);
  return match ? (match[1] as ReviewCriticAxis) : null;
}

function retryKindFor(value: unknown): ReviewProgressRetryKind | null {
  if (value === "provider_error") return "upstream_error";
  return value === "idle_stream_stall" || value === "first_event_timeout" ? value : null;
}

function childStatus(value: unknown, fallback: ReviewProgressChildStatus): ReviewProgressChildStatus {
  if (value === "completed" || value === "failed" || value === "aborted" || value === "paused") return value;
  if (value === "running" || value === "pending" || value === "unknown") return "running";
  return fallback;
}

function lastYield(progress: Record<string, unknown>): Record<string, unknown> | undefined {
  const yielded = record(progress.extractedToolData)?.yield;
  return Array.isArray(yielded) ? record(yielded.at(-1)) : undefined;
}

function acceptedSubmission(progress: Record<string, unknown>): boolean {
  const last = lastYield(progress);
  return (
    last?.status === "success" &&
    last.data !== null &&
    last.data !== undefined &&
    (last.error === null || last.error === undefined)
  );
}

function submittedThenFailed(progress: Record<string, unknown>): boolean {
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

interface ChildMeta {
  started: boolean;
  accepted: boolean;
  recovered: boolean;
  lifecycleCompleted: boolean;
}

interface ChildEntry {
  child: ReviewProgressChild;
  meta: ChildMeta;
}

/**
 * Bounded, host-observed progress state derived from existing SDK lifecycle and
 * progress callbacks. Raw per-child events are never joined by index, role or
 * task text. Required-axis milestones count only accepted critic submissions.
 */
export class ReviewProgressTracker {
  readonly data: ReviewProgress = emptyReviewProgress();
  private readonly acceptedAxes = new Set<ReviewCriticAxis>();
  private readonly children = new Map<string, ChildEntry>();
  private synthesisRecorded = false;
  private evidenceAuthority = false;
  private urgentCheckpoint = false;

  /** A transient retry phase should persist promptly before it ends. */
  takeUrgentCheckpoint(): boolean {
    const urgent = this.urgentCheckpoint;
    this.urgentCheckpoint = false;
    return urgent;
  }

  /** When the gate reports accepted axes, progress milestones come only from it. */
  useEvidenceAcceptedAxes(): void {
    this.evidenceAuthority = true;
  }

  nextProducerSeq(): number {
    return increment(this.data.producerSeq);
  }

  commitProducerSeq(value: number): void {
    this.data.producerSeq = value;
  }

  private setPhase(phase: ReviewProgressPhase, at: number): boolean {
    if (this.data.phase === phase) return false;
    this.data.phase = phase;
    this.data.phaseStartedAtMs = at;
    return true;
  }

  finish(at: number): void {
    this.setPhase("terminal", at);
  }

  private acceptAxis(axis: ReviewCriticAxis, at: number): boolean {
    if (!REVIEW_CRITIC_AXES.includes(axis) || this.acceptedAxes.has(axis)) return false;
    this.acceptedAxes.add(axis);
    this.data.requiredAxesCompleted = this.acceptedAxes.size;
    this.data.milestoneSeq = increment(this.data.milestoneSeq);
    this.data.lastMilestoneAtMs = at;
    return true;
  }

  observeAcceptedAxes(axes: readonly ReviewCriticAxis[], at: number): boolean {
    let changed = false;
    for (const axis of axes) changed = this.acceptAxis(axis, at) || changed;
    return changed;
  }

  private enterSynthesis(at: number): void {
    if (this.data.requiredAxesCompleted < REVIEW_CRITIC_AXES.length) return;
    if (this.synthesisRecorded) {
      this.setPhase("validating_or_finalizing", at);
      return;
    }
    this.synthesisRecorded = true;
    this.setPhase("validating_or_finalizing", at);
    this.data.milestoneSeq = increment(this.data.milestoneSeq);
    this.data.lastMilestoneAtMs = at;
  }

  observeCoordinatorEvent(value: unknown, at: number): void {
    const event = record(value);
    if (!event) return;
    switch (event.type) {
      case "tool_execution_start": {
        const args = record(event.args);
        if (event.toolName === "subagent" && args?.action === "await") {
          this.setPhase("awaiting_children", at);
        } else if (this.data.phase !== "awaiting_children" || event.toolName !== "subagent") {
          this.setPhase("tool_running", at);
        }
        break;
      }
      case "tool_execution_end": {
        if (this.data.phase !== "awaiting_children" && this.data.phase !== "tool_running") break;
        if (this.data.requiredAxesCompleted === REVIEW_CRITIC_AXES.length) this.enterSynthesis(at);
        else this.setPhase("model_wait_or_stream", at);
        break;
      }
      case "message_start":
      case "message_update": {
        const message = record(event.message);
        if (message?.role !== "assistant" || this.data.phase === "awaiting_children") break;
        if (this.data.requiredAxesCompleted === REVIEW_CRITIC_AXES.length) this.enterSynthesis(at);
        else this.setPhase("model_wait_or_stream", at);
        break;
      }
      case "message_end": {
        const message = record(event.message);
        if (message?.role !== "assistant" || this.data.phase === "awaiting_children") break;
        if (this.data.requiredAxesCompleted === REVIEW_CRITIC_AXES.length) this.enterSynthesis(at);
        break;
      }
      case "auto_retry_start":
        this.setPhase("retry_backoff", at);
        break;
      case "auto_retry_end":
        this.setPhase("model_wait_or_stream", at);
        break;
      case "agent_start":
      case "turn_start":
        if (this.data.phase !== "awaiting_children") this.setPhase("model_wait_or_stream", at);
        break;
    }
  }

  private ensureChild(roleValue: unknown, id: string, at: number): ChildEntry | undefined {
    const digest = sha256Hex(id);
    const existing = this.children.get(digest);
    if (existing) return existing;
    if (this.data.children.length >= REVIEW_PROGRESS_CHILD_LIMIT) {
      this.data.omittedChildren = increment(this.data.omittedChildren);
      return undefined;
    }
    const role = progressRole(roleValue);
    const child: ReviewProgressChild = {
      idDigest: digest,
      role,
      axis: axisFor(role, id),
      generation: null,
      phase: "unknown",
      status: "running",
      retryKind: null,
      firstObservedAtMs: at,
      lastObservedAtMs: at,
      terminalAtMs: null,
    };
    const entry: ChildEntry = {
      child,
      meta: { started: false, accepted: false, recovered: false, lifecycleCompleted: false },
    };
    this.children.set(digest, entry);
    this.data.children.push(child);
    return entry;
  }

  private qualify(entry: ChildEntry, at: number): boolean {
    if (this.evidenceAuthority) return false;
    const { child, meta } = entry;
    if (child.axis === null || !meta.started || !meta.accepted || !meta.lifecycleCompleted) return false;
    return this.acceptAxis(child.axis, at);
  }

  observeLifecycle(value: unknown, roleValue: unknown, at: number): boolean {
    const payload = record(value);
    if (!payload || !validId(payload.id)) return false;
    const status = payload.status;
    if (
      status !== "started" &&
      status !== "completed" &&
      status !== "failed" &&
      status !== "aborted" &&
      status !== "paused"
    )
      return false;
    const entry = this.ensureChild(roleValue, payload.id, at);
    if (!entry) return false;
    const { child, meta } = entry;
    const observedAt = Math.max(at, child.lastObservedAtMs);
    child.lastObservedAtMs = observedAt;
    let changed = false;
    if (status === "started") {
      if (meta.started) return false;
      meta.started = true;
      child.status = "running";
      if (child.phase === "unknown" || child.phase === "terminal") child.phase = "model_wait_or_stream";
      child.retryKind = child.phase === "retry_backoff" ? child.retryKind : null;
      child.terminalAtMs = null;
      changed = true;
    } else {
      if (status === "completed") {
        meta.lifecycleCompleted = true;
        child.status = "completed";
      } else if (status === "failed") {
        if (meta.recovered) meta.lifecycleCompleted = true;
        else {
          meta.accepted = false;
          meta.recovered = false;
          meta.lifecycleCompleted = false;
        }
        child.status = "failed";
      } else {
        meta.accepted = false;
        meta.recovered = false;
        meta.lifecycleCompleted = false;
        child.status = status;
      }
      child.phase = "terminal";
      child.retryKind = null;
      child.terminalAtMs ??= observedAt;
      changed = true;
    }
    return this.qualify(entry, observedAt) || changed;
  }

  observeProgress(value: unknown, roleValue: unknown, at: number): boolean {
    const payload = record(value);
    const progress = record(payload?.progress);
    if (!progress || !validId(progress.id)) return false;
    const entry = this.ensureChild(roleValue, progress.id, at);
    if (!entry) return false;
    const { child, meta } = entry;
    const observedAt = Math.max(at, child.lastObservedAtMs);
    child.lastObservedAtMs = observedAt;
    const rawStatus = progress.status;
    const status = childStatus(rawStatus, child.status);
    // A late running/pending progress snapshot cannot reopen a terminal child.
    if (status === "running" && child.status !== "running") return false;
    const previousPhase = child.phase;
    if (rawStatus === "completed") {
      meta.accepted = acceptedSubmission(progress);
      meta.recovered = false;
    } else if (rawStatus === "failed") {
      if (submittedThenFailed(progress)) {
        meta.accepted = true;
        meta.recovered = true;
      } else {
        meta.accepted = false;
        meta.recovered = false;
      }
    } else if (rawStatus === "aborted" || rawStatus === "paused") {
      meta.accepted = false;
      meta.recovered = false;
    }
    const retry = record(progress.retryState);
    const retryKind = retry ? retryKindFor(retry.kind) : null;
    child.status = status;
    if (status !== "running") {
      child.phase = "terminal";
      child.retryKind = null;
      child.terminalAtMs ??= observedAt;
    } else if (retry && retryKind) {
      child.phase = "retry_backoff";
      child.retryKind = retryKind;
    } else if (typeof progress.currentTool === "string" && progress.currentTool.length > 0) {
      child.phase = "tool_running";
      child.retryKind = null;
    } else if (rawStatus === undefined || rawStatus === "unknown") {
      child.phase = "unknown";
      child.retryKind = null;
    } else {
      child.phase = "model_wait_or_stream";
      child.retryKind = null;
    }
    if (child.phase === "retry_backoff" && previousPhase !== "retry_backoff") this.urgentCheckpoint = true;
    this.qualify(entry, observedAt);
    return true;
  }
}

/** Strict bounded parser for the optional progress field; unknown keys and inconsistent shapes fail. */
export function parseReviewProgress(value: unknown, elapsedMs: number): ReviewProgress {
  function invalid(): never {
    throw new TypeError("Invalid review progress");
  }
  function object(input: unknown, keys: readonly string[]): Record<string, unknown> {
    const result = record(input);
    if (!result || Object.keys(result).length !== keys.length || keys.some((key) => !Object.hasOwn(result, key)))
      invalid();
    return result!;
  }
  function number(input: unknown, max = MAX_NUMBER): void {
    if (typeof input !== "number" || !Number.isSafeInteger(input) || input < 0 || input > max) invalid();
  }
  function enumeration(input: unknown, names: readonly string[]): void {
    if (typeof input !== "string" || !names.includes(input)) invalid();
  }
  const root = object(value, [
    "version",
    "producerSeq",
    "milestoneSeq",
    "phase",
    "phaseStartedAtMs",
    "lastMilestoneAtMs",
    "requiredAxesCompleted",
    "childLimit",
    "omittedChildren",
    "children",
  ]);
  if (root.version !== 1) invalid();
  number(root.producerSeq);
  number(root.milestoneSeq);
  enumeration(root.phase, REVIEW_PROGRESS_PHASES);
  number(root.phaseStartedAtMs, elapsedMs);
  if (root.milestoneSeq === 0) {
    if (root.lastMilestoneAtMs !== null) invalid();
  } else {
    if (root.lastMilestoneAtMs === null) invalid();
    number(root.lastMilestoneAtMs, elapsedMs);
  }
  number(root.requiredAxesCompleted, REVIEW_CRITIC_AXES.length);
  if (
    (root.requiredAxesCompleted as number) > (root.milestoneSeq as number) ||
    (root.milestoneSeq as number) - (root.requiredAxesCompleted as number) > 1
  )
    invalid();
  if (root.childLimit !== REVIEW_PROGRESS_CHILD_LIMIT) invalid();
  number(root.omittedChildren);
  if (!Array.isArray(root.children) || root.children.length > REVIEW_PROGRESS_CHILD_LIMIT) invalid();
  const seen = new Set<string>();
  for (const item of root.children as unknown[]) {
    const child = object(item, [
      "idDigest",
      "role",
      "axis",
      "generation",
      "phase",
      "status",
      "retryKind",
      "firstObservedAtMs",
      "lastObservedAtMs",
      "terminalAtMs",
    ]);
    if (typeof child.idDigest !== "string" || !/^[0-9a-f]{64}$/.test(child.idDigest) || seen.has(child.idDigest))
      invalid();
    seen.add(child.idDigest);
    enumeration(child.role, REVIEW_PROGRESS_CHILD_ROLES);
    if (child.axis !== null) {
      enumeration(child.axis, REVIEW_CRITIC_AXES);
      if (child.role !== "critic") invalid();
    }
    if (child.generation !== null) number(child.generation);
    enumeration(child.phase, REVIEW_PROGRESS_PHASES);
    enumeration(child.status, REVIEW_PROGRESS_CHILD_STATUSES);
    if (child.retryKind !== null) enumeration(child.retryKind, REVIEW_PROGRESS_RETRY_KINDS);
    number(child.firstObservedAtMs, elapsedMs);
    number(child.lastObservedAtMs, elapsedMs);
    if ((child.firstObservedAtMs as number) > (child.lastObservedAtMs as number)) invalid();
    if (child.terminalAtMs !== null) {
      number(child.terminalAtMs, elapsedMs);
      if ((child.terminalAtMs as number) < (child.firstObservedAtMs as number)) invalid();
    }
    const terminal = child.status !== "running";
    if ((child.phase === "terminal") !== terminal) invalid();
    if ((child.terminalAtMs !== null) !== terminal) invalid();
    if ((child.retryKind !== null) !== (child.phase === "retry_backoff")) invalid();
  }
  return value as ReviewProgress;
}
