import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createControlClient } from "../src/cli/control-client.js";
import { portFromEnvironment, requiredEnvironment } from "../src/cli/daemon/process.js";
import { createDashboardControls, reconcileRepositoryPolicies, runDaemon } from "../src/cli/daemon/run.js";
import { createLocalControlService } from "../src/cli/local-control.js";
import { type CliDependencies, type CliIo, runCli } from "../src/cli/main.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import {
  createProductionRepositoryCliApi,
  createProductionRepositoryCliApiFromEnvironment,
  createRepositoryHostBindingCliApi,
  policyRepository,
  type RepositoryCliApi,
  type RepositoryHostBindingCliApi,
} from "../src/cli/repository-api.js";
import { ConfigError, loadConfigText, parseConfig } from "../src/config/load.js";
import type { ParangConfig, RepositoryConfig } from "../src/config/types.js";
import { createEnvironmentControls } from "../src/control/environments.js";
import {
  ControlError,
  type ControlOperation,
  type ControlReviewReader,
  type ControlService,
} from "../src/control/protocol.js";
import { createControlService } from "../src/control/service.js";
import type { GhGateway, PullRequestCheck } from "../src/github-user/gh-gateway.js";
import { getPullRequestGraphQlChecks, getPullRequestRestChecks } from "../src/github-user/gh-gateway-pr.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import type { CommandRunner } from "../src/github-user/types.js";
import { createControlHandler } from "../src/http/control.js";
import { createDashboardHandler, type DashboardControl } from "../src/http/dashboard.js";
import { parseComputeEnvironmentMutation } from "../src/http/dashboard-environments.js";
import { StructuredLogger } from "../src/observability/logger.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { ciAuthorizationFingerprint, evaluateCi } from "../src/runtime/production-command.js";
import { ComputeEnvironmentStore } from "../src/storage/compute-environments.js";
import { createControlReviewReader } from "../src/storage/control-reviews.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  type LegacyPublicationPublisherAttestationRequestV2,
  type LegacyRepositoryHostBindingRequestV1,
  makeDescriptionSnapshotKey,
  publicationActionKeyV2,
  publicationBodyDigestV2,
  publicationMarkerV2,
} from "../src/storage/repository-types.js";
import { ciProof, ciRollupChecks } from "./fixtures/ci-rollup.js";
import { markLocalReady, setLocalLaneLimit } from "./fixtures/compute-environment.js";
import { recordCurrentCiSnapshot, seedRepositories } from "./fixtures/repositories.js";
import { testTls } from "./fixtures/tls.js";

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
  return JSON.parse(output.stderr[index]!) as {
    ok: false;
    error: { code: string; message: string; diagnosticId?: string };
  };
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
      loadConfig: async () => ({}),
    }),
  ).toBe(0);
  expect(endpoints).toHaveLength(before);
  expect(await runCli(["status", "--endpoint", endpoint], { ...dependencies, control })).toBe(0);
  expect(endpoints).toHaveLength(before);
});

test("unknown-result acknowledgement parses only a positive safe attempt and cannot combine acknowledgements", async () => {
  const output = fakeIo();
  const { control, calls } = fakeControl();
  for (const value of ["0", "-1", "1.5", "9007199254740992", "abc", "01"]) {
    expect(
      await runCli(["review", "retry", "job", "--ack-unknown-result", value, "--json"], { control, io: output.io }),
    ).toBe(2);
  }
  expect(
    await runCli(["review", "retry", "job", "--ack-unknown-result", "1", "--unresolved-post", "--json"], {
      control,
      io: output.io,
    }),
  ).toBe(2);
  expect(calls).toEqual([]);
  expect(await runCli(["review", "retry", "--help"], { control, io: output.io })).toBe(0);
  expect(output.stdout.at(-1)).toContain("check GitHub");
  expect(output.stdout.at(-1)).toContain("duplicate computation");
  expect(output.stdout.at(-1)).toContain("physical execution has drained");
});

test("retry acknowledgement forwards the held job and user-supplied attempt despite a newer card", async () => {
  const headSha = "a".repeat(40);
  const job = { id: "job", repositoryId: "repo", pullRequestNumber: 1, headSha, latestAttempt: { number: 3 } };
  let newest = job;
  const calls: unknown[][] = [];
  let outcome: "requeued" | "blocked_stale" = "requeued";
  const controls = {
    retry: (...args: unknown[]) => {
      calls.push(args);
      return outcome;
    },
  } as unknown as DashboardControl;
  const reviews = { get: () => job, list: () => [newest] } as unknown as ControlReviewReader;
  const service = createControlService(controls, {} as RepositoryCliApi, reviews);
  expect(await service.execute("review.retry", { jobId: "job" })).toEqual({ outcome: "requeued" });
  expect(await service.execute("review.retry", { jobId: "job", unknownResultAttempt: 3 })).toEqual({
    outcome: "requeued",
  });
  expect(calls).toEqual([
    ["job", undefined],
    ["job", undefined, { headSha, attempt: 3 }],
  ]);
  for (const unknownResultAttempt of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "3"]) {
    await expect(service.execute("review.retry", { jobId: "job", unknownResultAttempt })).rejects.toMatchObject({
      code: "USAGE",
    });
  }
  await expect(
    service.execute("review.retry", { jobId: "job", unknownResultAttempt: 3, unresolvedPost: true }),
  ).rejects.toMatchObject({ code: "USAGE" });
  await expect(service.execute("review.retry", { jobId: "job", unknownResultAttempt: 2 })).rejects.toMatchObject({
    code: "CONFLICT",
  });
  newest = { ...job, id: "newer" };
  expect(await service.execute("review.retry", { jobId: "job", unknownResultAttempt: 3 })).toEqual({
    outcome: "requeued",
  });
  newest = { ...job, headSha: "b".repeat(40) };
  expect(await service.execute("review.retry", { jobId: "job", unknownResultAttempt: 3 })).toEqual({
    outcome: "requeued",
  });
  expect(calls).toHaveLength(4);
  newest = job;
  outcome = "blocked_stale";
  await expect(service.execute("review.retry", { jobId: "job", unknownResultAttempt: 3 })).rejects.toMatchObject({
    code: "CONFLICT",
  });
  expect(calls.at(-1)).toEqual(["job", undefined, { headSha, attempt: 3 }]);
});

test("checkout BLOCKED is a public review filter without becoming cancellation", async () => {
  const output = fakeIo();
  const { control, calls } = fakeControl();
  expect(await runCli(["review", "list", "--state", "BLOCKED", "--json"], { control, io: output.io })).toBe(0);
  expect(calls).toEqual([{ operation: "review.list", input: { state: "BLOCKED" } }]);
  for (const state of ["CONFLICTING", "blocked", " BLOCKED", "BLOCKED "]) {
    expect(await runCli(["review", "list", "--state", state, "--json"], { control, io: output.io })).toBe(2);
  }
  expect(calls).toEqual([{ operation: "review.list", input: { state: "BLOCKED" } }]);
});

test("review show, list and status expose read-only pre-POST publication classification in both output modes", async () => {
  type Job = {
    readonly id: string;
    readonly state: string;
    readonly publicationState?: string;
    readonly publication: {
      readonly id: string;
      readonly state: string;
      readonly target: string | null;
      readonly verdict: string;
      readonly prePostDisposition?: "LIVE" | "SUPERSEDED_PRE_POST" | "UNKNOWN";
    };
  };
  const jobs: readonly Job[] = [
    {
      id: "job-live",
      state: "RUNNING",
      publicationState: "PENDING",
      publication: {
        id: "action-live",
        state: "PENDING",
        target: null,
        verdict: "APPROVED",
        prePostDisposition: "LIVE",
      },
    },
    {
      id: "job-old",
      state: "CANCELLED",
      publication: {
        id: "action-old",
        state: "PENDING",
        target: null,
        verdict: "APPROVED",
        prePostDisposition: "SUPERSEDED_PRE_POST",
      },
    },
    {
      id: "job-unknown",
      state: "CANCELLED",
      publicationState: "PENDING",
      publication: {
        id: "action-unknown",
        state: "PENDING",
        target: null,
        verdict: "APPROVED",
        prePostDisposition: "UNKNOWN",
      },
    },
    {
      id: "job-unclassified",
      state: "CANCELLED",
      publicationState: "PENDING",
      publication: {
        id: "action-unclassified",
        state: "PENDING",
        target: null,
        verdict: "APPROVED",
      },
    },
    {
      id: "job-confirmed",
      state: "COMPLETED",
      publicationState: "COMPLETED",
      publication: {
        id: "action-confirmed",
        state: "CONFIRMED",
        target: "formal_review",
        verdict: "APPROVED",
      },
    },
  ];
  const status = {
    repositoryId: "repo",
    repository: "acme/widget",
    pullRequestNumber: 7,
    pullRequestUrl: "https://github.com/acme/widget/pull/7",
    registration: "registered",
    freshness: "local_observation_not_live",
    remoteAccess: "not_checked",
    disposition: "active",
    observedHead: {
      sha: "b".repeat(40),
      observedAt: "2026-10-12T14:00:00.000Z",
      source: "request_observation",
    },
    currentJob: jobs[0]!,
    latestJob: jobs[3]!,
    history: { limit: 20, offset: 0, jobs, hasMore: false },
  };
  const { control, calls } = fakeControl((operation, input) => {
    if (operation === "review.show") return jobs.find((job) => job.id === input.jobId);
    if (operation === "review.list") return jobs;
    if (operation === "review.status") return status;
    return null;
  });
  const run = async (argv: readonly string[]) => {
    const output = fakeIo();
    expect(await runCli(argv, { control, io: output.io })).toBe(0);
    expect(output.stderr).toEqual([]);
    return output.stdout[0]!;
  };

  expect(await run(["review", "list"])).toBe(`${JSON.stringify(jobs, null, 2)}\n`);
  const listed = JSON.parse(await run(["review", "list", "--json"])) as { ok: true; data: typeof jobs };
  expect(listed).toEqual({ ok: true, data: jobs });
  expect(listed.data.map((job) => job.publication.prePostDisposition ?? null)).toEqual([
    "LIVE",
    "SUPERSEDED_PRE_POST",
    "UNKNOWN",
    null,
    null,
  ]);
  expect(listed.data[1]).not.toHaveProperty("publicationState");
  expect(listed.data[1]!.publication.state).toBe("PENDING");
  expect(listed.data[0]!.publicationState).toBe("PENDING");
  expect(listed.data[2]!.publicationState).toBe("PENDING");
  // An unclassifiable PENDING pair stays PENDING with no disposition label.
  expect(listed.data[3]!.publicationState).toBe("PENDING");
  expect(listed.data[3]!.publication.state).toBe("PENDING");
  expect(listed.data[3]!.publication).not.toHaveProperty("prePostDisposition");
  expect(listed.data[4]!.publicationState).toBe("COMPLETED");
  expect(listed.data[4]!.publication).not.toHaveProperty("prePostDisposition");

  for (const job of jobs) {
    expect(await run(["review", "show", job.id])).toBe(`${JSON.stringify(job, null, 2)}\n`);
    const shown = JSON.parse(await run(["review", "show", job.id, "--json"])) as { ok: true; data: typeof job };
    expect(shown).toEqual({ ok: true, data: job });
  }

  const statusUrl = "https://github.com/acme/widget/pull/7";
  expect(await run(["review", "status", statusUrl])).toBe(`${JSON.stringify(status, null, 2)}\n`);
  const statusJson = JSON.parse(await run(["review", "status", statusUrl, "--json"])) as {
    ok: true;
    data: typeof status;
  };
  expect(statusJson).toEqual({ ok: true, data: status });
  expect(statusJson.data.currentJob.publication.prePostDisposition).toBe("LIVE");
  expect(statusJson.data.latestJob.publicationState).toBe("PENDING");
  expect(statusJson.data.latestJob.publication).not.toHaveProperty("prePostDisposition");
  expect(statusJson.data.history.jobs.map((job) => job.publication.prePostDisposition ?? null)).toEqual([
    "LIVE",
    "SUPERSEDED_PRE_POST",
    "UNKNOWN",
    null,
    null,
  ]);
  expect(calls.at(-1)).toEqual({ operation: "review.status", input: { url: statusUrl } });

  for (const argv of [
    ["review", "list", "--help"],
    ["review", "show", "--help"],
    ["review", "status", "--help"],
  ]) {
    const help = await run(argv);
    expect(help).toContain("prePostDisposition");
    expect(help).toContain("SUPERSEDED_PRE_POST");
    expect(help).toContain("publicationState");
    expect(help).toContain("omits prePostDisposition");
    expect(help).toContain("not evidence of actionable work");
    expect(help).toContain("cleared");
  }
});

test("review status help documents blocked disposition without accessing the daemon", async () => {
  const output = fakeIo();
  const { control, calls } = fakeControl();
  expect(await runCli(["review", "status", "--help"], { control, io: output.io })).toBe(0);
  expect(output.stdout.at(-1)).toContain(
    "Distinguishes never_seen, registered_no_review, stale_head, ambiguous_head, active, queued, completed, failed, stopped and blocked.",
  );
  expect(output.stdout.at(-1)).toContain("never fetches GitHub, registers repositories or admits reviews");
  expect(output.stdout.at(-1)).toContain("--inspect-ci");
  expect(calls).toEqual([]);
  expect(output.stderr).toEqual([]);
});

test("literal positional ids are not consumed as global flags and pagination is validated", async () => {
  const output = fakeIo();
  const { control, calls } = fakeControl();
  for (const id of ["-widget", "--help", "--json", "--endpoint", "--version", "help"]) {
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
      return {};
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
  expect(output.stdout[0]).toContain("env list");
  expect(output.stdout[0]).toContain("env confirm-local <revision> <lanes>");
  expect(output.stdout[0]).not.toContain("runtime concurrency");
  expect(await runCli(["--help"], { io: output.io })).toBe(0);
  expect(await runCli(["help", "repo", "update"], { io: output.io })).toBe(0);
  expect(output.stdout.at(-1)).toContain("--required-ci-checks <json-array>");
  expect(output.stdout.at(-1)).toContain("--auto-self-review <bool>");
  expect(output.stdout.at(-1)).toContain("NEW automatic self-review admission");
  expect(output.stdout.at(-1)).toContain("admitted queued/running reviews and their retries");
  expect(output.stdout.at(-1)).toContain("new and migrated repositories");
  expect(output.stdout.at(-1)).toContain("database-owned");
  expect(output.stdout.at(-1)).not.toContain("--comment-on-self-review");
  expect(output.stdout.at(-1)).not.toContain("commentOnSelfReview");
  expect(output.stdout.at(-1)).toContain("parang repo update acme/widget");
  expect(output.stdout.at(-1)).toContain("[] to clear required checks");
  expect(await runCli(["review", "cancel", "--help"], { io: output.io })).toBe(0);
  expect(output.stdout.at(-1)).toContain("Copy cancellation identity from review show");
  expect(await runCli(["help", "review", "request"], { io: output.io })).toBe(0);
  expect(output.stdout.at(-1)).toContain("accepted queued a new review (admitted, not completed)");
  expect(output.stdout[0]).toContain("PARANG_CONTROL_TOKEN");
  expect(output.stdout[0]).toContain("no token, TLS or daemon connection");
  expect(output.stdout[0]).toContain(
    "Exit codes: 0 success, 1 FAILED, 2 USAGE, 3 NOT_FOUND, 4 CONFLICT, 5 UNAUTHORIZED or UNAVAILABLE.",
  );
  for (const verb of [
    "list",
    "show",
    "add",
    "update",
    "remove",
    "test",
    "retry",
    "approve-host-key",
    "confirm-local",
  ]) {
    expect(await runCli(["env", verb, "--help"], dependencies)).toBe(0);
    expect(output.stdout.at(-1)).toContain(`Usage: parang env ${verb}`);
  }
  expect(await runCli(["env", "confirm-local", "--help"], dependencies)).toBe(0);
  expect(output.stdout.at(-1)).toContain("Does not release an update hold");
  expect(output.stdout.at(-1)).toContain("--resume-admission");
  expect(await runCli(["repo", "remove", "--help"], { io: output.io })).toBe(0);
  expect(output.stdout.at(-1)).toContain("Remove a repository from the list.");
  for (const command of ["list", "show"]) {
    expect(await runCli(["repo", command, "--help"], dependencies)).toBe(0);
    expect(output.stdout.at(-1)).toContain("autoSelfReview");
    expect(output.stdout.at(-1)).not.toContain("commentOnSelfReview");
  }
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
      argv: ["review", "status", "https://github.com/acme/widget/pull/23", "--json"],
      operation: "review.status",
      input: { url: "https://github.com/acme/widget/pull/23" },
    },
    {
      argv: [
        "review",
        "status",
        "https://github.com/acme/widget/pull/23",
        "--inspect-ci",
        "--limit",
        "5",
        "--offset",
        "2",
        "--json",
      ],
      operation: "review.status",
      input: { url: "https://github.com/acme/widget/pull/23", limit: 5, offset: 2, inspectCi: true },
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
    {
      argv: ["review", "retry", "job-3", "--ack-unknown-result", "2", "--json"],
      operation: "review.retry",
      input: { jobId: "job-3", unknownResultAttempt: 2 },
    },
    {
      argv: ["review", "priority", "job-4", "High", "--json"],
      operation: "review.priority",
      input: { jobId: "job-4", priority: 50 },
    },
    {
      argv: ["--json", "review", "priority", "https://github.com/acme/widget/pull/23", "-50"],
      operation: "review.priority",
      input: { url: "https://github.com/acme/widget/pull/23", priority: -50 },
    },
    {
      argv: ["review", "priority", "job-5", "-100", "--json"],
      operation: "review.priority",
      input: { jobId: "job-5", priority: -100 },
    },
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
        "--auto-self-review",
        "false",
        "--require-passed-ci",
        "false",
        "--use-webhook",
        "true",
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
          autoSelfReview: false,
          requirePassedCi: false,
          useWebhook: true,
          ciSource: "graphql_status_check_rollup",
          requiredCiChecks: ["CI", "Lint"],
        },
      },
    },
    { argv: ["repo", "remove", "widget", "--json"], operation: "repo.remove", input: { id: "widget" } },
    { argv: ["env", "list", "--json"], operation: "env.list", input: {} },
    { argv: ["env", "show", "local", "--json"], operation: "env.show", input: { id: "local" } },
    {
      argv: ["env", "add", "Review worker", "review-host", "--json"],
      operation: "env.add",
      input: { label: "Review worker", connection: { host: "review-host" }, laneLimit: 1, priority: 0 },
    },
    {
      argv: [
        "env",
        "add",
        "WSL worker",
        "review-host",
        "--lanes",
        "32",
        "--priority",
        "HIGH",
        "--enabled",
        "false",
        "--user",
        "reviewer",
        "--port",
        "2222",
        "--mode",
        "wsl",
        "--distro",
        "Ubuntu",
        "--entrypoint",
        "/opt/parang/agent",
        "--runtime-path",
        "/opt/parang",
        "--workspace-root",
        "/srv/reviews",
        "--cache-root",
        "/srv/cache",
        "--json",
      ],
      operation: "env.add",
      input: {
        label: "WSL worker",
        laneLimit: 32,
        priority: 50,
        enabled: false,
        connection: {
          host: "review-host",
          user: "reviewer",
          port: 2222,
          executionMode: "wsl",
          wslDistribution: "Ubuntu",
          entrypoint: "/opt/parang/agent",
          runtimePath: "/opt/parang",
          workspaceRoot: "/srv/reviews",
          cacheRoot: "/srv/cache",
        },
      },
    },
    {
      argv: [
        "env",
        "update",
        "local",
        "3",
        "--lanes",
        "0",
        "--priority",
        "-100",
        "--enabled",
        "false",
        "--label",
        "Local reviews",
        "--json",
      ],
      operation: "env.update",
      input: {
        id: "local",
        expectedRevision: 3,
        patch: { laneLimit: 0, priority: -100, enabled: false, label: "Local reviews" },
      },
    },
    {
      argv: ["env", "update", "worker-1", "4", "--port", "2222", "--json"],
      operation: "env.update",
      input: { id: "worker-1", expectedRevision: 4, patch: { connection: { port: 2222 } } },
    },
    ...(["remove", "test", "retry"] as const).map((verb) => ({
      argv: ["env", verb, "worker-1", "4", "--json"],
      operation: `env.${verb}` as ControlOperation,
      input: { id: "worker-1", expectedRevision: 4 },
    })),
    {
      argv: ["env", "approve-host-key", "worker-1", "4", `SHA256:${"A".repeat(43)}`, "--json"],
      operation: "env.approve-host-key",
      input: { id: "worker-1", expectedRevision: 4, fingerprint: `SHA256:${"A".repeat(43)}` },
    },
    {
      argv: ["env", "confirm-local", "2", "3", "--json"],
      operation: "env.confirm-local",
      input: { id: "local", expectedRevision: 2, laneLimit: 3, resumeAdmission: false },
    },
    {
      argv: ["env", "confirm-local", "2", "0", "--resume-admission", "--json"],
      operation: "env.confirm-local",
      input: { id: "local", expectedRevision: 2, laneLimit: 0, resumeAdmission: true },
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

test("review priority takes the dashboard levels in any case and integers from -100 to 100", async () => {
  const output = fakeIo();
  const { control, calls } = fakeControl();
  const values: readonly [string, number][] = [
    ["critical", 100],
    ["HIGH", 50],
    ["Normal", 0],
    ["low", -50],
    ["100", 100],
    ["0", 0],
    ["-0", 0],
    ["-1", -1],
  ];
  for (const [raw] of values)
    expect(await runCli(["review", "priority", "job-1", raw], { control, io: output.io })).toBe(0);
  expect(calls.map((call) => call.input)).toEqual(values.map(([, priority]) => ({ jobId: "job-1", priority })));
  expect(Object.is((calls[6]!.input as { priority: number }).priority, 0)).toBeTrue();
  expect(output.stderr).toEqual([]);

  expect(await runCli(["help", "review", "priority"], { io: output.io })).toBe(0);
  expect(output.stdout.at(-1)).toContain("review priority <job-id|url> <critical|high|normal|low|integer>");
  expect(output.stdout.at(-1)).toContain("critical 100, high 50, normal 0, low -50");
  expect(await runCli(["--help"], { io: output.io })).toBe(0);
  expect(output.stdout.at(-1)).toContain("review priority");
});

test("syntax and value validation finish before control access", async () => {
  const invalid: readonly (readonly string[])[] = [
    ["repo", "list", "--unknown", "x"],
    ["review", "list", "--repo", "widget", "--repo", "other"],
    ["review", "cancel", "job", "--attempt", "0"],
    ["review", "cancel", "job", "--queued-at", "not-a-time", "--after-attempt", "0"],
    ["review", "cancel", "job", "--queued-at", "2026-10-12T14:00:00Z"],
    ["review", "request", "not-a-url"],
    ["review", "status", "--inspect-ci"],
    ["review", "status", "https://github.com/acme/widget/pull/1", "--inspect-ci=true"],
    ["review", "status", "https://github.com/acme/widget/pull/1", "--inspect-ci", "false"],
    ["review", "status", "https://github.com/acme/widget/pull/1", "--inspect-ci", "--inspect-ci"],
    ["review", "priority", "job"],
    ["review", "priority", "job", "urgent"],
    ["review", "priority", "job", "101"],
    ["review", "priority", "job", "-101"],
    ["review", "priority", "job", "1.5"],
    ["review", "priority", "job", "+5"],
    ["review", "priority", "job", "05"],
    ["review", "priority", "job", "-5x"],
    ["review", "priority", "job", "constructor"],
    ["review", "priority", "https://github.com/acme/widget", "high"],
    ["review", "priority", "http://github.com/acme/widget/pull/1", "high"],
    ["review", "priority", "job", "high", "extra"],
    ["repo", "add", "owner-only"],
    ["repo", "update", "widget"],
    ["repo", "update", "widget", "--enabled", "yes"],
    ["repo", "update", "widget", "--required-ci-checks", "[1]"],
    ["repo", "update", "widget", "--required-ci-checks", "not-json"],
    ["runtime", "concurrency", "get"],
    ["runtime", "concurrency", "set", "2"],
    ["env", "add", "Worker", "review-host", "--lanes", "33"],
    ["env", "add", "Worker", "review-host", "--lanes", "-1"],
    ["env", "add", "Worker", "review-host", "--lanes", "1.5"],
    ["env", "add", "Worker", "review-host", "--priority", "101"],
    ["env", "add", "Worker", "review-host", "--priority", "-101"],
    ["env", "add", "Worker", "review-host", "--port", "0"],
    ["env", "add", "Worker", "review-host", "--port", "65536"],
    ["env", "add", "Worker", "review-host", "--mode", "windows"],
    ["env", "add", "Worker", "review-host", "--enabled", "yes"],
    ["env", "update", "local", "1"],
    ["env", "update", "local", "0", "--lanes", "1"],
    ["env", "test", "worker-1"],
    ["env", "retry", "worker-1", "1.5"],
    ["env", "remove", "worker-1", "-1"],
    ["env", "approve-host-key", "worker-1", "1"],
    ["env", "confirm-local", "1", "33"],
    ["env", "confirm-local", "1", "-1"],
    ["env", "confirm-local", "0", "3"],
    ["env", "confirm-local", "1", "3", "--resume-admission", "true"],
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

test("auto-self policy option accepts only exact booleans before control access", async () => {
  const output = fakeIo();
  const { control, calls } = fakeControl();
  for (const raw of ["true", "false"]) {
    expect(
      await runCli(["repo", "update", "widget", "--auto-self-review", raw, "--json"], { control, io: output.io }),
    ).toBe(0);
  }
  expect(calls).toEqual([
    { operation: "repo.update", input: { id: "widget", patch: { autoSelfReview: true } } },
    { operation: "repo.update", input: { id: "widget", patch: { autoSelfReview: false } } },
  ]);
  for (const raw of ["", "TRUE", "False", "0", "1", "null", "undefined", "yes", " true", "false "]) {
    expect(
      await runCli(["repo", "update", "widget", "--auto-self-review", raw, "--json"], { control, io: output.io }),
    ).toBe(2);
  }
  for (const argv of [
    ["repo", "update", "widget", "--auto-self-review"],
    ["repo", "update", "widget", "--auto-self-reviews", "false"],
    ["repo", "update", "widget", "--auto-self-review", "true", "--auto-self-review", "false"],
    ["repo", "add", "acme/widget", "--auto-self-review", "false"],
  ]) {
    expect(await runCli([...argv, "--json"], { control, io: output.io })).toBe(2);
  }
  expect(calls).toHaveLength(2);
  for (const line of output.stderr) expect(JSON.parse(line).error.code).toBe("USAGE");
});

test("the PR notice switch is a repo update boolean", async () => {
  const output = fakeIo();
  const { control, calls } = fakeControl();
  for (const raw of ["false", "true"])
    expect(await runCli(["repo", "update", "widget", "--pr-notices", raw, "--json"], { control, io: output.io })).toBe(
      0,
    );
  expect(calls).toEqual([
    { operation: "repo.update", input: { id: "widget", patch: { prNotices: false } } },
    { operation: "repo.update", input: { id: "widget", patch: { prNotices: true } } },
  ]);
  expect(await runCli(["repo", "update", "widget", "--pr-notices", "off", "--json"], { control, io: output.io })).toBe(
    2,
  );
  expect(calls).toHaveLength(2);
});

test("retired self-review COMMENT option is unsupported without changing durable policy", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const api = createProductionRepositoryCliApi({
      config: { providers: {} },
      repositories,
      gateway: {} as GhGateway,
      webhookUrl: "",
      webhookSecret: "",
    });
    await api.add(repository);
    const before = database.sqlite.query("SELECT * FROM repositories").all();
    const service = createControlService({} as DashboardControl, api, {} as ControlReviewReader);
    let controlCalls = 0;
    const control: ControlService = {
      execute(operation, input) {
        controlCalls += 1;
        return service.execute(operation, input);
      },
    };
    for (const value of ["true", "false"]) {
      for (const json of [false, true]) {
        const output = fakeIo();
        expect(
          await runCli(
            [
              "repo",
              "update",
              "widget",
              "--enabled",
              "false",
              "--comment-on-self-review",
              value,
              ...(json ? ["--json"] : []),
            ],
            { control, io: output.io },
          ),
        ).toBe(2);
        expect(output.stdout).toEqual([]);
        if (json) expect(jsonError(output).error.code).toBe("USAGE");
        else expect(output.stderr[0]).toStartWith("USAGE: ");
        expect(output.stderr[0]).toContain("--comment-on-self-review");
        expect(database.sqlite.query("SELECT * FROM repositories").all()).toEqual(before);
      }
    }
    expect(controlCalls).toBe(0);
  } finally {
    database.close();
  }
});

test("repository list and show serialize auto-self scheduling settings in both output modes", async () => {
  const saved = { id: "widget", autoSelfReview: false };
  const { control } = fakeControl((operation) => (operation === "repo.list" ? [saved] : saved));
  for (const command of ["list", "show"]) {
    for (const json of [false, true]) {
      const output = fakeIo();
      expect(
        await runCli(["repo", command, ...(command === "show" ? ["widget"] : []), ...(json ? ["--json"] : [])], {
          control,
          io: output.io,
        }),
      ).toBe(0);
      const parsed = JSON.parse(output.stdout[0]!);
      expect(json ? parsed.data : parsed).toEqual(command === "list" ? [saved] : saved);
    }
  }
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

  // A daemon diagnostic id is preserved for operators instead of being dropped.
  const diagnosticId = "3f9a2c1e-0d4b-4a6f-9a1e-2b3c4d5e6f70";
  for (const jsonOutput of [true, false]) {
    const output = fakeIo();
    const failingControl: ControlService = {
      async execute() {
        throw new ControlError("FAILED", "Control operation failed", diagnosticId);
      },
    };
    expect(
      await runCli(["status", ...(jsonOutput ? ["--json"] : [])], { control: failingControl, io: output.io }),
    ).toBe(1);
    if (jsonOutput) {
      expect(jsonError(output)).toEqual({
        ok: false,
        error: { code: "FAILED", message: "Control operation failed", diagnosticId },
      });
    } else {
      expect(output.stderr).toEqual([`FAILED: Control operation failed [diagnostic ${diagnosticId}]\n`]);
    }
  }
});

test("local daemon, worker, and config validation remain independent from control", async () => {
  const output = fakeIo();
  const started: string[] = [];
  let loadedPath: string | undefined;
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
      return {};
    },
  };
  expect(await runCli(["daemon"], dependencies)).toBe(0);
  expect(await runCli(["review-worker"], dependencies)).toBe(0);
  expect(started).toEqual([
    `daemon:${process.env.PARANG_CONFIG_PATH ?? "/etc/parang/config.toml"}`,
    `worker:${process.env.PARANG_CONFIG_PATH ?? "/etc/parang/config.toml"}`,
  ]);
  const agentDir = process.env.PARANG_GJC_AGENT_DIR;
  delete process.env.PARANG_GJC_AGENT_DIR;
  try {
    expect(await runCli(["config", "validate", "custom.toml"], dependencies)).toBe(0);
  } finally {
    if (agentDir !== undefined) process.env.PARANG_GJC_AGENT_DIR = agentDir;
  }
  expect(loadedPath).toBe("custom.toml");
  expect(JSON.parse(output.stdout[0]!)).toEqual({
    valid: true,
    warnings: ["gjc.preset was not checked: PARANG_GJC_AGENT_DIR is not set"],
  });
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
  expect(jsonError(invalidConfig)).toEqual({
    ok: false,
    error: { code: "USAGE", message: "invalid config" },
  });
});

