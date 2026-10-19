import { readFileSync } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseFrontmatter } from "@gajae-code/utils/frontmatter";
import { canonicalizeJson, sha256Hex } from "../contracts/canonical.js";
import type { PullRequestReview } from "../github-user/gh-gateway.js";
import type { CommandRunner } from "../github-user/types.js";

export const GJC_REVIEW_PROMPT = readFileSync(new URL("./gjc-review-prompt.txt", import.meta.url), "utf8");
export const GJC_REVIEW_CRITIC = readFileSync(new URL("./gjc-review-critic.txt", import.meta.url), "utf8");
export const GJC_REVIEW_PROTOCOL = "gjc-single-turn-v1" as const;

const commentReviewHeadPattern = /^[0-9a-f]{40}$/;

export function commentReviewMarker(headSha: string): string {
  if (headSha.length !== 40 || !commentReviewHeadPattern.test(headSha))
    throw new TypeError("Comment-review head SHA must be a lowercase 40-character Git commit ID");
  return `<!-- parang:gjc-comment-review:${headSha} -->`;
}

export function isCommentReviewCompletion(review: PullRequestReview): boolean {
  if (
    review.state !== "COMMENTED" ||
    review.commitId.length !== 40 ||
    !commentReviewHeadPattern.test(review.commitId) ||
    !Number.isFinite(Date.parse(review.submittedAt)) ||
    typeof review.body !== "string"
  )
    return false;
  const markers = review.body.match(/<!-- parang:gjc-comment-review:/g) ?? [];
  return markers.length === 1 && review.body.includes(commentReviewMarker(review.commitId));
}

export interface GjcReviewSessionInput {
  readonly runner: CommandRunner;
  readonly cwd: string;
  readonly agentDir: string;
  readonly preset: string;
  readonly pullRequestUrl: string;
  readonly commentReview?: {
    readonly headSha: string;
    readonly reason: "self_authored" | "not_requested";
  };
  readonly githubToken: string;
  readonly githubHost: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly command?: string;
  readonly signal?: AbortSignal;
}

export interface GjcReviewSessionResult {
  readonly stdout: string;
  readonly stderr: string;
}

const formalSubmissionRules = `## **Submission Rules**

The runtime selected formal review mode because the authenticated GitHub viewer is not the PR author and has a current review request. GJC remains the sole publisher. Record the exact reviewed head from the initial PR metadata and keep all analysis and publication bound to it.

After all subagents have completed and their results have been synthesized:

- Use gh CLI to submit exactly one real GitHub PR review through POST repos/{owner}/{repo}/pulls/{number}/reviews using gh api --method POST. Resolve owner, repo, and number from the PR URL; set commit_id to the exact reviewed head and supply the complete review body as the body field.
- Use **REQUEST_CHANGES** when actionable merge-blocking findings remain.
- Use **APPROVE** when there are no actionable merge-blocking findings.
- Immediately before posting, re-fetch the authenticated viewer and PR metadata. Verify the PR is open, not merged, and its current head is exactly the reviewed head; verify the viewer is not the PR author and the current requested_reviewers contains the authenticated viewer (compare logins case-insensitively). If any check fails or cannot be verified, stop without posting.
- Do not switch to COMMENT or invent a no-request fallback during execution, including when a review request disappears or an API call fails. The runtime, not the review agent, selects publication mode.
- Do not substitute a regular PR comment for the review.
- Do not submit multiple partial reviews.
- Do not submit before every required subagent has completed successfully.
- Ensure the submitted review body follows the format above.
- Do not blindly retry an uncertain POST. Reconcile existing reviews for the authenticated author, exact native commit_id, intended event, and review body before deciding whether publication succeeded; report unresolved failure rather than risk a duplicate.`;

function renderGjcReviewPrompt(commentReview?: GjcReviewSessionInput["commentReview"]): string {
  let submissionRules = formalSubmissionRules;
  if (commentReview !== undefined) {
    const marker = commentReviewMarker(commentReview.headSha);
    const reason =
      commentReview.reason === "self_authored"
        ? "the authenticated GitHub viewer is the PR author and commentOnSelfReview is enabled"
        : "the authenticated GitHub viewer is not the PR author and has no current review request";
    const reasonCheck =
      commentReview.reason === "self_authored"
        ? "verify the authenticated viewer is still the PR author"
        : "verify the authenticated viewer is still not the PR author and the current requested_reviewers does not contain that viewer (compare logins case-insensitively)";
    submissionRules = `## **Submission Rules**

The runtime selected comment-only review mode (reason: ${commentReview.reason}) because ${reason}. Review exactly head ${commentReview.headSha}. GJC remains the sole publisher.

After all subagents have completed and their results have been synthesized:

- Use gh CLI to submit exactly one GitHub COMMENT review through POST repos/{owner}/{repo}/pulls/{number}/reviews using gh api --method POST with event=COMMENT and commit_id=${commentReview.headSha}. Supply the complete review body as the body field; resolve owner, repo, and number from the PR URL.
- Include exactly one machine marker in the submitted review body: ${marker}
- Write the normal APPROVED or CHANGES_REQUESTED verdict textually in the review body, following the full review format. Do not submit APPROVE or REQUEST_CHANGES events in comment-only mode; COMMENT is not a GitHub approval.
- Immediately before posting, re-fetch the authenticated viewer and PR metadata. Verify the PR is open, not merged, and its current head is exactly ${commentReview.headSha}; ${reasonCheck}. If any check fails or cannot be verified, stop without posting. Do not switch publication mode during execution.
- Never post an issue comment or use an unbound PR comment.
- Do not submit multiple partial reviews.
- Do not submit before every required subagent has completed successfully.
- Ensure the submitted review body follows the format above.
- Do not blindly fall back after an API error or retry an uncertain POST. Reconcile existing COMMENT reviews for the authenticated author, this native commit_id, and the exact marker before deciding whether publication succeeded; report unresolved failure rather than risk a duplicate.`;
  }
  if (GJC_REVIEW_PROMPT.split("{{SUBMISSION_RULES}}").length !== 2)
    throw new Error("GJC review prompt must contain exactly one {{SUBMISSION_RULES}} token");
  return GJC_REVIEW_PROMPT.replace("{{SUBMISSION_RULES}}", () => submissionRules);
}

