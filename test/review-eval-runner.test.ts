import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createEvaluationDiagnosticCheckpoint,
  parseEvaluationDiagnostics,
  projectReviewExecutionDiagnostics,
  REVIEW_EVALUATION_DIAGNOSTIC_MAX_BYTES,
  unknownEvaluationDiagnostics,
} from "../scripts/review-eval/diagnostics.js";
import {
  createFixtureRepository,
  EVALUATION_FIXTURES,
  type EvalFixtureSpec,
  type MaterializedFixture,
} from "../scripts/review-eval/fixtures.js";
import {
  EvaluationConfigurationError,
  EvaluationCredentialError,
  type EvaluationFixtureTarget,
  type EvaluationLimits,
  type EvaluationRunOptions,
  type EvaluationWorkerTransport,
  type EvaluationWorkerTransportContext,
  runReviewEvaluationComparison,
  runReviewEvaluationPilot,
} from "../scripts/review-eval/runner.js";
import {
  buildEvaluationReadonlyContext,
  EVALUATION_MODEL_INPUT_KEYS,
  EVALUATION_SESSION_MARKER_NAME,
  type EvaluationPolicyModules,
  type EvaluationPreflightRequest,
  type EvaluationPreflightResponse,
  type EvaluationReviewRequest,
  type EvaluationReviewWorkerResponse,
  type EvaluationWorkerDependencies,
  type EvaluationWorkerRequest,
  evaluationReviewMarker,
  executeEvaluationWorkerRequest,
  REVIEW_EVAL_WORKER_PROTOCOL,
  type ReviewEvidenceReader,
  sanitizeEvaluationEnvironment,
} from "../scripts/review-eval/worker.js";
import { ReviewDiagnosticsObserver } from "../src/runtime/gjc-review-diagnostics.js";
import { buildGjcReviewSandbox } from "../src/runtime/gjc-review-sandbox.js";
import { emptySteeringSummary } from "../src/runtime/gjc-review-steering.js";
import { writeReviewExecutionDiagnostics } from "../src/runtime/review-diagnostic-store.js";
import { startReviewTerminalHandoff } from "../src/runtime/review-terminal-handoff.js";

