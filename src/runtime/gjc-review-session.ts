import { readFileSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalizeJson, sha256Hex } from "../contracts/canonical.js";
import type { PullRequestReview } from "../github-user/gh-gateway.js";
import {
  FrozenReviewInspectionUsageError,
  type FrozenReviewInspection,
  type FrozenReviewInspectionResult,
} from "../review/frozen-corpus.js";
import type {
  ReviewAnalysisBootstrap,
  ReviewAnalysisCompletion,
  ReviewAnalysisRecord,
  V1TaskDispatchRejection,
  V1TaskDispatchRejectionCode,
} from "./review-analysis-process.js";

const baselineReviewPrompt = readFileSync(new URL("../review/baseline-review-prompt.txt", import.meta.url), "utf8");
const analysisPolicyStart = "## **Review Axes**";
const analysisPolicyEnd = "## **Final Review Format**";
const analysisPolicyAnchor = "{{GJC_REVIEW_ANALYSIS_POLICY}}";
const qualityReviewTemplate = readFileSync(new URL("./gjc-quality-review-prompt.txt", import.meta.url), "utf8");
if (
  baselineReviewPrompt.split(analysisPolicyStart).length !== 2 ||
  baselineReviewPrompt.split(analysisPolicyEnd).length !== 2 ||
  baselineReviewPrompt.indexOf(analysisPolicyEnd) <= baselineReviewPrompt.indexOf(analysisPolicyStart) ||
  qualityReviewTemplate.split(analysisPolicyAnchor).length !== 2
)
  throw new Error("Review analysis policy boundaries and template anchor must be unique and ordered");
export const GJC_REVIEW_ANALYSIS_POLICY = baselineReviewPrompt.slice(
  baselineReviewPrompt.indexOf(analysisPolicyStart),
  baselineReviewPrompt.indexOf(analysisPolicyEnd),
);
export const GJC_QUALITY_REVIEW_PROMPT = qualityReviewTemplate.replace(
  analysisPolicyAnchor,
  () => GJC_REVIEW_ANALYSIS_POLICY,
);
export const GJC_QUALITY_REVIEW_PROMPT_DIGEST = sha256Hex(GJC_QUALITY_REVIEW_PROMPT);
export const GJC_REVIEW_PROTOCOL = "gjc-native-quality-v1" as const;

const commentReviewHeadPattern = /^[0-9a-f]{40}$/;
const v1TaskDispatchRejectionCodes: readonly V1TaskDispatchRejectionCode[] = [
  "root_task_children_forbidden",
  "missing_child_record_capability",
  "invalid_task_contract",
  "replay_dispatch_setup",
  "missing_task_context",
];

export class ConfinedGjcAnalysisFailure extends Error {
  constructor(readonly v1TaskDispatchRejection?: V1TaskDispatchRejection) {
    super(
      v1TaskDispatchRejection === undefined
        ? "Confined analysis failed"
        : "Native v1 task dispatch was rejected by host policy",
    );
  }
}

function parseV1TaskDispatchRejection(value: unknown): V1TaskDispatchRejection | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const rejection = value as Record<string, unknown>;
  if (
    Object.keys(rejection).length !== 5 ||
    Object.keys(rejection).some(
      (key) => !["version", "kind", "code", "completedDispatches", "dispatchOrdinal"].includes(key),
    ) ||
    rejection.version !== 1 ||
    rejection.kind !== "v1_task_dispatch_rejected" ||
    typeof rejection.code !== "string" ||
    !v1TaskDispatchRejectionCodes.includes(rejection.code as V1TaskDispatchRejectionCode) ||
    typeof rejection.completedDispatches !== "number" ||
    !Number.isSafeInteger(rejection.completedDispatches) ||
    rejection.completedDispatches < 0 ||
    rejection.completedDispatches > 256 ||
    typeof rejection.dispatchOrdinal !== "number" ||
    !Number.isSafeInteger(rejection.dispatchOrdinal) ||
    rejection.dispatchOrdinal < 1 ||
    rejection.dispatchOrdinal > 256 ||
    rejection.dispatchOrdinal !== rejection.completedDispatches + 1
  )
    return undefined;
  return Object.freeze({
    version: 1,
    kind: "v1_task_dispatch_rejected",
    code: rejection.code as V1TaskDispatchRejectionCode,
    completedDispatches: rejection.completedDispatches,
    dispatchOrdinal: rejection.dispatchOrdinal,
  });
}

