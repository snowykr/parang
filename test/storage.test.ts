import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ParangDatabase } from "../src/storage/database.js";
import { DeliverySecurityError, Repositories } from "../src/storage/repositories.js";
import { RepositoryIdentityConflictError } from "../src/storage/repository-lifecycle.js";

const repository = { id: "repo-1", provider: "github" as const, externalId: "123", owner: "acme", name: "widget", defaultBranch: "main" };

test("CI schedules only a passed current head and delivery recording is idempotent", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    expect(repositories.recordWebhookDelivery("github", "delivery-1", "digest-a")).toBe(true);
    const deliveryClaim = repositories.claimWebhookDelivery("github", "delivery-1", "digest-a");
    expect(deliveryClaim).not.toBeNull();
    if (deliveryClaim === null) throw new Error("delivery claim was not acquired");
    repositories.markWebhookProcessed("delivery-1", deliveryClaim);
    expect(repositories.recordWebhookDelivery("github", "delivery-1", "digest-a")).toBe(false);
    expect(() => repositories.recordWebhookDelivery("github", "delivery-1", "digest-b")).toThrow(DeliverySecurityError);

    expect(repositories.recordWebhookDelivery("github", "delivery-unprocessed", "digest-retry")).toBe(true);
    const initialRetryClaim = repositories.claimWebhookDelivery("github", "delivery-unprocessed", "digest-retry");
    expect(initialRetryClaim).not.toBeNull();
    if (initialRetryClaim === null) throw new Error("delivery retry claim was not acquired");
    expect(() => repositories.releaseWebhookDeliveryClaim("delivery-unprocessed", "stale-token")).toThrow();
    repositories.releaseWebhookDeliveryClaim("delivery-unprocessed", initialRetryClaim);
    const retryClaim = repositories.claimWebhookDelivery("github", "delivery-unprocessed", "digest-retry");
    expect(retryClaim).not.toBeNull();
    if (retryClaim === null) throw new Error("delivery retry claim was not reacquired");
    repositories.markWebhookProcessed("delivery-unprocessed", retryClaim);
    expect(repositories.claimWebhookDelivery("github", "delivery-unprocessed", "digest-retry")).toBeNull();

    expect(repositories.recordCiAndEnqueue(repository.id, 7, "old-head", "FAILED")).toBeNull();
    database.sqlite.query("UPDATE ci_snapshots SET observed_at = ? WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ?")
      .run("2000-01-01T00:00:00.000Z", repository.id, 7, "old-head");
    const job = repositories.recordCiAndEnqueue(repository.id, 7, "current-head", "PASSED");
    expect(job?.state).toBe("QUEUED");
    expect(repositories.recordCiAndEnqueue(repository.id, 7, "current-head", "PASSED")?.id).toBe(job?.id);
    repositories.recordCiSnapshot(repository.id, 7, "new-head", "PENDING");
    database.sqlite.query("UPDATE ci_snapshots SET observed_at = ? WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ?")
      .run("2099-01-01T00:00:00.000Z", repository.id, 7, "new-head");
    expect(repositories.enqueueReviewForPassedHead(repository.id, 7, "current-head")).toBeNull();
  } finally {
    database.close();
  }
});
test("repository identity conflicts preserve the original row and its foreign-key work", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    repositories.recordCiSnapshot(repository.id, 7, "a".repeat(40), "PENDING");

    expect(() => repositories.upsertRepository({ ...repository, id: "repo-2", owner: "other" })).toThrow(RepositoryIdentityConflictError);
    expect(repositories.listRepositories()).toMatchObject([repository]);
    expect(repositories.listPendingCiObservations()).toEqual([
      { repositoryId: repository.id, pullRequestNumber: 7, headSha: "a".repeat(40) },
    ]);
  } finally {
    database.close();
  }
});

