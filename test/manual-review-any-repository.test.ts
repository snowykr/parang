// Manual reviews of any accessible pull request, and the repository list's Remove and automatic-review toggle,
// through the real control and worker runtimes, the dashboard handler and the CLI.
// The GitHub gateway and the model session are the only fakes.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemonLifecycle } from "../src/cli/daemon/lifecycle.js";
import { startReviewWorkerLifecycle } from "../src/cli/daemon/review-worker.js";
import {
  chatDispatchOptions,
  createDashboardControls,
  createProductionPassedReviewDispatcher,
  createReviewIngress,
  reconcileRepositoryPolicies,
} from "../src/cli/daemon/run.js";
import { createLocalControlService } from "../src/cli/local-control.js";
import { runCli } from "../src/cli/main.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { createProductionRepositoryCliApi } from "../src/cli/repository-api.js";
import { githubRepositoryId } from "../src/config/load.js";
import type { ParangConfig } from "../src/config/types.js";
import type { ControlService } from "../src/control/protocol.js";
import { createControlService } from "../src/control/service.js";
import type { GhGateway, PullRequestReview } from "../src/github-user/gh-gateway.js";
import { GhApiError } from "../src/github-user/gh-gateway-repository.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import type { PullRequestRef, RepositoryRef } from "../src/github-user/types.js";
import { createDashboardHandler } from "../src/http/dashboard.js";
import { dispatchVerifiedChatEvent } from "../src/ingress/dispatch.js";
import { durableGitHubTargets, githubWebhookReviewIntent, manualGitHubReviewIntent } from "../src/ingress/github.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createProductionControlRuntime, createProductionReviewWorkerRuntime } from "../src/runtime/production.js";
import { createControlReviewReader } from "../src/storage/control-reviews.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { processCiObservation } from "../src/workers/ci-gate.js";
import { runOneReview } from "../src/workers/scheduler.js";
import { type CiRollupChecks, ciRollupChecks } from "./fixtures/ci-rollup.js";
import { markLocalReady } from "./fixtures/compute-environment.js";
import { seedRepositories } from "./fixtures/repositories.js";

let workspaceRoot: string;
beforeAll(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), "parang-manual-any-repository-"));
});
afterAll(async () => {
  await rm(workspaceRoot, { recursive: true, force: true });
});

const BASE = "b".repeat(40);
const EPOCH = "2026-11-01T00:00:00.000Z";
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
const FAILED_CI = ciRollupChecks<Check>("FAILURE", [
  { name: "CI", state: "failure", bucket: "fail", link: null, workflow: null, running: false },
]);

const listedBase = {
  id: "repo-1",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  requirePassedCi: true,
};
/** acme/widget is in the repository list (added once, as `parang repo add` would). */
const config: ParangConfig = { providers: { github: {} } };
// Its review identity, as the daemon computes it at start.
const listed = { ...listedBase, reviewConfigId: policyReviewConfigId(listedBase, "github.com") };
const ONE_OFF = "other/tool";
const ONE_OFF_ID = githubRepositoryId(ONE_OFF);
const url = (slug: string, number: number) => `https://github.com/${slug}/pull/${number}`;

function analysisOutput(headSha: string, baseSha = BASE): string {
  return JSON.stringify({
    schemaVersion: 2,
    headSha,
    baseSha,
    verdict: "APPROVED",
    summary: "No blocking findings.",
    findings: [],
    verification: ["Inspected immutable source."],
    limitations: [],
    axes: Object.fromEntries(
      ["A1", "A2", "A3", "A4", "A5", "A6"].map((axis) => [axis, { verdict: "APPROVED", coverage: "Reviewed." }]),
    ),
  });
}

interface Live {
  headSha: string;
  requested: boolean;
  authorLogin: string;
  reviews: PullRequestReview[];
  checks: CiRollupChecks<Check>;
  state?: "OPEN" | "CLOSED";
}
interface Post {
  slug: string;
  number: number;
  event: string;
}
interface JobView {
  id: string;
  repository_id: string;
  pull_request_number: number;
  head_sha: string;
  state: string;
  completion_code: string | null;
  request_authority: string;
}

/**
 * With `onDisk`, the database is a file, as on the deployment host, and `local` runs a CLI command
 * as `parang` on that host does: in its own process, on its own connection, without the daemon.
 */
