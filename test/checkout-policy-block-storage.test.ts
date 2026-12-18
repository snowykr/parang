import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { canonicalizeJson, canonicalJsonSha256, type JsonValue, sha256Hex } from "../src/contracts/canonical.js";
import { createControlService } from "../src/control/service.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import type { DashboardControl } from "../src/http/dashboard.js";
import { controllerWorktreeMarker, controllerWorktreeName } from "../src/runtime/gjc-controller-worktree.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { bunCommandRunner } from "../src/runtime/production-command.js";
import { verifyRemoteCheckoutPolicyBlock } from "../src/runtime/remote-review-compute.js";
import { agentWorktreeMarker } from "../src/runtime/review-agent-protocol.js";
import { createControlReviewReader, isSafeControlCompletionCode } from "../src/storage/control-reviews.js";
import { ParangDatabase } from "../src/storage/database.js";
import { RemoteWorktreeCustody } from "../src/storage/remote-worktree-custody.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  CHECKOUT_POLICY_DIGEST,
  CHECKOUT_POLICY_NOTICE_TEMPLATE_VERSION,
  type CheckoutPolicyNoticeIdentity,
  checkoutPolicyNoticeActionKey,
  checkoutPolicyNoticeConditionDigest,
  checkoutPolicyNoticeMarker,
  type ReviewCompletion,
  renderCheckoutPolicyNotice,
} from "../src/storage/repository-types.js";
import { migrations } from "../src/storage/schema.js";
import { runOneReview } from "../src/workers/scheduler.js";
import { ciProof } from "./fixtures/ci-rollup.js";
import { markLocalReady } from "./fixtures/compute-environment.js";
import { seedRepositories } from "./fixtures/repositories.js";

