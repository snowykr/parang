import { canonicalizeJson, sha256Hex, type JsonValue } from "../contracts/canonical.js";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readdir, readFile, realpath, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { createBundleV1, parseChangedPathManifestV1, type BundleContentV1, type ChangedPathManifestEntryV1 } from "../contracts/bundle.js";
import { gjcReviewResultDigest, logicalGjcReviewResultV1, parseGjcReviewResultV1, routeSpecFor, type GjcResultCountersV1, type GjcReviewReceiptV1 } from "../contracts/gjc-review-result.js";
import type { ReviewInputV1 } from "../contracts/review-input.js";
import { parseTimestamp, parseUuid, type Hex, type Timestamp, type Uuid } from "../contracts/schemas.js";
import { parseHex } from "../contracts/schema-primitives.js";
import type { CommandRunner } from "../github-user/types.js";
import type { SealedEvidenceTool } from "../review/types.js";
import { GJC_ROUTE_SPECS_V1, REVIEW_POLICY_VERSION } from "../../contracts/review-policy-v1/policy.js";
type ChangedPath = ChangedPathManifestEntryV1;
export class EvidenceMaterializationError extends Error { constructor(message: string) { super(message); this.name = "EvidenceMaterializationError"; } }
export const MAX_CHANGED_PATHS = 1_000;
export const MAX_CUMULATIVE_BLOB_BYTES = 16_777_216;
export const MAX_BINARY_DIFF_BYTES = 8_388_608;

export type GjcCoverageAuditV1 = Readonly<{
  readonly transcriptDigest: Hex;
  readonly rawCoverageDigest: Hex;
  readonly normalizedCoverageDigest: Hex;
  readonly counters: GjcResultCountersV1;
}>;

/** A transcript captured from a route whose SDK invocation was accepted. */
export type GjcAcceptedTranscriptV1 = Readonly<{
  readonly receiptId: Uuid;
  readonly transcript: ReturnType<SealedEvidenceTool["transcript"]>;
}>;

type PersistedTranscript = Readonly<{
  readonly readerId: Uuid;
  readonly inputDigest: Hex;
  readonly rootDigest: Hex;
  readonly calls: readonly JsonValue[];
  readonly coverageDigest: Hex;
}>;

function normalizedCoverageCalls(calls: readonly JsonValue[]): JsonValue[] {
  return calls
    .map((value) => {
      if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Transcript call is not an object");
      const call = value as Record<string, JsonValue>;
      const op = call.op === undefined ? null : call.op;
      const status = call.status;
      const resultEntryIds = call.resultEntryIds;
      const rawBytes = call.rawBytes;
      if ((op !== null && op !== "list" && op !== "read" && op !== "search") || (status !== "ok" && status !== "error") || !Array.isArray(resultEntryIds) || !resultEntryIds.every((entryId) => typeof entryId === "string") || typeof rawBytes !== "number") {
        throw new TypeError("Transcript call is invalid");
      }
      const readRange = call.readRange;
      if (readRange !== undefined && (readRange === null || typeof readRange !== "object" || Array.isArray(readRange))) throw new TypeError("Transcript read range is invalid");
      return {
        op,
        status,
        resultEntryIds: [...resultEntryIds].sort(),
        rawBytes,
        ...(readRange === undefined ? {} : { readRange }),
      } as JsonValue;
    })
    .sort((left, right) => {
      const leftJson = canonicalizeJson(left);
      const rightJson = canonicalizeJson(right);
      return leftJson < rightJson ? -1 : leftJson > rightJson ? 1 : 0;
    });
}

function coverageDigests(transcript: Readonly<{ readonly calls: readonly JsonValue[] }>): Readonly<{ rawCoverageDigest: Hex; normalizedCoverageDigest: Hex; rawReadBytes: number }> {
  const rawCoverage = { calls: transcript.calls };
  const normalizedCoverage = { calls: normalizedCoverageCalls(transcript.calls) };
  const rawReadBytes = transcript.calls.reduce<number>((total, call) => {
    if (call === null || typeof call !== "object" || Array.isArray(call)) throw new TypeError("Transcript call raw bytes are invalid");
    const rawBytes = (call as Record<string, JsonValue>).rawBytes;
    if (typeof rawBytes !== "number") throw new TypeError("Transcript call raw bytes are invalid");
    return total + rawBytes;
  }, 0);
  return {
    rawCoverageDigest: sha256Hex(canonicalizeJson(rawCoverage)) as Hex,
    normalizedCoverageDigest: sha256Hex(canonicalizeJson(normalizedCoverage)) as Hex,
    rawReadBytes,
  };
}

