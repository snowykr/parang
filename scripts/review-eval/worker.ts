/**
 * Single-run worker for the non-publishing review comparison harness (#442 / #272).
 *
 * Each invocation loads the review session, parser, citation validator and
 * renderer from one explicit policy checkout and executes one review against one
 * isolated Git fixture. It never publishes, never calls GitHub, and never sees
 * fixture labels: only the bounded model input built from PR prose, SHAs and
 * repository identity reaches the review session.
 *
 * Baseline and candidate checkouts may have different schema versions (v1 or
 * v2), so parsing, evidence validation and rendering are always loaded from the
 * selected checkout rather than mixed with this file's checkout.
 */
import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  openSync,
  writeSync,
} from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { canonicalizeJson, type JsonValue, sha256Hex } from "../../src/contracts/canonical.js";
import { REVIEW_ATTRIBUTION_BUDGET } from "../../src/review/change-inventory.js";
import { BUN_UNTRUSTED_CWD_ARGS } from "../../src/runtime/bun-untrusted-cwd.js";
import type { GjcReviewFailureKind } from "../../src/runtime/gjc-review-session.js";
import { bunCommandRunner } from "../../src/runtime/production-command.js";
import { redactCredentialMaterial } from "../../src/review/renderer.js";
import {
  createEvaluationDiagnosticCheckpoint,
  parseEvaluationDiagnostics,
  unknownEvaluationDiagnostics,
  type EvaluationDiagnosticSessionOptions,
  type EvaluationRunDiagnostics,
} from "./diagnostics.js";
import type { RunStatus } from "./scoring.js";

export const REVIEW_EVAL_WORKER_PROTOCOL = "parang-review-eval-worker-v1" as const;
export const EVALUATION_UNDRAINED_ERROR_CODE = "command_undrained" as const;
export const EVALUATION_SESSION_MARKER_NAME = ".review-session-spawned" as const;

export function isUndrainedEvaluationError(error: unknown): boolean {
  return error instanceof Error && error.name === "UndrainedCommandError";
}

/** Environment names the evaluation worker and review session may receive. Never provider or GitHub secrets. */
export const EVALUATION_ENVIRONMENT_NAMES = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "GJC_OPENAI_CODE_WEB_SEARCH_MODEL",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
] as const;

export type EvaluationEnvironment = Readonly<Record<string, string | undefined>>;

export function sanitizeEvaluationEnvironment(source?: EvaluationEnvironment): Record<string, string> {
  const input = source ?? process.env;
  const output: Record<string, string> = {};
  for (const name of EVALUATION_ENVIRONMENT_NAMES) {
    const value = input[name];
    if (typeof value === "string" && value.length > 0) output[name] = value;
  }
  return output;
}

const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const FAILURE_KIND_VALUES = [
  "unknown",
  "review_adjudication_error",
  "attribution_gate_error",
  "review_critic_evidence_error",
  "change_inventory_error",
  "review_execution_error",
] as const satisfies readonly GjcReviewFailureKind[];

function normalizeFailureKind(value: unknown): GjcReviewFailureKind | undefined {
  if (value === undefined) return undefined;
  return typeof value === "string" && (FAILURE_KIND_VALUES as readonly string[]).includes(value)
    ? (value as GjcReviewFailureKind)
    : "unknown";
}

function sessionFailureKind(error: unknown): GjcReviewFailureKind | undefined {
  if (!(error instanceof Error) || error.name !== "GjcReviewSessionExitError") return undefined;
  return normalizeFailureKind((error as { readonly failureKind?: unknown }).failureKind) ?? "unknown";
}

export const EVALUATION_MODEL_INPUT_KEYS = [
  "fixtureId",
  "repositoryId",
  "repositoryPath",
  "title",
  "body",
  "baseSha",
  "headSha",
  "mergeBaseSha",
] as const;

/**
 * The complete model-visible fixture identity. It deliberately contains only
 * opaque ids, the isolated checkout path, PR prose and SHAs; fixture labels,
 * pair ids, variants and changed-range expectations are never part of it.
 */
export interface EvaluationModelInput {
  readonly fixtureId: string;
  readonly repositoryId: string;
  readonly repositoryPath: string;
  readonly title: string;
  readonly body: string;
  readonly baseSha: string;
  readonly headSha: string;
  readonly mergeBaseSha: string;
}

export const EVALUATION_POLICY_MODES = ["v4/off", "v4/equivalence-v1"] as const;
export type EvaluationPolicyMode = (typeof EVALUATION_POLICY_MODES)[number];

const RUNTIME_DIGEST_PATTERN = /^[0-9a-f]{64}$/;

export interface EvaluationPolicyIdentity {
  readonly runtimeDigest?: string;
  readonly policyMode?: EvaluationPolicyMode;
}

export interface EvaluationPolicyTarget {
  readonly policySha: string;
  readonly checkout: string;
  readonly policyDigest?: string;
}

export interface EvaluationWorkerBaseRequest {
  readonly protocol: typeof REVIEW_EVAL_WORKER_PROTOCOL;
  readonly policy: EvaluationPolicyTarget;
  readonly agentDir: string;
  readonly preset: string;
  readonly evaluationRoot: string;
  readonly temporaryRoot: string;
  readonly environment: EvaluationEnvironment;
  readonly requiresCredential: boolean;
  readonly deadlineAt?: number;
}

export interface EvaluationPreflightRequest extends EvaluationWorkerBaseRequest {
  readonly action: "preflight";
}

export interface EvaluationReviewRequest extends EvaluationWorkerBaseRequest {
  readonly action: "review";
  readonly modelInput: EvaluationModelInput;
  /**
   * True when the host already validated the model profile and credential
   * source before dispatching this run. Direct callers leave it false.
   */
  readonly credentialChecked: boolean;
}

export type EvaluationWorkerRequest = EvaluationPreflightRequest | EvaluationReviewRequest;

export interface EvaluationPreflightResponse extends EvaluationPolicyIdentity {
  readonly protocol: typeof REVIEW_EVAL_WORKER_PROTOCOL;
  readonly action: "preflight";
  readonly policySha: string;
  readonly status: "ready" | "failed";
  readonly errorCode?: string;
  readonly error?: string;
  readonly resolvedPreset?: string;
  readonly credentialChecked?: boolean;
}

export const EVALUATION_UNKNOWN_USAGE = "unknown" as const;
export type EvaluationUsage = typeof EVALUATION_UNKNOWN_USAGE | Readonly<Record<string, number>>;

export interface EvaluationReviewWorkerResponse extends EvaluationPolicyIdentity {
  readonly protocol: typeof REVIEW_EVAL_WORKER_PROTOCOL;
  readonly action: "review";
  readonly policySha: string;
  readonly fixtureId: string;
  readonly repositoryId: string;
  readonly mergeBaseSha: string;
  readonly status: RunStatus;
  readonly errorCode?: string;
  readonly failureKind?: GjcReviewFailureKind;
  readonly error?: string;
  readonly analysis: unknown | null;
  readonly renderedReview: string | null;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  /** Actual session usage when the policy/SDK supplies it; never estimated from output bytes. */
  readonly usage?: EvaluationUsage;
  readonly durationMs: number;
  /** Bounded fixed-schema execution diagnostics; absent only in legacy responses. */
  readonly diagnostics?: EvaluationRunDiagnostics;
}

export type EvaluationWorkerResponse = EvaluationPreflightResponse | EvaluationReviewWorkerResponse;

export class EvaluationRequestError extends TypeError {
  override readonly name = "EvaluationRequestError";
}

export class EvaluationWorkerFailure extends Error {
  override readonly name = "EvaluationWorkerFailure";
  readonly failureKind?: GjcReviewFailureKind;

  constructor(
    readonly errorCode: string,
    message: string,
    failureKind?: GjcReviewFailureKind,
  ) {
    super(message);
    const normalized = normalizeFailureKind(failureKind);
    if (normalized !== undefined) this.failureKind = normalized;
  }
}

