import { expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { type AssistantMessage, type Usage } from "@gajae-code/ai";
import { AssistantMessageEventStream } from "@gajae-code/ai/utils/event-stream";
import * as ai from "@gajae-code/ai";
import * as codingAgentSdk from "@gajae-code/coding-agent/sdk";
import * as startupAuthConfig from "@gajae-code/coding-agent/session/startup-auth-config";
import * as utils from "@gajae-code/utils";

import { internalProductionReviewExecutor } from "../src/runtime/production.js";
import { GjcReviewRetryableError } from "../src/runtime/production-executor.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import type { CommandRunner } from "../src/github-user/types.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import type { ReviewJob } from "../src/storage/repository-types.js";
import type { GjcReviewExecutorAdapter, GjcReviewExecutorRequest } from "../src/providers/gjc-review-executor.js";
import { runOneReview } from "../src/workers/scheduler.js";
import { reviewExecutor, reviewExecutorReadingSourceForEveryRoute, reviewExecutorWithCompleteCoverage, baseSha, config, headSha, populateCheckout, reviewConfigId } from "./production-executor.fixture.js";
import { CommandExecutionError } from "../src/runtime/production-command.js";
import * as reviewAggregator from "../src/review/aggregator.js";
import * as reviewRenderer from "../src/review/renderer.js";

type IdentityOverride = Readonly<{ baseSha: string | undefined; reviewConfigId: string | undefined }>;

async function executeIdentityMismatch(overrides: IdentityOverride): Promise<Readonly<{ result: Awaited<ReturnType<typeof internalProductionReviewExecutor.execute>>; runnerCalls: number; executorCalls: number; evidencePersistences: number }>> {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.upsertRepository({ id: "repo-1", provider: "github", externalId: "123", owner: "acme", name: "widget", defaultBranch: "main", reviewConfigId });
  const job: ReviewJob = {
    id: "11111111-1111-4111-8111-111111111111",
    repositoryId: "repo-1",
    pullRequestNumber: 7,
    headSha,
    baseSha,
    reviewConfigId,
    state: "RUNNING",
    requestedAt: "2026-01-01T00:00:00.000Z",
    claimToken: "22222222-2222-4222-8222-222222222222",
  };
  const candidate = { ...job, baseSha: overrides.baseSha, reviewConfigId: overrides.reviewConfigId } as unknown as ReviewJob;
  database.sqlite.query("INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at, heartbeat_at, lease_expires_at, claim_token) VALUES (?, ?, ?, ?, ?, ?, 'RUNNING', ?, ?, ?, ?)")
    .run(candidate.id, candidate.repositoryId, candidate.pullRequestNumber, candidate.headSha, candidate.baseSha ?? "", candidate.reviewConfigId ?? "legacy", candidate.requestedAt, "2026-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z", candidate.claimToken!);
  database.sqlite.query("INSERT INTO review_runs (id, job_id, attempt, state, started_at) VALUES (?, ?, 1, 'RUNNING', ?)")
    .run(candidate.claimToken!, candidate.id, "2026-01-01T00:00:00.000Z");
  const workspaceRoot = await mkdtemp(`${tmpdir()}/parang-stale-identity-`);
  let runnerCalls = 0;
  let executorCalls = 0;
  const runner: CommandRunner = async () => {
    runnerCalls += 1;
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  const executor: GjcReviewExecutorAdapter = {
    invoke: async (_request) => {
      executorCalls += 1;
      return { kind: "success", output: "{}" };
    },
  };
  const evidencePersistence = spyOn(repositories, "recordReviewEvidence");
  try {
    const result = await internalProductionReviewExecutor.execute(candidate, {
      config, repositories,
      gateway: {
        verifyUser: async () => ({ login: "owner" }),
        getPullRequest: async () => ({ number: 7, headRefOid: headSha, baseRefOid: baseSha, state: "OPEN", isDraft: false, mergeable: "MERGEABLE", title: "Review target", body: "" }),
        getPullRequestChecks: async () => [{ name: "CI", state: "SUCCESS", bucket: "pass", link: null, workflow: null }],
        run: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }),
      },
      credential: { kind: "github_user", token: "test" }, executor, runner, workspaceRoot,
    });
    return { result, runnerCalls, executorCalls, evidencePersistences: evidencePersistence.mock.calls.length };
  } finally {
    evidencePersistence.mockRestore();
    database.close();
  }
}

test("legacy or missing review policy identities are rejected before worker, SDK session, or evidence persistence", async () => {
  for (const queuedReviewConfigId of ["legacy", undefined]) {
    const execution = await executeIdentityMismatch({ baseSha, reviewConfigId: queuedReviewConfigId });
    expect(execution.result).toMatchObject({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { state: "STALE_REVIEW_IDENTITY" } });
    expect(execution.runnerCalls).toBe(0);
    expect(execution.executorCalls).toBe(0);
    expect(execution.evidencePersistences).toBe(0);
  }
});