/**
 * Derives host-owned coverage digests and bounded counters from one sealed
 * reader transcript. Raw coverage preserves the exact call records; the
 * normalized projection removes reader/call-order volatility while retaining
 * every observed result and byte range.
 */
export function gjcCoverageAuditV1(
  tool: SealedEvidenceTool,
  execution: Readonly<{ readonly requestBytes: number; readonly resultBytes: number; readonly outputBytes: number }>,
): GjcCoverageAuditV1 {
  const transcript = tool.transcript();
  const rawCoverage = { calls: transcript.calls };
  const normalizedCalls = transcript.calls
    .map((call) => ({
      op: call.op ?? null,
      status: call.status,
      resultEntryIds: [...call.resultEntryIds].sort(),
      rawBytes: call.rawBytes,
      ...(call.readRange === undefined ? {} : { readRange: call.readRange }),
    }))
    .sort((left, right) => {
      const leftJson = canonicalizeJson(left as unknown as JsonValue);
      const rightJson = canonicalizeJson(right as unknown as JsonValue);
      return leftJson < rightJson ? -1 : leftJson > rightJson ? 1 : 0;
    });
  const normalizedCoverage = { calls: normalizedCalls };
  const rawReadBytes = transcript.calls.reduce((total, call) => total + call.rawBytes, 0);
  const counters = {
    toolCalls: transcript.calls.length,
    requestBytes: execution.requestBytes,
    rawReadBytes,
    resultBytes: execution.resultBytes,
    outputBytes: execution.outputBytes,
  };
  return Object.freeze({
    transcriptDigest: tool.transcriptDigest() as Hex,
    rawCoverageDigest: sha256Hex(canonicalizeJson(rawCoverage as unknown as JsonValue)) as Hex,
    normalizedCoverageDigest: sha256Hex(canonicalizeJson(normalizedCoverage as unknown as JsonValue)) as Hex,
    counters: Object.freeze(counters),
  });
}
async function evidenceCommand(runner: CommandRunner, request: Parameters<CommandRunner>[0]): Promise<Awaited<ReturnType<CommandRunner>>> {
  try { return await runner(request); }
  catch { throw new EvidenceMaterializationError("Evidence command exceeded execution limits"); }
}

function lineCount(bytes: Uint8Array): number {
  return Buffer.from(bytes).toString("utf8").split("\n").length;
}

async function gitBlob(workspacePath: string, runner: CommandRunner, sha: string, path: string): Promise<Uint8Array | undefined> {
  const result = await evidenceCommand(runner, { command: "git", args: ["show", `${sha}:${path}`], env: process.env, cwd: workspacePath, maxStdoutBytes: 8_388_608 });
  if (result.exitCode !== 0) return undefined;
  return result.stdoutBytes ?? new TextEncoder().encode(result.stdout);
}
function changedPathOutput(result: Awaited<ReturnType<CommandRunner>>): string {
  if (result.stdoutBytes === undefined) return result.stdout;
  try { return new TextDecoder("utf-8", { fatal: true }).decode(result.stdoutBytes); }
  catch { throw new EvidenceMaterializationError("Changed paths contain invalid UTF-8"); }
}
function sealBundle(inputDigest: Hex, contents: readonly BundleContentV1[], expiresAt: Timestamp): ReturnType<typeof createBundleV1> {
  try { return createBundleV1(inputDigest, contents, expiresAt); }
  catch { throw new EvidenceMaterializationError("Cannot seal materialized evidence"); }
}

function parseChangedPaths(output: string): ChangedPath[] {
  const values = output.split("\0");
  const changed: ChangedPath[] = [];
  for (let index = 0; index < values.length;) {
    const status = values[index++]!;
    if (!status) continue;
    const code = status[0];
    if (code === "R") {
      const oldPath = values[index++]!, newPath = values[index++]!;
      if (oldPath && newPath) changed.push({ status: "R", oldPath, newPath });
      else throw new TypeError("Cannot enumerate review manifest: invalid rename");
    } else {
      const path = values[index++]!;
      if (path && (code === "A" || code === "D" || code === "M" || code === "T")) {
        const manifestCode = code === "T" ? "M" : code;
        changed.push({ status: manifestCode, oldPath: manifestCode === "A" ? null : path, newPath: manifestCode === "D" ? null : path });
      }
      else throw new TypeError(`Cannot enumerate review manifest: unsupported status ${status}`);
    }
  }
  return changed;
}


