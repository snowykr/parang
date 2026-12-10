import { expect, test } from "bun:test";
import type { DashboardCard } from "../src/storage/repository-types.js";
import { createDashboardApp } from "./fixtures/dashboard-app.js";
import { emptyDashboardStatus } from "./fixtures/dashboard-ui.js";

function queued(number: number, minutes: number): DashboardCard {
  return {
    kind: "QUEUED",
    lane: "Queued",
    tag: "QUEUED",
    copy: "Queued for review.",
    repositoryId: "repo",
    repositoryLabel: "acme/widget",
    pullRequestNumber: number,
    pullRequestUrl: `https://github.com/acme/widget/pull/${number}`,
    headSha: String(number).repeat(40).slice(0, 40),
    updatedAt: new Date(Date.now() - minutes * 60_000).toISOString(),
    cancellable: true,
    jobId: `job-${number}`,
    priority: 0,
    gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
    cancellation: { kind: "queued", queuedAt: new Date(Date.now() - minutes * 60_000).toISOString(), afterAttempt: 0 },
  } as DashboardCard;
}

function cards(count: number): DashboardCard[] {
  return Array.from({ length: count }, (_, index) => queued(index + 1, index));
}

function laneCards(app: Awaited<ReturnType<typeof createDashboardApp>>): Element[] {
  return [...app.document.querySelectorAll("#board .lane")].map((lane) => lane as Element);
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

test("the fold toggle redraws from the last status without a request and its mode survives a refresh", async () => {
  const app = await createDashboardApp();
  const requests = app.requests.length;
  await app.click("#board-show .ui-select-trigger");
  await app.click("#board-show .ui-select-option[data-value='all']");
  expect(app.requests.length).toBe(requests);
  expect(app.client.state.showAllCards).toBe(true);
  expect(app.document.querySelectorAll("#board .lane-more")).toHaveLength(0);
  await app.client.refresh(true);
  await app.settle();
  expect(app.client.state.showAllCards).toBe(true);
  expect(app.document.querySelectorAll("#board .lane-more")).toHaveLength(0);
});

test("the fold choice works before the first status response", async () => {
  const app = await createDashboardApp();
  app.client.drawCards(emptyDashboardStatus);
  await app.click("#board-show .ui-select-trigger");
  await app.click("#board-show .ui-select-option[data-value='all']");
  expect(app.client.state.showAllCards).toBe(true);
  app.client.drawCards({ ...emptyDashboardStatus, cards: cards(7), queueDepth: 7 });
  await app.settle();
  const queuedLane = laneCards(app).find((lane) => lane.textContent?.includes("Queued"))!;
  expect(queuedLane.querySelectorAll(".card")).toHaveLength(7);
});

test("board controls stay in repository, sort, show, clear order and never leave dead buttons", async () => {
  const app = await createDashboardApp();
  const controls = app.document.querySelector(".board-status .board-controls")!;
  const mounts = ["board-repository-filter", "board-sort", "board-show"];
  const groups = [...controls.children].map(
    (child) => mounts.find((id) => child.querySelector(`#${id}`)) || child.className,
  );
  expect(groups[0]).toBe("board-repository-filter");
  expect(groups[1]).toBe("board-sort");
  expect(groups[2]).toBe("board-show");
  expect(groups[3]).toContain("btn");
  expect(
    [...controls.querySelectorAll("button")].every(
      (button) => button.getAttribute("aria-label") || button.textContent?.trim(),
    ),
  ).toBe(true);
});