function privateDirectory(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

function installedDependencyTree(): string {
  let directory = fileURLToPath(new URL("..", import.meta.url));
  for (;;) {
    const candidate = join(directory, "node_modules");
    const metadata = existsSync(candidate) ? lstatSync(candidate) : undefined;
    if (metadata?.isDirectory() && !metadata.isSymbolicLink()) return candidate;
    const parent = dirname(directory);
    if (parent === directory)
      throw new Error("Expected an installed frozen node_modules directory for the policy fixture");
    directory = parent;
  }
}

function policySpecWithIgnoredDependencies(spec: EvalFixtureSpec): EvalFixtureSpec {
  const gitignore = "node_modules/\n";
  return {
    ...spec,
    files: {
      base: { ...spec.files.base, ".gitignore": gitignore },
      head: { ...spec.files.head, ".gitignore": gitignore },
    },
  };
}

const scratch = mkdtempSync(join(tmpdir(), "parang-review-eval-runner-"));
const evaluationRoot = privateDirectory(join(scratch, "eval-root"));
const temporaryRoot = privateDirectory(join(evaluationRoot, "tmp"));
const agentDir = privateDirectory(join(scratch, "agent"));
const baselineCheckout = privateDirectory(join(scratch, "baseline"));
const candidateCheckout = privateDirectory(join(scratch, "candidate"));
const fixtureRoot = privateDirectory(join(scratch, "fixtures"));

const regressionSpec = EVALUATION_FIXTURES.find(
  (spec) => spec.variant === "regression" && spec.labels.expectedFindings.length > 0,
);
const controlSpec = EVALUATION_FIXTURES.find(
  (spec) => spec.variant === "control" && spec.labels.forbiddenFindings.length > 0,
);
if (regressionSpec === undefined || controlSpec === undefined)
  throw new Error("Expected semantic regression and control fixtures");
const fixtureRegression = createFixtureRepository(regressionSpec, { root: fixtureRoot });
const fixtureControl = createFixtureRepository(controlSpec, { root: fixtureRoot });
const regressionRepositoryId = `repo-${fixtureRegression.fixtureId.replace(/^fx_/, "")}`;
const controlRepositoryId = `repo-${fixtureControl.fixtureId.replace(/^fx_/, "")}`;
const pilotRepositoryId = "repo-4c83e1";

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const stubEvidenceReader = (): ReviewEvidenceReader => ({
  readRange: async () => "range-source",
  readFile: async () => "file-source",
});

function policyModules(
  overrides: {
    readonly runGjcReviewSession?: EvaluationPolicyModules["runGjcReviewSession"];
    readonly parseNativeReviewAnalysis?: EvaluationPolicyModules["parseNativeReviewAnalysis"];
    readonly validateNativeReviewEvidence?: EvaluationPolicyModules["validateNativeReviewEvidence"];
    readonly renderNativeReview?: EvaluationPolicyModules["renderNativeReview"];
    readonly validateConfiguredGjcPreset?: EvaluationPolicyModules["validateConfiguredGjcPreset"];
    readonly acquireReviewAuthBroker?: EvaluationPolicyModules["acquireReviewAuthBroker"];
  } = {},
): EvaluationPolicyModules {
  return {
    runGjcReviewSession: overrides.runGjcReviewSession ?? (async () => ({ stdout: "{}", stderr: "" })),
    parseNativeReviewAnalysis:
      overrides.parseNativeReviewAnalysis ?? (() => ({ schemaVersion: 1, verdict: "APPROVED", findings: [] })),
    validateNativeReviewEvidence: overrides.validateNativeReviewEvidence ?? (async (analysis) => analysis),
    renderNativeReview: overrides.renderNativeReview ?? (() => "rendered review"),
    validateConfiguredGjcPreset: overrides.validateConfiguredGjcPreset ?? (async () => "eval-review"),
    acquireReviewAuthBroker:
      overrides.acquireReviewAuthBroker ??
      (async () => {
        throw new Error("credential broker must not be called");
      }),
  };
}

interface WorkerDependencyOverrides {
  readonly loadModules?: EvaluationWorkerDependencies["loadModules"];
  readonly validateProfile?: EvaluationWorkerDependencies["validateProfile"];
  readonly probeCredential?: EvaluationWorkerDependencies["probeCredential"];
  readonly runSession?: EvaluationWorkerDependencies["runSession"];
  readonly readEvidence?: EvaluationWorkerDependencies["readEvidence"];
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}

function workerDependencies(
  modules: EvaluationPolicyModules,
  overrides: WorkerDependencyOverrides = {},
): EvaluationWorkerDependencies {
  return {
    loadModules: overrides.loadModules ?? (async () => modules),
    validatePaths: async () => {},
    verifyFixture: async () => {},
    validateProfile: overrides.validateProfile ?? (async () => "eval-review"),
    probeCredential: overrides.probeCredential ?? (async () => true),
    readEvidence: overrides.readEvidence ?? (() => stubEvidenceReader()),
    ...(overrides.runSession === undefined ? {} : { runSession: overrides.runSession }),
    ...(overrides.signal === undefined ? {} : { signal: overrides.signal }),
    ...(overrides.now === undefined ? {} : { now: overrides.now }),
  };
}

function reviewWorkerRequest(
  fixture: MaterializedFixture,
  repositoryId: string,
  choices: {
    readonly policySha?: string;
    readonly checkout?: string;
    readonly credentialChecked?: boolean;
    readonly requiresCredential?: boolean;
  } = {},
): EvaluationReviewRequest {
  return {
    protocol: REVIEW_EVAL_WORKER_PROTOCOL,
    action: "review",
    policy: {
      policySha: choices.policySha ?? "policy-test",
      checkout: choices.checkout ?? baselineCheckout,
    },
    agentDir,
    preset: "eval-review",
    evaluationRoot,
    temporaryRoot,
    environment: { PATH: "/usr/bin" },
    requiresCredential: choices.requiresCredential ?? true,
    credentialChecked: choices.credentialChecked ?? true,
    modelInput: {
      fixtureId: fixture.fixtureId,
      repositoryId,
      repositoryPath: fixture.repoPath,
      title: fixture.modelInput.title,
      body: fixture.modelInput.body,
      baseSha: fixture.baseSha,
      headSha: fixture.headSha,
      mergeBaseSha: fixture.mergeBaseSha,
    },
  };
}

function preflightWorkerRequest(policySha: string): EvaluationPreflightRequest {
  return {
    protocol: REVIEW_EVAL_WORKER_PROTOCOL,
    action: "preflight",
    policy: { policySha, checkout: baselineCheckout },
    agentDir,
    preset: "eval-review",
    evaluationRoot,
    temporaryRoot,
    environment: { PATH: "/usr/bin" },
    requiresCredential: true,
  };
}

function readyPreflight(policySha: string): EvaluationPreflightResponse {
  return {
    protocol: REVIEW_EVAL_WORKER_PROTOCOL,
    action: "preflight",
    policySha,
    status: "ready",
    resolvedPreset: "eval-review",
    credentialChecked: true,
  };
}

function completedReview(
  request: EvaluationReviewRequest,
  analysis: unknown = { schemaVersion: 1, verdict: "APPROVED", findings: [] },
): EvaluationReviewWorkerResponse {
  return {
    protocol: REVIEW_EVAL_WORKER_PROTOCOL,
    action: "review",
    policySha: request.policy.policySha,
    fixtureId: request.modelInput.fixtureId,
    repositoryId: request.modelInput.repositoryId,
    mergeBaseSha: request.modelInput.mergeBaseSha,
    status: "completed",
    analysis,
    renderedReview: `rendered:${request.policy.policySha}:${request.modelInput.fixtureId}`,
    stdoutBytes: 64,
    stderrBytes: 0,
    durationMs: 7,
  };
}

function baseRunOptions(
  transport: EvaluationWorkerTransport,
  choices: {
    readonly fixtures?: readonly EvaluationFixtureTarget[];
    readonly repeats?: number;
    readonly limits?: EvaluationLimits;
    readonly signal?: AbortSignal;
    readonly now?: () => number;
  } = {},
): EvaluationRunOptions {
  return {
    evaluationRoot,
    agentDir,
    preset: "eval-review",
    baseline: { policySha: "policy-baseline", checkout: baselineCheckout },
    candidate: { policySha: "policy-candidate", checkout: candidateCheckout },
    fixtures: choices.fixtures ?? [{ fixture: fixtureRegression, repositoryId: regressionRepositoryId }],
    repeats: choices.repeats ?? 1,
    limits: choices.limits ?? { runTimeoutMs: 10_000 },
    environment: {
      PATH: "/usr/bin",
      GH_TOKEN: "github-canary",
      GITHUB_TOKEN: "github-canary",
      OPENAI_API_KEY: "provider-canary",
    },
    transport,
    ...(choices.signal === undefined ? {} : { signal: choices.signal }),
    ...(choices.now === undefined ? {} : { now: choices.now }),
  };
}

function withoutRepositoryPath(
  modelInput: EvaluationReviewRequest["modelInput"],
): Omit<EvaluationReviewRequest["modelInput"], "repositoryPath"> {
  const { repositoryPath: _repositoryPath, ...rest } = modelInput;
  return rest;
}

function pathFixture(repoPath: string): MaterializedFixture {
  const baseSha = "a".repeat(40);
  const headSha = "b".repeat(40);
  return {
    fixtureId: "fx_path_check",
    pairId: "pair_path_check",
    variant: "regression",
    repoPath,
    baseSha,
    headSha,
    mergeBaseSha: baseSha,
    changedRanges: [],
    modelInput: {
      fixtureId: "fx_path_check",
      repositoryPath: repoPath,
      title: "Path check",
      body: "Checks that evaluation roots stay separate.",
      baseSha,
      headSha,
    },
    inputDigest: "0".repeat(64),
    labels: {
      outcome: "regression",
      qualification: "supporting",
      expectedFindings: [],
      forbiddenFindings: [],
      requiresCoverageExplanation: false,
      notes: "",
    },
  };
}

test("keeps model-visible worker requests label-free and identical across policies", async () => {
  const calls: EvaluationWorkerRequest[] = [];
  const contexts: EvaluationWorkerTransportContext[] = [];
  const transport: EvaluationWorkerTransport = async (request, context) => {
    calls.push(request);
    contexts.push(context);
    if (request.action === "preflight") return readyPreflight(request.policy.policySha);
    return completedReview(request);
  };
  const result = await runReviewEvaluationComparison(
    baseRunOptions(transport, {
      fixtures: [
        {
          fixture: fixtureRegression,
          repositoryId: regressionRepositoryId,
          mergeBaseSha: fixtureRegression.mergeBaseSha,
        },
        { fixture: fixtureControl, repositoryId: controlRepositoryId },
      ],
      repeats: 1,
    }),
  );
  expect(result.records).toHaveLength(4);
  const preflights = calls.filter((call) => call.action === "preflight");
  const reviews = calls.filter((call): call is EvaluationReviewRequest => call.action === "review");
  expect(preflights).toHaveLength(2);
  expect(reviews).toHaveLength(4);

  const serialized = JSON.stringify(reviews);
  for (const fixture of [fixtureRegression, fixtureControl]) {
    for (const label of [...fixture.labels.expectedFindings, ...fixture.labels.forbiddenFindings]) {
      expect(serialized).not.toContain(label.labelId);
      expect(serialized).not.toContain(label.rootCauseId);
    }
    expect(serialized).not.toContain(fixture.pairId);
    expect(serialized).not.toContain(fixture.variant);
    expect(serialized).not.toContain(fixture.labels.notes);
  }
  for (const hiddenKey of ["pairId", "variant", "labels", "notes", "expectedFindings", "forbiddenFindings"]) {
    expect(serialized).not.toContain(`"${hiddenKey}"`);
  }
  for (const call of reviews) {
    expect(Object.keys(call.modelInput).sort()).toEqual([...EVALUATION_MODEL_INPUT_KEYS].sort());
    expect(call.modelInput.mergeBaseSha).toBe(
      call.modelInput.fixtureId === fixtureRegression.fixtureId
        ? fixtureRegression.mergeBaseSha
        : fixtureControl.mergeBaseSha,
    );
  }
  const regressionBaseline = reviews.find(
    (call) => call.policy.policySha === "policy-baseline" && call.modelInput.fixtureId === fixtureRegression.fixtureId,
  );
  const regressionCandidate = reviews.find(
    (call) => call.policy.policySha === "policy-candidate" && call.modelInput.fixtureId === fixtureRegression.fixtureId,
  );
  expect(regressionBaseline).toBeDefined();
  expect(regressionCandidate).toBeDefined();
  const baselineModelInput = withoutRepositoryPath(regressionBaseline!.modelInput);
  const candidateModelInput = withoutRepositoryPath(regressionCandidate!.modelInput);
  expect(baselineModelInput).toEqual(candidateModelInput);
  expect(regressionBaseline!.policy.checkout).toBe(baselineCheckout);
  expect(regressionCandidate!.policy.checkout).toBe(candidateCheckout);
  expect(regressionBaseline!.environment).not.toHaveProperty("GH_TOKEN");
  expect(regressionBaseline!.environment).not.toHaveProperty("OPENAI_API_KEY");
  expect(regressionBaseline!.environment).not.toHaveProperty("GITHUB_TOKEN");

  expect(contexts.every((context) => context.evaluationRoot === evaluationRoot)).toBe(true);
  expect(contexts.every((context) => context.temporaryRoot === temporaryRoot)).toBe(true);
  expect(contexts.every((context) => context.timeoutMs === 10_000)).toBe(true);
  expect(contexts.every((context) => context.environment.GH_TOKEN === undefined)).toBe(true);
});

test("readonly context exposes PR prose, repository and merge base without labels", () => {
  const modelInput = {
    fixtureId: fixtureRegression.fixtureId,
    repositoryId: regressionRepositoryId,
    repositoryPath: fixtureRegression.repoPath,
    title: fixtureRegression.modelInput.title,
    body: fixtureRegression.modelInput.body,
    baseSha: fixtureRegression.baseSha,
    headSha: fixtureRegression.headSha,
    mergeBaseSha: fixtureRegression.mergeBaseSha,
  };
  const serialized = buildEvaluationReadonlyContext(modelInput);
  const parsed = JSON.parse(serialized) as {
    repository: { id: string };
    pullRequest: { mergeBaseOid: string; headRefOid: string; baseRefOid: string };
    description: { projection: { title: { text: string }; body: { text: string } } };
  };
  expect(parsed.repository.id).toBe(regressionRepositoryId);
  expect(parsed.pullRequest.mergeBaseOid).toBe(fixtureRegression.mergeBaseSha);
  expect(parsed.pullRequest.headRefOid).toBe(fixtureRegression.headSha);
  expect(parsed.pullRequest.baseRefOid).toBe(fixtureRegression.baseSha);
  expect(parsed.description.projection.title.text).toBe(fixtureRegression.modelInput.title);
  expect(parsed.description.projection.body.text).toBe(fixtureRegression.modelInput.body);
  for (const label of fixtureRegression.labels.expectedFindings) {
    expect(serialized).not.toContain(label.labelId);
    expect(serialized).not.toContain(label.rootCauseId);
  }
  expect(serialized).not.toContain(fixtureRegression.pairId);
  expect(serialized).not.toContain(fixtureRegression.variant);
  expect(serialized).not.toContain(fixtureRegression.labels.notes);
  expect(serialized).not.toContain('"variant"');

  expect(
    sanitizeEvaluationEnvironment({
      PATH: "/usr/bin",
      GH_TOKEN: "github-canary",
      GITHUB_TOKEN: "github-canary",
      OPENAI_API_KEY: "provider-canary",
      GJC_OPENAI_CODE_WEB_SEARCH_MODEL: "search-model",
    }),
  ).toEqual({ PATH: "/usr/bin", GJC_OPENAI_CODE_WEB_SEARCH_MODEL: "search-model" });
});

test("worker runs one checkout's session, parser, citation validator and renderer", async () => {
  const request = reviewWorkerRequest(fixtureRegression, regressionRepositoryId);
  const stdout = '{"schemaVersion":1,"verdict":"APPROVED","findings":[]}';
  const parsedValue = { schemaVersion: 1, verdict: "APPROVED", findings: [] };
  const validatedValue = { ...parsedValue, citations: [fixtureRegression.headSha] };
  const captured: {
    session?: Parameters<EvaluationPolicyModules["runGjcReviewSession"]>[0];
    parse?: { stdout: string; headSha: string; baseSha: string };
    validate?: unknown;
    render?: { analysis: unknown; digest: string; marker: string };
  } = {};
  const modules: EvaluationPolicyModules = policyModules({
    runGjcReviewSession: async (input) => {
      captured.session = input;
      return { stdout, stderr: "stderr-note" };
    },
    parseNativeReviewAnalysis: (value, headSha, baseSha) => {
      captured.parse = { stdout: value, headSha, baseSha };
      return parsedValue;
    },
    validateNativeReviewEvidence: async (analysis, readRange, readFile) => {
      captured.validate = analysis;
      const range = await readRange("head", "src/a.ts", 1, 1);
      const file = await readFile("head", "src/a.ts");
      expect(range).toBe("range-source");
      expect(file).toBe("file-source");
      return validatedValue;
    },
    renderNativeReview: (analysis, digest, marker) => {
      captured.render = { analysis, digest, marker };
      return "rendered-body";
    },
  });
  let loadedCheckout = "";
  const outcome = await executeEvaluationWorkerRequest(
    request,
    workerDependencies(modules, {
      loadModules: async (checkout) => {
        loadedCheckout = checkout;
        return modules;
      },
    }),
  );
  expect(loadedCheckout).toBe(baselineCheckout);
  expect(outcome.action).toBe("review");
  const review = outcome as EvaluationReviewWorkerResponse;
  expect(review.status).toBe("completed");
  expect(review.policySha).toBe("policy-test");
  expect(review.fixtureId).toBe(fixtureRegression.fixtureId);
  expect(review.repositoryId).toBe(regressionRepositoryId);
  expect(review.mergeBaseSha).toBe(fixtureRegression.mergeBaseSha);
  expect(review.analysis).toEqual(validatedValue);
  expect(review.renderedReview).toBe("rendered-body");
  expect(review.stdoutBytes).toBe(Buffer.byteLength(stdout, "utf8"));
  expect(review.stderrBytes).toBe(Buffer.byteLength("stderr-note", "utf8"));
  expect(review.durationMs).toBeGreaterThanOrEqual(0);

  expect(captured.session).toBeDefined();
  expect(captured.session!.cwd).toBe(fixtureRegression.repoPath);
  expect(captured.session!.agentDir).toBe(agentDir);
  expect(captured.session!.temporaryRoot).toBe(temporaryRoot);
  expect(captured.session!.preset).toBe("eval-review");
  expect(captured.session!.repositoryId).toBe(regressionRepositoryId);
  expect(captured.session!.headSha).toBe(fixtureRegression.headSha);
  expect(captured.session!.baseSha).toBe(fixtureRegression.baseSha);
  expect(captured.session!.mergeBaseSha).toBe(fixtureRegression.mergeBaseSha);
  expect(captured.session!.readonlyContext).toBe(buildEvaluationReadonlyContext(request.modelInput));
  expect(captured.session!.environment).toEqual(request.environment);
  expect(captured.session!.pullRequestUrl).toBe(`https://review-eval.invalid/${regressionRepositoryId}/pull/1`);
  expect(captured.parse).toEqual({
    stdout,
    headSha: fixtureRegression.headSha,
    baseSha: fixtureRegression.baseSha,
  });
  expect(captured.validate).toEqual(parsedValue);
  expect(captured.render?.analysis).toEqual(validatedValue);
  expect(captured.render?.digest).toMatch(/^[0-9a-f]{64}$/);
  expect(captured.render?.marker).toBe(evaluationReviewMarker("policy-test", request.modelInput));
});

test("worker rejects label-bearing model input before loading modules or running a session", async () => {
  const request = reviewWorkerRequest(fixtureRegression, regressionRepositoryId);
  let loaded = false;
  const leaky = {
    ...request,
    modelInput: {
      ...request.modelInput,
      labelId: fixtureRegression.labels.expectedFindings[0]?.labelId ?? "label",
    },
  } as unknown as EvaluationReviewRequest;
  const outcome = await executeEvaluationWorkerRequest(leaky, {
    loadModules: async () => {
      loaded = true;
      return policyModules();
    },
    validatePaths: async () => {},
    verifyFixture: async () => {},
  });
  expect(loaded).toBe(false);
  expect(outcome.action).toBe("review");
  const review = outcome as EvaluationReviewWorkerResponse;
  expect(review.status).toBe("failed");
  expect(review.errorCode).toBe("invalid_request");
  expect(review.analysis).toBeNull();
  expect(review.renderedReview).toBeNull();
});

test("worker rejects requests whose attribution metadata is missing or unbound to the fixture", async () => {
  const request = reviewWorkerRequest(fixtureRegression, regressionRepositoryId);
  for (const field of ["repositoryId", "headSha", "baseSha", "mergeBaseSha"] as const) {
    const modelInput = { ...request.modelInput } as Record<string, unknown>;
    delete modelInput[field];
    let loaded = false;
    const omitted = { ...request, modelInput } as unknown as EvaluationReviewRequest;
    const outcome = await executeEvaluationWorkerRequest(omitted, {
      loadModules: async () => {
        loaded = true;
        return policyModules();
      },
      validatePaths: async () => {},
      verifyFixture: async () => {},
    });
    expect(loaded, field).toBe(false);
    const review = outcome as EvaluationReviewWorkerResponse;
    expect(review.status, field).toBe("failed");
    expect(review.errorCode, field).toBe("invalid_request");
    expect(review.error ?? "", field).toContain(field);
  }

  for (const [field, message] of [
    ["headSha", "Fixture HEAD does not match modelInput.headSha"],
    ["mergeBaseSha", "Fixture merge-base does not match modelInput.mergeBaseSha"],
  ] as const) {
    const replacement = request.modelInput[field] === "d".repeat(40) ? "c".repeat(40) : "d".repeat(40);
    const unbound = {
      ...request,
      modelInput: { ...request.modelInput, [field]: replacement },
    } as unknown as EvaluationReviewRequest;
    let loaded = false;
    const outcome = await executeEvaluationWorkerRequest(unbound, {
      loadModules: async () => {
        loaded = true;
        return policyModules();
      },
      validatePaths: async () => {},
      validateProfile: async () => "eval-review",
      probeCredential: async () => true,
      readEvidence: () => stubEvidenceReader(),
    });
    expect(loaded, field).toBe(false);
    const review = outcome as EvaluationReviewWorkerResponse;
    expect(review.status, field).toBe("failed");
    expect(review.errorCode, field).toBe("fixture_binding");
    expect(review.error ?? "", field).toContain(message);
  }
});

describe("worker failure classification", () => {
  test("maps parse, evidence, render and configuration failures to fixed codes", async () => {
    const request = reviewWorkerRequest(fixtureRegression, regressionRepositoryId);
    const cases: Array<{
      readonly name: string;
      readonly modules: EvaluationPolicyModules;
      readonly status: EvaluationReviewWorkerResponse["status"];
      readonly errorCode: string;
    }> = [
      {
        name: "parse",
        modules: policyModules({
          parseNativeReviewAnalysis: () => {
            throw new TypeError("not json");
          },
        }),
        status: "failed",
        errorCode: "parse_failed",
      },
      {
        name: "evidence",
        modules: policyModules({
          validateNativeReviewEvidence: async () => {
            throw new TypeError("quote mismatch");
          },
        }),
        status: "failed",
        errorCode: "evidence_rejected",
      },
      {
        name: "render",
        modules: policyModules({
          renderNativeReview: () => {
            throw new TypeError("oversized review");
          },
        }),
        status: "failed",
        errorCode: "render_failed",
      },
      {
        name: "configuration",
        modules: policyModules({
          runGjcReviewSession: async () => {
            const error = new Error("profile refused");
            error.name = "GjcReviewSessionConfigError";
            throw error;
          },
        }),
        status: "failed",
        errorCode: "configuration_error",
      },
    ];
    for (const entry of cases) {
      const outcome = await executeEvaluationWorkerRequest(request, workerDependencies(entry.modules));
      const review = outcome as EvaluationReviewWorkerResponse;
      expect(review.status, entry.name).toBe(entry.status);
      expect(review.errorCode, entry.name).toBe(entry.errorCode);
      expect(review.analysis, entry.name).toBeNull();
      expect(review.renderedReview, entry.name).toBeNull();
    }
  });

  test("reports a failed session's fixed failureKind enum in responses and runner metadata", async () => {
    const rawFailure = "session-stderr-secret";
    const allowedKinds = [
      "unknown",
      "review_adjudication_error",
      "attribution_gate_error",
      "review_critic_evidence_error",
      "change_inventory_error",
      "review_execution_error",
    ] as const;
    const cases: readonly {
      readonly name: string;
      readonly failureKind: string | undefined;
      readonly expected: (typeof allowedKinds)[number];
    }[] = [
      { name: "known", failureKind: "review_adjudication_error", expected: "review_adjudication_error" },
      { name: "missing", failureKind: undefined, expected: "unknown" },
      { name: "arbitrary", failureKind: rawFailure, expected: "unknown" },
    ];
    for (const entry of cases) {
      const modules = policyModules({
        runGjcReviewSession: async () => {
          const error = new Error(`Review session failed: ${rawFailure}`) as Error & { failureKind?: unknown };
          error.name = "GjcReviewSessionExitError";
          error.failureKind = entry.failureKind;
          throw error;
        },
      });
      let workerResponse: EvaluationReviewWorkerResponse | undefined;
      const transport: EvaluationWorkerTransport = async (request) => {
        if (request.action === "preflight") return readyPreflight(request.policy.policySha);
        const response = (await executeEvaluationWorkerRequest(
          request,
          workerDependencies(modules),
        )) as EvaluationReviewWorkerResponse;
        workerResponse = response;
        return response;
      };
      const result = await runReviewEvaluationPilot({
        evaluationRoot,
        agentDir,
        preset: "eval-review",
        policy: { policySha: "policy-test", checkout: baselineCheckout },
        fixture: { fixture: fixtureRegression, repositoryId: regressionRepositoryId },
        limits: { runTimeoutMs: 5_000 },
        transport,
      });
      expect(workerResponse, entry.name).toBeDefined();
      expect(workerResponse!.status, entry.name).toBe("failed");
      expect(workerResponse!.errorCode, entry.name).toBe("session_failed");
      expect(workerResponse!.failureKind, entry.name).toBe(entry.expected);
      expect(allowedKinds as readonly string[], entry.name).toContain(workerResponse!.failureKind as string);
      expect(result.record.status, entry.name).toBe("failed");
      expect(result.record.errorCode, entry.name).toBe("session_failed");
      expect(result.record.failureKind, entry.name).toBe(entry.expected);
      expect(result.run.status, entry.name).toBe("failed");
      expect(result.run.errorCode, entry.name).toBe("session_failed");
      expect(result.run.failureKind, entry.name).toBe(entry.expected);
    }
  });

  test("requires a credential before a direct review session starts", async () => {
    const request = reviewWorkerRequest(fixtureRegression, regressionRepositoryId, { credentialChecked: false });
    let sessionStarted = false;
    const modules = policyModules({
      runGjcReviewSession: async () => {
        sessionStarted = true;
        return { stdout: "{}", stderr: "" };
      },
    });
    const outcome = await executeEvaluationWorkerRequest(
      request,
      workerDependencies(modules, { probeCredential: async () => false }),
    );
    const review = outcome as EvaluationReviewWorkerResponse;
    expect(sessionStarted).toBe(false);
    expect(review.status).toBe("failed");
    expect(review.errorCode).toBe("credential_missing");
    expect(review.error ?? "").toContain("credential");
  });

  test("cancellation is reported as cancelled without loading the checkout", async () => {
    const controller = new AbortController();
    controller.abort();
    const request = reviewWorkerRequest(fixtureRegression, regressionRepositoryId);
    let loaded = false;
    const outcome = await executeEvaluationWorkerRequest(request, {
      signal: controller.signal,
      loadModules: async () => {
        loaded = true;
        return policyModules();
      },
      validatePaths: async () => {},
      verifyFixture: async () => {},
    });
    const review = outcome as EvaluationReviewWorkerResponse;
    expect(loaded).toBe(false);
    expect(review.status).toBe("cancelled");
    expect(review.errorCode).toBe("aborted");
  });
});

test("preflight fails clearly for a missing credential or incomplete policy checkout", async () => {
  const credentialMissing = await executeEvaluationWorkerRequest(
    preflightWorkerRequest("policy-test"),
    workerDependencies(policyModules(), { probeCredential: async () => false }),
  );
  expect(credentialMissing.action).toBe("preflight");
  const preflight = credentialMissing as EvaluationPreflightResponse;
  expect(preflight.status).toBe("failed");
  expect(preflight.errorCode).toBe("credential_missing");
  expect(preflight.error ?? "").toContain("agentDir");

  // The default loader rejects an empty checkout with a fixed policy code.
  const missingCheckout = await executeEvaluationWorkerRequest(preflightWorkerRequest("policy-test"), {
    validatePaths: async () => {},
  });
  const missing = missingCheckout as EvaluationPreflightResponse;
  expect(missing.status).toBe("failed");
  expect(missing.errorCode).toBe("policy_checkout_invalid");
});

test("runner fails the comparison clearly when credential preflight is missing", async () => {
  const calls: EvaluationWorkerRequest[] = [];
  const transport: EvaluationWorkerTransport = async (request) => {
    calls.push(request);
    if (request.action === "preflight") {
      return {
        protocol: REVIEW_EVAL_WORKER_PROTOCOL,
        action: "preflight",
        policySha: request.policy.policySha,
        status: "failed",
        errorCode: "credential_missing",
        error: "Evaluation requires a model provider credential in the explicit agentDir, but none was found",
      };
    }
    throw new Error("review must not run without a credential preflight");
  };
  let credentialFailure: unknown;
  try {
    await runReviewEvaluationComparison(baseRunOptions(transport));
  } catch (error) {
    credentialFailure = error;
  }
  expect(credentialFailure).toBeInstanceOf(EvaluationCredentialError);
  expect(calls.some((call) => call.action === "review")).toBe(false);

  const unreachable: EvaluationWorkerTransport = async () => {
    throw new Error("transport must not be called for invalid configuration");
  };
  await expect(runReviewEvaluationComparison({ ...baseRunOptions(unreachable), agentDir: "" })).rejects.toThrow(
    /agentDir/,
  );
  await expect(runReviewEvaluationComparison({ ...baseRunOptions(unreachable), preset: "  " })).rejects.toThrow(
    /preset/,
  );
});

test("comparison schedules baseline and candidate separately over every repeat", async () => {
  const calls: EvaluationWorkerRequest[] = [];
  const transport: EvaluationWorkerTransport = async (request) => {
    calls.push(request);
    if (request.action === "preflight") return readyPreflight(request.policy.policySha);
    return completedReview(request, {
      schemaVersion: 1,
      policySha: request.policy.policySha,
      fixtureId: request.modelInput.fixtureId,
    });
  };
  const result = await runReviewEvaluationComparison(
    baseRunOptions(transport, {
      fixtures: [
        { fixture: fixtureRegression, repositoryId: regressionRepositoryId },
        { fixture: fixtureControl, repositoryId: controlRepositoryId },
      ],
      repeats: 2,
      limits: { runTimeoutMs: 2_000, maxConcurrency: 1 },
    }),
  );
  expect(result.schemaVersion).toBe(1);
  expect(result.pilot).toBe(false);
  expect(result.repeats).toBe(2);
  expect(result.aborted).toBe(false);
  expect(result.baseline).toEqual({ policySha: "policy-baseline", checkout: baselineCheckout });
  expect(result.candidate).toEqual({ policySha: "policy-candidate", checkout: candidateCheckout });
  expect(result.records).toHaveLength(8);
  expect(result.runs).toHaveLength(8);
  expect(result.records.map((record) => record.repeat)).toEqual([1, 1, 1, 1, 2, 2, 2, 2]);
  expect(result.records.map((record) => record.policySha)).toEqual([
    "policy-baseline",
    "policy-candidate",
    "policy-baseline",
    "policy-candidate",
    "policy-baseline",
    "policy-candidate",
    "policy-baseline",
    "policy-candidate",
  ]);
  expect(result.records.map((record) => record.fixtureId)).toEqual([
    fixtureRegression.fixtureId,
    fixtureRegression.fixtureId,
    fixtureControl.fixtureId,
    fixtureControl.fixtureId,
    fixtureRegression.fixtureId,
    fixtureRegression.fixtureId,
    fixtureControl.fixtureId,
    fixtureControl.fixtureId,
  ]);
  for (const [index, record] of result.records.entries()) {
    expect(record.status).toBe("completed");
    expect(record.result).toEqual(result.runs[index]!.analysis);
    expect(result.runs[index]!.status).toBe("completed");
    expect(result.runs[index]!.renderedReview).toContain(record.fixtureId);
    expect(result.runs[index]!.repositoryId).toBe(
      record.fixtureId === fixtureRegression.fixtureId ? regressionRepositoryId : controlRepositoryId,
    );
    expect(record.errorCode).toBeUndefined();
  }
  const reviewCalls = calls.filter((call): call is EvaluationReviewRequest => call.action === "review");
  expect(reviewCalls).toHaveLength(8);
  expect(reviewCalls[0]!.policy.checkout).toBe(baselineCheckout);
  expect(reviewCalls[1]!.policy.checkout).toBe(candidateCheckout);
  expect(reviewCalls[0]!.credentialChecked).toBe(true);
});

test("one-run pilot executes exactly one preflight and one review", async () => {
  const calls: EvaluationWorkerRequest[] = [];
  const transport: EvaluationWorkerTransport = async (request) => {
    calls.push(request);
    if (request.action === "preflight") return readyPreflight(request.policy.policySha);
    return completedReview(request, { schemaVersion: 1, verdict: "APPROVED", findings: [] });
  };
  const result = await runReviewEvaluationPilot({
    evaluationRoot,
    agentDir,
    preset: "eval-review",
    policy: { policySha: "policy-pilot", checkout: baselineCheckout },
    fixture: {
      fixture: fixtureRegression,
      repositoryId: pilotRepositoryId,
      mergeBaseSha: fixtureRegression.mergeBaseSha,
    },
    limits: { runTimeoutMs: 5_000 },
    transport,
  });
  expect(result.pilot).toBe(true);
  expect(result.policySha).toBe("policy-pilot");
  expect(result.fixtureId).toBe(fixtureRegression.fixtureId);
  expect(result.repositoryId).toBe(pilotRepositoryId);
  expect(result.mergeBaseSha).toBe(fixtureRegression.mergeBaseSha);
  expect(result.record.policySha).toBe("policy-pilot");
  expect(result.record.repeat).toBe(1);
  expect(result.record.status).toBe("completed");
  expect(result.run.renderedReview).toContain(fixtureRegression.fixtureId);
  expect(result.aborted).toBe(false);
  expect(calls.filter((call) => call.action === "preflight")).toHaveLength(1);
  const reviews = calls.filter((call): call is EvaluationReviewRequest => call.action === "review");
  expect(reviews).toHaveLength(1);
  expect(reviews[0]!.modelInput.repositoryId).toBe(pilotRepositoryId);
  expect(reviews[0]!.modelInput.mergeBaseSha).toBe(fixtureRegression.mergeBaseSha);
});

test("cancellation and expired deadlines stop scheduling without extra worker calls", async () => {
  const preAborted = new AbortController();
  preAborted.abort();
  const calls: EvaluationWorkerRequest[] = [];
  const transport: EvaluationWorkerTransport = async (request) => {
    calls.push(request);
    throw new Error("must not be called");
  };
  const cancelled = await runReviewEvaluationComparison(baseRunOptions(transport, { signal: preAborted.signal }));
  expect(calls).toHaveLength(0);
  expect(cancelled.aborted).toBe(true);
  expect(cancelled.records).toHaveLength(2);
  expect(cancelled.records.every((record) => record.status === "cancelled")).toBe(true);
  expect(cancelled.records.every((record) => record.errorCode === "aborted")).toBe(true);

  const midAbort = new AbortController();
  const midCalls: EvaluationWorkerRequest[] = [];
  let abortedOnce = false;
  const midTransport: EvaluationWorkerTransport = async (request) => {
    midCalls.push(request);
    if (request.action === "preflight") return readyPreflight(request.policy.policySha);
    if (!abortedOnce) {
      abortedOnce = true;
      midAbort.abort();
      throw new Error("cancelled during review");
    }
    throw new Error("remaining review must not start");
  };
  const partial = await runReviewEvaluationComparison(baseRunOptions(midTransport, { signal: midAbort.signal }));
  expect(midCalls.filter((call) => call.action === "review")).toHaveLength(1);
  expect(partial.aborted).toBe(true);
  expect(partial.records).toHaveLength(2);
  expect(partial.records.every((record) => record.status === "cancelled")).toBe(true);
  expect(partial.records.every((record) => record.errorCode === "aborted")).toBe(true);

  const expiredCalls: EvaluationWorkerRequest[] = [];
  const expired = await runReviewEvaluationComparison(
    baseRunOptions(
      async (request) => {
        expiredCalls.push(request);
        return readyPreflight(request.policy.policySha);
      },
      { limits: { runTimeoutMs: 5_000, deadlineAt: Date.now() - 1_000 } },
    ),
  );
  expect(expiredCalls).toHaveLength(0);
  expect(expired.aborted).toBe(false);
  expect(expired.records).toHaveLength(2);
  expect(expired.records.every((record) => record.status === "timeout")).toBe(true);
  expect(expired.records.every((record) => record.errorCode === "deadline_exceeded")).toBe(true);
});

test("rejects overlapping, linked or non-private evaluation roots and policy checkouts", async () => {
  const unreachable: EvaluationWorkerTransport = async () => {
    throw new Error("transport must not be called for invalid paths");
  };
  const options = (
    evaluation: string,
    repositoryPath: string,
    overrides: Partial<Pick<EvaluationRunOptions, "agentDir" | "baseline" | "candidate">> = {},
  ): EvaluationRunOptions => ({
    evaluationRoot: evaluation,
    agentDir: overrides.agentDir ?? agentDir,
    preset: "eval-review",
    baseline: overrides.baseline ?? { policySha: "policy-baseline", checkout: baselineCheckout },
    candidate: overrides.candidate ?? { policySha: "policy-candidate", checkout: candidateCheckout },
    fixtures: [{ fixture: pathFixture(repositoryPath), repositoryId: "repo-8b2d4f" }],
    repeats: 1,
    limits: { runTimeoutMs: 5_000 },
    transport: unreachable,
  });

  const openRoot = join(scratch, "open-eval");
  mkdirSync(openRoot, { mode: 0o755 });
  chmodSync(openRoot, 0o755);
  const privateRoot = privateDirectory(join(scratch, "linked-eval-target"));
  const linkedRoot = join(scratch, "linked-eval");
  symlinkSync(privateRoot, linkedRoot, "dir");
  await expect(runReviewEvaluationComparison(options(openRoot, privateRoot))).rejects.toThrow(/private/);
  await expect(runReviewEvaluationComparison(options(linkedRoot, privateRoot))).rejects.toThrow(/symlink/);

  const repoWithRoot = privateDirectory(join(scratch, "repo-eval-inside"));
  const evalInsideRepo = privateDirectory(join(repoWithRoot, "eval"));
  await expect(runReviewEvaluationComparison(options(evalInsideRepo, repoWithRoot))).rejects.toThrow(
    /separate|evaluationRoot/,
  );

  const repoWithAgent = privateDirectory(join(scratch, "repo-agent-inside"));
  const agentInsideRepo = privateDirectory(join(repoWithAgent, "agent"));
  await expect(
    runReviewEvaluationComparison(options(evaluationRoot, repoWithAgent, { agentDir: agentInsideRepo })),
  ).rejects.toThrow(/separate|agentDir/);

  const rootWithRepo = privateDirectory(join(scratch, "eval-with-repo"));
  const repoInsideRoot = privateDirectory(join(rootWithRepo, "fixture"));
  await expect(runReviewEvaluationComparison(options(rootWithRepo, repoInsideRoot))).rejects.toThrow(
    /separate|Git checkout/,
  );

  const policyEvalRoot = privateDirectory(join(scratch, "eval-policy-root"));
  const policyInside = privateDirectory(join(policyEvalRoot, "policy-checkout"));
  await expect(
    runReviewEvaluationComparison(
      options(policyEvalRoot, privateRoot, {
        baseline: { policySha: "policy-in-root", checkout: policyInside },
      }),
    ),
  ).rejects.toThrow(/Policy checkouts must stay separate/);
  await expect(
    runReviewEvaluationComparison(
      options(evaluationRoot, privateRoot, {
        baseline: { policySha: "policy-same", checkout: baselineCheckout },
        candidate: { policySha: "policy-same-2", checkout: baselineCheckout },
      }),
    ),
  ).rejects.toThrow(/separate directories/);

  const missing = join(scratch, "does-not-exist");
  let missingFailure: unknown;
  try {
    await runReviewEvaluationComparison(options(missing, privateRoot));
  } catch (error) {
    missingFailure = error;
  }
  expect(missingFailure).toBeInstanceOf(EvaluationConfigurationError);
});

test("#442-qualify: opaqueizes model-visible repository, fixture and path identifiers", async () => {
  const fixture = fixtureRegression;
  const label = fixture.labels.expectedFindings[0]!;
  const leakyFixtureId = `${fixture.variant}-${fixture.pairId}-${label.labelId}`;
  const leakyRepositoryId = `repo-${fixture.variant}-${fixture.pairId}-${label.rootCauseId}`;
  const leakyRepoPath = privateDirectory(join(fixtureRoot, `${fixture.variant}-${fixture.pairId}-${label.labelId}`));
  const leakyFixture: MaterializedFixture = {
    ...fixture,
    fixtureId: leakyFixtureId,
    repoPath: leakyRepoPath,
    modelInput: { ...fixture.modelInput, fixtureId: leakyFixtureId, repositoryPath: leakyRepoPath },
  };
  const calls: EvaluationWorkerRequest[] = [];
  const transport: EvaluationWorkerTransport = async (request) => {
    calls.push(request);
    if (request.action === "preflight") return readyPreflight(request.policy.policySha);
    return completedReview(request);
  };
  const result = await runReviewEvaluationPilot({
    evaluationRoot,
    agentDir,
    preset: "eval-review",
    policy: { policySha: "policy-pilot", checkout: baselineCheckout },
    fixture: { fixture: leakyFixture, repositoryId: leakyRepositoryId },
    limits: { runTimeoutMs: 5_000 },
    transport,
  });
  const review = calls.find((call): call is EvaluationReviewRequest => call.action === "review");
  expect(review).toBeDefined();
  const tokens = [fixture.variant, fixture.pairId, label.labelId, label.rootCauseId];
  const serialized = JSON.stringify(calls);
  for (const token of tokens) expect(serialized).not.toContain(token);
  expect(review!.modelInput.repositoryId).not.toBe(leakyRepositoryId);
  expect(review!.modelInput.fixtureId).not.toBe(leakyFixtureId);
  expect(review!.modelInput.repositoryPath).not.toBe(leakyRepoPath);
  expect(review!.modelInput.repositoryPath.startsWith("/")).toBe(true);
  for (const value of [
    review!.modelInput.repositoryId,
    review!.modelInput.fixtureId,
    review!.modelInput.repositoryPath,
  ]) {
    for (const token of tokens) expect(value).not.toContain(token);
  }
  expect(result.repositoryId).toBe(review!.modelInput.repositoryId);
  expect(result.run.repositoryId).toBe(review!.modelInput.repositoryId);
});

test("#75-review: isolates every concurrent run's fixture checkout", async () => {
  const fixture = createFixtureRepository(regressionSpec, {
    root: privateDirectory(join(scratch, "concurrent-fixtures")),
  });
  const reviewPaths: string[] = [];
  const criticErrors: unknown[] = [];
  let started = 0;
  let resolveBoth: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bothStarted = new Promise<void>((resolve, reject) => {
    resolveBoth = resolve;
    timer = setTimeout(() => reject(new Error("Concurrent reviews did not overlap")), 2_000);
  });
  const release = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    resolveBoth?.();
  };
  const transport: EvaluationWorkerTransport = async (request) => {
    if (request.action === "preflight") return readyPreflight(request.policy.policySha);
    reviewPaths.push(request.modelInput.repositoryPath);
    const agentsDir = join(request.modelInput.repositoryPath, ".gjc", "agents");
    const criticPath = join(agentsDir, "critic.md");
    try {
      mkdirSync(agentsDir, { recursive: true });
      writeFileSync(criticPath, "critic", { flag: "wx", mode: 0o600 });
    } catch (error) {
      criticErrors.push(error);
      release();
      throw error;
    }
    started += 1;
    if (started === 2) release();
    try {
      await bothStarted;
    } finally {
      rmSync(criticPath, { force: true });
    }
    return completedReview(request);
  };

  const result = await runReviewEvaluationComparison(
    baseRunOptions(transport, {
      fixtures: [{ fixture, repositoryId: regressionRepositoryId }],
      repeats: 1,
      limits: { runTimeoutMs: 5_000, maxConcurrency: 2 },
    }),
  );

  expect(criticErrors).toEqual([]);
  expect(reviewPaths).toHaveLength(2);
  expect(new Set(reviewPaths).size).toBe(2);
  expect(reviewPaths.every((path) => path !== fixture.repoPath)).toBe(true);
  expect(existsSync(join(fixture.repoPath, ".gjc"))).toBe(false);
  expect(result.runs.every((run) => run.status === "completed")).toBe(true);
});

