import { randomUUID } from "node:crypto";
import type { ParangDatabase } from "./database.js";

export type ControllerWorktreeCustodyState =
  | "RESERVED"
  | "MATERIALIZING"
  | "MATERIALIZED"
  | "REAPING"
  | "QUARANTINED"
  | "RECLAIMED"
  | "NEVER_MATERIALIZED"
  | "PRESERVED";

export interface ControllerWorktreeCustodyIdentity {
  readonly workspaceRoot: string;
  readonly checkoutName: string;
  readonly jobId: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly markerDigest: string;
  readonly claimToken: string;
  readonly evidenceEpoch?: string;
}

export interface AuthorizedControllerWorktreeReclaim {
  readonly workspaceRoot: string;
  readonly checkoutName: string;
  readonly quarantineName: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly markerDigest: string;
}

export interface LiveControllerWorktreeCleanupCandidate {
  readonly checkoutName: string;
  readonly lifecycleObservationId?: string;
}

export interface IncompleteControllerWorktreeCustody {
  readonly checkoutName: string;
  readonly state: "MATERIALIZING" | "QUARANTINED" | "NEVER_MATERIALIZED";
}

/** A checkout that waits for an operator release or whose exact release can be retried. */
export interface HeldControllerWorktree {
  readonly checkoutName: string;
  readonly state: ControllerWorktreeCustodyState;
  /**
   * `preserved`: a refused or ambiguous reclaim kept it; `materialization_failed`:
   * a failed checkout of a claim that no longer runs; `no_drain_proof`: automatic cleanup lacks drain proof;
   * `release_retry`: a pending operator release can resume its exact grant.
   */
  readonly reason: "preserved" | "materialization_failed" | "no_drain_proof" | "release_retry";
  readonly jobId: string;
  readonly jobState: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type OperatorReleaseClaim =
  | { readonly kind: "authorized"; readonly reclaim: AuthorizedControllerWorktreeReclaim }
  | { readonly kind: "not_found" | "not_held" | "owner_running" | "recovery_live" | "changed" };

/**
 * PRESERVED, or no execution-drain receipt can ever settle it: a pre-protocol
 * record that is not yet RECLAIMED, or a REAPING grant without drain proof.
 * Every automatic claim requires that proof, so these wait for the operator.
 * A checkout QUARANTINED by a failed materialization joins them once its
 * claim no longer runs. An in-progress operator release is also visible and
 * retryable, even if automatic recovery has independent drain proof.
 */
const heldCondition = `(custody.state = 'PRESERVED'
  OR (custody.state = 'QUARANTINED' AND NOT EXISTS (
    SELECT 1 FROM review_jobs owner WHERE owner.id = custody.job_id AND owner.state = 'RUNNING'
      AND (custody.claim_token = '' OR owner.claim_token IS custody.claim_token)))
  OR (custody.execution_protocol = 0 AND custody.state IN ('RESERVED', 'MATERIALIZING', 'MATERIALIZED'))
  OR (custody.state = 'REAPING' AND (custody.operator_release_quarantine_name IS NOT NULL
    OR custody.execution_protocol = 0 OR EXISTS (
    SELECT 1 FROM controller_worktree_executions_v1 execution
    WHERE execution.workspace_root = custody.workspace_root AND execution.checkout_name = custody.checkout_name
      AND execution.state NOT IN ('DRAINED', 'NOT_STARTED')))))`;

type CustodyRow = ControllerWorktreeCustodyIdentity & { readonly state: ControllerWorktreeCustodyState };

function sameIdentity(row: CustodyRow, identity: ControllerWorktreeCustodyIdentity): boolean {
  return (
    row.workspaceRoot === identity.workspaceRoot &&
    row.checkoutName === identity.checkoutName &&
    row.jobId === identity.jobId &&
    row.repositoryId === identity.repositoryId &&
    row.pullRequestNumber === identity.pullRequestNumber &&
    row.headSha.toLowerCase() === identity.headSha.toLowerCase() &&
    row.baseSha.toLowerCase() === identity.baseSha.toLowerCase() &&
    row.markerDigest === identity.markerDigest &&
    row.claimToken === identity.claimToken &&
    (row.evidenceEpoch ?? undefined) === identity.evidenceEpoch
  );
}

function mapRow(row: {
  workspace_root: string;
  checkout_name: string;
  job_id: string;
  repository_id: string;
  pull_request_number: number;
  head_sha: string;
  base_sha: string;
  marker_digest: string;
  claim_token: string;
  evidence_epoch: string | null;
  state: ControllerWorktreeCustodyState;
}): CustodyRow {
  return {
    workspaceRoot: row.workspace_root,
    checkoutName: row.checkout_name,
    jobId: row.job_id,
    repositoryId: row.repository_id,
    pullRequestNumber: row.pull_request_number,
    headSha: row.head_sha,
    baseSha: row.base_sha,
    markerDigest: row.marker_digest,
    claimToken: row.claim_token,
    ...(row.evidence_epoch === null ? {} : { evidenceEpoch: row.evidence_epoch }),
    state: row.state,
  };
}

/** Durable, fail-closed checkout ownership and reaping authority. */
export class ControllerWorktreeCustody {
  constructor(private readonly database: ParangDatabase) {}

