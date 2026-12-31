import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bindDispatchedToolIdentity, markNonDispatchedToolEvent } from "@gajae-code/agent-core/tool-dispatch-identity";
import type { AgentSessionEvent } from "@gajae-code/coding-agent/session/agent-session";
import type { SubagentLifecyclePayload, SubagentProgressPayload } from "@gajae-code/coding-agent/task/types";
import * as diagnosticsModule from "../src/runtime/gjc-review-diagnostics.js";
import {
  parseReviewExecutionDiagnostics,
  REVIEW_DIAGNOSTIC_CHILD_RUN_LIMIT,
  ReviewDiagnosticsObserver,
  type ReviewExecutionDiagnostics,
} from "../src/runtime/gjc-review-diagnostics.js";
import {
  REVIEW_CRITIC_AXES,
  REVIEW_CRITIC_FAILURE_CAUSES,
  REVIEW_PROVIDER_FAILURE_CLASSES,
  type ReviewCriticControlAttempt,
  type ReviewCriticControlRecovery,
  ReviewCriticEvidence,
  type ReviewCriticEvidenceSummary,
  type ReviewCriticFailureCause,
  type ReviewCriticFailures,
} from "../src/runtime/gjc-review-evidence.js";
import * as steeringModule from "../src/runtime/gjc-review-steering.js";
import { emptySteeringSummary, REVIEW_STEERING_TURN_LIMIT } from "../src/runtime/gjc-review-steering.js";
import { startReviewTerminalHandoff } from "../src/runtime/review-terminal-handoff.js";

/** The fixed failure counters, all zero except the entries given. */
function failures(
  byCause: Partial<Record<ReviewCriticFailureCause, number>> = {},
  replacements = 0,
  byFailureClass: Record<string, number> = {},
): ReviewCriticFailures {
  return {
    total: Object.values(byCause).reduce((sum, n) => sum + n, 0),
    replacements,
    byCause: { ...Object.fromEntries(REVIEW_CRITIC_FAILURE_CAUSES.map((cause) => [cause, 0])), ...byCause },
    byFailureClass: {
      ...Object.fromEntries(REVIEW_PROVIDER_FAILURE_CLASSES.map((name) => [name, 0])),
      ...byFailureClass,
    },
  } as ReviewCriticFailures;
}

const secret = "credential-secret-prose-DO-NOT-RETAIN";
const sessionId = "df5311b2-3a0e-4e3b-bc34-a1d2e3f45678";
const EQUIVALENCE_COUNTERS = [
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
type EquivalenceCounter = (typeof EQUIVALENCE_COUNTERS)[number];

/** Proposed fixed counters for the optional `equivalence` diagnostics field. */
function equivalenceCounts(overrides: Partial<Record<EquivalenceCounter, number>> = {}) {
  return {
    ...Object.fromEntries(EQUIVALENCE_COUNTERS.map((key) => [key, 0])),
    ...overrides,
  } as Record<EquivalenceCounter, number>;
}

function proposedDiagnosticsExport<T>(name: string): T {
  const value = (diagnosticsModule as unknown as Record<string, unknown>)[name];
  if (value === undefined) throw new Error(`Missing proposed diagnostics export ${name}`);
  return value as T;
}

function proposedSteeringReasons(): readonly string[] {
  const reasons = (steeringModule as unknown as { readonly REVIEW_STEERING_REASONS?: readonly string[] })
    .REVIEW_STEERING_REASONS;
  if (reasons === undefined) throw new Error("Missing REVIEW_STEERING_REASONS");
  return reasons;
}

/** Proposed observer method: increment one fixed counter, ignoring unknown strings. */
function observeEquivalence(observer: ReviewDiagnosticsObserver, counter: string): void {
  const method = (observer as unknown as { readonly observeEquivalence?: (value: string) => void }).observeEquivalence;
  if (typeof method !== "function") throw new Error("Missing ReviewDiagnosticsObserver.observeEquivalence");
  method.call(observer, counter);
}

function equivalenceOf(snapshot: unknown): unknown {
  return (snapshot as { readonly equivalence?: unknown }).equivalence;
}
// The bounded pre-cohort control recovery shape pinned for #397.
const CONTROL_RECOVERY_LIMIT = 16;
function emptyControlRecovery(): ReviewCriticControlRecovery {
  return {
    limit: CONTROL_RECOVERY_LIMIT,
    omittedAttempts: 0,
    attempts: [],
    replacement: { scheduled: 0, axes: [] },
    outcome: "none",
  };
}

function fixture() {
  let time = 0;
  let writes = 0;
  let saved: ReviewExecutionDiagnostics | undefined;
  const observer = new ReviewDiagnosticsObserver(
    (snapshot) => {
      writes += 1;
      saved = snapshot;
    },
    () => time,
  );
  return {
    observer,
    advance: (ms: number) => {
      time += ms;
    },
    saved: () => saved!,
    writes: () => writes,
  };
}

test("real SDK event types retain only closed metadata across coordinator and child channels", () => {
  const { observer, advance, saved } = fixture();
  const toolStart = {
    type: "tool_execution_start",
    toolCallId: secret,
    toolName: "read",
    args: { path: secret },
    intent: secret,
  } satisfies AgentSessionEvent;
  const toolEnd = {
    type: "tool_execution_end",
    toolCallId: secret,
    toolName: "read",
    result: { content: secret, credential: secret },
    isError: true,
  } satisfies AgentSessionEvent;
  const lifecycle = {
    id: secret,
    agent: "critic",
    agentSource: "bundled",
    description: secret,
    status: "started",
    index: 0,
    sessionFile: secret,
  } satisfies SubagentLifecyclePayload;
  const progress = {
    index: 0,
    agent: "critic",
    agentSource: "bundled",
    task: secret,
    assignment: secret,
    sessionFile: secret,
    progress: {
      index: 0,
      id: secret,
      agent: "critic",
      agentSource: "bundled",
      status: "running",
      task: secret,
      assignment: secret,
      description: secret,
      lastIntent: secret,
      currentTool: "bash",
      currentToolArgs: secret,
      recentTools: [{ tool: secret, args: secret, endMs: 9 }],
      recentOutput: [secret],
      toolCount: 9,
      tokens: 99,
      cost: 7,
      durationMs: 8,
      modelOverride: secret,
      retryState: {
        attempt: 1,
        maxAttempts: 2,
        kind: "provider_error",
        provider: secret,
        delayMs: 9,
        errorMessage: secret,
        startedAtMs: 0,
      },
    },
  } satisfies SubagentProgressPayload;
  observer.setSessionId(sessionId);
  observer.stage("prompt");
  observer.observeSession(toolStart);
  advance(50);
  observer.observeSession(toolEnd);
  observer.observeLifecycle(lifecycle);
  observer.observeChildEvent({ index: 0, agent: "critic", task: secret, assignment: secret, event: toolStart });
  observer.observeChildEvent({ index: 0, agent: secret, event: { ...toolEnd, toolName: secret } });
  observer.observeSession({
    type: "message_start",
    message: { role: "user", content: secret, timestamp: 0 },
  } satisfies AgentSessionEvent);
  observer.observeChildEvent({
    agent: "critic",
    event: {
      type: "message_update",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: secret },
          { type: "text", text: secret },
        ],
      },
      assistantMessageEvent: { type: "thinking_delta", delta: secret },
      providerState: secret,
    },
  });
  observer.observeChildEvent({
    agent: "critic",
    event: {
      type: "message_end",
      message: { role: "assistant", stopReason: "error", errorMessage: secret, content: secret },
    },
  });
  observer.observeProgress(progress);
  observer.observeSession({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 1, errorMessage: secret });
  advance(1_000);
  observer.checkpoint();
  const snapshot = parseReviewExecutionDiagnostics(saved());
  const serialized = JSON.stringify(snapshot);
  expect(serialized).not.toContain(secret);
  expect(serialized).not.toContain("provider");
  expect(serialized).not.toContain("assignment");
  expect(serialized).not.toContain("tokens");
  expect(serialized).not.toContain("toolCallId");
  expect(snapshot.sessionId).toBe(sessionId);
  expect(snapshot.stage).toBe("retry_wait");
  expect(snapshot.elapsedMs - snapshot.aggregates[0]!.stageStartedAtMs).toBe(1_000);
  expect(snapshot.aggregates[0]!.stageDurationsMs[snapshot.stageNames.indexOf("retry_wait")]).toBe(1_000);
  expect(snapshot.aggregates[0]!.tools[0]).toEqual({ name: "read", started: 1, ended: 1, errors: 1 });
  expect(snapshot.aggregates[1]!.stage).toBe("retry_wait");
  expect(snapshot.aggregates[1]!.lifecycle.started).toBe(1);
  expect(snapshot.aggregates[1]!.assistantStops.error).toBe(1);
  expect(snapshot.aggregates[6]!.tools[6]!.ended).toBe(1);
  expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(32_768);
});

test("fixed aggregate memory keeps counting after hostile high-cardinality child traffic", () => {
  const { observer, saved, writes } = fixture();
  for (let index = 0; index < 100_017; index += 1) {
    observer.observeChildEvent({
      agent: `${secret}-${index}`,
      index,
      event: { type: `${secret}-${index}`, payload: secret },
    });
  }
  observer.finish("error");
  const snapshot = parseReviewExecutionDiagnostics(saved());
  expect(snapshot.observedEvents).toBe(100_017);
  expect(snapshot.childLifecycle.runs).toHaveLength(0);
  expect(snapshot.aggregates).toHaveLength(7);
  expect(writes()).toBe(2);
  expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThanOrEqual(32_768);
  expect(JSON.stringify(snapshot)).not.toContain(secret);
});

