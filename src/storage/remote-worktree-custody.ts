import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { canonicalizeJson, type JsonValue } from "../contracts/canonical.js";
import {
  parseReviewAgentMessage,
  type ReviewWorktreeCustodyMessage,
  type ReviewWorktreeReleaseAck,
  type ReviewWorktreeReleaseMessage,
} from "../runtime/review-agent-protocol.js";
import {
  type ComputeEnvironmentConfiguration,
  type ComputeReservation,
  computeEnvironmentConfigurationIdentity,
} from "./compute-environments.js";
import type { ParangDatabase } from "./database.js";

export interface HeldRemoteWorktree {
  readonly custodyId: string;
  readonly environmentId: string;
  readonly configurationRevision: number;
  readonly configuration: ComputeReservation["configuration"];
  /** Host-local metadata only. Never resolve these paths on the controller. */
  readonly workspaceRoot: string;
  readonly checkoutName: string;
  readonly attemptId: string;
  readonly claimToken: string;
  readonly descriptorDigest: string;
  readonly markerDigest: string;
  readonly state: "HELD" | "RELEASE_REQUESTED" | "RECLAIMED";
  readonly drained: boolean;
  readonly custodyDisposition: "manual" | "normal_success" | "operator_hold";
  readonly dispositionAmbiguous: boolean;
  readonly releaseRequestId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}
export type RemoteCustodyHoldReason =
  | "release_requested"
  | "attempt_live"
  | "attempt_missing"
  | "publication_unresolved"
  | "disposition_conflict"
  | "operator_hold"
  | "manual"
  | "not_drained"
  | "drain_unverified"
  | "owner_unverified"
  | "release_refused"
  | "result_accepted"
  | "acceptance_unverified"
  | "result_not_accepted";

/** Custody policy stays in `custodyDisposition`; the attempt outcome and missing prerequisite are separate. */
export interface OperatorHeldRemoteWorktree extends HeldRemoteWorktree {
  /** `review_runs.state` of the attempt named by the claim, or null when no verified attempt row exists. */
  readonly attemptState: "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED" | null;
  readonly resultAccepted: boolean;
  readonly holdReason: RemoteCustodyHoldReason;
  readonly bulkEligible: boolean;
}

export interface RemoteBulkReleasePreview {
  readonly environmentId: string;
  readonly custodyIds: readonly string[];
  /** Opaque fixed-size digest of the environment and exact eligible cohort evidence. */
  readonly confirmation: string;
}

export interface RemoteBulkReleaseConfirmation {
  readonly environmentId: string;
  readonly outcome: "requested";
  readonly releases: readonly { readonly custodyId: string; readonly requestId: string }[];
}

