import { expect, test } from "bun:test";
import { open } from "node:fs/promises";
import { join } from "node:path";

const HARDENED_CHILD = `
import { disableProcessDumpable } from ${JSON.stringify(new URL("../src/runtime/process-hardening.ts", import.meta.url).href)};
if (!disableProcessDumpable()) throw new Error("dumpable hardening failed");
process.stdout.write(JSON.stringify({ pid: process.pid }) + "\\n");
await Bun.sleep(5_000);
`;

/** Reads the first stdout line of a spawned probe without waiting for exit. */
async function readyLine(child: ReturnType<typeof Bun.spawn>): Promise<{ pid: number }> {
  const stdout = child.stdout;
  if (stdout === undefined || typeof stdout === "number") throw new Error("probe stdout is unavailable");
  const reader = stdout.getReader();
  let text = "";
  while (!text.includes("\n")) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error("hardened probe exited before reporting its pid");
    text += new TextDecoder().decode(chunk.value);
  }
  reader.releaseLock();
  return JSON.parse(text.slice(0, text.indexOf("\n"))) as { pid: number };
}

test("a hardened process denies same-uid /proc memory, fd, root and environ reads", async () => {
  const child = Bun.spawn([process.execPath, "-e", HARDENED_CHILD], {
    cwd: join(import.meta.dir),
    env: { ...process.env, PARANG_DUMPABLE_PROBE: "CANARY-DUMPABLE" },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const { pid } = await readyLine(child);
    expect(process.getuid?.()).toBeDefined();
    for (const path of [`/proc/${pid}/environ`, `/proc/${pid}/mem`, `/proc/${pid}/root`, `/proc/${pid}/fd`]) {
      await expect(open(path, "r").then((handle) => handle.close())).rejects.toThrow();
    }
    // Supervision still works: existence and stat stay readable.
    expect(await Bun.file(`/proc/${pid}/stat`).exists()).toBeTrue();
    expect(await Bun.file(`/proc/${pid}/cmdline`).exists()).toBeTrue();
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
}, 20_000);
