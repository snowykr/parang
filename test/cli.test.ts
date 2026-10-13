import { expect, test } from "bun:test";

import {
  createProductionRepositoryCliApiFromEnvironment,
  runCli,
  type CliIo,
  type RepositoryCliApi,
} from "../src/cli/main.js";
import { createProductionRepositoryCliApi } from "../src/cli/repository-api.js";
import { seedRepositoryPolicies } from "../src/cli/daemon/run.js";
import type { ParangConfig, RepositoryConfig } from "../src/config/types.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { getPullRequestRestChecks } from "../src/github-user/gh-gateway-pr.js";
import type { GhGateway, PullRequestCheck } from "../src/github-user/gh-gateway.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { makeDescriptionSnapshotKey, publicationMarkerV2 } from "../src/storage/repository-types.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { ciAuthorizationFingerprint } from "../src/runtime/production-command.js";
import type { CommandRunner } from "../src/github-user/types.js";

function fakeIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: { writeStdout: (value) => stdout.push(value), writeStderr: (value) => stderr.push(value) },
    stdout,
    stderr,
  };
}

const repository: RepositoryConfig = {
  id: "widget",
  provider: "github",
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  useWebhook: false,
  ciSource: "rest_check_runs",
  requirePassedCi: true,
  requiredCiChecks: [],
  commentOnSelfReview: true,
};

function productionCliRequestFixture(checks: readonly PullRequestCheck[], requirePassedCi = false) {
  const database = new ParangDatabase(":memory:");
  const configuredRepository: RepositoryConfig = { ...repository, requirePassedCi };
  const config: ParangConfig = { providers: {}, repositories: [configuredRepository] };
  const repositories = new Repositories(database);
  seedRepositoryPolicies(config, repositories);
  const headSha = "a".repeat(40);
  const baseSha = "b".repeat(40);
  const gateway = {
    getPullRequest: async () => ({
      number: 7,
      headRefOid: headSha,
      baseRefOid: baseSha,
      baseRefName: "main",
      title: "CI observation",
      body: "Manual request shares exact-head evidence.",
      authorLogin: "author",
      requestedReviewers: [],
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
    }),
    getPullRequestChecks: async () => checks,
  } as unknown as GhGateway;
  const api = createProductionRepositoryCliApi({ config, repositories, gateway, webhookUrl: "", webhookSecret: "" });
  return {
    database,
    repositories,
    api,
    repository: configuredRepository,
    storedRepository: repositories.getEnabledRepository(configuredRepository.id)!,
    headSha,
    baseSha,
  };
}

test("internal review-worker CLI routes without repository API and rejects arguments", async () => {
  const output = fakeIo();
  const paths: string[] = [];
  const dependencies = {
    io: output.io,
    startReviewWorker: async (path: string) => {
      paths.push(path);
    },
  };
  expect(await runCli(["review-worker"], dependencies)).toBe(0);
  expect(paths).toEqual([process.env.PARANG_CONFIG_PATH ?? "/etc/parang/config.toml"]);
  expect(await runCli(["review-worker", "start"], dependencies)).toBe(2);
  expect(await runCli(["review-worker", "--config", "other.toml"], dependencies)).toBe(2);
  expect(paths).toHaveLength(1);
  expect(output.stdout).toEqual([]);
  expect(output.stderr.map((line) => JSON.parse(line).error.code)).toEqual(["USAGE", "USAGE"]);
});

