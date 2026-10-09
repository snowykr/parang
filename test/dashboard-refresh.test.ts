import { expect, test } from "bun:test";
import { createDashboardHandler, type DashboardControl, type DashboardStatus } from "../src/http/dashboard.js";

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

type Dialog = { open: boolean };
type RefreshState = { busy: number; refreshPending: boolean; refreshSequence: number; refreshInFlight: number };
type Refresh = (force?: boolean) => Promise<void>;
type FocusDocument = { activeElement: { matches: (selector: string) => boolean } | null };
type DashboardScriptHarness = {
  document: FocusDocument;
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
    concurrency: { target: 1, active: 0 },
  };
}

async function dashboardScript(): Promise<string> {
  const controls: DashboardControl = {
    status: emptyStatus,
    setPriority: () => "updated",
    cancel: async (): Promise<"cancelled"> => "cancelled",
    dismissMerged: () => "dismissed",
    dismissCompleted: () => "dismissed",
    concurrency: () => ({ target: 1, active: 0 }),
    setConcurrency: (target) => ({ target, active: 0 }),
  };
  const page = await (await createDashboardHandler({ controls })(new Request("http://localhost/dashboard"))).text();
  const script = page.match(/<script>([\s\S]*)<\/script>/)?.[1];
  if (script === undefined) throw new Error("dashboard script is missing");
  return script;
}

function refreshSource(script: string): string {
  const refreshStart = script.indexOf("async function refresh");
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
  document: FocusDocument = { activeElement: null },
): Refresh {
  const createRefresh = new Function(
    "document",
    "state",
    "$",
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
  return createRefresh(document, state, lookup, drawCards, call, say, {});
}

async function makeHarness(): Promise<DashboardScriptHarness> {
  const source = refreshSource(await dashboardScript());
  const document: FocusDocument = { activeElement: null };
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
    document,
    state,
    stopDialog,
    dismissDialog,
    pending,
    drawn,
    errors,
    refresh: makeRefresh(source, state, stopDialog, dismissDialog, (status) => drawn.push(status), call, say, document),
  };
}

test("a passive response defers redraw when its badge gains focus during the request", async () => {
  const harness = await makeHarness();
  const request = harness.refresh();
  expect(harness.pending).toHaveLength(1);
  const summary = { matches: (selector: string) => selector === "summary" };
  harness.document.activeElement = summary;
  harness.pending[0]!.resolve({ request: "before focus" });
  await request;
  expect(harness.drawn).toEqual([]);
  expect(harness.state.refreshPending).toBeTrue();
  expect(harness.state.busy).toBe(0);
  expect(harness.state.refreshInFlight).toBe(0);

  harness.document.activeElement = null;
  const resumed = harness.refresh();
  harness.pending[1]!.resolve({ request: "after blur" });
  await resumed;
  expect(harness.drawn).toEqual([{ request: "after blur" }]);
  expect(harness.state.refreshPending).toBeFalse();

  harness.document.activeElement = summary;
  const forced = harness.refresh(true);
  harness.pending[2]!.resolve({ request: "forced while focused" });
  await forced;
  expect(harness.drawn).toEqual([{ request: "after blur" }, { request: "forced while focused" }]);
  expect(harness.state.refreshPending).toBeFalse();
  expect(harness.state.busy).toBe(0);
  expect(harness.state.refreshInFlight).toBe(0);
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

test("deferred focus and dialog refreshes do not suppress valid status responses", async () => {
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
