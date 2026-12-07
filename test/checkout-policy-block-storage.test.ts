import { expect, test } from "bun:test";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { createControlService } from "../src/control/service.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import type { DashboardControl } from "../src/http/dashboard.js";
import { controllerWorktreeMarker, controllerWorktreeName } from "../src/runtime/gjc-controller-worktree.js";
import { createControlReviewReader, isSafeControlCompletionCode } from "../src/storage/control-reviews.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { CHECKOUT_POLICY_DIGEST, type ReviewCompletion } from "../src/storage/repository-types.js";
import { runOneReview } from "../src/workers/scheduler.js";
import { markLocalReady } from "./fixtures/compute-environment.js";
import { seedRepositories } from "./fixtures/repositories.js";

function blockedAttempt(materialized = true) {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database, { notifyReviewFailures: true });
  seedRepositories(repositories, [
    {
      id: "checkout-block-repo",
      provider: "github",
      externalId: "123",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
    },
  ]);
  const repository = repositories.getRepository("checkout-block-repo")!;
  const headSha = "a".repeat(40);
  const baseSha = "b".repeat(40);
  const requestEpoch = "2026-12-03T00:00:00.000Z";
  const description = createDescriptionObservationV1({ title: "Blocked checkout", body: "Fixture description" });
  repositories.upsertReviewRequest({
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    source: "poll",
    requestedAt: requestEpoch,
    requestEpoch,
    requestAuthority: "assignment",
  });
  repositories.insertOrGetReviewDescriptionSnapshot({
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    baseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    projection: description.projection,
  });
  const identity = {
    baseSha,
    reviewConfigId: repository.reviewConfigId!,
    policyDigest: repository.policyDigest!,
    requestEpoch,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
  };
  const queued = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, identity);
  if (!queued) throw new Error("blocked receipt fixture was not admitted");
  markLocalReady(repositories);
  const job = repositories.claimNextReviewJob();
  if (!job?.claimToken || !job.evidenceEpoch || !job.requestEpoch || !job.ciFingerprint || !job.policyDigest)
    throw new Error("blocked receipt fixture has no complete live claim");
  const checkoutName = controllerWorktreeName({
    repository: { owner: "acme", name: "widget" },
    pullRequestNumber: 7,
    attemptId: job.claimToken,
  });
  const workspaceRoot = "/tmp/parang-checkout-block-storage";
  const marker = controllerWorktreeMarker({ workspaceRoot, checkoutName, headSha, baseSha });
  const custody = {
    workspaceRoot,
    checkoutName,
    jobId: job.id,
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    baseSha,
    markerDigest: marker.digest,
    claimToken: job.claimToken,
    evidenceEpoch: job.evidenceEpoch,
  };
  if (materialized) {
    repositories.controllerWorktrees.reserve(custody);
    if (
      !repositories.controllerWorktrees.beginMaterialization(custody) ||
      !repositories.controllerWorktrees.markMaterialized(custody)
    )
      throw new Error("blocked receipt fixture lost its materialization authority");
  }
  const completion: ReviewCompletion = {
    kind: "blocked",
    code: "checkout_policy_blocked",
    retry: "none",
    phase: "controller",
    detail: { phase: "controller", code: "checkout_policy_blocked" },
    evidenceEpoch: job.evidenceEpoch,
    requestEpoch: job.requestEpoch,
    ciFingerprint: job.ciFingerprint,
    policyDigest: job.policyDigest,
    checkoutPolicyBlock: {
      schemaVersion: 1,
      checkoutPolicyDigest: CHECKOUT_POLICY_DIGEST,
      blockedInputsDigest: sha256Hex(canonicalizeJson(["evidence"])),
      paths: [".gjc/evidence"],
      omittedPathCount: 0,
    },
  };
  return { database, repositories, repository, job, custody, completion, identity };
}

/** Supported manual admission with no request projection or supplied optional epoch. */
function manualBlockWithoutRequest() {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database, { notifyReviewFailures: true });
  seedRepositories(repositories, [
    {
      id: "checkout-block-null-request",
      provider: "github",
      externalId: "456",
      owner: "acme",
      name: "nullable",
      defaultBranch: "main",
      enabled: true,
    },
  ]);
  const repository = repositories.getRepository("checkout-block-null-request")!;
  const headSha = "a".repeat(40);
  const baseSha = "b".repeat(40);
  const description = createDescriptionObservationV1({
    title: "Manual nullable request",
    body: "Retained real description",
  });
  repositories.insertOrGetReviewDescriptionSnapshot({
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    baseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    projection: description.projection,
  });
  const identity = {
    baseSha,
    reviewConfigId: repository.reviewConfigId!,
    policyDigest: repository.policyDigest!,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
  };
  // No direct SQL identity mutation: neither optional identity field is supplied.
  const queued = repositories.recordCiAndEnqueue(
    repository.id,
    7,
    headSha,
    "PASSED",
    undefined,
    identity,
    false,
    false,
    0,
    undefined,
    identity,
    "manual",
  );
  if (!queued) throw new Error("manual nullable fixture requires actual admission");
  markLocalReady(repositories);
  const job = repositories.claimNextReviewJob();
  if (!job?.claimToken || !job.evidenceEpoch || !job.ciFingerprint || !job.policyDigest)
    throw new Error("manual nullable fixture requires actual independent execution authority");
  const workspaceRoot = "/tmp/parang-checkout-block-null-request";
  const checkoutName = controllerWorktreeName({
    repository: { owner: "acme", name: "nullable" },
    pullRequestNumber: 7,
    attemptId: job.claimToken,
  });
  const marker = controllerWorktreeMarker({ workspaceRoot, checkoutName, headSha, baseSha });
  const custody = {
    workspaceRoot,
    checkoutName,
    jobId: job.id,
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    baseSha,
    markerDigest: marker.digest,
    claimToken: job.claimToken,
    evidenceEpoch: job.evidenceEpoch,
  };
  repositories.controllerWorktrees.reserve(custody);
  if (
    !repositories.controllerWorktrees.beginMaterialization(custody) ||
    !repositories.controllerWorktrees.markMaterialized(custody)
  )
    throw new Error("manual nullable fixture lost real custody authority");
  const completion: ReviewCompletion = {
    kind: "blocked",
    code: "checkout_policy_blocked",
    retry: "none",
    phase: "controller",
    detail: { phase: "controller", code: "checkout_policy_blocked" },
    evidenceEpoch: job.evidenceEpoch,
    // requestEpoch remains omitted, matching the actual NULL job/run identity.
    ciFingerprint: job.ciFingerprint,
    policyDigest: job.policyDigest,
    checkoutPolicyBlock: {
      schemaVersion: 1,
      checkoutPolicyDigest: CHECKOUT_POLICY_DIGEST,
      blockedInputsDigest: sha256Hex(canonicalizeJson(["evidence"])),
      paths: [".gjc/evidence"],
      omittedPathCount: 0,
    },
  };
  return { database, repositories, repository, job, completion, identity };
}

