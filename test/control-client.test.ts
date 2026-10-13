import { expect, test } from "bun:test";
import { ControlError } from "../src/control/protocol.js";
import { createControlClient } from "../src/cli/control-client.js";

const endpoint = "http://127.0.0.1:8787";
const token = "test-bearer-token";

function successResponse(data: unknown = { ready: true }): Response {
  return new Response(JSON.stringify({ ok: true, data }), { status: 200 });
}

async function rejectedError(promise: Promise<unknown>): Promise<ControlError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ControlError) return error;
    throw error;
  }
  throw new Error("Expected operation to reject");
}

test("control client validates credentials lazily and rejects insecure remote endpoints", async () => {
  const previousToken = process.env.PARANG_CONTROL_TOKEN;
  delete process.env.PARANG_CONTROL_TOKEN;
  try {
    const missingToken = createControlClient({ endpoint });
    expect(await rejectedError(missingToken.execute("status", {}))).toMatchObject({ code: "UNAUTHORIZED" });

    let fetchCount = 0;
    for (const invalidEndpoint of [
      "http://control.example.com",
      "https://control.example.com/..",
      "https://user:password@control.example.com",
      "https://control.example.com/?mode=debug",
      "https://control.example.com/#fragment",
    ]) {
      const invalidClient = createControlClient({
        endpoint: invalidEndpoint,
        token,
        fetch: async () => {
          fetchCount += 1;
          return successResponse();
        },
      });
      expect(await rejectedError(invalidClient.execute("status", {}))).toMatchObject({ code: "USAGE" });
    }
    expect(fetchCount).toBe(0);
  } finally {
    if (previousToken === undefined) delete process.env.PARANG_CONTROL_TOKEN;
    else process.env.PARANG_CONTROL_TOKEN = previousToken;
  }
});

test("control client sends the protocol request once with dedicated bearer auth", async () => {
  let callCount = 0;
  let requestUrl = "";
  let requestInit: RequestInit | undefined;
  const client = createControlClient({
    endpoint,
    token,
    fetch: async (input, init) => {
      callCount += 1;
      requestUrl = String(input);
      requestInit = init;
      return successResponse({ state: "ok" });
    },
  });

  await expect(client.execute("review.request", { url: "https://github.com/acme/widget/pull/4" })).resolves.toEqual({
    state: "ok",
  });
  expect(callCount).toBe(1);
  expect(requestUrl).toBe("http://127.0.0.1:8787/control/v1");
  expect(requestInit?.method).toBe("POST");
  expect(new Headers(requestInit?.headers).get("authorization")).toBe(`Bearer ${token}`);
  expect(new Headers(requestInit?.headers).get("content-type")).toBe("application/json");
  expect(JSON.parse(String(requestInit?.body))).toEqual({
    operation: "review.request",
    input: { url: "https://github.com/acme/widget/pull/4" },
  });
  expect(requestInit?.redirect).toBe("error");
  expect(requestInit?.signal).toBeInstanceOf(AbortSignal);
});

test("control client maps redirects and timeout failures without exposing fetch errors or retrying", async () => {
  let callCount = 0;
  const redirected = createControlClient({
    endpoint,
    token,
    fetch: async (_input, init) => {
      callCount += 1;
      expect(init?.redirect).toBe("error");
      throw new TypeError(`redirected with ${token}`);
    },
  });
  const redirectError = await rejectedError(redirected.execute("status", {}));
  expect(redirectError.code).toBe("UNAVAILABLE");
  expect(redirectError.message).not.toContain(token);
  expect(callCount).toBe(1);

  const timedOut = createControlClient({
    endpoint,
    token,
    fetch: async (_input, init) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      throw new DOMException(`timed out with ${token}`, "TimeoutError");
    },
  });
  const timeoutError = await rejectedError(timedOut.execute("status", {}));
  expect(timeoutError.code).toBe("UNAVAILABLE");
  expect(timeoutError.message).not.toContain(token);
});

test("control client rejects malformed envelopes, unknown error codes, and HTTP mismatches", async () => {
  for (const response of [
    new Response("not-json", { status: 200 }),
    new Response(JSON.stringify({ ok: false, error: { code: "OTHER", message: "bad" } }), { status: 500 }),
    new Response(JSON.stringify({ ok: false, error: { code: "UNAUTHORIZED", message: "denied" } }), { status: 200 }),
  ]) {
    const client = createControlClient({ endpoint, token, fetch: async () => response });
    expect(await rejectedError(client.execute("status", {}))).toMatchObject({ code: "FAILED" });
  }
});

test("control client accepts the service's extended error statuses and redacts token values", async () => {
  const oversizedMutation = createControlClient({
    endpoint,
    token,
    fetch: async (_input, init) => {
      expect(String(init?.body).length).toBeGreaterThan(1024 * 1024);
      return new Response(
        JSON.stringify({ ok: false, error: { code: "USAGE", message: `request too large: ${token}` } }),
        { status: 413 },
      );
    },
  });
  const mutationError = await rejectedError(
    oversizedMutation.execute("repo.update", {
      id: "widget",
      patch: { requiredCiChecks: ["x".repeat(1024 * 1024)] },
    }),
  );
  expect(mutationError.code).toBe("USAGE");
  expect(mutationError.message).not.toContain(token);

  const forbiddenOrigin = createControlClient({
    endpoint,
    token,
    fetch: async () =>
      new Response(JSON.stringify({ ok: false, error: { code: "UNAUTHORIZED", message: `forbidden ${token}` } }), {
        status: 403,
      }),
  });
  const originError = await rejectedError(forbiddenOrigin.execute("status", {}));
  expect(originError.code).toBe("UNAUTHORIZED");
  expect(originError.message).not.toContain(token);
});

test("control client bounds response consumption", async () => {
  const oversized = new Response("x".repeat(1024 * 1024 + 1), { status: 200 });
  const client = createControlClient({ endpoint, token, fetch: async () => oversized });
  const error = await rejectedError(client.execute("status", {}));
  expect(error.code).toBe("FAILED");
  expect(error.message).not.toContain("x".repeat(100));
});
