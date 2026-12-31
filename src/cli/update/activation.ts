// Activation receipt handling for a target checkout that carries the v4 review policy.
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type Exec, runChecked, UpdateError } from "./system.js";

/** The first release whose checked-out target carries the v4 review policy. */
export const REVIEW_POLICY_ACTIVATION_MIN_VERSION = "0.6.0";
export const ACTIVATION_RECEIPT_KIND = "review-activation-receipt";
export const REVIEW_POLICY_MODES = ["v4/off", "v4/equivalence-v1"] as const;
export type ReviewPolicyMode = (typeof REVIEW_POLICY_MODES)[number];

/** The receipt printed to stdout by `scripts/release/activation.ts` on exit 0. */
export interface ActivationReceipt {
  readonly kind: typeof ACTIVATION_RECEIPT_KIND;
  readonly mode: ReviewPolicyMode;
  readonly commit: string;
  readonly tree: string;
  readonly runtimeDigest: string;
  readonly reportSha256: string;
  readonly activationApprovalId: string;
}

interface TargetReviewPolicy {
  readonly mode: ReviewPolicyMode;
  readonly runtimeDigest: string;
}

const POLICY_MODULE = join("src", "runtime", "gjc-review-policy.ts");
const SESSION_MODULE = join("src", "runtime", "gjc-review-session.ts");
const SHA40 = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;

/** Whether this actual target checkout introduces the v4 review policy rather than a legacy release. */
export function targetIntroducesReviewPolicy(targetRoot: string, targetVersion: string): boolean {
  return (
    Bun.semver.order(targetVersion, REVIEW_POLICY_ACTIVATION_MIN_VERSION) >= 0 &&
    existsSync(join(targetRoot, POLICY_MODULE))
  );
}

function receiptText(object: Record<string, unknown>, field: string, path: string): string {
  const value = object[field];
  if (typeof value !== "string" || value.trim() === "")
    throw new UpdateError(`The activation receipt ${path} is missing ${field}`);
  return value;
}