function rows(database: ParangDatabase, table: "review_jobs" | "review_runs" | "review_checkout_policy_blocks_v1") {
  return database.sqlite.query<Record<string, unknown>, []>(`SELECT * FROM ${table} ORDER BY rowid`).all();
}

test("review status serializes a genuine receipt-backed blocked head without mutation or admission", async () => {
  const { database, repositories, repository, job, custody, completion } = blockedAttempt();
  try {
    repositories.blockReviewJob(job.id, job.claimToken!, completion);
    expect(rows(database, "review_checkout_policy_blocks_v1")).toEqual([
      expect.objectContaining({
        job_id: job.id,
        run_id: job.claimToken,
        workspace_root: custody.workspaceRoot,
        checkout_name: custody.checkoutName,
        marker_digest: custody.markerDigest,
      }),
    ]);
    expect(rows(database, "review_jobs")[0]).toMatchObject({ state: "CANCELLED" });
    expect(rows(database, "review_runs")[0]).toMatchObject({ state: "CANCELLED", outcome_kind: "blocked" });
    const forbidden = () => {
      throw new Error("Review status must not invoke controls, network access or admission");
    };
    const reader = createControlReviewReader(database);
    const service = createControlService(
      new Proxy({} as DashboardControl, { get: forbidden }),
      { list: forbidden, add: forbidden, remove: forbidden, status: forbidden },
      reader,
    );
    const before = database.sqlite.query("SELECT total_changes() AS count").get();
    const observedHead = reader.observedHead(repository.id, 7);
    expect(observedHead).toMatchObject({ sha: job.headSha });
    for (const offset of [0, 1, 500]) {
      const response = await service.execute("review.status", {
        url: "https://github.com/acme/widget/pull/7",
        limit: 1,
        offset,
      });
      const expected = {
        disposition: "blocked",
        freshness: "local_observation_not_live",
        remoteAccess: "not_checked",
        observedHead,
        currentJob: { id: job.id, state: "BLOCKED", latestAttempt: { state: "BLOCKED", verdict: null } },
        latestJob: { id: job.id, state: "BLOCKED" },
        history: {
          limit: 1,
          offset,
          jobs: offset === 0 ? [expect.objectContaining({ id: job.id, state: "BLOCKED" })] : [],
          hasMore: false,
        },
      };
      const serialized = JSON.parse(JSON.stringify(response));
      expect(response).toMatchObject(expected);
      expect(serialized).toMatchObject(expected);
    }
    expect(database.sqlite.query("SELECT total_changes() AS count").get()).toEqual(before);
    expect(rows(database, "review_jobs")[0]).toMatchObject({ state: "CANCELLED" });
    expect(rows(database, "review_runs")[0]).toMatchObject({ state: "CANCELLED", outcome_kind: "blocked" });
  } finally {
    database.close();
  }
});

