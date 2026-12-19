import { expect, test } from "bun:test";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { markLocalReady } from "./fixtures/compute-environment.js";

const repositoryConfig = {
  id: "custody-repository",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  githubHost: "github.com",
  enabled: true,
  requirePassedCi: false,
};
const repository = {
  ...repositoryConfig,
  reviewConfigId: policyReviewConfigId(repositoryConfig, repositoryConfig.githubHost),
  policyDigest: gjcReviewPolicyDigest(),
};
const description = createDescriptionObservationV1({ title: "Custody", body: "Durable checkout authority" });

function runningFixture() {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.upsertRepository(repository);
  const queued = repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PASSED", undefined, {
    baseSha: "b".repeat(40),
    reviewConfigId: repository.reviewConfigId,
    policyDigest: repository.policyDigest,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
  });
  if (!queued) throw new Error("expected queued job");
  markLocalReady(repositories);
  const job = repositories.claimNextReviewJob();
  if (!job) throw new Error("expected running job");
  const identity = {
    workspaceRoot: "/var/lib/parang/workspaces",
    checkoutName: "acme-widget-pr7-g1",
    jobId: job.id,
    repositoryId: job.repositoryId,
    pullRequestNumber: job.pullRequestNumber,
    headSha: job.headSha,
    baseSha: job.baseSha,
    markerDigest: "d".repeat(64),
    claimToken: job.claimToken ?? "",
    ...(job.evidenceEpoch === undefined ? {} : { evidenceEpoch: job.evidenceEpoch }),
  };
  return { database, repositories, identity };
}

type TestCustodyState = "RESERVED" | "MATERIALIZING" | "MATERIALIZED";

function addCustodyGeneration(f: ReturnType<typeof runningFixture>, checkoutName: string, state: TestCustodyState) {
  const identity = { ...f.identity, checkoutName };
  f.repositories.controllerWorktrees.reserve(identity);
  if (state !== "RESERVED") expect(f.repositories.controllerWorktrees.beginMaterialization(identity)).toBe(true);
  if (state === "MATERIALIZED") expect(f.repositories.controllerWorktrees.markMaterialized(identity)).toBe(true);
  return identity;
}

function terminalizeJob(
  f: ReturnType<typeof runningFixture>,
  state: "COMPLETED" | "FAILED" | "CANCELLED" = "CANCELLED",
) {
  f.database.sqlite
    .query("UPDATE review_jobs SET state = ?, finished_at = ?, claim_token = NULL WHERE id = ?")
    .run(state, new Date().toISOString(), f.identity.jobId);
}

