import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { sha256Hex } from "../contracts/canonical.js";
import type { ReviewAgentAttempt } from "./review-agent-journal.js";
import {
  agentWorktreeMarker,
  parseReviewAgentMessage,
  type ReviewWorktreeCustodyMessage,
  type ReviewWorktreeReleaseAck,
  type ReviewWorktreeReleaseMessage,
  reviewAgentResultDigest,
  reviewAttemptDescriptorDigest,
} from "./review-agent-protocol.js";
import { finalizeReviewDiagnosticsForCleanup, matchesPendingReviewDiagnostic } from "./review-diagnostic-store.js";
import { type SourceObservation, sourceOutcomeOf, sourcePhaseEnd, sourcePhaseStart } from "./source-observations.js";

export const agentWorktreeMarkerName = ".parang-agent-custody-v1";
interface Row {
  attempt_id: string;
  descriptor_digest: string;
  environment_id: string;
  workspace_root: string;
  evidence_root: string;
  checkout_name: string;
  marker_digest: string;
  custody_disposition: "normal_success" | "operator_hold" | null;
  result_digest: string | null;
  quarantine_name: string | null;
  release_request_id: string | null;
  state: "HELD" | "RELEASING" | "RECLAIMED";
}
function absent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
function privateDirectory(path: string): void {
  const stat = lstatSync(path);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0 ||
    realpathSync(path) !== path
  )
    throw new Error("Agent custody directory must be private, owned, and free of symlinks");
}
function ownedDirectory(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.())
    throw new Error("Agent checkout must be an owned nonsymlink directory");
}

