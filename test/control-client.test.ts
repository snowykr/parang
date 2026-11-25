import { expect, test } from "bun:test";
import type { RequestListener } from "node:http";
import { createServer } from "node:https";
import { createControlClient } from "../src/cli/control-client.js";
import { ControlError } from "../src/control/protocol.js";
import { testCertificatePath, testTls } from "./fixtures/tls.js";

const endpoint = "https://control.example.com";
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
      "http://localhost:8787",
      "http://127.0.0.1:8787",
      "http://[::1]:8787",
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
  expect(requestUrl).toBe("https://control.example.com/control/v1");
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

test("control client reports a transport failure with its cause and never the token", async () => {
  const refused = createControlClient({
    endpoint,
    token,
    fetch: async () => {
      throw Object.assign(new TypeError(`fetch failed for Bearer ${token}`), { cause: { code: "ECONNREFUSED" } });
    },
  });
  const error = await rejectedError(refused.execute("status", {}));
  expect(error.code).toBe("UNAVAILABLE");
  expect(error.message).toBe(
    "Control service request failed or timed out: fetch failed for Bearer [REDACTED] (ECONNREFUSED)",
  );

  // The real transport: nothing listens on the port.
  const closed = await localServer(() => {});
  await closed.close();
  const real = await rejectedError(
    createControlClient({ endpoint: closed.endpoint, token, ca: testTls.cert }).execute("status", {}),
  );
  expect(real.code).toBe("UNAVAILABLE");
  expect(real.message).toStartWith("Control service request failed or timed out: ");
  expect(real.message).toContain("ECONNREFUSED");
  expect(real.message).not.toContain(token);

  // A certificate the client does not trust.
  const untrusted = await localServer((_request, response) => response.end());
  try {
    const tls = await rejectedError(createControlClient({ endpoint: untrusted.endpoint, token }).execute("status", {}));
    expect(tls.code).toBe("UNAVAILABLE");
    expect(tls.message).toMatch(/^Control service request failed or timed out: .*(certificate|CERT)/i);
    expect(tls.message).not.toContain(token);
  } finally {
    await untrusted.close();
  }
});

test("control client maps redirects and timeout failures, with the token redacted, without retrying", async () => {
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
  expect(redirectError.message).toBe("Control service request failed or timed out: redirected with [REDACTED]");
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
  for (const error of [
    { code: "FAILED", message: "bad", diagnosticId: 7 },
    { code: "FAILED", message: "bad", diagnosticId: "x", extra: true },
    { code: "FAILED", message: "bad", diagnostic: "x" },
  ]) {
    const client = createControlClient({
      endpoint,
      token,
      fetch: async () => new Response(JSON.stringify({ ok: false, error }), { status: 500 }),
    });
    const rejected = await rejectedError(client.execute("status", {}));
    expect(rejected.code).toBe("FAILED");
    expect(rejected.message).toContain("invalid response");
  }
});

test("control client preserves the daemon diagnostic id on a server failure", async () => {
  const diagnosticId = "3f9a2c1e-0d4b-4a6f-9a1e-2b3c4d5e6f70";
  const client = createControlClient({
    endpoint,
    token,
    fetch: async () =>
      new Response(JSON.stringify({ ok: false, error: { code: "FAILED", message: `failed ${token}`, diagnosticId } }), {
        status: 500,
      }),
  });

  const error = await rejectedError(client.execute("review.request", { url: "https://github.com/acme/widget/pull/4" }));
  expect(error.code).toBe("FAILED");
  expect(error.diagnosticId).toBe(diagnosticId);
  expect(error.message).not.toContain(token);
  expect(error.message).toContain("[REDACTED]");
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

test("bounded web response iteration cancels oversized bodies and releases locks", async () => {
  for (const declaredLength of [false, true]) {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024 + 1));
      },
      cancel() {
        cancelled = true;
      },
    });
    const response = new Response(body, {
      headers: declaredLength ? { "Content-Length": String(1024 * 1024 + 1) } : {},
    });
    const client = createControlClient({ endpoint, token, fetch: async () => response });
    const error = await rejectedError(client.execute("status", {}));
    expect(error.code).toBe("FAILED");
    expect(cancelled).toBe(true);
    expect(body.locked).toBe(false);
  }
});

