import { randomUUID } from "node:crypto";
import { canonicalizeJson } from "../contracts/canonical.js";
import type { ParangDatabase } from "./database.js";
import { DEFAULT_LEASE_MS, leaseExpiry, now } from "./lease.js";
import { DeliverySecurityError, type Provider, type RepositoryInput } from "./repository-types.js";
const bool = (value: boolean | undefined): number => value === false ? 0 : 1;
const ciChecks = (value: readonly string[] | undefined): string => canonicalizeJson([...(value ?? [])]);
function parseCiChecks(value: string): readonly string[] {
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed) || parsed.some((check) => typeof check !== "string" || check.length === 0 || check.trim() !== check) || new Set(parsed).size !== parsed.length) throw new Error("Durable repository required CI checks are invalid");
  return parsed;
}
export class RepositoryIdentityConflictError extends Error {
  constructor(provider: Provider, externalId: string, existingId: string, requestedId: string) {
    super(`Repository ${provider}:${externalId} is already bound to local id ${existingId}, not ${requestedId}`);
    this.name = "RepositoryIdentityConflictError";
  }
}
export class RepositoryLifecycle {
  constructor(protected readonly database: ParangDatabase) {}

  upsertRepository(input: RepositoryInput): void {
    this.database.transaction(() => {
      this.assertRepositoryIdentity(input);
      const timestamp = now();
      this.database.sqlite.query(`INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled, require_passed_ci, required_ci_checks, comment_on_self_review, review_config_id, github_host, webhook_url, webhook_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider, external_id) DO UPDATE SET owner = excluded.owner, name = excluded.name,
        default_branch = excluded.default_branch, enabled = excluded.enabled, require_passed_ci = excluded.require_passed_ci, required_ci_checks = excluded.required_ci_checks,
        comment_on_self_review = excluded.comment_on_self_review,
        review_config_id = excluded.review_config_id, github_host = excluded.github_host, webhook_url = excluded.webhook_url, webhook_id = excluded.webhook_id,
        updated_at = excluded.updated_at`)
        .run(input.id, input.provider, input.externalId, input.owner, input.name, input.defaultBranch, bool(input.enabled), bool(input.requirePassedCi), ciChecks(input.requiredCiChecks),
          bool(input.commentOnSelfReview), input.reviewConfigId ?? null, input.githubHost ?? null, input.webhookUrl ?? null, input.webhookId ?? null, timestamp, timestamp);
    });
  }
  /** Seeds TOML policy without overriding lifecycle changes already durable in SQLite. */
  seedRepository(input: RepositoryInput): void {
    this.database.transaction(() => {
      this.assertRepositoryIdentity(input);
      const timestamp = now();
      this.database.sqlite.query(`INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled, require_passed_ci, required_ci_checks, comment_on_self_review, review_config_id, github_host, webhook_url, webhook_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider, external_id) DO NOTHING`)
        .run(input.id, input.provider, input.externalId, input.owner, input.name, input.defaultBranch, bool(input.enabled), bool(input.requirePassedCi), ciChecks(input.requiredCiChecks),
          bool(input.commentOnSelfReview), input.reviewConfigId ?? null, input.githubHost ?? null, input.webhookUrl ?? null, input.webhookId ?? null, timestamp, timestamp);
    });
  }
  /** Replaces policy identity and rotates stale queued review work without changing repository lifecycle state. */
  reconcileRepositoryPolicy(id: string, reviewConfigId: string, commentOnSelfReview = true): boolean {
    return this.database.transaction(() => {
      const current = this.database.sqlite.query<{ review_config_id: string | null; updated_at: string; enabled: number; comment_on_self_review: number }, [string]>(
        "SELECT review_config_id, updated_at, enabled, comment_on_self_review FROM repositories WHERE id = ?",
      ).get(id);
      if (current === null) return false;
      if (current.review_config_id === reviewConfigId && current.comment_on_self_review === bool(commentOnSelfReview)) return false;
      const timestamp = now();
      const staleQueued = this.database.sqlite.query<{
        id: string;
        pull_request_number: number;
        head_sha: string;
        base_sha: string;
        review_config_id: string;
        ci_snapshot_id: string;
      }, [string, string]>(`SELECT jobs.id, jobs.pull_request_number, jobs.head_sha, jobs.base_sha, jobs.review_config_id, jobs.ci_snapshot_id
        FROM review_jobs AS jobs
        JOIN ci_snapshots AS authorization ON authorization.id = jobs.ci_snapshot_id
        WHERE jobs.repository_id = ? AND jobs.state = 'QUEUED' AND jobs.review_config_id != ?
          AND authorization.status = 'PASSED'
          AND NOT EXISTS (
            SELECT 1 FROM ci_snapshots AS newer
            WHERE newer.repository_id = authorization.repository_id
              AND newer.pull_request_number = authorization.pull_request_number
              AND newer.rowid > authorization.rowid
          )`).all(id, reviewConfigId);
      this.database.sqlite.query(`UPDATE review_jobs
        SET state = 'CANCELLED', finished_at = ?, error = 'review_config_changed', completion_code = 'review_config_changed',
          heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL
        WHERE repository_id = ? AND state = 'QUEUED' AND review_config_id != ?`)
        .run(timestamp, id, reviewConfigId);
      for (const stale of staleQueued) {
        if (current.enabled !== 1) continue;
        if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(stale.base_sha)) continue;
        const replacement = this.database.sqlite.query<{ id: string }, [string, number, string, string, string]>(
          "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND review_config_id = ?",
        ).get(id, stale.pull_request_number, stale.head_sha, stale.base_sha, reviewConfigId);
        if (replacement !== null && replacement !== undefined) continue;
        this.database.sqlite.query("INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, ci_snapshot_id, state, requested_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'QUEUED', ?)")
          .run(randomUUID(), id, stale.pull_request_number, stale.head_sha, stale.base_sha, reviewConfigId, stale.ci_snapshot_id, timestamp);
      }
      return this.database.sqlite.query(
        "UPDATE repositories SET review_config_id = ?, comment_on_self_review = ?, updated_at = ? WHERE id = ? AND review_config_id IS ? AND comment_on_self_review = ? AND updated_at = ?",
      ).run(reviewConfigId, bool(commentOnSelfReview), timestamp, id, current.review_config_id, current.comment_on_self_review, current.updated_at).changes === 1;
    });
  }
  /** Updates only the durable CI admission policy for an existing repository. */
  setRequirePassedCi(id: string, requirePassedCi: boolean): "updated" | "not_found" {
    if (typeof requirePassedCi !== "boolean") throw new TypeError("requirePassedCi must be a boolean");
    return this.database.transaction(() => {
      const result = this.database.sqlite.query(
        "UPDATE repositories SET require_passed_ci = ?, updated_at = ? WHERE id = ?",
      ).run(bool(requirePassedCi), now(), id);
      return result.changes === 1 ? "updated" : "not_found";
    });
  }
  private assertRepositoryIdentity(input: RepositoryInput): void {
    const existing = this.database.sqlite.query<{ id: string }, [Provider, string]>(
      "SELECT id FROM repositories WHERE provider = ? AND external_id = ?",
    ).get(input.provider, input.externalId);
    if (existing && existing.id !== input.id) {
      throw new RepositoryIdentityConflictError(input.provider, input.externalId, existing.id, input.id);
    }
  }
  listRepositories(): readonly RepositoryInput[] {
    const rows = this.database.sqlite.query<{
      id: string; provider: Provider; external_id: string; owner: string; name: string; default_branch: string; enabled: number; require_passed_ci: number; required_ci_checks: string; comment_on_self_review: number;
      review_config_id: string | null; github_host: string | null; webhook_url: string | null; webhook_id: number | null;
    }, []>("SELECT id, provider, external_id, owner, name, default_branch, enabled, require_passed_ci, required_ci_checks, comment_on_self_review, review_config_id, github_host, webhook_url, webhook_id FROM repositories ORDER BY id").all();
    return rows.map((row) => ({
      id: row.id, provider: row.provider, externalId: row.external_id, owner: row.owner, name: row.name,
      defaultBranch: row.default_branch, enabled: row.enabled === 1, requirePassedCi: row.require_passed_ci === 1, requiredCiChecks: parseCiChecks(row.required_ci_checks), commentOnSelfReview: row.comment_on_self_review === 1,
      ...(row.review_config_id === null ? {} : { reviewConfigId: row.review_config_id }),
      ...(row.github_host === null ? {} : { githubHost: row.github_host }),
      ...(row.webhook_url === null ? {} : { webhookUrl: row.webhook_url }),
      ...(row.webhook_id === null ? {} : { webhookId: row.webhook_id }),
    }));
  }
  listEnabledRepositories(): readonly RepositoryInput[] {
    return this.listRepositories().filter((repository) => repository.enabled);
  }
  getEnabledRepository(id: string): RepositoryInput | undefined {
    return this.listEnabledRepositories().find((repository) => repository.id === id);
  }
  getEnabledRepositoryByExternalId(provider: Provider, externalId: string): RepositoryInput | undefined {
    return this.listEnabledRepositories().find((repository) => repository.provider === provider && repository.externalId === externalId);
  }

  repositoryStatus(id?: string): readonly { readonly id: string; readonly enabled: boolean; readonly pendingCi: number; readonly queuedReviews: number }[] {
    const rows = this.database.sqlite.query<{
      id: string; enabled: number; pending_ci: number; queued_reviews: number;
    }, [string | null, string | null]>(`SELECT repositories.id, repositories.enabled,
      (SELECT COUNT(*) FROM ci_snapshots AS pending WHERE pending.repository_id = repositories.id AND pending.running = 1 AND NOT EXISTS (SELECT 1 FROM ci_snapshots AS newer WHERE newer.repository_id = pending.repository_id AND newer.pull_request_number = pending.pull_request_number AND newer.rowid > pending.rowid)) AS pending_ci,
      (SELECT COUNT(*) FROM review_jobs WHERE repository_id = repositories.id AND state IN ('QUEUED', 'RUNNING')) AS queued_reviews
      FROM repositories WHERE (? IS NULL OR repositories.id = ?) ORDER BY repositories.id`).all(id ?? null, id ?? null);
    return rows.map((row) => ({ id: row.id, enabled: row.enabled === 1, pendingCi: row.pending_ci, queuedReviews: row.queued_reviews }));
  }

  removeRepository(id: string): boolean {
    return this.database.transaction(() => {
      const timestamp = now();
      const disabled = this.database.sqlite.query("UPDATE repositories SET enabled = 0, updated_at = ? WHERE id = ? AND enabled = 1").run(timestamp, id);
      if (disabled.changes !== 1) return false;
      this.database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = 'operator_stopped', completion_code = 'operator_stopped' WHERE repository_id = ? AND state = 'QUEUED'")
        .run(timestamp, id);
      return true;
    });
  }

  /** Records a delivery body and rejects identifier reuse with another body. */
  recordWebhookDelivery(provider: Provider, deliveryId: string, payloadHash: string): boolean {
    return this.database.transaction(() => {
      const existing = this.database.sqlite.query<{ payload_hash: string }, [string]>("SELECT payload_hash FROM webhook_deliveries WHERE delivery_id = ?").get(deliveryId);
      if (existing) {
        if (existing.payload_hash !== payloadHash) throw new DeliverySecurityError(deliveryId);
        return false;
      }
      this.database.sqlite.query("INSERT INTO webhook_deliveries (delivery_id, provider, payload_hash, received_at, state) VALUES (?, ?, ?, ?, 'RECORDED')")
        .run(deliveryId, provider, payloadHash, now());
      return true;
    });
  }
  /** Claims an unprocessed, matching delivery. An expired claim is recoverable after a crash. */
  claimWebhookDelivery(provider: Provider, deliveryId: string, payloadHash: string, leaseMs = DEFAULT_LEASE_MS): string | null {
    return this.database.transaction(() => {
      const timestamp = now();
      const claimToken = randomUUID();
      const existing = this.database.sqlite.query<{ payload_hash: string; state: string; claim_expires_at: string | null }, [string]>(
        "SELECT payload_hash, state, claim_expires_at FROM webhook_deliveries WHERE delivery_id = ?",
      ).get(deliveryId);
      if (!existing) {
        this.database.sqlite.query("INSERT INTO webhook_deliveries (delivery_id, provider, payload_hash, received_at, state) VALUES (?, ?, ?, ?, 'RECORDED')")
          .run(deliveryId, provider, payloadHash, timestamp);
      } else {
        if (existing.payload_hash !== payloadHash) throw new DeliverySecurityError(deliveryId);
        if (existing.state === "PROCESSED" || (existing.state === "CLAIMED" && existing.claim_expires_at !== null && existing.claim_expires_at > timestamp)) return null;
      }
      const result = this.database.sqlite.query("UPDATE webhook_deliveries SET state = 'CLAIMED', claimed_at = ?, claim_expires_at = ?, claim_token = ? WHERE delivery_id = ? AND state != 'PROCESSED'")
        .run(timestamp, leaseExpiry(leaseMs), claimToken, deliveryId);
      return result.changes === 1 ? claimToken : null;
    });
  }
  releaseWebhookDeliveryClaim(deliveryId: string, claimToken: string): void {
    const result = this.database.sqlite.query("UPDATE webhook_deliveries SET state = 'RECORDED', claimed_at = NULL, claim_expires_at = NULL, claim_token = NULL WHERE delivery_id = ? AND state = 'CLAIMED' AND claim_token = ?")
      .run(deliveryId, claimToken);
    if (result.changes !== 1) throw new Error(`Webhook delivery ${deliveryId} claim is no longer current`);
  }
  heartbeatWebhookDeliveryClaim(deliveryId: string, claimToken: string, leaseMs = DEFAULT_LEASE_MS): void {
    const result = this.database.sqlite.query("UPDATE webhook_deliveries SET claim_expires_at = ? WHERE delivery_id = ? AND state = 'CLAIMED' AND claim_token = ?")
      .run(leaseExpiry(leaseMs), deliveryId, claimToken);
    if (result.changes !== 1) throw new Error(`Webhook delivery ${deliveryId} cannot be heartbeated`);
  }
  markWebhookProcessed(deliveryId: string, claimToken: string): void {
    const result = this.database.sqlite.query("UPDATE webhook_deliveries SET state = 'PROCESSED', processed_at = ?, claim_expires_at = NULL, claim_token = NULL WHERE delivery_id = ? AND state = 'CLAIMED' AND claim_token = ?")
      .run(now(), deliveryId, claimToken);
    if (result.changes !== 1) throw new Error(`Webhook delivery ${deliveryId} cannot transition to PROCESSED`);
  }
}
