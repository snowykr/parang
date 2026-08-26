import { expect, test } from "bun:test";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { ReviewIngressDispatcher } from "../src/ingress/dispatch.js";
import { createProductionRuntime } from "../src/runtime/production.js";
import { createReviewFactSnapshotV1 } from "../src/runtime/gjc-lane-broker.js";
import { ExactHeadSnapshotError } from "../src/runtime/gjc-exact-head-snapshot.js";
import { runGjcReviewController, type GjcLaneLauncher } from "../src/runtime/gjc-review-controller.js";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";

import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { reconcileStartup } from "../src/workers/reconciler.js";
import { dispatchDaemonWebhook } from "../src/cli/main.js";
import { cancelControllerReview } from "../src/cli/daemon/run.js";
import { runOneReview } from "../src/workers/scheduler.js";
import { ControlPlaneMetrics, PrometheusMetrics } from "../src/observability/metrics.js";
import { LEGACY_PUBLICATION_STALE_ERROR, makeDescriptionSnapshotKey } from "../src/storage/repository-types.js";

const head = "a".repeat(40);
const base = "b".repeat(40);
const configId = "c".repeat(64);
const repository = { id: "repo-1", provider: "github" as const, externalId: "acme/widget", owner: "acme", name: "widget", defaultBranch: "main", enabled: true, reviewConfigId: configId };
const config = { providers: {}, repositories: [repository], gjc: { preset: "lunamaxxing" } };

function sealedCiFingerprint(headSha: string, baseSha: string): string {
  return sha256Hex(canonicalizeJson({
    headSha: headSha.toLowerCase(),
    baseSha: baseSha.toLowerCase(),
    requiredChecks: [],
    evidence: [{ name: "required", state: "SUCCESS", bucket: "pass", running: false }],
  }));
}

function recordReview(
  repositories: Repositories,
  status: "PASSED" | "FAILED",
  input: { readonly repositoryId?: string; readonly pullRequestNumber?: number; readonly headSha?: string; readonly baseSha?: string; readonly title?: string; readonly body?: string } = {},
) {
  const repositoryId = input.repositoryId ?? repository.id;
  const pullRequestNumber = input.pullRequestNumber ?? 7;
  const exactHeadSha = input.headSha ?? head;
  const exactBaseSha = input.baseSha ?? base;
  const description = createDescriptionObservationV1({ title: input.title ?? "Initial review", body: input.body ?? "Review body" });
  repositories.insertOrGetReviewDescriptionSnapshot({ repositoryId, pullRequestNumber, headSha: exactHeadSha, baseSha: exactBaseSha, observedDescriptionDigest: description.observedDescriptionDigest, projectionDigest: description.projection.projectionDigest, projection: description.projection });
  const ciFingerprint = sealedCiFingerprint(exactHeadSha, exactBaseSha);
  return repositories.recordCiAndEnqueue(repositoryId, pullRequestNumber, exactHeadSha, status, undefined, {
    baseSha: exactBaseSha,
    reviewConfigId: repository.reviewConfigId,
    ciFingerprint,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
  });
}

function snapshot(generation = "1") {
  const path = "src/runtime/review-controller-contract.ts";
  const source = "export function validateChangeSummary() { return 'receipt-bound semantic summaries'; }\n";
  const diff = new TextEncoder().encode(`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1 @@\n+${source}`);
  return createReviewFactSnapshotV1({ repository: { owner: "acme", name: "widget" }, pullRequestNumber: 7, headSha: head, baseSha: base, reviewPolicyId: "d".repeat(64), reviewConfigId: configId, generation, manifest: [{ status: "M", oldPath: path, newPath: path }], diff, files: new Map([[path, new TextEncoder().encode(source)]]), ciSummary: { passed: true }, prMetadata: { state: "OPEN" } });
}

function result(input: Parameters<GjcLaneLauncher>[0], output: string) {
  const sdkSessionId = `sdk-session-${input.allocationId}`;
  const sdkTaskId = `sdk-task-${input.allocationId}`;
  input.onAgentRunStarted(sdkSessionId, sdkTaskId);
  return { protocolSessionNonce: input.protocolSessionNonce, protocolLaneNonce: input.protocolLaneNonce, sdkSessionId, sdkTaskId, result: { schemaVersion: 1 as const, allocationId: input.allocationId, generation: input.snapshot.generation, lane: input.lane, status: "COMPLETE" as const, snapshotDigest: input.snapshot.digest, output, outputDigest: sha256Hex(output), findings: [], limitations: [], coverage: `coverage ${input.lane}` } };
}

function authoritativeLauncher(): GjcLaneLauncher {
  return async (input) => {
    const output = JSON.stringify({ lane: input.lane, evidence: "strict artifact" });
    return result(input, output);
  };
}

function fakeSessionFactory(invoked: { value: number }, malformed = false, mismatchedEvidence = false, replayReceipt = false, rejectFirst = false, transportFailure = false, skipEvidenceRead = false): any {
  let evidence: { receiptId: string; snapshotDigest: string; projectionDigest: string } | undefined;
  let firstEvidence: typeof evidence;
  let summaryCalls = 0;
  let forcedToolName: string | undefined;
  let subscriber: ((event: unknown) => void) | undefined;
  return async (options: any) => ({ session: {
    sessionId: "sdk-controller", subscribe: (listener: (event: unknown) => void) => { subscriber = listener; return () => { subscriber = undefined; }; }, dispose: async () => undefined,
    setForcedToolChoice: (name: string) => { forcedToolName = name; },
    prompt: async (_text: string, promptOptions?: { toolChoice?: { name?: string } }) => {
      const name = forcedToolName ?? promptOptions?.toolChoice?.name;
      forcedToolName = undefined;
      const tool = options.customTools.find((candidate: any) => candidate.name === name);
      if (!tool || !name) throw new Error(`missing controller tool ${name ?? "unknown"}`);
      invoked.value += 1;
      subscriber?.({ type: "tool_execution_start", toolName: name });
      if (name === "parang_change_evidence") {
        if (skipEvidenceRead) return;
        const response = await tool.execute("fake", {});
        evidence = JSON.parse(response.content[0].text);
        firstEvidence ??= evidence;
      } else if (name === "parang_change_summary_submit") {
        summaryCalls += 1;
        if (transportFailure) throw new Error("controller summary transport failure");
        const boundEvidence = replayReceipt && summaryCalls > 1 ? firstEvidence : evidence;
        await tool.execute("fake", malformed ? {} : {
          schemaVersion: 1,
          receiptId: boundEvidence?.receiptId,
          snapshotDigest: mismatchedEvidence ? "0".repeat(64) : boundEvidence?.snapshotDigest,
          projectionDigest: mismatchedEvidence ? "0".repeat(64) : boundEvidence?.projectionDigest,
          changeSummary: rejectFirst && summaryCalls === 1 ? "APPROVED after review." : "This pull request adds bounded semantic change summaries backed by sealed exact-head evidence.",
        });
      } else await tool.execute("fake", {});
      subscriber?.({ type: "tool_execution_end", toolName: name });
    },
  } });
}

