import { expect, test } from "bun:test";
import { ControlError, type ControlOperation, type ControlService, controlPath } from "../src/control/protocol.js";
import { createControlService } from "../src/control/service.js";
import { createControlHandler } from "../src/http/control.js";
import { startWebhookServer } from "../src/http/server.js";
import { errorLocation, StructuredLogger } from "../src/observability/logger.js";

const token = "0123456789abcdef0123456789abcdef";
const endpoint = `http://localhost${controlPath}`;
const diagnosticIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Reads the correlation id from the diagnostic line handed to the diagnose sink. */
function diagnosticIdOf(error: unknown): string {
  const match = /\[diagnostic ([0-9a-f-]{36})\]$/.exec((error as Error).message);
  if (match?.[1] === undefined) throw new Error("diagnostic message carries no id");
  expect(match[1]).toMatch(diagnosticIdPattern);
  return match[1];
}

function service(
  execute: ControlService["execute"] = async (operation, input) => ({ operation, input }),
): ControlService {
  return { execute };
}

function request(body: string, headers: Record<string, string> = {}): Request {
  return new Request(endpoint, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
    body,
  });
}

function envelope(operation: string = "status", input: unknown = {}): string {
  return JSON.stringify({ operation, input });
}

test("control API requires the dedicated bearer token without exposing credentials", async () => {
  let calls = 0;
  const handler = createControlHandler({
    token,
    service: service(async () => {
      calls += 1;
      return null;
    }),
  });
  const missing = await handler(
    new Request(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: envelope(),
    }),
  );
  const wrong = await handler(request(envelope(), { authorization: "Bearer wrong-token" }));

  expect(missing.status).toBe(401);
  expect(wrong.status).toBe(401);
  expect(await missing.text()).not.toContain(token);
  expect(await wrong.text()).not.toContain("wrong-token");
  expect(calls).toBe(0);
  expect(() => createControlHandler({ token: "", service: service() })).toThrow("Control API token must not be empty");
  expect(() => createControlHandler({ token: "x".repeat(31), service: service() })).toThrow(/at least 32/);
  expect(() => createControlHandler({ token: "x".repeat(32), service: service() })).not.toThrow();
  for (const invalid of [
    " ".repeat(32),
    "with spaces".padEnd(32, "x"),
    "secret\n".padEnd(32, "x"),
    "한글-token".padEnd(32, "x"),
  ]) {
    expect(() => createControlHandler({ token: invalid, service: service() })).toThrow(TypeError);
  }
});

test("control API rejects unsupported methods and non-control paths", async () => {
  const handler = createControlHandler({ token, service: service() });
  const method = await handler(new Request(endpoint, { headers: { authorization: `Bearer ${token}` } }));
  const path = await handler(
    new Request("http://localhost/control/v2", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: envelope(),
    }),
  );

  expect(method.status).toBe(405);
  expect(path.status).toBe(404);
});

test("control API validates the operation envelope and input object", async () => {
  let calls = 0;
  const handler = createControlHandler({
    token,
    service: service(async () => {
      calls += 1;
      return null;
    }),
  });
  const unknownOperation = await handler(request(envelope("unknown.operation")));
  const extraKey = await handler(request('{"operation":"status","input":{},"extra":true}'));
  const missingInput = await handler(request('{"operation":"status"}'));
  const arrayInput = await handler(request(envelope("status", [])));

  expect(unknownOperation.status).toBe(400);
  expect(extraKey.status).toBe(400);
  expect(missingInput.status).toBe(400);
  expect(arrayInput.status).toBe(400);
  expect(calls).toBe(0);
});

test("control API rejects malformed, oversized, and non-JSON bodies", async () => {
  const handler = createControlHandler({ token, service: service() });
  const malformed = await handler(request("{"));
  const oversized = await handler(request(" ".repeat(65_537)));
  const wrongType = await handler(request(envelope(), { "content-type": "text/plain" }));

  expect(malformed.status).toBe(400);
  expect(oversized.status).toBe(413);
  expect(wrongType.status).toBe(415);
  expect(() => createControlHandler({ token, maxBodyBytes: 65_537, service: service() })).toThrow(TypeError);
});

test("control API rejects browser-origin requests", async () => {
  let calls = 0;
  const handler = createControlHandler({
    token,
    service: service(async () => {
      calls += 1;
      return null;
    }),
  });
  const response = await handler(request(envelope(), { origin: "https://browser.example" }));

  expect(response.status).toBe(403);
  expect(calls).toBe(0);
});

