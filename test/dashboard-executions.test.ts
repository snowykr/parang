import { expect, test } from "bun:test";
import { createDashboardHandler, type DashboardControl } from "../src/http/dashboard.js";
import type { DashboardReviewExecution } from "../src/storage/repository-types.js";
import { createDashboardApp } from "./fixtures/dashboard-app.js";
import { emptyDashboardStatus } from "./fixtures/dashboard-ui.js";

const execution: DashboardReviewExecution = {
  jobId: "job",
  repositoryId: "acme-widget",
  repositoryLabel: "acme/widget",
  pullRequestNumber: 7,
  pullRequestUrl: "https://github.com/acme/widget/pull/7",
  headSha: "a".repeat(40),
  attempt: 1,
  state: "RUNNING",
  startedAt: "2026-09-06T10:00:01.000Z",
  cancellable: true,
  summary: "Review execution is in progress.",
};

function row(overrides: Partial<DashboardReviewExecution>): DashboardReviewExecution {
  return { ...execution, ...overrides };
}

test("first failure is independent of disposition on board cards and execution history", async () => {
  const app = await createDashboardApp();
  const ready = app.preview.state.cards.find((card) => card.kind === "QUEUED" && card.gate.kind === "NONE");
  const inactive = app.preview.state.cards.find((card) => card.kind === "INACTIVE" && card.tag === "FAILED");
  if (!ready || !inactive) throw new Error("Missing board fixtures");
  const firstFailure = { stage: "source_ack", reason: "source_response_timeout" };
  app.client.drawCards({
    ...emptyDashboardStatus,
    cards: [
      { ...ready, firstFailure },
      { ...inactive, firstFailure },
    ],
  });
  const cards = [...app.document.querySelectorAll("#board .card")];
  expect(cards).toHaveLength(2);
  for (const card of cards) expect(card.textContent).toContain("First failure: source_ack · source_response_timeout");
  expect(cards.some((card) => card.textContent?.includes("Ready"))).toBeTrue();
  expect(cards.some((card) => card.textContent?.includes("FAILED"))).toBeTrue();
  app.client.drawCards({ ...emptyDashboardStatus, cards: [ready, inactive] });
  for (const card of app.document.querySelectorAll("#board .card"))
    expect(card.textContent).not.toContain("First failure:");
  expect(
    [...app.document.querySelectorAll("#board .card")]
      .find((card) => card.textContent?.includes("Ready"))
      ?.querySelector(".card-reason"),
  ).toBeNull();
  const table = app.client.renderExecutionTable([
    row({ state: "FAILED", summary: "Final failure.", firstFailure }),
    row({ jobId: "recovered", state: "COMPLETED", summary: "Review completed after a failure.", firstFailure }),
    row({ jobId: "older", state: "COMPLETED", summary: "Review completed." }),
    row({ jobId: "local", environmentId: "local", state: "FAILED", summary: "Local failure." }),
    row({ jobId: "running", state: "RUNNING", summary: "Review in progress." }),
    row({ jobId: "blocked", state: "BLOCKED", summary: "Checkout blocked." }),
    row({ jobId: "cancelled", state: "CANCELLED", summary: "Review cancelled." }),
    row({ jobId: "bounded", state: "FAILED", firstFailure: { stage: "unknown", reason: "other_failure" } }),
  ]);
  const rows = table.querySelectorAll("tbody tr");
  expect(rows[0]?.textContent).toContain("Final failure.");
  expect(rows[0]?.textContent).toContain("First failure: source_ack · source_response_timeout");
  expect(rows[1]?.textContent).toContain("Review completed after a failure.");
  expect(rows[1]?.textContent).toContain("Completed");
  expect(rows[1]?.textContent).toContain("First failure: source_ack · source_response_timeout");
  for (const row of [...rows].slice(2, 7)) expect(row.textContent).not.toContain("First failure:");
  expect(rows[7]?.textContent).toContain("First failure: unknown · other_failure");
});

