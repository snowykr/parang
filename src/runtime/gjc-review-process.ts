// Loaded first: applies `PR_SET_DUMPABLE=0` before the pinned SDK graph loads
// `<GJC_CODING_AGENT_DIR>/.env` into this process. Do not move below an import.
import "./review-process-hardening.js";
import { closeSync, ftruncateSync, openSync } from "node:fs";
import { isAbsolute } from "node:path";
import { AuthBrokerClient, AuthStorage, RemoteAuthCredentialStore } from "@gajae-code/ai/core";
import type { AgentSessionEvent } from "@gajae-code/coding-agent/session/agent-session";
import type { StartupAuthConfigSnapshot } from "@gajae-code/coding-agent/session/startup-auth-config";
import { setProjectDir } from "@gajae-code/utils/dirs";
import { checkNativeReviewAnalysis } from "../review/analysis.js";
import { ReviewDiagnosticsObserver } from "./gjc-review-diagnostics.js";
import { REVIEW_CRITIC_EVIDENCE_ERROR, ReviewCriticEvidence } from "./gjc-review-evidence.js";
import { GJC_REVIEW_EXECUTION_POLICY, REVIEW_CONFIG_EXIT_CODE } from "./gjc-review-policy.js";
import {
  REVIEW_CREDENTIAL_HEADER,
  type ReviewCredentialSnapshot,
  reviewConfigValueResolver,
} from "./gjc-review-provider-view.js";
import {
  admittedCommits,
  analysisSubstance,
  emptySteeringSummary,
  REVIEW_STEERING_TURN_LIMIT,
  type ReviewSteeringReason,
  type ReviewSubstance,
  rawSubstance,
  rejectedEvidence,
  reviewEvidenceReader,
  sameSubstance,
  steeringMessages,
} from "./gjc-review-steering.js";
import {
  REVIEW_CRITIC_WATCHDOG_LIMITS,
  ReviewCriticWatchdog,
  type ReviewCriticWatchdogLimits,
} from "./gjc-review-watchdog.js";
import { disableProcessDumpable } from "./process-hardening.js";
import { writeReviewExecutionDiagnostics } from "./review-diagnostic-store.js";
import { sendReviewTerminalAnalysis } from "./review-terminal-handoff.js";

/**
 * The host stdin is a memfd that still contains the credential envelope after
 * Bun has consumed it. Every ancestor that inherited the descriptor (the
 * supervisor, the shell launch wrapper, bwrap) refers to the same inode, so
 * closing this process's fd 0 alone leaves the envelope readable through their
 * `/proc/<pid>/fd` entries by other host processes of this account. Truncate the shared inode first, then close fd 0 and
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

/** A configuration the review process refuses; it exits with `REVIEW_CONFIG_EXIT_CODE`. */
export class ReviewConfigurationError extends Error {
  override readonly name = "ReviewConfigurationError";
}

/** The host prepends its credential envelope; the model prompt is the remainder. */
export function splitReviewStdin(stdin: string): { credentials?: string; prompt: string } {
  if (!stdin.startsWith(REVIEW_CREDENTIAL_HEADER)) return { prompt: stdin };
  const end = stdin.indexOf("\n", REVIEW_CREDENTIAL_HEADER.length);
  if (end === -1) throw new ReviewConfigurationError("Review credential envelope is incomplete");
  return {
    credentials: stdin.slice(REVIEW_CREDENTIAL_HEADER.length, end),
    prompt: stdin.slice(end + 1),
  };
}

interface ReviewCredentialState {
  readonly authStorage: AuthStorage;
  /** Startup authority the host resolved from the real provider store. */
  readonly startupAuth: StartupAuthConfigSnapshot;
  /** Releases broker background work so the process can exit deterministically. */
  close(): void;
}

/**
 * Credentials live only in broker memory. The review receives an endpoint, a
 * bearer token and the non-secret startup snapshot; refresh runs host-side and
 * no credential row or rotated token is ever written to a model-readable path.
 */
export async function createReviewCredentialState(encoded: string): Promise<ReviewCredentialState> {
  const snapshot = JSON.parse(encoded) as ReviewCredentialSnapshot;
  if (snapshot.version !== 2 || snapshot.broker === null)
    throw new ReviewConfigurationError("Review credential envelope requires a host auth broker");
  const client = new AuthBrokerClient({ url: snapshot.broker.url, token: snapshot.broker.token });
  const initial = await client.fetchSnapshot();
  if (initial.status !== 200) throw new ReviewConfigurationError("Review auth broker returned no initial snapshot");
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
  return { authStorage, startupAuth: snapshot.startupAuth, close: () => store.close() };
}

