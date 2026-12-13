import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { ComputeSessionManager } from "../src/runtime/compute-session-manager.js";
import { createComputeSourceBundle, readComputeSourceInventory } from "../src/runtime/compute-source-cache.js";
import {
  type ComputeSshSession,
  openComputeSshSession,
  resolveComputeSshEndpoint,
} from "../src/runtime/compute-ssh.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createProductionReviewWorkerRuntime } from "../src/runtime/production.js";
import { populateFromRepositoryCache, retainRepositoryEvidence } from "../src/runtime/repository-object-cache.js";
import { ReviewAgentJournal } from "../src/runtime/review-agent-journal.js";
import { ReviewAgentFrameDecoder, type ReviewAgentMessage } from "../src/runtime/review-agent-protocol.js";
import { ParangDatabase } from "../src/storage/database.js";
import { RemoteWorktreeCustody } from "../src/storage/remote-worktree-custody.js";
import { Repositories, type ReviewJob } from "../src/storage/repositories.js";
import { runOneReview } from "../src/workers/scheduler.js";
import { markLocalReady } from "./fixtures/compute-environment.js";
import {
  assertRemoteComputeSshPrerequisites,
  createRemoteComputeSshFixture,
  eventually,
  remoteComputeIntegrationFlag,
} from "./fixtures/remote-compute-sshd.js";
import { isPullRequestSourceRead, pullRequestSourceResponse } from "./fixtures/review-source.js";

