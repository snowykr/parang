import { expect, test } from "bun:test";
import { dispatchDaemonWebhook, startDaemonLifecycle } from "../src/cli/daemon/lifecycle.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";

const repository = {
  id: "repo",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  useWebhook: true,
  githubHost: "github.com",
};
const headSha = "a".repeat(40);

test("pause holds discovery and webhook work without holding publication reconciliation", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.createRepository(repository);
  let release!: () => void;
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let discoveries = 0;
  let refreshes = 0;
  let publications = 0;
  const runtime = {
    reconciliationIntervalMs: 600_000,
    githubLogin: "reviewer",
    refreshCi: async () => {
      refreshes++;
      return undefined;
    },
    reconcilePublications: async () => {
      publications++;
    },
    discoverOpenPullRequests: async () => {
      discoveries++;
      if (discoveries === 1) {
        started();
        await wait;
      }
      return [
        {
          repositoryId: "repo",
          pullRequestNumber: 7,
          headSha,
          status: "PENDING" as const,
          requestAuthority: "assignment" as const,
        },
      ];
    },
  };
  const stop = startDaemonLifecycle(repositories, runtime);
  try {
    await entered;
    expect(repositories.setRepositoryManaged("repo", false, 0).kind).toBe("updated");
    release();
    await stop.startupReady;
    expect(repositories.listOpenReviewRequests("repo")).toEqual([]);
    expect(refreshes).toBe(0);
    await dispatchDaemonWebhook(repositories, runtime, {
      deliveryId: "paused-delivery",
      event: "pull_request",
      payload: {
        action: "review_requested",
        repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
        requested_reviewer: { login: "reviewer" },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    });
    expect(
      database.sqlite
        .query<{ state: string }, []>("SELECT state FROM webhook_deliveries WHERE delivery_id = 'paused-delivery'")
        .get()?.state,
    ).toBe("PROCESSED");
    await stop.refresh();
    expect(discoveries).toBe(1);
    expect(publications).toBe(2);
    expect(repositories.setRepositoryManaged("repo", true, 1).kind).toBe("updated");
    await stop.refresh();
    expect(discoveries).toBe(2);
    expect(repositories.listOpenReviewRequests("repo")).toHaveLength(1);
  } finally {
    await stop();
    database.close();
  }
});

test("a webhook read crossing pause and resume is acknowledged without applying stale work", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.createRepository(repository);
  let started!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  let refreshes = 0;
  try {
    const work = dispatchDaemonWebhook(
      repositories,
      {
        githubLogin: "reviewer",
        refreshCi: async () => {
          refreshes++;
          return undefined;
        },
        automaticReviewEligibility: async () => {
          started();
          await wait;
          return { requested: true, requestEpoch: "2026-01-01T00:00:00Z", requestAuthority: "assignment" as const };
        },
      },
      {
        deliveryId: "crossing",
        event: "pull_request",
        payload: {
          action: "review_requested",
          repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
          requested_reviewer: { login: "reviewer" },
          pull_request: { number: 7, head: { sha: headSha } },
        },
      },
    );
    await entered;
    expect(repositories.setRepositoryManaged("repo", false, 0).kind).toBe("updated");
    expect(repositories.setRepositoryManaged("repo", true, 1).kind).toBe("updated");
    release();
    await work;
    expect(refreshes).toBe(0);
    expect(repositories.listOpenReviewRequests("repo")).toEqual([]);
    expect(
      database.sqlite
        .query<{ state: string }, []>("SELECT state FROM webhook_deliveries WHERE delivery_id = 'crossing'")
        .get()?.state,
    ).toBe("PROCESSED");
  } finally {
    database.close();
  }
});
