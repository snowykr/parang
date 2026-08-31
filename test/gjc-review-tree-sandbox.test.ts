import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { SessionManager } from "@gajae-code/coding-agent/session/session-manager";
import { FileSessionStorage } from "@gajae-code/coding-agent/session/session-storage";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { preflightGjcReviewSeccompInstallation } from "../src/providers/gjc-review-seccomp.js";
import {
  buildGjcReviewTreeSandboxArgv,
  classifyGjcReviewTreeSandboxState,
  createGjcReviewTreeStateRoot,
  type GjcReviewTreeSandboxBuildOptions,
  GjcReviewTreeSandboxError,
  runGjcReviewTreeSandbox,
} from "../src/providers/gjc-review-tree-sandbox.js";
import {
  buildGjcProductionTreeWorkerBundle,
  resolveGjcProductionBunPath,
} from "../src/runtime/gjc-production-tree-launcher.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import type { LaneArtifactV2 } from "../src/storage/repository-types.js";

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
      authorityTuple: {
        authorityDigest: "a".repeat(64),
        repositoryId: "repo-1",
        pullRequestNumber: 7,
        headSha: "b".repeat(40),
        baseSha: "c".repeat(40),
        presetId: "preset",
        reviewConfigId: "config",
        policyDigest: "d".repeat(64),
      },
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