test("sessions API projects only the first failure stage and reason for each attempt", async () => {
  const firstFailure = { stage: "source_ack", reason: "source_response_timeout", secret: "private" };
  const controls: DashboardControl = {
    status: () => emptyDashboardStatus,
    setPriority: () => "updated",
    cancel: async () => "cancelled",
    dismissMerged: () => "dismissed",
    sessions: { list: () => [row({ firstFailure }), row({ jobId: "older" })] },
  };
  const response = await createDashboardHandler({ controls })(new Request("http://localhost/dashboard/api/sessions"));
  expect(response.status).toBe(200);
  const sessions = await response.json();
  expect(sessions[0].firstFailure).toEqual({ stage: "source_ack", reason: "source_response_timeout" });
  expect(sessions[1].firstFailure).toBeUndefined();
  expect(JSON.stringify(sessions)).not.toContain("private");
});

test("checkout BLOCKED execution is neither failed nor cancelled and never displays a verdict", async () => {
  const app = await createDashboardApp();
  const table = app.client.renderExecutionTable([
    row({
      state: "BLOCKED",
      cancellable: false,
      summary: "Checkout policy blocked the reviewer before analysis.",
      result: {
        reviewState: "APPROVED",
        headSha: execution.headSha,
        submittedAt: execution.startedAt,
        reviewUrl: `${execution.pullRequestUrl}#pullrequestreview-42`,
      },
    }),
  ]);
  expect(table.textContent).toContain("Blocked");
  for (const text of ["Unknown state", "Cancelled", "Failed", "Approved", "Stop"])
    expect(table.textContent).not.toContain(text);
  expect(table.querySelector(".badge")?.className).toBe("badge tone-neutral");
  expect(table.querySelector("[aria-label^='Stop review']")).toBeNull();
});

test("execution table distinguishes verified verdicts, failures and missing results", async () => {
  const app = await createDashboardApp();
  const table = app.client.renderExecutionTable([
    row({
      jobId: "approved",
      pullRequestNumber: 1,
      state: "COMPLETED",
      result: {
        reviewState: "APPROVED",
        headSha: execution.headSha,
        submittedAt: execution.startedAt,
        reviewUrl: "https://github.com/acme/widget/pull/1#pullrequestreview-1",
      },
    }),
    row({
      jobId: "changes",
      pullRequestNumber: 2,
      state: "COMPLETED",
      result: {
        reviewState: "CHANGES_REQUESTED",
        headSha: execution.headSha,
        submittedAt: execution.startedAt,
        reviewUrl: "https://github.com/acme/widget/pull/2#pullrequestreview-2",
      },
    }),
    row({ jobId: "failed", pullRequestNumber: 3, state: "FAILED", outcomeCode: "review_session_stale" }),
    row({ jobId: "cancelled", pullRequestNumber: 4, state: "CANCELLED" }),
    row({
      jobId: "completed",
      pullRequestNumber: 5,
      state: "COMPLETED",
      summary: "No verdict was published.",
    }),
    row({
      jobId: "running",
      pullRequestNumber: 6,
      state: "RUNNING",
      cancellable: true,
      summary: "Review analysis is running.",
    }),
  ]);
  const text = table.textContent ?? "";
  expect(text).toContain("Approved");
  expect(text).toContain("Changes requested");
  expect(text).toContain("Failed");
  expect(text).toContain("Cancelled");
  expect(text).toContain("Completed");
  expect(text).toContain("Running");
  expect(text).toContain("No verdict was published.");
  expect(text).toContain("review_session_stale");
  expect(table.querySelector(".badge.tone-ok")?.textContent).toBe("Approved");
  expect(table.querySelector(".badge.tone-danger")?.textContent).toBe("Changes requested");
  expect(table.querySelectorAll(".badge.tone-neutral")).toHaveLength(2);
  expect(table.querySelectorAll(".badge.tone-info")).toHaveLength(1);
  expect(table.querySelectorAll("[aria-label^='Stop review']")).toHaveLength(1);
});

