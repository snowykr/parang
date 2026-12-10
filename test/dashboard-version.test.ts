import { expect, test } from "bun:test";
import { versionLine } from "../src/version.js";
import { createDashboardApp } from "./fixtures/dashboard-app.js";
import { emptyDashboardStatus } from "./fixtures/dashboard-ui.js";

test("every status response rewrites the footer and one without a version clears it", async () => {
  const app = await createDashboardApp();
  const footer = app.document.querySelector("#parang-version")!;
  expect(footer.textContent).toBe(versionLine({ version: "0.5.0", revision: "abcdefg1234567" }));
  for (const version of [
    versionLine({ version: "0.4.0", revision: "abc1234" }),
    versionLine({ version: "0.4.1", revision: "def5678" }),
    "",
    versionLine({ version: "0.3.3", revision: undefined }),
  ]) {
    app.client.drawCards({ ...emptyDashboardStatus, version });
    expect(footer.textContent).toBe(version);
  }
  expect(app.document.querySelector("#updated-at")?.textContent).toMatch(/^Updated /);
});

test("an unavailable activity projection does not stop cards or version refreshing", async () => {
  const app = await createDashboardApp();
  const node = (id: string) => app.document.getElementById(id)!;
  const before = node("metric-completed").textContent;
  expect(before).not.toBe("0");
  expect(node("disabled-environment-drain").hidden).toBeFalse();
  const { reviewActivity: activity, ...coreStatus } = emptyDashboardStatus;
  const version = versionLine({ version: "0.4.0", revision: "abc1234" });
  let status: typeof coreStatus & { version: string; reviewActivity?: typeof activity } = {
    ...coreStatus,
    version,
    queueDepth: 2,
  };
  app.hooks.push((path, init) => {
    if (path === "/dashboard/api/status" && init.method === "GET") return Promise.resolve(Response.json(status));
  });

  await app.client.refresh(true);
  expect(node("parang-version").textContent).toBe(version);
  expect(node("metric-completed").textContent).toBe("0");
  expect(node("metric-queued").textContent).toBe("2");
  expect(node("metric-active").textContent).toBe("—");
  expect(node("disabled-environment-drain").textContent).not.toContain("No new reviews will be assigned");
  expect(node("disabled-environment-drain").textContent).toContain("Current drain status is unknown");

  status = { ...status, queueDepth: 3, reviewActivity: { ...activity, runningOnEnabled: -1 } };
  await app.client.refresh(true);
  expect(node("metric-queued").textContent).toBe("3");
  expect(node("metric-active").textContent).toBe("—");
  expect(node("disabled-environment-drain").textContent).toContain("Current drain status is unknown");

  for (const worker of [
    { environmentId: "wsl", label: "WSL", count: 0 },
    { environmentId: "", label: "WSL", count: 1 },
  ]) {
    status = { ...status, reviewActivity: { ...activity, runningOnDisabled: [worker] } };
    await app.client.refresh(true);
    expect(node("metric-active").textContent).toBe("—");
    expect(node("disabled-environment-drain").textContent).not.toContain("No new reviews will be assigned");
    expect(node("disabled-environment-drain").textContent).toContain("Current drain status is unknown");
  }

  status = { ...status, reviewActivity: activity };
  await app.client.refresh(true);
  expect(node("metric-active").textContent).toBe("0");
  expect(node("disabled-environment-drain").hidden).toBeTrue();
});

test("the version footer is part of the shell and survives tab navigation", async () => {
  const app = await createDashboardApp();
  const footer = app.document.querySelector("#parang-version")!;
  const text = footer.textContent;
  await app.click("[data-tab=reviews]");
  await app.click("[data-tab=repositories]");
  await app.click("[data-tab=overview]");
  expect(app.document.querySelector("#parang-version")).toBe(footer);
  expect(footer.textContent).toBe(text);
  expect(footer.className).toBe("version-footer");
});
