import { parseHTML } from "linkedom";
import { createDashboardPreview, type DashboardPreview } from "./dashboard-ui.js";

/**
 * Executes the real dashboard page against the sanitized in-memory fixture with
 * linkedom. Layout-dependent browser APIs are stubbed; DOM, events, fetch
 * routing, and the shipped client script are real.
 */
export interface DashboardApp {
  readonly document: Document;
  readonly window: Window & typeof globalThis;
  readonly preview: DashboardPreview;
  readonly client: DashboardClient;
  readonly location: { hash: string; href: string; pathname: string };
  readonly requests: string[];
  readonly hooks: Array<(path: string, init: RequestInit) => Promise<Response> | undefined>;
  settle(): Promise<void>;
  click(selector: string): Promise<void>;
  input(selector: string, value: string): Promise<void>;
  /** Opens the Overview filter dialog through its funnel trigger. */
  openBoardFilter(): Promise<void>;
  /** Checks or unchecks a repository row in the open filter dialog by repository ID. */
  toggleFilterRepository(repositoryId: string, checked: boolean): Promise<void>;
  /** Checks the one-step "All repositories" row in the open filter dialog. */
  selectAllRepositories(): Promise<void>;
  /** Repository rows of the open filter dialog, in display order. */
  filterRepositoryRows(): Array<{ id: string; label: string; checked: boolean }>;
  applyFilter(): Promise<void>;
  cancelFilter(): Promise<void>;
  /** Dispatches the native Escape `cancel` event on the open filter dialog. */
  escapeFilter(): Promise<void>;
  /**
   * Holds every later request to `path` (query string ignored) until the test answers it,
   * so POST and status GET latency can be delayed independently. Held requests are logged
   * in `requests` when they are sent, not when they are answered.
   */
  hold(path: string): HeldRequests;
}

export interface HeldRequests {
  /** Parsed JSON bodies (or null) of every intercepted request, in send order. */
  readonly bodies: unknown[];
  /** Intercepted requests still waiting for an answer. */
  readonly pending: number;
  /** Answers the oldest held request with `response`, or forwards it to the preview handler as it is now; then settles. */
  release(response?: Response): Promise<void>;
  /** Rejects the oldest held request like a dropped connection whose outcome is unknown; then settles. */
  drop(): Promise<void>;
  /** Stops intercepting; held requests stay held, later ones reach the preview handler. */
  stop(): void;
}

/**
 * Virtual clock for the client script's own timers. Zero-delay timeouts keep running on the
 * real event loop (dialog focus, focus-out bookkeeping, `settle`); every positive timeout and
 * every interval (status/sessions/environments polling) fires only from `tick`.
 */
export interface FakeClock {
  /** Virtual milliseconds elapsed since the clock was created. */
  readonly now: number;
  /** Positive timeouts and intervals still scheduled. */
  readonly pending: number;
  /** Advances virtual time by `ms`, firing due timers in order and flushing the event loop after each. */
  tick(ms: number): Promise<void>;
  setTimeout(callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]): unknown;
  clearTimeout(id: unknown): void;
  setInterval(callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]): unknown;
  clearInterval(id: unknown): void;
}

export function createFakeClock(): FakeClock {
  // Fake handles are fresh objects, so they never collide with real zero-delay timer handles.
  const timers = new Map<object, { due: number; every: number | null; run: () => void }>();
  let now = 0;
  const flush = async () => {
    for (let index = 0; index < 6; index++) await new Promise((resolve) => setTimeout(resolve, 0));
  };
  const schedule = (callback: (...args: unknown[]) => void, ms: number, args: unknown[], every: boolean) => {
    const id = {};
    const delay = Math.max(1, Number.isFinite(ms) ? ms : 0);
    timers.set(id, { due: now + delay, every: every ? delay : null, run: () => callback(...args) });
    return id;
  };
  const clear = (id: unknown) => {
    if (typeof id === "object" && id !== null && timers.delete(id)) return;
    clearTimeout(id as ReturnType<typeof setTimeout>);
  };
  return {
    get now() {
      return now;
    },
    get pending() {
      return timers.size;
    },
    async tick(ms) {
      const target = now + ms;
      for (;;) {
        let id: object | null = null;
        for (const [candidate, timer] of timers)
          if (timer.due <= target && (id === null || timer.due < timers.get(id)!.due)) id = candidate;
        if (id === null) break;
        const timer = timers.get(id)!;
        now = timer.due;
        if (timer.every === null) timers.delete(id);
        else timer.due = now + timer.every;
        timer.run();
        await flush();
      }
      now = target;
      await flush();
    },
    setTimeout(callback, ms = 0, ...args) {
      if (!(ms > 0)) return setTimeout(() => callback(...args), 0);
      return schedule(callback, ms, args, false);
    },
    clearTimeout: clear,
    setInterval(callback, ms = 0, ...args) {
      return schedule(callback, ms, args, true);
    },
    clearInterval: clear,
  };
}

