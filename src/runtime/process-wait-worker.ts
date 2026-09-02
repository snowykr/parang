import { dlopen, FFIType, ptr } from "bun:ffi";

const waitpid = dlopen("/lib/x86_64-linux-gnu/libc.so.6", {
  waitpid: {
    args: [FFIType.i32, FFIType.ptr, FFIType.i32],
    returns: FFIType.i32,
  },
}).symbols.waitpid;

self.onmessage = (event: MessageEvent<number>) => {
  const status = new Int32Array(1);
  const result = waitpid(event.data, ptr(status), 0);
  self.postMessage({ result, status: status[0] });
  self.close();
};
