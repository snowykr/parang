import { expect, test } from "bun:test";
import { createDashboardHandler, type DashboardControl } from "../src/http/dashboard.js";
import {
  type DashboardHistoryPage,
  type DashboardHistoryPoll,
  DEFAULT_DASHBOARD_HISTORY_QUERY,
} from "../src/storage/dashboard-history.js";
import type { DashboardReviewExecution } from "../src/storage/repository-types.js";
import { createDashboardApp, type DashboardApp } from "./fixtures/dashboard-app.js";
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

/** Start times inside the default 7-day window of the preview history mock, newest first by `minutes`. */
const recent = (minutes: number): string => new Date(Date.now() - minutes * 60_000).toISOString();

/** Finished attempts `00`… on PR #100…, one minute apart and newest first. */
function history(
  count: number,
  overrides: (index: number) => Partial<DashboardReviewExecution> = () => ({}),
): DashboardReviewExecution[] {
  return Array.from({ length: count }, (_, index) =>
    row({
      jobId: String(index).padStart(2, "0"),
      pullRequestNumber: 100 + index,
      state: "COMPLETED",
      cancellable: false,
      summary: "Review completed.",
      startedAt: recent(index + 1),
      ...overrides(index),
    }),
  );
}

test("Reviews keeps an explicit repository when the time window grows", async () => {
  const app = await createDashboardApp();
  useSessions(
    app,
    history(2, (index) =>
      index
        ? { repositoryId: "older", startedAt: new Date(Date.now() - 20 * 86400000).toISOString() }
        : { repositoryId: "current" },
    ),
  );
  await app.click("[data-tab=reviews]");
  await openSessionsFilter(app);
  await app.toggleFilterRepository("current", true);
  await chooseFilter(app, "period", "1y");
  await app.applyFilter();
  expect(app.client.executionHistory.query.repositoryIds).toEqual(["current"]);
  expect(sessionsText(app)).not.toContain("#101");
});

test.each([101, 95])("Reviews rejects an oversized %i-repository draft before reading", async (count) => {
  const app = await createDashboardApp();
  const ids = Array.from({ length: count + 1 }, (_, i) => "r".repeat(count === 95 ? 90 : 1) + i);
  useSessions(
    app,
    history(ids.length, (i) => ({ repositoryId: ids[i]! })),
  );
  await app.click("[data-tab=reviews]");
  await openSessionsFilter(app);
  for (const input of app.document.querySelectorAll<HTMLInputElement>(
    "#sessions-filter-dialog .filter-repository-list input",
  )) {
    if (input.value === ids[count]) continue;
    input.checked = true;
    input.dispatchEvent(new app.window.Event("change", { bubbles: true }));
  }
  const before = app.requests.length;
  await app.applyFilter();
  expect(app.requests.length).toBe(before);
  expect(app.client.executionHistory.query.repositoryIds).toEqual([]);
  expect(app.document.querySelector("#sessions-filter-dialog[open] [role=alert]")?.textContent).toContain(
    "repositories",
  );
});

/** Replaces the rows behind the preview's real page/poll history contract. */
function useSessions(app: DashboardApp, sessions: readonly DashboardReviewExecution[]): void {
  app.preview.state.sessions.splice(0, app.preview.state.sessions.length, ...sessions);
}

function replaceSession(app: DashboardApp, jobId: string, patch: Partial<DashboardReviewExecution>): void {
  const sessions = app.preview.state.sessions;
  const index = sessions.findIndex((session) => session.jobId === jobId);
  if (index < 0) throw new Error(`missing session ${jobId}`);
  sessions[index] = { ...sessions[index]!, ...patch };
}

function removeSession(app: DashboardApp, jobId: string): void {
  const sessions = app.preview.state.sessions;
  const index = sessions.findIndex((session) => session.jobId === jobId);
  if (index < 0) throw new Error(`missing session ${jobId}`);
  sessions.splice(index, 1);
}

const sessionsUrl = (path: string): URL => new URL(path, "http://localhost");
const isSessionsRead = (path: string): boolean => sessionsUrl(path).pathname === "/dashboard/api/sessions";

let issuedTokens = 0;
/** A hand-built server page for hooks that control response order; tokens are opaque to the client. */
function page(rows: DashboardReviewExecution[], overrides: Partial<DashboardHistoryPage> = {}): DashboardHistoryPage {
  issuedTokens += 1;
  return {
    kind: "page",
    pageToken: `T${String(issuedTokens).padStart(23, "0")}`,
    query: DEFAULT_DASHBOARD_HISTORY_QUERY,
    range: { period: "7d", cutoff: recent(7 * 24 * 60), anchor: recent(0) },
    total: rows.length,
    offset: 0,
    rows,
    hasPrevious: false,
    hasNext: false,
    choices: { repositories: [], environments: [], states: [], truncated: false },
    observedAt: recent(0),
    ...overrides,
  };
}

function poll(pageToken: string, rows: DashboardReviewExecution[], newResults = false): DashboardHistoryPoll {
  return {
    kind: "poll",
    pageToken,
    rows: rows.map((execution) => ({ status: "current", execution })),
    newResults,
    observedAt: recent(0),
  };
}

const sessionsText = (app: DashboardApp): string => app.document.querySelector("#sessions")?.textContent ?? "";
const sessionsMessage = (app: DashboardApp): string =>
  app.document.querySelector("#sessions-message")?.textContent ?? "";

function executionRow(app: DashboardApp, pullRequestNumber: number): Element | undefined {
  const number = new RegExp(`#${pullRequestNumber}(?!\\d)`);
  return [...app.document.querySelectorAll("#sessions tbody tr")].find((element) =>
    number.test(element.querySelector(".pr-link")?.textContent ?? ""),
  );
}

const stopButton = (app: DashboardApp, pullRequestNumber: number): HTMLButtonElement | null | undefined =>
  executionRow(app, pullRequestNumber)?.querySelector<HTMLButtonElement>("[aria-label^='Stop review']");

async function clickPage(app: DashboardApp, label: "Previous" | "Next"): Promise<void> {
  const button = [...app.document.querySelectorAll<HTMLButtonElement>("#sessions .pagination button")].find(
    (candidate) => candidate.textContent?.includes(label),
  );
  if (!button) throw new Error(`missing ${label}`);
  button.click();
  await app.settle();
}

