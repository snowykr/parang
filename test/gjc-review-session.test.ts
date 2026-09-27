import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { getPullRequestReviews } from "../src/github-user/gh-gateway-pr.js";
import type { PullRequestReview } from "../src/github-user/gh-gateway.js";
import {
  GJC_QUALITY_REVIEW_PROMPT,
  GJC_QUALITY_REVIEW_PROMPT_DIGEST,
  GJC_REVIEW_ANALYSIS_POLICY,
  GJC_REVIEW_PROTOCOL,
  commentReviewMarker,
  gjcReviewPolicyBinding,
  gjcReviewPolicyDigest,
  isCommentReviewCompletion,
} from "../src/runtime/gjc-review-session.js";

test("binds policy to the effective quality prompt bytes and native quality protocol", () => {
  const template = readFileSync(new URL("../src/runtime/gjc-quality-review-prompt.txt", import.meta.url), "utf8");
  const baseline = readFileSync(new URL("../src/review/baseline-review-prompt.txt", import.meta.url), "utf8");
  const policy = baseline.slice(baseline.indexOf("## **Review Axes**"), baseline.indexOf("## **Final Review Format**"));
  expect(GJC_REVIEW_ANALYSIS_POLICY).toBe(policy);
  expect(template.split("{{GJC_REVIEW_ANALYSIS_POLICY}}")).toHaveLength(2);
  const effective = template.replace("{{GJC_REVIEW_ANALYSIS_POLICY}}", () => policy);
  const promptDigest = createHash("sha256").update(effective).digest("hex");
  const binding = { protocol: "gjc-native-quality-v1" as const, promptDigest };
  expect(GJC_QUALITY_REVIEW_PROMPT).toBe(effective);
  expect(GJC_QUALITY_REVIEW_PROMPT.split(policy)).toHaveLength(2);
  expect(GJC_QUALITY_REVIEW_PROMPT).not.toContain("{{GJC_REVIEW_ANALYSIS_POLICY}}");
  expect(promptDigest).not.toBe(sha256Hex(template));
  expect(GJC_QUALITY_REVIEW_PROMPT_DIGEST).toBe(promptDigest);
  expect(GJC_REVIEW_PROTOCOL).toBe(binding.protocol);
  expect(gjcReviewPolicyBinding()).toEqual(binding);
  expect(gjcReviewPolicyDigest()).toBe(createHash("sha256").update(canonicalizeJson(binding)).digest("hex"));
});

test("effective policy preserves substantive criteria without legacy publication or orchestration authority", () => {
  for (const criterion of [
    "## **Review Axes**",
    "## **Cross-Cutting Check: Existing Abstractions / Reuse**",
    "## **Finding Quality Bar**",
    "**[P0]**",
    "**[P1]**",
    "**[P2]**",
    "**[P3]**",
    "`needs-human`",
  ])
    expect(GJC_QUALITY_REVIEW_PROMPT).toContain(criterion);
  for (const legacyAuthority of [
    "Use `git` and `gh` CLI",
    "You are responsible for submitting a GitHub PR review.",
    "Launch multiple subagents with complementary review scopes",
    "## **Final Review Format**",
    "{{SUBMISSION_RULES}}",
  ])
    expect(GJC_QUALITY_REVIEW_PROMPT).not.toContain(legacyAuthority);
  expect(GJC_QUALITY_REVIEW_PROMPT).toContain("You have no GitHub publication authority.");
  expect(GJC_QUALITY_REVIEW_PROMPT).toContain(
    "Do not execute PR code or run builds, tests, hooks or arbitrary commands.",
  );
  expect(GJC_QUALITY_REVIEW_PROMPT).toContain("The host alone derives and binds every child record descriptor");
});

test("effective prompt requires English and independent summary, correction, verification and optional observations", () => {
  expect(GJC_QUALITY_REVIEW_PROMPT).toContain("English using concise, professional language");
  expect(GJC_QUALITY_REVIEW_PROMPT).toContain("nonblank top-level summary");
  expect(GJC_QUALITY_REVIEW_PROMPT).toContain("not axisCoverage.A1.summary");
  expect(GJC_QUALITY_REVIEW_PROMPT).toContain("nonblank finding.correction");
  expect(GJC_QUALITY_REVIEW_PROMPT).toContain("independent nonblank final.verificationSummary");
  expect(GJC_QUALITY_REVIEW_PROMPT).toContain("separate from final.summary and axisCoverage.A4.summary");
  expect(GJC_QUALITY_REVIEW_PROMPT).toContain(
    "final.nonBlockingObservations as an array of strings; an empty array is permitted",
  );
  expect(GJC_QUALITY_REVIEW_PROMPT).toContain("separate from verified defects in findings");
  expect(GJC_QUALITY_REVIEW_PROMPT).toContain("never verdict blockers and must not determine CHANGES_REQUESTED");
});

