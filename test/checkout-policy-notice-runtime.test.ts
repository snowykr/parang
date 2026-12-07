import { expect, spyOn, test } from "bun:test";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import type { GhGateway, PullRequestReview } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { GhRateLimitedError, RateLimitGate } from "../src/github-user/rate-limit.js";
import { controllerWorktreeMarker, controllerWorktreeName } from "../src/runtime/gjc-controller-worktree.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createProductionControlRuntime, resolveReviewRequestAuthority } from "../src/runtime/production.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  CHECKOUT_POLICY_DIGEST,
  makeAutoSelfReviewEpoch,
  makeDescriptionSnapshotKey,
  type PublicationIntentV2Identity,
  publicationActionKeyV2,
  publicationMarkerV2,
} from "../src/storage/repository-types.js";
import { markLocalReady } from "./fixtures/compute-environment.js";

const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const requestEpoch = "2026-12-02T12:00:00.000Z";
const submittedAt = "2026-12-02T12:01:00.000Z";

type Authority = "assignment" | "manual" | "auto_self";

async function noticeRuntimeFixture(authority: Authority = "assignment", assignmentWithoutTimeline = false) {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  const configured = {
    id: "notice-runtime-repo",
    provider: "github" as const,
    externalId: "123",
    owner: "acme",
    name: "widget",
    defaultBranch: "main",
    enabled: true,
    githubHost: "github.com",
    reviewConfigId: "c".repeat(64),
    policyDigest: gjcReviewPolicyDigest(),
    requirePassedCi: false,
    autoSelfReview: authority === "auto_self",
  };
  repositories.upsertRepository(configured);
  const originalPr = {
    number: 17,
    headRefOid: headSha,
    baseRefOid: baseSha,
    baseRefName: "main",
    title: "Blocked checkout",
    body: "Immutable authority description",
    authorLogin: authority === "auto_self" ? "parang-bot" : "contributor",
    requestedReviewers: authority === "assignment" ? ["parang-bot"] : [],
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
  };
  let currentPr = { ...originalPr };
  let authenticated = { id: "1234", login: "parang-bot" };
  const assignedEpoch = resolveReviewRequestAuthority({
    repositoryIdentity: `${configured.owner}/${configured.name}`,
    viewerLogin: "parang-bot",
    pullRequestNumber: 17,
    headSha,
    requestedPullRequests: [{ number: 17, headSha, baseSha, requestedReviewers: ["parang-bot"] }],
    requests: [],
    reviews: [],
  });
  if (assignedEpoch.kind !== "requested") throw new Error("fixture lacks deterministic assignment authority");
  const epoch =
    authority === "auto_self"
      ? makeAutoSelfReviewEpoch({
          host: "github.com",
          userId: "1234",
          repositoryId: configured.id,
          pullRequestNumber: 17,
          headSha,
        })
      : assignmentWithoutTimeline
        ? assignedEpoch.requestEpoch
        : requestEpoch;
  const description = createDescriptionObservationV1(originalPr);
  repositories.upsertReviewRequest({
    repositoryId: configured.id,
    pullRequestNumber: 17,
    headSha,
    source: "poll",
    requestedAt: epoch,
    requestEpoch: epoch,
    requestAuthority: authority === "auto_self" ? "auto_self" : "assignment",
    ...(authority === "auto_self" ? { autoSelfReviewUserId: "1234", autoSelfReviewHost: "github.com" } : {}),
  });
  repositories.insertOrGetReviewDescriptionSnapshot({
    repositoryId: configured.id,
    pullRequestNumber: 17,
    headSha,
    baseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    projection: description.projection,
  });
  const identity = {
    baseSha,
    reviewConfigId: configured.reviewConfigId,
    policyDigest: configured.policyDigest,
    requestEpoch: epoch,
    ciFingerprint: "d".repeat(64),
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    ...(authority === "auto_self" ? { autoSelfReviewUserId: "1234", autoSelfReviewHost: "github.com" } : {}),
  };
  repositories.recordCiAndEnqueue(
    configured.id,
    17,
    headSha,
    "PASSED",
    undefined,
    identity,
    false,
    false,
    0,
    identity.ciFingerprint,
    identity,
    authority,
  );
  markLocalReady(repositories);
  const job = repositories.claimNextReviewJob();
  if (!job?.claimToken || !job.evidenceEpoch || !job.requestEpoch || !job.ciFingerprint || !job.policyDigest)
    throw new Error("notice runtime fixture requires exact admitted claim authority");
  const checkoutName = controllerWorktreeName({
    repository: { owner: configured.owner, name: configured.name },
    pullRequestNumber: 17,
    attemptId: job.claimToken,
  });
  const workspaceRoot = "/tmp/parang-notice-runtime-fixture";
  const marker = controllerWorktreeMarker({ workspaceRoot, checkoutName, headSha, baseSha });
  const custody = {
    workspaceRoot,
    checkoutName,
    jobId: job.id,
    repositoryId: configured.id,
    pullRequestNumber: 17,
    headSha,
    baseSha,
    markerDigest: marker.digest,
    claimToken: job.claimToken,
    evidenceEpoch: job.evidenceEpoch,
  };
  repositories.controllerWorktrees.reserve(custody);
  expect(repositories.controllerWorktrees.beginMaterialization(custody)).toBeTrue();
  expect(repositories.controllerWorktrees.markMaterialized(custody)).toBeTrue();
  repositories.blockReviewJob(
    job.id,
    job.claimToken,
    {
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
    },
    { publisherUserId: "1234", publisherHost: "github.com", publisherLogin: "parang-bot" },
  );
  const notice = repositories.listPendingCheckoutPolicyNotices()[0];
  if (!notice) throw new Error("notice runtime fixture has no atomic sealed notice");
  const gate = new RateLimitGate();
  let requests = assignmentWithoutTimeline ? [] : [{ login: "parang-bot", requestedAt: epoch }];
  let history: PullRequestReview[] = [];
  let historyError: unknown;
  let identityError: unknown;
  let noticeReadError: unknown;
  let remoteReviews: Record<string, unknown>[] = [];
  let losePostResponse = false;
  let onHistory = () => {};
  let onLastPr = () => {};
  let sawHistory = false;
  let posts = 0;
  let runnerCalls = 0;
  const calls: string[] = [];
  const endpoint = "repos/acme/widget/pulls/17/reviews";
  const postedReview = () => ({
    id: 90210,
    body: notice.body,
    user: { id: 1234, login: authenticated.login },
    state: "COMMENTED",
    commit_id: headSha,
    submitted_at: submittedAt,
  });
  const gateway = {
    rateLimitGate: gate,
    verifyUser: async (expectedLogin?: string) => {
      calls.push("identity");
      if (identityError !== undefined) throw identityError;
      if (expectedLogin !== undefined && expectedLogin.toLowerCase() !== authenticated.login.toLowerCase())
        throw new Error("fixture authenticated login no longer matches the requested display name");
      return { ...authenticated };
    },
    getPullRequest: async () => {
      calls.push("pr");
      if (sawHistory) onLastPr();
      return { ...currentPr };
    },
    getPullRequestReviewRequests: async () => {
      calls.push("requests");
      return requests;
    },
    getPullRequestReviews: async () => {
      calls.push("history");
      if (historyError !== undefined) throw historyError;
      sawHistory = true;
      onHistory();
      return history;
    },
    getCoherentPullRequestObservation: async () => ({
      pullRequest: currentPr,
      checks: [],
      description: createDescriptionObservationV1(currentPr),
    }),
    run: async (args: readonly string[], stdin?: string | Uint8Array) => {
      if (args[0] !== "api" || !args[1]?.startsWith(endpoint))
        throw new Error("notice runtime used an unexpected remote endpoint");
      if (args.includes("POST")) {
        calls.push("post");
        posts++;
        expect(JSON.parse(String(stdin))).toEqual({ event: "COMMENT", body: notice.body, commit_id: headSha });
        if (losePostResponse) throw new Error("fixture lost notice POST response");
        remoteReviews = [postedReview()];
        return { exitCode: 0, stdout: JSON.stringify(postedReview()), stderr: "" };
      }
      calls.push("notice-read");
      if (noticeReadError !== undefined) throw noticeReadError;
      const readback = args[1] === `${endpoint}/90210`;
      if (!readback) expect(args).toEqual(["api", endpoint, "--method", "GET", "--paginate", "--slurp"]);
      return { exitCode: 0, stdout: JSON.stringify(readback ? postedReview() : [remoteReviews]), stderr: "" };
    },
  } as unknown as GhGateway;
  const config = { providers: { github: {} as { apiUrl?: string } } };
  const runtime = await createProductionControlRuntime({
    config,
    repositories,
    environment: { PARANG_GITHUB_USER_TOKEN: "host-token", PARANG_GITHUB_USER_LOGIN: "parang-bot" },
    runner: async () => {
      runnerCalls++;
      throw new Error("notice processing must not launch SDK or worktree helpers");
    },
    seams: { gateway },
  });
  const processNotices = async (signal = new AbortController().signal) => {
    expect(typeof runtime.processCheckoutPolicyNotices).toBe("function");
    await runtime.processCheckoutPolicyNotices!(signal);
  };
  const state = () =>
    database.sqlite
      .query<Record<string, unknown>, [string]>("SELECT * FROM review_checkout_policy_notices_v1 WHERE id = ?")
      .get(notice.id)!;
  return {
    database,
    repositories,
    configured,
    config,
    job,
    identity,
    notice,
    gate,
    runtime,
    calls,
    state,
    processNotices,
    observed: () => ({ posts, runnerCalls }),
    setPr: (patch: Partial<typeof currentPr>) => {
      currentPr = { ...currentPr, ...patch };
    },
    setIdentity: (id: string, login = "parang-bot") => {
      authenticated = { id, login };
    },
    setRequests: (value: typeof requests) => {
      requests = value;
    },
    setHistory: (value: PullRequestReview[]) => {
      history = value;
    },
    failHistory: (error: unknown) => {
      historyError = error;
    },
    failIdentity: (error: unknown) => {
      identityError = error;
    },
    failNoticeRead: (error: unknown) => {
      noticeReadError = error;
    },
    setRemoteReviews: (value: Record<string, unknown>[]) => {
      remoteReviews = value;
    },
    losePostResponse: () => {
      losePostResponse = true;
    },
    onHistory: (callback: () => void) => {
      onHistory = callback;
    },
    onLastPr: (callback: () => void) => {
      onLastPr = callback;
    },
  };
}