async function makeWorld(options: { readonly onDisk?: true } = {}) {
  const directory = options.onDisk === true ? await mkdtemp(join(workspaceRoot, "host-")) : undefined;
  const databasePath = directory === undefined ? ":memory:" : join(directory, "parang.sqlite");
  const database = new ParangDatabase(databasePath);
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  seedRepositories(repositories, [listedBase]);
  /** GitHub's pull requests, keyed by lowercase `owner/name#number`; only these repositories exist. */
  const pulls = new Map<string, Live>();
  const existing = new Set(["acme/widget", ONE_OFF]);
  const key = (owner: string, repo: string, number: number) => `${owner}/${repo}#${number}`.toLowerCase();
  const pull = (slug: string, number: number, headSha: string, requested: boolean) =>
    pulls.set(`${slug}#${number}`.toLowerCase(), {
      headSha,
      requested,
      authorLogin: "contributor",
      reviews: [],
      checks: PASSED,
    });
  const notFound = () => new GhApiError(1, "gh: Not Found (HTTP 404)");
  const live = (pr: PullRequestRef): Live => {
    const found = pulls.get(key(pr.owner, pr.repo, pr.number));
    if (found === undefined) throw notFound();
    return found;
  };
  /** `gh pr view`, which reports a missing pull request or repository through GraphQL, not as a 404. */
  const view = (pr: PullRequestRef) => {
    if (!pulls.has(key(pr.owner, pr.repo, pr.number))) {
      const slug = `${pr.owner}/${pr.repo}`.toLowerCase();
      throw new GhApiError(
        1,
        existing.has(slug)
          ? `GraphQL: Could not resolve to a PullRequest with the number of ${pr.number}. (repository.pullRequest)`
          : `GraphQL: Could not resolve to a Repository with the name '${slug}'. (repository)`,
      );
    }
    const state = live(pr);
    return {
      number: pr.number,
      headRefOid: state.headSha,
      baseRefOid: BASE,
      baseRefName: "main",
      title: "Review fixture",
      body: "Review body",
      authorLogin: state.authorLogin,
      requestedReviewers: state.requested ? ["reviewer"] : [],
      state: state.state ?? ("OPEN" as const),
      isDraft: false,
      mergeable: "MERGEABLE" as const,
    };
  };
  /** Repositories whose open pull requests were listed (automatic discovery and review-path reads alike). */
  const listedRequests: string[] = [];
  const posts: Post[] = [];
  /** Runs while a review POST is in flight: fenced in storage, not yet answered by GitHub. */
  const posting: { hook?: (() => Promise<void>) | undefined } = {};
  const gateway = {
    verifyUser: async () => ({ login: "reviewer", id: "101" }),
    getPullRequest: async (pr: PullRequestRef) => view(pr),
    getCoherentPullRequestObservation: async (pr: PullRequestRef) => {
      const pullRequest = view(pr);
      return {
        pullRequest,
        checks: live(pr).checks,
        description: createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body }),
      };
    },
    listOpenPullRequests: async (repository: RepositoryRef) => {
      listedRequests.push(`${repository.owner}/${repository.repo}`.toLowerCase());
      return [...pulls.entries()]
        .filter(
          ([id, state]) =>
            id.startsWith(`${repository.owner}/${repository.repo}#`.toLowerCase()) &&
            (state.state ?? "OPEN") === "OPEN",
        )
        .map(([id, state]) => ({
          number: Number(id.split("#")[1]),
          headSha: state.headSha,
          baseSha: BASE,
          authorLogin: state.authorLogin,
          requestedReviewers: state.requested ? ["reviewer"] : [],
          draft: false,
        }));
    },
    getPullRequestReviewRequests: async (pr: PullRequestRef) =>
      live(pr).requested ? [{ login: "reviewer", requestedAt: EPOCH }] : [],
    getPullRequestReviews: async (pr: PullRequestRef) => [...live(pr).reviews],
    getPullRequestCommitShas: async (pr: PullRequestRef) => [live(pr).headSha],
    run: async (args: readonly string[], stdin?: string | Uint8Array) => {
      const path = args[1] ?? "";
      const metadata = /^repos\/([^/]+\/[^/]+)$/.exec(path);
      if (metadata !== null) {
        const slug = metadata[1]!.toLowerCase();
        if (!existing.has(slug)) throw notFound();
        return { exitCode: 0, stdout: JSON.stringify({ full_name: slug, default_branch: "main" }), stderr: "" };
      }
      const target = /^repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/reviews/.exec(path);
      if (!args.includes("POST")) return { exitCode: 0, stdout: JSON.stringify([[]]), stderr: "" };
      if (target === null) throw new Error(`unexpected POST ${path}`);
      const inFlight = posting.hook;
      posting.hook = undefined;
      if (inFlight !== undefined) await inFlight();
      const pr = { owner: target[1]!, repo: target[2]!, number: Number(target[3]) };
      const state = live(pr);
      const payload = JSON.parse(String(stdin)) as { event: string; commit_id: string; body: string };
      posts.push({ slug: `${pr.owner}/${pr.repo}`.toLowerCase(), number: pr.number, event: payload.event });
      const reviewState = payload.event === "COMMENT" ? "COMMENTED" : "APPROVED";
      const submittedAt = new Date().toISOString();
      state.requested = false;
      state.reviews.push({
        id: 500 + posts.length,
        state: reviewState,
        commitId: payload.commit_id,
        login: "reviewer",
        submittedAt,
        body: payload.body,
      });
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          id: 500 + posts.length,
          commit_id: payload.commit_id,
          state: reviewState,
          submitted_at: submittedAt,
        }),
        stderr: "",
      };
    },
  } as unknown as GhGateway;

  const session: {
    hook?: ((input: { readonly signal?: AbortSignal | undefined }) => Promise<void> | void) | undefined;
  } = {};
  const control = await createProductionControlRuntime({
    config,
    repositories,
    environment: { PARANG_GITHUB_USER_TOKEN: "github-token" },
    seams: { gateway },
  });
  const worker = await createProductionReviewWorkerRuntime({
    config,
    repositories,
    environment: {
      PARANG_GITHUB_USER_TOKEN: "github-token",
      PARANG_WORKSPACE_ROOT: workspaceRoot,
      PARANG_GJC_AGENT_DIR: "/gjc-agent",
    },
    seams: {
      gateway,
      createWorktree: async () => ({
        path: "/reviews/manual-any-repository",
        mergeBaseSha: BASE,
        cleanup: async () => {},
      }),
      runReviewSession: async (input) => {
        expect(input.repositoryId).toBeTruthy();
        expect(input.mergeBaseSha).toBe(BASE);
        const hook = session.hook;
        session.hook = undefined;
        if (hook !== undefined) await hook(input);
        return { stdout: analysisOutput(input.headSha, input.baseSha), stderr: "" };
      },
    },
  });
  const api = createProductionRepositoryCliApi({ config, repositories, gateway, webhookUrl: "", webhookSecret: "" });
  const ingress = createReviewIngress(repositories, control, gjcReviewPolicyDigest());
  const controls = createDashboardControls(repositories, api, ingress);
  const chatOptions = chatDispatchOptions(repositories, api, ingress);
  let chatEvents = 0;
  /** One verified chat command from the allowlisted actor, answered as the chat reply would be. */
  const chat = async (command: Parameters<typeof dispatchVerifiedChatEvent>[0]["command"]) => {
    chatEvents += 1;
    return await dispatchVerifiedChatEvent(
      {
        provider: "slack",
        eventId: `event-${chatEvents}`,
        actor: "U1",
        channelId: "C1",
        workspaceId: "T1",
        replyTarget: { provider: "slack", channelId: "C1" },
        command,
      },
      chatOptions,
    );
  };
  const handler = createDashboardHandler({ controls });
  const service = createControlService(controls, api, createControlReviewReader(database));

  const http = async (path: string, init?: { method?: string; body?: unknown }) => {
    const response = await handler(
      new Request(`http://localhost${path}`, {
        method: init?.method ?? (init?.body === undefined ? "GET" : "POST"),
        ...(init?.body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(init.body) }),
      }),
    );
    return { status: response.status, body: (await response.json()) as unknown };
  };
  /** The units' environment file of the host: its database, configuration and GitHub account. */
  const envFile = directory === undefined ? undefined : join(directory, "parang.env");
  if (directory !== undefined && envFile !== undefined) {
    await Bun.write(join(directory, "config.json"), JSON.stringify(config));
    await Bun.write(
      envFile,
      `PARANG_DATABASE_PATH=${databasePath}\nPARANG_CONFIG_PATH=${join(directory, "config.json")}\nPARANG_GITHUB_USER_TOKEN=github-token\n`,
    );
  }
  const localService =
    envFile === undefined ? undefined : createLocalControlService({ shell: { PARANG_ENV_FILE: envFile }, gateway });
  const run = async (control: ControlService, argv: readonly string[]) => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const exit = await runCli([...argv, "--json"], {
      control,
      io: { writeStdout: (value) => stdout.push(value), writeStderr: (value) => stderr.push(value) },
    });
    const parse = (chunks: string[]): unknown => (chunks.length === 0 ? undefined : JSON.parse(chunks.join("")));
    return { exit, out: parse(stdout) as { data?: unknown } | undefined, err: parse(stderr) };
  };
  const cli = async (argv: readonly string[]) => await run(service, argv);
  const local = async (argv: readonly string[]) => {
    if (localService === undefined) throw new Error("the host CLI needs an on-disk world");
    return await run(localService, argv);
  };
  const jobs = (): JobView[] =>
    database.sqlite
      .query<JobView, []>(
        `SELECT id, repository_id, pull_request_number, head_sha, state, completion_code, request_authority
         FROM review_jobs ORDER BY rowid`,
      )
      .all();
  const rows = () =>
    database.sqlite
      .query<{ id: string; external_id: string; listed: number; enabled: number; review_config_id: string }, []>(
        "SELECT id, external_id, listed, enabled, review_config_id FROM repositories ORDER BY rowid",
      )
      .all();
  return {
    database,
    databasePath,
    envFile,
    directory,
    repositories,
    gateway,
    api,
    worker,
    local,
    pulls,
    pull,
    posts,
    listedRequests,
    session,
    posting,
    http,
    cli,
    chat,
    /** The dashboard's automatic-review switch of the listed repository; answers the HTTP status. */
    setEnabled: async (enabled: boolean) =>
      (await http("/dashboard/api/repositories/settings", { body: { repositoryId: listed.id, enabled } })).status,
    jobs,
    rows,
    /** What a daemon start does to the database: recompute each row's review identity. */
    restart: () => reconcileRepositoryPolicies(config, repositories),
    /** One worker poll: claims and executes at most one review. */
    work: async () => runOneReview(repositories, (job) => worker.executeReview(job)),
    /** One full control-plane pass: reconciliation, completed-review and open-PR discovery, pending CI. */
    controlPass: async () => {
      const stop = startDaemonLifecycle(
        repositories,
        { ...control, diagnose: () => {}, reconciliationIntervalMs: 600_000 },
        createProductionPassedReviewDispatcher(repositories, gjcReviewPolicyDigest()),
      );
      await stop.startupReady;
      await stop();
    },
    /** An automatic review of a requested PR of the listed repository, admitted as the daemon admits it. */
    automatic: async (number: number, headSha: string) => {
      pull("acme/widget", number, headSha, true);
      repositories.upsertReviewRequest({
        repositoryId: listed.id,
        pullRequestNumber: number,
        headSha,
        requestAuthority: "assignment",
        source: "poll",
        requestedAt: EPOCH,
      });
      // The stored row, whose review identity the daemon reconciles.
      const observation = await control.refreshCi(
        { ...listed, reviewConfigId: repositories.getRepository(listed.id)!.reviewConfigId! },
        number,
        headSha,
      );
      const admitted = processCiObservation(repositories, observation!);
      if (admitted.job === null) throw new Error("automatic review was not admitted");
      return admitted.job.id;
    },
  };
}

/** The durable row, read through the long-standing listing API. */
const stored = (w: Awaited<ReturnType<typeof makeWorld>>, id: string) =>
  w.repositories.listRepositories().find((repository) => repository.id === id);
const listedIds = (body: unknown) => (body as { id: string }[]).map((repository) => repository.id);

test("paused manual requests and retry refuse locally across control and chat", async () => {
  const w = await makeWorld();
  try {
    w.pull("acme/widget", 7, "1".repeat(40), false);
    const jobId = await w.automatic(8, "2".repeat(40));
    expect(w.repositories.cancelReviewJobById(jobId, "cancelled_by_dashboard")).toBe("cancelled");
    expect(w.repositories.setRepositoryManaged(listed.id, false, 0).kind).toBe("updated");
    const read = spyOn(w.gateway, "getPullRequest");
    const cli = await w.cli(["review", "request", url("acme/widget", 7)]);
    expect(cli.exit).not.toBe(0);
    expect(JSON.stringify(cli.err)).toContain("paused");
    expect(await w.chat({ kind: "review", pullRequestUrl: url("acme/widget", 7) })).toContain("paused");
    expect(await w.api.retryReview!(jobId)).toBe("paused");
    const retry = await w.cli(["review", "retry", jobId]);
    expect(retry.exit).not.toBe(0);
    expect(JSON.stringify(retry.err)).toContain("paused");
    expect(read).not.toHaveBeenCalled();
    expect(w.jobs()).toHaveLength(1);
  } finally {
    w.database.close();
  }
});

test.each([
  false,
  true,
])("retry refuses a pause during GitHub observation without releasing its stop (resume=%s)", async (resume) => {
  const w = await makeWorld();
  try {
    const jobId = await w.automatic(8, "2".repeat(40));
    expect(w.repositories.cancelReviewJobById(jobId, "cancelled_by_dashboard")).toBe("cancelled");
    const read = w.gateway.getPullRequest.bind(w.gateway);
    spyOn(w.gateway, "getPullRequest").mockImplementation(async (pr) => {
      w.repositories.setRepositoryManaged(listed.id, false, 0);
      if (resume) w.repositories.setRepositoryManaged(listed.id, true, 1);
      return read(pr);
    });
    expect(await w.api.retryReview!(jobId)).toBe("paused");
    expect(w.jobs()).toHaveLength(1);
    expect(w.jobs()[0]?.state).toBe("CANCELLED");
    expect(
      w.database.sqlite
        .query("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.operator_stop_released'")
        .get(),
    ).toEqual({ count: 0 });
  } finally {
    w.database.close();
  }
});

