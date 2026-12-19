import { expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDashboardControls } from "../src/cli/daemon/run.js";
import { createProductionRepositoryCliApi } from "../src/cli/repository-api.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { GhApiError } from "../src/github-user/gh-gateway-repository.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { createDashboardHandler } from "../src/http/dashboard.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { ciRollupChecks } from "./fixtures/ci-rollup.js";
import { markLocalReady } from "./fixtures/compute-environment.js";
import { activeReviewJobs, seedRepositories } from "./fixtures/repositories.js";

/** The operator stop that a retry of the job would release, if there is one. */
function stopTokenOf(repositories: Repositories, jobId: string): string | undefined {
  const disposition = repositories.operatorRetryDisposition(jobId);
  return disposition.outcome === "retryable" ? disposition.stopToken : undefined;
}

async function fixture(
  databasePath = ":memory:",
  options: {
    queued?: boolean;
    requestEpoch?: string;
    unknown?: boolean;
    stopDuringUnknown?: "dashboard" | "chat";
  } = {},
) {
  const database = new ParangDatabase(databasePath);
  const repositories = new Repositories(database);
  const repository = {
    id: "repo",
    provider: "github" as const,
    externalId: "acme/widget",
    owner: "acme",
    name: "widget",
    defaultBranch: "main",
    enabled: true,
    requirePassedCi: false,
  };
  const config = { providers: {} };
  seedRepositories(repositories, [repository]);
  let head = "a".repeat(40);
  let open = true;
  let failure: Error | undefined;
  let reads = 0;
  let raceCi = false;
  let racedSnapshot: string | undefined;
  const gateway = {
    getPullRequest: async () => {
      reads++;
      if (failure !== undefined) throw failure;
      return {
        number: 7,
        headRefOid: head,
        baseRefOid: "b".repeat(40),
        baseRefName: "main",
        title: "Test",
        body: "Test description",
        authorLogin: "author",
        requestedReviewers: [],
        state: open ? "OPEN" : "CLOSED",
        isDraft: false,
        mergeable: "MERGEABLE",
      };
    },
    getPullRequestChecks: async () => {
      if (raceCi) {
        raceCi = false;
        racedSnapshot = repositories.recordCiSnapshot(repository.id, 7, head, "FAILED");
      }
      return ciRollupChecks(null, []);
    },
  } as unknown as GhGateway;
  const api = createProductionRepositoryCliApi({ config, repositories, gateway, webhookUrl: "", webhookSecret: "" });
  // The operator's manual review of the current head, as a dashboard or chat request queues it.
  const description = createDescriptionObservationV1({ title: "Test", body: "Test description" });
  const snapshotId = repositories.recordCiSnapshot(repository.id, 7, head, "PASSED");
  repositories.enqueueReviewForPassedHead(
    repository.id,
    7,
    head,
    {
      baseSha: "b".repeat(40),
      reviewConfigId: repositories.getRepository(repository.id)!.reviewConfigId!,
      policyDigest: gjcReviewPolicyDigest(),
      requestEpoch: options.requestEpoch ?? new Date().toISOString(),
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    },
    snapshotId,
    true,
    0,
    "manual",
  );
  if (!options.queued) markLocalReady(repositories);
  const claimed = options.queued
    ? activeReviewJobs(database, repositories, repository.id)[0]
    : repositories.claimNextReviewJob();
  if (!claimed) {
    database.close();
    throw new Error("Initial review was not claimable");
  }
  if (options.unknown) {
    if (!claimed.claimToken || !claimed.evidenceEpoch) throw new Error("Expected exact local claim");
    expect(repositories.registerLocalCommandCustody(claimed.id, claimed.claimToken)).toBeTrue();
    expect(repositories.openLocalResultHandoff(claimed.id, claimed.claimToken)).toBeTrue();
    const command = repositories.beginLocalCommandCustody(claimed.id, claimed.claimToken);
    const custody = {
      workspaceRoot: "/tmp/operator-retry-unknown",
      checkoutName: "checkout",
      jobId: claimed.id,
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: claimed.headSha,
      baseSha: claimed.baseSha,
      markerDigest: "a".repeat(64),
      claimToken: claimed.claimToken,
      evidenceEpoch: claimed.evidenceEpoch,
    };
    repositories.controllerWorktrees.reserve(custody);
    const execution = repositories.controllerWorktrees.beginExecution(custody);
    database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
    const target = { jobId: claimed.id, attempt: 1, pullRequestNumber: 7 };
    repositories.beginEnvironmentRequeue(
      "retry-unknown",
      "local",
      repositories.computeEnvironments.get("local")!.revision,
      [target],
    );
    if (options.stopDuringUnknown) {
      const stopped =
        options.stopDuringUnknown === "dashboard"
          ? repositories.cancelDashboardExecution(claimed.id, "cancelled_by_dashboard", 1)
          : repositories.cancelDashboardJob(claimed.id, "cancelled_by_chat");
      expect(stopped.outcome).toBe("cancelled");
    }
    expect(repositories.closeLocalCommandCustody(claimed.id, claimed.claimToken)).toBeTrue();
    database.sqlite.query("UPDATE local_command_executions_v1 SET state='DRAINED' WHERE id=?").run(command);
    database.sqlite.query("UPDATE controller_worktree_executions_v1 SET state='DRAINED' WHERE id=?").run(execution);
    expect(repositories.closeLocalResultUnknown(claimed.id, claimed.claimToken)).toBeTrue();
    expect(
      repositories.settleEnvironmentRequeue("retry-unknown", target, {
        kind: "local_supervisor_drained",
        resultObserved: false,
        jobId: claimed.id,
        claimToken: claimed.claimToken,
        workspaceRoot: custody.workspaceRoot,
        checkoutName: custody.checkoutName,
      })?.items[0]?.reason,
    ).toBe("result_unknown");
  } else {
    const cancellation = options.queued
      ? repositories.cancelDashboardQueuedJob(claimed.id, "cancelled_by_dashboard", claimed.requestedAt, 0)
      : repositories.cancelDashboardJob(claimed.id, "cancelled_by_dashboard");
    expect(cancellation.outcome).toBe("cancelled");
  }
  const controls = createDashboardControls(repositories, api, {} as Parameters<typeof createDashboardControls>[2]);
  const handler = createDashboardHandler({ controls });
  const retry = () =>
    handler(
      new Request("http://localhost/dashboard/api/retry", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jobId: claimed.id }),
      }),
    );
  return {
    database,
    repositories,
    api,
    controls,
    claimed,
    retry,
    raceCi: () => {
      raceCi = true;
    },
    racedSnapshot: () => racedSnapshot,
    hide: (stopToken: string) =>
      handler(
        new Request("http://localhost/dashboard/api/dismiss-stopped", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jobId: claimed.id, stopToken }),
        }),
      ),
    setHead: (value: string) => {
      head = value;
    },
    setOpen: (value: boolean) => {
      open = value;
    },
    setFailure: (value: Error | undefined) => {
      failure = value;
    },
    reads: () => reads,
  };
}

