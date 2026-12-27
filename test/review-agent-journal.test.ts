import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../src/contracts/canonical.js";
import {
  REVIEW_AGENT_RESULT_RETENTION_MS,
  ReviewAgentJournal,
  ReviewAgentJournalError,
} from "../src/runtime/review-agent-journal.js";
import {
  parseReviewAgentMessage,
  type ReviewAgentMessage,
  type ReviewAgentResult,
  type ReviewAttemptDescriptor,
  reviewAgentResultDigest,
  reviewAttemptDescriptorDigest,
} from "../src/runtime/review-agent-protocol.js";
import { REVIEW_SOURCE_FAILURES } from "../src/runtime/review-source-identity.js";

function descriptor(attemptId = "claim-1", environmentId = "ssh-1"): ReviewAttemptDescriptor {
  return {
    attemptId,
    jobId: `job-${attemptId}`,
    environmentId,
    agentIncarnation: "boot-1",
    repositoryId: "repo:3e5a921753f787bd055370661d0b091e",
    pullRequestUrl: "https://github.example/acme/widgets/pull/23",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    admissionDigest: "c".repeat(64),
    contextDigest: sha256Hex("admitted snapshot"),
    admittedContext: "admitted snapshot",
    policyDigest: "d".repeat(64),
    runtimeDigest: "e".repeat(64),
    preset: "review-luna",
    deadlineMs: 1_800_000_000_000,
    limits: { timeoutMs: 60_000, outputBytes: 131_072, authorizationMs: 60_000 },
  };
}
function resultMessage(d = descriptor(), diagnostic = "finished"): Extract<ReviewAgentMessage, { type: "result" }> {
  const result: ReviewAgentResult = {
    category: "analysis_completed",
    analysis: '{"summary":"candidate for independent validation"}',
    diagnostic,
    sourceDigest: "f".repeat(64),
    synthesisDigest: "a".repeat(64),
  };
  return {
    version: 1,
    type: "result",
    attemptId: d.attemptId,
    descriptorDigest: reviewAttemptDescriptorDigest(d),
    agentIncarnation: d.agentIncarnation,
    result,
    resultDigest: reviewAgentResultDigest(result),
  };
}
function fixture(): { directory: string; path: string; journal: ReviewAgentJournal; cleanup(): void } {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "parang-agent-journal-")));
  const path = join(directory, "attempts.sqlite");
  const journal = new ReviewAgentJournal(path);
  return {
    directory,
    path,
    journal,
    cleanup: () => {
      journal.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
function expectCode(operation: () => unknown, code: ReviewAgentJournalError["code"]): void {
  let caught: unknown;
  try {
    operation();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ReviewAgentJournalError);
  expect((caught as ReviewAgentJournalError).code).toBe(code);
}
const drain = { waitpidEchild: true, outputEof: true } as const;

function directAttempt(attemptId: string, repositoryNodeId = "R_A", environmentId = "ssh-1"): ReviewAttemptDescriptor {
  const d = descriptor(attemptId, environmentId);
  return {
    ...d,
    sourceIdentity: {
      host: "github.example",
      owner: "acme",
      name: "widgets",
      repositoryNodeId,
      pullRequestNumber: 23,
      headSha: d.headSha,
      baseSha: d.baseSha,
    },
  };
}

test("direct permits survive cancellation and reopen, bounded by host capacity across repositories", () => {
  const f = fixture();
  const other = new ReviewAgentJournal(f.path);
  try {
    const a = directAttempt("a"),
      b = directAttempt("b"),
      c = directAttempt("c"),
      d = directAttempt("d"),
      e = directAttempt("e");
    const digest = reviewAttemptDescriptorDigest(a);
    const digestB = reviewAttemptDescriptorDigest(b);
    expectCode(() => f.journal.prepare(a, 0, "worker"), "capacity");
    f.journal.prepare(a, 1, "worker");
    other.prepare(b, 1, "worker");
    f.journal.prepare(c, 1, "worker");
    other.prepare(d, 1, "worker");
    expect(f.journal.prepare(a, 1, "worker").replayed).toBeTrue();
    // Four preparations for one repository are allowed; only the fifth hits the host total.
    expectCode(() => other.prepare(e, 1, "worker"), "capacity");
    expect(f.journal.get("e")).toBeNull();
    f.journal.cancel(a.attemptId, digest);
    const reopened = new ReviewAgentJournal(f.path);
    try {
      expectCode(() => reopened.prepare(e, 1, "worker"), "capacity");
      expect(reopened.get("e")).toBeNull();
      f.journal.markDrained(a.attemptId, digest, { notStarted: true });
      expect(reopened.prepare(e, 1, "worker").replayed).toBeFalse();
      const crossHost = directAttempt("cross", "R_B", "ssh-2");
      expectCode(() => reopened.prepare(crossHost, 1, "worker"), "capacity");
      expect(reopened.get("cross")).toBeNull();
      f.journal.cancel(b.attemptId, digestB);
      expectCode(() => reopened.prepare(crossHost, 1, "worker"), "capacity");
      f.journal.markDrained(b.attemptId, digestB, { notStarted: true });
      expect(reopened.prepare(crossHost, 1, "worker").replayed).toBeFalse();
    } finally {
      reopened.close();
    }
  } finally {
    other.close();
    f.cleanup();
  }
});

test("direct permits promote under the journal lock only when an execution lane is free", () => {
  const f = fixture();
  const other = new ReviewAgentJournal(f.path);
  const a = directAttempt("running"),
    b = directAttempt("waiting"),
    c = directAttempt("future");
  const digest = reviewAttemptDescriptorDigest(a);
  try {
    expectCode(() => f.journal.start(a, 1, 1, "worker"), "state");
    f.journal.prepare(a, 1, "worker");
    other.prepare(b, 1, "worker");
    for (const d of [a, b]) f.journal.enterPreparation(d.attemptId, reviewAttemptDescriptorDigest(d), "worker");
    expectCode(() => other.start(b, 0, 1, "worker"), "capacity");
    f.journal.start(a, 1, 2, "worker");
    expect(other.prepare(c, 1, "worker").replayed).toBeFalse();
    let samples = 0;
    const start = () =>
      other.start(
        b,
        1,
        () => {
          samples++;
          return 10;
        },
        "worker",
      );
    expectCode(start, "capacity");
    expect(samples).toBe(0);
    expect(other.executionClock(b.attemptId, reviewAttemptDescriptorDigest(b))).toBeNull();
    expectCode(() => other.start(descriptor("legacy"), 1, 3, "worker"), "capacity");
    f.journal.cancel(a.attemptId, digest);
    expectCode(start, "capacity");
    f.journal.markDrained(a.attemptId, digest, drain);
    expect(start().replayed).toBeFalse();
    expect(start().replayed).toBeTrue();
    expect(samples).toBe(1);
  } finally {
    other.close();
    f.cleanup();
  }
});

test("execution clocks record only first admission and survive replay, skew, closure and reopen", () => {
  const f = fixture();
  const prepared = descriptor("prepared");
  const direct = descriptor("direct");
  const digest = reviewAttemptDescriptorDigest(prepared);
  const directDigest = reviewAttemptDescriptorDigest(direct);
  try {
    f.journal.prepare(prepared, 2, "agent-1", 100);
    expect(f.journal.executionClock(prepared.attemptId, digest)).toBeNull();
    expectCode(() => f.journal.executionClock(prepared.attemptId, "0".repeat(64)), "identity_conflict");
    expectCode(() => f.journal.executionClock("missing", digest), "not_found");
    expect(f.journal.start(prepared, 2, 200, "agent-1").replayed).toBe(false);
    expect(f.journal.executionClock(prepared.attemptId, digest)).toEqual({
      startedAtMs: 200,
      durationMs: 60_000,
      deadlineMs: 60_200,
    });
    expect(f.journal.start(direct, 2, 300, "agent-1").replayed).toBe(false);
    expect(f.journal.start(prepared, 2, 1, "agent-1").replayed).toBe(true);
    f.journal.markDrained(prepared.attemptId, digest, drain);
    const db = new Database(f.path);
    try {
      expect(() => db.exec("UPDATE agent_execution_clocks SET started_at_ms=0")).toThrow();
      expect(() => db.exec("DELETE FROM agent_execution_clocks")).toThrow();
    } finally {
      db.close();
    }
    const reopened = new ReviewAgentJournal(f.path);
    try {
      expect(reopened.start(prepared, 2, 900_000, "agent-1").replayed).toBe(true);
      expect(reopened.start(direct, 2, 0, "agent-1").replayed).toBe(true);
      expect(reopened.executionClock(prepared.attemptId, digest)).toEqual({
        startedAtMs: 200,
        durationMs: 60_000,
        deadlineMs: 60_200,
      });
      expect(reopened.executionClock(direct.attemptId, directDigest)).toEqual({
        startedAtMs: 300,
        durationMs: 60_000,
        deadlineMs: 60_300,
      });
      for (const changed of [
        { ...direct, environmentId: "other" },
        { ...direct, agentIncarnation: "other" },
        { ...direct, limits: { ...direct.limits, timeoutMs: 1 } },
      ]) {
        expectCode(() => reopened.start(changed, 2, 400, "agent-1"), "identity_conflict");
        expectCode(
          () => reopened.executionClock(direct.attemptId, reviewAttemptDescriptorDigest(changed)),
          "identity_conflict",
        );
      }
    } finally {
      reopened.close();
    }
  } finally {
    f.cleanup();
  }
});

test("admission samples under the write lock only for the first authorized owner", () => {
  const f = fixture();
  const d = descriptor();
  const digest = reviewAttemptDescriptorDigest(d);
  const other = new Database(f.path);
  other.exec("PRAGMA busy_timeout=0");
  let calls = 0;
  try {
    f.journal.prepare(d, 1, "agent-1", 100);
    const sample = () => {
      calls++;
      expect(() => other.exec("BEGIN IMMEDIATE")).toThrow();
      return 200;
    };
    expectCode(() => f.journal.start(d, 1, sample, "other"), "state");
    expect(calls).toBe(0);
    expect(f.journal.start(d, 1, sample, "agent-1").replayed).toBe(false);
    expect(calls).toBe(1);
    expect(
      f.journal.start(
        d,
        1,
        () => {
          throw new Error("replay sampled");
        },
        "agent-1",
      ).replayed,
    ).toBe(true);
    expect(f.journal.executionClock(d.attemptId, digest)).toEqual({
      startedAtMs: 200,
      durationMs: 60_000,
      deadlineMs: 60_200,
    });
  } finally {
    other.close();
    f.cleanup();
  }
});

test("execution clock insertion failure and invalid deadlines roll back admission", () => {
  const f = fixture();
  const prepared = descriptor("prepared");
  const direct = descriptor("direct");
  const digest = reviewAttemptDescriptorDigest(prepared);
  const db = new Database(f.path);
  try {
    f.journal.prepare(prepared, 2, "agent-1", 1);
    db.exec(
      "CREATE TRIGGER reject_clock BEFORE INSERT ON agent_execution_clocks BEGIN SELECT RAISE(ABORT, 'injected failure'); END;",
    );
    expect(() => f.journal.start(prepared, 2, 2, "agent-1")).toThrow();
    expect(f.journal.get(prepared.attemptId)?.state).toBe("preparing");
    expect(f.journal.isPreparationQueued(prepared.attemptId, digest, "agent-1")).toBe(true);
    expect(f.journal.executionClock(prepared.attemptId, digest)).toBeNull();
    expect(() => f.journal.start(direct, 2, 2, "agent-1")).toThrow();
    expect(f.journal.get(direct.attemptId)).toBeNull();
    db.exec("DROP TRIGGER reject_clock");
    expect(() => f.journal.start(prepared, 2, Number.MAX_SAFE_INTEGER, "agent-1")).toThrow();
    expect(f.journal.get(prepared.attemptId)?.state).toBe("preparing");
    expect(() => f.journal.start(direct, 2, Number.MAX_SAFE_INTEGER, "agent-1")).toThrow();
    expect(f.journal.get(direct.attemptId)).toBeNull();
    expect(f.journal.start(prepared, 2, 3, "agent-1").replayed).toBe(false);
    const closed = descriptor("closed");
    const closedDigest = reviewAttemptDescriptorDigest(closed);
    f.journal.prepare(closed, 2, "agent-1", 4);
    f.journal.markDrained(closed.attemptId, closedDigest, { notStarted: true });
    expect(f.journal.start(closed, 2, 5, "agent-1").replayed).toBe(true);
    expect(f.journal.executionClock(closed.attemptId, closedDigest)).toBeNull();
  } finally {
    db.close();
    f.cleanup();
  }
});

test("legacy attempts never gain a clock on reopen, recovery or first ambiguous transition", () => {
  const f = fixture();
  const prepared = descriptor("legacy-prepared");
  const running = descriptor("legacy-running");
  const preparedDigest = reviewAttemptDescriptorDigest(prepared);
  const runningDigest = reviewAttemptDescriptorDigest(running);
  try {
    f.journal.prepare(prepared, 2, "agent-1", 1);
    f.journal.start(running, 2, 2, "agent-1");
    const db = new Database(f.path);
    try {
      db.exec(
        "DROP TRIGGER agent_execution_clock_immutable_delete; DELETE FROM agent_execution_clocks; DELETE FROM agent_execution_clock_preparations;",
      );
    } finally {
      db.close();
    }
    const reopened = new ReviewAgentJournal(f.path);
    try {
      expect(reopened.executionClock(prepared.attemptId, preparedDigest)).toBeNull();
      expect(reopened.executionClock(running.attemptId, runningDigest)).toBeNull();
      reopened.reconcile([{ attemptId: running.attemptId, descriptorDigest: runningDigest }]);
      expect(reopened.executionClock(running.attemptId, runningDigest)).toBeNull();
      expect(reopened.start(running, 2, 3, "agent-1").replayed).toBe(true);
      expectCode(() => reopened.start(prepared, 2, 4, "agent-1"), "state");
      expect(reopened.get(prepared.attemptId)?.state).toBe("preparing");
      expect(reopened.executionClock(prepared.attemptId, preparedDigest)).toBeNull();
      expect(reopened.executionClock(running.attemptId, runningDigest)).toBeNull();
    } finally {
      reopened.close();
    }
  } finally {
    f.cleanup();
  }
});

test("reconcile admission opt-in is explicit and strictly validated", () => {
  expect(() =>
    parseReviewAgentMessage({ version: 1, type: "reconcile", attempts: [], admissionFence: true }),
  ).not.toThrow();
  for (const value of [false, null, "true", 1]) {
    expect(() =>
      parseReviewAgentMessage({ version: 1, type: "reconcile", attempts: [], admissionFence: value }),
    ).toThrow();
    expect(() =>
      parseReviewAgentMessage({
        version: 1,
        type: "reconcile",
        attempts: [],
        admissionFence: true,
        operatorRequeue: value,
      }),
    ).toThrow();
  }
  expect(() =>
    parseReviewAgentMessage({ version: 1, type: "reconcile", attempts: [], operatorRequeue: true }),
  ).toThrow();
});

test("closed admission receipts require exact matching drain and no retained result", () => {
  const d = descriptor();
  const identity = { attemptId: d.attemptId, descriptorDigest: reviewAttemptDescriptorDigest(d) };
  const owner = {
    ...identity,
    environmentId: d.environmentId,
    agentId: "agent-1",
    agentIncarnation: d.agentIncarnation,
  };
  const entry = {
    ...identity,
    state: "drained",
    resultDigest: null,
    drainReceipt: { ...owner, evidence: "supervisor_drained" },
    admissionReceipt: { ...owner, decision: "never_admit", closedNoResult: true },
  };
  const frame = (attempt: unknown) => ({ version: 1, type: "reconcile_ack", attempts: [attempt] });
  expect(() => parseReviewAgentMessage(frame(entry))).not.toThrow();
  expect(() =>
    parseReviewAgentMessage(frame({ ...entry, drainReceipt: { ...entry.drainReceipt, agentId: "other" } })),
  ).toThrow();
  expect(() => parseReviewAgentMessage(frame({ ...entry, resultDigest: "a".repeat(64) }))).toThrow();
  const admitted = { ...entry, admissionReceipt: { ...entry.admissionReceipt, decision: "admitted" } };
  expect(() => parseReviewAgentMessage(frame(admitted))).not.toThrow();
  expect(() =>
    parseReviewAgentMessage(frame({ ...admitted, drainReceipt: { ...entry.drainReceipt, evidence: "not_started" } })),
  ).not.toThrow();
  expect(() => parseReviewAgentMessage(frame({ ...entry, state: "unknown" }))).toThrow();
});

test("terminal unknown fence requires exact admitted supervisor drain and durably rejects late results", () => {
  const f = fixture();
  const d = descriptor();
  const digest = reviewAttemptDescriptorDigest(d);
  const identity = { attemptId: d.attemptId, descriptorDigest: digest };
  const receipt = {
    ...identity,
    environmentId: d.environmentId,
    agentId: "agent-1",
    agentIncarnation: d.agentIncarnation,
    evidence: "supervisor_drained" as const,
  };
  try {
    f.journal.start(d, 1, Date.now(), "agent-1");
    expect(f.journal.fenceTerminalUnknown(d.attemptId, digest, "agent-1")).toBe(false);
    f.journal.markDrained(d.attemptId, digest, drain, receipt);
    expect(f.journal.fenceTerminalUnknown(d.attemptId, digest, "other")).toBe(false);
    expect(f.journal.fenceTerminalUnknown(d.attemptId, digest, "agent-1")).toBe(true);
    const reopened = new ReviewAgentJournal(f.path);
    try {
      expect(reopened.hasTerminalUnknownFence(d.attemptId, digest)).toBe(true);
      expect(reopened.fenceTerminalUnknown(d.attemptId, digest, "agent-1")).toBe(true);
      expect(() => reopened.recordResult(resultMessage(d))).toThrow("terminal unknown fence");
      const legacy = new Database(f.path, { readwrite: true });
      try {
        expect(() =>
          legacy
            .query("UPDATE agent_attempts SET result_json=?, result_digest=? WHERE attempt_id=?")
            .run("{}", "a".repeat(64), d.attemptId),
        ).toThrow("terminal unknown result fence");
        expect(() =>
          legacy.query("UPDATE agent_admission_decisions SET closed_no_result=1 WHERE attempt_id=?").run(d.attemptId),
        ).toThrow("terminal unknown closure fence");
        expect(() =>
          legacy.query("DELETE FROM agent_terminal_unknown_fences WHERE attempt_id=?").run(d.attemptId),
        ).toThrow("immutable");
      } finally {
        legacy.close();
      }
      expect(() => reopened.markDrained(d.attemptId, digest, drain, receipt, true)).toThrow("Terminal unknown");
      expect(reopened.reconcile([identity]).attempts[0]?.admissionReceipt?.closedNoResult).toBe(false);
    } finally {
      reopened.close();
    }
  } finally {
    f.cleanup();
  }
});

test("a late result retained after drain prevents a terminal unknown fence", () => {
  const f = fixture();
  const d = descriptor();
  const digest = reviewAttemptDescriptorDigest(d);
  try {
    f.journal.start(d, 1, Date.now(), "agent-1");
    f.journal.markDrained(d.attemptId, digest, drain, {
      attemptId: d.attemptId,
      descriptorDigest: digest,
      environmentId: d.environmentId,
      agentId: "agent-1",
      agentIncarnation: d.agentIncarnation,
      evidence: "supervisor_drained",
    });
    f.journal.recordResult(resultMessage(d));
    expect(f.journal.fenceTerminalUnknown(d.attemptId, digest, "agent-1")).toBe(false);
  } finally {
    f.cleanup();
  }
});

test("operator stop intent binds original identity and never substitutes for producer disposition", () => {
  const f = fixture();
  const d = descriptor();
  const digest = reviewAttemptDescriptorDigest(d);
  const identity = { attemptId: d.attemptId, descriptorDigest: digest };
  const receipt = {
    ...identity,
    environmentId: d.environmentId,
    agentId: "agent-1",
    agentIncarnation: d.agentIncarnation,
    evidence: "supervisor_drained" as const,
  };
  try {
    f.journal.start(d, 1, Date.now(), "agent-1");
    expect(() => f.journal.requestOperatorRequeue(d.attemptId, digest, "other")).toThrow();
    expect(() => f.journal.markDrained(d.attemptId, digest, drain, receipt, true)).toThrow();
    f.journal.requestOperatorRequeue(d.attemptId, digest, "agent-1");
    const reopened = new ReviewAgentJournal(f.path);
    try {
      expect(reopened.reconcile([identity]).attempts[0]?.admissionReceipt?.closedNoResult).toBe(false);
      expect(() => reopened.requestOperatorRequeue(d.attemptId, "f".repeat(64), "agent-1")).toThrow();
      reopened.markDrained(d.attemptId, digest, drain, receipt, true);
      expect(reopened.reconcile([identity]).attempts[0]?.admissionReceipt?.closedNoResult).toBe(true);
    } finally {
      reopened.close();
    }
  } finally {
    f.cleanup();
  }
});

test("open not-started operator intent remains unclosed during recovery", () => {
  const f = fixture();
  const d = descriptor();
  const digest = reviewAttemptDescriptorDigest(d);
  const key = { attemptId: d.attemptId, descriptorDigest: digest };
  const receipt = {
    ...key,
    environmentId: d.environmentId,
    agentId: "agent-1",
    agentIncarnation: d.agentIncarnation,
    evidence: "not_started" as const,
  };
  try {
    f.journal.prepare(d, 1, "agent-1");
    f.journal.requestOperatorRequeue(d.attemptId, digest, "agent-1");
    f.journal.markDrained(d.attemptId, digest, { notStarted: true }, receipt);
    expect(() => f.journal.closeOperatorNoResult(d.attemptId, digest, "agent-1")).not.toThrow();
    expect(f.journal.fenceTerminalUnknown(d.attemptId, digest, "agent-1")).toBe(false);
    expect(f.journal.reconcile([key]).attempts[0]).toMatchObject({ state: "drained", drainReceipt: receipt });
    expect(f.journal.reconcile([key]).attempts[0]?.admissionReceipt).toBeUndefined();
  } finally {
    f.cleanup();
  }
});

test("admitted not-started closure requires exact operator intent and survives recovery", () => {
  const f = fixture();
  const d = descriptor();
  const digest = reviewAttemptDescriptorDigest(d);
  const identity = { attemptId: d.attemptId, descriptorDigest: digest };
  const receipt = {
    ...identity,
    environmentId: d.environmentId,
    agentId: "agent-1",
    agentIncarnation: d.agentIncarnation,
    evidence: "not_started" as const,
  };
  try {
    f.journal.start(d, 1, Date.now(), "agent-1");
    expect(() => f.journal.markDrained(d.attemptId, digest, { notStarted: true }, receipt, true)).toThrow();
    f.journal.markDrained(d.attemptId, digest, { notStarted: true }, receipt);
    f.journal.closeOperatorNoResult(d.attemptId, digest, "agent-1");
    expect(f.journal.reconcile([identity]).attempts[0]?.admissionReceipt?.closedNoResult).toBe(false);
    expect(() => f.journal.requestOperatorRequeue(d.attemptId, digest, "other")).toThrow();
    expect(() => f.journal.requestOperatorRequeue(d.attemptId, "f".repeat(64), "agent-1")).toThrow();
    f.journal.requestOperatorRequeue(d.attemptId, digest, "agent-1");
    expect(() =>
      f.journal.markDrained(d.attemptId, digest, { notStarted: true }, { ...receipt, agentIncarnation: "other" }, true),
    ).toThrow();
    expect(() =>
      f.journal.markDrained(d.attemptId, digest, { notStarted: true }, { ...receipt, agentId: "other" }, true),
    ).toThrow();
    const reopened = new ReviewAgentJournal(f.path);
    try {
      reopened.closeOperatorNoResult(d.attemptId, digest, "agent-1");
      const snapshot = reopened.reconcile([identity]);
      expect(snapshot.attempts[0]).toMatchObject({
        drainReceipt: receipt,
        admissionReceipt: { decision: "admitted", closedNoResult: true },
      });
      expect(() => parseReviewAgentMessage(snapshot)).not.toThrow();
      expect(() => reopened.recordResult(resultMessage(d))).toThrow();
    } finally {
      reopened.close();
    }
  } finally {
    f.cleanup();
  }
});

test("admitted no-result closure requires original drain and survives restart", () => {
  const f = fixture();
  const d = descriptor();
  const digest = reviewAttemptDescriptorDigest(d);
  const identity = { attemptId: d.attemptId, descriptorDigest: digest };
  try {
    f.journal.start(d, 1, Date.now(), "agent-1");
    f.journal.requestOperatorRequeue(d.attemptId, digest, "agent-1");
    expect(f.journal.reconcile([identity]).attempts[0]?.admissionReceipt?.closedNoResult).toBe(false);
    f.journal.markDrained(
      d.attemptId,
      digest,
      drain,
      {
        ...identity,
        environmentId: d.environmentId,
        agentId: "agent-1",
        agentIncarnation: d.agentIncarnation,
        evidence: "supervisor_drained",
      },
      true,
    );
    const reopened = new ReviewAgentJournal(f.path);
    try {
      const snapshot = reopened.reconcile([identity]);
      expect(snapshot.attempts[0]?.admissionReceipt?.closedNoResult).toBe(true);
      expect(() => parseReviewAgentMessage(snapshot)).not.toThrow();
      const result = {
        category: "analysis_process_failed" as const,
        analysis: null,
        diagnostic: "",
        sourceDigest: null,
        synthesisDigest: null,
      };
      expect(() =>
        reopened.recordResult({
          version: 1,
          type: "result",
          ...identity,
          agentIncarnation: d.agentIncarnation,
          result,
          resultDigest: reviewAgentResultDigest(result),
        }),
      ).toThrow();
    } finally {
      reopened.close();
    }
    const completed = descriptor("completed");
    const completedDigest = reviewAttemptDescriptorDigest(completed);
    f.journal.start(completed, 1, Date.now(), "agent-1");
    f.journal.recordResult(resultMessage(completed));
    f.journal.markDrained(completed.attemptId, completedDigest, drain, {
      attemptId: completed.attemptId,
      descriptorDigest: completedDigest,
      environmentId: completed.environmentId,
      agentId: "agent-1",
      agentIncarnation: completed.agentIncarnation,
      evidence: "supervisor_drained",
    });
    expect(() =>
      f.journal.markDrained(
        completed.attemptId,
        completedDigest,
        drain,
        {
          attemptId: completed.attemptId,
          descriptorDigest: completedDigest,
          environmentId: completed.environmentId,
          agentId: "agent-1",
          agentIncarnation: completed.agentIncarnation,
          evidence: "supervisor_drained",
        },
        true,
      ),
    ).toThrow();
    expect(
      f.journal.reconcile([{ attemptId: completed.attemptId, descriptorDigest: completedDigest }]).attempts[0]
        ?.admissionReceipt?.closedNoResult,
    ).toBe(false);
  } finally {
    f.cleanup();
  }
});

test("admission and never-admit decisions are durable and mutually exclusive", () => {
  const f = fixture();
  const d = descriptor();
  const digest = reviewAttemptDescriptorDigest(d);
  const receipt = {
    attemptId: d.attemptId,
    descriptorDigest: digest,
    environmentId: d.environmentId,
    agentId: "agent-1",
    agentIncarnation: d.agentIncarnation,
    evidence: "supervisor_drained" as const,
  };
  try {
    f.journal.prepare(d, 2, "agent-1");
    expect(f.journal.fenceAdmission(d.attemptId, digest, "other")).toBe(false);
    expect(f.journal.fenceAdmission(d.attemptId, digest, "agent-1")).toBe(true);
    expectCode(() => f.journal.start(d, 2, Date.now(), "agent-1"), "state");
    expectCode(() => f.journal.recordResult(resultMessage(d)), "state");
    expect(
      f.journal.reconcile([{ attemptId: d.attemptId, descriptorDigest: digest }]).attempts[0]?.admissionReceipt,
    ).toMatchObject({ decision: "never_admit", closedNoResult: false });
    f.journal.markDrained(d.attemptId, digest, drain, receipt, true);
    const reopened = new ReviewAgentJournal(f.path);
    try {
      const entry = reopened.reconcile([{ attemptId: d.attemptId, descriptorDigest: digest }]).attempts[0]!;
      expect(entry.admissionReceipt).toEqual({
        attemptId: d.attemptId,
        descriptorDigest: digest,
        environmentId: d.environmentId,
        agentId: "agent-1",
        agentIncarnation: d.agentIncarnation,
        decision: "never_admit",
        closedNoResult: true,
      });
    } finally {
      reopened.close();
    }
  } finally {
    f.cleanup();
  }
});

test("admitted and legacy attempts never acquire negative proof", () => {
  const f = fixture();
  try {
    const d = descriptor();
    const digest = f.journal.prepare(d, 2, "agent-1").attempt.descriptorDigest;
    f.journal.start(d, 2, Date.now(), "agent-1");
    f.journal.cancel(d.attemptId, digest);
    expect(f.journal.fenceAdmission(d.attemptId, digest, "agent-1")).toBe(false);
    expect(
      f.journal.reconcile([{ attemptId: d.attemptId, descriptorDigest: digest }]).attempts[0]?.admissionReceipt,
    ).toMatchObject({ decision: "admitted", closedNoResult: false });
    const legacy = descriptor("legacy");
    const legacyDigest = f.journal.start(legacy, 2).attempt.descriptorDigest;
    f.journal.cancel(legacy.attemptId, legacyDigest);
    expect(f.journal.fenceAdmission(legacy.attemptId, legacyDigest, "agent-1")).toBe(false);
    expect(
      f.journal.reconcile([{ attemptId: legacy.attemptId, descriptorDigest: legacyDigest }]).attempts[0]
        ?.admissionReceipt,
    ).toBeUndefined();
  } finally {
    f.cleanup();
  }
});

test("stopped queued admission closes only with exact original intent and no-start receipt", () => {
  const f = fixture();
  const d = descriptor();
  const digest = reviewAttemptDescriptorDigest(d);
  const receipt = {
    attemptId: d.attemptId,
    descriptorDigest: digest,
    environmentId: d.environmentId,
    agentId: "agent-1",
    agentIncarnation: d.agentIncarnation,
    evidence: "not_started" as const,
  };
  try {
    f.journal.prepare(d, 1, "agent-1");
    expect(f.journal.fenceStoppedQueuedAdmission(receipt)).toBe(false);
    f.journal.requestOperatorRequeue(d.attemptId, digest, "agent-1");
    for (const changed of [
      { ...receipt, agentId: "other" },
      { ...receipt, environmentId: "other" },
      { ...receipt, agentIncarnation: "other" },
      { ...receipt, evidence: "supervisor_drained" as const },
    ])
      expect(f.journal.fenceStoppedQueuedAdmission(changed)).toBe(false);
    expect(f.journal.isPreparationQueued(d.attemptId, digest, "agent-1")).toBe(true);
    expect(f.journal.fenceStoppedQueuedAdmission(receipt)).toBe(true);
    expect(f.journal.isPreparationQueued(d.attemptId, digest, "agent-1")).toBe(true);
    const reopened = new ReviewAgentJournal(f.path);
    try {
      reopened.markDrained(d.attemptId, digest, { notStarted: true }, receipt, true);
      expect(
        reopened.reconcile([{ attemptId: d.attemptId, descriptorDigest: digest }]).attempts[0]?.admissionReceipt,
      ).toMatchObject({ decision: "never_admit", closedNoResult: true });
    } finally {
      reopened.close();
    }
  } finally {
    f.cleanup();
  }
});

test("delayed stopped queue closure requires retained marker and identical stored drain", () => {
  const f = fixture();
  const d = descriptor();
  const digest = reviewAttemptDescriptorDigest(d);
  const key = { attemptId: d.attemptId, descriptorDigest: digest };
  const receipt = {
    ...key,
    environmentId: d.environmentId,
    agentId: "agent-1",
    agentIncarnation: d.agentIncarnation,
    evidence: "not_started" as const,
  };
  try {
    f.journal.prepare(d, 1, "agent-1");
    f.journal.markDrained(d.attemptId, digest, { notStarted: true }, receipt, false, true);
    expect(f.journal.fenceStoppedQueuedAdmission(receipt)).toBe(false);
    expect(f.journal.reconcile([key]).attempts[0]?.admissionReceipt).toBeUndefined();
    f.journal.requestOperatorRequeue(d.attemptId, digest, "agent-1");
    expect(f.journal.fenceStoppedQueuedAdmission({ ...receipt, agentId: "other" })).toBe(false);
    expect(f.journal.fenceStoppedQueuedAdmission({ ...receipt, environmentId: "other" })).toBe(false);
    expect(f.journal.fenceStoppedQueuedAdmission(receipt)).toBe(true);
    f.journal.closeOperatorNoResult(d.attemptId, digest, "agent-1");
    expect(f.journal.reconcile([key]).attempts[0]?.admissionReceipt).toMatchObject({
      decision: "never_admit",
      closedNoResult: true,
    });
    expect(f.journal.isPreparationQueued(d.attemptId, digest, "agent-1")).toBe(false);
  } finally {
    f.cleanup();
  }
});

test("queued preparation evidence is exact and ends before native admission", () => {
  const f = fixture();
  const agentId = "agent-1";
  const d = descriptor();
  const digest = reviewAttemptDescriptorDigest(d);
  const wrongDigest = reviewAttemptDescriptorDigest({ ...d, agentIncarnation: "boot-2" });
  try {
    f.journal.prepare(d, 2, agentId);
    const reopened = new ReviewAgentJournal(f.path);
    try {
      expect(reopened.isPreparationQueued(d.attemptId, digest, agentId)).toBe(true);
      expect(reopened.isPreparationQueued(d.attemptId, digest, "other-agent")).toBe(false);
      expectCode(() => reopened.enterPreparation(d.attemptId, wrongDigest, agentId), "identity_conflict");
      expectCode(() => reopened.enterPreparation(d.attemptId, digest, "other-agent"), "state");
      expect(reopened.isPreparationQueued(d.attemptId, digest, agentId)).toBe(true);
      reopened.enterPreparation(d.attemptId, digest, agentId);
      expect(reopened.isPreparationQueued(d.attemptId, digest, agentId)).toBe(false);
      expect(reopened.prepare(d, 2, agentId).replayed).toBe(true);
      expect(reopened.isPreparationQueued(d.attemptId, digest, agentId)).toBe(false);

      const next = descriptor("next");
      const nextDigest = reopened.prepare(next, 2, agentId).attempt.descriptorDigest;
      expect(reopened.start(next, 2).replayed).toBe(false);
      expect(reopened.isPreparationQueued(next.attemptId, nextDigest, agentId)).toBe(false);
    } finally {
      reopened.close();
    }
  } finally {
    f.cleanup();
  }
});

test("legacy preparing rows do not acquire queued preparation evidence on open or replay", () => {
  const f = fixture();
  const d = descriptor();
  try {
    const digest = f.journal.prepare(d, 1, "agent-1").attempt.descriptorDigest;
    const db = new Database(f.path, { readwrite: true });
    try {
      db.exec("DROP TABLE agent_queued_preparations");
    } finally {
      db.close();
    }
    const reopened = new ReviewAgentJournal(f.path);
    try {
      expect(reopened.prepare(d, 1, "agent-1").replayed).toBe(true);
      expect(reopened.get(d.attemptId)?.state).toBe("preparing");
      expect(reopened.isPreparationQueued(d.attemptId, digest, "agent-1")).toBe(false);
    } finally {
      reopened.close();
    }
  } finally {
    f.cleanup();
  }
});

test("a source failure keeps its first observation and explains only a drained attempt without a result", () => {
  const f = fixture();
  const d = descriptor();
  const digest = reviewAttemptDescriptorDigest(d);
  const entry = () => f.journal.reconcile([{ attemptId: d.attemptId, descriptorDigest: digest }]).attempts[0];
  try {
    expectCode(() => f.journal.recordSourceFailure(d.attemptId, digest, "unreadable", 100), "not_found");
    f.journal.prepare(d, 1, "agent-1");
    expectCode(
      () => f.journal.recordSourceFailure(d.attemptId, "0".repeat(64), "unreadable", 100),
      "identity_conflict",
    );
    f.journal.recordSourceFailure(d.attemptId, digest, "unreadable", 101);
    f.journal.recordSourceFailure(d.attemptId, digest, "failed", 102);
    const db = new Database(f.path, { readonly: true });
    try {
      expect(db.query("SELECT * FROM agent_source_failures").all()).toEqual([
        { attempt_id: d.attemptId, descriptor_digest: digest, failure: "unreadable", observed_at_ms: 101 },
      ]);
    } finally {
      db.close();
    }
    expect(entry()).toEqual({
      attemptId: d.attemptId,
      descriptorDigest: digest,
      state: "preparing",
      resultDigest: null,
    });
    f.journal.markDrained(d.attemptId, digest, { notStarted: true });
    expect(entry()).toMatchObject({ state: "drained", sourceFailure: "unreadable" });
  } finally {
    f.cleanup();
  }
});

test("a journal from before 0.5.5 records every kind of source failure", () => {
  const f = fixture();
  try {
    const db = new Database(f.path, { readwrite: true });
    db.exec(`DROP TABLE agent_source_failures;
      CREATE TABLE agent_preparation_failures (
        attempt_id TEXT PRIMARY KEY REFERENCES agent_attempts(attempt_id),
        descriptor_digest TEXT NOT NULL, stage TEXT NOT NULL, category TEXT NOT NULL, observed_at_ms INTEGER NOT NULL,
        CHECK (stage = 'source_import' AND category IN ('operation_failed','cold_retry_exhausted'))
      ) STRICT;`);
    db.close();
    const reopened = new ReviewAgentJournal(f.path);
    try {
      for (const failure of REVIEW_SOURCE_FAILURES) {
        const d = { ...descriptor(), attemptId: `attempt-${failure}`, jobId: `job-${failure}` };
        const digest = reviewAttemptDescriptorDigest(d);
        reopened.prepare(d, 4, "agent-1");
        reopened.recordSourceFailure(d.attemptId, digest, failure);
        reopened.markDrained(d.attemptId, digest, { notStarted: true });
        const page = reopened.reconcile([{ attemptId: d.attemptId, descriptorDigest: digest }]);
        expect(page.attempts[0]).toMatchObject({ sourceFailure: failure });
      }
    } finally {
      reopened.close();
    }
  } finally {
    f.cleanup();
  }
});

test("identical start is durable and never launches a second execution, including after terminal drain", () => {
  const f = fixture();
  try {
    const d = descriptor();
    const first = f.journal.start(d, 1);
    expect(first.replayed).toBe(false);
    expect(f.journal.start(d, 0)).toEqual({ replayed: true, attempt: first.attempt });
    const other = new ReviewAgentJournal(f.path);
    try {
      expect(other.start(d, 1).replayed).toBe(true);
      expect(other.occupied(d.environmentId)).toBe(1);
      other.markDrained(d.attemptId, first.attempt.descriptorDigest, drain);
      expect(other.start(d, 1).attempt.state).toBe("drained");
      expect(other.occupied(d.environmentId)).toBe(0);
    } finally {
      other.close();
    }
    expect(f.journal.get(d.attemptId)?.state).toBe("drained");
  } finally {
    f.cleanup();
  }
});

test("operator unknown closure requires its own durable original-owner provenance", () => {
  const f = fixture();
  const d = descriptor();
  const identity = {
    attemptId: d.attemptId,
    descriptorDigest: reviewAttemptDescriptorDigest(d),
    environmentId: d.environmentId,
    agentId: "agent-1",
    agentIncarnation: d.agentIncarnation,
  };
  const receipt = { ...identity, evidence: "not_started" as const };
  try {
    expect(f.journal.operatorCancelUnknown(identity, () => null)).toBeNull();
    expect(() =>
      f.journal.operatorCancelUnknown(identity, () => {
        throw new Error("crash after native commit");
      }),
    ).toThrow();
    expect(
      f.journal.reconcile([{ attemptId: identity.attemptId, descriptorDigest: identity.descriptorDigest }]).attempts[0]
        ?.state,
    ).toBe("unknown");
    expect(f.journal.operatorCancelUnknown(identity, () => receipt)).toEqual(receipt);
    const reopened = new ReviewAgentJournal(f.path);
    try {
      expect(
        reopened.operatorCancelUnknown(identity, () => {
          throw new Error("must replay");
        }),
      ).toEqual(receipt);
      expect(
        reopened.reconcile([{ attemptId: identity.attemptId, descriptorDigest: identity.descriptorDigest }])
          .attempts[0],
      ).toMatchObject({
        state: "drained",
        drainReceipt: receipt,
        admissionReceipt: { decision: "never_admit", closedNoResult: true, agentId: "agent-1" },
      });
      expect(() => reopened.start(d, 1)).toThrow();
    } finally {
      reopened.close();
    }
    const legacy = { ...identity, attemptId: "legacy" };
    expect(f.journal.cancelUnknown(legacy, () => ({ ...legacy, evidence: "not_started" }))).not.toBeNull();
    const key = { attemptId: legacy.attemptId, descriptorDigest: legacy.descriptorDigest };
    expect(f.journal.reconcile([key]).attempts[0]?.admissionReceipt).toBeUndefined();
    for (const changed of [
      { ...legacy, descriptorDigest: "f".repeat(64) },
      { ...legacy, environmentId: "other" },
      { ...legacy, agentId: "other" },
      { ...legacy, agentIncarnation: "other" },
    ])
      expect(() =>
        f.journal.operatorCancelUnknown(changed, () => {
          throw new Error("must not consult native");
        }),
      ).toThrow("identity");
    expect(
      f.journal.operatorCancelUnknown(legacy, (requireExisting) => {
        expect(requireExisting).toBe(true);
        return null;
      }),
    ).toBeNull();
    expect(f.journal.reconcile([key]).attempts[0]?.admissionReceipt).toBeUndefined();
    expect(
      f.journal.operatorCancelUnknown(legacy, (requireExisting) => {
        expect(requireExisting).toBe(true);
        return { ...legacy, evidence: "not_started" };
      }),
    ).toEqual({ ...legacy, evidence: "not_started" });
    expect(f.journal.reconcile([key]).attempts[0]?.admissionReceipt).toMatchObject({
      decision: "never_admit",
      closedNoResult: true,
    });
    expect(f.journal.operatorCancelUnknown(legacy, () => null, true)).toBeNull();
    expect(f.journal.operatorCancelUnknown(legacy, () => ({ ...legacy, evidence: "not_started" }), true)).toEqual({
      ...legacy,
      evidence: "not_started",
    });
    expect(
      f.journal.operatorCancelUnknown(
        { ...legacy, attemptId: "absent" },
        () => {
          throw new Error("must not create original evidence");
        },
        true,
      ),
    ).toBeNull();
  } finally {
    f.cleanup();
  }
});

test("hybrid physical tombstone needs matching independently verified operator native tag", () => {
  const f = fixture();
  const d = descriptor();
  const identity = {
    attemptId: d.attemptId,
    descriptorDigest: reviewAttemptDescriptorDigest(d),
    environmentId: d.environmentId,
    agentId: "agent-1",
    agentIncarnation: d.agentIncarnation,
  };
  const receipt = { ...identity, evidence: "not_started" as const };
  const key = { attemptId: identity.attemptId, descriptorDigest: identity.descriptorDigest };
  try {
    expect(f.journal.cancelUnknown(identity, () => receipt)).toEqual(receipt);
    expect(f.journal.recoverOperatorUnknown(identity, () => null)).toBeNull();
    for (const changed of [
      { ...receipt, agentId: "other" },
      { ...receipt, agentIncarnation: "other" },
      { ...receipt, descriptorDigest: "f".repeat(64) },
      { ...receipt, environmentId: "other" },
      { ...receipt, attemptId: "other" },
    ])
      expect(() => f.journal.recoverOperatorUnknown(identity, () => changed)).toThrow();
    expect(f.journal.reconcile([key]).attempts[0]?.admissionReceipt).toBeUndefined();
    expect(() => f.journal.recoverOperatorUnknown({ ...identity, agentIncarnation: "other" }, () => receipt)).toThrow();
    const known = descriptor("known-result");
    const knownDigest = reviewAttemptDescriptorDigest(known);
    f.journal.start(known, 1, Date.now(), "agent-1");
    f.journal.recordResult(resultMessage(known));
    expect(
      f.journal.recoverOperatorUnknown(
        { ...identity, attemptId: known.attemptId, descriptorDigest: knownDigest },
        () => {
          throw new Error("known result must not consult native tag");
        },
      ),
    ).toBeNull();
    expect(f.journal.recoverOperatorUnknown(identity, () => receipt)).toEqual(receipt);
    const reopened = new ReviewAgentJournal(f.path);
    try {
      expect(reopened.reconcile([key]).attempts[0]?.admissionReceipt).toMatchObject({
        decision: "never_admit",
        closedNoResult: true,
      });
    } finally {
      reopened.close();
    }
  } finally {
    f.cleanup();
  }
});

test("cancel-unknown never replaces known journal work or admits a fenced identity", () => {
  const f = fixture();
  try {
    const d = descriptor();
    const identity = {
      attemptId: d.attemptId,
      descriptorDigest: reviewAttemptDescriptorDigest(d),
      environmentId: d.environmentId,
      agentId: "agent",
      agentIncarnation: d.agentIncarnation,
    };
    const receipt = { ...identity, evidence: "not_started" as const };
    let calls = 0;
    expect(
      f.journal.cancelUnknown(identity, () => {
        calls++;
        return null;
      }),
    ).toBeNull();
    expect(
      f.journal.reconcile([{ attemptId: identity.attemptId, descriptorDigest: identity.descriptorDigest }]).attempts[0]
        ?.state,
    ).toBe("unknown");
    expect(
      f.journal.cancelUnknown(identity, () => {
        calls++;
        return receipt;
      }),
    ).toEqual(receipt);
    expect(
      f.journal.cancelUnknown(identity, () => {
        throw new Error("Must replay durable fence");
      }),
    ).toEqual(receipt);
    expect(calls).toBe(2);
    expect(() => f.journal.prepare(d, 1, "agent-1")).toThrow("permanently closed");
    expect(() => f.journal.start(d, 1)).toThrow("permanently closed");
    const reopened = new ReviewAgentJournal(f.path);
    try {
      const recovered = reopened.reconcile([
        { attemptId: identity.attemptId, descriptorDigest: identity.descriptorDigest },
      ]).attempts[0];
      expect(recovered).toMatchObject({ state: "drained", drainReceipt: receipt });
      expect(recovered?.admissionReceipt).toBeUndefined();
      expect(() => reopened.start(d, 1)).toThrow("permanently closed");
    } finally {
      reopened.close();
    }
    for (const state of ["preparing", "running", "drained"] as const) {
      const known = descriptor(`known-${state}`);
      const admitted = state === "preparing" ? f.journal.prepare(known, 3, "agent-1") : f.journal.start(known, 3);
      if (state === "drained") f.journal.markDrained(known.attemptId, admitted.attempt.descriptorDigest, drain);
      const before = f.journal.get(known.attemptId);
      expect(
        f.journal.cancelUnknown(
          { ...identity, attemptId: known.attemptId, descriptorDigest: admitted.attempt.descriptorDigest },
          () => {
            throw new Error("Cannot fence known work");
          },
        ),
      ).toBeNull();
      expect(f.journal.get(known.attemptId)).toEqual(before);
    }
  } finally {
    f.cleanup();
  }
});

test("opaque repository identity, exact enterprise PR URL and SHA-256 tips survive journal reopen", () => {
  const f = fixture();
  try {
    const d = { ...descriptor(), headSha: "a".repeat(64), baseSha: "b".repeat(64) };
    f.journal.start(d, 1);
    const reopened = new ReviewAgentJournal(f.path);
    try {
      expect(reopened.get(d.attemptId)?.descriptor).toEqual(d);
      expect(reopened.start(d, 1).replayed).toBe(true);
    } finally {
      reopened.close();
    }
  } finally {
    f.cleanup();
  }
});

test("same attempt token cannot change admitted identity, commits, owner, or limits", () => {
  const f = fixture();
  try {
    const d = descriptor();
    f.journal.start(d, 1);
    for (const changed of [
      { ...d, headSha: "f".repeat(40) },
      { ...d, baseSha: "f".repeat(40) },
      { ...d, environmentId: "ssh-2" },
      { ...d, agentIncarnation: "boot-2" },
      { ...d, repositoryId: "different-opaque-controller-id" },
      { ...d, pullRequestUrl: "https://github.other.example/acme/widgets/pull/23" },
      { ...d, pullRequestUrl: "https://github.example/acme/widgets/pull/24" },
      { ...d, admissionDigest: "f".repeat(64) },
      { ...d, policyDigest: "f".repeat(64) },
      { ...d, admittedContext: "changed", contextDigest: sha256Hex("changed") },
      { ...d, limits: { ...d.limits, timeoutMs: 1 } },
    ])
      expectCode(() => f.journal.start(changed, 1), "identity_conflict");
    expect(f.journal.occupied("ssh-1")).toBe(1);
    expect(f.journal.occupied("ssh-2")).toBe(0);
  } finally {
    f.cleanup();
  }
});

test("lowering lanes, disconnect, cancellation, and elapsed time never imply drain", () => {
  const f = fixture();
  try {
    const first = descriptor("one");
    const second = descriptor("two");
    f.journal.start(first, 2);
    f.journal.start(second, 2);
    const digest = reviewAttemptDescriptorDigest(first);
    expectCode(() => f.journal.start(descriptor("three"), 1), "capacity");
    expect(f.journal.cancel(first.attemptId, digest).state).toBe("cancelling");
    expect(f.journal.cancel(first.attemptId, digest).state).toBe("cancelling");
    expect(f.journal.markUnresolved(first.attemptId, digest).state).toBe("unresolved");
    expect(f.journal.occupied("ssh-1")).toBe(2);
    expectCode(() => f.journal.start(descriptor("three"), 2, Number.MAX_SAFE_INTEGER), "capacity");
    expectCode(
      () => f.journal.markDrained(first.attemptId, digest, { waitpidEchild: true, outputEof: false } as never),
      "state",
    );
    expectCode(
      () => f.journal.markDrained(first.attemptId, digest, { waitpidEchild: false, outputEof: true } as never),
      "state",
    );
    f.journal.markDrained(first.attemptId, digest, drain);
    f.journal.markDrained(first.attemptId, digest, drain);
    expect(f.journal.occupied("ssh-1")).toBe(1);
    expectCode(() => f.journal.start(descriptor("three"), 1), "capacity");
    expect(f.journal.start(descriptor("three"), 2).replayed).toBe(false);
    expect(f.journal.start(descriptor("another-host", "ssh-2"), 1).replayed).toBe(false);
  } finally {
    f.cleanup();
  }
});

test("positive not-started proof releases prelaunch occupancy without pretending a supervisor existed", () => {
  const f = fixture();
  try {
    const d = descriptor();
    const digest = reviewAttemptDescriptorDigest(d);
    f.journal.start(d, 1);
    for (const proof of [{}, { notStarted: false }, { notStarted: true, outputEof: true }, { waitpidEchild: true }])
      expectCode(() => f.journal.markDrained(d.attemptId, digest, proof as never), "state");
    expect(f.journal.occupied(d.environmentId)).toBe(1);
    expect(f.journal.markDrained(d.attemptId, digest, { notStarted: true }).state).toBe("drained");
    expect(f.journal.occupied(d.environmentId)).toBe(0);
    expect(f.journal.start(d, 1).replayed).toBe(true);
  } finally {
    f.cleanup();
  }
});

test("result candidate spool survives reconnect; ACK clears bytes but not occupancy or replay fences", () => {
  const f = fixture();
  try {
    const d = descriptor();
    f.journal.start(d, 1);
    const message = resultMessage(d);
    expect(f.journal.recordResult(message).replayed).toBe(false);
    expect(f.journal.recordResult(message).replayed).toBe(true);
    const reopened = new ReviewAgentJournal(f.path);
    try {
      expect(reopened.pendingResults()).toEqual([message]);
      expect(reopened.pendingResults("other-environment")).toEqual([]);
      expectCode(() => reopened.recordResult(resultMessage(d, "conflicting terminal output")), "result_conflict");
      expectCode(
        () => reopened.acknowledgeResult(d.attemptId, message.descriptorDigest, "0".repeat(64)),
        "result_conflict",
      );
      expectCode(() => reopened.recordResult({ ...message, agentIncarnation: "boot-2" }), "identity_conflict");
      const accepted = reopened.acknowledgeResult(d.attemptId, message.descriptorDigest, message.resultDigest);
      expect(accepted.result).toBeNull();
      expect(accepted.resultAcknowledged).toBe(true);
      expect(reopened.acknowledgeResult(d.attemptId, message.descriptorDigest, message.resultDigest)).toEqual(accepted);
      expect(reopened.pendingResults()).toEqual([]);
      expect(reopened.occupied(d.environmentId)).toBe(1);
      expectCode(() => reopened.start(descriptor("next"), 1), "capacity");
      expect(reopened.recordResult(message)).toEqual({ replayed: true, attempt: accepted });
      expect(reopened.pendingResults()).toEqual([]);
      expectCode(() => reopened.recordResult(resultMessage(d, "late conflict after ACK")), "result_conflict");
      reopened.markDrained(d.attemptId, message.descriptorDigest, drain);
      expect(reopened.start(descriptor("next"), 1).replayed).toBe(false);
    } finally {
      reopened.close();
    }
  } finally {
    f.cleanup();
  }
});

test("drain before result ACK frees only the lane; retained payload remains recoverable", () => {
  const f = fixture();
  try {
    const d = descriptor();
    f.journal.start(d, 1);
    const message = resultMessage(d);
    f.journal.recordResult(message);
    f.journal.markDrained(d.attemptId, message.descriptorDigest, drain);
    expect(f.journal.pendingResults()).toEqual([message]);
    expect(f.journal.start(descriptor("next"), 1).replayed).toBe(false);
    expectCode(() => f.journal.cancel(d.attemptId, "0".repeat(64)), "identity_conflict");
    expect(f.journal.cancel(d.attemptId, message.descriptorDigest).state).toBe("drained");
  } finally {
    f.cleanup();
  }
});

test("expired unacknowledged results stop admission instead of being silently deleted", () => {
  const f = fixture();
  try {
    const d = descriptor();
    const message = resultMessage(d);
    f.journal.start(d, 1, 1_000);
    f.journal.recordResult(message, 1_000);
    f.journal.markDrained(d.attemptId, message.descriptorDigest, drain);
    expectCode(() => f.journal.start(descriptor("next"), 1, 1_000 + REVIEW_AGENT_RESULT_RETENTION_MS), "spool_expired");
    expect(f.journal.pendingResults()).toEqual([message]);
    f.journal.acknowledgeResult(d.attemptId, message.descriptorDigest, message.resultDigest);
    expect(f.journal.start(descriptor("next"), 1, 1_000 + REVIEW_AGENT_RESULT_RETENTION_MS).replayed).toBe(false);
  } finally {
    f.cleanup();
  }
});

test("per-attempt output budget is enforced before candidate persistence", () => {
  const f = fixture();
  try {
    const d = { ...descriptor(), limits: { ...descriptor().limits, outputBytes: 1 } };
    f.journal.start(d, 1);
    expectCode(() => f.journal.recordResult(resultMessage(d)), "state");
    expect(f.journal.get(d.attemptId)?.resultDigest).toBeNull();
    expect(f.journal.pendingResults()).toEqual([]);
    expect(f.journal.occupied(d.environmentId)).toBe(1);
  } finally {
    f.cleanup();
  }
});

test("committed result spool survives the owning process exiting without journal close", async () => {
  const f = fixture();
  try {
    const d = descriptor();
    const message = resultMessage(d);
    const module = new URL("../src/runtime/review-agent-journal.ts", import.meta.url).pathname;
    const source = `import {ReviewAgentJournal} from ${JSON.stringify(module)};
      const j=new ReviewAgentJournal(process.env.JOURNAL_PATH);
      j.start(JSON.parse(process.env.DESCRIPTOR),1);
      j.recordResult(JSON.parse(process.env.RESULT));
      process.exit(0);`;
    const child = Bun.spawn([process.execPath, "--eval", source], {
      env: { ...process.env, JOURNAL_PATH: f.path, DESCRIPTOR: JSON.stringify(d), RESULT: JSON.stringify(message) },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    const recovered = new ReviewAgentJournal(f.path);
    try {
      expect(recovered.pendingResults()).toEqual([message]);
      expect(recovered.start(d, 1).replayed).toBe(true);
      expect(recovered.occupied(d.environmentId)).toBe(1);
    } finally {
      recovered.close();
    }
  } finally {
    f.cleanup();
  }
});

test("reconcile is read-only, exposes unresolved and retained results, and rejects conflicting identities", () => {
  const f = fixture();
  try {
    const d = descriptor();
    const message = resultMessage(d);
    f.journal.start(d, 1, 1000);
    f.journal.markUnresolved(d.attemptId, message.descriptorDigest);
    f.journal.recordResult(message);
    const known = { attemptId: d.attemptId, descriptorDigest: message.descriptorDigest };
    const unknown = { attemptId: "unknown", descriptorDigest: "0".repeat(64) };
    expect(f.journal.reconcile([known, unknown])).toEqual({
      version: 1,
      type: "reconcile_ack",
      attempts: [
        {
          ...known,
          state: "unresolved",
          resultDigest: message.resultDigest,
          executionClock: { startedAtMs: 1000, durationMs: 60000, deadlineMs: 61000 },
        },
        { ...unknown, state: "unknown", resultDigest: null },
      ],
    });
    expect(f.journal.occupied(d.environmentId)).toBe(1);
    expectCode(() => f.journal.reconcile([{ ...known, descriptorDigest: "0".repeat(64) }]), "identity_conflict");
    expectCode(() => f.journal.cancel("unknown", unknown.descriptorDigest), "not_found");
  } finally {
    f.cleanup();
  }
});

test("only fresh incarnation-bound supervisor evidence is journaled as a heartbeat", () => {
  const f = fixture();
  try {
    const d = descriptor();
    f.journal.start(d, 1);
    const heartbeat = {
      version: 1,
      type: "heartbeat",
      attemptId: d.attemptId,
      descriptorDigest: reviewAttemptDescriptorDigest(d),
      agentIncarnation: d.agentIncarnation,
      supervisorSequence: 2,
      authorizationRemainingMs: 1000,
    } as const;
    expect(f.journal.heartbeat(heartbeat).supervisorSequence).toBe(2);
    expect(f.journal.heartbeat(heartbeat).supervisorSequence).toBe(2);
    expectCode(() => f.journal.heartbeat({ ...heartbeat, supervisorSequence: 1 }), "state");
    expectCode(() => f.journal.heartbeat({ ...heartbeat, authorizationRemainingMs: 999 }), "state");
    expectCode(() => f.journal.heartbeat({ ...heartbeat, agentIncarnation: "boot-2" }), "state");
    expect(f.journal.heartbeat({ ...heartbeat, supervisorSequence: 3 }).authorizationRemainingMs).toBe(1000);
    f.journal.markDrained(d.attemptId, heartbeat.descriptorDigest, drain);
    expectCode(() => f.journal.heartbeat({ ...heartbeat, supervisorSequence: 4 }), "state");
  } finally {
    f.cleanup();
  }
});

test("maximum 32-lane environments work, and result reservations backpressure instead of overcommitting spool", () => {
  const f = fixture();
  try {
    for (let i = 0; i < 64; i++) f.journal.start(descriptor(`claim-${i}`, i < 32 ? "host-one" : "host-two"), 32);
    expect(f.journal.occupied("host-one")).toBe(32);
    expect(f.journal.occupied("host-two")).toBe(32);
    expectCode(() => f.journal.start(descriptor("overflow", "host-three"), 1), "spool_capacity");
    const d = descriptor("claim-0", "host-one");
    f.journal.markDrained(d.attemptId, reviewAttemptDescriptorDigest(d), drain);
    expect(f.journal.start(descriptor("overflow", "host-three"), 1).replayed).toBe(false);
    for (const invalid of [-1, 0.5, 33]) expect(() => f.journal.start(descriptor("bad-limit"), invalid)).toThrow();
  } finally {
    f.cleanup();
  }
});

test("independent processes cannot exceed the transactional per-environment lane limit", async () => {
  const f = fixture();
  try {
    const module = new URL("../src/runtime/review-agent-journal.ts", import.meta.url).pathname;
    const source = `import {ReviewAgentJournal} from ${JSON.stringify(module)};
      const j=new ReviewAgentJournal(process.env.JOURNAL_PATH);
      try { j.start(JSON.parse(process.env.DESCRIPTOR),3); console.log("accepted"); }
      catch(e) { if(e.code!=="capacity") throw e; console.log("full"); }
      j.close();`;
    const children = Array.from({ length: 8 }, (_, n) =>
      Bun.spawn([process.execPath, "--eval", source], {
        env: { ...process.env, JOURNAL_PATH: f.path, DESCRIPTOR: JSON.stringify(descriptor(`concurrent-${n}`)) },
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const results = await Promise.all(
      children.map(async (child) => ({
        stdout: await new Response(child.stdout).text(),
        stderr: await new Response(child.stderr).text(),
        code: await child.exited,
      })),
    );
    for (const result of results) {
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
    }
    expect(results.filter((result) => result.stdout.trim() === "accepted")).toHaveLength(3);
    expect(results.filter((result) => result.stdout.trim() === "full")).toHaveLength(5);
    expect(f.journal.occupied("ssh-1")).toBe(3);
  } finally {
    f.cleanup();
  }
});

test("one-time extension grant replays exactly, exposes inventory, and preserves the original clock", () => {
  const f = fixture();
  try {
    const d = descriptor();
    const digest = reviewAttemptDescriptorDigest(d);
    f.journal.start(d, 1, 1000);
    const grant = {
      version: 1,
      type: "extension_grant",
      attemptId: d.attemptId,
      descriptorDigest: digest,
      agentIncarnation: d.agentIncarnation,
      nonce: "nonce-1",
      producerSeq: 4,
      milestoneSeq: 2,
      grantId: "grant-1",
      extensionMs: 1_800_000,
    } as const;
    const receipt = f.journal.applyExtensionGrant(grant, 62_000);
    expect(receipt).toEqual({
      grantId: "grant-1",
      attemptId: d.attemptId,
      descriptorDigest: digest,
      agentIncarnation: d.agentIncarnation,
      nonce: "nonce-1",
      producerSeq: 4,
      milestoneSeq: 2,
      extensionMs: 1_800_000,
      softDeadlineMs: 61_000,
      extensionDeadlineMs: 1_861_000,
      grantedAtMs: 62_000,
    });
    expect(f.journal.applyExtensionGrant(grant, 70_000)).toEqual(receipt);
    expect(f.journal.extensionGrant(d.attemptId, digest)).toEqual(receipt);
    expect(f.journal.executionClock(d.attemptId, digest)).toEqual({
      startedAtMs: 1000,
      durationMs: 60_000,
      deadlineMs: 61_000,
    });
    expect(f.journal.effectiveExecutionClock(d.attemptId, digest)).toEqual({
      startedAtMs: 1000,
      durationMs: 1_860_000,
      deadlineMs: 1_861_000,
    });
    expect(
      f.journal.reconcile([{ attemptId: d.attemptId, descriptorDigest: digest }]).attempts[0]?.extensionGrant,
    ).toEqual({
      attemptId: d.attemptId,
      descriptorDigest: digest,
      agentIncarnation: d.agentIncarnation,
      nonce: "nonce-1",
      producerSeq: 4,
      milestoneSeq: 2,
      grantId: "grant-1",
      extensionMs: 1_800_000,
    });
    const ack = { ...grant, type: "extension_ack" as const };
    expect(f.journal.acknowledgeExtensionGrant(ack)).toEqual(receipt);
    expectCode(() => f.journal.applyExtensionGrant({ ...grant, grantId: "grant-2" }, 62_000), "identity_conflict");
    expectCode(() => f.journal.applyExtensionGrant({ ...grant, producerSeq: 5 }, 62_000), "identity_conflict");
    expectCode(() => f.journal.acknowledgeExtensionGrant({ ...ack, grantId: "grant-3" }), "identity_conflict");
    expect(f.journal.extensionRejections(d.attemptId, digest).map((row) => row.reason)).toEqual([
      "extension_already_applied",
      "extension_already_applied",
      "identity_conflict",
    ]);
  } finally {
    f.cleanup();
  }
});

test("extension grant rejects expired hold, terminal attempts, mismatched identity and stale authorization with bounded records", () => {
  const f = fixture();
  try {
    // The rejected attempts still own their lanes until independently drained.
    const laneLimit = 5;
    const baseFor = (d: ReviewAttemptDescriptor) => ({
      version: 1 as const,
      type: "extension_grant" as const,
      attemptId: d.attemptId,
      descriptorDigest: reviewAttemptDescriptorDigest(d),
      agentIncarnation: d.agentIncarnation,
      nonce: "nonce-1",
      producerSeq: 1,
      milestoneSeq: 1,
      grantId: `grant-${d.attemptId}`,
      extensionMs: 1_800_000,
    });
    const late = descriptor("late");
    f.journal.start(late, laneLimit, 1000);
    expectCode(() => f.journal.applyExtensionGrant(baseFor(late), 61_000 + 15_001), "state");
    expect(f.journal.extensionGrant(late.attemptId, baseFor(late).descriptorDigest)).toBeNull();
    expect(f.journal.extensionRejections(late.attemptId, baseFor(late).descriptorDigest)[0]?.reason).toBe(
      "decision_window_expired",
    );

    const drained = descriptor("drained-extension");
    f.journal.start(drained, laneLimit, 1000);
    f.journal.markDrained(drained.attemptId, baseFor(drained).descriptorDigest, { notStarted: true });
    expectCode(() => f.journal.applyExtensionGrant(baseFor(drained), 62_000), "state");
    expect(f.journal.extensionRejections(drained.attemptId, baseFor(drained).descriptorDigest)[0]?.reason).toBe(
      "terminal",
    );

    const mismatched = descriptor("mismatched-extension");
    f.journal.start(mismatched, laneLimit, 1000);
    expectCode(
      () => f.journal.applyExtensionGrant({ ...baseFor(mismatched), agentIncarnation: "boot-2" }, 62_000),
      "identity_conflict",
    );
    expectCode(
      () => f.journal.applyExtensionGrant({ ...baseFor(mismatched), extensionMs: 1_900_000 }, 62_000),
      "state",
    );

    const unauthorized = descriptor("unauthorized-extension");
    f.journal.start(unauthorized, laneLimit, 1000);
    f.journal.heartbeat({
      version: 1,
      type: "heartbeat",
      attemptId: unauthorized.attemptId,
      descriptorDigest: baseFor(unauthorized).descriptorDigest,
      agentIncarnation: unauthorized.agentIncarnation,
      supervisorSequence: 1,
      authorizationRemainingMs: 0,
    });
    expectCode(() => f.journal.applyExtensionGrant(baseFor(unauthorized), 62_000), "state");
    expect(
      f.journal.extensionRejections(unauthorized.attemptId, baseFor(unauthorized).descriptorDigest)[0]?.reason,
    ).toBe("authorization_expired");

    const unapplied = descriptor("ack-without-grant");
    f.journal.start(unapplied, laneLimit, 1000);
    expectCode(() => f.journal.acknowledgeExtensionGrant({ ...baseFor(unapplied), type: "extension_ack" }), "state");
    expect(f.journal.extensionRejections(unapplied.attemptId, baseFor(unapplied).descriptorDigest)[0]?.reason).toBe(
      "not_applied",
    );

    const bounded = descriptor("bounded-rejections");
    f.journal.start(bounded, laneLimit, 1000);
    for (let index = 0; index < 10; index++) {
      expectCode(
        () =>
          f.journal.applyExtensionGrant(
            { ...baseFor(bounded), agentIncarnation: "boot-2", grantId: `bad-${index}` },
            62_000,
          ),
        "identity_conflict",
      );
    }
    expect(f.journal.extensionRejections(bounded.attemptId, baseFor(bounded).descriptorDigest)).toHaveLength(8);
  } finally {
    f.cleanup();
  }
});

test("journal rejects links, public files, volatile storage and the controller database", () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "parang-agent-journal-guards-")));
  try {
    expect(() => new ReviewAgentJournal(":memory:")).toThrow("durable");
    const otherPath = join(directory, "controller.sqlite");
    const controller = new Database(otherPath);
    controller.exec("CREATE TABLE authoritative_queue(id TEXT PRIMARY KEY)");
    controller.close();
    chmodSync(otherPath, 0o600);
    expect(() => new ReviewAgentJournal(otherPath)).toThrow("non-agent");
    const verify = new Database(otherPath);
    expect(verify.query("SELECT name FROM sqlite_master WHERE name='agent_attempts'").get()).toBeNull();
    verify.close();
    const link = join(directory, "linked.sqlite");
    symlinkSync(otherPath, link);
    expect(() => new ReviewAgentJournal(link)).toThrow("private");
    chmodSync(otherPath, 0o644);
    expect(() => new ReviewAgentJournal(otherPath)).toThrow("private");
    chmodSync(directory, 0o755);
    expect(() => new ReviewAgentJournal(join(directory, "other.sqlite"))).toThrow("directory");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