test("a real manual block with NULL request epoch remains receipt-backed BLOCKED in every public projection and Retry history", () => {
  const { database, repositories, repository, job, completion, identity } = manualBlockWithoutRequest();
  try {
    expect(database.sqlite.query("SELECT * FROM review_requests").all()).toEqual([]);
    expect(job.requestEpoch).toBeUndefined();
    expect(completion).not.toHaveProperty("requestEpoch");
    expect(
      database.sqlite.query("SELECT request_epoch, ci_fingerprint FROM review_jobs WHERE id = ?").get(job.id),
    ).toEqual({ request_epoch: null, ci_fingerprint: job.ciFingerprint });
    expect(
      database.sqlite.query("SELECT request_epoch, ci_fingerprint FROM review_runs WHERE id = ?").get(job.claimToken!),
    ).toEqual({ request_epoch: null, ci_fingerprint: job.ciFingerprint });
    const receiptId = repositories.blockReviewJob(job.id, job.claimToken!, completion);
    const receipts = rows(database, "review_checkout_policy_blocks_v1");
    const runs = rows(database, "review_runs");
    expect(receipts).toEqual([
      expect.objectContaining({
        id: receiptId,
        run_id: job.claimToken,
        request_epoch: null,
        ci_fingerprint: job.ciFingerprint,
      }),
    ]);
    expect(rows(database, "review_jobs")).toEqual([
      expect.objectContaining({ id: job.id, state: "CANCELLED", error: null }),
    ]);
    expect(runs).toEqual([
      expect.objectContaining({
        id: job.claimToken,
        state: "CANCELLED",
        verdict: null,
        error: null,
        outcome_kind: "blocked",
        request_epoch: null,
      }),
    ]);
    const reader = createControlReviewReader(database);
    expect(reader.list({ state: "BLOCKED" })).toEqual([
      expect.objectContaining({
        id: job.id,
        state: "BLOCKED",
        latestAttempt: { number: 1, state: "BLOCKED", verdict: null },
      }),
    ]);
    expect(reader.list({ state: "CANCELLED" })).toEqual([]);
    expect(reader.get(job.id)).toMatchObject({ state: "BLOCKED", latestAttempt: { state: "BLOCKED" } });
    expect(repositories.dashboardStatus().jobs).toEqual([expect.objectContaining({ id: job.id, state: "BLOCKED" })]);
    expect(repositories.dashboardStatus().cards).toEqual([
      expect.objectContaining({ kind: "INACTIVE", tag: "BLOCKED" }),
    ]);
    expect(repositories.dashboardReviewExecutions()).toEqual([
      expect.objectContaining({
        state: "BLOCKED",
        outcomeCode: "checkout_policy_blocked",
        summary: "Review blocked by checkout policy; no analysis or verdict was produced.",
      }),
    ]);
    expect(repositories.operatorRetryDisposition(job.id).outcome).toBe("retryable");
    const retryRequestEpoch = new Date().toISOString();
    expect(
      repositories.retryOperatorReview(job.id, undefined, job.headSha, () =>
        repositories.enqueueReviewForPassedHead(
          repository.id,
          7,
          job.headSha,
          { ...identity, requestEpoch: retryRequestEpoch },
          undefined,
          true,
          0,
          "manual",
        ),
      ),
    ).toBe("requeued");
    expect(reader.get(job.id)).toMatchObject({ state: "QUEUED" });
    expect(reader.list({ state: "BLOCKED" })).toEqual([]);
    expect(repositories.dashboardReviewExecutions()).toEqual([expect.objectContaining({ state: "BLOCKED" })]);
    markLocalReady(repositories);
    const retry = repositories.claimNextReviewJob();
    if (!retry?.claimToken) throw new Error("nullable blocked history requires a genuine Retry claim");
    expect(retry.id).toBe(job.id);
    expect(retry.claimToken).not.toBe(job.claimToken);
    expect(retry.requestEpoch).toBe(retryRequestEpoch);
    expect(retry.evidenceEpoch).not.toBe(job.evidenceEpoch);
    expect(
      database.sqlite.query("SELECT request_epoch, evidence_epoch FROM review_runs WHERE id = ?").get(retry.claimToken),
    ).toEqual({ request_epoch: retryRequestEpoch, evidence_epoch: retry.evidenceEpoch });
    expect(reader.get(job.id)).toMatchObject({ state: "RUNNING", latestAttempt: { number: 2, state: "RUNNING" } });
    expect(repositories.dashboardReviewExecutions()).toEqual(
      expect.arrayContaining([expect.objectContaining({ state: "BLOCKED", attempt: 1 })]),
    );
    expect(rows(database, "review_checkout_policy_blocks_v1")).toEqual(receipts);
    expect(rows(database, "review_runs").filter((run) => run.id === job.claimToken)).toEqual(runs);
  } finally {
    database.close();
  }
});

test.each([
  false,
  true,
])("omitted policyDigest is not proof of a new policy when rediscovering a blocked head (force=%s)", (force) => {
  const { database, repositories, repository, job, completion, identity } = blockedAttempt();
  try {
    repositories.blockReviewJob(job.id, job.claimToken!, completion);
    expect(identity.policyDigest).not.toBe(identity.reviewConfigId);
    const { policyDigest: _omitted, ...rediscovered } = identity;
    expect(rediscovered).not.toHaveProperty("policyDigest");
    const before = {
      jobs: rows(database, "review_jobs"),
      runs: rows(database, "review_runs"),
      receipts: rows(database, "review_checkout_policy_blocks_v1"),
      snapshots: database.sqlite.query("SELECT * FROM ci_snapshots ORDER BY rowid").all(),
      descriptions: database.sqlite.query("SELECT * FROM review_description_snapshots ORDER BY rowid").all(),
      requests: database.sqlite.query("SELECT * FROM review_requests ORDER BY rowid").all(),
    };
    expect(
      repositories.enqueueReviewForPassedHead(repository.id, 7, job.headSha, rediscovered, undefined, force),
    ).toBeNull();
    expect({
      jobs: rows(database, "review_jobs"),
      runs: rows(database, "review_runs"),
      receipts: rows(database, "review_checkout_policy_blocks_v1"),
      snapshots: database.sqlite.query("SELECT * FROM ci_snapshots ORDER BY rowid").all(),
      descriptions: database.sqlite.query("SELECT * FROM review_description_snapshots ORDER BY rowid").all(),
      requests: database.sqlite.query("SELECT * FROM review_requests ORDER BY rowid").all(),
    }).toEqual(before);
    markLocalReady(repositories);
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(createControlReviewReader(database).get(job.id)).toMatchObject({ state: "BLOCKED" });
  } finally {
    database.close();
  }
});

