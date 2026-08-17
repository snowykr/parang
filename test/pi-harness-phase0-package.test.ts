import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const closurePath = new URL("../contracts/pi-harness-v1/pi-closure-v1.bun.lock", import.meta.url);
const probePath = new URL("fixtures/pi-harness-v1/phase0/pi-public-api-probe-v1.ts", import.meta.url);
const closureSha256 = "8452374389bde8b42da63405a1f28f04621aa2f205a5ab260d913e914c12496c";

type Closure = { packages: Record<string, [string, string, Record<string, unknown>, string]> };
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}


function parseJsonc(text: string): Closure {
  const value: unknown = JSON.parse(text.replace(/,\s*([}\]])/g, "$1"));
  if (!isRecord(value) || !isRecord(value.packages)) {
    throw new TypeError("package closure must contain packages");
  }
  const packages: Record<string, [string, string, Record<string, unknown>, string]> = {};
  for (const [key, entry] of Object.entries(value.packages)) {
    if (!Array.isArray(entry) || entry.length !== 4 || typeof entry[0] !== "string" || typeof entry[1] !== "string" || typeof entry[2] !== "object" || entry[2] === null || typeof entry[3] !== "string") {
      throw new TypeError(`package closure packages.${key} must be a four-field package tuple`);
    }
    packages[key] = [entry[0], entry[1], entry[2], entry[3]];
  }
  return { packages };
}

async function output(process: Bun.Subprocess<"ignore", "pipe", "pipe">) {
  const [stdout, stderr, exitCode] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited]);
  return { exitCode, stdout, stderr };
}

function parseProbeResult(value: unknown): { packages: { piAi: string; piAgentCore: string; completeSet: string[] }; protocol: Record<string, string> } {
  if (!isRecord(value) || !isRecord(value.packages) || !isRecord(value.protocol)) {
    throw new TypeError("public API probe result must contain packages and protocol");
  }
  const { packages, protocol } = value;
  if (typeof packages.piAi !== "string" || typeof packages.piAgentCore !== "string" || !Array.isArray(packages.completeSet) || packages.completeSet.some((entry) => typeof entry !== "string")) {
    throw new TypeError("public API probe packages must contain versions and a complete package set");
  }
  const stringProtocol: Record<string, string> = {};
  for (const [key, entry] of Object.entries(protocol)) {
    if (typeof entry !== "string") throw new TypeError(`public API probe protocol.${key} must be a string`);
    stringProtocol[key] = entry;
  }
  return { packages: { piAi: packages.piAi, piAgentCore: packages.piAgentCore, completeSet: packages.completeSet }, protocol: stringProtocol };
}
describe("Pi harness Phase-0 package closure", () => {
  test("installs the immutable exact closure and probes the public protocol", async () => {
    const closureBytes = await Bun.file(closurePath).bytes();
    expect(createHash("sha256").update(closureBytes).digest("hex")).toBe(closureSha256);
    const closure = parseJsonc(new TextDecoder().decode(closureBytes));
    const packageSet = [...new Set(Object.values(closure.packages).map(([identity]) => identity))].sort();
    expect(Object.keys(closure.packages)).toHaveLength(96);
    expect(packageSet).toHaveLength(95);
    for (const [, , , integrity] of Object.values(closure.packages)) expect(integrity).toMatch(/^sha512-/);

    const temp = await mkdtemp(join(tmpdir(), "parang-pi-closure-"));
    try {
      await writeFile(join(temp, "package.json"), JSON.stringify({ name: "pi-harness-closure", private: true, dependencies: { "@earendil-works/pi-agent-core": "0.81.1", "@earendil-works/pi-ai": "0.81.1" } }));
      await writeFile(join(temp, "bun.lock"), closureBytes);
      const install = await output(Bun.spawn(["bun", "install", "--frozen-lockfile", "--ignore-scripts"], { cwd: temp, stdout: "pipe", stderr: "pipe" }));
      expect(install.exitCode, install.stderr).toBe(0);
      expect(install.stdout).not.toContain("Resolving dependencies");
      await writeFile(join(temp, "pi-public-api-probe-v1.ts"), await readFile(probePath));
      const probe = await output(Bun.spawn(["bun", "./pi-public-api-probe-v1.ts"], { cwd: temp, env: { ...process.env, PI_EXPECTED_PACKAGE_SET: JSON.stringify(packageSet) }, stdout: "pipe", stderr: "pipe" }));
      expect(probe.exitCode, probe.stderr).toBe(0);
      const result = parseProbeResult(JSON.parse(probe.stdout));
      expect(result.packages).toEqual({ piAi: "0.81.1", piAgentCore: "0.81.1", completeSet: packageSet });
      expect(result.protocol).toEqual({ successStopReason: "toolUse", toolCallId: "call-1", toolResultCallId: "call-1", cancellationReason: "aborted", cancellationErrorMessage: "cancelled" });
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  }, 60_000);
});
