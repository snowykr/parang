import { expect, test } from "bun:test";

import { runCli, type CliDependencies, type CliIo } from "../src/cli/main.js";
import { ControlError, type ControlOperation, type ControlService } from "../src/control/protocol.js";
import type { RepositoryConfig } from "../src/config/types.js";
import { ConfigError } from "../src/config/load.js";

function fakeIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: { writeStdout: (value) => stdout.push(value), writeStderr: (value) => stderr.push(value) },
    stdout,
    stderr,
  };
}

function fakeControl(
  result: (operation: ControlOperation, input: Readonly<Record<string, unknown>>) => unknown = () => null,
) {
  const calls: { operation: ControlOperation; input: Readonly<Record<string, unknown>> }[] = [];
  const control: ControlService = {
    async execute(operation, input) {
      calls.push({ operation, input });
      return result(operation, input);
    },
  };
  return { control, calls };
}

function jsonError(output: ReturnType<typeof fakeIo>, index = 0) {
  return JSON.parse(output.stderr[index]!) as { ok: false; error: { code: string; message: string } };
}

test("global parsing preserves option adjacency and formats syntax errors without dependencies", async () => {
  const endpoint = "http://127.0.0.1:8787";
  const cases: { argv: string[]; json: boolean }[] = [
    { argv: ["repo", "update", "widget", "--enabled", "--json", "true"], json: true },
    { argv: ["repo", "update", "widget", "--enabled", "--endpoint", endpoint, "true"], json: false },
    { argv: ["repo", "update", "widget", "--enabled", "--endpoint", endpoint, "true", "--json"], json: true },
    { argv: ["status", "--endpoint"], json: false },
    { argv: ["--json", "status", "--endpoint"], json: true },
    { argv: ["status", "--endpoint", "--json"], json: true },
    { argv: ["status", "--endpoint", endpoint, "--endpoint", endpoint], json: false },
    { argv: ["status", "--endpoint", endpoint, "--endpoint", endpoint, "--json"], json: true },
    { argv: ["status", "--endpoint", endpoint, "--endpoint", "--json"], json: true },
    { argv: ["status", "--endpoint", "--", "--json"], json: false },
    { argv: ["repo", "update", "widget", "--enabled", "yes", "--json"], json: true },
    { argv: ["--json", "status", "--json"], json: true },
    { argv: ["status", "--help", "-h"], json: false },
  ];
  for (const item of cases) {
    const output = fakeIo();
    let accesses = 0;
    const dependencies: CliDependencies = {
      io: output.io,
      get control(): ControlService {
        accesses += 1;
        throw new Error("Invalid syntax must not select a control service");
      },
      createControl: () => {
        accesses += 1;
        throw new Error("Invalid syntax must not construct a control client");
      },
      loadConfig: async () => {
        accesses += 1;
        throw new Error("Invalid syntax must not load configuration");
      },
    };
    expect(await runCli(item.argv, dependencies)).toBe(2);
    expect(accesses).toBe(0);
    expect(output.stdout).toEqual([]);
    expect(output.stderr).toHaveLength(1);
    if (item.json) expect(jsonError(output).error.code).toBe("USAGE");
    else expect(output.stderr[0]).toStartWith("USAGE: ");
  }
});

test("one parser accepts globals around command paths and consumes short help flags as values", async () => {
  const endpoint = "http://127.0.0.1:8787";
  const output = fakeIo();
  const { control, calls } = fakeControl();
  const endpoints: (string | undefined)[] = [];
  const dependencies: CliDependencies = {
    io: output.io,
    createControl: (value) => {
      endpoints.push(value);
      return control;
    },
  };
  const placements = [
    ["--endpoint", endpoint, "--json", "repo", "show", "widget"],
    ["repo", "--json", "--endpoint", endpoint, "show", "widget"],
    ["repo", "show", "widget", "--endpoint", endpoint, "--json"],
    ["repo", "show", "--endpoint", endpoint, "--json", "--", "--help"],
  ];
  for (const argv of placements) expect(await runCli(argv, dependencies)).toBe(0);
  expect(endpoints).toEqual(placements.map(() => endpoint));
  expect(calls.map((call) => call.input)).toEqual([
    { id: "widget" },
    { id: "widget" },
    { id: "widget" },
    { id: "--help" },
  ]);
  expect(await runCli(["repo", "add", "acme/widget", "--id", "-h", "--json"], dependencies)).toBe(0);
  expect(calls.at(-1)).toEqual({ operation: "repo.add", input: { slug: "acme/widget", id: "-h" } });
  expect(endpoints.at(-1)).toBeUndefined();
  expect(output.stderr).toEqual([]);
  expect(output.stdout.every((line) => JSON.parse(line).ok === true)).toBeTrue();

  const before = endpoints.length;
  expect(await runCli(["--endpoint", endpoint, "repo", "update", "--help"], dependencies)).toBe(0);
  expect(await runCli(["repo", "update", "--enabled", "--help"], dependencies)).toBe(0);
  expect(endpoints).toHaveLength(before);
  expect(
    await runCli(["config", "validate", "test.toml"], {
      ...dependencies,
      loadConfig: async () => ({ repositories: [] }),
    }),
  ).toBe(0);
  expect(endpoints).toHaveLength(before);
  expect(await runCli(["status", "--endpoint", endpoint], { ...dependencies, control })).toBe(0);
  expect(endpoints).toHaveLength(before);
});