async function git(args: string[], cwd: string): Promise<string> {
  const child = Bun.spawn(["git", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    env: {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: "/dev/null",
      LANG: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(`Fixture Git ${args[0]} failed (${code}): ${stderr}`);
  return stdout.trim();
}

// Only the fail-closed, explicitly invoked isolated Linux runner registers this
// suite. Ordinary bun test must not hide an unsupported host behind a skip.
if (process.env[remoteComputeIntegrationFlag] === "1") {
  test("real coordinator schedules local+SSH, transfers immutable Git, reconciles dropped SSH, seals once, and releases only the drained lane", async () => {
    await assertRemoteComputeSshPrerequisites();
    const root = await mkdtemp("/run/parang-coordinator-integration-");
    const database = new ParangDatabase(join(root, "controller.sqlite"));
    // A separate connection observes durable controller state, not an in-memory
    // imitation of the registry or its reservation/receipt transitions.
    const observerDatabase = new ParangDatabase(join(root, "controller.sqlite"));
    const repositories = new Repositories(database);
    const observer = new Repositories(observerDatabase);
    const store = repositories.computeEnvironments;
    let remote = store.add({
      label: "Real loopback SSH coordinator",
      laneLimit: 1,
      priority: 100,
      connection: { host: "127.0.0.1" },
    });
    const fixture = await createRemoteComputeSshFixture(remote.id, { coordinator: true });
    const journal = new ReviewAgentJournal(join(fixture.runtimeRoot, "attempts.sqlite"));
    const ledger = new Database(join(fixture.runtimeRoot, "fixture-supervisors.sqlite"), { readonly: true });
    const transports: ComputeSshSession[] = [];
    const transportExits: { exitCode: number; stderr: string }[] = [];
    const sent: ReviewAgentMessage[] = [];
    const dispatched: ReviewJob[] = [];
    let remoteWork: Promise<boolean> | undefined;
    let localWork: Promise<boolean> | undefined;
    let localHeartbeat: ReturnType<typeof setInterval> | undefined;
    let releaseLocal!: () => void;
    const localGate = new Promise<void>((resolve) => {
      releaseLocal = resolve;
    });
    let posts = 0;
    let prepared = 0;
    let acknowledged = 0;
    const manager = new ComputeSessionManager({
      store,
      custody: new RemoteWorktreeCustody(database),
      policyDigest: gjcReviewPolicyDigest(),
      readPreset: async () => "controlled-provider",
      runtimeVersion: "integration-1",
      hasLiveClaim: (jobId, token) => repositories.hasLiveReviewClaim(jobId, token),
      hasCurrentClaim: (jobId, token) => repositories.hasCurrentReviewClaim(jobId, token),
      heartbeat: (jobId, token, evidence) => repositories.heartbeatRemoteReviewJob(jobId, token, evidence),
      readAcceptedResult: (token) => repositories.readAcceptedComputeResult(token),
      readNegativeResult: (token) => repositories.readNegativeComputeResult(token),
      recordNegativeResult: (receipt) => repositories.recordNegativeComputeResult(receipt),
      cancelUnrestoredAttempt: (jobId, token) => repositories.cancelUnrestoredComputeAttempt(jobId, token),
      convergeRemoteReviewDrain: (proof) => repositories.convergeRemoteReviewDrain(proof),
      readOrphanResult: (token) => repositories.readOrphanComputeResult(token),
      recordOrphanResult: (receipt) => repositories.recordOrphanComputeResult(receipt),
      pollIntervalMs: 25,
      responseTimeoutMs: 30_000,
      reconnectBaseMs: 100,
      reconnectMaxMs: 500,
      reconnectGraceMs: 30_000,
      resolveEndpoint: async (...args) => ({
        ...(await resolveComputeSshEndpoint(...args)),
        identityFile: fixture.config.identityFile!,
      }),
      connect: async (config, options) => {
        const transport = await openComputeSshSession(config, options);
        transports.push(transport);
        void transport.exited.then(
          (exit) => {
            transportExits.push({
              ...exit,
              stderr: exit.stderr.replaceAll(fixture.root, "<fixture-root>").slice(-2048),
            });
          },
          (error: unknown) => {
            transportExits.push({ exitCode: -1, stderr: String(error) });
          },
        );
        const decoder = new ReviewAgentFrameDecoder();
        return {
          stdout: transport.stdout,
          exited: transport.exited,
          close: () => transport.close(),
          write: async (bytes) => {
            for (const message of decoder.push(bytes)) {
              sent.push(message);
              if (message.type === "result_ack") {
                // A real production seal and exact acceptance must already be
                // committed before any ACK crosses the encrypted transport.
                const receipt = observer.readAcceptedComputeResult(message.attemptId);
                expect(receipt).toMatchObject({
                  descriptorDigest: message.descriptorDigest,
                  resultDigest: message.resultDigest,
                });
                expect(
                  observerDatabase.sqlite
                    .query("SELECT identity_digest,body FROM review_publication_intents WHERE identity_digest=?")
                    .get(receipt!.sealIdentityDigest),
                ).toMatchObject({
                  identity_digest: receipt!.sealIdentityDigest,
                  body: expect.stringContaining("Controlled integration result"),
                });
                acknowledged++;
              }
            }
            await transport.write(bytes);
          },
        };
      },
    });
    try {
      const source = join(root, "source");
      const workspaceRoot = join(root, "workspace");
      await mkdir(source, { mode: 0o700 });
      await mkdir(workspaceRoot, { mode: 0o700 });
      await git(["init", "--quiet"], source);
      await git(["config", "user.name", "Isolated fixture"], source);
      await git(["config", "user.email", "fixture@example.invalid"], source);
      // An actual nontrivial ancestor blob makes the subsequent warm/cold
      // comparison measure avoided Git history, not different requested tips.
      await writeFile(
        join(source, "history.txt"),
        Array.from(
          { length: 4096 },
          (_, i) => `${i.toString(16)}:immutable-fixture-history-${((i * 2654435761) >>> 0).toString(16)}\n`,
        ).join(""),
      );
      await writeFile(join(source, "value.ts"), "export const value = 1;\n");
      await git(["add", "."], source);
      await git(["commit", "--quiet", "-m", "base"], source);
      const baseSha = await git(["rev-parse", "HEAD"], source);
      await writeFile(join(source, "value.ts"), "export const value = 2;\n");
      await git(["commit", "--quiet", "-am", "head"], source);
      const headSha = await git(["rev-parse", "HEAD"], source);
      const settings = {
        id: "coordinator-integration",
        provider: "github" as const,
        externalId: "fixture/widget",
        owner: "fixture",
        name: "widget",
        defaultBranch: "main",
        enabled: true,
        requirePassedCi: false,
      };
      const repository = {
        ...settings,
        githubHost: "github.com",
        reviewConfigId: policyReviewConfigId(settings, "github.com"),
        policyDigest: gjcReviewPolicyDigest(),
      };
      repositories.upsertRepository(repository);
      const description = createDescriptionObservationV1({
        title: "Coordinator integration",
        body: "Controlled offline provider; no model or GitHub network calls.",
      });
      const pullRequest = (number: number) => ({
        number,
        headRefOid: headSha,
        baseRefOid: baseSha,
        baseRefName: "main",
        title: "Coordinator integration",
        body: "Controlled offline provider; no model or GitHub network calls.",
        authorLogin: "contributor",
        requestedReviewers: ["reviewer"],
        state: "OPEN" as const,
        isDraft: false,
        mergeable: "MERGEABLE" as const,
      });
      const gateway = {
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
          if (!args.includes("POST")) throw new Error(`Unexpected fixture GitHub command: ${args.join(" ")}`);
          posts++;
          const payload = JSON.parse(String(stdin));
          expect(payload.commit_id).toBe(headSha);
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              id: 123,
              commit_id: payload.commit_id,
              state: "APPROVED",
              submitted_at: new Date().toISOString(),
            }),
          };
        },
      } as unknown as GhGateway;
      const runtime = await createProductionReviewWorkerRuntime({
        config: { providers: { github: {} }, gjc: { preset: "controlled-provider" } },
        repositories,
        remoteReviewCompute: manager,
        environment: {
          PARANG_GITHUB_USER_TOKEN: "offline-fixture-token-never-transferred",
          PARANG_WORKSPACE_ROOT: workspaceRoot,
        },
        seams: {
          gateway,
          reviewSessionTimeoutMs: 90_000,
          remoteObservationIntervalMs: 60_000,
          createWorktree: async () => {
            throw new Error("Remote dispatch must not create a controller checkout");
          },
          runReviewSession: async () => {
            throw new Error("Remote dispatch must not run a controller provider");
          },
          prepareRemoteEvidence: async (input) => {
            prepared++;
            await populateFromRepositoryCache({
              ...input,
              host: "github.com",
              url: source,
              git: (gitDir, ...args) => git([`--git-dir=${gitDir}`, ...args], "/"),
            });
            return retainRepositoryEvidence({ ...input, host: "github.com" });
          },
        },
      });
      remote = store.update(remote.id, remote.revision, {
        connection: {
          host: fixture.config.host,
          user: "root",
          port: fixture.config.port!,
          entrypoint: fixture.config.entrypoint,
          executionMode: "native",
        },
      });
      const local = store.get("local")!;
      store.confirmLocal(local.revision, { laneLimit: 1 });
      markLocalReady(repositories);
      localHeartbeat = setInterval(() => markLocalReady(repositories), 1000);
      manager.start();
      await eventually(() => store.get(remote.id)?.hostKeyCandidate !== null, "real key discovery candidate", 30_000);
      const candidate = store.get(remote.id)!.hostKeyCandidate!;
      expect(candidate).toEqual(fixture.config.hostKey);
      expect(store.get(remote.id)?.pinnedHostKey).toBeNull();
      expect(store.get(remote.id)?.availableLanes).toBe(0);
      remote = store.approveHostKey(remote.id, store.get(remote.id)!.revision, candidate.fingerprint);
      await eventually(
        () => store.get(remote.id)?.availableLanes === 1,
        "authenticated compatible reconciled coordinator readiness",
        45_000,
      );
      expect(transports).toHaveLength(1);
      for (const number of [1, 2, 3]) {
        repositories.insertOrGetReviewDescriptionSnapshot({
          repositoryId: repository.id,
          pullRequestNumber: number,
          headSha,
          baseSha,
          observedDescriptionDigest: description.observedDescriptionDigest,
          projectionDigest: description.projection.projectionDigest,
          projection: description.projection,
        });
        repositories.recordCiSnapshot(repository.id, number, headSha, "PASSED");
        expect(
          repositories.enqueueReviewForPassedHead(
            repository.id,
            number,
            headSha,
            {
              baseSha,
              reviewConfigId: repository.reviewConfigId,
              policyDigest: repository.policyDigest,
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
      remoteWork = runOneReview(repositories, async (job) => {
        dispatched.push(job);
        expect(job.environmentId).toBe(remote.id);
        return runtime.executeReview(job);
      });
      localWork = runOneReview(repositories, async (job) => {
        dispatched.push(job);
        expect(job.environmentId).toBe("local");
        // The local controlled executor deliberately holds its independently
        // scheduled slot while the production remote adapter publishes.
        await localGate;
        return { verdict: "APPROVED", detail: { provider: "controlled-local-scheduler-fixture", publication: "none" } };
      });
      await Promise.race([
        eventually(
          async () => (await fixture.launchCount()) === 1,
          "real native remote provider launched after verified source ACK",
          45_000,
        ),
        remoteWork.then(() => {
          throw new Error(
            `Remote review settled before provider release: ${JSON.stringify(observerDatabase.sqlite.query("SELECT state,error,completion_code FROM review_jobs WHERE pull_request_number=1").get())}`,
          );
        }),
      ]);
      expect(dispatched.map((job) => job.environmentId)).toEqual([remote.id, "local"]);
      const remoteJob = dispatched[0]!;
      const localJob = dispatched[1]!;
      expect(
        await runOneReview(repositories, async () => {
          throw new Error("A full environment cannot dispatch a third job");
        }),
      ).toBeFalse();
      expect(store.get(remote.id)).toMatchObject({ availableLanes: 0, running: 1 });
      expect(store.get("local")).toMatchObject({ availableLanes: 0, reserved: 1 });
      expect(
        ledger.query("SELECT state FROM controller_worktree_executions_v1 WHERE id=?").get(remoteJob.claimToken!),
      ).toEqual({ state: "OPEN" });
      expect(sent.filter((message) => message.type === "source_begin")).toHaveLength(1);
      expect(sent.filter((message) => message.type === "start")).toHaveLength(1);

      // Drop only the actual encrypted attachment. No reservation, drain, or
      // receipt is written by this test: the real manager owns reconciliation.
      await transports[0]!.close();
      await eventually(
        () => observer.computeEnvironments.listReservations(remote.id)[0]?.state === "UNRESOLVED",
        "disconnect preserves occupied remote lane",
      );
      expect(observer.computeEnvironments.get(remote.id)).toMatchObject({
        onlineLanes: 0,
        availableLanes: 0,
        unresolved: 1,
      });
      expect(observer.computeEnvironments.get("local")).toMatchObject({
        onlineLanes: 1,
        availableLanes: 0,
        reserved: 1,
      });
      expect(journal.get(remoteJob.claimToken!)?.state).toBe("running");
      await eventually(
        () =>
          transports.length === 2 && store.get(remote.id)?.status === "ready" && store.get(remote.id)?.running === 1,
        "same-incarnation live attempt reconciles over replacement SSH",
        45_000,
      );
      expect(journal.get(remoteJob.claimToken!)?.descriptor.agentIncarnation).toBe(remoteJob.environmentIncarnation);
      expect(await fixture.launchCount()).toBe(1);
      expect(sent.filter((message) => message.type === "source_begin")).toHaveLength(1);
      expect(sent.filter((message) => message.type === "start")).toHaveLength(1);
      expect(
        sent.some(
          (message) =>
            message.type === "reconcile" &&
            message.attempts.some((attempt) => attempt.attemptId === remoteJob.claimToken),
        ),
      ).toBeTrue();
      await fixture.releaseProvider();
      expect(await remoteWork).toBeTrue();
      await eventually(
        () =>
          journal.get(remoteJob.claimToken!)?.resultAcknowledged === true && store.get(remote.id)?.availableLanes === 1,
        "native drain releases remote and real durable acceptance permits ACK",
      );
      expect(posts).toBe(1);
      expect(acknowledged).toBeGreaterThanOrEqual(1);
      expect(prepared).toBe(1);
      expect(JSON.stringify(sent)).not.toContain("offline-fixture-token-never-transferred");
      expect(await fixture.launchCount()).toBe(1);
      expect(observer.readAcceptedComputeResult(remoteJob.claimToken!)).not.toBeNull();
      expect(
        ledger.query("SELECT state FROM controller_worktree_executions_v1 WHERE id=?").get(remoteJob.claimToken!),
      ).toEqual({ state: "DRAINED" });
      expect(observer.computeEnvironments.listReservations(remote.id)).toMatchObject([
        {
          state: "RELEASED",
          acceptedAt: expect.any(String),
          resultDigest: expect.any(String),
          sealIdentityDigest: expect.any(String),
        },
      ]);
      expect(observer.computeEnvironments.listReservations("local")).toMatchObject([
        { claimToken: localJob.claimToken, state: "RESERVED" },
      ]);
      expect(observer.computeEnvironments.get("local")?.availableLanes).toBe(0);
      expect(observerDatabase.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(remoteJob.id)).toEqual({
        state: "COMPLETED",
      });
      releaseLocal();
      expect(await localWork).toBeTrue();
      expect(observer.computeEnvironments.get("local")?.availableLanes).toBe(1);
      expect(observer.computeEnvironments.get(remote.id)?.availableLanes).toBe(1);
      expect(posts).toBe(1);
      expect(observerDatabase.sqlite.query("SELECT state FROM review_jobs WHERE pull_request_number=3").get()).toEqual({
        state: "QUEUED",
      });
      expect(observerDatabase.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);

      // Compare the same next-head graph both ways. These are generated bundle
      // bytes, not SSH wire bytes or a timing/speedup claim; no second review is
      // published merely to collect a cache-size measurement.
      const prerequisiteShas = await readComputeSourceInventory({
        cacheRoot: join(fixture.runtimeRoot, "source-cache"),
        repositoryId: repository.id,
      });
      expect(prerequisiteShas).toContain(headSha);
      await writeFile(join(source, "value.ts"), "export const value = 3;\n");
      await git(["commit", "--quiet", "-am", "next head"], source);
      const nextHead = await git(["rev-parse", "HEAD"], source);
      const bare = join(root, "comparison.git");
      await git(["clone", "--bare", "--quiet", source, bare], root);
      const comparison = { gitDir: bare, headSha: nextHead, baseSha, transferRoot: join(root, "bundle-comparison") };
      const cold = await createComputeSourceBundle({ ...comparison, transferId: "cold", prerequisiteShas: [] });
      const warm = await createComputeSourceBundle({ ...comparison, transferId: "warm", prerequisiteShas });
      const coldBytes = (await stat(cold.bundlePath)).size;
      const warmBytes = (await stat(warm.bundlePath)).size;
      expect(warm.prerequisiteShas).toContain(headSha);
      expect(warmBytes).toBeLessThan(coldBytes);
      const transferred = sent
        .filter(
          (message): message is Extract<ReviewAgentMessage, { type: "source_begin" }> =>
            message.type === "source_begin",
        )
        .reduce((total, message) => total + message.bytes, 0);
      console.info(
        `coordinator SSH evidence: attachments=${transports.length} providerLaunches=${await fixture.launchCount()} publicationCalls=${posts} initialTransferBundleBytes=${transferred} sameNextHeadColdBundleBytes=${coldBytes} sameNextHeadWarmBundleBytes=${warmBytes}`,
      );
    } catch (error) {
      throw new Error(
        `${String(error)}\n${fixture.diagnostics()}\ntransportExits=${JSON.stringify(transportExits.slice(-4))}\nregistry=${JSON.stringify(store.list().map(({ id, status, diagnostic, onlineLanes, availableLanes, reserved, running, unresolved }) => ({ id, status, diagnostic, onlineLanes, availableLanes, reserved, running, unresolved })))}`,
        { cause: error },
      );
    } finally {
      if (localHeartbeat !== undefined) clearInterval(localHeartbeat);
      releaseLocal();
      await manager.stop();
      await Promise.allSettled([remoteWork, localWork].filter((work) => work !== undefined));
      journal.close();
      ledger.close();
      await fixture.close();
      observerDatabase.close();
      database.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
}
