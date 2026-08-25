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

export function createReviewFactSnapshotV1(input: Omit<ReviewFactSnapshotV1, "schemaVersion" | "digest">): ReviewFactSnapshotV1 {
  if (!input.generation || input.diff.byteLength > 8_388_608 || input.files.size > 1_000) throw new TypeError("review fact snapshot exceeds authority bounds");
  for (const [path, bytes] of input.files) {
    if (!/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\0]{1,4096}$/.test(path) || bytes.byteLength > 8_388_608) throw new TypeError("review fact snapshot contains an invalid file path or size");
  }
  const digest = sha256Hex(canonicalizeJson({
    schemaVersion: 1, repository: input.repository, pullRequestNumber: input.pullRequestNumber,
    headSha: input.headSha, baseSha: input.baseSha, reviewPolicyId: input.reviewPolicyId ?? null,
    reviewConfigId: input.reviewConfigId ?? null, generation: input.generation, manifest: input.manifest,
    diff: Buffer.from(input.diff).toString("base64"),
    files: [...input.files].sort(([a], [b]) => a.localeCompare(b)).map(([path, bytes]) => [path, Buffer.from(bytes).toString("base64")]),
    ciSummary: input.ciSummary, prMetadata: input.prMetadata, intentProjection: input.intentProjection ?? null,
  } as unknown as JsonValue));
  return Object.freeze({ ...input, schemaVersion: 1, diff: new Uint8Array(input.diff), files: new Map([...input.files].map(([path, bytes]) => [path, new Uint8Array(bytes)])), digest });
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