function gateway(
  reviews: Array<Record<string, unknown>>,
  priorReviews: readonly { readonly state: string; readonly commitId: string; readonly login: string; readonly submittedAt: string }[] = [],
  reviewRequests: readonly { readonly login: string; readonly requestedAt: string }[] = [{ login: "parang-bot", requestedAt: "2026-08-20T00:00:00Z" }],
): GhGateway {
  const pr = { number: 7, authorLogin: "another-user", headRefOid: head, baseRefOid: base, title: "Initial review", body: "Review body", state: "OPEN", isDraft: false, mergeable: "MERGEABLE" };
  return {
    verifyUser: async () => ({ login: "parang-bot" }), getPullRequest: async () => pr,
    listReviewRequestedPullRequests: async () => [{ number: 7, headSha: pr.headRefOid, baseSha: pr.baseRefOid }],
    getPullRequestReviews: async () => priorReviews, getPullRequestReviewRequests: async () => reviewRequests,
    getPullRequestChecks: async () => [{ name: "required", state: "SUCCESS", bucket: "pass", link: null, workflow: null }],
    preflightFormalReview: async () => undefined,
    run: async (args) => {
      if (args.includes("GET")) return { exitCode: 0, stdout: JSON.stringify(reviews), stderr: "" };
      const body = String(args.find((value) => value.startsWith("body=")) ?? "").slice(5);
      const commitId = String(args.find((value) => value.startsWith("commit_id=")) ?? "").slice(10);
      reviews.push({ state: "APPROVED", body, commit_id: commitId, user: { login: "parang-bot" } });
      return { exitCode: 0, stdout: "{}", stderr: "" };
    },
  };
}

test("production ingress rejects publication without coherent CI identity", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const reviews: Array<Record<string, unknown>> = [];
    const invoked = { value: 0 };
    const runtime = await createProductionRuntime({ config, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: {
      gateway: gateway(reviews), launchLane: authoritativeLauncher(), sessionFactory: fakeSessionFactory(invoked),
      createWorktree: async () => ({ path: "/worktree", cleanup: async () => undefined }),
      materializeSnapshot: async (input) => snapshot(input.generation),
    } });
    const description = createDescriptionObservationV1({ title: "Initial review", body: "Review body" });
    const ingress = new ReviewIngressDispatcher({ repositories, resolver: { resolve: async () => ({ repositoryId: repository.id, pullRequestNumber: 7, actor: "owner", headSha: head, baseSha: base, presetId: "lunamaxxing", pullRequestUrl: "https://github.com/acme/widget/pull/7", observedDescriptionDigest: description.observedDescriptionDigest, projectionDigest: description.projection.projectionDigest, intentProjection: description.projection }) }, queue: (intent) => { repositories.insertOrGetReviewDescriptionSnapshot({ repositoryId: intent.repositoryId, pullRequestNumber: intent.pullRequestNumber, headSha: intent.headSha, baseSha: intent.baseSha, observedDescriptionDigest: intent.observedDescriptionDigest!, projectionDigest: intent.projectionDigest!, projection: intent.intentProjection! }); repositories.recordCiAndEnqueue(intent.repositoryId, intent.pullRequestNumber, intent.headSha, "PASSED", undefined, { baseSha: intent.baseSha, reviewConfigId: configId, observedDescriptionDigest: intent.observedDescriptionDigest!, projectionDigest: intent.projectionDigest! }); } });
    expect(await ingress.dispatch({ source: "manual", dedupeKey: "request-1", repositoryId: repository.id, pullRequestNumber: 7, actor: "owner", presetId: "lunamaxxing", pullRequestUrl: "https://github.com/acme/widget/pull/7" })).toBe("accepted");
    const abandoned = repositories.claimNextReviewJob();
    expect(abandoned).not.toBeNull();
    expect(reconcileStartup({ repositories }).recoveredReviewJobs).toBe(1);
    const job = repositories.claimNextReviewJob();
    expect(job).not.toBeNull();
    await expect(runtime.executeReview(job!)).resolves.toMatchObject({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { code: "ci_not_authorized" } });
    expect(invoked.value).toBe(2);
    expect(reviews).toHaveLength(0);
    const terminalSession = repositories.reviewControllerStatus().find((session) => session.state === "SUCCEEDED");
    if (!terminalSession) throw new Error("expected succeeded controller session");
    const jobStateBeforeTerminalCancel = database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(job!.id)?.state;
    const runStateBeforeTerminalCancel = database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_runs WHERE job_id = ? ORDER BY attempt DESC LIMIT 1").get(job!.id)?.state;
    expect(cancelControllerReview(repositories, runtime, terminalSession.sessionId)).toBe("terminal");
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(job!.id)?.state).toBe(jobStateBeforeTerminalCancel);
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_runs WHERE job_id = ? ORDER BY attempt DESC LIMIT 1").get(job!.id)?.state).toBe(runStateBeforeTerminalCancel);
  } finally { database.close(); }
});

test("explicit manual authority reviews an open PR without a bot reviewer assignment", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const reviews: Array<Record<string, unknown>> = [];
    const api = gateway(reviews, [], [{ login: "probepark", requestedAt: "2026-08-24T00:00:00Z" }]);
    api.listReviewRequestedPullRequests = async () => [];
    const runtime = await createProductionRuntime({ config, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: {
      gateway: api, launchLane: authoritativeLauncher(), sessionFactory: fakeSessionFactory({ value: 0 }),
      createWorktree: async () => ({ path: "/worktree", cleanup: async () => undefined }), materializeSnapshot: async (input) => snapshot(input.generation),
    } });
    expect(await runtime.discoverOpenPullRequests?.(repository)).toEqual([]);
    const description = createDescriptionObservationV1({ title: "Initial review", body: "Review body" });
    repositories.insertOrGetReviewDescriptionSnapshot({ repositoryId: repository.id, pullRequestNumber: 7, headSha: head, baseSha: base, observedDescriptionDigest: description.observedDescriptionDigest, projectionDigest: description.projection.projectionDigest, projection: description.projection });
    const snapshotId = repositories.recordCiSnapshot(repository.id, 7, head, "PASSED", undefined, false, sealedCiFingerprint(head, base));
    const queued = repositories.enqueueReviewForPassedHead(repository.id, 7, head, { baseSha: base, reviewConfigId: configId, ciFingerprint: sealedCiFingerprint(head, base), observedDescriptionDigest: description.observedDescriptionDigest, projectionDigest: description.projection.projectionDigest }, snapshotId, true, 0, "manual");
    expect(queued?.requestAuthority).toBe("manual");
    const claimed = repositories.claimNextReviewJob();
    expect(claimed?.requestAuthority).toBe("manual");
    await runtime.executeReview(claimed!);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({ commit_id: head });
  } finally { database.close(); }
});