function engine(stores: Repositories): string {
  return stores.insertOrGetReviewEngineBindingComponentsV1({
    lanePromptDigest: "1".repeat(64),
    masterSystemPromptDigest: "2".repeat(64),
    masterTaskPromptDigest: "3".repeat(64),
    masterAdjudicationPromptDigest: "4".repeat(64),
    workerToolSchemaDigest: "5".repeat(64),
    brokerFrameSchemaDigest: "6".repeat(64),
    hostPolicyBundleDigest: "7".repeat(64),
  });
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
      expect(bundle.rootPath).toContain(join(dirname(options.writableSdkStatePath), "worker-bundles", bundle.digest));
      expect(bundle.entryPath).toBe(join(bundle.rootPath, "tree-worker.js"));
      expect(bundle.outputs.length).toBeGreaterThan(0);
      expect(JSON.parse(await readFile(bundle.manifestPath, "utf8"))).toMatchObject({
        schemaVersion: 1,
        entryPath: "tree-worker.js",
      });
      expect(bundle.bytes).toBeGreaterThan(0);
      const run = runGjcReviewTreeSandbox({
        ...options,
        workerPath: bundle.entryPath,
        workerRootPath: bundle.rootPath,
        bwrapPath: bwrapPath ?? "bwrap",
        runtimePaths: [bunPath, "/usr", "/bin", "/lib", "/lib64"],
        timeoutMs: 250,
      });
      const argv = buildGjcReviewTreeSandboxArgv({
        ...options,
        workerPath: bundle.entryPath,
        workerRootPath: bundle.rootPath,
        bwrapPath: bwrapPath ?? "bwrap",
        runtimePaths: [bunPath, "/usr", "/bin", "/lib", "/lib64"],
      });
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
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects host root, symlink roots, overlapping state and non-fd3 IPC", async () => {
    const { root, options } = await fixture();
    try {
      expect(() => buildGjcReviewTreeSandboxArgv({ ...options, brokerFd: 4 } as never)).toThrow(
        GjcReviewTreeSandboxError,
      );
      expect(() => buildGjcReviewTreeSandboxArgv({ ...options, readOnlyWorktreePath: "/" })).toThrow(/root/);
      expect(() =>
        buildGjcReviewTreeSandboxArgv({ ...options, writableSdkStatePath: options.readOnlyFactsPath }),
      ).toThrow(/overlap/);
      const link = join(root, "link");
      await symlink(options.readOnlyFactsPath, link);
      expect(() => buildGjcReviewTreeSandboxArgv({ ...options, readOnlyFactsPath: link })).toThrow(/symlink/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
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
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("recovers one expired master lease by tombstoning the lost lane and issuing one replacement", () => {
    const database = new ParangDatabase(":memory:");
    try {
      const stores = new Repositories(database);
      stores.upsertRepository({
        id: "sandbox-recovery-repo",
        provider: "github",
        externalId: "acme/sandbox-recovery",
        owner: "acme",
        name: "sandbox-recovery",
        defaultBranch: "main",
      });
      const snapshotDigest = "d".repeat(64);
      const tree = stores.admitReviewAgentTreeV2({
        repositoryId: "sandbox-recovery-repo",
        pullRequestNumber: 9,
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
        presetId: "preset",
        reviewConfigId: "config",
        engineDigest: engine(stores),
        snapshotDigest,
      });
      const bound = stores.bindReviewAgentTreeMasterV2({
        treeId: tree.id,
        masterSessionId: "master",
        statePath: "/state/tree",
        leaseToken: tree.leaseToken!,
        leaseEpoch: tree.leaseEpoch,
      });
      const descriptor = stores.allocateReviewTreeAttemptBatchV2({
        treeId: tree.id,
        lanes: ["A1"],
        snapshotDigest,
        leaseToken: bound.leaseToken!,
        leaseEpoch: bound.leaseEpoch,
      })[0];
      if (!descriptor) throw new Error("recovery fixture did not allocate A1");
      const before = stores.readReviewTreeRecoverySnapshotV2(tree.id);
      database.sqlite
        .query("UPDATE review_agent_trees_v2 SET lease_expires_at = ? WHERE id = ?")
        .run("2000-01-01T00:00:00.000Z", tree.id);
      const recovered = stores.recoverExpiredReviewAgentTreeMasterV2({
        treeId: tree.id,
        masterSessionId: "master",
        statePath: "/state/tree",
        leaseToken: bound.leaseToken!,
        leaseEpoch: bound.leaseEpoch,
      });
      const after = stores.readReviewTreeRecoverySnapshotV2(tree.id);
      expect(recovered.state).toBe("RUNNING");
      expect(recovered.leaseToken).not.toBe(bound.leaseToken);
      expect(before.currentAttempts[0]?.descriptor).toEqual(descriptor);
      expect(after.currentAttempts).toHaveLength(1);
      expect(after.currentAttempts[0]?.descriptor.lane).toBe("A1");
      expect(after.currentAttempts[0]?.descriptor.attempt).toBe(2);
      expect(after.currentAttempts[0]?.state).toBe("ALLOCATED");
      expect(after.currentAttempts[0]?.descriptor).not.toEqual(descriptor);
      const tombstone = database.sqlite
        .query<{ state: string; failure_class: string; artifact_digest: string | null }, [string]>(
          "SELECT state, failure_class, artifact_digest FROM review_lane_attempts_v2 WHERE id = ?",
        )
        .get(descriptor.attemptId);
      expect(tombstone).toMatchObject({ state: "RETRYABLE", failure_class: "process_lost" });
      expect(tombstone?.artifact_digest).toBeNull();
      const permit = database.sqlite
        .query<{ lane: string; prior_attempt_id: string; failure_class: string; descriptor_digest: string }, [string]>(
          "SELECT lane, prior_attempt_id, failure_class, descriptor_digest FROM review_tree_retry_permits_v2 WHERE tree_id = ?",
        )
        .get(tree.id);
      expect(permit).toMatchObject({
        lane: "A1",
        prior_attempt_id: descriptor.attemptId,
        failure_class: "process_lost",
        descriptor_digest: after.currentAttempts[0]!.descriptor.descriptorDigest,
      });
      expect(() =>
        stores.recoverExpiredReviewAgentTreeMasterV2({
          treeId: tree.id,
          masterSessionId: "other-master",
          statePath: "/state/tree",
          leaseToken: recovered.leaseToken!,
          leaseEpoch: recovered.leaseEpoch,
        }),
      ).toThrow(/another owner/);
    } finally {
      database.close();
    }
  });

  test("persists one descriptor-bound malformed terminal outcome and rejects a conflicting duplicate", () => {
    const database = new ParangDatabase(":memory:");
    try {
      const stores = new Repositories(database);
      stores.upsertRepository({
        id: "sandbox-terminal-repo",
        provider: "github",
        externalId: "acme/sandbox-terminal",
        owner: "acme",
        name: "sandbox-terminal",
        defaultBranch: "main",
      });
      const snapshotDigest = "9".repeat(64);
      const tree = stores.admitReviewAgentTreeV2({
        repositoryId: "sandbox-terminal-repo",
        pullRequestNumber: 11,
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
        presetId: "preset",
        reviewConfigId: "config",
        engineDigest: engine(stores),
        snapshotDigest,
      });
      const bound = stores.bindReviewAgentTreeMasterV2({
        treeId: tree.id,
        masterSessionId: "master",
        statePath: "/state/tree",
        leaseToken: tree.leaseToken!,
        leaseEpoch: tree.leaseEpoch,
      });
      const descriptor = stores.allocateReviewTreeAttemptBatchV2({
        treeId: tree.id,
        lanes: ["A1"],
        snapshotDigest,
        leaseToken: bound.leaseToken!,
        leaseEpoch: bound.leaseEpoch,
      })[0]!;
      stores.bindReviewTreeAttemptV2({
        treeId: tree.id,
        attemptId: descriptor.attemptId,
        descriptorDigest: descriptor.descriptorDigest,
        launchNonce: descriptor.launchNonce,
        childSessionId: "sdk:A1-child",
        taskId: "A1-child",
        leaseToken: bound.leaseToken!,
        leaseEpoch: bound.leaseEpoch,
      });
      stores.transitionReviewTreeAttemptV2({
        treeId: tree.id,
        attemptId: descriptor.attemptId,
        descriptorDigest: descriptor.descriptorDigest,
        childSessionId: "sdk:A1-child",
        taskId: "A1-child",
        leaseToken: bound.leaseToken!,
        leaseEpoch: bound.leaseEpoch,
      });
      stores.transitionReviewTreeAttemptV2({
        treeId: tree.id,
        attemptId: descriptor.attemptId,
        descriptorDigest: descriptor.descriptorDigest,
        childSessionId: "sdk:A1-child",
        taskId: "A1-child",
        status: "FAILED",
        failureClass: "schema_invalid",
        leaseToken: bound.leaseToken!,
        leaseEpoch: bound.leaseEpoch,
      });
      const material = canonicalizeJson({ treeId: tree.id, launchId: "launch-1" });
      database.sqlite
        .query(
          "INSERT INTO review_tree_launch_materials_v1 (tree_id, launch_id, snapshot_digest, material_digest, material_json, created_at) VALUES (?, 'launch-1', ?, ?, ?, ?)",
        )
        .run(tree.id, snapshotDigest, sha256Hex(material), material, new Date().toISOString());
      database.sqlite
        .query(
          "INSERT INTO review_tree_worker_launch_receipts_v1 (tree_id, launch_id, master_session_id, lease_token, lease_epoch, created_at) VALUES (?, 'launch-1', 'master', ?, ?, ?)",
        )
        .run(tree.id, bound.leaseToken!, bound.leaseEpoch, new Date().toISOString());
      const terminal = {
        treeId: tree.id,
        launchId: "launch-1",
        attemptId: descriptor.attemptId,
        descriptorDigest: descriptor.descriptorDigest,
        childSessionId: "sdk:A1-child",
        taskId: "A1-child",
        disposition: "malformed" as const,
        detailDigest: sha256Hex(canonicalizeJson({ reason: "schema" })),
      };
      expect(stores.recordReviewTreeChildTerminalOutcomeV2(terminal)).toMatchObject({
        disposition: "malformed",
        attemptId: descriptor.attemptId,
      });
      expect(stores.recordReviewTreeChildTerminalOutcomeV2(terminal)).toMatchObject({
        disposition: "malformed",
        attemptId: descriptor.attemptId,
      });
      expect(() => stores.recordReviewTreeChildTerminalOutcomeV2({ ...terminal, disposition: "failed" })).toThrow(
        /immutable receipt/,
      );
      expect(() =>
        stores.recordReviewTreeChildTerminalOutcomeV2({ ...terminal, descriptorDigest: "0".repeat(64) }),
      ).toThrow(/descriptor/);
    } finally {
      database.close();
    }
  });

  test("every non-accepted child disposition durably has at most one lane-local successor", () => {
    const database = new ParangDatabase(":memory:");
    try {
      const stores = new Repositories(database);
      for (const [index, disposition] of (["malformed", "completed_invalid", "failed", "aborted"] as const).entries()) {
        const repositoryId = `sandbox-outcome-${disposition}`;
        const snapshotDigest = `${index + 1}`.repeat(64);
        stores.upsertRepository({
          id: repositoryId,
          provider: "github",
          externalId: `acme/${repositoryId}`,
          owner: "acme",
          name: repositoryId,
          defaultBranch: "main",
        });
        const tree = stores.admitReviewAgentTreeV2({
          repositoryId,
          pullRequestNumber: index + 20,
          headSha: "a".repeat(40),
          baseSha: "b".repeat(40),
          presetId: "preset",
          reviewConfigId: "config",
          engineDigest: engine(stores),
          snapshotDigest,
        });
        const bound = stores.bindReviewAgentTreeMasterV2({
          treeId: tree.id,
          masterSessionId: `master-${index}`,
          statePath: `/state/${index}`,
          leaseToken: tree.leaseToken!,
          leaseEpoch: tree.leaseEpoch,
        });
        const descriptor = stores.allocateReviewTreeAttemptBatchV2({
          treeId: tree.id,
          lanes: ["A1"],
          snapshotDigest,
          leaseToken: bound.leaseToken!,
          leaseEpoch: bound.leaseEpoch,
        })[0]!;
        stores.bindReviewTreeAttemptV2({
          treeId: tree.id,
          attemptId: descriptor.attemptId,
          descriptorDigest: descriptor.descriptorDigest,
          launchNonce: descriptor.launchNonce,
          childSessionId: `sdk:child-${index}`,
          taskId: `child-${index}`,
          leaseToken: bound.leaseToken!,
          leaseEpoch: bound.leaseEpoch,
        });
        stores.transitionReviewTreeAttemptV2({
          treeId: tree.id,
          attemptId: descriptor.attemptId,
          descriptorDigest: descriptor.descriptorDigest,
          childSessionId: `sdk:child-${index}`,
          taskId: `child-${index}`,
          leaseToken: bound.leaseToken!,
          leaseEpoch: bound.leaseEpoch,
        });
        stores.transitionReviewTreeAttemptV2({
          treeId: tree.id,
          attemptId: descriptor.attemptId,
          descriptorDigest: descriptor.descriptorDigest,
          childSessionId: `sdk:child-${index}`,
          taskId: `child-${index}`,
          status: "FAILED",
          failureClass: "worker_output",
          leaseToken: bound.leaseToken!,
          leaseEpoch: bound.leaseEpoch,
        });
        const material = canonicalizeJson({ treeId: tree.id, launchId: `launch-${index}` });
        database.sqlite
          .query(
            "INSERT INTO review_tree_launch_materials_v1 (tree_id, launch_id, snapshot_digest, material_digest, material_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(tree.id, `launch-${index}`, snapshotDigest, sha256Hex(material), material, new Date().toISOString());
        database.sqlite
          .query(
            "INSERT INTO review_tree_worker_launch_receipts_v1 (tree_id, launch_id, master_session_id, lease_token, lease_epoch, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(
            tree.id,
            `launch-${index}`,
            `master-${index}`,
            bound.leaseToken!,
            bound.leaseEpoch,
            new Date().toISOString(),
          );
        const terminal = {
          treeId: tree.id,
          launchId: `launch-${index}`,
          attemptId: descriptor.attemptId,
          descriptorDigest: descriptor.descriptorDigest,
          childSessionId: `sdk:child-${index}`,
          taskId: `child-${index}`,
          disposition,
          detailDigest: sha256Hex(canonicalizeJson({ disposition })),
        };
        expect(stores.recordReviewTreeChildTerminalOutcomeV2(terminal)).toMatchObject({
          disposition,
          attemptId: descriptor.attemptId,
        });
        expect(stores.recordReviewTreeChildTerminalOutcomeV2(terminal)).toMatchObject({
          disposition,
          attemptId: descriptor.attemptId,
        });
        expect(
          database.sqlite
            .query<{ state: string; failure_class: string }, [string]>(
              "SELECT state, failure_class FROM review_lane_attempts_v2 WHERE id = ?",
            )
            .get(descriptor.attemptId),
        ).toEqual({ state: "RETRYABLE", failure_class: `host_outcome:${disposition}` });
        const successors = stores
          .readReviewTreeRecoverySnapshotV2(tree.id)
          .currentAttempts.filter((attempt) => attempt.descriptor.lane === "A1");
        expect(successors).toHaveLength(1);
        expect(successors[0]).toMatchObject({ state: "ALLOCATED", descriptor: { attempt: 2 } });
        expect(() =>
          stores.recordReviewTreeChildTerminalOutcomeV2({ ...terminal, detailDigest: "0".repeat(64) }),
        ).toThrow(/immutable receipt/);
      }
    } finally {
      database.close();
    }
  });

  test("crash after three COMPLETE lanes preserves them and relaunches only unfinished lanes", () => {
    const database = new ParangDatabase(":memory:");
    try {
      const stores = new Repositories(database);
      stores.upsertRepository({
        id: "sandbox-crash-repo",
        provider: "github",
        externalId: "acme/sandbox-crash",
        owner: "acme",
        name: "sandbox-crash",
        defaultBranch: "main",
      });
      const snapshotDigest = "f".repeat(64);
      const tree = stores.admitReviewAgentTreeV2({
        repositoryId: "sandbox-crash-repo",
        pullRequestNumber: 10,
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
        presetId: "preset",
        reviewConfigId: "config",
        engineDigest: engine(stores),
        snapshotDigest,
      });
      const bound = stores.bindReviewAgentTreeMasterV2({
        treeId: tree.id,
        masterSessionId: "master",
        statePath: "/state/tree",
        leaseToken: tree.leaseToken!,
        leaseEpoch: tree.leaseEpoch,
      });
      const descriptors = stores.allocateReviewTreeAttemptBatchV2({
        treeId: tree.id,
        snapshotDigest,
        leaseToken: bound.leaseToken!,
        leaseEpoch: bound.leaseEpoch,
      });
      const firstDescriptor = descriptors[0]!;
      expect(() =>
        stores.bindReviewTreeAttemptV2({
          treeId: tree.id,
          attemptId: firstDescriptor.attemptId,
          descriptorDigest: firstDescriptor.descriptorDigest,
          launchNonce: firstDescriptor.launchNonce,
          childSessionId: "same-id",
          taskId: "same-id",
          leaseToken: bound.leaseToken!,
          leaseEpoch: bound.leaseEpoch,
        }),
      ).toThrow(/must differ/);
      for (const descriptor of descriptors.filter((item) => ["A1", "A2", "A3"].includes(item.lane))) {
        const childId = `${descriptor.lane}-child`;
        const childSessionId = `session:${childId}`;
        stores.bindReviewTreeAttemptV2({
          treeId: tree.id,
          attemptId: descriptor.attemptId,
          descriptorDigest: descriptor.descriptorDigest,
          launchNonce: descriptor.launchNonce,
          childSessionId,
          taskId: childId,
          leaseToken: bound.leaseToken!,
          leaseEpoch: bound.leaseEpoch,
        });
        stores.transitionReviewTreeAttemptV2({
          treeId: tree.id,
          attemptId: descriptor.attemptId,
          descriptorDigest: descriptor.descriptorDigest,
          childSessionId,
          taskId: childId,
          leaseToken: bound.leaseToken!,
          leaseEpoch: bound.leaseEpoch,
        });
        stores.transitionReviewTreeAttemptV2({
          treeId: tree.id,
          attemptId: descriptor.attemptId,
          descriptorDigest: descriptor.descriptorDigest,
          childSessionId,
          taskId: childId,
          status: "COMPLETE",
          leaseToken: bound.leaseToken!,
          leaseEpoch: bound.leaseEpoch,
        });
        const receipt = {
          sequence: 1,
          operation: "read_diff",
          snapshotDigest,
          offset: 0,
          bytesRead: 1,
          eof: true,
          contentDigest: "4".repeat(64),
        };
        const receiptDigest = sha256Hex(canonicalizeJson(receipt));
        const ledger = { schemaVersion: 1, receipts: [{ ...receipt, receiptDigest }] };
        const ledgerDigest = sha256Hex(canonicalizeJson(ledger));
        stores.recordReviewTreeReceiptLedgerV1({
          treeId: tree.id,
          lane: descriptor.lane,
          attempt: descriptor.attempt,
          ledger,
          ledgerDigest,
        });
        const artifact: LaneArtifactV2 = {
          schemaVersion: 2,
          treeId: tree.id,
          lane: descriptor.lane,
          attempt: descriptor.attempt,
          status: "COMPLETE",
          snapshotDigest,
          outputDigest: "1".repeat(64),
          conclusion: {
            verdict: "NO_DEFECT",
            rationale: `${descriptor.lane} completed its exact diff review without finding a defect.`,
            evidence: {
              type: "diff_hunk",
              snapshotDigest,
              oldPath: "src/a.ts",
              newPath: "src/a.ts",
              side: "postimage",
              diffStartByte: 0,
              diffEndByte: 1,
              startLine: 1,
              endLine: 1,
              receiptSequence: 1,
              receiptDigest,
            },
          },
          findings: [],
          limitations: [],
          coverageProof: { complete: true, missingCoverage: [], receiptsDigest: ledgerDigest },
          coverageProofDigest: "2".repeat(64),
          ircDigest: "3".repeat(64),
          terminalSdkSessionId: childSessionId,
          terminalTaskId: childId,
        };
        stores.checkpointReviewTreeArtifactV2({
          treeId: tree.id,
          attemptId: descriptor.attemptId,
          descriptorDigest: descriptor.descriptorDigest,
          checkpointKey: descriptor.checkpointKey,
          artifactDigest: sha256Hex(canonicalizeJson(artifact as never)),
          artifact,
          leaseToken: bound.leaseToken!,
          leaseEpoch: bound.leaseEpoch,
        });
      }
      database.sqlite
        .query("UPDATE review_agent_trees_v2 SET lease_expires_at = ? WHERE id = ?")
        .run("2000-01-01T00:00:00.000Z", tree.id);
      const recovered = stores.recoverExpiredReviewAgentTreeMasterV2({
        treeId: tree.id,
        masterSessionId: "master",
        statePath: "/state/tree",
        leaseToken: bound.leaseToken!,
        leaseEpoch: bound.leaseEpoch,
      });
      const snapshot = stores.readReviewTreeRecoverySnapshotV2(tree.id);
      expect(recovered.state).toBe("RUNNING");
      expect(snapshot.acceptedArtifacts.map((item) => item.lane)).toEqual(["A1", "A2", "A3"]);
      expect(snapshot.currentAttempts.map((item) => item.descriptor.lane)).toEqual(["A4", "A5"]);
      expect(
        snapshot.currentAttempts.every((item) => item.descriptor.attempt === 2 && item.state === "ALLOCATED"),
      ).toBeTrue();
      expect(
        database.sqlite
          .query<{ count: number }, [string]>(
            "SELECT COUNT(*) AS count FROM review_tree_retry_permits_v2 WHERE tree_id = ? AND failure_class = 'process_lost'",
          )
          .get(tree.id)?.count,
      ).toBe(2);
      expect(
        database.sqlite
          .query<{ count: number }, [string]>(
            "SELECT COUNT(*) AS count FROM review_lane_attempts_v2 WHERE tree_id = ? AND state = 'RETRYABLE' AND failure_class = 'process_lost'",
          )
          .get(tree.id)?.count,
      ).toBe(2);
    } finally {
      database.close();
    }
  });

  test("reopens the durable master session after a killed worker without allocating a new identity", async () => {
    const { root, options } = await fixture();
    const sessionFile = join(options.writableSdkStatePath, "master-session.jsonl");
    try {
      const first = await SessionManager.open(
        sessionFile,
        SessionManager.explicitDestination(options.writableSdkStatePath),
        new FileSessionStorage(),
      );
      const sessionId = first.getSessionId();
      await first.flush();
      await first.close();
      const reopened = await SessionManager.open(
        sessionFile,
        SessionManager.explicitDestination(options.writableSdkStatePath),
        new FileSessionStorage(),
      );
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