test.each([
  "observation",
  "commit",
  "observation_aba",
  "commit_aba",
] as const)("manual request refuses pause racing its %s boundary", async (boundary) => {
  const w = await makeWorld();
  try {
    const headSha = "1".repeat(40);
    const description = createDescriptionObservationV1({ title: "Test", body: "Body" });
    const identity = {
      headSha,
      baseSha: BASE,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      intentProjection: description.projection,
    };
    const repository = w.repositories.getRepository(listed.id)!;
    const ingress = createReviewIngress(
      w.repositories,
      {
        resolvePullRequest: async () => identity,
        refreshCi: async () => {
          if (boundary.startsWith("observation")) {
            w.repositories.setRepositoryManaged(listed.id, false, 0);
            if (boundary.endsWith("aba")) w.repositories.setRepositoryManaged(listed.id, true, 1);
          }
          return {
            ...identity,
            repositoryId: listed.id,
            pullRequestNumber: 7,
            reviewConfigId: repository.reviewConfigId!,
            policyDigest: repository.policyDigest,
            status: "PASSED" as const,
          };
        },
      } as never,
      repository.policyDigest,
    );
    if (boundary.startsWith("commit")) {
      const original = w.repositories.admitReviewIngress.bind(w.repositories);
      spyOn(w.repositories, "admitReviewIngress").mockImplementation((source, key, hash, admit) => {
        w.repositories.setRepositoryManaged(listed.id, false, 0);
        if (boundary.endsWith("aba")) w.repositories.setRepositoryManaged(listed.id, true, 1);
        return original(source, key, hash, admit);
      });
    }
    const intent = manualGitHubReviewIntent(url("acme/widget", 7), "test", ingress.targets);
    expect(await ingress.reviews.dispatch(intent)).toBe("paused");
    expect(w.jobs()).toHaveLength(0);
    expect(w.database.sqlite.query("SELECT COUNT(*) AS count FROM review_ingress").get()).toEqual({ count: 0 });
    if (boundary.startsWith("observation"))
      expect(w.database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({ count: 0 });
  } finally {
    w.database.close();
  }
});

test("default auto self-review discovers only the authenticated author's unassigned PR, independently of assignments and manual work", async () => {
  const w = await makeWorld();
  try {
    expect(stored(w, listed.id)).toMatchObject({ autoSelfReview: true });
    w.pull("acme/widget", 7, "1".repeat(40), false);
    w.pulls.get("acme/widget#7")!.authorLogin = "ReViEwEr";
    w.pull("acme/widget", 8, "2".repeat(40), false);
    w.pull("acme/widget", 9, "3".repeat(40), true);
    w.pull(ONE_OFF, 10, "4".repeat(40), false);
    w.pulls.get(`${ONE_OFF}#10`)!.authorLogin = "reviewer";

    // The token verifies as reviewer, stable GitHub user ID 101; unrelated PR 8 is not an automatic candidate.
    await w.controlPass();
    expect(w.jobs()).toHaveLength(2);
    expect(w.jobs()).toContainEqual(
      expect.objectContaining({ pull_request_number: 7, request_authority: "auto_self" }),
    );
    expect(w.jobs()).toContainEqual(
      expect.objectContaining({ pull_request_number: 9, request_authority: "assignment" }),
    );
    expect(w.listedRequests).not.toContain(ONE_OFF);
    expect((await w.http("/dashboard/api/reviews", { body: { pullRequestUrl: url(ONE_OFF, 10) } })).status).toBe(202);
    expect(w.jobs().find((job) => job.pull_request_number === 10)).toMatchObject({ request_authority: "manual" });

    expect(await w.work()).toBe(true);
    expect(await w.work()).toBe(true);
    expect(await w.work()).toBe(true);
    expect(w.posts).toContainEqual({ slug: "acme/widget", number: 7, event: "COMMENT" });
    expect(w.posts).toContainEqual({ slug: "acme/widget", number: 9, event: "APPROVE" });
    expect(w.posts).toContainEqual({ slug: ONE_OFF, number: 10, event: "COMMENT" });
    expect(w.posts).toHaveLength(3);
  } finally {
    w.database.close();
  }
});

test("manual self reviews publish COMMENT with auto self-review off, even when the author is requested", async () => {
  const w = await makeWorld();
  try {
    expect(
      await w.http("/dashboard/api/repositories/settings", {
        body: { repositoryId: listed.id, autoSelfReview: false },
      }),
    ).toMatchObject({ status: 200 });
    for (const [number, requested] of [
      [7, false],
      [8, true],
    ] as const) {
      w.pull("acme/widget", number, String(number).repeat(40), requested);
      const pr = w.pulls.get(`acme/widget#${number}`)!;
      pr.authorLogin = "ReViEwEr";
      pr.checks = FAILED_CI;
      expect(
        await w.http("/dashboard/api/reviews", { body: { pullRequestUrl: url("acme/widget", number) } }),
      ).toMatchObject({ status: 202 });
    }
    expect(w.jobs()).toMatchObject([
      { pull_request_number: 7, request_authority: "manual", state: "QUEUED" },
      { pull_request_number: 8, request_authority: "manual", state: "QUEUED" },
    ]);
    expect(await w.work()).toBe(true);
    expect(await w.work()).toBe(true);
    expect(await w.work()).toBe(false);
    expect(w.posts).toEqual([
      { slug: "acme/widget", number: 7, event: "COMMENT" },
      { slug: "acme/widget", number: 8, event: "COMMENT" },
    ]);
    expect(stored(w, listed.id)).toMatchObject({ autoSelfReview: false });
    expect(w.jobs().every((job) => job.state === "COMPLETED")).toBe(true);
  } finally {
    w.database.close();
  }
});

test("a manual review of an unregistered repository records it once, unlisted, and publishes COMMENT or a formal review", async () => {
  const w = await makeWorld();
  try {
    w.pull(ONE_OFF, 7, "1".repeat(40), false);
    w.pull(ONE_OFF, 8, "2".repeat(40), true);

    // Dashboard: one row, not listed, automatic reviews off, repo add defaults and identity.
    const first = await w.http("/dashboard/api/reviews", { body: { pullRequestUrl: url(ONE_OFF, 7) } });
    expect(first).toMatchObject({ status: 202, body: { status: "accepted", repositoryId: ONE_OFF_ID } });
    expect(w.rows()).toHaveLength(2);
    const row = stored(w, ONE_OFF_ID)!;
    expect(row).toMatchObject({
      externalId: ONE_OFF,
      listed: false,
      enabled: false,
      requirePassedCi: true,
      autoSelfReview: true,
      useWebhook: false,
      githubHost: "github.com",
    });
    expect(row.reviewConfigId).toBe(policyReviewConfigId({ ...row, enabled: true }, "github.com"));
    // A repeated request is answered by the queued review and creates no second row.
    const again = await w.http("/dashboard/api/reviews", { body: { pullRequestUrl: url(ONE_OFF, 7) } });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ status: "live", jobState: "QUEUED", repositoryId: ONE_OFF_ID });
    expect(w.rows()).toHaveLength(2);
    expect(w.jobs()).toMatchObject([{ repository_id: ONE_OFF_ID, state: "QUEUED", request_authority: "manual" }]);

    // The worker publishes exactly one COMMENT review: the account is not a requested reviewer.
    expect(await w.work()).toBe(true);
    expect(w.jobs()[0]).toMatchObject({ state: "COMPLETED" });
    expect(w.posts).toEqual([{ slug: ONE_OFF, number: 7, event: "COMMENT" }]);

    // CLI review request: the account is requested at the final read, so the review is formal.
    const cli = await w.cli(["review", "request", url(ONE_OFF, 8)]);
    expect(cli.exit).toBe(0);
    expect(cli.out?.data).toMatchObject({ outcome: "accepted", jobs: [{ repositoryId: ONE_OFF_ID, state: "QUEUED" }] });
    expect(w.rows()).toHaveLength(2);
    expect(await w.work()).toBe(true);
    expect(w.posts.slice(1)).toEqual([{ slug: ONE_OFF, number: 8, event: "APPROVE" }]);
    const repeated = await w.cli(["review", "request", url(ONE_OFF, 8)]);
    expect(repeated.exit).toBe(0);
    expect(w.rows()).toHaveLength(2);
    expect(w.posts).toHaveLength(2);

    // Its reviews are ordinary PR cards...
    const status = (await w.http("/dashboard/api/status")).body as {
      cards: { repositoryId: string; pullRequestNumber: number }[];
    };
    expect(
      status.cards.filter((card) => card.repositoryId === ONE_OFF_ID).map((card) => card.pullRequestNumber),
    ).toEqual(expect.arrayContaining([7, 8]));
    // ...but neither the repository list, its status nor repo list shows the one-off repository.
    expect(listedIds((await w.http("/dashboard/api/repositories")).body)).toEqual([listed.id]);
    const repositoryStatus = (await w.http("/dashboard/api/repositories/status")).body as { repositories: unknown };
    expect(listedIds(repositoryStatus.repositories)).toEqual([listed.id]);
    expect(listedIds((await w.cli(["repo", "list"])).out?.data)).toEqual([listed.id]);
  } finally {
    w.database.close();
  }
});

test("chat review requests are manual requests: any accessible repository, no CI wait; status and cancel use review jobs", async () => {
  const w = await makeWorld();
  try {
    const review = (slug: string, number: number) => w.chat({ kind: "review", pullRequestUrl: url(slug, number) });
    // Listed with automatic reviews on, but its required CI failed: chat queues it as the dashboard would.
    w.pull("acme/widget", 7, "1".repeat(40), false);
    w.pulls.get("acme/widget#7")!.checks = FAILED_CI;
    expect(await review("acme/widget", 7)).toStartWith("Review queued (job ");
    // A repository nobody added is recorded once, unlisted, and reviewed.
    w.pull(ONE_OFF, 8, "2".repeat(40), false);
    expect(await review(ONE_OFF, 8)).toStartWith("Review queued (job ");
    // Listed with automatic reviews off.
    expect(await w.setEnabled(false)).toBe(200);
    expect(stored(w, listed.id)).toMatchObject({ listed: true, enabled: false });
    w.pull("acme/widget", 9, "3".repeat(40), false);
    expect(await review("acme/widget", 9)).toStartWith("Review queued (job ");
    const jobs = w.jobs();
    expect(jobs).toMatchObject([
      { repository_id: listed.id, pull_request_number: 7, state: "QUEUED", request_authority: "manual" },
      { repository_id: ONE_OFF_ID, pull_request_number: 8, state: "QUEUED", request_authority: "manual" },
      { repository_id: listed.id, pull_request_number: 9, state: "QUEUED", request_authority: "manual" },
    ]);
    expect(stored(w, ONE_OFF_ID)).toMatchObject({ listed: false, enabled: false });
    // A missing pull request is reported as such.
    await expect(review(ONE_OFF, 99)).rejects.toThrow("Pull request not found or not accessible");

    // Status lists the live review jobs, one per line.
    const status = await w.chat({ kind: "status" });
    for (const job of jobs)
      expect(status).toContain(
        `${job.id} ${job.repository_id === ONE_OFF_ID ? ONE_OFF : "acme/widget"}#${job.pull_request_number} ${job.head_sha.slice(0, 7)} QUEUED`,
      );
    expect(await w.chat({ kind: "status", id: jobs[1]!.id })).toBe(
      `${jobs[1]!.id} ${ONE_OFF}#8 ${"2".repeat(7)} QUEUED`,
    );

    // Cancel stops a review job as the dashboard's Stop does.
    expect(await w.chat({ kind: "cancel", id: jobs[0]!.id })).toBe(`Stopped review job ${jobs[0]!.id}.`);
    expect(w.jobs()[0]).toMatchObject({ state: "CANCELLED", completion_code: "cancelled_by_chat" });
    expect(await w.chat({ kind: "cancel", id: jobs[0]!.id })).toBe(
      `Review job ${jobs[0]!.id} is not queued or running.`,
    );
    expect(await w.chat({ kind: "cancel", id: "no-such-job" })).toBe("Review job no-such-job was not found.");
    expect(await w.chat({ kind: "status", id: jobs[0]!.id })).toBe(
      `Review job ${jobs[0]!.id} is not queued or running.`,
    );
    // The stopped head is not run again until Retry; the other two run.
    expect(await w.work()).toBe(true);
    expect(await w.work()).toBe(true);
    expect(await w.work()).toBe(false);
    expect(await w.chat({ kind: "status" })).toBe("No reviews are queued or running.");
  } finally {
    w.database.close();
  }
});

