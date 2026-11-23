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
  /** Transport acceleration is intentionally excluded from review identity. */
  readonly useWebhook?: boolean;
  readonly ciSource?: "rest_check_runs" | "graphql_status_check_rollup";
  readonly requirePassedCi?: boolean;
  readonly requiredCiChecks?: readonly string[];
  readonly commentOnSelfReview?: boolean;
}

export interface PolicyProviderIdentityV1 {
  readonly github?: Readonly<{ readonly apiUrl?: string }>;
}

/** Computes the durable identity from repository configuration and the single-turn review policy. */
export function policyReviewConfigId(
  repository: PolicyRepositoryIdentityV1,
  providers: PolicyProviderIdentityV1 = {},
): string {
  const providerConfig = providers.github === undefined ? {} : { github: providers.github };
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
        // Identities of enabled rows stay as they were; a row that was disabled
        // before this was constant gets a new identity once, at its first seed.
        enabled: true,
        requirePassedCi: repository.requirePassedCi !== false,
        requiredCiChecks: repository.requiredCiChecks ?? [],
        commentOnSelfReview: repository.commentOnSelfReview !== false,
        ciSource: repository.ciSource ?? "rest_check_runs",
      },
      providers: providerConfig,
      reviewPolicy: {
        policyBinding,
        policyBindingDigest: gjcReviewPolicyDigest(),
      },
    } as unknown as JsonValue),
  );
}
