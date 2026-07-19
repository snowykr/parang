import { chmod, lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

async function makeWritable(path: string): Promise<void> {
  const metadata = await lstat(path);
  if (metadata.isSymbolicLink()) return;
  if (!metadata.isDirectory()) {
    await chmod(path, 0o644);
    return;
  }
  const entries = await readdir(path, { withFileTypes: true });
  await Promise.all(entries.map(async (entry) => {
    const child = join(path, entry.name);
    const childMetadata = await lstat(child);
    if (childMetadata.isSymbolicLink()) return;
    await makeWritable(child);
  }));
  await chmod(path, 0o755);
}

/** Removes a locked workspace. Missing workspaces are already clean. */
export async function cleanupWorkspace(workspacePath: string): Promise<void> {
  try {
    await makeWritable(workspacePath);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
  }
  await rm(workspacePath, { recursive: true, force: true, maxRetries: 3 });
}