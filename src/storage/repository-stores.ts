import { randomUUID } from "node:crypto";
import { canonicalizeJson, type JsonValue } from "../contracts/canonical.js";
import { DEFAULT_LEASE_MS, leaseExpiry, now } from "./lease.js";
import { RepositoryWork } from "./repository-work.js";
import type { ActionReservation, AmbiguousActionReservation, OutboxMessage, StartupReconciliation } from "./repository-types.js";

export class Repositories extends RepositoryWork {
  reserveAction(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string, detail?: JsonValue, leaseMs = DEFAULT_LEASE_MS): ActionReservation | null {
    return this.database.transaction(() => {
      const timestamp = now();
      const claimToken = randomUUID();
      const result = this.database.sqlite.query("INSERT INTO action_reservations (id, repository_id, pull_request_number, head_sha, action_key, state, reserved_at, heartbeat_at, lease_expires_at, claim_token, detail_json) VALUES (?, ?, ?, ?, ?, 'RESERVED', ?, ?, ?, ?, ?) ON CONFLICT(repository_id, pull_request_number, head_sha, action_key) DO UPDATE SET state = 'RESERVED', reserved_at = excluded.reserved_at, heartbeat_at = excluded.heartbeat_at, lease_expires_at = excluded.lease_expires_at, claim_token = excluded.claim_token, completed_at = NULL, detail_json = excluded.detail_json WHERE action_reservations.state = 'RELEASED'")
        .run(randomUUID(), repositoryId, pullRequestNumber, headSha, actionKey, timestamp, timestamp, leaseExpiry(leaseMs), claimToken, detail === undefined ? null : canonicalizeJson(detail));
      return result.changes === 1 ? { claimToken } : null;
    });
  }

  actionReservationDetail(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string): JsonValue | undefined {
    const row = this.database.sqlite.query<{ detail_json: string | null }, [string, number, string, string]>(
      "SELECT detail_json FROM action_reservations WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ?",
    ).get(repositoryId, pullRequestNumber, headSha, actionKey);
    return row?.detail_json ? JSON.parse(row.detail_json) as JsonValue : undefined;
  }

  heartbeatActionReservation(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string, claimToken: string, leaseMs = DEFAULT_LEASE_MS): void {
    const timestamp = now();
    const result = this.database.sqlite.query("UPDATE action_reservations SET heartbeat_at = ?, lease_expires_at = ? WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ? AND claim_token = ? AND state = 'RESERVED' AND lease_expires_at > ?")
      .run(timestamp, leaseExpiry(leaseMs), repositoryId, pullRequestNumber, headSha, actionKey, claimToken, timestamp);
    if (result.changes !== 1) throw new Error(`Action reservation ${actionKey} cannot be heartbeated`);
  }

  completeActionReservation(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string, claimToken: string): void {
    const timestamp = now();
    const result = this.database.sqlite.query("UPDATE action_reservations SET state = 'COMPLETED', completed_at = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ? AND claim_token = ? AND state = 'RESERVED' AND lease_expires_at > ?")
      .run(timestamp, repositoryId, pullRequestNumber, headSha, actionKey, claimToken, timestamp);
    if (result.changes !== 1) throw new Error(`Action reservation ${actionKey} cannot be completed`);
  }

  /** Releases a reservation only when the caller has proven no external mutation occurred. */
  releaseActionReservation(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string, claimToken: string): void {
    const timestamp = now();
    const result = this.database.sqlite.query("UPDATE action_reservations SET state = 'RELEASED', heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ? AND claim_token = ? AND state = 'RESERVED' AND lease_expires_at > ?")
      .run(repositoryId, pullRequestNumber, headSha, actionKey, claimToken, timestamp);
    if (result.changes !== 1) throw new Error(`Action reservation ${actionKey} cannot be released`);
  }
  releaseAmbiguousActionReservation(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string): boolean {
    return this.database.sqlite.query("UPDATE action_reservations SET state = 'RELEASED', heartbeat_at = NULL, lease_expires_at = NULL WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ? AND state = 'AMBIGUOUS'")
      .run(repositoryId, pullRequestNumber, headSha, actionKey).changes === 1;
  }
  /** Records that ambiguous reconciliation proved this action made no external mutation. */
  confirmAmbiguousActionAbsent(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string): boolean {
    return this.database.sqlite.query("UPDATE action_reservations SET state = 'RELEASED', heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, detail_json = ? WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ? AND state = 'AMBIGUOUS'")
      .run(canonicalizeJson({ outcome: "CONFIRMED_ABSENT" }), repositoryId, pullRequestNumber, headSha, actionKey).changes === 1;
  }
  isActionConfirmedAbsent(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string): boolean {
    const detail = this.actionReservationDetail(repositoryId, pullRequestNumber, headSha, actionKey);
    return detail !== null && !Array.isArray(detail) && typeof detail === "object"
      && (detail as Readonly<Record<string, JsonValue>>).outcome === "CONFIRMED_ABSENT";
  }
  /** Re-arms a completed action after its external mutation has been safely reversed. */
  rearmActionReservation(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string): boolean {
    return this.database.transaction(() => {
      const released = this.database.sqlite.query("UPDATE action_reservations SET state = 'RELEASED', heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ? AND state = 'COMPLETED'")
        .run(repositoryId, pullRequestNumber, headSha, actionKey).changes === 1;
      if (released) return true;
      const row = this.database.sqlite.query<{ state: string }, [string, number, string, string]>(
        "SELECT state FROM action_reservations WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ?",
      ).get(repositoryId, pullRequestNumber, headSha, actionKey);
      return row?.state === "RELEASED";
    });
  }

