import { expect, test } from "bun:test";
import { createDashboardHandler, type DashboardControl } from "../src/http/dashboard.js";

const controls: DashboardControl = {
  status: () => ({ cards: [], jobs: [], waitingForCi: [], queueDepth: 0, concurrency: { target: 3, active: 0 } }),
  setPriority: () => "updated",
  cancel: async () => "cancelled",
  dismissMerged: () => "dismissed",
  concurrency: () => ({ target: 3, active: 0 }),
  setConcurrency: (target) => ({ target, active: 0 }),
};

class Element {
  className = "";
  textContent = "";
  value: number | string = "";
  title = "";
  hidden = false;
  open = false;
  readonly attributes = new Map<string, string>();
  children: Element[] = [];
  append(...children: Element[]) {
    this.children.push(...children);
  }
  replaceChildren(...children: Element[]) {
    this.children = children;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
}

type Card = { pullRequestNumber: number; lane: string; kind: string; updatedAt: string };
type Status = { cards: Card[]; concurrency?: { target: number; active: number } };

/** A card whose number is also the minute of its activity time: a higher number is newer. */
const card = (number: number, lane = "Queued"): Card => ({
  pullRequestNumber: number,
  lane,
  kind: lane === "In progress" ? "RUNNING" : "QUEUED",
  updatedAt: `2026-09-07T01:${String(number).padStart(2, "0")}:00Z`,
});

/** The page's board functions on a minimal DOM, with the status requests the page makes. */
async function board(responses: Status[] = []) {
  const html = await (await createDashboardHandler({ controls })(new Request("http://localhost/dashboard"))).text();
  const script = html.split("<script>")[1]!.split("</script>")[0]!;
  const elements = new Map<string, Element>();
  const $ = (id: string) => {
    let element = elements.get(id);
    if (!element) {
      element = new Element();
      elements.set(id, element);
    }
    return element;
  };
  // The page's own initial state, without the fold key: the default must not depend on a harness setting it.
  const state = {
    busy: 0,
    lastStatus: null as Status | null,
    refreshPending: false,
    refreshSequence: 0,
    refreshInFlight: 0,
    cardSortDirection: "desc",
  };
  const requests: string[] = [];
  const functions = new Function(
    "state",
    "$",
    "document",
    "renderTypedCard",
    "call",
    "say",
    "message",
    `${script.slice(script.indexOf("function drawCards("), script.indexOf("function cancellationRequest("))};return {drawCards,toggleCardSort,toggleCardFold,refresh};`,
  )(
    state,
    $,
    { createElement: () => new Element() },
    (item: Card) => {
      const element = new Element();
      element.className = "card";
      element.textContent = String(item.pullRequestNumber);
      return element;
    },
    async (path: string) => {
      requests.push(path);
      const response = responses.shift();
      if (response === undefined) throw new Error("unexpected status request");
      return response;
    },
    (node: Element, text: string) => {
      node.textContent = text;
    },
    $("message"),
  ) as {
    drawCards: (status: Status) => void;
    toggleCardSort: () => void;
    toggleCardFold: () => void;
    refresh: () => Promise<void>;
  };
  const lanes = () =>
    Object.fromEntries(
      $("board").children.map((lane) => [
        lane.children[0]!.children[0]!.textContent,
        {
          count: lane.children[0]!.children[1]!.textContent,
          rows: lane.children.slice(1).map((row) => `${row.className}:${row.textContent}`),
        },
      ]),
    );
  const metrics = () =>
    ["metric-active", "metric-queued", "metric-completed", "metric-inactive"].map((id) => $(id).textContent);
  return { html, script, state, $, requests, lanes, metrics, ...functions };
}

const cards = (...numbers: number[]) => numbers.map((number) => `card:${number}`);

/**
 * Seven Queued cards arrive interleaved with the other lanes, in an order whose first five (4, 1, 7, 2, 6)
 * are neither the five newest nor the five oldest.
 */
const queued = [4, 1, 7, 2, 6, 3, 5];
const running = [16, 11, 14, 12, 15, 13];
const completed = [25, 21, 24, 22, 23];
const inactive = [31, 32];
const mixed: Card[] = queued.flatMap((number, index) => [
  card(number),
  ...(running[index] === undefined ? [] : [card(running[index], "In progress")]),
  ...(completed[index] === undefined ? [] : [card(completed[index], "Completed")]),
  ...(inactive[index] === undefined ? [] : [card(inactive[index], "Inactive")]),
]);

test("a folded lane shows its first five cards in the current order and counts every card", async () => {
  const page = await board();
  const status = { cards: mixed, concurrency: { target: 3, active: 6 } };
  page.drawCards(status);
  expect(page.lanes()).toEqual({
    "In progress": { count: "6", rows: [...cards(16, 15, 14, 13, 12), "lane-more:+1 more"] },
    Queued: { count: "7", rows: [...cards(7, 6, 5, 4, 3), "lane-more:+2 more"] },
    Completed: { count: "5", rows: cards(25, 24, 23, 22, 21) },
    Inactive: { count: "2", rows: cards(32, 31) },
  });
  expect(page.metrics()).toEqual(["6", "7", "5", "2"]);

  page.toggleCardSort();
  expect(page.lanes()).toEqual({
    "In progress": { count: "6", rows: [...cards(11, 12, 13, 14, 15), "lane-more:+1 more"] },
    Queued: { count: "7", rows: [...cards(1, 2, 3, 4, 5), "lane-more:+2 more"] },
    Completed: { count: "5", rows: cards(21, 22, 23, 24, 25) },
    Inactive: { count: "2", rows: cards(31, 32) },
  });
  expect(page.metrics()).toEqual(["6", "7", "5", "2"]);
  expect(page.state.lastStatus).toBe(status);
  expect(status.cards).toHaveLength(20);
});

test("the fold toggle redraws from the last status without a request and its mode survives a refresh", async () => {
  const first = { cards: mixed, concurrency: { target: 3, active: 6 } };
  const second = { cards: [card(8), ...mixed], concurrency: { target: 3, active: 6 } };
  const page = await board([first, second]);
  await page.refresh();
  expect(page.requests).toEqual(["/dashboard/api/status"]);
  expect(page.lanes().Queued).toEqual({ count: "7", rows: [...cards(7, 6, 5, 4, 3), "lane-more:+2 more"] });

  const incoming = [...first.cards];
  page.$("message").textContent = "Updated 11:30:10 AM";
  page.$("concurrency").value = "7";
  page.toggleCardFold();
  expect(page.requests).toEqual(["/dashboard/api/status"]);
  expect(page.lanes()).toEqual({
    "In progress": { count: "6", rows: cards(16, 15, 14, 13, 12, 11) },
    Queued: { count: "7", rows: cards(7, 6, 5, 4, 3, 2, 1) },
    Completed: { count: "5", rows: cards(25, 24, 23, 22, 21) },
    Inactive: { count: "2", rows: cards(32, 31) },
  });
  expect(page.metrics()).toEqual(["6", "7", "5", "2"]);
  expect(page.$("fold-cards-label").textContent).toBe("All cards");
  expect(page.$("fold-cards").attributes.get("aria-pressed")).toBe("true");
  expect(page.$("fold-cards").attributes.get("aria-label")).toBe("All cards; show the top 5 PR cards per lane");
  expect(page.$("fold-cards").title).toBe("All cards. Switch to the top 5 per lane.");
  expect(page.$("message").textContent).toBe("Updated 11:30:10 AM");
  expect(page.$("concurrency").value).toBe("7");
  expect(page.state.lastStatus).toBe(first);
  expect(first.cards).toEqual(incoming);

  await page.refresh();
  expect(page.requests).toHaveLength(2);
  expect(page.lanes().Queued).toEqual({ count: "8", rows: cards(8, 7, 6, 5, 4, 3, 2, 1) });
  expect(page.metrics()).toEqual(["6", "8", "5", "2"]);

  page.toggleCardFold();
  expect(page.requests).toHaveLength(2);
  expect(page.lanes().Queued).toEqual({ count: "8", rows: [...cards(8, 7, 6, 5, 4), "lane-more:+3 more"] });
  expect(page.metrics()).toEqual(["6", "8", "5", "2"]);
});

test("the fold choice works before the first status response", async () => {
  const page = await board();
  page.toggleCardFold();
  expect(page.$("fold-cards-label").textContent).toBe("All cards");
  expect(page.$("board").children).toEqual([]);
  expect(page.requests).toEqual([]);
  page.drawCards({ cards: mixed });
  expect(page.lanes().Queued).toEqual({ count: "7", rows: cards(7, 6, 5, 4, 3, 2, 1) });
});

test("the fold button sits directly left of the sort button and starts as two toggles leave it", async () => {
  const page = await board();
  const toolbar = page.html.slice(
    page.html.indexOf('<div class="board-status">'),
    page.html.indexOf('<div id="board"'),
  );
  const button = toolbar.match(
    /id="message"[^>]*>[^<]*<\/p><div class="board-controls"><button class="secondary small-button card-fold" id="fold-cards" type="button" aria-label="([^"]*)" aria-pressed="([^"]*)" title="([^"]*)"><svg viewBox="0 0 20 20" aria-hidden="true"><path class="fold-in" d="[^"]*"\/><path class="fold-out" d="[^"]*"\/><\/svg><span id="fold-cards-label">([^<]*)<\/span><\/button><button class="secondary small-button card-sort" id="sort-cards"/,
  );
  expect(button?.slice(1)).toEqual([
    "Top 5; show all PR cards",
    "false",
    "Top 5 cards per lane. Switch to all cards.",
    "Top 5",
  ]);
  // Exactly one item of the Updated row takes the free space: the group, not the sort button inside it.
  expect(page.html).toContain(
    ".board-controls{display:flex;align-items:center;gap:8px;margin-left:auto;flex-shrink:0}.board-controls .card-sort{margin-left:0}",
  );
  // The icon follows the mode in CSS alone: inward chevrons while folded, outward while all cards show.
  expect(page.html).toContain(
    '.card-fold[aria-pressed="false"] .fold-out,.card-fold[aria-pressed="true"] .fold-in{display:none}',
  );
  expect(page.script).toContain("state.showAllCards=false;");
  expect(page.script).toContain("$('fold-cards').onclick=toggleCardFold;");

  page.toggleCardFold();
  page.toggleCardFold();
  const fold = page.$("fold-cards");
  expect([
    fold.attributes.get("aria-label"),
    fold.attributes.get("aria-pressed"),
    fold.title,
    page.$("fold-cards-label").textContent,
  ]).toEqual(button!.slice(1));
});
