import { canonicalizeJson } from "../contracts/canonical.js";
import { assertHeadSha, type CommandRunner, type GitHubUserCredential } from "../github-user/types.js";
import { assertCheckoutPolicyBlock, type CheckoutPolicyBlock } from "../storage/repository-types.js";
import { assertGjcCheckoutPolicy, CheckoutPolicyBlockedError } from "./gjc-review-session.js";
import { NativeFileLockUnavailableError } from "./native-child-process.js";
import {
  type ControllerSourcePreparationStage,
  populateFromRepositoryCache,
  type RetainedRepositoryEvidence,
  retainRepositoryEvidence,
} from "./repository-object-cache.js";
import type { ReviewAgentResult, ReviewProgressStatus, ReviewResultRejection } from "./review-agent-protocol.js";
import type { LocalExtensionDecision } from "./review-execution-budget.js";
import { isReviewObjectDrainUnresolved, reviewObjectGitCommand } from "./review-object-transfer.js";
import { observeSourcePhase, type SourceObservation } from "./source-observations.js";

export type { ControllerSourcePreparationStage } from "./repository-object-cache.js";

/** Controller-only compute request. No process environment or publication credential crosses this boundary. */
export interface RemoteReviewComputeInput {
  readonly jobId: string;
  readonly attemptId: string;
  readonly environmentId: string;
  readonly agentIncarnation: string;
  readonly repository: { readonly id: string; readonly host: string; readonly owner: string; readonly name: string };
  /** Stable base repository identity obtained from the controller's exact PR metadata. */
  readonly repositoryNodeId: string;
  readonly pullRequestNumber: number;
  readonly pullRequestUrl: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly policyDigest: string;
  /** Digest of the controller's complete admitted publication identity (excluding verdict). */
  readonly admissionDigest: string;
  readonly preset: string;
  readonly readonlyContext: string;
  readonly deadline: string;
  /** Reserved duration; the first durable resident execution admission starts this budget. */
  readonly executionTimeoutMs?: number;
  readonly signal: AbortSignal;
  /** Revokes controller-only preparation; ignored once the descriptor fence commits. */
  readonly preparationSignal?: AbortSignal;
  readonly onPreparationStage?: (stage: "descriptor") => void;
  /** Remaining monotonic budgets at handoff, never Unix timestamps. */
  readonly onPreparationDispatched?: (remainingMs: number) => void;
  /** Admission starts the controller-owned execution clock (SSH lifetime is owned by the manager). */
  readonly onExecutionAdmitted?: (remainingMs: number) => void;
  /** Final timeout disposition only: never fires at the soft deadline when an extension was granted. */
  readonly onExecutionExpired?: () => void;
  /**
   * Bounded authenticated recheck of the upstream PR identity for one execution
   * extension decision. It returns `"granted"` only when the current upstream
   * identity still authorizes this exact attempt; it never persists a decision.
   * The manager re-fences attachment, claim, Stop and terminal state after it
   * resolves and records the grant or rejection itself.
   */
  readonly authorizeExtension?: (input: {
    readonly attemptId: string;
    readonly descriptorDigest: string;
    readonly agentIncarnation: string;
    readonly nonce: string;
    readonly softDeadlineMs: number;
    readonly decisionNowMs: number;
    readonly progress: ReviewProgressStatus;
    readonly signal: AbortSignal;
  }) => Promise<LocalExtensionDecision>;
}

/** Digest covers the canonical protocol result payload, not merely the analysis synthesis. */
export interface RemoteReviewDelivery {
  readonly attemptId: string;
  readonly environmentId: string;
  readonly agentIncarnation: string;
  readonly descriptorDigest: string;
  readonly resultDigest: string;
}

