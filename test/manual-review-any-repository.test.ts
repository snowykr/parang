// Manual reviews of any accessible pull request, and the repository list's Remove and automatic-review toggle,
// through the real control and worker runtimes, the dashboard handler and the CLI.
// The GitHub gateway and the model session are the only fakes.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemonLifecycle } from "../src/cli/daemon/lifecycle.js";
import {
  createDashboardControls,
  createProductionPassedReviewDispatcher,
  createReviewIngress,
} from "../src/cli/daemon/run.js";
import { runCli } from "../src/cli/main.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { createProductionRepositoryCliApi } from "../src/cli/repository-api.js";
import type { ParangConfig } from "../src/config/types.js";
import { createControlService } from "../src/control/service.js";
import type { GhGateway, PullRequestReview } from "../src/github-user/gh-gateway.js";
import { GhApiError } from "../src/github-user/gh-gateway-repository.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import type { PullRequestRef, RepositoryRef } from "../src/github-user/types.js";
import { createDashboardHandler } from "../src/http/dashboard.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createProductionControlRuntime, createProductionReviewWorkerRuntime } from "../src/runtime/production.js";
import { createControlReviewReader } from "../src/storage/control-reviews.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { processCiObservation } from "../src/workers/ci-gate.js";
import { runOneReview } from "../src/workers/scheduler.js";

let workspaceRoot: string;
beforeAll(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), "parang-manual-any-repository-"));
});
afterAll(async () => {
  await rm(workspaceRoot, { recursive: true, force: true });
});

const BASE = "b".repeat(40);
const EPOCH = "2026-11-01T00:00:00.000Z";
const PASSED = [{ name: "CI", state: "success", bucket: "pass", link: null, workflow: null, running: false }];

const config: ParangConfig = { providers: { github: {} }, repositories: [] };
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
// The seeded identity, exactly as seedRepositoryPolicies computes it.
const listed = { ...listedBase, reviewConfigId: policyReviewConfigId(listedBase, config.providers) };
const ONE_OFF = "other/tool";

function analysisOutput(headSha: string): string {
  return JSON.stringify({
    schemaVersion: 1,
    headSha,
    baseSha: BASE,
    verdict: "APPROVED",
    summary: "No blocking findings.",
    findings: [],
    verification: ["Inspected immutable source."],
    limitations: [],
    axes: Object.fromEntries(
      ["A1", "A2", "A3", "A4", "A5"].map((axis) => [axis, { verdict: "APPROVED", coverage: "Reviewed." }]),
    ),
  });
}

interface Live {
  headSha: string;
  requested: boolean;
  authorLogin: string;
  reviews: PullRequestReview[];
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

async function makeWorld() {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.upsertRepository({ ...listed, policyDigest: gjcReviewPolicyDigest(), githubHost: "github.com" });
  /** GitHub's pull requests, keyed by lowercase `owner/name#number`; only these repositories exist. */
  const pulls = new Map<string, Live>();
  const existing = new Set(["acme/widget", ONE_OFF]);
  const key = (owner: string, repo: string, number: number) => `${owner}/${repo}#${number}`.toLowerCase();
  const pull = (slug: string, number: number, headSha: string, requested: boolean) =>
    pulls.set(`${slug}#${number}`.toLowerCase(), { headSha, requested, authorLogin: "contributor", reviews: [] });
  const notFound = () => new GhApiError(1, "gh: Not Found (HTTP 404)");
  const live = (pr: PullRequestRef): Live => {
    const found = pulls.get(key(pr.owner, pr.repo, pr.number));
    if (found === undefined) throw notFound();
    return found;
  };
  const view = (pr: PullRequestRef) => {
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
      state: "OPEN" as const,
      isDraft: false,
      mergeable: "MERGEABLE" as const,
    };
  };
  /** Repositories whose requested pull requests were listed (automatic discovery and review-path reads alike). */
  const listedRequests: string[] = [];
  const posts: Post[] = [];
  const gateway = {
    verifyUser: async () => ({ login: "reviewer", id: "101" }),
    getPullRequest: async (pr: PullRequestRef) => view(pr),
    getCoherentPullRequestObservation: async (pr: PullRequestRef) => {
      const pullRequest = view(pr);
      return {
        pullRequest,
        checks: [...PASSED],
        description: createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body }),
      };
    },
    listReviewRequestedPullRequests: async (repository: RepositoryRef) => {
      listedRequests.push(`${repository.owner}/${repository.repo}`.toLowerCase());
      return [...pulls.entries()]
        .filter(
          ([id, state]) => id.startsWith(`${repository.owner}/${repository.repo}#`.toLowerCase()) && state.requested,
        )
        .map(([id, state]) => ({
          number: Number(id.split("#")[1]),
          headSha: state.headSha,
          baseSha: BASE,
          requestedReviewers: ["reviewer"],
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

  const session: { hook?: (() => Promise<void> | void) | undefined } = {};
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
      createWorktree: async () => ({ path: "/reviews/manual-any-repository", cleanup: async () => {} }),
      runReviewSession: async (input) => {
        const hook = session.hook;
        session.hook = undefined;
        if (hook !== undefined) await hook();
        return { stdout: analysisOutput(input.headSha), stderr: "" };
      },
    },
  });
  const api = createProductionRepositoryCliApi({ config, repositories, gateway, webhookUrl: "", webhookSecret: "" });
  const controls = createDashboardControls(
    repositories,
    control,
    3,
    api,
    createReviewIngress(repositories, control, gjcReviewPolicyDigest()),
  );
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
  const cli = async (argv: readonly string[]) => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const exit = await runCli([...argv, "--json"], {
      control: service,
      io: { writeStdout: (value) => stdout.push(value), writeStderr: (value) => stderr.push(value) },
    });
    const parse = (chunks: string[]): unknown => (chunks.length === 0 ? undefined : JSON.parse(chunks.join("")));
    return { exit, out: parse(stdout) as { data?: unknown } | undefined, err: parse(stderr) };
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
    repositories,
    pulls,
    pull,
    posts,
    listedRequests,
    session,
    http,
    cli,
    jobs,
    rows,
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
        source: "poll",
        requestedAt: EPOCH,
      });
      const observation = await control.refreshCi(listed, number, headSha);
      const admitted = processCiObservation(repositories, observation!);
      if (admitted.job === null) throw new Error("automatic review was not admitted");
      return admitted.job.id;
    },
  };
}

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
