import { createHash } from "node:crypto";

/** Values accepted by the JSON Canonicalization Scheme. */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

function canonicalNumber(value: number): string {
  if (!Number.isFinite(value)) {
    throw new TypeError("JSON numbers must be finite");
  }
  return Object.is(value, -0) ? "0" : JSON.stringify(value);
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
function assertUnicodeScalarString(value: string): void {
  if (/(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF]))|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)) {
    throw new TypeError("JSON strings must not contain lone surrogates");
  }
}

/**
 * Produces RFC 8785-compatible JSON for JSON data: object keys are sorted by
 * ECMAScript UTF-16 code unit order and primitives use ECMAScript JSON spelling.
 */
export function canonicalizeJson(value: JsonValue): string {
  if (value === null) return "null";

  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      return canonicalNumber(value);
    case "string":
      assertUnicodeScalarString(value);
      return JSON.stringify(value);
    case "object":
      if (Array.isArray(value)) {
        return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
      }
      if (!isPlainObject(value)) {
        throw new TypeError("JSON objects must be plain objects");
      }
      return `{${Object.keys(value)
        .sort()
        .map((key) => {
          assertUnicodeScalarString(key);
          return `${JSON.stringify(key)}:${canonicalizeJson(value[key] as JsonValue)}`;
        })
        .join(",")}}`;
    default:
      throw new TypeError("Value is not valid JSON data");
  }
}

/** Returns a lowercase SHA-256 hex digest of UTF-8 text. */
export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Canonicalizes JSON and returns its lowercase SHA-256 digest. */
export function canonicalJsonSha256(value: JsonValue): string {
  return sha256Hex(canonicalizeJson(value));
}
