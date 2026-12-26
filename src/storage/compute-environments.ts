import { createHash, randomUUID } from "node:crypto";
import { canonicalizeJson } from "../contracts/canonical.js";
import { assertComputeLinuxPath } from "../runtime/compute-wsl.js";
import { DIRECT_HOST_PREPARATIONS, DIRECT_REPOSITORY_PREPARATIONS } from "../runtime/review-agent-protocol.js";
import type { ParangDatabase } from "./database.js";
import { DEFAULT_LEASE_MS, leaseExpiry, now } from "./lease.js";

// A reservation only proves preparation, never remote activity, until the
// immutable descriptor is fenced. RELEASED rows can be from an older reaper.
export function undispatchedRemoteReservationSql(alias: string): string {
  return `${alias}.environment_id <> 'local' AND ${alias}.state IN ('RESERVED','RELEASED')
    AND ${alias}.descriptor_digest IS NULL AND ${alias}.started_at IS NULL AND ${alias}.accepted_at IS NULL
    AND ${alias}.attempt_heartbeat_at IS NULL AND ${alias}.attempt_supervisor_sequence IS NULL`;
}

export interface RemotePreparations {
  readonly repositoryIds: readonly string[];
  /** Without a repository, only the host-wide bound applies. */
  readonly hasRoom: (environmentId: string, repositoryId?: string) => boolean;
}
export type AdmissionHoldReason = "local_confirmation" | "operator_pause" | "update";
interface ReservationTransitionDetails {
  readonly agentId?: string;
  readonly agentIncarnation?: string;
  readonly descriptorDigest?: string;
}
export interface ComputeReservationDrainProof {
  readonly environmentId: string;
  readonly agentId: string;
  readonly agentIncarnation: string;
  readonly descriptorDigest: string;
  readonly evidence: "authenticated_drain" | "supervisor_drained" | "not_started";
}
export interface SSHConnection {
  readonly host: string;
  readonly user?: string;
  readonly port?: number;
  readonly executionMode?: "auto" | "native" | "wsl";
  readonly wslDistribution?: string;
  readonly entrypoint?: string;
  readonly runtimePath?: string;
  readonly workspaceRoot?: string;
  readonly cacheRoot?: string;
}
export interface ComputeEnvironmentInput {
  readonly label: string;
  readonly enabled?: boolean;
  readonly laneLimit?: number;
  readonly priority?: number;
  readonly connection: SSHConnection;
}
export interface ComputeEnvironmentPatch {
  readonly label?: string;
  readonly enabled?: boolean;
  readonly laneLimit?: number;
  readonly priority?: number;
  readonly connection?: SSHConnection;
}
export interface PinnedHostKey {
  readonly publicKey: string;
  readonly fingerprint: string;
}
export interface ComputeEnvironmentObservation {
  readonly configurationRevision: number;
  /** Stable identity from the authenticated agent hello, not configured connection data. */
  readonly agentId?: string | null;
  readonly agentIncarnation: string;
  readonly status: "ready" | "offline" | "blocked" | "reconciling";
  readonly ready: boolean;
  readonly compatible: boolean;
  readonly reconciled: boolean;
  readonly heartbeatAt: string;
  readonly expiresAt: string;
  /** Resolved SSH target, when known; never inferred from heartbeat. */
  readonly peerTarget?: string;
  readonly diagnostic?: string;
  readonly effectiveExecutionMode?: "native" | "wsl";
  readonly effectiveWslDistribution?: string;
}
export interface ComputeEnvironment {
  readonly id: string;
  readonly label: string;
  readonly kind: "local" | "ssh";
  readonly enabled: boolean;
  readonly laneLimit: number;
  readonly priority: number;
  readonly revision: number;
  readonly connection: SSHConnection | null;
  readonly pinnedHostKey: PinnedHostKey | null;
  readonly hostKeyCandidate: PinnedHostKey | null;
  readonly configuredLanes: number;
  readonly onlineLanes: number;
  readonly availableLanes: number;
  readonly running: number;
  readonly reserved: number;
  readonly unresolved: number;
  /** Unreclaimed worktree custody exists. Independent of slot occupancy; blocks removal and endpoint changes. */
  readonly hasHeldWorktrees: boolean;
  readonly status: "ready" | "offline" | "blocked" | "reconciling";
  readonly lastContact: string | null;
  readonly diagnostic: string | null;
  readonly effectiveExecutionMode: "native" | "wsl" | null;
  readonly effectiveWslDistribution: string | null;
  readonly probe?: {
    readonly generation: number;
    readonly kind: "test" | "retry";
    readonly requestedAt: string;
    readonly state: "pending" | "succeeded" | "failed";
  };
}
export type ComputeReservationState =
  | "RESERVED"
  | "DISPATCHING"
  | "RUNNING"
  | "RESULT_ACCEPTED"
  | "CANCELLING"
  | "UNRESOLVED"
  | "RELEASED";
export interface ComputeEnvironmentConfiguration {
  readonly connection: SSHConnection | null;
  readonly pinnedHostKey: PinnedHostKey | null;
  readonly effectiveExecutionMode?: "native" | "wsl" | null;
  readonly effectiveWslDistribution?: string | null;
}
/** Transport identity excludes scheduling revision and observed runtime: a
 * reused attachment must still reconcile the actual mode before admission. */
export function computeEnvironmentConfigurationIdentity(configuration: ComputeEnvironmentConfiguration): string {
  return canonicalizeJson({
    connection: configuration.connection === null ? null : { ...connection(configuration.connection) },
    pinnedHostKey:
      configuration.pinnedHostKey === null
        ? null
        : { publicKey: configuration.pinnedHostKey.publicKey, fingerprint: configuration.pinnedHostKey.fingerprint },
  });
}
function executionConfigurationIdentity(configuration: ComputeEnvironmentConfiguration): string {
  return canonicalizeJson({
    transport: computeEnvironmentConfigurationIdentity(configuration),
    effectiveExecutionMode: configuration.effectiveExecutionMode ?? null,
    effectiveWslDistribution: configuration.effectiveWslDistribution ?? null,
  });
}
export interface ComputeReservation {
  readonly claimToken: string;
  readonly jobId: string;
  readonly environmentId: string;
  readonly configurationRevision: number;
  readonly configuration: ComputeEnvironmentConfiguration;
  readonly state: ComputeReservationState;
  readonly agentId: string | null;
  readonly agentIncarnation: string | null;
  readonly descriptorDigest: string | null;
  readonly resultDigest: string | null;
  readonly sealIdentityDigest: string | null;
  readonly acceptedAt: string | null;
  readonly startedAt: string | null;
  readonly attemptHeartbeatAt: string | null;
  readonly reservedAt: string;
  readonly updatedAt: string;
}
export interface ComputeProbeRequest {
  readonly environmentId: string;
  readonly configurationRevision: number;
  readonly generation: number;
  readonly kind: "test" | "retry";
  readonly requestedAt: string;
}
export class ComputeEnvironmentValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ComputeEnvironmentValidationError";
  }
}
export class ComputeEnvironmentRevisionConflictError extends Error {
  constructor() {
    super("Compute environment configuration changed; reload before editing");
    this.name = "ComputeEnvironmentRevisionConflictError";
  }
}
/** The single held-worktree predicate shared by reads (hasHeldWorktrees) and removal/endpoint guards. */
const HELD_WORKTREE_CUSTODY = "SELECT 1 FROM remote_worktree_custody WHERE environment_id=? AND state<>'RECLAIMED'";

export class ComputeEnvironmentBusyError extends Error {
  constructor(message = "Compute environment has unresolved executions or worktree custody") {
    super(message);
    this.name = "ComputeEnvironmentBusyError";
  }
}
interface EnvironmentRow {
  id: string;
  label: string;
  kind: "local" | "ssh";
  enabled: number;
  lane_limit: number;
  priority: number;
  revision: number;
  connection_json: string | null;
  pinned_host_key_json: string | null;
  created_at: string;
}
/** Bounded window for a transition that needs fresh SSH verification. It starts at
 * the actual transition (new setup, connection/key change or re-enable without
 * current authority) and is never extended by a later scheduling-only save. */