test("literal positional ids are not consumed as global flags and pagination is validated", async () => {
  const output = fakeIo();
  const { control, calls } = fakeControl();
  for (const id of ["-widget", "--help", "--json", "--endpoint", "help"]) {
    expect(await runCli(["--json", "repo", "show", "--", id], { control, io: output.io })).toBe(0);
    expect(calls.at(-1)).toEqual({ operation: "repo.show", input: { id } });
  }
  expect(
    await runCli(["review", "list", "--state", "COMPLETED", "--limit", "25", "--offset", "200"], {
      control,
      io: output.io,
    }),
  ).toBe(0);
  expect(calls.at(-1)).toEqual({ operation: "review.list", input: { state: "COMPLETED", limit: 25, offset: 200 } });
  const before = calls.length;
  for (const argv of [
    ["review", "list", "--limit", "0"],
    ["review", "list", "--limit", "501"],
    ["review", "list", "--offset", "-1"],
    ["repo", "update", "widget", "--required-ci-checks", '["CI","CI"]'],
    ["repo", "update", "widget", "--required-ci-checks", '[" CI "]'],
  ]) {
    expect(await runCli(argv, { control, io: output.io })).toBe(2);
  }
  expect(calls.length).toBe(before);
});

test("top-level and nested help expose the command contract without dependencies", async () => {
  const output = fakeIo();
  let accessed = false;
  const dependencies: CliDependencies = {
    io: output.io,
    loadConfig: async () => {
      accessed = true;
      return { repositories: [] };
    },
    startDaemon: async () => {
      accessed = true;
    },
    control: {
      async execute() {
        accessed = true;
        return null;
      },
    },
  };

  expect(await runCli([], dependencies)).toBe(0);
  expect(output.stdout[0]).toContain("Usage: parang <command>");
  expect(output.stdout[0]).toContain("review request <url>");
  expect(output.stdout[0]).toContain("runtime concurrency set <value>");
  expect(await runCli(["--help"], { io: output.io })).toBe(0);
  expect(await runCli(["help", "repo", "update"], { io: output.io })).toBe(0);
  expect(output.stdout.at(-1)).toContain("--required-ci-checks <json-array>");
  expect(output.stdout.at(-1)).toContain("parang repo update acme/widget");
  expect(output.stdout.at(-1)).toContain("[] to clear required checks");
  expect(await runCli(["review", "cancel", "--help"], { io: output.io })).toBe(0);
  expect(output.stdout.at(-1)).toContain("Copy cancellation identity from review show");
  expect(await runCli(["help", "review", "request"], { io: output.io })).toBe(0);
  expect(output.stdout.at(-1)).toContain("accepted means admitted, not completed");
  expect(output.stdout[0]).toContain("PARANG_CONTROL_TOKEN");
  expect(output.stdout[0]).toContain("https://localhost:8787");
  expect(output.stdout[0]).toContain(
    "Exit codes: 0 success, 1 FAILED, 2 USAGE, 3 NOT_FOUND, 4 CONFLICT, 5 UNAUTHORIZED or UNAVAILABLE.",
  );
  expect(await runCli(["repo", "remove", "--help"], { io: output.io })).toBe(0);
  expect(output.stdout.at(-1)).toContain("soft-disable");
  expect(accessed).toBeFalse();
  expect(output.stderr).toEqual([]);
});

