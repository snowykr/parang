import { ProviderOutputValidationError } from "./types.js";
import type {
  AttemptOptions,
  AttemptRecord,
  Clock,
  ProviderAdapter,
  ProviderAdapterMap,
  ProviderCredential,
  ProviderCredentials,
  ProviderFailure,
  ProviderRequest,
  ProviderResponse,
  RouteAttemptOutcome,
  RouteConfig,
} from "./types.js";

export const DEFAULT_TIMEOUT_MS = 600_000;
export const MAX_TIMEOUT_MS = 600_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
export const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
export const DEFAULT_RETRY_DELAY_MS = 1_000;
export const MAX_RETRY_DELAY_MS = 60_000;

const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function bounded(value: number | undefined, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(Math.floor(value), maximum);
}

function failureFromException(error: unknown): ProviderFailure {
  if (error instanceof DOMException && error.name === "AbortError") return { kind: "cancelled" };
  return { kind: "transient" };
}

async function invokeBounded(
  adapter: ProviderAdapter,
  request: ProviderRequest,
  credential: ProviderCredential,
  externalSignal: AbortSignal | undefined,
  timeoutMs: number,
  clock: Clock,
  operation: (request: ProviderRequest, credential: ProviderCredential) => Promise<ProviderResponse> = adapter.invoke.bind(adapter),
): Promise<ProviderResponse> {
  const controller = new AbortController();
  let resolveAbort: ((response: ProviderResponse) => void) | undefined;
  const aborted = new Promise<ProviderResponse>((resolve) => {
    resolveAbort = resolve;
  });
  const cancel = () => {
    controller.abort(externalSignal?.reason);
    resolveAbort?.({ kind: "cancelled" });
  };
  if (externalSignal?.aborted === true) cancel();
  else externalSignal?.addEventListener("abort", cancel, { once: true });
  const timer = clock.setTimeout(() => {
    controller.abort();
    resolveAbort?.({ kind: "timeout" });
  }, timeoutMs);

  try {
    const invoked = operation({ ...request, signal: controller.signal }, credential)
      .catch((error: unknown) => failureFromException(error));
    return await Promise.race([invoked, aborted]);
  } finally {
    clock.clearTimeout(timer);
    externalSignal?.removeEventListener("abort", cancel);
  }
}
function retryDelay(response: ProviderFailure): number {
  return Math.min(MAX_RETRY_DELAY_MS, response.retryAfterMs ?? DEFAULT_RETRY_DELAY_MS);
}

function waitForRetry(signal: AbortSignal | undefined, delayMs: number, clock: Clock): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = clock.setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve(true);
    }, delayMs);
    const abort = () => {
      clock.clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function adapterFor(adapters: ProviderAdapterMap, providerId: keyof ProviderAdapterMap) {
  return adapters[providerId];
}

/**
 * Executes a route serially. A stale run is cancelled before every call and
 * after every response, so late output cannot become review evidence.
 */
export async function attemptRoute<T = string>(
  route: RouteConfig,
  adapters: ProviderAdapterMap,
  credentials: ProviderCredentials,
  prompt: string,
  options: AttemptOptions<T>,
): Promise<RouteAttemptOutcome<T>> {
  const timeoutMs = bounded(options.timeoutMs, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
  const maxOutputBytes = bounded(options.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, MAX_OUTPUT_BYTES);
  const clock = options.clock ?? systemClock;
  const attempts: AttemptRecord[] = [];

  for (const target of [route.primary, ...route.fallbacks]) {
    if (!await options.isCurrent() || options.signal?.aborted === true) return { kind: "cancelled", attempts };
    const credential = credentials[target.providerId];
    if (credential === undefined) {
      attempts.push({ providerId: target.providerId, model: target.model, retry: 0, outcome: "auth" });
      continue;
    }

    for (const retry of [0, 1] as const) {
      if (!await options.isCurrent() || options.signal?.aborted) return { kind: "cancelled", attempts };
      const adapter = adapterFor(adapters, target.providerId);
      const tool = options.toolFactory?.();
      const response = await invokeBounded(
        adapter,
        {
          routeId: route.routeId,
          model: target.model,
          reasoning: target.reasoning,
          prompt,
          signal: new AbortController().signal,
          maxOutputBytes,
          ...(tool === undefined ? {} : { tool }),
          ...(options.outputBinding === undefined ? {} : { outputBinding: options.outputBinding }),
        },
        credential,
        options.signal,
        timeoutMs,
        clock,
      );
      if (!await options.isCurrent() || response.kind === "cancelled") return { kind: "cancelled", attempts };
      if (response.kind === "success") {
        try {
          const output = options.outputValidator === undefined
            ? response.output as T
            : options.outputValidator(response.output);
          return { kind: "success", output, providerId: target.providerId, model: target.model, attempts, ...(tool === undefined ? {} : { acceptedTool: tool }) };
        } catch (error) {
          if (!(error instanceof ProviderOutputValidationError)) throw error;
          attempts.push({ providerId: target.providerId, model: target.model, retry, outcome: "schema" });
          if (!error.repairable || target.providerId !== "codex_oauth" || adapter.repair === undefined) break;
          if (!await options.isCurrent() || options.signal?.aborted) return { kind: "cancelled", attempts };
          const repaired = await invokeBounded(
            adapter,
            { routeId: route.routeId, model: target.model, reasoning: target.reasoning, prompt, signal: new AbortController().signal, maxOutputBytes, ...(tool === undefined ? {} : { tool }), ...(options.outputBinding === undefined ? {} : { outputBinding: options.outputBinding }) },
            credential,
            options.signal,
            timeoutMs,
            clock,
            (repairRequest, repairCredential) => adapter.repair!(repairRequest, repairCredential, response),
          );
          if (!await options.isCurrent() || repaired.kind === "cancelled") return { kind: "cancelled", attempts };
          if (repaired.kind === "success") {
            try {
              const output = options.outputValidator === undefined ? repaired.output as T : options.outputValidator(repaired.output);
              return { kind: "success", output, providerId: target.providerId, model: target.model, attempts, ...(tool === undefined ? {} : { acceptedTool: tool }) };
            } catch (error) {
              if (!(error instanceof ProviderOutputValidationError)) throw error;
              attempts.push({
                providerId: target.providerId,
                model: target.model,
                retry,
                outcome: "schema",
                repaired: true,
                diagnosticCode: "corrected_envelope_validation_rejected",
              });
            }
          } else attempts.push({
            providerId: target.providerId,
            model: target.model,
            retry,
            outcome: repaired.kind,
            repaired: true,
            ...(repaired.diagnosticCode === undefined ? {} : { diagnosticCode: repaired.diagnosticCode }),
          });
          break;
        }
      }
      attempts.push({
        providerId: target.providerId,
        model: target.model,
        retry,
        outcome: response.kind,
        ...(response.diagnosticCode === undefined ? {} : { diagnosticCode: response.diagnosticCode }),
      });
      if (response.kind !== "transient" && response.kind !== "timeout") break;
      if (retry === 0 && !await waitForRetry(options.signal, retryDelay(response), clock)) return { kind: "cancelled", attempts };
    }
  }
  return { kind: "exhausted", attempts };
}