export type RemoteReviewNegativeOutcome =
  | {
      readonly kind: "checkout_policy_blocked";
      readonly checkoutPolicyBlock: CheckoutPolicyBlock;
      readonly postResultDeadlinePerfNow?: number;
    }
  | {
      readonly kind: "pr_checkout_rejected";
      readonly reason: string;
      readonly postResultDeadlinePerfNow?: number;
    }
  | {
      readonly kind: "analysis_process_failed";
      readonly reason: string;
      /** Present only for a closed worker-side result rejection; `reason` is then derived from it. */
      readonly resultRejection?: ReviewResultRejection;
      readonly postResultDeadlinePerfNow?: number;
    }
  | {
      readonly kind: "controller_rejected_analysis";
      readonly reason: string;
      readonly postResultDeadlinePerfNow?: number;
    }
  | {
      readonly kind: "authorization_expired";
      readonly reason: string;
      readonly postResultDeadlinePerfNow?: number;
    }
  | {
      readonly kind: "environment_fault";
      readonly reason: string;
      readonly postResultDeadlinePerfNow?: number;
    };

/**
 * `postResultDeadlinePerfNow` is the absolute `performance.now()` deadline the
 * manager confirmed for the handed-off result: the soft cap, the bounded
 * decision window, or the ACK-applied extension hard cap. Never inferred from
 * grant history, and never persisted with a negative receipt.
 */
export type RemoteReviewOutcome =
  | {
      readonly kind: "analysis_completed";
      readonly stdout: string;
      readonly result: ReviewAgentResult;
      readonly delivery: RemoteReviewDelivery;
      readonly postResultDeadlinePerfNow?: number;
    }
  | RemoteReviewNegativeOutcome;

export class RemoteReviewEnvironmentError extends Error {
  readonly code = "compute_environment_fault";
  override readonly name = "RemoteReviewEnvironmentError";
}

/** Bounded preparation stage carried with a controller-side failure for log attribution. */
export type RemoteReviewPreparationStage = "pre_dispatch" | "session_readiness" | "descriptor";

/** A controller-only failure before any remote protocol request is authorized. */
export class RemoteReviewPreparationError extends Error {
  override readonly name = "RemoteReviewPreparationError";
  readonly stage?: RemoteReviewPreparationStage;

  constructor(
    readonly reason:
      | "native_drain_unresolved"
      | "cache_lock_timeout"
      | "claim_lost"
      | "assignment_unavailable"
      | "assignment_incompatible"
      | "descriptor_fence_lost"
      | "descriptor_failed",
    options?: ErrorOptions & {
      readonly message?: string;
      readonly stage?: RemoteReviewPreparationStage;
    },
  ) {
    super(options?.message ?? `Controller remote-review preparation failed: ${reason}`, options);
    if (options?.stage !== undefined) this.stage = options.stage;
  }
}

/** A controller fetch exited unsuccessfully; runner/drain and graph failures are not GitHub outages. */
export class RemoteReviewSourceFetchError extends Error {
  override readonly name = "RemoteReviewSourceFetchError";
}

export class RemoteReviewOutcomeError extends Error {
  constructor(readonly outcome: Exclude<RemoteReviewOutcome, { readonly kind: "analysis_completed" }>) {
    super("reason" in outcome ? outcome.reason : outcome.kind);
  }
}

interface VerifiedCheckoutPolicyIdentity {
  readonly attemptId: string;
  readonly headSha: string;
  readonly baseSha: string;
}

// Transport receipts authorize ACK only. Only the controller's independent
// immutable-object validation can mint the block capability used at settlement.
const verifiedCheckoutPolicyBlocks = new WeakMap<CheckoutPolicyBlock, VerifiedCheckoutPolicyIdentity>();

export function isVerifiedRemoteCheckoutPolicyBlock(
  block: CheckoutPolicyBlock,
  identity: VerifiedCheckoutPolicyIdentity,
): boolean {
  const verified = verifiedCheckoutPolicyBlocks.get(block);
  return (
    verified !== undefined &&
    verified.attemptId === identity.attemptId &&
    verified.headSha === identity.headSha &&
    verified.baseSha === identity.baseSha
  );
}