  reserve(identity: ControllerWorktreeCustodyIdentity): void {
    this.database.transaction(() => {
      const job = this.database.sqlite
        .query<{ id: string }, [string, string, number, string, string, string | null, string]>(
          `SELECT id FROM review_jobs
           WHERE id = ? AND repository_id = ? AND pull_request_number = ?
             AND lower(head_sha) = lower(?) AND lower(base_sha) = lower(?)
             AND evidence_epoch IS ? AND claim_token = ? AND state = 'RUNNING'`,
        )
        .get(
          identity.jobId,
          identity.repositoryId,
          identity.pullRequestNumber,
          identity.headSha,
          identity.baseSha,
          identity.evidenceEpoch ?? null,
          identity.claimToken,
        );
      if (!job) throw new Error("controller worktree custody requires the exact running review claim");
      const existing = this.database.sqlite
        .query<
          {
            workspace_root: string;
            checkout_name: string;
            job_id: string;
            repository_id: string;
            pull_request_number: number;
            head_sha: string;
            base_sha: string;
            marker_digest: string;
            claim_token: string;
            evidence_epoch: string | null;
            state: ControllerWorktreeCustodyState;
          },
          [string, string]
        >(
          "SELECT workspace_root, checkout_name, job_id, repository_id, pull_request_number, head_sha, base_sha, marker_digest, claim_token, evidence_epoch, state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
        )
        .get(identity.workspaceRoot, identity.checkoutName);
      if (existing) {
        const row = mapRow(existing);
        if (sameIdentity(row, identity) && (row.state === "RESERVED" || row.state === "MATERIALIZED")) return;
        if (
          sameIdentity({ ...row, claimToken: identity.claimToken }, identity) &&
          (row.state === "RESERVED" || row.state === "MATERIALIZED")
        ) {
          this.database.sqlite
            .query(
              "UPDATE controller_worktree_custody_v1 SET claim_token = ?, updated_at = ? WHERE workspace_root = ? AND checkout_name = ? AND state IN ('RESERVED', 'MATERIALIZED')",
            )
            .run(identity.claimToken, new Date().toISOString(), identity.workspaceRoot, identity.checkoutName);
          return;
        }
        throw new Error("controller worktree custody identity is already occupied");
      }
      const timestamp = new Date().toISOString();
      this.database.sqlite
        .query(
          `INSERT INTO controller_worktree_custody_v1
           (workspace_root, checkout_name, job_id, repository_id, pull_request_number, head_sha, base_sha, marker_digest, claim_token, evidence_epoch, state, created_at, updated_at, execution_protocol)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RESERVED', ?, ?, 1)`,
        )
        .run(
          identity.workspaceRoot,
          identity.checkoutName,
          identity.jobId,
          identity.repositoryId,
          identity.pullRequestNumber,
          identity.headSha.toLowerCase(),
          identity.baseSha.toLowerCase(),
          identity.markerDigest,
          identity.claimToken,
          identity.evidenceEpoch ?? null,
          timestamp,
          timestamp,
        );
    });
  }

  beginMaterialization(identity: ControllerWorktreeCustodyIdentity): boolean {
    return this.transitionLiveMaterialization(identity, "MATERIALIZING", "RESERVED");
  }

  markMaterialized(identity: ControllerWorktreeCustodyIdentity): boolean {
    return this.transitionLiveMaterialization(identity, "MATERIALIZED", "MATERIALIZING");
  }

  markMaterializationFailed(identity: ControllerWorktreeCustodyIdentity, preserved: boolean): boolean {
    return this.transitionLiveMaterialization(
      identity,
      preserved ? "QUARANTINED" : "NEVER_MATERIALIZED",
      "MATERIALIZING",
    );
  }