/**
 * Makes the reviewed checkout the working and SDK project directory.
 *
 * The host starts this process outside the checkout so that neither Bun nor the
 * SDK environment module, both evaluated before the entrypoint body, could load
 * a pull request's bunfig preload or dotenv. The pinned SDK also caches its
 * project directory from the startup cwd when its directory module loads, and
 * its tools and configuration discovery default to that cached value, so a bare
 * `process.chdir` would leave them pointing at the start directory.
 */
export function enterReviewCheckout(checkout: string): void {
  setProjectDir(checkout);
}

export interface ReviewProcessOptions {
  /** Critic watchdog limits; production uses `REVIEW_CRITIC_WATCHDOG_LIMITS`. */
  readonly watchdog?: Partial<ReviewCriticWatchdogLimits>;
}

export async function runReviewProcess(
  preset: string,
  prompt: string,
  credentials?: string,
  options: ReviewProcessOptions = {},
): Promise<void> {
  // Defense in depth for the credential-holding review process: a model-invoked
  // tool is a same-uid descendant and must not read this process's memory. The
  // module-scope call above already closed the window before the SDK loaded;
  // this cached call keeps the guarantee if that import order is ever changed.
  const hardened = disableProcessDumpable();
  if (credentials !== undefined) detachReviewStdin();
  const diagnosticPath = process.env.PARANG_REVIEW_DIAGNOSTIC_PATH;
  const terminalSocket = process.env.PARANG_REVIEW_TERMINAL_SOCKET;
  // Host custody metadata is not model context, including the environment of model-invoked tools.
  delete process.env.PARANG_REVIEW_DIAGNOSTIC_PATH;
  delete process.env.PARANG_REVIEW_TERMINAL_SOCKET;
  if ((diagnosticPath === undefined) !== (terminalSocket === undefined))
    throw new ReviewConfigurationError("Review diagnostic handoff is incomplete");
  const diagnostics = diagnosticPath
    ? new ReviewDiagnosticsObserver((snapshot) => writeReviewExecutionDiagnostics(diagnosticPath, snapshot))
    : undefined;
  diagnostics?.useEvidenceAcceptedAxes();
  diagnostics?.setHardening(hardened);
  diagnostics?.stage("startup");
  let credentialState: ReviewCredentialState | undefined;
  const { session, eventBus } = await (async () => {
    const agentDir = process.env.GJC_CODING_AGENT_DIR;
    if (!agentDir) throw new ReviewConfigurationError("Review SDK requires its dedicated provider state directory");
    const [{ SessionManager }, { createAgentSession }] = await Promise.all([
      import("@gajae-code/coding-agent"),
      import("@gajae-code/coding-agent/sdk"),
    ]);
    credentialState = credentials === undefined ? undefined : await createReviewCredentialState(credentials);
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
  // The coordinator has no `irc` tool, so every task call writes the session's
  // compact context (its user, developer and assistant text) to the
  // `local://subagents/context.md` every critic is told to read. Render it from
  // the host's prompt alone, rendered once: every critic, initial or relaunched,
  // and every countercheck reads the same context, never the coordinator's text
  // (a review it wrote before launching critics included), a compaction summary
  // of it, or the host's steering messages.
  const frozenContext = session.formatCompactContext.call({
    messages: [{ role: "user", content: prompt, timestamp: 0 }],
  } as unknown as typeof session);
  session.formatCompactContext = () => frozenContext;
  const watchdogLimits = { ...REVIEW_CRITIC_WATCHDOG_LIMITS, ...options.watchdog };
  let observationFailure: Error | undefined;
  const criticEvidence = new ReviewCriticEvidence(
    () => session.getSubagentLifecycleStatuses(),
    (axes) => diagnostics?.observeAcceptedAxes(axes),
  );
  // Before the initial five-axis cohort qualifies, steer/resume/pause/cancel are
  // forbidden. A coordinator-only veto blocks them before the subagent tool executes,
  // so the SDK emits pairing-only non-dispatched events and the gate can record
  // recovery instead of latching a rejection for a side effect that never happened.
  const priorBeforeToolCall = session.agent.beforeToolCall;
  const vetoPreCohortControl: NonNullable<typeof session.agent.beforeToolCall> = async (context, signal) => {
    // Compose the SDK's existing guard (lineage binding and TTSR) instead of replacing it.
    const guarded = priorBeforeToolCall ? await priorBeforeToolCall(context, signal) : undefined;
    if (guarded?.block) return guarded;
    if (context.toolCall.name !== "subagent" || !criticEvidence.initialCohortPending()) return guarded;
    const action = context.args.action;
    if (action !== "steer" && action !== "resume" && action !== "pause" && action !== "cancel") return guarded;
    return {
      block: true,
      reason:
        "Subagent steer, resume, pause and cancel are blocked before dispatch until all five initial review axes have completed. Use list, inspect or await, or relaunch a failed axis with a fresh critic task.",
    };
  };
  session.agent.beforeToolCall = vetoPreCohortControl;
  let aborted = false;
  let abortTask: Promise<void> | undefined;
  let abortRejected = false;
  let completed = false;
  const evidenceAborter = new AbortController();
  const abortSession = (): void => {
    evidenceAborter.abort();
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
  // The gate's rule code reaches the diagnostics before the abort checkpoint.
  const gate = (action: () => void) =>
    observe(() => {
      try {
        action();
      } finally {
        diagnostics?.setCriticEvidence(criticEvidence.summary());
      }
    }, REVIEW_CRITIC_EVIDENCE_ERROR);
  const steering = emptySteeringSummary();
  /**
   * The coordinator's latest finished assistant message since the last prompt.
   * Taken from events, not a position in `state.messages`, which compaction rewrites.
   */
  let lastAssistant: Extract<AgentSessionEvent, { type: "message_end" }>["message"] | undefined;
  const unsubscribers: Array<() => void> = [];
  let checkpointTimer: ReturnType<typeof setInterval> | undefined;
  let watchdogTimer: ReturnType<typeof setInterval> | undefined;
  const abort = () => {
    aborted = true;
    abortSession();
    // The SDK's postmortem handler exits the process after its bounded cleanup,
    // possibly before the awaited session settles: record the outcome now.
    if (!completed)
      try {
        diagnostics?.finish("aborted");
      } catch {}
  };
  process.once("SIGTERM", abort);
  process.once("SIGINT", abort);
  try {
    unsubscribers.push(
      session.subscribe((event) => {
        if (event.type === "message_end" && event.message.role === "assistant") lastAssistant = event.message;
        gate(() => criticEvidence.observeSession(event));
        observe(() => diagnostics?.observeSession(event));
      }),
    );
    const [channels, { AsyncJobManager }] = await Promise.all([
      import("@gajae-code/coding-agent/task/types"),
      import("@gajae-code/coding-agent/async/job-manager"),
    ]);
    // The session's job manager is the process-global one: this process runs one top-level session.
    const watchdog = new ReviewCriticWatchdog(
      (id) => AsyncJobManager.instance()?.cancelSubagent(id) ?? false,
      watchdogLimits,
      (reason) => {
        observe(() => criticEvidence.observeWatchdog(reason));
        observe(() => diagnostics?.setCriticWatchdog(watchdog.counts()));
      },
    );
    // The watchdog observes after the gate and diagnostics, so a cancel it makes
    // from inside a listener never precedes the event that listener carries.
    unsubscribers.push(
      eventBus.on(channels.TASK_SUBAGENT_LIFECYCLE_CHANNEL, (event) => {
        gate(() => criticEvidence.observeLifecycle(event));
        observe(() => diagnostics?.observeLifecycle(event));
        watchdog.observeLifecycle(event);
      }),
      eventBus.on(channels.TASK_SUBAGENT_PROGRESS_CHANNEL, (event) => {
        gate(() => criticEvidence.observeProgress(event));
        observe(() => diagnostics?.observeProgress(event));
        watchdog.observeProgress(event);
      }),
      // A critic's buffered events can arrive in one burst that runs no timer
      // until it ends; this listener runs on each of them.
      eventBus.on(channels.TASK_SUBAGENT_EVENT_CHANNEL, (event) => {
        if (diagnostics) observe(() => diagnostics.observeChildEvent(event));
        watchdog.observeChildEvent();
      }),
    );
    // The SDK's own per-critic wall clock, a backstop for the watchdog. The host's
    // provider view drops `task.*` from the mounted configuration, so it is set
    // here; the task executor reads the coordinator's settings for every critic.
    if (watchdogLimits.sdkRuntimeMs > 0) session.settings.override("task.maxRuntimeMs", watchdogLimits.sdkRuntimeMs);
    if (Number.isFinite(watchdogLimits.intervalMs)) {
      watchdogTimer = setInterval(() => watchdog.tick(), watchdogLimits.intervalMs);
      watchdogTimer.unref();
    }
    if (diagnostics) {
      diagnostics.setSessionId(session.sessionId);
      checkpointTimer = setInterval(() => observe(() => diagnostics.checkpoint()), 1_000);
      checkpointTimer.unref();
      diagnostics.stage("activation");
    }
    // The SDK refuses a profile it does not know as invalid input rather than answering false.
    const activated = await session.activateModelProfileForControl(preset).catch((error: unknown) => {
      if ((error as { code?: unknown } | null)?.code === "invalid_input") return false;
      throw error;
    });
    if (!activated) throw new ReviewConfigurationError("Review model preset was not activated");
    if (observationFailure) throw observationFailure;
    diagnostics?.stage("prompt");
    const commits = admittedCommits(prompt);
    const readEvidence = reviewEvidenceReader(process.cwd(), evidenceAborter.signal);
    // A repair may change only what it was asked to fix: the findings' count and
    // dispositions and the verdict stay those of the first result that passed the
    // result check. Before one does, only the finding count of the first readable
    // JSON is kept, unless the rule that failed was that list's own bound.
    let baseline: ReviewSubstance | undefined;
    /**
     * Idle, with no background completion still on its way to the coordinator:
     * `waitForIdle` does not cover a critic result queued for delivery, which
     * starts a turn of its own and may relaunch the axis the host would steer.
     */
    const settle = async (): Promise<void> => {
      const deadline = Date.now() + 30_000;
      for (;;) {
        await session.waitForIdle();
        if (aborted || observationFailure) return;
        // An awaited task pauses the coordinator without entering the ordinary
        // delivery queue. Let the SDK wake it; the review watchdog still applies.
        if (!session.isAwaitingJobs && (!session.getAsyncJobSnapshot()?.delivery.queued || Date.now() > deadline))
          return;
        await Bun.sleep(100);
      }
    };
    type Step = { text: string } | { reason: ReviewSteeringReason; message: string; fail: () => never };
    const failWith = (message: string) => (): never => {
      throw new Error(`${message} after ${steering.turns} steering turns`);
    };
    const critic = (reason: ReviewSteeringReason, message: string): Step => ({
      reason,
      message,
      // An unrecovered critic gate fails with its own rule, as without steering.
      fail: () => {
        criticEvidence.assertAccepted();
        throw new Error(REVIEW_CRITIC_EVIDENCE_ERROR);
      },
    });
    /** Judges only an assistant message produced since the latest prompt. */
    const evaluate = async (): Promise<Step> => {
      const final = lastAssistant;
      if (final?.role === "assistant" && final.stopReason === "aborted") aborted = true;
      if (aborted) throw new Error("Review session was aborted");
      const gate = criticEvidence.state();
      if (gate.kind === "rejected" || gate.kind === "exhausted") {
        criticEvidence.assertAccepted();
        throw new Error(REVIEW_CRITIC_EVIDENCE_ERROR);
      }
      if (gate.kind === "launch") return critic("critic_launch", steeringMessages.critic_launch());
      if (gate.kind === "relaunch") return critic("critic_replacement", steeringMessages.critic_replacement(gate.axes));
      if (gate.kind === "await" && !gate.settled) return critic("critic_await", steeringMessages.critic_await(false));
      const text =
        final?.role === "assistant" &&
        final.stopReason !== "error" &&
        !final.content.some((part) => part.type === "toolCall")
          ? final.content
              .filter((part) => part.type === "text")
              .map((part) => part.text)
              .join("")
          : "";
      if (!text.trim())
        return {
          reason: "final_message",
          message: steeringMessages.final_message(),
          fail: failWith("Review analysis did not produce a terminal assistant result"),
        };
      if (gate.kind === "await") return critic("critic_await", steeringMessages.critic_await(true));
      // Without admitted commits there is nothing to check the result against; the host still checks.
      if (!commits) return { text };
      const checked = checkNativeReviewAnalysis(text, commits.headSha, commits.baseSha);
      if ("error" in checked) {
        // No follow-up may clear this rule: hand the result over unchanged and let the host reject it.
        if (!checked.error.repairable) return { text };
        const raw = rawSubstance(text);
        // A findings list over its bound is no count to keep; an earlier baseline stays.
        if (baseline === undefined && checked.error.path !== "findings") baseline = raw;
        return {
          reason: "result_check",
          message: steeringMessages.result_check(checked.error, raw?.severe ?? false),
          fail: failWith("Review analysis result failed the host result check"),
        };
      }
      const substance = analysisSubstance(checked.analysis);
      if (baseline && !sameSubstance(baseline, substance)) {
        const fail = failWith("Review analysis repair changed its findings or verdict");
        // One request to restore; a second change fails.
        if (steering.byReason.substance > 0) {
          steering.unresolved = "substance";
          fail();
        }
        return { reason: "substance", message: steeringMessages.substance(baseline), fail };
      }
      if (!baseline?.checked) baseline = substance;
      const rejected = await rejectedEvidence(checked.analysis, readEvidence);
      if (rejected.length > 0)
        return {
          reason: "evidence",
          message: steeringMessages.evidence(checked.analysis, rejected),
          fail: failWith("Review analysis finding evidence does not match the admitted source"),
        };
      return { text };
    };
    lastAssistant = undefined;
    await session.prompt(prompt);
    let text: string;
    for (;;) {
      await abortTask;
      if (observationFailure) throw observationFailure;
      if (aborted) throw new Error("Review session was aborted");
      // Background completions can start their own coordinator turn after `prompt` returns.
      await settle();
      const step = await evaluate();
      // An abort during the evidence check fails its reads; that is not a finding to steer.
      if (observationFailure) throw observationFailure;
      if (aborted) throw new Error("Review session was aborted");
      if ("text" in step) {
        text = step.text;
        break;
      }
      if (steering.turns >= REVIEW_STEERING_TURN_LIMIT) {
        steering.unresolved = step.reason;
        step.fail();
      }
      steering.turns += 1;
      steering.byReason[step.reason] += 1;
      diagnostics?.setSteering(steering);
      lastAssistant = undefined;
      // A background completion may have started its own turn; the message then waits for it.
      await session.prompt(step.message, { streamingBehavior: "followUp" });
    }
    if (observationFailure) throw observationFailure;
    if (abortRejected) throw new Error("Review abort cleanup failed");
    if (aborted) throw new Error("Review session was aborted");
    criticEvidence.assertAccepted();
    if (terminalSocket) await sendReviewTerminalAnalysis(terminalSocket, text);
    if (observationFailure) throw observationFailure;
    if (abortRejected) throw new Error("Review abort cleanup failed");
    if (aborted) throw new Error("Review session was aborted");
    criticEvidence.assertAccepted();
    completed = true;
    diagnostics?.finish("completed", true);
    await new Promise<void>((resolve) => process.stdout.write(text, () => resolve()));
  } catch (error) {
    // Includes a final assertAccepted rejection, which does not pass through observe.
    diagnostics?.setCriticEvidence(criticEvidence.summary());
    diagnostics?.setSteering(steering);
    abortSession();
    try {
      diagnostics?.finish(aborted ? "aborted" : "error");
    } catch {
      throw observationFailure ?? new Error("Review execution diagnostic checkpoint failed");
    }
    throw observationFailure ?? error;
  } finally {
    if (checkpointTimer) clearInterval(checkpointTimer);
    if (watchdogTimer) clearInterval(watchdogTimer);
    for (const unsubscribe of unsubscribers) unsubscribe();
    if (session.agent.beforeToolCall === vetoPreCohortControl) {
      if (priorBeforeToolCall) session.agent.beforeToolCall = priorBeforeToolCall;
      else delete session.agent.beforeToolCall;
    }
    process.removeListener("SIGTERM", abort);
    process.removeListener("SIGINT", abort);
    await abortTask;
    await session.dispose().catch((error: unknown) => {
      diagnostics?.finish("error");
      return Promise.reject(error);
    });
    // Cleanup cannot change the exit status: the acknowledged analysis and
    // stdout result are already durable.
    credentialState?.close();
  }
}

/** The entrypoint: argv is the preset and checkout, stdin the credential envelope and prompt. */
export async function reviewProcessMain(options: ReviewProcessOptions = {}): Promise<void> {
  try {
    const [preset, checkout, ...extra] = process.argv.slice(2);
    if (!preset || !checkout || !isAbsolute(checkout) || extra.length)
      throw new ReviewConfigurationError("Expected review preset and checkout only; host prompt must use stdin");
    enterReviewCheckout(checkout);
    const input = splitReviewStdin(await Bun.stdin.text());
    if (!input.prompt.trim()) throw new ReviewConfigurationError("Expected host prompt on stdin");
    await runReviewProcess(preset, input.prompt, input.credentials, options);
    // The SDK's subagent await races its critics against an uncancellable
    // `Bun.sleep(timeout_ms)`. Once the session is disposed that timer is all
    // that keeps the process alive, holding the worker slot for up to the
    // coordinator's last await timeout after the result was handed off.
    process.exit(0);
  } catch (error) {
    if (!(error instanceof ReviewConfigurationError)) throw error;
    // The host does not run a review again that exits with this status.
    process.stderr.write(`${error.name}: ${error.message}\n`);
    process.exit(REVIEW_CONFIG_EXIT_CODE);
  }
}

if (import.meta.main) await reviewProcessMain();
