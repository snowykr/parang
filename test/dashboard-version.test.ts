import { expect, test } from "bun:test";
import { createDashboardHandler, type DashboardControl, type DashboardStatus } from "../src/http/dashboard.js";
import type { ParangBuild } from "../src/version.js";

const status = (): DashboardStatus => ({
  cards: [],
  jobs: [],
  waitingForCi: [],
  queueDepth: 0,
  concurrency: { target: 3, active: 0 },
});
const controls: DashboardControl = {
  status,
  setPriority: () => "updated",
  cancel: async () => "cancelled",
  dismissMerged: () => "dismissed",
  concurrency: () => ({ target: 3, active: 0 }),
  setConcurrency: (target) => ({ target, active: 0 }),
};
const get = (path: string, version?: ParangBuild) =>
  createDashboardHandler({ controls, ...(version === undefined ? {} : { version }) })(
    new Request(`http://localhost${path}`),
  );

test("the dashboard status response carries the running version as parang --version prints it", async () => {
  const known = await get("/dashboard/api/status", { version: "0.4.0", revision: "abc1234".padEnd(40, "0") });
  expect(await known.json()).toEqual({ ...status(), version: "parang 0.4.0 (abc1234)" });
  const unknown = await get("/dashboard/api/status", { version: "0.4.1", revision: undefined });
  expect(await unknown.json()).toEqual({ ...status(), version: "parang 0.4.1 (unknown)" });
  // Without a build the response is the shared status operation's result, unchanged.
  expect(await (await get("/dashboard/api/status")).json()).toEqual(status());
});

class Element {
  className = "";
  textContent = "";
  value: number | string = "";
  hidden = false;
  open = false;
  children: Element[] = [];
  append(...children: Element[]) {
    this.children.push(...children);
  }
  replaceChildren(...children: Element[]) {
    this.children = children;
  }
}

test("every status response rewrites the footer and one without a version clears it", async () => {
  const html = await (await get("/dashboard", { version: "0.4.0", revision: undefined })).text();
  // The page as served names no version: the footer is filled from status responses only.
  expect(html).not.toContain("0.4.0");
  expect(html.match(/<footer\b/g)).toHaveLength(1);
  const main = html.slice(html.indexOf("<main>"), html.indexOf("</main>"));
  expect(main.endsWith('</section>\n<footer class="version-footer" id="parang-version"></footer>\n')).toBeTrue();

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
  const responses: unknown[] = [
    { cards: [], version: "parang 0.4.0 (abc1234)" },
    { cards: [], version: "parang 0.4.1 (def5678)" },
    { cards: [] },
    { cards: [], version: "parang 0.3.3 (unknown)" },
  ];
  const refresh = new Function(
    "state",
    "$",
    "document",
    "call",
    "say",
    "message",
    `${script.slice(script.indexOf("function drawCards("), script.indexOf("function cancellationRequest("))};return refresh;`,
  )(
    { busy: 0, lastStatus: null, refreshPending: false, refreshSequence: 0, refreshInFlight: 0 },
    $,
    { createElement: () => new Element() },
    async () => responses.shift(),
    (node: Element, text: string) => {
      node.textContent = text;
    },
    $("message"),
  ) as () => Promise<void>;
  const footer = $("parang-version");
  expect(footer.textContent).toBe("");
  await refresh();
  expect(footer.textContent).toBe("parang 0.4.0 (abc1234)");
  await refresh();
  expect(footer.textContent).toBe("parang 0.4.1 (def5678)");
  await refresh();
  expect(footer.textContent).toBe("");
  await refresh();
  expect(footer.textContent).toBe("parang 0.3.3 (unknown)");
  expect($("message").textContent).toMatch(/^Updated /);
});
