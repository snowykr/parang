import { canonicalizeJson, type JsonValue } from "../contracts/canonical.js";
import type { CommandRunner } from "../github-user/types.js";
import type { PullRequestIntentProjectionV1 } from "../github-user/pr-intent.js";
import { createReviewFactSnapshotV1, encodeReviewFactSnapshotV1, type ReviewFactSnapshotV1 } from "./gjc-lane-broker.js";
import { preflightExactHeadCheckoutV1, type ExactHeadCheckoutDescriptorV1 } from "./gjc-controller-worktree.js";

export class ExactHeadSnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExactHeadSnapshotError";
  }
}

const MAX_CHANGED_PATHS = 1_000;
const MAX_FILE_BYTES = 8_388_608;
const MAX_TOTAL_FILE_BYTES = 16_777_216;

type ChangedPath = Readonly<{ readonly status: "A" | "D" | "M" | "R"; readonly oldPath: string | null; readonly newPath: string | null }>;

export type ExactHeadCheckoutVerificationResult =
  | Readonly<{ readonly ok: true; readonly descriptor: ExactHeadCheckoutDescriptorV1; readonly workspacePath: string; readonly snapshot: ReviewFactSnapshotV1 }>
  | Readonly<{ readonly ok: false; readonly code: "invalid_descriptor" | "workspace_unavailable" | "checkout_unavailable" | "unsafe_checkout" | "snapshot_unauthenticated" | "snapshot_mismatch" | "git_unavailable" | "head_mismatch" | "base_mismatch" | "merge_base_mismatch" }>;

async function run(runner: CommandRunner, request: Parameters<CommandRunner>[0]): Promise<Awaited<ReturnType<CommandRunner>>> {
  try {
    return await runner(request);
  } catch {
    throw new ExactHeadSnapshotError("Exact-head snapshot command exceeded execution limits");
  }
}

function output(result: Awaited<ReturnType<CommandRunner>>): string {
  if (result.stdoutBytes === undefined) return result.stdout;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(result.stdoutBytes);
  } catch {
    throw new ExactHeadSnapshotError("Exact-head manifest contains invalid UTF-8");
  }
}

function paths(value: string): readonly ChangedPath[] {
  const fields = value.split("\0");
  const result: ChangedPath[] = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index++]!;
    if (!status) continue;
    const code = status.charAt(0);
    if (code === "R") {
      const oldPath = fields[index++]!;
      const newPath = fields[index++]!;
      if (!oldPath || !newPath) throw new ExactHeadSnapshotError("Exact-head manifest contains an invalid rename");
      result.push({ status: "R", oldPath, newPath });
    } else {
      const path = fields[index++]!;
      if (!path || !["A", "D", "M", "T"].includes(code)) throw new ExactHeadSnapshotError(`Exact-head manifest contains unsupported status ${status}`);
      result.push({ status: code === "T" ? "M" : code as "A" | "D" | "M", oldPath: code === "A" ? null : path, newPath: code === "D" ? null : path });
    }
  }
  if (result.length > MAX_CHANGED_PATHS) throw new ExactHeadSnapshotError("Exact-head snapshot changed-path limit exceeded");
  return result;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) if (left[index] !== right[index]) return false;
  return true;
}

/**
 * Verifies a retained/recreated local checkout against only its immutable
 * descriptor and authenticated snapshot. It deliberately performs no fetch,
 * ref lookup, or fallback checkout.
 */
export async function verifyExactHeadCheckoutV1(input: {
  readonly descriptor: unknown;
  readonly snapshot: ReviewFactSnapshotV1;
  readonly runner: CommandRunner;
}): Promise<ExactHeadCheckoutVerificationResult> {
  const preflight = await preflightExactHeadCheckoutV1(input.descriptor);
  if (!preflight.ok) return preflight;
  let snapshot: ReviewFactSnapshotV1;
  try { snapshot = createReviewFactSnapshotV1(input.snapshot); if (snapshot.digest !== input.snapshot.digest) throw new Error("digest"); encodeReviewFactSnapshotV1(input.snapshot); } catch { return Object.freeze({ ok: false, code: "snapshot_unauthenticated" }); }
  if (snapshot.digest !== preflight.descriptor.snapshotDigest || snapshot.headSha.toLowerCase() !== preflight.descriptor.headSha || snapshot.baseSha.toLowerCase() !== preflight.descriptor.baseSha) return Object.freeze({ ok: false, code: "snapshot_mismatch" });
  const request = (args: readonly string[], maxStdoutBytes = MAX_FILE_BYTES) => ({ command: "git", args, env: process.env, cwd: preflight.path, maxStdoutBytes });
  const git = async (args: readonly string[], limit?: number): Promise<Uint8Array | undefined> => {
    try {
      const result = await input.runner(request(args, limit));
      if (result.exitCode !== 0) return undefined;
      return result.stdoutBytes === undefined ? new TextEncoder().encode(result.stdout) : result.stdoutBytes;
    } catch { return undefined; }
  };
  const commit = async (revision: string): Promise<string | undefined> => {
    const bytes = await git(["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`], 256);
    if (bytes === undefined) return undefined;
    try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim().toLowerCase(); } catch { return undefined; }
  };
  const head = await commit("HEAD");
  if (head === undefined) return Object.freeze({ ok: false, code: "git_unavailable" });
  if (head !== preflight.descriptor.headSha) return Object.freeze({ ok: false, code: "head_mismatch" });
  const base = await commit(preflight.descriptor.baseSha);
  if (base === undefined || base !== preflight.descriptor.baseSha) return Object.freeze({ ok: false, code: "base_mismatch" });
  const mergeBaseBytes = await git(["merge-base", "--", preflight.descriptor.baseSha, preflight.descriptor.headSha], 256);
  if (mergeBaseBytes === undefined) return Object.freeze({ ok: false, code: "git_unavailable" });
  let mergeBase: string;
  try { mergeBase = new TextDecoder("utf-8", { fatal: true }).decode(mergeBaseBytes).trim().toLowerCase(); } catch { return Object.freeze({ ok: false, code: "merge_base_mismatch" }); }
  if (mergeBase !== preflight.descriptor.mergeBase) return Object.freeze({ ok: false, code: "merge_base_mismatch" });
  const manifestBytes = await git(["diff", "--name-status", "-z", "-M", `${mergeBase}..${head}`]);
  const diff = await git(["diff", "--no-ext-diff", "--binary", "-M", `${mergeBase}..${head}`]);
  if (manifestBytes === undefined || diff === undefined) return Object.freeze({ ok: false, code: "git_unavailable" });
  let manifest: JsonValue;
  try { manifest = JSON.parse(canonicalizeJson(paths(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes)) as unknown as JsonValue)) as JsonValue; } catch { return Object.freeze({ ok: false, code: "snapshot_mismatch" }); }
  if (canonicalizeJson(manifest) !== canonicalizeJson(snapshot.manifest) || !sameBytes(diff, snapshot.diff)) return Object.freeze({ ok: false, code: "snapshot_mismatch" });
  const expectedFiles = new Set(paths(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes)).flatMap((change) => change.newPath === null ? [] : [change.newPath]));
  if (expectedFiles.size !== snapshot.files.size || [...expectedFiles].some((path) => !snapshot.files.has(path))) return Object.freeze({ ok: false, code: "snapshot_mismatch" });
  for (const [path, expected] of snapshot.files) {
    const actual = await git(["show", "--no-textconv", `${head}:${path}`]);
    if (actual === undefined || !sameBytes(actual, expected)) return Object.freeze({ ok: false, code: "snapshot_mismatch" });
  }
  return Object.freeze({ ok: true, descriptor: preflight.descriptor, workspacePath: preflight.path, snapshot });
}