test("config validate checks gjc.preset against the GJC agent directory", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "parang-cli-gjc-"));
  const previous = process.env.PARANG_GJC_AGENT_DIR;
  process.env.PARANG_GJC_AGENT_DIR = agentDir;
  try {
    await Bun.write(
      join(agentDir, "models.yml"),
      "profiles:\n  team-review:\n    required_providers: [openai-codex]\n    model_mapping:\n      default: openai-codex/gpt-6-luna:low\n",
    );
    const known = fakeIo();
    expect(
      await runCli(["config", "validate", "x.toml"], {
        io: known.io,
        loadConfig: async () => parseConfig({ providers: {}, gjc: { preset: "team-review" } }),
      }),
    ).toBe(0);
    expect(JSON.parse(known.stdout[0]!)).toEqual({ valid: true, warnings: [] });
    for (const json of [false, true]) {
      const unknown = fakeIo();
      expect(
        await runCli(["config", "validate", "x.toml", ...(json ? ["--json"] : [])], {
          io: unknown.io,
          loadConfig: async () => parseConfig({ providers: {}, gjc: { preset: "missing-preset" } }),
        }),
      ).toBe(1);
      const message = json ? jsonError(unknown).error.message : unknown.stderr[0]!;
      expect(message).toContain("GJC model profile is unavailable: missing-preset");
      expect(message).toContain("team-review");
    }
  } finally {
    if (previous === undefined) delete process.env.PARANG_GJC_AGENT_DIR;
    else process.env.PARANG_GJC_AGENT_DIR = previous;
    await rm(agentDir, { recursive: true, force: true });
  }
}, 30_000);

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
};

const hostBinding: LegacyRepositoryHostBindingRequestV1 = {
  repositoryId: "widget",
  expectedIdentity: { id: "widget", provider: "github", externalId: "acme/widget" },
  fromHost: null,
  toHost: "github.enterprise.example",
  operator: "operator@example.com",
  reason: "Verified legacy repository ownership",
  requestReceiptId: "legacy-host-receipt-1",
};

function bindHostArguments(host = hostBinding.toHost): string[] {
  return [
    "repo",
    "bind-host",
    "--id",
    hostBinding.repositoryId,
    "--provider",
    hostBinding.expectedIdentity.provider,
    "--external-id",
    hostBinding.expectedIdentity.externalId,
    "--host",
    host,
    "--operator",
    hostBinding.operator,
    "--reason",
    hostBinding.reason,
    "--receipt-id",
    hostBinding.requestReceiptId,
  ];
}

test("CLI bind-host passes the exact durable identity and operator attestation", async () => {
  const calls: LegacyRepositoryHostBindingRequestV1[] = [];
  const receipt = { ...hostBinding, schemaVersion: 1 as const, createdAt: "2026-10-27T00:00:00.000Z" };
  const api: RepositoryCliApi = {
    add: () => {
      throw new Error("Unexpected add");
    },
    remove: () => {
      throw new Error("Unexpected remove");
    },
    list: () => {
      throw new Error("Unexpected list");
    },
    status: () => {
      throw new Error("Unexpected status");
    },
    bindLegacyRepositoryHostV1: (request) => {
      calls.push(request);
      return receipt;
    },
  };
  const output = fakeIo();
  expect(await runCli(bindHostArguments(), { repositories: api, io: output.io })).toBe(0);
  expect(calls).toEqual([hostBinding]);
  expect(output.stdout.map((line) => JSON.parse(line))).toEqual([{ binding: receipt }]);
  expect(output.stderr).toEqual([]);
  const jsonOutput = fakeIo();
  expect(
    await runCli([...bindHostArguments(), "--json"], {
      repositories: api,
      io: jsonOutput.io,
      createControl: () => {
        throw new Error("Offline binding must not access control");
      },
    }),
  ).toBe(0);
  expect(JSON.parse(jsonOutput.stdout[0]!)).toEqual({ ok: true, data: { binding: receipt } });

  const valid = bindHostArguments();
  const malformed: string[][] = [
    [...valid, "--unknown", "value"],
    [...valid, "--id", "duplicate"],
    [...valid, "--reason"],
    [...valid, "positional", "value"],
    valid.map((value) => (value === "github" ? "gitlab" : value)),
    valid.map((value) => (value === "--host" ? "--host=github.enterprise.example" : value)),
  ];
  for (let index = 2; index < valid.length; index += 2) {
    malformed.push([...valid.slice(0, index), ...valid.slice(index + 2)]);
    for (const value of ["", " ", " trailing ", "bad\nvalue", "--another-flag", "x".repeat(2_001)]) {
      const invalid = [...valid];
      invalid[index + 1] = value;
      malformed.push(invalid);
    }
  }
  for (const args of malformed) {
    const rejected = fakeIo();
    expect(await runCli([...args, "--json"], { repositories: api, io: rejected.io })).toBe(2);
    expect(rejected.stdout).toEqual([]);
    expect(JSON.parse(rejected.stderr[0]!).error.code).toBe("USAGE");
  }
  expect(calls).toEqual([hostBinding, hostBinding]);
});

test("production CLI binds only the exact configured canonical host without GitHub or webhook calls", async () => {
  for (const apiUrl of [undefined, "https://api.github.com", "https://github.enterprise.example:8443"]) {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      repositories.upsertRepository({ ...repository, useWebhook: true });
      const calls: unknown[] = [];
      const runner: CommandRunner = async (request) => {
        calls.push(request);
        throw new Error("Host binding must not call GitHub");
      };
      const config: ParangConfig = {
        providers: apiUrl === undefined ? {} : { github: { apiUrl } },
      };
      const api = createProductionRepositoryCliApiFromEnvironment(
        config,
        repositories,
        { PARANG_GITHUB_USER_TOKEN: "unused-host-binding-token" },
        runner,
      );
      const host = apiUrl?.includes("enterprise") ? "github.enterprise.example:8443" : "github.com";
      for (const mismatch of ["other.example", host.toUpperCase(), `https://${host}`, `${host}/`, "api.github.com"]) {
        const output = fakeIo();
        expect(await runCli([...bindHostArguments(mismatch), "--json"], { repositories: api, io: output.io })).toBe(2);
        expect(jsonError(output).error.code).toBe("USAGE");
        expect(database.sqlite.query("SELECT github_host FROM repositories").get()).toEqual({ github_host: null });
        expect(database.sqlite.query("SELECT * FROM legacy_repository_host_bindings_v1").all()).toEqual([]);
      }
      const staleIdentity = bindHostArguments(host);
      staleIdentity[7] = "another/repository";
      const rejected = fakeIo();
      expect(await runCli([...staleIdentity, "--json"], { repositories: api, io: rejected.io })).toBe(1);
      expect(jsonError(rejected).error.code).toBe("FAILED");
      expect(jsonError(rejected).error.message).toBe("Legacy host binding repository identity mismatch");
      expect(database.sqlite.query("SELECT github_host FROM repositories").get()).toEqual({ github_host: null });
      const output = fakeIo();
      expect(await runCli(bindHostArguments(host), { repositories: api, io: output.io })).toBe(0);
      expect(JSON.parse(output.stdout[0]!).binding).toEqual({
        ...hostBinding,
        toHost: host,
        schemaVersion: 1,
        createdAt: expect.any(String),
      });
      expect(
        database.sqlite
          .query("SELECT github_host, review_config_id, policy_digest, use_webhook FROM repositories")
          .get(),
      ).toEqual({ github_host: host, review_config_id: null, policy_digest: null, use_webhook: 1 });
      expect(calls).toEqual([]);
    } finally {
      database.close();
    }
  }
});