export async function materializeExactHeadBundle(workspacePath: string, runner: CommandRunner, input: ReviewInputV1, contextValue: JsonValue, observations: Readonly<{ checks: JsonValue; protection: JsonValue }>): Promise<ReturnType<typeof createBundleV1> & Readonly<{ changedPaths: readonly ChangedPathManifestEntryV1[]; pathEntries: ReadonlyMap<string, Uuid>; ciEntryId: Uuid }>> {
  const names = await evidenceCommand(runner, { command: "git", args: ["diff", "--name-status", "-z", "-M", `${input.baseSha}..${input.headSha}`], env: process.env, cwd: workspacePath });
  if (names.exitCode !== 0) throw new EvidenceMaterializationError("Cannot enumerate review manifest");
  let changed: readonly ChangedPathManifestEntryV1[];
  try { changed = parseChangedPathManifestV1(parseChangedPaths(changedPathOutput(names))); }
  catch (error) { if (error instanceof EvidenceMaterializationError) throw error; throw new EvidenceMaterializationError("Cannot enumerate review manifest"); }
  if (changed.length > MAX_CHANGED_PATHS) throw new EvidenceMaterializationError("Changed path limit exceeded");
  const contents: BundleContentV1[] = [];
  const pathDigests = new Map<string, string>();
  const pathLines = new Map<string, number>();
  let totalBlobBytes = 0;
  const addBlob = async (sha: string, path: string, side: "base" | "head"): Promise<void> => {
    const bytes = await gitBlob(workspacePath, runner, sha, path);
    if (bytes === undefined) throw new EvidenceMaterializationError(`Cannot materialize ${side} blob for ${path}`);
    if (bytes.byteLength === 0) throw new EvidenceMaterializationError(`Cannot seal empty ${side} blob for ${path}`);
    if (bytes.byteLength > 8_388_608) throw new EvidenceMaterializationError(`Cannot seal oversized ${side} blob for ${path}`);
    totalBlobBytes += bytes.byteLength;
    if (totalBlobBytes > MAX_CUMULATIVE_BLOB_BYTES) throw new EvidenceMaterializationError("Cumulative blob limit exceeded");
    contents.push({ kind: "blob", bytes });
    pathDigests.set(`${side}:${path}`, createHash("sha256").update(bytes).digest("hex"));
    pathLines.set(`${side}:${path}`, lineCount(bytes));
  };
  for (const change of changed) {
    if (change.oldPath !== null) await addBlob(input.baseSha, change.oldPath, "base");
    if (change.newPath !== null) await addBlob(input.headSha, change.newPath, "head");
  }
  const diff = await evidenceCommand(runner, { command: "git", args: ["diff", "--no-ext-diff", "--binary", "-M", `${input.baseSha}..${input.headSha}`], env: process.env, cwd: workspacePath, maxStdoutBytes: MAX_BINARY_DIFF_BYTES });
  if (diff.exitCode !== 0) throw new EvidenceMaterializationError("Cannot materialize exact-head diff");
  const diffBytes = diff.stdoutBytes ?? new TextEncoder().encode(diff.stdout);
  if (diffBytes.byteLength > MAX_BINARY_DIFF_BYTES) throw new EvidenceMaterializationError("Binary diff limit exceeded");
  if (diffBytes.byteLength > 0) contents.push({ kind: "diff", bytes: diffBytes });
  const manifest = changed.map((change) => ({ ...change, baseBlob: change.oldPath === null ? null : pathDigests.get(`base:${change.oldPath}`) ?? null, headBlob: change.newPath === null ? null : pathDigests.get(`head:${change.newPath}`) ?? null }));
  contents.push({ kind: "manifest", bytes: new TextEncoder().encode(canonicalizeJson(manifest as JsonValue)) });
  contents.push({ kind: "line_map", bytes: new TextEncoder().encode(canonicalizeJson(manifest.map((change) => ({ ...change, oldLines: change.oldPath === null ? null : pathLines.get(`base:${change.oldPath}`) ?? null, newLines: change.newPath === null ? null : pathLines.get(`head:${change.newPath}`) ?? null })) as JsonValue)) });
  contents.push({ kind: "context", bytes: new TextEncoder().encode(canonicalizeJson({ context: contextValue, untrustedPullRequestText: input.untrustedPullRequestText } as JsonValue)) });
  contents.push({ kind: "goal", bytes: new TextEncoder().encode(canonicalizeJson({ pullRequestNumber: input.pullRequestNumber, headSha: input.headSha, baseSha: input.baseSha, untrustedPullRequestText: input.untrustedPullRequestText } as JsonValue)) });
  contents.push({ kind: "policy", bytes: new TextEncoder().encode(canonicalizeJson({ reviewPolicyId: input.reviewPolicyId, reviewConfigId: input.reviewConfigId, version: REVIEW_POLICY_VERSION, routes: GJC_ROUTE_SPECS_V1 } as unknown as JsonValue)) });
  contents.push({ kind: "intent", bytes: new TextEncoder().encode(canonicalizeJson({ trust: "untrusted", pullRequest: input.untrustedPullRequestText } as JsonValue)) });
  contents.push({ kind: "ci", bytes: new TextEncoder().encode(canonicalizeJson(observations.checks)) });
  contents.push({ kind: "protection", bytes: new TextEncoder().encode(canonicalizeJson(observations.protection)) });
  const expiresAt = parseTimestamp(new Date(Date.now() + 60 * 60 * 1000).toISOString()) as Timestamp;
  const preliminary = sealBundle(input.inputDigest, contents, expiresAt);
  const pathEntries = new Map<string, Uuid>();
  for (const [path, digest] of pathDigests) {
    const entry = preliminary.bundle.entries.find((candidate) => candidate.kind === "blob" && candidate.digest === digest);
    if (!entry) throw new TypeError(`Missing sealed entry for ${path}`);
    pathEntries.set(path, entry.entryId);
    pathEntries.set(path.slice(path.indexOf(":") + 1), entry.entryId);
  }
  contents.push({ kind: "callsite_index", bytes: new TextEncoder().encode(canonicalizeJson({ manifest, paths: [...pathEntries].map(([path, entryId]) => ({ path, entryId })) } as JsonValue)) });
  const materialized = sealBundle(input.inputDigest, contents, expiresAt);
  const ciEntry = materialized.bundle.entries.find((entry) => entry.kind === "ci");
  if (!ciEntry) throw new TypeError("Missing sealed exact-head CI observation");
  return Object.freeze({ ...materialized, changedPaths: changed, pathEntries, ciEntryId: ciEntry.entryId });
}
function wasSuccessfullyRead(tools: readonly SealedEvidenceTool[], entryId: Uuid, size: number): boolean {
  const ranges = tools.flatMap((tool) => tool.transcript().calls)
    .filter((call) => call.status === "ok" && call.readRange?.entryId === entryId && call.readRange.length > 0)
    .map((call) => call.readRange!)
    .sort((left, right) => left.offset - right.offset);
  let coveredUntil = 0;
  for (const range of ranges) {
    if (range.offset > coveredUntil) return false;
    coveredUntil = Math.max(coveredUntil, range.offset + range.length);
    if (coveredUntil >= size) return true;
  }
  return false;
}
export function hasCompleteChangedPathEvidence(sealed: Awaited<ReturnType<typeof materializeExactHeadBundle>>, acceptedTools: readonly SealedEvidenceTool[]): boolean {
  const read = (entryId: Uuid | undefined): boolean => {
    const entry = entryId === undefined ? undefined : sealed.bundle.entries.find((candidate) => candidate.entryId === entryId);
    return entry !== undefined && wasSuccessfullyRead(acceptedTools, entry.entryId, entry.size);
  };
  const entry = (kind: BundleContentV1["kind"]) => sealed.bundle.entries.find((candidate) => candidate.kind === kind)?.entryId;
  return read(entry("diff")) && read(entry("manifest")) && sealed.changedPaths.every((path) =>
    (path.oldPath === null || read(sealed.pathEntries.get(`base:${path.oldPath}`)))
    && (path.newPath === null || read(sealed.pathEntries.get(`head:${path.newPath}`))));
}

