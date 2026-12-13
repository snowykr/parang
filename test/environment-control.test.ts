import { expect, test } from "bun:test";
import { createEnvironmentControls, executeEnvironmentOperation } from "../src/control/environments.js";
import { parseComputeEnvironmentMutation } from "../src/http/dashboard-environments.js";
import { ComputeEnvironmentStore } from "../src/storage/compute-environments.js";
import { ParangDatabase } from "../src/storage/database.js";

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
