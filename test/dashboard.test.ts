import type { SQLQueryBindings } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDashboardControls, createReviewIngress } from "../src/cli/daemon/run.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { createProductionRepositoryCliApi } from "../src/cli/repository-api.js";
import type { RepositoryConfig } from "../src/config/types.js";
import { createEnvironmentControls, executeEnvironmentOperation } from "../src/control/environments.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { createDashboardHandler, type DashboardControl } from "../src/http/dashboard.js";
import { parseComputeEnvironmentMutation } from "../src/http/dashboard-environments.js";
import { dashboardStyles } from "../src/http/dashboard-styles.js";
import { GitHubReviewTargetError } from "../src/ingress/github.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { ComputeEnvironmentStore } from "../src/storage/compute-environments.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  type DashboardCard,
  type DashboardQueuedGate,
  makeDescriptionSnapshotKey,
  publicationActionKeyV2,
  publicationBodyDigestV2,
  publicationMarkerV2,
  UnresolvedPostSettleError,
} from "../src/storage/repository-types.js";
import { markLocalReady, setLocalLaneLimit } from "./fixtures/compute-environment.js";
import { createDashboardApp, createFakeClock, type DashboardApp, type FakeClock } from "./fixtures/dashboard-app.js";
import { createDashboardHistoryMock, createDashboardPreview, emptyDashboardStatus } from "./fixtures/dashboard-ui.js";
import { deferClaimedReview, recordCurrentCiSnapshot, seedRepositories } from "./fixtures/repositories.js";

const auth = `Basic ${Buffer.from("operator:secret").toString("base64")}`;
test("requeue lookup distinguishes absent operation from invalid, unauthorized and failed reads", async () => {
  const calls: string[] = [];
  const dashboard = handler({
    getEnvironmentRequeue(id) {
      calls.push(id);
      if (id === "broken") throw new Error("private diagnostic");
      return null;
    },
  });
  const get = (query: string, headers: HeadersInit = { authorization: auth }) =>
    dashboard(new Request(`http://localhost/dashboard/api/environment-requeue?${query}`, { headers }));
  expect((await get("operationId=missing", {})).status).toBe(401);
  expect((await get("operationId=missing", { authorization: auth, origin: "https://example.org" })).status).toBe(403);
  for (const query of ["operationId=", "operationId=x&operationId=y", "operationId=x&environmentId=local"]) {
    expect((await get(query)).status).toBe(400);
  }
  const missing = await get("operationId=missing");
  expect(missing.status).toBe(200);
  expect(await missing.json()).toEqual({ operation: null });
  const failed = await get("operationId=broken");
  expect(failed.status).toBe(503);
  expect(await failed.json()).toEqual({ error: "Unable to read requeue operation" });
  expect(calls).toEqual(["missing", "broken"]);
});

const reviewDescriptionIdentity = {
  observedDescriptionDigest: "d".repeat(64),
  projectionDigest: "e".repeat(64),
} as const;
const passingCiProof = {
  ciEvaluatorVersion: 1 as const,
  rollupState: "SUCCESS" as const,
  ciPolicyResult: "SATISFIED" as const,
};
const reviewJobIdentity = (baseSha: string, repository: RepositoryConfig & { githubHost?: string }) => ({
  baseSha,
  reviewConfigId: policyReviewConfigId(repository, repository.githubHost ?? "github.com"),
  policyDigest: gjcReviewPolicyDigest(),
  ...reviewDescriptionIdentity,
  ...passingCiProof,
});
function handler(overrides: Partial<DashboardControl> = {}, repositoryHost = "github.com") {
  const controls: DashboardControl = {
    status: () => ({
      cards: [
        {
          kind: "QUEUED",
          lane: "Queued",
          gate: { kind: "CI_RUNNING", tag: "CI RUNNING", copy: "Waiting for CI checks to finish." },
          ciObservation: { status: "PENDING", running: false, requirePassedCi: true, policyCurrent: true },
          tag: "CI RUNNING",
          copy: "Waiting for CI checks to finish.",
          repositoryId: "repo",
          pullRequestNumber: 7,
          pullRequestUrl: "https://github.com/acme/widget/pull/7",
          headSha: "a".repeat(40),
          cancellable: false,
        },
      ],
      jobs: [],
      waitingForCi: [
        {
          repositoryId: "repo",
          pullRequestNumber: 7,
          pullRequestUrl: "https://github.com/acme/widget/pull/7",
          headSha: "a".repeat(40),
          status: "PENDING",
        },
      ],
      completedReviews: [],
      queueDepth: 0,
      reviewActivity: emptyDashboardStatus.reviewActivity,
    }),
    setPriority: () => "updated",
    cancel: async () => "cancelled",
    dismissMerged: () => "dismissed",
    dismissCompleted: () => "dismissed",
    ...overrides,
  };
  return createDashboardHandler({
    auth: { username: "operator", password: "secret" },
    repositoryHost,
    controls,
  });
}

test("environment controls are authenticated, origin-checked, read-only on GET, and revision fenced", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const store = new ComputeEnvironmentStore(database);
    const controls = createEnvironmentControls(store);
    let writes = 0;
    const dashboard = handler({
      ...controls,
      mutateComputeEnvironment: (mutation) => {
        writes++;
        return controls.mutateComputeEnvironment(mutation);
      },
    });
    const url = "http://localhost/dashboard/api/environments";
    const read = () => dashboard(new Request(url, { headers: { authorization: auth } }));
    const post = (body: unknown, headers: Record<string, string> = {}) =>
      dashboard(
        new Request(url, {
          method: "POST",
          headers: { authorization: auth, "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        }),
      );
    const revision = store.get("local")!.revision;
    const edit = { action: "update", id: "local", expectedRevision: revision, patch: { laneLimit: 10 } };
    expect((await dashboard(new Request(url))).status).toBe(401);
    expect((await post(edit, { origin: "https://evil.test" })).status).toBe(403);
    expect((await post(edit, { "content-type": "text/plain" })).status).toBe(400);
    expect((await dashboard(new Request(url, { method: "DELETE", headers: { authorization: auth } }))).status).toBe(
      405,
    );
    const initial = await (await read()).json();
    expect(initial.environments[0]).toMatchObject({
      id: "local",
      configuredLanes: 3,
      onlineLanes: 0,
      availableLanes: 0,
      status: "offline",
    });
    expect(writes).toBe(0);
    expect(store.get("local")!.revision).toBe(revision);
    expect((await post(edit)).status).toBe(200);
    const savedRevision = store.get("local")!.revision;
    expect(savedRevision).toBeGreaterThan(revision);
    const drain = { ...edit, patch: { laneLimit: 0 } };
    const conflict = await post(drain);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ code: "environment_conflict" });
    expect((await (await read()).json()).environments[0]).toMatchObject({
      label: initial.environments[0].label,
      enabled: initial.environments[0].enabled,
      priority: initial.environments[0].priority,
      laneLimit: 10,
      configuredLanes: 10,
      onlineLanes: 0,
      revision: savedRevision,
    });
    expect((await post({ ...drain, expectedRevision: savedRevision })).status).toBe(200);
    expect((await (await read()).json()).environments[0]).toMatchObject({
      laneLimit: 0,
      configuredLanes: 0,
      onlineLanes: 0,
    });
    expect(writes).toBe(3);
  } finally {
    database.close();
  }
});

