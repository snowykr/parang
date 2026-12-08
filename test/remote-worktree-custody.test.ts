import { expect, test } from "bun:test";
import type { ReviewWorktreeCustodyMessage, ReviewWorktreeReleaseAck } from "../src/runtime/review-agent-protocol.js";
import { ComputeEnvironmentStore } from "../src/storage/compute-environments.js";
import { ParangDatabase } from "../src/storage/database.js";
import { RemoteWorktreeCustody } from "../src/storage/remote-worktree-custody.js";
import { Repositories } from "../src/storage/repositories.js";

function fixture() {
  const database = new ParangDatabase(":memory:");
  const environments = new ComputeEnvironmentStore(database);
  const custody = new RemoteWorktreeCustody(database);
  new Repositories(database).upsertRepository({
    id: "repo",
    provider: "github",
    externalId: "acme/widget",
    owner: "acme",
    name: "widget",
    defaultBranch: "main",
  });
  let sequence = 0;
  const seed = (host: string, agentId: string | null = "agent-one") => {
    sequence += 1;
    const environment = environments.add({
      label: "same-label",
      connection: { host, workspaceRoot: "/host-only/workspaces" },
    });
    const claimToken = `claim-${sequence}`;
    const jobId = `job-${sequence}`;
    const descriptorDigest = String(sequence).repeat(64);
    const now = new Date().toISOString();
    const configuration = {
      connection: environment.connection,
      pinnedHostKey: null,
      effectiveExecutionMode: "wsl",
      effectiveWslDistribution: "Ubuntu",
    };
    database.sqlite
      .query(`INSERT INTO review_jobs(id,repository_id,pull_request_number,head_sha,base_sha,review_config_id,state,requested_at)
      VALUES (?,'repo',?,?,?,?,'CANCELLED',?)`)
      .run(jobId, sequence, "a".repeat(40), "b".repeat(40), "c".repeat(64), now);
    database.sqlite
      .query(`INSERT INTO compute_environment_reservations
      (claim_token,job_id,environment_id,configuration_revision,configuration_json,state,agent_id,agent_incarnation,descriptor_digest,reserved_at,updated_at)
      VALUES (?,?,?,?,?,'RELEASED',?,'boot-one',?,?,?)`)
      .run(
        claimToken,
        jobId,
        environment.id,
        environment.revision,
        JSON.stringify(configuration),
        agentId,
        descriptorDigest,
        now,
        now,
      );
    const message: ReviewWorktreeCustodyMessage = {
      version: 1,
      type: "worktree_custody",
      environmentId: environment.id,
      agentIncarnation: "boot-one",
      attemptId: claimToken,
      descriptorDigest,
      markerDigest: "d".repeat(64),
      workspaceRoot: "/host-only/workspaces",
      checkoutName: "same-checkout-name",
      drained: false,
    };
    return { environment, claimToken, message, configuration };
  };
  const accept = (claimToken: string, resultDigest = "e".repeat(64)) => {
    const now = new Date().toISOString();
    database.sqlite
      .query(`UPDATE compute_environment_reservations SET started_at=?,accepted_at=?,
      result_digest=?,seal_identity_digest=? WHERE claim_token=?`)
      .run(now, now, resultDigest, "f".repeat(64), claimToken);
  };
  return { database, environments, custody, seed, accept };
}

