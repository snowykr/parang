import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { type DashboardComputeEnvironment, projectComputeEnvironment } from "../src/http/dashboard-environments.js";
import {
  type ComputeEnvironmentObservation,
  ComputeEnvironmentStore,
  type PinnedHostKey,
} from "../src/storage/compute-environments.js";
import { ParangDatabase } from "../src/storage/database.js";
import { createDashboardApp } from "./fixtures/dashboard-app.js";

const HOUR = 3_600_000;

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

/** Server-side projections from the real store, so the browser sees exactly what the API would send. */
function serverSnapshots() {
  const database = new ParangDatabase(":memory:");
  try {
    const store = new ComputeEnvironmentStore(database);
    const later = new Date(Date.now() + HOUR).toISOString();
    // Disabled, idle Local whose executor really stopped heart-beating.
    const local = store.get("local")!;
    expect(store.recordObservation("local", observation(local.revision))).toBeTrue();
    store.update("local", local.revision, { enabled: false });
    const localLost = projectComputeEnvironment(store.get("local", later)!);
    // Disabled, idle SSH that the coordinator deliberately stopped watching.
    let remote = store.add({ label: "Linux", connection: { host: "worker" } });
    const key = hostKey();
    expect(store.recordHostKeyCandidate(remote.id, remote.revision, key)).toBeTrue();
    remote = store.approveHostKey(remote.id, remote.revision, key.fingerprint);
    expect(store.recordObservation(remote.id, observation(remote.revision))).toBeTrue();
    remote = store.update(remote.id, remote.revision, { enabled: false });
    const sshUnmonitored = projectComputeEnvironment(store.get(remote.id, later)!);
    // The same disabled, idle SSH with a fresh failed observation is a real outage report.
    expect(
      store.recordObservation(
        remote.id,
        observation(remote.revision, { status: "offline", ready: false, diagnostic: "Connection refused" }),
      ),
    ).toBeTrue();
    const sshObservedOffline = projectComputeEnvironment(store.get(remote.id)!);
    return { localLost, sshUnmonitored, sshObservedOffline };
  } finally {
    database.close();
  }
}

async function render(id: string, server: DashboardComputeEnvironment) {
  const app = await createDashboardApp();
  await app.click("[data-tab=repositories]");
  const row = app.preview.state.environments.find((worker) => worker.id === id)!;
  Reflect.deleteProperty(row, "probe");
  // Keep the fixture's identity and revision so only server-observed state changes.
  Object.assign(row, {
    ...server,
    id: row.id,
    label: row.label,
    revision: row.revision,
    connection: row.connection,
    pinnedHostKey: row.pinnedHostKey,
    hostKeyCandidate: null,
  });
  await app.client.refreshEnvironments(true);
  await app.settle();
  const card = app.document.querySelector<HTMLElement>(`.worker-card[data-worker-id="${id}"]`)!;
  return {
    state: card.querySelector(".worker-state")!.textContent,
    stamp: card.querySelector(".worker-stamp")!.textContent ?? "",
    diagnostic: card.querySelector(".worker-diagnostic")!.textContent ?? "",
  };
}

test("#057reg Settings keeps Runtime: Offline for a disabled idle Local whose heartbeat actually expired", async () => {
  const { localLost } = serverSnapshots();
  expect(localLost).toMatchObject({
    kind: "local",
    enabled: false,
    status: "offline",
    running: 0,
    reserved: 0,
    unresolved: 0,
    hasHeldWorktrees: false,
    diagnostic: "Executor heartbeat expired or configuration changed",
  });
  const card = await render("local", localLost);
  expect(card.state).toBe("Disabled");
  expect(card.stamp).toContain("Runtime: Offline");
  expect(card.diagnostic).toBe("Executor heartbeat expired or configuration changed");
});

test("#057reg Settings omits Runtime: Offline only for an SSH worker the server reports as deliberately unmonitored", async () => {
  const { sshUnmonitored } = serverSnapshots();
  expect(sshUnmonitored).toMatchObject({ kind: "ssh", enabled: false, status: "offline", hasHeldWorktrees: false });
  expect(sshUnmonitored.diagnostic ?? "").not.toMatch(/heartbeat/i);
  const card = await render("remote-gpu", sshUnmonitored);
  expect(card.state).toBe("Disabled");
  expect(card.stamp).not.toContain("Runtime:");
  expect(`${card.stamp} ${card.diagnostic}`).not.toMatch(/heartbeat/i);
});

test("#057reg Settings keeps Runtime: Offline for a disabled idle SSH worker with a fresh failed observation", async () => {
  const { sshObservedOffline } = serverSnapshots();
  expect(sshObservedOffline).toMatchObject({
    kind: "ssh",
    enabled: false,
    status: "offline",
    hasHeldWorktrees: false,
    diagnostic: "Connection refused",
  });
  const card = await render("remote-gpu", sshObservedOffline);
  expect(card.state).toBe("Disabled");
  expect(card.stamp).toContain("Runtime: Offline");
  expect(card.diagnostic).toBe("Connection refused");
});