const SSH_VERIFICATION_WINDOW_MS = 120_000;
const SSH_VERIFICATION_DIAGNOSTIC = "Verifying the executor for the saved configuration";
export const SSH_DISABLED_IDLE_DIAGNOSTIC = "Not monitored while disabled and idle";
const controlCharacters = /[\u0000-\u001f\u007f]/;
function text(value: unknown, name: string, maximum = 4096): asserts value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximum || controlCharacters.test(value))
    throw new ComputeEnvironmentValidationError(`Invalid ${name}`);
}
function integer(value: unknown, name: string, minimum: number, maximum: number): asserts value is number {
  if (!Number.isInteger(value) || (value as number) < minimum || (value as number) > maximum)
    throw new ComputeEnvironmentValidationError(`${name} must be an integer from ${minimum} to ${maximum}`);
}
function connection(value: SSHConnection): SSHConnection {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new ComputeEnvironmentValidationError("Invalid SSH connection");
  const fields = new Set([
    "host",
    "user",
    "port",
    "executionMode",
    "wslDistribution",
    "entrypoint",
    "runtimePath",
    "workspaceRoot",
    "cacheRoot",
  ]);
  if (Object.keys(value).some((key) => !fields.has(key)))
    throw new ComputeEnvironmentValidationError("Unknown SSH connection field");
  for (const [name, part] of [
    ["host", value.host],
    ["user", value.user],
  ] as const) {
    if (name === "user" && part === undefined) continue;
    text(part, name, 255);
    if (/\s/.test(part) || part.startsWith("-") || !/^[\p{L}\p{N}_.:@%+[\]-]+$/u.test(part))
      throw new ComputeEnvironmentValidationError(`Invalid SSH ${name}`);
  }
  if (value.port !== undefined) integer(value.port, "port", 1, 65535);
  if (value.executionMode !== undefined && !["auto", "native", "wsl"].includes(value.executionMode))
    throw new ComputeEnvironmentValidationError("Invalid execution mode");
  if (value.wslDistribution !== undefined) {
    text(value.wslDistribution, "WSL distribution", 255);
    if (value.wslDistribution.startsWith("-")) throw new ComputeEnvironmentValidationError("Invalid WSL distribution");
  }
  for (const name of ["entrypoint", "runtimePath", "workspaceRoot", "cacheRoot"] as const) {
    const part = value[name];
    if (part === undefined) continue;
    if (name === "entrypoint") {
      try {
        assertComputeLinuxPath(part);
      } catch {
        throw new ComputeEnvironmentValidationError("Unsafe entrypoint");
      }
      continue;
    }
    text(part, name);
    if (part.startsWith("-") || part.split("/").includes("..") || part === "/" || !part.startsWith("/"))
      throw new ComputeEnvironmentValidationError(`Unsafe ${name}`);
  }
  return {
    host: value.host,
    ...(value.user === undefined ? {} : { user: value.user }),
    ...(value.port === undefined ? {} : { port: value.port }),
    ...(value.executionMode === undefined ? {} : { executionMode: value.executionMode }),
    ...(value.wslDistribution === undefined ? {} : { wslDistribution: value.wslDistribution }),
    ...(value.entrypoint === undefined ? {} : { entrypoint: value.entrypoint }),
    ...(value.runtimePath === undefined ? {} : { runtimePath: value.runtimePath }),
    ...(value.workspaceRoot === undefined ? {} : { workspaceRoot: value.workspaceRoot }),
    ...(value.cacheRoot === undefined ? {} : { cacheRoot: value.cacheRoot }),
  };
}
/** A final saved connection must be launchable: Linux landings reject a distribution
 * override and Windows landings reject native, so native plus a distribution never runs.
 * Checked on the merged result at write time only, so persisted rows stay readable. */
function assertRunnableConnection(value: SSHConnection): void {
  if (value.executionMode === "native" && value.wslDistribution !== undefined)
    throw new ComputeEnvironmentValidationError(
      "Native execution cannot use a WSL distribution; clear the distribution",
    );
}
function validatePatch(patch: ComputeEnvironmentPatch): void {
  if (
    patch === null ||
    typeof patch !== "object" ||
    Array.isArray(patch) ||
    Object.keys(patch).some((key) => !["label", "enabled", "laneLimit", "priority", "connection"].includes(key))
  )
    throw new ComputeEnvironmentValidationError("Invalid compute environment fields");
  if (patch.label !== undefined) {
    text(patch.label, "label", 200);
    if (!patch.label.trim()) throw new ComputeEnvironmentValidationError("Invalid label");
  }
  if (patch.enabled !== undefined && typeof patch.enabled !== "boolean")
    throw new ComputeEnvironmentValidationError("Invalid enabled flag");
  if (patch.laneLimit !== undefined) integer(patch.laneLimit, "lane limit", 0, 32);
  if (patch.priority !== undefined) integer(patch.priority, "priority", -100, 100);
  if (patch.connection !== undefined) connection(patch.connection);
}

/** Durable desired state and side-effect-free projections. Only the execution
 * coordinator records observations/reservations; reads never contact a host. */
export class ComputeEnvironmentStore {
  constructor(private readonly database: ParangDatabase) {}

  admissionHold() {
    const holds = this.database.sqlite
      .query<{ reason: AdmissionHoldReason; held: number; revision: number; updated_at: string }, []>(
        "SELECT reason,held,revision,updated_at FROM compute_admission_holds ORDER BY reason",
      )
      .all()
      .map((row) => ({ reason: row.reason, held: row.held === 1, revision: row.revision, updatedAt: row.updated_at }));
    return {
      held: holds.some((hold) => hold.held),
      reasons: holds.filter((hold) => hold.held).map((hold) => hold.reason),
      holds,
    };
  }

  setAdmissionHold(reason: AdmissionHoldReason, held: boolean, expectedRevision?: number) {
    if (!["local_confirmation", "operator_pause", "update"].includes(reason) || typeof held !== "boolean")
      throw new ComputeEnvironmentValidationError("Invalid admission hold");
    if (expectedRevision !== undefined) integer(expectedRevision, "revision", 1, Number.MAX_SAFE_INTEGER);
    const changed = this.database.sqlite
      .query(
        "UPDATE compute_admission_holds SET held=?,revision=revision+1,updated_at=? WHERE reason=? AND (? IS NULL OR revision=?)",
      )
      .run(Number(held), new Date().toISOString(), reason, expectedRevision ?? null, expectedRevision ?? null);
    if (changed.changes !== 1) throw new ComputeEnvironmentRevisionConflictError();
    return this.admissionHold();
  }

