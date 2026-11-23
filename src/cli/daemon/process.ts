import { ConfigError } from "../../config/load.js";

export function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) throw new ConfigError(`${name} must be set`);
  return value;
}

export function nonNegativeIntegerFromEnvironment(name: string, defaultValue: number): number {
  const value = process.env[name];
  if (value === undefined) return defaultValue;
  if (!/^(?:0|[1-9][0-9]*)$/.test(value)) throw new ConfigError(`${name} must be a non-negative integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new ConfigError(`${name} must be a non-negative integer`);
  return parsed;
}

export function boundedIntervalFromEnvironment(name: string, defaultValue: number, minimum: number): number {
  const value = nonNegativeIntegerFromEnvironment(name, defaultValue);
  if (value < minimum) throw new ConfigError(`${name} must be at least ${minimum} milliseconds`);
  return value;
}

export function boundedPositiveIntegerFromEnvironment(name: string, defaultValue: number, maximum: number): number {
  const value = process.env[name];
  if (value === undefined) return defaultValue;
  const message = `${name} must be an integer between 1 and ${maximum}`;
  if (!/^[1-9][0-9]*$/.test(value)) throw new ConfigError(message);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > maximum) throw new ConfigError(message);
  return parsed;
}

export function portFromEnvironment(name: string, defaultValue: number): number {
  return boundedPositiveIntegerFromEnvironment(name, defaultValue, 65_535);
}

export function registerProcessShutdown(): { signal: AbortSignal; wait: Promise<void>; dispose(): void } {
  const controller = new AbortController();
  let resolve!: () => void;
  const wait = new Promise<void>((done) => {
    resolve = done;
  });
  const stop = (): void => {
    controller.abort();
    resolve();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  return {
    signal: controller.signal,
    wait,
    dispose() {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    },
  };
}