function v1TaskDispatchRejectionFromError(error: unknown): V1TaskDispatchRejection | undefined {
  if (error instanceof ConfinedGjcAnalysisFailure) return error.v1TaskDispatchRejection;
  if (error instanceof AggregateError) {
    for (const nested of error.errors) {
      const rejection = v1TaskDispatchRejectionFromError(nested);
      if (rejection) return rejection;
    }
  }
  if (error instanceof Error && "cause" in error) return v1TaskDispatchRejectionFromError(error.cause);
  return undefined;
}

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
    | "cwd"
    | "agentDir"
    | "sessionsDir"
    | "modelSocketPath"
    | "onRecord"
    | "onReady"
    | "onRootToolProgress"
    | "onInspect"
    | "signal"
  >;
  readonly onReady?: (root: { agentId: string; sessionId: string }) => Promise<void>;
  readonly onRecord: (record: ReviewAnalysisRecord) => Promise<unknown>;
  /** Trusted host inspection of the frozen corpus; unavailable to the bootstrap wire. */
  readonly onInspect?: (request: FrozenReviewInspection) => Promise<FrozenReviewInspectionResult>;
  /** Zero-payload liveness signal for a dispatched root tool only. */
  readonly onRootToolProgress?: () => void | Promise<void>;
  /** Host-only cleanup observation, invoked once for every terminal path. */
  readonly onTerminal?: () => void;
  readonly signal?: AbortSignal;
  /** Absolute host shutdown cutoff reserved before the durable review deadline. */
  readonly shutdownDeadlineMs?: number;
  /** Grace for the child-owned abort/settlement path before host escalation. */
  readonly shutdownGraceMs?: number;
  /** Test-only lifecycle seam; production always starts the confined process. */
  readonly childLifecycle?: GjcAnalysisChildLifecycle;
}

