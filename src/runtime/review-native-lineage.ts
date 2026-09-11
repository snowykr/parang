import { createHash } from "node:crypto";
import type { RunSettlementProof } from "@gajae-code/agent-core";
import type { AsyncJobManager } from "@gajae-code/coding-agent/async/job-manager";
import type { AgentRegistry } from "@gajae-code/coding-agent/registry/agent-registry";
import type { createAgentSession } from "@gajae-code/coding-agent/sdk";
import { taskItemSchema, taskSchema } from "@gajae-code/coding-agent/task/types";
import { z } from "zod/v4";
import { canonicalizeJson, type JsonValue } from "../contracts/canonical.js";

type Session = Awaited<ReturnType<typeof createAgentSession>>["session"];
type Params = ReturnType<typeof taskSchema.parse>;
type Task = ReturnType<typeof taskItemSchema.parse>;
const allocatedTaskSchema = taskItemSchema.extend({ id: z.string().min(1).max(256) });
export interface NativeRunObservation {
  readonly scope: object | undefined;
  yielded: boolean;
  evidenceCount: number;
  inspectionCount: number;
  yieldFailed?: boolean;
  submitted?: boolean;
  terminal?: "completed" | "cancelled";
  proof?: RunSettlementProof;
  settlement?: Promise<void>;
}
export interface NativeFailureReceipt {
  readonly source: "yield" | "agent_failed" | "model_terminal" | "job";
  readonly resourceRunId: string | null;
  readonly code: string;
  readonly message: string;
}
export interface NativeAttemptReceipt {
  readonly subagentId: string;
  readonly agentId: string;
  readonly sessionId: string;
  readonly ownerId: string;
  readonly ownerSessionId: string;
  readonly toolCallId: string;
  readonly jobId: string;
  readonly generation: string;
  readonly contractSha256: string;
  readonly explicitSchema: boolean;
  readonly verificationAssignments?:
    | readonly { readonly candidateId: string; readonly candidateDigest: string }[]
    | undefined;
  readonly status: "failed" | "completed";
  readonly failures: readonly NativeFailureReceipt[];
  readonly resourceRunIds: readonly string[];
  readonly evidenceSequences: readonly number[];
  readonly dispatchOrder: number;
  readonly cleanupOrder: number;
  readonly jobPromiseResolved: true;
  readonly registryRemoved: true;
  readonly disposeResolved: true;
  readonly settlement: "settled";
}
export interface NativeLineageReceipt {
  readonly rootAgentId: string;
  readonly rootSessionId: string;
  readonly attempts: readonly NativeAttemptReceipt[];
  readonly replacements: readonly {
    readonly failedSubagentId: string;
    readonly replacementSubagentId: string;
  }[];
}
interface Dispatch {
  readonly owner: Session;
  readonly ownerId: string;
  readonly ownerSessionId: string;
  readonly toolCallId: string;
  readonly params: Params;
  readonly order: number;
  readonly eligibleFailures: ReadonlySet<string>;
  readonly matched: Set<number>;
  ended: boolean;
}
interface Attempt {
  readonly id: string;
  readonly dispatch: Dispatch;
  readonly jobId: string;
  readonly generation: string;
  readonly contract: string;
  readonly explicitSchema: boolean;
  readonly failures: NativeFailureReceipt[];
  readonly evidence: number[];
  session?: Session;
  sessionId?: string;
  status?: "completed" | "failed";
  jobResolved: boolean;
  removed: boolean;
  disposeResolved: boolean;
  cleanup?: Promise<void>;
  cleanupOrder?: number;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function identity(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 256) throw new Error("Invalid native lineage identity");
  return value;
}
function taskContract(params: Params, task: Task, binding: unknown): Record<string, unknown> {
  const { tasks: _tasks, ...options } = params;
  const { id: _id, description: _description, ...assignment } = task;
  return { ...options, task: { ...assignment, repositoryBinding: binding } };
}