test("repository seed conflicts fail while same-id seeds remain idempotent and preserve tombstones", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.seedRepository(repository);
    repositories.seedRepository({ ...repository, owner: "changed" });
    expect(repositories.listRepositories()).toMatchObject([repository]);
    repositories.upsertRepository({ ...repository, owner: "updated" });
    expect(repositories.listRepositories()).toMatchObject([{ ...repository, owner: "updated" }]);
    repositories.seedRepository({ ...repository, owner: "changed" });
    expect(repositories.listRepositories()).toMatchObject([{ ...repository, owner: "updated" }]);

    expect(() => repositories.seedRepository({ ...repository, id: "repo-2" })).toThrow(RepositoryIdentityConflictError);
    repositories.removeRepository(repository.id);
    repositories.seedRepository(repository);
    expect(repositories.listEnabledRepositories()).toEqual([]);
  } finally {
    database.close();
  }
});

test("policy reconciliation cancels legacy or invalid-base queued work without making it claimable", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const oldPolicy = "a".repeat(64);
    const currentPolicy = "b".repeat(64);
    repositories.upsertRepository({ ...repository, reviewConfigId: oldPolicy });
    const queued = repositories.recordCiAndEnqueue(repository.id, 7, "c".repeat(40), "PASSED", undefined, { baseSha: "", reviewConfigId: "legacy" });
    expect(queued).toMatchObject({ state: "QUEUED", reviewConfigId: "legacy" });

    expect(repositories.reconcileRepositoryPolicy(repository.id, currentPolicy)).toBeTrue();
    expect(database.sqlite.query<{ state: string; error: string }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?").get(queued!.id)).toEqual({
      state: "CANCELLED",
      error: "Superseded by a newer review identity",
    });
    expect(repositories.claimNextReviewJob()).toBeNull();
    const malformed = repositories.recordCiAndEnqueue(repository.id, 8, "d".repeat(40), "PASSED", undefined, { baseSha: "not-a-commit-sha", reviewConfigId: oldPolicy });
    expect(malformed).toMatchObject({ state: "QUEUED", baseSha: "not-a-commit-sha" });
    expect(repositories.reconcileRepositoryPolicy(repository.id, "c".repeat(64))).toBeTrue();
    expect(database.sqlite.query<{ state: string; error: string }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?").get(malformed!.id)).toEqual({
      state: "CANCELLED",
      error: "Superseded by a newer review identity",
    });
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("claiming never executes queued work whose policy no longer matches the repository", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const oldPolicy = "a".repeat(64);
    const currentPolicy = "b".repeat(64);
    repositories.upsertRepository({ ...repository, reviewConfigId: oldPolicy });
    repositories.recordCiAndEnqueue(repository.id, 7, "d".repeat(40), "PASSED", undefined, { baseSha: "", reviewConfigId: oldPolicy });
    database.sqlite.query("UPDATE repositories SET review_config_id = ? WHERE id = ?").run(currentPolicy, repository.id);

    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE repository_id = ?").get(repository.id)).toEqual({ state: "QUEUED" });
  } finally {
    database.close();
  }
});

test("outbox delivery can be claimed and sent only once", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const id = repositories.enqueueOutbox("review.completed", { review: 1 });
    const message = repositories.claimNextOutboxMessage();
    expect(message?.id).toBe(id);
    expect(message?.claimToken).toEqual(expect.any(String));
    if (!message) throw new Error("outbox message was not claimed");
    expect(() => repositories.markOutboxSent(id, "stale-token")).toThrow();
    repositories.markOutboxSent(id, message.claimToken);
    expect(repositories.claimNextOutboxMessage()).toBeNull();
  } finally {
    database.close();
  }
});
test("SQLite repository add and remove persist across new process-style database instances", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-storage-"));
  const path = join(root, "parang.sqlite");
  try {
    const first = new ParangDatabase(path);
    new Repositories(first).upsertRepository(repository);
    first.close();

    const second = new ParangDatabase(path);
    const reloaded = new Repositories(second);
    expect(reloaded.listRepositories()).toMatchObject([repository]);
    expect(reloaded.removeRepository(repository.id)).toBeTrue();
    second.close();

    const third = new ParangDatabase(path);
    expect(new Repositories(third).listEnabledRepositories()).toEqual([]);
    third.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