export interface DashboardClient {
  refresh(force?: boolean): Promise<void>;
  drawCards(status: unknown): void;
  renderExecutionHistory(preserve?: boolean): void;
  refreshSessions(force?: boolean): Promise<void>;
  refreshRepositories(): Promise<void>;
  refreshEnvironments(force?: boolean, activeId?: string): Promise<void>;
  /** retained maps a read-only row's execution key to the reason shown beside it. */
  renderExecutionTable(sessions: readonly unknown[], retained?: Map<string, string>, expanded?: Set<string>): Element;
  /** Applied Reviews query and the displayed server page (`page` is null before the first page). */
  executionHistory: {
    query: {
      repositoryIds: string[];
      state: string;
      environment: string;
      period: string;
      pageSize: number;
      order: string;
    };
    fresh: boolean;
    page: { pageToken: string; total: number; offset: number; hasPrevious: boolean; hasNext: boolean } | null;
    rows: Array<{ jobId: string; attempt: number }>;
    retained: Map<string, string>;
    error: string;
    notice: string;
    expanded: Set<string>;
  };
  sortedCards(cards: readonly unknown[], direction?: string): unknown[];
  selectTab(name: string, persist?: boolean): void;
  pollSessions(): void;
  renderCardBoard(cards: readonly unknown[]): void;
  state: Record<string, unknown>;
}

class FormDataStub {
  private readonly values = new Map<string, string>();
  constructor(form: HTMLFormElement) {
    for (const input of form.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
      "input,select,textarea",
    )) {
      if (!input.name) continue;
      if (
        input instanceof Object &&
        "type" in input &&
        input.type === "checkbox" &&
        !(input as HTMLInputElement).checked
      )
        continue;
      this.values.set(input.name, input.value ?? "on");
    }
  }
  get(name: string): string | null {
    return this.values.get(name) ?? null;
  }
}

