import { githubUserEnvironment } from "./gh-gateway.js";
import {
  assertHeadSha,
  assertMergeMethod,
  assertPullRequestRef,
  repositorySlug,
  type CommandRunner,
  type GitHubUserCredential,
  type HeadPullRequestRef,
  type MergeMethod,
} from "./types.js";

export type MergeResult =
  | { readonly status: "merged"; readonly stdout: string }
  | { readonly status: "rejected"; readonly exitCode: number; readonly stderr: string }
  | { readonly status: "ambiguous"; readonly exitCode: number | null; readonly stdout: string; readonly stderr: string };

export function mergeMethodFlag(method: MergeMethod): "--squash" | "--merge" | "--rebase" {
  assertMergeMethod(method);
  return method === "SQUASH" ? "--squash" : method === "MERGE" ? "--merge" : "--rebase";
}

function isKnownRejection(stderr: string): boolean {
  return /pull request is not mergeable|head commit|not authorized|protected branch|required status check/i.test(stderr);
}

/** Executes exactly one stock gh merge command; ambiguous outcomes are deliberately not retried. */
export async function mergeExactHead(
  credential: GitHubUserCredential,
  runner: CommandRunner,
  pr: HeadPullRequestRef,
  method: MergeMethod,
  ambient: Readonly<Record<string, string | undefined>> = process.env,
): Promise<MergeResult> {
  assertPullRequestRef(pr);
  assertHeadSha(pr.headSha);
  assertMergeMethod(method);
  const result = await runner({
    command: "gh",
    args: [
      "pr", "merge", String(pr.number), "--repo", repositorySlug(pr), mergeMethodFlag(method),
      "--match-head-commit", pr.headSha,
    ],
    env: githubUserEnvironment(credential, ambient),
  });
  if (result.exitCode === 0) return { status: "merged", stdout: result.stdout };
  if (result.exitCode !== null && isKnownRejection(result.stderr)) {
    return { status: "rejected", exitCode: result.exitCode, stderr: result.stderr };
  }
  if (result.exitCode === null) {
    return { status: "ambiguous", exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  }
  const observed = await runner({
    command: "gh",
    args: ["pr", "view", String(pr.number), "--repo", repositorySlug(pr), "--json", "state,headRefOid"],
    env: githubUserEnvironment(credential, ambient),
  });
  if (observed.exitCode === 0) {
    try {
      const value = JSON.parse(observed.stdout) as unknown;
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        const state = (value as Record<string, unknown>).state;
        const headRefOid = (value as Record<string, unknown>).headRefOid;
        if (state === "MERGED" && typeof headRefOid === "string" && headRefOid.toLowerCase() === pr.headSha.toLowerCase()) {
          return { status: "merged", stdout: result.stdout };
        }
      }
    } catch {
      // A successful mutation without a parseable post-state is ambiguous.
    }
  }
  return {
    status: "ambiguous",
    exitCode: observed.exitCode,
    stdout: result.stdout,
    stderr: observed.stderr,
  };
}
