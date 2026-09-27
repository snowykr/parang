import { expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { canonicalJsonSha256, sha256Hex } from "../src/contracts/canonical.js";
import type { GhGateway, PullRequestCheck } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import type { CommandRequest } from "../src/github-user/types.js";
import {
  buildQualityPublicationBody,
  publishedQualityAuthoritySchema,
  type PublishedQualityAuthority,
  type QualityProductionAdmission,
} from "../src/review/review-publication-authority.js";
import { createProductionReviewWorkerRuntime, type ProductionRuntimeOptions } from "../src/runtime/production.js";
import { ciAuthorizationFingerprint } from "../src/runtime/production-command.js";
import { controllerWorktreeMarker } from "../src/runtime/gjc-controller-worktree.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import type { QualityTestReviewInput, QualityTestReviewOutput } from "../src/runtime/quality-test-runner.js";
import type {
  AuthorizedControllerWorktreeReclaim,
  ControllerWorktreeCustodyIdentity,
  ControllerWorktreeCustodyState,
} from "../src/storage/controller-worktree-custody.js";
import type { ReviewQualityStore } from "../src/storage/review-quality-store.js";
import { assertReviewCompletion } from "../src/storage/repository-types.js";
import {
  makeDescriptionSnapshotKey,
  publicationActionKeyV2,
  publicationIdentityDigestV2,
  publicationMarkerV2,
  type PublicationActionStateV2,
  type PublicationReconciliationWorkItem,
  type Repositories,
  type ReviewJob,
} from "../src/storage/repositories.js";

const head = "a".repeat(40),
  base = "b".repeat(40),
  mergeBase = "c".repeat(40);
const runtimeDigest = "d".repeat(64),
  sealDigest = "e".repeat(64),
  snapshotDigest = "f".repeat(64);
const runId = "22222222-2222-4222-8222-222222222222";
const requestEpoch = "2026-09-01T00:00:00.000Z";
const body = `# **Verdict**

**CHANGES_REQUESTED**

## **Summary**

The host fixture review identified one blocking contract violation.

## **Findings / Required Changes**

1. **[P1] Preserve the complete finding** — src/review.ts:1
   - Failure: Publication drops the required finding details.
   - Required change: Retain the complete sealed finding.

## **CI / Verification**

- Host orchestration fixture only; no PR code was executed.

## **Axis Coverage**

| **Axis** | **Verdict** | **Coverage** |
|---|---|---|
| A1 — Intent / Policy / Contract | CHANGES_REQUESTED | Publication contract requires finding 1. |
| A2 — Architecture / Correctness / Failure | APPROVED | No additional correctness findings. |
| A3 — Security / Privacy / Trust | APPROVED | No additional trust findings. |
| A4 — Verification / Tests / CI | APPROVED | Host orchestration evidence reviewed. |
| A5 — Context / Compatibility / Platform | APPROVED | No additional compatibility findings. |
`;
const configured = {
  id: "quality-production",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  requirePassedCi: false,
  requiredCiChecks: [],
  commentOnSelfReview: true,
};
const initialPr = {
  number: 7,
  headRefOid: head,
  baseRefOid: base,
  baseRefName: "main",
  title: "Bounded production fixture",
  body: "Host-only fixture",
  authorLogin: "contributor",
  requestedReviewers: ["reviewer"],
  state: "OPEN" as const,
  isDraft: false,
  mergeable: "MERGEABLE" as const,
};

type Scenario =
  | "formal"
  | "self"
  | "not_requested"
  | "missing_runtime"
  | "expired"
  | "coherent_base"
  | "coherent_draft"
  | "assignment_ci_running"
  | "manual_ci_running"
  | "manual_ci_changed"
  | "analysis_failed"
  | "cleanup_failed"
  | "viewer_changed"
  | "target_changed"
  | "description_changed"
  | "ci_changed"
  | "deferred"
  | "deferred_without_intent"
  | "ambiguous"
  | "throw_confirmed"
  | "throw_fenced"
  | "throw_without_intent";

function parsedAuthority(input: unknown): PublishedQualityAuthority {
  const parsed = publishedQualityAuthoritySchema.parse(input);
  const { requestEpoch, ciFingerprint, ...identity } = parsed.identity;
  return {
    ...parsed,
    identity: {
      ...identity,
      ...(requestEpoch === undefined ? {} : { requestEpoch }),
      ...(ciFingerprint === undefined ? {} : { ciFingerprint }),
    },
  };
}

/** Host orchestration seams only: no model, SDK session, checkout command, SQLite connection or GitHub request is executed. */
async function exercise(scenario: Scenario): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "parang-production-host-fixture-"));
  const modelDirectory = join(directory, "model-config");
  await mkdir(modelDirectory, { mode: 0o700 });
  await writeFile(join(modelDirectory, "models.yml"), "fixture: explicit-model-only-config\n", { mode: 0o600 });
  const config = { providers: { github: {} }, repositories: [configured], gjc: { preset: "fixture-preset" } };
  const policyDigest = gjcReviewPolicyDigest();
  const repository = {
    ...configured,
    reviewConfigId: policyReviewConfigId(configured, config.providers),
    policyDigest,
  };
  const description = createDescriptionObservationV1({ title: initialPr.title, body: initialPr.body });
  const startedAt = Date.now() - (scenario === "expired" ? 61 * 60_000 : 4 * 60_000);
  const manual = scenario !== "assignment_ci_running";
  const checks: PullRequestCheck[] =
    scenario === "assignment_ci_running" || scenario === "manual_ci_running"
      ? [{ name: "build", workflow: null, state: "IN_PROGRESS", bucket: "pending", running: true, link: null }]
      : [];
  const job: ReviewJob = {
    id: "job-fixture",
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha: head,
    baseSha: base,
    reviewConfigId: repository.reviewConfigId,
    policyDigest,
    evidenceEpoch: "1".repeat(64),
    claimToken: "claim-fixture",
    state: "RUNNING",
    requestAuthority: manual ? "manual" : "assignment",
    requestEpoch,
    requestedAt: "2026-09-01T00:00:00.000Z",
    priority: 0,
    ciFingerprint: ciAuthorizationFingerprint(repository, head, base, checks),
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
  };
  const current = {
    ...initialPr,
    requestedReviewers: scenario === "not_requested" ? ["someone-else"] : ["reviewer"],
    authorLogin: scenario === "self" ? "reviewer" : "contributor",
  };
  let coherentReads = 0,
    qualityCalls = 0,
    publicationCalls = 0,
    modelCloses = 0,
    worktreeCloses = 0;
  let preparedPath: string | undefined;
  let corpusSignal: AbortSignal | undefined;
  let corpusDeadline: number | undefined;
  let sealed: PublishedQualityAuthority | undefined;
  let admission: QualityProductionAdmission | undefined;
  let passedInput: QualityTestReviewInput | undefined;
  let durableState: PublicationActionStateV2 | undefined;
  const commands: CommandRequest[] = [];
  const checkoutName = `${repository.owner}-${repository.name}-pr${job.pullRequestNumber}-g${Date.parse(job.requestedAt)}`;
  const expectedCustody: ControllerWorktreeCustodyIdentity = {
    workspaceRoot: directory,
    checkoutName,
    jobId: job.id,
    repositoryId: repository.id,
    pullRequestNumber: job.pullRequestNumber,
    headSha: head,
    baseSha: base,
    markerDigest: controllerWorktreeMarker({ workspaceRoot: directory, checkoutName, headSha: head, baseSha: base })
      .digest,
    claimToken: job.claimToken!,
    evidenceEpoch: job.evidenceEpoch!,
  };
  let custodyState: ControllerWorktreeCustodyState | undefined;
  let cleanupAuthority: AuthorizedControllerWorktreeReclaim | undefined;
  const custodyEvents: string[] = [];
  const assertCustodyIdentity = (identity: ControllerWorktreeCustodyIdentity) => {
    expect(identity).toEqual(expectedCustody);
    expect(job.state).toBe("RUNNING");
  };
  const assertReapingIdentity = (workspaceRoot: string, name: string, quarantineName: string) => {
    if (!cleanupAuthority) throw new Error("Expected issued reaping authority");
    expect({ workspaceRoot, name, quarantineName }).toEqual({
      workspaceRoot: directory,
      name: checkoutName,
      quarantineName: cleanupAuthority.quarantineName,
    });
    expect(custodyState).toBe("REAPING");
  };
  const controllerWorktrees = {
    reserve(identity: ControllerWorktreeCustodyIdentity) {
      assertCustodyIdentity(identity);
      expect(custodyState).toBeUndefined();
      custodyState = "RESERVED";
      custodyEvents.push("reserve");
      return "new" as const;
    },
    beginMaterialization(identity: ControllerWorktreeCustodyIdentity) {
      assertCustodyIdentity(identity);
      expect(custodyState).toBe("RESERVED");
      custodyState = "MATERIALIZING";
      custodyEvents.push("beginMaterialization");
      return true;
    },
    markMaterialized(identity: ControllerWorktreeCustodyIdentity) {
      assertCustodyIdentity(identity);
      expect(custodyState).toBe("MATERIALIZING");
      custodyState = "MATERIALIZED";
      custodyEvents.push("markMaterialized");
      return true;
    },
    claimOwnerCleanup(identity: ControllerWorktreeCustodyIdentity) {
      assertCustodyIdentity(identity);
      expect(custodyState).toBe("MATERIALIZED");
      const authority = {
        workspaceRoot: directory,
        checkoutName,
        quarantineName: `.reaping-${checkoutName}-11111111-1111-4111-8111-111111111111`,
        headSha: head,
        baseSha: base,
        markerDigest: expectedCustody.markerDigest,
      };
      cleanupAuthority = authority;
      custodyState = "REAPING";
      custodyEvents.push("claimOwnerCleanup");
      return authority;
    },
    markReclaimed(workspaceRoot: string, name: string, quarantineName: string) {
      assertReapingIdentity(workspaceRoot, name, quarantineName);
      expect(worktreeCloses).toBe(1);
      custodyState = "RECLAIMED";
      custodyEvents.push("markReclaimed");
      return true;
    },
    markPreserved(workspaceRoot: string, name: string, quarantineName: string) {
      assertReapingIdentity(workspaceRoot, name, quarantineName);
      custodyState = "PRESERVED";
      custodyEvents.push("markPreserved");
      return true;
    },
    preserveOccupied(identity: ControllerWorktreeCustodyIdentity) {
      assertCustodyIdentity(identity);
      if (!custodyState) throw new Error("Expected reserved or materializing custody");
      expect(["RESERVED", "MATERIALIZING"]).toContain(custodyState);
      custodyState = "PRESERVED";
      custodyEvents.push("preserveOccupied");
      return true;
    },
    markMaterializationFailed(identity: ControllerWorktreeCustodyIdentity, occupied: boolean) {
      assertCustodyIdentity(identity);
      expect(custodyState).toBe("MATERIALIZING");
      custodyState = occupied ? "QUARANTINED" : "NEVER_MATERIALIZED";
      custodyEvents.push("markMaterializationFailed");
      return true;
    },
    preserveIncomplete(workspaceRoot: string, name: string) {
      expect(workspaceRoot).toBe(directory);
      expect(name).toBe(checkoutName);
      if (!custodyState) throw new Error("Expected incomplete custody");
      expect(["MATERIALIZING", "QUARANTINED", "NEVER_MATERIALIZED"]).toContain(custodyState);
      custodyState = "PRESERVED";
      custodyEvents.push("preserveIncomplete");
      return true;
    },
  };
  const qualityStore = {
    readProductionAdmission: () => admission ?? null,
    readPublicationAuthority(id: string, digest: string) {
      expect(id).toBe(runId);
      expect(digest).toBe(sealDigest);
      return sealed ?? null;
    },
  } as unknown as ReviewQualityStore;
  const repositories = {
    controllerWorktrees,
    recordGitHubIdentity() {},
    getEnabledRepository: () => repository,
    getQualityReviewStore: () => qualityStore,
    getQualityReviewClaim(received: ReviewJob) {
      expect(received).toBe(job);
      return { startedAt };
    },
    materializePublicationIntentV2(input: { body: string }) {
      expect(input.body).toBe(buildQualityPublicationBody(sealed!));
      expect(modelCloses).toBe(1);
      durableState = "PENDING";
      return { intentId: "intent-fixture", actionId: "action-fixture", identityDigest: "4".repeat(64) };
    },
    getQualityPublicationState(id: string, digest: string) {
      expect(id).toBe(runId);
      expect(digest).toBe(sealDigest);
      return durableState ? { state: durableState, intentId: "intent-fixture", actionId: "action-fixture" } : null;
    },
    retireQualityPublicationWork() {
      durableState = "RELEASED";
      return true;
    },
    listOpenReviewRequests: () => [{ pullRequestNumber: 7, headSha: head, requestEpoch }],
    appendAudit() {},
  } as unknown as Repositories;
  const gateway = {
    verifyUser: async () => ({
      login: qualityCalls > 0 && scenario === "viewer_changed" ? "other-viewer" : "reviewer",
    }),
    getPullRequest: async () => current,
    getCoherentPullRequestObservation: async () => {
      coherentReads++;
      const changed = qualityCalls > 0;
      const pr = {
        ...current,
        ...(scenario === "coherent_base" ? { baseRefOid: "9".repeat(40) } : {}),
        ...(scenario === "coherent_draft" ? { isDraft: true } : {}),
        ...(changed && scenario === "target_changed" ? { requestedReviewers: [] } : {}),
        ...(changed && scenario === "description_changed" ? { body: "Changed after seal" } : {}),
      };
      return {
        pullRequest: pr,
        description: createDescriptionObservationV1({ title: pr.title, body: pr.body }),
        checks:
          changed && ["ci_changed", "manual_ci_changed"].includes(scenario)
            ? [{ name: "new-check", state: "SUCCESS", bucket: "pass", running: false, link: null }]
            : checks,
      };
    },
    listReviewRequestedPullRequests: async () => [{ number: 7, headSha: head, requestedReviewers: ["reviewer"] }],
    getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt: requestEpoch }],
    getPullRequestReviews: async () => [],
    run: async () => {
      throw new Error("No GitHub operation is permitted in the host fixture");
    },
  } as unknown as GhGateway;
  const model = {
    provider: "fixture-provider",
    model: {
      id: "fixture-model",
      name: "Fixture",
      api: "openai-responses",
      reasoning: false,
      input: ["text" as const],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 8_192,
    },
  };
  const profiles = {
    profiles: {
      "fixture-preset": {
        required_providers: [model.provider],
        model_mapping: {
          default: "fixture-provider/fixture-model",
          executor: "fixture-provider/fixture-model",
          architect: "fixture-provider/fixture-model",
          planner: "fixture-provider/fixture-model",
          critic: "fixture-provider/fixture-model",
        },
      },
    },
  };
  const seams: NonNullable<ProductionRuntimeOptions["seams"]> = {
    gateway,
    createWorktree: async (input) => {
      expect(input.credential.token).toBe("HOST_PUBLISHER_SECRET");
      expect(input).toMatchObject({
        workspaceRoot: directory,
        repository: { owner: repository.owner, name: repository.name },
        pullRequestNumber: job.pullRequestNumber,
        generation: Date.parse(job.requestedAt),
        headSha: head,
        baseSha: base,
      });
      expect(custodyState).toBe("MATERIALIZING");
      return {
        path: join(directory, checkoutName),
        cleanup: async () => {
          expect(custodyState).toBe("REAPING");
          expect(cleanupAuthority).toMatchObject({
            workspaceRoot: directory,
            checkoutName,
            headSha: head,
            baseSha: base,
            markerDigest: expectedCustody.markerDigest,
          });
          worktreeCloses++;
        },
      };
    },
    createFrozenCorpus: async (input) => {
      corpusSignal = input.signal;
      corpusDeadline = input.deadlineMs;
      expect(input.sourceRepository).toBe(join(directory, checkoutName));
      expect(custodyState).toBe("MATERIALIZED");
      expect(input.signal).toBeDefined();
      expect(input.deadlineMs).toBe(startedAt + 60 * 60_000);
      expect(input).toMatchObject({
        repositoryId: repository.id,
        headSha: head,
        baseSha: base,
        mergeBaseSha: mergeBase,
        ci: { head, checks },
        pullRequest: {
          number: 7,
          title: initialPr.title,
          body: initialPr.body,
          observedDescriptionDigest: description.observedDescriptionDigest,
          projectionDigest: description.projection.projectionDigest,
          intentProjection: description.projection,
        },
      });
      preparedPath = input.destinationDirectory;
      const corpusDirectory = join(preparedPath, "frozen-review-fixture");
      await mkdir(corpusDirectory, { mode: 0o700 });
      return {
        version: 1,
        repositoryId: repository.id,
        headSha: head,
        baseSha: base,
        mergeBaseSha: mergeBase,
        staticCI: input.ci,
        objectIds: [head, base, mergeBase],
        corpusDirectory,
        gitDirectory: join(corpusDirectory, "objects.git"),
        manifestPath: join(corpusDirectory, "manifest.json"),
        manifestDigest: "2".repeat(64),
      };
    },
    openProfileHost: async (state, yaml, preset) => {
      expect(state).toBe(preparedPath!);
      expect((await lstat(state)).mode & 0o777).toBe(0o700);
      expect(yaml).toBe("fixture: explicit-model-only-config\n");
      expect(preset).toBe("fixture-preset");
      let closed = false;
      return {
        models: [model],
        defaultModel: { provider: model.provider, id: model.model.id },
        profiles,
        modelConfigurationDigest: sha256Hex(yaml),
        invoke() {
          throw new Error("No model invocation in host orchestration fixture");
        },
        async close() {
          if (!closed) {
            modelCloses++;
            closed = true;
          }
          if (scenario === "cleanup_failed") throw new Error("Injected model cleanup failure");
        },
      };
    },
    runQualityReview: async (input) => {
      qualityCalls++;
      passedInput = input;
      expect(input.signal).toBe(corpusSignal);
      expect(input.signal).toBeDefined();
      expect(input.signal!.aborted).toBeFalse();
      expect(corpusDeadline).toBe(startedAt + 60 * 60_000);
      admission = input.productionAdmission!;
      expect(input).toMatchObject({
        store: qualityStore,
        mode: "improved",
        preparationStartedAt: startedAt,
        scope: ["entire admitted PR and all affected consumers"],
        preset: "fixture-preset",
      });
      expect(admission).toMatchObject({
        jobId: job.id,
        jobClaimToken: job.claimToken,
        evidenceEpoch: job.evidenceEpoch,
        claimStartedAt: startedAt,
        runtimeDigest,
        profileDigest: canonicalJsonSha256(profiles),
        requestedPreset: "fixture-preset",
      });
      expect(Date.now() - input.preparationStartedAt!).toBeGreaterThan(3 * 60_000);
      expect(input).not.toHaveProperty("githubToken");
      expect(input).not.toHaveProperty("environment");
      expect(input).not.toHaveProperty("runner");
      expect(JSON.stringify(input.models)).not.toContain("HOST_PUBLISHER_SECRET");
      await input.closeModelHost!();
      const failed = scenario === "analysis_failed";
      if (!failed) {
        sealed = parsedAuthority({
          qualityRunId: runId,
          sealDigest,
          snapshotDigest,
          admissionDigest: "3".repeat(64),
          body,
          bodyDigest: sha256Hex(body),
          publicationTarget: admission.publicationTarget,
          viewerLogin: admission.admittedViewerLogin,
          ...(admission.commentReason === undefined ? {} : { commentReason: admission.commentReason }),
          owner: { jobId: job.id, jobClaimToken: job.claimToken!, jobEpoch: job.evidenceEpoch! },
          identity: {
            channel: "review",
            repositoryId: repository.id,
            pullRequestNumber: 7,
            headSha: head,
            baseSha: base,
            verdict: "CHANGES_REQUESTED",
            evidenceEpoch: job.evidenceEpoch,
            requestEpoch,
            ciFingerprint: job.ciFingerprint,
            reviewConfigId: job.reviewConfigId,
            policyDigest,
            ...admission.description,
          },
        });
      }
      // Deliberately a host seam, not fabricated SDK/native lineage. The runner's actual SDK tests cover its seal.
      return {
        run: {
          runId,
          status: failed ? "FAILED" : "SEALED_NO_POST",
          reason: failed ? "fixture analysis incomplete" : null,
        },
        result: failed ? null : { runId, digest: sealDigest },
      } as QualityTestReviewOutput;
    },
    publishReview: async (verdict, input) => {
      publicationCalls++;
      expect(verdict).toBe("CHANGES_REQUESTED");
      expect(input.channel).toBe("review");
      if (input.channel !== "review") throw new Error("Expected review publication");
      expect(modelCloses).toBe(1);
      expect(worktreeCloses).toBe(1);
      expect(await Bun.file(join(preparedPath!, "model-auth.db")).exists()).toBeFalse();
      expect(input.sourceQualityRunId).toBe(runId);
      expect(input.sourceSealDigest).toBe(sealDigest);
      expect(input.sourceAuthority).toEqual(sealed!);
      expect(input.body).toBe(buildQualityPublicationBody(sealed!));
      expect(input.body.startsWith(body)).toBeTrue();
      if (!(await input.isCurrent())) return { kind: "stale", code: (await input.currentDisposition!())! };
      expect(await input.verifyMutationTarget()).toBe(sealed!.publicationTarget);
      if (scenario === "deferred") {
        durableState = "DEFERRED";
        return { kind: "deferred", code: "publication_prepost_transient" };
      }
      if (scenario === "deferred_without_intent") return { kind: "deferred", code: "publication_prepost_transient" };
      if (scenario === "ambiguous") {
        durableState = "AMBIGUOUS";
        return { kind: "ambiguous", code: "publication_ambiguous", error: new Error("POST outcome unknown") };
      }
      if (scenario.startsWith("throw_")) {
        durableState =
          scenario === "throw_confirmed" ? "CONFIRMED" : scenario === "throw_fenced" ? "POST_FENCED" : undefined;
        throw new Error("Injected host publication interruption");
      }
      durableState = "CONFIRMED";
      return {
        kind: "published",
        code: "publication_confirmed",
        publication: { verdict, body: input.body, publication: sealed!.publicationTarget },
      };
    },
  };
  try {
    const runtime = await createProductionReviewWorkerRuntime({
      config,
      repositories,
      seams,
      ...(scenario === "missing_runtime" ? {} : { verifiedRuntimeDigest: runtimeDigest }),
      environment: {
        PARANG_GITHUB_USER_TOKEN: "HOST_PUBLISHER_SECRET",
        PARANG_WORKSPACE_ROOT: directory,
        PARANG_GJC_AGENT_DIR: modelDirectory,
      },
      runner: async (request) => {
        commands.push(request);
        expect(request.command).toBe("/usr/bin/git");
        expect(request.cwd).toBe(join(directory, checkoutName));
        expect(custodyState).toBe("MATERIALIZED");
        expect(request.deadlineMs).toBe(startedAt + 60 * 60_000);
        expect(request.env).not.toHaveProperty("GH_TOKEN");
        expect(JSON.stringify(request.env)).not.toContain("HOST_PUBLISHER_SECRET");
        return {
          exitCode: 0,
          stdout: request.args.includes("merge-base") ? mergeBase : request.args.at(-1)!.slice(0, 40),
          stderr: "",
        };
      },
    });
    const output = await runtime.executeReview(job);
    if (!output.completion) throw new Error("Expected closed production completion");
    expect(() => assertReviewCompletion(output.completion!)).not.toThrow();
    const early = ["missing_runtime", "expired", "coherent_base", "coherent_draft", "assignment_ci_running"].includes(
      scenario,
    );
    expect(custodyEvents).toEqual(
      early ? [] : ["reserve", "beginMaterialization", "markMaterialized", "claimOwnerCleanup", "markReclaimed"],
    );
    expect(custodyState).toBe(early ? undefined : "RECLAIMED");
    expect(qualityCalls).toBe(early ? 0 : 1);
    expect(output.completion?.retry).toBe(
      ["deferred", "deferred_without_intent", "ambiguous", "throw_fenced"].includes(scenario)
        ? "publication"
        : scenario === "assignment_ci_running"
          ? "defer"
          : "none",
    );
    if (early) {
      expect(publicationCalls).toBe(0);
      expect(commands).toHaveLength(0);
      expect(output.completion?.code).toBe(
        scenario === "missing_runtime"
          ? "runtime_identity_unavailable"
          : scenario === "expired"
            ? "review_deadline_expired"
            : scenario === "assignment_ci_running"
              ? "ci_running"
              : "head_changed",
      );
    } else if (scenario === "analysis_failed" || scenario === "cleanup_failed") {
      expect(publicationCalls).toBe(0);
      expect(output.completion?.kind).toBe("runtime_failure");
      expect(output.verdict).toBeUndefined();
    } else if (["viewer_changed", "target_changed", "description_changed", "ci_changed"].includes(scenario)) {
      expect(output.completion?.kind).toBe("stale_request");
      expect(output.verdict).toBeUndefined();
    } else if (["deferred", "deferred_without_intent", "ambiguous", "throw_fenced"].includes(scenario)) {
      expect(output.completion?.kind).toBe("publication_reconciliation");
      expect(output.completion?.code).toBe(
        scenario.startsWith("deferred") ? "publication_pending" : "publication_ambiguous",
      );
      expect(output.verdict).toBeUndefined();
    } else if (scenario === "throw_without_intent") {
      expect(output.completion).toMatchObject({
        kind: "runtime_failure",
        code: "sealed_publication_failed",
        retry: "none",
      });
      expect(output.detail).toMatchObject({ qualityRunId: runId, sealDigest });
    } else {
      if (scenario === "manual_ci_changed") expect(output.completion?.kind).toBe("stale_request");
      else {
        expect(output.verdict).toBe("CHANGES_REQUESTED");
        expect(output.completion?.kind).toBe("completed_publication");
        expect(admission?.publicationTarget).toBe(
          scenario === "self" || scenario === "not_requested" ? "comment_review" : "formal_review",
        );
        expect(admission?.commentReason).toBe(
          scenario === "self" ? "self_authored" : scenario === "not_requested" ? "not_requested" : undefined,
        );
      }
    }
    if (passedInput) {
      expect(passedInput.preparationStartedAt).toBe(startedAt);
      expect(modelCloses).toBe(1);
      expect(worktreeCloses).toBe(1);
    }
    if (!early) expect(coherentReads).toBeGreaterThanOrEqual(1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test.each([
  "formal",
  "self",
  "not_requested",
  "missing_runtime",
  "expired",
  "coherent_base",
  "coherent_draft",
  "assignment_ci_running",
  "manual_ci_running",
  "manual_ci_changed",
  "analysis_failed",
  "cleanup_failed",
  "viewer_changed",
  "target_changed",
  "description_changed",
  "ci_changed",
  "deferred",
  "deferred_without_intent",
  "ambiguous",
  "throw_confirmed",
  "throw_fenced",
  "throw_without_intent",
] as const)("production quality review host orchestration: %s", async (scenario) => {
  await exercise(scenario);
}, 30_000);

type CycleScenario =
  | "match"
  | "absent"
  | "inconclusive"
  | "viewer_before_read"
  | "viewer_during_read"
  | "ready"
  | "ci_changed"
  | "request_removed"
  | "missing_admission"
  | "changed_admission"
  | "fenced_not_ready";

test.each([
  "match",
  "absent",
  "inconclusive",
  "viewer_before_read",
  "viewer_during_read",
  "ready",
  "ci_changed",
  "request_removed",
  "missing_admission",
  "changed_admission",
  "fenced_not_ready",
] as const)("production publication-only cycle: %s", async (scenario: CycleScenario) => {
  const config = { providers: { github: {} }, repositories: [configured], gjc: { preset: "fixture-preset" } };
  const repository = { ...configured, reviewConfigId: policyReviewConfigId(configured, config.providers) };
  const description = createDescriptionObservationV1({ title: initialPr.title, body: initialPr.body });
  const descriptionIdentity = {
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    descriptionSnapshotKey: makeDescriptionSnapshotKey({
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha: head,
      baseSha: base,
      observedDescriptionDigest: description.observedDescriptionDigest,
    }),
  };
  const admission: QualityProductionAdmission = {
    jobId: "original-job",
    jobClaimToken: "original-failed-claim",
    evidenceEpoch: "1".repeat(64),
    requestEpoch,
    requestAuthority: "assignment",
    reviewConfigId: repository.reviewConfigId,
    policyDigest: gjcReviewPolicyDigest(),
    description: descriptionIdentity,
    admittedViewerLogin: "reviewer",
    publicationTarget: "formal_review",
    requestedPreset: "fixture-preset",
    profileDigest: "2".repeat(64),
    runtimeDigest,
    promptDigest: "3".repeat(64),
    claimStartedAt: Date.now() - 2 * 60 * 60_000,
    observedCiFingerprint: ciAuthorizationFingerprint(repository, head, base, []),
  };
  const authority = parsedAuthority({
    qualityRunId: runId,
    sealDigest,
    snapshotDigest,
    admissionDigest: "4".repeat(64),
    body,
    bodyDigest: sha256Hex(body),
    viewerLogin: "reviewer",
    publicationTarget: "formal_review",
    owner: { jobId: admission.jobId, jobClaimToken: admission.jobClaimToken, jobEpoch: admission.evidenceEpoch },
    identity: {
      channel: "review",
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha: head,
      baseSha: base,
      verdict: "CHANGES_REQUESTED",
      evidenceEpoch: admission.evidenceEpoch,
      requestEpoch,
      reviewConfigId: repository.reviewConfigId,
      policyDigest: admission.policyDigest,
      ...descriptionIdentity,
    },
  });
  const publicationBody = buildQualityPublicationBody(authority);
  const reconciliation = ["match", "absent", "inconclusive", "viewer_before_read", "viewer_during_read"].includes(
    scenario,
  );
  const item: PublicationReconciliationWorkItem = {
    reconciliationToken: "reconcile-token",
    actionId: "action",
    intentId: "intent",
    actionState: "RECONCILING",
    publicationTarget: "formal_review",
    identityDigest: publicationIdentityDigestV2(authority.identity),
    ...authority.identity,
    actionKey: publicationActionKeyV2(authority.identity),
    marker: publicationMarkerV2(authority.identity),
    body: publicationBody,
    bodyDigest: sha256Hex(publicationBody),
    sourceQualityRunId: runId,
    sourceSealDigest: sealDigest,
    admittedViewerLogin: "reviewer",
  };
  const events: string[] = [];
  let readCalls = 0,
    publishCalls = 0,
    analysisCalls = 0,
    viewerCalls = 0,
    admissionReads = 0;
  let posted = false;
  let applied: string | undefined;
  let cycles = 0;
  const store = {
    purgeExpired() {
      events.push("quality-purge");
      return 0;
    },
    readPublicationAuthority: () => authority,
    readProductionAdmission() {
      admissionReads++;
      if (scenario === "missing_admission") return null;
      if (scenario === "changed_admission" && admissionReads > 1) return { ...admission, requestAuthority: "manual" };
      return admission;
    },
  } as unknown as ReviewQualityStore;
  const repositories = {
    recordGitHubIdentity() {},
    getEnabledRepository: () => repository,
    listRepositories: () => [repository],
    getQualityReviewStore: () => store,
    getQualityReviewClaim() {
      throw new Error("Publication cycle cannot require a live analysis claim");
    },
    purgeQualityPublicationArtifacts() {
      events.push("publication-purge");
      return 0;
    },
    recoverQualityPublicationWork() {
      events.push("orphan-recovery");
      return 0;
    },
    claimPublicationReconciliationWork() {
      events.push("reconciliation-selection");
      return reconciliation && cycles++ === 0 ? [item] : [];
    },
    claimReadyPublicationWork() {
      events.push("ready-selection");
      return reconciliation || posted ? [] : [{ intentId: "intent", actionId: "action", sourceAuthority: authority }];
    },
    getQualityPublicationState: () => ({
      intentId: "intent",
      actionId: "action",
      state: scenario === "fenced_not_ready" ? "POST_FENCED" : "DEFERRED",
    }),
    retireQualityPublicationWork() {
      events.push("stale-retired");
      return true;
    },
    applyPublicationReconciliationObservation(value: { observation: string }) {
      events.push("reconciliation-apply");
      applied = value.observation;
      return "inconclusive";
    },
    listOpenReviewRequests: () => [{ pullRequestNumber: 7, headSha: head, requestEpoch }],
    appendAudit() {},
  } as unknown as Repositories;
  const gateway = {
    async verifyUser(expected?: string) {
      viewerCalls++;
      if (viewerCalls > 1) expect(expected).toBe("reviewer");
      return {
        login:
          (scenario === "viewer_before_read" && viewerCalls === 2) ||
          (scenario === "viewer_during_read" && viewerCalls === 3)
            ? "other"
            : "reviewer",
      };
    },
    getCoherentPullRequestObservation: async () => ({
      pullRequest: initialPr,
      description,
      checks: scenario === "ci_changed" ? [{ name: "new", state: "SUCCESS", bucket: "pass", link: null }] : [],
    }),
    listReviewRequestedPullRequests: async () =>
      scenario === "request_removed" ? [] : [{ number: 7, headSha: head, requestedReviewers: ["reviewer"] }],
    getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt: requestEpoch }],
    getPullRequestReviews: async () => [],
    async run(args: readonly string[]) {
      readCalls++;
      events.push("github-get");
      expect(args).toContain("GET");
      expect(args).not.toContain("POST");
      if (scenario === "inconclusive") throw new Error("Read unavailable");
      return {
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify(
          scenario === "match"
            ? [
                [
                  {
                    body: publicationBody,
                    commit_id: head,
                    state: "CHANGES_REQUESTED",
                    user: { login: "reviewer" },
                  },
                ],
              ]
            : [[]],
        ),
      };
    },
  } as unknown as GhGateway;
  const runtime = await createProductionReviewWorkerRuntime({
    config,
    repositories,
    verifiedRuntimeDigest: runtimeDigest,
    environment: { PARANG_GITHUB_USER_TOKEN: "host-fixture-token", PARANG_WORKSPACE_ROOT: "/unused-publication-only" },
    runner: async () => {
      throw new Error("No command belongs to publication-only recovery");
    },
    seams: {
      gateway,
      runQualityReview: async () => {
        analysisCalls++;
        throw new Error("No analysis belongs to publication-only recovery");
      },
      publishReview: async (verdict, input) => {
        publishCalls++;
        expect(input.jobClaimToken).toBe("original-failed-claim");
        expect(input.body).toBe(publicationBody);
        if (!(await input.isCurrent())) return { kind: "stale", code: (await input.currentDisposition!())! };
        expect(await input.verifyMutationTarget()).toBe("formal_review");
        posted = true;
        return {
          kind: "published",
          code: "publication_confirmed",
          publication: { verdict, body: input.body, publication: "formal_review" },
        };
      },
    },
  });
  await runtime.runPublicationCycle!();
  expect(events.slice(0, 3)).toEqual(["publication-purge", "quality-purge", "reconciliation-selection"]);
  expect(events.indexOf("orphan-recovery")).toBeLessThan(events.indexOf("ready-selection"));
  expect(analysisCalls).toBe(0);
  if (reconciliation) {
    expect(publishCalls).toBe(0);
    expect(applied).toBe(scenario === "match" ? "MATCH" : scenario === "absent" ? "NOT_OBSERVED" : "INCONCLUSIVE");
    expect(readCalls).toBe(scenario.startsWith("viewer_") ? 0 : 1);
  } else {
    expect(applied).toBeUndefined();
    expect(readCalls).toBe(0);
    expect(publishCalls).toBe(["missing_admission", "fenced_not_ready"].includes(scenario) ? 0 : 1);
    expect(posted).toBe(scenario === "ready");
  }
  await runtime.stopReviewRuntime!();
  const count = events.length;
  await runtime.runPublicationCycle!();
  expect(events).toHaveLength(count);
}, 30_000);

test.each([
  "invalid_admission",
  "future_clock",
  "expired_clock",
] as const)("quality runner closes the model host once on early %s rejection", async (scenario) => {
  const { runQualityTestReview } = await import("../src/runtime/quality-test-runner.js");
  let closes = 0,
    creates = 0,
    invokes = 0;
  const input = {
    store: {
      createRun() {
        creates++;
        throw new Error("Must not create a run");
      },
    },
    mode: "improved",
    corpus: {},
    prNumber: 7,
    scope: ["fixture"],
    models: [],
    defaultModel: { provider: "fixture", id: "fixture" },
    invoke() {
      invokes++;
      throw new Error("Must not infer");
    },
    closeModelHost: async () => {
      closes++;
    },
    ...(scenario === "invalid_admission"
      ? { productionAdmission: {} }
      : {
          preparationStartedAt: Date.now() + (scenario === "future_clock" ? 60_000 : -61 * 60_000),
        }),
  } as unknown as QualityTestReviewInput;
  await expect(runQualityTestReview(input)).rejects.toThrow();
  expect(closes).toBe(1);
  expect(creates).toBe(0);
  expect(invokes).toBe(0);
});