test("#75-review: rejects dirty policy checkouts even when expectedHeadSha matches", async () => {
  const calls: EvaluationWorkerRequest[] = [];
  const transport: EvaluationWorkerTransport = async (request) => {
    calls.push(request);
    if (request.action === "preflight") return readyPreflight(request.policy.policySha);
    return completedReview(request);
  };
  const root = privateDirectory(join(scratch, "dirty-policies"));
  const trackedPath = Object.keys(regressionSpec.files.head)[0]!;
  for (const dirty of ["tracked", "untracked"] as const) {
    const checkout = createFixtureRepository(regressionSpec, { root });
    if (dirty === "tracked") {
      writeFileSync(join(checkout.repoPath, ...trackedPath.split("/")), "uncommitted policy prompt change\n");
    } else {
      writeFileSync(join(checkout.repoPath, "uncommitted-policy-prompt.txt"), "uncommitted prompt\n");
    }
    let failure: unknown;
    try {
      await runReviewEvaluationPilot({
        evaluationRoot,
        agentDir,
        preset: "eval-review",
        policy: {
          policySha: `policy-dirty-${dirty}`,
          checkout: checkout.repoPath,
          expectedHeadSha: checkout.headSha,
        },
        fixture: { fixture: fixtureRegression, repositoryId: regressionRepositoryId },
        limits: { runTimeoutMs: 5_000 },
        transport,
      });
    } catch (error) {
      failure = error;
    }
    expect(failure, dirty).toBeInstanceOf(EvaluationConfigurationError);
    expect((failure as Error).message, dirty).toMatch(/dirty|uncommitted|clean|worktree/i);
  }
  expect(calls).toHaveLength(0);
});

test("#97-red: pins policy checkout revision against post-preflight HEAD and dirty contamination", async () => {
  const root = privateDirectory(join(scratch, "post-preflight-policies"));
  const trackedPath = "src/runtime/gjc-review-session.ts";
  const verifiedSource = "// verified policy source at the prepared revision\n";
  const policySpec: EvalFixtureSpec = {
    ...regressionSpec,
    files: {
      base: { ...regressionSpec.files.base, [trackedPath]: verifiedSource },
      head: { ...regressionSpec.files.head, [trackedPath]: verifiedSource },
    },
  };
  for (const stage of ["preflight", "review"] as const) {
    for (const contamination of ["dirty", "head"] as const) {
      const label = `${stage}-${contamination}`;
      const checkout = createFixtureRepository(policySpec, { root });
      const targetPath = join(checkout.repoPath, ...trackedPath.split("/"));
      const reviews: EvaluationReviewRequest[] = [];
      let deliveredSource: string | undefined;
      let deliveredGit:
        | {
            readonly headStatus: number | null;
            readonly head: string;
            readonly worktreeStatus: number | null;
            readonly worktree: string;
          }
        | undefined;
      let mutated = false;
      const contaminate = (): void => {
        if (mutated) return;
        mutated = true;
        writeFileSync(targetPath, `${verifiedSource}// contaminated policy source (${label})\n`);
        if (contamination === "head") {
          const committed = spawnSync(
            "git",
            ["-C", checkout.repoPath, "commit", "-am", `contaminate policy source (${label})`],
            { encoding: "utf8" },
          );
          if (committed.status !== 0) throw new Error(`Unable to move policy HEAD for ${label}: ${committed.stderr}`);
        }
      };
      const transport: EvaluationWorkerTransport = async (request) => {
        if (request.action === "preflight") {
          if (stage === "preflight") contaminate();
          return readyPreflight(request.policy.policySha);
        }
        if (stage === "review") contaminate();
        reviews.push(request);
        const delivered = request.policy.checkout;
        deliveredSource = readFileSync(join(delivered, ...trackedPath.split("/")), "utf8");
        if (existsSync(join(delivered, ".git"))) {
          const head = spawnSync("git", ["-C", delivered, "rev-parse", "HEAD"], { encoding: "utf8" });
          const status = spawnSync("git", ["-C", delivered, "status", "--porcelain=v1", "--untracked-files=all"], {
            encoding: "utf8",
          });
          deliveredGit = {
            headStatus: head.status,
            head: String(head.stdout).trim(),
            worktreeStatus: status.status,
            worktree: String(status.stdout).trim(),
          };
        }
        return completedReview(request);
      };

      let failure: unknown;
      let result: Awaited<ReturnType<typeof runReviewEvaluationPilot>> | undefined;
      try {
        result = await runReviewEvaluationPilot({
          evaluationRoot,
          agentDir,
          preset: "eval-review",
          policy: {
            policySha: checkout.headSha,
            checkout: checkout.repoPath,
            expectedHeadSha: checkout.headSha,
          },
          fixture: { fixture: fixtureRegression, repositoryId: regressionRepositoryId },
          limits: { runTimeoutMs: 5_000 },
          transport,
        });
      } catch (error) {
        failure = error;
      }

      expect(mutated, label).toBe(true);
      expect(readFileSync(targetPath, "utf8"), label).toContain("contaminated policy source");
      expect(readFileSync(targetPath, "utf8"), label).not.toBe(verifiedSource);

      if (failure !== undefined) {
        expect(failure, label).toBeInstanceOf(EvaluationConfigurationError);
        expect((failure as Error).message, label).toMatch(
          /policy|checkout|dirty|head|revision|clean|changed|mismatch/i,
        );
        expect(reviews, label).toHaveLength(0);
        continue;
      }
      if (result!.record.status !== "completed") {
        expect(result!.record.status, label).toBe("failed");
        expect(result!.record.errorCode ?? "", label).toMatch(
          /policy|checkout|dirty|head|revision|clean|changed|mismatch/i,
        );
        expect(reviews, label).toHaveLength(0);
        continue;
      }

      expect(result!.policySha, label).toBe(checkout.headSha);
      expect(result!.policyHeadSha, label).toBe(checkout.headSha);
      expect(reviews, label).toHaveLength(1);
      const delivered = reviews[0]!.policy.checkout;
      expect(deliveredSource, label).toBe(verifiedSource);
      expect(deliveredSource, label).not.toContain("contaminated policy source");
      if (deliveredGit !== undefined) {
        expect(deliveredGit.headStatus, label).toBe(0);
        expect(deliveredGit.head, label).toBe(checkout.headSha);
        expect(deliveredGit.worktreeStatus, label).toBe(0);
        expect(deliveredGit.worktree, label).toBe("");
      }
      expect(existsSync(delivered), label).toBe(false);
    }
  }
});

test("cleans pinned policy checkouts for completed, failed and exception runs", async () => {
  const root = privateDirectory(join(scratch, "policy-cleanup"));
  for (const mode of ["completed", "failed", "preflight-exception"] as const) {
    const checkout = createFixtureRepository(regressionSpec, { root });
    const pinnedPaths = new Set<string>();
    const transport: EvaluationWorkerTransport = async (request) => {
      pinnedPaths.add(request.policy.checkout);
      expect(existsSync(request.policy.checkout), mode).toBe(true);
      if (request.action === "preflight") {
        if (mode === "preflight-exception") throw new Error("preflight transport exploded");
        return readyPreflight(request.policy.policySha);
      }
      if (mode === "failed")
        return {
          ...completedReview(request),
          status: "failed" as const,
          errorCode: "session_failed",
          failureKind: "review_adjudication_error" as const,
          analysis: null,
          renderedReview: null,
        };
      return completedReview(request);
    };
    let thrown: unknown;
    let result: Awaited<ReturnType<typeof runReviewEvaluationPilot>> | undefined;
    try {
      result = await runReviewEvaluationPilot({
        evaluationRoot,
        agentDir,
        preset: "eval-review",
        policy: {
          policySha: checkout.headSha,
          checkout: checkout.repoPath,
          expectedHeadSha: checkout.headSha,
        },
        fixture: { fixture: fixtureRegression, repositoryId: regressionRepositoryId },
        limits: { runTimeoutMs: 5_000 },
        transport,
      });
    } catch (error) {
      thrown = error;
    }
    expect(pinnedPaths.size, mode).toBe(1);
    for (const pinned of pinnedPaths) expect(existsSync(pinned), mode).toBe(false);
    if (mode === "preflight-exception") {
      expect(thrown, mode).toBeInstanceOf(EvaluationConfigurationError);
      expect((thrown as Error).message, mode).toMatch(/preflight/i);
      expect(result, mode).toBeUndefined();
    } else {
      expect(thrown, mode).toBeUndefined();
      expect(result!.record.status, mode).toBe(mode === "completed" ? "completed" : "failed");
    }
  }
});

test("#442: pins installed policy dependencies as a clean real node_modules directory", async () => {
  const root = privateDirectory(join(scratch, "installed-policy-dependencies"));
  const checkout = createFixtureRepository(policySpecWithIgnoredDependencies(regressionSpec), { root });
  const installedModules = installedDependencyTree();
  cpSync(installedModules, join(checkout.repoPath, "node_modules"), {
    recursive: true,
    verbatimSymlinks: true,
  });
  const sourceBin = join(installedModules, ".bin");
  const symlinkName = readdirSync(sourceBin).find((name) => lstatSync(join(sourceBin, name)).isSymbolicLink());
  expect(symlinkName).toBeDefined();
  const symlinkTarget = readlinkSync(join(sourceBin, symlinkName!));

  let pinnedCheckout: string | undefined;
  let pinnedEvidence:
    | {
        readonly dependencyDirectory: boolean;
        readonly dependencySymlink: boolean;
        readonly dependencyReal: string;
        readonly pinnedRealDependency: string;
        readonly dependencyPackage: string;
        readonly binSymlink: boolean;
        readonly binTarget: string;
        readonly status: number | null;
        readonly worktree: string;
      }
    | undefined;
  let workerPreflight: EvaluationPreflightResponse | undefined;
  const transport: EvaluationWorkerTransport = async (request) => {
    if (request.action === "preflight") {
      workerPreflight = (await executeEvaluationWorkerRequest(request, {
        loadModules: async () => policyModules(),
        validateProfile: async () => "eval-review",
        probeCredential: async () => true,
      })) as EvaluationPreflightResponse;
      return workerPreflight;
    }
    pinnedCheckout = request.policy.checkout;
    const pinnedDirectory = request.policy.checkout;
    const dependencyMetadata = lstatSync(join(pinnedDirectory, "node_modules"));
    const pinnedSymlink = join(pinnedDirectory, "node_modules", ".bin", symlinkName!);
    const status = spawnSync("git", ["-C", pinnedDirectory, "status", "--porcelain=v1", "--untracked-files=all"], {
      encoding: "utf8",
    });
    pinnedEvidence = {
      dependencyDirectory: dependencyMetadata.isDirectory(),
      dependencySymlink: dependencyMetadata.isSymbolicLink(),
      dependencyReal: realpathSync(join(pinnedDirectory, "node_modules")),
      pinnedRealDependency: join(realpathSync(pinnedDirectory), "node_modules"),
      dependencyPackage: readFileSync(
        join(pinnedDirectory, "node_modules", "@gajae-code", "utils", "package.json"),
        "utf8",
      ),
      binSymlink: lstatSync(pinnedSymlink).isSymbolicLink(),
      binTarget: readlinkSync(pinnedSymlink),
      status: status.status,
      worktree: String(status.stdout).trim(),
    };
    return completedReview(request);
  };
  const result = await runReviewEvaluationPilot({
    evaluationRoot,
    agentDir,
    preset: "eval-review",
    policy: {
      policySha: checkout.headSha,
      checkout: checkout.repoPath,
      expectedHeadSha: checkout.headSha,
    },
    fixture: { fixture: fixtureRegression, repositoryId: regressionRepositoryId },
    limits: { runTimeoutMs: 10_000 },
    transport,
  });

  expect(result.record.status).toBe("completed");
  expect(workerPreflight?.status).toBe("ready");
  expect(workerPreflight?.errorCode).toBeUndefined();
  expect(pinnedCheckout).toBeDefined();
  expect(pinnedCheckout).not.toBe(checkout.repoPath);

  const pinnedDirectory = pinnedCheckout!;
  expect(pinnedEvidence).toBeDefined();
  const evidence = pinnedEvidence!;
  expect(evidence.dependencyDirectory).toBe(true);
  expect(evidence.dependencySymlink).toBe(false);
  expect(evidence.dependencyReal).toBe(evidence.pinnedRealDependency);
  expect(evidence.dependencyPackage).toBe(
    readFileSync(join(installedModules, "@gajae-code", "utils", "package.json"), "utf8"),
  );
  expect(evidence.binSymlink).toBe(true);
  expect(evidence.binTarget).toBe(symlinkTarget);
  expect(evidence.status).toBe(0);
  expect(evidence.worktree).toBe("");
  expect(existsSync(pinnedDirectory)).toBe(false);
}, 120_000);

test("#442: rejects policy dependency symlinks escaping the source or copied checkout tree", async () => {
  const root = privateDirectory(join(scratch, "escaping-policy-dependencies"));
  const outside = privateDirectory(join(root, "outside-dependencies"));
  for (const kind of ["absolute", "relative"] as const) {
    const checkout = createFixtureRepository(policySpecWithIgnoredDependencies(regressionSpec), { root });
    const dependencyDirectory = privateDirectory(join(checkout.repoPath, "node_modules"));
    const linkPath = join(dependencyDirectory, "escaped-dependency");
    if (kind === "absolute") symlinkSync(outside, linkPath, "dir");
    else symlinkSync(relative(dependencyDirectory, outside), linkPath, "dir");
    let called = false;
    const transport: EvaluationWorkerTransport = async () => {
      called = true;
      throw new Error("transport must not run for escaping policy dependencies");
    };
    let failure: unknown;
    try {
      await runReviewEvaluationPilot({
        evaluationRoot,
        agentDir,
        preset: "eval-review",
        policy: {
          policySha: checkout.headSha,
          checkout: checkout.repoPath,
          expectedHeadSha: checkout.headSha,
        },
        fixture: { fixture: fixtureRegression, repositoryId: regressionRepositoryId },
        limits: { runTimeoutMs: 10_000 },
        transport,
      });
    } catch (error) {
      failure = error;
    }
    expect(failure, kind).toBeInstanceOf(EvaluationConfigurationError);
    expect((failure as Error).message, kind).toMatch(/symlink|outside|escape|dependency/i);
    expect(called, kind).toBe(false);
  }
});

test("#75-review: records elapsed duration for externally timed-out worker runs", async () => {
  class ExternalTimeoutError extends Error {
    override readonly name = "CommandExecutionError";
    readonly kind = "timeout";
  }
  let clock = 10_000;
  const transport: EvaluationWorkerTransport = async (request) => {
    if (request.action === "preflight") return readyPreflight(request.policy.policySha);
    clock += 1_500;
    throw new ExternalTimeoutError("Evaluation worker timed out externally");
  };

  const result = await runReviewEvaluationPilot({
    evaluationRoot,
    agentDir,
    preset: "eval-review",
    policy: { policySha: "policy-timeout", checkout: baselineCheckout },
    fixture: { fixture: fixtureRegression, repositoryId: regressionRepositoryId },
    limits: { runTimeoutMs: 5_000 },
    transport,
    now: () => clock,
  });

  expect(result.record.status).toBe("timeout");
  expect(result.run.status).toBe("timeout");
  expect(result.run.errorCode).toBe("timeout");
  expect(result.run.durationMs).toBe(1_500);
});

test("runner and worker contain no remote publication code path", () => {
  const runnerSource = readFileSync(new URL("../scripts/review-eval/runner.ts", import.meta.url), "utf8");
  const workerSource = readFileSync(new URL("../scripts/review-eval/worker.ts", import.meta.url), "utf8");
  const forbidden = [
    "github-user/publisher",
    "github-user/gh-gateway",
    "workers/publication",
    "createGhGateway",
    "verifyAuthenticatedExtensionPullRequest",
    "src/runtime/production.ts",
    "publishReview",
  ];
  for (const source of [runnerSource, workerSource]) {
    for (const token of forbidden) expect(source).not.toContain(token);
  }
});

test("#404-red: worker revalidates host terminal attribution before recording completion", async () => {
  const range = fixtureRegression.changedRanges.find((entry) => entry.revision === "head");
  if (range === undefined) throw new Error("Expected a head changed range");
  const citation = {
    revision: "head",
    path: range.path,
    startLine: range.startLine,
    endLine: range.endLine,
    quote: "host terminal citation",
  };
  const finding = {
    severity: "P2",
    title: "Terminal host attribution",
    explanation: "A finding carries host-attached confirmation citations.",
    action: "Revalidate host citations before completion.",
    blocking: false,
    axes: ["A6"],
    evidence: citation,
    attribution: {
      trigger: "A user invokes the changed path.",
      before: "The previous path behaved differently.",
      after: "The changed path reaches the same result.",
      causalPath: "The change alters the route under inspection.",
      anchors: [citation],
    },
    hostConfirmation: [citation],
  };
  const analysis = {
    schemaVersion: 2,
    headSha: fixtureRegression.headSha,
    baseSha: fixtureRegression.baseSha,
    verdict: "APPROVED",
    summary: "Reviewed the admitted source tree.",
    findings: [finding],
    verification: [],
    limitations: [],
    axes: {
      A1: { verdict: "APPROVED", coverage: "A1 coverage." },
      A2: { verdict: "APPROVED", coverage: "A2 coverage." },
      A3: { verdict: "APPROVED", coverage: "A3 coverage." },
      A4: { verdict: "APPROVED", coverage: "A4 coverage." },
      A5: { verdict: "APPROVED", coverage: "A5 coverage." },
      A6: { verdict: "APPROVED", coverage: "A6 coverage." },
    },
  };

  const request = reviewWorkerRequest(fixtureRegression, regressionRepositoryId);
  const cases = [
    {
      name: "rejected",
      decisions: [{ kind: "attribution_unproven", reason: "independent_confirmation_evidence_unverified" }],
      expectedStatus: "failed",
    },
    {
      name: "confirmed",
      decisions: [{ kind: "introduced_or_worsened", reason: "confirmed" }],
      expectedStatus: "completed",
    },
  ] as const;

  for (const entry of cases) {
    let terminalContext: Record<string, unknown> | undefined;
    let terminalFindings: readonly Record<string, unknown>[] | undefined;
    let rendered = false;
    const base = policyModules({
      runGjcReviewSession: async () => ({ stdout: "{}", stderr: "" }),
      parseNativeReviewAnalysis: () => analysis,
      validateNativeReviewEvidence: async (value) => value,
      renderNativeReview: () => {
        rendered = true;
        return "rendered review";
      },
    });
    const modules = {
      ...base,
      validateTerminalAttributions: async (
        context: Record<string, unknown>,
        findings: readonly Record<string, unknown>[],
      ) => {
        terminalContext = context;
        terminalFindings = findings;
        return entry.decisions;
      },
    } as unknown as EvaluationPolicyModules;
    const outcome = await executeEvaluationWorkerRequest(request, workerDependencies(modules));
    const review = outcome as EvaluationReviewWorkerResponse;
    expect(terminalContext, entry.name).toMatchObject({
      cwd: fixtureRegression.repoPath,
      repositoryId: regressionRepositoryId,
      headSha: fixtureRegression.headSha,
      baseSha: fixtureRegression.baseSha,
      mergeBaseSha: fixtureRegression.mergeBaseSha,
    });
    expect(terminalFindings, entry.name).toHaveLength(1);
    expect(terminalFindings![0]!.hostConfirmation, entry.name).toEqual([citation]);
    expect(review.status, entry.name).toBe(entry.expectedStatus);
    if (entry.expectedStatus === "failed") {
      expect(review.errorCode ?? "", entry.name).toMatch(/attribution|evidence/i);
      expect(review.analysis, entry.name).toBeNull();
      expect(review.renderedReview, entry.name).toBeNull();
      expect(rendered, entry.name).toBe(false);
    } else {
      expect(review.analysis, entry.name).toEqual(analysis);
      expect(rendered, entry.name).toBe(true);
    }
  }
});

test("#404-red: rejects baseline and candidate policy aliases over the same revision or tree", async () => {
  const root = privateDirectory(join(scratch, "same-policy-aliases"));
  const treeOf = (repoPath: string): string => {
    const resolved = spawnSync("git", ["-C", repoPath, "rev-parse", "HEAD^{tree}"], { encoding: "utf8" });
    if (resolved.status !== 0) throw new Error(`Unable to resolve tree for ${repoPath}`);
    return String(resolved.stdout).trim();
  };
  for (const mode of ["same-head", "same-tree"] as const) {
    const baseline = createFixtureRepository(regressionSpec, { root });
    const candidate = createFixtureRepository(regressionSpec, { root });
    expect(candidate.headSha, mode).toBe(baseline.headSha);
    let candidateHead = candidate.headSha;
    if (mode === "same-tree") {
      const committed = spawnSync(
        "git",
        ["-C", candidate.repoPath, "commit", "--allow-empty", "-q", "-m", "same policy tree alias"],
        { encoding: "utf8" },
      );
      expect(committed.status, mode).toBe(0);
      const resolved = spawnSync("git", ["-C", candidate.repoPath, "rev-parse", "HEAD"], { encoding: "utf8" });
      expect(resolved.status, mode).toBe(0);
      candidateHead = String(resolved.stdout).trim();
      expect(candidateHead, mode).not.toBe(candidate.headSha);
    }
    expect(treeOf(candidate.repoPath), mode).toBe(treeOf(baseline.repoPath));

    let calls = 0;
    const transport: EvaluationWorkerTransport = async (request) => {
      calls += 1;
      if (request.action === "preflight") return readyPreflight(request.policy.policySha);
      return completedReview(request);
    };
    let failure: unknown;
    try {
      await runReviewEvaluationComparison({
        evaluationRoot,
        agentDir,
        preset: "eval-review",
        baseline: {
          policySha: `policy-alias-baseline-${mode}`,
          checkout: baseline.repoPath,
          expectedHeadSha: baseline.headSha,
        },
        candidate: {
          policySha: `policy-alias-candidate-${mode}`,
          checkout: candidate.repoPath,
          expectedHeadSha: candidateHead,
        },
        fixtures: [{ fixture: fixtureRegression, repositoryId: regressionRepositoryId }],
        repeats: 1,
        limits: { runTimeoutMs: 5_000 },
        transport,
      });
    } catch (error) {
      failure = error;
    }
    expect(failure, mode).toBeInstanceOf(EvaluationConfigurationError);
    expect((failure as Error).message, mode).toMatch(
      /same|identical|duplicate|distinct|alias|revision|digest|tree|head/i,
    );
    expect(calls, mode).toBe(0);
  }
});

test("#404-red: prevents untracked and ignored fixture files from leaking into isolated run inputs", async () => {
  const root = privateDirectory(join(scratch, "leaky-fixture-inputs"));
  const leakSpec: EvalFixtureSpec = {
    ...regressionSpec,
    files: {
      base: { ...regressionSpec.files.base, ".gitignore": "ignored-fixture-leak.txt\n" },
      head: { ...regressionSpec.files.head, ".gitignore": "ignored-fixture-leak.txt\n" },
    },
  };
  const fixture = createFixtureRepository(leakSpec, { root });
  const untrackedPath = "untracked-fixture-leak.txt";
  const ignoredPath = "ignored-fixture-leak.txt";
  writeFileSync(join(fixture.repoPath, untrackedPath), "untracked fixture leak\n");
  writeFileSync(join(fixture.repoPath, ignoredPath), "ignored fixture leak\n");

  const observed: Array<{ readonly path: string; readonly untracked: boolean; readonly ignored: boolean }> = [];
  let calls = 0;
  const transport: EvaluationWorkerTransport = async (request) => {
    calls += 1;
    if (request.action === "preflight") return readyPreflight(request.policy.policySha);
    const repositoryPath = request.modelInput.repositoryPath;
    observed.push({
      path: repositoryPath,
      untracked: existsSync(join(repositoryPath, untrackedPath)),
      ignored: existsSync(join(repositoryPath, ignoredPath)),
    });
    return completedReview(request);
  };

  let failure: unknown;
  let result: Awaited<ReturnType<typeof runReviewEvaluationComparison>> | undefined;
  try {
    result = await runReviewEvaluationComparison(
      baseRunOptions(transport, {
        fixtures: [{ fixture, repositoryId: regressionRepositoryId }],
        repeats: 1,
      }),
    );
  } catch (error) {
    failure = error;
  }

  if (failure !== undefined) {
    expect(failure).toBeInstanceOf(EvaluationConfigurationError);
    expect((failure as Error).message).toMatch(/fixture|dirty|untracked|ignored|clean|commit|worktree/i);
    expect(observed).toHaveLength(0);
    return;
  }
  expect(calls).toBeGreaterThan(0);
  expect(result!.runs.every((run) => run.status === "completed")).toBe(true);
  expect(observed).toHaveLength(2);
  for (const entry of observed) {
    expect(entry.path).not.toBe(fixture.repoPath);
    expect(entry.untracked).toBe(false);
    expect(entry.ignored).toBe(false);
  }
});