test("empty and missing queued base identities are rejected before review execution", async () => {
  for (const queuedBaseSha of ["", undefined]) {
    const execution = await executeIdentityMismatch({ baseSha: queuedBaseSha, reviewConfigId });
    expect(execution.result).toMatchObject({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { state: "STALE_REVIEW_IDENTITY" } });
    expect(execution.runnerCalls).toBe(0);
    expect(execution.executorCalls).toBe(0);
    expect(execution.evidencePersistences).toBe(0);
  }
});

test("changed base or repository GJC-bound policy identities are rejected before review execution", async () => {
  for (const overrides of [
    { baseSha: "c".repeat(40), reviewConfigId },
    { baseSha, reviewConfigId: "e".repeat(64) },
  ]) {
    const execution = await executeIdentityMismatch(overrides);
    expect(execution.result).toMatchObject({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { state: "STALE_REVIEW_IDENTITY" } });
    expect(execution.runnerCalls).toBe(0);
    expect(execution.executorCalls).toBe(0);
    expect(execution.evidencePersistences).toBe(0);
  }
});

async function executeCoverageTest(executorForTest: GjcReviewExecutorAdapter, workspacePrefix: string, oversizedHead = false, cloneFailure?: Error, oversizedDiff = false, evidenceRoot?: string, recordEvidenceFailure?: Error): Promise<{ readonly result: Awaited<ReturnType<typeof internalProductionReviewExecutor.execute>>; readonly commands: readonly string[]; readonly mergeCommands: number; readonly publications: number; readonly publishedBodies: readonly string[]; readonly reviewInvocations: number; readonly evidencePersistences: number }> {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.upsertRepository({ id: "repo-1", provider: "github", externalId: "123", owner: "acme", name: "widget", defaultBranch: "main", reviewConfigId });
  repositories.recordCiAndEnqueue("repo-1", 7, headSha, "PASSED", undefined, { baseSha, reviewConfigId });
  const claimedJob = repositories.claimNextReviewJob();
  if (claimedJob === null) throw new Error("Expected a claimed review job");
  const workspaceRoot = await mkdtemp(`${tmpdir()}/${workspacePrefix}-`);
  const commands: string[] = [];
  let mergeCommands = 0;
  let publications = 0;
  let reviewInvocations = 0;
  const publishedBodies: string[] = [];
  const executor: GjcReviewExecutorAdapter = {
    invoke: async (request: GjcReviewExecutorRequest) => {
      reviewInvocations += 1;
      return executorForTest.invoke(request);
    },
  };
  const runner: CommandRunner = async (command) => {
    commands.push(command.args.join(" "));
    if (command.command === "gh") mergeCommands += 1;
    if (command.args[0] === "init" && cloneFailure !== undefined) throw cloneFailure;
    if (command.args[0] === "init") await populateCheckout(command.cwd ?? workspaceRoot);
    if (command.args[0] === "rev-parse") {
      return { exitCode: 0, stdout: `${command.args.at(-1)?.startsWith(baseSha) ? baseSha : headSha}\n`, stderr: "" };
    }
    if (command.args[0] === "show") return oversizedHead ? { exitCode: 0, stdout: "", stdoutBytes: new Uint8Array(8_388_609), stderr: "" } : { exitCode: 0, stdout: "export const sealed = true;\n", stderr: "" };
    if (command.args[0] === "diff" && command.args.includes("--name-status")) return { exitCode: 0, stdout: "M\0reviewed.ts\0", stderr: "" };
    if (command.args[0] === "diff") return oversizedDiff ? { exitCode: 0, stdout: "", stdoutBytes: new Uint8Array(8_388_609), stderr: "" } : { exitCode: 0, stdout: "diff --git a/reviewed.ts b/reviewed.ts\n", stderr: "" };
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  const gateway: GhGateway = {
    verifyUser: async () => ({ login: "owner" }),
    getPullRequest: async () => ({ number: 7, headRefOid: headSha, baseRefOid: baseSha, state: "OPEN", isDraft: false, mergeable: "MERGEABLE", title: "Review target", body: "" }),
    getPullRequestChecks: async () => [{ name: "CI", state: "SUCCESS", bucket: "pass", link: null, workflow: null }],
    run: async (args) => {
      if (args.includes("comment") || args.includes("POST")) {
        publications += 1;
        publishedBodies.push(args.at(-1) ?? "");
      }
      return { exitCode: 0, stdout: "[]", stderr: "" };
    },
  };
  const evidencePersistence = spyOn(repositories, "recordReviewEvidence");
  if (recordEvidenceFailure !== undefined) evidencePersistence.mockImplementation(() => { throw recordEvidenceFailure; });
  try {
    const result = await internalProductionReviewExecutor.execute(claimedJob, {
      config, repositories, gateway, credential: { kind: "github_user", token: "test" }, runner, workspaceRoot, executor,
      ...(evidenceRoot === undefined ? {} : { evidenceRoot }),
    });
    return { result, commands, mergeCommands, publications, publishedBodies, reviewInvocations, evidencePersistences: evidencePersistence.mock.calls.length };
  } finally {
    evidencePersistence.mockRestore();
    database.close();
  }
}

type DefaultSdkAuthCase = "local" | "missing" | "broker" | "environment" | "config";

type DefaultSdkAuthExecution = Readonly<{
  readonly result: Awaited<ReturnType<typeof internalProductionReviewExecutor.execute>> | undefined;
  readonly error: unknown;
  readonly startupCalls: number;
  readonly discoverCalls: number;
  readonly oauthCalls: number;
  readonly streamCalls: number;
  readonly streamApiKeys: readonly (string | undefined)[];
  readonly mergeCommands: number;
  readonly publications: number;
  readonly evidencePersistences: number;
}>;

const directSdkUsage: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function directSdkAssistant(content: AssistantMessage["content"]): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "openai-codex-responses",
    provider: "openai-codex",
    model: "openai-codex/gpt-5.6-luna",
    usage: directSdkUsage,
    stopReason: "stop",
    timestamp: 0,
  };
}

