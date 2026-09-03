import { expect, test } from "bun:test";
import { provisionSeededRepositories } from "../src/cli/daemon/run.js";
import { type DaemonRuntime, seedRepositoryPolicies, startDaemonLifecycle } from "../src/cli/main.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { RepositoryIdentityConflictError } from "../src/storage/repository-lifecycle.js";
import {
  makeDescriptionSnapshotKey,
  type PublicationIntentV2Identity,
  type PublicationReconciliationWorkItem,
  publicationMarkerV2,
} from "../src/storage/repository-types.js";
import { reconcileExpiredLeases, reconcileStartup } from "../src/workers/reconciler.js";

const repository = {
  id: "repo-1",
  provider: "github" as const,
  externalId: "123",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
};
const head = "a".repeat(40);
const reviewIdentity = {
  baseSha: "b".repeat(40),
  reviewConfigId: "c".repeat(64),
  observedDescriptionDigest: "d".repeat(64),
  projectionDigest: "e".repeat(64),
};
const descriptionIdentity = {
  snapshotKey: makeDescriptionSnapshotKey({
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha: head,
    baseSha: reviewIdentity.baseSha,
    observedDescriptionDigest: reviewIdentity.observedDescriptionDigest,
  }),
  observedDescriptionDigest: reviewIdentity.observedDescriptionDigest,
  projectionDigest: reviewIdentity.projectionDigest,
};
const at = "2026-01-01T00:00:00.000Z";

test("startup recovers active leases while periodic recovery only reclaims expired and NULL legacy rows", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const job = repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED", undefined, reviewIdentity)!;
    repositories.claimNextReviewJob();
    const outbox = repositories.enqueueOutbox("review.completed", { id: 1 });
    repositories.claimNextOutboxMessage();
    expect(reconcileStartup({ repositories, at })).toEqual({
      recoveredReviewJobs: 1,
      recoveredOutboxMessages: 1,
      recoveredWebhookDeliveries: 0,
      ambiguousActions: 0,
      reapedLaneAllocations: 0,
      cancelledReviewSessions: 0,
    });
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(job.id)
        ?.state,
    ).toBe("QUEUED");
    expect(
      database.sqlite
        .query<{ state: string; outcome_code: string | null }, [string]>(
          "SELECT state, outcome_code FROM review_runs WHERE job_id = ? ORDER BY attempt DESC LIMIT 1",
        )
        .get(job.id),
    ).toEqual({ state: "FAILED", outcome_code: "process_restarted" });
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM outbox WHERE id = ?").get(outbox)?.state,
    ).toBe("PENDING");

    const activeJob = repositories.claimNextReviewJob(1)!;
    repositories.claimNextOutboxMessage(1)!;
    expect(reconcileExpiredLeases({ repositories, at })).toEqual({
      recoveredReviewJobs: 0,
      recoveredOutboxMessages: 0,
      recoveredWebhookDeliveries: 0,
      ambiguousActions: 0,
      reapedLaneAllocations: 0,
      cancelledReviewSessions: 0,
    });
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(reconcileExpiredLeases({ repositories, at: "2999-01-01T00:00:00.000Z" })).toEqual({
      recoveredReviewJobs: 1,
      recoveredOutboxMessages: 1,
      recoveredWebhookDeliveries: 0,
      ambiguousActions: 0,
      reapedLaneAllocations: 0,
      cancelledReviewSessions: 0,
    });
    expect(repositories.heartbeatReviewJob(activeJob.id, activeJob.claimToken!)).toBe("revoked");
    expect(() => repositories.completeReviewJob(activeJob.id, activeJob.claimToken!, "APPROVED", {})).toThrow();
    expect(repositories.claimNextReviewJob()?.id).toBe(activeJob.id);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});
test("fresh enabled TOML repositories default to polling without webhook provisioning", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const config = { providers: {}, repositories: [{ ...repository, enabled: true }] };
    repositories.seedRepository(repository);
    const provisioned: string[] = [];

    await provisionSeededRepositories(config, repositories, {
      add: async (candidate) => {
        provisioned.push(candidate.id);
      },
      remove: () => false,
      list: () => [],
      status: () => ({}),
    });

    expect(provisioned).toEqual([]);
  } finally {
    database.close();
  }
});