test("history filters by stable worker identity and includes checkout-blocked attempts", async () => {
  const app = await createDashboardApp();
  let sessions = [
    row({
      jobId: "a",
      environmentId: "worker-a",
      environmentLabel: "Builder",
      state: "BLOCKED",
      pullRequestNumber: 41,
    }),
    row({ jobId: "b", environmentId: "worker-b", environmentLabel: "Builder", pullRequestNumber: 42 }),
  ];
  app.hooks.push((path) => (path === "/dashboard/api/sessions" ? Promise.resolve(Response.json(sessions)) : undefined));
  await app.click("[data-tab=reviews]");
  await app.click("#sessions-environment-filter .ui-select-trigger");
  const option = "#sessions-environment-filter [data-value='id:worker-a']";
  expect(app.document.querySelector(option)?.textContent).toContain("Builder (worker-a)");
  await app.click(option);
  expect(app.document.querySelector("#sessions")?.textContent).toContain("#41");
  expect(app.document.querySelector("#sessions")?.textContent).not.toContain("#42");
  sessions = [{ ...sessions[0]!, environmentLabel: "Renamed worker" }, sessions[1]!];
  await app.client.refreshSessions();
  expect(app.document.querySelector("#sessions-environment-filter .ui-select-trigger")?.textContent).toContain(
    "Renamed worker",
  );
  expect(app.document.querySelector("#sessions")?.textContent).toContain("#41");
  await app.click("#sessions-clear");
  await app.click("#sessions-state-filter .ui-select-trigger");
  await app.click("#sessions-state-filter [data-value=BLOCKED]");
  expect(app.document.querySelectorAll("#sessions tbody tr")).toHaveLength(1);
  expect(app.document.querySelector("#sessions tbody .badge")?.textContent).toBe("Blocked");
});

test("a rejected history Stop preserves the visible later page", async () => {
  const app = await createDashboardApp();
  const rows = Array.from({ length: 30 }, (_, index) =>
    row({
      jobId: String(index).padStart(2, "0"),
      pullRequestNumber: 100 + index,
      state: index === 26 ? "RUNNING" : "COMPLETED",
    }),
  );
  app.hooks.push((path) => (path === "/dashboard/api/sessions" ? Promise.resolve(Response.json(rows)) : undefined));
  await app.click("[data-tab=reviews]");
  await app.click(".pagination button:last-child");
  expect(app.client.executionHistory.page).toBe(1);
  await app.click("#sessions [aria-label^='Stop review']");
  app.preview.state.failCancel = true;
  await app.click("#stop-confirm");
  expect(app.client.executionHistory.page).toBe(1);
  expect(app.document.querySelector("#sessions")?.textContent).toContain("#126");
  expect(app.document.querySelector("#review-message")?.textContent).toContain("Unable to stop");
});

test("execution rendering contains hostile text and rejects unsafe URLs and invalid dates", async () => {
  const app = await createDashboardApp();
  const table = app.client.renderExecutionTable([
    row({
      summary: "<img src=x onerror=alert(1)>",
      pullRequestUrl: "javascript:alert(1)",
      startedAt: "not-a-date",
      finishedAt: "2026-13-99T99:99:99Z",
    }),
    row({
      jobId: "credentials",
      pullRequestNumber: 8,
      pullRequestUrl: "https://user:password@github.com/acme/widget/pull/8",
      state: "COMPLETED",
      result: {
        reviewState: "APPROVED",
        headSha: execution.headSha,
        submittedAt: execution.startedAt,
        reviewUrl: "javascript:alert(2)",
      },
    }),
  ]);
  expect(table.textContent).toContain("<img src=x onerror=alert(1)>");
  expect(table.querySelector("img")).toBeNull();
  const links = [...table.querySelectorAll("a")];
  expect(links).toHaveLength(3);
  for (const link of links) expect(link.getAttribute("href")).toBeNull();
  const times = [...table.querySelectorAll("td.time")];
  expect(times[0]?.textContent).toBe("—");
  expect(times[1]?.textContent).toBe("—");
});