function pushDirectSdkOutput(stream: AssistantMessageEventStream, output: string): void {
  const message = directSdkAssistant([{ type: "text", text: output }]);
  stream.push({ type: "start", partial: message });
  stream.push({ type: "done", reason: "stop", message });
}

function directSdkOutput(context: Parameters<typeof ai.streamSimple>[1]): string {
  const routeLine = (context.systemPrompt ?? []).flatMap((line) => line.split("\n")).find((line) => line.startsWith("TRUSTED ROUTE KIND:"));
  const route = routeLine?.match(/^TRUSTED ROUTE KIND: ([A-Za-z0-9]+)/)?.[1];
  if (route === undefined) throw new Error("Mock direct SDK stream did not receive a canonical route");
  const user = [...context.messages].reverse().find((message) => message.role === "user");
  if (user === undefined || !Array.isArray(user.content)) throw new Error("Mock direct SDK stream did not receive a route prompt");
  const text = user.content.find((content) => content.type === "text")?.text;
  if (text === undefined) throw new Error("Mock direct SDK stream did not receive opaque route data");
  const lines = text.split("\n");
  const marker = lines.findIndex((line) => line.startsWith("UNTRUSTED_INPUT_BASE64_LENGTH="));
  const encoded = marker < 0 ? undefined : lines[marker + 1];
  if (encoded === undefined) throw new Error("Mock direct SDK stream did not receive sealed route input");
  const trustedMetadataLine = (context.systemPrompt ?? []).flatMap((line) => line.split("\n")).find((line) => line.startsWith("TRUSTED_OUTPUT_METADATA="));
  const metadata = trustedMetadataLine === undefined
    ? JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as Readonly<{ runId: string; inputDigest: string; headSha: string; baseSha: string }>
    : JSON.parse(trustedMetadataLine.slice("TRUSTED_OUTPUT_METADATA=".length)) as Readonly<{ runId: string; inputDigest: string; headSha: string; baseSha: string }>;
  const payload = route === "Challenger1"
    ? { results: [], missedFindings: [] }
    : route === "Synthesizer"
      ? { summary: "No findings.", limitations: [] }
      : { perspectiveId: route, completion: "COMPLETE", findings: [], limitations: [] };
  const kind = route.startsWith("P") ? "primary" : route.toLowerCase();
  return JSON.stringify({ schemaVersion: 1, ...metadata, kind, payload });
}

