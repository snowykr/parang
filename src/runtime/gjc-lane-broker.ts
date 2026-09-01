import { canonicalizeJson, sha256Hex, type JsonValue } from "../contracts/canonical.js";
import type { PullRequestIntentProjectionV1 } from "../github-user/pr-intent.js";
import type { GjcLaneAllocation } from "./gjc-lane-admission.js";

export const GJC_REVIEW_FACT_OPERATIONS = ["manifest", "read_diff", "read_file", "ci_summary", "pr_metadata", "intent_projection"] as const;
export type GjcReviewFactOperation = (typeof GJC_REVIEW_FACT_OPERATIONS)[number];
export const GJC_LANE_MAX_COVERAGE_RECEIPTS_V1 = 256 as const;

export type ReviewFactSnapshotV1 = Readonly<{
  readonly schemaVersion: 1;
  readonly repository: Readonly<{ readonly owner: string; readonly name: string }>;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly reviewPolicyId?: string;
  readonly reviewConfigId?: string;
  readonly generation: string;
  readonly manifest: JsonValue;
  readonly diff: Uint8Array;
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly ciSummary: JsonValue;
  /** Description-free shared PR protection metadata. */
  readonly prMetadata: JsonValue;
  /** Bounded untrusted PR prose, exposed only to a bound A1 allocation. */
  readonly intentProjection?: PullRequestIntentProjectionV1;
  readonly digest: string;
}>;

// 16 MiB of changed blobs plus an 8 MiB diff expand to roughly 32 MiB in base64.
const MAX_SNAPSHOT_BYTES_V1 = 41_943_040;
const MAX_SNAPSHOT_FILES_V1 = 1_000;
export const MAX_REVIEW_FACT_DIFF_BYTES_V1 = 8_388_608;
const MAX_SNAPSHOT_FILE_BYTES_V1 = MAX_REVIEW_FACT_DIFF_BYTES_V1;
const MAX_SNAPSHOT_TOTAL_FILE_BYTES_V1 = 16_777_216;
const MAX_SNAPSHOT_PATH_BYTES_V1 = 4_096;
const shaPattern = /^[0-9a-f]{40,64}$/i;
const digestPattern = /^[0-9a-f]{64}$/;
const snapshotPathPattern = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*(?:^|\/)\.(?:\/|$))[^\0]{1,4096}$/;

type EncodedReviewFactSnapshotV1 = Readonly<{
  readonly schemaVersion: 1;
  readonly repository: Readonly<{ readonly owner: string; readonly name: string }>;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly reviewPolicyId: string | null;
  readonly reviewConfigId: string | null;
  readonly generation: string;
  readonly manifest: JsonValue;
  readonly diff: string;
  readonly files: readonly (readonly [string, string])[];
  readonly ciSummary: JsonValue;
  readonly prMetadata: JsonValue;
  readonly intentProjection: JsonValue | null;
  readonly digest: string;
}>;

function compareSnapshotPaths(left: string, right: string): number {
  // Kept aligned with the V1 digest domain established before durable custody.
  return left.localeCompare(right);
}

function validateSnapshotPath(path: string): void {
  if (!snapshotPathPattern.test(path) || Buffer.byteLength(path) > MAX_SNAPSHOT_PATH_BYTES_V1) throw new TypeError("review fact snapshot contains an invalid file path");
}

