import { expect, test } from "bun:test";
import { validateQualityNativeLineage } from "../src/review/review-result.js";
import { type NativeRunObservation, ReviewNativeLineage } from "../src/runtime/review-native-lineage.js";

function timeoutFixture() {
  const root = { getAgentId: () => "0-Main", sessionManager: { getSessionId: () => "root-session" }, taskDepth: 0 };
  const runs = new Map<object, Map<string, NativeRunObservation>>();
  const reducer = new ReviewNativeLineage(
    root as never,
    (session) => runs.get(session)!,
    (value) => JSON.stringify(value),
    async (work) => await work,
    (error) => (error instanceof Error ? error : new Error(String(error))),
  );
  const params = {
    agent: "executor",
    schema: '{"type":"object"}',
    context: "fixed",
    tasks: [
      { id: "First", description: "Inspect", assignment: "fixed", inheritContext: "none", executionMode: "default" },
    ],
  };
  function allocate(id: string, args: unknown = params, parent?: string, dispose = async () => {}) {
    const domain = {};
    const runId = `run-${id}`;
    const child = {
      getAgentId: () => id,
      sessionManager: { getSessionId: () => `session-${id}` },
      taskDepth: 1,
      isDisposed: true,
      dispose,
      agent: {
        activeResourceRunId: runId,
        resourceLedger: { lookupDomain: (key: string) => (key === runId ? domain : undefined) },
      },
    };
    const run: NativeRunObservation = { scope: undefined, yielded: false, evidenceCount: 0, inspectionCount: 0 };
    runs.set(child, new Map([[runId, run]]));
    const allocation = {
      version: 1 as const,
      ownerSessionId: "root-session",
      ownerId: "0-Main",
      toolCallId: id,
      subagentId: id,
      jobId: `job-${id}`,
      jobGeneration: `generation-${id}`,
      taskIndex: 0,
      taskId: (args as typeof params).tasks[0]!.id,
      ...(parent ? { replayOfFailedSubagentId: parent } : {}),
    };
    reducer.dispatch(
      root as never,
      id,
      args,
      parent
        ? { childRecordCapability: { version: 1, role: "investigation" }, replayFailedAttemptId: parent }
        : undefined,
    );
    reducer.provenance({ version: 1, kind: "allocated", allocation });
    reducer.bind(child as never);
    const event = { version: 1 as const, allocation, childSessionId: `session-${id}`, resourceRunId: runId };
    reducer.provenance({ ...event, kind: "agent_start" });
    return { child, run, event, id, runId };
  }
  async function fail(attempt: ReturnType<typeof allocate>, settled = true) {
    attempt.run.terminal = "cancelled";
    if (settled) attempt.run.proof = { status: "settled" };
    reducer.provenance({ ...attempt.event, kind: "agent_end" });
    reducer.provenance({
      version: 1,
      kind: "job_terminal",
      allocation: attempt.event.allocation,
      terminalStatus: "failed",
    });
    reducer.removed(attempt.id, attempt.child as never);
    reducer.endDispatch(root as never, attempt.id);
    await reducer.waitForCleanup();
  }
  return { reducer, root, allocate, fail };
}

test("runtime-limit authority requires the exact live allocation/session/run tuple", () => {
  const { reducer, allocate } = timeoutFixture();
  const { child, event, runId } = allocate("First");
  expect(reducer.runtimeLimitFailure(child as never, runId)).toBeFalse();
  expect(() => reducer.failure(child as never, "agent_failed", runId, "aborted", "runtime limit exceeded")).toThrow(
    "lacks runtime limit provenance",
  );
  for (const forged of [
    { ...event, childSessionId: "wrong-session" },
    { ...event, resourceRunId: "stale-run" },
    { ...event, allocation: { ...event.allocation, jobGeneration: "wrong-generation" } },
  ])
    expect(() => reducer.provenance({ ...forged, kind: "runtime_limit" })).toThrow();
  expect(reducer.runtimeLimitFailure(child as never, runId)).toBeFalse();
  reducer.provenance({ ...event, kind: "runtime_limit" });
  expect(reducer.runtimeLimitFailure(child as never, runId)).toBeTrue();
  expect(reducer.runtimeLimitFailure(child as never, "later-run")).toBeFalse();
  expect(() => reducer.provenance({ ...event, kind: "runtime_limit" })).toThrow("runtime limit provenance");
  child.agent.resourceLedger.lookupDomain = () => ({});
  expect(reducer.runtimeLimitFailure(child as never, runId)).toBeFalse();
});