test("production review-request authority admits same-head edits only with a fresh request epoch", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const configured = { ...repository, useWebhook: true };
    const repositories = new Repositories(database);
    repositories.upsertRepository(configured);
    const initialDescription = createDescriptionObservationV1({ title: "Initial review", body: "Review body" });
    const editedDescription = createDescriptionObservationV1({ title: "Edited review", body: "Edited body" });
    const requestEpoch = "2026-08-25T00:00:00.000Z";
    const priorReviewAt = "2026-08-24T00:00:00.000Z";
    let title = "Initial review";
    let body = "Review body";
    let assignment = true;
    let currentRequestEpoch: string | undefined = requestEpoch;
    const api: GhGateway = {
      verifyUser: async () => ({ login: "parang-bot" }),
      getPullRequest: async () => ({ number: 7, authorLogin: "another-user", headRefOid: head, baseRefOid: base, title, body, state: "OPEN", isDraft: false, mergeable: "MERGEABLE" }),
      listReviewRequestedPullRequests: async () => assignment ? [{ number: 7, headSha: head, baseSha: base }] : [],
      getPullRequestReviews: async () => [{ state: "APPROVED", commitId: head, login: "parang-bot", submittedAt: priorReviewAt }],
      getPullRequestReviewRequests: async () => currentRequestEpoch === undefined ? [] : [{ login: "parang-bot", requestedAt: currentRequestEpoch }],
      getPullRequestChecks: async () => [{ name: "required", state: "SUCCESS", bucket: "pass", link: null, workflow: null }],
      preflightFormalReview: async () => undefined,
      run: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }),
    };
    repositories.upsertReviewRequest({ repositoryId: configured.id, pullRequestNumber: 7, headSha: head, source: "poll", requestedAt: requestEpoch, requestEpoch });
    repositories.insertOrGetReviewDescriptionSnapshot({ repositoryId: configured.id, pullRequestNumber: 7, headSha: head, baseSha: base, observedDescriptionDigest: initialDescription.observedDescriptionDigest, projectionDigest: initialDescription.projection.projectionDigest, projection: initialDescription.projection });
    const initial = repositories.recordCiAndEnqueue(configured.id, 7, head, "PASSED", undefined, { baseSha: base, reviewConfigId: configId, ciFingerprint: sealedCiFingerprint(head, base), observedDescriptionDigest: initialDescription.observedDescriptionDigest, projectionDigest: initialDescription.projection.projectionDigest });
    if (!initial) throw new Error("expected initial automatic job");
    const runtime = await createProductionRuntime({ config: { ...config, repositories: [configured] }, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: { gateway: api, launchLane: authoritativeLauncher() } });
    expect(await runtime.isReviewRequested?.(configured, 7, head)).toEqual({ requested: true, requestEpoch });

    title = "Edited review";
    body = "Edited body";
    const webhook = (deliveryId: string) => ({ deliveryId, event: "pull_request" as const, payload: { action: "edited", number: 7, repository: { full_name: configured.externalId }, pull_request: { number: 7, head: { sha: head } }, sender: { login: "owner" } } });
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [configured] }, runtime, webhook("edited-active"));
    expect(database.sqlite.query<{ state: string; request_epoch: string | null; observed_description_digest: string | null }, [string]>("SELECT state, request_epoch, observed_description_digest FROM review_jobs WHERE id = ?").get(initial.id)).toEqual({ state: "QUEUED", request_epoch: requestEpoch, observed_description_digest: editedDescription.observedDescriptionDigest });

    currentRequestEpoch = priorReviewAt;
    expect(await runtime.isReviewRequested?.(configured, 7, head)).toEqual({ requested: false, requestEpoch: "" });
    title = "Stale edit";
    body = "Stale body";
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [configured] }, runtime, webhook("edited-stale"));
    expect(database.sqlite.query<{ request_epoch: string | null; observed_description_digest: string | null }, [string]>("SELECT request_epoch, observed_description_digest FROM review_jobs WHERE id = ?").get(initial.id)).toEqual({ request_epoch: requestEpoch, observed_description_digest: editedDescription.observedDescriptionDigest });

    assignment = false;
    currentRequestEpoch = undefined;
    expect(await runtime.isReviewRequested?.(configured, 7, head)).toEqual({ requested: false, requestEpoch: "" });
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [configured] }, runtime, webhook("edited-absent"));
    expect(database.sqlite.query<{ request_epoch: string | null; observed_description_digest: string | null }, [string]>("SELECT request_epoch, observed_description_digest FROM review_jobs WHERE id = ?").get(initial.id)).toEqual({ request_epoch: requestEpoch, observed_description_digest: editedDescription.observedDescriptionDigest });
  } finally { database.close(); }
});

test("manual admission identity blocks publication after title or body drift", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const reviews: Array<Record<string, unknown>> = [];
    const api = gateway(reviews);
    let title = "Initial review";
    const body = "Review body";
    api.getPullRequest = async () => ({ number: 7, authorLogin: "another-user", headRefOid: head, baseRefOid: base, title, body, state: "OPEN", isDraft: true, mergeable: "MERGEABLE" });
    const runtime = await createProductionRuntime({ config, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: {
      gateway: api, launchLane: authoritativeLauncher(), sessionFactory: fakeSessionFactory({ value: 0 }),
      createWorktree: async () => ({ path: "/worktree", cleanup: async () => undefined }), materializeSnapshot: async (input) => snapshot(input.generation),
    } });
    const description = createDescriptionObservationV1({ title, body });
    repositories.insertOrGetReviewDescriptionSnapshot({ repositoryId: repository.id, pullRequestNumber: 7, headSha: head, baseSha: base, observedDescriptionDigest: description.observedDescriptionDigest, projectionDigest: description.projection.projectionDigest, projection: description.projection });
    const queued = repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED", undefined, { baseSha: base, reviewConfigId: configId, observedDescriptionDigest: description.observedDescriptionDigest, projectionDigest: description.projection.projectionDigest });
    if (!queued) throw new Error("expected manual review job");
    expect(queued).toMatchObject({ observedDescriptionDigest: description.observedDescriptionDigest, projectionDigest: description.projection.projectionDigest });
    expect(database.sqlite.query<{ count: number }, [string, number, string, string]>("SELECT COUNT(*) AS count FROM review_description_snapshots WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ?").get(repository.id, 7, head, base)).toEqual({ count: 1 });
    database.sqlite.query("UPDATE review_jobs SET request_authority = 'manual' WHERE id = ?").run(queued.id);
    title = "Edited review";
    const claimed = repositories.claimNextReviewJob();
    await expect(runtime.executeReview(claimed!)).resolves.toMatchObject({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { code: "description_changed" } });
    expect(reviews).toHaveLength(0);
  } finally { database.close(); }
});

test("a summary bound to the wrong evidence fails closed without publication", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const reviews: Array<Record<string, unknown>> = [];
    const invoked = { value: 0 };
    const runtime = await createProductionRuntime({ config, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: {
      gateway: gateway(reviews), launchLane: authoritativeLauncher(), sessionFactory: fakeSessionFactory(invoked, false, true),
      createWorktree: async () => ({ path: "/worktree", cleanup: async () => undefined }),
      materializeSnapshot: async (input) => snapshot(input.generation),
    } });
    const queued = recordReview(repositories, "PASSED");
    if (!queued) throw new Error("expected queued review");
    const job = repositories.claimNextReviewJob();
    if (!job) throw new Error("expected claimed review");
    await expect(runtime.executeReview(job)).resolves.toMatchObject({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { code: "controller_summary_rejected" } });
    expect(invoked.value).toBe(4);
    expect(reviews).toEqual([]);
  } finally { database.close(); }
});