async function executeDefaultSdkAuthTest(authCase: DefaultSdkAuthCase): Promise<DefaultSdkAuthExecution> {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.upsertRepository({ id: "repo-1", provider: "github", externalId: "123", owner: "acme", name: "widget", defaultBranch: "main", reviewConfigId });
  repositories.recordCiAndEnqueue("repo-1", 7, headSha, "PASSED", undefined, { baseSha, reviewConfigId });
  const claimedJob = repositories.claimNextReviewJob();
  if (claimedJob === null) throw new Error("Expected a claimed review job");
  const workspaceRoot = await mkdtemp(`${tmpdir()}/parang-default-sdk-auth-workspace-`);
  const evidenceRoot = await mkdtemp(`${tmpdir()}/parang-default-sdk-auth-evidence-`);
  let mergeCommands = 0;
  let publications = 0;
  const runner: CommandRunner = async (command) => {
    if (command.command === "gh") mergeCommands += 1;
    if (command.args[0] === "init") await populateCheckout(command.cwd ?? workspaceRoot);
    if (command.args[0] === "rev-parse") return { exitCode: 0, stdout: `${command.args.at(-1)?.startsWith(baseSha) ? baseSha : headSha}\n`, stderr: "" };
    if (command.args[0] === "show") return { exitCode: 0, stdout: "export const sealed = true;\n", stderr: "" };
    if (command.args[0] === "diff" && command.args.includes("--name-status")) return { exitCode: 0, stdout: "M\0reviewed.ts\0", stderr: "" };
    if (command.args[0] === "diff") return { exitCode: 0, stdout: "diff --git a/reviewed.ts b/reviewed.ts\n", stderr: "" };
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  const gateway: GhGateway = {
    verifyUser: async () => ({ login: "owner" }),
    getPullRequest: async () => ({ number: 7, headRefOid: headSha, baseRefOid: baseSha, state: "OPEN", isDraft: false, mergeable: "MERGEABLE", title: "Review target", body: "" }),
    getPullRequestChecks: async () => [{ name: "CI", state: "SUCCESS", bucket: "pass", link: null, workflow: null }],
    run: async (args) => {
      if (args.includes("comment") || args.includes("POST")) publications += 1;
      return { exitCode: 0, stdout: "[]", stderr: "" };
    },
  };
  const evidencePersistence = spyOn(repositories, "recordReviewEvidence");
  const agentDir = await mkdtemp(`${tmpdir()}/parang-default-sdk-agent-`);
  const agentDirSpy = spyOn(utils, "getAgentDir").mockReturnValue(agentDir);
  const previousAgentDir = process.env.GJC_CODING_AGENT_DIR;
  delete process.env.GJC_CODING_AGENT_DIR;
  const forbiddenEnvironment = ["GJC_AUTH_BROKER_URL", "GJC_AUTH_BROKER_TOKEN", "OPENAI_CODEX_OAUTH_TOKEN"] as const;
  const previousForbiddenEnvironment = new Map(forbiddenEnvironment.map((name) => [name, process.env[name]]));
  for (const name of forbiddenEnvironment) delete process.env[name];
  let oauthCalls = 0;
  let streamCalls = 0;
  const streamApiKeys: (string | undefined)[] = [];
  const startup = spyOn(startupAuthConfig, "resolveStartupAuthConfig").mockResolvedValue({
    broker: authCase === "broker" ? { url: "https://broker.invalid", token: "broker-token" } : null,
    credentialStoreIdentity: authCase === "broker" ? "broker:https://broker.invalid" : "local:hermetic-agent.db",
    credentialRankingMode: "balanced",
    credentialPins: {},
  });
  const discover = spyOn(codingAgentSdk, "discoverAuthStorage").mockResolvedValue({
    hasConfigApiKey: () => authCase === "config",
    describeCredentialSource: () => authCase === "environment"
      ? "env OPENAI_CODEX_API_KEY"
      : authCase === "config" ? "config override (models.yml)" : authCase === "local" || authCase === "missing" ? "local /hermetic/agent.db" : undefined,
    getOAuthAccess: async () => {
      oauthCalls += 1;
      return authCase === "missing" ? undefined : { accessToken: "stored-test-key" };
    },
    close: () => undefined,
  } as never);
  const stream = spyOn(ai, "streamSimple").mockImplementation((_model, context, options) => {
    streamCalls += 1;
    streamApiKeys.push(options?.apiKey);
    const result = new AssistantMessageEventStream();
    queueMicrotask(() => pushDirectSdkOutput(result, directSdkOutput(context)));
    return result;
  });
  let result: Awaited<ReturnType<typeof internalProductionReviewExecutor.execute>> | undefined;
  let error: unknown;
  let startupCalls = 0;
  let discoverCalls = 0;
  let evidencePersistences = 0;
  try {
    result = await internalProductionReviewExecutor.execute(claimedJob, {
      config, repositories, gateway, credential: { kind: "github_user", token: "test" }, runner, workspaceRoot, evidenceRoot,
    });
  } catch (caught) {
    error = caught;
  } finally {
    startupCalls = startup.mock.calls.length;
    discoverCalls = discover.mock.calls.length;
    evidencePersistences = evidencePersistence.mock.calls.length;
    stream.mockRestore();
    discover.mockRestore();
    startup.mockRestore();
    evidencePersistence.mockRestore();
    agentDirSpy.mockRestore();
    if (previousAgentDir === undefined) delete process.env.GJC_CODING_AGENT_DIR;
    else process.env.GJC_CODING_AGENT_DIR = previousAgentDir;
    for (const name of forbiddenEnvironment) {
      const value = previousForbiddenEnvironment.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(agentDir, { recursive: true, force: true });
    await rm(workspaceRoot, { recursive: true, force: true });
    await rm(evidenceRoot, { recursive: true, force: true });
    database.close();
  }
  return {
    result,
    error,
    startupCalls,
    discoverCalls,
    oauthCalls,
    streamCalls,
    streamApiKeys,
    mergeCommands,
    publications,
    evidencePersistences,
  };
}

function reviewExecutorWithInvalidEvidence(): GjcReviewExecutorAdapter {
  const complete = reviewExecutorWithCompleteCoverage();
  return {
    invoke: async (request) => {
      const original = await complete.invoke(request);
      if (original.kind !== "success" || request.routeId !== "P1") return original;
      const output = JSON.parse(original.output) as { payload: Record<string, unknown> };
      output.payload = {
        ...output.payload,
        findings: [{
          id: "33333333-3333-4333-8333-333333333333",
          claim: "MODEL_SENTINEL_INVALID_EVIDENCE",
          description: "MODEL_SENTINEL_DESCRIPTION",
          path: "unsealed-model-path.ts",
          range: { start: 1, end: 1 },
          evidence: ["MODEL_SENTINEL_EVIDENCE"],
          impact: "MODEL_SENTINEL_IMPACT",
          requiredFix: "MODEL_SENTINEL_FIX",
          priority: "P1",
          confidence: 1,
          evidenceIds: ["unsealed-evidence-id"],
        }],
        limitations: ["MODEL_SENTINEL_LIMITATION"],
      };
      return { kind: "success", output: JSON.stringify(output) };
    },
  };
}

function reviewExecutorWithMaximalPrimaryPayloads(): GjcReviewExecutorAdapter {
  const complete = reviewExecutorWithCompleteCoverage();
  return {
    invoke: async (request) => {
      const response = await complete.invoke(request);
      if (response.kind !== "success" || !request.routeId.startsWith("P")) return response;
      const routeNumber = Number(request.routeId.slice(1));
      const payload = {
        perspectiveId: request.routeId,
        completion: "COMPLETE",
        findings: Array.from({ length: 50 }, (_, findingIndex) => ({
          id: `00000000-0000-4000-8000-${String(routeNumber * 100 + findingIndex).padStart(12, "0")}`,
          claim: "c".repeat(160),
          description: "d".repeat(4000),
          path: "p".repeat(1024),
          range: { start: 1, end: 1 },
          evidence: Array.from({ length: 40 }, () => "e".repeat(2000)),
          impact: "i".repeat(2000),
          requiredFix: "f".repeat(4000),
          priority: "P3",
          confidence: 0,
          evidenceIds: Array.from({ length: 40 }, (_, evidenceIndex) => `evidence-${routeNumber}-${findingIndex}-${evidenceIndex}`),
        })),
        limitations: [],
      };
      const envelope = JSON.parse(response.output) as { payload: Record<string, unknown> };
      envelope.payload = payload;
      return { kind: "success", output: JSON.stringify(envelope) };
    },
  };
}

function reviewExecutorWithConfirmedRequestChange(): GjcReviewExecutorAdapter {
  const findingId = "44444444-4444-4444-8444-444444444444";
  const base = reviewExecutorReadingSourceForEveryRoute();
  return {
    invoke: async (request) => {
      const response = await base.invoke(request);
      if (response.kind !== "success" || (request.routeId !== "P2" && request.routeId !== "Challenger1")) return response;
      const listed = request.tool?.call({ tool: "parang_bundle_read", callIndex: 2, op: "list", args: { cursor: null, limit: 20 } }) as { entries: readonly { entryId: string; kind: string; size: number }[] } | undefined;
      const sources = listed?.entries.filter((entry) => entry.kind === "blob") ?? [];
      if (sources.length === 0) throw new Error("Missing sealed source reads");
      for (const [index, source] of sources.entries()) {
        request.tool?.call({ tool: "parang_bundle_read", callIndex: index + 3, op: "read", args: { entryId: source.entryId, offset: 0, length: source.size } });
      }
      const sourceIds = sources.map((source) => source.entryId);
      const output = JSON.parse(response.output) as { payload: Record<string, unknown> };
      output.payload = request.routeId === "P2"
        ? {
          perspectiveId: "P2",
          completion: "COMPLETE",
          findings: [{
            id: findingId,
            claim: "Systemd service hardening is incomplete.",
            description: "The service lacks the required hardening setting.",
            path: "reviewed.ts",
            range: { start: 1, end: 1 },
            evidence: ["The sealed source contains the affected service configuration."],
            impact: "The service can run with unnecessary privileges.",
            requiredFix: "Add the required systemd hardening setting.",
            priority: "P1",
            confidence: 1,
            evidenceIds: sourceIds,
          }],
          limitations: [],
        }
        : {
          results: [{
            candidateId: findingId,
            disposition: "CONFIRM",
            confidence: 1,
            duplicateOf: null,
            oldPriority: null,
            newPriority: null,
            rationale: "The sealed source confirms the finding.",
            evidenceIds: sourceIds,
          }],
          missedFindings: [],
        };
      return { kind: "success", output: JSON.stringify(output) };
    },
  };
}

test("valid confirmed request changes publish despite incomplete coverage and never merge", async () => {
  const execution = await executeCoverageTest(reviewExecutorWithConfirmedRequestChange(), "parang-confirmed-request-change");
  const body = (execution.result.detail as { readonly publicationBody: string }).publicationBody;
  expect(execution.result).toMatchObject({ verdict: "REQUEST_CHANGES", detail: { coverageSatisfied: false } });
  expect(execution.mergeCommands).toBe(0);
  expect(body).toContain("Systemd service hardening is incomplete.");
  expect(body).not.toContain("Automated review output was not safe to publish.");
});
test("MERGE_READY cannot borrow sealed-manifest coverage from routes when Synthesizer has no accepted tool", async () => {
  const complete = reviewExecutorWithCompleteCoverage();
  const withoutSynthesizerTool: GjcReviewExecutorAdapter = {
    invoke: (request) => {
      if (request.routeId !== "Synthesizer") return complete.invoke(request);
      const { tool: _tool, ...withoutTool } = request;
      return complete.invoke(withoutTool);
    },
  };
  const execution = await executeCoverageTest(withoutSynthesizerTool, "parang-synthesizer-no-tool");
  expect(execution.result).toMatchObject({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { coverageSatisfied: true } });
  expect(execution.mergeCommands).toBe(0);
  expect(execution.publishedBodies[0]).toContain("Automated review output was not safe to publish.");
});

test("valid no-finding evidence with incomplete coverage publishes only the server-authored owner confirmation", async () => {
  const indexReads: string[] = [];
  const execution = await executeCoverageTest(reviewExecutor(indexReads), "parang-executor");
  expect(execution.result.verdict).toBe("OWNER_CONFIRMATION_REQUIRED");
  expect(execution.result.detail).toMatchObject({ coverageSatisfied: false });
  expect(execution.commands).toContain(`diff --name-status -z -M ${baseSha}..${headSha}`);
  expect(execution.commands).toContain(`diff --no-ext-diff --binary -M ${baseSha}..${headSha}`);
  expect(indexReads).toHaveLength(1);
  expect(indexReads[0]).toContain("reviewed.ts");
  expect(execution.mergeCommands).toBe(0);
  expect(execution.publishedBodies).toHaveLength(1);
  expect(execution.publishedBodies[0]).toContain("Automated review output was not safe to publish.");
  expect(execution.publishedBodies[0]).not.toContain("No findings.");
  expect(execution.publishedBodies[0]).not.toContain("P1: COMPLETE");
});
test("invalid model evidence publishes only the server-authored owner-confirmation fallback", async () => {
  const execution = await executeCoverageTest(reviewExecutorWithInvalidEvidence(), "parang-invalid-evidence");
  const body = execution.publishedBodies[0];
  expect(execution.result).toMatchObject({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { coverageSatisfied: true } });
  expect(execution.mergeCommands).toBe(0);
  expect(body).toContain("Automated review output was not safe to publish.");
  expect(body).toContain("Owner confirmation is required before review output can be published or merged.");
  expect(body).not.toContain("MODEL_SENTINEL");
  expect(body).not.toContain("P1: COMPLETE");
});
test("production routes its review-wide timer into the active review signal and clears it", async () => {
  const scheduled: Array<{ callback: () => void; delay: number; handle: ReturnType<typeof setTimeout> }> = [];
  const set = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number) => {
    const handle = {} as ReturnType<typeof setTimeout>;
    scheduled.push({ callback, delay: delay ?? 0, handle });
    return handle;
  }) as typeof setTimeout);
  const clear = spyOn(globalThis, "clearTimeout");
  const invocations: { routeId: string; signal: AbortSignal }[] = [];
  const baseExecutor = reviewExecutor([]);
  const observe: GjcReviewExecutorAdapter = { invoke: async (request) => {
    invocations.push({ routeId: request.routeId, signal: request.signal });
    if (request.routeId === "P1") {
      const timer = scheduled[0];
      if (timer === undefined) throw new Error("Production did not schedule a review-wide timer");
      timer.callback();
      expect(request.signal.aborted).toBeTrue();
    }
    return baseExecutor.invoke(request);
  } };

  try {
    const execution = await executeCoverageTest(observe, "parang-shared-budget");
    expect(execution.result).toMatchObject({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { state: "EXHAUSTED", routeId: "P1" } });
    expect(invocations.map(({ routeId }) => routeId)).toEqual(["P1"]);
    const reviewTimer = scheduled[0];
    if (reviewTimer === undefined) throw new Error("Production did not retain a review-wide timer");
    expect(reviewTimer).toMatchObject({ callback: expect.any(Function), delay: expect.any(Number) });
    expect(clear).toHaveBeenCalledWith(reviewTimer.handle);
  } finally {
    clear.mockRestore();
    set.mockRestore();
  }
});

