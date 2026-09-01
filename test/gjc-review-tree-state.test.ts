import { expect, test } from "bun:test";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  REVIEW_TREE_ADJUDICATION_MAX_ATTEMPTS_V1,
  type LaneArtifactV2,
  type RawFindingWireV1,
  type REVIEW_TREE_LANES_V2,
} from "../src/storage/repository-types.js";

const digest = (value: string) => sha256Hex(value);
const repository = {
  id: "tree-state-repo",
  provider: "github" as const,
  externalId: "tree-state",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
};

function engine(stores: Repositories) {
  return stores.insertOrGetReviewEngineBindingComponentsV1({
    lanePromptDigest: digest("lane"),
    masterSystemPromptDigest: digest("master-system"),
    masterTaskPromptDigest: digest("master-task"),
    masterAdjudicationPromptDigest: digest("master-adjudication"),
    workerToolSchemaDigest: digest("tools"),
    brokerFrameSchemaDigest: digest("broker"),
    hostPolicyBundleDigest: digest("policy"),
  });
}

function receipt(snapshotDigest: string) {
  const value = {
    receipts: [
      {
        sequence: 1,
        receiptDigest: digest("receipt"),
        operation: "read_file",
        snapshotDigest,
        path: "src/widget.ts",
        offset: 0,
        bytesRead: 80,
      },
    ],
  };
  return { value, digest: sha256Hex(canonicalizeJson(value)) };
}

function finding(lane: (typeof REVIEW_TREE_LANES_V2)[number], snapshotDigest: string): RawFindingWireV1 {
  return {
    schemaVersion: 1,
    sourceRole: lane,
    targetId: "src/widget.ts:1",
    action: "Add the missing authorization guard.",
    severity: "P1",
    title: "Authorization is missing",
    explanation: "The guarded operation is reachable without authorization.",
    evidence: {
      type: "exact_text",
      snapshotDigest,
      path: "src/widget.ts",
      startByte: 0,
      endByte: 20,
      startLine: 1,
      endLine: 1,
      receiptSequence: 1,
      receiptDigest: digest("receipt"),
    },
  };
}

function artifact(
  treeId: string,
  lane: (typeof REVIEW_TREE_LANES_V2)[number],
  attempt: number,
  snapshotDigest: string,
  receiptDigest: string,
  withFinding = false,
): LaneArtifactV2 {
  return {
    schemaVersion: 2,
    treeId,
    lane,
    attempt,
    status: "COMPLETE",
    snapshotDigest,
    outputDigest: digest(`${lane}:${attempt}`),
    summary: "Review completed against the supplied snapshot.",
    coverageSummary: `${lane} completed its assigned review surface with source-bound evidence.`,
    conclusion: {
      verdict: withFinding ? "DEFECTS_FOUND" : "NO_DEFECT",
      rationale: withFinding
        ? `${lane} found a concrete authorization defect in the exact source.`
        : `${lane} completed its assigned review without finding a concrete defect.`,
      evidence: finding(lane, snapshotDigest).evidence,
    },
    findings: withFinding ? [finding(lane, snapshotDigest)] : [],
    limitations: [],
    coverageProof: { complete: true, missingCoverage: [], receiptsDigest: receiptDigest },
    coverageProofDigest: digest(`coverage:${lane}`),
    ircDigest: digest(`irc:${lane}`),
    terminalSdkSessionId: `${lane}-session`,
    terminalTaskId: `${lane}-task`,
  };
}

function setup() {
  const database = new ParangDatabase(":memory:");
  const stores = new Repositories(database);
  stores.upsertRepository(repository);
  const snapshotDigest = digest("snapshot");
  const engineDigest = engine(stores);
  const tree = stores.admitReviewAgentTreeV2({
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    presetId: "preset",
    reviewConfigId: digest("config"),
    policyDigest: digest("policy"),
    engineDigest,
    snapshotDigest,
  });
  const bound = stores.bindReviewAgentTreeMasterV2({
    treeId: tree.id,
    masterSessionId: "master",
    statePath: "/state/master",
    leaseToken: tree.leaseToken!,
    leaseEpoch: tree.leaseEpoch,
  });
  return { database, stores, tree, bound, snapshotDigest, engineDigest };
}