  private transitionLiveMaterialization(
    identity: ControllerWorktreeCustodyIdentity,
    nextState: "MATERIALIZING" | "MATERIALIZED" | "QUARANTINED" | "NEVER_MATERIALIZED",
    previousState: "RESERVED" | "MATERIALIZING",
  ): boolean {
    const timestamp = new Date().toISOString();
    return (
      this.database.sqlite
        .query(
          `UPDATE controller_worktree_custody_v1 SET state = ?, updated_at = ?
         WHERE workspace_root = ? AND checkout_name = ? AND job_id = ? AND repository_id = ?
           AND pull_request_number = ? AND lower(head_sha) = lower(?) AND lower(base_sha) = lower(?) AND marker_digest = ? AND claim_token = ?
           AND evidence_epoch IS ? AND state = ?
           AND EXISTS (SELECT 1 FROM review_jobs job WHERE job.id = ? AND job.repository_id = ? AND job.pull_request_number = ?
             AND lower(job.head_sha) = lower(?) AND lower(job.base_sha) = lower(?) AND job.evidence_epoch IS ?
             AND job.claim_token = ? AND job.state = 'RUNNING')`,
        )
        .run(
          nextState,
          timestamp,
          identity.workspaceRoot,
          identity.checkoutName,
          identity.jobId,
          identity.repositoryId,
          identity.pullRequestNumber,
          identity.headSha,
          identity.baseSha,
          identity.markerDigest,
          identity.claimToken,
          identity.evidenceEpoch ?? null,
          previousState,
          identity.jobId,
          identity.repositoryId,
          identity.pullRequestNumber,
          identity.headSha,
          identity.baseSha,
          identity.evidenceEpoch ?? null,
          identity.claimToken,
        ).changes === 1
    );
  }

  claimOwnerCleanup(identity: ControllerWorktreeCustodyIdentity): AuthorizedControllerWorktreeReclaim | undefined {
    return this.claim(
      identity.workspaceRoot,
      identity.checkoutName,
      identity.jobId,
      identity.evidenceEpoch,
      identity.claimToken,
    );
  }

  claimTerminalCleanup(workspaceRoot: string, checkoutName: string): AuthorizedControllerWorktreeReclaim | undefined {
    return this.claim(workspaceRoot, checkoutName);
  }

  listLiveCleanup(
    workspaceRoot: string,
    afterCheckoutName: string,
    limit: number,
  ): readonly LiveControllerWorktreeCleanupCandidate[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
      throw new TypeError("live cleanup limit must be an integer between 1 and 500");
    return this.database.sqlite
      .query<{ checkout_name: string; repository_id: string; pull_request_number: number }, [string, string, number]>(
        `SELECT custody.checkout_name, custody.repository_id, custody.pull_request_number
         FROM controller_worktree_custody_v1 custody
         JOIN review_jobs job ON job.id = custody.job_id
         WHERE custody.workspace_root = ? AND custody.checkout_name > ?
           AND custody.state IN ('REAPING', 'RESERVED', 'MATERIALIZING', 'MATERIALIZED')
           AND job.state IN ('COMPLETED', 'FAILED', 'CANCELLED')
         ORDER BY custody.checkout_name LIMIT ?`,
      )
      .all(workspaceRoot, afterCheckoutName, limit)
      .map((row) => {
        const lifecycleObservationId = this.lifecycleObservationId(row.repository_id, row.pull_request_number);
        return {
          checkoutName: row.checkout_name,
          ...(lifecycleObservationId === undefined ? {} : { lifecycleObservationId }),
        };
      });
  }