test("shared environment controls distinguish held remote custody from a stale revision", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const store = new ComputeEnvironmentStore(database);
    const controls = createEnvironmentControls(store);
    const dashboard = handler(controls);
    const original = store.add({ label: "Remote", connection: { host: "private-worker" } });
    const worker = store.update(original.id, original.revision, { laneLimit: 0 });
    const at = new Date().toISOString();
    database.sqlite
      .query(`INSERT INTO remote_worktree_custody(custody_id,environment_id,configuration_revision,configuration_json,workspace_root,checkout_name,attempt_id,claim_token,descriptor_digest,marker_digest,state,created_at,updated_at)
      VALUES ('custody',?,?,?,'/private/work','checkout','attempt','claim',?,?,'HELD',?,?)`)
      .run(
        worker.id,
        worker.revision,
        JSON.stringify({ connection: worker.connection, pinnedHostKey: worker.pinnedHostKey }),
        "d".repeat(64),
        "a".repeat(64),
        at,
        at,
      );
    const post = (body: unknown) =>
      dashboard(
        new Request("http://localhost/dashboard/api/environments", {
          method: "POST",
          headers: { authorization: auth, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    const currentTarget = { id: worker.id, expectedRevision: worker.revision };
    const staleTarget = { ...currentTarget, expectedRevision: original.revision };
    const stale = await post({ action: "remove", ...staleTarget });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({
      code: "environment_conflict",
      error: "Worker settings changed. Reload saved settings before editing.",
    });
    for (const mutation of [
      { action: "remove", ...currentTarget },
      { action: "update", ...currentTarget, patch: { connection: { host: "replacement" } } },
    ]) {
      const busy = await post(mutation);
      expect(busy.status).toBe(409);
      expect(await busy.json()).toEqual({
        code: "environment_busy",
        error:
          "Worker has active, unresolved, or held worktree custody. Drain and reconcile it before removal or connection changes.",
      });
    }
    await expect(executeEnvironmentOperation(controls, "env.remove", staleTarget)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await expect(executeEnvironmentOperation(controls, "env.remove", currentTarget)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(store.get(worker.id)).toMatchObject({ revision: worker.revision, connection: worker.connection });
  } finally {
    database.close();
  }
});

test("environment parser rejects malformed, injected, legacy and unknown settings without a write", async () => {
  const valid = { action: "add", input: { label: "Build", laneLimit: 3, priority: 0, connection: { host: "worker" } } };
  const invalid = [
    null,
    [],
    {},
    { ...valid, extra: true },
    { ...valid, input: { ...valid.input, shell: "id" } },
    ...[-1, 33, 0.5, "3", null].map((laneLimit) => ({ ...valid, input: { ...valid.input, laneLimit } })),
    ...[-101, 101, 0.5].map((priority) => ({ ...valid, input: { ...valid.input, priority } })),
    ...["-oProxyCommand=evil", "worker host", "host\ncommand", "host;id"].map((host) => ({
      ...valid,
      input: { ...valid.input, connection: { host } },
    })),
    { ...valid, input: { ...valid.input, connection: { host: "worker", workspaceRoot: "/cache/../etc" } } },
    { ...valid, input: { ...valid.input, connection: { host: "worker", identityFile: "/secret" } } },
    { ...valid, input: { ...valid.input, connection: { host: "worker", user: null } } },
    { action: "update", id: "remote", expectedRevision: 1, patch: { connection: { host: null } } },
    { action: "remove", id: "local", expectedRevision: 1 },
    { action: "update", id: "local", expectedRevision: 0, patch: { laneLimit: 0 } },
    {
      action: "approve-host-key",
      id: "remote",
      expectedRevision: 1,
      fingerprint: `SHA256:${"a".repeat(43)}`,
      publicKey: "browser supplied",
    },
  ];
  let writes = 0;
  const dashboard = handler({
    mutateComputeEnvironment: () => {
      writes++;
      return { status: "saved" };
    },
  });
  for (const body of invalid) {
    const response = await dashboard(
      new Request("http://localhost/dashboard/api/environments", {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    expect(response.status).toBe(400);
  }
  expect(writes).toBe(0);
  expect(
    parseComputeEnvironmentMutation({
      action: "update",
      id: "remote",
      expectedRevision: 2,
      patch: { connection: { port: 2222 } },
    }),
  ).toMatchObject({ patch: { connection: { port: 2222 } } });
  expect(
    parseComputeEnvironmentMutation({
      action: "update",
      id: "remote",
      expectedRevision: 2,
      patch: { connection: { user: null } },
    }),
  ).toMatchObject({ patch: { connection: { user: null } } });
  expect(
    parseComputeEnvironmentMutation({
      ...valid,
      input: {
        ...valid.input,
        connection: { host: "worker", workspaceRoot: "/home/리뷰 workers", wslDistribution: "Ubuntu 리뷰" },
      },
    }),
  ).toMatchObject({ action: "add" });
});

test("environment projection withholds keys, authority and noisy errors", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const store = new ComputeEnvironmentStore(database);
    const row = {
      ...store.get("local")!,
      pinnedHostKey: { fingerprint: "SHA256:pinned", publicKey: "ssh-key secret" },
      hostKeyCandidate: { fingerprint: "SHA256:candidate", publicKey: "candidate bytes" },
      diagnostic: "Provider sk-provider-secret unavailable",
      journal: "private journal",
      claimToken: "secret claim",
      probe: {
        generation: 3,
        kind: "test" as const,
        requestedAt: "2026-01-01T00:00:00.000Z",
        state: "failed" as const,
        output: "private probe output",
      },
    };
    const dashboard = handler({
      listComputeEnvironments: () => ({ environments: [row], admissionHold: { held: true, reasons: ["update"] } }),
      mutateComputeEnvironment: () => ({ status: "updated", environment: row, rawOutput: "private stdout" }),
    });
    const response = await dashboard(
      new Request("http://localhost/dashboard/api/environments", { headers: { authorization: auth } }),
    );
    const text = await response.text();
    for (const secret of ["ssh-key secret", "candidate bytes", "private journal", "secret claim", "sk-provider-secret"])
      expect(text).not.toContain(secret);
    const { output: _output, ...probe } = row.probe;
    expect(JSON.parse(text).environments[0].probe).toEqual(probe);
    expect(JSON.parse(text).environments[0]).toMatchObject({
      pinnedHostKey: { fingerprint: "SHA256:pinned" },
      hostKeyCandidate: { fingerprint: "SHA256:candidate" },
      diagnostic: "Provider [REDACTED] unavailable",
    });
    const mutation = await dashboard(
      new Request("http://localhost/dashboard/api/environments", {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify({ action: "update", id: "local", expectedRevision: 1, patch: { laneLimit: 0 } }),
      }),
    );
    expect(await mutation.text()).not.toContain("private stdout");
  } finally {
    database.close();
  }
});

test("dashboard exposes one capacity editor in Settings with stable focus navigation", async () => {
  const page = await (
    await handler()(new Request("http://localhost/dashboard", { headers: { authorization: auth } }))
  ).text();
  expect(page).not.toContain('id="concurrency"');
  expect(page).not.toContain('id="save-concurrency"');
  expect(page).toContain('id="environment-summary"');
  expect(page).toContain('href="#repositories/review-compute-environments"');
  expect(page.indexOf('id="review-compute-environments"')).toBeGreaterThan(page.indexOf('id="repositories"'));
  expect(page).toContain('id="review-compute-environments"');
  const script = Array.from(page.matchAll(/<script>([\s\S]*?)<\/script>/g))
    .map((match) => match[1]!)
    .sort((left, right) => right.length - left.length)[0]!;
  new Function(script);
  const start = script.indexOf("function manageWorkers()"),
    end = script.indexOf("$('manage-workers').onclick", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const effects: unknown[] = [];
  const manage = new Function(
    "selectTab",
    "history",
    "jumpSettings",
    `${script.slice(start, end)};return manageWorkers;`,
  )(
    (name: string) => effects.push(name),
    { replaceState: (_: unknown, __: string, hash: string) => effects.push(hash) },
    (id: string) => effects.push(id),
  ) as () => void;
  manage();
  expect(effects).toEqual(["#repositories/review-compute-environments", "repositories", "review-compute-environments"]);
});
test("dashboard requires Basic authentication for HTML and API", async () => {
  const dashboard = handler();
  expect((await dashboard(new Request("http://localhost/dashboard"))).status).toBe(401);
  const page = await dashboard(new Request("http://localhost/dashboard", { headers: { authorization: auth } }));
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("renderTypedCard");
  expect(
    (await dashboard(new Request("http://localhost/dashboard/api/status", { headers: { authorization: auth } })))
      .status,
  ).toBe(200);
});

test("dashboard starts with navigation and renders only metric titles and values", async () => {
  const page = await (
    await handler()(new Request("http://localhost/dashboard", { headers: { authorization: auth } }))
  ).text();
  expect(page).toContain('<body>\n<header class="topbar">');
  expect(page).toContain('<nav class="tabs" aria-label="Dashboard sections" role="tablist">');
  expect(page).toContain('data-theme="parang-dark"');
  expect(page).toContain('id="appearance-light"');
  expect(page).toContain('id="appearance-dark"');
  expect(page).toContain('id="repository-list"');
  const titles: string[] = [];
  const values: { id: string | null; text: string }[] = [];
  let metricCount = 0;
  let noteCount = 0;
  const rewriter = new HTMLRewriter()
    .on(".metrics > .metric", { element: () => void metricCount++ })
    .on(".metrics .metric-label", {
      text: (text) => {
        if (text.text) titles.push(text.text);
      },
    })
    .on(".metrics .metric-value", {
      element: (element) => void values.push({ id: element.getAttribute("id"), text: "" }),
      text: (text) => {
        values[values.length - 1]!.text += text.text;
      },
    })
    .on(".metrics .metric-note", { element: () => void noteCount++ });
  await rewriter.transform(new Response(page)).text();
  expect(metricCount).toBe(4);
  expect(noteCount).toBe(0);
  expect(titles).toEqual(["Active reviews", "Queued", "Completed", "Inactive"]);
  expect(values).toEqual([
    { id: "metric-active", text: "—" },
    { id: "metric-queued", text: "—" },
    { id: "metric-completed", text: "—" },
    { id: "metric-inactive", text: "—" },
  ]);
  expect(page).toContain(".metric-note{color:var(--faint);font-size:12px;margin-top:4px}");
  expect(page).toContain("retryAt.className = 'metric-note'");
});
test("dashboard uses visible filter dialog labels and the three-to-two-to-one policy grid", async () => {
  const app = await createDashboardApp();
  expect(app.document.querySelector(".board-controls")).toBeNull();
  expect(app.document.querySelector("#board-show")).toBeNull();
  await app.openBoardFilter();
  const dialog = app.document.querySelector("#board-filter-dialog")!;
  const labels = [...dialog.querySelectorAll(".filter-field-label, .filter-field legend")];
  expect(labels.map((label) => label.textContent)).toEqual(["Sort", "Repositories"]);
  expect(labels.every((label) => !label.classList.contains("sr-only"))).toBe(true);
  expect(dialog.textContent).not.toContain("Show");
  await app.cancelFilter();
  expect(dashboardStyles).toContain(".form-grid,.policy-grid{");
  expect(dashboardStyles).toContain("grid-template-columns:repeat(auto-fit,minmax(min(100%,max(245px,");
  expect(dashboardStyles).toContain(".card-identity{min-width:0;flex:1}");
  expect(dashboardStyles).not.toContain(".execution-table .card-identity{flex:0 1 auto}");
  expect(dashboardStyles).toContain(
    ".card-state{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:9px}",
  );
  expect(dashboardStyles).toContain(".card-identity:has(> .author) + .card-state{margin-top:4px}");
  expect(dashboardStyles).not.toMatch(/\.pr-link svg|\.pr-link\{[^}]*gap:/);
  expect(dashboardStyles).toContain("details > summary{min-height:44px}");
  expect(dashboardStyles).toContain(".policy-grid .ui-switch{min-height:44px}");
  expect(dashboardStyles).not.toContain(".table-wrap");
});
test("Settings renders repository controls and discovery errors without queue counters", async () => {
  const app = await createDashboardApp();
  await app.click("[data-tab=repositories]");
  const cards = [...app.document.querySelectorAll(".repo-card")];
  expect(cards).toHaveLength(3);
  const cli = cards.find((card) => card.textContent?.includes("acme/cli"));
  expect(cli?.textContent).toContain("1 warning");
  expect(cli?.querySelector(".error")?.textContent).toContain("rate limited");
  expect(app.document.querySelector("#repository-list table")).toBeNull();
  expect(app.document.querySelector("#repositories")?.textContent).not.toContain("Queued");
  const first = cards[0] as HTMLDetailsElement;
  first.open = true;
  for (const label of [
    "Automatic reviews",
    "Require passed CI",
    "Webhook",
    "Auto self-review",
    "PR notices",
    "CI source",
    "Required checks",
    "Remove",
  ])
    expect(first.textContent).toContain(label);
  const switches = [...first.querySelectorAll<HTMLInputElement>('input[type="checkbox"][role="switch"]')];
  expect(switches.map((input) => input.getAttribute("aria-label"))).toEqual([
    "Managed for acme/api",
    "Automatic reviews for acme/api",
    "Require passed CI for acme/api",
    "Webhook for acme/api",
    "Auto self-review for acme/api",
    "PR notices for acme/api",
  ]);
  const managed = switches[0]!;
  const automatic = switches[1]!;
  expect(managed.getAttribute("aria-disabled")).toBe("false");
  expect(managed.checked).toBe(true);
  expect(automatic.checked).toBe(true);
  managed.checked = false;
  managed.dispatchEvent(new app.window.Event("change", { bubbles: true }));
  await app.settle();
  expect(managed.checked).toBe(false);
  expect(automatic.checked).toBe(true);
  const repository = app.preview.state.repositories.find((item) => item.id === "repo-acme-api")!;
  expect(repository.managed).toBe(false);
  expect(repository.enabled).toBe(true);
  expect(app.requests).toContain("POST /dashboard/api/repositories/management");
  expect(first.querySelectorAll("select")).toHaveLength(1);
  expect(first.querySelectorAll("textarea")).toHaveLength(1);
});
test("Settings retains the repositories panel, hash and navigation behavior", async () => {
  const app = await createDashboardApp();
  const tab = (name: string) => app.document.querySelector<HTMLElement>(`[data-tab="${name}"]`)!;
  const panel = (name: string) => app.document.querySelector<HTMLElement>(`[data-panel="${name}"]`)!;
  expect([...app.document.querySelectorAll(".tab")].map((node) => node.textContent)).toEqual([
    "Overview",
    "Reviews",
    "Settings",
  ]);
  await app.click("[data-tab=repositories]");
  expect(tab("repositories").getAttribute("aria-selected")).toBe("true");
  expect(panel("repositories").classList.contains("active")).toBe(true);
  expect(app.location.hash).toBe("#repositories");
  expect(app.document.querySelector("#repositories.settings-section")).not.toBeNull();
  await app.click("[data-tab=reviews]");
  expect(panel("reviews").classList.contains("active")).toBe(true);
  expect(panel("repositories").classList.contains("active")).toBe(false);
  expect(app.location.hash).toBe("#reviews");
  await app.click("[data-tab=overview]");
  expect(panel("overview").classList.contains("active")).toBe(true);
  expect(app.location.hash).toBe("#overview");
  app.client.selectTab("repositories", false);
  expect(tab("repositories").getAttribute("aria-selected")).toBe("true");
  expect(app.location.hash).toBe("#overview");
});
test("trusted-network dashboard omits Basic authentication", async () => {
  const controls: DashboardControl = {
    status: () => ({
      cards: [],
      jobs: [],
      waitingForCi: [],
      completedReviews: [],
      queueDepth: 0,
      reviewActivity: emptyDashboardStatus.reviewActivity,
    }),
    setPriority: () => "updated",
    cancel: async () => "cancelled",
    dismissMerged: () => "dismissed",
  };
  expect(
    (await createDashboardHandler({ controls })(new Request("http://localhost/dashboard/api/status"))).status,
  ).toBe(200);
});

test("dashboard renders a request-awaiting-admission card in Queued", async () => {
  const dashboard = handler({
    status: () => ({
      cards: [
        {
          kind: "REQUESTED_AWAITING_CI",
          lane: "Queued",
          tag: "REVIEW REQUESTED",
          copy: "Review requested · awaiting CI observation.",
          ciRunning: false,
          repositoryId: "repo",
          pullRequestNumber: 7,
          pullRequestUrl: "https://github.com/acme/widget/pull/7",
          headSha: "a".repeat(40),
          cancellable: false,
        },
      ],
      jobs: [],
      waitingForCi: [],
      completedReviews: [],
      requested: [
        {
          repositoryId: "repo",
          pullRequestNumber: 7,
          pullRequestUrl: "https://github.com/acme/widget/pull/7",
          headSha: "a".repeat(40),
          source: "webhook",
        },
      ],
      queueDepth: 0,
      reviewActivity: emptyDashboardStatus.reviewActivity,
    }),
  });
  const response = await dashboard(
    new Request("http://localhost/dashboard/api/status", { headers: { authorization: auth } }),
  );
  expect(await response.json()).toMatchObject({
    cards: [
      { kind: "REQUESTED_AWAITING_CI", tag: "REVIEW REQUESTED", copy: "Review requested · awaiting CI observation." },
    ],
  });
});

test("dashboard retires global concurrency and retains priority validation", async () => {
  const dashboard = handler();
  const post = (path: string, body: unknown) =>
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  expect((await dashboard(post("/dashboard/api/priority", { jobId: "job", priority: 101 }))).status).toBe(400);
  expect((await dashboard(post("/dashboard/api/concurrency", { value: 3 }))).status).toBe(404);
  expect(
    (await dashboard(new Request("http://localhost/dashboard/api/concurrency", { headers: { authorization: auth } })))
      .status,
  ).toBe(404);
});

test("dashboard retry enforces auth, origin, exact body, and blocked outcomes", async () => {
  let outcome: "requeued" | "not_found" | "blocked_stale" | "paused" = "requeued";
  const dashboard = handler({ retry: async () => outcome });
  const request = (body: unknown, origin?: string) =>
    new Request("http://localhost/dashboard/api/retry", {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json", ...(origin === undefined ? {} : { origin }) },
      body: JSON.stringify(body),
    });
  expect(
    (
      await dashboard(
        new Request("http://localhost/dashboard/api/retry", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      )
    ).status,
  ).toBe(401);
  expect((await dashboard(request({ jobId: "job" }, "https://attacker.example"))).status).toBe(403);
  expect((await dashboard(request({ jobId: "job", extra: true }))).status).toBe(400);
  expect((await dashboard(request({ jobId: "job" }))).status).toBe(202);
  outcome = "not_found";
  expect((await dashboard(request({ jobId: "job" }))).status).toBe(404);
  outcome = "blocked_stale";
  expect((await dashboard(request({ jobId: "job" }))).status).toBe(409);
  outcome = "paused";
  const paused = await dashboard(request({ jobId: "job" }));
  expect(paused.status).toBe(409);
  expect(await paused.json()).toEqual({
    code: "paused",
    error:
      "Repository management is paused; no review was queued for job job. Resume management in Settings, then retry.",
  });
  // A failure to record the confirmed unresolved POST as absent is reported with its own cause.
  const settleFails = handler({
    retry: async () => {
      throw new UnresolvedPostSettleError(new Error("database disk image is malformed"));
    },
  });
  const settled = await settleFails(request({ jobId: "job", unresolvedPost: true, headSha: "a".repeat(40) }));
  expect(settled.status).toBe(500);
  expect(await settled.json()).toEqual({
    error: "The unresolved review POST could not be recorded as not posted: database disk image is malformed",
  });
  expect(
    (
      await dashboard(
        new Request("http://localhost/dashboard/api/retry", { method: "GET", headers: { authorization: auth } }),
      )
    ).status,
  ).toBe(405);
});

test("dashboard accepts the external HTTPS origin forwarded by the trusted proxy", async () => {
  const dashboard = handler({ mutateComputeEnvironment: () => ({ status: "updated" }) });
  const response = await dashboard(
    new Request("http://snowyserver-n100.tail6666a1.ts.net/dashboard/api/environments", {
      method: "POST",
      headers: {
        authorization: auth,
        "content-type": "application/json",
        origin: "https://snowyserver-n100.tail6666a1.ts.net",
        "x-forwarded-proto": "https",
      },
      body: JSON.stringify({ action: "update", id: "local", expectedRevision: 1, patch: { laneLimit: 4 } }),
    }),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: "updated" });
});

function overviewPrLink(repository: string, number: number): string {
  return `#board .card a.pr-link[href="https://github.com/${repository}/pull/${number}"]`;
}

function overviewCard(document: Document, repository: string, number: number): HTMLElement {
  const card = document.querySelector(overviewPrLink(repository, number))?.closest<HTMLElement>(".card");
  if (!card) throw new Error(`Missing Overview card for ${repository} #${number}`);
  return card;
}

function overviewTestIdentity(number: number) {
  return {
    repositoryId: "overview",
    repositoryLabel: "acme/overview",
    pullRequestNumber: number,
    pullRequestUrl: `https://github.com/acme/overview/pull/${number}`,
    headSha: "a".repeat(40),
    cancellable: false as const,
  };
}

test("dashboard keeps the external PR link and card actions accessible", async () => {
  const app = await createDashboardApp();
  const cards = [...app.document.querySelectorAll("#board .card")];
  expect(cards.length).toBeGreaterThan(0);
  for (const card of cards) {
    expect(card.querySelectorAll(".card-identity a.pr-link")).toHaveLength(1);
    expect(card.querySelectorAll(".card-identity a")).toHaveLength(1);
    expect(card.querySelector(".card-identity a")?.textContent).toContain("#");
  }
  const running = overviewCard(app.document, "acme/api", 128);
  expect(running.querySelector(".card-state .badge")?.textContent).toBe("In progress");
  const link = running.querySelector("a.pr-link");
  expect(link?.getAttribute("target")).toBe("_blank");
  expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
  expect(link?.getAttribute("aria-label")).toBe("Open pull request acme/api #128 in a new tab");
  const stop = running.querySelector<HTMLButtonElement>(".card-top-actions .icon-btn");
  expect(stop?.getAttribute("aria-label")).toBe("Stop review for acme/api #128");
  expect(stop?.title).toBe("Stop review");
  expect(running.querySelector(".card-identity > .author")?.textContent).toBe("@octocat");
  expect(running.querySelector(".card-identity:has(> .author) + .card-state .badge")?.textContent).toBe("In progress");
  const sessions = app.preview.state.sessions.slice(0, 8);
  const rows = [...app.client.renderExecutionTable(sessions).querySelectorAll("tbody tr")];
  expect(rows).toHaveLength(sessions.length);
  for (const [index, row] of rows.entries()) {
    const session = sessions[index]!;
    const prLink = row.querySelector(".card-identity a.pr-link");
    expect(prLink?.textContent).toBe(`${session.repositoryLabel} #${session.pullRequestNumber}`);
    expect(prLink?.getAttribute("href")).toBe(session.pullRequestUrl);
    expect(prLink?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(prLink?.querySelector("svg")).toBeNull();
    expect(prLink?.childElementCount).toBe(0);
    const rowStop = row.querySelector(".card-head > button.icon-btn");
    const expectedStop = session.state === "RUNNING" ? `Stop review ${prLink?.textContent}` : null;
    expect(rowStop?.getAttribute("aria-label") ?? null).toBe(expectedStop);
    expect(row.querySelector(".attempt")?.textContent).toContain(`Attempt ${session.attempt}`);
  }
  const confirmed = overviewCard(app.document, "acme/api", 308);
  expect(confirmed.querySelector(".card-state .badge")?.textContent).toBe("Approved");
  expect(confirmed.textContent).not.toContain("Review completed.");
  expect(confirmed.querySelector(".card-reason")).toBeNull();
  const hide = confirmed.querySelector<HTMLButtonElement>(".card-top-actions .icon-btn");
  expect(hide?.getAttribute("aria-label")).toContain("Hide completed card");
  expect(confirmed.querySelector(".card-top-actions .danger")).toBeNull();
});
test("dashboard stopped hide requires an observed stop token and waits for durable dismissal before refreshing", async () => {
  const app = await createDashboardApp();
  const stopped = overviewCard(app.document, "acme/cli", 119);
  expect(stopped.querySelector(".card-state .badge")?.textContent).toBe("Stopped");
  const hide = stopped.querySelector<HTMLButtonElement>(".card-top-actions .icon-btn");
  expect(hide?.getAttribute("aria-label")).toContain("Hide stopped card for acme/cli #119");
  expect(hide?.getAttribute("aria-label")).not.toContain("undefined");
  await app.click('#board .card [aria-label="Hide stopped card for acme/cli #119"]');
  expect(app.preview.state.writes).toEqual([]);
  await app.click('dialog[aria-labelledby="confirm-dialog-title"] .btn-danger');
  expect(app.preview.state.writes).toContain("hide-stopped:job-stopped-cli-119:stop-token-119");
  expect(app.document.querySelector(overviewPrLink("acme/cli", 119))).toBeNull();
  expect([...app.document.querySelectorAll("#board .card")].some((card) => card.textContent?.includes("Stopped"))).toBe(
    false,
  );

  const stoppedCard = createDashboardPreview().state.cards.find(
    (card) => card.kind === "INACTIVE" && card.tag === "STOPPED",
  )!;
  delete (stoppedCard as { stopToken?: string }).stopToken;
  app.client.drawCards({ ...emptyDashboardStatus, cards: [stoppedCard] });
  await app.settle();
  expect(app.document.querySelector("[aria-label^='Hide stopped card']")).toBeNull();
});
test("Overview hide confirmations preserve identity, focus, and cancel without writes", async () => {
  for (const [label, identity, endpoint] of [
    ["Hide completed card for acme/api #308", "acme/api #308", "/dashboard/api/dismiss-completed"],
    ["Hide stopped card for acme/cli #119", "acme/cli #119", "/dashboard/api/dismiss-stopped"],
  ] as const) {
    const app = await createDashboardApp();
    const trigger = app.document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
    const selector = 'dialog[aria-labelledby="confirm-dialog-title"]';
    trigger.focus();
    trigger.click();
    await app.settle();
    const dialog = app.document.querySelector<HTMLDialogElement>(selector)!;
    expect(dialog.textContent).toContain(identity);
    expect(dialog.textContent).toContain("does not delete the pull request or review, or stop or requeue anything");
    expect(app.document.activeElement?.textContent).toBe("Keep visible");
    expect(app.requests.filter((request) => request === `POST ${endpoint}`)).toEqual([]);
    await app.click(`${selector} .dialog-actions button:first-child`);
    expect(app.document.activeElement).toBe(trigger);
    trigger.click();
    await app.settle();
    app.document.querySelector(selector)!.dispatchEvent(new app.window.Event("cancel", { cancelable: true }));
    await app.settle();
    expect(app.document.activeElement).toBe(trigger);
    expect(app.requests.filter((request) => request === `POST ${endpoint}`)).toEqual([]);
    expect(trigger.isConnected).toBeTrue();
  }
  expect(dashboardStyles).toContain(".dialog-actions{flex-direction:column-reverse}");
  expect(dashboardStyles).toContain(".dialog-actions .btn{width:100%}");
});

test.each([
  "409",
  "drop",
  "moved",
  "body",
])("#057edge a failed Hide returns keyboard focus unless the user moved it: %s", async (outcome) => {
  const app = await createDashboardApp();
  const post = app.hold("/dashboard/api/dismiss-completed");
  const selector = '[aria-label="Hide completed card for acme/api #308"]';
  const opener = app.document.querySelector<HTMLButtonElement>(selector)!;
  opener.focus();
  await confirmBoardHide(app, "completed", "acme/api", 308);
  expect(opener.isConnected).toBeFalse();
  const filter = app.document.querySelector<HTMLButtonElement>("#board-filter-trigger")!;
  expect(app.document.activeElement?.id).toBe(filter.id);
  if (outcome === "moved") {
    // The fixture's focus() changes activeElement without dispatching native blur.
    filter.dispatchEvent(new app.window.Event("blur"));
    app.document.querySelector<HTMLElement>("#board a.pr-link")!.focus();
    filter.focus();
  } else if (outcome === "body") {
    filter.blur();
    filter.dispatchEvent(new app.window.Event("blur"));
    expect(app.document.activeElement === app.document.body).toBeTrue();
  }
  if (outcome === "drop" || outcome === "body") await post.drop();
  else await post.release(Response.json({ error: "not applied" }, { status: 409 }));
  await app.settle();
  const restored = app.document.querySelector<HTMLButtonElement>(selector)!;
  expect(restored?.isConnected).toBeTrue();
  const expected = outcome === "body" ? app.document.body : outcome === "moved" ? filter : restored;
  expect(app.document.activeElement === expected).toBeTrue();
});

test("Overview hide restores only the same action after a redraw", async () => {
  for (const kind of ["completed", "stopped"] as const) {
    for (const close of ["cancel", "escape"] as const) {
      const app = await createDashboardApp();
      const label =
        kind === "completed" ? "Hide completed card for acme/api #308" : "Hide stopped card for acme/cli #119";
      const selector = `[aria-label="${label}"]`;
      const trigger = app.document.querySelector<HTMLButtonElement>(selector)!;
      trigger.click();
      await app.settle();
      await app.client.refresh(true);
      const replacement = app.document.querySelector<HTMLButtonElement>(selector)!;
      expect(replacement).not.toBe(trigger);
      if (close === "cancel")
        await app.click('dialog[aria-labelledby="confirm-dialog-title"] .dialog-actions button:first-child');
      else
        app.document
          .querySelector('dialog[aria-labelledby="confirm-dialog-title"]')!
          .dispatchEvent(new app.window.Event("cancel", { cancelable: true }));
      await app.settle();
      expect(app.document.activeElement).toBe(replacement);
      expect(app.preview.state.writes).toEqual([]);
    }
    for (const change of ["removed", "head", ...(kind === "stopped" ? ["token"] : [])]) {
      const app = await createDashboardApp();
      const original = app.preview.state.cards.find((card) =>
        kind === "completed"
          ? card.kind === "COMPLETED" && card.pullRequestNumber === 308
          : card.kind === "INACTIVE" && card.tag === "STOPPED" && card.pullRequestNumber === 119,
      )!;
      const label =
        kind === "completed" ? "Hide completed card for acme/api #308" : "Hide stopped card for acme/cli #119";
      await app.click(`[aria-label="${label}"]`);
      const index = app.preview.state.cards.indexOf(original);
      if (change === "removed") app.preview.state.cards.splice(index, 1);
      else
        app.preview.state.cards.splice(index, 1, {
          ...original,
          ...(change === "head" ? { headSha: "e".repeat(40) } : { stopToken: "secret-new-token" }),
        } as DashboardCard);
      await app.client.refresh(true);
      expect(app.document.querySelector("#board")?.outerHTML).not.toContain("secret-new-token");
      await app.click('dialog[aria-labelledby="confirm-dialog-title"] .dialog-actions button:first-child');
      expect(app.document.activeElement?.id).toBe("board-filter-trigger");
      expect(app.preview.state.writes).toEqual([]);
    }
  }
});

test("Overview deferred poll never refocuses a superseding stopped action", async () => {
  const app = await createDashboardApp();
  const selector = '[aria-label="Hide stopped card for acme/cli #119"]';
  await app.click(selector);
  const cards = app.preview.state.cards;
  const index = cards.findIndex(
    (card) => card.kind === "INACTIVE" && card.tag === "STOPPED" && card.pullRequestNumber === 119,
  );
  cards.splice(index, 1, { ...cards[index]!, stopToken: "replacement-stop-token" } as DashboardCard);
  await app.client.refresh();
  expect(app.client.state.refreshPending).toBeTrue();
  await app.click('dialog[aria-labelledby="confirm-dialog-title"] .dialog-actions button:first-child');
  await app.settle();
  expect(app.document.querySelector(selector)).not.toBeNull();
  expect(app.document.activeElement?.id).toBe("board-filter-trigger");
  expect(app.document.querySelector("#board")?.outerHTML).not.toContain("replacement-stop-token");
  expect(app.requests.filter((request) => request.startsWith("POST "))).toEqual([]);
});

test("Overview hide reports errors before reconciliation and allows another action", async () => {
  const app = await createDashboardApp();
  let releaseStatus!: (response: Response) => void;
  let statusRequested = false;
  app.hooks.push((path) => {
    if (path === "/dashboard/api/dismiss-completed")
      return Promise.resolve(Response.json({ error: "first hide failed" }, { status: 409 }));
    if (path === "/dashboard/api/status" && !statusRequested) {
      statusRequested = true;
      return new Promise<Response>((resolve) => {
        releaseStatus = resolve;
      });
    }
    return undefined;
  });
  await app.click('[aria-label="Hide completed card for acme/api #308"]');
  await app.click('dialog[aria-labelledby="confirm-dialog-title"] .btn-danger');
  expect(statusRequested).toBeTrue();
  expect(app.document.querySelector("#message")?.textContent).toBe("first hide failed");
  await app.click('[aria-label="Hide stopped card for acme/cli #119"]');
  expect(app.document.querySelector('dialog[aria-labelledby="confirm-dialog-title"][open]')).not.toBeNull();
  await app.click('dialog[aria-labelledby="confirm-dialog-title"] .dialog-actions button:first-child');
  const original = app.preview.state.cards.find((card) => card.pullRequestNumber === 308)!;
  const index = app.preview.state.cards.indexOf(original);
  app.preview.state.cards.splice(index, 1);
  const status = await app.preview.handler(
    new Request("http://localhost/dashboard/api/status", { headers: { authorization: app.preview.auth } }),
  );
  releaseStatus(status);
  await app.settle();
  expect(app.document.querySelector("#message")?.textContent).toBe("first hide failed");
  expect(app.document.querySelector('[aria-label="Hide completed card for acme/api #308"]')).toBeNull();
});

test("Overview late reconciliation cannot overwrite a newer hide error", async () => {
  const app = await createDashboardApp();
  let releaseStatus!: (response: Response) => void;
  let statusRequested = false;
  app.hooks.push((path) => {
    if (path === "/dashboard/api/dismiss-completed")
      return Promise.resolve(Response.json({ error: "first failure" }, { status: 409 }));
    if (path === "/dashboard/api/dismiss-stopped")
      return Promise.resolve(Response.json({ error: "newer failure" }, { status: 409 }));
    if (path === "/dashboard/api/status" && !statusRequested) {
      statusRequested = true;
      return new Promise<Response>((resolve) => {
        releaseStatus = resolve;
      });
    }
    return undefined;
  });
  await app.click('[aria-label="Hide completed card for acme/api #308"]');
  await app.click('dialog[aria-labelledby="confirm-dialog-title"] .btn-danger');
  await app.click('[aria-label="Hide stopped card for acme/cli #119"]');
  await app.click('dialog[aria-labelledby="confirm-dialog-title"] .btn-danger');
  expect(app.document.querySelector("#message")?.textContent).toBe("newer failure");
  releaseStatus(Response.json({ error: "late status failure" }, { status: 500 }));
  await app.settle();
  expect(app.document.querySelector("#message")?.textContent).toBe("newer failure");
});

test("Overview hide removes the card at once while its successful POST is pending", async () => {
  const app = await createDashboardApp();
  let releasePost!: (response: Response) => void;
  app.hooks.push((path) =>
    path === "/dashboard/api/dismiss-completed"
      ? new Promise<Response>((resolve) => {
          releasePost = resolve;
        })
      : undefined,
  );
  await app.click('[aria-label="Hide completed card for acme/api #308"]');
  await app.click('dialog[aria-labelledby="confirm-dialog-title"] .btn-danger');
  expect(app.document.querySelector(overviewPrLink("acme/api", 308))).toBeNull();
  const index = app.preview.state.cards.findIndex((card) => card.pullRequestNumber === 308);
  app.preview.state.cards.splice(index, 1);
  releasePost(Response.json({ ok: true }));
  await app.settle();
  expect(app.document.querySelector(overviewPrLink("acme/api", 308))).toBeNull();
});

test("Overview hide dialog exposes a long repository identity and both choices", async () => {
  const app = await createDashboardApp();
  Object.defineProperty(app.window, "innerWidth", { configurable: true, value: 320 });
  const card = app.preview.state.cards.find((item) => item.kind === "COMPLETED" && item.pullRequestNumber === 308)!;
  const repository = `acme/${"a".repeat(100)}`;
  app.client.drawCards({ ...emptyDashboardStatus, cards: [{ ...card, repositoryLabel: repository }] });
  await app.click(`[aria-label="Hide completed card for ${repository} #308"]`);
  const dialog = app.document.querySelector('dialog[aria-labelledby="confirm-dialog-title"]')!;
  expect(dialog.querySelector("h2")?.textContent).toBe(`Hide card for ${repository} #308?`);
  expect([...dialog.querySelectorAll(".dialog-actions button")].map((button) => button.textContent)).toEqual([
    "Keep visible",
    "Hide card",
  ]);
  expect(app.document.activeElement?.textContent).toBe("Keep visible");
  expect(dashboardStyles).toContain(".dialog-inner h2{font-size:17px;margin:0 0 6px;overflow-wrap:anywhere}");
});

test("Overview completed hide confirms exactly once and removes only after success", async () => {
  const app = await createDashboardApp();
  const card = app.preview.state.cards.find((item) => item.kind === "COMPLETED" && item.pullRequestNumber === 308)!;
  await app.click('[aria-label="Hide completed card for acme/api #308"]');
  expect(app.document.querySelector(overviewPrLink("acme/api", 308))).not.toBeNull();
  expect(app.preview.state.writes).toEqual([]);
  const confirm = app.document.querySelector<HTMLButtonElement>(
    'dialog[aria-labelledby="confirm-dialog-title"] .btn-danger',
  )!;
  confirm.click();
  confirm.click();
  await app.settle();
  expect(app.preview.state.writes).toEqual([
    `hide-completed:${card.repositoryId}:${card.pullRequestNumber}:${card.headSha}:${card.kind === "COMPLETED" ? card.submittedAt : ""}:${card.kind === "COMPLETED" ? card.dismissalEpoch : ""}`,
  ]);
  expect(app.document.querySelector(overviewPrLink("acme/api", 308))).toBeNull();
  expect(app.document.activeElement?.id).toBe("board-filter-trigger");
});

test("Overview hide submits the captured identity after refresh and reconciles mutation errors", async () => {
  for (const kind of ["completed", "stopped"] as const) {
    const app = await createDashboardApp();
    const original = app.preview.state.cards.find((card) =>
      kind === "completed"
        ? card.kind === "COMPLETED" && card.pullRequestNumber === 308
        : card.kind === "INACTIVE" && card.tag === "STOPPED" && card.pullRequestNumber === 119,
    )!;
    const label =
      kind === "completed" ? "Hide completed card for acme/api #308" : "Hide stopped card for acme/cli #119";
    const endpoint = `/dashboard/api/dismiss-${kind}`;
    const requests: unknown[] = [];
    app.hooks.push((path, init) => {
      if (path !== endpoint) return undefined;
      requests.push(JSON.parse(String(init.body)));
      return Promise.resolve(Response.json({ error: "stale card" }, { status: 409 }));
    });
    const trigger = app.document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
    trigger.click();
    await app.settle();
    const replacement =
      kind === "completed" ? { ...original, headSha: "b".repeat(40) } : { ...original, stopToken: "new-token" };
    const index = app.preview.state.cards.indexOf(original);
    app.preview.state.cards.splice(index, 1, replacement as DashboardCard);
    await app.client.refresh();
    expect(app.client.state.refreshPending).toBeTrue();
    await app.client.refresh(true);
    const confirm = app.document.querySelector<HTMLButtonElement>(
      'dialog[aria-labelledby="confirm-dialog-title"] .btn-danger',
    )!;
    confirm.click();
    confirm.click();
    await app.settle();
    expect(requests).toEqual([
      kind === "completed"
        ? {
            repositoryId: original.repositoryId,
            pullRequestNumber: original.pullRequestNumber,
            headSha: original.headSha,
            submittedAt: original.kind === "COMPLETED" ? original.submittedAt : undefined,
            dismissalEpoch: original.kind === "COMPLETED" ? original.dismissalEpoch : undefined,
          }
        : { jobId: original.jobId, stopToken: original.kind === "INACTIVE" ? original.stopToken : undefined },
    ]);
    expect(app.document.querySelector("#message")?.textContent).toContain("stale card");
    expect(app.document.querySelector(`[aria-label="${label}"]`)).not.toBeNull();
    expect(app.document.activeElement?.id).toBe("board-filter-trigger");
  }
});

test("Overview merged dismissal retains its single warning and exact identity", async () => {
  const app = await createDashboardApp();
  const card = app.preview.state.cards.find((item) => item.kind === "COMPLETED" && item.pullRequestNumber === 305)!;
  const trigger = app.document.querySelector<HTMLButtonElement>(
    '[aria-label="Dismiss merged review for acme/cli #305"]',
  )!;
  trigger.focus();
  trigger.click();
  await app.settle();
  expect(app.document.querySelector("#dismiss-copy")?.textContent).toContain(
    "this exact merged evidence epoch until GitHub records new evidence",
  );
  expect(app.document.activeElement?.id).toBe("dismiss-close");
  expect(app.preview.state.writes).toEqual([]);
  app.document.querySelector("#dismiss-dialog")!.dispatchEvent(new app.window.Event("cancel", { cancelable: true }));
  await app.settle();
  expect(app.document.activeElement).toBe(trigger);
  expect(app.preview.state.writes).toEqual([]);
  trigger.click();
  await app.settle();
  await app.click("#dismiss-close");
  expect(app.preview.state.writes).toEqual([]);
  trigger.click();
  await app.settle();
  await app.click("#dismiss-confirm");
  if (card.kind !== "COMPLETED") throw new Error("expected the merged completed card");
  expect(app.preview.state.writes).toEqual([
    `dismiss:${card.repositoryId}:${card.pullRequestNumber}:${card.headSha}:${card.submittedAt}`,
  ]);
  expect(app.preview.state.cards).not.toContain(card);
});

test("dashboard conflicting cards keep only the accessible red status tag and queued job actions", async () => {
  const app = await createDashboardApp();
  const conflicts = [...app.document.querySelectorAll("#board .card")].filter((card) =>
    card.textContent?.includes("Conflicting"),
  );
  expect(conflicts).toHaveLength(1);
  const card = overviewCard(app.document, "acme/api", 80);
  expect(card.closest(".lane")?.querySelector("h3")?.textContent).toBe("Inactive");
  expect(card.querySelector(".badge.tone-danger")?.textContent).toBe("Conflicting");
  expect(card.querySelector(".badge.tone-danger")?.className).not.toContain("verdict-");
  expect(card.textContent).not.toContain("Changes requested");
  expect(card.textContent).not.toContain("Approved");
  const actions = [...card.querySelectorAll(".card-top-actions .icon-btn")];
  expect(actions).toHaveLength(0);
  expect(card.textContent).not.toContain("Pull request has merge conflicts.");
  expect(card.querySelector(".card-reason, .reason-box")).toBeNull();
  expect(dashboardStyles).toContain(".chip.verdict-changes");
  expect(dashboardStyles).toContain("--danger");
  expect(dashboardStyles).not.toContain("#4a1f2a");
});
test("dashboard PR cards render four static queued status badges", async () => {
  const app = await createDashboardApp();
  const badges = [...app.document.querySelectorAll("#board .card .badge")].map((badge) => badge.textContent);
  expect(badges).toContain("CI in progress");
  expect(badges).toContain("Ready");
  expect(badges).toContain("Conflicting");
  expect(badges).toContain("CI approval waiting");
  expect(badges).toContain("In progress");
  expect(badges).toContain("Approved");
  expect(badges).toContain("Changes requested");
  expect(badges).toContain("Merged without a fix");
  const queued = overviewCard(app.document, "acme/cli", 319);
  expect(queued.querySelector(".badge.tone-ok")?.textContent).toBe("Ready");
  expect(queued.querySelector(".card-actions .ui-select")).not.toBeNull();
});

function ciActivityCard(
  number: number,
  path: "request" | "queued",
  activity: "queued" | "pending" | "in_progress",
  failure = false,
): DashboardCard {
  const status = failure ? "FAILED" : "PENDING";
  const rollupState = failure ? "FAILURE" : "PENDING";
  const proof = {
    rollupState,
    ciPolicyResult: "SATISFIED",
    ciEvaluatorVersion: 1,
    ciActivity: activity,
  };
  const observation = {
    status,
    running: true,
    requirePassedCi: true,
    policyCurrent: true,
    ...proof,
  };
  if (path === "request") {
    return {
      ...overviewTestIdentity(number),
      kind: failure ? "CI_BLOCKED" : "REQUESTED_AWAITING_CI",
      lane: failure ? "Inactive" : "Queued",
      tag: failure ? "CI BLOCKED" : "REVIEW REQUESTED",
      copy: failure ? "CI checks are not authorized for review." : "Review requested · awaiting CI observation.",
      ciRunning: true,
      ciStatus: status,
      ...proof,
      ciObservation: observation,
    } as unknown as DashboardCard;
  }
  const gate = failure
    ? {
        kind: "CI_FAILED" as const,
        tag: "CI FAILED" as const,
        copy: "CI failed.",
        ciActivity: activity,
      }
    : {
        kind: "CI_RUNNING" as const,
        tag: "CI RUNNING" as const,
        copy: "Waiting for CI checks to finish.",
        ciActivity: activity,
      };
  return {
    ...overviewTestIdentity(number),
    kind: "QUEUED",
    lane: failure ? "Inactive" : "Queued",
    jobId: `job-${number}`,
    gate,
    tag: gate.tag,
    copy: gate.copy,
    ciRunning: true,
    ciStatus: status,
    ...proof,
    ciObservation: observation,
  } as unknown as DashboardCard;
}

const ciActivityCases = [
  ["queued", "CI queued"],
  ["pending", "CI pending"],
  ["in_progress", "CI in progress"],
] as const;

test("#403 Overview renders queued, pending and in progress CI activity badges and counts", async () => {
  const app = await createDashboardApp();
  const cards = ciActivityCases.flatMap(([activity], index) => [
    ciActivityCard(801 + index, "request", activity),
    ciActivityCard(811 + index, "queued", activity),
  ]);
  app.client.drawCards({ ...emptyDashboardStatus, cards });
  await app.click('#board button[aria-label="Show 1 more in Queued"]');
  const queuedLane = [...app.document.querySelectorAll("#board .lane")].find(
    (lane) => lane.querySelector("h3")?.textContent === "Queued",
  );
  expect(queuedLane?.querySelector(".lane-count")?.textContent).toBe("6");
  expect(app.document.querySelector("#metric-queued")?.textContent).toBe("6");
  expect(app.document.querySelector("#metric-inactive")?.textContent).toBe("0");
  for (const [index, [, badge]] of ciActivityCases.entries()) {
    for (const number of [801 + index, 811 + index]) {
      const card = overviewCard(app.document, "acme/overview", number);
      expect(card.closest(".lane")?.querySelector("h3")?.textContent).toBe("Queued");
      expect(card.querySelector(".card-state .badge")?.textContent).toBe(badge);
    }
  }
});

test("#402 Overview shows CI failed instead of unfinished activity on both card paths", async () => {
  const app = await createDashboardApp();
  const cards = [
    ciActivityCard(821, "request", "in_progress", true),
    ciActivityCard(822, "queued", "in_progress", true),
  ];
  app.client.drawCards({ ...emptyDashboardStatus, cards });
  const inactiveLane = [...app.document.querySelectorAll("#board .lane")].find(
    (lane) => lane.querySelector("h3")?.textContent === "Inactive",
  );
  expect(inactiveLane?.querySelector(".lane-count")?.textContent).toBe("2");
  expect(app.document.querySelector("#metric-queued")?.textContent).toBe("0");
  expect(app.document.querySelector("#metric-inactive")?.textContent).toBe("2");
  for (const number of [821, 822]) {
    const card = overviewCard(app.document, "acme/overview", number);
    expect(card.closest(".lane")?.querySelector("h3")?.textContent).toBe("Inactive");
    expect(card.querySelector(".card-state .badge")?.textContent).toBe("CI failed");
    expect(card.querySelector(".card-reason, .reason-box")).toBeNull();
    expect(card.textContent).not.toContain("Waiting for required CI to pass");
  }
});

test("Overview omits routine queue and publication descriptions, keeping badges and retry times", async () => {
  const app = await createDashboardApp();
  const queueRetryAt = "2026-12-10T13:35:00.000Z";
  const publicationRetryAt = "2026-12-10T14:06:00.000Z";
  const gates: DashboardQueuedGate[] = [
    { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
    { kind: "CI_RUNNING", tag: "CI RUNNING", copy: "Waiting for CI checks to finish." },
    {
      kind: "RATE_LIMITED",
      tag: "RATE LIMITED",
      copy: "Retry deferred by the controller.",
      retryNotBefore: queueRetryAt,
    },
    { kind: "RETRYING", tag: "RETRYING", copy: "Runs again after its retry time.", retryNotBefore: queueRetryAt },
  ];
  const cases: { item: Exclude<DashboardCard, { kind: "INACTIVE" }>; badge: string; retryAt?: string }[] = [
    ...gates.map((gate, index) => ({
      item: {
        ...overviewTestIdentity(index + 1),
        kind: "QUEUED" as const,
        lane: "Queued" as const,
        gate,
        tag: gate.tag,
        copy: gate.copy,
        ...(gate.kind === "CI_RUNNING"
          ? {
              ciObservation: {
                status: "PENDING" as const,
                running: true,
                requirePassedCi: true,
                policyCurrent: true,
                ciEvaluatorVersion: 1 as const,
                rollupState: "PENDING" as const,
                ciPolicyResult: "SATISFIED" as const,
                ciActivity: "in_progress" as const,
              },
            }
          : { ciBypass: true as const }),
      },
      badge: gate.kind === "CI_RUNNING" ? "CI in progress" : "Ready",
      ...(gate.retryNotBefore === undefined ? {} : { retryAt: gate.retryNotBefore }),
    })),
    {
      item: {
        ...overviewTestIdentity(5),
        kind: "REQUESTED_AWAITING_CI",
        lane: "Queued",
        tag: "REVIEW REQUESTED",
        copy: "Review requested · awaiting CI observation.",
        ciRunning: false,
      },
      badge: "Review requested",
    },
    {
      item: {
        ...overviewTestIdentity(6),
        kind: "REQUESTED_AWAITING_ADMISSION",
        lane: "Queued",
        tag: "CI OBSERVED",
        copy: "CI observed · awaiting admission.",
        ciRunning: false,
        ciStatus: "PASSED",
        ciEvaluatorVersion: 1,
        rollupState: "SUCCESS",
        ciPolicyResult: "SATISFIED",
      },
      badge: "Ready",
    },
    {
      item: {
        ...overviewTestIdentity(7),
        kind: "PUBLICATION_RETRYING",
        lane: "In progress",
        tag: "PUBLICATION RETRY",
        copy: "Publication retry is deferred.",
        retryNotBefore: publicationRetryAt,
      },
      badge: "Publication retry",
      retryAt: publicationRetryAt,
    },
    {
      item: {
        ...overviewTestIdentity(8),
        kind: "PUBLICATION_RECONCILING",
        lane: "In progress",
        tag: "PUBLICATION RECONCILIATION",
        copy: "Publication requires reconciliation.",
        jobId: "job-reconciling",
        unresolvedPost: true,
      },
      badge: "Publication reconciliation",
    },
    {
      item: {
        ...overviewTestIdentity(9),
        kind: "CI_BLOCKED",
        lane: "Inactive",
        tag: "CI BLOCKED",
        copy: "CI checks are not authorized for review.",
        ciStatus: "FAILED",
      },
      badge: "CI failed",
    },
  ];
  const items = cases.map(({ item }) =>
    item.kind === "PUBLICATION_RECONCILING" ? { ...item, environmentLabel: "stale placement" } : item,
  );
  app.preview.state.cards.splice(0, app.preview.state.cards.length, ...items);
  await app.client.refresh(true);
  await app.click('#board button[aria-label="Show 1 more in Queued"]');

  for (const { item, badge, retryAt } of cases) {
    const card = overviewCard(app.document, "acme/overview", item.pullRequestNumber);
    expect(card.closest(".lane")?.querySelector("h3")?.textContent).toBe(item.lane);
    expect(card.querySelector(".card-state .badge")?.textContent).toBe(badge);
    expect(card.textContent).not.toContain(item.copy);
    expect(card.querySelector(".card-reason, .reason-box, .card-environment")).toBeNull();
    const retry = card.querySelector<HTMLTimeElement>(".metric-note time");
    if (retryAt) {
      expect(retry?.dateTime).toBe(retryAt);
      expect(retry?.parentElement?.textContent).toMatch(/^Retry after \S/);
    } else {
      expect(retry).toBeNull();
    }
  }

  const retry = overviewCard(app.document, "acme/overview", 8).querySelector<HTMLButtonElement>(
    '[aria-label="Retry review for acme/overview #8"]',
  )!;
  const confirmation = 'dialog[aria-labelledby="confirm-dialog-title"]';
  retry.click();
  await app.settle();
  const dialog = app.document.querySelector(confirmation);
  expect(dialog?.hasAttribute("open")).toBeTrue();
  expect(dialog?.querySelector(".dialog-copy")?.textContent).toContain("Retrying may post a second review.");
  expect(app.preview.state.writes).toEqual([]);
  await app.click(`${confirmation} .dialog-actions button:first-child`);
  expect(app.document.activeElement).toBe(retry);
  expect(app.preview.state.writes).toEqual([]);

  retry.click();
  await app.settle();
  await app.click(`${confirmation} .btn-danger`);
  expect(app.preview.state.writes).toEqual([`retry:job-reconciling:${overviewTestIdentity(8).headSha}`]);
});

test("Overview keeps running placement beside the badge and omits it when unassigned", async () => {
  const app = await createDashboardApp();
  const local = app.preview.state.cards.find((item) => item.kind === "RUNNING" && item.pullRequestNumber === 128);
  const remote = app.preview.state.cards.find((item) => item.kind === "RUNNING" && item.pullRequestNumber === 76);
  if (local?.kind !== "RUNNING" || remote?.kind !== "RUNNING" || remote.updatedAt === undefined) {
    throw new Error("Missing running review fixtures");
  }
  const longRepository = "snowykr/kadai-calendar-with-an-unusually-long-repository-name";
  const longPlacement = "ssh-remoteexecutionworkerwithanintentionallylongunbrokenplacementlabel";
  const items: DashboardCard[] = [
    { ...local, environmentLabel: "Local" },
    {
      ...remote,
      repositoryId: longRepository,
      repositoryLabel: longRepository,
      pullRequestUrl: `https://github.com/${longRepository}/pull/76`,
      environmentLabel: longPlacement,
    },
    {
      ...overviewTestIdentity(77),
      kind: "RUNNING",
      lane: "In progress",
      tag: "IN PROGRESS",
      copy: "Review is running.",
      claimEpoch: "epoch-overview-77",
      updatedAt: remote.updatedAt,
    },
  ];
  app.client.drawCards({ ...emptyDashboardStatus, cards: items });
  for (const [repository, number, placement] of [
    ["acme/api", 128, "Local"],
    [longRepository, 76, longPlacement],
    ["acme/overview", 77, null],
  ] as const) {
    const card = overviewCard(app.document, repository, number);
    const header = card.querySelector(".overview-card-head")!;
    expect(header.querySelector(".overview-card-summary a.pr-link")?.textContent).toBe(`${repository} #${number}`);
    const badge = header.querySelector(".overview-card-summary .card-state .badge");
    expect(badge?.textContent).toBe("In progress");
    if (placement === null) {
      expect(header.querySelector(".card-environment, .card-top-actions")).toBeNull();
    } else {
      expect(badge?.nextElementSibling?.className).toBe("card-environment");
      expect(badge?.nextElementSibling?.textContent).toBe(placement);
      expect(header.querySelector(".card-top-actions button")?.getAttribute("aria-label")).toBe(
        `Stop review for ${repository} #${number}`,
      );
    }
    expect(header.querySelector(".card-meta")).toBeNull();
    expect(card.querySelector(".card-meta time")).not.toBeNull();
    expect(card.querySelector(".card-reason")).toBeNull();
    expect(card.textContent).not.toContain("Review is running.");
  }

  app.client.drawCards({ ...emptyDashboardStatus, cards: [{ ...local, environmentLabel: "SSH <east>" }] });
  const label = overviewCard(app.document, "acme/api", 128).querySelector(".card-environment");
  expect(label?.textContent).toBe("SSH <east>");
  expect(label?.childElementCount).toBe(0);
});

test("Overview retains Inactive diagnostics and keeps multiple header actions out of the body", async () => {
  const app = await createDashboardApp();
  const failed = overviewCard(app.document, "snowykr/kadai-calendar-with-an-unusually-long-repository-name", 74);
  expect(failed.querySelector(".card-state .badge")?.textContent).toBe("Failed");
  expect(failed.querySelector(".reason-box.error")?.textContent).toContain("Review execution timed out after 30m");
  expect(failed.querySelector('[aria-label^="Retry review for "]')).not.toBeNull();

  await app.click("#board .lane:has(a[href='https://github.com/acme/api/pull/129']) .lane-more");
  const blocked = overviewCard(app.document, "acme/api", 305);
  expect(blocked.querySelector(".card-state .badge")?.textContent).toBe("Blocked");
  expect(blocked.querySelector(".reason-box")?.textContent).toContain("Checkout policy blocked analysis");
  expect(blocked.querySelector(".checkout-policy-notice summary")?.textContent).toBe("Notice reported.");
  expect(blocked.querySelector(".checkout-policy-notice a")?.getAttribute("href")).toBe(
    "https://github.com/acme/api/pull/305#pullrequestreview-12345",
  );

  const stopped = app.preview.state.cards.find((item) => item.kind === "INACTIVE" && item.tag === "STOPPED");
  if (stopped?.kind !== "INACTIVE") throw new Error("Missing stopped review fixture");
  const cards: DashboardCard[] = [
    { ...stopped, retryable: true },
    {
      ...overviewTestIdentity(10),
      kind: "INACTIVE",
      lane: "Inactive",
      tag: "CANCELLED",
      reason: "Superseded by a newer PR head.",
    },
    {
      ...overviewTestIdentity(11),
      kind: "OWNER_CONFIRMATION",
      lane: "Inactive",
      tag: "OWNER CONFIRMATION REQUIRED",
      copy: "Owner confirmation required; no formal verdict was published.",
      reasonCode: "findings_unconfirmed",
      treeId: "tree-unconfirmed",
      findingCount: 1,
      createdAt: "2026-12-09T07:00:00.000Z",
      retryable: false,
    },
  ];
  app.client.drawCards({ ...emptyDashboardStatus, cards });
  const stoppedCard = overviewCard(app.document, "acme/cli", 119);
  expect(stoppedCard.querySelector(".card-state .badge")?.textContent).toBe("Stopped");
  expect(
    [...stoppedCard.querySelectorAll(".overview-card-head > .card-top-actions button")].map((button) =>
      button.getAttribute("aria-label"),
    ),
  ).toEqual(["Retry review for acme/cli #119", "Hide stopped card for acme/cli #119"]);
  const stoppedReason = stoppedCard.querySelector(".reason-box");
  expect(stoppedReason?.parentElement).toBe(stoppedCard);
  expect(stoppedReason?.textContent).toBe("Stopped by operator.");

  const cancelled = overviewCard(app.document, "acme/overview", 10);
  expect(cancelled.querySelector(".card-state .badge")?.textContent).toBe("Cancelled");
  expect(cancelled.querySelector(".reason-box")?.textContent).toBe("Superseded by a newer PR head.");
  const owner = overviewCard(app.document, "acme/overview", 11);
  expect(owner.querySelector(".card-state .badge")?.textContent).toBe("Owner confirmation required");
  expect(owner.querySelector(".card-reason")?.textContent).toBe("No formal verdict was published.");
});

test("dashboard rejects cross-origin and malformed mutation bodies", async () => {
  const dashboard = handler();
  const crossOrigin = new Request("http://localhost/dashboard/api/cancel", {
    method: "POST",
    headers: { authorization: auth, origin: "https://attacker.example", "content-type": "application/json" },
    body: JSON.stringify({ jobId: "job" }),
  });
  expect((await dashboard(crossOrigin)).status).toBe(403);
  const malformed = new Request("http://localhost/dashboard/api/cancel", {
    method: "POST",
    headers: { authorization: auth, "content-type": "application/json" },
    body: JSON.stringify({ jobId: "job", extra: true }),
  });
  expect((await dashboard(malformed)).status).toBe(400);
});

test("dashboard merged-review dismissal enforces auth, origin, body, and outcomes", async () => {
  const headSha = "a".repeat(40);
  const submittedAt = "2026-08-20T00:01:00.123+09:00";
  const target = { repositoryId: "repo", pullRequestNumber: 7, headSha, submittedAt };
  const calls: Array<{ repositoryId: string; pullRequestNumber: number; headSha: string; submittedAt: string }> = [];
  let outcome: "dismissed" | "not_found" | "conflict" = "dismissed";
  const dashboard = handler({
    dismissMerged: (repositoryId, pullRequestNumber, headSha, submittedAt) => {
      calls.push({ repositoryId, pullRequestNumber, headSha, submittedAt });
      return outcome;
    },
  });
  const request = (body: unknown, origin?: string) =>
    new Request("http://localhost/dashboard/api/dismiss", {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json", ...(origin === undefined ? {} : { origin }) },
      body: JSON.stringify(body),
    });
  expect(
    (
      await dashboard(
        new Request("http://localhost/dashboard/api/dismiss", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      )
    ).status,
  ).toBe(401);
  expect((await dashboard(request(target, "https://attacker.example"))).status).toBe(403);
  expect((await dashboard(request({ ...target, extra: true }))).status).toBe(400);
  expect((await dashboard(request({ ...target, pullRequestNumber: 0 }))).status).toBe(400);
  expect((await dashboard(request({ ...target, headSha: "bad" }))).status).toBe(400);
  // The merged card's generation is required: a missing or malformed submittedAt is refused before the adapter.
  const { submittedAt: _generation, ...legacy } = target;
  const refused = await dashboard(request(legacy));
  expect(refused.status).toBe(400);
  expect(await refused.json()).toEqual({
    error: "repositoryId, pullRequestNumber, headSha and submittedAt are required",
  });
  for (const malformed of [null, 7, "", "not-a-time", "x".repeat(65)])
    expect((await dashboard(request({ ...target, submittedAt: malformed }))).status).toBe(400);
  expect(calls).toEqual([]);
  expect(await (await dashboard(request(target))).json()).toEqual({ status: "dismissed", ...target });
  outcome = "not_found";
  expect((await dashboard(request(target))).status).toBe(404);
  // A stale generation is the adapter's conflict, never a silent dismissal.
  outcome = "conflict";
  const stale = { ...target, submittedAt: "2026-08-19T00:00:00.000Z" };
  expect((await dashboard(request(stale))).status).toBe(409);
  expect(calls).toEqual([target, target, stale]);
  expect(
    (
      await dashboard(
        new Request("http://localhost/dashboard/api/dismiss", { method: "GET", headers: { authorization: auth } }),
      )
    ).status,
  ).toBe(405);
});

test("dashboard completed-card dismissal enforces auth, origin, body, and outcomes", async () => {
  const headSha = "a".repeat(40);
  const submittedAt = "2026-08-20T00:01:00.123+09:00";
  const dismissalEpoch = "2026-08-19T23:02:00.456+09:00";
  const calls: Array<{
    repositoryId: string;
    pullRequestNumber: number;
    headSha: string;
    submittedAt: string;
    dismissalEpoch: string;
  }> = [];
  let outcome: "dismissed" | "not_found" | "conflict" = "dismissed";
  const dashboard = handler({
    dismissCompleted: (repositoryId, pullRequestNumber, headSha, submittedAt, dismissalEpoch) => {
      calls.push({ repositoryId, pullRequestNumber, headSha, submittedAt, dismissalEpoch });
      return outcome;
    },
  });
  const request = (body: unknown, origin?: string) =>
    new Request("http://localhost/dashboard/api/dismiss-completed", {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json", ...(origin === undefined ? {} : { origin }) },
      body: JSON.stringify(body),
    });
  expect(
    (
      await dashboard(
        new Request("http://localhost/dashboard/api/dismiss-completed", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
      )
    ).status,
  ).toBe(401);
  const identity = { repositoryId: "repo", pullRequestNumber: 7, headSha, submittedAt, dismissalEpoch };
  expect((await dashboard(request(identity, "https://attacker.example"))).status).toBe(403);
  expect((await dashboard(request({ ...identity, extra: true }))).status).toBe(400);
  expect((await dashboard(request({ repositoryId: "repo", pullRequestNumber: 7, headSha }))).status).toBe(400);
  expect(
    (await dashboard(request({ repositoryId: "repo", pullRequestNumber: 7, headSha, dismissalEpoch }))).status,
  ).toBe(400);
  expect((await dashboard(request({ repositoryId: "repo", pullRequestNumber: 7, headSha, submittedAt }))).status).toBe(
    400,
  );
  for (const field of ["submittedAt", "dismissalEpoch"]) {
    for (const value of ["", null, 1, true, {}, []]) {
      expect((await dashboard(request({ ...identity, [field]: value }))).status).toBe(400);
    }
  }
  expect(await (await dashboard(request(identity))).json()).toEqual({
    status: "dismissed",
    repositoryId: "repo",
    pullRequestNumber: 7,
    headSha,
  });
  outcome = "not_found";
  expect((await dashboard(request(identity))).status).toBe(404);
  outcome = "conflict";
  expect((await dashboard(request(identity))).status).toBe(409);
  expect(calls).toEqual([identity, identity, identity]);
  expect(
    (
      await dashboard(
        new Request("http://localhost/dashboard/api/dismiss-completed", {
          method: "GET",
          headers: { authorization: auth },
        }),
      )
    ).status,
  ).toBe(405);
});

test("dashboard stopped-card dismissal enforces auth, origin, exact stop identity, methods, and outcomes", async () => {
  const calls: Array<{ jobId: string; stopToken: string }> = [];
  const stopIdentity = { jobId: "stopped-job", stopToken: "stop-S1" };
  let outcome: "dismissed" | "not_found" | "conflict" = "dismissed";
  const dashboard = handler({
    dismissStopped: (jobId, stopToken) => {
      calls.push({ jobId, stopToken });
      return outcome;
    },
  });
  const url = "http://localhost/dashboard/api/dismiss-stopped";
  const request = (body: unknown, headers: Record<string, string> = {}) =>
    new Request(url, {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  expect((await dashboard(new Request(url, { method: "POST" }))).status).toBe(401);
  for (const authorization of ["", "Basic invalid"]) {
    expect((await dashboard(request(stopIdentity, { authorization }))).status).toBe(401);
  }
  for (const origin of ["https://attacker.example", "null"]) {
    expect((await dashboard(request(stopIdentity, { origin }))).status).toBe(403);
  }
  for (const body of [
    {},
    null,
    [],
    "stopped-job",
    { jobId: stopIdentity.jobId },
    { stopToken: stopIdentity.stopToken },
    { ...stopIdentity, extra: true },
    { ...stopIdentity, releaseStop: true },
    { repositoryId: "repo", pullRequestNumber: 7, headSha: "a".repeat(40) },
  ]) {
    expect((await dashboard(request(body))).status).toBe(400);
  }
  for (const key of ["jobId", "stopToken"]) {
    for (const value of [null, 1, true, {}, [], "", "a".repeat(257)]) {
      expect((await dashboard(request({ ...stopIdentity, [key]: value }))).status).toBe(400);
    }
  }
  for (const body of ["{", " ".repeat(16 * 1024) + JSON.stringify(stopIdentity)]) {
    expect(
      (
        await dashboard(
          new Request(url, {
            method: "POST",
            headers: { authorization: auth, "content-type": "application/json" },
            body,
          }),
        )
      ).status,
    ).toBe(400);
  }
  expect((await dashboard(request(stopIdentity, { "content-type": "text/plain" }))).status).toBe(400);
  expect((await dashboard(request(stopIdentity, { "content-length": "16385" }))).status).toBe(400);
  for (const method of ["GET", "HEAD", "DELETE", "PUT", "PATCH", "OPTIONS"]) {
    const response = await dashboard(new Request(url, { method, headers: { authorization: auth } }));
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
  }
  expect(calls).toEqual([]);

  const validIdentities = [
    stopIdentity,
    stopIdentity,
    { jobId: "j", stopToken: "s" },
    { jobId: "a".repeat(256), stopToken: "b".repeat(256) },
    { jobId: "stopped-job", stopToken: " stop-S1:감사 " },
  ];
  for (const identity of validIdentities) {
    const response = await dashboard(request(identity, { origin: "http://localhost" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "dismissed", ...identity });
  }
  for (const [result, status] of [
    ["not_found", 404],
    ["conflict", 409],
  ] as const) {
    outcome = result;
    const response = await dashboard(request(stopIdentity));
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: result });
  }
  expect(calls).toEqual([...validIdentities, stopIdentity, stopIdentity]);
});

test("#329 dashboard dismissal endpoints answer an idempotent replay as success with the unchanged wire format", async () => {
  const headSha = "a".repeat(40);
  const submittedAt = "2026-08-20T00:01:00.123+09:00";
  const dismissalEpoch = "2026-08-19T23:02:00.456+09:00";
  const merged = { repositoryId: "repo", pullRequestNumber: 7, headSha, submittedAt };
  const completed = { ...merged, dismissalEpoch };
  const stopped = { jobId: "stopped-job", stopToken: "stop-S1" };
  const dashboard = handler({
    dismissMerged: () => "already_dismissed",
    dismissCompleted: () => "already_dismissed",
    dismissStopped: () => "already_dismissed",
  });
  const request = (path: string, body: unknown) =>
    new Request(`http://localhost/dashboard/api/${path}`, {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  for (const [path, body, expected] of [
    ["dismiss", merged, { status: "dismissed", ...merged }],
    ["dismiss-completed", completed, { status: "dismissed", repositoryId: "repo", pullRequestNumber: 7, headSha }],
    ["dismiss-stopped", stopped, { status: "dismissed", ...stopped }],
  ] as const) {
    const response = await dashboard(request(path, body));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expected);
  }
});

test("dashboard stopped-card dismissal forwards a delayed observed token instead of the latest stop identity", async () => {
  const calls: Array<{ jobId: string; stopToken: string }> = [];
  let activeStopToken = "stop-S1";
  const dashboard = handler({
    dismissStopped: (jobId, stopToken) => {
      calls.push({ jobId, stopToken });
      return stopToken === activeStopToken ? "dismissed" : "conflict";
    },
  });
  const request = (stopToken: string) =>
    new Request("http://localhost/dashboard/api/dismiss-stopped", {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify({ jobId: "stopped-job", stopToken }),
    });
  const delayed = request(activeStopToken);
  activeStopToken = "stop-S2";

  const staleResponse = await dashboard(delayed);
  expect(staleResponse.status).toBe(409);
  expect(await staleResponse.json()).toEqual({ error: "conflict" });
  expect(calls).toEqual([{ jobId: "stopped-job", stopToken: "stop-S1" }]);

  const currentResponse = await dashboard(request(activeStopToken));
  expect(currentResponse.status).toBe(200);
  expect(await currentResponse.json()).toEqual({
    status: "dismissed",
    jobId: "stopped-job",
    stopToken: "stop-S2",
  });
  expect(calls).toEqual([
    { jobId: "stopped-job", stopToken: "stop-S1" },
    { jobId: "stopped-job", stopToken: "stop-S2" },
  ]);
});

test("dashboard stopped-card dismissal fails closed when the adapter is unavailable", async () => {
  const dashboard = handler();
  const response = await dashboard(
    new Request("http://localhost/dashboard/api/dismiss-stopped", {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify({ jobId: "stopped-job", stopToken: "stop-S1" }),
    }),
  );
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: "stopped_dismissal_adapter_unavailable" });
});

test("completed-card dismissal is local and a later review request supersedes it", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const repository = {
      id: "repo",
      provider: "github" as const,
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
    };
    const headSha = "a".repeat(40);
    seedRepositories(repositories, [repository]);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "webhook",
      requestedAt: "2026-08-20T00:00:00.000Z",
    });
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      status: "RESOLVED",
      reviewState: "APPROVED",
      requestEpoch: "2026-08-20T00:00:00.000Z",
      submittedAt: "2026-08-21T00:00:00.000Z",
    });
    const consumedRequest = database.sqlite
      .query<{ cleared_at: string | null }, [string, number]>(
        "SELECT cleared_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ?",
      )
      .get(repository.id, 7);
    expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
    const card = repositories
      .dashboardStatus()
      .cards.find((item) => item.kind === "COMPLETED" && item.pullRequestNumber === 7);
    if (!card || card.kind !== "COMPLETED") throw new Error("expected completed card");
    expect(repositories.dismissCompletedCard(repository.id, 7, headSha, card.submittedAt, card.dismissalEpoch)).toBe(
      "dismissed",
    );
    expect(repositories.dashboardStatus().completedReviews).toEqual([]);
    expect(
      database.sqlite
        .query<{ cleared_at: string | null }, [string, number]>(
          "SELECT cleared_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ?",
        )
        .get(repository.id, 7),
    ).toEqual(consumedRequest);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "webhook",
      requestedAt: "2026-08-22T00:00:00.000Z",
    });
    expect(repositories.dashboardStatus().completedReviews).toMatchObject([
      { repositoryId: repository.id, pullRequestNumber: 7, headSha },
    ]);
    expect(
      repositories.recordCiAndEnqueue(
        repository.id,
        7,
        headSha,
        "PASSED",
        undefined,
        reviewJobIdentity("b".repeat(40), repository),
      ),
    ).toBeTruthy();
  } finally {
    database.close();
  }
});

test("completed-card dismissal hides a local provisional completion without remote resolved evidence", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const repository = {
      id: "repo",
      provider: "github" as const,
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
    };
    const headSha = "d".repeat(40);
    seedRepositories(repositories, [repository]);
    const queued = repositories.recordCiAndEnqueue(
      repository.id,
      8,
      headSha,
      "PASSED",
      undefined,
      reviewJobIdentity("b".repeat(40), repository),
    );
    markLocalReady(repositories);
    const running = repositories.claimNextReviewJob();
    if (!queued || !running?.claimToken) throw new Error("expected a claimed local review");
    repositories.completeReviewJob(running.id, running.claimToken, "APPROVED", {
      publicationBody: "<!-- parang:local-dismiss -->",
    });
    expect(repositories.dashboardStatus().cards).toMatchObject([
      { kind: "COMPLETED", repositoryId: repository.id, pullRequestNumber: 8, headSha },
    ]);
    const card = repositories.dashboardStatus().cards[0];
    if (card?.kind !== "COMPLETED") throw new Error("expected local completion");
    expect(repositories.dismissCompletedCard(repository.id, 8, headSha, card.submittedAt, card.dismissalEpoch)).toBe(
      "dismissed",
    );
    expect(
      repositories
        .dashboardStatus()
        .cards.some((card) => card.repositoryId === repository.id && card.pullRequestNumber === 8),
    ).toBeFalse();
  } finally {
    database.close();
  }
});

