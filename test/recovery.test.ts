import { expect, test } from "bun:test";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { RepositoryIdentityConflictError } from "../src/storage/repository-lifecycle.js";
import { reconcileExpiredLeases, reconcileStartup } from "../src/workers/reconciler.js";
import { startDaemonLifecycle, type DaemonRuntime, seedRepositoryPolicies } from "../src/cli/main.js";
import { provisionSeededRepositories } from "../src/cli/daemon/run.js";
import { mergeReview } from "../src/workers/merge.js";

const repository = { id: "repo-1", provider: "github" as const, externalId: "123", owner: "acme", name: "widget", defaultBranch: "main" };
const head = "a".repeat(40);
const at = "2026-01-01T00:00:00.000Z";

test("startup recovers active leases while periodic recovery only reclaims expired and NULL legacy rows", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const job = repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED")!;
    repositories.claimNextReviewJob();
    const outbox = repositories.enqueueOutbox("review.completed", { id: 1 });
    repositories.claimNextOutboxMessage();
    const action = repositories.reserveAction(repository.id, 7, head, "publish:MERGE_READY");
    expect(action).not.toBeNull();
    if (action === null) throw new Error("action reservation was not acquired");
    database.sqlite.query("UPDATE action_reservations SET lease_expires_at = ? WHERE repository_id = ? AND action_key = ?")
      .run("2025-12-31T23:59:59.999Z", repository.id, "publish:MERGE_READY");
    expect(() => repositories.heartbeatActionReservation(repository.id, 7, head, "publish:MERGE_READY", action.claimToken)).toThrow();
    expect(() => repositories.releaseActionReservation(repository.id, 7, head, "publish:MERGE_READY", action.claimToken)).toThrow();

    expect(reconcileStartup({ repositories, at })).toEqual({ recoveredReviewJobs: 1, recoveredOutboxMessages: 1, ambiguousActions: 1 });
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(job.id)?.state).toBe("QUEUED");
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM outbox WHERE id = ?").get(outbox)?.state).toBe("PENDING");
    expect(repositories.listAmbiguousActionReservations()).toHaveLength(1);

    const activeJob = repositories.claimNextReviewJob()!;
    const activeOutbox = repositories.claimNextOutboxMessage()!;
    expect(reconcileExpiredLeases({ repositories, at })).toEqual({ recoveredReviewJobs: 0, recoveredOutboxMessages: 0, ambiguousActions: 0 });
    expect(repositories.claimNextReviewJob()).toBeNull();
    database.sqlite.query("UPDATE review_jobs SET lease_expires_at = ? WHERE id = ?").run("2025-12-31T23:59:59.999Z", activeJob.id);
    database.sqlite.query("UPDATE outbox SET lease_expires_at = ? WHERE id = ?").run("2025-12-31T23:59:59.999Z", activeOutbox.id);

    expect(reconcileExpiredLeases({ repositories, at })).toEqual({ recoveredReviewJobs: 1, recoveredOutboxMessages: 1, ambiguousActions: 0 });
    expect(repositories.heartbeatReviewJob(activeJob.id, activeJob.claimToken!)).toBe("revoked");
    expect(() => repositories.completeReviewJob(activeJob.id, activeJob.claimToken!, "MERGE_READY", {})).toThrow();
    expect(repositories.claimNextReviewJob()?.id).toBe(activeJob.id);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});