function completeAll(fixture: ReturnType<typeof setup>, findingLane?: (typeof REVIEW_TREE_LANES_V2)[number]) {
  const { stores, tree, bound, snapshotDigest } = fixture;
  const descriptors = stores.allocateReviewTreeAttemptBatchV2({
    treeId: tree.id,
    snapshotDigest,
    leaseToken: bound.leaseToken!,
    leaseEpoch: bound.leaseEpoch,
  });
  for (const descriptor of descriptors) {
    const session = `${descriptor.lane}-session`;
    const task = `${descriptor.lane}-task`;
    stores.bindReviewTreeAttemptV2({
      treeId: tree.id,
      attemptId: descriptor.attemptId,
      descriptorDigest: descriptor.descriptorDigest,
      launchNonce: descriptor.launchNonce,
      childSessionId: session,
      taskId: task,
      leaseToken: bound.leaseToken!,
      leaseEpoch: bound.leaseEpoch,
    });
    stores.transitionReviewTreeAttemptV2({
      treeId: tree.id,
      attemptId: descriptor.attemptId,
      descriptorDigest: descriptor.descriptorDigest,
      childSessionId: session,
      taskId: task,
      leaseToken: bound.leaseToken!,
      leaseEpoch: bound.leaseEpoch,
    });
    stores.transitionReviewTreeAttemptV2({
      treeId: tree.id,
      attemptId: descriptor.attemptId,
      descriptorDigest: descriptor.descriptorDigest,
      childSessionId: session,
      taskId: task,
      status: "COMPLETE",
      leaseToken: bound.leaseToken!,
      leaseEpoch: bound.leaseEpoch,
    });
    const ledger = receipt(snapshotDigest);
    stores.recordReviewTreeReceiptLedgerV1({
      treeId: tree.id,
      lane: descriptor.lane,
      attempt: descriptor.attempt,
      ledger: ledger.value,
      ledgerDigest: ledger.digest,
    });
    const value = artifact(
      tree.id,
      descriptor.lane,
      descriptor.attempt,
      snapshotDigest,
      ledger.digest,
      descriptor.lane === findingLane,
    );
    stores.checkpointReviewTreeArtifactV2({
      treeId: tree.id,
      attemptId: descriptor.attemptId,
      descriptorDigest: descriptor.descriptorDigest,
      checkpointKey: descriptor.checkpointKey,
      artifactDigest: sha256Hex(canonicalizeJson(value as never)),
      artifact: value,
      leaseToken: bound.leaseToken!,
      leaseEpoch: bound.leaseEpoch,
    });
  }
}

function injectHistoricalCompleteLimitation(fixture: ReturnType<typeof setup>, lane = "A1") {
  const row = fixture.database.sqlite
    .query<{ validation_json: string }, [string, string]>(
      "SELECT validation_json FROM review_tree_validations_v1 WHERE tree_id = ? AND lane = ?",
    )
    .get(fixture.tree.id, lane);
  if (!row) throw new Error("validation fixture is missing");
  const validation = JSON.parse(row.validation_json) as Record<string, unknown>;
  validation.typedLimitations = [
    {
      schemaVersion: 1,
      limitationId: digest("historical-limitation"),
      sourceRole: lane,
      category: "evidence_unavailable",
      fact: "The file-read tool exposed no usable argument contract.",
      preventedClaim: "No file-level defect exists.",
    },
  ];
  const typedLimitationsDigest = sha256Hex(canonicalizeJson(validation.typedLimitations as never));
  fixture.database.sqlite.exec("DROP TRIGGER review_tree_validations_v1_no_update");
  fixture.database.sqlite
    .query(
      "UPDATE review_tree_validations_v1 SET validation_json = ?, typed_limitations_digest = ? WHERE tree_id = ? AND lane = ?",
    )
    .run(canonicalizeJson(validation as never), typedLimitationsDigest, fixture.tree.id, lane);
}

function allocation(fixture: ReturnType<typeof setup>) {
  const recovery = fixture.stores.readReviewTreeRecoverySnapshotV2(fixture.tree.id);
  return fixture.stores.allocateReviewTreeAdjudicationV1({
    treeId: fixture.tree.id,
    leaseToken: fixture.bound.leaseToken!,
    leaseEpoch: fixture.bound.leaseEpoch,
    engineBindingDigest: fixture.engineDigest,
    rawEvidenceDigest: recovery.rawEvidenceDigest!,
    receiptLedgerDigest: recovery.receiptLedgerDigest!,
    validatedFindingsDigest: recovery.validatedFindingsDigest!,
  });
}

