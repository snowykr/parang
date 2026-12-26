import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startReviewWorkerLifecycle } from "../src/cli/daemon/review-worker.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { nativeAnalysisDigest, parseNativeReviewAnalysis } from "../src/review/analysis.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createProductionReviewWorkerRuntime } from "../src/runtime/production.js";
import type { RemoteReviewCompute } from "../src/runtime/remote-review-compute.js";
import { type ReviewAgentResult, reviewAgentResultDigest } from "../src/runtime/review-agent-protocol.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { setLocalLaneLimit } from "./fixtures/compute-environment.js";
import { isPullRequestSourceRead, pullRequestSourceResponse } from "./fixtures/review-source.js";

const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const graph = { headSha, baseSha, mergeBaseSha: baseSha };
const LANES = 20;

let workspaceRoot: string;
beforeEach(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), "parang-lane-throughput-"));
});
afterEach(async () => {
  await rm(workspaceRoot, { recursive: true, force: true });
});

async function until(check: () => boolean, label: string, timeoutMs = 20_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`Timed out: ${label}`);
    await Bun.sleep(5);
  }
}

function readyTwentyLaneHost(repositories: Repositories) {
  setLocalLaneLimit(repositories, 0);
  const store = repositories.computeEnvironments;
  let remote = store.add({ label: "Twenty lanes", laneLimit: LANES, connection: { host: "worker.example" } });
  const encoded = Buffer.concat([
    Buffer.from([0, 0, 0, 11]),
    Buffer.from("ssh-ed25519"),
    Buffer.from([0, 0, 0, 32]),
    Buffer.alloc(32, 7),
  ]);
  const key = {
    publicKey: `ssh-ed25519 ${encoded.toString("base64")}`,
    fingerprint: `SHA256:${createHash("sha256").update(encoded).digest("base64").replace(/=+$/, "")}`,
  };
  expect(store.recordHostKeyCandidate(remote.id, remote.revision, key)).toBeTrue();
  remote = store.approveHostKey(remote.id, remote.revision, key.fingerprint);
  expect(
    store.recordObservation(remote.id, {
      configurationRevision: remote.revision,
      agentIncarnation: "incarnation",
      status: "ready",
      ready: true,
      compatible: true,
      reconciled: true,
      heartbeatAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }),
  ).toBeTrue();
  return remote;
}