const pageButtonDisabled = (app: DashboardApp, label: "Previous" | "Next"): boolean | undefined =>
  [...app.document.querySelectorAll<HTMLButtonElement>("#sessions .pagination button")].find((candidate) =>
    candidate.textContent?.includes(label),
  )?.disabled;

async function showLatestResults(app: DashboardApp): Promise<void> {
  const button = app.document.querySelector<HTMLButtonElement>("#sessions-message button");
  if (button?.textContent !== "Show latest results") throw new Error("missing Show latest results");
  button.click();
  await app.settle();
}

/** Opens the Reviews filter dialog; Apply/Cancel/Escape and repository rows use the shared fixture helpers. */
const openSessionsFilter = (app: DashboardApp): Promise<void> => app.click("#sessions-filter-trigger");

/** A Reviews-only radio field (period, state, environment, page-size) in the open filter dialog. */
const filterChoice = (app: DashboardApp, field: string, value: string): HTMLInputElement | null =>
  [
    ...app.document.querySelectorAll<HTMLInputElement>(
      `#sessions-filter-dialog[open] input[name='sessions-filter-${field}']`,
    ),
  ].find((input) => input.value === value) ?? null;

async function chooseFilter(app: DashboardApp, field: string, value: string): Promise<void> {
  const input = filterChoice(app, field, value);
  if (!input) throw new Error(`missing ${field} filter ${value}`);
  input.checked = true;
  input.dispatchEvent(new app.window.Event("change", { bubbles: true }));
  await app.settle();
}

const filterLabels = (app: DashboardApp, field: string): string[] =>
  [...app.document.querySelectorAll(`#sessions-filter-dialog[open] input[name='sessions-filter-${field}']`)].map(
    (input) => input.closest("label")?.textContent ?? "",
  );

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
  expect(cards.some((card) => card.textContent?.includes("Failed"))).toBeTrue();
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
    sessions: {
      history: (request) => {
        const rows = [row({ firstFailure }), row({ jobId: "older" })];
        return request.kind === "poll" ? poll(request.pageToken, rows) : page(rows, { pageToken: "F".repeat(24) });
      },
    },
  };
  const dashboard = createDashboardHandler({ controls });
  const response = await dashboard(new Request("http://localhost/dashboard/api/sessions"));
  expect(response.status).toBe(200);
  const fresh = await response.json();
  expect(fresh.rows[0].firstFailure).toEqual({ stage: "source_ack", reason: "source_response_timeout" });
  expect(fresh.rows[1].firstFailure).toBeUndefined();
  expect(JSON.stringify(fresh)).not.toContain("private");
  const polled = await dashboard(new Request(`http://localhost/dashboard/api/sessions?pageToken=${"F".repeat(24)}`));
  expect(polled.status).toBe(200);
  const projected = await polled.json();
  expect(projected.rows[0].execution.firstFailure).toEqual({ stage: "source_ack", reason: "source_response_timeout" });
  expect(projected.rows[1].execution.firstFailure).toBeUndefined();
  expect(JSON.stringify(projected)).not.toContain("private");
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
  useSessions(app, [
    row({
      jobId: "a",
      environmentId: "worker-a",
      environmentLabel: "Builder",
      state: "BLOCKED",
      cancellable: false,
      pullRequestNumber: 41,
      startedAt: recent(1),
    }),
    row({
      jobId: "b",
      environmentId: "worker-b",
      environmentLabel: "Builder",
      pullRequestNumber: 42,
      startedAt: recent(2),
    }),
  ]);
  await app.click("[data-tab=reviews]");
  await openSessionsFilter(app);
  expect(filterChoice(app, "environment", "id:worker-a")?.closest("label")?.textContent).toBe("Builder (worker-a)");
  expect(filterChoice(app, "environment", "id:worker-b")?.closest("label")?.textContent).toBe("Builder (worker-b)");
  await chooseFilter(app, "environment", "id:worker-a");
  await app.applyFilter();
  expect(sessionsText(app)).toContain("#41");
  expect(sessionsText(app)).not.toContain("#42");
  // A poll re-projects the displayed attempt; the next fresh window renames the choice.
  replaceSession(app, "a", { environmentLabel: "Renamed worker" });
  await app.client.refreshSessions();
  expect(executionRow(app, 41)?.querySelector(".attempt")?.textContent).toBe("Attempt 1 · Renamed worker");
  await app.click("#refresh-sessions");
  await openSessionsFilter(app);
  const renamed = filterChoice(app, "environment", "id:worker-a");
  expect(renamed?.checked).toBeTrue();
  expect(renamed?.closest("label")?.textContent).toBe("Renamed worker");
  expect(sessionsText(app)).toContain("#41");
  await app.click("#sessions-filter-dialog .filter-reset");
  expect(filterChoice(app, "environment", "")?.checked).toBeTrue();
  await chooseFilter(app, "state", "BLOCKED");
  await app.applyFilter();
  expect(app.client.executionHistory.query).toMatchObject({ state: "BLOCKED", environment: "" });
  expect(app.document.querySelectorAll("#sessions tbody tr")).toHaveLength(1);
  expect(app.document.querySelector("#sessions tbody .badge")?.textContent).toBe("Blocked");
});

