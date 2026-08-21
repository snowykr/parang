import { expect, test } from "bun:test";
import { classifyLaneTerminalMessage } from "../src/runtime/gjc-lane-diagnostics.js";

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