function readyRemote(repositories: Repositories) {
  const store = repositories.computeEnvironments;
  let remote = store.add({ label: "Remote block", priority: 10, laneLimit: 1, connection: { host: "test-worker" } });
  const bytes = Buffer.concat([
    Buffer.from([0, 0, 0, 11]),
    Buffer.from("ssh-ed25519"),
    Buffer.from([0, 0, 0, 32]),
    Buffer.alloc(32, 7),
  ]);
  const fingerprint = `SHA256:${createHash("sha256").update(bytes).digest("base64").replace(/=+$/, "")}`;
  store.recordHostKeyCandidate(remote.id, remote.revision, {
    publicKey: `ssh-ed25519 ${bytes.toString("base64")}`,
    fingerprint,
  });
  remote = store.approveHostKey(remote.id, remote.revision, fingerprint);
  store.recordObservation(remote.id, {
    configurationRevision: remote.revision,
    agentIncarnation: "original-remote-incarnation",
    status: "ready",
    ready: true,
    compatible: true,
    reconciled: true,
    heartbeatAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  return remote;
}

function blockedAttempt(
  materialized = true,
  remote = false,
  database = new ParangDatabase(":memory:"),
  repositoryId = "checkout-block-repo",
  revisions = { headSha: "a".repeat(40), baseSha: "b".repeat(40) },
) {
  const repositories = new Repositories(database, { notifyReviewFailures: true });
  seedRepositories(repositories, [
    {
      id: repositoryId,
      provider: "github",
      externalId: repositoryId === "checkout-block-repo" ? "123" : repositoryId,
      owner: "acme",
      name: repositoryId === "checkout-block-repo" ? "widget" : repositoryId,
      defaultBranch: "main",
      enabled: true,
      requirePassedCi: true,
    },
  ]);
  const repository = repositories.getRepository(repositoryId)!;
  const { headSha, baseSha } = revisions;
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
  const queued = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, {
    ...identity,
    ...ciProof("SUCCESS", "SATISFIED"),
  });
  if (!queued) throw new Error("blocked receipt fixture was not admitted");
  markLocalReady(repositories);
  const environment = remote ? readyRemote(repositories) : undefined;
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
  return { database, repositories, repository, job, custody, completion, identity, environment };
}

const evidenceDirectories: string[] = [];
afterEach(() => {
  for (const directory of evidenceDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

async function remoteBlockedAttempt(receipt = true, custody = true, database?: ParangDatabase, repositoryId?: string) {
  // Real immutable objects, with a deterministic tracked direct policy input.
  const gitDir = mkdtempSync(join(tmpdir(), "parang-block-evidence-"));
  evidenceDirectories.push(gitDir);
  const git = (args: string[], stdin?: string): string => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd: gitDir,
      env: {
        PATH: process.env.PATH,
        HOME: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Policy fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Policy fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
      ...(stdin === undefined ? {} : { stdin: Buffer.from(stdin) }),
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  git(["init", "--bare", "--quiet"]);
  const emptyTree = git(["mktree"], "");
  const baseSha = git(["commit-tree", emptyTree], "base\n");
  const blob = git(["hash-object", "-w", "--stdin"], "policy fixture\n");
  const configTree = git(["mktree"], `100644 blob ${blob}\tevidence\n`);
  const headTree = git(["mktree"], `040000 tree ${configTree}\t.gjc\n`);
  const headSha = git(["commit-tree", headTree, "-p", baseSha], "head\n");
  const f = blockedAttempt(false, true, database, repositoryId, { headSha, baseSha });
  const checkoutPolicyBlock = await verifyRemoteCheckoutPolicyBlock({
    attemptId: f.job.claimToken!,
    headSha,
    baseSha,
    source: {
      attemptId: f.job.claimToken!,
      generationId: "storage-fixture",
      gitDir,
      graph: { headSha, baseSha, mergeBaseSha: baseSha },
    },
    block: f.completion.checkoutPolicyBlock!,
    runner: bunCommandRunner,
    signal: new AbortController().signal,
  });
  const completion = { ...f.completion, checkoutPolicyBlock };
  const claimToken = f.job.claimToken!;
  const environmentId = f.environment!.id;
  const descriptorDigest = "d".repeat(64);
  const agentIncarnation = "original-remote-incarnation";
  expect(
    f.repositories.computeEnvironments.transitionReservation(claimToken, "RESERVED", "DISPATCHING", {
      descriptorDigest,
      agentId: "stable-remote-agent",
    }),
  ).toBeTrue();
  expect(f.repositories.computeEnvironments.transitionReservation(claimToken, "DISPATCHING", "RUNNING")).toBeTrue();
  const negative = {
    claimToken,
    jobId: f.job.id,
    environmentId,
    agentId: "stable-remote-agent",
    agentIncarnation,
    descriptorDigest,
    resultDigest: "e".repeat(64),
    outcome: { kind: "checkout_policy_blocked" as const, checkoutPolicyBlock },
  };
  if (receipt) expect(f.repositories.recordNegativeComputeResult(negative)).toBeTrue();
  const message = {
    version: 1 as const,
    type: "worktree_custody" as const,
    environmentId,
    agentIncarnation,
    attemptId: claimToken,
    descriptorDigest,
    markerDigest: sha256Hex(agentWorktreeMarker(environmentId, claimToken, descriptorDigest)),
    // Host-local opaque metadata, deliberately not a controller checkout name.
    workspaceRoot: "/remote/host-only/workspaces",
    checkoutName: claimToken,
    drained: true,
    custodyDisposition: "normal_success" as const,
  };
  const remoteCustody = new RemoteWorktreeCustody(f.database);
  if (custody) expect(remoteCustody.recordHeld(message, claimToken, agentIncarnation)).toBeTrue();
  return { ...f, completion, negative, message, remoteCustody };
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
        latestAttempt: {
          number: 1,
          state: "BLOCKED",
          verdict: null,
          environmentId: "local",
          environmentLabel: "Local",
        },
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
        ...ciProof("SUCCESS", "SATISFIED"),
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
    const queued = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, {
      ...identity,
      ...ciProof("SUCCESS", "SATISFIED"),
    });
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
        latestAttempt: {
          number: 1,
          state: "BLOCKED",
          verdict: null,
          environmentId: "local",
          environmentLabel: "Local",
        },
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

test("migration 107 to 108 retains local notice custody and admits separately bound remote notice custody", async () => {
  const directory = mkdtempSync(join(tmpdir(), "parang-block-upgrade-"));
  const path = join(directory, "upgrade.sqlite");
  const legacy = new Database(path, { create: true, strict: true });
  let oldDb: ParangDatabase | undefined;
  let upgraded: ParangDatabase | undefined;
  try {
    legacy.exec(
      "PRAGMA foreign_keys=ON; CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)",
    );
    for (const migration of migrations.filter((entry) => entry.version <= 107)) {
      if (migration.version === 72) legacy.exec("PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON");
      legacy.transaction(() => {
        legacy.exec(migration.sql);
        legacy.query("INSERT INTO schema_migrations VALUES (?,?)").run(migration.version, new Date().toISOString());
      })();
      if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table=OFF; PRAGMA foreign_keys=ON");
    }
    oldDb = new ParangDatabase(path, legacy);
    // Frozen v107 rows: current admission APIs read later management columns.
    const repositorySettings = {
      id: "checkout-block-repo",
      provider: "github" as const,
      externalId: "123",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
    };
    const reviewConfigId = policyReviewConfigId(repositorySettings, "github.com");
    const policyDigest = gjcReviewPolicyDigest();
    const headSha = "a".repeat(40),
      baseSha = "b".repeat(40);
    const requestEpoch = "2026-12-03T00:00:00.000Z";
    const description = createDescriptionObservationV1({ title: "Blocked checkout", body: "Fixture description" });
    const ciFingerprint = sha256Hex("v107-ci");
    const evidenceEpoch = canonicalJsonSha256({
      repositoryId: repositorySettings.id,
      pullRequestNumber: 7,
      headSha,
      baseSha,
      reviewConfigId,
      policyDigest,
      requestEpoch,
      ciFingerprint,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    });
    const timestamp = new Date().toISOString();
    const token = "legacy-run",
      jobId = "legacy-job";
    const workspaceRoot = "/tmp/parang-checkout-block-storage";
    const checkoutName = controllerWorktreeName({
      repository: { owner: "acme", name: "widget" },
      pullRequestNumber: 7,
      attemptId: token,
    });
    const marker = controllerWorktreeMarker({ workspaceRoot, checkoutName, headSha, baseSha });
    legacy
      .query(`INSERT INTO repositories (id,provider,external_id,owner,name,default_branch,enabled,review_config_id,policy_digest,github_host,created_at,updated_at)
      VALUES (?, 'github', ?, 'acme', 'widget', 'main', 1, ?, ?, 'github.com', ?, ?)`)
      .run(repositorySettings.id, repositorySettings.externalId, reviewConfigId, policyDigest, timestamp, timestamp);
    legacy
      .query(`INSERT INTO review_requests (repository_id,pull_request_number,head_sha,requested_at,source,observed_at,request_epoch,request_authority)
      VALUES (?,7,?,?,'poll',?,?,'assignment')`)
      .run(repositorySettings.id, headSha, requestEpoch, timestamp, requestEpoch);
    legacy
      .query(`INSERT INTO review_description_snapshots (repository_id,pull_request_number,head_sha,base_sha,observed_description_digest,projection_digest,projection_json,observed_at)
      VALUES (?,7,?,?,?,?,?,?)`)
      .run(
        repositorySettings.id,
        headSha,
        baseSha,
        description.observedDescriptionDigest,
        description.projection.projectionDigest,
        canonicalizeJson(description.projection as unknown as JsonValue),
        timestamp,
      );
    legacy
      .query(`INSERT INTO ci_snapshots (id,repository_id,pull_request_number,head_sha,status,observed_at,running,authorization_fingerprint,review_config_id,policy_digest)
      VALUES ('legacy-ci',?,7,?,'PASSED',?,0,?,?,?)`)
      .run(repositorySettings.id, headSha, timestamp, ciFingerprint, reviewConfigId, policyDigest);
    legacy
      .query(`INSERT INTO review_jobs (id,repository_id,pull_request_number,head_sha,base_sha,review_config_id,ci_snapshot_id,state,priority,requested_at,started_at,heartbeat_at,lease_expires_at,claim_token,evidence_epoch,request_epoch,ci_fingerprint,policy_digest,observed_description_digest,projection_digest,request_authority)
      VALUES (?,?,7,?,?,?,'legacy-ci','RUNNING',0,?,?,?,?,?,?,?,?,?,?,?,'assignment')`)
      .run(
        jobId,
        repositorySettings.id,
        headSha,
        baseSha,
        reviewConfigId,
        timestamp,
        timestamp,
        timestamp,
        "2999-01-01T00:00:00.000Z",
        token,
        evidenceEpoch,
        requestEpoch,
        ciFingerprint,
        policyDigest,
        description.observedDescriptionDigest,
        description.projection.projectionDigest,
      );
    legacy
      .query(`INSERT INTO review_runs (id,job_id,attempt,state,started_at,evidence_epoch,request_epoch,ci_fingerprint,phase)
      VALUES (?,?,1,'RUNNING',?,?,?,?, 'controller')`)
      .run(token, jobId, timestamp, evidenceEpoch, requestEpoch, ciFingerprint);
    legacy
      .query(`INSERT INTO controller_worktree_custody_v1 (workspace_root,checkout_name,job_id,repository_id,pull_request_number,head_sha,base_sha,evidence_epoch,state,created_at,updated_at,marker_digest,claim_token,execution_protocol)
      VALUES (?,?,?,?,7,?,?,?,'MATERIALIZED',?,?,?,?,1)`)
      .run(
        workspaceRoot,
        checkoutName,
        jobId,
        repositorySettings.id,
        headSha,
        baseSha,
        evidenceEpoch,
        timestamp,
        timestamp,
        marker.digest,
        token,
      );
    const block = {
      schemaVersion: 1 as const,
      checkoutPolicyDigest: CHECKOUT_POLICY_DIGEST,
      blockedInputsDigest: sha256Hex(canonicalizeJson(["evidence"])),
      paths: [".gjc/evidence"],
      omittedPathCount: 0,
    };
    const f = { repository: repositorySettings, job: { id: jobId, claimToken: token, headSha, baseSha } };
    expect(legacy.query("SELECT name FROM sqlite_schema WHERE name='environment_requeue_items'").get()).toBeNull();
    expect(legacy.query("SELECT max(version) AS version FROM schema_migrations").get()).toEqual({ version: 107 });
    const identity: CheckoutPolicyNoticeIdentity = {
      version: 1,
      purpose: "checkout_policy_notice",
      githubHost: "github.com",
      repositoryId: f.repository.id,
      pullRequestNumber: 7,
      headSha: f.job.headSha,
      baseSha: f.job.baseSha,
      reasonCode: "checkout_policy_blocked",
      checkoutPolicyDigest: block.checkoutPolicyDigest,
      blockedInputsDigest: block.blockedInputsDigest,
    };
    const body = renderCheckoutPolicyNotice(identity, block);
    // Exercise the published 107 triggers with a genuine local claim/custody.
    // Current blockReviewJob writes the 108-only remote FK, so retain the old
    // transaction's exact persisted shape here rather than rewriting history.
    oldDb.transaction(() => {
      legacy
        .query(`INSERT INTO review_checkout_policy_blocks_v1 (
        id,run_id,job_id,repository_id,pull_request_number,github_host,head_sha,base_sha,evidence_epoch,request_epoch,ci_fingerprint,
        review_config_id,policy_digest,observed_description_digest,projection_digest,request_authority,reason_code,
        checkout_policy_digest,blocked_inputs_digest,paths_json,omitted_path_count,workspace_root,checkout_name,marker_digest,created_at
      ) SELECT 'legacy-block',j.claim_token,j.id,j.repository_id,j.pull_request_number,repo.github_host,j.head_sha,j.base_sha,j.evidence_epoch,
        j.request_epoch,j.ci_fingerprint,j.review_config_id,j.policy_digest,j.observed_description_digest,j.projection_digest,j.request_authority,
        'checkout_policy_blocked',?,?,?,?,c.workspace_root,c.checkout_name,c.marker_digest,?
        FROM review_jobs j JOIN repositories repo ON repo.id=j.repository_id JOIN controller_worktree_custody_v1 c ON c.claim_token=j.claim_token
        WHERE j.id=?`)
        .run(
          block.checkoutPolicyDigest,
          block.blockedInputsDigest,
          canonicalizeJson([...block.paths]),
          block.omittedPathCount,
          new Date().toISOString(),
          f.job.id,
        );
      legacy
        .query(`INSERT INTO review_checkout_policy_notices_v1 (
        id,condition_digest,identity_version,purpose,github_host,repository_id,pull_request_number,head_sha,base_sha,checkout_policy_digest,reason_code,
        blocked_inputs_digest,action_key,marker,body,body_digest,template_version,publication_target,publisher_user_id,publisher_host,publisher_login,
        origin_block_receipt_id,authorizing_block_receipt_id,state,created_at,updated_at
      ) VALUES ('legacy-notice',?,1,'checkout_policy_notice','github.com',?,7,?,?,?,'checkout_policy_blocked',?,?,?,?,?,?,'pr_comment','42','github.com','reviewer',
        'legacy-block','legacy-block','PENDING',?,?)`)
        .run(
          checkoutPolicyNoticeConditionDigest(identity),
          f.repository.id,
          f.job.headSha,
          f.job.baseSha,
          block.checkoutPolicyDigest,
          block.blockedInputsDigest,
          checkoutPolicyNoticeActionKey(identity),
          checkoutPolicyNoticeMarker(identity),
          body,
          sha256Hex(body),
          CHECKOUT_POLICY_NOTICE_TEMPLATE_VERSION,
          new Date().toISOString(),
          new Date().toISOString(),
        );
      legacy
        .query(
          `UPDATE review_runs SET state='CANCELLED',outcome_kind='blocked',outcome_code='checkout_policy_blocked',phase='controller',finished_at=? WHERE id=?`,
        )
        .run(new Date().toISOString(), f.job.claimToken!);
      legacy
        .query(
          `UPDATE review_jobs SET state='CANCELLED',completion_code='checkout_policy_blocked',claim_token=NULL,lease_expires_at=NULL,heartbeat_at=NULL,finished_at=? WHERE id=?`,
        )
        .run(new Date().toISOString(), f.job.id);
    });
    const receiptBefore = legacy
      .query<Record<string, unknown>, []>("SELECT * FROM review_checkout_policy_blocks_v1")
      .get();
    if (!receiptBefore) throw new Error("Expected historical local policy receipt");
    const noticeBefore = legacy.query("SELECT * FROM review_checkout_policy_notices_v1").get();
    oldDb.close();
    oldDb = undefined;
    upgraded = new ParangDatabase(path);
    expect(upgraded.sqlite.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    expect(upgraded.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(upgraded.sqlite.query("SELECT * FROM review_checkout_policy_blocks_v1").get()).toEqual({
      ...receiptBefore,
      remote_custody_id: null,
    });
    expect(upgraded.sqlite.query("SELECT * FROM review_checkout_policy_notices_v1").get()).toEqual(noticeBefore);
    const repositories = new Repositories(upgraded);
    const localNoticeClaim = repositories.claimCheckoutPolicyNotice("legacy-notice")!;
    expect(localNoticeClaim).not.toBeNull();
    expect(repositories.fenceCheckoutPolicyNotice(localNoticeClaim)).toBeTrue();
    const local = repositories.computeEnvironments.get("local")!;
    repositories.computeEnvironments.confirmLocal(local.revision, { laneLimit: 1, resumeAdmission: true });
    const remote = await remoteBlockedAttempt(true, true, upgraded, "remote-upgraded-repo");
    repositories.blockReviewJob(remote.job.id, remote.negative.claimToken, remote.completion, {
      publisherUserId: "42",
      publisherHost: "github.com",
      publisherLogin: "reviewer",
    });
    const remoteNotice = upgraded.sqlite
      .query<{ id: string }, [string]>("SELECT id FROM review_checkout_policy_notices_v1 WHERE repository_id=?")
      .get(remote.repository.id)!;
    const remoteNoticeClaim = repositories.claimCheckoutPolicyNotice(remoteNotice.id)!;
    expect(remoteNoticeClaim).not.toBeNull();
    expect(repositories.fenceCheckoutPolicyNotice(remoteNoticeClaim)).toBeTrue();
    expect(upgraded.sqlite.query("SELECT * FROM controller_worktree_custody_v1").all()).toHaveLength(1);
    expect(upgraded.sqlite.query("SELECT * FROM review_checkout_policy_blocks_v1").all()).toHaveLength(2);
    expect(upgraded.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    oldDb?.close();
    upgraded?.close();
    if (!oldDb && !upgraded) legacy.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each([
  "RUNNING",
  "RELEASED",
] as const)("remote checkout block settles from exact retained custody after %s without local rows", async (state) => {
  const f = await remoteBlockedAttempt();
  try {
    if (state === "RELEASED")
      expect(f.repositories.computeEnvironments.releaseReservation(f.negative.claimToken, "drained")).toBeTrue();
    const receiptId = f.repositories.blockReviewJob(f.job.id, f.negative.claimToken, f.completion, {
      publisherUserId: "42",
      publisherHost: "github.com",
      publisherLogin: "reviewer",
    });
    expect(rows(f.database, "review_checkout_policy_blocks_v1")).toEqual([
      expect.objectContaining({
        id: receiptId,
        run_id: f.negative.claimToken,
        workspace_root: null,
        checkout_name: null,
        remote_custody_id: f.remoteCustody.listHeld()[0]!.custodyId,
        marker_digest: f.message.markerDigest,
      }),
    ]);
    expect(rows(f.database, "review_jobs")[0]).toMatchObject({
      state: "CANCELLED",
      completion_code: "checkout_policy_blocked",
      claim_token: null,
      error: null,
    });
    expect(rows(f.database, "review_runs")[0]).toMatchObject({
      state: "CANCELLED",
      outcome_kind: "blocked",
      outcome_code: "checkout_policy_blocked",
      verdict: null,
      error: null,
    });
    expect(f.database.sqlite.query("SELECT * FROM controller_worktree_custody_v1").all()).toEqual([]);
    expect(f.repositories.readAcceptedComputeResult(f.negative.claimToken)).toBeNull();
    expect(() =>
      f.database.sqlite.exec(
        "INSERT OR REPLACE INTO compute_negative_result_receipts SELECT * FROM compute_negative_result_receipts",
      ),
    ).toThrow("immutable");
    expect(f.remoteCustody.listHeld()[0]).toMatchObject({ state: "HELD", custodyDisposition: "normal_success" });
    expect(f.database.sqlite.query("SELECT result_digest FROM remote_worktree_custody").get()).toEqual({
      result_digest: null,
    });
    for (const table of ["review_publication_intents", "action_reservations", "outbox"])
      expect(f.database.sqlite.query(`SELECT * FROM ${table}`).all()).toEqual([]);
    expect(f.repositories.dashboardStatus().cards).toEqual([expect.objectContaining({ tag: "BLOCKED" })]);
    // Notice publication uses the same exact remote receipt, not a local-path JOIN.
    const notice = f.database.sqlite
      .query<{ id: string }, []>("SELECT id FROM review_checkout_policy_notices_v1")
      .get()!;
    const claim = f.repositories.claimCheckoutPolicyNotice(notice.id);
    expect(claim).not.toBeNull();
    expect(claim!.id).toBe(notice.id);
    expect(f.repositories.fenceCheckoutPolicyNotice(claim!)).toBeTrue();
    expect(f.database.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(() =>
      f.database.sqlite.query("UPDATE remote_worktree_custody SET descriptor_digest=?").run("f".repeat(64)),
    ).toThrow("immutable");
    expect(() =>
      f.database.sqlite.query("UPDATE remote_worktree_custody SET claim_token=?").run("other-attempt"),
    ).toThrow("immutable");
    expect(() => f.database.sqlite.exec("DELETE FROM remote_worktree_custody")).toThrow();
  } finally {
    f.database.close();
  }
});

test.each([
  "missing_receipt",
  "missing_custody",
  "agent",
  "incarnation",
  "descriptor",
  "configuration",
  "marker",
  "checkout_name",
  "ambiguous",
  "different_attempt",
  "block_digest",
  "block_paths",
  "block_omitted",
  "expired",
  "accepted",
] as const)("remote checkout block rejects %s without settling or manufacturing local custody", async (failure) => {
  const f = await remoteBlockedAttempt(
    failure !== "missing_receipt" && failure !== "agent",
    failure !== "missing_custody",
  );
  try {
    let completion = f.completion;
    if (failure === "agent")
      expect(f.repositories.recordNegativeComputeResult({ ...f.negative, agentId: "other-agent" })).toBeFalse();
    if (failure === "incarnation")
      f.database.sqlite.exec("UPDATE remote_worktree_custody SET agent_incarnation='other-incarnation'");
    if (failure === "descriptor")
      f.database.sqlite.query("UPDATE remote_worktree_custody SET descriptor_digest=?").run("f".repeat(64));
    if (failure === "configuration")
      f.database.sqlite.exec("UPDATE remote_worktree_custody SET configuration_revision=configuration_revision+1");
    if (failure === "marker")
      f.database.sqlite.query("UPDATE remote_worktree_custody SET marker_digest=?").run("f".repeat(64));
    if (failure === "checkout_name")
      f.database.sqlite.exec("UPDATE remote_worktree_custody SET checkout_name='reported-path-is-not-authority'");
    if (failure === "ambiguous") f.database.sqlite.exec("UPDATE remote_worktree_custody SET disposition_ambiguous=1");
    if (failure === "different_attempt")
      f.database.sqlite.exec("UPDATE remote_worktree_custody SET attempt_id='other-attempt'");
    if (failure === "block_digest")
      completion = {
        ...completion,
        checkoutPolicyBlock: { ...completion.checkoutPolicyBlock!, blockedInputsDigest: "f".repeat(64) },
      };
    if (failure === "block_paths")
      completion = {
        ...completion,
        checkoutPolicyBlock: { ...completion.checkoutPolicyBlock!, paths: [".gjc/fixture.txt"] },
      };
    if (failure === "block_omitted")
      completion = { ...completion, checkoutPolicyBlock: { ...completion.checkoutPolicyBlock!, omittedPathCount: 1 } };
    if (failure === "expired")
      f.database.sqlite.exec("UPDATE review_jobs SET lease_expires_at='2000-01-01T00:00:00.000Z'");
    if (failure === "accepted")
      f.database.sqlite.exec("UPDATE compute_environment_reservations SET accepted_at='2026-12-07T00:00:00.000Z'");
    expect(() =>
      f.repositories.blockReviewJob(f.job.id, f.negative.claimToken, completion, {
        publisherUserId: "42",
        publisherHost: "github.com",
        publisherLogin: "reviewer",
      }),
    ).toThrow();
    expect(rows(f.database, "review_jobs")[0]).toMatchObject({ state: "RUNNING", claim_token: f.negative.claimToken });
    expect(rows(f.database, "review_checkout_policy_blocks_v1")).toEqual([]);
    expect(f.database.sqlite.query("SELECT * FROM controller_worktree_custody_v1").all()).toEqual([]);
    expect(f.database.sqlite.query("SELECT * FROM review_checkout_policy_notices_v1").all()).toEqual([]);
  } finally {
    f.database.close();
  }
});

test("remote checkout policy transport ACK is not controller block or notice authority", async () => {
  const f = await remoteBlockedAttempt();
  try {
    const completion = {
      ...f.completion,
      checkoutPolicyBlock: JSON.parse(JSON.stringify(f.completion.checkoutPolicyBlock)),
    };
    // The authenticated negative receipt remains independently useful for ACK.
    expect(f.repositories.readNegativeComputeResult(f.negative.claimToken)?.outcome).toEqual(f.negative.outcome);
    expect(() =>
      f.repositories.blockReviewJob(f.job.id, f.negative.claimToken, completion, {
        publisherUserId: "42",
        publisherHost: "github.com",
        publisherLogin: "reviewer",
      }),
    ).toThrow("independent controller policy verification");
    expect(rows(f.database, "review_jobs")[0]).toMatchObject({ state: "RUNNING", claim_token: f.negative.claimToken });
    expect(rows(f.database, "review_checkout_policy_blocks_v1")).toEqual([]);
    expect(f.database.sqlite.query("SELECT * FROM review_checkout_policy_notices_v1").all()).toEqual([]);
    expect(createControlReviewReader(f.database).list({ state: "BLOCKED" })).toEqual([]);
    expect(f.repositories.readAcceptedComputeResult(f.negative.claimToken)).toBeNull();
  } finally {
    f.database.close();
  }
});

test("remote custody marker preserves previously persisted canonical bytes and digest", () => {
  const persistedMarker =
    '{"attemptId":"claim-one","descriptorDigest":"dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd","environmentId":"ssh-one","schemaVersion":1}';
  expect(agentWorktreeMarker("ssh-one", "claim-one", "d".repeat(64))).toBe(persistedMarker);
  expect(sha256Hex(persistedMarker)).toBe("1200fb5dcb774cf85bd312036514e5d9cdf46c2a6cd9a5a14c660eb8adf437ad");
});

test("remote checkout block result may precede custody but cannot settle until custody is retained", async () => {
  const f = await remoteBlockedAttempt(true, false);
  try {
    expect(() => f.repositories.blockReviewJob(f.job.id, f.negative.claimToken, f.completion)).toThrow(
      "remote custody",
    );
    expect(rows(f.database, "review_jobs")[0]).toMatchObject({ state: "RUNNING" });
    expect(f.remoteCustody.recordHeld(f.message, f.negative.claimToken, f.negative.agentIncarnation)).toBeTrue();
    expect(f.repositories.blockReviewJob(f.job.id, f.negative.claimToken, f.completion)).toBeString();
    expect(rows(f.database, "review_runs")[0]).toMatchObject({ outcome_kind: "blocked" });
  } finally {
    f.database.close();
  }
});

test("remote checkout notice loses authority on a conflicting authenticated custody replay", async () => {
  const f = await remoteBlockedAttempt();
  try {
    f.repositories.blockReviewJob(f.job.id, f.negative.claimToken, f.completion, {
      publisherUserId: "42",
      publisherHost: "github.com",
      publisherLogin: "reviewer",
    });
    const notice = f.database.sqlite
      .query<{ id: string }, []>("SELECT id FROM review_checkout_policy_notices_v1")
      .get()!;
    const claim = f.repositories.claimCheckoutPolicyNotice(notice.id)!;
    expect(claim).not.toBeNull();
    expect(
      f.remoteCustody.recordHeld(
        { ...f.message, workspaceRoot: "/other-host-path" },
        f.negative.claimToken,
        f.negative.agentIncarnation,
      ),
    ).toBeFalse();
    expect(f.repositories.fenceCheckoutPolicyNotice(claim)).toBeFalse();
    expect(f.database.sqlite.query("SELECT post_fenced_at FROM review_checkout_policy_notices_v1").get()).toEqual({
      post_fenced_at: null,
    });
  } finally {
    f.database.close();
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
