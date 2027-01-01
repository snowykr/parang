// Loaded first: applies `PR_SET_DUMPABLE=0` before the pinned SDK graph loads
// `<GJC_CODING_AGENT_DIR>/.env` into this process. Do not move below an import.
import "./review-process-hardening.js";
import { closeSync, ftruncateSync, openSync } from "node:fs";
import { isAbsolute } from "node:path";
import { isToolFailureEnvelope } from "@gajae-code/agent-core/types";
import { AuthBrokerClient, AuthStorage, RemoteAuthCredentialStore, type Tool } from "@gajae-code/ai/core";
import type { CustomTool } from "@gajae-code/coding-agent/sdk";
import type { AgentSessionEvent } from "@gajae-code/coding-agent/session/agent-session";
import type { StartupAuthConfigSnapshot } from "@gajae-code/coding-agent/session/startup-auth-config";
import { setProjectDir } from "@gajae-code/utils/dirs";
import { checkNativeReviewAnalysis, type NativeReviewAnalysis, REVIEW_AXES } from "../review/analysis.js";
import type { AttributionContext } from "../review/attribution.js";
import {
  type AttributionConfirmationTarget,
  AttributionGateError,
  AttributionMetadataError,
  attributionConfirmationKeys,
  attributionConfirmations,
  attributionWitnesses,
  checkAdjudicationRestoration,
  classifyAttributionCandidates,
  confirmedHostConfirmations,
  eligibleAttributionSteering,
  finalizeAttributionAnalysis,
  independentConfirmationTargets,
  matchAttributionCorrection,
  parseReviewAttributionMetadataArgument,
  type ReviewAttributionMetadata,
  rebuildAttributionNarratives,
  sameAttributionAnalysis,
  validateReviewAttributionMetadata,
} from "../review/attribution-gate.js";
import { REVIEW_ATTRIBUTION_BUDGET } from "../review/change-inventory.js";
import {
  REVIEW_ADJUDICATION_ERROR,
  type ReviewAdjudicationDetail,
  ReviewAdjudicationError,
  type ReviewAdjudicationReceipt,
  type ReviewRestorationMismatch,
  type ReviewRestorationPlan,
  steerableCounterchecks,
  stripTaskDuplicatePolicy,
} from "./gjc-review-adjudication.js";
import { ReviewDiagnosticsObserver, type ReviewEquivalenceCounter } from "./gjc-review-diagnostics.js";
import {
  applyEquivalenceConfirmation,
  confirmEquivalenceProofs,
  type EquivalenceGroup,
  type EquivalenceSnapshot,
  equivalenceModelResponseMatches,
} from "./gjc-review-equivalence.js";
import {
  buildEquivalenceProofCitationVerifier,
  equivalenceResubmissionDiffersOnlyByExplanationOrOrder,
  parseEquivalenceDeadlineAt,
  prepareEquivalenceBatch,
  validateEquivalenceReplacement,
} from "./gjc-review-equivalence-finalize.js";
import {
  REVIEW_CRITIC_EVIDENCE_ERROR,
  ReviewCriticEvidence,
  ReviewCriticEvidenceError,
  type ReviewEquivalenceBatch,
} from "./gjc-review-evidence.js";
import {
  GJC_REVIEW_EXECUTION_POLICY,
  type GjcReviewPolicyMode,
  INITIAL_CRITIC_TASK_POLICY,
  REVIEW_CONFIG_EXIT_CODE,
  REVIEW_PREVIEW_POLICY,
  resolveGjcReviewPolicyMode,
} from "./gjc-review-policy.js";
import {
  REVIEW_CREDENTIAL_HEADER,
  type ReviewCredentialSnapshot,
  reviewConfigValueResolver,
} from "./gjc-review-provider-view.js";
import {
  admittedCommits,
  analysisSubstance,
  emptySteeringSummary,
  REVIEW_STEERING_TURN_LIMIT,
  type ReviewSteeringReason,
  type ReviewSubstance,
  rawSubstance,
  rejectedEvidence,
  reviewEvidenceReader,
  sameSubstance,
  steeringMessages,
} from "./gjc-review-steering.js";
import {
  REVIEW_CRITIC_WATCHDOG_LIMITS,
  ReviewCriticWatchdog,
  type ReviewCriticWatchdogLimits,
} from "./gjc-review-watchdog.js";
import { disableProcessDumpable } from "./process-hardening.js";
import { writeReviewExecutionDiagnostics } from "./review-diagnostic-store.js";
import { sendReviewTerminalAnalysis } from "./review-terminal-handoff.js";

/**
 * The host stdin is a memfd that still contains the credential envelope after
 * Bun has consumed it. Every ancestor that inherited the descriptor (the
 * supervisor, the shell launch wrapper, bwrap) refers to the same inode, so
 * closing this process's fd 0 alone leaves the envelope readable through their
 * `/proc/<pid>/fd` entries by other host processes of this account. Truncate the shared inode first, then close fd 0 and
 * reopen /dev/null so a model tool cannot name /proc/self/fd/0 or /dev/stdin.
 */
export function detachReviewStdin(): void {
  // The memfd is created writable, so fd 0 is normally enough. A read-only
  // descriptor (a pipe or a read-only reopen) cannot be truncated and reveals
  // no retained envelope; reopening through /proc covers the writable-inode
  // case where the file offset access mode differs.
  try {
    ftruncateSync(0, 0);
  } catch {
    let writable: number | undefined;
    try {
      writable = openSync("/proc/self/fd/0", "r+");
      ftruncateSync(writable, 0);
    } catch {
    } finally {
      if (writable !== undefined)
        try {
          closeSync(writable);
        } catch {}
    }
  }
  try {
    closeSync(0);
  } catch {}
  try {
    openSync("/dev/null", "r");
  } catch {}
}

/** A configuration the review process refuses; it exits with `REVIEW_CONFIG_EXIT_CODE`. */
export class ReviewConfigurationError extends Error {
  override readonly name = "ReviewConfigurationError";
}

/** The host prepends its credential envelope; the model prompt is the remainder. */
export function splitReviewStdin(stdin: string): { credentials?: string; prompt: string } {
  if (!stdin.startsWith(REVIEW_CREDENTIAL_HEADER)) return { prompt: stdin };
  const end = stdin.indexOf("\n", REVIEW_CREDENTIAL_HEADER.length);
  if (end === -1) throw new ReviewConfigurationError("Review credential envelope is incomplete");
  return {
    credentials: stdin.slice(REVIEW_CREDENTIAL_HEADER.length, end),
    prompt: stdin.slice(end + 1),
  };
}

interface ReviewCredentialState {
  readonly authStorage: AuthStorage;
  /** Startup authority the host resolved from the real provider store. */
  readonly startupAuth: StartupAuthConfigSnapshot;
  /** Releases broker background work so the process can exit deterministically. */
  close(): void;
}

/**
 * Credentials live only in broker memory. The review receives an endpoint, a
 * bearer token and the non-secret startup snapshot; refresh runs host-side and
 * no credential row or rotated token is ever written to a model-readable path.
 */
export async function createReviewCredentialState(encoded: string): Promise<ReviewCredentialState> {
  const snapshot = JSON.parse(encoded) as ReviewCredentialSnapshot;
  if (snapshot.version !== 2 || snapshot.broker === null)
    throw new ReviewConfigurationError("Review credential envelope requires a host auth broker");
  const client = new AuthBrokerClient({ url: snapshot.broker.url, token: snapshot.broker.token });
  const initial = await client.fetchSnapshot();
  if (initial.status !== 200) throw new ReviewConfigurationError("Review auth broker returned no initial snapshot");
  const store = new RemoteAuthCredentialStore({ client, initialSnapshot: initial.snapshot });
  const authStorage = new AuthStorage(store, {
    configValueResolver: reviewConfigValueResolver,
    credentialRankingMode: snapshot.startupAuth.credentialRankingMode,
    credentialPreferences: snapshot.startupAuth.credentialPreferences,
    sourceLabel: "review broker snapshot",
  });
  // The broker snapshot is authoritative only once loaded. Without this the
  // first provider dispatch resolves no key and the whole review fails.
  await authStorage.reload();
  return { authStorage, startupAuth: snapshot.startupAuth, close: () => store.close() };
}

/**
 * Makes the reviewed checkout the working and SDK project directory.
 *
 * The host starts this process outside the checkout so that neither Bun nor the
 * SDK environment module, both evaluated before the entrypoint body, could load
 * a pull request's bunfig preload or dotenv. The pinned SDK also caches its
 * project directory from the startup cwd when its directory module loads, and
 * its tools and configuration discovery default to that cached value, so a bare
 * `process.chdir` would leave them pointing at the start directory.
 */
export function enterReviewCheckout(checkout: string): void {
  setProjectDir(checkout);
}

export interface ReviewProcessOptions {
  /** Critic watchdog limits; production uses `REVIEW_CRITIC_WATCHDOG_LIMITS`. */
  readonly watchdog?: Partial<ReviewCriticWatchdogLimits>;
  /**
   * Host-supplied PR attribution metadata only. The review process builds the
   * checkout cwd and cancellation signal itself; preview tests may omit it.
   */
  readonly attributionContext?: ReviewAttributionMetadata;
}

function consequentialFinding(finding: NativeReviewAnalysis["findings"][number]): boolean {
  return finding.blocking || finding.severity === "P0" || finding.severity === "P1";
}

