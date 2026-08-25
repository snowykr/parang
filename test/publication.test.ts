import { expect, test } from "bun:test";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { publishReview } from "../src/workers/publication.js";
import { findPublishedVerdict, publishVerdict } from "../src/github-user/publisher.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { makeDescriptionSnapshotKey } from "../src/storage/repository-types.js";

const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const repository = { id: "repo-1", provider: "github" as const, externalId: "123", owner: "acme", name: "widget", defaultBranch: "main" };
const pr = { owner: "acme", repo: "widget", number: 7, headSha };
const formalTarget = async () => "formal_review" as const;
const commentTarget = async () => "pr_comment" as const;

function publicationIdentity(currentPr = pr, currentBaseSha = baseSha) {
  const observedDescriptionDigest = "d".repeat(64);
  const projectionDigest = "e".repeat(64);
  return {
    snapshotKey: makeDescriptionSnapshotKey({ repositoryId: repository.id, pullRequestNumber: currentPr.number, headSha: currentPr.headSha, baseSha: currentBaseSha, observedDescriptionDigest }),
    observedDescriptionDigest,
    projectionDigest,
  } as const;
}

function gateway(run: GhGateway["run"], authorLogin = "another-user", isDraft = false): GhGateway {
  return {
    verifyUser: async () => ({ login: "owner" }),
    getPullRequest: async () => ({ number: pr.number, authorLogin, headRefOid: headSha, baseRefOid: "b".repeat(40), state: "OPEN" as const, isDraft, mergeable: "MERGEABLE" as const }),
    getPullRequestChecks: async () => { throw new Error("unexpected"); },
    run,
  };
}

test("self-authored reviews fail closed because issue comments cannot bind an exact head", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const body = "Canonical review body\n<!-- parang:self:APPROVED -->";
    const requests: string[][] = [];
    const api = gateway(async (args) => {
      requests.push([...args]);
      return { exitCode: 0, stdout: args.includes("GET") ? "[]" : "{}", stderr: "" };
    }, "OWNER");

    await expect(publishReview("APPROVED", {
      repositories, repositoryId: repository.id, gateway: api, isCurrent: async () => true, pr, baseSha, body, descriptionIdentity: publicationIdentity(), verifyMutationTarget: commentTarget,
    })).resolves.toMatchObject({ kind: "stale", code: "self_review_unpublishable" });

    expect(requests).toEqual([
      ["api", "repos/acme/widget/issues/7/comments", "--method", "GET", "--paginate", "--slurp"],
    ]);
  } finally {
    database.close();
  }
});

test("manual draft publication falls back to an issue comment", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const body = "Draft review verdict\n<!-- parang:draft:APPROVED -->";
    const requests: string[][] = [];
    const api = gateway(async (args) => { requests.push([...args]); return { exitCode: 0, stdout: args.includes("GET") ? "[]" : "{}", stderr: "" }; }, "another-user", true);
    await expect(publishReview("APPROVED", {
      repositories, repositoryId: repository.id, gateway: api, isCurrent: async () => true, pr, baseSha, body, allowDraft: true, descriptionIdentity: publicationIdentity(), verifyMutationTarget: commentTarget,
    })).resolves.toMatchObject({ kind: "published", publication: { publication: "pr_comment" } });
    expect(requests.some((args) => args.includes("repos/acme/widget/issues/7/comments") && args.includes("POST"))).toBeTrue();
    expect(requests.some((args) => args.includes("repos/acme/widget/pulls/7/reviews") && args.includes("GET"))).toBeTrue();
  } finally {
    database.close();
  }
});

test("an aborted publication releases its reservation rather than becoming ambiguous", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const api = gateway(async (args) => {
      if (args.includes("POST")) throw new DOMException("cancelled", "AbortError");
      return { exitCode: 0, stdout: "[]", stderr: "" };
    });

    await expect(publishReview("APPROVED", {
      repositories, repositoryId: repository.id, gateway: api, isCurrent: async () => true, pr, baseSha, body: "body\n<!-- parang:review:cancelled -->", descriptionIdentity: publicationIdentity(), verifyMutationTarget: formalTarget,
    })).resolves.toMatchObject({ kind: "stale", code: "request_not_active" });
    expect(database.sqlite.query<{ state: string }, []>("SELECT state FROM action_reservations ORDER BY reserved_at DESC LIMIT 1").get()).toEqual({ state: "RELEASED" });
  } finally { database.close(); }
});