test("fresh enabled TOML repositories are provisioned through the lifecycle API", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const config = { providers: {}, repositories: [{ ...repository, enabled: true, mergeMode: "auto" as const }] };
    repositories.seedRepository(repository);
    const provisioned: string[] = [];

    await provisionSeededRepositories(config, repositories, {
      add: async (candidate) => { provisioned.push(candidate.id); },
      remove: () => false,
      list: () => [],
      status: () => ({}),
    });

    expect(provisioned).toEqual([repository.id]);
  } finally {
    database.close();
  }
});
test("startup repository seeding surfaces conflicting local repository identities", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);

    expect(() => seedRepositoryPolicies({
      providers: {},
      repositories: [{ ...repository, id: "repo-2", enabled: true, mergeMode: "auto" }],
    }, repositories)).toThrow(RepositoryIdentityConflictError);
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
    repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED");
    repositories.claimNextReviewJob();
    let executeStarted = false;
    let releaseExecution!: () => void;
    const executionHeld = new Promise<void>((resolve) => { releaseExecution = resolve; });
    const runtime: DaemonRuntime = {
      refreshCi: async () => ({ repositoryId: repository.id, pullRequestNumber: 7, headSha: head, status: "PENDING" }),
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
    expect(database.sqlite.query<{ state: string }, []>("SELECT state FROM review_jobs").get()?.state).toBe("CANCELLED");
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

    const first = repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED");
    expect(first).not.toBeNull();
    const completed = repositories.claimNextReviewJob();
    if (!completed?.claimToken) throw new Error("review job was not claimed");
    repositories.completeReviewJob(completed.id, completed.claimToken, "MERGE_READY", {});
    expect(repositories.listPendingCiObservations()).toEqual([
      { repositoryId: repository.id, pullRequestNumber: 7, headSha: head },
    ]);

    repositories.recordCiAndEnqueue(repository.id, 7, head, "PENDING");
    expect(repositories.claimNextReviewJob()).toBeNull();
    const rerun = repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED");
    expect(rerun?.id).toBe(first?.id);
    const pendingRerun = repositories.claimNextReviewJob();
    expect(pendingRerun?.id).toBe(first?.id);
    expect(repositories.claimNextReviewJob()).toBeNull();
    if (!pendingRerun?.claimToken) throw new Error("pending rerun was not claimed");
    repositories.completeReviewJob(pendingRerun.id, pendingRerun.claimToken, "MERGE_READY", {});
    repositories.recordCiAndEnqueue(repository.id, 7, head, "FAILED");
    const failedRerun = repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED");
    expect(failedRerun?.id).toBe(first?.id);
    expect(repositories.claimNextReviewJob()?.id).toBe(first?.id);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});