test("the dashboard webhook toggle refuses a repository with automatic reviews off and shows why a webhook is not set up", async () => {
  const w = await makeWorld();
  try {
    const toggle = (useWebhook: boolean) =>
      w.http("/dashboard/api/repositories/use-webhook", { body: { repositoryId: listed.id, useWebhook } });
    const status = async () =>
      ((await w.http("/dashboard/api/repositories/status")).body as { repositories: Record<string, unknown>[] })
        .repositories[0];
    // Automatic reviews off: refused like `repo update --use-webhook true`, nothing changes.
    expect(await w.setEnabled(false)).toBe(200);
    expect(await toggle(true)).toEqual({
      status: 400,
      body: { error: "a repository with automatic reviews off cannot have webhooks enabled" },
    });
    expect(stored(w, listed.id)).toMatchObject({ enabled: false, useWebhook: false });
    expect(await status()).toMatchObject({ useWebhook: false, webhookState: "disabled" });
    expect(await status()).not.toHaveProperty("webhookLastError");

    // Automatic reviews on, but PARANG_GITHUB_WEBHOOK_URL is unset: the reason is on the dashboard and in repo show.
    expect(await w.setEnabled(true)).toBe(200);
    expect((await toggle(true)).status).toBe(202);
    const reason = "Webhook URL and signing secret must be configured";
    expect(await status()).toMatchObject({ useWebhook: true, webhookState: "enable_retry", webhookLastError: reason });
    const shown = await w.cli(["repo", "show", listed.id]);
    expect(shown.out?.data).toMatchObject({ runtime: { repositories: [{ webhookLastError: reason }] } });
  } finally {
    w.database.close();
  }
});

test("chat cancel of a review whose POST is in flight says it cannot be stopped", async () => {
  const w = await makeWorld();
  try {
    w.pull(ONE_OFF, 8, "2".repeat(40), false);
    expect(await w.chat({ kind: "review", pullRequestUrl: url(ONE_OFF, 8) })).toStartWith("Review queued (job ");
    const jobId = w.jobs()[0]!.id;
    const replies: string[] = [];
    w.posting.hook = async () => {
      replies.push(await w.chat({ kind: "status" }), await w.chat({ kind: "cancel", id: jobId }));
    };
    expect(await w.work()).toBe(true);
    expect(replies).toEqual([
      `${jobId} ${ONE_OFF}#8 ${"2".repeat(7)} RUNNING`,
      `Review job ${jobId} is posting its review to GitHub now; that cannot be stopped.`,
    ]);
    // The POST completed and the review is published.
    expect(w.jobs()[0]).toMatchObject({ state: "COMPLETED" });
    expect(w.posts).toHaveLength(1);
  } finally {
    w.database.close();
  }
});

test("review priority reorders a queued review by job id or by the URL of any repository and refuses one that is not queued", async () => {
  const w = await makeWorld();
  try {
    w.pull(ONE_OFF, 7, "1".repeat(40), false);
    w.pull("acme/widget", 9, "3".repeat(40), false);
    expect((await w.cli(["review", "request", url(ONE_OFF, 7)])).exit).toBe(0);
    expect((await w.cli(["review", "request", url("acme/widget", 9)])).exit).toBe(0);
    const [oneOff, listedJob] = w.jobs();
    expect(oneOff).toMatchObject({ repository_id: ONE_OFF_ID, state: "QUEUED" });
    expect(listedJob).toMatchObject({ repository_id: listed.id, state: "QUEUED" });
    const priority = (id: string) =>
      w.database.sqlite.query<{ priority: number }, [string]>("SELECT priority FROM review_jobs WHERE id = ?").get(id)
        ?.priority;

    // The unlisted repository's pull request, in any URL spelling, names its queued review; levels ignore case.
    const byUrl = await w.cli(["review", "priority", "https://github.com/Other/TOOL/pull/7", "HIGH"]);
    expect(byUrl).toMatchObject({ exit: 0, out: { data: { status: "updated", jobId: oneOff!.id, priority: 50 } } });
    expect(priority(oneOff!.id)).toBe(50);
    expect((await w.cli(["review", "show", oneOff!.id])).out?.data).toMatchObject({ priority: 50 });
    // A negative integer is a value, not an option.
    const byId = await w.cli(["review", "priority", oneOff!.id, "-20"]);
    expect(byId).toMatchObject({ exit: 0, out: { data: { status: "updated", jobId: oneOff!.id, priority: -20 } } });
    expect(await w.cli(["review", "priority", url("acme/widget", 9), "critical"])).toMatchObject({
      exit: 0,
      out: { data: { jobId: listedJob!.id, priority: 100 } },
    });
    const list = (await w.cli(["review", "list", "--state", "QUEUED"])).out?.data as { id: string; priority: number }[];
    expect(list.map(({ id, priority }) => ({ id, priority }))).toEqual([
      { id: listedJob!.id, priority: 100 },
      { id: oneOff!.id, priority: -20 },
    ]);

    // The higher priority runs first although it was requested later.
    expect(await w.work()).toBe(true);
    expect(w.posts).toEqual([{ slug: "acme/widget", number: 9, event: "COMMENT" }]);
    const finished = await w.cli(["review", "priority", listedJob!.id, "low"]);
    expect(finished).toMatchObject({
      exit: 4,
      err: { error: { code: "CONFLICT", message: expect.stringContaining("is COMPLETED") } },
    });
    const noneQueued = await w.cli(["review", "priority", url("acme/widget", 9), "low"]);
    expect(noneQueued).toMatchObject({
      exit: 3,
      err: { error: { code: "NOT_FOUND", message: "No review of acme/widget#9 is queued" } },
    });

    // A running review keeps its priority.
    const whileRunning: Awaited<ReturnType<typeof w.cli>>[] = [];
    w.session.hook = async () => {
      whileRunning.push(
        await w.cli(["review", "priority", url(ONE_OFF, 7), "low"]),
        await w.cli(["review", "priority", oneOff!.id, "low"]),
      );
    };
    expect(await w.work()).toBe(true);
    expect(whileRunning).toMatchObject([
      { exit: 4, err: { error: { code: "CONFLICT", message: expect.stringContaining("already running") } } },
      { exit: 4, err: { error: { code: "CONFLICT", message: expect.stringContaining("is RUNNING") } } },
    ]);
    expect(priority(oneOff!.id)).toBe(-20);

    for (const target of [url("ghost/private", 1), "no-such-job"])
      expect(await w.cli(["review", "priority", target, "low"])).toMatchObject({
        exit: 3,
        err: { error: { code: "NOT_FOUND" } },
      });
  } finally {
    w.database.close();
  }
});

test("concurrent manual requests for one unknown repository create one row; a missing pull request is a 400", async () => {
  const w = await makeWorld();
  try {
    w.pull(ONE_OFF, 7, "1".repeat(40), false);
    w.pull(ONE_OFF, 9, "3".repeat(40), false);
    const [a, b] = await Promise.all([
      w.http("/dashboard/api/reviews", { body: { pullRequestUrl: url(ONE_OFF, 7) } }),
      w.http("/dashboard/api/reviews", { body: { pullRequestUrl: url(ONE_OFF, 9) } }),
    ]);
    expect([a.status, b.status]).toEqual([202, 202]);
    expect(w.rows().filter((row) => row.external_id === ONE_OFF)).toHaveLength(1);

    const missingRepository = await w.http("/dashboard/api/reviews", {
      body: { pullRequestUrl: url("ghost/private", 1) },
    });
    expect(missingRepository).toEqual({
      status: 400,
      body: { error: "Pull request not found or not accessible with the configured GitHub account." },
    });
    const missingPullRequest = await w.http("/dashboard/api/reviews", {
      body: { pullRequestUrl: url(ONE_OFF, 999999) },
    });
    expect(missingPullRequest).toEqual(missingRepository);
    for (const target of [url("ghost/private", 1), url(ONE_OFF, 999999)]) {
      const cli = await w.cli(["review", "request", target]);
      expect(cli.exit).not.toBe(0);
      expect(cli.err).toMatchObject({
        error: {
          code: "USAGE",
          message: "pull request not found or not accessible with the configured GitHub account",
        },
      });
    }
    expect(w.rows()).toHaveLength(2);
  } finally {
    w.database.close();
  }
});

