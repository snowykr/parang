import { expect, spyOn, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";

import { internalProductionReviewExecutor, type ProductionPiContext } from "../src/runtime/production.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import type { CommandRunner } from "../src/github-user/types.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import type { ProviderAdapter, ProviderAdapterMap } from "../src/providers/types.js";
import { adapters, adaptersReadingSourceForEveryRoute, adaptersWithCompleteCoverage, baseSha, config, headSha, populateCheckout, reviewConfigId } from "./production-executor.fixture.js";
import { CommandExecutionError } from "../src/runtime/production-command.js";
import * as reviewAggregator from "../src/review/aggregator.js";
import * as reviewRenderer from "../src/review/renderer.js";

async function executeCoverageTest(adaptersForTest: ProviderAdapterMap, workspacePrefix: string, oversizedHead = false, cloneFailure?: Error, oversizedDiff = false, evidenceRoot?: string, pi?: ProductionPiContext): Promise<{ readonly result: Awaited<ReturnType<typeof internalProductionReviewExecutor.execute>>; readonly commands: readonly string[]; readonly mergeCommands: number; readonly publications: number; readonly publishedBodies: readonly string[]; readonly providerInvocations: number; readonly evidencePersistences: number }> {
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
  let providerInvocations = 0;
  const publishedBodies: string[] = [];
  const countInvocations = (adapter: ProviderAdapter): ProviderAdapter => ({
    ...adapter,
    invoke: async (request, credential) => {
      providerInvocations += 1;
      return adapter.invoke(request, credential);
    },
  });
  const countedAdapters: ProviderAdapterMap = {
    codex_oauth: countInvocations(adaptersForTest.codex_oauth),
    kimi_code_oauth: countInvocations(adaptersForTest.kimi_code_oauth),
    opencode_go_api: countInvocations(adaptersForTest.opencode_go_api),
    openrouter_api: countInvocations(adaptersForTest.openrouter_api),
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
  try {
    const result = await internalProductionReviewExecutor.execute(claimedJob, {
      config, repositories, gateway, credential: { kind: "github_user", token: "test" }, adapters: countedAdapters,
      credentials: { codex_oauth: { value: "test" }, kimi_code_oauth: { value: "test" }, opencode_go_api: { value: "test" }, openrouter_api: { value: "test" } }, runner, workspaceRoot,
      ...(evidenceRoot === undefined ? {} : { evidenceRoot }),
      ...(pi === undefined ? {} : { pi }),
    });
    return { result, commands, mergeCommands, publications, publishedBodies, providerInvocations, evidencePersistences: evidencePersistence.mock.calls.length };
  } finally {
    evidencePersistence.mockRestore();
    database.close();
  }
}

function adaptersWithInvalidEvidence(): ProviderAdapterMap {
  const complete = adaptersWithCompleteCoverage();
  const invalid = (adapter: ProviderAdapter): ProviderAdapter => ({
    ...adapter,
    invoke: async (request, credential) => {
      const original = await adapter.invoke(request, credential);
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
  });
  return {
    codex_oauth: invalid(complete.codex_oauth),
    kimi_code_oauth: invalid(complete.kimi_code_oauth),
    opencode_go_api: invalid(complete.opencode_go_api),
    openrouter_api: invalid(complete.openrouter_api),
  };
}
function adaptersWithConfirmedRequestChange(): ProviderAdapterMap {
  const findingId = "44444444-4444-4444-8444-444444444444";
  const base = adaptersReadingSourceForEveryRoute();
  const adapter = (providerId: keyof ProviderAdapterMap): ProviderAdapter => ({
    ...base[providerId],
    invoke: async (request, credential) => {
      const response = await base[providerId].invoke(request, credential);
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
  });
  return {
    codex_oauth: adapter("codex_oauth"),
    kimi_code_oauth: adapter("kimi_code_oauth"),
    opencode_go_api: adapter("opencode_go_api"),
    openrouter_api: adapter("openrouter_api"),
  };
}

test("valid confirmed request changes publish despite incomplete coverage and never merge", async () => {
  const execution = await executeCoverageTest(adaptersWithConfirmedRequestChange(), "parang-confirmed-request-change");
  const body = (execution.result.detail as { readonly publicationBody: string }).publicationBody;
  expect(execution.result).toMatchObject({ verdict: "REQUEST_CHANGES", detail: { coverageSatisfied: false } });
  expect(execution.mergeCommands).toBe(0);
  expect(body).toContain("Systemd service hardening is incomplete.");
  expect(body).not.toContain("Automated review output was not safe to publish.");
});
test("MERGE_READY cannot borrow sealed-manifest coverage from routes when Synthesizer has no accepted tool", async () => {
  const complete = adaptersWithCompleteCoverage();
  const withoutSynthesizerTool = (adapter: ProviderAdapter): ProviderAdapter => ({
    ...adapter,
    invoke: (request, credential) => {
      if (request.routeId !== "Synthesizer") return adapter.invoke(request, credential);
      const { tool: _tool, ...withoutTool } = request;
      return adapter.invoke(withoutTool, credential);
    },
  });
  const execution = await executeCoverageTest({
    codex_oauth: withoutSynthesizerTool(complete.codex_oauth),
    kimi_code_oauth: withoutSynthesizerTool(complete.kimi_code_oauth),
    opencode_go_api: withoutSynthesizerTool(complete.opencode_go_api),
    openrouter_api: withoutSynthesizerTool(complete.openrouter_api),
  }, "parang-synthesizer-no-tool");
  expect(execution.result).toMatchObject({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { coverageSatisfied: true } });
  expect(execution.mergeCommands).toBe(0);
  expect(execution.publishedBodies[0]).toContain("Automated review output was not safe to publish.");
});

test("valid no-finding evidence with incomplete coverage publishes only the server-authored owner confirmation", async () => {
  const indexReads: string[] = [];
  const execution = await executeCoverageTest(adapters(indexReads), "parang-executor");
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
  const execution = await executeCoverageTest(adaptersWithInvalidEvidence(), "parang-invalid-evidence");
  const body = execution.publishedBodies[0];
  expect(execution.result).toMatchObject({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { coverageSatisfied: true } });
  expect(execution.mergeCommands).toBe(0);
  expect(body).toContain("Automated review output was not safe to publish.");
  expect(body).toContain("Owner confirmation is required before review output can be published or merged.");
  expect(body).not.toContain("MODEL_SENTINEL");
  expect(body).not.toContain("P1: COMPLETE");
});
test("production routes its review-wide timer into the active provider signal and clears it", async () => {
  const scheduled: Array<{ callback: () => void; delay: number; handle: ReturnType<typeof setTimeout> }> = [];
  const set = spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number) => {
    const handle = {} as ReturnType<typeof setTimeout>;
    scheduled.push({ callback, delay: delay ?? 0, handle });
    return handle;
  }) as typeof setTimeout);
  const clear = spyOn(globalThis, "clearTimeout");
  const invocations: { routeId: string; signal: AbortSignal }[] = [];
  const baseAdapters = adapters([]);
  const observe = (adapter: ProviderAdapter): ProviderAdapter => ({ ...adapter, invoke: async (request, credential) => {
    invocations.push({ routeId: request.routeId, signal: request.signal });
    if (request.routeId === "P1") {
      const timer = scheduled[0];
      if (timer === undefined) throw new Error("Production did not schedule a review-wide timer");
      timer.callback();
      expect(request.signal.aborted).toBeTrue();
    }
    return adapter.invoke(request, credential);
  } });

  try {
    const execution = await executeCoverageTest({
      codex_oauth: observe(baseAdapters.codex_oauth), kimi_code_oauth: observe(baseAdapters.kimi_code_oauth),
      opencode_go_api: observe(baseAdapters.opencode_go_api), openrouter_api: observe(baseAdapters.openrouter_api),
    }, "parang-shared-budget");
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
  const execution = await executeCoverageTest(adaptersReadingSourceForEveryRoute(), "parang-p4-source-only");
  expect(execution.result.verdict).toBe("OWNER_CONFIRMATION_REQUIRED");
  expect(execution.result.detail).toMatchObject({ coverageSatisfied: false });
  expect(execution.mergeCommands).toBe(0);
});
test("an oversized changed head blob requires owner confirmation before provider, publication, or merge effects", async () => {
  let providerRoutes = 0;
  const baseAdapters = adapters([]);
  const countInvocations = (adapter: ProviderAdapter): ProviderAdapter => ({
    ...adapter,
    invoke: async (request, credential) => {
      providerRoutes += 1;
      return adapter.invoke(request, credential);
    },
  });
  const noProviderRoutes: ProviderAdapterMap = {
    codex_oauth: countInvocations(baseAdapters.codex_oauth),
    kimi_code_oauth: countInvocations(baseAdapters.kimi_code_oauth),
    opencode_go_api: countInvocations(baseAdapters.opencode_go_api),
    openrouter_api: countInvocations(baseAdapters.openrouter_api),
  };
  const execution = await executeCoverageTest(noProviderRoutes, "parang-oversized-head", true);
  expect(execution.result).toEqual({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { state: "EVIDENCE_MATERIALIZATION_FAILED", headSha } });
  expect(providerRoutes).toBe(0);
  expect(execution.publications).toBe(0);
  expect(execution.mergeCommands).toBe(0);
});
test("an oversized generated binary diff requires owner confirmation before side effects", async () => {
  const execution = await executeCoverageTest(adapters([]), "parang-oversized-diff", false, undefined, true);
  expect(execution.result).toEqual({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { state: "EVIDENCE_MATERIALIZATION_FAILED", headSha } });
  expect(execution.providerInvocations).toBe(0);
  expect(execution.publications).toBe(0);
  expect(execution.mergeCommands).toBe(0);
});
test("clone command resource exhaustion requires owner confirmation before provider, publication, or merge effects", async () => {
  for (const kind of ["timeout", "stdout_overflow", "stderr_overflow"] as const) {
    const execution = await executeCoverageTest(adapters([]), `parang-clone-${kind}`, false, new CommandExecutionError(kind));
    expect(execution.result).toEqual({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { state: "COMMAND_RESOURCE_EXHAUSTED", headSha } });
    expect(execution.providerInvocations).toBe(0);
    expect(execution.publications).toBe(0);
    expect(execution.mergeCommands).toBe(0);
  }
});
test("ordinary clone failures remain thrown and never become owner confirmation", async () => {
  await expect(executeCoverageTest(adapters([]), "parang-clone-failure", false, new Error("clone failed"))).rejects.toThrow("clone failed");
});
test("final Synthesizer route budget exhaustion requires owner confirmation before persistence, aggregation, rendering, publication, or merge", async () => {
  const routeInvocations: string[] = [];
  const complete = adaptersWithCompleteCoverage();
  const exhaustedAtSynthesizer = (providerId: keyof ProviderAdapterMap): ProviderAdapter => ({
    ...complete[providerId],
    invoke: async (request, credential) => {
      routeInvocations.push(request.routeId);
      if (request.routeId === "Synthesizer") return { kind: "schema", diagnosticCode: "route_budget_exhausted" };
      return complete[providerId].invoke(request, credential);
    },
  });
  const aggregate = spyOn(reviewAggregator, "aggregateReviewSafely");
  const render = spyOn(reviewRenderer, "renderReview");
  try {
    const execution = await executeCoverageTest({
      codex_oauth: exhaustedAtSynthesizer("codex_oauth"),
      kimi_code_oauth: exhaustedAtSynthesizer("kimi_code_oauth"),
      opencode_go_api: exhaustedAtSynthesizer("opencode_go_api"),
      openrouter_api: exhaustedAtSynthesizer("openrouter_api"),
    }, "parang-final-synthesizer-budget-exhausted", false, undefined, false, await mkdtemp(`${tmpdir()}/parang-final-synthesizer-evidence-`));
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
test("Pi routing is constructed only for an eligible repository after exact-head materialization", async () => {
  let constructed = 0;
  const ordinaryPi: ProductionPiContext = {
    approvalDigest: "approval",
    packageDigest: "package",
    profileDigest: "profile",
    profile: "pi-v1",
    credential: "pi-token",
    eligibleRepositoryIds: ["other-repository"],
    createAdapter: () => {
      constructed++;
      throw new Error("ordinary repository must not construct Pi");
    },
  };
  await executeCoverageTest(adaptersWithCompleteCoverage(), "parang-ordinary-no-pi", false, undefined, false, undefined, ordinaryPi);
  expect(constructed).toBe(0);

  let materialized = false;
  let piInvocations = 0;
  const complete = adaptersWithCompleteCoverage();
  const eligiblePi: ProductionPiContext = {
    approvalDigest: "approval",
    packageDigest: "package",
    profileDigest: "profile",
    profile: "pi-v1",
    credential: "pi-token",
    eligibleRepositoryIds: ["repo-1"],
    createAdapter: () => ({
      ...complete.codex_oauth,
      invoke: async (request, credential) => {
        expect(materialized).toBeTrue();
        expect(credential.value).toBe("pi-token");
        piInvocations++;
        return complete.codex_oauth.invoke(request, credential);
      },
    }),
  };
  const execution = await executeCoverageTest(complete, "parang-eligible-pi", false, undefined, false, undefined, {
    ...eligiblePi,
    createAdapter: () => {
      materialized = true;
      return eligiblePi.createAdapter();
    },
  });
  expect(piInvocations).toBeGreaterThan(0);
  expect(execution.result.detail).toMatchObject({ state: "COMPLETED" });
});
test("Pi telemetry failure aborts before provider work and cannot persist, publish, or merge", async () => {
  const rss = spyOn(process, "memoryUsage").mockImplementation(Object.assign((): never => { throw new Error("RSS unavailable"); }, { rss: (): never => { throw new Error("RSS unavailable"); } }));
  try {
    const execution = await executeCoverageTest(adaptersWithCompleteCoverage(), "parang-pi-telemetry-failure", false, undefined, false, undefined, {
      approvalDigest: "approval",
      packageDigest: "package",
      profileDigest: "profile",
      profile: "pi-v1",
      credential: "pi-token",
      eligibleRepositoryIds: ["repo-1"],
      createAdapter: () => { throw new Error("Pi adapter must not start after telemetry failure"); },
    });
    expect(execution.result).toEqual({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { state: "PI_COMPUTATION_FAILED", headSha } });
    expect(execution.providerInvocations).toBe(0);
    expect(execution.evidencePersistences).toBe(0);
    expect(execution.publications).toBe(0);
    expect(execution.mergeCommands).toBe(0);
  } finally {
    rss.mockRestore();
  }
});