  private row(id: string): EnvironmentRow | null {
    return this.database.sqlite
      .query<EnvironmentRow, [string]>("SELECT * FROM compute_environments WHERE id=? AND removed_at IS NULL")
      .get(id);
  }
  private requireRevision(id: string, revision: number): EnvironmentRow {
    integer(revision, "revision", 1, Number.MAX_SAFE_INTEGER);
    const row = this.row(id);
    if (row === null || row.revision !== revision) throw new ComputeEnvironmentRevisionConflictError();
    return row;
  }
  /** Rebind still-valid evidence of the same executor to the next settings
   * revision. Heartbeat, expiry, incarnation and identity are never touched, so a
   * save cannot extend freshness; late reports for the old revision stay refused. */
  private carryObservation(id: string, from: number, accept: "any" | "verified" | "verifying"): boolean {
    const observed = this.database.sqlite
      .query<
        {
          heartbeat_at: string;
          expires_at: string;
          status: string;
          ready: number;
          compatible: number;
          reconciled: number;
        },
        [string, number]
      >(
        "SELECT heartbeat_at,expires_at,status,ready,compatible,reconciled FROM compute_environment_observations WHERE environment_id=? AND configuration_revision=?",
      )
      .get(id, from);
    const at = Date.now();
    if (
      observed === null ||
      !(Date.parse(observed.heartbeat_at) <= at && Date.parse(observed.expires_at) > at) ||
      (accept === "verified" &&
        !(
          observed.status === "ready" &&
          observed.ready === 1 &&
          observed.compatible === 1 &&
          observed.reconciled === 1
        )) ||
      (accept === "verifying" && !(observed.status === "reconciling" && observed.ready === 0))
    )
      return false;
    return (
      this.database.sqlite
        .query(
          "UPDATE compute_environment_observations SET configuration_revision=? WHERE environment_id=? AND configuration_revision=?",
        )
        .run(from + 1, id, from).changes === 1
    );
  }
  /** Zero-slot Reconciling until the coordinator verifies the current revision.
   * Keeps the last actual heartbeat, agent identity and incarnation (supervised
   * attempts stay bound to them) and never claims contact. */
  private markVerifying(id: string, revision: number): void {
    const at = new Date();
    const timestamp = at.toISOString();
    this.database.sqlite
      .query(`INSERT INTO compute_environment_observations
      (environment_id,configuration_revision,agent_incarnation,status,ready,compatible,reconciled,heartbeat_at,expires_at,diagnostic,coordinator_block)
      SELECT id,?,'unverified','reconciling',0,0,0,CASE WHEN julianday(created_at)<=julianday(?) THEN created_at ELSE ? END,?,?,0
      FROM compute_environments WHERE id=? AND kind='ssh' AND revision=? AND removed_at IS NULL
      ON CONFLICT(environment_id) DO UPDATE SET configuration_revision=excluded.configuration_revision,
      status='reconciling',ready=0,reconciled=0,diagnostic=excluded.diagnostic,coordinator_block=0,
      effective_execution_mode=NULL,effective_wsl_distribution=NULL,expires_at=excluded.expires_at,
      heartbeat_at=CASE WHEN julianday(compute_environment_observations.heartbeat_at)<=julianday(?)
        THEN compute_environment_observations.heartbeat_at ELSE ? END`)
      .run(
        revision,
        timestamp,
        timestamp,
        new Date(at.getTime() + SSH_VERIFICATION_WINDOW_MS).toISOString(),
        SSH_VERIFICATION_DIAGNOSTIC,
        id,
        revision,
        timestamp,
        timestamp,
      );
  }
  private hasLegacyClaims(): boolean {
    return (
      this.database.sqlite
        .query<{ id: string }, []>(
          "SELECT j.id FROM review_jobs j WHERE j.state='RUNNING' AND NOT EXISTS (SELECT 1 FROM compute_environment_reservations r WHERE r.claim_token=j.claim_token) AND NOT EXISTS (SELECT 1 FROM review_runs run WHERE run.id=j.claim_token AND run.job_id=j.id AND run.state='RUNNING' AND run.phase='publication_recovery') LIMIT 1",
        )
        .get() !== null
    );
  }
  private project(row: EnvironmentRow, at: string): ComputeEnvironment {
    const observed = this.database.sqlite
      .query<
        {
          configuration_revision: number;
          status: ComputeEnvironment["status"];
          ready: number;
          compatible: number;
          reconciled: number;
          heartbeat_at: string;
          expires_at: string;
          peer_contact_at: string | null;
          diagnostic: string | null;
          effective_execution_mode: "native" | "wsl" | null;
          effective_wsl_distribution: string | null;
        },
        [string]
      >("SELECT * FROM compute_environment_observations WHERE environment_id=?")
      .get(row.id);
    const counts = this.database.sqlite
      .query<
        { running: number; reserved: number; unresolved: number; occupied: number; held: number },
        [string, string]
      >(
        `SELECT count(*) AS occupied,
        coalesce(sum(state IN ('RUNNING','RESULT_ACCEPTED','CANCELLING')),0) AS running,
        coalesce(sum(state IN ('RESERVED','DISPATCHING')),0) AS reserved,
        coalesce(sum(state='UNRESOLVED'),0) AS unresolved,
        EXISTS (${HELD_WORKTREE_CUSTODY}) AS held
       FROM compute_environment_reservations WHERE environment_id=? AND state<>'RELEASED'`,
      )
      .get(row.id, row.id)!;
    const fresh =
      observed !== null &&
      observed.configuration_revision === row.revision &&
      Date.parse(observed.heartbeat_at) <= Date.parse(at) &&
      Date.parse(observed.expires_at) > Date.parse(at);
    const configuration: ComputeEnvironmentConfiguration = {
      connection: row.connection_json === null ? null : (JSON.parse(row.connection_json) as SSHConnection),
      pinnedHostKey: row.pinned_host_key_json === null ? null : (JSON.parse(row.pinned_host_key_json) as PinnedHostKey),
      effectiveExecutionMode: observed?.effective_execution_mode ?? null,
      effectiveWslDistribution: observed?.effective_wsl_distribution ?? null,
    };
    const identity = executionConfigurationIdentity(configuration);
    const transportIdentity = computeEnvironmentConfigurationIdentity(configuration);
    // Revision changes include label/limits/priority edits, which must not
    // drain an unchanged executor. Compare immutable execution identity, not
    // the revision or JSON object insertion order, while counting every slot.
    const materialConfigurationOccupied = this.database.sqlite
      .query<{ configuration_json: string }, [string, string]>(
        `SELECT configuration_json FROM compute_environment_reservations WHERE environment_id=? AND state<>'RELEASED'
       UNION ALL SELECT configuration_json FROM remote_worktree_custody WHERE environment_id=? AND state<>'RECLAIMED'`,
      )
      .all(row.id, row.id)
      .some((reservation) => {
        const retained = JSON.parse(reservation.configuration_json) as ComputeEnvironmentConfiguration;
        if (computeEnvironmentConfigurationIdentity(retained) !== transportIdentity) return true;
        // Unknown mode in a non-ready report is not evidence of a mode change.
        if (!fresh || observed.status !== "ready") return false;
        return executionConfigurationIdentity(retained) !== identity;
      });
    const candidate = this.database.sqlite
      .query<{ public_key: string; fingerprint: string }, [string, number]>(
        "SELECT public_key,fingerprint FROM compute_environment_host_key_candidates WHERE environment_id=? AND configuration_revision=?",
      )
      .get(row.id, row.revision);
    const probe =
      row.kind === "ssh"
        ? this.database.sqlite
            .query<
              {
                generation: number;
                kind: "test" | "retry";
                requestedAt: string;
                state: "pending" | "succeeded" | "failed" | null;
              },
              [string, number]
            >(`SELECT generation,kind,requested_at AS requestedAt,
      CASE WHEN completed_generation<generation THEN 'pending' ELSE outcome END AS state
      FROM compute_environment_probe_requests WHERE environment_id=? AND configuration_revision=?`)
            .get(row.id, row.revision)
        : null;
    const verified =
      !materialConfigurationOccupied &&
      fresh &&
      observed.status === "ready" &&
      observed.ready === 1 &&
      observed.compatible === 1 &&
      observed.reconciled === 1 &&
      (row.kind === "local" || row.pinned_host_key_json !== null);
    const online = row.enabled === 1 && verified ? row.lane_limit : 0;
    const created = Date.parse(row.created_at);
    // A new SSH worker has never been verified; that is pending setup, not an outage.
    const awaitingFirstVerification =
      row.kind === "ssh" &&
      row.enabled === 1 &&
      observed === null &&
      created <= Date.parse(at) &&
      created + SSH_VERIFICATION_WINDOW_MS > Date.parse(at);
    // The coordinator deliberately stops watching an idle disabled worker, so
    // missing evidence there is not an executor heartbeat failure.
    const unmonitored = row.kind === "ssh" && row.enabled === 0 && !fresh && counts.occupied === 0 && counts.held === 0;
    return {
      ...(probe?.state ? { probe: { ...probe, state: probe.state } } : {}),
      id: row.id,
      label: row.label,
      kind: row.kind,
      enabled: row.enabled === 1,
      laneLimit: row.lane_limit,
      priority: row.priority,
      revision: row.revision,
      connection: row.connection_json === null ? null : (JSON.parse(row.connection_json) as SSHConnection),
      pinnedHostKey: row.pinned_host_key_json === null ? null : (JSON.parse(row.pinned_host_key_json) as PinnedHostKey),
      hostKeyCandidate:
        candidate === null ? null : { publicKey: candidate.public_key, fingerprint: candidate.fingerprint },
      configuredLanes: row.lane_limit,
      onlineLanes: online,
      availableLanes: this.admissionHold().held || this.hasLegacyClaims() ? 0 : Math.max(0, online - counts.occupied),
      running: counts.running,
      reserved: counts.reserved,
      unresolved: counts.unresolved,
      hasHeldWorktrees: counts.held === 1,
      status: materialConfigurationOccupied
        ? "reconciling"
        : fresh
          ? observed.status
          : awaitingFirstVerification
            ? "reconciling"
            : "offline",
      lastContact: (row.kind === "local" ? observed?.heartbeat_at : observed?.peer_contact_at) ?? null,
      diagnostic: materialConfigurationOccupied
        ? "Draining executions from the previous configuration"
        : fresh
          ? observed.diagnostic
          : unmonitored
            ? SSH_DISABLED_IDLE_DIAGNOSTIC
            : awaitingFirstVerification
              ? SSH_VERIFICATION_DIAGNOSTIC
              : observed === null
                ? "No executor heartbeat"
                : "Executor heartbeat expired or configuration changed",
      effectiveExecutionMode: verified ? observed.effective_execution_mode : null,
      effectiveWslDistribution:
        verified && observed.effective_execution_mode === "wsl" ? observed.effective_wsl_distribution : null,
    };
  }
  list(at = new Date().toISOString()): readonly ComputeEnvironment[] {
    return this.database.sqlite
      .query<EnvironmentRow, []>(
        "SELECT * FROM compute_environments WHERE removed_at IS NULL ORDER BY kind='local' DESC,label,id",
      )
      .all()
      .map((row) => this.project(row, at));
  }
  get(id: string, at = new Date().toISOString()): ComputeEnvironment | null {
    const row = this.row(id);
    return row === null ? null : this.project(row, at);
  }
  /** Stable candidate order. The claim transaction rotates exact priority /
   * occupancy ties using the last durable reservation, not a read-side cursor. */
  listEligible(at = new Date().toISOString()): readonly ComputeEnvironment[] {
    return this.list(at)
      .filter((row) => row.availableLanes > 0)
      .sort(
        (a, b) =>
          b.priority - a.priority ||
          (a.running + a.reserved + a.unresolved) / a.laneLimit -
            (b.running + b.reserved + b.unresolved) / b.laneLimit ||
          a.id.localeCompare(b.id),
      );
  }
  add(input: ComputeEnvironmentInput): ComputeEnvironment {
    validatePatch(input);
    text(input.label, "label", 200);
    const endpoint = connection(input.connection);
    assertRunnableConnection(endpoint);
    const id = randomUUID();
    const at = new Date().toISOString();
    this.database.sqlite
      .query(
        "INSERT INTO compute_environments(id,label,kind,enabled,lane_limit,priority,revision,connection_json,created_at,updated_at) VALUES (?,?,'ssh',?,?,?,1,?,?,?)",
      )
      .run(
        id,
        input.label,
        Number(input.enabled ?? true),
        input.laneLimit ?? 3,
        input.priority ?? 0,
        JSON.stringify(endpoint),
        at,
        at,
      );
    return this.get(id)!;
  }
  update(id: string, expectedRevision: number, patch: ComputeEnvironmentPatch): ComputeEnvironment {
    validatePatch(patch);
    return this.database.transaction(() => {
      const old = this.requireRevision(id, expectedRevision);
      if (old.kind === "local" && patch.connection !== undefined)
        throw new ComputeEnvironmentValidationError("Local does not have an SSH connection");
      let nextConnection = old.connection_json;
      if (patch.connection !== undefined) {
        const next = connection(patch.connection);
        assertRunnableConnection(next);
        nextConnection = JSON.stringify(next);
      }
      const endpointChanged =
        computeEnvironmentConfigurationIdentity({
          connection: old.connection_json === null ? null : (JSON.parse(old.connection_json) as SSHConnection),
          pinnedHostKey: null,
        }) !==
        computeEnvironmentConfigurationIdentity({
          connection: nextConnection === null ? null : (JSON.parse(nextConnection) as SSHConnection),
          pinnedHostKey: null,
        });
      if (endpointChanged && this.hasCustody(id)) throw new ComputeEnvironmentBusyError();
      if (endpointChanged)
        this.database.sqlite
          .query(
            "UPDATE compute_environment_observations SET peer_contact_at=NULL,peer_target=NULL WHERE environment_id=?",
          )
          .run(id);
      // Reservations retain the exact old connection/key snapshot for recovery.
      // The revision is settings concurrency only: still-valid evidence of an
      // unchanged executor carries over below; anything else must be reverified.
      this.database.sqlite
        .query(
          "UPDATE compute_environments SET label=?,enabled=?,lane_limit=?,priority=?,connection_json=?,pinned_host_key_json=?,revision=revision+1,updated_at=? WHERE id=?",
        )
        .run(
          patch.label ?? old.label,
          patch.enabled === undefined ? old.enabled : Number(patch.enabled),
          patch.laneLimit ?? old.lane_limit,
          patch.priority ?? old.priority,
          nextConnection,
          endpointChanged ? null : old.pinned_host_key_json,
          new Date().toISOString(),
          id,
        );
      const enabled = patch.enabled === undefined ? old.enabled === 1 : patch.enabled;
      if (old.kind === "local") {
        // The Local executor is unchanged by any settings edit.
        this.carryObservation(id, old.revision, "any");
      } else if (endpointChanged) {
        if (enabled) this.markVerifying(id, old.revision + 1);
      } else {
        const carriedBlock =
          this.database.sqlite
            .query(`UPDATE compute_environment_observations SET configuration_revision=?
          WHERE environment_id=? AND configuration_revision=? AND coordinator_block=1 AND status='blocked'`)
            .run(old.revision + 1, id, old.revision).changes === 1;
        const pinned = old.pinned_host_key_json !== null;
        if (!carriedBlock) {
          if (old.enabled === 0 && enabled) {
            // Re-enabling keeps only current authenticated authority; otherwise verify first.
            if (!(pinned && this.carryObservation(id, old.revision, "verified")))
              this.markVerifying(id, old.revision + 1);
          } else this.carryObservation(id, old.revision, pinned ? "any" : "verifying");
        }
      }
      return this.get(id)!;
    });
  }
  private hasCustody(id: string): boolean {
    return (
      this.database.sqlite
        .query<{ held: number }, [string]>(`SELECT EXISTS (${HELD_WORKTREE_CUSTODY}) AS held`)
        .get(id)!.held === 1
    );
  }
  remove(id: string, expectedRevision: number): void {
    this.database.transaction(() => {
      const row = this.requireRevision(id, expectedRevision);
      if (row.kind === "local") throw new ComputeEnvironmentValidationError("Local cannot be removed");
      const occupied =
        this.database.sqlite
          .query<{ claim_token: string }, [string]>(
            "SELECT claim_token FROM compute_environment_reservations WHERE environment_id=? AND state<>'RELEASED' LIMIT 1",
          )
          .get(id) !== null;
      if (this.hasCustody(id) || occupied) throw new ComputeEnvironmentBusyError();
      // Tombstones retain released execution provenance and prevent ID reuse.
      this.database.sqlite
        .query("UPDATE compute_environments SET removed_at=?,enabled=0,revision=revision+1 WHERE id=?")
        .run(new Date().toISOString(), id);
    });
  }
  confirmLocal(
    expectedRevision: number,
    input: { readonly laneLimit: number; readonly priority?: number; readonly resumeAdmission?: boolean },
  ): ComputeEnvironment {
    integer(input.laneLimit, "lane limit", 0, 32);
    if (input.resumeAdmission !== undefined && typeof input.resumeAdmission !== "boolean")
      throw new ComputeEnvironmentValidationError("Invalid resume admission flag");
    return this.database.transaction(() => {
      const result = this.update("local", expectedRevision, {
        laneLimit: input.laneLimit,
        ...(input.priority === undefined ? {} : { priority: input.priority }),
      });
      this.setAdmissionHold("local_confirmation", false);
      if (input.resumeAdmission === true) this.setAdmissionHold("operator_pause", false);
      return { ...result, availableLanes: this.get("local")!.availableLanes };
    });
  }
  private validateHostKey(key: PinnedHostKey): void {
    text(key.publicKey, "host public key", 16384);
    text(key.fingerprint, "host fingerprint", 128);
    const parts = key.publicKey.split(" ");
    if (
      parts.length !== 2 ||
      !/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521))$/.test(parts[0]!) ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(parts[1]!)
    )
      throw new ComputeEnvironmentValidationError("Invalid host public key");
    const encoded = Buffer.from(parts[1]!, "base64");
    if (
      encoded.length < 4 ||
      encoded.readUInt32BE(0) > encoded.length - 4 ||
      encoded.subarray(4, 4 + encoded.readUInt32BE(0)).toString("utf8") !== parts[0]
    )
      throw new ComputeEnvironmentValidationError("Malformed host public key");
    const fingerprint = `SHA256:${createHash("sha256").update(encoded).digest("base64").replace(/=+$/, "")}`;
    if (fingerprint !== key.fingerprint)
      throw new ComputeEnvironmentValidationError("Host key fingerprint does not match the public key");
  }
  /** Called only with an unauthenticated transport's observed public host key. */
  recordHostKeyCandidate(id: string, expectedRevision: number, key: PinnedHostKey): boolean {
    this.validateHostKey(key);
    return (
      this.database.sqlite
        .query(`INSERT INTO compute_environment_host_key_candidates(environment_id,configuration_revision,public_key,fingerprint,observed_at)
      SELECT id,revision,?,?,? FROM compute_environments WHERE id=? AND revision=? AND kind='ssh' AND removed_at IS NULL
      ON CONFLICT(environment_id) DO UPDATE SET configuration_revision=excluded.configuration_revision,public_key=excluded.public_key,fingerprint=excluded.fingerprint,observed_at=excluded.observed_at`)
        .run(key.publicKey, key.fingerprint, new Date().toISOString(), id, expectedRevision).changes === 1
    );
  }
  approveHostKey(id: string, expectedRevision: number, approval: PinnedHostKey | string): ComputeEnvironment {
    return this.database.transaction(() => {
      if (this.requireRevision(id, expectedRevision).kind !== "ssh")
        throw new ComputeEnvironmentValidationError("Local has no SSH host key");
      const candidate = this.get(id)!.hostKeyCandidate;
      if (
        candidate === null ||
        (typeof approval === "string"
          ? candidate.fingerprint !== approval
          : candidate.publicKey !== approval.publicKey || candidate.fingerprint !== approval.fingerprint)
      )
        throw new ComputeEnvironmentValidationError("Approve the host key observed for this configuration");
      this.validateHostKey(candidate);
      const keyChanged = JSON.stringify(candidate) !== JSON.stringify(this.get(id)!.pinnedHostKey);
      if (this.hasCustody(id) && keyChanged) throw new ComputeEnvironmentBusyError();
      if (keyChanged)
        this.database.sqlite
          .query(
            "UPDATE compute_environment_observations SET peer_contact_at=NULL,peer_target=NULL WHERE environment_id=?",
          )
          .run(id);
      const row = this.row(id)!;
      this.database.sqlite
        .query("UPDATE compute_environments SET pinned_host_key_json=?,revision=revision+1,updated_at=? WHERE id=?")
        .run(JSON.stringify(candidate), new Date().toISOString(), id);
      if (!keyChanged) this.carryObservation(id, row.revision, "any");
      else if (row.enabled === 1) this.markVerifying(id, row.revision + 1);
      return this.get(id)!;
    });
  }
  /** Bind the contact cache to the resolved target before any connection attempt. */
  bindPeerTarget(id: string, revision: number, target: string): boolean {
    return (
      this.database.tryWithoutBusyWait(
        () =>
          this.database.sqlite
            .query(`UPDATE compute_environment_observations SET
        peer_contact_at=CASE WHEN peer_target IS ? THEN peer_contact_at ELSE NULL END, peer_target=?
        WHERE environment_id=? AND EXISTS (SELECT 1 FROM compute_environments
          WHERE id=? AND revision=? AND kind='ssh' AND removed_at IS NULL)`)
            .run(target, target, id, id, revision).changes === 1,
      ) ?? false
    );
  }
  /** Best-effort, no-wait cache write; never extends readiness or expiry. */
  recordPeerContact(id: string, revision: number, target: string, at: string): boolean {
    if (!Number.isFinite(Date.parse(at))) throw new ComputeEnvironmentValidationError("Invalid peer contact time");
    return (
      this.database.tryWithoutBusyWait(
        () =>
          this.database.sqlite
            .query(`UPDATE compute_environment_observations SET peer_contact_at=?
        WHERE environment_id=? AND peer_target=? AND (peer_contact_at IS NULL OR julianday(peer_contact_at)<=julianday(?))
        AND EXISTS (SELECT 1 FROM compute_environments WHERE id=? AND revision=? AND kind='ssh'
          AND pinned_host_key_json IS NOT NULL AND removed_at IS NULL)`)
            .run(at, id, target, at, id, revision).changes === 1,
      ) ?? false
    );
  }
  /** Raw persisted observation used to recover a coordinator-owned fault quarantine across restart. */
  readQuarantineState(id: string): {
    readonly configurationRevision: number;
    readonly agentId: string | null;
    readonly agentIncarnation: string;
    readonly status: ComputeEnvironmentObservation["status"];
    readonly diagnostic: string | null;
  } | null {
    return (
      this.database.sqlite
        .query<
          {
            configurationRevision: number;
            agentId: string | null;
            agentIncarnation: string;
            status: ComputeEnvironmentObservation["status"];
            diagnostic: string | null;
          },
          [string]
        >(`SELECT configuration_revision AS configurationRevision,agent_id AS agentId,
        agent_incarnation AS agentIncarnation,status,diagnostic
        FROM compute_environment_observations WHERE environment_id=?`)
        .get(id) ?? null
    );
  }
  /** A scheduling edit can carry the block between listing and session creation.
   * Read the current revision and its exact transport in one snapshot. */
  readAdmissionBlock(id: string, configuration: ComputeEnvironmentConfiguration) {
    const row = this.database.sqlite
      .query<
        { diagnostic: string; heartbeatAt: string; connection_json: string; pinned_host_key_json: string | null },
        [string]
      >(`SELECT o.diagnostic, o.heartbeat_at AS heartbeatAt,e.connection_json,e.pinned_host_key_json
      FROM compute_environment_observations o JOIN compute_environments e ON e.id=o.environment_id
      WHERE e.id=? AND e.kind='ssh' AND e.removed_at IS NULL AND e.connection_json IS NOT NULL
        AND o.configuration_revision=e.revision AND o.coordinator_block=1 AND o.status='blocked'
        AND o.diagnostic IS NOT NULL`)
      .get(id);
    if (!row) return null;
    const current = {
      connection: JSON.parse(row.connection_json) as SSHConnection,
      pinnedHostKey: row.pinned_host_key_json === null ? null : (JSON.parse(row.pinned_host_key_json) as PinnedHostKey),
    };
    if (computeEnvironmentConfigurationIdentity(current) !== computeEnvironmentConfigurationIdentity(configuration))
      return null;
    return { diagnostic: row.diagnostic, heartbeatAt: row.heartbeatAt };
  }
  /** Withdraw a carried block without touching a replacement transport or inventing contact. */
  invalidateAdmissionBlock(id: string, configuration: ComputeEnvironmentConfiguration): boolean {
    return this.database.transaction(() => {
      const row = this.row(id);
      if (row === null || row.kind !== "ssh") return false;
      const current = {
        connection: row.connection_json === null ? null : (JSON.parse(row.connection_json) as SSHConnection),
        pinnedHostKey:
          row.pinned_host_key_json === null ? null : (JSON.parse(row.pinned_host_key_json) as PinnedHostKey),
      };
      if (computeEnvironmentConfigurationIdentity(current) !== computeEnvironmentConfigurationIdentity(configuration))
        return false;
      return (
        this.database.sqlite
          .query(`UPDATE compute_environment_observations
        SET status='offline',ready=0,reconciled=0,diagnostic='Compute coordinator stopped',coordinator_block=0
        WHERE environment_id=? AND configuration_revision=? AND coordinator_block=1`)
          .run(id, row.revision).changes === 1
      );
    });
  }
  /** Renew only the coordinator's exact latched block, without claiming peer contact. */
  renewAdmissionBlock(
    id: string,
    revision: number,
    configuration: ComputeEnvironmentConfiguration,
    diagnostic: string,
    expiresAt: string,
    observedAt: string,
    peerTarget?: string,
  ): boolean {
    return this.database.transaction(() => {
      const row = this.row(id);
      if (row === null || row.kind !== "ssh" || row.revision !== revision) return false;
      const current = {
        connection: row.connection_json === null ? null : (JSON.parse(row.connection_json) as SSHConnection),
        pinnedHostKey:
          row.pinned_host_key_json === null ? null : (JSON.parse(row.pinned_host_key_json) as PinnedHostKey),
      };
      if (computeEnvironmentConfigurationIdentity(current) !== computeEnvironmentConfigurationIdentity(configuration))
        return false;
      // Preserve the latest actual observation's identity and same-target contact,
      // even if a retry displaced the display decision while this coordinator was paused.
      return (
        this.database.sqlite
          .query(`INSERT INTO compute_environment_observations
          (environment_id,configuration_revision,agent_incarnation,status,ready,compatible,reconciled,heartbeat_at,expires_at,diagnostic,coordinator_block,peer_target)
          VALUES (?,?,'unverified','blocked',0,0,0,?,?,?,1,?)
          ON CONFLICT(environment_id) DO UPDATE SET configuration_revision=excluded.configuration_revision,
          status='blocked',ready=0,reconciled=0,diagnostic=excluded.diagnostic,expires_at=excluded.expires_at,coordinator_block=1,
          peer_contact_at=CASE WHEN excluded.peer_target IS NULL OR excluded.peer_target IS compute_environment_observations.peer_target THEN compute_environment_observations.peer_contact_at ELSE NULL END,
          peer_target=coalesce(excluded.peer_target,compute_environment_observations.peer_target)`)
          .run(id, revision, observedAt, expiresAt, diagnostic, peerTarget ?? null).changes === 1
      );
    });
  }
  /** Publish the observation and its coordinator ownership as one atomic write. */
  recordAdmissionBlock(
    id: string,
    configuration: ComputeEnvironmentConfiguration,
    observation: ComputeEnvironmentObservation,
  ): boolean {
    return this.database.transaction(() => {
      this.recordObservation(id, observation);
      return this.renewAdmissionBlock(
        id,
        observation.configurationRevision,
        configuration,
        observation.diagnostic!,
        observation.expiresAt,
        observation.heartbeatAt,
        observation.peerTarget,
      );
    });
  }
  /** Publish an executor's loss (never readiness) as one atomic write. A scheduling-only
   * save may have carried this executor's evidence to a newer revision after the reporter
   * read its revision; the loss then lands on that revision instead of being refused as
   * stale. Only the same transport identity whose current evidence is owned by the
   * reporting incarnation may be withdrawn. A superseded probe may only retract its
   * own Ready row, even when the settings revision has not changed. */
  withdrawObservation(
    id: string,
    configuration: ComputeEnvironmentConfiguration,
    observation: ComputeEnvironmentObservation,
    scope: "current" | "owned-ready" = "current",
  ): boolean {
    if (observation.status === "ready" || observation.ready)
      throw new ComputeEnvironmentValidationError("Withdrawal cannot publish readiness");
    return this.database.transaction(() => {
      if (scope === "current" && this.recordObservation(id, observation)) return true;
      const row = this.row(id);
      if (
        row === null ||
        row.revision < observation.configurationRevision ||
        (row.revision === observation.configurationRevision && scope === "current") ||
        observation.agentIncarnation === "unverified"
      )
        return false;
      const current = {
        connection: row.connection_json === null ? null : (JSON.parse(row.connection_json) as SSHConnection),
        pinnedHostKey:
          row.pinned_host_key_json === null ? null : (JSON.parse(row.pinned_host_key_json) as PinnedHostKey),
      };
      if (computeEnvironmentConfigurationIdentity(current) !== computeEnvironmentConfigurationIdentity(configuration))
        return false;
      const owned = this.database.sqlite
        .query<{ owned: number }, [string, number, string, number]>(
          `SELECT EXISTS (SELECT 1 FROM compute_environment_observations
          WHERE environment_id=? AND configuration_revision=? AND agent_incarnation=? AND coordinator_block=0
            AND (?=0 OR (status='ready' AND ready=1))) AS owned`,
        )
        .get(id, row.revision, observation.agentIncarnation, Number(scope === "owned-ready"))!.owned;
      if (owned !== 1) return false;
      return this.recordObservation(id, { ...observation, configurationRevision: row.revision });
    });
  }
  recordObservation(id: string, observation: ComputeEnvironmentObservation): boolean {
    text(observation.agentIncarnation, "agent incarnation", 255);
    if (observation.agentId !== undefined && observation.agentId !== null)
      text(observation.agentId, "agent identity", 255);
    integer(observation.configurationRevision, "configuration revision", 1, Number.MAX_SAFE_INTEGER);
    if (
      !["ready", "offline", "blocked", "reconciling"].includes(observation.status) ||
      [observation.ready, observation.compatible, observation.reconciled].some((value) => typeof value !== "boolean") ||
      !Number.isFinite(Date.parse(observation.heartbeatAt)) ||
      !Number.isFinite(Date.parse(observation.expiresAt)) ||
      Date.parse(observation.expiresAt) <= Date.parse(observation.heartbeatAt)
    )
      throw new ComputeEnvironmentValidationError("Invalid executor observation");
    if (observation.diagnostic !== undefined) text(observation.diagnostic, "diagnostic", 2000);
    if (
      observation.effectiveExecutionMode !== undefined &&
      !["native", "wsl"].includes(observation.effectiveExecutionMode)
    )
      throw new ComputeEnvironmentValidationError("Invalid observed execution mode");
    if (observation.effectiveWslDistribution !== undefined) {
      text(observation.effectiveWslDistribution, "observed WSL distribution", 255);
      if (observation.effectiveExecutionMode !== "wsl")
        throw new ComputeEnvironmentValidationError("Observed distribution requires WSL mode");
    }
    const result = this.database.sqlite
      .query(`INSERT INTO compute_environment_observations(environment_id,configuration_revision,agent_id,agent_incarnation,status,ready,compatible,reconciled,heartbeat_at,expires_at,diagnostic,effective_execution_mode,effective_wsl_distribution,peer_target)
      SELECT id,?,?,?,?,?,?,?,?,?,?,?,?,? FROM compute_environments WHERE id=? AND revision=? AND removed_at IS NULL
      ON CONFLICT(environment_id) DO UPDATE SET configuration_revision=excluded.configuration_revision,
      agent_id=CASE WHEN excluded.agent_incarnation='unverified' AND compute_environment_observations.agent_incarnation<>'unverified' THEN compute_environment_observations.agent_id ELSE excluded.agent_id END,
      agent_incarnation=CASE WHEN excluded.agent_incarnation='unverified' AND compute_environment_observations.agent_incarnation<>'unverified' THEN compute_environment_observations.agent_incarnation ELSE excluded.agent_incarnation END,
      status=excluded.status,ready=excluded.ready,compatible=excluded.compatible,reconciled=excluded.reconciled,heartbeat_at=excluded.heartbeat_at,expires_at=excluded.expires_at,diagnostic=excluded.diagnostic,effective_execution_mode=excluded.effective_execution_mode,effective_wsl_distribution=excluded.effective_wsl_distribution,peer_contact_at=CASE WHEN excluded.peer_target IS NULL OR excluded.peer_target IS compute_environment_observations.peer_target THEN compute_environment_observations.peer_contact_at ELSE NULL END,peer_target=coalesce(excluded.peer_target,compute_environment_observations.peer_target)
      ,coordinator_block=0
      WHERE julianday(excluded.heartbeat_at)>=julianday(compute_environment_observations.heartbeat_at)`)
      .run(
        observation.configurationRevision,
        observation.agentId ?? null,
        observation.agentIncarnation,
        observation.status,
        Number(observation.ready),
        Number(observation.compatible),
        Number(observation.reconciled),
        observation.heartbeatAt,
        observation.expiresAt,
        observation.diagnostic ?? null,
        observation.effectiveExecutionMode ?? null,
        observation.effectiveWslDistribution ?? null,
        observation.peerTarget ?? null,
        id,
        observation.configurationRevision,
      );
    return result.changes === 1;
  }
  requestProbe(id: string, expectedRevision: number, kind: "test" | "retry"): number {
    if (kind !== "test" && kind !== "retry") throw new ComputeEnvironmentValidationError("Invalid probe kind");
    return this.database.transaction(() => {
      this.requireRevision(id, expectedRevision);
      return this.database.sqlite
        .query<
          { generation: number },
          [string, number, string, string]
        >(`INSERT INTO compute_environment_probe_requests(environment_id,configuration_revision,generation,kind,requested_at) VALUES (?,?,1,?,?)
        ON CONFLICT(environment_id) DO UPDATE SET generation=generation+1,configuration_revision=excluded.configuration_revision,kind=excluded.kind,requested_at=excluded.requested_at,outcome=NULL RETURNING generation`)
        .get(id, expectedRevision, kind, new Date().toISOString())!.generation;
    });
  }
  pendingProbes(): readonly ComputeProbeRequest[] {
    return this.database.sqlite
      .query<
        ComputeProbeRequest,
        []
      >(`SELECT p.environment_id AS environmentId,p.configuration_revision AS configurationRevision,p.generation,p.kind,p.requested_at AS requestedAt
      FROM compute_environment_probe_requests p JOIN compute_environments e ON e.id=p.environment_id AND e.revision=p.configuration_revision AND e.removed_at IS NULL WHERE p.completed_generation<p.generation ORDER BY p.requested_at,p.environment_id`)
      .all();
  }
  completeAdmissionBlockProbe(
    id: string,
    revision: number,
    generation: number,
    configuration: ComputeEnvironmentConfiguration,
    diagnostic: string,
    expiresAt: string,
    observedAt: string,
    candidate?: PinnedHostKey,
    peerTarget?: string,
  ): boolean {
    return this.database.transaction(() => {
      const request = this.pendingProbes().find(
        (probe) =>
          probe.environmentId === id && probe.configurationRevision === revision && probe.generation === generation,
      );
      if (
        !request ||
        (candidate && configuration.pinnedHostKey !== null) ||
        !this.renewAdmissionBlock(id, revision, configuration, diagnostic, expiresAt, observedAt, peerTarget)
      )
        return false;
      if (candidate && !this.recordHostKeyCandidate(id, revision, candidate))
        throw new ComputeEnvironmentRevisionConflictError();
      return (
        this.database.sqlite
          .query(
            "UPDATE compute_environment_probe_requests SET completed_generation=?,outcome='failed' WHERE environment_id=? AND generation=? AND configuration_revision=?",
          )
          .run(generation, id, generation, revision).changes === 1
      );
    });
  }
  completeProbe(id: string, generation: number, observation: ComputeEnvironmentObservation): boolean {
    return this.database.transaction(() => {
      const request = this.pendingProbes().find(
        (row) =>
          row.environmentId === id &&
          row.generation === generation &&
          row.configurationRevision === observation.configurationRevision,
      );
      if (request === undefined) return false;
      const heartbeat = Date.parse(observation.heartbeatAt);
      const expires = Date.parse(observation.expiresAt);
      const requested = Date.parse(request.requestedAt);
      const at = Date.now();
      if (
        !Number.isFinite(heartbeat) ||
        !Number.isFinite(expires) ||
        !Number.isFinite(requested) ||
        heartbeat < requested ||
        heartbeat > at ||
        expires <= at
      )
        return false;
      if (!this.recordObservation(id, observation)) return false;
      this.database.sqlite
        .query(
          "UPDATE compute_environment_probe_requests SET completed_generation=?,outcome=? WHERE environment_id=? AND generation=?",
        )
        .run(
          generation,
          observation.status === "ready" && observation.ready && observation.compatible && observation.reconciled
            ? "succeeded"
            : "failed",
          id,
          generation,
        );
      return true;
    });
  }
  /**
   * Remote attempts that have not started executing. A host prepares only a
   * bounded number of sources at once, so assigning more would leave claims
   * waiting there without a supervisor to renew them.
   */
  remotePreparations(): RemotePreparations {
    const rows = this.database.sqlite
      .query<{ environment_id: string; repository_id: string; count: number }, []>(`SELECT r.environment_id,
        job.repository_id,count(*) AS count FROM compute_environment_reservations r JOIN review_jobs job ON job.id=r.job_id
        WHERE r.environment_id<>'local' AND r.state<>'RELEASED' AND r.started_at IS NULL
          -- An undispatched reservation whose claim ended never reached the host.
          AND (r.state<>'RESERVED' OR (job.state='RUNNING' AND job.claim_token=r.claim_token))
        GROUP BY r.environment_id,job.repository_id`)
      .all();
    const total = (environmentId: string): number =>
      rows.reduce((sum, row) => (row.environment_id === environmentId ? sum + row.count : sum), 0);
    return {
      repositoryIds: [...new Set(rows.map((row) => row.repository_id))],
      hasRoom: (environmentId, repositoryId) =>
        environmentId === "local" ||
        (total(environmentId) < DIRECT_HOST_PREPARATIONS &&
          (repositoryId === undefined ||
            (rows.find((row) => row.environment_id === environmentId && row.repository_id === repositoryId)?.count ??
              0) < DIRECT_REPOSITORY_PREPARATIONS)),
    };
  }

  reserve(input: {
    readonly jobId: string;
    readonly claimToken: string;
    readonly environmentId: string;
    readonly configurationRevision: number;
  }): boolean {
    return this.database.transaction(() => {
      const environment = this.get(input.environmentId);
      // The claim is already committed within the caller's surrounding claim
      // transaction. Exclude only this exact new claim from legacy detection.
      const at = new Date().toISOString();
      const legacy = this.database.sqlite
        .query<{ id: string }, [string]>(
          "SELECT j.id FROM review_jobs j WHERE j.state='RUNNING' AND j.claim_token IS NOT ? AND NOT EXISTS (SELECT 1 FROM compute_environment_reservations r WHERE r.claim_token=j.claim_token) AND NOT EXISTS (SELECT 1 FROM review_runs run WHERE run.id=j.claim_token AND run.job_id=j.id AND run.state='RUNNING' AND run.phase='publication_recovery') LIMIT 1",
        )
        .get(input.claimToken);
      if (
        environment === null ||
        environment.revision !== input.configurationRevision ||
        environment.onlineLanes === 0 ||
        this.admissionHold().held ||
        legacy !== null
      )
        return false;
      const occupied = this.database.sqlite
        .query<{ count: number }, [string]>(
          "SELECT count(*) AS count FROM compute_environment_reservations WHERE environment_id=? AND state<>'RELEASED'",
        )
        .get(input.environmentId)!.count;
      if (occupied >= environment.laneLimit) return false;
      const claim = this.database.sqlite
        .query<{ repository_id: string }, [string, string, string]>(
          "SELECT repository_id FROM review_jobs WHERE id=? AND claim_token=? AND state='RUNNING' AND lease_expires_at>? AND EXISTS (SELECT 1 FROM review_runs run WHERE run.id=review_jobs.claim_token AND run.job_id=review_jobs.id AND run.state='RUNNING')",
        )
        .get(input.jobId, input.claimToken, at);
      if (claim === null || !this.remotePreparations().hasRoom(environment.id, claim.repository_id)) return false;
      const observed = this.database.sqlite
        .query<{ agent_id: string | null; agent_incarnation: string }, [string]>(
          "SELECT agent_id,agent_incarnation FROM compute_environment_observations WHERE environment_id=?",
        )
        .get(input.environmentId)!;
      const changed = this.database.sqlite
        .query(`INSERT INTO compute_environment_reservations(claim_token,job_id,environment_id,configuration_revision,configuration_json,state,agent_id,agent_incarnation,reserved_at,updated_at)
        VALUES (?,?,?,?,?,'RESERVED',?,?,?,?) ON CONFLICT DO NOTHING`)
        .run(
          input.claimToken,
          input.jobId,
          input.environmentId,
          input.configurationRevision,
          JSON.stringify({
            connection: environment.connection,
            pinnedHostKey: environment.pinnedHostKey,
            effectiveExecutionMode: environment.effectiveExecutionMode,
            effectiveWslDistribution: environment.effectiveWslDistribution,
          }),
          observed.agent_id,
          observed.agent_incarnation,
          at,
          at,
        );
      if (changed.changes !== 1) return false;
      this.database.sqlite
        .query("UPDATE review_runs SET environment_id=? WHERE id=? AND job_id=?")
        .run(input.environmentId, input.claimToken, input.jobId);
      return true;
    });
  }
  listReservations(environmentId?: string, claimToken?: string): readonly ComputeReservation[] {
    const predicates: string[] = [];
    const parameters: string[] = [];
    if (environmentId !== undefined) {
      predicates.push("environment_id=?");
      parameters.push(environmentId);
    }
    if (claimToken !== undefined) {
      predicates.push("claim_token=?");
      parameters.push(claimToken);
    }
    return this.database.sqlite
      .query<
        {
          claim_token: string;
          job_id: string;
          environment_id: string;
          configuration_revision: number;
          configuration_json: string;
          state: ComputeReservationState;
          agent_id: string | null;
          agent_incarnation: string | null;
          descriptor_digest: string | null;
          result_digest: string | null;
          seal_identity_digest: string | null;
          accepted_at: string | null;
          started_at: string | null;
          attempt_heartbeat_at: string | null;
          reserved_at: string;
          updated_at: string;
        },
        string[]
      >(
        `SELECT * FROM compute_environment_reservations${predicates.length === 0 ? "" : ` WHERE ${predicates.join(" AND ")}`} ORDER BY reserved_at,claim_token`,
      )
      .all(...parameters)
      .map((row) => ({
        claimToken: row.claim_token,
        jobId: row.job_id,
        environmentId: row.environment_id,
        configurationRevision: row.configuration_revision,
        configuration: JSON.parse(row.configuration_json) as ComputeReservation["configuration"],
        state: row.state,
        agentId: row.agent_id,
        agentIncarnation: row.agent_incarnation,
        descriptorDigest: row.descriptor_digest,
        resultDigest: row.result_digest,
        sealIdentityDigest: row.seal_identity_digest,
        acceptedAt: row.accepted_at,
        startedAt: row.started_at,
        attemptHeartbeatAt: row.attempt_heartbeat_at,
        reservedAt: row.reserved_at,
        updatedAt: row.updated_at,
      }));
  }
  /** Derive initial dispatch identity under the write lock and return it only after commit. */
  fenceReservationDispatch<T extends ReservationTransitionDetails>(
    claimToken: string,
    describe: (fencedAtMs: number) => T,
  ): T | null {
    return this.database.transaction(() => {
      const fencedAtMs = Date.now();
      const timestamp = new Date(fencedAtMs).toISOString();
      const details = describe(fencedAtMs);
      const fenced = this.transitionReservationAt(claimToken, "RESERVED", "DISPATCHING", details, timestamp);
      if (fenced === null) return null;
      if (fenced.environment_id !== "local") {
        // The descriptor fence switches from controller preparation to the
        // execution lease. It is not a heartbeat and cannot extend a replay.
        this.database.sqlite
          .query("UPDATE review_jobs SET lease_expires_at=? WHERE id=? AND claim_token=?")
          .run(leaseExpiry(DEFAULT_LEASE_MS, fencedAtMs), fenced.job_id, claimToken);
      }
      return details;
    });
  }
  transitionReservation(
    claimToken: string,
    from: ComputeReservationState,
    to: Exclude<ComputeReservationState, "RESERVED" | "RELEASED">,
    details: ReservationTransitionDetails = {},
  ): boolean {
    if (from === "RESERVED" && to === "DISPATCHING")
      return this.fenceReservationDispatch(claimToken, () => details) !== null;
    return this.transitionReservationAt(claimToken, from, to, details, now()) !== null;
  }
  private transitionReservationAt(
    claimToken: string,
    from: ComputeReservationState,
    to: Exclude<ComputeReservationState, "RESERVED" | "RELEASED">,
    details: ReservationTransitionDetails,
    timestamp: string,
  ): { job_id: string; environment_id: string } | null {
    const allowed: Partial<Record<ComputeReservationState, readonly ComputeReservationState[]>> = {
      RESERVED: ["DISPATCHING"],
      DISPATCHING: ["RUNNING", "UNRESOLVED", "CANCELLING"],
      RUNNING: ["RESULT_ACCEPTED", "CANCELLING", "UNRESOLVED"],
      RESULT_ACCEPTED: ["CANCELLING", "UNRESOLVED"],
      CANCELLING: ["UNRESOLVED"],
      UNRESOLVED: ["DISPATCHING", "RUNNING", "RESULT_ACCEPTED", "CANCELLING"],
    };
    if (!allowed[from]?.includes(to)) throw new ComputeEnvironmentValidationError("Invalid reservation transition");
    if (to === "DISPATCHING" && !/^[a-f0-9]{64}$/.test(details.descriptorDigest ?? ""))
      throw new ComputeEnvironmentValidationError("Dispatch requires an immutable descriptor digest");
    if (details.agentId !== undefined) text(details.agentId, "agent identity", 255);
    const preparingReplay = from === "UNRESOLVED" && to === "DISPATCHING";
    // Only authenticated start acknowledgement or exact running reconciliation
    // promotes an attempt to RUNNING. Retain that proof across EOF and drain.
    return this.database.sqlite
      .query<
        { job_id: string; environment_id: string },
        (string | number | null)[]
      >(`UPDATE compute_environment_reservations SET state=?,agent_id=coalesce(agent_id,?),agent_incarnation=coalesce(agent_incarnation,?),descriptor_digest=coalesce(descriptor_digest,?),started_at=CASE WHEN ?='RUNNING' THEN coalesce(started_at,?) ELSE started_at END,updated_at=? WHERE claim_token=? AND state=? AND (? IS NULL OR agent_id=? OR (agent_id IS NULL AND started_at IS NULL AND accepted_at IS NULL)) AND (? IS NULL OR descriptor_digest IS NULL OR descriptor_digest=?) AND (? IS NULL OR agent_incarnation IS NULL OR agent_incarnation=?) AND (?=0 OR (started_at IS NULL AND descriptor_digest=? AND agent_incarnation=?))
        AND (? <> 'DISPATCHING' OR NOT EXISTS (SELECT 1 FROM environment_requeue_items pending
          WHERE pending.claim_token=compute_environment_reservations.claim_token AND pending.state='checking'))
        AND (state<>'RESERVED' OR (descriptor_digest IS NULL AND NOT EXISTS (
          SELECT 1 FROM environment_requeue_items pending WHERE pending.claim_token=compute_environment_reservations.claim_token AND pending.state='checking'
        ) AND EXISTS (
          SELECT 1 FROM review_jobs j JOIN review_runs run ON run.id=j.claim_token AND run.job_id=j.id
          WHERE j.id=compute_environment_reservations.job_id AND j.claim_token=compute_environment_reservations.claim_token
            AND j.state='RUNNING' AND run.state='RUNNING' AND j.lease_expires_at>?)))
        RETURNING job_id,environment_id`)
      .get(
        to,
        details.agentId ?? null,
        details.agentIncarnation ?? null,
        details.descriptorDigest ?? null,
        to,
        timestamp,
        timestamp,
        claimToken,
        from,
        details.agentId ?? null,
        details.agentId ?? null,
        details.descriptorDigest ?? null,
        details.descriptorDigest ?? null,
        details.agentIncarnation ?? null,
        details.agentIncarnation ?? null,
        preparingReplay ? 1 : 0,
        details.descriptorDigest ?? null,
        details.agentIncarnation ?? null,
        to,
        timestamp,
      );
  }
  /** Persist verified physical evidence and release exactly its original reservation atomically. */
  recordReservationDrain(claimToken: string, proof: ComputeReservationDrainProof): boolean {
    for (const [name, value] of Object.entries({
      environment: proof.environmentId,
      agent: proof.agentId,
      incarnation: proof.agentIncarnation,
    }))
      text(value, name, 255);
    if (
      !/^[a-f0-9]{64}$/.test(proof.descriptorDigest) ||
      !["authenticated_drain", "supervisor_drained", "not_started"].includes(proof.evidence)
    )
      throw new ComputeEnvironmentValidationError("Invalid physical drain proof");
    return this.database.transaction(() => {
      const row = this.database.sqlite
        .query<{ state: string }, [string, string, string, string, string, string]>(`SELECT state
        FROM compute_environment_reservations
        WHERE claim_token=? AND environment_id=? AND agent_id=? AND agent_incarnation=? AND descriptor_digest=?
          -- A start ACK is admission, not proof of a native child. A supervisor heartbeat is.
          AND (? <> 'not_started' OR (attempt_heartbeat_at IS NULL AND attempt_supervisor_sequence IS NULL))`)
        .get(
          claimToken,
          proof.environmentId,
          proof.agentId,
          proof.agentIncarnation,
          proof.descriptorDigest,
          proof.evidence,
        );
      if (!row) return false;
      const existing = this.database.sqlite
        .query<
          {
            environment_id: string;
            agent_id: string;
            agent_incarnation: string;
            descriptor_digest: string;
            evidence: string;
          },
          [string]
        >("SELECT * FROM compute_reservation_drains WHERE claim_token=?")
        .get(claimToken);
      if (
        existing &&
        (existing.environment_id !== proof.environmentId ||
          existing.agent_id !== proof.agentId ||
          existing.agent_incarnation !== proof.agentIncarnation ||
          existing.descriptor_digest !== proof.descriptorDigest ||
          existing.evidence !== proof.evidence)
      )
        return false;
      const recordedAt = new Date().toISOString();
      if (!existing)
        this.database.sqlite
          .query(`INSERT INTO compute_reservation_drains
        (claim_token,environment_id,agent_id,agent_incarnation,descriptor_digest,evidence,recorded_at)
        VALUES (?,?,?,?,?,?,?)`)
          .run(
            claimToken,
            proof.environmentId,
            proof.agentId,
            proof.agentIncarnation,
            proof.descriptorDigest,
            proof.evidence,
            recordedAt,
          );
      this.database.sqlite
        .query(
          "UPDATE compute_environment_reservations SET state='RELEASED',updated_at=? WHERE claim_token=? AND state<>'RELEASED'",
        )
        .run(recordedAt, claimToken);
      return true;
    });
  }
  /** Release normal local execution only while no operator owns this exact attempt. */
  releaseLocalReservationUnlessChecking(claimToken: string): boolean {
    return (
      this.database.sqlite
        .query(`UPDATE compute_environment_reservations SET state='RELEASED',updated_at=?
          WHERE claim_token=? AND environment_id='local' AND state<>'RELEASED'
            AND NOT EXISTS (SELECT 1 FROM environment_requeue_items i
              WHERE i.claim_token=compute_environment_reservations.claim_token AND i.state='checking')`)
        .run(new Date().toISOString(), claimToken).changes === 1
    );
  }
  /** 'drained' is accepted only from coordinator-verified agent/native drain
   * evidence; a timeout, disconnect or expired central lease is never proof. */
  releaseReservation(claimToken: string, proof: "not_dispatched" | "drained"): boolean {
    if (proof !== "not_dispatched" && proof !== "drained")
      throw new ComputeEnvironmentValidationError("Drain proof required");
    return (
      this.database.sqlite
        .query(
          `UPDATE compute_environment_reservations SET state='RELEASED',updated_at=? WHERE claim_token=? AND state<>'RELEASED'
          AND (?='drained' OR (state='RESERVED' AND descriptor_digest IS NULL AND NOT EXISTS (
            SELECT 1 FROM environment_requeue_items i WHERE i.claim_token=compute_environment_reservations.claim_token AND i.state='checking'
          )))`,
        )
        .run(new Date().toISOString(), claimToken, proof).changes === 1
    );
  }
}