test("an unlisted repository gets no automatic activity: discovery, webhooks and latest-head admission skip it", async () => {
  const w = await makeWorld();
  try {
    w.pull(ONE_OFF, 7, "1".repeat(40), false);
    expect((await w.http("/dashboard/api/reviews", { body: { pullRequestUrl: url(ONE_OFF, 7) } })).status).toBe(202);
    // A requested PR of the one-off repository is never discovered.
    w.pull(ONE_OFF, 10, "4".repeat(40), true);
    w.pull("acme/widget", 10, "5".repeat(40), true);
    w.listedRequests.length = 0;
    await w.controlPass();
    expect(w.listedRequests).toContain("acme/widget");
    expect(w.listedRequests).not.toContain(ONE_OFF);
    expect(w.jobs().filter((job) => job.repository_id === ONE_OFF_ID)).toHaveLength(1);
    expect(w.jobs().some((job) => job.repository_id === listed.id && job.pull_request_number === 10)).toBe(true);

    // Webhook targets exclude it.
    expect(durableGitHubTargets(w.repositories)().map((target) => target.id)).toEqual([listed.id]);
    const webhook = (fullName: string) =>
      githubWebhookReviewIntent(
        {
          deliveryId: `delivery-${fullName}`,
          event: "pull_request",
          payload: {
            action: "synchronize",
            number: 7,
            repository: { full_name: fullName },
            sender: { login: "contributor" },
            pull_request: { head: { sha: "6".repeat(40) }, base: { sha: BASE }, html_url: url(fullName, 7) },
          },
        } as never,
        durableGitHubTargets(w.repositories),
      );
    expect(webhook(ONE_OFF)).toBeUndefined();

    // The head moved and the account is requested on the new head: a listed repository would admit
    // the new head from the worker (admitLatestHead); the one-off repository does not.
    w.pulls.get(`${ONE_OFF}#7`)!.headSha = "7".repeat(40);
    w.pulls.get(`${ONE_OFF}#7`)!.requested = true;
    expect(await w.work()).toBe(true);
    const oneOff = w.jobs().filter((job) => job.repository_id === ONE_OFF_ID);
    expect(oneOff).toMatchObject([{ head_sha: "1".repeat(40), state: "CANCELLED", completion_code: "head_changed" }]);
    // The same move on the listed repository does admit the new head.
    w.pulls.get("acme/widget#10")!.headSha = "8".repeat(40);
    expect(await w.work()).toBe(true);
    expect(w.jobs().filter((job) => job.repository_id === listed.id)).toMatchObject([
      { head_sha: "5".repeat(40), state: "CANCELLED", completion_code: "head_changed" },
      { head_sha: "8".repeat(40), state: "QUEUED" },
    ]);
  } finally {
    w.database.close();
  }
});

test("toggling automatic reviews off keeps queued and running reviews and manual reviews; on resumes admission", async () => {
  const w = await makeWorld();
  try {
    const running = await w.automatic(7, "1".repeat(40));
    const queued = await w.automatic(8, "2".repeat(40));
    const identity = stored(w, listed.id)!.reviewConfigId;
    w.session.hook = async () => {
      const off = await w.http("/dashboard/api/repositories/settings", {
        body: { repositoryId: listed.id, enabled: false },
      });
      expect(off).toMatchObject({ status: 200, body: { repositoryId: listed.id, enabled: false } });
    };
    expect(await w.work()).toBe(true);
    expect(stored(w, listed.id)).toMatchObject({
      listed: true,
      enabled: false,
      reviewConfigId: identity,
    });
    expect((await w.http("/dashboard/api/repositories")).body).toMatchObject([{ id: listed.id, enabled: false }]);
    expect(await w.work()).toBe(true);
    expect(w.jobs()).toMatchObject([
      { id: running, state: "COMPLETED" },
      { id: queued, state: "COMPLETED" },
    ]);
    expect(w.posts).toEqual([
      { slug: "acme/widget", number: 7, event: "APPROVE" },
      { slug: "acme/widget", number: 8, event: "APPROVE" },
    ]);

    // Off: no automatic admission, but a manual review still works.
    w.pull("acme/widget", 9, "3".repeat(40), true);
    w.listedRequests.length = 0;
    await w.controlPass();
    expect(w.listedRequests).not.toContain("acme/widget");
    expect(w.jobs()).toHaveLength(2);
    expect((await w.http("/dashboard/api/reviews", { body: { pullRequestUrl: url("acme/widget", 9) } })).status).toBe(
      202,
    );
    expect(await w.work()).toBe(true);
    expect(w.posts.at(-1)).toEqual({ slug: "acme/widget", number: 9, event: "APPROVE" });

    // On again through the CLI: automatic admission resumes; the identity never changed.
    expect((await w.cli(["repo", "update", listed.id, "--enabled", "true"])).exit).toBe(0);
    w.pull("acme/widget", 10, "4".repeat(40), true);
    await w.controlPass();
    expect(w.jobs().find((job) => job.pull_request_number === 10)).toMatchObject({
      state: "QUEUED",
      request_authority: "assignment",
    });
    expect(stored(w, listed.id)!.reviewConfigId).toBe(identity);
    expect(w.jobs().filter((job) => job.state === "CANCELLED")).toEqual([]);
  } finally {
    w.database.close();
  }
});

test("removing a repository keeps its reviews and manual reviews; adding it again relists the same row", async () => {
  const w = await makeWorld();
  try {
    const running = await w.automatic(7, "1".repeat(40));
    const queued = await w.automatic(8, "2".repeat(40));
    const identity = stored(w, listed.id)!.reviewConfigId;
    w.session.hook = async () => {
      expect(await w.http(`/dashboard/api/repositories/${listed.id}`, { method: "DELETE" })).toEqual({
        status: 200,
        body: { status: "removed", id: listed.id },
      });
    };
    expect(await w.work()).toBe(true);
    expect((await w.http("/dashboard/api/repositories")).body).toEqual([]);
    expect((await w.cli(["repo", "list"])).out?.data).toEqual([]);
    expect(await w.work()).toBe(true);
    expect(w.jobs()).toMatchObject([
      { id: running, state: "COMPLETED" },
      { id: queued, state: "COMPLETED" },
    ]);
    w.pull("acme/widget", 9, "3".repeat(40), false);
    expect((await w.http("/dashboard/api/reviews", { body: { pullRequestUrl: url("acme/widget", 9) } })).status).toBe(
      202,
    );
    expect(await w.work()).toBe(true);
    expect(w.posts.map((post) => post.event)).toEqual(["APPROVE", "APPROVE", "COMMENT"]);

    // repo add lists the same row again: same id, identity, jobs and history; nothing cancelled.
    const before = w.jobs();
    const added = await w.cli(["repo", "add", "acme/widget"]);
    expect(added.exit).toBe(0);
    expect(added.out?.data).toMatchObject({ outcome: "added", repository: { id: listed.id, enabled: true } });
    expect(w.rows()).toEqual([
      { id: listed.id, external_id: "acme/widget", listed: 1, enabled: 1, review_config_id: identity! },
    ]);
    expect(w.jobs()).toEqual(before);

    // The same through the dashboard: Remove, then the add form.
    expect((await w.cli(["repo", "remove", listed.id])).exit).toBe(0);
    const form = await w.http("/dashboard/api/repositories", {
      body: {
        repositoryUrl: "https://github.com/acme/widget",
        defaultBranch: "main",
        enabled: true,
        requirePassedCi: true,
        autoSelfReview: true,
      },
    });
    expect(form).toEqual({ status: 201, body: { status: "added", id: listed.id } });
    expect(listedIds((await w.http("/dashboard/api/repositories")).body)).toEqual([listed.id]);
    expect(stored(w, listed.id)!.reviewConfigId).toBe(identity);
    expect(w.jobs()).toEqual(before);
  } finally {
    w.database.close();
  }
});

test("a review queued before its repository's automatic reviews were switched off still publishes", async () => {
  const w = await makeWorld();
  try {
    const jobId = await w.automatic(7, "1".repeat(40));
    // As an old `enabled = 0` row: before this change the claim skipped it and the scheduler stopped it.
    w.database.sqlite.query("UPDATE repositories SET enabled = 0 WHERE id = ?").run(listed.id);
    expect(await w.work()).toBe(true);
    expect(w.jobs()).toMatchObject([{ id: jobId, state: "COMPLETED" }]);
    expect(w.posts).toEqual([{ slug: "acme/widget", number: 7, event: "APPROVE" }]);
  } finally {
    w.database.close();
  }
});

test("a repository removed on the dashboard stays removed after a restart", async () => {
  const w = await makeWorld();
  try {
    expect(listedIds((await w.http("/dashboard/api/repositories")).body)).toEqual([listed.id]);
    expect((await w.http(`/dashboard/api/repositories/${listed.id}`, { method: "DELETE" })).status).toBe(200);
    const removed = w.rows();
    w.restart();
    expect(w.rows()).toEqual(removed);
    expect(w.rows()).toMatchObject([{ id: listed.id, listed: 0, enabled: 0 }]);
    expect((await w.http("/dashboard/api/repositories")).body).toEqual([]);
    expect((await w.cli(["repo", "list"])).out?.data).toEqual([]);
    // No automatic discovery for a requested pull request...
    w.pull("acme/widget", 7, "1".repeat(40), true);
    w.listedRequests.length = 0;
    await w.controlPass();
    expect(w.listedRequests).not.toContain("acme/widget");
    expect(w.jobs()).toEqual([]);
    // ...but a manual review still works and publishes.
    expect((await w.http("/dashboard/api/reviews", { body: { pullRequestUrl: url("acme/widget", 7) } })).status).toBe(
      202,
    );
    expect(await w.work()).toBe(true);
    expect(w.posts).toEqual([{ slug: "acme/widget", number: 7, event: "APPROVE" }]);
  } finally {
    w.database.close();
  }
});

const RUNNING_CI = ciRollupChecks<Check>("PENDING", [
  { name: "CI", state: "pending", bucket: "pending", link: null, workflow: null, running: true },
]);