test("repository policy transition keeps live A visible until retirement and admits current B", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const repository = {
      id: "repo",
      provider: "github" as const,
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
      reviewConfigId: "c".repeat(64),
      policyDigest: "f".repeat(64),
    };
    const headSha = "9".repeat(40);
    repositories.upsertRepository(repository);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 9,
      headSha,
      source: "poll",
      requestedAt: "2026-08-29T10:09:00.000Z",
    });
    const description = createDescriptionObservationV1({ title: "Policy A", body: "durable description" });
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 9,
      headSha,
      baseSha: "b".repeat(40),
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    });
    const queued = repositories.recordCiAndEnqueue(repository.id, 9, headSha, "PASSED", undefined, {
      baseSha: "b".repeat(40),
      reviewConfigId: repository.reviewConfigId,
      policyDigest: repository.policyDigest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      ...passingCiProof,
    });
    markLocalReady(repositories);
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken) throw new Error("expected a live claimed review");
    expect(repositories.dashboardStatus().cards).toMatchObject([{ kind: "RUNNING", jobId: claimed.id }]);

    const policyB = "1".repeat(64);
    repositories.upsertRepository({ ...repository, policyDigest: policyB });

    expect(repositories.dashboardStatus().cards).toMatchObject([{ kind: "RUNNING", jobId: claimed.id }]);
    repositories.failReviewJob(claimed.id, claimed.claimToken, "policy superseded");
    expect(repositories.dashboardStatus().cards).toMatchObject([
      {
        kind: "REQUESTED_AWAITING_CI",
        ciRunning: false,
        repositoryId: repository.id,
        pullRequestNumber: 9,
        headSha,
      },
    ]);
    const currentB = repositories.recordCiAndEnqueue(repository.id, 9, headSha, "PASSED", undefined, {
      baseSha: "b".repeat(40),
      reviewConfigId: repository.reviewConfigId,
      policyDigest: policyB,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      ...passingCiProof,
    });
    expect(currentB?.policyDigest).toBe(policyB);
    expect(repositories.dashboardStatus().cards).toMatchObject([{ kind: "QUEUED", jobId: currentB!.id }]);
  } finally {
    database.close();
  }
});

