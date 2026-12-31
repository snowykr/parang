// #494-update red tests: updating to a 0.6.0+ release whose checkout carries the v4 review policy
// (including patches with the same mode and runtime digest) needs an activation receipt bound to
// the exact checked-out commit, tree, mode and runtime digest. The receipt is checked before
// reservation and revalidated immediately before the switch.
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { runCli } from "../src/cli/commands.js";
import { runUpdateCommand, type UpdateDeps } from "../src/cli/update/command.js";
import { LAUNCHER_MARKER } from "../src/cli/update/launcher.js";
import { schemaVersion, withDatabase } from "../src/cli/update/live-db.js";
import { readState, type UpdateState, updateLockPath, writeState } from "../src/cli/update/state.js";
import { realExec } from "../src/cli/update/system.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import {
  type Deployment,
  deploymentCapacity,
  expectSettled,
  FAKE_BUN,
  makeDeployment,
} from "./fixtures/update-deployment.js";

const T = 60_000;
const OLD_VERSION = "0.5.9";
const NEW_VERSION = "0.6.0";
const NEW_TAG = "v0.6.0";
const PATCH_VERSION = "0.6.1";
const PATCH_TAG = "v0.6.1";
const OFF = "v4/off" as const;
const EQUIVALENCE = "v4/equivalence-v1" as const;
const MISSING_RECEIPT = /--activation-receipt|activation receipt/i;
const BINDING_REFUSAL =
  /commit|tree|revision|mode|runtime|digest|binding|mismatch|does not match|not match|no longer match|changed|approved|dirty|clean|working tree|source identity|activation target|policy activation|index|flag|hidden|assume-unchanged|skip-worktree/i;

type Mode = typeof OFF | typeof EQUIVALENCE;
interface ReceiptIdentity {
  readonly commit: string;
  readonly tree: string;
}
interface ActivationReceipt {
  readonly kind: "review-activation-receipt";
  readonly mode: Mode;
  readonly commit: string;
  readonly tree: string;
  readonly runtimeDigest: string;
  readonly reportSha256: string;
  readonly activationApprovalId: string;
}

async function cli(argv: readonly string[], deps: Partial<UpdateDeps>) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exit = await runCli(argv, {
    io: { writeStdout: (value) => stdout.push(value), writeStderr: (value) => stderr.push(value) },
    update: deps,
  });
  return { exit, stdout: stdout.join(""), stderr: stderr.join("") };
}

/** Nothing about the running deployment changed. */
function expectUntouched(d: Deployment): void {
  expect(d.services.sourceRoot()).toBe(d.oldRoot);
  expect(withDatabase(d.databasePath, schemaVersion)).toBe(d.initialSchema);
  expect(withDatabase(d.databasePath, deploymentCapacity)).toBe(4);
  expect(d.services.events).toEqual([]);
  // No update was recorded (a refused update may leave only the empty lock file).
  expect((existsSync(d.stateDir) ? readdirSync(d.stateDir) : []).filter((name) => name !== "update.lock")).toEqual([]);
  expect(existsSync(d.backupsDir) ? readdirSync(d.backupsDir) : []).toEqual([]);
}

/** Only deployment I/O is faked: the target checkout's real code handles config and migration queries. */
function useRealTargetCode(d: Deployment): void {
  d.execOverride = async (argv, options) => {
    if (argv[0] !== FAKE_BUN || argv[1] === "--version" || argv[1] === "install") return undefined;
    return realExec([process.execPath, ...argv.slice(1)], options);
  };
}

function gitAt(root: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=Parang Test", "-c", "user.email=test@example.com", ...args], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** A minimal v0.6.0 release checkout containing this checkout's real source code, tagged like the operator's clone. */
function prepareRelease(d: Deployment, omit: readonly string[] = []): ReceiptIdentity {
  const root = d.newRoot;
  mkdirSync(root, { recursive: true });
  for (const entry of ["src", "systemd", "package.json", "bun.lock", "tsconfig.json", "biome.json", ".gitignore"])
    cpSync(resolve(entry), join(root, entry), { recursive: true });
  for (const file of omit) rmSync(join(root, file), { force: true });
  symlinkSync(resolve("node_modules"), join(root, "node_modules"));
  const manifest = join(root, "package.json");
  const content = readFileSync(manifest, "utf8");
  const versionField = /"version":\s*"[^"]*"/;
  if (!versionField.test(content)) throw new Error(`test setup could not find a version field in ${manifest}`);
  writeFileSync(manifest, content.replace(versionField, `"version": "${NEW_VERSION}"`));
  const written = JSON.parse(readFileSync(manifest, "utf8")) as { readonly version?: unknown };
  if (written.version !== NEW_VERSION) throw new Error(`test setup could not set the target version in ${manifest}`);
  gitAt(root, "init", "--quiet");
  gitAt(root, "add", ".");
  gitAt(root, "commit", "--quiet", "-m", `Release ${NEW_VERSION}`);
  gitAt(root, "tag", "-a", NEW_TAG, "-m", NEW_TAG);
  return releaseIdentity(root);
}

