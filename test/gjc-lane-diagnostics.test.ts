import { expect, test } from "bun:test";
import { classifyLaneTerminalMessage, isRetryableLaneFailure, prepareLaneModelContext, readLaneTerminalMessage, sanitizeLaneContextValue } from "../src/runtime/gjc-lane-diagnostics.js";
import { sanitizeHostModelEvent } from "../src/runtime/gjc-production-lane-launcher.js";

test("lane context normalization mirrors JSON handling of undefined values", () => {
  expect(sanitizeLaneContextValue({ messages: [{ role: "user", name: undefined }], optional: undefined })).toEqual({ messages: [{ role: "user" }] });
  expect(sanitizeLaneContextValue(["value", undefined])).toEqual(["value", null]);
  expect(() => sanitizeLaneContextValue({ invalid: Number.NaN })).toThrow("lane context contains a non-finite number");
});

test("lane model context replaces executable tools without weakening other JSON guards", () => {
  expect(prepareLaneModelContext({ messages: [], tools: [{ name: "fact", execute: () => undefined }] })).toEqual({ messages: [] });
  expect(() => prepareLaneModelContext({ messages: [], metadata: { callback: () => undefined } })).toThrow("lane context contains a non-JSON value");
});

test("host model events omit optional provenance without weakening JSON guards", () => {
  expect(sanitizeHostModelEvent({ type: "content_delta", partial: { content: [{ type: "text", text: "ok", provenance: () => undefined }] } })).toEqual({ type: "content_delta", partial: { content: [{ type: "text", text: "ok" }] } });
  expect(() => sanitizeHostModelEvent({ partial: { callback: () => undefined } })).toThrow("event.partial.callback is not JSON data");
});

test("lane terminal diagnostics classify error, aborted, and empty SDK messages", () => {
  expect(classifyLaneTerminalMessage({ stopReason: "error", text: "partial" })).toBe("assistant_error");
  expect(classifyLaneTerminalMessage({ stopReason: "aborted", text: "partial" })).toBe("assistant_error");
  expect(classifyLaneTerminalMessage({ stopReason: "stop", text: "" })).toBe("no_completion_text");
  expect(classifyLaneTerminalMessage({ stopReason: "stop" })).toBe("no_completion_text");
});

test("valid structured terminal text remains eligible for completion extraction", () => {
  expect(classifyLaneTerminalMessage({ stopReason: "stop", text: JSON.stringify({ status: "COMPLETE", output: "done" }) })).toBeUndefined();
  expect(classifyLaneTerminalMessage({ stopReason: "length", text: "partial" })).toBe("assistant_truncated");
});

test("reads pi-agent-core error events and preserves final AssistantMessage provider metadata", () => {
  const assistant = {
    role: "assistant" as const,
    content: [],
    api: "openai-completions",
    provider: "hermetic",
    model: "test-preset",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "error" as const,
    errorMessage: "Provider returned HTTP 429: rate limit exceeded",
    errorStatus: 429,
    transportFailure: { kind: "transport", status: 429, providerCode: "rate_limit_exceeded" },
    timestamp: Date.now(),
  };
  const event = readLaneTerminalMessage({ type: "error", reason: "error", error: assistant });
  const final = readLaneTerminalMessage(assistant);
  expect(event).toMatchObject({ stopReason: "error", errorMessage: assistant.errorMessage, errorStatus: 429, transportFailure: assistant.transportFailure });
  expect(final).toMatchObject(event);
  expect(classifyLaneTerminalMessage(final)).toBe("assistant_error");
  expect(isRetryableLaneFailure(final)).toBeTrue();
});

test("lane retry classification is transient-only and fail-closed for provider auth/schema errors", () => {
  expect(isRetryableLaneFailure({ errorMessage: "Provider returned HTTP 503: model overloaded", errorStatus: 503 })).toBeTrue();
  expect(isRetryableLaneFailure({ errorMessage: "connection reset by peer", errorKind: "transport" })).toBeTrue();
  expect(isRetryableLaneFailure({ errorMessage: "Provider returned HTTP 401: invalid API key", errorStatus: 401 })).toBeFalse();
  expect(isRetryableLaneFailure({ errorMessage: "HTTP 401, please try again", errorStatus: 401 })).toBeFalse();
  expect(isRetryableLaneFailure({ errorMessage: "completion violates closed schema" })).toBeFalse();
  expect(isRetryableLaneFailure({ errorMessage: "generic transport failure", errorKind: "transport" })).toBeFalse();
});