async function localServer(listener: RequestListener) {
  const server = createServer(testTls, listener);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "::", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected TCP server address");
  return {
    port: address.port,
    endpoint: `https://127.0.0.1:${address.port}`,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}

test("authenticated TLS control mutations ignore inherited uppercase and lowercase proxies", async () => {
  const requests: {
    authorization: string | undefined;
    url: string | undefined;
    method: string | undefined;
    body: string;
  }[] = [];
  let proxyRequests = 0;
  const control = await localServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      requests.push({ authorization: request.headers.authorization, url: request.url, method: request.method, body });
      response.end(JSON.stringify({ ok: true, data: { accepted: true } }));
    });
  });
  const proxy = await localServer((_request, response) => {
    proxyRequests += 1;
    response.end(JSON.stringify({ ok: true, data: { captured: true } }));
  });
  const names = [
    "HTTP_PROXY",
    "http_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
    "NO_PROXY",
    "no_proxy",
  ];
  const source = `
    const { createControlClient } = await import(${JSON.stringify(new URL("../src/cli/control-client.ts", import.meta.url).href)});
    const results = [];
    try {
      for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
        const client = createControlClient({ endpoint: "https://" + host + ":" + process.env.CONTROL_TEST_PORT });
        results.push(await client.execute("review.request", { url: "https://github.com/acme/widget/pull/4" }));
      }
      console.log(JSON.stringify({ results }));
    } catch {
      console.log(JSON.stringify({ failed: true }));
      process.exitCode = 1;
    }
  `;
  try {
    for (const variant of ["uppercase", "lowercase"]) {
      const env: Record<string, string | undefined> = {
        ...process.env,
        PARANG_CONTROL_TOKEN: token,
        PARANG_CONTROL_CA_FILE: testCertificatePath,
        CONTROL_TEST_PORT: String(control.port),
      };
      for (const name of names) env[name] = "";
      for (const name of variant === "uppercase"
        ? ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]
        : ["http_proxy", "https_proxy", "all_proxy"]) {
        env[name] = proxy.endpoint;
      }
      const before = requests.length;
      const child = Bun.spawn([process.execPath, "--eval", source], { env, stdout: "pipe", stderr: "pipe" });
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(exitCode).toBe(0);
      expect(stderr).not.toContain(token);
      expect(JSON.parse(stdout)).toEqual({ results: [{ accepted: true }, { accepted: true }, { accepted: true }] });
      expect(requests.length).toBe(before + 3);
      for (const request of requests.slice(before)) {
        expect(request).toEqual({
          authorization: `Bearer ${token}`,
          method: "POST",
          url: "/control/v1",
          body: JSON.stringify({
            operation: "review.request",
            input: { url: "https://github.com/acme/widget/pull/4" },
          }),
        });
        expect(proxyRequests).toBe(0);
      }
    }
  } finally {
    await Promise.all([control.close(), proxy.close()]);
  }
}, 60_000);

test("direct loopback transport rejects redirects without following or retrying", async () => {
  let destinationRequests = 0;
  let controlRequests = 0;
  const destination = await localServer((_request, response) => {
    destinationRequests += 1;
    response.end(JSON.stringify({ ok: true, data: {} }));
  });
  const control = await localServer((request, response) => {
    controlRequests += 1;
    expect(request.headers.authorization).toBe(`Bearer ${token}`);
    response.writeHead(307, { Location: `${destination.endpoint}/control/v1` });
    response.end();
  });
  try {
    const error = await rejectedError(
      createControlClient({ endpoint: control.endpoint, token, ca: testTls.cert }).execute("repo.update", {
        id: "widget",
        patch: { enabled: false },
      }),
    );
    expect(error.code).toBe("UNAVAILABLE");
    expect(error.message).not.toContain(token);
    expect(controlRequests).toBe(1);
    expect(destinationRequests).toBe(0);
  } finally {
    await Promise.all([control.close(), destination.close()]);
  }
});