  claimLiveCleanup(
    workspaceRoot: string,
    candidate: LiveControllerWorktreeCleanupCandidate,
  ): AuthorizedControllerWorktreeReclaim | undefined {
    return this.database.transaction(() => {
      const row = this.database.sqlite
        .query<
          {
            repository_id: string;
            pull_request_number: number;
            state: ControllerWorktreeCustodyState;
            job_state: string;
          },
          [string, string]
        >(
          `SELECT custody.repository_id, custody.pull_request_number, custody.state, job.state AS job_state
           FROM controller_worktree_custody_v1 custody
           JOIN review_jobs job ON job.id = custody.job_id
           WHERE custody.workspace_root = ? AND custody.checkout_name = ?`,
        )
        .get(workspaceRoot, candidate.checkoutName);
      if (
        row === null ||
        row === undefined ||
        !["REAPING", "RESERVED", "MATERIALIZING", "MATERIALIZED"].includes(row.state) ||
        !["COMPLETED", "FAILED", "CANCELLED"].includes(row.job_state)
      )
        return undefined;

      if (
        candidate.lifecycleObservationId !== undefined &&
        this.lifecycleObservationId(row.repository_id, row.pull_request_number) !== candidate.lifecycleObservationId
      )
        return undefined;

      const liveJob = this.database.sqlite
        .query<{ found: number }, [string, number]>(
          "SELECT 1 AS found FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND state IN ('QUEUED', 'RUNNING') LIMIT 1",
        )
        .get(row.repository_id, row.pull_request_number);
      if (liveJob !== null && liveJob !== undefined) return undefined;

      const liveAction = this.database.sqlite
        .query<{ found: number }, [string, number]>(
          "SELECT 1 AS found FROM action_reservations WHERE repository_id = ? AND pull_request_number = ? AND state IN ('PENDING','DEFERRED','RESERVED','POST_FENCED','AMBIGUOUS','RECONCILING') LIMIT 1",
        )
        .get(row.repository_id, row.pull_request_number);
      if (liveAction !== null && liveAction !== undefined) return undefined;

      const livePublication = this.database.sqlite
        .query<{ found: number }, [string, number]>(
          "SELECT 1 AS found FROM review_publication_intents WHERE repository_id = ? AND pull_request_number = ? AND state IN ('PENDING','DEFERRED','ACTIVE') LIMIT 1",
        )
        .get(row.repository_id, row.pull_request_number);
      if (livePublication !== null && livePublication !== undefined) return undefined;

      if (row.state === "REAPING") return this.claimReapingCleanup(workspaceRoot, candidate.checkoutName);
      return this.claim(workspaceRoot, candidate.checkoutName);
    });
  }

  claimReapingCleanup(workspaceRoot: string, pathName: string): AuthorizedControllerWorktreeReclaim | undefined {
    const row = this.database.sqlite
      .query<
        {
          checkout_name: string;
          quarantine_name: string | null;
          head_sha: string;
          base_sha: string;
          marker_digest: string;
        },
        [string, string, string]
      >(
        `SELECT checkout_name, quarantine_name, head_sha, base_sha, marker_digest FROM controller_worktree_custody_v1
         WHERE workspace_root = ? AND state = 'REAPING' AND (checkout_name = ? OR quarantine_name = ?)`,
      )
      .get(workspaceRoot, pathName, pathName);
    if (row?.quarantine_name == null || !this.hasExecutionDrainProof(workspaceRoot, row.checkout_name))
      return undefined;
    return {
      workspaceRoot,
      checkoutName: row.checkout_name,
      quarantineName: row.quarantine_name,
      headSha: row.head_sha,
      baseSha: row.base_sha,
      markerDigest: row.marker_digest,
    };
  }

  listReapingCleanup(workspaceRoot: string): readonly AuthorizedControllerWorktreeReclaim[] {
    return this.database.sqlite
      .query<
        { checkout_name: string; quarantine_name: string; head_sha: string; base_sha: string; marker_digest: string },
        [string]
      >(
        "SELECT checkout_name, quarantine_name, head_sha, base_sha, marker_digest FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND state = 'REAPING' AND quarantine_name IS NOT NULL",
      )
      .all(workspaceRoot)
      .filter((row) => this.hasExecutionDrainProof(workspaceRoot, row.checkout_name))
      .map((row) => ({
        workspaceRoot,
        checkoutName: row.checkout_name,
        quarantineName: row.quarantine_name,
        headSha: row.head_sha,
        baseSha: row.base_sha,
        markerDigest: row.marker_digest,
      }));
  }

  listTerminalCleanup(workspaceRoot: string): readonly Pick<AuthorizedControllerWorktreeReclaim, "checkoutName">[] {
    return this.database.sqlite
      .query<{ checkout_name: string }, [string]>(
        `SELECT custody.checkout_name FROM controller_worktree_custody_v1 custody
         JOIN review_jobs job ON job.id = custody.job_id
         WHERE custody.workspace_root = ? AND custody.state IN ('RESERVED', 'MATERIALIZING', 'MATERIALIZED')
           AND job.state IN ('COMPLETED', 'FAILED', 'CANCELLED')
           AND NOT EXISTS (SELECT 1 FROM action_reservations action
             WHERE action.owner_job_id = custody.job_id AND action.owner_job_epoch IS custody.evidence_epoch
               AND action.state IN ('PENDING','DEFERRED','RESERVED','POST_FENCED','AMBIGUOUS','RECONCILING'))`,
      )
      .all(workspaceRoot)
      .map((row) => ({ checkoutName: row.checkout_name }));
  }

