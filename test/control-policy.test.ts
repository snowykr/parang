import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDashboardControls, createReviewIngress, reconcileRepositoryPolicies } from "../src/cli/daemon/run.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { createProductionRepositoryCliApi, policyRepository } from "../src/cli/repository-api.js";
import { githubRepositoryId } from "../src/config/load.js";
import type { ParangConfig, RepositoryConfig } from "../src/config/types.js";
import { canonicalJsonSha256 } from "../src/contracts/canonical.js";
import { ControlError } from "../src/control/protocol.js";
import { createControlService } from "../src/control/service.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { GhRateLimitedError } from "../src/github-user/rate-limit.js";
import { gjcReviewPolicyBinding, gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createControlReviewReader } from "../src/storage/control-reviews.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { markLocalReady } from "./fixtures/compute-environment.js";

const baseRepository: RepositoryConfig = {
  id: "widget",
  provider: "github",
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
};

function makeGateway(
  metadata: Readonly<Record<string, unknown>> = {
    full_name: "Acme/Widget",
    default_branch: "main",
  },
  createWebhook?: GhGateway["createPullRequestWebhook"],
): GhGateway {
  return {
    run: async () => ({ exitCode: 0, stdout: JSON.stringify(metadata), stderr: "" }),
    createPullRequestWebhook: createWebhook,
  } as unknown as GhGateway;
}

function apiFor(
  repositories: Repositories,
  gateway: GhGateway = makeGateway(),
  config: ParangConfig = { providers: {} },
) {
  return createProductionRepositoryCliApi({
    config,
    repositories,
    gateway,
    webhookUrl: "https://parang.example/webhook",
    webhookSecret: "webhook-secret",
  });
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function reviewGateway(): GhGateway {
  return {
    getPullRequest: async () => ({
      number: 7,
      headRefOid: "a".repeat(40),
      baseRefOid: "b".repeat(40),
      baseRefName: "main",
      title: "Policy regression",
      body: "Authenticated fresh observation",
      authorLogin: "author",
      requestedReviewers: [],
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
    }),
    getPullRequestChecks: async () => [{ name: "Durable CI", bucket: "pass", state: "SUCCESS" }],
    getPullRequestGraphQlChecks: async () => [{ name: "Durable CI", bucket: "pass", state: "SUCCESS" }],
  } as unknown as GhGateway;
}

test("repository onboarding reads canonical GitHub metadata and applies parseRepository defaults", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const api = apiFor(repositories);
    expect(githubRepositoryId("acme/widget")).toBe(githubRepositoryId("Acme/Widget"));
    const result = await api.addFromSlug!("acme/widget");

    expect(result).toMatchObject({
      outcome: "added",
      repository: {
        id: githubRepositoryId("Acme/Widget"),
        provider: "github",
        externalId: "Acme/Widget",
        owner: "Acme",
        name: "Widget",
        defaultBranch: "main",
        enabled: true,
        useWebhook: false,
        ciSource: "rest_check_runs",
        requirePassedCi: true,
        requiredCiChecks: [],
        autoSelfReview: true,
      },
    });
    expect((await api.update!(result.repository.id, { requiredCiChecks: ["CI"] })).repository.requiredCiChecks).toEqual(
      ["CI"],
    );
    await expect(api.addFromSlug!("acme/widget", "another-id")).rejects.toMatchObject({ code: "CONFLICT" });
  } finally {
    database.close();
  }
});

test("review identity hashes the canonical policy without scheduling or retired COMMENT fields", () => {
  const identity = policyReviewConfigId(baseRepository, "github.com");
  expect(identity).toBe(
    canonicalJsonSha256({
      repository: {
        id: baseRepository.id,
        provider: baseRepository.provider,
        externalId: baseRepository.externalId,
        owner: baseRepository.owner,
        name: baseRepository.name,
        defaultBranch: baseRepository.defaultBranch,
        enabled: true,
        requirePassedCi: true,
        requiredCiChecks: [],
        ciSource: "rest_check_runs",
        ciObservationContract: "pr-rollup-v3",
      },
      githubHost: "github.com",
      reviewPolicy: {
        policyBinding: gjcReviewPolicyBinding(),
        policyBindingDigest: gjcReviewPolicyDigest(),
      },
    }),
  );
  expect(policyReviewConfigId({ ...baseRepository, enabled: false, useWebhook: true }, "github.com")).toBe(identity);
  expect(policyReviewConfigId({ ...baseRepository, autoSelfReview: true }, "github.com")).toBe(identity);
  expect(policyReviewConfigId({ ...baseRepository, autoSelfReview: false }, "github.com")).toBe(identity);
  expect(policyRepository(baseRepository).autoSelfReview).toBe(true);
  expect(policyRepository({ ...baseRepository, autoSelfReview: false }).autoSelfReview).toBe(false);
});