test("checkout block atomically preserves an immutable exact-attempt receipt and a nonfailure terminal result", () => {
  const fixture = blockedAttempt();
  const { database, repositories, job, custody, completion } = fixture;
  try {
    repositories.blockReviewJob(job.id, job.claimToken!, completion);
    expect(rows(database, "review_jobs")).toEqual([
      expect.objectContaining({
        id: job.id,
        state: "CANCELLED",
        error: null,
        completion_code: "checkout_policy_blocked",
        claim_token: null,
        lease_expires_at: null,
        heartbeat_at: null,
        retry_not_before: null,
      }),
    ]);
    expect(rows(database, "review_runs")).toEqual([
      expect.objectContaining({
        id: job.claimToken,
        job_id: job.id,
        state: "CANCELLED",
        verdict: null,
        error: null,
        outcome_kind: "blocked",
        outcome_code: "checkout_policy_blocked",
        phase: "controller",
        evidence_epoch: job.evidenceEpoch,
        request_epoch: job.requestEpoch,
        ci_fingerprint: job.ciFingerprint,
      }),
    ]);
    const receipts = rows(database, "review_checkout_policy_blocks_v1");
    expect(receipts).toEqual([
      expect.objectContaining({
        run_id: job.claimToken,
        job_id: job.id,
        repository_id: job.repositoryId,
        pull_request_number: 7,
        github_host: "github.com",
        head_sha: job.headSha,
        base_sha: job.baseSha,
        evidence_epoch: job.evidenceEpoch,
        request_epoch: job.requestEpoch,
        ci_fingerprint: job.ciFingerprint,
        policy_digest: job.policyDigest,
        review_config_id: job.reviewConfigId,
        request_authority: "assignment",
        reason_code: "checkout_policy_blocked",
        checkout_policy_digest: CHECKOUT_POLICY_DIGEST,
        blocked_inputs_digest: completion.checkoutPolicyBlock!.blockedInputsDigest,
        paths_json: '[".gjc/evidence"]',
        omitted_path_count: 0,
        workspace_root: custody.workspaceRoot,
        checkout_name: custody.checkoutName,
        marker_digest: custody.markerDigest,
      }),
    ]);
    expect(database.sqlite.query("SELECT * FROM audit_log WHERE event_type = 'review.blocked'").all()).toHaveLength(1);
    expect(database.sqlite.query("SELECT * FROM outbox WHERE topic = 'review.failed'").all()).toEqual([]);
    expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toEqual([]);
    expect(database.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(database.sqlite.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(() => repositories.blockReviewJob(job.id, job.claimToken!, completion)).toThrow();
    expect(rows(database, "review_checkout_policy_blocks_v1")).toEqual(receipts);
  } finally {
    database.close();
  }
});

test.each([
  "claim",
  "lease",
  "epoch",
  "request",
  "ci",
  "policy",
  "custody",
  "marker",
] as const)("checkout block refuses mismatched %s authority without closing or inventing a receipt", (mismatch) => {
  const { database, repositories, job, completion } = blockedAttempt(mismatch !== "custody");
  try {
    let claimToken = job.claimToken!;
    let attempted = completion;
    if (mismatch === "claim") claimToken = "another-claim";
    if (mismatch === "lease")
      database.sqlite
        .query("UPDATE review_jobs SET lease_expires_at = ? WHERE id = ?")
        .run("2000-01-01T00:00:00.000Z", job.id);
    if (mismatch === "epoch") attempted = { ...completion, evidenceEpoch: "f".repeat(64) };
    if (mismatch === "request") attempted = { ...completion, requestEpoch: "another-request" };
    if (mismatch === "ci") attempted = { ...completion, ciFingerprint: "f".repeat(64) };
    if (mismatch === "policy") attempted = { ...completion, policyDigest: "f".repeat(64) };
    if (mismatch === "marker")
      database.sqlite.query("UPDATE controller_worktree_custody_v1 SET marker_digest = ?").run("f".repeat(64));
    expect(() => repositories.blockReviewJob(job.id, claimToken, attempted)).toThrow();
    expect(rows(database, "review_jobs")[0]).toMatchObject({ state: "RUNNING", completion_code: null });
    expect(rows(database, "review_runs")[0]).toMatchObject({ state: "RUNNING", outcome_kind: null });
    expect(rows(database, "review_checkout_policy_blocks_v1")).toEqual([]);
  } finally {
    database.close();
  }
});

test("checkout block rolls receipt and audit back when the terminal update fails", () => {
  const { database, repositories, job, completion } = blockedAttempt();
  try {
    database.sqlite.exec(`CREATE TRIGGER reject_fixture_block BEFORE UPDATE OF state ON review_jobs
      WHEN NEW.completion_code = 'checkout_policy_blocked'
      BEGIN SELECT RAISE(ABORT, 'injected block terminal failure'); END;`);
    expect(() => repositories.blockReviewJob(job.id, job.claimToken!, completion)).toThrow(
      "injected block terminal failure",
    );
    expect(rows(database, "review_jobs")[0]).toMatchObject({ state: "RUNNING", claim_token: job.claimToken });
    expect(rows(database, "review_runs")[0]).toMatchObject({ state: "RUNNING", outcome_kind: null });
    expect(rows(database, "review_checkout_policy_blocks_v1")).toEqual([]);
    expect(database.sqlite.query("SELECT * FROM audit_log WHERE event_type = 'review.blocked'").all()).toEqual([]);
  } finally {
    database.close();
  }
});

test("checkout block receipt cannot be updated deleted replaced or rebound to mutable custody", () => {
  const { database, repositories, job, completion } = blockedAttempt();
  try {
    repositories.blockReviewJob(job.id, job.claimToken!, completion);
    const before = rows(database, "review_checkout_policy_blocks_v1");
    expect(() =>
      database.sqlite.exec("UPDATE review_checkout_policy_blocks_v1 SET reason_code = 'runtime_failure'"),
    ).toThrow();
    expect(() => database.sqlite.exec("DELETE FROM review_checkout_policy_blocks_v1")).toThrow();
    expect(() =>
      database.sqlite.exec(
        "INSERT OR REPLACE INTO review_checkout_policy_blocks_v1 SELECT * FROM review_checkout_policy_blocks_v1",
      ),
    ).toThrow();
    expect(() => database.sqlite.exec("UPDATE controller_worktree_custody_v1 SET marker_digest = 'changed'")).toThrow();
    expect(() => database.sqlite.exec("UPDATE controller_worktree_custody_v1 SET claim_token = 'successor'")).toThrow();
    expect(() => database.sqlite.exec("UPDATE review_runs SET outcome_kind = 'runtime_failure'")).toThrow();
    expect(rows(database, "review_checkout_policy_blocks_v1")).toEqual(before);
    expect(database.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    database.close();
  }
});

test.each(["cancel", "fail", "complete"] as const)("ordinary %s cannot persist a blocked disposition", (operation) => {
  const { database, repositories, job, completion } = blockedAttempt();
  try {
    expect(() => {
      if (operation === "cancel")
        repositories.cancelReviewJob(job.id, job.claimToken!, "checkout_policy_blocked", completion.detail, completion);
      else if (operation === "fail")
        repositories.failReviewJob(job.id, job.claimToken!, "checkout_policy_blocked", completion.detail, completion);
      else repositories.completeReviewJob(job.id, job.claimToken!, "APPROVED", completion.detail, completion);
    }).toThrow();
    expect(rows(database, "review_jobs")[0]).toMatchObject({ state: "RUNNING" });
    expect(rows(database, "review_checkout_policy_blocks_v1")).toEqual([]);
  } finally {
    database.close();
  }
});

test("blocked receipt grants no cleanup authority over a still-open execution", () => {
  const { database, repositories, job, custody, completion } = blockedAttempt();
  try {
    repositories.controllerWorktrees.beginExecution(custody);
    repositories.blockReviewJob(job.id, job.claimToken!, completion);
    expect(repositories.controllerWorktrees.claimOwnerCleanup(custody)).toBeUndefined();
    expect(database.sqlite.query("SELECT state FROM controller_worktree_executions_v1").all()).toEqual([
      { state: "OPEN" },
    ]);
    expect(rows(database, "review_checkout_policy_blocks_v1")).toHaveLength(1);
  } finally {
    database.close();
  }
});

test.each([
  "request",
  "ci",
  "description",
] as const)("unchanged checkout block latches automatic %s churn without queuing another attempt", (churn) => {
  const { database, repositories, repository, job, completion, identity } = blockedAttempt();
  try {
    repositories.blockReviewJob(job.id, job.claimToken!, completion);
    const originalJobs = rows(database, "review_jobs");
    const originalReceipts = rows(database, "review_checkout_policy_blocks_v1");
    const requestEpoch = churn === "request" ? "2026-12-03T01:00:00.000Z" : identity.requestEpoch;
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: job.headSha,
      source: "poll",
      requestedAt: requestEpoch,
      requestEpoch,
      requestAuthority: "assignment",
    });
    const changed = createDescriptionObservationV1({ title: "Updated title", body: "Updated body" });
    if (churn === "description")
      repositories.insertOrGetReviewDescriptionSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: job.headSha,
        baseSha: job.baseSha,
        observedDescriptionDigest: changed.observedDescriptionDigest,
        projectionDigest: changed.projection.projectionDigest,
        projection: changed.projection,
      });
    const admitted = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      job.headSha,
      "PASSED",
      undefined,
      {
        ...identity,
        requestEpoch,
        ...(churn === "ci" ? { ciFingerprint: "c".repeat(64) } : {}),
        ...(churn === "description"
          ? {
              observedDescriptionDigest: changed.observedDescriptionDigest,
              projectionDigest: changed.projection.projectionDigest,
            }
          : {}),
      },
      false,
      true,
    );
    expect(admitted).toBeNull();
    markLocalReady(repositories);
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(rows(database, "review_jobs")).toEqual(originalJobs);
    expect(rows(database, "review_checkout_policy_blocks_v1")).toEqual(originalReceipts);
    expect(repositories.dashboardStatus().cards).toEqual([
      expect.objectContaining({ lane: "Inactive", tag: "BLOCKED" }),
    ]);
  } finally {
    database.close();
  }
});

