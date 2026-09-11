import { expect, test } from "bun:test";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { publishVerdict, reconcilePublishedVerdict } from "../src/github-user/publisher.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { makeDescriptionSnapshotKey, publicationMarkerV2 } from "../src/storage/repository-types.js";
import { publishReview } from "../src/workers/publication.js";

const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const policyDigest = "c".repeat(64);
const reviewConfigId = "d".repeat(64);
const requestEpoch = "2026-08-29T00:00:00.000Z";
const repository = {
  id: "repo-1",
  provider: "github" as const,
  externalId: "123",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  requirePassedCi: true,
  reviewConfigId,
  policyDigest,
};
const pr = { owner: "acme", repo: "widget", number: 7, headSha };
const publisherMarker = `<!-- parang:pub.v2:${"e".repeat(64)} -->`;
const commentHeadMarker = `<!-- parang:gjc-comment-review:${headSha} -->`;
const publisherBody = `Publication body\n${publisherMarker}`;
const description = createDescriptionObservationV1({ title: "Publication fence", body: "Exact publication authority" });
const ciFingerprint = sha256Hex(canonicalizeJson({ headSha: headSha.toLowerCase(), status: "PASSED", running: false }));

function descriptionIdentity() {
  return {
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    snapshotKey: makeDescriptionSnapshotKey({
      repositoryId: repository.id,
      pullRequestNumber: pr.number,
      headSha,
      baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
    }),
  };
}

function setupPublicationAuthority(repositories: Repositories) {
  repositories.upsertRepository(repository);
  repositories.upsertReviewRequest({
    repositoryId: repository.id,
    pullRequestNumber: pr.number,
    headSha,
    source: "poll",
    requestedAt: requestEpoch,
    requestEpoch,
  });
  repositories.insertOrGetReviewDescriptionSnapshot({
    repositoryId: repository.id,
    pullRequestNumber: pr.number,
    headSha,
    baseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    projection: description.projection,
  });
  const queued = repositories.recordCiAndEnqueue(
    repository.id,
    pr.number,
    headSha,
    "PASSED",
    undefined,
    {
      baseSha,
      reviewConfigId,
      policyDigest,
      requestEpoch,
      ciFingerprint,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    },
    false,
    false,
    0,
    ciFingerprint,
  );
  if (!queued) throw new Error("expected publication job to be queued");
  const job = repositories.claimNextReviewJob();
  if (!job?.claimToken || !job.evidenceEpoch || !job.requestEpoch || !job.ciFingerprint)
    throw new Error("expected publication job with exact durable authority");
  return job;
}

function v2Body(job: ReturnType<typeof setupPublicationAuthority>, verdict: "APPROVED" | "CHANGES_REQUESTED") {
  const description = descriptionIdentity();
  return `CI publication body\n${publicationMarkerV2({ channel: "ci_failure", repositoryId: repository.id, pullRequestNumber: pr.number, headSha, baseSha, verdict, evidenceEpoch: job.evidenceEpoch!, requestEpoch: job.requestEpoch!, ciFingerprint: job.ciFingerprint!, reviewConfigId, policyDigest, observedDescriptionDigest: description.observedDescriptionDigest, projectionDigest: description.projectionDigest, descriptionSnapshotKey: description.snapshotKey })}`;
}

function gateway(run: GhGateway["run"]): GhGateway {
  return {
    verifyUser: async () => ({ login: "owner" }),
    getPullRequest: async () => ({
      number: pr.number,
      authorLogin: "another-user",
      requestedReviewers: ["owner"],
      headRefOid: headSha,
      baseRefOid: baseSha,
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
    }),
    getPullRequestChecks: async () => [],
    run,
  };
}

