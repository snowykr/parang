import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDashboardControls, seedRepositoryPolicies } from "../src/cli/daemon/run.js";
import { createProductionRepositoryCliApi } from "../src/cli/repository-api.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDashboardHandler } from "../src/http/dashboard.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";

async function fixture(databasePath = ":memory:") {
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
    const stop = f.repositories.getOperatorStoppedReview(f.claimed.id)!;
    const jobs = f.database.sqlite.query("SELECT * FROM review_jobs").all();
    const runs = f.database.sqlite.query("SELECT * FROM review_runs").all();
    expect(f.repositories.dashboardStatus().cards).toMatchObject([{ kind: "INACTIVE", stopToken: stop.stopToken }]);
    expect(f.repositories.dismissStoppedCard("missing", stop.stopToken)).toBe("not_found");
    expect(f.repositories.dismissStoppedCard(f.claimed.id, "wrong-stop")).toBe("conflict");
    expect(f.repositories.dismissStoppedCard(f.claimed.id, stop.stopToken)).toBe("dismissed");
    expect(f.repositories.dismissStoppedCard(f.claimed.id, stop.stopToken)).toBe("dismissed");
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
      expect(repositories.getOperatorStoppedReview(f.claimed.id)).toEqual(stop);
      expect(repositories.claimNextReviewJob()).toBeNull();
    } finally {
      reopened.close();
    }
    f.setHead("c".repeat(40));
    expect(await f.api.requestReview!("https://github.com/acme/widget/pull/7")).toMatchObject({ review: "stale" });
    expect(f.repositories.dashboardStatus().cards).toEqual([]);
    expect(f.repositories.claimNextReviewJob()).toBeNull();
    expect(f.repositories.getOperatorStoppedReview(f.claimed.id)).toBeDefined();
    expect((await f.retry()).status).toBe(202);
    expect(f.repositories.dashboardStatus().cards).toMatchObject([{ kind: "QUEUED", headSha: "c".repeat(40) }]);
    expect(f.repositories.dismissStoppedCard(f.claimed.id, stop.stopToken)).toBe("conflict");
  } finally {
    f?.database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each([false, true])("a later stop rejects stale dismissal on a reused job (hidden=%s)", async (hidden) => {
  const f = await fixture();
  try {
    const firstStop = f.repositories.getOperatorStoppedReview(f.claimed.id)!;
    if (hidden) expect(f.repositories.dismissStoppedCard(f.claimed.id, firstStop.stopToken)).toBe("dismissed");
    expect((await f.retry()).status).toBe(202);
    const claimed = f.repositories.claimNextReviewJob()!;
    expect(claimed.id).toBe(f.claimed.id);
    expect(f.repositories.dismissStoppedCard(claimed.id, firstStop.stopToken)).toBe("conflict");
    expect(f.repositories.cancelDashboardJob(claimed.id, "cancelled_by_chat").outcome).toBe("cancelled");
    const secondStop = f.repositories.getOperatorStoppedReview(claimed.id)!;
    expect(secondStop.stopToken).not.toBe(firstStop.stopToken);
    const before = f.database.sqlite.query("SELECT * FROM audit_log").all();
    expect(f.repositories.dismissStoppedCard(claimed.id, firstStop.stopToken)).toBe("conflict");
    expect((await f.hide(firstStop.stopToken)).status).toBe(409);
    expect(f.database.sqlite.query("SELECT * FROM audit_log").all()).toEqual(before);
    expect(f.repositories.dashboardStatus().cards).toMatchObject([
      { kind: "INACTIVE", tag: "STOPPED", jobId: claimed.id, stopToken: secondStop.stopToken },
    ]);
    expect((await f.hide(secondStop.stopToken)).status).toBe(200);
    expect(f.repositories.dashboardStatus().cards).toEqual([]);
    expect(f.repositories.getOperatorStoppedReview(claimed.id)).toBeDefined();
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