test("a rejected history Stop preserves the visible later page", async () => {
  const app = await createDashboardApp();
  useSessions(
    app,
    history(60, (index) => (index === 56 ? { state: "RUNNING", cancellable: true } : {})),
  );
  await app.click("[data-tab=reviews]");
  expect(app.client.executionHistory.page?.offset).toBe(0);
  await app.click(".pagination button:last-child");
  const later = app.client.executionHistory.page;
  expect(later?.offset).toBe(50);
  await app.click("#sessions [aria-label^='Stop review']");
  app.preview.state.failCancel = true;
  await app.click("#stop-confirm");
  expect(app.preview.state.writes).toContain("cancel:56:1");
  // The follow-up read polls the displayed handle instead of starting a new window on page one.
  expect(app.client.executionHistory.page).toEqual(later);
  expect(app.document.querySelector("#sessions")?.textContent).toContain("#156");
  expect(stopButton(app, 156)?.disabled).toBeFalse();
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
    if (!isSessionsRead(path)) return undefined;
    const deferred = Promise.withResolvers<Response>();
    pending.push(deferred);
    return deferred.promise;
  });
  const latestRow = row({ jobId: "latest", pullRequestNumber: 42, summary: "Latest execution." });
  const stale = app.client.refreshSessions(true);
  const latest = app.client.refreshSessions(true);
  expect(pending).toHaveLength(2);
  pending[1]!.resolve(Response.json(page([latestRow])));
  await latest;
  pending[0]!.resolve(Response.json(page([row({ jobId: "stale", pullRequestNumber: 41 })])));
  await stale;
  expect(app.client.executionHistory.rows).toMatchObject([{ jobId: "latest" }]);
  expect(app.document.querySelector("#sessions")?.textContent).toContain("#42");
  expect(app.document.querySelector("#sessions")?.textContent).not.toContain("#41");

  // A stale failure also loses to a newer success without surfacing its message.
  const staleFailure = app.client.refreshSessions(true);
  const newerSuccess = app.client.refreshSessions(true);
  expect(pending).toHaveLength(4);
  pending[3]!.resolve(Response.json(page([latestRow])));
  await newerSuccess;
  pending[2]!.reject(new Error("stale session failure"));
  await staleFailure;
  expect(app.document.querySelector("#sessions-message")?.textContent).not.toContain("stale session failure");
  expect(app.document.querySelector("#sessions")?.textContent).toContain("#42");

  app.hooks.length = 0;
  app.hooks.push((path) => (isSessionsRead(path) ? Promise.reject(new Error("Session read failed")) : undefined));
  await app.client.refreshSessions(true).catch(() => {});
  await app.settle();
  expect(app.document.querySelector("#sessions-message")?.textContent).toContain("Displayed data may be out of date");
  expect(app.document.querySelector("#sessions")?.textContent).toContain("#42");

  // Neither an unknown body nor the obsolete bare attempt list is a page.
  for (const body of [{ sessions: [] }, [latestRow]]) {
    app.hooks.length = 0;
    app.hooks.push((path) => (isSessionsRead(path) ? Promise.resolve(Response.json(body)) : undefined));
    await app.client.refreshSessions(true).catch(() => {});
    await app.settle();
    expect(app.document.querySelector("#sessions-message")?.textContent).toContain("Invalid review execution response");
    expect(app.document.querySelector("#sessions")?.textContent).toContain("#42");
  }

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
  // A passive poll that changes the focused attempt re-renders the table and restores the same control.
  const [first] = app.client.executionHistory.rows;
  replaceSession(app, first!.jobId, { summary: "Polled summary." });
  await app.client.refreshSessions();
  await app.settle();
  expect(app.document.querySelector("#sessions")?.textContent).toContain("Polled summary.");
  expect(app.document.activeElement?.getAttribute("data-execution-focus")).toBe(key);
});

test("execution interval refreshes only the visible Reviews tab", async () => {
  const app = await createDashboardApp();
  await app.click("[data-tab=overview]");
  const before = app.requests.length;
  app.client.pollSessions();
  await app.settle();
  expect(app.requests.length).toBe(before);
  await app.click("[data-tab=reviews]");
  const reads: string[] = [];
  app.hooks.push((path) => {
    if (isSessionsRead(path)) reads.push(path);
    return undefined;
  });
  app.requests.length = 0;
  app.client.pollSessions();
  await app.settle();
  expect(app.requests).toEqual(["GET /dashboard/api/sessions"]);
  // The interval polls the displayed page handle rather than starting a new window.
  expect([...sessionsUrl(reads[0]!).searchParams]).toEqual([
    ["pageToken", app.client.executionHistory.page!.pageToken],
  ]);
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
  expect(app.preview.state.writes).toContain("cancel:job-history-003:3");
  expect(app.document.querySelector("#sessions")?.textContent).toContain("acme/web #102");
});

test("execution authors stay with their identity through filtering, pagination and refresh", async () => {
  const app = await createDashboardApp();
  const direct = app.client.renderExecutionTable([row({ authorLogin: "@@<img src=x>" }), row({ jobId: "missing" })]);
  expect(direct.querySelector(".author")?.textContent).toBe("@<img src=x>");
  expect(direct.querySelector("img")).toBeNull();
  expect(direct.querySelectorAll("tbody tr")[1]?.querySelector(".author")).toBeNull();
  useSessions(app, [
    ...history(60, (index) => ({
      authorLogin: index === 56 ? " @@alice " : index === 57 ? "  " : `author-${index}`,
      environmentId: "worker-a",
      ...(index === 56 ? { state: "RUNNING" as const, cancellable: true } : {}),
    })),
    row({
      jobId: "other",
      repositoryId: "other",
      repositoryLabel: "other/repo",
      pullRequestNumber: 156,
      authorLogin: "bob",
      environmentId: "worker-b",
      state: "COMPLETED",
      cancellable: false,
      startedAt: recent(30),
    }),
  ]);
  await app.click("[data-tab=reviews]");
  await openSessionsFilter(app);
  await chooseFilter(app, "environment", "id:worker-a");
  await app.applyFilter();
  await app.click(".pagination button:last-child");
  expect(app.client.executionHistory.page?.offset).toBe(50);
  const identity = (number: number) => executionRow(app, number);
  const known = identity(156)!;
  expect(known.querySelector(".card-identity")?.children[0]?.textContent).toContain("acme/widget #156");
  expect(known.querySelector(".card-identity")?.children[1]?.textContent).toBe("@alice");
  expect(known.querySelector(".card-identity .author")?.nextElementSibling).toBeNull();
  expect(known.querySelector(".attempt")?.textContent).toContain("Attempt 1");
  expect(known.querySelector("[aria-label^='Stop review']")).not.toBeNull();
  expect(identity(157)?.querySelector(".author")).toBeNull();
  expect(identity(157)?.querySelector(".card-identity")?.children).toHaveLength(1);
  replaceSession(app, "56", { authorLogin: "renamed" });
  await app.client.refreshSessions();
  expect(identity(156)?.querySelector(".author")?.textContent).toBe("@renamed");
  removeSession(app, "56");
  await app.client.refreshSessions();
  expect(app.client.executionHistory.page?.offset).toBe(50);
  expect(identity(156)?.querySelector(".author")?.textContent).toBe("@renamed");
  expect(identity(156)?.textContent).toContain("No longer available · read-only");
  expect(identity(156)?.querySelector<HTMLButtonElement>("[aria-label^='Stop review']")?.disabled).toBeTrue();
  await openSessionsFilter(app);
  await app.click("#sessions-filter-dialog .filter-reset");
  await app.toggleFilterRepository("other", true);
  await app.applyFilter();
  expect(app.client.executionHistory.query).toMatchObject({ repositoryIds: ["other"], environment: "" });
  expect(
    [...app.document.querySelectorAll("#sessions tbody tr")]
      .find((element) => element.querySelector(".pr-link")?.textContent?.includes("other/repo #156"))
      ?.querySelector(".author")?.textContent,
  ).toBe("@bob");
});

