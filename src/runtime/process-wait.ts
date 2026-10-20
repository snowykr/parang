function exitCode(status: number): number {
  const signal = status & 0x7f;
  return signal === 0 ? (status >> 8) & 0xff : signal === 0x7f ? -1 : 128 + signal;
}

type WaitResult = { readonly pid: number; readonly result: number; readonly status: number };
type PendingWait = {
  readonly resolve: (value: number) => void;
  readonly reject: (error: unknown) => void;
  readonly observedExitCode: () => number | null;
};

type Waiter = {
  readonly worker: Worker;
  readonly pending: Map<number, PendingWait>;
  ready: boolean;
};

let waiter: Waiter | undefined;

function failWaiter(created: Waiter, error: unknown): void {
  if (waiter !== created) return;
  waiter = undefined;
  for (const waiting of created.pending.values()) waiting.reject(error);
  created.pending.clear();
  created.worker.terminate();
}

function postWait(created: Waiter, pid: number): void {
  try {
    created.worker.postMessage(pid);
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
    if (waiting === undefined) return;
    created.pending.delete(event.data.pid);
    waiting.resolve(
      event.data.result === event.data.pid ? exitCode(event.data.status) : (waiting.observedExitCode() ?? -1),
    );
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
    created.pending.set(pid, { resolve, reject, observedExitCode });
    if (created.ready) postWait(created, pid);
  }).catch((error) => observedExitCode() ?? Promise.reject(error));
}
