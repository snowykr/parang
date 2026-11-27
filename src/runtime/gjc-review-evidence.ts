import type { AgentSession, AgentSessionEvent } from "@gajae-code/coding-agent/session/agent-session";

export const REVIEW_CRITIC_EVIDENCE_ERROR = "Review required critic evidence is incomplete or invalid";
/** Which rule rejected, as a fixed non-secret code for retained diagnostics. */
export const REVIEW_CRITIC_REJECTIONS = [
  "task_request",
  "task_context",
  "task_shape",
  "task_repeat",
  "subagent_action",
  "child_agent",
  "child_unadmitted",
  "child_id",
  "child_repeat",
  "child_order",
  "child_failed",
  "child_status",
  "child_yield",
  "incomplete",
] as const;
export type ReviewCriticRejection = (typeof REVIEW_CRITIC_REJECTIONS)[number];
/**
 * Why the SDK answered an initial task call without scheduling a critic, as a
 * fixed code taken from the start of its answer; the answer text is not kept.
 */
export const REVIEW_TASK_REFUSALS = [
  "spawn_gate",
  "unknown_agent",
  "agent_disabled",
  "invalid_tasks",
  "invalid_task_ids",
  "repository_binding",
  "isolation",
  "spawn_denied",
  "background_unavailable",
  "execution_failed",
  "other",
] as const;
export type ReviewTaskRefusal = (typeof REVIEW_TASK_REFUSALS)[number];
const TASK_REFUSAL_PREFIXES: ReadonlyArray<readonly [string, ReviewTaskRefusal]> = [
  ["Task spawn gate rejected", "spawn_gate"],
  ["Unknown agent", "unknown_agent"],
  ["Invalid task ids", "invalid_task_ids"],
  ["Invalid tasks", "invalid_tasks"],
  ["Session repository binding rejected", "repository_binding"],
  ["Task isolation is disabled", "isolation"],
  ["Isolated task execution requires", "isolation"],
  ["Cannot spawn", "spawn_denied"],
  ["Subagent background execution is unavailable", "background_unavailable"],
  ["Task execution failed", "execution_failed"],
];
function taskRefusal(result: unknown): ReviewTaskRefusal {
  const content = record(result)?.content;
  const first = Array.isArray(content) ? record(content[0]) : undefined;
  const text = typeof first?.text === "string" ? first.text : "";
  if (/^Agent "[^"]*" is disabled in settings/.test(text)) return "agent_disabled";
  return TASK_REFUSAL_PREFIXES.find(([prefix]) => text.startsWith(prefix))?.[1] ?? "other";
}
export interface ReviewCriticEvidenceSummary {
  rejection: ReviewCriticRejection | null;
  /** Initial task calls the SDK answered without scheduling any critic. */
  unscheduledInitialCalls: number;
  /** Why the SDK answered the last of those calls so. */
  lastRefusal: ReviewTaskRefusal | null;
}
const AXES = ["A1", "A2", "A3", "A4", "A5"] as const;
type Axis = (typeof AXES)[number];
interface InitialCritic {
  id: string | null;
  started: boolean;
  submitted: boolean;
  progressCompleted: boolean;
  lifecycleCompleted: boolean;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Trusted root-SDK observations, never checkpoint-file or model-text authority.
 * Only five identities and closed flags live in memory; no assignments, messages or result data are retained.
 * This proves dispatch/submission/completion, not semantic quality or independent reasoning.
 */
export class ReviewCriticEvidence {
  private admitted = false;
  /** The validated initial task call whose result has not arrived yet. */
  private pending: string | null = null;
  private validatedCalls = 0;
  private unscheduled = 0;
  private lastRefusal: ReviewTaskRefusal | null = null;
  private rejection: ReviewCriticRejection | null = null;
  private failed = false;
  private initialComplete = false;
  private candidateReady = false;
  private readonly critics = new Map<Axis, InitialCritic>(
    AXES.map((axis) => [
      axis,
      { id: null, started: false, submitted: false, progressCompleted: false, lifecycleCompleted: false },
    ]),
  );

  constructor(private readonly statuses: () => ReturnType<AgentSession["getSubagentLifecycleStatuses"]>) {}

  private reject(reason: ReviewCriticRejection): never {
    this.failed = true;
    this.rejection ??= reason;
    throw new Error(REVIEW_CRITIC_EVIDENCE_ERROR);
  }

  summary(): ReviewCriticEvidenceSummary {
    return { rejection: this.rejection, unscheduledInitialCalls: this.unscheduled, lastRefusal: this.lastRefusal };
  }

  private settled(): boolean {
    return this.statuses().every((status) => status === "completed" || status === "failed" || status === "cancelled");
  }