test("a newer description leaves the running review of description A in place", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const repository = {
      id: "repo-description",
      provider: "github" as const,
      externalId: "acme/description",
      owner: "acme",
      name: "description",
      defaultBranch: "main",
      enabled: true,
      reviewConfigId: "c".repeat(64),
      policyDigest: "f".repeat(64),
    };
    const headSha = "8".repeat(40);
    const baseSha = "b".repeat(40);
    repositories.upsertRepository(repository);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 8,
      headSha,
      source: "poll",
      requestedAt: "2026-08-29T10:08:00.000Z",
    });
    const descriptionA = createDescriptionObservationV1({ title: "Description A", body: "first" });
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 8,
      headSha,
      baseSha,
      observedDescriptionDigest: descriptionA.observedDescriptionDigest,
      projectionDigest: descriptionA.projection.projectionDigest,
      projection: descriptionA.projection,
    });
    repositories.recordCiAndEnqueue(repository.id, 8, headSha, "PASSED", undefined, {
      baseSha,
      reviewConfigId: repository.reviewConfigId,
      policyDigest: repository.policyDigest,
      observedDescriptionDigest: descriptionA.observedDescriptionDigest,
      projectionDigest: descriptionA.projection.projectionDigest,
      ...passingCiProof,
    });
    markLocalReady(repositories);
    const claimedA = repositories.claimNextReviewJob();
    if (!claimedA?.claimToken) throw new Error("expected live description A job");
    expect(repositories.dashboardStatus().cards).toMatchObject([{ kind: "RUNNING", jobId: claimedA.id }]);

    const descriptionB = createDescriptionObservationV1({ title: "Description B", body: "second" });
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 8,
      headSha,
      baseSha,
      observedDescriptionDigest: descriptionB.observedDescriptionDigest,
      projectionDigest: descriptionB.projection.projectionDigest,
      projection: descriptionB.projection,
    });
    expect(repositories.dashboardStatus().cards).toMatchObject([
      { kind: "RUNNING", jobId: claimedA.id, pullRequestNumber: 8, headSha },
    ]);
    const currentB = repositories.recordCiAndEnqueue(repository.id, 8, headSha, "PASSED", undefined, {
      baseSha,
      reviewConfigId: repository.reviewConfigId,
      policyDigest: repository.policyDigest,
      observedDescriptionDigest: descriptionB.observedDescriptionDigest,
      projectionDigest: descriptionB.projection.projectionDigest,
      ...passingCiProof,
    });
    // The claimed review is the analysis of this head; the edit does not replace it.
    expect(currentB).toMatchObject({
      id: claimedA.id,
      state: "RUNNING",
      observedDescriptionDigest: descriptionA.observedDescriptionDigest,
    });
    expect(repositories.dashboardStatus().cards).toMatchObject([{ kind: "RUNNING", jobId: claimedA.id }]);
  } finally {
    database.close();
  }
});

test("dashboard cancellation cannot cross a v2 publication fence", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const repository = {
      id: "repo",
      provider: "github" as const,
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
      reviewConfigId: "c".repeat(64),
      policyDigest: "f".repeat(64),
      githubHost: "github.com",
    };
    const headSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    repositories.upsertRepository(repository);
    const requestEpoch = "2026-08-29T08:00:00.000Z";
    const observation = createDescriptionObservationV1({ title: "Dashboard fence", body: "exact authority" });
    const descriptionSnapshotKey = makeDescriptionSnapshotKey({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      baseSha,
      observedDescriptionDigest: observation.observedDescriptionDigest,
    });
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      baseSha,
      observedDescriptionDigest: observation.observedDescriptionDigest,
      projectionDigest: observation.projection.projectionDigest,
      projection: observation.projection,
    });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: requestEpoch,
    });
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, {
      baseSha,
      reviewConfigId: repository.reviewConfigId,
      policyDigest: repository.policyDigest,
      observedDescriptionDigest: observation.observedDescriptionDigest,
      projectionDigest: observation.projection.projectionDigest,
      ...passingCiProof,
    });
    markLocalReady(repositories);
    const committed = repositories.claimNextReviewJob();
    if (!committed?.claimToken) throw new Error("expected a claimed review job");
    const identity = {
      channel: "ci_failure" as const,
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      baseSha,
      verdict: "APPROVED" as const,
      evidenceEpoch: committed.evidenceEpoch!,
      requestEpoch,
      reviewConfigId: repository.reviewConfigId,
      policyDigest: repository.policyDigest,
      observedDescriptionDigest: observation.observedDescriptionDigest,
      projectionDigest: observation.projection.projectionDigest,
      descriptionSnapshotKey,
    };
    const body = `review\n${publicationMarkerV2(identity)}`;
    const publication = repositories.materializePublicationIntentV2({
      ...identity,
      body,
      publisherUserId: "12345",
      publisherLogin: "parang-reviewer",
      publisherHost: "github.com",
    });
    const reservation = repositories.reservePublicationIntentV2(publication.intentId, publication.actionId, {
      jobId: committed.id,
      jobEpoch: committed.evidenceEpoch!,
      jobClaimToken: committed.claimToken,
    });
    if (!reservation) throw new Error("expected publication reservation");
    expect(
      repositories.fencePublicationV2({
        ...publication,
        actionKey: publicationActionKeyV2(identity),
        bodyDigest: publicationBodyDigestV2(body),
        publisherUserId: "12345",
        publisherHost: "github.com",
        claimToken: reservation.claimToken,
        target: "formal_review",
      }),
    ).toBeTrue();
    expect(repositories.cancelDashboardJob(committed.id, "cancelled_by_dashboard")).toEqual({ outcome: "terminal" });

    repositories.recordCiAndEnqueue(repository.id, 8, headSha, "PASSED", undefined, {
      baseSha,
      reviewConfigId: repository.reviewConfigId,
      policyDigest: repository.policyDigest,
      ...reviewDescriptionIdentity,
      ...passingCiProof,
    });
    const cancelled = repositories.claimNextReviewJob();
    if (!cancelled?.claimToken) throw new Error("expected a second claimed review job");
    expect(repositories.cancelDashboardJob(cancelled.id, "cancelled_by_dashboard")).toMatchObject({
      outcome: "cancelled",
      jobId: cancelled.id,
    });
    expect(
      repositories.reservePublicationIntentV2(publication.intentId, publication.actionId, {
        jobId: cancelled.id,
        jobEpoch: cancelled.evidenceEpoch!,
        jobClaimToken: cancelled.claimToken!,
      }),
    ).toBeNull();
  } finally {
    database.close();
  }
});

test("a dashboard-cancelled exact-head job cannot be resurrected by a later enqueue", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const repository = {
      id: "repo",
      provider: "github" as const,
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
    };
    const headSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    seedRepositories(repositories, [repository]);
    const first = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      headSha,
      "PASSED",
      undefined,
      reviewJobIdentity(baseSha, repository),
    );
    if (!first) throw new Error("expected a queued review job");
    expect(repositories.cancelDashboardJob(first.id, "cancelled_by_dashboard")).toMatchObject({
      outcome: "cancelled",
      jobId: first.id,
    });
    expect(
      repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        headSha,
        reviewJobIdentity(baseSha, repository),
        undefined,
        true,
      ),
    ).toBeNull();
    expect(repositories.operatorRetryDisposition(first.id)).toMatchObject({
      outcome: "retryable",
      stopToken: expect.any(String),
    });
    markLocalReady(repositories);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("dashboard status derives exact PR URLs from configured repository identity", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const repository = {
      id: "repo",
      provider: "github" as const,
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
      githubHost: "ghe.example.test",
    };
    seedRepositories(repositories, [repository], repository.githubHost);
    recordCurrentCiSnapshot(repositories, repository.id, 7, "a".repeat(40), "PENDING", undefined, true);
    repositories.recordCiAndEnqueue(
      repository.id,
      8,
      "b".repeat(40),
      "PASSED",
      undefined,
      reviewJobIdentity("d".repeat(40), repository),
    );

    const status = repositories.dashboardStatus();
    expect(status.jobs[0]?.pullRequestUrl).toBe("https://ghe.example.test/acme/widget/pull/8");
    expect(status.waitingForCi[0]?.pullRequestUrl).toBe("https://ghe.example.test/acme/widget/pull/7");
  } finally {
    database.close();
  }
});

test("dashboard completed lane renders only the server-projected review evidence", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({
      id: "repo",
      provider: "github",
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
    });
    repositories.recordCompletedReviewSnapshot({
      repositoryId: "repo",
      pullRequestNumber: 9,
      headSha: "e".repeat(40),
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-20T00:01:00.000Z",
    });
    const status = repositories.dashboardStatus();
    expect(status.completedReviews).toEqual([
      {
        repositoryId: "repo",
        pullRequestNumber: 9,
        pullRequestUrl: "https://github.com/acme/widget/pull/9",
        headSha: "e".repeat(40),
        reviewState: "APPROVED",
        submittedAt: "2026-08-20T00:01:00.000Z",
      },
    ]);
    const page = await (
      await handler({ status: () => status })(
        new Request("http://localhost/dashboard", { headers: { authorization: auth } }),
      )
    ).text();
    expect(page).toContain("renderTypedCard");
    expect(page).toContain("drawCards");
    expect(page).toContain("overviewCardBadge");
    expect(page).toContain("Changes requested");
    expect(page).toContain("Approved");
    expect(page).toContain("tone-warn");
    expect(page).toContain("tone-merged");
    expect(page).not.toContain("startsWith('APPROVED')");
  } finally {
    database.close();
  }
});
test("dashboard exposes strict administration controls and renders the PR card UI", async () => {
  const page = await (
    await handler()(new Request("http://localhost/dashboard", { headers: { authorization: auth } }))
  ).text();
  expect(page).toContain("Stop this review?");
  expect(page).not.toContain('id="refresh"');
  expect(page).not.toContain('id="open-review"');
  expect(page).not.toContain("$('refresh').onclick");
  expect(page).not.toContain("$('open-review').onclick");
  expect(page).toContain("Inactive");
  expect(page).toContain("uiSelect");
  expect(page).toContain("Critical");
  expect(page).toContain("Normal");
  expect(page).toContain("Low");
  expect(page).not.toContain("priorityLabels");
  expect(page).toContain('<dialog id="stop-dialog" aria-labelledby="stop-title">');
  expect(page).toContain("showModal");
  expect(page).toContain("confirmDialog");
  expect(page).toContain("setInterval(refresh,5000)");
  expect(page).toContain("history.replaceState(null,'','#'+name)");
  expect(page).toContain("routeHash()");
  expect(page).toContain('id="metric-completed"');
  expect(page).toContain('id="metric-inactive"');
  expect(page).not.toContain('id="metric-ci"');
  expect(page).not.toContain('id="metric-concurrency"');
  expect(page.indexOf('id="metric-active"')).toBeLessThan(page.indexOf('id="metric-queued"'));
  expect(page.indexOf('id="metric-queued"')).toBeLessThan(page.indexOf('id="metric-completed"'));
  expect(page.indexOf('id="metric-completed"')).toBeLessThan(page.indexOf('id="metric-inactive"'));
  expect(page).toContain('id="disabled-environment-drain" role="status" hidden');
  expect(page).toContain("['Inactive', []]");
  expect(page).toContain("state.refreshPending");
  expect(page).toContain("renderTypedCard");
  expect(page).toContain("item.mergedWithoutFix");
  expect(page).toContain("/dashboard/api/dismiss");
});
test("dashboard repository admission is bound to the configured provider host", async () => {
  const added: string[] = [];
  const dashboard = handler(
    {
      repositories: {
        list: () => [],
        status: () => [],
        add: (repository) => {
          added.push(repository.externalId);
          return undefined;
        },
        remove: () => true,
      },
    },
    "ghe.example",
  );
  const post = (repositoryUrl: string) =>
    new Request("http://localhost/dashboard/api/repositories", {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify({
        repositoryUrl,
        defaultBranch: "main",
        enabled: true,
        requirePassedCi: true,
        autoSelfReview: true,
      }),
    });
  expect((await dashboard(post("https://github.com/acme/widget"))).status).toBe(400);
  expect((await dashboard(post("https://ghe.example/acme/widget"))).status).toBe(201);
  expect(added).toEqual(["acme/widget"]);
});

test("dashboard enabled duplicate preserves production CI and webhook policy without mutation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const repository: RepositoryConfig = {
      id: "custom/repository-id",
      provider: "github",
      externalId: "Acme/Widget",
      owner: "Acme",
      name: "Widget",
      defaultBranch: "main",
      enabled: true,
      requirePassedCi: true,
      requiredCiChecks: ["security"],
      ciSource: "graphql_status_check_rollup",
      useWebhook: true,
    };
    seedRepositories(repositories, [repository]);
    const gateway = {
      getPullRequest: async () => ({
        number: 7,
        headRefOid: "a".repeat(40),
        baseRefOid: "b".repeat(40),
        baseRefName: "main",
        title: "Unrelated passing CI",
        body: "The required security check is absent.",
        state: "OPEN",
        isDraft: false,
      }),
      getPullRequestGraphQlChecks: async () => [{ name: "unrelated", state: "SUCCESS", bucket: "pass" }],
    } as unknown as GhGateway;
    const api = createProductionRepositoryCliApi({
      config: { providers: {} },
      repositories,
      gateway,
      webhookUrl: "",
      webhookSecret: "",
    });
    const dashboard = handler({ repositories: api });
    const before = database.sqlite.query("SELECT * FROM repositories").all();
    for (const externalId of ["acme/widget", "Acme/Widget"]) {
      const duplicate = await dashboard(
        new Request("http://localhost/dashboard/api/repositories", {
          method: "POST",
          headers: { authorization: auth, "content-type": "application/json" },
          body: JSON.stringify({
            repositoryUrl: `https://github.com/${externalId}`,
            defaultBranch: "develop",
            enabled: true,
            requirePassedCi: false,
            autoSelfReview: true,
          }),
        }),
      );
      expect(duplicate.status).toBe(409);
      expect(await duplicate.json()).toEqual({ error: "repository_already_configured", id: repository.id });
      expect(database.sqlite.query("SELECT * FROM repositories").all()).toEqual(before);
    }
    await expect(api.add({ ...repository, requiredCiChecks: [], useWebhook: false })).rejects.toThrow(
      "already configured",
    );
    expect(database.sqlite.query("SELECT * FROM repositories").all()).toEqual(before);
    // The stored policy still requires the absent "security" check: automatic admission stays closed.
    expect(repositories.getEnabledRepository(repository.id)).toMatchObject({
      requirePassedCi: true,
      requiredCiChecks: ["security"],
    });
    expect(
      repositories.recordCiAndEnqueue(repository.id, 7, "a".repeat(40), "PENDING", undefined, {
        baseSha: "b".repeat(40),
        reviewConfigId: policyReviewConfigId(repository, "github.com"),
        policyDigest: gjcReviewPolicyDigest(),
      }),
    ).toBeNull();
    expect(database.sqlite.query("SELECT id FROM review_jobs").all()).toEqual([]);
  } finally {
    database.close();
  }
});

test("dashboard re-adding a removed repository relists the same row and keeps its queued work", async () => {
  const externalId = "Yeachan-Heo/Gajae-Code";
  const defaultId = `github-${createHash("sha256").update(externalId.toLowerCase()).digest("hex")}`;
  const legacyId = `github-${createHash("sha256").update(externalId).digest("hex")}`;
  for (const id of [defaultId, legacyId, "custom/repository-id"]) {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const repository: RepositoryConfig = {
        id,
        provider: "github",
        externalId,
        owner: "Yeachan-Heo",
        name: "Gajae-Code",
        defaultBranch: "main",
        enabled: true,
        requirePassedCi: true,
        requiredCiChecks: ["security"],
        ciSource: "graphql_status_check_rollup",
        autoSelfReview: false,
      };
      const reviewConfigId = policyReviewConfigId(repository, "github.com");
      seedRepositories(repositories, [repository]);
      const stale = repositories.recordCiAndEnqueue(
        id,
        7,
        "a".repeat(40),
        "PASSED",
        undefined,
        reviewJobIdentity("b".repeat(40), repository),
      );
      if (!stale) throw new Error("expected queued work before removing the repository");
      const api = createProductionRepositoryCliApi({
        config: { providers: {} },
        repositories,
        gateway: {} as GhGateway,
        webhookUrl: "",
        webhookSecret: "",
      });
      const runtime = { refreshCi: async () => undefined };
      const dashboard = handler(createDashboardControls(repositories, api, createReviewIngress(repositories, runtime)));
      const removed = await dashboard(
        new Request(`http://localhost/dashboard/api/repositories/${encodeURIComponent(id)}`, {
          method: "DELETE",
          headers: { authorization: auth },
        }),
      );
      expect(removed.status).toBe(200);
      expect(repositories.listRepositories()).toMatchObject([{ id, listed: false, enabled: false, reviewConfigId }]);

      const request = (urlExternalId: string) =>
        new Request("http://localhost/dashboard/api/repositories", {
          method: "POST",
          headers: { authorization: auth, "content-type": "application/json" },
          body: JSON.stringify({
            repositoryUrl: `https://github.com/${urlExternalId}`,
            defaultBranch: "develop",
            enabled: true,
            requirePassedCi: false,
            autoSelfReview: true,
          }),
        });
      for (const urlExternalId of [externalId.toLowerCase(), externalId]) {
        const disabled = repositories.listRepositories()[0]!;
        expect(disabled.reviewConfigId).toBe(reviewConfigId);
        const added = await dashboard(request(urlExternalId));
        expect(added.status).toBe(201);
        expect(await added.json()).toEqual({ status: "added", id });
        expect(repositories.listRepositories()).toHaveLength(1);
        expect(repositories.listRepositories()).toMatchObject([
          {
            id,
            externalId,
            owner: "Yeachan-Heo",
            name: "Gajae-Code",
            defaultBranch: "main",
            enabled: true,
            listed: true,
            requirePassedCi: true,
            requiredCiChecks: ["security"],
            ciSource: "graphql_status_check_rollup",
            useWebhook: disabled.useWebhook,
            autoSelfReview: false,
            reviewConfigId,
          },
        ]);
        // Neither Remove nor re-adding cancels work that was already queued.
        expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(stale.id)).toEqual({
          state: "QUEUED",
        });
        await api.remove(id);
      }
    } finally {
      database.close();
    }
  }
});

test("dashboard repository creation never reports a derived ID for a conflicting persisted identity", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.createRepository({
      id: "legacy-widget",
      provider: "github",
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
    });
    const dashboard = handler({
      repositories: {
        list: () => [],
        status: () => [],
        add: (repository) => {
          repositories.upsertRepository(repository);
          return undefined;
        },
        remove: (id) => repositories.removeRepository(id),
      },
    });
    const request = (name: string) =>
      new Request("http://localhost/dashboard/api/repositories", {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify({
          repositoryUrl: `https://github.com/acme/${name}`,
          defaultBranch: "develop",
          enabled: false,
          requirePassedCi: true,
          autoSelfReview: true,
        }),
      });

    const conflict = await dashboard(request("widget"));
    expect(conflict.status).toBe(422);
    expect(await conflict.json()).toMatchObject({ error: expect.stringContaining("legacy-widget") });
    expect(repositories.listRepositories()).toMatchObject([
      { id: "legacy-widget", externalId: "acme/widget", defaultBranch: "main", enabled: true },
    ]);

    const created = await dashboard(request("other"));
    expect(created.status).toBe(201);
    const response = (await created.json()) as { id: string; status: string };
    expect(response.status).toBe("added");
    expect(repositories.listRepositories().find((row) => row.externalId === "acme/other")?.id).toBe(response.id);
    const repeated = await dashboard(request("other"));
    expect(repeated.status).toBe(201);
    expect(await repeated.json()).toEqual(response);
  } finally {
    database.close();
  }
});

test("dashboard repository creation enforces canonical GitHub URLs before adapter availability", async () => {
  const added: unknown[] = [];
  const dashboard = handler({
    repositories: {
      list: () => [],
      status: () => [],
      add: (repository) => {
        added.push(repository);
        return undefined;
      },
      remove: () => false,
    },
  });
  const body = (repositoryUrl: string): Record<string, unknown> => ({
    repositoryUrl,
    defaultBranch: "main",
    enabled: true,
    requirePassedCi: true,
    autoSelfReview: true,
  });
  const request = (value: Record<string, unknown>) =>
    new Request("http://localhost/dashboard/api/repositories", {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify(value),
    });

  for (const repositoryUrl of [
    "https://github.com/a/a",
    "https://github.com/a/.github",
    `https://github.com/${"a".repeat(39)}/${"a".repeat(100)}`,
  ]) {
    expect((await dashboard(request(body(repositoryUrl)))).status).toBe(201);
  }
  const addedCount = added.length;
  for (const repositoryUrl of [
    " https://github.com/acme/widget",
    "http://github.com/acme/widget",
    "https://GITHUB.com/acme/widget",
    "https://github.com./acme/widget",
    "https://github.com:443/acme/widget",
    "https://user@github.com/acme/widget",
    "https://github.com/acme/widget?tab=readme",
    "https://github.com/acme/widget#readme",
    "https://github.com/acme/widget/",
    "https://github.com/acme/./widget",
    "https:\\github.com\\acme\\widget",
    "https://github.com/acme%2Fwidget",
    "https://github.com/acme",
    "https://github.com/acme/widget/issues",
    "https://github.com/-acme/widget",
    "https://github.com/acme-/widget",
    "https://github.com/acme/.",
    "https://github.com/acme/..",
    "https://github.com/acme/위젯",
    `https://github.com/${"a".repeat(40)}/widget`,
    `https://github.com/acme/${"a".repeat(101)}`,
  ]) {
    expect((await dashboard(request(body(repositoryUrl)))).status).toBe(400);
  }
  expect((await dashboard(request({ ...body("https://github.com/acme/widget"), enabled: "true" }))).status).toBe(400);
  expect((await dashboard(request({ repositoryUrl: "https://github.com/acme/widget" }))).status).toBe(400);
  for (const autoSelfReview of [null, "true", 1, {}, []]) {
    expect((await dashboard(request({ ...body("https://github.com/acme/widget"), autoSelfReview }))).status).toBe(400);
  }
  const missingAutoSelfReview = body("https://github.com/acme/widget");
  delete missingAutoSelfReview.autoSelfReview;
  expect((await dashboard(request(missingAutoSelfReview))).status).toBe(400);
  expect((await dashboard(request({ ...body("https://github.com/acme/widget"), autoSelfReviews: true }))).status).toBe(
    400,
  );
  expect(added).toHaveLength(addedCount);
  expect((await dashboard(request({ ...body("https://github.com/acme/widget"), autoSelfReview: false }))).status).toBe(
    201,
  );
  expect(added.at(-1)).toMatchObject({ autoSelfReview: false });
  expect(added.at(-1)).not.toHaveProperty("commentOnSelfReview");

  const unavailable = handler();
  expect((await unavailable(request({ repositoryUrl: "not a URL" }))).status).toBe(400);
  expect((await unavailable(request(body("https://github.com/acme/widget")))).status).toBe(503);
});

test("dashboard repository form submits only the URL creation contract", async () => {
  const page = await (
    await handler()(new Request("http://localhost/dashboard", { headers: { authorization: auth } }))
  ).text();
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  if (script === undefined) throw new Error("dashboard script is missing");
  const start = script.indexOf("$('repository-form').onsubmit");
  const end = script.indexOf("function executionTime", start);
  if (start < 0 || end < 0) throw new Error("dashboard repository form handler is missing");

  const form = {
    elements: {
      enabled: { checked: false },
      requirePassedCi: { checked: false },
      autoSelfReview: { checked: false },
    },
    reset: () => {
      resets++;
      form.elements.enabled.checked = true;
      form.elements.requirePassedCi.checked = true;
      form.elements.autoSelfReview.checked = true;
    },
    onsubmit: undefined as undefined | ((event: { preventDefault(): void; currentTarget: unknown }) => Promise<void>),
  };
  let resets = 0;
  const message = { textContent: "", error: false };
  let rejectSave = false;
  const event: { preventDefault(): void; currentTarget: unknown } = { preventDefault: () => {}, currentTarget: form };
  const refresh = { onclick: undefined as undefined | (() => Promise<void>) };
  const requests: Array<{ path: string; body: unknown }> = [];
  let refreshes = 0;
  class FakeFormData {
    get(name: string): string | null {
      return (
        {
          repositoryUrl: "https://github.com/Yeachan-Heo/gajae-code",
          defaultBranch: "release/2026.09",
          enabled: null,
          requirePassedCi: "on",
          autoSelfReview: null,
        }[name] ?? null
      );
    }
  }
  new Function("$", "FormData", "call", "jsonOptions", "say", "refreshRepositories", script.slice(start, end))(
    (id: string) => (id === "repository-form" ? form : id === "repository-message" ? message : refresh),
    FakeFormData,
    async (path: string, options: { body: string }) => {
      requests.push({ path, body: JSON.parse(options.body) });
      if (rejectSave) throw new Error("Registration failed.");
      // As in a browser: once the handler awaits, the event has been dispatched and currentTarget is null.
      event.currentTarget = null;
    },
    (body: unknown) => ({ body: JSON.stringify(body) }),
    (node: { textContent: string; error: boolean }, text: string, error = false) => {
      node.textContent = text;
      node.error = error;
    },
    async () => {
      refreshes++;
    },
  );
  const submit = form.onsubmit;
  if (submit === undefined) throw new Error("dashboard repository form submit handler is missing");
  await submit(event);

  expect(requests).toEqual([
    {
      path: "/dashboard/api/repositories",
      body: {
        repositoryUrl: "https://github.com/Yeachan-Heo/gajae-code",
        defaultBranch: "release/2026.09",
        enabled: false,
        requirePassedCi: true,
        autoSelfReview: false,
      },
    },
  ]);
  expect(message.textContent).toBe("Repository added.");
  expect(resets).toBe(1);
  expect(form.elements).toEqual({
    enabled: { checked: true },
    requirePassedCi: { checked: true },
    autoSelfReview: { checked: true },
  });
  expect(refreshes).toBe(1);
  expect(message.error).toBeFalse();

  rejectSave = true;
  form.elements.autoSelfReview.checked = false;
  event.currentTarget = form;
  await submit(event);
  expect(message).toEqual({ textContent: "Registration failed.", error: true });
  expect(resets).toBe(1);
  expect(refreshes).toBe(1);
  expect(form.elements.autoSelfReview.checked).toBeFalse();
});

