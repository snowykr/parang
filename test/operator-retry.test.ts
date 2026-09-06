import { expect, test } from "bun:test";
import { createProductionRepositoryCliApi } from "../src/cli/repository-api.js";
import { createDashboardControls, seedRepositoryPolicies } from "../src/cli/daemon/run.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDashboardHandler } from "../src/http/dashboard.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";

async function fixture() {
  const database = new ParangDatabase(":memory:");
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
  const config = { providers: {}, repositories: [repository] };
  seedRepositoryPolicies(config, repositories);
  let head = "a".repeat(40);
  let open = true;
  let failure = false;
  let reads = 0;
  const gateway = {
    getPullRequest: async () => {
      reads++;
      if (failure) throw new Error("GitHub unavailable");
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
    getPullRequestChecks: async () => [],
  } as unknown as GhGateway;
  const api = createProductionRepositoryCliApi({ config, repositories, gateway, webhookUrl: "", webhookSecret: "" });
  await api.requestReview!("https://github.com/acme/widget/pull/7");
  const claimed = repositories.claimNextReviewJob();
  if (!claimed) {
    database.close();
    throw new Error("Initial review was not claimable");
  }
  expect(repositories.cancelDashboardJob(claimed.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
  const controls = createDashboardControls(
    repositories,
    {
      refreshCi: async () => undefined,
      executeReview: async () => {
        throw new Error("This test must not execute a model");
      },
    },
    3,
    api,
    {} as Parameters<typeof createDashboardControls>[4],
  );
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
    claimed,
    retry,
    setHead: (value: string) => {
      head = value;
    },
    setOpen: (value: boolean) => {
      open = value;
    },
    setFailure: (value: boolean) => {
      failure = value;
    },
    reads: () => reads,
  };
}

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
    f.setFailure(true);
    expect((await f.retry()).status).toBe(502);
    expect(f.repositories.getOperatorStoppedReview(f.claimed.id)).toBeDefined();
    expect(f.repositories.claimNextReviewJob()).toBeNull();
    f.setFailure(false);
    f.setOpen(false);
    expect((await f.retry()).status).toBe(409);
    expect(f.repositories.dashboardStatus().cards).toMatchObject([{ kind: "INACTIVE", retryable: true }]);
    expect(f.repositories.getOperatorStoppedReview(f.claimed.id)).toBeDefined();
    f.setOpen(true);
    expect((await f.retry()).status).toBe(202);
  } finally {
    f.database.close();
  }
});

test("ordinary manual submission does not release an operator stop", async () => {
  const f = await fixture();
  try {
    expect(await f.api.requestReview!("https://github.com/acme/widget/pull/7")).toMatchObject({ review: "stale" });
    expect(f.repositories.getOperatorStoppedReview(f.claimed.id)).toBeDefined();
    expect(f.repositories.claimNextReviewJob()).toBeNull();
    expect(f.repositories.dashboardStatus().cards).toMatchObject([{ kind: "INACTIVE", retryable: true }]);
  } finally {
    f.database.close();
  }
});

test("concurrent retry clicks release one stop and admit only one review", async () => {
  const f = await fixture();
  try {
    const responses = await Promise.all([f.retry(), f.retry()]);
    expect(responses.map((response) => response.status).sort()).toEqual([202, 409]);
    expect(f.repositories.getOperatorStoppedReview(f.claimed.id)).toBeUndefined();
    expect(f.repositories.queuedReviewDepth()).toBe(1);
    expect(f.repositories.claimNextReviewJob()).not.toBeNull();
    expect(f.repositories.claimNextReviewJob()).toBeNull();
  } finally {
    f.database.close();
  }
});
