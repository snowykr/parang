import { canonicalizeJson, sha256Hex, type JsonValue } from "../contracts/canonical.js";
import { resolveGjcPreset } from "../config/gjc-preset.js";
import {
  controllerPolicyBindingV1,
  controllerPolicyDigestV1,
  REVIEW_CONTROLLER_PROTOCOL_V1,
} from "../../contracts/review-controller-v1/contract.js";

export interface PolicyRepositoryIdentityV1 {
  readonly id: string;
  readonly provider: string;
  readonly externalId: string;
  readonly owner: string;
  readonly name: string;
  readonly defaultBranch: string;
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

/** Computes the durable identity from repository configuration and controller policy. */
export function policyReviewConfigId(
  repository: PolicyRepositoryIdentityV1,
  providers: PolicyProviderIdentityV1 = {},
  preset: string | undefined = undefined,
): string {
  const providerConfig = providers.github === undefined ? {} : { github: providers.github };
  const effectivePreset = resolveGjcPreset(preset);
  const policyBinding = controllerPolicyBindingV1(effectivePreset);
  return sha256Hex(canonicalizeJson({
    repository: {
      id: repository.id,
      provider: repository.provider,
      externalId: repository.externalId,
      owner: repository.owner,
      name: repository.name,
      defaultBranch: repository.defaultBranch,
      enabled: repository.enabled !== false,
      requirePassedCi: repository.requirePassedCi !== false,
      requiredCiChecks: repository.requiredCiChecks ?? [],
      commentOnSelfReview: repository.commentOnSelfReview !== false,
      ciSource: repository.ciSource ?? "rest_check_runs",
    },
    providers: providerConfig,
    controllerPolicy: {
      protocol: REVIEW_CONTROLLER_PROTOCOL_V1,
      effectivePreset,
      policyBinding,
      policyBindingDigest: controllerPolicyDigestV1(effectivePreset),
    },
  } as unknown as JsonValue));
}
