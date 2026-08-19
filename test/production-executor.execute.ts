import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";

import { internalProductionReviewExecutor } from "../src/runtime/production.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import type { CommandRunner } from "../src/github-user/types.js";
import type { GjcReviewExecutorAdapter, GjcReviewExecutorRequest } from "../src/providers/gjc-review-executor.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { reviewExecutorWithCompleteCoverage, baseSha, config, headSha, job, populateCheckout } from "./production-executor.fixture.js";

type Guard = {
  readonly checks?: readonly { readonly name: string; readonly state: string; readonly bucket: string; readonly link: null; readonly workflow: null }[];
  readonly contexts?: readonly string[];
  readonly rules?: unknown;
  readonly protection?: Record<string, unknown>;
  readonly reviews?: unknown;
  readonly conversations?: unknown;
  readonly workflows?: unknown;
  readonly codeOwners?: string;
  readonly manifest?: string;
  readonly mergeQueue?: unknown;
  readonly mergeMethods?: readonly ("SQUASH" | "MERGE" | "REBASE")[];
  readonly failChecksAfterRequirements?: boolean;
};

export async function executeProduction(mergeMode: "auto" | "review_only", pullRequest: Pick<Awaited<ReturnType<GhGateway["getPullRequest"]>>, "state" | "isDraft" | "mergeable" | "baseRefOid"> = { state: "OPEN", isDraft: false, mergeable: "MERGEABLE", baseRefOid: baseSha }, guard: Guard = {}): Promise<{ readonly result: Awaited<ReturnType<typeof internalProductionReviewExecutor.execute>>; readonly merges: number; readonly mergeArgs: readonly string[]; readonly publishedBodies: readonly string[] }> {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.upsertRepository({ ...config.repositories[0]!, mergeMode });
  const workspaceRoot = await mkdtemp(`${tmpdir()}/parang-composition-`);
  database.sqlite.query("INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at, heartbeat_at, lease_expires_at, claim_token) VALUES (?, ?, ?, ?, ?, ?, 'RUNNING', ?, ?, ?, ?)")
    .run(job.id, job.repositoryId, job.pullRequestNumber, job.headSha, job.baseSha, job.reviewConfigId, job.requestedAt, "2026-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z", job.claimToken!);
  database.sqlite.query("INSERT INTO review_runs (id, job_id, attempt, state, started_at) VALUES (?, ?, 1, 'RUNNING', ?)")
    .run(job.claimToken!, job.id, "2026-01-01T00:00:00.000Z");
  let merges = 0;
  const publishedBodies: string[] = [];
  let requirementsObserved = false;
  let mergeArgs: readonly string[] = [];
  const runner: CommandRunner = async (command) => {
    if (command.command === "gh") {
      merges += 1;
      mergeArgs = command.args;
      return { exitCode: 0, stdout: "merged", stderr: "" };
    }
    if (command.args[0] === "init") await populateCheckout(command.cwd ?? workspaceRoot);
    if (command.args[0] === "rev-parse") {
      return { exitCode: 0, stdout: `${command.args.at(-1)?.startsWith(baseSha) ? baseSha : headSha}\n`, stderr: "" };
    }
    if (command.args[0] === "show") return { exitCode: 0, stdout: "export const sealed = true;\n", stderr: "" };
    if (command.args[0] === "diff" && command.args.includes("--name-status")) return { exitCode: 0, stdout: guard.manifest ?? "M\0reviewed.ts\0", stderr: "" };
    if (command.args[0] === "diff") return { exitCode: 0, stdout: "diff --git a/reviewed.ts b/reviewed.ts\n", stderr: "" };
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  const reviewExecutor = reviewExecutorWithCompleteCoverage();
  const executor: GjcReviewExecutorAdapter = {
    invoke: async (request: GjcReviewExecutorRequest) => {
      return reviewExecutor.invoke(request);
    },
  };
  try {
    const result = await internalProductionReviewExecutor.execute(job, {
      config: { ...config, repositories: [{ ...config.repositories[0]!, mergeMode }] }, repositories,
      gateway: {
        verifyUser: async () => ({ login: "owner" }),
        getPullRequest: async () => ({ number: 7, headRefOid: headSha, title: "Review target", body: "", ...pullRequest }),
        preflightRepository: async () => ({
          login: "owner",
          defaultBranch: "main",
          mergeMethods: guard.mergeMethods ?? ["SQUASH"],
          requiredChecks: ["CI"],
        }),
        getPullRequestChecks: async () => guard.failChecksAfterRequirements && requirementsObserved
          ? [{ name: "CI", state: "FAILURE", bucket: "fail", link: null, workflow: null }]
          : guard.checks ?? [{ name: "CI", state: "SUCCESS", bucket: "pass", link: null, workflow: null }],
        run: async (args) => {
          if (args[0] === "pr" && args[1] === "comment") publishedBodies.push(args.at(-1) ?? "");
          const endpoint = args[1] ?? "";
          if (endpoint.endsWith("/protection")) return { exitCode: 0, stdout: JSON.stringify(guard.protection ?? { url: "https://api.github.test/protection", name: "main", protection_url: "https://github.test/protection", required_status_checks: { contexts: guard.contexts ?? ["CI"], checks: (guard.contexts ?? ["CI"]).map((context) => ({ context })), strict: true }, required_pull_request_reviews: null, required_signatures: { enabled: false }, required_linear_history: { enabled: false }, required_conversation_resolution: { enabled: true }, required_deployments: null, restrictions: null, enforce_admins: { enabled: true }, allow_force_pushes: { enabled: false }, allow_deletions: { enabled: false }, block_creations: { enabled: false }, lock_branch: { enabled: false }, allow_fork_syncing: { enabled: false } }), stderr: "" };
          if (endpoint.includes("/rules/branches/")) {
            requirementsObserved = true;
            return { exitCode: 0, stdout: JSON.stringify([guard.rules ?? [{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "CI" }] } }]]), stderr: "" };
          }
          if (args[1] === "graphql") return { exitCode: 0, stdout: JSON.stringify(guard.conversations ?? { data: { repository: { pullRequest: { reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } } } } } }), stderr: "" };
          if (endpoint.includes("/pulls/7/reviews")) return { exitCode: 0, stdout: JSON.stringify([guard.reviews ?? []]), stderr: "" };
          if (endpoint.includes("/actions/runs")) return { exitCode: 0, stdout: JSON.stringify([guard.workflows ?? { total_count: 0, workflow_runs: [] }]), stderr: "" };
          if (endpoint.includes("/contents/")) return guard.codeOwners === undefined ? { exitCode: 404, stdout: "", stderr: "Not Found" } : { exitCode: 0, stdout: JSON.stringify({ type: "file", encoding: "base64", content: Buffer.from(guard.codeOwners).toString("base64") }), stderr: "" };
          if (endpoint.includes("/merge-queues/")) return { exitCode: 0, stdout: JSON.stringify(guard.mergeQueue ?? []), stderr: "" };
          if (endpoint.includes("/pulls/7/commits")) return { exitCode: 0, stdout: "[[]]", stderr: "" };
          return { exitCode: 0, stdout: "[]", stderr: "" };
        },
      },
      credential: { kind: "github_user", token: "test" }, executor,
      runner, workspaceRoot,
    });
    return { result, merges, mergeArgs, publishedBodies };
  } finally {
    database.close();
  }
}