  observeSession(event: AgentSessionEvent): void {
    if (event.type === "tool_execution_start") {
      this.candidateReady = false;
      if (event.toolName === "task") {
        const args = record(event.args);
        const tasks = args?.tasks;
        if (args?.agent !== "critic" || !Array.isArray(tasks) || tasks.length === 0) this.reject("task_request");
        if (tasks.some((task) => record(task)?.inheritContext !== "none")) this.reject("task_context");
        if (!this.initialComplete) {
          if (this.admitted || this.pending !== null) this.reject("task_repeat");
          const ids = tasks.map((task) => record(task)?.id);
          if (tasks.length !== AXES.length || AXES.some((axis) => ids.filter((id) => id === axis).length !== 1))
            this.reject("task_shape");
          this.pending = event.toolCallId;
          this.validatedCalls += 1;
        }
      } else if (event.toolName === "subagent" && !this.initialComplete) {
        const action = record(event.args)?.action;
        if (action !== "list" && action !== "inspect" && action !== "await") this.reject("subagent_action");
      }
    }
    if (event.type === "tool_execution_end" && this.pending !== null && event.toolCallId === this.pending) {
      this.pending = null;
      // The SDK reports scheduled children as background jobs. A call it answers
      // without one (spawn gate, unknown agent, binding refusal) launched nothing,
      // so it does not consume the single initial cohort; a corrected call may follow.
      if (record(record(event.result)?.details)?.async !== undefined) this.admitted = true;
      else if (!this.admitted) {
        this.unscheduled += 1;
        this.lastRefusal = taskRefusal(event.result);
      }
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
      this.candidateReady =
        event.message.stopReason !== "error" &&
        event.message.stopReason !== "aborted" &&
        !event.message.content.some((part) => part.type === "toolCall") &&
        this.initialComplete &&
        this.settled();
    }
  }

  private initial(value: unknown, progress: boolean): InitialCritic | undefined {
    const payload = record(value);
    if (!payload || payload.agent !== "critic") this.reject("child_agent");
    // A child of a validated initial call proves it was scheduled, even before its result arrives.
    // Two cohorts still cannot both qualify: each axis binds to the first child identity seen.
    if (!this.admitted && this.validatedCalls === 0) this.reject("child_unadmitted");
    this.admitted = true;
    if (this.initialComplete) return undefined;
    const state = progress ? record(payload.progress) : payload;
    const id = state?.id;
    if (typeof id !== "string" || id.length > 512) this.reject("child_id");
    // In-memory sessions can have a generated namespace. SDK indices are not array positions.
    const match = /(?:^|\.)[0-9]+-(A[1-5])$/.exec(id);
    if (!match) this.reject("child_id");
    const critic = this.critics.get(match[1] as Axis)!;
    if (critic.id !== null && critic.id !== id) this.reject("child_id");
    critic.id = id;
    return critic;
  }

  private complete(): void {
    this.initialComplete = [...this.critics.values()].every(
      (critic) => critic.started && critic.submitted && critic.progressCompleted && critic.lifecycleCompleted,
    );
  }

  observeLifecycle(value: unknown): void {
    if (record(value)?.status === "started") this.candidateReady = false;
    const critic = this.initial(value, false);
    if (!critic) return;
    const status = record(value)?.status;
    if (status === "started") {
      if (critic.started) this.reject("child_repeat");
      critic.started = true;
    } else if (status === "completed") {
      if (!critic.started) this.reject("child_order");
      critic.lifecycleCompleted = true;
    } else this.reject("child_failed"); // An initial failure requires a fresh cohort, not a conclusion-informed resume.
    this.complete();
  }

  observeProgress(value: unknown): void {
    const statusValue = record(record(value)?.progress)?.status;
    if (statusValue === "pending" || statusValue === "running") this.candidateReady = false;
    const critic = this.initial(value, true);
    if (!critic) return;
    const progress = record(record(value)?.progress);
    if (progress?.agent !== "critic") this.reject("child_agent");
    const status = progress.status;
    if (status === "failed" || status === "aborted" || status === "paused") this.reject("child_failed");
    if (status === "completed") {
      if (!critic.started) this.reject("child_order");
      const yielded = record(progress.extractedToolData)?.yield;
      const last = Array.isArray(yielded) ? record(yielded.at(-1)) : undefined;
      if (
        last?.status !== "success" ||
        last.data === null ||
        last.data === undefined ||
        (last.error !== null && last.error !== undefined)
      )
        this.reject("child_yield");
      critic.submitted = true;
      critic.progressCompleted = true;
    } else if (status !== "pending" && status !== "running") this.reject("child_status");
    this.complete();
  }

  assertAccepted(): void {
    // An earlier rejection keeps its own rule.
    if (this.failed || !this.candidateReady || !this.initialComplete || !this.settled()) this.reject("incomplete");
  }
}