/** Confirm the actual checkout guard against retained controller-owned exact-head objects, not executor paths. */
export async function verifyRemoteCheckoutPolicyBlock(
  input: VerifiedCheckoutPolicyIdentity & {
    readonly source: RetainedRepositoryEvidence;
    readonly block: CheckoutPolicyBlock;
    readonly runner: CommandRunner;
    readonly signal: AbortSignal;
  },
): Promise<CheckoutPolicyBlock> {
  try {
    assertHeadSha(input.headSha);
    assertHeadSha(input.baseSha);
    assertCheckoutPolicyBlock(input.block);
    if (
      input.source.attemptId !== input.attemptId ||
      input.source.graph.headSha !== input.headSha ||
      input.source.graph.baseSha !== input.baseSha
    )
      throw new Error("Checkout policy evidence does not match its assignment");
    type Entry = { readonly name: string; readonly directory: boolean };
    const trees = new Map<string, readonly Entry[]>();
    const tree = async (path: string): Promise<readonly Entry[]> => {
      const cached = trees.get(path);
      if (cached !== undefined) return cached;
      input.signal.throwIfAborted();
      const result = await input.runner({
        ...reviewObjectGitCommand(input.source.gitDir, [
          "ls-tree",
          "-z",
          `${input.headSha}${path === "" ? "" : `:${path}`}`,
        ]),
        signal: input.signal,
      });
      input.signal.throwIfAborted();
      if (result.exitCode !== 0) throw new Error("Checkout policy evidence tree is unavailable");
      const entries: Entry[] = [];
      if (result.stdout !== "") {
        if (!result.stdout.endsWith("\0")) throw new Error("Checkout policy evidence tree is incomplete");
        for (const record of result.stdout.slice(0, -1).split("\0")) {
          const match =
            /^(040000 tree|100644 blob|100755 blob|120000 blob|160000 commit) [a-f0-9]{40}(?:[a-f0-9]{24})?\t([^/\0]+)$/.exec(
              record,
            );
          if (!match || entries.some((entry) => entry.name === match[2]))
            throw new Error("Checkout policy evidence tree is invalid");
          entries.push({ name: match[2]!, directory: match[1] === "040000 tree" });
        }
      }
      trees.set(path, entries);
      return entries;
    };
    const kind = async (path: string): Promise<"directory" | "missing" | "other"> => {
      const components = path.split("/");
      let parent = "";
      for (let i = 0; i < components.length; i += 1) {
        const entry = (await tree(parent)).find((entry) => entry.name === components[i]);
        if (entry === undefined) return "missing";
        if (i === components.length - 1) return entry.directory ? "directory" : "other";
        // Symlinks and gitlinks may depend on host-only state. They cannot
        // establish a deterministic source-policy block on the controller.
        if (!entry.directory) throw new Error("Checkout policy input requires environmental checks");
        parent = parent === "" ? components[i]! : `${parent}/${components[i]}`;
      }
      throw new Error("Invalid checkout policy input");
    };
    let confirmed: CheckoutPolicyBlock | undefined;
    try {
      await assertGjcCheckoutPolicy({
        kind,
        entries: async (path) =>
          (await kind(path)) === "missing" ? [] : (await tree(path)).map((entry) => entry.name),
      });
    } catch (error) {
      if (!(error instanceof CheckoutPolicyBlockedError)) throw error;
      confirmed = error.checkoutPolicyBlock;
    }
    if (confirmed === undefined || canonicalizeJson({ ...confirmed }) !== canonicalizeJson({ ...input.block }))
      throw new Error("Remote checkout policy block is not confirmed by exact-head evidence");
    input.signal.throwIfAborted();
    verifiedCheckoutPolicyBlocks.set(confirmed, {
      attemptId: input.attemptId,
      headSha: input.headSha,
      baseSha: input.baseSha,
    });
    return confirmed;
  } catch (error) {
    if (input.signal.aborted || isReviewObjectDrainUnresolved(error)) throw error;
    throw new RemoteReviewEnvironmentError("Remote checkout policy block could not be independently verified", {
      cause: error,
    });
  }
}

