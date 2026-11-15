export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFields = Readonly<Record<string, unknown>>;

export interface LogEntry {
  readonly timestamp: string;
  readonly level: LogLevel;
  readonly message: string;
  readonly fields?: LogFields;
}

export interface LogSink {
  write(entry: string): void;
}

const SECRET_KEY = /(?:token|secret|password|authorization|api[_-]?key|webhook)/i;
const SECRET_VALUE = /\b(?:Bearer\s+)?(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]+)\b/gi;
const redact = (value: unknown, key?: string): unknown => {
  if (key !== undefined && SECRET_KEY.test(key)) return "[REDACTED]";
  if (Array.isArray(value)) return value.map((item) => redact(item));
  if (value instanceof Error) return { name: value.name, message: value.message.replace(SECRET_VALUE, "[REDACTED]") };
  if (typeof value === "object" && value !== null)
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, redact(item, name)]));
  return typeof value === "string" ? value.replace(SECRET_VALUE, "[REDACTED]") : value;
};

export class StructuredLogger {
  constructor(
    private readonly sink: LogSink = { write: (entry) => console.error(entry) },
    private readonly clock: () => Date = () => new Date(),
    private readonly bindings: LogFields = {},
  ) {}
  child(bindings: LogFields): StructuredLogger {
    return new StructuredLogger(this.sink, this.clock, { ...this.bindings, ...bindings });
  }
  debug(message: string, fields?: LogFields): void {
    this.log("debug", message, fields);
  }
  info(message: string, fields?: LogFields): void {
    this.log("info", message, fields);
  }
  warn(message: string, fields?: LogFields): void {
    this.log("warn", message, fields);
  }
  error(message: string, fields?: LogFields): void {
    this.log("error", message, fields);
  }
  log(level: LogLevel, message: string, fields?: LogFields): void {
    const rawFields = { ...this.bindings, ...(fields ?? {}) };
    const entry: LogEntry =
      Object.keys(rawFields).length === 0
        ? { timestamp: this.clock().toISOString(), level, message }
        : { timestamp: this.clock().toISOString(), level, message, fields: redact(rawFields) as LogFields };
    this.sink.write(`${JSON.stringify(entry)}\n`);
  }
}

/** Returns the throw site of an error without exposing its message, which may carry credentials or payload text.
 * The message is embedded verbatim in the stack header, so the header is stripped before any frame is read;
 * a message containing newlines and frame-like text can never be mistaken for the throw site. */
export function errorLocation(error: unknown): string | undefined {
  if (!(error instanceof Error) || typeof error.stack !== "string") return undefined;
  const message = typeof error.message === "string" ? error.message : "";
  const header = message.length === 0 ? error.name : `${error.name}: ${message}`;
  if (!error.stack.startsWith(header)) return undefined;
  const frame = error.stack
    .slice(header.length)
    .split("\n")
    .find((line) => /^\s+at\s+\S.*:\d+:\d+\)?$/.test(line));
  return frame?.trim().replace(/^at\s+/, "");
}

export const redactLogFields = (fields: LogFields): LogFields => redact(fields) as LogFields;
