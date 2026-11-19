import type { Dirent } from "node:fs";
import { chmod, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

/**
 * Removes a host-owned tree without letting teardown replace a caller's
 * already-finished result with a cleanup error.
 *
 * A sandboxed review can chmod a writable mount to mode 000, which makes a
 * plain recursive remove fail with EACCES. Traversal is repaired once, then the
 * removal is best effort: an abandoned tree is removed by the stale sweep, and
 * a completed review is never discarded because its scratch directory resisted
 * deletion.
 */
export async function removeTreeBestEffort(path: string): Promise<void> {
  const repair = async (target: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(target, { withFileTypes: true });
    } catch {
      try {
        await chmod(target, 0o700);
      } catch {}
      try {
        entries = await readdir(target, { withFileTypes: true });
      } catch {
        return;
      }
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      await repair(join(target, entry.name));
    }
  };
  await repair(path);
  try {
    await rm(path, { recursive: true, force: true });
  } catch {}
}