test("bin offline binding and remote lifecycle commands never seed local policy", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-cli-bind-host-"));
  const databasePath = join(root, "state.sqlite");
  const configPath = join(root, "config.json");
  try {
    const database = new ParangDatabase(databasePath);
    try {
      new Repositories(database).upsertRepository(repository);
    } finally {
      database.close();
    }
    await Bun.write(
      configPath,
      JSON.stringify({
        providers: { github: { apiUrl: `https://${hostBinding.toHost}` } },
      }),
    );
    const invoke = async (args: string[], extra: Record<string, string> = {}) => {
      const environment: Record<string, string | undefined> = {
        ...process.env,
        HOME: root,
        PARANG_DATABASE_PATH: databasePath,
        PARANG_CONFIG_PATH: configPath,
        ...extra,
      };
      if (extra.PARANG_GITHUB_USER_TOKEN === undefined) delete environment.PARANG_GITHUB_USER_TOKEN;
      delete environment.PARANG_ENV_FILE;
      delete environment.PARANG_CONTROL_TOKEN;
      if (extra.PARANG_CONTROL_URL === undefined) delete environment.PARANG_CONTROL_URL;
      const child = Bun.spawn([process.execPath, new URL("../src/cli/bin.ts", import.meta.url).pathname, ...args], {
        env: environment,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { exitCode, stdout, stderr };
    };
    for (const args of [
      ["repo", "list"],
      ["review", "status", "https://github.com/acme/widget/pull/1"],
    ]) {
      // A remote daemon, named by --endpoint or PARANG_CONTROL_URL, still needs its bearer token.
      for (const [argv, extra] of [
        [[...args, "--endpoint", "https://127.0.0.1:1", "--json"], {}],
        [[...args, "--json"], { PARANG_CONTROL_URL: "https://127.0.0.1:1" }],
      ] as const) {
        const remote = await invoke([...argv], extra);
        expect(remote.exitCode).toBe(5);
        expect(JSON.parse(remote.stderr).error.code).toBe("UNAUTHORIZED");
      }
      // On the host the command runs against the database itself, needing the daemon's GitHub account only.
      const unconfigured = await invoke([...args, "--json"]);
      expect(unconfigured.exitCode).toBe(2);
      expect(JSON.parse(unconfigured.stderr).error.message).toBe(
        "PARANG_GITHUB_USER_TOKEN must be set, as in the environment file of the units",
      );
      const local = await invoke([...args, "--json"], { PARANG_GITHUB_USER_TOKEN: "github-token" });
      expect(local.stderr).toBe("");
      expect(local.exitCode).toBe(0);
      expect(JSON.parse(local.stdout).ok).toBeTrue();
    }
    for (const command of ["bind-host-extra", "recovery-list-extra", "attest-publication-extra"]) {
      const result = await invoke(["repo", command, "--json"]);
      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stderr).error.code).toBe("USAGE");
    }
    const malformed = await invoke([...bindHostArguments().slice(0, -2), "--json"]);
    expect(malformed.exitCode).toBe(2);
    expect(JSON.parse(malformed.stderr).error.code).toBe("USAGE");
    const bound = await invoke(bindHostArguments());
    expect(bound.exitCode).toBe(0);
    expect(bound.stderr).toBe("");
    expect(JSON.parse(bound.stdout).binding).toMatchObject(hostBinding);
    const unseeded = new ParangDatabase(databasePath);
    try {
      expect(
        unseeded.sqlite.query("SELECT id, github_host, review_config_id, policy_digest FROM repositories").all(),
      ).toEqual([{ id: repository.id, github_host: hostBinding.toHost, review_config_id: null, policy_digest: null }]);
    } finally {
      unseeded.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const publisherAttestation: LegacyPublicationPublisherAttestationRequestV2 = {
  intentId: "legacy-intent",
  actionId: "legacy-action",
  identityDigest: "a".repeat(64),
  actionKey: "legacy-action-key",
  bodyDigest: "b".repeat(64),
  publicationTarget: "formal_review",
  publicationProtocol: "github_review_v1",
  marker: "<!-- parang:exact-marker -->",
  postFencedAt: "2026-10-26",
  publisherUserId: "900719925474099312345",
  publisherLogin: "publisher[bot]",
  publisherHost: "github.com",
  operator: "oncall@example.test",
  reason: "Verified retained publisher evidence",
  evidenceReference: "audit://incident-35/exact-intent",
  requestReceiptId: "legacy-publisher-35",
};

function attestPublicationArguments(input = publisherAttestation): string[] {
  return [
    "repo",
    "attest-publication",
    "--intent-id",
    input.intentId,
    "--action-id",
    input.actionId,
    "--identity-digest",
    input.identityDigest,
    "--action-key",
    input.actionKey,
    "--body-digest",
    input.bodyDigest,
    "--target",
    input.publicationTarget,
    "--protocol",
    input.publicationProtocol,
    "--marker",
    input.marker,
    "--post-fenced-at",
    input.postFencedAt,
    "--publisher-user-id",
    input.publisherUserId,
    "--publisher-login",
    input.publisherLogin,
    "--publisher-host",
    input.publisherHost,
    "--operator",
    input.operator,
    "--reason",
    input.reason,
    "--evidence-reference",
    input.evidenceReference,
    "--receipt-id",
    input.requestReceiptId,
    ...(input.legacyReceiptId == null ? [] : ["--legacy-receipt-id", input.legacyReceiptId]),
    ...(input.prePostReceiptId == null ? [] : ["--pre-post-receipt-id", input.prePostReceiptId]),
  ];
}

test("daemon and worker startup failures print and log their real cause", async () => {
  const causes = [
    "Control API token must be at least 32 printable ASCII characters",
    "PARANG_GITHUB_USER_TOKEN must be set",
    "Configured GitHub login octo does not match the authenticated account other",
  ];
  for (const json of [false, true]) {
    for (const [command, dependency] of [
      ["daemon", "startDaemon"],
      ["review-worker", "startReviewWorker"],
    ] as const) {
      for (const [thrown, expected, exitCode] of [
        ...causes.map((cause) => [new Error(cause, { cause: new Error("hidden cause") }), cause, 1] as const),
        [new ConfigError("PARANG_DATABASE_PATH must be set"), "PARANG_DATABASE_PATH must be set", 2],
        ["a thrown string", "a thrown string", 1],
        [new Error("gh api user failed with ghp_abcdefghijklmnopqrstuvwxyz0123456789"), "gh api user failed", 1],
      ] as const) {
        const output = fakeIo();
        const journal: string[] = [];
        expect(
          await runCli([command, ...(json ? ["--json"] : [])], {
            io: output.io,
            logger: new StructuredLogger({ write: (entry) => journal.push(entry) }),
            [dependency]: async () => {
              throw thrown;
            },
          }),
        ).toBe(exitCode);
        const printed = json ? jsonError(output).error.message : output.stderr[0]!;
        expect(printed).toContain(expected);
        expect(journal).toHaveLength(1);
        const entry = JSON.parse(journal[0]!) as { level: string; message: string; fields: { error: string } };
        expect(entry).toMatchObject({ level: "error", message: `${command} failed` });
        expect(entry.fields.error).toContain(expected);
        // The message is the cause; its chained cause, stack and token values are not.
        for (const text of [printed, journal[0]!]) {
          expect(text).not.toContain("hidden cause");
          expect(text).not.toMatch(/\n\s+at /);
          expect(text).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
        }
        expect(output.stdout).toEqual([]);
      }
    }
  }
});

test("other local failures keep their fixed diagnostics", async () => {
  const secret = "https://hooks.slack.com/services/T000/B000/opaqueValue unlabelledOpaqueCredential";
  const output = fakeIo();
  expect(
    await runCli(["config", "validate", "x.toml"], {
      io: output.io,
      loadConfig: async () => {
        throw new Error(secret);
      },
    }),
  ).toBe(1);
  expect(output.stderr[0]).toContain("Local operation failed");
  expect(output.stderr[0]).not.toContain("opaqueValue");
});

test("local daemon reports an actual occupied listener without exposing error details", async () => {
  const occupied = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  try {
    const output = fakeIo();
    const exitCode = await runCli(["daemon", "--json"], {
      io: output.io,
      startDaemon: async () => {
        const unexpected = Bun.serve({ hostname: "127.0.0.1", port: occupied.port!, fetch: () => new Response() });
        unexpected.stop(true);
      },
    });
    expect(exitCode).toBe(1);
    expect(jsonError(output)).toEqual({
      ok: false,
      error: {
        code: "FAILED",
        message: "Listener address is already in use; check for another process using the configured address",
      },
    });
  } finally {
    occupied.stop(true);
  }
});

test("offline recovery surfaces real storage refusals", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const api = createRepositoryHostBindingCliApi({ providers: {} }, repositories);
    for (const [args, expected] of [
      [bindHostArguments("github.com"), "Legacy host binding repository does not exist"],
      [attestPublicationArguments(), "Publisher ID attestation requires an exact unresolved fenced publication"],
    ] as const) {
      for (const json of [false, true]) {
        const output = fakeIo();
        expect(await runCli([...args, ...(json ? ["--json"] : [])], { repositories: api, io: output.io })).toBe(1);
        expect(json ? jsonError(output).error.message : output.stderr[0]).toContain(expected);
      }
    }
    for (const [args, expected] of [
      [bindHostArguments("ghe.example"), "--host must exactly match configured GitHub host github.com"],
      [
        attestPublicationArguments({ ...publisherAttestation, publisherHost: "ghe.example" }),
        "--publisher-host must exactly match configured GitHub host github.com",
      ],
    ] as const) {
      const output = fakeIo();
      expect(await runCli([...args, "--json"], { repositories: api, io: output.io })).toBe(2);
      expect(jsonError(output).error.message).toBe(expected);
    }
  } finally {
    database.close();
  }
});

test("local configuration errors report their real message, which names the setting or file but no value", async () => {
  for (const json of [false, true]) {
    for (const [load, expected] of [
      [
        () => parseConfig({ providers: { github: { apiUrl: "" } } }),
        "providers.github.apiUrl: must be a non-empty string",
      ],
      [
        () =>
          loadConfigText(
            '{"providers":{"github":{"apiUrl":"https://hooks.slack.com/services/T000/B000/opaqueValue"}}}',
          ),
        "providers.github.apiUrl: must be an HTTPS origin",
      ],
      [() => parseConfig({ providers: {}, gjc: { presets: "team" } }), "gjc.presets: is not supported"],
      [() => parseConfig({ providers: {}, gjc: { preset: " " } }), "gjc.preset: must be a non-empty string"],
      [() => loadConfigText("repositories = bad"), "line 1: must be a quoted string, boolean, or string array"],
      [() => loadConfigText("not a valid assignment"), "line 1: must be a table or scalar assignment"],
      [() => loadConfigText('token = "opaqueValue"\ntoken = "opaqueValue"'), "line 2: duplicates token"],
      [
        () => {
          throw new ConfigError("PARANG_DISCORD_PUBLIC_KEY must be set");
        },
        "PARANG_DISCORD_PUBLIC_KEY must be set",
      ],
    ] as const) {
      const output = fakeIo();
      expect(
        await runCli(["config", "validate", "ignored", ...(json ? ["--json"] : [])], {
          io: output.io,
          loadConfig: async () => load(),
        }),
      ).toBe(2);
      expect(json ? jsonError(output).error.message : output.stderr[0]).toBe(json ? expected : `USAGE: ${expected}\n`);
      expect(output.stderr[0]).not.toContain("opaqueValue");
    }
  }
});

test("a configuration file that cannot be read names the path that was tried", async () => {
  for (const json of [false, true]) {
    const output = fakeIo();
    const missing = join(tmpdir(), "parang-absent", "missing.toml");
    expect(await runCli(["config", "validate", missing, ...(json ? ["--json"] : [])], { io: output.io })).toBe(2);
    expect(output.stderr[0]).toContain(`Cannot read the configuration file ${missing}: `);
  }
});

test("db migrate-copy reports the real cause of a failure", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-migrate-copy-"));
  try {
    const notDatabase = join(directory, "copy.sqlite");
    await writeFile(notDatabase, "not sqlite\n".repeat(200));
    const output = fakeIo();
    expect(await runCli(["db", "migrate-copy", notDatabase, "--json"], { io: output.io })).toBe(1);
    expect(jsonError(output).error).toEqual({ code: "FAILED", message: "file is not a database" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("local environment and host binding errors name their cause", async () => {
  const oldPort = process.env.PARANG_HTTP_PORT;
  const oldDatabase = process.env.PARANG_DATABASE_PATH;
  const oldCert = process.env.PARANG_TLS_CERT_FILE;
  const oldKey = process.env.PARANG_TLS_KEY_FILE;
  const oldToken = process.env.PARANG_CONTROL_TOKEN;
  const database = new ParangDatabase(":memory:");
  try {
    process.env.PARANG_HTTP_PORT = "invalid";
    process.env.PARANG_TLS_CERT_FILE = "unused";
    delete process.env.PARANG_TLS_KEY_FILE;
    delete process.env.PARANG_CONTROL_TOKEN;
    delete process.env.PARANG_DATABASE_PATH;
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const config: ParangConfig = { providers: {} };
    for (const json of [false, true]) {
      for (const [start, expected, exit] of [
        [() => requiredEnvironment("PARANG_DATABASE_PATH"), "PARANG_DATABASE_PATH must be set", 2],
        [
          () => portFromEnvironment("PARANG_HTTP_PORT", 8787),
          "PARANG_HTTP_PORT must be an integer between 1 and 65535",
          2,
        ],
        [() => runDaemon("unused"), "PARANG_TLS_CERT_FILE and PARANG_TLS_KEY_FILE must be configured together", 2],
      ] as const) {
        const output = fakeIo();
        expect(
          await runCli(["daemon", ...(json ? ["--json"] : [])], {
            io: output.io,
            startDaemon: async () => {
              await start();
            },
          }),
        ).toBe(exit);
        expect(output.stderr[0]).toContain(expected);
      }
      const child = Bun.spawn(
        [
          process.execPath,
          new URL("../src/cli/bin.ts", import.meta.url).pathname,
          "repo",
          "recovery-list",
          ...(json ? ["--json"] : []),
        ],
        {
          env: process.env,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      expect(exit).toBe(2);
      expect(stderr).toContain("PARANG_DATABASE_PATH must be set");
    }
    // A repository stored without a host is bound at start instead of stopping the daemon.
    expect(database.sqlite.query("SELECT github_host FROM repositories").get()).toEqual({ github_host: null });
    const unbound = fakeIo();
    expect(
      await runCli(["daemon"], {
        io: unbound.io,
        startDaemon: async () => {
          reconcileRepositoryPolicies(config, repositories);
        },
      }),
    ).toBe(0);
    expect(unbound.stderr).toEqual([]);
    expect(database.sqlite.query("SELECT github_host FROM repositories").get()).toEqual({ github_host: "github.com" });
    database.sqlite
      .query("UPDATE repositories SET github_host = ? WHERE id = ?")
      .run("private-host.example", repository.id);
    for (const json of [false, true]) {
      const output = fakeIo();
      expect(
        await runCli(["daemon", ...(json ? ["--json"] : [])], {
          io: output.io,
          startDaemon: async () => {
            reconcileRepositoryPolicies(config, repositories);
          },
        }),
      ).toBe(1);
      // The operator sees which repository is bound to which host.
      expect(output.stderr[0]).toContain(
        `Repository ${repository.id} is durably bound to GitHub host private-host.example; configured host is github.com`,
      );
    }
  } finally {
    database.close();
    if (oldPort === undefined) delete process.env.PARANG_HTTP_PORT;
    else process.env.PARANG_HTTP_PORT = oldPort;
    if (oldDatabase === undefined) delete process.env.PARANG_DATABASE_PATH;
    else process.env.PARANG_DATABASE_PATH = oldDatabase;
    if (oldCert === undefined) delete process.env.PARANG_TLS_CERT_FILE;
    else process.env.PARANG_TLS_CERT_FILE = oldCert;
    if (oldKey === undefined) delete process.env.PARANG_TLS_KEY_FILE;
    else process.env.PARANG_TLS_KEY_FILE = oldKey;
    if (oldToken === undefined) delete process.env.PARANG_CONTROL_TOKEN;
    else process.env.PARANG_CONTROL_TOKEN = oldToken;
  }
});

test("offline refusal allowlist requires an exact message and preserves error codes", async () => {
  for (const json of [false, true]) {
    for (const [thrown, code, exit] of [
      [new Error("Legacy host binding repository identity mismatch"), "FAILED", 1],
      [new Error("Legacy host binding repository identity mismatch unlabelledOpaqueCredential"), "FAILED", 1],
      [new ControlError("CONFLICT", "https://hooks.slack.com/services/T000/B000/opaqueValue"), "CONFLICT", 4],
    ] as const) {
      const output = fakeIo();
      const api = {
        bindLegacyRepositoryHostV1: () => {
          throw thrown;
        },
      } as unknown as RepositoryHostBindingCliApi;
      expect(
        await runCli([...bindHostArguments(), ...(json ? ["--json"] : [])], { repositories: api, io: output.io }),
      ).toBe(exit);
      expect(output.stderr[0]).toContain(code);
      expect(output.stderr[0]).toContain(
        thrown.message === "Legacy host binding repository identity mismatch"
          ? thrown.message
          : "Local operation failed",
      );
      expect(output.stderr[0]).not.toContain("unlabelledOpaqueCredential");
      expect(output.stderr[0]).not.toContain("hooks.slack.com");
    }
  }
});

test("CLI recovery inspection and attestation validate exact arguments and emit storage receipts", async () => {
  const requests: LegacyPublicationPublisherAttestationRequestV2[] = [];
  let inspections = 0;
  const receipt = {
    ...publisherAttestation,
    repositoryId: repository.id,
    marker: "exact-marker",
    createdAt: "2026-10-27",
  };
  const api = {
    listLegacyPublicationPublisherAttestationCandidatesV2() {
      inspections++;
      return [];
    },
    attestLegacyPublicationPublisherV2(input: LegacyPublicationPublisherAttestationRequestV2) {
      requests.push(input);
      return receipt;
    },
  } as unknown as RepositoryHostBindingCliApi;
  const output = fakeIo();
  expect(await runCli(["repo", "recovery-list"], { repositories: api, io: output.io })).toBe(0);
  expect(await runCli(attestPublicationArguments(), { repositories: api, io: output.io })).toBe(0);
  const mixedCase = { ...publisherAttestation, publisherLogin: "LegacyOwner" };
  expect(await runCli(attestPublicationArguments(mixedCase), { repositories: api, io: output.io })).toBe(0);
  const managed = { ...publisherAttestation, publisherLogin: "Managed_User[bot]" };
  expect(await runCli(attestPublicationArguments(managed), { repositories: api, io: output.io })).toBe(0);
  expect(output.stdout.map((line) => JSON.parse(line))).toEqual([
    { candidates: [], nextCursor: null },
    { attestation: receipt },
    { attestation: receipt },
    { attestation: receipt },
  ]);
  expect(output.stderr).toEqual([]);
  expect(requests).toEqual([publisherAttestation, mixedCase, managed]);
  const valid = attestPublicationArguments();
  const malformed = [
    [...valid, "--unknown", "value"],
    [...valid, "--intent-id", "duplicate"],
    [...valid, "--reason"],
    [...valid, "positional", "value"],
  ];
  for (let index = 2; index < valid.length; index += 2) {
    malformed.push([...valid.slice(0, index), ...valid.slice(index + 2)]);
    for (const value of ["", " ", " trailing ", "bad\nvalue", "--another-flag", "é".repeat(1_001)]) {
      const invalid = [...valid];
      invalid[index + 1] = value;
      malformed.push(invalid);
    }
  }
  for (const change of [
    { identityDigest: "A".repeat(64) },
    { identityDigest: "a".repeat(63) },
    { bodyDigest: "z".repeat(64) },
    { publisherLogin: "-invalid" },
    ...["owner/name", "owner/../name", "Managed_User[bot", "Managed_User[bot]extra", "Managed_User[Bot]"].map(
      (publisherLogin) => ({ publisherLogin }),
    ),
    ...["0", "00", "01", "-1", "+1", "1.0", "1e3", "１２", "NaN"].map((publisherUserId) => ({ publisherUserId })),
    { requestReceiptId: "unsafe receipt" },
  ])
    malformed.push(attestPublicationArguments({ ...publisherAttestation, ...change }));
  for (const [flag, value] of [
    ["--target", "review"],
    ["--protocol", "github_review_v2"],
  ]) {
    const invalid = [...valid];
    invalid[invalid.indexOf(flag!) + 1] = value!;
    malformed.push(invalid);
  }
  for (const args of [...malformed, ["repo", "recovery-list", "extra"], ["repo", "recovery-list", "--limit", "1"]]) {
    const rejected = fakeIo();
    expect(await runCli([...args, "--json"], { repositories: api, io: rejected.io })).toBe(2);
    expect(rejected.stdout).toEqual([]);
    expect(JSON.parse(rejected.stderr[0]!).error.code).toBe("USAGE");
  }
  expect(inspections).toBe(1);
  expect(requests).toEqual([publisherAttestation, mixedCase, managed]);
});

test("CLI recovery listing forwards stable cursors and rejects malformed cursors", async () => {
  const calls: Array<[number | undefined, string | undefined]> = [];
  const api = {
    listLegacyPublicationPublisherAttestationCandidatesV2(limit?: number, afterActionId?: string) {
      calls.push([limit, afterActionId]);
      return afterActionId === undefined
        ? Array.from({ length: 101 }, (_, index) => ({ actionId: `action-${index}` }))
        : [{ actionId: "action-100" }];
    },
  } as unknown as RepositoryHostBindingCliApi;
  const output = fakeIo();
  expect(await runCli(["repo", "recovery-list"], { repositories: api, io: output.io })).toBe(0);
  const first = JSON.parse(output.stdout[0]!);
  expect(first.candidates).toHaveLength(100);
  expect(first.nextCursor).toBe(`v1.${Buffer.from("action-99").toString("base64url")}`);
  expect(
    await runCli(["repo", "recovery-list", "--cursor", first.nextCursor], { repositories: api, io: output.io }),
  ).toBe(0);
  expect(JSON.parse(output.stdout[1]!)).toEqual({ candidates: [{ actionId: "action-100" }], nextCursor: null });
  expect(calls).toEqual([
    [101, undefined],
    [101, "action-99"],
  ]);
  for (const cursor of ["=", "v1.A", `v1.${Buffer.from("bad\nvalue").toString("base64url")}`]) {
    const rejected = fakeIo();
    expect(
      await runCli(["repo", "recovery-list", "--cursor", cursor, "--json"], { repositories: api, io: rejected.io }),
    ).toBe(2);
    expect(JSON.parse(rejected.stderr[0]!).error.code).toBe("USAGE");
  }
  expect(calls).toHaveLength(2);
});

test("storage-only publisher adapter requires the exact configured canonical host", async () => {
  for (const apiUrl of [undefined, "https://api.github.com", "https://github.enterprise.example:8443"]) {
    const requests: LegacyPublicationPublisherAttestationRequestV2[] = [];
    const host = apiUrl?.includes("enterprise") ? "github.enterprise.example:8443" : "github.com";
    const api = createRepositoryHostBindingCliApi(
      {
        providers: apiUrl === undefined ? {} : { github: { apiUrl } },
      },
      {
        attestLegacyPublicationPublisherV2(input: LegacyPublicationPublisherAttestationRequestV2) {
          requests.push(input);
          return { ...input, repositoryId: repository.id, marker: "exact-marker", createdAt: "2026-10-27" };
        },
      } as unknown as Repositories,
    );
    for (const publisherHost of [
      "other.example",
      host.toUpperCase(),
      `https://${host}`,
      `${host}/`,
      "api.github.com",
    ]) {
      const output = fakeIo();
      expect(
        await runCli([...attestPublicationArguments({ ...publisherAttestation, publisherHost }), "--json"], {
          repositories: api,
          io: output.io,
        }),
      ).toBe(2);
      expect(jsonError(output).error.code).toBe("USAGE");
    }
    expect(requests).toEqual([]);
    const output = fakeIo();
    expect(
      await runCli(attestPublicationArguments({ ...publisherAttestation, publisherHost: host }), {
        repositories: api,
        io: output.io,
      }),
    ).toBe(0);
    expect(requests).toEqual([{ ...publisherAttestation, publisherHost: host }]);
  }
});

test("CLI passes exact v1 evidence references and fence spelling to the v2 storage API", async () => {
  const input = {
    ...publisherAttestation,
    publisherUserId: "1",
    postFencedAt: "2026-10-26T12:34:56.123+00:00",
    legacyReceiptId: "historical-v1-receipt",
    prePostReceiptId: "runtime/pre-post-receipt",
  };
  const requests: LegacyPublicationPublisherAttestationRequestV2[] = [];
  const api = createRepositoryHostBindingCliApi({ providers: {} }, {
    listLegacyPublicationPublisherAttestationCandidatesV2: () => [],
    attestLegacyPublicationPublisherV2(request: LegacyPublicationPublisherAttestationRequestV2) {
      requests.push(request);
      return { ...request, repositoryId: repository.id, createdAt: "2026-10-27" };
    },
  } as unknown as Repositories);
  const output = fakeIo();
  expect(await runCli(["repo", "recovery-list"], { repositories: api, io: output.io })).toBe(0);
  expect(await runCli(attestPublicationArguments(input), { repositories: api, io: output.io })).toBe(0);
  expect(requests).toEqual([input]);
  expect(output.stderr).toEqual([]);
  for (const flag of ["--legacy-receipt-id", "--pre-post-receipt-id"]) {
    for (const value of ["", " padded ", "bad\nreference", "a".repeat(257)]) {
      const args = attestPublicationArguments(input);
      args[args.indexOf(flag) + 1] = value;
      const rejected = fakeIo();
      expect(await runCli(args, { repositories: api, io: rejected.io })).toBe(2);
      expect(rejected.stdout).toEqual([]);
    }
  }
  expect(requests).toEqual([input]);
});

test("runbook documents stable account evidence and configured login admission boundary", async () => {
  const runbook = await Bun.file(new URL("../docs/rollout-runbook.md", import.meta.url)).text();
  for (const text of [
    "--publisher-user-id",
    "--post-fenced-at",
    "--legacy-receipt-id",
    "--pre-post-receipt-id",
    "canonical positive",
    "decimal string scoped to the exact publisher host",
    "historical account ID evidence",
    "read-only reconciliation only",
    "unknown IDs or protocol remain inconclusive",
    "PARANG_GITHUB_USER_LOGIN",
    "pin remains an admission guard: update it after an account",
    "rename",
    "계정 이름 변경",
    "현재 로그인/토큰",
  ])
    expect(runbook).toContain(text);
});

test("bin Enterprise host binding and recovery are tokenless, pre-seed and preserve fenced publication state", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-cli-recovery-"));
  const databasePath = join(root, "state.sqlite");
  const configPath = join(root, "config.json");
  try {
    const database = new ParangDatabase(databasePath);
    let input: LegacyPublicationPublisherAttestationRequestV2;
    let before: unknown[][];
    const tables = [
      "repositories",
      "review_publication_intents",
      "action_reservations",
      "review_jobs",
      "legacy_publication_publishers_v1",
      "publication_pre_post_publishers_v1",
    ];
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      repositories.upsertRepository({
        ...repository,
        githubHost: hostBinding.toHost,
        reviewConfigId: "legacy-review-config",
        policyDigest: "4".repeat(64),
      });
      const observation = createDescriptionObservationV1({ title: "Legacy publisher", body: "bounded description" });
      const snapshot = {
        repositoryId: repository.id,
        pullRequestNumber: 83,
        headSha: "1".repeat(40),
        baseSha: "2".repeat(40),
        observedDescriptionDigest: observation.observedDescriptionDigest,
        projectionDigest: observation.projection.projectionDigest,
      };
      repositories.insertOrGetReviewDescriptionSnapshot({ ...snapshot, projection: observation.projection });
      const ciSnapshotId = repositories.recordCiSnapshot(
        repository.id,
        snapshot.pullRequestNumber,
        snapshot.headSha,
        "PASSED",
      );
      const job = repositories.enqueueReviewForPassedHead(
        repository.id,
        snapshot.pullRequestNumber,
        snapshot.headSha,
        {
          ...snapshot,
          reviewConfigId: "legacy-review-config",
          policyDigest: "4".repeat(64),
          requestEpoch: "5".repeat(64),
          ciFingerprint: "6".repeat(64),
        },
        ciSnapshotId,
        true,
        0,
        "manual",
      );
      const running = repositories.claimNextReviewJob();
      if (!job || !running?.claimToken || !running.evidenceEpoch || !running.requestEpoch || !running.ciFingerprint)
        throw new Error("expected publication owner");
      const identity = {
        ...snapshot,
        channel: "ci_failure" as const,
        verdict: "APPROVED" as const,
        evidenceEpoch: running.evidenceEpoch,
        requestEpoch: running.requestEpoch,
        ciFingerprint: running.ciFingerprint,
        reviewConfigId: "legacy-review-config",
        policyDigest: "4".repeat(64),
        descriptionSnapshotKey: makeDescriptionSnapshotKey(snapshot),
      };
      const body = `Private legacy review\n${publicationMarkerV2(identity)}`;
      // Model a pre-v92 fence, then restore every current admission guard.
      const historicalGuards = [
        "review_publication_intents_publisher_insert_v92",
        "review_publication_intents_publisher_seal_v92",
        "action_reservations_publisher_fence_v92",
      ].map((name) => {
        const trigger = database.sqlite
          .query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?")
          .get(name)!;
        database.sqlite.exec(`DROP TRIGGER ${name}`);
        return trigger.sql;
      });
      const intent = repositories.materializePublicationIntentV2({
        ...identity,
        body,
        publisherUserId: publisherAttestation.publisherUserId,
        publisherLogin: publisherAttestation.publisherLogin,
        publisherHost: hostBinding.toHost,
      });
      database.sqlite
        .query("UPDATE review_publication_intents SET publisher_user_id = NULL WHERE id = ?")
        .run(intent.intentId);
      database.sqlite.query("UPDATE repositories SET github_host = NULL WHERE id = ?").run(repository.id);
      database.sqlite.query("UPDATE review_publication_intents SET state = 'ACTIVE' WHERE id = ?").run(intent.intentId);
      database.sqlite
        .query(`UPDATE action_reservations SET state = 'RESERVED', owner_job_id = ?, owner_job_epoch = ?,
          owner_claim_token = ? WHERE id = ?`)
        .run(running.id, running.evidenceEpoch, running.claimToken, intent.actionId);
      database.sqlite
        .query(`UPDATE action_reservations SET state = 'POST_FENCED', publication_target = 'formal_review',
        publication_protocol = 'github_review_v1', post_fenced_at = '2026-10-26' WHERE id = ?`)
        .run(intent.actionId);
      for (const sql of historicalGuards) database.sqlite.exec(sql);
      input = {
        ...publisherAttestation,
        ...intent,
        marker: publicationMarkerV2(identity),
        publisherHost: hostBinding.toHost,
        legacyReceiptId: "historical-publisher-receipt",
        actionKey: publicationActionKeyV2(identity),
        bodyDigest: publicationBodyDigestV2(body),
      };
      // Historical data-only evidence, never the retired v1 attestation write API.
      database.sqlite
        .query(`INSERT INTO legacy_publication_publishers_v1 (
        request_receipt_id, intent_id, action_id, repository_id, identity_digest, action_key,
        body_digest, marker, publication_target, publication_protocol, publisher_login,
        publisher_host, operator, reason, evidence_reference, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          input.legacyReceiptId!,
          input.intentId,
          input.actionId,
          repository.id,
          input.identityDigest,
          input.actionKey,
          input.bodyDigest,
          input.marker,
          input.publicationTarget,
          input.publicationProtocol,
          input.publisherLogin,
          input.publisherHost,
          input.operator,
          input.reason,
          input.evidenceReference,
          "2026-10-26",
        );
      before = tables.map((table) => database.sqlite.query(`SELECT * FROM ${table}`).all());
    } finally {
      database.close();
    }
    await Bun.write(
      configPath,
      JSON.stringify({
        providers: { github: { apiUrl: `https://${hostBinding.toHost}` } },
      }),
    );
    const invoke = async (args: string[]) => {
      const environment: Record<string, string | undefined> = {
        ...process.env,
        PARANG_DATABASE_PATH: databasePath,
        PARANG_CONFIG_PATH: configPath,
      };
      delete environment.PARANG_GITHUB_USER_TOKEN;
      const child = Bun.spawn([process.execPath, new URL("../src/cli/bin.ts", import.meta.url).pathname, ...args], {
        env: environment,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { exitCode, stdout, stderr };
    };
    const unbound = await invoke(["repo", "recovery-list"]);
    expect(unbound.exitCode).toBe(0);
    expect(JSON.parse(unbound.stdout).candidates).toEqual([]);
    const bound = await invoke(bindHostArguments());
    expect(bound.exitCode).toBe(0);
    expect(bound.stderr).toBe("");
    expect(JSON.parse(bound.stdout).binding).toMatchObject(hostBinding);
    expect(await invoke(bindHostArguments())).toEqual(bound);
    const boundDatabase = new ParangDatabase(databasePath);
    try {
      expect(tables.map((table) => boundDatabase.sqlite.query(`SELECT * FROM ${table}`).all())).toEqual([
        [{ ...(before[0]![0] as object), github_host: hostBinding.toHost }],
        ...before.slice(1),
      ]);
      before = tables.map((table) => boundDatabase.sqlite.query(`SELECT * FROM ${table}`).all());
      expect(boundDatabase.sqlite.query("SELECT * FROM legacy_repository_host_bindings_v1").all()).toHaveLength(1);
    } finally {
      boundDatabase.close();
    }
    const listed = await invoke(["repo", "recovery-list"]);
    expect(listed.exitCode).toBe(0);
    expect(listed.stderr).toBe("");
    expect(JSON.parse(listed.stdout).candidates).toEqual([
      expect.objectContaining({
        intentId: input.intentId,
        actionId: input.actionId,
        publisherLogin: input.publisherLogin,
        publisherHost: input.publisherHost,
        actionState: "POST_FENCED",
        publisherAttestationReceiptId: null,
        marker: input.marker,
        postFencedAt: input.postFencedAt,
        legacyReceiptId: input.legacyReceiptId,
        prePostReceiptId: null,
      }),
    ]);
    expect(listed.stdout).not.toContain("Private legacy review");
    for (const change of [
      { intentId: "wrong-intent" },
      { actionId: "wrong-action" },
      { identityDigest: "c".repeat(64) },
      { actionKey: "wrong-key" },
      { bodyDigest: "d".repeat(64) },
      { marker: "<!-- parang:wrong-marker -->" },
      { postFencedAt: "2026-10-26T00:00:00.000Z" },
      { publicationTarget: "pr_comment" as const },
      { publisherLogin: "wrong-publisher" },
      { legacyReceiptId: "wrong-v1-receipt" },
      { legacyReceiptId: null },
      { prePostReceiptId: "unexpected-pre-post-receipt" },
    ]) {
      const rejected = await invoke(attestPublicationArguments({ ...input, ...change }));
      expect(rejected.exitCode).not.toBe(0);
      expect(rejected.stdout).toBe("");
    }
    const attested = await invoke(attestPublicationArguments(input));
    expect(attested.exitCode).toBe(0);
    expect(attested.stderr).toBe("");
    expect(JSON.parse(attested.stdout).attestation).toMatchObject(input);
    const repeated = await invoke(attestPublicationArguments(input));
    expect(repeated).toEqual(attested);
    for (const change of [
      { publisherUserId: "2" },
      { operator: "different-operator" },
      { reason: "different evidence claim" },
      { evidenceReference: "audit://different-evidence" },
      { requestReceiptId: "different-receipt" },
    ]) {
      const rejected = await invoke(attestPublicationArguments({ ...input, ...change }));
      expect(rejected.exitCode).not.toBe(0);
      expect(rejected.stdout).toBe("");
    }
    const inspected = await invoke(["repo", "recovery-list"]);
    expect(JSON.parse(inspected.stdout).candidates[0].publisherAttestationReceiptId).toBe(input.requestReceiptId);
    const unchanged = new ParangDatabase(databasePath);
    try {
      expect(tables.map((table) => unchanged.sqlite.query(`SELECT * FROM ${table}`).all())).toEqual(before);
      expect(unchanged.sqlite.query("SELECT * FROM legacy_publication_publishers_v1").all()).toHaveLength(1);
      expect(unchanged.sqlite.query("SELECT * FROM legacy_publication_publishers_v2").all()).toHaveLength(1);
    } finally {
      unchanged.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  // Nine `bin.ts` subprocess launches plus a fresh 92-migration database exceed the
  // runner default 5s budget (measured 5.5s locally). Assertions are unchanged.
}, 30_000);

function productionCliRequestFixture(
  checks: readonly PullRequestCheck[],
  requirePassedCi = false,
  beforeConfirmation?: () => Promise<void>,
) {
  const database = new ParangDatabase(":memory:");
  const configuredRepository: RepositoryConfig = { ...repository, requirePassedCi };
  const config: ParangConfig = { providers: {} };
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  seedRepositories(repositories, [configuredRepository]);
  const headSha = "a".repeat(40);
  const baseSha = "b".repeat(40);
  let pullRequestReads = 0;
  const gateway = {
    getPullRequest: async () => {
      if (++pullRequestReads % 2 === 0) await beforeConfirmation?.();
      return {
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
      };
    },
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

/**
 * Seeds a failed manual review of PR 7. Retry observes the pull request afresh
 * (its head, description and CI) before queuing it again.
 */
function seedFailedManualReview(fixture: ReturnType<typeof productionCliRequestFixture>) {
  const description = createDescriptionObservationV1({
    title: "CI observation",
    body: "Manual request shares exact-head evidence.",
  });
  const snapshotId = fixture.repositories.recordCiSnapshot(fixture.repository.id, 7, fixture.headSha, "PASSED");
  const job = fixture.repositories.enqueueReviewForPassedHead(
    fixture.repository.id,
    7,
    fixture.headSha,
    {
      baseSha: fixture.baseSha,
      reviewConfigId: fixture.storedRepository.reviewConfigId!,
      policyDigest: gjcReviewPolicyDigest(),
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    },
    snapshotId,
    true,
    0,
    "manual",
  );
  const claimed = fixture.repositories.claimNextReviewJob();
  if (!job || claimed?.id !== job.id || !claimed.claimToken) throw new Error("expected a claimed manual review");
  fixture.repositories.failReviewJob(claimed.id, claimed.claimToken, "runtime_failure");
  return job;
}

async function retryFailedManualReview(fixture: ReturnType<typeof productionCliRequestFixture>) {
  return await fixture.api.retryReview!(seedFailedManualReview(fixture).id);
}

test("legacy add rejects a concurrently created repository while preserving disabled re-enable", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-legacy-add-race-"));
  const database = new ParangDatabase(join(root, "state.sqlite"));
  const otherDatabase = new ParangDatabase(join(root, "state.sqlite"));
  try {
    const repositories = new Repositories(database);
    const other = new Repositories(otherDatabase);
    const config: ParangConfig = { providers: {} };
    const gateway = {} as GhGateway;
    const api = createProductionRepositoryCliApi({ config, repositories, gateway, webhookUrl: "", webhookSecret: "" });
    const create = repositories.createRepository.bind(repositories);
    repositories.createRepository = (input) => {
      expect(other.createRepository({ ...input, requirePassedCi: false })).toBe(true);
      return create(input);
    };
    await expect(api.add(repository)).rejects.toMatchObject({ code: "CONFLICT" });
    const stored = other.listRepositories();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ id: repository.id, enabled: true, requirePassedCi: false });

    expect(other.removeRepository(repository.id)).toBe(true);
    const enabled = await api.add({ ...repository, requirePassedCi: false });
    expect(enabled).toMatchObject({ id: repository.id, enabled: true, requirePassedCi: false });
    expect(other.listRepositories()[0]).toMatchObject({ enabled: true, requirePassedCi: false });
  } finally {
    otherDatabase.close();
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("repo add help and onboarding agree on the generated canonical slug id", async () => {
  const help = fakeIo();
  expect(await runCli(["repo", "add", "--help"], { io: help.io })).toBe(0);
  expect(help.stdout[0]).toContain(
    "github- followed by the SHA-256 hex digest of the canonical GitHub owner/name in lowercase",
  );
  expect(help.stdout[0]).toContain("auto self-review on");
  expect(help.stdout[0]).toContain("including autoSelfReview OFF");
  expect(help.stdout[0]).not.toContain("--auto-self-review");
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const gateway = {
      run: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ full_name: "Acme/Widget", default_branch: "main" }),
        stderr: "",
      }),
    } as unknown as GhGateway;
    const api = createProductionRepositoryCliApi({
      config: { providers: {} },
      repositories,
      gateway,
      webhookUrl: "",
      webhookSecret: "",
    });
    const control = createControlService({} as DashboardControl, api, {} as ControlReviewReader);
    const output = fakeIo();
    const id = `github-${createHash("sha256").update("acme/widget").digest("hex")}`;
    expect(await runCli(["repo", "add", "acme/widget", "--json"], { control, io: output.io })).toBe(0);
    expect(JSON.parse(output.stdout[0]!).data).toMatchObject({
      outcome: "added",
      repository: { id, externalId: "Acme/Widget", autoSelfReview: true },
    });
    expect(JSON.parse(output.stdout[0]!).data.repository).not.toHaveProperty("commentOnSelfReview");
    expect(repositories.getEnabledRepository(id)).toMatchObject({
      id,
      externalId: "Acme/Widget",
      autoSelfReview: true,
    });
    expect(await runCli(["repo", "show", id, "--json"], { control, io: output.io })).toBe(0);
    expect(JSON.parse(output.stdout.at(-1)!).data).toMatchObject({ id, autoSelfReview: true });
    expect(JSON.parse(output.stdout.at(-1)!).data).not.toHaveProperty("commentOnSelfReview");
    expect(await runCli(["repo", "list", "--json"], { control, io: output.io })).toBe(0);
    expect(JSON.parse(output.stdout.at(-1)!).data).toMatchObject([{ id, autoSelfReview: true }]);
    expect(JSON.parse(output.stdout.at(-1)!).data[0]).not.toHaveProperty("commentOnSelfReview");
  } finally {
    database.close();
  }
});

test("repo add accepts canonical managed owners and rejects traversal before contacting GitHub", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const calls: string[][] = [];
    const gateway = {
      run: async (args: string[]) => {
        calls.push(args);
        return {
          exitCode: 0,
          stdout: JSON.stringify({ full_name: "Mona-Cat_Octo/Widget", default_branch: "main" }),
          stderr: "",
        };
      },
    } as unknown as GhGateway;
    const api = createProductionRepositoryCliApi({
      config: { providers: {} },
      repositories,
      gateway,
      webhookUrl: "",
      webhookSecret: "",
    });
    const control = createControlService({} as DashboardControl, api, {} as ControlReviewReader);
    const output = fakeIo();
    expect(await runCli(["repo", "add", "mona-cat_octo/widget", "--json"], { control, io: output.io })).toBe(0);
    expect(JSON.parse(output.stdout[0]!).data.repository).toMatchObject({
      owner: "Mona-Cat_Octo",
      name: "Widget",
      externalId: "Mona-Cat_Octo/Widget",
    });
    for (const slug of [
      "mona-cat_octo/../widget",
      "mona-cat_octo%2Fwidget",
      "mona-cat_octo/..",
      `${"a".repeat(40)}/widget`,
    ]) {
      expect(await runCli(["repo", "add", slug, "--json"], { control, io: output.io })).not.toBe(0);
    }
    expect(calls).toHaveLength(1);
    expect(
      await runCli(["review", "request", "https://github.com/mona-cat_octo/../widget/pull/1", "--json"], {
        control,
        io: output.io,
      }),
    ).not.toBe(0);
  } finally {
    database.close();
  }
});

test("remote lifecycle preserves durable policy across CLI instances and re-adds a removed repository as it was", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const gatewayCalls: string[][] = [];
    const gateway = {
      run: async (args: string[]) => {
        gatewayCalls.push(args);
        return {
          exitCode: 0,
          stdout: JSON.stringify({ full_name: "acme/widget", default_branch: "main" }),
          stderr: "",
        };
      },
    } as unknown as GhGateway;
    const config: ParangConfig = { providers: {} };
    const api = createProductionRepositoryCliApi({ config, repositories, gateway, webhookUrl: "", webhookSecret: "" });
    const control = createControlService({} as DashboardControl, api, {} as ControlReviewReader);
    const output = fakeIo();
    const run = (args: string[]) => runCli([...args, "--json"], { control, io: output.io });

    expect(await run(["repo", "add", "acme/widget", "--id", "widget"])).toBe(0);
    expect(JSON.parse(output.stdout.at(-1)!).data).toMatchObject({ outcome: "added", repository: { id: "widget" } });
    const added = repositories.getEnabledRepository("widget")!;
    expect(added.policyDigest).toBe(gjcReviewPolicyDigest());
    expect(added.reviewConfigId).toBe(policyReviewConfigId(added, "github.com"));
    expect(
      await run([
        "repo",
        "update",
        "widget",
        "--require-passed-ci",
        "false",
        "--auto-self-review",
        "false",
        "--required-ci-checks",
        '["Build","Lint"]',
      ]),
    ).toBe(0);
    expect(JSON.parse(output.stdout.at(-1)!).data.repository).not.toHaveProperty("commentOnSelfReview");
    expect(await run(["repo", "remove", "widget"])).toBe(0);
    const disabled = repositories.listRepositories()[0]!;
    expect(disabled).toMatchObject({
      listed: false,
      enabled: false,
      autoSelfReview: false,
      requirePassedCi: false,
      requiredCiChecks: ["Build", "Lint"],
    });
    // Not in the list: repo update does not see it.
    expect(await run(["repo", "update", "widget", "--enabled", "true"])).toBe(3);
    expect(jsonError(output).error.code).toBe("NOT_FOUND");

    // repo add lists the same row again with its saved policy.
    expect(await run(["repo", "add", "acme/widget", "--id", "widget"])).toBe(0);
    expect(JSON.parse(output.stdout.at(-1)!).data).toMatchObject({ outcome: "added", repository: { id: "widget" } });
    expect(repositories.listRepositories()[0]).toMatchObject({
      listed: true,
      enabled: true,
      autoSelfReview: false,
      reviewConfigId: disabled.reviewConfigId,
    });
    expect(await run(["repo", "show", "widget"])).toBe(0);
    expect(JSON.parse(output.stdout.at(-1)!).data).toMatchObject({
      id: "widget",
      autoSelfReview: false,
    });
    const before = database.sqlite.query("SELECT * FROM repositories").all();
    expect(await run(["repo", "add", "acme/widget", "--id", "widget"])).toBe(4);
    expect(jsonError(output, 1).error.code).toBe("CONFLICT");
    await expect(
      api.add({ ...policyRepository(disabled), enabled: true, requirePassedCi: true }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(database.sqlite.query("SELECT * FROM repositories").all()).toEqual(before);

    const second = createControlService({} as DashboardControl, api, {} as ControlReviewReader);
    const secondOutput = fakeIo();
    expect(
      await runCli(["repo", "update", "widget", "--enabled", "true", "--json"], {
        control: second,
        io: secondOutput.io,
      }),
    ).toBe(0);
    expect(await runCli(["repo", "list", "--json"], { control: second, io: secondOutput.io })).toBe(0);
    expect(JSON.parse(secondOutput.stdout[1]!).data).toMatchObject([
      {
        id: "widget",
        enabled: true,
        autoSelfReview: false,
        requirePassedCi: false,
        requiredCiChecks: ["Build", "Lint"],
      },
    ]);
    expect(gatewayCalls).toHaveLength(3);
  } finally {
    database.close();
  }
});

test("concurrent onboarding rejects a stale same-id and same-slug request", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-onboarding-race-"));
  const database = new ParangDatabase(join(root, "state.sqlite"));
  const otherDatabase = new ParangDatabase(join(root, "state.sqlite"));
  try {
    const repositories = new Repositories(database);
    const other = new Repositories(otherDatabase);
    const config: ParangConfig = { providers: {} };
    const gateway = {
      run: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ full_name: "acme/widget", default_branch: "main" }),
        stderr: "",
      }),
    } as unknown as GhGateway;
    const winner = createProductionRepositoryCliApi({
      config,
      repositories: other,
      gateway,
      webhookUrl: "",
      webhookSecret: "",
    });
    const loser = createProductionRepositoryCliApi({
      config,
      repositories,
      gateway,
      webhookUrl: "",
      webhookSecret: "",
    });
    const stale = repositories.listRepositories();
    expect(stale).toEqual([]);
    expect((await winner.addFromSlug!("acme/widget", "widget")).outcome).toBe("added");

    const list = repositories.listRepositories.bind(repositories);
    let reads = 0;
    repositories.listRepositories = () => (++reads <= 2 ? stale : list());
    await expect(loser.addFromSlug!("acme/widget", "widget")).rejects.toMatchObject({ code: "CONFLICT" });
    expect(other.listRepositories()).toHaveLength(1);
    expect(other.listRepositories()[0]).toMatchObject({ id: "widget", externalId: "acme/widget", enabled: true });

    expect(other.createRepository({ ...repository, enabled: false })).toBe(false);
    expect(other.listRepositories()[0]!.enabled).toBe(true);
    expect(other.createRepository({ ...repository, id: "another", externalId: "ACME/WIDGET" })).toBe(false);
    expect(other.createRepository({ ...repository, externalId: "acme/another" })).toBe(false);
  } finally {
    otherDatabase.close();
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("paused repository policy edits preserve preferences and requeue only its admitted work", async () => {
  for (const patch of [
    { requirePassedCi: false },
    { ciSource: "graphql_status_check_rollup" as const },
    { requiredCiChecks: ["Build", "Lint"] },
  ]) {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      setLocalLaneLimit(repositories, 4);
      const first = { ...repository, requirePassedCi: false };
      const second = { ...first, id: "other", externalId: "acme/other", name: "other" };
      seedRepositories(repositories, [first, second]);
      const api = createProductionRepositoryCliApi({
        config: { providers: {} },
        repositories,
        gateway: {} as GhGateway,
        webhookUrl: "",
        webhookSecret: "",
      });
      const enqueue = (id: string, number: number) => {
        const stored = repositories.getRepository(id)!;
        return repositories.recordCiAndEnqueue(
          id,
          number,
          "a".repeat(40),
          "PASSED",
          undefined,
          {
            baseSha: "b".repeat(40),
            reviewConfigId: stored.reviewConfigId!,
            policyDigest: stored.policyDigest!,
            observedDescriptionDigest: "d".repeat(64),
            projectionDigest: "e".repeat(64),
          },
          false,
          false,
          0,
          undefined,
          undefined,
          "manual",
        )!;
      };
      const running = enqueue(first.id, 1);
      const claim = repositories.claimNextReviewJob();
      expect(claim?.id).toBe(running.id);
      const queued = enqueue(first.id, 2);
      const other = enqueue(second.id, 3);
      expect(repositories.setRepositoryManaged(first.id, false, 0).kind).toBe("updated");
      expect(repositories.hasLiveReviewClaim(running.id, claim!.claimToken!)).toBeTrue();
      const otherBefore = database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(other.id);
      // Make the first case change the policy as well, while retaining claimable manual work.
      const effectivePatch = "requirePassedCi" in patch ? { requirePassedCi: true } : patch;
      const result = await api.update!(first.id, effectivePatch);
      expect(result.reviewsRequeued).toBeTrue();
      expect(repositories.hasLiveReviewClaim(running.id, claim!.claimToken!)).toBeFalse();
      expect(database.sqlite.query("SELECT state FROM review_runs WHERE id = ?").get(claim!.claimToken!)).toEqual({
        state: "CANCELLED",
      });
      expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(other.id)).toEqual(otherBefore);
      expect(
        database.sqlite
          .query("SELECT state FROM review_jobs WHERE id IN (?, ?) ORDER BY id")
          .all(running.id, queued.id),
      ).toEqual([{ state: "CANCELLED" }, { state: "CANCELLED" }]);
      expect(repositories.claimNextReviewJob()?.id).toBe(other.id);
      expect(repositories.claimNextReviewJob()).toBeNull();
      expect(repositories.setRepositoryManaged(first.id, true, 1).kind).toBe("updated");
      // Claim requires a current-identity CI observation even for manual work;
      // the manual authority bypasses its status, not its existence.
      for (const number of [1, 2]) recordCurrentCiSnapshot(repositories, first.id, number, "a".repeat(40), "FAILED");
      const claims = [repositories.claimNextReviewJob(), repositories.claimNextReviewJob()];
      expect(claims.map((job) => job?.pullRequestNumber).sort()).toEqual([1, 2]);
      expect(new Set(claims.map((job) => job?.id)).size).toBe(2);
      expect(repositories.claimNextReviewJob()).toBeNull();
    } finally {
      database.close();
    }
  }
});

