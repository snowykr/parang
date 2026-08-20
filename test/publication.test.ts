import { expect, test } from "bun:test";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { publishReview } from "../src/workers/publication.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";

const headSha = "a".repeat(40);
const repository = { id: "repo-1", provider: "github" as const, externalId: "123", owner: "acme", name: "widget", defaultBranch: "main" };
const pr = { owner: "acme", repo: "widget", number: 7, headSha };

function gateway(run: GhGateway["run"]): GhGateway {
  return {
    verifyUser: async () => ({ login: "owner" }),
    getPullRequest: async () => ({ number: pr.number, headRefOid: headSha, baseRefOid: "b".repeat(40), state: "OPEN" as const, isDraft: false, mergeable: "MERGEABLE" as const }),
    getPullRequestChecks: async () => { throw new Error("unexpected"); },
    run,
  };
}

test("ambiguous publication remains reserved for marker reconciliation and is not republished", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const body = "Review body\n<!-- parang:verdict:APPROVED -->";
    let publishes = 0;
    const failed = gateway(async () => { publishes++; throw new Error("transport lost"); });
    const outcome = await publishReview("APPROVED", { repositories, repositoryId: repository.id, gateway: failed, isCurrent: async () => true, pr, body });
    expect(outcome.kind).toBe("ambiguous");
    expect(repositories.listAmbiguousActionReservations()).toEqual([{ repositoryId: repository.id, pullRequestNumber: pr.number, headSha, actionKey: "publish:APPROVED" }]);

    const reconciled = gateway(async () => ({ exitCode: 0, stdout: JSON.stringify([{ body, user: { login: "owner" }, state: "APPROVED", commit_id: headSha }]), stderr: "" }));
    const retry = await publishReview("APPROVED", { repositories, repositoryId: repository.id, gateway: reconciled, isCurrent: async () => true, pr, body });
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
    const actionKey = "publish-ci:CHANGES_REQUESTED";
    const failed = gateway(async () => { throw new Error("transport lost"); });

    const outcome = await publishReview("CHANGES_REQUESTED", {
      repositories, repositoryId: repository.id, gateway: failed, isCurrent: async () => true, pr, body, actionKey,
    });
    expect(outcome.kind).toBe("ambiguous");
    expect(repositories.listAmbiguousActionReservations()).toEqual([
      { repositoryId: repository.id, pullRequestNumber: pr.number, headSha, actionKey },
    ]);

    const reconciled = gateway(async () => ({ exitCode: 0, stdout: JSON.stringify([{ body, user: { login: "owner" }, state: "CHANGES_REQUESTED", commit_id: headSha }]), stderr: "" }));
    await expect(publishReview("CHANGES_REQUESTED", {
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

    await expect(publishReview("CHANGES_REQUESTED", {
      repositories, repositoryId: repository.id, gateway: api, isCurrent: async () => true, pr, body,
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
      repositories, repositoryId: repository.id, gateway: api, isCurrent: async () => true, pr, body,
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
    expect(repositories.reserveAction(repository.id, pr.number, headSha, "publish:APPROVED")).not.toBeNull();
    let mutations = 0;
    const outcome = await publishReview("APPROVED", {
      repositories, repositoryId: repository.id,
      gateway: gateway(async (args) => {
        if (args.includes("POST")) mutations++;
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
test("a head change after the final currentness observation prevents the formal-review POST", async () => {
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
        number: pr.number,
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
      repositories, repositoryId: repository.id, gateway: api, pr,
      body: "Review body\n<!-- parang:race:test -->",
      isCurrent: async () => {
        if (++observations === 3) currentHead = "c".repeat(40);
        return true;
      },
    });
    expect(outcome.kind).toBe("ambiguous");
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
      repositories, repositoryId: repository.id, gateway: api, isCurrent: async () => true, pr,
      body: "CI failed\n<!-- parang:ci-failure:test -->",
      actionKey: "publish-ci:CHANGES_REQUESTED",
    });
    const code = await publishReview("CHANGES_REQUESTED", {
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
