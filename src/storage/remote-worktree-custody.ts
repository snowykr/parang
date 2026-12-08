import { randomUUID } from "node:crypto";
import { canonicalizeJson, type JsonValue } from "../contracts/canonical.js";
import {
  parseReviewAgentMessage,
  type ReviewWorktreeCustodyMessage,
  type ReviewWorktreeReleaseAck,
  type ReviewWorktreeReleaseMessage,
} from "../runtime/review-agent-protocol.js";
import type { ComputeReservation } from "./compute-environments.js";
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
const RELEASE_OWNER_JOIN = `JOIN compute_environment_reservations owner
  ON owner.claim_token=custody.claim_token
  AND owner.environment_id=custody.environment_id
  AND owner.descriptor_digest=custody.descriptor_digest
  AND (owner.agent_incarnation IS NULL OR owner.agent_incarnation=custody.agent_incarnation)`;

/** Controller-side index and durable outbox. It never opens a host workspace path. */
export class RemoteWorktreeCustody {
  constructor(private readonly database: ParangDatabase) {}

  recordHeld(message: ReviewWorktreeCustodyMessage, claimToken: string, expectedIncarnation: string): boolean {
    parseReviewAgentMessage(message);
    if (message.agentIncarnation !== expectedIncarnation) return false;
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
        return false;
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
        return false;
      }
      const now = new Date().toISOString();
      if (old) {
        if (message.resultDigest !== undefined)
          this.database.sqlite
            .query(
              "UPDATE remote_worktree_custody SET result_digest=COALESCE(result_digest,?),updated_at=? WHERE custody_id=?",
            )
            .run(message.resultDigest, now, old.custody_id);
        // Preserve original-owner drain evidence across authenticated restart replay.
        if (message.drained && (old.drain_receipt_json === null || message.agentIncarnation === old.agent_incarnation))
          this.database.sqlite
            .query(
              "UPDATE remote_worktree_custody SET drain_receipt_json=?,updated_at=? WHERE custody_id=? AND state<>'RECLAIMED'",
            )
            .run(json(message), now, old.custody_id);
        return true;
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
      return true;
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

  /** Conditional policy is not authority: only the exact accepted successful result and drain qualify. */
  queueAcceptedRelease(
    attemptId: string,
  ): { custodyId: string; environmentId: string; requestId: string; outcome: "requested" } | null {
    return this.database.transaction(() => {
      const row = this.database.sqlite
        .query<Row, [string]>(`SELECT custody.* FROM remote_worktree_custody custody
        JOIN compute_environment_reservations receipt ON receipt.claim_token=custody.claim_token
          AND receipt.claim_token=custody.attempt_id AND receipt.environment_id=custody.environment_id
          AND receipt.descriptor_digest=custody.descriptor_digest
          AND receipt.agent_incarnation=custody.agent_incarnation
          AND receipt.configuration_revision=custody.configuration_revision
          AND receipt.configuration_json=custody.configuration_json
          AND receipt.result_digest=custody.result_digest
        WHERE custody.attempt_id=? AND custody.custody_disposition='normal_success'
          AND custody.disposition_ambiguous=0 AND custody.drain_receipt_json IS NOT NULL
          AND custody.state<>'RECLAIMED' AND custody.release_result_json IS NULL
          AND receipt.started_at IS NOT NULL AND receipt.accepted_at IS NOT NULL
          AND receipt.seal_identity_digest IS NOT NULL`)
        .get(attemptId);
      if (!row) return null;
      let drain: ReturnType<typeof parseReviewAgentMessage>;
      try {
        drain = parseReviewAgentMessage(JSON.parse(row.drain_receipt_json!));
      } catch {
        // Legacy or damaged records never become deletion authority.
        return null;
      }
      if (
        drain.type !== "worktree_custody" ||
        !drain.drained ||
        drain.attemptId !== row.attempt_id ||
        drain.environmentId !== row.environment_id ||
        drain.agentIncarnation !== row.agent_incarnation ||
        drain.descriptorDigest !== row.descriptor_digest ||
        drain.markerDigest !== row.marker_digest ||
        drain.workspaceRoot !== row.workspace_root ||
        drain.checkoutName !== row.checkout_name ||
        drain.custodyDisposition !== row.custody_disposition ||
        drain.resultDigest !== row.result_digest
      )
        return null;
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
  pendingReleases(environmentId: string, agentIncarnation: string, agentId: string): ReviewWorktreeReleaseMessage[] {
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
      for (const row of rows)
        this.database.sqlite
          .query("UPDATE remote_worktree_custody SET release_dispatched=1 WHERE custody_id=?")
          .run(row.custody_id);
      return rows.map((row) => ({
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
