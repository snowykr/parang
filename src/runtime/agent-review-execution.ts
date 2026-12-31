import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, openSync, statfsSync, writeFileSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { canonicalizeJson, sha256Hex } from "../contracts/canonical.js";
import type { CommandRunner } from "../github-user/types.js";
import { nativeAnalysisDigest, parseNativeReviewAnalysis, ReviewResultError } from "../review/analysis.js";
import { clearComputeSourceCache, prepareDirectComputeSource } from "./compute-source-cache.js";
import {
  CheckoutPolicyBlockedError,
  DEFAULT_GJC_REVIEW_POLICY_MODE,
  GjcReviewSessionExitError,
  runGjcReviewSession,
} from "./gjc-review-session.js";
import {
  CommandExecutionError,
  CommandNotStartedError,
  createSupervisedCommandRunner,
  DrainedReviewAbortError,
} from "./production-command.js";
import {
  ExecutionAuthorizationExpired,
  OperatorRequeueAbort,
  type ReviewAgentAttempt,
  type ReviewAgentDrainProof,
} from "./review-agent-journal.js";
import {
  expiredWithoutAnalysisResult,
  parseReviewAgentDrainReceipt,
  parseReviewAgentMessage,
  type ReviewAgentCancelUnknownIdentity,
  type ReviewAgentDrainReceipt,
  type ReviewAgentResult,
  type ReviewAttemptDescriptor,
  type ReviewProgressStatus,
  reviewAttemptDescriptorDigest,
  reviewResultRejectionDiagnostic,
} from "./review-agent-protocol.js";
import { createReviewDiagnosticStore } from "./review-diagnostic-store.js";
import { linkReviewObjectFiles, type ReviewObjectGit } from "./review-object-transfer.js";

import { fetchReviewSource } from "./review-source-fetch.js";
import { observeSourceEvent, observeSourcePhase, type SourceObservation } from "./source-observations.js";

export interface AgentReviewExecutionInput {
  readonly descriptor: ReviewAttemptDescriptor;
  readonly signal: AbortSignal;
  /** Absolute host execution deadline in Unix milliseconds when the caller owns it. */
  readonly deadlineAt?: number;
  /** Synchronously journal the classified result before return or diagnostic cleanup. */
  readonly retainResult?: (result: ReviewAgentResult) => void;
  /** Commit attributable operator cancellation after native custody has drained. */
  readonly retainOperatorStopped?: (proof: ReviewAgentDrainProof) => void;
  /** Exact-attempt host progress checker registration/cleanup; synchronous and side-effect free. */
  readonly registerProgressCheck?: (check: (() => ReviewProgressStatus) | undefined) => void;
}
export interface AgentReviewExecutionOutput {
  readonly result: ReviewAgentResult | null;
  readonly drainProof: ReviewAgentDrainProof;
}
export type AgentReviewExecutor = (input: AgentReviewExecutionInput) => Promise<AgentReviewExecutionOutput>;

/** Proves which attempt owns a direct source directory. */
const sourceMarker = ".direct-owner";
/**
 * Source copies and checkouts share the disk with the journals, and a repository has no size limit.
 * A preparation starts only above the first limit. It and the checkout are stopped below the second,
 * so the journals always have room to write.
 *
 * A size limit or a reservation would refuse large repositories instead. Passing the last 1 GiB between two checks and
 * the drain (0.25 s and 0.4 s) needs more than 1.5 GiB/s, about 13 Gbit/s, from all downloads together. Four at once
 * measured about 9 MiB/s. Copies to and from the cache hold its lock, so only one runs at a time.
 */
const PREPARATION_START_FREE_BYTES = 2 * 1024 ** 3;
const SOURCE_STOP_FREE_BYTES = 1024 ** 3;
const DISK_CHECK_MS = 250;
/** Well within the lease of a preparation, whose hard deadline still ends it. */
const PREPARATION_RENEWAL_MS = 30_000;

/**
 * Materializes a verified direct source as the attempt's checkout: init, custody marker, object
 * links, exact refs and `git checkout`. Exported so the source benchmark (#382) runs this code
 * rather than a copy. `observation` times `link` and `checkout` only; production never passes it.
 */