/** A queued automatic review of PR 7, then the repository switched off on the dashboard. */
async function queuedThenSwitchedOff(w: Awaited<ReturnType<typeof makeWorld>>): Promise<string> {
  const jobId = await w.automatic(7, "1".repeat(40));
  expect(
    (await w.http("/dashboard/api/repositories/settings", { body: { repositoryId: listed.id, enabled: false } }))
      .status,
  ).toBe(200);
  return jobId;
}

test("switched off: a queued review waits while CI is pending and publishes once when it passes", async () => {
  const w = await makeWorld();
  try {
    const jobId = await queuedThenSwitchedOff(w);
    // Another requested head of the same repository, not admitted.
    w.pull("acme/widget", 9, "9".repeat(40), true);
    w.repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: listed.id,
      pullRequestNumber: 9,
      headSha: "9".repeat(40),
      source: "poll",
      requestedAt: EPOCH,
    });

    w.pulls.get("acme/widget#7")!.checks = RUNNING_CI;
    await w.controlPass();
    expect(await w.work()).toBe(false);
    expect(w.jobs()).toMatchObject([{ id: jobId, state: "QUEUED" }]);

    w.pulls.get("acme/widget#7")!.checks = PASSED;
    await w.controlPass();
    expect(await w.work()).toBe(true);
    expect(w.jobs()).toMatchObject([{ id: jobId, state: "COMPLETED" }]);
    expect(w.posts).toEqual([{ slug: "acme/widget", number: 7, event: "APPROVE" }]);
    await w.controlPass();
    expect(w.jobs()).toHaveLength(1);
    expect(await w.work()).toBe(false);
  } finally {
    w.database.close();
  }
});

test("switched off: a queued review stays queued while required CI is red and publishes once it passes", async () => {
  const w = await makeWorld();
  try {
    expect(listed.requirePassedCi).toBe(true);
    const jobId = await queuedThenSwitchedOff(w);
    w.pulls.get("acme/widget#7")!.checks = FAILED_CI;
    await w.controlPass();
    expect(await w.work()).toBe(false);
    expect(w.jobs()).toMatchObject([{ id: jobId, state: "QUEUED" }]);

    w.pulls.get("acme/widget#7")!.checks = PASSED;
    await w.controlPass();
    expect(await w.work()).toBe(true);
    expect(w.jobs()).toMatchObject([{ id: jobId, state: "COMPLETED" }]);
    expect(w.posts).toEqual([{ slug: "acme/widget", number: 7, event: "APPROVE" }]);
  } finally {
    w.database.close();
  }
});

test("switched off: pending CI of heads without a review does not starve a queued review's CI refresh", async () => {
  const w = await makeWorld();
  try {
    // PRs 1-4 are requested while their CI runs, with the repository on: nothing is admitted for them.
    for (const [index, number] of [1, 2, 3, 4].entries()) {
      const sha = "abcd"[index]!.repeat(40);
      w.pull("acme/widget", number, sha, true);
      w.pulls.get(`acme/widget#${number}`)!.checks = RUNNING_CI;
      w.repositories.upsertReviewRequest({
        requestAuthority: "assignment",
        repositoryId: listed.id,
        pullRequestNumber: number,
        headSha: sha,
        source: "poll",
        requestedAt: EPOCH,
      });
    }
    await w.controlPass();
    expect(w.jobs()).toEqual([]);
    const jobId = await w.automatic(7, "7".repeat(40));
    // The pending-CI window (four rows, oldest first) is full of PRs 1-4.
    expect(w.repositories.listPendingCiObservations(4, true).map((pending) => pending.pullRequestNumber)).toEqual([
      1, 2, 3, 4,
    ]);
    expect(
      (await w.http("/dashboard/api/repositories/settings", { body: { repositoryId: listed.id, enabled: false } }))
        .status,
    ).toBe(200);
    expect(w.repositories.listPendingCiObservations(4, true).map((pending) => pending.pullRequestNumber)).toEqual([7]);

    w.pulls.get("acme/widget#7")!.checks = RUNNING_CI;
    await w.controlPass();
    expect(await w.work()).toBe(false);
    expect(w.jobs()).toMatchObject([{ id: jobId, state: "QUEUED" }]);

    w.pulls.get("acme/widget#7")!.checks = PASSED;
    await w.controlPass();
    expect(await w.work()).toBe(true);
    expect(w.jobs()).toMatchObject([{ id: jobId, state: "COMPLETED" }]);
    expect(w.posts).toEqual([{ slug: "acme/widget", number: 7, event: "APPROVE" }]);
  } finally {
    w.database.close();
  }
});

test("switched off while running: CI turning red does not stop the review; it publishes once", async () => {
  const w = await makeWorld();
  try {
    const jobId = await w.automatic(7, "1".repeat(40));
    w.session.hook = async () => {
      expect(w.jobs()).toMatchObject([{ id: jobId, state: "RUNNING" }]);
      expect(
        (await w.http("/dashboard/api/repositories/settings", { body: { repositoryId: listed.id, enabled: false } }))
          .status,
      ).toBe(200);
      w.pulls.get("acme/widget#7")!.checks = FAILED_CI;
      await w.controlPass();
      expect(
        w.database.sqlite
          .query("SELECT status FROM ci_snapshots WHERE pull_request_number = 7 ORDER BY rowid DESC LIMIT 1")
          .get(),
      ).toEqual({ status: "FAILED" });
    };
    expect(await w.work()).toBe(true);
    expect(w.jobs()).toMatchObject([{ id: jobId, state: "COMPLETED" }]);
    expect(w.posts).toEqual([{ slug: "acme/widget", number: 7, event: "APPROVE" }]);
  } finally {
    w.database.close();
  }
});

// The pending-CI poll still refreshes a head with a queued review of a repository that is switched off or removed;
// a closed pull request is a CANCELLED observation and ends that review as for a repository that is on.
for (const off of ["switched off", "removed"] as const)
  test(`${off}: a queued review of a pull request that is closed is cancelled and nothing is posted`, async () => {
    const w = await makeWorld();
    try {
      expect(listed.requirePassedCi).toBe(true);
      const jobId = await w.automatic(7, "1".repeat(40));
      const response =
        off === "switched off"
          ? await w.http("/dashboard/api/repositories/settings", { body: { repositoryId: listed.id, enabled: false } })
          : await w.http(`/dashboard/api/repositories/${listed.id}`, { method: "DELETE" });
      expect(response.status).toBe(200);
      // Another requested pull request of the same repository, not admitted.
      w.pull("acme/widget", 9, "9".repeat(40), true);
      w.repositories.upsertReviewRequest({
        requestAuthority: "assignment",
        repositoryId: listed.id,
        pullRequestNumber: 9,
        headSha: "9".repeat(40),
        source: "poll",
        requestedAt: EPOCH,
      });

      w.pulls.get("acme/widget#7")!.state = "CLOSED";
      await w.controlPass();
      expect(w.jobs()).toMatchObject([{ id: jobId, state: "CANCELLED", completion_code: "request_not_active" }]);
      expect(await w.work()).toBe(false);
      await w.controlPass();
      expect(await w.work()).toBe(false);
      expect(w.jobs()).toHaveLength(1);
      expect(w.posts).toEqual([]);
    } finally {
      w.database.close();
    }
  });

for (const off of ["switched off", "removed"] as const)
  test(`${off} while running: a review of a pull request that is closed is ended and nothing is posted`, async () => {
    const w = await makeWorld();
    try {
      const jobId = await w.automatic(7, "1".repeat(40));
      w.session.hook = async () => {
        expect(w.jobs()).toMatchObject([{ id: jobId, state: "RUNNING" }]);
        const response =
          off === "switched off"
            ? await w.http("/dashboard/api/repositories/settings", {
                body: { repositoryId: listed.id, enabled: false },
              })
            : await w.http(`/dashboard/api/repositories/${listed.id}`, { method: "DELETE" });
        expect(response.status).toBe(200);
        w.pulls.get("acme/widget#7")!.state = "CLOSED";
        await w.controlPass();
      };
      expect(await w.work()).toBe(true);
      expect(w.jobs()).toMatchObject([{ id: jobId, state: "CANCELLED", completion_code: "request_not_active" }]);
      expect(w.posts).toEqual([]);
      await w.controlPass();
      expect(await w.work()).toBe(false);
      expect(w.jobs()).toHaveLength(1);
      expect(w.posts).toEqual([]);
    } finally {
      w.database.close();
    }
  });

interface CardView {
  kind: string;
  pullRequestNumber: number;
  jobId?: string;
  retryable?: boolean;
}
const cards = async (w: Awaited<ReturnType<typeof makeWorld>>): Promise<CardView[]> =>
  ((await w.http("/dashboard/api/status")).body as { cards: CardView[] }).cards;

/**
 * The repository's review identity changes (`change`) while a manual review of unrequested PR 9 runs, with an
 * automatic review of requested PR 7 and a manual review of unrequested PR 8 queued. Each is moved back to the
 * queue under the new identity; the running one is aborted as the worker's heartbeat aborts a revoked claim.
 * Each then publishes exactly once and none shows as inactive.
 */
