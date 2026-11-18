import { Database } from "bun:sqlite";
import { closeSync, openSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import {
  AuthBrokerClient,
  AuthStorage,
  RemoteAuthCredentialStore,
  SqliteAuthCredentialStore,
} from "@gajae-code/ai/core";
import { ReviewDiagnosticsObserver } from "./gjc-review-diagnostics.js";
import { REVIEW_CRITIC_EVIDENCE_ERROR, ReviewCriticEvidence } from "./gjc-review-evidence.js";
import { GJC_REVIEW_EXECUTION_POLICY } from "./gjc-review-policy.js";
import {
  REVIEW_CREDENTIAL_HEADER,
  type ReviewCredentialRow,
  type ReviewCredentialSnapshot,
} from "./gjc-review-provider-view.js";
import { writeReviewExecutionDiagnostics } from "./review-diagnostic-store.js";
import { sendReviewTerminalAnalysis } from "./review-terminal-handoff.js";

/**
 * The host stdin is a memfd that still contains the credential envelope after
 * Bun has consumed it. Close fd 0 and reopen /dev/null before any model tool
 * can name /proc/self/fd/0 or /dev/stdin.
 */
export function detachReviewStdin(): void {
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
  readonly database?: Database;
  readonly rows: readonly ReviewCredentialRow[];
}

/** Credentials live only in process memory; the provider database is never mounted. */
export async function createReviewCredentialState(encoded: string): Promise<ReviewCredentialState> {
  const snapshot = JSON.parse(encoded) as ReviewCredentialSnapshot;
  if (snapshot.version !== 1) throw new Error("Review credential envelope version is unsupported");
  if (snapshot.broker !== null) {
    const client = new AuthBrokerClient({ url: snapshot.broker.url, token: snapshot.broker.token });
    const initial = await client.fetchSnapshot();
    if (initial.status !== 200) throw new Error("Review auth broker returned no initial snapshot");
    const store = new RemoteAuthCredentialStore({ client, initialSnapshot: initial.snapshot });
    return {
      authStorage: new AuthStorage(store, {
        credentialRankingMode: snapshot.startupAuth.credentialRankingMode,
        credentialPreferences: snapshot.startupAuth.credentialPreferences,
        sourceLabel: "review broker snapshot",
      }),
      rows: [],
    };
  }
  const database = new Database(":memory:");
  const store = new SqliteAuthCredentialStore(database);
  const insert = database.query(
    "INSERT INTO auth_credentials (id, provider, credential_type, data, disabled_cause, identity_key, revision) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  for (const row of snapshot.rows)
    insert.run(row.id, row.provider, row.credentialType, row.data, row.disabledCause, row.identityKey, row.revision);
  const authStorage = new AuthStorage(store, {
    credentialRankingMode: snapshot.startupAuth.credentialRankingMode,
    credentialPreferences: snapshot.startupAuth.credentialPreferences,
    sourceLabel: "review in-memory snapshot",
  });
  await authStorage.reload();
  return { authStorage, database, rows: snapshot.rows };
}

/** Hands only refreshed rows back to the host; no other write reaches the provider store. */
export async function writeReviewCredentialPatch(path: string, state: ReviewCredentialState): Promise<void> {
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
  await writeFile(path, JSON.stringify({ version: 1, rows }), { mode: 0o600 });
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
    return createAgentSession({
      ...GJC_REVIEW_EXECUTION_POLICY,
      cwd: process.cwd(),
      agentDir,
      ...(credentialState === undefined ? {} : { authStorage: credentialState.authStorage }),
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
    if (credentialPatchPath !== undefined && credentialState !== undefined)
      await writeReviewCredentialPatch(credentialPatchPath, credentialState).catch(() => {
        throw new Error("Review credential refresh could not be retained");
      });
  }
}

if (import.meta.main) {
  const [preset, ...extra] = process.argv.slice(2);
  if (!preset || extra.length) throw new TypeError("Expected review preset only; host prompt must use stdin");
  const input = splitReviewStdin(await Bun.stdin.text());
  if (!input.prompt.trim()) throw new TypeError("Expected host prompt on stdin");
  await runReviewProcess(preset, input.prompt, input.credentials);
}
