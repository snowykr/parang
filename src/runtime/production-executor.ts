import { canonicalizeJson, sha256Hex, type JsonValue } from "../contracts/canonical.js";
import { randomUUID } from "node:crypto";
import { parseReviewInputBaseV1, parseReviewInputV1, reviewInputDigest, type ReviewInputV1 } from "../contracts/review-input.js";
import type { ChangedPathManifestEntryV1 } from "../contracts/bundle.js";
import type { ChallengerOneOutput, ChallengerTwoOutput, PrimaryPerspectiveOutput, ReviewModelOutput } from "../contracts/schema-models.js";
import { parseUuid, type Hex, type RouteOutputMetadata, type Verdict } from "../contracts/schemas.js";
import { buildGjcReviewReceiptV1, routeSpecFor, type GjcReviewReceiptV1 } from "../contracts/gjc-review-result.js";
import type { ReviewDiagnosticCode, SealedEvidenceTool } from "../review/types.js";
import type { RepositoryConfig } from "../config/types.js";
import type { GhGateway } from "../github-user/gh-gateway.js";
import type { HeadPullRequestRef, MergeMethod } from "../github-user/types.js";
import { aggregateReviewSafely } from "../review/aggregator.js";
import { renderReview } from "../review/renderer.js";
import { MAX_GJC_INTERSTAGE_DATA_BYTES_V1, canonicalizeGjcInterstageDataV1, composeGjcInterstagePromptV1, composeGjcPromptV1, type GjcInterstageDataV1 } from "../../contracts/review-policy-v1/prompts.js";
import { REVIEW_POLICY_VERSION } from "../../contracts/review-policy-v1/policy.js";
import { dispatchReviewWorkspace } from "../workspace/clone.js";
import { createReviewWideBudget } from "../workers/review.js";
import { runGjcPrimaryReview } from "../workers/gjc-review.js";
import { runGjcSynthesis } from "../workers/gjc-synthesis.js";
import { createGjcReviewExecutorAdapter, type GjcReviewExecutorAdapter, type GjcReviewExecutorRequest } from "../providers/gjc-review-executor.js";
import { publicationConfirmsVerdict, publishReview } from "../workers/publication.js";
import { mergeReview } from "../workers/merge.js";
import { githubRequirementsSatisfied } from "./production-github-requirements.js";
import { observeBranchProtectionEvidence } from "./production-branch-evidence.js";
import { EvidenceMaterializationError, gjcCoverageAuditV1, hasCompleteChangedPathEvidence, materializeExactHeadBundle, modelEvidenceIsValid, persistEvidence, validateDispositionEvidence, validateFindingEvidence, type GjcAcceptedTranscriptV1 } from "./production-evidence.js";
import { createReviewSessions, hasMeaningfulCoverage, hasReadEvidence } from "./production-session.js";
import { CommandExecutionError, passed, storedReviewConfigId } from "./production-command.js";
import type { ProductionReviewExecutor } from "./production.js";

class StaleHeadError extends Error { constructor(message: string) { super(message); this.name = "StaleHeadError"; } }
function isStaleHeadError(error: unknown): error is StaleHeadError { return error instanceof StaleHeadError || (error instanceof Error && /pull request head (does not match|changed while observing)/i.test(error.message)); }
function isCommandResourceExhaustion(error: unknown): boolean { return error instanceof CommandExecutionError || (error instanceof Error && /^(Command timed out|Command (stdout|stderr) exceeded output limit)$/.test(error.message)); }
function firstMergeMethod(methods: readonly MergeMethod[]): MergeMethod { const method = methods[0]; if (!method) throw new Error("GitHub repository has no enabled merge method"); return method; }
function detail(value: Record<string, JsonValue>): JsonValue { return value; }
export type DirectRoute = "P1" | "P2" | "P3" | "P4" | "P5" | "Challenger1" | "Challenger2" | "Synthesizer";
type ToolCounters = { requestBytes: number; resultBytes: number };
type RouteExecution = Readonly<{ startedAt: number; finishedAt: number; outputBytes: number; agentId: string }>;
const DIRECT_AGENT_ID = "@gajae-code/coding-agent";
const encoder = new TextEncoder();

export type GjcRetryablePhase = "direct_sdk" | "evidence_persistence" | "evidence_recording";
export type GjcReviewDiagnosticCode = ReviewDiagnosticCode | "output_binding_invalid";