test("P4 source-only reads require owner confirmation and prevent auto merge", async () => {
  const execution = await executeCoverageTest(reviewExecutorReadingSourceForEveryRoute(), "parang-p4-source-only");
  expect(execution.result.verdict).toBe("OWNER_CONFIRMATION_REQUIRED");
  expect(execution.result.detail).toMatchObject({ coverageSatisfied: false });
  expect(execution.mergeCommands).toBe(0);
});
test("an oversized changed head blob requires owner confirmation before review, publication, or merge effects", async () => {
  const execution = await executeCoverageTest(reviewExecutor([]), "parang-oversized-head", true);
  expect(execution.result).toEqual({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { state: "EVIDENCE_MATERIALIZATION_FAILED", headSha } });
  expect(execution.reviewInvocations).toBe(0);
  expect(execution.publications).toBe(0);
  expect(execution.mergeCommands).toBe(0);
});
test("an oversized generated binary diff requires owner confirmation before side effects", async () => {
  const execution = await executeCoverageTest(reviewExecutor([]), "parang-oversized-diff", false, undefined, true);
  expect(execution.result).toEqual({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { state: "EVIDENCE_MATERIALIZATION_FAILED", headSha } });
  expect(execution.reviewInvocations).toBe(0);
  expect(execution.publications).toBe(0);
  expect(execution.mergeCommands).toBe(0);
});
test("clone command resource exhaustion requires owner confirmation before review, publication, or merge effects", async () => {
  for (const kind of ["timeout", "stdout_overflow", "stderr_overflow"] as const) {
    const execution = await executeCoverageTest(reviewExecutor([]), `parang-clone-${kind}`, false, new CommandExecutionError(kind));
    expect(execution.result).toEqual({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { state: "COMMAND_RESOURCE_EXHAUSTED", headSha } });
    expect(execution.reviewInvocations).toBe(0);
    expect(execution.publications).toBe(0);
    expect(execution.mergeCommands).toBe(0);
  }
});
test("ordinary clone failures remain thrown and never become owner confirmation", async () => {
  await expect(executeCoverageTest(reviewExecutor([]), "parang-clone-failure", false, new Error("clone failed"))).rejects.toThrow("clone failed");
});
test("final Synthesizer route budget exhaustion requires owner confirmation before persistence, aggregation, rendering, publication, or merge", async () => {
  const routeInvocations: string[] = [];
  const complete = reviewExecutorWithCompleteCoverage();
  const exhaustedAtSynthesizer: GjcReviewExecutorAdapter = {
    invoke: async (request) => {
      routeInvocations.push(request.routeId);
      if (request.routeId === "Synthesizer") return { kind: "schema", diagnosticCode: "route_budget_exhausted" };
      return complete.invoke(request);
    },
  };
  const aggregate = spyOn(reviewAggregator, "aggregateReviewSafely");
  const render = spyOn(reviewRenderer, "renderReview");
  try {
    const execution = await executeCoverageTest(exhaustedAtSynthesizer, "parang-final-synthesizer-budget-exhausted", false, undefined, false, await mkdtemp(`${tmpdir()}/parang-final-synthesizer-evidence-`));
    expect(execution.result).toMatchObject({
      verdict: "OWNER_CONFIRMATION_REQUIRED",
      detail: { state: "EXHAUSTED", routeId: "Synthesizer" },
    });
    expect(routeInvocations).toContain("Synthesizer");
    expect(execution.evidencePersistences).toBe(0);
    expect(aggregate).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled();
    expect(execution.publications).toBe(0);
    expect(execution.mergeCommands).toBe(0);
  } finally {
    render.mockRestore();
    aggregate.mockRestore();
  }
});
test("five maximal primary payloads fail closed before persistence, publication, or merge", async () => {
  const execution = await executeCoverageTest(
    reviewExecutorWithMaximalPrimaryPayloads(),
    "parang-maximal-primary-interstage",
    false,
    undefined,
    false,
    await mkdtemp(`${tmpdir()}/parang-maximal-primary-evidence-`),
  );
  expect(execution.result).toMatchObject({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { state: "EXHAUSTED", routeId: "Challenger1" } });
  expect(execution.reviewInvocations).toBe(5);
  expect(execution.evidencePersistences).toBe(0);
  expect(execution.publications).toBe(0);
  expect(execution.mergeCommands).toBe(0);
});

