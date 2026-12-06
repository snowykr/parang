import { canonicalizeJson, type JsonValue, sha256Hex } from "../contracts/canonical.js";
import { gjcReviewPolicyBinding, gjcReviewPolicyDigest } from "../runtime/gjc-review-session.js";

export interface PolicyRepositoryIdentityV1 {
  readonly id: string;
  readonly provider: string;
  readonly externalId: string;
  readonly owner: string;
  readonly name: string;
  readonly defaultBranch: string;
  /** Listing and the automatic-review toggle are intentionally excluded from review identity. */
  readonly enabled?: boolean;
  /** New auto-self admission only; excluded so admitted work keeps its review identity. */
  readonly autoSelfReview?: boolean;
  /** Transport acceleration is intentionally excluded from review identity. */
  readonly useWebhook?: boolean;
  readonly ciSource?: "rest_check_runs" | "graphql_status_check_rollup";
  readonly requirePassedCi?: boolean;
  readonly requiredCiChecks?: readonly string[];
}

/**
 * Computes the durable identity from repository settings, the normalised GitHub
 * host (`github.com` for api.github.com, however the file spells it) and the
 * single-turn review policy.
 */
export function policyReviewConfigId(repository: PolicyRepositoryIdentityV1, githubHost: string): string {
  const policyBinding = gjcReviewPolicyBinding();
  return sha256Hex(
    canonicalizeJson({
      repository: {
        id: repository.id,
        provider: repository.provider,
        externalId: repository.externalId,
        owner: repository.owner,
        name: repository.name,
        defaultBranch: repository.defaultBranch,
        // Constant so that toggling automatic reviews never rotates the identity.
        enabled: true,
        // autoSelfReview is scheduling-only: never hash it or revoke/requeue admitted work on a toggle.
        // prNotices only controls PR comments, so it is not hashed either.
        requirePassedCi: repository.requirePassedCi !== false,
        requiredCiChecks: repository.requiredCiChecks ?? [],
        ciSource: repository.ciSource ?? "rest_check_runs",
        // Reject evidence from older selectors or unguarded buffered-refresh persistence.
        ciObservationContract: "pr-rollup-v3",
      },
      githubHost,
      reviewPolicy: {
        policyBinding,
        policyBindingDigest: gjcReviewPolicyDigest(),
      },
    } as unknown as JsonValue),
  );
}
