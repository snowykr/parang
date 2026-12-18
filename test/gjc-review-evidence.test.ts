import { expect, test } from "bun:test";
import { inspect } from "node:util";
import { isNonDispatchedToolEvent, markNonDispatchedToolEvent } from "@gajae-code/agent-core/tool-dispatch-identity";
import type { AgentSessionEvent } from "@gajae-code/coding-agent/session/agent-session";
import { finalizeSubprocessOutput, SUBAGENT_WARNING_PLACEHOLDER_YIELD } from "@gajae-code/coding-agent/task/executor";
import {
  emptyReviewControlRecovery,
  placeholderYield,
  REVIEW_CRITIC_EVIDENCE_ERROR,
  REVIEW_CRITIC_FAILURE_CAUSES,
  REVIEW_PROVIDER_FAILURE_CLASSES,
  ReviewCriticEvidence,
  type ReviewCriticFailureCause,
  type ReviewCriticFailures,
} from "../src/runtime/gjc-review-evidence.js";

const axes = ["A1", "A2", "A3", "A4", "A5"];
/** The fixed failure counters, all zero except `byCause`/`byFailureClass` entries given. */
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
const secret = "PRIVATE_ASSIGNMENT_RESULT_AND_MESSAGE_SENTINEL";
function fixture() {
  let statuses: Array<"completed" | "running" | "queued" | "paused" | "failed" | "cancelled"> = [];
  const gate = new ReviewCriticEvidence(() => statuses);
  const event = (value: unknown) => gate.observeSession(value as AgentSessionEvent);
  const id = (axis: string) => `0-Session123.${axes.indexOf(axis) + 7}-${axis}`;
  const dispatch = (
    tasks: unknown[] = axes.map((axis) => ({ id: axis, inheritContext: "none", assignment: secret })),
    agent = "critic",
  ) => event({ type: "tool_execution_start", toolName: "task", toolCallId: "initial", args: { agent, tasks } });
  const lifecycle = (axis: string, status: string, actualId = id(axis), agent = "critic") =>
    gate.observeLifecycle({ id: actualId, index: 0, agent, agentSource: "project", status, description: secret });
  const progress = (
    axis: string,
    status = "completed",
    yielded: unknown = [{ status: "success", data: { evidence: secret } }],
    actualId = id(axis),
    agent = "critic",
  ) =>
    gate.observeProgress({
      agent,
      assignment: secret,
      progress: { id: actualId, agent, status, extractedToolData: { yield: yielded } },
    });
  const candidate = (stopReason = "stop", tool = false) =>
    event({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason,
        content: [
          { type: "text", text: secret },
          ...(tool ? [{ type: "toolCall", id: "call", name: "read", arguments: {} }] : []),
        ],
      },
    });
  const complete = () => {
    dispatch();
    for (const axis of axes) {
      lifecycle(axis, "started");
      progress(axis);
      lifecycle(axis, "completed");
    }
    statuses = axes.map(() => "completed");
  };
  return {
    gate,
    event,
    id,
    dispatch,
    lifecycle,
    progress,
    candidate,
    complete,
    statuses: (value: typeof statuses) => {
      statuses = value;
    },
  };
}

test("coordinator-only terminal analysis cannot satisfy mandatory evidence", () => {
  const f = fixture();
  f.candidate();
  expect(() => f.gate.assertAccepted()).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
});

test("five distinct yielded critic submissions qualify despite queued starts, namespace prefixes and repeated index zero", () => {
  const f = fixture();
  f.complete();
  f.candidate();
  expect(() => f.gate.assertAccepted()).not.toThrow();
  expect(inspect(f.gate, { depth: null })).not.toContain(secret);
});

test.each(["missing", "duplicate", "extra", "fork", "implicit"])("rejects %s initial assignments", (mode) => {
  const f = fixture();
  const tasks = axes.map((axis) => ({ id: axis, inheritContext: "none" as string | undefined }));
  if (mode === "missing") tasks.pop();
  if (mode === "duplicate") tasks[4]!.id = "A1";
  if (mode === "extra") tasks.push({ id: "A6", inheritContext: "none" });
  if (mode === "fork") tasks[0]!.inheritContext = "full";
  if (mode === "implicit") tasks[0]!.inheritContext = undefined;
  expect(() => f.dispatch(tasks)).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
});

test("wrong-role initial dispatch is rejected", () => {
  const f = fixture();
  expect(() => f.dispatch(undefined, "architect")).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
});

test("unbound completion and duplicate identities cannot substitute for required critics", () => {
  const unbound = fixture();
  expect(() => unbound.lifecycle("A1", "completed")).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
  const duplicate = fixture();
  duplicate.dispatch();
  duplicate.lifecycle("A1", "started");
  expect(() => duplicate.lifecycle("A1", "completed", "99-A1")).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
});

test.each([
  "architect",
  "executor",
  "other",
])("rejects actual child role %s even if the request said critic", (role) => {
  const f = fixture();
  f.dispatch();
  expect(() => f.lifecycle("A1", "started", f.id("A1"), role)).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
});

test.each([
  { yielded: undefined },
  { yielded: [] },
  { yielded: [{ status: "aborted", data: {} }] },
  { yielded: [{ status: "success", data: null }] },
  { yielded: [{ status: "success", data: {}, error: "failed" }] },
])("a completion without a successful non-null yield leaves its axis for a relaunch", ({ yielded }) => {
  const f = fixture();
  f.dispatch();
  taskEnd(f, scheduledResult);
  for (const axis of axes) f.lifecycle(axis, "started");
  // Explicit null avoids this fixture helper's successful-yield default.
  expect(() => f.progress("A1", "completed", yielded ?? null)).not.toThrow();
  f.lifecycle("A1", "completed");
  for (const axis of axes.slice(1)) {
    f.progress(axis);
    f.lifecycle(axis, "completed");
  }
  f.statuses(axes.map(() => "completed"));
  f.candidate();
  expect(f.gate.pendingAxes()).toEqual(["A1"]);
  expect(f.gate.state()).toEqual({ kind: "relaunch", axes: ["A1"] });
  expect(f.gate.summary().criticFailures).toEqual(failures({ no_submission: 1 }));
  expect(() => f.gate.assertAccepted()).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
});