test("production uses the authenticated local OAuth direct SDK by default when context.executor is unset", async () => {
  const execution = await executeDefaultSdkAuthTest("local");
  expect(execution.error).toBeUndefined();
  expect(execution.result).toMatchObject({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { state: "COMPLETED" } });
  expect(execution.startupCalls).toBe(7);
  expect(execution.discoverCalls).toBe(7);
  expect(execution.oauthCalls).toBe(7);
  expect(execution.streamCalls).toBe(7);
  expect(execution.streamApiKeys).toEqual(Array.from({ length: 7 }, () => "stored-test-key"));
  expect(execution.evidencePersistences).toBe(1);
  expect(execution.publications).toBe(1);
  expect(execution.mergeCommands).toBe(0);
});

test("default direct SDK missing, broker, environment, and config auth fail retryably before effects", async () => {
  for (const authCase of ["missing", "broker", "environment", "config"] as const) {
    const execution = await executeDefaultSdkAuthTest(authCase);
    expect(execution.error).toBeInstanceOf(GjcReviewRetryableError);
    expect(execution.error).toMatchObject({
      name: "GjcReviewRetryableError",
      phase: "direct_sdk",
      routeId: "P1",
      diagnosticCode: "response_failed",
      retryable: true,
    });
    expect(execution.result).toBeUndefined();
    expect(execution.streamCalls).toBe(0);
    expect(execution.evidencePersistences).toBe(0);
    expect(execution.publications).toBe(0);
    expect(execution.mergeCommands).toBe(0);
    expect(execution.startupCalls).toBeGreaterThan(0);
    if (authCase === "broker") expect(execution.discoverCalls).toBe(0);
    else expect(execution.discoverCalls).toBeGreaterThan(0);
    expect(execution.oauthCalls).toBe(authCase === "missing" ? 1 : 0);
  }
});