function releaseIdentity(root: string): ReceiptIdentity {
  return {
    commit: gitAt(root, "rev-parse", "HEAD"),
    tree: gitAt(root, "rev-parse", "HEAD^{tree}"),
  };
}

function retag(root: string): void {
  gitAt(root, "tag", "-f", "-a", NEW_TAG, "-m", NEW_TAG);
}

function receiptFor(
  identity: ReceiptIdentity,
  mode: Mode = OFF,
  overrides: Partial<ActivationReceipt> = {},
): ActivationReceipt {
  return {
    kind: "review-activation-receipt",
    mode,
    commit: identity.commit,
    tree: identity.tree,
    runtimeDigest: gjcReviewPolicyDigest(mode),
    reportSha256: "e".repeat(64),
    activationApprovalId: "activation-approval-494-update",
    ...overrides,
  };
}

function writeReceipt(d: Deployment, name: string, receipt: ActivationReceipt): string {
  const path = join(d.root, name);
  writeFileSync(path, `${JSON.stringify(receipt)}\n`, { mode: 0o600 });
  return path;
}

function editFile(file: string, from: string, to: string): void {
  const content = readFileSync(file, "utf8");
  const updated = content.replace(from, to);
  if (updated === content) throw new Error(`test setup could not find ${JSON.stringify(from)} in ${file}`);
  writeFileSync(file, updated);
}

function activationOf(state: UpdateState | undefined): Record<string, unknown> | undefined {
  if (state === undefined) return undefined;
  const target = state.target as UpdateState["target"] & {
    readonly activation?: Record<string, unknown>;
  };
  return target.activation;
}

async function foregroundUpdate(d: Deployment, args: readonly string[]) {
  return cli(["update", ...args, "--yes", "--foreground"], {
    ...d.deps(),
    runAttached: async (argv) => {
      expect(argv.slice(0, 4)).toEqual([FAKE_BUN, "run", "src/cli/bin.ts", "update"]);
      await runUpdateCommand({ run: argv.at(-1)! }, d.deps());
      return 0;
    },
  });
}

/**
 * Reserves an update, starts its real runner, and holds it after the backup is written. The test
 * can then change the checked-out target before the switch begins.
 */
async function schedulePausedAtBackup(d: Deployment, receiptPath: string) {
  let runnerPromise: Promise<UpdateState> | undefined;
  let reachedBackup!: () => void;
  let resumeRunner!: () => void;
  const atBackup = new Promise<void>((resolve) => {
    reachedBackup = resolve;
  });
  const resume = new Promise<void>((resolve) => {
    resumeRunner = resolve;
  });
  d.services.onDetached = (_unit, argv) => {
    const id = argv.at(-1)!;
    runnerPromise = runUpdateCommand(
      { run: id },
      d.deps({
        checkpoint: async (step) => {
          if (step === "backup") {
            reachedBackup();
            await resume;
          }
        },
      }),
    ).then(
      (result) => ("state" in result && result.state != null ? result.state : readState(d.stateDir, id)),
      () => readState(d.stateDir, id),
    );
  };
  const scheduled = await runUpdateCommand(
    { to: NEW_TAG, activationReceipt: receiptPath, yes: true },
    d.deps({ handOffTimeoutMs: 30_000 }),
  );
  expect(scheduled).toMatchObject({ mode: "scheduled" });
  const running = runnerPromise;
  if (running === undefined) throw new Error("the scheduled update did not start its runner");
  const paused = await Promise.race([atBackup.then(() => true), running.then(() => false)]);
  return { scheduled, running, paused, resume: resumeRunner };
}

function expectStoppedOnOld(d: Deployment, final: UpdateState): void {
  expect(final.phase).toBe("done");
  const { outcome } = final;
  if (outcome === undefined) throw new Error("the stopped update recorded no outcome");
  expect(outcome).not.toBe("completed");
  expect(["failed", "rolled_back"]).toContain(outcome);
  expect(final.error ?? "").toMatch(BINDING_REFUSAL);
  expectSettled(d, "old");
  expect(d.services.starts.filter((start) => start.sourceRoot === d.newRoot)).toEqual([]);
}

