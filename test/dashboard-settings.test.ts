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

test("add disclosures retain native summaries, forms, drafts and focus on refresh", async () => {
  const app = await createDashboardApp();
  await app.click("[data-tab=repositories]");
  const repository = app.document.querySelector<HTMLDetailsElement>("#add-repository")!;
  const environment = app.document.querySelector<HTMLDetailsElement>("#environment-add")!.closest("details")!;
  for (const details of [repository, environment]) {
    const summary = details.querySelector("summary")!;
    expect(summary.firstElementChild?.matches("svg.chev")).toBeTrue();
    expect(details.hasAttribute("open")).toBeFalse();
    expect(details.querySelector("form")).not.toBeNull();
    details.setAttribute("open", "");
  }
  const url = repository.querySelector<HTMLInputElement>("input[name=repositoryUrl]")!;
  const label = environment.querySelector<HTMLInputElement>("input[name=label]")!;
  expect(url.hasAttribute("required")).toBeTrue();
  expect(label.hasAttribute("required")).toBeTrue();
  expect(label.required).toBeTrue();
  expect(environment.querySelector<HTMLInputElement>("input[name=host]")?.hasAttribute("required")).toBeTrue();
  url.value = "https://github.com/example/draft";
  label.value = "Draft worker";
  label.focus();
  await app.client.refreshRepositories();
  await app.client.refreshEnvironments(true);
  expect(app.document.querySelector("#add-repository")).toBe(repository);
  expect(app.document.querySelector("#environment-add")?.closest("details")).toBe(environment);
  expect(app.document.querySelector("#repository-form input[name=repositoryUrl]")).toBe(url);
  expect(app.document.querySelector("#environment-add input[name=label]")).toBe(label);
  expect(repository.hasAttribute("open")).toBeTrue();
  expect(environment.hasAttribute("open")).toBeTrue();
  expect(url.value).toBe("https://github.com/example/draft");
  expect(label.value).toBe("Draft worker");
  expect(app.document.activeElement).toBe(label);
});

test("capacity disclosure belongs to the worker header and survives refresh", async () => {
  const app = await createDashboardApp();
  await app.click("[data-tab=repositories]");
  const card = app.document.querySelector<HTMLElement>('[data-worker-id="wsl"]')!;
  const trigger = card.querySelector<HTMLElement>(".worker-head .capacity-trigger")!;
  const breakdown = card.querySelector<HTMLElement>(".capacity-breakdown")!;
  expect(breakdown.parentElement).toBe(card);
  expect(trigger.getAttribute("aria-controls")).toBe(breakdown.id);
  expect(breakdown.hidden).toBeTrue();
  trigger.click();
  trigger.focus();
  const worker = app.preview.state.environments.find((entry) => entry.id === "wsl")!;
  Object.assign(worker, { running: 3, reserved: 2, unresolved: 1 });
  await app.client.refreshEnvironments(true);
  const liveCard = app.document.querySelector<HTMLElement>('[data-worker-id="wsl"]')!;
  expect(liveCard).toBe(card);
  expect(liveCard.querySelector(".worker-head .capacity-trigger")).toBe(trigger);
  expect(liveCard.querySelector(".worker-head .capacity-trigger strong")?.textContent).toBe("6/20");
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(breakdown.hidden).toBeFalse();
  expect(app.document.activeElement).toBe(trigger);
  expect(breakdown.textContent).toContain("Running: 3");
  expect(breakdown.textContent).toContain("Reserved: 2");
  expect(breakdown.textContent).toContain("Unresolved: 1");
});
