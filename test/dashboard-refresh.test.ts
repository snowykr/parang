import { expect, test } from "bun:test";
import { createDashboardHandler, type DashboardControl, type DashboardStatus } from "../src/http/dashboard.js";
import type { DashboardComputeEnvironment } from "../src/http/dashboard-environments.js";
import { createDashboardApp } from "./fixtures/dashboard-app.js";
import { emptyDashboardStatus } from "./fixtures/dashboard-ui.js";

test("preview management uses durable CAS through the real dashboard handler", async () => {
  const app = await createDashboardApp();
  const repo = app.preview.state.repositories.find((item) => item.id === "repo-acme-api")!;
  const preferences = { enabled: repo.enabled, requiredCiChecks: [...(repo.requiredCiChecks ?? [])] };
  await app.click("[data-tab=repositories]");
  const input = app.document.querySelector<HTMLInputElement>(
    'input[data-managed][data-repository-id="repo-acme-api"]',
  )!;
  expect(input.checked).toBe(true);
  expect(input.getAttribute("aria-disabled")).toBe("false");
  input.checked = false;
  input.dispatchEvent(new app.window.Event("change", { bubbles: true }));
  await app.settle();
  expect(input.checked).toBe(false);
  expect(repo.managed).toBe(false);
  expect(repo.managementRevision).toBe(1);
  expect(app.requests).toContain("POST /dashboard/api/repositories/management");
  expect({ enabled: repo.enabled, requiredCiChecks: repo.requiredCiChecks }).toEqual(preferences);
  const request = (id: string, managed: boolean, revision: number) =>
    app.preview.handler(
      new Request("http://localhost/dashboard/api/repositories/management", {
        method: "POST",
        headers: { authorization: app.preview.auth, "content-type": "application/json" },
        body: JSON.stringify({ repositoryId: id, managed, expectedRevision: revision }),
      }),
    );
  const stale = await request(repo.id, true, 0);
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ code: "management_conflict", managed: false, revision: 1 });
  expect(repo.managed).toBe(false);
  expect((await request("missing", true, 0)).status).toBe(404);
  const unchanged = await request(repo.id, false, 1);
  expect(await unchanged.json()).toEqual({ status: "updated", managed: false, revision: 1 });
  input.checked = true;
  input.dispatchEvent(new app.window.Event("change", { bubbles: true }));
  await app.settle();
  expect(input.checked).toBe(true);
  expect(repo.managementRevision).toBe(2);
  expect({ enabled: repo.enabled, requiredCiChecks: repo.requiredCiChecks }).toEqual(preferences);
});

test.each([
  "submission",
  "request epoch",
] as const)("completed hide keeps a newer same-head %s visible after a stale confirmation", async (change) => {
  const app = await createDashboardApp();
  const fixture = app.preview.state.cards.find((card) => card.kind === "COMPLETED" && card.pullRequestNumber === 308);
  if (!fixture || fixture.kind !== "COMPLETED") throw new Error("completed fixture missing");
  const original = {
    ...fixture,
    submittedAt: "2026-08-20T00:01:00.123+09:00",
    dismissalEpoch: "2026-08-19T23:00:00.456+09:00",
  };
  const index = app.preview.state.cards.indexOf(fixture);
  app.preview.state.cards.splice(index, 1, original);
  await app.client.refresh(true);
  const label = '[aria-label="Hide completed card for acme/api #308"]';
  const requests: unknown[] = [];
  const statuses: number[] = [];
  app.hooks.push((path, init) => {
    if (path !== "/dashboard/api/dismiss-completed") return undefined;
    requests.push(JSON.parse(String(init.body)));
    const headers = new Headers(init.headers);
    headers.set("authorization", app.preview.auth);
    return app.preview
      .handler(new Request(new URL(path, "http://localhost"), { ...init, headers }))
      .then((response) => {
        statuses.push(response.status);
        return response;
      });
  });
  await app.click(label);
  const replacement =
    change === "submission"
      ? { ...original, submittedAt: "2026-08-20T00:01:01.123+09:00" }
      : { ...original, dismissalEpoch: "2026-08-20T23:00:00.456+09:00" };
  app.preview.state.cards.splice(index, 1, replacement);
  await app.client.refresh(true);
  const confirm = app.document.querySelector<HTMLButtonElement>(
    'dialog[aria-labelledby="confirm-dialog-title"] .btn-danger',
  )!;
  confirm.click();
  confirm.click();
  await app.settle();
  expect(requests).toEqual([
    {
      repositoryId: original.repositoryId,
      pullRequestNumber: original.pullRequestNumber,
      headSha: original.headSha,
      submittedAt: original.submittedAt,
      dismissalEpoch: original.dismissalEpoch,
    },
  ]);
  expect(statuses).toEqual([409]);
  expect(app.preview.state.cards).toContain(replacement);
  expect(app.document.querySelector(label)).not.toBeNull();
  expect(app.document.activeElement?.id).toBe("board-filter-trigger");
});

test("background refresh waits behind the Overview filter dialog and never widens an applied filter", async () => {
  const app = await createDashboardApp();
  const statusRequests = () => app.requests.filter((request) => request === "GET /dashboard/api/status").length;
  const template = app.preview.state.cards.find((card) => card.kind === "QUEUED" && card.repositoryId === "acme/cli")!;
  const added = {
    ...template,
    repositoryId: "acme/new",
    repositoryLabel: "acme/new",
    pullRequestNumber: 900,
    pullRequestUrl: "https://github.com/acme/new/pull/900",
    jobId: "job-queued-new-900",
  } as (typeof app.preview.state.cards)[number];
  const addedLink = `#board a[href="${added.pullRequestUrl}"]`;

  await app.openBoardFilter();
  expect(app.document.querySelector("#board-filter-dialog")?.hasAttribute("open")).toBe(true);
  expect(app.document.activeElement?.id).toBe("board-sort-toggle");
  await app.click("#board-sort-toggle");
  await app.toggleFilterRepository("acme/cli", true);
  const draft = app.filterRepositoryRows();
  const before = statusRequests();

  app.preview.state.cards.push(added);
  await app.client.refresh();
  await app.settle();
  expect(statusRequests()).toBe(before);
  expect(app.client.state.refreshPending).toBe(true);
  expect(app.filterRepositoryRows()).toEqual(draft);
  expect(app.document.querySelector("#board-sort-toggle")?.getAttribute("aria-pressed")).toBe("true");
  expect(app.document.activeElement?.id).toBe("board-sort-toggle");
  expect(app.client.state.cardSortDirection).toBe("desc");

  await app.applyFilter();
  expect(app.document.querySelector("#board-filter-dialog")?.hasAttribute("open")).toBe(false);
  expect(statusRequests()).toBe(before + 1);
  expect(app.client.state.refreshPending).toBe(false);
  expect(app.client.state.cardSortDirection).toBe("asc");
  expect(app.document.activeElement?.id).toBe("board-filter-trigger");
  // A repository first seen while filtered stays out of the applied view.
  expect(app.document.querySelector(addedLink)).toBeNull();
  expect(app.document.querySelector('#board a[href="https://github.com/acme/cli/pull/319"]')).not.toBeNull();
  expect(app.document.querySelector('#board a[href="https://github.com/acme/api/pull/131"]')).toBeNull();

  await app.client.refresh();
  await app.settle();
  expect(statusRequests()).toBe(before + 2);
  expect(app.document.querySelector(addedLink)).toBeNull();
  expect(app.document.querySelector("#board-filter-trigger")?.getAttribute("data-active")).toBe("true");

  await app.openBoardFilter();
  expect(app.filterRepositoryRows().find((row) => row.id === "acme/new")).toEqual({
    id: "acme/new",
    label: "acme/new",
    checked: false,
  });
  expect(
    app
      .filterRepositoryRows()
      .filter((row) => row.checked)
      .map((row) => row.id),
  ).toEqual(["acme/cli"]);
  await app.selectAllRepositories();
  await app.applyFilter();
  expect(app.document.querySelector(addedLink)).not.toBeNull();
  expect(app.document.querySelector('#board a[href="https://github.com/acme/api/pull/131"]')).not.toBeNull();
});

test("repository management waits for acknowledgement and reloads after a stale CAS", async () => {
  const app = await createDashboardApp();
  const repo = app.preview.state.repositories.find(
    (item) => item.id === "repo-acme-api",
  )! as (typeof app.preview.state.repositories)[number] & { managed: boolean; managementRevision: number };
  repo.managed = true;
  repo.managementRevision = 1;
  await app.click("[data-tab=repositories]");
  const input = app.document.querySelector<HTMLInputElement>(
    'input[data-managed][data-repository-id="repo-acme-api"]',
  )!;
  const card = input.closest("details")!;
  card.open = true;
  const auto = card.querySelector<HTMLInputElement>("input[data-enabled]")!;
  const originalAuto = auto.checked;
  const pending = deferred<Response>();
  const requests: unknown[] = [];
  app.hooks.push((path, init) => {
    if (path !== "/dashboard/api/repositories/management") return undefined;
    requests.push(JSON.parse(String(init.body)));
    return pending.promise;
  });
  input.focus();
  input.checked = false;
  input.dispatchEvent(new app.window.Event("change", { bubbles: true }));
  expect(input.checked).toBe(true);
  expect(input.getAttribute("aria-busy")).toBe("true");
  expect(requests).toEqual([{ repositoryId: repo.id, managed: false, expectedRevision: 1 }]);
  repo.managed = false;
  repo.managementRevision = 2;
  pending.resolve(Response.json({ status: "updated", managed: false, revision: 2 }));
  await app.settle();
  expect(input.checked).toBe(false);
  expect(auto.checked).toBe(originalAuto);
  expect(app.document.activeElement).toBe(input);
  expect(card.textContent).toContain("publication may continue to drain");
  app.hooks.length = 0;
  app.hooks.push((path) =>
    path === "/dashboard/api/repositories/management"
      ? Promise.resolve(
          Response.json({ error: "Repository management changed.", code: "management_conflict" }, { status: 409 }),
        )
      : undefined,
  );
  repo.managed = true;
  repo.managementRevision = 3;
  input.checked = true;
  input.dispatchEvent(new app.window.Event("change", { bubbles: true }));
  await app.settle();
  expect(input.checked).toBe(true);
  expect(app.document.querySelector("#repository-message")?.textContent).toContain("Repository management changed.");
  expect(auto.checked).toBe(originalAuto);
});

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

