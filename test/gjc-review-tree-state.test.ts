import { expect, test } from "bun:test";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { REVIEW_TREE_LANES_V2, type LaneArtifactV2 } from "../src/storage/repository-types.js";

const repository = { id: "tree-state-repo", provider: "github" as const, externalId: "tree-state", owner: "acme", name: "widget", defaultBranch: "main" };
const digest = (_value: string): string => "a".repeat(64);

function completeArtifact(treeId: string, lane: (typeof REVIEW_TREE_LANES_V2)[number], attempt: number, findingLane?: (typeof REVIEW_TREE_LANES_V2)[number]): LaneArtifactV2 {
  return {
    schemaVersion: 2,
    treeId,
    lane,
    attempt,
    status: "COMPLETE",
    snapshotDigest: digest("s"),
    outputDigest: digest("o"),
    summary: "Adds durable exact-head review orchestration and publication.",
    coverageSummary: `${lane} reviewed its assigned implementation surface and established a lane-specific conclusion.`,
    findings: lane === findingLane ? [{ priority: "P1", text: `${lane} host synthesis finding || src/${lane.toLowerCase()}.ts:1 || Requires a bounded guard.` }] : [],
    limitations: [],
    coverageProof: { complete: true, missingCoverage: [] },
    coverageProofDigest: digest("c"),
    ircDigest: digest("i"),
    terminalSdkSessionId: `${lane}-session`,
    terminalTaskId: `${lane}-task`,
  };
}

function artifactForStatus(treeId: string, lane: (typeof REVIEW_TREE_LANES_V2)[number], attempt: number, status: LaneArtifactV2["status"]): LaneArtifactV2 {
  return {
    ...completeArtifact(treeId, lane, attempt),
    status,
    ...(status === "COMPLETE" ? {} : { failureClass: status === "CANCELLED" ? "cancelled" : "transient" }),
    ...(status === "INCONCLUSIVE" ? { coverageProof: { complete: false, missingCoverage: ["summary"] } } : {}),
  };
}

function artifactDigest(artifact: LaneArtifactV2): string {
  return sha256Hex(canonicalizeJson(artifact as never));
}

