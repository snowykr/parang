import { expect, test } from "bun:test";
import { createProductionRepositoryCliApi } from "../src/cli/repository-api.js";
import { seedRepositoryPolicies } from "../src/cli/daemon/run.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { ControlError } from "../src/control/protocol.js";
import type { ParangConfig, RepositoryConfig } from "../src/config/types.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";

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
  config: ParangConfig = { providers: {}, repositories: [] },
) {
  return createProductionRepositoryCliApi({
    config,
    repositories,
    gateway,
    webhookUrl: "https://parang.example/webhook",
    webhookSecret: "webhook-secret",
  });
}

test("repository onboarding reads canonical GitHub metadata and applies parseRepository defaults", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const api = apiFor(repositories);
    const result = await api.addFromSlug!("acme/widget");

    expect(result).toMatchObject({
      outcome: "added",
      repository: {
        id: "acme/widget",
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
        commentOnSelfReview: true,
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
    const initialIdentity = policyReviewConfigId({ ...baseRepository, useWebhook: true });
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
        {},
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
    repositories.upsertRepository({ ...baseRepository, reviewConfigId: policyReviewConfigId(baseRepository) });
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
    repositories.upsertRepository({ ...baseRepository, reviewConfigId: policyReviewConfigId(baseRepository) });
    const api = apiFor(repositories);

    await expect(api.update!("widget", { unknownPolicy: true } as never)).rejects.toMatchObject({
      code: "USAGE",
    });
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

test("seeding preserves durable repository mutations and reconciles identity with provider settings", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const config: ParangConfig = { providers: {}, repositories: [baseRepository] };
    const mutated = {
      ...baseRepository,
      enabled: true,
      useWebhook: true,
      requirePassedCi: false,
      requiredCiChecks: ["Durable CI"],
      commentOnSelfReview: false,
      ciSource: "graphql_status_check_rollup" as const,
    };
    repositories.upsertRepository({ ...mutated, reviewConfigId: "stale" });

    seedRepositoryPolicies(config, repositories);
    const first = repositories.listRepositories()[0]!;
    expect(first).toMatchObject({
      useWebhook: true,
      requirePassedCi: false,
      requiredCiChecks: ["Durable CI"],
      commentOnSelfReview: false,
      ciSource: "graphql_status_check_rollup",
    });
    expect(first.reviewConfigId).toBe(policyReviewConfigId(first, config.providers));

    const providerConfig: ParangConfig = {
      ...config,
      providers: { github: { apiUrl: "https://github.enterprise.example" } },
    };
    seedRepositoryPolicies(providerConfig, repositories);
    const restarted = repositories.listRepositories()[0]!;
    expect(restarted).toMatchObject({
      useWebhook: true,
      requirePassedCi: false,
      requiredCiChecks: ["Durable CI"],
      commentOnSelfReview: false,
      ciSource: "graphql_status_check_rollup",
    });
    expect(restarted.reviewConfigId).toBe(policyReviewConfigId(restarted, providerConfig.providers));
    expect(restarted.reviewConfigId).not.toBe(first.reviewConfigId);
  } finally {
    database.close();
  }
});

test("seeding reconciles CLI-only repositories against changed provider policy", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const durableRepository = {
      ...baseRepository,
      useWebhook: true,
      ciSource: "graphql_status_check_rollup" as const,
      requirePassedCi: false,
      requiredCiChecks: ["Durable CI"],
      commentOnSelfReview: false,
    };
    repositories.upsertRepository({
      ...durableRepository,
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
      providers: { github: { apiUrl: "https://github.enterprise.example" } },
      repositories: [],
    };

    seedRepositoryPolicies(changedConfig, repositories);

    const persisted = repositories.listRepositories()[0]!;
    expect(persisted).toMatchObject({
      ciSource: "graphql_status_check_rollup",
      requirePassedCi: false,
      requiredCiChecks: ["Durable CI"],
      commentOnSelfReview: false,
      useWebhook: true,
    });
    expect(persisted.reviewConfigId).toBe(policyReviewConfigId(persisted, changedConfig.providers));
    expect(persisted.reviewConfigId).not.toBe("stale-cli-generation");
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(staleJob.id)
        ?.state,
    ).toBe("CANCELLED");
    expect(
      database.sqlite
        .query<{ review_config_id: string }, [string]>(
          "SELECT review_config_id FROM review_jobs WHERE repository_id = ? AND state IN ('QUEUED','RUNNING')",
        )
        .all(baseRepository.id),
    ).toContainEqual({ review_config_id: policyReviewConfigId(persisted, changedConfig.providers) });
  } finally {
    database.close();
  }
});

test("disabling through policy update uses repository removal semantics", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...baseRepository, reviewConfigId: policyReviewConfigId(baseRepository) });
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
      reviewConfigId: policyReviewConfigId({ ...baseRepository, useWebhook: true }),
      webhookUrl: "https://parang.example/webhook",
      webhookId: 72,
      webhookState: "enabled",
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
      reviewConfigId: policyReviewConfigId(baseRepository),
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
