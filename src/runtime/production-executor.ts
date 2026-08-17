import { canonicalizeJson, sha256Hex, type JsonValue } from "../contracts/canonical.js";
import { parseReviewInputBaseV1, parseReviewInputV1, reviewInputDigest, type ReviewInputV1 } from "../contracts/review-input.js";
import type { ChangedPathManifestEntryV1 } from "../contracts/bundle.js";
import { parseUuid, type RouteOutputMetadata, type Verdict } from "../contracts/schemas.js";
import type { ProviderTool, RouteAttemptOutcome, ProviderCredential, ProviderRequest, ProviderResponse, ProviderSuccess } from "../providers/types.js";
import type { RepositoryConfig } from "../config/types.js";
import type { GhGateway } from "../github-user/gh-gateway.js";
import type { HeadPullRequestRef, MergeMethod } from "../github-user/types.js";
import { aggregateReviewSafely } from "../review/aggregator.js";
import { renderReview } from "../review/renderer.js";
import { composePromptV1 } from "../../contracts/review-policy-v1/prompts.js";
import { REVIEW_POLICY_VERSION } from "../../contracts/review-policy-v1/policy.js";
import { dispatchReviewWorkspace } from "../workspace/clone.js";
import { createReviewWideBudget, runReview } from "../workers/review.js";
import { runSynthesis } from "../workers/synthesis.js";
import { runPiCompute } from "../providers/pi-compute.js";
import { publicationConfirmsVerdict, publishReview } from "../workers/publication.js";
import { mergeReview } from "../workers/merge.js";
import { githubRequirementsSatisfied } from "./production-github-requirements.js";
import { observeBranchProtectionEvidence } from "./production-branch-evidence.js";
import { EvidenceMaterializationError, hasCompleteChangedPathEvidence, materializeExactHeadBundle, modelEvidenceIsValid, persistEvidence, validateDispositionEvidence, validateFindingEvidence } from "./production-evidence.js";
import { createReviewSessions, hasMeaningfulCoverage, hasReadEvidence } from "./production-session.js";
import { CommandExecutionError, passed, storedReviewConfigId } from "./production-command.js";
import type { ProductionReviewExecutor } from "./production.js";
import { PiRssObservation, StructuredLogger } from "../observability/logger.js";
class StaleHeadError extends Error { constructor(message: string) { super(message); this.name = "StaleHeadError"; } }
function isStaleHeadError(error: unknown): error is StaleHeadError { return error instanceof StaleHeadError || (error instanceof Error && /pull request head (does not match|changed while observing)/i.test(error.message)); }
function isCommandResourceExhaustion(error: unknown): boolean { return error instanceof CommandExecutionError || (error instanceof Error && /^(Command timed out|Command (stdout|stderr) exceeded output limit)$/.test(error.message)); }
function firstMergeMethod(methods: readonly MergeMethod[]): MergeMethod { const method = methods[0]; if (!method) throw new Error("GitHub repository has no enabled merge method"); return method; }
function combinedAbortSignal(first: AbortSignal, second: AbortSignal): AbortSignal {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  if (first.aborted || second.aborted) abort();
  else {
    first.addEventListener("abort", abort, { once: true });
    second.addEventListener("abort", abort, { once: true });
  }
  return controller.signal;
}
function detail(value: Record<string, JsonValue>): JsonValue { return value; }
export const internalProductionReviewExecutor: ProductionReviewExecutor = {
  async execute(job, context) {
    const storedRepository = context.repositories.getEnabledRepository(job.repositoryId);
    const repository: RepositoryConfig | undefined = storedRepository === undefined ? undefined : { ...storedRepository, enabled: true, mergeMode: storedRepository.mergeMode ?? "auto" };
    if (!repository || repository.provider !== "github") throw new TypeError(`Production review references an unavailable GitHub repository: ${job.repositoryId}`);
    const prRef = { owner: repository.owner, repo: repository.name, number: job.pullRequestNumber };
    const observeExactHead = async (): Promise<Readonly<{ pr: Awaited<ReturnType<GhGateway["getPullRequest"]>>; checks: JsonValue }>> => {
      if (context.gateway.getExactHeadObservations !== undefined) {
        const observed = await context.gateway.getExactHeadObservations(prRef, job.headSha);
        return { pr: observed.pullRequest, checks: JSON.parse(JSON.stringify(observed.checks)) as JsonValue };
      }
      const before = await context.gateway.getPullRequest(prRef);
      if (before.headRefOid.toLowerCase() !== job.headSha.toLowerCase()) throw new StaleHeadError("Pull request head does not match the requested exact SHA");
      const checks = await context.gateway.getPullRequestChecks(prRef);
      const after = await context.gateway.getPullRequest(prRef);
      if (after.headRefOid.toLowerCase() !== job.headSha.toLowerCase()) throw new StaleHeadError("Pull request head changed while observing CI");
      return { pr: after, checks: JSON.parse(JSON.stringify(checks)) as JsonValue };
    };
    const reviewConfigId = storedReviewConfigId(repository);
    const expectedBaseSha = job.baseSha === undefined || job.baseSha.length === 0 ? undefined : job.baseSha;
    const identityCurrent = (pr: Awaited<ReturnType<GhGateway["getPullRequest"]>>): boolean =>
      pr.state === "OPEN" && !pr.isDraft
      && (expectedBaseSha === undefined || pr.baseRefOid.toLowerCase() === expectedBaseSha.toLowerCase())
      && (job.reviewConfigId === undefined || job.reviewConfigId === "legacy" || job.reviewConfigId === reviewConfigId);
    const repositoryCurrent = (): boolean => {
      const currentRepository = context.repositories.getEnabledRepository(job.repositoryId);
      return job.claimToken !== undefined
        && context.repositories.hasLiveReviewClaim(job.id, job.claimToken)
        && currentRepository !== undefined
        && currentRepository.reviewConfigId === reviewConfigId;
    };
    const current = async (): Promise<boolean> => {
      if (!repositoryCurrent()) return false;
      try {
        const observed = await observeExactHead();
        return repositoryCurrent() && identityCurrent(observed.pr) && passed(JSON.parse(JSON.stringify(observed.checks)) as readonly { readonly bucket: string }[]);
      } catch (error) {
        if (isStaleHeadError(error)) return false;
        throw error;
      }
    };
    let sealedChangedPaths: readonly ChangedPathManifestEntryV1[] | undefined;
    const mergeReadyCurrent = async (): Promise<boolean> => {
      try {
        const observed = await observeExactHead();
        if (!repositoryCurrent() || !identityCurrent(observed.pr) || observed.pr.mergeable !== "MERGEABLE" || !passed(observed.checks as readonly { readonly bucket: string }[])) return false;
        if (sealedChangedPaths === undefined) return false;
        const login = context.credential.login ?? (await context.gateway.verifyUser()).login;
        const requirementsSatisfied = await githubRequirementsSatisfied(
          context.gateway,
          repository,
          observed.pr,
          observed.checks as readonly { readonly name: string; readonly bucket: string }[],
          login,
          sealedChangedPaths,
        );
        if (!requirementsSatisfied) return false;
        return await current();
      } catch (error) {
        if (isStaleHeadError(error)) return false;
        return false;
      }
    };
    const canMergeCurrentHead = mergeReadyCurrent;
    let initial: Awaited<ReturnType<typeof observeExactHead>>;
    try {
      initial = await observeExactHead();
    } catch (error) {
      if (isStaleHeadError(error)) {
        return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail: detail({ state: "STALE_HEAD", headSha: job.headSha }) };
      }
      throw error;
    }
    if (!repositoryCurrent() || !identityCurrent(initial.pr) || !passed(JSON.parse(JSON.stringify(initial.checks)) as readonly { readonly bucket: string }[])) return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail: detail({ state: initial.pr.isDraft ? "DRAFT" : "STALE_REVIEW_IDENTITY", headSha: job.headSha }) };
    let workspaceDispatched = false, materializationResourceExhausted = false;
    try {
    return await dispatchReviewWorkspace({
      ciGate: { requirePassedExactHead: async () => current() },
      clone: { repository: { owner: repository.owner, repo: repository.name }, headSha: job.headSha, baseSha: expectedBaseSha ?? initial.pr.baseRefOid, workspaceRoot: context.workspaceRoot },
      dispatch: async (workspace) => {
        workspaceDispatched = true;
        const observed = await observeExactHead();
        const prData = observed.pr;
        if (!repositoryCurrent() || !identityCurrent(prData)) return { verdict: "OWNER_CONFIRMATION_REQUIRED" as const, detail: detail({ state: prData.isDraft ? "DRAFT" : "STALE_BASE", headSha: job.headSha }) };
        const commitMessages = context.gateway.getPullRequestCommitMessages === undefined ? [] : await context.gateway.getPullRequestCommitMessages(prRef);
        const postIntent = await observeExactHead();
        if (!repositoryCurrent() || !identityCurrent(postIntent.pr)) return { verdict: "OWNER_CONFIRMATION_REQUIRED" as const, detail: detail({ state: "STALE_INTENT", headSha: job.headSha }) };
        const reviewInputBase = parseReviewInputBaseV1({
          schemaVersion: 1, repository: { owner: repository.owner, name: repository.name }, pullRequestNumber: job.pullRequestNumber,
          headSha: job.headSha, baseSha: expectedBaseSha ?? initial.pr.baseRefOid, requestedAt: job.requestedAt,
          perspectives: ["P1", "P2", "P3", "P4", "P5"], reviewPolicyId: sha256Hex(REVIEW_POLICY_VERSION), reviewConfigId,
          untrustedPullRequestText: {
            title: (postIntent.pr.title ?? "(untitled)").slice(0, 1024), body: (postIntent.pr.body ?? "").slice(0, 100000),
            commitMessages: commitMessages.map((message) => message.slice(0, 10000)),
          },
        });
        const reviewInput: ReviewInputV1 = parseReviewInputV1({ ...reviewInputBase, inputDigest: reviewInputDigest(reviewInputBase) });
        let sealed: Awaited<ReturnType<typeof materializeExactHeadBundle>>;
        try {
          sealed = await materializeExactHeadBundle(workspace.path, async (request) => {
            try { return await context.runner(request); } catch (error) { if (isCommandResourceExhaustion(error)) materializationResourceExhausted = true; throw error; }
          }, reviewInput, {
            repository: repository.externalId,
            pullRequestNumber: job.pullRequestNumber,
            headSha: job.headSha,
            baseSha: expectedBaseSha ?? initial.pr.baseRefOid,
            requestedAt: job.requestedAt,
          }, {
            checks: observed.checks,
            protection: { headSha: job.headSha, baseSha: expectedBaseSha ?? initial.pr.baseRefOid, baseRefName: prData.baseRefName ?? repository.defaultBranch, reviewConfigId, state: prData.state, isDraft: prData.isDraft, mergeable: prData.mergeable, evaluated: await observeBranchProtectionEvidence(context.gateway, repository.owner, repository.name, repository.defaultBranch, prData) },
          });
        } catch (error) {
          if (error instanceof EvidenceMaterializationError) return { verdict: "OWNER_CONFIRMATION_REQUIRED" as const, detail: detail({ state: materializationResourceExhausted ? "COMMAND_RESOURCE_EXHAUSTED" : "EVIDENCE_MATERIALIZATION_FAILED", headSha: job.headSha }) };
          throw error;
        }
        sealedChangedPaths = sealed.changedPaths;
        const { sessions: readerSessions, toolForRoute } = createReviewSessions(sealed, reviewInput);
        const bundle = { inputDigest: reviewInput.inputDigest, rootDigest: sealed.bundle.rootDigest, repository: repository.externalId, pullRequestNumber: job.pullRequestNumber, headSha: job.headSha, baseSha: expectedBaseSha ?? initial.pr.baseRefOid } as JsonValue;
        const expectedOutput: RouteOutputMetadata = { runId: parseUuid(job.id), inputDigest: reviewInput.inputDigest, headSha: reviewInput.headSha, baseSha: reviewInput.baseSha };
        const prompt = (route: "P1" | "P2" | "P3" | "P4" | "P5" | "Challenger1" | "Challenger2" | "Synthesizer", extra: unknown): string => composePromptV1({ route, canonicalRouteInput: canonicalizeJson(JSON.parse(JSON.stringify({ ...expectedOutput, bundle, extra })) as JsonValue) });
        const budget = createReviewWideBudget();
        const pi = context.pi?.eligibleRepositoryIds.includes(repository.id) === true ? context.pi : undefined;
        const piAbort = pi === undefined ? undefined : new AbortController();
        const observation = pi === undefined ? undefined : new PiRssObservation(new StructuredLogger(), { runId: job.claimToken ?? "", reviewId: job.id }, { onFailure: () => piAbort?.abort() });
        let piSettled = false;
        let piComputing = pi !== undefined;
        const settlePi = (): boolean => {
          if (observation === undefined || piSettled) return true;
          piSettled = true;
          try { return observation.settle().canary === "approved"; } catch { return false; }
        };
        try {
          observation?.start();
          if (piAbort?.signal.aborted) return { verdict: "OWNER_CONFIRMATION_REQUIRED" as const, detail: detail({ state: "PI_COMPUTATION_FAILED", headSha: job.headSha }) };
          const piAdapter = pi?.createAdapter();
          const adapters = piAdapter === undefined ? context.adapters : {
            ...context.adapters,
            codex_oauth: {
              ...piAdapter,
              invoke: (request: ProviderRequest, credential: ProviderCredential): Promise<ProviderResponse> => piAdapter.invoke({ ...request, signal: combinedAbortSignal(request.signal, piAbort!.signal) }, credential),
              ...(piAdapter.repair === undefined ? {} : { repair: (request: ProviderRequest, credential: ProviderCredential, previous: ProviderSuccess): Promise<ProviderResponse> => piAdapter.repair!({ ...request, signal: combinedAbortSignal(request.signal, piAbort!.signal) }, credential, previous) }),
            },
          };
          const credentials = pi === undefined ? context.credentials : { ...context.credentials, codex_oauth: { value: pi.credential } };
        const primary = pi === undefined
          ? await runReview({ adapters, credentials, isCurrent: current, expectedOutput, cloneAndBuildPrompt: async (route) => prompt(route, { route }), toolForRoute, budget })
          : (await runPiCompute({
            runPrimary: () => runReview({ adapters, credentials, isCurrent: current, expectedOutput, cloneAndBuildPrompt: async (route) => prompt(route, { route }), toolForRoute, budget }),
            primaryCompleted: (outcome) => outcome.kind === "completed",
            runSynthesis: async () => undefined,
          })).primary;
        if (piAbort?.signal.aborted) return { verdict: "OWNER_CONFIRMATION_REQUIRED" as const, detail: detail({ state: "PI_COMPUTATION_FAILED", headSha: job.headSha }) };
        if (primary.kind !== "completed") return { verdict: "OWNER_CONFIRMATION_REQUIRED" as const, detail: detail({ state: primary.kind.toUpperCase(), routeId: primary.kind === "exhausted" ? primary.routeId : null, attempts: primary.attempts.length, routeAttempts: primary.attempts.at(-1)?.attempts ?? [] }) };
        const synthesis = await runSynthesis({
          adapters,
          credentials,
          isCurrent: current,
          expectedOutput,
          primary: primary.results,
          challengerOnePrompt: async (results) => prompt("Challenger1", { primary: [...results.values()] }),
          challengerTwoPrompts: async (challenge) => challenge.missedFindings.map((finding) => ({ candidateId: finding.id, prompt: prompt("Challenger2", { finding }) })),
          synthesizerPrompt: async (first, second) => prompt("Synthesizer", { first, second }),
          toolForRoute,
          budget,
        });
        if (piAbort?.signal.aborted) return { verdict: "OWNER_CONFIRMATION_REQUIRED" as const, detail: detail({ state: "PI_COMPUTATION_FAILED", headSha: job.headSha }) };
        if (synthesis.kind !== "completed") return { verdict: "OWNER_CONFIRMATION_REQUIRED" as const, detail: detail({ state: synthesis.kind.toUpperCase(), routeId: synthesis.kind === "exhausted" ? synthesis.routeId : null, attempts: synthesis.attempts.length, routeAttempts: synthesis.attempts.at(-1)?.attempts ?? [] }) };
        if (!settlePi()) return { verdict: "OWNER_CONFIRMATION_REQUIRED" as const, detail: detail({ state: "PI_RSS_SETTLEMENT_FAILED", headSha: job.headSha }) };
        piComputing = false;
        const acceptedTool = (outcome: RouteAttemptOutcome<unknown> | undefined): ProviderTool | undefined =>
          outcome?.kind === "success" ? outcome.acceptedTool : undefined;
        const validateEvidence = (tool: ProviderTool | undefined, validate: (accepted: ProviderTool) => void): boolean =>
          tool !== undefined && modelEvidenceIsValid(() => validate(tool));
        let evidenceValid = true;
        for (const result of primary.results.values()) {
          if (result.findings.length > 0) {
            evidenceValid &&= validateEvidence(acceptedTool(primary.attempts[Number(result.perspectiveId.slice(1)) - 1]), (tool) => {
              for (const finding of result.findings) validateFindingEvidence(finding, sealed, tool);
            });
          }
        }
        if (synthesis.challengerOne.missedFindings.length > 0 || synthesis.challengerOne.results.length > 0) {
          evidenceValid &&= validateEvidence(acceptedTool(synthesis.attempts[0]), (tool) => {
            for (const finding of synthesis.challengerOne.missedFindings) validateFindingEvidence(finding, sealed, tool);
            for (const disposition of synthesis.challengerOne.results) validateDispositionEvidence(disposition, sealed, "Challenger1", tool);
          });
        }
        for (const [index, challenge] of synthesis.challengerTwo.entries()) {
          evidenceValid &&= validateEvidence(acceptedTool(synthesis.attempts[index + 1]), (tool) =>
            validateDispositionEvidence(challenge.result, sealed, "Challenger2", tool));
        }
        const retainedResults = { primary: [...primary.results.values()], challengerOne: synthesis.challengerOne, challengerTwo: synthesis.challengerTwo } as unknown as JsonValue;
        if (!job.claimToken) throw new Error(`Review job ${job.id} is missing a claim token`);
        const evidenceAttempt = context.repositories.getRunningReviewAttempt(job.id, job.claimToken) ?? { runId: job.claimToken, attempt: 0 };
        if (!await current()) return { verdict: "OWNER_CONFIRMATION_REQUIRED" as const, detail: detail({ state: "STALE_REVIEW_IDENTITY", headSha: job.headSha }) };
        await persistEvidence(context.evidenceRoot, evidenceAttempt, sealed, reviewInput, retainedResults);
        if (!await current()) return { verdict: "OWNER_CONFIRMATION_REQUIRED" as const, detail: detail({ state: "STALE_REVIEW_IDENTITY", headSha: job.headSha }) };
        if (context.evidenceRoot !== undefined) context.repositories.recordReviewEvidence(evidenceAttempt.runId);
        const evidenceDigest = sha256Hex(canonicalizeJson({ bundle, primary: [...primary.results.values()], challengerOne: synthesis.challengerOne, challengerTwo: synthesis.challengerTwo } as JsonValue));
        const { result: aggregate, valid: aggregateValid } = aggregateReviewSafely([...primary.results.values()], synthesis.challengerOne, new Map(synthesis.challengerTwo.map((challenge) => [challenge.result.candidateId, challenge.result])));
        evidenceValid &&= aggregateValid;
        const activePrimaryRoutes = ["P1", "P2", "P3", "P4", "P5"] as const;
        const primaryTools = activePrimaryRoutes.map((_, index) => acceptedTool(primary.attempts[index]));
        const challengerOneTool = acceptedTool(synthesis.attempts[0]);
        const challengerTwoTools = synthesis.challengerTwo.map((_, index) => acceptedTool(synthesis.attempts[index + 1]));
        const synthesizerTool = acceptedTool(synthesis.attempts.at(-1));
        const routeCoverageSatisfied = primaryTools.every((tool) => tool !== undefined && hasMeaningfulCoverage(tool))
          && challengerOneTool !== undefined && hasMeaningfulCoverage(challengerOneTool)
          && challengerTwoTools.every((tool) => tool !== undefined && hasMeaningfulCoverage(tool));
        const p4ReadExactHeadCi = primaryTools[3] !== undefined && hasReadEvidence(primaryTools[3], sealed.ciEntryId);
        const coverageTools = [...primaryTools, challengerOneTool, ...challengerTwoTools];
        const coverageSatisfied = routeCoverageSatisfied && p4ReadExactHeadCi
          && coverageTools.every((tool): tool is ProviderTool => tool !== undefined)
          && hasCompleteChangedPathEvidence(sealed, coverageTools);
        const synthesizerCoverageSatisfied = synthesizerTool !== undefined
          && hasMeaningfulCoverage(synthesizerTool)
          && hasCompleteChangedPathEvidence(sealed, [synthesizerTool]);
        const modelOutputPublishable = evidenceValid
          && (aggregate.verdict === "REQUEST_CHANGES" || coverageSatisfied && synthesizerCoverageSatisfied);
        const verdict: Verdict = modelOutputPublishable ? aggregate.verdict : "OWNER_CONFIRMATION_REQUIRED";
        const pr: HeadPullRequestRef = { ...prRef, headSha: job.headSha };
        const publishableVerdict: Verdict = verdict === "MERGE_READY" && !await mergeReadyCurrent() ? "OWNER_CONFIRMATION_REQUIRED" : verdict;
        const body = renderReview({
          verdict: publishableVerdict,
          reviewedHeadSha: job.headSha,
          baseSha: expectedBaseSha ?? initial.pr.baseRefOid,
          ci: "PASSED",
          summary: modelOutputPublishable ? synthesis.value.summary : "Automated review output was not safe to publish.",
          findings: modelOutputPublishable ? aggregate.findings : [],
          perspectives: modelOutputPublishable ? [...primary.results.values()].map((result) => ({ id: result.perspectiveId, completion: result.completion, ...(result.limitations[0] === undefined ? {} : { limitation: result.limitations[0] }) })) : [],
          limitations: modelOutputPublishable ? [...aggregate.limitations, ...synthesis.value.limitations] : ["Owner confirmation is required before review output can be published or merged."],
          evidenceDigest,
          marker: `${job.id}:${job.headSha}`,
        });
        const publication = await publishReview(publishableVerdict, { repositories: context.repositories, repositoryId: repository.id, gateway: context.gateway, isCurrent: publishableVerdict === "MERGE_READY" ? mergeReadyCurrent : current, pr, body });
        const shouldMerge = publishableVerdict === "MERGE_READY" && publicationConfirmsVerdict(publication);
        const mergeMethod = shouldMerge && repository.mergeMode === "auto" && context.gateway.preflightRepository
          ? firstMergeMethod((await context.gateway.preflightRepository(repository, context.credential.login)).mergeMethods)
          : "SQUASH";
        const merge = !shouldMerge
          ? undefined
          : await mergeReview({ repositories: context.repositories, repositoryId: repository.id, credential: context.credential, runner: context.runner, pr, method: mergeMethod, reviewOnly: repository.mergeMode === "review_only", canMergeCurrentHead, publication });
        return {
          verdict: publishableVerdict,
          detail: detail({
            state: "COMPLETED",
            evidenceDigest,
            bundleRootDigest: sealed.bundle.rootDigest,
            transcriptDigests: Object.fromEntries([...readerSessions.entries()].map(([session, tools]) => [session, tools.map((tool) => tool.transcriptDigest())])),
            publicationBody: body,
            coverageSatisfied,
            p4ReadExactHeadCi,
            publication: publication.kind,
            ...(merge === undefined ? {} : { merge: merge.kind }),
          }),
        };
        } catch (error) {
          if (piComputing) return { verdict: "OWNER_CONFIRMATION_REQUIRED" as const, detail: detail({ state: "PI_COMPUTATION_FAILED", headSha: job.headSha }) };
          throw error;
        } finally {
          settlePi();
          budget.dispose();
        }
      },
    }, {
      githubUserCredential: context.credential,
      git: async (command) => {
        const result = await context.runner({ command: command.command, args: command.args, env: command.env ?? process.env, ...(command.cwd === undefined ? {} : { cwd: command.cwd }) });
        return { ...result, exitCode: result.exitCode ?? 1 };
      },
    });
    } catch (error) {
      if (!workspaceDispatched && isCommandResourceExhaustion(error)) return { verdict: "OWNER_CONFIRMATION_REQUIRED", detail: detail({ state: "COMMAND_RESOURCE_EXHAUSTED", headSha: job.headSha }) };
      throw error;
    }
  },
};