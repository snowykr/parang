import { expect, test } from "bun:test";
import { canonicalizeJson, type JsonValue } from "../src/contracts/canonical.js";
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
  const seed = (
    host: string,
    agentId: string | null = "agent-one",
    options: { readonly environment?: ReturnType<typeof environments.add>; readonly jobId?: string } = {},
  ) => {
    sequence += 1;
    const environment =
      options.environment ??
      environments.add({
        label: "same-label",
        connection: { host, workspaceRoot: "/host-only/workspaces" },
      });
    const claimToken = `claim-${sequence}`;
    const jobId = options.jobId ?? `job-${sequence}`;
    const descriptorDigest = sequence.toString(16).padStart(64, "0");
    const now = new Date().toISOString();
    const configuration = {
      connection: environment.connection,
      pinnedHostKey: null,
      effectiveExecutionMode: "wsl",
      effectiveWslDistribution: "Ubuntu",
    };
    if (options.jobId === undefined)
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
    return { environment, claimToken, jobId, message, configuration };
  };
  const accept = (claimToken: string, resultDigest = "e".repeat(64)) => {
    const now = new Date().toISOString();
    database.sqlite
      .query(`UPDATE compute_environment_reservations SET started_at=?,accepted_at=?,
      result_digest=?,seal_identity_digest=? WHERE claim_token=?`)
      .run(now, now, resultDigest, "f".repeat(64), claimToken);
  };
  /** The attempt row named by the claim: `review_runs.id = custody.attempt_id = reservation.claim_token`. */
  const attempt = (
    seeded: { readonly claimToken: string; readonly jobId: string; readonly environment: { readonly id: string } },
    state: "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED",
    number = 1,
  ) => {
    database.sqlite
      .query("INSERT INTO review_runs (id,job_id,attempt,state,started_at,environment_id) VALUES (?,?,?,?,?,?)")
      .run(seeded.claimToken, seeded.jobId, number, state, new Date().toISOString(), seeded.environment.id);
  };
  const reservationState = (claimToken: string, state: string) => {
    database.sqlite
      .query("UPDATE compute_environment_reservations SET state=? WHERE claim_token=?")
      .run(state, claimToken);
  };
  return { database, environments, custody, seed, accept, attempt, reservationState };
}

type Fixture = ReturnType<typeof fixture>;
type Seeded = ReturnType<Fixture["seed"]>;

const RESULT = "e".repeat(64);

function drainedSuccess(
  seeded: Seeded,
  extra: Partial<ReviewWorktreeCustodyMessage> = {},
): ReviewWorktreeCustodyMessage {
  return { ...seeded.message, custodyDisposition: "normal_success", drained: true, ...extra };
}

function ackFor(
  seeded: Seeded,
  requestId: string,
  outcome: ReviewWorktreeReleaseAck["outcome"],
  drained = true,
): ReviewWorktreeReleaseAck {
  return {
    version: 1,
    type: "worktree_release_ack",
    environmentId: seeded.environment.id,
    agentIncarnation: "boot-one",
    attemptId: seeded.claimToken,
    descriptorDigest: seeded.message.descriptorDigest,
    markerDigest: seeded.message.markerDigest,
    requestId,
    outcome,
    drained,
  };
}

/**
 * #365 production cohorts in one SSH environment, plus an eligible attempt in another environment.
 * Custody policy (`custodyDisposition`) is registered at checkout time; the attempt's own outcome and
 * result acceptance are independent of it and of the final job state.
 */
