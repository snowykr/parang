import { Database } from "bun:sqlite";
import { closeSync, ftruncateSync, openSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import {
  AuthBrokerClient,
  AuthStorage,
  RemoteAuthCredentialStore,
  SqliteAuthCredentialStore,
} from "@gajae-code/ai/core";
import type { StartupAuthConfigSnapshot } from "@gajae-code/coding-agent/session/startup-auth-config";
import { ReviewDiagnosticsObserver } from "./gjc-review-diagnostics.js";
import { REVIEW_CRITIC_EVIDENCE_ERROR, ReviewCriticEvidence } from "./gjc-review-evidence.js";
import { GJC_REVIEW_EXECUTION_POLICY } from "./gjc-review-policy.js";
import {
  REVIEW_CREDENTIAL_HEADER,
  REVIEW_CREDENTIAL_RETENTION_FAILED,
  REVIEW_PROCESS_NOTICE_PREFIX,
  type ReviewCredentialRow,
  type ReviewCredentialSnapshot,
  reviewConfigValueResolver,
} from "./gjc-review-provider-view.js";
import { writeReviewExecutionDiagnostics } from "./review-diagnostic-store.js";
import { sendReviewTerminalAnalysis } from "./review-terminal-handoff.js";

/**
 * The host stdin is a memfd that still contains the credential envelope after
 * Bun has consumed it. Every ancestor that inherited the descriptor (the
 * supervisor, the shell launch wrapper, bwrap) refers to the same inode, so
 * closing this process's fd 0 alone leaves the envelope readable through their
 * `/proc/<pid>/fd` entries. Truncate the shared inode first, then close fd 0 and
 * reopen /dev/null so a model tool cannot name /proc/self/fd/0 or /dev/stdin.
 */
export function detachReviewStdin(): void {
  // The memfd is created writable, so fd 0 is normally enough. A read-only
  // descriptor (a pipe or a read-only reopen) cannot be truncated and reveals
  // no retained envelope; reopening through /proc covers the writable-inode
  // case where the file offset access mode differs.
  try {
    ftruncateSync(0, 0);
  } catch {
    let writable: number | undefined;
    try {
      writable = openSync("/proc/self/fd/0", "r+");
      ftruncateSync(writable, 0);
    } catch {
    } finally {
      if (writable !== undefined)
        try {
          closeSync(writable);
        } catch {}
    }
  }
  try {
    closeSync(0);
  } catch {}
  try {
    openSync("/dev/null", "r");
  } catch {}
}

/** The host prepends its credential envelope; the model prompt is the remainder. */
export function splitReviewStdin(stdin: string): { credentials?: string; prompt: string } {
  if (!stdin.startsWith(REVIEW_CREDENTIAL_HEADER)) return { prompt: stdin };
  const end = stdin.indexOf("\n", REVIEW_CREDENTIAL_HEADER.length);
  if (end === -1) throw new Error("Review credential envelope is incomplete");
  return {
    credentials: stdin.slice(REVIEW_CREDENTIAL_HEADER.length, end),
    prompt: stdin.slice(end + 1),
  };
}

interface ReviewCredentialState {
  readonly authStorage: AuthStorage;
  /** Startup authority the host resolved from the real provider store. */
  readonly startupAuth: StartupAuthConfigSnapshot;
  readonly database: Database | undefined;
  readonly rows: readonly ReviewCredentialRow[];
  /** Persists every refresh to the host patch path as soon as it happens. */
  retainTo(path: string | undefined): void;
  /** Resolves after every queued retention write settled; rethrows the first failure. */
  flush(): Promise<void>;
  /** Releases broker background work so the process can exit deterministically. */
  close(): void;
}

/** Notifies `observe` only for store writes; the store's return value is unchanged. */
const CREDENTIAL_STORE_MUTATIONS = new Set([
  "updateAuthCredential",
  "deleteAuthCredential",
  "tryDisableAuthCredentialIfMatches",
  "tryDisableAuthCredentialIfRevision",
  "replaceAuthCredentialsForProvider",
  "upsertAuthCredentialForProvider",
  "upsertAuthCredentialForProviderIfAbsent",
  "deleteAuthCredentialsForProvider",
  "completeOAuthRefreshLease",
]);

/** Notifies `observe` after every store write without changing its return value. */
function observeCredentialWrites<T extends object>(store: T, observe: () => void): T {
  return new Proxy(store, {
    get(target, property) {
      const value = Reflect.get(target, property) as unknown;
      if (typeof value !== "function" || typeof property !== "string" || !CREDENTIAL_STORE_MUTATIONS.has(property))
        return typeof value === "function" ? value.bind(target) : value;
      return (...args: unknown[]) => {
        const result = (value as (...parameters: unknown[]) => unknown).apply(target, args);
        observe();
        return result;
      };
    },
  });
}

/** Credentials live only in process memory; the provider database is never mounted. */
export async function createReviewCredentialState(encoded: string): Promise<ReviewCredentialState> {
  const snapshot = JSON.parse(encoded) as ReviewCredentialSnapshot;
  if (snapshot.version !== 1) throw new Error("Review credential envelope version is unsupported");
  let retainedPath: string | undefined;
  let retention: Promise<void> = Promise.resolve();
  let retentionFailure: Error | undefined;
  const retain = (): void => {
    const path = retainedPath;
    if (path === undefined || database === undefined) return;
    retention = retention
      .then(() => writeReviewCredentialPatch(path, { database, rows: snapshot.rows }))
      .catch((error: unknown) => {
        retentionFailure ??= error instanceof Error ? error : new Error(String(error));
      });
  };
  let database: Database | undefined;
  if (snapshot.broker !== null) {
    const client = new AuthBrokerClient({ url: snapshot.broker.url, token: snapshot.broker.token });
    const initial = await client.fetchSnapshot();
    if (initial.status !== 200) throw new Error("Review auth broker returned no initial snapshot");
    const store = new RemoteAuthCredentialStore({ client, initialSnapshot: initial.snapshot });
    const authStorage = new AuthStorage(store, {
      configValueResolver: reviewConfigValueResolver,
      credentialRankingMode: snapshot.startupAuth.credentialRankingMode,
      credentialPreferences: snapshot.startupAuth.credentialPreferences,
      sourceLabel: "review broker snapshot",
    });
    // The broker snapshot is authoritative only once loaded. Without this the
    // first provider dispatch resolves no key and the whole review fails.
    await authStorage.reload();
    return {
      authStorage,
      startupAuth: snapshot.startupAuth,
      database: undefined,
      rows: [],
      retainTo: (path) => {
        retainedPath = path;
      },
      flush: async () => {
        await retention;
        if (retentionFailure) throw retentionFailure;
      },
      close: () => store.close(),
    };
  }
  database = new Database(":memory:");
  const store = observeCredentialWrites(new SqliteAuthCredentialStore(database), retain);
  const insert = database.query(
    "INSERT INTO auth_credentials (id, provider, credential_type, data, disabled_cause, identity_key, revision) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  for (const row of snapshot.rows)
    insert.run(row.id, row.provider, row.credentialType, row.data, row.disabledCause, row.identityKey, row.revision);
  const authStorage = new AuthStorage(store, {
    configValueResolver: reviewConfigValueResolver,
    credentialRankingMode: snapshot.startupAuth.credentialRankingMode,
    credentialPreferences: snapshot.startupAuth.credentialPreferences,
    sourceLabel: "review in-memory snapshot",
  });
  await authStorage.reload();
  return {
    authStorage,
    startupAuth: snapshot.startupAuth,
    database,
    rows: snapshot.rows,
    retainTo: (path) => {
      retainedPath = path;
    },
    flush: async () => {
      await retention;
      if (retentionFailure) throw retentionFailure;
    },
    close: () => {},
  };
}

/** Hands only refreshed rows back to the host; no other write reaches the provider store. */
export async function writeReviewCredentialPatch(
  path: string,
  state: { readonly database: Database | undefined; readonly rows: readonly ReviewCredentialRow[] },
): Promise<void> {
  if (state.database === undefined) return;
  const current = state.database
    .query<
      { id: number; credential_type: string; data: string; disabled_cause: string | null; identity_key: string | null },
      []
    >("SELECT id, credential_type, data, disabled_cause, identity_key FROM auth_credentials ORDER BY id ASC")
    .all();
  const previous = new Map(state.rows.map((row) => [row.id, row]));
  const rows = [];
  for (const row of current) {
    const original = previous.get(row.id);
    if (
      original === undefined ||
      (original.data === row.data &&
        original.credentialType === row.credential_type &&
        original.disabledCause === row.disabled_cause &&
        original.identityKey === row.identity_key)
    )
      continue;
    rows.push({
      id: row.id,
      originalData: original.data,
      data: row.data,
      credentialType: row.credential_type,
      disabledCause: row.disabled_cause,
      identityKey: row.identity_key,
    });
  }
  if (rows.length === 0) return;
  // A SIGKILL between these two calls must never leave a truncated patch that
  // the host would reject as invalid; the previous complete patch survives.
  const temporary = `${path}.tmp`;
  await writeFile(temporary, JSON.stringify({ version: 1, rows }), { mode: 0o600 });
  await rename(temporary, path);
}

export async function runReviewProcess(preset: string, prompt: string, credentials?: string): Promise<void> {
  if (credentials !== undefined) detachReviewStdin();
  const diagnosticPath = process.env.PARANG_REVIEW_DIAGNOSTIC_PATH;
  const terminalSocket = process.env.PARANG_REVIEW_TERMINAL_SOCKET;
  const credentialPatchPath = process.env.PARANG_REVIEW_CREDENTIAL_PATCH;
  // Host custody metadata is not model context, including the environment of model-invoked tools.
  delete process.env.PARANG_REVIEW_DIAGNOSTIC_PATH;
  delete process.env.PARANG_REVIEW_TERMINAL_SOCKET;
  delete process.env.PARANG_REVIEW_CREDENTIAL_PATCH;
  if ((diagnosticPath === undefined) !== (terminalSocket === undefined))
    throw new Error("Review diagnostic handoff is incomplete");
  const diagnostics = diagnosticPath
    ? new ReviewDiagnosticsObserver((snapshot) => writeReviewExecutionDiagnostics(diagnosticPath, snapshot))
    : undefined;
  diagnostics?.stage("startup");
  let credentialState: ReviewCredentialState | undefined;
  const { session, eventBus } = await (async () => {
    const agentDir = process.env.GJC_CODING_AGENT_DIR;
    if (!agentDir) throw new TypeError("Review SDK requires its dedicated provider state directory");
    const [{ SessionManager }, { createAgentSession }] = await Promise.all([
      import("@gajae-code/coding-agent"),
      import("@gajae-code/coding-agent/sdk"),
    ]);
    credentialState = credentials === undefined ? undefined : await createReviewCredentialState(credentials);
    credentialState?.retainTo(credentialPatchPath);
    return createAgentSession({
      ...GJC_REVIEW_EXECUTION_POLICY,
      cwd: process.cwd(),
      agentDir,
      ...(credentialState === undefined
        ? {}
        : {
            authStorage: credentialState.authStorage,
            // The mounted view is scrubbed: it has no broker bearer token and
            // its store identity is a throwaway path. Hand the host's startup
            // snapshot to the session so nothing re-resolves auth from it.
            startupAuthConfig: credentialState.startupAuth,
            // The pinned SDK honours an injected startup snapshot only when the
            // caller is its first-party root; this review process is that root.
            modelRegistryStartupMutation: { owner: "cli-root" as const, onAttempt(): void {} },
          }),
      sessionManager: SessionManager.inMemory(process.cwd()),
      hasUI: false,
    });
  })().catch((error: unknown) => {
    diagnostics?.finish("error");
    throw error;
  });
  let observationFailure: Error | undefined;
  const criticEvidence = new ReviewCriticEvidence(() => session.getSubagentLifecycleStatuses());
  let aborted = false;
  let abortTask: Promise<void> | undefined;
  let abortRejected = false;
  const abortSession = (): void => {
    if (!abortTask) {
      try {
        diagnostics?.abort();
      } catch {
        observationFailure ??= new Error("Review execution diagnostic checkpoint failed");
      }
    }
    abortTask ??= session.abort().catch(() => {
      abortRejected = true;
    });
  };
  const observe = (action: () => void, message = "Review execution diagnostic checkpoint failed") => {
    if (observationFailure) return;
    try {
      action();
    } catch {
      // SDK hook dispatch can swallow exceptions. Explicitly fail the awaited session instead.
      observationFailure = new Error(message);
      abortSession();
    }
  };
  const unsubscribers: Array<() => void> = [];
  let checkpointTimer: ReturnType<typeof setInterval> | undefined;
  const abort = () => {
    aborted = true;
    abortSession();
  };
  process.once("SIGTERM", abort);
  process.once("SIGINT", abort);
  try {
    unsubscribers.push(
      session.subscribe((event) => {
        observe(() => criticEvidence.observeSession(event), REVIEW_CRITIC_EVIDENCE_ERROR);
        observe(() => diagnostics?.observeSession(event));
      }),
    );
    const channels = await import("@gajae-code/coding-agent/task/types");
    unsubscribers.push(
      eventBus.on(channels.TASK_SUBAGENT_LIFECYCLE_CHANNEL, (event) => {
        observe(() => criticEvidence.observeLifecycle(event), REVIEW_CRITIC_EVIDENCE_ERROR);
        observe(() => diagnostics?.observeLifecycle(event));
      }),
      eventBus.on(channels.TASK_SUBAGENT_PROGRESS_CHANNEL, (event) => {
        observe(() => criticEvidence.observeProgress(event), REVIEW_CRITIC_EVIDENCE_ERROR);
        observe(() => diagnostics?.observeProgress(event));
      }),
    );
    if (diagnostics) {
      diagnostics.setSessionId(session.sessionId);
      unsubscribers.push(
        eventBus.on(channels.TASK_SUBAGENT_EVENT_CHANNEL, (event) =>
          observe(() => diagnostics.observeChildEvent(event)),
        ),
      );
      checkpointTimer = setInterval(() => observe(() => diagnostics.checkpoint()), 1_000);
      checkpointTimer.unref();
      diagnostics.stage("activation");
    }
    if (!(await session.activateModelProfileForControl(preset)))
      throw new Error("Review model preset was not activated");
    if (observationFailure) throw observationFailure;
    diagnostics?.stage("prompt");
    await session.prompt(prompt);
    await abortTask;
    const messages = session.state.messages;
    let index = messages.length - 1;
    while (index >= 0 && messages[index]?.role !== "assistant") index -= 1;
    const final = messages[index];
    if (final?.role === "assistant" && final.stopReason === "aborted") aborted = true;
    if (
      final?.role !== "assistant" ||
      final.stopReason === "error" ||
      final.stopReason === "aborted" ||
      final.content.some((part) => part.type === "toolCall")
    )
      throw new Error("Review analysis did not produce a terminal assistant result");
    const text = final.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("");
    if (!text.trim()) throw new Error("Review analysis result is empty");
    if (observationFailure) throw observationFailure;
    criticEvidence.assertAccepted();
    if (terminalSocket) await sendReviewTerminalAnalysis(terminalSocket, text);
    if (observationFailure) throw observationFailure;
    if (abortRejected) throw new Error("Review abort cleanup failed");
    if (aborted) throw new Error("Review session was aborted");
    criticEvidence.assertAccepted();
    diagnostics?.finish("completed", true);
    process.stdout.write(text);
  } catch (error) {
    abortSession();
    try {
      diagnostics?.finish(aborted ? "aborted" : "error");
    } catch {
      throw observationFailure ?? new Error("Review execution diagnostic checkpoint failed");
    }
    throw observationFailure ?? error;
  } finally {
    if (checkpointTimer) clearInterval(checkpointTimer);
    for (const unsubscribe of unsubscribers) unsubscribe();
    process.removeListener("SIGTERM", abort);
    process.removeListener("SIGINT", abort);
    await abortTask;
    await session.dispose().catch((error: unknown) => {
      diagnostics?.finish("error");
      return Promise.reject(error);
    });
    if (credentialState !== undefined) {
      try {
        await credentialState.flush();
      } catch {
        // A host-owned retention write must never discard a completed review.
        // The acknowledged analysis and stdout result are already durable;
        // report the lost refresh as code-only telemetry and keep exit 0.
        try {
          process.stderr.write(
            `${REVIEW_PROCESS_NOTICE_PREFIX}${JSON.stringify({ code: REVIEW_CREDENTIAL_RETENTION_FAILED })}\n`,
          );
        } catch {}
      } finally {
        // Broker snapshot streaming keeps the event loop alive; a finished review
        // child must still exit on its own.
        credentialState.close();
      }
    }
  }
}

if (import.meta.main) {
  const [preset, ...extra] = process.argv.slice(2);
  if (!preset || extra.length) throw new TypeError("Expected review preset only; host prompt must use stdin");
  const input = splitReviewStdin(await Bun.stdin.text());
  if (!input.prompt.trim()) throw new TypeError("Expected host prompt on stdin");
  await runReviewProcess(preset, input.prompt, input.credentials);
}