  markActionAmbiguous(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string, claimToken: string): void {
    const timestamp = now();
    const result = this.database.sqlite.query("UPDATE action_reservations SET state = 'AMBIGUOUS', heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ? AND claim_token = ? AND state = 'RESERVED' AND lease_expires_at > ?")
      .run(repositoryId, pullRequestNumber, headSha, actionKey, claimToken, timestamp);
    if (result.changes !== 1) throw new Error(`Action reservation ${actionKey} cannot transition to AMBIGUOUS`);
  }
  /** Returns unresolved external mutations for read-only reconciliation; it never reclaims them. */
  listAmbiguousActionReservations(): readonly AmbiguousActionReservation[] {
    const rows = this.database.sqlite.query<{
      repository_id: string;
      pull_request_number: number;
      head_sha: string;
      action_key: string;
    }, []>("SELECT repository_id, pull_request_number, head_sha, action_key FROM action_reservations WHERE state = 'AMBIGUOUS' ORDER BY reserved_at, id").all();
    return rows.map((row) => ({
      repositoryId: row.repository_id,
      pullRequestNumber: row.pull_request_number,
      headSha: row.head_sha,
      actionKey: row.action_key,
    }));
  }


  enqueueOutbox(topic: string, payload: JsonValue, availableAt = now()): string {
    const id = randomUUID();
    this.database.sqlite.query("INSERT INTO outbox (id, topic, payload_json, state, available_at, created_at) VALUES (?, ?, ?, 'PENDING', ?, ?)")
      .run(id, topic, canonicalizeJson(payload), availableAt, now());
    return id;
  }
  claimNextOutboxMessage(leaseMs = DEFAULT_LEASE_MS): OutboxMessage | null {
    return this.database.transaction(() => {
      const message = this.database.sqlite.query<{ id: string; topic: string; payload_json: string; attempts: number }, [string]>(
        "SELECT id, topic, payload_json, attempts FROM outbox WHERE state = 'PENDING' AND available_at <= ? ORDER BY available_at, id LIMIT 1",
      ).get(now());
      if (!message) return null;
      const timestamp = now();
      const claimToken = randomUUID();
      const result = this.database.sqlite.query("UPDATE outbox SET state = 'DISPATCHING', attempts = attempts + 1, heartbeat_at = ?, lease_expires_at = ?, claim_token = ? WHERE id = ? AND state = 'PENDING'")
        .run(timestamp, leaseExpiry(leaseMs), claimToken, message.id);
      if (result.changes !== 1) return null;
      return { id: message.id, topic: message.topic, payloadJson: message.payload_json, attempts: message.attempts + 1, claimToken };
    });
  }
  heartbeatOutboxMessage(id: string, claimToken: string, leaseMs = DEFAULT_LEASE_MS): void {
    const timestamp = now();
    const result = this.database.sqlite.query("UPDATE outbox SET heartbeat_at = ?, lease_expires_at = ? WHERE id = ? AND state = 'DISPATCHING' AND claim_token = ? AND lease_expires_at > ?")
      .run(timestamp, leaseExpiry(leaseMs), id, claimToken, timestamp);
    if (result.changes !== 1) throw new Error(`Outbox message ${id} cannot be heartbeated`);
  }