function assertNoReviewCoverage(fixture: Awaited<ReturnType<typeof noticeRuntimeFixture>>) {
  expect(fixture.observed().runnerCalls).toBe(0);
  expect(
    fixture.database.sqlite
      .query("SELECT outcome_kind, verdict, error FROM review_runs WHERE id = ?")
      .get(fixture.job.claimToken!),
  ).toEqual({ outcome_kind: "blocked", verdict: null, error: null });
  expect(fixture.database.sqlite.query("SELECT COUNT(*) AS count FROM review_publication_intents").get()).toEqual({
    count: 0,
  });
  expect(fixture.repositories.listOpenCompletedReviewSnapshots()).toEqual([]);
}

const genuineReview = (state = "APPROVED", body = "Genuine review", commitId = headSha): PullRequestReview => ({
  id: 71,
  login: "parang-bot",
  state,
  body,
  commitId,
  submittedAt,
});

test("checkout notice runtime delivers one sealed native COMMENT without SDK or normal review coverage", async () => {
  const fixture = await noticeRuntimeFixture();
  try {
    await fixture.processNotices();
    expect(fixture.state().state).toBe("CONFIRMED");
    expect(fixture.observed().posts).toBe(1);
    expect(fixture.calls).toContain("requests");
    expect(fixture.calls).toContain("history");
    expect(fixture.calls.lastIndexOf("pr")).toBeGreaterThan(fixture.calls.lastIndexOf("history"));
    expect(fixture.calls.indexOf("post")).toBeGreaterThan(fixture.calls.lastIndexOf("pr"));
    await fixture.processNotices();
    expect(fixture.observed().posts).toBe(1);
    assertNoReviewCoverage(fixture);
  } finally {
    fixture.database.close();
  }
});

