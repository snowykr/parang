import { ReviewDiagnosticsObserver } from "./gjc-review-diagnostics.js";
import { REVIEW_CRITIC_EVIDENCE_ERROR, ReviewCriticEvidence } from "./gjc-review-evidence.js";
import { GJC_REVIEW_EXECUTION_POLICY } from "./gjc-review-policy.js";
import { writeReviewExecutionDiagnostics } from "./review-diagnostic-store.js";
import { sendReviewTerminalAnalysis } from "./review-terminal-handoff.js";

/** Embedding API owns tool authority; stdout carries only the terminal assistant text. */
export async function runReviewProcess(preset: string, prompt: string): Promise<void> {
  const diagnosticPath = process.env.PARANG_REVIEW_DIAGNOSTIC_PATH;
  const terminalSocket = process.env.PARANG_REVIEW_TERMINAL_SOCKET;
  // Host custody metadata is not model context, including the environment of model-invoked tools.
  delete process.env.PARANG_REVIEW_DIAGNOSTIC_PATH;
  delete process.env.PARANG_REVIEW_TERMINAL_SOCKET;
  if ((diagnosticPath === undefined) !== (terminalSocket === undefined))
    throw new Error("Review diagnostic handoff is incomplete");
  const diagnostics = diagnosticPath
    ? new ReviewDiagnosticsObserver((snapshot) => writeReviewExecutionDiagnostics(diagnosticPath, snapshot))
    : undefined;
  diagnostics?.stage("startup");
  const { session, eventBus } = await (async () => {
    const agentDir = process.env.GJC_CODING_AGENT_DIR;
    if (!agentDir) throw new TypeError("Review SDK requires its dedicated provider state directory");
    const [{ SessionManager }, { createAgentSession }] = await Promise.all([
      import("@gajae-code/coding-agent"),
      import("@gajae-code/coding-agent/sdk"),
    ]);
    return createAgentSession({
      ...GJC_REVIEW_EXECUTION_POLICY,
      cwd: process.cwd(),
      agentDir,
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
  }
}

if (import.meta.main) {
  const [preset, ...extra] = process.argv.slice(2);
  if (!preset || extra.length) throw new TypeError("Expected review preset only; host prompt must use stdin");
  const prompt = await Bun.stdin.text();
  if (!prompt.trim()) throw new TypeError("Expected host prompt on stdin");
  await runReviewProcess(preset, prompt);
}
