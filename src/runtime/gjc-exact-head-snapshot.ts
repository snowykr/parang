import { canonicalizeJson, type JsonValue } from "../contracts/canonical.js";
import type { CommandRunner } from "../github-user/types.js";
import type { PullRequestIntentProjectionV1 } from "../github-user/pr-intent.js";
import { createReviewFactSnapshotV1, type ReviewFactSnapshotV1 } from "./gjc-lane-broker.js";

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
