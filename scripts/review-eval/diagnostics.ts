/**
 * Bounded evaluation diagnostics projection for #461.
 *
 * The worker allocates a private, short-lived producer checkpoint, lets the
 * session write its fixed-schema execution diagnostics, then projects only
 * declared enums and bounded counters before deleting the checkpoint. Raw
 * logs, paths, prompts, model output and errors never enter the projection.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { ReviewAdjudicationDetail, ReviewAdjudicationReceipt } from "../../src/runtime/gjc-review-adjudication.js";
import {
  parseReviewAdjudicationDetail,
  parseReviewAdjudicationReceipt,
  parseReviewEquivalenceDiagnostics,
  parseReviewExecutionDiagnostics,
  parseReviewPreviewDiagnostics,
  REVIEW_DIAGNOSTIC_CHILD_RUN_LIMIT,
  type ReviewEquivalenceDiagnostics,
  type ReviewExecutionDiagnostics,
  type ReviewPreviewDiagnostics,
} from "../../src/runtime/gjc-review-diagnostics.js";
import { REVIEW_CRITIC_REJECTIONS, type ReviewCriticRejection } from "../../src/runtime/gjc-review-evidence.js";
import {
  REVIEW_STEERING_REASONS,
  REVIEW_STEERING_TURN_LIMIT,
  type ReviewSteeringReason,
} from "../../src/runtime/gjc-review-steering.js";
import { REVIEW_CRITIC_WATCHDOG_REASONS } from "../../src/runtime/gjc-review-watchdog.js";

export const REVIEW_EVALUATION_DIAGNOSTIC_MAX_BYTES = 32_768;
const REVIEW_EVALUATION_DIAGNOSTIC_SCHEMA = "parang.review-eval-diagnostics.v1" as const;
const LEGACY_EXECUTION_DIAGNOSTIC_SCHEMA_V1 = "parang.review-execution-diagnostics.v1" as const;
const LEGACY_DIAGNOSTIC_EVENT_LIMIT = 100_000;
const TERMINAL_REJECTION_REASONS = ["byte_budget", "utf8", "framing"] as const;
type TerminalRejectionReason = (typeof TERMINAL_REJECTION_REASONS)[number];

const ROLES = ["coordinator", "critic", "executor", "planner", "architect", "researcher", "other"] as const;
const CHILD_ROLES = ["critic", "executor", "planner", "architect", "researcher", "other"] as const;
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
const CHILD_STATUSES = ["running", "completed", "failed", "aborted", "paused"] as const;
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
const LIFECYCLE_KEYS = ["started", "completed", "failed", "aborted", "paused"] as const;
const TERMINAL_KEYS = ["completed", "cancelled", "paused", "maintenance", "unspecified", "failed"] as const;
const ASSISTANT_STOP_KEYS = ["stop", "length", "toolUse", "error", "aborted", "other"] as const;

type Role = (typeof ROLES)[number];
type Stage = (typeof STAGES)[number];
type Status = (typeof STATUSES)[number];
type ChildStatus = (typeof CHILD_STATUSES)[number];
type Tool = (typeof TOOLS)[number];
type Outcome = (typeof OUTCOMES)[number];
type Unknown = "unknown";

const MAX_NUMBER = Number.MAX_SAFE_INTEGER;
const MAX_MS = 365 * 24 * 60 * 60 * 1_000;

export interface EvaluationDiagnosticsSteering {
  readonly turns: number;
  readonly byReason: Readonly<Record<ReviewSteeringReason, number>>;
  readonly unresolved: ReviewSteeringReason | null;
}

export interface EvaluationDiagnosticsAggregate {
  readonly role: Role;
  readonly observations: number;
  readonly stage: Stage;
  readonly status: Status;
  readonly events: readonly number[];
  readonly tools: readonly {
    readonly name: Tool;
    readonly started: number;
    readonly ended: number;
    readonly errors: number;
  }[];
  readonly lifecycle: Readonly<Record<(typeof LIFECYCLE_KEYS)[number], number>>;
  readonly terminal: Readonly<Record<(typeof TERMINAL_KEYS)[number], number>>;
  readonly assistantStops: Readonly<Record<(typeof ASSISTANT_STOP_KEYS)[number], number>>;
}

export interface EvaluationDiagnosticsChildRun {
  readonly idDigest: string;
  readonly role: (typeof CHILD_ROLES)[number];
  readonly startedAtMs: number;
  readonly endedAtMs: number | null;
  readonly status: ChildStatus;
}

export interface EvaluationDiagnosticsChildLifecycle {
  readonly runLimit: number;
  readonly omittedEvents: number;
  readonly unmatchedEvents: number;
  readonly runs: readonly EvaluationDiagnosticsChildRun[];
}

export interface EvaluationRunDiagnostics {
  readonly schema: typeof REVIEW_EVALUATION_DIAGNOSTIC_SCHEMA;
  readonly stage: Stage | Unknown;
  readonly outcome: Outcome | Unknown;
  readonly elapsedMs: number | Unknown;
  readonly abortRequested: boolean | Unknown;
  readonly terminalAssistantAccepted: boolean | Unknown;
  readonly observedEvents: number | Unknown;
  readonly steering: EvaluationDiagnosticsSteering | Unknown;
  /** Absent without evidence; null records an explicit non-rejection. */
  readonly criticRejection?: ReviewCriticRejection | null;
  /** Fixed adjudication receipt; absent when the gate emitted none or artifacts predate the field. */
  readonly adjudication?: ReviewAdjudicationReceipt;
  readonly adjudicationDetail?: ReviewAdjudicationDetail;
  /** Coordinator-only preview outcomes; absent when unobserved. */
  readonly preview?: ReviewPreviewDiagnostics;
  /** Fixed equivalence work counters; absent when unobserved or in artifacts predating the field. */
  readonly equivalence?: ReviewEquivalenceDiagnostics;
  readonly criticWatchdog: { readonly stall: number; readonly runtime: number } | Unknown;
  readonly aggregates: readonly EvaluationDiagnosticsAggregate[] | Unknown;
  readonly childLifecycle: EvaluationDiagnosticsChildLifecycle | Unknown;
}

