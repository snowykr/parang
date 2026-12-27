import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalizeJson, canonicalJsonSha256, type JsonValue } from "../src/contracts/canonical.js";
import {
  createEnvironmentControls,
  EnvironmentBusyControlError,
  executeEnvironmentOperation,
} from "../src/control/environments.js";
import { createControlService } from "../src/control/service.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import type { DashboardControl } from "../src/http/dashboard.js";
import { projectComputeEnvironment } from "../src/http/dashboard-environments.js";
import { DIRECT_HOST_PREPARATIONS } from "../src/runtime/review-agent-protocol.js";
import {
  ComputeEnvironmentBusyError,
  type ComputeEnvironmentObservation,
  ComputeEnvironmentRevisionConflictError,
  ComputeEnvironmentStore,
  ComputeEnvironmentValidationError,
  type PinnedHostKey,
} from "../src/storage/compute-environments.js";
import { createControlReviewReader } from "../src/storage/control-reviews.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { COMPUTE_ENVIRONMENT_SCHEMA_VERSION, migrations, SCHEMA_VERSION } from "../src/storage/schema.js";
import { markLocalReady } from "./fixtures/compute-environment.js";
import { createDashboardApp } from "./fixtures/dashboard-app.js";

function withStore(use: (store: ComputeEnvironmentStore, database: ParangDatabase) => void): void {
  const database = new ParangDatabase(":memory:");
  try {
    use(new ComputeEnvironmentStore(database), database);
  } finally {
    database.close();
  }
}
function observation(
  revision: number,
  patch: Partial<ComputeEnvironmentObservation> = {},
): ComputeEnvironmentObservation {
  return {
    configurationRevision: revision,
    agentIncarnation: "worker-1",
    status: "ready",
    ready: true,
    compatible: true,
    reconciled: true,
    heartbeatAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...patch,
  };
}
function hostKey(): PinnedHostKey {
  const raw = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  const algorithm = Buffer.from("ssh-ed25519");
  const length = (n: number) => {
    const result = Buffer.alloc(4);
    result.writeUInt32BE(n);
    return result;
  };
  const encoded = Buffer.concat([length(algorithm.length), algorithm, length(raw.length), raw]);
  return {
    publicKey: `ssh-ed25519 ${encoded.toString("base64")}`,
    fingerprint: `SHA256:${createHash("sha256").update(encoded).digest("base64").replace(/=+$/, "")}`,
  };
}
function readyRemote(store: ComputeEnvironmentStore, lanes = 1, host = "worker") {
  let remote = store.add({ label: "Linux", laneLimit: lanes, connection: { host } });
  const key = hostKey();
  expect(store.recordHostKeyCandidate(remote.id, remote.revision, key)).toBeTrue();
  remote = store.approveHostKey(remote.id, remote.revision, key.fingerprint);
  expect(store.recordObservation(remote.id, observation(remote.revision))).toBeTrue();
  return store.get(remote.id)!;
}
function liveClaim(database: ParangDatabase, number: number) {
  const at = new Date().toISOString();
  const id = `job-${number}`;
  const token = `claim-${number}`;
  new Repositories(database).upsertRepository({
    id: "repo",
    provider: "github",
    externalId: "acme/widget",
    owner: "acme",
    name: "widget",
    defaultBranch: "main",
  });
  database.sqlite
    .query(`INSERT INTO review_jobs(id,repository_id,pull_request_number,head_sha,base_sha,review_config_id,state,requested_at,started_at,claim_token,heartbeat_at,lease_expires_at)
    VALUES (?,'repo',?,?,?,?,'RUNNING',?,?,?,?,?)`)
    .run(
      id,
      number,
      "a".repeat(40),
      "b".repeat(40),
      "c".repeat(64),
      at,
      at,
      token,
      at,
      new Date(Date.now() + 60_000).toISOString(),
    );
  database.sqlite
    .query("INSERT INTO review_runs(id,job_id,attempt,state,started_at) VALUES (?,?,1,'RUNNING',?)")
    .run(token, id, at);
  return { jobId: id, claimToken: token };
}
async function withLegacy(saved: number | undefined, use: (path: string) => void, bootstrap?: number | null) {
  const directory = await mkdtemp(join(tmpdir(), "parang-compute-migration-"));
  const path = join(directory, "state.sqlite");
  try {
    const sqlite = new Database(path, { create: true, strict: true });
    try {
      sqlite.exec(
        "BEGIN IMMEDIATE; CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL)",
      );
      for (const migration of migrations.filter((row) => row.version < COMPUTE_ENVIRONMENT_SCHEMA_VERSION)) {
        if (migration.version === 72) sqlite.exec("PRAGMA legacy_alter_table=ON");
        sqlite.exec(migration.sql);
        if (migration.version === 72) sqlite.exec("PRAGMA legacy_alter_table=OFF");
        sqlite.query("INSERT INTO schema_migrations VALUES (?,?)").run(migration.version, "2026-01-01T00:00:00.000Z");
      }
      if (saved !== undefined)
        sqlite.query("INSERT INTO dashboard_settings VALUES (1,?,?)").run(saved, new Date().toISOString());
      if (bootstrap !== undefined) {
        sqlite.exec("CREATE TABLE compute_update_bootstrap(saved_concurrency INTEGER)");
        sqlite.query("INSERT INTO compute_update_bootstrap VALUES (?)").run(bootstrap);
      }
      sqlite.exec("COMMIT");
    } finally {
      sqlite.close();
    }
    use(path);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("SSH peer contact is independent of observations and fenced to the configured target", () => {
  withStore((store) => {
    let remote = readyRemote(store);
    const original = '["worker","user",22]';
    const first = "2026-01-01T00:00:01.000Z";
    const second = "2026-01-01T00:00:02.000Z";
    expect(remote.lastContact).toBeNull();
    expect(store.bindPeerTarget(remote.id, remote.revision, original)).toBeTrue();
    expect(store.recordPeerContact(remote.id, remote.revision, original, first)).toBeTrue();
    expect(
      store.recordObservation(remote.id, observation(remote.revision, { status: "offline", ready: false })),
    ).toBeTrue();
    expect(store.get(remote.id)!.lastContact).toBe(first);
    expect(store.recordPeerContact(remote.id, remote.revision, original, second)).toBeTrue();
    expect(store.recordPeerContact(remote.id, remote.revision, original, first)).toBeFalse();
    remote = store.update(remote.id, remote.revision, { label: "Renamed" });
    expect(projectComputeEnvironment(remote).lastContact).toBe(second);
    expect(store.recordObservation(remote.id, observation(remote.revision))).toBeTrue();
    expect(store.get(remote.id)!.onlineLanes).toBeGreaterThan(0);
    remote = store.update(remote.id, remote.revision, { connection: { host: "different" } });
    expect(projectComputeEnvironment(remote).lastContact).toBeNull();
    expect(remote.availableLanes).toBe(0);
    expect(store.recordPeerContact(remote.id, remote.revision, original, second)).toBeFalse();
    expect(store.get(remote.id)!.lastContact).toBeNull();
  });
});

test("contact neither extends readiness nor survives approval of a different host key", () => {
  withStore((store, database) => {
    let remote = readyRemote(store);
    const expiry = () =>
      database.sqlite
        .query("SELECT expires_at FROM compute_environment_observations WHERE environment_id=?")
        .get(remote.id);
    const before = expiry();
    const at = new Date(Date.now() + 30_000).toISOString();
    expect(store.bindPeerTarget(remote.id, remote.revision, "target")).toBeTrue();
    expect(store.recordPeerContact(remote.id, remote.revision, "target", at)).toBeTrue();
    expect(expiry()).toEqual(before);
    const key = hostKey();
    expect(store.recordHostKeyCandidate(remote.id, remote.revision, key)).toBeTrue();
    expect(store.get(remote.id)!.lastContact).toBe(at);
    remote = store.approveHostKey(remote.id, remote.revision, key.fingerprint);
    expect(remote.lastContact).toBeNull();
  });
});

test("Local reports its executor heartbeat as last contact", () => {
  withStore((store) => {
    const local = store.get("local")!;
    const heartbeatAt = new Date().toISOString();
    expect(store.recordObservation("local", observation(local.revision, { heartbeatAt }))).toBeTrue();
    expect(projectComputeEnvironment(store.get("local")!).lastContact).toBe(heartbeatAt);
  });
});

test("contact cache writes do not wait for another SQLite writer", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-contact-lock-"));
  const path = join(directory, "state.sqlite");
  const database = new ParangDatabase(path);
  const locker = new Database(path);
  try {
    const store = new ComputeEnvironmentStore(database);
    const remote = readyRemote(store);
    expect(store.bindPeerTarget(remote.id, remote.revision, "target-a")).toBeTrue();
    locker.exec("BEGIN IMMEDIATE");
    const start = performance.now();
    expect(store.recordPeerContact(remote.id, remote.revision, "target-a", "2026-01-01T00:00:01.000Z")).toBeFalse();
    expect(store.bindPeerTarget(remote.id, remote.revision, "target-b")).toBeFalse();
    expect(performance.now() - start).toBeLessThan(1000);
    locker.exec("ROLLBACK");
    expect(store.recordPeerContact(remote.id, remote.revision, "target-a", "2026-01-01T00:00:01.000Z")).toBeTrue();
  } finally {
    locker.close();
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an observation atomically invalidates contact when a best-effort alias bind fails", () => {
  withStore((store) => {
    const remote = readyRemote(store);
    expect(store.bindPeerTarget(remote.id, remote.revision, "target-a")).toBeTrue();
    expect(store.recordPeerContact(remote.id, remote.revision, "target-a", "2026-01-01T00:00:01.000Z")).toBeTrue();
    expect(
      store.recordObservation(
        remote.id,
        observation(remote.revision, {
          status: "offline",
          ready: false,
          peerTarget: "target-b",
        }),
      ),
    ).toBeTrue();
    expect(store.get(remote.id)!.lastContact).toBeNull();
    expect(store.get(remote.id)!.onlineLanes).toBe(0);
    expect(store.recordPeerContact(remote.id, remote.revision, "target-a", "2026-01-01T00:00:02.000Z")).toBeFalse();
  });
});

test("resolved alias changes invalidate contact while same-target retries preserve it", () => {
  withStore((store) => {
    const remote = readyRemote(store);
    expect(store.bindPeerTarget(remote.id, remote.revision, "target-a")).toBeTrue();
    expect(store.recordPeerContact(remote.id, remote.revision, "target-a", "2026-01-01T00:00:01.000Z")).toBeTrue();
    expect(store.bindPeerTarget(remote.id, remote.revision, "target-a")).toBeTrue();
    expect(store.get(remote.id)!.lastContact).toBe("2026-01-01T00:00:01.000Z");
    expect(store.bindPeerTarget(remote.id, remote.revision, "target-b")).toBeTrue();
    expect(store.get(remote.id)!.lastContact).toBeNull();
    expect(store.recordPeerContact(remote.id, remote.revision, "target-a", "2026-01-01T00:00:02.000Z")).toBeFalse();
  });
});

test("a maintained admission block survives scheduling edits without inventing contact", () => {
  withStore((store) => {
    let remote = store.add({ label: "Linux", laneLimit: 1, connection: { host: "worker" } });
    const start = Date.now();
    const contact = new Date(start).toISOString();
    expect(
      store.recordObservation(
        remote.id,
        observation(remote.revision, {
          status: "blocked",
          ready: false,
          compatible: false,
          reconciled: false,
          diagnostic: "Prerequisite missing",
          heartbeatAt: contact,
          expiresAt: new Date(start + 1000).toISOString(),
        }),
      ),
    ).toBeTrue();
    const configuration = { connection: remote.connection, pinnedHostKey: remote.pinnedHostKey };
    expect(
      store.renewAdmissionBlock(
        remote.id,
        remote.revision,
        configuration,
        "Prerequisite missing",
        new Date(start + 1000).toISOString(),
        contact,
      ),
    ).toBeTrue();
    remote = store.update(remote.id, remote.revision, { priority: 5 });
    expect(remote).toMatchObject({ status: "blocked", diagnostic: "Prerequisite missing", onlineLanes: 0 });
    expect(store.list().find((row) => row.id === remote.id)?.status).toBe("blocked");
    expect(
      store.renewAdmissionBlock(
        remote.id,
        remote.revision,
        configuration,
        "Prerequisite missing",
        new Date(start + 3000).toISOString(),
        contact,
      ),
    ).toBeTrue();
    expect(store.get(remote.id, new Date(start + 2500).toISOString())).toMatchObject({
      status: "blocked",
      diagnostic: "Prerequisite missing",
      lastContact: null,
      availableLanes: 0,
    });
    expect(store.get(remote.id, new Date(start + 3001).toISOString())?.status).toBe("offline");
    remote = store.update(remote.id, remote.revision, { connection: { host: "replacement" } });
    expect(remote).toMatchObject({ status: "reconciling", onlineLanes: 0, availableLanes: 0 });
    expect(
      store.renewAdmissionBlock(
        remote.id,
        remote.revision,
        configuration,
        "Prerequisite missing",
        new Date(start + 5000).toISOString(),
        contact,
      ),
    ).toBeFalse();
  });
});

test("publishing an owned block atomically retains the marker through an immediate scheduling edit", () => {
  withStore((store, database) => {
    let remote = store.add({ label: "Remote", connection: { host: "worker" } });
    const configuration = { connection: remote.connection, pinnedHostKey: remote.pinnedHostKey };
    const report = observation(remote.revision, {
      status: "blocked",
      ready: false,
      reconciled: false,
      diagnostic: "Prerequisite missing",
    });
    expect(store.recordAdmissionBlock(remote.id, configuration, report)).toBeTrue();
    expect(
      database.sqlite
        .query("SELECT coordinator_block FROM compute_environment_observations WHERE environment_id=?")
        .get(remote.id),
    ).toEqual({ coordinator_block: 1 });
    remote = store.update(remote.id, remote.revision, { priority: 5 });
    expect(remote).toMatchObject({ status: "blocked", diagnostic: "Prerequisite missing", availableLanes: 0 });
  });
});

test("shutdown withdrawal is fenced by target identity after a scheduling edit", () => {
  withStore((store) => {
    let remote = store.add({ label: "Remote", connection: { host: "worker" } });
    const configuration = { connection: remote.connection, pinnedHostKey: remote.pinnedHostKey };
    const report = observation(remote.revision, {
      status: "blocked",
      ready: false,
      reconciled: false,
      diagnostic: "Prerequisite missing",
    });
    expect(store.recordAdmissionBlock(remote.id, configuration, report)).toBeTrue();
    remote = store.update(remote.id, remote.revision, { priority: 3 });
    expect(store.invalidateAdmissionBlock(remote.id, configuration)).toBeTrue();
    expect(store.get(remote.id)).toMatchObject({ status: "offline", availableLanes: 0 });
    remote = store.update(remote.id, remote.revision, { connection: { host: "replacement" } });
    expect(store.invalidateAdmissionBlock(remote.id, configuration)).toBeFalse();
  });
});

test("scheduling edits do not carry arbitrary blocked or ready observations", () => {
  withStore((store) => {
    let remote = store.add({ label: "Remote", connection: { host: "worker" } });
    for (const status of ["blocked", "ready"] as const) {
      expect(
        store.recordObservation(remote.id, observation(remote.revision, { status, ready: status === "ready" })),
      ).toBeTrue();
      remote = store.update(remote.id, remote.revision, { priority: remote.priority + 1 });
      expect(remote.status).toBe("offline");
    }
  });
});

test("a superseded successful probe cannot write readiness", () => {
  withStore((store) => {
    const remote = readyRemote(store);
    const configuration = { connection: remote.connection, pinnedHostKey: remote.pinnedHostKey };
    expect(
      store.recordAdmissionBlock(
        remote.id,
        configuration,
        observation(remote.revision, {
          status: "blocked",
          ready: false,
          reconciled: false,
          diagnostic: "Prerequisite missing",
        }),
      ),
    ).toBeTrue();
    const old = store.requestProbe(remote.id, remote.revision, "retry");
    const current = store.requestProbe(remote.id, remote.revision, "retry");
    expect(store.completeProbe(remote.id, old, observation(remote.revision))).toBeFalse();
    expect(store.get(remote.id)).toMatchObject({
      status: "blocked",
      diagnostic: "Prerequisite missing",
      availableLanes: 0,
    });
    expect(store.pendingProbes().map((request) => request.generation)).toEqual([current]);
  });
});

test("a generation-fenced hard block can be the first observation", () => {
  withStore((store) => {
    const remote = store.add({ label: "Remote", connection: { host: "worker" } });
    const generation = store.requestProbe(remote.id, remote.revision, "test");
    const observedAt = Date.now();
    expect(
      store.completeAdmissionBlockProbe(
        remote.id,
        remote.revision,
        generation,
        { connection: remote.connection, pinnedHostKey: remote.pinnedHostKey },
        "Prerequisite missing",
        new Date(observedAt + 30000).toISOString(),
        new Date(observedAt).toISOString(),
      ),
    ).toBeTrue();
    expect(store.pendingProbes()).toHaveLength(0);
    expect(store.get(remote.id)).toMatchObject({
      status: "blocked",
      diagnostic: "Prerequisite missing",
      onlineLanes: 0,
    });
  });
});

test("matching failed probe completes without overwriting newer authenticated contact", () => {
  withStore((store) => {
    const remote = readyRemote(store);
    const start = Date.now();
    const contact = new Date(start + 2000).toISOString();
    const configuration = { connection: remote.connection, pinnedHostKey: remote.pinnedHostKey };
    expect(
      store.recordObservation(
        remote.id,
        observation(remote.revision, {
          status: "blocked",
          ready: false,
          agentId: "agent",
          agentIncarnation: "boot",
          heartbeatAt: contact,
          expiresAt: new Date(start + 5000).toISOString(),
        }),
      ),
    ).toBeTrue();
    expect(store.bindPeerTarget(remote.id, remote.revision, "target-a")).toBeTrue();
    expect(store.recordPeerContact(remote.id, remote.revision, "target-a", contact)).toBeTrue();
    const generation = store.requestProbe(remote.id, remote.revision, "retry");
    expect(
      store.completeAdmissionBlockProbe(
        remote.id,
        remote.revision,
        generation + 1,
        configuration,
        "Prerequisite missing",
        new Date(start + 8000).toISOString(),
        new Date(start).toISOString(),
      ),
    ).toBeFalse();
    expect(store.pendingProbes()).toHaveLength(1);
    expect(
      store.completeAdmissionBlockProbe(
        remote.id,
        remote.revision,
        generation,
        configuration,
        "Prerequisite missing",
        new Date(start + 8000).toISOString(),
        new Date(start).toISOString(),
      ),
    ).toBeTrue();
    expect(store.pendingProbes()).toHaveLength(0);
    expect(store.get(remote.id, new Date(start + 3000).toISOString())).toMatchObject({
      probe: { generation, kind: "retry", state: "failed" },
      status: "blocked",
      lastContact: contact,
      diagnostic: "Prerequisite missing",
      onlineLanes: 0,
    });
  });
});

test("reasserting an owned block preserves a newer authenticated identity and contact", () => {
  withStore((store) => {
    const remote = readyRemote(store);
    const start = Date.now();
    const contact = new Date(start + 2000).toISOString();
    expect(
      store.recordObservation(
        remote.id,
        observation(remote.revision, {
          agentId: "authenticated",
          agentIncarnation: "boot-2",
          status: "reconciling",
          ready: false,
          heartbeatAt: contact,
          expiresAt: new Date(start + 3000).toISOString(),
        }),
      ),
    ).toBeTrue();
    expect(store.bindPeerTarget(remote.id, remote.revision, "target-a")).toBeTrue();
    expect(store.recordPeerContact(remote.id, remote.revision, "target-a", contact)).toBeTrue();
    expect(
      store.renewAdmissionBlock(
        remote.id,
        remote.revision,
        { connection: remote.connection, pinnedHostKey: remote.pinnedHostKey },
        "Prerequisite missing",
        new Date(start + 10_000).toISOString(),
        new Date(start).toISOString(),
      ),
    ).toBeTrue();
    expect(store.get(remote.id, new Date(start + 5000).toISOString())).toMatchObject({
      status: "blocked",
      diagnostic: "Prerequisite missing",
      lastContact: contact,
      availableLanes: 0,
    });
  });
});

test("fresh local singleton is configured at three but HTTP/database availability is not executor readiness", () => {
  withStore((store, database) => {
    expect(store.list()).toMatchObject([
      { id: "local", kind: "local", laneLimit: 3, revision: 1, onlineLanes: 0, availableLanes: 0, status: "offline" },
    ]);
    expect(store.admissionHold().held).toBeFalse();
    expect(new Repositories(database).computeEnvironments.get("local")?.id).toBe("local");
    expect(() => store.remove("local", 1)).toThrow(ComputeEnvironmentValidationError);
    expect(() => database.sqlite.exec("DELETE FROM compute_environments WHERE id='local'")).toThrow();
    expect(() => database.sqlite.exec("UPDATE compute_environments SET id='other' WHERE id='local'")).toThrow();
    expect(database.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(database.sqlite.query("SELECT max(version) AS version FROM schema_migrations").get()).toEqual({
      version: SCHEMA_VERSION,
    });
  });
});

for (const saved of [undefined, 0, 1, 19]) {
  test(`upgrade from actual v105 settings ${String(saved)} never infers a new local limit`, async () => {
    await withLegacy(saved, (path) => {
      const database = new ParangDatabase(path);
      try {
        const store = new ComputeEnvironmentStore(database);
        expect(store.get("local")).toMatchObject({ laneLimit: 0, availableLanes: 0 });
        expect(store.admissionHold().reasons).toContain("local_confirmation");
        expect(store.admissionHold().reasons.includes("operator_pause")).toBe(saved === 0);
        expect(store.recordObservation("local", observation(1))).toBeTrue();
        expect(store.get("local")?.availableLanes).toBe(0);
        store.confirmLocal(1, { laneLimit: 4 });
        expect(store.admissionHold().held).toBe(saved === 0);
      } finally {
        database.close();
      }
    });
  });
}

for (const original of [null, 0, 7]) {
  test(`cutover bootstrap temporary zero preserves original pause ${String(original)} and update hold`, async () => {
    await withLegacy(
      0,
      (path) => {
        const database = new ParangDatabase(path);
        try {
          const store = new ComputeEnvironmentStore(database);
          expect(store.admissionHold().reasons).toContain("update");
          expect(store.admissionHold().reasons.includes("operator_pause")).toBe(original === 0);
          store.confirmLocal(1, { laneLimit: 3, resumeAdmission: true });
          expect(store.admissionHold().reasons).toEqual(["update"]);
          expect(
            database.sqlite.query("SELECT name FROM sqlite_master WHERE name='compute_update_bootstrap'").get(),
          ).toBeNull();
        } finally {
          database.close();
        }
      },
      original,
    );
  });
}

test("reopening and constructing stores are idempotent and preserve desired capacity and holds", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-compute-reopen-"));
  const path = join(directory, "state.sqlite");
  try {
    let database = new ParangDatabase(path);
    let store = new ComputeEnvironmentStore(database);
    store.update("local", 1, { laneLimit: 11, priority: -20 });
    store.setAdmissionHold("operator_pause", true);
    database.close();
    database = new ParangDatabase(path);
    try {
      store = new ComputeEnvironmentStore(database);
      expect(store.list()).toHaveLength(1);
      expect(store.get("local")).toMatchObject({ laneLimit: 11, priority: -20, revision: 2 });
      expect(store.admissionHold().reasons).toEqual(["operator_pause"]);
      expect(database.sqlite.query("SELECT count(*) AS count FROM schema_migrations").get()).toEqual({
        count: SCHEMA_VERSION,
      });
    } finally {
      database.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an existing migration-history table alone is not proof of fresh installation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-compute-ambiguous-"));
  const path = join(directory, "state.sqlite");
  try {
    const sqlite = new Database(path);
    sqlite.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL)");
    sqlite.close();
    const database = new ParangDatabase(path);
    try {
      expect(new ComputeEnvironmentStore(database).admissionHold().reasons).toEqual(["local_confirmation"]);
    } finally {
      database.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("revision checks reject concurrent desired writes and hold releases without losing edits", () => {
  withStore((store) => {
    const original = store.get("local")!;
    store.setAdmissionHold("update", true);
    const edited = store.update("local", original.revision, { laneLimit: 9, priority: 100 });
    expect(() => store.update("local", original.revision, { laneLimit: 1 })).toThrow(
      ComputeEnvironmentRevisionConflictError,
    );
    store.setAdmissionHold("operator_pause", true);
    const hold = store.admissionHold().holds.find((row) => row.reason === "operator_pause")!;
    store.setAdmissionHold("operator_pause", false, hold.revision);
    expect(() => store.setAdmissionHold("operator_pause", true, hold.revision)).toThrow(
      ComputeEnvironmentRevisionConflictError,
    );
    store.confirmLocal(edited.revision, { laneLimit: 9 });
    expect(store.admissionHold().reasons).toEqual(["update"]);
    store.setAdmissionHold("update", false);
    expect(store.get("local")).toMatchObject({ laneLimit: 9, priority: 100 });
  });
});

test("local confirmation preserves pause unless the operator explicitly resumes, and never releases update", () => {
  withStore((store) => {
    store.setAdmissionHold("operator_pause", true);
    store.setAdmissionHold("update", true);
    store.setAdmissionHold("local_confirmation", true);
    let local = store.confirmLocal(1, { laneLimit: 0 });
    expect(store.admissionHold().reasons).toEqual(["operator_pause", "update"]);
    local = store.confirmLocal(local.revision, { laneLimit: 3, resumeAdmission: true });
    expect(store.admissionHold().reasons).toEqual(["update"]);
    expect(local.laneLimit).toBe(3);
  });
});

test("bounds and runtime types are enforced at desired-write and SQLite boundaries", () => {
  withStore((store, database) => {
    for (const laneLimit of [-1, 33, 0.5, NaN, Infinity, "3"])
      expect(() => store.update("local", 1, { laneLimit: laneLimit as number })).toThrow(
        ComputeEnvironmentValidationError,
      );
    for (const priority of [-101, 101, 0.1, NaN, "0"])
      expect(() => store.update("local", 1, { priority: priority as number })).toThrow(
        ComputeEnvironmentValidationError,
      );
    expect(() => store.confirmLocal(1, {} as { laneLimit: number })).toThrow(ComputeEnvironmentValidationError);
    expect(() => database.sqlite.exec("UPDATE compute_environments SET lane_limit=2.5 WHERE id='local'")).toThrow();
    expect(() => database.sqlite.exec("UPDATE compute_environments SET priority=101 WHERE id='local'")).toThrow();
    let local = store.update("local", 1, { laneLimit: 32, priority: -100 });
    local = store.update("local", local.revision, { laneLimit: 0, priority: 100 });
    expect(local).toMatchObject({ laneLimit: 0, priority: 100 });
  });
});

test("SSH desired configuration rejects injection and unsafe roots while preserving valid spaces and Unicode", () => {
  withStore((store) => {
    for (const host of ["-oProxyCommand=x", "host name", "host\nname", "host;id", "$(id)"])
      expect(() => store.add({ label: "Remote", connection: { host } })).toThrow(ComputeEnvironmentValidationError);
    for (const user of ["-root", "a b", "a\u0000b", "a;id"])
      expect(() => store.add({ label: "Remote", connection: { host: "worker", user } })).toThrow(
        ComputeEnvironmentValidationError,
      );
    for (const workspaceRoot of ["/", "/safe/../unsafe", "relative", "/tmp/a\n"])
      expect(() => store.add({ label: "Remote", connection: { host: "worker", workspaceRoot } })).toThrow(
        ComputeEnvironmentValidationError,
      );
    expect(() => store.add({ label: "Remote", connection: { host: "worker", port: 0 } })).toThrow(
      ComputeEnvironmentValidationError,
    );
    const remote = store.add({
      label: "원격",
      connection: {
        host: "worker-alias",
        executionMode: "wsl",
        wslDistribution: "Ubuntu 개발",
        workspaceRoot: "/home/개발/review work",
        entrypoint: "/opt/리뷰 tool/parang",
      },
    });
    expect(remote.connection?.workspaceRoot).toBe("/home/개발/review work");
    expect(remote.onlineLanes).toBe(0);
    expect(remote.pinnedHostKey).toBeNull();
  });
});

test("explicit SSH entrypoints require transport-valid absolute Linux paths before any registry write", () => {
  withStore((store, database) => {
    const discovered = store.add({ label: "Discover", connection: { host: "worker" } });
    expect(discovered.connection).toEqual({ host: "worker" });
    const absolute = store.add({
      label: "Explicit",
      connection: { host: "worker", entrypoint: "/opt/리뷰 tool/parang" },
    });
    expect(absolute.connection?.entrypoint).toBe("/opt/리뷰 tool/parang");
    const before = database.sqlite.query("SELECT * FROM compute_environments ORDER BY id").all();
    const changes = database.sqlite.query("SELECT total_changes() AS changes").get();
    for (const entrypoint of [
      "parang",
      "./parang",
      "../parang",
      "/",
      "/opt/../parang",
      "/opt/./parang",
      "/proc/self/exe",
      "/sys/parang",
      "/dev/parang",
      "",
      "/opt/parang\n",
    ]) {
      expect(() => store.add({ label: "Invalid", connection: { host: "worker", entrypoint } })).toThrow(
        ComputeEnvironmentValidationError,
      );
      expect(() =>
        store.update(absolute.id, absolute.revision, {
          label: "Must not change",
          connection: { host: "worker", entrypoint },
        }),
      ).toThrow(ComputeEnvironmentValidationError);
      expect(database.sqlite.query("SELECT * FROM compute_environments ORDER BY id").all()).toEqual(before);
      expect(database.sqlite.query("SELECT total_changes() AS changes").get()).toEqual(changes);
    }
  });
});

test("host approval requires the exact persisted unauthenticated candidate for the current revision", () => {
  withStore((store) => {
    let remote = store.add({ label: "Remote", connection: { host: "worker" } });
    const key = hostKey();
    expect(() => store.approveHostKey(remote.id, remote.revision, key)).toThrow(ComputeEnvironmentValidationError);
    expect(store.recordHostKeyCandidate(remote.id, remote.revision, key)).toBeTrue();
    expect(() => store.approveHostKey(remote.id, remote.revision, "SHA256:wrong")).toThrow(
      ComputeEnvironmentValidationError,
    );
    remote = store.approveHostKey(remote.id, remote.revision, key.fingerprint);
    expect(remote.pinnedHostKey).toEqual(key);
    expect(remote.hostKeyCandidate).toBeNull();
    remote = store.update(remote.id, remote.revision, { connection: { host: "different" } });
    expect(remote.pinnedHostKey).toBeNull();
    expect(remote.hostKeyCandidate).toBeNull();
    expect(store.recordHostKeyCandidate(remote.id, remote.revision - 1, key)).toBeFalse();
    expect(() =>
      store.recordHostKeyCandidate(remote.id, remote.revision, { ...key, fingerprint: "SHA256:wrong" }),
    ).toThrow(ComputeEnvironmentValidationError);
  });
});

test("readiness requires fresh revision-fenced reconciled compatible evidence, independently of saved lanes", () => {
  withStore((store) => {
    expect(store.recordObservation("local", observation(1))).toBeTrue();
    expect(store.get("local")?.onlineLanes).toBe(3);
    expect(store.get("local", new Date(Date.now() + 120_000).toISOString())).toMatchObject({
      onlineLanes: 0,
      availableLanes: 0,
      laneLimit: 3,
    });
    const updated = store.update("local", 1, { laneLimit: 5 });
    // The unchanged executor's still-fresh evidence carries; the old revision stays refused.
    expect(store.get("local")?.onlineLanes).toBe(5);
    expect(store.recordObservation("local", observation(1))).toBeFalse();
    for (const gate of ["ready", "compatible", "reconciled"] as const) {
      expect(store.recordObservation("local", observation(updated.revision, { [gate]: false }))).toBeTrue();
      expect(store.get("local")?.onlineLanes).toBe(0);
    }
    expect(store.recordObservation("local", observation(updated.revision))).toBeTrue();
    store.setAdmissionHold("update", true);
    expect(store.get("local")).toMatchObject({ onlineLanes: 5, availableLanes: 0, laneLimit: 5 });
  });
});

test("status reads do not enqueue probes or mutate registry, heartbeat, or admission state", () => {
  withStore((store, database) => {
    const before = database.sqlite.query("SELECT total_changes() AS changes").get();
    store.list();
    store.get("local");
    store.listEligible();
    store.admissionHold();
    store.pendingProbes();
    expect(database.sqlite.query("SELECT total_changes() AS changes").get()).toEqual(before);
    expect(store.pendingProbes()).toEqual([]);
  });
});

test("probe requests are durable generations and stale probe completions cannot overwrite newer requests", () => {
  withStore((store) => {
    const first = store.requestProbe("local", 1, "test");
    const second = store.requestProbe("local", 1, "retry");
    expect(second).toBe(first + 1);
    expect(store.pendingProbes()).toMatchObject([{ environmentId: "local", generation: second, kind: "retry" }]);
    expect(store.completeProbe("local", first, observation(1))).toBeFalse();
    expect(store.get("local")?.onlineLanes).toBe(0);
    expect(store.completeProbe("local", second, observation(1))).toBeTrue();
    expect(store.pendingProbes()).toEqual([]);
    const third = store.requestProbe("local", 1, "test");
    store.update("local", 1, { laneLimit: 4 });
    expect(store.pendingProbes()).toEqual([]);
    expect(store.completeProbe("local", third, observation(1, { status: "blocked", ready: false }))).toBeFalse();
    // Only the carried, unexpired evidence of the completed probe remains.
    expect(store.get("local")).toMatchObject({ status: "ready", onlineLanes: 4 });
  });
});

test("probe outcomes belong to the current SSH revision and generation, independent of later observations", () => {
  withStore((store, database) => {
    const remote = readyRemote(store);
    expect(store.get(remote.id)?.probe).toBeUndefined();
    const first = store.requestProbe(remote.id, remote.revision, "test");
    expect(store.get(remote.id)?.probe).toMatchObject({ generation: first, kind: "test", state: "pending" });
    expect(store.completeProbe(remote.id, first, observation(remote.revision))).toBeTrue();
    expect(store.get(remote.id)?.probe).toMatchObject({ generation: first, state: "succeeded" });
    const second = store.requestProbe(remote.id, remote.revision, "retry");
    expect(store.get(remote.id)?.probe).toMatchObject({ generation: second, kind: "retry", state: "pending" });
    expect(store.completeProbe(remote.id, first, observation(remote.revision))).toBeFalse();
    expect(
      store.completeProbe(remote.id, second, observation(remote.revision, { status: "blocked", ready: false })),
    ).toBeTrue();
    expect(store.get(remote.id)?.probe).toMatchObject({ generation: second, state: "failed" });
    store.recordObservation(remote.id, observation(remote.revision));
    expect(store.get(remote.id)?.probe).toMatchObject({ generation: second, state: "failed" });
    database.sqlite
      .query("UPDATE compute_environment_probe_requests SET outcome=NULL WHERE environment_id=?")
      .run(remote.id);
    expect(store.get(remote.id)?.probe).toBeUndefined();
    const third = store.requestProbe(remote.id, remote.revision, "test");
    store.update(remote.id, remote.revision, { label: "Changed" });
    expect(store.get(remote.id)?.probe).toBeUndefined();
    expect(store.completeProbe(remote.id, third, observation(remote.revision))).toBeFalse();
    store.requestProbe("local", 1, "test");
    expect(store.get("local")?.probe).toBeUndefined();
  });
});

test.each(["ready", "compatible", "reconciled"] as const)("a probe whose worker is not %s is a failure", (flag) => {
  withStore((store) => {
    const remote = readyRemote(store);
    const generation = store.requestProbe(remote.id, remote.revision, "test");
    expect(store.completeProbe(remote.id, generation, observation(remote.revision, { [flag]: false }))).toBeTrue();
    expect(store.get(remote.id)!.probe).toMatchObject({ generation, state: "failed" });
  });
});

test("probe completion requires a current request-relative observation, including same-millisecond completion", () => {
  withStore((store, database) => {
    const remote = readyRemote(store);
    database.sqlite
      .query("UPDATE compute_environment_observations SET heartbeat_at=? WHERE environment_id=?")
      .run(new Date(Date.now() - 120_000).toISOString(), remote.id);
    const old = observation(remote.revision, {
      heartbeatAt: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const generation = store.requestProbe(remote.id, remote.revision, "test");
    const request = store.pendingProbes().find((item) => item.environmentId === remote.id)!;
    expect(store.completeProbe(remote.id, generation, old)).toBeFalse();
    expect(
      store.completeProbe(
        remote.id,
        generation,
        observation(remote.revision, {
          heartbeatAt: new Date(Date.now() + 60_000).toISOString(),
          expiresAt: new Date(Date.now() + 120_000).toISOString(),
        }),
      ),
    ).toBeFalse();
    expect(
      store.completeProbe(
        remote.id,
        generation,
        observation(remote.revision, {
          heartbeatAt: request.requestedAt,
          expiresAt: request.requestedAt,
        }),
      ),
    ).toBeFalse();
    expect(store.get(remote.id)?.probe).toMatchObject({ generation, state: "pending" });
    expect(
      store.completeProbe(
        remote.id,
        generation,
        observation(remote.revision, {
          heartbeatAt: request.requestedAt,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
      ),
    ).toBeTrue();
    expect(store.get(remote.id)?.probe).toMatchObject({ generation, state: "succeeded" });
  });
});

test("physical drain proof atomically releases only its exact original reservation and survives incarnation changes", () => {
  withStore((store, database) => {
    const remote = readyRemote(store);
    store.recordObservation(remote.id, observation(remote.revision, { agentId: "original-agent" }));
    const claim = liveClaim(database, 1);
    expect(store.reserve({ ...claim, environmentId: remote.id, configurationRevision: remote.revision })).toBe(true);
    expect(
      store.transitionReservation(claim.claimToken, "RESERVED", "DISPATCHING", { descriptorDigest: "a".repeat(64) }),
    ).toBe(true);
    expect(store.transitionReservation(claim.claimToken, "DISPATCHING", "UNRESOLVED")).toBe(true);
    store.recordObservation(
      remote.id,
      observation(remote.revision, { agentId: "original-agent", agentIncarnation: "worker-2" }),
    );
    const proof = {
      environmentId: remote.id,
      agentId: "original-agent",
      agentIncarnation: "worker-1",
      descriptorDigest: "a".repeat(64),
      evidence: "supervisor_drained" as const,
    };
    for (const changed of [
      { environmentId: "local" },
      { agentId: "replacement" },
      { agentIncarnation: "worker-2" },
      { descriptorDigest: "b".repeat(64) },
    ]) {
      expect(store.recordReservationDrain(claim.claimToken, { ...proof, ...changed })).toBe(false);
      expect(store.listReservations()[0]?.state).toBe("UNRESOLVED");
    }
    expect(store.recordReservationDrain("absent", proof)).toBe(false);
    database.sqlite.exec(`CREATE TRIGGER prevent_test_release BEFORE UPDATE OF state ON compute_environment_reservations
      WHEN NEW.state='RELEASED' BEGIN SELECT RAISE(ABORT,'blocked test release'); END;`);
    expect(() => store.recordReservationDrain(claim.claimToken, proof)).toThrow("blocked test release");
    expect(database.sqlite.query("SELECT * FROM compute_reservation_drains").all()).toEqual([]);
    expect(store.listReservations()[0]?.state).toBe("UNRESOLVED");
    database.sqlite.exec("DROP TRIGGER prevent_test_release");
    expect(store.recordReservationDrain(claim.claimToken, proof)).toBe(true);
    expect(store.listReservations()[0]).toMatchObject({
      state: "RELEASED",
      agentId: "original-agent",
      agentIncarnation: "worker-1",
    });
    expect(
      database.sqlite
        .query(
          "SELECT environment_id,agent_id,agent_incarnation,descriptor_digest,evidence FROM compute_reservation_drains WHERE claim_token=?",
        )
        .get(claim.claimToken),
    ).toEqual({
      environment_id: remote.id,
      agent_id: "original-agent",
      agent_incarnation: "worker-1",
      descriptor_digest: "a".repeat(64),
      evidence: "supervisor_drained",
    });
    expect(store.recordReservationDrain(claim.claimToken, proof)).toBe(true);
    expect(database.sqlite.query("SELECT count(*) AS n FROM compute_reservation_drains").get()).toEqual({ n: 1 });
  });
});

test("reservation atomically checks claims, limits, holds, and unresolved occupancy without double-counting RUNNING", () => {
  withStore((store, database) => {
    store.update("local", 1, { laneLimit: 1 });
    store.recordObservation("local", observation(2));
    const first = liveClaim(database, 1);
    expect(store.reserve({ ...first, environmentId: "local", configurationRevision: 2 })).toBeTrue();
    expect(store.get("local")).toMatchObject({ reserved: 1, running: 0, availableLanes: 0 });
    expect(store.reserve({ ...first, environmentId: "local", configurationRevision: 2 })).toBeFalse();
    expect(() => store.transitionReservation(first.claimToken, "RESERVED", "DISPATCHING")).toThrow(
      ComputeEnvironmentValidationError,
    );
    expect(
      store.transitionReservation(first.claimToken, "RESERVED", "DISPATCHING", { descriptorDigest: "a".repeat(64) }),
    ).toBeTrue();
    expect(store.transitionReservation(first.claimToken, "DISPATCHING", "UNRESOLVED")).toBeTrue();
    expect(store.releaseReservation(first.claimToken, "not_dispatched")).toBeFalse();
    expect(store.get("local")).toMatchObject({ unresolved: 1, availableLanes: 0 });
    const second = liveClaim(database, 2);
    expect(store.reserve({ ...second, environmentId: "local", configurationRevision: 2 })).toBeFalse();
    expect(store.releaseReservation(first.claimToken, "drained")).toBeTrue();
    store.setAdmissionHold("operator_pause", true);
    expect(store.reserve({ ...second, environmentId: "local", configurationRevision: 2 })).toBeFalse();
    store.setAdmissionHold("operator_pause", false);
    expect(store.reserve({ ...second, environmentId: "local", configurationRevision: 2 })).toBeTrue();
    expect(database.sqlite.query("SELECT environment_id FROM review_runs WHERE id=?").get(second.claimToken)).toEqual({
      environment_id: "local",
    });
  });
});

test("a host is assigned only as many unstarted reviews as its shared preparation pool can hold", () => {
  withStore((store, database) => {
    store.update("local", 1, { laneLimit: 0, enabled: false });
    const remote = readyRemote(store, 20);
    const rejected = new Error("roll back rejected claim");
    const reserve = (number: number): boolean => {
      try {
        return database.transaction(() => {
          const claim = liveClaim(database, number);
          if (!store.reserve({ ...claim, environmentId: remote.id, configurationRevision: remote.revision })) {
            // A real failed claim transaction does not leave a legacy unreserved live claim behind.
            throw rejected;
          }
          return true;
        });
      } catch (error) {
        if (error !== rejected) throw error;
        return false;
      }
    };
    const prs = Array.from({ length: 20 }, (_, index) => index + 1);
    const preparing = prs.filter(reserve);
    expect(preparing).toEqual([1, 2, 3, 4]);
    expect(store.get(remote.id)).toMatchObject({ reserved: DIRECT_HOST_PREPARATIONS, availableLanes: 16 });
    expect(store.remotePreparations().repositoryIds).toEqual(["repo"]);
    expect(store.remotePreparations().hasRoom(remote.id, "repo")).toBeFalse();
    expect(store.remotePreparations().hasRoom(remote.id, "other")).toBeFalse();
    expect(store.remotePreparations().hasRoom("local", "repo")).toBeTrue();

    expect(
      store.transitionReservation("claim-1", "RESERVED", "DISPATCHING", { descriptorDigest: "a".repeat(64) }),
    ).toBeTrue();
    // Dispatch alone frees nothing: the host is still preparing that source.
    expect(prs.slice(4).filter(reserve)).toEqual([]);
    expect(store.transitionReservation("claim-1", "DISPATCHING", "RUNNING")).toBeTrue();
    const started = new Set(["claim-1"]);
    while (started.size < 20) {
      for (const { claimToken, state } of store.listReservations(remote.id)) {
        if (state !== "RESERVED") continue;
        expect(
          store.transitionReservation(claimToken, "RESERVED", "DISPATCHING", { descriptorDigest: "a".repeat(64) }),
        ).toBeTrue();
        expect(store.transitionReservation(claimToken, "DISPATCHING", "RUNNING")).toBeTrue();
        started.add(claimToken);
      }
      prs.filter((number) => !started.has(`claim-${number}`)).filter(reserve);
      expect(store.listReservations(remote.id).filter((row) => row.startedAt === null).length).toBeLessThanOrEqual(
        DIRECT_HOST_PREPARATIONS,
      );
    }
    expect(store.get(remote.id)).toMatchObject({ running: 20, reserved: 0, availableLanes: 0 });
    expect(store.remotePreparations().repositoryIds).toEqual([]);
  });
});

test("pre-upgrade unreserved live claims block admission on every environment", () => {
  withStore((store, database) => {
    const remote = readyRemote(store, 2);
    liveClaim(database, 1);
    const second = liveClaim(database, 2);
    expect(store.get(remote.id)?.availableLanes).toBe(0);
    expect(store.reserve({ ...second, environmentId: remote.id, configurationRevision: remote.revision })).toBeFalse();
  });
});

test("durably marked publication-only claims do not consume analysis capacity or bypass legacy fencing", () => {
  withStore((store, database) => {
    store.recordObservation("local", observation(1));
    const publication = liveClaim(database, 1);
    database.sqlite.query("UPDATE review_runs SET phase='publication_recovery' WHERE id=?").run(publication.claimToken);
    expect(store.get("local")?.availableLanes).toBe(3);
    const analysis = liveClaim(database, 2);
    expect(store.reserve({ ...analysis, environmentId: "local", configurationRevision: 1 })).toBeTrue();
    expect(store.get("local")?.availableLanes).toBe(2);
    database.sqlite.query("UPDATE review_runs SET phase='controller' WHERE id=?").run(publication.claimToken);
    expect(store.get("local")?.availableLanes).toBe(0);
  });
});

test("failed outer claim transaction rolls back reservation and slot occupancy", () => {
  withStore((store, database) => {
    store.recordObservation("local", observation(1));
    expect(() =>
      database.transaction(() => {
        const claim = liveClaim(database, 1);
        expect(store.reserve({ ...claim, environmentId: "local", configurationRevision: 1 })).toBeTrue();
        throw new Error("admission failed after reservation");
      }),
    ).toThrow("admission failed after reservation");
    expect(store.listReservations()).toEqual([]);
    expect(store.get("local")?.availableLanes).toBe(3);
    expect(database.sqlite.query("SELECT id FROM review_jobs").all()).toEqual([]);
  });
});

test("endpoint edits retain old recovery connection and drain before new revision activation; removal is guarded", () => {
  withStore((store, database) => {
    let remote = readyRemote(store, 2);
    const claim = liveClaim(database, 1);
    expect(store.reserve({ ...claim, environmentId: remote.id, configurationRevision: remote.revision })).toBeTrue();
    expect(() => store.remove(remote.id, remote.revision)).toThrow(ComputeEnvironmentBusyError);
    remote = store.update(remote.id, remote.revision, { connection: { host: "replacement" }, laneLimit: 1 });
    const key = hostKey();
    store.recordHostKeyCandidate(remote.id, remote.revision, key);
    remote = store.approveHostKey(remote.id, remote.revision, key.fingerprint);
    store.recordObservation(remote.id, observation(remote.revision));
    expect(store.get(remote.id)).toMatchObject({ onlineLanes: 0, status: "reconciling" });
    expect(store.listReservations(remote.id)[0]?.configuration.connection?.host).toBe("worker");
    expect(store.releaseReservation(claim.claimToken, "not_dispatched")).toBeTrue();
    expect(store.get(remote.id)?.onlineLanes).toBe(1);
    store.remove(remote.id, remote.revision);
    expect(store.get(remote.id)).toBeNull();
    expect(store.listReservations(remote.id)).toHaveLength(1);
    expect(database.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

test("released reservations do not authorize removing or replacing an environment with retained custody", () => {
  withStore((store, database) => {
    let remote = readyRemote(store);
    const claim = liveClaim(database, 1);
    store.recordObservation(remote.id, observation(remote.revision, { effectiveExecutionMode: "native" }));
    expect(store.reserve({ ...claim, environmentId: remote.id, configurationRevision: remote.revision })).toBeTrue();
    expect(store.releaseReservation(claim.claimToken, "not_dispatched")).toBeTrue();
    const at = new Date().toISOString();
    database.sqlite
      .query(`INSERT INTO remote_worktree_custody(custody_id,environment_id,configuration_revision,configuration_json,workspace_root,checkout_name,attempt_id,claim_token,descriptor_digest,marker_digest,state,created_at,updated_at)
      VALUES ('custody',?,?,?,'/work','checkout','attempt',?,?,?,'HELD',?,?)`)
      .run(
        remote.id,
        remote.revision,
        JSON.stringify(store.listReservations(remote.id)[0]!.configuration),
        claim.claimToken,
        "d".repeat(64),
        "a".repeat(64),
        at,
        at,
      );
    expect(() => store.remove(remote.id, remote.revision)).toThrow(ComputeEnvironmentBusyError);
    expect(() => store.update(remote.id, remote.revision, { connection: { host: "replacement" } })).toThrow(
      ComputeEnvironmentBusyError,
    );
    expect(store.get(remote.id)?.connection?.host).toBe("worker");
    expect(store.get(remote.id)?.revision).toBe(remote.revision);
    remote = store.update(remote.id, remote.revision, { laneLimit: 4 });
    expect(remote.laneLimit).toBe(4);
    store.recordObservation(remote.id, observation(remote.revision, { effectiveExecutionMode: "native" }));
    expect(store.get(remote.id)).toMatchObject({ onlineLanes: 4, availableLanes: 4, status: "ready" });
    store.recordObservation(
      remote.id,
      observation(remote.revision, { effectiveExecutionMode: "wsl", effectiveWslDistribution: "Ubuntu" }),
    );
    expect(store.get(remote.id)).toMatchObject({ onlineLanes: 0, availableLanes: 0, status: "reconciling" });
    database.sqlite.exec("UPDATE remote_worktree_custody SET state='RECLAIMED' WHERE custody_id='custody'");
    store.remove(remote.id, remote.revision);
    expect(store.get(remote.id)).toBeNull();
  });
});

function holdWorktree(
  database: ParangDatabase,
  environment: { readonly id: string; readonly revision: number },
  configuration: unknown,
  custodyId = "custody",
  claimToken = "claim-custody",
): void {
  const at = new Date().toISOString();
  database.sqlite
    .query(`INSERT INTO remote_worktree_custody(custody_id,environment_id,configuration_revision,configuration_json,workspace_root,checkout_name,attempt_id,claim_token,descriptor_digest,marker_digest,state,created_at,updated_at)
    VALUES (?,?,?,?,'/private/work','private-checkout',?,?,?,?,'HELD',?,?)`)
    .run(
      custodyId,
      environment.id,
      environment.revision,
      JSON.stringify(configuration),
      `attempt-${custodyId}`,
      claimToken,
      "d".repeat(64),
      "a".repeat(64),
      at,
      at,
    );
}
const used = (row: { running: number; reserved: number; unresolved: number }) =>
  row.running + row.reserved + row.unresolved;

test("held worktrees are reported separately from used slots and both independently block SSH removal", () => {
  withStore((store, database) => {
    const remote = readyRemote(store, 2);
    expect(store.get(remote.id)).toMatchObject({ hasHeldWorktrees: false, running: 0, reserved: 0, unresolved: 0 });
    expect(store.get("local")?.hasHeldWorktrees).toBe(false);

    // Reservation only: Used counts the slot, no worktree is held.
    const claim = liveClaim(database, 1);
    expect(store.reserve({ ...claim, environmentId: remote.id, configurationRevision: remote.revision })).toBeTrue();
    expect(store.get(remote.id)).toMatchObject({ hasHeldWorktrees: false, reserved: 1 });
    expect(() => store.remove(remote.id, remote.revision)).toThrow(ComputeEnvironmentBusyError);

    // Overlap: the same claim also holds a worktree. The slot is not double-counted.
    holdWorktree(database, remote, store.listReservations(remote.id)[0]!.configuration, "custody", claim.claimToken);
    expect(used(store.get(remote.id)!)).toBe(1);
    expect(store.get(remote.id)?.hasHeldWorktrees).toBe(true);

    // Occupied -> idle, but the worktree is still held.
    expect(store.releaseReservation(claim.claimToken, "not_dispatched")).toBeTrue();
    const idle = store.get(remote.id)!;
    expect(used(idle)).toBe(0);
    expect(idle).toMatchObject({ hasHeldWorktrees: true, status: "ready", onlineLanes: 2, availableLanes: 2 });
    expect(() => store.remove(remote.id, remote.revision)).toThrow(ComputeEnvironmentBusyError);
    expect(store.get(remote.id)?.revision).toBe(remote.revision);

    database.sqlite.exec("UPDATE remote_worktree_custody SET state='RELEASE_REQUESTED' WHERE custody_id='custody'");
    expect(store.get(remote.id)?.hasHeldWorktrees).toBe(true);
    expect(() => store.remove(remote.id, remote.revision)).toThrow(ComputeEnvironmentBusyError);

    database.sqlite.exec("UPDATE remote_worktree_custody SET state='RECLAIMED' WHERE custody_id='custody'");
    expect(store.get(remote.id)).toMatchObject({ hasHeldWorktrees: false, running: 0, reserved: 0, unresolved: 0 });
    store.remove(remote.id, remote.revision);
    expect(store.get(remote.id)).toBeNull();
  });
});

test("a held worktree with the current configuration blocks removal without consuming Used capacity", () => {
  withStore((store, database) => {
    const remote = readyRemote(store, 3);
    holdWorktree(database, remote, { connection: remote.connection, pinnedHostKey: remote.pinnedHostKey });
    const held = store.get(remote.id)!;
    expect(held).toMatchObject({ hasHeldWorktrees: true, status: "ready", onlineLanes: 3, availableLanes: 3 });
    expect(used(held)).toBe(0);
    expect(projectComputeEnvironment(held).hasHeldWorktrees).toBe(true);
    expect(() => store.remove(remote.id, remote.revision)).toThrow(ComputeEnvironmentBusyError);
    // Settings edits that keep the endpoint are still allowed and keep the hold visible.
    const edited = store.update(remote.id, remote.revision, { label: "Renamed" });
    expect(edited.hasHeldWorktrees).toBe(true);
    expect(() => store.remove(edited.id, edited.revision)).toThrow(ComputeEnvironmentBusyError);
    holdWorktree(database, edited, { connection: edited.connection, pinnedHostKey: edited.pinnedHostKey }, "second");
    database.sqlite.exec("UPDATE remote_worktree_custody SET state='RECLAIMED' WHERE custody_id='custody'");
    expect(store.get(remote.id)?.hasHeldWorktrees).toBe(true);
    database.sqlite.exec("UPDATE remote_worktree_custody SET state='RECLAIMED' WHERE custody_id='second'");
    expect(store.get(remote.id)?.hasHeldWorktrees).toBe(false);
    store.remove(edited.id, edited.revision);
    expect(store.get(remote.id)).toBeNull();
  });
});

test("an enabled idle SSH worker is removable without first disabling admission", () => {
  withStore((store) => {
    const remote = readyRemote(store, 2);
    expect(store.get(remote.id)).toMatchObject({ enabled: true, hasHeldWorktrees: false, onlineLanes: 2 });
    expect(used(store.get(remote.id)!)).toBe(0);
    store.remove(remote.id, remote.revision);
    expect(store.get(remote.id)).toBeNull();
  });
});

test("Local reports held worktrees verbatim but stays non-removable regardless of occupancy", () => {
  withStore((store, database) => {
    const local = store.get("local")!;
    expect(local.hasHeldWorktrees).toBe(false);
    expect(() => store.remove("local", local.revision)).toThrow(ComputeEnvironmentValidationError);
    holdWorktree(database, local, { connection: null, pinnedHostKey: null }, "local-custody");
    expect(store.get("local")?.hasHeldWorktrees).toBe(true);
    expect(projectComputeEnvironment(store.get("local")!).hasHeldWorktrees).toBe(true);
    expect(() => store.remove("local", local.revision)).toThrow(ComputeEnvironmentValidationError);
    database.sqlite.exec("UPDATE remote_worktree_custody SET state='RECLAIMED' WHERE custody_id='local-custody'");
    expect(store.get("local")?.hasHeldWorktrees).toBe(false);
    expect(() => store.remove("local", local.revision)).toThrow(ComputeEnvironmentValidationError);
    expect(store.get("local")?.id).toBe("local");
  });
});

test("list, show and mutation responses carry held worktrees without custody details; busy is not a stale conflict", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const store = new ComputeEnvironmentStore(database);
    const controls = createEnvironmentControls(store);
    const remote = readyRemote(store, 2);
    const claim = liveClaim(database, 1);
    expect(store.reserve({ ...claim, environmentId: remote.id, configurationRevision: remote.revision })).toBeTrue();
    const listed = (await executeEnvironmentOperation(controls, "env.list", {})) as {
      environments: Array<Record<string, unknown>>;
    };
    expect(listed.environments.find((row) => row.id === remote.id)).toMatchObject({
      hasHeldWorktrees: false,
      reserved: 1,
    });
    expect(listed.environments.find((row) => row.id === "local")).toMatchObject({ hasHeldWorktrees: false });
    const target = { id: remote.id, expectedRevision: remote.revision };
    await expect(executeEnvironmentOperation(controls, "env.remove", target)).rejects.toBeInstanceOf(
      EnvironmentBusyControlError,
    );
    const stale = await executeEnvironmentOperation(controls, "env.remove", {
      ...target,
      expectedRevision: remote.revision + 1,
    }).catch((error: unknown) => error);
    expect(stale).toMatchObject({ code: "CONFLICT" });
    expect(stale).not.toBeInstanceOf(EnvironmentBusyControlError);

    holdWorktree(database, remote, store.listReservations(remote.id)[0]!.configuration, "custody", claim.claimToken);
    expect(store.releaseReservation(claim.claimToken, "not_dispatched")).toBeTrue();
    const shown = await executeEnvironmentOperation(controls, "env.show", { id: remote.id });
    expect(shown).toMatchObject({ hasHeldWorktrees: true, running: 0, reserved: 0, unresolved: 0 });
    expect(JSON.stringify(shown)).not.toContain("/private/work");
    expect(JSON.stringify(shown)).not.toContain("private-checkout");
    expect(JSON.stringify(shown)).not.toContain(claim.claimToken);
    await expect(executeEnvironmentOperation(controls, "env.remove", target)).rejects.toBeInstanceOf(
      EnvironmentBusyControlError,
    );
    const updated = (await executeEnvironmentOperation(controls, "env.update", {
      ...target,
      patch: { label: "Held" },
    })) as { environment: Record<string, unknown> };
    expect(updated.environment).toMatchObject({ label: "Held", hasHeldWorktrees: true });
    expect(JSON.stringify(updated)).not.toContain("/private/work");

    database.sqlite.exec("UPDATE remote_worktree_custody SET state='RECLAIMED' WHERE custody_id='custody'");
    expect(await executeEnvironmentOperation(controls, "env.show", { id: remote.id })).toMatchObject({
      hasHeldWorktrees: false,
    });
    expect(
      await executeEnvironmentOperation(controls, "env.remove", {
        id: remote.id,
        expectedRevision: remote.revision + 1,
      }),
    ).toEqual({ status: "removed" });
  } finally {
    database.close();
  }
});

test("controller rejection receipt is immutable nonpublishing authority after the live claim ends", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-rejected-receipt-"));
  const path = join(root, "controller.sqlite");
  let database = new ParangDatabase(path);
  try {
    const repositories = new Repositories(database);
    const store = repositories.computeEnvironments;
    const remote = readyRemote(store);
    const claim = liveClaim(database, 1);
    expect(store.reserve({ ...claim, environmentId: remote.id, configurationRevision: remote.revision })).toBeTrue();
    expect(
      store.transitionReservation(claim.claimToken, "RESERVED", "DISPATCHING", {
        agentId: "original-agent",
        agentIncarnation: "worker-1",
        descriptorDigest: "d".repeat(64),
      }),
    ).toBeTrue();
    expect(store.transitionReservation(claim.claimToken, "DISPATCHING", "RUNNING")).toBeTrue();
    const receipt = {
      ...claim,
      environmentId: remote.id,
      agentId: "original-agent",
      agentIncarnation: "worker-1",
      descriptorDigest: "d".repeat(64),
      resultDigest: "e".repeat(64),
      outcome: {
        kind: "controller_rejected_analysis" as const,
        reason: "Controller rejected remote analysis against immutable evidence",
      },
    };
    const reservation = store.listReservations(remote.id)[0];
    const lease = database.sqlite.query("SELECT lease_expires_at FROM review_jobs WHERE id=?").get(claim.jobId);
    expect(repositories.recordNegativeComputeResult(receipt)).toBeTrue();
    expect(store.listReservations(remote.id)[0]).toEqual(reservation);
    expect(database.sqlite.query("SELECT lease_expires_at FROM review_jobs WHERE id=?").get(claim.jobId)).toEqual(
      lease,
    );
    expect(repositories.readAcceptedComputeResult(claim.claimToken)).toBeNull();
    expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toEqual([]);
    database.sqlite
      .query("UPDATE review_jobs SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?")
      .run(claim.jobId);
    database.close();
    database = new ParangDatabase(path);
    const restarted = new Repositories(database);
    expect(restarted.readNegativeComputeResult(claim.claimToken)).toMatchObject(receipt);
    expect(restarted.recordNegativeComputeResult(receipt)).toBeTrue();
    for (const conflict of [
      { agentId: "other-agent" },
      { agentIncarnation: "other-incarnation" },
      { descriptorDigest: "f".repeat(64) },
      { resultDigest: "f".repeat(64) },
      { outcome: { ...receipt.outcome, reason: "untrusted diagnostic" } },
    ])
      expect(restarted.recordNegativeComputeResult({ ...receipt, ...conflict })).toBeFalse();
    expect(restarted.acceptComputeResult({ ...receipt, sealIdentityDigest: "a".repeat(64) })).toBeFalse();
    expect(restarted.computeEnvironments.listReservations(remote.id)[0]?.state).toBe("RUNNING");
    expect(database.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});

for (const scenario of ["stale", "never_started", "agent", "incarnation", "descriptor", "accepted"] as const) {
  test(`controller rejection receipt fails closed: ${scenario}`, () => {
    withStore((store, database) => {
      const repositories = new Repositories(database);
      const remote = readyRemote(store);
      const claim = liveClaim(database, 1);
      expect(store.reserve({ ...claim, environmentId: remote.id, configurationRevision: remote.revision })).toBeTrue();
      expect(
        store.transitionReservation(claim.claimToken, "RESERVED", "DISPATCHING", {
          agentId: "original-agent",
          agentIncarnation: "worker-1",
          descriptorDigest: "d".repeat(64),
        }),
      ).toBeTrue();
      if (scenario !== "never_started")
        expect(store.transitionReservation(claim.claimToken, "DISPATCHING", "RUNNING")).toBeTrue();
      if (scenario === "stale")
        database.sqlite
          .query("UPDATE review_jobs SET lease_expires_at='2000-01-01T00:00:00.000Z' WHERE id=?")
          .run(claim.jobId);
      if (scenario === "accepted")
        database.sqlite
          .query("UPDATE compute_environment_reservations SET accepted_at=? WHERE claim_token=?")
          .run(new Date().toISOString(), claim.claimToken);
      expect(
        repositories.recordNegativeComputeResult({
          ...claim,
          environmentId: remote.id,
          agentId: scenario === "agent" ? "other-agent" : "original-agent",
          agentIncarnation: scenario === "incarnation" ? "other-incarnation" : "worker-1",
          descriptorDigest: (scenario === "descriptor" ? "f" : "d").repeat(64),
          resultDigest: "e".repeat(64),
          outcome: {
            kind: "controller_rejected_analysis",
            reason: "Controller rejected remote analysis against immutable evidence",
          },
        }),
      ).toBeFalse();
      expect(repositories.readNegativeComputeResult(claim.claimToken)).toBeNull();
    });
  });
}

test("effective execution mode is observed rather than inferred from Auto and expires with evidence", () => {
  withStore((store) => {
    const remote = readyRemote(store);
    expect(remote.effectiveExecutionMode).toBeNull();
    store.recordObservation(
      remote.id,
      observation(remote.revision, { effectiveExecutionMode: "wsl", effectiveWslDistribution: "Ubuntu 개발" }),
    );
    expect(store.get(remote.id)).toMatchObject({
      effectiveExecutionMode: "wsl",
      effectiveWslDistribution: "Ubuntu 개발",
    });
    expect(store.get(remote.id, new Date(Date.now() + 120_000).toISOString())).toMatchObject({
      effectiveExecutionMode: null,
      effectiveWslDistribution: null,
    });
    store.recordObservation(remote.id, observation(remote.revision, { agentIncarnation: "worker-2" }));
    expect(store.get(remote.id)).toMatchObject({ effectiveExecutionMode: null, effectiveWslDistribution: null });
    store.update(remote.id, remote.revision, { priority: 1 });
    expect(store.get(remote.id)?.effectiveExecutionMode).toBeNull();
  });
});

for (const kind of ["local", "ssh"] as const) {
  test(`${kind} scheduling edits reuse reconciled execution identity and account for all active revisions`, () => {
    withStore((store, database) => {
      let environment = kind === "local" ? store.update("local", 1, { laneLimit: 2 }) : readyRemote(store, 2);
      store.recordObservation(environment.id, observation(environment.revision, { effectiveExecutionMode: "native" }));
      for (const number of [1, 2]) {
        const claim = liveClaim(database, number);
        expect(
          store.reserve({ ...claim, environmentId: environment.id, configurationRevision: environment.revision }),
        ).toBeTrue();
        expect(
          store.transitionReservation(claim.claimToken, "RESERVED", "DISPATCHING", {
            descriptorDigest: String(number).repeat(64),
          }),
        ).toBeTrue();
        expect(store.transitionReservation(claim.claimToken, "DISPATCHING", "RUNNING")).toBeTrue();
      }
      expect(store.get(environment.id)).toMatchObject({ running: 2, availableLanes: 0 });
      environment = store.update(environment.id, environment.revision, { laneLimit: 3 });
      expect(environment.availableLanes).toBe(1); // Unchanged executor evidence carries; the limit applies at once.
      store.recordObservation(environment.id, observation(environment.revision, { effectiveExecutionMode: "native" }));
      expect(store.get(environment.id)).toMatchObject({
        running: 2,
        onlineLanes: 3,
        availableLanes: 1,
        status: "ready",
      });
      const firstTwo = store.listReservations(environment.id);
      environment = store.update(environment.id, environment.revision, { priority: 40 });
      store.recordObservation(environment.id, observation(environment.revision, { effectiveExecutionMode: "native" }));
      expect(store.get(environment.id)).toMatchObject({
        priority: 40,
        running: 2,
        onlineLanes: 3,
        availableLanes: 1,
        status: "ready",
      });
      expect(store.listEligible().map((row) => row.id)).toContain(environment.id);
      expect(store.listReservations(environment.id)).toEqual(firstTwo);
      const third = liveClaim(database, 3);
      expect(
        store.reserve({ ...third, environmentId: environment.id, configurationRevision: environment.revision }),
      ).toBeTrue();
      expect(store.get(environment.id)).toMatchObject({ running: 2, reserved: 1, availableLanes: 0 });
      environment = store.update(environment.id, environment.revision, { laneLimit: 1 });
      store.recordObservation(environment.id, observation(environment.revision, { effectiveExecutionMode: "native" }));
      expect(store.get(environment.id)).toMatchObject({
        laneLimit: 1,
        running: 2,
        reserved: 1,
        availableLanes: 0,
        status: "ready",
      });
      expect(store.listReservations(environment.id).map((row) => row.state)).toEqual([
        "RUNNING",
        "RUNNING",
        "RESERVED",
      ]);
      expect(database.sqlite.query("SELECT state FROM review_jobs ORDER BY id").all()).toEqual([
        { state: "RUNNING" },
        { state: "RUNNING" },
        { state: "RUNNING" },
      ]);
    });
  });
}

test("same SSH connection fields in a different JSON order preserve host pin and active execution identity", () => {
  withStore((store, database) => {
    let remote = store.add({ label: "Remote", connection: { host: "worker", user: "reviewer", port: 2222 } });
    const key = hostKey();
    store.recordHostKeyCandidate(remote.id, remote.revision, key);
    remote = store.approveHostKey(remote.id, remote.revision, key.fingerprint);
    store.recordObservation(remote.id, observation(remote.revision, { effectiveExecutionMode: "native" }));
    const claim = liveClaim(database, 1);
    expect(store.reserve({ ...claim, environmentId: remote.id, configurationRevision: remote.revision })).toBeTrue();
    remote = store.update(remote.id, remote.revision, {
      connection: { port: 2222, user: "reviewer", host: "worker" },
      priority: 10,
    });
    store.recordObservation(remote.id, observation(remote.revision, { effectiveExecutionMode: "native" }));
    expect(store.get(remote.id)).toMatchObject({
      pinnedHostKey: key,
      onlineLanes: 3,
      availableLanes: 2,
      status: "ready",
    });
  });
});

test("blocked same-target reservation with known runtime retains its reason while a changed target drains", () => {
  withStore((store, database) => {
    let remote = readyRemote(store, 2);
    store.recordObservation(remote.id, observation(remote.revision, { effectiveExecutionMode: "native" }));
    const claim = liveClaim(database, 1);
    expect(store.reserve({ ...claim, environmentId: remote.id, configurationRevision: remote.revision })).toBeTrue();
    store.recordObservation(
      remote.id,
      observation(remote.revision, {
        status: "blocked",
        ready: false,
        reconciled: false,
        diagnostic: "Prerequisite missing",
      }),
    );
    expect(store.get(remote.id)).toMatchObject({
      status: "blocked",
      diagnostic: "Prerequisite missing",
      availableLanes: 0,
    });
    remote = store.update(remote.id, remote.revision, { connection: { host: "replacement" } });
    expect(store.get(remote.id)).toMatchObject({
      status: "reconciling",
      diagnostic: "Draining executions from the previous configuration",
      availableLanes: 0,
    });
  });
});

for (const runtime of [
  { effectiveExecutionMode: "native" as const },
  { effectiveExecutionMode: "wsl" as const, effectiveWslDistribution: "Ubuntu-other" },
]) {
  test(`changed actual runtime ${JSON.stringify(runtime)} drains active old runtime before admission`, () => {
    withStore((store, database) => {
      let remote = readyRemote(store, 2);
      store.recordObservation(
        remote.id,
        observation(remote.revision, { effectiveExecutionMode: "wsl", effectiveWslDistribution: "Ubuntu-current" }),
      );
      const claim = liveClaim(database, 1);
      expect(store.reserve({ ...claim, environmentId: remote.id, configurationRevision: remote.revision })).toBeTrue();
      remote = store.update(remote.id, remote.revision, { laneLimit: 3 });
      store.recordObservation(remote.id, observation(remote.revision, runtime));
      expect(store.get(remote.id)).toMatchObject({ availableLanes: 0, onlineLanes: 0, status: "reconciling" });
      expect(store.releaseReservation(claim.claimToken, "not_dispatched")).toBeTrue();
      expect(store.get(remote.id)).toMatchObject({ availableLanes: 3, onlineLanes: 3, status: "ready" });
    });
  });
}

test("stable agent identity survives database reopen and later observation and configuration changes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-compute-agent-identity-"));
  const path = join(directory, "state.sqlite");
  let database = new ParangDatabase(path);
  try {
    let store = new ComputeEnvironmentStore(database);
    let remote = readyRemote(store);
    expect(store.recordObservation(remote.id, observation(remote.revision, { agentId: "agent-original" }))).toBeTrue();
    const claim = liveClaim(database, 1);
    expect(store.reserve({ ...claim, environmentId: remote.id, configurationRevision: remote.revision })).toBeTrue();
    expect(store.listReservations()[0]).toMatchObject({ agentId: "agent-original", agentIncarnation: "worker-1" });
    expect(store.listReservations()[0]!.configuration).not.toHaveProperty("agentId");
    expect(
      store.transitionReservation(claim.claimToken, "RESERVED", "DISPATCHING", {
        agentId: "agent-original",
        descriptorDigest: "a".repeat(64),
      }),
    ).toBeTrue();
    expect(store.transitionReservation(claim.claimToken, "DISPATCHING", "RUNNING")).toBeTrue();
    const acceptedAt = new Date().toISOString();
    database.sqlite
      .query(
        "UPDATE compute_environment_reservations SET state='RESULT_ACCEPTED',result_digest=?,seal_identity_digest=?,accepted_at=? WHERE claim_token=?",
      )
      .run("b".repeat(64), "c".repeat(64), acceptedAt, claim.claimToken);
    const receipt = new Repositories(database).readAcceptedComputeResult(claim.claimToken);
    expect(receipt).toMatchObject({
      agentId: "agent-original",
      agentIncarnation: "worker-1",
      descriptorDigest: "a".repeat(64),
      resultDigest: "b".repeat(64),
      sealIdentityDigest: "c".repeat(64),
      acceptedAt,
    });
    database.close();
    database = new ParangDatabase(path);
    store = new ComputeEnvironmentStore(database);
    expect(
      database.sqlite
        .query("SELECT agent_id FROM compute_environment_observations WHERE environment_id=?")
        .get(remote.id),
    ).toEqual({ agent_id: "agent-original" });
    expect(new Repositories(database).readAcceptedComputeResult(claim.claimToken)).toEqual(receipt);
    remote = store.update(remote.id, remote.revision, { label: "Renamed worker", priority: 10 });
    expect(
      store.recordObservation(
        remote.id,
        observation(remote.revision, { agentId: "agent-replacement", agentIncarnation: "worker-2" }),
      ),
    ).toBeTrue();
    expect(
      database.sqlite
        .query("SELECT agent_id FROM compute_environment_observations WHERE environment_id=?")
        .get(remote.id),
    ).toEqual({ agent_id: "agent-replacement" });
    expect(store.listReservations()[0]).toMatchObject({
      agentId: "agent-original",
      agentIncarnation: "worker-1",
      configurationRevision: remote.revision - 1,
    });
    expect(new Repositories(database).readAcceptedComputeResult(claim.claimToken)).toEqual(receipt);
    for (const replacement of [null, "agent-replacement"]) {
      expect(() =>
        database.sqlite
          .query("UPDATE compute_environment_reservations SET agent_id=? WHERE claim_token=?")
          .run(replacement, claim.claimToken),
      ).toThrow("reservation agent identity is immutable");
    }
    expect(store.releaseReservation(claim.claimToken, "drained")).toBeTrue();
    expect(new Repositories(database).readAcceptedComputeResult(claim.claimToken)).toEqual(receipt);
    const next = liveClaim(database, 2);
    expect(store.reserve({ ...next, environmentId: remote.id, configurationRevision: remote.revision })).toBeTrue();
    expect(store.listReservations().find((row) => row.claimToken === next.claimToken)).toMatchObject({
      agentId: "agent-replacement",
      agentIncarnation: "worker-2",
    });
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("authenticated dispatch can capture a missing stable identity but cannot replace a captured identity", () => {
  withStore((store, database) => {
    const remote = readyRemote(store);
    const claim = liveClaim(database, 1);
    expect(store.reserve({ ...claim, environmentId: remote.id, configurationRevision: remote.revision })).toBeTrue();
    expect(store.listReservations()[0]?.agentId).toBeNull();
    expect(
      store.transitionReservation(claim.claimToken, "RESERVED", "DISPATCHING", {
        agentId: "agent-original",
        descriptorDigest: "a".repeat(64),
      }),
    ).toBeTrue();
    expect(
      store.transitionReservation(claim.claimToken, "DISPATCHING", "RUNNING", { agentId: "agent-replacement" }),
    ).toBeFalse();
    expect(store.listReservations()[0]).toMatchObject({ state: "DISPATCHING", agentId: "agent-original" });
    expect(
      store.transitionReservation(claim.claimToken, "DISPATCHING", "RUNNING", { agentId: "agent-original" }),
    ).toBeTrue();
  });
});

for (const kind of ["local", "ssh"] as const) {
  test(`${kind} receipts without stable identity remain readable but never acquire later replay authority`, () => {
    withStore((store, database) => {
      store.recordObservation("local", observation(1));
      const environment = kind === "local" ? store.get("local")! : readyRemote(store);
      const claim = liveClaim(database, 1);
      expect(
        store.reserve({ ...claim, environmentId: environment.id, configurationRevision: environment.revision }),
      ).toBeTrue();
      expect(
        store.transitionReservation(claim.claimToken, "RESERVED", "DISPATCHING", { descriptorDigest: "a".repeat(64) }),
      ).toBeTrue();
      expect(store.transitionReservation(claim.claimToken, "DISPATCHING", "RUNNING")).toBeTrue();
      expect(
        store.transitionReservation(claim.claimToken, "RUNNING", "UNRESOLVED", { agentId: "late-agent" }),
      ).toBeFalse();
      database.sqlite
        .query(
          "UPDATE compute_environment_reservations SET state='RESULT_ACCEPTED',result_digest=?,seal_identity_digest=?,accepted_at=? WHERE claim_token=?",
        )
        .run("b".repeat(64), "c".repeat(64), new Date().toISOString(), claim.claimToken);
      store.recordObservation(
        environment.id,
        observation(environment.revision, { agentId: "late-agent", agentIncarnation: "worker-2" }),
      );
      expect(new Repositories(database).readAcceptedComputeResult(claim.claimToken)).toMatchObject({
        agentId: null,
        agentIncarnation: "worker-1",
      });
      expect(
        store.transitionReservation(claim.claimToken, "RESULT_ACCEPTED", "CANCELLING", { agentId: "late-agent" }),
      ).toBeFalse();
      expect(() =>
        database.sqlite
          .query("UPDATE compute_environment_reservations SET agent_id='late-agent' WHERE claim_token=?")
          .run(claim.claimToken),
      ).toThrow("reservation agent identity is immutable");
      expect(store.transitionReservation(claim.claimToken, "RESULT_ACCEPTED", "CANCELLING")).toBeTrue();
      expect(store.listReservations()[0]?.agentId).toBeNull();
    });
  });
}

test("stable agent identities reject empty, oversized, and control-character values", () => {
  withStore((store, database) => {
    const remote = readyRemote(store);
    const claim = liveClaim(database, 1);
    expect(store.reserve({ ...claim, environmentId: remote.id, configurationRevision: remote.revision })).toBeTrue();
    for (const agentId of ["", "a".repeat(256), "agent\nother"]) {
      expect(() => store.recordObservation(remote.id, observation(remote.revision, { agentId }))).toThrow(
        ComputeEnvironmentValidationError,
      );
      expect(() =>
        store.transitionReservation(claim.claimToken, "RESERVED", "DISPATCHING", {
          agentId,
          descriptorDigest: "a".repeat(64),
        }),
      ).toThrow(ComputeEnvironmentValidationError);
    }
    expect(store.listReservations()[0]).toMatchObject({ state: "RESERVED", agentId: null });
  });
});

test("dispatch digest and source lifecycle are fenced and decreasing limits never cancels active attempts", () => {
  withStore((store, database) => {
    store.recordObservation("local", observation(1));
    const claim = liveClaim(database, 1);
    expect(store.reserve({ ...claim, environmentId: "local", configurationRevision: 1 })).toBeTrue();
    expect(
      store.transitionReservation(claim.claimToken, "RESERVED", "DISPATCHING", { descriptorDigest: "a".repeat(64) }),
    ).toBeTrue();
    expect(
      store.transitionReservation(claim.claimToken, "DISPATCHING", "RUNNING", { descriptorDigest: "b".repeat(64) }),
    ).toBeFalse();
    expect(
      store.transitionReservation(claim.claimToken, "DISPATCHING", "RUNNING", { agentIncarnation: "other-worker" }),
    ).toBeFalse();
    expect(store.transitionReservation(claim.claimToken, "DISPATCHING", "RUNNING")).toBeTrue();
    expect(store.get("local")?.running).toBe(1);
    store.update("local", 1, { laneLimit: 0, enabled: false });
    expect(store.get("local")).toMatchObject({ running: 1, laneLimit: 0, availableLanes: 0 });
    expect(store.listReservations()[0]?.state).toBe("RUNNING");
    expect(store.releaseReservation(claim.claimToken, "not_dispatched")).toBeFalse();
    expect(store.transitionReservation(claim.claimToken, "RUNNING", "RESULT_ACCEPTED")).toBeTrue();
    expect(store.listReservations()[0]?.state).toBe("RESULT_ACCEPTED");
    expect(store.releaseReservation(claim.claimToken, "drained")).toBeTrue();
  });
});

const PREPARATION_WAIT = "Waiting for repository source preparation.";
interface PreparationQueue {
  readonly database: ParangDatabase;
  readonly store: ComputeEnvironmentStore;
  readonly repositories: Repositories;
  readonly remote: NonNullable<ReturnType<ComputeEnvironmentStore["get"]>>;
  readonly enqueue: (name: string, number: number) => { readonly id: string };
  readonly show: (jobId: string) => Promise<Record<string, unknown>>;
  readonly status: (
    name: string,
    number: number,
  ) => Promise<{ readonly disposition: string; readonly currentJob: Record<string, unknown> | null }>;
  readonly list: () => Promise<readonly Record<string, unknown>[]>;
}
function preparationQueueCore(database: ParangDatabase, lanes: number, existingRemoteId?: string) {
  const repositories = new Repositories(database);
  const store = repositories.computeEnvironments;
  let remote: NonNullable<ReturnType<ComputeEnvironmentStore["get"]>>;
  if (existingRemoteId === undefined) {
    store.update("local", store.get("local")!.revision, { laneLimit: 0, enabled: false });
    remote = readyRemote(store, lanes);
  } else {
    const existing = store.get(existingRemoteId);
    if (existing === null) throw new Error("Expected an existing preparation host");
    remote = existing;
  }
  const reviewConfigId = "c".repeat(64);
  const policyDigest = "d".repeat(64);
  const headSha = "a".repeat(40);
  const baseSha = "b".repeat(40);
  const registered = new Set<string>();
  const enqueue = (name: string, number: number) => {
    const repositoryId = `acme/${name}`;
    if (!registered.has(repositoryId)) {
      repositories.upsertRepository({
        id: repositoryId,
        provider: "github",
        externalId: repositoryId,
        owner: "acme",
        name,
        defaultBranch: "main",
        enabled: true,
        githubHost: "github.com",
        reviewConfigId,
        policyDigest,
        requirePassedCi: false,
      });
      registered.add(repositoryId);
    }
    // The Overview projects an automatic queued job only beside its active review request.
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId,
      pullRequestNumber: number,
      headSha,
      source: "poll",
    });
    const description = createDescriptionObservationV1({ title: "Preparation", body: `${name} #${number}` });
    const digests = {
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    };
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId,
      pullRequestNumber: number,
      headSha,
      baseSha,
      ...digests,
      projection: description.projection,
    });
    const job = repositories.recordCiAndEnqueue(repositoryId, number, headSha, "PASSED", undefined, {
      baseSha,
      reviewConfigId,
      policyDigest,
      ...digests,
    });
    if (!job) throw new Error("Expected a queued review");
    return job;
  };
  return { store, repositories, remote, enqueue };
}
/** Local is off and one SSH host with `lanes` lanes is ready; repositories do not require CI. */
async function withPreparationQueue(lanes: number, use: (queue: PreparationQueue) => Promise<void>): Promise<void> {
  const database = new ParangDatabase(":memory:");
  try {
    const { store, repositories, remote, enqueue } = preparationQueueCore(database, lanes);
    const forbidden = () => {
      throw new Error("Review reads must not invoke controls or mutations");
    };
    const service = createControlService(
      new Proxy({} as DashboardControl, { get: forbidden }),
      { list: () => [], add: forbidden, remove: forbidden, status: forbidden },
      createControlReviewReader(database),
    );
    await use({
      database,
      store,
      repositories,
      remote,
      enqueue,
      show: (jobId) => service.execute("review.show", { jobId }) as Promise<Record<string, unknown>>,
      status: (name, number) =>
        service.execute("review.status", { url: `https://github.com/acme/${name}/pull/${number}` }) as ReturnType<
          PreparationQueue["status"]
        >,
      list: () => service.execute("review.list", {}) as Promise<readonly Record<string, unknown>[]>,
    });
  } finally {
    database.close();
  }
}
function startPreparation(store: ComputeEnvironmentStore, claimToken: string): void {
  expect(
    store.transitionReservation(claimToken, "RESERVED", "DISPATCHING", { descriptorDigest: "a".repeat(64) }),
  ).toBeTrue();
  expect(store.transitionReservation(claimToken, "DISPATCHING", "RUNNING")).toBeTrue();
}

test("#376 concurrent SSH attempts on one host each show only their own Preparing or In progress evidence", async () => {
  const app = await createDashboardApp();
  await withPreparationQueue(20, async ({ database, store, repositories, remote, enqueue }) => {
    const started = enqueue("widget", 1);
    const preparing = enqueue("gadget", 2);
    const claims = [repositories.claimNextReviewJob(), repositories.claimNextReviewJob()];
    const tokenOf = (jobId: string): string => {
      const claim = claims.find((candidate) => candidate?.id === jobId);
      if (!claim?.claimToken || claim.environmentId !== remote.id)
        throw new Error(`Expected an SSH claim for ${jobId}`);
      return claim.claimToken;
    };
    const startedToken = tokenOf(started.id);
    const preparingToken = tokenOf(preparing.id);
    const waiting = enqueue("widget", 3);
    const cardOf = (jobId: string) => repositories.dashboardStatus().cards.find((card) => card.jobId === jobId);
    const phase = (jobId: string) => (cardOf(jobId) as { readonly phase?: unknown } | undefined)?.phase;
    const badge = (jobId: string) => {
      const dashboard = repositories.dashboardStatus();
      app.client.drawCards(dashboard);
      const card = dashboard.cards.find((item) => item.jobId === jobId);
      const rendered = app.document.querySelector(`#board a.pr-link[href="${card!.pullRequestUrl}"]`)?.closest(".card");
      const node = rendered?.querySelector(".card-state .badge");
      return {
        text: node?.textContent,
        tones: (node?.getAttribute("class") ?? "").split(/\s+/).filter((name) => name.startsWith("tone-")),
        environment: rendered?.querySelector(".card-state .card-environment")?.textContent,
      };
    };

    for (const jobId of [started.id, preparing.id]) {
      expect(cardOf(jobId)).toMatchObject({ kind: "RUNNING", lane: "In progress", environmentLabel: "Linux" });
      expect(phase(jobId)).toBe("Preparing");
    }
    expect(cardOf(waiting.id)).toMatchObject({ kind: "QUEUED", lane: "Queued" });
    expect(cardOf(waiting.id)).not.toHaveProperty("phase");

    const agent = { agentId: "agent-1", agentIncarnation: "worker-1" };
    expect(
      store.transitionReservation(startedToken, "RESERVED", "DISPATCHING", {
        ...agent,
        descriptorDigest: "d".repeat(64),
      }),
    ).toBeTrue();
    expect(
      store.transitionReservation(preparingToken, "RESERVED", "DISPATCHING", {
        ...agent,
        descriptorDigest: "e".repeat(64),
      }),
    ).toBeTrue();
    expect([phase(started.id), phase(preparing.id)]).toEqual(["Preparing", "Preparing"]);
    // Only the authenticated start of this exact attempt admits execution.
    expect(store.transitionReservation(startedToken, "DISPATCHING", "RUNNING")).toBeTrue();
    expect([phase(started.id), phase(preparing.id)]).toEqual(["In progress", "Preparing"]);
    expect(badge(started.id)).toEqual({ text: "In progress", tones: ["tone-info"], environment: "Linux" });
    expect(badge(preparing.id)).toEqual({ text: "Preparing", tones: ["tone-warn"], environment: "Linux" });

    // Drain proofs release slots; neither invents a start nor erases a proven one.
    expect(
      store.recordReservationDrain(preparingToken, {
        environmentId: remote.id,
        ...agent,
        descriptorDigest: "e".repeat(64),
        evidence: "not_started",
      }),
    ).toBeTrue();
    expect(phase(preparing.id)).toBe("Preparing");
    expect(
      store.recordReservationDrain(startedToken, {
        environmentId: remote.id,
        ...agent,
        descriptorDigest: "d".repeat(64),
        evidence: "authenticated_drain",
      }),
    ).toBeTrue();
    expect(store.listReservations(remote.id).map((reservation) => reservation.state)).toEqual(["RELEASED", "RELEASED"]);
    expect(phase(started.id)).toBe("In progress");
    expect(cardOf(started.id)).toMatchObject({ kind: "RUNNING", cancellation: { kind: "execution", attempt: 1 } });

    // Start evidence of a run that no longer matches the job's evidence epoch is not current.
    database.sqlite.query("UPDATE review_runs SET evidence_epoch = 'different' WHERE id = ?").run(startedToken);
    expect(phase(started.id)).toBeUndefined();
  });
});

/** One Local review attempt and its rendered dashboard card, shared by #376 phase tests. */
function localPhaseFixture(app: Awaited<ReturnType<typeof createDashboardApp>>) {
  const repositoryId = "acme/widget";
  const headSha = "a".repeat(40);
  const baseSha = "b".repeat(40);
  const reviewConfigId = "c".repeat(64);
  const policyDigest = "d".repeat(64);
  const enqueue = (repositories: Repositories, number: number) => {
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId,
      pullRequestNumber: number,
      headSha,
      source: "poll",
    });
    const description = createDescriptionObservationV1({ title: "Migration", body: `widget #${number}` });
    const digests = {
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    };
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId,
      pullRequestNumber: number,
      headSha,
      baseSha,
      ...digests,
      projection: description.projection,
    });
    const job = repositories.recordCiAndEnqueue(repositoryId, number, headSha, "PASSED", undefined, {
      baseSha,
      reviewConfigId,
      policyDigest,
      ...digests,
    });
    if (!job) throw new Error("Expected a queued review");
    return job;
  };
  // The same durable evidence a Local attempt has throughout checkout and GJC analysis:
  // dispatch fence (started_at), result producer and open command custody.
  const runLocal = (repositories: Repositories, jobId: string): string => {
    const claimed = repositories.claimNextReviewJob();
    if (claimed?.id !== jobId || !claimed.claimToken || claimed.environmentId !== "local")
      throw new Error(`Expected a Local claim for ${jobId}`);
    expect(repositories.reserveLocalExecution(jobId, claimed.claimToken, "e".repeat(64))).toBeTrue();
    expect(repositories.openLocalResultHandoff(jobId, claimed.claimToken)).toBeTrue();
    repositories.beginLocalCommandCustody(jobId, claimed.claimToken);
    return claimed.claimToken;
  };
  const view = (repositories: Repositories, jobId: string) => {
    const dashboard = repositories.dashboardStatus();
    app.client.drawCards(dashboard);
    const card = dashboard.cards.find((item) => item.jobId === jobId);
    const rendered = card
      ? app.document.querySelector(`#board a.pr-link[href="${card.pullRequestUrl}"]`)?.closest(".card")
      : undefined;
    const node = rendered?.querySelector(".card-state .badge");
    return {
      kind: card?.kind,
      lane: card?.lane,
      phase: (card as { readonly phase?: unknown } | undefined)?.phase,
      badge: node?.textContent,
      tones: (node?.getAttribute("class") ?? "").split(/\s+/).filter((name) => name.startsWith("tone-")),
      environment: rendered?.querySelector(".card-state .card-environment")?.textContent,
    };
  };
  return { repositoryId, headSha, baseSha, reviewConfigId, policyDigest, enqueue, runLocal, view };
}

test("#057reg #376 a Local attempt already running when v121 migrates keeps the generic In progress badge while a post-upgrade preparation with the same evidence is Preparing", async () => {
  const app = await createDashboardApp();
  const directory = await mkdtemp(join(tmpdir(), "parang-local-phase-v121-"));
  const path = join(directory, "state.sqlite");
  const { repositoryId, headSha, baseSha, reviewConfigId, policyDigest, enqueue, runLocal, view } =
    localPhaseFixture(app);
  const legacyId = "legacy-local-job";
  const legacyToken = "legacy-local-claim";
  try {
    // Authentic v120 schema, built from its own migrations rather than by reversing v121 DDL.
    const sqlite = new Database(path, { create: true, strict: true });
    try {
      sqlite.exec("PRAGMA journal_mode = WAL; BEGIN IMMEDIATE;");
      sqlite.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
      for (const migration of migrations.filter((candidate) => candidate.version <= 120)) {
        const rewritesSchema = migration.version === 72 || migration.version === 108;
        if (rewritesSchema) sqlite.exec("PRAGMA legacy_alter_table = ON");
        sqlite.exec(migration.sql);
        if (rewritesSchema) sqlite.exec("PRAGMA legacy_alter_table = OFF");
        sqlite.query("INSERT INTO schema_migrations VALUES (?, ?)").run(migration.version, "2026-01-01T00:00:00.000Z");
      }
      sqlite.exec("COMMIT; PRAGMA foreign_keys = ON;");
      expect(
        sqlite.query("SELECT name FROM sqlite_master WHERE name = 'local_execution_admissions_v1'").get(),
      ).toBeNull();
      expect(sqlite.query("SELECT max(version) AS version FROM schema_migrations").get()).toEqual({ version: 120 });

      // Frozen v120 data: current stores write later schema columns and extension
      // tables (CI evaluator proof, future repository policy state) that did not
      // exist when the legacy worker started this attempt.
      const now = Date.now();
      const timestamp = new Date(now).toISOString();
      const requestEpoch = timestamp;
      const description = createDescriptionObservationV1({ title: "Migration", body: "widget #1" });
      const ciFingerprint = canonicalJsonSha256({ headSha, status: "PASSED", running: false });
      const evidenceEpoch = canonicalJsonSha256({
        repositoryId,
        pullRequestNumber: 1,
        headSha,
        baseSha,
        reviewConfigId,
        policyDigest,
        requestEpoch,
        ciFingerprint,
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
      });
      sqlite.transaction(() => {
        sqlite
          .query(`INSERT INTO repositories (id,provider,external_id,owner,name,default_branch,enabled,review_config_id,policy_digest,github_host,require_passed_ci,created_at,updated_at)
          VALUES (?, 'github', ?, 'acme', 'widget', 'main', 1, ?, ?, 'github.com', 0, ?, ?)`)
          .run(repositoryId, repositoryId, reviewConfigId, policyDigest, timestamp, timestamp);
        sqlite
          .query(`INSERT INTO review_requests (repository_id,pull_request_number,head_sha,requested_at,source,observed_at,request_epoch,request_authority)
          VALUES (?,1,?,NULL,'poll',?,?,'assignment')`)
          .run(repositoryId, headSha, timestamp, requestEpoch);
        sqlite
          .query(`INSERT INTO review_description_snapshots (repository_id,pull_request_number,head_sha,base_sha,observed_description_digest,projection_digest,projection_json,observed_at)
          VALUES (?,1,?,?,?,?,?,?)`)
          .run(
            repositoryId,
            headSha,
            baseSha,
            description.observedDescriptionDigest,
            description.projection.projectionDigest,
            canonicalizeJson(description.projection as unknown as JsonValue),
            timestamp,
          );
        sqlite
          .query(`INSERT INTO ci_snapshots (id,repository_id,pull_request_number,head_sha,status,observed_at,running,authorization_fingerprint,review_config_id,policy_digest)
          VALUES ('legacy-ci',?,1,?,'PASSED',?,0,?,?,?)`)
          .run(repositoryId, headSha, timestamp, ciFingerprint, reviewConfigId, policyDigest);
        sqlite
          .query("UPDATE compute_environments SET lane_limit=2,revision=revision+1,updated_at=? WHERE id='local'")
          .run(timestamp);
        sqlite
          .query(
            "UPDATE compute_admission_holds SET held=0,revision=revision+1,updated_at=? WHERE reason='local_confirmation'",
          )
          .run(timestamp);
        sqlite
          .query(`INSERT INTO compute_environment_observations (environment_id,configuration_revision,agent_incarnation,status,ready,compatible,reconciled,heartbeat_at,expires_at)
          VALUES ('local',2,'test-local-worker','ready',1,1,1,?,?)`)
          .run(timestamp, new Date(now + 60_000).toISOString());
        sqlite
          .query(`INSERT INTO review_jobs (id,repository_id,pull_request_number,head_sha,base_sha,review_config_id,ci_snapshot_id,state,priority,requested_at,started_at,heartbeat_at,lease_expires_at,claim_token,evidence_epoch,request_epoch,ci_fingerprint,policy_digest,observed_description_digest,projection_digest,request_authority)
          VALUES (?,?,1,?,?,?,'legacy-ci','RUNNING',0,?,?,?,?,?,?,?,?,?,?,?,'assignment')`)
          .run(
            legacyId,
            repositoryId,
            headSha,
            baseSha,
            reviewConfigId,
            timestamp,
            timestamp,
            timestamp,
            new Date(now + 5 * 60_000).toISOString(),
            legacyToken,
            evidenceEpoch,
            requestEpoch,
            ciFingerprint,
            policyDigest,
            description.observedDescriptionDigest,
            description.projection.projectionDigest,
          );
        sqlite
          .query(`INSERT INTO review_runs (id,job_id,attempt,state,started_at,evidence_epoch,request_epoch,ci_fingerprint,phase,environment_id)
          VALUES (?,?,1,'RUNNING',?,?,?,?, 'controller','local')`)
          .run(legacyToken, legacyId, timestamp, evidenceEpoch, requestEpoch, ciFingerprint);
        sqlite
          .query(`INSERT INTO compute_environment_reservations (claim_token,job_id,environment_id,configuration_revision,configuration_json,state,agent_incarnation,descriptor_digest,started_at,reserved_at,updated_at)
          VALUES (?,?,'local',2,?,'RUNNING','test-local-worker',?,?,?,?)`)
          .run(
            legacyToken,
            legacyId,
            '{"connection":null,"pinnedHostKey":null,"effectiveExecutionMode":null,"effectiveWslDistribution":null}',
            "e".repeat(64),
            timestamp,
            timestamp,
            timestamp,
          );
        sqlite
          .query("INSERT INTO local_command_attempts_v1 (claim_token,job_id,state) VALUES (?,?,'OPEN')")
          .run(legacyToken, legacyId);
        sqlite
          .query("INSERT INTO local_result_handoffs_v1 (claim_token,job_id,attempt,state) VALUES (?,?,1,'OPEN')")
          .run(legacyToken, legacyId);
        sqlite
          .query(
            "INSERT INTO local_command_executions_v1 (id,job_id,claim_token,state) VALUES ('legacy-local-command',?,?,'OPEN')",
          )
          .run(legacyId, legacyToken);
      })();
    } finally {
      sqlite.close();
    }

    await Bun.sleep(5);
    // The daemon's own open applies v121 and v122 to the live attempt's database.
    const database = new ParangDatabase(path);
    try {
      expect(database.sqlite.query("SELECT max(version) AS version FROM schema_migrations").get()).toEqual({
        version: SCHEMA_VERSION,
      });
      const repositories = new Repositories(database);
      expect(repositories.computeEnvironments.admissionHold().held).toBeFalse();
      expect(database.sqlite.query("SELECT state, claim_token FROM review_jobs WHERE id = ?").get(legacyId)).toEqual({
        state: "RUNNING",
        claim_token: legacyToken,
      });
      expect(
        database.sqlite.query("SELECT 1 FROM local_execution_admissions_v1 WHERE claim_token = ?").get(legacyToken),
      ).toBeNull();
      const legacyView = view(repositories, legacyId);
      // Unknown pre-v121 admission is not proof of preparation: the generic blue badge stays.
      expect(legacyView).toMatchObject({
        kind: "RUNNING",
        lane: "In progress",
        badge: "In progress",
        tones: ["tone-info"],
        environment: "Local",
      });
      expect(legacyView.phase).toBeUndefined();

      // Control: an attempt claimed after the upgrade with identical durable evidence
      // has not reached its runner handoff, so it is Preparing.
      await Bun.sleep(5);
      const current = enqueue(repositories, 2);
      const currentToken = runLocal(repositories, current.id);
      expect(view(repositories, current.id)).toMatchObject({
        kind: "RUNNING",
        lane: "In progress",
        phase: "Preparing",
        badge: "Preparing",
        tones: ["tone-warn"],
        environment: "Local",
      });
      // Its own runner handoff admits only that attempt; the legacy card is unchanged.
      expect(repositories.recordLocalExecutionAdmission(current.id, currentToken)).toBeTrue();
      expect(view(repositories, current.id)).toMatchObject({
        phase: "In progress",
        badge: "In progress",
        tones: ["tone-info"],
      });
      expect(view(repositories, legacyId)).toEqual(legacyView);
    } finally {
      database.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("#057edge #376 the display-only Local runner handoff does not wait for another SQLite writer and records normally once it releases", async () => {
  const app = await createDashboardApp();
  const directory = await mkdtemp(join(tmpdir(), "parang-local-phase-lock-"));
  const path = join(directory, "state.sqlite");
  const { repositoryId, reviewConfigId, policyDigest, enqueue, runLocal, view } = localPhaseFixture(app);
  const database = new ParangDatabase(path);
  // An independent connection, as the daemon and review worker share one file.
  const writer = new Database(path);
  const busyTimeout = () => database.sqlite.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()!.timeout;
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({
      id: repositoryId,
      provider: "github",
      externalId: repositoryId,
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
      githubHost: "github.com",
      reviewConfigId,
      policyDigest,
      requirePassedCi: false,
    });
    const store = repositories.computeEnvironments;
    store.confirmLocal(store.get("local")!.revision, { laneLimit: 2 });
    markLocalReady(repositories);
    const job = enqueue(repositories, 1);
    const token = runLocal(repositories, job.id);
    expect(view(repositories, job.id)).toMatchObject({ phase: "Preparing", badge: "Preparing" });
    const configured = busyTimeout();
    expect(configured).toBeGreaterThan(0);

    writer.exec("BEGIN IMMEDIATE");
    const start = performance.now();
    // A refused display write is a miss, not a launch delay or an error for the runner.
    expect(repositories.recordLocalExecutionAdmission(job.id, token)).toBeFalse();
    expect(performance.now() - start).toBeLessThan(250);
    expect(busyTimeout()).toBe(configured);
    writer.exec("ROLLBACK");
    expect(
      database.sqlite.query("SELECT 1 FROM local_execution_admissions_v1 WHERE claim_token = ?").get(token),
    ).toBeNull();
    expect(view(repositories, job.id)).toMatchObject({ phase: "Preparing", badge: "Preparing", tones: ["tone-warn"] });

    // With the writer gone the same handoff records once, keeping the connection's wait policy.
    expect(repositories.recordLocalExecutionAdmission(job.id, token)).toBeTrue();
    expect(busyTimeout()).toBe(configured);
    expect(view(repositories, job.id)).toMatchObject({
      phase: "In progress",
      badge: "In progress",
      tones: ["tone-info"],
    });
    expect(repositories.recordLocalExecutionAdmission(job.id, token)).toBeTrue();
  } finally {
    writer.close();
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("#359 a review waiting only on its repository's source preparations says so in Overview and CLI", async () => {
  const app = await createDashboardApp();
  await withPreparationQueue(20, async ({ database, store, repositories, remote, enqueue, show, status }) => {
    const jobs = [1, 2, 3, 4, 5].map((number) => enqueue("widget", number));
    const waiting = jobs[4]!;
    const render = () => {
      const dashboard = repositories.dashboardStatus();
      const card = dashboard.cards.find((item) => item.jobId === waiting.id);
      expect(card).toMatchObject({
        kind: "QUEUED",
        lane: "Queued",
        gate: { kind: "NONE", tag: "QUEUED" },
        ciObservation: { status: "PASSED", running: false, requirePassedCi: false, policyCurrent: true },
      });
      app.client.drawCards({ ...dashboard, cards: [card!] });
      const rendered = app.document.querySelector(`#board a.pr-link[href="${card!.pullRequestUrl}"]`)?.closest(".card");
      expect(rendered?.closest(".lane")?.querySelector("h3")?.textContent).toBe("Queued");
      // Ready keeps describing CI; the preparation wait is a separate line.
      expect(rendered?.querySelector(".card-state .badge")?.textContent).toBe("Ready");
      expect(rendered?.querySelector('[aria-label^="Stop review"]')).not.toBeNull();
      return [...(rendered?.querySelectorAll(".card-reason, .reason-box") ?? [])].map((node) => node.textContent);
    };

    for (let index = 0; index < DIRECT_HOST_PREPARATIONS; index += 1) {
      expect(repositories.claimNextReviewJob()).toMatchObject({ id: jobs[index]!.id, environmentId: remote.id });
      // Preparation below the shared pool leaves room for another of the same repository.
      if (index + 1 < DIRECT_HOST_PREPARATIONS) {
        expect(await show(waiting.id)).not.toHaveProperty("waitReason");
        expect(render()).toEqual([]);
      }
    }
    expect(store.remotePreparations().hasRoom(remote.id, "acme/widget")).toBeFalse();
    expect(store.get(remote.id)).toMatchObject({ availableLanes: 20 - DIRECT_HOST_PREPARATIONS });

    const reservations = store.listReservations();
    const before = database.sqlite.query("SELECT total_changes() AS count").get();
    expect(await show(waiting.id)).toMatchObject({
      id: waiting.id,
      state: "QUEUED",
      cancellable: true,
      cancellation: { kind: "queued" },
      waitReason: PREPARATION_WAIT,
    });
    expect(await status("widget", 5)).toMatchObject({
      disposition: "queued",
      currentJob: { id: waiting.id, state: "QUEUED", waitReason: PREPARATION_WAIT },
    });
    for (const preparing of jobs.slice(0, DIRECT_HOST_PREPARATIONS))
      expect(await show(preparing.id)).not.toHaveProperty("waitReason");
    // Naming the wait neither claims nor reserves anything.
    expect(database.sqlite.query("SELECT total_changes() AS count").get()).toEqual(before);
    expect(render()).toEqual([PREPARATION_WAIT]);
    expect(store.listReservations()).toEqual(reservations);
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(waiting.id)
        ?.state,
    ).toBe("QUEUED");

    // A preparation that starts executing frees room, and the reason clears at once.
    startPreparation(store, reservations.find((row) => row.jobId === jobs[0]!.id)!.claimToken);
    expect(await show(waiting.id)).not.toHaveProperty("waitReason");
    expect((await status("widget", 5)).currentJob).not.toHaveProperty("waitReason");
    expect(render()).toEqual([]);
  });
});

test("#440 failed required CI mixed with an actual preparation wait keeps the preparation copy", async () => {
  await withPreparationQueue(20, async ({ database, store, repositories, remote, show, status, list }) => {
    const reviewConfigId = "c".repeat(64);
    const policyDigest = "d".repeat(64);
    const headSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    const repositoryId = "acme/widget";
    repositories.upsertRepository({
      id: repositoryId,
      provider: "github",
      externalId: repositoryId,
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
      githubHost: "github.com",
      reviewConfigId,
      policyDigest,
      requirePassedCi: true,
    });
    const passingCiProof = {
      ciEvaluatorVersion: 1 as const,
      rollupState: "SUCCESS" as const,
      ciPolicyResult: "SATISFIED" as const,
    };
    const enqueue = (number: number) => {
      repositories.upsertReviewRequest({
        requestAuthority: "assignment",
        repositoryId,
        pullRequestNumber: number,
        headSha,
        source: "poll",
      });
      const description = createDescriptionObservationV1({ title: "Preparation", body: `widget #${number}` });
      const digests = {
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
      };
      repositories.insertOrGetReviewDescriptionSnapshot({
        repositoryId,
        pullRequestNumber: number,
        headSha,
        baseSha,
        ...digests,
        projection: description.projection,
      });
      const job = repositories.recordCiAndEnqueue(
        repositoryId,
        number,
        headSha,
        "PASSED",
        undefined,
        { baseSha, reviewConfigId, policyDigest, ...digests },
        false,
        false,
        0,
        undefined,
        { reviewConfigId, policyDigest, ...passingCiProof },
      );
      if (!job) throw new Error("Expected a queued review");
      return job;
    };
    const jobs = [1, 2, 3, 4, 5, 6].map(enqueue);
    const waiting = jobs[4]!;
    const failed = jobs[5]!;
    repositories.recordCiSnapshot(repositoryId, 6, headSha, "FAILED", undefined, false, undefined, {
      reviewConfigId,
      policyDigest,
      displayCiObservedAt: new Date().toISOString(),
    });
    const headRead = repositories.captureDashboardHeadRead(repositoryId, 6);
    expect(repositories.commitDashboardHeadRead(repositoryId, 6, headRead, headSha)).toBe(true);
    const actualError = "actual review failure detail";
    database.sqlite.query("UPDATE review_jobs SET error = ? WHERE id = ?").run(actualError, failed.id);
    const failedRun = `failed-run-${failed.id}`;
    database.sqlite
      .query(
        `INSERT INTO review_runs (id, job_id, attempt, state, started_at, finished_at, error, evidence_epoch, request_epoch)
        SELECT ?, id, 1, 'FAILED', requested_at, requested_at, ?, evidence_epoch, request_epoch FROM review_jobs WHERE id = ?`,
      )
      .run(failedRun, actualError, failed.id);
    database.sqlite
      .query(
        "INSERT INTO remote_attempt_first_failures (run_id, stage, reason, recorded_at) VALUES (?, 'inventory', 'source_response_timeout', ?)",
      )
      .run(failedRun, new Date().toISOString());
    for (const preparing of jobs.slice(0, DIRECT_HOST_PREPARATIONS))
      expect(repositories.claimNextReviewJob()).toMatchObject({ id: preparing.id, environmentId: remote.id });
    expect(store.remotePreparations().hasRoom(remote.id, repositoryId)).toBeFalse();

    const dashboard = repositories.dashboardStatus();
    const cardOf = (jobId: string) => dashboard.cards.find((card) => card.jobId === jobId);
    expect(cardOf(failed.id)).toMatchObject({
      kind: "QUEUED",
      lane: "Inactive",
      jobId: failed.id,
      gate: { kind: "CI_FAILED", tag: "CI FAILED", copy: "CI failed." },
      tag: "CI FAILED",
      copy: "CI failed.",
      error: actualError,
      firstFailure: { stage: "inventory", reason: "source_response_timeout" },
    });
    expect(cardOf(failed.id)).not.toHaveProperty("waitReason");
    expect(cardOf(waiting.id)).toMatchObject({
      kind: "QUEUED",
      lane: "Queued",
      jobId: waiting.id,
      gate: { kind: "NONE", tag: "QUEUED" },
      waitReason: PREPARATION_WAIT,
    });
    expect(await show(waiting.id)).toMatchObject({ id: waiting.id, state: "QUEUED", waitReason: PREPARATION_WAIT });
    expect(await show(failed.id)).toMatchObject({ id: failed.id, state: "QUEUED" });
    expect(await show(failed.id)).not.toHaveProperty("waitReason");
    expect((await status("widget", 5)).currentJob).toMatchObject({ id: waiting.id, waitReason: PREPARATION_WAIT });
    expect((await status("widget", 6)).currentJob).not.toHaveProperty("waitReason");

    const listEligible = spyOn(ComputeEnvironmentStore.prototype, "listEligible");
    const remotePreparations = spyOn(ComputeEnvironmentStore.prototype, "remotePreparations");
    try {
      const listed = await list();
      const byId = new Map(listed.map((job) => [String(job.id), job]));
      expect(byId.get(failed.id)).toMatchObject({ id: failed.id, state: "QUEUED" });
      expect(byId.get(failed.id)).not.toHaveProperty("waitReason");
      expect(byId.get(waiting.id)).toMatchObject({ id: waiting.id, state: "QUEUED", waitReason: PREPARATION_WAIT });
      // The real preparation wait still needs environment projection; the failed row must not suppress it.
      expect(listEligible).toHaveBeenCalled();
      expect(remotePreparations).toHaveBeenCalled();
    } finally {
      remotePreparations.mockRestore();
      listEligible.mockRestore();
    }
  });
});

test.each(["elapsed", "legacy"])("#359 preparation wait respects %s retry eligibility", async (kind) => {
  await withPreparationQueue(20, async ({ database, repositories, enqueue, show }) => {
    const jobs = [1, 2, 3, 4, 5].map((number) => enqueue("widget", number));
    const id = jobs[4]!.id;
    for (let claim = 0; claim < DIRECT_HOST_PREPARATIONS; claim += 1) repositories.claimNextReviewJob();
    expect(await show(id)).toMatchObject({ waitReason: PREPARATION_WAIT });
    if (kind === "legacy") {
      database.sqlite.query("UPDATE review_jobs SET projection_digest = NULL WHERE id = ?").run(id);
      expect(await show(id)).not.toHaveProperty("waitReason");
    } else {
      database.sqlite
        .query("UPDATE review_jobs SET retry_not_before = '2000-01-01T00:00:00.000Z' WHERE id = ?")
        .run(id);
      expect(await show(id)).toMatchObject({ waitReason: PREPARATION_WAIT });
      expect(repositories.dashboardStatus().cards.find((card) => card.jobId === id)).toMatchObject({
        waitReason: PREPARATION_WAIT,
      });
    }
  });
});

test("#359 late running evidence from an old policy cannot mask the preparation wait", async () => {
  await withPreparationQueue(20, async ({ repositories, enqueue, show }) => {
    const jobs = [1, 2, 3, 4, 5].map((number) => enqueue("widget", number));
    for (let claim = 0; claim < DIRECT_HOST_PREPARATIONS; claim += 1) repositories.claimNextReviewJob();
    const id = jobs[4]!.id;
    repositories.recordCiSnapshot("acme/widget", 5, "a".repeat(40), "PENDING", undefined, true, undefined, {
      reviewConfigId: "1".repeat(64),
      policyDigest: "d".repeat(64),
      displayCiObservedAt: new Date().toISOString(),
    });
    expect(await show(id)).toMatchObject({ waitReason: PREPARATION_WAIT });
    expect(repositories.dashboardStatus().cards.find((card) => card.jobId === id)).toMatchObject({
      tag: "QUEUED",
      waitReason: PREPARATION_WAIT,
    });
  });
});

test("#359 the host-wide preparation bound names the wait even for a repository with no preparation", async () => {
  await withPreparationQueue(20, async ({ store, repositories, remote, enqueue, show }) => {
    const order = [enqueue("b", 1), enqueue("b", 2), enqueue("a", 1), enqueue("c", 1)];
    const waiting = enqueue("a", 2);
    const claimed: string[] = [];
    for (let claim = 0; claim < DIRECT_HOST_PREPARATIONS - 1; claim += 1) {
      const next = repositories.claimNextReviewJob();
      expect(next?.environmentId).toBe(remote.id);
      claimed.push(next!.id);
    }
    // Three preparations on the host, one of them this repository's: there is still room.
    expect(await show(waiting.id)).not.toHaveProperty("waitReason");
    for (const queued of order)
      if (!claimed.includes(queued.id)) expect(await show(queued.id)).not.toHaveProperty("waitReason");
    const last = repositories.claimNextReviewJob();
    expect(last?.environmentId).toBe(remote.id);
    claimed.push(last!.id);
    expect(new Set(claimed)).toEqual(new Set(order.map((job) => job.id)));
    expect(store.remotePreparations().hasRoom(remote.id)).toBeFalse();
    expect(await show(waiting.id)).toMatchObject({ state: "QUEUED", waitReason: PREPARATION_WAIT });

    // Another ready host with room is an alternative, so nothing waits on preparation.
    const second = readyRemote(store, 20, "worker-2");
    expect(store.listEligible().map((row) => row.id)).toContain(second.id);
    expect(await show(waiting.id)).not.toHaveProperty("waitReason");
  });
});

test("#359 a wait with any other cause is not attributed to source preparation", async () => {
  await withPreparationQueue(20, async ({ database, store, repositories, enqueue, show }) => {
    const jobs = [1, 2, 3, 4, 5].map((number) => enqueue("widget", number));
    const waiting = jobs[4]!;
    for (let claim = 0; claim < DIRECT_HOST_PREPARATIONS; claim += 1) repositories.claimNextReviewJob();
    expect(await show(waiting.id)).toMatchObject({ waitReason: PREPARATION_WAIT });

    store.setAdmissionHold("operator_pause", true);
    expect((await show(waiting.id)).waitReason).not.toBe(PREPARATION_WAIT);
    store.setAdmissionHold("operator_pause", false);
    expect(await show(waiting.id)).toMatchObject({ waitReason: PREPARATION_WAIT });

    database.sqlite
      .query("UPDATE review_jobs SET retry_not_before = '2999-01-01T00:00:00.000Z' WHERE id = ?")
      .run(waiting.id);
    expect((await show(waiting.id)).waitReason).not.toBe(PREPARATION_WAIT);
    database.sqlite.query("UPDATE review_jobs SET retry_not_before = NULL WHERE id = ?").run(waiting.id);
    expect(await show(waiting.id)).toMatchObject({ waitReason: PREPARATION_WAIT });

    // A ready Local executor never prepares remotely, so it is always an alternative.
    const local = store.update("local", store.get("local")!.revision, { laneLimit: 1, enabled: true });
    expect(store.recordObservation("local", observation(local.revision))).toBeTrue();
    expect(await show(waiting.id)).not.toHaveProperty("waitReason");
  });
});

test("#359 an expired undispatched Local lane can be reclaimed without waiting for preparation", async () => {
  await withPreparationQueue(20, async ({ database, store, repositories, remote, enqueue, show }) => {
    for (let number = 1; number <= DIRECT_HOST_PREPARATIONS; number += 1) enqueue("widget", number);
    for (let claim = 0; claim < DIRECT_HOST_PREPARATIONS; claim += 1)
      expect(repositories.claimNextReviewJob()).toMatchObject({ environmentId: remote.id });
    const local = store.update("local", store.get("local")!.revision, { laneLimit: 1, enabled: true });
    expect(store.recordObservation("local", observation(local.revision))).toBeTrue();
    const held = enqueue("widget", 5);
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: held.id, environmentId: "local" });
    const waiting = enqueue("widget", 6);
    expect(await show(waiting.id)).toMatchObject({ waitReason: PREPARATION_WAIT });
    database.sqlite
      .query("UPDATE review_jobs SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
      .run(held.id);
    const reason = (await show(waiting.id)).waitReason;
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: waiting.id, environmentId: "local" });
    expect(reason).toBeUndefined();
  });
});

test("#359 a host without free lanes is not a preparation wait", async () => {
  await withPreparationQueue(2, async ({ store, repositories, remote, enqueue, show }) => {
    const jobs = [1, 2, 3].map((number) => enqueue("widget", number));
    repositories.claimNextReviewJob();
    repositories.claimNextReviewJob();
    expect(store.get(remote.id)).toMatchObject({ availableLanes: 0 });
    expect(store.listEligible()).toEqual([]);
    expect(await show(jobs[2]!.id)).not.toHaveProperty("waitReason");
  });
});

test("#388 a queued replacement of an operator-stopped head is not attributed to source preparation", async () => {
  await withPreparationQueue(20, async ({ database, store, repositories, remote, enqueue, show, status }) => {
    const jobs = [1, 2, 3, 4, 5].map((number) => enqueue("widget", number));
    const stopped = jobs[2]!;
    expect(repositories.cancelDashboardJob(stopped.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
    // Claimable preparations saturate the host's shared preparation pool.
    for (const preparing of [jobs[0]!, jobs[1]!, jobs[3]!, jobs[4]!])
      expect(repositories.claimNextReviewJob()).toMatchObject({ id: preparing.id, environmentId: remote.id });
    expect(store.remotePreparations().hasRoom(remote.id, "acme/widget")).toBeFalse();

    // A stop/CI race (or an older database) leaves a queued replacement for the stopped exact head.
    const replacement = "stopped-head-replacement";
    database.sqlite.query("CREATE TEMP TABLE replacement AS SELECT * FROM review_jobs WHERE id = ?").run(stopped.id);
    database.sqlite
      .query(
        `UPDATE temp.replacement SET id = ?, base_sha = ?, state = 'QUEUED', requested_at = ?, finished_at = NULL,
          error = NULL, completion_code = NULL, claim_token = NULL, heartbeat_at = NULL, lease_expires_at = NULL`,
      )
      .run(replacement, "e".repeat(40), new Date().toISOString());
    database.sqlite.query("INSERT INTO review_jobs SELECT * FROM temp.replacement").run();
    database.sqlite.query("DROP TABLE temp.replacement").run();

    // The exact-head operator stop is still active and holds the replacement.
    const stops = repositories as unknown as {
      activeOperatorStopForJob(id: string): { readonly headSha: string } | undefined;
      activeOperatorStopForHead(repositoryId: string, pullRequestNumber: number, headSha: string): unknown;
    };
    const stop = stops.activeOperatorStopForJob(stopped.id);
    expect(stop).toBeDefined();
    expect(stops.activeOperatorStopForHead("acme/widget", 3, stop!.headSha)).toEqual(stop);
    expect(
      database.sqlite
        .query<{ head_sha: string; state: string }, [string]>("SELECT head_sha, state FROM review_jobs WHERE id = ?")
        .get(replacement),
    ).toEqual({ head_sha: stop!.headSha, state: "QUEUED" });

    // Control: an unstopped pull request queued behind the same saturation is a preparation wait.
    const sibling = enqueue("widget", 6);
    expect(await show(sibling.id)).toMatchObject({ state: "QUEUED", waitReason: PREPARATION_WAIT });

    // The stopped head needs an explicit Retry; the CLI must not say preparation will start it.
    expect((await show(replacement)).waitReason).not.toBe(PREPARATION_WAIT);
    const current = (await status("widget", 3)).currentJob;
    if (current?.id === replacement) expect(current.waitReason).not.toBe(PREPARATION_WAIT);
  });
});

type ObservationEvidence = {
  readonly agent_incarnation: string;
  readonly heartbeat_at: string;
  readonly expires_at: string;
  readonly peer_contact_at: string | null;
};
function observationEvidence(database: ParangDatabase, id: string): ObservationEvidence | null {
  return database.sqlite
    .query<ObservationEvidence, [string]>(
      "SELECT agent_incarnation,heartbeat_at,expires_at,peer_contact_at FROM compute_environment_observations WHERE environment_id=?",
    )
    .get(id);
}
const isEligible = (store: ComputeEnvironmentStore, id: string) => store.listEligible().some((row) => row.id === id);

test("#310 Local lane, priority, label and repeated saves keep fresh readiness without extending heartbeat or expiry", () => {
  withStore((store, database) => {
    const heartbeatAt = new Date(Date.now() - 5_000).toISOString();
    const expiresAt = new Date(Date.now() + 25_000).toISOString();
    expect(store.recordObservation("local", observation(1, { heartbeatAt, expiresAt }))).toBeTrue();
    expect(store.get("local")).toMatchObject({ status: "ready", onlineLanes: 3, availableLanes: 3 });
    const before = observationEvidence(database, "local");
    let local = store.get("local")!;
    const edits: ReadonlyArray<readonly [Parameters<ComputeEnvironmentStore["update"]>[2], number]> = [
      [{ laneLimit: 2 }, 2],
      [{ priority: 4 }, 2],
      [{ label: "Local box" }, 2],
      [{ laneLimit: 2 }, 2],
      [{ laneLimit: 2, priority: 4 }, 2],
      [{ laneLimit: 5 }, 5],
    ];
    for (const [patch, lanes] of edits) {
      const revision = local.revision;
      local = store.update("local", revision, patch);
      expect(local.revision).toBe(revision + 1);
      expect(local).toMatchObject({
        status: "ready",
        configuredLanes: lanes,
        onlineLanes: lanes,
        availableLanes: lanes,
        diagnostic: null,
        lastContact: heartbeatAt,
      });
      expect(store.get("local")).toMatchObject({ status: "ready", onlineLanes: lanes, availableLanes: lanes });
      expect(isEligible(store, "local")).toBeTrue();
      expect(observationEvidence(database, "local")).toEqual(before);
    }
    // Zero admits nothing; a later increase reuses the same unexpired evidence, never a fabricated heartbeat.
    local = store.update("local", local.revision, { laneLimit: 0 });
    expect(local).toMatchObject({ configuredLanes: 0, onlineLanes: 0, availableLanes: 0 });
    expect(isEligible(store, "local")).toBeFalse();
    local = store.update("local", local.revision, { laneLimit: 2 });
    expect(local).toMatchObject({ status: "ready", onlineLanes: 2, availableLanes: 2, lastContact: heartbeatAt });
    expect(observationEvidence(database, "local")).toEqual(before);
    // Saves never extend freshness: the original expiry still ends readiness.
    expect(store.get("local", new Date(Date.parse(expiresAt) - 1).toISOString())?.status).toBe("ready");
    expect(store.get("local", new Date(Date.parse(expiresAt) + 1).toISOString())).toMatchObject({
      status: "offline",
      onlineLanes: 0,
      availableLanes: 0,
    });
  });
});

test("#310 the Local mutation response and the next GET agree on immediately applied capacity", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const store = new ComputeEnvironmentStore(database);
    const controls = createEnvironmentControls(store);
    expect(store.recordObservation("local", observation(1))).toBeTrue();
    const updated = (await executeEnvironmentOperation(controls, "env.update", {
      id: "local",
      expectedRevision: 1,
      patch: { laneLimit: 2 },
    })) as { environment: Record<string, unknown> };
    expect(updated.environment).toMatchObject({
      status: "ready",
      revision: 2,
      configuredLanes: 2,
      onlineLanes: 2,
      availableLanes: 2,
      diagnostic: null,
    });
    expect(await executeEnvironmentOperation(controls, "env.show", { id: "local" })).toEqual(updated.environment);
    const confirmed = (await executeEnvironmentOperation(controls, "env.confirm-local", {
      id: "local",
      expectedRevision: 2,
      laneLimit: 1,
      priority: 3,
    })) as { environment: Record<string, unknown> };
    expect(confirmed.environment).toMatchObject({
      status: "ready",
      revision: 3,
      priority: 3,
      onlineLanes: 1,
      availableLanes: 1,
    });
    const listed = (await executeEnvironmentOperation(controls, "env.list", {})) as {
      environments: Array<Record<string, unknown>>;
    };
    expect(listed.environments.find((row) => row.id === "local")).toMatchObject({
      status: "ready",
      onlineLanes: 1,
      availableLanes: 1,
    });
  } finally {
    database.close();
  }
});

test("#310 stale Local writes, late observations and old-revision reservations stay refused after a scheduling edit", () => {
  withStore((store, database) => {
    const heartbeatAt = new Date(Date.now() - 1_000).toISOString();
    expect(store.recordObservation("local", observation(1, { heartbeatAt }))).toBeTrue();
    const local = store.update("local", 1, { laneLimit: 2 });
    expect(() => store.update("local", 1, { laneLimit: 4 })).toThrow(ComputeEnvironmentRevisionConflictError);
    expect(() => store.requestProbe("local", 1, "test")).toThrow(ComputeEnvironmentRevisionConflictError);
    // A late report bound to the previous revision cannot replace carried evidence, even with a newer heartbeat.
    expect(
      store.recordObservation(
        "local",
        observation(1, { status: "blocked", ready: false, diagnostic: "late previous revision" }),
      ),
    ).toBeFalse();
    // An older heartbeat for the current revision cannot roll the evidence back.
    expect(
      store.recordObservation(
        "local",
        observation(local.revision, {
          heartbeatAt: new Date(Date.parse(heartbeatAt) - 10_000).toISOString(),
          status: "blocked",
          ready: false,
          diagnostic: "older heartbeat",
        }),
      ),
    ).toBeFalse();
    expect(store.get("local")).toMatchObject({
      status: "ready",
      onlineLanes: 2,
      availableLanes: 2,
      diagnostic: null,
      lastContact: heartbeatAt,
    });
    const claim = liveClaim(database, 1);
    expect(store.reserve({ ...claim, environmentId: "local", configurationRevision: 1 })).toBeFalse();
    expect(store.reserve({ ...claim, environmentId: "local", configurationRevision: local.revision })).toBeTrue();
    expect(store.listReservations("local")).toMatchObject([
      { claimToken: claim.claimToken, configurationRevision: local.revision, agentIncarnation: "worker-1" },
    ]);
  });
});

test("#310 scheduling edits never revive expired or not-ready Local evidence", () => {
  withStore((store, database) => {
    expect(
      store.recordObservation(
        "local",
        observation(1, {
          heartbeatAt: new Date(Date.now() - 60_000).toISOString(),
          expiresAt: new Date(Date.now() - 1).toISOString(),
        }),
      ),
    ).toBeTrue();
    const expired = observationEvidence(database, "local");
    let local = store.update("local", 1, { laneLimit: 2 });
    expect(local).toMatchObject({ status: "offline", onlineLanes: 0, availableLanes: 0 });
    expect(observationEvidence(database, "local")).toEqual(expired);
    for (const gate of ["ready", "compatible", "reconciled"] as const) {
      expect(store.recordObservation("local", observation(local.revision, { [gate]: false }))).toBeTrue();
      local = store.update("local", local.revision, { priority: local.priority + 1 });
      expect(local).toMatchObject({ onlineLanes: 0, availableLanes: 0 });
      expect(isEligible(store, "local")).toBeFalse();
    }
    expect(
      store.recordObservation(
        "local",
        observation(local.revision, { status: "blocked", ready: false, diagnostic: "Busy" }),
      ),
    ).toBeTrue();
    local = store.update("local", local.revision, { laneLimit: 3 });
    expect(local).toMatchObject({ status: "blocked", diagnostic: "Busy", onlineLanes: 0, availableLanes: 0 });
  });
});

test("#310 lowering Local below occupancy keeps all work, admits nothing, and resumes only below the new limit", () => {
  withStore((store, database) => {
    expect(store.recordObservation("local", observation(1))).toBeTrue();
    const claims = [1, 2, 3].map((number) => {
      const claim = liveClaim(database, number);
      expect(store.reserve({ ...claim, environmentId: "local", configurationRevision: 1 })).toBeTrue();
      return claim;
    });
    expect(
      store.transitionReservation(claims[0]!.claimToken, "RESERVED", "DISPATCHING", {
        descriptorDigest: "a".repeat(64),
      }),
    ).toBeTrue();
    expect(store.transitionReservation(claims[0]!.claimToken, "DISPATCHING", "RUNNING")).toBeTrue();
    let local = store.update("local", 1, { laneLimit: 2 });
    expect(local).toMatchObject({
      status: "ready",
      configuredLanes: 2,
      onlineLanes: 2,
      running: 1,
      reserved: 2,
      availableLanes: 0,
    });
    expect(store.get("local")).toMatchObject({ status: "ready", onlineLanes: 2, availableLanes: 0 });
    expect(
      store
        .listReservations("local")
        .map((row) => row.state)
        .sort(),
    ).toEqual(["RESERVED", "RESERVED", "RUNNING"]);
    expect(isEligible(store, "local")).toBeFalse();
    expect(store.releaseReservation(claims[1]!.claimToken, "not_dispatched")).toBeTrue();
    expect(store.get("local")).toMatchObject({ status: "ready", onlineLanes: 2, availableLanes: 0 });
    expect(isEligible(store, "local")).toBeFalse();
    expect(store.releaseReservation(claims[2]!.claimToken, "not_dispatched")).toBeTrue();
    expect(store.get("local")).toMatchObject({ status: "ready", onlineLanes: 2, availableLanes: 1 });
    expect(isEligible(store, "local")).toBeTrue();
    // A RUNNING claim without a reservation would trigger the unrelated legacy admission hold.
    const extra = liveClaim(database, 4);
    expect(store.reserve({ ...extra, environmentId: "local", configurationRevision: local.revision })).toBeTrue();
    expect(store.get("local")).toMatchObject({ running: 1, reserved: 1, availableLanes: 0 });
    store.setAdmissionHold("operator_pause", true);
    local = store.update("local", local.revision, { laneLimit: 4 });
    expect(local).toMatchObject({ status: "ready", onlineLanes: 4, availableLanes: 0 });
    store.setAdmissionHold("operator_pause", false);
    expect(store.get("local")).toMatchObject({ status: "ready", onlineLanes: 4, availableLanes: 2 });
  });
});

test("#310 SSH scheduling-only edits retain an unchanged authenticated identity without extending expiry", () => {
  withStore((store, database) => {
    let remote = readyRemote(store, 2);
    const before = observationEvidence(database, remote.id)!;
    const edits: ReadonlyArray<Parameters<ComputeEnvironmentStore["update"]>[2]> = [
      { priority: 5 },
      { laneLimit: 3 },
      { label: "Renamed" },
      { priority: 5 },
      { connection: { host: "worker" } },
      { laneLimit: 1 },
    ];
    for (const patch of edits) {
      remote = store.update(remote.id, remote.revision, patch);
      expect(remote).toMatchObject({
        status: "ready",
        onlineLanes: remote.laneLimit,
        availableLanes: remote.laneLimit,
        diagnostic: null,
      });
      expect(remote.pinnedHostKey).not.toBeNull();
      expect(isEligible(store, remote.id)).toBeTrue();
      expect(observationEvidence(database, remote.id)).toEqual(before);
    }
    expect(store.recordObservation(remote.id, observation(remote.revision - 1))).toBeFalse();
    expect(store.get(remote.id, new Date(Date.parse(before.expires_at) + 1).toISOString())).toMatchObject({
      status: "offline",
      onlineLanes: 0,
      availableLanes: 0,
    });
  });
});

test("#310 lowering SSH below occupancy keeps drain status on the unchanged executor", () => {
  withStore((store, database) => {
    let remote = readyRemote(store, 2);
    const claims = [1, 2].map((number) => {
      const claim = liveClaim(database, number);
      expect(store.reserve({ ...claim, environmentId: remote.id, configurationRevision: remote.revision })).toBeTrue();
      return claim;
    });
    remote = store.update(remote.id, remote.revision, { laneLimit: 1 });
    expect(remote).toMatchObject({ status: "ready", onlineLanes: 1, reserved: 2, availableLanes: 0 });
    expect(store.listReservations(remote.id).map((row) => row.state)).toEqual(["RESERVED", "RESERVED"]);
    expect(store.releaseReservation(claims[0]!.claimToken, "not_dispatched")).toBeTrue();
    expect(store.get(remote.id)).toMatchObject({ status: "ready", availableLanes: 0 });
    expect(store.releaseReservation(claims[1]!.claimToken, "not_dispatched")).toBeTrue();
    expect(store.get(remote.id)).toMatchObject({ status: "ready", onlineLanes: 1, availableLanes: 1 });
  });
});

test("#310 SSH endpoint and host-key changes report bounded reconciling with zero eligible slots until verified", () => {
  withStore((store) => {
    let remote = readyRemote(store, 2);
    const previous = remote.revision;
    remote = store.update(remote.id, remote.revision, { connection: { host: "replacement" } });
    expect(remote).toMatchObject({ status: "reconciling", pinnedHostKey: null, onlineLanes: 0, availableLanes: 0 });
    expect(remote.diagnostic ?? "").not.toMatch(/heartbeat/i);
    expect(isEligible(store, remote.id)).toBeFalse();
    expect(store.recordObservation(remote.id, observation(previous))).toBeFalse();
    expect(store.get(remote.id)).toMatchObject({ status: "reconciling", availableLanes: 0 });
    expect(store.get(remote.id, new Date(Date.now() + 3_600_000).toISOString())).toMatchObject({
      status: "offline",
      onlineLanes: 0,
      availableLanes: 0,
    });
    const key = hostKey();
    expect(store.recordHostKeyCandidate(remote.id, remote.revision, key)).toBeTrue();
    remote = store.approveHostKey(remote.id, remote.revision, key.fingerprint);
    expect(remote).toMatchObject({ status: "reconciling", onlineLanes: 0, availableLanes: 0 });
    expect(isEligible(store, remote.id)).toBeFalse();
    expect(store.recordObservation(remote.id, observation(remote.revision))).toBeTrue();
    expect(store.get(remote.id)).toMatchObject({ status: "ready", onlineLanes: 2, availableLanes: 2 });
  });
});

test("#310 disabled idle SSH shows no spurious heartbeat failure and re-enabling without authority needs verification", () => {
  withStore((store, database) => {
    let remote = readyRemote(store, 2);
    remote = store.update(remote.id, remote.revision, { enabled: false });
    expect(remote).toMatchObject({ enabled: false, onlineLanes: 0, availableLanes: 0 });
    expect(isEligible(store, remote.id)).toBeFalse();
    for (const at of [undefined, new Date(Date.now() + 3_600_000).toISOString()]) {
      const idle = store.get(remote.id, at)!;
      expect(idle).toMatchObject({ enabled: false, onlineLanes: 0, availableLanes: 0 });
      expect(idle.diagnostic ?? "").not.toMatch(/heartbeat/i);
    }
    // The unmonitored disabled worker's evidence expires before it is re-enabled.
    database.sqlite
      .query("UPDATE compute_environment_observations SET heartbeat_at=?,expires_at=? WHERE environment_id=?")
      .run(new Date(Date.now() - 120_000).toISOString(), new Date(Date.now() - 60_000).toISOString(), remote.id);
    remote = store.update(remote.id, remote.revision, { enabled: true });
    expect(remote).toMatchObject({ enabled: true, status: "reconciling", onlineLanes: 0, availableLanes: 0 });
    expect(isEligible(store, remote.id)).toBeFalse();
    expect(store.recordObservation(remote.id, observation(remote.revision))).toBeTrue();
    expect(store.get(remote.id)).toMatchObject({ status: "ready", onlineLanes: 2, availableLanes: 2 });
  });
});

test("#057reg #326 a merged connection can never save native mode with a WSL distribution", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const store = new ComputeEnvironmentStore(database);
    const controls = createEnvironmentControls(store);
    const saved = () => database.sqlite.query("SELECT * FROM compute_environments ORDER BY id").all();
    let wsl = store.add({
      label: "Windows",
      connection: { host: "windows-worker", executionMode: "wsl", wslDistribution: "Ubuntu" },
    });
    const native = store.add({ label: "Linux", connection: { host: "linux-worker", executionMode: "native" } });
    const before = saved();
    const usage = { code: "USAGE" };
    // CLI `env update <id> <rev> --mode native` and a dashboard mode-only change send this patch;
    // the omitted distribution would survive the merge, and neither SSH landing can run it.
    await expect(
      executeEnvironmentOperation(controls, "env.update", {
        id: wsl.id,
        expectedRevision: wsl.revision,
        patch: { connection: { executionMode: "native" } },
      }),
    ).rejects.toMatchObject(usage);
    // Adding a distribution to a native worker is the same final combination.
    await expect(
      executeEnvironmentOperation(controls, "env.update", {
        id: native.id,
        expectedRevision: native.revision,
        patch: { connection: { wslDistribution: "Debian" } },
      }),
    ).rejects.toMatchObject(usage);
    // The shared store boundary rejects the final combination for every caller.
    expect(() =>
      store.update(wsl.id, wsl.revision, {
        connection: { host: "windows-worker", executionMode: "native", wslDistribution: "Ubuntu" },
      }),
    ).toThrow(ComputeEnvironmentValidationError);
    expect(() =>
      store.add({ label: "Bad", connection: { host: "bad", executionMode: "native", wslDistribution: "Ubuntu" } }),
    ).toThrow(ComputeEnvironmentValidationError);
    await expect(
      executeEnvironmentOperation(controls, "env.add", {
        label: "Bad",
        connection: { host: "bad", executionMode: "native", wslDistribution: "Ubuntu" },
      }),
    ).rejects.toMatchObject(usage);
    expect(saved()).toEqual(before);

    // Auto keeps the distribution: it is honored on a Windows landing.
    const auto = (await executeEnvironmentOperation(controls, "env.update", {
      id: wsl.id,
      expectedRevision: wsl.revision,
      patch: { connection: { executionMode: "auto" } },
    })) as { environment: { revision: number; connection: unknown } };
    expect(auto.environment.connection).toEqual({
      host: "windows-worker",
      executionMode: "auto",
      wslDistribution: "Ubuntu",
    });
    wsl = store.get(wsl.id)!;
    // `--mode native --clear-distro` is the valid single revision-bound switch.
    const cleared = (await executeEnvironmentOperation(controls, "env.update", {
      id: wsl.id,
      expectedRevision: wsl.revision,
      patch: { connection: { executionMode: "native", wslDistribution: null } },
    })) as { environment: { revision: number; connection: unknown } };
    expect(cleared.environment).toMatchObject({
      revision: wsl.revision + 1,
      connection: { host: "windows-worker", executionMode: "native" },
    });
    expect(store.get(wsl.id)!.connection).not.toHaveProperty("wslDistribution");
  } finally {
    database.close();
  }
});

// #450: the configured laneLimit is execution capacity, not the remote source-preparation permit pool.
// The Dec 26 single-repository ramp admitted at most two unstarted reservations on a 10-lane host,
// then eventually ran all ten concurrently. Measure peak unstarted preparation separately from
// steady-state execution capacity; the controller evidence-slot join in #449 is a later stage.
test("#450 one repository can use all host source-preparation permits without conflating execution lanes", async () => {
  for (const lanes of [4, 10, 20]) {
    await withPreparationQueue(lanes, async ({ store, repositories, remote, enqueue }) => {
      const jobs = Array.from({ length: lanes }, (_, index) => enqueue("widget", index + 1));
      const claimed = new Set<string>();
      const started = new Set<string>();
      let peakUnstarted = 0;
      let descriptor = 0;
      const unstartedCount = () =>
        store.listReservations(remote.id).filter((row) => row.state !== "RELEASED" && row.startedAt === null).length;

      const claimAvailable = () => {
        while (claimed.size < jobs.length) {
          const claim = repositories.claimNextReviewJob();
          if (claim === null) break;
          expect(claim.environmentId).toBe(remote.id);
          // Same-repository overlap is allowed across distinct PRs, never as duplicate execution of one job.
          expect(claimed.has(claim.id)).toBeFalse();
          claimed.add(claim.id);
          const reservations = store.listReservations(remote.id).filter((row) => row.state !== "RELEASED");
          expect(reservations).toHaveLength(claimed.size);
          expect(reservations.filter((row) => row.jobId === claim.id)).toHaveLength(1);
          expect(new Set(reservations.map((row) => row.jobId)).size).toBe(reservations.length);
          const unstarted = reservations.filter((row) => row.startedAt === null).length;
          // Upper bound: only unstarted preparations count against the host preparation pool.
          expect(unstarted).toBeLessThanOrEqual(DIRECT_HOST_PREPARATIONS);
          peakUnstarted = Math.max(peakUnstarted, unstarted);
        }
      };

      claimAvailable();
      // Single-repository queued work uses every host preparation permit, not an artificial two-per-repository cap.
      expect(peakUnstarted).toBe(DIRECT_HOST_PREPARATIONS);
      expect(claimed.size).toBe(DIRECT_HOST_PREPARATIONS);
      expect(store.remotePreparations().hasRoom(remote.id, "acme/widget")).toBeFalse();
      expect(store.get(remote.id)).toMatchObject({
        configuredLanes: lanes,
        laneLimit: lanes,
        onlineLanes: lanes,
        running: 0,
        reserved: DIRECT_HOST_PREPARATIONS,
        availableLanes: lanes - DIRECT_HOST_PREPARATIONS,
      });

      while (started.size < jobs.length) {
        const unstarted = store.listReservations(remote.id).filter((row) => row.state === "RESERVED");
        expect(unstarted.length).toBeGreaterThan(0);
        for (const reservation of unstarted) {
          const beforeDispatch = unstartedCount();
          expect(
            store.transitionReservation(reservation.claimToken, "RESERVED", "DISPATCHING", {
              descriptorDigest: (++descriptor).toString(16).padStart(64, "0"),
            }),
          ).toBeTrue();
          // Dispatch alone neither frees the preparation permit nor the execution lane.
          expect(unstartedCount()).toBe(beforeDispatch);
          expect(store.transitionReservation(reservation.claimToken, "DISPATCHING", "RUNNING")).toBeTrue();
          expect(unstartedCount()).toBe(beforeDispatch - 1);
          started.add(reservation.jobId);
          const environment = store.get(remote.id)!;
          const occupied = environment.running + environment.reserved + environment.unresolved;
          expect(occupied).toBeLessThanOrEqual(lanes);
          expect(environment.availableLanes).toBe(lanes - occupied);
        }
        claimAvailable();
      }

      // All configured execution lanes may overlap for one repository after preparation turns over.
      expect(started.size).toBe(lanes);
      expect(claimed.size).toBe(lanes);
      expect(peakUnstarted).toBe(DIRECT_HOST_PREPARATIONS);
      expect(store.get(remote.id)).toMatchObject({
        configuredLanes: lanes,
        laneLimit: lanes,
        onlineLanes: lanes,
        running: lanes,
        reserved: 0,
        unresolved: 0,
        availableLanes: 0,
      });
      expect(store.remotePreparations().repositoryIds).toEqual([]);
    });
  }
});

// Before #450 the fixed two-per-repository cap made a 10/20-lane single-repository
// burst peak at two unstarted preparations while most lanes stayed idle. Four
// permits are now shared fairly and borrowed work-conservingly on SSH hosts.
test("#450 competing repositories share the SSH preparation pool fairly across cycles", async () => {
  await withPreparationQueue(10, async ({ store, repositories, remote, enqueue }) => {
    for (let number = 1; number <= 6; number += 1) enqueue("a", number);
    for (let number = 1; number <= 6; number += 1) enqueue("b", number);
    const first = Array.from({ length: DIRECT_HOST_PREPARATIONS }, () => repositories.claimNextReviewJob()!);
    expect(first.every((job) => job.priority === 0)).toBeTrue();
    expect(first.map((job) => job.repositoryId)).toEqual(["acme/a", "acme/b", "acme/a", "acme/b"]);
    expect(first.map((job) => job.environmentId)).toEqual(
      Array.from({ length: DIRECT_HOST_PREPARATIONS }, () => remote.id),
    );
    for (const job of first) startPreparation(store, job.claimToken!);
    expect(store.get(remote.id)).toMatchObject({ running: DIRECT_HOST_PREPARATIONS, reserved: 0, availableLanes: 6 });
    // Turnover frees every preparation permit; the next wave rotates fairly again.
    const second = Array.from({ length: DIRECT_HOST_PREPARATIONS }, () => repositories.claimNextReviewJob()!);
    expect(second.map((job) => job.repositoryId)).toEqual(["acme/a", "acme/b", "acme/a", "acme/b"]);
    expect(
      store.listReservations(remote.id).filter((row) => row.state !== "RELEASED" && row.startedAt === null),
    ).toHaveLength(DIRECT_HOST_PREPARATIONS);
  });
});

test("#450 three repositories rotate preparation permits two-one-one", async () => {
  await withPreparationQueue(10, async ({ repositories, enqueue }) => {
    for (let number = 1; number <= 4; number += 1) enqueue("a", number);
    for (let number = 1; number <= 4; number += 1) enqueue("b", number);
    for (let number = 1; number <= 4; number += 1) enqueue("c", number);
    const claimed = Array.from({ length: DIRECT_HOST_PREPARATIONS }, () => repositories.claimNextReviewJob()!);
    expect(claimed.map((job) => job.repositoryId)).toEqual(["acme/a", "acme/b", "acme/c", "acme/a"]);
  });
});

test("#450 an exhausted repository lets the backlog borrow all four preparation permits", async () => {
  await withPreparationQueue(10, async ({ store, repositories, remote, enqueue }) => {
    for (let number = 1; number <= 8; number += 1) enqueue("busy", number);
    for (let number = 1; number <= 2; number += 1) enqueue("brief", number);
    const first = Array.from({ length: DIRECT_HOST_PREPARATIONS }, () => repositories.claimNextReviewJob()!);
    expect(first.map((job) => job.repositoryId)).toEqual(["acme/busy", "acme/brief", "acme/busy", "acme/brief"]);
    for (const job of first) startPreparation(store, job.claimToken!);
    const borrowed = Array.from({ length: DIRECT_HOST_PREPARATIONS }, () => repositories.claimNextReviewJob()!);
    expect(borrowed.every((job) => job.repositoryId === "acme/busy")).toBeTrue();
    expect(
      store.listReservations(remote.id).filter((row) => row.state !== "RELEASED" && row.startedAt === null),
    ).toHaveLength(DIRECT_HOST_PREPARATIONS);
  });
});

test("#450 a one-job competitor gets one permit and the backlog borrows the freed permit", async () => {
  await withPreparationQueue(10, async ({ store, repositories, remote, enqueue }) => {
    for (let number = 1; number <= 6; number += 1) enqueue("busy", number);
    enqueue("brief", 1);
    const first = Array.from({ length: DIRECT_HOST_PREPARATIONS }, () => repositories.claimNextReviewJob()!);
    expect(first.map((job) => job.repositoryId)).toEqual(["acme/busy", "acme/brief", "acme/busy", "acme/busy"]);
    const reserved = store.listReservations(remote.id).find((row) => row.state === "RESERVED")!;
    startPreparation(store, reserved.claimToken);
    const next = repositories.claimNextReviewJob();
    expect(next?.repositoryId).toBe("acme/busy");
    expect(
      store.listReservations(remote.id).filter((row) => row.state !== "RELEASED" && row.startedAt === null),
    ).toHaveLength(DIRECT_HOST_PREPARATIONS);
  });
});

test("#450 repository fairness outranks absolute priority between equal-occupancy repositories", async () => {
  await withPreparationQueue(10, async ({ database, repositories, enqueue }) => {
    const high = Array.from({ length: 4 }, (_, index) => enqueue("high", index + 1));
    const low = Array.from({ length: 4 }, (_, index) => enqueue("low", index + 1));
    for (const job of high) database.sqlite.query("UPDATE review_jobs SET priority = 10 WHERE id = ?").run(job.id);
    for (const job of low) database.sqlite.query("UPDATE review_jobs SET priority = -5 WHERE id = ?").run(job.id);
    const claimed = Array.from({ length: DIRECT_HOST_PREPARATIONS }, () => repositories.claimNextReviewJob()!);
    expect(claimed.map((job) => job.repositoryId)).toEqual(["acme/high", "acme/low", "acme/high", "acme/low"]);
  });
});

test("#450 a late competitor waits without preemption and is admitted on the next permit", async () => {
  await withPreparationQueue(10, async ({ store, repositories, remote, enqueue }) => {
    for (let number = 1; number <= 6; number += 1) enqueue("busy", number);
    const first = Array.from({ length: DIRECT_HOST_PREPARATIONS }, () => repositories.claimNextReviewJob()!);
    expect(first.every((job) => job.repositoryId === "acme/busy")).toBeTrue();
    const competitor = enqueue("brief", 1);
    expect(repositories.claimNextReviewJob()).toBeNull();
    const reserved = store.listReservations(remote.id).find((row) => row.state === "RESERVED")!;
    startPreparation(store, reserved.claimToken);
    expect(repositories.claimNextReviewJob()).toMatchObject({
      id: competitor.id,
      repositoryId: "acme/brief",
      environmentId: remote.id,
    });
    // The pool is full again: busy keeps its remaining permits, brief got one.
    expect(repositories.claimNextReviewJob()).toBeNull();
  });
});

test("#450 a late competitor on a four-lane host needs both a free permit and a free lane", async () => {
  await withPreparationQueue(4, async ({ store, repositories, remote, enqueue }) => {
    for (let number = 1; number <= 4; number += 1) enqueue("busy", number);
    const first = Array.from({ length: 4 }, () => repositories.claimNextReviewJob()!);
    expect(first.every((job) => job.repositoryId === "acme/busy")).toBeTrue();
    const competitor = enqueue("brief", 1);
    expect(repositories.claimNextReviewJob()).toBeNull();
    startPreparation(store, first[0]!.claimToken!);
    expect(store.get(remote.id)).toMatchObject({ running: 1, reserved: 3, availableLanes: 0 });
    // RUNNING frees a preparation permit but still occupies its execution lane.
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(store.transitionReservation(first[0]!.claimToken!, "RUNNING", "RESULT_ACCEPTED")).toBeTrue();
    expect(store.releaseReservation(first[0]!.claimToken!, "drained")).toBeTrue();
    expect(store.get(remote.id)).toMatchObject({ availableLanes: 1 });
    expect(repositories.claimNextReviewJob()).toMatchObject({
      id: competitor.id,
      repositoryId: "acme/brief",
      environmentId: remote.id,
    });
  });
});

test("#450 durable preparation rotation survives a database restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-fair-restart-"));
  const path = join(directory, "state.sqlite");
  let remoteId = "";
  try {
    let database = new ParangDatabase(path);
    try {
      const core = preparationQueueCore(database, 10);
      remoteId = core.remote.id;
      core.enqueue("alpha", 1);
      expect(core.repositories.claimNextReviewJob()).toMatchObject({
        repositoryId: "acme/alpha",
        environmentId: remoteId,
      });
      const beta = core.enqueue("beta", 1);
      database.sqlite.query("UPDATE review_jobs SET priority = 10 WHERE id = ?").run(beta.id);
      expect(core.repositories.claimNextReviewJob()).toMatchObject({
        repositoryId: "acme/beta",
        environmentId: remoteId,
      });
      const alphaNext = core.enqueue("alpha", 2);
      const betaNext = core.enqueue("beta", 2);
      database.sqlite.query("UPDATE review_jobs SET priority = 10 WHERE id = ?").run(betaNext.id);
      expect(alphaNext.pullRequestNumber).toBe(2);
    } finally {
      database.close();
    }
    database = new ParangDatabase(path);
    try {
      const resumed = preparationQueueCore(database, 10, remoteId);
      // alpha's reservation rowid is older than beta's; losing history would let
      // beta's higher priority win instead.
      expect(resumed.repositories.claimNextReviewJob()).toMatchObject({
        repositoryId: "acme/alpha",
        pullRequestNumber: 2,
        environmentId: remoteId,
      });
      expect(resumed.repositories.claimNextReviewJob()).toMatchObject({
        repositoryId: "acme/beta",
        pullRequestNumber: 2,
        environmentId: remoteId,
      });
    } finally {
      database.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("#450 configuration revisions apply to new reservations while existing preparations stay valid", async () => {
  await withPreparationQueue(10, async ({ store, repositories, remote, enqueue }) => {
    for (let number = 1; number <= 8; number += 1) enqueue("widget", number);
    const claims = Array.from({ length: DIRECT_HOST_PREPARATIONS }, () => repositories.claimNextReviewJob()!);
    expect(store.get(remote.id)).toMatchObject({ revision: remote.revision, reserved: 4, availableLanes: 6 });
    const first = store.update(remote.id, remote.revision, { laneLimit: 20 });
    expect(first).toMatchObject({
      revision: remote.revision + 1,
      laneLimit: 20,
      status: "ready",
      reserved: 4,
      availableLanes: 16,
    });
    expect(store.listReservations(remote.id).every((row) => row.configurationRevision === remote.revision)).toBeTrue();
    // Existing reservations still transition after the execution environment revision moved.
    startPreparation(store, claims[0]!.claimToken!);
    const refreshed = repositories.claimNextReviewJob();
    expect(refreshed).toMatchObject({ repositoryId: "acme/widget", environmentId: remote.id });
    expect(
      store.listReservations(remote.id).find((row) => row.claimToken === refreshed!.claimToken)?.configurationRevision,
    ).toBe(first.revision);
    const lowered = store.update(remote.id, first.revision, { laneLimit: 2 });
    expect(lowered).toMatchObject({ laneLimit: 2, status: "ready", availableLanes: 0 });
    expect(store.listReservations(remote.id).filter((row) => row.state !== "RELEASED")).toHaveLength(5);
    expect(repositories.claimNextReviewJob()).toBeNull();
    const zero = store.update(remote.id, lowered.revision, { laneLimit: 0 });
    expect(zero).toMatchObject({ laneLimit: 0, onlineLanes: 0, availableLanes: 0 });
    expect(repositories.claimNextReviewJob()).toBeNull();
    startPreparation(store, claims[1]!.claimToken!);
    const resumed = store.update(remote.id, zero.revision, { laneLimit: 20 });
    expect(resumed).toMatchObject({ laneLimit: 20, status: "ready", availableLanes: 15 });
    const next = repositories.claimNextReviewJob();
    expect(next).toMatchObject({ repositoryId: "acme/widget", environmentId: remote.id });
    expect(
      store.listReservations(remote.id).find((row) => row.claimToken === next!.claimToken)?.configurationRevision,
    ).toBe(resumed.revision);
    expect(store.listReservations(remote.id).filter((row) => row.state !== "RELEASED")).toHaveLength(6);
  });
});

test("#450 an invalid prestart retry on the least recently assigned repository does not stop the claim", async () => {
  await withPreparationQueue(10, async ({ database, store, repositories, remote, enqueue }) => {
    const stale = enqueue("stale", 1);
    const staleClaim = repositories.claimNextReviewJob()!;
    expect(staleClaim).toMatchObject({ id: stale.id, repositoryId: "acme/stale", environmentId: remote.id });
    const fresh = enqueue("fresh", 1);
    const freshClaim = repositories.claimNextReviewJob()!;
    expect(freshClaim).toMatchObject({ id: fresh.id, repositoryId: "acme/fresh", environmentId: remote.id });
    expect(store.releaseReservation(staleClaim.claimToken!, "not_dispatched")).toBeTrue();
    expect(store.releaseReservation(freshClaim.claimToken!, "not_dispatched")).toBeTrue();
    // stale's prior assignment is older than fresh's, so repository fairness
    // ranks stale first even though fresh has higher priority.
    database.sqlite
      .query(
        `UPDATE review_jobs SET state='QUEUED', started_at=NULL, finished_at=NULL, heartbeat_at=NULL,
          lease_expires_at=NULL, claim_token=NULL, error=NULL, completion_code='remote_not_started',
          retry_not_before=NULL, priority=-5, ci_fingerprint=? WHERE id=?`,
      )
      .run("f".repeat(64), stale.id);
    database.sqlite
      .query(
        `UPDATE review_jobs SET state='QUEUED', started_at=NULL, finished_at=NULL, heartbeat_at=NULL,
          lease_expires_at=NULL, claim_token=NULL, error=NULL, completion_code=NULL,
          retry_not_before=NULL, priority=10 WHERE id=?`,
      )
      .run(fresh.id);
    // The prestart receipt still carries the old CI fingerprint, so this queued
    // retry is cancelled as soon as it is evaluated.
    database.sqlite
      .query("INSERT INTO remote_prestart_admission_receipts VALUES (?, '{}', ?)")
      .run(staleClaim.claimToken!, new Date().toISOString());
    const claimed = repositories.claimNextReviewJob();
    expect(claimed).toMatchObject({ id: fresh.id, repositoryId: "acme/fresh", environmentId: remote.id });
    expect(database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id=?").get(stale.id)).toEqual({
      state: "CANCELLED",
      completion_code: "superseded_evidence_epoch",
    });
  });
});
