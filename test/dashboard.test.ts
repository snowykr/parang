import { expect, test } from "bun:test";
import { createDashboardHandler, type DashboardControl } from "../src/http/dashboard.js";

const auth = `Basic ${Buffer.from("operator:secret").toString("base64")}`;
function handler(overrides: Partial<DashboardControl> = {}) {
  const controls: DashboardControl = {
    status: () => ({ jobs: [], waitingForCi: [{ repositoryId: "repo", pullRequestNumber: 7, headSha: "a".repeat(40), status: "PENDING" }], queueDepth: 0, concurrency: { target: 3, active: 0 } }),
    setPriority: () => "updated",
    cancel: async () => "cancelled",
    concurrency: () => ({ target: 3, active: 0 }),
    setConcurrency: (value) => ({ target: value, active: 0 }),
    ...overrides,
  };
  return createDashboardHandler({ auth: { username: "operator", password: "secret" }, controls });
}

test("dashboard requires Basic authentication for HTML and API", async () => {
  const dashboard = handler();
  expect((await dashboard(new Request("http://localhost/dashboard"))).status).toBe(401);
  const page = await dashboard(new Request("http://localhost/dashboard", { headers: { authorization: auth } }));
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("WAITING FOR CI");
  expect((await dashboard(new Request("http://localhost/dashboard/api/status", { headers: { authorization: auth } }))).status).toBe(200);
});

test("dashboard validates priority and concurrency mutations", async () => {
  const dashboard = handler();
  const request = (path: string, body: unknown) => new Request(`http://localhost${path}`, { method: "POST", headers: { authorization: auth, "content-type": "application/json" }, body: JSON.stringify(body) });
  expect((await dashboard(request("/dashboard/api/priority", { jobId: "job", priority: 101 }))).status).toBe(400);
  expect((await dashboard(request("/dashboard/api/concurrency", { value: 33 }))).status).toBe(400);
  expect(await (await dashboard(request("/dashboard/api/concurrency", { value: 2 }))).json()).toEqual({ target: 2, active: 0 });
});