test("control API maps service errors and hides unexpected failures", async () => {
  const mappings = [
    ["USAGE", 400],
    ["NOT_FOUND", 404],
    ["CONFLICT", 409],
    ["UNAUTHORIZED", 401],
    ["UNAVAILABLE", 503],
    ["FAILED", 500],
  ] as const;
  for (const [code, status] of mappings) {
    const handler = createControlHandler({
      token,
      service: service(async () => {
        throw new ControlError(code, "controlled failure");
      }),
    });
    const response = await handler(request(envelope()));
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ ok: false, error: { code, message: "controlled failure" } });
  }

  const diagnostic: unknown[] = [];
  const unexpected = createControlHandler({
    token,
    service: service(async () => {
      throw new Error("internal-secret-detail");
    }),
    diagnose: (_component, error) => diagnostic.push(error),
  });
  const response = await unexpected(request(envelope()));
  expect(response.status).toBe(500);
  expect(diagnostic).toHaveLength(1);
  expect(diagnostic[0]).toBeInstanceOf(Error);
  // Exact shape pin: no raw message, cause, or extra field may reach the caller.
  expect(await response.json()).toEqual({
    ok: false,
    error: { code: "FAILED", message: "Control operation failed", diagnosticId: diagnosticIdOf(diagnostic[0]) },
  });
});

test("control service failures are diagnosed once without exposing details or misclassifying domain errors", async () => {
  const failure = new Error(`internal-secret-detail ${token}`);
  const controls = {
    status: () => {
      throw failure;
    },
    setPriority: () => "updated" as const,
    cancel: async () => "cancelled" as const,
    dismissMerged: () => "dismissed" as const,
    concurrency: () => ({ target: 3, active: 0 }),
    setConcurrency: (value: number) => ({ target: value, active: 0 }),
  };
  const lifecycle = {
    add: () => undefined,
    remove: () => false,
    list: () => [],
    status: () => undefined,
  };
  const reviews = {
    repository: () => null,
    observedHead: () => null,
    list: () => [],
    get: () => undefined,
    attempts: () => [],
  };
  const diagnostic: { component: string; error: unknown }[] = [];
  const logs: string[] = [];
  const logger = new StructuredLogger({ write: (entry) => logs.push(entry) });
  const handler = createControlHandler({
    token,
    service: createControlService(controls, lifecycle, reviews),
    diagnose: (component, error) => {
      diagnostic.push({ component, error });
      logger.error("control failure", { component, error });
      throw new Error("diagnostic sink failed");
    },
  });

  const response = await handler(request(envelope()));
  expect(response.status).toBe(500);
  const body = await response.text();
  expect(body).not.toContain("internal-secret-detail");
  expect(diagnostic).toHaveLength(1);
  expect(diagnostic[0]?.component).toBe("control-service");
  expect(diagnostic[0]?.error).toBeInstanceOf(Error);
  const diagnosticId = diagnosticIdOf(diagnostic[0]?.error);
  // Exact shape pin: the caller sees only the generic failure plus its correlation id.
  expect(JSON.parse(body)).toEqual({
    ok: false,
    error: { code: "FAILED", message: "Control operation failed", diagnosticId },
  });
  expect((diagnostic[0]?.error as Error).message).toBe(
    `status failed: internal-secret-detail [redacted] [diagnostic ${diagnosticId}]`,
  );
  expect(logs).toHaveLength(1);
  expect(logs[0]).not.toContain(token);
  expect(logs[0]).toContain("internal-secret-detail [redacted]");
  expect(logs[0]).toContain(diagnosticId);

  const invalid = await handler(request(envelope("status", { unexpected: true })));
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toEqual({
    ok: false,
    error: { code: "USAGE", message: "status does not accept arguments" },
  });
  const missing = await handler(request(envelope("repo.show", { id: "missing" })));
  expect(missing.status).toBe(404);
  expect(await missing.json()).toEqual({
    ok: false,
    error: { code: "NOT_FOUND", message: "Repository missing was not found" },
  });
  expect(diagnostic).toHaveLength(1);
});

test("control diagnostics preserve redacted string failures", async () => {
  const diagnostic: unknown[] = [];
  const logs: string[] = [];
  const logger = new StructuredLogger({ write: (entry) => logs.push(entry) });
  const handler = createControlHandler({
    token,
    service: service(async () => {
      throw `database read-only ${token}; Authorization: Basic c2VjcmV0; token=provider-secret-123; Bearer provider-secret-456; access_token=provider-private-123; "client_secret":"provider private 456"; password="correct horse battery"`;
    }),
    diagnose: (component, error) => {
      diagnostic.push(error);
      logger.error("control failure", { component, error });
    },
  });
  const response = await handler(request(envelope()));
  expect(response.status).toBe(500);
  expect(await response.text()).not.toContain(token);
  expect(diagnostic).toHaveLength(1);
  const [diagnosticMessage, diagnosticSuffix] = (diagnostic[0] as Error).message.split(" [diagnostic ");
  expect(diagnosticMessage).toBe(
    'status failed: database read-only [redacted]; Authorization: Basic [redacted]; token=[redacted]; Bearer [redacted]; access_token=[redacted]; "client_secret":[redacted]; password=[redacted]',
  );
  expect(diagnosticSuffix).toMatch(/^[0-9a-f-]{36}\]$/);
  expect(diagnosticSuffix?.replace(/\]$/, "")).toMatch(diagnosticIdPattern);
  expect(logs).toHaveLength(1);
  expect(logs[0]).not.toContain(token);
  expect(logs[0]).not.toContain("c2VjcmV0");
  expect(logs[0]).not.toContain("provider-secret-123");
  expect(logs[0]).not.toContain("provider-secret-456");
  expect(logs[0]).not.toContain("provider-private-123");
  expect(logs[0]).not.toContain("provider private 456");
  expect(logs[0]).not.toContain("horse battery");
});

