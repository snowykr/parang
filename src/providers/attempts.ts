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
  ProviderTool,
  ProviderInvocationLease,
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
export const MAX_ROUTE_TOOL_CALLS = 192;
export const MAX_ROUTE_TOOL_REQUEST_BYTES = 1_048_576;
export const MAX_ROUTE_RAW_READ_BYTES = 16_777_216;
export const MAX_ROUTE_TOOL_RESULT_BYTES = 25_165_824;
export const MAX_PROVIDER_BODY_BYTES = 33_554_432;
export const MAX_ROUTE_TRANSMITTED_BODY_BYTES = 536_870_912;
export const MAX_ROUTE_FETCHES = 256;

interface InvocationLease extends ProviderInvocationLease {
  readonly acceptedTool?: ProviderTool;
}
function isNonNegativeSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function canAccumulate(total: number, increment: number, maximum: number): boolean {
  return isNonNegativeSafeInteger(increment)
    && Number.isSafeInteger(total + increment)
    && total + increment <= maximum;
}


class RouteLedger {
  private activeGeneration: number | undefined;
  private nextGeneration = 0;
  private toolCalls = 0;
  private toolRequestBytes = 0;
  private rawReadBytes = 0;
  private toolResultBytes = 0;
  private transmittedBodyBytes = 0;
  private fetches = 0;

