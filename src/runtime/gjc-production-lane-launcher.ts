import { close, read, write } from "node:fs";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import { createGjcReviewBrokerHost, GjcReviewBrokerProtocolError, parseGjcLaneFailureDiagnostics, sanitizeBrokerText, type GjcLaneFailureDiagnostics } from "../providers/gjc-review-broker-protocol.js";
import { GjcReviewSandboxLifecycleError, runGjcReviewSandbox } from "../providers/gjc-review-sandbox.js";
import { GjcLaneReadBroker } from "./gjc-lane-broker.js";
import type { GjcLaneLauncher } from "./gjc-review-controller.js";
import { sha256Hex, type JsonValue } from "../contracts/canonical.js";
import { parseControllerLaneResultV1 } from "../../contracts/review-controller-v1/schemas.js";
import { composeGjcLaneUserPrompt, GJC_LANE_SYSTEM_PROMPT } from "./gjc-lane-prompt.js";
import type { ControlPlaneMetrics } from "../observability/metrics.js";

/** Host-only model authority. Implementations own the resolved preset, registry and credentials. */
export interface GjcHostModelTransport {
  readonly preset: string;
  stream(request: Readonly<{
    allocationId: string; generation: string; snapshotDigest: string;
    protocolSessionId: string; protocolTaskId: string; requestId: number;
    context: JsonValue; maxTokens: number; signal: AbortSignal;
  }>): AsyncIterable<JsonValue>;
}

const readAsync = promisify(read);
const writeAsync = promisify(write);
const closeAsync = promisify(close);
const LANE_TEARDOWN_GRACE_MS = 100;

export function sanitizeHostModelEvent(value: unknown, path = "event"): JsonValue {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") return sanitizeBrokerText(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new GjcReviewBrokerProtocolError("json_invalid", `${path} contains a non-finite number`);
    return value;
  }
  if (Array.isArray(value)) return value.map((item, index) => item === undefined ? null : sanitizeHostModelEvent(item, `${path}[${index}]`));
  if (typeof value !== "object" || value === null) throw new GjcReviewBrokerProtocolError("json_invalid", `${path} is not JSON data`);
  const output: Record<string, JsonValue> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const safeKey = sanitizeBrokerText(key);
    if (safeKey === "provenance" || child === undefined) continue;
    if (Object.hasOwn(output, safeKey)) throw new GjcReviewBrokerProtocolError("json_invalid", `${path} contains colliding object keys after text sanitization`);
    output[safeKey] = sanitizeHostModelEvent(child, `${path}.${safeKey}`);
  }
  return output;
}

export class GjcProductionLaneTimeoutError extends Error {
  readonly kind = "timeout" as const;

