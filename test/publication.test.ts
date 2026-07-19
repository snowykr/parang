import { expect, test } from "bun:test";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { publishReview } from "../src/workers/publication.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";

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

    const reconciled = gateway(async () => ({ exitCode: 0, stdout: JSON.stringify([{ body }]), stderr: "" }));
    const retry = await publishReview("MERGE_READY", { repositories, repositoryId: repository.id, gateway: reconciled, isCurrent: async () => true, pr, body });
    expect(retry).toMatchObject({ kind: "reconciled" });
    expect(publishes).toBe(1);
    expect(repositories.listAmbiguousActionReservations()).toEqual([]);
  } finally {
    database.close();
  }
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
