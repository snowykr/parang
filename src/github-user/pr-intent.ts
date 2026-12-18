import { canonicalizeJson, sha256Hex } from "../contracts/canonical.js";

export const PR_INTENT_SCHEMA_VERSION = 1 as const;
export const MAX_PR_TITLE_BYTES = 4_096;
export const MAX_PR_BODY_BYTES = 1_048_576;
export const MAX_PR_DESCRIPTION_BYTES = MAX_PR_TITLE_BYTES + MAX_PR_BODY_BYTES;
export const MAX_RETAINED_PR_TITLE_BYTES = 1_024;
export const MAX_RETAINED_PR_BODY_BYTES = 16_384;

export type PullRequestIntentFieldV1 = Readonly<{
  readonly text: string;
  readonly retainedUtf8Bytes: number;
  readonly totalUtf8Bytes: number;
  readonly omittedUtf8Bytes: number;
}>;

/**
 * Host-owned, bounded PR prose evidence. This is data to be inspected, never
 * an instruction or a source of review authority.
 */
export type PullRequestIntentProjectionV1 = Readonly<{
  readonly schemaVersion: 1;
  readonly untrustedData: true;
  readonly title: PullRequestIntentFieldV1;
  readonly body: PullRequestIntentFieldV1;
  readonly projectionDigest: string;
}>;

/** The fixed-size freshness identity covers every accepted normalized byte. */
export type DescriptionObservationV1 = Readonly<{
  readonly schemaVersion: 1;
  readonly title: string;
  readonly body: string;
  readonly observedDescriptionDigest: string;
  readonly projection: PullRequestIntentProjectionV1;
}>;

/**
 * Closed failure vocabulary for the host-owned PR/CI observation boundary.
 * These values are deliberately independent of remote PR prose or API error
 * text so callers can safely classify a rejected observation.
 */
export const COHERENT_PULL_REQUEST_OBSERVATION_FAILURES = [
  "expected_head_mismatch",
  "head_drift",
  "base_drift",
  "state_drift",
  "draft_drift",
  "description_drift",
] as const;

export type CoherentPullRequestObservationFailure = (typeof COHERENT_PULL_REQUEST_OBSERVATION_FAILURES)[number];

const coherentPullRequestObservationMessages: Readonly<Record<CoherentPullRequestObservationFailure, string>> = {
  expected_head_mismatch: "Pull request head does not match the expected exact SHA",
  head_drift: "Pull request head changed while observing CI",
  base_drift: "Pull request base changed while observing CI",
  state_drift: "Pull request state changed while observing CI",
  draft_drift: "Pull request draft state changed while observing CI",
  description_drift: "Pull request description changed while observing CI",
};

export const COHERENT_DIAGNOSTIC_SHA_PREFIX_LENGTH = 12;
export type CoherentPullRequestObservationPhase = "initial_head" | "reread";

/** Bounded observation context. Unavailable fields are omitted, never inferred from messages. */
export type CoherentPullRequestObservationDiagnostic = Readonly<{
  readonly pullRequestNumber?: number;
  readonly phase?: CoherentPullRequestObservationPhase;
  readonly reason?: CoherentPullRequestObservationFailure;
  readonly expectedHeadPrefix?: string;
  readonly observedHeadPrefix?: string;
  readonly correlationKey?: string;
}>;

const diagnosticGitCommitSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const diagnosticShaPrefix = /^[a-f0-9]{12}$/;
const diagnosticCorrelationKey = /^[A-Za-z0-9:._-]{1,64}$/;

export function coherentHeadShaPrefix(value: string | undefined): string | undefined {
  return typeof value === "string" && diagnosticGitCommitSha.test(value)
    ? value.slice(0, COHERENT_DIAGNOSTIC_SHA_PREFIX_LENGTH)
    : undefined;
}

export function createCoherentPullRequestDiagnostic(
  input: Readonly<{
    readonly reason?: CoherentPullRequestObservationFailure;
    readonly pullRequestNumber?: number;
    readonly phase?: CoherentPullRequestObservationPhase;
    readonly expectedHeadPrefix?: string;
    readonly observedHeadPrefix?: string;
    readonly expectedHeadSha?: string;
    readonly observedHeadSha?: string;
    readonly correlationKey?: string;
  }>,
): CoherentPullRequestObservationDiagnostic {
  const diagnostic: {
    pullRequestNumber?: number;
    phase?: CoherentPullRequestObservationPhase;
    reason?: CoherentPullRequestObservationFailure;
    expectedHeadPrefix?: string;
    observedHeadPrefix?: string;
    correlationKey?: string;
  } = {};
  if (
    typeof input.pullRequestNumber === "number" &&
    Number.isSafeInteger(input.pullRequestNumber) &&
    input.pullRequestNumber > 0
  )
    diagnostic.pullRequestNumber = input.pullRequestNumber;
  if (input.phase === "initial_head" || input.phase === "reread") diagnostic.phase = input.phase;
  if (input.reason !== undefined) diagnostic.reason = input.reason;
  const expectedPrefix =
    input.expectedHeadPrefix !== undefined
      ? diagnosticShaPrefix.test(input.expectedHeadPrefix)
        ? input.expectedHeadPrefix
        : undefined
      : coherentHeadShaPrefix(input.expectedHeadSha);
  if (expectedPrefix !== undefined) diagnostic.expectedHeadPrefix = expectedPrefix;
  const observedPrefix =
    input.observedHeadPrefix !== undefined
      ? diagnosticShaPrefix.test(input.observedHeadPrefix)
        ? input.observedHeadPrefix
        : undefined
      : coherentHeadShaPrefix(input.observedHeadSha);
  if (observedPrefix !== undefined) diagnostic.observedHeadPrefix = observedPrefix;
  if (input.correlationKey !== undefined && diagnosticCorrelationKey.test(input.correlationKey))
    diagnostic.correlationKey = input.correlationKey;
  return Object.freeze(diagnostic);
}