export function redactEvaluationError(error: unknown): string {
  const name = error instanceof Error && error.name.length > 0 ? error.name.slice(0, 64) : "Error";
  const message = error instanceof Error && typeof error.message === "string" ? error.message : "";
  const clean = redactCredentialMaterial(message)
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .trim();
  const text = clean.length > 0 ? `${name}: ${clean}` : name;
  return text.length <= 512 ? text : `${text.slice(0, 508)}...`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const USAGE_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function normalizeEvaluationUsage(value: unknown): EvaluationUsage {
  if (value === EVALUATION_UNKNOWN_USAGE) return EVALUATION_UNKNOWN_USAGE;
  if (!isRecord(value)) return EVALUATION_UNKNOWN_USAGE;
  const usage: Record<string, number> = {};
  let count = 0;
  for (const [key, entry] of Object.entries(value)) {
    if (count >= 64) break;
    if (!USAGE_KEY_PATTERN.test(key)) continue;
    if (typeof entry !== "number" || !Number.isFinite(entry) || entry < 0) continue;
    usage[key] = entry;
    count += 1;
  }
  return count === 0 ? EVALUATION_UNKNOWN_USAGE : usage;
}

export function parseEvaluationUsage(value: unknown): EvaluationUsage {
  return normalizeEvaluationUsage(value);
}

function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function normalizeDescriptionText(value: string, field: "title" | "body"): string {
  if (typeof value !== "string") throw new EvaluationRequestError(`modelInput.${field} must be text`);
  return value.replace(/\r\n?/g, "\n").normalize("NFC");
}

interface DescriptionProjectionField {
  readonly text: string;
  readonly retainedUtf8Bytes: number;
  readonly totalUtf8Bytes: number;
  readonly omittedUtf8Bytes: number;
}

function retainedPrefix(value: string, maxBytes: number): DescriptionProjectionField {
  let end = 0;
  let bytes = 0;
  for (const scalar of value) {
    const scalarBytes = utf8ByteLength(scalar);
    if (bytes + scalarBytes > maxBytes) break;
    bytes += scalarBytes;
    end += scalar.length;
  }
  const totalUtf8Bytes = utf8ByteLength(value);
  return {
    text: value.slice(0, end),
    retainedUtf8Bytes: bytes,
    totalUtf8Bytes,
    omittedUtf8Bytes: totalUtf8Bytes - bytes,
  };
}

export function createEvaluationDescriptionObservation(titleInput: string, bodyInput: string) {
  const title = normalizeDescriptionText(titleInput, "title");
  const body = normalizeDescriptionText(bodyInput, "body");
  const titleField = retainedPrefix(title, 1_024);
  const bodyField = retainedPrefix(body, 16_384);
  return {
    schemaVersion: 1 as const,
    title,
    body,
    observedDescriptionDigest: sha256Hex(
      canonicalizeJson({ schemaVersion: 1, title, body } as unknown as JsonValue),
    ),
    projection: {
      schemaVersion: 1 as const,
      untrustedData: true as const,
      title: titleField,
      body: bodyField,
      projectionDigest: sha256Hex(
        canonicalizeJson({
          schemaVersion: 1,
          untrustedData: true,
          title: titleField.text,
          body: bodyField.text,
        } as unknown as JsonValue),
      ),
    },
  };
}

/** Host-owned read-only context matching the production review stdin shape. */
export function buildEvaluationReadonlyContext(modelInput: EvaluationModelInput): string {
  const description = createEvaluationDescriptionObservation(modelInput.title, modelInput.body);
  return canonicalizeJson({
    repository: { id: modelInput.repositoryId },
    pullRequest: {
      number: 1,
      headRefOid: modelInput.headSha,
      baseRefOid: modelInput.baseSha,
      mergeBaseOid: modelInput.mergeBaseSha,
      baseRefName: "main",
      authorLogin: "eval-fixture",
      requestedReviewers: [],
      state: "OPEN",
      isDraft: false,
      mergeable: "UNKNOWN",
    },
    description: {
      schemaVersion: description.schemaVersion,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projection: description.projection,
    },
  } as unknown as JsonValue);
}

export function evaluationPullRequestUrl(modelInput: Pick<EvaluationModelInput, "repositoryId">): string {
  return `https://review-eval.invalid/${encodeURIComponent(modelInput.repositoryId)}/pull/1`;
}

export function evaluationEvidenceDigest(modelInput: EvaluationModelInput): string {
  return sha256Hex(
    canonicalizeJson({
      protocol: REVIEW_EVAL_WORKER_PROTOCOL,
      fixtureId: modelInput.fixtureId,
      repositoryId: modelInput.repositoryId,
      mergeBaseSha: modelInput.mergeBaseSha,
      baseSha: modelInput.baseSha,
      headSha: modelInput.headSha,
    } as unknown as JsonValue),
  );
}

export function evaluationReviewMarker(policySha: string, modelInput: EvaluationModelInput): string {
  const digest = sha256Hex(
    canonicalizeJson({
      policySha,
      fixtureId: modelInput.fixtureId,
      repositoryId: modelInput.repositoryId,
      mergeBaseSha: modelInput.mergeBaseSha,
      baseSha: modelInput.baseSha,
      headSha: modelInput.headSha,
    } as unknown as JsonValue),
  );
  return `review-eval-${digest.slice(0, 32)}`;
}

// ---------------------------------------------------------------------------
// Request and response validation

function requireString(value: unknown, path: string, maximum = 1_028): string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maximum)
    throw new EvaluationRequestError(`${path} must be a non-empty string`);
  return value;
}

function requireIdentifier(value: unknown, path: string): string {
  const text = requireString(value, path, 128);
  if (!SAFE_ID_PATTERN.test(text)) throw new EvaluationRequestError(`${path} must be a safe identifier`);
  return text;
}

function requireNormalizedAbsolute(value: unknown, path: string): string {
  const text = requireString(value, path, 4_096);
  if (!isAbsolute(text) || resolve(text) !== text)
    throw new EvaluationRequestError(`${path} must be an absolute normalized path`);
  return text;
}

function requireCommitSha(value: unknown, path: string): string {
  const text = requireString(value, path, 64);
  if (!SHA_PATTERN.test(text)) throw new EvaluationRequestError(`${path} must be a full lowercase Git commit SHA`);
  return text;
}

function parseModelInputShape(value: unknown): EvaluationModelInput {
  if (!isRecord(value)) throw new EvaluationRequestError("modelInput must be an object");
  const allowed = new Set<string>(EVALUATION_MODEL_INPUT_KEYS);
  for (const key of Object.keys(value))
    if (!allowed.has(key)) throw new EvaluationRequestError(`modelInput contains unexpected field: ${key}`);
  for (const key of EVALUATION_MODEL_INPUT_KEYS)
    if (!Object.hasOwn(value, key)) throw new EvaluationRequestError(`modelInput is missing ${key}`);
  const fixtureId = requireIdentifier(value.fixtureId, "modelInput.fixtureId");
  const repositoryId = requireIdentifier(value.repositoryId, "modelInput.repositoryId");
  const repositoryPath = requireNormalizedAbsolute(value.repositoryPath, "modelInput.repositoryPath");
  const title = requireString(value.title, "modelInput.title", 4_096);
  if (typeof value.body !== "string" || value.body.length > 1_048_576)
    throw new EvaluationRequestError("modelInput.body must be a bounded string");
  const baseSha = requireCommitSha(value.baseSha, "modelInput.baseSha");
  const headSha = requireCommitSha(value.headSha, "modelInput.headSha");
  const mergeBaseSha = requireCommitSha(value.mergeBaseSha, "modelInput.mergeBaseSha");
  return { fixtureId, repositoryId, repositoryPath, title, body: value.body, baseSha, headSha, mergeBaseSha };
}

function parsePolicyTarget(value: unknown): EvaluationPolicyTarget {
  if (!isRecord(value)) throw new EvaluationRequestError("policy must be an object");
  for (const key of Object.keys(value))
    if (key !== "policySha" && key !== "checkout" && key !== "policyDigest")
      throw new EvaluationRequestError(`policy contains unexpected field: ${key}`);
  const policyDigest =
    value.policyDigest === undefined ? undefined : requireCommitSha(value.policyDigest, "policy.policyDigest");
  return {
    policySha: requireIdentifier(value.policySha, "policy.policySha"),
    checkout: requireNormalizedAbsolute(value.checkout, "policy.checkout"),
    ...(policyDigest === undefined ? {} : { policyDigest }),
  };
}

function parseEnvironment(value: unknown): EvaluationEnvironment {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new EvaluationRequestError("environment must be an object");
  for (const [key, entry] of Object.entries(value))
    if (entry !== undefined && typeof entry !== "string")
      throw new EvaluationRequestError(`environment.${key} must be a string`);
  return sanitizeEvaluationEnvironment(value as unknown as EvaluationEnvironment);
}

function parseBaseRequest(record: Record<string, unknown>): EvaluationWorkerBaseRequest {
  if (record.protocol !== REVIEW_EVAL_WORKER_PROTOCOL)
    throw new EvaluationRequestError("Unknown evaluation worker protocol");
  const policy = parsePolicyTarget(record.policy);
  const agentDir = requireNormalizedAbsolute(record.agentDir, "agentDir");
  const preset = requireString(record.preset, "preset", 256);
  const evaluationRoot = requireNormalizedAbsolute(record.evaluationRoot, "evaluationRoot");
  const temporaryRoot = requireNormalizedAbsolute(record.temporaryRoot, "temporaryRoot");
  if (typeof record.requiresCredential !== "boolean")
    throw new EvaluationRequestError("requiresCredential must be a boolean");
  let deadlineAt: number | undefined;
  if (record.deadlineAt !== undefined) {
    if (typeof record.deadlineAt !== "number" || !Number.isFinite(record.deadlineAt))
      throw new EvaluationRequestError("deadlineAt must be a finite Unix millisecond timestamp");
    deadlineAt = record.deadlineAt;
  }
  return {
    protocol: REVIEW_EVAL_WORKER_PROTOCOL,
    policy,
    agentDir,
    preset,
    evaluationRoot,
    temporaryRoot,
    environment: parseEnvironment(record.environment),
    requiresCredential: record.requiresCredential,
    ...(deadlineAt === undefined ? {} : { deadlineAt }),
  };
}

