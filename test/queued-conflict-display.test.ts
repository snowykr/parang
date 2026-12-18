import { afterEach, expect, setSystemTime, test } from "bun:test";
import { startDaemonLifecycle } from "../src/cli/daemon/lifecycle.js";
import { createProductionPassedReviewDispatcher } from "../src/cli/daemon/run.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createProductionControlRuntime } from "../src/runtime/production.js";
import { createControlReviewReader } from "../src/storage/control-reviews.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { ciRollupChecks } from "./fixtures/ci-rollup.js";

// The daemon's default poll interval, which is also the cadence of its reconciliation passes.
const POLL_INTERVAL_MS = 120_000;

const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const requestEpoch = "2026-12-01T00:00:00.000Z";
const repository = {
  id: "repo-1",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  githubHost: "github.com",
  reviewConfigId: "c".repeat(64),
  policyDigest: gjcReviewPolicyDigest(),
  requirePassedCi: true,
};
const pullRequest = {
  number: 7,
  headRefOid: headSha,
  baseRefOid: baseSha,
  baseRefName: "main",
  title: "Passed and conflicting fixture",
  body: "Passed and conflicting fixture body",
  authorLogin: "contributor",
  requestedReviewers: ["reviewer"],
  state: "OPEN" as const,
  isDraft: false,
};

const databases: ParangDatabase[] = [];
afterEach(() => {
  setSystemTime();
  for (const database of databases.splice(0)) database.close();
});

/**
 * An open, requested pull request whose required check passed, and which conflicts with
 * its base since: every authenticated read returns passed checks and CONFLICTING. The
 * daemon runs as in production, with the production runtime and passed-review dispatcher.
 */
async function passedConflictingFixture() {
  const database = new ParangDatabase(":memory:");
  databases.push(database);
  const repositories = new Repositories(database);
  repositories.upsertRepository(repository);
  repositories.upsertReviewRequest({
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    source: "poll",
    requestedAt: requestEpoch,
    requestEpoch,
    requestAuthority: "assignment",
  });
  let mergeable: "CONFLICTING" | "MERGEABLE" = "CONFLICTING";
  let reads = 0;
  const gateway = {
    verifyUser: async () => ({ id: "101", login: "reviewer" }),
    getPullRequest: async () => ({ ...pullRequest, mergeable }),
    getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt: requestEpoch }],
    getPullRequestReviews: async () => [],
    getCoherentPullRequestObservation: async () => {
      reads += 1;
      return {
        pullRequest: { ...pullRequest, mergeable },
        checks: ciRollupChecks("SUCCESS", [
          { name: "CI", state: "SUCCESS", bucket: "pass", running: false, link: null },
        ]),
        description: createDescriptionObservationV1(pullRequest),
        mergeabilityObservedAt: new Date().toISOString(),
      };
    },
  } as unknown as GhGateway;
  const runtime = await createProductionControlRuntime({
    config: { providers: { github: {} } },
    repositories,
    environment: { PARANG_GITHUB_USER_TOKEN: "token" },
    seams: { gateway },
  });
  return {
    repositories,
    runtime,
    reader: createControlReviewReader(database),
    reads: () => reads,
    displayed: () =>
      database.sqlite
        .query<{ mergeability: string | null }, []>("SELECT mergeability FROM pull_request_mergeability_display_v1")
        .get()?.mergeability ?? null,
    snapshots: () =>
      database.sqlite
        .query<{ status: string }, []>("SELECT status FROM ci_snapshots ORDER BY rowid")
        .all()
        .map((row) => row.status),
    card: () => repositories.dashboardStatus().cards.find((card) => card.pullRequestNumber === 7),
    jobs: () =>
      database.sqlite
        .query<{ id: string; state: string; request_authority: string }, []>(
          "SELECT id, state, request_authority FROM review_jobs",
        )
        .all(),
    /** The conflict is resolved on GitHub: every later read reports the pull request as mergeable. */
    resolveConflict: () => {
      mergeable = "MERGEABLE";
    },
    startDaemon: () =>
      startDaemonLifecycle(
        repositories,
        {
          reconciliationIntervalMs: POLL_INTERVAL_MS,
          refreshCi: runtime.refreshCi,
          refreshCiBatch: runtime.refreshCiBatch!,
          refreshWaitingMergeability: runtime.refreshWaitingMergeability!,
          discoverOpenPullRequests: async () => [
            {
              repositoryId: repository.id,
              pullRequestNumber: 7,
              headSha,
              status: "PENDING" as const,
              requestEpoch,
              reviewRequestAt: requestEpoch,
              requestAuthority: "assignment" as const,
            },
          ],
        },
        createProductionPassedReviewDispatcher(repositories, gjcReviewPolicyDigest()),
      ),
  };
}