test("every operational command routes exact protocol operation and payload", async () => {
  const cases: {
    readonly argv: readonly string[];
    readonly operation: ControlOperation;
    readonly input: Readonly<Record<string, unknown>>;
  }[] = [
    { argv: ["--json", "status"], operation: "status", input: {} },
    {
      argv: ["review", "request", "https://github.com/acme/widget/pull/23", "--json"],
      operation: "review.request",
      input: { url: "https://github.com/acme/widget/pull/23" },
    },
    {
      argv: ["review", "list", "--repo", "widget", "--state", "RUNNING", "--json"],
      operation: "review.list",
      input: { repositoryId: "widget", state: "RUNNING" },
    },
    { argv: ["--json", "review", "show", "job-1"], operation: "review.show", input: { jobId: "job-1" } },
    {
      argv: ["review", "cancel", "job-1", "--attempt", "2", "--json"],
      operation: "review.cancel",
      input: { jobId: "job-1", attempt: 2 },
    },
    {
      argv: ["review", "cancel", "job-2", "--queued-at", "2026-10-12T14:00:00.000Z", "--after-attempt", "0", "--json"],
      operation: "review.cancel",
      input: { jobId: "job-2", queuedAt: "2026-10-12T14:00:00.000Z", afterAttempt: 0 },
    },
    { argv: ["review", "retry", "job-3", "--json"], operation: "review.retry", input: { jobId: "job-3" } },
    { argv: ["repo", "list", "--json"], operation: "repo.list", input: {} },
    { argv: ["--json", "repo", "show", "widget"], operation: "repo.show", input: { id: "widget" } },
    { argv: ["repo", "show", "help", "--json"], operation: "repo.show", input: { id: "help" } },
    {
      argv: ["repo", "add", "acme/widget", "--id", "widget", "--default-branch", "trunk", "--json"],
      operation: "repo.add",
      input: { slug: "acme/widget", id: "widget", defaultBranch: "trunk" },
    },
    { argv: ["repo", "add", "acme/help", "--json"], operation: "repo.add", input: { slug: "acme/help" } },
    {
      argv: [
        "repo",
        "update",
        "widget",
        "--enabled",
        "true",
        "--require-passed-ci",
        "false",
        "--use-webhook",
        "true",
        "--comment-on-self-review",
        "false",
        "--ci-source",
        "graphql_status_check_rollup",
        "--required-ci-checks",
        '["CI","Lint"]',
        "--json",
      ],
      operation: "repo.update",
      input: {
        id: "widget",
        patch: {
          enabled: true,
          requirePassedCi: false,
          useWebhook: true,
          commentOnSelfReview: false,
          ciSource: "graphql_status_check_rollup",
          requiredCiChecks: ["CI", "Lint"],
        },
      },
    },
    { argv: ["repo", "remove", "widget", "--json"], operation: "repo.remove", input: { id: "widget" } },
    { argv: ["runtime", "concurrency", "get", "--json"], operation: "runtime.concurrency.get", input: {} },
    {
      argv: ["runtime", "concurrency", "set", "32", "--json"],
      operation: "runtime.concurrency.set",
      input: { value: 32 },
    },
  ];
  const output = fakeIo();
  const { control, calls } = fakeControl((operation, input) => ({ operation, input }));

  for (const item of cases) expect(await runCli(item.argv, { control, io: output.io })).toBe(0);

  expect(calls).toEqual(cases.map(({ operation, input }) => ({ operation, input })));
  expect(output.stderr).toEqual([]);
  expect(output.stdout).toHaveLength(cases.length);
  expect(output.stdout.map((line) => JSON.parse(line))).toEqual(
    cases.map(({ operation, input }) => ({ ok: true, data: { operation, input } })),
  );
  expect(output.stdout.every((line) => line.trim().split("\n").length === 1)).toBeTrue();
});

