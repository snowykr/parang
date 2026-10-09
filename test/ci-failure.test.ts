import { expect, test } from "bun:test";

import { dispatchDaemonWebhook } from "../src/cli/main.js";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { renderCiFailureReview, renderFormalReview } from "../src/review/renderer.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  makeDescriptionSnapshotKey,
  type FinalFindingV1,
  type TypedLimitationV1,
} from "../src/storage/repository-types.js";
import type { CiObservation } from "../src/workers/ci-gate.js";
import { processCiObservation } from "../src/workers/ci-gate.js";
import { runOneReview } from "../src/workers/scheduler.js";

const repository = {
  id: "repo-1",
  provider: "github" as const,
  externalId: "123",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  reviewConfigId: "c".repeat(64),
};
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
test("CI ingress preserves captured policy context with or without an admission identity", () => {
  for (const formalReview of [false, true]) {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const capturedPolicy = { reviewConfigId: repository.reviewConfigId, policyDigest: "f".repeat(64) };
      repositories.upsertRepository({ ...repository, requirePassedCi: true, ...capturedPolicy });
      const observation: CiObservation = {
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        status: formalReview ? "PASSED" : "FAILED",
        ...capturedPolicy,
      };
      if (formalReview) {
        repositories.recordCompletedReviewSnapshot({
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          status: "RESOLVED",
          reviewState: "COMMENTED",
          verifiedCommentReview: true,
          submittedAt: "2026-08-20T00:00:00Z",
        });
        expect(repositories.hasEffectiveFormalReview(repository.id, 7, headSha)).toBeTrue();
      }
      repositories.upsertRepository({
        ...repository,
        requirePassedCi: true,
        reviewConfigId: "d".repeat(64),
        policyDigest: "e".repeat(64),
      });
      expect(processCiObservation(repositories, observation)).toBeNull();
      expect(
        database.sqlite
          .query<{ review_config_id: string | null; policy_digest: string | null }, []>(
            "SELECT review_config_id, policy_digest FROM ci_snapshots ORDER BY rowid DESC LIMIT 1",
          )
          .get(),
      ).toEqual({ review_config_id: capturedPolicy.reviewConfigId, policy_digest: capturedPolicy.policyDigest });
    } finally {
      database.close();
    }
  }
});
const renderedFinding = (
  sourceRole: "A1" | "A2" | "A3" | "A4" | "A5",
  severity: "P1" | "P3",
  title: string,
  targetId: string,
  explanation: string,
): FinalFindingV1 => ({
  schemaVersion: 1,
  findingId: "1".repeat(64),
  originRawFindingIds: ["2".repeat(64)],
  targetId,
  action: "Apply the required correction.",
  severity,
  title,
  explanation,
  evidence: {
    type: "host_policy",
    policyBundleDigest: "3".repeat(64),
    ruleId: "rendering-test",
    ruleVersion: 1,
    ruleDigest: "4".repeat(64),
  },
  evidenceDigest: "5".repeat(64),
  sourceRoles: [sourceRole],
  adjudicationReasonCode: "source_proven_policy_violation",
});
const renderedLimitation: TypedLimitationV1 = {
  schemaVersion: 1,
  limitationId: "6".repeat(64),
  category: "environment_unavailable",
  fact: "CMD_API_KEY was unavailable to A1.",
  preventedClaim: "A1 cannot execute the command-backed verification.",
  sourceRole: "A1",
};

function sealedDescriptionIdentity(
  repositories: Repositories,
  input: {
    readonly repositoryId?: string;
    readonly pullRequestNumber?: number;
    readonly headSha?: string;
    readonly baseSha?: string;
    readonly title?: string;
    readonly body?: string;
  } = {},
) {
  const repositoryId = input.repositoryId ?? repository.id;
  const pullRequestNumber = input.pullRequestNumber ?? 7;
  const exactHeadSha = input.headSha ?? headSha;
  const exactBaseSha = input.baseSha ?? baseSha;
  const description = createDescriptionObservationV1({
    title: input.title ?? "CI review",
    body: input.body ?? "CI review body",
  });
  repositories.insertOrGetReviewDescriptionSnapshot({
    repositoryId,
    pullRequestNumber,
    headSha: exactHeadSha,
    baseSha: exactBaseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    projection: description.projection,
  });
  return {
    baseSha: exactBaseSha,
    reviewConfigId: repository.reviewConfigId,
    snapshotKey: makeDescriptionSnapshotKey({
      repositoryId,
      pullRequestNumber,
      headSha: exactHeadSha,
      baseSha: exactBaseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
    }),
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    intentProjection: description.projection,
  };
}