export function parseEvaluationWorkerRequest(raw: unknown): EvaluationWorkerRequest {
  if (!isRecord(raw)) throw new EvaluationRequestError("Evaluation worker request must be an object");
  if (raw.action !== "preflight" && raw.action !== "review")
    throw new EvaluationRequestError("Evaluation worker request action must be preflight or review");
  const allowed = new Set([
    "protocol",
    "action",
    "policy",
    "agentDir",
    "preset",
    "evaluationRoot",
    "temporaryRoot",
    "environment",
    "requiresCredential",
    "deadlineAt",
    ...(raw.action === "review" ? ["modelInput", "credentialChecked"] : []),
  ]);
  for (const key of Object.keys(raw))
    if (!allowed.has(key)) throw new EvaluationRequestError(`Evaluation worker request contains unexpected field: ${key}`);
  const base = parseBaseRequest(raw);
  if (raw.action === "preflight") {
    const request: EvaluationPreflightRequest = { ...base, action: "preflight" };
    return request;
  }
  if (typeof raw.credentialChecked !== "boolean")
    throw new EvaluationRequestError("credentialChecked must be a boolean");
  const request: EvaluationReviewRequest = {
    ...base,
    action: "review",
    modelInput: parseModelInputShape(raw.modelInput),
    credentialChecked: raw.credentialChecked,
  };
  return request;
}

const RUN_STATUSES: readonly RunStatus[] = ["completed", "failed", "timeout", "cancelled"];

function optionalString(record: Record<string, unknown>, key: string, maximum = 1_024): string | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > maximum)
    throw new EvaluationRequestError(`Evaluation worker response ${key} must be a bounded string`);
  return value;
}

function optionalFailureKind(record: Record<string, unknown>): GjcReviewFailureKind | undefined {
  const value = record.failureKind;
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !(FAILURE_KIND_VALUES as readonly string[]).includes(value))
    throw new EvaluationRequestError("Evaluation worker response failureKind must be a fixed failure kind");
  return value as GjcReviewFailureKind;
}

function optionalRuntimeDigest(record: Record<string, unknown>): string | undefined {
  const value = record.runtimeDigest;
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !RUNTIME_DIGEST_PATTERN.test(value))
    throw new EvaluationRequestError(
      "Evaluation worker response runtimeDigest must be a lowercase SHA-256 digest",
    );
  return value;
}

function optionalPolicyMode(record: Record<string, unknown>): EvaluationPolicyMode | undefined {
  const value = record.policyMode;
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !(EVALUATION_POLICY_MODES as readonly string[]).includes(value))
    throw new EvaluationRequestError(
      "Evaluation worker response policyMode must be a fixed review policy mode",
    );
  return value as EvaluationPolicyMode;
}

export function parseEvaluationWorkerResponse(value: unknown): EvaluationWorkerResponse {
  if (!isRecord(value) || value.protocol !== REVIEW_EVAL_WORKER_PROTOCOL)
    throw new EvaluationRequestError("Invalid evaluation worker response protocol");
  if (value.action === "preflight") {
    const policySha = requireString(value.policySha, "preflight.policySha", 128);
    if (value.status !== "ready" && value.status !== "failed")
      throw new EvaluationRequestError("Invalid evaluation preflight status");
    const errorCode = optionalString(value, "errorCode", 128);
    const error = optionalString(value, "error", 1_024);
    const resolvedPreset = optionalString(value, "resolvedPreset", 256);
    if (value.credentialChecked !== undefined && typeof value.credentialChecked !== "boolean")
      throw new EvaluationRequestError("Invalid preflight credentialChecked");
    const runtimeDigest = optionalRuntimeDigest(value);
    const policyMode = optionalPolicyMode(value);
    return {
      protocol: REVIEW_EVAL_WORKER_PROTOCOL,
      action: "preflight",
      policySha,
      status: value.status,
      ...(errorCode === undefined ? {} : { errorCode }),
      ...(error === undefined ? {} : { error }),
      ...(resolvedPreset === undefined ? {} : { resolvedPreset }),
      ...(value.credentialChecked === undefined ? {} : { credentialChecked: value.credentialChecked }),
      ...(runtimeDigest === undefined ? {} : { runtimeDigest }),
      ...(policyMode === undefined ? {} : { policyMode }),
    };
  }
  if (value.action !== "review") throw new EvaluationRequestError("Invalid evaluation worker response action");
  const status = value.status;
  if (typeof status !== "string" || !(RUN_STATUSES as readonly string[]).includes(status))
    throw new EvaluationRequestError("Invalid evaluation review status");
  const renderedReview = value.renderedReview;
  if (renderedReview !== null && typeof renderedReview !== "string")
    throw new EvaluationRequestError("Invalid rendered review");
  const rendered = renderedReview as string | null;
  for (const key of ["stdoutBytes", "stderrBytes", "durationMs"] as const)
    if (typeof value[key] !== "number" || !Number.isFinite(value[key]) || value[key] < 0)
      throw new EvaluationRequestError(`Invalid evaluation response ${key}`);
  const errorCode = optionalString(value, "errorCode", 128);
  const failureKind = optionalFailureKind(value);
  const error = optionalString(value, "error", 1_024);
  const diagnostics = value.diagnostics === undefined ? undefined : parseEvaluationDiagnostics(value.diagnostics);
  const runtimeDigest = optionalRuntimeDigest(value);
  const policyMode = optionalPolicyMode(value);
  return {
    protocol: REVIEW_EVAL_WORKER_PROTOCOL,
    action: "review",
    policySha: requireString(value.policySha, "review.policySha", 128),
    fixtureId: requireString(value.fixtureId, "review.fixtureId", 128),
    repositoryId: requireString(value.repositoryId, "review.repositoryId", 128),
    mergeBaseSha: requireCommitSha(value.mergeBaseSha, "review.mergeBaseSha"),
    status: status as RunStatus,
    ...(errorCode === undefined ? {} : { errorCode }),
    ...(failureKind === undefined ? {} : { failureKind }),
    ...(error === undefined ? {} : { error }),
    analysis: value.analysis ?? null,
    renderedReview: rendered,
    stdoutBytes: value.stdoutBytes as number,
    stderrBytes: value.stderrBytes as number,
    usage: parseEvaluationUsage(value.usage),
    durationMs: value.durationMs as number,
    ...(diagnostics === undefined ? {} : { diagnostics }),
    ...(runtimeDigest === undefined ? {} : { runtimeDigest }),
    ...(policyMode === undefined ? {} : { policyMode }),
  };
}

// ---------------------------------------------------------------------------
// Path binding

function containsPath(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix === "" || (!suffix.startsWith("..") && suffix !== ".." && !isAbsolute(suffix));
}

function pathsOverlap(left: string, right: string): boolean {
  return containsPath(left, right) || containsPath(right, left);
}

async function requireRealDirectory(
  input: string,
  label: string,
  errorCode: string,
): Promise<{ readonly path: string; readonly real: string }> {
  if (!isAbsolute(input) || resolve(input) !== input)
    throw new EvaluationWorkerFailure(errorCode, `${label} must be an absolute normalized path`);
  let metadata: Awaited<ReturnType<typeof lstat>>;
  try {
    metadata = await lstat(input);
  } catch {
    throw new EvaluationWorkerFailure(errorCode, `${label} does not exist`);
  }
  if (metadata.isSymbolicLink() || !metadata.isDirectory())
    throw new EvaluationWorkerFailure(errorCode, `${label} must be a real directory, not a symlink`);
  const real = await realpath(input);
  const realMetadata = await lstat(real);
  if (realMetadata.isSymbolicLink() || !realMetadata.isDirectory())
    throw new EvaluationWorkerFailure(errorCode, `${label} must resolve to a real directory`);
  return { path: input, real };
}

async function requirePrivateDirectory(
  input: string,
  label: string,
  errorCode: string,
): Promise<{ readonly path: string; readonly real: string }> {
  const directory = await requireRealDirectory(input, label, errorCode);
  const metadata = await lstat(directory.real);
  const uid = process.getuid?.();
  if ((metadata.mode & 0o077) !== 0 || (uid !== undefined && metadata.uid !== uid))
    throw new EvaluationWorkerFailure(errorCode, `${label} must be a private UID-owned directory`);
  return directory;
}

async function verifyPolicyCheckoutRevision(policy: EvaluationPolicyTarget): Promise<void> {
  const checkout = await requireRealDirectory(policy.checkout, "policy checkout", "policy_checkout_invalid");
  const gitMetadata = await lstat(join(checkout.real, ".git")).catch(() => undefined);
  if (gitMetadata === undefined && !SHA_PATTERN.test(policy.policySha) && policy.policyDigest === undefined) return;
  if (gitMetadata === undefined)
    throw new EvaluationWorkerFailure(
      "policy_checkout_invalid",
      "Policy checkout requires a Git revision for the requested policy identity",
    );
  let head: string;
  try {
    head = git(checkout.real, ["rev-parse", "HEAD"]).toLowerCase();
  } catch {
    throw new EvaluationWorkerFailure("policy_checkout_invalid", "Policy checkout Git HEAD is not readable");
  }
  if (SHA_PATTERN.test(policy.policySha) && head !== policy.policySha)
    throw new EvaluationWorkerFailure(
      "policy_checkout_invalid",
      "Policy checkout HEAD does not match policySha revision",
    );
  if (policy.policyDigest !== undefined) {
    let digest: string;
    try {
      digest = git(checkout.real, ["rev-parse", "HEAD^{tree}"]).toLowerCase();
    } catch {
      throw new EvaluationWorkerFailure("policy_checkout_invalid", "Policy checkout Git tree is not readable");
    }
    if (digest !== policy.policyDigest)
      throw new EvaluationWorkerFailure(
        "policy_checkout_invalid",
        "Policy checkout revision digest does not match policyDigest",
      );
  }
  let status: string;
  try {
    status = git(checkout.real, ["status", "--porcelain=v1", "--untracked-files=all"]);
  } catch {
    throw new EvaluationWorkerFailure("policy_checkout_invalid", "Policy checkout clean state is not readable");
  }
  if (status.length > 0)
    throw new EvaluationWorkerFailure(
      "policy_checkout_invalid",
      "Policy checkout worktree is dirty; commit or remove changes before evaluation",
    );
}

