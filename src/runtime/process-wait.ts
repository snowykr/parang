function exitCode(status: number): number {
  const signal = status & 0x7f;
  return signal === 0 ? (status >> 8) & 0xff : signal === 0x7f ? -1 : 128 + signal;
}

/** Reaps a direct Linux child on a worker thread before Bun's subprocess watcher can spin. */
export async function waitForChildProcess(
  pid: number,
  fallback: () => Promise<number>,
  observedExitCode: () => number | null,
): Promise<number> {
  if (process.platform !== "linux") return fallback();
  const worker = new Worker(new URL("./process-wait-worker.ts", import.meta.url).href);
  return await new Promise<number>((resolve, reject) => {
    worker.onmessage = (event: MessageEvent<{ result: number; status: number }>) => {
      resolve(event.data.result === pid ? exitCode(event.data.status) : (observedExitCode() ?? -1));
    };
    worker.onerror = (event) => reject(event.error ?? new Error(event.message));
    worker.postMessage(pid);
  }).finally(() => worker.terminate());
}