test("paused automatic and webhook preferences survive resume in both states", async () => {
  for (const enabled of [false, true]) {
    for (const useWebhook of [false, true]) {
      if (!enabled && useWebhook) continue;
      const database = new ParangDatabase(":memory:");
      try {
        const repositories = new Repositories(database);
        seedRepositories(repositories, [repository]);
        const api = createProductionRepositoryCliApi({
          config: { providers: {} },
          repositories,
          gateway: {} as GhGateway,
          webhookUrl: "",
          webhookSecret: "",
        });
        expect(repositories.setRepositoryManaged(repository.id, false, 0).kind).toBe("updated");
        await api.update!(repository.id, { useWebhook: true });
        await api.update!(repository.id, { enabled: false });
        expect(repositories.getRepository(repository.id)).toMatchObject({
          managed: false,
          enabled: false,
          useWebhook: false,
        });
        if (enabled) {
          await api.update!(repository.id, { enabled: true });
          await api.update!(repository.id, { useWebhook });
        }
        expect(repositories.getRepository(repository.id)).toMatchObject({ managed: false, enabled, useWebhook });
        expect(repositories.setRepositoryManaged(repository.id, true, 1).kind).toBe("updated");
        expect(repositories.getRepository(repository.id)).toMatchObject({ managed: true, enabled, useWebhook });
      } finally {
        database.close();
      }
    }
  }
});