test("auto-self toggles preserve admitted queued and running work without identity rotation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const api = apiFor(repositories);
    const initial = await api.add({ ...baseRepository, requirePassedCi: false });
    if (initial?.reviewConfigId === undefined || initial.policyDigest === undefined)
      throw new Error("expected the registered policy identity and digest");
    const description = createDescriptionObservationV1({ title: "Toggle regression", body: "Admitted work survives" });
    for (const number of [7, 8]) {
      repositories.insertOrGetReviewDescriptionSnapshot({
        repositoryId: baseRepository.id,
        pullRequestNumber: number,
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
        projection: description.projection,
      });
      const snapshot = repositories.recordCiSnapshot(baseRepository.id, number, "a".repeat(40), "PASSED");
      expect(
        repositories.enqueueReviewForPassedHead(
          baseRepository.id,
          number,
          "a".repeat(40),
          {
            baseSha: "b".repeat(40),
            reviewConfigId: initial.reviewConfigId,
            policyDigest: initial.policyDigest,
            observedDescriptionDigest: description.observedDescriptionDigest,
            projectionDigest: description.projection.projectionDigest,
          },
          snapshot,
          true,
          0,
          "manual",
        ),
      ).not.toBeNull();
    }
    markLocalReady(repositories);
    expect(repositories.claimNextReviewJob()).not.toBeNull();
    const jobs = () => database.sqlite.query<{ state: string }, []>("SELECT * FROM review_jobs ORDER BY rowid").all();
    const before = jobs();
    expect(before.map((job) => job.state).sort()).toEqual(["QUEUED", "RUNNING"]);
    const storedBefore = repositories.listRepositories()[0]!;

    for (const autoSelfReview of [false, true, false]) {
      const result = await api.update!(baseRepository.id, { autoSelfReview });
      expect(result.reviewsRequeued).toBe(false);
      expect(result.repository).toMatchObject({
        autoSelfReview,
        reviewConfigId: initial.reviewConfigId,
        policyDigest: initial.policyDigest,
      });
      expect(repositories.listRepositories()[0]).toMatchObject({
        autoSelfReview,
        reviewConfigId: storedBefore.reviewConfigId,
        policyDigest: storedBefore.policyDigest,
      });
      expect(jobs()).toEqual(before);
    }
    const partial = await api.update!(baseRepository.id, { requiredCiChecks: [] });
    expect(partial.repository.autoSelfReview).toBe(false);
    expect(partial.reviewsRequeued).toBe(false);
    expect(jobs()).toEqual(before);
  } finally {
    database.close();
  }
});

test("the PR notice switch persists through repo update without touching review identity or reviews", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const api = apiFor(repositories);
    const registered = (await api.addFromSlug!("acme/widget")).repository;
    expect(registered.prNotices).toBe(true);
    const result = await api.update!(registered.id, { prNotices: false });
    expect(result.reviewsRequeued).toBe(false);
    expect(result.repository).toMatchObject({ prNotices: false, reviewConfigId: registered.reviewConfigId });
    expect(
      database.sqlite.query("SELECT pr_notices, review_config_id FROM repositories WHERE id = ?").get(registered.id),
    ).toEqual({ pr_notices: 0, review_config_id: registered.reviewConfigId! });
    // Other updates and relisting keep the saved OFF.
    await api.update!(registered.id, { requiredCiChecks: ["CI"] });
    await api.remove(registered.id);
    await api.addFromSlug!("acme/widget");
    expect(await api.list()).toMatchObject([{ id: registered.id, prNotices: false }]);
  } finally {
    database.close();
  }
});

for (const registration of ["slug", "config"] as const) {
  test(`${registration} relisting retains stored auto-self OFF instead of registration defaults`, async () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const api = apiFor(repositories);
      const registered = (await api.addFromSlug!("acme/widget")).repository;
      await api.update!(registered.id, { autoSelfReview: false });
      const before = repositories.listRepositories()[0]!;
      await api.remove(registered.id);
      expect(await api.list()).toEqual([]);
      const relisted =
        registration === "slug"
          ? (await api.addFromSlug!("acme/widget")).repository
          : await api.add({ ...registered, autoSelfReview: true });
      expect(relisted).toMatchObject({
        id: registered.id,
        enabled: true,
        autoSelfReview: false,
        reviewConfigId: before.reviewConfigId,
      });
      expect(repositories.listRepositories()[0]).toMatchObject({ listed: true, autoSelfReview: false });
      expect(await api.list()).toMatchObject([{ id: registered.id, autoSelfReview: false }]);
    } finally {
      database.close();
    }
  });
}