function sealedCiObservation(
  repositories: Repositories,
  status: CiObservation["status"],
  input: {
    readonly running?: boolean;
    readonly reviewRequestAt?: string;
    readonly repositoryId?: string;
    readonly pullRequestNumber?: number;
    readonly headSha?: string;
    readonly baseSha?: string;
  } = {},
): CiObservation {
  const repositoryId = input.repositoryId ?? repository.id;
  const pullRequestNumber = input.pullRequestNumber ?? 7;
  const exactHeadSha = input.headSha ?? headSha;
  const running = input.running === true;
  const identity = sealedDescriptionIdentity(repositories, {
    repositoryId,
    pullRequestNumber,
    headSha: exactHeadSha,
    ...(input.baseSha === undefined ? {} : { baseSha: input.baseSha }),
  });
  return {
    repositoryId,
    pullRequestNumber,
    headSha: exactHeadSha,
    status,
    running,
    ...identity,
    ciFingerprint: sha256Hex(canonicalizeJson({ headSha: exactHeadSha.toLowerCase(), status, running })),
    ...(input.reviewRequestAt === undefined ? {} : { reviewRequestAt: input.reviewRequestAt }),
  };
}

function recordSealedCi(
  repositories: Repositories,
  status: CiObservation["status"],
  input: { readonly running?: boolean } = {},
) {
  const observation = sealedCiObservation(repositories, status, input);
  return repositories.recordCiAndEnqueue(
    observation.repositoryId,
    observation.pullRequestNumber,
    observation.headSha,
    status,
    undefined,
    {
      baseSha: observation.baseSha!,
      reviewConfigId: observation.reviewConfigId!,
      ciFingerprint: observation.ciFingerprint!,
      observedDescriptionDigest: observation.observedDescriptionDigest!,
      projectionDigest: observation.projectionDigest!,
    },
    observation.running === true,
  );
}

const dispatchPassedReview =
  (repositories: Repositories) =>
  async (observation: CiObservation): Promise<void> => {
    if (
      observation.baseSha === undefined ||
      observation.reviewConfigId === undefined ||
      observation.observedDescriptionDigest === undefined ||
      observation.projectionDigest === undefined ||
      observation.intentProjection === undefined
    )
      return;
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: observation.repositoryId,
      pullRequestNumber: observation.pullRequestNumber,
      headSha: observation.headSha,
      baseSha: observation.baseSha,
      observedDescriptionDigest: observation.observedDescriptionDigest,
      projectionDigest: observation.projectionDigest,
      projection: observation.intentProjection,
    });
    repositories.recordCiAndEnqueue(
      observation.repositoryId,
      observation.pullRequestNumber,
      observation.headSha,
      "PASSED",
      undefined,
      {
        baseSha: observation.baseSha,
        reviewConfigId: observation.reviewConfigId,
        ...(observation.reviewRequestAt === undefined ? {} : { requestEpoch: observation.reviewRequestAt }),
        ciFingerprint: observation.ciFingerprint!,
        observedDescriptionDigest: observation.observedDescriptionDigest,
        projectionDigest: observation.projectionDigest,
      },
    );
  };