test("automatic description reconciliation cannot bypass a genuine checkout block latch", () => {
  const { database, repositories, repository, job, completion, identity } = blockedAttempt();
  try {
    repositories.blockReviewJob(job.id, job.claimToken!, completion);
    const before = rows(database, "review_jobs");
    const changed = createDescriptionObservationV1({
      title: "Changed description",
      body: "Still the same unsafe head",
    });
    expect(
      repositories.reconcileAutomaticDescriptionEdit({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: job.headSha,
        ...identity,
        requestAuthority: "assignment",
        status: "PASSED",
        observedDescriptionDigest: changed.observedDescriptionDigest,
        projectionDigest: changed.projection.projectionDigest,
        projection: changed.projection,
      }),
    ).toEqual({ outcome: "not_admitted" });
    expect(rows(database, "review_jobs")).toEqual(before);
    markLocalReady(repositories);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("blocked public execution and status stay BLOCKED rather than cancellation or CI-running queue", () => {
  const { database, repositories, repository, job, completion, identity } = blockedAttempt();
  try {
    repositories.blockReviewJob(job.id, job.claimToken!, completion);
    repositories.recordCiSnapshot(repository.id, 7, job.headSha, "PENDING", undefined, true, undefined, identity);
    expect(repositories.dashboardReviewExecutions()).toEqual([expect.objectContaining({ state: "BLOCKED" })]);
    const status = repositories.dashboardStatus();
    expect(status.jobs).toEqual([
      expect.objectContaining({ id: job.id, state: "BLOCKED", completionCode: "checkout_policy_blocked" }),
    ]);
    expect(status.cards).toEqual([expect.objectContaining({ lane: "Inactive", tag: "BLOCKED", headSha: job.headSha })]);
    expect(rows(database, "review_jobs")[0]).toMatchObject({ state: "CANCELLED" });
  } finally {
    database.close();
  }
});

test("explicit Retry remains CI-exempt and preserves the original blocked execution history", () => {
  const { database, repositories, repository, job, completion, identity } = blockedAttempt();
  try {
    repositories.blockReviewJob(job.id, job.claimToken!, completion);
    const receipts = rows(database, "review_checkout_policy_blocks_v1");
    repositories.recordCiSnapshot(repository.id, 7, job.headSha, "FAILED", undefined, false, undefined, identity);
    const ciBefore = database.sqlite.query("SELECT * FROM ci_snapshots ORDER BY rowid").all();
    const disposition = repositories.operatorRetryDisposition(job.id);
    expect(disposition.outcome).toBe("retryable");
    expect(
      repositories.retryOperatorReview(job.id, undefined, job.headSha, () =>
        repositories.enqueueReviewForPassedHead(
          repository.id,
          7,
          job.headSha,
          { ...identity, requestEpoch: "2026-12-03T01:00:00.000Z" },
          undefined,
          true,
          0,
          "manual",
        ),
      ),
    ).toBe("requeued");
    expect(repositories.dashboardReviewExecutions()).toEqual([expect.objectContaining({ state: "BLOCKED" })]);
    markLocalReady(repositories);
    const retried = repositories.claimNextReviewJob();
    expect(retried).toMatchObject({ state: "RUNNING", requestAuthority: "manual" });
    expect(retried!.claimToken).not.toBe(job.claimToken);
    expect(rows(database, "review_checkout_policy_blocks_v1")).toEqual(receipts);
    expect(database.sqlite.query("SELECT * FROM ci_snapshots ORDER BY rowid").all()).toEqual(ciBefore);
  } finally {
    database.close();
  }
});

test("a new head follows ordinary admission without erasing the old blocked receipt", () => {
  const { database, repositories, repository, job, completion, identity } = blockedAttempt();
  try {
    repositories.blockReviewJob(job.id, job.claimToken!, completion);
    const headSha = "c".repeat(40);
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: identity.requestEpoch,
      requestEpoch: identity.requestEpoch,
      requestAuthority: "assignment",
    });
    const queued = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, identity);
    expect(queued).toMatchObject({ state: "QUEUED", headSha });
    markLocalReady(repositories);
    expect(repositories.claimNextReviewJob()).toMatchObject({ state: "RUNNING", headSha });
    expect(rows(database, "review_checkout_policy_blocks_v1")).toHaveLength(1);
  } finally {
    database.close();
  }
});

