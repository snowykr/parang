import { expect, test } from "bun:test";
import { createDashboardApp } from "./fixtures/dashboard-app.js";

async function workers() {
  const app = await createDashboardApp();
  await app.click("[data-tab=repositories]");
  return { app, cards: [...app.document.querySelectorAll<HTMLElement>(".worker-card")] };
}

function workerCard(cards: HTMLElement[], label: string): HTMLElement {
  const card = cards.find((candidate) => candidate.querySelector(".worker-title")?.textContent?.startsWith(label));
  if (!card) throw new Error(`missing worker ${label}`);
  return card;
}

test("worker cards show observed status, one admission switch, and used capacity", async () => {
  const { app, cards } = await workers();
  expect(cards).toHaveLength(3);
  for (const card of cards) {
    expect(card.querySelectorAll("input[data-worker-action='admission']")).toHaveLength(1);
    const admission = card.querySelector<HTMLInputElement>("input[data-worker-action='admission']")!;
    expect(admission.getAttribute("role")).toBe("switch");
    expect(admission.getAttribute("aria-label")).toMatch(/^Accept new reviews for /);
    expect(card.querySelector("input[name='enabled']")).toBeNull();
    expect(card.textContent).not.toContain("Available");
    expect(card.querySelector(".capacity-trigger")).not.toBeNull();
  }
  const wsl = workerCard(cards, "WSL");
  expect(wsl.textContent).toContain("Disabled · draining");
  expect(wsl.textContent).toContain("2/20");
  expect(wsl.textContent).toContain("Running: 1");
  expect(wsl.textContent).toContain("Reserved: 1");
  expect(wsl.textContent).toContain("Unresolved: 0");
  expect(wsl.textContent).toContain("Pinned host key: SHA256:example-pinned-key");
  expect(wsl.textContent).toContain("Unverified host key: SHA256:example-candidate-key");
  const local = workerCard(cards, "OCI Local");
  expect(local.querySelector("[data-worker-action='remove']")).toBeNull();
  expect(local.querySelector("[data-worker-action='confirm']")).not.toBeNull();
  expect(local.querySelector("[data-worker-action='test']")).toBeNull();
  expect(local.querySelector("[data-worker-action='retry']")).toBeNull();
  const remote = workerCard(cards, "Remote GPU");
  expect(remote.querySelector("[data-worker-action='remove']")).not.toBeNull();
  expect(remote.querySelector("[data-worker-action='test']")).not.toBeNull();
  expect(remote.querySelector("[data-worker-action='retry']")).not.toBeNull();
  void app;
});

test("used capacity disclosure reveals the exact running, reserved and unresolved breakdown", async () => {
  const { cards } = await workers();
  const wsl = workerCard(cards, "WSL");
  const trigger = wsl.querySelector<HTMLElement>(".capacity-trigger")!;
  const details = trigger.closest("details") as HTMLDetailsElement;
  expect(details.hasAttribute("open")).toBe(false);
  details.setAttribute("open", "");
  expect(details.hasAttribute("open")).toBe(true);
  const breakdown = wsl.querySelector(".capacity-breakdown")!;
  expect(breakdown.textContent).toContain("Running: 1");
  expect(breakdown.textContent).toContain("Reserved: 1");
  expect(breakdown.textContent).toContain("Unresolved: 0");
  details.removeAttribute("open");
  expect(details.hasAttribute("open")).toBe(false);
});

test("the single admission switch sends a revision-fenced patch and rolls back on failure", async () => {
  const { app, cards } = await workers();
  const card = workerCard(cards, "WSL");
  const admission = card.querySelector<HTMLInputElement>("input[data-worker-action='admission']")!;
  expect(admission.checked).toBe(false);
  admission.checked = true;
  admission.dispatchEvent(new app.window.Event("change", { bubbles: true }));
  await app.settle();
  expect(app.preview.state.environmentMutations.at(-1)).toEqual({
    action: "update",
    id: "wsl",
    expectedRevision: 7,
    patch: { enabled: true },
  });
  expect(admission.checked).toBe(true);

  app.preview.state.failEnvironmentMutation = true;
  const failed = workerCard(
    [...app.document.querySelectorAll<HTMLElement>(".worker-card")],
    "WSL",
  ).querySelector<HTMLInputElement>("input[data-worker-action='admission']")!;
  failed.checked = false;
  failed.dispatchEvent(new app.window.Event("change", { bubbles: true }));
  await app.settle();
  expect(failed.checked).toBe(true);
  expect(workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "WSL").textContent).toContain(
    "Unable to change compute environment",
  );
});

