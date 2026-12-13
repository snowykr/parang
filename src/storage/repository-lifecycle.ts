import { createHash, randomUUID } from "node:crypto";
import { canonicalizeJson } from "../contracts/canonical.js";
import type { ParangDatabase } from "./database.js";
import { DEFAULT_LEASE_MS, leaseExpiry, now } from "./lease.js";
import {
  DeliverySecurityError,
  type Provider,
  type RepositoryInput,
  type RepositoryManagementUpdate,
} from "./repository-types.js";
import type { DiscoveryFailureKind, DiscoveryHealthComponent } from "./repository-work.js";

const bool = (value: boolean | undefined): number => (value === false ? 0 : 1);
const webhookBool = (value: boolean | undefined): number => (value === true ? 1 : 0);
const webhookRepositoryScope = "json_array(provider, external_id, owner, name, github_host)";
const webhookMutationUnresolved =
  "EXISTS (SELECT 1 FROM webhook_mutation_attempts WHERE repository_id = repositories.id)";
interface PendingWebhookPredecessor {
  readonly token: string;
  readonly scope: string;
  readonly hookId: number;
  readonly owner: string;
  readonly name: string;
}

const ciChecks = (value: readonly string[] | undefined): string => canonicalizeJson([...(value ?? [])]);
function parseCiChecks(value: string): readonly string[] {
  const parsed: unknown = JSON.parse(value);
  if (
    !Array.isArray(parsed) ||
    parsed.some((check) => typeof check !== "string" || check.length === 0 || check.trim() !== check) ||
    new Set(parsed).size !== parsed.length
  )
    throw new Error("Durable repository required CI checks are invalid");
  return parsed;
}
export class RepositoryIdentityConflictError extends Error {
  constructor(provider: Provider, externalId: string, existingId: string, requestedId: string) {
    super(`Repository ${provider}:${externalId} is already bound to local id ${existingId}, not ${requestedId}`);
    this.name = "RepositoryIdentityConflictError";
  }
}
export interface RepositoryOptions {
  /** Enqueue a `review.failed` notification when a review fails; on only where a notification target is configured. */
  readonly notifyReviewFailures?: boolean;
}

export class RepositoryLifecycle {
  constructor(
    protected readonly database: ParangDatabase,
    protected readonly options: RepositoryOptions = {},
  ) {}

  /**
   * Revokes one live review job and every controller object linked to its
   * claim. Callers use this inside their surrounding transaction so a
   * superseded head cannot briefly coexist with a replacement.
   */
  protected cancelLiveReviewJob(jobId: string, reason: string, completionCode = reason): boolean {
    const current = this.database.sqlite
      .query<{ repository_id: string; state: "QUEUED" | "RUNNING"; evidence_epoch: string | null }, [string]>(
        "SELECT repository_id, state, evidence_epoch FROM review_jobs WHERE id = ? AND state IN ('QUEUED', 'RUNNING')",
      )
      .get(jobId);
    if (!current) return false;
    const fenced = this.database.sqlite
      .query<{ id: string }, [string, string | null]>(`SELECT id FROM action_reservations
      WHERE owner_job_id = ? AND owner_job_epoch IS ?
        AND state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')
      LIMIT 1`)
      .get(jobId, current.evidence_epoch);
    if (fenced !== null) return false;
    const bounded =
      reason
        .replace(/[\u0000-\u001F\u007F]/g, " ")
        .trim()
        .slice(0, 2_000) || "superseded_live_job";
    const timestamp = now();
    this.database.sqlite
      .query(
        "UPDATE review_runs SET state = 'CANCELLED', finished_at = ?, error = ?, outcome_kind = 'claim_cancelled', outcome_code = ?, phase = 'admission' WHERE job_id = ? AND state = 'RUNNING'",
      )
      .run(timestamp, bounded, completionCode, jobId);
    const updated = this.database.sqlite
      .query<{ id: string }, [string, string, string, string]>(
        "UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = ?, completion_code = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state IN ('QUEUED', 'RUNNING') RETURNING id",
      )
      .get(timestamp, bounded, completionCode, jobId);
    return updated !== null;
  }

  /** Revokes every live job for a PR, optionally retaining one job identity. */
  protected cancelLiveReviewJobs(
    repositoryId: string,
    pullRequestNumber: number,
    reason: string,
    exceptJobId?: string,
    requestAuthority?: "assignment" | "manual",
  ): number {
    const rows = this.database.sqlite
      .query<{ id: string }, [string, number, string | null, string | null, string | null, string | null]>(
        "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND state IN ('QUEUED', 'RUNNING') AND (? IS NULL OR id != ?) AND (? IS NULL OR request_authority = ?)",
      )
      .all(
        repositoryId,
        pullRequestNumber,
        exceptJobId ?? null,
        exceptJobId ?? null,
        requestAuthority ?? null,
        requestAuthority ?? null,
      );
    let cancelled = 0;
    for (const row of rows) if (this.cancelLiveReviewJob(row.id, reason)) cancelled += 1;
    return cancelled;
  }

  /** Revokes live jobs for one exact head without touching a newer rollover. */
  protected cancelLiveReviewJobsForHead(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    reason: string,
  ): number {
    const rows = this.database.sqlite
      .query<{ id: string }, [string, number, string]>(
        "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?) AND state IN ('QUEUED', 'RUNNING')",
      )
      .all(repositoryId, pullRequestNumber, headSha);
    let cancelled = 0;
    for (const row of rows) if (this.cancelLiveReviewJob(row.id, reason)) cancelled += 1;
    return cancelled;
  }

  /**
   * Revokes live automatic jobs superseded by positive evidence that the PR
   * moved to `headSha`. A manual review needs no request, so a request for
   * another head does not own its lifecycle.
   */
  protected cancelLiveReviewJobsForOtherHeads(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
  ): number {
    const rows = this.database.sqlite
      .query<{ id: string }, [string, number, string]>(
        "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) <> lower(?) AND state IN ('QUEUED', 'RUNNING') AND (request_authority IS NULL OR request_authority <> 'manual')",
      )
      .all(repositoryId, pullRequestNumber, headSha);
    let cancelled = 0;
    for (const row of rows) if (this.cancelLiveReviewJob(row.id, "head_changed")) cancelled += 1;
    return cancelled;
  }

