import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../src/contracts/canonical.js";
import { AgentWorktreeCustody, agentWorktreeMarkerName } from "../src/runtime/agent-worktree-custody.js";
import type { ReviewAgentAttempt } from "../src/runtime/review-agent-journal.js";
import {
  agentWorktreeMarker,
  type ReviewAttemptDescriptor,
  type ReviewWorktreeReleaseMessage,
  reviewAgentResultDigest,
  reviewAttemptDescriptorDigest,
} from "../src/runtime/review-agent-protocol.js";

function fixture(environmentId = "ssh-one", disposition: "normal_success" | "operator_hold" = "normal_success") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "parang-host-custody-")));
  chmodSync(root, 0o700);
  const descriptor: ReviewAttemptDescriptor = {
    attemptId: "claim-one",
    jobId: "job-one",
    environmentId,
    agentIncarnation: "boot-one",
    repositoryId: "repo-one",
    pullRequestUrl: "https://github.com/acme/widget/pull/1",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    admissionDigest: "c".repeat(64),
    contextDigest: sha256Hex("context"),
    admittedContext: "context",
    policyDigest: "d".repeat(64),
    runtimeDigest: "e".repeat(64),
    preset: "review",
    deadlineMs: 1_800_000_000_000,
    limits: { timeoutMs: 60_000, outputBytes: 131_072, authorizationMs: 60_000 },
  };
  const attempt: ReviewAgentAttempt = {
    descriptor,
    descriptorDigest: reviewAttemptDescriptorDigest(descriptor),
    state: "drained",
    result: null,
    resultDigest: null,
    resultAcknowledged: false,
    supervisorSequence: 1,
    authorizationRemainingMs: 0,
  };
  const checkout = join(root, "workspaces", descriptor.attemptId);
  mkdirSync(join(checkout, ".git"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(checkout, ".git", agentWorktreeMarkerName),
    agentWorktreeMarker(environmentId, descriptor.attemptId, attempt.descriptorDigest),
    { mode: 0o600 },
  );
  writeFileSync(join(checkout, "retained.txt"), "operator evidence");
  const ledgerPath = join(root, "supervisors.sqlite");
  const ledger = new Database(ledgerPath, { create: true, strict: true });
  chmodSync(ledgerPath, 0o600);
  ledger.exec(
    "CREATE TABLE controller_worktree_executions_v1(id TEXT PRIMARY KEY,attempt_id TEXT NOT NULL,state TEXT NOT NULL)",
  );
  ledger
    .query("INSERT INTO controller_worktree_executions_v1 VALUES ('execution',?,'DRAINED')")
    .run(descriptor.attemptId);
  const open = (agentIncarnation = "boot-one") =>
    new AgentWorktreeCustody({ runtimeRoot: root, environmentId, agentIncarnation });
  const helper = open();
  const evidence = join(root, "evidence", descriptor.attemptId);
  mkdirSync(evidence, { mode: 0o700 });
  writeFileSync(join(evidence, "object"), "immutable evidence", { mode: 0o600 });
  // A direct preparation also leaves its ownership marker; release must remove it with the rest.
  writeFileSync(join(evidence, ".direct-owner"), "reservation", { mode: 0o600 });
  const otherEvidence = join(root, "evidence", "another-attempt");
  mkdirSync(otherEvidence, { mode: 0o700 });
  writeFileSync(join(otherEvidence, "object"), "other attempt", { mode: 0o600 });
  const cache = join(root, "shared-cache");
  mkdirSync(cache, { mode: 0o700 });
  linkSync(join(evidence, "object"), join(cache, "object"));
  const custody = helper.getCustody(attempt, disposition)!;
  const request: ReviewWorktreeReleaseMessage = {
    version: 1,
    type: "worktree_release",
    environmentId,
    agentIncarnation: "boot-one",
    attemptId: descriptor.attemptId,
    descriptorDigest: attempt.descriptorDigest,
    markerDigest: custody.markerDigest,
    requestId: "release-one",
  };
  return { root, checkout, evidence, otherEvidence, cache, attempt, helper, ledger, request, open };
}

const successfulResult = {
  category: "analysis_completed" as const,
  analysis: "sealed analysis",
  diagnostic: "",
  sourceDigest: "1".repeat(64),
  synthesisDigest: "2".repeat(64),
};

function successfulAttempt(attempt: ReviewAgentAttempt): ReviewAgentAttempt & { readonly resultDigest: string } {
  return { ...attempt, result: successfulResult, resultDigest: reviewAgentResultDigest(successfulResult) };
}