/** A direct review or immutable evidence operation failed and must not complete its job. */
export class GjcReviewRetryableError extends Error {
  readonly retryable = true as const;

  constructor(
    readonly phase: GjcRetryablePhase,
    message: string,
    readonly routeId?: DirectRoute,
    readonly diagnosticCode?: GjcReviewDiagnosticCode,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "GjcReviewRetryableError";
  }
}

function retryableFailure(
  phase: GjcRetryablePhase,
  message: string,
  error: unknown,
  routeId?: DirectRoute,
  diagnosticCode?: GjcReviewDiagnosticCode,
): GjcReviewRetryableError {
  const cause = error instanceof Error ? error.message : String(error);
  return new GjcReviewRetryableError(phase, `${message}: ${cause}`, routeId, diagnosticCode, { cause: error });
}

function serializedBytes(value: unknown): number {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new TypeError("GJC SDK value is not JSON serializable");
  return encoder.encode(serialized).byteLength;
}

function promptKey(route: DirectRoute, sessionId?: string): string {
  return `${route}:${sessionId ?? route}`;
}

function boundedPrimaryInterstageRecords(primary: ReadonlyMap<"P1" | "P2" | "P3" | "P4" | "P5", PrimaryPerspectiveOutput>): readonly PrimaryPerspectiveOutput[] {
  const empty = canonicalizeGjcInterstageDataV1({ route: "Challenger1", kind: "challenger1", records: { primary: [] } });
  const marker = empty.canonical.indexOf("[]");
  if (marker < 0) throw new TypeError("GJC Challenger1 inter-stage data canonical shape is invalid");
  const prefixBytes = encoder.encode(empty.canonical.slice(0, marker)).byteLength;
  const suffixBytes = encoder.encode(empty.canonical.slice(marker + 2)).byteLength;
  const records: PrimaryPerspectiveOutput[] = [];
  let bytes = prefixBytes + suffixBytes;
  for (const result of primary.values()) {
    const canonical = canonicalizeJson(result as unknown as JsonValue);
    const itemBytes = encoder.encode(canonical).byteLength;
    const nextBytes = bytes + itemBytes + (records.length === 0 ? 0 : 1);
    if (nextBytes > MAX_GJC_INTERSTAGE_DATA_BYTES_V1) {
      throw new RangeError(`GJC inter-stage data exceeds ${MAX_GJC_INTERSTAGE_DATA_BYTES_V1} bytes`);
    }
    records.push(result);
    bytes = nextBytes;
  }
  return Object.freeze(records);
}

