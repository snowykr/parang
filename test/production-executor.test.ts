import { expect, test } from "bun:test";

import { baseSha, headSha } from "./production-executor.fixture.js";
import { executeProduction } from "./production-executor.execute.js";

test("production composition auto-merges only an open, mergeable exact-head review and honors review_only", async () => {
  const automatic = await executeProduction("auto");
  expect(automatic.result).toMatchObject({ verdict: "MERGE_READY", detail: { coverageSatisfied: true, merge: "merged" } });
  expect(automatic.merges).toBe(1);

  const reviewOnly = await executeProduction("review_only");
  expect(reviewOnly.result).toMatchObject({ verdict: "MERGE_READY", detail: { coverageSatisfied: true, merge: "review_only" } });
  expect(reviewOnly.merges).toBe(0);
});
test("CI that stops passing during protection evaluation blocks merge-ready publication", async () => {
  const result = await executeProduction("auto", undefined, { failChecksAfterRequirements: true });
  expect(result.result.verdict).toBe("OWNER_CONFIRMATION_REQUIRED");
  expect(result.merges).toBe(0);
});
test("automatic merge selects an enabled repository merge method", async () => {
  const result = await executeProduction("auto", undefined, { mergeMethods: ["MERGE"] });

  expect(result.merges).toBe(1);
  expect(result.mergeArgs).toContain("--merge");
  expect(result.mergeArgs).not.toContain("--squash");
});
test("type-changed paths are reviewed as modified base and head blobs", async () => {
  const result = await executeProduction("auto", undefined, { manifest: "T\0reviewed.ts\0" });

  expect(result.result.verdict).toBe("MERGE_READY");
  expect(result.merges).toBe(1);
});
test("real rules-array requirements fail closed for missing checks and empty requirements", async () => {
  const rules = [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "Rules CI" }] } }];
  const missingRulesCheck = await executeProduction("auto", undefined, { contexts: ["CI"], rules });
  expect(missingRulesCheck.result).toMatchObject({ verdict: "OWNER_CONFIRMATION_REQUIRED" });
  expect(missingRulesCheck.merges).toBe(0);
  expect(missingRulesCheck.publishedBodies).toHaveLength(1);

  const failedRequiredCheck = await executeProduction("auto", undefined, {
    contexts: ["CI"],
    checks: [{ name: "CI", state: "FAILURE", bucket: "fail", link: null, workflow: null }],
  });
  expect(failedRequiredCheck.result).toMatchObject({ verdict: "OWNER_CONFIRMATION_REQUIRED" });
  expect(failedRequiredCheck.merges).toBe(0);

  const noRequiredChecks = await executeProduction("auto", undefined, { contexts: [], rules: [] });
  expect(noRequiredChecks.result).toMatchObject({ verdict: "OWNER_CONFIRMATION_REQUIRED" });
  expect(noRequiredChecks.merges).toBe(0);
  const rulesCheckWithIntegration = await executeProduction("auto", undefined, {
    rules: [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "CI", integration_id: 42 }] } }],
  });
  expect(rulesCheckWithIntegration.result.verdict).toBe("OWNER_CONFIRMATION_REQUIRED");
  expect(rulesCheckWithIntegration.merges).toBe(0);
});
test("required reviews, workflows, merge queues, and unknown rules fail closed", async () => {
  const review = await executeProduction("auto", undefined, {
    protection: { required_status_checks: { contexts: ["CI"] }, required_pull_request_reviews: { required_approving_review_count: 1 }, required_signatures: null, required_linear_history: null, required_conversation_resolution: null, required_deployments: null, restrictions: null, enforce_admins: null },
    reviews: [{ state: "APPROVED", commit_id: headSha, user: { login: "owner" } }],
  });
  expect(review.result.verdict).toBe("OWNER_CONFIRMATION_REQUIRED");

  const workflow = await executeProduction("auto", undefined, {
    rules: [{ type: "required_workflows", parameters: { workflows: [{ path: ".github/workflows/test.yml" }] } }],
  });
  expect(workflow.result.verdict).toBe("OWNER_CONFIRMATION_REQUIRED");
  const exactWorkflow = await executeProduction("auto", undefined, {
    rules: [{ type: "required_workflows", parameters: { workflows: [{ path: ".github/workflows/test.yml" }] } }],
    workflows: { total_count: 1, workflow_runs: [{ path: ".github/workflows/test.yml@refs/heads/main", head_sha: headSha, status: "completed", conclusion: "success" }] },
  });
  expect(exactWorkflow.result.verdict).toBe("MERGE_READY");

  const queue = await executeProduction("auto", undefined, {
    rules: [{ type: "merge_queue", parameters: {} }],
  });
  expect(queue.result.verdict).toBe("MERGE_READY");
  expect(queue.merges).toBe(1);

  const unknown = await executeProduction("auto", undefined, {
    rules: [{ type: "future_requirement", parameters: {} }],
  });
  expect(unknown.result.verdict).toBe("OWNER_CONFIRMATION_REQUIRED");
});
test("missing code-owner approval, last-push approval, and unresolved conversations block merging", async () => {
  const missingCodeOwner = await executeProduction("auto", undefined, {
    rules: [{ type: "pull_request", parameters: { required_approving_review_count: 1, require_code_owner_review: true } }],
    reviews: [{ state: "APPROVED", commit_id: headSha, user: { login: "reviewer" } }],
  });
  expect(missingCodeOwner.result.verdict).toBe("OWNER_CONFIRMATION_REQUIRED");
  const codeOwnerApproval = await executeProduction("auto", undefined, {
    rules: [{ type: "pull_request", parameters: { required_approving_review_count: 1, require_code_owner_review: true } }],
    reviews: [{ id: 1, state: "APPROVED", commit_id: headSha, user: { login: "reviewer" } }],
    codeOwners: "/reviewed.ts @reviewer\n",
  });
  expect(codeOwnerApproval.result.verdict).toBe("MERGE_READY");
  const unanchoredCodeOwner = await executeProduction("auto", undefined, {
    rules: [{ type: "pull_request", parameters: { required_approving_review_count: 1, require_code_owner_review: true } }],
    reviews: [{ id: 1, state: "APPROVED", commit_id: headSha, user: { login: "reviewer" } }],
    codeOwners: "*.ts @reviewer\n",
  });
  expect(unanchoredCodeOwner.result.verdict).toBe("MERGE_READY");
  const zeroDirectoryGlob = await executeProduction("auto", undefined, {
    rules: [{ type: "pull_request", parameters: { required_approving_review_count: 1, require_code_owner_review: true } }],
    reviews: [{ id: 1, state: "APPROVED", commit_id: headSha, user: { login: "reviewer" } }],
    codeOwners: "/docs/**/README.md @reviewer\n",
    manifest: "M\0docs/README.md\0",
  });
  expect(zeroDirectoryGlob.result.verdict).toBe("MERGE_READY");
  const nestedDirectoryGlob = await executeProduction("auto", undefined, {
    rules: [{ type: "pull_request", parameters: { required_approving_review_count: 1, require_code_owner_review: true } }],
    reviews: [{ id: 1, state: "APPROVED", commit_id: headSha, user: { login: "reviewer" } }],
    codeOwners: "/docs/**/README.md @reviewer\n",
    manifest: "M\0docs/guide/README.md\0",
  });
  expect(nestedDirectoryGlob.result.verdict).toBe("MERGE_READY");
  const malformedCodeOwners = await executeProduction("auto", undefined, {
    rules: [{ type: "pull_request", parameters: { required_approving_review_count: 1, require_code_owner_review: true } }],
    reviews: [{ id: 1, state: "APPROVED", commit_id: headSha, user: { login: "reviewer" } }],
    codeOwners: "/docs/***/README.md @reviewer\n",
    manifest: "M\0docs/README.md\0",
  });
  expect(malformedCodeOwners.result.verdict).toBe("OWNER_CONFIRMATION_REQUIRED");
  const approvedPaths = Array.from({ length: 301 }, (_, index) => `A\0approved/${index}.ts\0`).join("");
  const completeApproved = await executeProduction("auto", undefined, {
    rules: [{ type: "pull_request", parameters: { required_approving_review_count: 1, require_code_owner_review: true } }],
    reviews: [{ id: 1, state: "APPROVED", commit_id: headSha, user: { login: "reviewer" } }],
    codeOwners: "/approved/** @reviewer\n/unapproved/** @other\n",
    manifest: approvedPaths,
  });
  expect(completeApproved.result.verdict).toBe("MERGE_READY");
  const unapprovedBeyondThreeHundred = await executeProduction("auto", undefined, {
    rules: [{ type: "pull_request", parameters: { required_approving_review_count: 1, require_code_owner_review: true } }],
    reviews: [{ id: 1, state: "APPROVED", commit_id: headSha, user: { login: "reviewer" } }],
    codeOwners: "/approved/** @reviewer\n/unapproved/** @other\n",
    manifest: `${approvedPaths}A\0unapproved/301.ts\0`,
  });
  expect(unapprovedBeyondThreeHundred.result.verdict).toBe("OWNER_CONFIRMATION_REQUIRED");

  const missingLastPush = await executeProduction("auto", undefined, {
    rules: [{ type: "pull_request", parameters: { required_approving_review_count: 1, require_last_push_approval: true } }],
    reviews: [{ state: "APPROVED", commit_id: headSha, user: { login: "reviewer" } }],
  });
  expect(missingLastPush.result.verdict).toBe("OWNER_CONFIRMATION_REQUIRED");

  const unresolved = await executeProduction("auto", undefined, {
    rules: [{ type: "pull_request", parameters: { required_approving_review_count: 1, required_review_thread_resolution: true } }],
    reviews: [{ state: "APPROVED", commit_id: headSha, user: { login: "reviewer" } }],
    conversations: { data: { repository: { pullRequest: { reviewThreads: { nodes: [{ isResolved: false }], pageInfo: { hasNextPage: false } } } } } },
  });
  expect(unresolved.result.verdict).toBe("OWNER_CONFIRMATION_REQUIRED");
});

test("production composition never merges draft or protection-blocked pull requests", async () => {
  const draft = await executeProduction("auto", { state: "OPEN", isDraft: true, mergeable: "MERGEABLE", baseRefOid: baseSha });
  expect(draft.result).toMatchObject({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { state: "DRAFT" } });
  expect(draft.merges).toBe(0);

  const blocked = await executeProduction("auto", { state: "OPEN", isDraft: false, mergeable: "CONFLICTING", baseRefOid: baseSha });
  expect(blocked.result).toMatchObject({ verdict: "OWNER_CONFIRMATION_REQUIRED" });
  expect(blocked.merges).toBe(0);
});
test("a failed final merge guard renders and publishes an owner-confirmation verdict", async () => {
  const guarded = await executeProduction("auto", { state: "OPEN", isDraft: false, mergeable: "CONFLICTING", baseRefOid: baseSha });
  expect(guarded.result).toMatchObject({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { publication: "published" } });
  expect(guarded.publishedBodies).toHaveLength(1);
  expect(guarded.publishedBodies[0]).toContain("OWNER_CONFIRMATION_REQUIRED");
  expect(guarded.publishedBodies[0]).not.toContain("MERGE_READY");
  expect(guarded.merges).toBe(0);
});