test("dashboard auto self-review control saves only scheduling, reloads OFF, and rolls back failures independently", async () => {
  for (const enabled of [false, true]) {
    const app = await createDashboardApp();
    const repository = app.preview.state.repositories.find((candidate) => candidate.id === "repo-acme-api")!;
    (repository as { enabled: boolean }).enabled = enabled;
    (repository as { autoSelfReview?: boolean }).autoSelfReview = false;
    await app.click("[data-tab=repositories]");
    const card = [...app.document.querySelectorAll(".repo-card")].find((node) =>
      node.textContent?.includes("acme/api"),
    ) as HTMLDetailsElement;
    card.open = true;
    await app.settle();
    const control = (key: string) =>
      [...card.querySelectorAll<HTMLInputElement>("input")].find((input) => input.dataset[key] === "true")!;
    const auto = control("autoSelfReview");
    expect(auto.getAttribute("aria-label")).toBe("Auto self-review for acme/api");
    expect(auto.checked).toBe(false);
    expect(card.querySelector("input[data-commentOnSelfReview]")).toBeNull();

    auto.checked = true;
    auto.dispatchEvent(new app.window.Event("change", { bubbles: true }));
    await app.settle();
    expect(app.preview.state.writes).toContain('repository:update:repo-acme-api:{"autoSelfReview":true}');
    expect(control("autoSelfReview").checked).toBe(true);
    expect(repository.autoSelfReview).toBe(true);
    expect(app.document.querySelector("#repository-message")?.textContent).toBe(
      "Auto self-review on. New self reviews also require Automatic reviews.",
    );

    app.preview.state.failRepositoryUpdate = true;
    const failed = control("autoSelfReview");
    failed.checked = false;
    failed.dispatchEvent(new app.window.Event("change", { bubbles: true }));
    await app.settle();
    expect(control("autoSelfReview").checked).toBe(true);
    expect(control("autoSelfReview").disabled).toBe(false);
    expect(app.document.querySelector("#repository-message")?.textContent).toBe("Scheduling save failed.");
    expect(repository.autoSelfReview).toBe(true);

    app.preview.state.failRepositoryUpdate = false;
    const off = control("autoSelfReview");
    off.checked = false;
    off.dispatchEvent(new app.window.Event("change", { bubbles: true }));
    await app.settle();
    expect(control("autoSelfReview").checked).toBe(false);
    expect(app.document.querySelector("#repository-message")?.textContent).toBe(
      "Auto self-review off. Already admitted queued and running reviews, including retries, continue.",
    );

    const parent = control("enabled");
    parent.checked = !enabled;
    parent.dispatchEvent(new app.window.Event("change", { bubbles: true }));
    await app.settle();
    expect(app.preview.state.writes.at(-1)).toBe(
      `repository:update:repo-acme-api:${JSON.stringify({ enabled: !enabled })}`,
    );
    expect(repository.enabled).toBe(!enabled);
    expect(repository.autoSelfReview).toBe(false);
    expect(control("autoSelfReview").checked).toBe(false);
  }
});
test("dashboard management route validates CAS and reports stale revisions explicitly", async () => {
  const calls: unknown[] = [];
  const dashboard = handler({
    repositories: {
      list: () => [],
      status: () => [],
      add: () => undefined,
      remove: () => false,
      setManaged: (id, managed, revision) => {
        calls.push({ id, managed, revision });
        if (id === "missing") return { kind: "not_found" };
        if (revision !== 3) return { kind: "conflict", managed: true, revision: 3 };
        return { kind: "updated", managed, revision: 4 };
      },
    },
  });
  const request = (body: unknown, method = "POST") =>
    dashboard(
      new Request("http://localhost/dashboard/api/repositories/management", {
        method,
        headers: { authorization: auth, "content-type": "application/json" },
        ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
      }),
    );
  expect((await request({}, "GET")).status).toBe(405);
  for (const body of [
    {},
    { repositoryId: "repo", managed: false, expectedRevision: -1 },
    { repositoryId: "repo", managed: false, expectedRevision: 1.5 },
    { repositoryId: "repo", managed: false, expectedRevision: 3, extra: true },
  ])
    expect((await request(body)).status).toBe(400);
  expect(calls).toEqual([]);
  expect((await request({ repositoryId: "missing", managed: false, expectedRevision: 3 })).status).toBe(404);
  const stale = await request({ repositoryId: "repo", managed: false, expectedRevision: 2 });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ code: "management_conflict", managed: true, revision: 3 });
  const updated = await request({ repositoryId: "repo", managed: false, expectedRevision: 3 });
  expect(updated.status).toBe(200);
  expect(await updated.json()).toEqual({ status: "updated", managed: false, revision: 4 });
});

test("dashboard settings route saves the PR notice switch", async () => {
  const patches: unknown[] = [];
  const dashboard = handler({
    repositories: {
      list: () => [
        {
          id: "repo",
          provider: "github",
          externalId: "acme/repo",
          owner: "acme",
          name: "repo",
          defaultBranch: "main",
          enabled: true,
        },
      ],
      status: () => [],
      add: () => undefined,
      remove: () => false,
      update: async (id, patch) => {
        patches.push({ id, patch });
        return { repository: {} as RepositoryConfig, outcome: "updated", reviewsRequeued: false };
      },
    },
  });
  const saved = await dashboard(
    new Request("http://localhost/dashboard/api/repositories/settings", {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify({ repositoryId: "repo", prNotices: false }),
    }),
  );
  expect(saved.status).toBe(200);
  expect(await saved.json()).toEqual({
    status: "updated",
    repositoryId: "repo",
    prNotices: false,
    reviewsRequeued: false,
  });
  expect(patches).toEqual([{ id: "repo", patch: { prNotices: false } }]);
});

test("dashboard settings route persists an auto-only patch and returns saved OFF on reload", async () => {
  const repository: RepositoryConfig = {
    id: "repo",
    provider: "github",
    externalId: "acme/repo",
    owner: "acme",
    name: "repo",
    defaultBranch: "main",
    enabled: false,
    autoSelfReview: true,
  };
  const patches: unknown[] = [];
  const dashboard = handler({
    repositories: {
      list: () => [repository],
      status: () => [],
      add: () => undefined,
      remove: () => false,
      update: async (id, patch) => {
        patches.push({ id, patch });
        Object.assign(repository, patch);
        return { repository, outcome: "updated", reviewsRequeued: false };
      },
    },
  });
  const saved = await dashboard(
    new Request("http://localhost/dashboard/api/repositories/settings", {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify({ repositoryId: "repo", autoSelfReview: false }),
    }),
  );
  expect(saved.status).toBe(200);
  expect(await saved.json()).toEqual({
    status: "updated",
    repositoryId: "repo",
    autoSelfReview: false,
    reviewsRequeued: false,
  });
  expect(patches).toEqual([{ id: "repo", patch: { autoSelfReview: false } }]);
  const reloaded = await dashboard(
    new Request("http://localhost/dashboard/api/repositories", { headers: { authorization: auth } }),
  );
  const listed = await reloaded.json();
  expect(listed).toMatchObject([{ enabled: false, autoSelfReview: false }]);
  expect(listed[0]).not.toHaveProperty("commentOnSelfReview");
  for (const patch of [
    { commentOnSelfReview: false },
    { commentOnSelfReview: true, autoSelfReview: true },
    { unknown: true },
  ]) {
    const rejected = await dashboard(
      new Request("http://localhost/dashboard/api/repositories/settings", {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify({ repositoryId: "repo", ...patch }),
      }),
    );
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({
      error:
        "repositoryId and one of enabled, requirePassedCi, autoSelfReview, prNotices, ciSource, requiredCiChecks are required",
    });
  }
  expect(patches).toEqual([{ id: "repo", patch: { autoSelfReview: false } }]);
  expect(repository.autoSelfReview).toBeFalse();
});

test("dashboard settings route saves require passed CI and reports whether reviews were queued again", async () => {
  const repository = {
    id: "repo",
    provider: "github" as const,
    externalId: "acme/repo",
    owner: "acme",
    name: "repo",
    defaultBranch: "main",
    enabled: true,
    requirePassedCi: true,
    reviewConfigId: "a".repeat(64),
  };
  const calls: unknown[] = [];
  // The adapter reports whether a live review was queued again; a changed identity alone does not say so.
  let reviewsRequeued = true;
  const dashboard = handler({
    repositories: {
      list: () => [repository],
      status: () => [],
      add: () => undefined,
      remove: () => false,
      update: async (id, patch) => {
        calls.push({ id, patch });
        return {
          repository: { ...repository, ...patch, reviewConfigId: "b".repeat(64) },
          outcome: "updated",
          reviewsRequeued,
        };
      },
    },
  });
  const request = (body: unknown) =>
    new Request("http://localhost/dashboard/api/repositories/settings", {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const response = await dashboard(request({ repositoryId: "repo", requirePassedCi: false }));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    status: "updated",
    repositoryId: "repo",
    requirePassedCi: false,
    reviewsRequeued: true,
  });
  reviewsRequeued = false;
  expect(await (await dashboard(request({ repositoryId: "repo", requirePassedCi: true }))).json()).toMatchObject({
    reviewsRequeued: false,
  });
  expect(calls).toEqual([
    { id: "repo", patch: { requirePassedCi: false } },
    { id: "repo", patch: { requirePassedCi: true } },
  ]);
  expect((await dashboard(request({ repositoryId: "repo", requirePassedCi: false, extra: true }))).status).toBe(400);
  const removed = await dashboard(
    new Request("http://localhost/dashboard/api/repositories/require-passed-ci", {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify({ repositoryId: "repo", requirePassedCi: false }),
    }),
  );
  expect(removed.status).toBe(404);
});

test("dashboard repository refresh rejects invalid requests without invoking adapters", async () => {
  let refreshes = 0;
  let removals = 0;
  const dashboard = handler({
    repositories: {
      list: () => [],
      status: () => [],
      add: () => undefined,
      remove: () => {
        removals++;
        return true;
      },
      refresh: () => {
        refreshes++;
      },
    },
  });
  const request = (method: string, body?: string, headers: Record<string, string> = {}) =>
    new Request("http://localhost/dashboard/api/repositories/refresh", {
      method,
      headers: { authorization: auth, origin: "http://localhost", "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body }),
    });
  for (const method of ["GET", "DELETE", "PUT"]) {
    const response = await dashboard(request(method));
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST");
  }
  expect((await dashboard(request("POST", "{}", { authorization: "" }))).status).toBe(401);
  expect((await dashboard(request("POST", "{}", { origin: "https://evil.example" }))).status).toBe(403);
  expect((await dashboard(request("POST", "{}", { "content-type": "text/plain" }))).status).toBe(400);
  for (const body of [
    undefined,
    "{",
    "null",
    "[]",
    "true",
    '{"force":true}',
    JSON.stringify({ value: "x".repeat(16 * 1024) }),
  ]) {
    expect((await dashboard(request("POST", body))).status).toBe(400);
  }
  expect(refreshes).toBe(0);
  expect(removals).toBe(0);
  const unavailable = await handler()(request("POST", "{}"));
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toEqual({ error: "repository_refresh_adapter_unavailable" });
  expect(
    (
      await handler({ repositories: { list: () => [], status: () => [], add: () => undefined, remove: () => false } })(
        request("POST", "{}"),
      )
    ).status,
  ).toBe(503);
});

test("dashboard repository refresh waits for synchronization and reports callback failure safely", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let fail = false;
  let refreshes = 0;
  const dashboard = handler({
    repositories: {
      list: () => [],
      status: () => ({ repositories: [{ id: "repo", discoveryErrors: [{ component: "ci", kind: "error" }] }] }),
      add: () => undefined,
      remove: () => false,
      refresh: async () => {
        refreshes++;
        started.resolve();
        await release.promise;
        if (fail) throw new Error("private upstream failure");
      },
    },
  });
  for (const path of ["/dashboard/api/repositories", "/dashboard/api/repositories/status", "/dashboard/api/status"]) {
    expect((await dashboard(new Request(`http://localhost${path}`, { headers: { authorization: auth } }))).status).toBe(
      200,
    );
  }
  expect(refreshes).toBe(0);
  const request = () =>
    new Request("http://localhost/dashboard/api/repositories/refresh", {
      method: "POST",
      headers: { authorization: auth, origin: "http://localhost", "content-type": "application/json" },
      body: "{}",
    });
  let settled = false;
  const response = dashboard(request()).then((value) => {
    settled = true;
    return value;
  });
  await started.promise;
  expect(settled).toBeFalse();
  release.resolve();
  expect((await response).status).toBe(200);
  expect(await (await response).json()).toEqual({ status: "refreshed" });
  const status = await dashboard(
    new Request("http://localhost/dashboard/api/repositories/status", { headers: { authorization: auth } }),
  );
  expect(await status.json()).toMatchObject({
    repositories: [{ discoveryErrors: [{ component: "ci", kind: "error" }] }],
  });
  fail = true;
  const failure = await dashboard(request());
  expect(failure.status).toBe(502);
  expect(await failure.json()).toEqual({ error: "Unable to refresh repositories" });
  expect(refreshes).toBe(2);
});

test("only the explicit repository refresh click synchronizes before the existing read-only reload", async () => {
  const app = await createDashboardApp();
  await app.click("[data-tab=repositories]");
  app.requests.length = 0;
  await app.client.refreshRepositories();
  expect(app.requests.every((request) => request.startsWith("GET "))).toBe(true);
  expect(app.requests).toEqual([
    "GET /dashboard/api/repositories",
    "GET /dashboard/api/repositories/status",
    "GET /dashboard/api/status",
  ]);

  app.requests.length = 0;
  await app.click("#refresh-repositories");
  expect(app.requests[0]).toBe("POST /dashboard/api/repositories/refresh");
  expect(app.requests.slice(1)).toEqual([
    "GET /dashboard/api/repositories",
    "GET /dashboard/api/repositories/status",
    "GET /dashboard/api/status",
  ]);
  expect(app.document.querySelector("#repository-message")?.textContent).toBe("");

  app.requests.length = 0;
  app.preview.state.failRepositoryRefresh = true;
  await app.click("#refresh-repositories");
  expect(app.requests).toEqual(["POST /dashboard/api/repositories/refresh"]);
  expect(app.document.querySelector("#repository-message")?.textContent).toBe("Unable to refresh repositories");
});
test("dashboard webhook toggle is strict, same-origin, and reports convergence", async () => {
  const calls: Array<{ repositoryId: string; useWebhook: boolean }> = [];
  const dashboard = handler({
    repositories: {
      list: () => [],
      status: () => [],
      add: () => undefined,
      remove: () => false,
      setUseWebhook: (repositoryId, useWebhook) => {
        calls.push({ repositoryId, useWebhook });
        return "pending";
      },
    },
  });
  const request = (body: unknown, headers: Record<string, string> = {}) =>
    new Request("http://localhost/dashboard/api/repositories/use-webhook", {
      method: "POST",
      headers: { authorization: auth, origin: "http://localhost", "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const response = await dashboard(request({ repositoryId: "repo", useWebhook: true }));
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ status: "pending", repositoryId: "repo", useWebhook: true });
  expect(calls).toEqual([{ repositoryId: "repo", useWebhook: true }]);
  expect((await dashboard(request({ repositoryId: "repo", useWebhook: true, extra: true }))).status).toBe(400);
  expect(
    (await dashboard(request({ repositoryId: "repo", useWebhook: false }, { origin: "https://evil.example" }))).status,
  ).toBe(403);
});

test("worker patches distinguish blank capacity, explicit zero, and cleared SSH overrides", async () => {
  const page = await (
    await handler()(new Request("http://localhost/dashboard", { headers: { authorization: auth } }))
  ).text();
  const script = page.match(/<script>([\s\S]*)<\/script>/)![1]!;
  const start = script.indexOf("const environmentConnectionFields=");
  const end = script.indexOf("function environmentMessage(", start);
  if (start === -1 || end === -1) throw new Error("Worker form helpers are missing");
  const patch = new Function(`${script.slice(start, end)};return environmentPatch;`)();
  // valueAsNumber returns NaN for blank number inputs and zero for a typed 0.
  const fields = {
    label: { value: "Worker" },
    laneLimit: { valueAsNumber: NaN },
    priority: { valueAsNumber: 0 },
    enabled: { checked: true },
  };
  const row = { label: "Worker", laneLimit: 3, priority: 0, enabled: true };
  expect(patch(fields, row)).toEqual({ laneLimit: NaN });
  fields.laneLimit.valueAsNumber = 0;
  expect(patch(fields, row)).toEqual({ laneLimit: 0 });
  const sshFields = {
    ...fields,
    host: { value: "worker" },
    user: { value: "" },
    port: { value: "", valueAsNumber: NaN },
    executionMode: { value: "auto" },
    wslDistribution: { value: "" },
    entrypoint: { value: "" },
    runtimePath: { value: "" },
    workspaceRoot: { value: "" },
    cacheRoot: { value: "" },
  };
  const sshRow = { ...row, laneLimit: 0 };
  expect(patch(sshFields, { ...sshRow, connection: { host: "worker", user: "custom", port: 2222 } })).toEqual({
    connection: { user: null, port: null },
  });
  expect(patch(sshFields, { ...sshRow, connection: { host: "worker", executionMode: "auto" } })).toEqual({});
});

test("dashboard refresh keeps capacity read-only while tiles follow displayed cards", async () => {
  const app = await createDashboardApp();
  expect(app.document.querySelector(".board-controls")).toBeNull();
  expect(app.document.querySelector("#board-actions input")).toBeNull();
  expect(app.document.querySelector("#concurrency-status")).toBeNull();
  expect(app.document.body.textContent).not.toContain("New starts paused");
  expect(app.document.body.textContent).not.toContain("Concurrency target:");
  const summary = app.document.querySelector("#environment-summary")!;
  const before = summary.textContent;
  expect(before).toContain("Review lanes");
  expect(app.document.querySelector("#metric-active")?.textContent).toBe("2");
  expect(app.document.querySelector("#metric-queued")?.textContent).toBe("2");
  const queueLane = [...app.document.querySelectorAll("#board .lane")].find(
    (lane) => lane.querySelector("h3")?.textContent === "Queued",
  );
  expect(queueLane?.querySelector(".lane-count")?.textContent).toBe("2");
  const conflict = [...app.document.querySelectorAll("#board .card")].find((card) =>
    card.querySelector('a[href="https://github.com/acme/api/pull/80"]'),
  );
  expect(conflict?.closest(".lane")?.querySelector("h3")?.textContent).toBe("Inactive");

  app.preview.state.cards.splice(
    0,
    app.preview.state.cards.length,
    ...app.preview.state.cards.filter((card) => card.kind === "QUEUED"),
  );
  await app.client.refresh(true);
  await app.settle();
  expect(app.document.querySelector("#metric-active")?.textContent).toBe("0");
  // Approval waits already belong to Inactive, so filtering them out does not change Queued.
  expect(app.document.querySelector("#metric-queued")?.textContent).toBe("2");
  expect(summary.textContent).toBe(before);

  app.preview.state.cards.splice(0, app.preview.state.cards.length);
  await app.client.refresh(true);
  await app.settle();
  expect(app.document.querySelector("#metric-active")?.textContent).toBe("0");
  expect(app.document.querySelector("#metric-queued")?.textContent).toBe("0");
  expect(app.document.querySelector("#message")?.textContent).toBe("");
  // A nonempty scheduler queue does not add cards to the visible lane.
  app.client.drawCards({ ...emptyDashboardStatus, queueDepth: 2, cards: [] });
  expect(app.document.querySelector("#metric-queued")?.textContent).toBe("0");
  const emptyQueueLane = [...app.document.querySelectorAll("#board .lane")].find(
    (lane) => lane.querySelector("h3")?.textContent === "Queued",
  );
  expect(emptyQueueLane?.querySelector(".lane-count")?.textContent).toBe("0");
});
test("overview separates six active reviews from five queued retries and clears WSL's drain banner", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const repository: RepositoryConfig = {
      id: "activity-repo",
      provider: "github",
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
      requirePassedCi: false,
    };
    seedRepositories(repositories, [repository]);
    const environment = repositories.computeEnvironments;
    setLocalLaneLimit(repositories, 4);
    const wsl = environment.add({
      label: "WSL",
      laneLimit: 20,
      priority: 10,
      connection: { host: "fixture-worker", executionMode: "wsl", wslDistribution: "Ubuntu" },
    });
    const keyBytes = Buffer.concat([
      Buffer.from([0, 0, 0, 11]),
      Buffer.from("ssh-ed25519"),
      Buffer.from([0, 0, 0, 32]),
      Buffer.alloc(32, 7),
    ]);
    const fingerprint = `SHA256:${createHash("sha256").update(keyBytes).digest("base64").replace(/=+$/, "")}`;
    expect(
      environment.recordHostKeyCandidate(wsl.id, wsl.revision, {
        publicKey: `ssh-ed25519 ${keyBytes.toString("base64")}`,
        fingerprint,
      }),
    ).toBeTrue();
    const approved = environment.approveHostKey(wsl.id, wsl.revision, fingerprint);
    const agentId = "fixture-agent";
    const agentIncarnation = "fixture-incarnation";
    expect(
      environment.recordObservation(wsl.id, {
        configurationRevision: approved.revision,
        agentId,
        agentIncarnation,
        status: "ready",
        ready: true,
        compatible: true,
        reconciled: true,
        effectiveExecutionMode: "wsl",
        effectiveWslDistribution: "Ubuntu",
        heartbeatAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    ).toBeTrue();
    const head = (number: number) => number.toString(16).padStart(40, "a");
    const baseSha = "b".repeat(40);
    const enqueue = (number: number) => {
      const job = repositories.recordCiAndEnqueue(
        repository.id,
        number,
        head(number),
        "PASSED",
        undefined,
        reviewJobIdentity(baseSha, repository),
      );
      if (!job) throw new Error(`Expected queued review for PR ${number}`);
      return job.id;
    };
    const claim = (number: number, environmentId: string) => {
      const job = repositories.claimNextReviewJob();
      expect(job).toMatchObject({ pullRequestNumber: number, environmentId });
      if (!job?.claimToken) throw new Error(`Expected a claim for PR ${number}`);
      return { id: job.id, claimToken: job.claimToken };
    };
    const descriptorDigest = "f".repeat(64);
    const start = ({ claimToken }: ReturnType<typeof claim>) => {
      expect(environment.transitionReservation(claimToken, "RESERVED", "DISPATCHING", { descriptorDigest })).toBeTrue();
      expect(environment.transitionReservation(claimToken, "DISPATCHING", "RUNNING")).toBeTrue();
    };
    const existing = [1, 2].map((number) => {
      enqueue(number);
      const job = claim(number, wsl.id);
      start(job);
      return job;
    });
    const gateway = {
      getPullRequest: async ({ number }: { number: number }) => ({
        number,
        headRefOid: head(number),
        baseRefOid: baseSha,
        baseRefName: "main",
        title: "Test pull request",
        body: "Fixture description",
        authorLogin: "author",
        requestedReviewers: [],
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE",
      }),
      getPullRequestChecks: async () => Object.assign([], { rollupState: null }),
    } as unknown as GhGateway;
    const api = createProductionRepositoryCliApi({
      config: { providers: {} },
      repositories,
      gateway,
      webhookUrl: "",
      webhookSecret: "",
    });
    const dashboard = handler(
      createDashboardControls(repositories, api, {} as Parameters<typeof createDashboardControls>[2]),
    );
    const request = (path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      headers.set("authorization", auth);
      return dashboard(new Request(`http://localhost${path}`, { ...init, headers }));
    };
    const post = (path: string, body: unknown) =>
      request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const app = await createDashboardApp();
    app.hooks.push((path, init) =>
      path === "/dashboard/api/status" || path === "/dashboard/api/environments" ? request(path, init) : undefined,
    );
    const metric = (id: string) => app.document.querySelector(`#metric-${id}`)?.textContent;
    const laneCount = (name: string) =>
      [...app.document.querySelectorAll("#board .lane")]
        .find((lane) => lane.querySelector("h3")?.textContent === name)
        ?.querySelector(".lane-count")?.textContent;
    const banner = app.document.querySelector<HTMLElement>("#disabled-environment-drain")!;
    const refresh = () => app.client.refresh(true);
    await refresh();
    expect(metric("active")).toBe("2");
    expect(banner.hidden).toBeTrue();

    expect(
      (
        await post("/dashboard/api/environments", {
          action: "update",
          id: wsl.id,
          expectedRevision: approved.revision,
          patch: { enabled: false },
        })
      ).status,
    ).toBe(200);
    await refresh();
    expect(metric("active")).toBe("2");
    expect(banner.hidden).toBeFalse();
    expect(banner.querySelector("p")?.textContent).toBe(
      "WSL disabled · No new reviews will be assigned. 2 existing reviews are still running.",
    );
    const local = [3, 4, 5, 6].map((number) => {
      enqueue(number);
      const job = claim(number, "local");
      start(job);
      return job;
    });
    for (const number of [7, 8, 9, 10, 11]) {
      const jobId = enqueue(number);
      expect(repositories.cancelDashboardJob(jobId, "cancelled_by_dashboard").outcome).toBe("cancelled");
      expect((await post("/dashboard/api/retry", { jobId })).status).toBe(202);
    }
    const retry = repositories.getActiveReviewJobForHead(repository.id, 7, head(7));
    if (!retry) throw new Error("Expected queued retry");
    expect(repositories.setReviewPriority(retry.id, 100)).toBe("updated");
    expect(repositories.claimNextReviewJob()).toBeNull();
    const status = await (await request("/dashboard/api/status")).json();
    expect(status.reviewActivity).toEqual({
      ...emptyDashboardStatus.reviewActivity,
      runningOnEnabled: 4,
      runningOnDisabled: [{ environmentId: wsl.id, label: "WSL", count: 2 }],
    });
    expect(status.queueDepth).toBe(5);
    expect(status.cards.find((card: { jobId?: string }) => card.jobId === retry.id)?.kind).toBe("QUEUED");
    await refresh();
    expect(metric("active")).toBe("6");
    expect(app.document.querySelector("#metric-active-note")).toBeNull();
    expect(metric("queued")).toBe("5");

    for (const [index, job] of existing.entries()) {
      if (index === 0) {
        expect(environment.transitionReservation(job.claimToken, "RUNNING", "RESULT_ACCEPTED")).toBeTrue();
        const finishing = await (await request("/dashboard/api/status")).json();
        expect(finishing.reviewActivity.finishing).toBe(1);
        await refresh();
        expect(metric("active")).toBe(laneCount("In progress"));
      }
      expect(
        environment.recordReservationDrain(job.claimToken, {
          environmentId: wsl.id,
          agentId,
          agentIncarnation,
          descriptorDigest,
          evidence: "supervisor_drained",
        }),
      ).toBeTrue();
      repositories.completeReviewJob(job.id, job.claimToken, "APPROVED", {});
      await refresh();
      expect(metric("active")).toBe(laneCount("In progress"));
      expect(metric("queued")).toBe(laneCount("Queued"));
      expect(banner.hidden).toBe(index === 1);
      expect(banner.querySelector("p")?.textContent).toBe(
        index === 0 ? "WSL disabled · No new reviews will be assigned. 1 existing review is still running." : "",
      );
    }
    await app.client.refreshEnvironments(true);
    expect(
      app.document.querySelector<HTMLInputElement>('[aria-label="Accept new reviews for WSL"]')?.checked,
    ).toBeFalse();

    const drained = local[0]!;
    expect(environment.releaseReservation(drained.claimToken, "drained")).toBeTrue();
    repositories.completeReviewJob(drained.id, drained.claimToken, "APPROVED", {});
    const claimedRetry = claim(7, "local");
    expect(claimedRetry.id).toBe(retry.id);
    const starting = await (await request("/dashboard/api/status")).json();
    expect(starting.reviewActivity.starting).toBe(1);
    await refresh();
    expect(metric("active")).toBe("4");
    expect(metric("active")).toBe(laneCount("In progress"));
    expect(metric("queued")).toBe("4");
    start(claimedRetry);
    await refresh();
    expect(metric("active")).toBe(laneCount("In progress"));
    expect(metric("queued")).toBe(laneCount("Queued"));
  } finally {
    database.close();
  }
});

test("dashboard queue and activity share a snapshot across a concurrent claim", () => {
  const directory = mkdtempSync(join(tmpdir(), "parang-dashboard-snapshot-"));
  const path = join(directory, "state.sqlite");
  const reader = new ParangDatabase(path);
  const writer = ParangDatabase.openExisting(path);
  try {
    expect(reader.sqlite.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    writer.sqlite.exec("PRAGMA busy_timeout = 0");
    const dashboard = new Repositories(reader);
    const worker = new Repositories(writer);
    const repository: RepositoryConfig = {
      id: "repo",
      provider: "github",
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
    };
    seedRepositories(worker, [repository]);
    markLocalReady(worker);
    const queued = worker.recordCiAndEnqueue(
      repository.id,
      1,
      "a".repeat(40),
      "PASSED",
      undefined,
      reviewJobIdentity("b".repeat(40), repository),
    );
    if (!queued) throw new Error("Expected a queued review");

    const query = reader.sqlite.query.bind(reader.sqlite);
    let writerFinished = false;
    const activityBoundary = spyOn(reader.sqlite, "query").mockImplementation(
      <Row, Params extends SQLQueryBindings | SQLQueryBindings[]>(sql: string) => {
        if (sql.startsWith("WITH live_claims AS (")) {
          // The queue has already been read; commit the claim before the real activity query runs.
          expect(worker.claimNextReviewJob()).toMatchObject({ id: queued.id, state: "RUNNING" });
          expect(writer.sqlite.inTransaction).toBeFalse();
          writerFinished = true;
        }
        return query<Row, Params>(sql);
      },
    );
    try {
      const first = dashboard.dashboardStatus();
      expect(writerFinished).toBeTrue();
      expect(first.queueDepth).toBe(1);
      expect(first.jobs).toMatchObject([{ id: queued.id, state: "QUEUED" }]);
      expect(first.reviewActivity).toEqual(emptyDashboardStatus.reviewActivity);
    } finally {
      activityBoundary.mockRestore();
    }

    expect(reader.sqlite.inTransaction).toBeFalse();
    const next = dashboard.dashboardStatus();
    expect(next.queueDepth).toBe(0);
    expect(next.jobs).toMatchObject([{ id: queued.id, state: "RUNNING" }]);
    expect(next.reviewActivity).toEqual({ ...emptyDashboardStatus.reviewActivity, starting: 1 });
  } finally {
    writer.close();
    reader.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 15_000);

test("dashboard activity excludes preparation, uncertain stop, drained and unplaced claims", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const repository: RepositoryConfig = {
      id: "repo",
      provider: "github",
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
    };
    seedRepositories(repositories, [repository]);
    markLocalReady(repositories);
    const environment = repositories.computeEnvironments;
    const activity = () => repositories.dashboardStatus().reviewActivity;
    const empty = emptyDashboardStatus.reviewActivity;
    expect(
      repositories.recordCiAndEnqueue(
        repository.id,
        1,
        "a".repeat(40),
        "PASSED",
        undefined,
        reviewJobIdentity("b".repeat(40), repository),
      ),
    ).not.toBeNull();
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("Expected a current claim");
    const token = claimed.claimToken;
    const descriptorDigest = "e".repeat(64);
    expect(activity()).toEqual({ ...empty, starting: 1 });
    expect(environment.transitionReservation(token, "RESERVED", "DISPATCHING", { descriptorDigest })).toBeTrue();
    expect(activity()).toEqual({ ...empty, starting: 1 });
    expect(environment.transitionReservation(token, "DISPATCHING", "UNRESOLVED")).toBeTrue();
    expect(activity()).toEqual({ ...empty, unresolved: 1 });
    expect(environment.transitionReservation(token, "UNRESOLVED", "RUNNING")).toBeTrue();
    expect(activity()).toEqual({ ...empty, runningOnEnabled: 1 });

    const { lease_expires_at: lease } = database.sqlite
      .query<{ lease_expires_at: string }, [string]>("SELECT lease_expires_at FROM review_jobs WHERE id = ?")
      .get(claimed.id)!;
    const setLease = database.sqlite.query("UPDATE review_jobs SET lease_expires_at = ? WHERE id = ?");
    setLease.run("2000-01-01T00:00:00.000Z", claimed.id);
    expect(activity()).toEqual({ ...empty, unresolved: 1 });
    setLease.run(lease, claimed.id);
    expect(environment.transitionReservation(token, "RUNNING", "CANCELLING")).toBeTrue();
    expect(activity()).toEqual({ ...empty, unresolved: 1 });
    expect(environment.releaseReservation(token, "drained")).toBeTrue();
    expect(activity()).toEqual({ ...empty, finishing: 1 });

    // Model an old unplaced claim, then a publication-only claim; neither owns a compute slot.
    database.sqlite.query("DELETE FROM compute_environment_reservations WHERE claim_token = ?").run(token);
    database.sqlite.query("UPDATE review_runs SET environment_id = NULL WHERE id = ?").run(token);
    expect(activity()).toEqual({ ...empty, unplaced: 1 });
    database.sqlite.query("UPDATE review_runs SET phase = 'publication_recovery' WHERE id = ?").run(token);
    expect(activity()).toEqual({ ...empty, publicationRecovery: 1 });
  } finally {
    database.close();
  }
});

test("dashboard DOM refresh forces mutation updates while passive polling stays deferred", async () => {
  const page = await (
    await handler()(new Request("http://localhost/dashboard", { headers: { authorization: auth } }))
  ).text();
  const scriptMatch = Array.from(page.matchAll(/<script>([\s\S]*?)<\/script>/g))
    .map((match) => match[1]!)
    .sort((left, right) => right.length - left.length)[0]!;
  const refreshStart = scriptMatch.indexOf("function overviewRefreshBlocked");
  const openStopStart = scriptMatch.indexOf("function openStop", refreshStart);
  if (refreshStart < 0 || openStopStart < 0) throw new Error("dashboard refresh function is missing");
  const makeRefresh = new Function(
    "state",
    "$",
    "document",
    "boardCardMutations",
    "drawCards",
    "call",
    "say",
    "message",
    `${scriptMatch.slice(refreshStart, openStopStart)};return refresh;`,
  ) as (...args: unknown[]) => (force?: boolean) => Promise<void>;
  const state = { busy: 1, refreshPending: false, refreshSequence: 0, refreshInFlight: 0, lastStatus: null };
  const stopDialog = { open: false };
  const dismissDialog = { open: false };
  const documentStub = {
    querySelector: (selector: string) =>
      selector.startsWith("dialog[open]") && (stopDialog.open || dismissDialog.open) ? { open: true } : null,
  };
  let requests = 0;
  let draws = 0;
  const refresh = makeRefresh(
    state,
    () => undefined,
    documentStub,
    0,
    () => {
      draws += 1;
    },
    async () => {
      requests += 1;
      return { cards: [] };
    },
    () => {},
    {},
  );

  await refresh();
  expect(requests).toBe(0);
  expect(draws).toBe(0);
  expect(state.refreshPending).toBeTrue();

  await refresh(true);
  expect(requests).toBe(1);
  expect(draws).toBe(1);
  expect(state.refreshPending).toBeFalse();

  state.busy = 0;
  stopDialog.open = true;
  await refresh();
  expect(requests).toBe(1);
  expect(state.refreshPending).toBeTrue();
});
test("dashboard client script remains syntactically valid", async () => {
  const page = await (
    await handler()(new Request("http://localhost/dashboard", { headers: { authorization: auth } }))
  ).text();
  const scripts = Array.from(page.matchAll(/<script>([\s\S]*?)<\/script>/g)).map((match) => match[1]!);
  expect(scripts.length).toBeGreaterThanOrEqual(2);
  for (const script of scripts) expect(() => new Function(script)).not.toThrow();
  const main = scripts.sort((left, right) => right.length - left.length)[0]!;
  expect(main).toContain("routeHash()");
  expect(main).toContain("function renderTypedCard");
  expect(main).toContain("function renderExecutionTable");
  expect(main).toContain("initAppearance()");
});
test("dashboard DOM stop dialog restores the initiating control focus", async () => {
  const app = await createDashboardApp();
  const stop = overviewCard(app.document, "acme/api", 128).querySelector<HTMLButtonElement>(
    'button[aria-label="Stop review for acme/api #128"]',
  )!;
  stop.focus();
  stop.click();
  await app.settle();
  const dialog = app.document.querySelector<HTMLDialogElement>("#stop-dialog")!;
  expect(dialog.open).toBeTrue();
  expect(app.document.activeElement?.id).toBe("stop-close");
  expect(dialog.textContent).toContain("Stop review acme/api #128?");
  expect(dialog.textContent).toContain("Only the displayed execution attempt will be stopped.");
  dialog.dispatchEvent(new app.window.Event("cancel", { cancelable: true }));
  await app.settle();
  expect(dialog.open).toBeFalse();
  expect(app.document.activeElement).toBe(stop);
  expect(stop.isConnected).toBeTrue();
});
test("dashboard execution cancellation stops the durable job and attempt", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const repository: RepositoryConfig = {
      id: "repo",
      provider: "github",
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
    };
    seedRepositories(repositories, [repository]);
    repositories.recordCiAndEnqueue(
      "repo",
      7,
      "a".repeat(40),
      "PASSED",
      undefined,
      reviewJobIdentity("b".repeat(40), repository),
    );
    markLocalReady(repositories);
    const job = repositories.claimNextReviewJob();
    if (!job) throw new Error("expected claimed review job");
    const aborted: string[] = [];
    const dashboard = handler({
      cancel: async (jobId, attempt) => {
        expect(attempt).toBe(1);
        const cancelled = repositories.cancelDashboardExecution(jobId, "cancelled_by_dashboard", attempt);
        if (cancelled.outcome === "cancelled") {
          expect(database.sqlite.query("SELECT state FROM review_runs WHERE job_id = ?").get(jobId)).toEqual({
            state: "CANCELLED",
          });
          aborted.push(jobId);
        }
        return cancelled.outcome;
      },
    });
    const response = await dashboard(
      new Request("http://localhost/dashboard/api/cancel", {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify({ jobId: job.id, attempt: 1 }),
      }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "cancelled", jobId: job.id });
    expect(aborted).toEqual([job.id]);
  } finally {
    database.close();
  }
});

