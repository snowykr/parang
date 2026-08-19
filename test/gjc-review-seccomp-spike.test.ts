import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  getGjcReviewSeccompFilterBytes,
  GjcReviewSeccompError,
  installGjcReviewSeccompFilter,
} from "../src/providers/gjc-review-seccomp.js";

const moduleUrl = pathToFileURL(join(process.cwd(), "src/providers/gjc-review-seccomp.ts")).href;

function instruction(bytes: Uint8Array, index: number) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const offset = index * 8;
  return {
    code: view.getUint16(offset, true),
    jt: bytes[offset + 2],
    jf: bytes[offset + 3],
    k: view.getUint32(offset + 4, true),
  };
}

async function runFilterChild(): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const source = `
    import { dlopen, ptr, read } from "bun:ffi";
    const { installGjcReviewSeccompFilter } = await import(${JSON.stringify(moduleUrl)});
    const libc = dlopen("libc.so.6", {
      execve: { args: ["cstring", "ptr", "ptr"], returns: "int" },
      getpid: { args: [], returns: "int" },
      socket: { args: ["int", "int", "int"], returns: "int" },
      __errno_location: { args: [], returns: "ptr" },
    });
    const path = new TextEncoder().encode("/bin/true\\0");
    const argv = new ArrayBuffer(16);
    new DataView(argv).setBigUint64(0, BigInt(ptr(path)), true);
    installGjcReviewSeccompFilter();
    const execResult = libc.symbols.execve(path, ptr(argv), null);
    const execErrno = read.i32(libc.symbols.__errno_location());
    const socketResult = libc.symbols.socket(2, 1, 0);
    const socketErrno = read.i32(libc.symbols.__errno_location());
    console.log(JSON.stringify({ execResult, execErrno, socketResult, socketErrno, pid: libc.symbols.getpid() }));
    libc.close();
  `;
  const child = Bun.spawn([process.execPath, "-e", source], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
}

describe("GJC strict post-launch seccomp spike", () => {
  test("returns deterministic classic-BPF bytes with the required decisions", () => {
    const first = getGjcReviewSeccompFilterBytes();
    const second = getGjcReviewSeccompFilterBytes();
    expect(Array.from(first)).toEqual(Array.from(second));
    expect(first.byteLength % 8).toBe(0);
    expect(instruction(first, 0)).toEqual({ code: 0x20, jt: 0, jf: 0, k: 4 });
    expect(instruction(first, 1)).toEqual({ code: 0x15, jt: 1, jf: 0, k: 0xc000003e });
    expect(instruction(first, 2)).toEqual({ code: 0x06, jt: 0, jf: 0, k: 0x80000000 });

    const instructions = Array.from({ length: first.byteLength / 8 }, (_, index) => instruction(first, index));
    expect(instructions).toContainEqual({ code: 0x15, jt: 0, jf: 1, k: 59 });
    expect(instructions).toContainEqual({ code: 0x15, jt: 0, jf: 1, k: 322 });
    expect(instructions).toContainEqual({ code: 0x15, jt: 0, jf: 1, k: 41 });
    expect(instructions).toContainEqual({ code: 0x15, jt: 0, jf: 1, k: 53 });
    expect(instructions).toContainEqual({ code: 0x06, jt: 0, jf: 0, k: 0x00050001 });
    expect(instructions.at(-1)).toEqual({ code: 0x06, jt: 0, jf: 0, k: 0x7fff0000 });
  });

  test("installs in a disposable child and blocks execve/socket while allowing getpid", async () => {
    if (process.platform !== "linux" || process.arch !== "x64") return;
    const result = await runFilterChild();
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      execResult: -1,
      execErrno: 1,
      socketResult: -1,
      socketErrno: 1,
      pid: expect.any(Number),
    });
  });

  test("fails closed for unsupported platform and architecture inputs", () => {
    expect(() => installGjcReviewSeccompFilter({ platform: "darwin" })).toThrowError(GjcReviewSeccompError);
    expect(() => installGjcReviewSeccompFilter({ platform: "linux", architecture: "arm64" })).toThrowError(
      GjcReviewSeccompError,
    );
    expect(() => installGjcReviewSeccompFilter({ platform: "darwin" })).toThrowError(
      expect.objectContaining({ diagnosticCode: "sandbox_violation", reason: "unsupported_platform" }),
    );
    expect(() => installGjcReviewSeccompFilter({ platform: "linux", architecture: "arm64" })).toThrowError(
      expect.objectContaining({ diagnosticCode: "sandbox_violation", reason: "unsupported_architecture" }),
    );
  });
});
