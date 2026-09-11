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

let waiter: Worker | undefined;
const pending = new Map<number, PendingWait>();

function processWaiter(): Worker {
  if (waiter !== undefined) return waiter;
  const created = new Worker(new URL("./process-wait-worker.ts", import.meta.url).href);
  created.onmessage = (event: MessageEvent<WaitResult>) => {
    const waiting = pending.get(event.data.pid);
    if (waiting === undefined) return;
    pending.delete(event.data.pid);
    waiting.resolve(
      event.data.result === event.data.pid ? exitCode(event.data.status) : (waiting.observedExitCode() ?? -1),
    );
    if (pending.size === 0 && waiter === created) {
      created.terminate();
      waiter = undefined;
    }
  };
  created.onerror = (event) => {
    const error = event.error ?? new Error(event.message);
    for (const waiting of pending.values()) waiting.reject(error);
    pending.clear();
    waiter = undefined;
    created.terminate();
  };
  waiter = created;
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
    if (pending.has(pid)) {
      reject(new Error(`child process ${pid} is already being waited`));
      return;
    }
    pending.set(pid, { resolve, reject, observedExitCode });
    processWaiter().postMessage(pid);
  }).catch((error) => observedExitCode() ?? Promise.reject(error));
}