test("stale page and poll reads never replace the page the operator navigated to", async () => {
  const app = await createDashboardApp();
  const first = row({ jobId: "first", pullRequestNumber: 301, state: "COMPLETED", cancellable: false });
  const second = row({ jobId: "second", pullRequestNumber: 302, state: "COMPLETED", cancellable: false });
  const pageOne = page([first], { total: 2, hasNext: true });
  const pageTwo = page([second], { total: 2, offset: 1, hasPrevious: true });
  const pending: Array<{ params: URLSearchParams; response: ReturnType<typeof Promise.withResolvers<Response>> }> = [];
  app.hooks.push((path) => {
    if (!isSessionsRead(path)) return undefined;
    const response = Promise.withResolvers<Response>();
    pending.push({ params: sessionsUrl(path).searchParams, response });
    return response.promise;
  });
  await app.click("[data-tab=reviews]");
  expect(pending).toHaveLength(1);
  expect(pending[0]!.params.has("pageToken")).toBeFalse();
  pending[0]!.response.resolve(Response.json(pageOne));
  await app.settle();
  expect(sessionsText(app)).toContain("#301");

  // A passive poll is in flight when the operator moves to the next page.
  const passive = app.client.refreshSessions();
  expect(pending).toHaveLength(2);
  expect([...pending[1]!.params]).toEqual([["pageToken", pageOne.pageToken]]);
  await clickPage(app, "Next");
  expect(pending).toHaveLength(3);
  expect([...pending[2]!.params]).toEqual([
    ["pageToken", pageOne.pageToken],
    ["direction", "next"],
  ]);
  // While that browse is pending, neither a passive poll nor a second browse starts another read.
  await app.client.refreshSessions();
  await clickPage(app, "Next");
  expect(pending).toHaveLength(3);
  pending[2]!.response.resolve(Response.json(pageTwo));
  await app.settle();
  pending[1]!.response.resolve(Response.json(poll(pageOne.pageToken, [{ ...first, summary: "Stale poll." }], true)));
  await passive;
  await app.settle();
  expect(app.client.executionHistory.page?.pageToken).toBe(pageTwo.pageToken);
  expect(app.client.executionHistory.page?.offset).toBe(1);
  expect(app.client.executionHistory.rows).toMatchObject([{ jobId: "second" }]);
  expect(sessionsText(app)).toContain("#302");
  expect(sessionsText(app)).not.toContain("#301");
  expect(sessionsText(app)).not.toContain("Stale poll.");
  expect(app.client.executionHistory.notice).toBe("");
  expect(sessionsMessage(app)).not.toContain("New results are available.");

  // Polls must cover exactly the displayed handle and attempts, otherwise nothing is replaced.
  for (const stale of [
    poll(pageOne.pageToken, [second]),
    poll(pageTwo.pageToken, [first]),
    poll(pageTwo.pageToken, [second, first]),
  ]) {
    const polling = app.client.refreshSessions();
    expect([...pending.at(-1)!.params]).toEqual([["pageToken", pageTwo.pageToken]]);
    pending.at(-1)!.response.resolve(Response.json(stale));
    await polling;
    await app.settle();
    expect(sessionsMessage(app)).toContain("Invalid review execution response");
    expect(app.client.executionHistory.rows).toMatchObject([{ jobId: "second" }]);
    expect(sessionsText(app)).toContain("#302");
  }
  const polling = app.client.refreshSessions();
  pending.at(-1)!.response.resolve(Response.json(poll(pageTwo.pageToken, [{ ...second, summary: "Fresh poll." }])));
  await polling;
  await app.settle();
  expect(sessionsText(app)).toContain("Fresh poll.");
  expect(sessionsMessage(app)).toBe("");
  expect(app.client.executionHistory.page?.pageToken).toBe(pageTwo.pageToken);
});