test("a malformed summary submission consumes the bounded validation retry then fails closed", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const reviews: Array<Record<string, unknown>> = [];
    const invoked = { value: 0 };
    const runtime = await createProductionRuntime({ config, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: {
      gateway: gateway(reviews), launchLane: authoritativeLauncher(), sessionFactory: fakeSessionFactory(invoked, true),
      createWorktree: async () => ({ path: "/worktree", cleanup: async () => undefined }), materializeSnapshot: async (input) => snapshot(input.generation),
    } });
    recordReview(repositories, "PASSED");
    const job = repositories.claimNextReviewJob();
    if (!job) throw new Error("expected claimed review");
    await expect(runtime.executeReview(job)).resolves.toMatchObject({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { code: "controller_summary_rejected", summaryAttempts: [{ attempt: 1, evidenceToolInvoked: true, summaryToolInvoked: true, rejection: "summary_validation" }, { attempt: 2, evidenceToolInvoked: true, summaryToolInvoked: true, rejection: "summary_validation" }] } });
    expect(invoked.value).toBe(4);
    expect(reviews).toEqual([]);
  } finally { database.close(); }
});

test("scheduler terminalizes summary rejection as a retryable failed job", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database); repositories.upsertRepository(repository);
    const reviews: Array<Record<string, unknown>> = [];
    const runtime = await createProductionRuntime({ config, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: {
      gateway: gateway(reviews), launchLane: authoritativeLauncher(), sessionFactory: fakeSessionFactory({ value: 0 }, true),
      createWorktree: async () => ({ path: "/worktree", cleanup: async () => undefined }), materializeSnapshot: async (input) => snapshot(input.generation),
    } });
    const queued = recordReview(repositories, "PASSED");
    if (!queued) throw new Error("expected queued review");
    expect(await runOneReview(repositories, runtime.executeReview)).toBeTrue();
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(queued.id)?.state).toBe("FAILED");
    expect(database.sqlite.query<{ state: string }, []>("SELECT state FROM review_sessions ORDER BY generation DESC LIMIT 1").get()?.state).toBe("FAILED");
    expect(reviews).toEqual([]);
  } finally { database.close(); }
});

test("a validation rejection rereads evidence and succeeds with the new attempt receipt", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database); repositories.upsertRepository(repository);
    const reviews: Array<Record<string, unknown>> = []; const invoked = { value: 0 };
    const runtime = await createProductionRuntime({ config, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: {
      gateway: gateway(reviews), launchLane: authoritativeLauncher(), sessionFactory: fakeSessionFactory(invoked, false, false, false, true),
      createWorktree: async () => ({ path: "/worktree", cleanup: async () => undefined }), materializeSnapshot: async (input) => snapshot(input.generation),
    } });
    recordReview(repositories, "PASSED");
    const job = repositories.claimNextReviewJob(); if (!job) throw new Error("expected claimed review");
    await runtime.executeReview(job);
    expect(invoked.value).toBe(4); expect(reviews).toHaveLength(1);
  } finally { database.close(); }
});

test("a receipt from the first attempt cannot authorize the second attempt", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database); repositories.upsertRepository(repository);
    const reviews: Array<Record<string, unknown>> = []; const invoked = { value: 0 };
    const runtime = await createProductionRuntime({ config, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: {
      gateway: gateway(reviews), launchLane: authoritativeLauncher(), sessionFactory: fakeSessionFactory(invoked, false, false, true, true),
      createWorktree: async () => ({ path: "/worktree", cleanup: async () => undefined }), materializeSnapshot: async (input) => snapshot(input.generation),
    } });
    recordReview(repositories, "PASSED");
    const job = repositories.claimNextReviewJob(); if (!job) throw new Error("expected claimed review");
    await expect(runtime.executeReview(job)).resolves.toMatchObject({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { code: "controller_summary_rejected" } });
    expect(invoked.value).toBe(4); expect(reviews).toEqual([]);
  } finally { database.close(); }
});

test("a summary transport failure is not retried", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database); repositories.upsertRepository(repository);
    const reviews: Array<Record<string, unknown>> = []; const invoked = { value: 0 };
    const runtime = await createProductionRuntime({ config, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: {
      gateway: gateway(reviews), launchLane: authoritativeLauncher(), sessionFactory: fakeSessionFactory(invoked, false, false, false, false, true),
      createWorktree: async () => ({ path: "/worktree", cleanup: async () => undefined }), materializeSnapshot: async (input) => snapshot(input.generation),
    } });
    recordReview(repositories, "PASSED");
    const job = repositories.claimNextReviewJob(); if (!job) throw new Error("expected claimed review");
    await expect(runtime.executeReview(job)).resolves.toMatchObject({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { code: "controller_runtime_transient" } });
    expect(invoked.value).toBe(2); expect(reviews).toEqual([]);
  } finally { database.close(); }
});

test("summary submission before the active attempt reads evidence fails closed", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database); repositories.upsertRepository(repository);
    const reviews: Array<Record<string, unknown>> = []; const invoked = { value: 0 };
    const runtime = await createProductionRuntime({ config, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: {
      gateway: gateway(reviews), launchLane: authoritativeLauncher(), sessionFactory: fakeSessionFactory(invoked, false, false, false, false, false, true),
      createWorktree: async () => ({ path: "/worktree", cleanup: async () => undefined }), materializeSnapshot: async (input) => snapshot(input.generation),
    } });
    recordReview(repositories, "PASSED");
    const job = repositories.claimNextReviewJob(); if (!job) throw new Error("expected claimed review");
    await expect(runtime.executeReview(job)).resolves.toMatchObject({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { code: "controller_summary_rejected", summaryAttempts: [{ attempt: 1, evidenceToolInvoked: true, summaryToolInvoked: false, rejection: "evidence_tool_rejected" }, { attempt: 2, evidenceToolInvoked: true, summaryToolInvoked: false, rejection: "evidence_tool_rejected" }] } });
    expect(invoked.value).toBe(2); expect(reviews).toEqual([]);
  } finally { database.close(); }
});


test("#4720 retries failed synthesis when the current review request is newer than the latest review", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const retryGateway = gateway([], [{ state: "APPROVED", commitId: head, login: "parang-bot", submittedAt: "2026-08-21T17:19:00Z" }], [{ login: "parang-bot", requestedAt: "2026-08-21T18:58:00Z" }]);
    retryGateway.listReviewRequestedPullRequests = async () => [{ number: 4720, headSha: head, baseSha: base }];
    const runtime = await createProductionRuntime({ config, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: {
      gateway: retryGateway,
      launchLane: authoritativeLauncher(), sessionFactory: fakeSessionFactory({ value: 0 }),
      createWorktree: async () => ({ path: "/worktree", cleanup: async () => undefined }),
      materializeSnapshot: async (input) => snapshot(input.generation),
    } });
    const queued = recordReview(repositories, "PASSED", { pullRequestNumber: 4720 });
    if (!queued) throw new Error("expected #4720 review job");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("expected #4720 claimed review job");
    repositories.failReviewJob(claimed.id, claimed.claimToken, "controller synthesis failed: transient provider response");
    const failed = repositories.getRetryableFailedJob(claimed.id);
    if (!failed || runtime.retryReviewJobRequest === undefined) throw new Error("expected retry authority for #4720");
    const live = await runtime.retryReviewJobRequest(failed, repository);
    expect(live).toMatchObject({ status: "requeued", baseSha: base });
    if (typeof live === "string") throw new Error("unexpected blocked retry result");
    expect(repositories.retryFailedReviewJob(claimed.id, live.snapshotId, failed.priority, live.baseSha)).toBe("requeued");
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(claimed.id)).toEqual({ state: "QUEUED" });
  } finally { database.close(); }
});

