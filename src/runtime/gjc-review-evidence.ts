import type { AgentSession, AgentSessionEvent } from "@gajae-code/coding-agent/session/agent-session";

export const REVIEW_CRITIC_EVIDENCE_ERROR = "Review required critic evidence is incomplete or invalid";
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

  private reject(): never {
    this.failed = true;
    throw new Error(REVIEW_CRITIC_EVIDENCE_ERROR);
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
        if (args?.agent !== "critic" || !Array.isArray(tasks) || tasks.length === 0) this.reject();
        if (tasks.some((task) => record(task)?.inheritContext !== "none")) this.reject();
        if (!this.initialComplete) {
          if (this.admitted || tasks.length !== AXES.length) this.reject();
          const ids = tasks.map((task) => record(task)?.id);
          if (AXES.some((axis) => ids.filter((id) => id === axis).length !== 1)) this.reject();
          this.admitted = true;
        }
      } else if (event.toolName === "subagent" && !this.initialComplete) {
        const action = record(event.args)?.action;
        if (action !== "list" && action !== "inspect" && action !== "await") this.reject();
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
    if (!payload || payload.agent !== "critic") this.reject();
    if (!this.admitted) this.reject();
    if (this.initialComplete) return undefined;
    const state = progress ? record(payload.progress) : payload;
    const id = state?.id;
    if (typeof id !== "string" || id.length > 512) this.reject();
    // In-memory sessions can have a generated namespace. SDK indices are not array positions.
    const match = /(?:^|\.)[0-9]+-(A[1-5])$/.exec(id);
    if (!match) this.reject();
    const critic = this.critics.get(match[1] as Axis)!;
    if (critic.id !== null && critic.id !== id) this.reject();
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
      if (critic.started) this.reject();
      critic.started = true;
    } else if (status === "completed") {
      if (!critic.started) this.reject();
      critic.lifecycleCompleted = true;
    } else this.reject(); // An initial failure requires a fresh cohort, not a conclusion-informed resume.
    this.complete();
  }

  observeProgress(value: unknown): void {
    const statusValue = record(record(value)?.progress)?.status;
    if (statusValue === "pending" || statusValue === "running") this.candidateReady = false;
    const critic = this.initial(value, true);
    if (!critic) return;
    const progress = record(record(value)?.progress);
    if (progress?.agent !== "critic") this.reject();
    const status = progress.status;
    if (status === "failed" || status === "aborted" || status === "paused") this.reject();
    if (status === "completed") {
      if (!critic.started) this.reject();
      const yielded = record(progress.extractedToolData)?.yield;
      const last = Array.isArray(yielded) ? record(yielded.at(-1)) : undefined;
      if (
        last?.status !== "success" ||
        last.data === null ||
        last.data === undefined ||
        (last.error !== null && last.error !== undefined)
      )
        this.reject();
      critic.submitted = true;
      critic.progressCompleted = true;
    } else if (status !== "pending" && status !== "running") this.reject();
    this.complete();
  }

  assertAccepted(): void {
    if (this.failed || !this.candidateReady || !this.initialComplete || !this.settled()) this.reject();
  }
}