test("control policy patches strictly validate auto-self and expose saved values in list and show", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const api = apiFor(repositories);
    await api.add(baseRepository);
    let updates = 0;
    const lifecycle = {
      ...api,
      update: async (...args: Parameters<NonNullable<typeof api.update>>) => {
        updates += 1;
        return await api.update!(...args);
      },
    };
    const controls = createDashboardControls(
      repositories,
      lifecycle,
      createReviewIngress(repositories, { refreshCi: async () => undefined }),
    );
    const service = createControlService(controls, lifecycle, createControlReviewReader(database));
    const before = repositories.listRepositories();
    for (const patch of [
      null,
      "false",
      [],
      {},
      { autoSelfReview: null },
      { autoSelfReview: "false" },
      { autoSelfReview: "" },
      { autoSelfReview: 0 },
      { autoSelfReview: undefined },
      { autoSelfReview: false, unknownPolicy: true },
      { commentOnSelfReview: false },
      { autoSelfReview: false, commentOnSelfReview: true },
      { autoSelfReview: false, [Symbol("unknown")]: true },
    ]) {
      await expect(service.execute("repo.update", { id: baseRepository.id, patch })).rejects.toMatchObject({
        code: "USAGE",
      });
    }
    expect(updates).toBe(0);
    expect(repositories.listRepositories()).toEqual(before);

    for (const autoSelfReview of [false, true]) {
      expect(await service.execute("repo.update", { id: baseRepository.id, patch: { autoSelfReview } })).toMatchObject({
        repository: { autoSelfReview },
        reviewsRequeued: false,
      });
      expect(await service.execute("repo.list", {})).toMatchObject([{ id: baseRepository.id, autoSelfReview }]);
      expect(await service.execute("repo.show", { id: baseRepository.id })).toMatchObject({
        id: baseRepository.id,
        autoSelfReview,
      });
    }
    expect(updates).toBe(2);
  } finally {
    database.close();
  }
});

test("concurrent onboarding rechecks duplicate identity after metadata discovery", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    let started = 0;
    let notifyBothStarted!: () => void;
    const bothStarted = new Promise<void>((resolve) => {
      notifyBothStarted = resolve;
    });
    let releaseMetadata!: () => void;
    const metadataGate = new Promise<void>((resolve) => {
      releaseMetadata = resolve;
    });
    const gateway = {
      run: async () => {
        started += 1;
        if (started === 2) notifyBothStarted();
        await metadataGate;
        return {
          exitCode: 0,
          stdout: JSON.stringify({ full_name: "Acme/Widget", default_branch: "main" }),
          stderr: "",
        };
      },
    } as unknown as GhGateway;
    const api = apiFor(repositories, gateway);
    const first = api.addFromSlug!("acme/widget");
    const second = api.addFromSlug!("acme/widget");

    await bothStarted;
    releaseMetadata();
    const results = await Promise.allSettled([first, second]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected?.status === "rejected" ? rejected.reason : undefined).toBeInstanceOf(ControlError);
    expect(repositories.listRepositories()).toHaveLength(1);
  } finally {
    database.close();
  }
});

test("policy updates preserve webhook metadata and rotate the durable review identity", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const initialIdentity = policyReviewConfigId({ ...baseRepository, useWebhook: true }, "github.com");
    repositories.upsertRepository({
      ...baseRepository,
      useWebhook: true,
      reviewConfigId: initialIdentity,
      policyDigest: "e".repeat(64),
      githubHost: "github.example.com",
      webhookUrl: "https://parang.example/webhook",
      webhookId: 72,
      webhookState: "enabled",
    });
    const api = apiFor(repositories);
    const result = await api.update!("widget", {
      ciSource: "graphql_status_check_rollup",
      requiredCiChecks: ["Required CI"],
    });
    const stored = repositories.listRepositories()[0]!;

    expect(result.outcome).toBe("updated");
    expect(result.repository).toMatchObject({
      id: "widget",
      useWebhook: true,
      ciSource: "graphql_status_check_rollup",
      requiredCiChecks: ["Required CI"],
    });
    expect(stored).toMatchObject({
      useWebhook: true,
      policyDigest: "e".repeat(64),
      githubHost: "github.example.com",
      webhookUrl: "https://parang.example/webhook",
      webhookId: 72,
      webhookState: "enabled",
    });
    expect(stored.reviewConfigId).toBe(
      policyReviewConfigId(
        {
          ...baseRepository,
          useWebhook: true,
          ciSource: "graphql_status_check_rollup",
          requiredCiChecks: ["Required CI"],
        },
        "github.com",
      ),
    );
    expect(stored.reviewConfigId).not.toBe(initialIdentity);
  } finally {
    database.close();
  }
});

