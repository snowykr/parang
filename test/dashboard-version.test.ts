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