test("the gate state names what the coordinator still has to do without latching a rejection", () => {
  const f = fixture();
  expect(f.gate.state()).toEqual({ kind: "launch" });
  f.dispatch();
  taskEnd(f, scheduledResult);
  f.statuses(["running"]);
  for (const axis of axes) f.lifecycle(axis, "started");
  expect(f.gate.state()).toEqual({ kind: "await", settled: false });
  f.progress("A1", "failed", []);
  f.lifecycle("A1", "failed");
  expect(f.gate.state()).toEqual({ kind: "relaunch", axes: ["A1"] });
  for (const axis of axes.slice(1)) {
    f.progress(axis);
    f.lifecycle(axis, "completed");
  }
  // Relaunch A1 twice; both replacements fail, so its bound is spent.
  for (const attempt of [1, 2]) {
    f.event({
      type: "tool_execution_start",
      toolName: "task",
      toolCallId: `relaunch-${attempt}`,
      args: { agent: "critic", tasks: [{ id: "A1", inheritContext: "none" }] },
    });
    f.event({
      type: "tool_execution_end",
      toolName: "task",
      toolCallId: `relaunch-${attempt}`,
      result: scheduledResult,
    });
    const replacement = `0-Session123.${20 + attempt}-A1`;
    f.lifecycle("A1", "started", replacement);
    f.lifecycle("A1", "failed", replacement);
  }
  expect(f.gate.replacementsLeft("A1")).toBe(0);
  expect(f.gate.state()).toEqual({ kind: "exhausted" });
  // Reading the state never rejected: the summary still has no rule.
  expect(f.gate.summary().rejection).toBeNull();
});

test("a final message emitted before the critics finished leaves the gate awaiting a fresh one", () => {
  const f = fixture();
  f.dispatch();
  f.statuses(["running"]);
  for (const axis of axes) f.lifecycle(axis, "started");
  f.candidate();
  for (const axis of axes) {
    f.progress(axis);
    f.lifecycle(axis, "completed");
  }
  f.statuses(["completed"]);
  expect(f.gate.state()).toEqual({ kind: "await", settled: true });
  f.candidate();
  expect(f.gate.state()).toEqual({ kind: "accepted" });
  expect(() => f.gate.assertAccepted()).not.toThrow();
});

test("a rejected gate reports rejected", () => {
  const f = fixture();
  expect(() => f.dispatch(undefined, "architect")).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
  expect(f.gate.state()).toEqual({ kind: "rejected" });
});

test("lifecycle completion counters alone do not prove submitted analysis", () => {
  const f = fixture();
  f.dispatch();
  for (const axis of axes) {
    f.lifecycle(axis, "started");
    f.lifecycle(axis, "completed");
  }
  f.candidate();
  expect(() => f.gate.assertAccepted()).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
});

test.each([
  "failed",
  "aborted",
  "paused",
])("an initial %s outcome leaves its axis pending and cannot be repaired by resume or late completion", (status) => {
  const f = fixture();
  f.dispatch();
  taskEnd(f, scheduledResult);
  f.lifecycle("A1", "started");
  expect(() => f.progress("A1", status, [])).not.toThrow();
  f.lifecycle("A1", status);
  f.lifecycle("A1", "completed");
  for (const axis of axes.slice(1)) {
    f.lifecycle(axis, "started");
    f.progress(axis);
    f.lifecycle(axis, "completed");
  }
  expect(f.gate.pendingAxes()).toEqual(["A1"]);
  expect(() => f.event({ type: "tool_execution_start", toolName: "subagent", args: { action: "resume" } })).toThrow(
    REVIEW_CRITIC_EVIDENCE_ERROR,
  );
  f.candidate();
  expect(() => f.gate.assertAccepted()).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
  expect(f.gate.summary().criticFailures.total).toBe(1);
});

test("provider retries within one task identity do not add initial critics", () => {
  const f = fixture();
  f.dispatch();
  for (const axis of axes) {
    f.lifecycle(axis, "started");
    f.progress(axis, "running", []);
    f.progress(axis, "running", []);
    f.progress(axis);
    f.lifecycle(axis, "completed");
  }
  f.candidate();
  expect(() => f.gate.assertAccepted()).not.toThrow();
});

test("new task batches and steering cannot rewrite unfinished initial context", () => {
  for (const action of ["task", "resume", "steer", "pause", "cancel"]) {
    const f = fixture();
    f.dispatch();
    expect(() =>
      action === "task"
        ? f.dispatch()
        : f.event({ type: "tool_execution_start", toolName: "subagent", args: { action } }),
    ).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
  }
  const f = fixture();
  f.dispatch();
  for (const action of ["list", "inspect", "await"]) {
    expect(() => f.event({ type: "tool_execution_start", toolName: "subagent", args: { action } })).not.toThrow();
  }
});

test("late critic completion cannot qualify an earlier emitted conclusion", () => {
  const f = fixture();
  f.dispatch();
  f.statuses(["running"]);
  for (const axis of axes) f.lifecycle(axis, "started");
  f.candidate();
  for (const axis of axes) {
    f.progress(axis);
    f.lifecycle(axis, "completed");
  }
  f.statuses(["completed"]);
  expect(() => f.gate.assertAccepted()).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
});

test.each([
  "running",
  "queued",
  "paused",
] as const)("unfinished %s followups cannot be masked by completed initial critics", (status) => {
  const f = fixture();
  f.complete();
  f.statuses(["completed", status]);
  f.candidate();
  expect(() => f.gate.assertAccepted()).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
});

