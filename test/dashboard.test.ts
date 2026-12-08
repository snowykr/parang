import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createDashboardControls, createReviewIngress } from "../src/cli/daemon/run.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { createProductionRepositoryCliApi } from "../src/cli/repository-api.js";
import type { RepositoryConfig } from "../src/config/types.js";
import { createEnvironmentControls, executeEnvironmentOperation } from "../src/control/environments.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { createDashboardHandler, type DashboardControl } from "../src/http/dashboard.js";
import { parseComputeEnvironmentMutation } from "../src/http/dashboard-environments.js";
import { GitHubReviewTargetError } from "../src/ingress/github.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { ComputeEnvironmentStore } from "../src/storage/compute-environments.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  type DashboardConflictingCard,
  makeDescriptionSnapshotKey,
  publicationActionKeyV2,
  publicationBodyDigestV2,
  publicationMarkerV2,
  UnresolvedPostSettleError,
} from "../src/storage/repository-types.js";
import { markLocalReady } from "./fixtures/compute-environment.js";
import { deferClaimedReview, recordCurrentCiSnapshot, seedRepositories } from "./fixtures/repositories.js";

const auth = `Basic ${Buffer.from("operator:secret").toString("base64")}`;
const reviewDescriptionIdentity = {
  observedDescriptionDigest: "d".repeat(64),
  projectionDigest: "e".repeat(64),
} as const;
const reviewJobIdentity = (baseSha: string, repository: RepositoryConfig & { githubHost?: string }) => ({
  baseSha,
  reviewConfigId: policyReviewConfigId(repository, repository.githubHost ?? "github.com"),
  policyDigest: gjcReviewPolicyDigest(),
  ...reviewDescriptionIdentity,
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
  expect(page.indexOf('id="review-compute-environments"')).toBeGreaterThan(page.indexOf('id="repository-form"'));
  expect(page).toContain('id="review-compute-environments" tabindex="-1"');
  const script = page.split("<script>")[1]!.split("</script>")[0]!;
  new Function(script);
  const start = script.indexOf("function manageWorkers()"),
    end = script.indexOf("$('manage-workers').onclick", start);
  const effects: unknown[] = [];
  const manage = new Function("selectTab", "history", "$", `${script.slice(start, end)};return manageWorkers;`)(
    (name: string) => effects.push(name),
    { replaceState: (_: unknown, __: string, hash: string) => effects.push(hash) },
    () => ({ focus: () => effects.push("focus"), scrollIntoView: () => effects.push("scroll") }),
  );
  manage();
  expect(effects).toEqual(["repositories", "#repositories/review-compute-environments", "focus", "scroll"]);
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
  expect(page).toContain('<body><main>\n<nav class="tabs" aria-label="Dashboard sections">');
  for (const removed of [
    "<header",
    ".topbar",
    ".top-actions",
    ".brand",
    ".subhead",
    "Parang control center",
    "Review operations at a glance",
    "running now",
    "awaiting review",
    "current-head reviews",
    "inactive lane",
  ]) {
    expect(page).not.toContain(removed);
  }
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
  // Retry timestamps on review cards still use this shared style.
  expect(page).toContain(".metric-note{color:var(--subtle);font-size:12px;margin-top:2px}");
  expect(page).toContain("retryAt.className='metric-note'");
});

test("Settings renders repository controls and discovery errors without queue counters", async () => {
  const page = await (
    await handler()(new Request("http://localhost/dashboard", { headers: { authorization: auth } }))
  ).text();
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  if (script === undefined) throw new Error("dashboard script is missing");
  const start = script.indexOf("function rows(");
  const end = script.indexOf("$('refresh-repositories').onclick", start);
  if (start < 0 || end < 0) throw new Error("dashboard repository renderer is missing");

  class Element {
    children: Element[] = [];
    dataset: Record<string, string> = {};
    attributes: Record<string, string> = {};
    innerHTML = "";
    textContent = "";
    constructor(readonly tagName: string) {}
    append(...children: Element[]) {
      this.children.push(...children);
    }
    replaceChildren(...children: Element[]) {
      this.children = children;
    }
    setAttribute(name: string, value: string) {
      this.attributes[name] = value;
    }
  }
  const root = new Element("div");
  const requests: string[] = [];
  const status = {
    id: "repo",
    discoveryErrors: [{ component: "ci", kind: "rate_limited" }],
    get queuedReviews(): never {
      throw new Error("Settings must not read queuedReviews");
    },
    get pendingCi(): never {
      throw new Error("Settings must not read pendingCi");
    },
  };
  const render = new Function("$", "document", "call", `${script.slice(start, end)};return refreshRepositories;`)(
    () => root,
    { createElement: (tag: string) => new Element(tag) },
    async (path: string) => {
      requests.push(path);
      if (path === "/dashboard/api/repositories/status") return { repositories: [status] };
      if (path === "/dashboard/api/repositories") {
        return [{ id: "repo", externalId: "acme/widget", enabled: true, autoSelfReview: true }];
      }
      throw new Error(`Unexpected request: ${path}`);
    },
  ) as () => Promise<void>;
  await render();
  expect(requests).toEqual(["/dashboard/api/repositories", "/dashboard/api/repositories/status"]);
  const table = root.children[0]!;
  expect([...table.innerHTML.matchAll(/<th(?:\s[^>]*)?>(.*?)<\/th>/g)].map((match) => match[1])).toEqual([
    "Repository",
    "Automatic reviews",
    "Require passed CI",
    "Webhook",
    "Auto self-review",
    "PR notices",
    "CI source",
    "Required checks",
    "",
  ]);
  const cells = table.children[0]!.children[0]!.children;
  expect(cells).toHaveLength(9);
  expect(cells[0]!.children[0]!.textContent).toBe("acme/widget");
  expect(cells[0]!.children[1]!.textContent).toBe("Reading CI fails: rate limited");
  expect(cells[1]!.children[0]!.children[0]!.dataset.enabled).toBe("true");
  expect(cells[2]!.dataset.policyCell).toBe("true");
  expect(cells[3]!.dataset.webhookCell).toBe("true");
  expect(cells[4]!.children[0]!.children[0]!.dataset.autoSelfReview).toBe("true");
  expect(cells[5]!.children[0]!.children[0]!.dataset.prNotices).toBe("true");
  expect(cells[6]!.children[0]!.dataset.ciSource).toBe("true");
  expect(cells[7]!.children[0]!.dataset.requiredCiChecks).toBe("true");
  expect(cells[8]!.children[0]!.textContent).toBe("Remove");
});

test("Settings retains the repositories panel, hash and navigation behavior", async () => {
  const page = await (
    await handler()(new Request("http://localhost/dashboard", { headers: { authorization: auth } }))
  ).text();
  const tabs = [...page.matchAll(/<button class="tab"[^>]*data-tab="([^"]+)"[^>]*>([^<]+)<\/button>/g)].map(
    ([, name, label]) => ({
      dataset: { tab: name },
      label,
      selected: "false",
      onclick: () => {},
      setAttribute(_name: string, value: string) {
        this.selected = value;
      },
    }),
  );
  expect(tabs.map((tab) => [tab.dataset.tab, tab.label])).toEqual([
    ["overview", "Overview"],
    ["reviews", "Reviews"],
    ["repositories", "Settings"],
  ]);
  const panels = ["overview", "reviews", "repositories"].map((name) => ({
    dataset: { panel: name },
    classList: { toggle: (_name: string, active: boolean) => activePanels.set(name, active) },
  }));
  const activePanels = new Map<string, boolean>();
  const hashes: string[] = [];
  const refreshed: string[] = [];
  const script = page.split("<script>")[1]!.split("</script>")[0]!;
  const selectTab = new Function(
    "document",
    "history",
    "refreshRepositories",
    "refreshSessions",
    `${script.slice(script.indexOf("function selectTab("), script.indexOf("$('review-form').onsubmit"))};return selectTab;`,
  )(
    { querySelectorAll: (selector: string) => (selector === ".tab" ? tabs : panels) },
    { replaceState: (_state: unknown, _unused: string, hash: string) => hashes.push(hash) },
    () => refreshed.push("repositories"),
    () => refreshed.push("reviews"),
  ) as (name: string, persist?: boolean) => void;
  tabs[2]!.onclick();
  expect(tabs.map((tab) => tab.selected)).toEqual(["false", "false", "true"]);
  expect([...activePanels.values()]).toEqual([false, false, true]);
  expect(hashes).toEqual(["#repositories"]);
  expect(refreshed).toEqual(["repositories"]);
  tabs[1]!.onclick();
  expect(tabs.map((tab) => tab.selected)).toEqual(["false", "true", "false"]);
  expect([...activePanels.values()]).toEqual([false, true, false]);
  tabs[0]!.onclick();
  expect(tabs.map((tab) => tab.selected)).toEqual(["true", "false", "false"]);
  expect([...activePanels.values()]).toEqual([true, false, false]);
  expect(hashes).toEqual(["#repositories", "#reviews", "#overview"]);
  expect(refreshed).toEqual(["repositories", "reviews"]);
  selectTab("repositories", false);
  expect(tabs[2]!.selected).toBe("true");
  expect(hashes).toHaveLength(3);
});

