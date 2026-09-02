import { readSync } from "node:fs";

self.onmessage = (event: MessageEvent<number>) => {
  const fd = event.data;
  const buffer = Buffer.allocUnsafe(64 * 1024);
  try {
    for (;;) {
      const bytesRead = readSync(fd, buffer, 0, buffer.byteLength, null);
      if (bytesRead === 0) {
        self.postMessage({ type: "end" });
        return;
      }
      self.postMessage({ type: "data", value: buffer.slice(0, bytesRead) });
    }
  } catch (error) {
    self.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) });
  }
};
