import { dlopen, FFIType, ptr } from "bun:ffi";

const waitpid = dlopen("libc.so.6", {
  waitpid: {
    args: [FFIType.i32, FFIType.ptr, FFIType.i32],
    returns: FFIType.i32,
  },
}).symbols.waitpid;

type WaitRequest = { readonly kind: "wait"; readonly id: number; readonly pid: number };
type WaitResult = { readonly id: number; readonly pid: number; readonly result: number; readonly status: number };
const pending = new Map<number, number>();
const completed = new Map<number, WaitResult>();
let initialized = false;

self.onmessage = (event: MessageEvent<WaitRequest | { readonly kind: "ack"; readonly id: number }>) => {
  const message = event.data;
  if (message.kind === "ack") {
    completed.delete(message.id);
    return;
  }
  initialized = true;
  if (!completed.has(message.id)) pending.set(message.id, message.pid);
};

setInterval(() => {
  if (!initialized) self.postMessage({ ready: true });
  for (const [id, pid] of pending) {
    const status = new Int32Array(1);
    const result = waitpid(pid, ptr(status), 1);
    if (result === 0) continue;
    pending.delete(id);
    completed.set(id, { id, pid, result, status: status[0]! });
  }
  for (const result of completed.values()) self.postMessage(result);
}, 10);

self.postMessage({ ready: true });