test("historical limitation-bearing COMPLETE authority fails closed at every durable re-entry boundary", () => {
  const fixture = setup();
  try {
    completeAll(fixture);
    const recovery = fixture.stores.readReviewTreeRecoverySnapshotV2(fixture.tree.id);
    injectHistoricalCompleteLimitation(fixture);
    expect(() => fixture.stores.readReviewTreeRecoverySnapshotV2(fixture.tree.id)).toThrow(
      /review tree recovery COMPLETE lane cannot carry limitations/,
    );
    expect(() =>
      fixture.stores.allocateReviewTreeAdjudicationV1({
        treeId: fixture.tree.id,
        leaseToken: fixture.bound.leaseToken!,
        leaseEpoch: fixture.bound.leaseEpoch,
        engineBindingDigest: fixture.engineDigest,
        rawEvidenceDigest: recovery.rawEvidenceDigest!,
        receiptLedgerDigest: recovery.receiptLedgerDigest!,
        validatedFindingsDigest: recovery.validatedFindingsDigest!,
      }),
    ).toThrow(/adjudication allocation COMPLETE lane cannot carry limitations/);
    expect(() =>
      fixture.stores.acceptReviewTreeAdjudicationV1({
        treeId: fixture.tree.id,
      } as never),
    ).toThrow(/adjudication acceptance COMPLETE lane cannot carry limitations/);
    expect(() =>
      fixture.stores.submitReviewTreeAdjudicationV1({
        treeId: fixture.tree.id,
      } as never),
    ).toThrow(/adjudication submission COMPLETE lane cannot carry limitations/);
    expect(() => fixture.stores.recoverReviewTreeAdjudicationV1(fixture.tree.id)).toThrow(
      /adjudication recovery COMPLETE lane cannot carry limitations/,
    );
    expect(() =>
      fixture.stores.allocateReviewTreeSynthesisV2(
        fixture.tree.id,
        fixture.bound.leaseToken!,
        fixture.bound.leaseEpoch,
      ),
    ).toThrow(/synthesis allocation COMPLETE lane cannot carry limitations/);
    expect(() => fixture.stores.submitReviewTreeSynthesisV2({ treeId: fixture.tree.id } as never)).toThrow(
      /synthesis submission COMPLETE lane cannot carry limitations/,
    );
    expect(() => fixture.stores.acceptReviewTreeSynthesisV2({ treeId: fixture.tree.id } as never)).toThrow(
      /synthesis acceptance COMPLETE lane cannot carry limitations/,
    );
    expect(() => fixture.stores.readAcceptedReviewTreePublicationAuthorityV1(fixture.tree.id)).toThrow(
      /publication authority COMPLETE lane cannot carry limitations/,
    );
  } finally {
    fixture.database.close();
  }
});

test("source-free P1 checkpoint is rejected and no raw finding becomes a verdict", () => {
  const fixture = setup();
  try {
    const descriptor = fixture.stores.allocateReviewTreeAttemptBatchV2({
      treeId: fixture.tree.id,
      lanes: ["A1"],
      snapshotDigest: fixture.snapshotDigest,
      leaseToken: fixture.bound.leaseToken!,
      leaseEpoch: fixture.bound.leaseEpoch,
    })[0]!;
    fixture.stores.bindReviewTreeAttemptV2({
      treeId: fixture.tree.id,
      attemptId: descriptor.attemptId,
      descriptorDigest: descriptor.descriptorDigest,
      launchNonce: descriptor.launchNonce,
      childSessionId: "A1-session",
      taskId: "A1-task",
      leaseToken: fixture.bound.leaseToken!,
      leaseEpoch: fixture.bound.leaseEpoch,
    });
    fixture.stores.transitionReviewTreeAttemptV2({
      treeId: fixture.tree.id,
      attemptId: descriptor.attemptId,
      descriptorDigest: descriptor.descriptorDigest,
      childSessionId: "A1-session",
      taskId: "A1-task",
      leaseToken: fixture.bound.leaseToken!,
      leaseEpoch: fixture.bound.leaseEpoch,
    });
    fixture.stores.transitionReviewTreeAttemptV2({
      treeId: fixture.tree.id,
      attemptId: descriptor.attemptId,
      descriptorDigest: descriptor.descriptorDigest,
      childSessionId: "A1-session",
      taskId: "A1-task",
      status: "COMPLETE",
      leaseToken: fixture.bound.leaseToken!,
      leaseEpoch: fixture.bound.leaseEpoch,
    });
    const ledger = receipt(fixture.snapshotDigest);
    fixture.stores.recordReviewTreeReceiptLedgerV1({
      treeId: fixture.tree.id,
      lane: "A1",
      attempt: 1,
      ledger: ledger.value,
      ledgerDigest: ledger.digest,
    });
    const malformed = {
      ...artifact(fixture.tree.id, "A1", 1, fixture.snapshotDigest, ledger.digest, true),
      findings: [{ priority: "P1", text: "environment unavailable" }],
    } as unknown as LaneArtifactV2;
    expect(() =>
      fixture.stores.checkpointReviewTreeArtifactV2({
        treeId: fixture.tree.id,
        attemptId: descriptor.attemptId,
        descriptorDigest: descriptor.descriptorDigest,
        checkpointKey: descriptor.checkpointKey,
        artifactDigest: sha256Hex(canonicalizeJson(malformed as never)),
        artifact: malformed,
        leaseToken: fixture.bound.leaseToken!,
        leaseEpoch: fixture.bound.leaseEpoch,
      }),
    ).toThrow();
    const recovery = fixture.stores.readReviewTreeRecoverySnapshotV2(fixture.tree.id);
    expect(recovery.orderedOriginRawFindingIds).toEqual([]);
    expect(recovery.currentAttempts).toMatchObject([{ descriptor: { lane: "A1", attempt: 2 }, state: "ALLOCATED" }]);
    expect(
      fixture.database.sqlite
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM review_lane_attempts_v2 WHERE tree_id = ? AND state = 'RUNNING'",
        )
        .get(fixture.tree.id),
    ).toEqual({ count: 0 });
    expect(
      fixture.database.sqlite
        .query<{ count: number }, [string]>(
          "SELECT COUNT(*) AS count FROM review_tree_artifact_rejections_v1 WHERE tree_id = ?",
        )
        .get(fixture.tree.id),
    ).toEqual({ count: 1 });
  } finally {
    fixture.database.close();
  }
});