export interface EvaluationDiagnosticSessionOptions {
  readonly executionPath: string;
  readonly retainTerminalAnalysis: (text: string) => void;
  readonly rejectTerminalResult: (
    reason: TerminalRejectionReason,
    observedBytes: number,
    declaredBytes: number | null,
  ) => void;
}

export interface EvaluationDiagnosticFinalizeObservation {
  readonly succeeded: boolean;
  readonly stdout?: string;
  /** Keeps the checkpoint paths when an undrained command may still use them. */
  readonly preserve?: boolean;
}

export interface EvaluationDiagnosticCheckpoint {
  readonly executionPath: string;
  readonly sessionDiagnostics: EvaluationDiagnosticSessionOptions;
  finalize(observation?: EvaluationDiagnosticFinalizeObservation): EvaluationRunDiagnostics;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalid(): never {
  throw new TypeError("Invalid evaluation diagnostics");
}

function exactObject(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!isRecord(input) || Object.keys(input).length !== keys.length || keys.some((key) => !Object.hasOwn(input, key)))
    invalid();
  return input;
}

function enumeration<T extends string>(input: unknown, values: readonly T[]): T {
  if (typeof input !== "string" || !(values as readonly string[]).includes(input)) invalid();
  return input as T;
}

function boundedNumber(input: unknown, maximum = MAX_NUMBER): number {
  if (typeof input !== "number" || !Number.isSafeInteger(input) || input < 0 || input > maximum) invalid();
  return input;
}

function enumOrUnknown<T extends string>(input: unknown, values: readonly T[]): T | Unknown {
  return input === "unknown" ? "unknown" : enumeration(input, values);
}

function numberOrUnknown(input: unknown, maximum = MAX_NUMBER): number | Unknown {
  return input === "unknown" ? "unknown" : boundedNumber(input, maximum);
}

function booleanOrUnknown(input: unknown): boolean | Unknown {
  if (input === "unknown") return "unknown";
  if (typeof input !== "boolean") invalid();
  return input;
}

function countRecord<K extends string>(input: unknown, keys: readonly K[]): Record<K, number> {
  const raw = exactObject(input, keys);
  const result = {} as Record<K, number>;
  for (const key of keys) result[key] = boundedNumber(raw[key]);
  return result;
}

function parseSteering(input: unknown): EvaluationDiagnosticsSteering | Unknown {
  if (input === "unknown") return "unknown";
  const raw = exactObject(input, ["turns", "byReason", "unresolved"]);
  const turns = boundedNumber(raw.turns, REVIEW_STEERING_TURN_LIMIT);
  if (!isRecord(raw.byReason)) invalid();
  const byReasonRaw = raw.byReason;
  // Older projections shipped before the equivalence reason omit only that
  // key. Tolerate exactly that omission and reject every other missing or
  // unexpected key.
  const missingEquivalence = !Object.hasOwn(byReasonRaw, "equivalence");
  const expected = missingEquivalence
    ? REVIEW_STEERING_REASONS.filter((reason) => reason !== "equivalence")
    : REVIEW_STEERING_REASONS;
  const allowed: readonly string[] = REVIEW_STEERING_REASONS;
  if (
    Object.keys(byReasonRaw).length !== expected.length ||
    expected.some((reason) => !Object.hasOwn(byReasonRaw, reason)) ||
    Object.keys(byReasonRaw).some((key) => !allowed.includes(key))
  )
    invalid();
  const byReason = {} as Record<ReviewSteeringReason, number>;
  let sum = 0;
  for (const reason of REVIEW_STEERING_REASONS) {
    const count = Object.hasOwn(byReasonRaw, reason) ? boundedNumber(byReasonRaw[reason]) : 0;
    byReason[reason] = count;
    sum = Math.min(MAX_NUMBER, sum + count);
  }
  if (sum !== turns) invalid();
  const unresolved = raw.unresolved === null ? null : enumeration(raw.unresolved, REVIEW_STEERING_REASONS);
  return { turns, byReason, unresolved };
}

function parseCriticWatchdog(input: unknown): { readonly stall: number; readonly runtime: number } | Unknown {
  if (input === "unknown") return "unknown";
  const raw = exactObject(input, REVIEW_CRITIC_WATCHDOG_REASONS);
  return {
    stall: boundedNumber(raw.stall),
    runtime: boundedNumber(raw.runtime),
  };
}

