import { readFileSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalizeJson, sha256Hex } from "../contracts/canonical.js";
import type { PullRequestReview } from "../github-user/gh-gateway.js";
import type { ReviewAnalysisBootstrap, ReviewAnalysisCompletion, ReviewAnalysisRecord } from "./review-analysis-process.js";

export const GJC_QUALITY_REVIEW_PROMPT = readFileSync(
  new URL("./gjc-quality-review-prompt.txt", import.meta.url),
  "utf8",
);
export const GJC_QUALITY_REVIEW_PROMPT_DIGEST = sha256Hex(GJC_QUALITY_REVIEW_PROMPT);
export const GJC_REVIEW_PROTOCOL = "gjc-native-quality-v1" as const;

const commentReviewHeadPattern = /^[0-9a-f]{40}$/;

export function commentReviewMarker(headSha: string): string {
  if (headSha.length !== 40 || !commentReviewHeadPattern.test(headSha))
    throw new TypeError("Comment-review head SHA must be a lowercase 40-character Git commit ID");
  return `<!-- parang:gjc-comment-review:${headSha} -->`;
}

export function isCommentReviewCompletion(review: PullRequestReview): boolean {
  if (
    review.state !== "COMMENTED" ||
    review.commitId.length !== 40 ||
    !commentReviewHeadPattern.test(review.commitId) ||
    !Number.isFinite(Date.parse(review.submittedAt)) ||
    typeof review.body !== "string"
  )
    return false;
  const markers = review.body.match(/<!-- parang:gjc-comment-review:/g) ?? [];
  return markers.length === 1 && review.body.includes(commentReviewMarker(review.commitId));
}

export function gjcReviewPolicyBinding(): Readonly<{
  protocol: typeof GJC_REVIEW_PROTOCOL;
  promptDigest: string;
}> {
  return Object.freeze({ protocol: GJC_REVIEW_PROTOCOL, promptDigest: GJC_QUALITY_REVIEW_PROMPT_DIGEST });
}

export function gjcReviewPolicyDigest(): string {
  return sha256Hex(canonicalizeJson(gjcReviewPolicyBinding()));
}

export interface ConfinedGjcAnalysisInput {
  /** Host-created corpus/control metadata; never an incoming PR's executable configuration. */
  readonly corpusPath: string;
  /** Independently sealed static objects; mounted read-only at their original identity. */
  readonly frozenCorpusPath?: string;
  readonly statePath: string;
  readonly modelSocketDirectory: string;
  readonly bootstrap: Omit<
    ReviewAnalysisBootstrap,
    "cwd" | "agentDir" | "sessionsDir" | "modelSocketPath" | "onRecord" | "onReady" | "signal"
  >;
  readonly onReady?: (root: { agentId: string; sessionId: string }) => Promise<void>;
  readonly onRecord: (record: ReviewAnalysisRecord) => Promise<unknown>;
  readonly signal?: AbortSignal;
}

async function analysisPrivateDirectory(path: string): Promise<string> {
  const canonical = await realpath(path);
  const stat = await lstat(path);
  if (
    canonical !== resolve(path) ||
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0
  ) {
    throw new Error("Analysis paths must be private owned directories, not symlinks");
  }
  return canonical;
}

async function analysisDiagnostics(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  let retained = Buffer.alloc(0);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return retained.toString("utf8");
      retained = Buffer.concat([retained, value]).subarray(-65_536);
    }
  } finally {
    reader.releaseLock();
  }
}

