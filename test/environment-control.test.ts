import { expect, test } from "bun:test";
import { createEnvironmentControls, executeEnvironmentOperation } from "../src/control/environments.js";
import { createDashboardHandler } from "../src/http/dashboard.js";
import {
  type DashboardComputeEnvironment,
  parseComputeEnvironmentMutation,
  projectComputeEnvironmentList,
} from "../src/http/dashboard-environments.js";
import { ComputeEnvironmentStore } from "../src/storage/compute-environments.js";
import { ParangDatabase } from "../src/storage/database.js";
import { emptyDashboardStatus } from "./fixtures/dashboard-ui.js";

const auth = `Basic ${Buffer.from("operator:secret").toString("base64")}`;
function holdWorktree(
  database: ParangDatabase,
  environment: { readonly id: string; readonly revision: number },
  configuration: unknown,
  custodyId: string,
): void {
  const at = new Date().toISOString();
  database.sqlite
    .query(`INSERT INTO remote_worktree_custody(custody_id,environment_id,configuration_revision,configuration_json,workspace_root,checkout_name,attempt_id,claim_token,descriptor_digest,marker_digest,state,created_at,updated_at)
    VALUES (?,?,?,?,'/private/held-root','held-checkout-name',?,'secret-claim-token',?,?,'HELD',?,?)`)
    .run(
      custodyId,
      environment.id,
      environment.revision,
      JSON.stringify(configuration),
      `attempt-${custodyId}`,
      "d".repeat(64),
      "a".repeat(64),
      at,
      at,
    );
}

test("dashboard and CLI controls reject relative SSH entrypoints without adding or sparsely updating registry state", async () => {
  const db = new ParangDatabase(":memory:");
  try {
    const store = new ComputeEnvironmentStore(db);
    const controls = createEnvironmentControls(store);
    const row = store.add({
      label: "Explicit",
      connection: { host: "review-host", user: "runner", entrypoint: "/opt/review tool/parang" },
    });
    const before = db.sqlite.query("SELECT * FROM compute_environments ORDER BY id").all();
    const changes = db.sqlite.query("SELECT total_changes() AS changes").get();
    const input = { label: "Invalid", connection: { host: "review-host", entrypoint: "parang" } };
    const update = {
      id: row.id,
      expectedRevision: row.revision,
      patch: { label: "Must not change", connection: { entrypoint: "parang" } },
    };
    const usage = { code: "USAGE", message: "Unsafe entrypoint" };
    for (const mutation of [
      { action: "add", input },
      { action: "update", ...update },
    ]) {
      await expect(
        Promise.resolve().then(() => controls.mutateComputeEnvironment(parseComputeEnvironmentMutation(mutation))),
      ).rejects.toMatchObject(usage);
      expect(db.sqlite.query("SELECT * FROM compute_environments ORDER BY id").all()).toEqual(before);
      expect(db.sqlite.query("SELECT total_changes() AS changes").get()).toEqual(changes);
    }
    await expect(executeEnvironmentOperation(controls, "env.add", input)).rejects.toMatchObject(usage);
    await expect(executeEnvironmentOperation(controls, "env.update", update)).rejects.toMatchObject(usage);
    expect(db.sqlite.query("SELECT * FROM compute_environments ORDER BY id").all()).toEqual(before);
    expect(db.sqlite.query("SELECT total_changes() AS changes").get()).toEqual(changes);

    await executeEnvironmentOperation(controls, "env.update", {
      ...update,
      patch: { connection: { entrypoint: null } },
    });
    expect(store.get(row.id)).toMatchObject({
      label: row.label,
      revision: row.revision + 1,
      connection: { host: "review-host", user: "runner" },
    });
    expect(store.get(row.id)?.connection).not.toHaveProperty("entrypoint");
    await executeEnvironmentOperation(controls, "env.add", {
      label: "Discover",
      connection: { host: "review-host" },
    });
    await executeEnvironmentOperation(controls, "env.update", {
      id: row.id,
      expectedRevision: row.revision + 1,
      patch: { connection: { entrypoint: "/opt/리뷰 tool/parang" } },
    });
    expect(store.get(row.id)?.connection).toEqual({
      host: "review-host",
      user: "runner",
      entrypoint: "/opt/리뷰 tool/parang",
    });
  } finally {
    db.close();
  }
});