function dependencies(
  repositories: Repositories,
  job: ReturnType<typeof setupPublicationAuthority>,
  body: string,
  gatewayInstance: GhGateway,
  target: "formal_review" | "comment_review" = "formal_review",
) {
  return {
    repositories,
    repositoryId: repository.id,
    gateway: gatewayInstance,
    isCurrent: async () => true,
    pr,
    baseSha,
    body,
    descriptionIdentity: descriptionIdentity(),
    jobId: job.id,
    jobClaimToken: job.claimToken!,
    evidenceEpoch: job.evidenceEpoch!,
    requestEpoch: job.requestEpoch!,
    ciFingerprint: job.ciFingerprint!,
    reviewConfigId,
    policyDigest,
    channel: "ci_failure" as const,
    verifyMutationTarget: async () => target,
  } as const;
}

test("both publisher targets synchronously fence immediately before exactly one POST", async () => {
  for (const [target, verdict, event, body] of [
    ["formal_review", "APPROVED", "APPROVE", publisherBody],
    ["formal_review", "CHANGES_REQUESTED", "REQUEST_CHANGES", publisherBody],
    ["comment_review", "APPROVED", "COMMENT", publisherBody],
    ["comment_review", "APPROVED", "COMMENT", `${publisherBody}\n${commentHeadMarker}`],
    ["comment_review", "CHANGES_REQUESTED", "COMMENT", publisherBody],
    ["comment_review", "CHANGES_REQUESTED", "COMMENT", `${publisherBody}\n${commentHeadMarker}`],
  ] as const) {
    const events: string[] = [];
    const api = gateway(async (args) => {
      events.push(args.includes("POST") ? "post" : "read");
      expect(args).toEqual([
        "api",
        "repos/acme/widget/pulls/7/reviews",
        "--method",
        "POST",
        "--raw-field",
        `event=${event}`,
        "--raw-field",
        `body=${body}`,
        "--raw-field",
        `commit_id=${headSha}`,
      ]);
      return { exitCode: 0, stdout: "{}", stderr: "" };
    });
    const publication = await publishVerdict(
      api,
      verdict,
      pr,
      body,
      target === "comment_review",
      async () => {
        events.push("select");
        return target;
      },
      (selected) => {
        events.push(`fence:${selected}`);
      },
    );
    expect(events).toEqual(["select", `fence:${target}`, "post"]);
    expect(publication).toEqual({ verdict, body, publication: target });
  }
});

test("failed or cancelled fence makes zero POST invocations for both native targets", async () => {
  for (const target of ["formal_review", "comment_review"] as const) {
    for (const failure of [new Error("CAS lost"), new DOMException("cancelled", "AbortError")]) {
      const events: string[] = [];
      const api = gateway(async () => {
        events.push("post");
        return { exitCode: 0, stdout: "{}", stderr: "" };
      });
      await expect(
        publishVerdict(
          api,
          "APPROVED",
          pr,
          publisherBody,
          true,
          async () => {
            events.push("select");
            return target;
          },
          (selected) => {
            events.push(`fence:${selected}`);
            throw failure;
          },
        ),
      ).rejects.toMatchObject({ phase: "preflight", cause: failure });
      expect(events).toEqual(["select", `fence:${target}`]);
    }
  }
});

test("mutation target verification failures stay before the POST fence", async () => {
  for (const failure of [new Error("head changed"), new DOMException("cancelled", "AbortError")]) {
    const events: string[] = [];
    const api = gateway(async () => {
      events.push("post");
      return { exitCode: 0, stdout: "{}", stderr: "" };
    });
    const publication = publishVerdict(
      api,
      "APPROVED",
      pr,
      publisherBody,
      true,
      async () => {
        events.push("select");
        throw failure;
      },
      () => {
        events.push("fence");
      },
    );
    if (failure instanceof DOMException) await expect(publication).rejects.toBe(failure);
    else await expect(publication).rejects.toMatchObject({ phase: "preflight", cause: failure });
    expect(events).toEqual(["select"]);
  }
});

