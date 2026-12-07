import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertRemoteComputeSshPrerequisites, remoteComputeIntegrationFlag } from "../test/fixtures/remote-compute-sshd.js";

/**
 * Explicit Linux-only scenario. Ordinary `bun test` does not register it.
 * Run in the prebuilt disposable fixture, offline, with Linux node_modules:
 *
 * docker run --rm --network none --platform linux/arm64 \
 *   --mount type=bind,src="$PWD",dst=/workspace,readonly \
 *   --mount type=volume,src=parang-233-linux-deps,dst=/workspace/node_modules,readonly \
 *   --mount type=volume,dst=/run \
 *   --workdir /workspace parang-233-ssh-fixture:local \
 *   bun run scripts/test-remote-compute-ssh.ts
 *
 * Requires root, Linux ARM64/x86-64 glibc, Bun, OpenSSH server/client/keygen,
 * procfs, /run on a writable Linux-backed durable filesystem (validated before
 * any SSH setup; overlay/tmpfs are rejected), and the parang-233-linux-deps volume
 * containing the existing project dependencies built for that Linux runtime.
 * No model credentials, network endpoint, host installs, or Docker socket needed.
 */
async function main(): Promise<number> {
  await assertRemoteComputeSshPrerequisites();
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const child = Bun.spawn([process.execPath, "test", join(root, "test/remote-compute-ssh.integration.test.ts"), join(root, "test/remote-compute-coordinator.integration.test.ts"), "--timeout", "120000"], {
    cwd: root,
    env: {
      PATH: "/usr/local/bin:/usr/bin:/bin", HOME: process.env.HOME ?? "/root", LANG: "C.UTF-8",
      [remoteComputeIntegrationFlag]: "1",
    },
    stdin: "ignore", stdout: "inherit", stderr: "inherit",
  });
  return child.exited;
}

if (import.meta.main) {
  try { process.exitCode = await main(); }
  catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