test("repository policy patches merge with the authoritative row after interleaved writes", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-policy-race-"));
  const database = new ParangDatabase(join(root, "state.sqlite"));
  const otherDatabase = new ParangDatabase(join(root, "state.sqlite"));
  try {
    const repositories = new Repositories(database);
    const other = new Repositories(otherDatabase);
    const config: ParangConfig = { providers: {} };
    seedRepositories(repositories, [repository]);
    const api = createProductionRepositoryCliApi({
      config,
      repositories,
      gateway: {} as GhGateway,
      webhookUrl: "",
      webhookSecret: "",
    });
    const apply = repositories.applyRepositoryPolicy.bind(repositories);
    let interleave = true;
    repositories.applyRepositoryPolicy = (id, prepare) => {
      if (interleave) {
        interleave = false;
        const stale = repositories.listRepositories().find((item) => item.id === id)!;
        expect(stale.enabled).toBe(true);
        expect(stale.requirePassedCi).toBe(true);
        expect(stale.webhookId).toBeUndefined();
        expect(other.removeRepository(id)).toBe(true);
        otherDatabase.sqlite
          .query(`UPDATE repositories SET require_passed_ci = 0, webhook_id = 123,
          webhook_url = 'https://example.com/new-hook', webhook_state = 'cleanup_pending',
          webhook_last_error = 'retry', webhook_attempts = 3 WHERE id = ?`)
          .run(id);
      }
      return apply(id, prepare);
    };

    const updated = await api.update!(repository.id, { autoSelfReview: false });
    const stored = other.listRepositories().find((item) => item.id === repository.id)!;
    expect(stored).toMatchObject({
      enabled: false,
      autoSelfReview: false,
      requirePassedCi: false,
      useWebhook: false,
      webhookId: 123,
      webhookUrl: "https://example.com/new-hook",
      webhookState: "cleanup_pending",
      webhookLastError: "retry",
      webhookAttempts: 3,
    });
    expect(stored.reviewConfigId).toBe(policyReviewConfigId(stored, "github.com"));
    expect(updated.repository.enabled).toBe(false);
    await expect(api.update!(repository.id, { useWebhook: true })).rejects.toMatchObject({ code: "USAGE" });
    expect(other.listRepositories().find((item) => item.id === repository.id)).toEqual(stored);

    const enabled = await api.update!(repository.id, { enabled: true });
    const afterEnable = other.listRepositories().find((item) => item.id === repository.id)!;
    expect(enabled.repository.enabled).toBe(true);
    expect(afterEnable).toMatchObject({ enabled: true, requirePassedCi: false, webhookId: 123 });
    expect(afterEnable.reviewConfigId).toBe(policyReviewConfigId(afterEnable, "github.com"));

    repositories.applyRepositoryPolicy = (id, prepare) => {
      expect(repositories.listRepositories().find((item) => item.id === id)!.useWebhook).toBe(false);
      expect(other.setUseWebhookIntent(id, true)).toBe("updated");
      expect(other.completeWebhookLifecycle(id, true, { id: 456, url: "https://example.com/active-hook" })).toBe(true);
      return apply(id, prepare);
    };
    await api.update!(repository.id, { ciSource: "graphql_status_check_rollup" });
    const active = other.listRepositories().find((item) => item.id === repository.id)!;
    expect(active).toMatchObject({
      enabled: true,
      useWebhook: true,
      webhookId: 456,
      webhookUrl: "https://example.com/active-hook",
      webhookState: "enabled",
      ciSource: "graphql_status_check_rollup",
    });
    expect(active.reviewConfigId).toBe(policyReviewConfigId(active, "github.com"));
  } finally {
    otherDatabase.close();
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("operator retry admits manual work when assignment generation and identical current-bound PASS advance", async () => {
  const checks = ciRollupChecks("SUCCESS", [
    { name: "Unit tests", state: "SUCCESS", bucket: "pass", link: null, workflow: null, running: false },
  ]);
  let release!: () => void;
  let reached!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const confirming = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const fixture = productionCliRequestFixture(checks, true, async () => {
    reached();
    await held;
  });
  let retrySettled: Promise<void> | undefined;
  try {
    const failed = seedFailedManualReview(fixture);
    const ciFingerprint = ciAuthorizationFingerprint(fixture.repository, fixture.headSha, fixture.baseSha, checks);
    const recordPassedSnapshot = () =>
      fixture.repositories.recordCiSnapshot(
        fixture.repository.id,
        7,
        fixture.headSha,
        "PASSED",
        undefined,
        false,
        ciFingerprint,
        { ...fixture.storedRepository, ...ciProof("SUCCESS", "SATISFIED") },
      );
    const initialSnapshotId = recordPassedSnapshot();
    expect(fixture.repositories.captureCiObservationCursor(fixture.repository.id, 7)).toBe(initialSnapshotId);
    const jobsBefore = fixture.database.sqlite.query("SELECT * FROM review_jobs ORDER BY id").all();
    const requestsBefore = fixture.database.sqlite.query("SELECT * FROM review_requests ORDER BY rowid").all();
    const descriptionsBefore = fixture.database.sqlite
      .query("SELECT * FROM review_description_snapshots ORDER BY rowid")
      .all();
    let enqueueCalls = 0;
    const enqueue = fixture.repositories.enqueueReviewForPassedHead.bind(fixture.repositories);
    fixture.repositories.enqueueReviewForPassedHead = (...args) => {
      enqueueCalls += 1;
      return enqueue(...args);
    };

    const retry = fixture.api.retryReview!(failed.id);
    retrySettled = retry.then(
      () => undefined,
      () => undefined,
    );
    await confirming;
    // Assignment withdrawal visibility is independent of the manual retry.
    fixture.repositories.advanceAssignmentMutationGeneration(fixture.repository.id, 7);
    // The concurrent CI producer appends evidence without changing review identity.
    const newerSnapshotId = recordPassedSnapshot();
    expect(newerSnapshotId).not.toBe(initialSnapshotId);
    expect(fixture.database.sqlite.query("SELECT * FROM review_jobs ORDER BY id").all()).toEqual(jobsBefore);
    expect(fixture.database.sqlite.query("SELECT * FROM review_requests ORDER BY rowid").all()).toEqual(requestsBefore);
    expect(fixture.database.sqlite.query("SELECT * FROM review_description_snapshots ORDER BY rowid").all()).toEqual(
      descriptionsBefore,
    );
    expect(
      fixture.database.sqlite
        .query(
          "SELECT head_sha, status, running, authorization_fingerprint, review_config_id, policy_digest FROM ci_snapshots WHERE id IN (?, ?) ORDER BY rowid",
        )
        .all(initialSnapshotId, newerSnapshotId),
    ).toEqual([
      {
        head_sha: fixture.headSha,
        status: "PASSED",
        running: 0,
        authorization_fingerprint: ciFingerprint,
        review_config_id: fixture.storedRepository.reviewConfigId,
        policy_digest: gjcReviewPolicyDigest(),
      },
      {
        head_sha: fixture.headSha,
        status: "PASSED",
        running: 0,
        authorization_fingerprint: ciFingerprint,
        review_config_id: fixture.storedRepository.reviewConfigId,
        policy_digest: gjcReviewPolicyDigest(),
      },
    ]);
    const ciBefore = fixture.database.sqlite.query("SELECT * FROM ci_snapshots ORDER BY rowid").all();

    release();
    expect(await retry).toBe("requeued");
    expect(enqueueCalls).toBe(1);
    expect(
      fixture.database.sqlite.query("SELECT id, state, request_authority FROM review_jobs ORDER BY id").all(),
    ).toEqual([{ id: failed.id, state: "QUEUED", request_authority: "manual" }]);
    expect(fixture.repositories.captureCiObservationCursor(fixture.repository.id, 7)).toBe(newerSnapshotId);
    expect(fixture.database.sqlite.query("SELECT * FROM ci_snapshots ORDER BY rowid").all()).toEqual(ciBefore);
  } finally {
    release();
    await retrySettled;
    fixture.database.close();
  }
});

test("operator retry cannot overwrite newer CI or description evidence while its coherent PASS is buffered", async () => {
  const checks = ciRollupChecks("SUCCESS", [
    { name: "Unit tests", state: "SUCCESS", bucket: "pass", link: null, workflow: null, running: false },
  ]);
  let release!: () => void;
  let reached!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const confirming = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const fixture = productionCliRequestFixture(checks, true, async () => {
    reached();
    await held;
  });
  let retrySettled: Promise<void> | undefined;
  try {
    const failed = seedFailedManualReview(fixture);
    // Enter while the failed job is retryable; automatic work arriving during
    // this read makes the later retry queue refuse the now-live pull request.
    const retry = fixture.api.retryReview!(failed.id);
    retrySettled = retry.then(
      () => undefined,
      () => undefined,
    );
    await confirming;
    const description = createDescriptionObservationV1({
      title: "CI observation",
      body: "Manual request shares exact-head evidence.",
    });
    const policyDigest = gjcReviewPolicyDigest();
    expect(fixture.storedRepository.policyDigest).toBe(policyDigest);
    const ciFingerprint = ciAuthorizationFingerprint(fixture.repository, fixture.headSha, fixture.baseSha, checks);
    const snapshotId = fixture.repositories.recordCiSnapshot(
      fixture.repository.id,
      7,
      fixture.headSha,
      "PASSED",
      undefined,
      false,
      ciFingerprint,
      { ...fixture.storedRepository, ...ciProof("SUCCESS", "SATISFIED") },
    );
    const requestEpoch = "2026-12-01T00:00:00.000Z";
    fixture.repositories.upsertReviewRequest({
      repositoryId: fixture.repository.id,
      pullRequestNumber: 7,
      headSha: fixture.headSha,
      requestEpoch,
      requestedAt: requestEpoch,
      requestAuthority: "assignment",
      source: "poll",
    });
    fixture.repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: fixture.repository.id,
      pullRequestNumber: 7,
      headSha: fixture.headSha,
      baseSha: fixture.baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    });
    const automatic = fixture.repositories.enqueueReviewForPassedHead(
      fixture.repository.id,
      7,
      fixture.headSha,
      {
        baseSha: fixture.baseSha,
        reviewConfigId: fixture.storedRepository.reviewConfigId!,
        policyDigest,
        requestEpoch,
        ciFingerprint,
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
      },
      snapshotId,
      true,
      0,
      "assignment",
    );
    expect(automatic).toMatchObject({ state: "QUEUED", requestAuthority: "assignment" });
    const fenceId = fixture.repositories.recordCiSnapshot(
      fixture.repository.id,
      7,
      fixture.headSha,
      "PENDING",
      undefined,
      false,
      undefined,
      fixture.storedRepository,
    );
    expect(fixture.repositories.claimNextReviewJob()).toBeNull();
    const jobsBefore = fixture.database.sqlite.query("SELECT * FROM review_jobs ORDER BY id").all();
    const ciBefore = fixture.database.sqlite.query("SELECT * FROM ci_snapshots ORDER BY rowid").all();
    let descriptionWrites = 0;
    const insertDescription = fixture.repositories.insertOrGetReviewDescriptionSnapshot.bind(fixture.repositories);
    fixture.repositories.insertOrGetReviewDescriptionSnapshot = (input) => {
      descriptionWrites += 1;
      return insertDescription(input);
    };

    release();
    const outcome = await retry;
    expect(fixture.repositories.captureCiObservationCursor(fixture.repository.id, 7)).toBe(fenceId);
    expect(fixture.database.sqlite.query("SELECT * FROM ci_snapshots ORDER BY rowid").all()).toEqual(ciBefore);
    expect(descriptionWrites).toBe(0);
    expect(fixture.database.sqlite.query("SELECT * FROM review_jobs ORDER BY id").all()).toEqual(jobsBefore);
    expect(fixture.repositories.claimNextReviewJob()).toBeNull();
    expect(outcome).toBe("blocked_stale");
  } finally {
    release();
    await retrySettled;
    fixture.database.close();
  }
});

