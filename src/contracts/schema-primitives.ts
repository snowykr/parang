declare const brand: unique symbol;
type Brand<T, Name extends string> = T & { readonly [brand]: Name };

export type Uuid = Brand<string, "Uuid">;
export type Hex = Brand<string, "Hex">;
export type Timestamp = Brand<string, "Timestamp">;
export type BoundedText<Maximum extends number = number> = Brand<string, `BoundedText:${Maximum}`>;
export type ToolErrorCode = Brand<string, "ToolErrorCode">;
export type Parser<T> = (value: unknown) => T;

function invalid(path: string, message: string): never { throw new TypeError(`${path}: ${message}`); }
function object(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalid(path, "must be an object");
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid(path, "must be a plain object");
  return value as Record<string, unknown>;
}
export function parseClosedObject(value: unknown, path: string, allowed: readonly string[]): Record<string, unknown> {
  const result = object(value, path);
  for (const key of Object.keys(result)) if (!allowed.includes(key)) invalid(path, `contains unknown field ${key}`);
  return result;
}
export function requiredField(source: Record<string, unknown>, key: string, path: string): unknown {
  if (!Object.hasOwn(source, key)) invalid(path, `is missing required field ${key}`);
  return source[key];
}
export function parseString(value: unknown, path: string): string { if (typeof value !== "string") invalid(path, "must be a string"); return value; }
export function parseInteger(value: unknown, path: string, minimum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) invalid(path, `must be a safe integer >= ${minimum}`);
  return value;
}
export function parseArray<T>(value: unknown, path: string, parse: Parser<T>): readonly T[] {
  if (!Array.isArray(value)) invalid(path, "must be an array");
  return value.map((item, index) => parseAt(parse, item, `${path}[${index}]`));
}
function parseAt<T>(parse: Parser<T>, value: unknown, path: string): T {
  try { return parse(value); } catch (error) { if (error instanceof TypeError) throw new TypeError(`${path}: ${error.message}`); throw error; }
}
export function parseUuid(value: unknown): Uuid {
  const text = parseString(value, "uuid");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(text)) invalid("uuid", "must be an RFC 4122 UUID");
  return text.toLowerCase() as Uuid;
}
export function parseHex(value: unknown, minimumLength = 1, maximumLength = Number.MAX_SAFE_INTEGER): Hex {
  const text = parseString(value, "hex");
  if (!Number.isSafeInteger(minimumLength) || !Number.isSafeInteger(maximumLength) || minimumLength < 1 || maximumLength < minimumLength) throw new RangeError("hex bounds must be positive safe integers");
  if (text.length < minimumLength || text.length > maximumLength || text.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(text)) invalid("hex", `must contain an even number of hexadecimal characters between ${minimumLength} and ${maximumLength}`);
  return text.toLowerCase() as Hex;
}
export function parseTimestamp(value: unknown): Timestamp {
  const text = parseString(value, "timestamp");
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(text) || Number.isNaN(Date.parse(text)) || new Date(text).toISOString() !== text) invalid("timestamp", "must be a canonical ISO-8601 UTC timestamp");
  return text as Timestamp;
}
export function parseBoundedText<Maximum extends number>(value: unknown, maximumLength: Maximum, minimumLength = 1): BoundedText<Maximum> {
  const text = parseString(value, "text");
  if (!Number.isSafeInteger(maximumLength) || !Number.isSafeInteger(minimumLength) || minimumLength < 0 || maximumLength < minimumLength) throw new RangeError("text bounds must be non-negative safe integers");
  if (text.includes("\0") || /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF]))|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text) || text.length < minimumLength || text.length > maximumLength) invalid("text", `must be ${minimumLength}-${maximumLength} Unicode code units, contain no NUL, and contain no lone surrogates`);
  return text as BoundedText<Maximum>;
}