test("checkout notice runtime accepts an authenticated same-ID login rename without rebinding provenance", async () => {
  const fixture = await noticeRuntimeFixture();
  try {
    fixture.setIdentity("1234", "renamed-parang");
    fixture.setPr({ requestedReviewers: ["renamed-parang"] });
    fixture.setRequests([{ login: "renamed-parang", requestedAt: requestEpoch }]);
    await fixture.processNotices();
    expect(fixture.state()).toMatchObject({
      state: "CONFIRMED",
      publisher_user_id: "1234",
      publisher_login: "parang-bot",
    });
    expect(fixture.observed().posts).toBe(1);
    assertNoReviewCoverage(fixture);
  } finally {
    fixture.database.close();
  }
});

for (const field of ["title", "body"] as const) {
  test(`checkout notice runtime defers unavailable ${field} evidence without inventing a description`, async () => {
    const fixture = await noticeRuntimeFixture();
    try {
      fixture.setPr({ [field]: undefined } as unknown as Parameters<typeof fixture.setPr>[0]);
      await fixture.processNotices();
      expect(fixture.state()).toMatchObject({ state: "DEFERRED", post_fenced_at: null });
      expect(fixture.observed().posts).toBe(0);
      assertNoReviewCoverage(fixture);
    } finally {
      fixture.database.close();
    }
  });
}

