export const DEFAULT_LEASE_MS = 5 * 60 * 1000;

export const now = (): string => new Date().toISOString();
export function leaseExpiry(leaseMs: number): string {
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) {
    throw new TypeError("Lease duration must be a positive safe integer");
  }
  return new Date(Date.now() + leaseMs).toISOString();
}