test("syntax and value validation finish before control access", async () => {
  const invalid: readonly (readonly string[])[] = [
    ["repo", "list", "--unknown", "x"],
    ["review", "list", "--repo", "widget", "--repo", "other"],
    ["review", "cancel", "job", "--attempt", "0"],
    ["review", "cancel", "job", "--queued-at", "not-a-time", "--after-attempt", "0"],
    ["review", "cancel", "job", "--queued-at", "2026-10-12T14:00:00Z"],
    ["review", "request", "not-a-url"],
    ["repo", "add", "owner-only"],
    ["repo", "update", "widget"],
    ["repo", "update", "widget", "--enabled", "yes"],
    ["repo", "update", "widget", "--required-ci-checks", "[1]"],
    ["repo", "update", "widget", "--required-ci-checks", "not-json"],
    ["runtime", "concurrency", "set", "33"],
    ["runtime", "concurrency", "set", "1.5"],
    ["status", "unexpected"],
    ["status", "--json", "--json"],
  ];
  const output = fakeIo();
  const { control, calls } = fakeControl();

  for (const argv of invalid) {
    expect(await runCli([...argv, "--json"], { control, io: output.io })).toBe(2);
  }

  expect(calls).toEqual([]);
  expect(output.stdout).toEqual([]);
  expect(output.stderr).toHaveLength(invalid.length);
  for (const line of output.stderr) expect(JSON.parse(line).error.code).toBe("USAGE");
});

test("JSON and human output modes and protocol error exit codes are stable", async () => {
  const human = fakeIo();
  const { control } = fakeControl(() => ({ state: "ready" }));
  expect(await runCli(["status"], { control, io: human.io })).toBe(0);
  expect(human.stdout[0]).toBe('{\n  "state": "ready"\n}\n');

  const jsonOutput = fakeIo();
  expect(await runCli(["status", "--json"], { control, io: jsonOutput.io })).toBe(0);
  expect(jsonOutput.stdout).toEqual(['{"ok":true,"data":{"state":"ready"}}\n']);

  const errors: readonly ["USAGE" | "NOT_FOUND" | "CONFLICT" | "UNAUTHORIZED" | "UNAVAILABLE" | "FAILED", number][] = [
    ["USAGE", 2],
    ["NOT_FOUND", 3],
    ["CONFLICT", 4],
    ["UNAUTHORIZED", 5],
    ["UNAVAILABLE", 5],
    ["FAILED", 1],
  ];
  for (const [code, exitCode] of errors) {
    const output = fakeIo();
    const failingControl: ControlService = {
      async execute() {
        throw new ControlError(code, `failure ${code}`);
      },
    };
    expect(await runCli(["status", "--json"], { control: failingControl, io: output.io })).toBe(exitCode);
    expect(jsonError(output)).toEqual({ ok: false, error: { code, message: `failure ${code}` } });
    expect(output.stdout).toEqual([]);
  }

  const unavailable = fakeIo();
  expect(await runCli(["status", "--json"], { io: unavailable.io })).toBe(5);
  expect(jsonError(unavailable).error.code).toBe("UNAVAILABLE");
});

test("local daemon, worker, and config validation remain independent from control", async () => {
  const output = fakeIo();
  const started: string[] = [];
  let loadedPath: string | undefined;
  const configuredRepository: RepositoryConfig = {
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
  const dependencies: CliDependencies = {
    io: output.io,
    startDaemon: async (path) => {
      started.push(`daemon:${path}`);
    },
    startReviewWorker: async (path) => {
      started.push(`worker:${path}`);
    },
    loadConfig: async (path) => {
      loadedPath = path;
      return { repositories: [configuredRepository, { ...configuredRepository, id: "other" }] };
    },
  };
  expect(await runCli(["daemon"], dependencies)).toBe(0);
  expect(await runCli(["review-worker"], dependencies)).toBe(0);
  expect(started).toEqual([
    `daemon:${process.env.PARANG_CONFIG_PATH ?? "/etc/parang/config.toml"}`,
    `worker:${process.env.PARANG_CONFIG_PATH ?? "/etc/parang/config.toml"}`,
  ]);
  expect(await runCli(["config", "validate", "custom.toml"], dependencies)).toBe(0);
  expect(loadedPath).toBe("custom.toml");
  expect(JSON.parse(output.stdout[0]!)).toEqual({ valid: true, repositories: 2 });
  expect(await runCli(["review-worker", "extra"], dependencies)).toBe(2);
  expect(started).toHaveLength(2);

  const invalidConfig = fakeIo();
  expect(
    await runCli(["config", "validate", "bad.toml", "--json"], {
      io: invalidConfig.io,
      loadConfig: async () => {
        throw new ConfigError("invalid config");
      },
    }),
  ).toBe(2);
  expect(jsonError(invalidConfig)).toEqual({ ok: false, error: { code: "USAGE", message: "invalid config" } });
});