test("Stop authority follows the displayed attempt across pages, filters and expiry", async () => {
  const app = await createDashboardApp();
  useSessions(
    app,
    history(60, (index) => ({
      environmentId: "worker-a",
      environmentLabel: "Builder A",
      ...(index === 3 || index === 4 || index === 55
        ? { state: "RUNNING" as const, cancellable: true, summary: "Review analysis is running." }
        : {}),
      ...(index === 55 ? { attempt: 2 } : {}),
    })),
  );
  const cancels: unknown[] = [];
  let nextRead: "fail" | "expire" | null = null;
  const reads: URLSearchParams[] = [];
  app.hooks.push((path, init) => {
    if (path === "/dashboard/api/cancel") {
      const body = JSON.parse(String(init.body)) as { jobId: string; attempt: number };
      cancels.push(body);
      replaceSession(app, body.jobId, {
        state: "CANCELLED",
        cancellable: false,
        summary: "Cancelled by the operator.",
      });
      return Promise.resolve(Response.json({ status: "cancelled", jobId: body.jobId }));
    }
    if (!isSessionsRead(path)) return undefined;
    reads.push(sessionsUrl(path).searchParams);
    const outcome = nextRead;
    nextRead = null;
    if (outcome === "fail")
      return Promise.resolve(Response.json({ error: "History storage is busy." }, { status: 503 }));
    if (outcome === "expire")
      return Promise.resolve(
        Response.json({ error: "history page expired; start a fresh query", code: "page_expired" }, { status: 409 }),
      );
    return undefined;
  });
  await app.click("[data-tab=reviews]");
  expect(stopButton(app, 103)?.disabled).toBeFalse();
  expect(stopButton(app, 104)?.disabled).toBeFalse();
  expect(stopButton(app, 155)).toBeUndefined();

  // Stop on a later page targets that page's attempt and keeps the operator on it.
  await clickPage(app, "Next");
  const later = app.client.executionHistory.page!;
  expect(later.offset).toBe(50);
  expect(executionRow(app, 103)).toBeUndefined();
  stopButton(app, 155)!.click();
  await app.settle();
  expect(app.document.querySelector("#stop-dialog")?.textContent).toContain("acme/widget #155");
  await app.click("#stop-confirm");
  expect(cancels).toEqual([{ jobId: "55", attempt: 2 }]);
  expect(app.client.executionHistory.page).toEqual(later);
  expect(executionRow(app, 155)?.querySelector(".badge")?.textContent).toBe("Cancelled");
  expect(stopButton(app, 155)).toBeNull();
  await clickPage(app, "Previous");
  expect(app.client.executionHistory.page?.offset).toBe(0);
  expect(stopButton(app, 103)?.disabled).toBeFalse();
  expect(cancels).toHaveLength(1);

  // Rows of the previous filters stay visible after a failed Apply but cannot stop or browse.
  nextRead = "fail";
  await openSessionsFilter(app);
  await chooseFilter(app, "state", "RUNNING");
  await chooseFilter(app, "environment", "id:worker-a");
  await app.applyFilter();
  expect(reads.at(-1)?.get("state")).toBe("RUNNING");
  expect(sessionsMessage(app)).toContain("Unable to refresh review executions.");
  expect(executionRow(app, 103)?.textContent).toContain("From previous filters · read-only");
  expect(stopButton(app, 103)?.disabled).toBeTrue();
  stopButton(app, 104)!.click();
  await app.settle();
  expect(app.document.querySelector<HTMLDialogElement>("#stop-dialog")?.open).toBeFalse();
  const readsBeforeBrowse = reads.length;
  await clickPage(app, "Next");
  expect(reads).toHaveLength(readsBeforeBrowse);
  expect(app.client.executionHistory.page?.offset).toBe(0);

  // The next passive refresh retries the applied query and restores Stop for its rows.
  await app.client.refreshSessions();
  expect(reads.at(-1)?.get("state")).toBe("RUNNING");
  expect(reads.at(-1)?.has("pageToken")).toBeFalse();
  expect(app.document.querySelectorAll("#sessions tbody tr")).toHaveLength(2);
  expect(stopButton(app, 103)?.disabled).toBeFalse();
  expect(stopButton(app, 104)?.disabled).toBeFalse();

  // An attempt that leaves the applied filters stays visible without Stop authority.
  replaceSession(app, "03", { environmentId: "worker-b", environmentLabel: "Builder B" });
  await app.client.refreshSessions();
  expect(executionRow(app, 103)?.textContent).toContain("No longer matches these filters · read-only");
  expect(stopButton(app, 103)?.disabled).toBeTrue();
  expect(stopButton(app, 104)?.disabled).toBeFalse();

  // An expired page is read-only until a fresh window replaces it.
  nextRead = "expire";
  await app.client.refreshSessions();
  expect(sessionsMessage(app)).toContain("These results expired and are no longer refreshed.");
  expect(executionRow(app, 104)?.textContent).toContain("Results expired · read-only");
  expect(stopButton(app, 104)?.disabled).toBeTrue();
  await app.client.refreshSessions();
  expect(reads.at(-1)?.has("pageToken")).toBeFalse();
  expect(app.document.querySelectorAll("#sessions tbody tr")).toHaveLength(1);
  expect(stopButton(app, 104)?.disabled).toBeFalse();
  expect(sessionsMessage(app)).toBe("");
  expect(cancels).toHaveLength(1);
});

