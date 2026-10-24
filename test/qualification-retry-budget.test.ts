import { expect, test } from "bun:test";
import { qualificationRetryAllowed } from "../src/qualification-retry-budget.ts";

test("permits an available attempt before the deadline", () => {
  expect(qualificationRetryAllowed({ maxAttempts: 3, deadlineMs: 100 }, 1, 99)).toBeTrue();
});

test("refuses an exhausted attempt budget and an expired deadline", () => {
  expect(qualificationRetryAllowed({ maxAttempts: 3, deadlineMs: 100 }, 3, 99)).toBeFalse();
  expect(qualificationRetryAllowed({ maxAttempts: 3, deadlineMs: 100 }, 1, 101)).toBeFalse();
});