test("a late runtime-limit marker cannot authorize a terminal run", async () => {
  const { reducer, allocate, fail } = timeoutFixture();
  const current = allocate("First");
  await fail(current);
  expect(() => reducer.provenance({ ...current.event, kind: "runtime_limit" })).toThrow("has no resource run");
  expect(reducer.runtimeLimitFailure(current.child as never, current.runId)).toBeFalse();
});

test("timeout replay waits for settlement and bounds actual replacement allocations", async () => {
  const { reducer, root, allocate, fail } = timeoutFixture();
  let current = allocate("First");
  reducer.provenance({ ...current.event, kind: "runtime_limit" });
  await fail(current, false);
  expect(reducer.recoveryFeedback(root as never, "pending")).toBeUndefined();
  current.run.proof = { status: "settled" };
  reducer.settled(current.child as never);
  for (let index = 0; index < 2; index++) {
    const feedback = reducer.recoveryFeedback(root as never, `feedback-${index}`)!;
    const args = JSON.parse(feedback.slice("PARANG_REVIEW_TASK_REPLAY=".length)).taskArguments;
    reducer.recoveryFeedback(root as never, `authorize-${index}`, args);
    const authorization = reducer.authorizedReplay(root as never, `dispatch-${index}`, args)!;
    // Match the runtime boundary: authorize the untouched model template,
    // then remove its allocation-only transport field from the execution contract.
    const executionArgs = {
      ...args,
      tasks: args.tasks.map(({ childRecordCapability: _transport, ...task }: Record<string, unknown>) => task),
    };
    current = allocate(`Replacement-${index}`, executionArgs, authorization.replayFailedAttemptId);
    reducer.provenance({ ...current.event, kind: "runtime_limit" });
    await fail(current);
  }
  expect(() => reducer.recoveryFeedback(root as never, "third-replacement")).toThrow(
    "replay allocation budget exhausted",
  );
});

test("timeout marker does not authorize cancelled or paused jobs or unfinished disposal", async () => {
  for (const terminalStatus of ["cancelled", "paused"] as const) {
    const { reducer, allocate } = timeoutFixture();
    const current = allocate("First");
    reducer.provenance({ ...current.event, kind: "runtime_limit" });
    expect(() =>
      reducer.provenance({ version: 1, kind: "job_terminal", allocation: current.event.allocation, terminalStatus }),
    ).toThrow("cancelled or paused");
  }
  const { reducer, root, allocate, fail } = timeoutFixture();
  let finish!: () => void;
  const disposal = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const current = allocate("First", undefined, undefined, () => disposal);
  reducer.provenance({ ...current.event, kind: "runtime_limit" });
  const cleanup = fail(current);
  expect(reducer.recoveryFeedback(root as never, "pending-disposal")).toBeUndefined();
  finish();
  await cleanup;
  expect(reducer.recoveryFeedback(root as never, "disposed")).toContain("PARANG_REVIEW_TASK_REPLAY=");
});

const rootAgentId = "0-Main";
const rootSessionId = "root-session";
const contract = "a".repeat(64);

function attempt(
  id: string,
  status: "failed" | "completed",
  dispatchOrder: number,
  cleanupOrder: number,
  options: Partial<{
    contractSha256: string;
    explicitSchema: boolean;
    evidenceSequences: number[];
    replayOfFailedSubagentId: string;
    allocationOnlyFailure: true;
  }> = {},
) {
  return {
    subagentId: id,
    agentId: id,
    sessionId: `session-${id}`,
    ownerId: rootAgentId,
    ownerSessionId: rootSessionId,
    toolCallId: `task-${id}`,
    jobId: `job-${id}`,
    generation: `generation-${id}`,
    contractSha256: options.contractSha256 ?? contract,
    ...(options.replayOfFailedSubagentId === undefined
      ? {}
      : { replayOfFailedSubagentId: options.replayOfFailedSubagentId }),
    explicitSchema: options.explicitSchema ?? true,
    status,
    ...(options.allocationOnlyFailure === true ? { allocationOnlyFailure: true as const } : {}),
    failures:
      status === "failed" ? [{ source: "job" as const, resourceRunId: null, code: "failed", message: "Failed." }] : [],
    resourceRunIds: options.allocationOnlyFailure === true ? [] : [`run-${id}`],
    evidenceSequences: options.evidenceSequences ?? (status === "completed" ? [dispatchOrder] : []),
    dispatchOrder,
    cleanupOrder,
    jobPromiseResolved: true as const,
    registryRemoved: true as const,
    disposeResolved: true as const,
    settlement: "settled" as const,
  };
}