function validateSnapshotInput(input: Omit<ReviewFactSnapshotV1, "schemaVersion" | "digest">): void {
  if (typeof input.repository.owner !== "string" || !input.repository.owner || typeof input.repository.name !== "string" || !input.repository.name || !Number.isSafeInteger(input.pullRequestNumber) || input.pullRequestNumber < 1 ||
    typeof input.headSha !== "string" || !shaPattern.test(input.headSha) || typeof input.baseSha !== "string" || !shaPattern.test(input.baseSha) || typeof input.generation !== "string" || !input.generation || !(input.diff instanceof Uint8Array) || input.diff.byteLength > MAX_REVIEW_FACT_DIFF_BYTES_V1 || !(input.files instanceof Map) || input.files.size > MAX_SNAPSHOT_FILES_V1 ||
    (input.reviewPolicyId !== undefined && typeof input.reviewPolicyId !== "string") || (input.reviewConfigId !== undefined && typeof input.reviewConfigId !== "string")) {
    throw new TypeError("review fact snapshot exceeds authority bounds");
  }
  let totalFileBytes = 0;
  for (const [path, bytes] of input.files) {
    validateSnapshotPath(path);
    if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_SNAPSHOT_FILE_BYTES_V1) throw new TypeError("review fact snapshot contains an invalid file size");
    totalFileBytes += bytes.byteLength;
    if (totalFileBytes > MAX_SNAPSHOT_TOTAL_FILE_BYTES_V1) throw new TypeError("review fact snapshot exceeds authority bounds");
  }
  canonicalizeJson(input.manifest);
  canonicalizeJson(input.ciSummary);
  canonicalizeJson(input.prMetadata);
  if (input.intentProjection !== undefined) canonicalizeJson(input.intentProjection as unknown as JsonValue);
}

function snapshotPayload(input: Omit<ReviewFactSnapshotV1, "schemaVersion" | "digest">): Omit<EncodedReviewFactSnapshotV1, "digest"> {
  return {
    schemaVersion: 1, repository: { owner: input.repository.owner, name: input.repository.name }, pullRequestNumber: input.pullRequestNumber,
    headSha: input.headSha, baseSha: input.baseSha, reviewPolicyId: input.reviewPolicyId ?? null,
    reviewConfigId: input.reviewConfigId ?? null, generation: input.generation, manifest: input.manifest,
    diff: Buffer.from(input.diff).toString("base64"),
    files: [...input.files].sort(([a], [b]) => compareSnapshotPaths(a, b)).map(([path, bytes]) => [path, Buffer.from(bytes).toString("base64")] as const),
    ciSummary: input.ciSummary, prMetadata: input.prMetadata, intentProjection: input.intentProjection === undefined ? null : input.intentProjection as unknown as JsonValue,
  };
}

export function createReviewFactSnapshotV1(input: Omit<ReviewFactSnapshotV1, "schemaVersion" | "digest">): ReviewFactSnapshotV1 {
  validateSnapshotInput(input);
  const digest = sha256Hex(canonicalizeJson(snapshotPayload(input) as unknown as JsonValue));
  return Object.freeze({ ...input, schemaVersion: 1, diff: new Uint8Array(input.diff), files: new Map([...input.files].map(([path, bytes]) => [path, new Uint8Array(bytes)])), digest });
}

/** Canonical durable representation. Its bytes, including field and map order, are part of the digest authority. */
export function encodeReviewFactSnapshotV1(snapshot: ReviewFactSnapshotV1): Uint8Array {
  const rebuilt = createReviewFactSnapshotV1(snapshot);
  if (rebuilt.digest !== snapshot.digest) throw new TypeError("review fact snapshot digest does not authenticate its contents");
  const encoded = { ...snapshotPayload(rebuilt), digest: rebuilt.digest } as EncodedReviewFactSnapshotV1;
  const bytes = new TextEncoder().encode(canonicalizeJson(encoded as unknown as JsonValue));
  if (bytes.byteLength > MAX_SNAPSHOT_BYTES_V1) throw new TypeError("encoded review fact snapshot exceeds authority bounds");
  return bytes;
}