export class ModelEvidenceValidationError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = "ModelEvidenceValidationError";
  }
}
export function modelEvidenceIsValid(validate: () => void): boolean {
  try { validate(); return true; } catch (error) {
    if (error instanceof ModelEvidenceValidationError) return false;
    throw error;
  }
}

export function validateFindingEvidence(finding: { readonly path: string; readonly range: { readonly start: number; readonly end: number }; readonly evidenceIds: readonly string[] }, sealed: Awaited<ReturnType<typeof materializeExactHeadBundle>>, acceptedTool: SealedEvidenceTool): void {
  const entryId = sealed.pathEntries.get(finding.path);
  if (!entryId || !finding.evidenceIds.includes(entryId)) throw new ModelEvidenceValidationError(`Finding ${finding.path} is not bound to its sealed file entry`);
  const entry = sealed.entries.get(entryId);
  if (!entry) throw new ModelEvidenceValidationError(`Finding ${finding.path} references a missing sealed entry`);
  const lines = Buffer.from(entry.bytes).toString("utf8").split("\n").length;
  if (finding.range.start < 1 || finding.range.end < finding.range.start || finding.range.end > lines) throw new ModelEvidenceValidationError(`Finding ${finding.path} has an invalid sealed range`);
  for (const evidenceId of finding.evidenceIds) {
    const manifest = sealed.bundle.entries.find((candidate) => candidate.entryId === evidenceId);
    if (!manifest) throw new ModelEvidenceValidationError(`Finding ${finding.path} references orphan evidence`);
    const bytes = sealed.entries.get(manifest.entryId);
    if (!bytes || bytes.manifest.digest !== manifest.digest || bytes.bytes.byteLength !== manifest.size) throw new ModelEvidenceValidationError("Finding evidence is not sealed");
    if (!wasSuccessfullyRead([acceptedTool], manifest.entryId, manifest.size)) throw new ModelEvidenceValidationError(`Finding ${finding.path} cites evidence that was not successfully read by its accepted conversation`);
  }
}
export interface EvidenceAttempt {
  readonly runId: string;
  readonly attempt: number;
}

