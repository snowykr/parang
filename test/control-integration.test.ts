import { expect, test } from "bun:test";
import { createDashboardControls, createReviewIngress, runDaemon } from "../src/cli/daemon/run.js";
import { createControlService } from "../src/control/service.js";
import { createControlHandler } from "../src/http/control.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { createControlReviewReader } from "../src/storage/control-reviews.js";

test("invalid control token fails before opening daemon config, database or workers", async () => {
  const previous = process.env.PARANG_CONTROL_TOKEN;
  process.env.PARANG_CONTROL_TOKEN = "";
  try {
    await expect(runDaemon("/missing/control-test-config.toml")).rejects.toThrow("Control API token must not be empty");
  } finally {
    if (previous === undefined) delete process.env.PARANG_CONTROL_TOKEN;
    else process.env.PARANG_CONTROL_TOKEN = previous;
  }
});

test("manual request URL spelling resolves a durable job that stays queryable after completion", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const repository = {
      id: "acme/widget",
      provider: "github" as const,
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
      reviewConfigId: "c".repeat(64),
    };
    repositories.upsertRepository(repository);
    const description = createDescriptionObservationV1({ title: "Fixture", body: "Review current changes" });
    const observation = {
      repositoryId: repository.id,
      pullRequestNumber: 8,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      reviewConfigId: repository.reviewConfigId,
      status: "PASSED" as const,
      running: false,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      intentProjection: description.projection,
    };
    const runtime = { refreshCi: async () => observation, resolvePullRequest: async () => observation };
    const lifecycle = { add: () => {}, remove: () => true, list: () => [repository], status: () => ({}) };
    const controls = createDashboardControls(
      repositories,
      runtime,
      3,
      lifecycle,
      createReviewIngress(repositories, runtime),
    );
    const handler = createControlHandler({
      token: "integration-token",
      service: createControlService(controls, lifecycle, createControlReviewReader(database)),
    });
    const call = (operation: string, input: Record<string, unknown>) =>
      handler(
        new Request("http://localhost/control/v1", {
          method: "POST",
          headers: { authorization: "Bearer integration-token", "content-type": "application/json" },
          body: JSON.stringify({ operation, input }),
        }),
      );
    const requested = await (await call("review.request", { url: "https://github.com/acme/widget/pull/8/" })).json();
    expect(requested).toMatchObject({ ok: true, data: { outcome: "accepted" } });
    expect(requested.data.jobs).toHaveLength(1);
    const jobId = requested.data.jobs[0].id;
    expect(requested.data.jobs[0].pullRequestUrl).toBe("https://github.com/acme/widget/pull/8");
    database.sqlite
      .query("UPDATE review_jobs SET state = 'COMPLETED', finished_at = ? WHERE id = ?")
      .run(new Date().toISOString(), jobId);
    expect(controls.status().jobs.some((job) => job.id === jobId)).toBe(false);
    const shown = await (await call("review.show", { jobId })).json();
    expect(shown).toMatchObject({ ok: true, data: { id: jobId, state: "COMPLETED", cancellation: null } });
    const listed = await (await call("review.list", { state: "COMPLETED", limit: 1, offset: 0 })).json();
    expect(listed.data.map((job: { id: string }) => job.id)).toEqual([jobId]);
  } finally {
    database.close();
  }
});

test("authenticated HTTP controls preserve queue/attempt identity and durable concurrency", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  const repository = {
    id: "acme/widget",
    provider: "github" as const,
    externalId: "acme/widget",
    owner: "acme",
    name: "widget",
    defaultBranch: "main",
    enabled: true,
    reviewConfigId: "c".repeat(64),
  };
  repositories.upsertRepository(repository);
  const description = createDescriptionObservationV1({ title: "Fixture", body: "Review current changes" });
  const job = repositories.recordCiAndEnqueue(repository.id, 8, "a".repeat(40), "PASSED", undefined, {
    baseSha: "b".repeat(40),
    reviewConfigId: repository.reviewConfigId,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
  });
  if (!job) throw new Error("Expected queued review");
  database.sqlite.query("UPDATE review_jobs SET request_authority = 'manual' WHERE id = ?").run(job.id);
  const aborts: string[] = [];
  const targets: number[] = [];
  const runtime = {
    refreshCi: async () => undefined,
    abortReviewJob: (id: string) => {
      aborts.push(id);
    },
    setConcurrencyTarget: (value: number) => {
      targets.push(value);
      return value;
    },
  };
  const controls = createDashboardControls(
    repositories,
    runtime,
    3,
    {
      add: () => {},
      remove: (id) => repositories.removeRepository(id),
      list: () => [],
      status: () => ({}),
    },
    createReviewIngress(repositories, runtime),
  );
  const service = createControlService(
    controls,
    {
      add: () => {},
      remove: (id) => repositories.removeRepository(id),
      list: () => [],
      status: () => ({}),
    },
    createControlReviewReader(database),
  );
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: createControlHandler({ token: "integration-token", service }),
  });
  const call = (operation: string, input: Record<string, unknown>) =>
    fetch(new URL("/control/v1", server.url), {
      method: "POST",
      headers: { authorization: "Bearer integration-token", "content-type": "application/json" },
      body: JSON.stringify({ operation, input }),
    });
  try {
    const shown = await (await call("review.show", { jobId: job.id })).json();
    expect(shown.ok).toBe(true);
    expect(shown.data.cancellation).toMatchObject({ kind: "queued", afterAttempt: 0 });
    const queued = shown.data.cancellation;
    const first = repositories.claimNextReviewJob();
    if (!first?.claimToken) throw new Error("Expected claimed review");
    expect(
      (await call("review.cancel", { jobId: job.id, queuedAt: queued.queuedAt, afterAttempt: queued.afterAttempt }))
        .status,
    ).toBe(409);
    expect(repositories.hasLiveReviewClaim(first.id, first.claimToken)).toBe(true);
    expect((await call("review.cancel", { jobId: job.id, attempt: 2 })).status).toBe(409);
    expect(aborts).toEqual([]);
    expect((await call("review.cancel", { jobId: job.id, attempt: 1 })).status).toBe(200);
    expect(aborts).toEqual([job.id]);
    expect(repositories.hasLiveReviewClaim(first.id, first.claimToken)).toBe(false);
    expect((await call("runtime.concurrency.set", { value: 0 })).status).toBe(200);
    expect(targets).toEqual([0]);
    expect(new Repositories(database).getDashboardConcurrency()).toBe(0);
    expect((await call("runtime.concurrency.set", { value: 33 })).status).toBe(400);
    expect(repositories.getDashboardConcurrency()).toBe(0);
  } finally {
    server.stop(true);
    database.close();
  }
});
