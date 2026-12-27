import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { REVIEW_PROCESS_START_DIRECTORY } from "./bun-untrusted-cwd.js";
import {
  buildGjcReviewProviderView,
  type ReviewBrokerEndpoint,
  type ReviewProviderView,
} from "./gjc-review-provider-view.js";
import type { ReviewProgressStatus } from "./review-agent-protocol.js";
import { createReviewProgressHost, type ReviewProgressHost } from "./review-progress-host.js";

function contains(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix === "" || (!suffix.startsWith("../") && suffix !== ".." && !isAbsolute(suffix));
}
async function canonical(path: string): Promise<string> {
  if (!isAbsolute(path) || resolve(path) !== path) throw new Error("Review sandbox requires absolute normalized paths");
  return realpath(path);
}

/** Positive inherited filesystem view, not a replacement for canonical SDK tasks. */
export async function buildGjcReviewSandbox(input: {
  readonly cwd: string;
  readonly agentDir: string;
  readonly temporaryRoot?: string;
  readonly executionPath?: string;
  readonly terminalSocket?: string;
  /**
   * Starts the command in the sandbox's empty runtime directory instead of the
   * checkout. A Bun process must not start in a reviewed checkout; it is given
   * the returned `checkout` path and changes into it after its imports.
   */
  readonly startOutsideCheckout?: boolean;
  /** Required: a sandboxed child must never receive raw credentials. */
  readonly acquireAuthBroker: () => Promise<ReviewBrokerEndpoint>;
  /** Receives the host-side rolling check bound to this attempt's isolated producer path. */
  readonly onProgressCheckReady?: (check: () => ReviewProgressStatus) => void;
}): Promise<{
  command: string;
  args: string[];
  environment: Record<string, string>;
  provider: ReviewProviderView;
  /** Canonical checkout path as mounted inside the sandbox. */
  checkout: string;
  /** Rolling host checker when `onProgressCheckReady` was supplied with an execution path. */
  progress?: ReviewProgressHost;
}> {
  if (process.platform !== "linux") throw new Error("Review sandbox requires Linux bubblewrap");
  const cwd = await canonical(input.cwd);
  const agentDir = await canonical(input.agentDir);
  // The provider directory must stay outside the admitted checkout; the model
  // can name any absolute path inside its mount namespace.
  if (contains(agentDir, cwd) || contains(cwd, agentDir)) throw new Error("Unsafe review sandbox binding");
  // Explicit child sessions spill ordinary tool text into these profile caches.
  // Keep opaque auth/config shared, but never restore another review's content.
  const privateProfileDirectories = ["resident-cache", "blobs", "sidecar-cache", "sessions"];
  const privateProfileFiles = new Set(
    ["gjc-error", "gjc-crash"].flatMap((prefix) => [`${prefix}.log`, `${prefix}-events.jsonl`, `${prefix}-index.json`]),
  );
  for (const entry of await readdir(agentDir, { withFileTypes: true })) {
    // Include normal rotation/atomic-write companions without opening opaque
    // provider files. No raw log, journal, index or temporary is read or copied.
    if (/^gjc-(?:error|crash)(?:\.log|-events\.jsonl|-index\.json)(?:[.-].*)?$/.test(entry.name))
      privateProfileFiles.add(entry.name);
    if (privateProfileDirectories.includes(entry.name) || privateProfileFiles.has(entry.name)) {
      if (
        entry.isSymbolicLink() ||
        (privateProfileDirectories.includes(entry.name) ? !entry.isDirectory() : !entry.isFile())
      )
        throw new Error("Unsafe review sandbox provider content entry");
    }
  }
  const source = await canonical(resolve(fileURLToPath(new URL("../", import.meta.url))));
  const modules = await canonical(fileURLToPath(new URL("../../node_modules", import.meta.url)));
  const executable = await canonical(process.execPath);
  // Only a synthesized, non-secret provider view is mounted. The real provider
  // directory is read host-side; credential rows travel to the review process
  // over stdin and never appear as a mounted path.
  const provider = await buildGjcReviewProviderView(agentDir, {
    acquireBroker: input.acquireAuthBroker,
    ...(input.temporaryRoot === undefined ? {} : { temporaryRoot: input.temporaryRoot }),
  });
  // Every later rejection (untrusted checkout state, invalid .git metadata,
  // unsafe bindings, external dependency links) must still remove the view.
  try {
    const viewDir = provider.directory;
    const protectedRoot = join(dirname(cwd), ".review-diagnostics");
    const writable = [cwd, viewDir];
    const readonly = [source, modules, executable];
    const aliases = new Map<string, string>();
    for (const [original, target] of [
      [input.cwd, cwd],
      [process.execPath, executable],
      [fileURLToPath(new URL("../", import.meta.url)).replace(/\/$/, ""), source],
      [fileURLToPath(new URL("../../node_modules", import.meta.url)), modules],
    ] as const) {
      if (original !== target) aliases.set(original, target);
    }
    // Module symlinks are permitted only inside the selected dependency tree.
    // In particular, a workspace-linked package must not import a sibling checkout.
    const visit = async (directory: string): Promise<void> => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isSymbolicLink()) {
          if (!contains(modules, await realpath(path)))
            throw new Error("Review sandbox rejects external dependency links");
        } else if (entry.isDirectory()) await visit(path);
      }
    };
    await visit(modules);
    const git = join(cwd, ".git");
    const gitMetadata = await lstat(git);
    if (gitMetadata.isSymbolicLink()) throw new Error("Review sandbox rejects linked .git entries");
    let checkoutGitMetadata: string;
    if (gitMetadata.isFile()) {
      const text = await readFile(git, "utf8");
      if (text.length > 4096 || !/^gitdir: [^\n]+\n?$/.test(text)) throw new Error("Invalid review gitdir");
      const gitdirPath = resolve(cwd, text.trim().slice(8));
      const gitdir = await canonical(gitdirPath);
      if (gitdirPath !== gitdir) aliases.set(gitdirPath, gitdir);
      readonly.push(gitdir);
      try {
        const common = await readFile(join(gitdir, "commondir"), "utf8");
        if (common.length > 4096 || common.trim().includes("\n")) throw new Error("Invalid review commondir");
        const commonPath = resolve(gitdir, common.trim());
        const commonRoot = await canonical(commonPath);
        if (commonPath !== commonRoot) aliases.set(commonPath, commonRoot);
        readonly.push(commonRoot);
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      }
      checkoutGitMetadata = git;
    } else if (gitMetadata.isDirectory()) {
      const canonicalGit = await canonical(git);
      if (canonicalGit !== git) throw new Error("Invalid review .git metadata");
      checkoutGitMetadata = git;
    } else throw new Error("Invalid review .git metadata");
    if ((input.executionPath === undefined) !== (input.terminalSocket === undefined))
      throw new Error("Incomplete review sandbox handoff");
    const exceptions: string[] = [];
    if (input.executionPath) {
      const execution = await canonical(input.executionPath);
      const directory = dirname(execution);
      if (
        execution !== input.executionPath ||
        dirname(directory) !== protectedRoot ||
        !/^[0-9a-f]{64}\.producer$/.test(directory.slice(directory.lastIndexOf("/") + 1)) ||
        execution !== join(directory, "execution.json")
      )
        throw new Error("Invalid review sandbox checkpoint");
      for (const name of await readdir(directory)) {
        if (name !== "execution.json" && name !== "execution.json.tmp")
          throw new Error("Unexpected review producer entry");
      }
      exceptions.push(directory);
      writable.push(directory);
      const socket = await canonical(input.terminalSocket!);
      if (socket !== input.terminalSocket || !(await lstat(socket)).isSocket())
        throw new Error("Invalid review sandbox socket");
      exceptions.push(dirname(socket));
      writable.push(dirname(socket));
    }
    if (new Set(writable).size !== writable.length) throw new Error("Overlapping review sandbox bindings");
    const selected = [...readonly, ...writable];
    for (const root of selected) {
      if (
        root === "/" ||
        contains(root, protectedRoot) ||
        (contains(protectedRoot, root) && !exceptions.includes(root))
      )
        throw new Error("Unsafe review sandbox binding");
      for (const other of selected) {
        if (
          root !== other &&
          contains(root, other) &&
          (root === cwd || root === viewDir || other === cwd || other === viewDir || exceptions.includes(other))
        )
          throw new Error("Overlapping review sandbox bindings");
      }
    }
    if (
      contains(checkoutGitMetadata, protectedRoot) ||
      contains(protectedRoot, checkoutGitMetadata) ||
      selected.some(
        (root) => root !== cwd && (contains(root, checkoutGitMetadata) || contains(checkoutGitMetadata, root)),
      )
    )
      throw new Error("Unsafe review sandbox binding");
    const args = [
      "--die-with-parent",
      "--unshare-user",
      "--cap-drop",
      "ALL",
      "--tmpfs",
      "/tmp",
      "--dir",
      REVIEW_PROCESS_START_DIRECTORY,
      "--chmod",
      "0700",
      REVIEW_PROCESS_START_DIRECTORY,
    ];
    const systemRoots = [
      "/usr/bin",
      "/usr/lib",
      "/usr/libexec",
      "/usr/share/git-core",
      "/usr/share/zoneinfo",
      "/usr/share/ca-certificates",
      "/bin",
      "/sbin",
      "/lib",
      "/lib64",
      "/etc/ssl/certs",
      "/etc/pki/tls/certs",
      "/etc/pki/ca-trust/extracted/pem",
      "/etc/resolv.conf",
      "/etc/hosts",
      "/etc/nsswitch.conf",
      "/etc/gai.conf",
      "/etc/passwd",
      "/etc/group",
      "/etc/localtime",
    ];
    const bindings = new Map<string, string>();
    for (const path of systemRoots) {
      try {
        const target = await realpath(path);
        bindings.set(target, target);
        if (path !== target) aliases.set(path, target);
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      }
    }
    for (const root of readonly) bindings.set(root, root);
    for (const [destination, target] of bindings) {
      // Never allow system or runtime aliases to reintroduce a protected tree.
      if (
        contains(target, protectedRoot) ||
        contains(protectedRoot, target) ||
        writable.some((path) => contains(target, path) || contains(path, target))
      )
        throw new Error("Unsafe review sandbox read-only root");
      args.push("--ro-bind", target, destination);
    }
    args.push("--ro-bind", "/proc", "/proc", "--dev", "/dev");
    if (input.executionPath) args.push("--dir", protectedRoot, "--chmod", "0700", protectedRoot);
    for (const root of writable) args.push("--bind", root, root);
    // Checkout working-tree files stay writable, but Git metadata is remounted
    // read-only on top of the writable checkout bind.
    args.push("--ro-bind", checkoutGitMetadata, checkoutGitMetadata);
    // These MUST follow the provider bind; aliases point at the same canonical
    // mount view. Failed log writes are best-effort SDK diagnostics, not retained
    // review evidence, and must fail before an error journal append can happen.
    for (const name of privateProfileDirectories) {
      const directory = join(viewDir, name);
      args.push("--tmpfs", directory, "--chmod", "0700", directory);
    }
    for (const name of privateProfileFiles) args.push("--ro-bind", "/dev/null", join(viewDir, name));
    for (const [alias, target] of aliases) {
      // An alias inside an admitted mount is already present there; recreating it
      // could mutate the checkout/provider directory or fail on a read-only root.
      if ([...bindings.keys(), ...writable].some((root) => contains(root, alias))) continue;
      args.push("--symlink", target, alias);
    }
    const environment = { TMPDIR: "/tmp", XDG_RUNTIME_DIR: REVIEW_PROCESS_START_DIRECTORY };
    args.push("--chdir", input.startOutsideCheckout ? REVIEW_PROCESS_START_DIRECTORY : cwd);
    const progress =
      input.executionPath === undefined || input.onProgressCheckReady === undefined
        ? undefined
        : createReviewProgressHost({
            executionPath: input.executionPath,
            onProgressCheckReady: input.onProgressCheckReady,
          });
    return {
      command: "/usr/bin/bwrap",
      args,
      environment,
      provider,
      checkout: cwd,
      ...(progress === undefined ? {} : { progress }),
    };
  } catch (error) {
    await provider.cleanup();
    throw error;
  }
}