  constructor(readonly timeoutMs: number) {
    super(`Production lane timed out after ${timeoutMs}ms`);
    this.name = "GjcProductionLaneTimeoutError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** A worker-reported terminal diagnostic survives sandbox teardown ordering. */
export class GjcLaneFailureError extends Error {
  readonly kind = "lane_failure" as const;
  constructor(readonly diagnostics: GjcLaneFailureDiagnostics, message: string) {
    const root = diagnostics.rootError ?? message;
    super(`isolated lane failed [${diagnostics.category}]: ${root}${diagnostics.rootCause === undefined ? "" : `; cause=${diagnostics.rootCause}`}`);
    this.name = "GjcLaneFailureError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Host-owned lane launcher. It never executes a lane outside bwrap/seccomp/FD-3. */
export function createProductionLaneLauncher(input: {
  readonly bwrapPath: string;
  readonly workerPath: string;
  readonly modelTransport: GjcHostModelTransport;
  readonly laneTimeoutMs: number;
  readonly metrics?: ControlPlaneMetrics;
  readonly onWorkerStarted?: (pid: number) => void;
  readonly onWorkerExited?: (pid: number) => void;
}): GjcLaneLauncher {
  return async ({ allocationId, lane, task, preset, attempt = 1, protocolSessionNonce, protocolLaneNonce, snapshot, signal, onAgentRunStarted }) => {
    const laneAborter = new AbortController();
    const laneSignal = signal === undefined ? laneAborter.signal : AbortSignal.any([laneAborter.signal, signal]);
    let timedOut = false;
    let timeoutReject: ((error: Error) => void) | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timeoutReject = reject;
    });
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      laneAborter.abort();
      timeoutReject?.(new GjcProductionLaneTimeoutError(input.laneTimeoutMs));
    }, input.laneTimeoutMs);
    let workerPid: number | undefined;
    let terminal: { readonly protocolSessionId: string; readonly protocolTaskId: string; readonly sdkSessionId: string; readonly sdkTaskId: string; readonly result: unknown } | undefined;
    let laneFailure: GjcLaneFailureError | undefined;
    let hostCoverage: ReturnType<GjcLaneReadBroker["coverageProof"]> | undefined;
    try {
      input.metrics?.sandbox("started");
      const sandbox = runGjcReviewSandbox({
        bwrapPath: input.bwrapPath,
        runtimePaths: [process.execPath, dirname(dirname(resolve(input.workerPath))), resolve("node_modules"), "/usr", "/bin", "/lib", "/lib64"],
        ipcFd: 3,
        signal: laneSignal,
        launcher: [process.execPath, resolve(input.workerPath), allocationId, lane, preset, task, protocolSessionNonce, protocolLaneNonce, snapshot.digest, snapshot.generation],
        brokerLifecycle: async (child) => {
          workerPid = child.pid;
          input.onWorkerStarted?.(child.pid);
          const brokerFd = child.stdio[3];
          if (typeof brokerFd !== "number") throw new Error("sandbox did not expose mandatory FD-3 broker");
          let brokerClosed = false;
          const closeBroker = () => {
            if (brokerClosed) return;
            brokerClosed = true;
            void closeAsync(brokerFd).catch(() => undefined);
            child.kill();
          };
          laneSignal.addEventListener("abort", closeBroker, { once: true });
          const retryBrokerIo = async <T>(operation: () => Promise<T>): Promise<T> => {
            for (;;) {
              if (laneSignal.aborted) throw laneSignal.reason ?? new Error("lane broker aborted");
              try {
                return await operation();
              } catch (error) {
                if (!(error instanceof Error) || !("code" in error) || error.code !== "EAGAIN") throw error;
                await new Promise<void>((resolve) => setTimeout(resolve, 1));
              }
            }
          };
          const readFrame = async (): Promise<Uint8Array | undefined> => {
            if (laneSignal.aborted) throw laneSignal.reason ?? new Error("lane broker aborted");
            const header = Buffer.alloc(4);
            const { bytesRead: initial } = await retryBrokerIo(() => readAsync(brokerFd, header, 0, 4, null));
            if (initial === 0) return undefined;
            for (let offset = initial; offset < header.length;) {
              const { bytesRead: count } = await retryBrokerIo(() => readAsync(brokerFd, header, offset, header.length - offset, null));
              if (count <= 0) throw new Error("broker received truncated frame header");
              offset += count;
            }
            const size = header.readUInt32BE(0);
            if (size > 8 * 1024 * 1024) throw new Error("broker received oversized frame");
            const frame = Buffer.alloc(4 + size);
            header.copy(frame);
            for (let offset = 4; offset < frame.length;) {
              const { bytesRead: count } = await retryBrokerIo(() => readAsync(brokerFd, frame, offset, frame.length - offset, null));
              if (count <= 0) throw new Error("broker received truncated frame");
              offset += count;
            }
            return frame;
          };
          const writeFrame = async (frame: Uint8Array): Promise<void> => {
            for (let offset = 0; offset < frame.byteLength;) {
              const { bytesWritten: count } = await retryBrokerIo(() => writeAsync(brokerFd, frame, offset, frame.byteLength - offset, null));
              if (count <= 0) throw new Error("worker closed broker while writing frame");
              offset += count;
            }
          };
          const user = composeGjcLaneUserPrompt(task);
          const host = createGjcReviewBrokerHost({ role: lane, system: GJC_LANE_SYSTEM_PROMPT, user, authorityBinding: { allocationId, generation: snapshot.generation, snapshotDigest: snapshot.digest } });
          await writeFrame(host.challengeFrame);
          const response = await readFrame();
          if (!response) throw new Error("worker closed broker before challenge response");
          host.acceptChallengeResponse(response);
          const init = await readFrame();
          if (!init) throw new Error("worker closed broker before session init");
          const handshake = host.acceptSessionInit(init);
          await writeFrame(handshake.readyFrame);
          const facts = new GjcLaneReadBroker({ id: allocationId, controllerSessionId: allocationId, generation: snapshot.generation, lane, attempt, retryPermitted: attempt > 1, admittedAt: new Date(), protocolLaneNonce, protocolSessionNonce }, snapshot);
          let agentRunStarted = false;
          let sdkSessionId: string | undefined;
          let sdkTaskId: string | undefined;
          const modelRequests = new Set<number>();
          const modelAborters = new Map<number, AbortController>();
          laneSignal.addEventListener("abort", () => {
            for (const aborter of modelAborters.values()) aborter.abort();
          }, { once: true });
          let modelEventBytes = 0;
          let modelEvents = 0;
          for (;;) {
            const frame = await readFrame();
            if (!frame) {
              if (terminal) return;
              throw new Error("worker closed broker before a terminal lane frame");
            }
            const message = handshake.lease.receiveFrame(frame);
            const request = message.payload as Record<string, unknown>;
            if (terminal) throw new Error("worker sent a frame after its terminal lane frame");
            if (request.type === "identity_start") {
              if (agentRunStarted || typeof request.sdkSessionId !== "string" || request.sdkSessionId.length === 0 ||
                typeof request.sdkTaskId !== "string" || request.sdkTaskId.length === 0) {
                throw new Error("worker reported an invalid or duplicate SDK identity start");
              }
              sdkSessionId = request.sdkSessionId;
              sdkTaskId = request.sdkTaskId;
              onAgentRunStarted(sdkSessionId, sdkTaskId);
              agentRunStarted = true;
              continue;
            }
            if (request.type === "lane_complete" || request.type === "lane_failed") {
              if (!agentRunStarted || terminal || request.protocolSessionId !== protocolSessionNonce || request.protocolTaskId !== protocolLaneNonce ||
                (request.type === "lane_complete" && (request.result === null || typeof request.result !== "object")) ||
                (request.type === "lane_failed" && (typeof request.error !== "string" || request.error.length === 0 || request.error.length > 1_000))) {
                throw new Error("broker received an invalid lane terminal frame");
              }
              if (request.type === "lane_failed") {
                const diagnostics = request.diagnostics === undefined
                  ? { category: "transport_error" as const, evidence: "worker supplied no structured lane diagnostics" }
                  : parseGjcLaneFailureDiagnostics(request.diagnostics);
                laneFailure = new GjcLaneFailureError(diagnostics, request.error as string);
                throw laneFailure;
              }
              hostCoverage = facts.coverageProof();
              terminal = { protocolSessionId: request.protocolSessionId, protocolTaskId: request.protocolTaskId, sdkSessionId: sdkSessionId!, sdkTaskId: sdkTaskId!, result: request.result };
              continue;
            }
            if (request.type === "model_cancel") {
              if (!agentRunStarted || request.allocationId !== allocationId || request.generation !== snapshot.generation || request.snapshotDigest !== snapshot.digest ||
                request.protocolSessionId !== protocolSessionNonce || request.protocolTaskId !== protocolLaneNonce ||
                !Number.isSafeInteger(request.requestId) || !modelRequests.has(request.requestId as number)) throw new Error("broker received a replayed or foreign model cancellation");
              modelAborters.get(request.requestId as number)?.abort();
              continue;
            }
            if (request.type === "model_request") {
              if (!agentRunStarted || input.modelTransport.preset !== preset ||
                request.allocationId !== allocationId || request.generation !== snapshot.generation || request.snapshotDigest !== snapshot.digest ||
                request.protocolSessionId !== protocolSessionNonce || request.protocolTaskId !== protocolLaneNonce ||
                !Number.isSafeInteger(request.requestId) || (request.requestId as number) < 0 || modelRequests.has(request.requestId as number) ||
                !Number.isSafeInteger(request.maxTokens) || (request.maxTokens as number) < 1 || (request.maxTokens as number) > 8_192 ||
                request.context === null || typeof request.context !== "object") throw new Error("broker received an invalid bound model request");
              if (modelRequests.size >= 32 || Buffer.byteLength(JSON.stringify(request.context)) > 2_000_000) throw new Error("broker model request budget exceeded");
              const requestId = request.requestId as number;
              const maxTokens = request.maxTokens as number;
              modelRequests.add(requestId);
              const aborter = new AbortController();
              modelAborters.set(requestId, aborter);
              try {
                for await (const event of input.modelTransport.stream({
                  allocationId, generation: snapshot.generation, snapshotDigest: snapshot.digest,
                  protocolSessionId: protocolSessionNonce, protocolTaskId: protocolLaneNonce,
                  requestId, context: request.context as JsonValue, maxTokens, signal: AbortSignal.any([laneSignal, aborter.signal]),
                })) {
                  const normalizedEvent = sanitizeHostModelEvent(event);
                  const eventJson = JSON.stringify(normalizedEvent);
                  if (eventJson === undefined) throw new GjcReviewBrokerProtocolError("json_invalid", "host model emitted a non-JSON event");
                  const eventBytes = Buffer.byteLength(eventJson);
                  modelEvents += 1;
                  modelEventBytes += eventBytes;
                  if (eventBytes > 1_000_000 || modelEvents > 10_000 || modelEventBytes > 16_000_000) {
                    throw new Error("host model event budget exceeded");
                  }
                  await writeFrame(handshake.lease.send({ type: "model_event", allocationId, generation: snapshot.generation, snapshotDigest: snapshot.digest,
                    protocolSessionId: protocolSessionNonce, protocolTaskId: protocolLaneNonce, requestId, event: normalizedEvent }));
                }
                input.metrics?.broker("model_success");
              } catch (error) {
                input.metrics?.broker("model_failure");
                throw error;
              } finally {
                modelAborters.delete(requestId);
              }
              continue;
            }
            if (!agentRunStarted || request.type !== "fact_read" || request.protocolSessionId !== protocolSessionNonce || request.protocolTaskId !== protocolLaneNonce ||
              request.allocationId !== allocationId || request.generation !== snapshot.generation || request.snapshotDigest !== snapshot.digest ||
              !Number.isSafeInteger(request.sequence) || typeof request.operation !== "string" ||
              (request.path !== undefined && typeof request.path !== "string") ||
              (request.offset !== undefined && (!Number.isSafeInteger(request.offset) || (request.offset as number) < 0)) ||
              (request.length !== undefined && (!Number.isSafeInteger(request.length) || (request.length as number) < 1 || (request.length as number) > 1_000_000))) throw new Error("broker received an invalid bound fact request");
            const sequence = request.sequence as number;
            try {
              await writeFrame(handshake.lease.send({ allocationId, generation: snapshot.generation, snapshotDigest: snapshot.digest, sequence, value: facts.read({ allocationId: allocationId as never, generation: snapshot.generation, snapshotDigest: snapshot.digest, sequence, operation: request.operation as never, ...(typeof request.path === "string" ? { path: request.path } : {}), ...(typeof request.offset === "number" ? { offset: request.offset } : {}), ...(typeof request.length === "number" ? { length: request.length } : {}) }) }));
              input.metrics?.broker("fact_success");
            } catch (error) {
              input.metrics?.broker("fact_failure");
              throw error;
            }
          }
        },
      });
      let result: Awaited<typeof sandbox>;
      try {
        result = await Promise.race([sandbox, timeout]);
      } catch (error) {
        if (timedOut) {
          await Promise.race([
            sandbox.catch(() => undefined),
            new Promise<void>((resolve) => setTimeout(resolve, LANE_TEARDOWN_GRACE_MS)),
          ]);
          throw new GjcProductionLaneTimeoutError(input.laneTimeoutMs);
        }
        if (laneFailure && error instanceof GjcReviewSandboxLifecycleError) {
          const evidence = `${laneFailure.diagnostics.evidence}; ${sanitizeBrokerText(error.message)}`.slice(0, 768);
          throw new GjcLaneFailureError({ ...laneFailure.diagnostics, evidence }, laneFailure.message);
        }
        throw error;
      }
      // The sandbox process has settled when runGjcReviewSandbox resolves.
      // Its PID is removed by the enclosing finally below.
      if (result.exitCode !== 0) {
        if (laneFailure) {
          const stderr = sanitizeBrokerText(result.stderr).slice(-384);
          const evidence = `${laneFailure.diagnostics.evidence}; workerExitCode=${result.exitCode}; stderr=${stderr}`.slice(0, 768);
          throw new GjcLaneFailureError({ ...laneFailure.diagnostics, evidence }, laneFailure.message);
        }
        throw new Error(`isolated lane worker failed: ${result.stderr}`);
      }
      if (!terminal) throw new Error("isolated lane worker returned no terminal lane artifact");
      const artifact = terminal.result as Record<string, unknown>;
      if (artifact.schemaVersion !== 1 || artifact.allocationId !== allocationId || artifact.generation !== snapshot.generation ||
        artifact.lane !== lane || artifact.snapshotDigest !== snapshot.digest || !["COMPLETE", "INCONCLUSIVE", "FAILED", "CANCELLED"].includes(artifact.status as string) ||
        typeof artifact.output !== "string" || artifact.output.length === 0 || artifact.output.length > 16_000 || artifact.output.trim() !== artifact.output ||
        typeof artifact.outputDigest !== "string" || !/^[0-9a-f]{64}$/.test(artifact.outputDigest) ||
        typeof artifact.coverage !== "string" || artifact.coverage.length === 0 || artifact.coverage.length > 1_000 ||
        !Array.isArray(artifact.findings) || !Array.isArray(artifact.limitations) ||
        artifact.findings.length > 25 || artifact.limitations.length > 25 ||
        artifact.findings.some((finding) => finding === null || typeof finding !== "object" ||
          !["P0", "P1", "P2", "P3"].includes((finding as Record<string, unknown>).priority as string) ||
          typeof (finding as Record<string, unknown>).text !== "string" || ((finding as Record<string, unknown>).text as string).length > 2_000) ||
        artifact.limitations.some((limitation) => typeof limitation !== "string" || limitation.length > 1_000)) {
        throw new Error("isolated lane worker returned an invalid closed result artifact");
      }
      if (sha256Hex(artifact.output as string) !== artifact.outputDigest) {
        throw new Error("isolated lane worker returned an artifact with a mismatched output digest");
      }
      if (terminal.protocolSessionId !== protocolSessionNonce || terminal.protocolTaskId !== protocolLaneNonce) {
        throw new Error("isolated lane worker returned an unreserved protocol authority nonce");
      }
      if (!hostCoverage) throw new Error("isolated lane worker returned no host coverage proof");
      if (artifact.status === "COMPLETE" && !hostCoverage.complete) {
        artifact.status = "INCONCLUSIVE";
        const limitation = "Host evidence coverage is incomplete; manifest, PR metadata, CI summary, and the full diff must be read.";
        artifact.limitations = [...artifact.limitations as unknown[], limitation].slice(-25);
      }
      input.metrics?.sandbox("exited");
      return {
        protocolSessionNonce: terminal.protocolSessionId,
        protocolLaneNonce: terminal.protocolTaskId,
        sdkSessionId: terminal.sdkSessionId,
        sdkTaskId: terminal.sdkTaskId,
        result: parseControllerLaneResultV1(terminal.result),
        coverageProof: hostCoverage,
      };
    } catch (error) {
      input.metrics?.sandbox(signal?.aborted ? "cancelled" : "fault");
      throw error;
    } finally {
      clearTimeout(timeoutTimer);
      if (workerPid !== undefined) input.onWorkerExited?.(workerPid);
    }
  };
}
