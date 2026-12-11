import { expect, test } from "bun:test";
import type { DashboardCard } from "../src/storage/repository-types.js";
import { createDashboardApp } from "./fixtures/dashboard-app.js";
import { emptyDashboardStatus } from "./fixtures/dashboard-ui.js";

function card(number: number, updatedAt: string | undefined, repositoryId = "repo"): DashboardCard {
  return {
    kind: "RUNNING",
    lane: "In progress",
    tag: "IN PROGRESS",
    copy: "Review is running.",
    repositoryId,
    repositoryLabel: repositoryId,
    pullRequestNumber: number,
    pullRequestUrl: `https://github.com/${repositoryId}/pull/${number}`,
    headSha: String(number).repeat(40).slice(0, 40),
    updatedAt,
    cancellable: false,
    claimEpoch: `epoch-${number}`,
  } as DashboardCard;
}

test("card timestamps sort numerically, keep ties stable and unknown times last in both directions", async () => {
  const app = await createDashboardApp();
  const cards = [
    card(1, "2026-08-20T00:00:03.000Z"),
    card(2, "2026-08-20T00:00:01.000Z"),
    card(3, "2026-08-20T00:00:02.000Z"),
    card(4, undefined),
    card(5, "not-a-date"),
    card(6, "2026-08-20T00:00:02.000Z"),
  ];
  expect((app.client.sortedCards(cards, "desc") as DashboardCard[]).map((item) => item.pullRequestNumber)).toEqual([
    1, 3, 6, 2, 4, 5,
  ]);
  expect((app.client.sortedCards(cards, "asc") as DashboardCard[]).map((item) => item.pullRequestNumber)).toEqual([
    2, 3, 6, 1, 4, 5,
  ]);
  const ties = [card(9, "2026-08-20T00:00:00.000Z", "b"), card(8, "2026-08-20T00:00:00.000Z", "a")];
  expect((app.client.sortedCards(ties, "desc") as DashboardCard[]).map((item) => item.repositoryId)).toEqual([
    "a",
    "b",
  ]);
});

test("sort choice works before the initial request completes and survives empty data", async () => {
  const app = await createDashboardApp();
  app.client.drawCards(emptyDashboardStatus);
  await app.click("#board-sort .ui-select-trigger");
  await app.click("#board-sort .ui-select-option[data-value='asc']");
  expect(app.client.state.cardSortDirection).toBe("asc");
  app.client.drawCards({
    ...emptyDashboardStatus,
    cards: [card(2, "2026-08-20T00:00:02.000Z"), card(1, "2026-08-20T00:00:01.000Z")],
  });
  const heading = app.document.querySelector("#board .lane .card .pr-link")?.textContent;
  expect(heading).toContain("#1");
  await app.client.refresh(true);
  await app.settle();
  expect(app.client.state.cardSortDirection).toBe("asc");
});

test("sort toggle redraws each lane without refreshing data, changing controls or clearing status", async () => {
  const app = await createDashboardApp();
  const before = app.document.querySelector("#board")?.textContent;
  const requests = app.requests.length;
  const message = app.document.querySelector("#message")?.textContent;
  await app.click("#board-sort .ui-select-trigger");
  await app.click("#board-sort .ui-select-option[data-value='asc']");
  expect(app.requests.length).toBe(requests);
  expect(app.document.querySelector("#message")?.textContent).toBe(message);
  expect(app.document.querySelector("#board")?.textContent).not.toBe(before);
  expect(app.document.querySelector("#board-sort .ui-select-label")?.textContent).toBe("Least recently updated");
});

test("rendered repository labels refresh independently of PR links, sorting and durable action keys", async () => {
  const app = await createDashboardApp();
  const running = app.preview.state.cards.find((item) => item.kind === "RUNNING")!;
  const link = app.document.querySelector<HTMLAnchorElement>(`#board a[href="${running.pullRequestUrl}"]`)!;
  expect(link.textContent).toContain("acme/api #128");
  (running as { repositoryLabel: string }).repositoryLabel = "acme/renamed-api";
  await app.client.refresh(true);
  await app.settle();
  const renamed = app.document.querySelector<HTMLAnchorElement>(`#board a[href="${running.pullRequestUrl}"]`)!;
  expect(renamed.textContent).toContain("acme/renamed-api #128");
  expect(renamed.textContent).not.toContain("acme/api #128");
  expect(renamed.getAttribute("data-board-focus")).toContain(":pr");
});
