import { expect, test } from "bun:test";
import { mayStartAttempt } from "../src/retry-budget.js";

test("available budget permits an attempt", () => {
  expect(mayStartAttempt({ maxAttempts: 3, deadlineMs: 1000 }, 0, 900)).toBe(true);
});

test("exhausted attempt budget prevents a start", () => {
  expect(mayStartAttempt({ maxAttempts: 3, deadlineMs: 1000 }, 3, 900)).toBe(false);
});

test("elapsed deadline prevents a start", () => {
  expect(mayStartAttempt({ maxAttempts: 3, deadlineMs: 1000 }, 1, 1001)).toBe(false);
});

test("invalid attempt counts are rejected", () => {
  expect(() => mayStartAttempt({ maxAttempts: 0, deadlineMs: 1000 }, 0, 900)).toThrow(TypeError);
  expect(() => mayStartAttempt({ maxAttempts: 3, deadlineMs: 1000 }, -1, 900)).toThrow(TypeError);
});

test("nonfinite timestamps are rejected", () => {
  expect(() => mayStartAttempt({ maxAttempts: 3, deadlineMs: Infinity }, 0, 900)).toThrow(TypeError);
  expect(() => mayStartAttempt({ maxAttempts: 3, deadlineMs: 1000 }, 0, NaN)).toThrow(TypeError);
});