test("unauthorized comment reviews and obsolete mutation targets fail before the fence", async () => {
  for (const [target, allowed] of [
    ["comment_review", false],
    ["pr_comment", true],
    ["invalid", true],
  ] as const) {
    const events: string[] = [];
    const api = gateway(async () => {
      events.push("post");
      return { exitCode: 0, stdout: "{}", stderr: "" };
    });
    await expect(
      publishVerdict(
        api,
        "APPROVED",
        pr,
        publisherBody,
        allowed,
        async () => {
          events.push("select");
          return target as never;
        },
        () => {
          events.push("fence");
        },
      ),
    ).rejects.toMatchObject({ phase: "preflight" });
    expect(events).toEqual(["select"]);
  }
});

test("native review API errors never retry or fall back to issue comments", async () => {
  for (const target of ["formal_review", "comment_review"] as const) {
    for (const failure of [new Error("GitHub rejected review"), new DOMException("cancelled", "AbortError")]) {
      const events: string[] = [];
      const api = gateway(async (args) => {
        expect(args[1]).toBe("repos/acme/widget/pulls/7/reviews");
        expect(args).toContain("POST");
        expect(args).toContain(`commit_id=${headSha}`);
        expect(args).toContain(target === "comment_review" ? "event=COMMENT" : "event=APPROVE");
        events.push("post");
        throw failure;
      });
      const publication = publishVerdict(
        api,
        "APPROVED",
        pr,
        publisherBody,
        true,
        async () => {
          events.push("select");
          return target;
        },
        (selected) => {
          events.push(`fence:${selected}`);
        },
      );
      if (failure instanceof DOMException) await expect(publication).rejects.toBe(failure);
      else await expect(publication).rejects.toMatchObject({ phase: "post", cause: failure });
      expect(events).toEqual(["select", `fence:${target}`, "post"]);
    }
  }
});

test("publication identity and optional head markers reject ambiguity before any GitHub call", async () => {
  const invalidBodies = [
    "body without a marker",
    "body\n<!-- parang:legacy-marker -->",
    commentHeadMarker,
    `${publisherBody}\n${publisherMarker}`,
    `${publisherBody}\n<!-- parang:pub.v2:${"f".repeat(64)} -->`,
    `${publisherBody}\n${commentHeadMarker}\n${commentHeadMarker}`,
    `${publisherBody}\n<!-- parang:gjc-comment-review:${baseSha} -->`,
    `${publisherBody}\n${commentHeadMarker}\n<!-- parang:gjc-comment-review:${baseSha} -->`,
    `${publisherBody}\n<!-- parang:pub.v2:forged -->`,
    `${publisherBody}\n<!--parang:pub.v2:${"f".repeat(64)} -->`,
    `${publisherBody}\n<!-- PARANG:pub.v2:${"f".repeat(64)} -->`,
    `${publisherBody}\n<!-- parang :pub.v2:${"f".repeat(64)} -->`,
    `${publisherBody}\n<!-- parang:gjc-comment-review:forged -->`,
    `${publisherBody}\n<!-- parang:gjc-comment-review:${headSha}`,
    `${publisherBody}\n<!-- parang:gjc-comment-review:${"A".repeat(40)} -->`,
    `${publisherBody}\n<!-- parang:gjc-comment-review:${"a".repeat(39)} -->`,
    `${publisherBody}\n<!-- parang:gjc-comment-review:${"a".repeat(41)} -->`,
    `${publisherBody}\n<!-- parang:gjc-comment-review:${"a".repeat(64)} -->`,
    `${publisherBody}\n<!-- parang:unknown -->`,
    `body\n<!-- parang:pub.v2:${"E".repeat(64)} -->`,
    `body\n<!-- parang:pub.v2:${"e".repeat(63)} -->`,
    `body\n<!-- parang:pub.v2:${"e".repeat(65)} -->`,
  ];
  for (const target of ["formal_review", "comment_review"] as const) {
    for (const body of invalidBodies) {
      const events: string[] = [];
      const api = {
        ...gateway(async () => {
          events.push("api");
          return { exitCode: 0, stdout: "[]", stderr: "" };
        }),
        verifyUser: async () => {
          events.push("identity");
          return { login: "owner" };
        },
      };
      await expect(
        publishVerdict(
          api,
          "APPROVED",
          pr,
          body,
          true,
          async () => {
            events.push("select");
            return target;
          },
          () => {
            events.push("fence");
          },
        ),
      ).rejects.toMatchObject({ phase: "preflight" });
      await expect(reconcilePublishedVerdict(api, target, "APPROVED", pr, body)).resolves.toMatchObject({
        kind: "INCONCLUSIVE",
        error: { phase: "preflight" },
      });
      expect(events).toEqual([]);
    }
  }
});