test("custody policy predates the result and survives ACK byte removal and restart", () => {
  const f = fixture();
  let reopened: AgentWorktreeCustody | undefined;
  try {
    const running = f.helper.getCustody({ ...f.attempt, state: "running" })!;
    expect(running).toMatchObject({ custodyDisposition: "normal_success", drained: false });
    expect(running).not.toHaveProperty("resultDigest");
    const completed = successfulAttempt(f.attempt);
    const reported = f.helper.getCustody(completed)!;
    expect(reported).toMatchObject({ custodyDisposition: "normal_success", resultDigest: completed.resultDigest });
    expect(existsSync(f.checkout)).toBeTrue();
    expect(existsSync(f.evidence)).toBeTrue();
    const acknowledged = { ...completed, result: null, resultAcknowledged: true };
    expect(f.helper.getCustody(acknowledged)).toEqual(reported);
    f.helper.close();
    reopened = f.open("boot-two");
    expect(reopened.getCustody(acknowledged)).toEqual({ ...reported, agentIncarnation: "boot-two" });
    expect(readFileSync(join(f.checkout, ".git", agentWorktreeMarkerName), "utf8")).toBe(
      agentWorktreeMarker("ssh-one", f.attempt.descriptor.attemptId, f.attempt.descriptorDigest),
    );
  } finally {
    if (reopened) reopened.close();
    else f.helper.close();
    f.ledger.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

for (const legacy of [false, true]) {
  test(`${legacy ? "legacy ambiguous" : "explicit operator hold"} custody is never promoted by success or restart`, () => {
    const f = fixture("ssh-one", "operator_hold");
    let reopened: AgentWorktreeCustody | undefined;
    try {
      f.helper.close();
      if (legacy) {
        const state = new Database(join(f.root, "worktree-custody.sqlite"), { strict: true });
        state.exec(
          "ALTER TABLE worktrees DROP COLUMN custody_disposition; ALTER TABLE worktrees DROP COLUMN result_digest",
        );
        state.close();
      }
      reopened = f.open("boot-two");
      const report = reopened.getCustody(successfulAttempt(f.attempt))!;
      if (legacy) expect(report).not.toHaveProperty("custodyDisposition");
      else expect(report.custodyDisposition).toBe("operator_hold");
      expect(existsSync(f.checkout)).toBeTrue();
      expect(existsSync(f.evidence)).toBeTrue();
      reopened.close();
      reopened = f.open("boot-three");
      expect(reopened.getCustody(f.attempt)).toEqual({ ...report, agentIncarnation: "boot-three" });
    } finally {
      reopened?.close();
      f.ledger.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  });
}

test("custody success identity is set once and failed or unresolved custody is not success proof", async () => {
  const f = fixture();
  try {
    const failed = {
      ...f.attempt,
      result: {
        category: "environment_fault" as const,
        analysis: null,
        diagnostic: "failed",
        sourceDigest: null,
        synthesisDigest: null,
      },
    };
    for (const state of ["drained", "unresolved"] as const)
      expect(f.helper.getCustody({ ...failed, state })).not.toHaveProperty("resultDigest");
    expect(existsSync(f.evidence)).toBeTrue();
    const completed = successfulAttempt(f.attempt);
    f.helper.getCustody(completed);
    const changed = { ...successfulResult, analysis: "other result" };
    expect(() =>
      f.helper.getCustody({ ...completed, result: changed, resultDigest: reviewAgentResultDigest(changed) }),
    ).toThrow("identity changed");
    expect(f.helper.getCustody({ ...completed, result: null })?.resultDigest).toBe(completed.resultDigest);
    // Conditional policy does not prevent a controller-authorized operator
    // release after failure; positive drain and marker verification still apply.
    expect(await f.helper.release(f.request, failed)).toMatchObject({ outcome: "reclaimed", drained: true });
  } finally {
    f.helper.close();
    f.ledger.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("host release is serialized and replays the persisted outcome after ACK loss and restart", async () => {
  const f = fixture();
  let reopened: AgentWorktreeCustody | undefined;
  try {
    const [first, repeated] = await Promise.all([
      f.helper.release(f.request, f.attempt),
      f.helper.release(f.request, f.attempt),
    ]);
    expect(first).toMatchObject({ outcome: "reclaimed", drained: true, requestId: f.request.requestId });
    expect(repeated).toEqual(first);
    expect(existsSync(f.checkout)).toBeFalse();
    expect(existsSync(f.evidence)).toBeFalse();
    expect(readFileSync(join(f.cache, "object"), "utf8")).toBe("immutable evidence");
    expect(readFileSync(join(f.otherEvidence, "object"), "utf8")).toBe("other attempt");
    f.helper.close();
    reopened = f.open("boot-two");
    expect(await reopened.release({ ...f.request, agentIncarnation: "boot-two" }, f.attempt)).toEqual({
      ...first,
      agentIncarnation: "boot-two",
    });
    expect(await reopened.release(f.request, f.attempt)).toMatchObject({ outcome: "refused", drained: false });
    expect(reopened.getCustody(f.attempt)).toBeNull();
  } finally {
    if (reopened) reopened.close();
    else f.helper.close();
    f.ledger.close();
    rmSync(f.root, { recursive: true, force: true });
  }
});

for (const failure of [
  "running",
  "open-supervisor",
  "marker",
  "marker-symlink",
  "partial-checkout",
  "wrong-environment",
  "wrong-incarnation",
  "wrong-digest",
] as const) {
  test(`host release preserves custody on ${failure}`, async () => {
    const f = fixture();
    try {
      let attempt = f.attempt;
      let request = f.request;
      const marker = join(f.checkout, ".git", agentWorktreeMarkerName);
      if (failure === "running") attempt = { ...attempt, state: "running" };
      if (failure === "open-supervisor") f.ledger.exec("UPDATE controller_worktree_executions_v1 SET state='OPEN'");
      if (failure === "marker") writeFileSync(marker, "tampered");
      if (failure === "marker-symlink") {
        renameSync(marker, join(f.root, "marker"));
        symlinkSync(join(f.root, "marker"), marker);
      }
      if (failure === "partial-checkout") rmSync(marker);
      if (failure === "wrong-environment") request = { ...request, environmentId: "ssh-two" };
      if (failure === "wrong-incarnation") request = { ...request, agentIncarnation: "boot-old" };
      if (failure === "wrong-digest") request = { ...request, descriptorDigest: "f".repeat(64) };
      expect(await f.helper.release(request, attempt)).toMatchObject({ outcome: "refused" });
      expect(existsSync(join(f.checkout, "retained.txt"))).toBeTrue();
      expect(readFileSync(join(f.evidence, "object"), "utf8")).toBe("immutable evidence");
      expect(f.helper.getCustody(attempt)).not.toBeNull();
    } finally {
      f.helper.close();
      f.ledger.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  });
}

for (const crashAt of ["before-rename", "after-rename", "after-delete", "between-workspace-and-evidence"] as const) {
  test(`host resumes durable release authorization ${crashAt}`, async () => {
    const f = fixture();
    let reopened: AgentWorktreeCustody | undefined;
    try {
      f.helper.close();
      const state = new Database(join(f.root, "worktree-custody.sqlite"), { strict: true });
      const quarantineName = ".parang-release-00000000-0000-4000-8000-000000000001";
      state
        .query("UPDATE worktrees SET state='RELEASING',quarantine_name=?,release_request_id=? WHERE attempt_id=?")
        .run(quarantineName, f.request.requestId, f.request.attemptId);
      state.close();
      if (crashAt !== "before-rename") renameSync(f.checkout, join(f.root, "workspaces", quarantineName));
      if (crashAt === "after-delete" || crashAt === "between-workspace-and-evidence")
        rmSync(join(f.root, "workspaces", quarantineName), { recursive: true });
      reopened = f.open("boot-two");
      const request = { ...f.request, agentIncarnation: "boot-two" };
      const ack = await reopened.release(request, f.attempt);
      expect(ack).toMatchObject({
        outcome: crashAt === "after-delete" || crashAt === "between-workspace-and-evidence" ? "gone" : "reclaimed",
        drained: true,
      });
      expect(await reopened.release(request, f.attempt)).toEqual(ack);
      expect(existsSync(f.checkout)).toBeFalse();
      expect(existsSync(join(f.root, "workspaces", quarantineName))).toBeFalse();
      expect(existsSync(f.evidence)).toBeFalse();
      expect(readFileSync(join(f.cache, "object"), "utf8")).toBe("immutable evidence");
      expect(readFileSync(join(f.otherEvidence, "object"), "utf8")).toBe("other attempt");
    } finally {
      if (reopened) reopened.close();
      f.ledger.close();
      rmSync(f.root, { recursive: true, force: true });
    }
  });
}

test("same checkout name on another environment and path symlinks are never deleted", async () => {
  const first = fixture("ssh-one");
  const second = fixture("ssh-two");
  try {
    expect(first.request.attemptId).toBe(second.request.attemptId);
    expect(await first.helper.release(second.request, second.attempt)).toMatchObject({ outcome: "refused" });
    renameSync(first.checkout, join(first.root, "retained"));
    symlinkSync(second.checkout, first.checkout);
    expect(await first.helper.release(first.request, first.attempt)).toMatchObject({ outcome: "refused" });
    expect(existsSync(join(first.root, "retained", "retained.txt"))).toBeTrue();
    expect(existsSync(join(second.checkout, "retained.txt"))).toBeTrue();
  } finally {
    first.helper.close();
    second.helper.close();
    first.ledger.close();
    second.ledger.close();
    rmSync(first.root, { recursive: true, force: true });
    rmSync(second.root, { recursive: true, force: true });
  }
});