// Classification line emitted only when a confirmed restoration was not applied;
// gjc-review-session.ts maps this exact line to the existing adjudication kind.
const UNAPPLIED_RESTORATION_ERROR = "Review analysis repair did not apply the confirmed restoration";
const unappliedRestorationErrors = new WeakSet<Error>();

function unappliedDetail(mismatches: readonly ReviewRestorationMismatch[]): ReviewAdjudicationDetail | undefined {
  if (!mismatches.length) return undefined;
  const reasons = new Set(mismatches.map(({ reason }) => reason));
  return {
    site: reasons.has("site"),
    axes: reasons.has("axes"),
    disposition: reasons.has("disposition"),
    blocked: reasons.has("blocked"),
    ambiguous: reasons.has("ambiguous"),
    unmatched: reasons.has("unmatched"),
  };
}

function restorationFailureReceipt(
  restoration: ReviewAdjudicationReceipt["restoration"],
  missing = 0,
): ReviewAdjudicationReceipt {
  return {
    overflow: false,
    exact: false,
    logical: false,
    multiKey: false,
    sameTitle: false,
    missing,
    restoration,
  };
}

function findingReviewAxis(finding: NativeReviewAnalysis["findings"][number] | undefined): string {
  return finding?.axes.find((axis) => REVIEW_AXES.includes(axis)) ?? REVIEW_AXES[0];
}

const HOST = "[Parang review host]";
const RETURN = "then return the final JSON object as your final message.";

function attributionCheckAssignment(
  digest: string,
  index: number,
  finding: NativeReviewAnalysis["findings"][number] | undefined,
  witness: unknown,
): string {
  let details = "{}";
  try {
    details =
      JSON.stringify({
        index,
        finding:
          finding === undefined
            ? undefined
            : {
                title: finding.title,
                explanation: finding.explanation,
                action: finding.action,
                severity: finding.severity,
                blocking: finding.blocking,
                axes: finding.axes,
                evidence: finding.evidence,
                attribution: finding.attribution,
              },
        witness,
      }) ?? "{}";
  } catch {}
  return `attribution-check ${digest}\nReview axis ${findingReviewAxis(finding)}.\nIndependently verify this single attribution witness against the admitted commits.\nCandidate: ${details.slice(0, 32_768)}`;
}

function attributionCheckSteeringMessage(targets: readonly AttributionConfirmationTarget[]): string {
  return `${HOST} PR attribution validation needs independent semantic confirmation for ${targets
    .map((target) => `findings[${target.index}] with assignment first line \`attribution-check ${target.digest}\``)
    .join(
      ", ",
    )}. In ONE task call, launch a fresh independent critic attribution check for each listed witness digest only: agent critic, a distinct task id per digest, explicit inheritContext none, and an assignment whose first line is exactly one of those \`attribution-check <64-character hex witnessDigest>\` lines. After that first line, include only that candidate's current evidence and attribution witness as inspection instructions so the fresh critic can investigate it independently. Do not resume or steer an earlier critic. Keep the current analysis completely unchanged: do not add, remove, or edit any finding, evidence, attribution, narrative or verdict, and do not submit hostConfirmation. Await every check, ${RETURN}`;
}

// Agent-core normalizes the SDK's task Zod schema to JSON Schema before streamFn.
// Copy only the advertised paths, never the execution schema or returned arguments.
function advertiseIndependentCritics(tool: Tool): Tool {
  if (tool.name !== "task") return tool;
  const parameters = tool.parameters as {
    properties: { context?: unknown; tasks: { items: { properties: Record<string, unknown>; required: string[] } } };
    required: string[];
  };
  const properties = { ...parameters.properties };
  const { description, omittedTopLevelField, requiredTaskField, inheritContext } = INITIAL_CRITIC_TASK_POLICY;
  delete properties[omittedTopLevelField];
  const { tasks } = properties;
  const { items } = tasks;
  properties.tasks = {
    ...tasks,
    items: {
      ...items,
      properties: { ...items.properties, [requiredTaskField]: { type: "string", enum: [inheritContext] } },
      required: [...new Set([...items.required, requiredTaskField])],
    },
  };
  return {
    ...tool,
    description,
    parameters: {
      ...parameters,
      properties,
      required: parameters.required.filter((key) => key !== omittedTopLevelField),
    },
  };
}

const REVIEW_PREVIEW_UNAVAILABLE = "Review preview unavailable.";
const REVIEW_PREVIEW_LABEL = "Review Preview";
const REVIEW_PREVIEW_INVENTORY_ROW = `- ${REVIEW_PREVIEW_LABEL}: \`${REVIEW_PREVIEW_POLICY.name}\``;
const REVIEW_PREVIEW_TOOL_BLOCK_OPEN = `<tool name="${REVIEW_PREVIEW_POLICY.name}" internal-name="${REVIEW_PREVIEW_POLICY.name}" label="${REVIEW_PREVIEW_LABEL}">`;
const REVIEW_PREVIEW_INTENT_FIELD = "_i";

const REVIEW_PREVIEW_PARAMETERS = {
  type: "object",
  properties: {
    findingsJson: {
      type: "string",
      description: "JSON string of the actual v2 draft findings array.",
    },
  },
  required: ["findingsJson"],
  additionalProperties: false,
};

// The SDK validates arguments before beforeToolCall and execute, so a rejected
// preview call never reaches the hooks. Its fixed failure envelope is the only
// structured signal that the coordinator attempted the tool.
function reviewPreviewArgumentValidationFailure(result: unknown): boolean {
  if (result === null || typeof result !== "object" || Array.isArray(result)) return false;
  const details = (result as { details?: unknown }).details;
  return isToolFailureEnvelope(details) && details.failureKind === "argument_validation";
}

function reviewPreviewFindingsJson(params: unknown): string | undefined {
  if (params === null || typeof params !== "object" || Array.isArray(params)) return undefined;
  const keys = Object.keys(params);
  if (keys.length !== 1 || keys[0] !== "findingsJson") return undefined;
  const findingsJson = (params as Record<string, unknown>).findingsJson;
  return typeof findingsJson === "string" ? findingsJson : undefined;
}