function parseAggregates(input: unknown): readonly EvaluationDiagnosticsAggregate[] | Unknown {
  if (input === "unknown") return "unknown";
  if (!Array.isArray(input) || input.length !== ROLES.length) invalid();
  return input.map((entry, index) => {
    const raw = exactObject(entry, [
      "role",
      "observations",
      "stage",
      "status",
      "events",
      "tools",
      "lifecycle",
      "terminal",
      "assistantStops",
    ]);
    const role = enumeration(raw.role, ROLES);
    if (role !== ROLES[index]) invalid();
    const observations = boundedNumber(raw.observations);
    const stage = enumeration(raw.stage, STAGES);
    const status = enumeration(raw.status, STATUSES);
    if (!Array.isArray(raw.events) || raw.events.length !== EVENTS.length) invalid();
    const events = raw.events.map((count) => boundedNumber(count));
    let eventTotal = 0;
    for (const count of events) eventTotal = Math.min(MAX_NUMBER, eventTotal + count);
    if (eventTotal !== observations) invalid();
    if (!Array.isArray(raw.tools) || raw.tools.length !== TOOLS.length) invalid();
    const tools = raw.tools.map((toolInput, toolIndex) => {
      const tool = exactObject(toolInput, ["name", "started", "ended", "errors"]);
      const name = enumeration(tool.name, TOOLS);
      if (name !== TOOLS[toolIndex]) invalid();
      const started = boundedNumber(tool.started);
      const ended = boundedNumber(tool.ended);
      const errors = boundedNumber(tool.errors);
      if (errors > ended) invalid();
      return { name, started, ended, errors };
    });
    const lifecycle = countRecord(raw.lifecycle, LIFECYCLE_KEYS);
    let lifecycleTotal = 0;
    for (const key of LIFECYCLE_KEYS) lifecycleTotal = Math.min(MAX_NUMBER, lifecycleTotal + lifecycle[key]);
    if (lifecycleTotal > events[EVENTS.indexOf("lifecycle")]!) invalid();
    const terminal = countRecord(raw.terminal, TERMINAL_KEYS);
    const assistantStops = countRecord(raw.assistantStops, ASSISTANT_STOP_KEYS);
    return { role, observations, stage, status, events, tools, lifecycle, terminal, assistantStops };
  });
}

function parseChildLifecycle(
  input: unknown,
  elapsedMs: number | Unknown,
): EvaluationDiagnosticsChildLifecycle | Unknown {
  if (input === "unknown") return "unknown";
  const raw = exactObject(input, ["runLimit", "omittedEvents", "unmatchedEvents", "runs"]);
  const runLimit = boundedNumber(raw.runLimit);
  if (runLimit !== REVIEW_DIAGNOSTIC_CHILD_RUN_LIMIT) invalid();
  const omittedEvents = boundedNumber(raw.omittedEvents);
  const unmatchedEvents = boundedNumber(raw.unmatchedEvents);
  if (!Array.isArray(raw.runs) || raw.runs.length > REVIEW_DIAGNOSTIC_CHILD_RUN_LIMIT) invalid();
  const maximumMs = elapsedMs === "unknown" ? MAX_MS : elapsedMs;
  const previous = new Map<string, EvaluationDiagnosticsChildRun>();
  const runs = raw.runs.map((runInput): EvaluationDiagnosticsChildRun => {
    const run = exactObject(runInput, ["idDigest", "role", "startedAtMs", "endedAtMs", "status"]);
    const idDigest = run.idDigest;
    if (typeof idDigest !== "string" || !/^[0-9a-f]{64}$/.test(idDigest)) invalid();
    const role = enumeration(run.role, CHILD_ROLES);
    const status = enumeration(run.status, CHILD_STATUSES);
    const startedAtMs = boundedNumber(run.startedAtMs, maximumMs);
    const rawEndedAtMs = run.endedAtMs;
    const endedAtMs = rawEndedAtMs === null ? null : boundedNumber(rawEndedAtMs, maximumMs);
    if ((status === "running") !== (endedAtMs === null)) invalid();
    if (endedAtMs !== null && endedAtMs < startedAtMs) invalid();
    const prior = previous.get(idDigest);
    if (
      prior !== undefined &&
      (prior.role !== role || prior.endedAtMs === null || prior.endedAtMs > startedAtMs)
    )
      invalid();
    const parsedRun: EvaluationDiagnosticsChildRun = { idDigest, role, startedAtMs, endedAtMs, status };
    previous.set(idDigest, parsedRun);
    return parsedRun;
  });
  return { runLimit, omittedEvents, unmatchedEvents, runs };
}

/**
 * Strict parent-side boundary for the bounded projection. Unknown keys, free
 * text, negative or non-integer counters and oversized JSON are rejected.
 */
