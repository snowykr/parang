import { createHash } from "node:crypto";
import type { RunSettlementProof } from "@gajae-code/agent-core";
import type { createAgentSession } from "@gajae-code/coding-agent/sdk";
import { taskItemSchema, taskSchema } from "@gajae-code/coding-agent/task/types";
import { z } from "zod/v4";
import { canonicalizeJson, type JsonValue } from "../contracts/canonical.js";

type Session = Awaited<ReturnType<typeof createAgentSession>>["session"];
type Params = ReturnType<typeof taskSchema.parse>;
type Task = ReturnType<typeof taskItemSchema.parse>;
interface TaskSubagentAllocationV1 {
  readonly version: 1;
  readonly ownerSessionId: string;
  readonly ownerId: string;
  readonly toolCallId: string;
  readonly subagentId: string;
  readonly jobId: string;
  readonly jobGeneration: string;
  readonly taskIndex: number;
  readonly taskId: string;
  readonly replayOfFailedSubagentId?: string | undefined;
}
interface TaskSubagentProvenanceEventV1 {
  readonly version: 1;
  readonly kind:
    | "allocated"
    | "agent_start"
    | "turn_start"
    | "turn_end"
    | "agent_end"
    | "runtime_limit"
    | "job_terminal";
  readonly allocation: TaskSubagentAllocationV1;
  readonly childSessionId?: string;
  readonly resourceRunId?: string;
  readonly terminalStatus?: "completed" | "failed" | "cancelled" | "paused";
}
export interface NativePendingDispatchEnvelope {
  readonly executionArgs: unknown;
  /** Host-only descriptor selected before allocation and bound only at allocation. */
  readonly childRecordCapability: ChildRecordCapabilityDescriptorV1;
  readonly replayFailedAttemptId?: string | undefined;
}
interface AllocatedDispatchFacts {
  readonly envelopePresent: boolean;
  readonly envelopeReplayParentPresent: boolean;
  readonly allocationMarkerPresent: boolean;
  readonly taskToolStarted: boolean;
}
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
  /** Manager-owned terminal category; never derived from errorText/resultText. */
  readonly terminalCategory?:
    | "setup_failure"
    | "local_buffer_overflow"
    | "local_snapshot_failure"
    | "local_error"
    | "delivery_failure"
    | undefined;
  readonly message: string;
}
export interface NativeAttemptBinding {
  readonly ownerId: string;
  readonly ownerSessionId: string;
  readonly subagentId: string;
  readonly sessionId: string;
  readonly jobId: string;
  readonly generation: string;
}
export type ChildRecordCapabilityDescriptorV1 =
  | { readonly version: 1; readonly role: "investigation"; readonly requiredStage?: "initial" | "omission" }
  | {
      readonly version: 1;
      readonly role: "verifier";
      readonly assignments: readonly { readonly candidateId: string; readonly candidateDigest: string }[];
    };