test("transient direct SDK route failures propagate as retryable errors", async () => {
  const complete = reviewExecutorWithCompleteCoverage();
  const executor: GjcReviewExecutorAdapter = {
    invoke: async (request) => request.routeId === "P1"
      ? { kind: "transient", diagnosticCode: "response_failed" }
      : complete.invoke(request),
  };

  await expect(executeCoverageTest(executor, "parang-transient-route-failure")).rejects.toMatchObject({
    name: "GjcReviewRetryableError",
    phase: "direct_sdk",
    routeId: "P1",
    diagnosticCode: "response_failed",
    retryable: true,
  });
});

test("immutable evidence persistence failures propagate as retryable errors", async () => {
  const parent = await mkdtemp(`${tmpdir()}/parang-evidence-persistence-failure-`);
  const evidenceRoot = `${parent}/evidence-file`;
  await writeFile(evidenceRoot, "not a directory");

  await expect(executeCoverageTest(
    reviewExecutorWithCompleteCoverage(),
    "parang-evidence-persistence-failure",
    false,
    undefined,
    false,
    evidenceRoot,
  )).rejects.toMatchObject({
    name: "GjcReviewRetryableError",
    phase: "evidence_persistence",
    retryable: true,
  });
});

test("immutable evidence recording failures propagate as retryable errors", async () => {
  const evidenceRoot = await mkdtemp(`${tmpdir()}/parang-evidence-recording-failure-`);
  await expect(executeCoverageTest(
    reviewExecutorWithCompleteCoverage(),
    "parang-evidence-recording-failure",
    false,
    undefined,
    false,
    evidenceRoot,
    new Error("recording failed"),
  )).rejects.toMatchObject({
    name: "GjcReviewRetryableError",
    phase: "evidence_recording",
    retryable: true,
  });
});