export function parseEvaluationDiagnostics(value: unknown): EvaluationRunDiagnostics {
  const hasRejection = isRecord(value) && Object.hasOwn(value, "criticRejection");
  const hasAdjudication = isRecord(value) && Object.hasOwn(value, "adjudication");
  const hasDetail = isRecord(value) && Object.hasOwn(value, "adjudicationDetail");
  const hasPreview = isRecord(value) && Object.hasOwn(value, "preview");
  const hasEquivalence = isRecord(value) && Object.hasOwn(value, "equivalence");
  const raw = exactObject(value, [
    "schema",
    "stage",
    "outcome",
    "elapsedMs",
    "abortRequested",
    "terminalAssistantAccepted",
    "observedEvents",
    "steering",
    ...(hasRejection ? ["criticRejection"] : []),
    ...(hasAdjudication ? ["adjudication"] : []),
    ...(hasDetail ? ["adjudicationDetail"] : []),
    ...(hasPreview ? ["preview"] : []),
    ...(hasEquivalence ? ["equivalence"] : []),
    "criticWatchdog",
    "aggregates",
    "childLifecycle",
  ]);
  if (raw.schema !== REVIEW_EVALUATION_DIAGNOSTIC_SCHEMA) invalid();
  const stage = enumOrUnknown(raw.stage, STAGES);
  const outcome = enumOrUnknown(raw.outcome, OUTCOMES);
  const elapsedMs = numberOrUnknown(raw.elapsedMs, MAX_MS);
  const abortRequested = booleanOrUnknown(raw.abortRequested);
  const terminalAssistantAccepted = booleanOrUnknown(raw.terminalAssistantAccepted);
  const observedEvents = numberOrUnknown(raw.observedEvents);
  const steering = parseSteering(raw.steering);
  let adjudication: ReviewAdjudicationReceipt | undefined;
  let adjudicationDetail: ReviewAdjudicationDetail | undefined;
  let preview: ReviewPreviewDiagnostics | undefined;
  let equivalence: ReviewEquivalenceDiagnostics | undefined;
  try {
    if (hasAdjudication) adjudication = parseReviewAdjudicationReceipt(raw.adjudication);
    if (hasDetail) adjudicationDetail = parseReviewAdjudicationDetail(raw.adjudicationDetail, adjudication);
    if (hasPreview) preview = parseReviewPreviewDiagnostics(raw.preview);
    if (hasEquivalence) equivalence = parseReviewEquivalenceDiagnostics(raw.equivalence);
  } catch {
    invalid();
  }
  const criticWatchdog = parseCriticWatchdog(raw.criticWatchdog);
  const aggregates = parseAggregates(raw.aggregates);
  const childLifecycle = parseChildLifecycle(raw.childLifecycle, elapsedMs);
  if (aggregates !== "unknown" && observedEvents !== "unknown") {
    let total = 0;
    for (const aggregate of aggregates) total = Math.min(MAX_NUMBER, total + aggregate.observations);
    if (total !== observedEvents) invalid();
  }
  if (aggregates !== "unknown" && childLifecycle !== "unknown") {
    const eventBudget = Math.min(
      MAX_NUMBER,
      childLifecycle.omittedEvents + childLifecycle.unmatchedEvents,
    );
    if (observedEvents !== "unknown" && eventBudget > observedEvents) invalid();
    const counts = ROLES.map(() => ({ started: 0, completed: 0, failed: 0, aborted: 0, paused: 0 }));
    for (const run of childLifecycle.runs) {
      const count = counts[ROLES.indexOf(run.role)]!;
      count.started += 1;
      if (run.status !== "running") count[run.status] += 1;
    }
    for (let index = 1; index < ROLES.length; index += 1) {
      const aggregate = aggregates[index]!;
      const count = counts[index]!;
      for (const key of LIFECYCLE_KEYS) {
        if (count[key] > aggregate.lifecycle[key]) invalid();
        if (aggregate.lifecycle[key] - count[key] > eventBudget) invalid();
        if (
          childLifecycle.omittedEvents === 0 &&
          childLifecycle.unmatchedEvents === 0 &&
          count[key] !== aggregate.lifecycle[key]
        )
          invalid();
      }
    }
  }
  if (terminalAssistantAccepted === true && outcome !== "completed") invalid();
  const result: EvaluationRunDiagnostics = {
    schema: REVIEW_EVALUATION_DIAGNOSTIC_SCHEMA,
    stage,
    outcome,
    elapsedMs,
    abortRequested,
    terminalAssistantAccepted,
    observedEvents,
    steering,
    ...(hasRejection
      ? {
          criticRejection:
            raw.criticRejection === null ? null : enumeration(raw.criticRejection, REVIEW_CRITIC_REJECTIONS),
        }
      : {}),
    ...(adjudication ? { adjudication } : {}),
    ...(adjudicationDetail ? { adjudicationDetail } : {}),
    ...(preview === undefined ? {} : { preview }),
    ...(equivalence === undefined ? {} : { equivalence }),
    criticWatchdog,
    aggregates,
    childLifecycle,
  };
  if (new TextEncoder().encode(JSON.stringify(result)).byteLength > REVIEW_EVALUATION_DIAGNOSTIC_MAX_BYTES)
    invalid();
  return JSON.parse(JSON.stringify(result)) as EvaluationRunDiagnostics;
}

export function unknownEvaluationDiagnostics(): EvaluationRunDiagnostics {
  return {
    schema: REVIEW_EVALUATION_DIAGNOSTIC_SCHEMA,
    stage: "unknown",
    outcome: "unknown",
    elapsedMs: "unknown",
    abortRequested: "unknown",
    terminalAssistantAccepted: "unknown",
    observedEvents: "unknown",
    steering: "unknown",
    criticWatchdog: "unknown",
    aggregates: "unknown",
    childLifecycle: "unknown",
  };
}

function projectSteering(
  steering: NonNullable<ReviewExecutionDiagnostics["steering"]>,
): EvaluationDiagnosticsSteering {
  const byReason = {} as Record<ReviewSteeringReason, number>;
  for (const reason of REVIEW_STEERING_REASONS) byReason[reason] = steering.byReason[reason];
  return {
    turns: steering.turns,
    byReason,
    unresolved: steering.unresolved,
  };
}