test("operator retry forwards the exact unknown-result acknowledgement to storage", async () => {
  const f = await fixture(":memory:", { unknown: true });
  const unknownResult = { headSha: "a".repeat(40), attempt: 1 };
  const retry = spyOn(f.repositories, "retryOperatorReview").mockReturnValue("blocked_stale");
  try {
    expect(await f.controls.retry!(f.claimed.id, undefined, unknownResult)).toBe("blocked_stale");
    expect(retry).toHaveBeenCalledTimes(1);
    expect(retry.mock.calls[0]?.[0]).toBe(f.claimed.id);
    expect(retry.mock.calls[0]?.[2]).toBe(unknownResult.headSha);
    expect(retry.mock.calls[0]?.[4]).toBeUndefined();
    expect(retry.mock.calls[0]?.[5]).toEqual(unknownResult);
    const reviewConfigId = f.repositories.getRepository("repo")?.reviewConfigId;
    if (!reviewConfigId) throw new Error("expected current review configuration");
    expect(retry.mock.calls[0]?.[6]).toEqual({
      baseSha: "b".repeat(40),
      reviewConfigId,
      policyDigest: gjcReviewPolicyDigest(),
    });
    expect(f.reads()).toBeGreaterThan(0);
  } finally {
    retry.mockRestore();
    f.database.close();
  }
});

test("unknown-result retry preserves a newer CI cursor while forwarding acknowledgement", async () => {
  const f = await fixture(":memory:", { unknown: true });
  try {
    f.raceCi();
    expect(await f.controls.retry!(f.claimed.id, undefined, { headSha: f.claimed.headSha, attempt: 1 })).toBe(
      "requeued",
    );
    const raced = f.racedSnapshot();
    if (raced === undefined) throw new Error("Expected concurrent CI observation");
    expect(f.repositories.captureCiObservationCursor("repo", 7)).toBe(raced);
    expect(f.database.sqlite.query("SELECT claim_token FROM local_unknown_result_acknowledgements_v1").all()).toEqual([
      { claim_token: f.claimed.claimToken },
    ]);
  } finally {
    f.database.close();
  }
});

