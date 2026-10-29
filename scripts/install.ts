import { chmod, cp, lstat, mkdir, mkdtemp, rename, rm, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = Bun.argv.slice(2);
if (args.length === 1 && args[0] === "--help") {
  console.log("Usage: bun run install:local [--prefix <directory>]\nInstall Parang and production dependencies under <prefix>/lib/parang with <prefix>/bin/parang. Default: $HOME/.local. Requires Bun 1.4.0 or newer on PATH. Existing installs are never overwritten; choose a new prefix for upgrades.");
} else {
  if (Bun.semver.order(Bun.version, "1.4.0") < 0) throw new Error("Parang and its bundled review engine require Bun 1.4.0 or newer");
  if (!(args.length === 0 || (args.length === 2 && args[0] === "--prefix" && args[1] && !args[1].startsWith("--")))) {
    throw new Error("Usage: bun run install:local [--prefix <directory>]");
  }
  const source = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const prefix = resolve(args[1] ?? join(homedir(), ".local"));
  const destination = join(prefix, "lib", "parang");
  const executable = join(prefix, "bin", "parang");
  for (const path of [destination, executable]) {
    try {
      await lstat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    throw new Error(`Installation path already exists: ${path}; choose a new prefix`);
  }
  await mkdir(dirname(destination), { recursive: true });
  await mkdir(dirname(executable), { recursive: true });
  const staging = await mkdtemp(join(dirname(destination), ".parang-install-"));
  let installed = false;
  try {
    for (const name of ["src", "package.json", "bun.lock", "LICENSE"]) {
      await cp(join(source, name), join(staging, name), { recursive: true, errorOnExist: true });
    }
    const child = Bun.spawn([process.execPath, "install", "--production", "--frozen-lockfile", "--ignore-scripts"], {
      cwd: staging,
      stdout: "inherit",
      stderr: "inherit",
    });
    if (await child.exited !== 0) throw new Error("Production dependency installation failed");
    await chmod(join(staging, "src", "cli", "bin.ts"), 0o755);
    await rename(staging, destination);
    installed = true;
    await symlink(join(destination, "src", "cli", "bin.ts"), executable);
    console.log(`Installed ${executable}\nAdd ${dirname(executable)} to PATH and keep Bun on PATH. Run: parang --help`);
  } catch (error) {
    if (installed) await rm(destination, { recursive: true, force: true });
    throw error;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
