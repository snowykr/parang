import { expect, test } from "bun:test";
import type { DashboardCard } from "../src/storage/repository-types.js";
import { createDashboardApp } from "./fixtures/dashboard-app.js";
import { emptyDashboardStatus } from "./fixtures/dashboard-ui.js";

type App = Awaited<ReturnType<typeof createDashboardApp>>;

function queued(
  number: number,
  minutes: number,
  repositoryId = "repo",
  repositoryLabel = "acme/widget",
): DashboardCard {
  return {
    kind: "QUEUED",
    lane: "Queued",
    tag: "QUEUED",
    copy: "Queued for review.",
    repositoryId,
    repositoryLabel,
    pullRequestNumber: number,
    pullRequestUrl: `https://github.com/${repositoryLabel}/pull/${number}`,
    headSha: String(number).repeat(40).slice(0, 40),
    updatedAt: new Date(Date.now() - minutes * 60_000).toISOString(),
    cancellable: true,
    jobId: `job-${number}`,
    priority: 0,
    gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
    cancellation: { kind: "queued", queuedAt: new Date(Date.now() - minutes * 60_000).toISOString(), afterAttempt: 0 },
  } as DashboardCard;
}

function running(
  number: number,
  minutes: number,
  repositoryId = "repo",
  repositoryLabel = "acme/widget",
): DashboardCard {
  return {
    ...queued(number, minutes, repositoryId, repositoryLabel),
    kind: "RUNNING",
    lane: "In progress",
    tag: "IN PROGRESS",
    copy: "Review is running.",
    claimEpoch: `epoch-${number}`,
    cancellation: { kind: "execution", attempt: 1 },
  } as DashboardCard;
}

function cards(count: number): DashboardCard[] {
  return Array.from({ length: count }, (_, index) => queued(index + 1, index));
}

function laneCards(app: App): Element[] {
  return [...app.document.querySelectorAll("#board .lane")].map((lane) => lane as Element);
}

function lane(app: App, name: string): Element {
  const found = laneCards(app).find((candidate) => candidate.querySelector("h3")?.textContent === name);
  if (!found) throw new Error(`missing lane ${name}`);
  return found;
}

function links(element: Element): string[] {
  return [...element.querySelectorAll(".card a.pr-link")].map((link) => link.getAttribute("href") ?? "");
}

async function toggleLane(app: App, name: string): Promise<void> {
  lane(app, name).querySelector<HTMLButtonElement>(".lane-more")!.click();
  await app.settle();
}

test("a folded lane shows its first five cards in the current order and counts every card", async () => {
  const app = await createDashboardApp();
  app.client.drawCards({ ...emptyDashboardStatus, cards: cards(8), queueDepth: 8 });
  await app.settle();
  const queuedLane = laneCards(app).find((lane) => lane.textContent?.includes("Queued"))!;
  expect(queuedLane.querySelectorAll(".card")).toHaveLength(5);
  expect(queuedLane.querySelector(".lane-count")?.textContent).toContain("8");
  const more = queuedLane.querySelector<HTMLButtonElement>(".lane-more")!;
  expect(more.textContent).toContain("Show 3 more");
  expect(more.getAttribute("aria-expanded")).toBe("false");
  more.click();
  await app.settle();
  const expanded = laneCards(app).find((lane) => lane.textContent?.includes("Queued"))!;
  expect(expanded.querySelectorAll(".card")).toHaveLength(8);
  expect(expanded.querySelector(".lane-more")?.textContent).toContain("Show fewer");
  expect(expanded.querySelector(".lane-more")?.getAttribute("aria-expanded")).toBe("true");
});

test("lanes expand independently and keep their expansion across sorting and passive refresh", async () => {
  const app = await createDashboardApp();
  const status = {
    ...emptyDashboardStatus,
    cards: [...cards(8), ...Array.from({ length: 7 }, (_, index) => running(100 + index, index))],
    queueDepth: 8,
  };
  app.client.drawCards(status);
  await app.settle();
  const requests = app.requests.length;

  await toggleLane(app, "Queued");
  expect(lane(app, "Queued").querySelectorAll(".card")).toHaveLength(8);
  expect(lane(app, "In progress").querySelectorAll(".card")).toHaveLength(5);
  expect(lane(app, "In progress").querySelector(".lane-more")?.textContent).toBe("Show 2 more");
  expect(app.document.activeElement?.getAttribute("data-board-focus")).toBe("lane:Queued");

  await toggleLane(app, "In progress");
  expect(lane(app, "Queued").querySelector(".lane-more")?.getAttribute("aria-expanded")).toBe("true");
  expect(lane(app, "In progress").querySelectorAll(".card")).toHaveLength(7);
  expect(lane(app, "In progress").querySelector(".lane-more")?.getAttribute("aria-expanded")).toBe("true");
  expect(app.document.querySelectorAll("#board .lane-more")).toHaveLength(2);

  // Sorting from the filter dialog reorders the expanded lanes without collapsing them.
  const newest = links(lane(app, "Queued"));
  await app.openBoardFilter();
  await app.click("#board-sort-toggle");
  await app.applyFilter();
  expect(app.requests.length).toBe(requests);
  expect(links(lane(app, "Queued"))).toEqual([...newest].reverse());
  expect(lane(app, "Queued").querySelectorAll(".card")).toHaveLength(8);
  expect(lane(app, "In progress").querySelectorAll(".card")).toHaveLength(7);

  app.client.drawCards(status);
  await app.settle();
  expect(lane(app, "Queued").querySelector(".lane-more")?.textContent).toBe("Show fewer");
  expect(lane(app, "In progress").querySelector(".lane-more")?.textContent).toBe("Show fewer");

  await toggleLane(app, "Queued");
  expect(lane(app, "Queued").querySelectorAll(".card")).toHaveLength(5);
  expect(lane(app, "Queued").querySelector(".lane-more")?.textContent).toBe("Show 3 more");
  expect(lane(app, "In progress").querySelectorAll(".card")).toHaveLength(7);
});

