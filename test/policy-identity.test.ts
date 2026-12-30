import { expect, test } from "bun:test";
import { appendFileSync, cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { reconcileRepositoryPolicies } from "../src/cli/main.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import type { ParangConfig } from "../src/config/types.js";
import { canonicalizeJson, type JsonValue, sha256Hex } from "../src/contracts/canonical.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import {
  CANDIDATE_LEDGER_POLICY,
  GJC_REVIEW_EXECUTION_POLICY,
  INITIAL_CRITIC_TASK_POLICY,
  REVIEW_PREVIEW_POLICY,
} from "../src/runtime/gjc-review-policy.js";
import {
  GJC_REVIEW_CRITIC,
  GJC_REVIEW_PROMPT,
  GJC_REVIEW_PROMPT_DIGEST,
  GJC_REVIEW_PROTOCOL,
  gjcReviewPolicyBinding,
  gjcReviewPolicyDigest,
} from "../src/runtime/gjc-review-session.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { ciProof } from "./fixtures/ci-rollup.js";
import { markLocalReady } from "./fixtures/compute-environment.js";
import { seedRepositories } from "./fixtures/repositories.js";

const repository = {
  id: "widget",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
};

test("policy identity binds analysis protocol, prompt digest and enforced tool policy", () => {
  const binding = gjcReviewPolicyBinding();
  expect(binding.protocol).toBe("gjc-analysis-only-v3");
  expect(binding.promptDigest).toBe(GJC_REVIEW_PROMPT_DIGEST);
  expect(binding.executionPolicy.spawns).toBe("critic");
  expect(binding.initialCriticTaskPolicy).toMatchObject({
    omittedTopLevelField: "context",
    requiredTaskField: "inheritContext",
    inheritContext: "none",
  });
  expect(Object.keys(binding).sort()).toEqual([
    "candidateLedgerPolicy",
    "executionPolicy",
    "initialCriticTaskPolicy",
    "promptDigest",
    "protocol",
    "reviewPreviewPolicy",
  ]);
  const canonicalPolicy = canonicalizeJson({
    repository: {
      ...repository,
      requirePassedCi: true,
      requiredCiChecks: [],
      ciSource: "rest_check_runs",
      ciObservationContract: "pr-rollup-v3",
    },
    githubHost: "github.com",
    reviewPolicy: {
      policyBinding: binding,
      policyBindingDigest: gjcReviewPolicyDigest(),
    },
  } as unknown as JsonValue);
  expect(canonicalPolicy).not.toContain('"commentOnSelfReview"');
  expect(canonicalPolicy).not.toContain('"autoSelfReview"');
  expect(policyReviewConfigId(repository, "github.com")).toBe(sha256Hex(canonicalPolicy));
  const retiredPolicy = JSON.parse(canonicalPolicy);
  retiredPolicy.repository.commentOnSelfReview = true;
  expect(policyReviewConfigId(repository, "github.com")).not.toBe(sha256Hex(canonicalizeJson(retiredPolicy)));

  const independentPromptDigest = sha256Hex(
    canonicalizeJson({
      critic: GJC_REVIEW_CRITIC,
      analysis: GJC_REVIEW_PROMPT,
      protocol: GJC_REVIEW_PROTOCOL,
    }),
  );
  expect(GJC_REVIEW_PROMPT_DIGEST).toBe(independentPromptDigest);
  const independentBinding = {
    protocol: GJC_REVIEW_PROTOCOL,
    promptDigest: independentPromptDigest,
    executionPolicy: GJC_REVIEW_EXECUTION_POLICY,
    initialCriticTaskPolicy: INITIAL_CRITIC_TASK_POLICY,
    candidateLedgerPolicy: CANDIDATE_LEDGER_POLICY,
    reviewPreviewPolicy: REVIEW_PREVIEW_POLICY,
  };
  expect(binding).toEqual(independentBinding);
  const independentDigest = sha256Hex(canonicalizeJson(independentBinding as unknown as JsonValue));
  expect(gjcReviewPolicyDigest()).toBe(independentDigest);
  const { reviewPreviewPolicy: _reviewPreviewPolicy, ...bindingWithoutPreview } = independentBinding;
  const digestWithoutPreview = sha256Hex(canonicalizeJson(bindingWithoutPreview as unknown as JsonValue));
  expect(independentDigest).not.toBe(digestWithoutPreview);
  expect(gjcReviewPolicyDigest()).not.toBe(digestWithoutPreview);

  const independentlyStructuredPolicy = canonicalizeJson({
    repository: {
      ...repository,
      requirePassedCi: true,
      requiredCiChecks: [],
      ciSource: "rest_check_runs",
      ciObservationContract: "pr-rollup-v3",
    },
    githubHost: "github.com",
    reviewPolicy: {
      policyBinding: independentBinding,
      policyBindingDigest: independentDigest,
    },
  } as unknown as JsonValue);
  expect(policyReviewConfigId(repository, "github.com")).toBe(sha256Hex(independentlyStructuredPolicy));
  const policyWithoutPreview = canonicalizeJson({
    repository: {
      ...repository,
      requirePassedCi: true,
      requiredCiChecks: [],
      ciSource: "rest_check_runs",
      ciObservationContract: "pr-rollup-v3",
    },
    githubHost: "github.com",
    reviewPolicy: {
      policyBinding: bindingWithoutPreview,
      policyBindingDigest: digestWithoutPreview,
    },
  } as unknown as JsonValue);
  expect(policyReviewConfigId(repository, "github.com")).not.toBe(sha256Hex(policyWithoutPreview));
});

