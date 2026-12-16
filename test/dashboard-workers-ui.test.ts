import { expect, test } from "bun:test";
import { createDashboardHandler, type DashboardControl } from "../src/http/dashboard.js";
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

test("disabled worker action count follows the server snapshot and is unknown during pending or failed reads", async () => {
  const { app, cards } = await workers();
  const card = workerCard(cards, "WSL");
  const button = card.querySelector<HTMLButtonElement>("[data-worker-action=stop-requeue]")!;
  expect(button.textContent).toBe("Stop and requeue 2 reviews");
  let targets = [{ jobId: "one", attempt: 1, pullRequestNumber: 7 }];
  let deferred: ReturnType<typeof Promise.withResolvers<Response>> | undefined;
  let fail = false;
  app.hooks.push((path, init) => {
    if (path !== "/dashboard/api/environment-requeue?environmentId=wsl" || init.method !== "GET") return;
    if (deferred) return deferred.promise.then((response) => response.clone());
    if (fail) return Promise.resolve(Response.json({ error: "unavailable" }, { status: 503 }));
    return Promise.resolve(Response.json({ targets, operations: [] }));
  });
  await app.client.refreshEnvironments(true);
  await app.settle();
  expect(button.textContent).toBe("Stop and requeue 1 review");
  targets = [];
  await app.client.refreshEnvironments(true);
  await app.settle();
  expect(button.textContent).toBe("Stop and requeue 0 reviews");
  deferred = Promise.withResolvers<Response>();
  await app.client.refreshEnvironments(true);
  await app.settle();
  expect(button.textContent).toBe("Stop and requeue reviews");
  Object.assign(app.preview.state.environments.find((worker) => worker.id === "wsl")!, { revision: 8 });
  await app.client.refreshEnvironments(true);
  await app.settle();
  deferred.resolve(Response.json({ targets: [{ jobId: "old", attempt: 1, pullRequestNumber: 8 }], operations: [] }));
  await app.settle();
  expect(button.textContent).toBe("Stop and requeue reviews");
  deferred = undefined;
  fail = true;
  await app.client.refreshEnvironments(true);
  await app.settle();
  expect(button.textContent).toBe("Stop and requeue reviews");
  expect(app.requests.filter((request) => request === "POST /dashboard/api/environment-requeue")).toEqual([]);
});