function addReviewJob(
  f: ReturnType<typeof runningFixture>,
  input: {
    readonly id: string;
    readonly repositoryId?: string;
    readonly pullRequestNumber?: number;
    readonly state: "QUEUED" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";
    readonly headSha: string;
    readonly requestedAt?: string;
  },
): void {
  const repositoryId = input.repositoryId ?? f.identity.repositoryId;
  if (repositoryId !== f.identity.repositoryId)
    f.repositories.upsertRepository({ ...repository, id: repositoryId, externalId: `${repositoryId}/widget` });
  f.database.sqlite
    .query(
      `INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      repositoryId,
      input.pullRequestNumber ?? f.identity.pullRequestNumber,
      input.headSha,
      f.identity.baseSha,
      repository.reviewConfigId,
      input.state,
      input.requestedAt ?? "2020-01-01T00:00:00.000Z",
    );
}

function addCompletedLifecycleObservation(
  f: ReturnType<typeof runningFixture>,
  staleReason: "closed" | "merged" | "merged_with_fix" | "dismissed",
  observedAt = "2099-01-01T00:00:00.000Z",
): string {
  return f.repositories.recordCompletedReviewSnapshot({
    repositoryId: f.identity.repositoryId,
    pullRequestNumber: f.identity.pullRequestNumber,
    headSha: "f".repeat(40),
    status: "STALE",
    staleReason,
    observedAt,
  });
}

function addPublicationIntent(
  f: ReturnType<typeof runningFixture>,
  suffix: string,
  intentState: "PENDING" | "DEFERRED" | "ACTIVE" | "CONFIRMED" | "ABSENT" | "RELEASED",
  actionState?: "PENDING" | "DEFERRED" | "RESERVED" | "POST_FENCED" | "AMBIGUOUS" | "RECONCILING",
  ownerJobId?: string,
  ownerJobEpoch?: string,
  scope: { readonly repositoryId?: string; readonly pullRequestNumber?: number } = {},
): void {
  const digest = suffix.repeat(64);
  const intentId = `live-cleanup-intent-${suffix}`;
  const actionKey = `pub.v2:ci_failure:APPROVED:${digest}`;
  const timestamp = new Date().toISOString();
  const headSha = suffix.repeat(40);
  const repositoryId = scope.repositoryId ?? f.identity.repositoryId;
  const pullRequestNumber = scope.pullRequestNumber ?? f.identity.pullRequestNumber;
  if (repositoryId !== f.identity.repositoryId)
    f.repositories.upsertRepository({ ...repository, id: repositoryId, externalId: `${repositoryId}/widget` });
  f.database.sqlite
    .query(
      `INSERT INTO review_publication_intents
       (id, identity_version, identity_digest, channel, repository_id, pull_request_number, head_sha, base_sha,
        verdict, evidence_epoch, review_config_id, policy_digest, observed_description_digest, projection_digest,
        description_snapshot_key, publisher_login, publisher_host, publisher_user_id,
        action_key, marker, body, body_digest, state, created_at, updated_at)
       VALUES (?, 2, ?, 'ci_failure', ?, ?, ?, ?, 'APPROVED', ?, ?, ?, ?, ?, ?, 'reviewer', 'github.com', '12345', ?, ?, 'test', ?, ?, ?, ?)`,
    )
    .run(
      intentId,
      digest,
      repositoryId,
      pullRequestNumber,
      headSha,
      f.identity.baseSha,
      "e".repeat(64),
      repository.reviewConfigId,
      "a".repeat(64),
      "b".repeat(64),
      "c".repeat(64),
      `snapshot-${suffix}`,
      actionKey,
      `<!-- parang:pub.v2:${digest} -->`,
      digest,
      intentState,
      timestamp,
      timestamp,
    );
  if (actionState === undefined) return;
  const fenced = ["POST_FENCED", "AMBIGUOUS", "RECONCILING"].includes(actionState);
  f.database.sqlite
    .query(
      `INSERT INTO action_reservations
       (id, publication_intent_id, identity_digest, repository_id, pull_request_number, head_sha, action_key, state,
        publication_target, owner_job_id, owner_job_epoch, owner_claim_token, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `live-cleanup-action-${suffix}`,
      intentId,
      digest,
      repositoryId,
      pullRequestNumber,
      headSha,
      actionKey,
      fenced ? "RESERVED" : actionState,
      null,
      ownerJobId ?? null,
      ownerJobEpoch ?? null,
      ownerJobId === undefined ? null : "other-owner-token",
      timestamp,
      timestamp,
    );
  if (fenced) {
    f.database.sqlite
      .query(
        "UPDATE action_reservations SET state = 'POST_FENCED', publication_target = 'pr_comment', publication_protocol = 'github_review_v1', post_fenced_at = ? WHERE id = ?",
      )
      .run(timestamp, `live-cleanup-action-${suffix}`);
    if (actionState !== "POST_FENCED")
      f.database.sqlite
        .query("UPDATE action_reservations SET state = ? WHERE id = ?")
        .run(actionState, `live-cleanup-action-${suffix}`);
  }
}

function addReviewRequestRecord(
  f: ReturnType<typeof runningFixture>,
  request: {
    readonly observedAt: string;
    readonly requestEpoch?: string | null;
    readonly requestedAt?: string | null;
    readonly clearedAt?: string | null;
  },
): void {
  f.database.sqlite
    .query(
      `INSERT INTO review_requests
       (repository_id, pull_request_number, head_sha, requested_at, request_epoch, source, observed_at, cleared_at)
       VALUES (?, ?, ?, ?, ?, 'poll', ?, ?)`,
    )
    .run(
      f.identity.repositoryId,
      f.identity.pullRequestNumber,
      "f".repeat(40),
      request.requestedAt ?? null,
      request.requestEpoch ?? null,
      request.observedAt,
      request.clearedAt ?? null,
    );
}

function addUnclearedReviewRequest(f: ReturnType<typeof runningFixture>, observedAt: string): void {
  addReviewRequestRecord(f, { observedAt, requestEpoch: observedAt, requestedAt: observedAt });
}

function liveFixture(
  checkoutName = "acme-widget-pr7-live",
  state: TestCustodyState = "MATERIALIZED",
  jobState: "COMPLETED" | "FAILED" | "CANCELLED" = "CANCELLED",
) {
  const f = runningFixture();
  const identity = addCustodyGeneration(f, checkoutName, state);
  terminalizeJob(f, jobState);
  return { f, identity };
}

test("certified NOT_STARTED settles only its exact execution without restoring a stale owner's authority", () => {
  const f = runningFixture();
  try {
    const custody = f.repositories.controllerWorktrees;
    custody.reserve(f.identity);
    expect(custody.beginMaterialization(f.identity)).toBe(true);
    const first = custody.beginExecution(f.identity);
    const second = custody.beginExecution(f.identity);
    expect(custody.recordExecutionNotStarted({ ...f.identity, claimToken: "wrong" }, first)).toBe(false);
    expect(custody.recordExecutionNotStarted({ ...f.identity, checkoutName: "wrong" }, first)).toBe(false);
    expect(custody.recordExecutionNotStarted(f.identity, "unrelated")).toBe(false);
    expect(custody.recordExecutionNotStarted(f.identity, first)).toBe(true);
    expect(custody.recordExecutionNotStarted(f.identity, first)).toBe(true);
    expect(custody.hasExecutionDrainProof(f.identity.workspaceRoot, f.identity.checkoutName)).toBe(false);
    f.database.sqlite.query("UPDATE review_jobs SET claim_token = 'successor' WHERE id = ?").run(f.identity.jobId);
    expect(custody.recordExecutionNotStarted(f.identity, second)).toBe(true);
    expect(custody.claimOwnerCleanup(f.identity)).toBeUndefined();
    terminalizeJob(f);
    expect(custody.claimTerminalCleanup(f.identity.workspaceRoot, f.identity.checkoutName)).toBeDefined();
    expect(f.database.sqlite.query("SELECT state FROM controller_worktree_executions_v1").all()).toEqual([
      { state: "NOT_STARTED" },
      { state: "NOT_STARTED" },
    ]);
  } finally {
    f.database.close();
  }
});

test("undrained execution survives terminalization and blocks every cleanup claim", () => {
  const f = runningFixture();
  try {
    const custody = f.repositories.controllerWorktrees;
    custody.reserve(f.identity);
    expect(custody.beginMaterialization(f.identity)).toBe(true);
    expect(custody.markMaterialized(f.identity)).toBe(true);
    const executionId = custody.beginExecution(f.identity);
    expect(custody.hasExecutionDrainProof(f.identity.workspaceRoot, f.identity.checkoutName)).toBe(false);
    expect(custody.claimOwnerCleanup(f.identity)).toBeUndefined();
    terminalizeJob(f);
    expect(custody.claimTerminalCleanup(f.identity.workspaceRoot, f.identity.checkoutName)).toBeUndefined();
    expect(
      custody.claimLiveCleanup(f.identity.workspaceRoot, { checkoutName: f.identity.checkoutName }),
    ).toBeUndefined();
    // Only a supervisor's kernel-backed drain acknowledgment can make this transition.
    f.database.sqlite
      .query("UPDATE controller_worktree_executions_v1 SET state = 'DRAINED' WHERE id = ?")
      .run(executionId);
    const reclaim = custody.claimTerminalCleanup(f.identity.workspaceRoot, f.identity.checkoutName);
    expect(reclaim).toBeDefined();
    expect(() => custody.beginExecution(f.identity)).toThrow("exact live custody owner");
  } finally {
    f.database.close();
  }
});

test("pre-protocol and interrupted supervisor evidence cannot authorize REAPING recovery", () => {
  for (const barrier of ["legacy", "undrained"] as const) {
    const f = runningFixture();
    try {
      const custody = f.repositories.controllerWorktrees;
      custody.reserve(f.identity);
      const reclaim = custody.claimOwnerCleanup(f.identity)!;
      expect(reclaim).toBeDefined();
      if (barrier === "legacy") {
        f.database.sqlite.query("UPDATE controller_worktree_custody_v1 SET execution_protocol = 0").run();
      } else {
        f.database.sqlite
          .query("INSERT INTO controller_worktree_executions_v1 VALUES ('interrupted', ?, ?, ?, 'OPEN')")
          .run(f.identity.workspaceRoot, f.identity.checkoutName, f.identity.claimToken);
      }
      terminalizeJob(f);
      expect(custody.listReapingCleanup(f.identity.workspaceRoot)).toEqual([]);
      expect(custody.claimReapingCleanup(f.identity.workspaceRoot, reclaim.checkoutName)).toBeUndefined();
      expect(custody.claimReapingCleanup(f.identity.workspaceRoot, reclaim.quarantineName)).toBeUndefined();
      expect(
        custody.claimLiveCleanup(f.identity.workspaceRoot, { checkoutName: reclaim.checkoutName }),
      ).toBeUndefined();
      expect(() => custody.beginExecution(f.identity)).toThrow("exact live custody owner");
    } finally {
      f.database.close();
    }
  }
});

test("execution registration rejects stale and mismatched custody ownership", () => {
  const f = runningFixture();
  try {
    const custody = f.repositories.controllerWorktrees;
    custody.reserve(f.identity);
    for (const field of [
      "claimToken",
      "jobId",
      "headSha",
      "baseSha",
      "markerDigest",
      "repositoryId",
      "evidenceEpoch",
    ] as const) {
      expect(() => custody.beginExecution({ ...f.identity, [field]: "wrong" })).toThrow("exact live custody owner");
    }
    f.database.sqlite.query("UPDATE review_jobs SET claim_token = 'successor' WHERE id = ?").run(f.identity.jobId);
    expect(() => custody.beginExecution(f.identity)).toThrow("exact live custody owner");
    expect(f.database.sqlite.query("SELECT id FROM controller_worktree_executions_v1").all()).toEqual([]);
  } finally {
    f.database.close();
  }
});

test("custody authorizes only its exact running owner and records a single reclaim", () => {
  const f = runningFixture();
  try {
    f.repositories.controllerWorktrees.reserve(f.identity);
    expect(f.repositories.controllerWorktrees.beginMaterialization(f.identity)).toBe(true);
    expect(f.repositories.controllerWorktrees.markMaterialized(f.identity)).toBe(true);
    const reclaim = f.repositories.controllerWorktrees.claimOwnerCleanup(f.identity);
    const quarantineName = reclaim?.quarantineName;
    if (quarantineName === undefined) throw new Error("expected custody quarantine name");
    expect(reclaim).toMatchObject({
      workspaceRoot: f.identity.workspaceRoot,
      checkoutName: f.identity.checkoutName,
      quarantineName: expect.stringMatching(/^\.reaping-acme-widget-pr7-g1-/),
    });
    expect(f.repositories.controllerWorktrees.claimOwnerCleanup(f.identity)).toBeUndefined();
    expect(
      f.repositories.controllerWorktrees.markReclaimed(
        f.identity.workspaceRoot,
        f.identity.checkoutName,
        quarantineName,
      ),
    ).toBe(true);
    expect(
      f.repositories.controllerWorktrees.markReclaimed(
        f.identity.workspaceRoot,
        f.identity.checkoutName,
        quarantineName,
      ),
    ).toBe(false);
    expect(() => f.repositories.controllerWorktrees.reserve(f.identity)).toThrow(
      "controller worktree custody identity is already occupied",
    );
    expect(() =>
      f.database.sqlite
        .query(
          "UPDATE controller_worktree_custody_v1 SET state = 'RESERVED' WHERE workspace_root = ? AND checkout_name = ?",
        )
        .run(f.identity.workspaceRoot, f.identity.checkoutName),
    ).toThrow("reclaimed controller worktree custody is immutable");
  } finally {
    f.database.close();
  }
});

test("custody preserves a materialized checkout when the owner identity is not exact", () => {
  const f = runningFixture();
  try {
    f.repositories.controllerWorktrees.reserve(f.identity);
    expect(f.repositories.controllerWorktrees.beginMaterialization(f.identity)).toBe(true);
    expect(f.repositories.controllerWorktrees.markMaterialized(f.identity)).toBe(true);
    expect(
      f.repositories.controllerWorktrees.claimOwnerCleanup({ ...f.identity, jobId: "different-running-job" }),
    ).toBeUndefined();
  } finally {
    f.database.close();
  }
});

test("custody permits only its live owner to recover a reserved materialization", () => {
  const f = runningFixture();
  try {
    f.repositories.controllerWorktrees.reserve(f.identity);
    expect(f.repositories.controllerWorktrees.claimOwnerCleanup(f.identity)).toMatchObject({
      checkoutName: f.identity.checkoutName,
    });
  } finally {
    f.database.close();
  }
});

test("terminal custody reclaims an interrupted materialization", () => {
  const f = runningFixture();
  try {
    f.repositories.controllerWorktrees.reserve(f.identity);
    expect(f.repositories.controllerWorktrees.beginMaterialization(f.identity)).toBe(true);
    f.database.sqlite
      .query("UPDATE review_jobs SET state = 'FAILED', claim_token = NULL WHERE id = ?")
      .run(f.identity.jobId);
    expect(f.repositories.controllerWorktrees.listTerminalCleanup(f.identity.workspaceRoot)).toEqual([
      { checkoutName: f.identity.checkoutName },
    ]);
    expect(
      f.repositories.controllerWorktrees.claimTerminalCleanup(f.identity.workspaceRoot, f.identity.checkoutName),
    ).toMatchObject({ checkoutName: f.identity.checkoutName });
  } finally {
    f.database.close();
  }
});

test("custody rejects a stale owner after its claim token rotates", () => {
  const f = runningFixture();
  try {
    f.repositories.controllerWorktrees.reserve(f.identity);
    expect(f.repositories.controllerWorktrees.beginMaterialization(f.identity)).toBe(true);
    expect(f.repositories.controllerWorktrees.markMaterialized(f.identity)).toBe(true);
    f.database.sqlite.query("UPDATE review_jobs SET claim_token = ? WHERE id = ?").run("rotated", f.identity.jobId);
    expect(f.repositories.controllerWorktrees.claimOwnerCleanup(f.identity)).toBeUndefined();
  } finally {
    f.database.close();
  }
});

test("custody rejects stale materialization after claim rotation", () => {
  const f = runningFixture();
  try {
    f.repositories.controllerWorktrees.reserve(f.identity);
    expect(f.repositories.controllerWorktrees.beginMaterialization(f.identity)).toBe(true);
    f.database.sqlite.query("UPDATE review_jobs SET claim_token = ? WHERE id = ?").run("rotated", f.identity.jobId);
    expect(f.repositories.controllerWorktrees.markMaterialized(f.identity)).toBe(false);
  } finally {
    f.database.close();
  }
});

test("successor claim takes over a reserved custody record", () => {
  const f = runningFixture();
  try {
    f.repositories.controllerWorktrees.reserve(f.identity);
    const successor = { ...f.identity, claimToken: "successor" };
    f.database.sqlite
      .query("UPDATE review_jobs SET claim_token = ? WHERE id = ?")
      .run(successor.claimToken, f.identity.jobId);
    f.repositories.controllerWorktrees.reserve(successor);
    expect(f.repositories.controllerWorktrees.claimOwnerCleanup(f.identity)).toBeUndefined();
    expect(f.repositories.controllerWorktrees.claimOwnerCleanup(successor)).toMatchObject({
      checkoutName: successor.checkoutName,
    });
  } finally {
    f.database.close();
  }
});

test("terminal custody reclaims a reserved materialization", () => {
  const f = runningFixture();
  try {
    f.repositories.controllerWorktrees.reserve(f.identity);
    f.database.sqlite
      .query("UPDATE review_jobs SET state = 'FAILED', claim_token = NULL WHERE id = ?")
      .run(f.identity.jobId);
    expect(f.repositories.controllerWorktrees.listTerminalCleanup(f.identity.workspaceRoot)).toEqual([
      { checkoutName: f.identity.checkoutName },
    ]);
    expect(
      f.repositories.controllerWorktrees.claimTerminalCleanup(f.identity.workspaceRoot, f.identity.checkoutName),
    ).toMatchObject({
      checkoutName: f.identity.checkoutName,
    });
  } finally {
    f.database.close();
  }
});

test("custody records a failed materialization without authorizing its partial checkout for deletion", () => {
  const f = runningFixture();
  try {
    f.repositories.controllerWorktrees.reserve(f.identity);
    expect(f.repositories.controllerWorktrees.beginMaterialization(f.identity)).toBe(true);
    expect(f.repositories.controllerWorktrees.markMaterializationFailed(f.identity, true)).toBe(true);
    expect(f.repositories.controllerWorktrees.claimOwnerCleanup(f.identity)).toBeUndefined();
    const row = f.database.sqlite
      .query<{ state: string }, [string, string]>(
        "SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
      )
      .get(f.identity.workspaceRoot, f.identity.checkoutName);
    expect(row?.state).toBe("QUARANTINED");
  } finally {
    f.database.close();
  }
});

test("custody records an absent failed materialization as never materialized", () => {
  const f = runningFixture();
  try {
    f.repositories.controllerWorktrees.reserve(f.identity);
    expect(f.repositories.controllerWorktrees.beginMaterialization(f.identity)).toBe(true);
    expect(f.repositories.controllerWorktrees.markMaterializationFailed(f.identity, false)).toBe(true);
    expect(f.repositories.controllerWorktrees.claimOwnerCleanup(f.identity)).toBeUndefined();
    const row = f.database.sqlite
      .query<{ state: string }, [string, string]>(
        "SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
      )
      .get(f.identity.workspaceRoot, f.identity.checkoutName);
    expect(row?.state).toBe("NEVER_MATERIALIZED");
  } finally {
    f.database.close();
  }
});

test("custody startup reconciliation preserves partial states and reclaims verified absences", () => {
  const f = runningFixture();
  try {
    f.repositories.controllerWorktrees.reserve(f.identity);
    expect(f.repositories.controllerWorktrees.beginMaterialization(f.identity)).toBe(true);
    expect(f.repositories.controllerWorktrees.listIncomplete(f.identity.workspaceRoot)).toEqual([
      { checkoutName: f.identity.checkoutName, state: "MATERIALIZING" },
    ]);
    expect(
      f.repositories.controllerWorktrees.preserveIncomplete(f.identity.workspaceRoot, f.identity.checkoutName),
    ).toBe(true);

    const neverMaterialized = { ...f.identity, checkoutName: "acme-widget-pr7-g2" };
    f.repositories.controllerWorktrees.reserve(neverMaterialized);
    expect(f.repositories.controllerWorktrees.beginMaterialization(neverMaterialized)).toBe(true);
    expect(f.repositories.controllerWorktrees.markMaterializationFailed(neverMaterialized, false)).toBe(true);
    expect(
      f.repositories.controllerWorktrees.reclaimNeverMaterialized(
        f.identity.workspaceRoot,
        neverMaterialized.checkoutName,
      ),
    ).toBe(true);
  } finally {
    f.database.close();
  }
});

test("live cleanup paginates by checkout name and retains blocked terminal custody candidates", () => {
  const f = runningFixture();
  try {
    for (const [name, state] of [
      ["checkout-a", "MATERIALIZED"],
      ["checkout-b", "RESERVED"],
      ["checkout-c", "MATERIALIZING"],
      ["checkout-d", "MATERIALIZED"],
    ] as const)
      addCustodyGeneration(f, name, state);
    terminalizeJob(f);
    const lifecycleObservationId = addCompletedLifecycleObservation(f, "closed");
    addPublicationIntent(f, "1", "RELEASED", "PENDING");

    const first = f.repositories.controllerWorktrees.listLiveCleanup(f.identity.workspaceRoot, "", 2);
    const second = f.repositories.controllerWorktrees.listLiveCleanup(
      f.identity.workspaceRoot,
      first.at(-1)!.checkoutName,
      2,
    );
    expect(first.map((candidate) => candidate.checkoutName)).toEqual(["checkout-a", "checkout-b"]);
    expect(second.map((candidate) => candidate.checkoutName)).toEqual(["checkout-c", "checkout-d"]);
    expect(first[0]).toEqual({ checkoutName: "checkout-a", lifecycleObservationId });
    expect(f.repositories.controllerWorktrees.claimLiveCleanup(f.identity.workspaceRoot, first[0]!)).toBeUndefined();
    expect(f.repositories.controllerWorktrees.listLiveCleanup(f.identity.workspaceRoot, "", 1)).toHaveLength(1);
    expect(f.repositories.controllerWorktrees.listLiveCleanup(f.identity.workspaceRoot, "", 500)).toHaveLength(4);
    expect(() => f.repositories.controllerWorktrees.listLiveCleanup(f.identity.workspaceRoot, "", 0)).toThrow(
      "live cleanup limit must be an integer between 1 and 500",
    );
    expect(() => f.repositories.controllerWorktrees.listLiveCleanup(f.identity.workspaceRoot, "", 501)).toThrow(
      "live cleanup limit must be an integer between 1 and 500",
    );
  } finally {
    f.database.close();
  }
});

test("live cleanup refuses the stale owner and separately authorizes cancelled custody", () => {
  const { f, identity } = liveFixture();
  try {
    expect(f.repositories.controllerWorktrees.claimOwnerCleanup(identity)).toBeUndefined();
    const [candidate] = f.repositories.controllerWorktrees.listLiveCleanup(f.identity.workspaceRoot, "", 50);
    expect(candidate).toEqual({ checkoutName: identity.checkoutName });
    expect(f.repositories.controllerWorktrees.claimLiveCleanup(f.identity.workspaceRoot, candidate!)).toMatchObject({
      checkoutName: identity.checkoutName,
      quarantineName: expect.stringMatching(/^\.reaping-acme-widget-pr7-live-/),
    });
  } finally {
    f.database.close();
  }
});

test("live cleanup handles every terminal job disposition", () => {
  for (const state of ["COMPLETED", "FAILED", "CANCELLED"] as const) {
    const { f, identity } = liveFixture(`checkout-${state.toLowerCase()}`, "RESERVED", state);
    try {
      const [candidate] = f.repositories.controllerWorktrees.listLiveCleanup(f.identity.workspaceRoot, "", 50);
      expect(candidate?.checkoutName).toBe(identity.checkoutName);
      expect(f.repositories.controllerWorktrees.claimLiveCleanup(f.identity.workspaceRoot, candidate!)).toMatchObject({
        checkoutName: identity.checkoutName,
      });
    } finally {
      f.database.close();
    }
  }
});

test("lifecycle intent is selected only for the latest close/merge stale observations", () => {
  const cases = [
    { label: "closed", reason: "closed", eligible: true },
    { label: "merged", reason: "merged", eligible: true },
    { label: "merged with fix", reason: "merged_with_fix", eligible: true },
    { label: "dismissed", reason: "dismissed", eligible: false },
    { label: "open", reason: "open", eligible: false },
    { label: "merged status", reason: "merged_status", eligible: false },
  ] as const;
  for (const item of cases) {
    const { f } = liveFixture(`checkout-${item.label.replaceAll(" ", "-")}`);
    try {
      let expectedObservationId: string | undefined;
      if (
        item.reason === "closed" ||
        item.reason === "merged" ||
        item.reason === "merged_with_fix" ||
        item.reason === "dismissed"
      )
        expectedObservationId = addCompletedLifecycleObservation(f, item.reason);
      else if (item.reason === "open") {
        f.repositories.recordCompletedReviewSnapshot({
          repositoryId: f.identity.repositoryId,
          pullRequestNumber: f.identity.pullRequestNumber,
          headSha: "f".repeat(40),
          status: "RESOLVED",
          reviewState: "APPROVED",
          observedAt: "2099-01-01T00:00:00.000Z",
        });
      } else {
        f.repositories.recordCompletedReviewSnapshot({
          repositoryId: f.identity.repositoryId,
          pullRequestNumber: f.identity.pullRequestNumber,
          headSha: "f".repeat(40),
          status: "MERGED",
          reviewState: "CHANGES_REQUESTED",
          submittedAt: "2098-12-31T00:00:00.000Z",
          observedAt: "2099-01-01T00:00:00.000Z",
        });
      }
      const [candidate] = f.repositories.controllerWorktrees.listLiveCleanup(f.identity.workspaceRoot, "", 50);
      if (item.eligible) expect(candidate?.lifecycleObservationId).toBe(expectedObservationId);
      else expect(candidate).toEqual({ checkoutName: `checkout-${item.label.replaceAll(" ", "-")}` });
    } finally {
      f.database.close();
    }
  }
});

test("a supplied lifecycle observation is rejected after newer snapshots, requests, CI, and job requests", () => {
  const causes = [
    "snapshot",
    "request",
    "cleared_observed_at",
    "cleared_request_epoch",
    "cleared_requested_at",
    "malformed_cleared_request",
    "malformed_request_epoch",
    "malformed_requested_at",
    "ci",
    "job",
  ] as const;
  for (const cause of causes) {
    const { f } = liveFixture(`checkout-stale-${cause}`);
    try {
      const oldObservationId = addCompletedLifecycleObservation(f, "closed", "2099-01-01T00:00:00.000Z");
      const [candidate] = f.repositories.controllerWorktrees.listLiveCleanup(f.identity.workspaceRoot, "", 50);
      expect(candidate?.lifecycleObservationId).toBe(oldObservationId);
      if (cause === "snapshot") {
        addCompletedLifecycleObservation(f, "merged", "2100-01-01T00:00:00.000Z");
      } else if (cause === "request") {
        addUnclearedReviewRequest(f, "2100-01-01T00:00:00.000Z");
      } else if (cause === "cleared_observed_at") {
        addReviewRequestRecord(f, {
          observedAt: "2100-01-01T00:00:00.000Z",
          requestEpoch: "2020-01-01T00:00:00.000Z",
          requestedAt: "2020-01-01T00:00:00.000Z",
          clearedAt: "2100-01-02T00:00:00.000Z",
        });
      } else if (cause === "cleared_request_epoch") {
        addReviewRequestRecord(f, {
          observedAt: "2020-01-01T00:00:00.000Z",
          requestEpoch: "2100-01-01T00:00:00.000Z",
          requestedAt: "2020-01-01T00:00:00.000Z",
          clearedAt: "2100-01-02T00:00:00.000Z",
        });
      } else if (cause === "cleared_requested_at") {
        addReviewRequestRecord(f, {
          observedAt: "2020-01-01T00:00:00.000Z",
          requestEpoch: "2020-01-01T00:00:00.000Z",
          requestedAt: "2100-01-01T00:00:00.000Z",
          clearedAt: "2100-01-02T00:00:00.000Z",
        });
      } else if (cause === "malformed_cleared_request") {
        addReviewRequestRecord(f, {
          observedAt: "not-a-timestamp",
          requestEpoch: "2020-01-01T00:00:00.000Z",
          requestedAt: "2020-01-01T00:00:00.000Z",
          clearedAt: "2100-01-02T00:00:00.000Z",
        });
      } else if (cause === "malformed_request_epoch") {
        addReviewRequestRecord(f, {
          observedAt: "2020-01-01T00:00:00.000Z",
          requestEpoch: "not-a-timestamp",
          requestedAt: "2020-01-01T00:00:00.000Z",
          clearedAt: "2100-01-02T00:00:00.000Z",
        });
      } else if (cause === "malformed_requested_at") {
        addReviewRequestRecord(f, {
          observedAt: "2020-01-01T00:00:00.000Z",
          requestEpoch: "2020-01-01T00:00:00.000Z",
          requestedAt: "not-a-timestamp",
          clearedAt: "2100-01-02T00:00:00.000Z",
        });
      } else if (cause === "ci") {
        f.database.sqlite
          .query(
            `INSERT INTO ci_snapshots (id, repository_id, pull_request_number, head_sha, status, observed_at)
             VALUES (?, ?, ?, ?, 'PASSED', ?)`,
          )
          .run(
            "newer-live-cleanup-ci",
            f.identity.repositoryId,
            f.identity.pullRequestNumber,
            "e".repeat(40),
            "2100-01-01T00:00:00.000Z",
          );
      } else {
        addReviewJob(f, {
          id: "newer-live-cleanup-job",
          state: "FAILED",
          headSha: "e".repeat(40),
          requestedAt: "2100-01-01T00:00:00.000Z",
        });
      }
      expect(f.repositories.controllerWorktrees.claimLiveCleanup(f.identity.workspaceRoot, candidate!)).toBeUndefined();
      if (cause === "request" || cause.startsWith("cleared_") || cause.startsWith("malformed_")) {
        const [terminalCandidate] = f.repositories.controllerWorktrees.listLiveCleanup(
          f.identity.workspaceRoot,
          "",
          50,
        );
        expect(terminalCandidate?.lifecycleObservationId).toBeUndefined();
        expect(
          f.repositories.controllerWorktrees.claimLiveCleanup(f.identity.workspaceRoot, terminalCandidate!),
        ).toMatchObject({ checkoutName: candidate!.checkoutName });
      }
    } finally {
      f.database.close();
    }
  }
});

test("same-repository same-PR queued/running work blocks cleanup while unrelated PRs do not", () => {
  for (const state of ["QUEUED", "RUNNING"] as const) {
    const { f } = liveFixture(`checkout-blocked-${state.toLowerCase()}`);
    try {
      const lifecycleObservationId = addCompletedLifecycleObservation(f, "closed");
      const [beforeLiveJob] = f.repositories.controllerWorktrees.listLiveCleanup(f.identity.workspaceRoot, "", 50);
      expect(beforeLiveJob?.lifecycleObservationId).toBe(lifecycleObservationId);
      addReviewJob(f, { id: `same-pr-${state}`, state, headSha: "e".repeat(40) });
      const [candidate] = f.repositories.controllerWorktrees.listLiveCleanup(f.identity.workspaceRoot, "", 50);
      expect(candidate).toBeDefined();
      expect(candidate?.lifecycleObservationId).toBeUndefined();
      expect(
        f.repositories.controllerWorktrees.claimLiveCleanup(f.identity.workspaceRoot, beforeLiveJob!),
      ).toBeUndefined();
      expect(f.repositories.controllerWorktrees.claimLiveCleanup(f.identity.workspaceRoot, candidate!)).toBeUndefined();
    } finally {
      f.database.close();
    }
  }

  const { f } = liveFixture("checkout-isolated-pr");
  try {
    addReviewJob(f, {
      id: "different-pr-live-job",
      pullRequestNumber: f.identity.pullRequestNumber + 1,
      state: "RUNNING",
      headSha: "e".repeat(40),
    });
    addReviewJob(f, {
      id: "different-repository-live-job",
      repositoryId: "other-custody-repository",
      state: "RUNNING",
      headSha: "e".repeat(40),
    });
    addPublicationIntent(f, "a", "PENDING", "PENDING", undefined, undefined, {
      pullRequestNumber: f.identity.pullRequestNumber + 1,
    });
    addPublicationIntent(f, "b", "ACTIVE", undefined, undefined, undefined, {
      repositoryId: "other-custody-repository",
    });
    const [candidate] = f.repositories.controllerWorktrees.listLiveCleanup(f.identity.workspaceRoot, "", 50);
    expect(f.repositories.controllerWorktrees.claimLiveCleanup(f.identity.workspaceRoot, candidate!)).toMatchObject({
      checkoutName: "checkout-isolated-pr",
    });
  } finally {
    f.database.close();
  }
});

test("PR-wide action and publication barriers defer all generations until resolved", () => {
  const f = runningFixture();
  try {
    const identities = [
      addCustodyGeneration(f, "checkout-barrier-a", "MATERIALIZED"),
      addCustodyGeneration(f, "checkout-barrier-b", "RESERVED"),
    ];
    terminalizeJob(f);
    const actionStates = ["PENDING", "DEFERRED", "RESERVED", "POST_FENCED", "AMBIGUOUS", "RECONCILING"] as const;
    for (const [index, state] of actionStates.entries())
      addPublicationIntent(
        f,
        (index + 1).toString(16),
        "RELEASED",
        state,
        state === "RESERVED" ? f.identity.jobId : undefined,
        state === "RESERVED" ? "e".repeat(64) : undefined,
      );
    for (const [index, state] of (["PENDING", "DEFERRED", "ACTIVE"] as const).entries())
      addPublicationIntent(f, (index + 7).toString(16), state);

    const candidates = f.repositories.controllerWorktrees.listLiveCleanup(f.identity.workspaceRoot, "", 50);
    expect(candidates.map((candidate) => candidate.checkoutName)).toEqual(["checkout-barrier-a", "checkout-barrier-b"]);
    expect(
      f.repositories.controllerWorktrees.claimLiveCleanup(f.identity.workspaceRoot, candidates[0]!),
    ).toBeUndefined();
    expect(
      f.repositories.controllerWorktrees.claimLiveCleanup(f.identity.workspaceRoot, candidates[1]!),
    ).toBeUndefined();

    f.database.sqlite
      .query(
        `UPDATE action_reservations
         SET state = CASE WHEN state IN ('PENDING','DEFERRED','RESERVED') THEN 'RELEASED' ELSE 'ABSENT' END,
             publication_target = CASE WHEN state IN ('PENDING','DEFERRED','RESERVED') THEN NULL ELSE publication_target END
         WHERE id LIKE 'live-cleanup-action-%'`,
      )
      .run();
    f.database.sqlite
      .query("UPDATE review_publication_intents SET state = 'RELEASED' WHERE id LIKE 'live-cleanup-intent-%'")
      .run();
    expect(f.repositories.controllerWorktrees.claimLiveCleanup(f.identity.workspaceRoot, candidates[0]!)).toMatchObject(
      {
        checkoutName: identities[0]!.checkoutName,
      },
    );
  } finally {
    f.database.close();
  }
});

test("live cleanup rechecks blockers before returning an existing REAPING claim", () => {
  const { f, identity } = liveFixture("checkout-existing-reaping");
  try {
    const initial = f.repositories.controllerWorktrees.claimTerminalCleanup(
      f.identity.workspaceRoot,
      identity.checkoutName,
    );
    if (!initial) throw new Error("expected terminal cleanup claim");
    addPublicationIntent(f, "a", "RELEASED", "PENDING");
    const [candidate] = f.repositories.controllerWorktrees.listLiveCleanup(f.identity.workspaceRoot, "", 50);
    expect(candidate?.checkoutName).toBe(identity.checkoutName);
    expect(f.repositories.controllerWorktrees.claimLiveCleanup(f.identity.workspaceRoot, candidate!)).toBeUndefined();

    f.database.sqlite
      .query("UPDATE action_reservations SET state = 'RELEASED' WHERE id = ?")
      .run("live-cleanup-action-a");
    const retry = f.repositories.controllerWorktrees.claimLiveCleanup(f.identity.workspaceRoot, candidate!);
    expect(retry).toEqual(initial);
  } finally {
    f.database.close();
  }
});