test("acknowledged worker admission changes refresh the drain banner", async () => {
  const { app, cards } = await workers();
  const banner = app.document.querySelector<HTMLElement>("#disabled-environment-drain")!;
  const admission = workerCard(cards, "WSL").querySelector<HTMLInputElement>("[data-worker-action=admission]")!;
  expect(banner.hidden).toBeFalse();
  expect(banner.textContent).toContain("WSL disabled");

  admission.checked = true;
  admission.dispatchEvent(new app.window.Event("change", { bubbles: true }));
  await app.settle();
  expect(admission.checked).toBeTrue();
  expect(banner.hidden).toBeTrue();

  admission.checked = false;
  admission.dispatchEvent(new app.window.Event("change", { bubbles: true }));
  await app.settle();
  expect(admission.checked).toBeFalse();
  expect(banner.hidden).toBeFalse();
  expect(banner.textContent).toContain("WSL disabled");
});

test("an acknowledged admission change does not leave old drain claims after status failure", async () => {
  const { app, cards } = await workers();
  const banner = app.document.querySelector<HTMLElement>("#disabled-environment-drain")!;
  const admission = workerCard(cards, "WSL").querySelector<HTMLInputElement>("[data-worker-action=admission]")!;
  const statusRead = Promise.withResolvers<Response>();
  let interceptStatus = true;
  app.hooks.push((path, init) => {
    if (interceptStatus && path === "/dashboard/api/status" && init.method === "GET") return statusRead.promise;
  });
  expect(banner.textContent).toContain("No new reviews will be assigned");
  admission.focus();
  admission.checked = true;
  admission.dispatchEvent(new app.window.Event("change", { bubbles: true }));
  await app.settle();

  expect(admission.checked).toBeTrue();
  expect(app.document.activeElement).toBe(admission);
  expect(banner.hidden).toBeFalse();
  expect(banner.textContent).toContain("Refreshing worker activity");
  expect(banner.textContent).not.toContain("No new reviews will be assigned");
  statusRead.resolve(Response.json({ error: "Status unavailable" }, { status: 503 }));
  await app.settle();
  expect(banner.textContent).toContain("Could not refresh worker activity");
  expect(banner.textContent).not.toContain("No new reviews will be assigned");

  interceptStatus = false;
  await app.client.refresh(true);
  expect(admission.checked).toBeTrue();
  expect(app.document.activeElement).toBe(admission);
  expect(banner.hidden).toBeTrue();
  expect(app.preview.state.environmentMutations).toHaveLength(1);
});