// #258 and #262: before 0.5.5 the next review of a repository waited for the controller's evidence of the one before it.
test("twenty lanes fill from one repository's batch while the controller has finished no evidence", async () => {
  const database = new ParangDatabase(":memory:");
  let stop: ReturnType<typeof startReviewWorkerLifecycle> | undefined;
  const evidenceGate = Promise.withResolvers<void>();
  const resultGate = Promise.withResolvers<void>();
  try {
    const repositories = new Repositories(database);
    const store = repositories.computeEnvironments;
    const remote = readyTwentyLaneHost(repositories);
    const description = createDescriptionObservationV1({ title: "Batch", body: "Batch body" });
    // The busy repository is queued first, so the other one has to get past it.
    const batch = [
      ...Array.from({ length: LANES - 2 }, (_, index) => ({ name: "busy", number: index + 1 })),
      { name: "other", number: 1 },
      { name: "other", number: 2 },
    ];
    for (const name of ["busy", "other"]) {
      const settings = {
        id: name,
        provider: "github" as const,
        externalId: `acme/${name}`,
        owner: "acme",
        name,
        defaultBranch: "main",
        enabled: true,
        requirePassedCi: false,
      };
      const reviewConfigId = policyReviewConfigId(settings, "github.com");
      const policyDigest = gjcReviewPolicyDigest();
      repositories.upsertRepository({ ...settings, githubHost: "github.com", reviewConfigId, policyDigest });
      for (const { number } of batch.filter((item) => item.name === name)) {
        repositories.insertOrGetReviewDescriptionSnapshot({
          repositoryId: name,
          pullRequestNumber: number,
          headSha,
          baseSha,
          observedDescriptionDigest: description.observedDescriptionDigest,
          projectionDigest: description.projection.projectionDigest,
          projection: description.projection,
        });
        repositories.recordCiSnapshot(name, number, headSha, "PASSED");
        expect(
          repositories.enqueueReviewForPassedHead(
            name,
            number,
            headSha,
            {
              baseSha,
              reviewConfigId,
              policyDigest,
              observedDescriptionDigest: description.observedDescriptionDigest,
              projectionDigest: description.projection.projectionDigest,
            },
            undefined,
            true,
            0,
            "manual",
          ),
        ).not.toBeNull();
      }
    }

    const analysis = JSON.stringify({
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
    const result: ReviewAgentResult = {
      category: "analysis_completed",
      analysis,
      diagnostic: "remote execution drained",
      sourceDigest: sha256Hex(canonicalizeJson(graph)),
      synthesisDigest: nativeAnalysisDigest(parseNativeReviewAnalysis(analysis, headSha, baseSha)),
    };
    const descriptorDigest = "d".repeat(64);
    const preparing = new Map<string, number>();
    const firstWaveBarrier = Promise.withResolvers<void>();
    const sharedPoolBarrier = Promise.withResolvers<void>();
    const firstWave: string[] = [];
    let preparationsEntered = 0;
    let hostPeak = 0;
    let repositoryPeak = 0;
    const started: string[] = [];
    const acknowledged: string[] = [];
    let evidenceFinished = 0;
    const posts: string[] = [];
    const compute: RemoteReviewCompute = {
      execute: async (input) => {
        const token = input.attemptId;
        const { name } = input.repository;
        input.onPreparationStage?.("descriptor");
        expect(
          store.transitionReservation(token, "RESERVED", "DISPATCHING", {
            agentId: "agent",
            agentIncarnation: "incarnation",
            descriptorDigest,
          }),
        ).toBeTrue();
        input.onPreparationDispatched?.(60_000);
        preparing.set(name, (preparing.get(name) ?? 0) + 1);
        repositoryPeak = Math.max(repositoryPeak, ...preparing.values());
        hostPeak = Math.max(
          hostPeak,
          [...preparing.values()].reduce((sum, count) => sum + count, 0),
        );
        // Hold the first four preparations until they are genuinely concurrent,
        // then hold the busy-only wave until it borrows the whole shared pool.
        if (++preparationsEntered <= 4) {
          firstWave.push(`${name}#${input.pullRequestNumber}`);
          if (preparationsEntered === 4) firstWaveBarrier.resolve();
          await firstWaveBarrier.promise;
        } else {
          if (name === "busy" && preparing.get("busy") === 4) sharedPoolBarrier.resolve();
          await sharedPoolBarrier.promise;
        }
        preparing.set(name, preparing.get(name)! - 1);
        expect(store.transitionReservation(token, "DISPATCHING", "RUNNING")).toBeTrue();
        input.onExecutionAdmitted?.(60_000);
        started.push(`${name}#${input.pullRequestNumber}`);
        await resultGate.promise;
        return {
          kind: "analysis_completed",
          stdout: analysis,
          result,
          delivery: {
            attemptId: token,
            environmentId: remote.id,
            agentIncarnation: "incarnation",
            descriptorDigest,
            resultDigest: reviewAgentResultDigest(result),
          },
        };
      },
      acknowledge: async (delivery) => {
        acknowledged.push(delivery.attemptId);
      },
      reject: async () => {
        throw new Error("No result may be rejected");
      },
    };
    const pullRequest = (number: number) => ({
      number,
      headRefOid: headSha,
      baseRefOid: baseSha,
      baseRefName: "main",
      title: "Batch",
      body: "Batch body",
      authorLogin: "contributor",
      requestedReviewers: ["reviewer"],
      state: "OPEN" as const,
      isDraft: false,
      mergeable: "MERGEABLE" as const,
    });
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      remoteReviewCompute: compute,
      environment: { PARANG_GITHUB_USER_TOKEN: "publisher-secret", PARANG_WORKSPACE_ROOT: workspaceRoot },
      seams: {
        gateway: {
          verifyUser: async () => ({ id: "101", login: "reviewer" }),
          getPullRequest: async (pr: { number: number }) => pullRequest(pr.number),
          getCoherentPullRequestObservation: async (pr: { number: number }) => ({
            pullRequest: pullRequest(pr.number),
            description,
            checks: [],
          }),
          getPullRequestReviews: async () => [],
          getPullRequestChecks: async () => [],
          run: async (args: readonly string[], stdin?: string) => {
            if (isPullRequestSourceRead(args)) return pullRequestSourceResponse(args, pullRequest(0));
            if (!args.includes("POST")) throw new Error(`Unexpected GitHub command: ${args.join(" ")}`);
            const target = args.find((arg) => /^repos\/.*\/reviews$/.test(arg))!;
            posts.push(target);
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                id: posts.length,
                commit_id: JSON.parse(String(stdin)).commit_id,
                state: "APPROVED",
                submitted_at: new Date().toISOString(),
              }),
            };
          },
        } as unknown as GhGateway,
        prepareRemoteEvidence: async ({ attemptId }) => {
          await evidenceGate.promise;
          evidenceFinished++;
          return {
            attemptId,
            generationId: "generation",
            gitDir: join(workspaceRoot, ".repository-evidence", attemptId),
            graph,
          };
        },
        createWorktree: async () => {
          throw new Error("Remote assignment must not create a local checkout");
        },
        runReviewSession: async () => {
          throw new Error("Remote assignment must not start local GJC");
        },
        reviewSessionTimeoutMs: 60_000,
        remoteObservationIntervalMs: 60_000,
      },
    });
    const { probeLocalReadiness: _probeLocalReadiness, ...worker } = runtime;
    const diagnostics: unknown[] = [];
    stop = startReviewWorkerLifecycle(repositories, {
      ...worker,
      diagnose: ({ error }) => diagnostics.push(error),
      reviewPollIntervalMs: 5,
      reviewHeartbeatIntervalMs: 10_000,
      leaseReconciliationIntervalMs: 60_000,
    });
    await until(() => started.length === LANES || diagnostics.length > 0, "every lane running");
    expect(diagnostics).toEqual([]);
    expect(store.get(remote.id)).toMatchObject({ running: LANES, reserved: 0, availableLanes: 0 });
    expect({ evidenceFinished, posts: posts.length }).toEqual({ evidenceFinished: 0, posts: 0 });
    // All four shared preparation permits run concurrently: competing repositories share them fairly,
    // and once the other repository is exhausted the busy repository borrows the whole pool.
    expect([...firstWave].sort()).toEqual(["busy#1", "busy#2", "other#1", "other#2"]);
    expect(repositoryPeak).toBe(4);
    expect(hostPeak).toBe(4);
    expect(Math.max(started.indexOf("other#1"), started.indexOf("other#2"))).toBeLessThan(LANES / 2);

    // Results that arrive first still wait for the controller's own evidence.
    resultGate.resolve();
    await Bun.sleep(50);
    expect({ acknowledged: acknowledged.length, posts: posts.length }).toEqual({ acknowledged: 0, posts: 0 });
    evidenceGate.resolve();
    const completed = () =>
      database.sqlite
        .query<{ count: number }, []>("SELECT count(*) AS count FROM review_jobs WHERE state='COMPLETED'")
        .get()!.count;
    await until(() => completed() === LANES || diagnostics.length > 0, "every review published");
    expect(diagnostics).toEqual([]);
    expect(posts.sort()).toEqual(batch.map(({ name, number }) => `repos/acme/${name}/pulls/${number}/reviews`).sort());
    expect(new Set(acknowledged).size).toBe(LANES);
    expect(database.sqlite.query("SELECT count(*) AS count FROM review_runs").get()).toEqual({ count: LANES });
  } finally {
    evidenceGate.resolve();
    resultGate.resolve();
    await stop?.();
    database.close();
  }
}, 60_000);