test("attempt-less public cancellation cannot stop a newer retry", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const repository: RepositoryConfig = {
      id: "repo",
      provider: "github",
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
    };
    seedRepositories(repositories, [repository]);
    repositories.recordCiAndEnqueue(
      "repo",
      7,
      "a".repeat(40),
      "PASSED",
      undefined,
      reviewJobIdentity("b".repeat(40), repository),
    );
    markLocalReady(repositories);
    const first = repositories.claimNextReviewJob()!;
    expect(deferClaimedReview(repositories, first)).toBeTrue();
    const second = repositories.claimNextReviewJob()!;
    const before = repositories.dashboardReviewExecutions();
    let dispatched = 0;
    const dashboard = handler({
      cancel: async (jobId, attempt) => {
        dispatched++;
        return repositories.cancelDashboardExecution(jobId, "cancelled_by_dashboard", attempt).outcome;
      },
    });
    const response = await dashboard(
      new Request("http://localhost/dashboard/api/cancel", {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify({ jobId: first.id }),
      }),
    );
    expect(response.status).toBe(400);
    expect(dispatched).toBe(0);
    expect(repositories.dashboardReviewExecutions()).toEqual(before);
    expect(repositories.hasLiveReviewClaim(second.id, second.claimToken!)).toBeTrue();
  } finally {
    database.close();
  }
});

test("execution history joins authors by repository and PR without changing ordering or limit", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const first: RepositoryConfig = {
      id: "first",
      provider: "github",
      externalId: "acme/first",
      owner: "acme",
      name: "first",
      defaultBranch: "main",
      enabled: true,
    };
    const second: RepositoryConfig = {
      ...first,
      id: "second",
      externalId: "other/second",
      owner: "other",
      name: "second",
    };
    seedRepositories(repositories, [first, second]);
    for (const [repository, number] of [
      [first, 7],
      [second, 7],
      [first, 8],
    ] as const) {
      repositories.recordCiAndEnqueue(
        repository.id,
        number,
        "a".repeat(40),
        "PASSED",
        undefined,
        reviewJobIdentity("b".repeat(40), repository),
      );
    }
    const jobs = database.sqlite
      .query<{ id: string; repository_id: string; pull_request_number: number }, []>(
        "SELECT id, repository_id, pull_request_number FROM review_jobs",
      )
      .all();
    const job = (repository: string, number: number) => {
      const found = jobs.find((item) => item.repository_id === repository && item.pull_request_number === number);
      if (!found) throw new Error("Missing execution fixture job");
      return found.id;
    };
    const insert = database.sqlite.query(
      "INSERT INTO review_runs (id, job_id, attempt, state, started_at) VALUES (?, ?, ?, ?, ?)",
    );
    insert.run("running", job("first", 7), 1, "RUNNING", "2026-09-03T00:00:00Z");
    insert.run("history", job("first", 7), 2, "FAILED", "2026-09-02T00:00:00Z");
    insert.run("other", job("second", 7), 1, "FAILED", "2026-09-01T00:00:00Z");
    insert.run("unknown", job("first", 8), 1, "FAILED", "2026-08-31T00:00:00Z");
    for (let attempt = 3; attempt <= 202; attempt++) {
      insert.run(`old-${attempt}`, job("first", 7), attempt, "FAILED", "2020-01-01T00:00:00Z");
    }
    const before = repositories.dashboardReviewExecutions();
    repositories.recordPullRequestAuthor("first", 7, "alice");
    repositories.recordPullRequestAuthor("second", 7, "bob");
    const after = repositories.dashboardReviewExecutions();
    expect(after).toHaveLength(200);
    expect(after.map(({ authorLogin: _authorLogin, ...rest }) => rest)).toEqual([...before]);
    expect(
      after.slice(0, 4).map(({ repositoryId, pullRequestNumber, attempt, state, authorLogin }) => ({
        repositoryId,
        pullRequestNumber,
        attempt,
        state,
        authorLogin,
      })),
    ).toEqual([
      { repositoryId: "first", pullRequestNumber: 7, attempt: 1, state: "RUNNING", authorLogin: "alice" },
      { repositoryId: "first", pullRequestNumber: 7, attempt: 2, state: "FAILED", authorLogin: "alice" },
      { repositoryId: "second", pullRequestNumber: 7, attempt: 1, state: "FAILED", authorLogin: "bob" },
      { repositoryId: "first", pullRequestNumber: 8, attempt: 1, state: "FAILED", authorLogin: undefined },
    ]);
    expect(after[3]).not.toHaveProperty("authorLogin");
    repositories.recordPullRequestAuthor("first", 7, "renamed");
    expect(
      repositories
        .dashboardReviewExecutions()
        .slice(0, 2)
        .map((item) => item.authorLogin),
    ).toEqual(["renamed", "renamed"]);
  } finally {
    database.close();
  }
});

test("dashboard execution API allowlists results and timestamps without exposing runtime authority", async () => {
  const execution = {
    authorLogin: "alice",
    jobId: "job-1",
    repositoryId: "repo",
    repositoryLabel: "acme/widget",
    pullRequestNumber: 7,
    pullRequestUrl: "https://github.com/acme/widget/pull/7",
    headSha: "a".repeat(40),
    attempt: 2,
    state: "COMPLETED" as const,
    startedAt: "2026-09-06T10:00:00.000Z",
    finishedAt: "2026-09-06T10:03:00.000Z",
    cancellable: false,
    summary: "Review submitted to GitHub.",
    result: {
      reviewState: "COMMENTED" as const,
      headSha: "b".repeat(40),
      submittedAt: "2026-09-06T10:02:59.000Z",
      reviewUrl: "https://github.com/acme/widget/pull/7#pullrequestreview-42",
    },
  };
  const leaky = {
    ...execution,
    claimToken: "private",
    stdout: "secret",
    detail_json: "private",
    result: { ...execution.result, body: "private" },
  };
  const query = {
    period: "7d" as const,
    pageSize: 50 as const,
    order: "newest" as const,
    repositoryIds: [],
    states: [],
    environmentIds: [],
    unknownEnvironment: false,
  };
  const page = {
    kind: "page" as const,
    pageToken: "A".repeat(24),
    query,
    range: { period: "7d" as const, cutoff: "2026-08-30T10:00:00.000Z", anchor: "2026-09-06T10:00:00.000Z" },
    total: 1,
    offset: 0,
    rows: [execution],
    hasPrevious: false,
    hasNext: false,
    choices: {
      repositories: [{ repositoryId: "repo", repositoryLabel: "acme/widget", count: 1 }],
      environments: [{ count: 1 }],
      states: [{ state: "COMPLETED" as const, count: 1 }],
      truncated: false,
    },
    observedAt: "2026-09-06T10:00:01.000Z",
  };
  const poll = {
    kind: "poll" as const,
    pageToken: "A".repeat(24),
    rows: [
      { status: "current" as const, execution },
      { status: "outside_query" as const, execution: { ...execution, attempt: 3 } },
      { status: "missing" as const, jobId: "job-2", attempt: 1 },
    ],
    newResults: true,
    observedAt: "2026-09-06T10:00:02.000Z",
  };
  const requests: unknown[] = [];
  const dashboard = handler({
    sessions: {
      history: (request) => {
        requests.push(request);
        if (request.kind === "poll")
          return {
            ...poll,
            secret: "private",
            rows: [
              { status: "current", execution: leaky, secret: "private" },
              { status: "outside_query", execution: { ...leaky, attempt: 3 } },
              { status: "missing", jobId: "job-2", attempt: 1, execution: leaky },
            ],
          } as never;
        return {
          ...page,
          highWater: 99,
          query: { ...query, sql: "private" },
          range: { ...page.range, highWater: 99 },
          rows: [leaky],
          choices: {
            ...page.choices,
            repositories: [{ ...page.choices.repositories[0]!, owner: "private" }],
            environments: [{ count: 1, environmentLabel: undefined, secret: "private" }],
          },
        } as never;
      },
    },
  });
  const read = (search: string) =>
    dashboard(new Request(`http://localhost/dashboard/api/sessions${search}`, { headers: { authorization: auth } }));
  const fresh = await read("");
  expect(fresh.status).toBe(200);
  expect(await fresh.json()).toEqual(page);
  const polled = await read(`?pageToken=${"A".repeat(24)}`);
  expect(polled.status).toBe(200);
  expect(await polled.json()).toEqual(poll);
  expect(requests).toEqual([
    { kind: "fresh", query },
    { kind: "poll", pageToken: "A".repeat(24) },
  ]);
});

test("dashboard history API parses each request mode and rejects unknown, mixed and invalid parameters", async () => {
  const requests: unknown[] = [];
  const dashboard = handler({
    sessions: {
      history: (request) => {
        requests.push(request);
        throw new Error("captured");
      },
    },
  });
  const read = (search: string, headers: Record<string, string> = { authorization: auth }) =>
    dashboard(new Request(`http://localhost/dashboard/api/sessions${search}`, { headers }));
  const token = "Ab0_-".padEnd(24, "x");
  for (const search of [
    "?period=1mo&pageSize=200&order=oldest&repositoryId=repo-b&repositoryId=repo-a&state=BLOCKED&environmentId=env-1",
    "?unknownEnvironment=true",
    `?pageToken=${token}`,
    `?pageToken=${token}&direction=previous`,
  ])
    await expect(read(search)).rejects.toThrow("captured");
  expect(requests).toMatchObject([
    {
      kind: "fresh",
      query: {
        period: "1mo",
        pageSize: 200,
        order: "oldest",
        repositoryIds: ["repo-a", "repo-b"],
        states: ["BLOCKED"],
        environmentIds: ["env-1"],
        unknownEnvironment: false,
      },
    },
    { kind: "fresh", query: { environmentIds: [], unknownEnvironment: true } },
    { kind: "poll", pageToken: token },
    { kind: "navigate", pageToken: token, direction: "previous" },
  ]);
  requests.length = 0;
  for (const search of [
    "?limit=10",
    "?period=2d",
    "?period=1d&period=7d",
    "?pageSize=25",
    "?pageSize=050",
    "?order=random",
    "?state=RUNNING&state=FAILED",
    "?state=QUEUED",
    "?environmentId=env-1&unknownEnvironment=true",
    "?environmentId=unknown",
    "?unknownEnvironment=false",
    "?repositoryId=bad%20id",
    `?pageToken=${token}&period=1d`,
    `?pageToken=${token}&direction=sideways`,
    `?direction=next`,
    "?pageToken=short",
    `?pageToken=${token}&pageToken=${token}`,
  ]) {
    const response = await read(search);
    expect({ search, status: response.status }).toEqual({ search, status: 400 });
    expect(await response.json()).toMatchObject({ code: "invalid_request" });
  }
  expect(requests).toEqual([]);
  expect((await read("", {})).status).toBe(401);
  const crossOrigin = await read("", { authorization: auth, origin: "https://evil.example" });
  expect(crossOrigin.status).toBe(403);
  const post = await dashboard(
    new Request("http://localhost/dashboard/api/sessions", {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: "{}",
    }),
  );
  expect(post.status).toBe(405);
  expect(post.headers.get("allow")).toBe("GET");
  expect(requests).toEqual([]);
  const unavailable = await handler()(
    new Request("http://localhost/dashboard/api/sessions", { headers: { authorization: auth } }),
  );
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toEqual({ error: "session_adapter_unavailable" });
});

test("dashboard history API pages the preview window and reports expired and changed pages as conflicts", async () => {
  const preview = createDashboardPreview();
  const read = async (search: string) => {
    const response = await preview.handler(
      new Request(`http://localhost/dashboard/api/sessions${search}`, { headers: { authorization: preview.auth } }),
    );
    return {
      status: response.status,
      body: (await response.json()) as Record<string, unknown> & { rows: (typeof preview.state.sessions)[number][] },
    };
  };
  const key = (row: { jobId: string; attempt: number }) => `${row.jobId}#${row.attempt}`;
  const first = await read("");
  expect(first.status).toBe(200);
  expect(first.body).toMatchObject({ kind: "page", total: 82, offset: 0, hasPrevious: false, hasNext: true });
  expect(first.body.rows).toHaveLength(50);
  const second = await read(`?pageToken=${first.body.pageToken}&direction=next`);
  expect(second.body).toMatchObject({ kind: "page", total: 82, offset: 50, hasPrevious: true, hasNext: false });
  expect(second.body.rows).toHaveLength(32);
  const all = [...first.body.rows, ...second.body.rows].map(key);
  expect(new Set(all).size).toBe(82);
  const back = await read(`?pageToken=${second.body.pageToken}&direction=previous`);
  expect(back.body.rows.map(key)).toEqual(first.body.rows.map(key));
  expect((await read(`?pageToken=${second.body.pageToken}&direction=next`)).status).toBe(400);

  const oldest = await read("?order=oldest&state=FAILED&repositoryId=repo-1&repositoryId=repo-3");
  const oldestRows = oldest.body.rows as { repositoryId: string; state: string; startedAt: string }[];
  expect(oldestRows.length).toBeGreaterThan(0);
  expect(oldestRows.every((row) => row.state === "FAILED" && ["repo-1", "repo-3"].includes(row.repositoryId))).toBe(
    true,
  );
  expect(oldestRows.map((row) => row.startedAt)).toEqual(oldestRows.map((row) => row.startedAt).sort());
  const unknown = await read("?unknownEnvironment=true");
  expect((unknown.body.rows as { environmentId?: string }[]).every((row) => row.environmentId === undefined)).toBe(
    true,
  );

  preview.state.sessions[0] = { ...preview.state.sessions[0]!, state: "CANCELLED", cancellable: false };
  const polled = await read(`?pageToken=${first.body.pageToken}`);
  expect(polled.status).toBe(200);
  expect(polled.body).toMatchObject({ kind: "poll", newResults: false });
  expect(polled.body.rows).toHaveLength(50);
  expect(polled.body.rows[0]).toMatchObject({ status: "current", execution: { state: "CANCELLED" } });
  preview.state.sessions.unshift({
    ...preview.state.sessions[0]!,
    jobId: "job-history-new",
    startedAt: new Date().toISOString(),
  });
  expect((await read(`?pageToken=${first.body.pageToken}`)).body).toMatchObject({ newResults: true });

  const running = await read("?state=RUNNING");
  const stopped = running.body.rows[0] as { jobId: string; attempt: number };
  const index = preview.state.sessions.findIndex((row) => key(row) === key(stopped));
  preview.state.sessions[index] = { ...preview.state.sessions[index]!, state: "CANCELLED", cancellable: false };
  expect((await read(`?pageToken=${running.body.pageToken}`)).body.rows[0]).toMatchObject({ status: "outside_query" });
  preview.state.sessions.splice(index, 1);
  expect((await read(`?pageToken=${running.body.pageToken}`)).body.rows[0]).toMatchObject({
    status: "missing",
    jobId: stopped.jobId,
    attempt: stopped.attempt,
  });
  const changed = await read(`?pageToken=${first.body.pageToken}&direction=next`);
  expect(changed.status).toBe(409);
  expect(changed.body).toMatchObject({ code: "results_changed" });
  const expired = await read(`?pageToken=${"Z".repeat(24)}`);
  expect(expired.status).toBe(409);
  expect(expired.body).toMatchObject({ error: "history page expired; start a fresh query", code: "page_expired" });
});

test("dashboard renders the merged-without-fix exception in Inactive", async () => {
  const app = await createDashboardApp();
  const inactive = [...app.document.querySelectorAll("#board .lane")].find(
    (lane) => lane.querySelector("h3")?.textContent === "Inactive",
  );
  if (!inactive) throw new Error("missing Inactive lane");
  const merged = overviewCard(app.document, "acme/cli", 305);
  expect(merged.closest(".lane")).toBe(inactive);
  expect(merged.querySelector(".card-reason")).toBeNull();
  expect(merged.querySelector(".badge.tone-merged")?.textContent).toBe("Merged without a fix");
  expect(merged.querySelector(".badge.tone-ok")).toBeNull();
  expect(merged.textContent).toContain("Submitted");
  expect(merged.textContent).not.toContain("Approved");
  expect(merged.querySelector(".card-top-actions [aria-label^='Dismiss merged review']")).not.toBeNull();
  expect(dashboardStyles).toContain(".chip.verdict-merged");
  expect(dashboardStyles).toContain("--merged:");
  expect(app.document.querySelector("#stop-dialog")).not.toBeNull();
});
test("dashboard Queue review reports paused admission as a 409", async () => {
  const message = "The repository is paused; no review was queued.";
  const dashboard = handler({
    submitReview: () => ({
      status: "paused",
      message,
      repositoryId: "repo",
      repositoryHost: "github.com",
      pullRequestNumber: 7,
    }),
  });
  const response = await dashboard(
    new Request("http://localhost/dashboard/api/reviews", {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify({ pullRequestUrl: "https://github.com/acme/widget/pull/7" }),
    }),
  );
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    status: "paused",
    code: "paused",
    message,
    error: message,
    repositoryId: "repo",
    repositoryHost: "github.com",
    pullRequestNumber: 7,
  });
});