  markOutboxSent(id: string, claimToken: string): void {
    const timestamp = now();
    const result = this.database.sqlite.query("UPDATE outbox SET state = 'SENT', sent_at = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'DISPATCHING' AND claim_token = ? AND lease_expires_at > ?")
      .run(timestamp, id, claimToken, timestamp);
    if (result.changes !== 1) throw new Error(`Outbox message ${id} cannot transition to SENT`);
  }
  hasOutboxTransportDelivery(outboxId: string, transportName: string): boolean {
    return this.database.sqlite.query<{ sent_at: string }, [string, string]>(
      "SELECT sent_at FROM outbox_deliveries WHERE outbox_id = ? AND transport_name = ?",
    ).get(outboxId, transportName) != null;
  }
  markOutboxTransportSent(outboxId: string, transportName: string): void {
    this.database.sqlite.query("INSERT INTO outbox_deliveries (outbox_id, transport_name, sent_at) VALUES (?, ?, ?) ON CONFLICT(outbox_id, transport_name) DO NOTHING")
      .run(outboxId, transportName, now());
  }
  failOutboxMessage(id: string, claimToken: string, error: string): void {
    const timestamp = now();
    const result = this.database.sqlite.query("UPDATE outbox SET state = 'FAILED', last_error = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'DISPATCHING' AND claim_token = ? AND lease_expires_at > ?")
      .run(error, id, claimToken, timestamp);
    if (result.changes !== 1) throw new Error(`Outbox message ${id} cannot transition to FAILED`);
  }

  retryOutboxMessage(id: string, claimToken: string, error: string, availableAt: string): void {
    const timestamp = now();
    const result = this.database.sqlite.query("UPDATE outbox SET state = 'PENDING', last_error = ?, available_at = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'DISPATCHING' AND claim_token = ? AND lease_expires_at > ?")
      .run(error, availableAt, id, claimToken, timestamp);
    if (result.changes !== 1) throw new Error(`Outbox message ${id} cannot be retried`);
  }

  appendAudit(repositoryId: string | null, eventType: string, subject: string, detail: JsonValue): void {
    this.database.sqlite.query("INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(randomUUID(), repositoryId, eventType, subject, canonicalizeJson(detail), now());
  }

  reconcileMergeAction(repositoryId: string, pullRequestNumber: number, headSha: string, state: string, outcome: string): void {
    this.database.transaction(() => {
      const transitioned = this.database.sqlite.query("UPDATE action_reservations SET state = 'COMPLETED', completed_at = ?, heartbeat_at = NULL, lease_expires_at = NULL WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = 'merge' AND state = 'AMBIGUOUS'")
        .run(now(), repositoryId, pullRequestNumber, headSha).changes;
      if (transitioned !== 1) return;
      const reconciliationKey = `merge:${repositoryId}:${pullRequestNumber}:${headSha}`;
      this.database.sqlite.query("INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at, reconciliation_key) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(reconciliation_key) DO NOTHING")
        .run(randomUUID(), repositoryId, "merge_reconciled", `${pullRequestNumber}:${headSha}`, canonicalizeJson({ state, outcome }), now(), reconciliationKey);
    });
  }
  /** Reclaims all in-flight work after a process restart, including legacy NULL leases. */
  reconcileStartup(at = now()): StartupReconciliation {
    return this.reconcileLeases(at, true);
  }
  /** Reclaims only expired or legacy claims while workers remain active. */
  reconcileExpiredLeases(at = now()): StartupReconciliation {
    return this.reconcileLeases(at, false);
  }
  private reconcileLeases(at: string, recoverAll: boolean): StartupReconciliation {
    return this.database.transaction(() => {
      const leaseCondition = recoverAll ? "1 = 1" : "lease_expires_at IS NULL OR lease_expires_at <= ?";
      const leaseParameters = recoverAll ? [] : [at];
      const jobError = "Worker lease expired during recovery";
      this.database.sqlite.query(`UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = ? WHERE state = 'RUNNING' AND job_id IN (SELECT id FROM review_jobs WHERE state = 'RUNNING' AND (${leaseCondition}))`)
        .run(at, jobError, ...leaseParameters);
      const recoveredReviewJobs = this.database.sqlite.query(`UPDATE review_jobs SET state = 'QUEUED', started_at = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, error = ? WHERE state = 'RUNNING' AND (${leaseCondition})`)
        .run(jobError, ...leaseParameters).changes;
      const outboxError = "Dispatcher lease expired during recovery";
      const recoveredOutboxMessages = this.database.sqlite.query(`UPDATE outbox SET state = 'PENDING', last_error = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE state = 'DISPATCHING' AND (${leaseCondition})`)
        .run(outboxError, ...leaseParameters).changes;
      const reservationCondition = recoverAll ? "state = 'RESERVED'" : `state = 'RESERVED' AND (${leaseCondition})`;
      const ambiguousActions = this.database.sqlite.query(`UPDATE action_reservations SET state = 'AMBIGUOUS', heartbeat_at = NULL, lease_expires_at = NULL WHERE ${reservationCondition}`)
        .run(...leaseParameters).changes;
      return { recoveredReviewJobs, recoveredOutboxMessages, ambiguousActions };
    });
  }

}
