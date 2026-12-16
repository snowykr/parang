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
  await app.openBoardFilter();
  await app.click("#board-sort-toggle");
  await app.applyFilter();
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

function sortToggle(app: Awaited<ReturnType<typeof createDashboardApp>>) {
  const button = app.document.querySelector<HTMLButtonElement>("#board-filter-dialog #board-sort-toggle")!;
  return {
    button,
    pressed: button.getAttribute("aria-pressed"),
    label: button.getAttribute("aria-label"),
    title: button.title,
    text: button.textContent,
  };
}

test("the dialog sort button cycles newest and oldest first with matching pressed state and action names", async () => {
  const app = await createDashboardApp();
  await app.openBoardFilter();
  const newest = sortToggle(app);
  expect(newest.button.closest("[role=group]")?.getAttribute("aria-labelledby")).toBe("board-sort-label");
  expect(app.document.querySelector("#board-sort-label")?.textContent).toBe("Sort");
  expect(newest.button.tagName).toBe("BUTTON");
  expect(newest.button.querySelector("svg")).not.toBeNull();
  expect(newest).toMatchObject({
    pressed: "false",
    label: "Newest first; sort PR cards oldest first",
    title: "Newest changes first. Switch to oldest changes first.",
    text: "Newest first",
  });
  expect(app.document.querySelector("#board-filter-dialog select, #board-filter-dialog .ui-select")).toBeNull();

  await app.click("#board-sort-toggle");
  expect(sortToggle(app)).toMatchObject({
    pressed: "true",
    label: "Oldest first; sort PR cards newest first",
    title: "Oldest changes first. Switch to newest changes first.",
    text: "Oldest first",
  });
  // Only a draft: the applied direction is unchanged until Apply.
  expect(app.client.state.cardSortDirection).toBe("desc");

  await app.click("#board-sort-toggle");
  expect(sortToggle(app)).toMatchObject({ pressed: "false", text: "Newest first" });
  await app.cancelFilter();
});

test("sort apply redraws each lane without refreshing data, changing other controls or clearing status", async () => {
  const app = await createDashboardApp();
  const before = app.document.querySelector("#board")?.textContent;
  const requests = app.requests.length;
  const message = app.document.querySelector("#message")?.textContent;
  await app.openBoardFilter();
  await app.click("#board-sort-toggle");
  expect(app.document.querySelector("#board")?.textContent).toBe(before);
  await app.applyFilter();
  expect(app.requests.length).toBe(requests);
  expect(app.document.querySelector("#message")?.textContent).toBe(message);
  expect(app.document.querySelector("#board")?.textContent).not.toBe(before);
  expect(app.client.state.cardSortDirection).toBe("asc");
  expect(app.document.querySelector("#board-filter-trigger")?.getAttribute("data-active")).toBe("false");
  expect(app.document.activeElement?.id).toBe("board-filter-trigger");

  await app.openBoardFilter();
  expect(sortToggle(app)).toMatchObject({ pressed: "true", text: "Oldest first" });
  await app.cancelFilter();
});

test("Cancel and Escape discard sort and repository drafts while Apply commits both together", async () => {
  const app = await createDashboardApp();
  const apiLink = '#board a[href="https://github.com/acme/api/pull/131"]';
  const cliLink = '#board a[href="https://github.com/acme/cli/pull/319"]';
  const before = app.document.querySelector("#board")?.textContent;

  for (const discard of [() => app.cancelFilter(), () => app.escapeFilter()]) {
    await app.openBoardFilter();
    await app.click("#board-sort-toggle");
    await app.toggleFilterRepository("acme/cli", true);
    await discard();
    expect(app.document.querySelector("#board-filter-dialog")?.hasAttribute("open")).toBe(false);
    expect(app.document.activeElement?.id).toBe("board-filter-trigger");
    expect(app.client.state.cardSortDirection).toBe("desc");
    expect(app.document.querySelector("#board")?.textContent).toBe(before);
    expect(app.document.querySelector("#board-filter-trigger")?.getAttribute("data-active")).toBe("false");

    await app.openBoardFilter();
    expect(sortToggle(app)).toMatchObject({ pressed: "false", text: "Newest first" });
    expect(app.filterRepositoryRows().some((row) => row.checked)).toBe(false);
    await app.cancelFilter();
  }

  await app.openBoardFilter();
  await app.click("#board-sort-toggle");
  await app.toggleFilterRepository("acme/cli", true);
  await app.applyFilter();
  expect(app.client.state.cardSortDirection).toBe("asc");
  expect(app.document.querySelector(cliLink)).not.toBeNull();
  expect(app.document.querySelector(apiLink)).toBeNull();
  expect(app.document.querySelector("#board-filter-trigger")?.getAttribute("data-active")).toBe("true");

  // Reopening starts from the applied state; discarding a widened draft keeps the filter.
  await app.openBoardFilter();
  expect(sortToggle(app)).toMatchObject({ pressed: "true", text: "Oldest first" });
  expect(
    app
      .filterRepositoryRows()
      .filter((row) => row.checked)
      .map((row) => row.id),
  ).toEqual(["acme/cli"]);
  await app.selectAllRepositories();
  await app.click("#board-sort-toggle");
  await app.escapeFilter();
  expect(app.client.state.cardSortDirection).toBe("asc");
  expect(app.document.querySelector(apiLink)).toBeNull();
  expect(app.document.querySelector("#board-filter-trigger")?.getAttribute("data-active")).toBe("true");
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