test("rate-limited startup opt-in webhook provisioning does not stop the daemon", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const config = { providers: {}, repositories: [{ ...repository, enabled: true, useWebhook: true }] };
    repositories.seedRepository({ ...repository, useWebhook: true });
    await expect(
      provisionSeededRepositories(config, repositories, {
        add: async () => {
          throw new Error("GitHub API rate limit exceeded");
        },
        setUseWebhook: async () => {
          throw new Error("GitHub API rate limit exceeded");
        },
        remove: () => false,
        list: () => [],
        status: () => ({}),
      }),
    ).resolves.toBeUndefined();
  } finally {
    database.close();
  }
});
test("startup repository seeding surfaces conflicting local repository identities", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);

    expect(() =>
      seedRepositoryPolicies(
        {
          providers: {},
          repositories: [{ ...repository, id: "repo-2", enabled: true }],
        },
        repositories,
      ),
    ).toThrow(RepositoryIdentityConflictError);
    expect(repositories.listRepositories()).toMatchObject([repository]);
  } finally {
    database.close();
  }
});
test("lifecycle revokes a recovered review when its active exact head becomes PENDING", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED", undefined, reviewIdentity);
    repositories.claimNextReviewJob();
    let executeStarted = false;
    let releaseExecution!: () => void;
    const executionHeld = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });
    const runtime: DaemonRuntime = {
      refreshCi: async () => ({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: head,
        status: "PENDING",
        running: true,
      }),
      executeReview: async () => {
        executeStarted = true;
        await executionHeld;
        return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail: {} };
      },
      reconciliationIntervalMs: 5,
      reviewPollIntervalMs: 1_000,
    };

    const stop = startDaemonLifecycle(repositories, runtime);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(executeStarted).toBeFalse();
    expect(database.sqlite.query<{ state: string }, []>("SELECT state FROM review_jobs").get()?.state).toBe(
      "CANCELLED",
    );
    releaseExecution();
    await stop();
  } finally {
    database.close();
  }
});
test("CI polling refreshes pending heads and active PASSED heads without duplicating jobs", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    repositories.recordCiAndEnqueue(repository.id, 7, head, "PENDING");

    expect(repositories.listPendingCiObservations()).toEqual([
      { repositoryId: repository.id, pullRequestNumber: 7, headSha: head },
    ]);

    const first = repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED", undefined, reviewIdentity);
    expect(first).not.toBeNull();
    const completed = repositories.claimNextReviewJob();
    if (!completed?.claimToken) throw new Error("review job was not claimed");
    repositories.completeReviewJob(completed.id, completed.claimToken, "APPROVED", {});
    expect(repositories.listPendingCiObservations()).toEqual([
      { repositoryId: repository.id, pullRequestNumber: 7, headSha: head },
    ]);

    repositories.recordCiAndEnqueue(repository.id, 7, head, "PENDING");
    expect(repositories.claimNextReviewJob()).toBeNull();
    const rerun = repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED", undefined, reviewIdentity);
    expect(rerun?.id).toBe(first?.id);
    const pendingRerun = repositories.claimNextReviewJob();
    expect(pendingRerun?.id).toBe(first?.id);
    if (!pendingRerun?.claimToken) throw new Error("non-publication completion was not requeued");
    repositories.cancelReviewJob(pendingRerun.id, pendingRerun.claimToken, "request_not_active");
    expect(repositories.claimNextReviewJob()).toBeNull();
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: head,
      source: "poll",
      requestedAt: "2999-01-01T00:00:00.000Z",
    });
    repositories.recordCiAndEnqueue(repository.id, 7, head, "FAILED");
    const failedRerun = repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED", undefined, reviewIdentity);
    expect(failedRerun?.id).toBe(first?.id);
    expect(repositories.claimNextReviewJob()?.id).toBe(first?.id);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("CI polling prioritizes active review requests over orphaned historical heads", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    repositories.recordCiSnapshot(repository.id, 1, "1".repeat(40), "PENDING");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 2,
      headSha: "2".repeat(40),
      source: "poll",
      requestedAt: "2026-09-02T00:00:00.000Z",
    });
    repositories.recordCiSnapshot(repository.id, 2, "2".repeat(40), "PENDING");

    expect(repositories.listPendingCiObservations(1)).toEqual([
      {
        repositoryId: repository.id,
        pullRequestNumber: 2,
        headSha: "2".repeat(40),
        reviewRequestAt: "2026-09-02T00:00:00.000Z",
      },
    ]);
  } finally {
    database.close();
  }
});
test("ambiguous CI publication proven absent remains durably distinct across PASSED replay", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const identity: PublicationIntentV2Identity = {
      channel: "ci_failure",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: head,
      baseSha: reviewIdentity.baseSha,
      verdict: "CHANGES_REQUESTED",
      evidenceEpoch: "1".repeat(64),
      reviewConfigId: reviewIdentity.reviewConfigId,
      policyDigest: "2".repeat(64),
      observedDescriptionDigest: reviewIdentity.observedDescriptionDigest,
      projectionDigest: reviewIdentity.projectionDigest,
      descriptionSnapshotKey: descriptionIdentity.snapshotKey,
    };
    const body = `CI failure\n${publicationMarkerV2(identity)}`;
    const action = repositories.materializePublicationIntentV2({ ...identity, body });
    database.sqlite
      .query("UPDATE review_publication_intents SET state = 'ACTIVE' WHERE id = ? AND identity_digest = ?")
      .run(action.intentId, action.identityDigest);
    database.sqlite
      .query(
        "UPDATE action_reservations SET state = 'AMBIGUOUS', publication_target = 'pr_comment', post_fenced_at = ?, updated_at = ? WHERE id = ? AND publication_intent_id = ? AND identity_digest = ?",
      )
      .run(at, at, action.actionId, action.intentId, action.identityDigest);
    const work = repositories.claimPublicationReconciliationWork(1)[0];
    if (!work) throw new Error("expected reconciliation work");

    expect(repositories.applyPublicationReconciliationObservation({ ...work, observation: "NOT_OBSERVED" })).toBe(
      "inconclusive",
    );
    database.sqlite
      .query("UPDATE action_reservations SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
      .run(work.actionId);
    const confirmedAbsence = repositories.claimPublicationReconciliationWork(1)[0];
    if (!confirmedAbsence) throw new Error("expected repeated reconciliation work");
    expect(
      repositories.applyPublicationReconciliationObservation({ ...confirmedAbsence, observation: "NOT_OBSERVED" }),
    ).toBe("absent");
    expect(repositories.reservePublicationIntentV2(action.intentId, action.actionId)).toBeNull();
    expect(reconcileStartup({ repositories, at })).toEqual({
      recoveredReviewJobs: 0,
      recoveredOutboxMessages: 0,
      recoveredWebhookDeliveries: 0,
      ambiguousActions: 0,
      reapedLaneAllocations: 0,
      cancelledReviewSessions: 0,
    });
    expect(
      database.sqlite
        .query<{ state: string }, [string]>("SELECT state FROM action_reservations WHERE id = ?")
        .get(action.actionId),
    ).toEqual({ state: "ABSENT" });
  } finally {
    database.close();
  }
});
test("completed review detail retains the publication body for reconciliation", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED", undefined, reviewIdentity);
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken) throw new Error("review job was not claimed");
    repositories.completeReviewJob(job.id, job.claimToken, "APPROVED", { publicationBody: "durable review" });

    expect(repositories.getCompletedReviewDetail(repository.id, 7, head)).toEqual({
      publicationBody: "durable review",
    });
  } finally {
    database.close();
  }
});
test("lifecycle routes the exact target-bound v2 work item to its reconciler", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const identity: PublicationIntentV2Identity = {
      channel: "ci_failure",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: head,
      baseSha: reviewIdentity.baseSha,
      verdict: "APPROVED",
      evidenceEpoch: "3".repeat(64),
      reviewConfigId: reviewIdentity.reviewConfigId,
      policyDigest: "4".repeat(64),
      observedDescriptionDigest: reviewIdentity.observedDescriptionDigest,
      projectionDigest: reviewIdentity.projectionDigest,
      descriptionSnapshotKey: descriptionIdentity.snapshotKey,
    };
    const body = `review\n${publicationMarkerV2(identity)}`;
    const action = repositories.materializePublicationIntentV2({ ...identity, body });
    database.sqlite
      .query("UPDATE review_publication_intents SET state = 'ACTIVE' WHERE id = ? AND identity_digest = ?")
      .run(action.intentId, action.identityDigest);
    database.sqlite
      .query(
        "UPDATE action_reservations SET state = 'AMBIGUOUS', publication_target = 'formal_review', post_fenced_at = ?, updated_at = ? WHERE id = ? AND publication_intent_id = ? AND identity_digest = ?",
      )
      .run(at, at, action.actionId, action.intentId, action.identityDigest);
    const reconciled: PublicationReconciliationWorkItem[] = [];
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => ({ repositoryId: repository.id, pullRequestNumber: 7, headSha: head, status: "PENDING" }),
      executeReview: async () => ({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: {} }),
      reconcilePublication: async (work) => {
        reconciled.push(work);
      },
      reconciliationIntervalMs: 1_000,
      reviewPollIntervalMs: 1_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await stop();

    expect(reconciled).toHaveLength(1);
    expect(reconciled[0]).toMatchObject({
      ...action,
      publicationTarget: "formal_review",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: head,
    });
  } finally {
    database.close();
  }
});

