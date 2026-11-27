// The production review process entrypoint with test watchdog limits, which the
// real-SDK harness passes as JSON ("Infinity" for a disabled limit or timer).
import { reviewProcessMain } from "../../src/runtime/gjc-review-process.js";

const raw = process.env.PARANG_TEST_REVIEW_WATCHDOG ?? "{}";
delete process.env.PARANG_TEST_REVIEW_WATCHDOG;
await reviewProcessMain({
  watchdog: JSON.parse(raw, (_key, value: unknown) => (value === "Infinity" ? Number.POSITIVE_INFINITY : value)),
});