test("control diagnostics preserve the redacted exception name", async () => {
  const diagnostic: unknown[] = [];
  const handler = createControlHandler({
    token,
    service: service(async () => {
      const error = new Error(`sink failure ${token}`);
      error.name = `Provider_Error_${token}`;
      throw error;
    }),
    diagnose: (_component, error) => diagnostic.push(error),
  });

  expect((await handler(request(envelope()))).status).toBe(500);
  expect(diagnostic).toHaveLength(1);
  const error = diagnostic[0] as Error;
  expect(error).toBeInstanceOf(Error);
  expect(error.name).toBe("Provider_Error_[redacted]");
  expect(error.message).not.toContain(token);
});

test("control diagnostics never read a throw site from message text", async () => {
  const injected = "boom\n    at fakeFrame (file.ts:1:1) private PR text AKIAIOSFODNN7EXAMPLE";
  const cause = new TypeError(injected);
  const location = errorLocation(cause);
  expect(location).toMatch(/:\d+:\d+\)?$/);
  expect(location).not.toContain("fakeFrame");
  expect(location).not.toContain("private PR text");
  expect(location).not.toContain("AKIAIOSFODNN7EXAMPLE");

  const logs: string[] = [];
  const logger = new StructuredLogger({ write: (entry) => logs.push(entry) });
  const handler = createControlHandler({
    token,
    service: service(async () => {
      throw new Error("Review submission failed", { cause });
    }),
    diagnose: (component, error) => logger.error("control failure", { component, error }),
  });

  expect((await handler(request(envelope()))).status).toBe(500);
  expect(logs).toHaveLength(1);
  expect(logs[0]).toContain("caused by TypeError at ");
  expect(logs[0]).not.toContain("fakeFrame");
  expect(logs[0]).not.toContain("private PR text");
  expect(logs[0]).not.toContain("AKIAIOSFODNN7EXAMPLE");
});

test.each([
  String.raw`password="first \" secret-suffix"`,
  String.raw`password='first \' secret-suffix'`,
  String.raw`password="first \\ secret-suffix"`,
  'password="secret-suffix\\',
  "password='secret-suffix\\",
])("control diagnostics redact escaped and truncated credentials", async (failure) => {
  const logs: string[] = [];
  const logger = new StructuredLogger({ write: (entry) => logs.push(entry) });
  const handler = createControlHandler({
    token,
    service: service(async () => {
      throw failure;
    }),
    diagnose: (component, error) => logger.error("control failure", { component, error }),
  });
  expect((await handler(request(envelope()))).status).toBe(500);
  expect(logs).toHaveLength(1);
  expect(logs[0]).not.toContain("secret-suffix");
  expect(logs[0]).toContain("password=[redacted]");
});

test("control API dispatches allowed operations with the input object", async () => {
  let received: { operation: ControlOperation; input: Readonly<Record<string, unknown>> } | undefined;
  const handler = createControlHandler({
    token,
    service: service(async (operation, input) => {
      received = { operation, input };
      return { accepted: true };
    }),
  });
  const response = await handler(request(envelope("repo.list", { includeDisabled: true })));

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, data: { accepted: true } });
  expect(received).toEqual({ operation: "repo.list", input: { includeDisabled: true } });
});

test("webhook server routes the control path and reserves the control prefix", async () => {
  const portProbe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = portProbe.port!;
  portProbe.stop(true);
  let dispatched = 0;
  const control = createControlHandler({ token, service: service() });
  const server = startWebhookServer({
    hostname: "127.0.0.1",
    port,
    secret: "webhook-secret",
    dispatch: async () => {
      dispatched += 1;
    },
    control,
    adapters: {
      [`${controlPath}/unknown`]: async () => Response.json({ adapter: true }),
    },
  });

  try {
    const success = await fetch(`http://127.0.0.1:${port}${controlPath}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: envelope(),
    });
    const reserved = await fetch(`http://127.0.0.1:${port}${controlPath}/unknown`);

    expect(success.status).toBe(200);
    expect(await success.json()).toMatchObject({ ok: true });
    expect(reserved.status).toBe(404);
    expect(dispatched).toBe(0);
  } finally {
    server.stop(true);
  }
});
