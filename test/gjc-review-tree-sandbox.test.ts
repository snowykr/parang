import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  GjcReviewTreeSandboxError,
  buildGjcReviewTreeSandboxArgv,
  classifyGjcReviewTreeSandboxState,
  createGjcReviewTreeStateRoot,
  runGjcReviewTreeSandbox,
  type GjcReviewTreeSandboxBuildOptions,
} from "../src/providers/gjc-review-tree-sandbox.js";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { FileSessionStorage } from "@gajae-code/coding-agent/session/session-storage";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import type { LaneArtifactV2 } from "../src/storage/repository-types.js";
import { preflightGjcReviewSeccompInstallation } from "../src/providers/gjc-review-seccomp.js";
import { buildGjcProductionTreeWorkerBundle, resolveGjcProductionBunPath } from "../src/runtime/gjc-production-tree-launcher.js";

async function fixture(): Promise<{ root: string; options: GjcReviewTreeSandboxBuildOptions }> {
  const root = await mkdtemp(join(tmpdir(), "parang-tree-sandbox-"));
  const worktree = join(root, "worktree");
  const facts = join(root, "facts");
  const state = join(root, "state");
  await Promise.all([mkdir(worktree), mkdir(facts), mkdir(state)]);
  await chmod(state, 0o700);
  return {
    root,
    options: {
      treeId: "tree-1",
      authorityTuple: { authorityDigest: "a".repeat(64), repositoryId: "repo-1", pullRequestNumber: 7, headSha: "b".repeat(40), baseSha: "c".repeat(40), presetId: "preset", reviewConfigId: "config", policyDigest: "d".repeat(64) },
      snapshotDigest: "e".repeat(64),
      readOnlyWorktreePath: worktree,
      readOnlyFactsPath: facts,
      writableSdkStatePath: state,
      brokerFd: 3,
      limits: {},
      bwrapPath: "bwrap",
      workerPath: "/bin/sh",
      runtimePaths: ["/usr", "/bin", "/lib", "/lib64"],
    },
  };
}