test("a repeated same-head CI failure updates status without publishing a review", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, useWebhook: true });
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "webhook",
      requestedAt: "2026-08-20T00:00:00Z",
    });
    let cleared = 0;
    const statuses: Array<"FAILED" | "PASSED"> = ["FAILED", "FAILED", "PASSED", "FAILED"];
    const identity = sealedDescriptionIdentity(repositories);
    const runtime = {
      refreshCi: async () => {
        const status = statuses.shift() ?? "PASSED";
        return {
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          status,
          ...identity,
          reviewRequestAt: "2026-08-20T00:00:00Z",
          ciFingerprint: sha256Hex(canonicalizeJson({ headSha: headSha.toLowerCase(), status, running: false })),
          failedChecks: [
            { name: "unit <failure>", state: "FAILURE", bucket: "fail", link: "https://ci.example.test/run/1" },
          ],
        };
      },
      executeReview: async () => {
        throw new Error("code review must not run for failed CI");
      },
      clearCiFailure: async () => {
        cleared += 1;
      },
    };
    const webhook = (deliveryId: string) => ({
      deliveryId,
      event: "pull_request",
      payload: {
        repository: { id: repository.externalId, full_name: repository.externalId },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    });
    const config = { providers: {}, repositories: [{ ...repository, useWebhook: true }] };

    await dispatchDaemonWebhook(repositories, config, runtime, webhook("failed-1"));
    await dispatchDaemonWebhook(repositories, config, runtime, webhook("failed-2"));
    expect(
      database.sqlite
        .query<{ status: string }, []>("SELECT status FROM ci_snapshots ORDER BY rowid DESC LIMIT 1")
        .get(),
    ).toEqual({ status: "FAILED" });
    expect(repositories.claimNextReviewJob()).toBeNull();

    await dispatchDaemonWebhook(repositories, config, runtime, webhook("passed"), dispatchPassedReview(repositories));
    expect(
      database.sqlite
        .query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE repository_id = ?")
        .get(repository.id)?.state,
    ).toBe("QUEUED");
    expect(cleared).toBe(0);
    await dispatchDaemonWebhook(repositories, config, runtime, webhook("failed-3"));
    expect(
      database.sqlite
        .query<{ status: string }, []>("SELECT status FROM ci_snapshots ORDER BY rowid DESC LIMIT 1")
        .get(),
    ).toEqual({ status: "FAILED" });
    expect(repositories.claimNextReviewJob()).toBeNull();
    await dispatchDaemonWebhook(
      repositories,
      config,
      runtime,
      webhook("passed-again"),
      dispatchPassedReview(repositories),
    );
    expect(repositories.claimNextReviewJob()).toMatchObject({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
    });
  } finally {
    database.close();
  }
});
test("FAILED revokes queued and running same-head work, and a later PASSED generation runs", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    recordSealedCi(repositories, "PASSED");
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken) throw new Error("review job was not claimed");
    recordSealedCi(repositories, "FAILED");

    let executions = 0;
    expect(repositories.hasLiveReviewClaim(running.id, running.claimToken)).toBeFalse();
    expect(
      await runOneReview(repositories, async () => {
        executions += 1;
        return { verdict: "APPROVED", detail: {} };
      }),
    ).toBeFalse();
    expect(executions).toBe(0);

    recordSealedCi(repositories, "PASSED");
    expect(
      await runOneReview(repositories, async () => {
        executions += 1;
        return { verdict: "APPROVED", detail: {} };
      }),
    ).toBeTrue();
    expect(executions).toBe(1);
  } finally {
    database.close();
  }
});

test("an operator stop blocks CI rediscovery for every later head until explicit retry", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, requirePassedCi: false });
    const original = sealedCiObservation(repositories, "PASSED");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: original.headSha,
      source: "poll",
      requestedAt: "2026-08-20T00:00:00Z",
    });
    repositories.recordCiAndEnqueue(repository.id, 7, original.headSha, "PASSED", undefined, {
      baseSha: original.baseSha!,
      reviewConfigId: original.reviewConfigId!,
      ciFingerprint: original.ciFingerprint!,
      observedDescriptionDigest: original.observedDescriptionDigest!,
      projectionDigest: original.projectionDigest!,
    });
    const claimed = repositories.claimNextReviewJob();
    if (!claimed) throw new Error("expected a claimed review");
    repositories.cancelDashboardJob(claimed.id, "cancelled_by_dashboard");

    const newerHead = "c".repeat(40);
    const newer = sealedCiObservation(repositories, "PASSED", { headSha: newerHead });
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: newerHead,
      source: "poll",
      requestedAt: "2026-08-21T00:00:00Z",
    });
    expect(processCiObservation(repositories, newer)).toBeNull();
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(repositories.listPendingCiObservations()).toHaveLength(0);
  } finally {
    database.close();
  }
});