test("five COMPLETE artifacts enter adjudication, and accepted source-bound adjudication alone enables synthesis", () => {
  const fixture = setup();
  try {
    completeAll(fixture, "A1");
    expect(fixture.stores.readReviewTreeRecoverySnapshotV2(fixture.tree.id).tree.state).toBe("RUNNING");
    expect(() =>
      fixture.stores.allocateReviewTreeSynthesisV2(
        fixture.tree.id,
        fixture.bound.leaseToken!,
        fixture.bound.leaseEpoch,
      ),
    ).toThrow();
    const attempt = allocation(fixture);
    const request = fixture.stores.readReviewTreeAdjudicationRequestV1(fixture.tree.id, attempt.id);
    expect(request.validatedFindings[0]?.eligibility.allowed).toEqual(["preserve", "reject", "owner_confirmation"]);
    const adjudications = request.validatedFindings.map((value) => ({
      schemaVersion: 1 as const,
      findingId: value.findingId,
      disposition: "preserve" as const,
      reasonCode: "source_proven_repository_action" as const,
      rationale: "The host-validated source evidence proves the defect.",
    }));
    const candidateDigest = sha256Hex(canonicalizeJson(adjudications as never));
    const finalFindings = request.validatedFindings.map((value) => ({
      schemaVersion: 1 as const,
      findingId: value.findingId,
      originRawFindingIds: value.rawFindingIds,
      targetId: value.targetId,
      action: value.action,
      severity: value.severity,
      title: value.title,
      explanation: value.explanation,
      evidence: value.evidence,
      evidenceDigest: value.evidenceDigest,
      sourceRoles: value.sourceRoles,
      adjudicationReasonCode: "source_proven_repository_action",
    }));
    const acceptedDigest = sha256Hex(
      canonicalizeJson({
        schemaVersion: 1,
        treeId: fixture.tree.id,
        engineBindingDigest: request.engineBindingDigest,
        rawEvidenceDigest: request.rawEvidenceDigest,
        receiptLedgerDigest: request.receiptLedgerDigest,
        validatedFindingsDigest: request.validatedFindingsDigest,
        candidateDigest,
        adjudications,
      } as never),
    );
    fixture.stores.acceptReviewTreeAdjudicationV1({
      ...request,
      adjudications,
      candidateDigest,
      finalFindings,
      finalEvidenceDigest: sha256Hex(
        canonicalizeJson({
          schemaVersion: 2,
          treeId: fixture.tree.id,
          engineBindingDigest: request.engineBindingDigest,
          finalFindings,
        } as never),
      ),
      acceptedAdjudicationDigest: acceptedDigest,
      leaseToken: fixture.bound.leaseToken!,
      leaseEpoch: fixture.bound.leaseEpoch,
    });
    expect(fixture.stores.readReviewTreeRecoverySnapshotV2(fixture.tree.id).tree.state).toBe("SYNTHESIS_READY");
    expect(
      fixture.stores.allocateReviewTreeAttemptBatchV2({
        treeId: fixture.tree.id,
        snapshotDigest: fixture.snapshotDigest,
        leaseToken: fixture.bound.leaseToken!,
        leaseEpoch: fixture.bound.leaseEpoch,
      }),
    ).toEqual([]);
  } finally {
    fixture.database.close();
  }
});

