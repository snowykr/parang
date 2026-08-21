import { expect, test } from "bun:test";
import { createDashboardHandler, type DashboardControl } from "../src/http/dashboard.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";

const auth = `Basic ${Buffer.from("operator:secret").toString("base64")}`;
function handler(overrides: Partial<DashboardControl> = {}) {
  const controls: DashboardControl = {
    status: () => ({ jobs: [], waitingForCi: [{ repositoryId: "repo", pullRequestNumber: 7, headSha: "a".repeat(40), status: "PENDING" }], queueDepth: 0, concurrency: { target: 3, active: 0 } }),
    setPriority: () => "updated",
    cancel: async () => "cancelled",
    concurrency: () => ({ target: 3, active: 0 }),
    setConcurrency: (value) => ({ target: value, active: 0 }),
    ...overrides,
  };
  return createDashboardHandler({ auth: { username: "operator", password: "secret" }, controls });
}

test("dashboard requires Basic authentication for HTML and API", async () => {
  const dashboard = handler();
  expect((await dashboard(new Request("http://localhost/dashboard"))).status).toBe(401);
  const page = await dashboard(new Request("http://localhost/dashboard", { headers: { authorization: auth } }));
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("WAITING FOR CI");
  expect((await dashboard(new Request("http://localhost/dashboard/api/status", { headers: { authorization: auth } }))).status).toBe(200);
});

test("trusted-network dashboard omits Basic authentication", async () => {
  const controls: DashboardControl = {
    status: () => ({ jobs: [], waitingForCi: [], queueDepth: 0, concurrency: { target: 3, active: 0 } }), setPriority: () => "updated", cancel: async () => "cancelled", concurrency: () => ({ target: 3, active: 0 }), setConcurrency: (value) => ({ target: value, active: 0 }),
  };
  expect((await createDashboardHandler({ controls })(new Request("http://localhost/dashboard/api/status"))).status).toBe(200);
});

test("dashboard validates priority and concurrency mutations", async () => {
  const dashboard = handler();
  const request = (path: string, body: unknown) => new Request(`http://localhost${path}`, { method: "POST", headers: { authorization: auth, "content-type": "application/json" }, body: JSON.stringify(body) });
  expect((await dashboard(request("/dashboard/api/priority", { jobId: "job", priority: 101 }))).status).toBe(400);
  expect((await dashboard(request("/dashboard/api/concurrency", { value: 33 }))).status).toBe(400);
  expect(await (await dashboard(request("/dashboard/api/concurrency", { value: 2 }))).json()).toEqual({ target: 2, active: 0 });
});

test("dashboard rejects cross-origin and malformed mutation bodies", async () => {
  const dashboard = handler();
  const crossOrigin = new Request("http://localhost/dashboard/api/cancel", { method: "POST", headers: { authorization: auth, origin: "https://attacker.example", "content-type": "application/json" }, body: JSON.stringify({ jobId: "job" }) });
  expect((await dashboard(crossOrigin)).status).toBe(403);
  const malformed = new Request("http://localhost/dashboard/api/cancel", { method: "POST", headers: { authorization: auth, "content-type": "application/json" }, body: JSON.stringify({ jobId: "job", extra: true }) });
  expect((await dashboard(malformed)).status).toBe(400);
});

test("dashboard cancellation only terminates the controller session linked to its running job", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const repository = { id: "repo", provider: "github" as const, externalId: "acme/widget", owner: "acme", name: "widget", defaultBranch: "main", enabled: true, reviewConfigId: "c".repeat(64) };
    const headSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    repositories.upsertRepository(repository);
    const queued = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, { baseSha, reviewConfigId: repository.reviewConfigId });
    const running = repositories.claimNextReviewJob();
    if (!queued || !running) throw new Error("expected a running review job");
    repositories.admitControllerSession({ jobId: running.id, repositoryId: repository.id, pullRequestNumber: 7, headSha, baseSha, presetId: "lunamaxxing", generation: 1 }, "linked", "linked-task");
    repositories.admitControllerSession({ repositoryId: repository.id, pullRequestNumber: 7, headSha, baseSha, presetId: "other", generation: 1 }, "other", "other-task");

    expect(repositories.cancelDashboardJob(running.id, "cancelled_by_dashboard")).toEqual({ outcome: "cancelled", jobId: running.id, sessionId: "linked" });
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_sessions WHERE id = ?").get("linked")).toEqual({ state: "CANCELLED" });
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_sessions WHERE id = ?").get("other")).toEqual({ state: "ADMITTED" });
  } finally { database.close(); }
});

