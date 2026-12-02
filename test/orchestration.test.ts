import { expect, test } from "bun:test";

import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { makeDescriptionSnapshotKey } from "../src/storage/repository-types.js";
import { processCiObservation } from "../src/workers/ci-gate.js";
import { type PublicationDependencies, publishReview } from "../src/workers/publication.js";
import { runOneReview } from "../src/workers/scheduler.js";
import { seedRepositories } from "./fixtures/repositories.js";

const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const requestEpoch = "2026-08-25T00:00:00.000Z";
const description = createDescriptionObservationV1({ title: "Review", body: "Review body" });
const pr = { owner: "acme", repo: "widget", number: 7, headSha };
const publicationIdentity = (repositoryId: string) => ({
  snapshotKey: makeDescriptionSnapshotKey({
    repositoryId,
    pullRequestNumber: pr.number,
    headSha,
    baseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
  }),
  observedDescriptionDigest: description.observedDescriptionDigest,
  projectionDigest: description.projection.projectionDigest,
});

function sealedObservation(repositories: Repositories, status: "PENDING" | "PASSED", sourceUrl?: string) {
  repositories.upsertReviewRequest({
    requestAuthority: "assignment",
    repositoryId: "repo-1",
    pullRequestNumber: 7,
    headSha,
    source: "poll",
    requestedAt: requestEpoch,
    requestEpoch,
  });
  repositories.insertOrGetReviewDescriptionSnapshot({
    repositoryId: "repo-1",
    pullRequestNumber: 7,
    headSha,
    baseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    projection: description.projection,
  });
  return {
    repositoryId: "repo-1",
    pullRequestNumber: 7,
    headSha,
    status,
    reviewRequestAt: requestEpoch,
    ciFingerprint: sha256Hex(canonicalizeJson({ headSha: headSha.toLowerCase(), status, running: false })),
    baseSha,
    reviewConfigId: repositories.getRepository("repo-1")!.reviewConfigId!,
    policyDigest: repositories.getRepository("repo-1")!.policyDigest!,
    snapshotKey: makeDescriptionSnapshotKey({
      repositoryId: "repo-1",
      pullRequestNumber: 7,
      headSha,
      baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
    }),
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    intentProjection: description.projection,
    ...(sourceUrl === undefined ? {} : { sourceUrl }),
  };
}
test("an incomplete v2 identity fails closed before GitHub mutation", async () => {
  const repositoryCalls: string[] = [];
  const repositories = {
    reserveAction: () => {
      repositoryCalls.push("reserve");
      return true;
    },
    releaseActionReservation: () => repositoryCalls.push("release"),
    completeActionReservation: () => repositoryCalls.push("complete"),
    appendAudit: () => repositoryCalls.push("audit"),
  } as unknown as Repositories;
  const gateway: GhGateway = {
    verifyUser: async () => ({ id: "123", login: "owner" }),
    getPullRequest: async () => {
      throw new Error("must not read PR");
    },
    getPullRequestChecks: async () => {
      throw new Error("must not read checks");
    },
    run: async () => {
      throw new Error("must not publish");
    },
  };
  expect(
    await publishReview("CHANGES_REQUESTED", {
      repositories,
      repositoryId: "repo",
      gateway,
      isCurrent: async () => false,
      pr,
      baseSha,
      descriptionIdentity: publicationIdentity("repo"),
      body: "body",
    } as unknown as PublicationDependencies),
  ).toMatchObject({ kind: "stale", code: "publication_authority_mismatch" });
  expect(repositoryCalls).toEqual([]);
});
test("publication rejects a missing v2 target verifier before any currentness retry", async () => {
  const calls: string[] = [];
  const repositories = {
    reserveAction: () => {
      calls.push("reserve");
      return true;
    },
    releaseActionReservation: () => calls.push("release"),
    heartbeatActionReservation: () => calls.push("heartbeat"),
    completeActionReservation: () => calls.push("complete"),
    markActionAmbiguous: () => calls.push("ambiguous"),
  } as unknown as Repositories;
  const gateway: GhGateway = {
    verifyUser: async () => ({ id: "123", login: "owner" }),
    getPullRequest: async () => {
      throw new Error("must not read PR");
    },
    getPullRequestChecks: async () => {
      throw new Error("must not read checks");
    },
    run: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }),
  };
  let checks = 0;

  expect(
    await publishReview("APPROVED", {
      repositories,
      repositoryId: "repo",
      gateway,
      pr,
      baseSha,
      descriptionIdentity: publicationIdentity("repo"),
      body: "body\n<!-- parang:test:APPROVED -->",
      isCurrent: async () => ++checks === 1,
    } as unknown as PublicationDependencies),
  ).toMatchObject({ kind: "stale", code: "publication_authority_mismatch" });
  expect(calls).toEqual([]);
});
test("CI polling persists PENDING before scheduling exactly one PASSED current-head review", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    seedRepositories(repositories, [
      {
        id: "repo-1",
        provider: "github",
        externalId: "123",
        owner: "acme",
        name: "widget",
        defaultBranch: "main",
        enabled: true,
      },
    ]);

    expect(processCiObservation(repositories, sealedObservation(repositories, "PENDING")).job).toBeNull();
    expect(repositories.claimNextReviewJob()).toBeNull();
    const scheduled = processCiObservation(repositories, sealedObservation(repositories, "PASSED")).job;
    expect(scheduled).toMatchObject({ repositoryId: "repo-1", pullRequestNumber: 7, headSha, state: "QUEUED" });
    expect(processCiObservation(repositories, sealedObservation(repositories, "PASSED")).job?.id).toBe(scheduled?.id);
  } finally {
    database.close();
  }
});
test("an unposted owner-confirmation verdict fails its durable job for explicit retry", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    seedRepositories(repositories, [
      {
        id: "repo-1",
        provider: "github",
        externalId: "123",
        owner: "acme",
        name: "widget",
        defaultBranch: "main",
        enabled: true,
      },
    ]);
    const job = processCiObservation(repositories, sealedObservation(repositories, "PASSED")).job!;

    expect(
      await runOneReview(repositories, async () => ({
        verdict: "OWNER_CONFIRMATION_REQUIRED",
        detail: { reason: "stale_head" },
      })),
    ).toBeTrue();
    expect(
      database.sqlite
        .query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?")
        .get(job.id),
    ).toEqual({ state: "FAILED", error: "owner_confirmation_required" });
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});
test("untyped review failures are terminal because lane retry is tree-local", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    seedRepositories(repositories, [
      {
        id: "repo-1",
        provider: "github",
        externalId: "123",
        owner: "acme",
        name: "widget",
        defaultBranch: "main",
        enabled: true,
      },
    ]);
    const job = processCiObservation(repositories, sealedObservation(repositories, "PASSED")).job!;
    const failureMessage = `transient review failure\n${"x".repeat(2_000)}`;
    const fail = async () => {
      throw new Error(failureMessage);
    };

    await expect(runOneReview(repositories, fail)).rejects.toThrow("transient review failure");
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(job.id)
        ?.state,
    ).toBe("FAILED");
    expect(
      database.sqlite
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.runtime_failure'",
        )
        .get()?.count,
    ).toBe(1);
    expect(
      database.sqlite
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM outbox WHERE topic = 'review.failed'")
        .get()?.count,
    ).toBe(0);
    expect(await runOneReview(repositories, fail)).toBeFalse();
    expect(processCiObservation(repositories, sealedObservation(repositories, "PASSED")).job?.state).toBe("FAILED");
    expect(
      database.sqlite
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.runtime_failure'",
        )
        .get()?.count,
    ).toBe(1);
    expect(
      database.sqlite
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM outbox WHERE topic = 'review.failed'")
        .get()?.count,
    ).toBe(0);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});