test.each([
  ["none", false],
  ["APPROVED", true],
] as const)("scheduler dispatches blocked outcomes with verdict=%s", async (_label, contradictoryVerdict) => {
  const { database, repositories, job, custody, completion } = blockedAttempt(false);
  try {
    expect(repositories.requeueInterruptedReviewJob(job.id, job.claimToken!, { code: "claim_cancelled" })).toBe(true);
    markLocalReady(repositories);
    const running = runOneReview(repositories, async (claimed) => {
      if (!claimed.claimToken) throw new Error("fixture claim is absent");
      const checkoutName = controllerWorktreeName({
        repository: { owner: "acme", name: "widget" },
        pullRequestNumber: 7,
        attemptId: claimed.claimToken,
      });
      const actualCustody = {
        ...custody,
        checkoutName,
        claimToken: claimed.claimToken,
        markerDigest: controllerWorktreeMarker({
          workspaceRoot: custody.workspaceRoot,
          checkoutName,
          headSha: claimed.headSha,
          baseSha: claimed.baseSha,
        }).digest,
      };
      repositories.controllerWorktrees.reserve(actualCustody);
      expect(repositories.controllerWorktrees.beginMaterialization(actualCustody)).toBe(true);
      expect(repositories.controllerWorktrees.markMaterialized(actualCustody)).toBe(true);
      return {
        detail: completion.detail,
        completion,
        ...(contradictoryVerdict ? { verdict: "APPROVED" as const } : {}),
      };
    });
    if (contradictoryVerdict) {
      await expect(running).rejects.toThrow("blocked execution cannot carry a verdict");
      expect(rows(database, "review_checkout_policy_blocks_v1")).toEqual([]);
      expect(rows(database, "review_runs").at(-1)).toMatchObject({ state: "FAILED", outcome_kind: "runtime_failure" });
    } else {
      expect(await running).toBe(true);
      expect(rows(database, "review_checkout_policy_blocks_v1")).toHaveLength(1);
      expect(rows(database, "review_runs").at(-1)).toMatchObject({
        state: "CANCELLED",
        outcome_kind: "blocked",
        error: null,
        verdict: null,
      });
      expect(database.sqlite.query("SELECT * FROM outbox WHERE topic = 'review.failed'").all()).toEqual([]);
    }
  } finally {
    database.close();
  }
});