test("webhook enable failures are persisted and reported as pending", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({
      ...baseRepository,
      reviewConfigId: policyReviewConfigId(baseRepository, "github.com"),
      githubHost: "github.com",
    });
    const gateway = makeGateway(undefined, async () => {
      throw new Error("temporary GitHub failure");
    });
    const api = apiFor(repositories, gateway);

    const result = await api.update!("widget", { useWebhook: true });

    expect(result.outcome).toBe("pending");
    expect(repositories.listRepositories()[0]).toMatchObject({
      useWebhook: true,
      webhookState: "enable_retry",
    });
  } finally {
    database.close();
  }
});

test("policy updates reject unknown and malformed fields without changing durable state", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({
      ...baseRepository,
      reviewConfigId: policyReviewConfigId(baseRepository, "github.com"),
    });
    const api = apiFor(repositories);

    const before = repositories.listRepositories();
    for (const patch of [
      null,
      "false",
      [],
      {},
      { unknownPolicy: true },
      { autoSelfReview: null },
      { autoSelfReview: "false" },
      { autoSelfReview: "" },
      { autoSelfReview: 0 },
      { autoSelfReview: undefined },
      { autoSelfReview: false, unknownPolicy: true },
      { commentOnSelfReview: false },
      { autoSelfReview: false, commentOnSelfReview: true },
      { autoSelfReview: false, [Symbol("unknown")]: true },
    ]) {
      await expect(api.update!("widget", patch as never)).rejects.toMatchObject({
        code: "USAGE",
        message: "patch is not a valid repository policy patch",
      });
      expect(repositories.listRepositories()).toEqual(before);
    }
    expect(repositories.listRepositories()).toEqual(before);
    await expect(api.update!("widget", { requiredCiChecks: ["", "CI"] })).rejects.toMatchObject({
      code: "USAGE",
    });
    expect(repositories.listRepositories()[0]).toMatchObject({
      ciSource: "rest_check_runs",
      requiredCiChecks: [],
    });
  } finally {
    database.close();
  }
});

test("a start keeps durable repository settings and rejects provider host rebinding", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const config: ParangConfig = { providers: {} };
    const mutated = {
      ...baseRepository,
      enabled: true,
      useWebhook: true,
      requirePassedCi: false,
      requiredCiChecks: ["Durable CI"],
      ciSource: "graphql_status_check_rollup" as const,
    };
    repositories.upsertRepository({ ...mutated, githubHost: "github.com", reviewConfigId: "stale" });

    reconcileRepositoryPolicies(config, repositories);
    const first = repositories.listRepositories()[0]!;
    expect(first).toMatchObject({
      useWebhook: true,
      requirePassedCi: false,
      requiredCiChecks: ["Durable CI"],
      ciSource: "graphql_status_check_rollup",
    });
    expect(first.reviewConfigId).toBe(policyReviewConfigId(first, "github.com"));

    const providerConfig: ParangConfig = {
      ...config,
      providers: { github: { apiUrl: "https://github.enterprise.example" } },
    };
    expect(() => reconcileRepositoryPolicies(providerConfig, repositories)).toThrow(
      /durably bound to GitHub host github\.com/,
    );
    expect(repositories.listRepositories()[0]).toMatchObject({
      githubHost: "github.com",
      reviewConfigId: first.reviewConfigId,
    });
  } finally {
    database.close();
  }
});

test("a start binds an unbound durable-only repository to the configured host", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(baseRepository);
    const config: ParangConfig = {
      providers: { github: { apiUrl: "https://github.enterprise.example" } },
    };
    reconcileRepositoryPolicies(config, repositories);
    expect(repositories.listRepositories()).toMatchObject([
      {
        id: baseRepository.id,
        enabled: true,
        githubHost: "github.enterprise.example",
        reviewConfigId: policyReviewConfigId(baseRepository, "github.enterprise.example"),
      },
    ]);
  } finally {
    database.close();
  }
});