/** Fetch only on the controller; never materialize a controller checkout for a remote attempt. */
export async function prepareRemoteReviewEvidence(input: {
  readonly workspaceRoot: string;
  readonly repository: { readonly owner: string; readonly name: string };
  readonly pullRequestNumber: number;
  readonly attemptId: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly credential: GitHubUserCredential;
  readonly runner: CommandRunner;
  readonly signal: AbortSignal;
  readonly preparationDeadlineMs?: number;
  readonly onPreparationStage?: (stage: ControllerSourcePreparationStage) => void;
  /** Opt-in benchmark observations (#382): the whole call is timed as `prepare`. Production never passes it. */
  readonly observation?: SourceObservation;
}): Promise<RetainedRepositoryEvidence> {
  return observeSourcePhase(input.observation, "prepare", () => prepareRemoteEvidence(input), input.signal);
}

async function prepareRemoteEvidence(
  input: Parameters<typeof prepareRemoteReviewEvidence>[0],
): Promise<RetainedRepositoryEvidence> {
  const host = input.credential.host ?? "github.com";
  if (!/^[A-Za-z0-9.-]+(?::[0-9]+)?$/.test(host)) throw new TypeError("GitHub host is invalid");
  const auth = Buffer.from(`x-access-token:${input.credential.token}`).toString("base64");
  const commandDeadline =
    input.preparationDeadlineMs === undefined ? {} : { deadlineMs: input.preparationDeadlineMs, timeoutMs: null };
  try {
    // `observation` is named explicitly so the cache phases cannot be dropped by a change to the spread.
    const observation = input.observation === undefined ? {} : { observation: input.observation };
    await populateFromRepositoryCache({
      ...input,
      ...observation,
      host,
      url: `https://${host}/${input.repository.owner}/${input.repository.name}.git`,
      git: async (gitDir, ...args) => {
        const result = await input.runner({
          command: "git",
          args,
          cwd: input.workspaceRoot,
          env: {
            PATH: process.env.PATH,
            GIT_DIR: gitDir,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_SYSTEM: "/dev/null",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_TERMINAL_PROMPT: "0",
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: `http.https://${host}/.extraheader`,
            GIT_CONFIG_VALUE_0: `Authorization: Basic ${auth}`,
          },
          signal: input.signal,
          ...commandDeadline,
        });
        if (result.exitCode !== 0) {
          const message = `Controller repository evidence git ${args[0]} failed`;
          if (args[0] === "fetch") throw new RemoteReviewSourceFetchError(message);
          throw new Error(message);
        }
        return result.stdout.trim();
      },
    });
    return await retainRepositoryEvidence({
      ...input,
      ...observation,
      host,
      git: async (gitDir, args, signal) => {
        const result = await input.runner({
          ...reviewObjectGitCommand(gitDir, args),
          ...(signal === undefined ? {} : { signal, ...commandDeadline }),
          ...(args[0] === "fsck" ? { discardOutput: true } : {}),
        });
        if (result.exitCode !== 0) throw new Error(`Controller immutable repository evidence git ${args[0]} failed`);
        return result.stdout.trim();
      },
    });
  } catch (error) {
    if (error instanceof NativeFileLockUnavailableError)
      throw new RemoteReviewPreparationError("cache_lock_timeout", { cause: error });
    throw error;
  }
}

/** The persistent coordinator owns cancellation, journal reconciliation and reservation custody. */
export interface RemoteReviewCompute {
  execute(input: RemoteReviewComputeInput): Promise<RemoteReviewOutcome>;
  /**
   * Success only: requires canonical publication seal AND exact result receipt.
   * Negative delivery is retired internally after its separate durable receipt.
   * Does not release a lane.
   */
  acknowledge(delivery: RemoteReviewDelivery): Promise<void>;
  /** Retire an exact completed delivery after controller validation rejects it; never grants publication or drain authority. */
  reject(delivery: RemoteReviewDelivery): Promise<void>;
}
