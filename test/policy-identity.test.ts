import { expect, test } from "bun:test";
import { seedRepositoryPolicies } from "../src/cli/main.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import type { ParangConfig } from "../src/config/types.js";
import { canonicalizeJson, type JsonValue, sha256Hex } from "../src/contracts/canonical.js";
import {
  GJC_QUALITY_REVIEW_PROMPT_DIGEST,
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

test("policy identity binds the exact native quality prompt and protocol", () => {
  const binding = gjcReviewPolicyBinding();
  expect(binding).toEqual({ protocol: "gjc-native-quality-v1", promptDigest: GJC_QUALITY_REVIEW_PROMPT_DIGEST });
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
    expect(
      database.sqlite
        .query<{ policy_digest: string | null }, []>("SELECT policy_digest FROM repositories WHERE id = 'widget'")
        .get()?.policy_digest,
    ).toBe(gjcReviewPolicyDigest());
    database.sqlite.query("UPDATE repositories SET policy_digest = NULL, enabled = 0 WHERE id = 'widget'").run();
    seedRepositoryPolicies(config("alternate"), repositories);
    expect(initialReviewConfigId).toBeDefined();
    expect(repositories.listRepositories()[0]?.reviewConfigId).toBe(initialReviewConfigId);
    expect(
      database.sqlite
        .query<{ policy_digest: string; enabled: number }, []>(
          "SELECT policy_digest, enabled FROM repositories WHERE id = 'widget'",
        )
        .get(),
    ).toEqual({ policy_digest: gjcReviewPolicyDigest(), enabled: 0 });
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