// Normalize the variable head so identity binds every rendered publication mode, not an individual PR.
const policyTemplateHead = "0".repeat(40);
export const GJC_REVIEW_PROMPT_DIGEST = sha256Hex(
  canonicalizeJson({
    critic: GJC_REVIEW_CRITIC,
    formal: renderGjcReviewPrompt(),
    comment: {
      self_authored: renderGjcReviewPrompt({ headSha: policyTemplateHead, reason: "self_authored" }),
      not_requested: renderGjcReviewPrompt({ headSha: policyTemplateHead, reason: "not_requested" }),
    },
  }),
);

export function gjcReviewPolicyBinding(): Readonly<{
  protocol: typeof GJC_REVIEW_PROTOCOL;
  promptDigest: string;
}> {
  return Object.freeze({ protocol: GJC_REVIEW_PROTOCOL, promptDigest: GJC_REVIEW_PROMPT_DIGEST });
}

export function gjcReviewPolicyDigest(): string {
  return sha256Hex(canonicalizeJson(gjcReviewPolicyBinding()));
}

function processEnvironment(source: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> {
  return Object.fromEntries(
    ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "XDG_RUNTIME_DIR"]
      .map((name) => [name, source[name]] as const)
      .filter((entry): entry is readonly [string, string] => entry[1] !== undefined),
  );
}

export async function runGjcReviewSession(input: GjcReviewSessionInput): Promise<GjcReviewSessionResult> {
  const command = input.command ?? fileURLToPath(new URL("../../node_modules/.bin/gjc", import.meta.url));
  const prompt = renderGjcReviewPrompt(input.commentReview);
  // Project agents override bundled roles without changing shared provider state.
  const configDir = join(input.cwd, ".gjc");
  const agentsDir = join(configDir, "agents");
  for (const directory of [configDir, agentsDir]) {
    try {
      await mkdir(directory);
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
    }
    if (!(await lstat(directory)).isDirectory())
      throw new Error("GJC review agent directory must be a real directory, not a symlink");
  }
  // GJC identifies roles by frontmatter name, not filename. Another Markdown
  // file must not silently shadow the runtime-owned critic during discovery.
  for (const entry of await readdir(agentsDir, { withFileTypes: true })) {
    if (!entry.name.endsWith(".md")) continue;
    if (entry.isSymbolicLink()) throw new Error("GJC review agent files must not be symlinks");
    if (!entry.isFile()) continue;
    const { frontmatter } = parseFrontmatter(await readFile(join(agentsDir, entry.name), "utf8"));
    if (frontmatter.name === "critic") throw new Error("GJC review checkout already defines a critic agent");
  }
  const criticPath = join(agentsDir, "critic.md");
  const criticFile = await open(criticPath, "wx", 0o600);
  try {
    await criticFile.writeFile(GJC_REVIEW_CRITIC);
    const result = await input.runner({
      command,
      args: ["--print", "--no-session", "--no-title", "--mpreset", input.preset, `${input.pullRequestUrl}\n${prompt}`],
      cwd: input.cwd,
      env: {
        ...processEnvironment(input.environment),
        GJC_CODING_AGENT_DIR: input.agentDir,
        GH_HOST: input.githubHost,
        GH_TOKEN: input.githubToken,
        GITHUB_TOKEN: input.githubToken,
        ...(input.githubHost === "github.com" ? {} : { GH_ENTERPRISE_TOKEN: input.githubToken }),
      },
      timeoutMs: null,
      truncateOutput: true,
      maxStdoutBytes: 16_384,
      maxStderrBytes: 65_536,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    if (result.exitCode !== 0) {
      const diagnostic = result.stderr
        .replace(/[\u0000-\u001F\u007F]/g, " ")
        .trim()
        .slice(-4_000);
      throw new Error(
        `GJC review session exited with code ${result.exitCode}${diagnostic.length === 0 ? "" : `: ${diagnostic}`}`,
      );
    }
    return { stdout: result.stdout, stderr: result.stderr };
  } finally {
    await criticFile.close();
    await unlink(criticPath);
  }
}