test("PENDING and stale observations never publish a CI verdict", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, useWebhook: true });
    let publications = 0;
    const config = { providers: {}, repositories: [{ ...repository, useWebhook: true }] };
    const observations: Array<CiObservation | undefined> = [
      sealedCiObservation(repositories, "PENDING", { reviewRequestAt: "2026-08-20T00:00:00Z" }),
      undefined,
    ];
    const runtime = {
      refreshCi: async () => observations.shift(),
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      publishCiFailure: async () => {
        publications += 1;
      },
    };
    const webhook = (deliveryId: string) => ({
      deliveryId,
      event: "pull_request",
      payload: {
        repository: { id: repository.externalId, full_name: repository.externalId },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    });

    await dispatchDaemonWebhook(repositories, config, runtime, webhook("pending"));
    await dispatchDaemonWebhook(repositories, config, runtime, webhook("stale"));
    expect(publications).toBe(0);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("cancelled CI observations are recorded without attempting to queue a review", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, useWebhook: true });
    const runtime = {
      refreshCi: async () => sealedCiObservation(repositories, "CANCELLED"),
      executeReview: async () => {
        throw new Error("cancelled CI must not start a review");
      },
    };
    const webhook = {
      deliveryId: "cancelled-ci",
      event: "pull_request",
      payload: {
        repository: { id: repository.externalId, full_name: repository.externalId },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    };

    await dispatchDaemonWebhook(
      repositories,
      { providers: {}, repositories: [{ ...repository, useWebhook: true }] },
      runtime,
      webhook,
    );
    expect(
      database.sqlite
        .query<{ status: string }, []>("SELECT status FROM ci_snapshots ORDER BY rowid DESC LIMIT 1")
        .get(),
    ).toEqual({ status: "CANCELLED" });
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("an in-progress check defers review until the exact head has no running checks", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, requirePassedCi: false });
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: "2026-08-20T00:00:00Z",
    });

    expect(
      processCiObservation(
        repositories,
        sealedCiObservation(repositories, "FAILED", { running: true, reviewRequestAt: "2026-08-20T00:00:00Z" }),
      ),
    ).toBeNull();
    expect(repositories.claimNextReviewJob()).toBeNull();

    expect(
      processCiObservation(
        repositories,
        sealedCiObservation(repositories, "FAILED", { reviewRequestAt: "2026-08-20T00:00:00Z" }),
      ),
    ).toMatchObject({ repositoryId: repository.id, headSha });
  } finally {
    database.close();
  }
});

test("a fresh review request requeues a failed review even when CI failed", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, requirePassedCi: false });
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: "2026-08-20T00:00:00Z",
    });
    recordSealedCi(repositories, "FAILED");
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken) throw new Error("expected a claimed review");
    repositories.failReviewJob(running.id, running.claimToken, "prior publication failed");

    expect(
      processCiObservation(
        repositories,
        sealedCiObservation(repositories, "FAILED", { reviewRequestAt: "2026-08-20T00:00:00Z" }),
      ),
    ).toMatchObject({ state: "FAILED", headSha });
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: "2026-08-21T00:00:00Z",
    });
    expect(
      processCiObservation(
        repositories,
        sealedCiObservation(repositories, "FAILED", { reviewRequestAt: "2026-08-21T00:00:00Z" }),
      ),
    ).toMatchObject({ state: "QUEUED", headSha });
  } finally {
    database.close();
  }
});

test("current request evidence is carried into pending FAILED CI admission", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, requirePassedCi: false });
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: "2999-01-01T00:00:00.000Z",
    });
    expect(processCiObservation(repositories, sealedCiObservation(repositories, "FAILED"))).toMatchObject({
      state: "QUEUED",
      headSha,
    });
    expect(repositories.listPendingCiObservations()).toMatchObject([
      { repositoryId: repository.id, pullRequestNumber: 7, headSha, reviewRequestAt: "2999-01-01T00:00:00.000Z" },
    ]);
  } finally {
    database.close();
  }
});