test("checkout notice runtime preserves deterministic assigned-without-timeline epoch without inventing a new request", async () => {
  const fixture = await noticeRuntimeFixture("assignment", true);
  try {
    await fixture.processNotices();
    expect(fixture.state().state).toBe("CONFIRMED");
    expect(fixture.observed().posts).toBe(1);
    assertNoReviewCoverage(fixture);
  } finally {
    fixture.database.close();
  }
});

for (const change of [
  "head",
  "base",
  "title",
  "body",
  "closed",
  "draft",
  "request epoch",
  "assignment",
  "host",
  "config",
  "policy",
] as const) {
  test(`checkout notice runtime revokes changed ${change} authority without a POST`, async () => {
    const fixture = await noticeRuntimeFixture();
    try {
      if (change === "head") fixture.setPr({ headRefOid: "e".repeat(40) });
      if (change === "base") fixture.setPr({ baseRefOid: "f".repeat(40) });
      if (change === "title") fixture.setPr({ title: "Edited title" });
      if (change === "body") fixture.setPr({ body: "Edited body" });
      if (change === "closed") fixture.setPr({ state: "CLOSED" });
      if (change === "draft") fixture.setPr({ isDraft: true });
      if (change === "request epoch") fixture.setRequests([{ login: "parang-bot", requestedAt: submittedAt }]);
      if (change === "assignment") fixture.setPr({ requestedReviewers: [] });
      if (change === "host") fixture.config.providers.github.apiUrl = "https://ghe.example";
      if (change === "config")
        fixture.repositories.upsertRepository({ ...fixture.configured, reviewConfigId: "e".repeat(64) });
      if (change === "policy")
        fixture.repositories.upsertRepository({ ...fixture.configured, policyDigest: "f".repeat(64) });
      await fixture.processNotices();
      expect(fixture.state().state).toBe("STOPPED");
      expect(fixture.observed().posts).toBe(0);
      assertNoReviewCoverage(fixture);
    } finally {
      fixture.database.close();
    }
  });
}

test("checkout notice runtime defers changed publisher account rejected by native prescan without rebinding", async () => {
  const fixture = await noticeRuntimeFixture();
  const deferred = spyOn(fixture.repositories, "deferCheckoutPolicyNotice");
  try {
    const before = Date.now();
    fixture.setIdentity("5678");
    await fixture.processNotices();
    expect(fixture.state().state).toBe("DEFERRED");
    expect(deferred).toHaveBeenCalledTimes(1);
    expect(Date.parse(deferred.mock.calls[0]![2])).toBeGreaterThanOrEqual(before + 60_000);
    expect(fixture.observed().posts).toBe(0);
    expect(fixture.calls).not.toContain("history");
    expect(
      fixture.database.sqlite
        .query("SELECT publisher_user_id FROM review_checkout_policy_notices_v1 WHERE id = ?")
        .get(fixture.notice.id),
    ).toEqual({ publisher_user_id: "1234" });
    assertNoReviewCoverage(fixture);
  } finally {
    deferred.mockRestore();
    fixture.database.close();
  }
});

for (const authority of ["manual", "auto_self"] as const) {
  test(`checkout notice runtime preserves admitted ${authority} authority without assignment or enabled-list gates`, async () => {
    const fixture = await noticeRuntimeFixture(authority);
    try {
      fixture.repositories.upsertRepository({
        ...fixture.configured,
        enabled: false,
        listed: false,
        autoSelfReview: false,
      });
      fixture.setRequests([]);
      if (authority === "manual") fixture.setPr({ isDraft: true });
      await fixture.processNotices();
      expect(fixture.state().state).toBe("CONFIRMED");
      expect(fixture.observed().posts).toBe(1);
      assertNoReviewCoverage(fixture);
    } finally {
      fixture.database.close();
    }
  });
}

test("checkout notice runtime revokes auto-self author drift rather than manufacturing assignment authority", async () => {
  const fixture = await noticeRuntimeFixture("auto_self");
  try {
    fixture.setPr({ authorLogin: "foreign" });
    await fixture.processNotices();
    expect(fixture.state().state).toBe("STOPPED");
    expect(fixture.observed().posts).toBe(0);
  } finally {
    fixture.database.close();
  }
});