test("#404-red: worker rejects fixture checkouts containing untracked or ignored files", async () => {
  const root = privateDirectory(join(scratch, "worker-leaky-fixtures"));
  const leakSpec: EvalFixtureSpec = {
    ...regressionSpec,
    files: {
      base: { ...regressionSpec.files.base, ".gitignore": "ignored-fixture-leak.txt\n" },
      head: { ...regressionSpec.files.head, ".gitignore": "ignored-fixture-leak.txt\n" },
    },
  };
  for (const kind of ["untracked", "ignored"] as const) {
    const checkout = createFixtureRepository(leakSpec, { root: join(root, kind) });
    writeFileSync(
      join(checkout.repoPath, kind === "untracked" ? "untracked-fixture-leak.txt" : "ignored-fixture-leak.txt"),
      `${kind} fixture leak\n`,
    );
    const request = reviewWorkerRequest(checkout, regressionRepositoryId);
    let loaded = false;
    let sessionStarted = false;
    const modules = policyModules({
      runGjcReviewSession: async () => {
        sessionStarted = true;
        return { stdout: "{}", stderr: "" };
      },
    });
    const outcome = await executeEvaluationWorkerRequest(request, {
      loadModules: async () => {
        loaded = true;
        return modules;
      },
      validatePaths: async () => {},
      validateProfile: async () => "eval-review",
      probeCredential: async () => true,
      readEvidence: () => stubEvidenceReader(),
    });
    const review = outcome as EvaluationReviewWorkerResponse;
    expect(loaded, kind).toBe(false);
    expect(sessionStarted, kind).toBe(false);
    expect(review.status, kind).toBe("failed");
    expect(review.errorCode ?? "", kind).toMatch(/fixture|dirty|untracked|ignored|clean|worktree/i);
  }
});

const DIAGNOSTIC_RAW_CANARIES = [
  "raw-session-failure-secret-461",
  "critic-raw-id-secret-461",
  "private-candidate-sha-461",
  "/Users/private-eval-root-461/secret",
  "provider-token-461",
  "model-identifier-461",
  "raw-failure-kind-secret-461",
  "raw-checkpoint-stage-secret",
  "raw-checkpoint-free-text-secret",
  "raw-checkpoint-outcome-secret",
  "raw-checkpoint-session-error-secret",
  "raw-free-stage-secret",
  "raw-free-outcome-secret",
  "raw-free-field-secret",
  "raw-free-number-secret",
  "worker-stderr-raw-secret-461",
  "session-stderr-secret-461",
] as const;

function diagnosticsOf(value: unknown): unknown {
  return (value as { readonly diagnostics?: unknown } | null | undefined)?.diagnostics;
}

function projectionRecord(value: unknown): Record<string, unknown> {
  expect(value).toBeDefined();
  expect(value).not.toBeNull();
  expect(typeof value).toBe("object");
  expect(Array.isArray(value)).toBe(false);
  return value as Record<string, unknown>;
}

function walkDiagnosticValue(value: unknown, path: string): void {
  if (typeof value === "string") {
    expect(value.length, path).toBeLessThanOrEqual(128);
    expect(value, path).not.toMatch(/[\\/\s]/);
    return;
  }
  if (typeof value === "number") {
    expect(Number.isSafeInteger(value), path).toBe(true);
    expect(value, path).toBeGreaterThanOrEqual(0);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => {
      walkDiagnosticValue(entry, `${path}[${String(index)}]`);
    });
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      expect(key.length, `${path}.${key}`).toBeLessThanOrEqual(128);
      expect(key, `${path}.${key}`).not.toMatch(/[\\/\s]/);
      walkDiagnosticValue(entry, `${path}.${key}`);
    }
    return;
  }
  expect(value === null || typeof value === "boolean", path).toBe(true);
}

function diagnosticFailureSnapshot(): unknown {
  let clock = 0;
  const observer = new ReviewDiagnosticsObserver(
    () => {},
    () => clock,
  );
  observer.stage("tool");
  clock = 1_423_000;
  observer.observeSession({ type: "tool_execution_start", toolName: "read" } as never);
  observer.observeLifecycle({
    agent: "critic",
    id: "critic-raw-id-secret-461",
    status: "started",
  } as never);
  observer.setCriticWatchdog({ stall: 1, runtime: 0 });
  const steering = emptySteeringSummary();
  steering.turns = 1;
  steering.byReason.critic_launch = 1;
  steering.unresolved = "critic_launch";
  observer.setSteering(steering);
  return observer.snapshot();
}

function diagnosticCompletedSnapshot(): unknown {
  let clock = 0;
  const observer = new ReviewDiagnosticsObserver(
    () => {},
    () => clock,
  );
  observer.stage("turn");
  clock = 500;
  observer.observeSession({ type: "tool_execution_start", toolName: "search" } as never);
  observer.setCriticWatchdog({ stall: 0, runtime: 1 });
  const steering = emptySteeringSummary();
  steering.turns = 1;
  steering.byReason.result_check = 1;
  steering.unresolved = null;
  observer.setSteering(steering);
  observer.finish("completed", true);
  return observer.snapshot();
}

function diagnosticSessionModules(options: {
  readonly snapshot: unknown;
  readonly outcome: "completed" | "failed";
  readonly failureKind?: string;
  readonly errorMessage?: string;
  readonly advanceClock?: () => void;
  readonly onExecutionPath?: (path: string) => void;
}): EvaluationPolicyModules {
  return policyModules({
    runGjcReviewSession: async (input) => {
      const diagnostics = (
        input as unknown as {
          readonly diagnostics?: {
            readonly executionPath?: unknown;
            readonly retainTerminalAnalysis?: (text: string) => void;
          };
        }
      ).diagnostics;
      if (typeof diagnostics?.executionPath === "string") {
        options.onExecutionPath?.(diagnostics.executionPath);
        if (options.outcome === "completed") diagnostics.retainTerminalAnalysis?.("{}");
        writeReviewExecutionDiagnostics(diagnostics.executionPath, options.snapshot);
      }
      options.advanceClock?.();
      if (options.outcome === "completed") return { stdout: "{}", stderr: "session-stderr-secret-461" };
      const error = new Error(options.errorMessage ?? "Review session failed") as Error & {
        failureKind?: unknown;
      };
      error.name = "GjcReviewSessionExitError";
      if (options.failureKind !== undefined) error.failureKind = options.failureKind;
      throw error;
    },
  });
}

function diagnosticPilotOptions(
  transport: EvaluationWorkerTransport,
  limits: EvaluationLimits = { runTimeoutMs: 5_000 },
) {
  return {
    evaluationRoot,
    agentDir,
    preset: "eval-review",
    policy: { policySha: "policy-test", checkout: baselineCheckout },
    fixture: { fixture: fixtureRegression, repositoryId: regressionRepositoryId },
    limits,
    transport,
  };
}

function assertBoundedFailureDiagnostics(value: unknown): Record<string, unknown> {
  const record = projectionRecord(value);
  expect(record.stage).toBe("tool");
  expect(record.outcome).toBe("running");
  expect(record.elapsedMs).toBe(1_423_000);
  expect(record.abortRequested).toBe(false);
  expect(record.terminalAssistantAccepted).toBe(false);
  expect(record.observedEvents).toBe(2);
  expect(record.steering).toMatchObject({ turns: 1, unresolved: "critic_launch" });
  expect(record.criticWatchdog).toEqual({ stall: 1, runtime: 0 });

  const aggregates = record.aggregates;
  expect(Array.isArray(aggregates)).toBe(true);
  const byRole = new Map(
    (aggregates as readonly Record<string, unknown>[]).map((aggregate) => [aggregate.role, aggregate]),
  );
  const coordinator = byRole.get("coordinator");
  expect(coordinator).toBeDefined();
  expect(coordinator!.stage).toBe("tool");
  const tools = coordinator!.tools as readonly Record<string, unknown>[];
  expect(tools.find((tool) => tool.name === "read")).toMatchObject({
    name: "read",
    started: 1,
    ended: 0,
    errors: 0,
  });
  const critic = byRole.get("critic");
  expect(critic).toBeDefined();
  expect(critic!.observations).toBe(1);
  expect((critic!.lifecycle as Record<string, unknown>).started).toBe(1);

  const childLifecycle = record.childLifecycle as Record<string, unknown>;
  const runs = childLifecycle.runs as readonly Record<string, unknown>[];
  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({ role: "critic", status: "running", endedAtMs: null });
  expect(runs[0]!.idDigest).toMatch(/^[0-9a-f]{64}$/);

  const serialized = JSON.stringify(record);
  expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(32_768);
  for (const canary of DIAGNOSTIC_RAW_CANARIES) expect(serialized).not.toContain(canary);
  walkDiagnosticValue(record, "diagnostics");
  return record;
}

function assertBoundedCompletedDiagnostics(value: unknown): Record<string, unknown> {
  const record = projectionRecord(value);
  expect(record.stage).toBe("terminal");
  expect(record.outcome).toBe("completed");
  expect(record.elapsedMs).toBe(500);
  expect(record.abortRequested).toBe(false);
  expect(record.terminalAssistantAccepted).toBe(true);
  expect(record.observedEvents).toBe(1);
  expect(record.criticWatchdog).toEqual({ stall: 0, runtime: 1 });
  const serialized = JSON.stringify(record);
  for (const canary of DIAGNOSTIC_RAW_CANARIES) expect(serialized).not.toContain(canary);
  walkDiagnosticValue(record, "diagnostics");
  return record;
}

function assertLegacyDiagnostics(value: unknown): void {
  if (value === undefined) return;
  const record = projectionRecord(value);
  expect(record.stage).toBe("unknown");
  expect(record.outcome).toBe("unknown");
  expect(record.elapsedMs).toBe("unknown");
  expect(record.abortRequested).toBe("unknown");
  expect(record.terminalAssistantAccepted).toBe("unknown");
  const serialized = JSON.stringify(record);
  for (const canary of DIAGNOSTIC_RAW_CANARIES) expect(serialized).not.toContain(canary);
  walkDiagnosticValue(record, "diagnostics");
}

test("#461: preserves bounded failure diagnostics through worker and runner without credentials", async () => {
  for (const failureCase of [
    { failureKind: "review_adjudication_error", expectedKind: "review_adjudication_error" },
    { failureKind: "raw-failure-kind-secret-461", expectedKind: "unknown" },
  ] as const) {
    const executionPaths: string[] = [];
    let clock = 1_000_000;
    const modules = diagnosticSessionModules({
      snapshot: diagnosticFailureSnapshot(),
      outcome: "failed",
      failureKind: failureCase.failureKind,
      errorMessage: `Review session failed: ${DIAGNOSTIC_RAW_CANARIES.slice(0, 6).join(" ")}`,
      advanceClock: () => {
        clock += 1_423_297;
      },
      onExecutionPath: (path) => executionPaths.push(path),
    });
    let workerResponse: EvaluationReviewWorkerResponse | undefined;
    const transport: EvaluationWorkerTransport = async (request) => {
      if (request.action === "preflight") {
        return (await executeEvaluationWorkerRequest(
          request,
          workerDependencies(modules),
        )) as EvaluationPreflightResponse;
      }
      const response = await executeEvaluationWorkerRequest(request, workerDependencies(modules, { now: () => clock }));
      workerResponse = response as EvaluationReviewWorkerResponse;
      return response;
    };
    const result = await runReviewEvaluationPilot(diagnosticPilotOptions(transport, { runTimeoutMs: 1_500_000 }));

    expect(workerResponse, failureCase.failureKind).toBeDefined();
    expect(workerResponse!.status, failureCase.failureKind).toBe("failed");
    expect(workerResponse!.errorCode, failureCase.failureKind).toBe("session_failed");
    expect(workerResponse!.failureKind, failureCase.failureKind).toBe(failureCase.expectedKind);
    expect(workerResponse!.analysis, failureCase.failureKind).toBeNull();
    expect(workerResponse!.renderedReview, failureCase.failureKind).toBeNull();
    expect(workerResponse!.stdoutBytes, failureCase.failureKind).toBe(0);
    expect(workerResponse!.stderrBytes, failureCase.failureKind).toBe(0);
    expect(workerResponse!.usage, failureCase.failureKind).toBe("unknown");
    expect(workerResponse!.durationMs, failureCase.failureKind).toBe(1_423_297);
    assertBoundedFailureDiagnostics(diagnosticsOf(workerResponse));

    expect(result.record.status, failureCase.failureKind).toBe("failed");
    expect(result.record.errorCode, failureCase.failureKind).toBe("session_failed");
    expect(result.record.failureKind, failureCase.failureKind).toBe(failureCase.expectedKind);
    expect(result.record.result, failureCase.failureKind).toBeNull();
    expect(result.run.status, failureCase.failureKind).toBe("failed");
    expect(result.run.errorCode, failureCase.failureKind).toBe("session_failed");
    expect(result.run.failureKind, failureCase.failureKind).toBe(failureCase.expectedKind);
    expect(result.run.analysis, failureCase.failureKind).toBeNull();
    expect(result.run.renderedReview, failureCase.failureKind).toBeNull();
    expect(result.run.stdoutBytes, failureCase.failureKind).toBe(0);
    expect(result.run.stderrBytes, failureCase.failureKind).toBe(0);
    expect(result.run.usage, failureCase.failureKind).toBe("unknown");
    expect(result.run.durationMs, failureCase.failureKind).toBe(1_423_297);
    expect(result.run.durationMs, failureCase.failureKind).toBeLessThan(1_500_000);
    assertBoundedFailureDiagnostics(diagnosticsOf(result.run));
    assertBoundedFailureDiagnostics(diagnosticsOf(result.record));

    const serializedResult = JSON.stringify(result);
    for (const canary of DIAGNOSTIC_RAW_CANARIES) expect(serializedResult).not.toContain(canary);
    expect(executionPaths, failureCase.failureKind).toHaveLength(1);
    expect(existsSync(executionPaths[0]!), failureCase.failureKind).toBe(false);
    expect(existsSync(`${executionPaths[0]!}.tmp`), failureCase.failureKind).toBe(false);
  }
});

test("#461 critic rejection: projects only validated checkpoint reasons through worker and runner", async () => {
  const { criticEvidence, ...legacy } = projectionRecord(diagnosticFailureSnapshot());
  const evidence = projectionRecord(criticEvidence);
  const rejected = { ...evidence, rejection: "task_shape" };
  const canary = "raw-critic-rejection-secret-461";
  for (const [name, snapshot, expected] of [
    ["rejected", { ...legacy, criticEvidence: rejected }, "task_shape"],
    ["not rejected", { ...legacy, criticEvidence: { ...evidence, rejection: null } }, null],
    ["legacy", legacy, undefined],
    ["malformed", { ...legacy, criticEvidence: { rejection: "task_shape" } }, "invalid"],
    ["free text", { ...legacy, criticEvidence: { ...evidence, rejection: canary } }, "invalid"],
    ["extra key", { ...legacy, criticEvidence: { ...rejected, rawReason: canary } }, "invalid"],
  ] as const) {
    const modules = diagnosticSessionModules({ snapshot, outcome: "failed" });
    let workerResponse: EvaluationReviewWorkerResponse | undefined;
    const transport: EvaluationWorkerTransport = async (request) => {
      if (request.action === "preflight") return readyPreflight(request.policy.policySha);
      workerResponse = (await executeEvaluationWorkerRequest(
        request,
        workerDependencies(modules),
      )) as EvaluationReviewWorkerResponse;
      return workerResponse;
    };
    const result = await runReviewEvaluationPilot(diagnosticPilotOptions(transport));
    expect(result.record.errorCode, name).toBe("session_failed");
    for (const output of [workerResponse, result.run, result.record]) {
      const diagnostics = projectionRecord(diagnosticsOf(output));
      expect(JSON.stringify(output), name).not.toContain(canary);
      expect(Object.hasOwn(diagnostics, "criticEvidence"), name).toBe(false);
      expect(Object.hasOwn(diagnostics, "rawReason"), name).toBe(false);
      if (expected === "invalid") {
        expect(diagnostics, name).toEqual({ ...unknownEvaluationDiagnostics() });
        expect(Object.hasOwn(diagnostics, "criticRejection"), name).toBe(false);
      } else {
        assertBoundedFailureDiagnostics(diagnostics);
        expect(Object.hasOwn(diagnostics, "criticRejection"), name).toBe(expected !== undefined);
        expect(diagnostics.criticRejection, name).toBe(expected);
      }
    }
  }
});

const detailMultiReceipt = {
  overflow: false,
  exact: false,
  logical: false,
  multiKey: true,
  sameTitle: false,
  missing: 0,
  restoration: null,
};
const detailUnappliedReceipt = { ...detailMultiReceipt, multiKey: false, restoration: "unapplied" };
const detailCases = [
  { receipt: detailMultiReceipt, detail: { titleOnly: true, citationOnly: false, mixed: true } },
  {
    receipt: detailUnappliedReceipt,
    detail: { site: true, axes: false, disposition: true, blocked: false, ambiguous: true, unmatched: false },
  },
];

test("#461 detail: evaluation copies compound flags and preserves receipt-only artifacts", () => {
  const legacy = projectionRecord(diagnosticFailureSnapshot());
  for (const { receipt, detail } of detailCases) {
    const base = { ...legacy, adjudication: receipt };
    const receiptOnly = projectReviewExecutionDiagnostics(base);
    for (const value of [receiptOnly, parseEvaluationDiagnostics(receiptOnly)]) {
      expect(projectionRecord(value).adjudication).toEqual(receipt);
      expect(Object.hasOwn(projectionRecord(value), "adjudicationDetail")).toBe(false);
    }
    const input = { ...detail };
    const projected = projectReviewExecutionDiagnostics({ ...base, adjudicationDetail: input });
    const parsed = parseEvaluationDiagnostics(projected);
    expect(projectionRecord(projected).adjudicationDetail).not.toBe(input);
    expect(projectionRecord(parsed).adjudicationDetail).not.toBe(projectionRecord(projected).adjudicationDetail);
    for (const value of [projected, parsed]) {
      expect(projectionRecord(value).adjudication).toEqual(receipt);
      expect(projectionRecord(value).adjudicationDetail).toEqual(detail);
      expect(Buffer.byteLength(JSON.stringify(value), "utf8")).toBeLessThanOrEqual(
        REVIEW_EVALUATION_DIAGNOSTIC_MAX_BYTES,
      );
    }
  }
});

test("#461 detail: evaluation rejects malformed or mismatched detail without exposing raw fields", () => {
  const legacy = projectionRecord(diagnosticFailureSnapshot());
  const projected = projectionRecord(projectReviewExecutionDiagnostics(legacy));
  const canary = "raw-detail-secret-461";
  const reject = (fields: Record<string, unknown>) => {
    const rejected = projectReviewExecutionDiagnostics({ ...legacy, ...fields });
    expect(rejected).toEqual(unknownEvaluationDiagnostics());
    expect(JSON.stringify(rejected)).not.toContain(canary);
    expect(() => parseEvaluationDiagnostics({ ...projected, ...fields })).toThrow();
  };
  for (const { receipt, detail } of detailCases) {
    reject({ adjudicationDetail: detail });
    for (const adjudication of [
      receipt === detailMultiReceipt ? detailUnappliedReceipt : detailMultiReceipt,
      { ...detailMultiReceipt, multiKey: false, logical: true },
      ...["blocked", "baseline", "check"].map((restoration) => ({ ...detailUnappliedReceipt, restoration })),
    ])
      reject({ adjudication, adjudicationDetail: detail });
    const invalid = (adjudicationDetail: unknown) => reject({ adjudication: receipt, adjudicationDetail });
    for (const value of [undefined, null, [], {}, canary, 1, false]) invalid(value);
    for (const key of ["title", "citation", "key", "hash", canary]) invalid({ ...detail, [key]: true });
    invalid({ ...detail, title: canary, key: canary, hash: "a".repeat(64) });
    invalid(Object.fromEntries(Object.keys(detail).map((field) => [field, false])));
    for (const field of Object.keys(detail)) {
      const incomplete: Record<string, unknown> = { ...detail };
      delete incomplete[field];
      invalid(incomplete);
      for (const value of [1, "true", canary, null, undefined]) invalid({ ...detail, [field]: value });
    }
  }
});

test("#461 receipt: preserves optional adjudication receipts across projection, parsing and failure outputs", async () => {
  expect(REVIEW_EVALUATION_DIAGNOSTIC_MAX_BYTES).toBe(32_768);
  const legacy = projectionRecord(diagnosticFailureSnapshot());
  const flagsOff = {
    overflow: false,
    exact: false,
    logical: false,
    multiKey: false,
    sameTitle: false,
    missing: 0,
  } as const;
  const receipts = [
    { ...flagsOff, overflow: true, restoration: null },
    { ...flagsOff, exact: true, restoration: null },
    { ...flagsOff, logical: true, restoration: null },
    { ...flagsOff, multiKey: true, restoration: null },
    { ...flagsOff, sameTitle: true, restoration: null },
    { ...flagsOff, missing: 512, restoration: null },
    { ...flagsOff, restoration: "blocked" },
    { ...flagsOff, restoration: "unapplied" },
    { ...flagsOff, restoration: "check" },
    { ...flagsOff, restoration: "baseline" },
  ] as const;

  const legacyProjected = projectReviewExecutionDiagnostics(legacy);
  expect(Object.hasOwn(projectionRecord(legacyProjected), "adjudication")).toBe(false);
  expect(Object.hasOwn(projectionRecord(parseEvaluationDiagnostics(legacyProjected)), "adjudication")).toBe(false);
  for (const receipt of receipts) {
    const projected = projectReviewExecutionDiagnostics({ ...legacy, adjudication: receipt });
    expect(projectionRecord(projected).adjudication).toEqual(receipt);
    const parsed = parseEvaluationDiagnostics(projected);
    expect(projectionRecord(parsed).adjudication).toEqual(receipt);
    expect(Buffer.byteLength(JSON.stringify(parsed), "utf8")).toBeLessThanOrEqual(
      REVIEW_EVALUATION_DIAGNOSTIC_MAX_BYTES,
    );
  }

  const receipt = { ...flagsOff, restoration: "unapplied" } as const;
  const modules = diagnosticSessionModules({
    snapshot: { ...legacy, adjudication: receipt },
    outcome: "failed",
    failureKind: "review_adjudication_error",
  });
  let workerResponse: EvaluationReviewWorkerResponse | undefined;
  const transport: EvaluationWorkerTransport = async (request) => {
    if (request.action === "preflight") return readyPreflight(request.policy.policySha);
    workerResponse = (await executeEvaluationWorkerRequest(
      request,
      workerDependencies(modules),
    )) as EvaluationReviewWorkerResponse;
    return workerResponse;
  };
  const result = await runReviewEvaluationPilot(diagnosticPilotOptions(transport));

  expect(result.record.status).toBe("failed");
  expect(result.record.errorCode).toBe("session_failed");
  expect(result.record.failureKind).toBe("review_adjudication_error");
  expect(result.run.status).toBe("failed");
  for (const output of [workerResponse, result.run, result.record]) {
    const diagnostics = projectionRecord(diagnosticsOf(output));
    assertBoundedFailureDiagnostics(diagnostics);
    expect(diagnostics.adjudication).toEqual(receipt);
    expect(Buffer.byteLength(JSON.stringify(diagnostics), "utf8")).toBeLessThanOrEqual(
      REVIEW_EVALUATION_DIAGNOSTIC_MAX_BYTES,
    );
  }
});

