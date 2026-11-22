import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeBestEffort } from "../src/runtime/tree-cleanup.js";

let root: string;
const mode = async (path: string) => (await lstat(path)).mode & 0o777;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "parang-tree-cleanup-"));
});
afterEach(async () => {
  await chmod(join(root, "outside", "sealed"), 0o700).catch(() => {});
  await rm(root, { recursive: true, force: true });
});

test("removes a tree whose directories a sandbox left untraversable", async () => {
  const tree = join(root, "scratch");
  await mkdir(join(tree, "nested", "deeper"), { recursive: true });
  await writeFile(join(tree, "nested", "deeper", "file"), "content");
  await chmod(join(tree, "nested", "deeper"), 0o000);
  await chmod(join(tree, "nested"), 0o000);
  await removeTreeBestEffort(tree);
  expect(await lstat(tree).catch(() => undefined)).toBeUndefined();
});

test("a symbolic link at the root is unlinked without touching what it names", async () => {
  // Root ignores permission bits, so a mode change could not be observed there.
  if (process.getuid?.() === 0) return;
  const outside = join(root, "outside");
  await mkdir(join(outside, "sealed"), { recursive: true });
  await writeFile(join(outside, "sealed", "kept"), "kept");
  await writeFile(join(outside, "private"), "private", { mode: 0o400 });
  await chmod(join(outside, "sealed"), 0o000);

  for (const target of [outside, join(outside, "private")]) {
    const link = join(root, "critic.md");
    await symlink(target, link);
    await removeTreeBestEffort(link);
    expect(await lstat(link).catch(() => undefined)).toBeUndefined();
  }

  expect(await mode(join(outside, "sealed"))).toBe(0o000);
  expect(await mode(join(outside, "private"))).toBe(0o400);
  expect(await readFile(join(outside, "private"), "utf8")).toBe("private");
  await chmod(join(outside, "sealed"), 0o700);
  expect(await readFile(join(outside, "sealed", "kept"), "utf8")).toBe("kept");
});