test("self-authored review comments reconcile by their deterministic marker", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const body = "Canonical review body\n<!-- parang:self:dedupe -->";
    let posts = 0;
    const api = gateway(async (args) => {
      if (args.includes("GET")) return { exitCode: 0, stdout: JSON.stringify([[{ body, user: { login: "owner" } }]]), stderr: "" };
      posts += 1;
      return { exitCode: 0, stdout: "{}", stderr: "" };
    }, "owner");
    const identity = publicationIdentity();
    const reservation = repositories.reserveAction(repository.id, pr.number, headSha, "publish:APPROVED", { body }, undefined, undefined, undefined, identity);
    if (!reservation) throw new Error("reservation must be created");
    repositories.markActionAmbiguous(repository.id, pr.number, headSha, "publish:APPROVED", reservation.claimToken);

    await expect(publishReview("APPROVED", {
      repositories, repositoryId: repository.id, gateway: api, isCurrent: async () => true, pr, baseSha, body, commentOnSelfReview: true,
      descriptionIdentity: identity, verifyMutationTarget: commentTarget,
    })).resolves.toMatchObject({ kind: "reconciled", publication: { publication: "pr_comment" } });
    expect(posts).toBe(0);
  } finally {
    database.close();
  }
});

test("old-head ambiguous publication marker reconciles after the PR advances and closes", async () => {
  const newHead = "c".repeat(40);
  const body = "Review body\n<!-- parang:old-head-marker -->";
  let posts = 0;
  const api: GhGateway = {
    verifyUser: async () => ({ login: "owner" }),
    getPullRequest: async () => ({ number: pr.number, authorLogin: "another-user", headRefOid: newHead, baseRefOid: "b".repeat(40), state: "CLOSED", isDraft: true, mergeable: "MERGEABLE" }),
    getPullRequestChecks: async () => [],
    run: async (args) => {
      if (args.includes("POST")) posts += 1;
      return { exitCode: 0, stdout: args.includes("GET") ? JSON.stringify([{ body, user: { login: "owner" }, state: "APPROVED", commit_id: headSha }]) : "{}", stderr: "" };
    },
  };
  const found = await findPublishedVerdict(api, "APPROVED", pr, body, false, true);
  expect(found).toMatchObject({ publication: "formal_review", body });
  expect(posts).toBe(0);
});

test("mutation preflight rejects a closed stale pull request before posting", async () => {
  let posts = 0;
  const api: GhGateway = {
    verifyUser: async () => ({ login: "owner" }),
    getPullRequest: async () => ({ number: pr.number, authorLogin: "another-user", headRefOid: "c".repeat(40), baseRefOid: "b".repeat(40), state: "CLOSED", isDraft: false, mergeable: "MERGEABLE" }),
    getPullRequestChecks: async () => [],
    run: async (args) => {
      if (args.includes("POST")) posts += 1;
      return { exitCode: 0, stdout: "{}", stderr: "" };
    },
  };
  await expect(publishVerdict(api, "APPROVED", pr, "Review body\n<!-- parang:closed-stale -->", false, false, async () => { throw new Error("closed stale pull request"); })).rejects.toMatchObject({ phase: "preflight" });
  expect(posts).toBe(0);
});

test("non-self and disabled self-review fallback retain formal review publication", async () => {
  for (const [authorLogin, commentOnSelfReview] of [["another-user", true], ["owner", false]] as const) {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      repositories.upsertRepository(repository);
      const body = `Canonical review body\n<!-- parang:formal:${authorLogin} -->`;
      const requests: string[][] = [];
      const api = gateway(async (args) => {
        requests.push([...args]);
        return { exitCode: 0, stdout: args.includes("GET") ? "[]" : "{}", stderr: "" };
      }, authorLogin);
      await expect(publishReview("APPROVED", {
        repositories, repositoryId: repository.id, gateway: api, isCurrent: async () => true, pr, baseSha, body, commentOnSelfReview, descriptionIdentity: publicationIdentity(), verifyMutationTarget: formalTarget,
      })).resolves.toMatchObject({ kind: "published", publication: { publication: "formal_review", body } });
      expect(requests[0]?.[1]).toBe("repos/acme/widget/pulls/7/reviews");
      expect(requests[1]?.[1]).toBe("repos/acme/widget/pulls/7/reviews");
    } finally {
      database.close();
    }
  }
});