test("disabled worker confirmation preserves exact attempts across cancellation, lost responses and reconnect", async () => {
  const { app, cards } = await workers();
  const card = workerCard(cards, "WSL");
  const button = card.querySelector<HTMLButtonElement>("[data-worker-action=stop-requeue]")!;
  expect(button.hidden).toBeFalse();
  expect(
    workerCard(cards, "Remote GPU").querySelector<HTMLButtonElement>("[data-worker-action=stop-requeue]")!.hidden,
  ).toBeTrue();
  const targets = [
    { jobId: "job-a", attempt: 3, pullRequestNumber: 42 },
    { jobId: "job-b", attempt: 2, pullRequestNumber: 43 },
  ];
  const posts: any[] = [];
  let operation: any = null;
  app.hooks.push((path, init) => {
    if (!path.startsWith("/dashboard/api/environment-requeue")) return;
    if (path.includes("?operationId=") && init.method === "GET")
      return Promise.resolve(Response.json({ operation: null }));
    if (init.method === "GET")
      return Promise.resolve(Response.json({ targets, operations: operation ? [operation] : [] }));
    const request = JSON.parse(String(init.body));
    posts.push(request);
    operation ??= {
      id: request.id,
      environmentId: request.environmentId,
      environmentRevision: request.revision,
      items: [
        { jobId: "job-a", attempt: 3, pullRequestNumber: 42, state: "requeued", reason: null },
        { jobId: "job-b", attempt: 2, pullRequestNumber: 43, state: "excluded", reason: "stale_or_publication_owned" },
      ],
    };
    return posts.length === 1
      ? Promise.reject(new Error("connection lost"))
      : Promise.resolve(Response.json(operation));
  });
  button.click();
  await app.settle();
  let dialog = app.document.querySelector<HTMLDialogElement>("dialog[open]")!;
  expect(dialog.textContent).toContain("Progress will be lost.");
  expect(dialog.textContent).toContain(
    "Reviews of each affected PR, including new commits, are blocked until termination is verified.",
  );
  expect(dialog.textContent).toContain("If evidence is lost, the block may be indefinite.");
  expect(dialog.textContent).toContain("Only these exact attempts are included:");
  expect(dialog.textContent).toContain("PR #42 · job-a · attempt 3");
  expect(dialog.textContent).toContain("PR #43 · job-b · attempt 2");
  [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!.click();
  await app.settle();
  expect(posts).toHaveLength(0);
  button.click();
  await app.settle();
  dialog = app.document.querySelector<HTMLDialogElement>("dialog[open]")!;
  [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Stop and requeue")!.click();
  await app.settle();
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({
    environmentId: "wsl",
    revision: 7,
    targets: [
      { jobId: "job-a", attempt: 3, pullRequestNumber: 42 },
      { jobId: "job-b", attempt: 2, pullRequestNumber: 43 },
    ],
  });
  targets[1]!.attempt = 4;
  await app.client.refreshEnvironments(true);
  await app.settle();
  expect(posts).toHaveLength(1);
  expect(card.textContent).toContain(
    "PR #42 · job-a · attempt 3: Requeued for normal scheduling; dispatch is not confirmed.",
  );
  expect(card.textContent).toContain(
    "PR #43 · job-b · attempt 2: Excluded: attempt is stale or publication already owns it.",
  );
});

test.each([
  "accepted",
  "rejected",
])("transient storage read denial after %s never replays the definitive request", async (result) => {
  const values = new Map<string, string>();
  let denyRead = false,
    posts = 0;
  const storage = {
    getItem: (key: string) => {
      if (denyRead && key === "parang.v2.environment-requeue.wsl") {
        denyRead = false;
        throw new Error("denied");
      }
      return values.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
  const app = await createDashboardApp(storage);
  app.hooks.push((path, init) => {
    if (!path.startsWith("/dashboard/api/environment-requeue")) return;
    if (path.includes("?operationId=") && init.method === "GET")
      return Promise.resolve(Response.json({ operation: null }));
    if (init.method === "GET")
      return Promise.resolve(
        Response.json({ targets: [{ jobId: "job", attempt: 1, pullRequestNumber: 7 }], operations: [] }),
      );
    posts++;
    denyRead = true;
    return Promise.resolve(
      result === "accepted"
        ? Response.json({})
        : Response.json({ error: "stale", code: "environment_requeue_rejected" }, { status: 409 }),
    );
  });
  const card = workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "WSL");
  const button = card.querySelector<HTMLButtonElement>("[data-worker-action=stop-requeue]")!;
  button.click();
  await app.settle();
  const dialog = app.document.querySelector<HTMLDialogElement>("dialog[open]")!;
  [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Stop and requeue")!.click();
  await app.settle();
  await app.client.refreshEnvironments(true);
  await app.settle();
  await app.client.refreshEnvironments(true);
  await app.settle();
  expect(posts).toBe(1);
  expect(values.has("parang.v2.environment-requeue.wsl")).toBeTrue();
  expect(button.disabled).toBeTrue();
  expect(card.textContent).toContain("cannot be verified against server history");
});

test.each([
  "accepted",
  "rejected",
])("failed cleanup after %s never causes replay, including after reload", async (result) => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: () => {
      throw new Error("cleanup denied");
    },
  };
  const app = await createDashboardApp(storage);
  let posts = 0;
  if (result === "rejected")
    app.hooks.push((path, init) => {
      if (path === "/dashboard/api/environment-requeue" && init.method === "POST") {
        posts++;
        return Promise.resolve(
          Response.json({ error: "stale", code: "environment_requeue_rejected" }, { status: 409 }),
        );
      }
    });
  const button = workerCard(
    [...app.document.querySelectorAll<HTMLElement>(".worker-card")],
    "WSL",
  ).querySelector<HTMLButtonElement>("[data-worker-action=stop-requeue]")!;
  button.click();
  await app.settle();
  const dialog = app.document.querySelector<HTMLDialogElement>("dialog[open]")!;
  [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Stop and requeue")!.click();
  await app.settle();
  await app.client.refreshEnvironments(true);
  await app.settle();
  expect(button.disabled).toBeTrue();
  expect(button.closest(".worker-card")!.textContent).toContain("Browser storage cannot safely save");
  expect(
    result === "accepted" ? app.requests.filter((x) => x === "POST /dashboard/api/environment-requeue").length : posts,
  ).toBe(1);
  const recreated = await createDashboardApp(storage, app.preview);
  await recreated.client.refreshEnvironments(true);
  await recreated.settle();
  const newButton = workerCard(
    [...recreated.document.querySelectorAll<HTMLElement>(".worker-card")],
    "WSL",
  ).querySelector<HTMLButtonElement>("[data-worker-action=stop-requeue]")!;
  expect(newButton.disabled).toBeTrue();
  expect(recreated.requests.filter((x) => x === "POST /dashboard/api/environment-requeue")).toEqual([]);
  if (result === "rejected")
    expect(newButton.closest(".worker-card")!.textContent).toContain("cannot be verified against server history");
});

test.each([
  "removed",
  "replaced",
  "same-id-changed",
])("concurrent tab %s pending request during history read is never overwritten or posted", async (change) => {
  const values = new Map<string, string>();
  const key = "parang.v2.environment-requeue.wsl";
  const storage = {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => {
      values.set(name, value);
    },
    removeItem: (name: string) => {
      values.delete(name);
    },
  };
  const app = await createDashboardApp(storage);
  let posts = 0,
    deferredHistory: ReturnType<typeof Promise.withResolvers<Response>> | undefined;
  app.hooks.push((path, init) => {
    if (!path.startsWith("/dashboard/api/environment-requeue")) return;
    if (path.includes("?operationId=") && init.method === "GET")
      return Promise.resolve(Response.json({ operation: null }));
    if (init.method === "GET")
      return (
        deferredHistory?.promise ??
        Promise.resolve(
          Response.json({ targets: [{ jobId: "job", attempt: 1, pullRequestNumber: 7 }], operations: [] }),
        )
      );
    posts++;
    return Promise.reject(new Error("connection lost"));
  });
  const card = workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "WSL");
  card.querySelector<HTMLButtonElement>("[data-worker-action=stop-requeue]")!.click();
  await app.settle();
  const dialog = app.document.querySelector<HTMLDialogElement>("dialog[open]")!;
  [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Stop and requeue")!.click();
  await app.settle();
  expect(posts).toBe(1);
  const original = JSON.parse(values.get(key)!);
  deferredHistory = Promise.withResolvers<Response>();
  await app.client.refreshEnvironments(true);
  await app.settle();
  if (change === "removed") values.delete(key);
  else
    values.set(
      key,
      JSON.stringify({
        ...original,
        id: change === "replaced" ? "other" : original.id,
        targets: [{ jobId: "other-job", attempt: 2, pullRequestNumber: 9 }],
      }),
    );
  const expected = values.get(key);
  deferredHistory.resolve(Response.json({ targets: [], operations: [] }));
  await app.settle();
  expect(posts).toBe(1);
  expect(values.get(key)).toBe(expected);
});

test.each([
  "read-denied",
  "replaced",
])("matching history revokes retry before %s storage read and later eviction", async (change) => {
  const values = new Map<string, string>();
  const key = "parang.v2.environment-requeue.wsl";
  let denyRead = false,
    posts = 0;
  const storage = {
    getItem: (name: string) => {
      if (denyRead && name === key) {
        denyRead = false;
        throw new Error("denied");
      }
      return values.get(name) ?? null;
    },
    setItem: (name: string, value: string) => {
      values.set(name, value);
    },
    removeItem: (name: string) => {
      values.delete(name);
    },
  };
  const app = await createDashboardApp(storage);
  let deferredHistory: ReturnType<typeof Promise.withResolvers<Response>> | undefined;
  app.hooks.push((path, init) => {
    if (!path.startsWith("/dashboard/api/environment-requeue")) return;
    if (path.includes("?operationId=") && init.method === "GET")
      return Promise.resolve(Response.json({ operation: null }));
    if (init.method === "GET")
      return deferredHistory
        ? deferredHistory.promise.then((response) => response.clone())
        : Promise.resolve(
            Response.json({ targets: [{ jobId: "job", attempt: 1, pullRequestNumber: 7 }], operations: [] }),
          );
    posts++;
    return Promise.reject(new Error("connection lost"));
  });
  const card = workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "WSL");
  card.querySelector<HTMLButtonElement>("[data-worker-action=stop-requeue]")!.click();
  await app.settle();
  const dialog = app.document.querySelector<HTMLDialogElement>("dialog[open]")!;
  [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Stop and requeue")!.click();
  await app.settle();
  expect(posts).toBe(1);
  const original = values.get(key)!;
  const request = JSON.parse(original);
  deferredHistory = Promise.withResolvers<Response>();
  await app.client.refreshEnvironments(true);
  await app.settle();
  if (change === "read-denied") denyRead = true;
  else values.set(key, JSON.stringify({ ...request, id: "other" }));
  deferredHistory.resolve(
    Response.json({
      targets: [],
      operations: [
        {
          id: request.id,
          environmentId: request.environmentId,
          environmentRevision: request.revision,
          items: request.targets.map((target: object) => ({ ...target, state: "checking", reason: null })),
        },
      ],
    }),
  );
  await app.settle();
  if (change === "replaced") expect(JSON.parse(values.get(key)!).id).toBe("other");
  values.set(key, original);
  deferredHistory = undefined;
  await app.client.refreshEnvironments(true);
  await app.settle();
  expect(posts).toBe(1);
  expect(values.get(key)).toBe(original);
});

test("acknowledgement does not clear a replacement with the same operation ID", async () => {
  const values = new Map<string, string>();
  const key = "parang.v2.environment-requeue.wsl";
  const storage = {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => {
      values.set(name, value);
    },
    removeItem: (name: string) => {
      values.delete(name);
    },
  };
  const app = await createDashboardApp(storage);
  const post = Promise.withResolvers<Response>();
  app.hooks.push((path, init) => {
    if (!path.startsWith("/dashboard/api/environment-requeue")) return;
    if (path.includes("?operationId=") && init.method === "GET")
      return Promise.resolve(Response.json({ operation: null }));
    if (init.method === "GET")
      return Promise.resolve(
        Response.json({ targets: [{ jobId: "job", attempt: 1, pullRequestNumber: 7 }], operations: [] }),
      );
    return post.promise;
  });
  const card = workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "WSL");
  card.querySelector<HTMLButtonElement>("[data-worker-action=stop-requeue]")!.click();
  await app.settle();
  const dialog = app.document.querySelector<HTMLDialogElement>("dialog[open]")!;
  [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Stop and requeue")!.click();
  await app.settle();
  const replacement = JSON.stringify({
    ...JSON.parse(values.get(key)!),
    targets: [{ jobId: "replacement", attempt: 1, pullRequestNumber: 8 }],
  });
  values.set(key, replacement);
  post.resolve(Response.json({}));
  await app.settle();
  expect(values.get(key)).toBe(replacement);
});

test.each([
  "absent",
  "present",
  "failed",
  "replaced",
])("discard local pending request is safe when exact lookup is %s", async (scenario) => {
  const key = "parang.v2.environment-requeue.wsl";
  const pending = {
    id: "old-op",
    environmentId: "wsl",
    revision: 7,
    targets: [{ jobId: "job", attempt: 1, pullRequestNumber: 7 }],
  };
  const values = new Map<string, string>([[key, JSON.stringify(pending)]]);
  const storage = {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => {
      values.set(name, value);
    },
    removeItem: (name: string) => {
      values.delete(name);
    },
  };
  let queue = Promise.resolve<unknown>(undefined);
  const locks = {
    request(name: string, options: { mode: "exclusive" }, callback: () => unknown) {
      expect(name).toBe(key);
      expect(options.mode).toBe("exclusive");
      const result = queue.then(callback);
      queue = result.catch(() => {});
      return result;
    },
  };
  const app = await createDashboardApp(storage, undefined, locks);
  const card = workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "WSL");
  const discard = card.querySelector<HTMLButtonElement>("[data-worker-action=discard-local-requeue]")!;
  expect(discard.hidden).toBeFalse();
  const lookup = Promise.withResolvers<Response>();
  let posts = 0,
    lookups = 0;
  app.hooks.push((path, init) => {
    if (path === "/dashboard/api/environment-requeue?operationId=old-op") {
      lookups++;
      return lookup.promise;
    }
    if (path === "/dashboard/api/environment-requeue" && init.method === "POST") {
      posts++;
      return Promise.resolve(Response.json({}));
    }
  });
  discard.click();
  await app.settle();
  const dialog = app.document.querySelector<HTMLDialogElement>("dialog[open]")!;
  expect(dialog.textContent).toContain("does not cancel a server operation");
  [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Discard local request")!.click();
  await app.settle();
  expect(lookups).toBe(1);
  const replacement = JSON.stringify({ ...pending, id: "newer" });
  if (scenario === "replaced") {
    void locks.request(key, { mode: "exclusive" }, () => values.set(key, replacement));
    await app.settle();
    expect(values.get(key)).toBe(replacement);
  }
  if (scenario === "failed") lookup.resolve(Response.json({ error: "unavailable" }, { status: 503 }));
  else lookup.resolve(Response.json({ operation: scenario === "present" ? { id: "old-op" } : null }));
  await app.settle();
  expect(values.get(key)).toBe(
    scenario === "absent" ? undefined : scenario === "replaced" ? replacement : JSON.stringify(pending),
  );
  expect(posts).toBe(0);
  if (scenario === "absent") {
    expect(card.textContent).toContain("No server operation was cancelled");
    const begin = card.querySelector<HTMLButtonElement>("[data-worker-action=stop-requeue]")!;
    expect(begin.disabled).toBeFalse();
    const previousGets = app.requests.filter((request) => request === "GET /dashboard/api/environment-requeue").length;
    begin.click();
    await app.settle();
    expect(
      app.requests.filter((request) => request === "GET /dashboard/api/environment-requeue").length,
    ).toBeGreaterThan(previousGets);
    const newDialog = app.document.querySelector<HTMLDialogElement>("dialog[open]")!;
    expect(newDialog.textContent).toContain("PR #128");
    [...newDialog.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!.click();
    await app.settle();
    expect(posts).toBe(0);
  }
});

test("discard confirmation cancellation and revision change preserve local intent", async () => {
  const key = "parang.v2.environment-requeue.wsl";
  const pending = JSON.stringify({ id: "old-op", environmentId: "wsl", revision: 7, targets: [] });
  const values = new Map<string, string>([[key, pending]]);
  const storage = {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => {
      values.set(name, value);
    },
    removeItem: (name: string) => {
      values.delete(name);
    },
  };
  const app = await createDashboardApp(storage);
  const card = workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "WSL");
  const discard = card.querySelector<HTMLButtonElement>("[data-worker-action=discard-local-requeue]")!;
  discard.click();
  await app.settle();
  let dialog = app.document.querySelector<HTMLDialogElement>("dialog[open]")!;
  [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Keep local request")!.click();
  await app.settle();
  expect(values.get(key)).toBe(pending);
  discard.click();
  await app.settle();
  dialog = app.document.querySelector<HTMLDialogElement>("dialog[open]")!;
  Object.assign(app.preview.state.environments.find((worker) => worker.id === "wsl")!, { revision: 8 });
  await app.client.refreshEnvironments(true);
  await app.settle();
  [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Discard local request")!.click();
  await app.settle();
  expect(values.get(key)).toBe(pending);
  expect(app.requests.filter((request) => request === "POST /dashboard/api/environment-requeue")).toEqual([]);
});

test("cross-tab writer at cleanup deletion boundary cannot lose its pending request", async () => {
  const key = "parang.v2.environment-requeue.wsl";
  const a = {
    id: "a",
    environmentId: "wsl",
    revision: 7,
    targets: [{ jobId: "job-a", attempt: 1, pullRequestNumber: 1 }],
  };
  const b = {
    id: "b",
    environmentId: "wsl",
    revision: 7,
    targets: [{ jobId: "job-b", attempt: 1, pullRequestNumber: 2 }],
  };
  const values = new Map<string, string>([[key, JSON.stringify(a)]]);
  let queue = Promise.resolve<unknown>(undefined),
    held = false,
    writer: Promise<unknown> | undefined;
  const locks = {
    request: (name: string, options: { mode: "exclusive" }, callback: () => unknown) => {
      expect(name).toBe(key);
      expect(options.mode).toBe("exclusive");
      const current = queue.then(async () => {
        held = true;
        try {
          return await callback();
        } finally {
          held = false;
        }
      });
      queue = current.catch(() => {});
      return current;
    },
  };
  const storage = {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => {
      values.set(name, value);
    },
    removeItem: (name: string) => {
      if (name === key) expect(held).toBeTrue();
      if (name === key && !writer)
        writer = locks.request(key, { mode: "exclusive" }, () => values.set(key, JSON.stringify(b)));
      values.delete(name);
    },
  };
  const app = await createDashboardApp(storage, undefined, locks);
  const card = workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "WSL");
  card.querySelector<HTMLButtonElement>("[data-worker-action=discard-local-requeue]")!.click();
  await app.settle();
  const dialog = app.document.querySelector<HTMLDialogElement>("dialog[open]")!;
  [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Discard local request")!.click();
  await app.settle();
  await writer;
  expect(values.get(key)).toBe(JSON.stringify(b));
  expect(app.requests.filter((request) => request === "POST /dashboard/api/environment-requeue")).toEqual([]);
});

test.each([
  "discard-revision",
  "discard-removed",
  "save-revision",
  "save-replaced",
])("queued lock preserves intent when %s changes", async (scenario) => {
  const key = "parang.v2.environment-requeue.wsl";
  const a = JSON.stringify({
    id: "a",
    environmentId: "wsl",
    revision: 7,
    targets: [{ jobId: "job", attempt: 1, pullRequestNumber: 7 }],
  });
  const b = JSON.stringify({
    id: "b",
    environmentId: "wsl",
    revision: 7,
    targets: [{ jobId: "other", attempt: 1, pullRequestNumber: 8 }],
  });
  const saving = scenario.startsWith("save");
  const values = new Map<string, string>(saving ? [] : [[key, a]]);
  const storage = {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => {
      values.set(name, value);
    },
    removeItem: (name: string) => {
      values.delete(name);
    },
  };
  const gate = Promise.withResolvers<void>();
  let waiting = false;
  const locks = {
    request: async (name: string, options: { mode: "exclusive" }, callback: () => unknown) => {
      expect(name).toBe(key);
      expect(options.mode).toBe("exclusive");
      waiting = true;
      await gate.promise;
      return callback();
    },
  };
  const app = await createDashboardApp(storage, undefined, locks);
  const card = workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "WSL");
  card
    .querySelector<HTMLButtonElement>(
      saving ? "[data-worker-action=stop-requeue]" : "[data-worker-action=discard-local-requeue]",
    )!
    .click();
  await app.settle();
  const dialog = app.document.querySelector<HTMLDialogElement>("dialog[open]")!;
  [...dialog.querySelectorAll("button")]
    .find((button) => button.textContent === (saving ? "Stop and requeue" : "Discard local request"))!
    .click();
  await app.settle();
  expect(waiting).toBeTrue();
  if (scenario.endsWith("revision"))
    Object.assign(app.preview.state.environments.find((worker) => worker.id === "wsl")!, { revision: 8 });
  else if (scenario === "discard-removed")
    app.preview.state.environments.splice(
      app.preview.state.environments.findIndex((worker) => worker.id === "wsl"),
      1,
    );
  else values.set(key, b);
  await app.client.refreshEnvironments(true);
  await app.settle();
  gate.resolve();
  await app.settle();
  expect(values.get(key)).toBe(scenario === "save-replaced" ? b : saving ? undefined : a);
  expect(app.requests.filter((request) => request === "POST /dashboard/api/environment-requeue")).toEqual([]);
  if (scenario === "save-replaced") expect(card.textContent).toContain("Local request changed");
});

test("legacy pending records remain untouched and block new-namespace writes", async () => {
  const legacy = "parang.environment-requeue.wsl",
    current = "parang.v2.environment-requeue.wsl";
  const values = new Map<string, string>([[legacy, "old intent"]]);
  const storage = {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => {
      values.set(name, value);
    },
    removeItem: (name: string) => {
      values.delete(name);
    },
  };
  const app = await createDashboardApp(storage);
  const card = workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "WSL");
  expect(card.textContent).toContain("An older browser request exists");
  expect(card.querySelector<HTMLButtonElement>("[data-worker-action=stop-requeue]")!.disabled).toBeTrue();
  expect(values.get(legacy)).toBe("old intent");
  expect(values.has(current)).toBeFalse();
  expect(app.requests.filter((request) => request === "POST /dashboard/api/environment-requeue")).toEqual([]);
});

test("unsupported cross-tab locking leaves history readable and prevents shared storage mutation", async () => {
  const key = "parang.v2.environment-requeue.wsl";
  const pending = JSON.stringify({ id: "a", environmentId: "wsl", revision: 7, targets: [] });
  const values = new Map<string, string>([[key, pending]]);
  const storage = {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => {
      values.set(name, value);
    },
    removeItem: (name: string) => {
      values.delete(name);
    },
  };
  const app = await createDashboardApp(storage, undefined, null);
  app.preview.state.requeueOperations.push({
    id: "history",
    environmentId: "wsl",
    environmentRevision: 7,
    items: [{ jobId: "history-job", attempt: 1, pullRequestNumber: 8, state: "checking", reason: null }],
  });
  await app.client.refreshEnvironments(true);
  await app.settle();
  const card = workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "WSL");
  expect(card.textContent).toContain("PR #8 · history-job");
  expect(card.textContent).toContain("Cross-tab browser locking is unavailable");
  expect(card.textContent).toContain("Use HTTPS or localhost");
  const active = workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "Remote GPU");
  expect(active.textContent).not.toContain("Cross-tab browser locking is unavailable");
  expect(card.querySelector<HTMLButtonElement>("[data-worker-action=stop-requeue]")!.disabled).toBeTrue();
  expect(card.querySelector<HTMLButtonElement>("[data-worker-action=discard-local-requeue]")!.disabled).toBeTrue();
  expect(values.get(key)).toBe(pending);
  expect(app.requests.filter((request) => request === "POST /dashboard/api/environment-requeue")).toEqual([]);
});

test("persisted operations reconnect with understandable per-attempt outcomes", async () => {
  const { app, cards } = await workers();
  const card = workerCard(cards, "WSL");
  app.preview.state.requeueOperations.push({
    id: "persisted",
    environmentId: "wsl",
    environmentRevision: 7,
    items: [
      { jobId: "pending", attempt: 1, pullRequestNumber: 1, state: "excluded", reason: "publication_pending" },
      {
        jobId: "completed",
        attempt: 1,
        pullRequestNumber: 2,
        state: "excluded",
        reason: "completed_or_publication_owned",
      },
      { jobId: "stale", attempt: 1, pullRequestNumber: 3, state: "excluded", reason: "stale_or_publication_owned" },
      { jobId: "drain", attempt: 1, pullRequestNumber: 4, state: "checking", reason: null },
      { jobId: "queued", attempt: 1, pullRequestNumber: 5, state: "requeued", reason: null },
      { jobId: "unknown", attempt: 1, pullRequestNumber: 6, state: "excluded", reason: "result_unknown" },
    ],
  });
  await app.client.refreshEnvironments(true);
  await app.settle();
  expect(card.textContent).toContain(
    "PR #1 · pending · attempt 1: Excluded: publication was awaiting reconciliation at exclusion; no review was replayed.",
  );
  expect(card.textContent).toContain(
    "PR #2 · completed · attempt 1: Excluded: review completed or publication already owns this attempt.",
  );
  expect(card.textContent).toContain(
    "PR #3 · stale · attempt 1: Excluded: attempt is stale or publication already owns it.",
  );
  expect(card.textContent).toContain(
    "PR #4 · drain · attempt 1: Checking physical termination; not yet requeued. Reviews of this PR, including new commits, are blocked until termination is verified. If evidence is lost, the block may be indefinite.",
  );
  expect(card.textContent).toContain(
    "PR #6 · unknown · attempt 1: Excluded: execution ended, but its result is unknown; no review was replayed.",
  );
  expect(card.textContent).toContain("Check GitHub for an existing review");
  expect(card.textContent).toContain("parang review retry <job-id> --ack-unknown-result 1");
  expect(card.textContent).toContain(
    "PR #5 · queued · attempt 1: Requeued for normal scheduling; dispatch is not confirmed.",
  );
});

test("preview fixture supports native requeue confirmation without production writes", async () => {
  const { app, cards } = await workers();
  const button = workerCard(cards, "WSL").querySelector<HTMLButtonElement>("[data-worker-action=stop-requeue]")!;
  button.click();
  await app.settle();
  const dialog = app.document.querySelector<HTMLDialogElement>("dialog[open]")!;
  expect(dialog.textContent).toContain("PR #128");
  [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Stop and requeue")!.click();
  await app.settle();
  expect(app.preview.state.requeueOperations[0]?.items).toHaveLength(2);
  expect(app.preview.state.writes).toEqual([]);
});

test("definitive stale replay rejection allows a fresh confirmation without changing an uncertain request", async () => {
  const { app, cards } = await workers();
  const card = workerCard(cards, "WSL");
  const button = card.querySelector<HTMLButtonElement>("[data-worker-action=stop-requeue]")!;
  const posts: any[] = [];
  let attempt = 1;
  app.hooks.push((path, init) => {
    if (!path.startsWith("/dashboard/api/environment-requeue")) return;
    if (path.includes("?operationId=") && init.method === "GET")
      return Promise.resolve(Response.json({ operation: null }));
    if (init.method === "GET")
      return Promise.resolve(
        Response.json({ targets: [{ jobId: "job", attempt, pullRequestNumber: 5 }], operations: [] }),
      );
    posts.push(JSON.parse(String(init.body)));
    if (posts.length === 1) return Promise.resolve(Response.json({ error: "unavailable" }, { status: 503 }));
    if (posts.length === 2)
      return Promise.resolve(
        Response.json({ error: "stale confirmation", code: "environment_requeue_rejected" }, { status: 409 }),
      );
    return Promise.resolve(Response.json({}));
  });
  const confirm = async () => {
    button.click();
    await app.settle();
    const dialog = app.document.querySelector<HTMLDialogElement>("dialog[open]")!;
    [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Stop and requeue")!.click();
    await app.settle();
  };
  await confirm();
  expect(posts).toHaveLength(1);
  expect(button.disabled).toBeTrue();
  attempt = 2;
  await app.client.refreshEnvironments(true);
  await app.settle();
  expect(posts[1]).toEqual(posts[0]);
  expect(button.disabled).toBeFalse();
  expect(card.textContent).toContain("stale confirmation");
  await confirm();
  expect(posts).toHaveLength(3);
  expect(posts[2].id).not.toBe(posts[0].id);
  expect(posts[2].targets).toEqual([{ jobId: "job", attempt: 2, pullRequestNumber: 5 }]);
});

test.each([
  [409, "environment_requeue_rejected", false],
  [409, "other_conflict", true],
  [503, "environment_requeue_rejected", true],
] as const)("only authoritative rejection releases pending request (%s, %s)", async (status, code, pending) => {
  const { app, cards } = await workers();
  const button = workerCard(cards, "WSL").querySelector<HTMLButtonElement>("[data-worker-action=stop-requeue]")!;
  app.hooks.push((path, init) => {
    if (!path.startsWith("/dashboard/api/environment-requeue")) return;
    return Promise.resolve(
      init.method === "GET"
        ? Response.json({ targets: [{ jobId: "job", attempt: 1, pullRequestNumber: 5 }], operations: [] })
        : Response.json({ error: "rejected", code }, { status }),
    );
  });
  button.click();
  await app.settle();
  const dialog = app.document.querySelector<HTMLDialogElement>("dialog[open]")!;
  [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Stop and requeue")!.click();
  await app.settle();
  expect(button.disabled).toBe(pending);
});

test.each([
  "getter",
  "getItem",
  "setItem",
  "ignored-set",
  "mismatched-set",
  "corrupt",
  "wrong-environment",
])("requeue storage %s keeps worker cards and server history safe", async (failure) => {
  const values = new Map<string, string>();
  const key = "parang.v2.environment-requeue.wsl";
  if (failure === "corrupt") values.set(key, "{broken");
  if (failure === "wrong-environment")
    values.set(key, JSON.stringify({ id: "old", environmentId: "other", revision: 7, targets: [] }));
  const storage = {
    get getItem() {
      if (failure === "getter") throw new Error("denied");
      return (name: string) => {
        if (failure === "getItem") throw new Error("denied");
        return values.get(name) ?? null;
      };
    },
    setItem(name: string, value: string) {
      if (failure === "setItem") throw new Error("denied");
      if (failure === "ignored-set") return;
      if (failure === "mismatched-set") {
        values.set(name, JSON.stringify({ ...JSON.parse(value), id: "different" }));
        return;
      }
      values.set(name, value);
    },
    removeItem(name: string) {
      values.delete(name);
    },
  };
  const app = await createDashboardApp(storage);
  app.preview.state.requeueOperations.push({
    id: "persisted",
    environmentId: "wsl",
    environmentRevision: 7,
    items: [{ jobId: "old-job", attempt: 1, pullRequestNumber: 8, state: "checking", reason: null }],
  });
  await app.client.refreshEnvironments(true);
  await app.settle();
  const card = workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "WSL");
  const button = card.querySelector<HTMLButtonElement>("[data-worker-action=stop-requeue]")!;
  expect(card.textContent).toContain("PR #8 · old-job");
  if (["setItem", "ignored-set", "mismatched-set"].includes(failure)) {
    expect(button.disabled).toBeFalse();
    button.click();
    await app.settle();
    const dialog = app.document.querySelector<HTMLDialogElement>("dialog[open]")!;
    [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Stop and requeue")!.click();
    await app.settle();
  }
  expect(button.disabled).toBeTrue();
  expect(card.textContent).toMatch(/(?:storage (?:is unavailable|cannot (?:safely )?save)|request is invalid)/i);
  expect(app.requests.filter((request) => request === "POST /dashboard/api/environment-requeue")).toEqual([]);
  expect(app.preview.state.requeueOperations).toHaveLength(1);
  if (failure === "mismatched-set") {
    const recreated = await createDashboardApp(storage, app.preview);
    await recreated.client.refreshEnvironments(true);
    await recreated.settle();
    expect(recreated.requests.filter((request) => request === "POST /dashboard/api/environment-requeue")).toEqual([]);
    const recreatedCard = workerCard([...recreated.document.querySelectorAll<HTMLElement>(".worker-card")], "WSL");
    expect(recreatedCard.textContent).toContain("cannot be verified against server history");
  }
});

test.each(["read", "write"])("storage %s denial after an uncertain POST prevents automatic replay", async (failure) => {
  const values = new Map<string, string>();
  let denied = false,
    posts = 0;
  const storage = {
    getItem: (key: string) => {
      if (denied && failure === "read") throw new Error("denied");
      return values.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      if (denied && failure === "write") throw new Error("denied");
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
  const app = await createDashboardApp(storage);
  app.hooks.push((path, init) => {
    if (!path.startsWith("/dashboard/api/environment-requeue")) return;
    if (path.includes("?operationId=") && init.method === "GET")
      return Promise.resolve(Response.json({ operation: null }));
    if (init.method === "GET")
      return Promise.resolve(
        Response.json({ targets: [{ jobId: "job", attempt: 1, pullRequestNumber: 7 }], operations: [] }),
      );
    posts++;
    denied = true;
    return Promise.reject(new Error("connection lost"));
  });
  const card = workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "WSL");
  const button = card.querySelector<HTMLButtonElement>("[data-worker-action=stop-requeue]")!;
  button.click();
  await app.settle();
  const dialog = app.document.querySelector<HTMLDialogElement>("dialog[open]")!;
  [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Stop and requeue")!.click();
  await app.settle();
  await app.client.refreshEnvironments(true);
  await app.settle();
  expect(posts).toBe(1);
  expect(button.disabled).toBeTrue();
  expect(card.textContent).toContain("Browser storage");
});

test("uncertain POST is not retried when exact lookup fails", async () => {
  const { app, cards } = await workers();
  let posts = 0;
  app.hooks.push((path, init) => {
    if (path === "/dashboard/api/environment-requeue?environmentId=wsl")
      return Promise.resolve(
        Response.json({ targets: [{ jobId: "job", attempt: 1, pullRequestNumber: 7 }], operations: [] }),
      );
    if (path.startsWith("/dashboard/api/environment-requeue?operationId="))
      return Promise.resolve(Response.json({ error: "offline" }, { status: 503 }));
    if (path === "/dashboard/api/environment-requeue" && init.method === "POST") {
      posts++;
      return Promise.reject(new Error("connection lost"));
    }
  });
  const card = workerCard(cards, "WSL");
  card.querySelector<HTMLButtonElement>("[data-worker-action=stop-requeue]")!.click();
  await app.settle();
  const dialog = app.document.querySelector<HTMLDialogElement>("dialog[open]")!;
  [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Stop and requeue")!.click();
  await app.settle();
  expect(posts).toBe(1);
  await app.client.refreshEnvironments(true);
  await app.settle();
  expect(posts).toBe(1);
  expect(card.textContent).toContain("Requeue status unavailable");
});

test("successful requeue refresh preserves unrelated warnings", async () => {
  const { app, cards } = await workers();
  const card = workerCard(cards, "WSL");
  const message = card.querySelector<HTMLElement>(".worker-requeue .inline-message")!;
  message.textContent = "A different warning";
  message.hidden = false;
  await app.client.refreshEnvironments(true);
  await app.settle();
  expect(message.textContent).toBe("A different warning");
  expect(message.hidden).toBeFalse();
});

test("uncertain POST retry cannot start after a concurrent discard wins the lock", async () => {
  const key = "parang.v2.environment-requeue.wsl";
  const values = new Map<string, string>();
  const storage = {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => {
      values.set(name, value);
    },
    removeItem: (name: string) => {
      values.delete(name);
    },
  };
  let queue = Promise.resolve<unknown>(undefined);
  const locks = {
    request(_name: string, _options: { mode: "exclusive" }, callback: () => unknown) {
      const result = queue.then(callback);
      queue = result.catch(() => {});
      return result;
    },
  };
  const app = await createDashboardApp(storage, undefined, locks);
  let posts = 0;
  app.hooks.push((path, init) => {
    if (path === "/dashboard/api/environment-requeue?environmentId=wsl")
      return Promise.resolve(
        Response.json({ targets: [{ jobId: "job", attempt: 1, pullRequestNumber: 7 }], operations: [] }),
      );
    if (path.startsWith("/dashboard/api/environment-requeue?operationId="))
      return Promise.resolve(Response.json({ operation: null }));
    if (path === "/dashboard/api/environment-requeue" && init.method === "POST") {
      posts++;
      return Promise.reject(new Error("connection lost"));
    }
  });
  const card = workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "WSL");
  card.querySelector<HTMLButtonElement>("[data-worker-action=stop-requeue]")!.click();
  await app.settle();
  const dialog = app.document.querySelector<HTMLDialogElement>("dialog[open]")!;
  [...dialog.querySelectorAll("button")].find((button) => button.textContent === "Stop and requeue")!.click();
  await app.settle();
  expect(posts).toBe(1);
  expect(values.has(key)).toBeTrue();
  const release = Promise.withResolvers<void>();
  void locks.request(key, { mode: "exclusive" }, () => release.promise);
  const discard = locks.request(key, { mode: "exclusive" }, () => values.delete(key));
  await app.client.refreshEnvironments(true);
  await app.settle();
  release.resolve();
  await discard;
  await app.settle();
  expect(values.has(key)).toBeFalse();
  expect(posts).toBe(1);
});

test.each([
  "matching",
  "mismatching",
])("aged-out terminal operation with %s identity is reconciled without posting", async (kind) => {
  const values = new Map<string, string>();
  const key = "parang.v2.environment-requeue.wsl";
  const storage = {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => {
      values.set(name, value);
    },
    removeItem: (name: string) => {
      values.delete(name);
    },
  };
  const app = await createDashboardApp(storage);
  const pending = {
    id: "aged",
    environmentId: "wsl",
    revision: 7,
    targets: [{ jobId: "job", attempt: 1, pullRequestNumber: 7 }],
  };
  values.set(key, JSON.stringify(pending));
  let lookups = 0;
  app.hooks.push((path, init) => {
    if (path === "/dashboard/api/environment-requeue?environmentId=wsl")
      return Promise.resolve(Response.json({ targets: [], operations: [] }));
    if (path === "/dashboard/api/environment-requeue?operationId=aged") {
      lookups++;
      return Promise.resolve(
        Response.json({
          operation: {
            id: "aged",
            environmentId: "wsl",
            environmentRevision: 7,
            items: [
              {
                jobId: "job",
                attempt: 1,
                pullRequestNumber: kind === "matching" ? 7 : 8,
                state: "requeued",
                reason: null,
              },
            ],
          },
        }),
      );
    }
  });
  await app.client.refreshEnvironments(true);
  await app.settle();
  const card = workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "WSL");
  expect(lookups).toBeGreaterThan(0);
  expect(values.has(key)).toBe(kind === "mismatching");
  if (kind === "mismatching") expect(card.textContent).toContain("does not match server history");
  expect(app.requests.filter((request) => request === "POST /dashboard/api/environment-requeue")).toEqual([]);
});

test("aged-out lookup failure retains intent and a successful refresh clears only transient status", async () => {
  const values = new Map<string, string>();
  const key = "parang.v2.environment-requeue.wsl";
  const storage = {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => {
      values.set(name, value);
    },
    removeItem: (name: string) => {
      values.delete(name);
    },
  };
  const app = await createDashboardApp(storage);
  const pending = {
    id: "aged",
    environmentId: "wsl",
    revision: 7,
    targets: [{ jobId: "job", attempt: 1, pullRequestNumber: 7 }],
  };
  values.set(key, JSON.stringify(pending));
  let fail = true;
  app.hooks.push((path) => {
    if (path === "/dashboard/api/environment-requeue?environmentId=wsl")
      return Promise.resolve(Response.json({ targets: [], operations: [] }));
    if (path === "/dashboard/api/environment-requeue?operationId=aged")
      return Promise.resolve(
        fail
          ? Response.json({ error: "offline" }, { status: 503 })
          : Response.json({
              operation: {
                id: "aged",
                environmentId: "wsl",
                environmentRevision: 7,
                items: [{ ...pending.targets[0], state: "excluded", reason: "superseded" }],
              },
            }),
      );
  });
  await app.client.refreshEnvironments(true);
  await app.settle();
  const card = workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "WSL");
  expect(values.get(key)).toBe(JSON.stringify(pending));
  expect(card.textContent).toContain("Requeue status unavailable");
  fail = false;
  await app.client.refreshEnvironments(true);
  await app.settle();
  expect(values.has(key)).toBeFalse();
  expect(card.textContent).not.toContain("Requeue status unavailable");
  expect(app.requests.filter((request) => request === "POST /dashboard/api/environment-requeue")).toEqual([]);
});

test.each([
  "replaced",
  "revision",
])("aged-out lookup %s race preserves local intent without posting", async (change) => {
  const values = new Map<string, string>();
  const key = "parang.v2.environment-requeue.wsl";
  const storage = {
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => {
      values.set(name, value);
    },
    removeItem: (name: string) => {
      values.delete(name);
    },
  };
  const app = await createDashboardApp(storage);
  const pending = {
    id: "aged",
    environmentId: "wsl",
    revision: 7,
    targets: [{ jobId: "job", attempt: 1, pullRequestNumber: 7 }],
  };
  values.set(key, JSON.stringify(pending));
  const deferred = Promise.withResolvers<Response>();
  app.hooks.push((path) => {
    if (path === "/dashboard/api/environment-requeue?environmentId=wsl")
      return Promise.resolve(Response.json({ targets: [], operations: [] }));
    if (path === "/dashboard/api/environment-requeue?operationId=aged")
      return deferred.promise.then((response) => response.clone());
  });
  await app.client.refreshEnvironments(true);
  await app.settle();
  if (change === "replaced") values.set(key, JSON.stringify({ ...pending, id: "new" }));
  else {
    Object.assign(app.preview.state.environments.find((worker) => worker.id === "wsl")!, { revision: 8 });
    await app.client.refreshEnvironments(true);
    await app.settle();
  }
  const expected = values.get(key);
  deferred.resolve(
    Response.json({
      operation: {
        id: "aged",
        environmentId: "wsl",
        environmentRevision: 7,
        items: [{ ...pending.targets[0], state: "requeued", reason: null }],
      },
    }),
  );
  await app.settle();
  expect(values.get(key)).toBe(expected);
  expect(app.requests.filter((request) => request === "POST /dashboard/api/environment-requeue")).toEqual([]);
});

test("server history identity mismatch blocks pending replay", async () => {
  const values = new Map<string, string>([
    [
      "parang.v2.environment-requeue.wsl",
      JSON.stringify({
        id: "same",
        environmentId: "wsl",
        revision: 7,
        targets: [{ jobId: "job", attempt: 1, pullRequestNumber: 7 }],
      }),
    ],
  ]);
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
  const app = await createDashboardApp(storage);
  app.preview.state.requeueOperations.push({
    id: "same",
    environmentId: "wsl",
    environmentRevision: 7,
    items: [{ jobId: "job", attempt: 1, pullRequestNumber: 8, state: "checking", reason: null }],
  });
  await app.client.refreshEnvironments(true);
  await app.settle();
  const card = workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "WSL");
  expect(card.textContent).toContain("does not match server history");
  expect(card.querySelector<HTMLButtonElement>("[data-worker-action=stop-requeue]")!.disabled).toBeTrue();
  expect(app.requests.filter((request) => request === "POST /dashboard/api/environment-requeue")).toEqual([]);
  expect(values.has("parang.v2.environment-requeue.wsl")).toBeTrue();
});

test("requeue confirmation rejects a changed worker revision without posting", async () => {
  const { app, cards } = await workers();
  const button = workerCard(cards, "WSL").querySelector<HTMLButtonElement>("[data-worker-action=stop-requeue]")!;
  let posts = 0;
  app.hooks.push((path, init) => {
    if (!path.startsWith("/dashboard/api/environment-requeue")) return;
    if (path.includes("?operationId=") && init.method === "GET")
      return Promise.resolve(Response.json({ operation: null }));
    if (init.method === "GET")
      return Promise.resolve(
        Response.json({ targets: [{ jobId: "job", attempt: 1, pullRequestNumber: 5 }], operations: [] }),
      );
    posts++;
    return Promise.resolve(Response.json({}));
  });
  button.click();
  await app.settle();
  const dialog = app.document.querySelector<HTMLDialogElement>("dialog[open]")!;
  Object.assign(app.preview.state.environments.find((worker) => worker.id === "wsl")!, { revision: 8 });
  await app.client.refreshEnvironments(true);
  await app.settle();
  [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Stop and requeue")!.click();
  await app.settle();
  expect(posts).toBe(0);
});

test("requeue route validates exact identities, projects safe fields and supports replay", async () => {
  const seen: unknown[] = [];
  const handler = createDashboardHandler({
    controls: {
      listEnvironmentRequeueTargets: () => [{ jobId: "job", attempt: 2, pullRequestNumber: 7, secret: "hidden" }],
      listEnvironmentRequeues: () => [
        {
          id: "old-op",
          environmentId: "wsl",
          environmentRevision: 7,
          items: [
            { jobId: "a", attempt: 1, pullRequestNumber: 42, state: "requeued" as const, reason: null },
            {
              jobId: "b",
              attempt: 2,
              pullRequestNumber: 43,
              state: "excluded" as const,
              reason: "stale_or_publication_owned",
            },
            { jobId: "c", attempt: 3, pullRequestNumber: 44, state: "excluded" as const, reason: "result_unknown" },
            { jobId: "d", attempt: 4, pullRequestNumber: 45, state: "excluded" as const, reason: "private_diagnostic" },
          ],
        },
      ],
      beginEnvironmentRequeue: (
        id: string,
        environmentId: string,
        revision: number,
        targets: readonly { jobId: string; attempt: number; pullRequestNumber: number }[],
      ) => {
        seen.push({ id, environmentId, revision, targets });
        return {
          id,
          environmentId,
          environmentRevision: revision,
          items: targets.map((target) => ({ ...target, state: "checking" as const, reason: null, secret: "hidden" })),
        };
      },
    } as unknown as DashboardControl,
  });
  const url = "http://localhost/dashboard/api/environment-requeue";
  const snapshot = await handler(new Request(url + "?environmentId=wsl"));
  expect(await snapshot.json()).toEqual({
    targets: [{ jobId: "job", attempt: 2, pullRequestNumber: 7 }],
    operations: [
      {
        id: "old-op",
        environmentId: "wsl",
        environmentRevision: 7,
        items: [
          { jobId: "a", attempt: 1, pullRequestNumber: 42, state: "requeued", reason: null },
          { jobId: "b", attempt: 2, pullRequestNumber: 43, state: "excluded", reason: "stale_or_publication_owned" },
          { jobId: "c", attempt: 3, pullRequestNumber: 44, state: "excluded", reason: "result_unknown" },
          { jobId: "d", attempt: 4, pullRequestNumber: 45, state: "excluded", reason: "other" },
        ],
      },
    ],
  });
  const body = {
    id: "op",
    environmentId: "wsl",
    revision: 7,
    targets: [{ jobId: "job", attempt: 2, pullRequestNumber: 7 }],
  };
  const post = (value: unknown) =>
    handler(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost" },
        body: JSON.stringify(value),
      }),
    );
  expect((await post({ ...body, targets: [{ ...body.targets[0], claimToken: "secret" }] })).status).toBe(400);
  expect((await post({ ...body, targets: [{ jobId: "job", attempt: 0, pullRequestNumber: 7 }] })).status).toBe(400);
  const first = await post(body);
  expect(first.status).toBe(202);
  expect(await first.json()).toEqual({
    id: "op",
    environmentId: "wsl",
    environmentRevision: 7,
    items: [{ jobId: "job", attempt: 2, pullRequestNumber: 7, state: "checking", reason: null }],
  });
  expect((await post(body)).status).toBe(202);
  expect(seen).toEqual([body, body]);
  expect(
    (
      await handler(
        new Request(url, {
          method: "POST",
          headers: { origin: "http://evil.example", "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      )
    ).status,
  ).toBe(403);
});

function capacity(card: HTMLElement) {
  const head = card.querySelector<HTMLElement>(".worker-head")!;
  const trigger = card.querySelector<HTMLButtonElement>(".capacity-trigger")!;
  const breakdown = card.querySelector<HTMLElement>(".capacity-breakdown")!;
  return { head, trigger, breakdown };
}

test("used capacity is a header button controlling a separate breakdown row below the header", async () => {
  const { app, cards } = await workers();
  const ids = new Set<string>();
  for (const card of cards) {
    const { head, trigger, breakdown } = capacity(card);
    expect(trigger.tagName).toBe("BUTTON");
    expect(trigger.getAttribute("type") || trigger.type).toBe("button");
    expect(trigger.closest(".worker-head")).toBe(head);
    expect(trigger.closest("details")).toBeNull();
    expect(trigger.querySelector("strong")?.textContent).toMatch(/^\d+\/\d+$/);
    expect(trigger.textContent).toContain("Used");
    expect(trigger.querySelector(".chev")).not.toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(breakdown.id).not.toBe("");
    expect(trigger.getAttribute("aria-controls")).toBe(breakdown.id);
    expect(app.document.getElementById(breakdown.id)).toBe(breakdown);
    ids.add(breakdown.id);
    // The row is a sibling of the header, between it and Last contact, never part of the header.
    expect(head.contains(breakdown)).toBeFalse();
    expect(breakdown.parentElement).toBe(card);
    expect(head.nextElementSibling).toBe(breakdown);
    expect(breakdown.nextElementSibling?.classList.contains("worker-stamp")).toBeTrue();
    expect(breakdown.hidden).toBeTrue();
  }
  expect(ids.size).toBe(cards.length);

  const wsl = workerCard(cards, "WSL");
  const { head, trigger, breakdown } = capacity(wsl);
  const headChildren = [...head.children];
  const sameHeader = () =>
    head.children.length === headChildren.length && headChildren.every((node, index) => head.children[index] === node);
  const editor = wsl.querySelector<HTMLDetailsElement>("details.worker-section")!;
  trigger.click();
  await app.settle();
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(breakdown.hidden).toBeFalse();
  expect(breakdown.textContent).toContain("Running: 1");
  expect(breakdown.textContent).toContain("Reserved: 1");
  expect(breakdown.textContent).toContain("Unresolved: 0");
  // Expanding inserts nothing into the header and has no side effects.
  expect(sameHeader()).toBeTrue();
  expect(head.contains(breakdown)).toBeFalse();
  expect(editor.hasAttribute("open")).toBeFalse();
  expect(wsl.querySelector<HTMLInputElement>("[data-worker-action=admission]")!.checked).toBeFalse();
  expect(app.preview.state.environmentMutations).toEqual([]);

  // Each worker toggles independently.
  const local = workerCard(cards, "OCI Local");
  expect(capacity(local).trigger.getAttribute("aria-expanded")).toBe("false");
  expect(capacity(local).breakdown.hidden).toBeTrue();
  capacity(local).trigger.click();
  await app.settle();
  expect(capacity(local).breakdown.hidden).toBeFalse();
  expect(capacity(local).breakdown.textContent).toContain("Running: 4");
  expect(breakdown.hidden).toBeFalse();

  trigger.click();
  await app.settle();
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(breakdown.hidden).toBeTrue();
  expect(capacity(local).trigger.getAttribute("aria-expanded")).toBe("true");
  expect(capacity(local).breakdown.hidden).toBeFalse();
  expect(sameHeader()).toBeTrue();
  expect(app.preview.state.environmentMutations).toEqual([]);
});

test("an expanded capacity row keeps its state, focus and nodes while polling updates multi-digit counts", async () => {
  const { app, cards } = await workers();
  const wsl = workerCard(cards, "WSL");
  const { trigger, breakdown } = capacity(wsl);
  const remote = capacity(workerCard(cards, "Remote GPU"));
  trigger.click();
  await app.settle();
  trigger.focus();
  const spans = [...breakdown.children];
  Object.assign(app.preview.state.environments.find((worker) => worker.id === "wsl")!, {
    running: 12,
    reserved: 10,
    unresolved: 3,
  });
  await app.client.refreshEnvironments(true);
  await app.settle();
  expect(workerCard([...app.document.querySelectorAll<HTMLElement>(".worker-card")], "WSL")).toBe(wsl);
  expect(capacity(wsl).trigger).toBe(trigger);
  expect(capacity(wsl).breakdown).toBe(breakdown);
  expect(breakdown.children.length).toBe(spans.length);
  expect(spans.every((node, index) => breakdown.children[index] === node)).toBeTrue();
  expect(app.document.activeElement).toBe(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(breakdown.hidden).toBeFalse();
  expect(trigger.querySelector("strong")?.textContent).toBe("25/20");
  expect(breakdown.textContent).toContain("Running: 12");
  expect(breakdown.textContent).toContain("Reserved: 10");
  expect(breakdown.textContent).toContain("Unresolved: 3");
  expect(remote.trigger.getAttribute("aria-expanded")).toBe("false");
  expect(remote.breakdown.hidden).toBeTrue();
  expect(app.preview.state.environmentMutations).toEqual([]);
});

test("a removed worker hides its capacity row and disables the capacity button", async () => {
  const { app, cards } = await workers();
  const wsl = workerCard(cards, "WSL");
  const { trigger, breakdown } = capacity(wsl);
  trigger.click();
  await app.settle();
  wsl.querySelector<HTMLInputElement>("input[data-worker-action='admission']")!.focus();
  app.preview.state.environments.splice(
    app.preview.state.environments.findIndex((worker) => worker.id === "wsl"),
    1,
  );
  await app.client.refreshEnvironments(true);
  await app.settle();
  expect(wsl.isConnected).toBeTrue();
  expect(wsl.textContent).toContain("Removed");
  expect(breakdown.hidden).toBeTrue();
  expect(trigger.disabled).toBeTrue();
  trigger.click();
  await app.settle();
  expect(breakdown.hidden).toBeTrue();
});

const WORK_ASSIGNED = "Work is still assigned.";
const WORKTREES_HELD = "Worktrees are still held.";
const SETTINGS_CHANGED = "Settings changed. Reload saved settings.";

async function removableWorkers(patches: Record<string, Record<string, unknown>> = {}) {
  const { app, cards } = await workers();
  for (const worker of app.preview.state.environments)
    Object.assign(worker, { hasHeldWorktrees: false }, patches[worker.id]);
  await app.client.refreshEnvironments(true);
  await app.settle();
  for (const card of cards) card.querySelector("details.worker-section")?.setAttribute("open", "");
  return { app, cards };
}
function removal(app: App, card: HTMLElement) {
  const remove = card.querySelector<HTMLButtonElement>("[data-worker-action='remove']")!;
  const tip = () =>
    (remove.getAttribute("aria-describedby") ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => app.document.getElementById(id))
      .find((node) => node?.getAttribute("role") === "tooltip") ?? null;
  return { remove, tip };
}
type App = Awaited<ReturnType<typeof createDashboardApp>>;
/** linkedom has no input simulation; dispatch the events a browser would send for each interaction. */
function fire(app: App, target: Element, type: string, extra: Record<string, unknown> = {}) {
  const bubbles = !/^(focus|blur|mouseenter|mouseleave|pointerenter|pointerleave)$/.test(type);
  const event = new app.window.Event(type, { bubbles, cancelable: true });
  for (const [key, value] of Object.entries(extra)) Object.defineProperty(event, key, { value });
  target.dispatchEvent(event);
  return event;
}
const hover = (app: App, target: Element) => {
  for (const type of ["pointerover", "pointerenter", "mouseover", "mouseenter"])
    fire(app, target, type, { pointerType: "mouse" });
};
const unhover = (app: App, target: Element) => {
  for (const type of ["pointerout", "pointerleave", "mouseout", "mouseleave"])
    fire(app, target, type, { pointerType: "mouse" });
};
const focusOn = (app: App, target: HTMLElement) => {
  target.focus();
  fire(app, target, "focus");
  fire(app, target, "focusin");
};
const blurFrom = (app: App, target: HTMLElement) => {
  target.blur();
  fire(app, target, "blur");
  fire(app, target, "focusout");
};
const touch = (app: App, target: HTMLElement) => {
  fire(app, target, "pointerdown", { pointerType: "touch" });
  fire(app, target, "touchstart");
  fire(app, target, "pointerup", { pointerType: "touch" });
  fire(app, target, "touchend");
  target.click();
};
const removeMutations = (app: App) =>
  app.preview.state.environmentMutations.filter((mutation) => (mutation as { action: string }).action === "remove");
const openDialog = (app: App) => app.document.querySelector("dialog[open]");

/** Every blocked activation path: mouse, Enter, Space, and a touch tap. None may confirm or submit. */
async function expectBlockedActivation(app: App, remove: HTMLButtonElement) {
  const before = removeMutations(app).length;
  remove.click();
  await app.settle();
  for (const key of ["Enter", " "]) {
    focusOn(app, remove);
    fire(app, remove, "keydown", { key, code: key === "Enter" ? "Enter" : "Space" });
    fire(app, remove, "keyup", { key, code: key === "Enter" ? "Enter" : "Space" });
    remove.click();
    await app.settle();
  }
  touch(app, remove);
  await app.settle();
  expect(openDialog(app)).toBeNull();
  expect(removeMutations(app)).toHaveLength(before);
  expect(remove.isConnected).toBeTrue();
}

test("Local never offers Remove even when it reports held worktrees", async () => {
  const { app, cards } = await removableWorkers({ local: { hasHeldWorktrees: true, running: 0 } });
  const local = workerCard(cards, "OCI Local");
  expect(local.querySelector("[data-worker-action='remove']")).toBeNull();
  expect(local.querySelector("[role=tooltip]")).toBeNull();
  expect(local.textContent).not.toContain(WORKTREES_HELD);
  expect(app.preview.state.environmentMutations).toEqual([]);
});

test("an enabled idle SSH worker without held worktrees removes after exactly one confirmation", async () => {
  const { app, cards } = await removableWorkers();
  const card = workerCard(cards, "Remote GPU");
  const { remove, tip } = removal(app, card);
  expect(app.preview.state.environments.find((worker) => worker.id === "remote-gpu")?.enabled).toBeTrue();
  expect(remove.disabled).toBeFalse();
  expect(remove.getAttribute("aria-disabled")).not.toBe("true");
  expect(tip() === null || tip()!.hidden).toBeTrue();
  focusOn(app, remove);
  hover(app, remove);
  expect(tip() === null || tip()!.hidden).toBeTrue();
  remove.click();
  await app.settle();
  const dialog = openDialog(app)!;
  expect(dialog.textContent).toContain("Remove Remote GPU builders");
  dialog.querySelector<HTMLButtonElement>(".btn-danger")!.click();
  await app.settle();
  expect(removeMutations(app)).toEqual([{ action: "remove", id: "remote-gpu", expectedRevision: 2 }]);
  expect(card.isConnected).toBeFalse();
});

test.each([
  { name: "assigned work", patch: { running: 1 }, present: [WORK_ASSIGNED], absent: [WORKTREES_HELD] },
  { name: "unresolved work", patch: { unresolved: 2 }, present: [WORK_ASSIGNED], absent: [WORKTREES_HELD] },
  { name: "held worktrees", patch: { hasHeldWorktrees: true }, present: [WORKTREES_HELD], absent: [WORK_ASSIGNED] },
  {
    name: "assigned work and held worktrees",
    patch: { reserved: 1, hasHeldWorktrees: true },
    present: [WORK_ASSIGNED, WORKTREES_HELD],
    absent: [],
  },
] as Array<{
  name: string;
  patch: Record<string, unknown>;
  present: string[];
  absent: string[];
}>)("Remove blocked by $name explains every current reason and accepts no activation", async ({
  patch,
  present,
  absent,
}) => {
  const { app, cards } = await removableWorkers({ "remote-gpu": patch });
  const card = workerCard(cards, "Remote GPU");
  const { remove, tip } = removal(app, card);
  // Focusable while blocked: aria-disabled, never native disabled.
  expect(remove.hidden).toBeFalse();
  expect(remove.getAttribute("aria-disabled")).toBe("true");
  expect(remove.disabled).toBeFalse();
  const tooltip = tip()!;
  expect(tooltip).not.toBeNull();
  // No permanent copy: the explanation appears only on demand.
  expect(tooltip.hidden).toBeTrue();
  for (const reason of present) expect(tooltip.textContent).toContain(reason);
  for (const reason of absent) expect(tooltip.textContent).not.toContain(reason);
  if (present.includes(WORKTREES_HELD)) {
    expect(tooltip.textContent).toContain("parang worktree list");
    if (!present.includes(WORK_ASSIGNED)) expect(tooltip.textContent).not.toMatch(/disabl/i);
  }
  expect(tooltip.textContent).not.toContain(SETTINGS_CHANGED);

  hover(app, remove);
  expect(tooltip.hidden).toBeFalse();
  fire(app, app.document.body, "keydown", { key: "Escape", code: "Escape" });
  expect(tooltip.hidden).toBeTrue();
  unhover(app, remove);
  hover(app, remove);
  expect(tooltip.hidden).toBeFalse();
  unhover(app, remove);
  expect(tooltip.hidden).toBeTrue();
  focusOn(app, remove);
  expect(tooltip.hidden).toBeFalse();
  fire(app, remove, "keydown", { key: "Escape", code: "Escape" });
  expect(tooltip.hidden).toBeTrue();
  focusOn(app, remove);
  expect(tooltip.hidden).toBeFalse();
  blurFrom(app, remove);
  expect(tooltip.hidden).toBeTrue();
  expect(remove.disabled).toBeFalse();

  await expectBlockedActivation(app, remove);
  // A touch only explains.
  blurFrom(app, remove);
  expect(tooltip.hidden).toBeTrue();
  touch(app, remove);
  await app.settle();
  expect(tooltip.hidden).toBeFalse();
  expect(openDialog(app)).toBeNull();
  expect(app.requests.filter((request) => request === "POST /dashboard/api/environments")).toEqual([]);
});

test("polling moves Remove from occupied to still-held to eligible without losing focus and dismisses the hint", async () => {
  const { app, cards } = await removableWorkers({ wsl: { hasHeldWorktrees: true } });
  const card = workerCard(cards, "WSL");
  const { remove, tip } = removal(app, card);
  const worker = app.preview.state.environments.find((row) => row.id === "wsl")!;
  focusOn(app, remove);
  expect(remove.getAttribute("aria-disabled")).toBe("true");
  expect(tip()!.hidden).toBeFalse();
  expect(tip()!.textContent).toContain(WORK_ASSIGNED);
  expect(tip()!.textContent).toContain(WORKTREES_HELD);

  Object.assign(worker, { running: 0, reserved: 0, unresolved: 0 });
  await app.client.refreshEnvironments(true);
  await app.settle();
  expect(app.document.activeElement).toBe(remove);
  expect(card.querySelector(".capacity-trigger strong")?.textContent).toBe("0/20");
  expect(remove.getAttribute("aria-disabled")).toBe("true");
  expect(remove.disabled).toBeFalse();
  expect(tip()!.hidden).toBeFalse();
  expect(tip()!.textContent).toContain(WORKTREES_HELD);
  expect(tip()!.textContent).not.toContain(WORK_ASSIGNED);
  await expectBlockedActivation(app, remove);

  focusOn(app, remove);
  Object.assign(worker, { hasHeldWorktrees: false });
  await app.client.refreshEnvironments(true);
  await app.settle();
  expect(app.document.activeElement).toBe(remove);
  expect(remove.getAttribute("aria-disabled")).not.toBe("true");
  expect(remove.disabled).toBeFalse();
  expect(tip() === null || tip()!.hidden).toBeTrue();
  hover(app, remove);
  expect(tip() === null || tip()!.hidden).toBeTrue();

  remove.click();
  await app.settle();
  openDialog(app)!.querySelector<HTMLButtonElement>(".btn-danger")!.click();
  await app.settle();
  expect(removeMutations(app)).toEqual([{ action: "remove", id: "wsl", expectedRevision: 7 }]);
});

test("a stale revision blocks Remove with a reload explanation while keeping focus", async () => {
  const { app, cards } = await removableWorkers();
  const card = workerCard(cards, "Remote GPU");
  const { remove, tip } = removal(app, card);
  focusOn(app, remove);
  Object.assign(app.preview.state.environments.find((row) => row.id === "remote-gpu")!, { revision: 3 });
  await app.client.refreshEnvironments(true);
  await app.settle();
  expect(app.document.activeElement).toBe(remove);
  expect(remove.getAttribute("aria-disabled")).toBe("true");
  expect(remove.disabled).toBeFalse();
  expect(tip()!.textContent).toContain(SETTINGS_CHANGED);
  expect(tip()!.textContent).not.toContain(WORK_ASSIGNED);
  expect(tip()!.textContent).not.toContain(WORKTREES_HELD);
  await expectBlockedActivation(app, remove);
  expect(app.preview.state.environmentMutations).toEqual([]);
});

test("a pending worker request blocks Remove until it settles", async () => {
  const { app, cards } = await removableWorkers();
  const card = workerCard(cards, "Remote GPU");
  const { remove, tip } = removal(app, card);
  const response = Promise.withResolvers<Response>();
  let intercept = true;
  app.hooks.push((path, init) => {
    if (intercept && path === "/dashboard/api/environments" && init.method === "POST") return response.promise;
  });
  card.querySelector<HTMLButtonElement>("[data-worker-action='test']")!.click();
  await app.settle();
  expect(remove.getAttribute("aria-disabled")).toBe("true");
  expect(tip()!.textContent).toMatch(/in progress/i);
  await expectBlockedActivation(app, remove);

  intercept = false;
  response.resolve(Response.json({ status: "requested", probeGeneration: 1, probeRevision: 2 }));
  await app.settle();
  await app.client.refreshEnvironments(true);
  await app.settle();
  expect(remove.getAttribute("aria-disabled")).not.toBe("true");
  expect(remove.disabled).toBeFalse();
  expect(tip() === null || tip()!.hidden).toBeTrue();
  expect(removeMutations(app)).toEqual([]);
});

test("unavailable or malformed worker data blocks Remove until a valid read recovers it", async () => {
  const { app, cards } = await removableWorkers();
  const card = workerCard(cards, "Remote GPU");
  const { remove, tip } = removal(app, card);
  let fail = true;
  app.hooks.push((path, init) => {
    if (fail && path === "/dashboard/api/environments" && init.method === "GET")
      return Promise.resolve(Response.json({ error: "Unable to read compute environments" }, { status: 503 }));
  });
  await app.client.refreshEnvironments(true);
  await app.settle();
  expect(remove.getAttribute("aria-disabled")).toBe("true");
  expect(tip()!.textContent).toMatch(/unavailable/i);
  await expectBlockedActivation(app, remove);

  fail = false;
  await app.client.refreshEnvironments(true);
  await app.settle();
  expect(remove.getAttribute("aria-disabled")).not.toBe("true");
  expect(tip() === null || tip()!.hidden).toBeTrue();

  Reflect.deleteProperty(app.preview.state.environments.find((row) => row.id === "remote-gpu")!, "hasHeldWorktrees");
  await app.client.refreshEnvironments(true);
  await app.settle();
  expect(remove.getAttribute("aria-disabled")).toBe("true");
  expect(tip()!.textContent).toMatch(/unavailable/i);
  await expectBlockedActivation(app, remove);

  Object.assign(app.preview.state.environments.find((row) => row.id === "remote-gpu")!, { hasHeldWorktrees: false });
  await app.client.refreshEnvironments(true);
  await app.settle();
  expect(remove.getAttribute("aria-disabled")).not.toBe("true");
  expect(removeMutations(app)).toEqual([]);
});

test("a blocker that appears while the removal confirmation is open prevents the request", async () => {
  const { app, cards } = await removableWorkers();
  const card = workerCard(cards, "Remote GPU");
  const { remove } = removal(app, card);
  remove.click();
  await app.settle();
  const dialog = openDialog(app)!;
  Object.assign(app.preview.state.environments.find((row) => row.id === "remote-gpu")!, { hasHeldWorktrees: true });
  await app.client.refreshEnvironments(true);
  await app.settle();
  dialog.querySelector<HTMLButtonElement>(".btn-danger")!.click();
  await app.settle();
  expect(removeMutations(app)).toEqual([]);
  expect(card.isConnected).toBeTrue();
  expect(card.querySelector(".worker-feedback")?.textContent).toContain("changed");
  expect(remove.getAttribute("aria-disabled")).toBe("true");
});

test.each([
  {
    code: "environment_busy",
    error:
      "Worker has active, unresolved, or held worktree custody. Drain and reconcile it before removal or connection changes.",
  },
  { code: "environment_conflict", error: "Worker settings changed. Reload saved settings before editing." },
])("a late $code rejection after confirmation keeps the worker and reports it", async ({ code, error }) => {
  const { app, cards } = await removableWorkers();
  const card = workerCard(cards, "Remote GPU");
  const { remove, tip } = removal(app, card);
  let posts = 0;
  app.hooks.push((path, init) => {
    if (path !== "/dashboard/api/environments" || init.method !== "POST") return;
    posts++;
    return Promise.resolve(Response.json({ code, error }, { status: 409 }));
  });
  remove.click();
  await app.settle();
  openDialog(app)!.querySelector<HTMLButtonElement>(".btn-danger")!.click();
  await app.settle();
  expect(posts).toBe(1);
  expect(card.isConnected).toBeTrue();
  expect(app.document.querySelector("#environment-message")?.textContent).not.toContain("Worker removed.");
  if (code === "environment_busy") expect(card.querySelector(".worker-feedback")?.textContent).toContain(error);
  else {
    expect(remove.getAttribute("aria-disabled")).toBe("true");
    expect(tip()!.textContent).toContain(SETTINGS_CHANGED);
    await expectBlockedActivation(app, remove);
    expect(posts).toBe(1);
  }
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
  expect(button("remove").getAttribute("aria-disabled")).toBe("true");
  for (const key of ["admission", "save", "test", "retry", "approve"]) {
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

test("probe feedback follows only the initiated generation and supports retry after failure", async () => {
  const { app, cards } = await workers();
  const card = workerCard(cards, "Remote GPU");
  const worker = app.preview.state.environments.find((row) => row.id === "remote-gpu")!;
  const testButton = card.querySelector<HTMLButtonElement>("[data-worker-action='test']")!;
  const retry = card.querySelector<HTMLButtonElement>("[data-worker-action='retry']")!;
  const feedback = card.querySelector<HTMLElement>(".worker-feedback")!;
  testButton.click();
  await app.settle();
  expect(feedback.textContent).toContain("checking");
  expect(retry.disabled).toBeTrue();
  const probe = worker.probe!;
  Object.assign(worker, { status: "ready", probe: { ...probe, generation: probe.generation - 1, state: "succeeded" } });
  await app.client.refreshEnvironments(true);
  expect(feedback.textContent).toContain("checking");
  Object.assign(worker, { probe: { ...probe, state: "failed" } });
  await app.client.refreshEnvironments(true);
  expect(feedback.textContent).toContain("failed");
  expect(retry.disabled).toBeFalse();
  retry.click();
  await app.settle();
  Object.assign(worker, { probe: { ...worker.probe!, state: "succeeded" } });
  await app.client.refreshEnvironments(true);
  expect(feedback.textContent).toContain("succeeded");
});

test.each([
  { status: "ready", outcome: "succeeded" },
  { status: "blocked", outcome: "failed" },
] as const)("unchanged $status does not determine a probe outcome", async ({ status, outcome }) => {
  const { app, cards } = await workers();
  const card = workerCard(cards, "Remote GPU");
  const worker = app.preview.state.environments.find((row) => row.id === "remote-gpu")!;
  Object.assign(worker, { status });
  await app.client.refreshEnvironments(true);
  card.querySelector<HTMLButtonElement>("[data-worker-action='test']")!.click();
  await app.settle();
  const feedback = card.querySelector<HTMLElement>(".worker-feedback")!;
  await app.client.refreshEnvironments(true);
  expect(feedback.textContent).toContain("checking");
  expect(feedback.textContent).not.toContain(outcome);
  Object.assign(worker, { probe: { ...worker.probe!, state: outcome } });
  await app.client.refreshEnvironments(true);
  expect(feedback.textContent).toContain(outcome);
});

test("disabled draining worker can recover a long pending probe with reload", async () => {
  const { app, cards } = await workers();
  const card = workerCard(cards, "WSL");
  const worker = app.preview.state.environments.find((row) => row.id === "wsl")!;
  const feedback = card.querySelector<HTMLElement>(".worker-feedback")!;
  const retry = card.querySelector<HTMLButtonElement>("[data-worker-action='retry']")!;
  expect(card.textContent).toContain("Disabled · draining");
  retry.click();
  await app.settle();
  Object.assign(worker, { probe: { ...worker.probe!, requestedAt: "2020-01-01T00:00:00Z" } });
  await app.client.refreshEnvironments(true);
  expect(feedback.textContent).toContain("checking");
  let unavailable = true;
  app.hooks.push((path, init) =>
    path === "/dashboard/api/environments" && init.method === "GET" && unavailable
      ? Promise.resolve(Response.json({ error: "coordinator unavailable" }, { status: 503 }))
      : undefined,
  );
  await app.client.refreshEnvironments(true);
  expect(feedback.textContent).toContain("checking");
  expect(feedback.textContent).toContain("Reload saved settings");
  expect(card.querySelector<HTMLButtonElement>("[data-worker-action='test']")!.disabled).toBeTrue();
  unavailable = false;
  card.querySelector<HTMLButtonElement>("[data-worker-action='reload']")!.click();
  await app.settle();
  expect(feedback.textContent).toContain("reloaded");
  expect(retry.disabled).toBeFalse();
  retry.click();
  await app.settle();
  expect(feedback.textContent).toContain("checking");
});

test.each(["test", "retry"] as const)("a focused %s button submits one request of its own kind", async (kind) => {
  const { app, cards } = await workers();
  const card = workerCard(cards, "Remote GPU");
  const worker = app.preview.state.environments.find((row) => row.id === "remote-gpu")!;
  const posts: unknown[] = [];
  app.hooks.push((path, init) => {
    if (path === "/dashboard/api/environments" && init.method === "POST") posts.push(JSON.parse(String(init.body)));
    return undefined;
  });
  const button = card.querySelector<HTMLButtonElement>(`[data-worker-action='${kind}']`)!;
  button.focus();
  button.click();
  await app.settle();
  expect(button.disabled).toBeFalse();
  expect(button.getAttribute("aria-disabled")).toBe("true");
  button.click();
  await app.settle();
  expect(posts).toEqual([{ action: kind, id: "remote-gpu", expectedRevision: worker.revision }]);
  Object.assign(worker, { probe: { ...worker.probe!, state: "failed" } });
  await app.client.refreshEnvironments(true);
  const feedback = card.querySelector<HTMLElement>(".worker-feedback")!;
  expect(feedback.textContent).toBe(`Connection ${kind} failed.`);
  expect(feedback.classList.contains("error")).toBeTrue();
  button.click();
  await app.settle();
  expect(posts).toHaveLength(2);
  expect(feedback.classList.contains("error")).toBeFalse();
});

test("a disabled idle worker reports its own probe result", async () => {
  const { app, cards } = await workers();
  const card = workerCard(cards, "Remote GPU");
  const worker = app.preview.state.environments.find((row) => row.id === "remote-gpu")!;
  Object.assign(worker, { enabled: false, running: 0, reserved: 0, unresolved: 0 });
  await app.client.refreshEnvironments(true);
  expect(card.querySelector(".worker-state")!.textContent).toBe("Disabled");
  card.querySelector<HTMLButtonElement>("[data-worker-action='test']")!.click();
  await app.settle();
  Object.assign(worker, { probe: { ...worker.probe!, state: "succeeded" } });
  await app.client.refreshEnvironments(true);
  expect(card.querySelector(".worker-feedback")!.textContent).toBe("Connection test succeeded.");
  expect(card.querySelector(".worker-state")!.textContent).toBe("Disabled");
});

test("removed worker clears pending probe feedback", async () => {
  const { app, cards } = await workers();
  const card = workerCard(cards, "Remote GPU");
  const button = card.querySelector<HTMLButtonElement>("[data-worker-action='test']")!;
  button.focus();
  button.click();
  await app.settle();
  const index = app.preview.state.environments.findIndex((row) => row.id === "remote-gpu");
  app.preview.state.environments.splice(index, 1);
  await app.client.refreshEnvironments(true);
  expect(card.querySelector<HTMLElement>(".worker-feedback")!.textContent).toContain("removed");
  expect(card.querySelector<HTMLElement>(".worker-feedback")!.textContent).not.toContain("checking");
});

test.each(["superseded", "edited", "reload"])("pending probe permits recovery after %s", async (change) => {
  const { app, cards } = await workers();
  const card = workerCard(cards, "WSL");
  const worker = app.preview.state.environments.find((row) => row.id === "wsl")!;
  const testButton = card.querySelector<HTMLButtonElement>("[data-worker-action='test']")!;
  const retry = card.querySelector<HTMLButtonElement>("[data-worker-action='retry']")!;
  const feedback = card.querySelector<HTMLElement>(".worker-feedback")!;
  testButton.click();
  await app.settle();
  expect(feedback.textContent).toContain("checking");
  if (change === "reload") {
    card.querySelector<HTMLButtonElement>("[data-worker-action='reload']")!.click();
    await app.settle();
    expect(feedback.textContent).toContain("reloaded");
  } else {
    if (change === "edited") Object.assign(worker, { revision: worker.revision + 1 });
    else Object.assign(worker, { probe: { ...worker.probe!, generation: worker.probe!.generation + 1 } });
    await app.client.refreshEnvironments(true);
    expect(feedback.textContent).toContain("superseded");
  }
  expect(feedback.textContent).not.toContain("checking");
  if (change !== "edited") expect(retry.disabled).toBeFalse();
});

test("worker contact follows the peer timestamp, not refreshed status", async () => {
  const { app, cards } = await workers();
  const remote = workerCard(cards, "Remote GPU");
  const row = app.preview.state.environments.find((worker) => worker.id === "remote-gpu")!;
  const contact = async (lastContact: string | null, status: string) => {
    Object.assign(row, { lastContact, status });
    await app.client.refreshEnvironments(true);
    await app.settle();
  };
  await contact(null, "reconciling");
  expect(remote.textContent).not.toContain("Last contact:");
  await contact("2026-12-12T01:23:45.000Z", "ready");
  expect(remote.textContent).toContain("Last contact:");
  const stamp = remote.querySelector('time[title="2026-12-12T01:23:45.000Z"]');
  expect(stamp).not.toBeNull();
  await contact("2026-12-12T01:23:45.000Z", "offline");
  expect(remote.querySelector('time[title="2026-12-12T01:23:45.000Z"]')).toBe(stamp);
  await contact(null, "offline");
  expect(remote.textContent).not.toContain("Last contact:");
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
  expect(testConnection.getAttribute("aria-disabled")).toBe("true");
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
