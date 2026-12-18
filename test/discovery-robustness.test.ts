// Request discovery, CI refresh and webhooks across several repositories, through the real control runtime,
// the daemon lifecycle, the dashboard handler and the CLI. The GitHub gateway is the only fake.
import { expect, setSystemTime, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemonLifecycle } from "../src/cli/daemon/lifecycle.js";
import {
  createDashboardControls,
  createProductionPassedReviewDispatcher,
  createReviewIngress,
  startDaemonReviewPaths,
} from "../src/cli/daemon/run.js";
import { runCli } from "../src/cli/main.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { createProductionRepositoryCliApi, policyRepository } from "../src/cli/repository-api.js";
import { createControlService } from "../src/control/service.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { GhApiError, isGhNotFound } from "../src/github-user/gh-gateway-repository.js";
import {
  attachCoherentPullRequestDiagnostic,
  CoherentPullRequestObservationError,
  createDescriptionObservationV1,
} from "../src/github-user/pr-intent.js";
import { createDashboardHandler } from "../src/http/dashboard.js";
import { manualGitHubReviewIntent } from "../src/ingress/github.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createProductionControlRuntime, makeAutoSelfReviewEpoch } from "../src/runtime/production.js";
import { createControlReviewReader } from "../src/storage/control-reviews.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { processCiObservation } from "../src/workers/ci-gate.js";
import { type CiRollupChecks, ciProof, ciRollupChecks } from "./fixtures/ci-rollup.js";
import { markLocalReady } from "./fixtures/compute-environment.js";
import { deferClaimedReview } from "./fixtures/repositories.js";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const T = 30_000;

interface Check {
  name: string;
  state: string;
  bucket: string;
  link: null;
  workflow: null;
  running: boolean;
}
const PASSED = ciRollupChecks<Check>("SUCCESS", [
  { name: "CI", state: "success", bucket: "pass", link: null, workflow: null, running: false },
]);
const RUNNING = ciRollupChecks<Check>("PENDING", [
  { name: "CI", state: "IN_PROGRESS", bucket: "pending", link: null, workflow: null, running: true },
]);
const FAILED = ciRollupChecks<Check>("FAILURE", [
  { name: "CI", state: "failure", bucket: "fail", link: null, workflow: null, running: false },
]);
const FAILED_BUILD = ciRollupChecks<Check>("FAILURE", [
  { name: "broken build", state: "failure", bucket: "fail", link: null, workflow: null, running: false },
]);

const repositoryRow = (id: string, name: string, useWebhook = false) => ({
  id,
  provider: "github" as const,
  externalId: `acme/${name}`,
  owner: "acme",
  name,
  defaultBranch: "main",
  enabled: true,
  githubHost: "github.com",
  policyDigest: gjcReviewPolicyDigest(),
  requirePassedCi: true,
  useWebhook,
});

/** What GitHub says about pull request 7 of one repository; `fail` makes every read of the repository throw. */
interface Live {
  requested: boolean;
  authorLogin?: string;
  listedAuthorLogin?: string;
  listedBaseSha?: string;
  baseSha?: string;
  headSha?: string;
  draft?: boolean;
  pullRequestState?: string;
  body?: string;
  checks: CiRollupChecks<Check>;
  ciApprovalWaiting?: boolean;
  mergeable?: "CONFLICTING" | "MERGEABLE";
  fail?: Error | undefined;
  /** Makes only CI reads of the repository throw. */
  ciFail?: Error | undefined;
  /** Rejects the coherent observation without changing the open PR listing. */
  coherentFail?: Error | undefined;
}

async function makeWorld(
  names: readonly string[],
  options: { useWebhook?: boolean; reviewConfigId?: string; databasePath?: string } = {},
) {
  const database = new ParangDatabase(options.databasePath ?? ":memory:");
  const repositories = new Repositories(database);
  const live = new Map<string, Live>(names.map((name) => [name, { requested: true, checks: PASSED }]));
  const listed: string[] = [];
  const state = (repo: string): Live => {
    const current = live.get(repo)!;
    if (current.fail !== undefined) throw current.fail;
    return current;
  };
  const pullRequest = (repo: string) => ({
    number: 7,
    headRefOid: state(repo).headSha ?? HEAD,
    baseRefOid: state(repo).baseSha ?? BASE,
    baseRefName: "main",
    title: "Fixture",
    body: state(repo).body ?? "Fixture body",
    authorLogin: state(repo).authorLogin ?? "contributor",
    requestedReviewers: state(repo).requested ? ["reviewer"] : [],
    state: state(repo).pullRequestState ?? "OPEN",
    isDraft: state(repo).draft ?? false,
    mergeable: state(repo).mergeable ?? ("MERGEABLE" as const),
  });
  const gateway = {
    verifyUser: async () => ({ login: "reviewer", id: "101" }),
    getPullRequest: async ({ repo }: { repo: string }) => pullRequest(repo),
    getCoherentPullRequestObservation: async ({ repo }: { repo: string }) => {
      if (state(repo).coherentFail !== undefined) throw state(repo).coherentFail;
      return {
        pullRequest: pullRequest(repo),
        checks: (() => {
          if (state(repo).ciFail !== undefined) throw state(repo).ciFail;
          return state(repo).checks;
        })(),
        description: createDescriptionObservationV1({ title: "Fixture", body: state(repo).body ?? "Fixture body" }),
        ...(state(repo).ciApprovalWaiting ? { ciApprovalWaiting: true as const } : {}),
        mergeabilityObservedAt: new Date().toISOString(),
      };
    },
    listOpenPullRequests: async ({ repo }: { repo: string }) => {
      listed.push(repo);
      return [
        {
          number: 7,
          headSha: state(repo).headSha ?? HEAD,
          baseSha: state(repo).listedBaseSha ?? BASE,
          authorLogin: state(repo).listedAuthorLogin ?? state(repo).authorLogin ?? "contributor",
          requestedReviewers: state(repo).requested ? ["reviewer"] : [],
        },
      ];
    },
    getPullRequestReviewRequests: async ({ repo }: { repo: string }) =>
      state(repo).requested ? [{ login: "reviewer", requestedAt: "2026-09-03T00:00:00.000Z" }] : [],
    getPullRequestReviews: async ({ repo }: { repo: string }) => {
      state(repo);
      return [];
    },
    getPullRequestCommitShas: async () => [HEAD],
    run: async () => ({ exitCode: 0, stdout: JSON.stringify([[]]), stderr: "" }),
  } as unknown as GhGateway;
  const rows = names.map((name, index) => {
    const row = repositoryRow(`repo-${index}`, name, options.useWebhook);
    return { ...row, reviewConfigId: options.reviewConfigId ?? policyReviewConfigId(row, "github.com") };
  });
  for (const row of rows) repositories.upsertRepository(row);
  const config = { providers: { github: {} }, repositories: rows };
  const control = await createProductionControlRuntime({
    config,
    repositories,
    environment: { PARANG_GITHUB_USER_TOKEN: "github-token" },
    seams: { gateway },
  });
  const api = createProductionRepositoryCliApi({ config, repositories, gateway, webhookUrl: "", webhookSecret: "" });
  const controls = createDashboardControls(
    repositories,
    api,
    createReviewIngress(repositories, control, gjcReviewPolicyDigest()),
  );
  const handler = createDashboardHandler({ controls });
  const service = createControlService(controls, api, createControlReviewReader(database));
  const diagnostics: string[] = [];
  const diagnosticEvents: Record<string, unknown>[] = [];
  const recordDiagnostic = (diagnostic: { error: unknown }): void => {
    diagnostics.push(String(diagnostic.error));
    diagnosticEvents.push(diagnostic as unknown as Record<string, unknown>);
  };
  return {
    database,
    repositories,
    control,
    gateway,
    live,
    listed,
    diagnostics,
    diagnosticEvents,
    jobs: () =>
      database.sqlite
        .query<{ repository_id: string; state: string }, []>(
          "SELECT repository_id, state FROM review_jobs ORDER BY rowid",
        )
        .all(),
    /** One startup pass of the control-plane lifecycle, as the daemon runs it. */
    controlPass: async () => {
      const stop = startDaemonLifecycle(
        repositories,
        {
          ...control,
          diagnose: recordDiagnostic,
          reconciliationIntervalMs: 600_000,
        },
        createProductionPassedReviewDispatcher(repositories, gjcReviewPolicyDigest()),
      );
      await stop.startupReady;
      await stop();
    },
    /** The control-plane lifecycle and the webhook dispatch, started as runDaemon starts them. */
    startDaemon: () => {
      const runtime = {
        ...control,
        diagnose: recordDiagnostic,
        reconciliationIntervalMs: 600_000,
        webhookDebounceMs: 1,
      };
      return startDaemonReviewPaths(
        repositories,
        runtime,
        createReviewIngress(repositories, runtime, gjcReviewPolicyDigest()),
        gjcReviewPolicyDigest(),
      );
    },
    http: async (path: string) => {
      const response = await handler(new Request(`http://localhost${path}`));
      return (await response.json()) as unknown;
    },
    cli: async (argv: readonly string[]) => {
      const stdout: string[] = [];
      const exit = await runCli([...argv, "--json"], {
        control: service,
        io: { writeStdout: (value) => stdout.push(value), writeStderr: () => {} },
      });
      return { exit, out: JSON.parse(stdout.join("")) as unknown };
    },
    close: () => database.close(),
  };
}

test.each(["normal", "paused", "aba"] as const)("manual production resolver fences first read (%s)", async (mode) => {
  const w = await makeWorld(["widget"]);
  try {
    const original = w.gateway.getPullRequest.bind(w.gateway);
    const coherent = spyOn(w.gateway, "getCoherentPullRequestObservation");
    spyOn(w.gateway, "getPullRequest").mockImplementation(async (pr) => {
      const result = await original(pr);
      if (mode !== "normal") {
        w.repositories.setRepositoryManaged("repo-0", false, 0);
        if (mode === "aba") w.repositories.setRepositoryManaged("repo-0", true, 1);
      }
      return result;
    });
    const repo = policyRepository(w.repositories.getRepository("repo-0")!);
    if (mode === "normal") {
      expect(await w.control.resolvePullRequest!(repo, 7)).toMatchObject({ headSha: HEAD });
      expect(coherent).toHaveBeenCalledTimes(1);
      expect(w.database.sqlite.query("SELECT COUNT(*) AS count FROM pull_request_metadata").get()).toEqual({
        count: 1,
      });
    } else {
      await expect(w.control.resolvePullRequest!(repo, 7)).rejects.toThrow("paused");
      expect(coherent).not.toHaveBeenCalled();
      expect(w.database.sqlite.query("SELECT COUNT(*) AS count FROM pull_request_metadata").get()).toEqual({
        count: 0,
      });
    }
  } finally {
    w.close();
  }
});

test.each([
  "ordinary",
  "pause-resume",
] as const)("waiting display authenticated read respects management revision (%s)", async (mode) => {
  const w = await makeWorld(["widget"]);
  try {
    w.live.get("widget")!.checks = RUNNING;
    await w.controlPass();
    const authority = w.repositories.captureWaitingMergeabilityAuthority("repo-0", 7, HEAD);
    expect(authority).toBeDefined();
    const generation = w.repositories.captureDashboardHeadRead("repo-0", 7);
    expect(w.repositories.commitDashboardHeadRead("repo-0", 7, generation, HEAD)).toBeTrue();
    const heads = () => w.database.sqlite.query("SELECT * FROM dashboard_current_heads").all();
    const display = () => w.database.sqlite.query("SELECT * FROM pull_request_mergeability_display_v1").all();
    const oldHead = heads();
    expect(oldHead).toHaveLength(1);
    const newHead = "c".repeat(40);
    w.live.get("widget")!.headSha = newHead;
    const original = w.gateway.getPullRequest.bind(w.gateway);
    let afterRejection: ReturnType<typeof heads> = [];
    let displayAfterRejection: ReturnType<typeof display> = [];
    const read = spyOn(w.gateway, "getPullRequest").mockImplementation(async (input) => {
      const pr = await original(input);
      if (mode === "pause-resume") {
        w.repositories.setRepositoryManaged("repo-0", false, 0);
        w.repositories.setRepositoryManaged("repo-0", true, 1);
        afterRejection = heads();
        displayAfterRejection = display();
      }
      return pr;
    });
    const repository = policyRepository(w.repositories.getRepository("repo-0")!);
    await w.control.refreshWaitingMergeability!(repository, authority!);
    expect(read).toHaveBeenCalledTimes(1);
    if (mode === "pause-resume") {
      expect(heads()).toEqual(afterRejection);
      expect(display()).toEqual(displayAfterRejection);
      expect((heads()[0] as { head_sha: string }).head_sha).toBe(HEAD);
    } else {
      expect((heads()[0] as { head_sha: string }).head_sha).toBe(newHead);
      expect(heads()).not.toEqual(oldHead);
    }
  } finally {
    w.close();
  }
});

test("required discovery continues without optional head capture when the sidecar is unavailable", async () => {
  const w = await makeWorld(["widget"]);
  try {
    const repository = policyRepository(w.repositories.getRepository("repo-0")!);
    spyOn(w.repositories, "writeDashboardHeadFence").mockReturnValue(undefined);
    const capture = spyOn(w.repositories, "captureDashboardHeadRead");
    const get = spyOn(w.gateway, "getPullRequest");
    const observations = await w.control.discoverOpenPullRequests!(repository);
    expect(get).toHaveBeenCalledTimes(1);
    expect(capture).not.toHaveBeenCalled();
    expect(observations).toHaveLength(1);
  } finally {
    w.close();
  }
});