test("CLI drives repository lifecycle with JSON output through an injected API", async () => {
  const state = new Map<string, RepositoryConfig>();
  const calls: string[] = [];
  const api: RepositoryCliApi = {
    add: (item) => {
      calls.push(`add:${item.id}`);
      state.set(item.id, item);
    },
    remove: (id) => {
      calls.push(`remove:${id}`);
      return state.delete(id);
    },
    list: () => {
      calls.push("list");
      return [...state.values()];
    },
    status: (id) => {
      calls.push(`status:${id ?? "all"}`);
      return { id, count: state.size };
    },
  };
  const output = fakeIo();
  const dependencies = { repositories: api, io: output.io };

  expect(
    await runCli(
      [
        "repo",
        "add",
        "--id",
        "widget",
        "--provider",
        "github",
        "--external-id",
        "acme/widget",
        "--owner",
        "acme",
        "--name",
        "widget",
        "--default-branch",
        "main",
        "--enabled",
        "true",
      ],
      dependencies,
    ),
  ).toBe(0);
  expect(await runCli(["repo", "list"], dependencies)).toBe(0);
  expect(await runCli(["repo", "status", "widget"], dependencies)).toBe(0);
  expect(await runCli(["repo", "remove", "widget"], dependencies)).toBe(0);

  expect(calls).toEqual(["add:widget", "list", "status:widget", "remove:widget"]);
  expect(output.stderr).toEqual([]);
  expect(output.stdout.map((line) => JSON.parse(line))).toEqual([
    { added: repository },
    { repositories: [repository] },
    { status: { id: "widget", count: 1 } },
    { removed: "widget" },
  ]);
});