/** Returns analysis data, not accepted publication authority. No production switch before prerequisite gates. */
export async function runConfinedGjcAnalysis(input: ConfinedGjcAnalysisInput): Promise<ReviewAnalysisCompletion> {
  input.signal?.throwIfAborted();
  const remaining = input.bootstrap.deadlineMs - Date.now();
  if (!Number.isFinite(remaining) || remaining <= 0 || remaining > 60 * 60_000)
    throw new Error("Invalid analysis deadline");
  const corpus = await analysisPrivateDirectory(input.corpusPath);
  const state = await analysisPrivateDirectory(input.statePath);
  const modelDirectory = await analysisPrivateDirectory(input.modelSocketDirectory);
  const frozenCorpus =
    input.frozenCorpusPath === undefined ? undefined : await analysisPrivateDirectory(input.frozenCorpusPath);
  if (
    frozenCorpus &&
    [corpus, state, modelDirectory].some(
      (path) => path === frozenCorpus || path.startsWith(`${frozenCorpus}/`) || frozenCorpus.startsWith(`${path}/`),
    )
  )
    throw new Error("Frozen corpus must be separate from writable analysis state");
  for (const path of [join(corpus, ".gjc"), join(state, "agent"), join(state, "sessions")]) {
    if ((await realpath(path)) !== path || !(await lstat(path)).isDirectory())
      throw new Error("Invalid analysis runtime directory");
  }
  const app = fileURLToPath(new URL("../../", import.meta.url));
  const boot: Omit<ReviewAnalysisBootstrap, "onRecord" | "onReady" | "signal"> = {
    ...input.bootstrap,
    cwd: corpus,
    agentDir: "/state/agent",
    sessionsDir: "/state/sessions",
    modelSocketPath: "/model/gateway.sock",
  };
  if (Buffer.byteLength(JSON.stringify(boot)) > 1_048_576) throw new Error("Analysis bootstrap exceeds 1 MiB");
  const records = new Map<number, ReviewAnalysisRecord>();
  let acceptedFinalSequence: number | undefined;
  let rootIdentity: { agentId: string; sessionId: string } | undefined;
  let bytes = 0;
  let failure: Error | undefined;
  let completion: ReviewAnalysisCompletion | undefined;
  let processing = Promise.resolve();
  let rejectStopped!: (error: Error) => void;
  const stopped = new Promise<never>((_resolve, reject) => {
    rejectStopped = reject;
  });
  // The rejection is also consumed by the active record/exit race below.
  void stopped.catch(() => {});
  const child = Bun.spawn(
    [
      "/usr/bin/bwrap",
      "--unshare-all",
      "--die-with-parent",
      "--new-session",
      "--ro-bind",
      "/usr",
      "/usr",
      "--ro-bind",
      "/lib",
      "/lib",
      "--ro-bind",
      "/lib64",
      "/lib64",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--tmpfs",
      "/tmp",
      "--dir",
      "/runtime",
      "--dir",
      "/runtime/app",
      "--ro-bind",
      process.execPath,
      "/runtime/bun",
      "--ro-bind",
      join(app, "src"),
      "/runtime/app/src",
      "--ro-bind",
      join(app, "node_modules"),
      "/runtime/app/node_modules",
      "--ro-bind",
      corpus,
      corpus,
      "--bind",
      join(corpus, ".gjc"),
      join(corpus, ".gjc"),
      "--bind",
      state,
      "/state",
      "--ro-bind",
      modelDirectory,
      "/model",
      ...(frozenCorpus === undefined ? [] : ["--ro-bind", frozenCorpus, frozenCorpus]),
      "--chdir",
      corpus,
      "--",
      "/runtime/bun",
      "--no-env-file",
      "run",
      "/runtime/app/src/runtime/review-analysis-process.ts",
      "--child",
    ],
    {
      env: {
        PATH: "/usr/bin:/bin",
        HOME: "/state/home",
        GJC_CODING_AGENT_DIR: "/state/agent",
        TMPDIR: "/tmp",
        BUN_INSTALL_CACHE_DIR: "/state/bun-cache",
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "/state/transpiler",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      ipc(message: unknown, process) {
        processing = processing
          .then(async () => {
            if (failure) return;
            if (!message || typeof message !== "object") throw new Error("Invalid analysis IPC frame");
            const frame = message as Record<string, unknown>;
            if (frame.type === "ready") {
              const root = frame.root as { agentId?: unknown; sessionId?: unknown } | undefined;
              if (
                rootIdentity ||
                records.size ||
                frame.runId !== boot.runId ||
                !root ||
                typeof root.agentId !== "string" ||
                !root.agentId ||
                typeof root.sessionId !== "string" ||
                !root.sessionId
              )
                throw new Error("Invalid native root acknowledgement");
              rootIdentity = { agentId: root.agentId, sessionId: root.sessionId };
              await Promise.race([input.onReady?.(rootIdentity), stopped]);
              if (failure || Date.now() >= boot.deadlineMs)
                throw failure ?? new Error("Native root acknowledgement exceeded deadline");
              process.send({ type: "ready_ack" });
              return;
            }
            if (frame.type === "failed")
              throw new Error(typeof frame.reason === "string" ? frame.reason.slice(0, 4_000) : "Analysis failed");
            if (frame.type === "complete") {
              if (completion || !frame.result || typeof frame.result !== "object")
                throw new Error("Duplicate or invalid analysis completion");
              completion = frame.result as ReviewAnalysisCompletion;
              return;
            }
            if (
              frame.type !== "record" ||
              !rootIdentity ||
              completion ||
              !frame.record ||
              typeof frame.record !== "object"
            )
              throw new Error("Unexpected analysis IPC frame");
            const record = frame.record as ReviewAnalysisRecord;
            const body = JSON.stringify(record.payload);
            if (
              record.runId !== boot.runId ||
              record.sequence !== records.size + 1 ||
              !["evidence", "final", "control"].includes(record.kind) ||
              (record.kind !== "evidence" && record.taskDepth !== 0) ||
              (record.kind === "control" && !boot.submissionProtocol) ||
              typeof record.sessionId !== "string" ||
              !record.sessionId ||
              typeof record.agentId !== "string" ||
              !record.agentId ||
              typeof record.toolCallId !== "string" ||
              !record.toolCallId ||
              !Number.isSafeInteger(record.taskDepth) ||
              record.taskDepth < 0 ||
              typeof body !== "string" ||
              record.bytes !== Buffer.byteLength(body) ||
              record.bytes > 8 * 1_024 * 1_024 ||
              record.sha256 !== sha256Hex(body) ||
              bytes + record.bytes > 64 * 1_024 * 1_024
            )
              throw new Error("Invalid analysis record binding");
            if (Date.now() >= boot.deadlineMs) throw new Error("Analysis record arrived after deadline");
            const response = await Promise.race([input.onRecord(record), stopped]);
            if (response !== undefined && Buffer.byteLength(JSON.stringify(response)) > 1_048_576)
              throw new Error("Host record acknowledgement is oversized");
            if (record.kind === "final") {
              if (boot.submissionProtocol) {
                if (
                  !response ||
                  typeof response !== "object" ||
                  !["accepted", "revision_required"].includes(String((response as { status?: unknown }).status))
                )
                  throw new Error("Host final decision is invalid");
                if ((response as { status: string }).status === "accepted") {
                  if (acceptedFinalSequence !== undefined) throw new Error("Duplicate accepted final result");
                  acceptedFinalSequence = record.sequence;
                }
              } else acceptedFinalSequence = record.sequence;
            }
            if (failure || Date.now() >= boot.deadlineMs)
              throw failure ?? new Error("Analysis acknowledgement missed deadline");
            records.set(record.sequence, record);
            bytes += record.bytes;
            process.send({ type: "ack", sequence: record.sequence, ...(response === undefined ? {} : { response }) });
          })
          .catch((error: unknown) => {
            failure = error instanceof Error ? error : new Error(String(error));
            rejectStopped(failure);
            process.kill();
          });
      },
    },
  );
  const abort = () => {
    failure ??= new Error("Analysis aborted");
    rejectStopped(failure);
    child.kill();
  };
  const timer = setTimeout(
    () => {
      failure ??= new Error("Analysis deadline expired");
      rejectStopped(failure);
      child.kill();
    },
    Math.max(1, boot.deadlineMs - Date.now()),
  );
  input.signal?.addEventListener("abort", abort, { once: true });
  if (input.signal?.aborted) abort();
  const stdout = analysisDiagnostics(child.stdout);
  const stderr = analysisDiagnostics(child.stderr);
  try {
    child.send({ type: "boot", input: boot });
    const [exitCode, _stdout, diagnostic] = await Promise.all([child.exited, stdout, stderr]);
    if (failure) throw new Error(`${failure.message}: ${diagnostic.slice(-4_000)}`, { cause: failure });
    await Promise.race([processing, stopped]);
    if (failure) throw failure;
    if (exitCode !== 0) throw new Error(`Analysis exited with code ${exitCode}: ${diagnostic.slice(-4_000)}`);
    if (
      !completion ||
      completion.runId !== boot.runId ||
      completion.recordCount !== records.size ||
      !Array.isArray(completion.sessionIds) ||
      new Set(completion.sessionIds).size !== completion.sessionIds.length
    )
      throw new Error("Incomplete analysis result");
    const allFinals = [...records.values()].filter((record) => record.kind === "final");
    const finals = allFinals.filter((record) => record.sequence === acceptedFinalSequence);
    if (
      finals.length !== 1 ||
      !rootIdentity ||
      finals[0]?.agentId !== rootIdentity.agentId ||
      finals[0]?.sessionId !== rootIdentity.sessionId ||
      (!boot.submissionProtocol && allFinals.length !== 1) ||
      finals[0]!.taskDepth !== 0 ||
      JSON.stringify(completion.final) !== JSON.stringify(finals[0]) ||
      [...records.values()].some((record) => !completion!.sessionIds.includes(record.sessionId))
    )
      throw new Error("Final analysis result binding mismatch");
    const lineage = completion.nativeLineage;
    const attempts = lineage?.attempts;
    if (
      !lineage ||
      lineage.rootSessionId !== finals[0]!.sessionId ||
      lineage.rootAgentId !== finals[0]!.agentId ||
      !Array.isArray(attempts) ||
      attempts.length > 256 ||
      !Array.isArray(lineage.replacements) ||
      Buffer.byteLength(JSON.stringify(lineage)) > 8 * 1024 * 1024
    )
      throw new Error("Native lineage receipt is invalid");
    const identities = new Map<string, string>([[lineage.rootAgentId, lineage.rootSessionId]]);
    const sessions = new Set([lineage.rootSessionId]);
    const jobs = new Set<string>();
    const byId = new Map(attempts.map((attempt) => [attempt.subagentId, attempt]));
    if (byId.size !== attempts.length) throw new Error("Duplicate native attempt identity");
    for (const attempt of attempts) {
      if (
        [
          attempt.subagentId,
          attempt.agentId,
          attempt.sessionId,
          attempt.ownerId,
          attempt.ownerSessionId,
          attempt.toolCallId,
          attempt.jobId,
          attempt.generation,
        ].some((value) => typeof value !== "string" || !value || value.length > 256) ||
        attempt.agentId !== attempt.subagentId ||
        sessions.has(attempt.sessionId) ||
        identities.has(attempt.agentId) ||
        jobs.has(`${attempt.jobId}\0${attempt.generation}`) ||
        !/^[0-9a-f]{64}$/.test(attempt.contractSha256) ||
        typeof attempt.explicitSchema !== "boolean" ||
        !["completed", "failed"].includes(attempt.status) ||
        !Array.isArray(attempt.failures) ||
        (attempt.status === "failed" && attempt.failures.length === 0) ||
        !Array.isArray(attempt.resourceRunIds) ||
        attempt.resourceRunIds.length === 0 ||
        attempt.resourceRunIds.some((id: unknown) => typeof id !== "string" || !id || id.length > 256) ||
        !Array.isArray(attempt.evidenceSequences) ||
        !Number.isSafeInteger(attempt.dispatchOrder) ||
        attempt.dispatchOrder < 1 ||
        !Number.isSafeInteger(attempt.cleanupOrder) ||
        attempt.cleanupOrder <= attempt.dispatchOrder ||
        attempt.jobPromiseResolved !== true ||
        attempt.registryRemoved !== true ||
        attempt.disposeResolved !== true ||
        attempt.settlement !== "settled"
      )
        throw new Error("Native attempt proof is incomplete");
      identities.set(attempt.agentId, attempt.sessionId);
      sessions.add(attempt.sessionId);
      jobs.add(`${attempt.jobId}\0${attempt.generation}`);
      const evidence = [...records.values()].filter(
        (record) => record.kind === "evidence" && record.sessionId === attempt.sessionId,
      );
      if (
        evidence.some((record) => record.agentId !== attempt.agentId || record.taskDepth < 1) ||
        JSON.stringify(evidence.map((record) => record.sequence)) !== JSON.stringify(attempt.evidenceSequences)
      )
        throw new Error("Native attempt evidence binding mismatch");
    }
    if (
      sessions.size !== completion.sessionIds.length ||
      completion.sessionIds.some((id) => !sessions.has(id)) ||
      attempts.some((attempt) => identities.get(attempt.ownerId) !== attempt.ownerSessionId)
    )
      throw new Error("Native lineage ownership mismatch");
    const covered = new Set<string>();
    for (const edge of lineage.replacements) {
      const failed = byId.get(edge.failedSubagentId);
      const replacement = byId.get(edge.replacementSubagentId);
      if (
        !failed ||
        !replacement ||
        covered.has(failed.subagentId) ||
        failed.status !== "failed" ||
        replacement.status !== "completed" ||
        !failed.explicitSchema ||
        !replacement.explicitSchema ||
        failed.ownerId !== replacement.ownerId ||
        failed.ownerSessionId !== replacement.ownerSessionId ||
        failed.contractSha256 !== replacement.contractSha256 ||
        failed.cleanupOrder >= replacement.dispatchOrder
      )
        throw new Error("Native replacement lineage mismatch");
      covered.add(failed.subagentId);
    }
    if (attempts.some((attempt) => attempt.status === "failed" && !covered.has(attempt.subagentId)))
      throw new Error("Unresolved native failure remains");
    if (Date.now() >= boot.deadlineMs) throw new Error("Analysis completion arrived after deadline");
    return completion;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", abort);
    child.kill();
    await Promise.allSettled([child.exited, stdout, stderr]);
  }
}