test("mixed streaming flood preserves overlapping initial critics, followups, resumes and terminal timing", () => {
  const { observer, advance, saved, writes } = fixture();
  const lifecycle = (id: string, status: string) => observer.observeLifecycle({ id, agent: "critic", status });
  observer.stage("prompt");
  for (let i = 1; i <= 5; i += 1) {
    advance(10);
    lifecycle(`namespace.0-A${i}`, "started");
  }
  for (let i = 0; i < 120_003; i += 1) {
    if (i % 10_000 === 0) advance(1_000);
    if (i % 3 === 0)
      observer.observeSession({
        type: "tool_execution_update",
        toolName: "task",
        toolCallId: secret,
        args: secret,
        partialResult: secret,
      });
    else if (i % 3 === 1)
      observer.observeChildEvent({
        agent: "critic",
        event: { type: "message_update", message: secret, assistantMessageEvent: { delta: secret } },
      });
    else
      observer.observeProgress({ agent: "critic", progress: { status: "running", currentTool: "read", task: secret } });
  }
  lifecycle("namespace.0-A1", "completed");
  advance(20);
  lifecycle("namespace.0-A2", "failed");
  lifecycle("namespace.0-A3", "aborted");
  lifecycle("namespace.0-A4", "paused");
  lifecycle("namespace.1-followup", "started");
  advance(30);
  lifecycle("namespace.0-A4", "started");
  lifecycle("namespace.0-A5", "completed");
  advance(40);
  lifecycle("namespace.1-followup", "completed");
  lifecycle("namespace.0-A4", "completed");
  observer.observeSession({ type: "agent_end", messages: [], stopReason: "completed" });
  observer.finish("completed", true);
  const snapshot = parseReviewExecutionDiagnostics(JSON.parse(JSON.stringify(saved())));
  expect(snapshot.observedEvents).toBe(120_018);
  expect(snapshot.aggregates[1]!.lifecycle).toEqual({ started: 7, completed: 4, failed: 1, aborted: 1, paused: 1 });
  expect(snapshot.childLifecycle.omittedEvents).toBe(0);
  expect(snapshot.childLifecycle.unmatchedEvents).toBe(0);
  expect(
    snapshot.childLifecycle.runs.map(({ startedAtMs, endedAtMs, status }) => [startedAtMs, endedAtMs, status]),
  ).toEqual([
    [10, 13_050, "completed"],
    [20, 13_070, "failed"],
    [30, 13_070, "aborted"],
    [40, 13_070, "paused"],
    [50, 13_100, "completed"],
    [13_070, 13_140, "completed"],
    [13_100, 13_140, "completed"],
  ]);
  expect(snapshot.childLifecycle.runs[3]!.idDigest).toBe(snapshot.childLifecycle.runs[6]!.idDigest);
  expect(snapshot.aggregates[0]!.terminal.completed).toBe(1);
  expect(snapshot.aggregates[0]!.stageDurationsMs[snapshot.stageNames.indexOf("prompt")]).toBe(13_140);
  expect(snapshot.elapsedMs).toBe(13_140);
  expect(writes()).toBe(15);
  expect(JSON.stringify(snapshot)).not.toContain(secret);
  expect(JSON.stringify(snapshot)).not.toContain("namespace");
});

test.each([
  "completed",
  "failed",
  "aborted",
] as const)("late %s lifecycle and coordinator outcome survive 100000 updates", (status) => {
  const { observer, advance, saved } = fixture();
  observer.observeLifecycle({ id: "child", agent: "critic", status: "started" });
  for (let i = 0; i < 100_001; i += 1)
    observer.observeChildEvent({ agent: "critic", event: { type: "tool_execution_update", partialResult: secret } });
  advance(5_000);
  observer.observeLifecycle({ id: "child", agent: "critic", status });
  if (status === "failed")
    observer.observeSession({ type: "agent_failed", error: secret } as unknown as AgentSessionEvent);
  else
    observer.observeSession({
      type: "agent_end",
      messages: [],
      stopReason: status === "aborted" ? "cancelled" : "completed",
    });
  if (status === "aborted") observer.abort();
  observer.finish(status === "failed" ? "error" : status, status === "completed");
  const snapshot = parseReviewExecutionDiagnostics(saved());
  expect(snapshot.observedEvents).toBe(100_004);
  expect(snapshot.aggregates[0]!.status).toBe(status);
  expect(snapshot.aggregates[1]!.lifecycle[status]).toBe(1);
  expect(snapshot.childLifecycle.runs[0]).toMatchObject({ startedAtMs: 0, endedAtMs: 5_000, status });
  expect(snapshot.childLifecycle.omittedEvents).toBe(0);
  expect(snapshot.childLifecycle.unmatchedEvents).toBe(0);
});

test("bounded lifecycle roster preserves admitted completions at capacity and exposes overflow and unpaired events", () => {
  const { observer, advance } = fixture();
  for (let i = 0; i < REVIEW_DIAGNOSTIC_CHILD_RUN_LIMIT + 9; i += 1)
    observer.observeLifecycle({ id: `child-${i}`, agent: "critic", status: "started" });
  advance(123);
  for (let i = 0; i < REVIEW_DIAGNOSTIC_CHILD_RUN_LIMIT + 9; i += 1)
    observer.observeLifecycle({ id: `child-${i}`, agent: "critic", status: "completed" });
  observer.observeLifecycle({ id: secret.repeat(100), agent: "critic", status: "started" });
  observer.observeLifecycle({ id: "", agent: "critic", status: "failed" });
  observer.observeLifecycle({ id: "bad-status", agent: "critic", status: secret });
  const snapshot = parseReviewExecutionDiagnostics(observer.snapshot());
  expect(snapshot.childLifecycle.runs).toHaveLength(REVIEW_DIAGNOSTIC_CHILD_RUN_LIMIT);
  expect(snapshot.childLifecycle.runs.every((run) => run.status === "completed" && run.endedAtMs === 123)).toBeTrue();
  expect(snapshot.childLifecycle.omittedEvents).toBe(11);
  expect(snapshot.childLifecycle.unmatchedEvents).toBe(10);
  expect(snapshot.aggregates[1]!.lifecycle.completed).toBe(REVIEW_DIAGNOSTIC_CHILD_RUN_LIMIT + 9);
  expect(JSON.stringify(snapshot)).not.toContain(secret);
});

test("duplicate starts, role mismatch and ends without starts cannot invent a child interval", () => {
  const { observer } = fixture();
  observer.observeLifecycle({ id: "child", agent: "critic", status: "started" });
  observer.observeLifecycle({ id: "child", agent: "critic", status: "started" });
  observer.observeLifecycle({ id: "child", agent: "executor", status: "completed" });
  observer.observeLifecycle({ id: "missing", agent: "critic", status: "completed" });
  let snapshot = parseReviewExecutionDiagnostics(observer.snapshot());
  expect(snapshot.childLifecycle.unmatchedEvents).toBe(3);
  expect(snapshot.childLifecycle.runs[0]!.endedAtMs).toBeNull();
  observer.observeLifecycle({ id: "child", agent: "critic", status: "completed" });
  observer.observeLifecycle({ id: "child", agent: "executor", status: "started" });
  snapshot = parseReviewExecutionDiagnostics(observer.snapshot());
  expect(snapshot.childLifecycle.unmatchedEvents).toBe(4);
  expect(snapshot.childLifecycle.runs).toHaveLength(1);
});

test("malformed UTF-16 identities cannot alias each other or valid Unicode identities", () => {
  const { observer } = fixture();
  observer.observeLifecycle({ id: "\ud800", agent: "critic", status: "started" });
  observer.observeLifecycle({ id: "\ud801", agent: "critic", status: "completed" });
  observer.observeLifecycle({ id: "\ufffd", agent: "critic", status: "started" });
  observer.observeLifecycle({ id: "\udc00", agent: "critic", status: "completed" });
  observer.observeLifecycle({ id: "child-𝄞", agent: "critic", status: "started" });
  observer.observeLifecycle({ id: "child-𝄞", agent: "critic", status: "completed" });
  const snapshot = parseReviewExecutionDiagnostics(observer.snapshot());
  expect(snapshot.childLifecycle.omittedEvents).toBe(3);
  expect(snapshot.childLifecycle.unmatchedEvents).toBe(0);
  expect(snapshot.childLifecycle.runs).toHaveLength(2);
  expect(snapshot.childLifecycle.runs[0]!.endedAtMs).toBeNull();
  expect(snapshot.childLifecycle.runs[1]!.status).toBe("completed");
});

test("even terminal/lifecycle floods impose one SDK checkpoint per second, not one write per event", () => {
  const { observer, advance, saved, writes } = fixture();
  for (let i = 0; i < 100_002; i += 1) {
    const id = `child-${Math.floor(i / 2)}`;
    observer.observeLifecycle({ id, agent: "critic", status: i % 2 === 0 ? "started" : "completed" });
    observer.observeChildEvent({ agent: "critic", event: { type: i % 2 === 0 ? "agent_start" : "agent_end" } });
    observer.observeSession({ type: "agent_end", messages: [], stopReason: "completed" });
  }
  expect(writes()).toBe(1);
  advance(999);
  observer.checkpoint();
  expect(writes()).toBe(1);
  advance(1);
  observer.checkpoint();
  expect(writes()).toBe(2);
  observer.finish("completed", true);
  expect(writes()).toBe(3);
  const snapshot = parseReviewExecutionDiagnostics(saved());
  expect(snapshot.observedEvents).toBe(300_006);
  expect(snapshot.childLifecycle.runs).toHaveLength(64);
  expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThanOrEqual(32_768);
});

test("strict child parser rejects private strings, oversized rosters, impossible intervals and conflicting identities", () => {
  const { observer, advance } = fixture();
  observer.observeLifecycle({ id: "child", agent: "critic", status: "started" });
  advance(20);
  observer.observeLifecycle({ id: "child", agent: "critic", status: "completed" });
  const mutations: Array<(value: ReviewExecutionDiagnostics) => void> = [
    (value) => {
      value.childLifecycle.runs[0]!.idDigest = secret;
    },
    (value) => {
      value.childLifecycle.runLimit = 65;
    },
    (value) => {
      value.childLifecycle.unmatchedEvents = -1;
    },
    (value) => {
      value.childLifecycle.runs = Array(65).fill(value.childLifecycle.runs[0]);
    },
    (value) => {
      value.childLifecycle.runs[0]!.startedAtMs = 21;
    },
    (value) => {
      value.childLifecycle.runs[0]!.endedAtMs = null;
    },
    (value) => {
      value.childLifecycle.runs[0]!.status = "running";
    },
    (value) => {
      value.childLifecycle.runs[0]!.role = "coordinator";
    },
    (value) => {
      value.childLifecycle.runs.push({ ...value.childLifecycle.runs[0]! });
    },
    (value) => {
      value.childLifecycle.runs = [];
    },
  ];
  for (const mutate of mutations) {
    const snapshot = observer.snapshot();
    mutate(snapshot);
    expect(() => parseReviewExecutionDiagnostics(snapshot)).toThrow("Invalid review execution diagnostics");
  }
});

test("counter saturation preserves transitions and the maximum representable checkpoint stays within its byte budget", () => {
  const { observer, advance } = fixture();
  for (let i = 0; i < 64; i += 1) {
    observer.observeLifecycle({ id: `child-${i}`, agent: "critic", status: "started" });
    observer.observeLifecycle({ id: `child-${i}`, agent: "critic", status: "completed" });
  }
  advance(365 * 24 * 60 * 60 * 1_000);
  const data = (observer as unknown as { data: ReviewExecutionDiagnostics }).data;
  const max = Number.MAX_SAFE_INTEGER;
  data.observedEvents = max;
  data.childLifecycle.omittedEvents = max;
  data.childLifecycle.unmatchedEvents = max;
  for (const target of data.aggregates) {
    target.observations = max;
    target.events.fill(max);
    target.firstObservedAtMs = 0;
    target.lastObservedAtMs = 0;
    target.stageDurationsMs.fill(365 * 24 * 60 * 60 * 1_000);
    for (const counters of [target.lifecycle, target.terminal, target.assistantStops])
      for (const key of Object.keys(counters)) (counters as Record<string, number>)[key] = max;
    for (const tool of target.tools) tool.started = tool.ended = tool.errors = max;
  }
  observer.observeSession({ type: "agent_end", messages: [], stopReason: "completed" });
  observer.observeLifecycle({ id: "overflow", agent: "critic", status: "started" });
  observer.observeLifecycle({ id: "overflow", agent: "critic", status: "failed" });
  const snapshot = parseReviewExecutionDiagnostics(observer.snapshot());
  expect(snapshot.observedEvents).toBe(max);
  expect(snapshot.aggregates[0]!.terminal.completed).toBe(max);
  expect(snapshot.aggregates[1]!.lifecycle.failed).toBe(max);
  expect(snapshot.aggregates[1]!.status).toBe("failed");
  expect(snapshot.childLifecycle.omittedEvents).toBe(max);
  expect(snapshot.childLifecycle.unmatchedEvents).toBe(max);
  expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThanOrEqual(32_768);
});

