import { expect, test } from "bun:test";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { publishReview } from "../src/workers/publication.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { dismissRequestChanges } from "../src/github-user/publisher.js";

const headSha = "a".repeat(40);
const repository = { id: "repo-1", provider: "github" as const, externalId: "123", owner: "acme", name: "widget", defaultBranch: "main" };
const pr = { owner: "acme", repo: "widget", number: 7, headSha };

function gateway(run: GhGateway["run"]): GhGateway {
  return { verifyUser: async () => ({ login: "owner" }), getPullRequest: async () => { throw new Error("unexpected"); }, getPullRequestChecks: async () => { throw new Error("unexpected"); }, run };
}

test("ambiguous publication remains reserved for marker reconciliation and is not republished", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const body = "Review body\n<!-- parang:verdict:MERGE_READY -->";
    let publishes = 0;
    const failed = gateway(async () => { publishes++; throw new Error("transport lost"); });
    const outcome = await publishReview("MERGE_READY", { repositories, repositoryId: repository.id, gateway: failed, isCurrent: async () => true, pr, body });
    expect(outcome.kind).toBe("ambiguous");
    expect(repositories.listAmbiguousActionReservations()).toEqual([{ repositoryId: repository.id, pullRequestNumber: pr.number, headSha, actionKey: "publish:MERGE_READY" }]);

    const reconciled = gateway(async () => ({ exitCode: 0, stdout: JSON.stringify([{ body, user: { login: "owner" } }]), stderr: "" }));
    const retry = await publishReview("MERGE_READY", { repositories, repositoryId: repository.id, gateway: reconciled, isCurrent: async () => true, pr, body });
    expect(retry).toMatchObject({ kind: "reconciled" });
    expect(publishes).toBe(1);
    expect(repositories.listAmbiguousActionReservations()).toEqual([]);
  } finally {
    database.close();
  }
});
test("ambiguous CI-failure publication reconciles under its distinct reservation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const body = "CI failed\n<!-- parang:ci-failure:test -->";
    const actionKey = "publish-ci:REQUEST_CHANGES";
    const failed = gateway(async () => { throw new Error("transport lost"); });

    const outcome = await publishReview("REQUEST_CHANGES", {
      repositories, repositoryId: repository.id, gateway: failed, isCurrent: async () => true, pr, body, actionKey,
    });
    expect(outcome.kind).toBe("ambiguous");
    expect(repositories.listAmbiguousActionReservations()).toEqual([
      { repositoryId: repository.id, pullRequestNumber: pr.number, headSha, actionKey },
    ]);

    const reconciled = gateway(async () => ({ exitCode: 0, stdout: JSON.stringify([{ body, user: { login: "owner" }, state: "CHANGES_REQUESTED", commit_id: headSha }]), stderr: "" }));
    await expect(publishReview("REQUEST_CHANGES", {
      repositories, repositoryId: repository.id, gateway: reconciled, isCurrent: async () => true, pr, body, actionKey,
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

    await expect(publishReview("REQUEST_CHANGES", {
      repositories, repositoryId: repository.id, gateway: api, isCurrent: async () => true, pr, body,
    })).resolves.toMatchObject({ kind: "published" });
    expect(posts).toBe(1);
  } finally {
    database.close();
  }
});
test("recovered CI dismisses only the authenticated exact-head request-changes review", async () => {
  const body = "CI failed\n<!-- parang:ci-failure:dismiss -->";
  const requests: string[][] = [];
  const api = gateway(async (args) => {
    requests.push([...args]);
    if (args.includes("GET")) {
      return {
        exitCode: 0,
        stdout: JSON.stringify([[{ id: 42, body, user: { login: "owner" }, state: "CHANGES_REQUESTED", commit_id: headSha }]]),
        stderr: "",
      };
    }
    return { exitCode: 0, stdout: "{}", stderr: "" };
  });

  await expect(dismissRequestChanges(api, pr, body)).resolves.toBe("dismissed");
  expect(requests.some((args) => args.includes("repos/acme/widget/pulls/7/reviews/42/dismissals") && args.includes("PUT"))).toBeTrue();
});
test("CI dismissal reports already-dismissed and rejects unauthenticated or wrong-head markers", async () => {
  const body = "CI failed\n<!-- parang:ci-failure:dismiss-outcomes -->";
  const outcome = async (records: unknown): Promise<string> => dismissRequestChanges(gateway(async (args) => {
    if (args.includes("GET")) return { exitCode: 0, stdout: JSON.stringify(records), stderr: "" };
    throw new Error("a non-active review must not be dismissed");
  }), pr, body);

  await expect(outcome([{ id: 42, body, user: { login: "owner" }, state: "DISMISSED", commit_id: headSha }])).resolves.toBe("already_dismissed");
  await expect(outcome([
    { id: 43, body, user: { login: "attacker" }, state: "CHANGES_REQUESTED", commit_id: headSha },
    { id: 44, body, user: { login: "owner" }, state: "CHANGES_REQUESTED", commit_id: "b".repeat(40) },
    { id: 45, body, user: { login: "owner" }, state: "APPROVED", commit_id: headSha },
  ])).resolves.toBe("not_found");
});
test("an active duplicate publication reservation is never treated as confirmation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const body = "Review body\n<!-- parang:verdict:MERGE_READY -->";
    expect(repositories.reserveAction(repository.id, pr.number, headSha, "publish:MERGE_READY")).not.toBeNull();
    let mutations = 0;
    const outcome = await publishReview("MERGE_READY", {
      repositories, repositoryId: repository.id,
      gateway: gateway(async (args) => {
        if (args[0] === "pr") mutations++;
        return { exitCode: 0, stdout: "[]", stderr: "" };
      }),
      isCurrent: async () => true, pr, body,
    });
    expect(outcome).toEqual({ kind: "duplicate" });
    expect(mutations).toBe(0);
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

    const ci = await publishReview("REQUEST_CHANGES", {
      repositories, repositoryId: repository.id, gateway: api, isCurrent: async () => true, pr,
      body: "CI failed\n<!-- parang:ci-failure:test -->",
      actionKey: "publish-ci:REQUEST_CHANGES",
    });
    const code = await publishReview("REQUEST_CHANGES", {
      repositories, repositoryId: repository.id, gateway: api, isCurrent: async () => true, pr,
      body: "Code review failed\n<!-- parang:code-review:test -->",
    });

    expect(ci.kind).toBe("published");
    expect(code.kind).toBe("published");
    expect(posted).toHaveLength(2);
  } finally {
    database.close();
  }
});
test("completed CI publication reservations re-arm once dismissal is durable", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const actionKey = "publish-ci:REQUEST_CHANGES";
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
