import { expect, test } from "bun:test";
import { provisionSeededRepositories } from "../src/cli/daemon/run.js";
import { type DaemonRuntime, seedRepositoryPolicies, startDaemonLifecycle } from "../src/cli/main.js";
import { createProductionRepositoryCliApi } from "../src/cli/repository-api.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { GhRateLimitedError, RateLimitGate } from "../src/github-user/rate-limit.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { RepositoryIdentityConflictError } from "../src/storage/repository-lifecycle.js";
import {
  makeDescriptionSnapshotKey,
  type PublicationIntentV2Identity,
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
  githubHost: "github.com",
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

test("recovery terminalizes interrupted reviews while preserving healthy sibling leases", () => {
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
    ).toBe("FAILED");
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

    expect(repositories.claimNextReviewJob()).toBeNull();
    repositories.recordCiAndEnqueue(repository.id, 8, head, "PASSED", undefined, reviewIdentity);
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
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(
      database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(activeJob.id),
    ).toMatchObject({ state: "FAILED", completion_code: "runtime_recovery" });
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
    let attempted = 0;
    const gateway = {
      createPullRequestWebhook: async () => {
        attempted += 1;
        throw new GhRateLimitedError("rest_primary");
      },
    } as unknown as GhGateway;
    const lifecycle = createProductionRepositoryCliApi({
      config,
      repositories,
      gateway,
      webhookUrl: "https://parang.example/webhook",
      webhookSecret: "fixture-secret",
    });
    const rateLimit = new RateLimitGate();
    await expect(provisionSeededRepositories(config, repositories, lifecycle, rateLimit)).resolves.toBeUndefined();
    expect(attempted).toBe(1);
    expect(rateLimit.isBlocked()).toBeTrue();
    expect(repositories.listRepositories()[0]).toMatchObject({
      useWebhook: true,
      webhookState: "enable_retry",
      webhookAttempts: 1,
    });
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

test("a reconciliation cycle never reauthors an intent captured before an earlier repository awaited GitHub", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const first = { ...repository, id: "a", externalId: "acme/alpha", name: "alpha", enabled: true, useWebhook: true };
    const second = { ...repository, id: "b", externalId: "acme/beta", name: "beta", enabled: true, useWebhook: true };
    repositories.upsertRepository({ ...first, webhookId: 72, webhookState: "enabled" });
    repositories.upsertRepository({ ...second, webhookId: 73, webhookState: "enabling" });
    let started!: () => void;
    let release!: () => void;
    const began = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const created: string[] = [];
    const removed: number[] = [];
    const gateway = {
      createPullRequestWebhook: async (candidate: { id: string }) => {
        created.push(candidate.id);
        if (candidate.id === "a") {
          started();
          await gate;
        }
        return {
          id: candidate.id === "a" ? 72 : 73,
          active: true,
          url: "https://parang.example/webhook",
          events: ["pull_request"],
        };
      },
      removePullRequestWebhooks: async (_candidate: unknown, id: number) => {
        removed.push(id);
      },
    } as unknown as GhGateway;
    const config = { providers: {}, repositories: [first, second] };
    const lifecycle = createProductionRepositoryCliApi({
      config,
      repositories,
      gateway,
      webhookUrl: "https://parang.example/webhook",
      webhookSecret: "fixture-secret",
    });
    const reconciling = provisionSeededRepositories(config, repositories, lifecycle);
    await began;
    await lifecycle.update!("b", { useWebhook: false });
    release();
    await reconciling;
    expect(repositories.listRepositories().find((candidate) => candidate.id === "b")).toMatchObject({
      useWebhook: false,
      webhookState: "disabled",
    });
    expect(created).toEqual(["a"]);
    expect(removed).toEqual([73]);
  } finally {
    database.close();
  }
});
test("lifecycle keeps a recovered review claimed when its exact head becomes PENDING", async () => {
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
    // The claim admitted the head's CI; a later PENDING observation leaves it alone.
    expect(executeStarted).toBeFalse();
    expect(database.sqlite.query<{ state: string }, []>("SELECT state FROM review_jobs").get()?.state).toBe("RUNNING");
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

test("CI polling does not starve an admitted withdrawn head behind orphaned snapshots", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    for (const number of [1, 2, 3, 4]) repositories.recordCiSnapshot(repository.id, number, head, "PENDING");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: head,
      source: "poll",
    });
    const job = repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED", undefined, reviewIdentity);
    repositories.clearReviewRequest(repository.id, 7, "withdrawn", head);
    expect(job?.state).toBe("QUEUED");
    expect(repositories.listPendingCiObservations(4, true)).toEqual([
      { repositoryId: repository.id, pullRequestNumber: 7, headSha: head },
    ]);
    expect(repositories.claimNextReviewJob()?.id).toBe(job?.id);
    // A later failure is recorded; the claimed review keeps running.
    repositories.recordCiAndEnqueue(repository.id, 7, head, "FAILED");
    expect(repositories.getActiveReviewJobForHead(repository.id, 7, head)).toMatchObject({
      id: job?.id,
      state: "RUNNING",
    });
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
    const action = repositories.materializePublicationIntentV2({
      ...identity,
      body,
      publisherUserId: "12345",
      publisherLogin: "parang-reviewer",
      publisherHost: "github.com",
    });
    expect(() =>
      database.sqlite
        .query("UPDATE review_publication_intents SET publisher_login = 'replacement' WHERE id = ?")
        .run(action.intentId),
    ).toThrow("publication publisher identity is immutable");
    expect(() =>
      database.sqlite
        .query("UPDATE review_publication_intents SET publisher_host = 'ghe.example' WHERE id = ?")
        .run(action.intentId),
    ).toThrow("publication publisher identity is immutable");
    database.sqlite
      .query("UPDATE review_publication_intents SET state = 'ACTIVE' WHERE id = ? AND identity_digest = ?")
      .run(action.intentId, action.identityDigest);
    database.sqlite.query("UPDATE action_reservations SET state = 'RESERVED' WHERE id = ?").run(action.actionId);
    database.sqlite
      .query(
        "UPDATE action_reservations SET state = 'POST_FENCED', publication_target = 'pr_comment', publication_protocol = 'github_review_v1', post_fenced_at = ?, updated_at = ? WHERE id = ? AND publication_intent_id = ? AND identity_digest = ?",
      )
      .run(at, at, action.actionId, action.intentId, action.identityDigest);
    expect(repositories.markPublicationPostAmbiguousV2(action.intentId, action.actionId, "pr_comment")).toBeTrue();
    const work = repositories.claimPublicationReconciliationWork(1)[0];
    if (!work) throw new Error("expected reconciliation work");
    expect(work).toMatchObject({ publisherLogin: "parang-reviewer", publisherHost: "github.com" });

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
test("documented daemon environment includes the repository lifecycle webhook URL", async () => {
  const environment = await Bun.file("systemd/parang.env.example").text();
  const service = await Bun.file("systemd/parang.service").text();
  const worker = await Bun.file("systemd/parang-review-worker.service").text();
  const packageManifest = (await Bun.file("package.json").json()) as {
    readonly dependencies?: Readonly<Record<string, string>>;
  };
  expect(environment).toContain("PARANG_DATABASE_PATH=");
  expect(environment).toContain("PARANG_GITHUB_WEBHOOK_URL=");
  expect(environment).toContain("PARANG_GITHUB_WEBHOOK_SECRET=");
  expect(environment).toContain("PARANG_GITHUB_USER_TOKEN=");
  expect(environment).not.toContain("PARANG_GJC_CLI=");
  expect(environment).toContain("constrained SDK");
  expect(environment).not.toMatch(/(?:PI_|OPENAI_API_KEY|ANTHROPIC_API_KEY|GOOGLE_API_KEY)/);
  expect(service).not.toContain("GJC_CODING_AGENT_DIR");
  expect(worker).toContain("Environment=GJC_CODING_AGENT_DIR=/var/lib/parang/gjc-agent");
  expect(worker).toContain("ExecStartPre=/usr/bin/install -d -m 0700 -o parang -g parang /var/lib/parang/gjc-agent");
  expect(service).not.toContain("createGjcHostModelTransport");
  expect(service).not.toContain("bwrap");
  expect(service).not.toMatch(/(?:PI_|OPENAI_API_KEY|ANTHROPIC_API_KEY|GOOGLE_API_KEY)/);
  for (const name of ["agent-core", "ai", "coding-agent", "utils"])
    expect(packageManifest.dependencies?.[`@gajae-code/${name}`]).toBe("0.20.0");
  const documentedNames = [...environment.matchAll(/^(?:#\s*)?(PARANG_[A-Z0-9_]+)=/gm)].map((match) => match[1] ?? "");
  expect(documentedNames).toEqual([
    "PARANG_DATABASE_PATH",
    "PARANG_WORKSPACE_ROOT",
    "PARANG_CLEANUP_MAX_AGE_MS",
    "PARANG_GJC_AGENT_DIR",
    "PARANG_WORKER_METRICS_PORT",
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
    "PARANG_CONTROL_TOKEN",
    "PARANG_CONTROL_URL",
    "PARANG_TLS_CERT_FILE",
    "PARANG_TLS_KEY_FILE",
    "PARANG_CONTROL_CA_FILE",
  ]);
  expect(environment).toContain("PARANG_CONTROL_URL=https://localhost:8787");
  expect(environment).toContain("CLI transport requires authenticated HTTPS, including loopback");
  expect(environment).toContain("Certificate chain and hostname verification are mandatory");
  expect(environment).toContain("Dashboard credentials and trusted-tailnet mode never authorize this API");
});

test("systemd separates control from review-worker startup", async () => {
  const service = await Bun.file("systemd/parang.service").text();
  const worker = await Bun.file("systemd/parang-review-worker.service").text();
  expect(service).not.toContain("createGjcHostModelTransport");
  expect(service.match(/^ExecStartPre=/gm)).toBeNull();
  expect(worker.match(/^ExecStartPre=/gm)).toHaveLength(1);
  expect(service).toContain("src/cli/bin.ts daemon");
  expect(worker).toContain("src/cli/bin.ts review-worker");
});

test("systemd keeps process hardening for the review worker", async () => {
  const worker = await Bun.file("systemd/parang-review-worker.service").text();
  expect(worker).not.toContain("RestrictNamespaces=yes");
  expect(worker).not.toMatch(/^PrivateTmp=(?:yes|true)$/m);
  expect(worker).not.toMatch(/^PrivateDevices=(?:yes|true)$/m);
  expect(worker).not.toMatch(/^Protect(?:System|Home|Proc|ControlGroups|Kernel|Clock|Hostname)=/m);
  expect(worker).not.toMatch(/^ReadWritePaths=/m);
  expect(worker).toContain("NoNewPrivileges=yes");
  expect(worker).toContain("SystemCallFilter=@system-service");
  // bubblewrap needs pivot_root, which @system-service does not include.
  expect(worker).toMatch(/^SystemCallFilter=clone clone3 unshare mount umount2 pivot_root$/m);
  // bun:ffi (the native command supervisor) cannot load without the JIT.
  for (const unit of [worker, await Bun.file("systemd/parang.service").text()])
    expect(unit).not.toMatch(/^MemoryDenyWriteExecute=/m);
});