test("control list and show project only receipt-backed blocks, excluding them from CANCELLED", () => {
  const { database, repositories, job, completion, custody } = blockedAttempt();
  try {
    repositories.blockReviewJob(job.id, job.claimToken!, completion);
    const reader = createControlReviewReader(database);
    expect(reader.list({ state: "BLOCKED" })).toEqual([
      expect.objectContaining({
        id: job.id,
        state: "BLOCKED",
        completionCode: "checkout_policy_blocked",
        cancellable: false,
        cancellation: null,
        latestAttempt: { number: 1, state: "BLOCKED", verdict: null },
      }),
    ]);
    expect(reader.list({ state: "CANCELLED" })).toEqual([]);
    expect(reader.get(job.id)).toEqual(reader.list({ state: "BLOCKED" })[0]);
    expect(
      reader.list({
        state: "BLOCKED",
        repositoryId: job.repositoryId,
        pullRequestNumber: 7,
        headSha: job.headSha.toUpperCase(),
        limit: 1,
      }),
    ).toHaveLength(1);
    expect(reader.list({ state: "BLOCKED", pullRequestNumber: 8 })).toEqual([]);
    expect(reader.list({ state: "BLOCKED", limit: 1, offset: 1 })).toEqual([]);
    expect(isSafeControlCompletionCode("checkout_policy_blocked")).toBe(true);
    const publicJson = JSON.stringify({
      control: reader.get(job.id),
      status: repositories.dashboardStatus(),
      history: repositories.dashboardReviewExecutions(),
    });
    for (const privateValue of [custody.workspaceRoot, custody.checkoutName, custody.markerDigest, job.claimToken!])
      expect(publicJson).not.toContain(privateValue);
    expect(repositories.dashboardReviewExecutions()[0]).toMatchObject({
      state: "BLOCKED",
      outcomeCode: "checkout_policy_blocked",
      summary: "Review blocked by checkout policy; no analysis or verdict was produced.",
    });
    expect(repositories.dashboardReviewExecutions()[0]).not.toHaveProperty("result");
  } finally {
    database.close();
  }
});

test.each([
  "code_only",
  "cancelled",
  "failed",
] as const)("public projections do not guess a block from %s", (outcome) => {
  const { database, repositories, job } = blockedAttempt();
  try {
    if (outcome === "failed") repositories.failReviewJob(job.id, job.claimToken!, "runtime_failure");
    else
      repositories.cancelReviewJob(
        job.id,
        job.claimToken!,
        outcome === "code_only" ? "checkout_policy_blocked" : "claim_cancelled",
      );
    if (outcome === "code_only")
      database.sqlite
        .query("UPDATE review_jobs SET completion_code = 'checkout_policy_blocked' WHERE id = ?")
        .run(job.id);
    const state = outcome === "failed" ? "FAILED" : "CANCELLED";
    const reader = createControlReviewReader(database);
    expect(reader.get(job.id)).toMatchObject({ state, latestAttempt: { state, verdict: null } });
    expect(reader.list({ state: "BLOCKED" })).toEqual([]);
    expect(reader.list({ state })).toHaveLength(1);
    expect(repositories.dashboardReviewExecutions()[0]).toMatchObject({ state });
    expect(repositories.dashboardStatus().cards.some((card) => card.tag === "BLOCKED")).toBe(false);
  } finally {
    database.close();
  }
});

test("an automatic block survives request cleanup and the inactive window without becoming manual", () => {
  const { database, repositories, repository, job, completion } = blockedAttempt();
  const dateNow = Date.now;
  try {
    repositories.blockReviewJob(job.id, job.claimToken!, completion);
    repositories.clearReviewRequest(repository.id, 7, "review_request_removed", job.headSha);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: job.headSha,
      status: "STALE",
      staleReason: "new_request",
    });
    Date.now = () => dateNow() + 10 * 60_000;
    expect(repositories.dashboardStatus().cards).toEqual([
      expect.objectContaining({
        kind: "INACTIVE",
        lane: "Inactive",
        tag: "BLOCKED",
        jobId: job.id,
        headSha: job.headSha,
        reason: "Review blocked by checkout policy; no analysis or verdict was produced.",
      }),
    ]);
    expect(repositories.dashboardStatus().jobs).toEqual([expect.objectContaining({ id: job.id, state: "BLOCKED" })]);
    expect(repositories.listTerminalReviewCandidates(repository.id)).toEqual([
      expect.objectContaining({ pullRequestNumber: 7, inactiveCard: true }),
    ]);
    expect(rows(database, "review_jobs")[0]).toMatchObject({ request_authority: "assignment", state: "CANCELLED" });
  } finally {
    Date.now = dateNow;
    database.close();
  }
});

test.each([
  "new_head",
  "policy",
  "closed",
  "merged",
] as const)("a persistent blocked card yields to %s evidence", (change) => {
  const { database, repositories, repository, job, completion, identity } = blockedAttempt();
  try {
    repositories.blockReviewJob(job.id, job.claimToken!, completion);
    repositories.clearReviewRequest(repository.id, 7, "review_request_removed", job.headSha);
    if (change === "new_head")
      repositories.recordCiSnapshot(repository.id, 7, "c".repeat(40), "PENDING", undefined, true, undefined, identity);
    else if (change === "policy")
      database.sqlite
        .query("UPDATE repositories SET policy_digest = ? WHERE id = ?")
        .run(sha256Hex("changed-policy"), repository.id);
    else
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: job.headSha,
        status: "STALE",
        staleReason: change,
      });
    expect(repositories.dashboardStatus().cards.some((card) => card.tag === "BLOCKED")).toBe(false);
    expect(repositories.dashboardReviewExecutions()[0]).toMatchObject({ state: "BLOCKED", headSha: job.headSha });
    if (change === "closed" || change === "merged")
      expect(repositories.listTerminalReviewCandidates(repository.id)).toEqual([]);
  } finally {
    database.close();
  }
});