for (const history of ["formal", "genuine comment then notice", "notice then genuine comment"] as const) {
  test(`checkout notice runtime restored history ${history} revokes notice without mutating review coverage`, async () => {
    const fixture = await noticeRuntimeFixture();
    try {
      const comment = genuineReview(
        "COMMENTED",
        `Reviewed the exact remote head: \`${headSha}\`\n<!-- parang:pub.v2:${"a".repeat(64)} -->`,
      );
      const blocked = genuineReview("COMMENTED", fixture.notice.body);
      fixture.setHistory(
        history === "formal"
          ? [genuineReview()]
          : history.startsWith("genuine")
            ? [comment, blocked]
            : [blocked, comment],
      );
      await fixture.processNotices();
      expect(fixture.state().state).toBe("STOPPED");
      expect(fixture.observed().posts).toBe(0);
      assertNoReviewCoverage(fixture);
    } finally {
      fixture.database.close();
    }
  });
}

test("checkout notice runtime ignores blocked-only and unrelated-head history as real coverage", async () => {
  const fixture = await noticeRuntimeFixture();
  try {
    fixture.setHistory([
      genuineReview("COMMENTED", fixture.notice.body),
      genuineReview("APPROVED", "Other head", "e".repeat(40)),
    ]);
    await fixture.processNotices();
    expect(fixture.state().state).toBe("CONFIRMED");
    expect(fixture.observed().posts).toBe(1);
    assertNoReviewCoverage(fixture);
  } finally {
    fixture.database.close();
  }
});