function isEvidencePathWithinRoot(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path.length > 0 && path !== ".." && !path.startsWith(`..${sep}`) && !path.startsWith(sep);
}

async function assertEvidencePathWithinRoot(root: string, target: string): Promise<void> {
  const parent = await realpath(dirname(target));
  if (!isEvidencePathWithinRoot(root, parent)) throw new TypeError("Evidence output escapes evidence root");
  try {
    const existing = await realpath(target);
    if (!isEvidencePathWithinRoot(root, existing)) throw new TypeError("Evidence output escapes evidence root");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (!isEvidencePathWithinRoot(root, join(parent, basename(target)))) throw new TypeError("Evidence output escapes evidence root");
  }
}

async function ensureEvidenceDirectory(root: string, directory: string): Promise<string> {
  await mkdir(directory, { recursive: true });
  const resolved = await realpath(directory);
  if (!isEvidencePathWithinRoot(root, resolved)) throw new TypeError("Evidence output escapes evidence root");
  return resolved;
}

function resultRecords(value: JsonValue): readonly Readonly<{ resultId: Uuid; bytes: Uint8Array }>[] {
  const records = new Map<Uuid, Uint8Array>();
  const visit = (candidate: JsonValue): void => {
    if (Array.isArray(candidate)) {
      for (const item of candidate) visit(item);
      return;
    }
    if (candidate === null || typeof candidate !== "object") return;
    const record = candidate as Record<string, JsonValue>;
    if (typeof record.resultId === "string") {
      const resultId = parseUuid(record.resultId);
      const bytes = new TextEncoder().encode(canonicalizeJson(candidate));
      const existing = records.get(resultId);
      if (existing !== undefined && !Buffer.from(existing).equals(Buffer.from(bytes))) throw new TypeError(`Result ${resultId} has conflicting immutable bytes`);
      records.set(resultId, bytes);
    }
    for (const item of Object.values(record)) visit(item);
  };
  visit(value);
  return [...records].map(([resultId, bytes]) => ({ resultId, bytes }));
}

function canonicalTranscriptBytes(transcript: ReturnType<SealedEvidenceTool["transcript"]>): Uint8Array {
  return new TextEncoder().encode(canonicalizeJson(transcript as unknown as JsonValue));
}

