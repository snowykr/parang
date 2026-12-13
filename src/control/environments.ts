import type { DashboardControl } from "../http/dashboard.js";
import { parseComputeEnvironmentMutation, projectComputeEnvironment } from "../http/dashboard-environments.js";
import {
  ComputeEnvironmentBusyError,
  ComputeEnvironmentRevisionConflictError,
  type ComputeEnvironmentStore,
  ComputeEnvironmentValidationError,
} from "../storage/compute-environments.js";
import { ControlError, type ControlOperation } from "./protocol.js";

type EnvironmentControls = Pick<DashboardControl, "listComputeEnvironments" | "mutateComputeEnvironment">;
export type EnvironmentOperation = Extract<ControlOperation, `env.${string}`>;
export function isEnvironmentOperation(operation: ControlOperation): operation is EnvironmentOperation {
  return operation.startsWith("env.");
}

/** Preserves the busy reason for the dashboard without changing the machine conflict code. */
export class EnvironmentBusyControlError extends ControlError {
  constructor(message: string) {
    super("CONFLICT", message);
  }
}

/** These operations need only the controller database, not GitHub credentials, SSH, or a running daemon. */
export function createEnvironmentControls(store: ComputeEnvironmentStore): Required<EnvironmentControls> {
  return {
    listComputeEnvironments() {
      const { held, reasons } = store.admissionHold();
      return { environments: store.list().map(projectComputeEnvironment), admissionHold: { held, reasons } };
    },
    mutateComputeEnvironment(mutation) {
      try {
        if (mutation.action === "add")
          return { status: "added", environment: projectComputeEnvironment(store.add(mutation.input)) };
        const current = store.get(mutation.id);
        if (!current) throw new ControlError("NOT_FOUND", "Compute environment not found");
        switch (mutation.action) {
          case "update": {
            const { connection, ...settings } = mutation.patch;
            if (connection !== undefined && !current.connection)
              throw new ControlError("USAGE", "Local has no SSH connection");
            const merged = current.connection ? { ...current.connection } : undefined;
            if (connection !== undefined && merged) {
              for (const [key, value] of Object.entries(connection)) {
                if (value === null) Reflect.deleteProperty(merged, key);
                else Reflect.set(merged, key, value);
              }
            }
            const patch = connection !== undefined && merged ? { ...settings, connection: merged } : settings;
            return {
              status: "updated",
              environment: projectComputeEnvironment(store.update(current.id, mutation.expectedRevision, patch)),
            };
          }
          case "remove":
            store.remove(current.id, mutation.expectedRevision);
            return { status: "removed" };
          case "confirm-local":
            return {
              status: "confirmed",
              environment: projectComputeEnvironment(store.confirmLocal(mutation.expectedRevision, mutation)),
            };
          case "approve-host-key":
            return {
              status: "approved",
              environment: projectComputeEnvironment(
                store.approveHostKey(current.id, mutation.expectedRevision, mutation.fingerprint),
              ),
            };
          case "test":
          case "retry":
            if (current.kind !== "ssh") throw new ControlError("USAGE", "Connection probes require an SSH environment");
            return {
              status: "requested",
              probeGeneration: store.requestProbe(current.id, mutation.expectedRevision, mutation.action),
              probeRevision: mutation.expectedRevision,
            };
        }
      } catch (error) {
        if (error instanceof ComputeEnvironmentValidationError) throw new ControlError("USAGE", error.message);
        if (error instanceof ComputeEnvironmentBusyError) throw new EnvironmentBusyControlError(error.message);
        if (error instanceof ComputeEnvironmentRevisionConflictError) throw new ControlError("CONFLICT", error.message);
        throw error;
      }
    },
  };
}
export async function executeEnvironmentOperation(
  controls: EnvironmentControls,
  operation: EnvironmentOperation,
  input: Readonly<Record<string, unknown>>,
): Promise<unknown> {
  if (operation === "env.list" || operation === "env.show") {
    if (
      operation === "env.list"
        ? Object.keys(input).length !== 0
        : Object.keys(input).length !== 1 ||
          !Object.hasOwn(input, "id") ||
          typeof input.id !== "string" ||
          !/^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/.test(input.id)
    )
      throw new ControlError("USAGE", "Invalid environment query");
    if (!controls.listComputeEnvironments)
      throw new ControlError("UNAVAILABLE", "Compute environment controls unavailable");
    const result = await controls.listComputeEnvironments();
    if (operation === "env.list") return result;
    const row = result.environments.find((env) => env.id === input.id);
    if (!row) throw new ControlError("NOT_FOUND", "Environment not found");
    return row;
  }
  if (!controls.mutateComputeEnvironment)
    throw new ControlError("UNAVAILABLE", "Compute environment controls unavailable");
  if (Object.hasOwn(input, "action")) throw new ControlError("USAGE", "Unexpected environment action field");
  let mutation: ReturnType<typeof parseComputeEnvironmentMutation>;
  try {
    mutation = parseComputeEnvironmentMutation(
      operation === "env.add" ? { action: "add", input } : { ...input, action: operation.slice(4) },
    );
  } catch (error) {
    throw new ControlError("USAGE", error instanceof Error ? error.message : "Invalid environment mutation");
  }
  return await controls.mutateComputeEnvironment(mutation);
}