test("the Reviews filter dialog edits a draft and applies it as one fresh query", async () => {
  const app = await createDashboardApp();
  useSessions(app, [
    row({
      jobId: "a",
      environmentId: "worker-a",
      environmentLabel: "Builder A",
      state: "FAILED",
      cancellable: false,
      pullRequestNumber: 201,
      startedAt: recent(5),
    }),
    row({
      jobId: "b",
      repositoryId: "other",
      repositoryLabel: "other/repo",
      environmentId: "worker-b",
      environmentLabel: "Builder B",
      state: "COMPLETED",
      cancellable: false,
      pullRequestNumber: 202,
      startedAt: recent(10),
    }),
    row({ jobId: "c", pullRequestNumber: 203, startedAt: recent(180) }),
  ]);
  const reads: URLSearchParams[] = [];
  app.hooks.push((path) => {
    if (isSessionsRead(path)) reads.push(sessionsUrl(path).searchParams);
    return undefined;
  });
  const defaults = { repositoryIds: [], state: "", environment: "", period: "7d", pageSize: 50, order: "newest" };
  await app.click("[data-tab=reviews]");
  expect(reads.map((params) => params.toString())).toEqual(["period=7d&pageSize=50&order=newest"]);
  expect(app.document.querySelector("#sessions-scope")?.textContent).toBe("Last 7 days · Local time");
  const trigger = app.document.querySelector<HTMLButtonElement>("#sessions-filter-trigger")!;
  expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
  expect(trigger.dataset.active).toBe("false");

  await openSessionsFilter(app);
  expect(app.document.querySelector("#sessions-filter-dialog")?.hasAttribute("open")).toBeTrue();
  expect(filterChoice(app, "period", "7d")?.checked).toBeTrue();
  expect(filterChoice(app, "state", "")?.checked).toBeTrue();
  expect(filterChoice(app, "environment", "")?.checked).toBeTrue();
  expect(filterChoice(app, "page-size", "50")?.checked).toBeTrue();
  expect(filterLabels(app, "period")).toEqual(["Last hour", "Last day", "Last 7 days", "Last month", "Last year"]);
  expect(filterLabels(app, "page-size")).toEqual(["50", "100", "200"]);
  expect(filterLabels(app, "environment")).toEqual([
    "All environments",
    "Builder A",
    "Builder B",
    "Unknown environment",
  ]);
  expect(app.filterRepositoryRows()).toEqual([
    { id: "acme-widget", label: "acme/widget", checked: false },
    { id: "other", label: "other/repo", checked: false },
  ]);
  expect(app.document.querySelector("#sessions-sort-toggle")?.getAttribute("aria-pressed")).toBe("false");

  // Cancel and Escape discard every draft edit without reading.
  await chooseFilter(app, "period", "1d");
  await chooseFilter(app, "state", "FAILED");
  await chooseFilter(app, "page-size", "100");
  await app.click("#sessions-sort-toggle");
  expect(app.document.querySelector("#sessions-sort-toggle")?.getAttribute("aria-pressed")).toBe("true");
  await app.toggleFilterRepository("acme-widget", true);
  await app.cancelFilter();
  expect(app.document.querySelector("#sessions-filter-dialog")?.hasAttribute("open")).toBeFalse();
  expect(reads).toHaveLength(1);
  expect(app.client.executionHistory.query).toEqual(defaults);
  await openSessionsFilter(app);
  expect(filterChoice(app, "period", "7d")?.checked).toBeTrue();
  expect(filterChoice(app, "period", "1d")?.checked).toBeFalse();
  expect(filterChoice(app, "state", "")?.checked).toBeTrue();
  expect(app.filterRepositoryRows().every((repository) => !repository.checked)).toBeTrue();
  expect(app.document.querySelector("#sessions-sort-toggle")?.getAttribute("aria-pressed")).toBe("false");
  await chooseFilter(app, "state", "FAILED");
  await app.escapeFilter();
  expect(app.document.querySelector("#sessions-filter-dialog")?.hasAttribute("open")).toBeFalse();
  expect(reads).toHaveLength(1);
  expect(app.client.executionHistory.query).toEqual(defaults);

  // Apply commits the whole draft as exactly one fresh read.
  await openSessionsFilter(app);
  await chooseFilter(app, "period", "1d");
  await chooseFilter(app, "state", "FAILED");
  await chooseFilter(app, "environment", "id:worker-a");
  await chooseFilter(app, "page-size", "100");
  await app.click("#sessions-sort-toggle");
  await app.toggleFilterRepository("acme-widget", true);
  await app.applyFilter();
  expect(reads).toHaveLength(2);
  expect(reads[1]!.toString()).toBe(
    "period=1d&pageSize=100&order=oldest&repositoryId=acme-widget&state=FAILED&environmentId=worker-a",
  );
  expect(app.client.executionHistory.query).toEqual({
    repositoryIds: ["acme-widget"],
    state: "FAILED",
    environment: "id:worker-a",
    period: "1d",
    pageSize: 100,
    order: "oldest",
  });
  expect(app.document.querySelector("#sessions-scope")?.textContent).toBe("Last day · Local time");
  expect(trigger.dataset.active).toBe("true");
  expect(app.document.querySelectorAll("#sessions tbody tr")).toHaveLength(1);
  expect(sessionsText(app)).toContain("#201");

  // Reopening shows the applied query; Reset only replaces the draft.
  await openSessionsFilter(app);
  expect(filterChoice(app, "period", "1d")?.checked).toBeTrue();
  expect(filterChoice(app, "environment", "id:worker-a")?.checked).toBeTrue();
  expect(filterChoice(app, "page-size", "100")?.checked).toBeTrue();
  expect(app.document.querySelector("#sessions-sort-toggle")?.getAttribute("aria-pressed")).toBe("true");
  expect(app.filterRepositoryRows().find((repository) => repository.id === "acme-widget")?.checked).toBeTrue();
  await app.click("#sessions-filter-dialog .filter-reset");
  expect(filterChoice(app, "period", "7d")?.checked).toBeTrue();
  expect(filterChoice(app, "environment", "")?.checked).toBeTrue();
  expect(filterChoice(app, "page-size", "50")?.checked).toBeTrue();
  expect(app.document.querySelector("#sessions-sort-toggle")?.getAttribute("aria-pressed")).toBe("false");
  expect(app.filterRepositoryRows().every((repository) => !repository.checked)).toBeTrue();
  expect(reads).toHaveLength(2);
  expect(app.client.executionHistory.query.period).toBe("1d");
  await chooseFilter(app, "environment", "unknown");
  await app.applyFilter();
  expect(reads[2]!.toString()).toBe("period=7d&pageSize=50&order=newest&unknownEnvironment=true");
  expect(trigger.dataset.active).toBe("false");
  expect(app.document.querySelectorAll("#sessions tbody tr")).toHaveLength(1);
  expect(sessionsText(app)).toContain("#203");

  // A selected environment without matches keeps its row and last known name.
  await openSessionsFilter(app);
  await chooseFilter(app, "environment", "id:worker-b");
  await app.applyFilter();
  expect(sessionsText(app)).toContain("#202");
  removeSession(app, "b");
  await app.click("#refresh-sessions");
  expect(sessionsMessage(app)).toContain("No review executions match these filters.");
  await openSessionsFilter(app);
  const missing = filterChoice(app, "environment", "id:worker-b");
  expect(missing?.checked).toBeTrue();
  expect(missing?.closest("label")?.textContent).toBe("Builder B");
  await app.cancelFilter();
  expect(reads).toHaveLength(5);
});