test("execution polling suppresses stale success and failure while preserving data on refresh errors", async () => {
  const app = await createDashboardApp();
  await app.click("[data-tab=reviews]");
  const pending: Array<ReturnType<typeof Promise.withResolvers<Response>>> = [];
  app.hooks.push((path) => {
    if (path !== "/dashboard/api/sessions") return undefined;
    const deferred = Promise.withResolvers<Response>();
    pending.push(deferred);
    return deferred.promise;
  });
  const stale = app.client.refreshSessions(true);
  const latest = app.client.refreshSessions(true);
  expect(pending).toHaveLength(2);
  pending[1]!.resolve(Response.json([row({ jobId: "latest", pullRequestNumber: 42, summary: "Latest execution." })]));
  await latest;
  pending[0]!.resolve(Response.json([row({ jobId: "stale", pullRequestNumber: 41 })]));
  await stale;
  expect(app.client.executionHistory.latest).toMatchObject([{ jobId: "latest" }]);
  expect(app.document.querySelector("#sessions")?.textContent).toContain("#42");
  expect(app.document.querySelector("#sessions")?.textContent).not.toContain("#41");

  // A stale failure also loses to a newer success without surfacing its message.
  const staleFailure = app.client.refreshSessions(true);
  const newerSuccess = app.client.refreshSessions(true);
  expect(pending).toHaveLength(4);
  pending[3]!.resolve(Response.json([row({ jobId: "latest", pullRequestNumber: 42, summary: "Latest execution." })]));
  await newerSuccess;
  pending[2]!.reject(new Error("stale session failure"));
  await staleFailure;
  expect(app.document.querySelector("#sessions-message")?.textContent).not.toContain("stale session failure");
  expect(app.document.querySelector("#sessions")?.textContent).toContain("#42");

  app.hooks.length = 0;
  app.hooks.push((path) =>
    path === "/dashboard/api/sessions" ? Promise.reject(new Error("Session read failed")) : undefined,
  );
  await app.client.refreshSessions(true).catch(() => {});
  await app.settle();
  expect(app.document.querySelector("#sessions-message")?.textContent).toContain("Displayed data may be out of date");
  expect(app.document.querySelector("#sessions")?.textContent).toContain("#42");

  app.hooks.length = 0;
  app.hooks.push((path) =>
    path === "/dashboard/api/sessions" ? Promise.resolve(Response.json({ sessions: [] })) : undefined,
  );
  await app.client.refreshSessions(true).catch(() => {});
  await app.settle();
  expect(app.document.querySelector("#sessions-message")?.textContent).toContain("Invalid review execution response");
  expect(app.document.querySelector("#sessions")?.textContent).toContain("#42");

  // Non-forced polls stay suppressed while an editor is busy or a dialog owns focus.
  app.hooks.length = 0;
  const beforeGuards = app.requests.filter((request) => request === "GET /dashboard/api/sessions").length;
  app.client.state.busy = 1;
  await app.client.refreshSessions(false);
  app.client.state.busy = 0;
  app.document.querySelector<HTMLDialogElement>("#stop-dialog")!.open = true;
  await app.client.refreshSessions(false);
  app.document.querySelector<HTMLDialogElement>("#stop-dialog")!.open = false;
  expect(app.requests.filter((request) => request === "GET /dashboard/api/sessions").length).toBe(beforeGuards);
});

test("execution polling updates focused rows and restores focus by attempt and control", async () => {
  const app = await createDashboardApp();
  await app.click("[data-tab=reviews]");
  const focusable = app.document.querySelector<HTMLElement>("[data-execution-focus]")!;
  expect(focusable).not.toBeNull();
  focusable.focus();
  const key = focusable.getAttribute("data-execution-focus");
  await app.client.refreshSessions(true);
  await app.settle();
  expect(app.document.activeElement?.getAttribute("data-execution-focus")).toBe(key);
  expect(app.document.querySelector("#sessions")?.textContent).toContain("Attempt");
});