/** Decodes only the single canonical durable representation and reconstructs immutable validated bytes/maps. */
export function decodeReviewFactSnapshotV1(bytes: Uint8Array): ReviewFactSnapshotV1 {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_SNAPSHOT_BYTES_V1) throw new TypeError("encoded review fact snapshot exceeds authority bounds");
  let text: string;
  let value: unknown;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); value = JSON.parse(text); } catch { throw new TypeError("encoded review fact snapshot is not valid UTF-8 JSON"); }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError("encoded review fact snapshot has an invalid shape");
  const record = value as Record<string, unknown>;
  const allowed = ["schemaVersion", "repository", "pullRequestNumber", "headSha", "baseSha", "reviewPolicyId", "reviewConfigId", "generation", "manifest", "diff", "files", "ciSummary", "prMetadata", "intentProjection", "digest"];
  if (Object.keys(record).length !== allowed.length || Object.keys(record).some((key) => !allowed.includes(key)) || record.schemaVersion !== 1 || typeof record.digest !== "string" || !digestPattern.test(record.digest)) throw new TypeError("encoded review fact snapshot has an invalid shape");
  const repository = record.repository;
  if (repository === null || typeof repository !== "object" || Array.isArray(repository) || typeof (repository as Record<string, unknown>).owner !== "string" || typeof (repository as Record<string, unknown>).name !== "string") throw new TypeError("encoded review fact snapshot has an invalid repository");
  if (!Array.isArray(record.files) || typeof record.diff !== "string" || (record.reviewPolicyId !== null && typeof record.reviewPolicyId !== "string") || (record.reviewConfigId !== null && typeof record.reviewConfigId !== "string") || (record.intentProjection !== null && (typeof record.intentProjection !== "object" || record.intentProjection === null))) throw new TypeError("encoded review fact snapshot has an invalid payload");
  const decodeBase64 = (encoded: string): Uint8Array => {
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) throw new TypeError("encoded review fact snapshot has invalid base64");
    const decoded = new Uint8Array(Buffer.from(encoded, "base64"));
    if (Buffer.from(decoded).toString("base64") !== encoded) throw new TypeError("encoded review fact snapshot has noncanonical base64");
    return decoded;
  };
  const files = new Map<string, Uint8Array>();
  let previous: string | undefined;
  for (const item of record.files) {
    if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== "string" || typeof item[1] !== "string" || (previous !== undefined && compareSnapshotPaths(previous, item[0]) >= 0)) throw new TypeError("encoded review fact snapshot has unordered files");
    validateSnapshotPath(item[0]);
    files.set(item[0], decodeBase64(item[1]));
    previous = item[0];
  }
  const snapshot = createReviewFactSnapshotV1({ repository: repository as { readonly owner: string; readonly name: string }, pullRequestNumber: record.pullRequestNumber as number, headSha: record.headSha as string, baseSha: record.baseSha as string, ...(record.reviewPolicyId === null ? {} : { reviewPolicyId: record.reviewPolicyId as string }), ...(record.reviewConfigId === null ? {} : { reviewConfigId: record.reviewConfigId as string }), generation: record.generation as string, manifest: record.manifest as JsonValue, diff: decodeBase64(record.diff), files, ciSummary: record.ciSummary as JsonValue, prMetadata: record.prMetadata as JsonValue, ...(record.intentProjection === null ? {} : { intentProjection: record.intentProjection as PullRequestIntentProjectionV1 }) });
  if (snapshot.digest !== record.digest || new TextDecoder().decode(encodeReviewFactSnapshotV1(snapshot)) !== text) throw new TypeError("encoded review fact snapshot is corrupt or noncanonical");
  return snapshot;
}

export interface GjcLaneReadRequest {
  readonly allocationId: GjcLaneAllocation["id"];
  readonly generation: string;
  readonly snapshotDigest: string;
  readonly sequence: number;
  readonly operation: GjcReviewFactOperation;
  readonly path?: string;
  /** Byte range for binary evidence reads; offsets and lengths are host-enforced. */
  readonly offset?: number;
  readonly length?: number;
}

export type GjcLaneReadReceiptV1 = Readonly<{
  /** Host-validated fact request sequence; no model-generated coordinate. */
  readonly sequence: number;
  readonly operation: "read_diff" | "read_file" | "intent_projection";
  readonly path?: string;
  readonly offset: number;
  readonly bytesRead: number;
  readonly eof: boolean;
  readonly snapshotDigest: string;
}>;