/** Reads the activation receipt, keeping only the fields in the generator's stdout contract. */
export async function readActivationReceipt(path: string): Promise<ActivationReceipt> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new UpdateError(
      `The activation receipt ${path} could not be read; pass the JSON receipt from scripts/release/activation.ts with --activation-receipt <path>`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new UpdateError(`The activation receipt ${path} is not valid JSON`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    throw new UpdateError(`The activation receipt ${path} must be a JSON object`);
  const object = parsed as Record<string, unknown>;
  if (object.kind !== ACTIVATION_RECEIPT_KIND)
    throw new UpdateError(`The activation receipt ${path} kind must be ${ACTIVATION_RECEIPT_KIND}`);
  const mode = receiptText(object, "mode", path);
  if (!REVIEW_POLICY_MODES.includes(mode as ReviewPolicyMode))
    throw new UpdateError(
      `The activation receipt ${path} mode must be v4/off or v4/equivalence-v1; got ${JSON.stringify(mode)}`,
    );
  const commit = receiptText(object, "commit", path);
  if (!SHA40.test(commit))
    throw new UpdateError(`The activation receipt ${path} commit must be a lowercase 40-character Git SHA`);
  const tree = receiptText(object, "tree", path);
  if (!SHA40.test(tree))
    throw new UpdateError(`The activation receipt ${path} tree must be a lowercase 40-character Git SHA`);
  const runtimeDigest = receiptText(object, "runtimeDigest", path);
  if (!SHA256.test(runtimeDigest))
    throw new UpdateError(`The activation receipt ${path} runtimeDigest must be a lowercase 64-character SHA-256`);
  const reportSha256 = receiptText(object, "reportSha256", path);
  if (!SHA256.test(reportSha256))
    throw new UpdateError(`The activation receipt ${path} reportSha256 must be a lowercase 64-character SHA-256`);
  const activationApprovalId = receiptText(object, "activationApprovalId", path);
  return {
    kind: ACTIVATION_RECEIPT_KIND,
    mode: mode as ReviewPolicyMode,
    commit,
    tree,
    runtimeDigest,
    reportSha256,
    activationApprovalId,
  };
}

interface CheckoutIdentity {
  readonly commit: string;
  readonly tree: string;
  readonly clean: boolean;
}

async function checkoutIdentity(exec: Exec, root: string): Promise<CheckoutIdentity> {
  const commit = (
    await runChecked(exec, ["git", "-C", root, "rev-parse", "HEAD"], `git rev-parse HEAD in ${root}`)
  ).trim();
  const tree = (
    await runChecked(exec, ["git", "-C", root, "rev-parse", "HEAD^{tree}"], `git rev-parse HEAD^{tree} in ${root}`)
  ).trim();
  const status = await runChecked(
    exec,
    ["git", "-C", root, "status", "--porcelain", "--untracked-files=normal"],
    `git status in ${root}`,
  );
  await rejectHiddenIndexFlags(exec, root);
  return { commit, tree, clean: status.trim() === "" };
}

/** Files marked assume-unchanged or skip-worktree are invisible to git status, so the checkout is unverifiable. */
async function rejectHiddenIndexFlags(exec: Exec, root: string): Promise<void> {
  const listed = await runChecked(exec, ["git", "-C", root, "ls-files", "-v", "-z"], `git ls-files in ${root}`);
  const hidden = listed.split("\0").filter((entry) => {
    const tag = entry[0] ?? "";
    return tag === "S" || (tag >= "a" && tag <= "z");
  });
  if (hidden.length === 0) return;
  const shown = hidden
    .slice(0, 3)
    .map((entry) => entry.slice(2))
    .join(", ");
  throw new UpdateError(
    `The activation target checkout ${root} has tracked files marked assume-unchanged or skip-worktree in its index (${shown}${hidden.length > 3 ? ", …" : ""}); git status cannot verify that its working tree is clean`,
  );
}

/** The approved receipt binds the exact clean checkout; this must pass before its code is queried. */
export async function verifyApprovedCheckout(
  exec: Exec,
  targetRoot: string,
  receipt: ActivationReceipt,
): Promise<void> {
  const actual = await checkoutIdentity(exec, targetRoot);
  if (actual.commit !== receipt.commit)
    throw new UpdateError(
      `Activation receipt commit ${receipt.commit} does not match the target checkout commit ${actual.commit}`,
    );
  if (actual.tree !== receipt.tree)
    throw new UpdateError(
      `Activation receipt tree ${receipt.tree} does not match the target checkout tree ${actual.tree}`,
    );
  if (!actual.clean)
    throw new UpdateError(
      `The activation target checkout ${targetRoot} is not clean; the approved working tree must stay clean before reservation and the switch`,
    );
}

/** Queries the pinned default mode and runtime digest from the already approved checkout only. */
async function readTargetReviewPolicy(exec: Exec, targetRoot: string, bun: string): Promise<TargetReviewPolicy> {
  if (!existsSync(join(targetRoot, POLICY_MODULE)) || !existsSync(join(targetRoot, SESSION_MODULE)))
    throw new UpdateError(`The target checkout ${targetRoot} is missing the review policy activation source`);
  const policy = pathToFileURL(join(targetRoot, POLICY_MODULE)).href;
  const session = pathToFileURL(join(targetRoot, SESSION_MODULE)).href;
  const script = `(async () => {
  const policy = await import(${JSON.stringify(policy)});
  const session = await import(${JSON.stringify(session)});
  const mode = policy.DEFAULT_GJC_REVIEW_POLICY_MODE;
  const runtimeDigest = session.gjcReviewPolicyDigest();
  process.stdout.write(JSON.stringify({ mode, runtimeDigest }));
})().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});`;
  const stdout = await runChecked(exec, [bun, "-e", script], `the pinned review policy in ${targetRoot}`, {
    cwd: targetRoot,
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    throw new UpdateError(`The target checkout ${targetRoot} did not report its pinned review policy binding`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    throw new UpdateError(`The target checkout ${targetRoot} reported an invalid pinned review policy binding`);
  const { mode, runtimeDigest } = parsed as Record<string, unknown>;
  if (typeof mode !== "string" || !REVIEW_POLICY_MODES.includes(mode as ReviewPolicyMode))
    throw new UpdateError(`The target checkout ${targetRoot} reported an unsupported review policy mode`);
  if (typeof runtimeDigest !== "string" || !SHA256.test(runtimeDigest))
    throw new UpdateError(`The target checkout ${targetRoot} reported an invalid runtime policy digest`);
  return { mode: mode as ReviewPolicyMode, runtimeDigest };
}

export interface ActivationBindingCheck {
  readonly exec: Exec;
  readonly targetRoot: string;
  readonly bun: string;
  readonly receipt: ActivationReceipt;
}

/** Revalidates the exact clean checkout and its pinned policy binding against the stored receipt. */
export async function verifyActivationBinding(check: ActivationBindingCheck): Promise<void> {
  await verifyApprovedCheckout(check.exec, check.targetRoot, check.receipt);
  const policy = await readTargetReviewPolicy(check.exec, check.targetRoot, check.bun);
  if (check.receipt.mode !== policy.mode)
    throw new UpdateError(
      `Activation receipt mode ${check.receipt.mode} does not match the target build's pinned review policy mode ${policy.mode}`,
    );
  if (check.receipt.runtimeDigest !== policy.runtimeDigest)
    throw new UpdateError(
      `Activation receipt runtime digest ${check.receipt.runtimeDigest} does not match the target build's runtime policy digest ${policy.runtimeDigest}`,
    );
}
