import { parseReviewModelOutput, type PrimaryPerspectiveOutput } from "../contracts/schemas.js";
export const perspectiveIds = ["P1", "P2", "P3", "P4", "P5"] as const;
export type PerspectiveId = (typeof perspectiveIds)[number];

export interface ResultRefV1 {
  readonly resultId: string;
  readonly bytesDigest: string;
}

export interface PerspectiveTerminalSlotV1 {
  readonly perspectiveId: PerspectiveId;
  readonly result: ResultRefV1;
  readonly output: PrimaryPerspectiveOutput;
}

function isResultRef(value: ResultRefV1): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.resultId)
    && /^[0-9a-f]{64}$/i.test(value.bytesDigest);
}

/** Rejects missing, duplicate, misordered, or invalid terminal slots. */
export function validateTerminalSlots(slots: readonly PerspectiveTerminalSlotV1[]): readonly PerspectiveTerminalSlotV1[] {
  if (slots.length !== perspectiveIds.length) throw new TypeError("terminal slots must contain P1 through P5 exactly once");
  const resultIds = new Set<string>();
  return slots.map((slot, index) => {
    const expected = perspectiveIds[index];
    if (slot.perspectiveId !== expected) throw new TypeError(`terminal slot ${index} must be ${expected}`);
    if (!isResultRef(slot.result)) throw new TypeError(`terminal slot ${expected} has an invalid result reference`);
    if (resultIds.has(slot.result.resultId)) throw new TypeError("terminal slots must not reuse a result");
    resultIds.add(slot.result.resultId);
    const output = parseReviewModelOutput(slot.output);
    if (output.kind !== "primary" || output.perspectiveId !== expected) throw new TypeError(`terminal slot ${expected} has an inconsistent primary result`);
    return Object.freeze({ ...slot, output, result: Object.freeze({ ...slot.result }) });
  });
}

export function terminalSlotsByPerspective(slots: readonly PerspectiveTerminalSlotV1[]): Readonly<Record<PerspectiveId, PerspectiveTerminalSlotV1>> {
  const valid = validateTerminalSlots(slots);
  return Object.freeze(Object.fromEntries(valid.map((slot) => [slot.perspectiveId, slot])) as Record<PerspectiveId, PerspectiveTerminalSlotV1>);
}