function realPolicyDeployment(): Promise<Deployment> {
  return makeDeployment({ versions: [OLD_VERSION, NEW_VERSION], postCutover: true });
}

test(
  "#494-update: a 0.6.0 target carrying the v4 review policy requires --activation-receipt before reservation",
  async () => {
    const d = await realPolicyDeployment();
    try {
      prepareRelease(d);
      useRealTargetCode(d);
      for (const mode of ["--dry-run", "--yes"] as const) {
        const refused = await cli(["update", "--to", NEW_TAG, mode], d.deps());
        expect(refused.exit).toBe(1);
        expect(refused.stderr).toMatch(MISSING_RECEIPT);
        expectUntouched(d);
      }
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "#494-update: a non-target release still updates without an activation receipt",
  async () => {
    const d = await makeDeployment({ postCutover: true });
    try {
      const result = await foregroundUpdate(d, ["--to", "v0.5.0"]);
      expect(result).toMatchObject({ exit: 0, stderr: "" });
      expectSettled(d, "new");
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "#494-update: a 0.6.x patch with the same policy digest still needs its own receipt",
  async () => {
    const d = await makeDeployment({ versions: [OLD_VERSION, PATCH_VERSION], postCutover: true });
    try {
      const previous = prepareRelease(d);
      const previousReceipt = writeReceipt(d, "receipt-0.6.0-build.json", receiptFor(previous));
      editFile(join(d.newRoot, "package.json"), `"version": "${NEW_VERSION}"`, `"version": "${PATCH_VERSION}"`);
      gitAt(d.newRoot, "add", "package.json");
      gitAt(d.newRoot, "commit", "--quiet", "-m", `Release ${PATCH_VERSION}`);
      gitAt(d.newRoot, "tag", "-a", PATCH_TAG, "-m", PATCH_TAG);
      const current = releaseIdentity(d.newRoot);
      const currentReceipt = receiptFor(current);
      expect(currentReceipt.runtimeDigest).toBe(receiptFor(previous).runtimeDigest);
      useRealTargetCode(d);
      const missing = await cli(["update", "--to", PATCH_TAG, "--dry-run"], d.deps());
      expect(missing.exit).toBe(1);
      expect(missing.stderr).toMatch(MISSING_RECEIPT);
      expectUntouched(d);
      const stale = await cli(
        ["update", "--to", PATCH_TAG, "--activation-receipt", previousReceipt, "--yes"],
        d.deps(),
      );
      expect(stale.exit).toBe(1);
      expect(stale.stderr).not.toContain("Unknown option");
      expect(stale.stderr).toMatch(BINDING_REFUSAL);
      expectUntouched(d);
      const ownReceipt = writeReceipt(d, "receipt-0.6.1-build.json", currentReceipt);
      const updated = await foregroundUpdate(d, ["--to", PATCH_TAG, "--activation-receipt", ownReceipt]);
      expect(updated).toMatchObject({ exit: 0, stderr: "" });
      expectSettled(d, "new");
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "#494-update: a receipt for the same version but another commit and tree is refused before reservation",
  async () => {
    const d = await realPolicyDeployment();
    try {
      const approved = prepareRelease(d);
      const receipt = writeReceipt(d, "receipt-approved-a.json", receiptFor(approved));
      writeFileSync(join(d.newRoot, "repacked.txt"), "another tree for the same version\n");
      gitAt(d.newRoot, "add", "repacked.txt");
      gitAt(d.newRoot, "commit", "--quiet", "-m", `Repack ${NEW_VERSION}`);
      retag(d.newRoot);
      useRealTargetCode(d);
      const refused = await foregroundUpdate(d, ["--to", NEW_TAG, "--activation-receipt", receipt]);
      expect(refused.exit).toBe(1);
      expect(refused.stderr).not.toContain("Unknown option");
      expect(refused.stderr).toMatch(BINDING_REFUSAL);
      expectUntouched(d);
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "#494-update: a receipt for the same tree but another commit is also refused",
  async () => {
    const d = await realPolicyDeployment();
    try {
      const approved = prepareRelease(d);
      const receipt = writeReceipt(d, "receipt-approved-commit.json", receiptFor(approved));
      gitAt(d.newRoot, "commit", "--quiet", "--allow-empty", "-m", `Rebuild ${NEW_VERSION}`);
      retag(d.newRoot);
      useRealTargetCode(d);
      const refused = await cli(["update", "--to", NEW_TAG, "--activation-receipt", receipt, "--dry-run"], d.deps());
      expect(refused.exit).toBe(1);
      expect(refused.stderr).not.toContain("Unknown option");
      expect(refused.stderr).toMatch(BINDING_REFUSAL);
      expectUntouched(d);
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "#494-update: a dirty target checkout is refused before reservation even with a matching receipt",
  async () => {
    const d = await realPolicyDeployment();
    try {
      const approved = prepareRelease(d);
      useRealTargetCode(d);
      const receipt = writeReceipt(d, "receipt-dirty-checkout.json", receiptFor(approved));
      const manifest = join(d.newRoot, "package.json");
      writeFileSync(manifest, `${readFileSync(manifest, "utf8")}   \n`);
      expect(gitAt(d.newRoot, "status", "--porcelain")).not.toBe("");
      const refused = await foregroundUpdate(d, ["--to", NEW_TAG, "--activation-receipt", receipt]);
      expect(refused.exit).toBe(1);
      expect(refused.stderr).not.toContain("Unknown option");
      expect(refused.stderr).toMatch(BINDING_REFUSAL);
      expect(refused.stderr).toMatch(/not clean/i);
      expectUntouched(d);
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "#f866-red: a tracked change hidden by an assume-unchanged index flag does not approve the target checkout",
  async () => {
    const d = await realPolicyDeployment();
    try {
      const approved = prepareRelease(d);
      useRealTargetCode(d);
      const policyFile = join(d.newRoot, "src", "runtime", "gjc-review-policy.ts");
      writeFileSync(
        policyFile,
        `// hidden tracked change with the same policy binding\n${readFileSync(policyFile, "utf8")}`,
      );
      gitAt(d.newRoot, "update-index", "--assume-unchanged", "src/runtime/gjc-review-policy.ts");
      expect(releaseIdentity(d.newRoot)).toEqual(approved);
      expect(gitAt(d.newRoot, "status", "--porcelain", "--untracked-files=normal")).toBe("");
      const receipt = writeReceipt(d, "receipt-hidden-flag.json", receiptFor(approved));
      const refused = await foregroundUpdate(d, ["--to", NEW_TAG, "--activation-receipt", receipt]);
      expect(refused.exit).toBe(1);
      expect(refused.stderr).not.toContain("Unknown option");
      expect(refused.stderr).toMatch(BINDING_REFUSAL);
      expectUntouched(d);
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "#494-update: a receipt whose mode or runtime digest differs from the target build is refused before reservation",
  async () => {
    const d = await realPolicyDeployment();
    try {
      const approved = prepareRelease(d);
      useRealTargetCode(d);
      const cases = [
        ["mode", receiptFor(approved, EQUIVALENCE)],
        ["runtime", receiptFor(approved, OFF, { runtimeDigest: gjcReviewPolicyDigest(EQUIVALENCE) })],
      ] as const;
      for (const [name, receipt] of cases) {
        const path = writeReceipt(d, `receipt-${name}-mismatch.json`, receipt);
        const refused = await cli(["update", "--to", NEW_TAG, "--activation-receipt", path, "--yes"], d.deps());
        expect(refused.exit).toBe(1);
        expect(refused.stderr).not.toContain("Unknown option");
        expect(refused.stderr).toMatch(BINDING_REFUSAL);
        expectUntouched(d);
      }
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "#494-update: the target's policy digest is not queried while the target is still unapproved",
  async () => {
    const d = await realPolicyDeployment();
    try {
      const approved = prepareRelease(d);
      const receipt = writeReceipt(d, "receipt-approved-before-probe.json", receiptFor(approved));
      const probe = join(d.root, "policy-digest-probe");
      const sessionFile = join(d.newRoot, "src", "runtime", "gjc-review-session.ts");
      const original = readFileSync(sessionFile, "utf8");
      const marker = "export function gjcReviewPolicyDigest(mode?: GjcReviewPolicyMode): string {";
      const at = original.indexOf(marker);
      if (at === -1) throw new Error(`test setup could not find gjcReviewPolicyDigest in ${sessionFile}`);
      const instrumented =
        original.slice(0, at) +
        `function __probePolicyDigest(): void {\n  __probeAppend(${JSON.stringify(probe)}, "digest called\\n");\n}\n` +
        original.slice(at).replace(marker, `${marker}\n  __probePolicyDigest();`);
      writeFileSync(sessionFile, `import { appendFileSync as __probeAppend } from "node:fs";\n${instrumented}`);
      gitAt(d.newRoot, "add", "src/runtime/gjc-review-session.ts");
      gitAt(d.newRoot, "commit", "--quiet", "-m", `Move ${NEW_VERSION} to an unapproved tree`);
      retag(d.newRoot);
      useRealTargetCode(d);
      const refused = await cli(["update", "--to", NEW_TAG, "--activation-receipt", receipt, "--yes"], d.deps());
      expect(refused.exit).toBe(1);
      expect(refused.stderr).not.toContain("Unknown option");
      expect(refused.stderr).toMatch(BINDING_REFUSAL);
      expect(existsSync(probe)).toBe(false);
      expectUntouched(d);
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "#494-update: a matching receipt reserves the exact activation binding and the switch completes",
  async () => {
    const d = await realPolicyDeployment();
    try {
      const approved = prepareRelease(d);
      useRealTargetCode(d);
      const receipt = writeReceipt(d, "receipt-matching.json", receiptFor(approved));
      let reserved: UpdateState | undefined;
      const result = await cli(["update", "--to", NEW_TAG, "--activation-receipt", receipt, "--yes", "--foreground"], {
        ...d.deps(),
        runAttached: async (argv) => {
          const id = argv.at(-1)!;
          reserved = await readState(d.stateDir, id);
          await runUpdateCommand({ run: id }, d.deps());
          return 0;
        },
      });
      expect(result).toMatchObject({ exit: 0, stderr: "" });
      expect(reserved?.phase).toBe("scheduled");
      expect(activationOf(reserved)).toMatchObject({
        mode: OFF,
        commit: approved.commit,
        tree: approved.tree,
        runtimeDigest: gjcReviewPolicyDigest(OFF),
      });
      expectSettled(d, "new");
    } finally {
      d.cleanup();
    }
  },
  T,
);

for (const change of ["commit", "tree"] as const)
  test(
    `#494-update: a target checkout changed after reservation (${change}) fails before the switch`,
    async () => {
      const d = await realPolicyDeployment();
      try {
        const approved = prepareRelease(d);
        useRealTargetCode(d);
        const receipt = writeReceipt(d, "receipt-checkout.json", receiptFor(approved));
        const { paused, resume, running } = await schedulePausedAtBackup(d, receipt);
        expect(paused).toBe(true);
        if (change === "commit") {
          gitAt(d.newRoot, "commit", "--quiet", "--allow-empty", "-m", `Unapproved rebuild ${NEW_VERSION}`);
        } else {
          writeFileSync(join(d.newRoot, "unapproved.txt"), "changed after reservation\n");
          gitAt(d.newRoot, "add", "unapproved.txt");
          gitAt(d.newRoot, "commit", "--quiet", "-m", `Unapproved tree ${NEW_VERSION}`);
        }
        resume();
        const final = await running;
        expectStoppedOnOld(d, final);
      } finally {
        d.cleanup();
      }
    },
    T,
  );

test(
  "#494-update: a dirty target checkout after reservation fails before the switch",
  async () => {
    const d = await realPolicyDeployment();
    try {
      const approved = prepareRelease(d);
      useRealTargetCode(d);
      const receipt = writeReceipt(d, "receipt-dirty-after.json", receiptFor(approved));
      const { paused, resume, running } = await schedulePausedAtBackup(d, receipt);
      expect(paused).toBe(true);
      writeFileSync(join(d.newRoot, "unapproved-dirty.txt"), "changed after reservation\n");
      expect(gitAt(d.newRoot, "status", "--porcelain", "--untracked-files=normal")).not.toBe("");
      resume();
      const final = await running;
      expectStoppedOnOld(d, final);
      expect(final.error ?? "").toMatch(/not clean/i);
    } finally {
      d.cleanup();
    }
  },
  T,
);

for (const change of ["mode", "runtime"] as const)
  test(
    `#494-update: a target policy ${change} change after reservation fails before the switch`,
    async () => {
      const d = await realPolicyDeployment();
      try {
        const approved = prepareRelease(d);
        useRealTargetCode(d);
        let alterFinalPolicyQuery = false;
        const realTargetExec = d.execOverride;
        if (realTargetExec === undefined) throw new Error("test setup expected the real target code override");
        d.execOverride = async (argv, options) => {
          if (
            alterFinalPolicyQuery &&
            argv[0] === FAKE_BUN &&
            argv[1] === "-e" &&
            (argv[2] ?? "").includes("gjc-review-policy.ts")
          ) {
            return {
              exitCode: 0,
              stdout: JSON.stringify(
                change === "mode"
                  ? { mode: EQUIVALENCE, runtimeDigest: gjcReviewPolicyDigest(OFF) }
                  : { mode: OFF, runtimeDigest: gjcReviewPolicyDigest(EQUIVALENCE) },
              ),
              stderr: "",
            };
          }
          return realTargetExec(argv, options);
        };
        const receipt = writeReceipt(d, "receipt-policy.json", receiptFor(approved));
        const { paused, resume, running } = await schedulePausedAtBackup(d, receipt);
        expect(paused).toBe(true);
        // Keep the checkout clean, unchanged and unflagged; only the final policy query differs.
        expect(releaseIdentity(d.newRoot)).toEqual(approved);
        expect(gitAt(d.newRoot, "status", "--porcelain", "--untracked-files=normal")).toBe("");
        alterFinalPolicyQuery = true;
        resume();
        const final = await running;
        expectStoppedOnOld(d, final);
        expect(final.error ?? "").toMatch(
          change === "mode"
            ? /does not match the target build's pinned review policy mode/
            : /does not match the target build's runtime policy digest/,
        );
      } finally {
        d.cleanup();
      }
    },
    T,
  );

test(
  "#494-update: rollback after a receipt-approved switch needs no activation receipt",
  async () => {
    const d = await realPolicyDeployment();
    try {
      const approved = prepareRelease(d);
      useRealTargetCode(d);
      const receipt = writeReceipt(d, "receipt-then-rollback.json", receiptFor(approved));
      const updated = await foregroundUpdate(d, ["--to", NEW_TAG, "--activation-receipt", receipt]);
      expect(updated).toMatchObject({ exit: 0, stderr: "" });
      expectSettled(d, "new");
      const rolledBack = await foregroundUpdate(d, ["--rollback"]);
      expect(rolledBack).toMatchObject({ exit: 0, stderr: "" });
      expectSettled(d, "old");
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "#494-update: an existing reservation without the activation binding keeps running on a legacy 0.5.x target",
  async () => {
    const d = await makeDeployment({ versions: [OLD_VERSION, "0.5.10"], postCutover: true });
    try {
      let legacy: UpdateState | undefined;
      const result = await cli(["update", "--to", "v0.5.10", "--yes", "--foreground"], {
        ...d.deps(),
        runAttached: async (argv) => {
          const id = argv.at(-1)!;
          legacy = await readState(d.stateDir, id);
          await runUpdateCommand({ run: id }, d.deps());
          return 0;
        },
      });
      expect(result).toMatchObject({ exit: 0, stderr: "" });
      expect(legacy?.phase).toBe("scheduled");
      expect(activationOf(legacy)).toBeUndefined();
      expectSettled(d, "new");
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "#056-red: a 0.6.0 target without the review policy module is still refused without --activation-receipt",
  async () => {
    const d = await realPolicyDeployment();
    try {
      prepareRelease(d, ["src/runtime/gjc-review-policy.ts"]);
      for (const mode of ["--dry-run", "--yes"] as const) {
        const refused = await cli(["update", "--to", NEW_TAG, mode], d.deps());
        expect(refused.exit).toBe(1);
        expect(refused.stderr).toMatch(MISSING_RECEIPT);
        expectUntouched(d);
      }
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "#056-red: a 0.6.0 target without the review policy module is refused even with an activation receipt",
  async () => {
    const d = await realPolicyDeployment();
    try {
      const target = prepareRelease(d, ["src/runtime/gjc-review-policy.ts"]);
      const receipt = writeReceipt(d, "receipt-missing-policy-module.json", receiptFor(target));
      const refused = await cli(["update", "--to", NEW_TAG, "--activation-receipt", receipt, "--dry-run"], d.deps());
      expect(refused.exit).toBe(1);
      expect(refused.stderr).not.toContain("Unknown option");
      expect(refused.stderr).toMatch(BINDING_REFUSAL);
      expectUntouched(d);
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "#056-red: an existing 0.6.0 reservation without an activation receipt and policy module is refused before the drain",
  async () => {
    const d = await realPolicyDeployment();
    try {
      const approved = prepareRelease(d);
      useRealTargetCode(d);
      const receipt = writeReceipt(d, "receipt-missing-module-after.json", receiptFor(approved));
      let saved: UpdateState | undefined;
      let final: UpdateState | undefined;
      const result = await cli(["update", "--to", NEW_TAG, "--activation-receipt", receipt, "--yes", "--foreground"], {
        ...d.deps(),
        runAttached: async (argv) => {
          const id = argv.at(-1)!;
          const state = await readState(d.stateDir, id);
          const legacyTarget = { ...state.target };
          delete (legacyTarget as { activation?: unknown }).activation;
          await writeState(d.stateDir, { ...state, target: legacyTarget });
          saved = await readState(d.stateDir, id);
          rmSync(join(d.newRoot, "src", "runtime", "gjc-review-policy.ts"));
          await runUpdateCommand({ run: id }, d.deps()).catch(() => {});
          final = await readState(d.stateDir, id);
          return 0;
        },
      });
      expect(result.exit).toBe(1);
      expect(result.stderr).toMatch(/activation|receipt/i);
      expect(saved?.phase).toBe("scheduled");
      expect(activationOf(saved)).toBeUndefined();
      if (final === undefined) throw new Error("the runner did not record its state");
      expect(final.phase).toBe("done");
      expect(final.outcome).toBe("failed");
      expect(final.error ?? "").toMatch(/activation|receipt/i);
      expect(final.history.map((entry) => entry.phase)).not.toContain("draining");
      expect(d.services.events).toEqual([]);
      expectSettled(d, "old");
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "#056-red: an activation refusal records state without installing the launcher",
  async () => {
    const d = await realPolicyDeployment();
    try {
      const approved = prepareRelease(d);
      useRealTargetCode(d);
      const receipt = writeReceipt(d, "receipt-launcher-side-effect.json", receiptFor(approved));
      const launcher = join(d.home, ".local", "bin", "parang");
      expect(existsSync(launcher)).toBe(false);
      let final: UpdateState | undefined;
      const result = await cli(["update", "--to", NEW_TAG, "--activation-receipt", receipt, "--yes", "--foreground"], {
        ...d.deps(),
        runAttached: async (argv) => {
          const id = argv.at(-1)!;
          const state = await readState(d.stateDir, id);
          const legacyTarget = { ...state.target };
          delete (legacyTarget as { activation?: unknown }).activation;
          await writeState(d.stateDir, { ...state, target: legacyTarget });
          await runUpdateCommand({ run: id }, d.deps()).catch(() => {});
          final = await readState(d.stateDir, id);
          return 0;
        },
      });
      expect(result.exit).toBe(1);
      expect(result.stderr).toMatch(/activation|receipt/i);
      if (final === undefined) throw new Error("the runner did not record its state");
      expect(final.phase).toBe("done");
      expect(final.outcome).toBe("failed");
      expect(final.error ?? "").toMatch(/activation|receipt/i);
      expect(final.history.map((entry) => entry.phase)).not.toContain("draining");
      expect(d.services.events).toEqual([]);
      expect(final.launcher).toBeUndefined();
      expect(existsSync(launcher)).toBe(false);
      expectSettled(d, "old");
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "#f866-red: an existing v4 reservation without an activation receipt is refused before the drain",
  async () => {
    const d = await realPolicyDeployment();
    try {
      const approved = prepareRelease(d);
      useRealTargetCode(d);
      const receipt = writeReceipt(d, "receipt-legacy-v4.json", receiptFor(approved));
      let legacy: UpdateState | undefined;
      let final: UpdateState | undefined;
      const result = await cli(["update", "--to", NEW_TAG, "--activation-receipt", receipt, "--yes", "--foreground"], {
        ...d.deps(),
        runAttached: async (argv) => {
          const id = argv.at(-1)!;
          const state = await readState(d.stateDir, id);
          const legacyTarget = { ...state.target };
          delete (legacyTarget as { activation?: unknown }).activation;
          await writeState(d.stateDir, { ...state, target: legacyTarget });
          legacy = await readState(d.stateDir, id);
          await runUpdateCommand({ run: id }, d.deps()).catch(() => {});
          final = await readState(d.stateDir, id);
          return 0;
        },
      });
      expect(result.exit).toBe(1);
      expect(result.stderr).toMatch(/activation|receipt/i);
      expect(legacy?.phase).toBe("scheduled");
      expect(activationOf(legacy)).toBeUndefined();
      if (final === undefined) throw new Error("the runner did not record its state");
      expect(final.phase).toBe("done");
      expect(final.outcome).toBe("failed");
      expect(final.error ?? "").toMatch(/activation|receipt/i);
      expect(final.history.map((entry) => entry.phase)).not.toContain("draining");
      expect(d.services.events).toEqual([]);
      expectSettled(d, "old");
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "#524-red: a target subprocess that dies at import preserves the existing launcher on scheduled recovery",
  async () => {
    const d = await realPolicyDeployment();
    try {
      const approved = prepareRelease(d);
      useRealTargetCode(d);
      const receipt = writeReceipt(d, "receipt-subprocess-import-failure.json", receiptFor(approved));
      const launcher = join(d.home, ".local", "bin", "parang");
      const previousLauncher = `${LAUNCHER_MARKER}\n# launcher of the deployed version before the update\n`;
      writeFileSync(launcher, previousLauncher, { mode: 0o755 });
      let id: string | undefined;
      const result = await cli(["update", "--to", NEW_TAG, "--activation-receipt", receipt, "--yes", "--foreground"], {
        ...d.deps(),
        runAttached: async (argv, options) => {
          id = argv.at(-1)!;
          // The real target CLI imports src/runtime/gjc-review-policy.ts when it starts.
          rmSync(join(d.newRoot, "src", "runtime", "gjc-review-policy.ts"));
          const child = Bun.spawn([process.execPath, "run", ...argv.slice(2)], {
            cwd: options.cwd,
            env: { ...options.env },
            stdout: "ignore",
            stderr: "pipe",
          });
          const exitCode = await child.exited;
          const stderr = await new Response(child.stderr).text();
          expect(exitCode).not.toBe(0);
          expect(stderr).toMatch(/gjc-review-policy|Cannot find|not found|resolve|module/i);
          return exitCode;
        },
      });
      expect(result.exit).toBe(1);
      expect(result.stderr).toMatch(/runner exited|never started/i);
      if (id === undefined) throw new Error("the scheduled update id was not captured");
      const final = await readState(d.stateDir, id);
      expect(final.phase).toBe("done");
      expect(final.outcome).toBe("failed");
      expect(final.error ?? "").toMatch(/never started/i);
      expect(final.history.map((entry) => entry.phase)).not.toContain("draining");
      expect(final.launcher).toBeUndefined();
      expect(readFileSync(launcher, "utf8")).toBe(previousLauncher);
      expectSettled(d, "old");
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "#524-red: recovering an interrupted rollback after a pre-switch activation refusal preserves the existing launcher",
  async () => {
    const d = await realPolicyDeployment();
    try {
      const approved = prepareRelease(d);
      useRealTargetCode(d);
      const receipt = writeReceipt(d, "receipt-interrupted-refusal-rollback.json", receiptFor(approved));
      const launcher = join(d.home, ".local", "bin", "parang");
      const previousLauncher = `${LAUNCHER_MARKER}\n# launcher of the deployed version before the update\n`;
      writeFileSync(launcher, previousLauncher, { mode: 0o755 });
      let atBackup!: () => void;
      const backupReached = new Promise<void>((resolve) => {
        atBackup = resolve;
      });
      let resume!: () => void;
      const resumeRunner = new Promise<void>((resolve) => {
        resume = resolve;
      });
      let atRollback!: () => void;
      const rollbackReached = new Promise<void>((resolve) => {
        atRollback = resolve;
      });
      d.services.onDetached = (_unit, argv) => {
        const id = argv.at(-1)!;
        void runUpdateCommand(
          { run: id },
          d.deps({
            checkpoint: async (step) => {
              if (step === "backup") {
                atBackup();
                await resumeRunner;
              }
              if (step === "restore:heads") {
                atRollback();
                await new Promise<never>(() => {});
              }
            },
          }),
        ).catch(() => {});
      };
      const scheduled = await runUpdateCommand(
        { to: NEW_TAG, activationReceipt: receipt, yes: true },
        d.deps({ handOffTimeoutMs: 30_000 }),
      );
      if (scheduled.mode !== "scheduled" || scheduled.state === null) throw new Error("the update was not scheduled");
      const id = scheduled.state.id;
      await backupReached;
      writeFileSync(join(d.newRoot, "unapproved-rollback.txt"), "changed after reservation\n");
      resume();
      await rollbackReached;
      const interrupted = await readState(d.stateDir, id);
      expect(interrupted.phase).toBe("rolling_back");
      expect(interrupted.outcome).toBeUndefined();
      expect(interrupted.error ?? "").toMatch(/not clean/i);
      const release = d.locks.get(updateLockPath(d.stateDir));
      if (release === undefined) throw new Error("the interrupted runner did not hold the update lock");
      release();
      const recovered = await runUpdateCommand({ status: true }, d.deps());
      if (recovered.mode !== "status" || recovered.state === null)
        throw new Error("the status recovery returned no state");
      const final = recovered.state;
      expect(final.phase).toBe("done");
      expect(final.outcome).toBe("rolled_back");
      expect(final.error ?? "").toMatch(/not clean/i);
      expect(final.launcher).toBeUndefined();
      expect(readFileSync(launcher, "utf8")).toBe(previousLauncher);
      expectSettled(d, "old");
    } finally {
      d.cleanup();
    }
  },
  T,
);