test("dashboard environment reads and writes expose only the held-worktree boolean and keep busy distinct from stale", async () => {
  const db = new ParangDatabase(":memory:");
  try {
    const store = new ComputeEnvironmentStore(db);
    const controls = createEnvironmentControls(store);
    const dashboard = createDashboardHandler({
      auth: { username: "operator", password: "secret" },
      controls: {
        status: () => emptyDashboardStatus,
        setPriority: () => "updated",
        cancel: async () => "cancelled",
        dismissMerged: () => "dismissed",
        ...controls,
      },
    });
    const url = "http://localhost/dashboard/api/environments";
    const read = async () => {
      const response = await dashboard(new Request(url, { headers: { authorization: auth } }));
      expect(response.status).toBe(200);
      const text = await response.text();
      for (const secret of ["/private/held-root", "held-checkout-name", "secret-claim-token", "attempt-"])
        expect(text).not.toContain(secret);
      return (JSON.parse(text) as { environments: Array<Record<string, unknown>> }).environments;
    };
    const post = async (body: unknown) => {
      const response = await dashboard(
        new Request(url, {
          method: "POST",
          headers: { authorization: auth, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };
    const idle = store.add({ label: "Idle", connection: { host: "idle-worker" } });
    const held = store.add({ label: "Held", connection: { host: "held-worker" } });
    holdWorktree(db, held, { connection: held.connection, pinnedHostKey: held.pinnedHostKey }, "held");
    holdWorktree(db, store.get("local")!, { connection: null, pinnedHostKey: null }, "local");

    const rows = await read();
    expect(rows.map((row) => [row.id, row.kind, row.hasHeldWorktrees])).toEqual([
      ["local", "local", true],
      ...[
        [idle.id, "ssh", false],
        [held.id, "ssh", true],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ]);
    for (const row of rows) {
      expect(typeof row.hasHeldWorktrees).toBe("boolean");
      expect(row).toMatchObject({ running: 0, reserved: 0, unresolved: 0 });
      expect(Object.keys(row).filter((key) => /custody|worktree|checkout|occupied/i.test(key))).toEqual([
        "hasHeldWorktrees",
      ]);
    }

    const saved = await post({
      action: "update",
      id: held.id,
      expectedRevision: held.revision,
      patch: { priority: 4 },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.environment).toMatchObject({ id: held.id, priority: 4, hasHeldWorktrees: true });
    expect(JSON.stringify(saved.body)).not.toContain("/private/held-root");
    const current = { id: held.id, expectedRevision: held.revision + 1 };
    expect(await post({ action: "remove", ...current })).toEqual({
      status: 409,
      body: {
        code: "environment_busy",
        error:
          "Worker has active, unresolved, or held worktree custody. Drain and reconcile it before removal or connection changes.",
      },
    });
    expect(await post({ action: "remove", id: held.id, expectedRevision: held.revision })).toEqual({
      status: 409,
      body: {
        code: "environment_conflict",
        error: "Worker settings changed. Reload saved settings before editing.",
      },
    });
    expect((await post({ action: "remove", id: "local", expectedRevision: 1 })).status).toBe(400);
    await expect(
      executeEnvironmentOperation(controls, "env.remove", { id: "local", expectedRevision: 1 }),
    ).rejects.toMatchObject({ code: "USAGE" });
    expect(await executeEnvironmentOperation(controls, "env.show", { id: "local" })).toMatchObject({
      hasHeldWorktrees: true,
    });

    // An enabled idle worker is removable without a separate disable step.
    expect(store.get(idle.id)?.enabled).toBe(true);
    expect(await post({ action: "remove", id: idle.id, expectedRevision: idle.revision })).toEqual({
      status: 200,
      body: { status: "removed" },
    });
    db.sqlite.exec("UPDATE remote_worktree_custody SET state='RECLAIMED' WHERE custody_id='held'");
    expect((await read()).find((row) => row.id === held.id)?.hasHeldWorktrees).toBe(false);
    expect(await post({ action: "remove", ...current })).toEqual({ status: 200, body: { status: "removed" } });
    expect((await read()).map((row) => row.id)).toEqual(["local"]);
  } finally {
    db.close();
  }
});

test("the environment list allowlist forwards hasHeldWorktrees verbatim for every worker kind", () => {
  const base = {
    enabled: true,
    laneLimit: 2,
    priority: 0,
    revision: 1,
    pinnedHostKey: null,
    hostKeyCandidate: null,
    configuredLanes: 2,
    onlineLanes: 0,
    availableLanes: 0,
    running: 0,
    reserved: 0,
    unresolved: 0,
    status: "offline",
    lastContact: null,
    diagnostic: null,
    effectiveExecutionMode: null,
    effectiveWslDistribution: null,
  } as const;
  const projected = projectComputeEnvironmentList({
    environments: [
      { ...base, id: "ssh-b", label: "B", kind: "ssh", connection: { host: "b" }, hasHeldWorktrees: false },
      { ...base, id: "ssh-a", label: "A", kind: "ssh", connection: { host: "a" }, hasHeldWorktrees: true },
      { ...base, id: "local", label: "Local", kind: "local", connection: null, hasHeldWorktrees: true },
    ] satisfies DashboardComputeEnvironment[],
    admissionHold: { held: false, reasons: [] },
  });
  expect(projected.environments.map((row) => [row.id, row.hasHeldWorktrees])).toEqual([
    ["local", true],
    ["ssh-a", true],
    ["ssh-b", false],
  ]);
});

test("SSH probe requests return their generation and reject stale revisions", async () => {
  const db = new ParangDatabase(":memory:");
  try {
    const store = new ComputeEnvironmentStore(db);
    const controls = createEnvironmentControls(store);
    const row = store.add({ label: "test", connection: { host: "review-host" } });
    const first = await executeEnvironmentOperation(controls, "env.test", {
      id: row.id,
      expectedRevision: row.revision,
    });
    expect(first).toEqual({ status: "requested", probeGeneration: 1, probeRevision: row.revision });
    const second = await executeEnvironmentOperation(controls, "env.retry", {
      id: row.id,
      expectedRevision: row.revision,
    });
    expect(second).toEqual({ status: "requested", probeGeneration: 2, probeRevision: row.revision });
    await expect(
      executeEnvironmentOperation(controls, "env.test", { id: row.id, expectedRevision: row.revision + 1 }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  } finally {
    db.close();
  }
});

test("headless partial SSH edits preserve omitted fields; a stale clear cannot erase another operator's change", async () => {
  const db = new ParangDatabase(":memory:");
  try {
    const store = new ComputeEnvironmentStore(db);
    const controls = createEnvironmentControls(store);
    const row = store.add({ label: "test", connection: { host: "review-host", user: "runner", port: 22 } });
    const update = (revision: number, connection: Record<string, unknown>) =>
      executeEnvironmentOperation(controls, "env.update", {
        id: row.id,
        expectedRevision: revision,
        patch: { connection },
      });
    await update(row.revision, { port: 2222 });
    expect(store.get(row.id)?.connection).toEqual({ host: "review-host", user: "runner", port: 2222 });
    await expect(update(row.revision, { user: null })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(store.get(row.id)?.connection?.user).toBe("runner");
    await update(row.revision + 1, { user: null });
    expect(store.get(row.id)?.connection).toEqual({ host: "review-host", port: 2222 });
    await expect(update(row.revision + 2, { host: null })).rejects.toMatchObject({ code: "USAGE" });
    expect(store.get(row.id)?.revision).toBe(row.revision + 2);
  } finally {
    db.close();
  }
});