test("factual resumes preserve initial success but require a fresh settled conclusion", () => {
  const f = fixture();
  f.complete();
  f.candidate();
  f.event({ type: "tool_execution_start", toolName: "subagent", args: { action: "resume" } });
  f.statuses(["running"]);
  f.lifecycle("A1", "started");
  f.progress("A1");
  f.lifecycle("A1", "completed");
  f.statuses(["completed"]);
  f.candidate();
  expect(() => f.gate.assertAccepted()).not.toThrow();
});

// Shapes the SDK task tool returns: a refused batch carries no background job, a scheduled one does.
const refusedResult = { content: [{ type: "text", text: secret }], details: { projectAgentsDir: null, results: [] } };
const scheduledResult = {
  content: [{ type: "text", text: secret }],
  details: { projectAgentsDir: null, results: [], async: { state: "running", jobId: "0-A1", type: "task" } },
};
const taskEnd = (f: ReturnType<typeof fixture>, result: unknown) =>
  f.event({ type: "tool_execution_end", toolName: "task", toolCallId: "initial", result, isError: false });

test("a task call the SDK refuses before scheduling does not consume the initial cohort", () => {
  const f = fixture();
  f.dispatch();
  taskEnd(f, refusedResult);
  f.complete();
  f.candidate();
  expect(() => f.gate.assertAccepted()).not.toThrow();
  expect(f.gate.summary()).toEqual({
    rejection: null,
    unscheduledInitialCalls: 1,
    lastRefusal: "other",
    criticFailures: failures(),
    controlRecovery: emptyReviewControlRecovery(),
  });
});

test("a scheduled initial call admits the cohort, so another initial call is rejected", () => {
  const f = fixture();
  f.dispatch();
  taskEnd(f, scheduledResult);
  expect(() => f.dispatch()).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
  // After scheduling, a task call is a replacement, and no axis needs one.
  expect(f.gate.summary()).toEqual({
    rejection: "replacement_axis",
    unscheduledInitialCalls: 0,
    lastRefusal: null,
    criticFailures: failures(),
    controlRecovery: emptyReviewControlRecovery(),
  });
});

test("children reported before the call result admit it, even if its result looks refused", () => {
  const f = fixture();
  f.dispatch();
  f.lifecycle("A1", "started");
  taskEnd(f, refusedResult);
  expect(() => f.dispatch()).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
  expect(f.gate.summary().unscheduledInitialCalls).toBe(0);
});

test("two cohorts cannot both bind an axis when a scheduled call was taken for refused", () => {
  const f = fixture();
  f.dispatch();
  taskEnd(f, refusedResult);
  f.dispatch();
  f.lifecycle("A1", "started", "0-A1");
  expect(() => f.lifecycle("A1", "started", "5-A1")).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
  expect(f.gate.summary().rejection).toBe("child_id");
});

test("a rejection keeps its first rule and a refused-only run ends incomplete", () => {
  const shape = fixture();
  expect(() => shape.dispatch(axes.slice(1).map((axis) => ({ id: axis, inheritContext: "none" })))).toThrow();
  expect(() => shape.gate.assertAccepted()).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
  expect(shape.gate.summary().rejection).toBe("task_shape");
  const refused = fixture();
  refused.dispatch();
  taskEnd(refused, refusedResult);
  refused.candidate();
  expect(() => refused.gate.assertAccepted()).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
  expect(refused.gate.summary()).toEqual({
    rejection: "incomplete",
    unscheduledInitialCalls: 1,
    lastRefusal: "other",
    criticFailures: failures(),
    controlRecovery: emptyReviewControlRecovery(),
  });
  const action = fixture();
  action.dispatch();
  expect(() => action.event({ type: "tool_execution_start", toolName: "subagent", args: { action: "steer" } })).toThrow(
    REVIEW_CRITIC_EVIDENCE_ERROR,
  );
  expect(action.gate.summary().rejection).toBe("subagent_action");
});

test.each(["error", "aborted", "tool"])("nonterminal %s messages cannot authorize handoff", (kind) => {
  const f = fixture();
  f.complete();
  f.candidate(kind === "tool" ? "toolUse" : kind, kind === "tool");
  expect(() => f.gate.assertAccepted()).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
});

test("the SDK's refusal is recorded as a fixed code, never its text", () => {
  for (const [text, code] of [
    [`Task spawn gate rejected this batch: ${secret}`, "spawn_gate"],
    [`Unknown agent "critic". Available: ${secret}`, "unknown_agent"],
    [`Agent "critic" is disabled in settings. ${secret}`, "agent_disabled"],
    [`Invalid task ids: ${secret}`, "invalid_task_ids"],
    [`Session repository binding rejected before task discovery: ${secret}`, "repository_binding"],
    [secret, "other"],
  ] as const) {
    const f = fixture();
    f.dispatch();
    taskEnd(f, { content: [{ type: "text", text }], details: { results: [] } });
    expect(f.gate.summary().lastRefusal).toBe(code);
    expect(JSON.stringify(f.gate.summary())).not.toContain(secret);
  }
});

