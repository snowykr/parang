import { expect, test } from "bun:test";
import { inspect } from "node:util";
import type { AgentSessionEvent } from "@gajae-code/coding-agent/session/agent-session";
import { REVIEW_CRITIC_EVIDENCE_ERROR, ReviewCriticEvidence } from "../src/runtime/gjc-review-evidence.js";

const axes = ["A1", "A2", "A3", "A4", "A5"];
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
])("requires a successful non-null yielded submission, not prose completion", ({ yielded }) => {
  const f = fixture();
  f.dispatch();
  f.lifecycle("A1", "started");
  // Explicit null avoids this fixture helper's successful-yield default.
  expect(() => f.progress("A1", "completed", yielded ?? null)).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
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
])("an initial %s outcome invalidates the cohort and cannot be repaired by resume", (status) => {
  const f = fixture();
  f.dispatch();
  f.lifecycle("A1", "started");
  f.progress("A1");
  expect(() => f.lifecycle("A1", status)).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
  f.lifecycle("A1", "completed");
  for (const axis of axes.slice(1)) {
    f.lifecycle(axis, "started");
    f.progress(axis);
    f.lifecycle(axis, "completed");
  }
  f.candidate();
  expect(() => f.gate.assertAccepted()).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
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

test.each(["error", "aborted", "tool"])("nonterminal %s messages cannot authorize handoff", (kind) => {
  const f = fixture();
  f.complete();
  f.candidate(kind === "tool" ? "toolUse" : kind, kind === "tool");
  expect(() => f.gate.assertAccepted()).toThrow(REVIEW_CRITIC_EVIDENCE_ERROR);
});