interface Row {
  custody_id: string;
  environment_id: string;
  configuration_revision: number;
  configuration_json: string;
  workspace_root: string;
  checkout_name: string;
  attempt_id: string;
  claim_token: string;
  descriptor_digest: string;
  marker_digest: string;
  agent_incarnation: string | null;
  custody_disposition: HeldRemoteWorktree["custodyDisposition"];
  disposition_ambiguous: number;
  result_digest: string | null;
  release_origin: "operator" | "automatic" | null;
  release_dispatched: number;
  state: HeldRemoteWorktree["state"];
  drain_receipt_json: string | null;
  release_request_id: string | null;
  release_result_json: string | null;
  created_at: string;
  updated_at: string;
}
function json(value: unknown): string {
  return canonicalizeJson(value as JsonValue);
}
function project(row: Row): HeldRemoteWorktree {
  return {
    custodyId: row.custody_id,
    environmentId: row.environment_id,
    configurationRevision: row.configuration_revision,
    configuration: JSON.parse(row.configuration_json),
    workspaceRoot: row.workspace_root,
    checkoutName: row.checkout_name,
    attemptId: row.attempt_id,
    claimToken: row.claim_token,
    descriptorDigest: row.descriptor_digest,
    markerDigest: row.marker_digest,
    state: row.state,
    drained: row.drain_receipt_json !== null,
    custodyDisposition: row.custody_disposition,
    dispositionAmbiguous: row.disposition_ambiguous !== 0,
    releaseRequestId: row.release_request_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Release authority belongs to the immutable stable owner captured on the reservation of the custody claim.
 * A reconnecting owner may present a new incarnation, so the recorded original incarnation binds the two rows
 * instead of the live session. A reservation without a captured owner matches nothing.
 */
const RELEASE_OWNER_MATCH = `owner.claim_token=custody.claim_token
  AND owner.environment_id=custody.environment_id
  AND owner.descriptor_digest=custody.descriptor_digest
  AND (owner.agent_incarnation IS NULL OR owner.agent_incarnation=custody.agent_incarnation)`;
const RELEASE_OWNER_JOIN = `JOIN compute_environment_reservations owner ON ${RELEASE_OWNER_MATCH}`;

/** The exact accepted result receipt of the custody claim; the only automatic release authority. */
const ACCEPTED_RECEIPT_MATCH = `receipt.claim_token=custody.claim_token
  AND receipt.claim_token=custody.attempt_id AND receipt.environment_id=custody.environment_id
  AND receipt.descriptor_digest=custody.descriptor_digest
  AND receipt.agent_incarnation=custody.agent_incarnation
  AND receipt.configuration_revision=custody.configuration_revision
  AND receipt.configuration_json=custody.configuration_json
  AND receipt.result_digest=custody.result_digest
  AND receipt.started_at IS NOT NULL AND receipt.accepted_at IS NOT NULL
  AND receipt.seal_identity_digest IS NOT NULL`;

/**
 * The controller's immutable rejection of exactly the result digest the custody retained: same claim, job,
 * environment, stable owner, original incarnation, descriptor and result, for a started attempt that has no
 * acceptance evidence. It is never success acceptance or drain proof; it only explains an unaccepted result.
 */
const REJECTED_ANALYSIS_MATCH = `negative.claim_token=custody.claim_token
  AND negative.claim_token=custody.attempt_id AND negative.job_id=owner.job_id
  AND negative.environment_id=custody.environment_id AND negative.agent_id=owner.agent_id
  AND negative.agent_incarnation=custody.agent_incarnation
  AND negative.descriptor_digest=custody.descriptor_digest
  AND negative.result_digest=custody.result_digest
  AND json_extract(negative.outcome_json,'$.kind')='controller_rejected_analysis'
  AND json_extract(negative.outcome_json,'$.reason')='Controller rejected remote analysis against immutable evidence'
  AND owner.started_at IS NOT NULL AND owner.accepted_at IS NULL
  AND owner.result_digest IS NULL AND owner.seal_identity_digest IS NULL
  AND NOT EXISTS (SELECT 1 FROM compute_orphan_result_receipts orphan WHERE orphan.claim_token=custody.claim_token)`;

/** Publication work still owned by the attempt claim; the same live states that pin controller custody. */
const LIVE_PUBLICATION_STATES = `('PENDING','DEFERRED','RESERVED','POST_FENCED','AMBIGUOUS','RECONCILING')`;

/** Only the original owner's exact drained receipt for this custody row is drain evidence. */
function drainVerified(row: Row): boolean {
  if (row.drain_receipt_json === null) return false;
  let drain: ReturnType<typeof parseReviewAgentMessage>;
  try {
    drain = parseReviewAgentMessage(JSON.parse(row.drain_receipt_json));
  } catch {
    // Legacy or damaged records never become deletion authority.
    return false;
  }
  return (
    drain.type === "worktree_custody" &&
    drain.drained &&
    drain.attemptId === row.attempt_id &&
    drain.environmentId === row.environment_id &&
    drain.agentIncarnation === row.agent_incarnation &&
    drain.descriptorDigest === row.descriptor_digest &&
    drain.markerDigest === row.marker_digest &&
    drain.workspaceRoot === row.workspace_root &&
    drain.checkoutName === row.checkout_name &&
    drain.custodyDisposition === row.custody_disposition &&
    (drain.resultDigest ?? null) === row.result_digest
  );
}

/**
 * Operator view of one custody row. The attempt is the `review_runs` row named by the claim and bound to the
 * owner reservation's job and this environment, never the job's final state. The owner reservation is the
 * release owner match plus the immutable configuration copied at registration.
 */
const OPERATOR_SELECT = `SELECT custody.*,
  run.state AS attempt_state,
  owner.claim_token AS owner_claim,
  owner.state AS reservation_state,
  owner.agent_id AS owner_agent_id,
  (owner.agent_id IS NOT NULL AND owner.agent_id<>'' AND owner.agent_incarnation=custody.agent_incarnation
    AND owner.configuration_revision=custody.configuration_revision
    AND owner.configuration_json=custody.configuration_json
    AND custody.attempt_id=custody.claim_token) AS owner_verified,
  (owner.accepted_at IS NOT NULL OR owner.result_digest IS NOT NULL
    OR owner.seal_identity_digest IS NOT NULL) AS acceptance_evidence,
  EXISTS(SELECT 1 FROM compute_environment_reservations receipt WHERE ${ACCEPTED_RECEIPT_MATCH}) AS result_accepted,
  (owner.claim_token IS NOT NULL AND EXISTS(SELECT 1 FROM compute_negative_result_receipts negative
    WHERE ${REJECTED_ANALYSIS_MATCH})) AS rejected_analysis,
  EXISTS(SELECT 1 FROM action_reservations action WHERE action.owner_claim_token=custody.claim_token
    AND action.state IN ${LIVE_PUBLICATION_STATES}) AS publication_live
FROM remote_worktree_custody custody
LEFT JOIN compute_environment_reservations owner ON ${RELEASE_OWNER_MATCH}
LEFT JOIN review_runs run ON run.id=custody.attempt_id AND run.job_id=owner.job_id
  AND run.environment_id=custody.environment_id
WHERE custody.state<>'RECLAIMED'`;

interface OperatorRow extends Row {
  attempt_state: OperatorHeldRemoteWorktree["attemptState"];
  owner_claim: string | null;
  reservation_state: string | null;
  owner_agent_id: string | null;
  owner_verified: number | null;
  acceptance_evidence: number | null;
  result_accepted: number;
  rejected_analysis: number;
  publication_live: number;
}

/** First missing release prerequisite. Only `result_not_accepted` is operator bulk release eligible. */
function holdReason(row: OperatorRow): RemoteCustodyHoldReason {
  if (row.state === "RELEASE_REQUESTED" || row.release_request_id !== null) return "release_requested";
  if (row.attempt_state === "RUNNING" || (row.reservation_state !== null && row.reservation_state !== "RELEASED"))
    return "attempt_live";
  // No verified attempt also covers a missing owner reservation.
  if (row.attempt_state === null || row.owner_claim === null) return "attempt_missing";
  if (row.publication_live !== 0) return "publication_unresolved";
  if (row.disposition_ambiguous !== 0) return "disposition_conflict";
  if (row.custody_disposition === "operator_hold") return "operator_hold";
  if (row.custody_disposition !== "normal_success") return "manual";
  if (row.drain_receipt_json === null) return "not_drained";
  if (!drainVerified(row)) return "drain_unverified";
  if (row.owner_verified !== 1) return "owner_unverified";
  if (row.release_result_json !== null) return "release_refused";
  if (row.result_accepted !== 0) return "result_accepted";
  // Partial or contradictory acceptance is neither automatic nor operator bulk authority. A retained result
  // digest is explained only by the controller's exact rejection of that result.
  if (
    row.acceptance_evidence !== 0 ||
    row.attempt_state === "COMPLETED" ||
    (row.result_digest !== null && row.rejected_analysis !== 1)
  )
    return "acceptance_unverified";
  return "result_not_accepted";
}

function projectForOperator(row: OperatorRow): OperatorHeldRemoteWorktree {
  const reason = holdReason(row);
  return {
    ...project(row),
    attemptState: row.attempt_state,
    resultAccepted: row.result_accepted !== 0,
    holdReason: reason,
    bulkEligible: reason === "result_not_accepted",
  };
}

/** Exact evidence of one eligible row; any change after preview makes the confirmation stale. */
function cohortEvidence(row: OperatorRow): JsonValue {
  return {
    custodyId: row.custody_id,
    attemptId: row.attempt_id,
    claimToken: row.claim_token,
    descriptorDigest: row.descriptor_digest,
    markerDigest: row.marker_digest,
    agentIncarnation: row.agent_incarnation,
    ownerAgentId: row.owner_agent_id,
    configurationRevision: row.configuration_revision,
    configurationJson: row.configuration_json,
    workspaceRoot: row.workspace_root,
    checkoutName: row.checkout_name,
    custodyDisposition: row.custody_disposition,
    resultDigest: row.result_digest,
    rejectedAnalysis: row.rejected_analysis === 1,
    drainReceiptJson: row.drain_receipt_json,
    attemptState: row.attempt_state,
    reservationState: row.reservation_state,
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const CONFIRMATION = /^[0-9a-f]{64}$/;

export type RemoteCustodyRecordOutcome = "inserted" | "updated" | "unchanged" | "rejected";

/** Controller-side index and durable outbox. It never opens a host workspace path. */
export class RemoteWorktreeCustody {
  constructor(private readonly database: ParangDatabase) {}

  recordHeld(message: ReviewWorktreeCustodyMessage, claimToken: string, expectedIncarnation: string): boolean {
    return this.recordHeldOutcome(message, claimToken, expectedIncarnation) !== "rejected";
  }

  recordHeldOutcome(
    message: ReviewWorktreeCustodyMessage,
    claimToken: string,
    expectedIncarnation: string,
  ): RemoteCustodyRecordOutcome {
    parseReviewAgentMessage(message);
    if (message.agentIncarnation !== expectedIncarnation) return "rejected";
    return this.database.transaction(() => {
      const reservation = this.database.sqlite
        .query<
          {
            configuration_revision: number;
            configuration_json: string;
            descriptor_digest: string | null;
            agent_incarnation: string | null;
          },
          [string, string]
        >(
          "SELECT configuration_revision,configuration_json,descriptor_digest,agent_incarnation FROM compute_environment_reservations WHERE claim_token=? AND environment_id=?",
        )
        .get(claimToken, message.environmentId);
      // Attempts are named by the durable claim, never by a checkout path or a label.
      if (
        !reservation ||
        message.attemptId !== claimToken ||
        reservation.descriptor_digest !== message.descriptorDigest
      )
        return "rejected";
      const old = this.database.sqlite
        .query<Row, [string, string, string]>(
          "SELECT * FROM remote_worktree_custody WHERE environment_id=? AND attempt_id=? AND descriptor_digest=?",
        )
        .get(message.environmentId, message.attemptId, message.descriptorDigest);
      if (
        old &&
        (old.claim_token !== claimToken ||
          old.workspace_root !== message.workspaceRoot ||
          old.checkout_name !== message.checkoutName ||
          old.marker_digest !== message.markerDigest ||
          old.custody_disposition !== (message.custodyDisposition ?? "manual") ||
          (old.result_digest !== null &&
            message.resultDigest !== undefined &&
            old.result_digest !== message.resultDigest))
      ) {
        // Conflicting authenticated replay cannot promote old evidence into deletion authority.
        // A transmitted request cannot be recalled, but it must not be replayed automatically.
        this.database.sqlite
          .query(`UPDATE remote_worktree_custody SET disposition_ambiguous=1,
          state=CASE WHEN release_origin='automatic' AND release_dispatched=0 THEN 'HELD' ELSE state END,
          release_request_id=CASE WHEN release_origin='automatic' AND release_dispatched=0 THEN NULL ELSE release_request_id END,
          updated_at=? WHERE custody_id=?`)
          .run(new Date().toISOString(), old.custody_id);
        return "rejected";
      }
      const now = new Date().toISOString();
      if (old) {
        // Reconcile resends retained custody verbatim. Only new evidence is written, so an identical replay
        // keeps `updated_at` and every operator confirmation bound to it.
        let changed = false;
        if (message.resultDigest !== undefined) {
          const result = this.database.sqlite
            .query(
              "UPDATE remote_worktree_custody SET result_digest=?,updated_at=? WHERE custody_id=? AND result_digest IS NULL",
            )
            .run(message.resultDigest, now, old.custody_id);
          if (result.changes !== 0) changed = true;
        }
        // Preserve original-owner drain evidence across authenticated restart replay.
        if (
          message.drained &&
          (old.drain_receipt_json === null || message.agentIncarnation === old.agent_incarnation)
        ) {
          const drain = this.database.sqlite
            .query(
              "UPDATE remote_worktree_custody SET drain_receipt_json=?,updated_at=? WHERE custody_id=? AND state<>'RECLAIMED' AND drain_receipt_json IS NOT ?",
            )
            .run(json(message), now, old.custody_id, json(message));
          if (drain.changes !== 0) changed = true;
        }
        return changed ? "updated" : "unchanged";
      }
      this.database.sqlite
        .query(`INSERT INTO remote_worktree_custody
        (custody_id,environment_id,configuration_revision,configuration_json,workspace_root,checkout_name,attempt_id,claim_token,descriptor_digest,marker_digest,agent_incarnation,custody_disposition,result_digest,state,drain_receipt_json,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'HELD',?,?,?)`)
        .run(
          randomUUID(),
          message.environmentId,
          reservation.configuration_revision,
          reservation.configuration_json,
          message.workspaceRoot,
          message.checkoutName,
          message.attemptId,
          claimToken,
          message.descriptorDigest,
          message.markerDigest,
          reservation.agent_incarnation,
          message.custodyDisposition ?? "manual",
          message.resultDigest ?? null,
          message.drained ? json(message) : null,
          now,
          now,
        );
      return "inserted";
    });
  }

  listHeld(environmentId?: string): readonly HeldRemoteWorktree[] {
    return this.database.sqlite
      .query<Row, [string | null, string | null]>(
        "SELECT * FROM remote_worktree_custody WHERE state<>'RECLAIMED' AND (? IS NULL OR environment_id=?) ORDER BY environment_id,created_at,custody_id",
      )
      .all(environmentId ?? null, environmentId ?? null)
      .map(project);
  }

  /** Operator projection; session recovery keeps using `listHeld`. */
  listHeldForOperator(environmentId?: string): readonly OperatorHeldRemoteWorktree[] {
    return this.operatorRows(environmentId ?? null).map(projectForOperator);
  }

  /** Read-only: names the drained, unaccepted terminal attempts of one environment and binds them to a digest. */
  previewBulkRelease(environmentId: string): RemoteBulkReleasePreview {
    return this.database.transaction(() => {
      const { eligible, confirmation } = this.bulkCohort(environmentId);
      return { environmentId, custodyIds: eligible.map((row) => row.custody_id), confirmation };
    });
  }

  /**
   * All-or-nothing operator release of exactly the previewed cohort. Null when the confirmation is malformed,
   * foreign or stale. Requests go only through the owner outbox; nothing is deleted here.
   */
  confirmBulkRelease(environmentId: string, confirmation: string): RemoteBulkReleaseConfirmation | null {
    if (!CONFIRMATION.test(confirmation)) return null;
    return this.database.transaction(() => {
      const cohort = this.bulkCohort(environmentId);
      if (
        !cohort.environmentKnown ||
        cohort.eligible.length === 0 ||
        !timingSafeEqual(Buffer.from(cohort.confirmation, "hex"), Buffer.from(confirmation, "hex"))
      )
        return null;
      const now = new Date().toISOString();
      const releases = cohort.eligible.map((row) => {
        const requestId = randomUUID();
        const changed = this.database.sqlite
          .query(`UPDATE remote_worktree_custody SET state='RELEASE_REQUESTED',release_request_id=?,
          release_origin='operator',release_dispatched=0,release_result_json=NULL,updated_at=?
          WHERE custody_id=? AND environment_id=? AND state='HELD' AND release_request_id IS NULL
            AND release_result_json IS NULL AND updated_at=?`)
          .run(requestId, now, row.custody_id, environmentId, row.updated_at).changes;
        // The cohort was read in this transaction; any divergence aborts every request.
        if (changed !== 1) throw new Error("bulk release cohort changed during confirmation");
        return { custodyId: row.custody_id, requestId };
      });
      return { environmentId, outcome: "requested", releases };
    });
  }

  private operatorRows(environmentId: string | null): OperatorRow[] {
    return this.database.sqlite
      .query<OperatorRow, [string | null, string | null]>(
        `${OPERATOR_SELECT} AND (? IS NULL OR custody.environment_id=?)
        ORDER BY custody.environment_id,custody.created_at,custody.custody_id`,
      )
      .all(environmentId, environmentId);
  }

  private bulkCohort(environmentId: string): {
    eligible: OperatorRow[];
    confirmation: string;
    environmentKnown: boolean;
  } {
    const environment = this.database.sqlite
      .query<
        {
          id: string;
          kind: string;
          revision: number;
          connection_json: string | null;
          pinned_host_key_json: string | null;
          removed_at: string | null;
        },
        [string]
      >("SELECT id,kind,revision,connection_json,pinned_host_key_json,removed_at FROM compute_environments WHERE id=?")
      .get(environmentId);
    const eligible = this.operatorRows(environmentId)
      .filter((row) => holdReason(row) === "result_not_accepted")
      .sort((left, right) => (left.custody_id < right.custody_id ? -1 : left.custody_id > right.custody_id ? 1 : 0));
    const evidence: JsonValue = {
      version: 1,
      environmentId,
      environment: environment
        ? {
            kind: environment.kind,
            revision: environment.revision,
            connectionJson: environment.connection_json,
            pinnedHostKeyJson: environment.pinned_host_key_json,
            removedAt: environment.removed_at,
          }
        : null,
      cohort: eligible.map(cohortEvidence),
    };
    return {
      eligible,
      confirmation: createHash("sha256").update(json(evidence)).digest("hex"),
      environmentKnown: environment?.kind === "ssh",
    };
  }

  /** Conditional policy is not authority: only the exact accepted successful result and drain qualify. */
  queueAcceptedRelease(
    attemptId: string,
  ): { custodyId: string; environmentId: string; requestId: string; outcome: "requested" } | null {
    return this.database.transaction(() => {
      const row = this.database.sqlite
        .query<Row, [string]>(`SELECT custody.* FROM remote_worktree_custody custody
        JOIN compute_environment_reservations receipt ON ${ACCEPTED_RECEIPT_MATCH}
        WHERE custody.attempt_id=? AND custody.custody_disposition='normal_success'
          AND custody.disposition_ambiguous=0 AND custody.drain_receipt_json IS NOT NULL
          AND custody.state<>'RECLAIMED' AND custody.release_result_json IS NULL`)
        .get(attemptId);
      if (!row || !drainVerified(row)) return null;
      // Preserve explicit operator intent, including when it predates result acceptance.
      if (row.release_request_id !== null)
        return {
          custodyId: row.custody_id,
          environmentId: row.environment_id,
          requestId: row.release_request_id,
          outcome: "requested",
        };
      const requestId = randomUUID();
      this.database.sqlite
        .query(`UPDATE remote_worktree_custody SET state='RELEASE_REQUESTED',
        release_request_id=?,release_origin='automatic',release_dispatched=0,updated_at=? WHERE custody_id=?`)
        .run(requestId, new Date().toISOString(), row.custody_id);
      return { custodyId: row.custody_id, environmentId: row.environment_id, requestId, outcome: "requested" };
    });
  }

  /** Operator intent is not deletion authority. The owning host must verify drain and marker. */
  requestRelease(
    environmentId: string,
    custodyId: string,
  ): { custodyId: string; environmentId: string; requestId: string; outcome: "requested" } | null {
    return this.database.transaction(() => {
      const row = this.database.sqlite
        .query<Row, [string, string]>(
          "SELECT * FROM remote_worktree_custody WHERE environment_id=? AND custody_id=? AND state<>'RECLAIMED'",
        )
        .get(environmentId, custodyId);
      if (!row) return null;
      const requestId = row.release_request_id ?? randomUUID();
      this.database.sqlite
        .query(
          "UPDATE remote_worktree_custody SET state='RELEASE_REQUESTED',release_request_id=?,release_origin='operator',release_dispatched=CASE WHEN release_request_id IS NULL THEN 0 ELSE release_dispatched END,release_result_json=NULL,updated_at=? WHERE custody_id=?",
        )
        .run(requestId, new Date().toISOString(), custodyId);
      return { custodyId, environmentId, requestId, outcome: "requested" };
    });
  }

  /**
   * Replay the same request after disconnect; bind each transmission to the reconciled incarnation.
   * Only the reservation's stable owner receives it, and ownership is decided before dispatch is recorded.
   */
  pendingReleases(
    environmentId: string,
    agentIncarnation: string,
    agentId: string,
    configuration?: Pick<ComputeEnvironmentConfiguration, "connection" | "pinnedHostKey">,
  ): ReviewWorktreeReleaseMessage[] {
    if (!agentId) return [];
    return this.database.transaction(() => {
      const rows = this.database.sqlite
        .query<Row, [string, string]>(
          `SELECT custody.* FROM remote_worktree_custody custody
          ${RELEASE_OWNER_JOIN}
          WHERE custody.environment_id=? AND custody.state='RELEASE_REQUESTED'
            AND (custody.release_origin='operator' OR custody.disposition_ambiguous=0)
            AND owner.agent_id=?
          ORDER BY custody.created_at,custody.custody_id`,
        )
        .all(environmentId, agentId);
      const identity = configuration === undefined ? null : computeEnvironmentConfigurationIdentity(configuration);
      const selected =
        identity === null
          ? rows
          : rows.filter(
              (row) => computeEnvironmentConfigurationIdentity(JSON.parse(row.configuration_json)) === identity,
            );
      for (const row of selected)
        this.database.sqlite
          .query("UPDATE remote_worktree_custody SET release_dispatched=1 WHERE custody_id=? AND release_dispatched=0")
          .run(row.custody_id);
      return selected.map((row) => ({
        version: 1,
        type: "worktree_release",
        environmentId,
        agentIncarnation,
        attemptId: row.attempt_id,
        descriptorDigest: row.descriptor_digest,
        markerDigest: row.marker_digest,
        requestId: row.release_request_id!,
      }));
    });
  }

  acknowledgeRelease(message: ReviewWorktreeReleaseAck, expectedIncarnation: string, agentId: string): boolean {
    parseReviewAgentMessage(message);
    if (message.agentIncarnation !== expectedIncarnation || !agentId) return false;
    return this.database.transaction(() => {
      const row = this.database.sqlite
        .query<Row, [string, string, string, string, string, string]>(
          `SELECT custody.* FROM remote_worktree_custody custody
          ${RELEASE_OWNER_JOIN}
          WHERE custody.environment_id=? AND custody.attempt_id=? AND custody.descriptor_digest=?
            AND custody.marker_digest=? AND custody.release_request_id=? AND owner.agent_id=?`,
        )
        .get(
          message.environmentId,
          message.attemptId,
          message.descriptorDigest,
          message.markerDigest,
          message.requestId,
          agentId,
        );
      if (!row) return false;
      if (row.state === "RECLAIMED") {
        const prior =
          row.release_result_json === null ? null : (JSON.parse(row.release_result_json) as ReviewWorktreeReleaseAck);
        return prior?.outcome === message.outcome && message.drained;
      }
      if (row.state !== "RELEASE_REQUESTED") return false;
      const released = message.outcome !== "refused" && message.drained;
      this.database.sqlite
        .query(`UPDATE remote_worktree_custody SET state=?,release_result_json=?,
        release_request_id=CASE WHEN ? THEN release_request_id ELSE NULL END,updated_at=? WHERE custody_id=?`)
        .run(
          released ? "RECLAIMED" : "HELD",
          json(message),
          Number(released),
          new Date().toISOString(),
          row.custody_id,
        );
      return true;
    });
  }
}
