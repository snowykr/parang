import { dlopen, FFIType, ptr } from "bun:ffi";

const waitpid = dlopen("libc.so.6", {
  waitpid: {
    args: [FFIType.i32, FFIType.ptr, FFIType.i32],
    returns: FFIType.i32,
  },
}).symbols.waitpid;

const pending = new Set<number>();

self.onmessage = (event: MessageEvent<number>) => {
  pending.add(event.data);
};

setInterval(() => {
  for (const pid of pending) {
    const status = new Int32Array(1);
    const result = waitpid(pid, ptr(status), 1);
    if (result === 0) continue;
    pending.delete(pid);
    self.postMessage({ pid, result, status: status[0] });
  }
}, 10);

self.postMessage({ ready: true });
