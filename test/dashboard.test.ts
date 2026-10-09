import { expect, test } from "bun:test";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { createDashboardHandler, type DashboardControl } from "../src/http/dashboard.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  makeDescriptionSnapshotKey,
  publicationActionKeyV2,
  publicationBodyDigestV2,
  publicationMarkerV2,
} from "../src/storage/repository-types.js";

const auth = `Basic ${Buffer.from("operator:secret").toString("base64")}`;
const reviewDescriptionIdentity = {
  observedDescriptionDigest: "d".repeat(64),
  projectionDigest: "e".repeat(64),
} as const;
const reviewJobIdentity = (baseSha: string, reviewConfigId: string) => ({
  baseSha,
  reviewConfigId,
  ...reviewDescriptionIdentity,
});
function handler(overrides: Partial<DashboardControl> = {}) {
  const controls: DashboardControl = {
    status: () => ({
      cards: [
        {
          kind: "QUEUED",
          lane: "Queued",
          gate: { kind: "CI_RUNNING", tag: "CI RUNNING", copy: "Waiting for CI checks to finish." },
          ciObservation: { status: "PENDING", running: false, requirePassedCi: true },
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
      concurrency: { target: 3, active: 0 },
    }),
    setPriority: () => "updated",
    cancel: async () => "cancelled",
    dismissMerged: () => "dismissed",
    dismissCompleted: () => "dismissed",
    concurrency: () => ({ target: 3, active: 0 }),
    setConcurrency: (value) => ({ target: value, active: 0 }),
    ...overrides,
  };
  return createDashboardHandler({ auth: { username: "operator", password: "secret" }, controls });
}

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

test("trusted-network dashboard omits Basic authentication", async () => {
  const controls: DashboardControl = {
    status: () => ({
      cards: [],
      jobs: [],
      waitingForCi: [],
      completedReviews: [],
      queueDepth: 0,
      concurrency: { target: 3, active: 0 },
    }),
    setPriority: () => "updated",
    cancel: async () => "cancelled",
    dismissMerged: () => "dismissed",
    concurrency: () => ({ target: 3, active: 0 }),
    setConcurrency: (value) => ({ target: value, active: 0 }),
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
      concurrency: { target: 3, active: 0 },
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

test("dashboard validates priority and concurrency mutations", async () => {
  const writes: number[] = [];
  const dashboard = handler({
    setConcurrency: (value) => {
      writes.push(value);
      return { target: value, active: 2 };
    },
  });
  const request = (path: string, body: unknown) =>
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  expect((await dashboard(request("/dashboard/api/priority", { jobId: "job", priority: 101 }))).status).toBe(400);
  for (const body of [
    ...[-1, 33, 0.5, "0", "", null, true].map((value) => ({ value })),
    {},
    { value: 0, extra: true },
  ]) {
    const response = await dashboard(request("/dashboard/api/concurrency", body));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "value must be an integer between 0 and 32" });
  }
  expect(writes).toEqual([]);
  for (const value of [0, 1, 2, 32]) {
    const response = await dashboard(request("/dashboard/api/concurrency", { value }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ target: value, active: 2 });
  }
  expect(writes).toEqual([0, 1, 2, 32]);
});

test("dashboard zero concurrency write responds successfully and survives a fresh handler", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const controls: Partial<DashboardControl> = {
      status: () => repositories.dashboardStatus(3),
      concurrency: () => repositories.dashboardStatus(3).concurrency,
      setConcurrency: (value) => {
        const result = repositories.setDashboardConcurrency(value);
        return { target: result.limit, active: result.active };
      },
    };
    const response = await handler(controls)(
      new Request("http://localhost/dashboard/api/concurrency", {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify({ value: 0 }),
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ target: 0, active: 0 });
    const refreshedDashboard = handler(controls);
    const concurrency = await refreshedDashboard(
      new Request("http://localhost/dashboard/api/concurrency", { headers: { authorization: auth } }),
    );
    expect(await concurrency.json()).toEqual({ target: 0, active: 0 });
    const status = await refreshedDashboard(
      new Request("http://localhost/dashboard/api/status", { headers: { authorization: auth } }),
    );
    expect(await status.json()).toMatchObject({ concurrency: { target: 0, active: 0 } });
  } finally {
    database.close();
  }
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
  expect(
    (
      await dashboard(
        new Request("http://localhost/dashboard/api/retry", { method: "GET", headers: { authorization: auth } }),
      )
    ).status,
  ).toBe(405);
});

test("dashboard accepts the external HTTPS origin forwarded by the trusted proxy", async () => {
  const dashboard = handler();
  const response = await dashboard(
    new Request("http://snowyserver-n100.tail6666a1.ts.net/dashboard/api/concurrency", {
      method: "POST",
      headers: {
        authorization: auth,
        "content-type": "application/json",
        origin: "https://snowyserver-n100.tail6666a1.ts.net",
        "x-forwarded-proto": "https",
      },
      body: JSON.stringify({ value: 4 }),
    }),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ target: 4, active: 0 });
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
      concurrency: { target: 3, active: 0 },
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

test("dashboard PR cards render the four queued badges with accessible gate details", async () => {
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
    open = false;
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
    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null;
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
      title: "Review requested; awaiting current-head CI observation.",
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
      title: "Current-head CI checks are pending or running.",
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
      title: "Current-head CI checks are pending or running.",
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
      title: "Current-head CI was observed; review awaits admission. CI status is FAILED.",
    },
    {
      name: "cancelled CI when CI is optional",
      item: {
        kind: "REQUESTED_AWAITING_ADMISSION",
        lane: "Queued",
        tag: "CI OBSERVED",
        copy: "CI observed · awaiting admission.",
        ciStatus: "CANCELLED",
        ciRunning: false,
      },
      label: "Ready",
      className: "queued-ready",
      title: "Current-head CI was observed; review awaits admission. CI status is CANCELLED.",
    },
    {
      name: "observed CI without a passed-claiming Ready title",
      item: {
        kind: "REQUESTED_AWAITING_ADMISSION",
        lane: "Queued",
        tag: "CI OBSERVED",
        copy: "CI observed · awaiting admission.",
        ciStatus: "PASSED",
        ciRunning: false,
      },
      label: "Ready",
      className: "queued-ready",
      title: "Current-head CI was observed; review awaits admission.",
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
      title: "Current-head CI checks failed; repository policy requires passed CI.",
    },
    {
      name: "no extra queue gate",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "QUEUED",
        copy: "Queued for review.",
        gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
      },
      label: "Ready",
      className: "queued-ready",
      title: "No additional review gate is reported.",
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
      title: "CI waiting state reported; current-head CI observation is unknown.",
    },
    {
      name: "fresh pending CI overrides a historical gate",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "CI RUNNING",
        copy: "Waiting for CI checks to finish.",
        gate: { kind: "CI_RUNNING", tag: "CI RUNNING", copy: "Waiting for CI checks to finish." },
        ciObservation: { status: "PENDING", running: false, requirePassedCi: true },
      },
      label: "CI in progress",
      className: "queued-ci-running",
      title: "Current-head CI checks are pending or running. Recorded CI-wait gate.",
    },
    {
      name: "fresh required CI failure overrides a NONE gate",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "QUEUED",
        copy: "Queued for review.",
        gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
        ciObservation: { status: "FAILED", running: false, requirePassedCi: true },
      },
      label: "CI failed",
      className: "queued-ci-failed",
      title: "Current-head CI checks failed; repository policy requires passed CI.",
    },
    {
      name: "fresh required CI cancellation overrides a NONE gate",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "QUEUED",
        copy: "Queued for review.",
        gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
        ciObservation: { status: "CANCELLED", running: false, requirePassedCi: true },
      },
      label: "CI failed",
      className: "queued-ci-failed",
      title: "Current-head CI checks were cancelled; repository policy requires passed CI.",
    },
    {
      name: "optional failed CI remains Ready",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "QUEUED",
        copy: "Queued for review.",
        gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
        ciObservation: { status: "FAILED", running: false, requirePassedCi: false },
      },
      label: "Ready",
      className: "queued-ready",
      title: "Current-head CI checks failed; passed CI is not required for this request.",
    },
    {
      name: "optional cancelled CI remains Ready",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "QUEUED",
        copy: "Queued for review.",
        gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
        ciObservation: { status: "CANCELLED", running: false, requirePassedCi: false },
      },
      label: "Ready",
      className: "queued-ready",
      title: "Current-head CI checks were cancelled; passed CI is not required for this request.",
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
      label: "Ready",
      className: "queued-ready",
      title: "Review deferred; retry after 2999-01-01T00:00:00.000Z.",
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
      label: "Ready",
      className: "queued-ready",
      title: "Publication retry is deferred.",
    },
    {
      name: "declared publication verification gate",
      item: {
        kind: "QUEUED",
        lane: "Queued",
        tag: "PUBLICATION RECONCILIATION",
        copy: "Publication requires reconciliation.",
        gate: {
          kind: "PUBLICATION_RECONCILIATION",
          tag: "PUBLICATION RECONCILIATION",
          copy: "Publication requires reconciliation.",
        },
      },
      label: "Ready",
      className: "queued-ready",
      title: "Publication verification is required.",
    },
  ];
  const allText = (element: FakeElement): string =>
    [element.textContent, ...element.childNodes.map(allText)].filter(Boolean).join(" ");
  const descendants = (element: FakeElement): FakeElement[] => [element, ...element.childNodes.flatMap(descendants)];
  const badgeFor = (card: FakeElement): FakeElement | undefined =>
    card.childNodes.find((node) => node.className === "card-meta")?.childNodes[0];
  const chipFor = (card: FakeElement): FakeElement | undefined => {
    const badge = badgeFor(card);
    return badge?.tagName === "DETAILS" ? badge.childNodes.find((node) => node.tagName === "SUMMARY") : badge;
  };
  const visibleTextFor = (node: FakeElement): string => {
    const children =
      node.tagName === "DETAILS" && !node.open
        ? node.childNodes.filter((child) => child.tagName === "SUMMARY")
        : node.childNodes;
    return [node.textContent, ...children.map(visibleTextFor)].join(" ");
  };
  for (const cardCase of cards) {
    const card = render({ ...base, ...cardCase.item });
    const badge = badgeFor(card);
    const chip = chipFor(card);
    expect(badge?.tagName).toBe("DETAILS");
    expect(badge?.open).toBeFalse();
    expect(badge?.attributes.has("role")).toBeFalse();
    expect(badge?.attributes.has("aria-expanded")).toBeFalse();
    expect(chip?.tagName).toBe("SUMMARY");
    expect(chip?.textContent).toBe(cardCase.label);
    expect(chip?.className.split(/\s+/)).toContain("chip");
    expect(chip?.className.split(/\s+/)).toContain(cardCase.className);
    expect(chip?.title).toBe(cardCase.title);
    expect(chip?.attributes.has("role")).toBeFalse();
    expect(chip?.attributes.has("aria-expanded")).toBeFalse();
    expect(badge?.childNodes.find((node) => node.className === "status-disclosure-detail")?.textContent).toBe(
      cardCase.title,
    );
    const visibleText = visibleTextFor(card);
    expect(visibleText).not.toContain(String(cardCase.item.copy));
    if ("retryAfter" in cardCase) {
      expect(visibleText).toContain(`Retry after ${cardCase.retryAfter}`);
      expect(chip?.title).not.toMatch(/rate.?limit/i);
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
  expect(html).toContain(".status-disclosure>summary{display:list-item;min-height:28px;");
  expect(html).toContain(".status-disclosure>summary:focus-visible::marker{color:var(--purple)}");
  expect(html).toContain(
    ".status-disclosure>summary:focus-visible{outline:2px solid var(--purple);outline-offset:2px;border-radius:4px}",
  );
  expect(html).toContain("overflow-wrap:anywhere;word-break:break-word}");

  const cancelledBlocked = render({
    ...base,
    kind: "CI_BLOCKED",
    lane: "Queued",
    tag: "CI BLOCKED",
    copy: "CI checks are not authorized for review.",
    ciStatus: "CANCELLED",
  });
  const cancelledBlockedChip = chipFor(cancelledBlocked);
  expect(cancelledBlockedChip?.textContent).toBe("CI failed");
  expect(cancelledBlockedChip?.title).toContain("cancelled");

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

  const failedDiagnostic = render({
    ...base,
    kind: "INACTIVE",
    lane: "Inactive",
    tag: "FAILED",
    reason: "Verification process exited unexpectedly.",
    error: "private raw error payload",
  });
  const failedReason = descendants(failedDiagnostic).find(
    (node) => node.textContent === "Verification process exited unexpectedly.",
  );
  expect(failedReason?.className).toBe("inline-message error");
  expect(allText(failedDiagnostic)).not.toContain("private raw error payload");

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
  const publishingChip = chipFor(publishing);
  expect(publishingChip?.textContent).toBe("Publishing");
  expect(publishingChip?.title).toBe("Publication retry is deferred.");
  expect(publishingBadge?.open).toBeFalse();
  expect(publishingBadge?.childNodes.find((node) => node.className === "status-disclosure-detail")?.textContent).toBe(
    "Publication retry is deferred.",
  );
  expect(allText(publishing)).toContain("Retry after 2999-01-02T00:00:00.000Z");
  expect(allText(publishing)).toContain("Publication retry is deferred.");

  const verifying = render({
    ...base,
    kind: "PUBLICATION_RECONCILING",
    lane: "In progress",
    tag: "PUBLICATION RECONCILIATION",
    copy: "Publication requires reconciliation.",
  });
  const verifyingBadge = badgeFor(verifying);
  const verifyingChip = chipFor(verifying);
  expect(verifyingChip?.textContent).toBe("Verifying publication");
  expect(verifyingChip?.title).toBe("Publication verification is required.");
  expect(verifyingBadge?.open).toBeFalse();
  expect(verifyingBadge?.childNodes.find((node) => node.className === "status-disclosure-detail")?.textContent).toBe(
    "Publication verification is required.",
  );
  expect(allText(verifying)).toContain("Publication verification is required.");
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
      reviewConfigId: "c".repeat(64),
    };
    const headSha = "a".repeat(40);
    repositories.upsertRepository(repository);
    repositories.upsertReviewRequest({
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
        reviewJobIdentity("b".repeat(40), repository.reviewConfigId),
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
      reviewConfigId: "c".repeat(64),
    };
    const headSha = "d".repeat(40);
    repositories.upsertRepository(repository);
    const queued = repositories.recordCiAndEnqueue(
      repository.id,
      8,
      headSha,
      "PASSED",
      undefined,
      reviewJobIdentity("b".repeat(40), repository.reviewConfigId),
    );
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
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken) throw new Error("expected a live claimed review");
    expect(repositories.dashboardStatus().cards).toMatchObject([{ kind: "RUNNING", jobId: claimed.id }]);

    const policyB = "1".repeat(64);
    repositories.upsertRepository({ ...repository, policyDigest: policyB });

    expect(repositories.dashboardStatus().cards).toMatchObject([{ kind: "RUNNING", jobId: claimed.id }]);
    repositories.failReviewJob(claimed.id, claimed.claimToken, "policy superseded");
    expect(repositories.dashboardStatus().cards).toMatchObject([
      {
        kind: "REQUESTED_AWAITING_ADMISSION",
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

test("newer description keeps live A visible until fresh admission replaces it", () => {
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
    expect(currentB?.observedDescriptionDigest).toBe(descriptionB.observedDescriptionDigest);
    expect(repositories.dashboardStatus().cards).toMatchObject([{ kind: "QUEUED", jobId: currentB!.id }]);
  } finally {
    database.close();
  }
});

test("dashboard cancellation only terminates the controller session linked to its running job", () => {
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
    };
    const headSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    repositories.upsertRepository(repository);
    const queued = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      headSha,
      "PASSED",
      undefined,
      reviewJobIdentity(baseSha, repository.reviewConfigId),
    );
    const running = repositories.claimNextReviewJob();
    if (!queued || !running) throw new Error("expected a running review job");
    repositories.admitControllerSession(
      {
        jobId: running.id,
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        presetId: "lunamaxxing",
        generation: 1,
      },
      "linked",
      "linked-task",
    );
    repositories.admitControllerSession(
      { repositoryId: repository.id, pullRequestNumber: 7, headSha, baseSha, presetId: "other", generation: 1 },
      "other",
      "other-task",
    );

    expect(repositories.cancelDashboardJob(running.id, "cancelled_by_dashboard")).toEqual({
      outcome: "cancelled",
      jobId: running.id,
      sessionId: "linked",
    });
    expect(
      database.sqlite
        .query<{ state: string }, [string]>("SELECT state FROM review_sessions WHERE id = ?")
        .get("linked"),
    ).toEqual({ state: "CANCELLED" });
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_sessions WHERE id = ?").get("other"),
    ).toEqual({ state: "ADMITTED" });
  } finally {
    database.close();
  }
});