type Dialog = { open: boolean };
type RefreshState = { busy: number; refreshPending: boolean; refreshSequence: number; refreshInFlight: number };
type Refresh = (force?: boolean) => Promise<void>;
type DashboardScriptHarness = {
  state: RefreshState;
  stopDialog: Dialog;
  dismissDialog: Dialog;
  pending: Deferred<unknown>[];
  drawn: unknown[];
  errors: string[];
  refresh: Refresh;
};

function deferred<T>(): Deferred<T> {
  let resolve!: Deferred<T>["resolve"];
  let reject!: Deferred<T>["reject"];
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function emptyStatus(): DashboardStatus {
  return {
    cards: [],
    jobs: [],
    waitingForCi: [],
    completedReviews: [],
    queueDepth: 0,
    reviewActivity: emptyDashboardStatus.reviewActivity,
  };
}

async function dashboardScript(): Promise<string> {
  const controls: DashboardControl = {
    status: emptyStatus,
    setPriority: () => "updated",
    cancel: async (): Promise<"cancelled"> => "cancelled",
    dismissMerged: () => "dismissed",
    dismissCompleted: () => "dismissed",
  };
  const page = await (await createDashboardHandler({ controls })(new Request("http://localhost/dashboard"))).text();
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  if (script === undefined) throw new Error("dashboard script is missing");
  return script;
}

function refreshSource(script: string): string {
  const refreshStart = script.indexOf("function overviewRefreshBlocked");
  const openStopStart = script.indexOf("function openStop", refreshStart);
  if (refreshStart < 0 || openStopStart < 0) throw new Error("dashboard refresh function is missing");
  return script.slice(refreshStart, openStopStart);
}

function makeRefresh(
  source: string,
  state: RefreshState,
  stopDialog: Dialog,
  dismissDialog: Dialog,
  drawCards: (status: unknown) => void,
  call: (...args: unknown[]) => Promise<unknown>,
  say: (node: unknown, text: string, error?: boolean) => void,
): Refresh {
  const createRefresh = new Function(
    "state",
    "$",
    "document",
    "boardCardMutations",
    "drawCards",
    "call",
    "say",
    "message",
    `${source};return refresh;`,
  ) as (...args: unknown[]) => Refresh;
  const lookup = (id: string): Dialog | undefined => {
    if (id === "stop-dialog") return stopDialog;
    if (id === "dismiss-dialog") return dismissDialog;
    return undefined;
  };
  const documentStub = {
    querySelector: (selector: string) =>
      selector.startsWith("dialog[open]") && (stopDialog.open || dismissDialog.open) ? { open: true } : null,
  };
  return createRefresh(state, lookup, documentStub, 0, drawCards, call, say, {});
}

async function makeHarness(): Promise<DashboardScriptHarness> {
  const source = refreshSource(await dashboardScript());
  const state: RefreshState = { busy: 0, refreshPending: false, refreshSequence: 0, refreshInFlight: 0 };
  const stopDialog: Dialog = { open: false };
  const dismissDialog: Dialog = { open: false };
  const pending: Deferred<unknown>[] = [];
  const drawn: unknown[] = [];
  const errors: string[] = [];
  const call = (..._args: unknown[]): Promise<unknown> => {
    const request = deferred<unknown>();
    pending.push(request);
    return request.promise;
  };
  const say = (_node: unknown, text: string, error = false): void => {
    if (error) errors.push(text);
  };
  return {
    state,
    stopDialog,
    dismissDialog,
    pending,
    drawn,
    errors,
    refresh: makeRefresh(source, state, stopDialog, dismissDialog, (status) => drawn.push(status), call, say),
  };
}

class WorkerElement {
  constructor(
    readonly tagName: string,
    readonly document: { activeElement: WorkerElement | null },
  ) {}
  children: WorkerElement[] = [];
  textContent = "";
  placeholder = "";
  defaultValue = "";
  defaultChecked = false;
  selected = false;
  checked = false;
  disabled = false;
  hidden = false;
  readOnly = false;
  className = "";
  name = "";
  type = "";
  readonly attributes = new Map<string, string>();
  readonly dataset: Record<string, string> = {};
  onclick?: () => Promise<void> | undefined;
  oninput?: (event: { target: WorkerElement }) => void;
  onchange?: () => void;
  onsubmit?: (event: { currentTarget: WorkerElement; preventDefault: () => void }) => Promise<void>;
  parent: WorkerElement | undefined;
  private valueOverride: string | undefined;
  get value(): string {
    return this.valueOverride ?? this.children.find((child) => child.selected)?.value ?? String(this.defaultValue);
  }
  set value(value: string | number) {
    this.valueOverride = String(value);
  }
  get valueAsNumber(): number {
    return this.value.trim() === "" ? NaN : Number(this.value);
  }
  readonly classList = {
    contains: (name: string) => this.className.split(/\s+/).includes(name),
    add: (name: string) => {
      this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), name])].join(" ");
    },
    remove: (name: string) => {
      this.className = this.className
        .split(/\s+/)
        .filter((item) => item && item !== name)
        .join(" ");
    },
    toggle: (name: string, enabled: boolean) => {
      const names = new Set(this.className.split(/\s+/).filter(Boolean));
      if (enabled) names.add(name);
      else names.delete(name);
      this.className = [...names].join(" ");
    },
  };
  prepend(...nodes: (WorkerElement | string)[]) {
    const before = this.children[0] ?? null;
    for (const node of nodes) {
      if (typeof node === "string") {
        const text = new WorkerElement("text", this.document);
        text.textContent = node;
        this.insertBefore(text, before);
      } else this.insertBefore(node, before);
    }
  }
  replaceChildren(...nodes: (WorkerElement | string)[]) {
    this.children = [];
    this.append(...nodes);
  }
  matches(selector: string) {
    if (selector.startsWith("input")) {
      if (this.tagName !== "input") return false;
      return !selector.includes(":not([type=checkbox])") || this.type !== "checkbox";
    }
    return this.tagName === selector;
  }
  addEventListener() {}
  reportValidity() {
    return true;
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  append(...nodes: (WorkerElement | string)[]) {
    for (const node of nodes) {
      if (typeof node === "string") {
        const text = new WorkerElement("text", this.document);
        text.textContent = node;
        this.insertBefore(text, null);
      } else this.insertBefore(node, null);
    }
  }
  insertBefore(node: WorkerElement, before: WorkerElement | null) {
    const index = before === null ? this.children.length : this.children.indexOf(before);
    this.children.splice(index, 0, node);
    node.parent = this;
  }
  contains(node: WorkerElement | null) {
    return node !== null && workerNodes(this).includes(node);
  }
  focus() {
    if (!this.disabled && !this.hidden) this.document.activeElement = this;
  }
  blur() {
    if (this.document.activeElement === this) this.document.activeElement = null;
  }
  remove() {
    if (!this.parent) return;
    if (this.contains(this.document.activeElement)) this.document.activeElement = null;
    this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = undefined;
  }
  replaceWith(node: WorkerElement) {
    this.parent?.insertBefore(node, this);
    this.remove();
  }
  querySelector(selector: string) {
    if (selector.startsWith("."))
      return workerNodes(this).find((element) => element.classList.contains(selector.slice(1)));
    return workerNodes(this).find((element) => element.tagName === selector);
  }
  querySelectorAll(selector: string) {
    const tags = selector.split(",");
    return workerNodes(this).filter((element) => tags.includes(element.tagName));
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  reset() {
    for (const field of workerNodes(this)) {
      if (field.tagName === "input") {
        field.valueOverride = undefined;
        field.checked = field.defaultChecked;
      }
    }
  }
}

function workerNodes(root: WorkerElement): WorkerElement[] {
  return [root, ...root.children.flatMap(workerNodes)];
}

function workerField(root: WorkerElement, name: string): WorkerElement {
  const field = workerNodes(root).find((node) => node.name === name);
  if (!field) throw new Error(`Missing worker form field: ${name}`);
  return field;
}

function editWorkerField(form: WorkerElement, name: string, value: string) {
  const target = workerField(form, name);
  target.value = value;
  form.oninput?.({ target });
}

function submitWorkerForm(form: WorkerElement) {
  if (!form.onsubmit) throw new Error("Missing worker form submit handler");
  return form.onsubmit({ currentTarget: form, preventDefault: () => {} });
}

async function makeWorkerHarness() {
  const script = await dashboardScript();
  const start = script.indexOf("let environmentSequence=");
  const end = script.indexOf("void refreshEnvironments();setInterval", start);
  const say = script.indexOf("function say(");
  const call = script.indexOf("async function call(", say);
  const json = script.indexOf("function jsonOptions(", call);
  const busy = script.indexOf("function busyElement(", json);
  if ([start, end, say, call, json, busy].some((position) => position < 0))
    throw new Error("Dashboard worker script is missing");
  const requests: (Deferred<unknown> & { method: string; body?: unknown })[] = [];
  const document = {
    activeElement: null as WorkerElement | null,
    createElement: (name: string) => new WorkerElement(name, document),
  };
  const confirmations: string[] = [];
  const storage = new Map<string, string>();
  let workerActivityRefreshes = 0;
  const nodes = new Map<string, WorkerElement>();
  const node = (id: string) => {
    let element = nodes.get(id);
    if (!element) {
      element = document.createElement(id === "environment-add" ? "form" : "div");
      if (id === "environment-add-feedback") element.hidden = true;
      nodes.set(id, element);
    }
    return element;
  };
  const iconSvg = () => document.createElement("svg");
  const badge = (text: string, tone = "neutral") => {
    const element = document.createElement("span");
    element.className = "badge tone-" + tone;
    element.textContent = String(text);
    return element;
  };
  const uiTime = () => null;
  const uiSwitch = ({
    label,
    checked,
    name,
    visibleLabel = false,
    onChange,
  }: {
    label: string;
    checked?: boolean;
    name?: string;
    visibleLabel?: boolean;
    onChange?: (value: boolean, input: WorkerElement) => void;
  }) => {
    const wrap = document.createElement("label");
    wrap.className = "ui-switch";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = checked === true;
    input.name = name ?? "";
    input.setAttribute("role", "switch");
    input.setAttribute("aria-label", label);
    input.onchange = () => onChange?.(input.checked, input);
    if (visibleLabel) {
      const text = document.createElement("span");
      text.textContent = label;
      wrap.append(text);
    }
    wrap.insertBefore(input, wrap.children[0] ?? null);
    return wrap;
  };
  const confirmDialog = async ({
    title,
    copy,
  }: {
    title: string;
    copy: string;
    confirmLabel?: string;
    cancelLabel?: string;
    danger?: boolean;
  }) => {
    confirmations.push(title + " " + copy);
    return true;
  };
  const refresh = new Function(
    "document",
    "window",
    "call",
    "$",
    "iconSvg",
    "badge",
    "uiTime",
    "uiSwitch",
    "confirmDialog",
    "refreshWorkerActivity",
    "localStorage",
    `${script.slice(say, call)}${script.slice(json, busy)}${script.slice(start, end)};return refreshEnvironments;`,
  )(
    document,
    {
      navigator: {
        locks: { request: async (_name: string, _options: unknown, callback: () => unknown) => callback() },
      },
    },
    (path: string, options: { method: string; body?: string }) => {
      if (path.startsWith("/dashboard/api/environment-requeue?"))
        return Promise.resolve({ targets: [], operations: [] });
      expect(path).toBe("/dashboard/api/environments");
      const request = deferred<unknown>();
      requests.push({ ...request, method: options.method, body: options.body && JSON.parse(options.body) });
      return request.promise;
    },
    node,
    iconSvg,
    badge,
    uiTime,
    uiSwitch,
    confirmDialog,
    () => {
      workerActivityRefreshes++;
    },
    {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  ) as Refresh;
  return {
    refresh,
    requests,
    node,
    document,
    confirmations,
    getWorkerActivityRefreshes: () => workerActivityRefreshes,
  };
}

const localWorker: DashboardComputeEnvironment = {
  id: "local",
  label: "Local",
  kind: "local",
  enabled: false,
  laneLimit: 3,
  priority: 0,
  revision: 2,
  configuredLanes: 3,
  onlineLanes: 0,
  availableLanes: 0,
  running: 2,
  reserved: 1,
  unresolved: 0,
  hasHeldWorktrees: false,
  status: "offline",
  connection: null,
  lastContact: null,
  diagnostic: "Start parang-review-worker",
  pinnedHostKey: null,
  hostKeyCandidate: null,
  effectiveExecutionMode: null,
  effectiveWslDistribution: null,
};

const sshWorker: DashboardComputeEnvironment = {
  ...localWorker,
  id: "remote",
  label: "<img onerror=alert(1)>",
  kind: "ssh",
  enabled: true,
  priority: 7,
  configuredLanes: 5,
  laneLimit: 5,
  running: 1,
  reserved: 0,
  unresolved: 2,
  connection: { host: "worker", executionMode: "auto", user: "custom", port: 2222 },
  hostKeyCandidate: { fingerprint: "SHA256:pending" },
};

function workerSnapshot(environments: DashboardComputeEnvironment[], reasons: string[] = []) {
  return { environments, admissionHold: { held: reasons.length > 0, reasons } };
}

function workerForm(card: WorkerElement): WorkerElement {
  const form = workerNodes(card).find((node) => node.tagName === "form");
  if (!form) throw new Error("Missing worker form");
  return form;
}

function workerStatus(root: WorkerElement, className: string): WorkerElement {
  const message = workerNodes(root).find((element) => element.classList.contains(className));
  if (!message) throw new Error(`Missing worker status: ${className}`);
  expect(message.attributes.get("role")).toBe("status");
  return message;
}

function workerAction(root: WorkerElement, action: string): WorkerElement {
  const button = workerNodes(root).find((element) => element.dataset.workerAction === action);
  if (!button?.onclick) throw new Error(`Missing worker action: ${action}`);
  return button;
}

test("a lane-only worker edit sends a sparse revision-fenced patch and shows saved feedback after refresh", async () => {
  const { refresh, requests, node } = await makeWorkerHarness();
  const initial = refresh();
  requests[0]!.resolve(workerSnapshot([localWorker, sshWorker]));
  await initial;
  const root = node("environments");
  const card = root.children[1]!;
  const form = workerForm(card);
  expect(workerNodes(form).find((element) => element.dataset.workerAction === "save")?.type).toBe("submit");
  expect(workerStatus(card, "worker-feedback").hidden).toBeTrue();
  expect(workerStatus(card, "worker-draft").hidden).toBeTrue();
  expect(workerField(form, "laneLimit").value).toBe("5");
  editWorkerField(form, "laneLimit", "10");
  expect(workerStatus(card, "worker-draft").hidden).toBeFalse();
  const save = submitWorkerForm(form);
  expect(requests[1]!.method).toBe("POST");
  expect(requests[1]!.body).toEqual({ action: "update", id: "remote", expectedRevision: 2, patch: { laneLimit: 10 } });
  const saved = { ...sshWorker, laneLimit: 10, configuredLanes: 10, revision: 3 };
  requests[1]!.resolve({ status: "updated", environment: saved });
  await Promise.resolve();
  expect(requests[2]?.method).toBe("GET");
  requests[2]!.resolve(workerSnapshot([localWorker, saved]));
  await save;
  const refreshed = root.children[1]!;
  expect(workerField(refreshed, "laneLimit").value).toBe("10");
  expect(node("environment-summary").textContent).toContain("0 online / 13 configured");
  const feedback = workerStatus(refreshed, "worker-feedback");
  expect(feedback.hidden).toBeFalse();
  expect(feedback.textContent).toContain("Worker settings saved");
  expect(feedback.classList.contains("error")).toBeFalse();
  expect(workerStatus(refreshed, "worker-draft").hidden).toBeTrue();
  expect(workerStatus(root.children[0]!, "worker-feedback").hidden).toBeTrue();
});

test("environment saves preserve edits typed during requests and conflict responses", async () => {
  const { refresh, requests, node } = await makeWorkerHarness();
  const initial = refresh();
  requests[0]!.resolve(workerSnapshot([localWorker, sshWorker]));
  await initial;
  const root = node("environments");
  const card = root.children[1]!;
  const form = workerForm(card);
  editWorkerField(form, "laneLimit", "10");
  const save = submitWorkerForm(form);
  editWorkerField(form, "laneLimit", "11");
  const saved = { ...sshWorker, laneLimit: 10, configuredLanes: 10, revision: 3 };
  requests[1]!.resolve({ status: "updated", environment: saved });
  await Promise.resolve();
  requests[2]!.resolve(workerSnapshot([localWorker, saved]));
  await save;
  expect(root.children[1]).toBe(card);
  expect(workerField(form, "laneLimit").value).toBe("11");

  const stale = submitWorkerForm(form);
  expect(requests[3]!.body).toEqual({ action: "update", id: "remote", expectedRevision: 3, patch: { laneLimit: 11 } });
  const conflict = "Worker settings changed. Reload saved settings.";
  requests[3]!.reject(new Error(conflict));
  await stale;
  const feedback = workerStatus(card, "worker-feedback");
  expect(feedback.textContent).toBe(conflict);
  expect(feedback.classList.contains("error")).toBeTrue();
  expect(feedback.hidden).toBeFalse();
  expect(workerStatus(root.children[0]!, "worker-feedback").hidden).toBeTrue();
  expect(node("environment-message").textContent).toBe("");
  const poll = refresh();
  requests[4]!.resolve(workerSnapshot([localWorker, { ...saved, priority: 8, revision: 4 }]));
  await poll;
  expect(root.children[1]).toBe(card);
  expect(workerField(form, "laneLimit").value).toBe("11");
  expect(workerStatus(card, "worker-draft").hidden).toBeFalse();
});

test("environment polling rejects stale replies and preserves dirty form nodes while updating truthful totals", async () => {
  const { refresh, requests, node } = await makeWorkerHarness();
  const old = refresh();
  const skipped = refresh();
  expect(requests).toHaveLength(1);
  await skipped;
  const newer = refresh(true);
  requests[1]!.resolve(workerSnapshot([localWorker, sshWorker], ["update"]));
  await newer;
  const cards = [...node("environments").children];
  requests[0]!.resolve(workerSnapshot([{ ...localWorker, onlineLanes: 3 }]));
  await old;
  expect(node("environments").children).toHaveLength(2);
  expect(node("environments").children[0]).toBe(cards[0]);
  expect(node("environments").children[1]).toBe(cards[1]);
  expect(node("environment-summary").textContent).toContain("0 online / 8 configured");
  expect(node("environment-hold").textContent).toContain("update");
  expect(node("environment-hold").hidden).toBeFalse();
  const form = workerForm(cards[1]!);
  editWorkerField(form, "laneLimit", "10");
  const edited = refresh(true);
  requests[2]!.resolve(workerSnapshot([localWorker, { ...sshWorker, onlineLanes: 3 }]));
  await edited;
  expect(node("environments").children[1]).toBe(cards[1]);
  expect(workerField(form, "laneLimit").value).toBe("10");
  expect(node("environment-summary").textContent).toContain("3 online / 8 configured");
  expect(node("environment-hold").textContent).toBe("");
  expect(node("environment-hold").hidden).toBeTrue();
  expect(node("environment-message").textContent).toBe("");
});

test.each(["failed", "superseded"])("Disable acknowledgement survives a %s worker list refresh", async (outcome) => {
  const { refresh, requests, node, getWorkerActivityRefreshes } = await makeWorkerHarness();
  const initial = refresh();
  requests[0]!.resolve(workerSnapshot([sshWorker]));
  await initial;
  const root = node("environments");
  const card = root.children[0]!;
  const admission = workerNodes(card).find((element) => element.dataset.workerAction === "admission")!;
  expect(admission.checked).toBeTrue();
  expect(admission.attributes.get("aria-label")).toBe("Accept new reviews for <img onerror=alert(1)>");
  admission.checked = false;
  admission.onchange!();
  for (let tick = 0; tick < 4; tick++) await Promise.resolve();
  expect(requests[1]!.body).toEqual({ action: "update", id: "remote", expectedRevision: 2, patch: { enabled: false } });
  const disabled = { ...sshWorker, enabled: false, revision: 3 };
  requests[1]!.resolve({ status: "updated", environment: disabled });
  await Promise.resolve();
  expect(requests[2]!.method).toBe("GET");
  expect(admission.checked).toBeFalse();
  if (outcome === "superseded") {
    const latest = refresh(true);
    requests[3]!.reject(new Error("latest list failed"));
    await latest;
    requests[2]!.resolve(workerSnapshot([sshWorker]));
  } else {
    requests[2]!.reject(new Error("list failed"));
  }
  for (let tick = 0; tick < 4; tick++) await Promise.resolve();
  expect(workerStatus(card, "worker-feedback").textContent).toContain("Admission disabled.");
  expect(getWorkerActivityRefreshes()).toBe(1);
  expect(admission.checked).toBeFalse();
  admission.checked = true;
  admission.onchange!();
  for (let tick = 0; tick < 4; tick++) await Promise.resolve();
  expect(requests.at(-1)!.body).toEqual({
    action: "update",
    id: "remote",
    expectedRevision: 3,
    patch: { enabled: true },
  });
  requests.at(-1)!.reject(new Error("test complete"));
});

test.each([false, true])("overlapping per-card reloads honor each intent (new edits: %s)", async (editDuringReload) => {
  const { refresh, requests, node, document } = await makeWorkerHarness();
  const initial = refresh();
  requests[0]!.resolve(workerSnapshot([localWorker, sshWorker]));
  await initial;
  const [local, remote] = node("environments").children;
  const localForm = workerForm(local!);
  const remoteForm = workerForm(remote!);
  editWorkerField(localForm, "laneLimit", "4");
  editWorkerField(remoteForm, "laneLimit", "6");
  const localReload = workerAction(local!, "reload").onclick!();
  const remoteReload = workerAction(remote!, "reload").onclick!();
  for (let tick = 0; tick < 4; tick++) await Promise.resolve();
  if (editDuringReload) editWorkerField(remoteForm, "laneLimit", "7");
  const latest = workerSnapshot([
    { ...localWorker, revision: 3 },
    { ...sshWorker, revision: 3 },
  ]);
  requests[2]!.resolve(latest);
  await remoteReload;
  const [latestLocal, latestRemote] = node("environments").children;
  expect(workerStatus(latestLocal!, "worker-feedback").textContent).toBe("Saved settings reloaded.");
  expect(workerField(latestLocal!, "laneLimit").value).toBe("3");
  requests[1]!.resolve(workerSnapshot([localWorker, sshWorker]));
  await localReload;
  if (!editDuringReload) {
    expect(workerStatus(latestRemote!, "worker-feedback").textContent).toBe("Saved settings reloaded.");
    expect(workerField(latestRemote!, "laneLimit").value).toBe("5");
    return;
  }
  expect(latestRemote).toBe(remote);
  expect(workerField(remoteForm, "laneLimit").value).toBe("7");
  expect(workerStatus(remote!, "worker-feedback").textContent).toMatch(/new edits.*draft retained/i);

  const successfulReload = workerAction(remote!, "reload");
  successfulReload.focus();
  const reloading = successfulReload.onclick!();
  for (let tick = 0; tick < 4; tick++) await Promise.resolve();
  requests[3]!.resolve(latest);
  await reloading;
  const reloaded = node("environments").children[1]!;
  expect(workerStatus(reloaded, "worker-feedback").textContent).toBe("Saved settings reloaded.");
  expect(document.activeElement).toBe(workerAction(reloaded, "reload"));
  expect(workerField(reloaded, "laneLimit").value).toBe("5");
  expect(workerField(latestLocal!, "laneLimit").value).toBe("3");
});

test("an older worker refresh cannot complete a newer probe", async () => {
  const { refresh, requests, node } = await makeWorkerHarness();
  const initial = refresh();
  requests[0]!.resolve(workerSnapshot([sshWorker]));
  await initial;
  const card = node("environments").children[0]!;
  const oldRefresh = refresh(true);
  const testProbe = workerAction(card, "test").onclick!();
  requests[2]!.resolve({ status: "requested", probeGeneration: 7, probeRevision: 2 });
  await Promise.resolve();
  const probe = {
    generation: 7,
    kind: "test" as const,
    requestedAt: "2026-01-01T00:00:00Z",
    state: "pending" as const,
  };
  requests[3]!.resolve(workerSnapshot([{ ...sshWorker, probe }]));
  await testProbe;
  requests[1]!.resolve(workerSnapshot([{ ...sshWorker, probe: { ...probe, state: "succeeded" } }]));
  await oldRefresh;
  expect(workerStatus(card, "worker-feedback").textContent).toContain("checking");
  const completed = refresh(true);
  requests[4]!.resolve(workerSnapshot([{ ...sshWorker, probe: { ...probe, state: "succeeded" } }]));
  await completed;
  expect(workerStatus(card, "worker-feedback").textContent).toContain("succeeded");
});

test("a delayed probe acknowledgement cannot revive feedback for an edited worker", async () => {
  const { refresh, requests, node } = await makeWorkerHarness();
  const initial = refresh();
  requests[0]!.resolve(workerSnapshot([sshWorker]));
  await initial;
  const card = node("environments").children[0]!;
  const action = workerAction(card, "test").onclick!();
  const newer = refresh(true);
  requests[2]!.resolve(workerSnapshot([{ ...sshWorker, revision: 3 }]));
  await newer;
  requests[1]!.resolve({ status: "requested", probeGeneration: 1, probeRevision: 2 });
  await Promise.resolve();
  expect(workerStatus(card, "worker-feedback").textContent).toContain("superseded");
  requests[3]!.resolve(workerSnapshot([{ ...sshWorker, revision: 3 }]));
  await action;
  expect(workerStatus(card, "worker-feedback").textContent).not.toContain("checking");
});

test("a stale completion cannot overwrite a newer revision", async () => {
  const { refresh, requests, node } = await makeWorkerHarness();
  const initial = refresh();
  requests[0]!.resolve(workerSnapshot([sshWorker]));
  await initial;
  const card = node("environments").children[0]!;
  const action = workerAction(card, "test").onclick!();
  requests[1]!.resolve({ status: "requested", probeGeneration: 1, probeRevision: 2 });
  await Promise.resolve();
  const probe = {
    generation: 1,
    kind: "test" as const,
    requestedAt: "2026-01-01T00:00:00Z",
    state: "pending" as const,
  };
  requests[2]!.resolve(workerSnapshot([{ ...sshWorker, probe }]));
  await action;
  const stale = refresh(true);
  const newer = refresh(true);
  requests[4]!.resolve(workerSnapshot([{ ...sshWorker, revision: 3 }]));
  await newer;
  requests[3]!.resolve(workerSnapshot([{ ...sshWorker, probe: { ...probe, state: "succeeded" } }]));
  await stale;
  expect(workerStatus(card, "worker-feedback").textContent).toContain("superseded");
  expect(workerStatus(card, "worker-feedback").textContent).not.toContain("succeeded");
});

test("completed probe feedback is invalidated by an external endpoint edit", async () => {
  const { refresh, requests, node } = await makeWorkerHarness();
  const initial = refresh();
  requests[0]!.resolve(workerSnapshot([sshWorker]));
  await initial;
  const card = node("environments").children[0]!;
  const action = workerAction(card, "test").onclick!();
  requests[1]!.resolve({ status: "requested", probeGeneration: 1, probeRevision: 2 });
  await Promise.resolve();
  const probe = {
    generation: 1,
    kind: "test" as const,
    requestedAt: "2026-01-01T00:00:00Z",
    state: "succeeded" as const,
  };
  requests[2]!.resolve(workerSnapshot([{ ...sshWorker, probe }]));
  await action;
  expect(workerStatus(card, "worker-feedback").textContent).toContain("succeeded");
  const newer = refresh(true);
  requests[3]!.resolve(workerSnapshot([{ ...sshWorker, revision: 3, connection: { host: "new-host" } }]));
  await newer;
  expect(workerStatus(card, "worker-feedback").textContent).not.toContain("succeeded");
});

test.each([
  false,
  true,
])("a newer generation clears completed probe feedback without clearing unrelated feedback (unrelated: %s)", async (unrelated) => {
  const { refresh, requests, node } = await makeWorkerHarness();
  const initial = refresh();
  requests[0]!.resolve(workerSnapshot([sshWorker]));
  await initial;
  const card = node("environments").children[0]!;
  const action = workerAction(card, "test").onclick!();
  requests[1]!.resolve({ status: "requested", probeGeneration: 1, probeRevision: 2 });
  await Promise.resolve();
  const probe = {
    generation: 1,
    kind: "test" as const,
    requestedAt: "2026-01-01T00:00:00Z",
    state: "succeeded" as const,
  };
  requests[2]!.resolve(workerSnapshot([{ ...sshWorker, probe: { ...probe, state: "pending" } }]));
  await action;
  const form = workerForm(card);
  await submitWorkerForm(form);
  expect(workerStatus(card, "worker-feedback").textContent).toContain("checking");
  const completed = refresh(true);
  requests[3]!.resolve(workerSnapshot([{ ...sshWorker, probe }]));
  await completed;
  expect(workerStatus(card, "worker-feedback").textContent).toContain("succeeded");
  if (unrelated) {
    await submitWorkerForm(form);
    expect(workerStatus(card, "worker-feedback").textContent).toBe("No settings changed.");
  }
  const newer = refresh(true);
  requests[4]!.resolve(workerSnapshot([{ ...sshWorker, probe: { ...probe, generation: 2, state: "pending" } }]));
  await newer;
  if (unrelated) expect(workerStatus(card, "worker-feedback").textContent).toBe("No settings changed.");
  else expect(workerStatus(card, "worker-feedback").textContent).not.toContain("succeeded");
});

async function requestedProbe() {
  const harness = await makeWorkerHarness();
  const { refresh, requests, node } = harness;
  const initial = refresh();
  requests[0]!.resolve(workerSnapshot([sshWorker]));
  await initial;
  const card = node("environments").children[0]!;
  const action = workerAction(card, "test").onclick!();
  requests[1]!.resolve({ status: "requested", probeGeneration: 1, probeRevision: 2 });
  await Promise.resolve();
  const poll = async (patch: object) => {
    const refreshed = refresh(true);
    requests.at(-1)!.resolve(
      workerSnapshot([
        {
          ...sshWorker,
          probe: { generation: 1, kind: "test", requestedAt: "2026-01-01T00:00:00Z", state: "pending" },
          ...patch,
        },
      ]),
    );
    await refreshed;
  };
  const finish = (state: "succeeded" | "failed") =>
    poll({ probe: { generation: 1, kind: "test", requestedAt: "2026-01-01T00:00:00Z", state } });
  requests[2]!.resolve(workerSnapshot([sshWorker]));
  await action;
  const reason = "Drain held worktrees before changing the endpoint.";
  return {
    ...harness,
    card,
    form: workerForm(card),
    feedback: workerStatus(card, "worker-feedback"),
    poll,
    finish,
    reason,
  };
}

test.each([
  "before",
  "during",
] as const)("a rejected save and a probe result are both reported when the probe completes %s the rejection", async (order) => {
  const { requests, form, feedback, finish, reason } = await requestedProbe();
  editWorkerField(form, "host", "new-host");
  const save = submitWorkerForm(form);
  const rejection = requests.at(-1)!;
  if (order === "during") await finish("failed");
  rejection.reject(Object.assign(new Error(reason), { code: "environment_busy" }));
  await save;
  if (order === "before") await finish("failed");
  expect(feedback.textContent).toBe(`${reason} Connection test failed.`);
  expect(feedback.classList.contains("error")).toBeTrue();
});

test.each([
  "rejected save",
  "draft before admission",
] as const)("a pending probe keeps its recovery hint next to an error: %s", async (writer) => {
  const { requests, card, form, feedback, finish, reason } = await requestedProbe();
  editWorkerField(form, "host", "new-host");
  if (writer === "rejected save") {
    const save = submitWorkerForm(form);
    requests.at(-1)!.reject(Object.assign(new Error(reason), { code: "environment_busy" }));
    await save;
  } else {
    const admission = workerNodes(card).find((element) => element.dataset.workerAction === "admission")!;
    admission.checked = false;
    admission.onchange!();
  }
  const error = writer === "rejected save" ? reason : "Save or reload the draft before changing admission.";
  expect(workerAction(card, "test").disabled).toBeTrue();
  expect(feedback.textContent).toStartWith(error);
  expect(feedback.textContent).toContain("use Reload saved settings");
  expect(feedback.classList.contains("error")).toBeTrue();
  await finish("succeeded");
  expect(feedback.textContent).toBe(`${error} Connection test succeeded.`);
});

test("an error without final punctuation stays separate from the probe message", async () => {
  const { requests, form, feedback, finish } = await requestedProbe();
  editWorkerField(form, "host", "new-host");
  const save = submitWorkerForm(form);
  requests.at(-1)!.reject(new Error("Unable to change compute environment"));
  await save;
  await finish("succeeded");
  expect(feedback.textContent).toBe("Unable to change compute environment. Connection test succeeded.");
});

test("an error the user has since resolved does not return with the probe result", async () => {
  const { requests, form, feedback, finish, reason } = await requestedProbe();
  const host = workerField(form, "host").value;
  editWorkerField(form, "host", "new-host");
  const save = submitWorkerForm(form);
  requests.at(-1)!.reject(Object.assign(new Error(reason), { code: "environment_busy" }));
  await save;
  editWorkerField(form, "host", host);
  await submitWorkerForm(form);
  expect(feedback.textContent).not.toContain(reason);
  expect(feedback.textContent).toContain("checking");
  await finish("succeeded");
  expect(feedback.textContent).not.toContain(reason);
  expect(feedback.textContent).toContain("Connection test succeeded.");
  expect(feedback.classList.contains("error")).toBeFalse();
});

test("a superseded probe is reported next to a save error and releases the actions", async () => {
  const { requests, card, form, feedback, poll, reason } = await requestedProbe();
  editWorkerField(form, "host", "new-host");
  const save = submitWorkerForm(form);
  requests.at(-1)!.reject(Object.assign(new Error(reason), { code: "environment_busy" }));
  await save;
  await poll({ probe: { generation: 2, kind: "retry", requestedAt: "2026-01-01T00:00:01Z", state: "succeeded" } });
  expect(feedback.textContent).toStartWith(reason);
  expect(feedback.textContent).toContain("superseded");
  expect(feedback.textContent).not.toContain("succeeded");
  expect(workerAction(card, "test").disabled).toBeFalse();
});

test.each([
  0,
  undefined,
])("a probe acknowledgement without a usable generation is an error: %s", async (probeGeneration) => {
  const { refresh, requests, node } = await makeWorkerHarness();
  const initial = refresh();
  requests[0]!.resolve(workerSnapshot([sshWorker]));
  await initial;
  const card = node("environments").children[0]!;
  const action = workerAction(card, "test").onclick!();
  requests[1]!.resolve({ status: "requested", probeGeneration, probeRevision: 2 });
  await action;
  expect(workerStatus(card, "worker-feedback").textContent).toContain("was not confirmed");
  expect(workerAction(card, "test").disabled).toBeFalse();
});

test("probe completion retains a rejected endpoint edit until a later action", async () => {
  const { refresh, requests, node } = await makeWorkerHarness();
  const initial = refresh();
  requests[0]!.resolve(workerSnapshot([sshWorker]));
  await initial;
  const card = node("environments").children[0]!;
  const action = workerAction(card, "test").onclick!();
  requests[1]!.resolve({ status: "requested", probeGeneration: 1, probeRevision: 2 });
  await Promise.resolve();
  const probe = {
    generation: 1,
    kind: "test" as const,
    requestedAt: "2026-01-01T00:00:00Z",
    state: "pending" as const,
  };
  requests[2]!.resolve(workerSnapshot([{ ...sshWorker, probe }]));
  await action;
  const form = workerForm(card);
  editWorkerField(form, "host", "new-host");
  const save = submitWorkerForm(form);
  const reason = "Drain held worktrees before changing the endpoint.";
  requests[3]!.reject(Object.assign(new Error(reason), { code: "environment_busy" }));
  await save;
  const poll = refresh(true);
  requests[4]!.resolve(workerSnapshot([{ ...sshWorker, probe: { ...probe, state: "succeeded" } }]));
  await poll;
  const feedback = workerStatus(card, "worker-feedback");
  expect(feedback.textContent).toContain(reason);
  expect(feedback.textContent).toContain("succeeded");
  expect(feedback.classList.contains("error")).toBeTrue();
  const newer = refresh(true);
  requests[5]!.resolve(workerSnapshot([{ ...sshWorker, probe: { ...probe, generation: 2 } }]));
  await newer;
  expect(feedback.textContent).toBe(reason);
});

test("save acknowledgement releases pending probe even when subsequent refresh fails", async () => {
  const { refresh, requests, node } = await makeWorkerHarness();
  const initial = refresh();
  requests[0]!.resolve(workerSnapshot([sshWorker]));
  await initial;
  const card = node("environments").children[0]!;
  const action = workerAction(card, "test").onclick!();
  requests[1]!.resolve({ status: "requested", probeGeneration: 1, probeRevision: 2 });
  await Promise.resolve();
  requests[2]!.resolve(
    workerSnapshot([
      { ...sshWorker, probe: { generation: 1, kind: "test", requestedAt: "2026-01-01T00:00:00Z", state: "pending" } },
    ]),
  );
  await action;
  const form = workerForm(card);
  editWorkerField(form, "laneLimit", "6");
  const save = submitWorkerForm(form);
  requests[3]!.resolve({ status: "updated", environment: { ...sshWorker, revision: 3, laneLimit: 6 } });
  await Promise.resolve();
  requests[4]!.reject(new Error("list failed"));
  await save;
  expect(workerStatus(card, "worker-feedback").textContent).toContain("saved");
  expect(workerAction(card, "test").disabled).toBeFalse();
  expect(workerAction(card, "retry").disabled).toBeFalse();
});

test("reload works while the post-acknowledgement list is stalled", async () => {
  const { refresh, requests, node } = await makeWorkerHarness();
  const initial = refresh();
  requests[0]!.resolve(workerSnapshot([sshWorker]));
  await initial;
  const card = node("environments").children[0]!;
  const action = workerAction(card, "test").onclick!();
  requests[1]!.resolve({ status: "requested", probeGeneration: 1, probeRevision: 2 });
  await Promise.resolve();
  const reload = workerAction(card, "reload").onclick!();
  expect(requests[3]?.method).toBe("GET");
  requests[3]!.resolve(workerSnapshot([sshWorker]));
  await reload;
  expect(workerStatus(card, "worker-feedback").textContent).toContain("reloaded");
  expect(workerAction(card, "test").disabled).toBeFalse();
  requests[2]!.resolve(workerSnapshot([sshWorker]));
  await action;
  expect(workerStatus(card, "worker-feedback").textContent).toContain("reloaded");
});

test.each([undefined, 3])("probe acknowledgement rejects revision %s", async (revision) => {
  const { refresh, requests, node } = await makeWorkerHarness();
  const initial = refresh();
  requests[0]!.resolve(workerSnapshot([sshWorker]));
  await initial;
  const card = node("environments").children[0]!;
  const action = workerAction(card, "test").onclick!();
  requests[1]!.resolve({ status: "requested", probeGeneration: 1, probeRevision: revision });
  await action;
  expect(workerStatus(card, "worker-feedback").textContent).toContain("not confirmed");
  expect(workerAction(card, "retry").disabled).toBeFalse();
  expect(requests).toHaveLength(2);
});

test("a failed forced list and another worker's mutation preserve a confirmed reload", async () => {
  const { refresh, requests, node } = await makeWorkerHarness();
  const initial = refresh();
  requests[0]!.resolve(workerSnapshot([localWorker, sshWorker]));
  await initial;
  const root = node("environments");
  const [local, remote] = root.children;
  editWorkerField(workerForm(local!), "laneLimit", "4");
  const reload = workerAction(local!, "reload").onclick!();
  for (let tick = 0; tick < 4; tick++) await Promise.resolve();
  const force = refresh(true);
  requests[2]!.reject(new Error("list failed"));
  await force;
  expect(workerField(local!, "laneLimit").value).toBe("4");
  const test = workerAction(remote!, "test").onclick!();
  requests[3]!.resolve({ status: "requested", probeGeneration: 1, probeRevision: 2 });
  await Promise.resolve();
  requests[4]!.resolve(workerSnapshot([{ ...localWorker, laneLimit: 6, revision: 3 }, sshWorker]));
  await test;
  expect(workerField(root.children[0]!, "laneLimit").value).toBe("6");
  expect(workerStatus(root.children[0]!, "worker-feedback").textContent).toBe("Saved settings reloaded.");
  requests[1]!.resolve(workerSnapshot([localWorker, sshWorker]));
  await reload;
  expect(workerField(root.children[0]!, "laneLimit").value).toBe("6");
});

test("a conflicting save supersedes only its own pending reload", async () => {
  const { refresh, requests, node } = await makeWorkerHarness();
  const initial = refresh();
  requests[0]!.resolve(workerSnapshot([localWorker, sshWorker]));
  await initial;
  const root = node("environments");
  const [local, remote] = root.children;
  editWorkerField(workerForm(local!), "laneLimit", "4");
  editWorkerField(workerForm(remote!), "laneLimit", "7");
  const localReload = workerAction(local!, "reload").onclick!();
  const remoteReload = workerAction(remote!, "reload").onclick!();
  for (let tick = 0; tick < 4; tick++) await Promise.resolve();
  const save = submitWorkerForm(workerForm(local!));
  expect(requests[3]!.body).toEqual({ action: "update", id: "local", expectedRevision: 2, patch: { laneLimit: 4 } });
  const conflict = "Worker settings changed. Reload saved settings.";
  requests[3]!.reject(Object.assign(new Error(conflict), { status: 409 }));
  await save;
  const current = workerSnapshot([
    { ...localWorker, laneLimit: 8, revision: 3 },
    { ...sshWorker, laneLimit: 6, revision: 3 },
  ]);
  requests[1]!.resolve(current);
  requests[2]!.resolve(current);
  await Promise.all([localReload, remoteReload]);
  const poll = refresh();
  expect(requests[4]!.method).toBe("GET");
  requests[4]!.resolve(current);
  await poll;
  expect(root.children[0]).toBe(local);
  expect(workerField(local!, "laneLimit").value).toBe("4");
  expect(workerStatus(local!, "worker-draft").hidden).toBeFalse();
  const feedback = workerStatus(local!, "worker-feedback");
  expect(feedback.textContent).toBe(conflict);
  expect(feedback.classList.contains("error")).toBeTrue();
  expect(workerField(root.children[1]!, "laneLimit").value).toBe("6");
  expect(workerStatus(root.children[1]!, "worker-feedback").textContent).toBe("Saved settings reloaded.");
});

test.each([
  "in flight",
  "awaiting retry",
])("removal replaces %s reload feedback with a terminal status", async (mode) => {
  const { refresh, requests, node } = await makeWorkerHarness();
  const initial = refresh();
  requests[0]!.resolve(workerSnapshot([sshWorker]));
  await initial;
  const card = node("environments").children[0]!;
  editWorkerField(workerForm(card), "laneLimit", "7");
  const reload = workerAction(card, "reload").onclick!();
  for (let tick = 0; tick < 4; tick++) await Promise.resolve();
  const feedback = workerStatus(card, "worker-feedback");
  if (mode === "awaiting retry") {
    requests[1]!.reject(new Error("list failed"));
    await reload;
    expect(feedback.textContent).toContain("reload still pending");
  } else expect(feedback.textContent).toBe("Reloading saved settings…");
  const poll = refresh(true);
  requests[2]!.resolve(workerSnapshot([]));
  await poll;
  if (mode === "in flight") {
    requests[1]!.resolve(workerSnapshot([sshWorker]));
    await reload;
  }
  expect(feedback.textContent).toBe("Worker removed. Settings are shown for reference only.");
  expect(feedback.classList.contains("error")).toBeFalse();
  expect(workerField(card, "laneLimit").value).toBe("7");
});

test.each([
  "Remove",
  "card",
])("acknowledged removal discards a worker with focused %s despite a failed list", async (focus) => {
  const { refresh, requests, node, document } = await makeWorkerHarness();
  const worker = { ...sshWorker, running: 0, unresolved: 0 };
  const initial = refresh();
  requests[0]!.resolve(workerSnapshot([worker]));
  await initial;
  const root = node("environments");
  const card = root.children[0]!;
  const remove = workerAction(card, "remove");
  expect(node("environment-message").textContent).toBe("");
  expect(workerNodes(card).find((item) => item.className === "worker-hint")?.textContent).toBe("");
  expect(remove.getAttribute("aria-disabled")).toBeNull();
  (focus === "Remove" ? remove : card).focus();
  const removal = remove.onclick!();
  for (let tick = 0; tick < 4; tick++) await Promise.resolve();
  expect(requests[1]!.body).toEqual({ action: "remove", id: "remote", expectedRevision: 2 });
  const stale = refresh(true);
  requests[1]!.resolve({ status: "removed" });
  await Promise.resolve();
  expect(root.children).toHaveLength(0);
  expect(document.activeElement).toBe(node("refresh-environments"));
  expect(node("environment-message").textContent).toBe("Worker removed.");
  expect(requests[3]!.method).toBe("GET");
  if (focus === "card") {
    const latest = refresh(true);
    requests[4]!.reject(new Error("latest list failed"));
    await latest;
    requests[3]!.resolve(workerSnapshot([worker]));
  } else requests[3]!.reject(new Error("list failed"));
  await removal;
  requests[2]!.resolve(workerSnapshot([worker]));
  await stale;
  expect(root.children).toHaveLength(0);
  expect(document.activeElement).toBe(node("refresh-environments"));
});

test("a late save conflict cannot overwrite terminal removal feedback", async () => {
  const { refresh, requests, node } = await makeWorkerHarness();
  const initial = refresh();
  requests[0]!.resolve(workerSnapshot([sshWorker]));
  await initial;
  const card = node("environments").children[0]!;
  const form = workerForm(card);
  editWorkerField(form, "laneLimit", "7");
  const save = submitWorkerForm(form);
  const poll = refresh(true);
  requests[2]!.resolve(workerSnapshot([]));
  await poll;
  requests[1]!.reject(Object.assign(new Error("Worker settings changed."), { status: 409 }));
  await save;
  expect(workerStatus(card, "worker-feedback").textContent).toBe(
    "Worker removed. Settings are shown for reference only.",
  );
  expect(workerField(form, "laneLimit").value).toBe("7");
});

test.each(["focused", "dirty"])("a removed %s worker is read-only until explicitly discarded", async (mode) => {
  const { refresh, requests, node, document, confirmations } = await makeWorkerHarness();
  const dirty = mode === "dirty";
  const initial = refresh();
  requests[0]!.resolve(workerSnapshot([{ ...sshWorker, status: "ready", onlineLanes: 5, availableLanes: 2 }]));
  await initial;
  const root = node("environments");
  const card = root.children[0]!;
  const form = workerForm(card);
  if (dirty) editWorkerField(form, "laneLimit", "9");
  else workerField(form, "laneLimit").focus();
  const replacement = { ...sshWorker, id: "another", revision: 1 };
  const poll = refresh();
  requests[1]!.resolve(workerSnapshot([replacement]));
  await poll;
  expect(root.children).toContain(card);
  expect(workerField(card, "laneLimit").value).toBe(dirty ? "9" : "5");
  if (dirty) expect(workerField(card, "laneLimit").disabled).toBeTrue();
  else {
    expect(workerField(card, "laneLimit").readOnly).toBeTrue();
    expect(workerField(card, "laneLimit").disabled).toBeFalse();
  }
  const draft = workerStatus(card, "worker-draft");
  expect(draft.hidden).toBe(!dirty);
  if (dirty) expect(draft.textContent).toContain("Unsaved draft retained");
  expect(
    workerNodes(card).some((element) => !element.hidden && /worker removed/i.test(element.textContent)),
  ).toBeTrue();
  const admission = workerNodes(card).find((element) => element.dataset.workerAction === "admission")!;
  expect(admission.disabled).toBeTrue();
  const actions = ["test", "retry", "approve", "remove"].map((action) => workerAction(card, action));
  expect(actions.every((action) => action.disabled)).toBeTrue();
  expect(workerNodes(form).find((element) => element.dataset.workerAction === "save")?.disabled).toBeTrue();
  await submitWorkerForm(form);
  for (const action of actions) await action.onclick!();
  expect(requests).toHaveLength(2);
  const replacementCard = root.children.find((child) => child !== card)!;
  const test = workerAction(replacementCard, "test").onclick!();
  expect(requests[2]!.body).toEqual({ action: "test", id: "another", expectedRevision: 1 });
  requests[2]!.resolve({ status: "requested", probeGeneration: 1, probeRevision: 1 });
  await Promise.resolve();
  requests[3]!.resolve(workerSnapshot([replacement]));
  await test;
  expect(root.children).toContain(card);
  const discard = workerAction(card, "reload");
  expect(discard.textContent).toMatch(/discard/i);
  discard.focus();
  await discard.onclick!();
  expect(root.children).not.toContain(card);
  expect(root.children).toContain(replacementCard);
  expect(confirmations).toHaveLength(dirty ? 1 : 0);
  expect(document.activeElement).toBe(node("refresh-environments"));
  expect(requests).toHaveLength(4);
});

test("polling retains an admission block reason and replaces it when the coordinator is unavailable", async () => {
  const { refresh, requests, node } = await makeWorkerHarness();
  const blocked = {
    ...sshWorker,
    status: "blocked" as const,
    diagnostic: "Prerequisite missing",
    onlineLanes: 0,
    availableLanes: 0,
  };
  const first = refresh();
  requests[0]!.resolve(workerSnapshot([blocked]));
  await first;
  const card = node("environments").children[0]!;
  expect(workerNodes(card).some((element) => element.textContent === "Prerequisite missing")).toBeTrue();
  const next = refresh();
  requests[1]!.resolve(workerSnapshot([{ ...blocked }]));
  await next;
  expect(workerNodes(card).some((element) => element.textContent === "Prerequisite missing")).toBeTrue();
  const stopped = refresh();
  requests[2]!.resolve(
    workerSnapshot([
      { ...blocked, status: "offline", diagnostic: "Executor heartbeat expired or configuration changed" },
    ]),
  );
  await stopped;
  expect(workerNodes(card).some((element) => element.textContent === "Prerequisite missing")).toBeFalse();
  expect(
    workerNodes(card).some((element) => element.textContent === "Executor heartbeat expired or configuration changed"),
  ).toBeTrue();
});

test.each(["dirty input", "Test connection button"])("polling updates a worker with a focused %s", async (focus) => {
  const { refresh, requests, node, document, confirmations } = await makeWorkerHarness();
  const initial = refresh();
  requests[0]!.resolve(workerSnapshot([sshWorker]));
  await initial;
  const root = node("environments");
  const card = root.children[0]!;
  const form = workerForm(card);
  const input = workerField(form, "laneLimit");
  const dirty = focus === "dirty input";
  const control = dirty ? input : workerAction(card, "test");
  control.focus();
  if (dirty) editWorkerField(form, "laneLimit", "10");
  const poll = refresh();
  const current: DashboardComputeEnvironment = {
    ...sshWorker,
    running: 0,
    reserved: 0,
    unresolved: 0,
    status: "blocked",
    diagnostic: "Latest handshake",
    hostKeyCandidate: { fingerprint: "SHA256:latest" },
    effectiveExecutionMode: "wsl",
    effectiveWslDistribution: "Debian",
  };
  requests[1]!.resolve(workerSnapshot([current]));
  await poll;
  expect(root.children[0]).toBe(card);
  expect(document.activeElement).toBe(control);
  expect(workerField(form, "laneLimit")).toBe(input);
  expect(input.value).toBe(dirty ? "10" : "5");
  expect(workerNodes(card).some((element) => element.textContent.includes("Detected: WSL (Debian)"))).toBeTrue();
  expect(workerNodes(card).some((element) => element.textContent === "Latest handshake")).toBeTrue();
  expect(workerNodes(card).some((element) => element.textContent === "Unverified host key: SHA256:latest")).toBeTrue();
  expect(workerNodes(card).some((element) => element.textContent.includes("Unresolved: 2"))).toBeFalse();
  expect(workerAction(card, "remove").disabled).toBeFalse();
  const approve = workerAction(card, "approve");
  const approval = approve.onclick!();
  for (let tick = 0; tick < 4; tick++) await Promise.resolve();
  expect(confirmations.at(-1)).toContain("SHA256:latest");
  expect(requests[2]!.body).toEqual({
    action: "approve-host-key",
    id: "remote",
    expectedRevision: 2,
    fingerprint: "SHA256:latest",
  });
  requests[2]!.reject(new Error("candidate changed"));
  await approval;
  const reconfigured = refresh();
  const revised = { ...current, revision: 3, running: 2, hostKeyCandidate: { fingerprint: "SHA256:reconfigured" } };
  requests[3]!.resolve(workerSnapshot([revised]));
  await reconfigured;
  expect(workerNodes(card).some((node) => node.textContent === "Unverified host key: SHA256:reconfigured")).toBeTrue();
  expect(workerAction(card, "remove").getAttribute("aria-disabled")).toBe("true");
  expect(approve.disabled).toBeTrue();
  await approve.onclick!();
  expect(requests).toHaveLength(4);

  const cleared = refresh();
  requests[4]!.resolve(workerSnapshot([{ ...revised, hostKeyCandidate: null }]));
  await cleared;
  expect(
    workerNodes(card).some((node) => !node.hidden && node.textContent.includes("Unverified host key")),
  ).toBeFalse();
  expect(approve.hidden).toBeTrue();
  expect(document.activeElement).toBe(control);
  expect(workerStatus(card, "worker-stale").hidden).toBeFalse();
  if (dirty) {
    await submitWorkerForm(form);
    expect(requests).toHaveLength(5);
    expect(input.value).toBe("10");
  }
});

test("adding an SSH worker does not submit optional connection placeholders", async () => {
  const { requests, node } = await makeWorkerHarness();
  const form = node("environment-add");
  for (const name of ["user", "port", "wslDistribution", "entrypoint", "runtimePath", "workspaceRoot", "cacheRoot"]) {
    const input = workerField(form, name);
    expect(input.placeholder).not.toBe("");
    expect(input.value).toBe("");
  }
  const feedback = node("environment-add-feedback");
  expect(feedback.hidden).toBeTrue();
  editWorkerField(form, "label", "New worker");
  editWorkerField(form, "host", "new-worker");
  const add = submitWorkerForm(form);
  expect(requests[0]!.method).toBe("POST");
  expect(requests[0]!.body).toEqual({
    action: "add",
    input: { label: "New worker", laneLimit: 3, priority: 0, enabled: true, connection: { host: "new-worker" } },
  });
  const added = { ...sshWorker, label: "New worker", connection: { host: "new-worker" } };
  requests[0]!.resolve({ status: "added", environment: added });
  await Promise.resolve();
  expect(requests[1]?.method).toBe("GET");
  requests[1]!.resolve(workerSnapshot([added]));
  await add;
  expect(workerField(form, "host").value).toBe("");
  expect(workerField(form, "laneLimit").value).toBe("3");
  expect(workerField(form, "enabled").checked).toBeTrue();
  expect(feedback.textContent).toContain("SSH environment added");
});

test("environment cards distinguish disabled/offline capacity and restrict Local actions", async () => {
  const { refresh, requests, node } = await makeWorkerHarness();
  const poll = refresh();
  requests[0]!.resolve(workerSnapshot([localWorker, sshWorker], ["local_confirmation"]));
  await poll;
  const [local, remote] = node("environments").children;
  const localNodes = workerNodes(local!);
  const localButtons = localNodes.filter((node) => node.type === "button").map((node) => node.textContent);
  expect(localButtons).toContain("Confirm local capacity");
  for (const forbidden of ["Test connection", "Retry", "Remove", "Approve host key"])
    expect(localButtons).not.toContain(forbidden);
  expect(localNodes.some((node) => node.textContent === "Disabled · draining")).toBeTrue();
  expect(localNodes.some((node) => node.textContent === "3/3")).toBeTrue();
  const remoteNodes = workerNodes(remote!);
  expect(remoteNodes.find((node) => node.textContent === "Remove")!.getAttribute("aria-disabled")).toBe("true");
  expect(remoteNodes.some((node) => node.textContent === "Approve host key")).toBeTrue();
  expect(remoteNodes.some((node) => node.textContent === "<img onerror=alert(1)>")).toBeTrue();
  expect(remoteNodes.some((node) => node.textContent === " · SSH")).toBeTrue();
  expect(node("environment-summary").textContent).toContain(
    "Review lanes: 0 online / 8 configured · 3 running · 0 available · 1 reserved · 2 unresolved",
  );
  for (const [card, enabled] of [
    [local!, false],
    [remote!, true],
  ] as const) {
    const input = workerNodes(card).find((element) => element.dataset.workerAction === "admission")!;
    const label = workerNodes(card).find((element) => element.children.includes(input));
    expect(label?.tagName).toBe("label");
    expect(label?.className.split(" ")).toEqual(expect.arrayContaining(["ui-switch"]));
    expect(input.type).toBe("checkbox");
    expect(input.attributes.get("role")).toBe("switch");
    expect(input.checked).toBe(enabled);
    expect(input.className.split(" ")).not.toContain("field");
  }
});

test("dashboard refresh keeps the newest status when requests resolve in reverse order", async () => {
  const harness = await makeHarness();
  const oldStatus = { request: "old", state: "COMPLETED" };
  const newStatus = { request: "new", state: "RUNNING" };
  const oldRequest = harness.refresh();
  const newRequest = harness.refresh(true);
  expect(harness.pending).toHaveLength(2);
  expect(harness.state.refreshSequence).toBe(2);
  const first = harness.pending[0];
  const second = harness.pending[1];
  if (!first || !second) throw new Error("expected two pending dashboard requests");

  second.resolve(newStatus);
  await newRequest;
  expect(harness.drawn).toEqual([newStatus]);

  first.resolve(oldStatus);
  await oldRequest;
  expect(harness.drawn).toEqual([newStatus]);
  expect(harness.errors).toEqual([]);
});

test("dashboard refresh ignores a stale error but surfaces the latest error", async () => {
  const harness = await makeHarness();
  const staleRequest = harness.refresh();
  const latestRequest = harness.refresh(true);
  const stale = harness.pending[0];
  const latest = harness.pending[1];
  if (!stale || !latest) throw new Error("expected two pending dashboard requests");

  stale.reject(new Error("stale response failed"));
  await staleRequest;
  expect(harness.errors).toEqual([]);

  latest.reject(new Error("latest response failed"));
  await latestRequest;
  expect(harness.errors).toEqual(["latest response failed"]);
});

test("a settled forced refresh releases only its own guard while a stale poll remains pending", async () => {
  const harness = await makeHarness();
  const statusA = { request: "A", state: "COMPLETED" };
  const statusB = { request: "B", state: "CANCELLED" };
  const statusC = { request: "C", state: "RUNNING" };
  const requestA = harness.refresh();
  const requestB = harness.refresh(true);
  expect(harness.pending).toHaveLength(2);

  const deferredA = harness.pending[0];
  const deferredB = harness.pending[1];
  if (!deferredA || !deferredB) throw new Error("expected requests A and B");
  deferredB.resolve(statusB);
  await requestB;
  expect(harness.drawn).toEqual([statusB]);
  expect(harness.state.refreshInFlight).toBe(0);

  const requestC = harness.refresh();
  expect(harness.pending).toHaveLength(3);
  expect(harness.state.refreshSequence).toBe(3);
  expect(harness.state.refreshInFlight).toBe(3);

  deferredA.resolve(statusA);
  await requestA;
  expect(harness.drawn).toEqual([statusB]);
  expect(harness.state.refreshInFlight).toBe(3);

  const skippedWhileCInFlight = harness.refresh();
  expect(harness.pending).toHaveLength(3);
  await skippedWhileCInFlight;

  const deferredC = harness.pending[2];
  if (!deferredC) throw new Error("expected request C");
  deferredC.resolve(statusC);
  await requestC;
  expect(harness.drawn).toEqual([statusB, statusC]);
  expect(harness.state.refreshInFlight).toBe(0);
});

test("slow passive polling stays single-flight and eventually applies its response", async () => {
  const harness = await makeHarness();
  const slowStatus = { request: "slow", state: "RUNNING" };
  const slowRequest = harness.refresh();
  const intervalTick = harness.refresh();
  const laterIntervalTick = harness.refresh();
  expect(harness.pending).toHaveLength(1);
  expect(harness.state.refreshSequence).toBe(1);

  const slow = harness.pending[0];
  if (!slow) throw new Error("expected a slow poll");
  slow.resolve(slowStatus);
  await slowRequest;
  await intervalTick;
  await laterIntervalTick;
  expect(harness.drawn).toEqual([slowStatus]);
});

test("deferred busy and dialog refreshes do not suppress valid status responses", async () => {
  const harness = await makeHarness();
  const initialStatus = { request: "initial", state: "QUEUED" };
  const initialRequest = harness.refresh();
  expect(harness.pending).toHaveLength(1);

  harness.state.busy = 1;
  await harness.refresh();
  expect(harness.pending).toHaveLength(1);
  expect(harness.state.refreshPending).toBeTrue();
  harness.state.busy = 0;

  const initial = harness.pending[0];
  if (!initial) throw new Error("expected an initial pending dashboard request");
  initial.resolve(initialStatus);
  await initialRequest;
  expect(harness.drawn).toEqual([initialStatus]);

  const newestStatus = { request: "newest", state: "CANCELLED" };
  const newestRequest = harness.refresh(true);
  expect(harness.pending).toHaveLength(2);
  harness.stopDialog.open = true;
  await harness.refresh();
  expect(harness.pending).toHaveLength(2);
  expect(harness.state.refreshPending).toBeTrue();

  const newest = harness.pending[1];
  if (!newest) throw new Error("expected a newest pending dashboard request");
  newest.resolve(newestStatus);
  await newestRequest;
  expect(harness.drawn).toEqual([initialStatus, newestStatus]);
  expect(harness.state.refreshSequence).toBe(2);
});

test("dashboard button focus does not hold passive refresh while editing controls remain busy", async () => {
  const script = await dashboardScript();
  const busyStart = script.indexOf("function busyElement");
  const enterBusyStart = script.indexOf("function enterBusy", busyStart);
  if (busyStart < 0 || enterBusyStart < 0) throw new Error("dashboard busy-element helper is missing");
  const makeBusyElement = new Function(
    `${script.slice(busyStart, enterBusyStart)};return busyElement;`,
  ) as () => (target: { matches: (selector: string) => boolean }) => boolean;
  const busyElement = makeBusyElement();
  const target = (name: string) => ({
    matches: (selector: string): boolean => selector.split(",").some((candidate) => candidate === name),
  });

  expect(busyElement(target("button"))).toBeFalse();
  expect(busyElement(target("input"))).toBeTrue();
  expect(busyElement(target("select"))).toBeTrue();
  expect(busyElement(target("textarea"))).toBeTrue();
  expect(busyElement(target("[contenteditable=true]"))).toBeTrue();
});