for (const confirmed of [false, true]) {
  test(`checkout notice runtime preserves a genuine ${confirmed ? "confirmed" : "unresolved"} normal v2 POST fence`, async () => {
    const fixture = await noticeRuntimeFixture();
    let actionId: string | undefined;
    let normalActions: unknown[] = [];
    let normalCoverage: ReturnType<Repositories["listOpenCompletedReviewSnapshots"]> = [];
    const originalRun = fixture.database.sqlite
      .query("SELECT * FROM review_runs WHERE id = ?")
      .get(fixture.job.claimToken!);
    const originalReceipt = fixture.database.sqlite
      .query("SELECT * FROM review_checkout_policy_blocks_v1 WHERE run_id = ?")
      .get(fixture.job.claimToken!);
    try {
      fixture.onHistory(() => {
        const disposition = fixture.repositories.operatorRetryDisposition(fixture.job.id);
        if (disposition.outcome !== "retryable")
          throw new Error("normal review fixture requires explicit Retry authority");
        const retryIdentity = { ...fixture.identity, requestEpoch: submittedAt };
        expect(
          fixture.repositories.retryOperatorReview(fixture.job.id, disposition.stopToken, headSha, () =>
            fixture.repositories.recordCiAndEnqueue(
              fixture.configured.id,
              17,
              headSha,
              "PASSED",
              undefined,
              retryIdentity,
              false,
              true,
              0,
              retryIdentity.ciFingerprint,
              retryIdentity,
              "manual",
            ),
          ),
        ).toBe("requeued");
        markLocalReady(fixture.repositories);
        const successor = fixture.repositories.claimNextReviewJob();
        if (
          !successor?.claimToken ||
          !successor.evidenceEpoch ||
          !successor.requestEpoch ||
          !successor.ciFingerprint ||
          !successor.policyDigest ||
          !successor.observedDescriptionDigest ||
          !successor.projectionDigest
        )
          throw new Error("normal review fixture requires a real current execution claim");
        const identity: PublicationIntentV2Identity = {
          channel: "review",
          repositoryId: fixture.configured.id,
          pullRequestNumber: 17,
          headSha,
          baseSha,
          verdict: "APPROVED",
          evidenceEpoch: successor.evidenceEpoch,
          requestEpoch: successor.requestEpoch,
          ciFingerprint: successor.ciFingerprint,
          reviewConfigId: successor.reviewConfigId,
          policyDigest: successor.policyDigest,
          observedDescriptionDigest: successor.observedDescriptionDigest,
          projectionDigest: successor.projectionDigest,
          descriptionSnapshotKey: makeDescriptionSnapshotKey({
            repositoryId: fixture.configured.id,
            pullRequestNumber: 17,
            headSha,
            baseSha,
            observedDescriptionDigest: successor.observedDescriptionDigest,
          }),
        };
        const body = `Normal native review fixture.\n\n${publicationMarkerV2(identity)}`;
        const intent = fixture.repositories.materializePublicationIntentV2({
          ...identity,
          body,
          publisherUserId: "1234",
          publisherLogin: "parang-bot",
          publisherHost: "github.com",
          nativeAuthority: {
            jobId: successor.id,
            jobClaimToken: successor.claimToken,
            sourceSnapshotDigest: sha256Hex(
              canonicalizeJson({ headSha, baseSha, description: successor.projectionDigest }),
            ),
            acceptedSynthesisDigest: sha256Hex(canonicalizeJson({ verdict: identity.verdict, findings: [] })),
            bodyDigest: sha256Hex(body),
          },
        });
        const reservation = fixture.repositories.reservePublicationIntentV2(intent.intentId, intent.actionId, {
          jobId: successor.id,
          jobEpoch: successor.evidenceEpoch,
          jobClaimToken: successor.claimToken,
        });
        if (!reservation) throw new Error("normal review fixture requires its own publication reservation");
        expect(
          fixture.repositories.fencePublicationV2({
            ...intent,
            actionKey: publicationActionKeyV2(identity),
            bodyDigest: sha256Hex(body),
            claimToken: reservation.claimToken,
            target: "formal_review",
            publisherUserId: "1234",
            publisherHost: "github.com",
          }),
        ).toBe(true);
        if (confirmed)
          expect(
            fixture.repositories.confirmPublicationPostV2({
              ...intent,
              publicationTarget: "formal_review",
              review: { reviewId: 80210, reviewHeadSha: headSha, reviewState: "APPROVED", submittedAt },
            }),
          ).toBe(true);
        actionId = intent.actionId;
        normalActions = fixture.database.sqlite.query("SELECT * FROM action_reservations").all();
        normalCoverage = fixture.repositories.listOpenCompletedReviewSnapshots();
      });
      await fixture.processNotices();
      // The worker catches verifier failures: this outside assertion proves the
      // fixture reached a genuine normal-review fence rather than failing early.
      expect(actionId).toBeDefined();
      expect(
        fixture.database.sqlite
          .query("SELECT state, publication_protocol FROM action_reservations WHERE id = ?")
          .get(actionId!),
      ).toEqual({ state: confirmed ? "CONFIRMED" : "POST_FENCED", publication_protocol: "github_review_v1" });
      expect(fixture.database.sqlite.query("SELECT * FROM action_reservations").all()).toEqual(normalActions);
      expect(fixture.observed()).toEqual({ posts: 0, runnerCalls: 0 });
      expect(fixture.state().post_fenced_at).toBeNull();
      expect(fixture.state().state).not.toBe("CONFIRMED");
      expect(
        fixture.database.sqlite.query("SELECT * FROM review_runs WHERE id = ?").get(fixture.job.claimToken!),
      ).toEqual(originalRun);
      expect(
        fixture.database.sqlite
          .query("SELECT * FROM review_checkout_policy_blocks_v1 WHERE run_id = ?")
          .get(fixture.job.claimToken!),
      ).toEqual(originalReceipt);
      expect(fixture.repositories.listOpenCompletedReviewSnapshots()).toEqual(normalCoverage);
      expect(fixture.repositories.listOpenCompletedReviewSnapshots()).toHaveLength(confirmed ? 1 : 0);
      if (confirmed)
        expect(fixture.repositories.listOpenCompletedReviewSnapshots()[0]).toMatchObject({
          headSha,
          reviewState: "APPROVED",
          publisherUserId: "1234",
        });
    } finally {
      fixture.database.close();
    }
  });
}

