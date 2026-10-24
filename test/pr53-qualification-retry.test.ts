import { expect, test } from "bun:test";
import { canStartQualificationRetry } from "../src/pr53-qualification-retry";

test("retry qualification accepts available budget before deadline", () => {
  expect(canStartQualificationRetry(0, 99, { maxAttempts: 2, deadlineMs: 100 })).toBeTrue();
});

test("retry qualification rejects exhausted budget and elapsed deadline", () => {
  expect(canStartQualificationRetry(2, 99, { maxAttempts: 2, deadlineMs: 100 })).toBeFalse();
  expect(canStartQualificationRetry(0, 100, { maxAttempts: 2, deadlineMs: 100 })).toBeFalse();
  expect(canStartQualificationRetry(0, 101, { maxAttempts: 2, deadlineMs: 100 })).toBeFalse();
});

test("retry qualification rejects invalid inputs", () => {
  expect(canStartQualificationRetry(-1, 99, { maxAttempts: 2, deadlineMs: 100 })).toBeFalse();
  expect(canStartQualificationRetry(0, Number.NaN, { maxAttempts: 2, deadlineMs: 100 })).toBeFalse();
  expect(canStartQualificationRetry(0, 99, { maxAttempts: 0, deadlineMs: 100 })).toBeFalse();
});