test("#35df evaluation classifies only an exact unapplied restoration receipt when the session kind is unknown", async () => {
  const legacy = projectionRecord(diagnosticFailureSnapshot());
  const flagsOff = {
    overflow: false,
    exact: false,
    logical: false,
    multiKey: false,
    sameTitle: false,
    missing: 0,
  } as const;
  const unapplied = { ...flagsOff, restoration: "unapplied" } as const;
  const unmatchedDetail = {
    site: false,
    axes: false,
    disposition: false,
    blocked: false,
    ambiguous: false,
    unmatched: true,
  } as const;
  const cases = [
    {
      name: "unapplied",
      failureKind: "unknown",
      adjudication: unapplied,
      detail: unmatchedDetail,
      expected: "review_adjudication_error",
    },
    {
      name: "baseline",
      failureKind: "unknown",
      adjudication: { ...flagsOff, restoration: "baseline" },
      expected: "unknown",
    },
    {
      name: "blocked",
      failureKind: "unknown",
      adjudication: { ...flagsOff, restoration: "blocked" },
      expected: "unknown",
    },
    { name: "check", failureKind: "unknown", adjudication: { ...flagsOff, restoration: "check" }, expected: "unknown" },
    { name: "none", failureKind: "unknown", adjudication: { ...flagsOff, restoration: null }, expected: "unknown" },
    {
      name: "known kind not overridden",
      failureKind: "review_critic_evidence_error",
      adjudication: unapplied,
      expected: "review_critic_evidence_error",
    },
  ] as const;
  for (const entry of cases) {
    const snapshot = {
      ...legacy,
      adjudication: entry.adjudication,
      ...("detail" in entry ? { adjudicationDetail: entry.detail } : {}),
    };
    const modules = diagnosticSessionModules({
      snapshot,
      outcome: "failed",
      failureKind: entry.failureKind,
    });
    let workerResponse: EvaluationReviewWorkerResponse | undefined;
    const transport: EvaluationWorkerTransport = async (request) => {
      if (request.action === "preflight") return readyPreflight(request.policy.policySha);
      workerResponse = (await executeEvaluationWorkerRequest(
        request,
        workerDependencies(modules),
      )) as EvaluationReviewWorkerResponse;
      return workerResponse;
    };
    const result = await runReviewEvaluationPilot(diagnosticPilotOptions(transport));

    expect(workerResponse, entry.name).toBeDefined();
    expect(workerResponse!.status, entry.name).toBe("failed");
    expect(workerResponse!.errorCode, entry.name).toBe("session_failed");
    expect(workerResponse!.failureKind, entry.name).toBe(entry.expected);
    expect(result.run.status, entry.name).toBe("failed");
    expect(result.run.errorCode, entry.name).toBe("session_failed");
    expect(result.run.failureKind, entry.name).toBe(entry.expected);
    expect(result.record.status, entry.name).toBe("failed");
    expect(result.record.errorCode, entry.name).toBe("session_failed");
    expect(result.record.failureKind, entry.name).toBe(entry.expected);
    for (const output of [workerResponse, result.run, result.record]) {
      const diagnostics = projectionRecord(diagnosticsOf(output));
      assertBoundedFailureDiagnostics(diagnostics);
      expect(diagnostics.adjudication, entry.name).toEqual(entry.adjudication);
      if ("detail" in entry) expect(diagnostics.adjudicationDetail, entry.name).toEqual(entry.detail);
    }
  }
});

test("#461 receipt: rejects malformed adjudication receipts at projection and parse boundaries", () => {
  const legacy = projectionRecord(diagnosticFailureSnapshot());
  const flagsOff = {
    overflow: false,
    exact: false,
    logical: false,
    multiKey: false,
    sameTitle: false,
    missing: 0,
  } as const;
  const missingReceipt = { ...flagsOff, missing: 1, restoration: null } as const;
  const valid = { ...flagsOff, restoration: "baseline" } as const;
  const projected = projectReviewExecutionDiagnostics({ ...legacy, adjudication: missingReceipt });
  expect(projectionRecord(projected).adjudication).toEqual(missingReceipt);
  const canary = "raw-adjudication-secret-461";
  const mutations: readonly { readonly name: string; readonly adjudication: unknown }[] = [
    { name: "unknown restoration", adjudication: { ...flagsOff, restoration: canary } },
    { name: "arbitrary key", adjudication: { ...valid, rawAdjudicationField: canary } },
    { name: "missing over limit", adjudication: { ...flagsOff, missing: 513, restoration: null } },
    { name: "negative missing", adjudication: { ...flagsOff, missing: -1, restoration: null } },
    { name: "boolean typo string", adjudication: { ...missingReceipt, overflow: "true" } },
    { name: "boolean typo number", adjudication: { ...missingReceipt, exact: 1 } },
    { name: "free-form field", adjudication: canary },
  ];
  for (const mutation of mutations) {
    const rejected = projectReviewExecutionDiagnostics({ ...legacy, adjudication: mutation.adjudication });
    expect(projectionRecord(rejected), mutation.name).toEqual({ ...unknownEvaluationDiagnostics() });
    expect(JSON.stringify(rejected), mutation.name).not.toContain(canary);
    const forged = { ...projectionRecord(projected), adjudication: mutation.adjudication };
    expect(() => parseEvaluationDiagnostics(forged), mutation.name).toThrow();
  }
});

test("preserves optional review preview diagnostics across projection and parsing", () => {
  const legacy = { ...projectionRecord(diagnosticFailureSnapshot()) };
  delete legacy.preview;
  const legacyProjected = projectReviewExecutionDiagnostics(legacy);
  expect(Object.hasOwn(projectionRecord(legacyProjected), "preview")).toBe(false);
  const parsedLegacy = parseEvaluationDiagnostics(legacyProjected);
  expect(Object.hasOwn(projectionRecord(parsedLegacy), "preview")).toBe(false);
  for (const preview of [
    { attempted: false, rejected: false, conflictReturned: false },
    { attempted: true, rejected: false, conflictReturned: false },
    { attempted: true, rejected: true, conflictReturned: false },
    { attempted: true, rejected: false, conflictReturned: true },
  ]) {
    const projected = projectReviewExecutionDiagnostics({ ...legacy, preview });
    expect(projectionRecord(projected).preview).toEqual(preview);
    const parsed = parseEvaluationDiagnostics(projected);
    expect(projectionRecord(parsed).preview).toEqual(preview);
    expect(Buffer.byteLength(JSON.stringify(parsed), "utf8")).toBeLessThanOrEqual(
      REVIEW_EVALUATION_DIAGNOSTIC_MAX_BYTES,
    );
  }
});

test("rejects malformed review preview diagnostics at projection and parse boundaries", () => {
  const legacy = { ...projectionRecord(diagnosticFailureSnapshot()) };
  delete legacy.preview;
  const valid = { attempted: true, rejected: false, conflictReturned: true } as const;
  const projected = projectReviewExecutionDiagnostics({ ...legacy, preview: valid });
  expect(projectionRecord(projected).preview).toEqual(valid);
  const canary = "raw-preview-secret-492";
  const mutations: readonly { readonly name: string; readonly preview: unknown }[] = [
    { name: "undefined", preview: undefined },
    { name: "null", preview: null },
    { name: "array", preview: [] },
    { name: "empty object", preview: {} },
    { name: "free-form field", preview: canary },
    { name: "extra key", preview: { ...valid, detail: canary } },
    { name: "missing attempted", preview: { rejected: false, conflictReturned: false } },
    { name: "missing rejected", preview: { attempted: true, conflictReturned: false } },
    { name: "missing conflictReturned", preview: { attempted: true, rejected: false } },
    { name: "non-boolean attempted", preview: { ...valid, attempted: 1 } },
    { name: "non-boolean rejected", preview: { ...valid, rejected: "false" } },
    { name: "non-boolean conflictReturned", preview: { ...valid, conflictReturned: null } },
    { name: "rejected without attempt", preview: { attempted: false, rejected: true, conflictReturned: false } },
    { name: "conflict without attempt", preview: { attempted: false, rejected: false, conflictReturned: true } },
    { name: "both without attempt", preview: { attempted: false, rejected: true, conflictReturned: true } },
  ];
  for (const mutation of mutations) {
    const rejected = projectReviewExecutionDiagnostics({ ...legacy, preview: mutation.preview });
    expect(projectionRecord(rejected), mutation.name).toEqual({ ...unknownEvaluationDiagnostics() });
    expect(JSON.stringify(rejected), mutation.name).not.toContain(canary);
    const forged = { ...projectionRecord(projected), preview: mutation.preview };
    expect(() => parseEvaluationDiagnostics(forged), mutation.name).toThrow();
  }
});

const EQUIVALENCE_COUNTER_KEYS = [
  "originUnique",
  "originAmbiguous",
  "premergeMultiKey",
  "premergeSameTitle",
  "premergeSyntheticUnion",
  "requested",
  "confirmed",
  "rejected",
  "integrated",
  "fallback",
  "cutoff",
  "unintegrated",
  "confirmationNotRequired",
  "confirmationMissing",
] as const;
type EquivalenceCounterKey = (typeof EQUIVALENCE_COUNTER_KEYS)[number];

/** Proposed fixed counters for the optional `equivalence` diagnostics field. */
function equivalenceDiagnosticCounts(overrides: Partial<Record<EquivalenceCounterKey, number>> = {}) {
  return {
    ...Object.fromEntries(EQUIVALENCE_COUNTER_KEYS.map((key) => [key, 0])),
    ...overrides,
  } as Record<EquivalenceCounterKey, number>;
}

function equivalenceDiagnosticSnapshot(counts: Record<string, number>): Record<string, unknown> {
  const snapshot = JSON.parse(JSON.stringify(diagnosticFailureSnapshot())) as Record<string, unknown>;
  snapshot.equivalence = counts;
  return snapshot;
}

test("preserves optional equivalence counters across private checkpoints and evaluation projection", () => {
  const legacy = JSON.parse(JSON.stringify(diagnosticFailureSnapshot())) as Record<string, unknown>;
  expect(Object.hasOwn(legacy, "equivalence")).toBe(false);
  const legacyProjected = projectionRecord(projectReviewExecutionDiagnostics(legacy));
  expect(Object.hasOwn(legacyProjected, "equivalence")).toBe(false);
  expect(Object.hasOwn(projectionRecord(parseEvaluationDiagnostics(legacyProjected)), "equivalence")).toBe(false);

  const cases = [
    equivalenceDiagnosticCounts(),
    equivalenceDiagnosticCounts({ originUnique: 1, requested: 1 }),
    Object.fromEntries(EQUIVALENCE_COUNTER_KEYS.map((key, index) => [key, index])),
    equivalenceDiagnosticCounts({ confirmationMissing: Number.MAX_SAFE_INTEGER }),
  ];
  for (const counts of cases) {
    const projected = projectionRecord(projectReviewExecutionDiagnostics({ ...legacy, equivalence: counts }));
    expect(projected.equivalence).toEqual(counts);
    const parsed = projectionRecord(parseEvaluationDiagnostics(projected));
    expect(parsed.equivalence).toEqual(counts);
    expect(Buffer.byteLength(JSON.stringify(parsed), "utf8")).toBeLessThanOrEqual(
      REVIEW_EVALUATION_DIAGNOSTIC_MAX_BYTES,
    );
  }

  const workspace = privateDirectory(join(scratch, "diag-equivalence-private"));
  const checkpoint = createEvaluationDiagnosticCheckpoint(workspace);
  const counts = equivalenceDiagnosticCounts({ originUnique: 2, confirmed: 1, integrated: 1 });
  writeReviewExecutionDiagnostics(checkpoint.executionPath, equivalenceDiagnosticSnapshot(counts));
  const finalized = projectionRecord(checkpoint.finalize());
  expect(finalized.equivalence).toEqual(counts);
  expect(existsSync(checkpoint.executionPath)).toBe(false);
});

test("rejects malformed equivalence diagnostics at evaluation projection and parse boundaries", () => {
  const legacy = JSON.parse(JSON.stringify(diagnosticFailureSnapshot())) as Record<string, unknown>;
  const valid = equivalenceDiagnosticCounts({ originUnique: 1, requested: 1, confirmed: 1 });
  const projected = projectionRecord(projectReviewExecutionDiagnostics({ ...legacy, equivalence: valid }));
  expect(projected.equivalence).toEqual(valid);
  const canary = "raw-equivalence-secret-494";
  const mutations: { readonly name: string; readonly equivalence: unknown }[] = [
    { name: "undefined", equivalence: undefined },
    { name: "null", equivalence: null },
    { name: "array", equivalence: [] },
    { name: "empty object", equivalence: {} },
    { name: "free-form field", equivalence: canary },
    { name: "boolean", equivalence: true },
    { name: "number", equivalence: 1 },
    { name: "extra key", equivalence: { ...valid, detail: canary } },
    { name: "raw canary key", equivalence: { ...valid, [canary]: 1 } },
  ];
  for (const key of EQUIVALENCE_COUNTER_KEYS) {
    const missing = { ...valid } as Record<string, unknown>;
    delete missing[key];
    mutations.push({ name: `missing ${key}`, equivalence: missing });
    for (const value of [-1, 1.5, "1", null, canary, true, Number.MAX_SAFE_INTEGER + 1, Number.NaN])
      mutations.push({ name: `invalid ${key} ${String(value)}`, equivalence: { ...valid, [key]: value } });
  }
  for (const mutation of mutations) {
    const rejected = projectReviewExecutionDiagnostics({ ...legacy, equivalence: mutation.equivalence });
    expect(projectionRecord(rejected), mutation.name).toEqual({ ...unknownEvaluationDiagnostics() });
    expect(JSON.stringify(rejected), mutation.name).not.toContain(canary);
    const forged = { ...projectionRecord(projected), equivalence: mutation.equivalence };
    expect(() => parseEvaluationDiagnostics(forged), mutation.name).toThrow();
  }
});

test("projects the equivalence steering reason and keeps legacy v2 steering omissions compatible", () => {
  const snapshot = JSON.parse(JSON.stringify(diagnosticFailureSnapshot())) as Record<string, any>;
  const projected = projectionRecord(projectReviewExecutionDiagnostics(snapshot));
  const steering = projected.steering as { readonly turns: number; readonly byReason: Record<string, number> };
  expect(steering.turns).toBe(1);
  expect(steering.byReason.equivalence).toBe(0);

  for (const missing of [
    ["equivalence"],
    ["adjudication", "equivalence"],
    ["adjudication", "attribution", "equivalence"],
  ] as const) {
    const legacy = JSON.parse(JSON.stringify(snapshot)) as Record<string, any>;
    const legacyByReason = legacy.steering.byReason as Record<string, number>;
    for (const reason of missing) delete legacyByReason[reason];
    const projectedLegacy = projectionRecord(projectReviewExecutionDiagnostics(legacy));
    const legacySteering = projectedLegacy.steering as { readonly byReason: Record<string, number> };
    for (const reason of missing) expect(legacySteering.byReason[reason], reason).toBe(0);
    expect(legacySteering.byReason.evidence).toBe(0);
    expect(legacySteering.byReason.critic_launch).toBe(1);
  }

  const forged = JSON.parse(JSON.stringify(snapshot)) as Record<string, any>;
  delete forged.steering.byReason.evidence;
  const rejected = projectionRecord(projectReviewExecutionDiagnostics(forged));
  expect(rejected.stage).toBe("unknown");
  expect(rejected.steering).toBe("unknown");
});

test("preserves equivalence counters across bounded worker failure outputs without leaking raw diagnostics", async () => {
  const counts = equivalenceDiagnosticCounts({
    originUnique: 1,
    originAmbiguous: 1,
    requested: 1,
    rejected: 1,
    fallback: 1,
    confirmationNotRequired: 1,
    confirmationMissing: 1,
  });
  const modules = diagnosticSessionModules({
    snapshot: equivalenceDiagnosticSnapshot(counts),
    outcome: "failed",
    failureKind: "review_adjudication_error",
  });
  let workerResponse: EvaluationReviewWorkerResponse | undefined;
  const transport: EvaluationWorkerTransport = async (request) => {
    if (request.action === "preflight") return readyPreflight(request.policy.policySha);
    workerResponse = (await executeEvaluationWorkerRequest(
      request,
      workerDependencies(modules),
    )) as EvaluationReviewWorkerResponse;
    return workerResponse;
  };
  const result = await runReviewEvaluationPilot(diagnosticPilotOptions(transport));

  expect(workerResponse).toBeDefined();
  expect(result.record.status).toBe("failed");
  expect(result.record.failureKind).toBe("review_adjudication_error");
  for (const output of [workerResponse, result.run, result.record]) {
    const diagnostics = projectionRecord(diagnosticsOf(output));
    assertBoundedFailureDiagnostics(diagnostics);
    expect(diagnostics.equivalence).toEqual(counts);
    const equivalence = projectionRecord(diagnostics.equivalence);
    expect(Object.keys(equivalence).sort()).toEqual([...EQUIVALENCE_COUNTER_KEYS].sort());
    walkDiagnosticValue(equivalence, "diagnostics.equivalence");
    expect(Buffer.byteLength(JSON.stringify(diagnostics), "utf8")).toBeLessThanOrEqual(
      REVIEW_EVALUATION_DIAGNOSTIC_MAX_BYTES,
    );
  }
  for (const canary of DIAGNOSTIC_RAW_CANARIES) expect(JSON.stringify(result)).not.toContain(canary);
});

test("#461: preserves bounded completed diagnostics and removes the temporary checkpoint", async () => {
  const executionPaths: string[] = [];
  let clock = 1_000_000;
  const modules = diagnosticSessionModules({
    snapshot: diagnosticCompletedSnapshot(),
    outcome: "completed",
    advanceClock: () => {
      clock += 500;
    },
    onExecutionPath: (path) => executionPaths.push(path),
  });
  let workerResponse: EvaluationReviewWorkerResponse | undefined;
  const transport: EvaluationWorkerTransport = async (request) => {
    if (request.action === "preflight") return readyPreflight(request.policy.policySha);
    const response = await executeEvaluationWorkerRequest(request, workerDependencies(modules, { now: () => clock }));
    workerResponse = response as EvaluationReviewWorkerResponse;
    return response;
  };
  const result = await runReviewEvaluationPilot(diagnosticPilotOptions(transport));

  expect(workerResponse).toBeDefined();
  expect(workerResponse!.status).toBe("completed");
  assertBoundedCompletedDiagnostics(diagnosticsOf(workerResponse));
  expect(result.record.status).toBe("completed");
  expect(result.record.result).toEqual(result.run.analysis);
  assertBoundedCompletedDiagnostics(diagnosticsOf(result.run));
  assertBoundedCompletedDiagnostics(diagnosticsOf(result.record));
  expect(executionPaths).toHaveLength(1);
  expect(existsSync(executionPaths[0]!)).toBe(false);
  expect(existsSync(`${executionPaths[0]!}.tmp`)).toBe(false);
  for (const canary of DIAGNOSTIC_RAW_CANARIES) expect(JSON.stringify(result)).not.toContain(canary);
});

test("#461: blocks unknown checkpoint values and exposes explicit unknown diagnostics", async () => {
  const executionPaths: string[] = [];
  const rawCheckpoint = {
    schema: "parang.review-execution-diagnostics.v2",
    stage: "raw-checkpoint-stage-secret",
    outcome: "raw-checkpoint-outcome-secret",
    rawError: "raw-checkpoint-free-text-secret",
  };
  const modules = policyModules({
    runGjcReviewSession: async (input) => {
      const diagnostics = (input as unknown as { readonly diagnostics?: { readonly executionPath?: unknown } })
        .diagnostics;
      if (typeof diagnostics?.executionPath === "string") {
        executionPaths.push(diagnostics.executionPath);
        writeReviewExecutionDiagnostics(diagnostics.executionPath, rawCheckpoint);
      }
      const error = new Error("raw-checkpoint-session-error-secret");
      error.name = "GjcReviewSessionExitError";
      (error as Error & { failureKind?: unknown }).failureKind = "review_adjudication_error";
      throw error;
    },
  });
  let workerResponse: EvaluationReviewWorkerResponse | undefined;
  const transport: EvaluationWorkerTransport = async (request) => {
    if (request.action === "preflight") return readyPreflight(request.policy.policySha);
    workerResponse = (await executeEvaluationWorkerRequest(
      request,
      workerDependencies(modules),
    )) as EvaluationReviewWorkerResponse;
    return workerResponse;
  };
  const result = await runReviewEvaluationPilot(diagnosticPilotOptions(transport));

  expect(workerResponse).toBeDefined();
  expect(workerResponse!.status).toBe("failed");
  expect(workerResponse!.errorCode).toBe("session_failed");
  expect(workerResponse!.failureKind).toBe("review_adjudication_error");
  const bounded = projectionRecord(diagnosticsOf(workerResponse));
  expect(bounded.stage).toBe("unknown");
  expect(bounded.outcome).toBe("unknown");
  expect(bounded.elapsedMs).toBe("unknown");
  expect(bounded.abortRequested).toBe("unknown");
  expect(bounded.terminalAssistantAccepted).toBe("unknown");
  walkDiagnosticValue(bounded, "diagnostics");
  expect(result.record.status).toBe("failed");
  expect(result.record.failureKind).toBe("review_adjudication_error");
  const serialized = JSON.stringify(result);
  for (const canary of DIAGNOSTIC_RAW_CANARIES) expect(serialized).not.toContain(canary);
  expect(executionPaths).toHaveLength(1);
  expect(existsSync(executionPaths[0]!)).toBe(false);
});

test("#461: rejects unknown or free-form diagnostic values instead of preserving them", async () => {
  let clock = 100;
  const modules = diagnosticSessionModules({
    snapshot: diagnosticFailureSnapshot(),
    outcome: "failed",
    failureKind: "review_adjudication_error",
    advanceClock: () => {
      clock += 10;
    },
  });
  const request = reviewWorkerRequest(fixtureRegression, regressionRepositoryId, {
    policySha: "policy-test",
  });
  const validResponse = (await executeEvaluationWorkerRequest(
    request,
    workerDependencies(modules, { now: () => clock }),
  )) as EvaluationReviewWorkerResponse;
  expect(diagnosticsOf(validResponse)).toBeDefined();
  const base = JSON.parse(JSON.stringify(validResponse)) as Record<string, unknown>;
  const mutations: readonly {
    readonly name: string;
    readonly canary: string;
    readonly mutate: (diagnostics: Record<string, unknown>) => void;
  }[] = [
    {
      name: "stage",
      canary: "raw-free-stage-secret",
      mutate: (diagnostics) => {
        diagnostics.stage = "raw-free-stage-secret";
      },
    },
    {
      name: "outcome",
      canary: "raw-free-outcome-secret",
      mutate: (diagnostics) => {
        diagnostics.outcome = "raw-free-outcome-secret";
      },
    },
    {
      name: "critic rejection",
      canary: "raw-critic-rejection-secret-461",
      mutate: (diagnostics) => {
        diagnostics.criticRejection = "raw-critic-rejection-secret-461";
      },
    },
    {
      name: "free-form field",
      canary: "raw-free-field-secret",
      mutate: (diagnostics) => {
        diagnostics.rawError = "raw-free-field-secret";
      },
    },
    {
      name: "non-numeric counter",
      canary: "raw-free-number-secret",
      mutate: (diagnostics) => {
        diagnostics.observedEvents = "raw-free-number-secret";
      },
    },
    {
      name: "negative number",
      canary: "",
      mutate: (diagnostics) => {
        diagnostics.elapsedMs = -1;
      },
    },
    {
      name: "role event sum",
      canary: "",
      mutate: (diagnostics) => {
        const coordinator = (diagnostics.aggregates as Record<string, unknown>[])[0]!;
        coordinator.events = (coordinator.events as unknown[]).map(() => 0);
      },
    },
    {
      name: "child lifecycle mismatch",
      canary: "",
      mutate: (diagnostics) => {
        const critic = (diagnostics.aggregates as Record<string, unknown>[])[1]!;
        (critic.lifecycle as Record<string, number>).started = 0;
      },
    },
    {
      name: "duplicate active child",
      canary: "",
      mutate: (diagnostics) => {
        const child = diagnostics.childLifecycle as { readonly runs: Record<string, unknown>[] };
        child.runs.push({ ...child.runs[0]! });
      },
    },
    {
      name: "accepted outcome contradiction",
      canary: "",
      mutate: (diagnostics) => {
        diagnostics.terminalAssistantAccepted = true;
      },
    },
  ];
  for (const mutation of mutations) {
    const forged = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
    mutation.mutate(forged.diagnostics as Record<string, unknown>);
    const transport: EvaluationWorkerTransport = async (workerRequest) => {
      if (workerRequest.action === "preflight") return readyPreflight(workerRequest.policy.policySha);
      return forged as unknown as EvaluationReviewWorkerResponse;
    };
    const result = await runReviewEvaluationPilot(diagnosticPilotOptions(transport));
    expect(result.record.status, mutation.name).toBe("failed");
    expect(result.record.errorCode, mutation.name).toBe("worker_output_invalid");
    expect(result.run.status, mutation.name).toBe("failed");
    expect(result.run.errorCode, mutation.name).toBe("worker_output_invalid");
    if (mutation.canary.length > 0) expect(JSON.stringify(result), mutation.name).not.toContain(mutation.canary);
  }
});