function reviewPreviewRawArgumentsValid(rawArgs: unknown, hasIntent: boolean): boolean {
  if (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return false;
  const args = rawArgs as Record<string, unknown>;
  if (typeof args.findingsJson !== "string") return false;
  const extraKeys = Object.keys(args).filter((key) => key !== "findingsJson");
  if (extraKeys.length === 0) return true;
  if (extraKeys.length !== 1 || extraKeys[0] !== REVIEW_PREVIEW_INTENT_FIELD) return false;
  const intent = args[REVIEW_PREVIEW_INTENT_FIELD];
  // Strict OpenAI schemas advertise `_i` as a required nullable omission marker;
  // the SDK strips it before schema validation and derives no intent from null.
  return intent === null || (hasIntent && typeof intent === "string");
}

// The SDK generates one inventory row, or one detailed tool block when
// repeatToolDescriptions is enabled, from the registered custom tool; remove
// only that row or block while the tool is gated off, leaving every other
// system block and user prompt untouched.
function withoutReviewPreviewInventory(systemPrompt: readonly string[]): string[] {
  return systemPrompt.map((block) => {
    let inInventory = false;
    let inReviewPreviewToolBlock = false;
    return block
      .split("\n")
      .filter((line) => {
        if (line === "<inventory>") {
          inInventory = true;
          return true;
        }
        if (line === "</inventory>") {
          inInventory = false;
          inReviewPreviewToolBlock = false;
          return true;
        }
        if (!inInventory) return true;
        if (inReviewPreviewToolBlock) {
          if (line === "</tool>") inReviewPreviewToolBlock = false;
          return false;
        }
        if (line === REVIEW_PREVIEW_INVENTORY_ROW) return false;
        if (line === REVIEW_PREVIEW_TOOL_BLOCK_OPEN) {
          inReviewPreviewToolBlock = true;
          return false;
        }
        return true;
      })
      .join("\n");
  });
}

type ReviewPreviewObservation = "attempted" | "rejected" | "conflictReturned";

function createReviewPreviewTool(
  criticEvidence: () => ReviewCriticEvidence | undefined,
  calls: { count: number },
  observePreview?: (outcome: ReviewPreviewObservation) => void,
  rememberConflict?: (details: object) => void,
): CustomTool {
  const unavailable = () => {
    observePreview?.("rejected");
    return {
      content: [{ type: "text" as const, text: REVIEW_PREVIEW_UNAVAILABLE }],
    };
  };
  return {
    name: REVIEW_PREVIEW_POLICY.name,
    label: REVIEW_PREVIEW_LABEL,
    description: REVIEW_PREVIEW_POLICY.description,
    parameters: REVIEW_PREVIEW_PARAMETERS,
    async execute(_toolCallId, params) {
      observePreview?.("attempted");
      const evidence = criticEvidence();
      if (!evidence || evidence.initialCohortPending() || evidence.state().kind === "rejected") return unavailable();
      if (calls.count >= REVIEW_PREVIEW_POLICY.limit) return unavailable();
      calls.count += 1;
      const findingsJson = reviewPreviewFindingsJson(params);
      if (findingsJson === undefined) return unavailable();
      let preview: string | undefined;
      let previewRejected = false;
      let previewConflictReturned = false;
      try {
        preview = evidence.previewFindings(findingsJson, (result) => {
          previewRejected = result.rejected;
          previewConflictReturned = result.conflictReturned;
        });
      } catch {
        return unavailable();
      }
      if (preview === undefined) return unavailable();
      if (previewRejected) {
        observePreview?.("rejected");
        return { content: [{ type: "text" as const, text: preview }] };
      }
      if (previewConflictReturned) {
        const details = {};
        rememberConflict?.(details);
        return { content: [{ type: "text" as const, text: preview }], details };
      }
      return { content: [{ type: "text" as const, text: preview }] };
    },
  };
}

export async function runReviewProcess(
  preset: string,
  prompt: string,
  credentials?: string,
  options: ReviewProcessOptions = {},
): Promise<void> {
  // Defense in depth for the credential-holding review process: a model-invoked
  // tool is a same-uid descendant and must not read this process's memory. The
  // module-scope call above already closed the window before the SDK loaded;
  // this cached call keeps the guarantee if that import order is ever changed.
  const hardened = disableProcessDumpable();
  if (credentials !== undefined) detachReviewStdin();
  const rawPolicyMode = process.env.PARANG_REVIEW_POLICY_MODE;
  delete process.env.PARANG_REVIEW_POLICY_MODE;
  let policyMode: GjcReviewPolicyMode;
  try {
    policyMode = resolveGjcReviewPolicyMode(rawPolicyMode);
  } catch (error) {
    throw new ReviewConfigurationError(error instanceof Error ? error.message : "Unsupported GJC review policy mode");
  }
  const rawDeadlineAt = process.env.PARANG_REVIEW_DEADLINE_AT_MS;
  delete process.env.PARANG_REVIEW_DEADLINE_AT_MS;
  const optionalDeadlineAt = parseEquivalenceDeadlineAt(rawDeadlineAt);
  let attributionMetadata: ReviewAttributionMetadata | undefined;
  if (options.attributionContext !== undefined) {
    try {
      attributionMetadata = validateReviewAttributionMetadata(options.attributionContext);
    } catch (error) {
      if (error instanceof AttributionMetadataError) throw new ReviewConfigurationError(error.message);
      throw error;
    }
    const admitted = admittedCommits(prompt);
    if (
      admitted === undefined ||
      admitted.headSha.toLowerCase() !== attributionMetadata.headSha.toLowerCase() ||
      admitted.baseSha.toLowerCase() !== attributionMetadata.baseSha.toLowerCase()
    )
      throw new ReviewConfigurationError("Review attribution metadata does not match the admitted commits");
  }
  const diagnosticPath = process.env.PARANG_REVIEW_DIAGNOSTIC_PATH;
  const terminalSocket = process.env.PARANG_REVIEW_TERMINAL_SOCKET;
  // Host custody metadata is not model context, including the environment of model-invoked tools.
  delete process.env.PARANG_REVIEW_DIAGNOSTIC_PATH;
  delete process.env.PARANG_REVIEW_TERMINAL_SOCKET;
  if ((diagnosticPath === undefined) !== (terminalSocket === undefined))
    throw new ReviewConfigurationError("Review diagnostic handoff is incomplete");
  const diagnostics = diagnosticPath
    ? new ReviewDiagnosticsObserver((snapshot) => writeReviewExecutionDiagnostics(diagnosticPath, snapshot))
    : undefined;
  diagnostics?.useEvidenceAcceptedAxes();
  diagnostics?.setHardening(hardened);
  diagnostics?.stage("startup");
  let credentialState: ReviewCredentialState | undefined;
  let criticEvidence!: ReviewCriticEvidence;
  const reviewPreviewCalls = { count: 0 };
  // The SDK rebuilds each result and copies its text content blocks before
  // `tool_execution_end`, but preserves the returned `details` object reference.
  // Track that private response object in memory only, so duplicate wire call ids
  // cannot consume another call's conflict outcome; nothing enters diagnostics.
  const previewConflictResults = new WeakSet<object>();
  const rememberPreviewConflict = (details: object): void => {
    previewConflictResults.add(details);
  };
  const isPreviewConflict = (result: unknown): boolean => {
    if (result === null || typeof result !== "object") return false;
    const details = (result as { details?: unknown }).details;
    return details !== null && typeof details === "object" && previewConflictResults.has(details);
  };
  const observePreview = (outcome: ReviewPreviewObservation): void => {
    observe(() => diagnostics?.observePreview(outcome));
  };
  const { session, eventBus } = await (async () => {
    const agentDir = process.env.GJC_CODING_AGENT_DIR;
    if (!agentDir) throw new ReviewConfigurationError("Review SDK requires its dedicated provider state directory");
    const [{ SessionManager }, { createAgentSession }] = await Promise.all([
      import("@gajae-code/coding-agent"),
      import("@gajae-code/coding-agent/sdk"),
    ]);
    credentialState = credentials === undefined ? undefined : await createReviewCredentialState(credentials);
    return createAgentSession({
      ...GJC_REVIEW_EXECUTION_POLICY,
      // Coordinator-only: child critic sessions are created without these custom tools.
      customTools: [
        createReviewPreviewTool(() => criticEvidence, reviewPreviewCalls, observePreview, rememberPreviewConflict),
      ],
      cwd: process.cwd(),
      agentDir,
      ...(credentialState === undefined
        ? {}
        : {
            authStorage: credentialState.authStorage,
            // The mounted view is scrubbed: it has no broker bearer token and
            // its store identity is a throwaway path. Hand the host's startup
            // snapshot to the session so nothing re-resolves auth from it.
            startupAuthConfig: credentialState.startupAuth,
            // The pinned SDK honours an injected startup snapshot only when the
            // caller is its first-party root; this review process is that root.
            modelRegistryStartupMutation: { owner: "cli-root" as const, onAttempt(): void {} },
          }),
      sessionManager: SessionManager.inMemory(process.cwd()),
      hasUI: false,
    });
  })().catch((error: unknown) => {
    diagnostics?.finish("error");
    throw error;
  });
  // The coordinator has no `irc` tool, so every task call writes the session's
  // compact context (its user, developer and assistant text) to the
  // `local://subagents/context.md` every critic is told to read. Render it from
  // the host's prompt alone, rendered once: every critic, initial or relaunched,
  // and every countercheck reads the same context, never the coordinator's text
  // (a review it wrote before launching critics included), a compaction summary
  // of it, or the host's steering messages.
  const frozenContext = session.formatCompactContext.call({
    messages: [{ role: "user", content: prompt, timestamp: 0 }],
  } as unknown as typeof session);
  session.formatCompactContext = () => frozenContext;
  const watchdogLimits = { ...REVIEW_CRITIC_WATCHDOG_LIMITS, ...options.watchdog };
  let observationFailure: Error | undefined;
  criticEvidence = new ReviewCriticEvidence(
    () => session.getSubagentLifecycleStatuses(),
    (axes) => diagnostics?.observeAcceptedAxes(axes),
    { equivalenceOrigins: policyMode === "v4/equivalence-v1" },
  );
  type PendingEquivalence = {
    readonly batch: ReviewEquivalenceBatch;
    readonly snapshot: EquivalenceSnapshot;
    readonly groups: readonly EquivalenceGroup[];
    readonly hostText: string;
    readonly hostAnalysis: NativeReviewAnalysis;
    readonly hostAssignments: Set<string>;
    readonly childIds: Set<string>;
  };
  const CUTOFF_TOKEN = Symbol("review-equivalence-cutoff");
  let pendingEquivalence: PendingEquivalence | undefined;
  let equivalenceRequested = false;
  // Frozen F_host kept apart from the optional batch until a required gate
  // either passes its first evaluation or discards it on a required re-steer.
  let requiredFrozenHost: string | undefined;
  let cutoffReached = false;
  let cutoffFallbackText: string | undefined;
  let cutoffSignal: Promise<typeof CUTOFF_TOKEN> | undefined;
  let cutoffTimer: ReturnType<typeof setTimeout> | undefined;
  let cancelOptionalChild: (id: string) => boolean = () => false;
  const cancelTrackedOptionalChildren = (): void => {
    if (!pendingEquivalence) return;
    for (const id of [...pendingEquivalence.childIds]) cancelOptionalChild(id);
  };
  const disarmOptionalCutoff = (): void => {
    if (cutoffTimer !== undefined) {
      clearTimeout(cutoffTimer);
      cutoffTimer = undefined;
    }
    cutoffSignal = undefined;
  };
  const armOptionalCutoff = (cutoffAt: number, hostText: string): void => {
    cutoffFallbackText = hostText;
    let resolveCutoff!: () => void;
    cutoffSignal = new Promise<typeof CUTOFF_TOKEN>((resolve) => {
      resolveCutoff = () => resolve(CUTOFF_TOKEN);
    });
    const schedule = (delay: number): void => {
      cutoffTimer = setTimeout(
        () => {
          const remaining = cutoffAt - Date.now();
          if (remaining > 0) {
            schedule(remaining);
            return;
          }
          if (cutoffReached) return;
          cutoffReached = true;
          cancelTrackedOptionalChildren();
          diagnostics?.observeEquivalence("cutoff");
          diagnostics?.observeEquivalence("fallback");
          const pending = pendingEquivalence;
          pending?.snapshot.groupIds.forEach(() => {
            diagnostics?.observeEquivalence("unintegrated");
          });
          pending?.batch.dispose();
          if (pendingEquivalence === pending) pendingEquivalence = undefined;
          resolveCutoff();
        },
        Math.min(Math.max(0, delay), 2_147_483_647),
      );
      cutoffTimer.unref();
    };
    schedule(cutoffAt - Date.now());
  };
  const recordEquivalenceAssignments = (args: unknown): void => {
    const pending = pendingEquivalence;
    if (!pending) return;
    const tasks = (args as { tasks?: unknown } | null | undefined)?.tasks;
    if (!Array.isArray(tasks)) return;
    for (const task of tasks) {
      const assignment = task && typeof task === "object" ? (task as { assignment?: unknown }).assignment : undefined;
      if (typeof assignment !== "string") continue;
      if (
        pending.snapshot.pairs.some(
          (pair) =>
            assignment.includes(pending.snapshot.snapshotDigest) &&
            assignment.includes(pair.pairId) &&
            assignment.includes(pair.assignment),
        )
      )
        pending.hostAssignments.add(assignment);
    }
  };
  const observeEquivalenceProgress = (event: unknown): void => {
    const pending = pendingEquivalence;
    if (!pending) return;
    const payload = event && typeof event === "object" ? (event as Record<string, unknown>) : undefined;
    const progress =
      payload && payload.progress && typeof payload.progress === "object"
        ? (payload.progress as Record<string, unknown>)
        : undefined;
    const assignment =
      typeof payload?.assignment === "string"
        ? payload.assignment
        : typeof progress?.assignment === "string"
          ? progress.assignment
          : undefined;
    const id = progress && typeof progress.id === "string" ? progress.id : undefined;
    if (!assignment || !id || !pending.hostAssignments.has(assignment)) return;
    if (cutoffReached) {
      cancelOptionalChild(id);
      return;
    }
    pending.childIds.add(id);
  };
  const priorStream = session.agent.streamFn;
  const reviewStream: typeof priorStream = (model, context, options) => {
    // After the local optional cutoff the frozen F_host is already the terminal
    // result. Cancelling the stalled optional child can resolve the coordinator's
    // await, so reject any new coordinator model request before it is dispatched
    // to the provider; disposal aborts this pending stream without a provider call.
    if (cutoffReached) return new Promise<never>(() => {});
    const initialCohortPending = criticEvidence.initialCohortPending();
    if (initialCohortPending || criticEvidence.state().kind === "rejected") {
      // SDK custom tools are always included; do not advertise preview without an accepted cohort.
      const tools = context.tools?.filter((tool) => tool.name !== REVIEW_PREVIEW_POLICY.name);
      return priorStream(
        model,
        {
          ...context,
          ...(tools === undefined
            ? {}
            : { tools: initialCohortPending ? tools.map(advertiseIndependentCritics) : tools }),
          systemPrompt: withoutReviewPreviewInventory(context.systemPrompt ?? []),
        },
        options,
      );
    }
    // Keep the ledger on this coordinator request, never in shared history or the SDK's prompt array.
    const ledger = criticEvidence.candidateLedger();
    if (!ledger) return priorStream(model, context, options);
    return priorStream(model, { ...context, systemPrompt: [...(context.systemPrompt ?? []), ledger] }, options);
  };
  session.agent.streamFn = reviewStream;
  // Across the whole review, steer/resume/pause/cancel are forbidden for the coordinator:
  // before the initial required-axis cohort qualifies they would interfere with initial
  // critics, and afterwards they could manipulate an independent check child. A
  // coordinator-only veto blocks them before the subagent tool executes, so the SDK emits
  // pairing-only non-dispatched events and the gate can record recovery instead of
  // latching a rejection for a side effect that never happened.
  const priorBeforeToolCall = session.agent.beforeToolCall;
  const priorAfterToolCall = session.agent.afterToolCall;
  const vetoSubagentControl: NonNullable<typeof session.agent.beforeToolCall> = async (context, signal) => {
    // Compose the SDK's existing guard (lineage binding and TTSR) instead of replacing it.
    const guarded = priorBeforeToolCall ? await priorBeforeToolCall(context, signal) : undefined;
    if (guarded?.block) return guarded;
    if (context.toolCall.name === REVIEW_PREVIEW_POLICY.name) {
      observePreview("attempted");
      if (criticEvidence.initialCohortPending() || criticEvidence.state().kind === "rejected") {
        observePreview("rejected");
        return {
          block: true,
          reason:
            "Review preview is available only to the post-cohort coordinator after the initial critic cohort completes successfully.",
        };
      }
      // The SDK validates a coerced copy and can strip unrecognized root keys
      // before execute; reject the original raw arguments instead.
      if (reviewPreviewRawArgumentsValid(context.toolCall.arguments, context.toolCall.intent !== undefined))
        return guarded;
      observePreview("rejected");
      return { block: true, reason: REVIEW_PREVIEW_UNAVAILABLE };
    }
    if (context.toolCall.name === "task") {
      stripTaskDuplicatePolicy(context.args);
      const denied = criticEvidence.canonicalizeTaskArgs(context.toolCall.id, context.args, pendingEquivalence?.batch);
      if (denied?.block) return denied;
      recordEquivalenceAssignments(context.args);
      return guarded;
    }
    if (context.toolCall.name !== "subagent") return guarded;
    const action = context.args.action;
    if (action !== "steer" && action !== "resume" && action !== "pause" && action !== "cancel") return guarded;
    if (criticEvidence.initialCohortPending())
      return {
        block: true,
        reason:
          "Subagent steer, resume, pause and cancel are blocked before dispatch until all six initial review axes have completed. Use list, inspect or await, or relaunch a failed axis with a fresh critic task.",
      };
    return {
      block: true,
      reason:
        "Subagent steer, resume, pause and cancel are blocked before dispatch for the entire review, including independent countercheck and attribution-check children. Use list, inspect or await, or launch a fresh independent critic task.",
    };
  };
  session.agent.beforeToolCall = vetoSubagentControl;
  let aborted = false;
  let abortTask: Promise<void> | undefined;
  let abortRejected = false;
  let completed = false;
  const evidenceAborter = new AbortController();
  const abortSession = (): void => {
    evidenceAborter.abort();
    if (!abortTask) {
      try {
        diagnostics?.abort();
      } catch {
        observationFailure ??= new Error("Review execution diagnostic checkpoint failed");
      }
    }
    abortTask ??= session.abort().catch(() => {
      abortRejected = true;
    });
  };
  const observe = (action: () => void, message = "Review execution diagnostic checkpoint failed") => {
    if (observationFailure) return;
    try {
      action();
    } catch (error) {
      // SDK hook dispatch can swallow exceptions. Explicitly fail the awaited session instead.
      observationFailure = error instanceof ReviewCriticEvidenceError ? error : new Error(message);
      abortSession();
    }
  };
  const cleanupAfterToolCall: NonNullable<typeof session.agent.afterToolCall> = async (context, signal) => {
    try {
      return priorAfterToolCall ? await priorAfterToolCall(context, signal) : undefined;
    } finally {
      if (context.toolCall.name === "task")
        observe(() => criticEvidence.completeTaskCall(context.toolCall.id, context.result));
    }
  };
  session.agent.afterToolCall = cleanupAfterToolCall;
  // The gate's rule code reaches the diagnostics before the abort checkpoint.
  const gate = (action: () => void) =>
    observe(() => {
      try {
        action();
      } finally {
        diagnostics?.setCriticEvidence(criticEvidence.summary());
      }
    }, REVIEW_CRITIC_EVIDENCE_ERROR);
  const steering = emptySteeringSummary();
  /**
   * The coordinator's latest finished assistant message since the last prompt.
   * Taken from events, not a position in `state.messages`, which compaction rewrites.
   */
  let lastAssistant: Extract<AgentSessionEvent, { type: "message_end" }>["message"] | undefined;
  const unsubscribers: Array<() => void> = [];
  let checkpointTimer: ReturnType<typeof setInterval> | undefined;
  let watchdogTimer: ReturnType<typeof setInterval> | undefined;
  const abort = () => {
    aborted = true;
    abortSession();
    // The SDK's postmortem handler exits the process after its bounded cleanup,
    // possibly before the awaited session settles: record the outcome now.
    if (!completed)
      try {
        diagnostics?.finish("aborted");
      } catch {}
  };
  process.once("SIGTERM", abort);
  process.once("SIGINT", abort);
  try {
    unsubscribers.push(
      session.subscribe((event) => {
        if (event.type === "message_end" && event.message.role === "assistant") lastAssistant = event.message;
        if (event.type === "tool_execution_end" && event.toolName === REVIEW_PREVIEW_POLICY.name) {
          const conflict = isPreviewConflict(event.result);
          if (event.isError === true) {
            if (conflict || reviewPreviewArgumentValidationFailure(event.result)) {
              observePreview("attempted");
              observePreview("rejected");
            }
          } else if (conflict) {
            observePreview("conflictReturned");
          }
        }
        gate(() => criticEvidence.observeSession(event));
        observe(() => diagnostics?.observeSession(event));
      }),
    );
    const [channels, { AsyncJobManager }] = await Promise.all([
      import("@gajae-code/coding-agent/task/types"),
      import("@gajae-code/coding-agent/async/job-manager"),
    ]);
    // Only subagent ids whose assignment was host-issued for the frozen equivalence batch are cancelled at cutoff.
    cancelOptionalChild = (id) => AsyncJobManager.instance()?.cancelSubagent(id) ?? false;
    // The session's job manager is the process-global one: this process runs one top-level session.
    const watchdog = new ReviewCriticWatchdog(
      (id) => AsyncJobManager.instance()?.cancelSubagent(id) ?? false,
      watchdogLimits,
      (reason) => {
        observe(() => criticEvidence.observeWatchdog(reason));
        observe(() => diagnostics?.setCriticWatchdog(watchdog.counts()));
      },
    );
    // The watchdog observes after the gate and diagnostics, so a cancel it makes
    // from inside a listener never precedes the event that listener carries.
    unsubscribers.push(
      eventBus.on(channels.TASK_SUBAGENT_LIFECYCLE_CHANNEL, (event) => {
        gate(() => criticEvidence.observeLifecycle(event, pendingEquivalence?.batch));
        observe(() => diagnostics?.observeLifecycle(event));
        watchdog.observeLifecycle(event);
      }),
      eventBus.on(channels.TASK_SUBAGENT_PROGRESS_CHANNEL, (event) => {
        gate(() => criticEvidence.observeProgress(event, pendingEquivalence?.batch));
        observe(() => diagnostics?.observeProgress(event));
        watchdog.observeProgress(event);
        observeEquivalenceProgress(event);
      }),
      // A critic's buffered events can arrive in one burst that runs no timer
      // until it ends; this listener runs on each of them.
      eventBus.on(channels.TASK_SUBAGENT_EVENT_CHANNEL, (event) => {
        if (diagnostics) observe(() => diagnostics.observeChildEvent(event));
        watchdog.observeChildEvent();
      }),
    );
    // The SDK's own per-critic wall clock, a backstop for the watchdog. The host's
    // provider view drops `task.*` from the mounted configuration, so it is set
    // here; the task executor reads the coordinator's settings for every critic.
    if (watchdogLimits.sdkRuntimeMs > 0) session.settings.override("task.maxRuntimeMs", watchdogLimits.sdkRuntimeMs);
    if (Number.isFinite(watchdogLimits.intervalMs)) {
      watchdogTimer = setInterval(() => watchdog.tick(), watchdogLimits.intervalMs);
      watchdogTimer.unref();
    }
    if (diagnostics) {
      diagnostics.setSessionId(session.sessionId);
      checkpointTimer = setInterval(() => observe(() => diagnostics.checkpoint()), 1_000);
      checkpointTimer.unref();
      diagnostics.stage("activation");
    }
    // The SDK refuses a profile it does not know as invalid input rather than answering false.
    const activated = await session.activateModelProfileForControl(preset).catch((error: unknown) => {
      if ((error as { code?: unknown } | null)?.code === "invalid_input") return false;
      throw error;
    });
    if (!activated) throw new ReviewConfigurationError("Review model preset was not activated");
    if (observationFailure) throw observationFailure;
    diagnostics?.stage("prompt");
    const commits = admittedCommits(prompt);
    const readEvidence = reviewEvidenceReader(process.cwd(), evidenceAborter.signal);
    const attributionContext: AttributionContext | undefined =
      attributionMetadata === undefined
        ? undefined
        : {
            cwd: process.cwd(),
            repositoryId: attributionMetadata.repositoryId,
            headSha: attributionMetadata.headSha,
            baseSha: attributionMetadata.baseSha,
            mergeBaseSha: attributionMetadata.mergeBaseSha,
            signal: evidenceAborter.signal,
          };
    // Before the first checked analysis, only rawSubstance's floors apply.
    // Format retries never reset the pending checked repair or its permissions.
    let baseline: ReviewSubstance | undefined;
    let pendingEvidenceCorrection:
      | { readonly previous: NativeReviewAnalysis; readonly failedIndices: readonly number[] }
      | undefined;
    // A corrected site may survive as a new defect. Its later removal cannot
    // prove the original consequential finding pre-existing. Carry indices
    // through accepted permutations, witness changes and restorations only.
    let movedConsequential = new Set<number>();
    const attributionSteered = new Set<string>();
    let attributionNarrativeRebuild = false;
    let attributionUnprovenWithdrawn = false;
    let pendingAttributionCorrection:
      | {
          readonly previous: NativeReviewAnalysis;
          readonly failedIndices: readonly number[];
          readonly unprovenConsequentialIndices: readonly number[];
        }
      | undefined;
    // Independent semantic confirmation is requested once for every candidate
    // that needs it; unresolved checks are handled as unproven afterwards.
    let attributionChecksRequested = false;
    // Each registered witness digest belongs to one candidate key; a digest
    // shared by different candidate keys is ambiguous and fails closed.
    const attributionCheckKeys = new Map<string, string | null>();
    let pendingAttributionCheck:
      | { readonly previous: NativeReviewAnalysis; readonly targets: readonly AttributionConfirmationTarget[] }
      | undefined;
    // A confirmed countercheck may restore only the candidates the host asked
    // about; that restoration is the one allowed change to the fixed baseline.
    let pendingAdjudicationRestoration:
      | {
          readonly requested: readonly string[];
          readonly previous: NativeReviewAnalysis;
          readonly restoration: ReviewRestorationPlan;
        }
      | undefined;
    /**
     * Idle, with no background completion still on its way to the coordinator:
     * `waitForIdle` does not cover a critic result queued for delivery, which
     * starts a turn of its own and may relaunch the axis the host would steer.
     */
    const settle = async (): Promise<void> => {
      const deadline = Date.now() + 30_000;
      for (;;) {
        await session.waitForIdle();
        if (aborted || observationFailure) return;
        // An awaited task pauses the coordinator without entering the ordinary
        // delivery queue. Let the SDK wake it; the review watchdog still applies.
        if (!session.isAwaitingJobs && (!session.getAsyncJobSnapshot()?.delivery.queued || Date.now() > deadline))
          return;
        await Bun.sleep(100);
      }
    };
    type Step =
      | { text: string; frozenAccepted?: true }
      | { reason: ReviewSteeringReason; message: string; fail: () => never };
    const failWith = (message: string) => (): never => {
      throw new Error(`${message} after ${steering.turns} steering turns`);
    };
    const failUnprovenApproval = (): never => {
      steering.unresolved = "attribution";
      throw new AttributionGateError(
        "unproven_consequential_approval",
        "Unproven consequential finding cannot be filtered into an approval",
      );
    };
    const critic = (reason: ReviewSteeringReason, message: string): Step => ({
      reason,
      message,
      // An unrecovered critic gate fails with its own rule, as without steering.
      fail: () => {
        criticEvidence.assertAccepted();
        throw new Error(REVIEW_CRITIC_EVIDENCE_ERROR);
      },
    });
    const observeCounter = (counter: ReviewEquivalenceCounter): void => {
      diagnostics?.observeEquivalence(counter);
    };
    const fallbackTerminal = (pending: PendingEquivalence, frozenAccepted = false): Step => {
      disarmOptionalCutoff();
      observeCounter("fallback");
      pending.snapshot.groupIds.forEach(() => {
        observeCounter("unintegrated");
      });
      pending.batch.dispose();
      if (pendingEquivalence === pending) pendingEquivalence = undefined;
      return frozenAccepted ? { text: pending.hostText, frozenAccepted: true } : { text: pending.hostText };
    };
    // The optional batch ends before a required gate steers the resubmission:
    // its work, cutoff timer and proofs stop and are never resumed or re-armed.
    const closeOptionalEquivalence = (): void => {
      const pending = pendingEquivalence;
      requiredFrozenHost = pending?.hostText;
      disarmOptionalCutoff();
      cancelTrackedOptionalChildren();
      pending?.batch.dispose();
      pendingEquivalence = undefined;
    };
    const raceOptionalCutoff = async <T>(work: Promise<T>): Promise<T | typeof CUTOFF_TOKEN> => {
      const signal = cutoffSignal;
      if (signal === undefined) return work;
      return Promise.race([work, signal]);
    };
    const cutoffTerminal = (): string => {
      if (cutoffFallbackText === undefined) throw new Error("Review optional cutoff had no frozen fallback");
      return cutoffFallbackText;
    };
    /**
     * One terminal finalizer for every accepted host return point: freezes F_model
     * and F_host, requests the single optional equivalence batch when allowed,
     * then compares the resubmitted model text directly with F_model before
     * accepting a host-validated replacement or keeping F_host unchanged.
     */
    const terminalAccepted = async (
      hostText: string,
      hostAnalysis: NativeReviewAnalysis,
      modelText: string,
    ): Promise<Step> => {
      if (policyMode !== "v4/equivalence-v1" || attributionContext === undefined || commits === undefined)
        return { text: hostText };
      if (optionalDeadlineAt === undefined) return { text: hostText };
      if (!equivalenceRequested) {
        const origins = criticEvidence.equivalenceOrigins(hostAnalysis.findings);
        const prepared = prepareEquivalenceBatch({
          policyMode,
          deadlineAt: optionalDeadlineAt,
          now: Date.now(),
          remainingSteeringTurns: REVIEW_STEERING_TURN_LIMIT - steering.turns,
          headSha: commits.headSha,
          baseSha: commits.baseSha,
          origins,
          hostFindings: hostAnalysis.findings,
          modelText,
          ...(diagnostics ? { observe: observeCounter } : {}),
        });
        if (prepared === undefined) return { text: hostText };
        let createdBatch: ReviewEquivalenceBatch | undefined;
        gate(() => {
          createdBatch = criticEvidence.requireEquivalenceBatch(prepared.snapshot, prepared.groups);
        });
        const batch = createdBatch;
        if (batch === undefined) throw new Error(REVIEW_CRITIC_EVIDENCE_ERROR);
        if (cutoffReached) {
          batch.dispose();
          return { text: hostText };
        }
        const frozenHostAnalysis = JSON.parse(JSON.stringify(hostAnalysis)) as NativeReviewAnalysis;
        pendingEquivalence = {
          batch,
          snapshot: prepared.snapshot,
          groups: prepared.groups,
          hostText,
          hostAnalysis: frozenHostAnalysis,
          hostAssignments: new Set(),
          childIds: new Set(),
        };
        equivalenceRequested = true;
        armOptionalCutoff(prepared.cutoffAt, hostText);
        prepared.snapshot.pairs.forEach(() => {
          observeCounter("requested");
        });
        return {
          reason: "equivalence",
          message: prepared.message,
          fail: failWith("Optional equivalence work did not complete"),
        };
      }
      const pending = pendingEquivalence;
      if (pending === undefined) return { text: hostText };
      if (cutoffReached) return { text: pending.hostText };
      if (!equivalenceModelResponseMatches(pending.snapshot, modelText)) {
        pending.snapshot.pairs.forEach(() => {
          observeCounter("rejected");
        });
        return fallbackTerminal(pending);
      }
      let finalText: string | undefined;
      try {
        const rawProofs = pending.batch.equivalenceProofs();
        const verifier = await buildEquivalenceProofCitationVerifier({
          rawProofs,
          headSha: commits.headSha,
          baseSha: commits.baseSha,
          mergeBaseSha: attributionMetadata?.mergeBaseSha ?? commits.baseSha,
          readEvidence,
          signal: evidenceAborter.signal,
        });
        if (cutoffReached) return { text: pending.hostText };
        const confirmation = confirmEquivalenceProofs(pending.snapshot, rawProofs, verifier);
        confirmation.rejections.forEach((rejection) => {
          if (rejection.reason === "missing") observeCounter("confirmationMissing");
        });
        if (!confirmation.confirmed) {
          confirmation.rejections.forEach(() => {
            observeCounter("rejected");
          });
          return fallbackTerminal(pending);
        }
        pending.snapshot.pairs.forEach(() => {
          observeCounter("confirmed");
        });
        const replacement = applyEquivalenceConfirmation(pending.snapshot, pending.groups, confirmation);
        if (!replacement.replaced) return fallbackTerminal(pending);
        finalText = await validateEquivalenceReplacement({
          snapshot: pending.snapshot,
          groups: pending.groups,
          replacement,
          hostAnalysis: pending.hostAnalysis,
          headSha: commits.headSha,
          baseSha: commits.baseSha,
          readEvidence,
          signal: evidenceAborter.signal,
          assertRequiredEvidence: () => criticEvidence.assertAccepted(),
        });
      } catch (error) {
        if (aborted || evidenceAborter.signal.aborted) throw error;
        finalText = undefined;
      }
      if (cutoffReached) return { text: pending.hostText };
      if (finalText === undefined) return fallbackTerminal(pending);
      disarmOptionalCutoff();
      pending.snapshot.groupIds.forEach(() => {
        observeCounter("integrated");
      });
      pending.batch.dispose();
      if (pendingEquivalence === pending) pendingEquivalence = undefined;
      return { text: finalText };
    };
    // A resubmission that enters the required gates after closing the optional
    // batch keeps the frozen F_host only when its first evaluation passes them
    // without steering; a required re-steer discards that fallback.
    const acceptedTerminal = async (
      hostText: string,
      hostAnalysis: NativeReviewAnalysis,
      modelText: string,
    ): Promise<Step> => {
      if (requiredFrozenHost !== undefined) return { text: requiredFrozenHost };
      return terminalAccepted(hostText, hostAnalysis, modelText);
    };
    /** Judges only an assistant message produced since the latest prompt. */
    const evaluate = async (): Promise<Step> => {
      const final = lastAssistant;
      if (final?.role === "assistant" && final.stopReason === "aborted") aborted = true;
      if (aborted) throw new Error("Review session was aborted");
      const gate = criticEvidence.state();
      if (gate.kind === "rejected" || gate.kind === "exhausted") {
        criticEvidence.assertAccepted();
        throw new Error(REVIEW_CRITIC_EVIDENCE_ERROR);
      }
      if (gate.kind === "launch") return critic("critic_launch", steeringMessages.critic_launch());
      if (gate.kind === "relaunch") return critic("critic_replacement", steeringMessages.critic_replacement(gate.axes));
      if (gate.kind === "await" && !gate.settled) return critic("critic_await", steeringMessages.critic_await(false));
      const text =
        final?.role === "assistant" &&
        final.stopReason !== "error" &&
        !final.content.some((part) => part.type === "toolCall")
          ? final.content
              .filter((part) => part.type === "text")
              .map((part) => part.text)
              .join("")
          : "";
      // A failed or empty optional follow-up abandons only the optional batch:
      // the already accepted F_host stands without consuming a steering turn.
      if (equivalenceRequested && pendingEquivalence !== undefined) {
        const pending = pendingEquivalence;
        if (cutoffReached) return { text: pending.hostText };
        if (!text.trim()) return fallbackTerminal(pending, true);
      }
      // A resubmission after the optional equivalence batch is compared directly
      // with the frozen F_model. An exact match was already host-validated and
      // goes straight to proof checks; a reworded or reordered resubmission
      // discards the proofs and keeps F_host. Any other mismatch must pass the
      // existing result, evidence, adjudication and attribution gates first.
      if (gate.kind === "accepted" && equivalenceRequested && pendingEquivalence !== undefined) {
        const pending = pendingEquivalence;
        if (equivalenceModelResponseMatches(pending.snapshot, text))
          return terminalAccepted(pending.hostText, pending.hostAnalysis, text);
        if (equivalenceResubmissionDiffersOnlyByExplanationOrOrder(pending.snapshot, text)) {
          pending.snapshot.pairs.forEach(() => {
            observeCounter("rejected");
          });
          return fallbackTerminal(pending);
        }
        // This resubmission must reach the required gates; the optional batch
        // cannot later rescue a provider error, stall or F_model resubmission.
        closeOptionalEquivalence();
      }
      if (!text.trim())
        return {
          reason: "final_message",
          message: steeringMessages.final_message(),
          fail: failWith("Review analysis did not produce a terminal assistant result"),
        };
      if (gate.kind === "await") return critic("critic_await", steeringMessages.critic_await(true));
      // Without admitted commits there is nothing to check the result against; the host still checks.
      if (!commits) return { text };
      const checked = checkNativeReviewAnalysis(text, commits.headSha, commits.baseSha);
      if ("error" in checked) {
        // No follow-up may clear this rule: hand the result over unchanged and let the host reject it.
        if (!checked.error.repairable) return { text };
        const raw = rawSubstance(text);
        // A findings list over its bound is no count to keep; an earlier baseline stays.
        if (baseline === undefined && checked.error.path !== "findings") baseline = raw;
        return {
          reason: "result_check",
          message: steeringMessages.result_check(checked.error, raw?.severe ?? false),
          fail: failWith("Review analysis result failed the host result check"),
        };
      }
      const nextMoved = new Set<number>();
      const carryMoved = (before: number, after: number): void => {
        if (movedConsequential.has(before)) nextMoved.add(after);
      };
      if (pendingAttributionCorrection !== undefined) {
        const unproven = new Set(pendingAttributionCorrection.unprovenConsequentialIndices);
        const correction = matchAttributionCorrection(
          pendingAttributionCorrection.previous,
          checked.analysis,
          pendingAttributionCorrection.failedIndices,
          (before, after, changed) => {
            carryMoved(before, after);
            if (changed && unproven.has(before)) nextMoved.add(after);
          },
        );
        if (!correction.ok) {
          if (attributionUnprovenWithdrawn && checked.analysis.verdict === "APPROVED") failUnprovenApproval();
          steering.unresolved = "attribution";
          throw new Error("Review attribution correction changed an unrelated finding or added a finding");
        }
        if (correction.withdrawnIndices.some((index) => unproven.has(index) || movedConsequential.has(index)))
          attributionUnprovenWithdrawn = true;
        movedConsequential = nextMoved;
        if (correction.withdrawnIndices.length > 0) attributionNarrativeRebuild = true;
        pendingAttributionCorrection = undefined;
        baseline = analysisSubstance(checked.analysis);
      }
      if (pendingAttributionCheck !== undefined) {
        // A confirmation request is bound to the exact analysis whose witness
        // digests were registered; any witness or finding change fails closed.
        if (!sameAttributionAnalysis(pendingAttributionCheck.previous, checked.analysis)) {
          steering.unresolved = "attribution";
          throw new AttributionGateError(
            "confirmation_analysis_changed",
            "Review analysis changed while independent attribution confirmation was requested",
          );
        }
        pendingAttributionCheck = undefined;
      }
      let invalidRestoration: ReviewSubstance | undefined;
      let failedRestoration: Exclude<ReviewAdjudicationReceipt["restoration"], null> | undefined;
      const pendingRestoration = pendingAdjudicationRestoration;
      let confirmedKeys: readonly string[] | undefined;
      if (pendingRestoration !== undefined) {
        const { matches, blocked } = pendingRestoration.restoration;
        const confirmed = criticEvidence.confirmedRestorations(checked.analysis);
        // Read outcomes against the frozen original request even when the attempted repair moved the site.
        confirmedKeys = criticEvidence.confirmedCounterchecks(pendingRestoration.requested);
        const unappliedRestoration = confirmedKeys.some(
          (candidate) => !confirmed.some((match) => match.candidate === candidate),
        );
        // A frozen blocked key wins for any confirmed key, independent of whether the repair restored its disposition.
        const blockedRestoration = confirmedKeys.some((candidate) => blocked.includes(candidate));
        if (
          !blockedRestoration &&
          !unappliedRestoration &&
          checkAdjudicationRestoration(
            pendingRestoration.previous,
            checked.analysis,
            pendingRestoration.requested,
            confirmed,
            matches,
            carryMoved,
          )
        ) {
          movedConsequential = nextMoved;
          pendingAdjudicationRestoration = undefined;
          baseline = analysisSubstance(checked.analysis);
        } else {
          // Dispositions alone cannot detect an unrelated replacement, even
          // when every requested candidate was refuted.
          invalidRestoration = baseline ?? analysisSubstance(pendingRestoration.previous);
          failedRestoration = blockedRestoration ? "blocked" : unappliedRestoration ? "unapplied" : "check";
        }
      }
      const evidenceRepair = pendingEvidenceCorrection;
      if (evidenceRepair !== undefined) {
        const correction = matchAttributionCorrection(
          evidenceRepair.previous,
          checked.analysis,
          evidenceRepair.failedIndices,
          (before, after, changed) => {
            carryMoved(before, after);
            if (changed && consequentialFinding(evidenceRepair.previous.findings[before]!)) nextMoved.add(after);
          },
        );
        if (!correction.ok || correction.withdrawnIndices.length > 0)
          invalidRestoration = analysisSubstance(evidenceRepair.previous);
      }
      const substance = analysisSubstance(checked.analysis);
      const changedBaseline =
        baseline !== undefined && !sameSubstance(baseline, substance) ? baseline : invalidRestoration;
      if (changedBaseline !== undefined) {
        let mismatches: readonly ReviewRestorationMismatch[] | undefined;
        const restorationMismatches = () => {
          if (!pendingRestoration || !confirmedKeys?.length) return [];
          mismatches ??= criticEvidence.restorationMismatches(
            checked.analysis,
            confirmedKeys,
            pendingRestoration.previous,
            pendingRestoration.restoration,
          );
          return mismatches;
        };
        // Preserve the fixed receipt only when this substance step actually fails.
        const failSubstance = (): never => {
          diagnostics?.setAdjudication(
            restorationFailureReceipt(failedRestoration ?? "baseline"),
            failedRestoration === "unapplied" ? unappliedDetail(restorationMismatches()) : undefined,
          );
          const failure = new Error(
            `Review analysis repair changed its findings or verdict after ${steering.turns} steering turns`,
          );
          if (failedRestoration === "unapplied") unappliedRestorationErrors.add(failure);
          throw failure;
        };
        // One request to restore; a second change fails.
        if (steering.byReason.substance > 0) {
          steering.unresolved = "substance";
          failSubstance();
        }
        const message =
          pendingRestoration && confirmedKeys?.length
            ? steeringMessages.restoration(
                criticEvidence.candidateDispositions(confirmedKeys),
                pendingRestoration.restoration.matches,
                pendingRestoration.restoration.blocked,
                restorationMismatches(),
              )
            : steeringMessages.substance(changedBaseline);
        return { reason: "substance", message, fail: failSubstance };
      }
      if (evidenceRepair !== undefined) {
        movedConsequential = nextMoved;
        pendingEvidenceCorrection = undefined;
      }
      if (!baseline?.checked) baseline = substance;
      const rejected = await rejectedEvidence(checked.analysis, readEvidence);
      if (rejected.length > 0) {
        pendingEvidenceCorrection = { previous: checked.analysis, failedIndices: rejected };
        return {
          reason: "evidence",
          message: steeringMessages.evidence(checked.analysis, rejected),
          fail: failWith("Review analysis finding evidence does not match the admitted source"),
        };
      }
      let adjudicationFailure: ReviewAdjudicationReceipt | undefined;
      let adjudicationDetail: ReviewAdjudicationDetail | undefined;
      const adjudication = criticEvidence.adjudicationStatus(
        checked.analysis,
        diagnostics
          ? (receipt, detail) => {
              adjudicationFailure = receipt;
              adjudicationDetail = detail;
              if (receipt.multiKey) observeCounter("premergeMultiKey");
              if (receipt.sameTitle) observeCounter("premergeSameTitle");
            }
          : undefined,
      );
      const requireCounterchecks = (missing: readonly string[]): Step => {
        const recordFailure = () =>
          diagnostics?.setAdjudication(
            adjudicationFailure ?? restorationFailureReceipt(null, missing.length),
            adjudicationDetail,
          );
        if (missing.length > 0 && steering.byReason.adjudication === 0) {
          const restoration = criticEvidence.restorationMatches(checked.analysis);
          pendingAdjudicationRestoration = {
            requested: missing,
            previous: checked.analysis,
            restoration,
          };
          return {
            reason: "adjudication",
            message: steeringMessages.adjudication(
              missing,
              criticEvidence.candidateDispositions(missing),
              restoration.matches,
              restoration.blocked,
            ),
            fail: () => {
              steering.unresolved = "adjudication";
              recordFailure();
              throw new ReviewAdjudicationError("countercheck_incomplete");
            },
          };
        }
        if (steering.byReason.adjudication > 0) steering.unresolved = "adjudication";
        recordFailure();
        throw new ReviewAdjudicationError(adjudication.reason ?? "countercheck_incomplete");
      };
      if (!adjudication.satisfied) return requireCounterchecks(steerableCounterchecks(adjudication));
      pendingAdjudicationRestoration = undefined;
      const assertIndependentCounterEvidence = (analysis: NativeReviewAnalysis): void =>
        criticEvidence.assertAdjudicated(analysis);
      // Direct runReviewProcess preview tests omit host metadata; production
      // reviewProcessMain always requires it and cannot take this branch.
      if (attributionContext === undefined) {
        assertIndependentCounterEvidence(checked.analysis);
        return { text };
      }
      const witnesses = attributionWitnesses(checked.analysis);
      const confirmations = attributionChecksRequested
        ? attributionConfirmations(attributionContext, checked.analysis, attributionCheckKeys, (digest) =>
            criticEvidence.attributionCheck(digest),
          )
        : undefined;
      const classification = await classifyAttributionCandidates(checked.analysis, attributionContext, {
        budget: REVIEW_ATTRIBUTION_BUDGET,
        assertIndependentCounterEvidence,
        ...(confirmations === undefined ? {} : { confirmations }),
      });
      const hostConfirmations =
        confirmations === undefined ? undefined : confirmedHostConfirmations(classification.decisions, confirmations);
      const hasHostConfirmation = hostConfirmations?.some((entry) => entry !== undefined) ?? false;
      if (classification.failures.length === 0) {
        if (attributionUnprovenWithdrawn && checked.analysis.verdict === "APPROVED") failUnprovenApproval();
        if (attributionNarrativeRebuild) {
          const rebuilt = rebuildAttributionNarratives(checked.analysis, {
            assertRequiredEvidence: () => criticEvidence.assertAccepted(),
            ...(hostConfirmations === undefined ? {} : { hostConfirmations }),
          });
          if (attributionUnprovenWithdrawn && rebuilt.verdict === "APPROVED") failUnprovenApproval();
          return acceptedTerminal(JSON.stringify(rebuilt), rebuilt, text);
        }
        if (!hasHostConfirmation) return acceptedTerminal(text, checked.analysis, text);
        const confirmed = finalizeAttributionAnalysis(checked.analysis, classification.decisions, {
          assertRequiredEvidence: () => criticEvidence.assertAccepted(),
          ...(hostConfirmations === undefined ? {} : { hostConfirmations }),
        });
        if (confirmed.text === null)
          throw new AttributionGateError(
            "regenerated_result_invalid",
            "Host-confirmed review analysis was not serialized for handoff",
          );
        return acceptedTerminal(confirmed.text, confirmed.analysis, text);
      }
      const confirmationFailures = classification.failures.filter(
        (failure) => failure.reason === "independent_confirmation_required",
      );
      // Independent confirmation results are final: a refuted, invalid or
      // unresolved check is never reversed by the model's witness repair.
      const correctionFailures = classification.failures.filter(
        (failure) => !failure.reason.startsWith("independent_"),
      );
      if (
        confirmationFailures.length > 0 &&
        !attributionChecksRequested &&
        steering.turns < REVIEW_STEERING_TURN_LIMIT
      ) {
        const targets = independentConfirmationTargets(checked.analysis, confirmationFailures);
        if (targets.length > 0) {
          criticEvidence.requireAttributionChecks(
            targets.map((target) => ({
              digest: target.digest,
              assignment: attributionCheckAssignment(
                target.digest,
                target.index,
                checked.analysis.findings[target.index],
                witnesses[target.index],
              ),
            })),
          );
          attributionConfirmationKeys(targets, attributionCheckKeys);
          attributionChecksRequested = true;
          pendingAttributionCheck = { previous: checked.analysis, targets };
          return {
            reason: "attribution",
            message: attributionCheckSteeringMessage(targets),
            fail: failWith("Review finding independent attribution confirmation could not be completed"),
          };
        }
      }
      // Recompute against this exact analysis after every correction or confirmation.
      // Withdrawals already require adjudication above; a filtered substitute must
      // not silently dismiss the original candidate either.
      const transferred = criticEvidence
        .unrefutedSiteTransfers(checked.analysis)
        .filter(({ findingIndex }) => classification.decisions[findingIndex]!.kind === "pre_existing");
      const eligible = eligibleAttributionSteering(correctionFailures, attributionSteered);
      if (eligible.length > 0 && steering.turns < REVIEW_STEERING_TURN_LIMIT) {
        for (const failure of eligible) attributionSteered.add(failure.key);
        const unprovenConsequentialIndices = eligible
          .filter((failure) => {
            const finding = checked.analysis.findings[failure.index];
            return failure.kind === "attribution_unproven" && finding !== undefined && consequentialFinding(finding);
          })
          .map((failure) => failure.index);
        pendingAttributionCorrection = {
          previous: checked.analysis,
          failedIndices: eligible.map((failure) => failure.index),
          unprovenConsequentialIndices,
        };
        const originals = transferred
          .filter(({ findingIndex }) => eligible.some(({ index }) => index === findingIndex))
          .map(({ candidate }) => candidate);
        const warning = originals.length
          ? ` The pre-existing citation does not refute the original site of ${originals.join(", ")}. Restore the original defect if supported; dismissal requires an independent countercheck.`
          : "";
        return {
          reason: "attribution",
          message: steeringMessages.attribution(eligible) + warning,
          fail: failWith("Review finding attribution could not be established"),
        };
      }
      if (transferred.length > 0) return requireCounterchecks(transferred.map(({ candidate }) => candidate));
      // Remaining pre-existing or unproven candidates are removed before handoff;
      // verdicts and every narrative field are rebuilt from surviving findings.
      let finalized: ReturnType<typeof finalizeAttributionAnalysis>;
      try {
        finalized = finalizeAttributionAnalysis(checked.analysis, classification.decisions, {
          assertRequiredEvidence: () => criticEvidence.assertAccepted(),
          ...(hostConfirmations === undefined ? {} : { hostConfirmations }),
        });
      } catch (error) {
        if (error instanceof AttributionGateError && error.code === "unproven_consequential_approval")
          steering.unresolved = "attribution";
        throw error;
      }
      if (finalized.text === null)
        throw new AttributionGateError(
          "regenerated_result_invalid",
          "Filtered review analysis was not serialized for handoff",
        );
      if (
        finalized.analysis.verdict === "APPROVED" &&
        (attributionUnprovenWithdrawn || classification.failures.some(({ index }) => movedConsequential.has(index)))
      )
        failUnprovenApproval();
      return acceptedTerminal(finalized.text, finalized.analysis, text);
    };
    lastAssistant = undefined;
    await session.prompt(prompt);
    let text: string;
    let terminalFrozen = false;
    for (;;) {
      await abortTask;
      if (observationFailure) throw observationFailure;
      if (aborted) throw new Error("Review session was aborted");
      if (cutoffReached) {
        text = cutoffTerminal();
        terminalFrozen = true;
        break;
      }
      // Background completions can start their own coordinator turn after `prompt` returns.
      const settled = await raceOptionalCutoff(settle());
      if (observationFailure) throw observationFailure;
      if (aborted) throw new Error("Review session was aborted");
      if (cutoffReached || typeof settled === "symbol") {
        text = cutoffTerminal();
        terminalFrozen = true;
        break;
      }
      const evaluated = await raceOptionalCutoff(evaluate());
      // An abort during the evidence check fails its reads; that is not a finding to steer.
      if (observationFailure) throw observationFailure;
      if (aborted) throw new Error("Review session was aborted");
      if (cutoffReached || typeof evaluated === "symbol") {
        text = cutoffTerminal();
        terminalFrozen = true;
        break;
      }
      const step = evaluated as Step;
      if ("text" in step) {
        text = step.text;
        terminalFrozen = step.frozenAccepted === true;
        break;
      }
      requiredFrozenHost = undefined;
      if (steering.turns >= REVIEW_STEERING_TURN_LIMIT) {
        steering.unresolved = step.reason;
        step.fail();
      }
      steering.turns += 1;
      steering.byReason[step.reason] += 1;
      diagnostics?.setSteering(steering);
      lastAssistant = undefined;
      // A background completion may have started its own turn; the message then waits for it.
      const prompted = await raceOptionalCutoff(
        session.prompt(step.message, { streamingBehavior: "followUp" }).then(() => undefined),
      );
      if (observationFailure) throw observationFailure;
      if (aborted) throw new Error("Review session was aborted");
      if (cutoffReached || typeof prompted === "symbol") {
        text = cutoffTerminal();
        terminalFrozen = true;
        break;
      }
    }
    if (observationFailure) throw observationFailure;
    if (abortRejected) throw new Error("Review abort cleanup failed");
    if (aborted) throw new Error("Review session was aborted");
    if (!terminalFrozen) criticEvidence.assertAccepted();
    if (terminalSocket) await sendReviewTerminalAnalysis(terminalSocket, text);
    if (observationFailure) throw observationFailure;
    if (abortRejected) throw new Error("Review abort cleanup failed");
    if (aborted) throw new Error("Review session was aborted");
    if (!terminalFrozen) criticEvidence.assertAccepted();
    completed = true;
    diagnostics?.finish("completed", true);
    await new Promise<void>((resolve) => process.stdout.write(text, () => resolve()));
  } catch (error) {
    // Includes a final assertAccepted rejection, which does not pass through observe.
    diagnostics?.setCriticEvidence(criticEvidence.summary());
    diagnostics?.setSteering(steering);
    abortSession();
    try {
      diagnostics?.finish(aborted ? "aborted" : "error");
    } catch {
      throw observationFailure ?? new Error("Review execution diagnostic checkpoint failed");
    }
    throw observationFailure ?? error;
  } finally {
    if (checkpointTimer) clearInterval(checkpointTimer);
    if (watchdogTimer) clearTimeout(watchdogTimer);
    if (cutoffTimer) clearTimeout(cutoffTimer);
    pendingEquivalence?.batch.dispose();
    pendingEquivalence = undefined;
    cutoffFallbackText = undefined;
    for (const unsubscribe of unsubscribers) unsubscribe();
    if (session.agent.streamFn === reviewStream) session.agent.streamFn = priorStream;
    if (session.agent.beforeToolCall === vetoSubagentControl) {
      if (priorBeforeToolCall) session.agent.beforeToolCall = priorBeforeToolCall;
      else delete session.agent.beforeToolCall;
    }
    if (session.agent.afterToolCall === cleanupAfterToolCall) {
      if (priorAfterToolCall) session.agent.afterToolCall = priorAfterToolCall;
      else delete session.agent.afterToolCall;
    }
    process.removeListener("SIGTERM", abort);
    process.removeListener("SIGINT", abort);
    await abortTask;
    await session.dispose().catch((error: unknown) => {
      diagnostics?.finish("error");
      return Promise.reject(error);
    });
    // Cleanup cannot change the exit status: the acknowledged analysis and
    // stdout result are already durable.
    credentialState?.close();
  }
}

/** The entrypoint: argv is the preset, checkout and attribution metadata, stdin the credential envelope and prompt. */
export async function reviewProcessMain(options: ReviewProcessOptions = {}): Promise<void> {
  try {
    const [preset, checkout, metadataArgument, ...extra] = process.argv.slice(2);
    if (!preset || !checkout || !isAbsolute(checkout) || metadataArgument === undefined || extra.length)
      throw new ReviewConfigurationError(
        "Expected review preset, checkout and attribution metadata only; host prompt must use stdin",
      );
    const attributionContext = (() => {
      try {
        return parseReviewAttributionMetadataArgument(metadataArgument);
      } catch (error) {
        if (error instanceof AttributionMetadataError) throw new ReviewConfigurationError(error.message);
        throw error;
      }
    })();
    enterReviewCheckout(checkout);
    const input = splitReviewStdin(await Bun.stdin.text());
    if (!input.prompt.trim()) throw new ReviewConfigurationError("Expected host prompt on stdin");
    await runReviewProcess(preset, input.prompt, input.credentials, { ...options, attributionContext });
    // The SDK's subagent await races its critics against an uncancellable
    // `Bun.sleep(timeout_ms)`. Once the session is disposed that timer is all
    // that keeps the process alive, holding the worker slot for up to the
    // coordinator's last await timeout after the result was handed off.
    process.exit(0);
  } catch (error) {
    // Keep the existing generic error line and emit the classification line as a
    // separate fixed row only for an actual unapplied restoration failure.
    if (error instanceof Error && unappliedRestorationErrors.has(error)) {
      await new Promise<void>((resolve) =>
        process.stderr.write(`error: ${UNAPPLIED_RESTORATION_ERROR}\n`, () => resolve()),
      );
    }
    if (error instanceof ReviewCriticEvidenceError || error instanceof ReviewAdjudicationError) {
      const line =
        error instanceof ReviewAdjudicationError
          ? `${ReviewAdjudicationError.name}: ${REVIEW_ADJUDICATION_ERROR}`
          : `error: ${REVIEW_CRITIC_EVIDENCE_ERROR}`;
      await new Promise<void>((resolve) => process.stderr.write(`${line}\n`, () => resolve()));
      process.exit(1);
    }
    if (!(error instanceof ReviewConfigurationError)) throw error;
    // The host does not run a review again that exits with this status.
    process.stderr.write(`${error.name}: ${error.message}\n`);
    process.exit(REVIEW_CONFIG_EXIT_CODE);
  }
}

if (import.meta.main) await reviewProcessMain();
