import { expect, test } from "bun:test";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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

const REVIEW_PROCESS_PROBE = `
const module = new URL(${JSON.stringify(`${new URL("../src/runtime/gjc-review-process.ts", import.meta.url).href}`)});
await import(module.href);
process.stdout.write(JSON.stringify({ pid: process.pid }) + "\\n");
await Bun.sleep(5_000);
`;

test("importing the review process hardens /proc before the SDK graph loads", async () => {
  // The pinned SDK loads <GJC_CODING_AGENT_DIR>/.env while it is imported, so the
  // hardening call must be the first dependency of the review child module.
  const source = await Bun.file(new URL("../src/runtime/gjc-review-process.ts", import.meta.url)).text();
  // Bun's own scanner sees every runtime import form (side-effect, multi-line, a comment before the
  // specifier) in source order, and leaves out type-only imports, which load nothing.
  const specifiers = new Bun.Transpiler({ loader: "ts" }).scanImports(source).map((entry) => entry.path);
  expect(specifiers[0]).toBe("./review-process-hardening.js");
  expect(specifiers.findIndex((specifier) => specifier!.startsWith("@gajae-code/"))).toBeGreaterThan(0);

  const providerDir = await mkdtemp(join(tmpdir(), "parang-review-hardening-"));
  await writeFile(join(providerDir, ".env"), "PARANG_UNUSED_PROBE=1\n");
  const child = Bun.spawn([process.execPath, "-e", REVIEW_PROCESS_PROBE], {
    cwd: join(import.meta.dir),
    env: { ...process.env, GJC_CODING_AGENT_DIR: providerDir, PARANG_DUMPABLE_PROBE: "CANARY-DUMPABLE" },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const { pid } = await readyLine(child);
    for (const path of [`/proc/${pid}/environ`, `/proc/${pid}/mem`, `/proc/${pid}/root`, `/proc/${pid}/fd`]) {
      await expect(open(path, "r").then((handle) => handle.close())).rejects.toThrow();
    }
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    await rm(providerDir, { recursive: true, force: true });
  }
}, 30_000);