test("explicit retry queues behind running CI instead of returning ci_blocked", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const gatedRepository = { ...repository, requirePassedCi: true };
    repositories.upsertRepository(gatedRepository);
    const retryGateway = gateway([], [], [{ login: "parang-bot", requestedAt: "2026-08-21T18:58:00Z" }]);
    retryGateway.listReviewRequestedPullRequests = async () => [{ number: 4721, headSha: head, baseSha: base }];
    retryGateway.getPullRequestChecks = async () => [{ name: "required", state: "IN_PROGRESS", bucket: "pending", link: null, workflow: null, running: true }];
    const runtime = await createProductionRuntime({ config, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: {
      gateway: retryGateway,
      launchLane: authoritativeLauncher(), sessionFactory: fakeSessionFactory({ value: 0 }),
      createWorktree: async () => ({ path: "/worktree", cleanup: async () => undefined }),
      materializeSnapshot: async (input) => snapshot(input.generation),
    } });
    const queued = recordReview(repositories, "PASSED", { pullRequestNumber: 4721 });
    if (!queued) throw new Error("expected #4721 review job");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("expected #4721 claimed review job");
    repositories.failReviewJob(claimed.id, claimed.claimToken, "controller synthesis failed: transient provider response");
    const failed = repositories.getRetryableFailedJob(claimed.id);
    if (!failed || runtime.retryReviewJobRequest === undefined) throw new Error("expected retry authority for #4721");

    const live = await runtime.retryReviewJobRequest(failed, gatedRepository);
    expect(live).toMatchObject({ status: "requeued", baseSha: base });
    if (typeof live === "string") throw new Error("unexpected blocked retry result");
    expect(repositories.retryFailedReviewJob(claimed.id, live.snapshotId, failed.priority, live.baseSha)).toBe("requeued");
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(claimed.id)).toEqual({ state: "QUEUED" });
    expect(database.sqlite.query<{ status: string; running: number }, [string]>("SELECT status, running FROM ci_snapshots WHERE id = ?").get(live.snapshotId)).toEqual({ status: "PENDING", running: 1 });
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally { database.close(); }
});

test("a submitted review suppresses an older still-visible review request", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const reviews: Array<Record<string, unknown>> = [];
    const runtime = await createProductionRuntime({ config, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: {
      gateway: gateway(reviews, [{ state: "CHANGES_REQUESTED", commitId: head, login: "parang-bot", submittedAt: "2026-08-20T00:01:00Z" }]),
      launchLane: async () => { throw new Error("already-reviewed head must not launch lanes"); },
      createWorktree: async () => { throw new Error("already-reviewed head must not create a worktree"); },
    } });
    recordReview(repositories, "PASSED");

    expect(await runOneReview(repositories, runtime.executeReview)).toBeTrue();
    expect(reviews).toEqual([]);
    expect(database.sqlite.query<{ state: string }, []>("SELECT state FROM review_jobs ORDER BY requested_at DESC LIMIT 1").get()).toEqual({ state: "CANCELLED" });
  } finally { database.close(); }
});

test("dashboard cancellation before formal submission prevents GitHub publication", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const reviews: Array<Record<string, unknown>> = [];
    let jobId = "";
    const cancellationLauncher: GjcLaneLauncher = async (input) => {
      const launched = await authoritativeLauncher()(input);
      if (input.lane === "A5") expect(repositories.cancelDashboardJob(jobId, "cancelled_by_dashboard")).toMatchObject({ outcome: "cancelled", jobId });
      return launched;
    };
    const runtime = await createProductionRuntime({ config, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: {
      gateway: gateway(reviews), launchLane: cancellationLauncher, sessionFactory: fakeSessionFactory({ value: 0 }),
      createWorktree: async () => ({ path: "/worktree", cleanup: async () => undefined }), materializeSnapshot: async (input) => snapshot(input.generation),
    } });
    recordReview(repositories, "PASSED");
    const job = repositories.claimNextReviewJob();
    if (!job) throw new Error("expected a claimed review job");
    jobId = job.id;

    await expect(runtime.executeReview(job)).rejects.toThrow();
    expect(reviews).toEqual([]);
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toEqual({ state: "CANCELLED" });
  } finally { database.close(); }
});

test("an oversized exact-head snapshot completes owner-confirmation once without launching or publishing", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const reviews: Array<Record<string, unknown>> = [];
    let launched = 0;
    let snapshots = 0;
    const runtime = await createProductionRuntime({ config, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: {
      gateway: gateway(reviews),
      launchLane: async () => { launched += 1; throw new Error("controller must not launch"); },
      createWorktree: async () => ({ path: "/worktree", cleanup: async () => undefined }),
      materializeSnapshot: async () => {
        snapshots += 1;
        throw new ExactHeadSnapshotError("Exact-head snapshot changed-path limit exceeded");
      },
    } });
    recordReview(repositories, "PASSED");
    expect(await runOneReview(repositories, runtime.executeReview)).toBeTrue();
    expect(snapshots).toBe(1);
    expect(launched).toBe(0);
    expect(reviews).toEqual([]);
    const completed = database.sqlite.query<{ state: string; verdict: string; detail_json: string }, []>("SELECT state, verdict, detail_json FROM review_runs ORDER BY attempt DESC LIMIT 1").get();
    expect(completed?.state).toBe("FAILED");
    expect(completed?.verdict).toBeNull();
    expect(JSON.parse(completed?.detail_json ?? "null")).toMatchObject({ phase: "controller", code: "snapshot_capacity_exceeded", limitation: "Exact-head snapshot changed-path limit exceeded" });
    expect(await runOneReview(repositories, runtime.executeReview)).toBeFalse();
  } finally { database.close(); }
});

test("inconclusive lanes remain lifecycle successes for synthesis but publish no formal review", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const reviews: Array<Record<string, unknown>> = [];
    const inconclusiveLauncher: GjcLaneLauncher = async (input) => {
      const output = JSON.stringify({ lane: input.lane, evidence: "host coverage incomplete" });
      const launched = result(input, output);
      return { ...launched, result: { ...launched.result, status: "INCONCLUSIVE" } };
    };
    const runtime = await createProductionRuntime({ config, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: {
      gateway: gateway(reviews), launchLane: inconclusiveLauncher, sessionFactory: fakeSessionFactory({ value: 0 }),
      createWorktree: async () => ({ path: "/worktree", cleanup: async () => undefined }),
      materializeSnapshot: async (input) => snapshot(input.generation),
    } });
    const queued = recordReview(repositories, "PASSED")!;
    const execution = await runtime.executeReview(repositories.claimNextReviewJob()!);
    expect(execution.verdict).toBe("OWNER_CONFIRMATION_REQUIRED");
    expect(reviews).toHaveLength(0);
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_lane_allocations WHERE state = 'SUCCEEDED'").get()?.count).toBe(5);
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(queued.id)?.state).toBe("RUNNING");
  } finally { database.close(); }
});