function normalizeLegacyV2ExecutionDiagnostics(value: unknown): unknown {
  if (!isRecord(value) || !isRecord(value.steering)) return value;
  const steering = value.steering;
  const byReason = steering.byReason;
  if (!isRecord(byReason)) return value;
  if (
    !Object.keys(byReason).every((key) => (REVIEW_STEERING_REASONS as readonly string[]).includes(key))
  )
    return value;
  const missing = REVIEW_STEERING_REASONS.filter((reason) => !Object.hasOwn(byReason, reason));
  if (missing.length === 0) return value;
  const legacyMissing = missing.join(",");
  if (
    legacyMissing !== "adjudication" &&
    legacyMissing !== "adjudication,attribution" &&
    legacyMissing !== "equivalence" &&
    legacyMissing !== "adjudication,equivalence" &&
    legacyMissing !== "adjudication,attribution,equivalence"
  )
    return value;
  const filled: Record<string, unknown> = { ...byReason };
  for (const reason of missing) filled[reason] = 0;
  return { ...value, steering: { ...steering, byReason: filled } };
}

function parseLegacyV1ExecutionDiagnostics(value: unknown): EvaluationRunDiagnostics {
  const raw = exactObject(value, [
    "schema",
    "sessionId",
    "outcome",
    "stage",
    "elapsedMs",
    "abortRequested",
    "terminalAssistantAccepted",
    "observedEvents",
    "omittedEvents",
    "eventLimit",
    "eventNames",
    "stageNames",
    "aggregates",
  ]);
  if (raw.schema !== LEGACY_EXECUTION_DIAGNOSTIC_SCHEMA_V1) invalid();
  const sessionId = raw.sessionId;
  if (
    sessionId !== null &&
    (typeof sessionId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(sessionId))
  )
    invalid();
  const outcome = enumeration(raw.outcome, OUTCOMES);
  const stage = enumeration(raw.stage, STAGES);
  const elapsedMs = boundedNumber(raw.elapsedMs, MAX_MS);
  if (typeof raw.abortRequested !== "boolean" || typeof raw.terminalAssistantAccepted !== "boolean") invalid();
  const abortRequested = raw.abortRequested;
  const terminalAssistantAccepted = raw.terminalAssistantAccepted;
  const observedEvents = boundedNumber(raw.observedEvents, LEGACY_DIAGNOSTIC_EVENT_LIMIT);
  boundedNumber(raw.omittedEvents);
  if (raw.eventLimit !== LEGACY_DIAGNOSTIC_EVENT_LIMIT) invalid();
  if (
    !Array.isArray(raw.eventNames) ||
    raw.eventNames.length !== EVENTS.length ||
    EVENTS.some((name, index) => (raw.eventNames as unknown[])[index] !== name)
  )
    invalid();
  if (
    !Array.isArray(raw.stageNames) ||
    raw.stageNames.length !== STAGES.length ||
    STAGES.some((name, index) => (raw.stageNames as unknown[])[index] !== name)
  )
    invalid();
  if (!Array.isArray(raw.aggregates) || raw.aggregates.length !== ROLES.length) invalid();
  let observations = 0;
  const legacyCount = (input: unknown, maximum = LEGACY_DIAGNOSTIC_EVENT_LIMIT): number =>
    boundedNumber(input, maximum);
  const legacyCounts = <K extends string>(input: unknown, keys: readonly K[]): Record<K, number> => {
    const record = exactObject(input, keys);
    const result = {} as Record<K, number>;
    for (const key of keys) result[key] = legacyCount(record[key]);
    return result;
  };
  const aggregates = (raw.aggregates as unknown[]).map((entry, index): EvaluationDiagnosticsAggregate => {
    const item = exactObject(entry, [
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
    const role = enumeration(item.role, ROLES);
    if (role !== ROLES[index]) invalid();
    const roleObservations = legacyCount(item.observations);
    observations = Math.min(MAX_NUMBER, observations + roleObservations);
    const itemStage = enumeration(item.stage, STAGES);
    const status = enumeration(item.status, STATUSES);
    boundedNumber(item.stageStartedAtMs, elapsedMs);
    if (!Array.isArray(item.stageDurationsMs) || item.stageDurationsMs.length !== STAGES.length) invalid();
    for (const duration of item.stageDurationsMs as unknown[]) boundedNumber(duration, elapsedMs);
    for (const key of ["firstObservedAtMs", "lastObservedAtMs"] as const)
      if (item[key] !== null) boundedNumber(item[key], elapsedMs);
    if ((roleObservations === 0) !== (item.firstObservedAtMs === null && item.lastObservedAtMs === null))
      invalid();
    if ((item.firstObservedAtMs === null) !== (item.lastObservedAtMs === null)) invalid();
    if (
      item.firstObservedAtMs !== null &&
      (item.lastObservedAtMs === null || (item.firstObservedAtMs as number) > (item.lastObservedAtMs as number))
    )
      invalid();
    if (!Array.isArray(item.events) || item.events.length !== EVENTS.length) invalid();
    const events = item.events.map((count) => legacyCount(count));
    let eventTotal = 0;
    for (const count of events) eventTotal = Math.min(MAX_NUMBER, eventTotal + count);
    if (eventTotal !== roleObservations) invalid();
    if (!Array.isArray(item.tools) || item.tools.length !== TOOLS.length) invalid();
    const tools = (item.tools as unknown[]).map((toolInput, toolIndex) => {
      const tool = exactObject(toolInput, ["name", "started", "ended", "errors"]);
      const name = enumeration(tool.name, TOOLS);
      if (name !== TOOLS[toolIndex]) invalid();
      const started = legacyCount(tool.started);
      const ended = legacyCount(tool.ended);
      const errors = legacyCount(tool.errors);
      if (errors > ended) invalid();
      return { name, started, ended, errors };
    });
    return {
      role,
      observations: roleObservations,
      stage: itemStage,
      status,
      events,
      tools,
      lifecycle: legacyCounts(item.lifecycle, LIFECYCLE_KEYS),
      terminal: legacyCounts(item.terminal, TERMINAL_KEYS),
      assistantStops: legacyCounts(item.assistantStops, ASSISTANT_STOP_KEYS),
    };
  });
  if (observations !== observedEvents) invalid();
  if (terminalAssistantAccepted === true && outcome !== "completed") invalid();
  return parseEvaluationDiagnostics({
    schema: REVIEW_EVALUATION_DIAGNOSTIC_SCHEMA,
    stage,
    outcome,
    elapsedMs,
    abortRequested,
    terminalAssistantAccepted,
    observedEvents,
    steering: "unknown",
    criticWatchdog: "unknown",
    aggregates,
    childLifecycle: "unknown",
  });
}

export function projectReviewExecutionDiagnostics(value: unknown): EvaluationRunDiagnostics {
  if (isRecord(value) && value.schema === LEGACY_EXECUTION_DIAGNOSTIC_SCHEMA_V1) {
    try {
      return parseLegacyV1ExecutionDiagnostics(value);
    } catch {
      return unknownEvaluationDiagnostics();
    }
  }
  let parsed: ReviewExecutionDiagnostics;
  try {
    parsed = parseReviewExecutionDiagnostics(normalizeLegacyV2ExecutionDiagnostics(value));
  } catch {
    return unknownEvaluationDiagnostics();
  }
  const projected: EvaluationRunDiagnostics = {
    schema: REVIEW_EVALUATION_DIAGNOSTIC_SCHEMA,
    stage: parsed.stage,
    outcome: parsed.outcome,
    elapsedMs: parsed.elapsedMs,
    abortRequested: parsed.abortRequested,
    terminalAssistantAccepted: parsed.terminalAssistantAccepted,
    observedEvents: parsed.observedEvents,
    steering: parsed.steering === undefined ? "unknown" : projectSteering(parsed.steering),
    ...(Object.hasOwn(parsed, "criticEvidence") ? { criticRejection: parsed.criticEvidence!.rejection } : {}),
    ...(Object.hasOwn(parsed, "adjudication")
      ? { adjudication: parseReviewAdjudicationReceipt(parsed.adjudication) }
      : {}),
    ...(parsed.adjudicationDetail ? { adjudicationDetail: parsed.adjudicationDetail } : {}),
    ...(Object.hasOwn(parsed, "preview")
      ? { preview: parseReviewPreviewDiagnostics(parsed.preview) }
      : {}),
    ...(Object.hasOwn(parsed, "equivalence")
      ? { equivalence: parseReviewEquivalenceDiagnostics(parsed.equivalence) }
      : {}),
    criticWatchdog:
      parsed.criticWatchdog === undefined
        ? "unknown"
        : {
            stall: parsed.criticWatchdog.stall,
            runtime: parsed.criticWatchdog.runtime,
          },
    aggregates: parsed.aggregates.map((aggregate) => ({
      role: aggregate.role,
      observations: aggregate.observations,
      stage: aggregate.stage,
      status: aggregate.status,
      events: [...aggregate.events],
      tools: aggregate.tools.map((tool) => ({
        name: tool.name,
        started: tool.started,
        ended: tool.ended,
        errors: tool.errors,
      })),
      lifecycle: { ...aggregate.lifecycle },
      terminal: { ...aggregate.terminal },
      assistantStops: { ...aggregate.assistantStops },
    })),
    childLifecycle: {
      runLimit: parsed.childLifecycle.runLimit,
      omittedEvents: parsed.childLifecycle.omittedEvents,
      unmatchedEvents: parsed.childLifecycle.unmatchedEvents,
      runs: parsed.childLifecycle.runs.map((run) => ({
        idDigest: run.idDigest,
        role: run.role as (typeof CHILD_ROLES)[number],
        startedAtMs: run.startedAtMs,
        endedAtMs: run.endedAtMs,
        status: run.status,
      })),
    },
  };
  try {
    return parseEvaluationDiagnostics(projected);
  } catch {
    return unknownEvaluationDiagnostics();
  }
}

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && (error as { readonly code?: unknown }).code === code;
}

interface DirectoryIdentity {
  readonly dev: number;
  readonly ino: number;
}

function directoryIdentity(metadata: Stats): DirectoryIdentity {
  return { dev: metadata.dev, ino: metadata.ino };
}

function assertPrivateDirectory(path: string): Stats {
  const metadata = lstatSync(path);
  const uid = process.getuid?.();
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    (uid !== undefined && metadata.uid !== uid) ||
    (metadata.mode & 0o077) !== 0 ||
    realpathSync(path) !== path
  )
    throw new Error("Evaluation diagnostics directory is not private");
  return metadata;
}