function population(f: Fixture) {
  const failed = f.seed("bulk-host");
  const environment = failed.environment;
  const next = (agentId: string | null = "agent-one", jobId?: string) =>
    f.seed("bulk-host", agentId, { environment, ...(jobId === undefined ? {} : { jobId }) });
  const record = (seeded: Seeded, message: ReviewWorktreeCustodyMessage) =>
    expect(f.custody.recordHeld(message, seeded.claimToken, "boot-one")).toBeTrue();

  // Failed and cancelled attempts without an accepted result: drained, policy normal_success.
  f.attempt(failed, "FAILED");
  record(failed, drainedSuccess(failed));
  const cancelled = next();
  f.attempt(cancelled, "CANCELLED");
  record(cancelled, drainedSuccess(cancelled));

  // Same job retried: attempt 1 failed and stays held; attempt 2 succeeded and was reclaimed automatically.
  const firstTry = next();
  f.attempt(firstTry, "FAILED", 1);
  record(firstTry, drainedSuccess(firstTry));
  const secondTry = next("agent-one", firstTry.jobId);
  f.attempt(secondTry, "COMPLETED", 2);
  f.accept(secondTry.claimToken);
  record(secondTry, drainedSuccess(secondTry, { resultDigest: RESULT }));
  const automatic = f.custody.queueAcceptedRelease(secondTry.claimToken)!;
  expect(
    f.custody.acknowledgeRelease(ackFor(secondTry, automatic.requestId, "reclaimed"), "boot-one", "agent-one"),
  ).toBeTrue();

  // Cancelled after result acceptance: automatic release authority, never operator bulk.
  const acceptedHeld = next();
  f.attempt(acceptedHeld, "CANCELLED");
  f.accept(acceptedHeld.claimToken);
  record(acceptedHeld, drainedSuccess(acceptedHeld, { resultDigest: RESULT }));
  const acceptedQueued = next();
  f.attempt(acceptedQueued, "CANCELLED");
  f.accept(acceptedQueued.claimToken);
  record(acceptedQueued, drainedSuccess(acceptedQueued, { resultDigest: RESULT }));
  const automaticRequest = f.custody.queueAcceptedRelease(acceptedQueued.claimToken)!;

  // Live attempts: a running attempt, and a terminal attempt whose reservation is not RELEASED yet.
  const running = next();
  f.attempt(running, "RUNNING");
  f.reservationState(running.claimToken, "RUNNING");
  record(running, { ...running.message, custodyDisposition: "normal_success" });
  const releasing = next();
  f.attempt(releasing, "CANCELLED");
  f.reservationState(releasing.claimToken, "CANCELLING");
  record(releasing, drainedSuccess(releasing));

  const notDrained = next();
  f.attempt(notDrained, "FAILED");
  record(notDrained, { ...notDrained.message, custodyDisposition: "normal_success" });
  const manual = next();
  f.attempt(manual, "FAILED");
  record(manual, { ...manual.message, drained: true });
  const operatorHold = next();
  f.attempt(operatorHold, "FAILED");
  record(operatorHold, drainedSuccess(operatorHold, { custodyDisposition: "operator_hold" }));
  const conflicted = next();
  f.attempt(conflicted, "FAILED");
  record(conflicted, drainedSuccess(conflicted));
  expect(
    f.custody.recordHeld(
      drainedSuccess(conflicted, { checkoutName: "other-checkout" }),
      conflicted.claimToken,
      "boot-one",
    ),
  ).toBeFalse();
  const missing = next();
  record(missing, drainedSuccess(missing));
  const unverified = next();
  f.attempt(unverified, "FAILED");
  record(unverified, drainedSuccess(unverified));
  f.database.sqlite
    .query("UPDATE remote_worktree_custody SET drain_receipt_json='{' WHERE attempt_id=?")
    .run(unverified.claimToken);
  const ownerless = next(null);
  f.attempt(ownerless, "FAILED");
  record(ownerless, drainedSuccess(ownerless));

  const requested = next();
  f.attempt(requested, "FAILED");
  record(requested, drainedSuccess(requested));
  const operatorRequest = f.custody.requestRelease(environment.id, custodyIdOf(f, requested))!;
  const refused = next();
  f.attempt(refused, "CANCELLED");
  record(refused, drainedSuccess(refused));
  const refusedRequest = f.custody.requestRelease(environment.id, custodyIdOf(f, refused))!;
  expect(
    f.custody.acknowledgeRelease(ackFor(refused, refusedRequest.requestId, "refused"), "boot-one", "agent-one"),
  ).toBeTrue();

  const foreign = f.seed("other-host");
  f.attempt(foreign, "FAILED");
  record(foreign, drainedSuccess(foreign));

  return {
    environment,
    next,
    record,
    automaticRequest,
    operatorRequest,
    rows: {
      failed,
      cancelled,
      firstTry,
      acceptedHeld,
      acceptedQueued,
      running,
      releasing,
      notDrained,
      manual,
      operatorHold,
      conflicted,
      missing,
      unverified,
      ownerless,
      requested,
      refused,
    },
    foreign,
  };
}

function custodyIdOf(f: Fixture, seeded: Seeded): string {
  return f.database.sqlite
    .query<{ custody_id: string }, [string]>("SELECT custody_id FROM remote_worktree_custody WHERE attempt_id=?")
    .get(seeded.claimToken)!.custody_id;
}