function lineage(
  attempts: ReturnType<typeof attempt>[],
  replacements: Array<{ failedSubagentId: string; replacementSubagentId: string }>,
) {
  return { rootAgentId, rootSessionId, attempts, replacements };
}

test("native receipt accepts an allocation witness after cleanup", () => {
  const failed = attempt("Failed", "failed", 1, 2);
  const replacement = attempt("Replacement", "completed", 3, 4, { replayOfFailedSubagentId: failed.subagentId });
  expect(
    validateQualityNativeLineage(
      lineage(
        [failed, replacement],
        [{ failedSubagentId: failed.subagentId, replacementSubagentId: replacement.subagentId }],
      ),
    ),
  ).toMatchObject({ ok: true });
});

test("native receipt accepts only a failed allocation-only attempt with an exact replay", () => {
  const failed = attempt("Failed", "failed", 1, 2, { allocationOnlyFailure: true });
  const replacement = attempt("Replacement", "completed", 3, 4, { replayOfFailedSubagentId: failed.subagentId });
  const receipt = lineage(
    [failed, replacement],
    [{ failedSubagentId: failed.subagentId, replacementSubagentId: replacement.subagentId }],
  );
  expect(validateQualityNativeLineage(receipt)).toMatchObject({ ok: true });
  for (const malformed of [
    { ...failed, allocationOnlyFailure: undefined },
    { ...failed, resourceRunIds: ["fabricated-run"] },
    { ...failed, evidenceSequences: [1] },
    { ...failed, status: "completed" as const, failures: [] },
  ]) {
    expect(validateQualityNativeLineage({ ...receipt, attempts: [malformed, replacement] })).toMatchObject({
      ok: false,
    });
  }
});

test("native receipt rejects cleanup before dispatch", () => {
  const failed = attempt("Failed", "failed", 2, 1);
  const replacement = attempt("Replacement", "completed", 3, 4, { replayOfFailedSubagentId: failed.subagentId });
  const result = validateQualityNativeLineage(
    lineage(
      [failed, replacement],
      [{ failedSubagentId: failed.subagentId, replacementSubagentId: replacement.subagentId }],
    ),
  );
  expect(result).toMatchObject({ ok: false });
  if (!result.ok) expect(result.errors.some((error) => error.code === "native_incomplete")).toBe(true);
});

test("native receipt closes all failed replay ancestors with one terminal retry", () => {
  const failedA = attempt("FailedA", "failed", 1, 2);
  const failedB = attempt("FailedB", "failed", 3, 4, { replayOfFailedSubagentId: failedA.subagentId });
  const replacement = attempt("Replacement", "completed", 5, 6, { replayOfFailedSubagentId: failedB.subagentId });
  expect(
    validateQualityNativeLineage(
      lineage(
        [failedA, failedB, replacement],
        [
          { failedSubagentId: failedA.subagentId, replacementSubagentId: replacement.subagentId },
          { failedSubagentId: failedB.subagentId, replacementSubagentId: replacement.subagentId },
        ],
      ),
    ),
  ).toMatchObject({ ok: true });
});

test("native receipt rejects an unrelated same-contract success as a replacement", () => {
  const failed = attempt("Failed", "failed", 1, 2);
  const unrelated = attempt("Unrelated", "completed", 3, 4);
  const result = validateQualityNativeLineage(
    lineage(
      [failed, unrelated],
      [{ failedSubagentId: failed.subagentId, replacementSubagentId: unrelated.subagentId }],
    ),
  );
  expect(result).toMatchObject({ ok: false });
  if (!result.ok) expect(result.errors.some((error) => error.code === "native_replacement")).toBe(true);
});