test("CI failure rendering is structured, bounded, and neutralized", () => {
  const rendered = renderCiFailureReview({
    reviewedHeadSha: headSha,
    baseSha,
    failedChecks: [{ name: "unit <failure>", state: "FAILURE", bucket: "fail", link: "https://ci.example.test/run/1" }],
    evidenceDigest: "d".repeat(64),
    marker: `ci-failure:${headSha}`,
  });

  expect(rendered).toStartWith("## Verdict\n\n**CHANGES_REQUESTED**");
  expect(rendered).toContain("## Findings / Required Changes");
  expect(rendered).toContain("## CI / Verification");
  expect(rendered).toContain("| Axis | Verdict | Coverage |");
  expect(rendered).toContain("## Limitations\n\nNone.");
  expect(rendered).toContain("unit &lt;failure&gt;");
  expect(rendered).toContain("https://ci.example.test/run/1");
  expect(rendered).toContain("A1-A5 review lanes were not invoked");
  expect(sha256Hex(rendered)).toBe("6a0000cc99dc2f5bc57a8fe8c2b1c9a093404844236e03af3e78539375164345");
});
test("CI failure rendering caps check count and untrusted field length", () => {
  const rendered = renderCiFailureReview({
    reviewedHeadSha: headSha,
    baseSha,
    failedChecks: Array.from({ length: 26 }, (_, index) => ({
      name: index === 0 ? `REQUEST_CHANGES${"<".repeat(600)}` : `check-${index}`,
      state: "FAILURE",
      bucket: "fail",
    })),
    evidenceDigest: "e".repeat(64),
    marker: `ci-failure:${headSha}`,
  });

  expect(rendered).not.toContain("check-25");
  expect(rendered).not.toContain("<".repeat(10));
  expect(rendered.length).toBeLessThan(10_000);
});

test("formal rendering follows the reference section order and preserves only valid finding references", () => {
  const rendered = renderFormalReview({
    verdict: "CHANGES_REQUESTED",
    summary: "A change is required.",
    findings: [
      renderedFinding(
        "A2",
        "P1",
        "Missing validation",
        "src/api.ts:42-44",
        "Validate the request before it reaches storage.",
      ),
      renderedFinding("A3", "P3", "Legacy finding without a source <tag>", "src/legacy.ts:1", "Informational only."),
    ],
    verification: ["Policy permits pending checks."],
    ciChecks: [
      { name: "needs-human approval", state: "FAILURE", bucket: "fail", link: "https://ci.example.test/human" },
    ],
    limitations: [renderedLimitation, renderedLimitation],
    axisCoverage: {
      A1: "Reviewed contract.",
      A2: "Reviewed failures.",
      A3: "Reviewed trust.",
      A4: "Reviewed CI.",
      A5: "Reviewed platform.",
    },
    axisVerdicts: { A1: "APPROVED", A2: "CHANGES_REQUESTED", A3: "APPROVED", A4: "APPROVED", A5: "APPROVED" },
    reviewedHeadSha: headSha,
    baseSha,
    evidenceDigest: "f".repeat(64),
    marker: `review:${headSha}`,
  });

  expect(rendered.match(/^## .+$/gm)).toEqual([
    "## Verdict",
    "## Summary",
    "## Findings / Required Changes",
    "## CI / Verification",
    "## Axis Coverage",
    "## Limitations",
  ]);
  expect(rendered).toContain("**[P1] Missing validation.**  \n   **Reference:** `src/api.ts:42-44`  ");
  expect(rendered).toContain("**[P3] Legacy finding without a source &lt;tag&gt;.**");
  expect(rendered).toContain("| A2. Architecture / Correctness / Failure | CHANGES_REQUESTED | Reviewed failures. |");
  expect(rendered).toContain("1 needs-human check is non-gating and excluded from the verdict");
  expect(rendered.match(/CMD_API_KEY was unavailable to A1/g)).toHaveLength(1);
});

