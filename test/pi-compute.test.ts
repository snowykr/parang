import { expect, test } from "bun:test";
import { acceptedCompositeTool, admitsPiDeadline, hasFullManifestRead, lpt8, phaseMs, piFailureRecord, primaryBoundaryRoute, primaryMakespanMs, serialMs, sortPiChildFailures } from "../src/providers/pi-compute.js";
import type { ProviderTool } from "../src/providers/types.js";

function child(id: string): ProviderTool {
  const calls = [{ status: "ok" as const, resultEntryIds: [id], rawBytes: 1, readRange: { entryId: id, offset: 0, length: 1 } }];
  return { name: "parang_bundle_read", call: () => ({}), transcript: () => ({ calls }), transcriptDigest: () => id };
}

test("Pi scheduling keeps primary phases serial and C2 serial", () => {
  const phases = [[8, 8], [8, 1], [7], [6], [5]];
  expect(primaryMakespanMs(phases)).toBe(phases.reduce((sum, phase) => sum + phaseMs(phase), 0));
  expect(primaryMakespanMs(phases)).not.toBe(phaseMs(phases.flat()));
  expect(lpt8([9, 8, 7, 6, 5, 4, 3, 2, 1])).toBe(9);
  expect(serialMs([3, 2, 1])).toBe(6 * 120_000);
});

test("Pi child failures have deterministic phase/facade/UTF-8 lane/operation order", () => {
  const base = { providerId: "codex_oauth" as const, model: "model", retry: 0 as const, outcome: "schema" as const };
  expect(sortPiChildFailures([
    { ...base, phase: 1, facade: 0, laneId: "z", operation: 0 },
    { ...base, phase: 0, facade: 1, laneId: "a", operation: 0 },
    { ...base, phase: 0, facade: 0, laneId: "é", operation: 1 },
    { ...base, phase: 0, facade: 0, laneId: "z", operation: 1 },
    { ...base, phase: 0, facade: 0, laneId: "z", operation: 0 },
  ]).map((failure) => `${failure.phase}/${failure.facade}/${failure.laneId}/${failure.operation}`)).toEqual([
    "0/0/z/0", "0/0/z/1", "0/0/é/1", "0/1/a/0", "1/0/z/0",
  ]);
});

test("accepted Pi composite is copied, frozen, stable, and cannot call children", () => {
  const first = child("first");
  const second = child("second");
  const composite = acceptedCompositeTool([first, second]);
  const transcript = composite.transcript();
  expect(transcript.calls.map((call) => call.resultEntryIds[0])).toEqual(["first", "second"]);
  expect(Object.isFrozen(transcript)).toBe(true);
  expect(Object.isFrozen(transcript.calls)).toBe(true);
  expect(composite.transcriptDigest()).toBe(composite.transcriptDigest());
  expect(composite.call({ tool: "parang_bundle_read", callIndex: 0, op: "read", args: { entryId: "first", offset: 0, length: 1 } })).toEqual({ error: "accepted transcript is immutable" });
});
test("Pi boundary routes and failure mapping use existing worker unions", () => {
  expect([0, 1, 2, 3, 4].map(primaryBoundaryRoute)).toEqual(["P1", "P2", "P3", "P4", "P5"]);
  expect(piFailureRecord("cancelled")).toBeUndefined();
  expect(piFailureRecord("auth")).toMatchObject({ outcome: "auth", retry: 0 });
  expect(piFailureRecord("final_output_invalid", true)).toMatchObject({ outcome: "schema", retry: 1, repaired: true, diagnosticCode: "corrected_envelope_validation_rejected" });
});

test("Synthesizer Pi tool must fully read the manifest", () => {
  const partial = child("manifest");
  expect(hasFullManifestRead(partial, "manifest", 2)).toBe(false);
  const complete = acceptedCompositeTool([child("manifest")]);
  expect(hasFullManifestRead(complete, "manifest", 1)).toBe(true);
});

test("Pi deadline admission accepts equality and rejects plus one millisecond", () => {
  const horizon = 120_000;
  const reserve = 2_000;
  const boundary = horizon + Math.max(horizon * 0.25, 108_000) + reserve;
  expect(admitsPiDeadline(0, boundary, horizon, reserve)).toBe(true);
  expect(admitsPiDeadline(1, boundary, horizon, reserve)).toBe(false);
});