async function assertWorkerPathBinding(
  request: EvaluationWorkerBaseRequest,
  fixtureRepository?: string,
): Promise<void> {
  const evaluationRoot = await requirePrivateDirectory(
    request.evaluationRoot,
    "evaluationRoot",
    "configuration_error",
  );
  const temporaryRoot = await requirePrivateDirectory(
    request.temporaryRoot,
    "temporaryRoot",
    "configuration_error",
  );
  if (!containsPath(evaluationRoot.real, temporaryRoot.real) || temporaryRoot.real === evaluationRoot.real)
    throw new EvaluationWorkerFailure(
      "configuration_error",
      "temporaryRoot must be a private directory inside the separate evaluationRoot",
    );
  const agentDir = await requireRealDirectory(request.agentDir, "agentDir", "configuration_error");
  const checkout = await requireRealDirectory(request.policy.checkout, "policy checkout", "policy_checkout_invalid");
  if (pathsOverlap(evaluationRoot.real, agentDir.real))
    throw new EvaluationWorkerFailure("configuration_error", "agentDir must stay separate from evaluationRoot");
  if (pathsOverlap(evaluationRoot.real, checkout.real))
    throw new EvaluationWorkerFailure("configuration_error", "Policy checkout must stay outside evaluationRoot");
  if (pathsOverlap(agentDir.real, checkout.real))
    throw new EvaluationWorkerFailure("configuration_error", "agentDir must stay outside the policy checkout");
  if (fixtureRepository !== undefined) {
    const fixture = await requireRealDirectory(fixtureRepository, "fixture repository", "fixture_binding");
    if (
      pathsOverlap(evaluationRoot.real, fixture.real) ||
      pathsOverlap(agentDir.real, fixture.real) ||
      pathsOverlap(checkout.real, fixture.real)
    )
      throw new EvaluationWorkerFailure(
        "fixture_binding",
        "Git fixture checkout must stay separate from evaluationRoot, agentDir and policy checkouts",
      );
    const workspace = await requirePrivateDirectory(
      dirname(fixture.real),
      "fixture workspace",
      "fixture_binding",
    );
    if (
      pathsOverlap(evaluationRoot.real, workspace.real) ||
      pathsOverlap(agentDir.real, workspace.real) ||
      pathsOverlap(checkout.real, workspace.real)
    )
      throw new EvaluationWorkerFailure(
        "fixture_binding",
        "Fixture workspace must stay separate from evaluationRoot, agentDir and policy checkouts",
      );
  }
}

// ---------------------------------------------------------------------------
// Policy checkout loading (one checkout, one process)

export interface EvaluationCommandRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: EvaluationEnvironment;
  readonly signal?: AbortSignal;
  readonly cwd?: string;
  readonly stdin?: string | Uint8Array;
  readonly timeoutMs?: number | null;
  readonly deadlineMs?: number;
  readonly truncateOutput?: boolean;
  readonly maxStdoutBytes?: number;
  readonly maxStderrBytes?: number;
}

export interface EvaluationCommandResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stdoutBytes?: Uint8Array;
  readonly stderr: string;
}

export type EvaluationCommandRunner = (request: EvaluationCommandRequest) => Promise<EvaluationCommandResult>;

export interface ReviewAuthBrokerEndpointLike {
  readonly url: string;
  readonly token: string;
  readonly startupAuth: { readonly broker: unknown | null };
  release(): Promise<void>;
}

export interface EvaluationPolicyModules extends EvaluationPolicyIdentity {
  readonly runGjcReviewSession: (input: {
    readonly runner: EvaluationCommandRunner;
    readonly cwd: string;
    readonly agentDir: string;
    readonly temporaryRoot?: string;
    readonly preset: string;
    readonly policyMode?: EvaluationPolicyMode;
    readonly deadlineAt?: number;
    readonly pullRequestUrl: string;
    readonly repositoryId: string;
    readonly headSha: string;
    readonly baseSha: string;
    readonly mergeBaseSha: string;
    readonly readonlyContext: string;
    readonly environment: EvaluationEnvironment;
    readonly diagnostics?: EvaluationDiagnosticSessionOptions;
    readonly signal?: AbortSignal;
  }) => Promise<{ readonly stdout: string; readonly stderr: string; readonly usage?: unknown }>;
  readonly parseNativeReviewAnalysis: (stdout: string, headSha: string, baseSha: string) => unknown;
  readonly validateNativeReviewEvidence: (
    analysis: unknown,
    readRange: (revision: string, path: string, startLine: number, endLine: number) => Promise<string>,
    readFile: (revision: string, path: string) => Promise<string>,
  ) => Promise<unknown>;
  /**
   * Policy-owned terminal attribution validation, matching the production
   * controller. Only schema-v2 policies with attribution expose this API.
   */
  readonly validateTerminalAttributions?: (
    context: {
      readonly cwd: string;
      readonly repositoryId: string;
      readonly headSha: string;
      readonly baseSha: string;
      readonly mergeBaseSha: string;
      readonly signal?: AbortSignal;
    },
    findings: readonly Record<string, unknown>[],
    options?: unknown,
  ) => Promise<readonly unknown[]>;
  readonly renderNativeReview: (analysis: unknown, evidenceDigest: string, marker: string) => string;
  readonly validateConfiguredGjcPreset: (value: unknown, agentDir: string) => Promise<string>;
  readonly acquireReviewAuthBroker: (
    agentDir: string,
    options?: { readonly temporaryRoot?: string },
  ) => Promise<ReviewAuthBrokerEndpointLike>;
}

const POLICY_MODULE_FILES = [
  "src/runtime/gjc-review-session.ts",
  "src/review/analysis.ts",
  "src/runtime/gjc-profiles.ts",
  "src/runtime/review-auth-broker.ts",
] as const;

const POLICY_ATTRIBUTION_MODULE_FILE = "src/review/attribution.ts" as const;
const POLICY_IDENTITY_MODULE_FILE = "src/runtime/gjc-review-policy.ts" as const;

type ValidateTerminalAttributions = NonNullable<
  EvaluationPolicyModules["validateTerminalAttributions"]
>;

async function requirePolicyFile(root: string, relativePath: string): Promise<string> {
  const path = join(root, ...relativePath.split("/"));
  let metadata: Awaited<ReturnType<typeof lstat>>;
  try {
    metadata = await lstat(path);
  } catch {
    throw new EvaluationWorkerFailure(
      "policy_checkout_invalid",
      `Policy checkout is missing ${relativePath}`,
    );
  }
  if (metadata.isSymbolicLink() || !metadata.isFile())
    throw new EvaluationWorkerFailure(
      "policy_checkout_invalid",
      `Policy checkout ${relativePath} must be a real file`,
    );
  return path;
}

async function importPolicyModule(path: string): Promise<Record<string, unknown>> {
  try {
    return (await import(pathToFileURL(path).href)) as Record<string, unknown>;
  } catch (error) {
    throw new EvaluationWorkerFailure("policy_checkout_invalid", redactEvaluationError(error));
  }
}

function requiredExport(module: Record<string, unknown>, name: string, source: string): (...args: never[]) => unknown {
  const value = module[name];
  if (typeof value !== "function")
    throw new EvaluationWorkerFailure("policy_checkout_invalid", `Policy checkout ${source} does not export ${name}`);
  return value as (...args: never[]) => unknown;
}

function optionalFunctionExport(
  module: Record<string, unknown>,
  name: string,
  source: string,
): ((...args: unknown[]) => unknown) | undefined {
  const value = module[name];
  if (value === undefined) return undefined;
  if (typeof value !== "function")
    throw new EvaluationWorkerFailure(
      "policy_checkout_invalid",
      `Policy checkout ${source} exports a non-function ${name}`,
    );
  return value as (...args: unknown[]) => unknown;
}

function declaredPolicyModes(value: unknown, source: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string"))
    throw new EvaluationWorkerFailure(
      "policy_checkout_invalid",
      `Policy checkout ${source} GJC_REVIEW_POLICY_MODES must be an array of mode names`,
    );
  return value as readonly string[];
}

function checkoutRuntimeDigest(
  session: Record<string, unknown>,
  mode: EvaluationPolicyMode | undefined,
): string | undefined {
  const digest = optionalFunctionExport(
    session,
    "gjcReviewPolicyDigest",
    "src/runtime/gjc-review-session.ts",
  );
  if (digest === undefined) return undefined;
  let value: unknown;
  try {
    value = mode === undefined ? digest() : digest(mode);
  } catch (error) {
    throw new EvaluationWorkerFailure(
      "policy_checkout_invalid",
      `Policy checkout review policy digest failed: ${redactEvaluationError(error)}`,
    );
  }
  if (typeof value !== "string" || !RUNTIME_DIGEST_PATTERN.test(value))
    throw new EvaluationWorkerFailure(
      "policy_checkout_invalid",
      "Policy checkout gjcReviewPolicyDigest must return a lowercase SHA-256 digest",
    );
  return value;
}

/**
 * Reads the fixed build-time review policy identity exported by the actual
 * checkout. There is no caller-controlled mode: a mode-capable checkout uses
 * its exported default, and legacy v3 checkouts report only an exported digest.
 */