test("sealed-target reconciliation reads only that endpoint and never posts", async () => {
  const endpoints: string[] = [];
  const body = publisherBody;
  const api = gateway(async (args) => {
    expect(args).toEqual(["api", "repos/acme/widget/pulls/7/reviews", "--method", "GET", "--paginate", "--slurp"]);
    endpoints.push(args[1] ?? "");
    return { exitCode: 0, stdout: JSON.stringify([{ body, user: { login: "owner" } }]), stderr: "" };
  });
  for (const target of ["formal_review", "comment_review"] as const) {
    await expect(reconcilePublishedVerdict(api, target, "APPROVED", pr, body)).resolves.toEqual({
      kind: "NOT_OBSERVED",
    });
  }
  expect(endpoints).toEqual(["repos/acme/widget/pulls/7/reviews", "repos/acme/widget/pulls/7/reviews"]);
});

test("native review reconciliation binds state, exact head, author and complete marker-bearing body", async () => {
  for (const [target, verdict, state] of [
    ["formal_review", "APPROVED", "APPROVED"],
    ["formal_review", "CHANGES_REQUESTED", "CHANGES_REQUESTED"],
    ["formal_review", "APPROVED", "DISMISSED"],
    ["formal_review", "CHANGES_REQUESTED", "DISMISSED"],
    ["comment_review", "APPROVED", "COMMENTED"],
    ["comment_review", "CHANGES_REQUESTED", "COMMENTED"],
  ] as const) {
    for (const body of [publisherBody, `${publisherBody}\n${commentHeadMarker}`]) {
      const review = { state, commit_id: headSha, body, user: { login: "OwNeR" } };
      const invalidRecords = [
        { ...review, user: { login: "other-user" } },
        { ...review, user: { login: null } },
        { ...review, user: null },
        { ...review, user: [{ login: "owner" }] },
        { ...review, body: `${body}\nchanged` },
        { ...review, body: `${body}\n${publisherMarker}` },
        { ...review, body: body.replace(publisherMarker, `<!-- parang:pub.v2:${"f".repeat(64)} -->`) },
        { ...review, body: `${publisherMarker}\n<!-- parang:gjc-comment-review:${baseSha} -->` },
        { ...review, body: null },
        { ...review, commit_id: baseSha },
        { ...review, commit_id: undefined },
        { ...review, state: "PENDING" },
        { ...review, state: target === "comment_review" ? "APPROVED" : "COMMENTED" },
        {
          ...review,
          state:
            target === "comment_review"
              ? "CHANGES_REQUESTED"
              : verdict === "APPROVED"
                ? "CHANGES_REQUESTED"
                : "APPROVED",
        },
        ...(target === "comment_review" ? [{ ...review, state: "DISMISSED" }] : []),
        { body, user: { login: "owner" } },
        null,
      ];
      let records: unknown = [invalidRecords];
      let identities = 0;
      let reads = 0;
      const api = {
        ...gateway(async (args) => {
          reads += 1;
          expect(args).toEqual([
            "api",
            "repos/acme/widget/pulls/7/reviews",
            "--method",
            "GET",
            "--paginate",
            "--slurp",
          ]);
          return { exitCode: 0, stdout: JSON.stringify(records), stderr: "" };
        }),
        verifyUser: async () => {
          identities += 1;
          return { login: "owner" };
        },
      };
      await expect(reconcilePublishedVerdict(api, target, verdict, pr, body)).resolves.toEqual({
        kind: "NOT_OBSERVED",
      });
      records = [invalidRecords, [review]];
      await expect(reconcilePublishedVerdict(api, target, verdict, pr, body)).resolves.toEqual({
        kind: "MATCH",
        publication: { verdict, body, publication: target },
      });
      expect(identities).toBe(2);
      expect(reads).toBe(2);
    }
  }
});

