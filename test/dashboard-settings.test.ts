import { expect, test } from "bun:test";
import { createDashboardApp } from "./fixtures/dashboard-app.js";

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
  expect(url.required).toBeTrue();
  expect(label.required).toBeTrue();
  url.value = "https://github.com/example/draft";
  label.value = "Draft worker";
  label.focus();
  await app.client.refreshRepositories();
  await app.client.refreshEnvironments(true);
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
  const details = trigger.closest("details")!;
  details.setAttribute("open", "");
  trigger.focus();
  await app.client.refreshEnvironments(true);
  expect(card.querySelector(".worker-head .capacity-trigger")).toBe(trigger);
  expect(details.hasAttribute("open")).toBeTrue();
  expect(app.document.activeElement).toBe(trigger);
  expect(details.querySelector(".capacity-breakdown")?.textContent).toContain("Running: 1");
  expect(details.querySelector(".capacity-breakdown")?.textContent).toContain("Reserved: 1");
  expect(details.querySelector(".capacity-breakdown")?.textContent).toContain("Unresolved: 0");
});
