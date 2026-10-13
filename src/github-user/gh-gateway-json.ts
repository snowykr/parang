export function parseJson(output: string): unknown {
  try {
    return JSON.parse(output) as unknown;
  } catch {
    throw new Error("gh returned invalid JSON");
  }
}

export function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("gh returned an unexpected JSON shape");
  }
  return value as Record<string, unknown>;
}

export function string(value: unknown, field: string): string {
  if (typeof value !== "string") throw new Error(`gh JSON field ${field} must be a string`);
  return value;
}

export function boolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") throw new Error(`gh JSON field ${field} must be a boolean`);
  return value;
}

export function number(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    throw new Error(`gh JSON field ${field} must be an integer`);
  return value;
}

export function array(value: unknown, message: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new Error(message);
  return value;
}

export function paginatedArray(output: string, message: string): readonly unknown[] {
  const pages = array(parseJson(output), message);
  return pages.every(Array.isArray) ? pages.flat() : pages;
}
export function slurpedPaginatedArray(output: string, message: string): readonly unknown[] {
  const pages = array(parseJson(output), message);
  if (!pages.every(Array.isArray)) throw new Error(message);
  return pages.flat();
}