function parsePersistedTranscript(bytes: Uint8Array): PersistedTranscript {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new TypeError("Persisted transcript is not canonical JSON");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Persisted transcript is not an object");
  const source = value as Record<string, unknown>;
  const expectedFields = ["readerId", "inputDigest", "rootDigest", "calls", "coverageDigest"];
  if (Object.keys(source).some((field) => !expectedFields.includes(field)) || expectedFields.some((field) => !Object.hasOwn(source, field))) throw new TypeError("Persisted transcript fields are invalid");
  if (!Array.isArray(source.calls)) throw new TypeError("Persisted transcript calls are invalid");
  const readerId = parseUuid(source.readerId);
  const inputDigest = parseHex(source.inputDigest, 64, 64) as Hex;
  const rootDigest = parseHex(source.rootDigest, 64, 64) as Hex;
  const coverageDigest = parseHex(source.coverageDigest, 64, 64) as Hex;
  const calls = source.calls as JsonValue[];
  for (const [index, value] of calls.entries()) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Persisted transcript call is invalid");
    const call = value as Record<string, unknown>;
    if (!Number.isSafeInteger(call.callIndex) || call.callIndex !== index) throw new TypeError("Persisted transcript call index is invalid");
    if (typeof call.op !== "string" || !["list", "read", "search"].includes(call.op)) throw new TypeError("Persisted transcript call operation is invalid");
    parseHex(call.argsDigest, 64, 64);
    if (call.status !== "ok" && call.status !== "error") throw new TypeError("Persisted transcript call status is invalid");
    if (!Array.isArray(call.resultEntryIds) || !call.resultEntryIds.every((entryId) => { try { parseUuid(entryId); return true; } catch { return false; } })) throw new TypeError("Persisted transcript result entry IDs are invalid");
    if (!Number.isSafeInteger(call.rawBytes) || (call.rawBytes as number) < 0) throw new TypeError("Persisted transcript raw bytes are invalid");
    if (call.readRange !== undefined) {
      if (call.readRange === null || typeof call.readRange !== "object" || Array.isArray(call.readRange)) throw new TypeError("Persisted transcript read range is invalid");
      const range = call.readRange as Record<string, unknown>;
      parseUuid(range.entryId);
      if (!Number.isSafeInteger(range.offset) || (range.offset as number) < 0 || !Number.isSafeInteger(range.length) || (range.length as number) <= 0) throw new TypeError("Persisted transcript read range is invalid");
    }
  }
  const canonical = canonicalizeJson(value as JsonValue);
  if (new TextDecoder().decode(bytes) !== canonical) throw new TypeError("Persisted transcript is not canonical JSON");
  const transcriptPreimage = { readerId, inputDigest, rootDigest, calls };
  const recomputedTranscriptDigest = sha256Hex(canonicalizeJson(transcriptPreimage)) as Hex;
  if (coverageDigest !== recomputedTranscriptDigest) throw new TypeError("Persisted transcript coverage digest does not match its preimage");
  return Object.freeze({ readerId, inputDigest, rootDigest, calls: Object.freeze(calls), coverageDigest });
}

type ValidatedReceiptWrite = Readonly<{
  readonly receipt: GjcReviewReceiptV1;
  readonly resultBytes: Uint8Array;
  readonly logicalBytes: Uint8Array;
  readonly transcriptBytes: Uint8Array;
}>;