test("documented daemon environment includes the repository lifecycle webhook URL", async () => {
  const environment = await Bun.file("systemd/parang.env.example").text();
  const service = await Bun.file("systemd/parang.service").text();
  const packageManifest = (await Bun.file("package.json").json()) as {
    readonly dependencies?: Readonly<Record<string, string>>;
  };
  expect(environment).toContain("PARANG_DATABASE_PATH=");
  expect(environment).toContain("PARANG_GITHUB_WEBHOOK_URL=");
  expect(environment).toContain("PARANG_GITHUB_WEBHOOK_SECRET=");
  expect(environment).toContain("PARANG_GITHUB_USER_TOKEN=");
  expect(environment).toContain("OAuth");
  expect(environment).toContain("API keys");
  expect(environment).toContain("service-owned GJC registry");
  expect(environment).toContain("dedicated service account");
  expect(environment).not.toMatch(/(?:PI_|OPENAI_API_KEY|ANTHROPIC_API_KEY|GOOGLE_API_KEY)/);
  expect(service).toContain("dedicated service account's 0700 state");
  expect(service).toContain("Environment=GJC_CODING_AGENT_DIR=/var/lib/parang/gjc-agent");
  expect(service).toContain("ExecStartPre=/usr/bin/install -d -m 0700 -o parang -g parang /var/lib/parang/gjc-agent");
  expect(service).toContain("createGjcHostModelTransport");
  expect(service).toContain("config.gjc.preset");
  expect(service).not.toContain("openai-codex");
  expect(service).not.toMatch(/(?:PI_|OPENAI_API_KEY|ANTHROPIC_API_KEY|GOOGLE_API_KEY)/);
  expect(packageManifest.dependencies?.["@gajae-code/utils"]).toBe("0.14.0");
  const documentedNames = [...environment.matchAll(/^(?:#\s*)?(PARANG_[A-Z0-9_]+)=/gm)].map((match) => match[1] ?? "");
  expect(documentedNames).toEqual([
    "PARANG_DATABASE_PATH",
    "PARANG_WORKSPACE_ROOT",
    "PARANG_CLEANUP_MAX_AGE_MS",
    "PARANG_BWRAP_PATH",
    "PARANG_GJC_TREE_WORKER",
    "PARANG_GJC_AGENT_DIR",
    "PARANG_GITHUB_WEBHOOK_URL",
    "PARANG_GITHUB_WEBHOOK_SECRET",
    "PARANG_GITHUB_USER_TOKEN",
    "PARANG_POLL_INTERVAL_MS",
    "PARANG_DISCORD_PUBLIC_KEY",
    "PARANG_SLACK_SIGNING_SECRET",
    "PARANG_SLACK_BOT_TOKEN",
    "PARANG_DASHBOARD_USER",
    "PARANG_DASHBOARD_PASSWORD",
    "PARANG_DASHBOARD_TRUST_TAILNET",
  ]);
});

test("systemd readiness preflights the selected profile and provider dynamically", async () => {
  const service = await Bun.file("systemd/parang.service").text();
  expect(service).toContain("createGjcHostModelTransport(config.gjc.preset");
  expect(service).not.toContain("getOAuthAccess('openai-codex'");
  expect(service).not.toContain("getApiKey('openai-codex'");
});

test("systemd permits bwrap's unshare-all namespace setup without relaxing other hardening", async () => {
  const service = await Bun.file("systemd/parang.service").text();
  expect(service).not.toContain("RestrictNamespaces=yes");
  expect(service).not.toMatch(/^PrivateTmp=(?:yes|true)$/m);
  expect(service).not.toMatch(/^PrivateDevices=(?:yes|true)$/m);
  expect(service).not.toMatch(/^Protect(?:System|Home|Proc|ControlGroups|Kernel|Clock|Hostname)=/m);
  expect(service).not.toMatch(/^ReadWritePaths=/m);
  expect(service).toContain("NoNewPrivileges=yes");
  expect(service).toContain("SystemCallFilter=@system-service");
  expect(service).toContain("SystemCallFilter=clone clone3 unshare mount umount2");
});