test("a cancelled job cannot admit a controller session after dashboard cancellation", () => {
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
    };
    const headSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    repositories.upsertRepository(repository);
    repositories.recordCiAndEnqueue(
      repository.id,
      7,
      headSha,
      "PASSED",
      undefined,
      reviewJobIdentity(baseSha, repository.reviewConfigId),
    );
    const job = repositories.claimNextReviewJob();
    if (!job) throw new Error("expected a claimed review job");
    expect(repositories.cancelDashboardJob(job.id, "cancelled_by_dashboard")).toEqual({
      outcome: "cancelled",
      jobId: job.id,
    });

    expect(() =>
      repositories.admitControllerSession(
        {
          jobId: job.id,
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          baseSha,
          presetId: "lunamaxxing",
          generation: 1,
        },
        "late",
        "late-task",
      ),
    ).toThrow(`Review job ${job.id} is not running`);
  } finally {
    database.close();
  }
});

test("a recovered terminal controller session releases its job for the next generation", () => {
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
    };
    const headSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    repositories.upsertRepository(repository);
    repositories.recordCiAndEnqueue(
      repository.id,
      7,
      headSha,
      "PASSED",
      undefined,
      reviewJobIdentity(baseSha, repository.reviewConfigId),
    );
    const job = repositories.claimNextReviewJob();
    if (!job) throw new Error("expected a claimed review job");
    repositories.admitControllerSession(
      {
        jobId: job.id,
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        presetId: "lunamaxxing",
        generation: 1,
      },
      "old",
      "old-task",
    );
    database.sqlite.query("UPDATE review_sessions SET state = 'CANCELLED' WHERE id = ?").run("old");
    repositories.admitControllerSession(
      {
        jobId: job.id,
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        presetId: "lunamaxxing",
        generation: 2,
      },
      "new",
      "new-task",
    );
    expect(
      database.sqlite
        .query<{ job_id: string | null }, [string]>("SELECT job_id FROM review_sessions WHERE id = ?")
        .get("old"),
    ).toEqual({ job_id: null });
    expect(
      database.sqlite
        .query<{ job_id: string | null }, [string]>("SELECT job_id FROM review_sessions WHERE id = ?")
        .get("new"),
    ).toEqual({ job_id: job.id });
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
    const publication = repositories.materializePublicationIntentV2({ ...identity, body });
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
        claimToken: reservation.claimToken,
        target: "formal_review",
      }),
    ).toBeTrue();
    expect(repositories.cancelDashboardJob(committed.id, "cancelled_by_dashboard")).toEqual({ outcome: "terminal" });

    repositories.recordCiAndEnqueue(
      repository.id,
      8,
      headSha,
      "PASSED",
      undefined,
      reviewJobIdentity(baseSha, repository.reviewConfigId),
    );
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
      reviewConfigId: "c".repeat(64),
    };
    const headSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    repositories.upsertRepository(repository);
    const first = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      headSha,
      "PASSED",
      undefined,
      reviewJobIdentity(baseSha, repository.reviewConfigId),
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
        reviewJobIdentity(baseSha, repository.reviewConfigId),
        undefined,
        true,
      ),
    ).toBeNull();
    expect(repositories.getOperatorStoppedReview(first.id)).toBeDefined();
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
      reviewConfigId: "c".repeat(64),
    };
    repositories.upsertRepository(repository);
    repositories.recordCiSnapshot(repository.id, 7, "a".repeat(40), "PENDING", undefined, true);
    repositories.recordCiAndEnqueue(
      repository.id,
      8,
      "b".repeat(40),
      "PASSED",
      undefined,
      reviewJobIdentity("d".repeat(40), repository.reviewConfigId),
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
      await handler({ status: () => ({ ...status, concurrency: { target: 3, active: 0 } }) })(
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
      concurrency: { target: 3, active: 0 },
    }),
    submitReview: async (): Promise<"accepted"> => "accepted",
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
        },
      ],
      status: () => [{ id: "repo", queuedReviews: 0, pendingCi: 0 }],
      add: (repository) => {
        added.push(repository);
        calls.push(`add:${repository.id}`);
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
  expect(page).toContain(".brand-mark{display:none}");
  expect(page).toContain("card-top-actions");
  expect(page).toContain("/dashboard/api/repositories/require-passed-ci");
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
  expect(page).toContain("const gate=item.gate;");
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
          commentOnSelfReview: true,
        }),
      )
    ).status,
  ).toBe(201);
  expect(added).toEqual([
    {
      id: "github-5d29f979840ab7489c0e3895692f0d6bb5db33b7b4fedfaa7b5170f768d00809",
      provider: "github",
      externalId: "Yeachan-Heo/gajae-code",
      owner: "Yeachan-Heo",
      name: "gajae-code",
      defaultBranch: "release/2026.09",
      enabled: false,
      requirePassedCi: false,
      commentOnSelfReview: true,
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
      commentOnSelfReview: true,
    },
    {
      repositoryUrl: "https://github.com/Yeachan-Heo/gajae-code",
      defaultBranch: "",
      enabled: true,
      requirePassedCi: true,
      commentOnSelfReview: true,
    },
    {
      repositoryUrl: "https://github.com/Yeachan-Heo/gajae-code",
      defaultBranch: " main",
      enabled: true,
      requirePassedCi: true,
      commentOnSelfReview: true,
    },
    {
      repositoryUrl: "https://github.com/Yeachan-Heo/gajae-code",
      defaultBranch: "main ",
      enabled: true,
      requirePassedCi: true,
      commentOnSelfReview: true,
    },
    {
      repositoryUrl: "https://github.com/Yeachan-Heo/gajae-code",
      defaultBranch: "a".repeat(257),
      enabled: true,
      requirePassedCi: true,
      commentOnSelfReview: true,
    },
    {
      repositoryUrl: "https://github.com/Yeachan-Heo/gajae-code",
      defaultBranch: "main",
      enabled: true,
      requirePassedCi: true,
      commentOnSelfReview: true,
      id: "legacy",
    },
  ]) {
    expect((await dashboard(request("/dashboard/api/repositories", "POST", body))).status).toBe(400);
  }
  expect(added).toHaveLength(1);
  expect((await dashboard(request("/dashboard/api/repositories/repo", "DELETE"))).status).toBe(200);
  expect((await dashboard(request("/dashboard/api/sessions", "GET"))).status).toBe(200);
  expect((await dashboard(request("/dashboard/api/repositories", "POST", { id: "bad" }))).status).toBe(400);
  expect(calls).toEqual(["add:github-5d29f979840ab7489c0e3895692f0d6bb5db33b7b4fedfaa7b5170f768d00809", "remove:repo"]);
});