for (const stop of ["dashboard", "chat"] as const)
  test(`${stop} stop during unknown drain permits one explicit same-identity acknowledgement`, async () => {
    const f = await fixture(":memory:", { unknown: true, stopDuringUnknown: stop });
    try {
      const exact = { headSha: f.claimed.headSha, attempt: 1 };
      if (!f.claimed.claimToken) throw new Error("expected original claim token");
      const historical = f.database.sqlite.query("SELECT * FROM review_runs WHERE id=?").get(f.claimed.claimToken);
      expect(await f.controls.retry!(f.claimed.id)).not.toBe("requeued");
      expect(await f.controls.retry!(f.claimed.id, undefined, { ...exact, attempt: 2 })).toBe("blocked_stale");
      expect(await f.controls.retry!(f.claimed.id, undefined, exact)).toBe("requeued");
      expect(await f.controls.retry!(f.claimed.id, undefined, exact)).not.toBe("requeued");
      expect(f.database.sqlite.query("SELECT * FROM review_runs WHERE id=?").get(f.claimed.claimToken)).toEqual(
        historical,
      );
      expect(f.database.sqlite.query("SELECT claim_token FROM local_unknown_result_acknowledgements_v1").all()).toEqual(
        [{ claim_token: f.claimed.claimToken }],
      );
      const local = f.repositories.computeEnvironments.get("local")!;
      f.repositories.computeEnvironments.update("local", local.revision, { enabled: true });
      markLocalReady(f.repositories);
      expect(f.repositories.claimNextReviewJob()?.id).toBe(f.claimed.id);
      expect(f.repositories.claimNextReviewJob()).toBeNull();
      expect(
        f.database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=? ORDER BY attempt").all(f.claimed.id),
      ).toEqual([{ attempt: 1 }, { attempt: 2 }]);
    } finally {
      f.database.close();
    }
  });

test("stopped card exposes retry and HTTP retry queues fresh head through normal admission", async () => {
  const f = await fixture();
  try {
    expect(f.repositories.dashboardStatus().cards).toMatchObject([
      { kind: "INACTIVE", lane: "Inactive", reason: "Stopped by operator.", retryable: true },
    ]);
    const before = f.reads();
    f.setHead("c".repeat(40));
    const response = await f.retry();
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ status: "requeued" });
    expect(f.reads()).toBeGreaterThan(before);
    expect(f.repositories.dashboardStatus().cards).toMatchObject([{ kind: "QUEUED", headSha: "c".repeat(40) }]);
    const next = f.repositories.claimNextReviewJob();
    expect(next).toMatchObject({ state: "RUNNING", requestAuthority: "manual", headSha: "c".repeat(40) });
    expect(f.repositories.claimNextReviewJob()).toBeNull();
  } finally {
    f.database.close();
  }
});

test("failed or stale retry validation leaves the explicit stop intact", async () => {
  const f = await fixture();
  try {
    // GitHub failures are classified like a manual request's, with a diagnostic id to find the log line.
    f.setFailure(new Error("GitHub unavailable"));
    const unavailable = await f.retry();
    expect(unavailable.status).toBe(502);
    expect(await unavailable.json()).toEqual({
      error: "Unable to validate the review request with GitHub",
      diagnosticId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    f.setFailure(new GhApiError(1, "gh: API rate limit exceeded for user. (HTTP 403)"));
    const limited = await f.retry();
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ code: "github_rate_limited", retryable: true });
    f.setFailure(new GhApiError(1, "GraphQL: Could not resolve to a PullRequest with the number of 7."));
    const missing = await f.retry();
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({
      error: "Pull request not found or not accessible with the configured GitHub account.",
    });
    expect(stopTokenOf(f.repositories, f.claimed.id)).toBeDefined();
    expect(f.repositories.claimNextReviewJob()).toBeNull();
    f.setFailure(undefined);
    f.setOpen(false);
    const closed = await f.retry();
    expect(closed.status).toBe(409);
    expect(await closed.json()).toEqual({
      error: `The pull request of review job ${f.claimed.id} is closed or merged (blocked_closed)`,
      code: "blocked_closed",
    });
    // A refused retry leaves no ingress receipt behind: only an admitted request is recorded.
    expect(f.database.sqlite.query("SELECT COUNT(*) AS count FROM review_ingress").get()).toEqual({ count: 0 });
    expect(f.repositories.dashboardStatus().cards).toMatchObject([{ kind: "INACTIVE", retryable: true }]);
    expect(stopTokenOf(f.repositories, f.claimed.id)).toBeDefined();
    f.setOpen(true);
    expect((await f.retry()).status).toBe(202);
  } finally {
    f.database.close();
  }
});

