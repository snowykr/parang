import type { CiPolicyResult, CiProofFields, CiRollupState } from "../../src/storage/repository-types.js";

/** Minimal check shape accepted by the CI evaluator and its fingerprint. */
export type CiCheckFixture = Readonly<{
  name: string;
  state: string;
  bucket: string;
  link?: string | null;
  workflow?: string | null;
  running?: boolean;
  needsHuman?: boolean;
}>;

/**
 * Check observation carrying GitHub's raw rollup state as non-enumerable
 * metadata, matching the gateway's array contract.
 */
export type CiRollupChecks<T extends CiCheckFixture = never> = readonly T[] & {
  readonly rollupState?: CiRollupState;
};

/** Explicitly attaches one scenario's raw GitHub rollup state to observed checks. */
export function ciRollupChecks<T extends CiCheckFixture = never>(
  rollupState: CiRollupState,
  checks: readonly T[] = [],
): CiRollupChecks<T> {
  const observation = [...checks];
  Object.defineProperty(observation, "rollupState", {
    value: rollupState,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return Object.freeze(observation);
}

/** Explicit evaluator proof columns for synthetic observations outside the gateway. */
export function ciProof(rollupState: CiRollupState, ciPolicyResult: CiPolicyResult): CiProofFields {
  return { ciEvaluatorVersion: 1, rollupState, ciPolicyResult };
}