test("v2 admission and initial batch are idempotent and descriptors retain byte identity", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const stores = new Repositories(database);
    stores.upsertRepository(repository);
    const snapshotDigest = digest("s");
    const tree = stores.admitReviewAgentTreeV2({ repositoryId: repository.id, pullRequestNumber: 1, headSha: digest("h"), baseSha: digest("b"), presetId: "preset", reviewConfigId: "config", snapshotDigest });
    expect(() => stores.admitReviewAgentTreeV2({ repositoryId: repository.id, pullRequestNumber: 1, headSha: digest("h"), baseSha: digest("b"), presetId: "preset", reviewConfigId: "config", snapshotDigest, authorityDigest: "b".repeat(64) })).toThrow();
    const duplicate = stores.admitReviewAgentTreeV2({ repositoryId: repository.id, pullRequestNumber: 1, headSha: digest("h"), baseSha: digest("b"), presetId: "preset", reviewConfigId: "config", snapshotDigest });
    expect(duplicate.id).toBe(tree.id);
    const bound = stores.bindReviewAgentTreeMasterV2({ treeId: tree.id, masterSessionId: "master", statePath: "/state/master", leaseToken: tree.leaseToken!, leaseEpoch: tree.leaseEpoch });
    const first = stores.allocateReviewTreeAttemptBatchV2({ treeId: tree.id, snapshotDigest, leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
    const second = stores.allocateReviewTreeAttemptBatchV2({ treeId: tree.id, snapshotDigest, leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
    expect(first).toHaveLength(5);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(first.map((entry) => entry.lane)).toEqual([...REVIEW_TREE_LANES_V2]);
    expect(first.every((entry) => entry.maxAttempts === 5)).toBeTrue();
    expect(first.every((entry) => entry.descriptorDigest.length === 64)).toBeTrue();
  } finally {
    database.close();
  }
});

test("COMPLETE lanes become immutable and synthesis readiness requires all five artifacts", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const stores = new Repositories(database);
    stores.upsertRepository({ ...repository, id: "tree-complete-repo" });
    const snapshotDigest = digest("s");
    const tree = stores.admitReviewAgentTreeV2({ repositoryId: "tree-complete-repo", pullRequestNumber: 2, headSha: digest("h"), baseSha: digest("b"), presetId: "preset", reviewConfigId: "config", snapshotDigest });
    const running = stores.bindReviewAgentTreeMasterV2({ treeId: tree.id, masterSessionId: "master", statePath: "/state/master", leaseToken: tree.leaseToken!, leaseEpoch: tree.leaseEpoch });
    const descriptors = stores.allocateReviewTreeAttemptBatchV2({ treeId: tree.id, snapshotDigest, leaseToken: running.leaseToken!, leaseEpoch: running.leaseEpoch });
    for (const descriptor of descriptors) {
      stores.bindReviewTreeAttemptV2({ treeId: tree.id, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, launchNonce: descriptor.launchNonce, childSessionId: `${descriptor.lane}-session`, taskId: `${descriptor.lane}-task`, leaseToken: running.leaseToken!, leaseEpoch: running.leaseEpoch });
      stores.transitionReviewTreeAttemptV2({ treeId: tree.id, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, childSessionId: `${descriptor.lane}-session`, taskId: `${descriptor.lane}-task`, leaseToken: running.leaseToken!, leaseEpoch: running.leaseEpoch });
      stores.transitionReviewTreeAttemptV2({ treeId: tree.id, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, childSessionId: `${descriptor.lane}-session`, taskId: `${descriptor.lane}-task`, status: "COMPLETE", leaseToken: running.leaseToken!, leaseEpoch: running.leaseEpoch });
      const artifact = completeArtifact(tree.id, descriptor.lane, descriptor.attempt);
      const artifactDigest = sha256Hex(canonicalizeJson(artifact as never));
      stores.checkpointReviewTreeArtifactV2({ treeId: tree.id, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, checkpointKey: descriptor.checkpointKey, artifactDigest, artifact, leaseToken: running.leaseToken!, leaseEpoch: running.leaseEpoch });
    }
    const recovered = stores.readReviewTreeRecoverySnapshotV2(tree.id);
    expect(recovered.tree.state).toBe("SYNTHESIS_READY");
    expect(recovered.acceptedArtifacts).toHaveLength(5);
    expect(recovered.currentAttempts).toHaveLength(0);
    const completedArtifactId = database.sqlite.query<{ id: string }, [string]>("SELECT id FROM review_lane_artifacts_v2 WHERE tree_id = ? LIMIT 1").get(tree.id)!.id;
    expect(() => database.sqlite.query("UPDATE review_lane_artifacts_v2 SET output_digest = ? WHERE id = ?").run(digest("changed"), completedArtifactId)).toThrow();
    expect(() => database.sqlite.query("DELETE FROM review_lane_artifacts_v2 WHERE id = ?").run(completedArtifactId)).toThrow();
    expect(stores.allocateReviewTreeAttemptBatchV2({ treeId: tree.id, snapshotDigest, leaseToken: running.leaseToken!, leaseEpoch: running.leaseEpoch })).toHaveLength(0);
  } finally {
    database.close();
  }
});