test("SDK stream and terminal events debounce but host abort and finish persist immediately", () => {
  const { observer, advance, saved, writes } = fixture();
  observer.stage("prompt");
  for (let i = 0; i < 200; i += 1) {
    observer.observeSession({
      type: "tool_execution_update",
      toolCallId: secret,
      toolName: "bash",
      args: secret,
      partialResult: secret,
    });
  }
  expect(writes()).toBe(1);
  advance(1_000);
  observer.checkpoint();
  expect(writes()).toBe(2);
  observer.observeSession({ type: "agent_end", messages: [], stopReason: "cancelled" });
  expect(writes()).toBe(2);
  observer.abort();
  expect(writes()).toBe(3);
  observer.finish("aborted");
  expect(writes()).toBe(4);
  const snapshot = parseReviewExecutionDiagnostics(saved());
  expect(snapshot.outcome).toBe("aborted");
  expect(snapshot.abortRequested).toBeTrue();
  expect(snapshot.terminalAssistantAccepted).toBeFalse();
  expect(snapshot.aggregates[0]!.terminal.cancelled).toBe(1);
  expect(snapshot.aggregates[0]!.status).toBe("aborted");
});

test("successful terminal snapshot and SDK child lifecycle failures remain separate evidence", () => {
  const { observer, saved } = fixture();
  observer.setSessionId(secret);
  observer.observeLifecycle({ agent: "critic", status: "failed", id: secret, description: secret });
  observer.observeSession({ type: "agent_end", messages: [], stopReason: "completed" });
  observer.finish("completed", true);
  const snapshot = parseReviewExecutionDiagnostics(saved());
  expect(snapshot.sessionId).toBeNull();
  expect(snapshot.outcome).toBe("completed");
  expect(snapshot.terminalAssistantAccepted).toBeTrue();
  expect(snapshot.aggregates[0]!.terminal.completed).toBe(1);
  expect(snapshot.aggregates[1]!.lifecycle.failed).toBe(1);
  expect(snapshot.aggregates[1]!.status).toBe("failed");
  snapshot.aggregates[0]!.observations = 999;
  expect(observer.snapshot().aggregates[0]!.observations).toBe(1);
});

test("strict host parser rejects extra keys, arbitrary strings, malformed shapes, invalid numeric bounds and impossible counts", () => {
  const { observer } = fixture();
  observer.finish("completed", true);
  const mutations: Array<(value: Record<string, any>) => void> = [
    (value) => {
      value.secret = secret;
    },
    (value) => {
      value.schema = secret;
    },
    (value) => {
      value.sessionId = secret;
    },
    (value) => {
      value.stage = secret;
    },
    (value) => {
      value.outcome = secret;
    },
    (value) => {
      value.elapsedMs = Infinity;
    },
    (value) => {
      value.elapsedMs = -1;
    },
    (value) => {
      value.childLifecycle.omittedEvents = Number.MAX_SAFE_INTEGER + 1;
    },
    (value) => {
      value.observedEvents = Number.MAX_SAFE_INTEGER + 1;
    },
    (value) => {
      value.counterLimit = 1;
    },
    (value) => {
      value.eventNames[0] = secret;
    },
    (value) => {
      value.stageNames[0] = secret;
    },
    (value) => {
      value.aggregates.push(value.aggregates[0]);
    },
    (value) => {
      value.aggregates[0].role = secret;
    },
    (value) => {
      value.aggregates[0].status = secret;
    },
    (value) => {
      value.aggregates[0].stageDurationsMs[0] = -1;
    },
    (value) => {
      value.aggregates[0].payload = secret;
    },
    (value) => {
      value.aggregates[0].tools[0].name = secret;
    },
    (value) => {
      value.aggregates[0].tools[0].errors = 1;
    },
    (value) => {
      value.aggregates[0].events[0] = 1;
    },
    (value) => {
      value.aggregates[0].observations = 1;
      value.aggregates[0].events[0] = 1;
      value.observedEvents = 1;
      value.aggregates[0].lastObservedAtMs = 0;
    },
    (value) => {
      value.aggregates[0].observations = 1;
      value.aggregates[0].events[0] = 1;
      value.observedEvents = 1;
      value.aggregates[0].firstObservedAtMs = 0;
    },
    (value) => {
      value.aggregates[0].lifecycle.started = NaN;
    },
    (value) => {
      value.aggregates[0].terminal.failed = 0.5;
    },
    (value) => {
      value.outcome = "error";
    },
  ];
  for (const mutate of mutations) {
    const value = observer.snapshot();
    mutate(value);
    expect(() => parseReviewExecutionDiagnostics(value)).toThrow("Invalid review execution diagnostics");
  }
  for (const value of [null, [], {}, secret]) expect(() => parseReviewExecutionDiagnostics(value)).toThrow();
});

test("checkpoint writer failures propagate instead of claiming a completed checkpoint", () => {
  const observer = new ReviewDiagnosticsObserver(() => {
    throw new Error("writer failed");
  });
  expect(() => observer.finish("completed", true)).toThrow("writer failed");
});

const admittedHead = "a".repeat(40);
const admittedBase = "b".repeat(40);
const admittedMergeBase = "c".repeat(40);
const admittedMetadata = JSON.stringify({
  repositoryId: "R_fixture",
  headSha: admittedHead,
  baseSha: admittedBase,
  mergeBaseSha: admittedMergeBase,
});
const admittedPrompt = `Admitted head: ${admittedHead}\nAdmitted base: ${admittedBase}\nhost prompt`;
function nativeAnalysisText(summary: string): string {
  return JSON.stringify({
    schemaVersion: 2,
    headSha: admittedHead,
    baseSha: admittedBase,
    verdict: "APPROVED",
    summary,
    findings: [],
    verification: [],
    limitations: [],
    axes: Object.fromEntries(
      ["A1", "A2", "A3", "A4", "A5", "A6"].map((axis) => [axis, { verdict: "APPROVED", coverage: "Reviewed." }]),
    ),
  });
}