test("semantic adjudication can reject source-cited text that does not establish a defect", () => {
  const fixture = setup();
  try {
    completeAll(fixture, "A1");
    const attempt = allocation(fixture);
    const request = fixture.stores.readReviewTreeAdjudicationRequestV1(fixture.tree.id, attempt.id);
    const adjudications = request.validatedFindings.map((value) => ({
      schemaVersion: 1 as const,
      findingId: value.findingId,
      disposition: "reject" as const,
      reasonCode: "evidence_does_not_establish_defect",
      rationale: "The cited bytes establish a behavior change but no violated contract or concrete failure.",
    }));
    const candidateDigest = sha256Hex(canonicalizeJson(adjudications as never));
    const finalFindings: [] = [];
    const acceptedAdjudicationDigest = sha256Hex(
      canonicalizeJson({
        schemaVersion: 1,
        treeId: fixture.tree.id,
        engineBindingDigest: request.engineBindingDigest,
        rawEvidenceDigest: request.rawEvidenceDigest,
        receiptLedgerDigest: request.receiptLedgerDigest,
        validatedFindingsDigest: request.validatedFindingsDigest,
        candidateDigest,
        adjudications,
      } as never),
    );
    fixture.stores.acceptReviewTreeAdjudicationV1({
      ...request,
      adjudications,
      candidateDigest,
      finalFindings,
      finalEvidenceDigest: sha256Hex(
        canonicalizeJson({
          schemaVersion: 2,
          treeId: fixture.tree.id,
          engineBindingDigest: request.engineBindingDigest,
          finalFindings,
        } as never),
      ),
      acceptedAdjudicationDigest,
      leaseToken: fixture.bound.leaseToken!,
      leaseEpoch: fixture.bound.leaseEpoch,
    });
    const final = fixture.database.sqlite
      .query<{ overall_verdict: string; final_findings_json: string }, [string]>(
        "SELECT overall_verdict, final_findings_json FROM review_adjudication_final_v1 WHERE tree_id = ?",
      )
      .get(fixture.tree.id);
    expect(final).toEqual({ overall_verdict: "APPROVED", final_findings_json: "[]" });
  } finally {
    fixture.database.close();
  }
});

test("adjudication replays its first allocation, then the bounded rejected attempts terminalize owner confirmation", () => {
  const fixture = setup();
  try {
    completeAll(fixture);
    const first = allocation(fixture);
    expect(allocation(fixture).id).toBe(first.id);
    const input = {
      treeId: fixture.tree.id,
      adjudicationAttemptId: first.id,
      leaseToken: fixture.bound.leaseToken!,
      leaseEpoch: fixture.bound.leaseEpoch,
      engineBindingDigest: first.engineBindingDigest,
      rawEvidenceDigest: first.rawEvidenceDigest,
      receiptLedgerDigest: first.receiptLedgerDigest,
      validatedFindingsDigest: first.validatedFindingsDigest,
    };
    expect(fixture.stores.rejectReviewTreeAdjudicationV1({ ...input, rejectionCode: "timeout" })).toEqual({
      state: "ADJUDICATION_READY",
    });
    for (let attempt = 2; attempt < REVIEW_TREE_ADJUDICATION_MAX_ATTEMPTS_V1; attempt += 1) {
      const retry = allocation(fixture);
      expect(retry.attempt).toBe(attempt);
      expect(
        fixture.stores.rejectReviewTreeAdjudicationV1({
          ...input,
          adjudicationAttemptId: retry.id,
          rejectionCode: "timeout",
        }),
      ).toEqual({ state: "ADJUDICATION_READY" });
    }
    const final = allocation(fixture);
    expect(final.attempt).toBe(REVIEW_TREE_ADJUDICATION_MAX_ATTEMPTS_V1);
    expect(
      fixture.stores.rejectReviewTreeAdjudicationV1({
        ...input,
        adjudicationAttemptId: final.id,
        rejectionCode: "semantic_disagreement",
      }),
    ).toEqual({ state: "OWNER_CONFIRMATION" });
    expect(fixture.stores.readReviewTreeRecoverySnapshotV2(fixture.tree.id).ownerConfirmation?.reasonCode).toBe(
      "semantic_disagreement",
    );
    expect(fixture.stores.readReviewTreeRecoverySnapshotV2(fixture.tree.id).tree.state).toBe("FAILED");
  } finally {
    fixture.database.close();
  }
});
