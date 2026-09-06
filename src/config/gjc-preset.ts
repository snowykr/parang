export const DEFAULT_GJC_PRESET = "review-luna" as const;
export type GjcProfileRegistry = Readonly<{ has(name: string): boolean }>;

export class GjcPresetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GjcPresetError";
  }
}

/** Only omission defaults. Explicit blank values are configuration errors. */
export function resolveGjcPreset(value: unknown): string {
  if (value === undefined) return DEFAULT_GJC_PRESET;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new GjcPresetError("gjc.preset must be a non-empty string when supplied");
  }
  return value;
}

/** Startup callers supply the SDK registry lookup, keeping unavailable registries fail-closed. */
export function validateGjcPreset(preset: string, hasProfile: (name: string) => boolean): string {
  if (!hasProfile(preset)) throw new GjcPresetError(`GJC model profile is unavailable: ${preset}`);
  return preset;
}

/** Resolves the sole global profile and verifies it against the active SDK registry. */
export function resolveValidatedGjcPreset(value: unknown, registry: GjcProfileRegistry): string {
  return validateGjcPreset(resolveGjcPreset(value), (name) => registry.has(name));
}
