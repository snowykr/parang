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
async function source() {
  const html = await (await createDashboardHandler({ controls })(new Request("http://localhost/dashboard"))).text();
  return { html, script: html.split("<script>")[1]!.split("</script>")[0]! };
}
class Element {
  className = "";
  textContent = "";
  value: number | string = "";
  title = "";
  attributes = new Map<string, string>();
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
const card = (id: number, updatedAt?: string, lane = "Queued") => ({
  repositoryId: "acme/widget",
  pullRequestNumber: id,
  lane,
  kind: "QUEUED",
  updatedAt,
});

test("card timestamps sort numerically, keep ties stable and unknown times last in both directions", async () => {
  const { script } = await source();
  const sort = new Function(
    `${script.slice(script.indexOf("function sortedCards("), script.indexOf("function renderCardBoard("))};return sortedCards;`,
  )() as (cards: ReturnType<typeof card>[], direction: string) => ReturnType<typeof card>[];
  const cards = [
    card(1, "2026-09-07T03:00:00+02:00"),
    card(2),
    card(3, "2026-09-07T02:00:00Z"),
    card(4, "bad"),
    card(5, "2026-09-07T01:00:00Z"),
    card(6, ""),
  ];
  const before = [...cards];
  expect(sort(cards, "desc").map((row) => row.pullRequestNumber)).toEqual([3, 1, 5, 2, 4, 6]);
  expect(sort(cards, "asc").map((row) => row.pullRequestNumber)).toEqual([1, 5, 3, 2, 4, 6]);
  expect(cards).toEqual(before);
  expect(sort([], "desc")).toEqual([]);
});

test("sort toggle redraws each lane without refreshing data, changing controls or clearing status", async () => {
  const { html, script } = await source();
  const elements = new Map<string, Element>();
  const $ = (id: string) => {
    let value = elements.get(id);
    if (!value) {
      value = new Element();
      elements.set(id, value);
    }
    return value;
  };
  const state = { cardSortDirection: "desc", lastStatus: null as unknown };
  const functions = new Function(
    "state",
    "$",
    "document",
    "renderTypedCard",
    "say",
    "message",
    `${script.slice(script.indexOf("function drawCards("), script.indexOf("async function refresh("))};return {drawCards,toggleCardSort};`,
  )(
    state,
    $,
    { createElement: () => new Element() },
    (item: ReturnType<typeof card>) => {
      const el = new Element();
      el.textContent = String(item.pullRequestNumber);
      return el;
    },
    (node: Element, text: string) => {
      node.textContent = text;
    },
    $("message"),
  ) as { drawCards: (value: unknown) => void; toggleCardSort: () => void };
  const early = "2026-09-07T01:00:00Z",
    late = "2026-09-07T02:00:00Z";
  const cards = [
    card(1, early),
    card(2, late),
    card(3, late, "In progress"),
    card(4, early, "In progress"),
    card(5, early, "Completed"),
    card(6, late, "Completed"),
    card(7, early, "Inactive"),
    card(8, late, "Inactive"),
  ];
  const order = () =>
    $("board").children.map((lane) => ({
      name: lane.children[0]!.children[0]!.textContent,
      cards: lane.children.slice(1).map((el) => el.textContent),
    }));
  const status = { cards, concurrency: { target: 3, active: 2 } };
  functions.drawCards(status);
  const metricValues = () =>
    ["metric-active", "metric-queued", "metric-completed", "metric-inactive"].map((id) => $(id).textContent);
  expect(metricValues()).toEqual(["2", "2", "2", "2"]);
  expect(order()).toEqual([
    { name: "In progress", cards: ["3", "4"] },
    { name: "Queued", cards: ["2", "1"] },
    { name: "Completed", cards: ["6", "5"] },
    { name: "Inactive", cards: ["8", "7"] },
  ]);
  $("message").textContent = "Updated 11:30:10 AM";
  $("concurrency").value = "7";
  functions.toggleCardSort();
  expect(order().map((lane) => lane.cards)).toEqual([
    ["4", "3"],
    ["1", "2"],
    ["5", "6"],
    ["7", "8"],
  ]);
  expect($("sort-cards-label").textContent).toBe("Oldest first");
  expect($("sort-cards").attributes.get("aria-pressed")).toBe("true");
  expect($("sort-cards").attributes.get("aria-label")).toBe("Oldest first; sort PR cards newest first");
  expect($("message").textContent).toBe("Updated 11:30:10 AM");
  expect($("concurrency").value).toBe("7");
  expect(state.lastStatus).toBe(status);
  const updated = { ...status, cards: [card(9, "2026-09-07T03:00:00Z"), ...cards] };
  functions.drawCards(updated);
  expect(metricValues()).toEqual(["2", "3", "2", "2"]);
  expect(order()[1]!.cards).toEqual(["1", "2", "9"]);
  $("message").textContent = "Failed to refresh";
  functions.toggleCardSort();
  expect(order()[1]!.cards).toEqual(["9", "2", "1"]);
  expect($("sort-cards-label").textContent).toBe("Newest first");
  expect($("sort-cards").attributes.get("aria-pressed")).toBe("false");
  expect($("message").textContent).toBe("Failed to refresh");
  expect(status.cards).toEqual(cards);
  functions.drawCards({ cards: [], concurrency: { target: 0, active: 0 } });
  expect(metricValues()).toEqual(["0", "0", "0", "0"]);
  expect(script).toContain("cardSortDirection:'desc'");
  expect(script).toContain("$('sort-cards').onclick=toggleCardSort");
  const toolbar = html.slice(html.indexOf('<div class="board-status">'), html.indexOf('<div id="board"'));
  expect(toolbar.indexOf('id="message"')).toBeLessThan(toolbar.indexOf('id="sort-cards"'));
  expect(toolbar).toContain('type="button" aria-label="Newest first; sort PR cards oldest first" aria-pressed="false"');
});

test("sort choice works before the initial request completes and survives empty data", async () => {
  const { script } = await source();
  const nodes = new Map<string, Element>();
  const $ = (id: string) => {
    let node = nodes.get(id);
    if (!node) {
      node = new Element();
      nodes.set(id, node);
    }
    return node;
  };
  const state = { cardSortDirection: "desc", lastStatus: null as unknown };
  let rendered: unknown;
  const toggle = new Function(
    "state",
    "$",
    "renderCardBoard",
    `${script.slice(script.indexOf("function toggleCardSort("), script.indexOf("async function refresh("))};return toggleCardSort;`,
  )(state, $, (cards: unknown) => {
    rendered = cards;
  }) as () => void;
  toggle();
  expect(state.cardSortDirection).toBe("asc");
  expect(rendered).toBeUndefined();
  state.lastStatus = { cards: [] };
  toggle();
  expect(rendered).toEqual([]);
  expect(state.cardSortDirection).toBe("desc");
});