test("direct loopback transport retains bounded reading and strict response validation", async () => {
  const cases: { status?: number; headers?: Record<string, string>; body: string | Uint8Array; message: string }[] = [
    { headers: { "Content-Length": String(1024 * 1024 + 1) }, body: "x", message: "exceeds the size limit" },
    { body: "x".repeat(1024 * 1024 + 1), message: "exceeds the size limit" },
    { body: "not-json", message: "invalid response" },
    { body: new Uint8Array([0xff]), message: "invalid response" },
    { body: JSON.stringify({ ok: true, data: {}, extra: true }), message: "invalid response" },
    { body: JSON.stringify({ ok: false, error: { code: "OTHER", message: token } }), message: "invalid response" },
    {
      body: JSON.stringify({ ok: false, error: { code: "UNAUTHORIZED", message: token } }),
      message: "inconsistent response",
    },
    { status: 500, body: JSON.stringify({ ok: true, data: {} }), message: "inconsistent response" },
  ];
  for (const fixture of cases) {
    let requests = 0;
    const control = await localServer((_request, response) => {
      requests += 1;
      response.writeHead(fixture.status ?? 200, fixture.headers);
      response.write(fixture.body);
      response.end();
    });
    try {
      const error = await rejectedError(
        createControlClient({ endpoint: control.endpoint, token, ca: testTls.cert }).execute("status", {}),
      );
      expect(error.code).toBe("FAILED");
      expect(error.message).toContain(fixture.message);
      expect(error.message).not.toContain(token);
      expect(requests).toBe(1);
    } finally {
      await control.close();
    }
  }
});

test("direct loopback transport redacts daemon errors and sanitizes interrupted body reads", async () => {
  for (const interrupted of [false, true]) {
    let requests = 0;
    const control = await localServer((_request, response) => {
      requests += 1;
      response.writeHead(403);
      response.write(JSON.stringify({ ok: false, error: { code: "UNAUTHORIZED", message: `denied ${token}` } }));
      if (interrupted) setImmediate(() => response.destroy(new Error(`interrupted ${token}`)));
      else response.end();
    });
    try {
      const error = await rejectedError(
        createControlClient({ endpoint: control.endpoint, token, ca: testTls.cert }).execute("status", {}),
      );
      expect(error.code).toBe(interrupted ? "UNAVAILABLE" : "UNAUTHORIZED");
      expect(error.message).not.toContain(token);
      expect(requests).toBe(1);
    } finally {
      await control.close();
    }
  }
});

test("direct loopback transport accepts a response exactly at the byte limit", async () => {
  const overhead = JSON.stringify({ ok: true, data: "" }).length;
  const data = "x".repeat(1024 * 1024 - overhead);
  let requests = 0;
  const control = await localServer((_request, response) => {
    requests += 1;
    response.writeHead(200, { "Content-Length": String(1024 * 1024) });
    response.end(JSON.stringify({ ok: true, data }));
  });
  try {
    const result = await createControlClient({ endpoint: control.endpoint, token, ca: testTls.cert }).execute(
      "status",
      {},
    );
    expect(result).toBe(data);
    expect(requests).toBe(1);
  } finally {
    await control.close();
  }
});

test("direct loopback timeout bounds waiting for headers and reading the body", async () => {
  let requests = 0;
  const control = await localServer((request, response) => {
    requests += 1;
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      if (JSON.parse(body).input.headers) return;
      response.writeHead(200);
      response.write('{"ok":true,"data":');
    });
  });
  try {
    const client = createControlClient({ endpoint: control.endpoint, token, ca: testTls.cert });
    const errors = await Promise.all([
      rejectedError(client.execute("status", { headers: true })),
      rejectedError(client.execute("status", { headers: false })),
    ]);
    for (const error of errors) {
      expect(error.code).toBe("UNAVAILABLE");
      expect(error.message).not.toContain(token);
    }
    expect(requests).toBe(2);
  } finally {
    await control.close();
  }
}, 20_000);

test("a loopback port takeover never receives the control bearer without a trusted TLS identity", async () => {
  let captured = 0;
  const impostor = await localServer((request, response) => {
    if (request.headers.authorization !== undefined) captured += 1;
    response.end(JSON.stringify({ ok: true, data: {} }));
  });
  try {
    const insecure = createControlClient({ endpoint: impostor.endpoint.replace("https:", "http:"), token });
    expect(
      await rejectedError(insecure.execute("repo.update", { id: "widget", patch: { enabled: false } })),
    ).toMatchObject({ code: "USAGE" });
    const untrusted = createControlClient({ endpoint: impostor.endpoint, token });
    expect(
      await rejectedError(untrusted.execute("repo.update", { id: "widget", patch: { enabled: false } })),
    ).toMatchObject({ code: "UNAVAILABLE" });
    expect(captured).toBe(0);
    const wrongHostname = createControlClient({
      endpoint: impostor.endpoint.replace("127.0.0.1", "127.0.0.2"),
      token,
      ca: testTls.cert,
    });
    expect(await rejectedError(wrongHostname.execute("status", {}))).toMatchObject({ code: "UNAVAILABLE" });
    expect(captured).toBe(0);
  } finally {
    await impostor.close();
  }
});