test("dashboard repository creation never reports a derived ID for a conflicting persisted identity", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.seedRepository({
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
        add: (repository) => repositories.upsertRepository(repository),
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
          commentOnSelfReview: true,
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
      },
      remove: () => false,
    },
  });
  const body = (repositoryUrl: string): Record<string, unknown> => ({
    repositoryUrl,
    defaultBranch: "main",
    enabled: true,
    requirePassedCi: true,
    commentOnSelfReview: true,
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
  expect(added).toHaveLength(addedCount);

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
  const start = script.indexOf("$('refresh-repositories').onclick=refreshRepositories;$('repository-form').onsubmit");
  const end = script.indexOf("function executionTime", start);
  if (start < 0 || end < 0) throw new Error("dashboard repository form handler is missing");

  const form = {
    elements: {
      enabled: { checked: false },
      requirePassedCi: { checked: false },
      commentOnSelfReview: { checked: false },
    },
    reset: () => resets++,
    onsubmit: undefined as undefined | ((event: { preventDefault(): void; currentTarget: unknown }) => Promise<void>),
  };
  let resets = 0;
  const message = { textContent: "", classList: { toggle: () => {} } };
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
          commentOnSelfReview: null,
        }[name] ?? null
      );
    }
  }
  new Function("$", "FormData", "call", "jsonOptions", "say", "refreshRepositories", script.slice(start, end))(
    (id: string) => (id === "repository-form" ? form : id === "repository-message" ? message : refresh),
    FakeFormData,
    async (path: string, options: { body: string }) => {
      requests.push({ path, body: JSON.parse(options.body) });
    },
    (body: unknown) => ({ body: JSON.stringify(body) }),
    (node: { textContent: string }, text: string) => {
      node.textContent = text;
    },
    async () => {
      refreshes++;
    },
  );
  const submit = form.onsubmit;
  if (submit === undefined) throw new Error("dashboard repository form submit handler is missing");
  await submit({ preventDefault: () => {}, currentTarget: form });

  expect(requests).toEqual([
    {
      path: "/dashboard/api/repositories",
      body: {
        repositoryUrl: "https://github.com/Yeachan-Heo/gajae-code",
        defaultBranch: "release/2026.09",
        enabled: false,
        requirePassedCi: true,
        commentOnSelfReview: false,
      },
    },
  ]);
  expect(message.textContent).toBe("Repository added.");
  expect(resets).toBe(1);
  expect(form.elements).toEqual({
    enabled: { checked: true },
    requirePassedCi: { checked: true },
    commentOnSelfReview: { checked: true },
  });
  expect(refreshes).toBe(1);
});