export interface ChildRecordCapabilityV1 {
  readonly binding: NativeAttemptBinding;
  readonly descriptor: ChildRecordCapabilityDescriptorV1;
  readonly descriptorSha256: string;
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
  /** Host-bound parent of an exact replay dispatch; absent for ordinary tasks. */
  readonly replayOfFailedSubagentId?: string | undefined;
  readonly explicitSchema: boolean;
  /** Host-derived verifier projection; never parsed from task context. */
  readonly verificationAssignments?:
    | readonly { readonly candidateId: string; readonly candidateDigest: string }[]
    | undefined;
  readonly status: "failed" | "completed";
  /** Failed before any child resource run began; allocation/terminal/disposal prove lifecycle. */
  readonly allocationOnlyFailure?: true | undefined;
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
export interface NativeDispatchAllocation {
  readonly expected: number;
  readonly matched: number;
  /** Immutable v1 allocation facts have fenced every requested task. */
  readonly admissionMatched: boolean;
  readonly complete: boolean;
}
interface AllocationWitness {
  readonly rootSessionId: string;
  readonly toolCallId: string;
  readonly ownerId: string;
  readonly subagentId: string;
  readonly jobId: string;
  readonly generation: string;
  readonly taskIndex: number;
  readonly taskId: string;
  readonly replayOfFailedSubagentId?: string;
}
interface Dispatch {
  readonly owner: Session;
  readonly ownerId: string;
  readonly ownerSessionId: string;
  readonly toolCallId: string;
  readonly params: Params;
  readonly capabilities: readonly ChildRecordCapabilityDescriptorV1[];
  readonly order: number;
  readonly eligibleFailures: ReadonlySet<string>;
  /** Set only after the immutable allocation event carries the authorized marker. */
  replayOf?: Attempt;
  /** Host authorization awaiting its allocation-event marker. */
  readonly replayAuthorized?: Attempt;
  readonly matched: Set<number>;
  allocations: Map<string, Readonly<AllocationWitness>>;
  ended: boolean;
}
interface Attempt {
  readonly id: string;
  readonly dispatch: Dispatch;
  readonly jobId: string;
  readonly generation: string;
  readonly contract: string;
  readonly requestedTask: Task;
  readonly capability: ChildRecordCapabilityDescriptorV1;
  readonly explicitSchema: boolean;
  readonly failures: NativeFailureReceipt[];
  readonly evidence: number[];
  session?: Session;
  sessionId?: string;
  status?: "completed" | "failed";
  jobResolved: boolean;
  terminalStatus?: "completed" | "failed" | "cancelled" | "paused";
  readonly openRuns: Set<string>;
  readonly resourceRuns: Set<string>;
  runtimeLimitRunId?: string;
  runtimeLimitDomain?: object;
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
function pendingDispatchEnvelope(value: unknown): value is NativePendingDispatchEnvelope {
  return (
    object(value) &&
    Object.hasOwn(value, "executionArgs") &&
    (value.replayFailedAttemptId === undefined || typeof value.replayFailedAttemptId === "string")
  );
}
const childRecordCapabilityDescriptorSchema = z.discriminatedUnion("role", [
  z.strictObject({
    version: z.literal(1),
    role: z.literal("investigation"),
    requiredStage: z.enum(["initial", "omission"]).optional(),
  }),
  z.strictObject({
    version: z.literal(1),
    role: z.literal("verifier"),
    assignments: z
      .array(
        z.strictObject({
          candidateId: z.string().min(1).max(256),
          candidateDigest: z.string().regex(/^[a-f0-9]{64}$/),
        }),
      )
      .min(1)
      .max(256),
  }),
]);

export function parseChildRecordCapabilityDescriptor(value: unknown): ChildRecordCapabilityDescriptorV1 {
  const descriptor = childRecordCapabilityDescriptorSchema.parse(value);
  if (
    descriptor.role === "verifier" &&
    new Set(descriptor.assignments.map((entry) => entry.candidateId)).size !== descriptor.assignments.length
  )
    throw new Error("Duplicate candidate in child record capability");
  if (descriptor.role === "investigation")
    return Object.freeze({
      version: 1,
      role: "investigation",
      ...(descriptor.requiredStage === undefined ? {} : { requiredStage: descriptor.requiredStage }),
    });
  return Object.freeze({
    version: 1,
    role: "verifier",
    assignments: Object.freeze(descriptor.assignments.map((entry) => Object.freeze({ ...entry }))),
  });
}

/** Observes native ownership only: never launches, resumes, cancels, or rewrites a job. */
export class ReviewNativeLineage {
  readonly #replays = new Map<string, { failed: Attempt; params: Params; issued: number }>();
  /** One exact replay contract awaiting the owner's next task dispatch. */
  readonly #pendingReplayAuthorizations = new Map<string, { failed: Attempt; arguments: string }>();
  readonly #preparedCapabilities = new Map<string, readonly ChildRecordCapabilityDescriptorV1[]>();
  readonly #dispatches = new Map<string, Dispatch>();
  readonly #attempts = new Map<string, Attempt>();
  readonly #sessions = new Map<Session, Attempt>();
  readonly #pendingSessions = new Map<string, Session>();
  #order = 0;
  #bytes = 0;
  constructor(
    readonly root: Session,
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
  prepareDispatch(
    owner: Session,
    toolCallId: string,
    capabilities: readonly ChildRecordCapabilityDescriptorV1[],
  ): void {
    if (owner !== this.root) throw new Error("Child task dispatch cannot issue record capabilities");
    const key = JSON.stringify([owner.sessionManager.getSessionId(), identity(toolCallId)]);
    if (this.#preparedCapabilities.has(key) || capabilities.length === 0 || capabilities.length > 256)
      throw new Error("Invalid child record capability dispatch");
    this.#preparedCapabilities.set(
      key,
      Object.freeze(capabilities.map((capability) => parseChildRecordCapabilityDescriptor(capability))),
    );
  }
  #rootSessionKey(): string {
    return identity(this.root.sessionManager.getSessionId());
  }
  /** Validates an owner's one-shot exact replay contract before host envelope transfer. */
  authorizedReplay(
    owner: Session,
    _toolCallId: string,
    args: unknown,
  ): Readonly<{ capability: ChildRecordCapabilityDescriptorV1; replayFailedAttemptId: string }> | undefined {
    const pendingKey = this.#rootSessionKey();
    const authorization = this.#pendingReplayAuthorizations.get(pendingKey);
    if (!authorization) return;
    this.#requireReplayCapacity(authorization.failed);
    let arguments_: string;
    try {
      arguments_ = this.#json(args);
    } catch (error) {
      this.#pendingReplayAuthorizations.delete(pendingKey);
      throw error;
    }
    if (authorization.arguments !== arguments_) {
      this.#pendingReplayAuthorizations.delete(pendingKey);
      throw new Error("Native task replay authorization arguments are invalid");
    }
    this.#pendingReplayAuthorizations.delete(pendingKey);
    return Object.freeze({
      capability: authorization.failed.capability,
      replayFailedAttemptId: authorization.failed.id,
    });
  }
  clearReplayAuthorization(owner: Session, _toolCallId: string): void {
    this.#pendingReplayAuthorizations.delete(this.#rootSessionKey());
  }
  dispatch(owner: Session, toolCallId: string, input: NativePendingDispatchEnvelope): void;
  dispatch(
    owner: Session,
    toolCallId: string,
    input: unknown,
    replay?: Omit<NativePendingDispatchEnvelope, "executionArgs">,
  ): void;
  dispatch(
    owner: Session,
    toolCallId: string,
    input: unknown,
    replay?: Omit<NativePendingDispatchEnvelope, "executionArgs">,
  ): void {
    if (owner !== this.root) this.bind(owner);
    for (const attempt of this.#attempts.values()) this.#markClean(attempt);
    if (this.#dispatches.size >= 256) throw new Error("Native dispatch limit exceeded");
    const envelope = pendingDispatchEnvelope(input)
      ? input
      : Object.freeze({ executionArgs: input, ...(replay?.replayFailedAttemptId === undefined ? {} : replay) });
    const raw = this.encode(envelope.executionArgs, 1_048_576);
    this.#reserve(Buffer.byteLength(raw));
    const params: Params = taskSchema.parse(JSON.parse(raw));
    if (!params.tasks.length || params.tasks.length > 256) throw new Error("Invalid native task batch");
    const ownerId = identity(owner.getAgentId());
    const ownerSessionId = identity(owner.sessionManager.getSessionId());
    const key = JSON.stringify([ownerSessionId, identity(toolCallId)]);
    if (this.#dispatches.has(key)) throw new Error("Native task dispatch identity reused");
    const capabilities =
      this.#preparedCapabilities.get(key) ??
      Object.freeze(
        params.tasks.map(() => parseChildRecordCapabilityDescriptor({ version: 1, role: "investigation" })),
      );
    this.#preparedCapabilities.delete(key);
    if (capabilities.length !== params.tasks.length)
      throw new Error("Native task dispatch lacks host record capabilities");
    const eligibleFailures = new Set(
      [...this.#attempts.values()]
        .filter((attempt) => attempt.status === "failed" && attempt.cleanupOrder !== undefined)
        .map((attempt) => attempt.id),
    );
    const replayOf =
      envelope.replayFailedAttemptId === undefined
        ? undefined
        : this.#replayAttempt(
            owner,
            ownerId,
            ownerSessionId,
            params,
            capabilities,
            eligibleFailures,
            envelope.replayFailedAttemptId,
          );
    this.#dispatches.set(key, {
      owner,
      ownerId,
      ownerSessionId,
      toolCallId,
      params,
      capabilities,
      order: ++this.#order,
      eligibleFailures,
      ...(replayOf === undefined ? {} : { replayAuthorized: replayOf }),
      matched: new Set(),
      allocations: new Map(),
      ended: false,
    });
  }
  /**
   * V1 allocation is the authoritative point at which a validated host
   * envelope becomes a lineage dispatch. This prevents mutable pre-hook
   * arguments from creating an ownership record.
   */
  dispatchAllocated(
    owner: Session,
    event: TaskSubagentProvenanceEventV1,
    envelope: NativePendingDispatchEnvelope,
    taskToolStarted: boolean,
  ): void {
    if (
      !object(event) ||
      event.version !== 1 ||
      event.kind !== "allocated" ||
      !event.allocation ||
      event.allocation.version !== 1
    )
      throw new Error("Invalid native task allocation provenance event");
    const allocation = event.allocation;
    if (
      identity(allocation.ownerSessionId) !== owner.sessionManager.getSessionId() ||
      identity(allocation.ownerId) !== owner.getAgentId()
    )
      throw new Error("Native task allocation provenance owner mismatch");
    this.dispatch(owner, identity(allocation.toolCallId), envelope);
    this.provenance(event, {
      envelopePresent: true,
      envelopeReplayParentPresent: envelope.replayFailedAttemptId !== undefined,
      allocationMarkerPresent: allocation.replayOfFailedSubagentId !== undefined,
      taskToolStarted,
    });
  }
  #replayAttempt(
    owner: Session,
    ownerId: string,
    ownerSessionId: string,
    params: Params,
    capabilities: readonly ChildRecordCapabilityDescriptorV1[],
    eligibleFailures: ReadonlySet<string>,
    replayFailedAttemptId: string,
  ): Attempt {
    const failed = this.#attempts.get(identity(replayFailedAttemptId));
    if (
      !failed ||
      failed.dispatch.owner !== owner ||
      failed.dispatch.ownerId !== ownerId ||
      failed.dispatch.ownerSessionId !== ownerSessionId ||
      failed.status !== "failed" ||
      failed.terminalStatus !== "failed" ||
      failed.cleanupOrder === undefined ||
      !eligibleFailures.has(failed.id) ||
      params.tasks.length !== 1 ||
      capabilities.length !== 1 ||
      this.#json(capabilities[0]) !== this.#json(failed.capability) ||
      this.#taskContract(params, params.tasks[0]!, capabilities[0]!) !== failed.contract
    )
      throw new Error("Native task replay dispatch authorization is invalid");
    this.#requireReplayCapacity(failed);
    return failed;
  }
  #requireReplayCapacity(failed: Attempt): void {
    let ancestor = failed;
    while (ancestor.dispatch.replayOf) ancestor = ancestor.dispatch.replayOf;
    const replacements = [...this.#attempts.values()].filter(
      (candidate) => candidate !== ancestor && this.#isReplayDescendant(candidate, ancestor),
    );
    if (replacements.length >= 2) throw new Error("Native task replay allocation budget exhausted");
  }
  #taskContract(params: Params, requested: Task, capability: ChildRecordCapabilityDescriptorV1): string {
    const { tasks: _tasks, ...options } = params;
    const { id: _id, description: _description, ...assignment } = requested;
    return this.#json({ options, assignment, capability });
  }
  endDispatch(owner: Session, toolCallId: string): void {
    const dispatch = this.#dispatches.get(JSON.stringify([owner.sessionManager.getSessionId(), toolCallId]));
    if (!dispatch) throw new Error("Native task dispatch is unknown");
    dispatch.ended = true;
    this.refresh();
  }
  /** Exact immutable allocation bound to a root task dispatch. */
  dispatchBinding(
    rootSessionId: string,
    toolCallId: string,
  ): Readonly<Pick<NativeAttemptBinding, "jobId" | "generation">> {
    if (identity(rootSessionId) !== this.root.sessionManager.getSessionId())
      throw new Error("Native task dispatch owner session is invalid");
    const dispatch = this.#dispatches.get(JSON.stringify([rootSessionId, identity(toolCallId)]));
    const witnesses = dispatch ? [...dispatch.allocations.values()] : [];
    if (!dispatch || dispatch.owner !== this.root || witnesses.length !== 1)
      throw new Error("Native task dispatch has no exact allocation binding");
    const witness = witnesses[0]!;
    return Object.freeze({
      jobId: witness.jobId,
      generation: witness.generation,
    });
  }
  /** Exact root-dispatch allocation state; callers may retain a fence until complete. */
  dispatchAllocation(rootSessionId: string, toolCallId: string): NativeDispatchAllocation {
    if (identity(rootSessionId) !== this.root.sessionManager.getSessionId())
      throw new Error("Native task dispatch owner session is invalid");
    const dispatch = this.#dispatches.get(JSON.stringify([rootSessionId, identity(toolCallId)]));
    if (!dispatch || dispatch.owner !== this.root) throw new Error("Native task dispatch is unknown");
    const matched = dispatch.matched.size;
    const expected = dispatch.params.tasks.length;
    return Object.freeze({
      expected,
      matched,
      admissionMatched: dispatch.allocations.size === expected,
      complete: dispatch.ended && matched === expected,
    });
  }
  provenance(event: TaskSubagentProvenanceEventV1, allocatedDispatchFacts?: AllocatedDispatchFacts): void {
    const allocation = event.allocation;
    if (!object(event) || event.version !== 1 || !allocation || allocation.version !== 1)
      throw new Error("Invalid native task provenance event");
    const key = JSON.stringify([identity(allocation.ownerSessionId), identity(allocation.toolCallId)]);
    const dispatch = this.#dispatches.get(key);
    if (!dispatch || allocation.ownerId !== dispatch.ownerId)
      throw new Error("Native task provenance allocation has no observed dispatch");
    const witness = Object.freeze({
      rootSessionId: identity(allocation.ownerSessionId),
      toolCallId: identity(allocation.toolCallId),
      ownerId: identity(allocation.ownerId),
      subagentId: identity(allocation.subagentId),
      jobId: identity(allocation.jobId),
      generation: identity(allocation.jobGeneration),
      taskIndex: allocation.taskIndex,
      taskId: identity(allocation.taskId),
      ...(allocation.replayOfFailedSubagentId === undefined
        ? {}
        : { replayOfFailedSubagentId: identity(allocation.replayOfFailedSubagentId) }),
    });
    const allocationKey = JSON.stringify([witness.jobId, witness.generation]);
    if (event.kind === "allocated") {
      const authorizedReplayId = dispatch.replayAuthorized?.id;
      if (dispatch.replayAuthorized) this.#requireReplayCapacity(dispatch.replayAuthorized);
      if (witness.replayOfFailedSubagentId !== authorizedReplayId)
        throw new Error(
          `Native task replay allocation marker is invalid: ${JSON.stringify({
            envelopePresent: allocatedDispatchFacts?.envelopePresent === true,
            envelopeReplayParentPresent: allocatedDispatchFacts?.envelopeReplayParentPresent === true,
            allocationMarkerPresent: allocatedDispatchFacts?.allocationMarkerPresent === true,
            taskToolStarted: allocatedDispatchFacts?.taskToolStarted === true,
          })}`,
        );
      if (
        dispatch.allocations.has(allocationKey) ||
        [...dispatch.allocations.values()].some((value) => value.subagentId === witness.subagentId)
      )
        throw new Error("Duplicate native task allocation provenance");
      if (dispatch.allocations.size >= dispatch.params.tasks.length)
        throw new Error("Unexpected native task allocation provenance");
      const candidate =
        Number.isSafeInteger(witness.taskIndex) && witness.taskIndex >= 0
          ? dispatch.params.tasks[witness.taskIndex]
          : undefined;
      if (!candidate || candidate.id !== witness.taskId || dispatch.matched.has(witness.taskIndex))
        throw new Error("Native task allocation index or task correspondence is invalid");
      dispatch.allocations.set(allocationKey, witness);
      // Allocation is the authoritative child identity. Record its task and
      // capability immediately so a setup/provider failure before the first
      // agent_start can still be tied to the exact TaskTool job; it remains
      // unusable for child records until a concrete session is bound.
      dispatch.matched.add(witness.taskIndex);
      this.#attempts.set(witness.subagentId, {
        id: witness.subagentId,
        dispatch,
        jobId: witness.jobId,
        generation: witness.generation,
        contract: this.#taskContract(dispatch.params, candidate, dispatch.capabilities[witness.taskIndex]!),
        requestedTask: candidate,
        capability: dispatch.capabilities[witness.taskIndex]!,
        explicitSchema:
          "schema" in dispatch.params &&
          typeof dispatch.params.schema === "string" &&
          dispatch.params.schema.length > 0,
        failures: [],
        evidence: [],
        jobResolved: false,
        removed: false,
        disposeResolved: false,
        openRuns: new Set(),
        resourceRuns: new Set(),
      });
      if (dispatch.replayAuthorized) dispatch.replayOf = dispatch.replayAuthorized;
      this.#reserve(Buffer.byteLength(this.#json(witness)));
      return;
    }
    const allocated = dispatch.allocations.get(allocationKey);
    if (!allocated || this.#json(allocated) !== this.#json(witness))
      throw new Error("Native task provenance tuple mismatch");
    const attempt = this.#attempts.get(witness.subagentId);
    if (event.kind === "agent_start") {
      if (!event.childSessionId || !event.resourceRunId) throw new Error("Native task lifecycle is out of order");
      if (attempt) {
        if (
          (attempt.sessionId !== undefined && attempt.sessionId !== event.childSessionId) ||
          attempt.openRuns.has(event.resourceRunId)
        )
          throw new Error("Native task lifecycle is out of order");
        attempt.sessionId = identity(event.childSessionId);
        attempt.openRuns.add(event.resourceRunId);
        attempt.resourceRuns.add(event.resourceRunId);
        const pending = this.#pendingSessions.get(attempt.id);
        if (pending) {
          this.#pendingSessions.delete(attempt.id);
          this.#bind(attempt, pending);
        }
        return;
      }
      throw new Error("Native task lifecycle has no exact allocation session");
    }
    if (!attempt) throw new Error("Native task lifecycle has no exact allocation session");
    if (event.kind === "job_terminal") {
      if (!event.terminalStatus || attempt.terminalStatus)
        throw new Error("Native task terminal provenance is invalid");
      attempt.terminalStatus = event.terminalStatus;
      attempt.jobResolved = true;
      if (event.terminalStatus === "completed") attempt.status = "completed";
      else if (event.terminalStatus === "failed") {
        attempt.status = "failed";
        if (!attempt.session || !attempt.explicitSchema)
          throw new Error("Native failed job has no exact lifecycle provenance");
        this.failure(attempt.session, "job", null, "failed", "Native job failed");
      } else throw new Error("Native task job was cancelled or paused");
      this.#cleanup(attempt);
      this.#markClean(attempt);
      return;
    }
    if (!event.childSessionId || attempt.sessionId !== event.childSessionId)
      throw new Error("Native task lifecycle has no exact allocation session");
    if (!event.resourceRunId || !attempt.openRuns.has(event.resourceRunId))
      throw new Error("Native task lifecycle has no resource run");
    if (event.kind === "runtime_limit") {
      const session = attempt.session;
      const domain = session?.agent.resourceLedger.lookupDomain(event.resourceRunId);
      if (
        !session ||
        attempt.runtimeLimitRunId !== undefined ||
        attempt.terminalStatus !== undefined ||
        session.agent.activeResourceRunId !== event.resourceRunId ||
        !domain ||
        !this.runs(session).has(event.resourceRunId) ||
        this.runs(session).get(event.resourceRunId)?.terminal !== undefined
      )
        throw new Error("Native runtime limit provenance is invalid");
      attempt.runtimeLimitRunId = event.resourceRunId;
      attempt.runtimeLimitDomain = domain;
      return;
    }
    if (event.kind === "agent_end") {
      attempt.openRuns.delete(event.resourceRunId);
      this.#markClean(attempt);
      return;
    }
    if (event.kind !== "turn_start" && event.kind !== "turn_end")
      throw new Error("Unknown native task provenance event");
  }
  runtimeLimitFailure(session: Session, resourceRunId: string): boolean {
    const attempt = this.#sessions.get(session);
    return (
      attempt?.session === session &&
      attempt.sessionId === session.sessionManager.getSessionId() &&
      attempt.runtimeLimitRunId === resourceRunId &&
      attempt.resourceRuns.has(resourceRunId) &&
      attempt.runtimeLimitDomain !== undefined &&
      session.agent.resourceLedger.lookupDomain(resourceRunId) === attempt.runtimeLimitDomain
    );
  }
  refresh(): void {
    // Lifecycle state is immutable and advanced synchronously in provenance().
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
    if (!attempt) {
      const pending = this.#pendingSessions.get(id);
      if (pending === session) return;
      if (pending) throw new Error("Native child session provenance is duplicated");
      this.#pendingSessions.set(id, session);
      return;
    }
    this.#bind(attempt, session);
  }
  capturedAttempt(session: Session): Readonly<NativeAttemptBinding> {
    const attempt = this.#sessions.get(session);
    if (
      !attempt ||
      attempt.session !== session ||
      attempt.sessionId !== session.sessionManager.getSessionId() ||
      session.getAgentId() !== attempt.id ||
      attempt.dispatch.owner.getAgentId() !== attempt.dispatch.ownerId ||
      attempt.dispatch.owner.sessionManager.getSessionId() !== attempt.dispatch.ownerSessionId
    )
      throw new Error("Native child has no captured attempt binding");
    return Object.freeze({
      ownerId: attempt.dispatch.ownerId,
      ownerSessionId: attempt.dispatch.ownerSessionId,
      subagentId: attempt.id,
      sessionId: attempt.sessionId,
      jobId: attempt.jobId,
      generation: attempt.generation,
    });
  }
  hasCapturedAttempt(session: Session): boolean {
    try {
      this.capturedAttempt(session);
      return true;
    } catch {
      return false;
    }
  }
  isAllocationOnlyFailedChild(session: Session): boolean {
    const attempt = this.#sessions.get(session);
    return (
      attempt?.session === session &&
      attempt.resourceRuns.size === 0 &&
      attempt.status === "failed" &&
      attempt.terminalStatus === "failed" &&
      attempt.removed &&
      attempt.disposeResolved
    );
  }
  isFailedChildWithSettledResourceRuns(session: Session): boolean {
    const attempt = this.#sessions.get(session);
    if (
      !attempt ||
      attempt.session !== session ||
      attempt.sessionId !== session.sessionManager.getSessionId() ||
      !attempt.explicitSchema ||
      attempt.status !== "failed" ||
      attempt.terminalStatus !== "failed" ||
      !attempt.jobResolved ||
      attempt.failures.length === 0 ||
      !attempt.removed ||
      !attempt.disposeResolved ||
      attempt.cleanupOrder === undefined ||
      attempt.openRuns.size !== 0 ||
      attempt.resourceRuns.size === 0
    )
      return false;
    const runs = this.runs(session);
    if (runs.size !== attempt.resourceRuns.size) return false;
    for (const id of attempt.resourceRuns) {
      const run = runs.get(id);
      if (!run || !run.terminal || !run.settlement || run.proof?.status !== "settled") return false;
    }
    return true;
  }
  childRecordCapability(session: Session): Readonly<ChildRecordCapabilityV1> {
    const binding = this.capturedAttempt(session);
    const attempt = this.#sessions.get(session);
    if (!attempt) throw new Error("Native child has no record capability");
    const descriptor = attempt.capability;
    return Object.freeze({
      binding,
      descriptor,
      descriptorSha256: createHash("sha256").update(this.#json(descriptor)).digest("hex"),
    });
  }
  evidenceSequences(session: Session, binding: NativeAttemptBinding): readonly number[] {
    const captured = this.capturedAttempt(session);
    if (this.#json(captured) !== this.#json(binding)) throw new Error("Native child evidence binding changed");
    const attempt = this.#sessions.get(session);
    if (!attempt || new Set(attempt.evidence).size !== attempt.evidence.length)
      throw new Error("Native child evidence sequence is invalid");
    return Object.freeze([...attempt.evidence]);
  }
  terminalStatus(binding: NativeAttemptBinding): Attempt["terminalStatus"] {
    const attempt = this.#sessions.get(this.#sessionFor(binding));
    if (!attempt || attempt.jobId !== binding.jobId || attempt.generation !== binding.generation)
      throw new Error("Native child terminal binding changed");
    return attempt.terminalStatus;
  }
  completedAndSettled(session: Session, binding: NativeAttemptBinding): boolean {
    if (this.#json(this.capturedAttempt(session)) !== this.#json(binding))
      throw new Error("Native child cleanup binding changed");
    const attempt = this.#sessions.get(session);
    if (!attempt || attempt.terminalStatus !== "completed") return false;
    this.#markClean(attempt);
    return attempt.cleanupOrder !== undefined;
  }
  #sessionFor(binding: NativeAttemptBinding): Session {
    for (const [session, attempt] of this.#sessions)
      if (attempt.sessionId === binding.sessionId && attempt.id === binding.subagentId) return session;
    throw new Error("Native child terminal binding is unknown");
  }
  removed(id: string, session: Session): void {
    if (session === this.root) return;
    const attempt = this.#attempts.get(id);
    if (!attempt || attempt.session !== session) throw new Error("Native removal has no captured task session");
    attempt.removed = true;
    this.#cleanup(attempt);
  }
  failure(
    session: Session,
    source: NativeFailureReceipt["source"],
    resourceRunId: string | null,
    code: string,
    message: string,
    terminalCategory?: NativeFailureReceipt["terminalCategory"],
  ): void {
    const attempt = this.#sessions.get(session);
    if (!attempt?.explicitSchema) throw new Error("Native failure has no explicit task provenance");
    if (code === "aborted" && (resourceRunId === null || !this.runtimeLimitFailure(session, resourceRunId)))
      throw new Error("Native aborted failure lacks runtime limit provenance");
    if (attempt.failures.length >= 64) throw new Error("Native failure record limit exceeded");
    const receipt: NativeFailureReceipt = Object.freeze({
      source,
      resourceRunId,
      code: code.slice(0, 256),
      ...(terminalCategory === undefined ? {} : { terminalCategory }),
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
      !attempt.session ||
      attempt.openRuns.size > 0
    )
      return;
    const runs = this.runs(attempt.session);
    if (attempt.resourceRuns.size === 0) {
      if (attempt.terminalStatus !== "failed") return;
    } else if (!runs.size || [...runs.values()].some((run) => !run.terminal || run.proof?.status !== "settled")) return;
    attempt.cleanupOrder = ++this.#order;
  }
  settled(session: Session): void {
    const attempt = this.#sessions.get(session);
    if (attempt) this.#markClean(attempt);
  }
  requireFailedJob(owner: Session, jobId: string): void {
    if (
      ![...this.#attempts.values()].some(
        (attempt) =>
          attempt.jobId === jobId &&
          attempt.dispatch.owner === owner &&
          attempt.status === "failed" &&
          attempt.terminalStatus === "failed",
      )
    )
      throw new Error("Native failed job has no retained attempt provenance");
  }
  async waitForCleanup(): Promise<void> {
    this.refresh();
    await Promise.all([...this.#attempts.values()].map((attempt) => attempt.cleanup));
  }
  recoveryFeedback(owner: Session, toolCallId: string, proposed?: unknown): string | undefined {
    this.refresh();
    const rootKey = this.#rootSessionKey();
    let replay = this.#replays.get(rootKey);
    if (proposed !== undefined) {
      if (!replay || !object(proposed) || !Array.isArray(proposed.tasks)) return;
      const recoveryId = replay.params.tasks[0]!.id;
      if (!proposed.tasks.some((task) => object(task) && task.id === recoveryId)) return;
    } else {
      // A replay chain advances only from its failed leaf. A clean terminal
      // retry closes that leaf and every failed ancestor, never a peer that
      // merely shares its contract.
      const pending = [...this.#attempts.values()].filter(
        (failed) =>
          failed.dispatch.owner === owner &&
          failed.status === "failed" &&
          ![...this.#attempts.values()].some(
            (candidate) =>
              candidate.status === "completed" &&
              candidate.explicitSchema &&
              candidate.evidence.length > 0 &&
              this.#isReplayDescendant(candidate, failed),
          ),
      );
      const leaves = pending.filter((failed) => !pending.some((candidate) => candidate.dispatch.replayOf === failed));
      if (leaves.length !== 1) return;
      const failed = leaves[0]!;
      this.#markClean(failed);
      if (!failed.explicitSchema || failed.cleanupOrder === undefined) return;
      this.#requireReplayCapacity(failed);
      if (!replay || replay.failed !== failed) {
        const params = JSON.parse(
          this.#json({
            ...failed.dispatch.params,
            tasks: [
              {
                ...failed.requestedTask,
                id: this.#recoveryId(failed),
                description: failed.requestedTask.description,
                childRecordCapability: {
                  ...failed.capability,
                  replayOfFailedSubagentId: failed.id,
                },
              },
            ],
          }),
        ) as Params;
        replay = { failed, params, issued: 0 };
        this.#replays.set(rootKey, replay);
      }
    }
    if (!replay) return;
    const changedFields: string[] = [];
    if (proposed !== undefined) {
      const expected = replay.params as unknown as Record<string, unknown>;
      const actual = proposed as Record<string, unknown>;
      for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
        if (key === "tasks") continue;
        if (
          Object.hasOwn(expected, key) !== Object.hasOwn(actual, key) ||
          this.#json(expected[key]) !== this.#json(actual[key])
        )
          changedFields.push(key);
      }
      const task = (actual.tasks as unknown[])[0];
      const wanted = expected.tasks as Record<string, unknown>[];
      if (!object(task) || (actual.tasks as unknown[]).length !== 1) changedFields.push("tasks");
      else
        for (const key of new Set([...Object.keys(wanted[0]!), ...Object.keys(task)])) {
          if (
            Object.hasOwn(wanted[0]!, key) !== Object.hasOwn(task, key) ||
            this.#json(wanted[0]![key]) !== this.#json(task[key])
          )
            changedFields.push(`tasks[0].${key}`);
        }
      if (!changedFields.length) {
        // The host authorization cannot be bound to this permit/final call:
        // the task tool call is a later call with a different ID. Retain one
        // exact contract per owner until authorizedReplay() transfers it.
        const pendingKey = rootKey;
        const pending = this.#pendingReplayAuthorizations.get(pendingKey);
        const arguments_ = this.#json(proposed);
        if (pending && (pending.failed !== replay.failed || pending.arguments !== arguments_))
          throw new Error("Native task replay authorization is ambiguous");
        if (pending) return;
        this.#pendingReplayAuthorizations.set(pendingKey, {
          failed: replay.failed,
          arguments: arguments_,
        });
        return;
      }
    }
    if (replay.issued >= 3) {
      if (proposed !== undefined) throw new Error("Native task replay correction budget exhausted");
      return;
    }
    const feedback = {
      code: "same_contract_required",
      failedSubagentId: replay.failed.id,
      changedFields: changedFields.slice(0, 32).map((field) => field.slice(0, 128)),
      taskArguments: replay.params,
    };
    // Only captured task arguments are replayed to their original owner; never failure/provider prose.
    const text = JSON.stringify(feedback);
    if (Buffer.byteLength(text) > 32_768) {
      if (proposed !== undefined) throw new Error("Native task replay feedback exceeds its byte limit");
      return;
    }
    replay.issued++;
    return `PARANG_REVIEW_TASK_REPLAY=${text}`;
  }
  #isReplayDescendant(candidate: Attempt, ancestor: Attempt): boolean {
    let current: Attempt | undefined = candidate;
    const seen = new Set<string>();
    while (current?.dispatch.replayOf) {
      if (seen.has(current.id)) return false;
      seen.add(current.id);
      current = current.dispatch.replayOf;
      if (current === ancestor) return true;
    }
    return false;
  }
  #recoveryId(failed: Attempt): string {
    const used = new Set<string>();
    for (const dispatch of this.#dispatches.values()) for (const task of dispatch.params.tasks) used.add(task.id);
    for (let suffix = 0; suffix < 256; suffix++) {
      const id = `Recovery${failed.dispatch.order}${suffix ? `_${suffix}` : ""}`;
      if (!used.has(id)) return id;
    }
    throw new Error("Native replay ID space exhausted");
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
      const capability = this.childRecordCapability(attempt.session);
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
          ...(attempt.dispatch.replayOf === undefined
            ? {}
            : { replayOfFailedSubagentId: attempt.dispatch.replayOf.id }),
          explicitSchema: attempt.explicitSchema,
          ...(capability.descriptor.role === "verifier"
            ? { verificationAssignments: capability.descriptor.assignments }
            : {}),
          status: attempt.status,
          ...(attempt.resourceRuns.size === 0 ? { allocationOnlyFailure: true as const } : {}),
          failures: Object.freeze([...attempt.failures]),
          resourceRunIds: Object.freeze([...attempt.resourceRuns]),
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
    for (const failed of this.#attempts.values()) {
      if (failed.status !== "failed") continue;
      const matches = [...this.#attempts.values()].filter(
        (candidate) =>
          candidate.status === "completed" &&
          candidate.explicitSchema &&
          candidate.evidence.length > 0 &&
          candidate.id !== failed.id &&
          this.#isReplayDescendant(candidate, failed),
      );
      if (matches.length !== 1) {
        const sameContractCandidates = [...this.#attempts.values()].filter(
          (candidate) =>
            candidate.status === "completed" &&
            candidate.explicitSchema &&
            candidate.evidence.length > 0 &&
            candidate.id !== failed.id &&
            candidate.dispatch.owner === failed.dispatch.owner &&
            candidate.contract === failed.contract &&
            candidate.dispatch.eligibleFailures.has(failed.id),
        );
        // Diagnostics are protocol facts only: never include failure prose,
        // assignments, contracts, tool output, or provider messages.
        const token = (value: string) => value.replace(/[^a-zA-Z0-9_.:-]/g, "_").slice(0, 48);
        const facts = {
          failed: token(failed.id),
          job: token(failed.jobId),
          generation: token(failed.generation),
          status: failed.status,
          evidence: failed.evidence.length,
          failures: [
            ...new Set(
              failed.failures.map(
                (item) =>
                  `${item.source}:${/^[a-z][a-z0-9_]{0,31}$/.test(item.code) ? item.code : "unclassified"}${item.terminalCategory === undefined ? "" : `:${item.terminalCategory}`}`,
              ),
            ),
          ].slice(0, 4),
          eligibleCount: sameContractCandidates.length,
          eligibleIds: sameContractCandidates.slice(0, 3).map((item) => token(item.id)),
          reused: false,
          attemptCount: this.#attempts.size,
          attempts: [...this.#attempts.values()]
            .filter((item) => item !== failed)
            .slice(0, 3)
            .map((item) => ({
              id: token(item.id),
              status: item.status,
              evidence: item.evidence.length,
              sameOwner: item.dispatch.owner === failed.dispatch.owner,
              sameContract: item.contract === failed.contract,
              afterCleanup: this.#isReplayDescendant(item, failed),
              explicitSchema: item.explicitSchema,
            })),
        };
        const prefix = "Native failed attempt lacks one unambiguous same-contract replacement: ";
        // Drop only optional sampled rows to retain valid JSON within IPC's
        // diagnostic limit; counts explicitly describe the unsampled population.
        while (Buffer.byteLength(prefix + JSON.stringify(facts)) > 1_000 && facts.attempts.length) facts.attempts.pop();
        while (Buffer.byteLength(prefix + JSON.stringify(facts)) > 1_000 && facts.eligibleIds.length)
          facts.eligibleIds.pop();
        throw new Error(prefix + JSON.stringify(facts));
      }
      const replacement = matches[0]!;
      if (!replacement.dispatch.replayOf || !this.#isReplayDescendant(replacement, failed))
        throw new Error("Native replacement lacks an allocated replay receipt edge");
      replacements.push(Object.freeze({ failedSubagentId: failed.id, replacementSubagentId: replacement.id }));
    }
    return Object.freeze({
      rootAgentId: identity(this.root.getAgentId()),
      rootSessionId: identity(this.root.sessionManager.getSessionId()),
      attempts: Object.freeze(attempts),
      replacements: Object.freeze(replacements),
    });
  }
}
