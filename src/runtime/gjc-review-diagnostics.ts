import type { AgentSessionEvent } from "@gajae-code/coding-agent/session/agent-session";
import type { SubagentLifecyclePayload, SubagentProgressPayload } from "@gajae-code/coding-agent/task/types";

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
export const REVIEW_DIAGNOSTIC_EVENT_LIMIT = 100_000;
const MAX_NUMBER = Number.MAX_SAFE_INTEGER;
const MAX_MS = 365 * 24 * 60 * 60 * 1_000;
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

/** SDK observations, not proof of provider computation, unique children, or complete child drain.
 * Child aggregates describe the latest observation for a role; concurrent children can overlap.
 * Relative times are host monotonic observations, never producer-supplied timestamps.
 */
export interface ReviewExecutionDiagnostics {
  schema: "parang.review-execution-diagnostics.v1";
  sessionId: string | null;
  outcome: Outcome;
  stage: Stage;
  elapsedMs: number;
  abortRequested: boolean;
  terminalAssistantAccepted: boolean;
  observedEvents: number;
  omittedEvents: number;
  eventLimit: number;
  eventNames: typeof EVENTS;
  stageNames: typeof STAGES;
  aggregates: ReviewDiagnosticAggregate[];
}

function increment(value: number): number {
  return Math.min(MAX_NUMBER, value + 1);
}
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
function allowed<T extends string>(value: unknown, names: readonly T[], fallback: T): T {
  return names.includes(value as T) ? (value as T) : fallback;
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

/** Retains fixed-size counters only. No event, message, tool argument, ID, or output is retained. */
export class ReviewDiagnosticsObserver {
  private readonly startedAt: number;
  private lastCheckpointAt = -1_000;
  private dirty = true;
  private readonly data: ReviewExecutionDiagnostics = {
    schema: "parang.review-execution-diagnostics.v1",
    sessionId: null,
    outcome: "running",
    stage: "startup",
    elapsedMs: 0,
    abortRequested: false,
    terminalAssistantAccepted: false,
    observedEvents: 0,
    omittedEvents: 0,
    eventLimit: REVIEW_DIAGNOSTIC_EVENT_LIMIT,
    eventNames: EVENTS,
    stageNames: STAGES,
    aggregates: ROLES.map(aggregate),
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
    this.stage("terminal");
  }

  observeSession(event: AgentSessionEvent): void {
    this.observeEvent("coordinator", event);
  }

  observeChildEvent(payload: unknown): void {
    const envelope = record(payload);
    if (envelope) this.observeEvent(this.childRole(envelope.agent), envelope.event);
  }

  private childRole(value: unknown): Role {
    return allowed(value, ROLES.slice(1), "other");
  }

  private observe(role: Role, name: (typeof EVENTS)[number]): ReviewDiagnosticAggregate | undefined {
    this.dirty = true;
    if (this.data.observedEvents >= REVIEW_DIAGNOSTIC_EVENT_LIMIT) {
      this.data.omittedEvents = increment(this.data.omittedEvents);
      this.checkpoint();
      return undefined;
    }
    this.data.observedEvents += 1;
    const target = this.data.aggregates[ROLES.indexOf(role)]!;
    const at = this.elapsed();
    if (target.observations === 0 && role !== "coordinator") target.stageStartedAtMs = at;
    target.observations += 1;
    target.firstObservedAtMs ??= at;
    target.lastObservedAtMs = at;
    const index = EVENTS.indexOf(name);
    target.events[index] = target.events[index]! + 1;
    return target;
  }

  private observeEvent(role: Role, value: unknown): void {
    const event = record(value);
    if (!event) return;
    const name = allowed(event.type, EVENTS, "other");
    const target = this.observe(role, name);
    if (!target) return;
    let stage: Stage | undefined;
    let urgent = false;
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
        tool.started += 1;
        stage = tool.name === "task" || tool.name === "subagent" ? "delegation" : "tool";
        break;
      }
      case "tool_execution_end": {
        const tool = target.tools[TOOLS.indexOf(allowed(event.toolName, TOOLS, "other"))]!;
        tool.ended += 1;
        if (event.isError === true) tool.errors += 1;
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
          target.assistantStops[reason] += 1;
          if (reason === "error" || reason === "aborted") {
            target.status = reason === "error" ? "failed" : "aborted";
            urgent = true;
          }
        }
        break;
      }
      case "agent_failed":
        target.terminal.failed += 1;
        target.status = "failed";
        stage = "terminal";
        urgent = true;
        break;
      case "agent_end": {
        const reason = allowed(
          event.stopReason,
          ["completed", "cancelled", "paused", "maintenance", "unspecified"] as const,
          "unspecified",
        );
        target.terminal[reason] += 1;
        if (reason === "cancelled") target.status = "aborted";
        else if (reason === "paused") target.status = "paused";
        else if (reason === "completed" && target.status !== "failed") target.status = "completed";
        stage = "terminal";
        urgent = true;
        break;
      }
    }
    if (stage) this.transition(target, stage);
    // Stream/tool traffic is debounced; low-frequency wait and terminal transitions are durable immediately.
    this.checkpoint(
      urgent || name === "auto_retry_start" || name === "auto_compaction_start" || name === "agent_start",
    );
  }

  observeLifecycle(value: unknown): void {
    const payload = record(value) as Partial<SubagentLifecyclePayload> | undefined;
    if (!payload) return;
    const target = this.observe(this.childRole(payload.agent), "lifecycle");
    if (!target) return;
    const status = allowed(payload.status, ["started", "completed", "failed", "aborted", "paused"] as const, "started");
    if (!["started", "completed", "failed", "aborted", "paused"].includes(payload.status as string)) return;
    target.lifecycle[status] += 1;
    target.status = status === "started" ? "running" : status;
    this.transition(target, status === "started" ? "turn" : "terminal");
    this.checkpoint(true);
  }

  observeProgress(value: unknown): void {
    const payload = record(value) as Partial<SubagentProgressPayload> | undefined;
    const progress = record(payload?.progress);
    if (!payload || !progress) return;
    const target = this.observe(this.childRole(payload.agent), "progress");
    if (!target) return;
    target.status = allowed(progress.status, STATUSES, "unknown");
    if (record(progress.retryState)) this.transition(target, "retry_wait");
    else if (typeof progress.currentTool === "string") {
      this.transition(
        target,
        progress.currentTool === "task" || progress.currentTool === "subagent" ? "delegation" : "tool",
      );
    } else if (target.status === "running") this.transition(target, "turn");
    else if (["completed", "failed", "aborted", "paused"].includes(target.status)) this.transition(target, "terminal");
    this.checkpoint();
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
    this.write(this.snapshot());
    this.lastCheckpointAt = at;
    this.dirty = false;
  }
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
  function number(input: unknown, max = MAX_NUMBER): void {
    if (typeof input !== "number" || !Number.isSafeInteger(input) || input < 0 || input > max) invalid();
  }
  function enumeration(input: unknown, names: readonly string[]): void {
    if (typeof input !== "string" || !names.includes(input)) invalid();
  }
  function counters(input: unknown, keys: readonly string[]): void {
    const values = object(input, keys);
    for (const key of keys) number(values[key], REVIEW_DIAGNOSTIC_EVENT_LIMIT);
  }
  const root = object(value, [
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
  if (root.schema !== "parang.review-execution-diagnostics.v1") invalid();
  if (
    root.sessionId !== null &&
    (typeof root.sessionId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(root.sessionId))
  )
    invalid();
  enumeration(root.outcome, OUTCOMES);
  enumeration(root.stage, STAGES);
  number(root.elapsedMs, MAX_MS);
  if (typeof root.abortRequested !== "boolean" || typeof root.terminalAssistantAccepted !== "boolean") invalid();
  number(root.observedEvents, REVIEW_DIAGNOSTIC_EVENT_LIMIT);
  number(root.omittedEvents);
  if (
    root.eventLimit !== REVIEW_DIAGNOSTIC_EVENT_LIMIT ||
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
    number(item.observations, REVIEW_DIAGNOSTIC_EVENT_LIMIT);
    observations += item.observations as number;
    enumeration(item.stage, STAGES);
    enumeration(item.status, STATUSES);
    number(item.stageStartedAtMs, root.elapsedMs as number);
    if (!Array.isArray(item.stageDurationsMs) || item.stageDurationsMs.length !== STAGES.length) invalid();
    for (const duration of item.stageDurationsMs as unknown[]) number(duration, root.elapsedMs as number);
    for (const key of ["firstObservedAtMs", "lastObservedAtMs"])
      if (item[key] !== null) number(item[key], root.elapsedMs as number);
    if ((item.observations === 0) !== (item.firstObservedAtMs === null && item.lastObservedAtMs === null)) invalid();
    if (
      item.firstObservedAtMs !== null &&
      (item.lastObservedAtMs === null || (item.firstObservedAtMs as number) > (item.lastObservedAtMs as number))
    )
      invalid();
    if (!Array.isArray(item.events) || item.events.length !== EVENTS.length) invalid();
    for (const count of item.events as unknown[]) number(count, REVIEW_DIAGNOSTIC_EVENT_LIMIT);
    if ((item.events as number[]).reduce((sum, count) => sum + count, 0) !== item.observations) invalid();
    if (!Array.isArray(item.tools) || item.tools.length !== TOOLS.length) invalid();
    for (let t = 0; t < TOOLS.length; t += 1) {
      const tool = object((item.tools as unknown[])[t], ["name", "started", "ended", "errors"]);
      if (tool.name !== TOOLS[t]) invalid();
      for (const key of ["started", "ended", "errors"]) number(tool[key], REVIEW_DIAGNOSTIC_EVENT_LIMIT);
      if ((tool.errors as number) > (tool.ended as number)) invalid();
    }
    counters(item.lifecycle, ["started", "completed", "failed", "aborted", "paused"]);
    counters(item.terminal, ["completed", "cancelled", "paused", "maintenance", "unspecified", "failed"]);
    counters(item.assistantStops, ["stop", "length", "toolUse", "error", "aborted", "other"]);
  }
  if (observations !== root.observedEvents) invalid();
  if (root.terminalAssistantAccepted === true && root.outcome !== "completed") invalid();
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > 32_768) invalid();
  return JSON.parse(json) as ReviewExecutionDiagnostics;
}