test.each([
  ["failed", { setupFailure: { summary: secret } }, "setup_failure"],
  ["aborted", { extractedToolData: { yield: [{ status: "aborted", error: secret }] } }, "yield_aborted"],
  ["failed", { retryFailure: { attempt: 0, errorMessage: secret } }, "output_publication"],
  ["failed", { extractedToolData: { yield: [{ status: "success", data: null }] } }, "null_yield"],
  [
    "failed",
    { extractedToolData: { yield: [{ status: "success", data: { markdown: `See message body. ${secret}` } }] } },
    "yield_rejected",
  ],
  [
    "failed",
    { extractedToolData: { yield: [{ status: "success", data: { markdown: secret } }] } },
    "submitted_then_failed",
  ],
  ["failed", {}, "no_yield"],
  ["aborted", {}, "interrupted"],
  ["aborted", { extractedToolData: { yield: [{ status: "success", data: { evidence: secret } }] } }, "interrupted"],
  ["paused", {}, "paused"],
] as const)("a %s critic is counted under a fixed cause only", (status, fields, cause) => {
  const f = fixture();
  f.dispatch();
  f.lifecycle("A1", "started");
  f.gate.observeProgress({
    agent: "critic",
    assignment: secret,
    progress: { id: f.id("A1"), agent: "critic", status, task: secret, ...fields },
  });
  f.lifecycle("A1", status);
  expect(f.gate.summary()).toEqual({
    rejection: null,
    unscheduledInitialCalls: 0,
    lastRefusal: null,
    criticFailures: failures({ [cause]: 1 }),
    controlRecovery: emptyReviewControlRecovery(),
  });
  expect(JSON.stringify(f.gate.summary())).not.toContain(secret);
});

test("provider retry exhaustion is counted with the SDK's typed class, and an unknown class is dropped", () => {
  const f = fixture();
  f.dispatch();
  for (const [axis, failureClass] of [
    ["A1", "rate_limit"],
    ["A2", secret],
  ] as const) {
    f.lifecycle(axis, "started");
    f.gate.observeProgress({
      agent: "critic",
      progress: {
        id: f.id(axis),
        agent: "critic",
        status: "failed",
        retryFailure: { attempt: 3, errorMessage: secret, failureClass },
      },
    });
  }
  expect(f.gate.summary().criticFailures).toEqual(failures({ retry_exhausted: 2 }, 0, { rate_limit: 1 }));
  expect(JSON.stringify(f.gate.summary())).not.toContain(secret);
});

test("a lifecycle-only failure is counted once as unknown, and an unexpected status is rejected", () => {
  const f = fixture();
  f.dispatch();
  f.lifecycle("A1", "started");
  f.lifecycle("A1", "failed");
  f.lifecycle("A1", "aborted");
  expect(f.gate.summary().criticFailures).toEqual(failures({ unknown: 1 }));
  f.lifecycle("A2", "started");
  expect(() => f.lifecycle("A2", secret)).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
  expect(f.gate.summary().rejection).toBe("child_status");
});

/** Five initial critics; `failing` axes fail, the rest complete. */
function cohort(f: ReturnType<typeof fixture>, failing: string[]) {
  f.dispatch();
  taskEnd(f, scheduledResult);
  for (const axis of axes) {
    f.lifecycle(axis, "started");
    if (failing.includes(axis)) {
      f.progress(axis, "failed", []);
      f.lifecycle(axis, "failed");
    } else {
      f.progress(axis);
      f.lifecycle(axis, "completed");
    }
  }
}
const replace = (f: ReturnType<typeof fixture>, ids: string[], callId = `replace-${ids.join("")}`) =>
  f.event({
    type: "tool_execution_start",
    toolName: "task",
    toolCallId: callId,
    args: { agent: "critic", tasks: ids.map((id) => ({ id, inheritContext: "none", assignment: secret })) },
  });
const replaceEnd = (f: ReturnType<typeof fixture>, ids: string[], result: unknown = scheduledResult) =>
  f.event({
    type: "tool_execution_end",
    toolName: "task",
    toolCallId: `replace-${ids.join("")}`,
    result,
    isError: false,
  });

test("a failed axis relaunched by a fresh critic completes the review", () => {
  const f = fixture();
  cohort(f, ["A2", "A4"]);
  expect(f.gate.pendingAxes()).toEqual(["A2", "A4"]);
  replace(f, ["A2", "A4"]);
  replaceEnd(f, ["A2", "A4"]);
  expect(f.gate.pendingAxes()).toEqual([]);
  for (const axis of ["A2", "A4"]) {
    const id = `0-Session123.${20 + axes.indexOf(axis)}-${axis}`;
    // The failed critic's late events neither count nor block its replacement.
    f.lifecycle(axis, "failed");
    f.lifecycle(axis, "started", id);
    f.progress(axis, "completed", undefined, id);
    f.lifecycle(axis, "completed", id);
  }
  f.statuses(["completed", "failed"]);
  f.candidate();
  expect(() => f.gate.assertAccepted()).not.toThrow();
  expect(f.gate.summary().criticFailures).toEqual(failures({ no_yield: 2 }, 2));
  expect(f.gate.replacementsLeft("A2")).toBe(1);
  expect(f.gate.replacementsLeft("A1")).toBe(2);
});

test("a replacement may name only axes whose critic failed", () => {
  for (const ids of [["A1"], ["A2", "A1"], ["A2", "A2"], ["A6"]]) {
    const f = fixture();
    cohort(f, ["A2"]);
    expect(() => replace(f, ids)).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
    expect(f.gate.summary().rejection).toBe(ids.includes("A1") ? "replacement_axis" : "task_shape");
  }
  // A second full cohort while critics run or completed is still refused.
  const running = fixture();
  running.dispatch();
  taskEnd(running, scheduledResult);
  expect(() => running.dispatch()).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
  expect(running.gate.summary().rejection).toBe("replacement_axis");
});

test("a new identity binds only to an axis whose replacement was requested", () => {
  const f = fixture();
  cohort(f, ["A2"]);
  expect(() => f.lifecycle("A2", "started", "9-A2")).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
  expect(f.gate.summary().rejection).toBe("child_id");
});

