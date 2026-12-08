export const DEFAULT_LEASE_MS = 5 * 60 * 1000;
export const REMOTE_PREPARATION_LEASE_MS = 15 * 60 * 1000;
export const REMOTE_PREPARATION_RETRY_DELAYS_MS = [30_000, 60_000, 120_000] as const;

export const now = (): string => new Date().toISOString();
export function leaseExpiry(leaseMs: number, from = Date.now()): string {
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) {
    throw new TypeError("Lease duration must be a positive safe integer");
  }
  return new Date(from + leaseMs).toISOString();
}