test("a submitted GJC review completes the job without inventing a verdict", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    seedRepositories(repositories, [
      {
        id: "repo-1",
        provider: "github",
        externalId: "123",
        owner: "acme",
        name: "widget",
        defaultBranch: "main",
        enabled: true,
        requirePassedCi: false,
      },
    ]);
    const job = processCiObservation(repositories, sealedObservation(repositories, "PASSED")).job!;
    const completion = {
      kind: "review_submitted",
      code: "gjc_formal_review_submitted",
      detail: { phase: "agent", code: "gjc_formal_review_submitted" },
      retry: "none",
      phase: "agent",
    } as const;
    expect(
      await runOneReview(repositories, async () => ({
        detail: completion.detail,
        completion,
      })),
    ).toBeTrue();
    expect(
      database.sqlite
        .query<{ state: string; completion_code: string | null }, [string]>(
          "SELECT state, completion_code FROM review_jobs WHERE id = ?",
        )
        .get(job.id),
    ).toEqual({ state: "COMPLETED", completion_code: "gjc_formal_review_submitted" });
    expect(
      database.sqlite
        .query<{ state: string; verdict: string | null }, [string]>(
          "SELECT state, verdict FROM review_runs WHERE job_id = ?",
        )
        .get(job.id),
    ).toEqual({ state: "COMPLETED", verdict: null });
    for (const status of ["PENDING", "PASSED"] as const) {
      const next = processCiObservation(repositories, {
        ...sealedObservation(repositories, status),
        ciFingerprint: "f".repeat(64),
      }).job;
      expect(next?.state).toBe("COMPLETED");
      expect(repositories.claimNextReviewJob()).toBeNull();
    }
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});
test("aborted review generation becomes terminally cancelled without retry", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    seedRepositories(repositories, [
      {
        id: "repo-1",
        provider: "github",
        externalId: "123",
        owner: "acme",
        name: "widget",
        defaultBranch: "main",
        enabled: true,
      },
    ]);
    const job = processCiObservation(repositories, sealedObservation(repositories, "PASSED")).job!;
    await expect(
      runOneReview(repositories, async () => {
        throw new DOMException("cancelled", "AbortError");
      }),
    ).resolves.toBeTrue();
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(job.id)
        ?.state,
    ).toBe("CANCELLED");
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("only an exact-head formal review can settle queued work", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    seedRepositories(repositories, [
      {
        id: "repo-1",
        provider: "github",
        externalId: "123",
        owner: "acme",
        name: "widget",
        defaultBranch: "main",
        enabled: true,
        requirePassedCi: false,
      },
    ]);
    const job = processCiObservation(repositories, sealedObservation(repositories, "PASSED")).job!;
    for (const review of [
      { headSha: "f".repeat(40), reviewState: "APPROVED" as const },
      { headSha, reviewState: "COMMENTED" as const },
    ]) {
      repositories.recordCompletedReviewSnapshot({
        repositoryId: "repo-1",
        pullRequestNumber: 7,
        ...review,
        status: "RESOLVED",
        submittedAt: new Date().toISOString(),
      });
      expect(repositories.listOpenReviewRequests("repo-1")).toHaveLength(1);
      expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
        state: "QUEUED",
      });
    }
    repositories.clearReviewRequest("repo-1", 7, "verified removal", headSha);
    // A cleared request projection is visibility-only: already admitted work
    // stays claimable until positive lifecycle evidence cancels it.
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: job.id, state: "RUNNING" });
  } finally {
    database.close();
  }
});
test("CI observations retain the exact-head source artifact before scheduling", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    seedRepositories(repositories, [
      {
        id: "repo-1",
        provider: "github",
        externalId: "123",
        owner: "acme",
        name: "widget",
        defaultBranch: "main",
        enabled: true,
      },
    ]);
    const sourceUrl = "https://ci.example.test/runs/42";
    processCiObservation(repositories, sealedObservation(repositories, "PASSED", sourceUrl)).job;

    expect(
      database.sqlite
        .query<{ head_sha: string; source_url: string | null }, [string, number]>(
          "SELECT head_sha, source_url FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ?",
        )
        .get("repo-1", 7),
    ).toEqual({ head_sha: headSha, source_url: sourceUrl });
  } finally {
    database.close();
  }
});