test("each axis can be relaunched at most twice", () => {
  const f = fixture();
  cohort(f, ["A3"]);
  for (const n of [1, 2]) {
    replace(f, ["A3"], `r${n}`);
    f.event({ type: "tool_execution_end", toolName: "task", toolCallId: `r${n}`, result: scheduledResult });
    const id = `${n}-A3`;
    f.lifecycle("A3", "started", id);
    f.progress("A3", "aborted", [], id);
    f.lifecycle("A3", "aborted", id);
  }
  expect(f.gate.pendingAxes()).toEqual(["A3"]);
  expect(f.gate.replacementsLeft("A3")).toBe(0);
  expect(() => replace(f, ["A3"], "r3")).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
  expect(f.gate.summary().rejection).toBe("replacement_limit");
  expect(f.gate.summary().criticFailures).toEqual(failures({ no_yield: 1, interrupted: 2 }, 2));
});

test("a replacement the SDK refuses without scheduling is not consumed", () => {
  const f = fixture();
  cohort(f, ["A5"]);
  replace(f, ["A5"]);
  replaceEnd(f, ["A5"], refusedResult);
  expect(f.gate.pendingAxes()).toEqual(["A5"]);
  expect(f.gate.replacementsLeft("A5")).toBe(2);
  expect(f.gate.summary()).toMatchObject({ unscheduledInitialCalls: 1, lastRefusal: "other" });
  // The refused call restored the failed identity, so a stray new one still cannot bind.
  expect(() => f.lifecycle("A5", "started", "7-A5")).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
  const retried = fixture();
  cohort(retried, ["A5"]);
  replace(retried, ["A5"]);
  replaceEnd(retried, ["A5"], refusedResult);
  replace(retried, ["A5"], "again");
  retried.event({ type: "tool_execution_end", toolName: "task", toolCallId: "again", result: scheduledResult });
  retried.lifecycle("A5", "started", "7-A5");
  expect(retried.gate.pendingAxes()).toEqual([]);
  expect(retried.gate.summary().criticFailures.replacements).toBe(1);
});

const blockedReplacementControl = (f: ReturnType<typeof fixture>, callId: string) => {
  const event = {
    type: "tool_execution_start",
    toolName: "subagent",
    toolCallId: callId,
    args: { action: "steer", id: "0-A4", message: secret },
  };
  markNonDispatchedToolEvent(event);
  return f.event(event);
};

test("#397: a blocked control reports only the scheduled replacement axes when A5 fails to start", () => {
  const f = fixture();
  cohort(f, ["A4", "A5"]);
  expect(() => blockedReplacementControl(f, "blocked-mixed")).not.toThrow();
  replace(f, ["A4", "A5"]);
  replaceEnd(f, ["A4", "A5"], {
    ...scheduledResult,
    details: {
      ...scheduledResult.details,
      results: [{ index: 0, id: "A5", status: "failed", exitCode: 1 }],
    },
  });
  expect(f.gate.pendingAxes()).toEqual(["A5"]);
  const summary = f.gate.summary();
  expect(summary.criticFailures).toEqual(failures({ no_yield: 2, not_scheduled: 1 }, 1));
  expect(summary.controlRecovery.attempts).toEqual([
    {
      order: 1,
      phase: "replacement",
      action: "steer",
      proof: "blocked_before_dispatch",
      missingAxes: ["A4", "A5"],
      watchdog: null,
    },
  ]);
  expect(summary.controlRecovery.replacement).toEqual({ scheduled: 1, axes: ["A4"] });
  expect(summary.controlRecovery.outcome).toBe("pending");
});

test("#397: a two-success replacement batch counts each scheduled critic and reports both axes", () => {
  const f = fixture();
  cohort(f, ["A4", "A5"]);
  expect(() => blockedReplacementControl(f, "blocked-two")).not.toThrow();
  replace(f, ["A4", "A5"]);
  replaceEnd(f, ["A4", "A5"]);
  expect(f.gate.pendingAxes()).toEqual([]);
  for (const axis of ["A4", "A5"]) {
    const id = `0-Session123.${20 + axes.indexOf(axis)}-${axis}`;
    f.lifecycle(axis, "started", id);
    f.progress(axis, "completed", undefined, id);
    f.lifecycle(axis, "completed", id);
  }
  f.statuses(["completed", "failed"]);
  f.candidate();
  expect(f.gate.state()).toEqual({ kind: "accepted" });
  const summary = f.gate.summary();
  expect(summary.criticFailures).toEqual(failures({ no_yield: 2 }, 2));
  expect(summary.controlRecovery.replacement).toEqual({ scheduled: 2, axes: ["A4", "A5"] });
  expect(summary.controlRecovery.outcome).toBe("recovered");
});

test("#397: a no-async replacement result reports only children independently observed before it", () => {
  for (const [observed, expectedAxes, expectedPending] of [
    [["A4"], ["A4"], ["A5"]],
    [["A4", "A5"], ["A4", "A5"], []],
  ] as const) {
    const f = fixture();
    cohort(f, ["A4", "A5"]);
    expect(() => blockedReplacementControl(f, `blocked-no-async-${observed.join("")}`)).not.toThrow();
    replace(f, ["A4", "A5"]);
    for (const axis of observed) f.lifecycle(axis, "started", `0-Session123.${20 + axes.indexOf(axis)}-${axis}`);
    replaceEnd(f, ["A4", "A5"], refusedResult);
    expect(f.gate.pendingAxes()).toEqual([...expectedPending]);
    const summary = f.gate.summary();
    expect(summary.criticFailures.replacements).toBe(observed.length);
    expect(summary.controlRecovery.replacement).toEqual({ scheduled: observed.length, axes: [...expectedAxes] });
    expect(summary.controlRecovery.outcome).toBe("pending");
  }
});

test("before the initial cohort is scheduled every axis is pending", () => {
  const f = fixture();
  expect(f.gate.pendingAxes() as string[]).toEqual(axes);
  f.complete();
  expect(f.gate.pendingAxes()).toEqual([]);
});