test("a post-bind lane failure records FAILED and retries once with a fresh allocation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    let failed = false;
    const registry = new PrometheusMetrics();
    const metrics = new ControlPlaneMetrics(registry);
    const launcher: GjcLaneLauncher = async (input) => {
      if (input.lane === "A1" && !failed) {
        failed = true;
        input.onAgentRunStarted(`sdk-session-${input.allocationId}`, `sdk-task-${input.allocationId}`);
        throw new Error("worker disconnected after identity binding");
      }
      return authoritativeLauncher()(input);
    };
    await runGjcReviewController({
      stores: repositories,
      generation: { repositoryId: repository.id, pullRequestNumber: 7, headSha: head, baseSha: base, presetId: "lunamaxxing", generation: 1 },
      controllerTaskId: "retry-bound-lane",
      preset: "lunamaxxing",
      cwd: "/worktree",
      agentDir: "/agent",
      snapshot: snapshot(),
      launchLane: launcher,
      sessionFactory: fakeSessionFactory({ value: 0 }),
      metrics,
    });
    const attempts = database.sqlite.query<{ attempt: number; state: string; lease_token: string | null; error: string | null }, []>(
      "SELECT attempt, state, lease_token, error FROM review_lane_allocations WHERE lane = 'A1' ORDER BY attempt",
    ).all();
    expect(attempts).toEqual([
      { attempt: 1, state: "FAILED", lease_token: null, error: "Error: worker disconnected after identity binding" },
      { attempt: 2, state: "SUCCEEDED", lease_token: null, error: null },
    ]);
    expect(registry.render()).toContain('parang_lane_allocations_total{state="failed"} 1');
    expect(registry.render()).toContain("parang_lane_retries_total 1");
  } finally { database.close(); }
});

test("#4784 all lanes preserve provider root errors, retry transient failures once, and terminalize without synthesis", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const invoked = { value: 0 };
    const launcher: GjcLaneLauncher = async () => {
      const error = Object.assign(new Error("isolated lane failed [assistant_error]: upstream model overloaded"), {
        diagnostics: {
          category: "assistant_error",
          rootError: "Provider returned HTTP 503: model overloaded",
          rootCause: "transportFailure=upstream_overloaded; retry-after=1",
          retryable: true,
          evidence: "event.error.errorMessage preserved from provider terminal event",
        },
      });
      throw error;
    };
    const runtime = await createProductionRuntime({ config, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: {
      gateway: gateway([]), launchLane: launcher, sessionFactory: fakeSessionFactory(invoked),
      createWorktree: async () => ({ path: "/worktree", cleanup: async () => undefined }),
      materializeSnapshot: async (input) => snapshot(input.generation),
    } });
    const queued = recordReview(repositories, "PASSED");
    expect(queued).not.toBeNull();
    expect(await runOneReview(repositories, runtime.executeReview)).toBeTrue();
    expect(invoked.value).toBe(0);
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(queued!.id)?.state).toBe("FAILED");
    expect(database.sqlite.query<{ state: string }, []>("SELECT state FROM review_sessions ORDER BY generation DESC LIMIT 1").get()?.state).toBe("FAILED");
    const attempts = database.sqlite.query<{ lane: string; attempt: number; state: string; terminal_json: string | null }, []>("SELECT lane, attempt, state, terminal_json FROM review_lane_allocations ORDER BY lane, attempt").all();
    expect(attempts).toHaveLength(10);
    expect(attempts.every((attempt) => attempt.state === "FAILED")).toBeTrue();
    expect(JSON.parse(attempts[0]!.terminal_json ?? "null")).toMatchObject({ category: "assistant_error", rootError: "Provider returned HTTP 503: model overloaded", rootCause: "transportFailure=upstream_overloaded; retry-after=1", retryable: true });
    const status = repositories.reviewControllerStatus().find((session) => session.state === "FAILED");
    expect(status?.lanes.every((lane) => lane.diagnostic && (lane.diagnostic as { rootError?: string }).rootError === "Provider returned HTTP 503: model overloaded")).toBeTrue();
  } finally { database.close(); }
});

test("AbortError terminally cancels a production job without retry", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);

    let laneStarted!: () => void;
    const started = new Promise<void>((resolve) => { laneStarted = resolve; });
    const blockingLauncher: GjcLaneLauncher = async (input) => {
      laneStarted();
      await new Promise<never>((_, reject) => input.signal.addEventListener("abort", () => reject(input.signal.reason), { once: true }));
      throw new Error("unreachable");
    };
    const runtime = await createProductionRuntime({ config, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: {
      gateway: gateway([]), launchLane: blockingLauncher, sessionFactory: fakeSessionFactory({ value: 0 }),
      createWorktree: async () => ({ path: "/worktree", cleanup: async () => undefined }),
      materializeSnapshot: async (input) => snapshot(input.generation),
    } });
    const queued = recordReview(repositories, "PASSED")!;
    const claimed = repositories.claimNextReviewJob()!;
    const execution = runtime.executeReview(claimed);
    await started;
    const activeSession = repositories.reviewControllerStatus().find((session) => session.state === "ADMITTED");
    if (!activeSession || !runtime.abortReviewSession) throw new Error("production runtime must expose active-session cancellation");
    expect(cancelControllerReview(repositories, runtime, activeSession.sessionId)).toBe("cancelled");
    await expect(execution).rejects.toMatchObject({ name: "AbortError", message: "cancelled_by_chat" });
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(queued.id)?.state).toBe("CANCELLED");
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_runs WHERE job_id = ? ORDER BY attempt DESC LIMIT 1").get(queued.id)?.state).toBe("CANCELLED");
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally { database.close(); }
});

test("a stale pre-controller head rolls over once to a stable latest head under the current CI policy", async () => {
  const nextHead = "d".repeat(40);
  for (const [requirePassedCi, check, expectedJobs] of [
    [true, { name: "required", state: "FAILURE", bucket: "fail", link: null, workflow: null }, 1],
    [false, { name: "required", state: "FAILURE", bucket: "fail", link: null, workflow: null }, 2],
    [true, { name: "required", state: "SUCCESS", bucket: "pass", link: null, workflow: null }, 2],
  ] as const) {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const policyRepository = { ...repository, requirePassedCi };
      repositories.upsertRepository(policyRepository);
      const api: GhGateway = {
        verifyUser: async () => ({ login: "parang-bot" }),
        listReviewRequestedPullRequests: async () => [{ number: 7, headSha: nextHead, baseSha: base }],
        getPullRequestReviews: async () => [], getPullRequestReviewRequests: async () => [{ login: "parang-bot", requestedAt: "2026-08-20T00:00:00Z" }],
        getPullRequest: async () => ({ number: 7, authorLogin: "another-user", headRefOid: nextHead, baseRefOid: base, title: "Rollover", body: "Stable description", state: "OPEN", isDraft: false, mergeable: "MERGEABLE" }),
        getPullRequestChecks: async () => [check],
        run: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }),
      };
      const runtime = await createProductionRuntime({ config: { ...config, repositories: [policyRepository] }, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: {
        gateway: api, launchLane: authoritativeLauncher(), sessionFactory: fakeSessionFactory({ value: 0 }),
      } });
      const old = recordReview(repositories, "PASSED", { title: "Rollover", body: "Stable description" })!;
      const claimed = repositories.claimNextReviewJob()!;
      await expect(runtime.executeReview(claimed)).resolves.toMatchObject({ completion: { kind: "stale_head" } });
      if (repositories.hasLiveReviewClaim(old.id, claimed.claimToken!)) repositories.cancelReviewJob(old.id, claimed.claimToken!, "Review job became stale before controller execution.");
      expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()?.count).toBe(expectedJobs);
      expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(old.id)?.state).toBe("CANCELLED");
      if (expectedJobs === 2) {
        const fresh = repositories.claimNextReviewJob();
        expect(fresh).toMatchObject({ headSha: nextHead, baseSha: base, reviewConfigId: configId });
        const description = createDescriptionObservationV1({ title: "Rollover", body: "Stable description" });
        expect(fresh).toMatchObject({ observedDescriptionDigest: description.observedDescriptionDigest, projectionDigest: description.projection.projectionDigest });
        expect(database.sqlite.query<{ count: number }, [string, number, string, string]>("SELECT COUNT(*) AS count FROM review_description_snapshots WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ?").get(repository.id, 7, nextHead, base)).toEqual({ count: 1 });
      }
      await expect(runtime.executeReview(claimed)).resolves.toMatchObject({ completion: { kind: "stale_head" } });
      expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()?.count).toBe(expectedJobs);
    } finally { database.close(); }
  }
});