test("native receipt rejects a failed task without an exact replacement", () => {
  const result = validateQualityNativeLineage(lineage([attempt("Failed", "failed", 1, 2)], []));
  expect(result).toMatchObject({ ok: false });
  if (!result.ok) expect(result.errors.some((error) => error.code === "native_incomplete")).toBe(true);
});

test("native receipt rejects replay assignment or schema contract drift", () => {
  const failed = attempt("Failed", "failed", 1, 2);
  const drifted = attempt("Drifted", "completed", 3, 4, {
    contractSha256: "b".repeat(64),
    replayOfFailedSubagentId: failed.subagentId,
  });
  const result = validateQualityNativeLineage(
    lineage([failed, drifted], [{ failedSubagentId: failed.subagentId, replacementSubagentId: drifted.subagentId }]),
  );
  expect(result).toMatchObject({ ok: false });
  if (!result.ok)
    expect(result.errors.some((error) => error.code === "native_replay" || error.code === "native_replacement")).toBe(
      true,
    );
});

test("native receipt does not substitute root evidence for replacement evidence", () => {
  const failed = attempt("Failed", "failed", 1, 2);
  const replacement = attempt("Replacement", "completed", 3, 4, {
    evidenceSequences: [],
    replayOfFailedSubagentId: failed.subagentId,
  });
  const result = validateQualityNativeLineage(
    lineage(
      [failed, replacement],
      [{ failedSubagentId: failed.subagentId, replacementSubagentId: replacement.subagentId }],
    ),
  );
  expect(result).toMatchObject({ ok: false });
  if (!result.ok) expect(result.errors.some((error) => error.code === "native_replacement")).toBe(true);
});

test("native receipt rejects ambiguous same-contract successors", () => {
  const failed = attempt("Failed", "failed", 1, 2);
  const first = attempt("First", "completed", 3, 4, { replayOfFailedSubagentId: failed.subagentId });
  const second = attempt("Second", "completed", 5, 6, { replayOfFailedSubagentId: failed.subagentId });
  const result = validateQualityNativeLineage(
    lineage(
      [failed, first, second],
      [
        { failedSubagentId: failed.subagentId, replacementSubagentId: first.subagentId },
        { failedSubagentId: failed.subagentId, replacementSubagentId: second.subagentId },
      ],
    ),
  );
  expect(result).toMatchObject({ ok: false });
  if (!result.ok) expect(result.errors.some((error) => error.code === "native_replacement")).toBe(true);
});

test("native reducer bounds same-contract replay corrections", async () => {
  const root = { getAgentId: () => rootAgentId, sessionManager: { getSessionId: () => rootSessionId }, taskDepth: 0 };
  const child = {
    getAgentId: () => "Failed",
    sessionManager: { getSessionId: () => "failed-session" },
    taskDepth: 1,
    isDisposed: true,
    dispose: async () => undefined,
  };
  const run: NativeRunObservation = {
    scope: undefined,
    yielded: false,
    evidenceCount: 0,
    inspectionCount: 0,
    terminal: "completed",
    proof: { status: "settled" },
  };
  const reducer = new ReviewNativeLineage(
    root as never,
    () => new Map([["failed-run", run]]),
    (value) => JSON.stringify(value),
    async (work) => await work,
    (error) => (error instanceof Error ? error : new Error(String(error))),
  );
  const params = {
    agent: "executor",
    schema: '{"type":"object"}',
    context: "fixed contract",
    tasks: [
      {
        id: "Failed",
        description: "failed",
        assignment: "fixed",
        inheritContext: "none" as const,
        executionMode: "default" as const,
      },
    ],
  };
  const allocation = {
    version: 1 as const,
    ownerSessionId: rootSessionId,
    ownerId: rootAgentId,
    toolCallId: "failed",
    subagentId: "Failed",
    jobId: "failed-job",
    jobGeneration: "failed-generation",
    taskIndex: 0,
    taskId: "Failed",
  };
  reducer.dispatch(root as never, "failed", params);
  reducer.provenance({ version: 1, kind: "allocated", allocation });
  reducer.bind(child as never);
  reducer.provenance({
    version: 1,
    kind: "agent_start",
    allocation,
    childSessionId: "failed-session",
    resourceRunId: "failed-run",
  });
  reducer.removed("Failed", child as never);
  reducer.settled(child as never);
  reducer.provenance({ version: 1, kind: "job_terminal", allocation, terminalStatus: "failed" });
  await reducer.waitForCleanup();
  reducer.provenance({
    version: 1,
    kind: "agent_end",
    allocation,
    childSessionId: "failed-session",
    resourceRunId: "failed-run",
  });
  reducer.endDispatch(root as never, "failed");

  const feedback = reducer.recoveryFeedback(root as never, "feedback");
  expect(feedback).toBeDefined();
  const exact = JSON.parse(feedback!.slice("PARANG_REVIEW_TASK_REPLAY=".length)).taskArguments as { context: string };
  for (let index = 0; index < 2; index++) {
    const drifted = { ...exact, context: `${exact.context} drift-${index}` };
    expect(reducer.recoveryFeedback(root as never, `correction-${index}`, drifted)).toContain("same_contract_required");
  }
  expect(() => reducer.recoveryFeedback(root as never, "exhausted", { ...exact, context: "exhausted drift" })).toThrow(
    "Native task replay correction budget exhausted",
  );
});

