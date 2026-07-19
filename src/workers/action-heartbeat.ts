const ACTION_HEARTBEAT_INTERVAL_MS = 30_000;

export async function withActionHeartbeat<T>(heartbeat: () => void, action: () => Promise<T>): Promise<T> {
  heartbeat();
  let lost = false;
  const timer = setInterval(() => {
    try {
      heartbeat();
    } catch {
      lost = true;
    }
  }, ACTION_HEARTBEAT_INTERVAL_MS);
  try {
    const result = await action();
    if (lost) throw new Error("Action reservation lease expired during external mutation");
    heartbeat();
    return result;
  } finally {
    clearInterval(timer);
  }
}