test("a head that changes while rollover checks are observed is not queued", async () => {
  const intermediateHead = "d".repeat(40);
  const finalHead = "e".repeat(40);
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    let pullReads = 0;
    const api: GhGateway = {
      verifyUser: async () => ({ login: "parang-bot" }),
      listReviewRequestedPullRequests: async () => [{ number: 7, headSha: finalHead, baseSha: base }],
      getPullRequestReviews: async () => [], getPullRequestReviewRequests: async () => [{ login: "parang-bot", requestedAt: "2026-08-20T00:00:00Z" }],
      getPullRequest: async () => {
        const read = ++pullReads;
        return { number: 7, authorLogin: "another-user", headRefOid: read < 3 ? intermediateHead : finalHead, baseRefOid: base, title: read === 3 ? "First rollover description" : "Second rollover description", body: "Stable description", state: "OPEN", isDraft: false, mergeable: "MERGEABLE" };
      },
      getPullRequestChecks: async () => [{ name: "required", state: "SUCCESS", bucket: "pass", link: null, workflow: null }],
      run: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }),
    };
    const runtime = await createProductionRuntime({ config, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: {
      gateway: api, launchLane: authoritativeLauncher(), sessionFactory: fakeSessionFactory({ value: 0 }),
    } });
    recordReview(repositories, "PASSED", { title: "Second rollover description", body: "Stable description" });
    const claimed = repositories.claimNextReviewJob()!;
    await expect(runtime.executeReview(claimed)).resolves.toMatchObject({ completion: { kind: "stale_head" } });
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()?.count).toBe(1);
  } finally { database.close(); }
});

test("a head change immediately before formal POST publishes nothing stale and queues the latest head", async () => {
  const nextHead = "d".repeat(40);
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    let pullReads = 0;
    let posts = 0;
    const reviews: Array<Record<string, unknown>> = [];
    const api: GhGateway = {
      verifyUser: async () => ({ login: "parang-bot" }),
      listReviewRequestedPullRequests: async () => [{ number: 7, headSha: pullReads >= 5 ? nextHead : head, baseSha: base }],
      getPullRequestReviews: async () => [], getPullRequestReviewRequests: async () => [{ login: "parang-bot", requestedAt: "2026-08-20T00:00:00Z" }],
      getPullRequest: async () => ({ number: 7, authorLogin: "another-user", headRefOid: ++pullReads >= 5 ? nextHead : head, baseRefOid: base, title: "Rollover", body: "Stable description", state: "OPEN", isDraft: false, mergeable: "MERGEABLE" }),
      getPullRequestChecks: async () => [{ name: "required", state: "SUCCESS", bucket: "pass", link: null, workflow: null }],
      preflightFormalReview: async () => undefined,
      run: async (args) => {
        if (args.includes("POST")) posts++;
        return { exitCode: 0, stdout: args.includes("GET") ? JSON.stringify(reviews) : "{}", stderr: "" };
      },
    };
    const runtime = await createProductionRuntime({ config, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: {
      gateway: api, launchLane: authoritativeLauncher(), sessionFactory: fakeSessionFactory({ value: 0 }),
      createWorktree: async () => ({ path: "/worktree", cleanup: async () => undefined }),
      materializeSnapshot: async (input) => snapshot(input.generation),
    } });
    recordReview(repositories, "PASSED", { title: "Rollover", body: "Stable description" });
    const claimed = repositories.claimNextReviewJob()!;
    await expect(runtime.executeReview(claimed)).resolves.toMatchObject({ completion: { kind: "stale_head" } });
    expect(posts).toBe(0);
    expect(repositories.claimNextReviewJob()).toMatchObject({ headSha: nextHead, baseSha: base, reviewConfigId: configId });
  } finally { database.close(); }
});

test("CI failure publication rejects description drift during final tuple observation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const description = createDescriptionObservationV1({ title: "Initial review", body: "Stable description" });
    const requestEpoch = "2026-08-20T00:00:00Z";
    repositories.upsertReviewRequest({ repositoryId: repository.id, pullRequestNumber: 7, headSha: head, source: "webhook", requestedAt: requestEpoch });
    repositories.insertOrGetReviewDescriptionSnapshot({ repositoryId: repository.id, pullRequestNumber: 7, headSha: head, baseSha: base, observedDescriptionDigest: description.observedDescriptionDigest, projectionDigest: description.projection.projectionDigest, projection: description.projection });
    const failedChecks = [{ name: "required", state: "FAILURE", bucket: "fail", link: null, workflow: null, running: false }];
    const ciFingerprint = sha256Hex(canonicalizeJson({ headSha: head, baseSha: base, requiredChecks: [], evidence: [{ name: "required", state: "FAILURE", bucket: "fail", running: false }] }));
    let currentBody = "Stable description";
    let checksCalls = 0;
    let posts = 0;
    const api = gateway([]);
    api.getPullRequest = async () => ({ number: 7, authorLogin: "another-user", headRefOid: head, baseRefOid: base, title: "Initial review", body: currentBody, state: "OPEN", isDraft: false, mergeable: "MERGEABLE" });
    api.getPullRequestChecks = async () => {
      checksCalls += 1;
      if (checksCalls === 4) currentBody = "Changed during final CI observation";
      return failedChecks;
    };
    api.run = async (args) => {
      if (args.includes("POST")) posts += 1;
      return { exitCode: 0, stdout: args.includes("GET") ? "[]" : "{}", stderr: "" };
    };
    const runtime = await createProductionRuntime({ config, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: {
      gateway: api, launchLane: authoritativeLauncher(), sessionFactory: fakeSessionFactory({ value: 0 }),
      createWorktree: async () => ({ path: "/worktree", cleanup: async () => undefined }), materializeSnapshot: async (input) => snapshot(input.generation),
    } });
    await runtime.publishCiFailure?.({ repositoryId: repository.id, pullRequestNumber: 7, headSha: head, status: "FAILED", running: false, reviewRequestAt: requestEpoch, ciFingerprint, baseSha: base, reviewConfigId: configId, snapshotKey: makeDescriptionSnapshotKey({ repositoryId: repository.id, pullRequestNumber: 7, headSha: head, baseSha: base, observedDescriptionDigest: description.observedDescriptionDigest }), observedDescriptionDigest: description.observedDescriptionDigest, projectionDigest: description.projection.projectionDigest, intentProjection: description.projection, failedChecks: [{ name: "required", state: "FAILURE", bucket: "fail" }] });
    expect(checksCalls).toBe(4);
    expect(posts).toBe(0);
  } finally { database.close(); }
});