export async function materializeExactHeadSnapshot(input: {
  readonly workspacePath: string;
  readonly runner: CommandRunner;
  readonly repository: Readonly<{ readonly owner: string; readonly name: string }>;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly reviewPolicyId: string;
  readonly reviewConfigId: string;
  readonly generation: string;
  readonly checks: JsonValue;
  readonly protection: JsonValue;
  readonly intentProjection?: PullRequestIntentProjectionV1;
}): Promise<ReviewFactSnapshotV1> {
  const request = (args: readonly string[], maxStdoutBytes?: number) => ({
    command: "git",
    args,
    env: process.env,
    cwd: input.workspacePath,
    ...(maxStdoutBytes === undefined ? {} : { maxStdoutBytes }),
  });
  const mergeBaseResult = await run(input.runner, request(["merge-base", "--", input.baseSha, input.headSha]));
  if (mergeBaseResult.exitCode !== 0) throw new ExactHeadSnapshotError("Cannot establish merge base for exact-head snapshot");
  const mergeBase = output(mergeBaseResult).trim();
  if (!/^[0-9a-f]{40,64}$/i.test(mergeBase)) throw new ExactHeadSnapshotError("Exact-head snapshot has an invalid merge base");
  const manifestResult = await run(input.runner, request(["diff", "--name-status", "-z", "-M", `${mergeBase}..${input.headSha}`]));
  if (manifestResult.exitCode !== 0) throw new ExactHeadSnapshotError("Cannot enumerate exact-head manifest");
  const manifest = paths(output(manifestResult));
  const files = new Map<string, Uint8Array>();
  let totalBytes = 0;
  for (const change of manifest) {
    if (change.newPath === null) continue;
    const result = await run(input.runner, request(["show", `${input.headSha}:${change.newPath}`], MAX_FILE_BYTES));
    if (result.exitCode !== 0) throw new ExactHeadSnapshotError(`Cannot materialize exact-head blob for ${change.newPath}`);
    const bytes = result.stdoutBytes ?? new TextEncoder().encode(result.stdout);
    if (bytes.byteLength > MAX_FILE_BYTES) throw new ExactHeadSnapshotError(`Exact-head blob exceeds size limit for ${change.newPath}`);
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_TOTAL_FILE_BYTES) throw new ExactHeadSnapshotError("Exact-head snapshot cumulative file limit exceeded");
    files.set(change.newPath, bytes);
  }
  const diffResult = await run(input.runner, request(["diff", "--no-ext-diff", "--binary", "-M", `${mergeBase}..${input.headSha}`], MAX_FILE_BYTES));
  if (diffResult.exitCode !== 0) throw new ExactHeadSnapshotError("Cannot materialize exact-head diff");
  const diff = diffResult.stdoutBytes ?? new TextEncoder().encode(diffResult.stdout);
  if (diff.byteLength > MAX_FILE_BYTES) throw new ExactHeadSnapshotError("Exact-head diff exceeds size limit");
  return createReviewFactSnapshotV1({
    repository: input.repository,
    pullRequestNumber: input.pullRequestNumber,
    headSha: input.headSha,
    baseSha: input.baseSha,
    reviewPolicyId: input.reviewPolicyId,
    reviewConfigId: input.reviewConfigId,
    generation: input.generation,
    manifest: JSON.parse(canonicalizeJson(manifest as unknown as JsonValue)) as JsonValue,
    diff,
    files,
    ciSummary: input.checks,
    prMetadata: input.protection,
    ...(input.intentProjection === undefined ? {} : { intentProjection: input.intentProjection }),
  });
}