test("an axis the SDK could not start in a scheduled batch is left for a relaunch", () => {
  const f = fixture();
  f.dispatch();
  // The SDK answers a critic it could not start with a failed receipt under the task's id.
  taskEnd(f, {
    ...scheduledResult,
    details: { ...scheduledResult.details, results: [{ index: 0, id: "A3", status: "failed", exitCode: 1 }] },
  });
  for (const axis of axes.filter((axis) => axis !== "A3")) {
    f.lifecycle(axis, "started");
    f.progress(axis);
    f.lifecycle(axis, "completed");
  }
  f.statuses(["completed"]);
  expect(f.gate.state()).toEqual({ kind: "relaunch", axes: ["A3"] });
  expect(f.gate.summary().criticFailures).toEqual(failures({ not_scheduled: 1 }));
  f.event({
    type: "tool_execution_start",
    toolName: "task",
    toolCallId: "relaunch",
    args: { agent: "critic", tasks: [{ id: "A3", inheritContext: "none" }] },
  });
  f.event({ type: "tool_execution_end", toolName: "task", toolCallId: "relaunch", result: scheduledResult });
  f.lifecycle("A3", "started", "0-Session123.20-A3");
  f.progress("A3", "completed", undefined, "0-Session123.20-A3");
  f.lifecycle("A3", "completed", "0-Session123.20-A3");
  f.candidate();
  expect(f.gate.state()).toEqual({ kind: "accepted" });
  expect(() => f.gate.assertAccepted()).not.toThrow();
  expect(f.gate.summary().criticFailures).toEqual(failures({ not_scheduled: 1 }, 1));
});

test.each([
  ["full", { inheritContext: "full" }],
  ["omitted", {}],
  ["unknown", { inheritContext: "inherit" }],
] as const)("a task call after every axis completed may carry %s context and is not axis evidence", (_mode, context) => {
  const f = fixture();
  f.complete();
  taskEnd(f, scheduledResult);
  f.event({
    type: "tool_execution_start",
    toolName: "task",
    toolCallId: "followup",
    args: { agent: "critic", tasks: [{ id: "F1", assignment: secret, ...context }] },
  });
  f.event({ type: "tool_execution_end", toolName: "task", toolCallId: "followup", result: scheduledResult });
  // Its critic is not bound to an axis, whatever it reports.
  f.lifecycle("A1", "started", "0-Session123.30-F1");
  f.lifecycle("A1", "failed", "0-Session123.30-F1");
  f.statuses(["completed", "failed"]);
  f.candidate();
  expect(f.gate.state()).toEqual({ kind: "accepted" });
  expect(() => f.gate.assertAccepted()).not.toThrow();
  expect(f.gate.summary()).toEqual({
    rejection: null,
    unscheduledInitialCalls: 0,
    lastRefusal: null,
    criticFailures: failures(),
    controlRecovery: emptyReviewControlRecovery(),
  });
});

test("a task call after every axis completed is left to the SDK whatever its agent or shape", () => {
  for (const args of [{ agent: "executor", tasks: [{ id: "F1", inheritContext: "none" }] }, { agent: "critic" }, {}]) {
    const f = fixture();
    f.complete();
    expect(() =>
      f.event({ type: "tool_execution_start", toolName: "task", toolCallId: "followup", args }),
    ).not.toThrow();
    // A child that is not a critic is still rejected.
    expect(() => f.lifecycle("A1", "started", "0-Session123.30-F1", "executor")).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
    expect(f.gate.summary().rejection).toBe("child_agent");
  }
});

test.each([
  "full",
  "receipt",
  undefined,
])("an initial or replacement task with inheritContext %s is still rejected", (inheritContext) => {
  const initial = fixture();
  expect(() => initial.dispatch(axes.map((axis) => ({ id: axis, ...(inheritContext && { inheritContext }) })))).toThrow(
    REVIEW_CRITIC_EVIDENCE_ERROR,
  );
  expect(initial.gate.summary().rejection).toBe("task_context");
  const replacement = fixture();
  cohort(replacement, ["A2"]);
  expect(() =>
    replacement.event({
      type: "tool_execution_start",
      toolName: "task",
      toolCallId: "relaunch",
      args: { agent: "critic", tasks: [{ id: "A2", ...(inheritContext && { inheritContext }) }] },
    }),
  ).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
  expect(replacement.gate.summary().rejection).toBe("task_context");
});

const submittedYield = [{ status: "success", data: { findings: [], coverage: secret } }];

test("a critic that fails after a submission that stands completes its axis without a replacement", () => {
  const f = fixture();
  f.dispatch();
  taskEnd(f, scheduledResult);
  for (const axis of axes) f.lifecycle(axis, "started");
  f.progress("A1", "failed", submittedYield);
  // A repeated final progress is counted once.
  f.progress("A1", "failed", submittedYield);
  f.lifecycle("A1", "failed");
  for (const axis of axes.slice(1)) {
    f.progress(axis);
    f.lifecycle(axis, "completed");
  }
  f.statuses(["completed", "failed"]);
  f.candidate();
  expect(f.gate.pendingAxes()).toEqual([]);
  expect(f.gate.state()).toEqual({ kind: "accepted" });
  expect(() => f.gate.assertAccepted()).not.toThrow();
  expect(f.gate.summary().criticFailures).toEqual(failures({ submitted_then_failed: 1 }));
  expect(JSON.stringify(f.gate.summary())).not.toContain(secret);
  expect(inspect(f.gate, { depth: null })).not.toContain(secret);
});