test("execution interval refreshes only the visible Reviews tab", async () => {
  const app = await createDashboardApp();
  await app.click("[data-tab=overview]");
  const before = app.requests.length;
  app.client.pollSessions();
  await app.settle();
  expect(app.requests.length).toBe(before);
  await app.click("[data-tab=reviews]");
  app.requests.length = 0;
  app.client.pollSessions();
  await app.settle();
  expect(app.requests).toEqual(["GET /dashboard/api/sessions"]);
  const page = app.document.documentElement.innerHTML;
  expect(page).toContain("setInterval(pollSessions,5000)");
});

test("both dashboard surfaces retain the displayed cancellation identity and show stale errors", async () => {
  const app = await createDashboardApp();
  const boardStop = app.document.querySelector<HTMLButtonElement>(
    ".card-top-actions .icon-btn[aria-label^='Stop review']",
  )!;
  boardStop.click();
  await app.settle();
  expect(app.document.querySelector("#stop-dialog")?.textContent).toContain("acme/api #128");
  app.document
    .querySelector<HTMLDialogElement>("#stop-dialog")!
    .dispatchEvent(new app.window.Event("cancel", { cancelable: true }));
  await app.settle();

  await app.click("[data-tab=reviews]");
  const reviewStop = app.document.querySelector<HTMLButtonElement>("#sessions [aria-label^='Stop review']")!;
  reviewStop.click();
  await app.settle();
  expect(app.document.querySelector("#stop-dialog")?.textContent).toContain("acme/web #102");
  app.preview.state.failCancel = true;
  await app.click("#stop-confirm");
  await app.settle();
  expect(app.document.querySelector("#review-message")?.textContent).toContain(
    "Unable to stop this work: Cancellation failed upstream",
  );
  expect(app.document.querySelector("#sessions")?.textContent).toContain("acme/web #102");
});

test("execution authors stay with their identity through filtering, pagination and refresh", async () => {
  const app = await createDashboardApp();
  const direct = app.client.renderExecutionTable([row({ authorLogin: "@@<img src=x>" }), row({ jobId: "missing" })]);
  expect(direct.querySelector(".author")?.textContent).toBe("@<img src=x>");
  expect(direct.querySelector("img")).toBeNull();
  expect(direct.querySelectorAll("tbody tr")[1]?.querySelector(".author")).toBeNull();
  let sessions = Array.from({ length: 30 }, (_, index) =>
    row({
      jobId: String(index).padStart(2, "0"),
      pullRequestNumber: 100 + index,
      authorLogin: index === 26 ? " @@alice " : index === 27 ? "  " : `author-${index}`,
      state: index === 26 ? "RUNNING" : "COMPLETED",
      environmentId: "worker-a",
    }),
  );
  sessions.push(
    row({
      jobId: "other",
      repositoryId: "other",
      repositoryLabel: "other/repo",
      pullRequestNumber: 126,
      authorLogin: "bob",
      environmentId: "worker-b",
    }),
  );
  app.hooks.push((path) => (path === "/dashboard/api/sessions" ? Promise.resolve(Response.json(sessions)) : undefined));
  await app.click("[data-tab=reviews]");
  await app.click("#sessions-environment-filter .ui-select-trigger");
  await app.click("#sessions-environment-filter [data-value='id:worker-a']");
  await app.click(".pagination button:last-child");
  const identity = (number: number) =>
    [...app.document.querySelectorAll("#sessions tbody tr")].find((element) =>
      element.querySelector(".pr-link")?.textContent?.includes(`#${number}`),
    );
  const known = identity(126)!;
  expect(known.querySelector(".card-identity")?.children[0]?.textContent).toContain("acme/widget #126");
  expect(known.querySelector(".card-identity")?.children[1]?.textContent).toBe("@alice");
  expect(known.querySelector(".card-identity .author")?.nextElementSibling).toBeNull();
  expect(known.querySelector(".attempt")?.textContent).toContain("Attempt 1");
  expect(known.querySelector("[aria-label^='Stop review']")).not.toBeNull();
  expect(identity(127)?.querySelector(".author")).toBeNull();
  expect(identity(127)?.querySelector(".card-identity")?.children).toHaveLength(1);
  sessions = sessions.map((item) => (item.jobId === "26" ? { ...item, authorLogin: "renamed" } : item));
  await app.client.refreshSessions();
  expect(identity(126)?.querySelector(".author")?.textContent).toBe("@renamed");
  sessions = sessions.filter((item) => item.jobId !== "26");
  await app.client.refreshSessions();
  expect(identity(126)?.querySelector(".author")?.textContent).toBe("@renamed");
  expect(identity(126)?.querySelector<HTMLButtonElement>("[aria-label^='Stop review']")?.disabled).toBeTrue();
  await app.click("#sessions-clear");
  await app.click("#sessions-repository-filter .ui-select-trigger");
  await app.click("#sessions-repository-filter [data-value='other']");
  expect(
    [...app.document.querySelectorAll("#sessions tbody tr")]
      .find((element) => element.querySelector(".pr-link")?.textContent?.includes("other/repo #126"))
      ?.querySelector(".author")?.textContent,
  ).toBe("@bob");
});

