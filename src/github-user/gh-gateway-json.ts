export function parseJson(output: string): unknown {
  try {
    return JSON.parse(output) as unknown;
  } catch {
    throw new Error("gh returned invalid JSON");
  }
}

/**
 * REST account IDs must come from their exact integer token, never a rounded number.
 * History reads may retain invalid accounts as unknown actors, never as usable identities.
 */
export function parseGitHubUserJson(output: string, invalidAccount: "reject" | "unknown" = "reject"): unknown {
  return JSON.parse(
    output,
    function (
      this: Record<string, unknown>,
      key: string,
      value: unknown,
      context?: { readonly source?: string },
    ): unknown {
      if (key === "id" && Object.hasOwn(this, "login")) {
        if (typeof value !== "number" || !context?.source || !/^[1-9][0-9]*$/.test(context.source)) {
          if (invalidAccount === "unknown") return undefined;
          throw new TypeError("GitHub account ID must be a positive decimal integer source token");
        }
        return context.source;
      }
      if (value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "login")) {
        const account = value as Record<string, unknown>;
        if (typeof account.id !== "string" || !/^[1-9][0-9]*$/.test(account.id)) {
          if (invalidAccount === "unknown") return null;
          throw new TypeError("GitHub account ID is missing or malformed");
        }
      }
      return value;
    },
  ) as unknown;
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
