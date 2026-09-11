import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { getPullRequestReviews } from "../src/github-user/gh-gateway-pr.js";
import type { PullRequestReview } from "../src/github-user/gh-gateway.js";
import {
  GJC_QUALITY_REVIEW_PROMPT,
  GJC_QUALITY_REVIEW_PROMPT_DIGEST,
  GJC_REVIEW_PROTOCOL,
  commentReviewMarker,
  gjcReviewPolicyBinding,
  gjcReviewPolicyDigest,
  isCommentReviewCompletion,
} from "../src/runtime/gjc-review-session.js";

test("binds policy to the exact quality prompt bytes and native quality protocol", () => {
  const bytes = readFileSync(new URL("../src/runtime/gjc-quality-review-prompt.txt", import.meta.url));
  const promptDigest = createHash("sha256").update(bytes).digest("hex");
  const binding = { protocol: "gjc-native-quality-v1" as const, promptDigest };
  expect(Buffer.from(GJC_QUALITY_REVIEW_PROMPT, "utf8").equals(bytes)).toBeTrue();
  expect(GJC_QUALITY_REVIEW_PROMPT_DIGEST).toBe(promptDigest);
  expect(GJC_REVIEW_PROTOCOL).toBe(binding.protocol);
  expect(gjcReviewPolicyBinding()).toEqual(binding);
  expect(gjcReviewPolicyDigest()).toBe(createHash("sha256").update(canonicalizeJson(binding)).digest("hex"));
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
