import type { CredentialRankingMode } from "@gajae-code/ai/core";

/**
 * Every `auth.credentialRankingMode` value the pinned SDK accepts.
 *
 * The pinned SDK is the only authority: `resolveStartupAuthConfig` reduces the
 * nested config value and `GJC_CREDENTIAL_RANKING_MODE` through one literal
 * check and defaults to `balanced`. The host broker (validating the snapshot
 * its child resolved) and the mounted provider view (deciding whether the
 * value may be copied into a review) must therefore accept exactly that set —
 * neither may keep a private copy of it.
 *
 * Drift is impossible without a failure here: `satisfies` rejects a mode the
 * SDK does not accept, {@link CredentialRankingModesCoverSdk} rejects a mode the
 * SDK adds, and `test/sdk-contract-drift.test.ts` re-reads the installed SDK's
 * own declaration and parser and fails when the two sets diverge in either
 * direction.
 */
export const CREDENTIAL_RANKING_MODES = [
  "balanced",
  "earliest-reset",
] as const satisfies readonly CredentialRankingMode[];

/** Compile-time gate: a ranking mode the pinned SDK adds fails `tsc` here. */
export type CredentialRankingModesCoverSdk = AssertSingleLine<
  Exclude<CredentialRankingMode, (typeof CREDENTIAL_RANKING_MODES)[number]>
>;

type AssertSingleLine<Missing extends never> = Missing;

export type ReviewCredentialRankingMode = (typeof CREDENTIAL_RANKING_MODES)[number];

/** Accepts a value only when the pinned SDK accepts it. */
export function parseCredentialRankingMode(value: unknown): ReviewCredentialRankingMode | undefined {
  return CREDENTIAL_RANKING_MODES.includes(value as ReviewCredentialRankingMode)
    ? (value as ReviewCredentialRankingMode)
    : undefined;
}
