import { expect, test } from "bun:test";
import { appendFileSync, cpSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { seedRepositoryPolicies } from "../src/cli/main.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import type { ParangConfig } from "../src/config/types.js";
import { canonicalizeJson, type JsonValue, sha256Hex } from "../src/contracts/canonical.js";
import {
  GJC_REVIEW_PROMPT_DIGEST,
  gjcReviewPolicyBinding,
  gjcReviewPolicyDigest,
} from "../src/runtime/gjc-review-session.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";

const repository = {
  id: "widget",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
};

test("policy identity binds analysis protocol, renderer source and enforced tool policy", () => {
  const binding = gjcReviewPolicyBinding();
  expect(binding.protocol).toBe("gjc-analysis-only-v2");
  expect(binding.promptDigest).toBe(GJC_REVIEW_PROMPT_DIGEST);
  expect(binding.executionPolicy.spawns).toBe("critic");
  expect(binding.hostSourceDigest).toMatch(/^[0-9a-f]{64}$/);
  const expected = sha256Hex(
    canonicalizeJson({
      repository: {
        ...repository,
        requirePassedCi: true,
        requiredCiChecks: [],
        commentOnSelfReview: true,
        ciSource: "rest_check_runs",
      },
      providers: {},
      reviewPolicy: {
        policyBinding: binding,
        policyBindingDigest: gjcReviewPolicyDigest(),
      },
    } as unknown as JsonValue),
  );
  expect(policyReviewConfigId(repository)).toBe(expected);
});

test("policy digest rotates when critic evidence validation source changes", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const copy = mkdtempSync(join(tmpdir(), "parang-policy-identity-"));
  try {
    cpSync(join(root, "src"), join(copy, "src"), { recursive: true });
    symlinkSync(join(root, "node_modules"), join(copy, "node_modules"), "dir");
    const digest = () => {
      const result = Bun.spawnSync(
        [
          process.execPath,
          "-e",
          'import { gjcReviewPolicyDigest } from "./src/runtime/gjc-review-session.ts"; console.log(gjcReviewPolicyDigest())',
        ],
        { cwd: copy },
      );
      expect(result.exitCode).toBe(0);
      return result.stdout.toString().trim();
    };
    const original = digest();
    expect(original).toBe(gjcReviewPolicyDigest());
    appendFileSync(join(copy, "src/runtime/gjc-review-evidence.ts"), "\n// changed validation source\n");
    expect(digest()).not.toBe(original);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
});

test("repository seeding keeps review identity stable across model preset changes", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const config = (preset: string): ParangConfig => ({
      providers: {},
      repositories: [repository],
      gjc: { preset },
    });
    seedRepositoryPolicies(config("review-luna"), repositories);
    const initialReviewConfigId = repositories.listRepositories()[0]?.reviewConfigId;
    seedRepositoryPolicies(config("alternate"), repositories);
    expect(initialReviewConfigId).toBeDefined();
    expect(repositories.listRepositories()[0]?.reviewConfigId).toBe(initialReviewConfigId);
  } finally {
    database.close();
  }
});

test("policy identity rotates when passed-CI admission changes", () => {
  expect(policyReviewConfigId(repository)).not.toBe(policyReviewConfigId({ ...repository, requirePassedCi: false }));
  expect(policyReviewConfigId(repository)).not.toBe(
    policyReviewConfigId({ ...repository, requiredCiChecks: ["required"] }),
  );
  expect(policyReviewConfigId(repository)).not.toBe(
    policyReviewConfigId({ ...repository, commentOnSelfReview: false }),
  );
  expect(policyReviewConfigId(repository)).not.toBe(
    policyReviewConfigId({ ...repository, ciSource: "graphql_status_check_rollup" }),
  );
  expect(policyReviewConfigId(repository)).toBe(policyReviewConfigId({ ...repository, useWebhook: true }));
});