  issue(rawTool: ProviderTool | undefined): InvocationLease {
    const generation = ++this.nextGeneration;
    this.activeGeneration = generation;
    const isActive = () => this.activeGeneration === generation;
    const close = () => {
      if (isActive()) this.activeGeneration = undefined;
    };
    const tool = rawTool === undefined ? undefined : {
      name: rawTool.name,
      call(request: import("../review/bundle-tool.js").BundleToolRequestV1): object {
        if (!isActive()) throw new DOMException("Provider invocation is closed", "AbortError");
        return rawTool.call(request);
      },
      transcript: () => rawTool.transcript(),
      transcriptDigest: () => rawTool.transcriptDigest(),
    } satisfies ProviderTool;
    return {
      generation,
      ...(tool === undefined ? {} : { tool }),
      ...(rawTool === undefined ? {} : { acceptedTool: rawTool }),
      isActive,
      close,
      reserveToolBudget: (calls, bytes) => {
        if (!isActive()
          || !isNonNegativeSafeInteger(calls)
          || !canAccumulate(this.toolCalls, calls, MAX_ROUTE_TOOL_CALLS)
          || !canAccumulate(this.toolRequestBytes, bytes, MAX_ROUTE_TOOL_REQUEST_BYTES)) return false;
        this.toolCalls += calls;
        this.toolRequestBytes += bytes;
        return true;
      },
      reserveRawReadBytes: (bytes) => {
        if (!isActive() || !isNonNegativeSafeInteger(bytes) || this.rawReadBytes + bytes > MAX_ROUTE_RAW_READ_BYTES) return false;
        this.rawReadBytes += bytes;
        return true;
      },
      reserveToolResultBytes: (bytes) => {
        if (!isActive() || !isNonNegativeSafeInteger(bytes) || this.toolResultBytes + bytes > MAX_ROUTE_TOOL_RESULT_BYTES) return false;
        this.toolResultBytes += bytes;
        return true;
      },
      reserveFetch: (bodyBytes) => {
        if (!isActive() || !isNonNegativeSafeInteger(bodyBytes) || bodyBytes > MAX_PROVIDER_BODY_BYTES
          || this.fetches + 1 > MAX_ROUTE_FETCHES
          || this.transmittedBodyBytes + bodyBytes > MAX_ROUTE_TRANSMITTED_BODY_BYTES) return false;
        this.fetches++;
        this.transmittedBodyBytes += bodyBytes;
        return true;
      },
    };
  }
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
    request.invocation?.close();
    controller.abort(externalSignal?.reason);
    resolveAbort?.({ kind: "cancelled" });
  };
  if (externalSignal?.aborted === true) cancel();
  else externalSignal?.addEventListener("abort", cancel, { once: true });
  const timer = clock.setTimeout(() => {
    request.invocation?.close();
    resolveAbort?.({ kind: "timeout" });
    controller.abort();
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
  const ledger = new RouteLedger();
  const requestFor = (target: RouteConfig["primary"], lease: InvocationLease): ProviderRequest => ({
    routeId: route.routeId,
    model: target.model,
    reasoning: target.reasoning,
    prompt,
    signal: new AbortController().signal,
    maxOutputBytes,
    ...(lease.tool === undefined ? {} : { tool: lease.tool }),
    invocation: lease,
    ...(options.outputBinding === undefined ? {} : { outputBinding: options.outputBinding }),
  });

  for (const target of [route.primary, ...route.fallbacks]) {
    if (!await options.isCurrent() || options.signal?.aborted) return { kind: "cancelled", attempts };
    const credential = credentials[target.providerId];
    if (credential === undefined) {
      attempts.push({ providerId: target.providerId, model: target.model, retry: 0, outcome: "auth" });
      continue;
    }
    const adapter = adapterFor(adapters, target.providerId);
    for (const retry of [0, 1] as const) {
      if (!await options.isCurrent() || options.signal?.aborted) return { kind: "cancelled", attempts };
      const lease = ledger.issue(options.toolFactory?.());
      const request = requestFor(target, lease);
      const response = await invokeBounded(adapter, request, credential, options.signal, timeoutMs, clock);
      if (!await options.isCurrent() || options.signal?.aborted || response.kind === "cancelled") {
        lease.close();
        return { kind: "cancelled", attempts };
      }
      if (response.kind === "success") {
        try {
          const output = options.outputValidator === undefined ? response.output as T : options.outputValidator(response.output);
          if (!lease.isActive()) return { kind: "cancelled", attempts };
          lease.close();
          return { kind: "success", output, providerId: target.providerId, model: target.model, attempts, ...(lease.acceptedTool === undefined ? {} : { acceptedTool: lease.acceptedTool }) };
        } catch (error) {
          lease.close();
          if (!(error instanceof ProviderOutputValidationError)) throw error;
          attempts.push({ providerId: target.providerId, model: target.model, retry, outcome: "schema" });
          if (!error.repairable || target.providerId !== "codex_oauth" || adapter.repair === undefined) break;
          if (!await options.isCurrent() || options.signal?.aborted) return { kind: "cancelled", attempts };
          const repairLease = ledger.issue(options.toolFactory?.());
          const repaired = await invokeBounded(
            adapter,
            requestFor(target, repairLease),
            credential,
            options.signal,
            timeoutMs,
            clock,
            (repairRequest, repairCredential) => adapter.repair!(repairRequest, repairCredential, response),
          );
          if (!await options.isCurrent() || options.signal?.aborted || repaired.kind === "cancelled") {
            repairLease.close();
            return { kind: "cancelled", attempts };
          }
          if (repaired.kind === "success") {
            try {
              const output = options.outputValidator === undefined ? repaired.output as T : options.outputValidator(repaired.output);
              if (!repairLease.isActive()) return { kind: "cancelled", attempts };
              repairLease.close();
              return { kind: "success", output, providerId: target.providerId, model: target.model, attempts, ...(repairLease.acceptedTool === undefined ? {} : { acceptedTool: repairLease.acceptedTool }) };
            } catch (error) {
              repairLease.close();
              if (!(error instanceof ProviderOutputValidationError)) throw error;
              attempts.push({ providerId: target.providerId, model: target.model, retry, outcome: "schema", repaired: true, diagnosticCode: "corrected_envelope_validation_rejected" });
            }
          } else {
            repairLease.close();
            attempts.push({ providerId: target.providerId, model: target.model, retry, outcome: repaired.kind, repaired: true, ...(repaired.diagnosticCode === undefined ? {} : { diagnosticCode: repaired.diagnosticCode }) });
            if (repaired.diagnosticCode === "route_budget_exhausted") return { kind: "exhausted", attempts };
          }
          break;
        }
      }
      lease.close();
      attempts.push({ providerId: target.providerId, model: target.model, retry, outcome: response.kind, ...(response.diagnosticCode === undefined ? {} : { diagnosticCode: response.diagnosticCode }) });
      if (response.diagnosticCode === "route_budget_exhausted") return { kind: "exhausted", attempts };
      if (response.kind !== "transient" && response.kind !== "timeout") break;
      if (retry === 0 && !await waitForRetry(options.signal, retryDelay(response), clock)) return { kind: "cancelled", attempts };
    }
  }
  return { kind: "exhausted", attempts };
}