test("incomplete sealed-target reads remain inconclusive", async () => {
  for (const target of ["formal_review", "comment_review"] as const) {
    for (const invalidJson of [false, true]) {
      let reads = 0;
      const api = gateway(async (args) => {
        reads += 1;
        expect(args[1]).toBe("repos/acme/widget/pulls/7/reviews");
        expect(args).toContain("GET");
        if (!invalidJson) throw new Error("visibility lag");
        return { exitCode: 0, stdout: "not JSON", stderr: "" };
      });
      await expect(reconcilePublishedVerdict(api, target, "APPROVED", pr, publisherBody)).resolves.toMatchObject({
        kind: "INCONCLUSIVE",
        error: { phase: "preflight" },
      });
      expect(reads).toBe(1);
    }
  }
});

test("invalid sealed reconciliation targets fail closed before GitHub reads", async () => {
  let reads = 0;
  const api = gateway(async () => {
    reads += 1;
    return { exitCode: 0, stdout: "[]", stderr: "" };
  });
  for (const target of ["invalid", "pr_comment"]) {
    await expect(reconcilePublishedVerdict(api, target as never, "APPROVED", pr, publisherBody)).resolves.toMatchObject(
      { kind: "INCONCLUSIVE", error: { phase: "preflight" } },
    );
  }
  expect(reads).toBe(0);
});

test("failed currentness makes zero POST invocations", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const job = setupPublicationAuthority(repositories);
    let posts = 0;
    const api = gateway(async (args) => {
      if (args.includes("POST")) posts += 1;
      return { exitCode: 0, stdout: "{}", stderr: "" };
    });
    const work = { ...dependencies(repositories, job, v2Body(job, "APPROVED"), api), isCurrent: async () => false };
    await expect(publishReview("APPROVED", work)).resolves.toMatchObject({ kind: "stale", code: "request_not_active" });
    expect(posts).toBe(0);
  } finally {
    database.close();
  }
});

test("safe mode before the synchronous fence defers with zero POST invocations", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const job = setupPublicationAuthority(repositories);
    let posts = 0;
    const api = gateway(async (args) => {
      if (args.includes("POST")) posts += 1;
      return { exitCode: 0, stdout: "{}", stderr: "" };
    });
    const work = { ...dependencies(repositories, job, v2Body(job, "APPROVED"), api), mutationAllowed: () => false };
    await expect(publishReview("APPROVED", work)).resolves.toMatchObject({
      kind: "deferred",
      code: "publication_prepost_transient",
    });
    expect(posts).toBe(0);
  } finally {
    database.close();
  }
});

test("pre-fence AbortError makes zero POST invocations", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const job = setupPublicationAuthority(repositories);
    let posts = 0;
    const api = gateway(async (args) => {
      if (args.includes("POST")) posts += 1;
      return { exitCode: 0, stdout: "{}", stderr: "" };
    });
    const work = {
      ...dependencies(repositories, job, v2Body(job, "APPROVED"), api),
      verifyMutationTarget: async () => {
        throw new DOMException("cancelled", "AbortError");
      },
    };
    await expect(publishReview("APPROVED", work)).resolves.toMatchObject({ kind: "stale", code: "request_not_active" });
    expect(posts).toBe(0);
  } finally {
    database.close();
  }
});