test.each(["admission", "test"])("a focused clean worker blocks stale %s activation until reload", async (action) => {
  const { app, cards } = await workers();
  const card = workerCard(cards, "WSL");
  card.querySelector("details.worker-section")!.setAttribute("open", "");
  const admission = card.querySelector<HTMLInputElement>("[data-worker-action=admission]")!;
  const button = (key: string) => card.querySelector<HTMLButtonElement>(`[data-worker-action=${key}]`)!;
  const focused = action === "admission" ? admission : button(action);
  const label = card.querySelector<HTMLInputElement>("input[name=label]")!;
  const laneLimit = card.querySelector<HTMLInputElement>("input[name=laneLimit]")!;
  const reload = button("reload");
  focused.focus();

  const otherOperator = await app.preview.handler(
    new Request("http://localhost/dashboard/api/environments", {
      method: "POST",
      headers: { authorization: app.preview.auth, "content-type": "application/json" },
      body: JSON.stringify({
        action: "update",
        id: "wsl",
        expectedRevision: 7,
        patch: { label: "Renamed worker", enabled: true, laneLimit: 14 },
      }),
    }),
  );
  expect(otherOperator.status).toBe(200);
  Object.assign(app.preview.state.environments.find((worker) => worker.id === "wsl")!, {
    status: "ready",
    running: 0,
    reserved: 0,
  });
  await app.client.refreshEnvironments(true);

  expect(app.document.activeElement).toBe(focused);
  expect(workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "Renamed worker")).toBe(card);
  expect(card.querySelector(".worker-state .badge")?.textContent).toBe("Ready");
  expect(card.querySelector(".capacity-trigger strong")?.textContent).toBe("0/14");
  expect(admission.checked).toBeTrue();
  expect(label.value).toBe("WSL");
  expect(laneLimit.value).toBe("20");
  expect(card.querySelector<HTMLElement>(".worker-draft")?.hidden).toBeTrue();
  if (action === "admission") {
    admission.checked = false;
    admission.dispatchEvent(new app.window.Event("change", { bubbles: true }));
    expect(admission.checked).toBeTrue();
  } else {
    focused.click();
  }
  await app.settle();
  expect(app.preview.state.environmentMutations).toHaveLength(1);
  expect(app.document.activeElement).toBe(focused);
  expect(focused.getAttribute("aria-disabled")).toBe("true");
  expect(focused.disabled).toBeFalse();
  for (const key of ["admission", "save", "test", "retry", "approve", "remove"]) {
    if (key !== action) expect((key === "admission" ? admission : button(key)).disabled).toBeTrue();
  }
  expect(reload.disabled).toBeFalse();
  const stale = card.querySelector<HTMLElement>(".worker-stale")!;
  expect(stale.hidden).toBeFalse();
  expect(stale.getAttribute("role")).toBe("status");
  expect(stale.closest("details")).toBeNull();
  expect(stale.textContent).toContain("Saved settings changed. Reload saved settings");
  focused.blur();
  expect(focused.disabled).toBeTrue();
  reload.focus();
  reload.click();
  await app.settle();

  expect(app.document.activeElement).toBe(reload);
  expect(stale.hidden).toBeTrue();
  expect(card.querySelector(".worker-feedback")?.textContent).toBe("Saved settings reloaded.");
  expect(label.value).toBe("Renamed worker");
  expect(laneLimit.value).toBe("14");
  expect(focused.getAttribute("aria-disabled")).toBeNull();
  expect(focused.disabled).toBeFalse();
  expect(button("save").disabled).toBeFalse();
  expect(app.preview.state.environmentMutations).toHaveLength(1);

  laneLimit.focus();
  laneLimit.value = "12";
  laneLimit.dispatchEvent(new app.window.Event("input", { bubbles: true }));
  card.querySelector("form")!.dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
  await app.settle();
  expect(app.preview.state.environmentMutations).toHaveLength(2);
  expect(app.preview.state.environmentMutations.at(-1)).toEqual({
    action: "update",
    id: "wsl",
    expectedRevision: 8,
    patch: { laneLimit: 12 },
  });
  expect(laneLimit.value).toBe("12");
});

test("activating focused stale Save cancels native validation and preserves the draft", async () => {
  const { app, cards } = await workers();
  const card = workerCard(cards, "WSL");
  card.querySelector("details.worker-section")!.setAttribute("open", "");
  const label = card.querySelector<HTMLInputElement>("input[name=label]")!;
  const save = card.querySelector<HTMLButtonElement>("[data-worker-action=save]")!;
  label.value = "";
  label.dispatchEvent(new app.window.Event("input", { bubbles: true }));
  save.focus();
  const worker = app.preview.state.environments.find((entry) => entry.id === "wsl")!;
  Object.assign(worker, { revision: worker.revision + 1 });
  await app.client.refreshEnvironments(true);
  expect(app.document.activeElement).toBe(save);
  expect(save.getAttribute("aria-disabled")).toBe("true");

  const activation = new app.window.Event("click", { bubbles: true, cancelable: true });
  save.dispatchEvent(activation);
  expect(activation.defaultPrevented).toBeTrue();
  expect(label.value).toBe("");
  expect(app.document.activeElement).toBe(save);
  expect(app.preview.state.environmentMutations).toEqual([]);
});