async function runAdapter(
  failWriter: boolean,
  rejectAbort = false,
  mode: "ok" | "tool" | "error" | "aborted" = "ok",
  critics: "complete" | "none" | "missing" | "failed" | "no_yield" | "late" = "complete",
  diagnosticsEnabled = true,
) {
  const cwd = await mkdtemp(join(tmpdir(), "parang-sdk-diagnostics-"));
  let handoff: Awaited<ReturnType<typeof startReviewTerminalHandoff>> | undefined;
  const terminalResults: string[] = [];
  try {
    handoff = await startReviewTerminalHandoff(
      (text) => {
        terminalResults.push(text);
      },
      () => {
        throw new Error("Unexpected invalid terminal fixture");
      },
    );
    const preload = join(cwd, "fixture.ts");
    const evidence = join(cwd, "host-checkpoint.json");
    const disposed = join(cwd, "disposed");
    const processModule = fileURLToPath(new URL("../src/runtime/gjc-review-process.ts", import.meta.url));
    const writerModule = fileURLToPath(new URL("../src/runtime/review-diagnostic-store.ts", import.meta.url));
    const attributionModule = fileURLToPath(new URL("../src/review/attribution.ts", import.meta.url));
    const finalText =
      mode === "ok" && critics === "complete" ? nativeAnalysisText("terminal-only-result") : nativeAnalysisText(secret);
    await writeFile(
      preload,
      `import { mock } from "bun:test";
import { writeFileSync } from "node:fs";
mock.module(${JSON.stringify(writerModule)}, () => ({ writeReviewExecutionDiagnostics: (path, value) => {
  if (${failWriter} && value.observedEvents > 0) throw new Error("checkpoint failure");
  writeFileSync(path, JSON.stringify(value));
} }));
mock.module(${JSON.stringify(attributionModule)}, () => ({
  validateAttributions: async () => [],
  // Imported by attribution-gate; the finding-less fixture analyses never call it.
  attributionWitnessDigest: () => "0".repeat(64),
}));
mock.module(${JSON.stringify(import.meta.resolve("@gajae-code/coding-agent"))}, () => ({ SessionManager: { inMemory: () => ({}) } }));
mock.module(${JSON.stringify(import.meta.resolve("@gajae-code/coding-agent/sdk"))}, () => ({ createAgentSession: async () => {
  if (process.env.PARANG_REVIEW_DIAGNOSTIC_PATH || process.env.PARANG_REVIEW_TERMINAL_SOCKET) throw new Error("Host custody path leaked to SDK");
  let listener;
  let statuses = [];
  const handlers = new Map();
  const session = {
    agent: {},
    sessionId: ${JSON.stringify(sessionId)}, state: { messages: [] },
    subscribe: (fn) => { listener = fn; return () => { listener = undefined; }; },
    getSubagentLifecycleStatuses: () => statuses,
    activateModelProfileForControl: async () => true,
    waitForIdle: async () => {},
    getAsyncJobSnapshot: () => null,
    formatCompactContext: () => "",
    settings: { override: () => {} },
    prompt: async () => {
      listener({ type: "agent_start" });
      // A steering turn answers with the same final message and no new critic work.
      const repeat = session.prompted;
      session.prompted = true;
      const final = { role: "assistant", stopReason: ${JSON.stringify(mode === "error" ? "error" : mode === "aborted" ? "aborted" : "stop")}, content: [{ type: "text", text: ${JSON.stringify(finalText)} }, ...(${JSON.stringify(mode)} === "tool" ? [{ type: "toolCall", id: "call", name: "read", arguments: {} }] : [])] };
      if (repeat) {
        session.state.messages.push(final);
        listener({ type: "message_end", message: final });
        return;
      }
      if (${JSON.stringify(critics)} === "late") {
        session.state.messages.push(final);
        listener({ type: "message_end", message: final });
      }
      if (${JSON.stringify(critics)} !== "none") {
        const axes = ["A1", "A2", "A3", "A4", "A5", "A6"];
        listener({ type: "tool_execution_start", toolName: "task", toolCallId: "initial", args: {
          agent: "critic", tasks: axes.map(id => ({ id, description: id, inheritContext: "none", assignment: ${JSON.stringify(secret)} })),
          spawnPlan: { whyParallel: "Independent axes", whyNotLocal: "Critic analysis required", independence: "No shared conclusions", expectedReceiptShape: "Structured findings", maxInlineTokens: 2000 },
        } });
        for (const [index, axis] of axes.entries()) {
          if (${JSON.stringify(critics)} === "missing" && index === 5) break;
          const id = "0-Session123." + index + "-" + axis;
          const failed = ${JSON.stringify(critics)} === "failed" && index === 5;
          handlers.get("task:subagent:lifecycle")?.({ agent: "critic", status: "started", id, index: 0, description: ${JSON.stringify(secret)} });
          handlers.get("task:subagent:progress")?.({ agent: "critic", progress: { id, agent: "critic", status: failed ? "failed" : "completed", extractedToolData: { yield: ${JSON.stringify(critics)} === "no_yield" ? [] : [{ status: "success", data: failed ? { markdown: "See message body." } : { findings: [], coverage: { [axis]: ${JSON.stringify(secret)} } } }] } } });
          handlers.get("task:subagent:lifecycle")?.({ agent: "critic", status: failed ? "failed" : "completed", id, index: 0 });
        }
        statuses = [${JSON.stringify(critics)} === "missing" ? "queued" : "completed"];
      }
      listener({ type: "tool_execution_start", toolName: "read", toolCallId: ${JSON.stringify(secret)}, args: ${JSON.stringify(secret)} });
      if (${JSON.stringify(critics)} !== "late") {
        session.state.messages.push(final);
        listener({ type: "message_end", message: final });
      }
    },
    abort: async () => {
      if (${rejectAbort}) { await new Promise((resolve) => setTimeout(resolve, 1)); throw new Error("abort cleanup failure"); }
    },
    dispose: async () => { await new Promise((resolve) => setTimeout(resolve, 25)); writeFileSync(${JSON.stringify(disposed)}, "disposed"); },
  };
  return { session, eventBus: { on: (channel, fn) => { handlers.set(channel, fn); return () => handlers.delete(channel); } } };
} }));
`,
    );
    const child = Bun.spawn(
      [process.execPath, "--preload", preload, processModule, "review-low", cwd, admittedMetadata],
      {
        cwd,
        env: {
          ...process.env,
          GJC_CODING_AGENT_DIR: cwd,
          PARANG_REVIEW_DIAGNOSTIC_PATH: diagnosticsEnabled ? evidence : undefined,
          PARANG_REVIEW_TERMINAL_SOCKET: diagnosticsEnabled ? handoff.path : undefined,
        },
        stdin: new Blob([admittedPrompt]),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const snapshot = diagnosticsEnabled
      ? parseReviewExecutionDiagnostics(JSON.parse(await readFile(evidence, "utf8")))
      : undefined;
    expect(await readFile(disposed, "utf8")).toBe("disposed");
    expect(JSON.stringify(snapshot ?? {})).not.toContain(secret);
    return { stdout, stderr, exitCode, snapshot, terminalResults };
  } finally {
    await handoff?.close();
    await rm(cwd, { recursive: true, force: true });
  }
}

test("SDK adapter removes host path before creation, writes sanitized checkpoints and leaves terminal stdout unchanged", async () => {
  const result = await runAdapter(false);
  const expected = nativeAnalysisText("terminal-only-result");
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe(expected);
  expect(result.stderr).toBe("");
  expect(result.snapshot?.outcome).toBe("completed");
  expect(result.snapshot?.sessionId).toBe(sessionId);
  expect(result.snapshot?.aggregates[1]?.lifecycle.completed).toBe(6);
  expect(result.terminalResults).toEqual([expected]);
});

test("SDK hook checkpoint failure aborts and fails adapter without terminal stdout while disposing session", async () => {
  const result = await runAdapter(true);
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Review execution diagnostic checkpoint failed");
  expect(result.snapshot?.terminalAssistantAccepted).toBeFalse();
});

test("rejecting SDK diagnostic abort is observed and delayed disposal still completes without stdout", async () => {
  const result = await runAdapter(true, true);
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Review execution diagnostic checkpoint failed");
  expect(result.stderr).not.toContain("Unhandled");
  expect(result.snapshot?.terminalAssistantAccepted).toBeFalse();
});

test.each([
  "tool",
  "error",
  "aborted",
] as const)("schema-valid JSON in a rejected %s message never reaches the terminal handoff", async (mode) => {
  const result = await runAdapter(false, false, mode);
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.terminalResults).toEqual([]);
  expect(result.snapshot?.terminalAssistantAccepted).toBeFalse();
});

test.each([
  ["none", {}, "critic_launch"],
  ["missing", {}, "critic_await"],
  // A failed critic leaves its axis pending; the fixture's yields a placeholder the SDK rejects.
  ["failed", { yield_rejected: 1 }, "critic_replacement"],
  // Every critic of that fixture completes without a submission.
  ["no_yield", { no_submission: 6 }, "critic_replacement"],
] as const)("schema-valid APPROVED synthesis with %s critic evidence never reaches handoff or stdout", async (critics, byCause, reason) => {
  // The fixture answers every steering turn with the same final message and no critic work.
  const result = await runAdapter(false, false, "ok", critics);
  expect(result.snapshot?.criticEvidence).toEqual({
    rejection: "incomplete",
    unscheduledInitialCalls: 0,
    lastRefusal: null,
    criticFailures: failures(byCause),
    controlRecovery: emptyControlRecovery(),
  });
  expect(result.snapshot?.steering).toEqual({
    turns: REVIEW_STEERING_TURN_LIMIT,
    byReason: { ...emptySteeringSummary().byReason, [reason]: REVIEW_STEERING_TURN_LIMIT },
    unresolved: reason,
  });
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Review required critic evidence is incomplete or invalid");
  expect(result.terminalResults).toEqual([]);
  expect(result.snapshot?.outcome).toBe("error");
  expect(result.snapshot?.terminalAssistantAccepted).toBeFalse();
});

test("a final message emitted before the critics finished is steered to a fresh one, which is admitted", async () => {
  const result = await runAdapter(false, false, "ok", "late");
  expect(result.exitCode).toBe(0);
  expect(result.terminalResults).toHaveLength(1);
  expect(result.snapshot?.steering).toEqual({
    turns: 1,
    byReason: { ...emptySteeringSummary().byReason, critic_await: 1 },
    unresolved: null,
  });
});

test("mandatory critic gate remains active with diagnostics disabled", async () => {
  const result = await runAdapter(false, false, "ok", "none", false);
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("Review required critic evidence is incomplete or invalid");
  expect(result.snapshot).toBeUndefined();
  expect(result.terminalResults).toEqual([]);
});

test("records the review process /proc hardening result and still parses earlier artifacts", () => {
  const { observer } = fixture();
  observer.setHardening(false);
  const snapshot = observer.snapshot();
  expect(snapshot.hardening).toBe("failed");
  expect(parseReviewExecutionDiagnostics(JSON.parse(JSON.stringify(snapshot))).hardening).toBe("failed");
  observer.setHardening(true);
  expect(observer.snapshot().hardening).toBe("applied");
  // A file written before the field existed stays readable; an unknown value does not.
  const legacy = JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
  delete legacy.hardening;
  expect(parseReviewExecutionDiagnostics(legacy).hardening).toBeUndefined();
  expect(() => parseReviewExecutionDiagnostics({ ...snapshot, hardening: "maybe" })).toThrow(
    "Invalid review execution diagnostics",
  );
});

test("records the critic evidence rule and failure counts and still parses earlier artifacts", () => {
  const { observer } = fixture();
  expect(observer.snapshot().criticEvidence).toEqual({
    rejection: null,
    unscheduledInitialCalls: 0,
    lastRefusal: null,
    criticFailures: failures(),
    controlRecovery: emptyControlRecovery(),
  });
  const counted = {
    rejection: "replacement_limit",
    unscheduledInitialCalls: 2,
    lastRefusal: "spawn_gate",
    criticFailures: failures({ retry_exhausted: 2, yield_aborted: 1 }, 3, { rate_limit: 1 }),
    controlRecovery: { ...richControlRecovery(), outcome: "rejected" },
  } as const;
  observer.setCriticEvidence(counted);
  const snapshot = observer.snapshot();
  expect(parseReviewExecutionDiagnostics(JSON.parse(JSON.stringify(snapshot))).criticEvidence).toEqual(counted);
  const legacy = JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
  delete legacy.criticEvidence;
  expect(parseReviewExecutionDiagnostics(legacy).criticEvidence).toBeUndefined();
  // A file written before `criticFailures` existed stays readable.
  const older = { rejection: "child_failed", unscheduledInitialCalls: 0, lastRefusal: null };
  expect(parseReviewExecutionDiagnostics({ ...snapshot, criticEvidence: older }).criticEvidence as unknown).toEqual(
    older,
  );
  // A file written before `submitted_then_failed` existed stays readable, and the new count is parsed.
  const recovered = { ...counted, criticFailures: failures({ submitted_then_failed: 2, no_yield: 1 }, 1) };
  expect(parseReviewExecutionDiagnostics({ ...snapshot, criticEvidence: recovered }).criticEvidence).toEqual(recovered);
  const { submitted_then_failed: _, ...earlierCauses } = counted.criticFailures.byCause;
  const earlier = { ...counted, criticFailures: { ...counted.criticFailures, byCause: earlierCauses } };
  expect(parseReviewExecutionDiagnostics({ ...snapshot, criticEvidence: earlier }).criticEvidence as unknown).toEqual(
    earlier,
  );
  const base = failures({ no_yield: 1 });
  const withFailures = (criticFailures: unknown) => ({
    rejection: null,
    unscheduledInitialCalls: 0,
    lastRefusal: null,
    criticFailures,
  });
  for (const criticEvidence of [
    { rejection: "secret text", unscheduledInitialCalls: 0, lastRefusal: null },
    { rejection: null, unscheduledInitialCalls: -1, lastRefusal: null },
    { rejection: null, unscheduledInitialCalls: 0, lastRefusal: "secret text" },
    { rejection: null, unscheduledInitialCalls: 0 },
    { rejection: null, unscheduledInitialCalls: 0, lastRefusal: null, extra: 1 },
    withFailures(undefined),
    withFailures(null),
    withFailures({ ...base, total: 2 }),
    withFailures({ ...base, replacements: -1 }),
    withFailures({ ...base, extra: 1 }),
    withFailures({ ...base, byCause: { ...base.byCause, "secret text": 0 } }),
    withFailures({ ...base, byCause: { ...base.byCause, no_yield: "1" } }),
    withFailures({ ...base, byCause: { ...base.byCause, submitted_then_failed: 1 } }),
    withFailures({ ...base, byCause: { ...base.byCause, submitted_then_failed: undefined } }),
    withFailures({ ...base, byCause: { ...base.byCause, no_yield: undefined } }),
    withFailures({ ...base, byFailureClass: { ...base.byFailureClass, rate_limit: 1 } }),
  ])
    expect(() => parseReviewExecutionDiagnostics({ ...snapshot, criticEvidence })).toThrow(
      "Invalid review execution diagnostics",
    );
});

const recoveredControlAttempts: ReviewCriticControlAttempt[] = [
  {
    order: 1,
    phase: "launch",
    action: "steer",
    proof: "blocked_before_dispatch",
    missingAxes: [...REVIEW_CRITIC_AXES],
    watchdog: null,
  },
  {
    order: 2,
    phase: "replacement",
    action: "resume",
    proof: "blocked_before_dispatch",
    missingAxes: ["A5"],
    watchdog: "stall",
  },
  {
    order: 3,
    phase: "replacement",
    action: "missing_or_unknown",
    proof: "unknown",
    missingAxes: ["A5"],
    watchdog: "runtime",
  },
];

const richControlRecovery = (): ReviewCriticControlRecovery => ({
  limit: CONTROL_RECOVERY_LIMIT,
  omittedAttempts: 0,
  attempts: recoveredControlAttempts.map((attempt) => ({ ...attempt, missingAxes: [...attempt.missingAxes] })),
  replacement: { scheduled: 1, axes: ["A5"] },
  outcome: "recovered",
});

test("records bounded control recovery, detects changes only from it and still parses artifacts without it", () => {
  const { observer } = fixture();
  const base = {
    rejection: null,
    unscheduledInitialCalls: 0,
    lastRefusal: null,
    criticFailures: failures(),
    controlRecovery: emptyControlRecovery(),
  };
  expect(observer.snapshot().criticEvidence).toEqual(base);
  const withRecovery = { ...base, controlRecovery: richControlRecovery() };
  observer.setCriticEvidence(withRecovery);
  expect(observer.snapshot().criticEvidence).toEqual(withRecovery);
  // A change only in control recovery must not be swallowed by change detection.
  const changed: ReviewCriticEvidenceSummary = {
    ...base,
    controlRecovery: {
      ...richControlRecovery(),
      attempts: [
        ...richControlRecovery().attempts,
        {
          order: 4,
          phase: "replacement",
          action: "pause",
          proof: "dispatched",
          missingAxes: [],
          watchdog: null,
        },
      ],
      outcome: "rejected",
    },
  };
  observer.setCriticEvidence(changed);
  expect(observer.snapshot().criticEvidence).toEqual(changed);
  // The observer keeps its own copy of the bounded records and axes.
  Object.assign(changed.controlRecovery.attempts[0]!, { proof: secret });
  changed.controlRecovery.replacement.axes.push("A1");
  const snapshot = observer.snapshot();
  expect(JSON.stringify(snapshot)).not.toContain(secret);
  expect(snapshot.criticEvidence?.controlRecovery.replacement.axes).toEqual(["A5"]);
  expect(parseReviewExecutionDiagnostics(JSON.parse(JSON.stringify(snapshot))).criticEvidence).toBeDefined();
  // A file written before control recovery existed stays readable.
  const legacy = JSON.parse(JSON.stringify(snapshot)) as Record<string, any>;
  delete legacy.criticEvidence.controlRecovery;
  const parsedLegacy = parseReviewExecutionDiagnostics(legacy);
  expect(parsedLegacy.criticEvidence).toBeDefined();
  expect(parsedLegacy.criticEvidence?.controlRecovery).toBeUndefined();
});

test("control recovery proof uses trusted SDK identity and stays separate from the first terminal rejection", () => {
  const controlEvent = (action: string) =>
    ({
      type: "tool_execution_start",
      toolCallId: secret,
      toolName: "subagent",
      args: { action, id: secret, ids: [secret], message: secret, prompt: secret },
    }) as unknown as AgentSessionEvent;

  const blockedEvent = controlEvent("steer");
  markNonDispatchedToolEvent(blockedEvent);
  const blockedEvidence = new ReviewCriticEvidence(() => []);
  blockedEvidence.observeSession(blockedEvent);
  const blocked = blockedEvidence.summary();
  expect(blocked.rejection).toBeNull();
  expect(blocked.controlRecovery).toEqual({
    limit: CONTROL_RECOVERY_LIMIT,
    omittedAttempts: 0,
    attempts: [
      {
        order: 1,
        phase: "launch",
        action: "steer",
        proof: "blocked_before_dispatch",
        missingAxes: [...REVIEW_CRITIC_AXES],
        watchdog: null,
      },
    ],
    replacement: { scheduled: 0, axes: [] },
    outcome: "pending",
  });

  // No SDK identity: the rejection is terminal and proof is unknown, not dispatched.
  const unknownEvidence = new ReviewCriticEvidence(() => []);
  expect(() => unknownEvidence.observeSession(controlEvent("pause"))).toThrow(
    "Review required critic evidence is incomplete or invalid",
  );
  const unknown = unknownEvidence.summary();
  expect(unknown.rejection).toBe("subagent_action");
  expect(unknown.controlRecovery.attempts[0]!).toMatchObject({
    action: "pause",
    proof: "unknown",
    missingAxes: [...REVIEW_CRITIC_AXES],
  });
  expect(unknown.controlRecovery.outcome).toBe("rejected");

  // A bound dispatched identity is distinguishable from an unmarked rejection.
  const dispatchedEvent = controlEvent("cancel");
  bindDispatchedToolIdentity(dispatchedEvent, {});
  const dispatchedEvidence = new ReviewCriticEvidence(() => []);
  expect(() => dispatchedEvidence.observeSession(dispatchedEvent)).toThrow(
    "Review required critic evidence is incomplete or invalid",
  );
  const dispatched = dispatchedEvidence.summary();
  expect(dispatched.rejection).toBe("subagent_action");
  expect(dispatched.controlRecovery.attempts[0]!).toMatchObject({ action: "cancel", proof: "dispatched" });
  expect(dispatched.controlRecovery.outcome).toBe("rejected");
});

test("control recovery diagnostics retain only closed fields and never raw control arguments", () => {
  const rawId = "raw-child-id-DO-NOT-RETAIN";
  const rawMessage = "raw-steer-message-DO-NOT-RETAIN";
  const rawPrompt = "raw-assignment-prompt-DO-NOT-RETAIN";
  const event = {
    type: "tool_execution_start",
    toolCallId: rawId,
    toolName: "subagent",
    args: { action: "steer", id: rawId, ids: [rawId], message: rawMessage, prompt: rawPrompt },
  } as unknown as AgentSessionEvent;
  markNonDispatchedToolEvent(event);
  const evidence = new ReviewCriticEvidence(() => []);
  evidence.observeSession(event);
  const { observer, saved } = fixture();
  observer.setCriticEvidence(evidence.summary());
  observer.finish("error");
  const snapshot = parseReviewExecutionDiagnostics(saved());
  const serialized = JSON.stringify(snapshot);
  for (const value of [rawId, rawMessage, rawPrompt, secret]) expect(serialized).not.toContain(value);
  expect(snapshot.criticEvidence?.controlRecovery).toEqual({
    limit: CONTROL_RECOVERY_LIMIT,
    omittedAttempts: 0,
    attempts: [
      {
        order: 1,
        phase: "launch",
        action: "steer",
        proof: "blocked_before_dispatch",
        missingAxes: [...REVIEW_CRITIC_AXES],
        watchdog: null,
      },
    ],
    replacement: { scheduled: 0, axes: [] },
    outcome: "pending",
  });
  expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(32_768);
});

test("strict parser rejects malformed control recovery shapes, ordering, bounds and inconsistent replacement facts", () => {
  const { observer } = fixture();
  observer.setCriticEvidence({
    rejection: null,
    unscheduledInitialCalls: 0,
    lastRefusal: null,
    criticFailures: failures(),
    controlRecovery: richControlRecovery(),
  });
  const base = JSON.parse(JSON.stringify(observer.snapshot())) as Record<string, any>;
  expect(parseReviewExecutionDiagnostics(JSON.parse(JSON.stringify(base)))).toBeDefined();
  expect(parseReviewExecutionDiagnostics(JSON.parse(JSON.stringify(base))).criticEvidence!.controlRecovery).toEqual(
    richControlRecovery(),
  );
  const bounded = JSON.parse(JSON.stringify(base)) as Record<string, any>;
  bounded.criticEvidence.controlRecovery.attempts = Array.from({ length: CONTROL_RECOVERY_LIMIT }, (_, index) => ({
    ...recoveredControlAttempts[0],
    order: index + 1,
  }));
  bounded.criticEvidence.controlRecovery.omittedAttempts = 2;
  expect(parseReviewExecutionDiagnostics(bounded).criticEvidence!.controlRecovery.attempts).toHaveLength(
    CONTROL_RECOVERY_LIMIT,
  );
  const mutations: Array<(value: Record<string, any>) => void> = [
    (value) => {
      value.criticEvidence.controlRecovery = null;
    },
    (value) => {
      value.criticEvidence.controlRecovery = {};
    },
    (value) => {
      value.criticEvidence.controlRecovery.extra = secret;
    },
    (value) => {
      value.criticEvidence.controlRecovery.limit = CONTROL_RECOVERY_LIMIT - 1;
    },
    (value) => {
      value.criticEvidence.controlRecovery.omittedAttempts = -1;
    },
    (value) => {
      value.criticEvidence.controlRecovery.omittedAttempts = 1.5;
    },
    (value) => {
      value.criticEvidence.controlRecovery.attempts = {};
    },
    (value) => {
      value.criticEvidence.controlRecovery.attempts = Array.from(
        { length: CONTROL_RECOVERY_LIMIT + 1 },
        (_, index) => ({
          ...recoveredControlAttempts[0],
          order: index + 1,
        }),
      );
    },
    (value) => {
      value.criticEvidence.controlRecovery.attempts[0].extra = secret;
    },
    (value) => {
      value.criticEvidence.controlRecovery.attempts[0].order = 0;
    },
    (value) => {
      value.criticEvidence.controlRecovery.attempts[1].order = value.criticEvidence.controlRecovery.attempts[0].order;
    },
    (value) => {
      value.criticEvidence.controlRecovery.attempts[0].order = 4;
    },
    (value) => {
      value.criticEvidence.controlRecovery.attempts[0].order = 1.5;
    },
    (value) => {
      value.criticEvidence.controlRecovery.attempts[0].phase = secret;
    },
    (value) => {
      value.criticEvidence.controlRecovery.attempts[0].action = secret;
    },
    (value) => {
      value.criticEvidence.controlRecovery.attempts[0].proof = secret;
    },
    (value) => {
      value.criticEvidence.controlRecovery.attempts[0].missingAxes = ["A7"];
    },
    (value) => {
      value.criticEvidence.controlRecovery.attempts[0].missingAxes = ["A5", "A5"];
    },
    (value) => {
      value.criticEvidence.controlRecovery.attempts[0].missingAxes = ["A2", "A1"];
    },
    (value) => {
      value.criticEvidence.controlRecovery.attempts[0].missingAxes = "A5";
    },
    (value) => {
      value.criticEvidence.controlRecovery.attempts[0].watchdog = secret;
    },
    (value) => {
      value.criticEvidence.controlRecovery.replacement = null;
    },
    (value) => {
      value.criticEvidence.controlRecovery.replacement.extra = 1;
    },
    (value) => {
      value.criticEvidence.controlRecovery.replacement.scheduled = -1;
    },
    (value) => {
      value.criticEvidence.controlRecovery.replacement.axes = ["A7"];
    },
    (value) => {
      value.criticEvidence.controlRecovery.replacement.axes = ["A6", "A6"];
    },
    (value) => {
      value.criticEvidence.controlRecovery.replacement.axes = ["A2", "A1"];
    },
    (value) => {
      value.criticEvidence.controlRecovery.replacement = { scheduled: 0, axes: ["A5"] };
    },
    (value) => {
      value.criticEvidence.controlRecovery.replacement = { scheduled: 1, axes: [] };
    },
    (value) => {
      value.criticEvidence.controlRecovery.outcome = secret;
    },
    (value) => {
      value.criticEvidence.controlRecovery.outcome = null;
    },
  ];
  for (const mutate of mutations) {
    const value = JSON.parse(JSON.stringify(base)) as Record<string, any>;
    mutate(value);
    expect(() => parseReviewExecutionDiagnostics(value)).toThrow("Invalid review execution diagnostics");
  }
});

test("records watchdog cancellations by reason and still parses artifacts written before the field existed", () => {
  const { observer } = fixture();
  expect(observer.snapshot().criticWatchdog).toEqual({ stall: 0, runtime: 0 });
  observer.setCriticWatchdog({ stall: 1, runtime: 2 });
  const snapshot = observer.snapshot();
  expect(parseReviewExecutionDiagnostics(JSON.parse(JSON.stringify(snapshot))).criticWatchdog).toEqual({
    stall: 1,
    runtime: 2,
  });
  // A 0.2.2 file has no such field.
  const legacy = JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
  delete legacy.criticWatchdog;
  expect(parseReviewExecutionDiagnostics(legacy).criticWatchdog).toBeUndefined();
  for (const criticWatchdog of [
    undefined,
    null,
    {},
    { stall: 1 },
    { stall: 1, runtime: 0, idle: 0 },
    { stall: -1, runtime: 0 },
    { stall: "1", runtime: 0 },
    { stall: 1.5, runtime: 0 },
  ])
    expect(() => parseReviewExecutionDiagnostics({ ...snapshot, criticWatchdog })).toThrow(
      "Invalid review execution diagnostics",
    );
});

test("records optional review preview outcomes and still parses artifacts written before the field existed", () => {
  const { observer } = fixture();
  const base = JSON.parse(JSON.stringify(observer.snapshot())) as Record<string, unknown>;
  delete base.preview;
  for (const preview of [
    { attempted: false, rejected: false, conflictReturned: false },
    { attempted: true, rejected: false, conflictReturned: false },
    { attempted: true, rejected: true, conflictReturned: false },
    { attempted: true, rejected: false, conflictReturned: true },
  ])
    expect(parseReviewExecutionDiagnostics({ ...base, preview }).preview).toEqual(preview);
  const legacy = parseReviewExecutionDiagnostics(base);
  expect(Object.hasOwn(legacy, "preview")).toBe(false);
  expect(legacy.preview).toBeUndefined();
  for (const preview of [
    undefined,
    null,
    [],
    {},
    { attempted: true, rejected: false },
    { attempted: true, conflictReturned: true },
    { rejected: false, conflictReturned: true },
    { attempted: true, rejected: false, conflictReturned: true, extra: true },
    { attempted: true, rejected: false, conflictReturned: true, [secret]: true },
    { attempted: "true", rejected: false, conflictReturned: false },
    { attempted: true, rejected: 1, conflictReturned: false },
    { attempted: true, rejected: null, conflictReturned: false },
    { attempted: true, rejected: false, conflictReturned: "false" },
    { attempted: false, rejected: true, conflictReturned: false },
    { attempted: false, rejected: false, conflictReturned: true },
    { attempted: false, rejected: true, conflictReturned: true },
  ])
    expect(() => parseReviewExecutionDiagnostics({ ...base, preview })).toThrow("Invalid review execution diagnostics");
});

test("preview observations only change memory and are persisted by the next existing checkpoint", () => {
  const { observer, advance, saved, writes } = fixture();
  observer.checkpoint(true);
  expect(writes()).toBe(1);
  advance(1_000);
  observer.observePreview("attempted");
  expect(writes()).toBe(1);
  expect(saved().preview).toBeUndefined();
  expect(observer.snapshot().preview).toEqual({ attempted: true, rejected: false, conflictReturned: false });
  observer.checkpoint();
  expect(writes()).toBe(2);
  expect(parseReviewExecutionDiagnostics(saved()).preview).toEqual({
    attempted: true,
    rejected: false,
    conflictReturned: false,
  });
});

test("records optional fixed equivalence counters and still parses artifacts written before the field existed", () => {
  expect(proposedDiagnosticsExport<readonly string[]>("REVIEW_EQUIVALENCE_COUNTERS")).toEqual(EQUIVALENCE_COUNTERS);
  const parseEquivalence = proposedDiagnosticsExport<(value: unknown) => unknown>("parseReviewEquivalenceDiagnostics");
  const { observer, advance, saved, writes } = fixture();
  const initial = observer.snapshot();
  expect(Object.hasOwn(initial, "equivalence")).toBe(false);
  expect(equivalenceOf(initial)).toBeUndefined();
  expect(equivalenceOf(parseReviewExecutionDiagnostics(initial))).toBeUndefined();

  observeEquivalence(observer, secret);
  expect(Object.hasOwn(observer.snapshot(), "equivalence")).toBe(false);

  observer.checkpoint(true);
  expect(writes()).toBe(1);
  advance(1_000);
  observeEquivalence(observer, "requested");
  expect(writes()).toBe(1);
  expect(equivalenceOf(saved())).toBeUndefined();
  const expected = equivalenceCounts({ requested: 1 });
  expect(equivalenceOf(observer.snapshot())).toEqual(expected);
  observeEquivalence(observer, "cutoff");
  expect(equivalenceOf(observer.snapshot())).toEqual(equivalenceCounts({ requested: 1, cutoff: 1 }));
  const raw = "raw-equivalence-observation-secret-494";
  observeEquivalence(observer, raw);
  observeEquivalence(observer, `../${raw}`);
  const snapshot = observer.snapshot();
  expect(equivalenceOf(snapshot)).toEqual(equivalenceCounts({ requested: 1, cutoff: 1 }));
  expect(JSON.stringify(snapshot)).not.toContain(raw);
  observer.checkpoint();
  expect(writes()).toBe(2);
  expect(equivalenceOf(parseReviewExecutionDiagnostics(saved()))).toEqual(
    equivalenceCounts({ requested: 1, cutoff: 1 }),
  );

  const base = JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
  const counted = Object.fromEntries(EQUIVALENCE_COUNTERS.map((key, index) => [key, index + 1])) as Record<
    EquivalenceCounter,
    number
  >;
  expect(equivalenceOf(parseReviewExecutionDiagnostics({ ...base, equivalence: counted }))).toEqual(counted);
  expect(parseEquivalence(equivalenceCounts())).toEqual(equivalenceCounts());
  expect(equivalenceOf(parseReviewExecutionDiagnostics({ ...base, equivalence: equivalenceCounts() }))).toEqual(
    equivalenceCounts(),
  );
  const maximal = equivalenceCounts({ requested: Number.MAX_SAFE_INTEGER });
  expect(equivalenceOf(parseReviewExecutionDiagnostics({ ...base, equivalence: maximal }))).toEqual(maximal);

  const rejectEquivalence = (equivalence: unknown) =>
    expect(() => parseEquivalence(equivalence)).toThrow("Invalid review equivalence diagnostics");
  for (const equivalence of [undefined, null, [], {}, secret, 1, true]) rejectEquivalence(equivalence);
  rejectEquivalence({ ...counted, extra: 0 });
  rejectEquivalence({ ...counted, [secret]: 0 });
  for (const key of EQUIVALENCE_COUNTERS) {
    const missing = { ...counted } as Record<string, unknown>;
    delete missing[key];
    rejectEquivalence(missing);
    for (const value of [
      -1,
      1.5,
      "1",
      null,
      [],
      secret,
      Number.MAX_SAFE_INTEGER + 1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ])
      rejectEquivalence({ ...counted, [key]: value });
  }
  const rejectRoot = (equivalence: unknown) =>
    expect(() => parseReviewExecutionDiagnostics({ ...base, equivalence })).toThrow(
      "Invalid review execution diagnostics",
    );
  for (const equivalence of [undefined, null, [], {}, secret, 1, true]) rejectRoot(equivalence);
  const missingRequested = { ...counted } as Record<string, unknown>;
  delete missingRequested.requested;
  rejectRoot(missingRequested);
  rejectRoot({ ...counted, requested: -1 });
  rejectRoot({ ...counted, requested: 1.5 });
  rejectRoot({ ...counted, requested: "1" });
  rejectRoot({ ...counted, requested: Number.MAX_SAFE_INTEGER + 1 });
  rejectRoot({ ...counted, requested: secret });
  rejectRoot({ ...counted, extra: 0 });
  rejectRoot({ ...counted, [secret]: 0 });
});

test("adds equivalence to the fixed steering reasons and parses it as a bounded count", () => {
  const reasons = proposedSteeringReasons();
  expect(reasons).toContain("equivalence");
  const empty = emptySteeringSummary();
  const emptyByReason = empty.byReason as unknown as Record<string, number>;
  expect(emptyByReason.equivalence).toBe(0);
  expect(Object.keys(emptyByReason).sort()).toEqual([...reasons].sort());

  const { observer } = fixture();
  const summary = emptySteeringSummary();
  const byReason = summary.byReason as unknown as Record<string, number>;
  byReason.equivalence = 1;
  summary.turns = 1;
  (summary as unknown as { unresolved: string | null }).unresolved = "equivalence";
  observer.setSteering(summary);
  const snapshot = observer.snapshot();
  expect((snapshot.steering!.byReason as unknown as Record<string, number>).equivalence).toBe(1);
  expect(parseReviewExecutionDiagnostics(JSON.parse(JSON.stringify(snapshot))).steering).toEqual(snapshot.steering);

  const missing = JSON.parse(JSON.stringify(snapshot)) as Record<string, any>;
  delete missing.steering.byReason.equivalence;
  expect(() => parseReviewExecutionDiagnostics(missing)).toThrow("Invalid review execution diagnostics");
  const steering = snapshot.steering!;
  const byReasonMap = steering.byReason as unknown as Record<string, number>;
  for (const invalid of [
    { ...steering, byReason: { ...byReasonMap, equivalence: 1, other: 0 } },
    { ...steering, byReason: { ...byReasonMap, equivalence: 2 } },
    { ...steering, unresolved: "equivalence-raw" },
    { ...steering, byReason: { ...byReasonMap, equivalence: -1 } },
    { ...steering, byReason: { ...byReasonMap, equivalence: secret } },
  ])
    expect(() => parseReviewExecutionDiagnostics({ ...snapshot, steering: invalid })).toThrow(
      "Invalid review execution diagnostics",
    );
});

test("records steering counts and still parses artifacts written before the field existed", () => {
  const { observer } = fixture();
  expect(observer.snapshot().steering).toEqual(emptySteeringSummary());
  const summary = emptySteeringSummary();
  summary.turns = 2;
  summary.byReason.critic_replacement = 1;
  summary.byReason.evidence = 1;
  summary.unresolved = "evidence";
  observer.setSteering(summary);
  // The observer keeps its own copy.
  summary.turns = 3;
  const snapshot = observer.snapshot();
  expect(snapshot.steering).toEqual({ ...summary, turns: 2 });
  expect(parseReviewExecutionDiagnostics(JSON.parse(JSON.stringify(snapshot))).steering).toEqual(snapshot.steering!);
  const legacy = JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
  delete legacy.steering;
  expect(parseReviewExecutionDiagnostics(legacy).steering).toBeUndefined();
  for (const steering of [
    { ...snapshot.steering!, turns: 1 },
    { ...snapshot.steering!, turns: REVIEW_STEERING_TURN_LIMIT + 1 },
    { ...snapshot.steering!, unresolved: "model text" },
    { ...snapshot.steering!, byReason: { ...snapshot.steering!.byReason, other: 0 } },
    { turns: 0, byReason: emptySteeringSummary().byReason },
  ])
    expect(() => parseReviewExecutionDiagnostics({ ...snapshot, steering })).toThrow(
      "Invalid review execution diagnostics",
    );
});

// #268 first qualification layer: a bounded `progress` diagnostic derived from
// the real SDK observer callbacks. It keeps closed phases, stable child digests,
// sequences and coarse retry kinds, never raw events, identifiers or arguments.
function criticProgress(id: string, fields: Record<string, unknown> = {}) {
  return {
    index: 0,
    agent: "critic",
    agentSource: "bundled",
    task: secret,
    assignment: secret,
    progress: {
      index: 0,
      id,
      agent: "critic",
      agentSource: "bundled",
      status: "running",
      task: secret,
      recentTools: [],
      recentOutput: [],
      toolCount: 1,
      tokens: 1,
      cost: 0,
      durationMs: 0,
      ...fields,
    },
  };
}

test("progress diagnostics follow existing callbacks, count required-axis milestones once and leave generation unknown", () => {
  const { observer, advance, saved, writes } = fixture();
  observer.setSessionId(sessionId);
  expect(parseReviewExecutionDiagnostics(observer.snapshot()).progress).toEqual({
    version: 1,
    producerSeq: 0,
    milestoneSeq: 0,
    phase: "unknown",
    phaseStartedAtMs: 0,
    lastMilestoneAtMs: null,
    requiredAxesCompleted: 0,
    childLimit: 16,
    omittedChildren: 0,
    children: [],
  });
  observer.stage("prompt");
  observer.observeSession({
    type: "tool_execution_start",
    toolCallId: secret,
    toolName: "subagent",
    args: { action: "await", ids: [secret], timeout_ms: 1_000 },
    intent: secret,
  } satisfies AgentSessionEvent);
  let progress = parseReviewExecutionDiagnostics(observer.snapshot()).progress!;
  expect(progress.phase).toBe("awaiting_children");
  const childId = "0-Session123.0-A1";
  observer.observeLifecycle({ id: childId, agent: "critic", status: "started", index: 0, description: secret });
  advance(100);
  observer.observeProgress(criticProgress(childId, { currentTool: "read", currentToolArgs: secret }));
  progress = parseReviewExecutionDiagnostics(observer.snapshot()).progress!;
  expect(progress.children).toEqual([
    {
      idDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      role: "critic",
      axis: "A1",
      generation: null,
      phase: "tool_running",
      status: "running",
      retryKind: null,
      firstObservedAtMs: 0,
      lastObservedAtMs: 100,
      terminalAtMs: null,
    },
  ]);
  const digest = progress.children[0]!.idDigest;
  // Raw child events carry no job generation and must not be joined by index,
  // role or task text; only identified lifecycle/progress snapshots move state.
  observer.observeChildEvent({
    id: childId,
    index: 0,
    agent: "critic",
    task: secret,
    assignment: secret,
    event: { type: "tool_execution_start", toolName: "bash", args: { command: secret } },
  });
  advance(100);
  observer.observeProgress(criticProgress(childId, { currentTool: "read", currentToolArgs: secret }));
  progress = parseReviewExecutionDiagnostics(observer.snapshot()).progress!;
  expect(progress.children).toHaveLength(1);
  expect(progress.children[0]!.idDigest).toBe(digest);
  expect(progress.children[0]!.phase).toBe("tool_running");
  expect(progress.milestoneSeq).toBe(0);
  advance(100);
  observer.observeProgress(
    criticProgress(childId, {
      retryState: {
        attempt: 1,
        maxAttempts: 2,
        kind: "provider_error",
        delayMs: 1_000,
        errorMessage: secret,
        startedAtMs: 0,
      },
    }),
  );
  progress = parseReviewExecutionDiagnostics(observer.snapshot()).progress!;
  expect(progress.children[0]).toMatchObject({
    phase: "retry_backoff",
    retryKind: "upstream_error",
    status: "running",
    terminalAtMs: null,
  });
  expect(progress.milestoneSeq).toBe(0);
  advance(100);
  observer.observeProgress(
    criticProgress(childId, {
      status: "completed",
      extractedToolData: { yield: [{ status: "success", data: { findings: [], coverage: { A1: secret } } }] },
    }),
  );
  progress = parseReviewExecutionDiagnostics(observer.snapshot()).progress!;
  // The gate needs both the accepted progress and the lifecycle completion.
  expect(progress.requiredAxesCompleted).toBe(0);
  expect(progress.milestoneSeq).toBe(0);
  advance(100);
  observer.observeLifecycle({ id: childId, agent: "critic", status: "completed", index: 0 });
  progress = parseReviewExecutionDiagnostics(observer.snapshot()).progress!;
  expect(progress.requiredAxesCompleted).toBe(1);
  expect(progress.milestoneSeq).toBe(1);
  expect(progress.lastMilestoneAtMs).toBe(500);
  expect(progress.children[0]).toMatchObject({ status: "completed", phase: "terminal" });
  expect(progress.children[0]!.terminalAtMs).not.toBeNull();
  // Late duplicate progress and raw traffic do not advance the milestone again.
  advance(100);
  observer.observeProgress(
    criticProgress(childId, {
      status: "completed",
      extractedToolData: { yield: [{ status: "success", data: { findings: [], coverage: { A1: secret } } }] },
    }),
  );
  observer.observeChildEvent({ id: childId, index: 0, agent: "critic", event: { type: "message_update" } });
  progress = parseReviewExecutionDiagnostics(observer.snapshot()).progress!;
  expect(progress.requiredAxesCompleted).toBe(1);
  expect(progress.milestoneSeq).toBe(1);
  observer.finish("completed", true);
  const snapshot = parseReviewExecutionDiagnostics(saved());
  expect(snapshot.progress!.phase).toBe("terminal");
  expect(snapshot.progress!.producerSeq).toBe(writes());
  expect(snapshot.progress!.children[0]).toMatchObject({
    idDigest: digest,
    status: "completed",
    phase: "terminal",
    generation: null,
  });
  const serialized = JSON.stringify(snapshot.progress);
  expect(serialized).not.toContain(secret);
  expect(serialized).not.toContain("currentTool");
  expect(serialized).not.toContain("retryState");
  expect(serialized).not.toContain("errorMessage");
});

test("progress diagnostics bound child state and reject malformed shapes while parsing older artifacts", () => {
  const { observer, advance } = fixture();
  for (let i = 0; i < 20; i += 1)
    observer.observeLifecycle({
      id: `0-Session123.${i}-A${(i % 6) + 1}`,
      agent: "critic",
      status: "started",
      index: i,
    });
  advance(50);
  const snapshot = parseReviewExecutionDiagnostics(observer.snapshot());
  expect(snapshot.progress!.childLimit).toBe(16);
  expect(snapshot.progress!.children).toHaveLength(16);
  expect(snapshot.progress!.omittedChildren).toBe(4);
  const legacy = JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
  delete legacy.progress;
  expect(parseReviewExecutionDiagnostics(legacy).progress).toBeUndefined();
  const numericGeneration = observer.snapshot();
  numericGeneration.progress!.children[0]!.generation = 7;
  expect(parseReviewExecutionDiagnostics(numericGeneration).progress!.children[0]!.generation).toBe(7);
  const mutations: Array<(value: Record<string, any>) => void> = [
    (value) => {
      value.progress = null;
    },
    (value) => {
      value.progress.version = 2;
    },
    (value) => {
      value.progress.phase = secret;
    },
    (value) => {
      value.progress.producerSeq = -1;
    },
    (value) => {
      value.progress.milestoneSeq = -1;
    },
    (value) => {
      value.progress.phaseStartedAtMs = value.elapsedMs + 1;
    },
    (value) => {
      value.progress.lastMilestoneAtMs = 0;
    },
    (value) => {
      value.progress.requiredAxesCompleted = 6;
    },
    (value) => {
      value.progress.childLimit = 15;
    },
    (value) => {
      value.progress.omittedChildren = -1;
    },
    (value) => {
      value.progress.children = Array(17).fill(value.progress.children[0]);
    },
    (value) => {
      value.progress.children[0].idDigest = secret;
    },
    (value) => {
      value.progress.children[0].role = "coordinator";
    },
    (value) => {
      value.progress.children[0].axis = secret;
    },
    (value) => {
      value.progress.children[0].generation = -1;
    },
    (value) => {
      value.progress.children[0].phase = secret;
    },
    (value) => {
      value.progress.children[0].status = secret;
    },
    (value) => {
      value.progress.children[0].retryKind = secret;
    },
    (value) => {
      value.progress.children[0].retryKind = "upstream_error";
    },
    (value) => {
      value.progress.children[0].firstObservedAtMs = value.elapsedMs + 1;
    },
    (value) => {
      value.progress.children[0].lastObservedAtMs = value.elapsedMs + 1;
    },
    (value) => {
      value.progress.children[0].terminalAtMs = 0;
    },
    (value) => {
      value.progress.children[1] = value.progress.children[0];
    },
    (value) => {
      value.progress.extra = secret;
    },
  ];
  for (const mutate of mutations) {
    const value = observer.snapshot() as unknown as Record<string, any>;
    mutate(value);
    expect(() => parseReviewExecutionDiagnostics(value)).toThrow("Invalid review execution diagnostics");
  }
});

test("#442: diagnostic progress counts A6 progress, completion and retries as the sixth required axis", () => {
  const { observer, advance } = fixture();
  observer.setSessionId(sessionId);
  observer.stage("prompt");
  const axes = ["A1", "A2", "A3", "A4", "A5", "A6"] as const;
  const childId = (index: number, axis: string) => `namespace.${index}-${axis}`;
  const accepted = (axis: string) => ({
    status: "success",
    data: { findings: [], coverage: { [axis]: secret } },
  });
  for (const [index, axis] of axes.slice(0, 5).entries()) {
    const id = childId(index, axis);
    observer.observeLifecycle({ id, agent: "critic", status: "started", index });
    advance(10);
    observer.observeProgress(
      criticProgress(id, { status: "completed", extractedToolData: { yield: [accepted(axis)] } }),
    );
    advance(10);
    observer.observeLifecycle({ id, agent: "critic", status: "completed", index });
  }
  observer.observeSession({
    type: "message_start",
    message: { role: "assistant", content: [], timestamp: 0 },
  } as unknown as AgentSessionEvent);
  let progress = parseReviewExecutionDiagnostics(observer.snapshot()).progress!;
  expect(progress.requiredAxesCompleted).toBe(5);
  expect(progress.phase).toBe("model_wait_or_stream");
  expect(progress.milestoneSeq).toBe(5);

  const a6 = childId(5, "A6");
  observer.observeLifecycle({ id: a6, agent: "critic", status: "started", index: 5 });
  advance(10);
  observer.observeProgress(
    criticProgress(a6, {
      currentTool: "read",
      retryState: {
        attempt: 1,
        maxAttempts: 2,
        kind: "provider_error",
        delayMs: 1_000,
        errorMessage: secret,
        startedAtMs: 0,
      },
    }),
  );
  progress = parseReviewExecutionDiagnostics(observer.snapshot()).progress!;
  expect(progress.children.find((child) => child.axis === "A6")).toMatchObject({
    role: "critic",
    axis: "A6",
    phase: "retry_backoff",
    retryKind: "upstream_error",
    status: "running",
  });
  expect(progress.requiredAxesCompleted).toBe(5);
  expect(progress.milestoneSeq).toBe(5);
  const critic = observer.snapshot().aggregates.find((aggregate) => aggregate.role === "critic")!;
  expect(critic).toMatchObject({ stage: "retry_wait", status: "running" });

  advance(10);
  observer.observeProgress(criticProgress(a6, { status: "completed", extractedToolData: { yield: [accepted("A6")] } }));
  advance(10);
  observer.observeLifecycle({ id: a6, agent: "critic", status: "completed", index: 5 });
  // A repeated terminal snapshot must not count the sixth axis twice.
  advance(10);
  observer.observeProgress(criticProgress(a6, { status: "completed", extractedToolData: { yield: [accepted("A6")] } }));
  progress = parseReviewExecutionDiagnostics(observer.snapshot()).progress!;
  expect(progress.requiredAxesCompleted).toBe(6);
  expect(progress.milestoneSeq).toBe(6);
  expect(progress.children.find((child) => child.axis === "A6")).toMatchObject({
    role: "critic",
    axis: "A6",
    status: "completed",
    phase: "terminal",
    retryKind: null,
  });
  expect(observer.snapshot().aggregates.find((aggregate) => aggregate.role === "critic")).toMatchObject({
    stage: "terminal",
    status: "completed",
    lifecycle: { started: 6, completed: 6, failed: 0, aborted: 0, paused: 0 },
  });

  observer.observeSession({
    type: "message_start",
    message: { role: "assistant", content: [], timestamp: 0 },
  } as unknown as AgentSessionEvent);
  progress = parseReviewExecutionDiagnostics(observer.snapshot()).progress!;
  expect(progress.requiredAxesCompleted).toBe(6);
  expect(progress.phase).toBe("validating_or_finalizing");
  expect(progress.milestoneSeq).toBe(7);

  const snapshot = JSON.parse(JSON.stringify(observer.snapshot())) as Record<string, any>;
  expect(() => parseReviewExecutionDiagnostics(snapshot)).not.toThrow();
  snapshot.progress.requiredAxesCompleted = 7;
  expect(() => parseReviewExecutionDiagnostics(snapshot)).toThrow("Invalid review execution diagnostics");
  const unknownAxis = JSON.parse(JSON.stringify(observer.snapshot())) as Record<string, any>;
  for (const child of unknownAxis.progress.children as Array<Record<string, unknown>>)
    if (child.axis === "A6") child.axis = "A7";
  expect(() => parseReviewExecutionDiagnostics(unknownAxis)).toThrow("Invalid review execution diagnostics");
});

function adjudicationDiagnostic(overrides: Record<string, unknown> = {}) {
  return {
    overflow: false,
    exact: true,
    logical: false,
    multiKey: false,
    sameTitle: false,
    missing: 0,
    restoration: null,
    ...overrides,
  };
}

const detailMultiReceipt = { ...adjudicationDiagnostic(), exact: false, multiKey: true };
const detailUnappliedReceipt = {
  ...adjudicationDiagnostic(),
  exact: false,
  restoration: "unapplied" as const,
};
const detailCases = [
  { receipt: detailMultiReceipt, detail: { titleOnly: true, citationOnly: true, mixed: true } },
  {
    receipt: detailUnappliedReceipt,
    detail: { site: true, axes: true, disposition: true, blocked: true, ambiguous: true, unmatched: true },
  },
] as const;

test("#461 detail: observer detaches, updates and clears detail independently of the receipt", () => {
  const { observer } = fixture();
  for (const { receipt, detail } of detailCases) {
    const input = { ...detail };
    observer.setAdjudication(receipt, input);
    Object.assign(input, Object.fromEntries(Object.keys(input).map((key) => [key, false])));
    const snapshot = observer.snapshot();
    expect(snapshot.adjudication).toEqual(receipt);
    expect(snapshot.adjudicationDetail).toEqual(detail);
    const parsed = parseReviewExecutionDiagnostics(snapshot);
    expect(parsed.adjudicationDetail).toEqual(detail);
    expect(parsed.adjudicationDetail).not.toBe(snapshot.adjudicationDetail);
    expect(observer.snapshot().adjudicationDetail).not.toBe(snapshot.adjudicationDetail);
    for (const field of Object.keys(detail)) {
      const single = Object.assign({ ...input }, { [field]: true });
      observer.setAdjudication(receipt, single);
      expect(observer.snapshot().adjudicationDetail).toEqual(single);
      expect(parseReviewExecutionDiagnostics(observer.snapshot()).adjudicationDetail).toEqual(single);
    }
    observer.setAdjudication(receipt);
    const legacy = observer.snapshot();
    expect(Object.hasOwn(legacy, "adjudicationDetail")).toBe(false);
    expect(parseReviewExecutionDiagnostics(legacy).adjudication).toEqual(receipt);
    expect(snapshot.adjudicationDetail).toEqual(detail);
  }
});

test("#461 detail: strict diagnostics reject unpaired, mismatched, empty and non-boolean detail", () => {
  const base = fixture().observer.snapshot();
  const reject = (value: unknown) =>
    expect(() => parseReviewExecutionDiagnostics(value)).toThrow("Invalid review execution diagnostics");
  for (const { receipt, detail } of detailCases) {
    reject({ ...base, adjudicationDetail: detail });
    for (const adjudication of [
      adjudicationDiagnostic(),
      receipt === detailMultiReceipt ? detailUnappliedReceipt : detailMultiReceipt,
      ...["blocked", "check", "baseline"].map((restoration) => ({ ...detailUnappliedReceipt, restoration })),
    ])
      reject({ ...base, adjudication, adjudicationDetail: detail });
    const invalid = (adjudicationDetail: unknown) => reject({ ...base, adjudication: receipt, adjudicationDetail });
    for (const value of [undefined, null, [], {}, secret, 1, false]) invalid(value);
    for (const key of ["title", "citation", "key", "hash", secret]) invalid({ ...detail, [key]: true });
    invalid({ ...detail, title: secret, key: secret, hash: "a".repeat(64) });
    invalid(Object.fromEntries(Object.keys(detail).map((field) => [field, false])));
    for (const field of Object.keys(detail)) {
      const incomplete: Record<string, unknown> = { ...detail };
      delete incomplete[field];
      invalid(incomplete);
      for (const value of [1, "true", secret, null, undefined]) invalid({ ...detail, [field]: value });
    }
  }
});

test("#461 receipt: snapshot records the adjudication receipt and parses older artifacts without it", () => {
  const { observer } = fixture();
  expect(observer.snapshot().adjudication).toBeUndefined();
  const receipt = {
    overflow: false,
    exact: true,
    logical: false,
    multiKey: false,
    sameTitle: false,
    missing: 0,
    restoration: null,
  };
  observer.setAdjudication(receipt);
  receipt.exact = false;
  const snapshot = observer.snapshot();
  expect(snapshot.adjudication).toEqual(adjudicationDiagnostic());
  expect(parseReviewExecutionDiagnostics(JSON.parse(JSON.stringify(snapshot))).adjudication).toEqual(
    snapshot.adjudication,
  );
  const legacy = JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
  delete legacy.adjudication;
  expect(parseReviewExecutionDiagnostics(legacy).adjudication).toBeUndefined();
});

test("#461 receipt: strict parser enforces adjudication fields, enums, extra keys and missing bounds", () => {
  const { observer } = fixture();
  observer.finish("completed", true);
  const restorationReceipt = {
    overflow: false,
    exact: false,
    logical: false,
    multiKey: false,
    sameTitle: false,
    missing: 0,
    restoration: "blocked" as const,
  };
  observer.setAdjudication(restorationReceipt);
  const base = JSON.parse(JSON.stringify(observer.snapshot())) as Record<string, any>;
  expect(parseReviewExecutionDiagnostics(base).adjudication).toEqual(restorationReceipt);
  for (const restoration of ["blocked", "unapplied", "check", "baseline"] as const)
    expect(
      parseReviewExecutionDiagnostics({ ...base, adjudication: { ...restorationReceipt, restoration } }).adjudication
        ?.restoration,
    ).toBe(restoration);
  expect(
    parseReviewExecutionDiagnostics({
      ...base,
      adjudication: { ...restorationReceipt, exact: true, restoration: null },
    }).adjudication?.restoration,
  ).toBeNull();

  const missingReceipt = adjudicationDiagnostic({ exact: false, missing: 512 });
  expect(parseReviewExecutionDiagnostics({ ...base, adjudication: missingReceipt }).adjudication?.missing).toBe(512);
  expect(parseReviewExecutionDiagnostics({ ...base, adjudication: restorationReceipt }).adjudication?.missing).toBe(0);

  const reject = (adjudication: unknown) =>
    expect(() => parseReviewExecutionDiagnostics({ ...base, adjudication })).toThrow(
      "Invalid review execution diagnostics",
    );
  for (const adjudication of [undefined, null, [], {}, secret]) reject(adjudication);
  for (const field of ["overflow", "exact", "logical", "multiKey", "sameTitle", "missing", "restoration"]) {
    const missingField = { ...restorationReceipt } as Record<string, unknown>;
    delete missingField[field];
    reject(missingField);
  }
  reject({ ...restorationReceipt, extra: true });
  reject({ ...restorationReceipt, restoration: "overflows" });
  reject({ ...restorationReceipt, restoration: secret });
  reject({ ...missingReceipt, missing: 513 });
  reject({ ...missingReceipt, missing: -1 });
  reject({ ...missingReceipt, missing: 1.5 });
  reject({ ...missingReceipt, missing: "512" });
  for (const field of ["overflow", "exact", "logical", "multiKey", "sameTitle"])
    reject({ ...restorationReceipt, [field]: 1 });
});