test("display-only read is not admitted when its head capture is locked", async () => {
  const directory = mkdtempSync(join(tmpdir(), "parang-display-lock-"));
  const path = join(directory, "parang.sqlite");
  const writer = await makeWorld(["widget"], { databasePath: path });
  const reader = await makeWorld(["widget"], { databasePath: path });
  try {
    reader.database.sqlite.exec("PRAGMA busy_timeout = 0");
    writer.repositories.upsertReviewRequest({
      repositoryId: "repo-0",
      pullRequestNumber: 7,
      headSha: HEAD,
      source: "poll",
      requestAuthority: "assignment",
    });
    const authority = reader.repositories.captureWaitingMergeabilityAuthority("repo-0", 7, HEAD)!;
    const repository = policyRepository(reader.repositories.getRepository("repo-0")!);
    const get = spyOn(reader.gateway, "getPullRequest");
    writer.database.sqlite.exec("BEGIN IMMEDIATE");
    try {
      await reader.control.refreshWaitingMergeability!(repository, authority);
      expect(get).not.toHaveBeenCalled();
    } finally {
      writer.database.sqlite.exec("ROLLBACK");
    }
  } finally {
    writer.close();
    reader.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each([
  "writer",
  "inconclusive read",
  "uncommitted successor",
  "uncommitted successor with failed marker",
  "writer with failed marker",
])("positive moved head respects evidence after a competing %s", async (competitor) => {
  const successorCommits = competitor.startsWith("uncommitted successor");
  const markerFails = competitor.endsWith("failed marker");
  const directory = mkdtempSync(join(tmpdir(), "parang-head-commit-"));
  const path = join(directory, "parang.sqlite");
  const old = await makeWorld(["widget"], { databasePath: path });
  const newer = await makeWorld(["widget"], { databasePath: path });
  try {
    newer.database.sqlite.exec("PRAGMA busy_timeout = 0");
    const repository = policyRepository(old.repositories.getRepository("repo-0")!);
    old.repositories.upsertReviewRequest({
      repositoryId: "repo-0",
      pullRequestNumber: 7,
      headSha: HEAD,
      source: "poll",
      requestAuthority: "assignment",
    });
    const initial = old.repositories.captureDashboardHeadRead("repo-0", 7);
    expect(old.repositories.commitDashboardHeadRead("repo-0", 7, initial, HEAD)).toBeTrue();
    const authority = old.repositories.captureWaitingMergeabilityAuthority("repo-0", 7, HEAD)!;
    expect(
      old.repositories.commitWaitingMergeabilityIfCurrent(authority, {
        headSha: HEAD,
        baseSha: "b".repeat(40),
        mergeability: "CONFLICTING",
        observedAt: new Date().toISOString(),
        noChecks: false,
      }),
    ).toBe("applied");
    const card = () => old.repositories.dashboardStatus().cards.find((value) => value.pullRequestNumber === 7);
    expect(card()?.kind).toBe("CONFLICTING");
    // A late H2 cannot even attempt a writer transaction after H1 was
    // reconfirmed. Otherwise BUSY could discard the newer owner's epoch.
    const late = newer.repositories.captureDashboardHeadRead("repo-0", 7);
    const current = old.repositories.captureDashboardHeadRead("repo-0", 7);
    expect(old.repositories.commitDashboardHeadRead("repo-0", 7, current, HEAD)).toBeTrue();
    old.database.sqlite.exec("BEGIN IMMEDIATE");
    try {
      expect(newer.repositories.commitDashboardHeadRead("repo-0", 7, late, "c".repeat(40))).toBeFalse();
      expect(newer.repositories.revokeCarriedDashboardHead("repo-0", 7, late, "c".repeat(40))).toBeTrue();
      expect(card()?.kind).toBe("CONFLICTING");
    } finally {
      old.database.sqlite.exec("ROLLBACK");
    }
    const read = newer.gateway.getPullRequest.bind(newer.gateway);
    let reads = 0;
    spyOn(newer.gateway, "getPullRequest").mockImplementation(async (pr) => {
      if (++reads > 1) throw new Error("inconclusive successor read");
      const result = await read(pr);
      expect(card()?.kind).toBe("CONFLICTING");
      if (successorCommits) {
        const successor = old.repositories.captureDashboardHeadRead("repo-0", 7);
        old.database.sqlite.exec("BEGIN IMMEDIATE");
        expect(old.repositories.commitDashboardHeadRead("repo-0", 7, successor, HEAD)).toBeTrue();
      } else if (competitor.startsWith("writer")) old.database.sqlite.exec("BEGIN IMMEDIATE");
      else {
        await newer.control.refreshWaitingMergeability!(repository, authority).catch((error) => {
          expect(error.message).toContain("inconclusive successor read");
        });
        expect(reads).toBe(2);
        expect(card()?.kind).toBe("CONFLICTING");
      }
      return { ...result, headRefOid: "c".repeat(40) };
    });
    const invalidate = newer.repositories.revokeCarriedDashboardHead.bind(newer.repositories);
    const retired = spyOn(newer.repositories, "revokeCarriedDashboardHead").mockImplementation((...args) => {
      const result = markerFails ? false : invalidate(...args);
      old.database.sqlite.exec(successorCommits ? "COMMIT" : "ROLLBACK");
      return result;
    });
    await newer.control.discoverOpenPullRequests!(repository);
    expect(retired).toHaveBeenCalledTimes(competitor === "inconclusive read" ? 0 : 1);
    const expected = successorCommits ? "Inactive" : "Queued";
    expect(card()?.lane).toBe(expected);
    old.repositories.captureDashboardHeadRead("repo-0", 7);
    expect(card()?.lane).toBe(expected);
  } finally {
    old.close();
    newer.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each([
  false,
  true,
])("independent runtime read under writer contention fences a late older display head (nonce failure: %s)", async (nonceFailure) => {
  const directory = mkdtempSync(join(tmpdir(), "parang-head-order-"));
  const path = join(directory, "parang.sqlite");
  const old = await makeWorld(["widget"], { databasePath: path });
  const newer = await makeWorld(["widget"], { databasePath: path });
  try {
    old.database.sqlite.exec("PRAGMA busy_timeout = 0");
    newer.database.sqlite.exec("PRAGMA busy_timeout = 0");
    const repository = policyRepository(old.repositories.getRepository("repo-0")!);
    await newer.control.discoverOpenPullRequests!(repository);
    old.repositories.upsertReviewRequest({
      repositoryId: "repo-0",
      pullRequestNumber: 7,
      headSha: HEAD,
      source: "poll",
      requestAuthority: "assignment",
    });
    const initial = old.repositories.captureDashboardHeadRead("repo-0", 7);
    expect(old.repositories.commitDashboardHeadRead("repo-0", 7, initial, HEAD)).toBeTrue();
    old.repositories.recordCiSnapshot("repo-0", 7, HEAD, "FAILED", undefined, false, undefined, {
      ...repository,
      displayCiObservedAt: new Date().toISOString(),
      ...ciProof("FAILURE", "NO_EVIDENCE"),
    });
    const card = () => old.repositories.dashboardStatus().cards.find((value) => value.pullRequestNumber === 7);
    expect(card()).toMatchObject({ lane: "Inactive" });
    const authority = old.repositories.captureWaitingMergeabilityAuthority("repo-0", 7, HEAD)!;
    let release!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => (release = resolve));
    const entered = new Promise<void>((resolve) => (started = resolve));
    const readOld = old.gateway.getPullRequest.bind(old.gateway);
    spyOn(old.gateway, "getPullRequest").mockImplementation(async (pr) => {
      const result = await readOld(pr);
      started();
      await waiting;
      return result;
    });
    const late = old.control.refreshWaitingMergeability!(repository, authority);
    await entered;
    newer.live.get("widget")!.headSha = "c".repeat(40);
    if (nonceFailure) spyOn(newer.repositories, "writeDashboardHeadFence").mockReturnValue(undefined);
    const readNew = newer.gateway.getPullRequest.bind(newer.gateway);
    const newRead = spyOn(newer.gateway, "getPullRequest").mockImplementation(async (pr) => {
      const result = await readNew(pr);
      // The writer still prevents SQL invalidation at this point. The old
      // read must already be unable to certify H1 before the GET returns.
      const pending = old.database.sqlite
        .query<{ generation: number }, []>(
          "SELECT generation FROM dashboard_current_heads WHERE repository_id='repo-0' AND pull_request_number=7",
        )
        .get();
      expect(old.repositories.commitDashboardHeadRead("repo-0", 7, pending!.generation, HEAD)).toBeFalse();
      old.database.sqlite.exec("ROLLBACK");
      return result;
    });
    old.database.sqlite.exec("BEGIN IMMEDIATE");
    const observations = await newer.control.discoverOpenPullRequests!(repository);
    expect(newRead).toHaveBeenCalledTimes(1);
    expect(observations).toHaveLength(1);
    release();
    await late;
    expect(card()).toMatchObject({ lane: "Queued" });
  } finally {
    old.close();
    newer.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each([
  "absent",
  "existing",
] as const)("read-only deferred CI admission does not capture dashboard head (%s)", async (initial) => {
  const w = await makeWorld(["widget"]);
  try {
    if (initial === "existing") {
      const generation = w.repositories.captureDashboardHeadRead("repo-0", 7);
      expect(w.repositories.commitDashboardHeadRead("repo-0", 7, generation, "c".repeat(40))).toBeTrue();
    }
    const heads = () => w.database.sqlite.query("SELECT * FROM dashboard_current_heads").all();
    const before = heads();
    expect(before).toHaveLength(initial === "existing" ? 1 : 0);
    const fence = spyOn(w.repositories, "writeDashboardHeadFence");
    const capture = spyOn(w.repositories, "captureDashboardHeadRead");
    const commit = spyOn(w.repositories, "commitDashboardHeadRead");
    const single = spyOn(w.gateway, "getPullRequest");
    const coherent = spyOn(w.gateway, "getCoherentPullRequestObservation");
    const effects: (() => void)[] = [];
    const repository = policyRepository(w.repositories.getRepository("repo-0")!);
    const observation = await w.control.refreshCi(repository, 7, HEAD, false, {
      readOnly: true,
      deferEffect: (effect) => effects.push(effect),
    });
    expect(observation).toBeDefined();
    expect(single).toHaveBeenCalledTimes(1);
    expect(coherent).toHaveBeenCalledTimes(1);
    expect(effects.length).toBeGreaterThan(0);
    // Simulate rejected admission: deferred effects are discarded, not run.
    expect(fence).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(heads()).toEqual(before);
    expect(w.database.sqlite.query("SELECT * FROM pull_request_metadata").all()).toEqual([]);
  } finally {
    w.close();
  }
});

test("failed checks after a force-push cannot renew a pre-check dashboard head", async () => {
  const w = await makeWorld(["widget"]);
  try {
    const live = w.live.get("widget")!;
    live.checks = RUNNING;
    await w.controlPass();
    live.checks = FAILED;
    const repository = policyRepository(w.repositories.getRepository("repo-0")!);
    const failure = await w.control.refreshCi(repository, 7, HEAD);
    expect(failure?.status).toBe("FAILED");
    processCiObservation(w.repositories, failure!);
    expect((await requestCard(w))?.kind).toBe("CI_BLOCKED");
    // Leave CI fresh but age only the independent head confirmation.
    const stale = new Date(Date.now() - 121_000).toISOString();
    w.database.sqlite
      .query("UPDATE dashboard_current_heads SET confirmed_at=? WHERE repository_id='repo-0' AND pull_request_number=7")
      .run(stale);
    expect((await requestCard(w))?.kind).toBe("REQUESTED_AWAITING_CI");
    spyOn(w.gateway, "getCoherentPullRequestObservation").mockImplementation(async (...args) => {
      args[4]?.(HEAD);
      live.headSha = "d".repeat(40);
      throw new Error("checks unavailable before final GET");
    });
    await expect(w.control.refreshCi(repository, 7, HEAD)).rejects.toThrow("checks unavailable before final GET");
    expect(
      w.database.sqlite
        .query(
          "SELECT confirmed_at FROM dashboard_current_heads WHERE repository_id='repo-0' AND pull_request_number=7",
        )
        .get(),
    ).toEqual({ confirmed_at: stale });
    expect((await requestCard(w))?.kind).toBe("REQUESTED_AWAITING_CI");
  } finally {
    w.close();
  }
});

test("production single CI read crossing management ABA leaves author and CI untouched", async () => {
  const w = await makeWorld(["widget"]);
  try {
    const original = w.gateway.getPullRequest.bind(w.gateway);
    spyOn(w.gateway, "getPullRequest").mockImplementation(async (pr) => {
      const result = await original(pr);
      w.repositories.setRepositoryManaged("repo-0", false, 0);
      w.repositories.setRepositoryManaged("repo-0", true, 1);
      return result;
    });
    const repository = policyRepository(w.repositories.getRepository("repo-0")!);
    expect(await w.control.refreshCi(repository, 7, HEAD)).toBeUndefined();
    expect(w.database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({ count: 0 });
    expect(w.database.sqlite.query("SELECT COUNT(*) AS count FROM pull_request_metadata").get()).toEqual({ count: 0 });
  } finally {
    w.close();
  }
});

test.each([119_000, 121_000])("buffered CI retains read-time display freshness after %d ms", async (delay) => {
  const directory = mkdtempSync(join(tmpdir(), "parang-ci-batch-age-"));
  const path = join(directory, "parang.sqlite");
  const w = await makeWorld(["widget"], { databasePath: path });
  const independent = await makeWorld(["widget"], { databasePath: path });
  const start = Date.now();
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const siblingEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  try {
    setSystemTime(new Date(start));
    w.live.get("widget")!.checks = RUNNING;
    await w.controlPass();
    w.live.get("widget")!.checks = FAILED;
    const original = w.gateway.getCoherentPullRequestObservation!.bind(w.gateway);
    spyOn(w.gateway, "getCoherentPullRequestObservation").mockImplementation(async (...args) => {
      if (args[0].number === 8) {
        entered();
        await blocked;
      }
      return original(...args);
    });
    const repository = policyRepository(w.repositories.getRepository("repo-0")!);
    const pending = w.control.refreshCiBatch!(repository, [
      { pullRequestNumber: 7, headSha: HEAD },
      { pullRequestNumber: 8, headSha: HEAD },
    ]);
    await siblingEntered;
    setSystemTime(new Date(start + delay));
    w.live.get("widget")!.checks = PASSED;
    const authority = independent.repositories.captureWaitingMergeabilityAuthority("repo-0", 7, HEAD);
    expect(authority).toBeDefined();
    const headRead = spyOn(independent.gateway, "getPullRequest");
    await independent.control.refreshWaitingMergeability!(repository, authority!);
    expect(headRead).toHaveBeenCalledTimes(1);
    release();
    const batch = await pending;
    const failed = batch.get(`7:${HEAD}`);
    expect(failed?.status).toBe("FAILED");
    processCiObservation(w.repositories, failed!);
    const row = w.database.sqlite
      .query<{ observed_at: string; display_ci_observed_at: string }, []>(
        "SELECT observed_at, display_ci_observed_at FROM ci_snapshots WHERE pull_request_number = 7 ORDER BY rowid DESC LIMIT 1",
      )
      .get()!;
    expect(row.observed_at).toBe(new Date(start + delay).toISOString());
    expect(row.display_ci_observed_at).toBe(new Date(start).toISOString());
    const card = await requestCard(w);
    expect(card?.kind).toBe(delay < 120_000 ? "CI_BLOCKED" : "REQUESTED_AWAITING_CI");
  } finally {
    release();
    setSystemTime();
    independent.close();
    w.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("production CI batch stops after management ABA and discards failed-read side effects", async () => {
  const w = await makeWorld(["widget"]);
  try {
    let reads = 0;
    spyOn(w.gateway, "getCoherentPullRequestObservation").mockImplementation(async () => {
      reads++;
      w.repositories.setRepositoryManaged("repo-0", false, 0);
      w.repositories.setRepositoryManaged("repo-0", true, 1);
      throw new Error("read failed after pause");
    });
    const repository = policyRepository(w.repositories.getRepository("repo-0")!);
    await expect(
      w.control.refreshCiBatch!(repository, [
        { pullRequestNumber: 7, headSha: HEAD },
        { pullRequestNumber: 8, headSha: HEAD },
      ]),
    ).resolves.toEqual(new Map());
    expect(reads).toBe(1);
    expect(w.database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({ count: 0 });
  } finally {
    w.close();
  }
});

test(
  "a repository whose discovery fails does not stop discovery of the repositories after it, and shows its error",
  async () => {
    const w = await makeWorld(["gone", "widget"]);
    try {
      w.live.get("gone")!.fail = new GhApiError(1, "gh: Not Found (HTTP 404)");
      await w.controlPass();
      expect(w.jobs()).toEqual([{ repository_id: "repo-1", state: "QUEUED" }]);
      expect(w.diagnostics.some((message) => message.includes("Not Found"))).toBe(true);

      const status = (await w.http("/dashboard/api/repositories/status")) as {
        repositories: { id: string; discoveryErrors?: unknown }[];
      };
      const byId = new Map(status.repositories.map((row) => [row.id, row]));
      expect(byId.get("repo-0")?.discoveryErrors).toEqual([
        expect.objectContaining({ component: "completed_reviews", kind: "not_found" }),
        expect.objectContaining({ component: "open_prs", kind: "not_found" }),
      ]);
      expect(byId.get("repo-1")?.discoveryErrors).toEqual([]);
      const shown = await w.cli(["repo", "show", "repo-0"]);
      expect(shown.exit).toBe(0);
      expect(JSON.stringify(shown.out)).toContain('"kind":"not_found"');

      // Once the repository answers again its error is gone.
      w.live.get("gone")!.fail = undefined;
      await w.controlPass();
      const recovered = (await w.http("/dashboard/api/repositories/status")) as {
        repositories: { id: string; discoveryErrors?: unknown }[];
      };
      expect(recovered.repositories.find((row) => row.id === "repo-0")?.discoveryErrors).toEqual([]);
      expect(w.jobs()).toHaveLength(2);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a CI read that fails during discovery is filed under CI, not under review requests",
  async () => {
    const w = await makeWorld(["widget"]);
    try {
      w.live.get("widget")!.ciFail = new GhApiError(1, "gh: Server Error (HTTP 502)");
      await w.controlPass();
      const status = (await w.http("/dashboard/api/repositories/status")) as {
        repositories: { id: string; discoveryErrors?: { component: string }[] }[];
      };
      expect(status.repositories[0]?.discoveryErrors?.map((error) => error.component)).toEqual(["ci"]);
      // CI answers again: the error clears.
      w.live.get("widget")!.ciFail = undefined;
      await w.controlPass();
      const recovered = (await w.http("/dashboard/api/repositories/status")) as typeof status;
      expect(recovered.repositories[0]?.discoveryErrors).toEqual([]);
    } finally {
      w.close();
    }
  },
  T,
);

test("only an HTTP 404 status is a not-found answer, not a 404 elsewhere in the message", () => {
  expect(isGhNotFound(new GhApiError(1, "gh: Not Found (HTTP 404)"))).toBeTrue();
  expect(isGhNotFound(new GhApiError(1, "HTTP 404: Not Found (https://api.github.com/repos/acme/widget)"))).toBeTrue();
  expect(
    isGhNotFound(new GhApiError(1, "gh: Server Error (HTTP 502) https://api.github.com/repos/acme/widget/pulls/404")),
  ).toBeFalse();
  expect(isGhNotFound(new GhApiError(1, "error: branch main not found in pull request 404"))).toBeFalse();
});

test(
  "a rate-limited repository still stops the whole discovery pass",
  async () => {
    const w = await makeWorld(["limited", "widget"]);
    try {
      w.live.get("limited")!.fail = new GhApiError(1, "HTTP 403: API rate limit exceeded for user ID 101.");
      await w.controlPass();
      expect(w.listed.filter((repo) => repo === "widget")).toEqual([]);
      expect(w.jobs()).toEqual([]);
    } finally {
      w.close();
    }
  },
  T,
);

async function until(condition: () => boolean): Promise<boolean> {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) await Bun.sleep(5);
  return condition();
}

test.each(["head_drift", "description_drift"] as const)(
  "an incoherent %s discovery preserves the pending projection, reports failure and retries the next unchanged light pass",
  async (kind) => {
    const w = await makeWorld(["widget"]);
    try {
      const live = w.live.get("widget")!;
      live.requested = false;
      live.authorLogin = "reviewer";
      live.checks = RUNNING;
      await w.controlPass();
      const projected = w.repositories.listOpenReviewRequests("repo-0")[0]!;
      expect(projected.requestAuthority).toBe("auto_self");
      expect(projected.headSha).toBe(HEAD);
      expect(w.jobs()).toEqual([]);
      const failure = new CoherentPullRequestObservationError(kind);
      live.coherentFail = failure;
      const passes: { full: boolean; previous: boolean }[] = [];
      let releaseRetry!: () => void;
      const retryReady = new Promise<void>((resolve) => {
        releaseRetry = resolve;
      });
      const stop = startDaemonLifecycle(
        w.repositories,
        {
          ...w.control,
          reconciliationIntervalMs: 10,
          diagnose: ({ error }) => w.diagnostics.push(String(error)),
          discoverOpenPullRequests: async (row, pass) => {
            passes.push({ full: pass!.full, previous: pass!.previous !== undefined });
            if (passes.length === 2) await retryReady;
            return w.control.discoverOpenPullRequests!(row, pass);
          },
        },
        createProductionPassedReviewDispatcher(w.repositories, gjcReviewPolicyDigest()),
      );
      try {
        await stop.startupReady;
        expect(w.repositories.listOpenReviewRequests("repo-0")).toEqual([projected]);
        expect(w.jobs()).toEqual([]);
        expect(w.diagnostics.some((message) => message.includes(failure.message))).toBeTrue();
        const failed = (await w.http("/dashboard/api/repositories/status")) as {
          repositories: {
            id: string;
            discoveryErrors: { component: string; kind: string; lastAttemptAt: string; lastSuccessAt: string }[];
          }[];
        };
        expect(failed.repositories[0]?.discoveryErrors).toEqual([
          {
            component: "open_prs",
            kind: "error",
            lastAttemptAt: expect.any(String),
            lastSuccessAt: expect.any(String),
          },
        ]);
        // The listing and all scheduling flags stay unchanged. Only the
        // authenticated coherent read recovers on the very next light cadence.
        live.coherentFail = undefined;
        live.checks = PASSED;
        releaseRetry();
        expect(await until(() => w.jobs().length === 1)).toBeTrue();
        expect(passes.slice(0, 2)).toEqual([
          { full: true, previous: false },
          { full: false, previous: false },
        ]);
        expect(w.repositories.listOpenReviewRequests("repo-0")).toEqual([
          { ...projected, observedAt: expect.any(String) },
        ]);
        expect(
          w.database.sqlite.query("SELECT state, request_authority, request_epoch FROM review_jobs").all(),
        ).toEqual([{ state: "QUEUED", request_authority: "auto_self", request_epoch: projected.requestEpoch }]);
        const recovered = (await w.http("/dashboard/api/repositories/status")) as typeof failed;
        expect(recovered.repositories[0]?.discoveryErrors).toEqual([]);
      } finally {
        releaseRetry();
        await stop();
      }
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a check_suite completed webhook admits the requested review without waiting for a poll",
  async () => {
    const w = await makeWorld(["widget"], { useWebhook: true });
    try {
      w.live.get("widget")!.checks = RUNNING;
      const daemon = w.startDaemon();
      try {
        await daemon.stop.startupReady;
        expect(w.jobs()).toEqual([]);
        w.live.get("widget")!.checks = PASSED;
        await daemon.dispatchWebhook({
          deliveryId: "suite-1",
          event: "check_suite",
          payload: {
            action: "completed",
            repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
            check_suite: { head_sha: HEAD },
          },
        } as never);
        expect(await until(() => w.jobs().length > 0)).toBe(true);
        expect(w.jobs()).toEqual([{ repository_id: "repo-0", state: "QUEUED" }]);
      } finally {
        await daemon.stop();
      }
    } finally {
      w.close();
    }
  },
  T,
);

test("webhook revocation thrown by coherent base callback is acknowledged and cannot be replayed", async () => {
  const w = await makeWorld(["widget"], { useWebhook: true });
  w.live.get("widget")!.requested = false;
  const daemon = w.startDaemon();
  try {
    await daemon.stop.startupReady;
    w.live.get("widget")!.requested = true;
    const coherent = spyOn(w.gateway, "getCoherentPullRequestObservation").mockImplementation(
      async (_pr, _head, _checks, onBaseRead) => {
        w.repositories.setRepositoryManaged("repo-0", false, 0);
        w.repositories.setRepositoryManaged("repo-0", true, 1);
        onBaseRead?.(BASE);
        throw new Error("callback should revoke before this point");
      },
    );
    const webhook = {
      deliveryId: "callback-revoked",
      event: "pull_request",
      payload: {
        action: "review_requested",
        number: 7,
        repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
        sender: { login: "contributor" },
        requested_reviewer: { login: "reviewer" },
        pull_request: {
          number: 7,
          head: { sha: HEAD },
          base: { sha: BASE },
          html_url: "https://github.com/acme/widget/pull/7",
        },
      },
    };
    await daemon.dispatchWebhook(webhook);
    expect(
      w.database.sqlite.query("SELECT state FROM webhook_deliveries WHERE delivery_id = 'callback-revoked'").get(),
    ).toEqual({ state: "PROCESSED" });
    expect(coherent).toHaveBeenCalledTimes(1);
    await daemon.dispatchWebhook(webhook);
    expect(coherent).toHaveBeenCalledTimes(1);
    expect(w.jobs()).toEqual([]);
  } finally {
    await daemon.stop();
    w.close();
  }
});

test.each([
  "withdrawn",
  "new-projection",
  "fresh-new-epoch",
  "base-moved",
  "draft",
  "final-get-base-moved",
  "final-get-draft",
] as const)("webhook fallback checks fresh assignment and projection CAS: %s", async (mode) => {
  const w = await makeWorld(["widget"], { useWebhook: true });
  try {
    const e1 = "2026-09-03T00:00:00.000Z";
    const e2 = "2026-09-04T00:00:00.000Z";
    const project = (epoch: string) =>
      w.repositories.upsertReviewRequest({
        repositoryId: "repo-0",
        pullRequestNumber: 7,
        headSha: HEAD,
        requestAuthority: "assignment",
        requestEpoch: epoch,
        requestedAt: epoch,
        source: "poll",
      });
    project(e1);
    if (mode === "fresh-new-epoch")
      spyOn(w.gateway, "getPullRequestReviewRequests").mockResolvedValue([{ login: "reviewer", requestedAt: e2 }]);
    const refresh = w.control.refreshCi.bind(w.control);
    const runtime = {
      ...w.control,
      refreshCi: async (...args: Parameters<typeof w.control.refreshCi>) => {
        if (mode === "withdrawn") w.live.get("widget")!.requested = false;
        const result = await refresh(...args);
        if (mode === "new-projection") project(e2);
        if (mode === "base-moved") {
          w.live.get("widget")!.baseSha = "c".repeat(40);
          w.live.get("widget")!.listedBaseSha = "c".repeat(40);
        }
        if (mode === "draft") w.live.get("widget")!.draft = true;
        if (mode === "final-get-base-moved" || mode === "final-get-draft") {
          const original = w.gateway.getPullRequestReviewRequests!.bind(w.gateway);
          spyOn(w.gateway, "getPullRequestReviewRequests").mockImplementation(async (pr) => {
            const reviews = await original(pr);
            if (mode === "final-get-base-moved") w.live.get("widget")!.baseSha = "c".repeat(40);
            else w.live.get("widget")!.draft = true;
            return reviews;
          });
        }
        return result;
      },
    };
    const ingress = createReviewIngress(w.repositories, runtime, gjcReviewPolicyDigest());
    const intent = manualGitHubReviewIntent("https://github.com/acme/widget/pull/7", "other", ingress.targets);
    const result = await ingress.reviews.dispatch({
      ...intent,
      source: "github_webhook",
      dedupeKey: `authority-${mode}`,
      headSha: HEAD,
      baseSha: BASE,
    });
    expect(result).toBe(mode === "fresh-new-epoch" ? "accepted" : "stale");
    const projection = w.repositories.listOpenReviewRequests("repo-0")[0];
    expect(projection?.requestEpoch).toBe(mode === "new-projection" || mode === "fresh-new-epoch" ? e2 : e1);
    const jobs = w.database.sqlite.query<{ request_epoch: string }, []>("SELECT request_epoch FROM review_jobs").all();
    expect(jobs).toEqual(mode === "fresh-new-epoch" ? [{ request_epoch: e2 }] : []);
  } finally {
    w.close();
  }
});

test.each([
  "submitted",
  "dismissed",
] as const)("review %s webhook wakes authenticated assignment discovery", async (action) => {
  const w = await makeWorld(["widget"], { useWebhook: true });
  w.live.get("widget")!.requested = false;
  const daemon = w.startDaemon();
  try {
    await daemon.stop.startupReady;
    expect(w.jobs()).toEqual([]);
    w.live.get("widget")!.requested = true;
    const webhook = {
      deliveryId: `review-${action}`,
      event: "pull_request_review",
      payload: {
        action,
        number: 7,
        repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
        sender: { login: "other" },
        review: { commit_id: HEAD, user: { login: "other" }, state: "APPROVED", submitted_at: "2026-09-03T00:00:00Z" },
        pull_request: {
          number: 7,
          head: { sha: HEAD },
          base: { sha: BASE },
          html_url: "https://github.com/acme/widget/pull/7",
        },
      },
    };
    await daemon.dispatchWebhook(webhook);
    expect(w.jobs()).toEqual([{ repository_id: "repo-0", state: "QUEUED" }]);
    expect(w.repositories.getActiveReviewJobForHead("repo-0", 7, HEAD)).toMatchObject({
      requestAuthority: "assignment",
    });
    await daemon.dispatchWebhook(webhook);
    expect(w.jobs()).toHaveLength(1);
  } finally {
    await daemon.stop();
    w.close();
  }
});

test.each(
  (["submitted", "dismissed"] as const).flatMap((action) =>
    (["unchanged", "withdrawn", "self-withdrawn"] as const).map((mode) => [action, mode] as const),
  ),
)("review %s final eligibility respects assignment generation (%s)", async (action, mode) => {
  const w = await makeWorld(["widget"], { useWebhook: true });
  w.live.get("widget")!.requested = false;
  let entered!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const eligibility = w.control.automaticReviewEligibility!.bind(w.control);
  let calls = 0;
  let armed = false;
  spyOn(w.control, "automaticReviewEligibility").mockImplementation(async (...args) => {
    const result = await eligibility(...args);
    if (armed && ++calls === 2) {
      entered();
      await wait;
    }
    return result;
  });
  const daemon = w.startDaemon();
  try {
    await daemon.stop.startupReady;
    const live = w.live.get("widget")!;
    live.requested = mode !== "self-withdrawn";
    if (mode === "self-withdrawn") live.authorLogin = "reviewer";
    armed = true;
    const event = daemon.dispatchWebhook({
      deliveryId: `review-race-${action}-${mode}`,
      event: "pull_request_review",
      payload: {
        action,
        number: 7,
        repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
        sender: { login: "other" },
        review: { commit_id: HEAD },
        pull_request: {
          number: 7,
          head: { sha: HEAD },
          base: { sha: BASE },
          html_url: "https://github.com/acme/widget/pull/7",
        },
      },
    });
    await ready;
    if (mode !== "unchanged") {
      live.requested = false;
      // Suppress the withdrawal's independent self refresh so this isolates
      // the older review event's authority after the generation advances.
      if (mode === "self-withdrawn") live.authorLogin = "other";
      await daemon.dispatchWebhook({
        deliveryId: `review-withdraw-${action}-${mode}`,
        event: "pull_request",
        payload: {
          action: "review_request_removed",
          number: 7,
          requested_reviewer: { login: "reviewer" },
          repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
          sender: { login: "other" },
          pull_request: {
            number: 7,
            head: { sha: HEAD },
            base: { sha: BASE },
            html_url: "https://github.com/acme/widget/pull/7",
          },
        },
      });
      if (mode === "self-withdrawn") live.authorLogin = "reviewer";
    }
    const before = w.jobs();
    release();
    await event;
    if (mode === "withdrawn") expect(w.jobs()).toEqual(before);
    else
      expect(w.repositories.getActiveReviewJobForHead("repo-0", 7, HEAD)).toMatchObject({
        requestAuthority: mode === "unchanged" ? "assignment" : "auto_self",
      });
  } finally {
    release();
    await daemon.stop();
    w.close();
  }
});

test.each(["listing", "ci"] as const)("poll %s ignores assignment withdrawn after its read begins", async (stage) => {
  for (const withdraw of [false, true]) {
    const w = await makeWorld(["widget"], { useWebhook: true });
    let entered!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const list = w.gateway.listOpenPullRequests!.bind(w.gateway);
    const refresh = w.control.refreshCi.bind(w.control);
    let held = false;
    spyOn(w.gateway, "listOpenPullRequests").mockImplementation(async (...args) => {
      const result = await list(...args);
      if (stage === "listing" && !held) {
        held = true;
        entered();
        await wait;
      }
      return result;
    });
    spyOn(w.control, "refreshCi").mockImplementation(async (...args) => {
      const result = await refresh(...args);
      if (stage === "ci" && !held) {
        held = true;
        entered();
        await wait;
      }
      return result;
    });
    const daemon = w.startDaemon();
    try {
      await ready;
      if (withdraw) {
        w.live.get("widget")!.requested = false;
        await daemon.dispatchWebhook({
          deliveryId: `poll-withdraw-${stage}`,
          event: "pull_request",
          payload: {
            action: "review_request_removed",
            number: 7,
            requested_reviewer: { login: "reviewer" },
            repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
            sender: { login: "other" },
            pull_request: {
              number: 7,
              head: { sha: HEAD },
              base: { sha: BASE },
              html_url: "https://github.com/acme/widget/pull/7",
            },
          },
        });
      }
      release();
      await daemon.stop.startupReady;
      expect(w.jobs()).toHaveLength(withdraw ? 0 : 1);
      if (withdraw) expect(w.repositories.listOpenReviewRequests("repo-0")).toEqual([]);
    } finally {
      release();
      await daemon.stop();
      w.close();
    }
  }
});

test.each([
  false,
  true,
])("bootstrap keeps its pre-list assignment generation across a competing write (%s)", async (advance) => {
  const directory = mkdtempSync(join(tmpdir(), "parang-bootstrap-generation-"));
  const path = join(directory, "state.sqlite");
  const w = await makeWorld(["widget"], { databasePath: path });
  const otherDatabase = new ParangDatabase(path);
  const other = new Repositories(otherDatabase);
  const capture = w.repositories.captureAssignmentMutationGeneration.bind(w.repositories);
  let calls = 0;
  let oldGeneration = -1;
  const spy = spyOn(w.repositories, "captureAssignmentMutationGeneration").mockImplementation(
    (repositoryId, number) => {
      const value = capture(repositoryId, number);
      if (++calls === 2) {
        oldGeneration = value;
        if (advance) other.advanceAssignmentMutationGeneration(repositoryId, number);
      }
      return value;
    },
  );
  const refresh = spyOn(w.control, "refreshCi");
  try {
    await w.controlPass();
    expect(oldGeneration).toBe(0);
    expect(calls).toBeGreaterThanOrEqual(3);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(other.captureAssignmentMutationGeneration("repo-0", 7)).toBe(advance ? 1 : 0);
    expect(
      w.database.sqlite.query<{ count: number }, []>("SELECT count(*) AS count FROM ci_snapshots").get()?.count,
    ).toBe(advance ? 0 : 1);
    expect(
      w.database.sqlite.query<{ count: number }, []>("SELECT count(*) AS count FROM review_description_snapshots").get()
        ?.count,
    ).toBe(advance ? 0 : 1);
    expect(w.jobs()).toHaveLength(advance ? 0 : 1);
  } finally {
    spy.mockRestore();
    refresh.mockRestore();
    otherDatabase.close();
    w.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each([false, true])("debounced check does not admit withdrawn assignment (%s)", async (withdraw) => {
  const w = await makeWorld(["widget"], { useWebhook: true });
  w.live.get("widget")!.checks = RUNNING;
  let armed = false;
  let entered!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const refresh = w.control.refreshCi.bind(w.control);
  spyOn(w.control, "refreshCi").mockImplementation(async (...args) => {
    const result = await refresh(...args);
    if (armed) {
      armed = false;
      entered();
      await wait;
    }
    return result;
  });
  const daemon = w.startDaemon();
  try {
    await daemon.stop.startupReady;
    w.live.get("widget")!.checks = PASSED;
    armed = true;
    await daemon.dispatchWebhook({
      deliveryId: `check-race-${withdraw}`,
      event: "check_run",
      payload: {
        action: "completed",
        repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
        check_run: { head_sha: HEAD },
      },
    });
    await ready;
    if (withdraw) {
      w.live.get("widget")!.requested = false;
      await daemon.dispatchWebhook({
        deliveryId: "check-withdraw",
        event: "pull_request",
        payload: {
          action: "review_request_removed",
          number: 7,
          requested_reviewer: { login: "reviewer" },
          repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
          sender: { login: "other" },
          pull_request: {
            number: 7,
            head: { sha: HEAD },
            base: { sha: BASE },
            html_url: "https://github.com/acme/widget/pull/7",
          },
        },
      });
    }
    let settled!: () => void;
    const finished = new Promise<void>((resolve) => {
      settled = resolve;
    });
    const capture = w.repositories.withManagedRepositoryRevision.bind(w.repositories);
    spyOn(w.repositories, "withManagedRepositoryRevision").mockImplementation((...args) => {
      try {
        return capture(...args);
      } finally {
        settled();
      }
    });
    release();
    await finished;
    expect(w.jobs()).toHaveLength(withdraw ? 0 : 1);
  } finally {
    release();
    await daemon.stop();
    w.close();
  }
});

test("expired webhook heartbeat cannot revive its unreplaced claim", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const token = repositories.claimWebhookDelivery("github", "expired-heartbeat", "hash")!;
    database.sqlite
      .query("UPDATE webhook_deliveries SET claim_expires_at = ? WHERE delivery_id = ?")
      .run("2000-01-01T00:00:00.000Z", "expired-heartbeat");
    expect(() => repositories.heartbeatWebhookDeliveryClaim("expired-heartbeat", token)).toThrow();
    expect(
      database.sqlite
        .query("SELECT claim_token, claim_expires_at FROM webhook_deliveries WHERE delivery_id = ?")
        .get("expired-heartbeat"),
    ).toEqual({ claim_token: token, claim_expires_at: "2000-01-01T00:00:00.000Z" });
  } finally {
    database.close();
  }
});

test("edited webhook final eligibility failure cannot overwrite newer CI author or display", async () => {
  const w = await makeWorld(["widget"], { useWebhook: true });
  w.live.get("widget")!.checks = RUNNING;
  const original = w.control.automaticReviewEligibility!.bind(w.control);
  let armed = false;
  let calls = 0;
  let expected!: { ci: unknown[]; author: unknown[]; display: unknown[] };
  spyOn(w.control, "automaticReviewEligibility").mockImplementation(async (...args) => {
    if (armed && ++calls === 2) {
      w.repositories.recordCiSnapshot(
        "repo-0",
        7,
        HEAD,
        "FAILED",
        undefined,
        false,
        undefined,
        ciProof("FAILURE", "NO_EVIDENCE"),
      );
      w.repositories.recordPullRequestAuthor("repo-0", 7, "newer-author");
      const authority = w.repositories.captureWaitingMergeabilityAuthority("repo-0", 7, HEAD);
      if (!authority) throw new Error("expected display authority");
      expect(
        w.repositories.commitWaitingMergeabilityIfCurrent(authority, {
          headSha: HEAD,
          baseSha: BASE,
          mergeability: "CONFLICTING",
          observedAt: new Date().toISOString(),
        }),
      ).toBe("applied");
      expected = {
        ci: w.database.sqlite.query("SELECT * FROM ci_snapshots").all(),
        author: w.database.sqlite.query("SELECT * FROM pull_request_metadata").all(),
        display: w.database.sqlite.query("SELECT * FROM pull_request_mergeability_display_v1").all(),
      };
      throw new Error("final eligibility failed");
    }
    return original(...args);
  });
  const daemon = w.startDaemon();
  try {
    await daemon.stop.startupReady;
    armed = true;
    await expect(
      daemon.dispatchWebhook({
        deliveryId: "edited-failed-final",
        event: "pull_request",
        payload: {
          action: "edited",
          number: 7,
          repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
          sender: { login: "other" },
          pull_request: {
            number: 7,
            head: { sha: HEAD },
            base: { sha: BASE },
            html_url: "https://github.com/acme/widget/pull/7",
          },
        },
      }),
    ).rejects.toThrow("final eligibility failed");
    expect(calls).toBe(2);
    expect(w.database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual(expected.ci);
    expect(w.database.sqlite.query("SELECT * FROM pull_request_metadata").all()).toEqual(expected.author);
    expect(w.database.sqlite.query("SELECT * FROM pull_request_mergeability_display_v1").all()).toEqual(
      expected.display,
    );
  } finally {
    await daemon.stop();
    w.close();
  }
});

test.each([
  "unchanged",
  "withdrawn",
  "unseeded-withdrawn",
  "repeated-withdrawal",
  "different-head",
  "auto-self",
  "new-epoch",
  "ci-replaced",
] as const)(
  "pending request retains only current projection and CI (%s)",
  async (mode) => {
    const w = await makeWorld(["widget"], { useWebhook: true });
    w.live.get("widget")!.requested = false;
    let entered!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const refresh = w.control.refreshCi.bind(w.control);
    let armed = false;
    spyOn(w.control, "refreshCi").mockImplementation(async (...args) => {
      const result = await refresh(...args);
      if (armed) {
        armed = false;
        entered();
        await wait;
      }
      return result;
    });
    const daemon = w.startDaemon();
    try {
      await daemon.stop.startupReady;
      const e1 = "2026-09-03T00:00:00.000Z";
      const e2 = "2026-09-04T00:00:00.000Z";
      if (mode !== "unseeded-withdrawn" && mode !== "auto-self")
        w.repositories.upsertReviewRequest({
          repositoryId: "repo-0",
          pullRequestNumber: 7,
          headSha: mode === "different-head" ? "c".repeat(40) : HEAD,
          requestAuthority: "assignment",
          requestEpoch: e1,
          requestedAt: e1,
          source: "poll",
        });
      if (mode === "repeated-withdrawal")
        w.repositories.clearReviewRequest("repo-0", 7, "Review request is no longer active", HEAD, "assignment");
      if (mode === "auto-self")
        w.repositories.upsertReviewRequest({
          repositoryId: "repo-0",
          pullRequestNumber: 7,
          headSha: HEAD,
          requestAuthority: "auto_self",
          requestEpoch: makeAutoSelfReviewEpoch({
            host: "github.com",
            userId: "101",
            repositoryId: "repo-0",
            pullRequestNumber: 7,
            headSha: HEAD,
          }),
          autoSelfReviewUserId: "101",
          autoSelfReviewHost: "github.com",
          source: "poll",
        });
      w.live.get("widget")!.requested = true;
      armed = true;
      const generationBefore = w.repositories.captureAssignmentMutationGeneration("repo-0", 7);
      const pending = daemon.dispatchWebhook({
        deliveryId: `projection-${mode}`,
        event: "pull_request",
        payload: {
          action: "review_requested",
          number: 7,
          requested_reviewer: { login: "reviewer" },
          repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
          sender: { login: "other" },
          pull_request: {
            number: 7,
            head: { sha: HEAD },
            base: { sha: BASE },
            html_url: "https://github.com/acme/widget/pull/7",
          },
        },
      });
      await ready;
      if (["withdrawn", "unseeded-withdrawn", "repeated-withdrawal", "different-head", "auto-self"].includes(mode)) {
        w.live.get("widget")!.requested = false;
        if (mode === "auto-self") w.live.get("widget")!.checks = RUNNING;
        await daemon.dispatchWebhook({
          deliveryId: "withdraw-concurrent",
          event: "pull_request",
          payload: {
            action: "review_request_removed",
            number: 7,
            requested_reviewer: { login: "reviewer" },
            repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
            sender: { login: "other" },
            pull_request: {
              number: 7,
              head: { sha: HEAD },
              base: { sha: BASE },
              html_url: "https://github.com/acme/widget/pull/7",
            },
          },
        });
      }
      if (mode === "new-epoch")
        w.repositories.upsertReviewRequest({
          repositoryId: "repo-0",
          pullRequestNumber: 7,
          headSha: HEAD,
          requestAuthority: "assignment",
          requestEpoch: e2,
          requestedAt: e2,
          source: "poll",
        });
      if (mode === "ci-replaced")
        w.repositories.recordCiSnapshot(
          "repo-0",
          7,
          HEAD,
          "FAILED",
          undefined,
          false,
          undefined,
          ciProof("FAILURE", "NO_EVIDENCE"),
        );
      if (["withdrawn", "unseeded-withdrawn", "repeated-withdrawal", "different-head", "auto-self"].includes(mode))
        expect(w.repositories.captureAssignmentMutationGeneration("repo-0", 7)).toBe(generationBefore + 1);
      const projection = w.repositories.captureReviewRequestAuthority("repo-0", 7);
      if (mode === "unseeded-withdrawn") expect(projection).toBeNull();
      const ci = w.database.sqlite.query("SELECT * FROM ci_snapshots").all();
      const metadata = w.database.sqlite.query("SELECT * FROM pull_request_metadata").all();
      release();
      await pending;
      if (mode === "unchanged") expect(w.jobs()).toHaveLength(1);
      else {
        expect(w.repositories.captureReviewRequestAuthority("repo-0", 7)).toBe(projection);
        expect(w.database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual(ci);
        expect(w.database.sqlite.query("SELECT * FROM pull_request_metadata").all()).toEqual(metadata);
        expect(w.jobs()).toEqual([]);
      }
      if (mode === "unseeded-withdrawn") {
        w.live.get("widget")!.requested = true;
        await daemon.dispatchWebhook({
          deliveryId: "fresh-after-withdrawal",
          event: "pull_request",
          payload: {
            action: "review_requested",
            number: 7,
            requested_reviewer: { login: "reviewer" },
            repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
            sender: { login: "other" },
            pull_request: {
              number: 7,
              head: { sha: HEAD },
              base: { sha: BASE },
              html_url: "https://github.com/acme/widget/pull/7",
            },
          },
        });
        expect(w.jobs()).toHaveLength(1);
      }
    } finally {
      release();
      await daemon.stop();
      w.close();
    }
  },
  T,
);

test.each(
  (["eligibility", "refresh"] as const).flatMap((stage) =>
    (["live", "replaced", "expired", "pause-resume"] as const).map((mode) => [stage, mode] as const),
  ),
)("pending webhook delayed %s is fenced for %s delivery", async (stage, mode) => {
  const w = await makeWorld(["widget"], { useWebhook: true });
  w.live.get("widget")!.requested = false;
  let entered!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const eligibility = w.control.automaticReviewEligibility!.bind(w.control);
  const refresh = w.control.refreshCi.bind(w.control);
  let held = false;
  let armed = false;
  spyOn(w.control, "automaticReviewEligibility").mockImplementation(async (...args) => {
    const result = await eligibility(...args);
    if (armed && stage === "eligibility" && !held) {
      held = true;
      entered();
      await wait;
    }
    return result;
  });
  spyOn(w.control, "refreshCi").mockImplementation(async (...args) => {
    const result = await refresh(...args);
    if (armed && stage === "refresh" && !held) {
      held = true;
      entered();
      await wait;
    }
    return result;
  });
  const daemon = w.startDaemon();
  try {
    await daemon.stop.startupReady;
    w.live.get("widget")!.requested = true;
    armed = true;
    const before = {
      ci: w.database.sqlite.query("SELECT * FROM ci_snapshots").all(),
      requests: w.database.sqlite.query("SELECT * FROM review_requests").all(),
      jobs: w.database.sqlite.query("SELECT * FROM review_jobs").all(),
      metadata: w.database.sqlite.query("SELECT * FROM pull_request_metadata").all(),
    };
    const webhook = {
      deliveryId: `pending-${stage}-${mode}`,
      event: "pull_request",
      payload: {
        action: "review_requested",
        number: 7,
        requested_reviewer: { login: "reviewer" },
        repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
        sender: { login: "other" },
        pull_request: {
          number: 7,
          head: { sha: HEAD },
          base: { sha: BASE },
          html_url: "https://github.com/acme/widget/pull/7",
        },
      },
    };
    const pending = daemon.dispatchWebhook(webhook);
    await ready;
    if (mode === "replaced") {
      const receipt = w.database.sqlite
        .query<{ payload_hash: string }, [string]>("SELECT payload_hash FROM webhook_deliveries WHERE delivery_id = ?")
        .get(webhook.deliveryId)!;
      w.database.sqlite
        .query("UPDATE webhook_deliveries SET claim_expires_at = ? WHERE delivery_id = ?")
        .run("2000-01-01T00:00:00.000Z", webhook.deliveryId);
      expect(w.repositories.claimWebhookDelivery("github", webhook.deliveryId, receipt.payload_hash)).not.toBeNull();
    }
    if (mode === "expired")
      w.database.sqlite
        .query("UPDATE webhook_deliveries SET claim_expires_at = ? WHERE delivery_id = ?")
        .run("2000-01-01T00:00:00.000Z", webhook.deliveryId);
    if (mode === "pause-resume") {
      w.repositories.setRepositoryManaged("repo-0", false, 0);
      w.repositories.setRepositoryManaged("repo-0", true, 1);
    }
    release();
    if (mode === "replaced" || mode === "expired") {
      await expect(pending).rejects.toThrow();
      expect(
        w.database.sqlite
          .query<{ state: string }, [string]>("SELECT state FROM webhook_deliveries WHERE delivery_id = ?")
          .get(webhook.deliveryId)?.state,
      ).toBe("CLAIMED");
    } else await pending;
    if (mode === "live") expect(w.jobs()).toHaveLength(1);
    else {
      expect(w.database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual(before.ci);
      expect(w.database.sqlite.query("SELECT * FROM review_requests").all()).toEqual(before.requests);
      expect(w.database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(before.jobs);
      expect(w.database.sqlite.query("SELECT * FROM pull_request_metadata").all()).toEqual(before.metadata);
    }
  } finally {
    release();
    await daemon.stop();
    w.close();
  }
});

test.each(
  (["discovery", "refresh"] as const).flatMap((stage) =>
    (["live", "replaced", "expired", "pause-resume"] as const).map((mode) => [stage, mode] as const),
  ),
)("generic webhook delayed %s is fenced for %s delivery", async (stage, mode) => {
  const w = await makeWorld(["widget"], { useWebhook: true });
  w.live.get("widget")!.requested = false;
  let first = true;
  const runtime = {
    ...w.control,
    reconciliationIntervalMs: 600_000,
    automaticReviewEligibility: async (
      ...args: Parameters<NonNullable<typeof w.control.automaticReviewEligibility>>
    ) => {
      if (first) {
        first = false;
        return { requested: false, requestEpoch: "" };
      }
      return w.control.automaticReviewEligibility!(...args);
    },
  };
  const daemon = startDaemonReviewPaths(
    w.repositories,
    runtime,
    createReviewIngress(w.repositories, runtime, gjcReviewPolicyDigest()),
    gjcReviewPolicyDigest(),
  );
  let entered!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    await daemon.stop.startupReady;
    w.live.get("widget")!.requested = true;
    const original = w.gateway.getPullRequest.bind(w.gateway);
    const refresh = runtime.refreshCi.bind(runtime);
    const headCapture = spyOn(w.repositories, "captureDashboardHeadRead");
    const headCommit = spyOn(w.repositories, "commitDashboardHeadRead");
    const heads = () => w.database.sqlite.query("SELECT * FROM dashboard_current_heads").all();
    const headsBefore = heads();
    let held = false;
    spyOn(w.gateway, "getPullRequest").mockImplementation(async (...args) => {
      if (stage === "discovery" && !held) {
        held = true;
        entered();
        await wait;
      }
      return original(...args);
    });
    spyOn(runtime, "refreshCi").mockImplementation(async (...args) => {
      const result = await refresh(...args);
      if (stage === "refresh" && !held) {
        held = true;
        entered();
        await wait;
      }
      return result;
    });
    const before = {
      ci: w.database.sqlite.query("SELECT * FROM ci_snapshots").all(),
      requests: w.database.sqlite.query("SELECT * FROM review_requests").all(),
      jobs: w.database.sqlite.query("SELECT * FROM review_jobs").all(),
      metadata: w.database.sqlite.query("SELECT * FROM pull_request_metadata").all(),
      descriptions: w.database.sqlite.query("SELECT * FROM review_description_snapshots").all(),
    };
    const webhook = {
      deliveryId: `generic-${mode}`,
      event: "pull_request",
      payload: {
        action: "opened",
        number: 7,
        repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
        sender: { login: "other" },
        pull_request: {
          number: 7,
          head: { sha: HEAD },
          base: { sha: BASE },
          html_url: "https://github.com/acme/widget/pull/7",
        },
      },
    };
    const pending = daemon.dispatchWebhook(webhook);
    await ready;
    if (mode === "replaced") {
      const receipt = w.database.sqlite
        .query<{ payload_hash: string }, [string]>("SELECT payload_hash FROM webhook_deliveries WHERE delivery_id = ?")
        .get(webhook.deliveryId)!;
      w.database.sqlite
        .query("UPDATE webhook_deliveries SET claim_expires_at = ? WHERE delivery_id = ?")
        .run("2000-01-01T00:00:00.000Z", webhook.deliveryId);
      expect(w.repositories.claimWebhookDelivery("github", webhook.deliveryId, receipt.payload_hash)).not.toBeNull();
    }
    if (mode === "expired")
      w.database.sqlite
        .query("UPDATE webhook_deliveries SET claim_expires_at = ? WHERE delivery_id = ?")
        .run("2000-01-01T00:00:00.000Z", webhook.deliveryId);
    if (mode === "pause-resume") {
      w.repositories.setRepositoryManaged("repo-0", false, 0);
      w.repositories.setRepositoryManaged("repo-0", true, 1);
    }
    release();
    if (mode === "replaced" || mode === "expired") {
      await expect(pending).rejects.toThrow();
      expect(
        w.database.sqlite
          .query<{ state: string }, [string]>("SELECT state FROM webhook_deliveries WHERE delivery_id = ?")
          .get(webhook.deliveryId)?.state,
      ).toBe("CLAIMED");
    } else await pending;
    if (mode === "live") expect(w.jobs()).toHaveLength(1);
    else {
      expect(w.database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual(before.ci);
      expect(w.database.sqlite.query("SELECT * FROM review_requests").all()).toEqual(before.requests);
      expect(w.database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(before.jobs);
      expect(w.database.sqlite.query("SELECT * FROM pull_request_metadata").all()).toEqual(before.metadata);
      expect(w.database.sqlite.query("SELECT * FROM review_description_snapshots").all()).toEqual(before.descriptions);
      expect(headCapture).not.toHaveBeenCalled();
      expect(headCommit).not.toHaveBeenCalled();
      expect(heads()).toEqual(headsBefore);
    }
  } finally {
    release();
    await daemon.stop();
    w.close();
  }
});

test.each([
  "heartbeat",
  "ack",
] as const)("webhook %s cannot use a lease that expires while blocked on the writer", async (operation) => {
  const directory = mkdtempSync(join(tmpdir(), "parang-webhook-lease-"));
  const path = join(directory, "state.sqlite");
  const ready = join(directory, "ready");
  const release = join(directory, "release");
  const database = new ParangDatabase(path);
  const repositories = new Repositories(database);
  const token = repositories.claimWebhookDelivery("github", `blocked-${operation}`, "hash", 60_000)!;
  const expiry = new Date(Date.now() + 1500).toISOString();
  database.sqlite
    .query("UPDATE webhook_deliveries SET claim_expires_at = ? WHERE delivery_id = ?")
    .run(expiry, `blocked-${operation}`);
  const writer = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import { Database } from "bun:sqlite";
    import { existsSync, writeFileSync } from "node:fs";
    const db = new Database(process.env.DB);
    db.exec("BEGIN IMMEDIATE");
    writeFileSync(process.env.READY, "ready");
    while (!existsSync(process.env.RELEASE)) await Bun.sleep(5);
    while (Date.now() <= Date.parse(process.env.EXPIRY) + 50) await Bun.sleep(5);
    db.exec("COMMIT"); db.close();
  `,
    ],
    {
      env: { ...process.env, DB: path, READY: ready, RELEASE: release, EXPIRY: expiry },
      stdout: "ignore",
      stderr: "inherit",
    },
  );
  try {
    expect(await until(() => existsSync(ready))).toBeTrue();
    expect(Date.now()).toBeLessThan(Date.parse(expiry));
    writeFileSync(release, "release");
    expect(() =>
      operation === "heartbeat"
        ? repositories.heartbeatWebhookDeliveryClaim(`blocked-${operation}`, token)
        : repositories.markWebhookProcessed(`blocked-${operation}`, token),
    ).toThrow();
    expect(await writer.exited).toBe(0);
    expect(
      database.sqlite
        .query("SELECT state, claim_token, claim_expires_at FROM webhook_deliveries WHERE delivery_id = ?")
        .get(`blocked-${operation}`),
    ).toEqual({ state: "CLAIMED", claim_token: token, claim_expires_at: expiry });
  } finally {
    writer.kill();
    await writer.exited;
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each(
  (["eligibility", "refresh"] as const).flatMap((stage) =>
    (["live", "replaced"] as const).map((owner) => [stage, owner] as const),
  ),
)("review webhook %s failure fences queued CI only for %s claim", async (stage, owner) => {
  const w = await makeWorld(["widget"], { useWebhook: true });
  const daemon = w.startDaemon();
  try {
    await daemon.stop.startupReady;
    expect(w.jobs()).toHaveLength(1);
    w.live.get("widget")!.requested = false;
    w.live.get("widget")!.authorLogin = "reviewer";
    const original = w.gateway.getCoherentPullRequestObservation!.bind(w.gateway);
    let calls = 0;
    spyOn(w.gateway, "getCoherentPullRequestObservation").mockImplementation(async (...args) => {
      calls++;
      if (calls === (stage === "eligibility" ? 1 : 2)) {
        if (owner === "replaced")
          w.database.sqlite
            .query("UPDATE webhook_deliveries SET claim_token = ? WHERE delivery_id = ?")
            .run("replacement", `failure-${stage}`);
        throw new Error("coherent read failed");
      }
      return original(...args);
    });
    const before = {
      jobs: w.database.sqlite.query("SELECT * FROM review_jobs").all(),
      ci: w.database.sqlite.query("SELECT * FROM ci_snapshots").all(),
      requests: w.database.sqlite.query("SELECT * FROM review_requests").all(),
      coverage: w.database.sqlite.query("SELECT * FROM completed_review_snapshots").all(),
      metadata: w.database.sqlite.query("SELECT * FROM pull_request_metadata").all(),
    };
    await expect(
      daemon.dispatchWebhook({
        deliveryId: `failure-${stage}`,
        event: "pull_request_review",
        payload: {
          action: "submitted",
          number: 7,
          repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
          sender: { login: "other" },
          review: { commit_id: HEAD },
          pull_request: {
            number: 7,
            head: { sha: HEAD },
            base: { sha: BASE },
            html_url: "https://github.com/acme/widget/pull/7",
          },
        },
      }),
    ).rejects.toThrow();
    expect(calls).toBe(stage === "eligibility" ? 1 : 2);
    expect(w.database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(before.jobs);
    if (owner === "replaced") expect(w.database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual(before.ci);
    else expect(w.database.sqlite.query("SELECT * FROM ci_snapshots").all()).not.toEqual(before.ci);
    expect(w.database.sqlite.query("SELECT * FROM review_requests").all()).toEqual(before.requests);
    expect(w.database.sqlite.query("SELECT * FROM completed_review_snapshots").all()).toEqual(before.coverage);
    expect(w.database.sqlite.query("SELECT * FROM pull_request_metadata").all()).toEqual(before.metadata);
  } finally {
    await daemon.stop();
    w.close();
  }
});

test.each([
  "eligibility",
  "refresh",
] as const)("review webhook %s failure across pause-resume settles its original delivery", async (stage) => {
  const w = await makeWorld(["widget"], { useWebhook: true });
  const daemon = w.startDaemon();
  try {
    await daemon.stop.startupReady;
    w.live.get("widget")!.requested = false;
    w.live.get("widget")!.authorLogin = "reviewer";
    const original = w.gateway.getCoherentPullRequestObservation!.bind(w.gateway);
    let calls = 0;
    spyOn(w.gateway, "getCoherentPullRequestObservation").mockImplementation(async (...args) => {
      if (++calls === (stage === "eligibility" ? 1 : 2)) {
        w.repositories.setRepositoryManaged("repo-0", false, 0);
        w.repositories.setRepositoryManaged("repo-0", true, 1);
        throw new Error("read failed across management change");
      }
      return original(...args);
    });
    const webhook = {
      deliveryId: `aba-failure-${stage}`,
      event: "pull_request_review",
      payload: {
        action: "submitted",
        number: 7,
        repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
        sender: { login: "other" },
        review: { commit_id: HEAD },
        pull_request: {
          number: 7,
          head: { sha: HEAD },
          base: { sha: BASE },
          html_url: "https://github.com/acme/widget/pull/7",
        },
      },
    };
    const ci = w.database.sqlite.query("SELECT * FROM ci_snapshots").all();
    await daemon.dispatchWebhook(webhook);
    expect(
      w.database.sqlite
        .query("SELECT state, claim_token FROM webhook_deliveries WHERE delivery_id = ?")
        .get(webhook.deliveryId),
    ).toEqual({ state: "PROCESSED", claim_token: null });
    expect(w.database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual(ci);
    w.database.sqlite
      .query("UPDATE webhook_deliveries SET claim_expires_at = ? WHERE delivery_id = ?")
      .run("2000-01-01T00:00:00.000Z", webhook.deliveryId);
    await daemon.dispatchWebhook(webhook);
    expect(calls).toBe(stage === "eligibility" ? 1 : 2);
    expect(w.database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual(ci);
  } finally {
    await daemon.stop();
    w.close();
  }
});

test.each([
  "approval",
  "failure",
] as const)("review webhook retains ordinary %s CI metadata and author", async (mode) => {
  const w = await makeWorld(["widget"], { useWebhook: true });
  w.live.get("widget")!.requested = false;
  const daemon = w.startDaemon();
  try {
    await daemon.stop.startupReady;
    const live = w.live.get("widget")!;
    live.authorLogin = "reviewer";
    live.ciApprovalWaiting = mode === "approval";
    live.checks = mode === "approval" ? ciRollupChecks<Check>("EXPECTED", []) : FAILED_BUILD;
    await daemon.dispatchWebhook({
      deliveryId: `metadata-${mode}`,
      event: "pull_request_review",
      payload: {
        action: "submitted",
        number: 7,
        repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
        sender: { login: "other" },
        review: { commit_id: HEAD },
        pull_request: {
          number: 7,
          head: { sha: HEAD },
          base: { sha: BASE },
          html_url: "https://github.com/acme/widget/pull/7",
        },
      },
    });
    const row = w.database.sqlite
      .query<{ ci_approval_waiting: number; failed_checks_json: string | null }, []>(
        "SELECT ci_approval_waiting, failed_checks_json FROM ci_snapshots ORDER BY rowid DESC LIMIT 1",
      )
      .get()!;
    expect(row.ci_approval_waiting).toBe(mode === "approval" ? 1 : 0);
    expect(row.failed_checks_json === null ? null : JSON.parse(row.failed_checks_json)).toEqual(
      mode === "failure" ? { names: ["broken build"], total: 1 } : null,
    );
    expect(
      w.database.sqlite
        .query("SELECT author_login FROM pull_request_metadata WHERE repository_id = ? AND pull_request_number = ?")
        .get("repo-0", 7),
    ).toEqual({ author_login: "reviewer" });
  } finally {
    await daemon.stop();
    w.close();
  }
});

test("review webhook retains ordinary waiting mergeability display", async () => {
  const w = await makeWorld(["widget"], { useWebhook: true });
  w.live.get("widget")!.checks = RUNNING;
  const daemon = w.startDaemon();
  try {
    await daemon.stop.startupReady;
    expect(w.repositories.captureWaitingMergeabilityAuthority("repo-0", 7, HEAD)).toBeDefined();
    w.live.get("widget")!.mergeable = "CONFLICTING";
    await daemon.dispatchWebhook({
      deliveryId: "review-display",
      event: "pull_request_review",
      payload: {
        action: "submitted",
        number: 7,
        repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
        sender: { login: "other" },
        review: { commit_id: HEAD },
        pull_request: {
          number: 7,
          head: { sha: HEAD },
          base: { sha: BASE },
          html_url: "https://github.com/acme/widget/pull/7",
        },
      },
    });
    expect(w.repositories.dashboardStatus().cards.find((card) => card.pullRequestNumber === 7)?.kind).toBe(
      "CONFLICTING",
    );
  } finally {
    await daemon.stop();
    w.close();
  }
});

test.each([
  "submitted",
  "dismissed",
] as const)("review %s wakes authenticated self-review without an assignment", async (action) => {
  const w = await makeWorld(["widget"], { useWebhook: true });
  w.live.get("widget")!.requested = false;
  const daemon = w.startDaemon();
  try {
    await daemon.stop.startupReady;
    w.live.get("widget")!.authorLogin = "reviewer";
    const webhook = {
      deliveryId: `self-review-${action}`,
      event: "pull_request_review",
      payload: {
        action,
        number: 7,
        repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
        sender: { login: "other" },
        review: { commit_id: HEAD },
        pull_request: {
          number: 7,
          head: { sha: HEAD },
          base: { sha: BASE },
          html_url: "https://github.com/acme/widget/pull/7",
        },
      },
    };
    await daemon.dispatchWebhook(webhook);
    const job = w.repositories.getActiveReviewJobForHead("repo-0", 7, HEAD);
    const projection = w.repositories.listOpenReviewRequests("repo-0")[0];
    expect(job).toMatchObject({
      requestAuthority: "auto_self",
      requestEpoch: makeAutoSelfReviewEpoch({
        host: "github.com",
        userId: "101",
        repositoryId: "repo-0",
        pullRequestNumber: 7,
        headSha: HEAD,
      }),
      state: "QUEUED",
    });
    expect(projection?.requestEpoch).toBe(job?.requestEpoch);
    expect(projection).toMatchObject({
      requestAuthority: "auto_self",
      autoSelfReviewUserId: "101",
      autoSelfReviewHost: "github.com",
    });
    await daemon.dispatchWebhook(webhook);
    expect(w.jobs()).toHaveLength(1);
  } finally {
    await daemon.stop();
    w.close();
  }
});

test.each([
  "paused",
  "revoked",
  "author-changed",
  "pause-resume",
  "head-moved",
  "base-moved",
  "claim-expired",
  "claim-replaced",
] as const)(
  "review webhook does not admit self authority when %s",
  async (mode) => {
    const w = await makeWorld(["widget"], { useWebhook: true });
    w.live.get("widget")!.requested = false;
    const originalRefresh = w.control.refreshCi.bind(w.control);
    let armed = false;
    spyOn(w.control, "refreshCi").mockImplementation(async (...args) => {
      const observation = await originalRefresh(...args);
      if (armed) {
        armed = false;
        if (mode === "revoked")
          w.repositories.upsertRepository({ ...w.repositories.getRepository("repo-0")!, autoSelfReview: false });
        if (mode === "pause-resume") {
          w.repositories.setRepositoryManaged("repo-0", false, 0);
          w.repositories.setRepositoryManaged("repo-0", true, 1);
        }
        if (mode === "author-changed") w.live.get("widget")!.authorLogin = "someone-else";
        if (mode === "head-moved") w.live.get("widget")!.headSha = "c".repeat(40);
        if (mode === "base-moved") {
          w.live.get("widget")!.baseSha = "c".repeat(40);
          w.live.get("widget")!.listedBaseSha = "c".repeat(40);
        }
        if (mode === "claim-expired")
          w.database.sqlite
            .query("UPDATE webhook_deliveries SET claim_expires_at = ? WHERE delivery_id = ?")
            .run("2000-01-01T00:00:00.000Z", `self-${mode}`);
        if (mode === "claim-replaced")
          w.database.sqlite
            .query("UPDATE webhook_deliveries SET claim_token = ? WHERE delivery_id = ?")
            .run("replacement", `self-${mode}`);
      }
      return observation;
    });
    const daemon = w.startDaemon();
    try {
      await daemon.stop.startupReady;
      w.live.get("widget")!.authorLogin = "reviewer";
      if (mode === "paused") w.repositories.setRepositoryManaged("repo-0", false, 0);
      armed = true;
      const cursor = w.repositories.captureCiObservationCursor("repo-0", 7);
      const webhook = {
        deliveryId: `self-${mode}`,
        event: "pull_request_review",
        payload: {
          action: "submitted",
          number: 7,
          repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
          sender: { login: "other" },
          review: { commit_id: HEAD },
          pull_request: {
            number: 7,
            head: { sha: HEAD },
            base: { sha: BASE },
            html_url: "https://github.com/acme/widget/pull/7",
          },
        },
      };
      if (mode === "claim-expired" || mode === "claim-replaced")
        await expect(daemon.dispatchWebhook(webhook)).rejects.toThrow();
      else await daemon.dispatchWebhook(webhook);
      expect(w.jobs()).toEqual([]);
      expect(w.repositories.listOpenReviewRequests("repo-0")).toEqual([]);
      expect(w.repositories.captureCiObservationCursor("repo-0", 7)).toBe(cursor);
      if (mode === "claim-expired" || mode === "claim-replaced") {
        const delivery = w.database.sqlite
          .query<{ state: string; claim_token: string }, [string]>(
            "SELECT state, claim_token FROM webhook_deliveries WHERE delivery_id = ?",
          )
          .get(`self-${mode}`);
        expect(delivery?.state).toBe("CLAIMED");
        if (mode === "claim-replaced") expect(delivery?.claim_token).toBe("replacement");
      }
    } finally {
      await daemon.stop();
      w.close();
    }
  },
  T,
);

test.each(["live", "claim-expired", "claim-replaced", "pause-resume"] as const)(
  "review webhook retains authenticated self coverage only with %s authority",
  async (mode) => {
    const w = await makeWorld(["widget"], { useWebhook: true });
    w.live.get("widget")!.requested = false;
    let armed = false;
    spyOn(w.gateway, "getPullRequestReviews").mockImplementation(async () => {
      if (!armed) return [];
      armed = false;
      if (mode === "claim-replaced")
        w.database.sqlite
          .query("UPDATE webhook_deliveries SET claim_token = ? WHERE delivery_id = ?")
          .run("replacement", `coverage-${mode}`);
      if (mode === "claim-expired")
        w.database.sqlite
          .query("UPDATE webhook_deliveries SET claim_expires_at = ? WHERE delivery_id = ?")
          .run("2000-01-01T00:00:00.000Z", `coverage-${mode}`);
      if (mode === "pause-resume") {
        w.repositories.setRepositoryManaged("repo-0", false, 0);
        w.repositories.setRepositoryManaged("repo-0", true, 1);
      }
      return [
        {
          id: 301,
          login: "reviewer",
          commitId: HEAD,
          state: "COMMENTED",
          submittedAt: "2026-09-03T00:00:00Z",
          body: `Reviewed the exact remote head: \`${HEAD}\`\n<!-- parang:pub.v2:${"a".repeat(64)} -->`,
        },
      ];
    });
    const daemon = w.startDaemon();
    try {
      await daemon.stop.startupReady;
      w.live.get("widget")!.authorLogin = "reviewer";
      armed = true;
      const cursor = w.repositories.captureCiObservationCursor("repo-0", 7);
      const webhook = {
        deliveryId: `coverage-${mode}`,
        event: "pull_request_review",
        payload: {
          action: "submitted",
          number: 7,
          repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
          sender: { login: "other" },
          review: { commit_id: HEAD },
          pull_request: {
            number: 7,
            head: { sha: HEAD },
            base: { sha: BASE },
            html_url: "https://github.com/acme/widget/pull/7",
          },
        },
      };
      if (mode === "claim-replaced" || mode === "claim-expired")
        await expect(daemon.dispatchWebhook(webhook)).rejects.toThrow();
      else await daemon.dispatchWebhook(webhook);
      expect(w.repositories.hasAutoSelfReviewCoverage("repo-0", 7, HEAD, { host: "github.com", userId: "101" })).toBe(
        mode === "live",
      );
      expect(w.repositories.listOpenCompletedReviewSnapshots()).toHaveLength(mode === "live" ? 1 : 0);
      expect(w.repositories.captureCiObservationCursor("repo-0", 7)).toBe(cursor);
      expect(w.repositories.listOpenReviewRequests("repo-0")).toEqual([]);
      expect(w.jobs()).toEqual([]);
    } finally {
      await daemon.stop();
      w.close();
    }
  },
  T,
);

test.each([false, true])("self-review coverage respects discovery management revision (pause=%s)", async (pause) => {
  const w = await makeWorld(["widget"]);
  w.live.get("widget")!.requested = false;
  w.live.get("widget")!.authorLogin = "reviewer";
  let start!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    start = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  spyOn(w.gateway, "getPullRequestReviews").mockImplementation(async () => {
    start();
    await wait;
    return [
      {
        id: 301,
        login: "reviewer",
        commitId: HEAD,
        state: "COMMENTED",
        submittedAt: "2026-09-03T00:00:00Z",
        body: `Reviewed the exact remote head: \`${HEAD}\`\n<!-- parang:pub.v2:${"a".repeat(64)} -->`,
      },
    ];
  });
  try {
    const repo = policyRepository(w.repositories.getRepository("repo-0")!);
    const discovery = w.control.discoverOpenPullRequests!(repo);
    await entered;
    if (pause) {
      w.repositories.setRepositoryManaged("repo-0", false, 0);
      w.repositories.setRepositoryManaged("repo-0", true, 1);
    }
    release();
    await discovery;
    expect(w.repositories.hasAutoSelfReviewCoverage("repo-0", 7, HEAD, { host: "github.com", userId: "101" })).toBe(
      !pause,
    );
    expect(w.repositories.listOpenCompletedReviewSnapshots()).toHaveLength(pause ? 0 : 1);
  } finally {
    w.close();
  }
});

test(
  "a review_requested webhook with passed CI admits exactly one review without waiting for a poll",
  async () => {
    const w = await makeWorld(["widget"], { useWebhook: true });
    try {
      w.live.get("widget")!.requested = false;
      const daemon = w.startDaemon();
      try {
        await daemon.stop.startupReady;
        expect(w.jobs()).toEqual([]);
        w.live.get("widget")!.requested = true;
        await daemon.dispatchWebhook({
          deliveryId: "requested-1",
          event: "pull_request",
          payload: {
            action: "review_requested",
            number: 7,
            repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
            sender: { login: "contributor" },
            requested_reviewer: { login: "reviewer" },
            pull_request: {
              number: 7,
              head: { sha: HEAD },
              base: { sha: BASE },
              html_url: "https://github.com/acme/widget/pull/7",
            },
          },
        } as never);
        expect(w.jobs()).toEqual([{ repository_id: "repo-0", state: "QUEUED" }]);
      } finally {
        await daemon.stop();
      }
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "self-authored discovery carries automatic authority through running CI and a passed check webhook",
  async () => {
    const w = await makeWorld(["widget"], { useWebhook: true });
    w.live.get("widget")!.requested = false;
    w.live.get("widget")!.authorLogin = "reviewer";
    w.live.get("widget")!.checks = RUNNING;
    const daemon = w.startDaemon();
    try {
      await daemon.stop.startupReady;
      expect(w.jobs()).toEqual([]);
      const projected = w.repositories.listOpenReviewRequests("repo-0")[0]!;
      expect(projected).toMatchObject({
        requestAuthority: "auto_self",
        autoSelfReviewUserId: "101",
        autoSelfReviewHost: "github.com",
      });
      expect(Number.isFinite(Date.parse(projected.requestEpoch!))).toBeTrue();
      w.live.get("widget")!.checks = PASSED;
      await daemon.dispatchWebhook({
        deliveryId: "self-ci-passed",
        event: "check_run",
        payload: {
          action: "completed",
          repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
          check_run: { head_sha: HEAD },
        },
      } as never);
      expect(await until(() => w.jobs().length === 1)).toBeTrue();
      expect(w.repositories.getActiveReviewJobForHead("repo-0", 7, HEAD)).toMatchObject({
        requestAuthority: "auto_self",
        requestEpoch: projected.requestEpoch,
        state: "QUEUED",
      });
      expect(w.diagnostics).toEqual([]);
    } finally {
      await daemon.stop();
      w.close();
    }
  },
  T,
);

test(
  "auto scheduling OFF preserves admitted self authority, epoch and claim while CI still refreshes",
  async () => {
    const w = await makeWorld(["widget"]);
    try {
      w.live.get("widget")!.requested = false;
      w.live.get("widget")!.authorLogin = "reviewer";
      await w.controlPass();
      const before = w.repositories.getActiveReviewJobForHead("repo-0", 7, HEAD)!;
      expect(before).toMatchObject({ requestAuthority: "auto_self", state: "QUEUED" });
      expect((await w.cli(["repo", "update", "repo-0", "--auto-self-review", "false"])).exit).toBe(0);
      await w.controlPass();
      expect(w.repositories.getActiveReviewJobForHead("repo-0", 7, HEAD)).toEqual(before);
      expect(w.repositories.listOpenReviewRequests("repo-0")).toMatchObject([
        {
          headSha: HEAD,
          requestAuthority: "auto_self",
          requestEpoch: before.requestEpoch,
          autoSelfReviewUserId: "101",
          autoSelfReviewHost: "github.com",
        },
      ]);
      markLocalReady(w.repositories);
      const claimed = w.repositories.claimNextReviewJob();
      expect(claimed).toMatchObject({
        id: before.id,
        requestAuthority: "auto_self",
        requestEpoch: before.requestEpoch,
        state: "RUNNING",
      });
      w.live.get("widget")!.checks = RUNNING;
      await w.controlPass();
      expect(w.repositories.getActiveReviewJobForHead("repo-0", 7, HEAD)).toMatchObject({
        id: before.id,
        requestAuthority: "auto_self",
        requestEpoch: before.requestEpoch,
        state: "RUNNING",
      });
      // The active-head projection deliberately omits the lease token; inspect
      // its durable owner to prove scheduling OFF did not revoke the claim.
      expect(w.database.sqlite.query("SELECT claim_token FROM review_jobs WHERE id = ?").get(before.id)).toEqual({
        claim_token: claimed!.claimToken,
      });
      expect(
        w.database.sqlite.query("SELECT status, running FROM ci_snapshots WHERE repository_id = 'repo-0'").get(),
      ).toEqual({ status: "PENDING", running: 1 });
      expect(w.diagnostics).toEqual([]);
    } finally {
      w.close();
    }
  },
  T,
);

for (const state of ["QUEUED", "RUNNING", "RETRY"] as const) {
  test(
    `OFF discovery preserves admitted ${state} self work through canonical identity recovery`,
    async () => {
      const w = await makeWorld(["widget", "fresh"], { reviewConfigId: "0".repeat(64) });
      try {
        for (const live of w.live.values()) {
          live.requested = false;
          live.authorLogin = "reviewer";
        }
        w.live.get("fresh")!.checks = RUNNING;
        await w.controlPass();
        const admitted = w.repositories.getActiveReviewJobForHead("repo-0", 7, HEAD)!;
        expect(admitted).toMatchObject({ requestAuthority: "auto_self", state: "QUEUED" });
        if (state !== "QUEUED") markLocalReady(w.repositories);
        const claimed = state === "QUEUED" ? undefined : w.repositories.claimNextReviewJob();
        if (state !== "QUEUED" && !claimed?.claimToken) throw new Error("expected admitted self claim");
        if (state === "RETRY") expect(deferClaimedReview(w.repositories, claimed!)).toBeTrue();
        const before = w.repositories.getActiveReviewJobForHead("repo-0", 7, HEAD)!;
        const projected = w.repositories.listOpenReviewRequests("repo-0")[0]!;
        for (const repository of w.repositories.listRepositories())
          w.repositories.upsertRepository({ ...repository, autoSelfReview: false });
        w.live.get("fresh")!.checks = PASSED;

        // The real lifecycle must retain the projection before canonical startup recovery.
        await w.controlPass();
        expect(w.repositories.getActiveReviewJobForHead("repo-0", 7, HEAD)).toEqual(before);
        expect(w.repositories.listOpenReviewRequests("repo-0")).toEqual([
          { ...projected, observedAt: expect.any(String) },
        ]);
        expect(w.repositories.listOpenReviewRequests("repo-1")).toEqual([]);
        expect(w.repositories.getActiveReviewJobForHead("repo-1", 7, HEAD)).toBeUndefined();
        expect(
          await w.control.automaticReviewEligibility!(
            policyRepository(w.repositories.getRepository("repo-1")!),
            7,
            HEAD,
          ),
        ).toMatchObject({ requested: false });

        const repository = w.repositories.getRepository("repo-0")!;
        const canonical = policyReviewConfigId(repository, "github.com");
        expect(
          w.repositories.reconcileRepositoryPolicy("repo-0", canonical, gjcReviewPolicyDigest(), "github.com"),
        ).toBeTrue();
        const replacement = w.repositories.getActiveReviewJobForHead("repo-0", 7, HEAD)!;
        expect(replacement).toMatchObject({
          state: "QUEUED",
          headSha: HEAD,
          baseSha: BASE,
          requestAuthority: "auto_self",
          requestEpoch: before.requestEpoch,
          reviewConfigId: canonical,
          policyDigest: before.policyDigest,
          ciFingerprint: before.ciFingerprint,
          observedDescriptionDigest: before.observedDescriptionDigest,
          projectionDigest: before.projectionDigest,
        });
        expect(replacement.id).not.toBe(before.id);
        expect(replacement.evidenceEpoch).not.toBe(before.evidenceEpoch);
        expect(w.repositories.listOpenReviewRequests("repo-0")[0]).toMatchObject({
          requestAuthority: "auto_self",
          requestEpoch: before.requestEpoch,
          autoSelfReviewUserId: "101",
          autoSelfReviewHost: "github.com",
        });
        if (state === "RUNNING")
          expect(w.repositories.heartbeatReviewJob(claimed!.id, claimed!.claimToken!)).toBe("revoked");
        await w.controlPass();
        markLocalReady(w.repositories);
        const running = w.repositories.claimNextReviewJob();
        expect(running).toMatchObject({
          id: replacement.id,
          state: "RUNNING",
          requestAuthority: "auto_self",
          requestEpoch: before.requestEpoch,
          evidenceEpoch: replacement.evidenceEpoch,
        });
        expect(w.jobs()).toEqual([
          { repository_id: "repo-0", state: "CANCELLED" },
          { repository_id: "repo-0", state: "RUNNING" },
        ]);
        expect(w.diagnostics).toEqual([]);
      } finally {
        w.close();
      }
    },
    T,
  );
}

for (const unsafe of [
  "new_head",
  "base",
  "author",
  "host",
  "closed",
  "draft",
  "disabled",
  "unlisted",
  "principal",
  "description",
  "ci",
] as const) {
  test(
    `OFF discovery continuation rejects ${unsafe} instead of admitting fresh self work`,
    async () => {
      const w = await makeWorld(["widget"]);
      try {
        const live = w.live.get("widget")!;
        live.requested = false;
        live.authorLogin = "reviewer";
        await w.controlPass();
        const admitted = w.repositories.getActiveReviewJobForHead("repo-0", 7, HEAD)!;
        const repository = w.repositories.getRepository("repo-0")!;
        w.repositories.upsertRepository({ ...repository, autoSelfReview: false });
        if (unsafe === "new_head") live.headSha = "f".repeat(40);
        if (unsafe === "base") live.listedBaseSha = "f".repeat(40);
        if (unsafe === "author") {
          live.listedAuthorLogin = "reviewer";
          live.authorLogin = "contributor";
        }
        if (unsafe === "host")
          w.database.sqlite
            .query("UPDATE repositories SET github_host = ? WHERE id = ?")
            .run("github.example", "repo-0");
        if (unsafe === "closed") live.pullRequestState = "CLOSED";
        if (unsafe === "draft") live.draft = true;
        if (unsafe === "disabled")
          w.repositories.upsertRepository({ ...repository, autoSelfReview: false, enabled: false });
        if (unsafe === "unlisted") w.repositories.removeRepository("repo-0");
        if (unsafe === "principal")
          w.database.sqlite
            .query("UPDATE review_jobs SET request_epoch = ? WHERE id = ?")
            .run("wrong-principal", admitted.id);
        if (unsafe === "description") live.coherentFail = new CoherentPullRequestObservationError("description_drift");
        if (unsafe === "ci") live.ciFail = new Error("CI evidence unavailable");
        if (unsafe === "description" || unsafe === "ci")
          await expect(w.control.discoverOpenPullRequests!(policyRepository(repository))).rejects.toThrow();
        else expect(await w.control.discoverOpenPullRequests!(policyRepository(repository))).toEqual([]);
        if (unsafe === "new_head")
          expect(
            await w.control.automaticReviewEligibility!(policyRepository(repository), 7, live.headSha!),
          ).toMatchObject({
            requested: false,
          });
        expect(w.jobs()).toHaveLength(1);
        expect(w.repositories.getActiveReviewJobForHead("repo-0", 7, live.headSha ?? HEAD)?.id).toBe(
          unsafe === "new_head" ? undefined : admitted.id,
        );
      } finally {
        w.close();
      }
    },
    T,
  );
}

test(
  "assignment withdrawal retains an independent self projection and never changes its admitted authority",
  async () => {
    const w = await makeWorld(["widget"], { useWebhook: true });
    w.live.get("widget")!.requested = false;
    w.live.get("widget")!.authorLogin = "reviewer";
    const daemon = w.startDaemon();
    try {
      await daemon.stop.startupReady;
      const before = w.repositories.listOpenReviewRequests("repo-0")[0]!;
      const admitted = w.repositories.getActiveReviewJobForHead("repo-0", 7, HEAD)!;
      await daemon.dispatchWebhook({
        deliveryId: "self-assignment-withdrawal",
        event: "pull_request",
        payload: {
          action: "review_request_removed",
          requested_reviewer: { login: "reviewer" },
          repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
          pull_request: { number: 7, head: { sha: HEAD } },
        },
      } as never);
      expect(w.repositories.listOpenReviewRequests("repo-0")[0]).toMatchObject({
        requestAuthority: "auto_self",
        requestEpoch: before.requestEpoch,
        autoSelfReviewUserId: "101",
        autoSelfReviewHost: "github.com",
      });
      expect(w.repositories.getActiveReviewJobForHead("repo-0", 7, HEAD)).toEqual(admitted);
      expect(w.jobs()).toHaveLength(1);
    } finally {
      await daemon.stop();
      w.close();
    }
  },
  T,
);

test(
  "description edits retain automatic self authority and deterministic epoch",
  async () => {
    const w = await makeWorld(["widget"], { useWebhook: true });
    w.live.get("widget")!.requested = false;
    w.live.get("widget")!.authorLogin = "reviewer";
    const daemon = w.startDaemon();
    try {
      await daemon.stop.startupReady;
      const before = w.repositories.getActiveReviewJobForHead("repo-0", 7, HEAD)!;
      w.live.get("widget")!.body = "Updated authenticated intent";
      await daemon.dispatchWebhook({
        deliveryId: "self-description-edited",
        event: "pull_request",
        payload: {
          action: "edited",
          repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
          pull_request: { number: 7, head: { sha: HEAD }, body: "Untrusted webhook body" },
        },
      } as never);
      const after = w.repositories.getActiveReviewJobForHead("repo-0", 7, HEAD)!;
      expect(after).toMatchObject({
        requestAuthority: "auto_self",
        requestEpoch: before.requestEpoch,
        state: "QUEUED",
      });
      expect(after.observedDescriptionDigest).toBe(
        createDescriptionObservationV1({
          title: "Fixture",
          body: "Updated authenticated intent",
        }).observedDescriptionDigest,
      );
      expect(after.observedDescriptionDigest).not.toBe(before.observedDescriptionDigest);
      expect(w.jobs()).toHaveLength(1);
      expect(w.diagnostics).toEqual([]);
    } finally {
      await daemon.stop();
      w.close();
    }
  },
  T,
);

test(
  "webhook self-author payload cannot authorize a PR whose authenticated author is someone else",
  async () => {
    const w = await makeWorld(["widget"], { useWebhook: true });
    w.live.get("widget")!.requested = false;
    const daemon = w.startDaemon();
    try {
      await daemon.stop.startupReady;
      await daemon.dispatchWebhook({
        deliveryId: "untrusted-self-author",
        event: "pull_request",
        payload: {
          action: "opened",
          repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
          pull_request: { number: 7, head: { sha: HEAD }, user: { login: "reviewer", id: 101 } },
        },
      } as never);
      expect(w.jobs()).toEqual([]);
      expect(w.repositories.listOpenReviewRequests("repo-0")).toEqual([]);
    } finally {
      await daemon.stop();
      w.close();
    }
  },
  T,
);

type Card = {
  repositoryId?: string;
  pullRequestNumber?: number;
  kind?: string;
  tag?: string;
  lane?: string;
  ciActivity?: string;
  ciObservation?: unknown;
};
const requestCard = async (w: Awaited<ReturnType<typeof makeWorld>>): Promise<Card | undefined> =>
  ((await w.http("/dashboard/api/status")) as { cards: Card[] }).cards.find((card) => card.pullRequestNumber === 7);

test(
  "switching automatic reviews off or removing the repository drops its waiting request card; switching on brings it back",
  async () => {
    const w = await makeWorld(["widget"]);
    try {
      w.live.get("widget")!.checks = RUNNING;
      await w.controlPass();
      expect(await requestCard(w)).toMatchObject({
        repositoryId: "repo-0",
        kind: "REQUESTED_AWAITING_CI",
        tag: "REVIEW REQUESTED",
        lane: "Queued",
        ciActivity: "in_progress",
        ciObservation: {
          status: "PENDING",
          running: true,
          rollupState: "PENDING",
          ciEvaluatorVersion: 1,
          policyCurrent: true,
        },
      });
      // A pre-upgrade observation has no v1 activity proof and leaves the request awaiting CI.
      w.repositories.recordCiSnapshot("repo-0", 7, HEAD, "PENDING", undefined, true);
      expect(await requestCard(w)).toMatchObject({
        repositoryId: "repo-0",
        kind: "REQUESTED_AWAITING_CI",
        tag: "REVIEW REQUESTED",
        lane: "Queued",
      });
      expect((await requestCard(w))?.ciActivity).toBeUndefined();
      expect((await requestCard(w))?.ciObservation).toBeUndefined();

      expect((await w.cli(["repo", "update", "repo-0", "--enabled", "false"])).exit).toBe(0);
      await w.controlPass();
      expect(await requestCard(w)).toBeUndefined();

      expect((await w.cli(["repo", "update", "repo-0", "--enabled", "true"])).exit).toBe(0);
      await w.controlPass();
      expect(await requestCard(w)).toMatchObject({
        repositoryId: "repo-0",
        kind: "REQUESTED_AWAITING_CI",
        tag: "REVIEW REQUESTED",
        lane: "Queued",
        ciActivity: "in_progress",
        ciObservation: {
          status: "PENDING",
          running: true,
          rollupState: "PENDING",
          ciEvaluatorVersion: 1,
          policyCurrent: true,
        },
      });
      // A pre-upgrade observation has no v1 activity proof and leaves the request awaiting CI.
      w.repositories.recordCiSnapshot("repo-0", 7, HEAD, "PENDING", undefined, true);
      expect(await requestCard(w)).toMatchObject({
        repositoryId: "repo-0",
        kind: "REQUESTED_AWAITING_CI",
        tag: "REVIEW REQUESTED",
        lane: "Queued",
      });
      expect((await requestCard(w))?.ciActivity).toBeUndefined();
      expect((await requestCard(w))?.ciObservation).toBeUndefined();

      expect((await w.cli(["repo", "remove", "repo-0"])).exit).toBe(0);
      await w.controlPass();
      expect(await requestCard(w)).toBeUndefined();
      expect(w.jobs()).toEqual([]);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a CI failure recorded earlier clears on the next pass of a repository with no pending CI",
  async () => {
    const w = await makeWorld(["widget"]);
    try {
      w.live.get("widget")!.requested = false;
      w.repositories.recordDiscoveryHealth("repo-0", "ci", "rate_limited");
      await w.controlPass();
      const status = (await w.http("/dashboard/api/repositories/status")) as {
        repositories: { id: string; discoveryErrors?: unknown }[];
      };
      expect(status.repositories.find((row) => row.id === "repo-0")?.discoveryErrors).toEqual([]);
    } finally {
      w.close();
    }
  },
  T,
);

const DIAGNOSTIC_PREFIX_LENGTH = 12;
const SECRET_PR_DESCRIPTION = "SECRET_PR_DESCRIPTION_MARKER";
const SECRET_CREDENTIAL = "ghp_SECRETtoken1234567890";
const reconciliationDiagnosticKeys = new Set([
  "component",
  "operation",
  "repositoryId",
  "pullRequestNumber",
  "phase",
  "reason",
  "expectedHeadPrefix",
  "observedHeadPrefix",
  "correlationKey",
  "error",
]);

function expectBoundedReconciliationDiagnostic(event: Record<string, unknown>): void {
  for (const key of Object.keys(event)) expect(reconciliationDiagnosticKeys.has(key)).toBeTrue();
  for (const [key, value] of Object.entries(event)) {
    if (key === "error" || key === "pullRequestNumber" || typeof value !== "string") continue;
    expect(value.length).toBeLessThanOrEqual(128);
  }
  if (event.correlationKey !== undefined) expect(event.correlationKey).toMatch(/^[A-Za-z0-9:._-]{1,64}$/);
  const serialized = JSON.stringify(event);
  expect(serialized).not.toContain(HEAD);
  expect(serialized).not.toContain(SECRET_PR_DESCRIPTION);
  expect(serialized).not.toContain(SECRET_CREDENTIAL);
}

function reconciliationMessage(event: Record<string, unknown>): string {
  return event.error instanceof Error ? event.error.message : String(event.error);
}

function storedProjection(w: Awaited<ReturnType<typeof makeWorld>>) {
  return {
    requests: w.database.sqlite
      .query(
        "SELECT repository_id, pull_request_number, head_sha, request_authority FROM review_requests ORDER BY rowid",
      )
      .all(),
    jobs: w.jobs(),
    snapshots: w.database.sqlite
      .query("SELECT repository_id, pull_request_number, head_sha, status FROM ci_snapshots ORDER BY rowid")
      .all(),
  };
}

test(
  "coherent discovery diagnosis names the exact PR, phase, reason and bounded head prefixes",
  async () => {
    const w = await makeWorld(["widget"]);
    try {
      const live = w.live.get("widget")!;
      live.requested = false;
      live.authorLogin = "reviewer";
      live.checks = RUNNING;
      live.body = SECRET_PR_DESCRIPTION;
      await w.controlPass();
      const before = storedProjection(w);
      const observed = "c".repeat(40);
      w.diagnosticEvents.length = 0;
      w.diagnostics.length = 0;
      spyOn(w.gateway, "getCoherentPullRequestObservation").mockImplementation(
        async (_pr, _expectedHead, _observeChecks, onBaseRead, onHeadRead) => {
          onHeadRead?.(observed);
          onBaseRead?.(BASE);
          throw new CoherentPullRequestObservationError("expected_head_mismatch");
        },
      );
      await w.controlPass();
      const events = w.diagnosticEvents.filter((event) => reconciliationMessage(event).includes("does not match"));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        component: "reconciliation",
        operation: "discovery",
        repositoryId: "repo-0",
        pullRequestNumber: 7,
        phase: "initial_head",
        reason: "expected_head_mismatch",
        expectedHeadPrefix: HEAD.slice(0, DIAGNOSTIC_PREFIX_LENGTH),
        observedHeadPrefix: observed.slice(0, DIAGNOSTIC_PREFIX_LENGTH),
        error: expect.any(Error),
      });
      expectBoundedReconciliationDiagnostic(events[0]!);
      expect(JSON.stringify(events[0])).not.toContain(observed);
      const after = storedProjection(w);
      expect(after.requests).toEqual(before.requests);
      expect(after.jobs).toEqual(before.jobs);
      expect(after.snapshots.every((row) => (row as { head_sha: string }).head_sha === HEAD)).toBeTrue();
      expect(after.snapshots.some((row) => (row as { head_sha: string }).head_sha === observed)).toBeFalse();
      expect(w.diagnostics.some((message) => message.includes("does not match"))).toBeTrue();
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "coherent discovery diagnosis omits an observed head prefix that was never observed",
  async () => {
    const w = await makeWorld(["widget"]);
    try {
      const live = w.live.get("widget")!;
      live.requested = false;
      live.authorLogin = "reviewer";
      live.checks = RUNNING;
      live.body = SECRET_PR_DESCRIPTION;
      spyOn(w.gateway, "getCoherentPullRequestObservation").mockImplementation(async () => {
        throw new CoherentPullRequestObservationError("expected_head_mismatch");
      });
      await w.controlPass();
      const events = w.diagnosticEvents.filter((event) => reconciliationMessage(event).includes("does not match"));
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        component: "reconciliation",
        operation: "discovery",
        repositoryId: "repo-0",
        pullRequestNumber: 7,
        phase: "initial_head",
        reason: "expected_head_mismatch",
        expectedHeadPrefix: HEAD.slice(0, DIAGNOSTIC_PREFIX_LENGTH),
        error: expect.any(Error),
      });
      expect(Object.hasOwn(events[0]!, "observedHeadPrefix")).toBeFalse();
      expectBoundedReconciliationDiagnostic(events[0]!);
      expect(w.repositories.listOpenReviewRequests("repo-0")).toEqual([]);
      expect(w.jobs()).toEqual([]);
      expect(
        w.database.sqlite
          .query("SELECT head_sha FROM ci_snapshots")
          .all()
          .every((row) => (row as { head_sha: string }).head_sha === HEAD),
      ).toBeTrue();
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a refresh batch attributes head drift to each affected PR without changing stored state",
  async () => {
    const w = await makeWorld(["widget"]);
    try {
      const heads = new Map([
        [7, HEAD],
        [8, "d".repeat(40)],
      ]);
      const drifted = new Map([
        [7, "c".repeat(40)],
        [8, "e".repeat(40)],
      ]);
      const pr = (number: number, head: string) => ({
        number,
        headRefOid: head,
        baseRefOid: BASE,
        baseRefName: "main",
        title: "Fixture",
        body: SECRET_PR_DESCRIPTION,
        authorLogin: "contributor",
        requestedReviewers: ["reviewer"],
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE" as const,
      });
      spyOn(w.gateway, "listOpenPullRequests").mockImplementation(async () =>
        [7, 8].map((number) => ({
          number,
          headSha: heads.get(number)!,
          baseSha: BASE,
          authorLogin: "contributor",
          requestedReviewers: ["reviewer"],
        })),
      );
      spyOn(w.gateway, "getPullRequest").mockImplementation(async ({ number }) =>
        pr(number, heads.get(number) ?? HEAD),
      );
      spyOn(w.gateway, "getPullRequestReviewRequests").mockImplementation(async () => [
        { login: "reviewer", requestedAt: "2026-09-03T00:00:00.000Z" },
      ]);
      let drift = false;
      spyOn(w.gateway, "getCoherentPullRequestObservation").mockImplementation(
        async (ref, expectedHead, _observeChecks, onBaseRead, onHeadRead) => {
          onHeadRead?.(expectedHead);
          onBaseRead?.(BASE);
          if (!drift) {
            const current = await w.gateway.getPullRequest({
              owner: "acme",
              repo: "widget",
              number: ref.number,
            });
            return {
              pullRequest: current,
              checks: PASSED,
              description: createDescriptionObservationV1({ title: current.title ?? "", body: current.body ?? "" }),
              mergeabilityObservedAt: new Date().toISOString(),
            };
          }
          const after = drifted.get(ref.number)!;
          onHeadRead?.(after);
          onBaseRead?.(BASE);
          throw new CoherentPullRequestObservationError("head_drift");
        },
      );
      const events: Record<string, unknown>[] = [];
      const stop = startDaemonLifecycle(
        w.repositories,
        {
          ...w.control,
          reconciliationIntervalMs: 100,
          diagnose: (diagnostic) => events.push(diagnostic as unknown as Record<string, unknown>),
        },
        createProductionPassedReviewDispatcher(w.repositories, gjcReviewPolicyDigest()),
      );
      try {
        await stop.startupReady;
        const before = storedProjection(w);
        events.length = 0;
        drift = true;
        expect(
          await until(() => {
            const coherent = events.filter((event) => event.reason === "head_drift");
            return (
              coherent.some((event) => event.pullRequestNumber === 7) &&
              coherent.some((event) => event.pullRequestNumber === 8)
            );
          }),
        ).toBeTrue();
        const coherent = events.filter((event) => event.reason === "head_drift");
        expect(coherent).toHaveLength(2);
        expect(coherent).toEqual(
          expect.arrayContaining(
            [7, 8].map((number) =>
              expect.objectContaining({
                component: "reconciliation",
                operation: "refresh",
                repositoryId: "repo-0",
                pullRequestNumber: number,
                phase: "reread",
                reason: "head_drift",
                expectedHeadPrefix: heads.get(number)!.slice(0, DIAGNOSTIC_PREFIX_LENGTH),
                observedHeadPrefix: drifted.get(number)!.slice(0, DIAGNOSTIC_PREFIX_LENGTH),
                error: expect.any(Error),
              }),
            ),
          ),
        );
        for (const event of coherent) {
          expectBoundedReconciliationDiagnostic(event);
          expect(JSON.stringify(event)).not.toContain(drifted.get(event.pullRequestNumber as number)!);
        }
        const after = storedProjection(w);
        expect(after.requests).toEqual(before.requests);
        expect(after.jobs).toEqual(before.jobs);
        expect(
          after.snapshots.some((row) =>
            [drifted.get(7)!, drifted.get(8)!].includes((row as { head_sha: string }).head_sha),
          ),
        ).toBeFalse();
      } finally {
        await stop();
      }
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a management revision change suppresses coherent diagnosis and stale stored changes",
  async () => {
    const w = await makeWorld(["widget"]);
    try {
      const live = w.live.get("widget")!;
      live.requested = false;
      live.authorLogin = "reviewer";
      live.checks = RUNNING;
      await w.controlPass();
      const before = storedProjection(w);
      w.diagnosticEvents.length = 0;
      w.diagnostics.length = 0;
      spyOn(w.gateway, "getCoherentPullRequestObservation").mockImplementation(
        async (_pr, _expectedHead, _observeChecks, onBaseRead, onHeadRead) => {
          onHeadRead?.("c".repeat(40));
          onBaseRead?.(BASE);
          w.repositories.setRepositoryManaged("repo-0", false, 0);
          w.repositories.setRepositoryManaged("repo-0", true, 1);
          throw new CoherentPullRequestObservationError("expected_head_mismatch");
        },
      );
      const events: Record<string, unknown>[] = [];
      const stop = startDaemonLifecycle(
        w.repositories,
        {
          ...w.control,
          reconciliationIntervalMs: 600_000,
          diagnose: (diagnostic) => {
            events.push(diagnostic as unknown as Record<string, unknown>);
            w.diagnostics.push(String(diagnostic.error));
          },
          refreshCi: async () => undefined,
          refreshCiBatch: async () => new Map(),
        },
        createProductionPassedReviewDispatcher(w.repositories, gjcReviewPolicyDigest()),
      );
      await stop.startupReady;
      await stop();
      expect(events).toEqual([]);
      expect(w.diagnostics.some((message) => message.includes("does not match"))).toBeFalse();
      expect(storedProjection(w)).toEqual(before);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "repeated identical coherent diagnosis coalesces and re-arms after a successful poll",
  async () => {
    const w = await makeWorld(["widget"]);
    try {
      const live = w.live.get("widget")!;
      live.requested = false;
      live.authorLogin = "reviewer";
      live.checks = PASSED;
      live.body = SECRET_PR_DESCRIPTION;
      let mode: "drift" | "ok" = "drift";
      const drifted = "c".repeat(40);
      spyOn(w.gateway, "getCoherentPullRequestObservation").mockImplementation(
        async (_pr, expectedHead, _observeChecks, onBaseRead, onHeadRead) => {
          onHeadRead?.(expectedHead);
          onBaseRead?.(BASE);
          if (mode === "drift") {
            onHeadRead?.(drifted);
            onBaseRead?.(BASE);
            throw new CoherentPullRequestObservationError("head_drift");
          }
          const current = await w.gateway.getPullRequest({
            owner: "acme",
            repo: "widget",
            number: 7,
          });
          return {
            pullRequest: current,
            checks: PASSED,
            description: createDescriptionObservationV1({ title: current.title ?? "", body: current.body ?? "" }),
            mergeabilityObservedAt: new Date().toISOString(),
          };
        },
      );
      const events: Record<string, unknown>[] = [];
      let discoveryCalls = 0;
      const stop = startDaemonLifecycle(
        w.repositories,
        {
          ...w.control,
          reconciliationIntervalMs: 20,
          diagnose: (diagnostic) => events.push(diagnostic as unknown as Record<string, unknown>),
          discoverOpenPullRequests: async (repository, pass) => {
            discoveryCalls += 1;
            return w.control.discoverOpenPullRequests!(repository, pass);
          },
        },
        createProductionPassedReviewDispatcher(w.repositories, gjcReviewPolicyDigest()),
      );
      try {
        await stop.startupReady;
        expect(await until(() => discoveryCalls >= 4)).toBeTrue();
        const coherentEvents = () =>
          events.filter(
            (event) =>
              event.reason === "head_drift" && event.pullRequestNumber === 7 && event.operation === "discovery",
          );
        expect(coherentEvents()).toHaveLength(1);
        expect(coherentEvents()[0]).toMatchObject({
          component: "reconciliation",
          operation: "discovery",
          repositoryId: "repo-0",
          pullRequestNumber: 7,
          phase: "reread",
          reason: "head_drift",
          expectedHeadPrefix: HEAD.slice(0, DIAGNOSTIC_PREFIX_LENGTH),
          observedHeadPrefix: drifted.slice(0, DIAGNOSTIC_PREFIX_LENGTH),
          error: expect.any(Error),
        });
        expectBoundedReconciliationDiagnostic(coherentEvents()[0]!);

        mode = "ok";
        let recovered = false;
        for (let attempt = 0; attempt < 200 && !recovered; attempt += 1) {
          const status = (await w.http("/dashboard/api/repositories/status")) as {
            repositories: { id: string; discoveryErrors?: unknown[] }[];
          };
          recovered =
            w.jobs().length === 1 &&
            (status.repositories.find((row) => row.id === "repo-0")?.discoveryErrors ?? []).length === 0;
          if (!recovered) await Bun.sleep(5);
        }
        expect(recovered).toBeTrue();
        expect(w.repositories.listOpenReviewRequests("repo-0").some((request) => request.headSha === HEAD)).toBeTrue();

        mode = "drift";
        expect(await until(() => coherentEvents().length >= 2)).toBeTrue();
        await stop();
        expect(coherentEvents()).toHaveLength(2);
        for (const event of coherentEvents()) expectBoundedReconciliationDiagnostic(event);
      } finally {
        await stop();
      }
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a transient GitHub error keeps a distinct diagnosis without PR head attribution",
  async () => {
    const w = await makeWorld(["widget"]);
    try {
      w.live.get("widget")!.fail = new GhApiError(1, "gh: Server Error (HTTP 502)");
      await w.controlPass();
      expect(w.jobs()).toEqual([]);
      expect(w.repositories.listOpenReviewRequests("repo-0")).toEqual([]);
      const transient = w.diagnosticEvents.filter((event) => event.reason === "transient");
      expect(transient.length).toBeGreaterThan(0);
      for (const event of transient) {
        expect(event).toMatchObject({
          component: "reconciliation",
          operation: "discovery",
          repositoryId: "repo-0",
          reason: "transient",
          error: expect.any(Error),
        });
        expect(Object.hasOwn(event, "pullRequestNumber")).toBeFalse();
        expect(Object.hasOwn(event, "phase")).toBeFalse();
        expect(Object.hasOwn(event, "expectedHeadPrefix")).toBeFalse();
        expect(Object.hasOwn(event, "observedHeadPrefix")).toBeFalse();
        expectBoundedReconciliationDiagnostic(event);
      }
      const status = (await w.http("/dashboard/api/repositories/status")) as {
        repositories: { id: string; discoveryErrors?: { component: string; kind: string }[] }[];
      };
      expect(status.repositories.find((row) => row.id === "repo-0")?.discoveryErrors).toContainEqual(
        expect.objectContaining({ component: "open_prs", kind: "transient" }),
      );
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a rate-limited discovery stays a rate-limit diagnosis without PR attribution or partial writes",
  async () => {
    const w = await makeWorld(["limited", "widget"]);
    try {
      w.live.get("limited")!.fail = new GhApiError(1, "HTTP 403: API rate limit exceeded for user ID 101.");
      await w.controlPass();
      expect(w.listed.filter((repo) => repo === "widget")).toEqual([]);
      expect(w.jobs()).toEqual([]);
      expect(w.repositories.listOpenReviewRequests("repo-0")).toEqual([]);
      expect(w.repositories.listOpenReviewRequests("repo-1")).toEqual([]);
      const events = w.diagnosticEvents.filter((event) => event.reason === "rate_limited");
      expect(events.length).toBeGreaterThan(0);
      expect(events.some((event) => event.repositoryId === "repo-0")).toBeTrue();
      for (const event of events) {
        expect(event).toMatchObject({
          component: "reconciliation",
          operation: "discovery",
          reason: "rate_limited",
          error: expect.any(Error),
        });
        expect(Object.hasOwn(event, "pullRequestNumber")).toBeFalse();
        expect(Object.hasOwn(event, "phase")).toBeFalse();
        expect(Object.hasOwn(event, "expectedHeadPrefix")).toBeFalse();
        expect(Object.hasOwn(event, "observedHeadPrefix")).toBeFalse();
        expectBoundedReconciliationDiagnostic(event);
      }
    } finally {
      w.close();
    }
  },
  T,
);

test("production reconciliation diagnostics project bounded fields into the structured log", async () => {
  const w = await makeWorld(["widget"]);
  const entries: string[] = [];
  const spy = spyOn(console, "error").mockImplementation((entry?: unknown) => {
    entries.push(String(entry));
  });
  try {
    const diagnose = w.control.diagnose as unknown as ((diagnostic: Record<string, unknown>) => void) | undefined;
    expect(diagnose).toBeDefined();
    diagnose!({
      component: "reconciliation",
      operation: "discovery",
      repositoryId: "repo-0",
      pullRequestNumber: 7,
      phase: "initial_head",
      reason: "expected_head_mismatch",
      expectedHeadPrefix: HEAD.slice(0, DIAGNOSTIC_PREFIX_LENGTH),
      observedHeadPrefix: "c".repeat(DIAGNOSTIC_PREFIX_LENGTH),
      correlationKey: "corr-058-399",
      body: SECRET_PR_DESCRIPTION,
      commandLine: "gh api repos/acme/widget/pulls/7 --header authorization: Bearer SECRET",
      error: new Error(`Pull request head does not match the expected exact SHA ${SECRET_CREDENTIAL}`),
    });
    expect(entries).toHaveLength(1);
    const entry = JSON.parse(entries[0]!) as { message: string; fields: Record<string, unknown> };
    expect(entry.message).toBe("production daemon worker failed");
    expect(entry.fields).toMatchObject({
      component: "reconciliation",
      operation: "discovery",
      repositoryId: "repo-0",
      pullRequestNumber: 7,
      phase: "initial_head",
      reason: "expected_head_mismatch",
      expectedHeadPrefix: HEAD.slice(0, DIAGNOSTIC_PREFIX_LENGTH),
      observedHeadPrefix: "c".repeat(DIAGNOSTIC_PREFIX_LENGTH),
      correlationKey: "corr-058-399",
      error: expect.objectContaining({ message: expect.stringContaining("[REDACTED]") }),
    });
    expect(entry.fields).not.toHaveProperty("body");
    expect(entry.fields).not.toHaveProperty("commandLine");
    const serialized = JSON.stringify(entry);
    expect(serialized).not.toContain(SECRET_PR_DESCRIPTION);
    expect(serialized).not.toContain(SECRET_CREDENTIAL);
    expect(serialized).not.toContain(HEAD);
    expect(serialized).not.toContain("Bearer SECRET");
  } finally {
    spy.mockRestore();
    w.close();
  }
});

test(
  "refresh coherent diagnosis coalesces per PR and re-arms only the refreshed sibling",
  async () => {
    const w = await makeWorld(["widget"]);
    try {
      const heads = new Map([
        [7, HEAD],
        [8, "d".repeat(40)],
      ]);
      const drifted = new Map([
        [7, "c".repeat(40)],
        [8, "e".repeat(40)],
      ]);
      const modes = new Map<number, "drift" | "ok">([
        [7, "ok"],
        [8, "ok"],
      ]);
      const attempts = new Map([
        [7, 0],
        [8, 0],
      ]);
      const successes = new Map([
        [7, 0],
        [8, 0],
      ]);
      const pr = (number: number, head: string) => ({
        number,
        headRefOid: head,
        baseRefOid: BASE,
        baseRefName: "main",
        title: "Fixture",
        body: SECRET_PR_DESCRIPTION,
        authorLogin: "contributor",
        requestedReviewers: ["reviewer"],
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE" as const,
      });
      spyOn(w.gateway, "listOpenPullRequests").mockImplementation(async () =>
        [7, 8].map((number) => ({
          number,
          headSha: heads.get(number)!,
          baseSha: BASE,
          authorLogin: "contributor",
          requestedReviewers: ["reviewer"],
        })),
      );
      spyOn(w.gateway, "getPullRequest").mockImplementation(async ({ number }) =>
        pr(number, heads.get(number) ?? HEAD),
      );
      spyOn(w.gateway, "getPullRequestReviewRequests").mockImplementation(async () => [
        { login: "reviewer", requestedAt: "2026-09-03T00:00:00.000Z" },
      ]);
      spyOn(w.gateway, "getCoherentPullRequestObservation").mockImplementation(
        async (ref, expectedHead, _observeChecks, onBaseRead, onHeadRead) => {
          const number = ref.number;
          attempts.set(number, (attempts.get(number) ?? 0) + 1);
          onHeadRead?.(expectedHead);
          onBaseRead?.(BASE);
          if (modes.get(number) === "drift") {
            onHeadRead?.(drifted.get(number)!);
            onBaseRead?.(BASE);
            throw new CoherentPullRequestObservationError("head_drift");
          }
          successes.set(number, (successes.get(number) ?? 0) + 1);
          const current = await w.gateway.getPullRequest({
            owner: "acme",
            repo: "widget",
            number,
          });
          return {
            pullRequest: current,
            checks: RUNNING,
            description: createDescriptionObservationV1({ title: current.title ?? "", body: current.body ?? "" }),
            mergeabilityObservedAt: new Date().toISOString(),
          };
        },
      );
      const events: Record<string, unknown>[] = [];
      const runtime: Parameters<typeof startDaemonLifecycle>[1] = {
        ...w.control,
        reconciliationIntervalMs: 600_000,
        diagnose: (diagnostic) => events.push(diagnostic as unknown as Record<string, unknown>),
      };
      const stop = startDaemonLifecycle(
        w.repositories,
        runtime,
        createProductionPassedReviewDispatcher(w.repositories, gjcReviewPolicyDigest()),
      );
      try {
        await stop.startupReady;
        expect(w.repositories.listOpenReviewRequests("repo-0")).toHaveLength(2);
        // Isolate refresh diagnostics from the periodic full discovery pass.
        // Discovery failures are repository-scoped, unlike isolated batch drift.
        Reflect.deleteProperty(runtime, "discoverOpenPullRequests");
        events.length = 0;
        attempts.set(7, 0);
        attempts.set(8, 0);
        modes.set(7, "drift");
        modes.set(8, "drift");
        const refreshDiagnostics = (number: number) =>
          events.filter(
            (event) =>
              event.operation === "refresh" && event.reason === "head_drift" && event.pullRequestNumber === number,
          );
        for (let pass = 0; pass < 3; pass += 1) await stop.refresh();
        expect(attempts.get(7)).toBe(3);
        expect(attempts.get(8)).toBe(3);
        expect(refreshDiagnostics(7)).toHaveLength(1);
        expect(refreshDiagnostics(8)).toHaveLength(1);
        expect(refreshDiagnostics(7)[0]).toMatchObject({
          component: "reconciliation",
          operation: "refresh",
          repositoryId: "repo-0",
          pullRequestNumber: 7,
          phase: "reread",
          reason: "head_drift",
          expectedHeadPrefix: heads.get(7)!.slice(0, DIAGNOSTIC_PREFIX_LENGTH),
          observedHeadPrefix: drifted.get(7)!.slice(0, DIAGNOSTIC_PREFIX_LENGTH),
          error: expect.any(Error),
        });
        expect(refreshDiagnostics(8)[0]).toMatchObject({
          component: "reconciliation",
          operation: "refresh",
          repositoryId: "repo-0",
          pullRequestNumber: 8,
          phase: "reread",
          reason: "head_drift",
          expectedHeadPrefix: heads.get(8)!.slice(0, DIAGNOSTIC_PREFIX_LENGTH),
          observedHeadPrefix: drifted.get(8)!.slice(0, DIAGNOSTIC_PREFIX_LENGTH),
          error: expect.any(Error),
        });
        for (const event of [...refreshDiagnostics(7), ...refreshDiagnostics(8)])
          expectBoundedReconciliationDiagnostic(event);

        modes.set(7, "ok");
        const successesBefore = successes.get(7) ?? 0;
        const siblingSuccesses = successes.get(8) ?? 0;
        await stop.refresh();
        await stop.refresh();
        expect(successes.get(7)).toBe(successesBefore + 2);
        expect(successes.get(8)).toBe(siblingSuccesses);
        expect(refreshDiagnostics(7)).toHaveLength(1);
        expect(refreshDiagnostics(8)).toHaveLength(1);

        modes.set(7, "drift");
        await stop.refresh();
        expect(refreshDiagnostics(7)).toHaveLength(2);
        expect(refreshDiagnostics(8)).toHaveLength(1);
        expect(refreshDiagnostics(7)[1]).toMatchObject({
          component: "reconciliation",
          operation: "refresh",
          repositoryId: "repo-0",
          pullRequestNumber: 7,
          phase: "reread",
          reason: "head_drift",
          expectedHeadPrefix: heads.get(7)!.slice(0, DIAGNOSTIC_PREFIX_LENGTH),
          observedHeadPrefix: drifted.get(7)!.slice(0, DIAGNOSTIC_PREFIX_LENGTH),
          error: expect.any(Error),
        });
        await stop.refresh();
        expect(refreshDiagnostics(7)).toHaveLength(2);
        expect(refreshDiagnostics(8)).toHaveLength(1);
        await stop();
        expect(refreshDiagnostics(7)).toHaveLength(2);
        expect(refreshDiagnostics(8)).toHaveLength(1);
        for (const event of [...refreshDiagnostics(7), ...refreshDiagnostics(8)])
          expectBoundedReconciliationDiagnostic(event);
      } finally {
        await stop();
      }
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a management revision change during discovery CI refresh does not diagnose or mark the new revision",
  async () => {
    const w = await makeWorld(["widget"]);
    try {
      w.live.get("widget")!.checks = RUNNING;
      w.repositories.upsertReviewRequest({
        repositoryId: "repo-0",
        pullRequestNumber: 7,
        headSha: HEAD,
        source: "poll",
        requestAuthority: "assignment",
      });
      const before = storedProjection(w);
      let observations = 0;
      spyOn(w.gateway, "getCoherentPullRequestObservation").mockImplementation(async () => {
        observations += 1;
        w.repositories.setRepositoryManaged("repo-0", false, 0);
        w.repositories.setRepositoryManaged("repo-0", true, 1);
        throw new CoherentPullRequestObservationError("expected_head_mismatch");
      });
      const events: Record<string, unknown>[] = [];
      const stop = startDaemonLifecycle(
        w.repositories,
        {
          ...w.control,
          reconciliationIntervalMs: 600_000,
          diagnose: (diagnostic) => {
            events.push(diagnostic as unknown as Record<string, unknown>);
            w.diagnostics.push(String(diagnostic.error));
          },
          refreshCiBatch: async () => new Map(),
        },
        createProductionPassedReviewDispatcher(w.repositories, gjcReviewPolicyDigest()),
      );
      try {
        await stop.startupReady;
        await stop();
        expect(observations).toBe(1);
        expect(events).toEqual([]);
        expect(w.diagnostics.some((message) => message.includes("does not match"))).toBeFalse();
        const status = (await w.http("/dashboard/api/repositories/status")) as {
          repositories: { id: string; discoveryErrors?: unknown[] }[];
        };
        expect(status.repositories.find((row) => row.id === "repo-0")?.discoveryErrors ?? []).toEqual([]);
        expect(storedProjection(w)).toEqual(before);
        expect(w.database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({ count: 0 });
      } finally {
        await stop();
      }
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "multiple opening refresh head mismatches report independently without failing batch health or state",
  async () => {
    const w = await makeWorld(["widget"]);
    try {
      const heads = new Map([
        [7, HEAD],
        [8, "d".repeat(40)],
      ]);
      const mismatched = new Map([
        [7, "c".repeat(40)],
        [8, "e".repeat(40)],
      ]);
      const attempts = new Map([
        [7, 0],
        [8, 0],
      ]);
      const pr = (number: number, head: string) => ({
        number,
        headRefOid: head,
        baseRefOid: BASE,
        baseRefName: "main",
        title: "Fixture",
        body: SECRET_PR_DESCRIPTION,
        authorLogin: "contributor",
        requestedReviewers: ["reviewer"],
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE" as const,
      });
      spyOn(w.gateway, "listOpenPullRequests").mockImplementation(async () =>
        [7, 8].map((number) => ({
          number,
          headSha: heads.get(number)!,
          baseSha: BASE,
          authorLogin: "contributor",
          requestedReviewers: ["reviewer"],
        })),
      );
      spyOn(w.gateway, "getPullRequest").mockImplementation(async ({ number }) =>
        pr(number, heads.get(number) ?? HEAD),
      );
      spyOn(w.gateway, "getPullRequestReviewRequests").mockImplementation(async () => [
        { login: "reviewer", requestedAt: "2026-09-03T00:00:00.000Z" },
      ]);
      let mismatch = false;
      spyOn(w.gateway, "getCoherentPullRequestObservation").mockImplementation(
        async (ref, expectedHead, _observeChecks, onBaseRead, onHeadRead) => {
          const number = ref.number;
          attempts.set(number, (attempts.get(number) ?? 0) + 1);
          onHeadRead?.(expectedHead);
          onBaseRead?.(BASE);
          if (mismatch) {
            onHeadRead?.(mismatched.get(number)!);
            onBaseRead?.(BASE);
            throw new CoherentPullRequestObservationError("expected_head_mismatch");
          }
          const current = await w.gateway.getPullRequest({
            owner: "acme",
            repo: "widget",
            number,
          });
          return {
            pullRequest: current,
            checks: RUNNING,
            description: createDescriptionObservationV1({ title: current.title ?? "", body: current.body ?? "" }),
            mergeabilityObservedAt: new Date().toISOString(),
          };
        },
      );
      const events: Record<string, unknown>[] = [];
      const stop = startDaemonLifecycle(
        w.repositories,
        {
          ...w.control,
          reconciliationIntervalMs: 50,
          diagnose: (diagnostic) => events.push(diagnostic as unknown as Record<string, unknown>),
        },
        createProductionPassedReviewDispatcher(w.repositories, gjcReviewPolicyDigest()),
      );
      try {
        await stop.startupReady;
        expect(await until(() => w.repositories.listOpenReviewRequests("repo-0").length === 2)).toBeTrue();
        const before = storedProjection(w);
        events.length = 0;
        attempts.set(7, 0);
        attempts.set(8, 0);
        mismatch = true;
        const mismatchEvents = () =>
          events.filter((event) => event.operation === "refresh" && event.reason === "expected_head_mismatch");
        expect(
          await until(
            () =>
              (attempts.get(7) ?? 0) >= 3 &&
              (attempts.get(8) ?? 0) >= 3 &&
              mismatchEvents().some((event) => event.pullRequestNumber === 7) &&
              mismatchEvents().some((event) => event.pullRequestNumber === 8),
          ),
        ).toBeTrue();
        const reported = mismatchEvents();
        expect(reported).toHaveLength(2);
        expect(reported).toEqual(
          expect.arrayContaining(
            [7, 8].map((number) =>
              expect.objectContaining({
                component: "reconciliation",
                operation: "refresh",
                repositoryId: "repo-0",
                pullRequestNumber: number,
                phase: "initial_head",
                reason: "expected_head_mismatch",
                expectedHeadPrefix: heads.get(number)!.slice(0, DIAGNOSTIC_PREFIX_LENGTH),
                observedHeadPrefix: mismatched.get(number)!.slice(0, DIAGNOSTIC_PREFIX_LENGTH),
                error: expect.any(Error),
              }),
            ),
          ),
        );
        for (const event of reported) {
          expectBoundedReconciliationDiagnostic(event);
          expect(JSON.stringify(event)).not.toContain(mismatched.get(event.pullRequestNumber as number)!);
        }
        const status = (await w.http("/dashboard/api/repositories/status")) as {
          repositories: { id: string; discoveryErrors?: unknown[] }[];
        };
        expect(status.repositories.find((row) => row.id === "repo-0")?.discoveryErrors ?? []).toEqual([]);
        expect(storedProjection(w)).toEqual(before);
        await stop();
        expect(mismatchEvents()).toHaveLength(2);
      } finally {
        await stop();
      }
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "refresh batch reports opening mismatches independently and keeps a deliberately superseded pending head silent",
  async () => {
    const w = await makeWorld(["widget"]);
    try {
      const newerHead = "d".repeat(40);
      const observed = new Map([
        [7, "c".repeat(40)],
        [8, "e".repeat(40)],
        [9, "f".repeat(40)],
      ]);
      for (const number of [7, 8])
        w.repositories.upsertReviewRequest({
          repositoryId: "repo-0",
          pullRequestNumber: number,
          headSha: HEAD,
          source: "poll",
          requestAuthority: "assignment",
        });
      w.repositories.upsertReviewRequest({
        repositoryId: "repo-0",
        pullRequestNumber: 9,
        headSha: newerHead,
        source: "poll",
        requestAuthority: "assignment",
      });
      spyOn(w.gateway, "getCoherentPullRequestObservation").mockImplementation(
        async (ref, expectedHead, _observeChecks, onBaseRead, onHeadRead) => {
          onHeadRead?.(expectedHead);
          onBaseRead?.(BASE);
          onHeadRead?.(observed.get(ref.number)!);
          onBaseRead?.(BASE);
          throw new CoherentPullRequestObservationError("expected_head_mismatch");
        },
      );
      const reported: { repositoryId: string; error: unknown }[] = [];
      const repository = policyRepository(w.repositories.getRepository("repo-0")!);
      const result = await w.control.refreshCiBatch!(
        repository,
        [7, 8, 9].map((number) => ({ pullRequestNumber: number, headSha: HEAD })),
        { reportCoherentDiagnostic: (repositoryId, error) => reported.push({ repositoryId, error }) },
      );
      for (const number of [7, 8, 9]) {
        const key = `${number}:${HEAD.toLowerCase()}`;
        expect(result.has(key)).toBeTrue();
        expect(result.get(key)).toBeUndefined();
      }
      expect(reported).toHaveLength(2);
      expect(reported.every((entry) => entry.repositoryId === "repo-0")).toBeTrue();
      const errors = reported.map(({ error }) => {
        expect(error).toBeInstanceOf(CoherentPullRequestObservationError);
        return error as CoherentPullRequestObservationError;
      });
      expect(
        errors.map((error) => error.diagnostic.pullRequestNumber).sort((left, right) => (left ?? 0) - (right ?? 0)),
      ).toEqual([7, 8]);
      for (const error of errors) {
        expect(error.kind).toBe("expected_head_mismatch");
        const number = error.diagnostic.pullRequestNumber!;
        expect(error.diagnostic).toMatchObject({
          pullRequestNumber: number,
          phase: "initial_head",
          reason: "expected_head_mismatch",
          expectedHeadPrefix: HEAD.slice(0, DIAGNOSTIC_PREFIX_LENGTH),
          observedHeadPrefix: observed.get(number)!.slice(0, DIAGNOSTIC_PREFIX_LENGTH),
        });
      }
      expect(w.database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({ count: 0 });
      expect(
        w.repositories
          .listOpenReviewRequests("repo-0")
          .map((request) => ({ number: request.pullRequestNumber, head: request.headSha }))
          .sort((left, right) => left.number - right.number),
      ).toEqual([
        { number: 7, head: HEAD },
        { number: 8, head: HEAD },
        { number: 9, head: newerHead },
      ]);
    } finally {
      w.close();
    }
  },
  T,
);

test.each(["bootstrap", "discovered"] as const)(
  "#399 a discovery pass that lists successfully then fails its rollup head read retains CI failure health and retries the unchanged listing (%s)",
  async (mode) => {
    const w = await makeWorld(["widget"]);
    try {
      const observedHead = "c".repeat(40);
      if (mode === "discovered") {
        const configured = policyRepository(w.repositories.getRepository("repo-0")!);
        w.repositories.upsertReviewRequest({
          repositoryId: "repo-0",
          pullRequestNumber: 7,
          headSha: HEAD,
          source: "poll",
          requestAuthority: "assignment",
          requestedAt: "2026-09-03T00:00:00.000Z",
          requestEpoch: "2026-09-03T00:00:00.000Z",
        });
        w.repositories.recordCiSnapshot("repo-0", 7, HEAD, "PENDING", undefined, false, undefined, {
          ...configured,
          displayCiObservedAt: new Date().toISOString(),
        });
      }
      spyOn(w.gateway, "getCoherentPullRequestObservation").mockImplementation(
        async (_pr, expectedHeadSha, _observeChecks, onBaseRead, onHeadRead) => {
          onHeadRead?.(expectedHeadSha);
          onBaseRead?.(BASE);
          onHeadRead?.(observedHead);
          onBaseRead?.(BASE);
          throw attachCoherentPullRequestDiagnostic(
            new Error("Pull request head does not match the requested exact SHA"),
            {
              reason: "head_drift",
              phase: "reread",
              pullRequestNumber: 7,
              expectedHeadSha,
              observedHeadSha: observedHead,
            },
          );
        },
      );
      const pullRequestReads = spyOn(w.gateway, "getPullRequest");
      const events: Record<string, unknown>[] = [];
      const stop = startDaemonLifecycle(
        w.repositories,
        {
          ...w.control,
          reconciliationIntervalMs: 600_000,
          diagnose: (diagnostic) => events.push(diagnostic as unknown as Record<string, unknown>),
        },
        createProductionPassedReviewDispatcher(w.repositories, gjcReviewPolicyDigest()),
      );
      try {
        await stop.startupReady;
        const discoveryErrors = async () =>
          (
            (await w.http("/dashboard/api/repositories/status")) as {
              repositories: { id: string; discoveryErrors?: unknown[] }[];
            }
          ).repositories.find((row) => row.id === "repo-0")?.discoveryErrors;
        expect(await discoveryErrors()).toEqual([expect.objectContaining({ component: "ci", kind: "error" })]);
        const readsAfterFailure = pullRequestReads.mock.calls.length;
        expect(readsAfterFailure).toBeGreaterThan(0);
        await stop.refresh();
        expect(pullRequestReads.mock.calls.length).toBeGreaterThan(readsAfterFailure);
        expect(await discoveryErrors()).toEqual([expect.objectContaining({ component: "ci", kind: "error" })]);
        expect(events).toContainEqual(
          expect.objectContaining({
            component: "reconciliation",
            repositoryId: "repo-0",
            pullRequestNumber: 7,
            reason: "head_drift",
            expectedHeadPrefix: HEAD.slice(0, DIAGNOSTIC_PREFIX_LENGTH),
            observedHeadPrefix: observedHead.slice(0, DIAGNOSTIC_PREFIX_LENGTH),
          }),
        );
      } finally {
        await stop();
      }
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "#399 recordCiSuccess SQLITE_BUSY never labels a prior repository after its handled refresh failure",
  async () => {
    const w = await makeWorld(["widget", "gadget"]);
    try {
      for (const id of ["repo-0", "repo-1"] as const) {
        const configured = policyRepository(w.repositories.getRepository(id)!);
        w.repositories.upsertReviewRequest({
          repositoryId: id,
          pullRequestNumber: 7,
          headSha: HEAD,
          source: "poll",
          requestAuthority: "assignment",
          requestedAt: "2026-09-03T00:00:00.000Z",
          requestEpoch: "2026-09-03T00:00:00.000Z",
        });
        w.repositories.recordCiSnapshot(id, 7, HEAD, "PENDING", undefined, false, undefined, {
          ...configured,
          displayCiObservedAt: new Date().toISOString(),
        });
      }
      let armed = false;
      spyOn(w.control, "refreshCi").mockImplementation(async (repository) => {
        if (!armed) return undefined;
        if (repository.id === "repo-0") throw new GhApiError(1, "gh: Server Error (HTTP 502)");
        return undefined;
      });
      const events: Record<string, unknown>[] = [];
      const runtime: Parameters<typeof startDaemonLifecycle>[1] = {
        ...w.control,
        reconciliationIntervalMs: 600_000,
        diagnose: (diagnostic) => events.push(diagnostic as unknown as Record<string, unknown>),
      };
      Reflect.deleteProperty(runtime, "discoverOpenPullRequests");
      Reflect.deleteProperty(runtime, "refreshCiBatch");
      const stop = startDaemonLifecycle(
        w.repositories,
        runtime,
        createProductionPassedReviewDispatcher(w.repositories, gjcReviewPolicyDigest()),
      );
      try {
        await stop.startupReady;
        const recordHealth = w.repositories.recordDiscoveryHealth.bind(w.repositories);
        let busyWrites = 0;
        spyOn(w.repositories, "recordDiscoveryHealth").mockImplementation((repositoryId, component, result) => {
          if (repositoryId === "repo-1" && component === "ci" && result === "success") {
            busyWrites += 1;
            throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
          }
          recordHealth(repositoryId, component, result);
        });
        events.length = 0;
        armed = true;
        await stop.refresh();
        expect(events).toContainEqual(
          expect.objectContaining({
            component: "reconciliation",
            operation: "refresh",
            repositoryId: "repo-0",
            reason: "transient",
            error: expect.any(Error),
          }),
        );
        expect(busyWrites).toBe(1);
        const busy = events.filter((event) => event.reason === "sqlite_busy");
        expect(busy).toHaveLength(1);
        expect(busy[0]).toMatchObject({
          component: "reconciliation",
          operation: "refresh",
          reason: "sqlite_busy",
          error: expect.any(Error),
        });
        expect(busy[0]!.repositoryId === undefined || busy[0]!.repositoryId === "repo-1").toBeTrue();
        expect(busy[0]!.repositoryId).not.toBe("repo-0");
      } finally {
        await stop();
      }
    } finally {
      w.close();
    }
  },
  T,
);
