import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The tree this module runs from: a git checkout, a staged runtime `app` directory or an installed copy. */
export function parangRoot(): string {
  return fileURLToPath(new URL("..", import.meta.url));
}

/** The release version: `version` in the tree's `package.json`. */
export function parangVersion(root: string = parangRoot()): string {
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: unknown };
  if (typeof version !== "string" || version.length === 0) throw new Error("package.json has no version");
  return version;
}

const commitPattern = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

/**
 * The full commit the tree was built from, or undefined when it cannot be told.
 * A checkout answers with `git rev-parse HEAD`; git is asked only when the tree
 * itself has `.git`, so an enclosing repository is never reported. A staged
 * runtime has no `.git`: `parang-stage-runtime` writes the source commit to
 * `REVISION` next to the staged `app` directory.
 */
export function parangRevision(root: string = parangRoot()): string | undefined {
  if (existsSync(join(root, ".git"))) {
    try {
      const result = Bun.spawnSync(["git", "-C", root, "rev-parse", "HEAD"], { stdout: "pipe", stderr: "ignore" });
      const commit = result.stdout.toString().trim();
      if (result.exitCode === 0 && commitPattern.test(commit)) return commit;
    } catch {
      // No git binary: fall through to REVISION.
    }
  }
  try {
    const commit = readFileSync(join(root, "..", "REVISION"), "utf8").trim();
    if (commitPattern.test(commit)) return commit;
  } catch {
    // No REVISION file.
  }
  return undefined;
}

/** The abbreviated form `parang --version` prints. */
export function shortRevision(commit: string): string {
  return commit.slice(0, 7);
}

/** A build of Parang: its release version and the full commit it was built from, undefined when it cannot be told. */
export interface ParangBuild {
  readonly version: string;
  readonly revision: string | undefined;
}

/** The line `parang --version` prints and the dashboard footer shows: `parang 0.4.0 (abc1234)`. */
export function versionLine(build: ParangBuild): string {
  return `parang ${build.version} (${build.revision === undefined ? "unknown" : shortRevision(build.revision)})`;
}
