export const GJC_REVIEW_LANES = ["A1", "A2", "A3", "A4", "A5"] as const;
export type GjcReviewLane = (typeof GJC_REVIEW_LANES)[number];

export type GjcControllerSessionId = string;
export type GjcLaneAllocationId = string;

export interface GjcLaneAllocation {
  readonly id: GjcLaneAllocationId;
  readonly controllerSessionId: GjcControllerSessionId;
  readonly generation: string;
  readonly lane: GjcReviewLane;
  readonly attempt: number;
  readonly retryPermitted: boolean;
  readonly admittedAt: Date;
  readonly protocolLaneNonce?: string;
  readonly protocolSessionNonce?: string;
  readonly terminal?: "succeeded" | "failed" | "cancelled" | "stale";
}

export type GjcLaneAdmissionFailure =
  | "duplicate_allocation"
  | "retry_not_permitted"
  | "unknown_allocation"
  | "identity_already_bound"
  | "foreign_identity"
  | "stale_generation"
  | "unbound_allocation"
  | "terminal_allocation";

/** Failure is explicit because callers must never launch or accept a lane after rejection. */
export class GjcLaneAdmissionError extends Error {
  constructor(readonly reason: GjcLaneAdmissionFailure, message: string) {
    super(message);
    this.name = "GjcLaneAdmissionError";
  }
}

function fail(reason: GjcLaneAdmissionFailure, message: string): never {
  throw new GjcLaneAdmissionError(reason, message);
}

/**
 * Host-side allocation authority for the feasibility spike. Production storage can
 * implement the same transitions transactionally; SDK tasks are never an authority.
 */
export class GjcLaneAdmissionRegistry {
  #allocations = new Map<GjcLaneAllocationId, GjcLaneAllocation>();
  #laneOwners = new Map<string, GjcLaneAllocationId>();
  #sessionOwners = new Map<string, GjcLaneAllocationId>();

  admit(input: Omit<GjcLaneAllocation, "protocolLaneNonce" | "protocolSessionNonce" | "terminal">): GjcLaneAllocation {
    if (input.attempt < 1 || !Number.isSafeInteger(input.attempt)) {
      fail("duplicate_allocation", "lane attempt must be a positive integer");
    }
    if (this.#allocations.has(input.id)) fail("duplicate_allocation", "allocation id is already admitted");
    for (const allocation of this.#allocations.values()) {
      if (allocation.controllerSessionId !== input.controllerSessionId || allocation.generation !== input.generation || allocation.lane !== input.lane) continue;
      if (allocation.attempt === input.attempt) fail("duplicate_allocation", "lane attempt is already admitted");
      if (input.attempt > allocation.attempt && !input.retryPermitted) {
        fail("retry_not_permitted", "host retry permit is required before admitting a replacement lane");
      }
    }
    const allocation: GjcLaneAllocation = { ...input };
    this.#allocations.set(allocation.id, allocation);
    return allocation;
  }

  bind(id: GjcLaneAllocationId, protocolLaneNonce: string, protocolSessionNonce: string): GjcLaneAllocation {
    const allocation = this.#allocations.get(id);
    if (!allocation) fail("unknown_allocation", "SDK identity cannot bind an unadmitted lane");
    if (allocation.terminal) fail("terminal_allocation", "SDK identity cannot bind a terminal lane");
    if (allocation.protocolLaneNonce || allocation.protocolSessionNonce) fail("identity_already_bound", "an admitted lane binds exactly one protocol authority pair");
    if (this.#laneOwners.has(protocolLaneNonce) || this.#sessionOwners.has(protocolSessionNonce)) {
      fail("identity_already_bound", "protocol nonces are one-allocation only");
    }
    const bound = { ...allocation, protocolLaneNonce, protocolSessionNonce };
    this.#allocations.set(id, bound);
    this.#laneOwners.set(protocolLaneNonce, id);
    this.#sessionOwners.set(protocolSessionNonce, id);
    return bound;
  }

  acceptEvent(input: { readonly allocationId: GjcLaneAllocationId; readonly protocolLaneNonce: string; readonly protocolSessionNonce: string; readonly generation: string }): GjcLaneAllocation {
    const allocation = this.#allocations.get(input.allocationId);
    if (!allocation) fail("unknown_allocation", "event references no host-admitted allocation");
    if (allocation.generation !== input.generation) fail("stale_generation", "event generation is not current for allocation");
    if (!allocation.protocolLaneNonce || !allocation.protocolSessionNonce) fail("unbound_allocation", "event arrived before protocol nonce binding");
    if (allocation.protocolLaneNonce !== input.protocolLaneNonce || allocation.protocolSessionNonce !== input.protocolSessionNonce) {
      fail("foreign_identity", "event protocol authority does not belong to allocation");
    }
    if (allocation.terminal) fail("terminal_allocation", "event arrived after terminal allocation state");
    return allocation;
  }

  terminal(id: GjcLaneAllocationId, outcome: NonNullable<GjcLaneAllocation["terminal"]>): GjcLaneAllocation {
    const allocation = this.#allocations.get(id);
    if (!allocation) fail("unknown_allocation", "cannot terminate unknown allocation");
    if (!allocation.protocolLaneNonce || !allocation.protocolSessionNonce) fail("unbound_allocation", "cannot terminate an unbound allocation");
    if (allocation.terminal) fail("terminal_allocation", "allocation is already terminal");
    const terminal = { ...allocation, terminal: outcome };
    this.#allocations.set(id, terminal);
    return terminal;
  }
}