test("custody indexes released reservations by stable environment and copies their immutable complete configuration", () => {
  const f = fixture();
  try {
    const a = f.seed("first-host");
    const b = f.seed("second-host");
    expect(f.custody.recordHeld(a.message, a.claimToken, "boot-one")).toBeTrue();
    expect(f.custody.recordHeld(b.message, b.claimToken, "boot-one")).toBeTrue();
    expect(f.custody.listHeld()).toHaveLength(2);
    expect(f.custody.listHeld(a.environment.id)).toMatchObject([
      { environmentId: a.environment.id, checkoutName: "same-checkout-name", configuration: a.configuration },
    ]);
    const before = f.custody.listHeld(a.environment.id)[0]!;
    f.environments.update(a.environment.id, a.environment.revision, { label: "renamed", laneLimit: 2 });
    expect(f.custody.listHeld(a.environment.id)[0]).toEqual(before);
    const current = f.environments.get(a.environment.id)!;
    expect(() =>
      f.environments.update(current.id, current.revision, { connection: { host: "replacement-host" } }),
    ).toThrow();
    expect(() => f.environments.remove(current.id, current.revision)).toThrow();
    expect(f.custody.recordHeld({ ...a.message, drained: true }, a.claimToken, "boot-one")).toBeTrue();
    expect(f.custody.recordHeld(a.message, a.claimToken, "boot-one")).toBeTrue();
    expect(f.custody.listHeld(a.environment.id)).toMatchObject([{ drained: true }]);
    expect(f.custody.listHeld(b.environment.id)).toMatchObject([{ drained: false }]);
    expect(f.database.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    f.database.close();
  }
});

test("unsolicited, changed, cross-environment, and old-incarnation custody evidence is rejected", () => {
  const f = fixture();
  try {
    const a = f.seed("first-host");
    const b = f.seed("second-host");
    expect(f.custody.recordHeld(a.message, "missing-claim", "boot-one")).toBeFalse();
    expect(f.custody.recordHeld(a.message, a.claimToken, "boot-two")).toBeFalse();
    expect(
      f.custody.recordHeld({ ...a.message, environmentId: b.environment.id }, a.claimToken, "boot-one"),
    ).toBeFalse();
    expect(
      f.custody.recordHeld({ ...a.message, descriptorDigest: "f".repeat(64) }, a.claimToken, "boot-one"),
    ).toBeFalse();
    expect(
      f.custody.recordHeld({ ...a.message, attemptId: "different-attempt" }, a.claimToken, "boot-one"),
    ).toBeFalse();
    expect(f.custody.listHeld()).toEqual([]);
    expect(f.custody.recordHeld(a.message, a.claimToken, "boot-one")).toBeTrue();
    for (const changed of [
      { checkoutName: "different" },
      { workspaceRoot: "/other-host-root" },
      { markerDigest: "f".repeat(64) },
    ])
      expect(f.custody.recordHeld({ ...a.message, ...changed }, a.claimToken, "boot-one")).toBeFalse();
    expect(f.custody.listHeld()).toHaveLength(1);
  } finally {
    f.database.close();
  }
});

test("release outbox and ACKs are idempotent and fence current incarnation, marker, request, attempt and environment", () => {
  const f = fixture();
  try {
    const a = f.seed("first-host");
    const b = f.seed("second-host");
    f.custody.recordHeld(a.message, a.claimToken, "boot-one");
    f.custody.recordHeld(b.message, b.claimToken, "boot-one");
    const row = f.custody.listHeld(a.environment.id)[0]!;
    expect(f.custody.requestRelease(b.environment.id, row.custodyId)).toBeNull();
    expect(f.custody.requestRelease(a.environment.id, row.checkoutName)).toBeNull();
    const requested = f.custody.requestRelease(a.environment.id, row.custodyId)!;
    expect(requested.outcome).toBe("requested");
    expect(f.custody.requestRelease(a.environment.id, row.custodyId)).toEqual(requested);
    const first = f.custody.pendingReleases(a.environment.id, "boot-one", "agent-one")[0]!;
    expect(f.custody.pendingReleases(a.environment.id, "boot-two", "agent-one")).toEqual([
      { ...first, agentIncarnation: "boot-two" },
    ]);
    const ack: ReviewWorktreeReleaseAck = {
      ...first,
      type: "worktree_release_ack",
      outcome: "reclaimed",
      drained: true,
    };
    expect(f.custody.acknowledgeRelease(ack, "boot-two", "agent-one")).toBeFalse();
    for (const changed of [
      { environmentId: b.environment.id },
      { requestId: "other-request" },
      { markerDigest: "f".repeat(64) },
      { attemptId: b.claimToken },
      { descriptorDigest: "f".repeat(64) },
    ])
      expect(f.custody.acknowledgeRelease({ ...ack, ...changed }, "boot-one", "agent-one")).toBeFalse();
    expect(f.custody.listHeld(a.environment.id)).toHaveLength(1);
    const current = { ...ack, agentIncarnation: "boot-two" };
    expect(f.custody.acknowledgeRelease(current, "boot-two", "agent-one")).toBeTrue();
    expect(f.custody.acknowledgeRelease(current, "boot-two", "agent-one")).toBeTrue();
    expect(f.custody.acknowledgeRelease({ ...current, outcome: "gone" }, "boot-two", "agent-one")).toBeFalse();
    expect(f.custody.pendingReleases(a.environment.id, "boot-two", "agent-one")).toEqual([]);
    expect(f.custody.listHeld(a.environment.id)).toEqual([]);
    expect(f.custody.listHeld(b.environment.id)).toHaveLength(1);
    const currentEnvironment = f.environments.get(a.environment.id)!;
    expect(f.environments.remove(currentEnvironment.id, currentEnvironment.revision)).toBeUndefined();
    // Tombstones never erase the old route or release proof.
    expect(
      f.database.sqlite
        .query("SELECT configuration_json,state FROM remote_worktree_custody WHERE custody_id=?")
        .get(row.custodyId),
    ).toEqual({ configuration_json: JSON.stringify(a.configuration), state: "RECLAIMED" });
  } finally {
    f.database.close();
  }
});

test("automatic release requires exact accepted result, explicit registration policy and verified drain in either delivery order", () => {
  for (const receiptFirst of [true, false]) {
    const f = fixture();
    try {
      const a = f.seed("first-host");
      const policy = { ...a.message, custodyDisposition: "normal_success" as const };
      expect(f.custody.recordHeld(policy, a.claimToken, "boot-one")).toBeTrue();
      expect(f.custody.queueAcceptedRelease(a.claimToken)).toBeNull();
      if (receiptFirst) f.accept(a.claimToken);
      const complete = { ...policy, resultDigest: "e".repeat(64), drained: true };
      expect(f.custody.recordHeld(complete, a.claimToken, "boot-one")).toBeTrue();
      if (!receiptFirst) {
        expect(f.custody.queueAcceptedRelease(a.claimToken)).toBeNull();
        f.accept(a.claimToken);
      }
      const queued = f.custody.queueAcceptedRelease(a.claimToken)!;
      expect(queued.outcome).toBe("requested");
      expect(f.custody.queueAcceptedRelease(a.claimToken)).toEqual(queued);
      expect(f.custody.recordHeld(complete, a.claimToken, "boot-one")).toBeTrue();
      expect(f.custody.queueAcceptedRelease(a.claimToken)).toEqual(queued);
      const request = f.custody.pendingReleases(a.environment.id, "boot-two", "agent-one")[0]!;
      expect(request.requestId).toBe(queued.requestId);
      expect(f.custody.pendingReleases(a.environment.id, "boot-three", "agent-one")).toEqual([
        { ...request, agentIncarnation: "boot-three" },
      ]);
      expect(
        f.custody.acknowledgeRelease(
          { ...request, type: "worktree_release_ack", outcome: "gone", drained: true },
          "boot-two",
          "agent-one",
        ),
      ).toBeTrue();
      expect(f.custody.queueAcceptedRelease(a.claimToken)).toBeNull();
      expect(f.custody.listHeld()).toEqual([]);
    } finally {
      f.database.close();
    }
  }
});

test("manual, operator-held and incomplete or mismatched accepted custody never auto-releases", () => {
  for (const variant of [
    "missing",
    "hold",
    "no_drain",
    "no_digest",
    "different_digest",
    "no_start",
    "no_seal",
    "wrong_incarnation",
    "wrong_descriptor",
    "wrong_environment",
  ] as const) {
    const f = fixture();
    try {
      const a = f.seed("first-host");
      f.accept(a.claimToken);
      const message: ReviewWorktreeCustodyMessage = {
        ...a.message,
        drained: variant !== "no_drain",
        resultDigest: "e".repeat(64),
        ...(variant === "missing"
          ? {}
          : { custodyDisposition: variant === "hold" ? "operator_hold" : "normal_success" }),
      };
      if (variant === "no_digest") delete (message as { resultDigest?: string }).resultDigest;
      if (variant === "different_digest") (message as { resultDigest: string }).resultDigest = "a".repeat(64);
      expect(f.custody.recordHeld(message, a.claimToken, "boot-one")).toBeTrue();
      const changes: Partial<Record<typeof variant, string>> = {
        no_start: "started_at=NULL",
        no_seal: "seal_identity_digest=NULL",
        wrong_incarnation: "agent_incarnation='boot-other'",
        wrong_descriptor: "descriptor_digest='mismatched'",
        wrong_environment: "environment_id='local'",
      };
      if (changes[variant])
        f.database.sqlite
          .query(`UPDATE compute_environment_reservations SET ${changes[variant]} WHERE claim_token=?`)
          .run(a.claimToken);
      expect(f.custody.queueAcceptedRelease(a.claimToken)).toBeNull();
      expect(f.custody.pendingReleases(a.environment.id, "boot-one", "agent-one")).toEqual([]);
      expect(f.custody.listHeld()).toMatchObject([{ state: "HELD" }]);
      // Explicit operator release remains available independently of automatic policy.
      expect(f.custody.requestRelease(a.environment.id, f.custody.listHeld()[0]!.custodyId)).not.toBeNull();
    } finally {
      f.database.close();
    }
  }
});

test("conflicting authenticated custody replay permanently blocks auto release without cancelling operator intent", () => {
  for (const operator of [false, true]) {
    for (const conflict of ["disposition", "digest", "path"] as const) {
      const f = fixture();
      try {
        const a = f.seed("first-host");
        f.accept(a.claimToken);
        const complete = {
          ...a.message,
          custodyDisposition: "normal_success" as const,
          resultDigest: "e".repeat(64),
          drained: true,
        };
        f.custody.recordHeld(complete, a.claimToken, "boot-one");
        const queued = f.custody.queueAcceptedRelease(a.claimToken)!;
        if (operator) f.custody.requestRelease(a.environment.id, queued.custodyId);
        const changed =
          conflict === "disposition"
            ? { custodyDisposition: "operator_hold" as const }
            : conflict === "digest"
              ? { resultDigest: "a".repeat(64) }
              : { checkoutName: "other-checkout" };
        expect(f.custody.recordHeld({ ...complete, ...changed }, a.claimToken, "boot-one")).toBeFalse();
        expect(f.custody.recordHeld(complete, a.claimToken, "boot-one")).toBeTrue();
        expect(f.custody.queueAcceptedRelease(a.claimToken)).toBeNull();
        expect(f.custody.listHeld()).toMatchObject([
          { dispositionAmbiguous: true, state: operator ? "RELEASE_REQUESTED" : "HELD" },
        ]);
        expect(f.custody.pendingReleases(a.environment.id, "boot-one", "agent-one")).toHaveLength(operator ? 1 : 0);
      } finally {
        f.database.close();
      }
    }
  }
});

test("conflicts suppress already-dispatched automatic replay but preserve an explicit operator override", () => {
  const f = fixture();
  try {
    const a = f.seed("first-host");
    f.accept(a.claimToken);
    const complete = {
      ...a.message,
      custodyDisposition: "normal_success" as const,
      resultDigest: "e".repeat(64),
      drained: true,
    };
    f.custody.recordHeld(complete, a.claimToken, "boot-one");
    const queued = f.custody.queueAcceptedRelease(a.claimToken)!;
    expect(f.custody.pendingReleases(a.environment.id, "boot-one", "agent-one")).toHaveLength(1);
    expect(
      f.custody.recordHeld({ ...complete, custodyDisposition: "operator_hold" }, a.claimToken, "boot-one"),
    ).toBeFalse();
    expect(f.custody.listHeld()).toMatchObject([{ state: "RELEASE_REQUESTED", releaseRequestId: queued.requestId }]);
    expect(f.custody.pendingReleases(a.environment.id, "boot-two", "agent-one")).toEqual([]);
    expect(f.custody.queueAcceptedRelease(a.claimToken)).toBeNull();
    expect(f.custody.requestRelease(a.environment.id, queued.custodyId)).toEqual(queued);
    expect(f.custody.pendingReleases(a.environment.id, "boot-two", "agent-one")).toHaveLength(1);
  } finally {
    f.database.close();
  }
});

test("invalid persisted drain records cannot authorize automatic release", () => {
  const f = fixture();
  try {
    const a = f.seed("first-host");
    f.accept(a.claimToken);
    f.custody.recordHeld(
      { ...a.message, custodyDisposition: "normal_success", resultDigest: "e".repeat(64), drained: true },
      a.claimToken,
      "boot-one",
    );
    for (const invalid of ["{", "{}", JSON.stringify({ ...a.message, drained: true, markerDigest: "a".repeat(64) })]) {
      f.database.sqlite
        .query("UPDATE remote_worktree_custody SET drain_receipt_json=? WHERE attempt_id=?")
        .run(invalid, a.claimToken);
      expect(f.custody.queueAcceptedRelease(a.claimToken)).toBeNull();
    }
  } finally {
    f.database.close();
  }
});

test("missing registration policy cannot be upgraded by later success evidence", () => {
  const f = fixture();
  try {
    const a = f.seed("first-host");
    f.custody.recordHeld(a.message, a.claimToken, "boot-one");
    f.accept(a.claimToken);
    expect(
      f.custody.recordHeld(
        { ...a.message, custodyDisposition: "normal_success", resultDigest: "e".repeat(64), drained: true },
        a.claimToken,
        "boot-one",
      ),
    ).toBeFalse();
    expect(f.custody.queueAcceptedRelease(a.claimToken)).toBeNull();
    expect(f.custody.listHeld()).toMatchObject([{ custodyDisposition: "manual", dispositionAmbiguous: true }]);
  } finally {
    f.database.close();
  }
});

test("a refused automatic release does not spin new requests and still permits operator retry", () => {
  const f = fixture();
  try {
    const a = f.seed("first-host");
    f.accept(a.claimToken);
    const complete = {
      ...a.message,
      custodyDisposition: "normal_success" as const,
      resultDigest: "e".repeat(64),
      drained: true,
    };
    f.custody.recordHeld(complete, a.claimToken, "boot-one");
    const first = f.custody.queueAcceptedRelease(a.claimToken)!;
    const request = f.custody.pendingReleases(a.environment.id, "boot-one", "agent-one")[0]!;
    expect(
      f.custody.acknowledgeRelease(
        { ...request, type: "worktree_release_ack", outcome: "refused", drained: true },
        "boot-one",
        "agent-one",
      ),
    ).toBeTrue();
    f.custody.recordHeld(complete, a.claimToken, "boot-one");
    expect(f.custody.queueAcceptedRelease(a.claimToken)).toBeNull();
    expect(f.custody.pendingReleases(a.environment.id, "boot-one", "agent-one")).toEqual([]);
    expect(f.custody.requestRelease(a.environment.id, first.custodyId)!.requestId).not.toBe(first.requestId);
  } finally {
    f.database.close();
  }
});

test("release ACK and RELEASED reservation alone are not automatic cleanup drain proof", () => {
  const f = fixture();
  try {
    const a = f.seed("first-host");
    f.accept(a.claimToken);
    f.custody.recordHeld(
      { ...a.message, custodyDisposition: "normal_success", resultDigest: "e".repeat(64) },
      a.claimToken,
      "boot-one",
    );
    const row = f.custody.listHeld()[0]!;
    f.custody.requestRelease(a.environment.id, row.custodyId);
    const request = f.custody.pendingReleases(a.environment.id, "boot-one", "agent-one")[0]!;
    f.custody.acknowledgeRelease(
      { ...request, type: "worktree_release_ack", outcome: "refused", drained: true },
      "boot-one",
      "agent-one",
    );
    expect(f.custody.listHeld()).toMatchObject([{ drained: false }]);
    expect(f.custody.queueAcceptedRelease(a.claimToken)).toBeNull();
  } finally {
    f.database.close();
  }
});

test("refused releases retain custody and a later operator retry gets a fresh request ID", () => {
  const f = fixture();
  try {
    const a = f.seed("first-host");
    f.custody.recordHeld(a.message, a.claimToken, "boot-one");
    const row = f.custody.listHeld()[0]!;
    const first = f.custody.requestRelease(a.environment.id, row.custodyId)!;
    const request = f.custody.pendingReleases(a.environment.id, "boot-one", "agent-one")[0]!;
    expect(
      f.custody.acknowledgeRelease(
        { ...request, type: "worktree_release_ack", outcome: "refused", drained: false },
        "boot-one",
        "agent-one",
      ),
    ).toBeTrue();
    expect(f.custody.listHeld()).toMatchObject([{ state: "HELD", releaseRequestId: null }]);
    expect(f.custody.requestRelease(a.environment.id, row.custodyId)!.requestId).not.toBe(first.requestId);
  } finally {
    f.database.close();
  }
});

test("release authority binds to the stable reservation owner across a new incarnation", () => {
  const f = fixture();
  try {
    const a = f.seed("first-host");
    f.accept(a.claimToken);
    f.custody.recordHeld(
      { ...a.message, custodyDisposition: "normal_success", resultDigest: "e".repeat(64), drained: true },
      a.claimToken,
      "boot-one",
    );
    const queued = f.custody.queueAcceptedRelease(a.claimToken)!;
    // A different resident at the same SSH configuration never receives the queued request.
    expect(f.custody.pendingReleases(a.environment.id, "boot-one", "agent-two")).toEqual([]);
    expect(
      f.database.sqlite
        .query("SELECT state,release_dispatched FROM remote_worktree_custody WHERE custody_id=?")
        .get(queued.custodyId),
    ).toEqual({ state: "RELEASE_REQUESTED", release_dispatched: 0 });
    // The original stable owner may return at a new incarnation.
    const request = f.custody.pendingReleases(a.environment.id, "boot-two", "agent-one")[0]!;
    expect(request).toMatchObject({ requestId: queued.requestId, agentIncarnation: "boot-two" });
    const ack: ReviewWorktreeReleaseAck = {
      ...request,
      type: "worktree_release_ack",
      outcome: "reclaimed",
      drained: true,
    };
    // A different resident never settles the request.
    expect(f.custody.acknowledgeRelease(ack, "boot-two", "agent-two")).toBeFalse();
    expect(f.custody.listHeld(a.environment.id)).toMatchObject([{ state: "RELEASE_REQUESTED" }]);
    expect(f.custody.acknowledgeRelease(ack, "boot-two", "agent-one")).toBeTrue();
    expect(f.custody.listHeld(a.environment.id)).toEqual([]);
  } finally {
    f.database.close();
  }
});

test("release authority fails closed without a captured reservation owner identity", () => {
  const f = fixture();
  try {
    const a = f.seed("first-host", null);
    f.custody.recordHeld(a.message, a.claimToken, "boot-one");
    const row = f.custody.listHeld()[0]!;
    const queued = f.custody.requestRelease(a.environment.id, row.custodyId)!;
    for (const agentId of ["", "agent-one"])
      expect(f.custody.pendingReleases(a.environment.id, "boot-one", agentId)).toEqual([]);
    expect(
      f.database.sqlite
        .query("SELECT state,release_dispatched FROM remote_worktree_custody WHERE custody_id=?")
        .get(queued.custodyId),
    ).toEqual({ state: "RELEASE_REQUESTED", release_dispatched: 0 });
    const ack: ReviewWorktreeReleaseAck = {
      version: 1,
      type: "worktree_release_ack",
      environmentId: a.environment.id,
      agentIncarnation: "boot-one",
      attemptId: a.claimToken,
      descriptorDigest: a.message.descriptorDigest,
      markerDigest: a.message.markerDigest,
      requestId: queued.requestId,
      outcome: "reclaimed",
      drained: true,
    };
    expect(f.custody.acknowledgeRelease(ack, "boot-one", "agent-one")).toBeFalse();
    expect(f.custody.acknowledgeRelease(ack, "boot-one", "")).toBeFalse();
    expect(f.custody.listHeld(a.environment.id)).toMatchObject([{ state: "RELEASE_REQUESTED" }]);
  } finally {
    f.database.close();
  }
});
