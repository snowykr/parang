import { expect, test } from "bun:test";

import {
  createProductionRepositoryCliApiFromEnvironment,
  runCli,
  type CliIo,
  type RepositoryCliApi,
} from "../src/cli/main.js";
import type { ParangConfig, RepositoryConfig } from "../src/config/types.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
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
    const headSha = "a".repeat(40);
    repositories.upsertReviewRequest({ repositoryId: "widget", pullRequestNumber: 7, headSha, source: "poll" });
    for (const [status, kind] of [
      ["PASSED", "REQUESTED_AWAITING_ADMISSION"],
      ["FAILED", "CI_BLOCKED"],
    ] as const) {
      repositories.recordCiSnapshot("widget", 7, headSha, status, undefined, false, undefined, {
        reviewConfigId: added.reviewConfigId,
        policyDigest: digest,
      });
      expect(repositories.dashboardStatus().cards).toMatchObject([{ kind }]);
    }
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
