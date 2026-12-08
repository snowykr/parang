import type { Repositories } from "../../src/storage/repositories.js";

/** Records the local test executor's current, reconciled heartbeat without changing admission holds. */
export function markLocalReady(repositories: Repositories): void {
  const local = repositories.computeEnvironments.get("local");
  if (local === null) throw new Error("Expected the local compute environment");
  const now = Date.now();
  if (
    !repositories.computeEnvironments.recordObservation("local", {
      configurationRevision: local.revision,
      agentIncarnation: "test-local-worker",
      status: "ready",
      ready: true,
      compatible: true,
      reconciled: true,
      heartbeatAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 60_000).toISOString(),
    })
  )
    throw new Error("Failed to record local executor readiness");
}

/** Changes desired local capacity, then reconciles the test executor to that revision. */
export function setLocalLaneLimit(repositories: Repositories, n: number): void {
  const local = repositories.computeEnvironments.get("local");
  if (local === null) throw new Error("Expected the local compute environment");
  repositories.computeEnvironments.update("local", local.revision, { laneLimit: n });
  markLocalReady(repositories);
}
