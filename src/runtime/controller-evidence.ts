/** Independent evidence verified at once by one review worker, separate from compute lanes. */
export const CONTROLLER_EVIDENCE_SLOTS = 2;

interface Waiter {
  readonly repositoryId: string;
  readonly grant: () => void;
}

/** Bounds the controller's own fetch and graph verification; one busy repository cannot starve another. */
export class ControllerEvidenceSlots {
  private readonly active: string[] = [];
  private readonly waiting: Waiter[] = [];

  constructor(private readonly limit = CONTROLLER_EVIDENCE_SLOTS) {}

  async acquire(repositoryId: string, signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    if (this.active.length >= this.limit || this.waiting.length > 0) {
      const granted = Promise.withResolvers<void>();
      const waiter: Waiter = { repositoryId, grant: granted.resolve };
      const abort = (): void => {
        const index = this.waiting.indexOf(waiter);
        // Already granted: the holder observes the abort and releases the slot.
        if (index === -1) return;
        this.waiting.splice(index, 1);
        granted.reject(signal.reason);
      };
      this.waiting.push(waiter);
      signal.addEventListener("abort", abort, { once: true });
      try {
        await granted.promise;
      } finally {
        signal.removeEventListener("abort", abort);
      }
    } else this.active.push(repositoryId);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active.splice(this.active.indexOf(repositoryId), 1);
      this.grantNext();
    };
  }

  private grantNext(): void {
    if (this.active.length >= this.limit || this.waiting.length === 0) return;
    const idle = this.waiting.findIndex((waiter) => !this.active.includes(waiter.repositoryId));
    const [next] = this.waiting.splice(Math.max(0, idle), 1);
    this.active.push(next!.repositoryId);
    next!.grant();
  }
}
