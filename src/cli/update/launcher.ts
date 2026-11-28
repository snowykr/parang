// The `parang` command of a user-unit deployment: ~/.local/bin/parang, a small sh script that runs
// the CLI of whatever version the units run. It reads PARANG_SOURCE_ROOT and PARANG_BUN_SOURCE from
// the units' environment file at each run, so it follows every update and rollback without being
// rewritten; `parang update` writes it anyway, so the first update installs it.
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The line that marks the file as this launcher; a file without it is never replaced. */
export const LAUNCHER_MARKER = "# parang-launcher-v1";

/** The launcher itself, shipped next to the stager; the runner installs the copy of its own tree. */
export const LAUNCHER_SOURCE = fileURLToPath(new URL("../../../systemd/user/parang", import.meta.url));

/** What happened to the launcher path, for the update's output. */
export type LauncherOutcome = "written" | "unchanged" | "foreign";

/**
 * Writes the launcher at `path` unless the same launcher is there. A file (or link, or directory)
 * that is not this launcher is left alone and reported as `foreign`.
 */
export async function ensureLauncher(path: string, source = LAUNCHER_SOURCE): Promise<LauncherOutcome> {
  const script = await readFile(source, "utf8");
  const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (existing !== undefined) {
    if (!existing.isFile()) return "foreign";
    const current = await readFile(path, "utf8");
    if (!current.split("\n").some((line) => line.startsWith(LAUNCHER_MARKER))) return "foreign";
    if (current === script && (existing.mode & 0o777) === 0o755) return "unchanged";
  }
  await mkdir(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.parang-launcher.${process.pid}.tmp`);
  try {
    await writeFile(temporary, script);
    await chmod(temporary, 0o755);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return "written";
}

/** Ensures the launcher and describes the outcome in one line; a failure is described, never thrown. */
export async function launcherNote(path: string): Promise<string> {
  try {
    switch (await ensureLauncher(path)) {
      case "written":
        return `launcher ${path} written: parang runs the deployed version`;
      case "unchanged":
        return `launcher ${path} is current: parang runs the deployed version`;
      case "foreign":
        return `left ${path} alone: it is not Parang's launcher (no "${LAUNCHER_MARKER}" line). Remove it and run parang update (bun run src/cli/bin.ts update in PARANG_SOURCE_ROOT) to install the launcher`;
    }
  } catch (error) {
    return `could not write the launcher ${path}: ${error instanceof Error ? error.message : String(error)}`;
  }
}
