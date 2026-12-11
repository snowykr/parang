import { expect, test } from "bun:test";
import { createDashboardApp } from "./fixtures/dashboard-app.js";

test("collapsed repository management state follows acknowledgements and refreshes", async () => {
  const app = await createDashboardApp();
  const repo = app.preview.state.repositories.find((item) => item.id === "repo-acme-api")!;
  repo.managed = true;
  repo.managementRevision = 1;
  await app.click("[data-tab=repositories]");
  const input = app.document.querySelector<HTMLInputElement>(
    'input[data-managed][data-repository-id="repo-acme-api"]',
  )!;
  const card = input.closest("details")!;
  const state = card.querySelector("summary .repo-management-state")!;
  const auto = card.querySelector<HTMLInputElement>("input[data-enabled]")!;
  const checks = card.querySelector<HTMLTextAreaElement>("textarea[data-required-ci-checks]")!;
  expect(card.hasAttribute("open")).toBe(false);
  expect(state.textContent).toBe("Managed");
  expect(card.dataset.paused).toBe("false");

  let resolveManagement!: (response: Response) => void;
  const management = new Promise<Response>((resolve) => {
    resolveManagement = resolve;
  });
  const requests: unknown[] = [];
  app.hooks.push((path, init) => {
    if (path !== "/dashboard/api/repositories/management") return undefined;
    requests.push(JSON.parse(String(init.body)));
    return management;
  });
  input.checked = false;
  input.dispatchEvent(new app.window.Event("change", { bubbles: true }));
  expect(input.checked).toBe(true);
  expect(state.textContent).toBe("Managed");
  expect(card.dataset.paused).toBe("false");
  expect(requests).toEqual([{ repositoryId: repo.id, managed: false, expectedRevision: 1 }]);
  repo.managed = false;
  repo.managementRevision = 2;
  await app.client.refreshRepositories();
  expect(state.textContent).toBe("Managed");
  expect(card.dataset.paused).toBe("false");
  resolveManagement(Response.json({ status: "updated", managed: false, revision: 2 }));
  await app.settle();
  expect(card.hasAttribute("open")).toBe(false);
  expect(state.textContent).toBe("Paused");
  expect(card.dataset.paused).toBe("true");
  expect(auto.disabled).toBe(false);
  expect(checks.disabled).toBe(false);
  card.open = true;
  checks.value = "lint\ntest";
  checks.dispatchEvent(new app.window.Event("change", { bubbles: true }));
  await app.settle();
  expect(repo.requiredCiChecks).toEqual(["lint", "test"]);
  expect(card.dataset.paused).toBe("true");
  card.open = false;

  let resolveRefresh!: (response: Response) => void;
  const refresh = new Promise<Response>((resolve) => {
    resolveRefresh = resolve;
  });
  app.hooks.length = 0;
  app.hooks.push((path) => {
    if (path === "/dashboard/api/repositories/management") {
      return Promise.resolve(
        Response.json({ error: "Repository management changed.", code: "management_conflict" }, { status: 409 }),
      );
    }
    if (path === "/dashboard/api/repositories") return refresh;
    return undefined;
  });
  input.checked = true;
  input.dispatchEvent(new app.window.Event("change", { bubbles: true }));
  await app.settle();
  expect(input.checked).toBe(false);
  expect(state.textContent).toBe("Paused");
  expect(card.dataset.paused).toBe("true");
  expect(input.getAttribute("aria-disabled")).toBe("true");
  repo.managed = true;
  repo.managementRevision = 3;
  resolveRefresh(Response.json({ repositories: app.preview.state.repositories }));
  await app.settle();
  expect(input.checked).toBe(true);
  expect(state.textContent).toBe("Managed");
  expect(card.dataset.paused).toBe("false");
  expect(input.getAttribute("aria-disabled")).toBe("false");
});
