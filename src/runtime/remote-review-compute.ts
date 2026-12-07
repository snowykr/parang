import type { CommandRunner, GitHubUserCredential } from "../github-user/types.js";
import type { CheckoutPolicyBlock } from "../storage/repository-types.js";
import {
  populateFromRepositoryCache,
  type RetainedRepositoryEvidence,
  retainRepositoryEvidence,
} from "./repository-object-cache.js";
import type { ReviewAgentResult } from "./review-agent-protocol.js";

/** Controller-only compute request. No process environment or publication credential crosses this boundary. */
export interface RemoteReviewComputeInput {
  readonly jobId: string;
  readonly attemptId: string;
  readonly environmentId: string;
  readonly agentIncarnation: string;
  readonly repository: { readonly id: string; readonly host: string; readonly owner: string; readonly name: string };
  readonly pullRequestNumber: number;
  readonly pullRequestUrl: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly policyDigest: string;
  /** Digest of the controller's complete admitted publication identity (excluding verdict). */
  readonly admissionDigest: string;
  readonly preset: string;
  readonly readonlyContext: string;
  readonly source: RetainedRepositoryEvidence;
  readonly deadline: string;
  readonly signal: AbortSignal;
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
  | { readonly kind: "checkout_policy_blocked"; readonly checkoutPolicyBlock: CheckoutPolicyBlock }
  | { readonly kind: "pr_checkout_rejected"; readonly reason: string }
  | { readonly kind: "analysis_process_failed"; readonly reason: string }
  | { readonly kind: "controller_rejected_analysis"; readonly reason: string }
  | { readonly kind: "environment_fault"; readonly reason: string };

export type RemoteReviewOutcome =
  | {
      readonly kind: "analysis_completed";
      readonly stdout: string;
      readonly result: ReviewAgentResult;
      readonly delivery: RemoteReviewDelivery;
    }
  | RemoteReviewNegativeOutcome;

export class RemoteReviewEnvironmentError extends Error {
  readonly code = "compute_environment_fault";
  override readonly name = "RemoteReviewEnvironmentError";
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
}): Promise<RetainedRepositoryEvidence> {
  const host = input.credential.host ?? "github.com";
  if (!/^[A-Za-z0-9.-]+(?::[0-9]+)?$/.test(host)) throw new TypeError("GitHub host is invalid");
  const auth = Buffer.from(`x-access-token:${input.credential.token}`).toString("base64");
  await populateFromRepositoryCache({
    ...input,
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
      });
      if (result.exitCode !== 0) {
        const message = `Controller repository evidence git ${args[0]} failed`;
        if (args[0] === "fetch") throw new RemoteReviewSourceFetchError(message);
        throw new Error(message);
      }
      return result.stdout.trim();
    },
  });
  return retainRepositoryEvidence({ ...input, host });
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
  /** Prove controller source processes drained before releasing the evidence pin. */
  waitForAttemptPreparation(attemptId: string): Promise<void>;
}
