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

export interface IncompleteControllerWorktreeCustody {
  readonly checkoutName: string;
  readonly state: "MATERIALIZING" | "QUARANTINED" | "NEVER_MATERIALIZED";
}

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

  reserve(identity: ControllerWorktreeCustodyIdentity): "new" | "reserved" | "materialized" {
    return this.database.transaction(() => {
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
        if (sameIdentity(row, identity) && (row.state === "RESERVED" || row.state === "MATERIALIZED"))
          return row.state === "MATERIALIZED" ? "materialized" : "reserved";
        if (
          sameIdentity({ ...row, claimToken: identity.claimToken }, identity) &&
          (row.state === "RESERVED" || row.state === "MATERIALIZED")
        ) {
          this.database.sqlite
            .query(
              "UPDATE controller_worktree_custody_v1 SET claim_token = ?, updated_at = ? WHERE workspace_root = ? AND checkout_name = ? AND state IN ('RESERVED', 'MATERIALIZED')",
            )
            .run(identity.claimToken, new Date().toISOString(), identity.workspaceRoot, identity.checkoutName);
          return row.state === "MATERIALIZED" ? "materialized" : "reserved";
        }
        throw new Error("controller worktree custody identity is already occupied");
      }
      const reapingCollision = this.database.sqlite
        .query<{ checkout_name: string }, [string, string]>(
          "SELECT checkout_name FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND quarantine_name = ?",
        )
        .get(identity.workspaceRoot, identity.checkoutName);
      if (reapingCollision) throw new Error("controller worktree custody identity is already occupied");
      const timestamp = new Date().toISOString();
      this.database.sqlite
        .query(
          `INSERT INTO controller_worktree_custody_v1
           (workspace_root, checkout_name, job_id, repository_id, pull_request_number, head_sha, base_sha, marker_digest, claim_token, evidence_epoch, state, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RESERVED', ?, ?)`,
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
      return "new";
    });
  }

  /** An occupied name never becomes reclaimable through a fresh reservation or a creation collision. */
  preserveOccupied(identity: ControllerWorktreeCustodyIdentity): boolean {
    return (
      this.database.sqlite
        .query(
          `UPDATE controller_worktree_custody_v1 SET state = 'PRESERVED', updated_at = ?
           WHERE workspace_root = ? AND checkout_name = ? AND job_id = ? AND repository_id = ?
             AND pull_request_number = ? AND lower(head_sha) = lower(?) AND lower(base_sha) = lower(?)
             AND marker_digest = ? AND claim_token = ? AND evidence_epoch IS ?
             AND state IN ('RESERVED', 'MATERIALIZING')`,
        )
        .run(
          new Date().toISOString(),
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
        ).changes === 1
    );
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
    return this.claim(identity.workspaceRoot, identity.checkoutName, identity);
  }

  claimTerminalCleanup(workspaceRoot: string, checkoutName: string): AuthorizedControllerWorktreeReclaim | undefined {
    return this.claim(workspaceRoot, checkoutName);
  }

  claimReapingCleanup(workspaceRoot: string, pathName: string): AuthorizedControllerWorktreeReclaim | undefined {
    const rows = this.database.sqlite
      .query<
        {
          checkout_name: string;
          quarantine_name: string | null;
          head_sha: string;
          base_sha: string;
          marker_digest: string;
        },
        [string, string, string, string, string]
      >(
        `SELECT custody.checkout_name, custody.quarantine_name, custody.head_sha, custody.base_sha, custody.marker_digest
         FROM controller_worktree_custody_v1 custody
         WHERE custody.workspace_root = ? AND custody.state = 'REAPING'
           AND (custody.checkout_name = ? OR custody.quarantine_name = ?)
           AND NOT EXISTS (SELECT 1 FROM controller_worktree_custody_v1 other
             WHERE other.workspace_root = custody.workspace_root
               AND (other.checkout_name = ? OR other.quarantine_name = ?)
               AND other.checkout_name <> custody.checkout_name)
           AND NOT EXISTS (SELECT 1 FROM action_reservations action
             JOIN review_publication_intents intent ON intent.id = action.publication_intent_id
             WHERE ((action.owner_job_id = custody.job_id AND action.owner_job_epoch IS custody.evidence_epoch)
               OR (intent.repository_id = custody.repository_id AND intent.pull_request_number = custody.pull_request_number
                 AND lower(intent.head_sha) = lower(custody.head_sha) AND lower(intent.base_sha) = lower(custody.base_sha)
                 AND intent.evidence_epoch IS custody.evidence_epoch))
               AND action.state IN ('PENDING','DEFERRED','RESERVED','POST_FENCED','AMBIGUOUS','RECONCILING'))`,
      )
      .all(workspaceRoot, pathName, pathName, pathName, pathName);
    // A checkout may share a path name with another row's quarantine.
    const row = rows[0];
    if (rows.length !== 1 || !row?.quarantine_name) return undefined;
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
        `SELECT custody.checkout_name, custody.quarantine_name, custody.head_sha, custody.base_sha, custody.marker_digest
         FROM controller_worktree_custody_v1 custody
         WHERE custody.workspace_root = ? AND custody.state = 'REAPING' AND custody.quarantine_name IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM controller_worktree_custody_v1 other
             WHERE other.workspace_root = custody.workspace_root
               AND (other.checkout_name = custody.quarantine_name OR other.quarantine_name = custody.quarantine_name)
               AND other.checkout_name <> custody.checkout_name)
           AND NOT EXISTS (SELECT 1 FROM action_reservations action
             JOIN review_publication_intents intent ON intent.id = action.publication_intent_id
             WHERE ((action.owner_job_id = custody.job_id AND action.owner_job_epoch IS custody.evidence_epoch)
               OR (intent.repository_id = custody.repository_id AND intent.pull_request_number = custody.pull_request_number
                 AND lower(intent.head_sha) = lower(custody.head_sha) AND lower(intent.base_sha) = lower(custody.base_sha)
                 AND intent.evidence_epoch IS custody.evidence_epoch))
               AND action.state IN ('PENDING','DEFERRED','RESERVED','POST_FENCED','AMBIGUOUS','RECONCILING'))`,
      )
      .all(workspaceRoot)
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
         WHERE custody.workspace_root = ? AND custody.state = 'MATERIALIZED'
           AND job.state IN ('COMPLETED', 'FAILED', 'CANCELLED')
           AND NOT EXISTS (SELECT 1 FROM action_reservations action
             JOIN review_publication_intents intent ON intent.id = action.publication_intent_id
             WHERE ((action.owner_job_id = custody.job_id AND action.owner_job_epoch IS custody.evidence_epoch)
               OR (intent.repository_id = custody.repository_id AND intent.pull_request_number = custody.pull_request_number
                 AND lower(intent.head_sha) = lower(custody.head_sha) AND lower(intent.base_sha) = lower(custody.base_sha)
                 AND intent.evidence_epoch IS custody.evidence_epoch))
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

  private claim(
    workspaceRoot: string,
    checkoutName: string,
    owner?: ControllerWorktreeCustodyIdentity,
  ): AuthorizedControllerWorktreeReclaim | undefined {
    return this.database.transaction(() => {
      const row = this.database.sqlite
        .query<
          {
            job_id: string;
            repository_id: string;
            pull_request_number: number;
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
          `SELECT custody.job_id, custody.repository_id, custody.pull_request_number, custody.evidence_epoch, custody.state, custody.head_sha, custody.base_sha, custody.marker_digest, custody.claim_token AS custody_claim_token, job.claim_token AS live_claim_token, job.state AS job_state,
            EXISTS(SELECT 1 FROM action_reservations action
              JOIN review_publication_intents intent ON intent.id = action.publication_intent_id
              WHERE ((action.owner_job_id = custody.job_id AND action.owner_job_epoch IS custody.evidence_epoch)
                OR (intent.repository_id = custody.repository_id AND intent.pull_request_number = custody.pull_request_number
                  AND lower(intent.head_sha) = lower(custody.head_sha) AND lower(intent.base_sha) = lower(custody.base_sha)
                  AND intent.evidence_epoch IS custody.evidence_epoch))
                AND action.state IN ('PENDING','DEFERRED','RESERVED','POST_FENCED','AMBIGUOUS','RECONCILING')) AS recovery_live
           FROM controller_worktree_custody_v1 custody JOIN review_jobs job ON job.id = custody.job_id
           WHERE custody.workspace_root = ? AND custody.checkout_name = ?`,
        )
        .get(workspaceRoot, checkoutName);
      if (!row || row.recovery_live !== 0) return undefined;
      const ownerAuthorized =
        owner !== undefined &&
        owner.workspaceRoot === workspaceRoot &&
        owner.checkoutName === checkoutName &&
        row.job_id === owner.jobId &&
        row.repository_id === owner.repositoryId &&
        row.pull_request_number === owner.pullRequestNumber &&
        row.head_sha.toLowerCase() === owner.headSha.toLowerCase() &&
        row.base_sha.toLowerCase() === owner.baseSha.toLowerCase() &&
        row.marker_digest === owner.markerDigest &&
        row.evidence_epoch === (owner.evidenceEpoch ?? null) &&
        row.custody_claim_token === owner.claimToken &&
        row.live_claim_token === owner.claimToken &&
        row.job_state === "RUNNING";
      const terminalAuthorized = owner === undefined && ["COMPLETED", "FAILED", "CANCELLED"].includes(row.job_state);
      if (!ownerAuthorized && !terminalAuthorized) return undefined;
      if (
        this.database.sqlite
          .query<{ checkout_name: string }, [string, string, string]>(
            "SELECT checkout_name FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND quarantine_name = ? AND checkout_name <> ?",
          )
          .get(workspaceRoot, checkoutName, checkoutName)
      )
        return undefined;
      if (row.state !== "MATERIALIZED") return undefined;
      const quarantineName = `.reaping-${checkoutName}-${randomUUID()}`;
      if (
        this.database.sqlite
          .query<{ checkout_name: string }, [string, string]>(
            "SELECT checkout_name FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
          )
          .get(workspaceRoot, quarantineName)
      )
        return undefined;
      const changed = this.database.sqlite
        .query(
          `UPDATE controller_worktree_custody_v1
           SET state = 'REAPING', quarantine_name = ?, updated_at = ?
           WHERE workspace_root = ? AND checkout_name = ? AND state = 'MATERIALIZED'`,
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

  markReclaimed(workspaceRoot: string, checkoutName: string, quarantineName: string): boolean {
    if (typeof workspaceRoot !== "string" || typeof checkoutName !== "string" || typeof quarantineName !== "string")
      throw new TypeError("controller worktree reclaim identity is invalid");
    const timestamp = new Date().toISOString();
    return (
      this.database.sqlite
        .query(
          `UPDATE controller_worktree_custody_v1
         SET state = 'RECLAIMED', updated_at = ?, reclaimed_at = ?
         WHERE workspace_root = ? AND checkout_name = ? AND quarantine_name = ? AND state = 'REAPING'`,
        )
        .run(timestamp, timestamp, workspaceRoot, checkoutName, quarantineName).changes === 1
    );
  }

  markPreserved(workspaceRoot: string, checkoutName: string, quarantineName: string): boolean {
    return (
      this.database.sqlite
        .query(
          "UPDATE controller_worktree_custody_v1 SET state = 'PRESERVED', updated_at = ? WHERE workspace_root = ? AND checkout_name = ? AND quarantine_name = ? AND state = 'REAPING'",
        )
        .run(new Date().toISOString(), workspaceRoot, checkoutName, quarantineName).changes === 1
    );
  }
}