function boundedSynthesizerInterstageRecords(first: ChallengerOneOutput, second: readonly ChallengerTwoOutput[]): readonly ChallengerTwoOutput[] {
  const empty = canonicalizeGjcInterstageDataV1({ route: "Synthesizer", kind: "synthesizer", records: { challengerOne: first, challengerTwo: [] } });
  const marker = empty.canonical.indexOf("[]");
  if (marker < 0) throw new TypeError("GJC Synthesizer inter-stage data canonical shape is invalid");
  const prefixBytes = encoder.encode(empty.canonical.slice(0, marker)).byteLength;
  const suffixBytes = encoder.encode(empty.canonical.slice(marker + 2)).byteLength;
  const records: ChallengerTwoOutput[] = [];
  let bytes = prefixBytes + suffixBytes;
  for (const result of second) {
    const canonical = canonicalizeJson(result as unknown as JsonValue);
    const itemBytes = encoder.encode(canonical).byteLength;
    const nextBytes = bytes + itemBytes + (records.length === 0 ? 0 : 1);
    if (nextBytes > MAX_GJC_INTERSTAGE_DATA_BYTES_V1) {
      throw new RangeError(`GJC inter-stage data exceeds ${MAX_GJC_INTERSTAGE_DATA_BYTES_V1} bytes`);
    }
    records.push(result);
    bytes = nextBytes;
  }
  return Object.freeze(records);
}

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
    const expectedBaseSha = job.baseSha;
    const identityCurrent = (pr: Awaited<ReturnType<GhGateway["getPullRequest"]>>): boolean =>
      pr.state === "OPEN" && !pr.isDraft
      && expectedBaseSha !== undefined && expectedBaseSha.length > 0
      && pr.baseRefOid.toLowerCase() === expectedBaseSha.toLowerCase()
      && job.reviewConfigId !== undefined && job.reviewConfigId !== "legacy" && job.reviewConfigId === reviewConfigId;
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
        const trustedOutputMetadata = expectedOutput;
        const promptDigests = new Map<string, Hex[]>();
        const rememberPrompt = (route: DirectRoute, sessionId: string | undefined, value: { readonly system: string; readonly user: string }): void => {
          const key = promptKey(route, sessionId);
          const queue = promptDigests.get(key) ?? [];
          queue.push(sha256Hex(canonicalizeJson({ role: route, system: value.system, user: value.user } as unknown as JsonValue)) as Hex);
          promptDigests.set(key, queue);
        };
        const prompt = (route: DirectRoute, extra: unknown) => {
          const value = composeGjcPromptV1({ route, canonicalRouteInput: canonicalizeJson(JSON.parse(JSON.stringify({ ...expectedOutput, bundle, extra })) as JsonValue), trustedOutputMetadata });
          rememberPrompt(route, undefined, value);
          return value;
        };
        const interstagePrompt = (
          route: "Challenger1" | "Challenger2" | "Synthesizer",
          extra: unknown,
          interstageData: GjcInterstageDataV1,
        ) => {
          canonicalizeGjcInterstageDataV1(interstageData);
          const value = composeGjcInterstagePromptV1({
            route,
            canonicalRouteInput: canonicalizeJson(JSON.parse(JSON.stringify({ ...expectedOutput, bundle, extra })) as JsonValue),
            interstageData,
            trustedOutputMetadata,
          });
          rememberPrompt(route, interstageData.sessionId, value);
          return value;
        };
        const budget = createReviewWideBudget();
        const executor = context.executor ?? createGjcReviewExecutorAdapter({});
        const trackedTools = new WeakMap<object, SealedEvidenceTool>();
        const toolCounters = new WeakMap<object, ToolCounters>();
        const trackedPromptDigests = new WeakMap<object, Hex>();
        const trackedToolForRoute = (route: DirectRoute, sessionId?: string): SealedEvidenceTool => {
          const underlying = toolForRoute(route, sessionId);
          const tracked = {
            name: underlying.name,
            call: (request: Parameters<SealedEvidenceTool["call"]>[0]): object => {
              const counters = toolCounters.get(underlying);
              if (counters === undefined) throw new TypeError("Missing GJC host tool counters");
              counters.requestBytes += serializedBytes({ op: request.op, args: request.args });
              const result = underlying.call(request);
              counters.resultBytes += serializedBytes(result);
              return result;
            },
            transcript: () => underlying.transcript(),
            transcriptDigest: () => underlying.transcriptDigest(),
          } satisfies SealedEvidenceTool;
          trackedTools.set(tracked, underlying);
          toolCounters.set(underlying, { requestBytes: 0, resultBytes: 0 });
          const queue = promptDigests.get(promptKey(route, sessionId));
          const digest = queue?.shift();
          if (digest === undefined) throw new TypeError(`Missing exact prompt digest for ${promptKey(route, sessionId)}`);
          trackedPromptDigests.set(underlying, digest);
          return tracked;
        };
        const directTool = (route: DirectRoute, sessionId?: string): SealedEvidenceTool | undefined =>
          readerSessions.get(`${route}:${sessionId ?? route}`)?.[0];
        const routeExecutions = new WeakMap<object, RouteExecution>();
        const recordingExecutor: GjcReviewExecutorAdapter = {
          invoke: async (request: GjcReviewExecutorRequest) => {
            const startedAt = Date.now();
            try {
              const response = await executor.invoke(request);
              const finishedAt = Math.max(startedAt, Date.now());
              const underlying = request.tool === undefined ? undefined : (trackedTools.get(request.tool) ?? request.tool);
              if (underlying !== undefined) {
                routeExecutions.set(underlying, {
                  startedAt,
                  finishedAt,
                  outputBytes: response.kind === "success" ? encoder.encode(response.output).byteLength : 0,
                  agentId: DIRECT_AGENT_ID,
                });
              }
              return response;
            } catch (error) {
              const finishedAt = Math.max(startedAt, Date.now());
              const underlying = request.tool === undefined ? undefined : (trackedTools.get(request.tool) ?? request.tool);
              if (underlying !== undefined) routeExecutions.set(underlying, { startedAt, finishedAt, outputBytes: 0, agentId: DIRECT_AGENT_ID });
              throw error;
            }
          },
        };
        try {
          const primary = await runGjcPrimaryReview({
            executor: recordingExecutor,
            isCurrent: current,
            expectedOutput,
            buildPrompt: async (route) => prompt(route, { route }),
            toolForRoute: trackedToolForRoute,
            budget,
          });
          if (primary.kind === "transient") {
            const attempt = primary.attempts.at(-1);
            throw retryableFailure("direct_sdk", `Direct GJC route ${primary.routeId} failed transiently`, new Error(attempt?.diagnosticCode ?? "response_failed"), primary.routeId, attempt?.diagnosticCode === undefined ? undefined : attempt.diagnosticCode);
          }
          if (primary.kind !== "completed") return { verdict: "OWNER_CONFIRMATION_REQUIRED" as const, detail: detail({ state: primary.kind.toUpperCase(), routeId: primary.kind === "exhausted" ? primary.routeId : null, attempts: primary.attempts.length }) };
          const synthesis = await runGjcSynthesis({
            executor: recordingExecutor,
            isCurrent: current,
            expectedOutput,
            primary: primary.results,
            buildChallengerOnePrompt: async (results) => interstagePrompt("Challenger1", { route: "Challenger1" }, {
              route: "Challenger1",
              kind: "challenger1",
              records: { primary: boundedPrimaryInterstageRecords(results) } as unknown as JsonValue,
            }),
            buildChallengerTwoPrompts: async (challenge) => challenge.missedFindings.map((finding) => ({
              candidateId: finding.id,
              prompt: interstagePrompt("Challenger2", { route: "Challenger2", candidateId: finding.id }, {
                route: "Challenger2",
                kind: "challenger2",
                sessionId: finding.id,
                records: { finding } as unknown as JsonValue,
              }),
            })),
            buildSynthesizerPrompt: async (first, second) => interstagePrompt("Synthesizer", { route: "Synthesizer" }, {
              route: "Synthesizer",
              kind: "synthesizer",
              records: { challengerOne: first, challengerTwo: boundedSynthesizerInterstageRecords(first, second) } as unknown as JsonValue,
            }),
            toolForRoute: trackedToolForRoute,
            budget,
          });
          if (synthesis.kind === "transient") {
            const attempt = synthesis.attempts.at(-1);
            throw retryableFailure("direct_sdk", `Direct GJC route ${synthesis.routeId} failed transiently`, new Error(attempt?.diagnosticCode ?? "response_failed"), synthesis.routeId, attempt?.diagnosticCode === undefined ? undefined : attempt.diagnosticCode);
          }
          if (synthesis.kind !== "completed") return { verdict: "OWNER_CONFIRMATION_REQUIRED" as const, detail: detail({ state: synthesis.kind.toUpperCase(), routeId: synthesis.kind === "exhausted" ? synthesis.routeId : null, attempts: synthesis.attempts.length }) };
          const primaryAttempts = primary.attempts;
          const synthesisAttempts = synthesis.attempts;
        if (reviewInput.reviewPolicyId === undefined || reviewInput.reviewConfigId === undefined) {
          throw new TypeError("Direct GJC receipts require review policy and configuration identity");
        }
        const receiptSnapshot = {
          runId: expectedOutput.runId,
          inputDigest: reviewInput.inputDigest,
          rootDigest: sealed.bundle.rootDigest,
          headSha: reviewInput.headSha,
          baseSha: reviewInput.baseSha,
          reviewPolicyId: reviewInput.reviewPolicyId,
          reviewConfigId: reviewInput.reviewConfigId,
        } as const;
        const buildReceipt = (routeId: DirectRoute, sessionId: string | undefined, payload: ReviewModelOutput, tool: SealedEvidenceTool | undefined): GjcReviewReceiptV1 => {
          if (tool === undefined) throw new TypeError(`Missing accepted ${routeId} reader`);
          const execution = routeExecutions.get(tool);
          if (execution === undefined) throw new TypeError(`Missing accepted ${routeId} SDK execution metadata`);
          const counters = toolCounters.get(tool);
          if (counters === undefined) throw new TypeError(`Missing accepted ${routeId} host counters`);
          const promptDigest = trackedPromptDigests.get(tool);
          if (promptDigest === undefined) throw new TypeError(`Missing accepted ${routeId} prompt digest`);
          const transcript = tool.transcript() as ReturnType<SealedEvidenceTool["transcript"]> & Readonly<{ readonly readerId?: unknown }>;
          if (transcript.readerId === undefined) throw new TypeError(`Missing accepted ${routeId} reader identity`);
          const audit = gjcCoverageAuditV1(tool, { ...counters, outputBytes: execution.outputBytes });
          return buildGjcReviewReceiptV1({
            resultId: parseUuid(randomUUID()),
            routeId,
            snapshot: receiptSnapshot,
            routeSpec: routeSpecFor(routeId),
            promptDigest,
            execution: {
              sessionId: `${routeId}:${sessionId ?? routeId}`,
              agentId: execution.agentId,
              modelId: routeSpecFor(routeId).modelId,
              sdkBuild: routeSpecFor(routeId).sdkBuild,
              startedAt: execution.startedAt,
              finishedAt: execution.finishedAt,
              terminal: "completed",
              retry: 0,
            },
            audit: { readerId: parseUuid(transcript.readerId), transcriptDigest: audit.transcriptDigest, rawCoverageDigest: audit.rawCoverageDigest, counters: audit.counters },
            normalizedCoverageDigest: audit.normalizedCoverageDigest,
            payload,
          });
        };
        const activePrimaryRoutes = ["P1", "P2", "P3", "P4", "P5"] as const;
        let primaryReceipts: readonly GjcReviewReceiptV1[];
        let challengerOneReceipt: GjcReviewReceiptV1;
        let challengerTwoReceipts: readonly GjcReviewReceiptV1[];
        let synthesizerReceipt: GjcReviewReceiptV1;
        try {
          primaryReceipts = activePrimaryRoutes.map((route) => buildReceipt(route, undefined, primary.results.get(route)!, directTool(route)));
          challengerOneReceipt = buildReceipt("Challenger1", undefined, synthesis.challengerOne, directTool("Challenger1"));
          challengerTwoReceipts = [...synthesis.challengerTwo].sort((left, right) => left.result.candidateId < right.result.candidateId ? -1 : left.result.candidateId > right.result.candidateId ? 1 : 0).map((challenge) => {
            const candidateId = challenge.result.candidateId;
            return buildReceipt("Challenger2", candidateId, challenge, directTool("Challenger2", candidateId));
          });
          synthesizerReceipt = buildReceipt("Synthesizer", undefined, synthesis.value, directTool("Synthesizer"));
        } catch (error) {
          throw retryableFailure("evidence_recording", "GJC immutable review receipt recording failed", error);
        }
        const receipts = [...primaryReceipts, challengerOneReceipt, ...challengerTwoReceipts, synthesizerReceipt];
        const acceptedTranscripts: readonly GjcAcceptedTranscriptV1[] = [
          ...activePrimaryRoutes.map((route, index) => ({ receiptId: primaryReceipts[index]!.result.resultId, transcript: directTool(route)!.transcript() })),
          { receiptId: challengerOneReceipt.result.resultId, transcript: directTool("Challenger1")!.transcript() },
          ...challengerTwoReceipts.map((receipt) => ({ receiptId: receipt.result.resultId, transcript: directTool("Challenger2", receipt.result.payload.kind === "challenger2" ? receipt.result.payload.result.candidateId : undefined)!.transcript() })),
          { receiptId: synthesizerReceipt.result.resultId, transcript: directTool("Synthesizer")!.transcript() },
        ];
        const acceptedTool = (tool: SealedEvidenceTool | undefined, accepted: boolean): SealedEvidenceTool | undefined => accepted ? tool : undefined;
        const validateEvidence = (tool: SealedEvidenceTool | undefined, validate: (accepted: SealedEvidenceTool) => void): boolean =>
          tool !== undefined && modelEvidenceIsValid(() => validate(tool));
        let evidenceValid = true;
        for (const result of primary.results.values()) {
          if (result.findings.length > 0) {
            const attempt = primaryAttempts[Number(result.perspectiveId.slice(1)) - 1];
            evidenceValid &&= validateEvidence(acceptedTool(directTool(result.perspectiveId), attempt?.kind === "success"), (tool) => {
              for (const finding of result.findings) validateFindingEvidence(finding, sealed, tool);
            });
          }
        }
        if (synthesis.challengerOne.missedFindings.length > 0 || synthesis.challengerOne.results.length > 0) {
          evidenceValid &&= validateEvidence(acceptedTool(directTool("Challenger1"), synthesisAttempts[0]?.kind === "success"), (tool) => {
            for (const finding of synthesis.challengerOne.missedFindings) validateFindingEvidence(finding, sealed, tool);
            for (const disposition of synthesis.challengerOne.results) validateDispositionEvidence(disposition, sealed, "Challenger1", tool);
          });
        }
        for (const [index, challenge] of synthesis.challengerTwo.entries()) {
          const candidateId = challenge.result.candidateId;
          evidenceValid &&= validateEvidence(acceptedTool(directTool("Challenger2", candidateId), synthesisAttempts[index + 1]?.kind === "success"), (tool) =>
            validateDispositionEvidence(challenge.result, sealed, "Challenger2", tool));
        }
        const receiptReference = (receipt: GjcReviewReceiptV1): JsonValue => ({
          routeId: receipt.result.routeId,
          receiptId: receipt.result.resultId,
          resultDigest: receipt.result.resultDigest,
          logicalDigest: receipt.logical.logicalDigest,
          ...(receipt.result.payload.kind === "challenger2" ? { candidateId: receipt.result.payload.result.candidateId } : {}),
        });
        const retainedResults = {
          primary: [...primary.results.values()],
          challengerOne: synthesis.challengerOne,
          challengerTwo: synthesis.challengerTwo,
          receipts: {
            primary: primaryReceipts.map(receiptReference),
            challengerOne: receiptReference(challengerOneReceipt),
            challengerTwo: challengerTwoReceipts.map(receiptReference),
            synthesizer: receiptReference(synthesizerReceipt),
          },
        } as unknown as JsonValue;
        if (!job.claimToken) throw new Error(`Review job ${job.id} is missing a claim token`);
        const evidenceAttempt = context.repositories.getRunningReviewAttempt(job.id, job.claimToken) ?? { runId: job.claimToken, attempt: 0 };
        if (!await current()) return { verdict: "OWNER_CONFIRMATION_REQUIRED" as const, detail: detail({ state: "STALE_REVIEW_IDENTITY", headSha: job.headSha }) };
        try {
          await persistEvidence(context.evidenceRoot, evidenceAttempt, sealed, reviewInput, retainedResults, receipts, acceptedTranscripts);
        } catch (error) {
          throw retryableFailure("evidence_persistence", "GJC immutable evidence persistence failed", error);
        }
        if (!await current()) return { verdict: "OWNER_CONFIRMATION_REQUIRED" as const, detail: detail({ state: "STALE_REVIEW_IDENTITY", headSha: job.headSha }) };
        if (context.evidenceRoot !== undefined) {
          try {
            context.repositories.recordReviewEvidence(evidenceAttempt.runId);
          } catch (error) {
            throw retryableFailure("evidence_recording", "GJC immutable evidence recording failed", error);
          }
        }
        const evidenceDigest = sha256Hex(canonicalizeJson({ bundle, primary: [...primary.results.values()], challengerOne: synthesis.challengerOne, challengerTwo: synthesis.challengerTwo } as JsonValue));
        const { result: aggregate, valid: aggregateValid } = aggregateReviewSafely([...primary.results.values()], synthesis.challengerOne, new Map(synthesis.challengerTwo.map((challenge) => [challenge.result.candidateId, challenge.result])));
        evidenceValid &&= aggregateValid;
        const primaryTools = activePrimaryRoutes.map((route, index) => acceptedTool(directTool(route), primaryAttempts[index]?.kind === "success"));
        const challengerOneTool = acceptedTool(directTool("Challenger1"), synthesisAttempts[0]?.kind === "success");
        const challengerTwoTools = synthesis.challengerTwo.map((challenge, index) => acceptedTool(directTool("Challenger2", challenge.result.candidateId), synthesisAttempts[index + 1]?.kind === "success"));
        const synthesizerTool = acceptedTool(directTool("Synthesizer"), synthesisAttempts.at(-1)?.kind === "success");
        const routeCoverageSatisfied = primaryTools.every((tool) => tool !== undefined && hasMeaningfulCoverage(tool))
          && challengerOneTool !== undefined && hasMeaningfulCoverage(challengerOneTool)
          && challengerTwoTools.every((tool) => tool !== undefined && hasMeaningfulCoverage(tool));
        const p4ReadExactHeadCi = primaryTools[3] !== undefined && hasReadEvidence(primaryTools[3], sealed.ciEntryId);
        const coverageTools = [...primaryTools, challengerOneTool, ...challengerTwoTools];
        const coverageSatisfied = routeCoverageSatisfied && p4ReadExactHeadCi
          && coverageTools.every((tool): tool is SealedEvidenceTool => tool !== undefined)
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
        } finally {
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