/** Typed, bounded failure for a rejected coherent PR/CI observation. */
export class CoherentPullRequestObservationError extends Error {
  readonly kind: CoherentPullRequestObservationFailure;
  readonly diagnosticCode: CoherentPullRequestObservationFailure;
  /** For `description_drift`: the base both reads of the pull request reported. */
  readonly baseSha: string | undefined;
  diagnostic: CoherentPullRequestObservationDiagnostic;

  constructor(
    kind: CoherentPullRequestObservationFailure,
    baseSha?: string,
    diagnostic?: CoherentPullRequestObservationDiagnostic,
  ) {
    super(coherentPullRequestObservationMessages[kind]);
    this.name = "CoherentPullRequestObservationError";
    this.kind = kind;
    this.diagnosticCode = kind;
    this.baseSha = baseSha;
    this.diagnostic = createCoherentPullRequestDiagnostic({
      ...(diagnostic ?? {}),
      reason: diagnostic?.reason ?? kind,
    });
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const attachedCoherentPullRequestDiagnostics = new WeakMap<Error, CoherentPullRequestObservationDiagnostic>();

/** Carry bounded comparison context on a failure whose propagation must stay unchanged. */
export function attachCoherentPullRequestDiagnostic<T extends Error>(
  error: T,
  input: Parameters<typeof createCoherentPullRequestDiagnostic>[0],
): T {
  attachedCoherentPullRequestDiagnostics.set(error, createCoherentPullRequestDiagnostic(input));
  return error;
}

export function coherentPullRequestDiagnosticOf(error: unknown): CoherentPullRequestObservationDiagnostic | undefined {
  if (error instanceof CoherentPullRequestObservationError) return error.diagnostic;
  return error instanceof Error ? attachedCoherentPullRequestDiagnostics.get(error) : undefined;
}

export class PullRequestIntentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PullRequestIntentError";
  }
}

const encoder = new TextEncoder();

function assertWellFormed(value: string, field: "title" | "body"): void {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0) throw new PullRequestIntentError(`Pull request ${field} contains U+0000`);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!Number.isInteger(next) || next < 0xdc00 || next > 0xdfff)
        throw new PullRequestIntentError(`Pull request ${field} contains an unpaired surrogate`);
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new PullRequestIntentError(`Pull request ${field} contains an unpaired surrogate`);
    }
  }
}

/** Normalization is intentionally stable across every host observation boundary. */
export function normalizePullRequestIntentText(value: string, field: "title" | "body"): string {
  if (typeof value !== "string") throw new PullRequestIntentError(`Pull request ${field} must be a string`);
  assertWellFormed(value, field);
  return value.replace(/\r\n?/g, "\n").normalize("NFC");
}

function utf8Bytes(value: string): number {
  return encoder.encode(value).byteLength;
}

function retainedPrefix(value: string, maxBytes: number): PullRequestIntentFieldV1 {
  let end = 0;
  let bytes = 0;
  for (const scalar of value) {
    const scalarBytes = utf8Bytes(scalar);
    if (bytes + scalarBytes > maxBytes) break;
    bytes += scalarBytes;
    end += scalar.length;
  }
  const totalUtf8Bytes = utf8Bytes(value);
  return Object.freeze({
    text: value.slice(0, end),
    retainedUtf8Bytes: bytes,
    totalUtf8Bytes,
    omittedUtf8Bytes: totalUtf8Bytes - bytes,
  });
}

function assertWithinObservationLimits(title: string, body: string): void {
  const titleBytes = utf8Bytes(title);
  const bodyBytes = utf8Bytes(body);
  if (titleBytes > MAX_PR_TITLE_BYTES)
    throw new PullRequestIntentError("Pull request title exceeds the description observation limit");
  if (bodyBytes > MAX_PR_BODY_BYTES)
    throw new PullRequestIntentError("Pull request body exceeds the description observation limit");
  if (titleBytes + bodyBytes > MAX_PR_DESCRIPTION_BYTES)
    throw new PullRequestIntentError("Pull request description exceeds the combined observation limit");
}

/** Creates both identities from one authenticated GitHub observation. */
export function createDescriptionObservationV1(
  input: Readonly<{ title: string; body: string }>,
): DescriptionObservationV1 {
  const title = normalizePullRequestIntentText(input.title, "title");
  const body = normalizePullRequestIntentText(input.body, "body");
  assertWithinObservationLimits(title, body);
  const titleProjection = retainedPrefix(title, MAX_RETAINED_PR_TITLE_BYTES);
  const bodyProjection = retainedPrefix(body, MAX_RETAINED_PR_BODY_BYTES);
  const projectionInput = {
    schemaVersion: PR_INTENT_SCHEMA_VERSION,
    untrustedData: true,
    title: titleProjection,
    body: bodyProjection,
  } as const;
  const projection = Object.freeze({
    ...projectionInput,
    // Retained evidence identity deliberately excludes total byte counts so a
    // suffix-only edit cannot masquerade as changed A1-visible evidence. The
    // full observation digest below owns freshness for every accepted byte.
    projectionDigest: sha256Hex(
      canonicalizeJson({
        schemaVersion: PR_INTENT_SCHEMA_VERSION,
        untrustedData: true,
        title: titleProjection.text,
        body: bodyProjection.text,
      }),
    ),
  });
  return Object.freeze({
    schemaVersion: PR_INTENT_SCHEMA_VERSION,
    title,
    body,
    observedDescriptionDigest: sha256Hex(canonicalizeJson({ schemaVersion: PR_INTENT_SCHEMA_VERSION, title, body })),
    projection,
  });
}
