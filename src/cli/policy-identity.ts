import { canonicalizeJson, sha256Hex, type JsonValue } from "../contracts/canonical.js";
import {
  GJC_POLICY_BINDING_DIGEST_V1,
  GJC_POLICY_BINDING_V1,
  REVIEW_POLICY_ID_V1,
  REVIEW_POLICY_VERSION,
} from "../../contracts/review-policy-v1/policy.js";

export interface PolicyRepositoryIdentityV1 {
  readonly id: string;
  readonly provider: string;
  readonly externalId: string;
  readonly owner: string;
  readonly name: string;
  readonly defaultBranch: string;
  readonly enabled?: boolean;
  readonly mergeMode?: "auto" | "review_only";
}

export interface PolicyProviderIdentityV1 {
  readonly github?: Readonly<{ readonly apiUrl?: string }>;
}

/** Computes the durable review identity with GitHub config and the canonical GJC policy binding. */
export function policyReviewConfigId(repository: PolicyRepositoryIdentityV1, providers: PolicyProviderIdentityV1 = {}): string {
  const providerConfig = providers.github === undefined ? {} : { github: providers.github };
  return sha256Hex(canonicalizeJson({
    repository: {
      id: repository.id,
      provider: repository.provider,
      externalId: repository.externalId,
      owner: repository.owner,
      name: repository.name,
      defaultBranch: repository.defaultBranch,
      enabled: repository.enabled !== false,
      mergeMode: repository.mergeMode ?? "auto",
    },
    providers: providerConfig,
    executionPolicy: {
      policyBinding: GJC_POLICY_BINDING_V1,
      policyBindingDigest: GJC_POLICY_BINDING_DIGEST_V1,
      reviewPolicyId: REVIEW_POLICY_ID_V1,
      reviewPolicyVersion: REVIEW_POLICY_VERSION,
    },
  } as unknown as JsonValue));
}