  listIncomplete(workspaceRoot: string): readonly IncompleteControllerWorktreeCustody[] {
    return this.database.sqlite
      .query<{ checkout_name: string; state: IncompleteControllerWorktreeCustody["state"] }, [string]>(
        "SELECT checkout_name, state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND state IN ('MATERIALIZING', 'QUARANTINED', 'NEVER_MATERIALIZED')",
      )
      .all(workspaceRoot)
      .map((row) => ({ checkoutName: row.checkout_name, state: row.state }));
  }

  preserveIncomplete(workspaceRoot: string, checkoutName: string): boolean {
    return (
      this.database.sqlite
        .query(
          "UPDATE controller_worktree_custody_v1 SET state = 'PRESERVED', updated_at = ? WHERE workspace_root = ? AND checkout_name = ? AND state IN ('MATERIALIZING', 'QUARANTINED', 'NEVER_MATERIALIZED')",
        )
        .run(new Date().toISOString(), workspaceRoot, checkoutName).changes === 1
    );
  }

  reclaimNeverMaterialized(workspaceRoot: string, checkoutName: string): boolean {
    const timestamp = new Date().toISOString();
    return (
      this.database.sqlite
        .query(
          "UPDATE controller_worktree_custody_v1 SET state = 'RECLAIMED', updated_at = ?, reclaimed_at = ? WHERE workspace_root = ? AND checkout_name = ? AND state = 'NEVER_MATERIALIZED'",
        )
        .run(timestamp, timestamp, workspaceRoot, checkoutName).changes === 1
    );
  }

  /** Commit before launch; only the isolated subreaper may attest DRAINED. */
  beginExecution(identity: ControllerWorktreeCustodyIdentity): string {
    return this.database.transaction(() => {
      const owner = this.database.sqlite
        .query<
          { found: number },
          [string, string, string, string, number, string, string, string, string, string | null]
        >(
          `SELECT 1 AS found FROM controller_worktree_custody_v1 custody
           JOIN review_jobs job ON job.id = custody.job_id
           WHERE custody.workspace_root = ? AND custody.checkout_name = ?
             AND custody.job_id = ? AND custody.repository_id = ? AND custody.pull_request_number = ?
             AND lower(custody.head_sha) = lower(?) AND lower(custody.base_sha) = lower(?)
             AND custody.marker_digest = ? AND custody.claim_token = ? AND custody.evidence_epoch IS ?
             AND custody.execution_protocol = 1 AND custody.state IN ('RESERVED','MATERIALIZING','MATERIALIZED')
             AND job.state = 'RUNNING' AND job.claim_token = custody.claim_token
             AND job.evidence_epoch IS custody.evidence_epoch`,
        )
        .get(
          identity.workspaceRoot,
          identity.checkoutName,
          identity.jobId,
          identity.repositoryId,
          identity.pullRequestNumber,
          identity.headSha,
          identity.baseSha,
          identity.markerDigest,
          identity.claimToken,
          identity.evidenceEpoch ?? null,
        );
      if (!owner) throw new Error("controller worktree execution requires the exact live custody owner");
      const id = randomUUID();
      this.database.sqlite
        .query(
          "INSERT INTO controller_worktree_executions_v1 (id, workspace_root, checkout_name, claim_token, state) VALUES (?, ?, ?, ?, 'OPEN')",
        )
        .run(id, identity.workspaceRoot, identity.checkoutName, identity.claimToken);
      return id;
    });
  }

  /** Only a launcher's positive no-helper proof may settle this exact execution without a subreaper. */
  recordExecutionNotStarted(
    identity: Pick<ControllerWorktreeCustodyIdentity, "workspaceRoot" | "checkoutName" | "claimToken">,
    executionId: string,
  ): boolean {
    return (
      this.database.sqlite
        .query(
          `UPDATE controller_worktree_executions_v1 SET state = 'NOT_STARTED'
         WHERE id = ? AND workspace_root = ? AND checkout_name = ? AND claim_token = ?
           AND state IN ('OPEN', 'NOT_STARTED')`,
        )
        .run(executionId, identity.workspaceRoot, identity.checkoutName, identity.claimToken).changes === 1
    );
  }

  /** No process-local absence, elapsed lease, or missing helper is a drain certificate. */
  hasExecutionDrainProof(workspaceRoot: string, checkoutName: string): boolean {
    return (
      this.database.sqlite
        .query<{ found: number }, [string, string]>(
          `SELECT 1 AS found FROM controller_worktree_custody_v1 custody
         WHERE custody.workspace_root = ? AND custody.checkout_name = ? AND custody.execution_protocol = 1
           AND NOT EXISTS (SELECT 1 FROM controller_worktree_executions_v1 execution
             WHERE execution.workspace_root = custody.workspace_root AND execution.checkout_name = custody.checkout_name
               AND execution.state NOT IN ('DRAINED', 'NOT_STARTED'))`,
        )
        .get(workspaceRoot, checkoutName)?.found === 1
    );
  }