test("hiding a stopped card persists without releasing Stop or changing review history", async () => {
  const directory = mkdtempSync(join(tmpdir(), "parang-stop-hide-"));
  const path = join(directory, "state.sqlite");
  let f: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    // Test durable card writes, not the fsync cost of every historical migration.
    // The fixture and every assertion below still use the real file-backed DB.
    const schema = new ParangDatabase(":memory:");
    try {
      writeFileSync(path, schema.sqlite.serialize());
    } finally {
      schema.close();
    }
    f = await fixture(path);
    const stopToken = stopTokenOf(f.repositories, f.claimed.id)!;
    const jobs = f.database.sqlite.query("SELECT * FROM review_jobs").all();
    const runs = f.database.sqlite.query("SELECT * FROM review_runs").all();
    expect(f.repositories.dashboardStatus().cards).toMatchObject([{ kind: "INACTIVE", stopToken }]);
    expect(f.repositories.dismissStoppedCard("missing", stopToken)).toBe("not_found");
    expect(f.repositories.dismissStoppedCard(f.claimed.id, "wrong-stop")).toBe("conflict");
    expect(f.repositories.dismissStoppedCard(f.claimed.id, stopToken)).toBe("dismissed");
    expect(f.repositories.dismissStoppedCard(f.claimed.id, stopToken)).toBe("already_dismissed");
    expect(f.repositories.dashboardStatus().cards).toEqual([]);
    expect(f.database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(jobs);
    expect(f.database.sqlite.query("SELECT * FROM review_runs").all()).toEqual(runs);
    expect(
      f.database.sqlite
        .query("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'dashboard.stopped_card_dismissed'")
        .get(),
    ).toEqual({ count: 1 });
    const reopened = new ParangDatabase(path);
    try {
      const repositories = new Repositories(reopened);
      expect(repositories.dashboardStatus().cards).toEqual([]);
      expect(stopTokenOf(repositories, f.claimed.id)).toBe(stopToken);
      expect(repositories.dismissStoppedCard(f.claimed.id, stopToken)).toBe("already_dismissed");
      markLocalReady(repositories);
      expect(repositories.claimNextReviewJob()).toBeNull();
    } finally {
      reopened.close();
    }
    // A retry admits a new head (Stop holds one head).
    f.setHead("c".repeat(40));
    expect((await f.retry()).status).toBe(202);
    expect(f.repositories.dashboardStatus().cards).toMatchObject([{ kind: "QUEUED", headSha: "c".repeat(40) }]);
    expect(f.repositories.dismissStoppedCard(f.claimed.id, stopToken)).toBe("conflict");
  } finally {
    f?.database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each([false, true])("a later stop rejects stale dismissal on a reused job (hidden=%s)", async (hidden) => {
  const f = await fixture();
  try {
    const firstStop = stopTokenOf(f.repositories, f.claimed.id)!;
    if (hidden) expect(f.repositories.dismissStoppedCard(f.claimed.id, firstStop)).toBe("dismissed");
    expect((await f.retry()).status).toBe(202);
    const claimed = f.repositories.claimNextReviewJob()!;
    expect(claimed.id).toBe(f.claimed.id);
    expect(f.repositories.dismissStoppedCard(claimed.id, firstStop)).toBe("conflict");
    expect(f.repositories.cancelDashboardJob(claimed.id, "cancelled_by_chat").outcome).toBe("cancelled");
    const secondStop = stopTokenOf(f.repositories, claimed.id)!;
    expect(secondStop).not.toBe(firstStop);
    const before = f.database.sqlite.query("SELECT * FROM audit_log").all();
    expect(f.repositories.dismissStoppedCard(claimed.id, firstStop)).toBe("conflict");
    expect((await f.hide(firstStop)).status).toBe(409);
    expect(f.database.sqlite.query("SELECT * FROM audit_log").all()).toEqual(before);
    expect(f.repositories.dashboardStatus().cards).toMatchObject([
      { kind: "INACTIVE", tag: "STOPPED", jobId: claimed.id, stopToken: secondStop },
    ]);
    expect((await f.hide(secondStop)).status).toBe(200);
    expect(f.repositories.dashboardStatus().cards).toEqual([]);
    expect(stopTokenOf(f.repositories, claimed.id)).toBeDefined();
  } finally {
    f.database.close();
  }
});

test("concurrent retry clicks release one stop and admit only one review", async () => {
  const f = await fixture();
  try {
    const responses = await Promise.all([f.retry(), f.retry()]);
    expect(responses.map((response) => response.status).sort()).toEqual([202, 409]);
    expect(stopTokenOf(f.repositories, f.claimed.id)).toBeUndefined();
    expect(f.repositories.queuedReviewDepth()).toBe(1);
    expect(f.repositories.claimNextReviewJob()).not.toBeNull();
    expect(f.repositories.claimNextReviewJob()).toBeNull();
  } finally {
    f.database.close();
  }
});

test.each([
  "not-a-timestamp",
  "2026-02-30T00:00:00.000Z",
])("retry fails closed for invalid persisted queue time %s", async (timestamp) => {
  let f: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    const start = Date.parse("2026-10-01T00:00:00.000Z");
    setSystemTime(start);
    f = await fixture();
    const stopToken = stopTokenOf(f.repositories, f.claimed.id);
    f.database.sqlite.query("UPDATE review_jobs SET requested_at = ? WHERE id = ?").run(timestamp, f.claimed.id);
    setSystemTime(start + 1_000);
    await expect(f.api.retryReview!(f.claimed.id)).rejects.toThrow("persisted queue timestamp is invalid");
    expect(stopTokenOf(f.repositories, f.claimed.id)).toBe(stopToken);
    expect(activeReviewJobs(f.database, f.repositories, "repo")).toEqual([]);
    expect(
      f.database.sqlite.query("SELECT state, requested_at FROM review_jobs WHERE id = ?").get(f.claimed.id),
    ).toEqual({
      state: "CANCELLED",
      requested_at: timestamp,
    });
  } finally {
    setSystemTime();
    f?.database.close();
  }
});

test.each([0, -1_000])("queued cancellation fences survive durable retry with clock offset %s", async (offset) => {
  const directory = mkdtempSync(join(tmpdir(), "parang-queue-fence-"));
  const path = join(directory, "state.sqlite");
  const queueTime = Date.parse("2026-10-01T00:00:10.000Z");
  let f: Awaited<ReturnType<typeof fixture>> | undefined;
  let reopened: ParangDatabase | undefined;
  try {
    const schema = new ParangDatabase(":memory:");
    try {
      writeFileSync(path, schema.sqlite.serialize());
    } finally {
      schema.close();
    }
    // The request epoch predates queue admission, allowing a genuinely fresh
    // retry epoch even when the queue clock does not advance (or goes back).
    setSystemTime(queueTime);
    f = await fixture(path, { queued: true, requestEpoch: new Date(queueTime - 10_000).toISOString() });
    expect(f.claimed.requestedAt).toBe(new Date(queueTime).toISOString());
    expect(f.claimed.requestEpoch).toBe(new Date(queueTime - 10_000).toISOString());
    setSystemTime(queueTime + offset);
    expect((await f.retry()).status).toBe(202);
    const queued = activeReviewJobs(f.database, f.repositories, "repo")[0]!;
    expect(queued.id).toBe(f.claimed.id);
    expect(queued.requestEpoch).toBe(new Date(queueTime + offset).toISOString());
    expect(queued.evidenceEpoch).not.toBe(f.claimed.evidenceEpoch);
    expect(queued.requestedAt).toBe(new Date(queueTime + 1).toISOString());
    expect(f.database.sqlite.query("SELECT COUNT(*) AS count FROM review_runs").get()).toEqual({ count: 0 });
    // Reopen the actual SQLite file before exercising both cancellation identities.
    reopened = new ParangDatabase(path);
    const repositories = new Repositories(reopened);
    expect(activeReviewJobs(reopened, repositories, "repo")[0]).toEqual(queued);
    expect(
      repositories.cancelDashboardQueuedJob(queued.id, "cancelled_by_dashboard", f.claimed.requestedAt, 0).outcome,
    ).toBe("terminal"); // Storage's stale-identity result; control maps it to CONFLICT.
    expect(activeReviewJobs(reopened, repositories, "repo")[0]).toEqual(queued);
    expect(
      repositories.cancelDashboardQueuedJob(queued.id, "cancelled_by_dashboard", queued.requestedAt, 0).outcome,
    ).toBe("cancelled");
    expect(activeReviewJobs(reopened, repositories, "repo")).toEqual([]);
  } finally {
    setSystemTime();
    reopened?.close();
    f?.database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