export type GjcLaneCoverageProof = Readonly<{
  readonly manifestRead: boolean;
  readonly prMetadataRead: boolean;
  readonly intentProjectionRead: boolean;
  readonly ciSummaryRead: boolean;
  /** Immutable response byte ranges, including overlapping reads. */
  readonly diffRanges: readonly Readonly<{ readonly offset: number; readonly bytesRead: number; readonly eof: boolean }> [];
  /** Immutable, content-free host receipts for bounded evidence reads. */
  readonly receipts: readonly GjcLaneReadReceiptV1[];
  readonly diffByteLength: number;
  readonly complete: boolean;
}>;

/** Host-owned immutable fact authority. It exposes no filesystem, network, credentials, or checkout. */
export class GjcLaneReadBroker {
  private nextSequence = 0;
  private responseBytes = 0;
  private manifestRead = false;
  private prMetadataRead = false;
  private intentProjectionRead = false;
  private ciSummaryRead = false;
  private readonly diffRanges: Array<{ readonly offset: number; readonly bytesRead: number; readonly eof: boolean }> = [];
  private readonly receipts: Array<GjcLaneReadReceiptV1> = [];
  constructor(
    private readonly allocation: GjcLaneAllocation,
    readonly snapshot: ReviewFactSnapshotV1,
    private readonly maxResponses = 256,
    private readonly maxResponseBytes = 16_777_216,
    private readonly maxReadBytes = 1_000_000,
  ) {}