  /** Startup cannot infer materializer drain from protocol registration alone; require a persisted receipt. */
  hasRecordedExecutionDrainProof(workspaceRoot: string, checkoutName: string): boolean {
    return (
      this.hasExecutionDrainProof(workspaceRoot, checkoutName) &&
      this.database.sqlite
        .query<{ found: number }, [string, string]>(
          "SELECT 1 AS found FROM controller_worktree_executions_v1 WHERE workspace_root = ? AND checkout_name = ? LIMIT 1",
        )
        .get(workspaceRoot, checkoutName)?.found === 1
    );
  }

  private claim(
    workspaceRoot: string,
    checkoutName: string,
    ownerJobId?: string,
    evidenceEpoch?: string,
    claimToken?: string,
  ): AuthorizedControllerWorktreeReclaim | undefined {
    return this.database.transaction(() => {
      if (!this.hasExecutionDrainProof(workspaceRoot, checkoutName)) return undefined;
      const row = this.database.sqlite
        .query<
          {
            job_id: string;
            evidence_epoch: string | null;
            state: ControllerWorktreeCustodyState;
            job_state: string;
            recovery_live: number;
            head_sha: string;
            base_sha: string;
            marker_digest: string;
            custody_claim_token: string;
            live_claim_token: string | null;
          },
          [string, string]
        >(
          `SELECT custody.job_id, custody.evidence_epoch, custody.state, custody.head_sha, custody.base_sha, custody.marker_digest, custody.claim_token AS custody_claim_token, job.claim_token AS live_claim_token, job.state AS job_state,
            EXISTS(SELECT 1 FROM action_reservations action
              WHERE action.owner_job_id = custody.job_id AND action.owner_job_epoch IS custody.evidence_epoch
                AND action.state IN ('PENDING','DEFERRED','RESERVED','POST_FENCED','AMBIGUOUS','RECONCILING')) AS recovery_live
           FROM controller_worktree_custody_v1 custody JOIN review_jobs job ON job.id = custody.job_id
           WHERE custody.workspace_root = ? AND custody.checkout_name = ?`,
        )
        .get(workspaceRoot, checkoutName);
      if (!row || row.recovery_live !== 0) return undefined;
      const ownerAuthorized =
        ownerJobId !== undefined &&
        row.job_id === ownerJobId &&
        row.evidence_epoch === (evidenceEpoch ?? null) &&
        row.custody_claim_token === claimToken &&
        row.live_claim_token === claimToken &&
        row.job_state === "RUNNING";
      const terminalAuthorized =
        ownerJobId === undefined && ["COMPLETED", "FAILED", "CANCELLED"].includes(row.job_state);
      if (!ownerAuthorized && !terminalAuthorized) return undefined;
      if (
        row.state !== "MATERIALIZED" &&
        !(row.state === "RESERVED" && (ownerAuthorized || terminalAuthorized)) &&
        !(row.state === "MATERIALIZING" && (ownerAuthorized || terminalAuthorized))
      )
        return undefined;
      const quarantineName = `.reaping-${checkoutName}-${randomUUID()}`;
      const changed = this.database.sqlite
        .query(
          `UPDATE controller_worktree_custody_v1
           SET state = 'REAPING', quarantine_name = ?, updated_at = ?
           WHERE workspace_root = ? AND checkout_name = ? AND state IN ('RESERVED', 'MATERIALIZING', 'MATERIALIZED')`,
        )
        .run(quarantineName, new Date().toISOString(), workspaceRoot, checkoutName).changes;
      return changed === 1
        ? {
            workspaceRoot,
            checkoutName,
            quarantineName,
            headSha: row.head_sha,
            baseSha: row.base_sha,
            markerDigest: row.marker_digest,
          }
        : undefined;
    });
  }

