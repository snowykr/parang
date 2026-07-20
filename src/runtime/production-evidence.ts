import { canonicalizeJson, sha256Hex, type JsonValue } from "../contracts/canonical.js";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { createBundleV1, parseChangedPathManifestV1, type BundleContentV1, type ChangedPathManifestEntryV1 } from "../contracts/bundle.js";
import type { ReviewInputV1 } from "../contracts/review-input.js";
import { parseTimestamp, parseUuid, type Hex, type Timestamp, type Uuid } from "../contracts/schemas.js";
import type { CommandRunner } from "../github-user/types.js";
import type { ProviderTool } from "../providers/types.js";
import { REVIEW_POLICY_VERSION, DEFAULT_PROVIDER_ROUTES_V1 } from "../../contracts/review-policy-v1/policy.js";
type ChangedPath = ChangedPathManifestEntryV1;
export class EvidenceMaterializationError extends Error { constructor(message: string) { super(message); this.name = "EvidenceMaterializationError"; } }
export const MAX_CHANGED_PATHS = 1_000;
export const MAX_CUMULATIVE_BLOB_BYTES = 16_777_216;
export const MAX_BINARY_DIFF_BYTES = 8_388_608;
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
  contents.push({ kind: "policy", bytes: new TextEncoder().encode(canonicalizeJson({ reviewPolicyId: input.reviewPolicyId, reviewConfigId: input.reviewConfigId, version: REVIEW_POLICY_VERSION, routes: DEFAULT_PROVIDER_ROUTES_V1 } as unknown as JsonValue)) });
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
function wasSuccessfullyRead(tools: readonly ProviderTool[], entryId: Uuid, size: number): boolean {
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
export function hasCompleteChangedPathEvidence(sealed: Awaited<ReturnType<typeof materializeExactHeadBundle>>, acceptedTools: readonly ProviderTool[]): boolean {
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

export function validateFindingEvidence(finding: { readonly path: string; readonly range: { readonly start: number; readonly end: number }; readonly evidenceIds: readonly string[] }, sealed: Awaited<ReturnType<typeof materializeExactHeadBundle>>, acceptedTool: ProviderTool): void {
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

async function reconcileEvidenceTemps(directory: string): Promise<void> {
  for (const name of await readdir(directory)) if (name.includes(".tmp-")) await unlink(`${directory}/${name}`);
}

async function writeImmutable(directory: string, name: string, bytes: Uint8Array): Promise<void> {
  const target = `${directory}/${name}`;
  const matches = async (): Promise<boolean> => Buffer.from(await readFile(target)).equals(Buffer.from(bytes));
  try {
    if (await matches()) return;
    throw new TypeError(`Immutable evidence differs at ${target}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporary = `${target}.tmp-${randomUUID()}`;
  await writeFile(temporary, bytes, { flag: "wx" });
  try {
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

export async function persistEvidence(evidenceRoot: string | undefined, evidenceAttempt: EvidenceAttempt, sealed: Awaited<ReturnType<typeof materializeExactHeadBundle>>, input: ReviewInputV1, results: JsonValue): Promise<void> {
  if (evidenceRoot === undefined) return;
  if (!Number.isSafeInteger(evidenceAttempt.attempt) || evidenceAttempt.attempt < 1) throw new TypeError("Evidence attempt must be positive");
  const directory = `${evidenceRoot}/runs/${evidenceAttempt.runId}/attempts/${evidenceAttempt.attempt}`;
  await mkdir(`${directory}/results`, { recursive: true });
  await reconcileEvidenceTemps(directory);
  await reconcileEvidenceTemps(`${directory}/results`);
  const resultEntries = resultRecords(results);
  const resultManifest = new TextEncoder().encode(canonicalizeJson(results));
  await writeImmutable(directory, "bundle.json", new TextEncoder().encode(canonicalizeJson(sealed.bundle as unknown as JsonValue)));
  await writeImmutable(directory, "input.json", new TextEncoder().encode(canonicalizeJson(input as unknown as JsonValue)));
  for (const { resultId, bytes } of resultEntries) await writeImmutable(`${directory}/results`, `${resultId}.json`, bytes);
  await writeImmutable(`${directory}/results`, `manifest-${sha256Hex(new TextDecoder().decode(resultManifest))}.json`, resultManifest);
  for (const [entryId, entry] of sealed.entries) await writeImmutable(directory, `entry-${entryId}.bin`, entry.bytes);
}
export function validateDispositionEvidence(disposition: { readonly candidateId: string; readonly disposition: string; readonly evidenceIds: readonly string[] }, sealed: Awaited<ReturnType<typeof materializeExactHeadBundle>>, route: "Challenger1" | "Challenger2", acceptedTool: ProviderTool): void {
  const material = disposition.disposition === "CONFIRM" || disposition.disposition === "REJECT" || disposition.disposition === "CHANGE_PRIORITY";
  if (material && disposition.evidenceIds.length === 0) throw new ModelEvidenceValidationError(`${route} material disposition for ${disposition.candidateId} requires sealed evidence`);
  for (const evidenceId of disposition.evidenceIds) {
    const manifest = sealed.bundle.entries.find((candidate) => candidate.entryId === evidenceId);
    const entry = manifest === undefined ? undefined : sealed.entries.get(manifest.entryId);
    if (!manifest || !entry || entry.manifest.digest !== manifest.digest || entry.bytes.byteLength !== manifest.size) throw new ModelEvidenceValidationError(`${route} disposition for ${disposition.candidateId} references orphan evidence`);
    if (!wasSuccessfullyRead([acceptedTool], manifest.entryId, manifest.size)) throw new ModelEvidenceValidationError(`${route} disposition for ${disposition.candidateId} cites evidence that was not successfully read by its accepted conversation`);
  }
}