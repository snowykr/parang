import type { JsonValue } from "../contracts/canonical.js";
import type { Repositories } from "../storage/repository-stores.js";
import type { LaneAllocation, ReviewLaneState } from "../storage/repository-types.js";

/** Validates every protocol event against the durable allocation before it can alter state. */
export class GjcControllerEvents {
  constructor(private readonly stores: Repositories) {}

  bind(allocation: LaneAllocation, sdkSessionId: string, sdkTaskId: string): void {
    this.stores.bindLaneSdkIdentity(allocation.id, allocation.leaseToken, sdkSessionId, sdkTaskId);
  }

  terminal(allocation: LaneAllocation, protocolSessionNonce: string, protocolLaneNonce: string, sdkSessionId: string, sdkTaskId: string, state: Extract<ReviewLaneState, "SUCCEEDED" | "FAILED" | "CANCELLED">, detail: JsonValue): void {
    // Storage's unique authority binding plus lease/state predicate rejects foreign events.
    if (!protocolSessionNonce || !protocolLaneNonce || !sdkSessionId || !sdkTaskId) throw new Error("late event has no bound identity");
    this.stores.recordLaneTerminal(allocation.id, allocation.leaseToken, state, detail, undefined, protocolSessionNonce, protocolLaneNonce, sdkSessionId, sdkTaskId);
  }
}