test.each([
  ["a placeholder", [{ status: "success", data: { markdown: "See message body." } }], "yield_rejected"],
  [
    "a JSON-string placeholder",
    [{ status: "success", data: '{"finalMarkdown":"Returned inline."}' }],
    "yield_rejected",
  ],
  ["a yielded abort", [{ status: "aborted", error: secret }], "yield_aborted"],
  ["a null", [{ status: "success", data: null }], "null_yield"],
  ["no", [], "no_yield"],
] as const)("a critic that fails after %s yield still needs a replacement", (_kind, yielded, cause) => {
  const g = fixture();
  g.dispatch();
  taskEnd(g, scheduledResult);
  for (const axis of axes) g.lifecycle(axis, "started");
  g.progress("A1", "failed", yielded);
  g.lifecycle("A1", "failed");
  for (const axis of axes.slice(1)) {
    g.progress(axis);
    g.lifecycle(axis, "completed");
  }
  g.statuses(["completed", "failed"]);
  g.candidate();
  expect(g.gate.state()).toEqual({ kind: "relaunch", axes: ["A1"] });
  expect(() => g.gate.assertAccepted()).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
  expect(g.gate.summary().criticFailures).toEqual(failures({ [cause]: 1 }));
});

test("a failed critic with a submission but a setup or retry failure still needs a replacement", () => {
  for (const [fields, cause] of [
    [{ retryFailure: { attempt: 0, errorMessage: secret } }, "output_publication"],
    [{ retryFailure: { attempt: 2, errorMessage: secret } }, "retry_exhausted"],
  ] as const) {
    const f = fixture();
    f.dispatch();
    f.lifecycle("A1", "started");
    f.gate.observeProgress({
      agent: "critic",
      progress: {
        id: f.id("A1"),
        agent: "critic",
        status: "failed",
        extractedToolData: { yield: submittedYield },
        ...fields,
      },
    });
    f.lifecycle("A1", "failed");
    expect(f.gate.pendingAxes()).toEqual(["A1"]);
    expect(f.gate.summary().criticFailures).toEqual(failures({ [cause]: 1 }));
  }
});

test("a lifecycle failure seen before the critic's final progress leaves its axis for a relaunch", () => {
  const f = fixture();
  f.dispatch();
  f.lifecycle("A1", "started");
  f.lifecycle("A1", "failed");
  f.progress("A1", "failed", submittedYield);
  expect(f.gate.pendingAxes()).toEqual(["A1"]);
  expect(f.gate.summary().criticFailures).toEqual(failures({ unknown: 1 }));
});

test("an axis whose failed critic's submission stands may still be relaunched, and the new critic then counts", () => {
  const f = fixture();
  f.dispatch();
  taskEnd(f, scheduledResult);
  for (const axis of axes) f.lifecycle(axis, "started");
  f.progress("A1", "failed", submittedYield);
  f.lifecycle("A1", "failed");
  f.progress("A2", "failed", []);
  f.lifecycle("A2", "failed");
  // The coordinator relaunches both while A3-A5 still run.
  replace(f, ["A1", "A2"]);
  replaceEnd(f, ["A1", "A2"]);
  for (const axis of ["A1", "A2"]) {
    const id = `0-Session123.${20 + axes.indexOf(axis)}-${axis}`;
    f.lifecycle(axis, "started", id);
    f.progress(axis, "completed", undefined, id);
    f.lifecycle(axis, "completed", id);
  }
  for (const axis of axes.slice(2)) {
    f.progress(axis);
    f.lifecycle(axis, "completed");
  }
  f.statuses(["completed", "failed"]);
  f.candidate();
  expect(() => f.gate.assertAccepted()).not.toThrow();
  expect(f.gate.summary().criticFailures).toEqual(failures({ submitted_then_failed: 1, no_yield: 1 }, 2));
});

test("a refused relaunch of an axis whose submission stands restores it as completed", () => {
  const f = fixture();
  f.dispatch();
  taskEnd(f, scheduledResult);
  for (const axis of axes) f.lifecycle(axis, "started");
  f.progress("A1", "failed", submittedYield);
  f.lifecycle("A1", "failed");
  replace(f, ["A1"]);
  replaceEnd(f, ["A1"], refusedResult);
  expect(f.gate.replacementsLeft("A1")).toBe(2);
  for (const axis of axes.slice(1)) {
    f.progress(axis);
    f.lifecycle(axis, "completed");
  }
  f.statuses(["completed", "failed"]);
  f.candidate();
  expect(() => f.gate.assertAccepted()).not.toThrow();
});

test("the placeholder check matches the SDK's own", () => {
  const samples: unknown[] = [
    "See message body.",
    "  see the message body: below",
    "Returned inline",
    "complete review returned inline.",
    "Leader persists the plan",
    "caller persists",
    "See message bodywork",
    "x".repeat(501),
    "",
    { markdown: "See message body." },
    { final_markdown: "Returned inline." },
    { "Plan-Markdown": "caller persists" },
    { findings: "See message body." },
    { nested: { markdown: "See message body." } },
    { a: { b: { c: { d: { markdown: "See message body." } } } } },
    { a: { b: { c: { d: { e: { markdown: "See message body." } } } } } },
    ["See message body."],
    [{ markdown: "See message body." }],
    { markdown: ["See message body."] },
    '{"markdown":"See message body."}',
    '["See message body."]',
    "{not json",
    { findings: [], coverage: "See message body." },
    42,
    true,
  ];
  for (const data of samples) {
    const sdk = finalizeSubprocessOutput({
      rawOutput: "",
      exitCode: 1,
      stderr: "",
      yieldItems: [{ status: "success", data }],
      doneAborted: false,
      signalAborted: false,
      outputSchema: undefined,
    });
    expect([data, placeholderYield(data)]).toEqual([data, sdk.stderr.includes(SUBAGENT_WARNING_PLACEHOLDER_YIELD)]);
  }
});

test("after a terminal failure the SDK keeps a successful yield's data as the failed critic's output", () => {
  const data = { findings: [], coverage: secret };
  const sdk = finalizeSubprocessOutput({
    rawOutput: "",
    exitCode: 1,
    stderr: "provider failure",
    terminalFailure: true,
    yieldItems: [{ status: "success", data }],
    doneAborted: true,
    signalAborted: true,
    outputSchema: undefined,
  });
  expect(sdk.exitCode).not.toBe(0);
  expect(JSON.parse(sdk.rawOutput)).toEqual(data);
});

