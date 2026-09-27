interface PackControl {
  readonly signal?: AbortSignal | undefined;
  readonly deadlineMs?: number | undefined;
}

/** Serializes expensive pack exports while keeping queued cancellation and deadlines bounded. */
export class PackObjectsQueue {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(control: PackControl, work: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const slot = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.tail;
    this.tail = previous.then(
      () => slot,
      () => slot,
    );
    let acquired = false;
    try {
      const remaining = control.deadlineMs === undefined ? undefined : control.deadlineMs - Date.now();
      if (remaining !== undefined && remaining <= 0) throw new Error("Frozen corpus preparation deadline expired");
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          control.signal?.removeEventListener("abort", aborted);
          if (error) reject(error);
          else resolve();
        };
        const aborted = () => finish(new Error("Frozen corpus preparation aborted"));
        void previous.then(
          () => finish(),
          () => finish(),
        );
        if (remaining !== undefined)
          timer = setTimeout(() => finish(new Error("Frozen corpus preparation deadline expired")), remaining);
        control.signal?.addEventListener("abort", aborted, { once: true });
        if (control.signal?.aborted) aborted();
      });
      if (control.deadlineMs !== undefined && Date.now() >= control.deadlineMs)
        throw new Error("Frozen corpus preparation deadline expired");
      if (control.signal?.aborted) throw new Error("Frozen corpus preparation aborted");
      acquired = true;
      return await work();
    } finally {
      if (acquired) release();
      else void previous.then(release, release);
    }
  }
}