test("a cancelled job cannot admit a controller session after dashboard cancellation", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const repository = { id: "repo", provider: "github" as const, externalId: "acme/widget", owner: "acme", name: "widget", defaultBranch: "main", enabled: true, reviewConfigId: "c".repeat(64) };
    const headSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    repositories.upsertRepository(repository);
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, { baseSha, reviewConfigId: repository.reviewConfigId });
    const job = repositories.claimNextReviewJob();
    if (!job) throw new Error("expected a claimed review job");
    expect(repositories.cancelDashboardJob(job.id, "cancelled_by_dashboard")).toEqual({ outcome: "cancelled", jobId: job.id });

    expect(() => repositories.admitControllerSession({ jobId: job.id, repositoryId: repository.id, pullRequestNumber: 7, headSha, baseSha, presetId: "lunamaxxing", generation: 1 }, "late", "late-task"))
      .toThrow(`Review job ${job.id} is not running`);
  } finally { database.close(); }
});

test("a recovered terminal controller session releases its job for the next generation", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const repository = { id: "repo", provider: "github" as const, externalId: "acme/widget", owner: "acme", name: "widget", defaultBranch: "main", enabled: true, reviewConfigId: "c".repeat(64) };
    const headSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    repositories.upsertRepository(repository);
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, { baseSha, reviewConfigId: repository.reviewConfigId });
    const job = repositories.claimNextReviewJob();
    if (!job) throw new Error("expected a claimed review job");
    repositories.admitControllerSession({ jobId: job.id, repositoryId: repository.id, pullRequestNumber: 7, headSha, baseSha, presetId: "lunamaxxing", generation: 1 }, "old", "old-task");
    database.sqlite.query("UPDATE review_sessions SET state = 'CANCELLED' WHERE id = ?").run("old");
    repositories.admitControllerSession({ jobId: job.id, repositoryId: repository.id, pullRequestNumber: 7, headSha, baseSha, presetId: "lunamaxxing", generation: 2 }, "new", "new-task");
    expect(database.sqlite.query<{ job_id: string | null }, [string]>("SELECT job_id FROM review_sessions WHERE id = ?").get("old")).toEqual({ job_id: null });
    expect(database.sqlite.query<{ job_id: string | null }, [string]>("SELECT job_id FROM review_sessions WHERE id = ?").get("new")).toEqual({ job_id: job.id });
  } finally { database.close(); }
});

test("dashboard cancellation and publication commit have one durable winner", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const repository = { id: "repo", provider: "github" as const, externalId: "acme/widget", owner: "acme", name: "widget", defaultBranch: "main", enabled: true, reviewConfigId: "c".repeat(64) };
    const headSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    repositories.upsertRepository(repository);
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, { baseSha, reviewConfigId: repository.reviewConfigId });
    const committed = repositories.claimNextReviewJob();
    if (!committed?.claimToken) throw new Error("expected a claimed review job");
    expect(repositories.commitDashboardPublication(committed.id, committed.claimToken)).toBeTrue();
    expect(repositories.cancelDashboardJob(committed.id, "cancelled_by_dashboard")).toEqual({ outcome: "terminal" });

    repositories.recordCiAndEnqueue(repository.id, 8, headSha, "PASSED", undefined, { baseSha, reviewConfigId: repository.reviewConfigId });
    const cancelled = repositories.claimNextReviewJob();
    if (!cancelled?.claimToken) throw new Error("expected a second claimed review job");
    expect(repositories.cancelDashboardJob(cancelled.id, "cancelled_by_dashboard")).toMatchObject({ outcome: "cancelled", jobId: cancelled.id });
    expect(repositories.commitDashboardPublication(cancelled.id, cancelled.claimToken)).toBeFalse();
  } finally { database.close(); }
});

test("a dashboard-cancelled exact-head job cannot be resurrected by a later enqueue", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const repository = { id: "repo", provider: "github" as const, externalId: "acme/widget", owner: "acme", name: "widget", defaultBranch: "main", enabled: true, reviewConfigId: "c".repeat(64) };
    const headSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    repositories.upsertRepository(repository);
    const first = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, { baseSha, reviewConfigId: repository.reviewConfigId });
    if (!first) throw new Error("expected a queued review job");
    expect(repositories.cancelDashboardJob(first.id, "cancelled_by_dashboard")).toMatchObject({ outcome: "cancelled", jobId: first.id });
    expect(repositories.enqueueReviewForPassedHead(repository.id, 7, headSha, { baseSha, reviewConfigId: repository.reviewConfigId }, undefined, true)).toMatchObject({ id: first.id, state: "CANCELLED" });
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally { database.close(); }
});