export async function materializeVerifiedReviewCheckout(input: {
  readonly checkout: string;
  readonly sourceGitDir: string;
  readonly headSha: string;
  readonly baseSha: string;
  /** Written before the long steps: without it an interrupted checkout could never be released. */
  readonly custodyMarker: string;
  readonly runner: CommandRunner;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly git: ReviewObjectGit;
  /** True while the working tree is written; a failure then means the files do not fit this disk. */
  readonly onWritingFiles?: (writing: boolean) => void;
  readonly observation?: SourceObservation;
}): Promise<void> {
  const { checkout, observation } = input;
  await mkdir(checkout, { mode: 0o700 });
  const gitWithin = async (timeoutMs: number | null, ...args: string[]) => {
    const output = await input.runner({
      command: "git",
      args,
      cwd: checkout,
      env: input.environment,
      maxStdoutBytes: 65_536,
      maxStderrBytes: 65_536,
      timeoutMs,
    });
    if (output.exitCode !== 0) throw new Error("Verified source materialization failed");
  };
  const git = (...args: string[]) => gitWithin(60_000, ...args);
  await git("init", "--template=", `--object-format=${input.headSha.length === 64 ? "sha256" : "sha1"}`, ".");
  await writeFile(join(checkout, ".git", ".parang-agent-custody-v1"), input.custodyMarker, {
    mode: 0o600,
    flag: "wx",
  });
  await observeSourcePhase(observation, "link", () =>
    linkReviewObjectFiles(
      input.sourceGitDir,
      join(checkout, ".git"),
      input.git,
      undefined,
      "link",
      undefined,
      observation,
    ),
  );
  await git("update-ref", "refs/parang/head", input.headSha);
  await git("update-ref", "refs/parang/base", input.baseSha);
  // A large tree has no useful fixed limit. The attempt's own deadline ends it.
  input.onWritingFiles?.(true);
  await observeSourcePhase(observation, "checkout", () =>
    gitWithin(null, "checkout", "--detach", "--force", input.headSha),
  );
  input.onWritingFiles?.(false);
}
/** The resident owns this local ledger and the supervisor lock, never the SSH bridge. */
export function createAgentReviewExecutor(options: {
  runtimeRoot: string;
  agentId: string;
  workspaceRoot?: string;
  cacheRoot?: string;
  agentDir: string;
  approvedSourceHost?: string;
  lockFd: number;
  environment?: Readonly<Record<string, string | undefined>>;
  /** Free space on the file system of one directory. */
  freeBytes?: (root: string) => number;
  /**
   * Opt-in benchmark observation (#382), threaded to source preparation, fetch, materialization
   * and session setup of every attempt. Production never passes it.
   */
  observation?: SourceObservation;
}): {
  execute: AgentReviewExecutor;
  prepareDirectSource(descriptor: ReviewAttemptDescriptor, signal: AbortSignal, onProgress?: () => void): Promise<void>;
  discardPreparedSource(descriptor: ReviewAttemptDescriptor): Promise<void>;
  supervisorAlive(attemptId: string, descriptorDigest: string, agentIncarnation: string): boolean;
  recoverDrainProof(attempt: ReviewAgentAttempt): ReviewAgentDrainReceipt | null;
  recoverNoStartFence(attempt: ReviewAgentAttempt): ReviewAgentDrainReceipt | null;
  fenceRecoveredPreparation(
    attempt: ReviewAgentAttempt,
    currentIncarnation: string,
    enteredPreparation?: boolean,
  ): ReviewAgentDrainReceipt | null;
  fenceNoStart(attempt: ReviewAgentAttempt): ReviewAgentDrainReceipt | null;
  cancelUnknown(identity: ReviewAgentCancelUnknownIdentity): ReviewAgentDrainReceipt | null;
  operatorCancelUnknown(
    identity: ReviewAgentCancelUnknownIdentity,
    requireExisting?: boolean,
  ): ReviewAgentDrainReceipt | null;
  recoverOperatorUnknown(
    attemptId: string,
    descriptorDigest: string,
    environmentId: string,
  ): ReviewAgentDrainReceipt | null;
  close(): void;
} {
  const ledgerPath = join(options.runtimeRoot, "supervisors.sqlite");
  try {
    closeSync(
      openSync(ledgerPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    try {
      const stat = lstatSync(`${ledgerPath}${suffix}`);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.nlink !== 1 ||
        stat.uid !== process.getuid?.() ||
        (stat.mode & 0o077) !== 0
      )
        throw new Error("Supervisor ledger must be an existing private owned regular file");
    } catch (error) {
      if (!suffix || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const ledger = new Database(ledgerPath, { create: false, readwrite: true, strict: true });
  ledger.exec(
    "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS controller_worktree_executions_v1 (id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('OPEN','DRAINED','NOT_STARTED')));",
  );
  ledger.exec(`CREATE TABLE IF NOT EXISTS agent_execution_owners (
    attempt_id TEXT PRIMARY KEY, environment_id TEXT NOT NULL, agent_id TEXT NOT NULL,
    agent_incarnation TEXT NOT NULL, descriptor_digest TEXT NOT NULL
  ) STRICT;`);
  ledger.exec(`CREATE TABLE IF NOT EXISTS agent_execution_no_start_fences (
    attempt_id TEXT PRIMARY KEY REFERENCES agent_execution_owners(attempt_id)
  ) STRICT;`);
  ledger.exec(`CREATE TABLE IF NOT EXISTS agent_execution_unknown_fences (
    attempt_id TEXT PRIMARY KEY REFERENCES agent_execution_owners(attempt_id), receipt_json TEXT NOT NULL
  ) STRICT;`);
  ledger.exec(`CREATE TABLE IF NOT EXISTS agent_operator_unknown_fences (
    attempt_id TEXT PRIMARY KEY REFERENCES agent_execution_unknown_fences(attempt_id)
  ) STRICT;`);
  // Only the executor that first admitted this owner can positively close
  // launch admission. Reopening SQLite after a crash cannot recreate this capability.
  const originalOwners = new Set<string>();
  ledger.exec(`CREATE TABLE IF NOT EXISTS agent_direct_evidence (
    attempt_id TEXT PRIMARY KEY REFERENCES agent_execution_owners(attempt_id),
    nonce TEXT NOT NULL, native_started INTEGER NOT NULL DEFAULT 0,
    release_identity TEXT
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS direct_native_admission AFTER INSERT ON controller_worktree_executions_v1
  BEGIN UPDATE agent_direct_evidence SET native_started=1 WHERE attempt_id=NEW.attempt_id AND native_started=0; END;`);
  const discarding = new Set<string>();
  const live = new Map<string, { descriptorDigest: string; agentIncarnation: string; checks: Set<() => boolean> }>();
  const commandOwners = new Map<string, string>();
  const supervised = createSupervisedCommandRunner(options.lockFd, undefined, (request, alive) => {
    const attemptId = commandOwners.get(request.executionCustody?.executionId ?? "");
    if (attemptId) live.get(attemptId)?.checks.add(alive);
  });
  const environment = options.environment ?? process.env;
  /** Spread into instrumented calls; empty without an opt-in observation. */
  const observation = options.observation === undefined ? {} : { observation: options.observation };
  const cleanEnvironment: Record<string, string | undefined> = {
    PATH: environment.PATH ?? "/usr/bin:/bin",
    HOME: environment.HOME,
    LANG: "C.UTF-8",
    TMPDIR: environment.TMPDIR,
    SQLITE_TMPDIR: environment.SQLITE_TMPDIR,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: "/dev/null",
    GIT_CONFIG_KEY_1: "protocol.file.allow",
    GIT_CONFIG_VALUE_1: "never",
  };
  const sourceCache = {
    cacheRoot: options.cacheRoot ?? join(options.runtimeRoot, "source-cache"),
    hasDrainProof: () =>
      ledger
        .query<{ count: number }, []>(
          "SELECT count(*) AS count FROM controller_worktree_executions_v1 WHERE state NOT IN ('DRAINED','NOT_STARTED')",
        )
        .get()!.count === 0,
  };
  const freeBytesOf =
    options.freeBytes ??
    ((root: string) => {
      const disk = statfsSync(root);
      return disk.bavail * disk.bsize;
    });
  // Each of these may be a separate mount.
  const freeBytes = (): number =>
    Math.min(
      ...[
        options.runtimeRoot,
        join(options.runtimeRoot, "evidence"),
        options.workspaceRoot ?? join(options.runtimeRoot, "workspaces"),
        options.cacheRoot ?? options.runtimeRoot,
      ].map(freeBytesOf),
    );
  const requireFreeBytes = (minimum: number): void => {
    if (freeBytes() < minimum) throw new Error("Not enough free disk space for a review source");
  };
  /** Once started, aborts its signal when the disk is nearly full. The caller's own abort always passes through. */
  const diskGuard = (caller: AbortSignal) => {
    const full = new AbortController();
    const signal = AbortSignal.any([caller, full.signal]);
    let timer: ReturnType<typeof setInterval> | undefined;
    const check = () => {
      try {
        requireFreeBytes(SOURCE_STOP_FREE_BYTES);
      } catch (error) {
        full.abort(error);
      }
    };
    return {
      signal,
      start: () => {
        check();
        signal.throwIfAborted();
        timer = setInterval(check, DISK_CHECK_MS);
      },
      stop: () => clearInterval(timer),
      stopped: () => full.signal.aborted && signal.reason === full.signal.reason,
    };
  };
  const prepared = new Map<
    string,
    { descriptorDigest: string; evidence: Awaited<ReturnType<typeof prepareDirectComputeSource>> }
  >();
  const context = (
    descriptor: ReviewAttemptDescriptor,
    signal: AbortSignal,
    onProgress?: () => void,
    reserveSource = false,
  ) => {
    const descriptorDigest = reviewAttemptDescriptorDigest(descriptor);
    if (live.has(descriptor.attemptId) || discarding.has(descriptor.attemptId))
      throw new Error("Execution operation is still active");
    let originalOwner = false;
    let sourceNonce: string | undefined;
    ledger.exec("BEGIN IMMEDIATE");
    try {
      if (
        ledger.query("SELECT 1 FROM agent_execution_no_start_fences WHERE attempt_id=?").get(descriptor.attemptId) ||
        ledger
          .query("SELECT 1 FROM agent_direct_evidence WHERE attempt_id=? AND release_identity IS NOT NULL")
          .get(descriptor.attemptId)
      )
        throw new Error("Execution launch admission is closed");
      const owner = ledger
        .query<
          { environment_id: string; agent_id: string; agent_incarnation: string; descriptor_digest: string },
          [string]
        >("SELECT * FROM agent_execution_owners WHERE attempt_id=?")
        .get(descriptor.attemptId);
      if (owner) {
        if (
          owner.environment_id !== descriptor.environmentId ||
          owner.agent_id !== options.agentId ||
          owner.agent_incarnation !== descriptor.agentIncarnation ||
          owner.descriptor_digest !== descriptorDigest
        )
          throw new Error("Execution owner conflicts with original identity");
      } else {
        if (
          ledger
            .query("SELECT 1 FROM controller_worktree_executions_v1 WHERE attempt_id=? LIMIT 1")
            .get(descriptor.attemptId)
        )
          throw new Error("Cannot reconstruct missing original execution owner");
        ledger
          .query("INSERT INTO agent_execution_owners VALUES (?,?,?,?,?)")
          .run(
            descriptor.attemptId,
            descriptor.environmentId,
            options.agentId,
            descriptor.agentIncarnation,
            descriptorDigest,
          );
        originalOwner = true;
      }
      // Commit the reservation with its owner, so a crash never leaves an owner that recovery cannot close.
      if (reserveSource) {
        ledger
          .query("INSERT OR IGNORE INTO agent_direct_evidence(attempt_id,nonce) VALUES (?,?)")
          .run(descriptor.attemptId, randomUUID());
        sourceNonce = ledger
          .query<{ nonce: string }, [string]>("SELECT nonce FROM agent_direct_evidence WHERE attempt_id=?")
          .get(descriptor.attemptId)!.nonce;
      }
      ledger.exec("COMMIT");
    } catch (error) {
      ledger.exec("ROLLBACK");
      throw error;
    }
    if (originalOwner) originalOwners.add(descriptor.attemptId);
    live.set(descriptor.attemptId, {
      descriptorDigest,
      agentIncarnation: descriptor.agentIncarnation,
      checks: new Set(),
    });
    const runner: CommandRunner = async (request) => {
      if (ledger.query("SELECT 1 FROM agent_execution_no_start_fences WHERE attempt_id=?").get(descriptor.attemptId))
        throw new Error("Execution launch admission is closed");
      const id = `${descriptor.attemptId}:${randomUUID()}`;
      ledger.query("INSERT INTO controller_worktree_executions_v1 VALUES (?,?,'OPEN')").run(id, descriptor.attemptId);
      commandOwners.set(id, descriptor.attemptId);
      // Fetching or checking a large repository is one long command.
      const renewal =
        onProgress &&
        setInterval(() => {
          if (!signal.aborted && [...(live.get(descriptor.attemptId)?.checks ?? [])].some((alive) => alive()))
            onProgress();
        }, PREPARATION_RENEWAL_MS);
      try {
        const result = await supervised({
          ...request,
          signal,
          executionCustody: { databasePath: ledgerPath, executionId: id },
        });
        if (result.exitCode === 0 && !signal.aborted) onProgress?.();
        return result;
      } catch (error) {
        if (error instanceof CommandNotStartedError)
          ledger.query("UPDATE controller_worktree_executions_v1 SET state='NOT_STARTED' WHERE id=?").run(id);
        throw error;
      } finally {
        clearInterval(renewal);
        commandOwners.delete(id);
      }
    };
    const git = async (gitDir: string, ...args: string[]): Promise<string> => {
      const output = await runner({
        command: "git",
        args: [
          "--no-replace-objects",
          "-c",
          "protocol.allow=never",
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "core.fsmonitor=false",
          ...args,
        ],
        cwd: "/",
        env: {
          ...cleanEnvironment,
          HOME: "/dev/null",
          LC_ALL: "C",
          GIT_DIR: gitDir,
          GIT_NO_LAZY_FETCH: "1",
          GIT_OPTIONAL_LOCKS: "0",
        },
        // Checking a large repository has no useful fixed limit. The attempt's own deadline ends it.
        timeoutMs: null,
        maxStdoutBytes: 32 * 1_048_576,
        maxStderrBytes: 65_536,
      });
      if (output.exitCode !== 0) throw new Error("Immutable source verification failed");
      return output.stdout.trim();
    };
    return { runner, git, sourceNonce };
  };
  return {
    close: () => ledger.close(),
    discardPreparedSource: async (descriptor) => {
      const { attemptId } = descriptor;
      const source = prepared.get(attemptId);
      if (!source && !descriptor.sourceIdentity) return;
      const digest = reviewAttemptDescriptorDigest(descriptor);
      if (source && source.descriptorDigest !== digest) throw new Error("Prepared source cleanup identity mismatch");
      if (live.has(attemptId) || discarding.has(attemptId)) throw new Error("Execution operation is still active");
      discarding.add(attemptId);
      try {
        const directory = join(options.runtimeRoot, "evidence", attemptId);
        let release: { nonce: string; identity: string; quarantine: string; moved: boolean } | undefined;
        if (descriptor.sourceIdentity) {
          const owner = ledger
            .query<
              { nonce: string; native_started: number; release_identity: string | null },
              [string, string, string, string, string]
            >(`SELECT nonce,native_started,release_identity FROM agent_direct_evidence JOIN agent_execution_owners USING(attempt_id)
          WHERE attempt_id=? AND descriptor_digest=? AND agent_id=? AND environment_id=? AND agent_incarnation=?`)
            .get(attemptId, digest, options.agentId, descriptor.environmentId, descriptor.agentIncarnation);
          const inspect = async (path: string) => {
            try {
              const stat = await lstat(path, { bigint: true });
              if (!stat.isDirectory()) throw new Error("Prepared source cleanup identity mismatch");
              return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
              throw error;
            }
          };
          if (!owner) {
            if (!source && !(await inspect(directory))) return;
            throw new Error("Prepared source cleanup identity mismatch");
          }
          const quarantine = join(options.runtimeRoot, "evidence", `.discard-${owner.nonce}`);
          const moved = await inspect(quarantine);
          if (moved && moved !== owner.release_identity) throw new Error("Unowned direct source quarantine");
          const identity = moved ?? (await inspect(directory));
          if (!identity && owner.release_identity) {
            // Unlink finished before the previous owner finalized the release.
            ledger
              .query("DELETE FROM agent_direct_evidence WHERE attempt_id=? AND nonce=? AND release_identity=?")
              .run(attemptId, owner.nonce, owner.release_identity);
            prepared.delete(attemptId);
            return;
          }
          if (!identity && !source) return;
          if (!identity || (owner.release_identity && identity !== owner.release_identity))
            throw new Error("Prepared source cleanup identity mismatch");
          release = { nonce: owner.nonce, identity, quarantine, moved: !!moved };
          if (!moved) {
            const entries = await readdir(directory);
            let written = "";
            if (entries.includes(sourceMarker)) {
              const marker = join(directory, sourceMarker);
              const stat = await lstat(marker);
              if (!stat.isFile() || stat.nlink !== 1 || stat.size > owner.nonce.length)
                throw new Error("Prepared source cleanup identity mismatch");
              written = await readFile(marker, "utf8");
            }
            // A crash before the first command can leave the directory empty or its marker incomplete.
            const interrupted =
              owner.native_started === 0 &&
              entries.every((entry) => entry === sourceMarker) &&
              owner.nonce.startsWith(written);
            if (written !== owner.nonce && !interrupted) throw new Error("Prepared source cleanup identity mismatch");
          }
          if (
            !ledger
              .query(`SELECT 1 FROM controller_worktree_executions_v1 WHERE attempt_id=? AND state IN ('DRAINED','NOT_STARTED')
             UNION ALL SELECT 1 FROM agent_execution_no_start_fences WHERE attempt_id=? LIMIT 1`)
              .get(attemptId, attemptId)
          )
            throw new Error("Missing supervisor custody proof");
        }
        if (
          ledger
            .query<{ count: number }, [string]>(
              "SELECT count(*) AS count FROM controller_worktree_executions_v1 WHERE attempt_id=? AND state NOT IN ('DRAINED','NOT_STARTED')",
            )
            .get(descriptor.attemptId)!.count
        )
          throw new Error("Prepared source retains supervisor custody");
        try {
          await lstat(join(options.workspaceRoot ?? join(options.runtimeRoot, "workspaces"), descriptor.attemptId));
          throw new Error("Prepared source has checkout custody");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        if (release && !release.moved) {
          // Keep authorization outside the recursive deletion. A restart can
          // resume only the exact directory moved to this private quarantine.
          if (
            ledger
              .query("UPDATE agent_direct_evidence SET release_identity=? WHERE attempt_id=? AND nonce=?")
              .run(release.identity, attemptId, release.nonce).changes !== 1
          )
            throw new Error("Lost direct source reservation");
          await rename(directory, release.quarantine);
        }
        await rm(release?.quarantine ?? directory, { recursive: true });
        prepared.delete(attemptId);
        if (descriptor.sourceIdentity)
          ledger.query("DELETE FROM agent_direct_evidence WHERE attempt_id=?").run(attemptId);
      } finally {
        discarding.delete(attemptId);
      }
    },
    prepareDirectSource: async (descriptor, callerSignal, onProgress) => {
      callerSignal.throwIfAborted();
      const disk = diskGuard(callerSignal);
      const { signal } = disk;
      const descriptorDigest = reviewAttemptDescriptorDigest(descriptor);
      const identity = descriptor.sourceIdentity;
      const approvedHost = options.approvedSourceHost;
      const home = environment.HOME;
      // The resident has released queued provenance. Install the exact native
      // owner before preflight can reject, without starting any command.
      const { runner, git, sourceNonce } = context(descriptor, signal, onProgress, !prepared.has(descriptor.attemptId));
      try {
        if (!identity || !approvedHost || identity.host !== approvedHost || !home?.startsWith("/"))
          throw new Error("Direct review source is not configured for this host");
        const existing = prepared.get(descriptor.attemptId);
        if (existing) {
          if (existing.descriptorDigest !== descriptorDigest) throw new Error("Conflicting prepared source");
          return;
        }
        // The cache is optional, so it must not be what refuses a review.
        if (freeBytes() < PREPARATION_START_FREE_BYTES) {
          // Every cached seed is dropped for space; the preparation that follows starts cold.
          observeSourceEvent(options.observation, "bypass_space");
          await clearComputeSourceCache({ ...sourceCache, signal, ...observation }).catch(() =>
            signal.throwIfAborted(),
          );
          requireFreeBytes(PREPARATION_START_FREE_BYTES);
        }
        disk.start();
        const evidence = await prepareDirectComputeSource({
          ...sourceCache,
          identity,
          approvedHost,
          git,
          signal,
          ...observation,
          attemptId: descriptor.attemptId,
          evidenceRoot: join(options.runtimeRoot, "evidence"),
          hasRoom: (bytes) => freeBytes() - bytes >= SOURCE_STOP_FREE_BYTES,
          // A copy to or from the cache runs no command, so it renews the preparation itself.
          ...(onProgress === undefined
            ? {}
            : {
                onProgress: () => {
                  if (!signal.aborted) onProgress();
                },
              }),
          onReserved: (directory) => {
            writeFileSync(join(directory, sourceMarker), sourceNonce!, { flag: "wx", mode: 0o600, flush: true });
          },
          fetch: (gitDir) =>
            fetchReviewSource({
              identity,
              approvedHost,
              gitDir,
              runner,
              git,
              signal,
              home,
              path: environment.PATH ?? "/usr/bin:/bin",
              ...observation,
            }),
        });
        prepared.set(descriptor.attemptId, { descriptorDigest, evidence });
      } finally {
        disk.stop();
        live.delete(descriptor.attemptId);
      }
    },
    cancelUnknown: (identity) => {
      parseReviewAgentMessage({ version: 1, type: "cancel_unknown", ...identity });
      if (identity.agentId !== options.agentId || live.has(identity.attemptId)) return null;
      const receipt = { ...identity, evidence: "not_started" as const };
      const json = canonicalizeJson(receipt);
      ledger.exec("BEGIN IMMEDIATE");
      try {
        const existing = ledger
          .query<{ receipt_json: string }, [string]>(
            "SELECT receipt_json FROM agent_execution_unknown_fences WHERE attempt_id=?",
          )
          .get(identity.attemptId);
        if (existing) {
          const original = ledger
            .query(`SELECT 1 FROM agent_execution_owners o
            JOIN agent_execution_no_start_fences n ON n.attempt_id=o.attempt_id
            WHERE o.attempt_id=? AND o.environment_id=? AND o.agent_id=? AND o.agent_incarnation=?
              AND o.descriptor_digest=?
              AND NOT EXISTS (SELECT 1 FROM controller_worktree_executions_v1 e WHERE e.attempt_id=o.attempt_id)`)
            .get(
              identity.attemptId,
              identity.environmentId,
              identity.agentId,
              identity.agentIncarnation,
              identity.descriptorDigest,
            );
          ledger.exec("COMMIT");
          return original && existing.receipt_json === json ? receipt : null;
        }
        // Known native custody, even drained work, is not a never-admitted attempt.
        if (
          ledger.query("SELECT 1 FROM agent_execution_owners WHERE attempt_id=?").get(identity.attemptId) ||
          ledger.query("SELECT 1 FROM agent_execution_no_start_fences WHERE attempt_id=?").get(identity.attemptId) ||
          ledger.query("SELECT 1 FROM agent_operator_unknown_fences WHERE attempt_id=?").get(identity.attemptId) ||
          ledger
            .query("SELECT 1 FROM controller_worktree_executions_v1 WHERE attempt_id=? LIMIT 1")
            .get(identity.attemptId)
        ) {
          ledger.exec("COMMIT");
          return null;
        }
        ledger
          .query("INSERT INTO agent_execution_owners VALUES (?,?,?,?,?)")
          .run(
            identity.attemptId,
            identity.environmentId,
            identity.agentId,
            identity.agentIncarnation,
            identity.descriptorDigest,
          );
        ledger.query("INSERT INTO agent_execution_no_start_fences VALUES (?)").run(identity.attemptId);
        ledger.query("INSERT INTO agent_execution_unknown_fences VALUES (?,?)").run(identity.attemptId, json);
        ledger.exec("COMMIT");
        return receipt;
      } catch (error) {
        ledger.exec("ROLLBACK");
        throw error;
      }
    },
    recoverOperatorUnknown: (attemptId, descriptorDigest, environmentId) => {
      const stored = ledger
        .query<{ receipt_json: string }, [string, string, string, string]>(`
        SELECT f.receipt_json FROM agent_operator_unknown_fences t
        JOIN agent_execution_unknown_fences f ON f.attempt_id=t.attempt_id
        JOIN agent_execution_no_start_fences n ON n.attempt_id=t.attempt_id
        JOIN agent_execution_owners o ON o.attempt_id=t.attempt_id
        WHERE t.attempt_id=? AND o.descriptor_digest=? AND o.environment_id=? AND o.agent_id=?
          AND NOT EXISTS (SELECT 1 FROM controller_worktree_executions_v1 e WHERE e.attempt_id=t.attempt_id)
      `)
        .get(attemptId, descriptorDigest, environmentId, options.agentId);
      if (!stored || live.has(attemptId)) return null;
      const receipt = parseReviewAgentDrainReceipt(JSON.parse(stored.receipt_json));
      const owner = ledger
        .query<{ agent_incarnation: string }, [string]>(
          "SELECT agent_incarnation FROM agent_execution_owners WHERE attempt_id=?",
        )
        .get(attemptId);
      return receipt.attemptId === attemptId &&
        receipt.descriptorDigest === descriptorDigest &&
        receipt.environmentId === environmentId &&
        receipt.agentId === options.agentId &&
        receipt.agentIncarnation === owner?.agent_incarnation &&
        receipt.evidence === "not_started"
        ? receipt
        : null;
    },
    operatorCancelUnknown: (identity, requireExisting = false) => {
      parseReviewAgentMessage({ version: 1, type: "operator_cancel_unknown", ...identity });
      if (identity.agentId !== options.agentId || live.has(identity.attemptId)) return null;
      const receipt = { ...identity, evidence: "not_started" as const };
      const json = canonicalizeJson(receipt);
      ledger.exec("BEGIN IMMEDIATE");
      try {
        const existing = ledger
          .query<{ receipt_json: string }, [string]>(
            "SELECT receipt_json FROM agent_execution_unknown_fences WHERE attempt_id=?",
          )
          .get(identity.attemptId);
        if (existing) {
          const original = ledger
            .query(`SELECT 1 FROM agent_execution_owners o
            JOIN agent_execution_no_start_fences n ON n.attempt_id=o.attempt_id
            WHERE o.attempt_id=? AND o.environment_id=? AND o.agent_id=? AND o.agent_incarnation=?
              AND o.descriptor_digest=?
              AND NOT EXISTS (SELECT 1 FROM controller_worktree_executions_v1 e WHERE e.attempt_id=o.attempt_id)`)
            .get(
              identity.attemptId,
              identity.environmentId,
              identity.agentId,
              identity.agentIncarnation,
              identity.descriptorDigest,
            );
          const operator = ledger
            .query("SELECT 1 FROM agent_operator_unknown_fences WHERE attempt_id=?")
            .get(identity.attemptId);
          if (!original || existing.receipt_json !== json || (!requireExisting && !operator)) {
            ledger.exec("COMMIT");
            return null;
          }
          ledger
            .query("INSERT INTO agent_operator_unknown_fences VALUES (?) ON CONFLICT DO NOTHING")
            .run(identity.attemptId);
          ledger.exec("COMMIT");
          return receipt;
        }
        if (
          requireExisting ||
          ledger.query("SELECT 1 FROM agent_execution_no_start_fences WHERE attempt_id=?").get(identity.attemptId) ||
          ledger.query("SELECT 1 FROM agent_operator_unknown_fences WHERE attempt_id=?").get(identity.attemptId) ||
          ledger.query("SELECT 1 FROM agent_execution_owners WHERE attempt_id=?").get(identity.attemptId) ||
          ledger
            .query("SELECT 1 FROM controller_worktree_executions_v1 WHERE attempt_id=? LIMIT 1")
            .get(identity.attemptId)
        ) {
          ledger.exec("COMMIT");
          return null;
        }
        ledger
          .query("INSERT INTO agent_execution_owners VALUES (?,?,?,?,?)")
          .run(
            identity.attemptId,
            identity.environmentId,
            identity.agentId,
            identity.agentIncarnation,
            identity.descriptorDigest,
          );
        ledger.query("INSERT INTO agent_execution_no_start_fences VALUES (?)").run(identity.attemptId);
        ledger.query("INSERT INTO agent_execution_unknown_fences VALUES (?,?)").run(identity.attemptId, json);
        ledger.query("INSERT INTO agent_operator_unknown_fences VALUES (?)").run(identity.attemptId);
        ledger.exec("COMMIT");
        return receipt;
      } catch (error) {
        ledger.exec("ROLLBACK");
        throw error;
      }
    },
    fenceNoStart: (attempt) => {
      const { descriptor, descriptorDigest } = attempt;
      if (
        attempt.state !== "cancelling" ||
        !originalOwners.has(descriptor.attemptId) ||
        live.has(descriptor.attemptId) ||
        descriptorDigest !== reviewAttemptDescriptorDigest(descriptor)
      )
        return null;
      ledger.exec("BEGIN IMMEDIATE");
      try {
        const owner = ledger
          .query<
            { environment_id: string; agent_id: string; agent_incarnation: string; descriptor_digest: string },
            [string]
          >("SELECT * FROM agent_execution_owners WHERE attempt_id=?")
          .get(descriptor.attemptId);
        const rows = ledger
          .query<{ state: string }, [string]>("SELECT state FROM controller_worktree_executions_v1 WHERE attempt_id=?")
          .all(descriptor.attemptId);
        const eligible =
          owner &&
          owner.environment_id === descriptor.environmentId &&
          owner.agent_id === options.agentId &&
          owner.agent_incarnation === descriptor.agentIncarnation &&
          owner.descriptor_digest === descriptorDigest &&
          rows.every((row) => row.state === "DRAINED" || row.state === "NOT_STARTED");
        if (eligible)
          ledger.query("INSERT OR IGNORE INTO agent_execution_no_start_fences VALUES (?)").run(descriptor.attemptId);
        ledger.exec("COMMIT");
        if (!eligible || !owner) return null;
        return {
          attemptId: descriptor.attemptId,
          descriptorDigest,
          environmentId: owner.environment_id,
          agentId: owner.agent_id,
          agentIncarnation: owner.agent_incarnation,
          // Source preparation may already have run Git. Closing future launch
          // admission does not turn those drained children into no-start proof.
          evidence: rows.some((row) => row.state === "DRAINED") ? "supervisor_drained" : "not_started",
        };
      } catch (error) {
        ledger.exec("ROLLBACK");
        throw error;
      }
    },
    recoverNoStartFence: (attempt) => {
      const { descriptor, descriptorDigest } = attempt;
      if (live.has(descriptor.attemptId) || descriptorDigest !== reviewAttemptDescriptorDigest(descriptor)) return null;
      ledger.exec("BEGIN IMMEDIATE");
      try {
        const owner = ledger
          .query<
            { environment_id: string; agent_id: string; agent_incarnation: string; descriptor_digest: string },
            [string]
          >("SELECT * FROM agent_execution_owners WHERE attempt_id=?")
          .get(descriptor.attemptId);
        const fenced = ledger
          .query("SELECT 1 FROM agent_execution_no_start_fences WHERE attempt_id=?")
          .get(descriptor.attemptId);
        const rows = ledger
          .query<{ state: string }, [string]>("SELECT state FROM controller_worktree_executions_v1 WHERE attempt_id=?")
          .all(descriptor.attemptId);
        const valid =
          owner &&
          fenced &&
          owner.environment_id === descriptor.environmentId &&
          owner.agent_id === options.agentId &&
          owner.agent_incarnation === descriptor.agentIncarnation &&
          owner.descriptor_digest === descriptorDigest &&
          rows.every((row) => row.state === "DRAINED" || row.state === "NOT_STARTED");
        ledger.exec("COMMIT");
        if (!valid) return null;
        return {
          attemptId: descriptor.attemptId,
          descriptorDigest,
          environmentId: descriptor.environmentId,
          agentId: options.agentId,
          agentIncarnation: descriptor.agentIncarnation,
          evidence: rows.some((row) => row.state === "DRAINED") ? "supervisor_drained" : "not_started",
        };
      } catch (error) {
        ledger.exec("ROLLBACK");
        throw error;
      }
    },
    fenceRecoveredPreparation: (attempt, currentIncarnation, enteredPreparation = false) => {
      const { descriptor, descriptorDigest } = attempt;
      if (
        descriptor.agentIncarnation === currentIncarnation ||
        live.has(descriptor.attemptId) ||
        originalOwners.has(descriptor.attemptId) ||
        descriptorDigest !== reviewAttemptDescriptorDigest(descriptor)
      )
        return null;
      ledger.exec("BEGIN IMMEDIATE");
      try {
        // Every command needs a committed owner first, so a direct attempt without one never started any.
        const direct = enteredPreparation && descriptor.sourceIdentity !== undefined;
        const neverOwned =
          direct &&
          ledger
            .query(`INSERT INTO agent_execution_owners SELECT ?1,?2,?3,?4,?5
              WHERE NOT EXISTS (SELECT 1 FROM agent_execution_owners WHERE attempt_id=?1)
                AND NOT EXISTS (SELECT 1 FROM controller_worktree_executions_v1 WHERE attempt_id=?1)`)
            .run(
              descriptor.attemptId,
              descriptor.environmentId,
              options.agentId,
              descriptor.agentIncarnation,
              descriptorDigest,
            ).changes === 1;
        const owner = ledger
          .query<
            { environment_id: string; agent_id: string; agent_incarnation: string; descriptor_digest: string },
            [string]
          >("SELECT * FROM agent_execution_owners WHERE attempt_id=?")
          .get(descriptor.attemptId);
        const rows = ledger
          .query<{ state: string }, [string]>("SELECT state FROM controller_worktree_executions_v1 WHERE attempt_id=?")
          .all(descriptor.attemptId);
        const valid =
          owner &&
          owner.environment_id === descriptor.environmentId &&
          owner.agent_id === options.agentId &&
          owner.agent_incarnation === descriptor.agentIncarnation &&
          owner.descriptor_digest === descriptorDigest &&
          (rows.length > 0 ||
            neverOwned ||
            // An earlier recovery fenced it but crashed before the journal recorded that.
            // A fence with an unknown receipt came from queued recovery instead.
            (direct &&
              ledger
                .query(`SELECT 1 FROM agent_execution_no_start_fences WHERE attempt_id=?
                  AND attempt_id NOT IN (SELECT attempt_id FROM agent_execution_unknown_fences)`)
                .get(descriptor.attemptId)) ||
            (descriptor.sourceIdentity &&
              ledger
                .query(
                  "SELECT 1 FROM agent_direct_evidence WHERE attempt_id=? AND native_started=0 AND release_identity IS NULL",
                )
                .get(descriptor.attemptId))) &&
          rows.every((row) => row.state === "DRAINED" || row.state === "NOT_STARTED");
        if (valid)
          ledger.query("INSERT OR IGNORE INTO agent_execution_no_start_fences VALUES (?)").run(descriptor.attemptId);
        ledger.exec("COMMIT");
        if (!valid) return null;
        return {
          attemptId: descriptor.attemptId,
          descriptorDigest,
          environmentId: descriptor.environmentId,
          agentId: options.agentId,
          agentIncarnation: descriptor.agentIncarnation,
          evidence: rows.some((row) => row.state === "DRAINED") ? "supervisor_drained" : "not_started",
        };
      } catch (error) {
        ledger.exec("ROLLBACK");
        throw error;
      }
    },
    recoverDrainProof: (attempt) => {
      const { descriptor, descriptorDigest } = attempt;
      const owner = ledger
        .query<
          { environment_id: string; agent_id: string; agent_incarnation: string; descriptor_digest: string },
          [string]
        >("SELECT * FROM agent_execution_owners WHERE attempt_id=?")
        .get(descriptor.attemptId);
      if (
        !owner ||
        owner.environment_id !== descriptor.environmentId ||
        owner.agent_id !== options.agentId ||
        owner.agent_incarnation !== descriptor.agentIncarnation ||
        owner.descriptor_digest !== descriptorDigest ||
        descriptorDigest !== reviewAttemptDescriptorDigest(descriptor)
      )
        return null;
      const rows = ledger
        .query<{ state: string }, [string]>("SELECT state FROM controller_worktree_executions_v1 WHERE attempt_id=?")
        .all(descriptor.attemptId);
      // Neither missing native custody nor absence of a PID is positive drain proof.
      const fenced = ledger
        .query("SELECT 1 FROM agent_execution_no_start_fences WHERE attempt_id=?")
        .get(descriptor.attemptId);
      if ((!rows.length && !fenced) || rows.some((row) => row.state !== "DRAINED" && row.state !== "NOT_STARTED"))
        return null;
      return {
        attemptId: descriptor.attemptId,
        descriptorDigest,
        environmentId: owner.environment_id,
        agentId: owner.agent_id,
        agentIncarnation: owner.agent_incarnation,
        evidence: rows.some((row) => row.state === "DRAINED") ? "supervisor_drained" : "not_started",
      };
    },
    supervisorAlive: (attemptId, descriptorDigest, agentIncarnation) => {
      const owner = live.get(attemptId);
      return (
        owner?.descriptorDigest === descriptorDigest &&
        owner.agentIncarnation === agentIncarnation &&
        [...owner.checks].some((alive) => alive())
      );
    },
    execute: async ({
      descriptor,
      signal: callerSignal,
      deadlineAt,
      retainResult,
      retainOperatorStopped,
      registerProgressCheck,
    }) => {
      const descriptorDigest = reviewAttemptDescriptorDigest(descriptor);
      const disk = diskGuard(callerSignal);
      const { signal } = disk;
      const { runner, git: evidenceGit } = context(descriptor, signal);
      let result: ReviewAgentResult | null;
      let analysisStarted = false;
      let analysisClosedWithoutResult = false;
      let writingFiles = false;
      let checkoutRejected = false;
      let diagnostics: ReturnType<typeof createReviewDiagnosticStore> | undefined;
      const checkout = join(options.workspaceRoot ?? join(options.runtimeRoot, "workspaces"), descriptor.attemptId);
      try {
        signal.throwIfAborted();
        const source = prepared.get(descriptor.attemptId);
        if (!source) throw new Error("Missing prepared direct source");
        if (source.descriptorDigest !== descriptorDigest) throw new Error("Prepared source identity mismatch");
        signal.throwIfAborted();
        for (const directory of ["workspaces", "diagnostics"]) {
          const stat = await lstat(
            directory === "workspaces"
              ? (options.workspaceRoot ?? join(options.runtimeRoot, directory))
              : join(options.runtimeRoot, directory),
          );
          if (
            !stat.isDirectory() ||
            stat.isSymbolicLink() ||
            stat.uid !== process.getuid?.() ||
            (stat.mode & 0o777) !== 0o700
          )
            throw new Error("Unsafe private execution root");
        }
        disk.start();
        await materializeVerifiedReviewCheckout({
          checkout,
          sourceGitDir: source.evidence.gitDir,
          headSha: descriptor.headSha,
          baseSha: descriptor.baseSha,
          custodyMarker: canonicalizeJson({
            schemaVersion: 1,
            environmentId: descriptor.environmentId,
            attemptId: descriptor.attemptId,
            descriptorDigest,
          }),
          runner,
          environment: cleanEnvironment,
          git: evidenceGit,
          onWritingFiles: (writing) => {
            writingFiles = writing;
          },
          ...observation,
        });
        disk.stop();
        diagnostics = createReviewDiagnosticStore({
          workspaceRoot: options.workspaceRoot ?? join(options.runtimeRoot, "workspaces"),
          checkoutName: descriptor.attemptId,
          jobId: descriptor.jobId,
          attemptId: descriptor.attemptId,
          headSha: descriptor.headSha,
          baseSha: descriptor.baseSha,
          environment: cleanEnvironment,
        });
        let analysis: string | undefined;
        // Operator-only checkpoints must not change execution or cancellation.
        try {
          diagnostics.stage("session");
        } catch {}
        analysisStarted = true;
        let progressCheckRegistered = false;
        try {
          await runGjcReviewSession({
            runner,
            cwd: checkout,
            agentDir: options.agentDir,
            preset: descriptor.preset,
            policyMode: DEFAULT_GJC_REVIEW_POLICY_MODE,
            pullRequestUrl: descriptor.pullRequestUrl,
            repositoryId: descriptor.repositoryId,
            headSha: descriptor.headSha,
            baseSha: descriptor.baseSha,
            mergeBaseSha: source.evidence.graph.mergeBaseSha,
            ...(deadlineAt === undefined ? {} : { deadlineAt }),
            readonlyContext: descriptor.admittedContext,
            environment: cleanEnvironment,
            signal,
            temporaryRoot: join(options.runtimeRoot, "tmp"),
            ...observation,
            ...(registerProgressCheck === undefined
              ? {}
              : {
                  onProgressCheckReady: (check: () => ReviewProgressStatus) => {
                    if (signal.aborted) return;
                    progressCheckRegistered = true;
                    registerProgressCheck(check);
                  },
                }),
            diagnostics: {
              executionPath: diagnostics.executionPath,
              closeWithoutResult: () => {
                analysisClosedWithoutResult = true;
              },
              retainTerminalAnalysis: (text) => {
                if (Buffer.byteLength(text) > descriptor.limits.outputBytes)
                  throw new GjcReviewSessionExitError("Terminal analysis exceeds admitted output budget");
                const fd = openSync(
                  join(options.runtimeRoot, "diagnostics", `${descriptor.attemptId}.analysis.json`),
                  constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
                  0o600,
                );
                try {
                  writeFileSync(fd, JSON.stringify({ descriptorDigest, analysis: text }));
                  fsyncSync(fd);
                } finally {
                  closeSync(fd);
                }
                const directory = openSync(
                  join(options.runtimeRoot, "diagnostics"),
                  constants.O_RDONLY | constants.O_DIRECTORY,
                );
                try {
                  fsyncSync(directory);
                } finally {
                  closeSync(directory);
                }
                diagnostics!.captureResult(text);
                analysis = text;
              },
              rejectTerminalResult: (reason, observedBytes, declaredBytes) =>
                diagnostics!.rejectTerminalResult(reason, observedBytes, declaredBytes),
            },
          });
        } finally {
          if (progressCheckRegistered) registerProgressCheck?.(undefined);
        }
        if (analysis === undefined || Buffer.byteLength(analysis) > descriptor.limits.outputBytes)
          throw new GjcReviewSessionExitError("Analysis exceeded admitted output budget or terminal payload missing");
        try {
          diagnostics.stage("parse");
        } catch {}
        const parsed = parseNativeReviewAnalysis(analysis, descriptor.headSha, descriptor.baseSha);
        result = {
          category: "analysis_completed",
          analysis,
          diagnostic: "",
          sourceDigest: sha256Hex(
            canonicalizeJson({
              headSha: source.evidence.graph.headSha,
              baseSha: source.evidence.graph.baseSha,
              mergeBaseSha: source.evidence.graph.mergeBaseSha,
            }),
          ),
          synthesisDigest: nativeAnalysisDigest(parsed),
        };
      } catch (error) {
        disk.stop();
        // The source is verified, so these files do not fit on this disk or file system. Other reviews may.
        checkoutRejected = disk.stopped() || (writingFiles && !signal.aborted);
        const provenWithoutAnalysis =
          (!analysisStarted &&
            (error === signal.reason || (error instanceof CommandNotStartedError && error.cause === signal.reason))) ||
          ((error instanceof DrainedReviewAbortError || error instanceof CommandNotStartedError) &&
            error.cause === signal.reason &&
            analysisClosedWithoutResult);
        if (signal.reason instanceof OperatorRequeueAbort && provenWithoutAnalysis) {
          result = null;
        } else if (signal.reason instanceof ExecutionAuthorizationExpired && provenWithoutAnalysis) {
          result = expiredWithoutAnalysisResult(descriptorDigest);
        } else {
          let processObserved = false;
          if (diagnostics) {
            try {
              processObserved = lstatSync(diagnostics.executionPath).size > 0;
            } catch {}
          }
          const category =
            error instanceof CheckoutPolicyBlockedError
              ? "checkout_policy_blocked"
              : error instanceof ReviewResultError ||
                  (processObserved &&
                    (error instanceof GjcReviewSessionExitError ||
                      (analysisStarted && error instanceof CommandExecutionError)))
                ? "analysis_process_failed"
                : checkoutRejected ||
                    (error instanceof Error &&
                      /untrusted GJC runtime customization|already defines a critic|must not be symlinks|real directory/.test(
                        error.message,
                      ))
                  ? "pr_checkout_rejected"
                  : "environment_fault";
          // Never return raw host exceptions, paths or provider diagnostics over the wire.
          result = {
            category,
            analysis: null,
            diagnostic:
              error instanceof CheckoutPolicyBlockedError
                ? JSON.stringify(error.checkoutPolicyBlock)
                : error instanceof ReviewResultError
                  ? // Closed token only: the rule detail and path stay in the worker-local diagnostic.
                    reviewResultRejectionDiagnostic(error)
                  : `Review execution ${category}`,
            sourceDigest: null,
            synthesisDigest: null,
          };
        }
      }
      const open = ledger
        .query<{ count: number }, [string]>(
          "SELECT count(*) AS count FROM controller_worktree_executions_v1 WHERE attempt_id=? AND state NOT IN ('DRAINED','NOT_STARTED')",
        )
        .get(descriptor.attemptId)!.count;
      if (open !== 0) throw new Error("Supervisor drain is unresolved; custody retained");
      // A terminal handoff alone is not a result: native exit and schema checks
      // above can still reject it. Once classified, the existing bounded journal
      // must own the complete envelope before any post-execution crash/cleanup.
      // Persistence failure propagates; it must not become a different result.
      if (result !== null) retainResult?.(result);
      else {
        const launched = ledger
          .query<{ count: number }, [string]>(
            "SELECT count(*) AS count FROM controller_worktree_executions_v1 WHERE attempt_id=? AND state='DRAINED'",
          )
          .get(descriptor.attemptId)!.count;
        retainOperatorStopped?.(launched === 0 ? { notStarted: true } : { waitpidEchild: true, outputEof: true });
      }
      // Give the space back now. Its release needs only the ownership marker in .git.
      if (checkoutRejected)
        for (const entry of await readdir(checkout).catch(() => []))
          if (entry !== ".git") await rm(join(checkout, entry), { recursive: true, force: true }).catch(() => {});
      live.delete(descriptor.attemptId);
      prepared.delete(descriptor.attemptId);
      diagnostics?.finish(
        result?.category === "analysis_completed"
          ? "completed"
          : result?.category === "checkout_policy_blocked"
            ? "blocked"
            : signal.aborted
              ? "cancelled"
              : "failed",
      );
      const launched = ledger
        .query<{ count: number }, [string]>(
          "SELECT count(*) AS count FROM controller_worktree_executions_v1 WHERE attempt_id=? AND state='DRAINED'",
        )
        .get(descriptor.attemptId)!.count;
      return { result, drainProof: launched === 0 ? { notStarted: true } : { waitpidEchild: true, outputEof: true } };
    },
  };
}