test("CLI refuses malformed lifecycle input without calling the repository API", async () => {
  const output = fakeIo();
  let called = false;
  const api: RepositoryCliApi = {
    add: () => {
      called = true;
    },
    remove: () => {
      called = true;
      return true;
    },
    list: () => {
      called = true;
      return [];
    },
    status: () => {
      called = true;
      return {};
    },
  };

  expect(await runCli(["repo", "add", "--id", "widget"], { repositories: api, io: output.io })).toBe(2);
  expect(called).toBeFalse();
  expect(output.stdout).toEqual([]);
  expect(output.stderr.map((line) => JSON.parse(line))).toEqual([
    { error: { code: "USAGE", message: "--provider is required" } },
  ]);
});
test("CLI persists formal-review repository lifecycle configuration", async () => {
  let added: RepositoryConfig | undefined;
  const output = fakeIo();
  const api: RepositoryCliApi = {
    add: (item) => {
      added = item;
    },
    remove: () => false,
    list: () => [],
    status: () => ({}),
  };
  expect(
    await runCli(
      [
        "repo",
        "add",
        "--id",
        "widget-review",
        "--provider",
        "github",
        "--external-id",
        "acme/widget",
        "--owner",
        "acme",
        "--name",
        "widget",
        "--default-branch",
        "main",
        "--enabled",
        "true",
        "--comment-on-self-review",
        "false",
      ],
      { repositories: api, io: output.io },
    ),
  ).toBe(0);
  expect(added).toMatchObject({ id: "widget-review", commentOnSelfReview: false });
  expect(output.stderr).toEqual([]);
});
test("CLI production repository lifecycle uses an injected GitHub USER runner and durable state", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const calls: string[][] = [];
    const runner: CommandRunner = async ({ args }) => {
      calls.push([...args]);
      const endpoint = args[1];
      if (endpoint === "user") return { exitCode: 0, stdout: JSON.stringify({ login: "owner" }), stderr: "" };
      if (endpoint === "repos/acme/widget")
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            default_branch: "main",
            allow_squash_merge: true,
            allow_merge_commit: false,
            allow_rebase_merge: false,
          }),
          stderr: "",
        };
      if (endpoint?.includes("/permission"))
        return { exitCode: 0, stdout: JSON.stringify({ permission: "admin" }), stderr: "" };
      if (endpoint?.endsWith("/protection"))
        return { exitCode: 0, stdout: JSON.stringify({ required_status_checks: { contexts: ["CI"] } }), stderr: "" };
      if (endpoint?.includes("/rules/branches/")) return { exitCode: 0, stdout: "[[]]", stderr: "" };
      if (endpoint?.includes("/hooks?") && args.includes("GET"))
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            [{ id: 7, config: { url: "https://parang.example/webhook" }, events: ["pull_request"] }],
          ]),
          stderr: "",
        };
      if (endpoint?.endsWith("/hooks/7") && args.includes("PATCH"))
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            id: 7,
            active: true,
            config: { url: "https://parang.example/webhook" },
            events: ["pull_request"],
          }),
          stderr: "",
        };
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const config: ParangConfig = { providers: {}, repositories: [] };
    const repositories = new Repositories(database);
    const api = createProductionRepositoryCliApiFromEnvironment(
      config,
      repositories,
      {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_GITHUB_USER_LOGIN: "owner",
        PARANG_GITHUB_WEBHOOK_URL: "https://parang.example/webhook",
        PARANG_GITHUB_WEBHOOK_SECRET: "secret",
      },
      runner,
    );
    const output = fakeIo();
    const dependencies = { repositories: api, io: output.io };
    expect(
      await runCli(
        [
          "repo",
          "add",
          "--id",
          "widget",
          "--provider",
          "github",
          "--external-id",
          "acme/widget",
          "--owner",
          "acme",
          "--name",
          "widget",
          "--default-branch",
          "main",
          "--enabled",
          "true",
          "--use-webhook",
          "true",
        ],
        dependencies,
      ),
    ).toBe(0);
    const added = repositories.getEnabledRepository("widget")!;
    if (added.reviewConfigId === undefined) throw new Error("repository add did not populate review policy identity");
    const digest = gjcReviewPolicyDigest();
    expect(added).toMatchObject({ policyDigest: digest });
    const listed = await api.list();
    expect(listed).toMatchObject([{ policyDigest: digest }]);
    await api.ensureWebhookEvents!(listed[0]!);
    expect(repositories.getEnabledRepository("widget")).toMatchObject({ policyDigest: digest });
    expect(await runCli(["repo", "status", "widget"], dependencies)).toBe(0);
    expect(await runCli(["repo", "remove", "widget"], dependencies)).toBe(0);
    expect(calls.some((args) => args.includes("--input"))).toBeTrue();
    expect(calls.some((args) => args.includes("PATCH"))).toBeTrue();
    expect(calls.some((args) => args.includes("DELETE"))).toBeTrue();
    expect(output.stderr).toEqual([]);
  } finally {
    database.close();
  }
});
test("new CLI instances retain SQLite lifecycle changes rather than TOML repository defaults", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const first = new Repositories(database);
    const firstApi: RepositoryCliApi = {
      add: (item) => first.upsertRepository(item),
      remove: (id) => first.removeRepository(id),
      list: () => first.listRepositories().map(() => repository),
      status: (id) => first.repositoryStatus(id),
    };
    expect(
      await runCli(
        [
          "repo",
          "add",
          "--id",
          "widget",
          "--provider",
          "github",
          "--external-id",
          "acme/widget",
          "--owner",
          "acme",
          "--name",
          "widget",
          "--default-branch",
          "main",
          "--enabled",
          "true",
        ],
        { repositories: firstApi, io: fakeIo().io },
      ),
    ).toBe(0);

    const second = new Repositories(database);
    const secondApi: RepositoryCliApi = {
      add: (item) => second.upsertRepository(item),
      remove: (id) => second.removeRepository(id),
      list: () => second.listRepositories().map(() => repository),
      status: (id) => second.repositoryStatus(id),
    };
    const output = fakeIo();
    expect(await runCli(["repo", "list"], { repositories: secondApi, io: output.io })).toBe(0);
    expect(JSON.parse(output.stdout[0]!)).toEqual({ repositories: [repository] });
    expect(await runCli(["repo", "remove", "widget"], { repositories: secondApi, io: output.io })).toBe(0);
    expect(second.listEnabledRepositories()).toEqual([]);
  } finally {
    database.close();
  }
});

