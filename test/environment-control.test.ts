import { expect, test } from "bun:test";
import { createEnvironmentControls, executeEnvironmentOperation } from "../src/control/environments.js";
import { ComputeEnvironmentStore } from "../src/storage/compute-environments.js";
import { ParangDatabase } from "../src/storage/database.js";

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