/** The containment leader and its diagnostic streams are independently observable. */
export interface GjcAnalysisChildLifecycle {
  readonly exited: Promise<number>;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  send(message: unknown): void;
  kill(signal?: number): void;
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

interface AnalysisDiagnostics {
  readonly drained: Promise<string>;
  cancel(): Promise<void>;
  readonly eof: () => boolean;
}

function analysisDiagnostics(stream: ReadableStream<Uint8Array>): AnalysisDiagnostics {
  const reader = stream.getReader();
  let retained = Buffer.alloc(0);
  let cancelled = false;
  let reachedEof = false;
  const drained = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) {
          reachedEof = !cancelled;
          return retained.toString("utf8");
        }
        retained = Buffer.concat([retained, value]).subarray(-65_536);
      }
    } finally {
      reader.releaseLock();
    }
  })();
  return {
    drained,
    async cancel() {
      cancelled = true;
      await reader.cancel();
    },
    eof: () => reachedEof,
  };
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
  const boot: Omit<ReviewAnalysisBootstrap, "onRecord" | "onReady" | "onRootToolProgress" | "onInspect" | "signal"> = {
    ...input.bootstrap,
    cwd: corpus,
    agentDir: "/state/agent",
    sessionsDir: "/state/sessions",
    modelSocketPath: "/model/gateway.sock",
  };
  if (Buffer.byteLength(JSON.stringify(boot)) > 1_048_576) throw new Error("Analysis bootstrap exceeds 1 MiB");
  const shutdownDeadlineMs = input.shutdownDeadlineMs ?? boot.deadlineMs;
  const shutdownGraceMs = input.shutdownGraceMs ?? 5_000;
  if (
    !Number.isFinite(shutdownDeadlineMs) ||
    shutdownDeadlineMs <= Date.now() ||
    !Number.isFinite(shutdownGraceMs) ||
    shutdownGraceMs <= 0 ||
    shutdownGraceMs > 60_000
  )
    throw new Error("Invalid analysis shutdown budget");
  const records = new Map<number, ReviewAnalysisRecord>();
  let inspectionSequence = 0;
  let acceptedFinalSequence: number | undefined;
  let rootIdentity: { agentId: string; sessionId: string } | undefined;
  let rootReady = false;
  let bytes = 0;
  let failure: Error | undefined;
  let completion: ReviewAnalysisCompletion | undefined;
  let terminalObserved = false;
  const terminal = () => {
    if (terminalObserved) return;
    terminalObserved = true;
    input.onTerminal?.();
  };
  let processing = Promise.resolve();
  let rejectStopped!: (error: Error) => void;
  const stopped = new Promise<never>((_resolve, reject) => {
    rejectStopped = reject;
  });
  // The rejection is also consumed by the active record/exit race below.
  void stopped.catch(() => {});
  const child: GjcAnalysisChildLifecycle =
    input.childLifecycle ??
    (Bun.spawn(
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
                rootReady = true;
                return;
              }
              if (frame.type === "failed") {
                terminal();
                if (frame.failure !== undefined) {
                  if (Object.keys(frame).length !== 2 || !Object.hasOwn(frame, "failure"))
                    throw new Error("Invalid analysis failure observation");
                  const rejection = parseV1TaskDispatchRejection(frame.failure);
                  if (!rejection) throw new Error("Invalid analysis failure observation");
                  throw new ConfinedGjcAnalysisFailure(rejection);
                }
                throw new Error(typeof frame.reason === "string" ? frame.reason.slice(0, 4_000) : "Analysis failed");
              }
              if (frame.type === "complete") {
                terminal();
                if (completion || !frame.result || typeof frame.result !== "object")
                  throw new Error("Duplicate or invalid analysis completion");
                completion = frame.result as ReviewAnalysisCompletion;
                return;
              }
              if (frame.type === "root_tool_progress") {
                if (!rootIdentity || completion || Object.keys(frame).length !== 1)
                  throw new Error("Unexpected analysis IPC frame");
                await Promise.race([input.onRootToolProgress?.(), stopped]);
                return;
              }
              if (frame.type === "inspect_request") {
                if (
                  !rootReady ||
                  completion ||
                  !input.onInspect ||
                  Object.keys(frame).length !== 3 ||
                  !Object.hasOwn(frame, "id") ||
                  !Object.hasOwn(frame, "request") ||
                  !Number.isSafeInteger(frame.id) ||
                  (frame.id as number) !== inspectionSequence + 1 ||
                  (frame.id as number) > 1_024
                )
                  throw new Error("Invalid analysis inspection frame");
                const request = frame.request;
                if (!request || typeof request !== "object" || Array.isArray(request))
                  throw new Error("Invalid analysis inspection request");
                const fields: Record<string, readonly string[]> = {
                  metadata: ["op", "offset", "limit"],
                  tree: ["op", "sha", "recursive", "offset", "limit"],
                  blob: ["op", "sha", "offset", "limit"],
                  history: ["op", "sha", "offset", "limit"],
                  diff: ["op", "baseSha", "headSha", "offset", "limit"],
                };
                const page = request as Record<string, unknown>;
                const allowed =
                  typeof page.op === "string" && Object.hasOwn(fields, page.op) ? fields[page.op] : undefined;
                if (
                  !allowed ||
                  Object.keys(page).some((key) => !allowed.includes(key)) ||
                  !Object.hasOwn(page, "op") ||
                  (page.offset !== undefined && (!Number.isSafeInteger(page.offset) || (page.offset as number) < 0)) ||
                  (page.limit !== undefined &&
                    (!Number.isSafeInteger(page.limit) ||
                      (page.limit as number) < 1 ||
                      (page.limit as number) > 65_536)) ||
                  (page.op === "tree" && page.recursive !== undefined && typeof page.recursive !== "boolean") ||
                  (page.op !== "metadata" && page.op !== "diff" && !/^[0-9a-f]{40}$/.test(String(page.sha))) ||
                  (page.op === "diff" &&
                    (!/^[0-9a-f]{40}$/.test(String(page.baseSha)) || !/^[0-9a-f]{40}$/.test(String(page.headSha)))) ||
                  Buffer.byteLength(JSON.stringify(page)) > 1_024
                )
                  throw new Error("Invalid analysis inspection request");
                inspectionSequence++;
                if (Date.now() >= boot.deadlineMs) throw new Error("Analysis inspection exceeded deadline");
                let inspectionTimer: ReturnType<typeof setTimeout> | undefined;
                let result: FrozenReviewInspectionResult;
                try {
                  result = await Promise.race([
                    input.onInspect(page as unknown as FrozenReviewInspection),
                    stopped,
                    new Promise<never>((_resolve, reject) => {
                      inspectionTimer = setTimeout(
                        () => reject(new Error("Host inspection exceeded page deadline")),
                        Math.min(120_000, Math.max(1, boot.deadlineMs - Date.now())),
                      );
                    }),
                  ]);
                } catch (error) {
                  if (!(error instanceof FrozenReviewInspectionUsageError)) throw error;
                  if (failure || Date.now() >= boot.deadlineMs)
                    throw failure ?? new Error("Analysis inspection exceeded deadline");
                  process.send({ type: "inspection_rejected", id: frame.id, code: error.code });
                  return;
                } finally {
                  clearTimeout(inspectionTimer);
                }
                if (!result || typeof result !== "object" || Buffer.byteLength(JSON.stringify(result)) > 262_144)
                  throw new Error("Invalid host inspection result");
                if (failure || Date.now() >= boot.deadlineMs)
                  throw failure ?? new Error("Analysis inspection exceeded deadline");
                process.send({ type: "inspection_ack", id: frame.id, result });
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
              requestAbort(failure);
            });
        },
      },
    ) as GjcAnalysisChildLifecycle);
  let abortGrace: ReturnType<typeof setTimeout> | undefined;
  let escalation: Error | undefined;
  let escalationReason: string | undefined;
  let abortRequested = false;
  let ipcSent = false;
  let leaderExited = false;
  let stdoutDrained = false;
  let stderrDrained = false;
  let resolveEscalated!: () => void;
  const escalated = new Promise<void>((resolve) => {
    resolveEscalated = resolve;
  });
  const cleanupState = () =>
    `ipcSent=${ipcSent}, leaderExited=${leaderExited}, stdoutDrained=${stdoutDrained}, stderrDrained=${stderrDrained}`;
  const stdout = analysisDiagnostics(child.stdout);
  const stderr = analysisDiagnostics(child.stderr);
  const leader = child.exited.then(
    (exit) => {
      leaderExited = true;
      return exit;
    },
    (error) => {
      leaderExited = true;
      throw error;
    },
  );
  void stdout.drained.then(
    () => {
      stdoutDrained = stdout.eof();
    },
    () => {},
  );
  void stderr.drained.then(
    () => {
      stderrDrained = stderr.eof();
    },
    () => {},
  );
  const forceKill = (reason: string) => {
    if (escalation) return;
    escalationReason = reason;
    escalation = new Error(`Analysis bounded cleanup failed: ${reason} (${cleanupState()})`);
    if (failure !== escalation)
      failure = new AggregateError(
        failure === undefined ? [escalation] : [failure, escalation],
        failure === undefined ? escalation.message : `${failure.message}; ${escalation.message}`,
      );
    rejectStopped(failure);
    try {
      child.kill(9);
    } catch {
      // The leader may have exited between the bounded observation and escalation.
    }
    void stdout.cancel().catch(() => {});
    void stderr.cancel().catch(() => {});
    resolveEscalated();
  };
  const requestAbort = (reason: Error) => {
    if (abortRequested) return;
    abortRequested = true;
    failure ??= reason;
    rejectStopped(failure);
    try {
      // The child owns native session.abort settlement. Give it the IPC abort
      // before the host escalates to a process kill.
      child.send({ type: "abort" });
      ipcSent = true;
    } catch {
      forceKill("IPC abort could not be delivered");
      return;
    }
    if (abortGrace === undefined) {
      const grace = Math.max(1, Math.min(shutdownGraceMs, shutdownDeadlineMs - Date.now()));
      abortGrace = setTimeout(() => forceKill("child did not exit within shutdown grace"), grace);
    }
  };
  const abort = () => requestAbort(new Error("Analysis aborted"));
  const timer = setTimeout(
    () => {
      requestAbort(new Error("Analysis deadline expired"));
    },
    Math.max(1, boot.deadlineMs - Date.now()),
  );
  input.signal?.addEventListener("abort", abort, { once: true });
  if (input.signal?.aborted) abort();
  const childJoin = Promise.allSettled([leader, stdout.drained, stderr.drained]);
  const joinBeforeShutdownDeadline = async (): Promise<boolean> => {
    const remaining = shutdownDeadlineMs - Date.now();
    if (remaining <= 0) {
      requestAbort(new Error("Analysis shutdown deadline elapsed"));
      forceKill("shutdown deadline elapsed before child join");
      return false;
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        childJoin.then(() => escalation === undefined),
        escalated.then(() => false),
        new Promise<boolean>((resolve) => {
          timeout = setTimeout(() => {
            requestAbort(new Error("Analysis shutdown deadline elapsed"));
            forceKill("child exit or output drain exceeded shutdown deadline");
            resolve(false);
          }, remaining);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  };
  const joinLeaderBeforeShutdownDeadline = async (): Promise<boolean> => {
    const remaining = shutdownDeadlineMs - Date.now();
    if (remaining <= 0) return false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        leader.then(
          () => true,
          () => true,
        ),
        new Promise<boolean>((resolve) => {
          timeout = setTimeout(() => resolve(false), remaining);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  };
  try {
    child.send({ type: "boot", input: boot });
    if (!(await joinBeforeShutdownDeadline())) {
      if (!(await joinLeaderBeforeShutdownDeadline()))
        forceKill("containment leader did not exit by shutdown deadline");
      throw new Error(`Analysis bounded cleanup failed: ${escalationReason!} (${cleanupState()})`, {
        cause: escalation,
      });
    }
    const [exit, _stdout, stderrResult] = await childJoin;
    const exitCode = exit.status === "fulfilled" ? exit.value : -1;
    const diagnostic = stderrResult.status === "fulfilled" ? stderrResult.value : "";
    if (failure) {
      const rejection = v1TaskDispatchRejectionFromError(failure);
      if (rejection) throw new ConfinedGjcAnalysisFailure(rejection);
      throw new Error(`${failure.message}: ${diagnostic.slice(-4_000)}`, { cause: failure });
    }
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
        (attempt.resourceRunIds.length === 0 &&
          !(attempt.status === "failed" && attempt.allocationOnlyFailure === true)) ||
        (attempt.resourceRunIds.length > 0 && attempt.allocationOnlyFailure !== undefined) ||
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
        failed.cleanupOrder >= replacement.dispatchOrder ||
        replacement.replayOfFailedSubagentId !== failed.subagentId
      )
        throw new Error("Native replacement lineage mismatch");
      covered.add(failed.subagentId);
    }
    if (attempts.some((attempt) => attempt.status === "failed" && !covered.has(attempt.subagentId)))
      throw new Error("Unresolved native failure remains");
    if (Date.now() >= boot.deadlineMs) throw new Error("Analysis completion arrived after deadline");
    return completion;
  } finally {
    terminal();
    clearTimeout(timer);
    clearTimeout(abortGrace);
    input.signal?.removeEventListener("abort", abort);
    if (escalation) await joinLeaderBeforeShutdownDeadline();
    else await joinBeforeShutdownDeadline();
  }
}