function verificationAssignments(context: string | undefined): NativeAttemptReceipt["verificationAssignments"] {
  const prefix = "PARANG_REVIEW_VERIFICATION=";
  const matches = (context ?? "").split("\n").filter((line) => line.startsWith(prefix));
  if (matches.length === 0) return undefined;
  if (matches.length !== 1) throw new Error("Ambiguous native verification assignment");
  const bindings = z
    .array(
      z.strictObject({ candidateId: z.string().min(1).max(256), candidateDigest: z.string().regex(/^[a-f0-9]{64}$/) }),
    )
    .min(1)
    .max(256)
    .parse(JSON.parse(matches[0]!.slice(prefix.length)));
  if (new Set(bindings.map((binding) => binding.candidateId)).size !== bindings.length)
    throw new Error("Duplicate candidate in native verification assignment");
  return Object.freeze(bindings.map((binding) => Object.freeze(binding)));
}

/** Observes native ownership only: never launches, resumes, cancels, or rewrites a job. */
export class ReviewNativeLineage {
  readonly #dispatches = new Map<string, Dispatch>();
  readonly #attempts = new Map<string, Attempt>();
  readonly #sessions = new Map<Session, Attempt>();
  #order = 0;
  #bytes = 0;
  constructor(
    readonly root: Session,
    readonly manager: AsyncJobManager,
    readonly agents: AgentRegistry,
    readonly runs: (session: Session) => ReadonlyMap<string, NativeRunObservation>,
    readonly encode: (value: unknown, maximum: number) => string,
    readonly wait: (work: Promise<void>) => Promise<void>,
    readonly fail: (error: unknown) => Error,
  ) {
    identity(root.getAgentId());
    identity(root.sessionManager.getSessionId());
  }
  #json(value: unknown): string {
    // All values pass the bootstrap's cycle/accessor/depth/byte fence before canonicalization.
    return canonicalizeJson(JSON.parse(this.encode(value, 1_048_576)) as JsonValue);
  }
  #reserve(bytes: number): void {
    this.#bytes += bytes;
    if (this.#bytes > 8 * 1_024 * 1_024) throw new Error("Native lineage exceeds its byte limit");
  }
  dispatch(owner: Session, toolCallId: string, args: unknown): void {
    if (owner !== this.root) this.bind(owner);
    for (const attempt of this.#attempts.values()) this.#markClean(attempt);
    if (this.#dispatches.size >= 256) throw new Error("Native dispatch limit exceeded");
    const raw = this.encode(args, 1_048_576);
    this.#reserve(Buffer.byteLength(raw));
    const params: Params = taskSchema.parse(JSON.parse(raw));
    if (!params.tasks.length || params.tasks.length > 256) throw new Error("Invalid native task batch");
    const ownerId = identity(owner.getAgentId());
    const ownerSessionId = identity(owner.sessionManager.getSessionId());
    const key = JSON.stringify([ownerSessionId, identity(toolCallId)]);
    if (this.#dispatches.has(key)) throw new Error("Native task dispatch identity reused");
    this.#dispatches.set(key, {
      owner,
      ownerId,
      ownerSessionId,
      toolCallId,
      params,
      order: ++this.#order,
      eligibleFailures: new Set(
        [...this.#attempts.values()]
          .filter((attempt) => attempt.status === "failed" && attempt.cleanupOrder !== undefined)
          .map((attempt) => attempt.id),
      ),
      matched: new Set(),
      ended: false,
    });
  }
  endDispatch(owner: Session, toolCallId: string): void {
    const dispatch = this.#dispatches.get(JSON.stringify([owner.sessionManager.getSessionId(), toolCallId]));
    if (!dispatch) throw new Error("Native task dispatch is unknown");
    // TaskTool registers the job, descriptor, and subagent record in one
    // synchronous execute stack. The manager's register onChange precedes the
    // latter two. Reconcile immediately when records are visible, but retain
    // an unfinished dispatch until the manager's record registration callback
    // arrives; receipt/finalization still rejects any unresolved allocation.
    this.refresh();
    if (dispatch.matched.size !== dispatch.params.tasks.length) {
      const records = this.manager.getSubagentRecords();
      const owned = records.filter((record) => record.ownerId === dispatch.ownerId);
      if (owned.length === 0)
        throw new Error(`Native task allocation has no owner-matched record (records=${records.length}, ownerMatches=0)`);
    }
    dispatch.ended = true;
  }
  refresh(): void {
    const owners = new Set([...this.#dispatches.values()].map((dispatch) => dispatch.ownerId));
    for (const ownerId of owners) {
      for (const record of this.manager.getSubagentRecords({ ownerId })) {
        if (record.ownerId !== ownerId || !record.currentJobId || !record.currentJobGeneration)
          throw new Error("Native task record lacks generation ownership");
        let attempt = this.#attempts.get(record.subagentId);
        if (attempt && (attempt.jobId !== record.currentJobId || attempt.generation !== record.currentJobGeneration))
          throw new Error("Native task generation changed without a new dispatch");
        const job = this.manager.getJob(record.currentJobId);
        if (!job) {
          if (!attempt?.status || !attempt.jobResolved) throw new Error("Native job evicted before observation");
          continue;
        }
        if (
          job.generation !== record.currentJobGeneration ||
          job.ownerId !== ownerId ||
          job.type !== "task" ||
          job.metadata?.subagent?.id !== record.subagentId
        )
          throw new Error("Native task job provenance mismatch");
        if (!attempt) {
          // register() notifies before registerResumeDescriptor/registerSubagentRecord.
          // No ID-prefix or message parsing can substitute for the eventual descriptor.
          const descriptor = this.manager.getResumeDescriptor(record.subagentId, { ownerId });
          if (!descriptor) {
            if (job.status !== "running") throw new Error("Native terminal job has no descriptor");
            continue;
          }
          if (descriptor.ownerId !== ownerId || descriptor.subagentId !== record.subagentId || !object(descriptor.data))
            throw new Error("Invalid native resume descriptor ownership");
          const data = descriptor.data;
          this.#json(data.params);
          this.#json(data.task);
          const params: Params = taskSchema.parse(data.params);
          const task = allocatedTaskSchema.parse(data.task);
          const dispatches = [...this.#dispatches.values()].filter(
            (dispatch) => dispatch.ownerId === ownerId && dispatch.toolCallId === data.toolCallId,
          );
          if (dispatches.length !== 1) throw new Error("Native descriptor has no unique observed dispatch");
          const dispatch = dispatches[0]!;
          const { tasks: descriptorTasks, ...descriptorOptions } = params;
          const { tasks: requestedTasks, ...requestedOptions } = dispatch.params;
          const mismatch = [
            this.#json(descriptorOptions) !== this.#json(requestedOptions) ? "params" : undefined,
            task.id !== record.subagentId ? "subagent" : undefined,
            !task.repositoryBinding || this.#json(task.repositoryBinding) !== this.#json(data.repositoryBinding)
              ? "binding"
              : undefined,
            job.metadata.subagent.agent !== params.agent ? "agent" : undefined,
            job.metadata.subagent.assignment !== task.assignment.trim() ? "assignment" : undefined,
          ].filter((value): value is string => value !== undefined);
          if (mismatch.length) throw new Error(`Native descriptor contract mismatch (${mismatch.join(",")})`);
          const candidates = dispatch.params.tasks
            .map((requested, index) => ({ requested, index }))
            .filter(
              ({ requested, index }) =>
                !dispatch.matched.has(index) &&
                requested.description === task.description &&
                this.#json(task.repositoryBinding) === this.#json(data.repositoryBinding) &&
                this.#json(taskContract(params, requested, task.repositoryBinding)) ===
                  this.#json(taskContract(params, task, task.repositoryBinding)),
            );
          if (candidates.length !== 1) throw new Error("Native task allocation is ambiguous");
          dispatch.matched.add(candidates[0]!.index);
          if (this.#attempts.size >= 256) throw new Error("Native task attempt limit exceeded");
          const contract = this.#json(taskContract(params, task, task.repositoryBinding));
          this.#reserve(Buffer.byteLength(contract));
          attempt = {
            id: identity(record.subagentId),
            dispatch,
            jobId: identity(job.id),
            generation: identity(job.generation),
            contract,
            explicitSchema: "schema" in params && typeof params.schema === "string" && params.schema.length > 0,
            failures: [],
            evidence: [],
            jobResolved: false,
            removed: false,
            disposeResolved: false,
          };
          this.#attempts.set(attempt.id, attempt);
          const promise = this.manager.getJobPromise(job.id, job.generation);
          if (!promise) throw new Error("Native job promise is unavailable");
          const captured = attempt;
          void promise.then(
            () => {
              try {
                captured.jobResolved = true;
                this.#cleanup(captured);
                this.#markClean(captured);
              } catch (error) {
                this.fail(error);
              }
            },
            (error) => {
              this.fail(error);
            },
          );
        }
        if (job.status === "cancelled" || job.status === "paused")
          throw new Error("Native job was cancelled or paused");
        if (job.status !== "running") {
          if (attempt.status && attempt.status !== job.status) throw new Error("Native terminal job status changed");
          if (!attempt.status) {
            attempt.status = job.status;
            if (job.status === "failed") {
              if (!attempt.session || !attempt.explicitSchema)
                throw new Error("Native failure has no explicit task provenance");
              this.failure(attempt.session, "job", null, "failed", job.errorText ?? "Native job failed");
            }
          }
        }
        const session = this.agents.get(attempt.id)?.session;
        if (session) this.#bind(attempt, session);
        this.#cleanup(attempt);
      }
    }
  }
  #bind(attempt: Attempt, session: Session): void {
    const sessionId = identity(session.sessionManager.getSessionId());
    if (
      session === this.root ||
      session.getAgentId() !== attempt.id ||
      session.taskDepth !== attempt.dispatch.owner.taskDepth + 1 ||
      (attempt.session && (attempt.session !== session || attempt.sessionId !== sessionId)) ||
      (this.#sessions.has(session) && this.#sessions.get(session) !== attempt)
    )
      throw new Error("Native child session provenance mismatch");
    attempt.session = session;
    attempt.sessionId = sessionId;
    this.#sessions.set(session, attempt);
  }
  bind(session: Session): void {
    if (session === this.root) return;
    this.refresh();
    const id = identity(session.getAgentId());
    const attempt = this.#attempts.get(id);
    if (!attempt || this.agents.get(id)?.session !== session)
      throw new Error("Native child has no observed task allocation");
    this.#bind(attempt, session);
  }
  removed(id: string, session: Session): void {
    if (session === this.root) return;
    const attempt = this.#attempts.get(id);
    if (!attempt || attempt.session !== session || this.agents.get(id))
      throw new Error("Native removal has no captured task session");
    attempt.removed = true;
    this.#cleanup(attempt);
  }
  failure(
    session: Session,
    source: NativeFailureReceipt["source"],
    resourceRunId: string | null,
    code: string,
    message: string,
  ): void {
    const attempt = this.#sessions.get(session);
    if (!attempt?.explicitSchema) throw new Error("Native failure has no explicit task provenance");
    if (attempt.failures.length >= 64) throw new Error("Native failure record limit exceeded");
    const receipt = Object.freeze({
      source,
      resourceRunId,
      code: code.slice(0, 256),
      message: message.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 1_024),
    });
    this.#reserve(Buffer.byteLength(this.#json(receipt)));
    attempt.failures.push(receipt);
  }
  evidence(session: Session, sequence: number): void {
    if (session === this.root) return;
    const attempt = this.#sessions.get(session);
    if (!attempt) throw new Error("Native evidence has no task provenance");
    attempt.evidence.push(sequence);
  }
  #cleanup(attempt: Attempt): void {
    if (attempt.cleanup || !attempt.removed || !attempt.session?.isDisposed) return;
    const session = attempt.session;
    // isDisposed alone is not proof. Join only a disposal already begun by native ownership.
    attempt.cleanup = this.wait(session.dispose())
      .then(() => {
        attempt.disposeResolved = true;
        this.#markClean(attempt);
      })
      .catch((error) => {
        this.fail(error);
      });
  }
  #markClean(attempt: Attempt): void {
    if (
      attempt.cleanupOrder !== undefined ||
      !attempt.status ||
      !attempt.jobResolved ||
      !attempt.disposeResolved ||
      !attempt.removed ||
      !attempt.session
    )
      return;
    const runs = this.runs(attempt.session);
    if (!runs.size || [...runs.values()].some((run) => !run.terminal || run.proof?.status !== "settled")) return;
    attempt.cleanupOrder = ++this.#order;
  }
  settled(session: Session): void {
    const attempt = this.#sessions.get(session);
    if (attempt) this.#markClean(attempt);
  }
  requireFailedJob(owner: Session, jobId: string): void {
    const job = this.manager.getJob(jobId);
    if (!job || job.ownerId !== owner.getAgentId() || job.status !== "failed")
      throw new Error("Native failed job snapshot lost generation ownership");
    if (
      ![...this.#attempts.values()].some(
        (attempt) =>
          attempt.jobId === jobId &&
          attempt.generation === job.generation &&
          attempt.dispatch.owner === owner &&
          attempt.status === "failed",
      )
    )
      throw new Error("Native failed job has no retained attempt provenance");
  }
  async waitForCleanup(): Promise<void> {
    this.refresh();
    await Promise.all([...this.#attempts.values()].map((attempt) => attempt.cleanup));
  }
  receipt(): NativeLineageReceipt {
    this.refresh();
    const attempts: NativeAttemptReceipt[] = [];
    for (const dispatch of this.#dispatches.values()) {
      if (!dispatch.ended || dispatch.matched.size !== dispatch.params.tasks.length)
        throw new Error("Native task dispatch remains unresolved");
    }
    for (const attempt of this.#attempts.values()) {
      this.#markClean(attempt);
      if (!attempt.session || !attempt.sessionId || !attempt.status || attempt.cleanupOrder === undefined)
        throw new Error("Native attempt lacks terminal cleanup proof");
      if (attempt.status === "completed" && attempt.failures.length)
        throw new Error("Native failed session cannot be relabeled successful");
      const params = attempt.dispatch.params;
      const assigned = verificationAssignments(
        "context" in params && typeof params.context === "string" ? params.context : undefined,
      );
      attempts.push(
        Object.freeze({
          subagentId: attempt.id,
          agentId: identity(attempt.session.getAgentId()),
          sessionId: attempt.sessionId,
          ownerId: attempt.dispatch.ownerId,
          ownerSessionId: attempt.dispatch.ownerSessionId,
          toolCallId: attempt.dispatch.toolCallId,
          jobId: attempt.jobId,
          generation: attempt.generation,
          contractSha256: createHash("sha256").update(attempt.contract).digest("hex"),
          explicitSchema: attempt.explicitSchema,
          ...(assigned === undefined ? {} : { verificationAssignments: assigned }),
          status: attempt.status,
          failures: Object.freeze([...attempt.failures]),
          resourceRunIds: Object.freeze([...this.runs(attempt.session).keys()]),
          evidenceSequences: Object.freeze([...attempt.evidence]),
          dispatchOrder: attempt.dispatch.order,
          cleanupOrder: attempt.cleanupOrder,
          jobPromiseResolved: true,
          registryRemoved: true,
          disposeResolved: true,
          settlement: "settled",
        }),
      );
    }
    const replacements: NativeLineageReceipt["replacements"][number][] = [];
    const used = new Set<string>();
    for (const failed of this.#attempts.values()) {
      if (failed.status !== "failed") continue;
      const matches = [...this.#attempts.values()].filter(
        (candidate) =>
          candidate.status === "completed" &&
          candidate.explicitSchema &&
          candidate.evidence.length > 0 &&
          candidate.id !== failed.id &&
          candidate.dispatch.owner === failed.dispatch.owner &&
          candidate.contract === failed.contract &&
          candidate.dispatch.eligibleFailures.has(failed.id),
      );
      if (matches.length !== 1 || used.has(matches[0]!.id))
        throw new Error("Native failed attempt lacks one unambiguous same-contract replacement");
      used.add(matches[0]!.id);
      replacements.push(Object.freeze({ failedSubagentId: failed.id, replacementSubagentId: matches[0]!.id }));
    }
    return Object.freeze({
      rootAgentId: identity(this.root.getAgentId()),
      rootSessionId: identity(this.root.sessionManager.getSessionId()),
      attempts: Object.freeze(attempts),
      replacements: Object.freeze(replacements),
    });
  }
}
