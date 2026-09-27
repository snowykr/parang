import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import type { RepositoryConfig } from "../src/config/types.js";
import { canonicalJsonSha256, sha256Hex } from "../src/contracts/canonical.js";
import type { GhGateway, PullRequestCheck, PullRequestData, PullRequestReview } from "../src/github-user/gh-gateway.js";
import { CoherentPullRequestObservationError, createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { publishVerdict, reconcilePublishedVerdict } from "../src/github-user/publisher.js";
import { ControlPlaneMetrics, PrometheusMetrics } from "../src/observability/metrics.js";
import {
  ControllerWorktreeExistsError,
  controllerWorktreeMarker,
  controllerWorktreeMarkerName,
} from "../src/runtime/gjc-controller-worktree.js";
import {
  buildQualityPublicationBody,
  publishedQualityAuthoritySchema,
  type PublishedQualityAuthority,
} from "../src/review/review-publication-authority.js";
import {
  createProductionControlRuntime,
  createProductionReviewWorkerRuntime,
  type ProductionRuntimeOptions,
} from "../src/runtime/production.js";
import { ciAuthorizationFingerprint, isNeedsHuman } from "../src/runtime/production-command.js";
import { commentReviewMarker, gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import type { QualityTestReviewInput, QualityTestReviewOutput } from "../src/runtime/quality-test-runner.js";
import type { ReviewAnalysisModel } from "../src/runtime/review-analysis-process.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories, type ReviewJob } from "../src/storage/repositories.js";
import { assertReviewCompletion } from "../src/storage/repository-types.js";
import { ReviewQualityStore } from "../src/storage/review-quality-store.js";
import { processCiObservation } from "../src/workers/ci-gate.js";
import { runOneReview } from "../src/workers/scheduler.js";

const headSha = "a".repeat(40),
  baseSha = "b".repeat(40),
  mergeBaseSha = "c".repeat(40);
const runtimeDigest = "d".repeat(64),
  sealDigest = "e".repeat(64);
const configured = {
  id: "repo-1",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  requirePassedCi: false,
  commentOnSelfReview: true,
};
const initialPr = {
  number: 7,
  headRefOid: headSha,
  baseRefOid: baseSha,
  baseRefName: "main",
  title: "Review fixture",
  body: "Review body",
  authorLogin: "contributor",
  requestedReviewers: ["reviewer"],
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
};
const sealedBody = "# Internal quality evidence\n\nThe complete host fixture internal report.\n";
function publicBody(verdict: "APPROVED" | "CHANGES_REQUESTED"): string {
  return `# **Verdict**

**${verdict}**

## **Summary**

The host fixture review ${verdict === "APPROVED" ? "found no blocking issues" : "identified one blocking contract violation"}.

## **Findings / Required Changes**

${verdict === "APPROVED" ? "No blocking or actionable findings." : "1. **[P1] Preserve review body identity** — src/review.ts:1\n   - Failure: Publication changes the authorized public body.\n   - Required change: Publish the exact authorized bytes."}

## **CI / Verification**

- Host orchestration fixture only; no PR code was executed.

## **Axis Coverage**

| **Axis** | **Verdict** | **Coverage** |
|---|---|---|
| A1 — Intent / Policy / Contract | ${verdict} | ${verdict === "APPROVED" ? "Publication contract reviewed." : "Publication contract requires finding 1."} |
| A2 — Architecture / Correctness / Failure | APPROVED | No additional correctness findings. |
| A3 — Security / Privacy / Trust | APPROVED | No additional trust findings. |
| A4 — Verification / Tests / CI | APPROVED | Host orchestration evidence reviewed. |
| A5 — Context / Compatibility / Platform | APPROVED | No additional compatibility findings. |
`;
}
const model: ReviewAnalysisModel = {
  provider: "fixture",
  model: {
    id: "model",
    name: "Fixture",
    api: "openai-responses",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 8192,
  },
};
const check = (name: string, bucket: string, running = false): PullRequestCheck => ({
  name,
  state: bucket,
  bucket,
  running,
  link: null,
  workflow: null,
});

/** Only host routing is simulated. Actual admission/failure rows are real; these maps cannot establish a native seal or durable publication. */
class HostAuthorityStore extends ReviewQualityStore {
  readonly authorities = new Map<string, PublishedQualityAuthority>();
  override readPublicationAuthority(runId: string, digest: string): PublishedQualityAuthority | null {
    const value = this.authorities.get(runId);
    return value?.sealDigest === digest ? value : super.readPublicationAuthority(runId, digest);
  }
}
class HostRepositories extends Repositories {
  readonly confirmations = new Map<string, NonNullable<ReturnType<Repositories["getQualityPublicationState"]>>>();
  readonly materializations: Parameters<Repositories["materializePublicationIntentV2"]>[0][] = [];
  constructor(
    database: ParangDatabase,
    readonly quality: HostAuthorityStore,
  ) {
    super(database);
  }
  override getQualityReviewStore() {
    return this.quality;
  }
  override materializePublicationIntentV2(input: Parameters<Repositories["materializePublicationIntentV2"]>[0]) {
    const authority = input.sourceAuthority;
    if (!authority) throw new Error("Host materialization requires its captured quality source");
    expect(input).toEqual({
      ...authority.identity,
      body: buildQualityPublicationBody(authority),
      sourceQualityRunId: authority.qualityRunId,
      sourceSealDigest: authority.sealDigest,
      sourceAuthority: authority,
    });
    expect(
      new ReviewQualityStore(this.database).readPublicationAuthority(authority.qualityRunId, authority.sealDigest),
    ).toBeNull();
    this.materializations.push(input);
    return {
      intentId: "host-fixture-intent",
      actionId: "host-fixture-action",
      identityDigest: canonicalJsonSha256(JSON.parse(JSON.stringify(input))),
      body: input.body,
    };
  }
  override getQualityPublicationState(runId: string, digest: string) {
    return this.confirmations.get(`${runId}:${digest}`) ?? super.getQualityPublicationState(runId, digest);
  }
}

async function fixture(
  options: { configFile?: boolean; repository?: Partial<RepositoryConfig>; gitHeadSha?: string } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "parang-production-regressions-"));
  const modelDir = join(root, "models"),
    configPath = join(root, "config.json");
  await mkdir(modelDir, { mode: 0o700 });
  await writeFile(join(modelDir, "models.yml"), "fixture: model-only-config\n", { mode: 0o600 });
  const database = new ParangDatabase(":memory:");
  const quality = new HostAuthorityStore(database),
    repositories = new HostRepositories(database, quality);
  const saved = { ...configured, ...options.repository };
  const config = { providers: { github: {} }, repositories: [saved], gjc: { preset: "review-luna" } };
  const repository = { ...saved, reviewConfigId: policyReviewConfigId(saved, config.providers) };
  repositories.upsertRepository(repository);
  const registry = new PrometheusMetrics();
  const state = {
    pr: { ...initialPr, headRefOid: options.gitHeadSha ?? headSha } as PullRequestData,
    checks: [] as PullRequestCheck[],
    viewer: "reviewer",
    assigned: true,
    requestAt: new Date(Date.now() - 60_000).toISOString(),
    remoteReviews: [] as PullRequestReview[],
    remoteReads: 0,
    prReads: 0,
    qualityCalls: 0,
    worktrees: 0,
    worktreeCloses: 0,
    modelCloses: 0,
    publications: 0,
    fences: 0,
    failure: false,
    missingAuthority: false,
    failWorktree: false,
    failCleanup: false,
    failModels: false,
    failNative: false,
    materializeWorktree: false,
    verdict: "APPROVED" as "APPROVED" | "CHANGES_REQUESTED",
    preparedPath: "",
    jobs: [] as ReviewJob[],
    inputs: [] as QualityTestReviewInput[],
    posts: [] as (readonly string[])[],
    records: [] as unknown[],
    afterQuality: async (_input: QualityTestReviewInput) => {},
    beforePublication: async (_body: string) => {},
    beforeWorktree: async () => {},
    afterCorpus: async () => {},
    beforeCleanup: async () => {},
  };
  const writePreset = (preset: string) => writeFile(configPath, JSON.stringify({ ...config, gjc: { preset } }));
  if (options.configFile) await writePreset("review-luna");
  const gateway: GhGateway = {
    verifyUser: async () => ({ login: state.viewer }),
    getPullRequest: async () => {
      state.prReads++;
      return state.pr;
    },
    getPullRequestChecks: async () => state.checks,
    getCoherentPullRequestObservation: async () => ({
      pullRequest: state.pr,
      checks: state.checks,
      description: createDescriptionObservationV1({ title: state.pr.title!, body: state.pr.body! }),
    }),
    listReviewRequestedPullRequests: async () =>
      state.assigned
        ? [{ number: 7, headSha: options.gitHeadSha ?? headSha, baseSha, requestedReviewers: ["reviewer"] }]
        : [],
    getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt: state.requestAt }],
    getPullRequestReviews: async () => {
      state.remoteReads++;
      return state.remoteReviews;
    },
    run: async (args) => {
      expect(args[0]).toBe("api");
      expect(args[1]).toBe("repos/acme/widget/pulls/7/reviews");
      if (args.includes("POST")) {
        expect(state.fences).toBe(state.posts.length + 1);
        state.posts.push(args);
      } else expect(args).toContain("GET");
      return { exitCode: 0, stdout: JSON.stringify(state.records), stderr: "" };
    },
  };
  const seams: NonNullable<ProductionRuntimeOptions["seams"]> = {
    gateway,
    createWorktree: async (input) => {
      state.worktrees++;
      expect(input.headSha).toBe(headSha);
      expect(input.baseSha).toBe(baseSha);
      expect(input.credential.token).toBe("HOST_ONLY_TOKEN");
      await state.beforeWorktree();
      if (state.failWorktree) throw new Error("Preparation failed");
      const path = join(
        input.workspaceRoot,
        `${input.repository.owner}-${input.repository.name}-pr${input.pullRequestNumber}-g${input.generation}`,
      );
      if (state.materializeWorktree) {
        await mkdir(path);
        await writeFile(
          join(path, controllerWorktreeMarkerName),
          controllerWorktreeMarker({
            workspaceRoot: input.workspaceRoot,
            checkoutName: path.slice(input.workspaceRoot.length + 1),
            headSha: input.headSha,
            baseSha: input.baseSha,
          }).text,
        );
      }
      return {
        path,
        cleanup: async () => {
          await state.beforeCleanup();
          state.worktreeCloses++;
          if (state.failCleanup) throw new Error("Worktree cleanup failed");
          if (state.materializeWorktree) await rm(path, { recursive: true });
        },
      };
    },
    createFrozenCorpus: async (input) => {
      state.preparedPath = input.destinationDirectory;
      expect(input).toMatchObject({
        repositoryId: repository.id,
        headSha,
        baseSha,
        mergeBaseSha,
        ci: { head: headSha, checks: state.checks },
      });
      expect((await lstat(state.preparedPath)).mode & 0o777).toBe(0o700);
      const corpusDirectory = join(state.preparedPath, "frozen");
      await mkdir(corpusDirectory, { mode: 0o700 });
      await writeFile(join(corpusDirectory, "manifest.json"), JSON.stringify({ headSha, baseSha, mergeBaseSha }));
      await state.afterCorpus();
      return {
        version: 1,
        repositoryId: repository.id,
        headSha,
        baseSha,
        mergeBaseSha,
        staticCI: input.ci,
        objectIds: [headSha, baseSha, mergeBaseSha],
        corpusDirectory,
        gitDirectory: join(corpusDirectory, "objects.git"),
        manifestPath: join(corpusDirectory, "manifest.json"),
        manifestDigest: "f".repeat(64),
      };
    },
    openProfileHost: async (_directory, yaml, preset) => {
      expect(yaml).toBe("fixture: model-only-config\n");
      const profiles = {
        profiles: {
          [preset]: {
            required_providers: ["fixture"],
            model_mapping: {
              default: "fixture/model",
              executor: "fixture/model",
              architect: "fixture/model",
              planner: "fixture/model",
              critic: "fixture/model",
            },
          },
        },
      };
      let closed = false;
      return {
        models: [model],
        defaultModel: { provider: "fixture", id: "model" },
        profiles,
        modelConfigurationDigest: sha256Hex(yaml),
        invoke: () => {
          throw new Error("This host fixture must not invoke a model");
        },
        close: async () => {
          if (!closed) {
            state.modelCloses++;
            closed = true;
          }
          if (state.failModels) throw new Error("Model cleanup failed");
        },
      };
    },
    runQualityReview: async (input) => {
      state.qualityCalls++;
      state.inputs.push(input);
      const admission = input.productionAdmission;
      if (!admission) throw new Error("Production admission is required");
      const job = state.jobs.find((item) => item.id === admission.jobId && item.claimToken === admission.jobClaimToken);
      if (!job) throw new Error("Analysis is not bound to the exact claimed job");
      const { startedAt } = repositories.getQualityReviewClaim(job);
      expect(input).toMatchObject({
        store: quality,
        mode: "improved",
        preparationStartedAt: startedAt,
        scope: ["entire admitted PR and all affected consumers"],
      });
      expect(admission).toMatchObject({
        jobId: job.id,
        jobClaimToken: job.claimToken,
        evidenceEpoch: job.evidenceEpoch,
        requestAuthority: job.requestAuthority,
        requestEpoch: job.requestEpoch,
        ciFingerprint: job.ciFingerprint,
        observedCiFingerprint: ciAuthorizationFingerprint(
          repository,
          headSha,
          baseSha,
          state.checks.filter((item) => !isNeedsHuman(item)),
        ),
        reviewConfigId: job.reviewConfigId,
        policyDigest: job.policyDigest,
        runtimeDigest,
        claimStartedAt: startedAt,
        requestedPreset: input.preset,
        profileDigest: canonicalJsonSha256(JSON.parse(JSON.stringify(input.profiles))),
      });
      expect(input).not.toHaveProperty("githubToken");
      expect(input).not.toHaveProperty("environment");
      expect(input).not.toHaveProperty("runner");
      expect(JSON.stringify(input.models)).not.toContain("HOST_ONLY_TOKEN");
      expect(state.worktreeCloses).toBe(state.qualityCalls);
      expect(await Bun.file(input.corpus.manifestPath).exists()).toBeTrue();
      const run = quality.createRun({
        mode: input.mode,
        productionAdmission: admission,
        preparationStartedAt: startedAt,
        snapshot: {
          version: 1,
          repositoryId: repository.id,
          prNumber: 7,
          headSha,
          baseSha,
          mergeBaseSha,
          corpusDigest: input.corpus.manifestDigest,
          allowedCommitIds: [headSha, baseSha, mergeBaseSha],
          scope: [...input.scope],
        },
      });
      await state.afterQuality(input);
      quality.finish(run.runId, "FAILED", state.failure ? "native_failed" : "host_routing_fixture_not_a_native_seal");
      if (state.failNative) throw new Error("Native analysis failed without a result");
      await input.closeModelHost!();
      if (state.failure) return { run: quality.getRun(run.runId), result: null };
      const parsed = publishedQualityAuthoritySchema.parse({
        qualityRunId: run.runId,
        sealDigest,
        snapshotDigest: run.snapshotDigest,
        admissionDigest: "1".repeat(64),
        body: publicBody(state.verdict),
        bodyDigest: sha256Hex(publicBody(state.verdict)),
        owner: { jobId: job.id, jobClaimToken: job.claimToken!, jobEpoch: job.evidenceEpoch! },
        viewerLogin: admission.admittedViewerLogin,
        publicationTarget: admission.publicationTarget,
        ...(admission.commentReason ? { commentReason: admission.commentReason } : {}),
        identity: {
          channel: "review",
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          baseSha,
          verdict: state.verdict,
          evidenceEpoch: job.evidenceEpoch,
          requestEpoch: job.requestEpoch,
          ciFingerprint: job.ciFingerprint,
          reviewConfigId: job.reviewConfigId,
          policyDigest: job.policyDigest,
          ...admission.description,
        },
      });
      const { requestEpoch, ciFingerprint, ...identity } = parsed.identity;
      const authority: PublishedQualityAuthority = {
        ...parsed,
        identity: {
          ...identity,
          ...(requestEpoch === undefined ? {} : { requestEpoch }),
          ...(ciFingerprint === undefined ? {} : { ciFingerprint }),
        },
      };
      if (!state.missingAuthority) quality.authorities.set(run.runId, authority);
      // No native lineage is invented: accessing it would prove this orchestration-only fixture is being misused.
      const output: QualityTestReviewOutput = {
        run: { ...quality.getRun(run.runId), status: "SEALED_NO_POST", reason: null },
        result: {
          runId: run.runId,
          attemptId: "host-fixture",
          sealedAt: Date.now(),
          digest: sealDigest,
          body: sealedBody,
          bodyDigest: sha256Hex(sealedBody),
          final: null,
          displayedFindingIds: [],
          sourceCandidateIds: [],
          get nativeCompletion(): never {
            throw new Error("Host routing fixture is not native completion evidence");
          },
        },
      };
      return output;
    },
    publishReview: async (verdict, input) => {
      state.publications++;
      if (input.channel !== "review") throw new Error("Only quality review publication is expected");
      const authority = quality.readPublicationAuthority(input.sourceQualityRunId, input.sourceSealDigest);
      expect(authority).not.toBeNull();
      expect(input.sourceAuthority).toEqual(authority!);
      expect(input.body).toBe(buildQualityPublicationBody(authority!));
      expect(input.body.startsWith(publicBody(verdict))).toBeTrue();
      expect(input.body).not.toContain(sealedBody);
      expect(input).toMatchObject({
        pr: { headSha },
        jobId: authority!.owner.jobId,
        jobClaimToken: authority!.owner.jobClaimToken,
        evidenceEpoch: authority!.owner.jobEpoch,
        sourceSealDigest: sealDigest,
      });
      expect(repositories.materializations.at(-1)?.sourceAuthority).toEqual(authority!);
      expect(state.modelCloses).toBe(state.qualityCalls);
      expect(await Bun.file(join(state.preparedPath, "frozen", "manifest.json")).exists()).toBeFalse();
      await state.beforePublication(input.body);
      if (!(await input.isCurrent())) return { kind: "stale", code: (await input.currentDisposition!())! };
      const publication = await publishVerdict(
        gateway,
        verdict,
        input.pr,
        input.body,
        input.allowCommentTarget === true,
        input.verifyMutationTarget,
        (target) => {
          expect(target).toBe(authority!.publicationTarget);
          expect(input.mutationAllowed!()).toBeTrue();
          state.fences++;
        },
      );
      repositories.confirmations.set(`${input.sourceQualityRunId}:${input.sourceSealDigest}`, {
        state: "CONFIRMED",
        intentId: "host-fixture-intent",
        actionId: "host-fixture-action",
      });
      return { kind: "published", code: "publication_confirmed", publication };
    },
  };
  const common = {
    config,
    repositories,
    environment: {
      PARANG_GITHUB_USER_TOKEN: "HOST_ONLY_TOKEN",
      PARANG_WORKSPACE_ROOT: root,
      PARANG_GJC_AGENT_DIR: modelDir,
    },
    seams,
  };
  const runtime = await createProductionReviewWorkerRuntime({
    ...common,
    ...(options.configFile ? { configPath } : {}),
    verifiedRuntimeDigest: runtimeDigest,
    metrics: new ControlPlaneMetrics(registry),
    runner: async (request) => {
      expect(request.command).toBe("/usr/bin/git");
      expect(JSON.stringify(request.env)).not.toContain("HOST_ONLY_TOKEN");
      expect(request.env).not.toHaveProperty("GH_TOKEN");
      const job = state.jobs.at(-1)!;
      expect(request.deadlineMs).toBe(repositories.getQualityReviewClaim(job).startedAt + 60 * 60_000);
      return {
        exitCode: 0,
        stdout: request.args.includes("merge-base") ? mergeBaseSha : request.args.at(-1)!.slice(0, 40),
        stderr: "",
      };
    },
  });
  const control = await createProductionControlRuntime(common);
  async function queue(authority: "manual" | "assignment" = "manual", policyDigest = gjcReviewPolicyDigest()) {
    const queuedHeadSha = options.gitHeadSha ?? headSha;
    if (authority === "assignment")
      repositories.upsertReviewRequest({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: queuedHeadSha,
        requestedAt: state.requestAt,
        source: "poll",
      });
    const observation = (await control.refreshCi(repository, 7, queuedHeadSha, authority === "manual"))!;
    if (authority === "assignment")
      return processCiObservation(repositories, { ...observation, policyDigest, reviewRequestAt: state.requestAt })!;
    const snapshotId = repositories.recordCiSnapshot(
      repository.id,
      7,
      queuedHeadSha,
      observation.status,
      undefined,
      observation.running,
      observation.ciFingerprint,
    );
    return repositories.enqueueReviewForPassedHead(
      repository.id,
      7,
      queuedHeadSha,
      {
        baseSha,
        reviewConfigId: repository.reviewConfigId,
        policyDigest,
        requestEpoch: state.requestAt,
        ciFingerprint: observation.ciFingerprint!,
        observedDescriptionDigest: observation.observedDescriptionDigest!,
        projectionDigest: observation.projectionDigest!,
      },
      snapshotId,
      true,
      0,
      "manual",
    )!;
  }
  const claim = async (authority: "manual" | "assignment" = "manual") => {
    expect(await queue(authority)).not.toBeNull();
    const job = repositories.claimNextReviewJob();
    if (!job) throw new Error("Fixture job was not claimed");
    state.jobs.push(job);
    return job;
  };
  return {
    root,
    configPath,
    repository,
    database,
    repositories,
    quality,
    state,
    gateway,
    runtime,
    control,
    registry,
    writePreset,
    queue,
    claim,
    async close() {
      await runtime.stopReviewRuntime?.();
      database.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

test("foreign existing .git checkout has no owner authority and is preserved before analysis", async () => {
  const f = await fixture();
  try {
    const job = await f.claim();
    const path = join(f.root, `acme-widget-pr7-g${Date.parse(job.requestedAt)}`);
    await mkdir(join(path, ".git"), { recursive: true });
    await writeFile(join(path, "user.txt"), "foreign user work");
    const result = await f.runtime.executeReview(job);
    expect(result.completion?.code).toBe("quality_runtime_failed");
    expect(await Bun.file(join(path, "user.txt")).text()).toBe("foreign user work");
    expect(f.state.worktrees).toBe(0);
    expect(f.state.qualityCalls).toBe(0);
    expect(f.state.posts).toEqual([]);
  } finally {
    await f.close();
  }
});

test("matching-marker foreign Git checkout with local refs survives a fresh reservation", async () => {
  const git = promisify(execFile);
  const source = await mkdtemp(join(tmpdir(), "parang-foreign-git-"));
  let f: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    await git("/usr/bin/git", ["init", "-q", source]);
    await writeFile(join(source, "user.txt"), "foreign tracked data\n");
    await git("/usr/bin/git", ["-C", source, "add", "user.txt"]);
    await git("/usr/bin/git", [
      "-C",
      source,
      "-c",
      "user.name=Foreign",
      "-c",
      "user.email=foreign@example.test",
      "commit",
      "-qm",
      "foreign commit",
    ]);
    const sha = (await git("/usr/bin/git", ["-C", source, "rev-parse", "HEAD"])).stdout.trim();
    f = await fixture({ gitHeadSha: sha });
    const job = await f.claim();
    const checkoutName = `acme-widget-pr7-g${Date.parse(job.requestedAt)}`;
    const checkoutPath = join(f.root, checkoutName);
    await git("/usr/bin/git", ["clone", "-q", source, checkoutPath]);
    await git("/usr/bin/git", ["-C", checkoutPath, "checkout", "-q", "--detach", sha]);
    await git("/usr/bin/git", ["-C", checkoutPath, "update-ref", "refs/heads/user-keep", sha]);
    await writeFile(join(checkoutPath, ".git", "info", "exclude"), `${controllerWorktreeMarkerName}\n`);
    await writeFile(
      join(checkoutPath, controllerWorktreeMarkerName),
      controllerWorktreeMarker({ workspaceRoot: f.root, checkoutName, headSha: sha, baseSha }).text,
    );
    const result = await f.runtime.executeReview(job);
    expect(result.completion?.code).toBe("quality_runtime_failed");
    expect(await Bun.file(join(checkoutPath, "user.txt")).text()).toBe("foreign tracked data\n");
    expect((await git("/usr/bin/git", ["-C", checkoutPath, "rev-parse", "refs/heads/user-keep"])).stdout.trim()).toBe(
      sha,
    );
    expect(f.state.worktrees).toBe(0);
    expect(f.state.qualityCalls).toBe(0);
    expect(f.state.posts).toEqual([]);
    expect(f.repositories.controllerWorktrees.listTerminalCleanup(f.root)).toEqual([]);
    expect(
      f.database.sqlite
        .query<{ state: string }, [string, string]>(
          "SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
        )
        .get(f.root, checkoutName)?.state,
    ).toBe("PRESERVED");
  } finally {
    await f?.close();
    await rm(source, { recursive: true, force: true });
  }
});

test("checkout racing after reservation is preserved rather than left reclaimable", async () => {
  const f = await fixture();
  try {
    const job = await f.claim();
    const checkoutName = `acme-widget-pr7-g${Date.parse(job.requestedAt)}`;
    const checkoutPath = join(f.root, checkoutName);
    f.state.beforeWorktree = async () => {
      await mkdir(checkoutPath);
      await writeFile(join(checkoutPath, "user.txt"), "raced foreign data");
      throw new ControllerWorktreeExistsError(checkoutPath, checkoutName);
    };
    const result = await f.runtime.executeReview(job);
    expect(result.completion?.code).toBe("quality_runtime_failed");
    expect(await Bun.file(join(checkoutPath, "user.txt")).text()).toBe("raced foreign data");
    expect(f.state.qualityCalls).toBe(0);
    expect(f.state.posts).toEqual([]);
    expect(f.repositories.controllerWorktrees.listTerminalCleanup(f.root)).toEqual([]);
    expect(
      f.database.sqlite
        .query<{ state: string }, [string, string]>(
          "SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
        )
        .get(f.root, checkoutName)?.state,
    ).toBe("PRESERVED");
  } finally {
    await f.close();
  }
});

test("changed marker on a previously owned checkout is preserved and cannot seal", async () => {
  const f = await fixture();
  try {
    const job = await f.claim();
    const checkoutName = `acme-widget-pr7-g${Date.parse(job.requestedAt)}`;
    const path = join(f.root, checkoutName);
    const marker = controllerWorktreeMarker({ workspaceRoot: f.root, checkoutName, headSha, baseSha });
    const identity = {
      workspaceRoot: f.root,
      checkoutName,
      jobId: job.id,
      repositoryId: job.repositoryId,
      pullRequestNumber: job.pullRequestNumber,
      headSha,
      baseSha,
      markerDigest: marker.digest,
      claimToken: job.claimToken!,
      ...(job.evidenceEpoch === undefined ? {} : { evidenceEpoch: job.evidenceEpoch }),
    };
    f.repositories.controllerWorktrees.reserve(identity);
    expect(f.repositories.controllerWorktrees.beginMaterialization(identity)).toBeTrue();
    expect(f.repositories.controllerWorktrees.markMaterialized(identity)).toBeTrue();
    await mkdir(path);
    await writeFile(join(path, controllerWorktreeMarkerName), "changed marker\n");
    await writeFile(join(path, "user.txt"), "retained");
    const result = await f.runtime.executeReview(job);
    expect(result.completion?.code).toBe("quality_runtime_failed");
    expect(await Bun.file(join(path, "user.txt")).text()).toBe("retained");
    expect(f.state.qualityCalls).toBe(0);
    expect(f.state.posts).toEqual([]);
  } finally {
    await f.close();
  }
});

test("valid marker never authorizes deletion of dirty user edits", async () => {
  const f = await fixture();
  try {
    const job = await f.claim();
    const checkoutName = `acme-widget-pr7-g${Date.parse(job.requestedAt)}`;
    const path = join(f.root, checkoutName);
    const marker = controllerWorktreeMarker({ workspaceRoot: f.root, checkoutName, headSha, baseSha });
    const identity = {
      workspaceRoot: f.root,
      checkoutName,
      jobId: job.id,
      repositoryId: job.repositoryId,
      pullRequestNumber: job.pullRequestNumber,
      headSha,
      baseSha,
      markerDigest: marker.digest,
      claimToken: job.claimToken!,
      ...(job.evidenceEpoch === undefined ? {} : { evidenceEpoch: job.evidenceEpoch }),
    };
    f.repositories.controllerWorktrees.reserve(identity);
    expect(f.repositories.controllerWorktrees.beginMaterialization(identity)).toBeTrue();
    expect(f.repositories.controllerWorktrees.markMaterialized(identity)).toBeTrue();
    await mkdir(join(path, ".git"), { recursive: true });
    await writeFile(join(path, controllerWorktreeMarkerName), marker.text);
    await writeFile(join(path, "user.txt"), "dirty user edits");
    const result = await f.runtime.executeReview(job);
    expect(result.completion?.code).toBe("quality_runtime_failed");
    expect(await Bun.file(join(path, "user.txt")).text()).toBe("dirty user edits");
    expect(f.state.qualityCalls).toBe(0);
    expect(f.state.posts).toEqual([]);
  } finally {
    await f.close();
  }
});

test("owner checkout is reclaimed only after frozen corpus exists and before analysis", async () => {
  const f = await fixture();
  try {
    f.state.materializeWorktree = true;
    const job = await f.claim();
    const path = join(f.root, `acme-widget-pr7-g${Date.parse(job.requestedAt)}`);
    const result = await f.runtime.executeReview(job);
    expect(result.completion?.code).toBe("publication_confirmed");
    expect(f.state.worktreeCloses).toBe(1);
    expect(f.state.qualityCalls).toBe(1);
    expect(await Bun.file(path).exists()).toBeFalse();
    expect(
      f.repositories.controllerWorktrees.claimOwnerCleanup({
        workspaceRoot: f.root,
        checkoutName: path.slice(f.root.length + 1),
        jobId: job.id,
        repositoryId: job.repositoryId,
        pullRequestNumber: job.pullRequestNumber,
        headSha,
        baseSha,
        markerDigest: controllerWorktreeMarker({
          workspaceRoot: f.root,
          checkoutName: path.slice(f.root.length + 1),
          headSha,
          baseSha,
        }).digest,
        claimToken: job.claimToken!,
        ...(job.evidenceEpoch === undefined ? {} : { evidenceEpoch: job.evidenceEpoch }),
      }),
    ).toBeUndefined();
  } finally {
    await f.close();
  }
});

test("lost owner claim during preparation cleanup retains checkout and forbids analysis or POST", async () => {
  const f = await fixture();
  try {
    f.state.materializeWorktree = true;
    const job = await f.claim();
    const path = join(f.root, `acme-widget-pr7-g${Date.parse(job.requestedAt)}`);
    f.state.afterCorpus = async () => {
      f.database.sqlite.query("UPDATE review_jobs SET claim_token = ? WHERE id = ?").run("revoked", job.id);
    };
    const result = await f.runtime.executeReview(job);
    expect(result.completion?.code).toBe("quality_cleanup_failed");
    expect(await Bun.file(join(path, controllerWorktreeMarkerName)).exists()).toBeTrue();
    expect(f.state.qualityCalls).toBe(0);
    expect(f.state.posts).toEqual([]);
  } finally {
    await f.close();
  }
});

for (const target of ["self", "not_requested", "formal"] as const) {
  test(`host publication selects native exact-head ${target} review after model cleanup`, async () => {
    const f = await fixture();
    try {
      f.state.pr = {
        ...f.state.pr,
        authorLogin: target === "self" ? "reviewer" : "contributor",
        requestedReviewers: target === "not_requested" ? [] : ["reviewer"],
      };
      const result = await f.runtime.executeReview(await f.claim());
      expect(result.completion).toMatchObject({
        kind: "completed_publication",
        code: "publication_confirmed",
        retry: "none",
        phase: "publication",
      });
      expect(f.state.posts).toHaveLength(1);
      expect(f.state.posts[0]).toContain(`event=${target === "formal" ? "APPROVE" : "COMMENT"}`);
      expect(f.state.posts[0]).toContain(`commit_id=${headSha}`);
      expect(f.state.inputs[0]!.productionAdmission!.commentReason).toBe(
        target === "formal" ? undefined : target === "self" ? "self_authored" : "not_requested",
      );
      expect(f.state.remoteReads).toBe(3);
      expect(f.state.qualityCalls).toBe(1);
      for (const key of ["refreshCi", "refreshCiBatch", "discoverOpenPullRequests", "discoverCompletedReviews"])
        expect(key in f.runtime).toBeFalse();
      // This fixture never records actual publication authority or silently heals a job from remote observations.
      expect(f.repositories.listOpenCompletedReviewSnapshots()).toEqual([]);
    } finally {
      await f.close();
    }
  });
}

test.each([
  "wrong_head",
  "wrong_viewer",
  "unmarked",
  "ordinary_comment",
  "exact",
] as const)("native COMMENT reconciliation requires the exact sealed body/head/viewer: %s", async (scenario) => {
  const f = await fixture();
  try {
    f.state.pr = { ...f.state.pr, authorLogin: "reviewer" };
    await f.runtime.executeReview(await f.claim());
    const authority = [...f.quality.authorities.values()][0]!,
      body = buildQualityPublicationBody(authority);
    f.state.records = [
      [
        {
          body: scenario === "unmarked" ? authority.body : body,
          commit_id: scenario === "wrong_head" ? "f".repeat(40) : headSha,
          user: { login: scenario === "wrong_viewer" ? "someone-else" : "reviewer" },
          state: scenario === "ordinary_comment" ? "APPROVED" : "COMMENTED",
        },
      ],
    ];
    const before = f.state.posts.length;
    const observed = await reconcilePublishedVerdict(
      f.gateway,
      "comment_review",
      "APPROVED",
      { owner: "acme", repo: "widget", number: 7, headSha },
      body,
    );
    expect(observed.kind).toBe(scenario === "exact" ? "MATCH" : "NOT_OBSERVED");
    expect(f.state.posts).toHaveLength(before);
  } finally {
    await f.close();
  }
});

test.each([
  "APPROVED",
  "CHANGES_REQUESTED",
] as const)("an external advanced-head %s cannot complete the old claim", async (verdict) => {
  const f = await fixture();
  try {
    f.state.verdict = verdict;
    f.state.afterQuality = async () => {
      f.state.pr = { ...f.state.pr, headRefOid: "f".repeat(40) };
      f.state.remoteReviews = [
        { id: 91, state: verdict, commitId: "f".repeat(40), login: "reviewer", submittedAt: new Date().toISOString() },
      ];
    };
    expect((await f.runtime.executeReview(await f.claim())).completion).toMatchObject({
      kind: "stale_request",
      code: "head_changed",
      retry: "none",
    });
    expect(f.state.posts).toEqual([]);
    expect(f.state.remoteReads).toBe(1);
    expect(f.state.qualityCalls).toBe(1);
    expect(f.repositories.listOpenCompletedReviewSnapshots()).toEqual([]);
  } finally {
    await f.close();
  }
});

test.each([
  "none",
  "current",
  "old_submission",
  "prebaseline",
  "wrong_viewer",
  "comment",
  "unreadable",
] as const)("no-post failure never becomes completion from external evidence: %s", async (scenario) => {
  const f = await fixture();
  try {
    f.state.failure = true;
    f.state.remoteReviews =
      scenario === "none"
        ? []
        : [
            {
              id: 91,
              state: scenario === "comment" ? "COMMENTED" : "APPROVED",
              commitId: headSha,
              login: scenario === "wrong_viewer" ? "other" : "reviewer",
              submittedAt: scenario === "old_submission" ? "2000-01-01T00:00:00.000Z" : new Date().toISOString(),
              body: commentReviewMarker(headSha),
            },
          ];
    if (scenario === "current") {
      const published = f.state.remoteReviews;
      f.state.remoteReviews = [];
      f.state.afterQuality = async () => {
        f.state.remoteReviews = published;
      };
    }
    if (scenario === "unreadable")
      f.gateway.getPullRequestReviews = async () => {
        f.state.remoteReads++;
        throw new Error("Remote baseline unavailable");
      };
    const queued = await f.queue();
    const blocked = scenario === "prebaseline";
    const unreadable = scenario === "unreadable";
    const code = blocked ? "request_not_active" : unreadable ? "quality_runtime_failed" : "quality_review_incomplete";
    expect(
      await runOneReview(f.repositories, async (job) => {
        f.state.jobs.push(job);
        const result = await f.runtime.executeReview(job);
        expect(() => assertReviewCompletion(result.completion!)).not.toThrow();
        expect(result.completion).toMatchObject({
          kind: blocked ? "stale_request" : "runtime_failure",
          code,
          retry: "none",
        });
        expect(result.verdict).toBeUndefined();
        return result;
      }),
    ).toBeTrue();
    expect(
      f.database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(queued.id),
    ).toEqual({ state: blocked ? "CANCELLED" : "FAILED", completion_code: code });
    expect(f.database.sqlite.query("SELECT status, reason FROM review_quality_runs").all()).toEqual(
      blocked || unreadable ? [] : [{ status: "FAILED", reason: "native_failed" }],
    );
    expect(f.database.sqlite.query("SELECT count(*) AS count FROM review_quality_results").get()).toEqual({ count: 0 });
    expect(f.database.sqlite.query("SELECT count(*) AS count FROM review_quality_production_admissions").get()).toEqual(
      { count: blocked || unreadable ? 0 : 1 },
    );
    expect(f.quality.authorities.size).toBe(0);
    expect(f.state.publications).toBe(0);
    expect(f.state.posts).toEqual([]);
    expect(f.state.remoteReads).toBe(1);
    expect(await runOneReview(f.repositories, f.runtime.executeReview)).toBeFalse();
    expect(f.state.qualityCalls).toBe(blocked || unreadable ? 0 : 1);
    expect(f.repositories.listOpenCompletedReviewSnapshots()).toEqual([]);
  } finally {
    await f.close();
  }
});

test.each([
  "head",
  "base",
  "CLOSED",
  "MERGED",
  "description",
  "viewer",
  "draft",
  "target",
  "ci_changed",
  "removed_request",
  "new_request",
  "durable_epoch",
  "revoked_claim",
] as const)("host publication revalidates authority after analysis: %s", async (scenario) => {
  const f = await fixture();
  try {
    const assignment = ["removed_request", "new_request", "durable_epoch"].includes(scenario);
    const job = await f.claim(assignment ? "assignment" : "manual");
    f.state.afterQuality = async () => {
      if (scenario === "head") f.state.pr = { ...f.state.pr, headRefOid: "f".repeat(40) };
      if (scenario === "base") f.state.pr = { ...f.state.pr, baseRefOid: "f".repeat(40) };
      if (scenario === "CLOSED" || scenario === "MERGED") f.state.pr = { ...f.state.pr, state: scenario };
      if (scenario === "description") f.state.pr = { ...f.state.pr, body: "A new security requirement" };
      if (scenario === "viewer") f.state.viewer = "different-viewer";
      if (scenario === "draft") f.state.pr = { ...f.state.pr, isDraft: true };
      if (scenario === "target") f.state.pr = { ...f.state.pr, requestedReviewers: [] };
      if (scenario === "ci_changed") f.state.checks = [check("new-check", "pass")];
      if (scenario === "removed_request") f.state.assigned = false;
      if (scenario === "new_request") f.state.requestAt = new Date(Date.parse(f.state.requestAt) + 1000).toISOString();
      if (scenario === "durable_epoch")
        f.database.sqlite.query("UPDATE review_requests SET request_epoch = ?").run("new-durable-epoch");
      if (scenario === "revoked_claim")
        f.database.sqlite.query("UPDATE review_jobs SET claim_token = ? WHERE id = ?").run("revoked", job.id);
    };
    const code =
      scenario === "head"
        ? "head_changed"
        : scenario === "base"
          ? "base_changed"
          : scenario === "description"
            ? "description_changed"
            : scenario === "viewer" || scenario === "target"
              ? "publication_authority_mismatch"
              : scenario === "ci_changed"
                ? "ci_not_authorized"
                : "request_not_active";
    expect((await f.runtime.executeReview(job)).completion).toMatchObject({
      kind: "stale_request",
      code,
      retry: "none",
    });
    expect(f.state.posts).toEqual([]);
    expect(f.state.fences).toBe(0);
    expect(f.state.qualityCalls).toBe(1);
  } finally {
    await f.close();
  }
});

test.each([
  "internal_report",
  "wrong_verdict",
  "missing_axis",
] as const)("malformed public body cannot pass host publication preflight with a matching digest: %s", async (scenario) => {
  const f = await fixture();
  try {
    const job = await f.claim();
    const readAuthority = f.quality.readPublicationAuthority.bind(f.quality);
    f.quality.readPublicationAuthority = (runId, digest) => {
      const authority = readAuthority(runId, digest);
      if (authority === null) return null;
      const body =
        scenario === "internal_report"
          ? sealedBody
          : scenario === "wrong_verdict"
            ? publicBody("CHANGES_REQUESTED")
            : authority.body.replace(/^\| A5 — .*\n/m, "");
      return { ...authority, body, bodyDigest: sha256Hex(body) };
    };
    expect((await f.runtime.executeReview(job)).completion).toMatchObject({
      kind: "runtime_failure",
      code: "sealed_publication_failed",
      retry: "none",
    });
    expect(f.state.posts).toEqual([]);
    expect(f.state.fences).toBe(0);
    expect(f.state.qualityCalls).toBe(1);
  } finally {
    await f.close();
  }
});

test("changing sealed body bytes cannot pass host publication preflight", async () => {
  const f = await fixture();
  try {
    const job = await f.claim();
    const readAuthority = f.quality.readPublicationAuthority.bind(f.quality);
    f.quality.readPublicationAuthority = (runId, digest) => {
      const authority = readAuthority(runId, digest);
      return authority === null ? null : { ...authority, body: `${authority.body}Unsealed addition` };
    };
    expect((await f.runtime.executeReview(job)).completion).toMatchObject({
      kind: "runtime_failure",
      code: "sealed_publication_failed",
      retry: "none",
    });
    expect(f.state.posts).toEqual([]);
    expect(f.state.fences).toBe(0);
    expect(f.state.qualityCalls).toBe(1);
  } finally {
    await f.close();
  }
});

test.each([
  "claimToken",
  "id",
  "evidenceEpoch",
  "headSha",
  "baseSha",
  "requestEpoch",
  "ciFingerprint",
  "observedDescriptionDigest",
  "projectionDigest",
] as const)("a caller cannot substitute the claimed %s", async (field) => {
  const f = await fixture();
  try {
    const job = await f.claim();
    const result = await f.runtime.executeReview({ ...job, [field]: "f".repeat(field.endsWith("Sha") ? 40 : 64) });
    expect(result.completion?.kind).toBe("runtime_failure");
    expect(result.verdict).toBeUndefined();
    expect(f.state.worktrees).toBe(0);
    expect(f.state.qualityCalls).toBe(0);
    expect(f.state.posts).toEqual([]);
  } finally {
    await f.close();
  }
});

test.each([
  "expired",
  "native_failed",
  "within_budget",
] as const)("original 60-minute claim budget includes preparation: %s", async (scenario) => {
  const f = await fixture();
  try {
    const job = await f.claim(),
      startedAt = Date.now() - (scenario === "expired" ? 61 : 41) * 60_000;
    f.database.sqlite
      .query("UPDATE review_jobs SET started_at = ? WHERE id = ?")
      .run(new Date(startedAt).toISOString(), job.id);
    f.database.sqlite
      .query("UPDATE review_runs SET started_at = ? WHERE id = ?")
      .run(new Date(startedAt).toISOString(), job.claimToken!);
    f.state.failNative = scenario === "native_failed";
    const result = await f.runtime.executeReview(job);
    expect(result.completion).toMatchObject({
      kind: scenario === "within_budget" ? "completed_publication" : "runtime_failure",
      code:
        scenario === "expired"
          ? "review_deadline_expired"
          : scenario === "native_failed"
            ? "quality_runtime_failed"
            : "publication_confirmed",
      retry: "none",
    });
    expect(f.state.qualityCalls).toBe(scenario === "expired" ? 0 : 1);
    expect(f.state.posts).toHaveLength(scenario === "within_budget" ? 1 : 0);
    if (scenario !== "expired") {
      expect(f.state.inputs[0]!.preparationStartedAt).toBe(startedAt);
      expect(f.database.sqlite.query("SELECT started_at, deadline_at, status FROM review_quality_runs").get()).toEqual({
        started_at: startedAt,
        deadline_at: startedAt + 60 * 60_000,
        status: "FAILED",
      });
      expect(f.state.modelCloses).toBe(1);
    }
  } finally {
    await f.close();
  }
});

test("an unreadable exact-head observation after analysis cannot authorize publication", async () => {
  const f = await fixture();
  try {
    const job = await f.claim();
    f.state.afterQuality = async () => {
      f.gateway.getCoherentPullRequestObservation = async () => {
        throw new Error("Current PR unavailable");
      };
    };
    expect((await f.runtime.executeReview(job)).completion).toMatchObject({
      kind: "runtime_failure",
      code: "sealed_publication_failed",
      retry: "none",
    });
    expect(f.state.posts).toEqual([]);
    expect(f.state.qualityCalls).toBe(1);
    expect(f.quality.authorities.size).toBe(1);
  } finally {
    await f.close();
  }
});

test("worker protects both pending preparation and cleanup from the janitor", async () => {
  const f = await fixture();
  const preparing = Promise.withResolvers<void>(),
    releasePreparation = Promise.withResolvers<void>();
  const cleaning = Promise.withResolvers<void>(),
    releaseCleanup = Promise.withResolvers<void>();
  let execution: ReturnType<typeof f.runtime.executeReview> | undefined;
  try {
    const job = await f.claim(),
      name = `acme-widget-pr7-g${Date.parse(job.requestedAt)}`;
    const custodyState = () =>
      f.database.sqlite
        .query<{ state: string }, [string, string]>(
          "SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
        )
        .get(f.root, name)?.state;
    f.state.beforeWorktree = async () => {
      preparing.resolve();
      await releasePreparation.promise;
    };
    f.state.beforeCleanup = async () => {
      cleaning.resolve();
      await releaseCleanup.promise;
    };
    execution = f.runtime.executeReview(job);
    const endedEarly = execution.then(() => {
      throw new Error("Execution ended before the expected workspace gate");
    });
    await Promise.race([preparing.promise, endedEarly]);
    expect(custodyState()).toBe("MATERIALIZING");
    releasePreparation.resolve();
    await Promise.race([cleaning.promise, endedEarly]);
    expect(custodyState()).toBe("REAPING");
    expect(f.state.qualityCalls).toBe(0);
    releaseCleanup.resolve();
    expect((await execution).completion?.kind).toBe("completed_publication");
    expect(custodyState()).toBe("RECLAIMED");
  } finally {
    releasePreparation.resolve();
    releaseCleanup.resolve();
    await execution;
    await f.close();
  }
});

test.each([
  "preparation",
  "worktree_cleanup",
  "model_cleanup",
  "missing_authority",
  "self_disabled",
] as const)("host failures cannot publish and release workspace ownership: %s", async (scenario) => {
  const f = await fixture({ repository: { commentOnSelfReview: scenario !== "self_disabled" } });
  try {
    if (scenario === "self_disabled") f.state.pr = { ...f.state.pr, authorLogin: "reviewer" };
    f.state.failWorktree = scenario === "preparation";
    f.state.failCleanup = scenario === "worktree_cleanup";
    f.state.failModels = scenario === "model_cleanup";
    f.state.missingAuthority = scenario === "missing_authority";
    const job = await f.claim(),
      name = `acme-widget-pr7-g${Date.parse(job.requestedAt)}`;
    const result = await f.runtime.executeReview(job);
    expect(result.completion?.code).toBe(
      scenario === "self_disabled"
        ? "self_review_unpublishable"
        : scenario === "preparation"
          ? "quality_runtime_failed"
          : scenario === "missing_authority"
            ? "sealed_publication_failed"
            : "quality_cleanup_failed",
    );
    expect(result.verdict).toBeUndefined();
    expect(f.state.posts).toEqual([]);
    const custody = f.database.sqlite
      .query<{ state: string }, [string, string]>(
        "SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
      )
      .get(f.root, name);
    expect(custody?.state).toBe(
      scenario === "preparation"
        ? "NEVER_MATERIALIZED"
        : scenario === "worktree_cleanup"
          ? "PRESERVED"
          : scenario === "self_disabled"
            ? undefined
            : "RECLAIMED",
    );
  } finally {
    await f.close();
  }
});

test("production reloads the preset for each explicitly requested analysis and records both metrics", async () => {
  const f = await fixture({ configFile: true });
  try {
    f.state.failure = true;
    for (const preset of ["review-luna", "prxy-cdx-eco"]) {
      await f.writePreset(preset);
      f.state.requestAt = new Date(Date.parse(f.state.requestAt) + 1000).toISOString();
      await f.queue();
      expect(
        await runOneReview(f.repositories, async (job) => {
          f.state.jobs.push(job);
          const result = await f.runtime.executeReview(job);
          expect(result).toMatchObject({ detail: { preset }, completion: { detail: { preset } } });
          return result;
        }),
      ).toBeTrue();
    }
    expect(f.state.inputs.map((input) => input.preset)).toEqual(["review-luna", "prxy-cdx-eco"]);
    expect(f.registry.render()).toContain('parang_preset_runs_total{preset="review-luna"} 1');
    expect(f.registry.render()).toContain('parang_preset_runs_total{preset="prxy-cdx-eco"} 1');
  } finally {
    await f.close();
  }
});

test.each([
  "before_analysis",
  "during_analysis",
] as const)("a preset-only edit preserves admission but never changes a pending analysis: %s", async (scenario) => {
  const f = await fixture({ configFile: true });
  try {
    const job = await f.claim("assignment"),
      epoch = job.evidenceEpoch;
    if (scenario === "before_analysis") await f.writePreset("prxy-cdx-eco");
    else
      f.state.afterQuality = async (input) => {
        expect(input.preset).toBe("review-luna");
        await f.writePreset("prxy-cdx-eco");
      };
    const result = await f.runtime.executeReview(job);
    expect(f.state.inputs[0]!.productionAdmission!.evidenceEpoch).toBe(epoch!);
    expect(f.state.inputs[0]!.preset).toBe(scenario === "before_analysis" ? "prxy-cdx-eco" : "review-luna");
    expect(result.completion?.code).toBe(
      scenario === "before_analysis" ? "publication_confirmed" : "review_config_changed",
    );
    expect(f.state.posts).toHaveLength(scenario === "before_analysis" ? 1 : 0);
    expect(f.state.qualityCalls).toBe(1);
    expect(f.quality.authorities.size).toBe(1);
  } finally {
    await f.close();
  }
});

test.each([
  "malformed",
  "unreadable",
  "policy_changed",
] as const)("invalid execution configuration never falls back to a stale preset: %s", async (scenario) => {
  const f = await fixture({ configFile: true });
  try {
    const job = await f.claim(),
      reads = f.state.prReads;
    if (scenario === "malformed") await writeFile(f.configPath, '{"gjc":');
    else if (scenario === "unreadable") await rm(f.configPath);
    else
      await writeFile(
        f.configPath,
        JSON.stringify({ providers: { github: {} }, repositories: [{ ...configured, requirePassedCi: true }] }),
      );
    const result = await f.runtime.executeReview(job);
    expect(result.completion?.code).toBe(
      scenario === "policy_changed" ? "review_config_changed" : "quality_runtime_failed",
    );
    expect(f.state.prReads).toBe(reads);
    expect(f.state.worktrees).toBe(0);
    expect(f.state.qualityCalls).toBe(0);
  } finally {
    await f.close();
  }
});

for (const running of [false, true])
  for (const scenario of ["needs-human", "marked", "ordinary", "removed_request", "manual"] as const) {
    test(`CI admission and execution agree for ${scenario} ${running ? "running" : "failed"} checks`, async () => {
      const f = await fixture({ repository: { requirePassedCi: true } });
      try {
        const passed = check("CI", "pass"),
          adverse = {
            ...check(
              scenario === "needs-human" || scenario === "removed_request" ? "needs-human" : "contract",
              running ? "pending" : "fail",
              running,
            ),
            ...(scenario === "marked" ? { needsHuman: true } : {}),
          };
        f.state.checks = scenario === "ordinary" ? [passed] : [passed, adverse];
        const job = await f.claim(scenario === "manual" ? "manual" : "assignment");
        f.state.checks = [passed, adverse];
        const ignored = isNeedsHuman(adverse),
          expected = { status: ignored ? "PASSED" : running ? "PENDING" : "FAILED", running: !ignored && running };
        expect(await f.control.refreshCi(f.repository, 7, headSha)).toMatchObject(expected);
        expect(
          (await f.control.refreshCiBatch!(f.repository, [{ pullRequestNumber: 7, headSha }])).get(`7:${headSha}`),
        ).toMatchObject(expected);
        if (scenario === "removed_request") f.state.assigned = false;
        const result = await f.runtime.executeReview(job),
          launch = scenario !== "ordinary" && scenario !== "removed_request";
        expect(result.completion?.code).toBe(
          launch
            ? "publication_confirmed"
            : scenario === "removed_request"
              ? "request_not_active"
              : running
                ? "ci_running"
                : "ci_not_authorized",
        );
        expect(f.state.qualityCalls).toBe(launch ? 1 : 0);
        expect(f.state.worktrees).toBe(launch ? 1 : 0);
        expect(f.state.posts).toHaveLength(launch ? 1 : 0);
        if (launch)
          expect(f.state.inputs[0]!.productionAdmission!.ciFingerprint).toBe(
            ciAuthorizationFingerprint(
              f.repository,
              headSha,
              baseSha,
              f.state.checks.filter((item) => !isNeedsHuman(item)),
            ),
          );
      } finally {
        await f.close();
      }
    });
  }

test("a drifting PR does not prevent the remaining CI batch from refreshing", async () => {
  const f = await fixture();
  try {
    f.gateway.getCoherentPullRequestObservation = async (pr) => {
      if (pr.number === 7) throw new CoherentPullRequestObservationError("expected_head_mismatch");
      return {
        pullRequest: { ...initialPr, number: 8 },
        checks: [],
        description: createDescriptionObservationV1({ title: initialPr.title, body: initialPr.body }),
      };
    };
    const batch = await f.control.refreshCiBatch!(f.repository, [
      { pullRequestNumber: 7, headSha },
      { pullRequestNumber: 8, headSha },
    ]);
    expect(batch.get(`7:${headSha}`)).toBeUndefined();
    expect(batch.get(`8:${headSha}`)).toMatchObject({ pullRequestNumber: 8, headSha });
  } finally {
    await f.close();
  }
});

test.each([
  "pending",
  "fail",
  "pass",
] as const)("batch %s preserves policy recovery and consumed/fresh request lifetime without remote completion authority", async (bucket) => {
  const f = await fixture();
  try {
    f.state.checks = [check("CI", bucket)];
    f.state.failure = true;
    f.repositories.upsertReviewRequest({
      repositoryId: f.repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: f.state.requestAt,
    });
    const observation = (await f.control.refreshCiBatch!(f.repository, [{ pullRequestNumber: 7, headSha }])).get(
      `7:${headSha}`,
    )!;
    expect(observation.policyDigest).toBe(gjcReviewPolicyDigest());
    expect(observation.policyDigest).toBe((await f.control.refreshCi(f.repository, 7, headSha))!.policyDigest);
    expect(await f.control.discoverOpenPullRequests!(f.repository)).toMatchObject([
      { policyDigest: observation.policyDigest },
    ]);
    const poisoned = processCiObservation(f.repositories, { ...observation, policyDigest: "c".repeat(64) })!;
    expect(
      await runOneReview(f.repositories, async (job) => {
        f.state.jobs.push(job);
        return f.runtime.executeReview(job);
      }),
    ).toBeTrue();
    expect(
      f.database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(poisoned.id),
    ).toEqual({ state: "CANCELLED", completion_code: "controller_policy_changed" });
    expect(f.state.qualityCalls).toBe(0);
    const recovered = processCiObservation(f.repositories, observation);
    expect(recovered).toMatchObject({ id: poisoned.id, state: "QUEUED", policyDigest: observation.policyDigest });
    expect(recovered?.evidenceEpoch).not.toBe(poisoned.evidenceEpoch);
    expect(
      await runOneReview(f.repositories, async (job) => {
        f.state.jobs.push(job);
        return f.runtime.executeReview(job);
      }),
    ).toBeTrue();
    expect(f.state.qualityCalls).toBe(1);
    expect(
      f.database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(poisoned.id),
    ).toEqual({ state: "FAILED", completion_code: "quality_review_incomplete" });
    const completed = {
      repositoryId: f.repository.id,
      pullRequestNumber: 7,
      headSha,
      status: "RESOLVED" as const,
      reviewState: "APPROVED" as const,
      submittedAt: new Date().toISOString(),
    };
    f.repositories.recordCompletedReviewSnapshot(completed);
    expect(f.database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(poisoned.id)).not.toEqual({
      state: "COMPLETED",
    });
    expect(f.repositories.listOpenReviewRequests(f.repository.id)).toEqual([]);
    f.repositories.upsertReviewRequest({
      repositoryId: f.repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: f.state.requestAt,
    });
    for (const status of ["PENDING", "FAILED", "PASSED"] as const) {
      processCiObservation(f.repositories, { ...observation, status, ciFingerprint: "f".repeat(64) });
      expect(f.repositories.claimNextReviewJob()).toBeNull();
    }
    f.database.sqlite.query("UPDATE review_jobs SET state = 'QUEUED' WHERE id = ?").run(poisoned.id);
    expect(f.repositories.claimNextReviewJob()).toBeNull();
    f.database.sqlite
      .query("UPDATE review_jobs SET state = 'CANCELLED', completion_code = 'request_not_active' WHERE id = ?")
      .run(poisoned.id);
    f.repositories.recordCompletedReviewSnapshot(completed);
    expect(f.database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(poisoned.id)).toEqual({
      state: "CANCELLED",
    });
    const nextRequest = new Date(Date.parse(completed.submittedAt) + 1000).toISOString();
    f.repositories.upsertReviewRequest({
      repositoryId: f.repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: nextRequest,
    });
    expect(processCiObservation(f.repositories, { ...observation, reviewRequestAt: nextRequest })?.state).toBe(
      "QUEUED",
    );
    f.repositories.recordCompletedReviewSnapshot(completed);
    expect(f.repositories.listOpenReviewRequests(f.repository.id)).toHaveLength(1);
    expect(f.repositories.claimNextReviewJob()).toMatchObject({ state: "RUNNING", requestEpoch: nextRequest });
  } finally {
    await f.close();
  }
});

const manualHistoryCases = [
  "formal",
  "comment",
  "other_head",
  "other_viewer",
  "invalid_timestamp",
  "invalid_comment_timestamp",
  "dismissed",
  "pending",
  "unmarked_comment",
  "unauthorized_comment",
  "older_review",
  "same_second",
  "invalid_epoch",
] as const;
for (const phase of ["admission", "before_post"] as const) {
  test.each([...manualHistoryCases])(`manual effective review guard ${phase}: %s`, async (scenario) => {
    const f = await fixture();
    try {
      const epoch = "2026-09-01T12:00:01.750Z";
      f.state.requestAt = epoch;
      f.state.assigned = false;
      const commentMode = ["comment", "invalid_comment_timestamp", "unmarked_comment"].includes(scenario);
      f.state.pr = {
        ...f.state.pr,
        authorLogin: commentMode ? "reviewer" : "contributor",
        requestedReviewers: commentMode ? [] : ["reviewer"],
      };
      const submittedAt =
        scenario === "older_review"
          ? "2026-09-01T12:00:00.999Z"
          : scenario === "same_second"
            ? "2026-09-01T12:00:01.000Z"
            : scenario === "invalid_timestamp" || scenario === "invalid_comment_timestamp"
              ? "invalid"
              : "2026-09-01T12:00:02.000Z";
      const review: PullRequestReview = {
        id: 91,
        state:
          scenario === "pending"
            ? "PENDING"
            : commentMode || scenario === "unauthorized_comment"
              ? "COMMENTED"
              : "APPROVED",
        commitId: scenario === "other_head" ? "f".repeat(40) : headSha,
        login: scenario === "other_viewer" ? "other" : "reviewer",
        submittedAt,
        body: scenario === "unmarked_comment" ? "Ordinary discussion" : `Review\n${commentReviewMarker(headSha)}`,
      };
      const history =
        scenario === "dismissed"
          ? [review, { ...review, id: 92, state: "DISMISSED", submittedAt: "2026-09-01T12:00:03.000Z" }]
          : [review];
      const job = await f.claim("manual");
      if (phase === "admission") f.state.remoteReviews = scenario === "invalid_epoch" ? [] : history;
      else
        f.state.afterQuality = async () => {
          f.state.remoteReviews = scenario === "invalid_epoch" ? [] : history;
          // A later observed request must not rebase this admitted manual request.
          f.state.requestAt = "2026-09-01T12:00:04.000Z";
        };
      if (scenario === "invalid_epoch") {
        if (phase === "admission") f.state.jobs[f.state.jobs.length - 1] = { ...job, requestEpoch: "invalid" };
        else
          f.state.afterQuality = async (input) => {
            input.productionAdmission!.manualRequestEpoch = "invalid";
          };
      }
      const result = await f.runtime.executeReview(
        scenario === "invalid_epoch" && phase === "admission" ? { ...job, requestEpoch: "invalid" } : job,
      );
      expect(() => assertReviewCompletion(result.completion!)).not.toThrow();
      const invalid = ["invalid_timestamp", "invalid_comment_timestamp", "invalid_epoch"].includes(scenario);
      const blocked = invalid || ["formal", "comment", "same_second"].includes(scenario);
      if (blocked) {
        expect(result.verdict).toBeUndefined();
        expect(result.completion?.kind).not.toBe("completed_publication");
        if (!invalid)
          expect(result.completion).toMatchObject({ kind: "stale_request", code: "request_not_active", retry: "none" });
        expect(f.state.posts).toHaveLength(0);
        expect(f.state.qualityCalls).toBe(phase === "admission" ? 0 : 1);
      } else {
        expect(result.completion?.kind).toBe("completed_publication");
        expect(f.state.posts).toHaveLength(1);
        expect(f.state.qualityCalls).toBe(1);
      }
      if (phase === "before_post" && scenario !== "invalid_epoch")
        expect(f.state.inputs[0]!.productionAdmission!.manualRequestEpoch).toBe(epoch);
      expect(f.state.remoteReads).toBeGreaterThanOrEqual(scenario === "invalid_epoch" ? 0 : 1);
    } finally {
      await f.close();
    }
  });
}

test("manual pre-POST guard refuses an unfenced remote review with the exact pending body and marker", async () => {
  const f = await fixture();
  try {
    const job = await f.claim("manual");
    f.state.beforePublication = async (body) => {
      f.state.remoteReviews = [
        {
          id: 99,
          state: "APPROVED",
          commitId: headSha,
          login: "reviewer",
          submittedAt: new Date().toISOString(),
          body,
        },
      ];
    };
    const result = await f.runtime.executeReview(job);
    expect(result.completion).toMatchObject({ kind: "stale_request", code: "request_not_active", retry: "none" });
    expect(f.state.posts).toEqual([]);
    expect(f.state.fences).toBe(0);
    expect(f.repositories.confirmations.size).toBe(0);
    expect(f.state.qualityCalls).toBe(1);
  } finally {
    await f.close();
  }
});

test("claimed CI-running execution is a valid terminal completion and never receives a fresh analysis budget", async () => {
  const f = await fixture({ repository: { requirePassedCi: true } });
  try {
    f.state.checks = [check("CI", "pass")];
    const queued = await f.queue("assignment");
    expect(
      await runOneReview(f.repositories, async (job) => {
        f.state.jobs.push(job);
        f.state.checks = [check("CI", "pending", true)];
        const result = await f.runtime.executeReview(job);
        expect(result.completion).toMatchObject({ kind: "ci_running", code: "ci_running", retry: "defer" });
        expect(() => assertReviewCompletion(result.completion!)).not.toThrow();
        return result;
      }),
    ).toBeTrue();
    expect(
      f.database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(queued.id),
    ).toEqual({ state: "CANCELLED", completion_code: "ci_running" });
    expect(
      f.database.sqlite
        .query("SELECT state, outcome_kind, outcome_code FROM review_runs WHERE job_id = ?")
        .get(queued.id),
    ).toEqual({ state: "CANCELLED", outcome_kind: "ci_running", outcome_code: "ci_running" });
    expect(f.state.qualityCalls).toBe(0);
    expect(f.state.worktrees).toBe(0);
    expect(await runOneReview(f.repositories, f.runtime.executeReview)).toBeFalse();
  } finally {
    await f.close();
  }
});