function custodyRows(f: Fixture) {
  return f.database.sqlite.query("SELECT * FROM remote_worktree_custody ORDER BY custody_id").all();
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

test("operator projection separates custody policy from attempt outcome, result acceptance and the missing release prerequisite", () => {
  const f = fixture();
  try {
    const p = population(f);
    const expected: Record<keyof typeof p.rows, Record<string, unknown>> = {
      failed: { attemptState: "FAILED", resultAccepted: false, holdReason: "result_not_accepted", bulkEligible: true },
      cancelled: {
        attemptState: "CANCELLED",
        resultAccepted: false,
        holdReason: "result_not_accepted",
        bulkEligible: true,
      },
      // Joined by attempt, not by the final job state: the job's later attempt succeeded.
      firstTry: {
        attemptState: "FAILED",
        resultAccepted: false,
        holdReason: "result_not_accepted",
        bulkEligible: true,
      },
      acceptedHeld: {
        attemptState: "CANCELLED",
        resultAccepted: true,
        holdReason: "result_accepted",
        bulkEligible: false,
      },
      acceptedQueued: {
        attemptState: "CANCELLED",
        resultAccepted: true,
        holdReason: "release_requested",
        bulkEligible: false,
        state: "RELEASE_REQUESTED",
      },
      running: { attemptState: "RUNNING", resultAccepted: false, holdReason: "attempt_live", bulkEligible: false },
      releasing: { attemptState: "CANCELLED", resultAccepted: false, holdReason: "attempt_live", bulkEligible: false },
      notDrained: {
        attemptState: "FAILED",
        resultAccepted: false,
        holdReason: "not_drained",
        bulkEligible: false,
        drained: false,
      },
      manual: {
        attemptState: "FAILED",
        resultAccepted: false,
        holdReason: "manual",
        bulkEligible: false,
        custodyDisposition: "manual",
      },
      operatorHold: {
        attemptState: "FAILED",
        resultAccepted: false,
        holdReason: "operator_hold",
        bulkEligible: false,
        custodyDisposition: "operator_hold",
      },
      conflicted: {
        attemptState: "FAILED",
        resultAccepted: false,
        holdReason: "disposition_conflict",
        bulkEligible: false,
        dispositionAmbiguous: true,
      },
      missing: { attemptState: null, resultAccepted: false, holdReason: "attempt_missing", bulkEligible: false },
      unverified: {
        attemptState: "FAILED",
        resultAccepted: false,
        holdReason: "drain_unverified",
        bulkEligible: false,
        drained: true,
      },
      ownerless: { attemptState: "FAILED", resultAccepted: false, holdReason: "owner_unverified", bulkEligible: false },
      requested: {
        attemptState: "FAILED",
        resultAccepted: false,
        holdReason: "release_requested",
        bulkEligible: false,
        state: "RELEASE_REQUESTED",
      },
      refused: {
        attemptState: "CANCELLED",
        resultAccepted: false,
        holdReason: "release_refused",
        bulkEligible: false,
        state: "HELD",
        releaseRequestId: null,
      },
    };
    const listed = f.custody.listHeldForOperator(p.environment.id);
    const byAttempt = new Map(listed.map((row) => [row.attemptId, row]));
    // The reclaimed successful retry is no longer listed.
    expect(listed).toHaveLength(Object.keys(expected).length);
    for (const [name, projection] of Object.entries(expected)) {
      const seeded = p.rows[name as keyof typeof p.rows];
      expect({ name, ...byAttempt.get(seeded.claimToken) }).toMatchObject({
        name,
        custodyDisposition: "normal_success",
        dispositionAmbiguous: false,
        ...projection,
      });
    }
    expect(f.custody.listHeldForOperator()).toHaveLength(listed.length + 1);
    expect(f.custody.listHeldForOperator(p.foreign.environment.id)).toMatchObject([
      { attemptId: p.foreign.claimToken, holdReason: "result_not_accepted", bulkEligible: true },
    ]);
    // Session recovery keeps the internal ledger view; operator projection is separate.
    expect(Object.keys(f.custody.listHeld(p.environment.id)[0]!)).not.toContain("holdReason");
    // Drain alone never authorizes automatic release of an unaccepted attempt.
    for (const name of ["failed", "cancelled", "firstTry"] as const)
      expect(f.custody.queueAcceptedRelease(p.rows[name].claimToken)).toBeNull();
  } finally {
    f.database.close();
  }
});

test("bulk preview is read-only and names exactly the drained unaccepted terminal attempts of one environment", () => {
  const f = fixture();
  try {
    const p = population(f);
    const eligible = [p.rows.failed, p.rows.cancelled, p.rows.firstTry].map((row) => custodyIdOf(f, row)).sort();
    const before = custodyRows(f);
    const preview = f.custody.previewBulkRelease(p.environment.id);
    expect(preview).toEqual({
      environmentId: p.environment.id,
      custodyIds: eligible,
      confirmation: expect.any(String),
    });
    expect(preview.confirmation).not.toBe("");
    for (const custodyId of eligible) expect(preview.confirmation).not.toContain(custodyId);
    expect(f.custody.previewBulkRelease(p.environment.id)).toEqual(preview);
    expect(custodyRows(f)).toEqual(before);
    const foreign = f.custody.previewBulkRelease(p.foreign.environment.id);
    expect(foreign.custodyIds).toEqual([custodyIdOf(f, p.foreign)]);
    expect(foreign.confirmation).not.toBe(preview.confirmation);
    expect(custodyRows(f)).toEqual(before);
  } finally {
    f.database.close();
  }
});

test("bulk confirmation enqueues operator releases for exactly the previewed set and never deletes or overrides", () => {
  const f = fixture();
  try {
    const p = population(f);
    const eligible = [p.rows.failed, p.rows.cancelled, p.rows.firstTry].map((row) => custodyIdOf(f, row)).sort();
    const preview = f.custody.previewBulkRelease(p.environment.id);
    const before = new Map(custodyRows(f).map((row) => [(row as { custody_id: string }).custody_id, row]));
    const confirmed = f.custody.confirmBulkRelease(p.environment.id, preview.confirmation)!;
    expect(confirmed).toEqual({
      environmentId: p.environment.id,
      outcome: "requested",
      releases: eligible.map((custodyId) => ({ custodyId, requestId: expect.any(String) })),
    });
    expect(new Set(confirmed.releases.map((release) => release.requestId)).size).toBe(eligible.length);
    for (const release of confirmed.releases)
      expect(
        f.database.sqlite
          .query(
            "SELECT state,release_request_id,release_origin,release_dispatched,release_result_json FROM remote_worktree_custody WHERE custody_id=?",
          )
          .get(release.custodyId),
      ).toEqual({
        state: "RELEASE_REQUESTED",
        release_request_id: release.requestId,
        release_origin: "operator",
        release_dispatched: 0,
        release_result_json: null,
      });
    // Every other row, including the automatic request and the foreign environment, is untouched.
    for (const row of custodyRows(f) as { custody_id: string }[])
      if (!eligible.includes(row.custody_id)) expect(before.get(row.custody_id)).toEqual(row);
    expect(
      f.database.sqlite
        .query("SELECT release_origin,release_request_id FROM remote_worktree_custody WHERE attempt_id=?")
        .get(p.rows.acceptedQueued.claimToken),
    ).toEqual({ release_origin: "automatic", release_request_id: p.automaticRequest.requestId });

    // Replaying the confirmation is stale: nothing is requested again and request IDs are unchanged.
    const afterConfirm = custodyRows(f);
    expect(f.custody.confirmBulkRelease(p.environment.id, preview.confirmation)).toBeNull();
    expect(custodyRows(f)).toEqual(afterConfirm);
    expect(f.custody.previewBulkRelease(p.environment.id).custodyIds).toEqual([]);

    // Deletion stays with the owning resident: the outbox delivers the requests and a fenced ACK reclaims.
    const delivered = f.custody.pendingReleases(p.environment.id, "boot-two", "agent-one");
    for (const release of confirmed.releases)
      expect(delivered.map((message) => message.requestId)).toContain(release.requestId);
    expect(f.custody.pendingReleases(p.environment.id, "boot-two", "agent-two")).toEqual([]);
    for (const message of delivered.filter((request) =>
      confirmed.releases.some((release) => release.requestId === request.requestId),
    ))
      expect(
        f.custody.acknowledgeRelease(
          { ...message, type: "worktree_release_ack", outcome: "reclaimed", drained: true },
          "boot-two",
          "agent-one",
        ),
      ).toBeTrue();
    const remaining = f.custody.listHeldForOperator(p.environment.id).map((row) => row.custodyId);
    for (const custodyId of eligible) expect(remaining).not.toContain(custodyId);
  } finally {
    f.database.close();
  }
});

test("a bulk confirmation is refused atomically when the eligible set or its evidence changed after preview", () => {
  for (const change of [
    "added",
    "single_release",
    "accepted",
    "conflict",
    "unresolved_reservation",
    "tampered",
    "foreign_environment",
  ] as const) {
    const f = fixture();
    try {
      const p = population(f);
      const preview = f.custody.previewBulkRelease(p.environment.id);
      let confirmation = preview.confirmation;
      let environmentId = p.environment.id;
      if (change === "added") {
        const late = p.next();
        f.attempt(late, "FAILED");
        p.record(late, drainedSuccess(late));
      } else if (change === "single_release")
        f.custody.requestRelease(p.environment.id, custodyIdOf(f, p.rows.cancelled));
      else if (change === "accepted") {
        f.accept(p.rows.failed.claimToken);
        p.record(p.rows.failed, drainedSuccess(p.rows.failed, { resultDigest: RESULT }));
      } else if (change === "conflict")
        expect(
          f.custody.recordHeld(
            drainedSuccess(p.rows.failed, { custodyDisposition: "operator_hold" }),
            p.rows.failed.claimToken,
            "boot-one",
          ),
        ).toBeFalse();
      else if (change === "unresolved_reservation") f.reservationState(p.rows.firstTry.claimToken, "UNRESOLVED");
      else if (change === "tampered")
        confirmation = `${confirmation.slice(0, -1)}${confirmation.endsWith("0") ? "1" : "0"}`;
      else environmentId = p.foreign.environment.id;
      const before = custodyRows(f);
      expect({ change, confirmed: f.custody.confirmBulkRelease(environmentId, confirmation) }).toEqual({
        change,
        confirmed: null,
      });
      expect(custodyRows(f)).toEqual(before);
      for (const seeded of [p.rows.failed, p.rows.firstTry, p.foreign])
        expect(
          f.database.sqlite
            .query("SELECT release_origin FROM remote_worktree_custody WHERE attempt_id=?")
            .get(seeded.claimToken),
        ).toEqual({ release_origin: null });
    } finally {
      f.database.close();
    }
  }
});

test("incomplete or contradictory acceptance and unverified attempts fail closed for operator bulk release", () => {
  const f = fixture();
  try {
    const control = f.seed("strict-host");
    const environment = control.environment;
    const next = () => f.seed("strict-host", "agent-one", { environment });
    const record = (seeded: Seeded) =>
      expect(f.custody.recordHeld(drainedSuccess(seeded), seeded.claimToken, "boot-one")).toBeTrue();
    f.attempt(control, "FAILED");
    record(control);
    // Accepted without seal or result digest: neither automatic nor operator authority.
    const partial = next();
    f.attempt(partial, "FAILED");
    record(partial);
    f.database.sqlite
      .query("UPDATE compute_environment_reservations SET accepted_at=? WHERE claim_token=?")
      .run(new Date().toISOString(), partial.claimToken);
    // A completed attempt without an accepted receipt contradicts itself.
    const completed = next();
    f.attempt(completed, "COMPLETED");
    record(completed);
    // A run named by the claim but bound to another job is not this attempt.
    const foreignRun = next();
    f.attempt({ ...foreignRun, jobId: control.jobId }, "FAILED", 2);
    record(foreignRun);

    const byAttempt = new Map(f.custody.listHeldForOperator(environment.id).map((row) => [row.attemptId, row]));
    expect(byAttempt.get(control.claimToken)).toMatchObject({ holdReason: "result_not_accepted", bulkEligible: true });
    expect(byAttempt.get(partial.claimToken)).toMatchObject({
      attemptState: "FAILED",
      resultAccepted: false,
      holdReason: "acceptance_unverified",
      bulkEligible: false,
    });
    expect(byAttempt.get(completed.claimToken)).toMatchObject({
      attemptState: "COMPLETED",
      resultAccepted: false,
      holdReason: "acceptance_unverified",
      bulkEligible: false,
    });
    expect(byAttempt.get(foreignRun.claimToken)).toMatchObject({
      attemptState: null,
      holdReason: "attempt_missing",
      bulkEligible: false,
    });
    expect(f.custody.queueAcceptedRelease(partial.claimToken)).toBeNull();
    const preview = f.custody.previewBulkRelease(environment.id);
    expect(preview.custodyIds).toEqual([custodyIdOf(f, control)]);
    expect(preview.confirmation).toMatch(/^[0-9a-f]{64}$/);
    // Malformed or unknown-environment confirmations never request anything.
    expect(f.custody.confirmBulkRelease(environment.id, "not-a-digest")).toBeNull();
    expect(f.custody.confirmBulkRelease("missing-environment", preview.confirmation)).toBeNull();
    // Evidence change that keeps the same eligible set still makes the confirmation stale.
    f.database.sqlite
      .query("UPDATE remote_worktree_custody SET updated_at=? WHERE attempt_id=?")
      .run("2000-01-01T00:00:00.000Z", control.claimToken);
    const before = custodyRows(f);
    expect(f.custody.confirmBulkRelease(environment.id, preview.confirmation)).toBeNull();
    expect(custodyRows(f)).toEqual(before);
  } finally {
    f.database.close();
  }
});

/** The only controller-authored rejection outcome; `recordNegativeComputeResult` stores it canonically. */
const REJECTED_ANALYSIS = {
  kind: "controller_rejected_analysis",
  reason: "Controller rejected remote analysis against immutable evidence",
} as const;

function markStarted(f: Fixture, seeded: Seeded) {
  f.database.sqlite
    .query("UPDATE compute_environment_reservations SET started_at=? WHERE claim_token=?")
    .run(new Date().toISOString(), seeded.claimToken);
}

/**
 * The durable negative receipt the controller keeps after `reject()`; immutable and retained after the claim
 * ends. Inserted directly because the fixture models the post-claim ledger, as it does for reservations.
 */
function recordRejection(
  f: Fixture,
  seeded: Seeded,
  overrides: Partial<{
    jobId: string;
    environmentId: string;
    agentId: string;
    agentIncarnation: string;
    descriptorDigest: string;
    resultDigest: string;
    outcome: { readonly kind: string; readonly reason: string };
  }> = {},
) {
  f.database.sqlite
    .query(`INSERT INTO compute_negative_result_receipts
    (claim_token,job_id,environment_id,agent_id,agent_incarnation,descriptor_digest,result_digest,outcome_json,received_at)
    VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(
      seeded.claimToken,
      overrides.jobId ?? seeded.jobId,
      overrides.environmentId ?? seeded.environment.id,
      overrides.agentId ?? "agent-one",
      overrides.agentIncarnation ?? "boot-one",
      overrides.descriptorDigest ?? seeded.message.descriptorDigest,
      overrides.resultDigest ?? RESULT,
      canonicalizeJson((overrides.outcome ?? REJECTED_ANALYSIS) as unknown as JsonValue),
      new Date().toISOString(),
    );
}

/** Let the wall clock advance so a replay that rewrites `updated_at` is observable. */
function advanceClock() {
  const start = Date.now();
  Bun.sleepSync(5);
  expect(Date.now()).toBeGreaterThan(start);
}

test("#057reg identical reconcile replay of held custody is a no-op and keeps the bulk confirmation valid", () => {
  const f = fixture();
  try {
    const p = population(f);
    const eligible = [p.rows.failed, p.rows.cancelled, p.rows.firstTry].map((row) => custodyIdOf(f, row)).sort();
    const preview = f.custody.previewBulkRelease(p.environment.id);
    expect(preview.custodyIds).toEqual(eligible);
    const before = custodyRows(f);
    const held = f.custody.listHeldForOperator(p.environment.id);
    // An ordinary reconcile resends every retained checkout exactly as registered (at most every 10s).
    const replays: [Seeded, ReviewWorktreeCustodyMessage][] = [
      [p.rows.failed, drainedSuccess(p.rows.failed)],
      [p.rows.cancelled, drainedSuccess(p.rows.cancelled)],
      [p.rows.firstTry, drainedSuccess(p.rows.firstTry)],
      [p.rows.acceptedHeld, drainedSuccess(p.rows.acceptedHeld, { resultDigest: RESULT })],
      [p.rows.acceptedQueued, drainedSuccess(p.rows.acceptedQueued, { resultDigest: RESULT })],
      [p.rows.running, { ...p.rows.running.message, custodyDisposition: "normal_success" }],
      [p.rows.notDrained, { ...p.rows.notDrained.message, custodyDisposition: "normal_success" }],
      [p.rows.manual, { ...p.rows.manual.message, drained: true }],
      [p.rows.operatorHold, drainedSuccess(p.rows.operatorHold, { custodyDisposition: "operator_hold" })],
      [p.rows.requested, drainedSuccess(p.rows.requested)],
      [p.rows.refused, drainedSuccess(p.rows.refused)],
    ];
    for (let round = 0; round < 2; round += 1) {
      advanceClock();
      for (const [seeded, message] of replays)
        expect(f.custody.recordHeld(message, seeded.claimToken, "boot-one")).toBeTrue();
    }
    // Same targets, receipts and states: nothing, including `updated_at`, is rewritten.
    expect(custodyRows(f)).toEqual(before);
    expect(f.custody.listHeldForOperator(p.environment.id)).toEqual(held);
    expect(f.custody.previewBulkRelease(p.environment.id)).toEqual(preview);
    const confirmed = f.custody.confirmBulkRelease(p.environment.id, preview.confirmation);
    expect(confirmed).toEqual({
      environmentId: p.environment.id,
      outcome: "requested",
      releases: eligible.map((custodyId) => ({ custodyId, requestId: expect.any(String) })),
    });
    for (const release of confirmed!.releases)
      expect(
        f.database.sqlite
          .query("SELECT state,release_request_id,release_origin FROM remote_worktree_custody WHERE custody_id=?")
          .get(release.custodyId),
      ).toEqual({ state: "RELEASE_REQUESTED", release_request_id: release.requestId, release_origin: "operator" });
    // The automatic request and the explicit operator request keep their IDs; replay granted nothing new.
    expect(
      f.database.sqlite
        .query("SELECT release_origin,release_request_id FROM remote_worktree_custody WHERE attempt_id=?")
        .get(p.rows.acceptedQueued.claimToken),
    ).toEqual({ release_origin: "automatic", release_request_id: p.automaticRequest.requestId });
    expect(
      f.database.sqlite
        .query("SELECT release_origin,release_request_id FROM remote_worktree_custody WHERE attempt_id=?")
        .get(p.rows.requested.claimToken),
    ).toEqual({ release_origin: "operator", release_request_id: p.operatorRequest.requestId });
    for (const name of ["failed", "cancelled", "firstTry", "notDrained", "manual", "operatorHold"] as const)
      expect(f.custody.queueAcceptedRelease(p.rows[name].claimToken)).toBeNull();
  } finally {
    f.database.close();
  }
});

test("#057reg a replay that changes custody evidence still makes the bulk confirmation stale", () => {
  for (const change of ["result_digest", "first_drain"] as const) {
    const f = fixture();
    try {
      const p = population(f);
      const preview = f.custody.previewBulkRelease(p.environment.id);
      advanceClock();
      // New evidence on an eligible row (an unaccepted result digest is no longer bulk authority), or the
      // first drain of an undrained row, which adds it to the eligible set.
      const [seeded, message] =
        change === "result_digest"
          ? ([p.rows.failed, drainedSuccess(p.rows.failed, { resultDigest: RESULT })] as const)
          : ([p.rows.notDrained, drainedSuccess(p.rows.notDrained)] as const);
      expect(f.custody.recordHeld(message, seeded.claimToken, "boot-one")).toBeTrue();
      const before = custodyRows(f);
      expect({ change, confirmed: f.custody.confirmBulkRelease(p.environment.id, preview.confirmation) }).toEqual({
        change,
        confirmed: null,
      });
      expect(custodyRows(f)).toEqual(before);
      expect(f.custody.previewBulkRelease(p.environment.id).confirmation).not.toBe(preview.confirmation);
    } finally {
      f.database.close();
    }
  }
});

test("#057reg an exact controller_rejected_analysis receipt is a not-accepted result, never automatic authority", () => {
  const f = fixture();
  try {
    const control = f.seed("rejected-host");
    const environment = control.environment;
    const foreign = f.seed("rejected-foreign-host");
    const next = () => f.seed("rejected-host", "agent-one", { environment });
    const record = (seeded: Seeded, extra: Partial<ReviewWorktreeCustodyMessage> = {}) =>
      expect(f.custody.recordHeld(drainedSuccess(seeded, extra), seeded.claimToken, "boot-one")).toBeTrue();
    f.attempt(control, "FAILED");
    record(control);
    // The agent kept the completed analysis digest in custody; the controller rejected that exact result.
    const rejected = (state: "FAILED" | "CANCELLED") => {
      const seeded = next();
      f.attempt(seeded, state);
      markStarted(f, seeded);
      record(seeded, { resultDigest: RESULT });
      return seeded;
    };
    const rejectedFailed = rejected("FAILED");
    recordRejection(f, rejectedFailed);
    const rejectedCancelled = rejected("CANCELLED");
    recordRejection(f, rejectedCancelled);

    // Unmatched, partial or contradictory evidence stays unverified.
    const stale = {
      noReceipt: rejected("FAILED"),
      resultDigest: rejected("FAILED"),
      descriptorDigest: rejected("FAILED"),
      agentIncarnation: rejected("FAILED"),
      agentId: rejected("FAILED"),
      environment: rejected("FAILED"),
      job: rejected("FAILED"),
      outcomeKind: rejected("FAILED"),
      acceptedAt: rejected("FAILED"),
      sealOnly: rejected("FAILED"),
      neverStarted: rejected("FAILED"),
      completedAttempt: (() => {
        const seeded = next();
        f.attempt(seeded, "COMPLETED");
        markStarted(f, seeded);
        record(seeded, { resultDigest: RESULT });
        return seeded;
      })(),
    };
    recordRejection(f, stale.resultDigest, { resultDigest: "0".repeat(64) });
    recordRejection(f, stale.descriptorDigest, { descriptorDigest: "9".repeat(64) });
    recordRejection(f, stale.agentIncarnation, { agentIncarnation: "boot-two" });
    recordRejection(f, stale.agentId, { agentId: "agent-two" });
    recordRejection(f, stale.environment, { environmentId: foreign.environment.id });
    recordRejection(f, stale.job, { jobId: control.jobId });
    recordRejection(f, stale.outcomeKind, {
      outcome: { kind: "analysis_process_failed", reason: "Remote analysis process failed" },
    });
    recordRejection(f, stale.acceptedAt);
    f.database.sqlite
      .query("UPDATE compute_environment_reservations SET accepted_at=? WHERE claim_token=?")
      .run(new Date().toISOString(), stale.acceptedAt.claimToken);
    recordRejection(f, stale.sealOnly);
    f.database.sqlite
      .query("UPDATE compute_environment_reservations SET seal_identity_digest=? WHERE claim_token=?")
      .run("f".repeat(64), stale.sealOnly.claimToken);
    recordRejection(f, stale.neverStarted);
    f.database.sqlite
      .query("UPDATE compute_environment_reservations SET started_at=NULL WHERE claim_token=?")
      .run(stale.neverStarted.claimToken);
    recordRejection(f, stale.completedAttempt);

    const byAttempt = new Map(f.custody.listHeldForOperator(environment.id).map((row) => [row.attemptId, row]));
    expect(byAttempt.get(control.claimToken)).toMatchObject({ holdReason: "result_not_accepted", bulkEligible: true });
    for (const [seeded, attemptState] of [
      [rejectedFailed, "FAILED"],
      [rejectedCancelled, "CANCELLED"],
    ] as const)
      expect(byAttempt.get(seeded.claimToken)).toMatchObject({
        attemptState,
        custodyDisposition: "normal_success",
        dispositionAmbiguous: false,
        drained: true,
        resultAccepted: false,
        holdReason: "result_not_accepted",
        bulkEligible: true,
      });
    for (const [name, seeded] of Object.entries(stale))
      expect({ name, ...byAttempt.get(seeded.claimToken) }).toMatchObject({
        name,
        attemptState: name === "completedAttempt" ? "COMPLETED" : "FAILED",
        resultAccepted: false,
        holdReason: "acceptance_unverified",
        bulkEligible: false,
      });

    // Rejection is not success: no automatic release for the rejected, stale or partial rows.
    for (const seeded of [rejectedFailed, rejectedCancelled, ...Object.values(stale)])
      expect(f.custody.queueAcceptedRelease(seeded.claimToken)).toBeNull();
    const eligible = [control, rejectedFailed, rejectedCancelled].map((row) => custodyIdOf(f, row)).sort();
    const preview = f.custody.previewBulkRelease(environment.id);
    expect(preview.custodyIds).toEqual(eligible);
    const before = new Map(custodyRows(f).map((row) => [(row as { custody_id: string }).custody_id, row]));
    const confirmed = f.custody.confirmBulkRelease(environment.id, preview.confirmation)!;
    expect(confirmed).toEqual({
      environmentId: environment.id,
      outcome: "requested",
      releases: eligible.map((custodyId) => ({ custodyId, requestId: expect.any(String) })),
    });
    for (const release of confirmed.releases)
      expect(
        f.database.sqlite
          .query("SELECT state,release_origin,release_dispatched FROM remote_worktree_custody WHERE custody_id=?")
          .get(release.custodyId),
      ).toEqual({ state: "RELEASE_REQUESTED", release_origin: "operator", release_dispatched: 0 });
    for (const row of custodyRows(f) as { custody_id: string }[])
      if (!eligible.includes(row.custody_id)) expect(before.get(row.custody_id)).toEqual(row);
    // Only the stable owner receives the operator requests; the host still verifies drain and marker.
    expect(f.custody.pendingReleases(environment.id, "boot-one", "agent-two")).toEqual([]);
    expect(
      f.custody
        .pendingReleases(environment.id, "boot-one", "agent-one")
        .map((message) => message.requestId)
        .sort(),
    ).toEqual(confirmed.releases.map((release) => release.requestId).sort());
  } finally {
    f.database.close();
  }
});

test("#057reg identical replay of an explicitly rejected drained checkout keeps its bulk confirmation", () => {
  const f = fixture();
  try {
    const rejected = f.seed("rejected-replay-host");
    f.attempt(rejected, "FAILED");
    markStarted(f, rejected);
    const message = drainedSuccess(rejected, { resultDigest: RESULT });
    expect(f.custody.recordHeld(message, rejected.claimToken, "boot-one")).toBeTrue();
    recordRejection(f, rejected);
    const preview = f.custody.previewBulkRelease(rejected.environment.id);
    expect(preview.custodyIds).toEqual([custodyIdOf(f, rejected)]);
    const before = custodyRows(f);
    advanceClock();
    expect(f.custody.recordHeld(message, rejected.claimToken, "boot-one")).toBeTrue();
    expect(custodyRows(f)).toEqual(before);
    expect(f.custody.confirmBulkRelease(rejected.environment.id, preview.confirmation)).toMatchObject({
      environmentId: rejected.environment.id,
      outcome: "requested",
      releases: [{ custodyId: custodyIdOf(f, rejected) }],
    });
    expect(f.custody.queueAcceptedRelease(rejected.claimToken)).toBeNull();
  } finally {
    f.database.close();
  }
});