test("production legacy migration queues failed CI exactly once when passed-CI gating is disabled", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, id: "legacy-production", requirePassedCi: false };
    repositories.upsertRepository(configured);
    repositories.upsertReviewRequest({ repositoryId: configured.id, pullRequestNumber: 7, headSha: head, source: "webhook", requestedAt: "2026-08-22T00:00:00.000Z" });
    const queued = repositories.recordCiAndEnqueue(configured.id, 7, head, "FAILED", undefined, { baseSha: base, reviewConfigId: configId });
    if (!queued) throw new Error("expected legacy queue");
    database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = ?, completion_code = NULL WHERE id = ?").run(new Date().toISOString(), LEGACY_PUBLICATION_STALE_ERROR, queued.id);
    const api: GhGateway = {
      verifyUser: async () => ({ login: "parang-bot" }),
      getPullRequest: async () => ({ number: 7, authorLogin: "another-user", headRefOid: head, baseRefOid: base, title: "Retry failed CI review", body: "Reconcile this legacy review state.", state: "OPEN", isDraft: false, mergeable: "MERGEABLE" }),
      listReviewRequestedPullRequests: async () => [{ number: 7, headSha: head, baseSha: base }],
      getPullRequestReviewRequests: async () => [{ login: "parang-bot", requestedAt: "2026-08-22T00:00:00.000Z" }],
      getPullRequestReviews: async () => [],
      getPullRequestChecks: async () => [{ name: "required", state: "FAILURE", bucket: "fail", link: null, workflow: null }],
      run: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }),
    };
    const runtime = await createProductionRuntime({ config: { ...config, repositories: [{ ...repository, id: configured.id, requirePassedCi: false }] }, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: { gateway: api, launchLane: authoritativeLauncher() } });
    const candidate = repositories.listLegacyPublicationStaleCandidates()[0];
    if (!candidate || runtime.migrateLegacyPublicationStale === undefined) throw new Error("expected migration authority");
    const decision = await runtime.migrateLegacyPublicationStale(candidate, configured);
    expect(decision).toMatchObject({ kind: "controller_requeued" });
    expect(repositories.applyLegacyPublicationStaleDecision(candidate.jobId, decision)).toBe("terminal");
    expect(repositories.applyLegacyPublicationStaleDecision(candidate.jobId, decision)).toBe("already_applied");
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally { database.close(); }
});


test("legacy ambiguous publication marker fails closed without a second POST", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, id: "legacy-marker-reconcile", requirePassedCi: false };
    repositories.upsertRepository(configured);
    const queued = repositories.recordCiAndEnqueue(configured.id, 7, head, "FAILED", undefined, { baseSha: base, reviewConfigId: configId });
    if (!queued) throw new Error("expected legacy queue");
    database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = ?, completion_code = NULL WHERE id = ?").run(new Date().toISOString(), LEGACY_PUBLICATION_STALE_ERROR, queued.id);
    const body = "legacy review <!-- parang:migrated-marker -->";
    const actionKey = `publish:APPROVED:${"4".repeat(64)}`;
    const intent = repositories.upsertReviewPublicationIntent({ repositoryId: configured.id, pullRequestNumber: 7, headSha: head, baseSha: base, reviewConfigId: configId, evidenceEpoch: "4".repeat(64), actionKey, verdict: "APPROVED", body, jobId: queued.id, state: "AMBIGUOUS" });
    const candidate = repositories.listLegacyPublicationStaleCandidates()[0];
    if (!candidate) throw new Error("expected migration candidate");
    expect(repositories.applyLegacyPublicationStaleDecision(queued.id, repositories.classifyLegacyPublicationStaleCandidate(candidate))).toBe("terminal");
    let posts = 0;
    const api: GhGateway = {
      verifyUser: async () => ({ login: "parang-bot" }),
      getPullRequest: async () => ({ number: 7, authorLogin: "another-user", headRefOid: head, baseRefOid: base, state: "OPEN", isDraft: false, mergeable: "MERGEABLE" }),
      getPullRequestChecks: async () => [],
      run: async (args) => {
        if (args.includes("POST")) posts += 1;
        return { exitCode: 0, stdout: args.includes("GET") ? JSON.stringify([{ body, user: { login: "parang-bot" }, state: "APPROVED", commit_id: head }]) : "{}", stderr: "" };
      },
    };
    const runtime = await createProductionRuntime({ config, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: { gateway: api, launchLane: authoritativeLauncher() } });
    if (!runtime.reconcileAmbiguousPublication) throw new Error("expected publication reconciler");
    await expect(runtime.reconcileAmbiguousPublication(configured, 7, head, "APPROVED", actionKey)).rejects.toThrow("Ambiguous publication has no complete description identity");
    expect(posts).toBe(0);
    expect(database.sqlite.query<{ state: string; completion_code: string | null }, [string]>("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(queued.id)).toEqual({ state: "FAILED", completion_code: "legacy_publication_unprovable" });
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(repositories.getReviewPublicationIntent(configured.id, 7, head, actionKey, intent.evidenceEpoch)?.state).toBe("AMBIGUOUS");
  } finally { database.close(); }
});

test("released confirmed-absent action requeues its ambiguous publication intent", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, id: "released-action-reconcile", requirePassedCi: false };
    repositories.upsertRepository(configured);
    const queued = recordReview(repositories, "PASSED", { repositoryId: configured.id });
    if (!queued) throw new Error("expected queued review");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("expected claimed review");
    const body = "released action review <!-- parang:released-action -->";
    const actionKey = `publish:CHANGES_REQUESTED:${claimed.evidenceEpoch}`;
    const reservation = repositories.reserveAction(configured.id, 7, head, actionKey, { body }, undefined, claimed.id, claimed.evidenceEpoch);
    if (!reservation) throw new Error("expected action reservation");
    repositories.markActionAmbiguous(configured.id, 7, head, actionKey, reservation.claimToken, { phase: "reconciliation", code: "publication_ambiguous" });
    expect(repositories.confirmAmbiguousActionAbsent(configured.id, 7, head, actionKey)).toBeTrue();
    const intent = repositories.upsertReviewPublicationIntent({ repositoryId: configured.id, pullRequestNumber: 7, headSha: head, baseSha: base, reviewConfigId: configId, evidenceEpoch: claimed.evidenceEpoch ?? "released-action", actionKey, verdict: "CHANGES_REQUESTED", body, jobId: claimed.id, state: "AMBIGUOUS" });
    repositories.failReviewJob(claimed.id, claimed.claimToken, "publication_duplicate_active", { phase: "reconciliation", code: "publication_duplicate_active" });
    const runtime = await createProductionRuntime({ config, repositories, environment: { PARANG_GITHUB_USER_TOKEN: "test", PARANG_WORKSPACE_ROOT: "/workspace", PARANG_GJC_AGENT_DIR: "/agent" }, seams: { gateway: gateway([]), launchLane: authoritativeLauncher() } });
    if (!runtime.reconcileAmbiguousPublication) throw new Error("expected publication reconciler");
    await runtime.reconcileAmbiguousPublication(configured, 7, head, "CHANGES_REQUESTED", actionKey);
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(claimed.id)).toEqual({ state: "FAILED" });
    expect(repositories.getReviewPublicationIntent(configured.id, 7, head, actionKey, intent.evidenceEpoch)?.state).toBe("AMBIGUOUS");
  } finally { database.close(); }
});
