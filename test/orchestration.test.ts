import { expect, test } from "bun:test";

import { mergeReview } from "../src/workers/merge.js";
import { publishReview } from "../src/workers/publication.js";
import { runReview } from "../src/workers/review.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import type { CommandRequest } from "../src/github-user/types.js";
import type { ProviderAdapterMap, ProviderRequest } from "../src/providers/types.js";
import { parseHex, parseUuid, type RouteOutputMetadata } from "../src/contracts/schemas.js";
import type { ProviderTool } from "../src/providers/types.js";
import { Repositories } from "../src/storage/repositories.js";
import { ParangDatabase } from "../src/storage/database.js";
import { processCiObservation } from "../src/workers/ci-gate.js";
import { runOneReview } from "../src/workers/scheduler.js";

const headSha = "a".repeat(40);
const pr = { owner: "acme", repo: "widget", number: 7, headSha };
const reasoning = { P1: "high", P2: "high", P3: "high", P4: "medium", P5: "medium" } as const;
const outputMetadata: RouteOutputMetadata = {
  runId: parseUuid("11111111-1111-4111-8111-111111111111"),
  inputDigest: parseHex("b".repeat(64), 64, 64),
  headSha: parseHex(headSha, 40, 40),
  baseSha: parseHex("c".repeat(40), 40, 40),
};
const noOpTool: ProviderTool = {
  name: "parang_bundle_read",
  call: () => ({ status: "ok" }),
  transcriptDigest: () => "d".repeat(64),
  transcript: () => ({ calls: [] }),
};

function primaryOutput(routeId: keyof typeof reasoning): string {
  return JSON.stringify({ schemaVersion: 1, ...outputMetadata, kind: "primary", payload: { perspectiveId: routeId, completion: "COMPLETE", findings: [], limitations: [] } });
}

function successfulAdapters(calls: string[]): ProviderAdapterMap {
  const adapter = (providerId: keyof ProviderAdapterMap) => ({ providerId, invoke: async (request: ProviderRequest) => {
    calls.push(`${request.routeId}:${providerId}:${request.reasoning}:${request.prompt}`);
    expect(request.prompt).not.toContain("/tmp/parang-workspace");
    return { kind: "success" as const, output: primaryOutput(request.routeId as keyof typeof reasoning) };
  } });
  return {
    codex_oauth: adapter("codex_oauth"), kimi_code_oauth: adapter("kimi_code_oauth"),
    opencode_go_api: adapter("opencode_go_api"), openrouter_api: adapter("openrouter_api"),
  };
}

test("a non-current CI/head produces zero review side effects", async () => {
  const calls: string[] = [];
  const outcome = await runReview({
    adapters: successfulAdapters(calls), credentials: { codex_oauth: { value: "test" } },
    isCurrent: async () => false,
    cloneAndBuildPrompt: async () => { calls.push("clone"); return "unexpected"; },
    expectedOutput: outputMetadata,
    toolForRoute: () => noOpTool,
  });

  expect(outcome).toEqual({ kind: "stale", attempts: [] });
  expect(calls).toEqual([]);
});
test("an exhausted shared review budget invokes no route or prompt builder", async () => {
  const calls: string[] = [];
  const budget = { deadlineMs: Date.now() + 60_000, remainingRouteAttempts: 0, signal: new AbortController().signal, now: Date.now, dispose: () => {} };
  const outcome = await runReview({
    adapters: successfulAdapters(calls), credentials: { codex_oauth: { value: "test" } },
    isCurrent: async () => true, cloneAndBuildPrompt: async () => { calls.push("build"); return "unexpected"; },
    expectedOutput: outputMetadata, toolForRoute: () => noOpTool, budget,
  });
  expect(outcome).toEqual({ kind: "exhausted", routeId: "P1", attempts: [] });
  expect(calls).toEqual([]);
});