test("a repository filter counts every match before truncation and a new repository set clears expansion", async () => {
  const app = await createDashboardApp();
  const widget = Array.from({ length: 6 }, (_, index) => queued(index + 1, index * 2));
  const other = Array.from({ length: 6 }, (_, index) => queued(index + 7, index * 2 + 1, "other", "acme/other"));
  app.client.drawCards({ ...emptyDashboardStatus, cards: [...widget, ...other, running(50, 0)], queueDepth: 12 });
  await app.settle();
  expect(lane(app, "Queued").querySelector(".lane-more")?.textContent).toBe("Show 7 more");
  await toggleLane(app, "Queued");
  expect(lane(app, "Queued").querySelectorAll(".card")).toHaveLength(12);

  await app.openBoardFilter();
  await app.toggleFilterRepository("other", true);
  await app.applyFilter();
  const filtered = lane(app, "Queued");
  expect(filtered.querySelector(".lane-count .match")?.textContent).toBe("6");
  expect(filtered.querySelector(".lane-count")?.textContent).toBe("6 / 12");
  expect(app.document.querySelector("#metric-queued")?.textContent).toBe("6");
  expect(app.document.querySelector("#metric-active")?.textContent).toBe("0");
  expect(filtered.querySelectorAll(".card")).toHaveLength(5);
  expect(filtered.querySelector(".lane-more")?.textContent).toBe("Show 1 more");
  expect(filtered.querySelector(".lane-more")?.getAttribute("aria-expanded")).toBe("false");
  expect(lane(app, "In progress").querySelector(".empty")?.textContent).toBe("No matching reviews");
  expect(lane(app, "In progress").querySelector(".lane-count")?.textContent).toBe("0 / 1");
  expect(lane(app, "Completed").querySelector(".lane-more")).toBeNull();

  await toggleLane(app, "Queued");
  const shown = links(lane(app, "Queued"));
  expect(shown).toHaveLength(6);
  expect(new Set(shown).size).toBe(6);
  expect(shown.every((href) => href.startsWith("https://github.com/acme/other/"))).toBe(true);

  // Re-applying the same repository set (sort-only change) keeps the lane expanded.
  await app.openBoardFilter();
  await app.click("#board-sort-toggle");
  await app.applyFilter();
  expect(links(lane(app, "Queued"))).toEqual([...shown].reverse());

  await app.openBoardFilter();
  await app.selectAllRepositories();
  await app.applyFilter();
  expect(lane(app, "Queued").querySelector(".lane-count")?.textContent).toBe("12");
  expect(lane(app, "Queued").querySelector(".lane-more")?.textContent).toBe("Show 7 more");
  expect(lane(app, "Queued").querySelectorAll(".card")).toHaveLength(5);
  expect(app.document.querySelector("#metric-queued")?.textContent).toBe("12");
  expect(app.document.querySelector("#metric-active")?.textContent).toBe("1");
});

test("a lane with five or fewer matches has no expansion control or footer", async () => {
  const app = await createDashboardApp();
  app.client.drawCards({ ...emptyDashboardStatus, cards: cards(5), queueDepth: 5 });
  await app.settle();
  expect(lane(app, "Queued").querySelectorAll(".card")).toHaveLength(5);
  expect(app.document.querySelectorAll("#board .lane-more")).toHaveLength(0);
  expect(app.document.querySelectorAll("#board [id^='board-lane-extra-']")).toHaveLength(0);
  expect(lane(app, "In progress").querySelector(".empty")?.textContent).toBe("Nothing here");
});

test("the board header has one filter trigger before Manage workers and no global Show or inline filters", async () => {
  const app = await createDashboardApp();
  for (const removed of [
    "#board-show",
    "#board-sort",
    "#board-repository-filter",
    "#board-repository-trigger",
    "#board-sort-trigger",
    ".board-controls",
    ".board-status",
  ]) {
    expect(app.document.querySelector(removed)).toBeNull();
  }
  expect(app.client.state.showAllCards).toBeUndefined();
  const actions = app.document.querySelector("#board-actions")!;
  expect([...actions.children].map((child) => child.id)).toEqual(["board-filter-trigger", "manage-workers"]);
  expect(
    [...actions.querySelectorAll("button,a")].every(
      (control) => control.getAttribute("aria-label") || control.textContent?.trim(),
    ),
  ).toBe(true);
  const panel = app.document.querySelector("#panel-overview")!;
  expect([...panel.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Clear filters")).toBe(
    false,
  );
  const actionStatus = app.document.querySelector("#message")?.nextElementSibling;
  expect(actionStatus?.id).toBe("board-action-status");
  expect(actionStatus?.getAttribute("aria-live")).toBe("polite");
  expect(actionStatus?.nextElementSibling?.id).toBe("board");

  // Before the first status response the dialog offers only All repositories.
  app.client.drawCards(emptyDashboardStatus);
  await app.openBoardFilter();
  const dialog = app.document.querySelector("#board-filter-dialog")!;
  expect(app.filterRepositoryRows()).toEqual([]);
  expect(dialog.querySelector<HTMLInputElement>(".filter-field > .filter-option input")?.checked).toBe(true);
  expect(dialog.textContent).not.toContain("Show");
  await app.cancelFilter();
  expect(dialog.hasAttribute("open")).toBe(false);
});