test("#461: default transport preserves bounded diagnostics when worker stderr is non-empty", async () => {
  const workerUrl = new URL("../scripts/review-eval/worker.ts", import.meta.url).href;
  const diagnosticsUrl = new URL("../src/runtime/gjc-review-diagnostics.ts", import.meta.url).href;
  const storeUrl = new URL("../src/runtime/review-diagnostic-store.ts", import.meta.url).href;
  const steeringUrl = new URL("../src/runtime/gjc-review-steering.ts", import.meta.url).href;
  const scriptDirectory = privateDirectory(join(scratch, "default-transport-worker"));
  const scriptPath = join(scriptDirectory, "worker-stub.ts");
  const rawStderr = "worker-stderr-raw-secret-461";
  const script = `
import { executeEvaluationWorkerRequest } from ${JSON.stringify(workerUrl)};
import { ReviewDiagnosticsObserver } from ${JSON.stringify(diagnosticsUrl)};
import { writeReviewExecutionDiagnostics } from ${JSON.stringify(storeUrl)};
import { emptySteeringSummary } from ${JSON.stringify(steeringUrl)};

const request = JSON.parse(await Bun.stdin.text());
const modules = {
  runGjcReviewSession: async (input) => {
    const diagnostics = input.diagnostics;
    if (diagnostics && typeof diagnostics.executionPath === "string") {
      let clock = 0;
      const observer = new ReviewDiagnosticsObserver(() => {}, () => clock);
      observer.stage("tool");
      clock = 1_423_000;
      observer.observeSession({ type: "tool_execution_start", toolName: "read" });
      observer.observeLifecycle({
        agent: "critic",
        id: "critic-raw-id-secret-461",
        status: "started",
      });
      observer.setCriticWatchdog({ stall: 1, runtime: 0 });
      const steering = emptySteeringSummary();
      steering.turns = 1;
      steering.byReason.critic_launch = 1;
      steering.unresolved = "critic_launch";
      observer.setSteering(steering);
      writeReviewExecutionDiagnostics(diagnostics.executionPath, observer.snapshot());
    }
    const error = new Error(${JSON.stringify(`Review session failed: ${DIAGNOSTIC_RAW_CANARIES.slice(0, 6).join(" ")}`)});
    error.name = "GjcReviewSessionExitError";
    error.failureKind = "review_adjudication_error";
    throw error;
  },
  parseNativeReviewAnalysis: () => ({ schemaVersion: 1, verdict: "APPROVED", findings: [] }),
  validateNativeReviewEvidence: async (analysis) => analysis,
  renderNativeReview: () => "rendered review",
  validateConfiguredGjcPreset: async () => "eval-review",
  acquireReviewAuthBroker: async () => { throw new Error("unused"); },
};
const response = await executeEvaluationWorkerRequest(request, {
  loadModules: async () => modules,
  validatePaths: async () => {},
  verifyFixture: async () => {},
  validateProfile: async () => "eval-review",
  probeCredential: async () => true,
  readEvidence: () => ({ readRange: async () => "range", readFile: async () => "file" }),
});
process.stderr.write(${JSON.stringify(rawStderr)});
process.stdout.write(JSON.stringify(response));
`;
  writeFileSync(scriptPath, script, { mode: 0o600 });

  const result = await runReviewEvaluationPilot({
    evaluationRoot,
    agentDir,
    preset: "eval-review",
    policy: { policySha: "policy-test", checkout: baselineCheckout },
    fixture: { fixture: fixtureRegression, repositoryId: regressionRepositoryId },
    limits: { runTimeoutMs: 30_000 },
    workerPath: scriptPath,
  });

  expect(result.record.status).toBe("failed");
  expect(result.record.errorCode).toBe("session_failed");
  expect(result.record.failureKind).toBe("review_adjudication_error");
  expect(result.run.status).toBe("failed");
  assertBoundedFailureDiagnostics(diagnosticsOf(result.run));
  const serialized = JSON.stringify(result);
  expect(serialized).not.toContain(rawStderr);
  for (const canary of DIAGNOSTIC_RAW_CANARIES) expect(serialized).not.toContain(canary);
}, 60_000);

test("#461: keeps completed and failed legacy policy results compatible", async () => {
  for (const outcome of ["completed", "failed"] as const) {
    const modules = policyModules({
      runGjcReviewSession:
        outcome === "completed"
          ? async () => ({ stdout: "{}", stderr: "" })
          : async () => {
              const error = new Error("legacy session failed") as Error & { failureKind?: unknown };
              error.name = "GjcReviewSessionExitError";
              error.failureKind = "attribution_gate_error";
              throw error;
            },
    });
    let workerResponse: EvaluationReviewWorkerResponse | undefined;
    const transport: EvaluationWorkerTransport = async (request) => {
      if (request.action === "preflight") return readyPreflight(request.policy.policySha);
      workerResponse = (await executeEvaluationWorkerRequest(
        request,
        workerDependencies(modules),
      )) as EvaluationReviewWorkerResponse;
      return workerResponse;
    };
    const result = await runReviewEvaluationPilot(diagnosticPilotOptions(transport));
    expect(workerResponse, outcome).toBeDefined();
    expect(workerResponse!.status, outcome).toBe(outcome);
    expect(result.record.status, outcome).toBe(outcome);
    expect(result.run.status, outcome).toBe(outcome);
    if (outcome === "completed") {
      expect(result.record.result, outcome).toEqual(result.run.analysis);
      expect(result.run.renderedReview, outcome).toBe("rendered review");
    } else {
      expect(result.record.errorCode, outcome).toBe("session_failed");
      expect(result.record.failureKind, outcome).toBe("attribution_gate_error");
      expect(result.record.result, outcome).toBeNull();
      expect(result.run.analysis, outcome).toBeNull();
    }
    assertLegacyDiagnostics(diagnosticsOf(workerResponse));
    assertLegacyDiagnostics(diagnosticsOf(result.run));
    assertLegacyDiagnostics(diagnosticsOf(result.record));
  }
});

function legacyV2DiagnosticSnapshot(snapshot: unknown): unknown {
  const clone = JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
  const steering = clone.steering as Record<string, unknown> | undefined;
  const byReason = steering?.byReason as Record<string, unknown> | undefined;
  if (byReason === undefined) throw new Error("Expected steering byReason in snapshot");
  delete byReason.adjudication;
  delete byReason.attribution;
  return clone;
}

function legacyV1DiagnosticSnapshot(snapshot: unknown): unknown {
  const source = JSON.parse(JSON.stringify(snapshot)) as Record<string, unknown>;
  return {
    schema: "parang.review-execution-diagnostics.v1",
    sessionId: source.sessionId,
    outcome: source.outcome,
    stage: source.stage,
    elapsedMs: source.elapsedMs,
    abortRequested: source.abortRequested,
    terminalAssistantAccepted: source.terminalAssistantAccepted,
    observedEvents: source.observedEvents,
    omittedEvents: 0,
    eventLimit: 100_000,
    eventNames: source.eventNames,
    stageNames: source.stageNames,
    aggregates: source.aggregates,
  };
}

test("#461: preserves legacy v1 and v2 baseline execution diagnostics", async () => {
  const cases = [
    {
      name: "v2-failed",
      v2: true,
      outcome: "failed" as const,
      snapshot: legacyV2DiagnosticSnapshot(diagnosticFailureSnapshot()),
    },
    {
      name: "v2-completed",
      v2: true,
      outcome: "completed" as const,
      snapshot: legacyV2DiagnosticSnapshot(diagnosticCompletedSnapshot()),
    },
    {
      name: "v1-failed",
      v2: false,
      outcome: "failed" as const,
      snapshot: legacyV1DiagnosticSnapshot(diagnosticFailureSnapshot()),
    },
    {
      name: "v1-completed",
      v2: false,
      outcome: "completed" as const,
      snapshot: legacyV1DiagnosticSnapshot(diagnosticCompletedSnapshot()),
    },
  ];
  for (const entry of cases) {
    const modules = diagnosticSessionModules({
      snapshot: entry.snapshot,
      outcome: entry.outcome,
      failureKind: "review_adjudication_error",
    });
    const transport: EvaluationWorkerTransport = async (request) => {
      if (request.action === "preflight") return readyPreflight(request.policy.policySha);
      return executeEvaluationWorkerRequest(request, workerDependencies(modules));
    };
    const result = await runReviewEvaluationPilot(diagnosticPilotOptions(transport));
    const record = projectionRecord(diagnosticsOf(result.run));
    const completed = entry.outcome === "completed";
    expect(record.stage, entry.name).toBe(completed ? "terminal" : "tool");
    expect(record.outcome, entry.name).toBe(completed ? "completed" : "running");
    expect(record.terminalAssistantAccepted, entry.name).toBe(completed);
    expect(record.observedEvents, entry.name).toBe(completed ? 1 : 2);
    if (entry.v2) {
      expect(record.steering, entry.name).toMatchObject({ turns: 1 });
      const steering = record.steering as { readonly byReason: Record<string, unknown> };
      expect(steering.byReason.adjudication, entry.name).toBe(0);
      expect(steering.byReason.attribution, entry.name).toBe(0);
    } else {
      expect(record.steering, entry.name).toBe("unknown");
      expect(record.criticWatchdog, entry.name).toBe("unknown");
      expect(record.childLifecycle, entry.name).toBe("unknown");
    }
    expect(record.terminalAssistantAccepted, entry.name).toBe(completed);
    expect(JSON.stringify(result), entry.name).not.toContain("critic-raw-id-secret-461");
  }
});

test("#461: requires terminal handoff evidence matching successful normal stdout", async () => {
  const cases: readonly {
    readonly name: string;
    readonly retained?: string;
    readonly rejected?: readonly [string, number, number | null];
    readonly stdout?: string;
    readonly expectedStatus: "completed" | "failed";
    readonly expectedTerminal: boolean | "unknown";
  }[] = [
    {
      name: "matching retained ACK",
      retained: "{}",
      stdout: "{}",
      expectedStatus: "completed",
      expectedTerminal: true,
    },
    {
      name: "missing retained evidence",
      stdout: "{}",
      expectedStatus: "completed",
      expectedTerminal: "unknown",
    },
    {
      name: "retained payload differs from stdout",
      retained: "retained-mismatch-secret-461",
      stdout: "{}",
      expectedStatus: "completed",
      expectedTerminal: "unknown",
    },
    {
      name: "terminal rejection",
      rejected: ["byte_budget", 65_537, null],
      expectedStatus: "failed",
      expectedTerminal: "unknown",
    },
    {
      name: "retained ACK then failure before stdout",
      retained: "{}",
      expectedStatus: "failed",
      expectedTerminal: "unknown",
    },
  ];
  for (const entry of cases) {
    const modules = policyModules({
      runGjcReviewSession: async (input) => {
        const diagnostics = (
          input as unknown as {
            readonly diagnostics?: {
              readonly executionPath?: string;
              readonly retainTerminalAnalysis?: (text: string) => void;
              readonly rejectTerminalResult?: (
                reason: string,
                observedBytes: number,
                declaredBytes: number | null,
              ) => void;
            };
          }
        ).diagnostics;
        if (diagnostics?.executionPath === undefined) throw new Error("Worker did not supply a diagnostics checkpoint");
        if (entry.retained !== undefined) diagnostics.retainTerminalAnalysis?.(entry.retained);
        if (entry.rejected !== undefined)
          diagnostics.rejectTerminalResult?.(entry.rejected[0], entry.rejected[1], entry.rejected[2]);
        writeReviewExecutionDiagnostics(diagnostics.executionPath, diagnosticCompletedSnapshot());
        if (entry.stdout === undefined) {
          const error = new Error("terminal analysis was not written to stdout") as Error & {
            failureKind?: unknown;
          };
          error.name = "GjcReviewSessionExitError";
          throw error;
        }
        return { stdout: entry.stdout, stderr: "" };
      },
    });
    let workerResponse: EvaluationReviewWorkerResponse | undefined;
    const transport: EvaluationWorkerTransport = async (request) => {
      if (request.action === "preflight") return readyPreflight(request.policy.policySha);
      workerResponse = (await executeEvaluationWorkerRequest(
        request,
        workerDependencies(modules),
      )) as EvaluationReviewWorkerResponse;
      return workerResponse;
    };
    const result = await runReviewEvaluationPilot(diagnosticPilotOptions(transport));
    expect(workerResponse!.status, entry.name).toBe(entry.expectedStatus);
    const record = projectionRecord(diagnosticsOf(result.run));
    expect(record.terminalAssistantAccepted, entry.name).toBe(entry.expectedTerminal);
    if (entry.expectedTerminal === "unknown") expect(record.stage, entry.name).toBe("unknown");
    const serialized = JSON.stringify(result);
    expect(serialized, entry.name).not.toContain("retained-mismatch-secret-461");
    expect(serialized, entry.name).not.toContain("critic-raw-id-secret-461");
  }
});

test("#461: hardens checkpoint reads and cleanup against symlink substitution and oversized files", () => {
  const outside = privateDirectory(join(scratch, "diag-outside"));
  const victimText = JSON.stringify(diagnosticFailureSnapshot());
  const victimFile = join(outside, "victim.json");
  writeFileSync(victimFile, victimText, { mode: 0o600 });

  const fileWorkspace = privateDirectory(join(scratch, "diag-file-workspace"));
  const fileCheckpoint = createEvaluationDiagnosticCheckpoint(fileWorkspace);
  rmSync(fileCheckpoint.executionPath);
  symlinkSync(victimFile, fileCheckpoint.executionPath);
  expect(fileCheckpoint.finalize()).toEqual(unknownEvaluationDiagnostics());
  expect(readFileSync(victimFile, "utf8")).toBe(victimText);
  expect(existsSync(fileCheckpoint.executionPath)).toBe(false);
  expect(existsSync(dirname(fileCheckpoint.executionPath))).toBe(false);

  const victimDirectory = privateDirectory(join(outside, "victim-dir"));
  const victimExecution = join(victimDirectory, "execution.json");
  writeFileSync(victimExecution, victimText, { mode: 0o600 });
  const directoryWorkspace = privateDirectory(join(scratch, "diag-directory-workspace"));
  const directoryCheckpoint = createEvaluationDiagnosticCheckpoint(directoryWorkspace);
  const producerDirectory = dirname(directoryCheckpoint.executionPath);
  rmSync(producerDirectory, { recursive: true, force: true });
  symlinkSync(victimDirectory, producerDirectory);
  expect(() => directoryCheckpoint.finalize()).toThrow();
  expect(readFileSync(victimExecution, "utf8")).toBe(victimText);

  const oversizedWorkspace = privateDirectory(join(scratch, "diag-oversized-workspace"));
  const oversizedCheckpoint = createEvaluationDiagnosticCheckpoint(oversizedWorkspace);
  writeFileSync(oversizedCheckpoint.executionPath, "x".repeat(REVIEW_EVALUATION_DIAGNOSTIC_MAX_BYTES + 1_024));
  expect(oversizedCheckpoint.finalize()).toEqual(unknownEvaluationDiagnostics());
  expect(existsSync(oversizedCheckpoint.executionPath)).toBe(false);
});

test("#461: reclaims the per-run workspace when a worker is forcibly terminated", async () => {
  const workerUrl = new URL("../scripts/review-eval/worker.ts", import.meta.url).href;
  const markerDirectory = privateDirectory(join(scratch, "forced-termination-marker"));
  const markerPath = join(markerDirectory, "observed.json");
  const scriptDirectory = privateDirectory(join(scratch, "forced-termination-worker"));
  const scriptPath = join(scriptDirectory, "worker-hang.ts");
  const script = `
import { writeFileSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { executeEvaluationWorkerRequest } from ${JSON.stringify(workerUrl)};

const request = JSON.parse(await Bun.stdin.text());
const modules = {
  runGjcReviewSession: async (input) => {
    const diagnostics = input.diagnostics;
    if (!diagnostics || typeof diagnostics.executionPath !== "string") throw new Error("missing checkpoint");
    const checkout = realpathSync(input.cwd);
    writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify({
      checkout,
      workspace: dirname(checkout),
      executionPath: diagnostics.executionPath,
    }), { mode: 0o600 });
    process.on("SIGTERM", () => {});
    await new Promise(() => {});
    return { stdout: "{}", stderr: "" };
  },
  parseNativeReviewAnalysis: () => ({ schemaVersion: 1, verdict: "APPROVED", findings: [] }),
  validateNativeReviewEvidence: async (analysis) => analysis,
  renderNativeReview: () => "rendered review",
  validateConfiguredGjcPreset: async () => "eval-review",
  acquireReviewAuthBroker: async () => { throw new Error("unused"); },
};
const response = await executeEvaluationWorkerRequest(request, {
  loadModules: async () => modules,
  validatePaths: async () => {},
  verifyFixture: async () => {},
  validateProfile: async () => "eval-review",
  probeCredential: async () => true,
  readEvidence: () => ({ readRange: async () => "range", readFile: async () => "file" }),
});
process.stdout.write(JSON.stringify(response));
`;
  writeFileSync(scriptPath, script, { mode: 0o600 });

  const result = await runReviewEvaluationPilot({
    evaluationRoot,
    agentDir,
    preset: "eval-review",
    policy: { policySha: "policy-test", checkout: baselineCheckout },
    fixture: { fixture: fixtureRegression, repositoryId: regressionRepositoryId },
    limits: { runTimeoutMs: 4_000 },
    workerPath: scriptPath,
  });
  expect(result.record.status).toBe("timeout");
  const observed = JSON.parse(readFileSync(markerPath, "utf8")) as {
    readonly checkout: string;
    readonly workspace: string;
    readonly executionPath: string;
  };
  expect(observed.executionPath.startsWith(`${observed.workspace}/.review-diagnostics/`)).toBe(true);
  expect(existsSync(observed.checkout)).toBe(false);
  expect(existsSync(observed.workspace)).toBe(false);
  expect(existsSync(dirname(observed.executionPath))).toBe(false);
  expect(existsSync(join(observed.workspace, ".review-diagnostics"))).toBe(false);
}, 60_000);

test.skipIf(process.platform !== "linux")(
  "#461: actual sandbox accepts the worker fixture checkout and diagnostics producer",
  async () => {
    const observed: {
      checkout?: string;
      workspace?: string;
      workspaceMode?: number;
      diagnosticRoot?: string;
      executionPath?: string;
      producerExisted?: boolean;
      sandboxCheckout?: string;
      sandboxError?: unknown;
      accepted?: boolean;
    } = {};
    // Dedicated synthetic authority with no real credentials and no network use.
    const syntheticBroker = () =>
      Promise.resolve({
        url: "http://127.0.0.1:9",
        token: "synthetic-sandbox-broker-token-461",
        startupAuth: {
          broker: null,
          credentialStoreIdentity: "local:unused",
          credentialRankingMode: "balanced" as const,
          credentialPins: {},
          credentialPreferences: {},
        },
        release: async () => {},
      });
    const modules = policyModules({
      runGjcReviewSession: async (input) => {
        const diagnostics = input.diagnostics;
        if (diagnostics === undefined) throw new Error("Worker did not supply a diagnostics checkpoint");
        const checkout = realpathSync(input.cwd);
        const workspace = dirname(checkout);
        observed.checkout = checkout;
        observed.workspace = workspace;
        observed.workspaceMode = lstatSync(workspace).mode & 0o777;
        observed.executionPath = diagnostics.executionPath;
        observed.diagnosticRoot = dirname(dirname(diagnostics.executionPath));
        observed.producerExisted = existsSync(diagnostics.executionPath);
        const handoff = await startReviewTerminalHandoff(
          diagnostics.retainTerminalAnalysis,
          diagnostics.rejectTerminalResult,
          input.temporaryRoot,
        );
        try {
          try {
            const sandbox = await buildGjcReviewSandbox({
              cwd: input.cwd,
              agentDir: input.agentDir,
              ...(input.temporaryRoot === undefined ? {} : { temporaryRoot: input.temporaryRoot }),
              startOutsideCheckout: true,
              executionPath: diagnostics.executionPath,
              terminalSocket: handoff.path,
              acquireAuthBroker: syntheticBroker,
            });
            try {
              observed.sandboxCheckout = sandbox.checkout;
              observed.accepted = true;
            } finally {
              await sandbox.provider.cleanup();
            }
          } catch (error) {
            observed.sandboxError = error;
            throw error;
          }
        } finally {
          await handoff.close();
        }
        return { stdout: "{}", stderr: "" };
      },
    });
    let workerResponse: EvaluationReviewWorkerResponse | undefined;
    const transport: EvaluationWorkerTransport = async (request) => {
      if (request.action === "preflight") return readyPreflight(request.policy.policySha);
      workerResponse = (await executeEvaluationWorkerRequest(request, {
        loadModules: async () => modules,
        validateProfile: async () => "eval-review",
        probeCredential: async () => true,
        readEvidence: () => stubEvidenceReader(),
      })) as EvaluationReviewWorkerResponse;
      return workerResponse;
    };
    const result = await runReviewEvaluationPilot(diagnosticPilotOptions(transport));

    expect(observed.sandboxError).toBeUndefined();
    expect(observed.accepted).toBe(true);
    expect(observed.producerExisted).toBe(true);
    expect(observed.checkout).toBeDefined();
    expect(observed.workspace).toBeDefined();
    expect(observed.workspaceMode).toBe(0o700);
    expect(observed.diagnosticRoot).toBe(join(observed.workspace!, ".review-diagnostics"));
    expect(observed.executionPath).toBeDefined();
    expect(observed.sandboxCheckout).toBe(observed.checkout);
    expect(existsSync(observed.executionPath!)).toBe(false);
    expect(existsSync(observed.workspace!)).toBe(false);
    expect(workerResponse?.status).toBe("completed");
    expect(result.record.status).toBe("completed");
    expect(result.run.status).toBe("completed");
  },
  60_000,
);

test("#461: preserves the owned checkout and diagnostic checkpoint when a session is undrained", async () => {
  const observed: { checkout?: string; executionPath?: string } = {};
  const modules = policyModules({
    runGjcReviewSession: async (input) => {
      if (input.diagnostics === undefined) throw new Error("Worker did not supply a diagnostics checkpoint");
      observed.checkout = realpathSync(input.cwd);
      observed.executionPath = input.diagnostics.executionPath;
      const error = new Error("native command did not drain");
      error.name = "UndrainedCommandError";
      throw error;
    },
  });
  const transport: EvaluationWorkerTransport = async (request) => {
    if (request.action === "preflight") return readyPreflight(request.policy.policySha);
    return executeEvaluationWorkerRequest(request, workerDependencies(modules));
  };
  await runReviewEvaluationPilot(diagnosticPilotOptions(transport)).catch(() => undefined);

  expect(observed.checkout).toBeDefined();
  expect(observed.executionPath).toBeDefined();
  expect(existsSync(observed.checkout!)).toBe(true);
  expect(existsSync(dirname(observed.checkout!))).toBe(true);
  expect(existsSync(observed.executionPath!)).toBe(true);
  expect(existsSync(dirname(observed.executionPath!))).toBe(true);
}, 60_000);

test("#461: preserves the runner-owned checkout when a transport is undrained", async () => {
  let checkout: string | undefined;
  const transport: EvaluationWorkerTransport = async (request) => {
    if (request.action === "preflight") return readyPreflight(request.policy.policySha);
    checkout = request.modelInput.repositoryPath;
    const error = new Error("native command did not drain");
    error.name = "UndrainedCommandError";
    throw error;
  };
  await runReviewEvaluationPilot(diagnosticPilotOptions(transport)).catch(() => undefined);

  expect(checkout).toBeDefined();
  expect(existsSync(checkout!)).toBe(true);
  expect(existsSync(dirname(checkout!))).toBe(true);
  rmSync(dirname(checkout!), { recursive: true, force: true });
}, 60_000);