test("trusted-network dashboard omits Basic authentication", async () => {
  const controls: DashboardControl = {
    status: () => ({
      cards: [],
      jobs: [],
      waitingForCi: [],
      completedReviews: [],
      queueDepth: 0,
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
  let outcome: "requeued" | "not_found" | "blocked_stale" = "requeued";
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

test("dashboard restores ordered circular card controls before the PR link", async () => {
  const dashboard = handler({
    status: () => ({
      cards: [
        {
          kind: "INACTIVE",
          lane: "Inactive",
          tag: "FAILED",
          reason: "worker_failure",
          repositoryId: "repo",
          pullRequestNumber: 7,
          pullRequestUrl: "https://github.com/acme/widget/pull/7",
          headSha: "a".repeat(40),
          jobId: "job",
          cancellable: false,
          retryable: true,
        },
      ],
      jobs: [
        {
          id: "job",
          repositoryId: "repo",
          pullRequestNumber: 7,
          pullRequestUrl: "https://github.com/acme/widget/pull/7",
          headSha: "a".repeat(40),
          state: "FAILED",
          priority: 0,
          requestedAt: "2026-08-21T00:00:00.000Z",
          cancellable: false,
          retryable: true,
        },
      ],
      waitingForCi: [],
      completedReviews: [],
      queueDepth: 0,
    }),
  });
  const html = await (
    await dashboard(new Request("http://localhost/dashboard", { headers: { authorization: auth } }))
  ).text();
  const rendererStart = html.indexOf("function renderTypedCard");
  const rendererEnd = html.indexOf("function drawCards", rendererStart);
  if (rendererStart < 0 || rendererEnd < 0) throw new Error("typed card renderer is missing");
  const renderer = html.slice(rendererStart, rendererEnd);
  expect(renderer).toContain("icon-button danger");
  expect(renderer).toContain("icon-button retry-button");
  expect(renderer).toContain("icon-button dismiss-button");
  expect(renderer).toContain("icon-button pr-link-button");
  expect(renderer).toContain("'Hide completed card'");
  expect(renderer).toContain("'Hide completed card for pull request #'+String(item.pullRequestNumber)");
  expect(renderer).toContain("item.kind==='COMPLETED'&&item.lane==='Completed'");
  expect(renderer).toContain("'Hide stopped card'");
  expect(renderer).toContain("'Hide stopped card for pull request #'+String(item.pullRequestNumber)");
  expect(renderer).toContain("item.kind==='INACTIVE'&&item.tag==='STOPPED'&&item.jobId&&item.stopToken");
  expect(renderer.indexOf("topActions.append(stop)")).toBeLessThan(renderer.indexOf("topActions.append(retry)"));
  expect(renderer.indexOf("topActions.append(dismiss)")).toBeLessThan(renderer.indexOf("topActions.append(link)"));
  expect(renderer.indexOf("topActions.append(hide)")).toBeLessThan(renderer.indexOf("topActions.append(link)"));
  expect(renderer.indexOf("topActions.append(hideStopped)")).toBeLessThan(renderer.indexOf("topActions.append(link)"));
  expect(renderer).toContain("M6 6h12v12H6V6Z");
  expect(renderer).toContain("M12 5a7 7 0 1 1-6.7 5H3");
  expect(renderer).toContain("M6.4 7.8 7.8 6.4");
  expect(renderer).toContain("linkSvg.append(linkPath)");
  expect(renderer).not.toContain("textContent='Stop'");
  expect(renderer).not.toContain("textContent='Retry'");
  expect(renderer).not.toContain("textContent='Dismiss'");
  expect(renderer).toContain("jsonOptions({jobId:item.jobId})");
  expect(renderer).toContain(
    "call('/dashboard/api/dismiss-stopped',jsonOptions({jobId:item.jobId,stopToken:item.stopToken}))",
  );
  expect(renderer).not.toContain("call('/dashboard/api/dismiss-stopped',jsonOptions({jobId:item.jobId}))");
  expect(html).toContain("body:{jobId:job.jobId,attempt:target.attempt}");
  expect(html).toContain("body:{jobId:job.jobId,queuedAt:target.queuedAt,afterAttempt:target.afterAttempt}");
  expect(html).toContain(
    "jsonOptions({repositoryId:job.repositoryId,pullRequestNumber:job.pullRequestNumber,headSha:job.headSha})",
  );
  expect(html).toContain(
    "jsonOptions({repositoryId:item.repositoryId,pullRequestNumber:item.pullRequestNumber,headSha:item.headSha})",
  );
  expect(html).toContain("state.focusReturn");
  expect(html).toContain("function openDismiss");
  expect(html).not.toContain("restart-dialog");
});

test("dashboard stopped hide requires an observed stop token and waits for durable dismissal before refreshing", async () => {
  const html = await (
    await handler()(new Request("http://localhost/dashboard", { headers: { authorization: auth } }))
  ).text();
  const rendererStart = html.indexOf("function renderTypedCard");
  const rendererEnd = html.indexOf("function drawCards", rendererStart);
  if (rendererStart < 0 || rendererEnd < 0) throw new Error("typed card renderer is missing");

  class FakeElement {
    className = "";
    title = "";
    onclick?: () => Promise<void> | void;
    readonly childNodes: FakeElement[] = [];
    readonly attributes = new Map<string, string>();
    readonly classList = {
      add: (name: string) => {
        this.className += ` ${name}`;
      },
    };
    append(...nodes: FakeElement[]): void {
      this.childNodes.push(...nodes);
    }
    setAttribute(name: string, value: string): void {
      this.attributes.set(name, value);
    }
  }
  const calls: Array<{ path: string; options: RequestInit }> = [];
  const observedStopToken = " stop-S1:감사 ";
  const refreshes: boolean[] = [];
  const errors: Array<{ text: string; error: boolean }> = [];
  const dialogs: string[] = [];
  let rejectDismissal = false;
  let finishDismissal: () => void = () => {
    throw new Error("dismissal is not pending");
  };
  const dismissal = new Promise<void>((resolve) => {
    finishDismissal = resolve;
  });
  const render = new Function(
    "document",
    "call",
    "jsonOptions",
    "refresh",
    "say",
    "message",
    "openStop",
    "openDismiss",
    `${html.slice(rendererStart, rendererEnd)};return renderTypedCard;`,
  )(
    { createElement: () => new FakeElement(), createElementNS: () => new FakeElement() },
    async (path: string, options: RequestInit) => {
      calls.push({ path, options });
      if (rejectDismissal) throw new Error("conflict");
      await dismissal;
    },
    (body: unknown) => ({ method: "POST", body: JSON.stringify(body) }),
    async (force: boolean) => {
      refreshes.push(force);
    },
    (_node: unknown, text: string, error: boolean) => {
      errors.push({ text, error });
    },
    {},
    () => {
      dialogs.push("stop");
    },
    () => {
      dialogs.push("merged");
    },
  ) as (item: Record<string, unknown>) => FakeElement;
  const actions = (overrides: Record<string, unknown> = {}): FakeElement[] => {
    const card = render({
      kind: "INACTIVE",
      lane: "Inactive",
      tag: "STOPPED",
      jobId: "stopped-job",
      stopToken: observedStopToken,
      repositoryId: "repo",
      pullRequestNumber: 7,
      pullRequestUrl: "https://github.com/acme/widget/pull/7",
      headSha: "a".repeat(40),
      cancellable: false,
      ...overrides,
    });
    const controls = card.childNodes[0]?.childNodes.find((node) => node.className === "card-top-actions");
    if (!controls) throw new Error("card controls are missing");
    return controls.childNodes;
  };
  const stopped = actions();
  expect(stopped.map((node) => node.title)).toEqual(["Hide stopped card", "Open pull request"]);
  const hide = stopped[0]!;
  expect(hide.attributes.get("aria-label")).toBe("Hide stopped card for pull request #7");
  expect(hide.className).toBe("icon-button dismiss-button");
  expect(hide.childNodes).toHaveLength(1);
  for (const overrides of [
    { jobId: undefined },
    { jobId: "" },
    { stopToken: undefined },
    { stopToken: null },
    { stopToken: "" },
    { tag: "FAILED", retryable: true },
    { tag: "SUPERSEDED" },
    { kind: "RUNNING", lane: "In progress", cancellable: true },
    { kind: "QUEUED", lane: "Queued", gate: { kind: "CI_RUNNING", tag: "CI RUNNING" }, cancellable: true },
    { kind: "COMPLETED", lane: "Completed" },
    { kind: "COMPLETED", mergedWithoutFix: true },
    { kind: "REQUESTED_AWAITING_CI", lane: "Queued" },
    { kind: "PUBLICATION_RETRYING", lane: "In progress" },
  ]) {
    expect(actions(overrides).some((node) => node.title === "Hide stopped card")).toBeFalse();
  }

  const newStopped = actions({ stopToken: "stop-S2" });
  expect(newStopped.map((node) => node.title)).toEqual(["Hide stopped card", "Open pull request"]);
  const pending = hide.onclick?.();
  expect(calls).toEqual([
    {
      path: "/dashboard/api/dismiss-stopped",
      options: {
        method: "POST",
        body: JSON.stringify({ jobId: "stopped-job", stopToken: observedStopToken }),
      },
    },
  ]);
  expect(refreshes).toEqual([]);
  finishDismissal();
  await pending;
  expect(refreshes).toEqual([true]);
  expect(dialogs).toEqual([]);
  expect(errors).toEqual([]);

  rejectDismissal = true;
  await hide.onclick?.();
  expect(refreshes).toEqual([true]);
  expect(errors).toEqual([{ text: "conflict", error: true }]);
  expect(dialogs).toEqual([]);
  rejectDismissal = false;

  await newStopped[0]?.onclick?.();
  expect(calls.at(-1)).toEqual({
    path: "/dashboard/api/dismiss-stopped",
    options: { method: "POST", body: JSON.stringify({ jobId: "stopped-job", stopToken: "stop-S2" }) },
  });
  expect(refreshes).toEqual([true, true]);

  const failed = actions({ tag: "FAILED", retryable: true });
  expect(failed.map((node) => node.title)).toEqual(["Retry review", "Open pull request"]);
  await failed[0]?.onclick?.();
  expect(calls.at(-1)?.path).toBe("/dashboard/api/retry");
  const completed = actions({ kind: "COMPLETED", lane: "Completed" });
  expect(completed.map((node) => node.title)).toEqual(["Hide completed card", "Open pull request"]);
  await completed[0]?.onclick?.();
  expect(calls.at(-1)).toEqual({
    path: "/dashboard/api/dismiss-completed",
    options: {
      method: "POST",
      body: JSON.stringify({ repositoryId: "repo", pullRequestNumber: 7, headSha: "a".repeat(40) }),
    },
  });
  const merged = actions({ kind: "COMPLETED", mergedWithoutFix: true });
  expect(merged.map((node) => node.title)).toEqual(["Dismiss merged review", "Open pull request"]);
  await merged[0]?.onclick?.();
  expect(dialogs).toEqual(["merged"]);
});

test("dashboard conflicting cards keep only the accessible red status tag and queued job actions", async () => {
  const html = await (
    await handler()(new Request("http://localhost/dashboard", { headers: { authorization: auth } }))
  ).text();
  const rendererStart = html.indexOf("function renderTypedCard");
  const rendererEnd = html.indexOf("function drawCards", rendererStart);
  const boardStart = html.indexOf("function sortedCards", rendererEnd);
  const boardEnd = html.indexOf("function toggleCardSort", boardStart);
  const cancellationStart = html.indexOf("function cancellationRequest", boardEnd);
  const cancellationEnd = html.indexOf("async function confirmStop", cancellationStart);
  if ([rendererStart, rendererEnd, boardStart, boardEnd, cancellationStart, cancellationEnd].some((index) => index < 0))
    throw new Error("dashboard card rendering or queued cancellation is missing");

  class FakeElement {
    constructor(readonly tagName: string) {}
    className = "";
    textContent = "";
    title = "";
    value = "";
    selected = false;
    onclick?: () => unknown;
    onchange?: () => Promise<void>;
    readonly childNodes: FakeElement[] = [];
    readonly attributes = new Map<string, string>();
    readonly classList = {
      add: (...names: string[]) => {
        this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...names])].join(" ");
      },
    };
    append(...nodes: FakeElement[]): void {
      this.childNodes.push(...nodes);
    }
    replaceChildren(...nodes: FakeElement[]): void {
      this.childNodes.splice(0, this.childNodes.length, ...nodes);
    }
    setAttribute(name: string, value: string): void {
      this.attributes.set(name, value);
    }
  }
  const descendants = (element: FakeElement): FakeElement[] => [element, ...element.childNodes.flatMap(descendants)];
  const allText = (element: FakeElement): string =>
    [element.textContent, ...element.childNodes.map(allText)].filter(Boolean).join(" ");
  const board = new FakeElement("DIV");
  const state = { cardSortDirection: "desc" };
  const requests: Array<{ path: string; body: string }> = [];
  const stopped: DashboardConflictingCard[] = [];
  const refreshes: boolean[] = [];
  const confirmations: string[] = [];
  const controls = new Function(
    "document",
    "call",
    "jsonOptions",
    "refresh",
    "say",
    "message",
    "openStop",
    "openDismiss",
    "$",
    "state",
    "window",
    `${html.slice(rendererStart, rendererEnd)};${html.slice(boardStart, boardEnd)};${html.slice(cancellationStart, cancellationEnd)};return {renderTypedCard,renderCardBoard,cancellationRequest};`,
  )(
    {
      createElement: (tagName: string) => new FakeElement(tagName.toUpperCase()),
      createElementNS: (_namespace: string, tagName: string) => new FakeElement(tagName.toUpperCase()),
    },
    async (path: string, options: { body: string }) => {
      requests.push({ path, body: options.body });
    },
    (body: unknown) => ({ method: "POST", body: JSON.stringify(body) }),
    async (force: boolean) => {
      refreshes.push(force);
    },
    (_node: unknown, text: string, error: boolean) => {
      if (error) throw new Error(text);
    },
    {},
    (item: DashboardConflictingCard) => {
      stopped.push(item);
    },
    () => {
      throw new Error("Conflicts must not offer dismissal");
    },
    () => board,
    state,
    {
      confirm: (text: string) => {
        confirmations.push(text);
        return true;
      },
    },
  ) as {
    renderTypedCard: (item: DashboardConflictingCard) => FakeElement;
    renderCardBoard: (items: DashboardConflictingCard[]) => void;
    cancellationRequest: (item: DashboardConflictingCard) => unknown;
  };
  const base: DashboardConflictingCard = {
    kind: "CONFLICTING",
    lane: "Queued",
    tag: "CONFLICTING",
    copy: "Pull request has merge conflicts.",
    repositoryId: "repo",
    repositoryLabel: "acme/widget",
    pullRequestNumber: 7,
    pullRequestUrl: "https://github.com/acme/widget/pull/7",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    updatedAt: "2026-08-21T00:00:00.000Z",
    mergeabilityObservedAt: "2026-08-22T00:00:00.000Z",
    cancellable: false,
  };
  const assertConflict = (card: FakeElement) => {
    const nodes = descendants(card);
    const chips = nodes.filter((node) => node.className.split(/\s+/).includes("chip"));
    expect(chips.map((node) => node.textContent)).toEqual(["CONFLICTING", base.headSha.slice(0, 8)]);
    expect(chips[0]?.tagName).toBe("SPAN");
    expect(chips[0]?.className).toBe("chip queued-ci-failed");
    expect(chips[0]?.title).toBe("");
    expect(chips[0]?.attributes.has("tabindex")).toBeFalse();
    expect(chips[0]?.attributes.has("aria-hidden")).toBeFalse();
    expect(chips[0]?.onclick).toBeUndefined();
    expect(allText(card)).not.toContain(base.copy);
    expect(allText(card)).not.toContain("CI:");
    expect(nodes.some((node) => node.attributes.get("aria-label") === "Pull request merge conflicts")).toBeFalse();
    expect(
      nodes.filter((node) => node.className.startsWith("verdict-") || node.className.includes(" verdict-")),
    ).toHaveLength(0);
    for (const verdict of ["APPROVED", "CHANGES REQUESTED", "Review completed.", "No formal verdict was published."])
      expect(allText(card)).not.toContain(verdict);
  };
  expect(html).toContain(".chip.queued-ci-failed{background:#4a1f2a;border-color:#9f3149;color:#ffd6df}");
  const ciCases: Array<[Partial<DashboardConflictingCard>, string]> = [
    [{}, "CI not yet observed."],
    [{ ciStatus: "PENDING", ciRunning: true }, "CI: Pending. Checks are still running."],
    [{ ciStatus: "PASSED", ciRunning: false }, "CI: Passed."],
    [{ ciStatus: "FAILED", ciRunning: false }, "CI: Failed."],
    [{ ciStatus: "CANCELLED", ciRunning: false }, "CI: Cancelled."],
    [{ ciStatus: "FAILED", ciRunning: true }, "CI: Failed. Checks are still running."],
    [
      { ciObservation: { status: "PASSED", running: false, requirePassedCi: true, policyCurrent: true } },
      "CI: Passed.",
    ],
    [
      { ciObservation: { status: "FAILED", running: false, requirePassedCi: false, policyCurrent: true } },
      "CI: Failed.",
    ],
    [
      {
        ciStatus: "PASSED",
        ciRunning: false,
        ciObservation: { status: "CANCELLED", running: true, requirePassedCi: true, policyCurrent: true },
      },
      "CI: Cancelled. Checks are still running.",
    ],
    [
      { ciObservation: { status: "PASSED", running: false, requirePassedCi: true, policyCurrent: false } },
      "CI: Passed. Observation is not current for this policy.",
    ],
    [{ ciBypass: true }, "CI not yet observed. CI admission bypassed."],
  ];
  for (const [evidence, text] of ciCases) {
    const card = controls.renderTypedCard({ ...base, ...evidence });
    assertConflict(card);
    const detail = descendants(card).find((node) => node.attributes.get("aria-label") === "CI status");
    expect(detail).toBeUndefined();
    expect(allText(card)).not.toContain(text);
    expect(allText(card)).not.toContain("Checks are still running.");
    expect(allText(card)).not.toContain("Observation is not current for this policy.");
    expect(allText(card)).not.toContain("CI admission bypassed.");
  }

  const queued: DashboardConflictingCard = {
    ...base,
    jobId: "conflicting-job",
    cancellable: true,
    priority: 50,
    retryable: true,
    cancellation: { kind: "queued", queuedAt: "2026-08-21T00:00:00.000Z", afterAttempt: 2 },
    gate: {
      kind: "RETRYING",
      tag: "RETRYING",
      copy: "Runs again after its retry time.",
      retryNotBefore: "2999-01-01T00:00:00.000Z",
    },
    error: "private raw error payload",
  };
  const card = controls.renderTypedCard(queued);
  assertConflict(card);
  expect(allText(card)).toContain("Retry after 2999-01-01T00:00:00.000Z");
  expect(allText(card)).not.toContain("private raw error payload");
  const actions = descendants(card).filter((node) => node.tagName === "BUTTON");
  expect(actions.map((node) => node.title)).toEqual(["Stop review", "Retry review"]);
  expect(actions[0]?.attributes.get("aria-label")).toBe("Stop review #7");
  await actions[0]?.onclick?.();
  expect(stopped).toEqual([queued]);
  expect(controls.cancellationRequest(stopped[0]!)).toEqual({
    path: "/dashboard/api/cancel-queued",
    body: { jobId: "conflicting-job", queuedAt: "2026-08-21T00:00:00.000Z", afterAttempt: 2 },
  });
  await actions[1]?.onclick?.();
  expect(requests.at(-1)).toEqual({ path: "/dashboard/api/retry", body: JSON.stringify({ jobId: "conflicting-job" }) });
  const priority = descendants(card).find((node) => node.tagName === "SELECT");
  expect(priority?.attributes.get("aria-label")).toBe("Priority for acme/widget #7");
  expect(priority?.childNodes.filter((node) => node.selected).map((node) => node.value)).toEqual(["50"]);
  if (!priority?.onchange) throw new Error("Conflicting queued job priority control is missing");
  priority.value = "100";
  await priority.onchange();
  expect(requests.at(-1)).toEqual({
    path: "/dashboard/api/priority",
    body: JSON.stringify({ jobId: "conflicting-job", priority: 100 }),
  });
  expect(refreshes).toEqual([true, true]);

  const unresolved = controls.renderTypedCard({ ...queued, retryable: false, unresolvedPost: true });
  await descendants(unresolved)
    .find((node) => node.title === "Retry review")
    ?.onclick?.();
  expect(confirmations).toHaveLength(1);
  expect(requests.at(-1)).toEqual({
    path: "/dashboard/api/retry",
    body: JSON.stringify({ jobId: "conflicting-job", unresolvedPost: true, headSha: base.headSha }),
  });
  const explicitRetry = controls.renderTypedCard({ ...queued, retryNotBefore: "2999-01-02T00:00:00.000Z" });
  expect(allText(explicitRetry)).toContain("Retry after 2999-01-02T00:00:00.000Z");
  expect(allText(explicitRetry)).not.toContain("Retry after 2999-01-01T00:00:00.000Z");

  for (const item of [
    { ...base, priority: 50, cancellable: true, retryable: true, unresolvedPost: true },
    { ...queued, cancellable: false, retryable: false, unresolvedPost: false },
  ]) {
    const requestCard = controls.renderTypedCard(item);
    assertConflict(requestCard);
    expect(
      descendants(requestCard).filter((node) => node.tagName === "BUTTON" || node.tagName === "SELECT"),
    ).toHaveLength(0);
    expect(descendants(requestCard).filter((node) => node.title === "Open pull request")).toHaveLength(1);
  }

  // Observation refreshes are not meaningful card updates: sort by the supplied updatedAt only.
  const recent: DashboardConflictingCard = {
    ...base,
    pullRequestNumber: 8,
    updatedAt: "2026-08-21T01:00:00.000Z",
    mergeabilityObservedAt: "2026-08-21T01:00:00.000Z",
  };
  const unknown: DashboardConflictingCard = { ...base, pullRequestNumber: 9, updatedAt: "invalid" };
  controls.renderCardBoard([base, unknown, recent]);
  const queuedLane = board.childNodes.find((node) => node.childNodes[0]?.childNodes[0]?.textContent === "Queued");
  if (!queuedLane) throw new Error("Queued lane is missing");
  const prOrder = () =>
    descendants(queuedLane)
      .filter((node) => node.className === "pr")
      .map((node) => node.textContent);
  expect(prOrder()).toEqual(["#8", "#7", "#9"]);
  state.cardSortDirection = "asc";
  controls.renderCardBoard([base, unknown, recent]);
  const oldestLane = board.childNodes.find((node) => node.childNodes[0]?.childNodes[0]?.textContent === "Queued");
  expect(
    oldestLane &&
      descendants(oldestLane)
        .filter((node) => node.className === "pr")
        .map((node) => node.textContent),
  ).toEqual(["#7", "#8", "#9"]);
});

test("dashboard PR cards render four static queued status badges", async () => {
  const html = await (
    await handler()(new Request("http://localhost/dashboard", { headers: { authorization: auth } }))
  ).text();
  const rendererStart = html.indexOf("function renderTypedCard");
  const rendererEnd = html.indexOf("function drawCards", rendererStart);
  if (rendererStart < 0 || rendererEnd < 0) throw new Error("typed card renderer is missing");

  class FakeElement {
    constructor(readonly tagName: string) {}
    className = "";
    textContent = "";
    title = "";
    onclick?: () => unknown;
    readonly childNodes: FakeElement[] = [];
    readonly attributes = new Map<string, string>();
    readonly classList = {
      add: (...names: string[]) => {
        const classes = new Set(this.className.split(/\s+/).filter(Boolean));
        names.forEach((name) => {
          classes.add(name);
        });
        this.className = [...classes].join(" ");
      },
    };
    append(...nodes: FakeElement[]): void {
      this.childNodes.push(...nodes);
    }
    setAttribute(name: string, value: string): void {
      this.attributes.set(name, value);
    }
  }
  const render = new Function(
    "document",
    "call",
    "jsonOptions",
    "refresh",
    "say",
    "message",
    "openStop",
    "openDismiss",
    `${html.slice(rendererStart, rendererEnd)};return renderTypedCard;`,
  )(
    {
      createElement: (tagName: string) => new FakeElement(tagName.toUpperCase()),
      createElementNS: (_namespace: string, tagName: string) => new FakeElement(tagName.toUpperCase()),
    },
    async () => {},
    (body: unknown) => ({ method: "POST", body: JSON.stringify(body) }),
    async () => {},
    () => {},
    {},
    () => {},
    () => {},
  ) as (item: Record<string, unknown>) => FakeElement;
  const base = {
    repositoryId: "repo",
    pullRequestNumber: 7,
    pullRequestUrl: "https://github.com/acme/widget/pull/7",
    headSha: "a".repeat(40),
    cancellable: false,
  };
  const cards = [
    {
      name: "unobserved requested review",
      item: {
        kind: "REQUESTED_AWAITING_CI",
        lane: "Queued",
        tag: "REVIEW REQUESTED",
        copy: "Review requested · awaiting CI observation.",
        ciRunning: false,
      },
      label: "Review requested",
      className: "queued-review-requested",
    },
    {
      name: "pending current-head CI",
      item: {
        kind: "REQUESTED_AWAITING_CI",
        lane: "Queued",
        tag: "REVIEW REQUESTED",
        copy: "Review requested · awaiting CI observation.",
        ciRunning: true,
      },
      label: "CI in progress",
      className: "queued-ci-running",
    },
    {
      name: "workflows awaiting maintainer approval",
      item: {
        kind: "REQUESTED_AWAITING_CI",
        lane: "Queued",
        tag: "CI APPROVAL WAITING",
        copy: "Review requested · awaiting CI observation.",
        ciRunning: false,
        ciStatus: "PENDING",
      },
      label: "CI APPROVAL WAITING",
      className: "queued-review-requested",
    },
    {
      name: "approval waiting outranks a pending check",
      item: {
        kind: "REQUESTED_AWAITING_CI",
        lane: "Queued",
        tag: "CI APPROVAL WAITING",
        copy: "Review requested · awaiting CI observation.",
        ciRunning: true,
        ciStatus: "PENDING",
      },
      label: "CI APPROVAL WAITING",
      className: "queued-review-requested",
    },
    {
      name: "running CI gate with workflows awaiting approval",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "CI RUNNING",
        copy: "Waiting for CI checks to finish.",
        gate: { kind: "CI_RUNNING", tag: "CI RUNNING", copy: "Waiting for CI checks to finish." },
        ciObservation: {
          status: "PENDING",
          running: true,
          requirePassedCi: true,
          policyCurrent: true,
          ciApprovalWaiting: true,
        },
      },
      label: "CI APPROVAL WAITING",
      className: "queued-review-requested",
    },
    {
      name: "running CI gate without held workflows",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "CI RUNNING",
        copy: "Waiting for CI checks to finish.",
        gate: { kind: "CI_RUNNING", tag: "CI RUNNING", copy: "Waiting for CI checks to finish." },
        ciObservation: { status: "PENDING", running: true, requirePassedCi: true, policyCurrent: true },
      },
      label: "CI in progress",
      className: "queued-ci-running",
    },
    {
      name: "admission card missing CI evidence",
      item: {
        kind: "REQUESTED_AWAITING_ADMISSION",
        lane: "Queued",
        tag: "CI OBSERVED",
        copy: "CI observed · awaiting admission.",
        ciRunning: false,
      },
      label: "Review requested",
      className: "queued-review-requested",
    },
    {
      name: "failed but running current-head CI",
      item: {
        kind: "REQUESTED_AWAITING_ADMISSION",
        lane: "Queued",
        tag: "CI OBSERVED",
        copy: "CI observed · awaiting admission.",
        ciStatus: "FAILED",
        ciRunning: true,
      },
      label: "CI in progress",
      className: "queued-ci-running",
    },
    {
      name: "failed CI when CI is optional",
      item: {
        kind: "REQUESTED_AWAITING_ADMISSION",
        lane: "Queued",
        tag: "CI OBSERVED",
        copy: "CI observed · awaiting admission.",
        ciStatus: "FAILED",
        ciRunning: false,
      },
      label: "Ready",
      className: "queued-ready",
    },
    {
      name: "failed CI required by policy",
      item: {
        kind: "CI_BLOCKED",
        lane: "Queued",
        tag: "CI BLOCKED",
        copy: "CI checks are not authorized for review.",
        ciStatus: "FAILED",
      },
      label: "CI failed",
      className: "queued-ci-failed",
    },
    {
      name: "explicit manual admission bypass",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "QUEUED",
        copy: "Queued for review.",
        gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
        ciBypass: true,
      },
      label: "Ready",
      className: "queued-ready",
    },
    {
      name: "manual queue awaiting current-policy re-admission",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "QUEUED",
        copy: "Queued for review.",
        gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
      },
      label: "Review requested",
      className: "queued-review-requested",
    },
    {
      name: "historical CI-running gate without a current observation",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "CI RUNNING",
        copy: "Waiting for CI checks to finish.",
        gate: { kind: "CI_RUNNING", tag: "CI RUNNING", copy: "Waiting for CI checks to finish." },
      },
      label: "Review requested",
      className: "queued-review-requested",
    },
    {
      name: "fresh pending CI overrides a historical gate",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "CI RUNNING",
        copy: "Waiting for CI checks to finish.",
        gate: { kind: "CI_RUNNING", tag: "CI RUNNING", copy: "Waiting for CI checks to finish." },
        ciObservation: { status: "PENDING", running: false, requirePassedCi: true, policyCurrent: true },
      },
      label: "CI in progress",
      className: "queued-ci-running",
    },
    {
      name: "fresh passed CI satisfies the gate",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "QUEUED",
        copy: "Queued for review.",
        gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
        ciObservation: { status: "PASSED", running: false, requirePassedCi: true, policyCurrent: true },
      },
      label: "Ready",
      className: "queued-ready",
    },
    {
      name: "fresh required CI failure overrides a NONE gate",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "QUEUED",
        copy: "Queued for review.",
        gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
        ciObservation: { status: "FAILED", running: false, requirePassedCi: true, policyCurrent: true },
      },
      label: "CI failed",
      className: "queued-ci-failed",
    },
    {
      name: "fresh required CI cancellation overrides a NONE gate",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "QUEUED",
        copy: "Queued for review.",
        gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
        ciObservation: { status: "CANCELLED", running: false, requirePassedCi: true, policyCurrent: true },
      },
      label: "CI failed",
      className: "queued-ci-failed",
    },
    {
      name: "optional failed CI remains Ready",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "QUEUED",
        copy: "Queued for review.",
        gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
        ciObservation: { status: "FAILED", running: false, requirePassedCi: false, policyCurrent: true },
      },
      label: "Ready",
      className: "queued-ready",
    },
    {
      name: "optional cancelled CI remains Ready",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "QUEUED",
        copy: "Queued for review.",
        gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
        ciObservation: { status: "CANCELLED", running: false, requirePassedCi: false, policyCurrent: true },
      },
      label: "Ready",
      className: "queued-ready",
    },
    {
      name: "passed CI from a stale policy is not Ready",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "QUEUED",
        copy: "Queued for review.",
        gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
        ciObservation: { status: "PASSED", running: false, requirePassedCi: true, policyCurrent: false },
      },
      label: "Review requested",
      className: "queued-review-requested",
    },
    {
      name: "optional CI still requires current observation policy",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "QUEUED",
        copy: "Queued for review.",
        gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
        ciObservation: { status: "FAILED", running: false, requirePassedCi: false, policyCurrent: false },
      },
      label: "Review requested",
      className: "queued-review-requested",
    },
    {
      name: "unbound pending status does not prove current-policy CI progress",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "QUEUED",
        copy: "Queued for review.",
        gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
        ciObservation: { status: "PENDING", running: false, requirePassedCi: true, policyCurrent: false },
      },
      label: "Review requested",
      className: "queued-review-requested",
    },
    {
      name: "actual running checks stay yellow even with stale policy context",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "QUEUED",
        copy: "Queued for review.",
        gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
        ciObservation: { status: "FAILED", running: true, requirePassedCi: true, policyCurrent: false },
      },
      label: "CI in progress",
      className: "queued-ci-running",
    },
    {
      name: "deferred review gate without rate-limit diagnosis",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "RATE LIMITED",
        copy: "Retry deferred by the controller.",
        gate: {
          kind: "RATE_LIMITED",
          tag: "RATE LIMITED",
          copy: "Retry deferred by the controller.",
          retryNotBefore: "2999-01-01T00:00:00.000Z",
        },
      },
      label: "Review requested",
      className: "queued-review-requested",
      retryAfter: "2999-01-01T00:00:00.000Z",
    },
    {
      name: "deferred re-run gate after a deadline overrun or failed analysis",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "RETRYING",
        copy: "Runs again after its retry time.",
        gate: {
          kind: "RETRYING",
          tag: "RETRYING",
          copy: "Runs again after its retry time.",
          retryNotBefore: "2999-01-01T00:00:00.000Z",
        },
      },
      label: "Review requested",
      className: "queued-review-requested",
      retryAfter: "2999-01-01T00:00:00.000Z",
    },
    {
      name: "declared publication retry gate",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "PUBLICATION RETRY",
        copy: "Publication retry is deferred.",
        gate: {
          kind: "PUBLICATION_RETRY",
          tag: "PUBLICATION RETRY",
          copy: "Publication retry is deferred.",
        },
      },
      label: "Review requested",
      className: "queued-review-requested",
    },
  ];
  const allText = (element: FakeElement): string =>
    [element.textContent, ...element.childNodes.map(allText)].filter(Boolean).join(" ");
  const descendants = (element: FakeElement): FakeElement[] => [element, ...element.childNodes.flatMap(descendants)];
  const badgeFor = (card: FakeElement): FakeElement | undefined =>
    card.childNodes.find((node) => node.className === "card-meta")?.childNodes[0];
  for (const cardCase of cards) {
    const card = render({ ...base, ...cardCase.item });
    const badge = badgeFor(card);
    expect(badge?.tagName).toBe("SPAN");
    expect(badge?.textContent).toBe(cardCase.label);
    expect(badge?.className).toBe(`chip ${cardCase.className}`);
    const meta = card.childNodes.find((node) => node.className === "card-meta");
    for (const node of [card, meta, badge]) {
      expect(node?.title).toBe("");
      expect(node?.attributes.has("title")).toBeFalse();
    }
    expect(badge?.attributes.has("tabindex")).toBeFalse();
    expect(badge?.onclick).toBeUndefined();
    expect(descendants(card).some((node) => node.tagName === "DETAILS" || node.tagName === "SUMMARY")).toBeFalse();
    expect(descendants(card).some((node) => node.className === "status-disclosure-detail")).toBeFalse();
    expect(card.childNodes.filter((node) => node.className === "inline-message")).toHaveLength(0);
    expect(allText(card)).not.toContain(String(cardCase.item.copy));
    if ("retryAfter" in cardCase) {
      expect(allText(card)).toContain(`Retry after ${cardCase.retryAfter}`);
    }
  }

  const semanticColors: Array<[string, string, string, string]> = [
    ["queued-review-requested", "#3b3d45", "#777985", "#f0f1f4"],
    ["queued-ci-running", "#4a3916", "#a77b20", "#fff0b8"],
    ["queued-ci-failed", "#4a1f2a", "#9f3149", "#ffd6df"],
    ["queued-ready", "#153b2b", "#2f8d62", "#c9f7df"],
  ];
  for (const [className, background, border, color] of semanticColors) {
    expect(html).toContain(`.chip.${className}{background:${background};border-color:${border};color:${color}}`);
  }
  expect(html).not.toContain("status-disclosure");

  const cancelledBlocked = render({
    ...base,
    kind: "CI_BLOCKED",
    lane: "Queued",
    tag: "CI BLOCKED",
    copy: "CI checks are not authorized for review.",
    ciStatus: "CANCELLED",
  });
  const cancelledBlockedChip = badgeFor(cancelledBlocked);
  expect(cancelledBlockedChip?.textContent).toBe("CI failed");
  expect(cancelledBlockedChip?.title).toBe("");

  for (const [tag, reason] of [
    ["STOPPED", "Stopped by operator."],
    ["FAILED", "FAILED"],
    ["CANCELLED", "CANCELLED"],
  ]) {
    const lifecycle = render({
      ...base,
      kind: "INACTIVE",
      lane: "Inactive",
      tag,
      reason,
      error: "private raw error payload",
      claimToken: "private claim token",
    });
    expect(badgeFor(lifecycle)?.tagName).toBe("SPAN");
    expect(descendants(lifecycle).filter((node) => node.className.startsWith("inline-message"))).toHaveLength(0);
    expect(allText(lifecycle)).not.toContain("private raw error payload");
    expect(allText(lifecycle)).not.toContain("private claim token");
  }

  const noticeUrl = `${base.pullRequestUrl}#pullrequestreview-90210`;
  for (const [state, text] of [
    ["PENDING", "Notice pending."],
    ["RESERVED", "Notice pending."],
    ["DEFERRED", "Notice delivery deferred."],
    ["POST_FENCED", "Notice delivery is unconfirmed."],
    ["AMBIGUOUS", "Notice delivery is unconfirmed."],
    ["RECONCILING", "Notice delivery is unconfirmed."],
    ["CONFIRMED", "Notice reported."],
    ["ABSENT", "Notice not observed."],
    ["STOPPED", "Notice delivery stopped."],
  ] as const) {
    const blocked = render({
      ...base,
      kind: "INACTIVE",
      lane: "Inactive",
      tag: "BLOCKED",
      reason: "Review blocked by checkout policy; no analysis or verdict was produced.",
      checkoutPolicyNotice: {
        state,
        reviewUrl: noticeUrl,
        error: "private notice error",
        body: "<script>unsafe</script>",
      },
    });
    const nodes = descendants(blocked);
    expect(badgeFor(blocked)?.textContent).toBe("BLOCKED");
    expect(
      nodes.filter((node) => node.className.split(/\s+/).includes("chip")).map((node) => node.textContent),
    ).toEqual(["BLOCKED", base.headSha.slice(0, 8)]);
    expect(allText(blocked)).toContain(text);
    expect(allText(blocked)).not.toContain("private notice error");
    expect(allText(blocked)).not.toContain("<script>");
    const detail = nodes.find((node) => node.attributes.get("aria-label") === "Checkout policy notice delivery");
    expect(detail?.attributes.get("role")).toBe("note");
    const links = nodes.filter((node) => node.textContent === "View notice");
    expect(links).toHaveLength(state === "CONFIRMED" ? 1 : 0);
    if (state === "CONFIRMED") {
      expect(links[0]?.attributes.get("href")).toBe(noticeUrl);
      expect(links[0]?.attributes.get("aria-label")).toBe("View checkout policy notice for pull request #7");
    }
  }
  for (const reviewUrl of [
    "javascript:alert(1)",
    "https://unrelated.example/pull/7#pullrequestreview-90210",
    `${base.pullRequestUrl}#pullrequestreview-90210/extra`,
  ]) {
    const blocked = render({
      ...base,
      kind: "INACTIVE",
      lane: "Inactive",
      tag: "BLOCKED",
      checkoutPolicyNotice: { state: "CONFIRMED", reviewUrl },
    });
    expect(descendants(blocked).filter((node) => node.textContent === "View notice")).toHaveLength(0);
  }
  const ordinaryCancellation = render({
    ...base,
    kind: "INACTIVE",
    lane: "Inactive",
    tag: "CANCELLED",
    checkoutPolicyNotice: { state: "CONFIRMED", reviewUrl: noticeUrl },
  });
  expect(allText(ordinaryCancellation)).not.toContain("Notice reported.");

  const failedStoppedPhrase = render({
    ...base,
    kind: "INACTIVE",
    lane: "Inactive",
    tag: "FAILED",
    reason: "Stopped by operator.",
  });
  const failedStoppedDetail = descendants(failedStoppedPhrase).find(
    (node) => node.textContent === "Stopped by operator.",
  );
  expect(failedStoppedDetail?.className).toBe("inline-message error");

  const cancelledDiagnostic = render({
    ...base,
    kind: "INACTIVE",
    lane: "Inactive",
    tag: "CANCELLED",
    reason: "CI checks were cancelled by the provider.",
  });
  const cancelledReason = descendants(cancelledDiagnostic).find(
    (node) => node.textContent === "CI checks were cancelled by the provider.",
  );
  expect(cancelledReason?.className).toBe("inline-message");

  const stoppedDiagnostic = render({
    ...base,
    kind: "INACTIVE",
    lane: "Inactive",
    tag: "STOPPED",
    reason: "Stopped while waiting for review confirmation.",
  });
  const stoppedReason = descendants(stoppedDiagnostic).find(
    (node) => node.textContent === "Stopped while waiting for review confirmation.",
  );
  expect(stoppedReason?.className).toBe("inline-message");

  const ownerConfirmation = render({
    ...base,
    kind: "OWNER_CONFIRMATION",
    lane: "Inactive",
    tag: "OWNER CONFIRMATION REQUIRED",
    copy: "Owner confirmation required; no formal verdict was published.",
    reasonCode: "owner_confirmation_required",
    treeId: "tree-1",
    findingCount: 1,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  expect(allText(ownerConfirmation)).toContain("No formal verdict was published.");
  expect(allText(ownerConfirmation)).not.toContain("Owner confirmation required;");

  const publishing = render({
    ...base,
    kind: "PUBLICATION_RETRYING",
    lane: "In progress",
    tag: "PUBLICATION RETRY",
    copy: "Publication retry is deferred.",
    retryNotBefore: "2999-01-02T00:00:00.000Z",
  });
  const publishingBadge = badgeFor(publishing);
  expect(publishingBadge?.textContent).toBe("PUBLICATION RETRY");
  expect(publishingBadge?.tagName).toBe("SPAN");
  expect(allText(publishing)).toContain("Retry after 2999-01-02T00:00:00.000Z");
  expect(allText(publishing)).not.toContain("Publication retry is deferred.");

  const verifying = render({
    ...base,
    kind: "PUBLICATION_RECONCILING",
    lane: "In progress",
    tag: "PUBLICATION RECONCILIATION",
    copy: "Publication requires reconciliation.",
  });
  const verifyingBadge = badgeFor(verifying);
  expect(verifyingBadge?.textContent).toBe("PUBLICATION RECONCILIATION");
  expect(verifyingBadge?.tagName).toBe("SPAN");
  expect(allText(verifying)).not.toContain("Publication requires reconciliation.");

  const queuedActions = render({
    ...base,
    kind: "QUEUED",
    lane: "Queued",
    tag: "QUEUED",
    copy: "Queued for review.",
    gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
    cancellable: true,
    jobId: "queued-job",
    priority: 50,
  });
  const queuedControls = queuedActions.childNodes[0]?.childNodes.find((node) => node.className === "card-top-actions");
  expect(queuedControls?.childNodes.map((node) => node.title)).toEqual(["Stop review", "Open pull request"]);
  expect(queuedActions.childNodes.some((node) => node.className === "card-actions")).toBeTrue();

  const running = render({
    ...base,
    kind: "RUNNING",
    lane: "In progress",
    tag: "IN PROGRESS",
    copy: "Review is running.",
    claimEpoch: "epoch-1",
    cancellable: true,
    jobId: "running-job",
  });
  const runningChip = running.childNodes.find((node) => node.className === "card-meta")?.childNodes[0];
  expect(runningChip?.tagName).toBe("SPAN");
  expect(runningChip?.className.split(/\s+/)).toContain("verdict-ci");
  expect(
    running.childNodes[0]?.childNodes
      .find((node) => node.className === "card-top-actions")
      ?.childNodes.map((node) => node.title),
  ).toEqual(["Stop review", "Open pull request"]);

  const approved = render({
    ...base,
    kind: "COMPLETED",
    lane: "Completed",
    tag: "APPROVED",
    copy: "Review completed.",
    reviewState: "APPROVED",
    submittedAt: "2026-01-01T00:00:00.000Z",
  });
  const approvedChip = approved.childNodes.find((node) => node.className === "card-meta")?.childNodes[0];
  expect(approvedChip?.tagName).toBe("SPAN");
  expect(approvedChip?.className.split(/\s+/)).toContain("verdict-approved");
  expect(
    approved.childNodes[0]?.childNodes
      .find((node) => node.className === "card-top-actions")
      ?.childNodes.map((node) => node.title),
  ).toEqual(["Hide completed card", "Open pull request"]);

  const changesRequested = render({
    ...base,
    kind: "COMPLETED",
    lane: "Completed",
    tag: "CHANGES REQUESTED",
    copy: "Review completed.",
    reviewState: "CHANGES_REQUESTED",
    submittedAt: "2026-01-01T00:00:00.000Z",
  });
  expect(
    changesRequested.childNodes.find((node) => node.className === "card-meta")?.childNodes[0]?.className.split(/\s+/),
  ).toContain("verdict-changes");
  expect(html).toContain(".chip.verdict-changes{background:#4a1f2a;border-color:#9f3149;color:#ffd6df}");
  expect(html).toContain(".chip.verdict-approved{background:#153b2b;border-color:#2f8d62;color:#c9f7df}");
  expect(html).toContain(".danger{background:transparent;border-color:#b83b4b;color:#fb7185}");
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
  const calls: Array<{ repositoryId: string; pullRequestNumber: number; headSha: string }> = [];
  let outcome: "dismissed" | "not_found" | "conflict" = "dismissed";
  const dashboard = handler({
    dismissMerged: (repositoryId, pullRequestNumber, headSha) => {
      calls.push({ repositoryId, pullRequestNumber, headSha });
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
  expect(
    (await dashboard(request({ repositoryId: "repo", pullRequestNumber: 7, headSha }, "https://attacker.example")))
      .status,
  ).toBe(403);
  expect((await dashboard(request({ repositoryId: "repo", pullRequestNumber: 7, headSha, extra: true }))).status).toBe(
    400,
  );
  expect((await dashboard(request({ repositoryId: "repo", pullRequestNumber: 0, headSha }))).status).toBe(400);
  expect((await dashboard(request({ repositoryId: "repo", pullRequestNumber: 7, headSha: "bad" }))).status).toBe(400);
  expect(await (await dashboard(request({ repositoryId: "repo", pullRequestNumber: 7, headSha }))).json()).toEqual({
    status: "dismissed",
    repositoryId: "repo",
    pullRequestNumber: 7,
    headSha,
  });
  outcome = "not_found";
  expect((await dashboard(request({ repositoryId: "repo", pullRequestNumber: 7, headSha }))).status).toBe(404);
  outcome = "conflict";
  expect((await dashboard(request({ repositoryId: "repo", pullRequestNumber: 7, headSha }))).status).toBe(409);
  expect(calls).toHaveLength(3);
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
  const calls: Array<{ repositoryId: string; pullRequestNumber: number; headSha: string }> = [];
  let outcome: "dismissed" | "not_found" | "conflict" = "dismissed";
  const dashboard = handler({
    dismissCompleted: (repositoryId, pullRequestNumber, headSha) => {
      calls.push({ repositoryId, pullRequestNumber, headSha });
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
  expect(
    (await dashboard(request({ repositoryId: "repo", pullRequestNumber: 7, headSha }, "https://attacker.example")))
      .status,
  ).toBe(403);
  expect((await dashboard(request({ repositoryId: "repo", pullRequestNumber: 7, headSha, extra: true }))).status).toBe(
    400,
  );
  expect(await (await dashboard(request({ repositoryId: "repo", pullRequestNumber: 7, headSha }))).json()).toEqual({
    status: "dismissed",
    repositoryId: "repo",
    pullRequestNumber: 7,
    headSha,
  });
  outcome = "not_found";
  expect((await dashboard(request({ repositoryId: "repo", pullRequestNumber: 7, headSha }))).status).toBe(404);
  outcome = "conflict";
  expect((await dashboard(request({ repositoryId: "repo", pullRequestNumber: 7, headSha }))).status).toBe(409);
  expect(calls).toHaveLength(3);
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
    expect(repositories.dismissCompletedCard(repository.id, 7, headSha)).toBe("dismissed");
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
    expect(repositories.dismissCompletedCard(repository.id, 8, headSha)).toBe("dismissed");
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
    expect(page).not.toContain("startsWith");
    expect(page).not.toContain("jobsFrom(status)");
    expect(page).toContain("verdict-changes");
    expect(page).toContain("verdict-approved");
    expect(page).toContain("verdict-ci");
    expect(page).toContain("verdict-merged");
    expect(page).toContain("item.gate.tag");
  } finally {
    database.close();
  }
});

test("dashboard exposes strict administration controls and renders the PR card UI", async () => {
  const calls: string[] = [];
  const added: unknown[] = [];
  const dashboard = handler({
    status: () => ({
      cards: [
        {
          kind: "INACTIVE",
          lane: "Inactive",
          tag: "STOPPED",
          reason: "Stopped by operator.",
          repositoryId: "repo",
          pullRequestNumber: 7,
          pullRequestUrl: "https://github.com/acme/widget/pull/7",
          headSha: "a".repeat(40),
          jobId: "stopped",
          stopToken: "stopped-token",
          cancellable: false,
        },
      ],
      jobs: [
        {
          id: "stopped",
          repositoryId: "repo",
          pullRequestNumber: 7,
          pullRequestUrl: "https://github.com/acme/widget/pull/7",
          headSha: "a".repeat(40),
          state: "CANCELLED",
          priority: 0,
          requestedAt: "2026-01-01T00:00:00.000Z",
          finishedAt: "2026-01-01T00:01:00.000Z",
          error: "cancelled_by_dashboard",
          cancellable: false,
        },
      ],
      waitingForCi: [],
      completedReviews: [],
      queueDepth: 0,
    }),
    submitReview: async () => ({
      status: "accepted",
      message: "Review queued.",
      repositoryId: "repo",
      repositoryHost: "github.com",
      pullRequestNumber: 7,
    }),
    repositories: {
      list: () => [
        {
          id: "repo",
          provider: "github",
          externalId: "acme/widget",
          owner: "acme",
          name: "widget",
          defaultBranch: "main",
          enabled: true,
          githubHost: "github.com",
        },
      ],
      status: () => [{ id: "repo", queuedReviews: 0, pendingCi: 0 }],
      add: (repository) => {
        added.push(repository);
        calls.push(`add:${repository.id}`);
        return undefined;
      },
      remove: (id) => {
        calls.push(`remove:${id}`);
        return true;
      },
    },
    sessions: {
      list: () => [],
    },
  });
  const request = (path: string, method = "GET", body?: unknown) =>
    body === undefined
      ? new Request(`http://localhost${path}`, { method, headers: { authorization: auth } })
      : new Request(`http://localhost${path}`, {
          method,
          headers: { authorization: auth, "content-type": "application/json" },
          body: JSON.stringify(body),
        });
  const page = await (await dashboard(request("/dashboard"))).text();
  expect(page).toContain("Stop this review?");
  expect(page).not.toContain('id="refresh"');
  expect(page).not.toContain('id="open-review"');
  expect(page).not.toContain("$('refresh').onclick");
  expect(page).not.toContain("$('open-review').onclick");
  expect(page).toContain("Inactive");
  expect(page).toContain("document.createElement('select')");
  expect(page).toContain("const priorityLabels=new Map([['100','P0'],['50','P1'],['0','P2'],['-50','P3']])");
  expect(page).toContain("relabelPriorityOptions($('board'))");
  expect(page).toContain("option.textContent!==label");
  expect(page).toContain('<dialog id="stop-dialog" aria-modal="true" aria-labelledby="stop-title">');
  expect(page).toContain("typeof dialog.showModal==='function'");
  expect(page).toContain("event.preventDefault();closeStop()");
  expect(page).toContain("setInterval(refresh,5000)");
  expect(page).toContain("history.replaceState(null,'','#'+name)");
  expect(page).toContain("selectTab(location.hash.slice(1)||'overview',false)");
  expect(page).toContain('id="metric-completed"');
  expect(page).toContain('id="metric-inactive"');
  expect(page).not.toContain('id="metric-ci"');
  expect(page).not.toContain('id="metric-concurrency"');
  expect(page.indexOf('id="metric-active"')).toBeLessThan(page.indexOf('id="metric-queued"'));
  expect(page.indexOf('id="metric-queued"')).toBeLessThan(page.indexOf('id="metric-completed"'));
  expect(page.indexOf('id="metric-completed"')).toBeLessThan(page.indexOf('id="metric-inactive"'));
  expect(page).toContain("const queued=cards.filter(item=>item.lane==='Queued').length");
  expect(page).toContain("const inactive=cards.filter(item=>item.lane==='Inactive').length");
  expect(page).not.toContain("const ci=cards.filter(");
  expect(page).toContain("state.refreshPending");
  expect(page).toContain("state.focusReturn");
  expect(page).toContain("item.pullRequestUrl");
  expect(page).toContain("link.target='_blank'");
  expect(page).toContain("link.rel='noopener noreferrer'");
  expect(page).toContain("Open GitHub pull request #");
  expect(page).toContain("icon-button pr-link-button");
  expect(page).toContain("linkSvg.append(linkPath)");
  expect(page).not.toContain("link.textContent='Open'");
  expect(page).toContain(".status-dot{display:none}");
  expect(page).not.toContain(".brand-mark");
  expect(page).toContain("card-top-actions");
  expect(page).not.toContain("/dashboard/api/repositories/require-passed-ci");
  expect(page).toContain("/dashboard/api/repositories/settings");
  expect(page).toContain("auto.dataset.autoSelfReview='true'");
  expect(page).toContain("auto.checked=repo.autoSelfReview===true");
  expect(page).toContain("auto.setAttribute('aria-label','Auto self-review for '+label)");
  expect(page).toContain("<th>Auto self-review</th><th>PR notices</th><th>CI source</th>");
  expect(page).not.toContain("Self-review COMMENT");
  expect(page).not.toContain("Comment on self review");
  expect(page).not.toContain("commentOnSelfReview");
  expect(page).toContain(
    '<label class="check"><input name="autoSelfReview" type="checkbox" checked> Auto self-review</label>',
  );
  expect(page).toContain("ci.dataset.ciSource='true'");
  expect(page).toContain("checks.dataset.requiredCiChecks='true'");
  expect(page).not.toContain("config.toml is not used for these settings");
  expect(page).not.toContain(
    "Enabled means reviews require completed passing CI; disabled means completed CI failures may proceed.",
  );
  expect(page).not.toContain("repo.webhookState||'disabled'");
  expect(page).toContain("input.dataset.requirePassedCi='true'");
  expect(page).toContain('data-policy-heading="true">Require passed CI');
  expect(page).toContain("policyCell.dataset.policyCell='true'");
  expect(page).toContain("heading.textContent='Require passed CI'");
  expect(page).not.toContain("text.textContent='Require passed CI'");
  expect(page).toContain("/dashboard/api/repositories/use-webhook");
  expect(page).toContain("input.dataset.useWebhook='true'");
  expect(page).toContain('data-webhook-heading="true">Webhook');
  expect(page).toContain("webhookCell.dataset.webhookCell='true'");
  expect(page).toContain("heading.textContent='Webhook'");
  expect(page).not.toContain("text.textContent=repo.useWebhook===true?'Accelerated':'Polling'");
  expect(page).toContain("label.className='check toggle-switch'");
  expect(page).toContain(".toggle-switch input:checked::after");
  expect(page).toContain("input.disabled=true");
  expect(page).not.toContain("Promise.all([refreshRepositories(),refresh(true)])");
  expect(page).toContain("item.ciBypass===true");
  expect(page).toContain("item.authorLogin");
  expect(page).toContain("'@'+String(item.authorLogin)");
  expect(page).toContain("item.kind==='COMPLETED'&&item.submittedAt");
  expect(page).toContain("new Intl.DateTimeFormat");
  expect(page).toContain(".card-subline span{display:block}");
  expect(page).not.toContain(".card-subline span+span::before");
  expect(page).not.toContain("startsWith");
  expect(page).not.toContain("['Waiting on CI',[]]");
  expect(page).toContain("['Inactive',[]]");
  expect(page).not.toContain("['Needs attention',[]]");
  expect(page).toContain("min-height:40px");
  expect(page).toContain("--bg:#010102");
  expect(page).toContain("--purple:#5e6ad2");
  expect(page).toContain(".danger{background:transparent;border-color:#b83b4b;color:#fb7185}");
  expect(page).toContain(".card-top-actions .danger{color:#fb7185}");
  expect(page).not.toContain(".danger{background:#5e6ad2}");
  expect(page).not.toMatch(/[\u{1F300}-\u{1FAFF}]/u);
  expect(page).toContain('name="repositoryUrl" type="url" required placeholder="https://github.com/owner/repository"');
  expect(page).toContain('name="defaultBranch" value="main" required');
  expect(page).not.toContain('name="externalId"');
  expect(page).not.toContain('name="owner" required');
  expect(page).not.toContain('name="name" required');
  expect(
    (
      await dashboard(
        request("/dashboard/api/reviews", "POST", { pullRequestUrl: "https://github.com/acme/widget/pull/7" }),
      )
    ).status,
  ).toBe(202);
  expect(
    (
      await dashboard(
        request("/dashboard/api/repositories", "POST", {
          repositoryUrl: "https://github.com/Yeachan-Heo/gajae-code",
          defaultBranch: "release/2026.09",
          enabled: false,
          requirePassedCi: false,
          autoSelfReview: true,
        }),
      )
    ).status,
  ).toBe(201);
  expect(added).toEqual([
    {
      id: "github-184bbd3e504c0bd3ff440c28913b7eb018f1371e9abce1f906a97438f5bb1ba1",
      provider: "github",
      externalId: "Yeachan-Heo/gajae-code",
      owner: "Yeachan-Heo",
      name: "gajae-code",
      defaultBranch: "release/2026.09",
      enabled: false,
      requirePassedCi: false,
      autoSelfReview: true,
      useWebhook: false,
      ciSource: "rest_check_runs",
      requiredCiChecks: [],
    },
  ]);
  for (const body of [
    {
      repositoryUrl: "https://github.com/Yeachan-Heo/gajae-code/",
      defaultBranch: "main",
      enabled: true,
      requirePassedCi: true,
      autoSelfReview: true,
    },
    {
      repositoryUrl: "https://github.com/Yeachan-Heo/gajae-code",
      defaultBranch: "",
      enabled: true,
      requirePassedCi: true,
      autoSelfReview: true,
    },
    {
      repositoryUrl: "https://github.com/Yeachan-Heo/gajae-code",
      defaultBranch: " main",
      enabled: true,
      requirePassedCi: true,
      autoSelfReview: true,
    },
    {
      repositoryUrl: "https://github.com/Yeachan-Heo/gajae-code",
      defaultBranch: "main ",
      enabled: true,
      requirePassedCi: true,
      autoSelfReview: true,
    },
    {
      repositoryUrl: "https://github.com/Yeachan-Heo/gajae-code",
      defaultBranch: "a".repeat(257),
      enabled: true,
      requirePassedCi: true,
      autoSelfReview: true,
    },
    {
      repositoryUrl: "https://github.com/Yeachan-Heo/gajae-code",
      defaultBranch: "main",
      enabled: true,
      requirePassedCi: true,
      autoSelfReview: true,
      id: "legacy",
    },
  ]) {
    expect((await dashboard(request("/dashboard/api/repositories", "POST", body))).status).toBe(400);
  }
  for (const commentOnSelfReview of [false, true]) {
    const rejected = await dashboard(
      request("/dashboard/api/repositories", "POST", {
        repositoryUrl: "https://github.com/acme/retired-setting",
        defaultBranch: "main",
        enabled: true,
        requirePassedCi: true,
        autoSelfReview: true,
        commentOnSelfReview,
      }),
    );
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ error: "invalid_repository" });
  }
  expect(added).toHaveLength(1);
  expect((await dashboard(request("/dashboard/api/repositories/custom%2Fid", "DELETE"))).status).toBe(200);
  expect((await dashboard(request("/dashboard/api/sessions", "GET"))).status).toBe(200);
  expect((await dashboard(request("/dashboard/api/repositories", "POST", { id: "bad" }))).status).toBe(400);
  expect(calls).toEqual([
    "add:github-184bbd3e504c0bd3ff440c28913b7eb018f1371e9abce1f906a97438f5bb1ba1",
    "remove:custom/id",
  ]);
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
    reset: () => resets++,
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
  const page = await (
    await handler()(new Request("http://localhost/dashboard", { headers: { authorization: auth } }))
  ).text();
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  if (script === undefined) throw new Error("dashboard script is missing");
  const start = script.indexOf("function rows(");
  const end = script.indexOf("$('refresh-repositories').onclick", start);
  if (start < 0 || end < 0) throw new Error("dashboard repository renderer is missing");

  class FakeElement {
    constructor(readonly tagName: string) {}
    className = "";
    textContent = "";
    innerHTML = "";
    type = "";
    checked = false;
    disabled = false;
    value = "";
    readonly dataset: Record<string, string> = {};
    readonly attributes = new Map<string, string>();
    readonly childNodes: FakeElement[] = [];
    onchange?: () => Promise<void>;
    append(...nodes: FakeElement[]): void {
      this.childNodes.push(...nodes);
    }
    replaceChildren(...nodes: FakeElement[]): void {
      this.childNodes.splice(0, this.childNodes.length, ...nodes);
    }
    setAttribute(name: string, value: string): void {
      this.attributes.set(name, value);
    }
  }
  const descendants = (element: FakeElement): FakeElement[] => [element, ...element.childNodes.flatMap(descendants)];
  for (const enabled of [false, true]) {
    const repository = { id: "repo", externalId: "acme/repo", enabled, autoSelfReview: false };
    const root = new FakeElement("div");
    const message = new FakeElement("p");
    const messages: Array<{ text: string; error: boolean }> = [];
    const updates: Record<string, unknown>[] = [];
    let rejectSave = false;
    const render = new Function(
      "$",
      "document",
      "call",
      "jsonOptions",
      "say",
      `${script.slice(start, end)};return refreshRepositories;`,
    )(
      (id: string) => (id === "repositories" ? root : message),
      { createElement: (tag: string) => new FakeElement(tag) },
      async (path: string, options: { body?: string }) => {
        if (path === "/dashboard/api/repositories/status") return [];
        if (path === "/dashboard/api/repositories") return [{ ...repository }];
        if (path !== "/dashboard/api/repositories/settings") throw new Error(`Unexpected path: ${path}`);
        const patch = JSON.parse(String(options.body)) as Record<string, unknown>;
        updates.push(patch);
        if (rejectSave) throw new Error("Scheduling save failed.");
        const { repositoryId: _repositoryId, ...settings } = patch;
        Object.assign(repository, settings);
        return { reviewsRequeued: false };
      },
      (body: unknown) => ({ method: "POST", body: JSON.stringify(body) }),
      (_node: FakeElement, text: string, error = false) => messages.push({ text, error }),
    ) as () => Promise<void>;
    const control = (setting: string): FakeElement => {
      const input = descendants(root).find((node) => node.dataset[setting] === "true");
      if (input === undefined) throw new Error(`Missing ${setting} control`);
      return input;
    };
    const change = (input: FakeElement): Promise<void> => {
      if (input.onchange === undefined) throw new Error("Missing change handler");
      return input.onchange();
    };

    await render();
    const auto = control("autoSelfReview");
    expect(auto.attributes.get("aria-label")).toBe("Auto self-review for acme/repo");
    expect(auto.checked).toBeFalse();
    expect(auto.disabled).toBeFalse();
    expect(descendants(root).some((node) => node.dataset.commentOnSelfReview !== undefined)).toBeFalse();
    auto.checked = true;
    const saving = change(auto);
    expect(auto.disabled).toBeTrue();
    await saving;
    expect(auto.disabled).toBeFalse();
    expect(updates).toEqual([{ repositoryId: "repo", autoSelfReview: true }]);
    expect(control("autoSelfReview").checked).toBeTrue();
    expect(repository).toMatchObject({ enabled, autoSelfReview: true });
    expect(messages.at(-1)).toEqual({
      text: "Auto self-review on. New self reviews also require Automatic reviews.",
      error: false,
    });

    rejectSave = true;
    const failed = control("autoSelfReview");
    const priorMessages = messages.length;
    failed.checked = false;
    await change(failed);
    expect(failed.checked).toBeTrue();
    expect(failed.disabled).toBeFalse();
    expect(messages.slice(priorMessages)).toEqual([{ text: "Scheduling save failed.", error: true }]);
    expect(repository).toMatchObject({ enabled, autoSelfReview: true });

    rejectSave = false;
    failed.checked = false;
    await change(failed);
    await render();
    expect(control("autoSelfReview").checked).toBeFalse();
    expect(descendants(root).some((node) => node.dataset.commentOnSelfReview !== undefined)).toBeFalse();
    expect(messages.at(-1)).toEqual({
      text: "Auto self-review off. Already admitted queued and running reviews, including retries, continue.",
      error: false,
    });
    expect(updates.slice(1)).toEqual([
      { repositoryId: "repo", autoSelfReview: false },
      { repositoryId: "repo", autoSelfReview: false },
    ]);

    const parent = control("enabled");
    parent.checked = !enabled;
    await change(parent);
    expect(updates.at(-1)).toEqual({ repositoryId: "repo", enabled: !enabled });
    expect(repository).toMatchObject({ enabled: !enabled, autoSelfReview: false });
    expect(control("autoSelfReview").checked).toBeFalse();
  }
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
  const page = await (
    await handler()(new Request("http://localhost/dashboard", { headers: { authorization: auth } }))
  ).text();
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  if (script === undefined) throw new Error("dashboard script is missing");
  const start = script.indexOf("$('refresh-repositories').onclick");
  const end = script.indexOf(";$('repository-form').onsubmit", start);
  const wrapperStart = script.indexOf("const baseRefreshRepositories=refreshRepositories;");
  const wrapperEnd = script.indexOf(";selectTab(", wrapperStart);
  if (start < 0 || end < 0 || wrapperStart < 0 || wrapperEnd < 0)
    throw new Error("repository refresh handlers are missing");
  const button: { onclick?: () => Promise<void> } = {};
  const message = { text: "Stored warning", error: true };
  const requests: Array<{ path: string; method: string; body?: string }> = [];
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let fail = false;
  const read = async (path: string, options: RequestInit) => {
    requests.push({
      path,
      method: String(options.method),
      ...(options.body === undefined ? {} : { body: String(options.body) }),
    });
    if (options.method === "POST") {
      started.resolve();
      await release.promise;
      if (fail) throw new Error("Synchronization failed");
    }
  };
  const passive = new Function(
    "$",
    "call",
    "jsonOptions",
    "say",
    "refreshRepositories",
    "syncRepositoryPolicies",
    "syncWebhookPolicies",
    "refresh",
    `${script.slice(start, end)};${script.slice(wrapperStart, wrapperEnd)};return refreshRepositories;`,
  )(
    (id: string) => (id === "refresh-repositories" ? button : message),
    read,
    (body: unknown) => ({ method: "POST", body: JSON.stringify(body) }),
    (node: typeof message, text: string, error = false) => {
      node.text = text;
      node.error = error;
    },
    async () => {
      await read("/dashboard/api/repositories", { method: "GET" });
      await read("/dashboard/api/repositories/status", { method: "GET" });
    },
    async () => {
      await read("/dashboard/api/repositories", { method: "GET" });
    },
    async () => {
      await read("/dashboard/api/repositories/status", { method: "GET" });
    },
    async () => {
      await read("/dashboard/api/status", { method: "GET" });
    },
  ) as () => Promise<void>;
  await passive();
  expect(requests.every(({ method }) => method === "GET")).toBeTrue();
  requests.length = 0;
  const click = button.onclick;
  if (click === undefined) throw new Error("repository refresh click handler is missing");
  const pending = click();
  await started.promise;
  expect(requests).toEqual([{ path: "/dashboard/api/repositories/refresh", method: "POST", body: "{}" }]);
  release.resolve();
  await pending;
  expect(requests.slice(1).map(({ path }) => path)).toEqual([
    "/dashboard/api/repositories",
    "/dashboard/api/repositories/status",
    "/dashboard/api/repositories",
    "/dashboard/api/repositories/status",
    "/dashboard/api/status",
  ]);
  expect(message).toEqual({ text: "Stored warning", error: true });
  requests.length = 0;
  fail = true;
  await click();
  expect(requests).toHaveLength(1);
  expect(message).toEqual({ text: "Synchronization failed", error: true });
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

test("dashboard refresh keeps capacity read-only while updating active cards", async () => {
  const page = await (
    await handler()(new Request("http://localhost/dashboard", { headers: { authorization: auth } }))
  ).text();
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  if (script === undefined) throw new Error("dashboard script is missing");
  const helpersStart = script.indexOf("function say");
  const helpersEnd = script.indexOf("function busyElement", helpersStart);
  const drawStart = script.indexOf("function drawCards");
  const refreshEnd = script.indexOf("function openStop", drawStart);
  if (helpersStart < 0 || helpersEnd < 0 || drawStart < 0 || refreshEnd < 0)
    throw new Error("dashboard status rendering is missing");
  expect(page).not.toContain("concurrency-status");
  expect(page).not.toContain("New starts paused");
  expect(page).not.toContain("Concurrency target:");
  const toolbar = page.match(/<div class="toolbar">([\s\S]*?)<\/div>/)?.[1];
  expect(toolbar).toBeDefined();
  expect(toolbar).not.toContain("<input");
  expect(toolbar).toContain('id="environment-summary"');
  expect(toolbar).toContain('id="manage-workers"');

  class FakeElement {
    constructor(readonly tagName = "") {}
    className = "";
    textContent = "";
    value: string | number = "";
    readonly attributes = new Map<string, string>();
    readonly children: FakeElement[] = [];
    readonly classes = new Set<string>();
    readonly classList = {
      toggle: (name: string, enabled: boolean) => {
        if (enabled) this.classes.add(name);
        else this.classes.delete(name);
      },
    };
    append(...children: FakeElement[]): void {
      this.children.push(...children);
    }
    replaceChildren(...children: FakeElement[]): void {
      this.children.splice(0, this.children.length, ...children);
    }
    setAttribute(name: string, value: string): void {
      this.attributes.set(name, value);
    }
  }
  const elements = new Map<string, FakeElement>();
  const $ = (id: string): FakeElement => {
    if (id === "concurrency-status") throw new Error("Removed status element must not be queried");
    let element = elements.get(id);
    if (element === undefined) {
      element = new FakeElement();
      elements.set(id, element);
    }
    return element;
  };
  let active = 0;
  let failRefresh = false;
  const refresh = new Function(
    "$",
    "document",
    "state",
    "fetch",
    "renderTypedCard",
    `${script.slice(helpersStart, helpersEnd)};const message=$('message');${script.slice(drawStart, refreshEnd)};return refresh;`,
  )(
    $,
    { createElement: (tagName: string) => new FakeElement(tagName.toUpperCase()) },
    { busy: 0, lastStatus: null, refreshPending: false, refreshSequence: 0, refreshInFlight: 0 },
    async (path: string, options: RequestInit) => {
      expect(path).toBe("/dashboard/api/status");
      expect(options.method).toBe("GET");
      if (failRefresh) throw new Error("Status unavailable");
      return Response.json({ cards: Array.from({ length: active }, () => ({ kind: "RUNNING", lane: "In progress" })) });
    },
    () => new FakeElement("article"),
  ) as () => Promise<void>;
  const message = $("message");
  await refresh();
  expect(message.textContent).toMatch(/^Updated /);
  message.textContent = "Priority updated";
  await refresh();
  expect(message.textContent).toMatch(/^Updated /);

  active = 2;
  await refresh();
  expect($("metric-active").textContent).toBe("2");
  failRefresh = true;
  await refresh();
  expect(message.textContent).toBe("Status unavailable");
  expect(message.classes.has("error")).toBeTrue();
  expect($("metric-active").textContent).toBe("2");

  failRefresh = false;
  active = 0;
  await refresh();
  expect($("metric-active").textContent).toBe("0");
  expect(message.classes.has("error")).toBeFalse();
  for (const count of [0, 2]) {
    active = count;
    await refresh();
    expect($("metric-active").textContent).toBe(String(count));
  }
});

test("dashboard DOM refresh forces mutation updates while passive polling stays deferred", async () => {
  const page = await (
    await handler()(new Request("http://localhost/dashboard", { headers: { authorization: auth } }))
  ).text();
  const scriptMatch = page.match(/<script>([\s\S]*)<\/script>/);
  if (!scriptMatch?.[1]) throw new Error("dashboard script is missing");
  const script = scriptMatch[1];
  // The webhook toggle refreshes through refreshRepositories(), which ends with refresh(true).
  expect(script.match(/await refresh\(true\)/g)).toHaveLength(11);
  const refreshStart = script.indexOf("async function refresh");
  const openStopStart = script.indexOf("function openStop", refreshStart);
  if (refreshStart < 0 || openStopStart < 0) throw new Error("dashboard refresh function is missing");
  const makeRefresh = new Function(
    "state",
    "$",
    "drawCards",
    "call",
    "say",
    "message",
    `${script.slice(refreshStart, openStopStart)};return refresh;`,
  ) as (...args: unknown[]) => (force?: boolean) => Promise<void>;
  const state = { busy: 1, refreshPending: false, refreshSequence: 0, refreshInFlight: false };
  const stopDialog = { open: false };
  const dismissDialog = { open: false };
  let requests = 0;
  let draws = 0;
  const refresh = makeRefresh(
    state,
    (id: string) => (id === "stop-dialog" ? stopDialog : id === "dismiss-dialog" ? dismissDialog : undefined),
    () => {
      draws += 1;
    },
    async () => {
      requests += 1;
      return {};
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
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  if (script === undefined) throw new Error("dashboard script is missing");
  expect(() => new Function(script)).not.toThrow();
});

test("dashboard DOM stop dialog restores the initiating control focus", async () => {
  const page = await (
    await handler()(new Request("http://localhost/dashboard", { headers: { authorization: auth } }))
  ).text();
  const scriptMatch = page.match(/<script>([\s\S]*)<\/script>/);
  if (!scriptMatch?.[1]) throw new Error("dashboard script is missing");
  const script = scriptMatch[1];
  const openStopStart = script.indexOf("function openStop");
  const closeStopStart = script.indexOf("function closeStop", openStopStart);
  const handlersStart = script.indexOf("$('stop-close').onclick", closeStopStart);
  if (openStopStart < 0 || closeStopStart < 0 || handlersStart < 0)
    throw new Error("dashboard stop dialog functions are missing");

  class FakeElement {
    open = false;
    focused = 0;
    readonly isConnected = true;
    focus(): void {
      this.focused += 1;
      dom.activeElement = this;
    }
    showModal(): void {
      this.open = true;
    }
    close(): void {
      this.open = false;
    }
    setAttribute(name: string): void {
      if (name === "open") this.open = true;
    }
    addEventListener(): void {}
  }
  const dom: { activeElement: FakeElement | null } = { activeElement: null };
  const elements = new Map<string, FakeElement>([
    ["stop-dialog", new FakeElement()],
    ["stop-copy", new FakeElement()],
    ["stop-close", new FakeElement()],
    ["refresh", new FakeElement()],
  ]);
  const state: { dialogJob: unknown; focusReturn: FakeElement | null; refreshPending: boolean; busy: number } = {
    dialogJob: null,
    focusReturn: null,
    refreshPending: false,
    busy: 0,
  };
  const makeControls = new Function(
    "$",
    "state",
    "document",
    "HTMLElement",
    "setTimeout",
    "refresh",
    `${script.slice(openStopStart, handlersStart)};return {openStop,closeStop};`,
  ) as (...args: unknown[]) => { openStop: (job: unknown) => void; closeStop: () => void };
  const controls = makeControls(
    (id: string) => elements.get(id),
    state,
    dom,
    FakeElement,
    () => 0,
    () => {},
  );
  const initiatingControl = new FakeElement();
  dom.activeElement = initiatingControl;
  controls.openStop({ repositoryId: "repo", pullRequestNumber: 7 });
  expect(state.focusReturn).toBe(initiatingControl);
  expect(elements.get("stop-dialog")?.open).toBeTrue();

  dom.activeElement = elements.get("stop-close") ?? null;
  controls.closeStop();
  expect(initiatingControl.focused).toBe(1);
  expect(dom.activeElement).toBe(initiatingControl);
  expect(state.focusReturn).toBeNull();
  expect(elements.get("stop-dialog")?.open).toBeFalse();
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

test("dashboard execution API allowlists results and timestamps without exposing runtime authority", async () => {
  const execution = {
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
  const dashboard = handler({
    sessions: {
      list: () => [
        {
          ...execution,
          claimToken: "private",
          stdout: "secret",
          detail_json: "private",
          result: { ...execution.result, body: "private" },
        },
      ],
    },
  });
  const response = await dashboard(
    new Request("http://localhost/dashboard/api/sessions", { headers: { authorization: auth } }),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual([execution]);
});

test("dashboard renders the merged-without-fix exception in Inactive", async () => {
  const dashboard = handler({
    status: () => ({
      cards: [
        {
          kind: "COMPLETED",
          lane: "Inactive",
          tag: "MERGED WITHOUT FIX",
          copy: "Merged without a fix.",
          reviewState: "CHANGES_REQUESTED",
          mergedWithoutFix: true,
          repositoryId: "repo",
          pullRequestNumber: 10,
          pullRequestUrl: "https://github.com/acme/widget/pull/10",
          headSha: "f".repeat(40),
          submittedAt: "2026-08-20T00:01:00.000Z",
          cancellable: false,
        },
      ],
      jobs: [],
      waitingForCi: [],
      completedReviews: [
        {
          repositoryId: "repo",
          pullRequestNumber: 10,
          pullRequestUrl: "https://github.com/acme/widget/pull/10",
          headSha: "f".repeat(40),
          reviewState: "CHANGES_REQUESTED",
          submittedAt: "2026-08-20T00:01:00.000Z",
          tag: "MERGED WITHOUT FIX",
        },
      ],
      queueDepth: 0,
    }),
  });
  const page = await (
    await dashboard(new Request("http://localhost/dashboard", { headers: { authorization: auth } }))
  ).text();
  expect(page).toContain("chip.classList.add('verdict-merged')");
  expect(page).toContain("mergedWithoutFix");
  expect(page).toContain("dismiss-dialog");
  expect(page).toContain("item.mergedWithoutFix");
  expect(page).toContain("/dashboard/api/dismiss");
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
  expect(page).toContain("say($('review-message'),error.message,true)");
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
  const dashboard = handler({ sessions: { list: () => [] } });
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
          lane: "Queued",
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