function assertDirectoryIdentity(path: string, expected: DirectoryIdentity): void {
  const metadata = lstatSync(path);
  const uid = process.getuid?.();
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    metadata.dev !== expected.dev ||
    metadata.ino !== expected.ino ||
    (uid !== undefined && metadata.uid !== uid) ||
    (metadata.mode & 0o077) !== 0 ||
    realpathSync(path) !== path
  )
    throw new Error("Evaluation diagnostics directory identity changed");
}

function assertPrivateFile(path: string, maximum: number): void {
  const metadata = lstatSync(path);
  const uid = process.getuid?.();
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    (uid !== undefined && metadata.uid !== uid) ||
    metadata.nlink !== 1 ||
    (metadata.mode & 0o077) !== 0 ||
    metadata.size > maximum
  )
    throw new Error("Evaluation diagnostics file is not private");
}

function readBoundedPrivateFile(path: string, maximum: number): string | undefined {
  let fd: number | undefined;
  try {
    const metadata = lstatSync(path);
    const uid = process.getuid?.();
    if (
      metadata.isSymbolicLink() ||
      !metadata.isFile() ||
      metadata.nlink !== 1 ||
      (uid !== undefined && metadata.uid !== uid) ||
      (metadata.mode & 0o077) !== 0 ||
      metadata.size <= 0 ||
      metadata.size > maximum
    )
      return undefined;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
    const opened = fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.nlink !== 1 ||
      (uid !== undefined && opened.uid !== uid) ||
      (opened.mode & 0o077) !== 0 ||
      opened.size <= 0 ||
      opened.size > maximum
    )
      return undefined;
    const current = lstatSync(path);
    if (
      current.isSymbolicLink() ||
      !current.isFile() ||
      current.dev !== opened.dev ||
      current.ino !== opened.ino ||
      current.nlink !== 1 ||
      (uid !== undefined && current.uid !== uid) ||
      (current.mode & 0o077) !== 0
    )
      return undefined;
    const buffer = Buffer.allocUnsafe(maximum + 1);
    let total = 0;
    for (;;) {
      if (total > maximum) return undefined;
      const read = readSync(fd, buffer, total, buffer.length - total, null);
      if (read === 0) break;
      total += read;
    }
    if (total <= 0 || total > maximum) return undefined;
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, total));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