test("a queued review whose CI passed shows the conflict from the pass after the one that queued it, and keeps it", async () => {
  const start = Date.now();
  setSystemTime(new Date(start));
  const fixture = await passedConflictingFixture();
  const stop = fixture.startDaemon();
  try {
    await stop.startupReady;
    // The pass that queues the review read the conflict for the request's card. The new job
    // is another identity, so that read is not stored for it.
    const [job, ...others] = fixture.jobs();
    expect(others).toEqual([]);
    expect(job).toMatchObject({ state: "QUEUED", request_authority: "assignment" });
    expect(fixture.card()).toMatchObject({ kind: "QUEUED", jobId: job!.id });
    expect(fixture.reads()).toBe(1);

    for (let pass = 1; pass <= 3; pass += 1) {
      setSystemTime(new Date(start + pass * POLL_INTERVAL_MS));
      await stop.refresh();
      expect({ pass, card: fixture.card() }).toMatchObject({
        pass,
        card: { kind: "CONFLICTING", lane: "Inactive", tag: "CONFLICTING", jobId: job!.id, headSha, baseSha },
      });
      // Display only: the review stays queued, and the head is read once per pass.
      expect(fixture.jobs()).toEqual([job!]);
      expect(fixture.reads()).toBe(pass + 1);
    }
  } finally {
    await stop();
  }
});

test("a read that reports the pull request mergeable removes the tag from a queued review at once", async () => {
  const start = Date.now();
  setSystemTime(new Date(start));
  const fixture = await passedConflictingFixture();
  const stop = fixture.startDaemon();
  try {
    await stop.startupReady;
    setSystemTime(new Date(start + POLL_INTERVAL_MS));
    await stop.refresh();
    expect(fixture.card()).toMatchObject({ kind: "CONFLICTING", lane: "Inactive" });
    // A simultaneous current CI failure does not displace the conflict badge.
    fixture.repositories.recordCiSnapshot(repository.id, 7, headSha, "FAILED", undefined, false, undefined, {
      reviewConfigId: repository.reviewConfigId,
      policyDigest: repository.policyDigest,
      displayCiObservedAt: new Date().toISOString(),
    });
    const job = fixture.reader.get(fixture.jobs()[0]!.id);
    expect(job?.state).toBe("QUEUED");
    expect(job).not.toHaveProperty("waitReason");
    expect(fixture.card()).toMatchObject({ kind: "CONFLICTING", lane: "Inactive" });
    expect(fixture.repositories.dashboardStatus().cards.filter((card) => card.pullRequestNumber === 7)).toHaveLength(1);

    fixture.resolveConflict();
    setSystemTime(new Date(start + 2 * POLL_INTERVAL_MS));
    await stop.refresh();
    expect(fixture.card()).toMatchObject({ kind: "QUEUED", lane: "Queued" });
    expect(fixture.jobs().map((job) => job.state)).toEqual(["QUEUED"]);
  } finally {
    await stop();
  }
});

test("a passed read whose CI state is dropped as stale does not keep its conflict", async () => {
  const fixture = await passedConflictingFixture();
  const dispatch = createProductionPassedReviewDispatcher(fixture.repositories, gjcReviewPolicyDigest());
  const observation = await fixture.runtime.refreshCi(repository, 7, headSha);
  expect(observation).toMatchObject({
    status: "PASSED",
    waitingMergeability: { observation: { mergeability: "CONFLICTING" } },
  });
  // Before it is stored, another read of the pull request stores that no check has started.
  fixture.repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PENDING");
  await dispatch(observation!);
  // The passed state is dropped, and no review is queued from it. Its conflict next to the
  // other read's state would say "conflicting, and CI has not run", which neither read saw.
  expect(fixture.snapshots()).toEqual(["PENDING"]);
  expect(fixture.jobs()).toEqual([]);
  expect(fixture.displayed()).toBeNull();
  expect(fixture.card()?.kind).toBe("REQUESTED_AWAITING_CI");
  expect(fixture.repositories.pullRequestNoticeSubjects()).toEqual([]);
});
