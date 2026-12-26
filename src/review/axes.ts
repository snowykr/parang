export const REVIEW_AXES = ["A1", "A2", "A3", "A4", "A5", "A6"] as const;
export type ReviewAxis = (typeof REVIEW_AXES)[number];

export const REVIEW_AXIS_LABELS: Readonly<Record<ReviewAxis, string>> = {
  A1: "A1. Intent / Policy / Contract",
  A2: "A2. Architecture / Correctness / Failure",
  A3: "A3. Security / Privacy / Trust",
  A4: "A4. Verification / Tests / CI",
  A5: "A5. Context / Compatibility / Platform",
  A6: "A6. Product Experience & Usability",
};

/** Binds a child critic identity to its axis, accepting the SDK namespace and numeric prefix. */
export function parseCriticAxis(id: string): ReviewAxis | undefined {
  const match = /(?:^|\.)[0-9]+-(A[1-6])$/.exec(id);
  return match ? (match[1] as ReviewAxis) : undefined;
}