  /**
   * Releases only pre-publication state superseded by an authenticated
   * description edit.  AMBIGUOUS/RECONCILING rows that may already have
   * crossed the POST boundary remain available for read-only reconciliation.
   * Callers invoke this inside their surrounding transaction.
   */
  protected releaseDescriptionChangedPublicationState(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
  ): void {
    this.releaseUnfencedPublicationState(
      repositoryId,
      pullRequestNumber,
      headSha,
      "description_changed",
      `(owner_job_id IS NULL OR EXISTS (
           SELECT jobs.id FROM review_jobs AS jobs
           WHERE jobs.id = action_reservations.owner_job_id
             AND jobs.evidence_epoch IS action_reservations.owner_job_epoch
             AND jobs.repository_id = ? AND jobs.pull_request_number = ?
             AND lower(jobs.head_sha) = lower(?)
             AND (jobs.request_authority IS NULL OR jobs.request_authority IN ('assignment','auto_self'))
         ))`,
      [repositoryId, pullRequestNumber, headSha],
    );
  }

  /**
   * Releases the review publication state of one head that no POST fence has
   * sealed - PENDING, DEFERRED and RESERVED actions without a target, of the
   * owners `owners` (a condition on `action_reservations`) selects - and the
   * intents of the released actions, recording `code`. POST_FENCED and later
   * rows stay as they are. Callers invoke this inside their surrounding
   * transaction.
   */
  protected releaseUnfencedPublicationState(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    code: string,
    owners: string,
    ownerParameters: readonly (string | number | null)[],
  ): void {
    const timestamp = now();
    const detail = canonicalizeJson({ phase: "admission", code });
    this.database.sqlite
      .query(
        `UPDATE action_reservations
       SET state = 'RELEASED', heartbeat_at = NULL, lease_expires_at = NULL,
           claim_token = NULL, released_at = ?, updated_at = ?, detail_json = ?
       WHERE repository_id = ? AND pull_request_number = ?
         AND lower(head_sha) = lower(?) AND publication_target IS NULL
         AND state IN ('PENDING', 'DEFERRED', 'RESERVED')
         AND EXISTS (
           SELECT 1 FROM review_publication_intents AS intents
           WHERE intents.id = action_reservations.publication_intent_id
             AND intents.identity_digest = action_reservations.identity_digest
             AND intents.channel = 'review'
         )
         AND ${owners}`,
      )
      .run(timestamp, timestamp, detail, repositoryId, pullRequestNumber, headSha, ...ownerParameters);
    this.database.sqlite
      .query(
        `UPDATE review_publication_intents
       SET state = 'RELEASED', detail_json = ?, last_error = ?,
           retry_not_before = NULL, released_at = ?, updated_at = ?
       WHERE repository_id = ? AND pull_request_number = ?
         AND lower(head_sha) = lower(?) AND state IN ('PENDING', 'DEFERRED', 'ACTIVE')
         AND EXISTS (
           SELECT 1 FROM action_reservations AS actions
           WHERE actions.publication_intent_id = review_publication_intents.id
             AND actions.identity_digest = review_publication_intents.identity_digest
             AND actions.state = 'RELEASED' AND actions.released_at = ?
         )`,
      )
      .run(detail, code, timestamp, timestamp, repositoryId, pullRequestNumber, headSha, timestamp);
  }

  protected auditLiveConstraintOutcome(
    repositoryId: string,
    pullRequestNumber: number,
    outcome: string,
    jobId?: string,
    conflictingJobId?: string,
  ): void {
    const timestamp = now();
    const detail = canonicalizeJson({
      outcome,
      ...(jobId === undefined ? {} : { jobId }),
      ...(conflictingJobId === undefined ? {} : { conflictingJobId }),
    });
    const subject = `${repositoryId}:${pullRequestNumber}`;
    const key = `review.live_constraint:${subject}:${outcome}:${jobId ?? "none"}:${conflictingJobId ?? "none"}`;
    this.database.sqlite
      .query(
        "INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at, reconciliation_key) VALUES (?, ?, 'review.live_constraint', ?, ?, ?, ?) ON CONFLICT DO NOTHING",
      )
      .run(randomUUID(), repositoryId, subject, detail, timestamp, key);
  }