interface TerminalEvidence {
  retained?: { readonly digest: string; readonly bytes: number };
  rejected?: {
    readonly reason: TerminalRejectionReason;
    readonly observedBytes: number;
    readonly declaredBytes: number | null;
  };
  invalid: boolean;
}

function terminalTextEvidence(text: string): { readonly digest: string; readonly bytes: number } {
  const bytes = Buffer.from(text, "utf8");
  return { digest: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.byteLength };
}

function terminalEvidenceConsistent(
  evidence: TerminalEvidence,
  projected: EvaluationRunDiagnostics,
  observation: EvaluationDiagnosticFinalizeObservation | undefined,
): boolean {
  if (evidence.invalid) return false;
  if (evidence.retained !== undefined && evidence.rejected !== undefined) return false;
  const accepted = projected.terminalAssistantAccepted;
  const succeeded = observation?.succeeded === true;
  const stdout = succeeded && typeof observation?.stdout === "string" ? observation.stdout : undefined;
  if (evidence.rejected !== undefined) {
    if (accepted === true) return false;
    if (succeeded) return false;
    return true;
  }
  if (evidence.retained !== undefined) {
    if (observation === undefined) return accepted !== true;
    if (succeeded) {
      if (stdout === undefined) return false;
      const received = terminalTextEvidence(stdout);
      if (received.digest !== evidence.retained.digest || received.bytes !== evidence.retained.bytes) return false;
      return accepted !== false;
    }
    return accepted !== true;
  }
  return accepted !== true;
}

/**
 * Allocates the private producer checkpoint required by the fixed diagnostics
 * writer: 0700 directories, a 0600 non-symlink execution file and an opaque
 * per-run producer name under the private workspace root.
 */