/** Host-local ownership ledger. No deletion target is taken from a wire request. */
export class AgentWorktreeCustody {
  private readonly sqlite: Database;
  private readonly runtimeRoot: string;
  private readonly workspaceRoot: string;
  private releaseQueue: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly options: {
      readonly runtimeRoot: string;
      readonly workspaceRoot?: string;
      readonly environmentId: string;
      readonly agentIncarnation: string;
      /**
       * Opt-in benchmark observation (#382): each release is timed as `reclaim` after it leaves the
       * release queue; `reclaimed`/`gone` is `ok`, `refused` is `bypassed`. Production never passes it.
       */
      readonly observation?: SourceObservation;
    },
  ) {
    this.runtimeRoot = resolve(options.runtimeRoot);
    privateDirectory(this.runtimeRoot);
    this.workspaceRoot = resolve(options.workspaceRoot ?? join(this.runtimeRoot, "workspaces"));
    mkdirSync(this.workspaceRoot, { recursive: true, mode: 0o700 });
    privateDirectory(this.workspaceRoot);
    mkdirSync(join(this.runtimeRoot, "evidence"), { mode: 0o700, recursive: true });
    privateDirectory(join(this.runtimeRoot, "evidence"));
    const path = join(this.runtimeRoot, "worktree-custody.sqlite");
    try {
      closeSync(
        openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600),
      );
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      try {
        const stat = lstatSync(`${path}${suffix}`);
        if (
          !stat.isFile() ||
          stat.isSymbolicLink() ||
          stat.nlink !== 1 ||
          stat.uid !== process.getuid?.() ||
          (stat.mode & 0o077) !== 0
        )
          throw new Error("Agent custody database must be a private owned regular file");
      } catch (error) {
        if (!suffix || !absent(error)) throw error;
      }
    }
    this.sqlite = new Database(path, { create: false, readwrite: true, strict: true });
    this.sqlite.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS worktrees (
        attempt_id TEXT PRIMARY KEY, descriptor_digest TEXT NOT NULL, environment_id TEXT NOT NULL,
        workspace_root TEXT NOT NULL, evidence_root TEXT NOT NULL, checkout_name TEXT NOT NULL, marker_digest TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('HELD','RELEASING','RECLAIMED')),
        quarantine_name TEXT, release_request_id TEXT,
        custody_disposition TEXT CHECK(custody_disposition IN ('normal_success','operator_hold')),
        result_digest TEXT
      );
      CREATE TABLE IF NOT EXISTS releases (
        request_id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL, descriptor_digest TEXT NOT NULL,
        environment_id TEXT NOT NULL, marker_digest TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK(outcome IN ('reclaimed','gone','refused')), drained INTEGER NOT NULL
      );`);
    const columns = this.sqlite.query<{ name: string }, []>("PRAGMA table_info(worktrees)").all();
    if (!columns.some((column) => column.name === "custody_disposition"))
      this.sqlite.exec(
        "ALTER TABLE worktrees ADD COLUMN custody_disposition TEXT CHECK(custody_disposition IN ('normal_success','operator_hold'))",
      );
    if (!columns.some((column) => column.name === "result_digest"))
      this.sqlite.exec("ALTER TABLE worktrees ADD COLUMN result_digest TEXT");
  }
  private row(attemptId: string): Row | null {
    return this.sqlite.query<Row, [string]>("SELECT * FROM worktrees WHERE attempt_id=?").get(attemptId);
  }
  private matches(attempt: ReviewAgentAttempt): boolean {
    return (
      attempt.descriptor.environmentId === this.options.environmentId &&
      /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(attempt.descriptor.attemptId) &&
      attempt.descriptor.attemptId !== "." &&
      attempt.descriptor.attemptId !== ".." &&
      reviewAttemptDescriptorDigest(attempt.descriptor) === attempt.descriptorDigest
    );
  }
  getCustody(
    attempt: ReviewAgentAttempt,
    custodyDisposition: "normal_success" | "operator_hold" = "normal_success",
  ): ReviewWorktreeCustodyMessage | null {
    if (!this.matches(attempt)) throw new Error("Custody attempt identity mismatch");
    let row = this.row(attempt.descriptor.attemptId);
    if (
      row &&
      (row.environment_id !== this.options.environmentId || row.descriptor_digest !== attempt.descriptorDigest)
    )
      throw new Error("Custody attempt identity changed");
    if (!row) {
      try {
        lstatSync(join(this.workspaceRoot, attempt.descriptor.attemptId));
      } catch (error) {
        if (absent(error)) return null;
        throw error;
      }
      const marker = agentWorktreeMarker(
        this.options.environmentId,
        attempt.descriptor.attemptId,
        attempt.descriptorDigest,
      );
      this.sqlite
        .query(
          "INSERT INTO worktrees(attempt_id,descriptor_digest,environment_id,workspace_root,evidence_root,checkout_name,marker_digest,state,custody_disposition) VALUES (?,?,?,?,?,?,?,'HELD',?)",
        )
        .run(
          attempt.descriptor.attemptId,
          attempt.descriptorDigest,
          this.options.environmentId,
          this.workspaceRoot,
          join(this.runtimeRoot, "evidence"),
          attempt.descriptor.attemptId,
          sha256Hex(marker),
          custodyDisposition,
        );
      row = this.row(attempt.descriptor.attemptId)!;
    }
    if (row.state === "RECLAIMED") return null;
    if (attempt.result?.category === "analysis_completed") {
      const digest = reviewAgentResultDigest(attempt.result);
      if (digest !== attempt.resultDigest || (row.result_digest !== null && row.result_digest !== digest))
        throw new Error("Custody successful result identity changed");
      if (row.result_digest === null) {
        this.sqlite.query("UPDATE worktrees SET result_digest=? WHERE attempt_id=?").run(digest, row.attempt_id);
        row = this.row(row.attempt_id)!;
      }
    }
    return {
      version: 1,
      type: "worktree_custody",
      environmentId: row.environment_id,
      agentIncarnation: this.options.agentIncarnation,
      attemptId: row.attempt_id,
      descriptorDigest: row.descriptor_digest,
      markerDigest: row.marker_digest,
      workspaceRoot: row.workspace_root,
      checkoutName: row.checkout_name,
      drained: this.drained(attempt),
      // This immutable policy is not success or deletion proof. The controller
      // must validate the exact successful result receipt before automatic release.
      // NULL belongs to legacy custody and must never be silently promoted.
      ...(row.custody_disposition === null ? {} : { custodyDisposition: row.custody_disposition }),
      ...(row.result_digest === null ? {} : { resultDigest: row.result_digest }),
    };
  }
  private drained(attempt: ReviewAgentAttempt): boolean {
    if (attempt.state !== "drained") return false;
    const path = join(this.runtimeRoot, "supervisors.sqlite");
    let ledger: Database | undefined;
    try {
      const stat = lstatSync(path);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.nlink !== 1 ||
        stat.uid !== process.getuid?.() ||
        (stat.mode & 0o077) !== 0
      )
        return false;
      ledger = new Database(path, { readonly: true, strict: true });
      return (
        ledger
          .query<{ count: number }, [string]>(
            "SELECT count(*) AS count FROM controller_worktree_executions_v1 WHERE attempt_id=? AND state NOT IN ('DRAINED','NOT_STARTED')",
          )
          .get(attempt.descriptor.attemptId)!.count === 0
      );
    } catch {
      return false;
    } finally {
      ledger?.close();
    }
  }
  private markerMatches(path: string, row: Row): boolean {
    let fd: number | undefined;
    try {
      ownedDirectory(path);
      ownedDirectory(join(path, ".git"));
      fd = openSync(
        join(path, ".git", agentWorktreeMarkerName),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || stat.size > 4096) return false;
      const marker = readFileSync(fd, "utf8");
      return (
        marker === agentWorktreeMarker(row.environment_id, row.attempt_id, row.descriptor_digest) &&
        sha256Hex(marker) === row.marker_digest
      );
    } catch {
      return false;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  /** Finalize a pending diagnostic only for this exact HELD checkout; never release or delete custody. */
  finalizeRecoveredDiagnostics(attempt: ReviewAgentAttempt): void {
    if (!this.matches(attempt)) return;
    const row = this.row(attempt.descriptor.attemptId);
    if (
      !row ||
      row.state !== "HELD" ||
      row.environment_id !== this.options.environmentId ||
      row.descriptor_digest !== attempt.descriptorDigest ||
      row.workspace_root !== this.workspaceRoot ||
      row.evidence_root !== join(this.runtimeRoot, "evidence") ||
      row.checkout_name !== attempt.descriptor.attemptId
    )
      return;
    try {
      privateDirectory(row.workspace_root);
      if (!this.markerMatches(join(row.workspace_root, row.checkout_name), row)) return;
    } catch {
      return;
    }
    const { descriptor } = attempt;
    if (
      !matchesPendingReviewDiagnostic({
        workspaceRoot: row.workspace_root,
        checkoutName: row.checkout_name,
        jobId: descriptor.jobId,
        attemptId: descriptor.attemptId,
        headSha: descriptor.headSha,
        baseSha: descriptor.baseSha,
      })
    )
      return;
    finalizeReviewDiagnosticsForCleanup(row.workspace_root, row.checkout_name);
  }
  release(request: ReviewWorktreeReleaseMessage, attempt: ReviewAgentAttempt): Promise<ReviewWorktreeReleaseAck> {
    const result = this.releaseQueue.then(() => this.observedRelease(request, attempt));
    this.releaseQueue = result.catch(() => {});
    return result;
  }
  private async observedRelease(
    request: ReviewWorktreeReleaseMessage,
    attempt: ReviewAgentAttempt,
  ): Promise<ReviewWorktreeReleaseAck> {
    const { observation } = this.options;
    const start = sourcePhaseStart(observation);
    if (start === undefined) return this.releaseOwned(request, attempt);
    try {
      const ack = await this.releaseOwned(request, attempt);
      sourcePhaseEnd(observation, "reclaim", ack.outcome === "refused" ? "bypassed" : "ok", start);
      return ack;
    } catch (error) {
      sourcePhaseEnd(observation, "reclaim", sourceOutcomeOf(error), start);
      throw error;
    }
  }
  private async releaseOwned(
    request: ReviewWorktreeReleaseMessage,
    attempt: ReviewAgentAttempt,
  ): Promise<ReviewWorktreeReleaseAck> {
    parseReviewAgentMessage(request);
    const ack = (outcome: ReviewWorktreeReleaseAck["outcome"], drained: boolean): ReviewWorktreeReleaseAck => ({
      ...request,
      type: "worktree_release_ack",
      outcome,
      drained,
    });
    if (
      !this.matches(attempt) ||
      request.environmentId !== this.options.environmentId ||
      request.agentIncarnation !== this.options.agentIncarnation ||
      request.attemptId !== attempt.descriptor.attemptId ||
      request.descriptorDigest !== attempt.descriptorDigest
    )
      return ack("refused", false);
    const row = this.row(request.attemptId);
    if (
      !row ||
      row.environment_id !== request.environmentId ||
      row.descriptor_digest !== request.descriptorDigest ||
      row.marker_digest !== request.markerDigest
    )
      return ack("refused", false);
    const prior = this.sqlite
      .query<
        {
          attempt_id: string;
          descriptor_digest: string;
          environment_id: string;
          marker_digest: string;
          outcome: ReviewWorktreeReleaseAck["outcome"];
          drained: number;
        },
        [string]
      >("SELECT * FROM releases WHERE request_id=?")
      .get(request.requestId);
    if (prior)
      return prior.attempt_id === request.attemptId &&
        prior.descriptor_digest === request.descriptorDigest &&
        prior.environment_id === request.environmentId &&
        prior.marker_digest === request.markerDigest
        ? ack(prior.outcome, prior.drained === 1)
        : ack("refused", false);
    const drained = this.drained(attempt);
    const finish = (outcome: ReviewWorktreeReleaseAck["outcome"]): ReviewWorktreeReleaseAck => {
      this.sqlite
        .transaction(() => {
          this.sqlite
            .query("INSERT INTO releases VALUES (?,?,?,?,?,?,?)")
            .run(
              request.requestId,
              row.attempt_id,
              row.descriptor_digest,
              row.environment_id,
              row.marker_digest,
              outcome,
              Number(drained),
            );
          if (outcome !== "refused")
            this.sqlite.query("UPDATE worktrees SET state='RECLAIMED' WHERE attempt_id=?").run(row.attempt_id);
        })
        .immediate();
      return ack(outcome, drained);
    };
    if (
      !drained ||
      row.state === "RECLAIMED" ||
      (row.release_request_id !== null && row.release_request_id !== request.requestId)
    )
      return finish("refused");
    try {
      privateDirectory(row.workspace_root);
    } catch {
      return finish("refused");
    }
    const checkout = join(row.workspace_root, row.checkout_name);
    let quarantineName = row.quarantine_name;
    if (row.state === "HELD") {
      if (!this.markerMatches(checkout, row)) return finish("refused");
      quarantineName = `.parang-release-${randomUUID()}`;
      // Durable authorization precedes rename/delete. A crash after deletion can
      // complete the same request without treating an arbitrary missing path as proof.
      this.sqlite
        .query("UPDATE worktrees SET state='RELEASING',quarantine_name=?,release_request_id=? WHERE attempt_id=?")
        .run(quarantineName, request.requestId, row.attempt_id);
    }
    if (!quarantineName || !/^\.parang-release-[a-f0-9-]{36}$/.test(quarantineName)) return finish("refused");
    const quarantine = join(row.workspace_root, quarantineName);
    let hasQuarantine = false;
    try {
      lstatSync(quarantine);
      hasQuarantine = true;
    } catch (error) {
      if (!absent(error)) throw error;
    }
    let workspaceAlreadyGone = false;
    if (!hasQuarantine) {
      try {
        lstatSync(checkout);
      } catch (error) {
        if (absent(error)) workspaceAlreadyGone = true;
        else throw error;
      }
      if (!workspaceAlreadyGone) {
        if (!this.markerMatches(checkout, row)) return finish("refused");
        renameSync(checkout, quarantine);
      }
    }
    if (!workspaceAlreadyGone) {
      if (!this.markerMatches(quarantine, row)) return finish("refused");
      await rm(quarantine, { recursive: true, force: false });
    }
    // RELEASING authorizes both deletions. A restart between them must finish
    // this same request, never infer authorization from an arbitrary absent path.
    if (row.evidence_root !== join(this.runtimeRoot, "evidence"))
      throw new Error("Retained evidence root identity changed");
    privateDirectory(row.evidence_root);
    const evidence = join(row.evidence_root, row.checkout_name);
    let hasEvidence = false;
    try {
      ownedDirectory(evidence);
      hasEvidence = true;
    } catch (error) {
      if (!absent(error)) throw error;
    }
    if (hasEvidence) await rm(evidence, { recursive: true, force: false });
    finalizeReviewDiagnosticsForCleanup(row.workspace_root, row.checkout_name);
    const diagnosticsRoot = join(this.runtimeRoot, "diagnostics");
    let hasDiagnostics = false;
    try {
      privateDirectory(diagnosticsRoot);
      hasDiagnostics = true;
    } catch (error) {
      if (!absent(error)) throw error;
    }
    if (hasDiagnostics) await rm(join(diagnosticsRoot, `${row.attempt_id}.analysis.json`), { force: true });
    return finish(workspaceAlreadyGone ? "gone" : "reclaimed");
  }
  close(): void {
    this.sqlite.close();
  }
}