test("dashboard require-passed-ci route validates and persists repository policy", async () => {
  const calls: Array<{ repositoryId: string; requirePassedCi: boolean }> = [];
  const dashboard = handler({
    repositories: {
      list: () => [],
      status: () => [],
      add: () => {},
      remove: () => false,
      setRequirePassedCi: (repositoryId, requirePassedCi) => {
        calls.push({ repositoryId, requirePassedCi });
        return "updated";
      },
    },
  });
  const request = (body: unknown) =>
    new Request("http://localhost/dashboard/api/repositories/require-passed-ci", {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const response = await dashboard(request({ repositoryId: "repo", requirePassedCi: false }));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: "updated", repositoryId: "repo", requirePassedCi: false });
  expect(calls).toEqual([{ repositoryId: "repo", requirePassedCi: false }]);
  expect((await dashboard(request({ repositoryId: "repo", requirePassedCi: false, extra: true }))).status).toBe(400);
});

test("dashboard webhook toggle is strict, same-origin, and reports convergence", async () => {
  const calls: Array<{ repositoryId: string; useWebhook: boolean }> = [];
  const dashboard = handler({
    repositories: {
      list: () => [],
      status: () => [],
      add: () => {},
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

test("dashboard concurrency save rejects blank and invalid input but sends explicit zero", async () => {
  const page = await (
    await handler()(new Request("http://localhost/dashboard", { headers: { authorization: auth } }))
  ).text();
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  if (script === undefined) throw new Error("dashboard script is missing");
  const helpersStart = script.indexOf("function say");
  const helpersEnd = script.indexOf("function busyElement", helpersStart);
  const saveStart = script.indexOf("$('save-concurrency').onclick");
  const saveEnd = script.indexOf("function selectTab", saveStart);
  if (helpersStart < 0 || helpersEnd < 0 || saveStart < 0 || saveEnd < 0)
    throw new Error("dashboard concurrency handlers are missing");
  expect(page).toContain('id="concurrency" type="number" min="0" max="32" step="1" required');

  const input = { value: "", valueAsNumber: Number.NaN };
  const button: { onclick?: () => Promise<void> } = {};
  const errors: boolean[] = [];
  const message = {
    textContent: "",
    classList: {
      toggle: (_name: string, error: boolean) => errors.push(error),
    },
  };
  const requests: Array<{ path: string; options: RequestInit }> = [];
  const refreshes: boolean[] = [];
  new Function(
    "$",
    "fetch",
    "refresh",
    `${script.slice(helpersStart, helpersEnd)};const message=$('message');${script.slice(saveStart, saveEnd)}`,
  )(
    (id: string) => (id === "concurrency" ? input : id === "save-concurrency" ? button : message),
    async (path: string, options: RequestInit) => {
      requests.push({ path, options });
      const body = JSON.parse(String(options.body)) as { value: number };
      return Response.json({ target: body.value, active: 2 });
    },
    async (force: boolean) => {
      refreshes.push(force);
    },
  );
  const save = button.onclick;
  if (save === undefined) throw new Error("dashboard concurrency save handler is missing");
  for (const [value, valueAsNumber] of [
    ["", Number.NaN],
    [" ", Number.NaN],
    ["abc", Number.NaN],
    ["1e", Number.NaN],
    ["0x10", Number.NaN],
    ["-1", -1],
    ["0.5", 0.5],
    ["33", 33],
    ["1e999", Number.POSITIVE_INFINITY],
  ] as const) {
    Object.assign(input, { value, valueAsNumber });
    await save();
    expect(message.textContent).toBe("Concurrency target must be an integer between 0 and 32.");
    expect(errors.at(-1)).toBeTrue();
    expect(requests).toEqual([]);
    expect(refreshes).toEqual([]);
  }
  Object.assign(input, { value: "0", valueAsNumber: 0 });
  await save();
  expect(requests).toEqual([
    {
      path: "/dashboard/api/concurrency",
      options: {
        credentials: "same-origin",
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value: 0 }),
      },
    },
  ]);
  expect(refreshes).toEqual([true]);
  expect(errors.at(-1)).toBeFalse();
  Object.assign(input, { value: "32", valueAsNumber: 32 });
  await save();
  expect(requests).toHaveLength(2);
  expect(requests[1]?.options.body).toBe(JSON.stringify({ value: 32 }));
  expect(refreshes).toEqual([true, true]);
});

test("dashboard refresh keeps concurrency controls compact while updating target and active count", async () => {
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
  expect(toolbar?.match(/<(label|input|button|span)\b/g)).toEqual(["<label", "<input", "<button"]);
  expect(toolbar).toContain('class="sr-only" for="concurrency"');
  expect(toolbar).toContain('id="save-concurrency" type="button">Save</button>');

  class FakeElement {
    constructor(readonly tagName = "") {}
    className = "";
    textContent = "";
    value: string | number = "";
    open = false;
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
    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null;
    }
    querySelectorAll(selector: string): FakeElement[] {
      if (selector !== "details.status-disclosure[open][data-card-key]")
        throw new Error(`Unexpected selector: ${selector}`);
      const matches: FakeElement[] = [];
      const visit = (element: FakeElement): void => {
        element.children.forEach((child) => {
          if (
            child.tagName.toUpperCase() === "DETAILS" &&
            child.className.split(/\s+/).includes("status-disclosure") &&
            child.open &&
            child.attributes.has("data-card-key")
          )
            matches.push(child);
          visit(child);
        });
      };
      visit(this);
      return matches;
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
  let concurrency = { target: 0, active: 0 };
  let failRefresh = false;
  const refresh = new Function(
    "$",
    "document",
    "state",
    "fetch",
    `${script.slice(helpersStart, helpersEnd)};const message=$('message');${script.slice(drawStart, refreshEnd)};return refresh;`,
  )(
    $,
    { createElement: (tagName: string) => new FakeElement(tagName.toUpperCase()) },
    { busy: 0, lastStatus: null, refreshPending: false, refreshSequence: 0, refreshInFlight: 0 },
    async (path: string, options: RequestInit) => {
      expect(path).toBe("/dashboard/api/status");
      expect(options.method).toBe("GET");
      if (failRefresh) throw new Error("Status unavailable");
      return Response.json({ cards: [], concurrency });
    },
  ) as () => Promise<void>;
  const message = $("message");
  await refresh();
  expect(String($("concurrency").value)).toBe("0");
  expect(message.textContent).toMatch(/^Updated /);
  message.textContent = "Priority updated";
  await refresh();
  expect(message.textContent).toMatch(/^Updated /);

  concurrency = { target: 0, active: 2 };
  await refresh();
  expect(String($("concurrency").value)).toBe("0");
  expect($("metric-active").textContent).toBe("2");
  failRefresh = true;
  await refresh();
  expect(message.textContent).toBe("Status unavailable");
  expect(message.classes.has("error")).toBeTrue();
  expect(String($("concurrency").value)).toBe("0");
  expect($("metric-active").textContent).toBe("2");

  failRefresh = false;
  concurrency = { target: 0, active: 0 };
  await refresh();
  expect($("metric-active").textContent).toBe("0");
  expect(message.classes.has("error")).toBeFalse();
  for (const active of [0, 2]) {
    concurrency = { target: 2, active };
    await refresh();
    expect(String($("concurrency").value)).toBe("2");
    expect($("metric-active").textContent).toBe(String(active));
  }
});

test("dashboard focused badge summaries defer passive refresh without becoming counted busy elements", async () => {
  const page = await (
    await handler()(new Request("http://localhost/dashboard", { headers: { authorization: auth } }))
  ).text();
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  if (script === undefined) throw new Error("dashboard script is missing");
  const busyStart = script.indexOf("function busyElement");
  const busyEnd = script.indexOf("function enterBusy", busyStart);
  if (busyStart < 0 || busyEnd < 0) throw new Error("dashboard busy-element helper is missing");
  const busyElement = new Function(`${script.slice(busyStart, busyEnd)};return busyElement;`)() as (target: {
    matches: (selector: string) => boolean;
  }) => boolean;
  const summaryTarget = { matches: (selector: string) => selector.split(",").includes("summary") };
  const inputTarget = { matches: (selector: string) => selector.split(",").includes("input") };
  expect(busyElement(summaryTarget)).toBeFalse();
  expect(busyElement(inputTarget)).toBeTrue();
  const refreshStart = script.indexOf("async function refresh");
  const refreshEnd = script.indexOf("function cancellationRequest", refreshStart);
  if (refreshStart < 0 || refreshEnd < 0) throw new Error("dashboard status refresh function is missing");
  const state = { busy: 0, refreshPending: false, refreshSequence: 0, refreshInFlight: 0 };
  const summary = {
    matches: (selector: string) => selector === "summary",
  };
  const document = { activeElement: summary as { matches: (selector: string) => boolean } | null };
  const stopDialog = { open: false };
  const dismissDialog = { open: false };
  let requests = 0;
  let draws = 0;
  const makeRefresh = new Function(
    "state",
    "document",
    "$",
    "drawCards",
    "call",
    "say",
    "message",
    `${script.slice(refreshStart, refreshEnd)};return refresh;`,
  ) as (...args: unknown[]) => (force?: boolean) => Promise<void>;
  const refresh = makeRefresh(
    state,
    document,
    (id: string) => (id === "stop-dialog" ? stopDialog : id === "dismiss-dialog" ? dismissDialog : undefined),
    () => {
      draws += 1;
      document.activeElement = null;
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
  expect(state.busy).toBe(0);

  await refresh(true);
  expect(requests).toBe(1);
  expect(draws).toBe(1);
  expect(state.busy).toBe(0);
  expect(state.refreshPending).toBeFalse();

  document.activeElement = null;
  await refresh();
  expect(requests).toBe(2);
  expect(draws).toBe(2);
  expect(state.busy).toBe(0);
});

test("dashboard refresh preserves only open badge disclosures for the same card head", async () => {
  const page = await (
    await handler()(new Request("http://localhost/dashboard", { headers: { authorization: auth } }))
  ).text();
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  if (script === undefined) throw new Error("dashboard script is missing");
  const rendererStart = script.indexOf("function renderTypedCard");
  const rendererEnd = script.indexOf("function toggleCardSort", rendererStart);
  if (rendererStart < 0 || rendererEnd < 0) throw new Error("dashboard card renderers are missing");

  class FakeElement {
    constructor(readonly tagName: string) {}
    className = "";
    textContent = "";
    title = "";
    open = false;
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
    replaceChildren(...nodes: FakeElement[]): void {
      this.childNodes.splice(0, this.childNodes.length, ...nodes);
    }
    setAttribute(name: string, value: string): void {
      this.attributes.set(name, value);
    }
    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null;
    }
    querySelectorAll(selector: string): FakeElement[] {
      if (selector !== "details.status-disclosure[open][data-card-key]")
        throw new Error(`Unexpected selector: ${selector}`);
      const matches: FakeElement[] = [];
      const visit = (element: FakeElement): void => {
        element.childNodes.forEach((child) => {
          if (
            child.tagName === "DETAILS" &&
            child.className.split(/\s+/).includes("status-disclosure") &&
            child.open &&
            child.attributes.has("data-card-key")
          )
            matches.push(child);
          visit(child);
        });
      };
      visit(this);
      return matches;
    }
  }
  const board = new FakeElement("DIV");
  const state = { cardSortDirection: "desc" };
  const renderCardBoard = new Function(
    "document",
    "$",
    "state",
    "call",
    "jsonOptions",
    "refresh",
    "say",
    "message",
    "openStop",
    "openDismiss",
    `${script.slice(rendererStart, rendererEnd)};return renderCardBoard;`,
  )(
    {
      createElement: (tagName: string) => new FakeElement(tagName.toUpperCase()),
      createElementNS: (_namespace: string, tagName: string) => new FakeElement(tagName.toUpperCase()),
    },
    (id: string) => {
      if (id === "board") return board;
      throw new Error(`Unexpected element: ${id}`);
    },
    state,
    async () => {},
    (body: unknown) => ({ method: "POST", body: JSON.stringify(body) }),
    async () => {},
    () => {},
    {},
    () => {},
    () => {},
  ) as (cards: Record<string, unknown>[]) => void;
  const card = (repositoryId: string, pullRequestNumber: number, headSha: string) => ({
    repositoryId,
    pullRequestNumber,
    pullRequestUrl: `https://github.com/acme/widget/pull/${pullRequestNumber}`,
    headSha,
    kind: "QUEUED",
    lane: "Queued",
    tag: "QUEUED",
    gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
    cancellable: false,
  });
  const original = card("repo", 7, "a".repeat(40));
  const originalKey = JSON.stringify([original.repositoryId, original.pullRequestNumber, original.headSha]);
  const badgeSelector = "details.status-disclosure[open][data-card-key]";
  renderCardBoard([original]);
  let badges = board.querySelectorAll("details.status-disclosure[open][data-card-key]");
  expect(badges).toHaveLength(0);
  const originalCard = board.childNodes.flatMap((lane) => lane.childNodes).find((node) => node.className === "card");
  const originalDisclosure = originalCard?.childNodes.find((node) => node.className === "card-meta")?.childNodes[0];
  expect(originalDisclosure?.tagName).toBe("DETAILS");
  if (!originalDisclosure) throw new Error("original card disclosure is missing");
  originalDisclosure.open = true;

  renderCardBoard([original]);
  badges = board.querySelectorAll(badgeSelector);
  expect(badges.map((badge) => badge.getAttribute("data-card-key"))).toEqual([originalKey]);
  expect(badges[0]?.open).toBeTrue();

  const changedHead = card("repo", 7, "b".repeat(40));
  const otherRepository = card("other-repo", 7, "a".repeat(40));
  const otherPullRequest = card("repo", 8, "a".repeat(40));
  renderCardBoard([changedHead, otherRepository, otherPullRequest]);
  const replacementBadges = board.querySelectorAll("details.status-disclosure[open][data-card-key]");
  expect(replacementBadges).toHaveLength(0);
  const allDisclosures = (() => {
    const found: FakeElement[] = [];
    const visit = (element: FakeElement): void => {
      element.childNodes.forEach((child) => {
        if (child.tagName === "DETAILS" && child.className.split(/\s+/).includes("status-disclosure"))
          found.push(child);
        visit(child);
      });
    };
    visit(board);
    return found;
  })();
  expect(allDisclosures.map((badge) => badge.open)).toEqual([false, false, false]);

  renderCardBoard([]);
  renderCardBoard([original]);
  const returnedCard = board.childNodes[1]?.childNodes.find((node) => node.className === "card");
  const returnedDisclosure = returnedCard?.childNodes.find((node) => node.className === "card-meta")?.childNodes[0];
  expect(returnedDisclosure?.open).toBeFalse();
});

test("dashboard DOM refresh forces mutation updates while passive polling stays deferred", async () => {
  const page = await (
    await handler()(new Request("http://localhost/dashboard", { headers: { authorization: auth } }))
  ).text();
  const scriptMatch = page.match(/<script>([\s\S]*)<\/script>/);
  if (!scriptMatch?.[1]) throw new Error("dashboard script is missing");
  const script = scriptMatch[1];
  expect(script.match(/await refresh\(true\)/g)).toHaveLength(13);
  const refreshStart = script.indexOf("async function refresh");
  const openStopStart = script.indexOf("function openStop", refreshStart);
  if (refreshStart < 0 || openStopStart < 0) throw new Error("dashboard refresh function is missing");
  const makeRefresh = new Function(
    "state",
    "document",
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
    { activeElement: null },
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
    repositories.upsertRepository({
      id: "repo",
      provider: "github",
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
      reviewConfigId: "c".repeat(64),
    });
    repositories.recordCiAndEnqueue(
      "repo",
      7,
      "a".repeat(40),
      "PASSED",
      undefined,
      reviewJobIdentity("b".repeat(40), "c".repeat(64)),
    );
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
    repositories.upsertRepository({
      id: "repo",
      provider: "github",
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
      reviewConfigId: "c".repeat(64),
    });
    repositories.recordCiAndEnqueue(
      "repo",
      7,
      "a".repeat(40),
      "PASSED",
      undefined,
      reviewJobIdentity("b".repeat(40), "c".repeat(64)),
    );
    const first = repositories.claimNextReviewJob()!;
    expect(repositories.retryReviewJob(first.id, first.claimToken!, "runtime_failure", 3)).toBeTrue();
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
      concurrency: { target: 3, active: 0 },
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
      throw new TypeError("Pull request URL is invalid: password=private");
    },
  });
  const invalidResponse = await invalid(request({ pullRequestUrl: "https://github.com/acme/widget/pull/7" }));
  expect(invalidResponse.status).toBe(400);
  expect(await invalidResponse.json()).toEqual({
    error: "Invalid review request. Use a pull request URL for an enabled repository.",
  });
  const unavailable = handler({
    submitReview: () => {
      throw new Error("token leaked from upstream");
    },
  });
  const response = await unavailable(request({ pullRequestUrl: "https://github.com/acme/widget/pull/7" }));
  expect(response.status).toBe(502);
  expect(await response.json()).toEqual({ error: "Unable to validate the review request with GitHub" });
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
      concurrency: { target: 3, active: 0 },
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