async function reviewsQueuedAgainAfterIdentityChange(
  w: Awaited<ReturnType<typeof makeWorld>>,
  change: () => Promise<void> | void,
): Promise<void> {
  w.pull("acme/widget", 9, "9".repeat(40), false);
  w.pull("acme/widget", 8, "8".repeat(40), false);
  expect((await w.http("/dashboard/api/reviews", { body: { pullRequestUrl: url("acme/widget", 9) } })).status).toBe(
    202,
  );
  const previousIdentity = stored(w, listed.id)!.reviewConfigId;
  const superseded: string[] = [];
  let aborted = false;
  w.session.hook = async () => {
    await w.automatic(7, "7".repeat(40));
    expect((await w.http("/dashboard/api/reviews", { body: { pullRequestUrl: url("acme/widget", 8) } })).status).toBe(
      202,
    );
    const live = w.database.sqlite
      .query<{ id: string; pull_request_number: number; state: string; claim_token: string | null }, []>(
        "SELECT id, pull_request_number, state, claim_token FROM review_jobs ORDER BY pull_request_number",
      )
      .all();
    expect(live.map((job) => [job.pull_request_number, job.state])).toEqual([
      [7, "QUEUED"],
      [8, "QUEUED"],
      [9, "RUNNING"],
    ]);
    superseded.push(...live.map((job) => job.id));
    const running = live[2]!;
    await change();
    // What the review worker's heartbeat does when it finds its claim revoked (src/cli/daemon/review-worker.ts).
    expect(w.repositories.heartbeatReviewJob(running.id, running.claim_token!)).toBe("revoked");
    w.worker.abortReviewJob?.(running.claim_token!, "review claim revoked");
    aborted = true;
  };
  expect(await w.work()).toBe(true);
  expect(aborted).toBeTrue();
  expect(w.posts).toEqual([]);

  const identity = stored(w, listed.id)!.reviewConfigId;
  expect(identity).not.toBe(previousIdentity);
  const rows = () =>
    w.database.sqlite
      .query<
        {
          id: string;
          pull_request_number: number;
          state: string;
          completion_code: string | null;
          request_authority: string;
          review_config_id: string;
        },
        []
      >(
        "SELECT id, pull_request_number, state, completion_code, request_authority, review_config_id FROM review_jobs ORDER BY rowid",
      )
      .all();
  // The previous rows end as superseded; the interrupted run is recorded as cancelled.
  expect(
    superseded.map((id) => rows().find((job) => job.id === id)).map((job) => [job?.state, job?.completion_code]),
  ).toEqual([
    ["CANCELLED", "superseded_evidence_epoch"],
    ["CANCELLED", "superseded_evidence_epoch"],
    ["CANCELLED", "superseded_evidence_epoch"],
  ]);
  expect(
    w.database.sqlite.query("SELECT state, outcome_code FROM review_runs WHERE job_id = ?").all(superseded[2]!),
  ).toEqual([{ state: "CANCELLED", outcome_code: "superseded_evidence_epoch" }]);
  const queued = rows().filter((job) => !superseded.includes(job.id));
  expect(
    queued.map(({ id: _id, ...job }) => job).sort((a, b) => a.pull_request_number - b.pull_request_number),
  ).toEqual([
    {
      pull_request_number: 7,
      state: "QUEUED",
      completion_code: null,
      request_authority: "assignment",
      review_config_id: identity!,
    },
    {
      pull_request_number: 8,
      state: "QUEUED",
      completion_code: null,
      request_authority: "manual",
      review_config_id: identity!,
    },
    {
      pull_request_number: 9,
      state: "QUEUED",
      completion_code: null,
      request_authority: "manual",
      review_config_id: identity!,
    },
  ]);
  const shown = (await cards(w)).filter((card) => [7, 8, 9].includes(card.pullRequestNumber));
  expect(shown.map((card) => [card.pullRequestNumber, card.kind]).sort()).toEqual([
    [7, "QUEUED"],
    [8, "QUEUED"],
    [9, "QUEUED"],
  ]);
  expect(shown.map((card) => card.jobId).sort()).toEqual(queued.map((job) => job.id).sort());

  // The control plane observes CI under the new identity; each review is then claimed and publishes once.
  await w.controlPass();
  for (let index = 0; index < 3; index += 1) expect(await w.work()).toBe(true);
  expect(await w.work()).toBe(false);
  expect([...w.posts].sort((a, b) => a.number - b.number)).toEqual([
    { slug: "acme/widget", number: 7, event: "APPROVE" },
    { slug: "acme/widget", number: 8, event: "COMMENT" },
    { slug: "acme/widget", number: 9, event: "COMMENT" },
  ]);
  expect(
    rows()
      .filter((job) => !superseded.includes(job.id))
      .map((job) => job.state),
  ).toEqual(["COMPLETED", "COMPLETED", "COMPLETED"]);
  await w.controlPass();
  expect(await w.work()).toBe(false);
  expect(w.posts).toHaveLength(3);
  expect((await cards(w)).filter((card) => card.kind === "INACTIVE")).toEqual([]);
}

test("a dashboard CI-setting change queues the queued and running reviews again under the new settings", async () => {
  const w = await makeWorld();
  try {
    await reviewsQueuedAgainAfterIdentityChange(w, async () => {
      expect(
        await w.http("/dashboard/api/repositories/settings", {
          body: { repositoryId: listed.id, ciSource: "graphql_status_check_rollup" },
        }),
      ).toMatchObject({ status: 200, body: { ciSource: "graphql_status_check_rollup", reviewsRequeued: true } });
    });
  } finally {
    w.database.close();
  }
});

test("a deploy with another review policy queues the queued and running reviews again under the new identity", async () => {
  const w = await makeWorld();
  try {
    // The row and its reviews carry the identity the previous build computed from its review policy.
    w.database.sqlite.query("UPDATE repositories SET review_config_id = ? WHERE id = ?").run("e".repeat(64), listed.id);
    await reviewsQueuedAgainAfterIdentityChange(w, () => w.restart());
    expect(stored(w, listed.id)!.reviewConfigId).toBe(listed.reviewConfigId);
  } finally {
    w.database.close();
  }
});

test("a setting turned off and on again keeps the live manual review on relaxation and queues it again on strengthening; it publishes once", async () => {
  const w = await makeWorld();
  try {
    w.pull("acme/widget", 8, "8".repeat(40), false);
    expect((await w.http("/dashboard/api/reviews", { body: { pullRequestUrl: url("acme/widget", 8) } })).status).toBe(
      202,
    );
    const [original] = w.jobs();
    const originalRow = () => w.database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(original!.id);
    const queuedRow = originalRow();

    // A true -> false relaxation keeps the execution identity and its live review.
    expect(
      await w.http("/dashboard/api/repositories/settings", {
        body: { repositoryId: listed.id, requirePassedCi: false },
      }),
    ).toMatchObject({ status: 200, body: { requirePassedCi: false, reviewsRequeued: false } });
    expect(stored(w, listed.id)).toMatchObject({
      requirePassedCi: false,
      reviewConfigId: listed.reviewConfigId,
    });
    expect(originalRow()).toEqual(queuedRow);
    expect(w.jobs()).toMatchObject([{ id: original!.id, state: "QUEUED", completion_code: null }]);
    expect((await cards(w)).find((card) => card.pullRequestNumber === 8)).toMatchObject({
      kind: "QUEUED",
      jobId: original!.id,
    });

    // Strengthening to required CI rotates the identity and queues the review again under it.
    expect(
      await w.http("/dashboard/api/repositories/settings", {
        body: { repositoryId: listed.id, requirePassedCi: true },
      }),
    ).toMatchObject({ status: 200, body: { requirePassedCi: true, reviewsRequeued: true } });
    expect(stored(w, listed.id)!.reviewConfigId).not.toBe(listed.reviewConfigId);
    const jobs = w.jobs();
    expect(jobs.map((job) => [job.id === original!.id, job.state, job.completion_code, job.request_authority])).toEqual(
      [
        [true, "CANCELLED", "superseded_evidence_epoch", "manual"],
        [false, "QUEUED", null, "manual"],
      ],
    );
    const queued = jobs.find((job) => job.id !== original!.id)!;
    expect((await cards(w)).find((card) => card.pullRequestNumber === 8)).toMatchObject({
      kind: "QUEUED",
      jobId: queued.id,
    });
    await w.controlPass();
    expect(await w.work()).toBe(true);
    expect(await w.work()).toBe(false);
    expect(w.posts).toEqual([{ slug: "acme/widget", number: 8, event: "COMMENT" }]);
    expect((await cards(w)).find((card) => card.pullRequestNumber === 8)).toMatchObject({ kind: "COMPLETED" });
  } finally {
    w.database.close();
  }
});

test("two dashboard CI-source changes queue the review under each new identity and back under its first row; it publishes once", async () => {
  const w = await makeWorld();
  try {
    w.pull("acme/widget", 8, "8".repeat(40), false);
    expect((await w.http("/dashboard/api/reviews", { body: { pullRequestUrl: url("acme/widget", 8) } })).status).toBe(
      202,
    );
    const [original] = w.jobs();
    for (const ciSource of ["graphql_status_check_rollup", "rest_check_runs"] as const)
      expect(
        await w.http("/dashboard/api/repositories/settings", { body: { repositoryId: listed.id, ciSource } }),
      ).toMatchObject({ status: 200, body: { reviewsRequeued: true } });
    // Back under its first identity, the review is its first row again; the row of the other identity is superseded.
    expect(
      w.jobs().map((job) => [job.id === original!.id, job.state, job.completion_code, job.request_authority]),
    ).toEqual([
      [true, "QUEUED", null, "manual"],
      [false, "CANCELLED", "superseded_evidence_epoch", "manual"],
    ]);
    expect((await cards(w)).find((card) => card.pullRequestNumber === 8)).toMatchObject({
      kind: "QUEUED",
      jobId: original!.id,
    });
    await w.controlPass();
    expect(await w.work()).toBe(true);
    expect(await w.work()).toBe(false);
    expect(w.posts).toEqual([{ slug: "acme/widget", number: 8, event: "COMMENT" }]);
    expect((await cards(w)).find((card) => card.pullRequestNumber === 8)).toMatchObject({ kind: "COMPLETED" });
  } finally {
    w.database.close();
  }
});