test("policy identity changes for prompt whitespace and protocol changes", () => {
  const binding = gjcReviewPolicyBinding();
  const changedPromptDigest = sha256Hex(`${GJC_QUALITY_REVIEW_PROMPT}\n`);
  expect(changedPromptDigest).not.toBe(GJC_QUALITY_REVIEW_PROMPT_DIGEST);
  expect(sha256Hex(canonicalizeJson({ ...binding, promptDigest: changedPromptDigest }))).not.toBe(
    gjcReviewPolicyDigest(),
  );
  expect(sha256Hex(canonicalizeJson({ ...binding, protocol: "gjc-native-quality-v2" }))).not.toBe(
    gjcReviewPolicyDigest(),
  );
  const changedPolicy = GJC_QUALITY_REVIEW_PROMPT.replace(
    GJC_REVIEW_ANALYSIS_POLICY,
    `${GJC_REVIEW_ANALYSIS_POLICY}\n`,
  );
  expect(sha256Hex(canonicalizeJson({ ...binding, promptDigest: sha256Hex(changedPolicy) }))).not.toBe(
    gjcReviewPolicyDigest(),
  );
});

const head = "a".repeat(40);
const review: PullRequestReview = {
  id: 17,
  state: "COMMENTED",
  commitId: head,
  login: "reviewer",
  submittedAt: "2026-09-06T08:00:00Z",
  body: `# Verdict\nAPPROVED\n${commentReviewMarker(head)}`,
};

test("preserves exact COMMENT marker bytes bound to the reviewed head", () => {
  expect(commentReviewMarker(head)).toBe("<!-- parang:gjc-comment-review:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa -->");
  expect(commentReviewMarker("0123456789abcdef0123456789abcdef01234567")).toBe(
    "<!-- parang:gjc-comment-review:0123456789abcdef0123456789abcdef01234567 -->",
  );
});

test.each([
  "",
  "a".repeat(39),
  "a".repeat(41),
  "a".repeat(64),
  "A".repeat(40),
  "g".repeat(40),
  `${head}\n`,
])("rejects invalid bound head %j", (headSha) => {
  expect(() => commentReviewMarker(headSha)).toThrow("lowercase 40-character");
});

test("recognizes completed COMMENT evidence only for its exact native head, independently of textual verdict", () => {
  expect(isCommentReviewCompletion(review)).toBeTrue();
  expect(isCommentReviewCompletion({ ...review, body: `CHANGES_REQUESTED\n${commentReviewMarker(head)}` })).toBeTrue();
  const { body: _body, ...withoutBody } = review;
  expect(isCommentReviewCompletion(withoutBody)).toBeFalse();
});

test.each([
  { state: "APPROVED" },
  { state: "CHANGES_REQUESTED" },
  { state: "PENDING" },
  { state: "DISMISSED" },
  { state: "commented" },
  { commitId: "b".repeat(40) },
  { commitId: "A".repeat(40) },
  { commitId: `${head}\n` },
  { commitId: "a".repeat(64) },
  { submittedAt: "" },
  { submittedAt: "not-a-date" },
  { body: "APPROVED without marker" },
  { body: `<!-- parang:gjc-comment-review:${"b".repeat(40)} -->` },
  { body: `<!-- parang:gjc-comment-review:${"A".repeat(40)} -->` },
  { body: `<!-- parang:gjc-comment-review:${head}-->` },
  { body: `<!-- parang:gjc-comment-review:${head}a -->` },
  { body: `${commentReviewMarker(head)}\n${commentReviewMarker(head)}` },
  { body: `${commentReviewMarker(head)}\n${commentReviewMarker("b".repeat(40))}` },
  { body: `<!-- parang:gjc-self-review:${head} -->` },
])("rejects unqualified COMMENT completion %j", (change) => {
  expect(isCommentReviewCompletion({ ...review, ...change })).toBeFalse();
});

test("gateway preserves string review bodies and ignores missing or non-string bodies", async () => {
  const bodies = [review.body, undefined, null, 42, { marker: review.body }];
  const reviews = await getPullRequestReviews(
    async () => ({
      exitCode: 0,
      stdout: JSON.stringify([
        bodies.map((body, index) => ({
          id: index + 1,
          state: "COMMENTED",
          commit_id: head,
          user: { login: "reviewer" },
          submitted_at: review.submittedAt,
          body,
        })),
      ]),
      stderr: "",
    }),
    { owner: "acme", repo: "widget", number: 7 },
  );
  expect(reviews.map(isCommentReviewCompletion)).toEqual([true, false, false, false, false]);
  for (const value of reviews.slice(1)) expect("body" in value).toBeFalse();
});