test.each(["stop", "completion", "manual_retry"] as const)("blocked card retains existing %s priority", (priority) => {
  const { database, repositories, repository, job, completion, identity } = blockedAttempt();
  try {
    repositories.blockReviewJob(job.id, job.claimToken!, completion);
    if (priority === "completion") {
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: job.headSha,
        status: "RESOLVED",
        reviewState: "APPROVED",
        submittedAt: new Date().toISOString(),
      });
      expect(repositories.dashboardStatus().cards).toEqual([
        expect.objectContaining({ kind: "COMPLETED", tag: "APPROVED" }),
      ]);
    } else {
      expect(
        repositories.retryOperatorReview(job.id, undefined, job.headSha, () =>
          repositories.enqueueReviewForPassedHead(
            repository.id,
            7,
            job.headSha,
            { ...identity, requestEpoch: "2026-12-03T01:00:00.000Z" },
            undefined,
            true,
            0,
            "manual",
          ),
        ),
      ).toBe("requeued");
      const reader = createControlReviewReader(database);
      expect(reader.get(job.id)).toMatchObject({
        state: "QUEUED",
        cancellable: true,
        cancellation: { kind: "queued" },
      });
      expect(reader.list({ state: "BLOCKED" })).toEqual([]);
      expect(repositories.dashboardStatus().cards).toEqual([
        expect.objectContaining({ kind: "QUEUED", tag: "QUEUED" }),
      ]);
      markLocalReady(repositories);
      const retry = repositories.claimNextReviewJob()!;
      if (
        !retry.claimToken ||
        !retry.evidenceEpoch ||
        !retry.requestEpoch ||
        !retry.ciFingerprint ||
        !retry.policyDigest
      )
        throw new Error("Retry fixture requires complete admitted authority");
      expect(repositories.dashboardStatus().cards).toEqual([expect.objectContaining({ kind: "RUNNING" })]);
      expect(reader.get(job.id)).toMatchObject({
        state: "RUNNING",
        cancellable: true,
        latestAttempt: { state: "RUNNING" },
      });
      if (priority === "stop") {
        expect(repositories.cancelReviewJobById(job.id, "cancelled_by_dashboard")).toBe("cancelled");
        expect(repositories.dashboardStatus().cards).toEqual([
          expect.objectContaining({ kind: "INACTIVE", tag: "STOPPED" }),
        ]);
      } else {
        const submittedAt = new Date().toISOString();
        const detail = { reviewId: 701, reviewHeadSha: retry.headSha, reviewState: "APPROVED", submittedAt };
        repositories.completeReviewJobAfterGjc(retry.id, retry.claimToken!, detail, {
          kind: "review_submitted",
          code: "gjc_formal_review_submitted",
          retry: "none",
          phase: "agent",
          detail,
          evidenceEpoch: retry.evidenceEpoch,
          requestEpoch: retry.requestEpoch,
          ciFingerprint: retry.ciFingerprint,
          policyDigest: retry.policyDigest,
        });
        expect(repositories.dashboardReviewExecutions().find((run) => run.attempt === 2)).toMatchObject({
          state: "COMPLETED",
          outcomeCode: "gjc_formal_review_submitted",
          result: {
            reviewState: "APPROVED",
            headSha: retry.headSha,
            submittedAt,
            reviewUrl: "https://github.com/acme/widget/pull/7#pullrequestreview-701",
          },
        });
        // The manual run has its own epoch. A verified observation explicitly
        // answers the still-projected assignment rather than guessing coverage
        // from a local verdict or weakening the native-publication fences.
        repositories.recordCompletedReviewSnapshot({
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha: retry.headSha,
          status: "RESOLVED",
          reviewState: "APPROVED",
          submittedAt,
          requestEpoch: identity.requestEpoch,
          answeredHeadSha: job.headSha,
          publisherUserId: "42",
          githubHost: "github.com",
        });
        expect(
          database.sqlite
            .query("SELECT cleared_reason FROM review_requests WHERE repository_id = ? AND pull_request_number = 7")
            .get(repository.id),
        ).toEqual({ cleared_reason: "review_submitted" });
        expect(repositories.dashboardStatus().cards).toEqual([
          expect.objectContaining({ kind: "COMPLETED", tag: "APPROVED" }),
        ]);
      }
      expect(repositories.dashboardReviewExecutions().find((run) => run.attempt === 1)).toMatchObject({
        state: "BLOCKED",
        headSha: job.headSha,
      });
    }
  } finally {
    database.close();
  }
});

test("ordinary historical failures never acquire a guessed checkout block receipt", () => {
  const { database, repositories, job } = blockedAttempt();
  try {
    repositories.failReviewJob(
      job.id,
      job.claimToken!,
      "Review checkout contains untrusted GJC runtime customization",
      { code: "runtime_failure" },
    );
    expect(rows(database, "review_runs")[0]).toMatchObject({ state: "FAILED", outcome_kind: null });
    expect(rows(database, "review_checkout_policy_blocks_v1")).toEqual([]);
  } finally {
    database.close();
  }
});