test("ambiguous CI publication proven absent remains durably distinct across PASSED replay", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const actionKey = "publish-ci:REQUEST_CHANGES";
    const reservation = repositories.reserveAction(repository.id, 7, head, actionKey, { body: "CI failure marker" });
    if (!reservation) throw new Error("reservation was not acquired");
    repositories.markActionAmbiguous(repository.id, 7, head, actionKey, reservation.claimToken);

    expect(repositories.confirmAmbiguousActionAbsent(repository.id, 7, head, actionKey)).toBeTrue();
    expect(repositories.isActionConfirmedAbsent(repository.id, 7, head, actionKey)).toBeTrue();
    expect(repositories.actionReservationDetail(repository.id, 7, head, actionKey)).toEqual({ outcome: "CONFIRMED_ABSENT" });
    expect(reconcileStartup({ repositories, at })).toEqual({ recoveredReviewJobs: 0, recoveredOutboxMessages: 0, ambiguousActions: 0 });
    expect(repositories.isActionConfirmedAbsent(repository.id, 7, head, actionKey)).toBeTrue();
  } finally {
    database.close();
  }
});
test("completed review detail retains the publication body for reconciliation", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED");
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken) throw new Error("review job was not claimed");
    repositories.completeReviewJob(job.id, job.claimToken, "MERGE_READY", { publicationBody: "durable review" });

    expect(repositories.getCompletedReviewDetail(repository.id, 7, head)).toEqual({ publicationBody: "durable review" });
  } finally {
    database.close();
  }
});
test("lifecycle routes ambiguous publication and merge reservations to their reconcilers", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    for (const actionKey of ["publish:MERGE_READY", "merge"]) {
      const reservation = repositories.reserveAction(repository.id, 7, head, actionKey);
      if (reservation === null) throw new Error(`failed to reserve ${actionKey}`);
      repositories.markActionAmbiguous(repository.id, 7, head, actionKey, reservation.claimToken);
    }
    const reconciled: string[] = [];
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => ({ repositoryId: repository.id, pullRequestNumber: 7, headSha: head, status: "PENDING" }),
      executeReview: async () => ({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: {} }),
      reconcileAmbiguousMerge: async (_repository, pullRequestNumber, headSha) => {
        reconciled.push(`${pullRequestNumber}:${headSha}`);
      },
      reconcileAmbiguousPublication: async (_repository, pullRequestNumber, headSha, verdict, actionKey) => {
        reconciled.push(`${actionKey}:${verdict}:${pullRequestNumber}:${headSha}`);
      },
      reconciliationIntervalMs: 1_000,
      reviewPollIntervalMs: 1_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await stop();

    expect(reconciled.sort()).toEqual([`7:${head}`, `publish:MERGE_READY:MERGE_READY:7:${head}`].sort());
  } finally {
    database.close();
  }
});
test("ambiguous and throwing exact-head merge attempts remain durable across restart reconciliation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const pr = { owner: "acme", repo: "widget", number: 7, headSha: head };
    const dependencies = {
      repositories, repositoryId: repository.id, credential: { kind: "github_user" as const, token: "token" },
      pr, method: "SQUASH" as const, reviewOnly: false, canMergeCurrentHead: async () => true,
    };
    await expect(mergeReview({ ...dependencies, runner: async () => ({ exitCode: null, stdout: "", stderr: "transport lost" }) })).resolves.toMatchObject({ kind: "ambiguous" });
    expect(reconcileStartup({ repositories, at })).toMatchObject({ ambiguousActions: 0 });
    expect(repositories.listAmbiguousActionReservations()).toHaveLength(1);

    const secondHead = "b".repeat(40);
    await expect(mergeReview({
      ...dependencies,
      pr: { ...pr, headSha: secondHead },
      runner: async () => { throw new Error("process terminated after merge submission"); },
    })).rejects.toThrow("process terminated");
    expect(reconcileStartup({ repositories, at })).toMatchObject({ ambiguousActions: 0 });
    expect(repositories.listAmbiguousActionReservations()).toHaveLength(2);
  } finally {
    database.close();
  }
});
test("documented daemon environment includes the repository lifecycle webhook URL", async () => {
  const environment = await Bun.file("systemd/parang.env.example").text();
  const service = await Bun.file("systemd/parang.service").text();
  const packageManifest = await Bun.file("package.json").json() as { readonly dependencies?: Readonly<Record<string, string>> };
  expect(environment).toContain("PARANG_DATABASE_PATH=");
  expect(environment).toContain("PARANG_GITHUB_WEBHOOK_URL=");
  expect(environment).toContain("PARANG_GITHUB_WEBHOOK_SECRET=");
  expect(environment).toContain("PARANG_GITHUB_USER_TOKEN=");
  expect(environment).toContain("direct GJC SDK obtains");
  expect(environment).toContain("authenticated LunaMaxxing credential/session");
  expect(environment).toContain("GJC-managed auth store");
  expect(environment).toContain("ProtectHome=yes");
  expect(environment).not.toMatch(/(?:PI_|OPENAI_API_KEY|ANTHROPIC_API_KEY|GOOGLE_API_KEY)/);
  expect(service).toContain("ProtectHome=yes");
  expect(service).toContain("Environment=GJC_CODING_AGENT_DIR=/var/lib/parang/gjc-agent");
  expect(service).toContain("ExecStartPre=/usr/bin/install -d -m 0700 -o parang -g parang /var/lib/parang/gjc-agent");
  expect(service).toContain("discoverAuthStorage");
  expect(service).toContain("resolveStartupAuthConfig");
  expect(service).toContain("openai-codex");
  expect(service).toContain("modelId: 'gpt-5.6-luna'");
  expect(service).toContain("getOAuthAccess('openai-codex'");
  expect(service).toContain("oauth.accessToken.length === 0");
  expect(service).not.toContain("getApiKey('openai-codex'");
  expect(service).toContain("ReadWritePaths=/var/lib/parang /var/lib/parang/gjc-agent /run/parang");
  expect(service).not.toMatch(/(?:PI_|OPENAI_API_KEY|ANTHROPIC_API_KEY|GOOGLE_API_KEY)/);
  expect(packageManifest.dependencies?.["@gajae-code/utils"]).toBe("0.14.0");
  const documentedNames = [...environment.matchAll(/^(?:#\s*)?(PARANG_[A-Z0-9_]+)=/gm)].map((match) => match[1] ?? "");
  expect(documentedNames).toEqual([
    "PARANG_DATABASE_PATH",
    "PARANG_WORKSPACE_ROOT",
    "PARANG_EVIDENCE_ROOT",
    "PARANG_GITHUB_WEBHOOK_URL",
    "PARANG_GITHUB_WEBHOOK_SECRET",
    "PARANG_GITHUB_USER_TOKEN",
  ]);
});

test("systemd readiness accepts only stored OpenAI-Codex OAuth access", async () => {
  const service = await Bun.file("systemd/parang.service").text();
  expect(service).toContain("const oauth = await authStorage.getOAuthAccess('openai-codex'");
  expect(service).toContain("oauth === undefined || oauth.accessToken.length === 0");
  expect(service).not.toContain("authStorage.getApiKey('openai-codex'");
});