for (const boundary of ["head", "description", "config", "shutdown", "successor", "operator stop"] as const) {
  test(`checkout notice runtime rechecks final ${boundary} boundary before synchronous fence`, async () => {
    const fixture = await noticeRuntimeFixture();
    const aborter = new AbortController();
    let successorQueued = false;
    const originalRuns = fixture.database.sqlite
      .query("SELECT * FROM review_runs WHERE id = ?")
      .all(fixture.job.claimToken!);
    const originalReceipts = fixture.database.sqlite
      .query("SELECT * FROM review_checkout_policy_blocks_v1 WHERE job_id = ?")
      .all(fixture.job.id);
    try {
      fixture.onHistory(() => {
        if (boundary === "head") fixture.setPr({ headRefOid: "e".repeat(40) });
        if (boundary === "description") fixture.setPr({ body: "Changed during verifier" });
        if (boundary === "config")
          fixture.repositories.upsertRepository({ ...fixture.configured, reviewConfigId: "f".repeat(64) });
        if (boundary === "shutdown") aborter.abort();
        if (boundary === "successor" || boundary === "operator stop") {
          const disposition = fixture.repositories.operatorRetryDisposition(fixture.job.id);
          if (disposition.outcome !== "retryable") throw new Error("fixture cannot authorize successor Retry");
          // A genuine explicit Retry carries its own newer request epoch;
          // reusing the blocked epoch is rediscovery, not successor authority.
          const retryIdentity = { ...fixture.identity, requestEpoch: submittedAt };
          const outcome = fixture.repositories.retryOperatorReview(
            fixture.job.id,
            disposition.stopToken,
            headSha,
            () => {
              const queued = fixture.repositories.recordCiAndEnqueue(
                fixture.configured.id,
                17,
                headSha,
                "PASSED",
                undefined,
                retryIdentity,
                false,
                true,
                0,
                retryIdentity.ciFingerprint,
                retryIdentity,
                "manual",
              );
              expect(queued).toMatchObject({
                id: fixture.job.id,
                state: "QUEUED",
                requestAuthority: "manual",
                requestEpoch: submittedAt,
              });
              return queued;
            },
          );
          expect(outcome).toBe("requeued");
          expect(
            fixture.database.sqlite
              .query("SELECT state, request_epoch FROM review_jobs WHERE id = ?")
              .get(fixture.job.id),
          ).toEqual({ state: "QUEUED", request_epoch: submittedAt });
          successorQueued = true;
          if (boundary === "operator stop") {
            expect(fixture.repositories.cancelReviewJobById(fixture.job.id, "cancelled_by_dashboard")).toBe(
              "cancelled",
            );
            expect(
              fixture.database.sqlite
                .query("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.operator_stopped'")
                .get(),
            ).toEqual({ count: 1 });
          }
        }
      });
      await fixture.processNotices(aborter.signal);
      expect(fixture.observed().posts).toBe(0);
      expect(fixture.state().state).not.toBe("CONFIRMED");
      if (boundary === "successor" || boundary === "operator stop") expect(successorQueued).toBeTrue();
      expect(
        fixture.database.sqlite.query("SELECT * FROM review_runs WHERE id = ?").all(fixture.job.claimToken!),
      ).toEqual(originalRuns);
      expect(
        fixture.database.sqlite
          .query("SELECT * FROM review_checkout_policy_blocks_v1 WHERE job_id = ?")
          .all(fixture.job.id),
      ).toEqual(originalReceipts);
      assertNoReviewCoverage(fixture);
    } finally {
      fixture.database.close();
    }
  });
}

for (const boundary of ["config", "shutdown"] as const) {
  test(`checkout notice runtime rechecks local ${boundary} after the final remote PR read`, async () => {
    const fixture = await noticeRuntimeFixture();
    const aborter = new AbortController();
    try {
      fixture.onLastPr(() => {
        if (boundary === "shutdown") aborter.abort();
        else fixture.repositories.upsertRepository({ ...fixture.configured, reviewConfigId: "f".repeat(64) });
      });
      await fixture.processNotices(aborter.signal);
      expect(fixture.observed().posts).toBe(0);
      expect(fixture.state().state).not.toBe("CONFIRMED");
    } finally {
      fixture.database.close();
    }
  });
}

for (const failure of ["rate limit", "history outage", "notice read ambiguity"] as const) {
  test(`checkout notice runtime defers ${failure} without treating ambiguity as revocation or absence`, async () => {
    const fixture = await noticeRuntimeFixture();
    const deferred = spyOn(fixture.repositories, "deferCheckoutPolicyNotice");
    try {
      const before = Date.now();
      if (failure === "rate limit") fixture.failIdentity(new GhRateLimitedError("rest_primary", before + 120_000));
      else if (failure === "notice read ambiguity")
        fixture.failNoticeRead(new Error("remote notice discovery unavailable"));
      else fixture.failHistory(new Error("remote review history unavailable"));
      await fixture.processNotices();
      expect(fixture.state().state).toBe("DEFERRED");
      expect(fixture.observed().posts).toBe(0);
      expect(deferred).toHaveBeenCalledTimes(1);
      const retryAt = deferred.mock.calls[0]![2];
      expect(Date.parse(retryAt)).toBeGreaterThanOrEqual(before + (failure === "rate limit" ? 120_000 : 60_000));
      if (failure === "rate limit") {
        expect(fixture.gate.isBlocked()).toBeTrue();
        expect(fixture.gate.blockedUntil()).toBeGreaterThanOrEqual(before + 120_000);
      }
      assertNoReviewCoverage(fixture);
    } finally {
      deferred.mockRestore();
      fixture.database.close();
    }
  });
}