test("production CLI request persists running CI independently of manual admission and publication authority", async () => {
  const checks: readonly PullRequestCheck[] = [
    { name: "Unit tests", state: "FAILURE", bucket: "fail", link: null, workflow: null, running: false },
    { name: "Integration tests", state: "IN_PROGRESS", bucket: "pending", link: null, workflow: null, running: true },
  ];
  const fixture = productionCliRequestFixture(checks);
  try {
    const description = createDescriptionObservationV1({
      title: "CI observation",
      body: "Manual request shares exact-head evidence.",
    });

    expect(await fixture.api.requestReview!("https://github.com/acme/widget/pull/7")).toEqual({ review: "accepted" });

    const expectedAuthorizationFingerprint = ciAuthorizationFingerprint(
      fixture.repository,
      fixture.headSha,
      fixture.baseSha,
      checks,
    );
    const snapshot = fixture.database.sqlite
      .query<
        {
          head_sha: string;
          status: string;
          running: number;
          authorization_fingerprint: string | null;
          review_config_id: string | null;
          policy_digest: string | null;
        },
        []
      >(
        "SELECT head_sha, status, running, authorization_fingerprint, review_config_id, policy_digest FROM ci_snapshots ORDER BY rowid DESC LIMIT 1",
      )
      .get();
    expect(snapshot).toMatchObject({
      head_sha: fixture.headSha,
      status: "FAILED",
      running: 1,
      authorization_fingerprint: expectedAuthorizationFingerprint,
      review_config_id: fixture.storedRepository.reviewConfigId,
      policy_digest: gjcReviewPolicyDigest(),
    });

    const manualCard = fixture.repositories.dashboardStatus().cards?.find((card) => card.pullRequestNumber === 7);
    expect(manualCard).toMatchObject({ kind: "QUEUED", gate: { kind: "NONE" }, ciBypass: true });
    expect(manualCard).not.toHaveProperty("ciObservation");

    const descriptionSnapshotKey = makeDescriptionSnapshotKey({
      repositoryId: fixture.repository.id,
      pullRequestNumber: 7,
      headSha: fixture.headSha,
      baseSha: fixture.baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
    });
    const automaticPublication = {
      channel: "ci_failure" as const,
      repositoryId: fixture.repository.id,
      pullRequestNumber: 7,
      headSha: fixture.headSha,
      baseSha: fixture.baseSha,
      verdict: "APPROVED" as const,
      evidenceEpoch: "e".repeat(64),
      reviewConfigId: fixture.storedRepository.reviewConfigId!,
      policyDigest: gjcReviewPolicyDigest(),
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      descriptionSnapshotKey,
    };
    const pendingPublication = fixture.repositories.materializePublicationIntentV2({
      ...automaticPublication,
      body: `Automatic CI publication\n${publicationMarkerV2(automaticPublication)}`,
    });
    expect(
      fixture.database.sqlite
        .query<{ state: string; owner_job_id: string | null; owner_job_epoch: string | null }, [string]>(
          `SELECT intent.state, action.owner_job_id, action.owner_job_epoch
           FROM review_publication_intents AS intent
           JOIN action_reservations AS action ON action.publication_intent_id = intent.id
           WHERE intent.id = ?`,
        )
        .get(pendingPublication.intentId),
    ).toEqual({ state: "PENDING", owner_job_id: null, owner_job_epoch: null });

    fixture.repositories.clearReviewRequest(fixture.repository.id, 7, "review_request_removed", fixture.headSha);
    expect(fixture.repositories.listOpenReviewRequests(fixture.repository.id)).toEqual([]);
    const retainedCard = fixture.repositories.dashboardStatus().cards?.find((card) => card.pullRequestNumber === 7);
    expect(retainedCard).toMatchObject({
      kind: "QUEUED",
      publicationState: "PENDING",
      ciObservation: { status: "FAILED", running: true, requirePassedCi: false, policyCurrent: true },
    });
    expect(retainedCard).not.toHaveProperty("ciBypass");
  } finally {
    fixture.database.close();
  }
});