test("a failed history refresh keeps the displayed page and the next read recovers", async () => {
  const app = await createDashboardApp();
  useSessions(
    app,
    history(60, (index) => (index === 52 ? { state: "RUNNING", cancellable: true } : {})),
  );
  await app.click("[data-tab=reviews]");
  await clickPage(app, "Next");
  const later = app.client.executionHistory.page!;
  expect(later.offset).toBe(50);
  let failures = 0;
  const reads: URLSearchParams[] = [];
  app.hooks.push((path) => {
    if (!isSessionsRead(path)) return undefined;
    reads.push(sessionsUrl(path).searchParams);
    if (failures === 0) return undefined;
    failures -= 1;
    return Promise.resolve(Response.json({ error: "History storage is busy." }, { status: 503 }));
  });
  const failedMessage =
    "Unable to refresh review executions. Displayed data may be out of date. History storage is busy.";
  const messageIsError = () => app.document.querySelector("#sessions-message")?.classList.contains("error");

  // A failed passive poll keeps the later page and its Stop authority.
  failures = 1;
  await app.client.refreshSessions();
  expect([...reads.at(-1)!]).toEqual([["pageToken", later.pageToken]]);
  expect(sessionsMessage(app)).toContain(failedMessage);
  expect(messageIsError()).toBeTrue();
  expect(app.client.executionHistory.page).toEqual(later);
  expect(sessionsText(app)).toContain("#152");
  expect(stopButton(app, 152)?.disabled).toBeFalse();
  await app.client.refreshSessions();
  expect([...reads.at(-1)!]).toEqual([["pageToken", later.pageToken]]);
  expect(sessionsMessage(app)).toBe("");
  expect(messageIsError()).toBeFalse();

  // A failed explicit Refresh does not jump to page one or drop the displayed rows.
  failures = 1;
  await app.click("#refresh-sessions");
  expect(reads.at(-1)?.has("pageToken")).toBeFalse();
  expect(sessionsMessage(app)).toContain(failedMessage);
  expect(app.client.executionHistory.page).toEqual(later);
  expect(stopButton(app, 152)?.disabled).toBeFalse();
  expect(app.client.executionHistory.fresh).toBeFalse();
  await app.client.refreshSessions();
  expect(reads.at(-1)?.get("pageToken")).toBe(later.pageToken);
  expect(sessionsMessage(app)).toBe("");

  // A failed Apply keeps retrying the applied query on passive refreshes, never polling the old page.
  failures = 2;
  await openSessionsFilter(app);
  await chooseFilter(app, "state", "RUNNING");
  await app.applyFilter();
  expect(reads.at(-1)?.get("state")).toBe("RUNNING");
  expect(sessionsMessage(app)).toContain(failedMessage);
  expect(app.client.executionHistory.fresh).toBeTrue();
  expect(executionRow(app, 152)?.textContent).toContain("From previous filters · read-only");
  expect(stopButton(app, 152)?.disabled).toBeTrue();
  await app.client.refreshSessions();
  expect(reads.at(-1)?.get("state")).toBe("RUNNING");
  expect(reads.at(-1)?.has("pageToken")).toBeFalse();
  expect(sessionsMessage(app)).toContain(failedMessage);
  await app.client.refreshSessions();
  expect(app.client.executionHistory.fresh).toBeFalse();
  expect(app.client.executionHistory.page?.offset).toBe(0);
  expect(app.document.querySelectorAll("#sessions tbody tr")).toHaveLength(1);
  expect(stopButton(app, 152)?.disabled).toBeFalse();
  expect(sessionsMessage(app)).toBe("");
});

/**
 * #336: #103 is a cancellable RUNNING row of the displayed query when Apply switches the
 * applied query to COMPLETED; the fresh read for the applied query is held until the test settles it.
 */
async function applyCompletedWhileReadIsHeld(app: DashboardApp) {
  useSessions(
    app,
    history(10, (index) =>
      index === 3 ? { state: "RUNNING", cancellable: true, summary: "Review analysis is running." } : {},
    ),
  );
  const cancels: unknown[] = [];
  const held: Array<{ params: URLSearchParams; response: ReturnType<typeof Promise.withResolvers<Response>> }> = [];
  let hold = false;
  app.hooks.push((path, init) => {
    if (path === "/dashboard/api/cancel") {
      const body = JSON.parse(String(init.body)) as { jobId: string; attempt: number };
      cancels.push(body);
      return Promise.resolve(Response.json({ status: "cancelled", jobId: body.jobId }));
    }
    if (!hold || !isSessionsRead(path)) return undefined;
    const response = Promise.withResolvers<Response>();
    held.push({ params: sessionsUrl(path).searchParams, response });
    return response.promise;
  });
  await app.click("[data-tab=reviews]");
  expect(stopButton(app, 103)?.disabled).toBeFalse();

  hold = true;
  await openSessionsFilter(app);
  await chooseFilter(app, "state", "COMPLETED");
  await app.applyFilter();
  expect(held).toHaveLength(1);
  expect(held[0]!.params.get("state")).toBe("COMPLETED");
  expect(held[0]!.params.has("pageToken")).toBeFalse();
  expect(app.client.executionHistory.query.state).toBe("COMPLETED");
  // The old RUNNING row is still displayed, but it belongs to the previous query.
  expect(sessionsText(app)).toContain("#103");
  return { cancels, held };
}

/** Clicks the displayed Stop for #103 without confirming; a no-op when Stop has no authority. */
async function attemptStop(app: DashboardApp): Promise<void> {
  stopButton(app, 103)?.click();
  await app.settle();
}

const stopDialogOpen = (app: DashboardApp): boolean | undefined =>
  app.document.querySelector<HTMLDialogElement>("#stop-dialog")?.open;

test("Apply revokes Stop for rows of the previous query before the delayed fresh read returns", async () => {
  const app = await createDashboardApp();
  const { cancels, held } = await applyCompletedWhileReadIsHeld(app);

  // Between Apply and the fresh response, the old RUNNING row is read-only and cannot open Stop.
  expect(executionRow(app, 103)?.textContent).toContain("From previous filters · read-only");
  expect(stopButton(app, 103)?.disabled).toBeTrue();
  await attemptStop(app);
  expect(stopDialogOpen(app)).toBeFalse();

  // The delayed COMPLETED page replaces the old rows; nothing was ever dispatched for #103.
  held[0]!.response.resolve(Response.json(page(history(10).filter((session) => session.jobId !== "03"))));
  await app.settle();
  await app.click("#stop-confirm");
  expect(cancels).toEqual([]);
  expect(app.preview.state.writes.filter((write) => write.startsWith("cancel"))).toEqual([]);
  expect(stopDialogOpen(app)).toBeFalse();
  expect(app.client.executionHistory.fresh).toBeFalse();
  expect(executionRow(app, 103)).toBeUndefined();
  expect(app.document.querySelectorAll("#sessions [aria-label^='Stop review']")).toHaveLength(0);
});