test("#461: protects a shared pinned policy checkout while parallel runs continue after cleanup fails", async () => {
  const root = privateDirectory(join(scratch, "parallel-policy-protection"));
  const policy = createFixtureRepository(regressionSpec, { root });
  const sharedCheckouts: string[] = [];
  let observedDuringParallel: boolean | undefined;
  let firstWorkspace: string | undefined;
  let releaseParallelCheck: (() => void) | undefined;
  const parallelCheck = new Promise<void>((resolve) => {
    releaseParallelCheck = resolve;
  });
  const transport: EvaluationWorkerTransport = async (request) => {
    if (request.action === "preflight") return readyPreflight(request.policy.policySha);
    if (request.policy.policySha === policy.headSha) {
      sharedCheckouts.push(request.policy.checkout);
      if (request.modelInput.fixtureId === fixtureRegression.fixtureId) {
        firstWorkspace = dirname(request.modelInput.repositoryPath);
        chmodSync(firstWorkspace, 0o755);
      } else {
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
        observedDuringParallel = existsSync(request.policy.checkout);
        releaseParallelCheck?.();
      }
    }
    return completedReview(request);
  };
  await runReviewEvaluationComparison({
    ...baseRunOptions(transport, {
      fixtures: [
        { fixture: fixtureRegression, repositoryId: regressionRepositoryId },
        { fixture: fixtureControl, repositoryId: controlRepositoryId },
      ],
      repeats: 1,
      limits: { runTimeoutMs: 5_000, maxConcurrency: 3 },
    }),
    baseline: { policySha: policy.headSha, checkout: policy.repoPath, expectedHeadSha: policy.headSha },
  }).catch(() => undefined);
  await parallelCheck;
  expect(firstWorkspace).toBeDefined();
  expect(existsSync(firstWorkspace!)).toBe(true);
  expect(sharedCheckouts).toHaveLength(2);
  expect(sharedCheckouts[0]).toBe(sharedCheckouts[1]);
  expect(observedDuringParallel).toBe(true);
  for (const checkout of sharedCheckouts) expect(existsSync(checkout)).toBe(false);
}, 60_000);

test("#461: rejects forged steering omissions and unmatched child lifecycle counts", () => {
  const base = diagnosticFailureSnapshot();
  const clone = (): Record<string, unknown> => JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
  const withByReason = (byReason: Record<string, number>): Record<string, unknown> => {
    const snapshot = clone();
    (snapshot.steering as { byReason: Record<string, unknown> }).byReason = byReason;
    return snapshot;
  };
  const missingEvidence = clone();
  delete (missingEvidence.steering as { byReason: Record<string, unknown> }).byReason.evidence;
  const forgedLifecycle = clone();
  const critic = (forgedLifecycle.aggregates as { role: string; lifecycle: Record<string, number> }[]).find(
    (aggregate) => aggregate.role === "critic",
  )!;
  critic.lifecycle.started = 100;
  (forgedLifecycle.childLifecycle as { unmatchedEvents: number }).unmatchedEvents = 1;
  const snapshots: readonly [string, Record<string, unknown>][] = [
    ["by-reason-only", withByReason({ critic_launch: 1 })],
    ["by-reason-missing", missingEvidence],
    ["unmatched-lifecycle", forgedLifecycle],
  ];
  for (const [name, snapshot] of snapshots) {
    const workspace = privateDirectory(join(scratch, `diag-forged-${name}`));
    const checkpoint = createEvaluationDiagnosticCheckpoint(workspace);
    writeReviewExecutionDiagnostics(checkpoint.executionPath, snapshot);
    expect(checkpoint.finalize(), name).toEqual(unknownEvaluationDiagnostics());
  }
});

test("#461: undrained precedence keeps the runner workspace when cancellation masks UndrainedCommandError", async () => {
  let checkoutPath: string | undefined;
  let workspacePath: string | undefined;
  const controller = new AbortController();
  const transport: EvaluationWorkerTransport = async (request) => {
    if (request.action === "preflight") return readyPreflight(request.policy.policySha);
    checkoutPath = request.modelInput.repositoryPath;
    workspacePath = dirname(checkoutPath);
    controller.abort();
    const error = new Error("native command did not drain");
    error.name = "UndrainedCommandError";
    throw error;
  };
  const result = await runReviewEvaluationPilot({
    ...diagnosticPilotOptions(transport),
    signal: controller.signal,
  });

  expect(checkoutPath).toBeDefined();
  expect(workspacePath).toBeDefined();
  expect(result.record.status).toBe("failed");
  expect(result.record.errorCode).toBe("command_undrained");
  expect(result.run.status).toBe("failed");
  expect(result.run.errorCode).toBe("command_undrained");
  expect(existsSync(workspacePath!)).toBe(true);
  expect(existsSync(checkoutPath!)).toBe(true);
});

test("#461: undrained precedence keeps the runner workspace when deadline masks UndrainedCommandError", async () => {
  const deadlineAt = 1_400;
  let clock = 1_000;
  let checkoutPath: string | undefined;
  let workspacePath: string | undefined;
  const transport: EvaluationWorkerTransport = async (request) => {
    if (request.action === "preflight") return readyPreflight(request.policy.policySha);
    checkoutPath = request.modelInput.repositoryPath;
    workspacePath = dirname(checkoutPath);
    clock = deadlineAt;
    const error = new Error("native command did not drain");
    error.name = "UndrainedCommandError";
    throw error;
  };
  const result = await runReviewEvaluationPilot({
    ...diagnosticPilotOptions(transport, { runTimeoutMs: 5_000, deadlineAt }),
    now: () => clock,
  });

  expect(checkoutPath).toBeDefined();
  expect(workspacePath).toBeDefined();
  expect(result.record.status).toBe("failed");
  expect(result.record.errorCode).toBe("command_undrained");
  expect(result.run.status).toBe("failed");
  expect(result.run.errorCode).toBe("command_undrained");
  expect(existsSync(workspacePath!)).toBe(true);
  expect(existsSync(checkoutPath!)).toBe(true);
});

test("#461: undrained precedence preserves worker diagnostics and workspace when cancellation masks UndrainedCommandError", async () => {
  let checkoutPath: string | undefined;
  let workspacePath: string | undefined;
  let executionPath: string | undefined;
  const controller = new AbortController();
  const modules = policyModules({
    runGjcReviewSession: async (input) => {
      if (input.diagnostics === undefined) throw new Error("Worker did not supply a diagnostics checkpoint");
      checkoutPath = realpathSync(input.cwd);
      workspacePath = dirname(checkoutPath);
      executionPath = input.diagnostics.executionPath;
      controller.abort();
      const error = new Error("native command did not drain");
      error.name = "UndrainedCommandError";
      throw error;
    },
  });
  const transport: EvaluationWorkerTransport = async (request) => {
    if (request.action === "preflight") return readyPreflight(request.policy.policySha);
    return executeEvaluationWorkerRequest(request, workerDependencies(modules, { signal: controller.signal }));
  };
  const result = await runReviewEvaluationPilot({
    ...diagnosticPilotOptions(transport),
    signal: controller.signal,
  });

  expect(checkoutPath).toBeDefined();
  expect(workspacePath).toBeDefined();
  expect(executionPath).toBeDefined();
  expect(result.record.status).toBe("failed");
  expect(result.record.errorCode).toBe("command_undrained");
  expect(result.run.status).toBe("failed");
  expect(result.run.errorCode).toBe("command_undrained");
  expect(existsSync(workspacePath!)).toBe(true);
  expect(existsSync(checkoutPath!)).toBe(true);
  expect(existsSync(executionPath!)).toBe(true);
});

describe("#461: worker response loss", () => {
  const policy = {
    policySha: fixtureControl.headSha,
    checkout: fixtureControl.repoPath,
    expectedHeadSha: fixtureControl.headSha,
  };

  for (const outcome of ["failure", "cancellation", "completed"] as const) {
    test(`#461: spawned session workspace and pinned policy after ${outcome}`, async () => {
      const controller = new AbortController();
      let checkout: string | undefined;
      let pinned: string | undefined;
      const transport: EvaluationWorkerTransport = async (request) => {
        if (request.action === "preflight") return readyPreflight(request.policy.policySha);
        checkout = request.modelInput.repositoryPath;
        pinned = request.policy.checkout;
        // Reproduce the worker's last durable evidence without starting a separate process group.
        writeFileSync(join(dirname(checkout), EVALUATION_SESSION_MARKER_NAME), "spawned\n", {
          flag: "wx",
          mode: 0o600,
        });
        if (outcome === "completed") return completedReview(request);
        if (outcome === "cancellation") controller.abort();
        throw new Error("Worker exited before returning its response");
      };
      const result = await runReviewEvaluationPilot({
        ...diagnosticPilotOptions(transport),
        policy,
        signal: controller.signal,
      });

      expect(checkout).toBeDefined();
      expect(pinned).toBeDefined();
      expect(pinned).not.toBe(policy.checkout);
      const preserve = outcome !== "completed";
      expect(existsSync(dirname(checkout!))).toBe(preserve);
      expect(existsSync(checkout!)).toBe(preserve);
      expect(existsSync(pinned!)).toBe(preserve);
      if (preserve) {
        expect(readFileSync(join(dirname(checkout!), EVALUATION_SESSION_MARKER_NAME), "utf8")).toBe("spawned\n");
        expect(result.record.status).toBe("failed");
        expect(result.record.errorCode).toBe("command_undrained");
        expect(result.run.status).toBe("failed");
        expect(result.run.errorCode).toBe("command_undrained");
      } else {
        expect(result.record.status).toBe("completed");
        expect(result.run.status).toBe("completed");
      }
    }, 60_000);
  }

  test("#461: undrained preflight preserves the pinned policy and rejects despite cancellation", async () => {
    const controller = new AbortController();
    let pinned: string | undefined;
    const actions: string[] = [];
    const transport: EvaluationWorkerTransport = async (request) => {
      actions.push(request.action);
      pinned = request.policy.checkout;
      controller.abort();
      const error = new Error("native preflight command did not drain");
      error.name = "UndrainedCommandError";
      throw error;
    };
    await expect(
      runReviewEvaluationPilot({ ...diagnosticPilotOptions(transport), policy, signal: controller.signal }),
    ).rejects.toThrow(EvaluationConfigurationError);
    expect(actions).toEqual(["preflight"]);
    expect(pinned).toBeDefined();
    expect(pinned).not.toBe(policy.checkout);
    expect(existsSync(pinned!)).toBe(true);
  }, 60_000);
});

test("#461: undrained precedence keeps the runner workspace on synthetic external timeout while separate process-group termination stays unverified", async () => {
  // Synthetic transport timeout only: no child process or separate process group is spawned,
  // so actual OS process-group termination is intentionally unverified here.
  let checkoutPath: string | undefined;
  let workspacePath: string | undefined;
  const transport: EvaluationWorkerTransport = async (request) => {
    if (request.action === "preflight") return readyPreflight(request.policy.policySha);
    checkoutPath = request.modelInput.repositoryPath;
    workspacePath = dirname(checkoutPath);
    const error = new Error("Command timed out") as Error & { kind?: string };
    error.name = "CommandExecutionError";
    error.kind = "timeout";
    throw error;
  };
  const result = await runReviewEvaluationPilot(diagnosticPilotOptions(transport));

  expect(checkoutPath).toBeDefined();
  expect(workspacePath).toBeDefined();
  expect(result.record.status).toBe("timeout");
  expect(result.record.errorCode).toBe("timeout");
  expect(result.run.status).toBe("timeout");
  expect(result.run.errorCode).toBe("timeout");
  expect(existsSync(workspacePath!)).toBe(true);
  expect(existsSync(checkoutPath!)).toBe(true);
});

test("#442-red: runner separates Git tree policyDigest from runtimeDigest and policyMode", async () => {
  const root = privateDirectory(join(scratch, "policy-identity-results"));
  const baseline = createFixtureRepository(regressionSpec, { root });
  const candidate = createFixtureRepository(regressionSpec, { root });
  writeFileSync(join(candidate.repoPath, "policy-candidate.txt"), "candidate policy tree\n");
  const staged = spawnSync("git", ["-C", candidate.repoPath, "add", "policy-candidate.txt"], { encoding: "utf8" });
  if (staged.status !== 0) throw new Error(`Unable to stage candidate policy tree: ${staged.stderr}`);
  const committed = spawnSync("git", ["-C", candidate.repoPath, "commit", "-q", "-m", "candidate policy tree"], {
    encoding: "utf8",
  });
  if (committed.status !== 0) throw new Error(`Unable to commit candidate policy tree: ${committed.stderr}`);
  const resolvedHead = spawnSync("git", ["-C", candidate.repoPath, "rev-parse", "HEAD"], { encoding: "utf8" });
  if (resolvedHead.status !== 0) throw new Error(`Unable to resolve candidate HEAD: ${resolvedHead.stderr}`);
  const candidateHead = String(resolvedHead.stdout).trim();
  const treeOf = (repoPath: string): string => {
    const resolved = spawnSync("git", ["-C", repoPath, "rev-parse", "HEAD^{tree}"], { encoding: "utf8" });
    if (resolved.status !== 0) throw new Error(`Unable to resolve tree for ${repoPath}: ${resolved.stderr}`);
    return String(resolved.stdout).trim().toLowerCase();
  };
  const baselineTree = treeOf(baseline.repoPath);
  const candidateTree = treeOf(candidate.repoPath);
  expect(candidateTree).not.toBe(baselineTree);
  const legacyRuntimeDigest = "a".repeat(64);
  const v4RuntimeDigest = "b".repeat(64);
  const nowValue = 1_700_000_000_000;
  const globalDeadline = nowValue + 60_000;
  const metadataFor = (policySha: string): Record<string, unknown> =>
    policySha === "policy-baseline"
      ? { runtimeDigest: legacyRuntimeDigest }
      : { runtimeDigest: v4RuntimeDigest, policyMode: "v4/off" };
  const seen: Array<{
    readonly action: string;
    readonly policy: Record<string, unknown>;
    readonly deadlineAt?: number;
    readonly contextDeadline?: number;
  }> = [];
  const transport: EvaluationWorkerTransport = async (request, context) => {
    const policy = request.policy as unknown as Record<string, unknown>;
    expect(Object.hasOwn(policy, "policyMode")).toBe(false);
    expect(Object.hasOwn(policy, "runtimeDigest")).toBe(false);
    if (request.deadlineAt !== undefined) {
      expect(request.deadlineAt).toBeLessThanOrEqual(globalDeadline);
      expect(request.deadlineAt).toBeGreaterThan(nowValue);
    }
    if (context.deadlineAt !== undefined) expect(context.deadlineAt).toBeLessThanOrEqual(globalDeadline);
    seen.push({
      action: request.action,
      policy,
      ...(request.deadlineAt === undefined ? {} : { deadlineAt: request.deadlineAt }),
      ...(context.deadlineAt === undefined ? {} : { contextDeadline: context.deadlineAt }),
    });
    const metadata = metadataFor(request.policy.policySha);
    if (request.action === "preflight")
      return { ...readyPreflight(request.policy.policySha), ...metadata } as unknown as EvaluationPreflightResponse;
    return { ...completedReview(request), ...metadata } as unknown as EvaluationReviewWorkerResponse;
  };

  const result = await runReviewEvaluationComparison({
    evaluationRoot,
    agentDir,
    preset: "eval-review",
    baseline: { policySha: "policy-baseline", checkout: baseline.repoPath, expectedHeadSha: baseline.headSha },
    candidate: { policySha: "policy-candidate", checkout: candidate.repoPath, expectedHeadSha: candidateHead },
    fixtures: [{ fixture: fixtureRegression, repositoryId: regressionRepositoryId }],
    repeats: 1,
    limits: { runTimeoutMs: 5_000, deadlineAt: globalDeadline },
    environment: { PATH: "/usr/bin" },
    requiresCredential: false,
    transport,
    now: () => nowValue,
  });

  expect(result.runs.every((run) => run.status === "completed")).toBe(true);
  const baselinePreflight = seen.find(
    (entry) => entry.action === "preflight" && entry.policy.policySha === "policy-baseline",
  );
  const candidatePreflight = seen.find(
    (entry) => entry.action === "preflight" && entry.policy.policySha === "policy-candidate",
  );
  expect(baselinePreflight).toBeDefined();
  expect(candidatePreflight).toBeDefined();
  expect(baselinePreflight!.deadlineAt).toBeLessThanOrEqual(globalDeadline);
  expect(candidatePreflight!.deadlineAt).toBeLessThanOrEqual(globalDeadline);
  expect(baselinePreflight!.deadlineAt).toBeGreaterThan(nowValue);
  expect(candidatePreflight!.deadlineAt).toBeGreaterThan(nowValue);
  if (baselinePreflight!.contextDeadline !== undefined)
    expect(baselinePreflight!.contextDeadline).toBeLessThanOrEqual(globalDeadline);
  if (candidatePreflight!.contextDeadline !== undefined)
    expect(candidatePreflight!.contextDeadline).toBeLessThanOrEqual(globalDeadline);

  const baselineResult = result.baseline as unknown as Record<string, unknown>;
  const candidateResult = result.candidate as unknown as Record<string, unknown>;
  expect(baselineResult.policyDigest).toBe(baselineTree);
  expect(candidateResult.policyDigest).toBe(candidateTree);
  expect(baselineResult.runtimeDigest).toBe(legacyRuntimeDigest);
  expect(candidateResult.runtimeDigest).toBe(v4RuntimeDigest);
  expect(baselineResult.policyDigest).not.toBe(baselineResult.runtimeDigest);
  expect(candidateResult.policyDigest).not.toBe(candidateResult.runtimeDigest);
  expect(Object.hasOwn(baselineResult, "policyMode")).toBe(false);
  expect(candidateResult.policyMode).toBe("v4/off");
});

test("#442-red: evaluation deadlines reach the session without exceeding the runner's global deadline", async () => {
  const nowValue = 1_700_000_000_000;
  const globalDeadline = nowValue + 60_000;
  const captured: Record<string, unknown>[] = [];
  const modules = policyModules({
    runGjcReviewSession: async (input) => {
      captured.push(input as unknown as Record<string, unknown>);
      return { stdout: "{}", stderr: "" };
    },
  });
  const dependencies = workerDependencies(modules, { now: () => nowValue });
  const reviewRequests: EvaluationReviewRequest[] = [];
  const transport: EvaluationWorkerTransport = async (request) => {
    if (request.action === "review") reviewRequests.push(request);
    return executeEvaluationWorkerRequest(request, dependencies);
  };
  const result = await runReviewEvaluationComparison({
    evaluationRoot,
    agentDir,
    preset: "eval-review",
    baseline: { policySha: "policy-baseline", checkout: baselineCheckout },
    candidate: { policySha: "policy-candidate", checkout: candidateCheckout },
    fixtures: [{ fixture: fixtureRegression, repositoryId: regressionRepositoryId }],
    repeats: 1,
    limits: { runTimeoutMs: 5_000, deadlineAt: globalDeadline },
    environment: { PATH: "/usr/bin" },
    requiresCredential: false,
    transport,
    now: () => nowValue,
  });

  expect(result.runs.every((run) => run.status === "completed")).toBe(true);
  expect(reviewRequests.length).toBe(2);
  expect(captured.length).toBe(reviewRequests.length);
  for (let index = 0; index < reviewRequests.length; index += 1) {
    const request = reviewRequests[index]!;
    const sessionInput = captured[index]!;
    expect(request.deadlineAt).toBeLessThanOrEqual(globalDeadline);
    expect(Object.hasOwn(sessionInput, "deadlineAt")).toBe(true);
    expect(sessionInput.deadlineAt).toBeLessThanOrEqual(globalDeadline);
    expect(sessionInput.deadlineAt).toBeLessThanOrEqual(request.deadlineAt!);
    expect(sessionInput.deadlineAt).toBeGreaterThan(nowValue);
  }
});