test("optional manual CLI retains needs-human check evidence without treating the marker as authority", async () => {
  const scenarios: readonly {
    readonly check: PullRequestCheck;
    readonly status: "PENDING" | "FAILED";
    readonly running: number;
  }[] = [
    {
      status: "PENDING",
      running: 1,
      check: {
        name: "External approval",
        state: "IN_PROGRESS",
        bucket: "pending",
        link: null,
        workflow: null,
        running: true,
        needsHuman: true,
      },
    },
    {
      status: "FAILED",
      running: 0,
      check: {
        name: "External approval",
        state: "FAILURE",
        bucket: "fail",
        link: null,
        workflow: null,
        running: false,
        needsHuman: true,
      },
    },
  ];
  for (const scenario of scenarios) {
    const fixture = productionCliRequestFixture([scenario.check]);
    try {
      expect(await fixture.api.requestReview!("https://github.com/acme/widget/pull/7")).toEqual({ review: "accepted" });
      const snapshot = fixture.database.sqlite
        .query<{ status: string; running: number; authorization_fingerprint: string | null }, []>(
          "SELECT status, running, authorization_fingerprint FROM ci_snapshots ORDER BY rowid DESC LIMIT 1",
        )
        .get();
      expect(snapshot).toEqual({
        status: scenario.status,
        running: scenario.running,
        authorization_fingerprint: ciAuthorizationFingerprint(fixture.repository, fixture.headSha, fixture.baseSha, [
          scenario.check,
        ]),
      });
    } finally {
      fixture.database.close();
    }
  }
});

test("strict manual CLI rejects failed checks carrying needs-human names or flags", async () => {
  const passed: PullRequestCheck = {
    name: "Lint",
    state: "SUCCESS",
    bucket: "pass",
    link: null,
    workflow: null,
    running: false,
  };
  for (const marker of [{ name: "Tests needs-human" }, { name: "Tests", needsHuman: true }] as const) {
    const failed: PullRequestCheck = {
      ...marker,
      state: "FAILURE",
      bucket: "fail",
      link: null,
      workflow: null,
      running: false,
    };
    const fixture = productionCliRequestFixture([passed, failed], true);
    try {
      expect(await fixture.api.requestReview!("https://github.com/acme/widget/pull/7")).toEqual({ review: "stale" });
      expect(fixture.database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 0 });
      expect(fixture.database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({ count: 0 });
    } finally {
      fixture.database.close();
    }
  }
  const fixture = productionCliRequestFixture([passed], true);
  try {
    expect(await fixture.api.requestReview!("https://github.com/acme/widget/pull/7")).toEqual({ review: "accepted" });
  } finally {
    fixture.database.close();
  }
});

test("REST needs-human annotation cannot exempt a failed GitHub Actions check from manual admission", async () => {
  const headSha = "a".repeat(40);
  const baseSha = "b".repeat(40);
  const checks = await getPullRequestRestChecks(
    async (args) => {
      let response: unknown;
      if (args[0] === "pr" && args[1] === "view") {
        response = {
          number: 7,
          author: { login: "author" },
          reviewRequests: [],
          headRefOid: headSha,
          baseRefOid: baseSha,
          baseRefName: "main",
          title: "PR",
          body: "body",
          state: "OPEN",
          isDraft: false,
          mergeable: "MERGEABLE",
        };
      } else if (args[0] === "api" && args[1]?.includes("/annotations?")) {
        response = [{ title: null, message: "needs-human", raw_details: null }];
      } else if (args[0] === "api" && args[1]?.includes("/check-runs?")) {
        response = {
          total_count: 2,
          check_runs: [
            {
              id: 1,
              name: "Tests",
              status: "COMPLETED",
              conclusion: "FAILURE",
              started_at: "2026-10-13T05:00:00Z",
              details_url: null,
              html_url: null,
              app: { slug: "github-actions" },
              output: { annotations_count: 1 },
            },
            {
              id: 2,
              name: "Lint",
              status: "COMPLETED",
              conclusion: "SUCCESS",
              started_at: "2026-10-13T05:00:00Z",
              details_url: null,
              html_url: null,
              app: { slug: "github-actions" },
            },
          ],
        };
      } else throw new Error(`Unexpected gateway read: ${args.join(" ")}`);
      return { exitCode: 0, stdout: JSON.stringify(response), stderr: "" };
    },
    { owner: "acme", repo: "widget", number: 7 },
    headSha,
  );
  expect(checks.find((check) => check.name === "Tests")).toMatchObject({ bucket: "fail", needsHuman: true });
  const fixture = productionCliRequestFixture(checks, true);
  try {
    expect(await fixture.api.requestReview!("https://github.com/acme/widget/pull/7")).toEqual({ review: "stale" });
    expect(fixture.database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 0 });
  } finally {
    fixture.database.close();
  }
});