export function createEvaluationDiagnosticCheckpoint(workspaceRoot: string): EvaluationDiagnosticCheckpoint {
  if (
    typeof workspaceRoot !== "string" ||
    workspaceRoot.length === 0 ||
    !isAbsolute(workspaceRoot) ||
    resolve(workspaceRoot) !== workspaceRoot
  )
    throw new Error("Invalid evaluation diagnostic temporary root");
  const workspaceMetadata = lstatSync(workspaceRoot);
  if (!workspaceMetadata.isDirectory() || workspaceMetadata.isSymbolicLink())
    throw new Error("Evaluation diagnostic temporary root is not a real directory");
  // The fixed diagnostics writer requires canonical absolute paths; resolve
  // any platform-level ancestor alias such as macOS /var -> /private/var.
  const workspaceBase = realpathSync(workspaceRoot);
  const workspaceIdentity = directoryIdentity(assertPrivateDirectory(workspaceBase));
  const root = join(workspaceBase, ".review-diagnostics");
  try {
    mkdirSync(root, { mode: 0o700 });
  } catch (error) {
    if (!isErrno(error, "EEXIST")) throw new Error("Unable to create evaluation diagnostic root");
  }
  const rootIdentity = directoryIdentity(assertPrivateDirectory(root));
  let producerDirectory: string | undefined;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = join(root, `${randomBytes(32).toString("hex")}.producer`);
    try {
      mkdirSync(candidate, { mode: 0o700 });
      producerDirectory = candidate;
      break;
    } catch (error) {
      if (!isErrno(error, "EEXIST")) throw new Error("Unable to create evaluation diagnostic producer");
    }
  }
  if (producerDirectory === undefined) throw new Error("Unable to allocate evaluation diagnostic producer");
  const producerIdentity = directoryIdentity(assertPrivateDirectory(producerDirectory));
  const executionPath = join(producerDirectory, "execution.json");
  let fd: number | undefined;
  try {
    fd = openSync(
      executionPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    fsyncSync(fd);
  } catch {
    if (fd !== undefined) closeSync(fd);
    try {
      rmdirSync(producerDirectory);
    } catch {}
    try {
      if (readdirSync(root).length === 0) rmdirSync(root);
    } catch {}
    throw new Error("Unable to create evaluation diagnostic checkpoint");
  }
  if (fd !== undefined) closeSync(fd);
  assertPrivateFile(executionPath, REVIEW_EVALUATION_DIAGNOSTIC_MAX_BYTES);

  const evidence: TerminalEvidence = { invalid: false };
  const sessionDiagnostics: EvaluationDiagnosticSessionOptions = {
    executionPath,
    retainTerminalAnalysis(text: string): void {
      if (
        typeof text !== "string" ||
        evidence.retained !== undefined ||
        evidence.rejected !== undefined
      ) {
        evidence.invalid = true;
        return;
      }
      evidence.retained = terminalTextEvidence(text);
    },
    rejectTerminalResult(reason, observedBytes, declaredBytes): void {
      if (evidence.retained !== undefined || evidence.rejected !== undefined) {
        evidence.invalid = true;
        return;
      }
      const validReason = (TERMINAL_REJECTION_REASONS as readonly string[]).includes(reason);
      const validObserved =
        typeof observedBytes === "number" && Number.isSafeInteger(observedBytes) && observedBytes >= 0;
      const validDeclared =
        declaredBytes === null ||
        (typeof declaredBytes === "number" && Number.isSafeInteger(declaredBytes) && declaredBytes >= 0);
      if (!validReason || !validObserved || !validDeclared) {
        evidence.invalid = true;
        return;
      }
      evidence.rejected = {
        reason: reason as TerminalRejectionReason,
        observedBytes,
        declaredBytes,
      };
    },
  };
  let finalized: EvaluationRunDiagnostics | undefined;
  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    try {
      assertDirectoryIdentity(workspaceBase, workspaceIdentity);
    } catch (error) {
      if (isErrno(error, "ENOENT")) return;
      throw error;
    }
    try {
      assertDirectoryIdentity(root, rootIdentity);
    } catch (error) {
      if (isErrno(error, "ENOENT")) return;
      throw error;
    }
    let producerPresent = true;
    try {
      assertDirectoryIdentity(producerDirectory, producerIdentity);
    } catch (error) {
      if (isErrno(error, "ENOENT")) producerPresent = false;
      else throw error;
    }
    if (producerPresent) {
      for (const file of [executionPath, `${executionPath}.tmp`]) {
        try {
          assertDirectoryIdentity(producerDirectory, producerIdentity);
          const metadata = lstatSync(file);
          if (metadata.isSymbolicLink() || metadata.isFile()) unlinkSync(file);
        } catch (error) {
          if (!isErrno(error, "ENOENT")) throw error;
        }
      }
      assertDirectoryIdentity(producerDirectory, producerIdentity);
      rmdirSync(producerDirectory);
    }
    try {
      assertDirectoryIdentity(root, rootIdentity);
      if (readdirSync(root).length === 0) rmdirSync(root);
    } catch (error) {
      if (!isErrno(error, "ENOENT") && !isErrno(error, "ENOTEMPTY")) throw error;
    }
  };
  return {
    executionPath,
    sessionDiagnostics,
    finalize(observation?: EvaluationDiagnosticFinalizeObservation): EvaluationRunDiagnostics {
      if (finalized !== undefined) return finalized;
      let value: unknown;
      try {
        assertDirectoryIdentity(workspaceBase, workspaceIdentity);
        assertDirectoryIdentity(root, rootIdentity);
        assertDirectoryIdentity(producerDirectory, producerIdentity);
        const text = readBoundedPrivateFile(executionPath, REVIEW_EVALUATION_DIAGNOSTIC_MAX_BYTES);
        if (text !== undefined) {
          assertDirectoryIdentity(workspaceBase, workspaceIdentity);
          assertDirectoryIdentity(root, rootIdentity);
          assertDirectoryIdentity(producerDirectory, producerIdentity);
          value = JSON.parse(text) as unknown;
        }
      } catch {
        value = undefined;
      }
      const projected = value === undefined ? unknownEvaluationDiagnostics() : projectReviewExecutionDiagnostics(value);
      const result = terminalEvidenceConsistent(evidence, projected, observation)
        ? projected
        : unknownEvaluationDiagnostics();
      finalized = result;
      if (observation?.preserve === true) return result;
      cleanup();
      return result;
    },
  };
}