describe("review tree sandbox v2", () => {
  test("executes the production worker path and fails closed when isolation is unavailable", async () => {
    const { root, options } = await fixture();
    try {
      const workerPath = resolve(process.cwd(), "src/runtime/gjc-review-tree-worker.ts");
      const bwrapPath = Bun.which("bwrap");
      let bunPath: string;
      try {
        bunPath = resolveGjcProductionBunPath();
      } catch (error) {
        throw new Error(`production sandbox proof is blocked: ${String(error)}`);
      }
      const bundle = await buildGjcProductionTreeWorkerBundle(workerPath, options.writableSdkStatePath);
      expect(bundle.rootPath).toContain(join(options.writableSdkStatePath, "worker-bundles", bundle.digest));
      expect(bundle.entryPath).toBe(join(bundle.rootPath, "tree-worker.js"));
      expect(bundle.outputs.length).toBeGreaterThan(0);
      expect(JSON.parse(await readFile(bundle.manifestPath, "utf8"))).toMatchObject({ schemaVersion: 1, entryPath: "tree-worker.js" });
      expect(bundle.bytes).toBeGreaterThan(0);
      const run = runGjcReviewTreeSandbox({
        ...options,
        workerPath: bundle.entryPath,
        workerRootPath: bundle.rootPath,
        bwrapPath: bwrapPath ?? "bwrap",
        runtimePaths: [bunPath, "/usr", "/bin", "/lib", "/lib64"],
        timeoutMs: 250,
      });
      const argv = buildGjcReviewTreeSandboxArgv({ ...options, workerPath: bundle.entryPath, workerRootPath: bundle.rootPath, bwrapPath: bwrapPath ?? "bwrap", runtimePaths: [bunPath, "/usr", "/bin", "/lib", "/lib64"] });
      expect(argv).toContain(bundle.rootPath);
      expect(argv).toContain("/worker");
      expect(argv).toContain("/worker/tree-worker.js");
      if (bwrapPath === null) {
        throw new Error("production sandbox proof is blocked: bwrap is unavailable");
      }
      const result = await run;
      expect(result.exitCode).not.toBe(0);
      expect(result.cancelled || result.stderr.length > 0).toBeTrue();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("builds one isolated argv with read-only worktree/facts and only SDK state writable", async () => {
    const { root, options } = await fixture();
    try {
      const argv = buildGjcReviewTreeSandboxArgv(options);
      expect(argv).toContain("--unshare-all");
      expect(argv).toContain("--clearenv");
      expect(argv).toContain("--ro-bind");
      expect(argv).toContain(options.readOnlyWorktreePath);
      expect(argv).toContain("/workspace");
      expect(argv).toContain(options.readOnlyFactsPath);
      expect(argv).toContain("/facts");
      expect(argv).toContain(options.writableSdkStatePath);
      expect(argv).toContain("/state");
      expect(argv).not.toContain("--share-net");
      expect(argv.join(" ")).not.toMatch(/token|credential|database|configPath/i);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("rejects host root, symlink roots, overlapping state and non-fd3 IPC", async () => {
    const { root, options } = await fixture();
    try {
      expect(() => buildGjcReviewTreeSandboxArgv({ ...options, brokerFd: 4 } as never)).toThrow(GjcReviewTreeSandboxError);
      expect(() => buildGjcReviewTreeSandboxArgv({ ...options, readOnlyWorktreePath: "/" })).toThrow(/root/);
      expect(() => buildGjcReviewTreeSandboxArgv({ ...options, writableSdkStatePath: options.readOnlyFactsPath })).toThrow(/overlap/);
      const link = join(root, "link"); await symlink(options.readOnlyFactsPath, link);
      expect(() => buildGjcReviewTreeSandboxArgv({ ...options, readOnlyFactsPath: link })).toThrow(/symlink/);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("seccomp rejects unsupported targets instead of weakening the lane", () => {
    expect(() => preflightGjcReviewSeccompInstallation({ platform: "darwin" })).toThrow(/Linux/);
    expect(() => preflightGjcReviewSeccompInstallation({ platform: "linux", architecture: "arm64" })).toThrow(/x64/);
  });

  test("creates private SDK state and classifies live, stale, ambiguous and gone owners conservatively", async () => {
    const root = await mkdtemp(join(tmpdir(), "parang-tree-state-"));
    const state = join(root, "state");
    try {
      createGjcReviewTreeStateRoot(state);
      expect(classifyGjcReviewTreeSandboxState(state, { pid: process.pid })).toBe("live");
      expect(classifyGjcReviewTreeSandboxState(state, { heartbeatAt: Date.now() - 60_000 })).toBe("stale");
      expect(classifyGjcReviewTreeSandboxState(state, { heartbeatAt: Date.now() + 60_000 })).toBe("ambiguous");
      await rm(state, { recursive: true, force: true });
      expect(classifyGjcReviewTreeSandboxState(state, {})).toBe("gone");
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  test("recovers one expired master lease by tombstoning the lost lane and issuing one replacement", () => {
    const database = new ParangDatabase(":memory:");
    try {
      const stores = new Repositories(database);
      stores.upsertRepository({ id: "sandbox-recovery-repo", provider: "github", externalId: "acme/sandbox-recovery", owner: "acme", name: "sandbox-recovery", defaultBranch: "main" });
      const snapshotDigest = "d".repeat(64);
      const tree = stores.admitReviewAgentTreeV2({ repositoryId: "sandbox-recovery-repo", pullRequestNumber: 9, headSha: "a".repeat(40), baseSha: "b".repeat(40), presetId: "preset", reviewConfigId: "config", snapshotDigest });
      const bound = stores.bindReviewAgentTreeMasterV2({ treeId: tree.id, masterSessionId: "master", statePath: "/state/tree", leaseToken: tree.leaseToken!, leaseEpoch: tree.leaseEpoch });
      const descriptor = stores.allocateReviewTreeAttemptBatchV2({ treeId: tree.id, lanes: ["A1"], snapshotDigest, leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch })[0];
      if (!descriptor) throw new Error("recovery fixture did not allocate A1");
      const before = stores.readReviewTreeRecoverySnapshotV2(tree.id);
      database.sqlite.query("UPDATE review_agent_trees_v2 SET lease_expires_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", tree.id);
      const recovered = stores.recoverExpiredReviewAgentTreeMasterV2({ treeId: tree.id, masterSessionId: "master", statePath: "/state/tree", leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
      const after = stores.readReviewTreeRecoverySnapshotV2(tree.id);
      expect(recovered.state).toBe("RUNNING");
      expect(recovered.leaseToken).not.toBe(bound.leaseToken);
      expect(before.currentAttempts[0]?.descriptor).toEqual(descriptor);
      expect(after.currentAttempts).toHaveLength(1);
      expect(after.currentAttempts[0]?.descriptor.lane).toBe("A1");
      expect(after.currentAttempts[0]?.descriptor.attempt).toBe(2);
      expect(after.currentAttempts[0]?.state).toBe("ALLOCATED");
      expect(after.currentAttempts[0]?.descriptor).not.toEqual(descriptor);
      const tombstone = database.sqlite.query<{ state: string; failure_class: string; artifact_digest: string | null }, [string]>("SELECT state, failure_class, artifact_digest FROM review_lane_attempts_v2 WHERE id = ?").get(descriptor.attemptId);
      expect(tombstone).toMatchObject({ state: "RETRYABLE", failure_class: "process_lost" });
      expect(tombstone?.artifact_digest).toBeNull();
      const permit = database.sqlite.query<{ lane: string; prior_attempt_id: string; failure_class: string; descriptor_digest: string }, [string]>("SELECT lane, prior_attempt_id, failure_class, descriptor_digest FROM review_tree_retry_permits_v2 WHERE tree_id = ?").get(tree.id);
      expect(permit).toMatchObject({ lane: "A1", prior_attempt_id: descriptor.attemptId, failure_class: "process_lost", descriptor_digest: after.currentAttempts[0]!.descriptor.descriptorDigest });
      expect(() => stores.recoverExpiredReviewAgentTreeMasterV2({ treeId: tree.id, masterSessionId: "other-master", statePath: "/state/tree", leaseToken: recovered.leaseToken!, leaseEpoch: recovered.leaseEpoch })).toThrow(/another owner/);
    } finally {
      database.close();
    }
  });

  test("crash after three COMPLETE lanes preserves them and relaunches only unfinished lanes", () => {
    const database = new ParangDatabase(":memory:");
    try {
      const stores = new Repositories(database);
      stores.upsertRepository({ id: "sandbox-crash-repo", provider: "github", externalId: "acme/sandbox-crash", owner: "acme", name: "sandbox-crash", defaultBranch: "main" });
      const snapshotDigest = "f".repeat(64);
      const tree = stores.admitReviewAgentTreeV2({ repositoryId: "sandbox-crash-repo", pullRequestNumber: 10, headSha: "a".repeat(40), baseSha: "b".repeat(40), presetId: "preset", reviewConfigId: "config", snapshotDigest });
      const bound = stores.bindReviewAgentTreeMasterV2({ treeId: tree.id, masterSessionId: "master", statePath: "/state/tree", leaseToken: tree.leaseToken!, leaseEpoch: tree.leaseEpoch });
      const descriptors = stores.allocateReviewTreeAttemptBatchV2({ treeId: tree.id, snapshotDigest, leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
      for (const descriptor of descriptors.filter(item => ["A1", "A2", "A3"].includes(item.lane))) {
        const childId = `${descriptor.lane}-child`;
        stores.bindReviewTreeAttemptV2({ treeId: tree.id, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, launchNonce: descriptor.launchNonce, childSessionId: childId, taskId: childId, leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
        stores.transitionReviewTreeAttemptV2({ treeId: tree.id, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, childSessionId: childId, taskId: childId, leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
        stores.transitionReviewTreeAttemptV2({ treeId: tree.id, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, childSessionId: childId, taskId: childId, status: "COMPLETE", leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
        const artifact: LaneArtifactV2 = { schemaVersion: 2, treeId: tree.id, lane: descriptor.lane, attempt: descriptor.attempt, status: "COMPLETE", snapshotDigest, outputDigest: "1".repeat(64), findings: [], limitations: [], coverageProof: { complete: true, missingCoverage: [] }, coverageProofDigest: "2".repeat(64), ircDigest: "3".repeat(64), terminalSdkSessionId: childId, terminalTaskId: childId };
        stores.checkpointReviewTreeArtifactV2({ treeId: tree.id, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, checkpointKey: descriptor.checkpointKey, artifactDigest: sha256Hex(canonicalizeJson(artifact as never)), artifact, leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
      }
      database.sqlite.query("UPDATE review_agent_trees_v2 SET lease_expires_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", tree.id);
      const recovered = stores.recoverExpiredReviewAgentTreeMasterV2({ treeId: tree.id, masterSessionId: "master", statePath: "/state/tree", leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
      const snapshot = stores.readReviewTreeRecoverySnapshotV2(tree.id);
      expect(recovered.state).toBe("RUNNING");
      expect(snapshot.acceptedArtifacts.map(item => item.lane)).toEqual(["A1", "A2", "A3"]);
      expect(snapshot.currentAttempts.map(item => item.descriptor.lane)).toEqual(["A4", "A5"]);
      expect(snapshot.currentAttempts.every(item => item.descriptor.attempt === 2 && item.state === "ALLOCATED")).toBeTrue();
      expect(database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM review_tree_retry_permits_v2 WHERE tree_id = ? AND failure_class = 'process_lost'").get(tree.id)?.count).toBe(2);
      expect(database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM review_lane_attempts_v2 WHERE tree_id = ? AND state = 'RETRYABLE' AND failure_class = 'process_lost'").get(tree.id)?.count).toBe(2);
    } finally {
      database.close();
    }
  });

  test("reopens the durable master session after a killed worker without allocating a new identity", async () => {
    const { root, options } = await fixture();
    const sessionFile = join(options.writableSdkStatePath, "master-session.jsonl");
    try {
      const first = await SessionManager.open(sessionFile, SessionManager.explicitDestination(options.writableSdkStatePath), new FileSessionStorage());
      const sessionId = first.getSessionId();
      await first.flush();
      await first.close();
      const reopened = await SessionManager.open(sessionFile, SessionManager.explicitDestination(options.writableSdkStatePath), new FileSessionStorage());
      try {
        expect(reopened.getSessionId()).toBe(sessionId);
        expect(reopened.getSessionFile()).toBe(sessionFile);
        expect((await readFile(sessionFile, "utf8")).split("\n")[0]).toContain(`"id":"${sessionId}"`);
      } finally {
        await reopened.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
