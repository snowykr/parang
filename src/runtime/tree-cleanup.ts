import type { Dirent } from "node:fs";
import { chmod, lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

/**
 * Removes a host-owned tree without letting teardown replace a caller's
 * already-finished result with a cleanup error.
 *
 * A sandboxed review can chmod a writable mount to mode 000, which makes a
 * plain recursive remove fail with EACCES. Traversal is repaired once, then the
 * removal is best effort: an abandoned tree is removed by the stale sweep, and
 * a completed review is never discarded because its scratch directory resisted
 * deletion. A symbolic link is never followed, at the root or below it.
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
  // Only a real directory is traversed. The path can sit in a model-writable
  // checkout, where a review may have replaced it with a symbolic link: reading
  // or chmodding through that link would walk and re-mode host files it names.
  // Anything that is not a directory is unlinked as the single entry it is.
  try {
    if ((await lstat(path)).isDirectory()) await repair(path);
  } catch {
    // Already absent, or not inspectable: the removal below is still best effort.
  }
  try {
    await rm(path, { recursive: true, force: true });
  } catch {}
}