test("a start queues stale work again under the current identity", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const durableRepository = {
      ...baseRepository,
      useWebhook: true,
      ciSource: "graphql_status_check_rollup" as const,
      requirePassedCi: false,
      requiredCiChecks: ["Durable CI"],
    };
    repositories.upsertRepository({
      ...durableRepository,
      githubHost: "github.com",
      reviewConfigId: "stale-cli-generation",
    });
    const headSha = "a".repeat(40);
    const snapshotId = repositories.recordCiSnapshot(baseRepository.id, 7, headSha, "PASSED");
    const staleJob = repositories.enqueueReviewForPassedHead(
      baseRepository.id,
      7,
      headSha,
      { baseSha: "b".repeat(40), reviewConfigId: "stale-cli-generation" },
      snapshotId,
      true,
      0,
      "manual",
    );
    if (staleJob === null) throw new Error("expected a queued CLI-only repository review");
    const changedConfig: ParangConfig = {
      providers: {},
    };

    reconcileRepositoryPolicies(changedConfig, repositories);

    const persisted = repositories.listRepositories()[0]!;
    expect(persisted).toMatchObject({
      ciSource: "graphql_status_check_rollup",
      requirePassedCi: false,
      requiredCiChecks: ["Durable CI"],
      useWebhook: true,
    });
    expect(persisted.reviewConfigId).toBe(policyReviewConfigId(persisted, "github.com"));
    expect(persisted.reviewConfigId).not.toBe("stale-cli-generation");
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(staleJob.id)
        ?.state,
    ).toBe("CANCELLED");
    // The manual review is queued again under the current identity.
    const requeued = database.sqlite
      .query<{ id: string; review_config_id: string; request_authority: string }, [string]>(
        "SELECT id, review_config_id, request_authority FROM review_jobs WHERE repository_id = ? AND state IN ('QUEUED','RUNNING')",
      )
      .all(baseRepository.id);
    expect(requeued).toEqual([
      { id: expect.any(String), review_config_id: persisted.reviewConfigId!, request_authority: "manual" },
    ]);
  } finally {
    database.close();
  }
});

test("disabling through policy update uses repository removal semantics", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({
      ...baseRepository,
      reviewConfigId: policyReviewConfigId(baseRepository, "github.com"),
    });
    const api = apiFor(repositories);

    const result = await api.update!("widget", { enabled: false });

    expect(result.repository.enabled).toBe(false);
    expect(repositories.listRepositories()[0]).toMatchObject({ enabled: false, useWebhook: false });
  } finally {
    database.close();
  }
});

test("disabling is durable before webhook cleanup waits on GitHub", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({
      ...baseRepository,
      useWebhook: true,
      reviewConfigId: policyReviewConfigId({ ...baseRepository, useWebhook: true }, "github.com"),
      webhookUrl: "https://parang.example/webhook",
      webhookId: 72,
      webhookState: "enabled",
      githubHost: "github.com",
    });
    let beginCleanup!: () => void;
    const cleanupStarted = new Promise<void>((resolve) => {
      beginCleanup = resolve;
    });
    let completeCleanup!: () => void;
    const cleanupGate = new Promise<void>((resolve) => {
      completeCleanup = resolve;
    });
    const gateway = makeGateway(undefined);
    gateway.removePullRequestWebhooks = async () => {
      beginCleanup();
      await cleanupGate;
    };
    const api = apiFor(repositories, gateway);

    const updating = api.update!("widget", { enabled: false });
    await cleanupStarted;
    expect(repositories.listRepositories()[0]).toMatchObject({ enabled: false, useWebhook: false });
    completeCleanup();
    expect((await updating).repository.enabled).toBe(false);
  } finally {
    database.close();
  }
});

test("queued disable wins over an in-flight webhook provision without restoring stale policy", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({
      ...baseRepository,
      reviewConfigId: policyReviewConfigId(baseRepository, "github.com"),
      githubHost: "github.com",
    });
    let beginProvision!: () => void;
    const provisionStarted = new Promise<void>((resolve) => {
      beginProvision = resolve;
    });
    let completeProvision!: () => void;
    const provisionGate = new Promise<void>((resolve) => {
      completeProvision = resolve;
    });
    const gateway = makeGateway();
    gateway.createPullRequestWebhook = async () => {
      beginProvision();
      await provisionGate;
      return {
        id: 81,
        active: true,
        url: "https://parang.example/webhook",
        events: ["pull_request"],
      };
    };
    gateway.removePullRequestWebhooks = async () => {};
    const api = apiFor(repositories, gateway);

    const enabling = api.update!("widget", { useWebhook: true });
    await provisionStarted;
    const disabling = api.update!("widget", {
      enabled: false,
      ciSource: "graphql_status_check_rollup",
      requiredCiChecks: ["Updated CI"],
    });
    expect(repositories.listRepositories()[0]).toMatchObject({
      enabled: false,
      ciSource: "graphql_status_check_rollup",
      requiredCiChecks: ["Updated CI"],
    });

    completeProvision();
    await Promise.all([enabling, disabling]);
    expect(repositories.listRepositories()[0]).toMatchObject({
      enabled: false,
      useWebhook: false,
      ciSource: "graphql_status_check_rollup",
      requiredCiChecks: ["Updated CI"],
      webhookState: "disabled",
    });
  } finally {
    database.close();
  }
});