test("retryable review failures leave the durable job queued instead of completed", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...config.repositories[0]! });
    repositories.recordCiAndEnqueue("repo-1", 7, headSha, "PASSED", undefined, { baseSha, reviewConfigId });
    const job = database.sqlite.query<{ id: string }, []>("SELECT id FROM review_jobs WHERE repository_id = 'repo-1'").get();
    if (job === null) throw new Error("Expected a queued review job");

    const failure = new GjcReviewRetryableError("direct_sdk", "transient route failure", "P1", "response_failed");
    await expect(runOneReview(repositories, async () => { throw failure; })).rejects.toBe(failure);
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(job.id)?.state).toBe("QUEUED");
  } finally {
    database.close();
  }
});

test("production invokes the direct GJC executor in canonical primary and synthesis order", async () => {
  const routes: string[] = [];
  const complete = reviewExecutorWithCompleteCoverage();
  const executor: GjcReviewExecutorAdapter = {
    invoke: async (request) => {
      routes.push(request.routeId);
      return complete.invoke(request);
    },
  };
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.upsertRepository({ id: "repo-1", provider: "github", externalId: "123", owner: "acme", name: "widget", defaultBranch: "main", reviewConfigId });
  repositories.recordCiAndEnqueue("repo-1", 7, headSha, "PASSED", undefined, { baseSha, reviewConfigId });
  const claimedJob = repositories.claimNextReviewJob();
  if (claimedJob === null) throw new Error("Expected a claimed review job");
  const workspaceRoot = await mkdtemp(`${tmpdir()}/parang-direct-gjc-`);
  const runner: CommandRunner = async (command) => {
    if (command.args[0] === "init") await populateCheckout(command.cwd ?? workspaceRoot);
    if (command.args[0] === "rev-parse") return { exitCode: 0, stdout: `${command.args.at(-1)?.startsWith(baseSha) ? baseSha : headSha}\n`, stderr: "" };
    if (command.args[0] === "show") return { exitCode: 0, stdout: "export const sealed = true;\n", stderr: "" };
    if (command.args[0] === "diff" && command.args.includes("--name-status")) return { exitCode: 0, stdout: "M\0reviewed.ts\0", stderr: "" };
    if (command.args[0] === "diff") return { exitCode: 0, stdout: "diff --git a/reviewed.ts b/reviewed.ts\n", stderr: "" };
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  const gateway: GhGateway = {
    verifyUser: async () => ({ login: "owner" }),
    getPullRequest: async () => ({ number: 7, headRefOid: headSha, baseRefOid: baseSha, state: "OPEN", isDraft: false, mergeable: "MERGEABLE", title: "Review target", body: "" }),
    getPullRequestChecks: async () => [{ name: "CI", state: "SUCCESS", bucket: "pass", link: null, workflow: null }],
    run: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }),
  };
  try {
    const result = await internalProductionReviewExecutor.execute(claimedJob, {
      config, repositories, gateway, credential: { kind: "github_user", token: "test" }, runner, workspaceRoot, executor,
    });
    expect(routes).toEqual(["P1", "P2", "P3", "P4", "P5", "Challenger1", "Synthesizer"]);
    expect(result.detail).toMatchObject({ state: "COMPLETED" });
  } finally {
    database.close();
  }
});