test("retry permits are required, descriptor-bound, and single-use", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const stores = new Repositories(database);
    stores.upsertRepository({ ...repository, id: "tree-retry-repo" });
    const snapshotDigest = digest("s");
    const tree = stores.admitReviewAgentTreeV2({ repositoryId: "tree-retry-repo", pullRequestNumber: 3, headSha: digest("h"), baseSha: digest("b"), presetId: "preset", reviewConfigId: "config", snapshotDigest });
    const bound = stores.bindReviewAgentTreeMasterV2({ treeId: tree.id, masterSessionId: "master", statePath: "/state/master", leaseToken: tree.leaseToken!, leaseEpoch: tree.leaseEpoch });
    const first = stores.allocateReviewTreeAttemptBatchV2({ treeId: tree.id, lanes: ["A1"], snapshotDigest, maxAttempts: 2, leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch })[0];
    if (!first) throw new Error("initial retry fixture allocation was empty");
    stores.bindReviewTreeAttemptV2({ treeId: tree.id, attemptId: first.attemptId, descriptorDigest: first.descriptorDigest, launchNonce: first.launchNonce, childSessionId: "A1-session", taskId: "A1-task", leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
    stores.transitionReviewTreeAttemptV2({ treeId: tree.id, attemptId: first.attemptId, descriptorDigest: first.descriptorDigest, childSessionId: "A1-session", taskId: "A1-task", leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
    stores.transitionReviewTreeAttemptV2({ treeId: tree.id, attemptId: first.attemptId, descriptorDigest: first.descriptorDigest, childSessionId: "A1-session", taskId: "A1-task", status: "FAILED", failureClass: "transient", leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
    const failed = artifactForStatus(tree.id, "A1", 1, "FAILED");
    stores.checkpointReviewTreeArtifactV2({ treeId: tree.id, attemptId: first.attemptId, descriptorDigest: first.descriptorDigest, checkpointKey: first.checkpointKey, artifactDigest: artifactDigest(failed), artifact: failed, leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
    const permit = stores.issueReviewTreeRetryPermitV2({ treeId: tree.id, lane: "A1", priorAttemptId: first.attemptId, priorArtifactDigest: artifactDigest(failed), failureClass: "transient", leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
    expect(permit).toBeDefined();
    expect(() => stores.bindReviewTreeAttemptV2({ treeId: tree.id, attemptId: permit!.descriptor.attemptId, descriptorDigest: permit!.descriptor.descriptorDigest, launchNonce: permit!.descriptor.launchNonce, childSessionId: "A1-retry", taskId: "A1-retry-task", leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch })).toThrow();
    stores.bindReviewTreeAttemptV2({ treeId: tree.id, attemptId: permit!.descriptor.attemptId, descriptorDigest: permit!.descriptor.descriptorDigest, launchNonce: permit!.descriptor.launchNonce, childSessionId: "A1-retry", taskId: "A1-retry-task", permitId: permit!.permitId, leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
    expect(stores.bindReviewTreeAttemptV2({ treeId: tree.id, attemptId: permit!.descriptor.attemptId, descriptorDigest: permit!.descriptor.descriptorDigest, launchNonce: permit!.descriptor.launchNonce, childSessionId: "A1-retry", taskId: "A1-retry-task", permitId: permit!.permitId, leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch }).childSessionId).toBe("A1-retry");
  } finally {
    database.close();
  }
});

test("reconnect invalidates prior-epoch child descriptors without allocating a replacement", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const stores = new Repositories(database);
    stores.upsertRepository({ ...repository, id: "tree-reconnect-repo" });
    const snapshotDigest = digest("s");
    const tree = stores.admitReviewAgentTreeV2({ repositoryId: "tree-reconnect-repo", pullRequestNumber: 4, headSha: digest("h"), baseSha: digest("b"), presetId: "preset", reviewConfigId: "config", snapshotDigest });
    const bound = stores.bindReviewAgentTreeMasterV2({ treeId: tree.id, masterSessionId: "master", statePath: "/state/master", leaseToken: tree.leaseToken!, leaseEpoch: tree.leaseEpoch });
    const descriptor = stores.allocateReviewTreeAttemptBatchV2({ treeId: tree.id, lanes: ["A1"], snapshotDigest, idempotencyKey: "reconnect-batch", leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch })[0];
    if (!descriptor) throw new Error("initial reconnect fixture allocation was empty");
    const reconnected = stores.reconnectReviewAgentTreeV2(tree.id, bound.leaseToken!, bound.leaseEpoch);
    expect(stores.readReviewTreeRecoverySnapshotV2(tree.id).currentAttempts).toHaveLength(0);
    expect(reconnected.state).toBe("FAILED");
    expect(reconnected.failureCode).toBe("master_reconnect");
    expect(database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM review_tree_attempt_batches_v2 WHERE tree_id = ?").get(tree.id)?.count).toBe(0);
    expect(() => stores.bindReviewTreeAttemptV2({ treeId: tree.id, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, launchNonce: descriptor.launchNonce, childSessionId: "A1-session", taskId: "A1-task", leaseToken: reconnected.leaseToken!, leaseEpoch: reconnected.leaseEpoch })).toThrow();
    expect(() => stores.allocateReviewTreeAttemptBatchV2({ treeId: tree.id, lanes: ["A1"], snapshotDigest, leaseToken: reconnected.leaseToken!, leaseEpoch: reconnected.leaseEpoch })).toThrow();
  } finally {
    database.close();
  }
});

test("expired ADMITTED leases recover by rotating authority and admission fields are bounded", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const stores = new Repositories(database);
    stores.upsertRepository({ ...repository, id: "tree-admitted-expiry-repo" });
    const snapshotDigest = digest("s");
    const admitted = stores.admitReviewAgentTreeV2({ id: "admitted-expiry-tree", repositoryId: "tree-admitted-expiry-repo", pullRequestNumber: 6, headSha: digest("h"), baseSha: digest("b"), presetId: "preset", reviewConfigId: "config", snapshotDigest });
    database.sqlite.query("UPDATE review_agent_trees_v2 SET lease_expires_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", admitted.id);
    const recoveredAdmission = stores.admitReviewAgentTreeV2({ id: "admitted-expiry-tree", repositoryId: "tree-admitted-expiry-repo", pullRequestNumber: 6, headSha: digest("h"), baseSha: digest("b"), presetId: "preset", reviewConfigId: "config", snapshotDigest });
    expect(recoveredAdmission.leaseEpoch).toBeGreaterThan(admitted.leaseEpoch);
    expect(recoveredAdmission.leaseToken).not.toBe(admitted.leaseToken);
    const bound = stores.bindReviewAgentTreeMasterV2({ treeId: admitted.id, masterSessionId: "master", statePath: "/state/master", leaseToken: recoveredAdmission.leaseToken!, leaseEpoch: recoveredAdmission.leaseEpoch });
    expect(bound.state).toBe("RUNNING");
    const direct = stores.admitReviewAgentTreeV2({ id: "direct-expiry-tree", repositoryId: "tree-admitted-expiry-repo", pullRequestNumber: 12, headSha: digest("h2"), baseSha: digest("b2"), presetId: "preset", reviewConfigId: "config", snapshotDigest });
    database.sqlite.query("UPDATE review_agent_trees_v2 SET lease_expires_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", direct.id);
    const directBound = stores.bindReviewAgentTreeMasterV2({ treeId: direct.id, masterSessionId: "direct-master", statePath: "/state/direct", leaseToken: direct.leaseToken!, leaseEpoch: direct.leaseEpoch });
    expect(directBound.leaseEpoch).toBeGreaterThan(direct.leaseEpoch);
    expect(() => stores.admitReviewAgentTreeV2({ repositoryId: "tree-admitted-expiry-repo", pullRequestNumber: 7, headSha: digest("h"), baseSha: digest("b"), presetId: "x".repeat(257), reviewConfigId: "config", snapshotDigest })).toThrow();
    expect(() => stores.admitReviewAgentTreeV2({ id: "x".repeat(257), repositoryId: "tree-admitted-expiry-repo", pullRequestNumber: 8, headSha: digest("h"), baseSha: digest("b"), presetId: "preset", reviewConfigId: "config", snapshotDigest })).toThrow();
  } finally {
    database.close();
  }
});

test("batch replay rejects expired descriptors, clears its receipt, and terminalizes the tree", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const stores = new Repositories(database);
    stores.upsertRepository({ ...repository, id: "tree-batch-expiry-repo" });
    const snapshotDigest = digest("s");
    const tree = stores.admitReviewAgentTreeV2({ repositoryId: "tree-batch-expiry-repo", pullRequestNumber: 9, headSha: digest("h"), baseSha: digest("b"), presetId: "preset", reviewConfigId: "config", snapshotDigest });
    const bound = stores.bindReviewAgentTreeMasterV2({ treeId: tree.id, masterSessionId: "master", statePath: "/state/master", leaseToken: tree.leaseToken!, leaseEpoch: tree.leaseEpoch });
    const descriptor = stores.allocateReviewTreeAttemptBatchV2({ treeId: tree.id, lanes: ["A1"], snapshotDigest, idempotencyKey: "expiry-batch", leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch })[0];
    if (!descriptor) throw new Error("batch expiry fixture allocation was empty");
    database.sqlite.query("UPDATE review_lane_attempts_v2 SET descriptor_expires_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", descriptor.attemptId);
    expect(() => stores.allocateReviewTreeAttemptBatchV2({ treeId: tree.id, lanes: ["A1"], snapshotDigest, idempotencyKey: "expiry-batch", leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch })).toThrow();
    expect(database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM review_tree_attempt_batches_v2 WHERE tree_id = ?").get(tree.id)?.count).toBe(0);
    expect(stores.readReviewAgentTreeV2(tree.id)?.state).toBe("FAILED");
  } finally {
    database.close();
  }
});

test("checkpoint authority rejects expired new writes but allows only immutable replay and closed artifact keys", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const stores = new Repositories(database);
    stores.upsertRepository({ ...repository, id: "tree-checkpoint-expiry-repo" });
    const snapshotDigest = digest("s");
    const tree = stores.admitReviewAgentTreeV2({ repositoryId: "tree-checkpoint-expiry-repo", pullRequestNumber: 10, headSha: digest("h"), baseSha: digest("b"), presetId: "preset", reviewConfigId: "config", snapshotDigest });
    const bound = stores.bindReviewAgentTreeMasterV2({ treeId: tree.id, masterSessionId: "master", statePath: "/state/master", leaseToken: tree.leaseToken!, leaseEpoch: tree.leaseEpoch });
    const descriptor = stores.allocateReviewTreeAttemptBatchV2({ treeId: tree.id, lanes: ["A1"], snapshotDigest, leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch })[0];
    if (!descriptor) throw new Error("checkpoint expiry fixture allocation was empty");
    stores.bindReviewTreeAttemptV2({ treeId: tree.id, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, launchNonce: descriptor.launchNonce, childSessionId: "A1-session", taskId: "A1-task", leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
    stores.transitionReviewTreeAttemptV2({ treeId: tree.id, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, childSessionId: "A1-session", taskId: "A1-task", leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
    stores.transitionReviewTreeAttemptV2({ treeId: tree.id, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, childSessionId: "A1-session", taskId: "A1-task", status: "COMPLETE", leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
    const artifact = completeArtifact(tree.id, "A1", descriptor.attempt);
    const input = { treeId: tree.id, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, checkpointKey: descriptor.checkpointKey, artifactDigest: artifactDigest(artifact), artifact, leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch } as const;
    stores.checkpointReviewTreeArtifactV2(input);
    expect(stores.checkpointReviewTreeArtifactV2(input).state).toBe("CHECKPOINTED");
    database.sqlite.query("UPDATE review_lane_attempts_v2 SET descriptor_expires_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", descriptor.attemptId);
    const changedArtifact = { ...artifact, outputDigest: "b".repeat(64) };
    expect(() => stores.checkpointReviewTreeArtifactV2({ ...input, artifact: changedArtifact, artifactDigest: artifactDigest(changedArtifact) })).toThrow();
    expect(stores.readReviewAgentTreeV2(tree.id)?.state).toBe("FAILED");
    const unknownTopLevel = { ...artifact, unexpected: true } as unknown as LaneArtifactV2;
    expect(() => stores.checkpointReviewTreeArtifactV2({ ...input, artifact: unknownTopLevel, artifactDigest: artifactDigest(unknownTopLevel) })).toThrow();
    const unknownCoverage = { ...artifact, coverageProof: { ...artifact.coverageProof, unexpected: true } } as unknown as LaneArtifactV2;
    expect(() => stores.checkpointReviewTreeArtifactV2({ ...input, artifact: unknownCoverage, artifactDigest: artifactDigest(unknownCoverage) })).toThrow();
    const oversized = { ...artifact, findings: Array.from({ length: 25 }, () => "x".repeat(2_000)) };
    expect(() => stores.checkpointReviewTreeArtifactV2({ ...input, artifact: oversized, artifactDigest: artifactDigest(oversized) })).toThrow();
  } finally {
    database.close();
  }
});

test("released publication intents atomically terminalize FINALIZING trees", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const stores = new Repositories(database);
    stores.upsertRepository({ ...repository, id: "tree-release-repo" });
    const snapshotDigest = digest("s");
    const tree = stores.admitReviewAgentTreeV2({ repositoryId: "tree-release-repo", pullRequestNumber: 11, headSha: digest("h"), baseSha: digest("b"), presetId: "preset", reviewConfigId: "config", snapshotDigest });
    stores.bindReviewAgentTreeMasterV2({ treeId: tree.id, masterSessionId: "master", statePath: "/state/master", leaseToken: tree.leaseToken!, leaseEpoch: tree.leaseEpoch });
    const intentId = "release-intent";
    const acceptedDigest = digest("accepted");
    const timestamp = "2026-01-01T00:00:00.000Z";
    database.sqlite.query("INSERT INTO review_tree_publication_intents_v2 (id, tree_id, authority_digest, snapshot_digest, accepted_synthesis_digest, evidence_epoch, action_key, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)").run(intentId, tree.id, tree.authorityDigest, tree.snapshotDigest, acceptedDigest, "epoch", "publish:APPROVED:epoch", timestamp, timestamp);
    database.sqlite.query("UPDATE review_agent_trees_v2 SET state = 'FINALIZING', accepted_synthesis_digest = ?, publication_intent_id = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?").run(acceptedDigest, intentId, timestamp, tree.id);
    expect(stores.releaseReviewTreePublicationIntentV2(tree.id, intentId)).toBeTrue();
    expect(stores.readReviewAgentTreeV2(tree.id)?.state).toBe("FAILED");
    expect(stores.readReviewAgentTreeV2(tree.id)?.failureCode).toBe("publication_released");
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_tree_publication_intents_v2 WHERE id = ?").get(intentId)?.state).toBe("RELEASED");
    expect(stores.releaseReviewTreePublicationIntentV2(tree.id, intentId)).toBeFalse();
    expect(stores.completeReviewAgentTreeV2(tree.id, intentId)).toBeFalse();
  } finally {
    database.close();
  }
});

test("synthesis requires an exact host candidate and completion closes its matching publication intent", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const stores = new Repositories(database);
    stores.upsertRepository({ ...repository, id: "tree-synthesis-repo" });
    const snapshotDigest = digest("s");
    const tree = stores.admitReviewAgentTreeV2({ repositoryId: "tree-synthesis-repo", pullRequestNumber: 5, headSha: digest("h"), baseSha: digest("b"), presetId: "preset", reviewConfigId: "config", snapshotDigest });
    const bound = stores.bindReviewAgentTreeMasterV2({ treeId: tree.id, masterSessionId: "master", statePath: "/state/master", leaseToken: tree.leaseToken!, leaseEpoch: tree.leaseEpoch });
    const descriptors = stores.allocateReviewTreeAttemptBatchV2({ treeId: tree.id, snapshotDigest, leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
    for (const [index, descriptor] of descriptors.entries()) {
      const sessionId = `${descriptor.lane}-session`;
      const taskId = `${descriptor.lane}-task`;
      stores.bindReviewTreeAttemptV2({ treeId: tree.id, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, launchNonce: descriptor.launchNonce, childSessionId: sessionId, taskId, leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
      stores.transitionReviewTreeAttemptV2({ treeId: tree.id, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, childSessionId: sessionId, taskId, leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
      stores.transitionReviewTreeAttemptV2({ treeId: tree.id, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, childSessionId: sessionId, taskId, status: "COMPLETE", leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
      const artifact = completeArtifact(tree.id, descriptor.lane, descriptor.attempt, "A2");
      stores.checkpointReviewTreeArtifactV2({ treeId: tree.id, attemptId: descriptor.attemptId, descriptorDigest: descriptor.descriptorDigest, checkpointKey: descriptor.checkpointKey, artifactDigest: artifactDigest(artifact), artifact, leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
      if (index === 3) {
        expect(stores.readReviewAgentTreeV2(tree.id)?.state).toBe("RUNNING");
        expect(() => stores.allocateReviewTreeSynthesisV2(tree.id, bound.leaseToken!, bound.leaseEpoch)).toThrow();
      }
    }
    const synthesis = stores.allocateReviewTreeSynthesisV2(tree.id, bound.leaseToken!, bound.leaseEpoch);
    const candidate = stores.reviewTreeSynthesisCandidateV2(tree.id);
    expect(candidate.summary).toBe("Adds durable exact-head review orchestration and publication.");
    expect(candidate.coverage.A1).toContain("A1 reviewed its assigned implementation surface");
    expect(candidate.coverage.A2).toContain("A2 reviewed its assigned implementation surface");
    expect(canonicalizeJson(candidate.coverage as never)).not.toContain("receiptsDigest");
    const candidateDigest = sha256Hex(canonicalizeJson(candidate as never));
    const forged = { ...candidate, axisVerdicts: { ...candidate.axisVerdicts, A1: "CHANGES_REQUESTED" } } as const;
    const forgedDigest = sha256Hex(canonicalizeJson(forged as never));
    const forgedSubmitted = stores.submitReviewTreeSynthesisV2({ treeId: tree.id, synthesisAttemptId: synthesis.id, candidate: forged, candidateDigest: forgedDigest, leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
    const rejected = stores.rejectReviewTreeSynthesisV2(tree.id, forgedSubmitted.id, "axis_verdict_mismatch", bound.leaseToken!, bound.leaseEpoch);
    expect(rejected.state).toBe("REJECTED");
    expect(rejected.rejectionCode).toBe("axis_verdict_mismatch");
    expect(database.sqlite.query<{ candidate_json: string; rejection_code: string }, [string]>("SELECT candidate_json, rejection_code FROM review_synthesis_attempts_v2 WHERE id = ?").get(forgedSubmitted.id)?.rejection_code).toBe("axis_verdict_mismatch");
    const retrySynthesis = stores.allocateReviewTreeSynthesisV2(tree.id, bound.leaseToken!, bound.leaseEpoch);
    stores.submitReviewTreeSynthesisV2({ treeId: tree.id, synthesisAttemptId: retrySynthesis.id, candidate, candidateDigest, leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
    expect(candidate.axisVerdicts).toMatchObject({ A1: "APPROVED", A2: "CHANGES_REQUESTED" });
    const finalizing = stores.acceptReviewTreeSynthesisV2({ treeId: tree.id, synthesisAttemptId: retrySynthesis.id, candidate, candidateDigest, acceptedSynthesisDigest: digest("accepted"), evidenceEpoch: "epoch-1", actionKey: "publish:CHANGES_REQUESTED:tree-synthesis", leaseToken: bound.leaseToken!, leaseEpoch: bound.leaseEpoch });
    expect(finalizing.state).toBe("FINALIZING");
    const sealedAction = database.sqlite.query<{ state: string; detail_json: string }, [string]>("SELECT state, detail_json FROM action_reservations WHERE action_key = ?").get("publish:CHANGES_REQUESTED:tree-synthesis");
    expect(sealedAction?.state).toBe("RESERVED");
    expect(JSON.parse(sealedAction?.detail_json ?? "{}") as Record<string, unknown>).toMatchObject({ treeId: tree.id, publicationIntentId: finalizing.publicationIntentId, acceptedSynthesisDigest: digest("accepted"), verdict: "CHANGES_REQUESTED" });
    expect(stores.reviewTreePublicationBindingV2("tree-synthesis-repo", 5, digest("h"), "publish:CHANGES_REQUESTED:tree-synthesis")).toEqual({ treeId: tree.id, publicationIntentId: finalizing.publicationIntentId! });
    expect(stores.completeReviewAgentTreeV2(tree.id, finalizing.publicationIntentId!)).toBeTrue();
    expect(stores.completeReviewAgentTreeV2(tree.id, finalizing.publicationIntentId!)).toBeTrue();
    expect(stores.readReviewAgentTreeV2(tree.id)?.state).toBe("COMPLETED");
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_tree_publication_intents_v2 WHERE id = ?").get(finalizing.publicationIntentId!)?.state).toBe("COMPLETED");
    expect(database.sqlite.query<{ state: string; detail_json: string }, [string]>("SELECT state, detail_json FROM action_reservations WHERE action_key = ?").get("publish:CHANGES_REQUESTED:tree-synthesis")?.state).toBe("COMPLETED");
  } finally {
    database.close();
  }
});