test("passed current head reviews primary perspectives serially with each route's policy reasoning", async () => {
  const calls: string[] = [];
  const outcome = await runReview({
    adapters: successfulAdapters(calls), credentials: { codex_oauth: { value: "test" }, kimi_code_oauth: { value: "test" }, opencode_go_api: { value: "test" } },
    isCurrent: async () => true,
    cloneAndBuildPrompt: async (routeId) => { calls.push(`build:${routeId}`); return `prompt-${routeId}`; },
    expectedOutput: outputMetadata,
    toolForRoute: () => noOpTool,
  });

  expect(outcome.kind).toBe("completed");
  if (outcome.kind !== "completed") throw new Error("Expected completed review");
  expect([...outcome.results.keys()]).toEqual(["P1", "P2", "P3", "P4", "P5"]);
  expect(calls).toEqual([
    "build:P1", "P1:codex_oauth:high:prompt-P1",
    "build:P2", "P2:codex_oauth:high:prompt-P2",
    "build:P3", "P3:codex_oauth:xhigh:prompt-P3",
    "build:P4", "P4:codex_oauth:low:prompt-P4",
    "build:P5", "P5:codex_oauth:low:prompt-P5",
  ]);
});

test("a stale head prevents publication and merge before either GitHub mutation", async () => {
  const repositoryCalls: string[] = [];
  const repositories = {
    reserveAction: () => { repositoryCalls.push("reserve"); return true; },
    releaseActionReservation: () => repositoryCalls.push("release"),
    completeActionReservation: () => repositoryCalls.push("complete"),
    appendAudit: () => repositoryCalls.push("audit"),
  } as unknown as Repositories;
  const gateway: GhGateway = {
    verifyUser: async () => ({ login: "owner" }), getPullRequest: async () => { throw new Error("must not read PR"); },
    getPullRequestChecks: async () => { throw new Error("must not read checks"); }, run: async () => { throw new Error("must not publish"); },
  };
  let mergeCalls = 0;
  const runner = async (_request: CommandRequest) => { mergeCalls += 1; return { exitCode: 0, stdout: "", stderr: "" }; };

  expect(await publishReview("REQUEST_CHANGES", { repositories, repositoryId: "repo", gateway, isCurrent: async () => false, pr, body: "body" })).toEqual({ kind: "stale" });
  expect(await mergeReview({ repositories, repositoryId: "repo", credential: { kind: "github_user", token: "test" }, runner, pr, method: "SQUASH", reviewOnly: false, canMergeCurrentHead: async () => false })).toEqual({ kind: "stale" });
  expect(repositoryCalls).toEqual([]);
  expect(mergeCalls).toBe(0);
});
test("publication rechecks the exact head after reservation before mutating GitHub", async () => {
  const calls: string[] = [];
  const repositories = {
    reserveAction: () => { calls.push("reserve"); return true; },
    releaseActionReservation: () => calls.push("release"),
    heartbeatActionReservation: () => calls.push("heartbeat"),
    completeActionReservation: () => calls.push("complete"),
    markActionAmbiguous: () => calls.push("ambiguous"),
  } as unknown as Repositories;
  const gateway: GhGateway = {
    verifyUser: async () => ({ login: "owner" }),
    getPullRequest: async () => { throw new Error("must not read PR"); },
    getPullRequestChecks: async () => { throw new Error("must not read checks"); },
    run: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }),
  };
  let checks = 0;

  expect(await publishReview("MERGE_READY", {
    repositories, repositoryId: "repo", gateway, pr, body: "body\n<!-- parang:test:MERGE_READY -->",
    isCurrent: async () => ++checks === 1,
  })).toEqual({ kind: "stale" });
  expect(calls).toEqual(["reserve", "heartbeat", "release"]);
});
test("CI polling persists PENDING before scheduling exactly one PASSED current-head review", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ id: "repo-1", provider: "github", externalId: "123", owner: "acme", name: "widget", defaultBranch: "main" });

    expect(processCiObservation(repositories, { repositoryId: "repo-1", pullRequestNumber: 7, headSha, status: "PENDING" })).toBeNull();
    expect(repositories.claimNextReviewJob()).toBeNull();
    const scheduled = processCiObservation(repositories, { repositoryId: "repo-1", pullRequestNumber: 7, headSha, status: "PASSED" });
    expect(scheduled).toMatchObject({ repositoryId: "repo-1", pullRequestNumber: 7, headSha, state: "QUEUED" });
    expect(processCiObservation(repositories, { repositoryId: "repo-1", pullRequestNumber: 7, headSha, status: "PASSED" })?.id).toBe(scheduled?.id);
  } finally {
    database.close();
  }
});
test("a stale-head terminal verdict completes its durable job without a retry", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ id: "repo-1", provider: "github", externalId: "123", owner: "acme", name: "widget", defaultBranch: "main" });
    const job = processCiObservation(repositories, { repositoryId: "repo-1", pullRequestNumber: 7, headSha, status: "PASSED" })!;

    expect(await runOneReview(repositories, async () => ({
      verdict: "OWNER_CONFIRMATION_REQUIRED",
      detail: { reason: "stale_head" },
    }))).toBeTrue();
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(job.id)?.state).toBe("COMPLETED");
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});
test("transient review failures retry twice before becoming terminal", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ id: "repo-1", provider: "github", externalId: "123", owner: "acme", name: "widget", defaultBranch: "main" });
    const job = processCiObservation(repositories, { repositoryId: "repo-1", pullRequestNumber: 7, headSha, status: "PASSED" })!;
    const failureMessage = `transient provider failure\n${"x".repeat(2_000)}`;
    const fail = async () => { throw new Error(failureMessage); };

    await expect(runOneReview(repositories, fail)).rejects.toThrow("transient provider failure");
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(job.id)?.state).toBe("QUEUED");
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.failed'").get()?.count).toBe(0);
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM outbox WHERE topic = 'review.failed'").get()?.count).toBe(0);
    await expect(runOneReview(repositories, fail)).rejects.toThrow("transient provider failure");
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(job.id)?.state).toBe("QUEUED");
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.failed'").get()?.count).toBe(0);
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM outbox WHERE topic = 'review.failed'").get()?.count).toBe(0);
    await expect(runOneReview(repositories, fail)).rejects.toThrow("transient provider failure");
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(job.id)?.state).toBe("FAILED");
    const audit = database.sqlite.query<{ detail_json: string }, []>("SELECT detail_json FROM audit_log WHERE event_type = 'review.failed'").get();
    const outbox = database.sqlite.query<{ topic: string; payload_json: string }, []>("SELECT topic, payload_json FROM outbox WHERE topic = 'review.failed'").get();
    const terminalFailure = { repositoryId: "repo-1", pullRequestNumber: 7, headSha, attempt: 3 };
    const auditPayload = audit === null || audit === undefined ? undefined : JSON.parse(audit.detail_json);
    const outboxPayload = outbox === null || outbox === undefined ? undefined : JSON.parse(outbox.payload_json);
    expect(auditPayload).toMatchObject(terminalFailure);
    expect(typeof auditPayload?.error).toBe("string");
    expect(auditPayload?.error.length).toBe(2_000);
    expect(auditPayload?.error).not.toMatch(/[\u0000-\u001F\u007F]/);
    expect({ topic: outbox?.topic, payload: outboxPayload }).toEqual({ topic: "review.failed", payload: auditPayload });
    expect(await runOneReview(repositories, fail)).toBeFalse();
    expect(processCiObservation(repositories, { repositoryId: "repo-1", pullRequestNumber: 7, headSha, status: "PASSED" })?.state).toBe("FAILED");
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.failed'").get()?.count).toBe(1);
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM outbox WHERE topic = 'review.failed'").get()?.count).toBe(1);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});
test("CI observations retain the exact-head source artifact before scheduling", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ id: "repo-1", provider: "github", externalId: "123", owner: "acme", name: "widget", defaultBranch: "main" });
    const sourceUrl = "https://ci.example.test/runs/42";
    processCiObservation(repositories, { repositoryId: "repo-1", pullRequestNumber: 7, headSha, status: "PASSED", sourceUrl });

    expect(database.sqlite.query<{ head_sha: string; source_url: string | null }, [string, number]>(
      "SELECT head_sha, source_url FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ?",
    ).get("repo-1", 7)).toEqual({ head_sha: headSha, source_url: sourceUrl });
  } finally {
    database.close();
  }
});