test("a dirty worker draft survives polling, preserves focus and does not rewrite the saved baseline", async () => {
  const { app, cards } = await workers();
  const card = workerCard(cards, "WSL");
  const editor = card.querySelector<HTMLDetailsElement>("details.worker-section")!;
  editor.setAttribute("open", "");
  const laneLimit = card.querySelector<HTMLInputElement>("input[name='laneLimit']")!;
  expect(laneLimit.value).toBe("20");
  laneLimit.value = "12";
  laneLimit.dispatchEvent(new app.window.Event("input", { bubbles: true }));
  laneLimit.focus();
  Object.assign(app.preview.state.environments.find((worker) => worker.id === "wsl")!, {
    revision: 8,
    laneLimit: 16,
    configuredLanes: 16,
  });
  await app.client.refreshEnvironments(true);
  await app.settle();
  const refreshed = workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "WSL");
  expect(refreshed).toBe(card);
  expect(refreshed.querySelector<HTMLInputElement>("input[name='laneLimit']")?.value).toBe("12");
  expect(app.document.activeElement).toBe(laneLimit);
  expect(refreshed.querySelector(".capacity-trigger strong")?.textContent).toBe("2/16");
  expect(refreshed.querySelector<HTMLElement>(".worker-stale")?.hidden).toBeFalse();
  expect(refreshed.querySelector<HTMLButtonElement>("[data-worker-action=save]")?.disabled).toBeTrue();
  card.querySelector("form")!.dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
  await app.settle();
  expect(app.preview.state.environmentMutations).toEqual([]);

  const reload = refreshed.querySelector<HTMLButtonElement>("[data-worker-action=reload]")!;
  reload.focus();
  reload.click();
  await app.settle();
  const keepEditing = [...app.document.querySelectorAll<HTMLButtonElement>("dialog[open] button")].find(
    (button) => button.textContent === "Keep editing",
  )!;
  keepEditing.click();
  await app.settle();
  expect(app.document.activeElement).toBe(reload);
  expect(laneLimit.value).toBe("12");
  expect(refreshed.querySelector<HTMLElement>(".worker-stale")?.hidden).toBeFalse();

  editor.removeAttribute("open");
  const draft = refreshed.querySelector<HTMLElement>(".worker-draft");
  expect(draft?.hidden).toBe(false);
  expect(draft?.closest("details")).toBeNull();
  expect(draft?.textContent).toContain("Save or reload settings before changing admission");
  expect(refreshed.querySelector<HTMLInputElement>("[data-worker-action=admission]")?.disabled).toBeTrue();
});

test("the Repositories jump focuses its destination without mutating settings", async () => {
  const { app } = await workers();
  const jump = app.document.querySelector<HTMLAnchorElement>("[data-settings-jump=repositories]")!;
  jump.focus();
  jump.click();
  await app.settle();
  expect(app.document.activeElement).toBe(app.document.getElementById("repositories"));
  expect(jump.getAttribute("aria-current")).toBe("location");
  expect(app.preview.state.writes).toEqual([]);
});

test("removing a worker requires the native confirmation and discards the card after success", async () => {
  const { app, cards } = await workers();
  const remote = workerCard(cards, "Remote GPU");
  const remove = remote.querySelector<HTMLButtonElement>("[data-worker-action='remove']")!;
  remove.click();
  await app.settle();
  const dialog = [...app.document.querySelectorAll<HTMLDialogElement>("dialog")].find((candidate) =>
    candidate.textContent?.includes("Remove Remote GPU builders"),
  )!;
  expect(dialog.hasAttribute("open")).toBe(true);
  const cancel = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!;
  expect(cancel).not.toBeUndefined();
  cancel.click();
  await app.settle();
  expect(app.preview.state.environmentMutations).toHaveLength(0);
  expect(remote.isConnected).toBe(true);

  remote.querySelector<HTMLButtonElement>("[data-worker-action='remove']")!.click();
  await app.settle();
  const confirm = [...app.document.querySelectorAll<HTMLDialogElement>("dialog")]
    .find((candidate) => candidate.hasAttribute("open") && candidate.textContent?.includes("Remove Remote GPU"))!
    .querySelector<HTMLButtonElement>(".btn-danger")!;
  expect(confirm.textContent).toBe("Remove worker");
  confirm.click();
  await app.settle();
  expect(app.preview.state.environmentMutations.at(-1)).toMatchObject({ action: "remove", id: "remote-gpu" });
  expect(remote.isConnected).toBe(false);
  expect(app.document.querySelector("#environment-message")?.textContent).toContain("Worker removed.");
});

test("closing host-key confirmation restores focus to the worker if the candidate disappears", async () => {
  const { app, cards } = await workers();
  const card = workerCard(cards, "WSL");
  card.querySelector("details.worker-section")!.setAttribute("open", "");
  const approve = card.querySelector<HTMLButtonElement>("[data-worker-action=approve]")!;
  approve.click();
  await app.settle();
  const dialog = app.document.querySelector("dialog[open]")!;
  expect(dialog.textContent).toContain("Approve host key");
  Object.assign(app.preview.state.environments.find((worker) => worker.id === "wsl")!, { hostKeyCandidate: null });
  await app.client.refreshEnvironments(true);
  const cancel = dialog.querySelector<HTMLButtonElement>("button")!;
  expect(cancel.textContent).toBe("Cancel");
  cancel.click();
  await app.settle();
  expect(app.document.activeElement).toBe(card);
  expect(app.preview.state.environmentMutations).toEqual([]);
});