for (const failure of [false, true]) {
  test(`queued OFF is durable across reopen while reconciliation ${failure ? "fails" : "creates a late hook"}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "parang-policy-intent-"));
    const path = join(root, "parang.sqlite");
    const database = new ParangDatabase(path);
    const started = gate();
    const response = gate();
    const networkError = new GhRateLimitedError("secondary", 123_456, "gated reconciliation failure");
    try {
      const repositories = new Repositories(database);
      repositories.upsertRepository({
        ...baseRepository,
        useWebhook: true,
        webhookState: "enabled",
        githubHost: "github.com",
      });
      const hooks = new Set<number>();
      const gateway = makeGateway();
      gateway.createPullRequestWebhook = async () => {
        started.release();
        await response.promise;
        if (failure) throw networkError;
        hooks.add(81);
        return { id: 81, active: true, url: "https://parang.example/webhook", events: ["pull_request"] };
      };
      gateway.removePullRequestWebhooks = async (_repository, id) => {
        expect(repositories.listRepositories()[0]).toMatchObject({
          useWebhook: false,
          webhookId: 81,
          webhookUrl: "https://parang.example/webhook",
          webhookState: "cleanup_pending",
        });
        hooks.delete(id);
      };
      const api = apiFor(repositories, gateway);
      const reconciliation = api.ensureWebhookEvents!({ ...baseRepository, useWebhook: true });
      // Attach rejection handling before releasing the failing network call.
      const observed = reconciliation.then(
        () => undefined,
        (error: unknown) => error,
      );
      await started.promise;
      const off = api.update!(baseRepository.id, { useWebhook: false });
      expect(repositories.listRepositories()[0]?.useWebhook).toBe(false);
      const reopened = new ParangDatabase(path);
      try {
        expect(new Repositories(reopened).listRepositories()[0]?.useWebhook).toBe(false);
      } finally {
        reopened.close();
      }
      response.release();
      const error = await observed;
      if (failure) expect(error).toBe(networkError);
      else expect(error).toBeUndefined();
      await off;
      expect(hooks.size).toBe(0);
      expect(repositories.listRepositories()[0]).toMatchObject({ useWebhook: false, webhookState: "disabled" });
      // A rejected reconciliation must not poison the queue, nor may stale ON input replay intent.
      await api.ensureWebhookEvents!({ ...baseRepository, useWebhook: true });
      expect(repositories.listRepositories()[0]?.useWebhook).toBe(false);
    } finally {
      response.release();
      database.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test(`new ON survives an older gated DELETE ${failure ? "failure" : "success"} and remote hooks converge`, async () => {
    const root = mkdtempSync(join(tmpdir(), "parang-policy-delete-"));
    const path = join(root, "parang.sqlite");
    const database = new ParangDatabase(path);
    const started = gate();
    const response = gate();
    try {
      const repositories = new Repositories(database);
      repositories.upsertRepository({
        ...baseRepository,
        useWebhook: true,
        webhookId: 72,
        webhookState: "enabled",
        githubHost: "github.com",
      });
      const hooks = new Set([72]);
      let creates = 0;
      const gateway = makeGateway();
      gateway.removePullRequestWebhooks = async (_repository, id) => {
        started.release();
        await response.promise;
        if (failure) throw new Error("gated deletion failure");
        hooks.delete(id);
      };
      gateway.createPullRequestWebhook = async () => {
        creates += 1;
        expect(repositories.listRepositories()[0]).toMatchObject({ useWebhook: true, webhookState: "enabling" });
        const id = hooks.has(72) ? 72 : 81;
        hooks.add(id);
        return { id, active: true, url: "https://parang.example/webhook", events: ["pull_request"] };
      };
      const api = apiFor(repositories, gateway);
      const off = api.update!(baseRepository.id, { useWebhook: false });
      await started.promise;
      const on = api.update!(baseRepository.id, { useWebhook: true });
      expect(repositories.listRepositories()[0]?.useWebhook).toBe(true);
      expect(creates).toBe(0);
      const reopened = new ParangDatabase(path);
      try {
        expect(new Repositories(reopened).listRepositories()[0]?.useWebhook).toBe(true);
      } finally {
        reopened.close();
      }
      response.release();
      await Promise.all([off, on]);
      const stored = repositories.listRepositories()[0]!;
      expect(stored).toMatchObject({ useWebhook: true, webhookState: "enabled" });
      expect(stored.webhookLastError).toBeUndefined();
      expect(hooks).toEqual(new Set([stored.webhookId!]));
      expect(creates).toBe(1);
    } finally {
      response.release();
      database.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("ON OFF ON supersession never replays a captured queued OFF", async () => {
  const database = new ParangDatabase(":memory:");
  const started = gate();
  const response = gate();
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...baseRepository, githubHost: "github.com" });
    const hooks = new Set<number>();
    let creates = 0;
    let deletes = 0;
    const gateway = makeGateway();
    gateway.createPullRequestWebhook = async () => {
      creates += 1;
      if (creates === 1) {
        started.release();
        await response.promise;
      }
      hooks.add(81);
      return { id: 81, active: true, url: "https://parang.example/webhook", events: ["pull_request"] };
    };
    gateway.removePullRequestWebhooks = async (_repository, id) => {
      deletes += 1;
      hooks.delete(id);
    };
    const api = apiFor(repositories, gateway);
    const first = api.setUseWebhook!(baseRepository.id, true);
    await started.promise;
    const second = api.setUseWebhook!(baseRepository.id, false);
    expect(repositories.listRepositories()[0]?.useWebhook).toBe(false);
    const third = api.setUseWebhook!(baseRepository.id, true);
    expect(repositories.listRepositories()[0]?.useWebhook).toBe(true);
    response.release();
    await Promise.all([first, second, third]);
    expect(deletes).toBe(0);
    expect(hooks).toEqual(new Set([81]));
    expect(repositories.listRepositories()[0]).toMatchObject({ useWebhook: true, webhookState: "enabled" });
  } finally {
    response.release();
    database.close();
  }
});

test("add preflight completion cannot replay ON after newer OFF", async () => {
  const database = new ParangDatabase(":memory:");
  const started = gate();
  const response = gate();
  try {
    const repositories = new Repositories(database);
    let creates = 0;
    const gateway = makeGateway();
    gateway.preflightRepository = async () => {
      started.release();
      await response.promise;
      return { login: "reviewer", defaultBranch: "main", requiredChecks: ["CI"] };
    };
    gateway.createPullRequestWebhook = async () => {
      creates += 1;
      return { id: 81, active: true, url: "https://parang.example/webhook", events: ["pull_request"] };
    };
    const api = apiFor(repositories, gateway);
    const adding = api.add({ ...baseRepository, useWebhook: true });
    await started.promise;
    await api.update!(baseRepository.id, { useWebhook: false });
    response.release();
    await adding;
    expect(creates).toBe(0);
    expect(repositories.listRepositories()[0]).toMatchObject({ useWebhook: false, webhookState: "disabled" });
  } finally {
    response.release();
    database.close();
  }
});

test("policy A B A queues the manual review again under each identity, back on its first row under A", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const initial = { ...baseRepository, requirePassedCi: false };
    const identityA = policyReviewConfigId(initial, "github.com");
    repositories.upsertRepository({ ...initial, reviewConfigId: identityA, githubHost: "github.com" });
    const api = apiFor(repositories, reviewGateway());
    const snapshotId = repositories.recordCiSnapshot(baseRepository.id, 7, "a".repeat(40), "PASSED");
    expect(
      repositories.enqueueReviewForPassedHead(
        baseRepository.id,
        7,
        "a".repeat(40),
        { baseSha: "b".repeat(40), reviewConfigId: identityA },
        snapshotId,
        true,
        0,
        "manual",
      ),
    ).not.toBeNull();
    const jobs = () =>
      database.sqlite
        .query<{ id: string; state: string; review_config_id: string }, []>(
          "SELECT id, state, review_config_id FROM review_jobs ORDER BY rowid",
        )
        .all();
    const original = jobs()[0]!;
    await api.update!(baseRepository.id, { requiredCiChecks: ["Durable CI"] });
    const identityB = repositories.listRepositories()[0]!.reviewConfigId!;
    const [, underB] = jobs();
    expect(jobs()).toEqual([
      { ...original, state: "CANCELLED" },
      { id: expect.any(String), state: "QUEUED", review_config_id: identityB },
    ]);
    await api.update!(baseRepository.id, { requiredCiChecks: [] });
    const stored = repositories.listRepositories()[0]!;
    expect(stored.reviewConfigId).toBe(identityA);
    expect(stored.reviewConfigId).toBe(policyReviewConfigId(stored, "github.com"));
    // Back under A, the review is its first row again.
    expect(jobs()).toEqual([
      { ...original, state: "QUEUED" },
      { ...underB!, state: "CANCELLED" },
    ]);
    expect(
      database.sqlite
        .query("SELECT review_config_id, request_authority FROM review_jobs WHERE id = ?")
        .get(original.id),
    ).toEqual({ review_config_id: identityA, request_authority: "manual" });
  } finally {
    database.close();
  }
});

for (const transition of ["disable", "enable", "ci"] as const) {
  test(`policy transaction rolls back fields generation jobs metadata and intent on reconcile failure (${transition})`, async () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const enabled = transition !== "enable";
      const initial = { ...baseRepository, enabled, requirePassedCi: false, useWebhook: enabled };
      repositories.upsertRepository({
        ...initial,
        reviewConfigId: policyReviewConfigId(initial, "github.com"),
        policyDigest: "e".repeat(64),
        githubHost: "github.example.com",
        webhookId: 72,
        webhookUrl: "https://parang.example/webhook",
        webhookState: enabled ? "enabled" : "cleanup_pending",
      });
      if (enabled) {
        const snapshot = repositories.recordCiSnapshot(baseRepository.id, 7, "a".repeat(40), "PASSED");
        expect(
          repositories.enqueueReviewForPassedHead(
            baseRepository.id,
            7,
            "a".repeat(40),
            {
              baseSha: "b".repeat(40),
              reviewConfigId: policyReviewConfigId(initial, "github.com"),
            },
            snapshot,
            true,
            0,
            "manual",
          ),
        ).not.toBeNull();
      }
      const before = repositories.listRepositories();
      const jobs = () => database.sqlite.query("SELECT * FROM review_jobs").all();
      const beforeJobs = jobs();
      const auditCount = () =>
        database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM audit_log").get()!.count;
      const beforeAudit = auditCount();
      const reconcile = repositories.reconcileRepositoryPolicy.bind(repositories);
      repositories.reconcileRepositoryPolicy = (id, hash, policyDigest, githubHost) => {
        reconcile(id, hash, policyDigest, githubHost);
        throw new Error("injected reconcile failure after revocation");
      };
      await expect(
        apiFor(repositories).update!(baseRepository.id, {
          enabled: transition !== "disable",
          requiredCiChecks: ["Changed CI"],
          useWebhook: !enabled,
        }),
      ).rejects.toThrow("injected reconcile failure");
      expect(repositories.listRepositories()).toEqual(before);
      expect(jobs()).toEqual(beforeJobs);
      expect(auditCount()).toBe(beforeAudit);
    } finally {
      database.close();
    }
  });
}

test("webhook receipts preserve current intent and deletion clears only its own hook", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...baseRepository, useWebhook: false });
    repositories.completeWebhookLifecycle(baseRepository.id, true, { id: 81, url: "https://parang.example/webhook" });
    expect(repositories.listRepositories()[0]).toMatchObject({
      useWebhook: false,
      webhookId: 81,
      webhookState: "cleanup_pending",
    });
    expect(repositories.failWebhookLifecycle(baseRepository.id, "obsolete enable failure", true)).toBe(false);
    repositories.setUseWebhookIntent(baseRepository.id, true);
    expect(repositories.failWebhookLifecycle(baseRepository.id, "obsolete delete failure", false)).toBe(false);
    repositories.completeWebhookLifecycle(baseRepository.id, false, { id: 81 });
    expect(repositories.listRepositories()[0]).toMatchObject({ useWebhook: true, webhookState: "enabling" });
    repositories.completeWebhookLifecycle(baseRepository.id, true, { id: 82, url: "https://parang.example/webhook" });
    repositories.completeWebhookLifecycle(baseRepository.id, false, { id: 81 });
    expect(repositories.listRepositories()[0]).toMatchObject({
      useWebhook: true,
      webhookId: 82,
      webhookState: "enabled",
    });
  } finally {
    database.close();
  }
});

test("reconciliation preserves rate-limit classification and records failure once without poisoning its queue", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({
      ...baseRepository,
      useWebhook: true,
      webhookState: "enabled",
      githubHost: "github.com",
    });
    const failure = new GhRateLimitedError("rest_primary", 123_456);
    let calls = 0;
    const gateway = makeGateway(undefined, async () => {
      calls += 1;
      if (calls === 1) throw failure;
      return { id: 81, active: true, url: "https://parang.example/webhook", events: ["pull_request"] };
    });
    const api = apiFor(repositories, gateway);
    await expect(api.ensureWebhookEvents!({ ...baseRepository, useWebhook: true })).rejects.toBe(failure);
    expect(repositories.listRepositories()[0]).toMatchObject({
      useWebhook: true,
      webhookState: "enable_retry",
      webhookAttempts: 1,
    });
    expect(
      database.sqlite
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'webhook.lifecycle_failed'",
        )
        .get()?.count,
    ).toBe(1);
    await api.ensureWebhookEvents!({ ...baseRepository, useWebhook: true });
    expect(repositories.listRepositories()[0]).toMatchObject({
      useWebhook: true,
      webhookState: "enabled",
      webhookAttempts: 0,
    });
  } finally {
    database.close();
  }
});