test("a deploy that only changes host source keeps queued and running reviews; a prompt change queues them again", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const scratch = mkdtempSync(join(tmpdir(), "parang-policy-identity-"));
  const copy = join(scratch, "build");
  const databasePath = join(scratch, "parang.sqlite");
  const config: ParangConfig = { providers: {} };
  try {
    const database = new ParangDatabase(databasePath);
    try {
      const repositories = new Repositories(database);
      seedRepositories(repositories, [repository]);
      const seeded = repositories.getEnabledRepository(repository.id)!;
      const description = createDescriptionObservationV1({ title: "Deploy", body: "Keep the queue" });
      const enqueue = (pullRequestNumber: number, headSha: string) => {
        repositories.upsertReviewRequest({
          repositoryId: repository.id,
          pullRequestNumber,
          headSha,
          source: "poll",
          requestAuthority: "assignment",
        });
        const job = repositories.recordCiAndEnqueue(repository.id, pullRequestNumber, headSha, "PASSED", undefined, {
          baseSha: "b".repeat(40),
          reviewConfigId: seeded.reviewConfigId!,
          policyDigest: gjcReviewPolicyDigest(),
          observedDescriptionDigest: description.observedDescriptionDigest,
          projectionDigest: description.projection.projectionDigest,
          ...ciProof("SUCCESS", "SATISFIED"),
        });
        if (!job) throw new Error("expected an admitted review job");
      };
      enqueue(7, "a".repeat(40));
      markLocalReady(repositories);
      if (!repositories.claimNextReviewJob()) throw new Error("expected a running review job");
      enqueue(8, "c".repeat(40));
    } finally {
      database.close();
    }

    // The next build is a copy of this source tree; each restart below runs the
    // control plane's startup reconciliation from that build on the same database.
    cpSync(join(root, "src"), join(copy, "src"), { recursive: true });
    symlinkSync(join(root, "node_modules"), join(copy, "node_modules"), "dir");
    writeFileSync(
      join(copy, "restart.ts"),
      `import { reconcileRepositoryPolicies } from "./src/cli/daemon/run.ts";
import { ParangDatabase } from "./src/storage/database.ts";
import { Repositories } from "./src/storage/repositories.ts";
const database = new ParangDatabase(process.argv[2]);
reconcileRepositoryPolicies(JSON.parse(process.argv[3]), new Repositories(database));
console.log(JSON.stringify(database.sqlite.query("SELECT pull_request_number, state, completion_code FROM review_jobs ORDER BY pull_request_number, rowid").all()));
database.close();
`,
    );
    const restartControlPlane = (): unknown => {
      const result = Bun.spawnSync([process.execPath, "restart.ts", databasePath, JSON.stringify(config)], {
        cwd: copy,
      });
      expect(result.stderr.toString()).toBe("");
      expect(result.exitCode).toBe(0);
      return JSON.parse(result.stdout.toString());
    };
    const live = [
      { pull_request_number: 7, state: "RUNNING", completion_code: null },
      { pull_request_number: 8, state: "QUEUED", completion_code: null },
    ];

    expect(restartControlPlane()).toEqual(live);

    for (const hostSource of ["src/runtime/gjc-review-evidence.ts", "src/runtime/production.ts"])
      appendFileSync(join(copy, hostSource), "\n// changed host source\n");
    expect(restartControlPlane()).toEqual(live);

    appendFileSync(join(copy, "src/runtime/gjc-review-prompt.txt"), "\nChanged review instruction.\n");
    expect(restartControlPlane()).toEqual([
      { pull_request_number: 7, state: "CANCELLED", completion_code: "superseded_evidence_epoch" },
      { pull_request_number: 7, state: "QUEUED", completion_code: null },
      { pull_request_number: 8, state: "CANCELLED", completion_code: "superseded_evidence_epoch" },
      { pull_request_number: 8, state: "QUEUED", completion_code: null },
    ]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 180_000);

test("a start keeps review identity stable across model preset changes", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const config = (preset: string): ParangConfig => ({ providers: {}, gjc: { preset } });
    seedRepositories(repositories, [repository]);
    reconcileRepositoryPolicies(config("review-luna"), repositories);
    const initialReviewConfigId = repositories.listRepositories()[0]?.reviewConfigId;
    reconcileRepositoryPolicies(config("alternate"), repositories);
    expect(initialReviewConfigId).toBeDefined();
    expect(repositories.listRepositories()[0]?.reviewConfigId).toBe(initialReviewConfigId);
  } finally {
    database.close();
  }
});

test("policy identity rotates when passed-CI admission changes", () => {
  expect(policyReviewConfigId(repository, "github.com")).not.toBe(
    policyReviewConfigId({ ...repository, requirePassedCi: false }, "github.com"),
  );
  expect(policyReviewConfigId(repository, "github.com")).not.toBe(
    policyReviewConfigId({ ...repository, requiredCiChecks: ["required"] }, "github.com"),
  );
  expect(policyReviewConfigId(repository, "github.com")).not.toBe(
    policyReviewConfigId({ ...repository, ciSource: "graphql_status_check_rollup" }, "github.com"),
  );
});

test("policy identity excludes listing, automatic admission and webhook acceleration", () => {
  const expected = policyReviewConfigId(repository, "github.com");
  for (const scheduling of [
    { enabled: false },
    { autoSelfReview: false },
    { autoSelfReview: true },
    { useWebhook: true },
    { enabled: false, autoSelfReview: false, useWebhook: true },
  ]) {
    expect(policyReviewConfigId({ ...repository, ...scheduling }, "github.com")).toBe(expected);
  }
});

test("policy identity binds the normalised GitHub host, not the apiUrl text", () => {
  expect(policyReviewConfigId(repository, "github.com")).not.toBe(
    policyReviewConfigId(repository, "github.enterprise.example"),
  );
});