test("#442-red: worker reports checkout runtime policy identity and preserves legacy v3 checkouts", async () => {
  const root = privateDirectory(join(scratch, "worker-policy-identity"));
  const legacyDigest = "c".repeat(64);
  const v4OffDigest = "d".repeat(64);
  const v4EquivalenceDigest = "e".repeat(64);
  const fixedNow = 1_700_000_000_000;
  const deadlineAt = fixedNow + 30_000;
  type SyntheticScenario = {
    readonly name: string;
    readonly protocol: "v3" | "v4";
    readonly defaultMode?: "v4/off" | "v4/equivalence-v1";
    readonly digest?: string;
    readonly equivalenceDigest?: string;
    readonly expectedRuntimeDigest?: string;
    readonly expectedPolicyMode?: "v4/off" | "v4/equivalence-v1";
  };
  const scenarios: readonly SyntheticScenario[] = [
    {
      name: "v4-default-off",
      protocol: "v4",
      defaultMode: "v4/off",
      digest: v4OffDigest,
      equivalenceDigest: v4EquivalenceDigest,
      expectedRuntimeDigest: v4OffDigest,
      expectedPolicyMode: "v4/off",
    },
    {
      name: "v4-fixed-equivalence",
      protocol: "v4",
      defaultMode: "v4/equivalence-v1",
      digest: v4OffDigest,
      equivalenceDigest: v4EquivalenceDigest,
      expectedRuntimeDigest: v4EquivalenceDigest,
      expectedPolicyMode: "v4/equivalence-v1",
    },
    {
      name: "v3-legacy-digest",
      protocol: "v3",
      digest: legacyDigest,
      expectedRuntimeDigest: legacyDigest,
    },
    { name: "v3-without-digest", protocol: "v3" },
  ];

  for (const scenario of scenarios) {
    const checkout = privateDirectory(join(root, scenario.name));
    mkdirSync(join(checkout, "src", "runtime"), { recursive: true });
    mkdirSync(join(checkout, "src", "review"), { recursive: true });
    const capturePath = join(root, `${scenario.name}-session-input.json`);
    const modeDeclarations =
      scenario.defaultMode === undefined
        ? []
        : [
            `export const DEFAULT_GJC_REVIEW_POLICY_MODE = ${JSON.stringify(scenario.defaultMode)};`,
            `export const GJC_REVIEW_POLICY_MODES = ${JSON.stringify(["v4/off", "v4/equivalence-v1"])};`,
          ];
    const digestDeclaration =
      scenario.digest === undefined
        ? ""
        : scenario.protocol === "v4"
          ? [
              `export function gjcReviewPolicyDigest(mode = DEFAULT_GJC_REVIEW_POLICY_MODE) {`,
              `  return mode === "v4/equivalence-v1" ? ${JSON.stringify(
                scenario.equivalenceDigest ?? scenario.digest,
              )} : ${JSON.stringify(scenario.digest)};`,
              `}`,
            ].join("\n")
          : [`export function gjcReviewPolicyDigest() {`, `  return ${JSON.stringify(scenario.digest)};`, `}`].join(
              "\n",
            );
    const protocol = scenario.protocol === "v4" ? "gjc-analysis-only-v4" : "gjc-analysis-only-v3";
    writeFileSync(
      join(checkout, "src", "runtime", "gjc-review-session.ts"),
      [
        `import { writeFileSync } from "node:fs";`,
        `export const GJC_REVIEW_PROTOCOL = ${JSON.stringify(protocol)};`,
        `export function gjcReviewPolicyBinding() { return { protocol: GJC_REVIEW_PROTOCOL }; }`,
        ...modeDeclarations,
        digestDeclaration,
        `export async function runGjcReviewSession(input) {`,
        `  writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({`,
        `    policyMode: input.policyMode,`,
        `    deadlineAt: input.deadlineAt,`,
        `    hasPolicyMode: Object.hasOwn(input, "policyMode"),`,
        `    hasDeadlineAt: Object.hasOwn(input, "deadlineAt"),`,
        `  }));`,
        `  return { stdout: "{}", stderr: "" };`,
        `}`,
      ].join("\n"),
    );
    writeFileSync(
      join(checkout, "src", "runtime", "gjc-review-policy.ts"),
      [
        ...modeDeclarations,
        ...(scenario.protocol === "v4"
          ? [`export function resolveGjcReviewPolicyMode(mode) { return mode ?? DEFAULT_GJC_REVIEW_POLICY_MODE; }`]
          : []),
      ].join("\n") || "export {};\n",
    );
    writeFileSync(
      join(checkout, "src", "review", "analysis.ts"),
      [
        `export function parseNativeReviewAnalysis() {`,
        `  return { schemaVersion: 1, verdict: "APPROVED", findings: [] };`,
        `}`,
        `export async function validateNativeReviewEvidence(analysis) { return analysis; }`,
        `export function renderNativeReview() { return "rendered synthetic review"; }`,
      ].join("\n"),
    );
    writeFileSync(
      join(checkout, "src", "runtime", "gjc-profiles.ts"),
      `export async function validateConfiguredGjcPreset() { return "eval-review"; }`,
    );
    writeFileSync(
      join(checkout, "src", "runtime", "review-auth-broker.ts"),
      `export async function acquireReviewAuthBroker() { throw new Error("credential broker must not be called"); }`,
    );

    const dependencies: EvaluationWorkerDependencies = {
      validatePaths: async () => {},
      verifyFixture: async () => {},
      validateProfile: async () => "eval-review",
      probeCredential: async () => true,
      readEvidence: () => stubEvidenceReader(),
      now: () => fixedNow,
    };
    const policySha = `policy-${scenario.name}`;
    const preflightRequest: EvaluationPreflightRequest = {
      protocol: REVIEW_EVAL_WORKER_PROTOCOL,
      action: "preflight",
      policy: { policySha, checkout },
      agentDir,
      preset: "eval-review",
      evaluationRoot,
      temporaryRoot,
      environment: { PATH: "/usr/bin" },
      requiresCredential: false,
      deadlineAt,
    };
    const preflightResponse = await executeEvaluationWorkerRequest(preflightRequest, dependencies);
    if (preflightResponse.action !== "preflight") throw new Error(`Expected preflight response for ${scenario.name}`);
    expect(preflightResponse.status, scenario.name).toBe("ready");
    expect(preflightResponse.policySha, scenario.name).toBe(policySha);

    const reviewRequest: EvaluationReviewRequest = {
      ...reviewWorkerRequest(fixtureRegression, regressionRepositoryId, {
        policySha,
        checkout,
        credentialChecked: true,
        requiresCredential: false,
      }),
      deadlineAt,
    };
    const reviewResponse = await executeEvaluationWorkerRequest(reviewRequest, dependencies);
    if (reviewResponse.action !== "review") throw new Error(`Expected review response for ${scenario.name}`);
    expect(reviewResponse.status, scenario.name).toBe("completed");

    const responseRecords = [
      preflightResponse as unknown as Record<string, unknown>,
      reviewResponse as unknown as Record<string, unknown>,
    ];
    const runtimeRecords = responseRecords.filter((record) => Object.hasOwn(record, "runtimeDigest"));
    if (scenario.expectedRuntimeDigest === undefined) {
      expect(runtimeRecords, scenario.name).toHaveLength(0);
    } else {
      expect(runtimeRecords.length > 0, scenario.name).toBe(true);
      for (const record of runtimeRecords)
        expect(record.runtimeDigest, scenario.name).toBe(scenario.expectedRuntimeDigest);
    }
    const modeRecords = responseRecords.filter((record) => Object.hasOwn(record, "policyMode"));
    if (scenario.expectedPolicyMode === undefined) {
      expect(modeRecords, scenario.name).toHaveLength(0);
    } else {
      expect(modeRecords.length > 0, scenario.name).toBe(true);
      for (const record of modeRecords) expect(record.policyMode, scenario.name).toBe(scenario.expectedPolicyMode);
    }

    const captured = JSON.parse(readFileSync(capturePath, "utf8")) as Record<string, unknown>;
    if (scenario.expectedPolicyMode === undefined) {
      expect(captured.hasPolicyMode, scenario.name).toBe(false);
    } else {
      expect(captured.hasPolicyMode, scenario.name).toBe(true);
      expect(captured.policyMode, scenario.name).toBe(scenario.expectedPolicyMode);
    }
    if (scenario.protocol === "v4") {
      expect(captured.hasDeadlineAt, scenario.name).toBe(true);
      expect(captured.deadlineAt, scenario.name).toBeLessThanOrEqual(deadlineAt);
      expect(captured.deadlineAt, scenario.name).toBeGreaterThan(fixedNow);
    } else if (captured.hasDeadlineAt) {
      expect(captured.deadlineAt, scenario.name).toBeLessThanOrEqual(deadlineAt);
    }
  }
});

test("#76-red: evaluation session deadlineAt is the earlier of per-run and global deadlines and finite without global", async () => {
  const nowValue = 1_700_000_000_000;
  const runTimeoutMs = 5_000;
  const scenarios: readonly {
    readonly name: string;
    readonly limits: EvaluationLimits;
    readonly expectedDeadlineAt: number;
  }[] = [
    {
      name: "global earlier",
      limits: { runTimeoutMs, deadlineAt: nowValue + 2_000 },
      expectedDeadlineAt: nowValue + 2_000,
    },
    {
      name: "fractional global deadline",
      limits: { runTimeoutMs, deadlineAt: nowValue + 2_000.5 },
      expectedDeadlineAt: nowValue + 2_000,
    },
    {
      name: "per-run earlier",
      limits: { runTimeoutMs, deadlineAt: nowValue + 60_000 },
      expectedDeadlineAt: nowValue + runTimeoutMs,
    },
    {
      name: "no global",
      limits: { runTimeoutMs },
      expectedDeadlineAt: nowValue + runTimeoutMs,
    },
  ];
  for (const scenario of scenarios) {
    const captured: Record<string, unknown>[] = [];
    const modules = policyModules({
      runGjcReviewSession: async (input) => {
        captured.push(input as unknown as Record<string, unknown>);
        return { stdout: "{}", stderr: "" };
      },
    });
    const dependencies = workerDependencies(modules, { now: () => nowValue });
    const reviewRequests: EvaluationReviewRequest[] = [];
    const transport: EvaluationWorkerTransport = async (request) => {
      if (request.action === "review") reviewRequests.push(request);
      return executeEvaluationWorkerRequest(request, dependencies);
    };
    const result = await runReviewEvaluationPilot({
      ...diagnosticPilotOptions(transport, scenario.limits),
      now: () => nowValue,
    });

    expect(result.record.status, scenario.name).toBe("completed");
    expect(result.run.status, scenario.name).toBe("completed");
    expect(reviewRequests.length, scenario.name).toBe(1);
    expect(captured.length, scenario.name).toBe(1);
    const request = reviewRequests[0]!;
    const sessionInput = captured[0]!;
    expect(request.deadlineAt, scenario.name).toBe(scenario.expectedDeadlineAt);
    expect(Object.hasOwn(sessionInput, "deadlineAt"), scenario.name).toBe(true);
    expect(typeof sessionInput.deadlineAt, scenario.name).toBe("number");
    expect(Number.isFinite(sessionInput.deadlineAt as number), scenario.name).toBe(true);
    expect(sessionInput.deadlineAt, scenario.name).toBe(scenario.expectedDeadlineAt);
  }
});

test("#76-red: old worker projections missing only byReason.equivalence still complete normally", async () => {
  const pristine = JSON.parse(
    JSON.stringify(projectReviewExecutionDiagnostics(diagnosticCompletedSnapshot())),
  ) as Record<string, unknown>;
  const legacyProjection = JSON.parse(JSON.stringify(pristine)) as Record<string, unknown>;
  const legacyByReason = (legacyProjection.steering as { readonly byReason: Record<string, unknown> }).byReason;
  delete legacyByReason.equivalence;
  expect(Object.hasOwn(legacyByReason, "equivalence")).toBe(false);

  const transport: EvaluationWorkerTransport = async (request) => {
    if (request.action === "preflight") return readyPreflight(request.policy.policySha);
    return { ...completedReview(request), diagnostics: legacyProjection } as unknown as EvaluationReviewWorkerResponse;
  };
  const result = await runReviewEvaluationPilot(diagnosticPilotOptions(transport));

  expect(result.record.status).toBe("completed");
  expect(Object.hasOwn(result.record, "errorCode")).toBe(false);
  expect(result.run.status).toBe("completed");
  const diagnostics = projectionRecord(diagnosticsOf(result.record));
  const steering = projectionRecord(diagnostics.steering);
  expect(steering.turns).toBe(1);
  expect(steering.unresolved).toBeNull();
  const byReason = projectionRecord(steering.byReason);
  expect(byReason.result_check).toBe(1);
  expect(byReason.equivalence).toBe(0);

  const forgedProjection = JSON.parse(JSON.stringify(pristine)) as Record<string, unknown>;
  delete (forgedProjection.steering as { readonly byReason: Record<string, unknown> }).byReason.evidence;
  const forgedTransport: EvaluationWorkerTransport = async (request) => {
    if (request.action === "preflight") return readyPreflight(request.policy.policySha);
    return { ...completedReview(request), diagnostics: forgedProjection } as unknown as EvaluationReviewWorkerResponse;
  };
  const rejected = await runReviewEvaluationPilot(diagnosticPilotOptions(forgedTransport));
  expect(rejected.record.status).toBe("failed");
  expect(rejected.record.errorCode).toBe("worker_output_invalid");
  expect(rejected.run.status).toBe("failed");
  expect(rejected.run.errorCode).toBe("worker_output_invalid");
});

test("#76-red: RunRecord records policyHeadSha, policyDigest tree, runtimeDigest, policyMode and preset per run", async () => {
  const root = privateDirectory(join(scratch, "run-record-policy-identity"));
  const baseline = createFixtureRepository(regressionSpec, { root });
  const candidate = createFixtureRepository(regressionSpec, { root });
  writeFileSync(join(candidate.repoPath, "run-record-candidate.txt"), "candidate policy tree\n");
  const staged = spawnSync("git", ["-C", candidate.repoPath, "add", "run-record-candidate.txt"], { encoding: "utf8" });
  if (staged.status !== 0) throw new Error(`Unable to stage candidate policy tree: ${staged.stderr}`);
  const committed = spawnSync("git", ["-C", candidate.repoPath, "commit", "-q", "-m", "candidate policy tree"], {
    encoding: "utf8",
  });
  if (committed.status !== 0) throw new Error(`Unable to commit candidate policy tree: ${committed.stderr}`);
  const resolvedHead = spawnSync("git", ["-C", candidate.repoPath, "rev-parse", "HEAD"], { encoding: "utf8" });
  if (resolvedHead.status !== 0) throw new Error(`Unable to resolve candidate HEAD: ${resolvedHead.stderr}`);
  const candidateHead = String(resolvedHead.stdout).trim();
  const treeOf = (repoPath: string): string => {
    const resolved = spawnSync("git", ["-C", repoPath, "rev-parse", "HEAD^{tree}"], { encoding: "utf8" });
    if (resolved.status !== 0) throw new Error(`Unable to resolve tree for ${repoPath}: ${resolved.stderr}`);
    return String(resolved.stdout).trim().toLowerCase();
  };
  const baselineTree = treeOf(baseline.repoPath);
  const candidateTree = treeOf(candidate.repoPath);
  expect(candidateTree).not.toBe(baselineTree);

  const baselineRuntimeDigest = "1".repeat(64);
  const candidateRuntimeDigest = "2".repeat(64);
  type PolicyIdentity = {
    readonly runtimeDigest: string;
    readonly policyMode: "v4/off" | "v4/equivalence-v1";
  };
  const identityFor = (policySha: string): PolicyIdentity =>
    policySha === "policy-baseline"
      ? { runtimeDigest: baselineRuntimeDigest, policyMode: "v4/off" }
      : { runtimeDigest: candidateRuntimeDigest, policyMode: "v4/equivalence-v1" };
  const transport: EvaluationWorkerTransport = async (request) => {
    const identity = identityFor(request.policy.policySha);
    if (request.action === "preflight")
      return { ...readyPreflight(request.policy.policySha), ...identity } as EvaluationPreflightResponse;
    return { ...completedReview(request), ...identity } as EvaluationReviewWorkerResponse;
  };
  const result = await runReviewEvaluationComparison({
    evaluationRoot,
    agentDir,
    preset: "review-low",
    baseline: { policySha: "policy-baseline", checkout: baseline.repoPath, expectedHeadSha: baseline.headSha },
    candidate: { policySha: "policy-candidate", checkout: candidate.repoPath, expectedHeadSha: candidateHead },
    fixtures: [{ fixture: fixtureRegression, repositoryId: regressionRepositoryId }],
    repeats: 1,
    limits: { runTimeoutMs: 10_000 },
    environment: { PATH: "/usr/bin" },
    requiresCredential: false,
    transport,
  });

  expect(result.records).toHaveLength(2);
  const expectedRecords = [
    {
      policySha: "policy-baseline",
      policyHeadSha: baseline.headSha,
      policyDigest: baselineTree,
      runtimeDigest: baselineRuntimeDigest,
      policyMode: "v4/off",
      preset: "review-low",
    },
    {
      policySha: "policy-candidate",
      policyHeadSha: candidateHead,
      policyDigest: candidateTree,
      runtimeDigest: candidateRuntimeDigest,
      policyMode: "v4/equivalence-v1",
      preset: "review-low",
    },
  ] as const;
  for (const [index, expected] of expectedRecords.entries()) {
    const record = result.records[index] as unknown as Record<string, unknown>;
    expect(record.status).toBe("completed");
    for (const [field, value] of Object.entries(expected)) {
      expect(Object.hasOwn(record, field), field).toBe(true);
      expect(record[field], field).toBe(value);
    }
  }
});

test("#2257-red: a completed response missing runtimeDigest or policyMode keeps that omission without inheriting preflight or earlier run values", async () => {
  const root = privateDirectory(join(scratch, "run-observation-omission"));
  const baseline = createFixtureRepository(regressionSpec, { root });
  const candidate = createFixtureRepository(regressionSpec, { root });
  writeFileSync(join(candidate.repoPath, "run-observation-candidate.txt"), "candidate policy tree\n");
  const staged = spawnSync("git", ["-C", candidate.repoPath, "add", "run-observation-candidate.txt"], {
    encoding: "utf8",
  });
  if (staged.status !== 0) throw new Error(`Unable to stage candidate policy tree: ${staged.stderr}`);
  const committed = spawnSync("git", ["-C", candidate.repoPath, "commit", "-q", "-m", "candidate policy tree"], {
    encoding: "utf8",
  });
  if (committed.status !== 0) throw new Error(`Unable to commit candidate policy tree: ${committed.stderr}`);
  const resolvedHead = spawnSync("git", ["-C", candidate.repoPath, "rev-parse", "HEAD"], { encoding: "utf8" });
  if (resolvedHead.status !== 0) throw new Error(`Unable to resolve candidate HEAD: ${resolvedHead.stderr}`);
  const candidateHead = String(resolvedHead.stdout).trim();

  const baselineRuntimeDigest = "5".repeat(64);
  const candidateRuntimeDigest = "6".repeat(64);
  type PolicyIdentity = {
    readonly runtimeDigest: string;
    readonly policyMode: "v4/off" | "v4/equivalence-v1";
  };
  const identityFor = (policySha: string): PolicyIdentity =>
    policySha === "policy-baseline"
      ? { runtimeDigest: baselineRuntimeDigest, policyMode: "v4/off" }
      : { runtimeDigest: candidateRuntimeDigest, policyMode: "v4/equivalence-v1" };

  const omissionVariants: readonly {
    readonly name: string;
    readonly omitted: readonly ("runtimeDigest" | "policyMode")[];
  }[] = [
    { name: "runtimeDigest only", omitted: ["runtimeDigest"] },
    { name: "policyMode only", omitted: ["policyMode"] },
    { name: "both runtimeDigest and policyMode", omitted: ["runtimeDigest", "policyMode"] },
  ];
  const targetReviewIndex = 2;

  for (const variant of omissionVariants) {
    const preflightResponses: EvaluationPreflightResponse[] = [];
    const reviewResponses: EvaluationReviewWorkerResponse[] = [];
    let reviewIndex = 0;
    const transport: EvaluationWorkerTransport = async (request) => {
      const identity = identityFor(request.policy.policySha);
      if (request.action === "preflight") {
        const response = {
          ...readyPreflight(request.policy.policySha),
          ...identity,
        } as EvaluationPreflightResponse;
        preflightResponses.push(response);
        return response;
      }
      const responseRecord: Record<string, unknown> = { ...completedReview(request), ...identity };
      if (reviewIndex === targetReviewIndex) for (const field of variant.omitted) delete responseRecord[field];
      const response = responseRecord as unknown as EvaluationReviewWorkerResponse;
      reviewResponses.push(response);
      reviewIndex += 1;
      return response;
    };
    const result = await runReviewEvaluationComparison({
      evaluationRoot,
      agentDir,
      preset: "review-low",
      baseline: { policySha: "policy-baseline", checkout: baseline.repoPath, expectedHeadSha: baseline.headSha },
      candidate: { policySha: "policy-candidate", checkout: candidate.repoPath, expectedHeadSha: candidateHead },
      fixtures: [{ fixture: fixtureRegression, repositoryId: regressionRepositoryId }],
      repeats: 2,
      limits: { runTimeoutMs: 10_000, maxConcurrency: 1 },
      environment: { PATH: "/usr/bin" },
      requiresCredential: false,
      transport,
    });

    expect(preflightResponses, variant.name).toHaveLength(2);
    for (const preflight of preflightResponses) {
      const record = preflight as unknown as Record<string, unknown>;
      const expected = identityFor(preflight.policySha);
      expect(Object.hasOwn(record, "runtimeDigest"), variant.name).toBe(true);
      expect(record.runtimeDigest, variant.name).toBe(expected.runtimeDigest);
      expect(Object.hasOwn(record, "policyMode"), variant.name).toBe(true);
      expect(record.policyMode, variant.name).toBe(expected.policyMode);
    }

    expect(result.records, variant.name).toHaveLength(4);
    expect(reviewResponses, variant.name).toHaveLength(4);
    const targetResponse = reviewResponses[targetReviewIndex] as unknown as Record<string, unknown>;
    expect(targetResponse.status, variant.name).toBe("completed");
    for (const field of variant.omitted)
      expect(Object.hasOwn(targetResponse, field), `${variant.name} ${field}`).toBe(false);

    for (const priorIndex of [0, 1]) {
      const prior = result.records[priorIndex] as unknown as Record<string, unknown>;
      const expected = identityFor(String(prior.policySha));
      expect(prior.status, variant.name).toBe("completed");
      expect(Object.hasOwn(prior, "runtimeDigest"), variant.name).toBe(true);
      expect(prior.runtimeDigest, variant.name).toBe(expected.runtimeDigest);
      expect(Object.hasOwn(prior, "policyMode"), variant.name).toBe(true);
      expect(prior.policyMode, variant.name).toBe(expected.policyMode);
    }

    const target = result.records[targetReviewIndex] as unknown as Record<string, unknown>;
    const targetExpected = identityFor(String(target.policySha));
    expect(target.policySha, variant.name).toBe("policy-baseline");
    expect(target.repeat, variant.name).toBe(2);
    expect(target.status, variant.name).toBe("completed");
    expect(result.runs[targetReviewIndex]!.status, variant.name).toBe("completed");
    for (const field of ["runtimeDigest", "policyMode"] as const) {
      if (variant.omitted.includes(field)) {
        expect(Object.hasOwn(target, field), `${variant.name} ${field}`).toBe(false);
      } else {
        expect(Object.hasOwn(target, field), `${variant.name} ${field}`).toBe(true);
        expect(target[field], `${variant.name} ${field}`).toBe(targetExpected[field]);
      }
    }

    const following = result.records[3] as unknown as Record<string, unknown>;
    expect(following.status, variant.name).toBe("completed");
    expect(Object.hasOwn(following, "runtimeDigest"), variant.name).toBe(true);
    expect(Object.hasOwn(following, "policyMode"), variant.name).toBe(true);
  }
});

test("#a9-red: per-run worker deadline_exceeded continues remaining runs while cancellation and global deadline still stop", async () => {
  const nowValue = 1_700_000_000_000;
  const runTimeoutMs = 5_000;
  const timeoutResponse = (request: EvaluationReviewRequest): EvaluationReviewWorkerResponse => ({
    protocol: REVIEW_EVAL_WORKER_PROTOCOL,
    action: "review",
    policySha: request.policy.policySha,
    fixtureId: request.modelInput.fixtureId,
    repositoryId: request.modelInput.repositoryId,
    mergeBaseSha: request.modelInput.mergeBaseSha,
    status: "timeout",
    errorCode: "deadline_exceeded",
    error: "Evaluation deadline exceeded",
    analysis: null,
    renderedReview: null,
    stdoutBytes: 0,
    stderrBytes: 0,
    durationMs: 0,
  });
  const cancelledResponse = (request: EvaluationReviewRequest): EvaluationReviewWorkerResponse => ({
    ...timeoutResponse(request),
    status: "cancelled",
    errorCode: "aborted",
    error: "Evaluation review was cancelled",
  });

  const deadlineScenarios: readonly {
    readonly name: string;
    readonly deadlineAt?: number;
    readonly continues: boolean;
  }[] = [
    { name: "no global deadline", continues: true },
    { name: "per-run earlier than global deadline", deadlineAt: nowValue + 60_000, continues: true },
    { name: "global earlier than per-run deadline", deadlineAt: nowValue + 2_000, continues: false },
  ];
  for (const scenario of deadlineScenarios) {
    let clock = nowValue;
    const reviewRequests: EvaluationReviewRequest[] = [];
    const transport: EvaluationWorkerTransport = async (request) => {
      if (request.action === "preflight") return readyPreflight(request.policy.policySha);
      reviewRequests.push(request);
      if (reviewRequests.length === 1) {
        clock = request.deadlineAt ?? clock;
        return timeoutResponse(request);
      }
      return completedReview(request);
    };
    const limits: EvaluationLimits =
      scenario.deadlineAt === undefined ? { runTimeoutMs } : { runTimeoutMs, deadlineAt: scenario.deadlineAt };
    const result = await runReviewEvaluationComparison(baseRunOptions(transport, { limits, now: () => clock }));

    const firstDeadline = Math.min(scenario.deadlineAt ?? nowValue + runTimeoutMs, nowValue + runTimeoutMs);
    expect(reviewRequests.length > 0, scenario.name).toBe(true);
    expect(reviewRequests[0]!.deadlineAt, scenario.name).toBe(firstDeadline);
    expect(result.records[0]!.status, scenario.name).toBe("timeout");
    expect(result.records[0]!.errorCode, scenario.name).toBe("deadline_exceeded");
    expect(result.aborted, scenario.name).toBe(false);
    if (scenario.continues) {
      expect(reviewRequests, scenario.name).toHaveLength(2);
      expect(reviewRequests[1]!.deadlineAt, scenario.name).toBe(firstDeadline + runTimeoutMs);
      expect(result.records[1]!.status, scenario.name).toBe("completed");
      expect(result.records[1]!.errorCode, scenario.name).toBeUndefined();
      expect(result.runs[1]!.status, scenario.name).toBe("completed");
    } else {
      expect(reviewRequests, scenario.name).toHaveLength(1);
      expect(result.records[1]!.status, scenario.name).toBe("timeout");
      expect(result.records[1]!.errorCode, scenario.name).toBe("deadline_exceeded");
    }
  }

  const cancelRequests: EvaluationReviewRequest[] = [];
  const cancelTransport: EvaluationWorkerTransport = async (request) => {
    if (request.action === "preflight") return readyPreflight(request.policy.policySha);
    cancelRequests.push(request);
    return cancelledResponse(request);
  };
  const cancelled = await runReviewEvaluationComparison(
    baseRunOptions(cancelTransport, { limits: { runTimeoutMs }, now: () => nowValue }),
  );
  expect(cancelRequests).toHaveLength(1);
  expect(cancelled.aborted).toBe(true);
  expect(cancelled.records.every((record) => record.status === "cancelled")).toBe(true);
  expect(cancelled.records.every((record) => record.errorCode === "aborted")).toBe(true);
});