test("repository removal reports why it cannot proceed while a policy save is pending", async () => {
  const { app } = await workers();
  const selected = app.document.querySelector(".repo-card")!;
  selected.setAttribute("open", "");
  const response = Promise.withResolvers<Response>();
  app.hooks.push((path) => (path === "/dashboard/api/repositories/settings" ? response.promise : undefined));
  const checks = selected.querySelector<HTMLTextAreaElement>("textarea")!;
  checks.value = "test";
  checks.dispatchEvent(new app.window.Event("change", { bubbles: true }));
  selected.querySelector<HTMLButtonElement>("button[aria-label^=Remove]")!.click();
  expect(app.document.querySelector("#repository-message")?.textContent).toContain("Settings are still saving");
  expect(app.preview.state.writes).toEqual([]);
  response.resolve(Response.json({ status: "updated" }));
  await app.settle();
});

test("a worker that disappears from the registry stays read-only until explicitly discarded", async () => {
  const { app, cards } = await workers();
  const wsl = workerCard(cards, "WSL");
  wsl.querySelector<HTMLInputElement>("input[data-worker-action='admission']")!.focus();
  app.preview.state.environments.splice(
    app.preview.state.environments.findIndex((environment) => environment.id === "wsl"),
    1,
  );
  await app.client.refreshEnvironments(true);
  await app.settle();
  const removed = workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "WSL");
  expect(removed).toBe(wsl);
  expect(removed.textContent).toContain("Removed");
  expect(removed.textContent).toContain("Worker removed. Settings are shown for reference only.");
  const admission = removed.querySelector<HTMLInputElement>("input[data-worker-action='admission']")!;
  expect(admission.getAttribute("aria-disabled")).toBe("true");
  admission.blur();
  expect(admission.disabled).toBe(true);
  const discard = removed.querySelector<HTMLButtonElement>("[data-worker-action='reload']")!;
  expect(discard.textContent).toBe("Discard removed worker settings");
  expect(discard.disabled).toBe(false);
  const enabled = [...removed.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input,button")]
    .filter((control) => control !== discard && !control.disabled)
    .map((control) => control.getAttribute("data-worker-action") ?? control.name ?? control.textContent);
  expect(enabled).toEqual([]);
  discard.click();
  await app.settle();
  expect(
    [...app.document.querySelectorAll<HTMLElement>(".worker-card")].find((candidate) =>
      candidate.querySelector(".worker-title")?.textContent?.startsWith("WSL"),
    ),
  ).toBeUndefined();
});

test("test connection keeps focus while a poll updates observed status", async () => {
  const { app, cards } = await workers();
  const remote = workerCard(cards, "Remote GPU");
  const testConnection = remote.querySelector<HTMLButtonElement>("[data-worker-action='test']")!;
  testConnection.focus();
  testConnection.click();
  await app.settle();
  expect(app.preview.state.environmentMutations.at(-1)).toMatchObject({ action: "test", id: "remote-gpu" });
  Object.assign(app.preview.state.environments.find((worker) => worker.id === "remote-gpu")!, { status: "ready" });
  await app.client.refreshEnvironments(true);
  await app.settle();
  const refreshed = workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "Remote GPU");
  expect(app.document.activeElement?.getAttribute("data-worker-action")).toBe("test");
  expect(refreshed.querySelector("[data-worker-action='test']")).toBe(testConnection);
  expect(testConnection.disabled).toBeFalse();
  expect(refreshed.querySelector(".worker-state .badge")?.textContent).toBe("Ready");
  expect(refreshed.querySelector<HTMLElement>(".worker-stale")?.hidden).toBeTrue();
});

