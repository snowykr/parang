import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { ConfigError } from "../config/load.js";
import { ControlError } from "../control/protocol.js";
import { ControllerWorktreeCustody, type HeldControllerWorktree } from "../storage/controller-worktree-custody.js";
import { DatabaseSchemaError, ParangDatabase } from "../storage/database.js";
import {
  type OperatorHeldRemoteWorktree,
  type RemoteBulkReleaseConfirmation,
  type RemoteBulkReleasePreview,
  RemoteWorktreeCustody,
} from "../storage/remote-worktree-custody.js";
import { releaseHeldControllerWorktree } from "../workers/cleanup.js";
import { deploymentEnvironment } from "./local-control.js";

type Environment = Readonly<Record<string, string | undefined>>;

/** The deployment's database and workspace root, read as the worker reads them. */
async function withCustody<T>(
  shell: Environment,
  operation: (custody: ControllerWorktreeCustody, workspaceRoot: string) => Promise<T>,
): Promise<T> {
  const environment = deploymentEnvironment(shell);
  const databasePath = environment.PARANG_DATABASE_PATH;
  const workspaceRoot = environment.PARANG_WORKSPACE_ROOT;
  if (!databasePath || !workspaceRoot)
    throw new ConfigError(
      "PARANG_DATABASE_PATH and PARANG_WORKSPACE_ROOT must be set: run on the deployment host (its environment file is read from PARANG_ENV_FILE or ~/.config/parang/parang.env)",
    );
  if (!isAbsolute(databasePath))
    throw new ConfigError(
      `PARANG_DATABASE_PATH must be an absolute path to release held checkouts: the worker resolves "${databasePath}" against its own working directory, which this command cannot know`,
    );
  if (!isAbsolute(workspaceRoot))
    throw new ConfigError(
      `PARANG_WORKSPACE_ROOT must be an absolute path to release held checkouts: the worker resolves "${workspaceRoot}" against its own working directory, which this command cannot know`,
    );
  // The worker owns the workspace root and its private diagnostics, which a
  // release finalizes only as that account; another account would leave the
  // claimed record REAPING (and could leave database files the worker cannot open).
  const owner = (await lstat(workspaceRoot)).uid;
  const uid = process.getuid?.();
  if (uid !== undefined && uid !== owner)
    throw new ConfigError(
      `worktree commands must run as the account that runs the review worker: PARANG_WORKSPACE_ROOT is owned by UID ${owner}, this process runs as UID ${uid}`,
    );
  let database: ParangDatabase;
  try {
    // The worker opens the file its path resolves to.
    database = ParangDatabase.openExisting(
      await realpath(databasePath).catch((error: unknown) => {
        throw new DatabaseSchemaError(
          `Cannot open the Parang database ${databasePath}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }),
    );
  } catch (error) {
    if (error instanceof DatabaseSchemaError) throw new ControlError("UNAVAILABLE", error.message);
    throw error;
  }
  try {
    return await operation(new ControllerWorktreeCustody(database), resolve(workspaceRoot));
  } finally {
    database.close();
  }
}

async function withRemoteCustody<T>(shell: Environment, operation: (custody: RemoteWorktreeCustody) => T): Promise<T> {
  const databasePath = deploymentEnvironment(shell).PARANG_DATABASE_PATH;
  if (!databasePath || !isAbsolute(databasePath))
    throw new ConfigError(
      "PARANG_DATABASE_PATH must be an absolute path on the deployment host to manage environment custody",
    );
  let database: ParangDatabase;
  try {
    const path = await realpath(databasePath);
    const owner = (await lstat(path)).uid;
    if (process.getuid?.() !== undefined && process.getuid!() !== owner)
      throw new ConfigError("worktree commands must run as the account that owns the deployment database");
    database = ParangDatabase.openExisting(path);
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ControlError("UNAVAILABLE", error instanceof Error ? error.message : String(error));
  }
  try {
    return operation(new RemoteWorktreeCustody(database));
  } finally {
    database.close();
  }
}

export function listHeldWorktrees(
  shell: Environment,
  environmentId?: string,
): Promise<readonly (HeldControllerWorktree | OperatorHeldRemoteWorktree)[]> {
  if (environmentId !== undefined)
    return withRemoteCustody(shell, (custody) => custody.listHeldForOperator(environmentId));
  return withCustody(shell, async (custody, workspaceRoot) => [
    ...custody.listHeldForOperator(workspaceRoot).map((held) => ({ ...held, environmentId: "local" })),
    ...(await withRemoteCustody(shell, (remote) => remote.listHeldForOperator())),
  ]);
}

/**
 * Without a confirmation this only reads: it names the exact eligible set and an opaque digest of it.
 * With one, every selected custody becomes an operator release request, or nothing changes when the
 * set or its evidence moved since the preview. Hosts still verify drain and marker before deleting.
 */
export function releaseHeldWorktreesInBulk(
  shell: Environment,
  environmentId: string,
  confirmation?: string,
): Promise<RemoteBulkReleasePreview | RemoteBulkReleaseConfirmation> {
  return withRemoteCustody(shell, (custody) => {
    if (confirmation === undefined) return custody.previewBulkRelease(environmentId);
    const confirmed = custody.confirmBulkRelease(environmentId, confirmation);
    if (!confirmed)
      throw new ControlError(
        "CONFLICT",
        "The confirmation does not match this environment's current eligible set; nothing was requested. Run worktree release-bulk --environment <id> again to preview",
      );
    return confirmed;
  });
}

const refusals = {
  not_found: ["NOT_FOUND", "No custody record names this checkout"],
  not_held: ["CONFLICT", "This checkout is not held for the operator; automatic cleanup owns it"],
  owner_running: ["CONFLICT", "The review that owns this checkout is still running"],
  recovery_live: ["CONFLICT", "The owning review still has an unresolved publication; release it after recovery"],
  changed: ["CONFLICT", "The custody record changed while it was read; run the command again"],
  refused: [
    "CONFLICT",
    "The checkout's marker or path does not match its custody record; it stays PRESERVED for inspection",
  ],
} as const;

export function releaseHeldWorktree(
  shell: Environment,
  checkoutName: string,
  environmentId?: string,
): Promise<
  | { readonly checkoutName: string; readonly outcome: "reclaimed" | "gone" }
  | {
      readonly custodyId: string;
      readonly environmentId: string;
      readonly requestId: string;
      readonly outcome: "requested";
    }
> {
  if (environmentId !== undefined)
    return withRemoteCustody(shell, (custody) => {
      const requested = custody.requestRelease(environmentId, checkoutName);
      if (!requested)
        throw new ControlError("NOT_FOUND", "No held custody record in this environment has this custody ID");
      return requested;
    });
  return withCustody(shell, async (custody, workspaceRoot) => {
    const outcome = await releaseHeldControllerWorktree({ workspaceRoot, custody, checkoutName });
    if (outcome === "reclaimed" || outcome === "gone") return { checkoutName, outcome };
    const [code, message] = refusals[outcome];
    throw new ControlError(code, message);
  });
}