test("list, inspect and await before any cohort do not reject or admit a cohort", () => {
  const f = fixture();
  for (const action of ["list", "inspect", "await"]) {
    expect(() =>
      f.event({
        type: "tool_execution_start",
        toolName: "subagent",
        toolCallId: `control-${action}`,
        args: { action },
      }),
    ).not.toThrow();
  }
  expect(f.gate.state()).toEqual({ kind: "launch" });
  expect(axes).toEqual(f.gate.pendingAxes());
  f.complete();
  f.candidate();
  expect(() => f.gate.assertAccepted()).not.toThrow();
});

test("a dispatched pre-cohort control action latches terminal rejection that a valid replacement cannot repair", () => {
  const f = fixture();
  cohort(f, ["A2"]);
  const control = (action: string) =>
    f.event({
      type: "tool_execution_start",
      toolName: "subagent",
      toolCallId: `control-${action}`,
      args: { action, id: "0-A2", message: secret },
    });
  expect(() => control("steer")).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
  for (const action of ["resume", "pause", "cancel"])
    expect(() => control(action)).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
  // Every later event is valid and completes the missing axis, but the first rejection stays latched.
  replace(f, ["A2"]);
  replaceEnd(f, ["A2"]);
  const id = `0-Session123.${20 + axes.indexOf("A2")}-A2`;
  f.lifecycle("A2", "started", id);
  f.progress("A2", "completed", undefined, id);
  f.lifecycle("A2", "completed", id);
  f.statuses(["completed", "failed"]);
  f.candidate();
  expect(f.gate.pendingAxes()).toEqual([]);
  expect(f.gate.state()).toEqual({ kind: "rejected" });
  expect(() => f.gate.assertAccepted()).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
  expect(f.gate.summary().rejection).toBe("subagent_action");
});

test("a forbidden pre-cohort action proven non-dispatched does not latch rejection and recovery completes the review", () => {
  const f = fixture();
  cohort(f, ["A2"]);
  for (const [action, args] of [
    ["steer", { action: "steer", id: "0-A2", message: secret }],
    ["resume", { action: "resume", id: "0-A2", message: secret }],
    ["pause", { action: "pause", ids: ["0-A2"] }],
    ["cancel", { action: "cancel", ids: ["0-A2"] }],
  ] as const) {
    const start = { type: "tool_execution_start", toolName: "subagent", toolCallId: `blocked-${action}`, args };
    markNonDispatchedToolEvent(start);
    expect(() => f.event(start)).not.toThrow();
    const end = {
      type: "tool_execution_end",
      toolName: "subagent",
      toolCallId: `blocked-${action}`,
      result: { content: [{ type: "text", text: secret }], details: {} },
      isError: true,
    };
    markNonDispatchedToolEvent(end);
    expect(() => f.event(end)).not.toThrow();
  }
  expect(f.gate.pendingAxes()).toEqual(["A2"]);
  expect(f.gate.replacementsLeft("A2")).toBe(2);
  expect(f.gate.summary().rejection).toBeNull();
  replace(f, ["A2"]);
  replaceEnd(f, ["A2"]);
  const id = `0-Session123.${20 + axes.indexOf("A2")}-A2`;
  f.lifecycle("A2", "started", id);
  f.progress("A2", "completed", undefined, id);
  f.lifecycle("A2", "completed", id);
  f.statuses(["completed", "failed"]);
  f.candidate();
  expect(f.gate.state()).toEqual({ kind: "accepted" });
  expect(() => f.gate.assertAccepted()).not.toThrow();
  expect(f.gate.summary().criticFailures).toEqual(failures({ no_yield: 1 }, 1));
});

test("cloning a synthetic non-dispatch event loses its identity proof and latches rejection", () => {
  const f = fixture();
  f.dispatch();
  const synthetic = {
    type: "tool_execution_start",
    toolName: "subagent",
    toolCallId: "blocked",
    args: { action: "pause", ids: ["0-A1"] },
  };
  markNonDispatchedToolEvent(synthetic);
  const lost = structuredClone(synthetic);
  expect(isNonDispatchedToolEvent(synthetic)).toBeTrue();
  expect(isNonDispatchedToolEvent(lost)).toBeFalse();
  expect(() => f.event(lost)).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
  expect(f.gate.state()).toEqual({ kind: "rejected" });
  expect(f.gate.summary().rejection).toBe("subagent_action");
});

test.each([undefined, null, "stop", 42])("a malformed pre-cohort control action %p is rejected", (action) => {
  const f = fixture();
  f.dispatch();
  const args = action === undefined ? {} : { action };
  const event = { type: "tool_execution_start", toolName: "subagent", toolCallId: "malformed", args };
  expect(() => f.event(event)).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
  expect(f.gate.summary().rejection).toBe("subagent_action");
  const proven = fixture();
  proven.dispatch();
  markNonDispatchedToolEvent(event);
  expect(() => proven.event(event)).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
  expect(proven.gate.summary().rejection).toBe("subagent_action");
});

test("subagent controls after every axis completed are post-cohort followups, not initial evidence", () => {
  const f = fixture();
  f.complete();
  f.candidate();
  expect(() => f.gate.assertAccepted()).not.toThrow();
  for (const action of ["steer", "resume", "pause", "cancel"]) {
    expect(() =>
      f.event({
        type: "tool_execution_start",
        toolName: "subagent",
        toolCallId: `post-${action}`,
        args: { action, id: "0-A1", ids: ["0-A1"], message: secret },
      }),
    ).not.toThrow();
  }
  f.candidate();
  expect(f.gate.state()).toEqual({ kind: "accepted" });
  expect(() => f.gate.assertAccepted()).not.toThrow();
  expect(f.gate.summary().rejection).toBeNull();
});