test("mutation target verification is the final awaited step before either publication POST", async () => {
  for (const [isDraft, allowDraft] of [[false, false], [true, true]] as const) {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      repositories.upsertRepository(repository);
      const events: string[] = [];
      const api = gateway(async (args) => {
        events.push(args.includes("POST") ? "post" : "read");
        return { exitCode: 0, stdout: args.includes("GET") ? "[]" : "{}", stderr: "" };
      }, "another-user", isDraft);
      api.preflightFormalReview = async () => { events.push("preflight"); };

      await expect(publishReview("APPROVED", {
        repositories, repositoryId: repository.id, gateway: api, isCurrent: async () => true, pr, baseSha,
        body: `Review body\n<!-- parang:boundary:${isDraft ? "comment" : "formal"} -->`, allowDraft, descriptionIdentity: publicationIdentity(),
        verifyMutationTarget: async () => { events.push("verify"); return isDraft ? "pr_comment" : "formal_review"; },
      })).resolves.toMatchObject({ kind: "published" });

      const post = events.indexOf("post");
      expect(post).toBeGreaterThan(0);
      expect(events[post - 1]).toBe("verify");
      expect(events).not.toContain("preflight");
    } finally {
      database.close();
    }
  }
});

test("stale mutation target verification releases its reservation without posting", async () => {
  for (const verifyMutationTarget of [
    async () => { throw new Error("mutation target is stale"); },
    async () => { throw new Error("mutation target verifier transport failed"); },
  ]) {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      repositories.upsertRepository(repository);
      let posts = 0;
      const api = gateway(async (args) => {
        if (args.includes("POST")) posts += 1;
        return { exitCode: 0, stdout: args.includes("GET") ? "[]" : "{}", stderr: "" };
      });

      await expect(publishReview("APPROVED", {
        repositories, repositoryId: repository.id, gateway: api, isCurrent: async () => true, pr, baseSha,
        body: "Review body\n<!-- parang:stale-boundary -->", descriptionIdentity: publicationIdentity(), verifyMutationTarget,
      })).resolves.toMatchObject({ kind: "stale", code: "head_changed" });
      expect(posts).toBe(0);
      expect(database.sqlite.query<{ state: string }, []>("SELECT state FROM action_reservations ORDER BY reserved_at DESC LIMIT 1").get()).toEqual({ state: "RELEASED" });
    } finally {
      database.close();
    }
  }
});

test("ambiguous publication remains reserved for marker reconciliation and is not republished", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const body = "Review body\n<!-- parang:verdict:APPROVED -->";
    let publishes = 0;
    const failed = gateway(async () => { publishes++; throw new Error("transport lost"); });
    const identity = publicationIdentity();
    const outcome = await publishReview("APPROVED", { repositories, repositoryId: repository.id, gateway: failed, isCurrent: async () => true, pr, baseSha, body, descriptionIdentity: identity, verifyMutationTarget: formalTarget });
    expect(outcome.kind).toBe("ambiguous");
    expect(repositories.listAmbiguousActionReservations()).toEqual([{ repositoryId: repository.id, pullRequestNumber: pr.number, headSha, actionKey: "publish:APPROVED", observedDescriptionDigest: identity.observedDescriptionDigest, projectionDigest: identity.projectionDigest, descriptionSnapshotKey: identity.snapshotKey }]);

    const reconciled = gateway(async () => ({ exitCode: 0, stdout: JSON.stringify([{ body, user: { login: "owner" }, state: "APPROVED", commit_id: headSha }]), stderr: "" }));
    const retry = await publishReview("APPROVED", { repositories, repositoryId: repository.id, gateway: reconciled, isCurrent: async () => true, pr, baseSha, body, descriptionIdentity: identity, verifyMutationTarget: formalTarget });
    expect(retry).toMatchObject({ kind: "reconciled" });
    expect(publishes).toBe(1);
    expect(repositories.listAmbiguousActionReservations()).toEqual([]);
  } finally {
    database.close();
  }
});