test("adding an SSH worker omits blank optional placeholders", async () => {
  const { app } = await workers();
  const form = app.document.querySelector<HTMLFormElement>("#environment-add")!;
  (form.closest("details") as HTMLDetailsElement).setAttribute("open", "");
  const label = form.querySelector<HTMLInputElement>("input[name='label']")!;
  const host = form.querySelector<HTMLInputElement>("input[name='host']")!;
  label.value = "Sanitized builder";
  host.value = "builder.example.com";
  form.dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
  await app.settle();
  const mutation = app.preview.state.environmentMutations.at(-1) as {
    action: string;
    input: { label: string; connection: Record<string, unknown> };
  };
  expect(mutation.action).toBe("add");
  expect(mutation.input.label).toBe("Sanitized builder");
  expect(mutation.input.connection).toEqual({ host: "builder.example.com" });
  for (const key of ["user", "port", "wslDistribution", "runtimePath", "workspaceRoot", "cacheRoot", "entrypoint"])
    expect(mutation.input.connection).not.toHaveProperty(key);
});

test("a revision-conflict response blocks worker actions before the next poll", async () => {
  const { app, cards } = await workers();
  const card = workerCard(cards, "WSL");
  card.querySelector("details.worker-section")!.setAttribute("open", "");
  const label = card.querySelector<HTMLInputElement>("input[name=label]")!;
  const save = card.querySelector<HTMLButtonElement>("[data-worker-action=save]")!;
  const conflict = "Worker settings changed. Reload saved settings before editing.";
  let writes = 0;
  app.hooks.push((path, init) => {
    if (path !== "/dashboard/api/environments" || init.method !== "POST") return;
    writes++;
    return Promise.resolve(Response.json({ error: conflict, code: "environment_conflict" }, { status: 409 }));
  });
  label.value = "Unsaved worker label";
  label.dispatchEvent(new app.window.Event("input", { bubbles: true }));
  save.focus();
  const form = card.querySelector("form")!;
  form.dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
  await app.settle();
  expect(writes).toBe(1);
  expect(app.document.activeElement).toBe(save);
  expect(save.getAttribute("aria-disabled")).toBe("true");
  expect(card.querySelector<HTMLElement>(".worker-stale")?.hidden).toBeFalse();
  expect(label.value).toBe("Unsaved worker label");
  expect(card.querySelector<HTMLElement>(".worker-feedback")?.hidden).toBeTrue();
  form.dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
  await app.settle();
  expect(writes).toBe(1);

  const reload = card.querySelector<HTMLButtonElement>("[data-worker-action=reload]")!;
  const discardAndReload = async () => {
    reload.focus();
    reload.click();
    await app.settle();
    const discard = [...app.document.querySelectorAll<HTMLButtonElement>("dialog[open] button")].find(
      (button) => button.textContent === "Discard edits",
    )!;
    discard.click();
    await app.settle();
  };
  await discardAndReload();
  expect(label.value).toBe("Unsaved worker label");
  expect(save.disabled).toBeTrue();
  expect(card.querySelector<HTMLElement>(".worker-stale")?.hidden).toBeFalse();
  expect(card.querySelector<HTMLElement>(".worker-feedback")?.hidden).toBeTrue();

  const worker = app.preview.state.environments.find((entry) => entry.id === "wsl")!;
  Object.assign(worker, { label: "New saved label", revision: worker.revision + 1 });
  await discardAndReload();
  expect(app.document.activeElement).toBe(reload);
  expect(label.value).toBe("New saved label");
  expect(save.disabled).toBeFalse();
  expect(card.querySelector<HTMLElement>(".worker-stale")?.hidden).toBeTrue();
  expect(writes).toBe(1);
});

test("a stale worker revision reports a conflict and preserves the draft", async () => {
  const { app, cards } = await workers();
  const card = workerCard(cards, "WSL");
  const editor = card.querySelector<HTMLDetailsElement>("details.worker-section")!;
  editor.setAttribute("open", "");
  const laneLimit = card.querySelector<HTMLInputElement>("input[name='laneLimit']")!;
  laneLimit.value = "11";
  laneLimit.dispatchEvent(new app.window.Event("input", { bubbles: true }));
  (app.preview.state.environments.find((environment) => environment.id === "wsl") as { revision: number }).revision =
    99;
  const form = card.querySelector<HTMLFormElement>("form")!;
  form.dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
  await app.settle();
  expect(workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "WSL").textContent).toContain(
    "Unable to change compute environment",
  );
  const refreshed = workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "WSL");
  expect(refreshed.querySelector<HTMLInputElement>("input[name='laneLimit']")?.value).toBe("11");
  expect(refreshed.querySelector<HTMLElement>(".worker-draft")?.hidden).toBe(false);
});