test("post-fence AbortError cannot POST again or rematerialize when only request epoch drifts", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const job = setupPublicationAuthority(repositories);
    const body = v2Body(job, "APPROVED");
    let posts = 0;
    const failed = gateway(async (args) => {
      if (args.includes("POST")) {
        posts += 1;
        throw new DOMException("cancelled", "AbortError");
      }
      return { exitCode: 0, stdout: "[]", stderr: "" };
    });
    await expect(publishReview("APPROVED", dependencies(repositories, job, body, failed))).resolves.toMatchObject({
      kind: "ambiguous",
    });
    const reconciliation = repositories.claimPublicationReconciliationWork(1)[0];
    if (!reconciliation) throw new Error("expected ambiguous publication reconciliation work");
    expect(
      repositories.applyPublicationReconciliationObservation({ ...reconciliation, observation: "NOT_OBSERVED" }),
    ).toBe("inconclusive");
    database.sqlite
      .query("UPDATE action_reservations SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
      .run(reconciliation.actionId);
    const confirmedAbsence = repositories.claimPublicationReconciliationWork(1)[0];
    if (!confirmedAbsence) throw new Error("expected repeated absence reconciliation work");
    expect(
      repositories.applyPublicationReconciliationObservation({ ...confirmedAbsence, observation: "NOT_OBSERVED" }),
    ).toBe("absent");
    const retry = gateway(async (args) => {
      if (args.includes("POST")) posts += 1;
      return { exitCode: 0, stdout: "{}", stderr: "" };
    });
    await expect(
      publishReview("APPROVED", {
        ...dependencies(repositories, job, body, retry),
        requestEpoch: "2026-08-30T00:00:00.000Z",
      }),
    ).resolves.toMatchObject({ kind: "stale" });
    expect(posts).toBe(1);
    expect(
      database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_publication_intents").get(),
    ).toEqual({
      count: 1,
    });
    expect(
      database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM action_reservations").get(),
    ).toEqual({
      count: 1,
    });
  } finally {
    database.close();
  }
});

test("native authority mismatch and owner confirmation reject before intent, action, or GitHub POST", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const job = setupPublicationAuthority(repositories);
    const body = `Review body\n${publicationMarkerV2({ channel: "review", repositoryId: repository.id, pullRequestNumber: pr.number, headSha, baseSha, verdict: "APPROVED", evidenceEpoch: job.evidenceEpoch!, requestEpoch: job.requestEpoch!, ciFingerprint: job.ciFingerprint!, reviewConfigId, policyDigest, observedDescriptionDigest: description.observedDescriptionDigest, projectionDigest: description.projection.projectionDigest, descriptionSnapshotKey: descriptionIdentity().snapshotKey })}`;
    expect(body).toContain("<!-- parang:pub.v2:");
    let posts = 0;
    const api = gateway(async (args) => {
      if (args.includes("POST")) posts += 1;
      return { exitCode: 0, stdout: "{}", stderr: "" };
    });
    const invalidNative = {
      ...dependencies(repositories, job, body, api),
      channel: "review" as const,
      sourceTreeId: "tree-a",
      sourceSnapshotDigest: "e".repeat(64),
      acceptedSynthesisDigest: "f".repeat(64),
      sourceAuthority: {
        schemaVersion: 1,
        treeId: "tree-a",
        sourceTreeId: "tree-b",
        sourceSnapshotDigest: "e".repeat(64),
        acceptedSynthesisDigest: "f".repeat(64),
        verdict: "OWNER_CONFIRMATION_REQUIRED",
      },
    } as any;
    await expect(publishReview("APPROVED", invalidNative)).resolves.toMatchObject({ kind: "stale" });
    expect(posts).toBe(0);
    expect(
      database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_publication_intents").get()
        ?.count,
    ).toBe(0);
    expect(
      database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM action_reservations").get()?.count,
    ).toBe(0);
  } finally {
    database.close();
  }
});