test("operator retry persists running CI independently of manual admission and publication authority", async () => {
  const checks = ciRollupChecks("FAILURE", [
    { name: "Unit tests", state: "FAILURE", bucket: "fail", link: null, workflow: null, running: false },
    { name: "Integration tests", state: "IN_PROGRESS", bucket: "pending", link: null, workflow: null, running: true },
  ]);
  const fixture = productionCliRequestFixture(checks);
  try {
    const description = createDescriptionObservationV1({
      title: "CI observation",
      body: "Manual request shares exact-head evidence.",
    });

    expect(await retryFailedManualReview(fixture)).toBe("requeued");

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
      publisherUserId: publisherAttestation.publisherUserId,
      publisherLogin: publisherAttestation.publisherLogin,
      publisherHost: "github.com",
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

test("operator retry retains needs-human check evidence without treating the marker as authority", async () => {
  const scenarios: readonly {
    readonly check: PullRequestCheck;
    readonly status: "PENDING" | "FAILED";
    readonly running: number;
    readonly rollupState: "PENDING" | "FAILURE";
  }[] = [
    {
      status: "PENDING",
      running: 1,
      rollupState: "PENDING",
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
      rollupState: "FAILURE",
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
    const checks = ciRollupChecks(scenario.rollupState, [scenario.check]);
    const fixture = productionCliRequestFixture(checks);
    try {
      expect(await retryFailedManualReview(fixture)).toBe("requeued");
      const snapshot = fixture.database.sqlite
        .query<{ status: string; running: number; authorization_fingerprint: string | null }, []>(
          "SELECT status, running, authorization_fingerprint FROM ci_snapshots ORDER BY rowid DESC LIMIT 1",
        )
        .get();
      expect(snapshot).toEqual({
        status: scenario.status,
        running: scenario.running,
        authorization_fingerprint: ciAuthorizationFingerprint(
          fixture.repository,
          fixture.headSha,
          fixture.baseSha,
          checks,
        ),
      });
    } finally {
      fixture.database.close();
    }
  }
});

test("manual admission is not held for required CI, and needs-human names or flags never turn a failed check into a pass", async () => {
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
    const fixture = productionCliRequestFixture(ciRollupChecks("FAILURE", [passed, failed]), true);
    try {
      // The operator's explicit request is admitted under manual authority; the observed CI stays FAILED.
      expect(await retryFailedManualReview(fixture)).toBe("requeued");
      expect(fixture.database.sqlite.query("SELECT state, request_authority FROM review_jobs").all()).toEqual([
        { state: "QUEUED", request_authority: "manual" },
      ]);
      expect(
        fixture.database.sqlite.query("SELECT status, running FROM ci_snapshots ORDER BY rowid DESC LIMIT 1").all(),
      ).toEqual([{ status: "FAILED", running: 0 }]);
    } finally {
      fixture.database.close();
    }
  }
  const fixture = productionCliRequestFixture(ciRollupChecks("SUCCESS", [passed]), true);
  try {
    expect(await retryFailedManualReview(fixture)).toBe("requeued");
  } finally {
    fixture.database.close();
  }
});

test("REST needs-human annotation does not turn a failed GitHub Actions check into passed CI for an operator retry", async () => {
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
      } else if (args[0] === "api" && args[1] === "graphql") {
        response = {
          data: {
            repository: {
              pullRequest: {
                headRefOid: headSha,
                baseRefOid: baseSha,
                commits: {
                  nodes: [
                    {
                      commit: {
                        id: "commit-node",
                        oid: headSha,
                        statusCheckRollup: {
                          state: "FAILURE",
                          contexts: {
                            pageInfo: { hasNextPage: false, endCursor: null },
                            nodes: ["Tests", "Lint"].map((name, index) => ({
                              __typename: "CheckRun",
                              id: `check-run-${index + 1}`,
                              databaseId: index + 1,
                              name,
                              status: "COMPLETED",
                              conclusion: index === 0 ? "FAILURE" : "SUCCESS",
                              startedAt: "2026-10-13T05:00:00Z",
                              completedAt: "2026-10-13T05:01:00Z",
                              detailsUrl: null,
                              checkSuite: {
                                app: { id: "app-id" },
                                workflowRun: { event: "pull_request", workflow: { id: "workflow-ci", name: "CI" } },
                              },
                            })),
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        };
      } else if (args[0] === "api" && args[1] === "repos/acme/widget/check-runs/1") {
        response = {
          id: 1,
          head_sha: headSha,
          name: "Tests",
          status: "completed",
          conclusion: "failure",
          output: { annotations_count: 1 },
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
    // Manual admission does not wait for required CI; the annotated failure is still recorded as FAILED.
    expect(await retryFailedManualReview(fixture)).toBe("requeued");
    expect(fixture.database.sqlite.query("SELECT state, request_authority FROM review_jobs").all()).toEqual([
      { state: "QUEUED", request_authority: "manual" },
    ]);
    expect(fixture.database.sqlite.query("SELECT status FROM ci_snapshots ORDER BY rowid DESC LIMIT 1").all()).toEqual([
      { status: "FAILED" },
    ]);
  } finally {
    fixture.database.close();
  }
});

test("production lifecycle adapter uses GitHub USER runner and durable webhook state", async () => {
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
      if (endpoint?.endsWith("/hooks/7") && args.includes("PATCH")) {
        const headers = args.includes("--include") ? "HTTP/2.0 200 OK\nX-Github-Request-Id: C3:D4\r\n\r\n" : "";
        return {
          exitCode: 0,
          stdout:
            headers +
            JSON.stringify({
              id: 7,
              active: true,
              config: { url: "https://parang.example/webhook", content_type: "json" },
              events: ["pull_request", "pull_request_review", "check_run", "check_suite"],
            }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const config: ParangConfig = { providers: {} };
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
    const result = await api.add({ ...repository, useWebhook: true });
    const added = repositories.getEnabledRepository("widget")!;
    if (added.reviewConfigId === undefined) throw new Error("repository add did not populate review policy identity");
    const digest = gjcReviewPolicyDigest();
    expect(added).toMatchObject({ policyDigest: digest });
    const listed = await api.list();
    expect(listed).toMatchObject([{ policyDigest: digest, managed: true, managementRevision: 0 }]);
    expect(result).toEqual(listed[0]);
    expect(repositories.setRepositoryManaged("widget", false, 0)).toEqual({
      kind: "updated",
      managed: false,
      revision: 1,
    });
    const updated = await api.update!("widget", { prNotices: false });
    const paused = (await api.list())[0]!;
    expect(paused).toMatchObject({ managed: false, managementRevision: 1, prNotices: false });
    expect(updated.repository).toEqual(paused);
    await api.ensureWebhookEvents!(paused);
    expect(repositories.getEnabledRepository("widget")).toMatchObject({ policyDigest: digest });
    // The repository's status only: review jobs are listed by `review list`, not by a removed session view.
    expect(await api.status("widget")).toEqual({ repositories: [expect.objectContaining({ id: "widget" })] });
    expect(await api.remove("widget")).toBeTrue();
    const relisted = await api.add({ ...repository, useWebhook: true });
    expect(relisted).toEqual((await api.list())[0]);
    expect(relisted).toMatchObject({ managed: false, managementRevision: 1, prNotices: false });
    expect(calls.some((args) => args.includes("--input"))).toBeTrue();
    expect(calls.some((args) => args.includes("PATCH"))).toBeTrue();
    expect(calls.some((args) => args.includes("DELETE"))).toBeTrue();
  } finally {
    database.close();
  }
});

const clearableEnvironmentFields = [
  { flag: "user", field: "user", set: "deploy" },
  { flag: "port", field: "port", set: "2222" },
  { flag: "distro", field: "wslDistribution", set: "Debian" },
  { flag: "entrypoint", field: "entrypoint", set: "/opt/other/agent" },
  { flag: "runtime-path", field: "runtimePath", set: "/opt/other" },
  { flag: "workspace-root", field: "workspaceRoot", set: "/srv/other-reviews" },
  { flag: "cache-root", field: "cacheRoot", set: "/srv/other-cache" },
] as const;
const fullWorkerConnection = {
  host: "review-host",
  user: "reviewer",
  port: 2200,
  executionMode: "wsl",
  wslDistribution: "Ubuntu",
  entrypoint: "/opt/parang/agent",
  runtimePath: "/opt/parang",
  workspaceRoot: "/srv/reviews",
  cacheRoot: "/srv/cache",
} as const;

test("env update clear flags submit only explicit nullable connection fields", async () => {
  const output = fakeIo();
  const { control, calls } = fakeControl(() => ({ status: "updated" }));
  const run = (args: readonly string[]) =>
    runCli(["env", "update", "worker-1", "4", ...args, "--json"], { control, io: output.io });

  for (const { flag, field } of clearableEnvironmentFields) {
    expect(await run([`--clear-${flag}`])).toBe(0);
    expect(calls.at(-1)).toEqual({
      operation: "env.update",
      input: { id: "worker-1", expectedRevision: 4, patch: { connection: { [field]: null } } },
    });
  }
  // The issue's example: leave an explicit WSL distribution without recreating the worker.
  expect(await run(["--mode", "native", "--clear-distro"])).toBe(0);
  expect(calls.at(-1)?.input).toEqual({
    id: "worker-1",
    expectedRevision: 4,
    patch: { connection: { executionMode: "native", wslDistribution: null } },
  });
  expect(await run(["--user", "deploy", "--clear-port", "--lanes", "2"])).toBe(0);
  expect(calls.at(-1)?.input).toEqual({
    id: "worker-1",
    expectedRevision: 4,
    patch: { laneLimit: 2, connection: { user: "deploy", port: null } },
  });
  expect(await run(["--label", "Renamed", ...clearableEnvironmentFields.map(({ flag }) => `--clear-${flag}`)])).toBe(0);
  expect(calls.at(-1)?.input).toEqual({
    id: "worker-1",
    expectedRevision: 4,
    patch: {
      label: "Renamed",
      connection: Object.fromEntries(clearableEnvironmentFields.map(({ field }) => [field, null])),
    },
  });
  // --mode auto remains the execution-mode reset; it is a value, not a cleared key.
  expect(await run(["--mode", "auto"])).toBe(0);
  expect(calls.at(-1)?.input).toEqual({
    id: "worker-1",
    expectedRevision: 4,
    patch: { connection: { executionMode: "auto" } },
  });
  expect(output.stderr).toEqual([]);
  expect(calls).toHaveLength(clearableEnvironmentFields.length + 4);
});

test("env clear flags reject collisions, host and mode clears, add usage and values before control", async () => {
  const output = fakeIo();
  const { control, calls } = fakeControl(() => ({ status: "updated" }));
  const update = ["env", "update", "worker-1", "4"];
  // Each clear is a supported update on its own, so the rejections below are not unknown-option refusals.
  for (const { flag } of clearableEnvironmentFields)
    expect(await runCli([...update, `--clear-${flag}`, "--json"], { control, io: output.io })).toBe(0);
  expect(calls).toHaveLength(clearableEnvironmentFields.length);
  expect(output.stderr).toEqual([]);

  const invalid: (readonly string[])[] = [
    ...clearableEnvironmentFields.flatMap(({ flag, set }) => [
      [...update, `--${flag}`, set, `--clear-${flag}`],
      [...update, `--clear-${flag}`, `--${flag}`, set],
      [...update, `--clear-${flag}`, `--${flag}`, set, "--lanes", "2"],
      ["env", "add", "Worker", "review-host", `--clear-${flag}`],
    ]),
    [...update, "--clear-host"],
    [...update, "--host", "other-host", "--clear-host"],
    [...update, "--clear-mode"],
    [...update, "--clear-label"],
    [...update, "--clear-distro", "--clear-distro"],
    [...update, "--clear-distro", "true"],
    [...update, "--clear-port", "2222"],
    [...update, "--distro", ""],
    ["env", "update", "worker-1", "0", "--clear-distro"],
    ["env", "update", "worker-1", "--clear-distro"],
    ["env", "show", "worker-1", "--clear-distro"],
    ["env", "test", "worker-1", "4", "--clear-distro"],
  ];
  for (const argv of invalid) expect(await runCli([...argv, "--json"], { control, io: output.io })).toBe(2);
  expect(calls).toHaveLength(clearableEnvironmentFields.length);
  expect(output.stdout).toHaveLength(clearableEnvironmentFields.length);
  expect(output.stderr).toHaveLength(invalid.length);
  for (const line of output.stderr) expect(JSON.parse(line).error.code).toBe("USAGE");

  const human = fakeIo();
  expect(await runCli([...update, "--distro", "Debian", "--clear-distro"], { control, io: human.io })).toBe(2);
  expect(human.stdout).toEqual([]);
  expect(human.stderr).toHaveLength(1);
  expect(human.stderr[0]).toStartWith("USAGE: ");
  expect(calls).toHaveLength(clearableEnvironmentFields.length);
});

test("env add and update help list every supported option and only update lists clear flags", async () => {
  const output = fakeIo();
  const dependencies: CliDependencies = {
    io: output.io,
    get control(): ControlService {
      throw new Error("Help must not select a control service");
    },
  };
  const setOptions = [
    "--lanes",
    "--priority",
    "--enabled",
    "--user",
    "--port",
    "--mode",
    "--distro",
    "--entrypoint",
    "--runtime-path",
    "--workspace-root",
    "--cache-root",
  ];
  for (const argv of [
    ["env", "update", "--help"],
    ["help", "env", "update"],
  ]) {
    expect(await runCli(argv, dependencies)).toBe(0);
    const help = output.stdout.at(-1)!;
    expect(help).toContain("Usage: parang env update");
    for (const name of [...setOptions, "--label", "--host"]) expect(help).toContain(`${name} <`);
    for (const { flag } of clearableEnvironmentFields) expect(help).toContain(`--clear-${flag}`);
    expect(help).not.toContain("--clear-host");
    expect(help).not.toContain("--clear-mode");
  }
  expect(await runCli(["env", "add", "--help"], dependencies)).toBe(0);
  const addHelp = output.stdout.at(-1)!;
  for (const name of setOptions) expect(addHelp).toContain(`${name} <`);
  expect(addHelp).not.toContain("--clear-");
  expect(output.stderr).toEqual([]);
});

async function withEnvironmentDeployment(
  run: (fixture: {
    readonly database: ParangDatabase;
    readonly store: ComputeEnvironmentStore;
    readonly directory: string;
    readonly path: string;
  }) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "parang-env-clear-"));
  const path = join(directory, "parang.sqlite");
  const database = new ParangDatabase(path);
  try {
    await run({ database, store: new ComputeEnvironmentStore(database), directory, path });
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
}

function recordingControl(service: ControlService) {
  const calls: { operation: ControlOperation; input: Readonly<Record<string, unknown>> }[] = [];
  const control: ControlService = {
    async execute(operation, input) {
      calls.push({ operation, input });
      return await service.execute(operation, input);
    },
  };
  return { control, calls };
}

test("deployment-host env update clears saved SSH and WSL overrides in one revision-bound patch", async () => {
  await withEnvironmentDeployment(async ({ store, directory, path }) => {
    const { control, calls } = recordingControl(
      createLocalControlService({ shell: { HOME: directory, PARANG_DATABASE_PATH: path } }),
    );
    const output = fakeIo();
    const cli = async (args: readonly string[], json = true) => {
      const before = { stdout: output.stdout.length, stderr: output.stderr.length };
      const exit = await runCli(json ? [...args, "--json"] : args, { control, io: output.io });
      return {
        exit,
        stdout: output.stdout.slice(before.stdout).join(""),
        stderr: output.stderr.slice(before.stderr).join(""),
      };
    };
    const worker = store.add({
      label: "WSL worker",
      laneLimit: 2,
      priority: 10,
      enabled: true,
      connection: fullWorkerConnection,
    });
    const { wslDistribution: _distro, ...connection } = fullWorkerConnection;
    const expectedAfterDistro = { ...connection, executionMode: "native" as const };

    const target = ["env", "update", worker.id, String(worker.revision)];
    const cleared = await cli([...target, "--mode", "native", "--clear-distro"]);
    expect(cleared.stderr).toBe("");
    expect(cleared.exit).toBe(0);
    expect(calls.at(-1)?.input).toEqual({
      id: worker.id,
      expectedRevision: worker.revision,
      patch: { connection: { executionMode: "native", wslDistribution: null } },
    });
    const updated = JSON.parse(cleared.stdout).data;
    expect(updated.status).toBe("updated");
    expect(updated.environment).toMatchObject({
      id: worker.id,
      label: "WSL worker",
      laneLimit: 2,
      priority: 10,
      enabled: true,
      revision: worker.revision + 1,
    });
    expect(updated.environment.connection).toEqual(expectedAfterDistro);

    // A later show and the stored launch configuration both drop the override instead of storing "" or "null".
    const shown = await cli(["env", "show", worker.id]);
    expect(shown.exit).toBe(0);
    expect(JSON.parse(shown.stdout).data.connection).toEqual(expectedAfterDistro);
    expect(store.get(worker.id)?.connection).toEqual(expectedAfterDistro);
    expect(store.get(worker.id)?.connection).not.toHaveProperty("wslDistribution");

    // Stale revision: the original revision is refused as a conflict and nothing changes.
    const stale = await cli(["env", "update", worker.id, String(worker.revision), "--clear-user"]);
    expect(stale.exit).toBe(4);
    expect(JSON.parse(stale.stderr).error.code).toBe("CONFLICT");
    expect(store.get(worker.id)).toMatchObject({ revision: worker.revision + 1, connection: expectedAfterDistro });

    // Every remaining override in one patch alongside an unrelated setting; host and mode stay.
    const rest = clearableEnvironmentFields.filter(({ flag }) => flag !== "distro");
    const all = await cli([
      "env",
      "update",
      worker.id,
      String(worker.revision + 1),
      "--lanes",
      "3",
      ...rest.map(({ flag }) => `--clear-${flag}`),
    ]);
    expect(all.stderr).toBe("");
    expect(all.exit).toBe(0);
    expect(calls.at(-1)?.input).toEqual({
      id: worker.id,
      expectedRevision: worker.revision + 1,
      patch: { laneLimit: 3, connection: Object.fromEntries(rest.map(({ field }) => [field, null])) },
    });
    expect(JSON.parse(all.stdout).data.environment).toMatchObject({
      label: "WSL worker",
      laneLimit: 3,
      priority: 10,
      enabled: true,
      revision: worker.revision + 2,
      connection: { host: "review-host", executionMode: "native" },
    });
    expect(store.get(worker.id)?.connection).toEqual({ host: "review-host", executionMode: "native" });

    // Human output keeps the existing readable result format and reports the cleared state.
    const second = store.add({ label: "Second", connection: fullWorkerConnection });
    const human = await cli(["env", "update", second.id, String(second.revision), "--clear-user"], false);
    expect(human.exit).toBe(0);
    expect(human.stderr).toBe("");
    const readout = JSON.parse(human.stdout);
    expect(readout.status).toBe("updated");
    expect(readout.environment.connection).not.toHaveProperty("user");
    expect(readout.environment.connection).toMatchObject({
      host: "review-host",
      port: 2200,
      wslDistribution: "Ubuntu",
    });
    expect(human.stdout).not.toContain('"user"');

    // Local has no SSH connection: the existing Local validation still refuses connection clears.
    const local = store.get("local")!;
    const localClear = await cli(["env", "update", "local", String(local.revision), "--clear-user"]);
    expect(localClear.exit).toBe(2);
    expect(JSON.parse(localClear.stderr).error.code).toBe("USAGE");
    expect(calls.at(-1)).toEqual({
      operation: "env.update",
      input: { id: "local", expectedRevision: local.revision, patch: { connection: { user: null } } },
    });
    expect(store.get("local")).toMatchObject({ revision: local.revision, connection: null });
  });
});

test("CLI clears match dashboard null patches and lose to a conflicting dashboard save", async () => {
  await withEnvironmentDeployment(async ({ store, directory, path }) => {
    const controls = createEnvironmentControls(store);
    const { control, calls } = recordingControl(
      createLocalControlService({ shell: { HOME: directory, PARANG_DATABASE_PATH: path } }),
    );
    const output = fakeIo();
    const viaDashboard = store.add({ label: "Dashboard", connection: fullWorkerConnection });
    const viaCli = store.add({ label: "Dashboard", connection: fullWorkerConnection });
    const dashboardPatch = { connection: { executionMode: "native", wslDistribution: null, port: null } };
    const dashboard = (await controls.mutateComputeEnvironment(
      parseComputeEnvironmentMutation({
        action: "update",
        id: viaDashboard.id,
        expectedRevision: viaDashboard.revision,
        patch: dashboardPatch,
      }),
    )) as { environment: { connection: unknown; revision: number } };
    expect(
      await runCli(
        [
          ...["env", "update", viaCli.id, String(viaCli.revision)],
          ...["--mode", "native", "--clear-distro", "--clear-port", "--json"],
        ],
        { control, io: output.io },
      ),
    ).toBe(0);
    expect(output.stderr).toEqual([]);
    expect(calls.at(-1)?.input.patch).toEqual(dashboardPatch);
    expect(JSON.parse(output.stdout.at(-1)!).data.environment.connection).toEqual(dashboard.environment.connection);
    expect(store.get(viaCli.id)?.connection).toEqual(store.get(viaDashboard.id)?.connection);

    // A dashboard save at the shared revision wins; the CLI clear at the old revision is a conflict.
    const current = store.get(viaCli.id)!;
    await controls.mutateComputeEnvironment(
      parseComputeEnvironmentMutation({
        action: "update",
        id: current.id,
        expectedRevision: current.revision,
        patch: { label: "Saved in dashboard" },
      }),
    );
    expect(
      await runCli(["env", "update", current.id, String(current.revision), "--clear-entrypoint", "--json"], {
        control,
        io: output.io,
      }),
    ).toBe(4);
    expect(JSON.parse(output.stderr.at(-1)!).error.code).toBe("CONFLICT");
    expect(calls.at(-1)?.input).toEqual({
      id: current.id,
      expectedRevision: current.revision,
      patch: { connection: { entrypoint: null } },
    });
    expect(store.get(current.id)).toMatchObject({
      label: "Saved in dashboard",
      revision: current.revision + 1,
      connection: { entrypoint: "/opt/parang/agent" },
    });
  });
});

test("authenticated --endpoint env update applies the same clears, conflicts and adapter errors", async () => {
  await withEnvironmentDeployment(async ({ store }) => {
    const token = "fixture-control-token-0123456789abcdef";
    const serve = (controls: Partial<DashboardControl>) =>
      Bun.serve({
        tls: testTls,
        port: 0,
        hostname: "127.0.0.1",
        fetch: createControlHandler({
          token,
          service: createControlService(
            controls as DashboardControl,
            {} as RepositoryCliApi,
            {} as ControlReviewReader,
          ),
        }),
      });
    const server = serve(createEnvironmentControls(store));
    const unavailable = serve({ listComputeEnvironments: createEnvironmentControls(store).listComputeEnvironments });
    try {
      const endpoints: (string | undefined)[] = [];
      const output = fakeIo();
      const dependencies = (clientToken = token): CliDependencies => ({
        io: output.io,
        createControl: (endpoint) => {
          endpoints.push(endpoint);
          if (!endpoint) throw new Error("expected --endpoint");
          return createControlClient({ endpoint, token: clientToken, ca: testTls.cert });
        },
      });
      const remote = (args: readonly string[], origin = server.url.origin, clientToken = token) =>
        runCli([...args, "--endpoint", origin, "--json"], dependencies(clientToken));
      const worker = store.add({ label: "Remote", connection: fullWorkerConnection });
      const { wslDistribution: _distro, ...rest } = fullWorkerConnection;
      const expected = { ...rest, executionMode: "native" as const };

      expect(
        await remote(["env", "update", worker.id, String(worker.revision), "--mode", "native", "--clear-distro"]),
      ).toBe(0);
      expect(output.stderr).toEqual([]);
      expect(JSON.parse(output.stdout.at(-1)!).data.environment).toMatchObject({
        revision: worker.revision + 1,
        connection: expected,
      });
      expect(store.get(worker.id)?.connection).toEqual(expected);

      expect(await remote(["env", "update", worker.id, String(worker.revision), "--clear-user"])).toBe(4);
      expect(JSON.parse(output.stderr.at(-1)!).error.code).toBe("CONFLICT");
      const local = store.get("local")!;
      expect(await remote(["env", "update", "local", String(local.revision), "--clear-port"])).toBe(2);
      expect(JSON.parse(output.stderr.at(-1)!).error.code).toBe("USAGE");
      const current = ["env", "update", worker.id, String(worker.revision + 1), "--clear-user"];
      expect(await remote(current, server.url.origin, `${token}x`)).toBe(5);
      expect(JSON.parse(output.stderr.at(-1)!).error.code).toBe("UNAUTHORIZED");
      expect(await remote(current, unavailable.url.origin)).toBe(5);
      expect(JSON.parse(output.stderr.at(-1)!).error.code).toBe("UNAVAILABLE");
      expect(store.get(worker.id)).toMatchObject({ revision: worker.revision + 1, connection: expected });
      expect(store.get("local")).toMatchObject({ revision: local.revision, connection: null });
      expect(endpoints).toEqual([
        server.url.origin,
        server.url.origin,
        server.url.origin,
        server.url.origin,
        unavailable.url.origin,
      ]);
    } finally {
      server.stop(true);
      unavailable.stop(true);
    }
  });
});

test("#329 review attempts and review dismiss route exact payloads after strict local validation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-review-dismiss-"));
  try {
    const head = "a".repeat(40);
    const identities = {
      completed: {
        repositoryId: "widget",
        pullRequestNumber: 7,
        headSha: head,
        submittedAt: "2026-12-15T00:00:00.000Z",
        dismissalEpoch: "2026-12-14T00:00:00.000Z",
      },
      stopped: { jobId: "job-1", stopToken: "stop-1" },
      merged: { repositoryId: "widget", pullRequestNumber: 7, headSha: head, submittedAt: "2026-12-15T00:00:00.000Z" },
    } as const;
    const file = async (name: string, content: unknown) => {
      const path = join(directory, name);
      await writeFile(path, typeof content === "string" ? content : JSON.stringify(content));
      return path;
    };
    const cases: {
      readonly argv: readonly string[];
      readonly operation: ControlOperation;
      readonly input: Readonly<Record<string, unknown>>;
    }[] = [
      { argv: ["review", "attempts", "--json"], operation: "review.attempts", input: {} },
      {
        argv: [
          "review",
          "attempts",
          "--repo",
          "widget",
          "--job",
          "job-1",
          "--limit",
          "25",
          "--offset",
          "200",
          "--json",
        ],
        operation: "review.attempts",
        input: { repositoryId: "widget", jobId: "job-1", limit: 25, offset: 200 },
      },
      {
        argv: ["--json", "review", "attempts", "--job", "job-2"],
        operation: "review.attempts",
        input: { jobId: "job-2" },
      },
    ];
    for (const kind of ["completed", "stopped", "merged"] as const)
      cases.push({
        argv: [
          "review",
          "dismiss",
          kind,
          "--target",
          await file(`${kind}.json`, identities[kind]),
          "--confirm",
          "--json",
        ],
        operation: "review.dismiss",
        input: { kind, target: identities[kind] },
      });
    cases.push({
      argv: [
        "--json",
        "review",
        "dismiss",
        "stopped",
        "--confirm",
        "--target",
        await file("first.json", identities.stopped),
      ],
      operation: "review.dismiss",
      input: { kind: "stopped", target: identities.stopped },
    });
    const output = fakeIo();
    const { control, calls } = fakeControl((operation, input) => ({ operation, input }));
    for (const item of cases) expect(await runCli(item.argv, { control, io: output.io })).toBe(0);
    expect(calls).toEqual(cases.map(({ operation, input }) => ({ operation, input })));
    expect(output.stderr).toEqual([]);
    expect(output.stdout.map((line) => JSON.parse(line))).toEqual(
      cases.map(({ operation, input }) => ({ ok: true, data: { operation, input } })),
    );

    const stopped = await file("stopped.json", identities.stopped);
    const invalid: readonly (readonly string[])[] = [
      ["review", "attempts", "--limit", "0"],
      ["review", "attempts", "--limit", "501"],
      ["review", "attempts", "--limit", "1.5"],
      ["review", "attempts", "--offset", "-1"],
      ["review", "attempts", "--repo", "widget", "--repo", "other"],
      ["review", "attempts", "--job", ""],
      ["review", "attempts", "--state", "FAILED"],
      ["review", "attempts", "job-1"],
      // Explicit confirmation and an exact identity file are required.
      ["review", "dismiss", "stopped", "--target", stopped],
      ["review", "dismiss", "stopped", "--target", stopped, "--confirm", "true"],
      ["review", "dismiss", "stopped", "--confirm"],
      ["review", "dismiss", "--target", stopped, "--confirm"],
      ["review", "dismiss", "queued", "--target", stopped, "--confirm"],
      ["review", "dismiss", "STOPPED", "--target", stopped, "--confirm"],
      ["review", "dismiss", "stopped", "--target", join(directory, "missing.json"), "--confirm"],
      ["review", "dismiss", "stopped", "--target", await file("malformed.json", "{"), "--confirm"],
      ["review", "dismiss", "stopped", "--target", await file("array.json", [identities.stopped]), "--confirm"],
      [
        "review",
        "dismiss",
        "stopped",
        "--target",
        await file("extra.json", { ...identities.stopped, repositoryId: "widget" }),
        "--confirm",
      ],
      ["review", "dismiss", "stopped", "--target", await file("partial.json", { jobId: "job-1" }), "--confirm"],
      // Another kind's identity is not reinterpreted.
      ["review", "dismiss", "stopped", "--target", await file("other-kind.json", identities.completed), "--confirm"],
      [
        "review",
        "dismiss",
        "merged",
        "--target",
        await file("completed-as-merged.json", identities.completed),
        "--confirm",
      ],
      [
        "review",
        "dismiss",
        "completed",
        "--target",
        await file("merged-as-completed.json", identities.merged),
        "--confirm",
      ],
      [
        "review",
        "dismiss",
        "merged",
        "--target",
        await file("string-number.json", { ...identities.merged, pullRequestNumber: "7" }),
        "--confirm",
      ],
      [
        "review",
        "dismiss",
        "merged",
        "--target",
        await file("short-head.json", { ...identities.merged, headSha: "abc" }),
        "--confirm",
      ],
      // A merged identity names its exact card generation.
      [
        "review",
        "dismiss",
        "merged",
        "--target",
        await file("merged-without-generation.json", {
          repositoryId: identities.merged.repositoryId,
          pullRequestNumber: identities.merged.pullRequestNumber,
          headSha: identities.merged.headSha,
        }),
        "--confirm",
      ],
      [
        "review",
        "dismiss",
        "merged",
        "--target",
        await file("merged-empty-generation.json", { ...identities.merged, submittedAt: "" }),
        "--confirm",
      ],
      [
        "review",
        "dismiss",
        "merged",
        "--target",
        await file("merged-numeric-generation.json", { ...identities.merged, submittedAt: 1 }),
        "--confirm",
      ],
      // #329: a malformed generation is invalid input, as on the dashboard.
      [
        "review",
        "dismiss",
        "merged",
        "--target",
        await file("merged-malformed-generation.json", { ...identities.merged, submittedAt: "not-a-time" }),
        "--confirm",
      ],
      // A whole status card is not one exact identity.
      [
        "review",
        "dismiss",
        "stopped",
        "--target",
        await file("card.json", { kind: "INACTIVE", lane: "Inactive", ...identities.stopped }),
        "--confirm",
      ],
    ];
    const failures = fakeIo();
    const rejected = fakeControl();
    for (const argv of invalid)
      expect(await runCli([...argv, "--json"], { control: rejected.control, io: failures.io })).toBe(2);
    expect(rejected.calls).toEqual([]);
    expect(failures.stdout).toEqual([]);
    expect(failures.stderr).toHaveLength(invalid.length);
    for (const line of failures.stderr) expect(JSON.parse(line).error.code).toBe("USAGE");

    const help = fakeIo();
    expect(await runCli(["--help"], { io: help.io })).toBe(0);
    expect(help.stdout.at(-1)).toContain("review attempts");
    expect(help.stdout.at(-1)).toContain("review dismiss");
    expect(await runCli(["review", "attempts", "--help"], { io: help.io })).toBe(0);
    for (const text of ["Usage: parang review attempts", "--repo", "--job", "--limit", "--offset"])
      expect(help.stdout.at(-1)).toContain(text);
    expect(await runCli(["help", "review", "dismiss"], { io: help.io })).toBe(0);
    for (const text of [
      "Usage: parang review dismiss <completed|stopped|merged> --target <file> --confirm",
      "dismissalEpoch",
      "stopToken",
      "status --json",
      "already_dismissed",
    ])
      expect(help.stdout.at(-1)).toContain(text);
    expect(help.stderr).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("#329 host and authenticated endpoint share review attempts and dismiss outcomes with dashboard refresh", async () => {
  const database = new ParangDatabase(":memory:");
  const directory = await mkdtemp(join(tmpdir(), "parang-review-history-"));
  try {
    const repositories = new Repositories(database);
    const head = "a".repeat(40);
    const base = "b".repeat(40);
    const identity = { reviewConfigId: "c".repeat(64), policyDigest: "d".repeat(64) };
    repositories.upsertRepository({
      id: "widget",
      provider: "github",
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
      githubHost: "github.com",
      requirePassedCi: false,
      ...identity,
    });
    const description = createDescriptionObservationV1({ title: "History", body: "Review attempts fixture" });
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: "widget",
      pullRequestNumber: 7,
      headSha: head,
      baseSha: base,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    });
    const job = repositories.recordCiAndEnqueue("widget", 7, head, "PASSED", undefined, {
      baseSha: base,
      ...identity,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    });
    if (!job) throw new Error("Expected review job to be queued");
    markLocalReady(repositories);
    if (repositories.claimNextReviewJob()?.id !== job.id) throw new Error("Expected claim for stopped review fixture");
    expect(repositories.cancelDashboardJob(job.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
    database.sqlite.query("UPDATE review_runs SET environment_id = 'local' WHERE job_id = ?").run(job.id);
    const localLabel = repositories.computeEnvironments.get("local")?.label;
    if (localLabel === undefined) throw new Error("Expected the local compute environment");
    const mergedHead = "e".repeat(40);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: "widget",
      pullRequestNumber: 8,
      headSha: mergedHead,
      status: "MERGED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: "2026-08-20T00:00:00.000Z",
    });

    const lifecycle = { list: async () => [] } as unknown as RepositoryCliApi;
    const controls = createDashboardControls(
      repositories,
      lifecycle,
      {} as Parameters<typeof createDashboardControls>[2],
    );
    const host = createControlService(controls, lifecycle, createControlReviewReader(database));
    const token = "control-token-for-review-history-parity";
    const handler = createControlHandler({ token, service: host });
    const endpoint = "https://parang.test";
    const remote = createControlClient({
      endpoint,
      token,
      fetch: async (url, init) => handler(new Request(url, init)),
    });
    const dashboard = createDashboardHandler({ controls });
    const run = async (argv: readonly string[]) => {
      const output = fakeIo();
      const code = await runCli(argv, {
        io: output.io,
        createControl: (value) => {
          if (value === undefined) return host;
          expect(value).toBe(endpoint);
          return remote;
        },
      });
      return { code, output };
    };
    const data = (result: Awaited<ReturnType<typeof run>>) => {
      expect(result.output.stderr).toEqual([]);
      expect(result.code).toBe(0);
      return (JSON.parse(result.output.stdout[0]!) as { ok: true; data: unknown }).data;
    };
    const both = async (argv: readonly string[]) => {
      const local = data(await run([...argv, "--json"]));
      expect(data(await run([...argv, "--endpoint", endpoint, "--json"]))).toEqual(local);
      return local;
    };
    const dashboardCards = async () =>
      (
        (await (await dashboard(new Request("http://localhost/dashboard/api/status"))).json()) as {
          cards: { kind: string; pullRequestNumber: number; jobId?: string }[];
        }
      ).cards;

    // Attempts carry the environment; review show fills its latest attempt from the same run.
    const attempts = await both(["review", "attempts", "--job", job.id]);
    expect(attempts).toMatchObject([
      { jobId: job.id, attempt: 1, state: "CANCELLED", environmentId: "local", environmentLabel: localLabel },
    ]);
    expect(await both(["review", "show", job.id])).toMatchObject({
      id: job.id,
      latestAttempt: { number: 1, state: "CANCELLED", environmentId: "local", environmentLabel: localLabel },
    });
    // Human output carries the same data.
    const human = await run(["review", "attempts", "--job", job.id]);
    expect(human.code).toBe(0);
    expect(JSON.parse(human.output.stdout[0]!)).toEqual(attempts);
    // The daemon validates again behind the authenticated endpoint.
    await expect(remote.execute("review.attempts", { limit: 0 })).rejects.toMatchObject({ code: "USAGE" });
    await expect(remote.execute("review.dismiss", { kind: "stopped", target: {} })).rejects.toMatchObject({
      code: "USAGE",
    });

    // The stop identity is discoverable from status on either path.
    const status = (await both(["status"])) as { cards: { kind: string; jobId?: string; stopToken?: string }[] };
    const stoppedCard = status.cards.find((card) => card.kind === "INACTIVE" && card.jobId === job.id);
    if (typeof stoppedCard?.stopToken !== "string") throw new Error("Expected status to expose the stop identity");
    const stopped = { jobId: job.id, stopToken: stoppedCard.stopToken };
    const target = join(directory, "stopped.json");
    await writeFile(target, JSON.stringify(stopped));
    const stale = join(directory, "stale.json");
    await writeFile(stale, JSON.stringify({ ...stopped, stopToken: "stale-stop" }));

    for (const argv of [
      ["review", "dismiss", "stopped", "--target", stale, "--confirm", "--json"],
      ["review", "dismiss", "stopped", "--target", stale, "--confirm", "--endpoint", endpoint, "--json"],
    ]) {
      const conflict = await run(argv);
      expect(conflict.code).toBe(4);
      expect(jsonError(conflict.output).error.code).toBe("CONFLICT");
    }
    const unconfirmed = await run([
      "review",
      "dismiss",
      "stopped",
      "--target",
      target,
      "--endpoint",
      endpoint,
      "--json",
    ]);
    expect(unconfirmed.code).toBe(2);
    expect(await dashboardCards()).toContainEqual(expect.objectContaining({ kind: "INACTIVE", jobId: job.id }));

    // CLI dismissal is reflected on dashboard refresh; a repeat over the endpoint is already handled.
    expect(data(await run(["review", "dismiss", "stopped", "--target", target, "--confirm", "--json"]))).toEqual({
      status: "dismissed",
      kind: "stopped",
      target: stopped,
    });
    expect(
      data(
        await run(["review", "dismiss", "stopped", "--target", target, "--confirm", "--endpoint", endpoint, "--json"]),
      ),
    ).toEqual({ status: "already_dismissed", kind: "stopped", target: stopped });
    expect((await dashboardCards()).some((card) => card.jobId === job.id)).toBeFalse();
    expect(
      database.sqlite
        .query("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'dashboard.stopped_card_dismissed'")
        .get(),
    ).toEqual({ count: 1 });

    // Dashboard dismissal is reflected in CLI status, and the CLI then reports it as handled.
    const merged = {
      repositoryId: "widget",
      pullRequestNumber: 8,
      headSha: mergedHead,
      submittedAt: "2026-08-20T00:00:00.000Z",
    };
    expect(
      ((await both(["status"])) as { cards: { pullRequestNumber: number }[] }).cards.some(
        (card) => card.pullRequestNumber === 8,
      ),
    ).toBeTrue();
    const response = await dashboard(
      new Request("http://localhost/dashboard/api/dismiss", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(merged),
      }),
    );
    expect(response.status).toBe(200);
    expect(
      ((await both(["status"])) as { cards: { pullRequestNumber: number }[] }).cards.some(
        (card) => card.pullRequestNumber === 8,
      ),
    ).toBeFalse();
    const mergedTarget = join(directory, "merged.json");
    await writeFile(mergedTarget, JSON.stringify(merged));
    expect(
      data(
        await run([
          "review",
          "dismiss",
          "merged",
          "--target",
          mergedTarget,
          "--confirm",
          "--endpoint",
          endpoint,
          "--json",
        ]),
      ),
    ).toEqual({ status: "already_dismissed", kind: "merged", target: merged });
    const missing = join(directory, "missing-merged.json");
    await writeFile(missing, JSON.stringify({ ...merged, pullRequestNumber: 99 }));
    const notFound = await run([
      "review",
      "dismiss",
      "merged",
      "--target",
      missing,
      "--confirm",
      "--endpoint",
      endpoint,
      "--json",
    ]);
    expect(notFound.code).toBe(3);
    expect(jsonError(notFound.output).error.code).toBe("NOT_FOUND");
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("#057reg review dismiss merged binds the saved card generation on local and authenticated paths", async () => {
  const database = new ParangDatabase(":memory:");
  const directory = await mkdtemp(join(tmpdir(), "parang-merged-replay-"));
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({
      id: "widget",
      provider: "github",
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
      githubHost: "github.com",
      requirePassedCi: false,
      reviewConfigId: "c".repeat(64),
      policyDigest: "d".repeat(64),
    });
    const head = "e".repeat(40);
    const merge = (submittedAt: string) =>
      repositories.recordCompletedReviewSnapshot({
        repositoryId: "widget",
        pullRequestNumber: 8,
        headSha: head,
        status: "MERGED",
        reviewState: "CHANGES_REQUESTED",
        submittedAt,
      });
    const lifecycle = { list: async () => [] } as unknown as RepositoryCliApi;
    const controls = createDashboardControls(
      repositories,
      lifecycle,
      {} as Parameters<typeof createDashboardControls>[2],
    );
    const host = createControlService(controls, lifecycle, createControlReviewReader(database));
    const token = "control-token-for-merged-replay-fixture";
    const handler = createControlHandler({ token, service: host });
    const endpoint = "https://parang.test";
    const remote = createControlClient({
      endpoint,
      token,
      fetch: async (url, init) => handler(new Request(url, init)),
    });
    const run = async (argv: readonly string[]) => {
      const output = fakeIo();
      const code = await runCli(argv, {
        io: output.io,
        createControl: (value) => {
          if (value === undefined) return host;
          expect(value).toBe(endpoint);
          return remote;
        },
      });
      return { code, output };
    };
    const paths = [["--json"], ["--endpoint", endpoint, "--json"]] as const;
    const mergedCard = async () =>
      (
        (await host.execute("status", {})) as {
          cards: { pullRequestNumber: number; submittedAt?: string; mergedWithoutFix?: boolean }[];
        }
      ).cards.find((card) => card.pullRequestNumber === 8);
    const file = async (name: string, content: unknown) => {
      const path = join(directory, name);
      await writeFile(path, JSON.stringify(content));
      return path;
    };

    // Save the first merged card's identity exactly as status reports it.
    const firstAt = "2026-08-20T00:00:00.000Z";
    merge(firstAt);
    expect(await mergedCard()).toMatchObject({ mergedWithoutFix: true, submittedAt: firstAt });
    const saved = { repositoryId: "widget", pullRequestNumber: 8, headSha: head, submittedAt: firstAt };
    const savedFile = await file("saved.json", saved);
    // A newer merged review of the same head opens a new card before the saved file is replayed.
    const secondAt = "2026-08-21T00:00:00.000Z";
    merge(secondAt);
    expect(await mergedCard()).toMatchObject({ submittedAt: secondAt });

    // The replayed file is stale on both paths and the new card stays.
    for (const suffix of paths) {
      const conflict = await run(["review", "dismiss", "merged", "--target", savedFile, "--confirm", ...suffix]);
      expect(conflict.code).toBe(4);
      expect(jsonError(conflict.output).error.code).toBe("CONFLICT");
    }
    // A file without the generation field (the pre-fix identity) is refused before any call,
    // and the daemon refuses the same payload sent directly.
    const { submittedAt: _generation, ...legacy } = saved;
    const legacyFile = await file("legacy.json", legacy);
    for (const suffix of paths) {
      const refused = await run(["review", "dismiss", "merged", "--target", legacyFile, "--confirm", ...suffix]);
      expect(refused.code).toBe(2);
      expect(jsonError(refused.output).error.code).toBe("USAGE");
    }
    await expect(remote.execute("review.dismiss", { kind: "merged", target: legacy })).rejects.toMatchObject({
      code: "USAGE",
    });
    expect(await mergedCard()).toMatchObject({ submittedAt: secondAt });
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM merged_review_dismissals").get()).toEqual({ count: 0 });

    // The current identity dismisses on the host; the repeat over the endpoint is already handled.
    const current = { ...saved, submittedAt: secondAt };
    const currentFile = await file("current.json", current);
    for (const [suffix, status] of [
      [paths[0], "dismissed"],
      [paths[1], "already_dismissed"],
    ] as const) {
      const result = await run(["review", "dismiss", "merged", "--target", currentFile, "--confirm", ...suffix]);
      expect(result.output.stderr).toEqual([]);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.output.stdout[0]!).data).toEqual({
        status,
        kind: "merged",
        target: current,
      });
    }
    expect(await mergedCard()).toBeUndefined();
    expect(
      database.sqlite
        .query("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'dashboard.merged_review_dismissed'")
        .get(),
    ).toEqual({ count: 1 });

    // The merged identity in help names the generation field.
    const help = fakeIo();
    expect(await runCli(["help", "review", "dismiss"], { io: help.io })).toBe(0);
    expect(help.stdout.at(-1)).toContain("merged: {repositoryId, pullRequestNumber, headSha, submittedAt}");
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("#329 review dismiss refuses a malformed merged generation before the adapter and reports completed replays on both paths", async () => {
  const database = new ParangDatabase(":memory:");
  const directory = await mkdtemp(join(tmpdir(), "parang-dismiss-outcomes-"));
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({
      id: "widget",
      provider: "github",
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
      githubHost: "github.com",
      requirePassedCi: false,
      reviewConfigId: "c".repeat(64),
      policyDigest: "d".repeat(64),
    });
    const mergedHead = "e".repeat(40);
    const mergedAt = "2026-08-21T00:00:00.000Z";
    repositories.recordCompletedReviewSnapshot({
      repositoryId: "widget",
      pullRequestNumber: 8,
      headSha: mergedHead,
      status: "MERGED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: mergedAt,
    });
    const completedHead = "f".repeat(40);
    const completedAt = new Date().toISOString();
    repositories.recordCompletedReviewSnapshot({
      repositoryId: "widget",
      pullRequestNumber: 9,
      headSha: completedHead,
      status: "RESOLVED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: completedAt,
    });
    const lifecycle = { list: async () => [] } as unknown as RepositoryCliApi;
    const real = createDashboardControls(repositories, lifecycle, {} as Parameters<typeof createDashboardControls>[2]);
    const mergedCalls: unknown[][] = [];
    const controls: DashboardControl = {
      ...real,
      dismissMerged: (...args) => {
        mergedCalls.push(args);
        return real.dismissMerged(...args);
      },
    };
    const host = createControlService(controls, lifecycle, createControlReviewReader(database));
    const token = "control-token-for-dismiss-outcomes";
    const handler = createControlHandler({ token, service: host });
    const endpoint = "https://parang.test";
    const remote = createControlClient({
      endpoint,
      token,
      fetch: async (url, init) => handler(new Request(url, init)),
    });
    const run = async (argv: readonly string[]) => {
      const output = fakeIo();
      const code = await runCli(argv, {
        io: output.io,
        createControl: (value) => {
          if (value === undefined) return host;
          expect(value).toBe(endpoint);
          return remote;
        },
      });
      return { code, output };
    };
    const paths = [["--json"], ["--endpoint", endpoint, "--json"]] as const;
    const file = async (name: string, content: unknown) => {
      const path = join(directory, name);
      await writeFile(path, JSON.stringify(content));
      return path;
    };
    type Card = { pullRequestNumber: number; submittedAt?: string; dismissalEpoch?: string };
    const card = async (pullRequestNumber: number) =>
      ((await host.execute("status", {})) as { cards: Card[] }).cards.find(
        (item) => item.pullRequestNumber === pullRequestNumber,
      );
    const merged = { repositoryId: "widget", pullRequestNumber: 8, headSha: mergedHead, submittedAt: mergedAt };
    expect(await card(8)).toMatchObject({ submittedAt: mergedAt });

    // A malformed generation is USAGE on the host and over the authenticated endpoint; the adapter is never called.
    for (const submittedAt of ["not-a-time", "2026-13-01T00:00:00.000Z"]) {
      const target = { ...merged, submittedAt };
      const malformedFile = await file("merged-malformed.json", target);
      for (const suffix of paths) {
        const refused = await run(["review", "dismiss", "merged", "--target", malformedFile, "--confirm", ...suffix]);
        expect(refused.code).toBe(2);
        expect(jsonError(refused.output).error.code).toBe("USAGE");
      }
      await expect(host.execute("review.dismiss", { kind: "merged", target })).rejects.toMatchObject({
        code: "USAGE",
      });
      await expect(remote.execute("review.dismiss", { kind: "merged", target })).rejects.toMatchObject({
        code: "USAGE",
      });
    }
    expect(mergedCalls).toEqual([]);

    // A valid older generation reaches the adapter and stays a stale CONFLICT on both paths.
    const staleFile = await file("merged-stale.json", { ...merged, submittedAt: "2026-08-20T00:00:00.000Z" });
    for (const suffix of paths) {
      const conflict = await run(["review", "dismiss", "merged", "--target", staleFile, "--confirm", ...suffix]);
      expect(conflict.code).toBe(4);
      expect(jsonError(conflict.output).error.code).toBe("CONFLICT");
    }
    expect(mergedCalls).toHaveLength(2);
    expect(await card(8)).toMatchObject({ submittedAt: mergedAt });

    // Completed: a fresh dismissal, then exact replays on both paths are already handled; a stale epoch conflicts.
    const completedCard = await card(9);
    if (typeof completedCard?.dismissalEpoch !== "string") throw new Error("Expected a completed card identity");
    const completed = {
      repositoryId: "widget",
      pullRequestNumber: 9,
      headSha: completedHead,
      submittedAt: completedAt,
      dismissalEpoch: completedCard.dismissalEpoch,
    };
    const completedFile = await file("completed.json", completed);
    const staleCompletedFile = await file("completed-stale.json", {
      ...completed,
      dismissalEpoch: "2000-01-01T00:00:00.000Z",
    });
    for (const [suffix, status] of [
      [paths[0], "dismissed"],
      [paths[1], "already_dismissed"],
      [paths[0], "already_dismissed"],
    ] as const) {
      const result = await run(["review", "dismiss", "completed", "--target", completedFile, "--confirm", ...suffix]);
      expect(result.output.stderr).toEqual([]);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.output.stdout[0]!).data).toEqual({ status, kind: "completed", target: completed });
    }
    for (const suffix of paths) {
      const conflict = await run([
        "review",
        "dismiss",
        "completed",
        "--target",
        staleCompletedFile,
        "--confirm",
        ...suffix,
      ]);
      expect(conflict.code).toBe(4);
      expect(jsonError(conflict.output).error.code).toBe("CONFLICT");
    }
    expect(await card(9)).toBeUndefined();
    // Manual admission can change the PR's current head before discovery
    // records another completion or assignment ingress writes a request.
    markLocalReady(repositories);
    for (const number of [11, 12]) {
      const old = { ...completed, pullRequestNumber: number };
      repositories.recordCompletedReviewSnapshot({ ...old, status: "RESOLVED", reviewState: "APPROVED" });
      expect(await card(number)).toMatchObject(old);
      const target = await file(`manual-${number}.json`, old);
      if (number === 12)
        expect((await run(["review", "dismiss", "completed", "--target", target, "--confirm", "--json"])).code).toBe(0);
      const headSha = "b".repeat(40);
      const ci = recordCurrentCiSnapshot(repositories, "widget", number, headSha, "PASSED");
      const job = repositories.enqueueReviewForPassedHead(
        "widget",
        number,
        headSha,
        {
          baseSha: "a".repeat(40),
          reviewConfigId: "c".repeat(64),
          policyDigest: "d".repeat(64),
          observedDescriptionDigest: "d".repeat(64),
          projectionDigest: "e".repeat(64),
        },
        ci,
        true,
        0,
        "manual",
      );
      if (!job) throw new Error("expected manual review");
      if (number === 11) expect(repositories.claimNextReviewJob()?.id).toBe(job.id);
      const active = { headSha, kind: number === 11 ? "RUNNING" : "QUEUED", jobId: job.id };
      expect(await card(number)).toMatchObject(active);
      const dismissals = () =>
        database.sqlite
          .query("SELECT * FROM completed_review_card_dismissals WHERE repository_id=? AND pull_request_number=?")
          .all("widget", number);
      const before = dismissals();
      expect(before).toHaveLength(number === 11 ? 0 : 1);
      for (const suffix of paths) {
        const stale = await run(["review", "dismiss", "completed", "--target", target, "--confirm", ...suffix]);
        expect(stale.code).toBe(4);
        expect(jsonError(stale.output).error.code).toBe("CONFLICT");
        expect(dismissals()).toEqual(before);
        expect(await card(number)).toMatchObject(active);
      }
    }
    for (const number of [10, 9]) {
      const first = { ...completed, pullRequestNumber: number };
      if (number === 10) {
        repositories.recordCompletedReviewSnapshot({ ...first, status: "RESOLVED", reviewState: "APPROVED" });
        expect(await card(number)).toMatchObject(first);
      }
      const oldFile = await file(`superseded-${number}.json`, first);
      const next = {
        repositoryId: "widget",
        pullRequestNumber: number,
        headSha: "b".repeat(40),
        submittedAt: new Date(Date.parse(completedAt) + 1000).toISOString(),
      };
      repositories.recordCompletedReviewSnapshot({ ...next, status: "RESOLVED", reviewState: "APPROVED" });
      for (const suffix of paths) {
        expect(await card(number)).toMatchObject(next);
        const stale = await run(["review", "dismiss", "completed", "--target", oldFile, "--confirm", ...suffix]);
        expect(stale.code).toBe(4);
        expect(jsonError(stale.output).error.code).toBe("CONFLICT");
      }
    }
    expect(
      database.sqlite
        .query("SELECT COUNT(*) AS count FROM completed_review_card_dismissals WHERE repository_id = 'widget'")
        .get(),
    ).toEqual({ count: 2 });
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("#396 review status --inspect-ci is explicit and keeps local and authenticated endpoint output identical", async () => {
  const url = "https://github.com/acme/widget/pull/7";
  const headSha = "a".repeat(40);
  const baseSha = "b".repeat(40);
  const observedAt = "2026-12-18T00:00:00.000Z";
  type CiInspectionFixture =
    | {
        readonly status: "confirmed";
        readonly reason: "queued_check_in_successful_actions_attempt";
        readonly check: Readonly<{ readonly name: string; readonly link: string | null }>;
        readonly workflowRunLink: string | null;
        readonly observedAt: string;
        readonly message: string;
      }
    | {
        readonly status: "unknown";
        readonly reason: null;
        readonly check: null;
        readonly workflowRunLink: null;
        readonly observedAt: string;
        readonly message: null;
      };
  const confirmed: CiInspectionFixture = {
    status: "confirmed",
    reason: "queued_check_in_successful_actions_attempt",
    check: {
      name: "Affected path validation / test:packages/coding-agent/test/sdk-downgrade-rollback.test.ts",
      link: "https://github.com/acme/widget/runs/153608939094",
    },
    workflowRunLink: "https://github.com/acme/widget/actions/runs/49836882299",
    observedAt: "2026-12-18T01:02:03.000Z",
    message: "GitHub still reports a queued check for a completed workflow. Required CI is still pending.",
  };
  const unknown: CiInspectionFixture = {
    status: "unknown",
    reason: null,
    check: null,
    workflowRunLink: null,
    observedAt: "2026-12-18T01:02:03.000Z",
    message: null,
  };
  const job = {
    id: "job-7",
    repositoryId: "acme/widget",
    pullRequestNumber: 7,
    pullRequestUrl: url,
    headSha,
    baseSha,
    state: "QUEUED",
    priority: 0,
    requestedAt: observedAt,
    cancellable: false,
    cancellation: null,
  };
  const reader: ControlReviewReader = {
    repository: (host, owner, name) =>
      host === "github.com" && owner.toLowerCase() === "acme" && name.toLowerCase() === "widget"
        ? { id: "acme/widget", owner: "acme", name: "widget" }
        : null,
    observedHead: () => ({ sha: headSha, observedAt, source: "ci_observation" as const }),
    list: (filter) =>
      [job]
        .filter(
          (value) =>
            (filter.repositoryId === undefined || value.repositoryId === filter.repositoryId) &&
            (filter.state === undefined || value.state === filter.state) &&
            (filter.pullRequestNumber === undefined || value.pullRequestNumber === filter.pullRequestNumber) &&
            (filter.headSha === undefined || value.headSha.toLowerCase() === filter.headSha.toLowerCase()),
        )
        .slice(filter.offset ?? 0, (filter.offset ?? 0) + (filter.limit ?? 200)),
    get: (jobId) => (jobId === job.id ? job : undefined),
    attempts: () => [],
  };
  const forbidden = () => {
    throw new Error("Review status is read only");
  };
  const requests: unknown[] = [];
  let inspection: CiInspectionFixture = confirmed;
  const host = createControlService(
    new Proxy({} as DashboardControl, { get: forbidden }),
    { list: async () => [], add: forbidden, remove: () => false, status: forbidden } as unknown as RepositoryCliApi,
    reader,
    async (request: unknown) => {
      requests.push(request);
      return inspection;
    },
  );
  const token = "control-token-for-inspect-ci-parity";
  const endpoint = "https://parang.test";
  const handler = createControlHandler({ token, service: host });
  const remote = createControlClient({
    endpoint,
    token,
    fetch: async (input, init) => handler(new Request(input, init)),
  });
  const run = async (argv: readonly string[]) => {
    const output = fakeIo();
    const code = await runCli(argv, {
      io: output.io,
      createControl: (value) => {
        if (value === undefined) return host;
        expect(value).toBe(endpoint);
        return remote;
      },
    });
    return { code, output };
  };
  const data = (result: Awaited<ReturnType<typeof run>>) => {
    expect(result.output.stderr).toEqual([]);
    expect(result.code).toBe(0);
    return (JSON.parse(result.output.stdout[0]!) as { ok: true; data: Record<string, unknown> }).data;
  };

  // Ordinary status keeps its shape and makes no inspection call on either path.
  const localDefault = data(await run(["review", "status", url, "--json"]));
  const remoteDefault = data(await run(["review", "status", url, "--endpoint", endpoint, "--json"]));
  expect(remoteDefault).toEqual(localDefault);
  expect(localDefault).not.toHaveProperty("ciInspection");
  expect(requests).toEqual([]);

  // The explicit flag forwards inspectCi:true and returns the same bounded projection locally and remotely.
  const local = data(await run(["review", "status", url, "--inspect-ci", "--json"]));
  expect(local).toMatchObject({ ciInspection: confirmed });
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    repository: { id: "acme/widget", host: "github.com", owner: "acme", name: "widget" },
    pullRequestNumber: 7,
    headSha,
    baseSha,
    observedAt,
  });
  const remoteData = data(await run(["review", "status", url, "--inspect-ci", "--endpoint", endpoint, "--json"]));
  expect(remoteData).toEqual(local);
  expect(requests).toHaveLength(2);

  // Human output is the same inspection projection without the JSON envelope.
  const humanLocal = await run(["review", "status", url, "--inspect-ci"]);
  expect(humanLocal.code).toBe(0);
  expect(humanLocal.output.stderr).toEqual([]);
  expect(JSON.parse(humanLocal.output.stdout[0]!)).toEqual(local);
  const humanRemote = await run(["review", "status", url, "--inspect-ci", "--endpoint", endpoint]);
  expect(JSON.parse(humanRemote.output.stdout[0]!)).toEqual(local);

  // Unknown inspection data is serialized identically on both paths.
  inspection = unknown;
  const unknownLocal = data(await run(["review", "status", url, "--inspect-ci", "--json"]));
  expect(unknownLocal).toMatchObject({ ciInspection: unknown });
  const unknownRemote = data(await run(["review", "status", url, "--inspect-ci", "--endpoint", endpoint, "--json"]));
  expect(unknownRemote).toEqual(unknownLocal);

  // The daemon validates inspectCi again behind the authenticated endpoint.
  await expect(remote.execute("review.status", { url, inspectCi: "yes" })).rejects.toMatchObject({ code: "USAGE" });
  await expect(remote.execute("review.status", { url, inspectCi: true, extra: true })).rejects.toMatchObject({
    code: "USAGE",
  });
});

type SyntheticInspectionFailure =
  | { readonly kind: "rest"; readonly path: string; readonly status: number }
  | { readonly kind: "graphql"; readonly after: string };

function syntheticInspectionGateway(input: {
  readonly owner?: string;
  readonly name?: string;
  readonly head: string;
  readonly base: string;
}) {
  const owner = input.owner ?? "acme";
  const name = input.name ?? "widget";
  const slug = `${owner}/${name}`;
  const root = `repos/${slug}`;
  const runLink = `https://github.com/${slug}/actions/runs/23`;
  const checkName = "test (linux)";
  const completed = { status: "completed", conclusion: "success" } as const;
  const app = { id: 99, slug: "github-actions" };
  const head = input.head;
  const base = input.base;
  let attempt = 2;
  let rerunAfter: string | undefined;
  let failure: SyntheticInspectionFailure | undefined;
  let onRead: ((path: string) => void) | undefined;
  const runCalls: string[][] = [];
  const pullRequestCalls: Array<{ readonly owner: string; readonly repo: string; readonly number: number }> = [];
  let authCalls = 0;
  const result = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
  const runRecord = () => ({
    id: 23,
    head_sha: head,
    check_suite_id: 19,
    run_attempt: attempt,
    repository: { full_name: slug },
    ...completed,
  });
  const checkRecord = (id: number, job: number) => ({
    id,
    name: checkName,
    head_sha: head,
    check_suite: { id: 19 },
    app,
    details_url: `${runLink}/job/${job}`,
    ...(id === 11 ? { status: "queued", conclusion: null } : completed),
  });
  const jobRecord = (id: number, checkId: number) => ({
    id,
    head_sha: head,
    run_id: 23,
    run_attempt: attempt,
    check_run_url: `https://api.github.com/${root}/check-runs/${checkId}`,
    ...(id === 31 ? { status: "queued", conclusion: null } : completed),
  });
  const context = (id: number, job: number, status: string, conclusion: string | null) => ({
    __typename: "CheckRun",
    databaseId: id,
    name: checkName,
    status,
    conclusion,
    completedAt: conclusion === "SUCCESS" ? "2026-12-18T00:56:44Z" : null,
    detailsUrl: `${runLink}/job/${job}`,
    checkSuite: { workflowRun: { workflow: { name: "CI" } } },
  });
  const firstPage = {
    data: {
      repository: {
        pullRequest: {
          headRefOid: head,
          baseRefOid: base,
          commits: {
            nodes: [
              {
                commit: {
                  id: "commit-id",
                  oid: head,
                  checkSuites: {
                    nodes: [{ status: "completed", conclusion: "success", checkRuns: { totalCount: 2 } }],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                  statusCheckRollup: {
                    state: "PENDING",
                    contexts: {
                      nodes: [context(11, 31, "QUEUED", null)],
                      pageInfo: { hasNextPage: true, endCursor: "next" },
                    },
                  },
                },
              },
            ],
          },
        },
      },
    },
  };
  const secondPage = {
    data: {
      node: {
        oid: head,
        statusCheckRollup: {
          state: "PENDING",
          contexts: {
            nodes: [context(12, 32, "COMPLETED", "SUCCESS")],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    },
  };
  const restRecord = (path: string): unknown => {
    if (path === "check-runs/11") return checkRecord(11, 31);
    if (path === "check-runs/12") return checkRecord(12, 32);
    if (path === "check-suites/19") return { id: 19, head_sha: head, app, ...completed };
    if (path === "actions/runs/23") return runRecord();
    if (path === `actions/runs/23/attempts/${attempt}`) return runRecord();
    if (path === "actions/jobs/31") return jobRecord(31, 11);
    if (path === "actions/jobs/32") return jobRecord(32, 12);
    throw new Error(`unexpected inspection path: ${path}`);
  };
  const gateway = {
    run: async (args: readonly string[]) => {
      runCalls.push([...args]);
      if (args[0] === "pr" && args[1] === "view") {
        return result({
          number: Number(args[2]),
          author: { login: "author" },
          reviewRequests: [],
          headRefOid: head,
          baseRefOid: base,
          baseRefName: "main",
          title: "Queued check inspection",
          body: "Synthetic GitHub response fixture",
          state: "OPEN",
          isDraft: false,
          mergeable: "MERGEABLE",
        });
      }
      if (args[0] === "api" && args[1] === "graphql") {
        const after = args.find((arg) => arg.startsWith("after="))?.slice("after=".length);
        if (failure?.kind === "graphql" && failure.after === after)
          return result({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] });
        if (after === "next") return result(secondPage);
        if (after !== undefined) throw new Error(`unexpected GraphQL cursor ${after}`);
        return result(firstPage);
      }
      if (args[0] === "api" && typeof args[1] === "string" && args[1].startsWith(`${root}/`)) {
        const path = args[1].slice(root.length + 1);
        if (args.slice(2).join(" ") !== "--method GET") throw new Error("inspection must only GET");
        if (failure?.kind === "rest" && failure.path === path)
          return { exitCode: 1, stdout: "", stderr: `gh: HTTP ${failure.status}` };
        onRead?.(path);
        const record = restRecord(path);
        if (rerunAfter === path) {
          rerunAfter = undefined;
          attempt = 3;
        }
        return result(record);
      }
      throw new Error(`unexpected gh command: ${args.join(" ")}`);
    },
    getPullRequest: async (pr: { readonly owner: string; readonly repo: string; readonly number: number }) => {
      pullRequestCalls.push({ ...pr });
      return {
        number: pr.number,
        authorLogin: "author",
        requestedReviewers: [],
        headRefOid: head,
        baseRefOid: base,
        baseRefName: "main",
        title: "Queued check inspection",
        body: "Synthetic GitHub response fixture",
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE",
      };
    },
    verifyUser: async () => {
      authCalls += 1;
      throw new Error("Inspection must not authenticate");
    },
  } as unknown as GhGateway;
  return {
    gateway,
    runCalls,
    pullRequestCalls,
    root,
    runLink,
    checkName,
    get authCalls() {
      return authCalls;
    },
    get attempt() {
      return attempt;
    },
    resetCalls() {
      runCalls.length = 0;
      pullRequestCalls.length = 0;
      authCalls = 0;
    },
    resetScenario() {
      attempt = 2;
      rerunAfter = undefined;
      failure = undefined;
      onRead = undefined;
    },
    setAttempt(value: number) {
      attempt = value;
    },
    setRerunAfter(path: string | undefined) {
      rerunAfter = path;
    },
    setFailure(value: SyntheticInspectionFailure | undefined) {
      failure = value;
    },
    setOnRead(value: ((path: string) => void) | undefined) {
      onRead = value;
    },
  };
}

test("#396 production inspection adapter covers pagination, rerun, errors and recovery in both CLI modes", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured: RepositoryConfig = {
      ...repository,
      requirePassedCi: false,
      requiredCiChecks: ["test (linux)"],
    };
    seedRepositories(repositories, [configured]);
    const stored = repositories.getEnabledRepository(configured.id)!;
    const head = "a".repeat(40);
    const base = "b".repeat(40);
    const description = createDescriptionObservationV1({
      title: "Queued check inspection",
      body: "Synthetic GitHub inspection fixture",
    });
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha: head,
      baseSha: base,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    });
    const job = repositories.recordCiAndEnqueue(configured.id, 7, head, "PENDING", undefined, {
      baseSha: base,
      reviewConfigId: stored.reviewConfigId!,
      policyDigest: stored.policyDigest!,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    });
    if (!job) throw new Error("Expected inspection fixture review job");
    const synthetic = syntheticInspectionGateway({ head, base });
    const api = createProductionRepositoryCliApi({
      config: { providers: {} },
      repositories,
      gateway: synthetic.gateway,
      webhookUrl: "",
      webhookSecret: "",
    });
    const forbidden = () => {
      throw new Error("Review status is read only");
    };
    const host = createControlService(
      new Proxy({} as DashboardControl, { get: forbidden }),
      api,
      createControlReviewReader(database),
    );
    const token = "control-token-for-real-inspection-parity";
    const endpoint = "https://parang.test";
    const handler = createControlHandler({ token, service: host });
    const remote = createControlClient({
      endpoint,
      token,
      fetch: async (input, init) => handler(new Request(input, init)),
    });
    const invoke = async (mode: "local" | "remote", argv: readonly string[]) => {
      const output = fakeIo();
      const code = await runCli(mode === "remote" ? ["--endpoint", endpoint, ...argv] : argv, {
        io: output.io,
        createControl: (value) => {
          if (mode === "local") {
            expect(value).toBeUndefined();
            return host;
          }
          expect(value).toBe(endpoint);
          return remote;
        },
      });
      expect(output.stderr).toEqual([]);
      expect(code).toBe(0);
      return (JSON.parse(output.stdout[0]!) as { ok: true; data: Record<string, unknown> }).data;
    };
    const url = "https://github.com/acme/widget/pull/7";
    const persistentState = () => ({
      changes: database.sqlite.query("SELECT total_changes() AS count").get(),
      jobs: database.sqlite.query("SELECT * FROM review_jobs ORDER BY id").all(),
      snapshots: database.sqlite.query("SELECT * FROM ci_snapshots ORDER BY rowid").all(),
      runs: database.sqlite.query("SELECT * FROM review_runs ORDER BY rowid").all(),
      requests: database.sqlite.query("SELECT * FROM review_requests ORDER BY rowid").all(),
    });
    const pr = { owner: "acme", repo: "widget", number: 7 };
    const observeChecks = async () => {
      const checks = await getPullRequestGraphQlChecks(synthetic.gateway.run, pr, head);
      return {
        checks,
        rollupState: checks.rollupState,
        running: checks.map(({ name, state, running }) => ({ name, state, running })),
        status: evaluateCi(stored, head, base, checks).status,
        fingerprint: ciAuthorizationFingerprint(stored, head, base, checks),
      };
    };
    synthetic.resetScenario();
    const checksBefore = await observeChecks();
    expect(checksBefore.running).toEqual([
      { name: synthetic.checkName, state: "QUEUED", running: true },
      { name: synthetic.checkName, state: "SUCCESS", running: false },
    ]);
    expect(checksBefore.status).toBe("PENDING");
    synthetic.resetCalls();
    const stateBefore = persistentState();
    const restPaths = () =>
      synthetic.runCalls
        .filter((args) => typeof args[1] === "string" && args[1].startsWith(`${synthetic.root}/`))
        .map((args) => args[1]!.slice(synthetic.root.length + 1));
    const graphqlCursors = () =>
      synthetic.runCalls
        .filter((args) => args[0] === "api" && args[1] === "graphql")
        .map((args) => args.find((arg) => arg.startsWith("after=")) ?? "initial");
    const expectReadOnlyCalls = () => {
      for (const args of synthetic.runCalls) {
        if (args[0] === "api" && args[1] === "graphql") {
          expect(args.some((arg) => arg.startsWith("query="))).toBeTrue();
          expect(args.join(" ").toLowerCase()).not.toContain("mutation");
        } else {
          expect(args[0]).toBe("api");
          expect(args[1]?.startsWith(`${synthetic.root}/`)).toBeTrue();
          expect(args.slice(2)).toEqual(["--method", "GET"]);
        }
      }
      expect(synthetic.authCalls).toBe(0);
    };
    const ordinaryLocal = await invoke("local", ["review", "status", url, "--json"]);
    const ordinaryRemote = await invoke("remote", ["review", "status", url, "--json"]);
    expect(ordinaryRemote).toEqual(ordinaryLocal);
    expect(ordinaryLocal).not.toHaveProperty("ciInspection");
    expect(ordinaryLocal).toMatchObject({ disposition: "queued", currentJob: { id: job.id, baseSha: base } });
    expect(synthetic.runCalls).toEqual([]);
    expect(synthetic.pullRequestCalls).toEqual([]);
    expect(synthetic.authCalls).toBe(0);
    const observedAt = (ordinaryLocal as { observedHead: { observedAt: string } }).observedHead.observedAt;
    const confirmed = {
      status: "confirmed",
      reason: "queued_check_in_successful_actions_attempt",
      check: { name: synthetic.checkName, link: `${synthetic.runLink}/job/31` },
      workflowRunLink: synthetic.runLink,
      observedAt,
      message: "GitHub still reports a queued check for a completed workflow. Required CI is still pending.",
    };
    const unknown = {
      status: "unknown",
      reason: null,
      check: null,
      workflowRunLink: null,
      observedAt,
      message: null,
    };
    const expectConfirmedCalls = (attemptNumber = 2) => {
      expect(restPaths()).toEqual([
        "check-runs/11",
        "check-suites/19",
        "actions/runs/23",
        `actions/runs/23/attempts/${attemptNumber}`,
        "check-runs/12",
        "actions/jobs/32",
        "actions/jobs/31",
        "actions/runs/23",
      ]);
      expect(graphqlCursors()).toEqual(["initial", "after=next", "initial", "after=next"]);
      expect(synthetic.pullRequestCalls).toHaveLength(2);
      expect(synthetic.pullRequestCalls[0]).toEqual(pr);
      expectReadOnlyCalls();
    };
    const inspectionOf = (result: Record<string, unknown>) =>
      (result as { readonly ciInspection?: unknown }).ciInspection;
    let localConfirmed: Record<string, unknown> | undefined;
    for (const mode of ["local", "remote"] as const) {
      synthetic.resetScenario();
      synthetic.resetCalls();
      const confirmedResult = await invoke(mode, ["review", "status", url, "--inspect-ci", "--json"]);
      expect(confirmedResult).toMatchObject({ disposition: "queued" });
      expect(inspectionOf(confirmedResult)).toEqual(confirmed);
      expectConfirmedCalls();
      expect(persistentState()).toEqual(stateBefore);
      if (mode === "local") localConfirmed = confirmedResult;
      else {
        if (localConfirmed === undefined) throw new Error("Expected local confirmation result");
        expect(confirmedResult).toEqual(localConfirmed);
      }
      for (const triggerPath of ["actions/jobs/31", "actions/jobs/32"] as const) {
        synthetic.resetScenario();
        synthetic.setRerunAfter(triggerPath);
        synthetic.resetCalls();
        const rerun = await invoke(mode, ["review", "status", url, "--inspect-ci", "--json"]);
        expect(inspectionOf(rerun)).toEqual(unknown);
        expect(synthetic.attempt).toBe(3);
        expectReadOnlyCalls();
        expect(persistentState()).toEqual(stateBefore);
        synthetic.resetCalls();
        const recovered = await invoke(mode, ["review", "status", url, "--inspect-ci", "--json"]);
        expect(inspectionOf(recovered)).toEqual(confirmed);
        expectConfirmedCalls(3);
      }
      const failures: readonly { readonly failure: SyntheticInspectionFailure }[] = [
        { failure: { kind: "rest", path: "actions/jobs/32", status: 404 } },
        { failure: { kind: "rest", path: "check-suites/19", status: 429 } },
        { failure: { kind: "rest", path: "actions/runs/23", status: 502 } },
        { failure: { kind: "graphql", after: "next" } },
      ];
      for (const { failure } of failures) {
        synthetic.resetScenario();
        synthetic.setFailure(failure);
        synthetic.resetCalls();
        const failed = await invoke(mode, ["review", "status", url, "--inspect-ci", "--json"]);
        expect(inspectionOf(failed)).toEqual(unknown);
        expectReadOnlyCalls();
        expect(persistentState()).toEqual(stateBefore);
        if (failure.kind === "rest") expect(restPaths().at(-1)).toBe(failure.path);
        else expect(graphqlCursors()).toEqual(["initial", "after=next"]);
        synthetic.setFailure(undefined);
        synthetic.resetCalls();
        const recovered = await invoke(mode, ["review", "status", url, "--inspect-ci", "--json"]);
        expect(inspectionOf(recovered)).toEqual(confirmed);
        expectConfirmedCalls();
      }
    }
    synthetic.resetScenario();
    synthetic.resetCalls();
    const ordinaryAfter = await invoke("local", ["review", "status", url, "--json"]);
    const ordinaryAfterRemote = await invoke("remote", ["review", "status", url, "--json"]);
    expect(ordinaryAfterRemote).toEqual(ordinaryAfter);
    expect(ordinaryAfter).toEqual(ordinaryLocal);
    expect(synthetic.runCalls).toEqual([]);
    expect(synthetic.pullRequestCalls).toEqual([]);
    expect(synthetic.authCalls).toBe(0);
    const checksAfter = await observeChecks();
    expect(checksAfter).toEqual(checksBefore);
    synthetic.resetCalls();
    expect(persistentState()).toEqual(stateBefore);
  } finally {
    database.close();
  }
});

test("#057reg review attempts refuses explicit null paging behind the authenticated endpoint", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const lifecycle = { list: async () => [] } as unknown as RepositoryCliApi;
    const controls = createDashboardControls(
      new Repositories(database),
      lifecycle,
      {} as Parameters<typeof createDashboardControls>[2],
    );
    const token = "control-token-for-null-paging-fixture";
    const handler = createControlHandler({
      token,
      service: createControlService(controls, lifecycle, createControlReviewReader(database)),
    });
    const remote = createControlClient({
      endpoint: "https://parang.test",
      token,
      fetch: async (url, init) => handler(new Request(url, init)),
    });
    // Omission is the default page; JSON null is a malformed value.
    expect(await remote.execute("review.attempts", {})).toEqual([]);
    for (const input of [{ limit: null }, { offset: null }, { limit: null, offset: null }])
      await expect(remote.execute("review.attempts", input)).rejects.toMatchObject({ code: "USAGE" });
  } finally {
    database.close();
  }
});