test("expired reserved publication is demoted before duplicate classification", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const body = "Review body\n<!-- parang:expired:APPROVED -->";
    const identity = publicationIdentity();
    const reservation = repositories.reserveAction(repository.id, pr.number, headSha, "publish:APPROVED", { body }, undefined, undefined, undefined, identity);
    if (!reservation) throw new Error("reservation must be created");
    database.sqlite.query("UPDATE action_reservations SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ?").run(repository.id, pr.number, headSha, "publish:APPROVED");
    let posts = 0;
    const api = gateway(async (args) => {
      if (args.includes("GET")) return { exitCode: 0, stdout: "[]", stderr: "" };
      posts += 1;
      return { exitCode: 0, stdout: "{}", stderr: "" };
    });
    await expect(publishReview("APPROVED", { repositories, repositoryId: repository.id, gateway: api, isCurrent: async () => true, pr, baseSha, body, descriptionIdentity: identity, verifyMutationTarget: formalTarget })).resolves.toMatchObject({ kind: "published" });
    expect(posts).toBe(1);
    expect(database.sqlite.query<{ state: string }, []>("SELECT state FROM action_reservations WHERE action_key = 'publish:APPROVED'").get()).toEqual({ state: "COMPLETED" });
  } finally { database.close(); }
});

test("ambiguous CI-failure publication reconciles under its distinct reservation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const body = "CI failed\n<!-- parang:ci-failure:test -->";
    const actionKey = "publish-ci:CHANGES_REQUESTED";
    const failed = gateway(async () => { throw new Error("transport lost"); });

    const identity = publicationIdentity();
    const outcome = await publishReview("CHANGES_REQUESTED", {
      repositories, repositoryId: repository.id, gateway: failed, isCurrent: async () => true, pr, baseSha, body, actionKey, descriptionIdentity: identity, verifyMutationTarget: formalTarget,
    });
    expect(outcome.kind).toBe("ambiguous");
    expect(repositories.listAmbiguousActionReservations()).toEqual([
      { repositoryId: repository.id, pullRequestNumber: pr.number, headSha, actionKey, observedDescriptionDigest: identity.observedDescriptionDigest, projectionDigest: identity.projectionDigest, descriptionSnapshotKey: identity.snapshotKey },
    ]);

    const reconciled = gateway(async () => ({ exitCode: 0, stdout: JSON.stringify([{ body, user: { login: "owner" }, state: "CHANGES_REQUESTED", commit_id: headSha }]), stderr: "" }));
    await expect(publishReview("CHANGES_REQUESTED", {
      repositories, repositoryId: repository.id, gateway: reconciled, isCurrent: async () => true, pr, baseSha, body, actionKey, descriptionIdentity: identity, verifyMutationTarget: formalTarget,
    })).resolves.toMatchObject({ kind: "reconciled" });
    expect(repositories.listAmbiguousActionReservations()).toEqual([]);
  } finally {
    database.close();
  }
});
test("marker reconciliation rejects spoofed author, state, and commit", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const body = "Review body\n<!-- parang:secure:test -->";
    const records = [
      { body, user: { login: "attacker" }, state: "CHANGES_REQUESTED", commit_id: headSha },
      { body, user: { login: "owner" }, state: "APPROVED", commit_id: headSha },
      { body, user: { login: "owner" }, state: "CHANGES_REQUESTED", commit_id: "b".repeat(40) },
    ];
    let posts = 0;
    const api = gateway(async (args) => {
      if (args.includes("GET")) return { exitCode: 0, stdout: JSON.stringify([records]), stderr: "" };
      posts += 1;
      return { exitCode: 0, stdout: "{}", stderr: "" };
    });

    await expect(publishReview("CHANGES_REQUESTED", {
      repositories, repositoryId: repository.id, gateway: api, isCurrent: async () => true, pr, baseSha, body, descriptionIdentity: publicationIdentity(), verifyMutationTarget: formalTarget,
    })).resolves.toMatchObject({ kind: "published" });
    expect(posts).toBe(1);
  } finally {
    database.close();
  }
});
test("marker reconciliation rejects a remote review containing more than one Parang marker", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const body = "Review body\n<!-- parang:secure:test -->";
    let posts = 0;
    const api = gateway(async (args) => {
      if (args.includes("GET")) return {
        exitCode: 0,
        stdout: JSON.stringify([{ body: `${body}\n<!-- parang:other -->`, user: { login: "owner" }, state: "APPROVED", commit_id: headSha }]),
        stderr: "",
      };
      posts += 1;
      return { exitCode: 0, stdout: "{}", stderr: "" };
    });
    await expect(publishReview("APPROVED", {
      repositories, repositoryId: repository.id, gateway: api, isCurrent: async () => true, pr, baseSha, body, descriptionIdentity: publicationIdentity(), verifyMutationTarget: formalTarget,
    })).resolves.toMatchObject({ kind: "published" });
    expect(posts).toBe(1);
  } finally {
    database.close();
  }
});
test("an active duplicate publication reservation is never treated as confirmation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const body = "Review body\n<!-- parang:verdict:APPROVED -->";
    const identity = publicationIdentity();
    expect(repositories.reserveAction(repository.id, pr.number, headSha, "publish:APPROVED", undefined, undefined, undefined, undefined, identity)).not.toBeNull();
    let mutations = 0;
    const outcome = await publishReview("APPROVED", {
      repositories, repositoryId: repository.id,
      gateway: gateway(async (args) => {
        if (args.includes("POST")) mutations++;
        return { exitCode: 0, stdout: "[]", stderr: "" };
      }),
      isCurrent: async () => true, pr, baseSha, body, descriptionIdentity: identity,
    });
    expect(outcome).toMatchObject({ kind: "duplicate", code: "publication_duplicate_active" });
    expect(mutations).toBe(0);
  } finally {
    database.close();
  }
});
test("unknown currentness evidence defers without declaring request removal", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const body = "Review body\n<!-- parang:unknown-currentness -->";
    const outcome = await publishReview("APPROVED", {
      repositories,
      repositoryId: repository.id,
      gateway: gateway(async () => ({ exitCode: 0, stdout: "[]", stderr: "" })),
      isCurrent: async () => { throw new Error("provider evidence read failed"); },
      pr,
      baseSha,
      body,
      descriptionIdentity: publicationIdentity(),
    });
    expect(outcome).toMatchObject({ kind: "deferred", code: "publication_prepost_transient" });
    expect(repositories.listAmbiguousActionReservations()).toEqual([]);
  } finally {
    database.close();
  }
});
test("a head change before the final formal-review preflight prevents the formal-review POST", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    let posts = 0;
    let currentHead = headSha;
    let observations = 0;
    const api: GhGateway = {
      verifyUser: async () => ({ login: "owner" }),
      getPullRequest: async () => ({
        number: pr.number, authorLogin: "another-user",
        headRefOid: currentHead,
        baseRefOid: "b".repeat(40),
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE",
      }),
      getPullRequestChecks: async () => [],
      run: async (args) => {
        if (args.includes("POST")) posts++;
        return { exitCode: 0, stdout: "[]", stderr: "" };
      },
    };
    const outcome = await publishReview("APPROVED", {
      repositories, repositoryId: repository.id, gateway: api, pr, baseSha,
      body: "Review body\n<!-- parang:race:test -->",
      descriptionIdentity: publicationIdentity(),
      isCurrent: async () => {
        if (++observations === 3) currentHead = "c".repeat(40);
        return true;
      },
      verifyMutationTarget: async () => {
        if (currentHead !== headSha) throw new Error("mutation target changed");
        return "formal_review";
      },
    });
    expect(outcome).toMatchObject({ kind: "stale", code: "head_changed" });
    expect(posts).toBe(0);
  } finally {
    database.close();
  }
});
test("base and description drift during pre-final marker work prevents publication", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const expectedBase = "b".repeat(40);
    const expectedBody = "Review body\n<!-- parang:base-description-race -->";
    let currentBase = expectedBase;
    let currentBody = expectedBody;
    let posts = 0;
    const api: GhGateway = {
      verifyUser: async () => ({ login: "owner" }),
      getPullRequest: async () => ({
        number: pr.number,
        authorLogin: "another-user",
        headRefOid: headSha,
        baseRefOid: currentBase,
        title: "Review title",
        body: currentBody,
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE",
      }),
      getPullRequestChecks: async () => [],
      run: async (args) => {
        if (args.includes("POST")) posts += 1;
        if (args.includes("GET")) {
          // Marker reconciliation is read-only, but it is still pre-final
          // work.  Drift here must be rejected by the final tuple verifier.
          currentBase = "c".repeat(40);
          currentBody = "Drifted body\n<!-- parang:base-description-race -->";
          return { exitCode: 0, stdout: "[]", stderr: "" };
        }
        return { exitCode: 0, stdout: "{}", stderr: "" };
      },
    };
    const outcome = await publishReview("APPROVED", {
      repositories,
      repositoryId: repository.id,
      gateway: api,
      isCurrent: async () => true,
      pr,
      baseSha: expectedBase,
      body: expectedBody,
      descriptionIdentity: publicationIdentity(pr, expectedBase),
      verifyMutationTarget: async () => {
        const before = await api.getPullRequest(pr);
        await api.getPullRequestChecks(pr, headSha);
        const after = await api.getPullRequest(pr);
        if (before.baseRefOid !== expectedBase || before.body !== expectedBody || after.baseRefOid !== expectedBase || after.body !== expectedBody) throw new Error("mutation target changed: base/description drift");
        return "formal_review";
      },
    });
    expect(outcome).toMatchObject({ kind: "stale", code: "head_changed" });
    expect(posts).toBe(0);
  } finally {
    database.close();
  }
});
test("self-review issue comments never cross the exact-head publication boundary", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const currentHead = headSha;
    let pullReads = 0;
    let posts = 0;
    const api: GhGateway = {
      verifyUser: async () => ({ login: "owner" }),
      getPullRequest: async () => ({
        number: pr.number, authorLogin: "owner", headRefOid: ++pullReads >= 2 ? "c".repeat(40) : currentHead, baseRefOid: "b".repeat(40), state: "OPEN", isDraft: false, mergeable: "MERGEABLE",
      }),
      getPullRequestChecks: async () => [],
      run: async (args) => {
        if (args.includes("POST")) posts += 1;
        return { exitCode: 0, stdout: "[]", stderr: "" };
      },
    };
    const outcome = await publishReview("APPROVED", {
      repositories, repositoryId: repository.id, gateway: api, pr, baseSha,
      body: "Canonical review body\n<!-- parang:comment-race:test -->",
      descriptionIdentity: publicationIdentity(),
      commentOnSelfReview: true,
      isCurrent: async () => true,
      verifyMutationTarget: async () => { throw new Error("mutation target changed"); },
    });
    expect(outcome).toMatchObject({ kind: "stale" });
    expect(posts).toBe(0);
  } finally {
    database.close();
  }
});
test("CI failure and later code-review request changes use distinct durable publications", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const posted: string[] = [];
    const api = gateway(async (args) => {
      if (args.includes("GET")) return { exitCode: 0, stdout: "[[]]", stderr: "" };
      const body = args.find((value) => value.startsWith("body="));
      if (body) posted.push(body);
      return { exitCode: 0, stdout: "{}", stderr: "" };
    });

    const ci = await publishReview("CHANGES_REQUESTED", {
      repositories, repositoryId: repository.id, gateway: api, isCurrent: async () => true, pr, baseSha,
      body: "CI failed\n<!-- parang:ci-failure:test -->",
      actionKey: "publish-ci:CHANGES_REQUESTED",
      descriptionIdentity: publicationIdentity(),
      verifyMutationTarget: formalTarget,
    });
    const code = await publishReview("CHANGES_REQUESTED", {
      repositories, repositoryId: repository.id, gateway: api, isCurrent: async () => true, pr, baseSha,
      body: "Code review failed\n<!-- parang:code-review:test -->",
      descriptionIdentity: publicationIdentity(),
      verifyMutationTarget: formalTarget,
    });

    expect(ci.kind).toBe("published");
    expect(code.kind).toBe("published");
    expect(posted).toHaveLength(2);
  } finally {
    database.close();
  }
});
test("completed CI publication reservations re-arm after CI recovery", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const actionKey = "publish-ci:CHANGES_REQUESTED";
    const completed = repositories.reserveAction(repository.id, pr.number, headSha, actionKey);
    if (!completed) throw new Error("reservation must be created");
    repositories.completeActionReservation(repository.id, pr.number, headSha, actionKey, completed.claimToken);

    expect(repositories.rearmActionReservation(repository.id, pr.number, headSha, actionKey)).toBeTrue();
    expect(repositories.rearmActionReservation(repository.id, pr.number, headSha, actionKey)).toBeTrue();
    expect(repositories.reserveAction(repository.id, pr.number, headSha, actionKey)).not.toBeNull();

    const reservedKey = "publish-ci:reserved";
    expect(repositories.reserveAction(repository.id, pr.number, headSha, reservedKey)).not.toBeNull();
    expect(repositories.rearmActionReservation(repository.id, pr.number, headSha, reservedKey)).toBeFalse();
    const ambiguousKey = "publish-ci:ambiguous";
    const ambiguous = repositories.reserveAction(repository.id, pr.number, headSha, ambiguousKey);
    if (!ambiguous) throw new Error("reservation must be created");
    repositories.markActionAmbiguous(repository.id, pr.number, headSha, ambiguousKey, ambiguous.claimToken);
    expect(repositories.rearmActionReservation(repository.id, pr.number, headSha, ambiguousKey)).toBeFalse();
    expect(repositories.rearmActionReservation(repository.id, pr.number, headSha, "publish-ci:missing")).toBeFalse();
  } finally {
    database.close();
  }
});