test("dashboard separates invalid review requests from upstream failures", async () => {
  const request = (body: unknown) =>
    new Request("http://localhost/dashboard/api/reviews", {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const invalid = handler({
    submitReview: () => {
      throw new GitHubReviewTargetError("Pull request URL is invalid: password=private");
    },
  });
  const invalidResponse = await invalid(request({ pullRequestUrl: "https://github.com/acme/widget/pull/7" }));
  expect(invalidResponse.status).toBe(400);
  expect(await invalidResponse.json()).toEqual({
    error: "Invalid review request. Use a pull request URL on the configured GitHub host.",
  });
  // Opaque failures, including base TypeErrors from downstream calls, are server failures.
  for (const failure of [new Error("token leaked from upstream"), new TypeError("password=private downstream")]) {
    const unavailable = handler({
      submitReview: () => {
        throw failure;
      },
    });
    const response = await unavailable(request({ pullRequestUrl: "https://github.com/acme/widget/pull/7" }));
    expect(response.status).toBe(502);
    const body = (await response.json()) as { error: string; diagnosticId?: string };
    // Exact shape pin: the correlation id may not drag the withheld message along.
    expect(body).toEqual({
      error: "Unable to validate the review request with GitHub",
      diagnosticId: expect.any(String),
    });
    expect(body.diagnosticId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(JSON.stringify(body)).not.toContain("upstream");
    expect(JSON.stringify(body)).not.toContain("password");
  }
});

test("dashboard review form surfaces the diagnostic id of a server failure", async () => {
  const page = await (
    await handler()(new Request("http://localhost/dashboard", { headers: { authorization: auth } }))
  ).text();
  // The operator must be able to quote the correlation id when reporting a 502.
  expect(page).toContain("' [diagnostic '+body.diagnosticId+']'");
  expect(page).toContain("say(feedback,error.message,true)");
  expect(page).toContain('id="review-message"');
});
test("dashboard reports SQLite contention as retryable local storage failure without exposing exceptions", async () => {
  for (const failure of [
    Object.assign(new Error("private SQL with password=secret"), { code: "SQLITE_BUSY" }),
    Object.assign(new Error("private WAL path"), { errno: 517 }),
    new Error("database is locked: private details"),
    Object.assign(new Error("private SQL"), { code: "SQLITE_LOCKED_SHAREDCACHE" }),
  ]) {
    const dashboard = handler({
      submitReview: () => {
        throw failure;
      },
    });
    const response = await dashboard(
      new Request("http://localhost/dashboard/api/reviews", {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify({ pullRequestUrl: "https://github.com/acme/widget/pull/7" }),
      }),
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: "Local review storage is busy. Please retry shortly.",
      code: "local_storage_busy",
      retryable: true,
    });
  }
});

test("dashboard gives safe explicit GitHub rate limit feedback", async () => {
  const dashboard = handler({
    submitReview: () => {
      throw new Error("API rate limit exceeded: Authorization=private");
    },
  });
  const response = await dashboard(
    new Request("http://localhost/dashboard/api/reviews", {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify({ pullRequestUrl: "https://github.com/acme/widget/pull/7" }),
    }),
  );
  expect(response.status).toBe(429);
  expect(await response.json()).toEqual({
    error: "GitHub rate limit reached. Please retry later.",
    code: "github_rate_limited",
    retryable: true,
  });
});

test("dashboard removes obsolete controller session cancellation route", async () => {
  const dashboard = handler({ sessions: { history: createDashboardHistoryMock(() => []) } });
  const response = await dashboard(
    new Request("http://localhost/dashboard/api/sessions/bad%20id/cancel", {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: "{}",
    }),
  );
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: "not_found" });
});

test("dashboard distinguishes observed terminal CI from an unobserved request", async () => {
  const dashboard = handler({
    status: () => ({
      cards: [
        {
          kind: "CI_BLOCKED",
          lane: "Inactive",
          tag: "CI BLOCKED",
          copy: "CI checks are not authorized for review.",
          ciStatus: "FAILED",
          repositoryId: "repo",
          pullRequestNumber: 7,
          pullRequestUrl: "https://github.com/acme/widget/pull/7",
          headSha: "a".repeat(40),
          cancellable: false,
        },
      ],
      jobs: [],
      waitingForCi: [],
      completedReviews: [],
      requested: [
        {
          repositoryId: "repo",
          pullRequestNumber: 7,
          pullRequestUrl: "https://github.com/acme/widget/pull/7",
          headSha: "a".repeat(40),
          source: "poll",
          ciDisposition: "awaiting_admission",
          ciStatus: "FAILED",
        },
      ],
      queueDepth: 0,
      reviewActivity: emptyDashboardStatus.reviewActivity,
    }),
  });
  const response = await dashboard(
    new Request("http://localhost/dashboard/api/status", { headers: { authorization: auth } }),
  );
  expect(await response.json()).toMatchObject({
    cards: [
      { kind: "CI_BLOCKED", tag: "CI BLOCKED", copy: "CI checks are not authorized for review.", ciStatus: "FAILED" },
    ],
  });
});

// #378 layout simulation. linkedom has no layout engine, so the page script receives a
// simulated computed style: `#board` resolves `grid-template-columns` to the requested number
// of tracks and `.metrics` stays at four tracks (the metric grid may not wrap with the board).
// Every other element resolves to "". A layout change updates that state, the viewport width,
// fires every ResizeObserver and matchMedia listener, and dispatches `resize`, so any of those
// triggers can re-read the board. matchMedia never matches: viewport queries are not the source.
interface SimulatedBoardLayout {
  columns: number;
  readonly observers: Array<{ callback: (entries: unknown[], observer: unknown) => void; targets: Set<unknown> }>;
  readonly queries: Array<{
    media: string;
    listeners: Set<(event: unknown) => void>;
    onchange: ((event: unknown) => void) | null;
  }>;
  readonly api: {
    getComputedStyle: (element: Element | null) => unknown;
    matchMedia: (media: string) => unknown;
    ResizeObserver: unknown;
  };
}
const simulatedBoardLayouts = new Map<string, SimulatedBoardLayout>();
let simulatedBoardLayoutSequence = 0;
const overviewMetricTiles = [
  { id: "active", label: "Active reviews", lane: "In progress" },
  { id: "queued", label: "Queued", lane: "Queued" },
  { id: "completed", label: "Completed", lane: "Completed" },
  { id: "inactive", label: "Inactive", lane: "Inactive" },
] as const;
type OverviewMetricTile = (typeof overviewMetricTiles)[number];

function simulatedBoardLayout(columns: number): SimulatedBoardLayout {
  const layout = { columns, observers: [], queries: [] } as unknown as SimulatedBoardLayout;
  const tracks = (count: number) => Array.from({ length: count }, () => `${Math.floor(1104 / count)}px`).join(" ");
  class ResizeObserverSimulation {
    readonly targets = new Set<unknown>();
    constructor(readonly callback: (entries: unknown[], observer: unknown) => void) {
      layout.observers.push(this);
    }
    observe(target: unknown) {
      this.targets.add(target);
    }
    unobserve(target: unknown) {
      this.targets.delete(target);
    }
    disconnect() {
      this.targets.clear();
    }
  }
  (layout as { api: SimulatedBoardLayout["api"] }).api = {
    getComputedStyle: (element) => {
      const count =
        element?.id === "board" || element?.classList?.contains("board")
          ? layout.columns
          : element?.classList?.contains("metrics")
            ? 4
            : 0;
      const values: Record<string, string> = {
        display: count ? "grid" : "block",
        "grid-template-columns": count ? tracks(count) : "none",
      };
      return {
        display: values.display,
        gridTemplateColumns: values["grid-template-columns"],
        getPropertyValue: (name: string) => values[name] ?? "",
      };
    },
    matchMedia: (media) => {
      const query: (typeof layout.queries)[number] = {
        media,
        listeners: new Set<(event: unknown) => void>(),
        onchange: null,
      };
      layout.queries.push(query);
      return {
        get matches() {
          return false;
        },
        media,
        get onchange() {
          return query.onchange;
        },
        set onchange(value: ((event: unknown) => void) | null) {
          query.onchange = value;
        },
        addEventListener: (_type: string, listener: (event: unknown) => void) => query.listeners.add(listener),
        removeEventListener: (_type: string, listener: (event: unknown) => void) => query.listeners.delete(listener),
        addListener: (listener: (event: unknown) => void) => query.listeners.add(listener),
        removeListener: (listener: (event: unknown) => void) => query.listeners.delete(listener),
        dispatchEvent: () => false,
      };
    },
    ResizeObserver: ResizeObserverSimulation,
  };
  return layout;
}

async function createBoardLayoutApp(
  columns: number,
  width: number,
  options: { holdFirstStatus?: boolean; cards?: (cards: DashboardCard[]) => DashboardCard[] } = {},
) {
  const key = String(++simulatedBoardLayoutSequence);
  const layout = simulatedBoardLayout(columns);
  simulatedBoardLayouts.set(key, layout);
  (globalThis as Record<string, unknown>).__parangBoardLayouts = simulatedBoardLayouts;
  const base = createDashboardPreview();
  if (options.cards) base.state.cards.splice(0, base.state.cards.length, ...options.cards([...base.state.cards]));
  const prefix =
    `const __parangLayout = globalThis.__parangBoardLayouts.get(${JSON.stringify(key)}).api;\n` +
    "getComputedStyle = __parangLayout.getComputedStyle;\n" +
    "matchMedia = __parangLayout.matchMedia;\n" +
    "ResizeObserver = __parangLayout.ResizeObserver;\n";
  const preview: ReturnType<typeof createDashboardPreview> = {
    ...base,
    handler: async (request: Request) => {
      const response = await base.handler(request);
      if (new URL(request.url).pathname !== "/dashboard") return response;
      const html = await response.text();
      const main = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
        .map((match) => match[1]!)
        .sort((left, right) => right.length - left.length)[0]!;
      const target = `<script>${main}</script>`;
      return new Response(
        html.replace(target, () => `<script>${prefix}${main}</script>`),
        { status: response.status, headers: { "content-type": response.headers.get("content-type") ?? "text/html" } },
      );
    },
  };
  let releaseStatus = () => {};
  let holding = options.holdFirstStatus === true;
  const gate = new Promise<void>((resolve) => {
    releaseStatus = () => {
      holding = false;
      resolve();
    };
  });
  const hook = (path: string, init: RequestInit) => {
    if (!holding || path !== "/dashboard/api/status") return undefined;
    const headers = new Headers(init.headers);
    headers.set("authorization", preview.auth);
    return gate.then(() =>
      preview.handler(new Request(new URL(path, "http://localhost/dashboard"), { ...init, headers })),
    );
  };
  const app = await createDashboardApp(undefined, preview, undefined, hook);
  const win = app.window as unknown as Record<string, unknown> & Window;
  for (const [name, value] of Object.entries(layout.api))
    Object.defineProperty(win, name, { configurable: true, value });
  const focusCalls: Array<{ target: Element; options: unknown }> = [];
  const scrolls: Array<{ kind: string; target?: Element; args: unknown[] }> = [];
  const proto = app.window.HTMLElement.prototype as unknown as {
    focus: (options?: unknown) => void;
    scrollIntoView: (...args: unknown[]) => void;
  };
  const focus = proto.focus;
  proto.focus = function (this: Element, focusOptions?: unknown) {
    focusCalls.push({ target: this, options: focusOptions });
    focus.call(this, focusOptions);
  };
  proto.scrollIntoView = function (this: Element, ...args: unknown[]) {
    scrolls.push({ kind: "scrollIntoView", target: this, args });
  };
  for (const name of ["scrollTo", "scrollBy", "scroll"]) {
    Object.defineProperty(win, name, {
      configurable: true,
      value: (...args: unknown[]) => scrolls.push({ kind: name, args }),
    });
  }
  const setLayout = async (nextColumns: number, nextWidth: number) => {
    layout.columns = nextColumns;
    Object.defineProperty(win, "innerWidth", { configurable: true, value: nextWidth });
    for (const observer of layout.observers) {
      if (!observer.targets.size) continue;
      observer.callback(
        [...observer.targets].map((target) => ({ target, contentRect: { width: nextWidth, height: 900 } })),
        observer,
      );
    }
    for (const query of layout.queries) {
      const event = { matches: false, media: query.media };
      for (const listener of query.listeners) listener(event);
      query.onchange?.(event);
    }
    app.window.dispatchEvent(new app.window.Event("resize"));
    await app.settle();
  };
  await setLayout(columns, width);
  return { app, layout, focusCalls, scrolls, setLayout, releaseStatus };
}

function overviewTile(app: Awaited<ReturnType<typeof createDashboardApp>>, tile: OverviewMetricTile) {
  const value = app.document.getElementById(`metric-${tile.id}`);
  if (!value) throw new Error(`missing #metric-${tile.id}`);
  const element = value.closest(".metric");
  if (!element) throw new Error(`missing tile for #metric-${tile.id}`);
  const control =
    element.tagName === "BUTTON"
      ? element
      : (element.closest("button") ?? element.querySelector("button") ?? element.closest("[role='button']"));
  return { value, element, control, label: element.querySelector(".metric-label") };
}
function overviewLaneHeading(app: Awaited<ReturnType<typeof createDashboardApp>>, lane: string) {
  return [...app.document.querySelectorAll("#board .lane h3")].find((node) => node.textContent === lane) ?? null;
}
function overviewAccessibleName(app: Awaited<ReturnType<typeof createDashboardApp>>, element: Element): string {
  const labelledBy = element.getAttribute("aria-labelledby");
  if (labelledBy)
    return labelledBy
      .split(/\s+/)
      .map((id) => app.document.getElementById(id)?.textContent ?? "")
      .join(" ");
  return element.getAttribute("aria-label") ?? element.textContent ?? "";
}
function expectStaticOverviewTiles(app: Awaited<ReturnType<typeof createDashboardApp>>) {
  const metrics = app.document.querySelector(".metrics")!;
  expect(metrics.closest("button, [role='button'], a[href]")).toBeNull();
  expect(metrics.querySelectorAll("button, [role='button'], a[href]")).toHaveLength(0);
  expect(
    [...metrics.querySelectorAll("[tabindex]")].filter((node) => node.getAttribute("tabindex") !== "-1"),
  ).toHaveLength(0);
  expect([...metrics.querySelectorAll(".metric")].map((node) => node.tagName)).toEqual(["DIV", "DIV", "DIV", "DIV"]);
  for (const tile of overviewMetricTiles) expect(overviewTile(app, tile).control).toBeNull();
}
function clickInside(app: Awaited<ReturnType<typeof createDashboardApp>>, node: Element) {
  node.dispatchEvent(new app.window.Event("click", { bubbles: true, cancelable: true }));
}
function overviewCounts(app: Awaited<ReturnType<typeof createDashboardApp>>) {
  return overviewMetricTiles.map((tile) => app.document.getElementById(`metric-${tile.id}`)?.textContent);
}

/** Activates one tile by tapping `where` and asserts it focused and scrolled to its lane exactly once. */
async function expectTileJumps(
  view: Awaited<ReturnType<typeof createBoardLayoutApp>>,
  tile: OverviewMetricTile,
  where: "label" | "value" | "tile",
) {
  const { app, focusCalls, scrolls } = view;
  const { value, element, control, label } = overviewTile(app, tile);
  expect(control?.tagName).toBe("BUTTON");
  expect((control as HTMLButtonElement).type).toBe("button");
  expect((control as HTMLButtonElement).disabled).toBe(false);
  expect(control!.getAttribute("tabindex")).not.toBe("-1");
  // The whole tile is the hit target: label and number live inside the native button.
  expect(control!.contains(label!)).toBe(true);
  expect(control!.contains(value)).toBe(true);
  const count = value.textContent ?? "";
  expect(count).toMatch(/^\d+$/);
  const name = overviewAccessibleName(app, control!);
  expect(name).toContain(tile.lane);
  expect(name).toMatch(new RegExp(`(^|\\D)${count}(\\D|$)`));
  const counts = overviewCounts(app);
  const requests = app.requests.length;
  const hash = app.location.hash;
  const selectedTab = () => app.document.querySelector('.tab[aria-selected="true"]');
  const tab = selectedTab();
  focusCalls.length = 0;
  scrolls.length = 0;
  clickInside(app, where === "label" ? label! : where === "value" ? value : element);
  await app.settle();
  const heading = overviewLaneHeading(app, tile.lane);
  expect(heading).not.toBeNull();
  expect(heading!.isConnected).toBe(true);
  expect(app.document.activeElement).toBe(heading!);
  expect(heading!.getAttribute("tabindex")).toBe("-1");
  expect(focusCalls.filter((call) => call.target === heading)).toEqual([
    { target: heading!, options: expect.objectContaining({ preventScroll: true }) },
  ]);
  expect(scrolls).toHaveLength(1);
  expect(app.requests.length).toBe(requests);
  expect(app.location.hash).toBe(hash);
  expect(overviewCounts(app)).toEqual(counts);
  expect(selectedTab()).toBe(tab);
}
function pressKey(app: Awaited<ReturnType<typeof createDashboardApp>>, node: Element, key: string) {
  for (const type of ["keydown", "keyup"]) {
    const event = new app.window.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "key", { value: key });
    node.dispatchEvent(event);
  }
}

test("#378 four-column Overview metric tiles stay static for mouse and keyboard", async () => {
  const view = await createBoardLayoutApp(4, 1440);
  const { app, focusCalls, scrolls } = view;
  expectStaticOverviewTiles(app);
  const before = app.document.activeElement;
  const requests = app.requests.length;
  for (const tile of overviewMetricTiles) {
    const { value, element, label } = overviewTile(app, tile);
    for (const node of [label!, value, element]) clickInside(app, node);
    for (const key of ["Enter", " "]) pressKey(app, element, key);
  }
  await app.settle();
  expect(app.document.activeElement).toBe(before);
  expect(focusCalls.filter((call) => call.target.closest("#board"))).toHaveLength(0);
  expect(scrolls).toHaveLength(0);
  expect(app.requests.length).toBe(requests);
  expect(overviewCounts(app).every((count) => /^\d+$/.test(count ?? ""))).toBe(true);
});

test.each([
  ["two-column", 2, 1024],
  ["one-column", 1, 390],
] as const)("#378 %s Overview tiles are native buttons that focus and scroll to their lane", async (_name, columns, width) => {
  const view = await createBoardLayoutApp(columns, width);
  const { app, scrolls } = view;
  const wheres = ["label", "value", "tile", "label"] as const;
  for (const [index, tile] of overviewMetricTiles.entries()) await expectTileJumps(view, tile, wheres[index]!);
  // Native activation: Enter/Space become a button click in the browser, so a key event alone
  // must not jump (a custom key handler would jump twice for one key press).
  const queued = overviewTile(app, overviewMetricTiles[1]).control!;
  scrolls.length = 0;
  for (const key of ["Enter", " "]) pressKey(app, queued, key);
  await app.settle();
  expect(scrolls).toHaveLength(0);
});

test("#378 an empty filtered lane is still a one-column jump target when its tile reads 0", async () => {
  const view = await createBoardLayoutApp(1, 390, {
    cards: (cards) => cards.filter((card) => card.lane !== "Completed"),
  });
  const completed = overviewMetricTiles[2];
  expect(view.app.document.getElementById("metric-completed")?.textContent).toBe("0");
  await expectTileJumps(view, completed, "label");
});

test("#378 the computed board columns, not viewport width or the metric grid, decide interactivity", async () => {
  // Desktop-wide viewport whose board still wraps to two columns (metric grid keeps four).
  const wrapped = await createBoardLayoutApp(2, 1440);
  for (const tile of overviewMetricTiles) expect(overviewTile(wrapped.app, tile).control?.tagName).toBe("BUTTON");
  await expectTileJumps(wrapped, overviewMetricTiles[3], "value");
  // Narrow viewport whose board still has four columns.
  const unwrapped = await createBoardLayoutApp(4, 390);
  expectStaticOverviewTiles(unwrapped.app);
});

test("#378 tiles follow 4 to 2 to 1 to 4 layout changes and polling without stale or automatic jumps", async () => {
  const view = await createBoardLayoutApp(4, 1440);
  const { app, scrolls, setLayout } = view;
  expectStaticOverviewTiles(app);
  await setLayout(2, 1024);
  expect(scrolls).toHaveLength(0);
  for (const tile of overviewMetricTiles) expect(overviewTile(app, tile).control?.tagName).toBe("BUTTON");
  await setLayout(1, 390);
  expect(scrolls).toHaveLength(0);
  await expectTileJumps(view, overviewMetricTiles[3], "tile");
  const counts = overviewCounts(app);
  // Polling rebuilds the board: no automatic jump, focus stays on the current Inactive heading.
  scrolls.length = 0;
  await app.client.refresh(true);
  await app.client.refresh(true);
  await app.settle();
  expect(scrolls).toHaveLength(0);
  expect(overviewCounts(app)).toEqual(counts);
  const inactiveHeading = overviewLaneHeading(app, "Inactive")!;
  expect(app.document.activeElement).toBe(inactiveHeading);
  expect(inactiveHeading.isConnected).toBe(true);
  // The tile resolves the replaced heading at activation and jumps once, not once per render.
  await expectTileJumps(view, overviewMetricTiles[1], "label");
  // Widening while a tile is focused leaves no hidden or detached focus target.
  const queued = overviewTile(app, overviewMetricTiles[1]).control as HTMLElement;
  queued.focus();
  scrolls.length = 0;
  await setLayout(4, 1440);
  expect(scrolls).toHaveLength(0);
  expectStaticOverviewTiles(app);
  const active = app.document.activeElement!;
  expect(active.isConnected).toBe(true);
  expect(active.closest(".metrics button")).toBeNull();
  expect(active.closest("[hidden]")).toBeNull();
});

test("#378 no tile target exists before the first board render", async () => {
  const view = await createBoardLayoutApp(2, 1024, { holdFirstStatus: true });
  const { app, scrolls, setLayout } = view;
  expect(app.document.querySelectorAll("#board .lane")).toHaveLength(0);
  expectStaticOverviewTiles(app);
  await setLayout(1, 390);
  expectStaticOverviewTiles(app);
  view.releaseStatus();
  await app.settle();
  expect(app.document.querySelectorAll("#board .lane")).toHaveLength(4);
  expect(scrolls).toHaveLength(0);
  for (const tile of overviewMetricTiles) expect(overviewTile(app, tile).control?.tagName).toBe("BUTTON");
  await expectTileJumps(view, overviewMetricTiles[0], "value");
});

// #379 confirmed Hide removes the exact card from the same filtered view before any response.
type HideKind = "completed" | "stopped" | "merged";
const hideEndpoints: Record<HideKind, string> = {
  completed: "/dashboard/api/dismiss-completed",
  stopped: "/dashboard/api/dismiss-stopped",
  merged: "/dashboard/api/dismiss",
};
async function confirmBoardHide(app: DashboardApp, kind: HideKind, repository: string, number: number) {
  if (kind === "merged") {
    await app.click(`#board [aria-label="Dismiss merged review for ${repository} #${number}"]`);
    await app.click("#dismiss-confirm");
    return;
  }
  await app.click(`#board [aria-label="Hide ${kind} card for ${repository} #${number}"]`);
  await app.click('dialog[aria-labelledby="confirm-dialog-title"][open] .btn-danger');
}
function boardLane(app: DashboardApp, name: string) {
  const lane = [...app.document.querySelectorAll("#board .lane")].find(
    (candidate) => candidate.querySelector("h3")?.textContent === name,
  );
  if (!lane) throw new Error(`Missing lane ${name}`);
  return {
    count: lane.querySelector(".lane-count")?.textContent ?? null,
    cards: [...lane.querySelectorAll(".card a.pr-link")].map((link) => link.textContent),
    more: lane.querySelector(".lane-more")?.textContent ?? null,
    empty: lane.querySelector(".empty")?.textContent ?? null,
  };
}
function metricText(app: DashboardApp, id: string): string | null | undefined {
  return app.document.querySelector(`#${id}`)?.textContent;
}
function boardHasCard(app: DashboardApp, repository: string, number: number): boolean {
  return app.document.querySelector(overviewPrLink(repository, number)) !== null;
}

test("#379 every Hide path removes the exact card at once and backfills Top 5 before delayed responses", async () => {
  for (const target of [
    {
      kind: "completed",
      repository: "acme/api",
      number: 308,
      lane: "Completed",
      metric: "metric-completed",
      counts: ["2", "1"],
    },
    {
      kind: "stopped",
      repository: "acme/cli",
      number: 119,
      lane: "Inactive",
      metric: "metric-inactive",
      counts: ["6", "5"],
    },
    {
      kind: "merged",
      repository: "acme/cli",
      number: 305,
      lane: "Inactive",
      metric: "metric-inactive",
      counts: ["6", "5"],
    },
  ] as const) {
    const app = await createDashboardApp();
    const post = app.hold(hideEndpoints[target.kind]);
    const status = app.hold("/dashboard/api/status");
    expect(boardLane(app, target.lane).count).toBe(target.counts[0]);
    const inactive = target.lane === "Inactive";
    if (inactive) {
      // The sixth Inactive card starts outside Top 5.
      expect(boardHasCard(app, "acme/api", 305)).toBeFalse();
      expect(boardLane(app, "Inactive").more).toBe("Show 1 more");
    }
    const otherCards = boardLane(app, target.lane).cards.filter(
      (label) => label !== `${target.repository} #${target.number}`,
    );
    await confirmBoardHide(app, target.kind, target.repository, target.number);
    expect(app.document.querySelector("dialog[open]")).toBeNull();
    expect(boardHasCard(app, target.repository, target.number)).toBeFalse();
    expect(boardLane(app, target.lane).count).toBe(target.counts[1]);
    expect(metricText(app, target.metric)).toBe(target.counts[1]);
    expect(app.document.querySelector("#board .card-pending, #board [aria-busy='true']")).toBeNull();
    for (const label of otherCards) expect(boardLane(app, target.lane).cards).toContain(label);
    if (inactive) {
      expect(boardHasCard(app, "acme/api", 305)).toBeTrue();
      expect(boardLane(app, "Inactive").more).toBeNull();
    }
    expect(post.bodies).toHaveLength(1);
    await post.release();
    expect(status.pending).toBeGreaterThanOrEqual(1);
    expect(boardHasCard(app, target.repository, target.number)).toBeFalse();
    while (status.pending) await status.release();
    expect(boardHasCard(app, target.repository, target.number)).toBeFalse();
    expect(boardLane(app, target.lane).count).toBe(target.counts[1]);
  }
});

test("#379 pending Hides keep lane expansion and filters and recompute filtered counts and empty states", async () => {
  const app = await createDashboardApp();
  const post = app.hold("/dashboard/api/dismiss-completed");
  app.hold("/dashboard/api/status");
  const inactiveMore = [...app.document.querySelectorAll<HTMLButtonElement>("#board .lane-more")].find((button) =>
    button.getAttribute("aria-label")?.endsWith("in Inactive"),
  )!;
  inactiveMore.click();
  await app.settle();
  expect(boardLane(app, "Inactive").more).toBe("Show fewer");
  await confirmBoardHide(app, "completed", "acme/api", 308);
  expect(boardLane(app, "Inactive").more).toBe("Show fewer");
  expect(boardLane(app, "Inactive").cards).toHaveLength(6);
  expect(boardLane(app, "Completed").count).toBe("1");

  await app.openBoardFilter();
  await app.toggleFilterRepository("acme/api", true);
  await app.applyFilter();
  // The pending Hide still applies to the newly filtered view.
  expect(boardHasCard(app, "acme/api", 308)).toBeFalse();
  expect(boardLane(app, "Completed").count).toBe("1 / 1");
  expect(boardLane(app, "Inactive").count).toBe("3 / 6");
  await confirmBoardHide(app, "completed", "acme/api", 120);
  expect(boardLane(app, "Completed")).toMatchObject({ count: "0 / 0", cards: [], empty: "No matching reviews" });
  expect(metricText(app, "metric-completed")).toBe("0");
  expect(boardLane(app, "Inactive").count).toBe("3 / 6");
  expect(post.bodies).toHaveLength(2);
});

