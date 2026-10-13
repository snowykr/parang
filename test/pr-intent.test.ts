import { expect, test } from "bun:test";
import {
  createDescriptionObservationV1,
  MAX_RETAINED_PR_BODY_BYTES,
  PullRequestIntentError,
} from "../src/github-user/pr-intent.js";

test("PR intent observations normalize line endings and Unicode before hashing", () => {
  const crlf = createDescriptionObservationV1({ title: "Cafe\u0301", body: "first\r\nsecond\rthird" });
  const normalized = createDescriptionObservationV1({ title: "Café", body: "first\nsecond\nthird" });
  expect(crlf).toEqual(normalized);
});

test("full observation digest sees omitted suffix changes while projection digest does not", () => {
  const prefix = "x".repeat(MAX_RETAINED_PR_BODY_BYTES);
  const first = createDescriptionObservationV1({ title: "Title", body: `${prefix} first` });
  const second = createDescriptionObservationV1({ title: "Title", body: `${prefix} second` });
  expect(first.projection.projectionDigest).toBe(second.projection.projectionDigest);
  expect(first.observedDescriptionDigest).not.toBe(second.observedDescriptionDigest);
  expect(first.projection.body.omittedUtf8Bytes).toBeGreaterThan(0);
});

test("projection cuts only at Unicode scalar boundaries", () => {
  const observation = createDescriptionObservationV1({
    title: "Title",
    body: `${"x".repeat(MAX_RETAINED_PR_BODY_BYTES - 1)}😀`,
  });
  expect(observation.projection.body.text.endsWith("😀")).toBeFalse();
  expect(observation.projection.body.retainedUtf8Bytes).toBe(MAX_RETAINED_PR_BODY_BYTES - 1);
});

test("PR intent observations reject invalid scalars and NUL", () => {
  expect(() => createDescriptionObservationV1({ title: "\ud800", body: "" })).toThrow(PullRequestIntentError);
  expect(() => createDescriptionObservationV1({ title: "title", body: "bad\0body" })).toThrow(PullRequestIntentError);
});