  upsertRepository(input: RepositoryInput): void {
    this.database.transaction(() => {
      this.assertRepositoryIdentity(input);
      const policyDigest = input.policyDigest ?? null;
      const timestamp = now();
      this.database.sqlite
        .query(`INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled, use_webhook, ci_source, require_passed_ci, required_ci_checks, auto_self_review, pr_notices, review_config_id, policy_digest, github_host, webhook_url, webhook_id, webhook_state, webhook_last_error, webhook_attempts, webhook_next_attempt_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider, external_id) DO UPDATE SET owner = excluded.owner, name = excluded.name,
        default_branch = excluded.default_branch, enabled = excluded.enabled, use_webhook = excluded.use_webhook, ci_source = excluded.ci_source, require_passed_ci = excluded.require_passed_ci, required_ci_checks = excluded.required_ci_checks,
        auto_self_review = CASE WHEN ? IS NULL THEN repositories.auto_self_review ELSE excluded.auto_self_review END,
        pr_notices = CASE WHEN ? IS NULL THEN repositories.pr_notices ELSE excluded.pr_notices END,
        review_config_id = excluded.review_config_id, policy_digest = excluded.policy_digest, github_host = repositories.github_host, webhook_url = COALESCE(excluded.webhook_url, webhook_url), webhook_id = COALESCE(excluded.webhook_id, webhook_id),
        updated_at = excluded.updated_at`)
        .run(
          input.id,
          input.provider,
          input.externalId,
          input.owner,
          input.name,
          input.defaultBranch,
          bool(input.enabled),
          webhookBool(input.useWebhook),
          input.ciSource ?? "rest_check_runs",
          bool(input.requirePassedCi),
          ciChecks(input.requiredCiChecks),
          bool(input.autoSelfReview),
          bool(input.prNotices),
          input.reviewConfigId ?? null,
          policyDigest,
          input.githubHost ?? null,
          input.webhookUrl ?? null,
          input.webhookId ?? null,
          input.webhookState ??
            (input.useWebhook === true ? "enabling" : input.webhookId === undefined ? "disabled" : "cleanup_pending"),
          input.webhookLastError ?? null,
          input.webhookAttempts ?? 0,
          input.webhookNextAttemptAt ?? null,
          timestamp,
          timestamp,
          input.autoSelfReview === undefined ? null : bool(input.autoSelfReview),
          input.prNotices === undefined ? null : bool(input.prNotices),
        );
    });
  }
  /** Creates an operator-requested repository only when its identity is unused. */
  createRepository(input: RepositoryInput): boolean {
    return this.database.transaction(() => {
      const conflict = this.listRepositories().some(
        (repository) =>
          repository.id === input.id ||
          (repository.provider === input.provider &&
            repository.externalId.toLowerCase() === input.externalId.toLowerCase()),
      );
      if (conflict) return false;
      const timestamp = now();
      // A row inserted by another process since the check above is left as it is.
      return (
        this.database.sqlite
          .query(`INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled, use_webhook, ci_source, require_passed_ci, required_ci_checks, auto_self_review, pr_notices, review_config_id, policy_digest, github_host, webhook_url, webhook_id, webhook_state, webhook_last_error, webhook_attempts, webhook_next_attempt_at, created_at, updated_at, listed)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider, external_id) DO NOTHING`)
          .run(
            input.id,
            input.provider,
            input.externalId,
            input.owner,
            input.name,
            input.defaultBranch,
            bool(input.enabled),
            webhookBool(input.useWebhook),
            input.ciSource ?? "rest_check_runs",
            bool(input.requirePassedCi),
            ciChecks(input.requiredCiChecks),
            bool(input.autoSelfReview),
            bool(input.prNotices),
            input.reviewConfigId ?? null,
            input.policyDigest ?? null,
            input.githubHost ?? null,
            input.webhookUrl ?? null,
            input.webhookId ?? null,
            input.webhookState ??
              (input.useWebhook === true ? "enabling" : input.webhookId === undefined ? "disabled" : "cleanup_pending"),
            input.webhookLastError ?? null,
            input.webhookAttempts ?? 0,
            input.webhookNextAttemptAt ?? null,
            timestamp,
            timestamp,
            input.listed === false ? 0 : 1,
          ).changes === 1
      );
    });
  }
  /**
   * Applies policy fields, intent, job revocation, and identity rotation
   * atomically. False when the repository does not exist; otherwise whether a
   * review live under the previous identity is queued again under the new one.
   */
  applyRepositoryPolicy(
    id: string,
    prepare: (current: RepositoryInput) => {
      input: RepositoryInput;
      nextReviewConfigId: string;
      webhookIntent: boolean | undefined;
    },
  ): false | { readonly reviewsRequeued: boolean } {
    return this.database.transaction(() => {
      const current = this.listRepositories().find((repository) => repository.id === id);
      if (current === undefined) return false;
      const { input, nextReviewConfigId, webhookIntent } = prepare(current);
      if (input.id !== id) throw new Error("Repository policy update changed repository identity");
      const nextWebhookIntent = webhookIntent ?? current.useWebhook === true;
      const { reviewConfigId: _reviewConfigId, ...fields } = input;
      this.upsertRepository({
        ...current,
        ...fields,
        // Retain the old identity so reconciliation below can select stale work.
        useWebhook: nextWebhookIntent,
      });
      if (webhookIntent !== undefined) {
        const intent = this.setUseWebhookIntent(input.id, nextWebhookIntent);
        if (intent === "not_found") throw new Error("Repository disappeared during policy update");
      }
      const previouslyLive = this.database.sqlite
        .query<{ pull_request_number: number }, [string, string]>(
          "SELECT pull_request_number FROM review_jobs WHERE repository_id = ? AND state IN ('QUEUED', 'RUNNING') AND review_config_id IS NOT ?",
        )
        .all(input.id, nextReviewConfigId)
        .map((job) => job.pull_request_number);
      this.reconcileRepositoryPolicy(input.id, nextReviewConfigId, input.policyDigest);
      if (
        this.listRepositories().find((repository) => repository.id === input.id)?.reviewConfigId !== nextReviewConfigId
      )
        throw new Error("Repository policy generation was not reconciled");
      const requeued = this.database.sqlite
        .query<{ id: string }, [string, string, string]>(
          "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number IN (SELECT value FROM json_each(?)) AND state IN ('QUEUED', 'RUNNING') AND review_config_id = ? LIMIT 1",
        )
        .get(input.id, JSON.stringify(previouslyLive), nextReviewConfigId);
      return { reviewsRequeued: requeued !== null };
    });
  }
  /** Revokes obsolete work without replaying its sealed admission authority. */
  reconcileRepositoryPolicy(
    id: string,
    reviewConfigId: string | null,
    policyDigest?: string,
    githubHost?: string,
  ): boolean {
    return this.database.transaction(() => {
      const current = this.database.sqlite
        .query<
          {
            review_config_id: string | null;
            policy_digest: string | null;
            updated_at: string;
            github_host: string | null;
          },
          [string]
        >("SELECT review_config_id, policy_digest, updated_at, github_host FROM repositories WHERE id = ?")
        .get(id);
      if (current === null) return false;
      if (githubHost !== undefined && current.github_host !== null && current.github_host !== githubHost)
        throw new Error(`Repository ${id} is bound to GitHub host ${current.github_host}, not ${githubHost}`);
      const reviewIdentityChanged = current.review_config_id !== reviewConfigId;
      const policyDigestChanged = policyDigest !== undefined && current.policy_digest !== policyDigest;
      const hostBindingChanged = current.github_host === null && githubHost !== undefined;
      if (!reviewIdentityChanged && !policyDigestChanged && !hostBindingChanged) return false;
      const timestamp = now();
      const staleLive =
        reviewIdentityChanged || hostBindingChanged
          ? this.database.sqlite
              .query<{ id: string }, [string, number, string | null]>(
                "SELECT id FROM review_jobs WHERE repository_id = ? AND state IN ('QUEUED', 'RUNNING') AND (? = 1 OR review_config_id IS NOT ?)",
              )
              .all(id, hostBindingChanged ? 1 : 0, reviewConfigId)
          : [];
      const updated = this.database.sqlite
        .query<{ id: string }, (string | null)[]>(
          "UPDATE repositories SET review_config_id = ?, policy_digest = COALESCE(?, policy_digest), github_host = COALESCE(github_host, ?), updated_at = ? WHERE id = ? AND review_config_id IS ? AND updated_at = ? AND policy_digest IS ? AND github_host IS ? RETURNING id",
        )
        .get(
          reviewConfigId,
          policyDigest ?? null,
          githubHost ?? null,
          timestamp,
          id,
          current.review_config_id,
          current.updated_at,
          current.policy_digest,
          current.github_host,
        );
      if (updated === null) return false;
      // Replacements are admitted against the new policy inside this same
      // transaction; the captured old identity still selects obsolete work.
      for (const stale of staleLive)
        this.supersedeLiveReviewJob(stale.id, reviewConfigId, policyDigest ?? current.policy_digest ?? undefined);
      return true;
    });
  }
  /**
   * Ends one live review that a review identity change left behind, given the
   * new identity. Here it is cancelled; RepositoryWork queues it again under
   * the new identity when admission accepts it.
   */
  protected supersedeLiveReviewJob(jobId: string, _reviewConfigId: string | null, _policyDigest?: string): void {
    this.cancelLiveReviewJob(jobId, "review_config_changed", "review_config_changed");
  }
  /** Persists webhook intent before any external GitHub side effect. */
  setUseWebhookIntent(id: string, useWebhook: boolean): "updated" | "not_found" {
    if (typeof useWebhook !== "boolean") throw new TypeError("useWebhook must be a boolean");
    return this.database.transaction(() => {
      const row = this.database.sqlite
        .query<{ webhook_id: number | null }, [string]>("SELECT webhook_id FROM repositories WHERE id = ?")
        .get(id);
      if (!row) return "not_found";
      const state = useWebhook
        ? "enabling"
        : this.hasUnresolvedWebhookMutation(id)
          ? "cleanup_pending"
          : row.webhook_id === null
            ? "disabled"
            : "disabling";
      const result = this.database.sqlite
        .query(
          "UPDATE repositories SET use_webhook = ?, webhook_state = ?, webhook_last_error = NULL, webhook_attempts = 0, webhook_next_attempt_at = NULL, updated_at = ? WHERE id = ?",
        )
        .run(bool(useWebhook), state, now(), id);
      if (result.changes === 1)
        this.appendWebhookAudit(id, useWebhook ? "webhook.enable_requested" : "webhook.disable_requested", {
          useWebhook,
        });
      return result.changes === 1 ? "updated" : "not_found";
    });
  }
  /** The explicit intent receipt distinguishes ON→OFF→ON even within one timestamp. */
  webhookIntentVersion(id: string): string | undefined {
    return this.database.sqlite
      .query<{ intent: string }, [string]>(
        `SELECT json_array(${webhookRepositoryScope}, enabled, use_webhook,
          (SELECT id FROM audit_log WHERE repository_id = repositories.id
            AND event_type IN ('webhook.enable_requested', 'webhook.disable_requested') ORDER BY rowid DESC LIMIT 1)
          ) AS intent FROM repositories WHERE id = ?`,
      )
      .get(id)?.intent;
  }
  hasUnresolvedWebhookMutation(id: string): boolean {
    return (
      this.database.sqlite.query("SELECT 1 FROM webhook_mutation_attempts WHERE repository_id = ?").get(id) !== null
    );
  }
  /** An unresolved mutation does not grant cleanup authority beyond its still-tracked predecessor. */
  readPendingWebhookPredecessor(
    id: string,
    intentVersion: string,
    githubHost: string,
  ): PendingWebhookPredecessor | undefined {
    return this.database.transaction(() => {
      if (this.webhookIntentVersion(id) !== intentVersion) return undefined;
      return (
        this.database.sqlite
          .query<PendingWebhookPredecessor, [string, string]>(`SELECT a.token, a.repository_scope AS scope,
            a.previous_hook_id AS hookId, r.owner, r.name
            FROM repositories r JOIN webhook_mutation_attempts a ON a.repository_id = r.id
            WHERE r.id = ? AND r.provider = 'github' AND r.github_host = ? AND r.use_webhook = 0
              AND a.repository_scope = ${webhookRepositoryScope}
              AND a.previous_hook_id BETWEEN 1 AND ${Number.MAX_SAFE_INTEGER}
              AND a.previous_hook_id IS r.webhook_id AND a.previous_hook_url IS r.webhook_url`)
          .get(id, githubHost) ?? undefined
      );
    });
  }
  /** Record exact predecessor absence without erasing the unresolved replacement's ability to retain its own receipt. */
  retirePendingWebhookPredecessor(id: string, predecessor: PendingWebhookPredecessor): boolean {
    return this.database.transaction(() => {
      const cleared = this.database.sqlite
        .query(`UPDATE repositories SET webhook_id = NULL, webhook_url = NULL, updated_at = ?,
          webhook_state = CASE WHEN use_webhook = 0 THEN 'cleanup_pending' ELSE webhook_state END
          WHERE id = ? AND webhook_id = ? AND EXISTS (SELECT 1 FROM webhook_mutation_attempts a
            WHERE a.repository_id = repositories.id AND a.token = ? AND a.repository_scope = ?
              AND a.repository_scope = ${webhookRepositoryScope}
              AND a.previous_hook_id IS webhook_id AND a.previous_hook_url IS webhook_url)
          RETURNING id`)
        .get(now(), id, predecessor.hookId, predecessor.token, predecessor.scope);
      if (cleared === null) return false;
      const rebased = this.database.sqlite
        .query(`UPDATE webhook_mutation_attempts SET previous_hook_id = NULL, previous_hook_url = NULL
          WHERE repository_id = ? AND token = ? RETURNING token`)
        .get(id, predecessor.token);
      if (rebased === null) throw new Error("Webhook predecessor retirement lost its mutation attempt");
      return true;
    });
  }
  canPatchWebhook(id: string, intentVersion: string, githubHost: string, hookId?: number, hookUrl?: string): boolean {
    return this.database.transaction(
      () =>
        this.webhookIntentVersion(id) === intentVersion &&
        this.database.sqlite
          .query(`SELECT 1 FROM repositories
        WHERE id = ? AND github_host = ? AND enabled = 1 AND use_webhook = 1 AND webhook_id IS ? AND webhook_url IS ?
          AND NOT ${webhookMutationUnresolved}`)
          .get(id, githubHost, hookId ?? null, hookUrl ?? null) !== null,
    );
  }
  /** Call only on authoritative evidence the exact request had no effect. */
  rejectWebhookMutation(id: string, token: string): void {
    this.database.sqlite
      .query("DELETE FROM webhook_mutation_attempts WHERE repository_id = ? AND token = ?")
      .run(id, token);
  }
  /** A POST or untracked PATCH is possibly effective from this commit onward, even without a receipt. */
  reserveWebhookMutation(
    id: string,
    intentVersion: string,
    githubHost: string,
    url: string,
    targetHookId: number | null,
    previousHookId?: number,
    previousHookUrl?: string,
  ): string | undefined {
    if (
      targetHookId !== null &&
      (!Number.isSafeInteger(targetHookId) || targetHookId < 1 || targetHookId === previousHookId)
    )
      return undefined;
    return this.database.transaction(() => {
      if (this.webhookIntentVersion(id) !== intentVersion) return undefined;
      const token = randomUUID();
      return this.database.sqlite
        .query(`INSERT INTO webhook_mutation_attempts
          (repository_id, token, repository_scope, destination_digest, target_hook_id, previous_hook_id, previous_hook_url)
          SELECT id, ?, ${webhookRepositoryScope}, ?, ?, webhook_id, webhook_url FROM repositories
          WHERE id = ? AND github_host = ? AND enabled = 1 AND use_webhook = 1 AND webhook_id IS ? AND webhook_url IS ?
          ON CONFLICT(repository_id) DO NOTHING RETURNING token`)
        .get(
          token,
          createHash("sha256").update(url).digest("hex"),
          targetHookId,
          id,
          githubHost,
          previousHookId ?? null,
          previousHookUrl ?? null,
        ) === null
        ? undefined
        : token;
    });
  }
  /** Retain a newly issued POST ID or an adoption PATCH ID from a fully validated receipt. */
  retainWebhookMutation(id: string, token: string, targetHookId: number | null, hookId: number, url: string): boolean {
    if (!Number.isSafeInteger(hookId) || hookId < 1 || (targetHookId !== null && hookId !== targetHookId)) return false;
    return this.database.transaction(() => {
      const updated = this.database.sqlite
        .query(`UPDATE repositories SET webhook_id = ?, webhook_url = ?, updated_at = ?,
          webhook_state = CASE WHEN use_webhook = 0 THEN 'cleanup_pending' ELSE 'enabling' END
          WHERE id = ? AND EXISTS (SELECT 1 FROM webhook_mutation_attempts a
            WHERE a.repository_id = repositories.id AND a.token = ? AND a.destination_digest = ?
              AND a.target_hook_id IS ? AND a.repository_scope = ${webhookRepositoryScope}
              AND a.previous_hook_id IS webhook_id AND a.previous_hook_url IS webhook_url)
          RETURNING id`)
        .get(hookId, url, now(), id, token, createHash("sha256").update(url).digest("hex"), targetHookId);
      if (updated === null) return false;
      const consumed = this.database.sqlite
        .query("DELETE FROM webhook_mutation_attempts WHERE repository_id = ? AND token = ? RETURNING token")
        .get(id, token);
      if (consumed === null) throw new Error("Webhook receipt settlement lost its mutation attempt");
      return true;
    });
  }
  completeWebhookLifecycle(
    id: string,
    useWebhook: boolean,
    hook?: Readonly<{ id: number; url?: string }>,
    attempted?: Readonly<{ intentVersion: string; hookId: number | undefined; hookUrl: string | undefined }>,
  ): boolean {
    if (hook !== undefined && (!Number.isSafeInteger(hook.id) || hook.id < 1))
      throw new TypeError("webhook id must be a positive safe integer");
    return this.database.transaction(() => {
      const current = this.database.sqlite
        .query<{ use_webhook: number; webhook_id: number | null; webhook_url: string | null }, [string]>(
          "SELECT use_webhook, webhook_id, webhook_url FROM repositories WHERE id = ?",
        )
        .get(id);
      if (current === null || this.hasUnresolvedWebhookMutation(id)) return false;
      if (useWebhook && attempted !== undefined) {
        const sameTrackedHook =
          current.webhook_id === (attempted.hookId ?? null) && current.webhook_url === (attempted.hookUrl ?? null);
        if (!sameTrackedHook || this.webhookIntentVersion(id) !== attempted.intentVersion) {
          // A late receipt can supply a cleanup handle only in its original repository
          // scope and while the predecessor still matches. It does not confirm newer intent.
          if (sameTrackedHook && hook !== undefined && hook.id !== current.webhook_id)
            this.database.sqlite
              .query(`UPDATE repositories SET webhook_id = ?, webhook_url = ?, updated_at = ?,
                webhook_state = CASE WHEN use_webhook = 0 THEN 'cleanup_pending' ELSE webhook_state END
                WHERE id = ? AND ${webhookRepositoryScope} =
                  CASE WHEN json_valid(?5) THEN json_extract(?5, '$[0]') END`)
              .run(hook.id, hook.url ?? null, now(), id, attempted.intentVersion);
          return false;
        }
      }
      const knownHookId = hook?.id ?? current.webhook_id;
      const state =
        current.use_webhook === 1
          ? knownHookId === null
            ? "enabling"
            : "enabled"
          : knownHookId === null
            ? "disabled"
            : "cleanup_pending";
      const result = useWebhook
        ? this.database.sqlite
            .query(
              "UPDATE repositories SET webhook_state = ?, webhook_id = COALESCE(?, webhook_id), webhook_url = COALESCE(?, webhook_url), webhook_last_error = NULL, webhook_attempts = 0, webhook_next_attempt_at = NULL, updated_at = ? WHERE id = ?",
            )
            .run(state, hook?.id ?? null, hook?.url ?? null, now(), id)
        : this.database.sqlite
            .query(
              `UPDATE repositories SET
                webhook_state = CASE WHEN use_webhook = 1 THEN 'enabling' ELSE 'disabled' END,
                webhook_url = NULL, webhook_id = NULL,
                webhook_last_error = NULL, webhook_attempts = 0, webhook_next_attempt_at = NULL,
                updated_at = ? WHERE id = ? AND webhook_id IS ?`,
            )
            .run(now(), id, hook?.id ?? null);
      return result.changes === 1;
    });
  }
  failWebhookLifecycle(id: string, error: string, useWebhook: boolean, intentVersion?: string): boolean {
    const bounded =
      error
        .replace(/[\u0000-\u001F\u007F]/g, " ")
        .trim()
        .slice(0, 1_000) || "webhook lifecycle failed";
    return this.database.transaction(() => {
      const current = this.database.sqlite
        .query<{ use_webhook: number; webhook_attempts: number }, [string]>(
          "SELECT use_webhook, webhook_attempts FROM repositories WHERE id = ?",
        )
        .get(id);
      if (
        current === null ||
        current.use_webhook !== webhookBool(useWebhook) ||
        (intentVersion !== undefined && this.webhookIntentVersion(id) !== intentVersion)
      )
        return false;
      const state = current.use_webhook === 1 ? "enable_retry" : "cleanup_pending";
      const retryDelayMs = Math.min(30 * 60_000, 60_000 * 2 ** current.webhook_attempts);
      const result = this.database.sqlite
        .query(
          "UPDATE repositories SET webhook_state = ?, webhook_last_error = ?, webhook_attempts = MIN(webhook_attempts + 1, 20), webhook_next_attempt_at = ?, updated_at = ? WHERE id = ?",
        )
        .run(state, bounded, new Date(Date.now() + retryDelayMs).toISOString(), now(), id);
      if (result.changes === 1)
        this.appendWebhookAudit(id, "webhook.lifecycle_failed", {
          attemptedUseWebhook: useWebhook,
          useWebhook: current.use_webhook === 1,
          error: bounded,
        });
      return result.changes === 1;
    });
  }
  private appendWebhookAudit(repositoryId: string, eventType: string, detail: Readonly<Record<string, unknown>>): void {
    this.database.sqlite
      .query(
        "INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(randomUUID(), repositoryId, eventType, repositoryId, JSON.stringify(detail), now());
  }
  private assertRepositoryIdentity(input: RepositoryInput): void {
    const existing = this.database.sqlite
      .query<{ id: string }, [Provider, string]>("SELECT id FROM repositories WHERE provider = ? AND external_id = ?")
      .get(input.provider, input.externalId);
    if (existing && existing.id !== input.id) {
      throw new RepositoryIdentityConflictError(input.provider, input.externalId, existing.id, input.id);
    }
  }
  listRepositories(): readonly RepositoryInput[] {
    const rows = this.database.sqlite
      .query<
        {
          id: string;
          provider: Provider;
          external_id: string;
          owner: string;
          name: string;
          default_branch: string;
          enabled: number;
          listed: number;
          managed: number;
          management_revision: number;
          use_webhook: number;
          ci_source: "rest_check_runs" | "graphql_status_check_rollup";
          require_passed_ci: number;
          required_ci_checks: string;
          auto_self_review: number;
          pr_notices: number;
          review_config_id: string | null;
          policy_digest: string | null;
          github_host: string | null;
          webhook_url: string | null;
          webhook_id: number | null;
          webhook_state: RepositoryInput["webhookState"];
          webhook_last_error: string | null;
          webhook_attempts: number;
          webhook_next_attempt_at: string | null;
        },
        []
      >(
        "SELECT id, provider, external_id, owner, name, default_branch, enabled, listed, managed, management_revision, use_webhook, ci_source, require_passed_ci, required_ci_checks, auto_self_review, pr_notices, review_config_id, policy_digest, github_host, webhook_url, webhook_id, webhook_state, webhook_last_error, webhook_attempts, webhook_next_attempt_at FROM repositories ORDER BY id",
      )
      .all();
    return rows.map((row) => ({
      id: row.id,
      provider: row.provider,
      externalId: row.external_id,
      owner: row.owner,
      name: row.name,
      defaultBranch: row.default_branch,
      enabled: row.enabled === 1,
      listed: row.listed === 1,
      managed: row.managed === 1,
      managementRevision: row.management_revision,
      requirePassedCi: row.require_passed_ci === 1,
      requiredCiChecks: parseCiChecks(row.required_ci_checks),
      autoSelfReview: row.auto_self_review === 1,
      prNotices: row.pr_notices === 1,
      useWebhook: row.use_webhook === 1,
      ciSource: row.ci_source,
      ...(row.review_config_id === null ? {} : { reviewConfigId: row.review_config_id }),
      ...(row.policy_digest === null ? {} : { policyDigest: row.policy_digest }),
      ...(row.github_host === null ? {} : { githubHost: row.github_host }),
      ...(row.webhook_url === null ? {} : { webhookUrl: row.webhook_url }),
      ...(row.webhook_id === null ? {} : { webhookId: row.webhook_id }),
      ...(row.webhook_state === undefined ? {} : { webhookState: row.webhook_state }),
      ...(row.webhook_last_error === null ? {} : { webhookLastError: row.webhook_last_error }),
      webhookAttempts: row.webhook_attempts,
      ...(row.webhook_next_attempt_at === null ? {} : { webhookNextAttemptAt: row.webhook_next_attempt_at }),
    }));
  }
  /** Compare-and-set independent management state without changing saved policy. */
  setRepositoryManaged(id: string, managed: boolean, expectedRevision: number): RepositoryManagementUpdate {
    if (typeof managed !== "boolean" || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
      throw new TypeError("Invalid repository management state or revision");
    return this.database.transaction(() => {
      const current = this.database.sqlite
        .query<{ managed: number; management_revision: number }, [string]>(
          "SELECT managed, management_revision FROM repositories WHERE id = ?",
        )
        .get(id);
      if (!current) return { kind: "not_found" };
      if (current.management_revision !== expectedRevision)
        return { kind: "conflict", managed: current.managed === 1, revision: current.management_revision };
      if (current.managed === Number(managed))
        return { kind: "updated", managed, revision: current.management_revision };
      if (current.management_revision >= Number.MAX_SAFE_INTEGER)
        throw new Error("Repository management revision exhausted");
      this.database.sqlite
        .query(
          "UPDATE repositories SET managed = ?, management_revision = management_revision + 1, updated_at = ? WHERE id = ?",
        )
        .run(Number(managed), now(), id);
      if (!managed) {
        // Invalidate even expired unfenced claims at the pause boundary. Resume
        // must not mistake a parked claim for a failed delivery attempt.
        this.database.sqlite
          .query(`UPDATE review_checkout_policy_notices_v1
          SET state = 'PENDING', claim_token = NULL, lease_expires_at = NULL,
              retry_not_before = NULL, updated_at = ?
          WHERE repository_id = ? AND state = 'RESERVED' AND post_fenced_at IS NULL`)
          .run(now(), id);
      }
      this.appendWebhookAudit(id, "repository.management_changed", {
        managed,
        revision: current.management_revision + 1,
      });
      return { kind: "updated", managed, revision: current.management_revision + 1 };
    });
  }
  /** Repositories in the list with automatic reviews on; only automatic paths filter by this. */
  listEnabledRepositories(): readonly RepositoryInput[] {
    return this.listRepositories().filter((repository) => repository.enabled && repository.listed !== false);
  }
  /** Any durable repository row, listed or not; the review path never looks at listed/enabled. */
  getRepository(id: string): RepositoryInput | undefined {
    return this.listRepositories().find((repository) => repository.id === id);
  }
  getEnabledRepository(id: string): RepositoryInput | undefined {
    return this.listEnabledRepositories().find((repository) => repository.id === id);
  }

  /** Status of the listed repositories, the ones `repo list` shows. */
  repositoryStatus(id?: string): readonly {
    readonly id: string;
    readonly enabled: boolean;
    readonly pendingCi: number;
    readonly queuedReviews: number;
    readonly useWebhook: boolean;
    readonly webhookState: string;
    /** Why the webhook could not be set up or removed, until it next converges. */
    readonly webhookLastError?: string;
    /** The GitHub reads whose last attempt failed while automatic reviews are on. */
    readonly discoveryErrors: readonly {
      readonly component: DiscoveryHealthComponent;
      readonly kind: DiscoveryFailureKind;
      readonly lastAttemptAt: string;
      readonly lastSuccessAt?: string;
    }[];
  }[] {
    const errors = this.database.sqlite
      .query<
        {
          repository_id: string;
          component: DiscoveryHealthComponent;
          last_error_kind: DiscoveryFailureKind;
          last_attempt_at: string;
          last_success_at: string | null;
        },
        []
      >(
        "SELECT repository_id, component, last_error_kind, last_attempt_at, last_success_at FROM discovery_health WHERE last_error_kind IS NOT NULL ORDER BY component",
      )
      .all();
    const rows = this.database.sqlite
      .query<
        {
          id: string;
          enabled: number;
          pending_ci: number;
          queued_reviews: number;
          use_webhook: number;
          webhook_state: string;
          webhook_last_error: string | null;
        },
        [string | null, string | null]
      >(`SELECT repositories.id, repositories.enabled,
      repositories.use_webhook, repositories.webhook_state, repositories.webhook_last_error,
      (SELECT COUNT(*) FROM ci_snapshots AS pending WHERE pending.repository_id = repositories.id AND pending.running = 1 AND NOT EXISTS (SELECT 1 FROM ci_snapshots AS newer WHERE newer.repository_id = pending.repository_id AND newer.pull_request_number = pending.pull_request_number AND newer.rowid > pending.rowid)) AS pending_ci,
      (SELECT COUNT(*) FROM review_jobs WHERE repository_id = repositories.id AND state IN ('QUEUED', 'RUNNING')) AS queued_reviews
      FROM repositories WHERE repositories.listed = 1 AND (? IS NULL OR repositories.id = ?) ORDER BY repositories.id`)
      .all(id ?? null, id ?? null);
    return rows.map((row) => ({
      id: row.id,
      enabled: row.enabled === 1,
      pendingCi: row.pending_ci,
      queuedReviews: row.queued_reviews,
      useWebhook: row.use_webhook === 1,
      webhookState: row.webhook_state,
      ...(row.webhook_last_error === null ? {} : { webhookLastError: row.webhook_last_error }),
      discoveryErrors:
        row.enabled === 1
          ? errors
              .filter((error) => error.repository_id === row.id)
              .map((error) => ({
                component: error.component,
                kind: error.last_error_kind,
                lastAttemptAt: error.last_attempt_at,
                ...(error.last_success_at === null ? {} : { lastSuccessAt: error.last_success_at }),
              }))
          : [],
    }));
  }

  /**
   * Takes a repository out of the list: automatic reviews and its webhook stop.
   * Queued and running reviews continue; the row, its identity and history stay.
   */
  removeRepository(id: string): boolean {
    return (
      this.database.sqlite
        .query(
          `UPDATE repositories SET listed = 0, enabled = 0, use_webhook = 0,
            webhook_state = CASE WHEN webhook_id IS NULL AND NOT ${webhookMutationUnresolved} THEN 'disabled' ELSE 'cleanup_pending' END,
            webhook_last_error = NULL, webhook_attempts = 0, webhook_next_attempt_at = NULL,
            updated_at = ? WHERE id = ? AND listed = 1 RETURNING id`,
        )
        .all(now(), id).length === 1
    );
  }

  /** Puts an unlisted repository (removed, or created by a manual review) back in the list. */
  relistRepository(id: string, enabled: boolean): boolean {
    return (
      this.database.sqlite
        .query(
          "UPDATE repositories SET listed = 1, enabled = ?, updated_at = ? WHERE id = ? AND listed = 0 RETURNING id",
        )
        .all(bool(enabled), now(), id).length === 1
    );
  }

  /** Claims an unprocessed, matching delivery. An expired claim is recoverable after a crash. */
  claimWebhookDelivery(
    provider: Provider,
    deliveryId: string,
    payloadHash: string,
    leaseMs = DEFAULT_LEASE_MS,
  ): string | null {
    return this.database.transaction(() => {
      const timestamp = now();
      const claimToken = randomUUID();
      const existing = this.database.sqlite
        .query<{ payload_hash: string; state: string; claim_expires_at: string | null }, [string]>(
          "SELECT payload_hash, state, claim_expires_at FROM webhook_deliveries WHERE delivery_id = ?",
        )
        .get(deliveryId);
      if (!existing) {
        this.database.sqlite
          .query(
            "INSERT INTO webhook_deliveries (delivery_id, provider, payload_hash, received_at, state) VALUES (?, ?, ?, ?, 'RECORDED')",
          )
          .run(deliveryId, provider, payloadHash, timestamp);
      } else {
        if (existing.payload_hash !== payloadHash) throw new DeliverySecurityError(deliveryId);
        if (
          existing.state === "PROCESSED" ||
          (existing.state === "CLAIMED" && existing.claim_expires_at !== null && existing.claim_expires_at > timestamp)
        )
          return null;
      }
      const result = this.database.sqlite
        .query(
          "UPDATE webhook_deliveries SET state = 'CLAIMED', claimed_at = ?, claim_expires_at = ?, claim_token = ? WHERE delivery_id = ? AND state != 'PROCESSED'",
        )
        .run(timestamp, leaseExpiry(leaseMs), claimToken, deliveryId);
      return result.changes === 1 ? claimToken : null;
    });
  }
  releaseWebhookDeliveryClaim(deliveryId: string, claimToken: string): void {
    const result = this.database.sqlite
      .query(
        "UPDATE webhook_deliveries SET state = 'RECORDED', claimed_at = NULL, claim_expires_at = NULL, claim_token = NULL WHERE delivery_id = ? AND state = 'CLAIMED' AND claim_token = ?",
      )
      .run(deliveryId, claimToken);
    if (result.changes !== 1) throw new Error(`Webhook delivery ${deliveryId} claim is no longer current`);
  }
  heartbeatWebhookDeliveryClaim(deliveryId: string, claimToken: string, leaseMs = DEFAULT_LEASE_MS): void {
    this.database.transaction(() => {
      const timestamp = now();
      const result = this.database.sqlite
        .query(
          "UPDATE webhook_deliveries SET claim_expires_at = ? WHERE delivery_id = ? AND state = 'CLAIMED' AND claim_token = ? AND claim_expires_at > ?",
        )
        .run(leaseExpiry(leaseMs, Date.parse(timestamp)), deliveryId, claimToken, timestamp);
      if (result.changes !== 1) throw new Error(`Webhook delivery ${deliveryId} cannot be heartbeated`);
    });
  }
  /** Apply synchronous webhook effects only while the original delivery and management generation remain live. */
  withLiveWebhookClaim<T>(
    deliveryId: string,
    claimToken: string,
    repositoryId: string,
    revision: number | undefined,
    apply: () => T,
  ): { readonly applied: true; readonly value: T } | { readonly applied: false } {
    return this.database.transaction(() => {
      const claimed = this.database.sqlite
        .query<{ state: string }, [string, string, string]>(
          "SELECT state FROM webhook_deliveries WHERE delivery_id = ? AND state = 'CLAIMED' AND claim_token = ? AND claim_expires_at > ?",
        )
        .get(deliveryId, claimToken, now());
      const repository = this.getEnabledRepository(repositoryId);
      if (
        !claimed ||
        !repository ||
        repository.managed === false ||
        repository.useWebhook !== true ||
        repository.managementRevision !== revision
      )
        return { applied: false };
      return { applied: true, value: apply() };
    });
  }
  /** Settle a failed delivery atomically against its management generation and live claim. */
  settleFailedWebhookDelivery(
    deliveryId: string,
    claimToken: string,
    authority?: { readonly id: string; readonly revision: number },
  ): "processed" | "released" | "lost" {
    return this.database.transaction(() => {
      const timestamp = now();
      const claimed = this.database.sqlite
        .query<{ state: string }, [string, string, string]>(
          "SELECT state FROM webhook_deliveries WHERE delivery_id = ? AND state = 'CLAIMED' AND claim_token = ? AND claim_expires_at > ?",
        )
        .get(deliveryId, claimToken, timestamp);
      if (!claimed) return "lost";
      const repository = authority === undefined ? undefined : this.getRepository(authority.id);
      const revoked =
        repository !== undefined &&
        (repository.managed === false || repository.managementRevision !== authority!.revision);
      if (revoked) {
        this.database.sqlite
          .query(
            "UPDATE webhook_deliveries SET state = 'PROCESSED', processed_at = ?, claim_expires_at = NULL, claim_token = NULL WHERE delivery_id = ? AND state = 'CLAIMED' AND claim_token = ?",
          )
          .run(timestamp, deliveryId, claimToken);
        return "processed";
      }
      this.database.sqlite
        .query(
          "UPDATE webhook_deliveries SET state = 'RECORDED', claimed_at = NULL, claim_expires_at = NULL, claim_token = NULL WHERE delivery_id = ? AND state = 'CLAIMED' AND claim_token = ?",
        )
        .run(deliveryId, claimToken);
      return "released";
    });
  }
  markWebhookProcessed(deliveryId: string, claimToken: string): void {
    this.database.transaction(() => {
      const timestamp = now();
      const result = this.database.sqlite
        .query(
          "UPDATE webhook_deliveries SET state = 'PROCESSED', processed_at = ?, claim_expires_at = NULL, claim_token = NULL WHERE delivery_id = ? AND state = 'CLAIMED' AND claim_token = ? AND claim_expires_at > ?",
        )
        .run(timestamp, deliveryId, claimToken, timestamp);
      if (result.changes !== 1) throw new Error(`Webhook delivery ${deliveryId} cannot transition to PROCESSED`);
    });
  }
}