test("completed child cannot project before exact resource settlement and disposal", async () => {
  const root = { getAgentId: () => rootAgentId, sessionManager: { getSessionId: () => rootSessionId }, taskDepth: 0 };
  let finishDispose!: () => void;
  const disposed = new Promise<void>((resolve) => {
    finishDispose = resolve;
  });
  const child = {
    getAgentId: () => "Completed",
    sessionManager: { getSessionId: () => "completed-session" },
    taskDepth: 1,
    isDisposed: true,
    dispose: () => disposed,
  };
  const run: NativeRunObservation = {
    scope: undefined,
    yielded: true,
    evidenceCount: 1,
    inspectionCount: 1,
    terminal: "completed",
  };
  const reducer = new ReviewNativeLineage(
    root as never,
    () => new Map([["completed-run", run]]),
    (value) => JSON.stringify(value),
    async (work) => await work,
    (error) => (error instanceof Error ? error : new Error(String(error))),
  );
  const allocation = {
    version: 1 as const,
    ownerSessionId: rootSessionId,
    ownerId: rootAgentId,
    toolCallId: "completed-task",
    subagentId: "Completed",
    jobId: "completed-job",
    jobGeneration: "completed-generation",
    taskIndex: 0,
    taskId: "Completed",
  };
  reducer.dispatch(root as never, "completed-task", {
    agent: "executor",
    schema: '{"type":"object"}',
    tasks: [{ id: "Completed", description: "Completed child", assignment: "Inspect and yield." }],
  });
  reducer.provenance({ version: 1, kind: "allocated", allocation });
  reducer.bind(child as never);
  reducer.provenance({
    version: 1,
    kind: "agent_start",
    allocation,
    childSessionId: "completed-session",
    resourceRunId: "completed-run",
  });
  reducer.provenance({
    version: 1,
    kind: "agent_end",
    allocation,
    childSessionId: "completed-session",
    resourceRunId: "completed-run",
  });
  reducer.provenance({ version: 1, kind: "job_terminal", allocation, terminalStatus: "completed" });
  const binding = reducer.capturedAttempt(child as never);
  expect(reducer.completedAndSettled(child as never, binding)).toBeFalse();
  reducer.removed("Completed", child as never);
  expect(reducer.completedAndSettled(child as never, binding)).toBeFalse();
  run.proof = { status: "settled" };
  reducer.settled(child as never);
  expect(reducer.completedAndSettled(child as never, binding)).toBeFalse();
  finishDispose();
  await reducer.waitForCleanup();
  expect(reducer.completedAndSettled(child as never, binding)).toBeTrue();
  expect(() => reducer.completedAndSettled(child as never, { ...binding, generation: "forged-generation" })).toThrow(
    "Native child cleanup binding changed",
  );
});