test("formal rendering never drops the canonical limitations section", () => {
  const rendered = renderFormalReview({
    verdict: "APPROVED",
    summary: "Reviewed.",
    findings: [],
    verification: [],
    limitations: [],
    axisCoverage: { A1: "Reviewed.", A2: "Reviewed.", A3: "Reviewed.", A4: "Reviewed.", A5: "Reviewed." },
    axisVerdicts: { A1: "APPROVED", A2: "APPROVED", A3: "APPROVED", A4: "APPROVED", A5: "APPROVED" },
    reviewedHeadSha: headSha,
    baseSha,
    evidenceDigest: "f".repeat(64),
    marker: `review:${headSha}`,
  });

  expect(rendered.match(/^## .+$/gm)).toEqual([
    "## Verdict",
    "## Summary",
    "## Findings / Required Changes",
    "## CI / Verification",
    "## Axis Coverage",
    "## Limitations",
  ]);
  expect(rendered).toContain("## Limitations\n\nNone.");
});

test("formal renderer consumes only accepted final finding fields", () => {
  const rendered = renderFormalReview({
    verdict: "CHANGES_REQUESTED",
    summary: "A change is required.",
    findings: [
      {
        ...renderedFinding("A1", "P1", "Claim mismatch", "attacker.ts:999", "Keep the behavior aligned."),
        evidence: {
          type: "intent_plus_implementation",
          intent: {
            type: "intent",
            snapshotDigest: "a".repeat(64),
            field: "title",
            projectionDigest: "a".repeat(64),
            startByte: 0,
            endByte: 1,
            receiptSequence: 0,
            receiptDigest: "7".repeat(64),
          },
          implementation: {
            type: "exact_text",
            snapshotDigest: "a".repeat(64),
            path: "src/guard.ts",
            startByte: 11,
            endByte: 32,
            startLine: 2,
            endLine: 2,
            receiptSequence: 1,
            receiptDigest: "8".repeat(64),
          },
        },
      },
    ],
    verification: [],
    limitations: [],
    axisCoverage: { A1: "Reviewed.", A2: "Reviewed.", A3: "Reviewed.", A4: "Reviewed.", A5: "Reviewed." },
    axisVerdicts: { A1: "CHANGES_REQUESTED", A2: "APPROVED", A3: "APPROVED", A4: "APPROVED", A5: "APPROVED" },
    reviewedHeadSha: headSha,
    baseSha,
    evidenceDigest: "f".repeat(64),
    marker: `review:${headSha}`,
  });
  expect(rendered).toContain("`attacker.ts:999`");
  expect(rendered).toContain("Keep the behavior aligned.");
});

test("formal CI summaries do not dump passing or pending check names", () => {
  const rendered = renderFormalReview({
    verdict: "APPROVED",
    summary: "Reviewed.",
    findings: [],
    verification: ["CI results were observed."],
    ciChecks: [
      ...Array.from({ length: 10 }, (_, index) => ({ name: `passing-${index}`, state: "SUCCESS", bucket: "pass" })),
      ...Array.from({ length: 10 }, (_, index) => ({ name: `pending-${index}`, state: "PENDING", bucket: "pending" })),
      { name: "failure-0", state: "FAILURE", bucket: "fail" },
    ],
    limitations: [],
    axisCoverage: { A1: "Reviewed.", A2: "Reviewed.", A3: "Reviewed.", A4: "Reviewed.", A5: "Reviewed." },
    axisVerdicts: { A1: "APPROVED", A2: "APPROVED", A3: "APPROVED", A4: "APPROVED", A5: "APPROVED" },
    reviewedHeadSha: headSha,
    baseSha,
    evidenceDigest: "f".repeat(64),
    marker: `review:${headSha}`,
  });

  expect(rendered).toContain("CI summary: 10 passing, 1 failing, 10 pending/cancelled/skipped.");
  expect(rendered).toContain("failure-0");
  expect(rendered).not.toContain("passing-0");
  expect(rendered).not.toContain("pending-0");
});