  private lifecycleObservationId(repositoryId: string, pullRequestNumber: number): string | undefined {
    const row = this.database.sqlite
      .query<{ id: string | null }, [string, number]>(
        `SELECT CASE WHEN snapshot.status = 'STALE'
             AND snapshot.stale_reason IN ('closed', 'merged', 'merged_with_fix')
             AND julianday(snapshot.observed_at) IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM review_requests requests
               WHERE requests.repository_id = snapshot.repository_id
                 AND requests.pull_request_number = snapshot.pull_request_number
                 AND (
                   requests.cleared_at IS NULL
                   OR julianday(requests.observed_at) IS NULL
                   OR julianday(requests.observed_at) > julianday(snapshot.observed_at)
                   OR (requests.request_epoch IS NOT NULL AND
                     (julianday(requests.request_epoch) IS NULL OR julianday(requests.request_epoch) > julianday(snapshot.observed_at)))
                   OR (requests.requested_at IS NOT NULL AND
                     (julianday(requests.requested_at) IS NULL OR julianday(requests.requested_at) > julianday(snapshot.observed_at)))
                 )
             )
             AND NOT EXISTS (
               SELECT 1 FROM ci_snapshots ci
               WHERE ci.repository_id = snapshot.repository_id
                 AND ci.pull_request_number = snapshot.pull_request_number
                 AND (julianday(ci.observed_at) IS NULL OR julianday(ci.observed_at) > julianday(snapshot.observed_at))
             )
             AND NOT EXISTS (
               SELECT 1 FROM review_jobs requested
               WHERE requested.repository_id = snapshot.repository_id
                 AND requested.pull_request_number = snapshot.pull_request_number
                 AND (julianday(requested.requested_at) IS NULL OR julianday(requested.requested_at) > julianday(snapshot.observed_at))
             )
             AND NOT EXISTS (
               SELECT 1 FROM review_jobs active
               WHERE active.repository_id = snapshot.repository_id
                 AND active.pull_request_number = snapshot.pull_request_number
                 AND active.state IN ('QUEUED', 'RUNNING')
             )
           THEN snapshot.id END AS id
         FROM completed_review_snapshots snapshot
         WHERE snapshot.repository_id = ? AND snapshot.pull_request_number = ?
         ORDER BY snapshot.rowid DESC LIMIT 1`,
      )
      .get(repositoryId, pullRequestNumber);
    return row?.id ?? undefined;
  }

  markReclaimed(workspaceRoot: string, checkoutName: string, quarantineName: string): boolean {
    if (typeof workspaceRoot !== "string" || typeof checkoutName !== "string" || typeof quarantineName !== "string")
      throw new TypeError("controller worktree reclaim identity is invalid");
    const timestamp = new Date().toISOString();
    return (
      this.database.sqlite
        .query(
          `UPDATE controller_worktree_custody_v1
         SET state = 'RECLAIMED', updated_at = ?, reclaimed_at = ?, operator_release_quarantine_name = NULL
         WHERE workspace_root = ? AND checkout_name = ? AND quarantine_name = ? AND state = 'REAPING'`,
        )
        .run(timestamp, timestamp, workspaceRoot, checkoutName, quarantineName).changes === 1
    );
  }

  markPreserved(workspaceRoot: string, checkoutName: string, quarantineName: string): boolean {
    return (
      this.database.sqlite
        .query(
          `UPDATE controller_worktree_custody_v1
           SET state = 'PRESERVED', updated_at = ?, operator_release_quarantine_name = NULL
           WHERE workspace_root = ? AND checkout_name = ? AND quarantine_name = ? AND state = 'REAPING'`,
        )
        .run(new Date().toISOString(), workspaceRoot, checkoutName, quarantineName).changes === 1
    );
  }

  /** Another reaper can settle the same grant, but never substitute a different quarantine. */
  reclaimSettlement({
    workspaceRoot,
    checkoutName,
    quarantineName,
  }: AuthorizedControllerWorktreeReclaim): "PRESERVED" | "RECLAIMED" | undefined {
    return this.database.sqlite
      .query<{ state: "PRESERVED" | "RECLAIMED" }, [string, string, string]>(
        `SELECT state FROM controller_worktree_custody_v1
         WHERE workspace_root = ? AND checkout_name = ? AND quarantine_name = ? AND state IN ('PRESERVED', 'RECLAIMED')`,
      )
      .get(workspaceRoot, checkoutName, quarantineName)?.state;
  }

  /** Accepts the checkout name or its recorded quarantine name, as the workspace scan sees either. */
  isHeldForOperator(workspaceRoot: string, pathName: string): boolean {
    return (
      this.database.sqlite
        .query<{ found: number }, [string, string, string]>(
          `SELECT 1 AS found FROM controller_worktree_custody_v1 custody
           WHERE custody.workspace_root = ? AND (custody.checkout_name = ? OR custody.quarantine_name = ?) AND ${heldCondition}`,
        )
        .get(workspaceRoot, pathName, pathName)?.found === 1
    );
  }