function checkoutPolicyIdentity(
  session: Record<string, unknown>,
  policyModule: Record<string, unknown>,
): EvaluationPolicyIdentity {
  const sources = [
    ["src/runtime/gjc-review-session.ts", session],
    ["src/runtime/gjc-review-policy.ts", policyModule],
  ] as const;
  let fixedDefaultMode: unknown;
  let modes: readonly string[] | undefined;
  const resolvers: Array<(...args: unknown[]) => unknown> = [];
  for (const [source, module] of sources) {
    if (Object.hasOwn(module, "DEFAULT_GJC_REVIEW_POLICY_MODE")) {
      const value = module.DEFAULT_GJC_REVIEW_POLICY_MODE;
      if (fixedDefaultMode !== undefined && fixedDefaultMode !== value)
        throw new EvaluationWorkerFailure(
          "policy_checkout_invalid",
          "Policy checkout exports conflicting fixed default review policy modes",
        );
      fixedDefaultMode = value;
    }
    const declared = declaredPolicyModes(module.GJC_REVIEW_POLICY_MODES, source);
    if (declared !== undefined) {
      if (modes !== undefined && modes.join(",") !== declared.join(","))
        throw new EvaluationWorkerFailure(
          "policy_checkout_invalid",
          "Policy checkout exports conflicting GJC_REVIEW_POLICY_MODES declarations",
        );
      modes = declared;
    }
    const resolver = optionalFunctionExport(module, "resolveGjcReviewPolicyMode", source);
    if (resolver !== undefined) resolvers.push(resolver);
  }
  if (fixedDefaultMode === undefined && modes === undefined && resolvers.length === 0) {
    const runtimeDigest = checkoutRuntimeDigest(session, undefined);
    return runtimeDigest === undefined ? {} : { runtimeDigest };
  }
  let resolvedMode: unknown;
  for (const resolver of resolvers) {
    let value: unknown;
    try {
      value = resolver(undefined);
    } catch (error) {
      throw new EvaluationWorkerFailure(
        "policy_checkout_invalid",
        `Policy checkout could not resolve its fixed review policy mode: ${redactEvaluationError(error)}`,
      );
    }
    if (resolvedMode !== undefined && resolvedMode !== value)
      throw new EvaluationWorkerFailure(
        "policy_checkout_invalid",
        "Policy checkout mode resolvers disagree on the fixed review policy mode",
      );
    resolvedMode = value;
  }
  if (fixedDefaultMode !== undefined) {
    if (typeof fixedDefaultMode !== "string")
      throw new EvaluationWorkerFailure(
        "policy_checkout_invalid",
        "Policy checkout DEFAULT_GJC_REVIEW_POLICY_MODE must be a mode name",
      );
    if (resolvedMode !== undefined && resolvedMode !== fixedDefaultMode)
      throw new EvaluationWorkerFailure(
        "policy_checkout_invalid",
        "Policy checkout fixed review policy mode differs from its default declaration",
      );
    resolvedMode = fixedDefaultMode;
  }
  if (
    typeof resolvedMode !== "string" ||
    !(EVALUATION_POLICY_MODES as readonly string[]).includes(resolvedMode)
  )
    throw new EvaluationWorkerFailure(
      "policy_checkout_invalid",
      "Policy checkout fixed review policy mode is unsupported",
    );
  const policyMode = resolvedMode as EvaluationPolicyMode;
  if (modes !== undefined && !modes.includes(policyMode))
    throw new EvaluationWorkerFailure(
      "policy_checkout_invalid",
      "Policy checkout fixed review policy mode is not declared by GJC_REVIEW_POLICY_MODES",
    );
  const runtimeDigest = checkoutRuntimeDigest(session, policyMode);
  if (runtimeDigest === undefined)
    throw new EvaluationWorkerFailure(
      "policy_checkout_invalid",
      "Policy checkout does not export gjcReviewPolicyDigest for its fixed review policy mode",
    );
  return { runtimeDigest, policyMode };
}

function evaluationPolicyIdentity(modules: EvaluationPolicyModules): EvaluationPolicyIdentity {
  if (modules.runtimeDigest !== undefined && !RUNTIME_DIGEST_PATTERN.test(modules.runtimeDigest))
    throw new EvaluationWorkerFailure(
      "policy_checkout_invalid",
      "Policy checkout runtimeDigest must be a lowercase SHA-256 digest",
    );
  if (
    modules.policyMode !== undefined &&
    !(EVALUATION_POLICY_MODES as readonly string[]).includes(modules.policyMode)
  )
    throw new EvaluationWorkerFailure(
      "policy_checkout_invalid",
      "Policy checkout policyMode must be a fixed review policy mode",
    );
  return {
    ...(modules.runtimeDigest === undefined ? {} : { runtimeDigest: modules.runtimeDigest }),
    ...(modules.policyMode === undefined ? {} : { policyMode: modules.policyMode }),
  };
}

export async function loadEvaluationPolicyModules(checkout: string): Promise<EvaluationPolicyModules> {
  const root = await requireRealDirectory(checkout, "policy checkout", "policy_checkout_invalid");
  const files = await Promise.all(POLICY_MODULE_FILES.map((path) => requirePolicyFile(root.real, path)));
  const attributionPath = join(root.real, ...POLICY_ATTRIBUTION_MODULE_FILE.split("/"));
  const attributionFile = await lstat(attributionPath).catch(() => undefined);
  if (
    attributionFile !== undefined &&
    (attributionFile.isSymbolicLink() || !attributionFile.isFile())
  )
    throw new EvaluationWorkerFailure(
      "policy_checkout_invalid",
      `Policy checkout ${POLICY_ATTRIBUTION_MODULE_FILE} must be a real file`,
    );
  const identityPath = join(root.real, ...POLICY_IDENTITY_MODULE_FILE.split("/"));
  const identityFile = await lstat(identityPath).catch(() => undefined);
  if (
    identityFile !== undefined &&
    (identityFile.isSymbolicLink() || !identityFile.isFile())
  )
    throw new EvaluationWorkerFailure(
      "policy_checkout_invalid",
      `Policy checkout ${POLICY_IDENTITY_MODULE_FILE} must be a real file`,
    );
  const [sessionModule, analysisModule, profilesModule, brokerModule, policyModule] = await Promise.all([
    ...files.map((path) => importPolicyModule(path)),
    identityFile === undefined ? undefined : importPolicyModule(identityPath),
  ]);
  const attributionModule =
    attributionFile === undefined ? undefined : await importPolicyModule(attributionPath);
  const session = sessionModule!;
  const analysis = analysisModule!;
  const profiles = profilesModule!;
  const broker = brokerModule!;
  // Older baseline policies may expose attribution witnesses without the
  // schema-v2 terminal validator; v2 runs still fail closed when a finding
  // requires terminal attribution validation and that API is unavailable.
  const validateTerminalAttributions =
    attributionModule !== undefined && typeof attributionModule.validateTerminalAttributions === "function"
      ? (attributionModule.validateTerminalAttributions as unknown as ValidateTerminalAttributions)
      : undefined;
  const identity = checkoutPolicyIdentity(session, policyModule ?? {});
  return {
    ...identity,
    runGjcReviewSession: requiredExport(
      session,
      "runGjcReviewSession",
      "src/runtime/gjc-review-session.ts",
    ) as unknown as EvaluationPolicyModules["runGjcReviewSession"],
    parseNativeReviewAnalysis: requiredExport(
      analysis,
      "parseNativeReviewAnalysis",
      "src/review/analysis.ts",
    ) as unknown as EvaluationPolicyModules["parseNativeReviewAnalysis"],
    validateNativeReviewEvidence: requiredExport(
      analysis,
      "validateNativeReviewEvidence",
      "src/review/analysis.ts",
    ) as unknown as EvaluationPolicyModules["validateNativeReviewEvidence"],
    ...(validateTerminalAttributions === undefined ? {} : { validateTerminalAttributions }),
    renderNativeReview: requiredExport(
      analysis,
      "renderNativeReview",
      "src/review/analysis.ts",
    ) as unknown as EvaluationPolicyModules["renderNativeReview"],
    validateConfiguredGjcPreset: requiredExport(
      profiles,
      "validateConfiguredGjcPreset",
      "src/runtime/gjc-profiles.ts",
    ) as unknown as EvaluationPolicyModules["validateConfiguredGjcPreset"],
    acquireReviewAuthBroker: requiredExport(
      broker,
      "acquireReviewAuthBroker",
      "src/runtime/review-auth-broker.ts",
    ) as unknown as EvaluationPolicyModules["acquireReviewAuthBroker"],
  };
}

// ---------------------------------------------------------------------------
// Fixture binding and immutable evidence

