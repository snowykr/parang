import { expect, test } from "bun:test";

import { dispatchDaemonWebhook } from "../src/cli/main.js";
import { renderCiFailureReview } from "../src/review/renderer.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { runOneReview } from "../src/workers/scheduler.js";

const repository = { id: "repo-1", provider: "github" as const, externalId: "123", owner: "acme", name: "widget", defaultBranch: "main", enabled: true, mergeMode: "auto" as const, reviewConfigId: "c".repeat(64) };
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);

test("a repeated same-head CI failure republishes only after PASSED dismissal and re-arm", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const published: unknown[] = [];
    let cleared = 0;
    const statuses: Array<"FAILED" | "PASSED"> = ["FAILED", "FAILED", "PASSED", "FAILED"];
    const runtime = {
      refreshCi: async () => ({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        status: statuses.shift() ?? "PASSED",
        baseSha,
        reviewConfigId: repository.reviewConfigId,
        failedChecks: [{ name: "unit <failure>", state: "FAILURE", bucket: "fail", link: "https://ci.example.test/run/1" }],
      }),
      executeReview: async () => { throw new Error("code review must not run for failed CI"); },
      publishCiFailure: async (observation: { readonly repositoryId: string; readonly pullRequestNumber: number; readonly headSha: string; readonly failedChecks?: readonly unknown[] }) => {
        const actionKey = "publish-ci:REQUEST_CHANGES";
        const reservation = repositories.reserveAction(observation.repositoryId, observation.pullRequestNumber, observation.headSha, actionKey);
        if (!reservation) return;
        published.push(observation.failedChecks);
        repositories.completeActionReservation(observation.repositoryId, observation.pullRequestNumber, observation.headSha, actionKey, reservation.claimToken);
      },
      clearCiFailure: async (observation: { readonly repositoryId: string; readonly pullRequestNumber: number; readonly headSha: string }) => {
        cleared += 1;
        expect(repositories.rearmActionReservation(observation.repositoryId, observation.pullRequestNumber, observation.headSha, "publish-ci:REQUEST_CHANGES")).toBeTrue();
      },
    };
    const webhook = (deliveryId: string) => ({ deliveryId, event: "pull_request", payload: { repository: { id: repository.externalId, full_name: repository.externalId }, pull_request: { number: 7, head: { sha: headSha } } } });

    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [repository] }, runtime, webhook("failed-1"));
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [repository] }, runtime, webhook("failed-2"));
    expect(published).toEqual([[{ name: "unit <failure>", state: "FAILURE", bucket: "fail", link: "https://ci.example.test/run/1" }]]);
    expect(repositories.claimNextReviewJob()).toBeNull();

    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [repository] }, runtime, webhook("passed"));
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE repository_id = ?").get(repository.id)?.state).toBe("QUEUED");
    expect(cleared).toBe(1);
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [repository] }, runtime, webhook("failed-3"));
    expect(published).toEqual([
      [{ name: "unit <failure>", state: "FAILURE", bucket: "fail", link: "https://ci.example.test/run/1" }],
      [{ name: "unit <failure>", state: "FAILURE", bucket: "fail", link: "https://ci.example.test/run/1" }],
    ]);
    expect(repositories.claimNextReviewJob()).toBeNull();
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [repository] }, runtime, webhook("passed-again"));
    expect(repositories.claimNextReviewJob()).toMatchObject({ repositoryId: repository.id, pullRequestNumber: 7, headSha });
  } finally {
    database.close();
  }
});
test("FAILED revokes queued and running same-head work, and a later PASSED generation runs", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, { baseSha, reviewConfigId: repository.reviewConfigId });
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken) throw new Error("review job was not claimed");
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "FAILED", undefined, { baseSha, reviewConfigId: repository.reviewConfigId });

    let executions = 0;
    expect(repositories.hasLiveReviewClaim(running.id, running.claimToken)).toBeFalse();
    expect(await runOneReview(repositories, async () => {
      executions += 1;
      return { verdict: "MERGE_READY", detail: {} };
    })).toBeFalse();
    expect(executions).toBe(0);

    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, { baseSha, reviewConfigId: repository.reviewConfigId });
    expect(await runOneReview(repositories, async () => {
      executions += 1;
      return { verdict: "MERGE_READY", detail: {} };
    })).toBeTrue();
    expect(executions).toBe(1);
  } finally {
    database.close();
  }
});
test("PENDING and stale observations never publish a CI verdict", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    let publications = 0;
    const observations = [
      { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PENDING" as const },
      undefined,
    ];
    const runtime = {
      refreshCi: async () => observations.shift(),
      executeReview: async () => ({ verdict: "MERGE_READY" as const, detail: {} }),
      publishCiFailure: async () => { publications += 1; },
    };
    const webhook = (deliveryId: string) => ({ deliveryId, event: "pull_request", payload: { repository: { id: repository.externalId, full_name: repository.externalId }, pull_request: { number: 7, head: { sha: headSha } } } });

    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [repository] }, runtime, webhook("pending"));
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [repository] }, runtime, webhook("stale"));
    expect(publications).toBe(0);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("CI failure rendering is structured, bounded, and neutralized", () => {
  const rendered = renderCiFailureReview({
    reviewedHeadSha: headSha,
    baseSha,
    failedChecks: [{ name: "unit <failure>", state: "FAILURE", bucket: "fail", link: "https://ci.example.test/run/1" }],
    evidenceDigest: "d".repeat(64),
    marker: `ci-failure:${headSha}`,
  });

  expect(rendered).toStartWith("REQUEST_CHANGES");
  expect(rendered).toContain("## Failed Required Checks");
  expect(rendered).toContain("unit &lt;failure&gt;");
  expect(rendered).toContain("https://ci.example.test/run/1");
  expect(rendered).toContain("Code-review perspectives were not invoked.");
});
test("CI failure rendering caps check count and untrusted field length", () => {
  const rendered = renderCiFailureReview({
    reviewedHeadSha: headSha,
    baseSha,
    failedChecks: Array.from({ length: 26 }, (_, index) => ({
      name: index === 0 ? `REQUEST_CHANGES${"<".repeat(600)}` : `check-${index}`,
      state: "FAILURE",
      bucket: "fail",
    })),
    evidenceDigest: "e".repeat(64),
    marker: `ci-failure:${headSha}`,
  });

  expect(rendered).not.toContain("check-25");
  expect(rendered).not.toContain("<".repeat(10));
  expect(rendered.length).toBeLessThan(10_000);
});