  listHeldForOperator(workspaceRoot: string): readonly HeldControllerWorktree[] {
    return this.database.sqlite
      .query<
        {
          checkout_name: string;
          state: ControllerWorktreeCustodyState;
          job_id: string;
          job_state: string;
          repository_id: string;
          pull_request_number: number;
          created_at: string;
          updated_at: string;
          operator_release_quarantine_name: string | null;
        },
        [string]
      >(
        `SELECT custody.checkout_name, custody.state, custody.job_id, job.state AS job_state, custody.repository_id,
           custody.pull_request_number, custody.created_at, custody.updated_at, custody.operator_release_quarantine_name
         FROM controller_worktree_custody_v1 custody JOIN review_jobs job ON job.id = custody.job_id
         WHERE custody.workspace_root = ? AND ${heldCondition}
         ORDER BY custody.created_at, custody.checkout_name`,
      )
      .all(workspaceRoot)
      .map((row) => ({
        checkoutName: row.checkout_name,
        state: row.state,
        reason:
          row.state === "PRESERVED"
            ? "preserved"
            : row.state === "QUARANTINED"
              ? "materialization_failed"
              : row.operator_release_quarantine_name !== null
                ? "release_retry"
                : "no_drain_proof",
        jobId: row.job_id,
        jobState: row.job_state,
        repositoryId: row.repository_id,
        pullRequestNumber: row.pull_request_number,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }));
  }

  /**
   * The operator's release stands in for the drain proof no automatic path can
   * obtain for a held record. It still requires that this exact claim no longer
   * runs and that no recovery action of the owner is unresolved; the caller
   * then reclaims through the same marker-verified quarantine path.
   */
  claimOperatorRelease(
    workspaceRoot: string,
    checkoutName: string,
    expectedQuarantineName?: string,
  ): OperatorReleaseClaim {
    return this.database.transaction((): OperatorReleaseClaim => {
      const row = this.database.sqlite
        .query<
          {
            state: ControllerWorktreeCustodyState;
            held: number;
            owner_running: number;
            recovery_live: number;
            quarantine_name: string | null;
            head_sha: string;
            base_sha: string;
            marker_digest: string;
          },
          [string, string]
        >(
          `SELECT custody.state, ${heldCondition} AS held,
             -- A record migrated before claim tokens has no claim provenance: any running owner job may be its owner.
             (job.state = 'RUNNING' AND (custody.claim_token = '' OR job.claim_token IS custody.claim_token)) AS owner_running,
             EXISTS(SELECT 1 FROM action_reservations action
               WHERE action.owner_job_id = custody.job_id AND action.owner_job_epoch IS custody.evidence_epoch
                 AND action.state IN ('PENDING','DEFERRED','RESERVED','POST_FENCED','AMBIGUOUS','RECONCILING')) AS recovery_live,
             custody.quarantine_name, custody.head_sha, custody.base_sha, custody.marker_digest
           FROM controller_worktree_custody_v1 custody JOIN review_jobs job ON job.id = custody.job_id
           WHERE custody.workspace_root = ? AND custody.checkout_name = ?`,
        )
        .get(workspaceRoot, checkoutName);
      if (!row) return { kind: "not_found" };
      if (expectedQuarantineName !== undefined && row.quarantine_name !== expectedQuarantineName)
        return { kind: "changed" };
      if (row.held !== 1) return { kind: "not_held" };
      if (row.owner_running === 1) return { kind: "owner_running" };
      if (row.recovery_live === 1) return { kind: "recovery_live" };

      // Resume without replacing the grant or adding provenance to an existing REAPING row.
      if (row.state === "REAPING" && row.quarantine_name === null) return { kind: "changed" };
      const quarantineName = row.quarantine_name ?? `.reaping-${checkoutName}-${randomUUID()}`;
      if (row.state !== "REAPING") {
        const changed = this.database.sqlite
          .query(
            `UPDATE controller_worktree_custody_v1
             SET state = 'REAPING', quarantine_name = ?, operator_release_quarantine_name = ?, updated_at = ?
             WHERE workspace_root = ? AND checkout_name = ? AND state = ? AND quarantine_name IS ?`,
          )
          .run(
            quarantineName,
            quarantineName,
            new Date().toISOString(),
            workspaceRoot,
            checkoutName,
            row.state,
            row.quarantine_name,
          ).changes;
        if (changed !== 1) return { kind: "changed" };
      }
      return {
        kind: "authorized",
        reclaim: {
          workspaceRoot,
          checkoutName,
          quarantineName,
          headSha: row.head_sha,
          baseSha: row.base_sha,
          markerDigest: row.marker_digest,
        },
      };
    });
  }
}