test("Apply keeps Stop revoked for rows of the previous query when the delayed fresh read fails", async () => {
  const app = await createDashboardApp();
  const { cancels, held } = await applyCompletedWhileReadIsHeld(app);

  expect(executionRow(app, 103)?.textContent).toContain("From previous filters · read-only");
  expect(stopButton(app, 103)?.disabled).toBeTrue();
  await attemptStop(app);
  expect(stopDialogOpen(app)).toBeFalse();

  // The failed fresh read leaves the old rows visible, still read-only, and Stop never dispatches.
  held[0]!.response.resolve(Response.json({ error: "History storage is busy." }, { status: 503 }));
  await app.settle();
  await app.click("#stop-confirm");
  expect(cancels).toEqual([]);
  expect(app.preview.state.writes.filter((write) => write.startsWith("cancel"))).toEqual([]);
  expect(stopDialogOpen(app)).toBeFalse();
  expect(sessionsMessage(app)).toContain("Unable to refresh review executions.");
  expect(app.client.executionHistory.fresh).toBeTrue();
  expect(executionRow(app, 103)?.textContent).toContain("From previous filters · read-only");
  expect(stopButton(app, 103)?.disabled).toBeTrue();
  await attemptStop(app);
  expect(stopDialogOpen(app)).toBeFalse();
  expect(cancels).toEqual([]);
});

test("new and changed results wait for an explicit Show latest results reset", async () => {
  const app = await createDashboardApp();
  useSessions(app, history(60));
  const reads: URLSearchParams[] = [];
  let expire = false;
  app.hooks.push((path) => {
    if (!isSessionsRead(path)) return undefined;
    reads.push(sessionsUrl(path).searchParams);
    if (!expire) return undefined;
    expire = false;
    return Promise.resolve(
      Response.json({ error: "history page expired; start a fresh query", code: "page_expired" }, { status: 409 }),
    );
  });
  await app.click("[data-tab=reviews]");
  await clickPage(app, "Next");
  const later = app.client.executionHistory.page!;
  const displayed = app.client.executionHistory.rows.map((session) => session.jobId);
  expect(later.offset).toBe(50);

  // A newer attempt only raises the notice; polls keep the displayed handle and rows.
  app.preview.state.sessions.unshift(
    row({ jobId: "new", pullRequestNumber: 999, state: "RUNNING", cancellable: true, startedAt: recent(0) }),
  );
  await app.client.refreshSessions();
  expect(sessionsMessage(app)).toContain("New results are available.");
  expect(app.document.querySelector("#sessions-message button")?.textContent).toBe("Show latest results");
  expect(app.client.executionHistory.page).toEqual(later);
  expect(app.client.executionHistory.rows.map((session) => session.jobId)).toEqual(displayed);
  await app.client.refreshSessions();
  expect(sessionsMessage(app)).toContain("New results are available.");
  // Browsing stays inside the fixed window and keeps the notice.
  await clickPage(app, "Previous");
  expect(app.client.executionHistory.page?.offset).toBe(0);
  expect(executionRow(app, 999)).toBeUndefined();
  expect(sessionsMessage(app)).toContain("New results are available.");
  await showLatestResults(app);
  expect([...reads.at(-1)!.keys()]).not.toContain("pageToken");
  expect(app.client.executionHistory.page?.offset).toBe(0);
  expect(app.client.executionHistory.rows[0]?.jobId).toBe("new");
  expect(app.document.querySelector("#sessions tbody tr")?.textContent).toContain("#999");
  expect(sessionsMessage(app)).not.toContain("New results are available.");
  expect(app.document.querySelector("#sessions-message button")).toBeNull();

  // A changed window refuses browsing but keeps the exact displayed page until the reset.
  removeSession(app, "30");
  const beforeBrowse = app.client.executionHistory.page!;
  await clickPage(app, "Next");
  expect(reads.at(-1)?.get("direction")).toBe("next");
  expect(sessionsMessage(app)).toContain("Results in this time range changed since they were loaded.");
  expect(sessionsMessage(app)).not.toContain("Unable to refresh");
  expect(app.client.executionHistory.page).toEqual(beforeBrowse);
  expect(pageButtonDisabled(app, "Next")).toBeTrue();
  expect(pageButtonDisabled(app, "Previous")).toBeTrue();
  expect(sessionsText(app)).toContain("#130");
  await showLatestResults(app);
  expect(app.client.executionHistory.page?.offset).toBe(0);
  expect(app.client.executionHistory.page?.total).toBe(60);
  expect(sessionsText(app)).not.toContain("#130");
  expect(sessionsMessage(app)).toBe("");

  // Refresh is also an explicit reset to page one of a new window.
  await clickPage(app, "Next");
  expect(app.client.executionHistory.page?.offset).toBe(50);
  await app.click("#refresh-sessions");
  expect(app.client.executionHistory.page?.offset).toBe(0);

  // An expired later page stops polling and browsing until the operator asks for the latest results.
  await clickPage(app, "Next");
  const expiring = app.client.executionHistory.page!;
  expire = true;
  await app.client.refreshSessions();
  expect(sessionsMessage(app)).toContain("These results expired and are no longer refreshed.");
  expect(app.client.executionHistory.page).toEqual(expiring);
  expect(app.client.executionHistory.fresh).toBeFalse();
  expect(pageButtonDisabled(app, "Previous")).toBeTrue();
  expect(pageButtonDisabled(app, "Next")).toBeTrue();
  const afterExpiry = reads.length;
  await app.client.refreshSessions();
  await clickPage(app, "Previous");
  expect(reads).toHaveLength(afterExpiry);
  await showLatestResults(app);
  expect(reads.at(-1)?.has("pageToken")).toBeFalse();
  expect(app.client.executionHistory.page?.offset).toBe(0);
  expect(sessionsMessage(app)).toBe("");
  expect(pageButtonDisabled(app, "Next")).toBeFalse();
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
