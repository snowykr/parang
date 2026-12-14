import { expect, test } from "bun:test";
import { join } from "node:path";

const script = join(import.meta.dir, "..", "scripts", "release.ts");

test("the release script rejects usage errors with exit code 2 and prints every command's usage", () => {
  for (const args of [
    [],
    ["bogus"],
    ["toString"],
    ["prepare"],
    ["prepare", "0.2.0", "0.3.0"],
    ["prepare", "0.2.0", "--scope"],
    ["promote"],
    ["promote", "0.2.0", "--force"],
    // Publication names its version: the latest one is never assumed.
    ["publish"],
    ["publish", "--dry-run"],
    ["publish-release"],
    ["issues"],
    ["backmerge"],
    ["watch"],
    ["watch", "0.2.0", "--wait", "soon"],
    ["resume"],
    ["rehearse", "0.2.0"],
    ["backmerge", "0.2.0", "--apply", "HEAD"],
    ["issues", "--merged", "main"],
  ]) {
    const result = Bun.spawnSync([process.execPath, script, ...args], { stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode).toBe(2);
    for (const command of [
      "prepare",
      "promote",
      "publish",
      "publish-release",
      "issues",
      "backmerge",
      "watch",
      "resume",
      "rehearse",
    ])
      expect(result.stderr.toString()).toContain(`bun scripts/release.ts ${command} <X.Y.Z>`);
  }
});
