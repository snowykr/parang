import { canonicalizeJson, sha256Hex, type JsonValue } from "../contracts/canonical.js";
import {
  GJC_DIRECT_LUNAMAXXING_SELECTOR_V1,
  GJC_LUNAMAXXING_EQUIVALENCE_V1,
  GJC_MODEL_PRESET_V1,
  GJC_PROMPT_POLICY_DIGEST_V1,
  GJC_REVIEW_EXECUTION_POLICY_VERSION,
  GJC_ROUTE_SPECS_V1,
  GJC_SDK_BUILD_V1,
  GJC_SDK_PACKAGE_V1,
  GJC_SDK_VERSION_V1,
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

/** Computes the durable review identity with GitHub config and without a self-referential policy ID. */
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
      version: GJC_REVIEW_EXECUTION_POLICY_VERSION,
      // Source-profile reference only; direct execution is pinned below.
      modelPreset: GJC_MODEL_PRESET_V1,
      directExecutorSelector: GJC_DIRECT_LUNAMAXXING_SELECTOR_V1,
      lunamaxxingEquivalence: GJC_LUNAMAXXING_EQUIVALENCE_V1,
      routes: GJC_ROUTE_SPECS_V1,
      sdkPackage: GJC_SDK_PACKAGE_V1,
      sdkVersion: GJC_SDK_VERSION_V1,
      sdkBuild: GJC_SDK_BUILD_V1,
      promptPolicyDigest: GJC_PROMPT_POLICY_DIGEST_V1,
    },
  } as unknown as JsonValue));
}