test("checkout notice runtime rechecks the shared gate before every candidate in a pass", async () => {
  const fixture = await noticeRuntimeFixture();
  const pending = spyOn(fixture.repositories, "listPendingCheckoutPolicyNotices").mockReturnValue([
    fixture.notice,
    fixture.notice,
  ]);
  const defer = fixture.repositories.deferCheckoutPolicyNotice.bind(fixture.repositories);
  let callsAtDeferral: number | undefined;
  const deferred = spyOn(fixture.repositories, "deferCheckoutPolicyNotice").mockImplementation((...args) => {
    const result = defer(...args);
    callsAtDeferral = fixture.calls.length;
    return result;
  });
  try {
    fixture.failIdentity(new GhRateLimitedError("rest_primary", Date.now() + 120_000));
    await fixture.processNotices();
    expect(fixture.gate.isBlocked()).toBeTrue();
    expect(callsAtDeferral).toBeDefined();
    // The duplicate candidate must start neither discovery nor authentication
    // after the first candidate's real deferral closed the shared gate.
    expect(fixture.calls.length).toBe(callsAtDeferral!);
    expect(fixture.observed().posts).toBe(0);
  } finally {
    deferred.mockRestore();
    pending.mockRestore();
    fixture.database.close();
  }
});

test("checkout notice runtime gates each candidate and starts no work for an already-aborted pass", async () => {
  const fixture = await noticeRuntimeFixture();
  try {
    const before = fixture.calls.length;
    const aborter = new AbortController();
    aborter.abort();
    await fixture.processNotices(aborter.signal);
    expect(fixture.calls.length).toBe(before);
    fixture.gate.recordBlocked("rest_primary");
    await fixture.processNotices();
    expect(fixture.calls.length).toBe(before);
    expect(fixture.state().state).toBe("PENDING");
  } finally {
    fixture.database.close();
  }
});

test("checkout notice runtime snapshots bounded recovery candidates before delivery so new ambiguity gets no same-pass absence", async () => {
  const fixture = await noticeRuntimeFixture();
  const pending = spyOn(fixture.repositories, "listPendingCheckoutPolicyNotices");
  const recovery = spyOn(fixture.repositories, "listCheckoutPolicyNoticeReconciliationCandidates");
  const absent = spyOn(fixture.repositories, "observeCheckoutPolicyNoticeAbsent");
  try {
    fixture.losePostResponse();
    await fixture.processNotices();
    expect(fixture.state().state).toBe("AMBIGUOUS");
    expect(fixture.observed().posts).toBe(1);
    expect(pending).toHaveBeenCalledWith(20);
    expect(recovery).toHaveBeenCalledWith(20);
    expect(absent).not.toHaveBeenCalled();
    await fixture.processNotices();
    expect(fixture.observed().posts).toBe(1);
    expect(absent).toHaveBeenCalledTimes(1);
    expect(fixture.state().state).not.toBe("ABSENT");
  } finally {
    absent.mockRestore();
    recovery.mockRestore();
    pending.mockRestore();
    fixture.database.close();
  }
});

test("checkout notice runtime reconciliation is read-only after remote authority drift", async () => {
  const fixture = await noticeRuntimeFixture();
  try {
    const claim = fixture.repositories.claimCheckoutPolicyNotice(fixture.notice.id);
    if (!claim || !fixture.repositories.fenceCheckoutPolicyNotice(claim))
      throw new Error("fixture failed to fence notice");
    fixture.repositories.markCheckoutPolicyNoticeAmbiguous(claim, "checkout_policy_notice_ambiguous");
    fixture.setPr({ headRefOid: "e".repeat(40), baseRefOid: "f".repeat(40), state: "CLOSED" });
    fixture.setRequests([]);
    const before = fixture.calls.length;
    await fixture.processNotices();
    expect(fixture.observed().posts).toBe(0);
    expect(fixture.calls.slice(before)).not.toContain("pr");
    expect(fixture.calls.slice(before)).not.toContain("requests");
    expect(fixture.state().state).not.toBe("STOPPED");
    assertNoReviewCoverage(fixture);
  } finally {
    fixture.database.close();
  }
});