  read(request: GjcLaneReadRequest): JsonValue {
    if (request.allocationId !== this.allocation.id) throw new Error("broker request has a foreign allocation identity");
    if (request.generation !== this.allocation.generation || request.generation !== this.snapshot.generation) throw new Error("broker request has a foreign generation");
    if (request.snapshotDigest !== this.snapshot.digest) throw new Error("broker request has a foreign snapshot");
    if (!this.allocation.protocolLaneNonce || !this.allocation.protocolSessionNonce || this.allocation.terminal) throw new Error("broker requires a current bound allocation");
    if (request.sequence !== this.nextSequence++ || !Number.isSafeInteger(request.sequence)) throw new Error("broker request sequence is replayed or invalid");
    if (this.nextSequence > this.maxResponses) throw new Error("broker response budget exceeded");
    let value: JsonValue;
    const ranged = request.operation === "read_diff" || request.operation === "read_file";
    if (ranged) {
      if (!Number.isSafeInteger(request.offset) || !Number.isSafeInteger(request.length) ||
        request.offset! < 0 || request.length! < 1 || request.length! > this.maxReadBytes) {
        throw new Error("broker binary read requires a bounded offset and length");
      }
    } else if (request.offset !== undefined || request.length !== undefined) {
      throw new Error("broker range is only valid for diff and file reads");
    }
    const receiptOperation = request.operation === "read_diff" || request.operation === "read_file" || request.operation === "intent_projection";
    if (receiptOperation && this.receipts.length >= GJC_LANE_MAX_COVERAGE_RECEIPTS_V1) throw new Error("broker coverage receipt budget exceeded");
    switch (request.operation) {
      case "manifest": value = this.snapshot.manifest; break;
      case "read_diff": value = textChunk(this.snapshot.diff, request.offset!, request.length!); break;
      case "ci_summary": value = this.snapshot.ciSummary; break;
      case "pr_metadata": value = this.snapshot.prMetadata; break;
      case "intent_projection":
        if (this.allocation.lane !== "A1") throw new Error("broker intent projection is restricted to A1");
        if (this.snapshot.intentProjection === undefined) throw new Error("broker intent projection is unavailable");
        value = this.snapshot.intentProjection as unknown as JsonValue;
        break;
      case "read_file":
        if (!request.path || !/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\0]{1,4096}$/.test(request.path)) throw new Error("broker file path is invalid");
        {
          const bytes = this.snapshot.files.get(request.path);
          value = bytes === undefined
            ? { available: false, reason: "not_in_exact_head_snapshot", path: request.path, encoding: "utf8", offset: request.offset!, bytesRead: 0, eof: true, text: "" }
            : { available: true, path: request.path, ...textChunk(bytes, request.offset!, request.length!) };
        }
        break;
    }
    const bytes = Buffer.byteLength(canonicalizeJson(value));
    if (bytes > this.maxReadBytes || this.responseBytes + bytes > this.maxResponseBytes) throw new Error("broker response byte budget exceeded");
    this.responseBytes += bytes;
    if (request.operation === "manifest") this.manifestRead = true;
    if (request.operation === "pr_metadata") this.prMetadataRead = true;
    if (request.operation === "intent_projection") this.intentProjectionRead = true;
    if (request.operation === "ci_summary") this.ciSummaryRead = true;
    if (request.operation === "read_diff") {
      const chunk = value as { readonly offset: number; readonly bytesRead: number; readonly eof: boolean };
      this.diffRanges.push(Object.freeze({ offset: chunk.offset, bytesRead: chunk.bytesRead, eof: chunk.eof }));
    }
    if (request.operation === "read_diff" || request.operation === "read_file" || request.operation === "intent_projection") {
      const chunk = request.operation === "intent_projection"
        ? { offset: 0, bytesRead: Buffer.byteLength(canonicalizeJson(value)), eof: true }
        : value as { readonly offset: number; readonly bytesRead: number; readonly eof: boolean };
      this.receipts.push(Object.freeze({
        sequence: request.sequence,
        operation: request.operation,
        ...(request.operation === "read_file" ? { path: request.path! } : {}),
        offset: chunk.offset,
        bytesRead: chunk.bytesRead,
        eof: chunk.eof,
        snapshotDigest: this.snapshot.digest,
      }));
    }
    return value;
  }

  coverageProof(): GjcLaneCoverageProof {
    const diffRanges = Object.freeze(this.diffRanges.map((range) => Object.freeze({ ...range })));
    const receipts = Object.freeze(this.receipts.map((receipt) => Object.freeze(receipt)));
    const diffComplete = hasCompleteDiffCoverage(diffRanges, this.snapshot.diff.byteLength);
    return Object.freeze({
      manifestRead: this.manifestRead,
      prMetadataRead: this.prMetadataRead,
      intentProjectionRead: this.intentProjectionRead,
      ciSummaryRead: this.ciSummaryRead,
      diffRanges,
      receipts,
      diffByteLength: this.snapshot.diff.byteLength,
      complete: this.manifestRead && this.prMetadataRead && this.ciSummaryRead &&
        (this.allocation.lane !== "A1" || this.snapshot.intentProjection === undefined || this.intentProjectionRead) && diffComplete,
    });
  }
}

function hasCompleteDiffCoverage(ranges: readonly Readonly<{ readonly offset: number; readonly bytesRead: number; readonly eof: boolean }>[], byteLength: number): boolean {
  if (byteLength === 0) return ranges.some((range) => range.offset === 0 && range.bytesRead === 0 && range.eof);
  const ordered = [...ranges].sort((left, right) => left.offset - right.offset || right.bytesRead - left.bytesRead);
  let coveredThrough = 0;
  for (const range of ordered) {
    if (range.offset > coveredThrough) return false;
    coveredThrough = Math.max(coveredThrough, range.offset + range.bytesRead);
  }
  return coveredThrough === byteLength && ranges.some((range) => range.eof && range.offset + range.bytesRead === byteLength);
}

function textChunk(bytes: Uint8Array, offset: number, length: number): { readonly encoding: "utf8"; readonly offset: number; readonly bytesRead: number; readonly eof: boolean; readonly text: string } {
  const end = Math.min(bytes.byteLength, offset + length);
  const chunk = bytes.subarray(offset, end);
  return {
    encoding: "utf8",
    offset,
    bytesRead: chunk.byteLength,
    eof: end >= bytes.byteLength,
    text: new TextDecoder().decode(chunk),
  };
}
