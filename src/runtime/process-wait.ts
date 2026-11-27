function exitCode(status: number): number {
  const signal = status & 0x7f;
  return signal === 0 ? (status >> 8) & 0xff : signal === 0x7f ? -1 : 128 + signal;
}

type WaitResult = { readonly id: number; readonly pid: number; readonly result: number; readonly status: number };
type PendingWait = {
  readonly id: number;
  readonly resolve: (value: number) => void;
  readonly reject: (error: unknown) => void;
  readonly observedExitCode: () => number | null;
};

type Waiter = {
  readonly worker: Worker;
  readonly pending: Map<number, PendingWait>;
  ready: boolean;
  retry: ReturnType<typeof setInterval> | undefined;
};

let waiter: Waiter | undefined;
let nextWaitId = 0;

function failWaiter(created: Waiter, error: unknown): void {
  if (waiter !== created) return;
  waiter = undefined;
  clearInterval(created.retry);
  for (const waiting of created.pending.values()) waiting.reject(error);
  created.pending.clear();
  created.worker.terminate();
}

function postWait(created: Waiter, pid: number): void {
  const waiting = created.pending.get(pid);
  if (!waiting) return;
  try {
    created.worker.postMessage({ kind: "wait", id: waiting.id, pid });
  } catch (error) {
    failWaiter(created, error);
  }
}

function processWaiter(): Waiter {
  if (waiter !== undefined) return waiter;
  const created: Waiter = {
    worker: new Worker(new URL("./process-wait-worker.ts", import.meta.url).href),
    pending: new Map(),
    ready: false,
    retry: undefined,
  };
  waiter = created;
  created.worker.onmessage = (event: MessageEvent<WaitResult | { readonly ready: true }>) => {
    if (waiter !== created) return;
    if ("ready" in event.data) {
      if (created.ready) return;
      created.ready = true;
      for (const pid of created.pending.keys()) {
        postWait(created, pid);
        if (waiter !== created) break;
      }
      return;
    }
    const waiting = created.pending.get(event.data.pid);
    try {
      created.worker.postMessage({ kind: "ack", id: event.data.id });
    } catch (error) {
      failWaiter(created, error);
      return;
    }
    // A replay from an earlier wait must never settle a reused PID.
    if (waiting === undefined || waiting.id !== event.data.id) return;
    created.pending.delete(event.data.pid);
    waiting.resolve(
      event.data.result === event.data.pid ? exitCode(event.data.status) : (waiting.observedExitCode() ?? -1),
    );
    if (created.pending.size === 0) {
      clearInterval(created.retry);
      created.retry = undefined;
      waiter = undefined;
      created.worker.terminate();
    }
  };
  created.worker.onerror = (event) => {
    failWaiter(created, event.error ?? new Error(event.message));
  };
  created.worker.onmessageerror = () => {
    failWaiter(created, new Error("child process waiter message could not be deserialized"));
  };
  return created;
}

/** Reaps direct Linux children on one shared worker without changing process-wide SIGCHLD behavior. */
export async function waitForChildProcess(
  pid: number,
  fallback: () => Promise<number>,
  observedExitCode: () => number | null,
): Promise<number> {
  if (process.platform !== "linux") return fallback();
  return await new Promise<number>((resolve, reject) => {
    const created = processWaiter();
    if (created.pending.has(pid)) {
      reject(new Error(`child process ${pid} is already being waited`));
      return;
    }
    created.pending.set(pid, { id: ++nextWaitId, resolve, reject, observedExitCode });
    // Bun 1.3.14 can lose worker messages even after readiness. Both sides
    // replay until acknowledged; only a real waitpid result settles a wait.
    created.retry ??= setInterval(() => {
      if (!created.ready) return;
      for (const pendingPid of created.pending.keys()) {
        postWait(created, pendingPid);
        if (waiter !== created) break;
      }
    }, 10);
    if (created.ready) postWait(created, pid);
  }).catch((error) => observedExitCode() ?? Promise.reject(error));
}