function git(repoPath: string, args: readonly string[]): string {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
  for (const name of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_CONFIG_COUNT",
  ])
    delete env[name];
  const result = spawnSync("git", args, { cwd: repoPath, env, encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("git read failed");
  return result.stdout.trim();
}

async function verifyFixtureRepository(request: EvaluationReviewRequest): Promise<void> {
  const repository = await requireRealDirectory(
    request.modelInput.repositoryPath,
    "fixture repository",
    "fixture_binding",
  );
  const gitMetadata = await lstat(join(repository.real, ".git")).catch(() => undefined);
  if (
    gitMetadata === undefined ||
    gitMetadata.isSymbolicLink() ||
    !gitMetadata.isDirectory()
  )
    throw new EvaluationWorkerFailure("fixture_binding", "Fixture repository requires a real .git directory");
  let head: string;
  try {
    head = git(repository.real, ["rev-parse", "HEAD"]).toLowerCase();
  } catch {
    throw new EvaluationWorkerFailure("fixture_binding", "Fixture repository commits are not readable");
  }
  if (head !== request.modelInput.headSha.toLowerCase())
    throw new EvaluationWorkerFailure("fixture_binding", "Fixture HEAD does not match modelInput.headSha");
  let mergeBase: string;
  try {
    mergeBase = git(repository.real, [
      "merge-base",
      request.modelInput.baseSha,
      request.modelInput.headSha,
    ]).toLowerCase();
  } catch {
    throw new EvaluationWorkerFailure("fixture_binding", "Fixture repository commits are not readable");
  }
  if (mergeBase !== request.modelInput.mergeBaseSha.toLowerCase())
    throw new EvaluationWorkerFailure("fixture_binding", "Fixture merge-base does not match modelInput.mergeBaseSha");
  let status: string;
  try {
    status = git(repository.real, ["status", "--porcelain=v1", "--untracked-files=all", "--ignored"]);
  } catch {
    throw new EvaluationWorkerFailure("fixture_binding", "Fixture repository clean state is not readable");
  }
  if (status.length > 0)
    throw new EvaluationWorkerFailure(
      "fixture_binding",
      "Fixture repository worktree is dirty or contains untracked or ignored files",
    );
}

export interface ReviewEvidenceReader {
  readonly readRange: (
    revision: string,
    path: string,
    startLine: number,
    endLine: number,
  ) => Promise<string>;
  readonly readFile: (revision: string, path: string) => Promise<string>;
}

function createImmutableEvidenceReader(
  request: EvaluationReviewRequest,
  signal?: AbortSignal,
): ReviewEvidenceReader {
  const helper = fileURLToPath(new URL("../../src/runtime/git-evidence-process.ts", import.meta.url));
  const env = {
    PATH: request.environment.PATH ?? process.env.PATH ?? "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
  const read = async (selection: readonly string[]): Promise<string> => {
    const result = await bunCommandRunner({
      command: process.execPath,
      args: [...BUN_UNTRUSTED_CWD_ARGS, helper, ...selection],
      cwd: request.modelInput.repositoryPath,
      env,
      ...(signal === undefined ? {} : { signal }),
      timeoutMs: 30_000,
      maxStdoutBytes: 1_048_576,
      maxStderrBytes: 8_192,
      truncateOutput: false,
    });
    if (result.exitCode !== 0) throw new Error("Unable to read immutable finding evidence");
    if (result.stdoutBytes !== undefined)
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.stdoutBytes);
    return result.stdout;
  };
  return {
    readRange: (revision, path, startLine, endLine) =>
      read([revision, path, String(startLine), String(endLine)]),
    readFile: (revision, path) => read([revision, path]),
  };
}

async function validateEvaluationProfile(
  modules: EvaluationPolicyModules,
  request: EvaluationWorkerBaseRequest,
): Promise<string> {
  try {
    return await modules.validateConfiguredGjcPreset(request.preset, request.agentDir);
  } catch (error) {
    throw new EvaluationWorkerFailure(
      "model_profile_invalid",
      `Evaluation model profile ${JSON.stringify(request.preset)} is unavailable in agentDir: ${redactEvaluationError(error)}`,
    );
  }
}

async function probeEvaluationCredential(
  modules: EvaluationPolicyModules,
  request: EvaluationWorkerBaseRequest,
): Promise<boolean> {
  const broker = await modules.acquireReviewAuthBroker(request.agentDir, {
    temporaryRoot: request.temporaryRoot,
  });
  try {
    let response: Response;
    try {
      response = await fetch(`${broker.url}/v1/snapshot`, {
        headers: { Authorization: `Bearer ${broker.token}` },
      });
    } catch (error) {
      throw new EvaluationWorkerFailure(
        "credential_check_failed",
        `Evaluation credential authority is unavailable: ${redactEvaluationError(error)}`,
      );
    }
    if (response.status !== 200)
      throw new EvaluationWorkerFailure(
        "credential_check_failed",
        `Evaluation credential authority returned snapshot status ${response.status}`,
      );
    let snapshot: unknown;
    try {
      snapshot = await response.json();
    } catch (error) {
      throw new EvaluationWorkerFailure(
        "credential_check_failed",
        `Evaluation credential snapshot is invalid: ${redactEvaluationError(error)}`,
      );
    }
    const credentials = isRecord(snapshot) ? snapshot.credentials : undefined;
    return Array.isArray(credentials) && credentials.length > 0;
  } finally {
    await broker.release().catch(() => undefined);
  }
}

function markEvaluationSessionSpawned(workspace: string): void {
  const markerPath = join(workspace, EVALUATION_SESSION_MARKER_NAME);
  try {
    const existing = lstatSync(markerPath);
    const uid = process.getuid?.();
    if (
      existing.isFile() &&
      !existing.isSymbolicLink() &&
      existing.nlink === 1 &&
      (uid === undefined || existing.uid === uid) &&
      (existing.mode & 0o077) === 0
    )
      return;
    throw new Error("Evaluation session spawn marker is not private");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && (error as { readonly code?: unknown }).code === "ENOENT"))
      throw error;
  }
  const fd = openSync(
    markerPath,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    writeSync(fd, "spawned\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function defaultRunSession(
  modules: EvaluationPolicyModules,
  request: EvaluationReviewRequest,
  input: {
    readonly readonlyContext: string;
    readonly pullRequestUrl: string;
    readonly environment: EvaluationEnvironment;
    readonly diagnostics?: EvaluationDiagnosticSessionOptions;
    readonly signal?: AbortSignal;
  },
): Promise<{ readonly stdout: string; readonly stderr: string; readonly usage?: unknown }> {
  const workspace = dirname(request.modelInput.repositoryPath);
  const runner = async (command: Parameters<typeof bunCommandRunner>[0]) => {
    markEvaluationSessionSpawned(workspace);
    return bunCommandRunner(command);
  };
  return modules.runGjcReviewSession({
    runner: runner as unknown as EvaluationCommandRunner,
    cwd: request.modelInput.repositoryPath,
    agentDir: request.agentDir,
    temporaryRoot: request.temporaryRoot,
    preset: request.preset,
    ...(modules.policyMode === undefined ? {} : { policyMode: modules.policyMode }),
    ...(request.deadlineAt === undefined ? {} : { deadlineAt: request.deadlineAt }),
    pullRequestUrl: input.pullRequestUrl,
    repositoryId: request.modelInput.repositoryId,
    headSha: request.modelInput.headSha,
    baseSha: request.modelInput.baseSha,
    mergeBaseSha: request.modelInput.mergeBaseSha,
    readonlyContext: input.readonlyContext,
    environment: input.environment,
    ...(input.diagnostics === undefined ? {} : { diagnostics: input.diagnostics }),
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
}

// ---------------------------------------------------------------------------
// Worker execution

export interface EvaluationWorkerDependencies {
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly loadModules?: (checkout: string) => Promise<EvaluationPolicyModules>;
  readonly validateProfile?: (modules: EvaluationPolicyModules, request: EvaluationWorkerBaseRequest) => Promise<string>;
  readonly probeCredential?: (modules: EvaluationPolicyModules, request: EvaluationWorkerBaseRequest) => Promise<boolean>;
  readonly validatePaths?: (request: EvaluationWorkerBaseRequest, fixtureRepository?: string) => Promise<void>;
  readonly verifyFixture?: (request: EvaluationReviewRequest) => Promise<void>;
  readonly runSession?: (
    modules: EvaluationPolicyModules,
    request: EvaluationReviewRequest,
    input: {
      readonly readonlyContext: string;
      readonly pullRequestUrl: string;
      readonly environment: EvaluationEnvironment;
      readonly diagnostics?: EvaluationDiagnosticSessionOptions;
      readonly signal?: AbortSignal;
    },
  ) => Promise<{ readonly stdout: string; readonly stderr: string; readonly usage?: unknown }>;
  readonly readEvidence?: (
    request: EvaluationReviewRequest,
    signal?: AbortSignal,
  ) => ReviewEvidenceReader;
}

function normalizeFailure(error: unknown): {
  readonly errorCode: string;
  readonly message: string;
  readonly failureKind?: GjcReviewFailureKind;
} {
  if (error instanceof EvaluationWorkerFailure)
    return {
      errorCode: error.errorCode,
      message: redactEvaluationError(error),
      ...(error.failureKind === undefined ? {} : { failureKind: error.failureKind }),
    };
  if (error instanceof EvaluationRequestError)
    return { errorCode: "invalid_request", message: redactEvaluationError(error) };
  if (error instanceof Error) {
    if (isUndrainedEvaluationError(error))
      return { errorCode: EVALUATION_UNDRAINED_ERROR_CODE, message: redactEvaluationError(error) };
    const failureKind = sessionFailureKind(error);
    if (failureKind !== undefined)
      return { errorCode: "worker_failed", message: redactEvaluationError(error), failureKind };
    if (error.name === "GjcReviewSessionConfigError" || error.name === "ReviewConfigurationError")
      return { errorCode: "configuration_error", message: redactEvaluationError(error) };
    if (error.name === "DrainedReviewAbortError") return { errorCode: "aborted", message: "Evaluation worker aborted" };
    if (error.name === "CommandExecutionError" || error.name === "DrainedReviewBudgetError") {
      const kind = (error as { readonly kind?: unknown }).kind;
      if (kind === "timeout" || /timed out/i.test(error.message))
        return { errorCode: "timeout", message: redactEvaluationError(error) };
    }
  }
  return { errorCode: "worker_failed", message: redactEvaluationError(error) };
}

function requestHint(raw: unknown): {
  readonly action: "preflight" | "review";
  readonly policySha: string;
  readonly fixtureId: string;
  readonly repositoryId: string;
  readonly mergeBaseSha: string;
} {
  const record = isRecord(raw) ? raw : {};
  const policy = isRecord(record.policy) ? record.policy : {};
  const modelInput = isRecord(record.modelInput) ? record.modelInput : {};
  const text = (value: unknown, maximum = 128): string =>
    typeof value === "string" ? value.slice(0, maximum) : "";
  return {
    action: record.action === "preflight" ? "preflight" : "review",
    policySha: text(policy.policySha),
    fixtureId: text(modelInput.fixtureId),
    repositoryId: text(modelInput.repositoryId),
    mergeBaseSha: text(modelInput.mergeBaseSha, 64),
  };
}

function invalidResponse(
  raw: unknown,
  error: unknown,
  startedAt: number,
  now: () => number,
): EvaluationWorkerResponse {
  const hint = requestHint(raw);
  const failure = normalizeFailure(error);
  if (hint.action === "preflight")
    return {
      protocol: REVIEW_EVAL_WORKER_PROTOCOL,
      action: "preflight",
      policySha: hint.policySha,
      status: "failed",
      errorCode: failure.errorCode,
      error: failure.message,
    };
  return {
    protocol: REVIEW_EVAL_WORKER_PROTOCOL,
    action: "review",
    policySha: hint.policySha,
    fixtureId: hint.fixtureId,
    repositoryId: hint.repositoryId,
    mergeBaseSha: hint.mergeBaseSha,
    status: "failed",
    errorCode: failure.errorCode,
    error: failure.message,
    analysis: null,
    renderedReview: null,
    stdoutBytes: 0,
    stderrBytes: 0,
    usage: EVALUATION_UNKNOWN_USAGE,
    durationMs: Math.max(0, now() - startedAt),
    diagnostics: unknownEvaluationDiagnostics(),
  };
}

async function executePreflight(
  request: EvaluationPreflightRequest,
  dependencies: EvaluationWorkerDependencies,
): Promise<EvaluationPreflightResponse> {
  let identity: EvaluationPolicyIdentity = {};
  try {
    if (dependencies.signal?.aborted)
      throw new EvaluationWorkerFailure("aborted", "Evaluation preflight was cancelled");
    const validatePaths = dependencies.validatePaths ?? assertWorkerPathBinding;
    await validatePaths(request);
    await verifyPolicyCheckoutRevision(request.policy);
    const modules = await (dependencies.loadModules ?? loadEvaluationPolicyModules)(request.policy.checkout);
    identity = evaluationPolicyIdentity(modules);
    const validateProfile = dependencies.validateProfile ?? validateEvaluationProfile;
    const resolvedPreset = await validateProfile(modules, request);
    if (dependencies.signal?.aborted)
      throw new EvaluationWorkerFailure("aborted", "Evaluation preflight was cancelled");
    if (request.requiresCredential) {
      const probe = dependencies.probeCredential ?? probeEvaluationCredential;
      const present = await probe(modules, request);
      if (dependencies.signal?.aborted)
        throw new EvaluationWorkerFailure("aborted", "Evaluation preflight was cancelled");
      if (!present)
        throw new EvaluationWorkerFailure(
          "credential_missing",
          `Evaluation requires a model provider credential in the explicit agentDir ${request.agentDir}, but none was found`,
        );
    }
    return {
      protocol: REVIEW_EVAL_WORKER_PROTOCOL,
      action: "preflight",
      policySha: request.policy.policySha,
      status: "ready",
      resolvedPreset,
      credentialChecked: request.requiresCredential,
      ...identity,
    };
  } catch (error) {
    const failure = normalizeFailure(error);
    return {
      protocol: REVIEW_EVAL_WORKER_PROTOCOL,
      action: "preflight",
      policySha: request.policy.policySha,
      status: "failed",
      errorCode: failure.errorCode,
      error: failure.message,
      ...identity,
    };
  }
}

function terminalAttributionRequired(analysis: unknown): boolean {
  if (!isRecord(analysis)) return false;
  if (analysis.schemaVersion === 2) return true;
  const findings = analysis.findings;
  return (
    Array.isArray(findings) &&
    findings.some(
      (finding) =>
        isRecord(finding) &&
        (Object.hasOwn(finding, "attribution") || Object.hasOwn(finding, "hostConfirmation")),
    )
  );
}

async function executeReview(
  request: EvaluationReviewRequest,
  dependencies: EvaluationWorkerDependencies,
  startedAt: number,
): Promise<EvaluationReviewWorkerResponse> {
  const now = dependencies.now ?? (() => Date.now());
  const common = {
    protocol: REVIEW_EVAL_WORKER_PROTOCOL,
    action: "review" as const,
    policySha: request.policy.policySha,
    fixtureId: request.modelInput.fixtureId,
    repositoryId: request.modelInput.repositoryId,
    mergeBaseSha: request.modelInput.mergeBaseSha,
  };
  let diagnostics: EvaluationRunDiagnostics = unknownEvaluationDiagnostics();
  let identity: EvaluationPolicyIdentity = {};
  const fail = (
    status: RunStatus,
    errorCode: string,
    error: string,
    counters: { stdoutBytes: number; stderrBytes: number; usage: EvaluationUsage } = {
      stdoutBytes: 0,
      stderrBytes: 0,
      usage: EVALUATION_UNKNOWN_USAGE,
    },
    failureKind?: GjcReviewFailureKind,
  ): EvaluationReviewWorkerResponse => ({
    ...common,
    ...identity,
    status,
    errorCode,
    ...(failureKind === undefined ? {} : { failureKind }),
    error,
    analysis: null,
    renderedReview: null,
    stdoutBytes: counters.stdoutBytes,
    stderrBytes: counters.stderrBytes,
    usage: counters.usage,
    durationMs: Math.max(0, now() - startedAt),
    diagnostics,
  });
  const counters: { stdoutBytes: number; stderrBytes: number; usage: EvaluationUsage } = {
    stdoutBytes: 0,
    stderrBytes: 0,
    usage: EVALUATION_UNKNOWN_USAGE,
  };
  try {
    if (dependencies.signal?.aborted) return fail("cancelled", "aborted", "Evaluation review was cancelled");
    if (request.deadlineAt !== undefined && now() >= request.deadlineAt)
      return fail("timeout", "deadline_exceeded", "Evaluation deadline exceeded before the run started");
    const validatePaths = dependencies.validatePaths ?? assertWorkerPathBinding;
    await validatePaths(request, request.modelInput.repositoryPath);
    await verifyPolicyCheckoutRevision(request.policy);
    const verifyFixture = dependencies.verifyFixture ?? verifyFixtureRepository;
    await verifyFixture(request);
    if (dependencies.signal?.aborted) return fail("cancelled", "aborted", "Evaluation review was cancelled");
    const modules = await (dependencies.loadModules ?? loadEvaluationPolicyModules)(request.policy.checkout);
    identity = evaluationPolicyIdentity(modules);
    if (!request.credentialChecked) {
      const validateProfile = dependencies.validateProfile ?? validateEvaluationProfile;
      await validateProfile(modules, request);
      if (request.requiresCredential) {
        const probe = dependencies.probeCredential ?? probeEvaluationCredential;
        if (!(await probe(modules, request)))
          throw new EvaluationWorkerFailure(
            "credential_missing",
            `Evaluation requires a model provider credential in the explicit agentDir ${request.agentDir}, but none was found`,
          );
      }
    }
    if (dependencies.signal?.aborted) return fail("cancelled", "aborted", "Evaluation review was cancelled");
    const readonlyContext = buildEvaluationReadonlyContext(request.modelInput);
    const pullRequestUrl = evaluationPullRequestUrl(request.modelInput);
    const runSession = dependencies.runSession ?? defaultRunSession;
    let session: { readonly stdout: string; readonly stderr: string; readonly usage?: unknown };
    try {
      let checkpoint: ReturnType<typeof createEvaluationDiagnosticCheckpoint>;
      try {
        const fixture = await requireRealDirectory(
          request.modelInput.repositoryPath,
          "fixture repository",
          "fixture_binding",
        );
        checkpoint = createEvaluationDiagnosticCheckpoint(dirname(fixture.real));
      } catch {
        throw new EvaluationWorkerFailure(
          "configuration_error",
          "Unable to create a private evaluation diagnostic checkpoint",
        );
      }
      let sessionResult: { readonly stdout: string; readonly stderr: string; readonly usage?: unknown } | undefined;
      let sessionFailure: unknown;
      try {
        sessionResult = await runSession(modules, request, {
          readonlyContext,
          pullRequestUrl,
          environment: request.environment,
          diagnostics: checkpoint.sessionDiagnostics,
          ...(dependencies.signal === undefined ? {} : { signal: dependencies.signal }),
        });
      } catch (error) {
        sessionFailure = error;
      }
      const undrained = sessionFailure !== undefined && isUndrainedEvaluationError(sessionFailure);
      try {
        diagnostics = checkpoint.finalize(
          sessionFailure === undefined && sessionResult !== undefined
            ? { succeeded: true, stdout: sessionResult.stdout, ...(undrained ? { preserve: true } : {}) }
            : { succeeded: false, ...(undrained ? { preserve: true } : {}) },
        );
      } catch {
        throw new EvaluationWorkerFailure(
          "configuration_error",
          "Unable to remove the private evaluation diagnostic checkpoint",
        );
      }
      if (sessionFailure !== undefined) throw sessionFailure;
      if (sessionResult === undefined)
        throw new EvaluationWorkerFailure("worker_failed", "Evaluation session returned no result");
      session = sessionResult;
    } catch (error) {
      if (isRecord(error) && Object.hasOwn(error, "usage"))
        counters.usage = normalizeEvaluationUsage(error.usage);
      if (isUndrainedEvaluationError(error))
        throw new EvaluationWorkerFailure(
          EVALUATION_UNDRAINED_ERROR_CODE,
          redactEvaluationError(error),
        );
      if (dependencies.signal?.aborted)
        return fail("cancelled", "aborted", "Evaluation review was cancelled", counters);
      const failure = normalizeFailure(error);
      if (failure.errorCode === "timeout" || failure.errorCode === "deadline_exceeded")
        return fail("timeout", failure.errorCode, failure.message, counters);
      if (failure.errorCode === "aborted") return fail("cancelled", "aborted", failure.message, counters);
      const errorCode = failure.errorCode === "worker_failed" ? "session_failed" : failure.errorCode;
      throw error instanceof EvaluationWorkerFailure
        ? error
        : new EvaluationWorkerFailure(errorCode, failure.message, failure.failureKind);
    }
    counters.stdoutBytes = utf8ByteLength(session.stdout);
    counters.stderrBytes = utf8ByteLength(session.stderr);
    counters.usage = normalizeEvaluationUsage(session.usage);
    if (dependencies.signal?.aborted)
      return fail("cancelled", "aborted", "Evaluation review was cancelled", counters);
    let parsed: unknown;
    try {
      parsed = modules.parseNativeReviewAnalysis(
        session.stdout,
        request.modelInput.headSha,
        request.modelInput.baseSha,
      );
    } catch (error) {
      throw new EvaluationWorkerFailure("parse_failed", redactEvaluationError(error));
    }
    let validated: unknown;
    try {
      const reader = (dependencies.readEvidence ?? createImmutableEvidenceReader)(request, dependencies.signal);
      validated = await modules.validateNativeReviewEvidence(parsed, reader.readRange, reader.readFile);
    } catch (error) {
      if (isUndrainedEvaluationError(error))
        throw new EvaluationWorkerFailure(
          EVALUATION_UNDRAINED_ERROR_CODE,
          redactEvaluationError(error),
        );
      if (dependencies.signal?.aborted)
        return fail("cancelled", "aborted", "Evaluation review was cancelled", counters);
      throw new EvaluationWorkerFailure("evidence_rejected", redactEvaluationError(error));
    }
    if (dependencies.signal?.aborted)
      return fail("cancelled", "aborted", "Evaluation review was cancelled", counters);
    const validatedFindings =
      isRecord(validated) && Array.isArray(validated.findings) ? validated.findings : [];
    if (validatedFindings.length > 0 && terminalAttributionRequired(validated)) {
      const validateTerminal = modules.validateTerminalAttributions;
      if (validateTerminal === undefined)
        throw new EvaluationWorkerFailure(
          "policy_checkout_invalid",
          "Policy checkout does not export validateTerminalAttributions",
        );
      const runTerminalValidation: ValidateTerminalAttributions = validateTerminal;
      const witnesses = validatedFindings.map((finding, index): Record<string, unknown> => {
        if (!isRecord(finding))
          throw new EvaluationWorkerFailure(
            "attribution_invalid",
            `Finding ${index} is not a terminal attribution witness`,
          );
        return {
          evidence: finding.evidence,
          attribution: finding.attribution,
          ...(Object.hasOwn(finding, "hostConfirmation") && finding.hostConfirmation !== undefined
            ? { hostConfirmation: finding.hostConfirmation }
            : {}),
        };
      });
      const context = {
        cwd: request.modelInput.repositoryPath,
        repositoryId: request.modelInput.repositoryId,
        headSha: request.modelInput.headSha,
        baseSha: request.modelInput.baseSha,
        mergeBaseSha: request.modelInput.mergeBaseSha,
        ...(dependencies.signal === undefined ? {} : { signal: dependencies.signal }),
      };
      let decisions: readonly unknown[];
      try {
        decisions = await runTerminalValidation(context, witnesses, { budget: REVIEW_ATTRIBUTION_BUDGET });
      } catch (error) {
        if (isUndrainedEvaluationError(error))
          throw new EvaluationWorkerFailure(
            EVALUATION_UNDRAINED_ERROR_CODE,
            redactEvaluationError(error),
          );
        if (dependencies.signal?.aborted)
          return fail("cancelled", "aborted", "Evaluation review was cancelled", counters);
        if (error instanceof EvaluationWorkerFailure) throw error;
        throw new EvaluationWorkerFailure("attribution_rejected", redactEvaluationError(error));
      }
      if (dependencies.signal?.aborted)
        return fail("cancelled", "aborted", "Evaluation review was cancelled", counters);
      if (!Array.isArray(decisions) || decisions.length !== witnesses.length)
        throw new EvaluationWorkerFailure(
          "attribution_invalid",
          "Terminal attribution validation did not classify every surviving finding",
        );
      if (decisions.some((decision) => isRecord(decision) && decision.reason === "cancelled"))
        return fail("cancelled", "aborted", "Evaluation review was cancelled", counters);
      const mismatches = decisions.flatMap((decision, findingIndex) =>
        isRecord(decision) && decision.kind === "introduced_or_worsened"
          ? []
          : [{ findingIndex, attribution: isRecord(decision) ? decision.kind : "invalid" }],
      );
      if (mismatches.length > 0)
        throw new EvaluationWorkerFailure(
          "attribution_rejected",
          `Finding attribution does not match the admitted immutable source: ${JSON.stringify({ mismatches })}`,
        );
    }
    let renderedReview: string;
    try {
      renderedReview = modules.renderNativeReview(
        validated,
        evaluationEvidenceDigest(request.modelInput),
        evaluationReviewMarker(request.policy.policySha, request.modelInput),
      );
    } catch (error) {
      if (isUndrainedEvaluationError(error))
        throw new EvaluationWorkerFailure(
          EVALUATION_UNDRAINED_ERROR_CODE,
          redactEvaluationError(error),
        );
      throw new EvaluationWorkerFailure("render_failed", redactEvaluationError(error));
    }
    if (dependencies.signal?.aborted)
      return fail("cancelled", "aborted", "Evaluation review was cancelled", counters);
    return {
      ...common,
      ...identity,
      status: "completed",
      analysis: validated,
      renderedReview,
      stdoutBytes: counters.stdoutBytes,
      stderrBytes: counters.stderrBytes,
      usage: counters.usage,
      durationMs: Math.max(0, now() - startedAt),
      diagnostics,
    };
  } catch (error) {
    if (
      isUndrainedEvaluationError(error) ||
      (error instanceof EvaluationWorkerFailure && error.errorCode === EVALUATION_UNDRAINED_ERROR_CODE)
    ) {
      const failure = normalizeFailure(error);
      return fail("failed", EVALUATION_UNDRAINED_ERROR_CODE, failure.message, counters, failure.failureKind);
    }
    if (dependencies.signal?.aborted) return fail("cancelled", "aborted", "Evaluation review was cancelled", counters);
    const failure = normalizeFailure(error);
    // A session that could not name its failure kind is the existing adjudication
    // failure only when finalized bounded diagnostics prove an unapplied restoration.
    const failureKind =
      failure.errorCode === "session_failed" &&
      failure.failureKind === "unknown" &&
      diagnostics.adjudication?.restoration === "unapplied"
        ? "review_adjudication_error"
        : failure.failureKind;
    const status: RunStatus =
      failure.errorCode === "timeout" || failure.errorCode === "deadline_exceeded"
        ? "timeout"
        : failure.errorCode === "aborted"
          ? "cancelled"
          : "failed";
    return fail(status, failure.errorCode, failure.message, counters, failureKind);
  }
}

export async function executeEvaluationWorkerRequest(
  raw: unknown,
  dependencies: EvaluationWorkerDependencies = {},
): Promise<EvaluationWorkerResponse> {
  const now = dependencies.now ?? (() => Date.now());
  const startedAt = now();
  let request: EvaluationWorkerRequest;
  try {
    request = parseEvaluationWorkerRequest(raw);
  } catch (error) {
    return invalidResponse(raw, error, startedAt, now);
  }
  return request.action === "preflight"
    ? executePreflight(request, dependencies)
    : executeReview(request, dependencies, startedAt);
}

async function workerMain(): Promise<void> {
  const controller = new AbortController();
  const abort = (): void => {
    controller.abort();
  };
  process.once("SIGTERM", abort);
  process.once("SIGINT", abort);
  let raw: unknown = null;
  try {
    raw = JSON.parse(await Bun.stdin.text()) as unknown;
  } catch {
    raw = null;
  }
  try {
    const response = await executeEvaluationWorkerRequest(raw, { signal: controller.signal });
    await Bun.write(Bun.stdout, JSON.stringify(response));
  } finally {
    process.off("SIGTERM", abort);
    process.off("SIGINT", abort);
  }
  process.exit(0);
}

if (import.meta.main) await workerMain();