async function validateImmutableTarget(root: string, directory: string, name: string, bytes: Uint8Array): Promise<void> {
  const target = join(directory, name);
  await assertEvidencePathWithinRoot(root, target);
  try {
    const existing = await readFile(target);
    if (!Buffer.from(existing).equals(Buffer.from(bytes))) throw new TypeError(`Immutable evidence differs at ${target}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function reconcileEvidenceTemps(directory: string): Promise<void> {
  for (const name of await readdir(directory)) if (name.includes(".tmp-")) await unlink(`${directory}/${name}`);
}

async function writeImmutable(root: string, directory: string, name: string, bytes: Uint8Array): Promise<void> {
  const target = `${directory}/${name}`;
  await assertEvidencePathWithinRoot(root, target);
  const matches = async (): Promise<boolean> => Buffer.from(await readFile(target)).equals(Buffer.from(bytes));
  try {
    if (await matches()) return;
    throw new TypeError(`Immutable evidence differs at ${target}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporary = `${target}.tmp-${randomUUID()}`;
  await assertEvidencePathWithinRoot(root, temporary);
  await writeFile(temporary, bytes, { flag: "wx" });
  try {
    await assertEvidencePathWithinRoot(root, target);
    await link(temporary, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    if (!await matches()) throw new TypeError(`Immutable evidence differs at ${target}`);
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

export async function persistEvidence(
  evidenceRoot: string | undefined,
  evidenceAttempt: EvidenceAttempt,
  sealed: Awaited<ReturnType<typeof materializeExactHeadBundle>>,
  input: ReviewInputV1,
  results: JsonValue,
  receipts: readonly GjcReviewReceiptV1[] = [],
  acceptedTranscripts: readonly GjcAcceptedTranscriptV1[] = [],
): Promise<void> {
  const runId = parseUuid(evidenceAttempt.runId);
  if (evidenceRoot === undefined) return;
  if (!Number.isSafeInteger(evidenceAttempt.attempt) || evidenceAttempt.attempt < 1) throw new TypeError("Evidence attempt must be positive");
  if (receipts.length !== acceptedTranscripts.length) throw new TypeError("Every persisted receipt must have one accepted transcript");
  await mkdir(evidenceRoot, { recursive: true });
  const root = await realpath(evidenceRoot);
  const directory = await ensureEvidenceDirectory(root, join(root, "runs", runId, "attempts", String(evidenceAttempt.attempt)));
  const resultsDirectory = await ensureEvidenceDirectory(root, join(directory, "results"));
  const receiptsDirectory = await ensureEvidenceDirectory(root, join(directory, "receipts"));
  const transcriptsDirectory = await ensureEvidenceDirectory(root, join(receiptsDirectory, "transcripts"));
  await reconcileEvidenceTemps(directory);
  await reconcileEvidenceTemps(resultsDirectory);
  await reconcileEvidenceTemps(receiptsDirectory);
  await reconcileEvidenceTemps(transcriptsDirectory);
  const resultEntries = resultRecords(results);
  const resultManifest = new TextEncoder().encode(canonicalizeJson(results));
  const bundleBytes = new TextEncoder().encode(canonicalizeJson(sealed.bundle as unknown as JsonValue));
  const inputBytes = new TextEncoder().encode(canonicalizeJson(input as unknown as JsonValue));
  const resultManifestName = `manifest-${sha256Hex(new TextDecoder().decode(resultManifest))}.json`;
  const transcriptByReceiptId = new Map<string, { readonly bytes: Uint8Array; readonly transcript: PersistedTranscript }>();
  for (const accepted of acceptedTranscripts) {
    const receiptId = parseUuid(accepted.receiptId);
    const bytes = canonicalTranscriptBytes(accepted.transcript);
    const transcript = parsePersistedTranscript(bytes);
    const previous = transcriptByReceiptId.get(receiptId);
    if (previous !== undefined && !Buffer.from(previous.bytes).equals(Buffer.from(bytes))) throw new TypeError(`Transcript ${receiptId} has conflicting immutable bytes`);
    transcriptByReceiptId.set(receiptId, { bytes, transcript });
  }
  const receiptBytesById = new Map<string, string>();
  const uniqueReceipts = new Map<string, GjcReviewReceiptV1>();
  const validatedReceipts: ValidatedReceiptWrite[] = [];
  for (const receipt of receipts) {
    const receiptId = parseUuid(receipt.result.resultId);
    const accepted = transcriptByReceiptId.get(receiptId);
    if (accepted === undefined) throw new TypeError(`Receipt ${receiptId} is missing its accepted transcript`);
    const transcript = accepted.transcript;
    parseGjcReviewResultV1(receipt.result, {
      routeId: receipt.result.routeId,
      snapshot: receipt.result.snapshot,
      routeSpec: routeSpecFor(receipt.result.routeId),
      promptDigest: receipt.result.promptDigest,
    });
    const snapshot = receipt.result.snapshot;
    if (snapshot.inputDigest !== input.inputDigest || snapshot.rootDigest !== sealed.bundle.rootDigest || snapshot.headSha !== input.headSha || snapshot.baseSha !== input.baseSha || snapshot.reviewPolicyId !== input.reviewPolicyId || snapshot.reviewConfigId !== input.reviewConfigId) {
      throw new TypeError(`Receipt ${receiptId} is not bound to the exact evidence snapshot`);
    }
    if (transcript.inputDigest !== input.inputDigest || transcript.rootDigest !== sealed.bundle.rootDigest || transcript.readerId !== receipt.result.audit.readerId) throw new TypeError(`Transcript ${receiptId} is not bound to its receipt and evidence snapshot`);
    if (transcript.coverageDigest !== receipt.result.audit.transcriptDigest) throw new TypeError(`Transcript ${receiptId} does not match its receipt transcript digest`);
    const coverage = coverageDigests(transcript);
    if (coverage.rawCoverageDigest !== receipt.result.audit.rawCoverageDigest || coverage.normalizedCoverageDigest !== receipt.logical.normalizedCoverageDigest) throw new TypeError(`Transcript ${receiptId} does not match its receipt coverage digests`);
    if (coverage.rawReadBytes !== receipt.result.audit.counters.rawReadBytes || transcript.calls.length !== receipt.result.audit.counters.toolCalls) throw new TypeError(`Transcript ${receiptId} does not match its receipt counters`);
    if (gjcReviewResultDigest(receipt.result) !== receipt.result.resultDigest) throw new TypeError(`Receipt ${receiptId} has a noncanonical result digest`);
    const logical = logicalGjcReviewResultV1(receipt.result, receipt.logical.normalizedCoverageDigest);
    if (canonicalizeJson(logical as unknown as JsonValue) !== canonicalizeJson(receipt.logical as unknown as JsonValue)) throw new TypeError(`Receipt ${receiptId} has a noncanonical logical projection`);
    const resultJson = canonicalizeJson(receipt.result as unknown as JsonValue);
    const previousResultJson = receiptBytesById.get(receiptId);
    if (previousResultJson !== undefined && previousResultJson !== resultJson) throw new TypeError(`Receipt ${receiptId} has conflicting immutable bytes`);
    receiptBytesById.set(receiptId, resultJson);
    const previousReceipt = uniqueReceipts.get(receiptId);
    if (previousReceipt !== undefined && canonicalizeJson(previousReceipt.logical as unknown as JsonValue) !== canonicalizeJson(receipt.logical as unknown as JsonValue)) throw new TypeError(`Receipt ${receiptId} has conflicting logical bytes`);
    uniqueReceipts.set(receiptId, receipt);
    const resultBytes = new TextEncoder().encode(resultJson);
    const logicalBytes = new TextEncoder().encode(canonicalizeJson(receipt.logical as unknown as JsonValue));
    validatedReceipts.push({ receipt, resultBytes, logicalBytes, transcriptBytes: accepted.bytes });
  }
  if (transcriptByReceiptId.size !== uniqueReceipts.size) throw new TypeError("Accepted transcript batch contains an unreferenced route transcript");
  const receiptRefs = [...uniqueReceipts.values()].map((receipt) => ({
    routeId: receipt.result.routeId,
    receiptId: parseUuid(receipt.result.resultId),
    resultDigest: receipt.result.resultDigest,
    logicalDigest: receipt.logical.logicalDigest,
    transcriptPath: `receipts/transcripts/${parseUuid(receipt.result.resultId)}.json`,
    transcriptDigest: receipt.result.audit.transcriptDigest,
    rawCoverageDigest: receipt.result.audit.rawCoverageDigest,
    normalizedCoverageDigest: receipt.logical.normalizedCoverageDigest,
    ...(receipt.result.payload.kind === "challenger2" ? { candidateId: receipt.result.payload.result.candidateId } : {}),
  }));
  const receiptManifest = new TextEncoder().encode(canonicalizeJson(receiptRefs as unknown as JsonValue));
  const receiptManifestName = `manifest-${sha256Hex(new TextDecoder().decode(receiptManifest))}.json`;
  const plannedWrites: Array<Readonly<{ directory: string; name: string; bytes: Uint8Array }>> = [
    { directory, name: "bundle.json", bytes: bundleBytes },
    { directory, name: "input.json", bytes: inputBytes },
    ...resultEntries.map(({ resultId, bytes }) => ({ directory: resultsDirectory, name: `${resultId}.json`, bytes })),
    { directory: resultsDirectory, name: resultManifestName, bytes: resultManifest },
    ...validatedReceipts.flatMap(({ receipt, resultBytes, logicalBytes, transcriptBytes }) => [
      { directory: receiptsDirectory, name: `${parseUuid(receipt.result.resultId)}.json`, bytes: resultBytes },
      { directory: receiptsDirectory, name: `${parseUuid(receipt.result.resultId)}.logical.json`, bytes: logicalBytes },
      { directory: transcriptsDirectory, name: `${parseUuid(receipt.result.resultId)}.json`, bytes: transcriptBytes },
    ]),
    { directory: receiptsDirectory, name: receiptManifestName, bytes: receiptManifest },
    ...[...sealed.entries].map(([entryId, entry]) => ({ directory, name: `entry-${entryId}.bin`, bytes: entry.bytes })),
  ];
  for (const planned of plannedWrites) await validateImmutableTarget(root, planned.directory, planned.name, planned.bytes);
  for (const planned of plannedWrites) await writeImmutable(root, planned.directory, planned.name, planned.bytes);
}
export function validateDispositionEvidence(disposition: { readonly candidateId: string; readonly disposition: string; readonly evidenceIds: readonly string[] }, sealed: Awaited<ReturnType<typeof materializeExactHeadBundle>>, route: "Challenger1" | "Challenger2", acceptedTool: SealedEvidenceTool): void {
  const material = disposition.disposition === "CONFIRM" || disposition.disposition === "REJECT" || disposition.disposition === "CHANGE_PRIORITY";
  if (material && disposition.evidenceIds.length === 0) throw new ModelEvidenceValidationError(`${route} material disposition for ${disposition.candidateId} requires sealed evidence`);
  for (const evidenceId of disposition.evidenceIds) {
    const manifest = sealed.bundle.entries.find((candidate) => candidate.entryId === evidenceId);
    const entry = manifest === undefined ? undefined : sealed.entries.get(manifest.entryId);
    if (!manifest || !entry || entry.manifest.digest !== manifest.digest || entry.bytes.byteLength !== manifest.size) throw new ModelEvidenceValidationError(`${route} disposition for ${disposition.candidateId} references orphan evidence`);
    if (!wasSuccessfullyRead([acceptedTool], manifest.entryId, manifest.size)) throw new ModelEvidenceValidationError(`${route} disposition for ${disposition.candidateId} cites evidence that was not successfully read by its accepted conversation`);
  }
}