test("execution rows name the repository by owner/name, never by the internal repository id", async () => {
  const app = await createDashboardApp();
  const table = app.client.renderExecutionTable([
    row({ repositoryId: "internal-repository-id", repositoryLabel: "acme/widget", pullRequestNumber: 9 }),
  ]);
  expect(table.textContent).toContain("acme/widget #9");
  expect(table.textContent).not.toContain("internal-repository-id");
  expect(table.querySelector("a")?.getAttribute("href")).toBe("https://github.com/acme/widget/pull/7");
});

test("execution cancellation rejects invalid attempts before dispatch", async () => {
  let calls = 0;
  const controls: DashboardControl = {
    status: () => emptyDashboardStatus,
    setPriority: () => "updated",
    cancel: async () => {
      calls++;
      return "cancelled";
    },
    dismissMerged: () => "dismissed",
  };
  const dashboard = createDashboardHandler({ controls });
  for (const body of [{ jobId: "job" }, { jobId: "job", attempt: 0 }, { jobId: "job", attempt: 1.5 }]) {
    const response = await dashboard(
      new Request("http://localhost/dashboard/api/cancel", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    expect(response.status).toBe(400);
  }
  expect(calls).toBe(0);
});

test("queued cancellation requires a separate complete queue identity and mutation guards", async () => {
  const calls: unknown[] = [];
  const controls: DashboardControl = {
    status: () => emptyDashboardStatus,
    setPriority: () => "updated",
    cancel: async () => "cancelled",
    cancelQueued: async (jobId, queuedAt, afterAttempt) => {
      calls.push({ jobId, queuedAt, afterAttempt });
      return "cancelled";
    },
    dismissMerged: () => "dismissed",
  };
  const dashboard = createDashboardHandler({ controls });
  const post = (body: unknown, origin = "http://localhost") =>
    new Request("http://localhost/dashboard/api/cancel-queued", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify(body),
    });
  expect(
    (
      await dashboard(
        post({ jobId: "job", queuedAt: "2026-01-01T00:00:00.000Z", afterAttempt: 0 }, "https://evil.example"),
      )
    ).status,
  ).toBe(403);
  for (const body of [
    { jobId: "job" },
    { jobId: "job", queuedAt: "", afterAttempt: 0 },
    { jobId: "job", queuedAt: "2026-01-01T00:00:00.000Z", afterAttempt: -1 },
  ])
    expect((await dashboard(post(body))).status).toBe(400);
  expect(calls).toEqual([]);
  expect((await dashboard(post({ jobId: "job", queuedAt: "2026-01-01T00:00:00.000Z", afterAttempt: 0 }))).status).toBe(
    200,
  );
  expect(calls).toEqual([{ jobId: "job", queuedAt: "2026-01-01T00:00:00.000Z", afterAttempt: 0 }]);
});