test("#379 a rejected Hide restores only its card while stale polls and other pending Hides stay hidden", async () => {
  const app = await createDashboardApp();
  const completed = app.hold("/dashboard/api/dismiss-completed");
  const stopped = app.hold("/dashboard/api/dismiss-stopped");
  const status = app.hold("/dashboard/api/status");
  const poll = app.client.refresh(true);
  await app.settle();
  expect(status.pending).toBe(1);
  await confirmBoardHide(app, "completed", "acme/api", 308);
  // A second target can be hidden while the first is pending.
  await confirmBoardHide(app, "stopped", "acme/cli", 119);
  expect(boardHasCard(app, "acme/api", 308)).toBeFalse();
  expect(boardHasCard(app, "acme/cli", 119)).toBeFalse();
  expect([completed.bodies.length, stopped.bodies.length]).toEqual([1, 1]);

  // A read started before either Hide cannot resurrect them.
  await status.release();
  await poll;
  expect(boardHasCard(app, "acme/api", 308)).toBeFalse();
  expect(boardHasCard(app, "acme/cli", 119)).toBeFalse();

  await completed.release(Response.json({ error: "stale card" }, { status: 409 }));
  expect(boardHasCard(app, "acme/api", 308)).toBeTrue();
  expect(boardHasCard(app, "acme/cli", 119)).toBeFalse();
  expect(app.document.querySelector("#message")?.textContent).toContain("stale card");
  expect(status.pending).toBeGreaterThanOrEqual(1);
  while (status.pending) await status.release();
  expect(boardHasCard(app, "acme/api", 308)).toBeTrue();
  expect(boardHasCard(app, "acme/cli", 119)).toBeFalse();
  expect(app.document.querySelector("#message")?.textContent).toContain("stale card");
  expect(boardLane(app, "Completed").count).toBe("2");
  expect(boardLane(app, "Inactive").count).toBe("5");

  await stopped.release();
  expect(status.pending).toBeGreaterThanOrEqual(1);
  while (status.pending) await status.release();
  expect(boardHasCard(app, "acme/cli", 119)).toBeFalse();
  expect(boardHasCard(app, "acme/api", 308)).toBeTrue();
  expect(boardLane(app, "Inactive").count).toBe("5");
});

test("#379 Hide keeps an acknowledged removal after a failed refresh and reconciles a lost response", async () => {
  const acknowledged = await createDashboardApp();
  const post = acknowledged.hold("/dashboard/api/dismiss-completed");
  const status = acknowledged.hold("/dashboard/api/status");
  await confirmBoardHide(acknowledged, "completed", "acme/api", 308);
  await post.release();
  await status.release(Response.json({ error: "Status storage is busy." }, { status: 503 }));
  expect(boardHasCard(acknowledged, "acme/api", 308)).toBeFalse();
  expect(boardLane(acknowledged, "Completed").count).toBe("1");
  expect(acknowledged.document.querySelector("#message")?.textContent).toContain(
    "Displayed reviews may be out of date.",
  );

  const lost = await createDashboardApp();
  const lostPost = lost.hold("/dashboard/api/dismiss-stopped");
  const lostStatus = lost.hold("/dashboard/api/status");
  await confirmBoardHide(lost, "stopped", "acme/cli", 119);
  await lostPost.drop();
  // Unknown outcome: stay hidden and reconcile before any duplicate Hide.
  expect(lostStatus.pending).toBeGreaterThanOrEqual(1);
  expect(boardHasCard(lost, "acme/cli", 119)).toBeFalse();
  while (lostStatus.pending) await lostStatus.release();
  // The server still reports the card, so the authoritative read shows it again.
  expect(boardHasCard(lost, "acme/cli", 119)).toBeTrue();
  lostStatus.stop();
  await confirmBoardHide(lost, "stopped", "acme/cli", 119);
  expect(lostPost.bodies).toHaveLength(2);
});

// #057reg stalled Overview action responses are bounded on a fake clock; held requests are the
// controllable Promises (answered, dropped or left unanswered by the test).
const reg057ResponseLimitMs = 30_000;
const reg057PollMs = 5_000;
const reg057FailedRepository = "snowykr/kadai-calendar-with-an-unusually-long-repository-name";
async function reg057ClockedApp(): Promise<{ app: DashboardApp; clock: FakeClock }> {
  const clock = createFakeClock();
  const app = await createDashboardApp(undefined, undefined, undefined, undefined, clock);
  return { app, clock };
}
function reg057Card(app: DashboardApp, repository: string, number: number): HTMLElement {
  const card = app.document.querySelector(overviewPrLink(repository, number))?.closest<HTMLElement>(".card");
  if (!card) throw new Error(`Missing Overview card for ${repository} #${number}`);
  return card;
}
function reg057Feedback(card: Element): { busy: boolean; text: string | null; spinner: boolean } {
  return {
    busy: card.getAttribute("aria-busy") === "true",
    text: card.querySelector(".card-pending")?.textContent?.trim() ?? null,
    spinner: card.querySelector(".card-pending .card-pending-spinner") !== null,
  };
}
const reg057Idle = { busy: false, text: null, spinner: false };
/** A guarded re-activation may replace the exact warning; either way it names the target and stays out of date. */
function reg057ExpectUnconfirmed(app: DashboardApp, identity: string) {
  expect(reg057Message(app)).toContain(identity);
  expect(reg057Message(app)).toContain("Displayed reviews may be out of date.");
}
function reg057StatusReads(app: DashboardApp): number {
  return app.requests.filter((request) => request === "GET /dashboard/api/status").length;
}
function reg057Message(app: DashboardApp): string {
  return app.document.querySelector("#message")?.textContent ?? "";
}
type Reg057Action = {
  repository: string;
  number: number;
  path: string;
  label: string;
  trigger: string;
  response: () => Response;
  activate(app: DashboardApp): Promise<void>;
};
const reg057Actions: Reg057Action[] = [
  {
    repository: reg057FailedRepository,
    number: 74,
    path: "/dashboard/api/retry",
    label: "Retrying…",
    trigger: `Retry review for ${reg057FailedRepository} #74`,
    response: () => Response.json({ status: "requeued", jobId: "job-failed-long-74" }, { status: 202 }),
    async activate(app) {
      reg057Card(app, this.repository, this.number)
        .querySelector<HTMLButtonElement>(`[aria-label="${this.trigger}"]`)!
        .click();
      await app.settle();
      // A guarded activation may open nothing; one that opens a confirmation is confirmed.
      if (app.document.querySelector("dialog[open]"))
        await app.click("dialog[open] .btn-danger, dialog[open] .btn-primary");
    },
  },
  {
    repository: "acme/api",
    number: 128,
    path: "/dashboard/api/cancel",
    label: "Stopping…",
    trigger: "Stop review for acme/api #128",
    response: () => Response.json({ status: "cancelled", jobId: "job-running-api-128" }),
    async activate(app) {
      reg057Card(app, this.repository, this.number)
        .querySelector<HTMLButtonElement>(`[aria-label="${this.trigger}"]`)!
        .click();
      await app.settle();
      if (app.document.querySelector<HTMLDialogElement>("#stop-dialog")?.open) await app.click("#stop-confirm");
    },
  },
];
function reg057TriggerDisabled(app: DashboardApp, action: Reg057Action): boolean {
  return (
    reg057Card(app, action.repository, action.number)
      .querySelector(`[aria-label="${action.trigger}"]`)
      ?.getAttribute("aria-disabled") === "true"
  );
}

test("#057reg Retry and Stop with a 2xx POST and a stalled status GET stop the spinner at the response limit, keep the guard and recover on the next poll", async () => {
  for (const action of reg057Actions) {
    const { app, clock } = await reg057ClockedApp();
    const post = app.hold(action.path);
    const status = app.hold("/dashboard/api/status");
    await action.activate(app);
    expect(reg057Feedback(reg057Card(app, action.repository, action.number))).toEqual({
      busy: true,
      text: action.label,
      spinner: true,
    });
    expect(post.bodies).toHaveLength(1);

    // The POST is acknowledged; the authoritative status read never answers.
    await post.release(action.response());
    expect(status.pending).toBe(1);
    expect(reg057Feedback(reg057Card(app, action.repository, action.number)).busy).toBeTrue();
    await clock.tick(reg057ResponseLimitMs - 1);
    expect(reg057Feedback(reg057Card(app, action.repository, action.number))).toEqual({
      busy: true,
      text: action.label,
      spinner: true,
    });

    // At the limit the spinner and busy state end, the warning names the target and the guard stays.
    await clock.tick(1);
    expect(reg057Feedback(reg057Card(app, action.repository, action.number))).toEqual(reg057Idle);
    expect(app.document.querySelector('#board [aria-busy="true"], #board .card-pending')).toBeNull();
    expect(reg057Message(app)).toContain("Displayed reviews may be out of date.");
    expect(reg057TriggerDisabled(app, action)).toBeTrue();
    await action.activate(app);
    expect(post.bodies).toHaveLength(1);
    expect(app.document.querySelector("dialog[open]")).toBeNull();

    // The stalled read no longer blocks polling: the next interval reads status and releases the target.
    status.stop();
    const reads = reg057StatusReads(app);
    await clock.tick(reg057PollMs);
    expect(reg057StatusReads(app)).toBeGreaterThan(reads);
    expect(reg057Feedback(reg057Card(app, action.repository, action.number))).toEqual(reg057Idle);
    expect(reg057TriggerDisabled(app, action)).toBeFalse();

    // The stalled read answering late changes nothing.
    if (status.pending) await status.release();
    expect(reg057Feedback(reg057Card(app, action.repository, action.number))).toEqual(reg057Idle);
    expect(reg057TriggerDisabled(app, action)).toBeFalse();
    expect(post.bodies).toHaveLength(1);
  }
});

test("#057reg Retry and Stop with a stalled POST drop the spinner at the response limit and keep guard and warning across successful polls until the late response", async () => {
  for (const action of reg057Actions) {
    const { app, clock } = await reg057ClockedApp();
    const post = app.hold(action.path);
    const identity = `${action.repository} #${action.number}`;
    await action.activate(app);
    await clock.tick(reg057ResponseLimitMs - 1);
    expect(reg057Feedback(reg057Card(app, action.repository, action.number))).toEqual({
      busy: true,
      text: action.label,
      spinner: true,
    });
    await clock.tick(1);
    expect(reg057Feedback(reg057Card(app, action.repository, action.number))).toEqual(reg057Idle);
    expect(reg057Message(app)).toContain(`No response yet for ${identity}.`);
    expect(reg057TriggerDisabled(app, action)).toBeTrue();
    await action.activate(app);
    expect(post.bodies).toHaveLength(1);

    // A successful poll is not a response to the POST: it keeps the guard and the warning.
    const reads = reg057StatusReads(app);
    await clock.tick(reg057PollMs);
    expect(reg057StatusReads(app)).toBeGreaterThan(reads);
    expect(reg057Feedback(reg057Card(app, action.repository, action.number))).toEqual(reg057Idle);
    expect(reg057TriggerDisabled(app, action)).toBeTrue();
    reg057ExpectUnconfirmed(app, identity);

    // A late acknowledgement must not restart the spinner while the status read is held.
    const status = app.hold("/dashboard/api/status");
    await post.release(action.response());
    expect(status.pending).toBeGreaterThanOrEqual(1);
    expect(reg057Feedback(reg057Card(app, action.repository, action.number))).toEqual(reg057Idle);
    expect(reg057TriggerDisabled(app, action)).toBeTrue();
    while (status.pending) await status.release();
    expect(reg057Feedback(reg057Card(app, action.repository, action.number))).toEqual(reg057Idle);
    expect(reg057TriggerDisabled(app, action)).toBeFalse();
    expect(post.bodies).toHaveLength(1);
  }
});

async function reg057AttemptHide(app: DashboardApp, kind: HideKind, repository: string, number: number) {
  const label =
    kind === "merged"
      ? `Dismiss merged review for ${repository} #${number}`
      : `Hide ${kind} card for ${repository} #${number}`;
  const trigger = app.document.querySelector<HTMLElement>(`#board [aria-label="${label}"]`);
  if (!trigger) throw new Error(`Missing ${label}`);
  trigger.click();
  await app.settle();
  const confirm = app.document.querySelector<HTMLElement>(
    'dialog[open] #dismiss-confirm, dialog[aria-labelledby="confirm-dialog-title"][open] .btn-danger',
  );
  if (confirm) {
    confirm.click();
    await app.settle();
  }
}

test("#057reg a stalled Hide POST shows the card again at the response limit, blocks a duplicate Hide and keeps its warning across successful polls", async () => {
  for (const target of [
    { kind: "completed", repository: "acme/api", number: 308, lane: "Completed", counts: ["2", "1"] },
    { kind: "stopped", repository: "acme/cli", number: 119, lane: "Inactive", counts: ["6", "5"] },
    { kind: "merged", repository: "acme/cli", number: 305, lane: "Inactive", counts: ["6", "5"] },
  ] as const) {
    const { app, clock } = await reg057ClockedApp();
    const post = app.hold(hideEndpoints[target.kind]);
    const identity = `${target.repository} #${target.number}`;
    await confirmBoardHide(app, target.kind, target.repository, target.number);
    expect(boardHasCard(app, target.repository, target.number)).toBeFalse();
    expect(boardLane(app, target.lane).count).toBe(target.counts[1]);
    expect(app.document.querySelector('#board [aria-busy="true"], #board .card-pending')).toBeNull();
    await clock.tick(reg057ResponseLimitMs - 1);
    expect(boardHasCard(app, target.repository, target.number)).toBeFalse();

    // The optimistic removal is bounded: the unconfirmed card returns with a warning.
    await clock.tick(1);
    expect(boardHasCard(app, target.repository, target.number)).toBeTrue();
    expect(boardLane(app, target.lane).count).toBe(target.counts[0]);
    expect(reg057Message(app)).toContain(`No response yet for ${identity}.`);
    expect(app.document.querySelector('#board [aria-busy="true"], #board .card-pending')).toBeNull();
    await reg057AttemptHide(app, target.kind, target.repository, target.number);
    expect(post.bodies).toHaveLength(1);
    expect(app.document.querySelector("dialog[open]")).toBeNull();

    const reads = reg057StatusReads(app);
    await clock.tick(reg057PollMs);
    expect(reg057StatusReads(app)).toBeGreaterThan(reads);
    expect(boardHasCard(app, target.repository, target.number)).toBeTrue();
    reg057ExpectUnconfirmed(app, identity);

    // The late success is reconciled by a fresh read in which the server no longer reports the card.
    await post.release();
    expect(boardHasCard(app, target.repository, target.number)).toBeFalse();
    expect(boardLane(app, target.lane).count).toBe(target.counts[1]);
    expect(post.bodies).toHaveLength(1);
  }
});

test("#057reg a pending merged Dismiss hides only its submittedAt evidence; a newer review on the same head and epoch stays visible and counted", async () => {
  const app = await createDashboardApp();
  const post = app.hold("/dashboard/api/dismiss");
  await confirmBoardHide(app, "merged", "acme/cli", 305);
  expect(boardHasCard(app, "acme/cli", 305)).toBeFalse();
  expect(boardLane(app, "Inactive").count).toBe("5");
  expect(metricText(app, "metric-inactive")).toBe("5");

  // The same evidence read again stays hidden while the Dismiss is pending.
  await app.client.refresh(true);
  await app.settle();
  expect(boardHasCard(app, "acme/cli", 305)).toBeFalse();
  expect(boardLane(app, "Inactive").count).toBe("5");

  // New merged evidence: same repository, PR, head and dismissal epoch, later submittedAt.
  const cards = app.preview.state.cards;
  const index = cards.findIndex((card) => card.repositoryId === "acme/cli" && card.pullRequestNumber === 305);
  const original = cards[index]!;
  if (original.kind !== "COMPLETED" || !original.mergedWithoutFix) throw new Error("expected merged card");
  const newer = { ...original, submittedAt: new Date(Date.parse(original.submittedAt) + 60_000).toISOString() };
  expect(newer.dismissalEpoch).toBe(original.dismissalEpoch);
  expect(newer.headSha).toBe(original.headSha);
  cards.splice(index, 1, newer as DashboardCard);
  await app.client.refresh(true);
  await app.settle();
  expect(boardHasCard(app, "acme/cli", 305)).toBeTrue();
  expect(boardLane(app, "Inactive").count).toBe("6");
  expect(metricText(app, "metric-inactive")).toBe("6");
  expect(app.document.querySelector('#board [aria-label="Dismiss merged review for acme/cli #305"]')).not.toBeNull();

  // The old Dismiss succeeding later does not hide the newer evidence.
  await post.release(Response.json({ status: "dismissed" }));
  expect(boardHasCard(app, "acme/cli", 305)).toBeTrue();
  expect(boardLane(app, "Inactive").count).toBe("6");
  expect(post.bodies).toHaveLength(1);
});

test("#057edge a Reviews Stop deduped onto a never-answered Overview Stop can still be closed by Close or Escape after the response limit, and polling resumes", async () => {
  for (const close of ["button", "escape"] as const) {
    const { app, clock } = await reg057ClockedApp();
    const session = app.preview.state.sessions.find((row) => row.state === "RUNNING" && row.cancellable === true);
    if (!session) throw new Error("Missing running Reviews fixture");
    // The Overview card and the Reviews row name the same job and execution attempt.
    const index = app.preview.state.cards.findIndex((card) => card.jobId === "job-running-api-128");
    app.preview.state.cards.splice(index, 1, {
      ...app.preview.state.cards[index]!,
      jobId: session.jobId,
      cancellation: { kind: "execution", attempt: session.attempt },
    } as DashboardCard);
    await app.client.refresh(true);
    const cancelPost = app.hold("/dashboard/api/cancel");

    await app.click(`#board [aria-label="Stop review for acme/api #128"]`);
    await app.click("#stop-confirm");
    expect(cancelPost.bodies).toEqual([{ jobId: session.jobId, attempt: session.attempt }]);

    await app.click("[data-tab=reviews]");
    const label = `${session.repositoryLabel} #${session.pullRequestNumber}`;
    await app.click(`#sessions button[aria-label="Stop review ${label}"]`);
    if (app.document.querySelector<HTMLDialogElement>("#stop-dialog")?.open) await app.click("#stop-confirm");
    expect(cancelPost.bodies).toHaveLength(1);

    // The Overview POST never answers; past the response limit the operator can still leave.
    await clock.tick(reg057ResponseLimitMs + 5_000);
    if (close === "button") await app.click("#stop-close");
    else {
      app.document.querySelector("#stop-dialog")!.dispatchEvent(new app.window.Event("cancel", { cancelable: true }));
      await app.settle();
    }
    expect(app.document.querySelector("dialog[open]")).toBeNull();
    expect(cancelPost.bodies).toHaveLength(1);
    expect(cancelPost.pending).toBe(1);

    // No lingering modal blocks regular Overview polling.
    const reads = reg057StatusReads(app);
    await clock.tick(reg057PollMs);
    expect(reg057StatusReads(app)).toBeGreaterThan(reads);
    expect(cancelPost.bodies).toHaveLength(1);
  }
});

test("#057edge an explicit 409 for an Overview Stop that a Reviews Stop was deduped onto is reported in Reviews without a second POST", async () => {
  const app = await createDashboardApp();
  const session = app.preview.state.sessions.find((row) => row.state === "RUNNING" && row.cancellable === true);
  if (!session) throw new Error("Missing running Reviews fixture");
  // The Overview card and the Reviews row name the same job and execution attempt.
  const index = app.preview.state.cards.findIndex((card) => card.jobId === "job-running-api-128");
  app.preview.state.cards.splice(index, 1, {
    ...app.preview.state.cards[index]!,
    jobId: session.jobId,
    cancellation: { kind: "execution", attempt: session.attempt },
  } as DashboardCard);
  await app.client.refresh(true);
  const target = { jobId: session.jobId, attempt: session.attempt };
  const cancelPost = app.hold("/dashboard/api/cancel");

  await app.click(`#board [aria-label="Stop review for acme/api #128"]`);
  await app.click("#stop-confirm");
  expect(cancelPost.bodies).toEqual([target]);
  expect(reg057Feedback(reg057Card(app, "acme/api", 128)).text).toBe("Stopping…");

  await app.click("[data-tab=reviews]");
  const label = `${session.repositoryLabel} #${session.pullRequestNumber}`;
  await app.click(`#sessions button[aria-label="Stop review ${label}"]`);
  if (app.document.querySelector<HTMLDialogElement>("#stop-dialog")?.open) await app.click("#stop-confirm");
  expect(cancelPost.bodies).toEqual([target]);
  const reviewMessage = () => app.document.querySelector("#review-message");
  expect(reviewMessage()?.textContent).toContain("already in progress from Overview");

  // The shared Stop is explicitly rejected while the operator is still on Reviews.
  const rejection = "This execution attempt is no longer running.";
  await cancelPost.release(Response.json({ error: rejection }, { status: 409 }));
  await app.settle();

  // Reviews reports the rejection where the operator is, and no longer claims the Stop is in progress.
  expect(reviewMessage()?.textContent).toContain("Unable to stop this work: " + rejection);
  expect(reviewMessage()?.textContent).not.toContain("already in progress");
  expect(reviewMessage()?.classList.contains("error")).toBeTrue();
  expect(reg057Feedback(reg057Card(app, "acme/api", 128))).toEqual(reg057Idle);
  // The rejection is never resent from either entry point.
  expect(cancelPost.bodies).toEqual([target]);
  expect(app.requests.filter((request) => request === "POST /dashboard/api/cancel")).toHaveLength(1);
  expect(app.preview.state.writes.filter((write) => write.startsWith("cancel:"))).toEqual([]);
});

test.each([
  "drop",
  "503",
])("#057edge unacknowledged Hide recovers after early %s and stalled refresh", async (outcome) => {
  const { app, clock } = await reg057ClockedApp();
  const post = app.hold("/dashboard/api/dismiss-completed");
  await confirmBoardHide(app, "completed", "acme/api", 308);
  const status = app.hold("/dashboard/api/status");
  if (outcome === "drop") await post.drop();
  else await post.release(Response.json({ error: "Busy" }, { status: 503 }));
  expect(status.pending).toBeGreaterThanOrEqual(1);
  expect(boardHasCard(app, "acme/api", 308)).toBeFalse();
  await clock.tick(reg057ResponseLimitMs);
  expect(boardHasCard(app, "acme/api", 308)).toBeTrue();
  expect(boardLane(app, "Completed").count).toBe("2");
  await reg057AttemptHide(app, "completed", "acme/api", 308);
  expect(post.bodies).toHaveLength(1);
});

test("#057edge a Hide restored at the response limit stays visible after a late transport failure or 5xx and a failed or timed-out status read", async () => {
  for (const outcome of [
    { post: "drop", read: "503" },
    { post: "503", read: "timeout" },
  ] as const) {
    const { app, clock } = await reg057ClockedApp();
    const post = app.hold("/dashboard/api/dismiss-completed");
    await confirmBoardHide(app, "completed", "acme/api", 308);
    expect(boardHasCard(app, "acme/api", 308)).toBeFalse();
    await clock.tick(reg057ResponseLimitMs);
    expect(boardHasCard(app, "acme/api", 308)).toBeTrue();
    expect(boardLane(app, "Completed").count).toBe("2");

    // The POST fails without the server applying any write; the confirming read is held.
    const status = app.hold("/dashboard/api/status");
    if (outcome.post === "drop") await post.drop();
    else await post.release(Response.json({ error: "Dashboard storage is busy." }, { status: 503 }));
    expect(app.preview.state.writes.filter((write) => write.startsWith("hide-completed:"))).toEqual([]);
    expect(boardHasCard(app, "acme/api", 308)).toBeTrue();
    expect(boardLane(app, "Completed").count).toBe("2");

    if (outcome.read === "503") {
      expect(status.pending).toBeGreaterThanOrEqual(1);
      while (status.pending) await status.release(Response.json({ error: "Status storage is busy." }, { status: 503 }));
    } else {
      await clock.tick(reg057ResponseLimitMs);
    }
    // Without a successful acknowledgement the restored card is not hidden again.
    expect(boardHasCard(app, "acme/api", 308)).toBeTrue();
    expect(boardLane(app, "Completed").count).toBe("2");
    expect(post.bodies).toHaveLength(1);
  }
});

test("#057edge a pending Retry does not lock Hide on a newer stop of the same job and head", async () => {
  const app = await createDashboardApp();
  const cards = app.preview.state.cards;
  const index = cards.findIndex((card) => card.jobId === "job-stopped-cli-119");
  const stopped = cards[index]!;
  if (stopped.kind !== "INACTIVE" || stopped.tag !== "STOPPED") throw new Error("Missing stopped review fixture");
  // Retry and Hide are both offered; the newest update keeps the card in the visible Inactive Top 5.
  cards.splice(index, 1, { ...stopped, retryable: true, updatedAt: new Date().toISOString() } as DashboardCard);
  await app.client.refresh(true);
  const retryPost = app.hold("/dashboard/api/retry");
  const hidePost = app.hold("/dashboard/api/dismiss-stopped");
  await app.click('#board [aria-label="Retry review for acme/cli #119"]');
  expect(retryPost.bodies).toEqual([{ jobId: "job-stopped-cli-119" }]);
  expect(reg057Feedback(reg057Card(app, "acme/cli", 119)).text).toBe("Retrying…");

  // Same job and head, requeued and stopped again: a newer generation with its own stop token.
  const newer = {
    ...cards[index]!,
    stopToken: "stop-token-second-generation",
    updatedAt: new Date(Date.now() + 60_000).toISOString(),
  } as DashboardCard;
  expect(newer.jobId).toBe(stopped.jobId);
  expect(newer.headSha).toBe(stopped.headSha);
  cards.splice(index, 1, newer);
  await app.client.refresh(true);
  await app.settle();
  expect(reg057Feedback(reg057Card(app, "acme/cli", 119))).toEqual(reg057Idle);

  await reg057AttemptHide(app, "stopped", "acme/cli", 119);
  expect(hidePost.bodies).toEqual([{ jobId: "job-stopped-cli-119", stopToken: "stop-token-second-generation" }]);
  expect(retryPost.bodies).toHaveLength(1);
});

test.each([
  "deadline",
  "409",
])("#057edge Escape after a Retry %s redraws the board under another card's open Stop dialog restores focus to that card's live Stop", async (outcome) => {
  const { app, clock } = await reg057ClockedApp();
  const retry = reg057Actions[0]!;
  const stopLabel = "Stop review for acme/api #128";
  const liveStop = () =>
    reg057Card(app, "acme/api", 128).querySelector<HTMLButtonElement>(`button[aria-label="${stopLabel}"]`)!;
  const retryPost = app.hold(retry.path);
  const cancelPost = app.hold("/dashboard/api/cancel");

  // Card A: Retry is sent and left pending.
  await retry.activate(app);
  expect(retryPost.bodies).toHaveLength(1);
  expect(reg057Feedback(reg057Card(app, retry.repository, retry.number)).text).toBe(retry.label);

  // Card B: Stop is opened from the keyboard but not confirmed.
  const opener = liveStop();
  opener.focus();
  opener.click();
  await app.settle();
  const dialog = app.document.querySelector<HTMLDialogElement>("#stop-dialog")!;
  expect(dialog.open).toBeTrue();
  expect(dialog.textContent).toContain("Stop review acme/api #128?");

  // The Retry settles while the dialog is open, and the board is redrawn underneath it.
  if (outcome === "deadline") await clock.tick(reg057ResponseLimitMs);
  else await retryPost.release(Response.json({ error: "This review can no longer be retried." }, { status: 409 }));
  await app.settle();
  expect(reg057Feedback(reg057Card(app, retry.repository, retry.number))).toEqual(reg057Idle);
  expect(dialog.open).toBeTrue();

  // Escape returns focus to card B's live Stop for the same exact action, not the Overview tab.
  dialog.dispatchEvent(new app.window.Event("cancel", { cancelable: true }));
  await app.settle();
  expect(dialog.open).toBeFalse();
  const stop = liveStop();
  expect(stop.isConnected).toBeTrue();
  expect(stop.getAttribute("aria-disabled")).not.toBe("true");
  expect(app.document.activeElement).toBe(stop);
  expect(app.document.activeElement?.getAttribute("aria-label")).toBe(stopLabel);

  // Closing the dialog never sends a Stop.
  expect(cancelPost.bodies).toEqual([]);
  expect(app.requests.filter((request) => request === "POST /dashboard/api/cancel")).toHaveLength(0);
  expect(app.preview.state.writes.filter((write) => write.startsWith("cancel:"))).toEqual([]);
  expect(retryPost.bodies).toHaveLength(1);
});