test("a deploy with another review policy: a queued manual review of an unregistered repository gets CI under the new identity and runs by its priority", async () => {
  const w = await makeWorld();
  try {
    // Four requested automatic reviews of the listed repository, queued at the default priority.
    for (const number of [1, 2, 3, 4]) await w.automatic(number, String(number).repeat(40));
    // A repository nobody added: a manual review of its PR 7 was stopped, the pull request was closed at that head
    // (an observation recorded without a review identity) and reopened with a new head.
    w.pull(ONE_OFF, 7, "6".repeat(40), false);
    expect((await w.http("/dashboard/api/reviews", { body: { pullRequestUrl: url(ONE_OFF, 7) } })).status).toBe(202);
    const stopped = w.jobs().find((job) => job.repository_id === ONE_OFF_ID)!;
    expect(await w.chat({ kind: "cancel", id: stopped.id })).toBe(`Stopped review job ${stopped.id}.`);
    w.repositories.recordCiSnapshot(ONE_OFF_ID, 7, "6".repeat(40), "CANCELLED");
    // A manual review of the new head, made critical.
    w.pull(ONE_OFF, 7, "7".repeat(40), false);
    expect((await w.http("/dashboard/api/reviews", { body: { pullRequestUrl: url(ONE_OFF, 7) } })).status).toBe(202);
    expect(await w.cli(["review", "priority", url(ONE_OFF, 7), "critical"])).toMatchObject({
      exit: 0,
      out: { data: { priority: 100 } },
    });
    expect(stored(w, ONE_OFF_ID)).toMatchObject({ listed: false, enabled: false });
    expect(w.jobs().map((job) => [job.pull_request_number, job.state])).toEqual([
      [1, "QUEUED"],
      [2, "QUEUED"],
      [3, "QUEUED"],
      [4, "QUEUED"],
      [7, "CANCELLED"],
      [7, "QUEUED"],
    ]);

    // The previous build computed another review policy: rows, reviews and CI observations carry its identity.
    for (const table of ["repositories", "review_jobs", "ci_snapshots"])
      w.database.sqlite.run(
        `UPDATE ${table} SET review_config_id = (CASE substr(review_config_id, 1, 1) WHEN 'f' THEN 'e' ELSE 'f' END) || substr(review_config_id, 2), policy_digest = '${"d".repeat(64)}' WHERE review_config_id IS NOT NULL`,
      );
    w.restart();
    const live = w.database.sqlite
      .query<{ pull_request_number: number; priority: number; review_config_id: string }, []>(
        "SELECT pull_request_number, priority, review_config_id FROM review_jobs WHERE state = 'QUEUED' ORDER BY pull_request_number",
      )
      .all();
    expect(live.map((job) => [job.pull_request_number, job.priority])).toEqual([
      [1, 0],
      [2, 0],
      [3, 0],
      [4, 0],
      [7, 100],
    ]);
    expect(live.find((job) => job.pull_request_number === 7)!.review_config_id).toBe(
      stored(w, ONE_OFF_ID)!.reviewConfigId!,
    );

    // The pending-CI window (four rows, requested heads first) is full of PRs 1-4.
    expect(w.repositories.listPendingCiObservations(4, true).map((pending) => pending.pullRequestNumber)).toEqual([
      1, 2, 3, 4,
    ]);

    // One control-plane pass reads CI under the new identity for every queued head, the unregistered one included:
    // the critical manual review runs first, then the others.
    await w.controlPass();
    // Its pull request was read again, but its repository was not listed for discovery: it stays manual-only.
    expect(w.listedRequests).not.toContain(ONE_OFF);
    expect(await w.work()).toBe(true);
    expect(w.posts).toEqual([{ slug: ONE_OFF, number: 7, event: "COMMENT" }]);
    for (let index = 0; index < 4; index += 1) expect(await w.work()).toBe(true);
    expect(await w.work()).toBe(false);
    expect(w.posts.map((post) => post.number)).toEqual([7, 1, 2, 3, 4]);
  } finally {
    w.database.close();
  }
});

/** Waits for a change that another connection, process or timer makes. */
async function until(condition: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await Bun.sleep(5);
  }
}

test("on the host the CLI requests reviews of any repository, lists and reprioritizes them and changes local lanes in the database; the worker picks each change up", async () => {
  const w = await makeWorld({ onDisk: true });
  const failures: unknown[] = [];
  let stop: ReturnType<typeof startReviewWorkerLifecycle> | undefined;
  try {
    w.pull(ONE_OFF, 7, "1".repeat(40), false);
    w.pull("acme/widget", 9, "3".repeat(40), false);
    // The review worker runs beside the CLI on its own connection, as the worker unit does.
    stop = startReviewWorkerLifecycle(w.repositories, {
      ...w.worker,
      reviewPollIntervalMs: 10,
      diagnose: (diagnostic) => failures.push(diagnostic),
    });
    await stop.startupReady;
    // Zero pauses new starts while the requests and the priority change land.
    const initialLocal = w.repositories.computeEnvironments.get("local")!;
    expect(await w.local(["env", "update", "local", String(initialLocal.revision), "--lanes", "0"])).toMatchObject({
      exit: 0,
      out: { data: { status: "updated", environment: { id: "local", laneLimit: 0 } } },
    });
    markLocalReady(w.repositories);
    expect(w.repositories.computeEnvironments.get("local")).toMatchObject({ laneLimit: 0, availableLanes: 0 });

    // A manual review of a repository that is not listed records it once, unlisted.
    const oneOff = await w.local(["review", "request", url(ONE_OFF, 7)]);
    expect(oneOff).toMatchObject({
      exit: 0,
      out: { data: { outcome: "accepted", jobs: [{ repositoryId: ONE_OFF_ID, state: "QUEUED" }] } },
    });
    expect(stored(w, ONE_OFF_ID)).toMatchObject({ externalId: ONE_OFF, listed: false, enabled: false });
    expect(listedIds((await w.local(["repo", "list"])).out?.data)).toEqual([listed.id]);
    const widget = await w.local(["review", "request", url("acme/widget", 9)]);
    expect(widget).toMatchObject({ exit: 0, out: { data: { outcome: "accepted" } } });
    const widgetJob = (widget.out?.data as { jobId: string }).jobId;
    // A repeated request is answered by the queued review, as on the dashboard.
    expect(await w.local(["review", "request", url(ONE_OFF, 7)])).toMatchObject({
      exit: 0,
      out: { data: { outcome: "live" } },
    });

    const queued = (await w.local(["review", "list", "--state", "QUEUED"])).out?.data as { id: string }[];
    expect(queued.map((job) => job.id).sort()).toEqual(
      w
        .jobs()
        .map((job) => job.id)
        .sort(),
    );
    expect(queued).toHaveLength(2);
    expect(await w.local(["review", "priority", url("acme/widget", 9), "critical"])).toMatchObject({
      exit: 0,
      out: { data: { status: "updated", jobId: widgetJob, priority: 100 } },
    });
    // The daemon's own control service reads the same rows.
    expect((await w.cli(["review", "show", widgetJob])).out?.data).toMatchObject({ priority: 100, state: "QUEUED" });
    await Bun.sleep(100);
    expect(w.jobs().map((job) => job.state)).toEqual(["QUEUED", "QUEUED"]);
    expect(w.posts).toEqual([]);

    // Raising local capacity and reconciling its new revision starts the higher-priority review first.
    const pausedLocal = w.repositories.computeEnvironments.get("local")!;
    expect(await w.local(["env", "update", "local", String(pausedLocal.revision), "--lanes", "1"])).toMatchObject({
      exit: 0,
      out: { data: { status: "updated", environment: { id: "local", laneLimit: 1 } } },
    });
    markLocalReady(w.repositories);
    await until(() => w.posts.length === 2);
    expect(w.posts).toEqual([
      { slug: "acme/widget", number: 9, event: "COMMENT" },
      { slug: ONE_OFF, number: 7, event: "COMMENT" },
    ]);
    await until(() => w.jobs().every((job) => job.state === "COMPLETED"));
    expect(await w.local(["env", "show", "local"])).toMatchObject({
      exit: 0,
      out: {
        data: {
          id: "local",
          configuredLanes: 1,
          onlineLanes: 1,
          availableLanes: 1,
          running: 0,
          reserved: 0,
          unresolved: 0,
        },
      },
    });
    expect(failures).toEqual([]);
  } finally {
    await stop?.();
    w.database.close();
  }
});

test("review cancel from another parang process on the host stops the worker's running review at its next heartbeat; nothing is posted", async () => {
  const w = await makeWorld({ onDisk: true });
  let stop: ReturnType<typeof startReviewWorkerLifecycle> | undefined;
  try {
    w.pull(ONE_OFF, 7, "1".repeat(40), false);
    expect((await w.local(["review", "request", url(ONE_OFF, 7)])).exit).toBe(0);
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    let abortReason: unknown;
    // The model session runs until its review is aborted, as a real session does.
    w.session.hook = async ({ signal }) => {
      started();
      await new Promise<void>((_, reject) => {
        const abort = (): void => {
          abortReason = signal?.reason;
          reject(signal?.reason);
        };
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
      });
    };
    stop = startReviewWorkerLifecycle(w.repositories, {
      ...w.worker,
      reviewPollIntervalMs: 10,
      reviewHeartbeatIntervalMs: 25,
      diagnose: () => {},
    });
    await running;
    const [job] = w.jobs();
    expect(job).toMatchObject({ state: "RUNNING" });
    const shown = (await w.local(["review", "show", job!.id])).out?.data as {
      cancellation: { kind: string; attempt: number };
    };
    const { kind, attempt } = shown.cancellation;
    expect(kind).toBe("execution");
    expect(attempt).toBeGreaterThan(0);

    // A separate `parang` process: no token, no control URL, no daemon; only the units' environment file.
    const child = Bun.spawn(
      [
        process.execPath,
        new URL("../src/cli/bin.ts", import.meta.url).pathname,
        "review",
        "cancel",
        job!.id,
        "--attempt",
        String(attempt),
        "--json",
      ],
      {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: w.directory!, PARANG_ENV_FILE: w.envFile! },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [exit, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(stderr).toBe("");
    expect(exit).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ ok: true, data: { status: "cancelled", jobId: job!.id } });

    // The worker's heartbeat finds its claim revoked and aborts the session.
    await until(() => abortReason !== undefined);
    expect((abortReason as Error).message).toBe("review claim revoked");
    await stop();
    stop = undefined;
    expect(w.jobs()).toMatchObject([{ id: job!.id, state: "CANCELLED", completion_code: "cancelled_by_dashboard" }]);
    expect(w.posts).toEqual([]);
  } finally {
    await stop?.();
    w.database.close();
  }
});