export async function createDashboardApp(
  storageOverride?: Pick<Storage, "getItem" | "setItem" | "removeItem">,
  preview = createDashboardPreview(),
  locks: {
    request: (name: string, options: { mode: "exclusive" }, callback: () => unknown) => Promise<unknown>;
  } | null = { request: async (_name, _options, callback) => callback() },
  initialHook?: DashboardApp["hooks"][number],
  /** Drives the client's timers and polling; without it intervals never fire and timeouts are real. */
  clock?: FakeClock,
): Promise<DashboardApp> {
  const response = await preview.handler(
    new Request("http://localhost/dashboard", { headers: { authorization: preview.auth } }),
  );
  const html = await response.text();
  const { window, document } = parseHTML(html);

  // linkedom has no HTMLDialogElement; parsed and script-created dialogs share these stubs.
  const stubDialog = (node: HTMLDialogElement) => {
    Object.defineProperty(node, "open", {
      configurable: true,
      get() {
        return node.hasAttribute("open");
      },
      set(value: boolean) {
        if (value) node.setAttribute("open", "");
        else node.removeAttribute("open");
      },
    });
    node.showModal = () => {
      node.setAttribute("open", "");
    };
    node.close = () => {
      node.removeAttribute("open");
    };
  };
  for (const dialog of document.querySelectorAll("dialog")) stubDialog(dialog as HTMLDialogElement);
  const createElement = document.createElement.bind(document);
  Object.defineProperty(document, "createElement", {
    configurable: true,
    value: (name: string) => {
      const element = createElement(name);
      if (name.toLowerCase() === "dialog") stubDialog(element as unknown as HTMLDialogElement);
      return element;
    },
  });

  const activeElement = { current: null as Element | null };
  Object.defineProperty(document, "activeElement", {
    configurable: true,
    get: () => activeElement.current ?? document.body,
  });
  const proto = window.HTMLElement.prototype as unknown as {
    focus: () => void;
    blur: () => void;
    getClientRects?: () => unknown;
    scrollIntoView?: () => void;
    getBoundingClientRect?: () => unknown;
  };
  proto.focus = function (this: HTMLElement) {
    activeElement.current = this;
  };
  proto.blur = function (this: HTMLElement) {
    if (activeElement.current === this) activeElement.current = null;
    if (this.onblur) this.onblur.call(this, new window.Event("blur") as unknown as FocusEvent);
  };
  proto.getClientRects = () => [{ width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20 }];
  proto.getBoundingClientRect = () => ({ width: 100, height: 20, top: 0, left: 0, right: 100, bottom: 20, x: 0, y: 0 });
  proto.scrollIntoView = () => {};
  (document.documentElement as HTMLElement).scrollIntoView = () => {};
  Object.defineProperty(window.HTMLInputElement.prototype, "required", {
    configurable: true,
    get(this: HTMLInputElement) {
      return this.hasAttribute("required");
    },
    set(this: HTMLInputElement, value: boolean) {
      this.toggleAttribute("required", value);
    },
  });
  Object.defineProperty(window.HTMLInputElement.prototype, "valueAsNumber", {
    configurable: true,
    get(this: HTMLInputElement) {
      return this.value === "" ? Number.NaN : Number(this.value);
    },
  });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });
  Object.defineProperty(window, "getComputedStyle", {
    configurable: true,
    value: () => ({ getPropertyValue: () => "" }),
  });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  });
  Object.defineProperty(document, "hidden", { configurable: true, value: false });

  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      storage.set(key, value);
    },
    removeItem: (key: string) => {
      storage.delete(key);
    },
  };
  const location = {
    hash: "",
    href: "http://localhost/dashboard",
    pathname: "/dashboard",
  };
  const history = {
    replaceState: (_state: unknown, _title: string, url?: string) => {
      if (typeof url === "string") {
        const next = new URL(url, "http://localhost/dashboard");
        location.hash = next.hash;
        location.href = next.href;
      }
    },
  };

  const requests: string[] = [];
  const hooks: DashboardApp["hooks"] = initialHook ? [initialHook] : [];
  const toPreview = (path: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    headers.set("authorization", preview.auth);
    return new Request(new URL(path, "http://localhost/dashboard"), { ...init, headers });
  };
  const fetchStub = async (path: string, init: RequestInit = {}) => {
    for (const hook of hooks) {
      const response = hook(path, init);
      if (response !== undefined) return response;
    }
    const request = toPreview(path, init);
    requests.push(`${request.method} ${new URL(request.url).pathname}`);
    return preview.handler(request);
  };

  const script = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g))
    .map((match) => match[1]!)
    .sort((left, right) => right.length - left.length)[0];
  if (!script) throw new Error("dashboard script missing");
  const factory = new Function(
    "window",
    "document",
    "fetch",
    "location",
    "history",
    "localStorage",
    "matchMedia",
    "setInterval",
    "clearInterval",
    "MutationObserver",
    "ResizeObserver",
    "HTMLDialogElement",
    "FormData",
    "HTMLElement",
    "Event",
    "CustomEvent",
    "getComputedStyle",
    "requestAnimationFrame",
    "setTimeout",
    "clearTimeout",
    `${script}
return {refresh,drawCards,renderExecutionHistory,refreshSessions,refreshRepositories,refreshEnvironments,renderExecutionTable,executionHistory,sortedCards,renderCardBoard,state,selectTab,pollSessions};`,
  );
  class ObserverStub {
    observe() {}
    disconnect() {}
    unobserve() {}
  }
  for (const form of document.querySelectorAll("form")) {
    Object.defineProperty(form, "elements", {
      configurable: true,
      value: new Proxy(
        {},
        {
          get: (_target, name) =>
            name === "namedItem"
              ? (key: string) => form.querySelector(`[name="${key}"]`)
              : typeof name === "string"
                ? form.querySelector(`[name="${name}"]`)
                : undefined,
        },
      ),
    });
    (form as HTMLFormElement).reset = () => {
      for (const input of form.querySelectorAll("input,textarea,select")) {
        const field = input as HTMLInputElement;
        if (field.type === "checkbox" || field.type === "radio") field.checked = field.defaultChecked;
        else {
          try {
            field.value = field.defaultValue ?? "";
          } catch {
            // linkedom exposes some form controls with a read-only value; reset is best-effort here.
          }
        }
      }
    };
  }
  const client = factory(
    new Proxy(window, {
      get: (target, property) => (property === "navigator" ? { locks } : Reflect.get(target, property)),
    }),
    document,
    fetchStub,
    location,
    history,
    storageOverride ?? localStorage,
    window.matchMedia,
    clock ? clock.setInterval : () => 0,
    clock ? clock.clearInterval : () => {},
    ObserverStub,
    ObserverStub,
    window.HTMLDialogElement ?? window.HTMLElement,
    FormDataStub,
    window.HTMLElement,
    window.Event,
    window.CustomEvent,
    window.getComputedStyle,
    (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0),
    clock ? clock.setTimeout : setTimeout,
    clock ? clock.clearTimeout : clearTimeout,
  ) as DashboardClient;

  const settle = async () => {
    for (let index = 0; index < 6; index++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };
  await settle();
  const openFilter = () => {
    const dialog = document.querySelector<HTMLDialogElement>(".filter-dialog[open]");
    if (!dialog) throw new Error("no open filter dialog");
    return dialog;
  };
  const filterOptions = () => [
    ...openFilter().querySelectorAll<HTMLInputElement>(".filter-repository-list .filter-option input"),
  ];
  const change = async (input: HTMLInputElement, checked: boolean) => {
    input.checked = checked;
    input.dispatchEvent(new window.Event("change", { bubbles: true }));
    await settle();
  };
  return {
    document: document as unknown as Document,
    window: window as unknown as Window & typeof globalThis,
    preview,
    client,
    location,
    requests,
    hooks,
    settle,
    async click(selector) {
      const element = document.querySelector<HTMLElement>(selector);
      if (!element) throw new Error(`missing ${selector}`);
      element.click();
      await settle();
    },
    async input(selector, value) {
      const element = document.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(selector);
      if (!element) throw new Error(`missing ${selector}`);
      element.value = value;
      element.dispatchEvent(new window.Event("input", { bubbles: true }));
      element.dispatchEvent(new window.Event("change", { bubbles: true }));
      await settle();
    },
    async openBoardFilter() {
      const trigger = document.querySelector<HTMLButtonElement>("#board-filter-trigger");
      if (!trigger) throw new Error("missing #board-filter-trigger");
      trigger.click();
      await settle();
    },
    async toggleFilterRepository(repositoryId, checked) {
      const input = filterOptions().find((candidate) => candidate.value === repositoryId);
      if (!input) throw new Error(`missing filter repository ${repositoryId}`);
      await change(input, checked);
    },
    async selectAllRepositories() {
      const input = openFilter().querySelector<HTMLInputElement>(".filter-field > .filter-option input");
      if (!input) throw new Error("missing All repositories option");
      await change(input, true);
    },
    filterRepositoryRows() {
      return filterOptions().map((input) => ({
        id: input.value,
        label: input.closest("label")?.textContent ?? "",
        checked: input.checked,
      }));
    },
    async applyFilter() {
      const button = [...openFilter().querySelectorAll<HTMLButtonElement>(".dialog-actions button")].find(
        (candidate) => candidate.textContent === "Apply",
      );
      if (!button) throw new Error("missing Apply");
      button.click();
      await settle();
    },
    async cancelFilter() {
      const button = [...openFilter().querySelectorAll<HTMLButtonElement>(".dialog-actions button")].find(
        (candidate) => candidate.textContent === "Cancel",
      );
      if (!button) throw new Error("missing Cancel");
      button.click();
      await settle();
    },
    async escapeFilter() {
      openFilter().dispatchEvent(new window.Event("cancel", { cancelable: true }));
      await settle();
    },
    hold(path) {
      const bodies: unknown[] = [];
      const held: Array<{
        path: string;
        init: RequestInit;
        resolve: (response: Response) => void;
        reject: (error: Error) => void;
      }> = [];
      let active = true;
      const hook: DashboardApp["hooks"][number] = (requested, init) => {
        if (!active || new URL(requested, "http://localhost/dashboard").pathname !== path) return undefined;
        const request = toPreview(requested, init);
        requests.push(`${request.method} ${path}`);
        bodies.push(typeof init.body === "string" ? JSON.parse(init.body) : null);
        return new Promise<Response>((resolve, reject) => {
          if (init.signal?.aborted) {
            reject(init.signal.reason);
            return;
          }
          const entry = { path: requested, init, resolve, reject };
          held.push(entry);
          // Like a real fetch, an aborted held request rejects and is no longer answerable.
          init.signal?.addEventListener("abort", () => {
            const index = held.indexOf(entry);
            if (index === -1) return;
            held.splice(index, 1);
            reject(init.signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"));
          });
        });
      };
      hooks.unshift(hook);
      const next = () => {
        const entry = held.shift();
        if (!entry) throw new Error(`no held request for ${path}`);
        return entry;
      };
      return {
        bodies,
        get pending() {
          return held.length;
        },
        async release(response) {
          const entry = next();
          entry.resolve(response ?? (await preview.handler(toPreview(entry.path, entry.init))));
          await settle();
        },
        async drop() {
          next().reject(new TypeError("Failed to fetch"));
          await settle();
        },
        stop() {
          active = false;
        },
      };
    },
  };
}
