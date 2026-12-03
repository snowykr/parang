import { expect, test } from "bun:test";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import * as types from "../src/storage/repository-types.js";

function identity() {
  return {
    version: 1 as const,
    purpose: "checkout_policy_notice" as const,
    githubHost: "github.com",
    repositoryId: "checkout-block-repo",
    pullRequestNumber: 7,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    checkoutPolicyDigest: types.CHECKOUT_POLICY_DIGEST,
    reasonCode: "checkout_policy_blocked" as const,
    blockedInputsDigest: "c".repeat(64),
  };
}

function block(): types.CheckoutPolicyBlock {
  return {
    schemaVersion: 1,
    checkoutPolicyDigest: types.CHECKOUT_POLICY_DIGEST,
    blockedInputsDigest: identity().blockedInputsDigest,
    paths: [".gjc/evidence", ".gjc/settings.json"],
    omittedPathCount: 3,
  };
}

function payload(body = types.renderCheckoutPolicyNotice(identity(), block())) {
  return {
    actionKey: types.checkoutPolicyNoticeActionKey(identity()),
    marker: types.checkoutPolicyNoticeMarker(identity()),
    body,
    bodyDigest: sha256Hex(body),
  };
}

function assertPayload(value: ReturnType<typeof payload>, noticeIdentity = identity()) {
  types.assertCheckoutPolicyNoticePayload(noticeIdentity, value.actionKey, value.marker, value.body, value.bodyDigest);
}

test("checkout notice identity has exact canonical fields and stable protocol bytes", () => {
  const value = identity();
  const canonical = `{"baseSha":"${value.baseSha}","blockedInputsDigest":"${value.blockedInputsDigest}","checkoutPolicyDigest":"${value.checkoutPolicyDigest}","githubHost":"github.com","headSha":"${value.headSha}","pullRequestNumber":7,"purpose":"checkout_policy_notice","reasonCode":"checkout_policy_blocked","repositoryId":"checkout-block-repo","version":1}`;
  expect(types.canonicalCheckoutPolicyNoticeIdentity(value)).toBe(canonical);
  expect(canonical).toBe(canonicalizeJson(value));
  const digest = sha256Hex(canonical);
  expect(types.checkoutPolicyNoticeConditionDigest(value)).toBe(digest);
  expect(types.checkoutPolicyNoticeActionKey(value)).toBe(`blocked.v1:${digest}`);
  expect(types.checkoutPolicyNoticeMarker(value)).toBe(`<!-- parang:blocked.v1:${digest} -->`);
  expect(types.CHECKOUT_POLICY_NOTICE_TEMPLATE_VERSION).toBe(1);
});

test("every variable condition dimension changes the notice key, including historical guard digests", () => {
  const initial = types.checkoutPolicyNoticeActionKey(identity());
  for (const change of [
    { githubHost: "github.example.com" },
    { repositoryId: "another-repo" },
    { pullRequestNumber: 8 },
    { headSha: "d".repeat(40) },
    { baseSha: "e".repeat(64) },
    { checkoutPolicyDigest: "f".repeat(64) },
    { blockedInputsDigest: "0".repeat(64) },
  ]) {
    expect(types.checkoutPolicyNoticeActionKey({ ...identity(), ...change })).not.toBe(initial);
  }
  expect(() =>
    types.canonicalCheckoutPolicyNoticeIdentity({
      ...identity(),
      headSha: "a".repeat(64),
      baseSha: "b".repeat(64),
      githubHost: "github.example.com:8443",
    }),
  ).not.toThrow();
});

test("attempt, authorizer, request, CI, account, description and template churn cannot mint another notice", () => {
  const expected = types.canonicalCheckoutPolicyNoticeIdentity(identity());
  for (const auxiliary of [
    { jobId: "job-two", runId: "run-two", attempt: 4, origin: "retry" },
    { currentAuthorizer: "operator-two", requestEpoch: "new-request", requestAuthority: "manual" },
    { ciFingerprint: "d".repeat(64), ciStatus: "FAILED", cursor: "next" },
    {
      templateVersion: 900,
      publisherUserId: "123",
      publisherLogin: "another-user",
      publisherHost: "elsewhere.example",
    },
    { observedDescriptionDigest: "e".repeat(64), projectionDigest: "f".repeat(64), description: "different" },
  ]) {
    const value = { ...identity(), ...auxiliary };
    expect(types.canonicalCheckoutPolicyNoticeIdentity(value)).toBe(expected);
    expect(types.checkoutPolicyNoticeActionKey(value)).toBe(types.checkoutPolicyNoticeActionKey(identity()));
  }
});

test("malformed and noncanonical notice identities fail rather than normalizing sealed values", () => {
  const changes: Record<string, unknown>[] = [
    { version: 2 },
    { purpose: "review" },
    { reasonCode: "runtime_failure" },
    { githubHost: "" },
    { githubHost: "GitHub.com" },
    { githubHost: "api.github.com" },
    { githubHost: "https://github.com" },
    { githubHost: "http://github.com" },
    { githubHost: "github.com/" },
    { githubHost: "github.com:443" },
    { githubHost: "user:secret@github.com" },
    { githubHost: "github.com?token=secret" },
    { githubHost: "github.com#fragment" },
    { githubHost: " github.com" },
    { repositoryId: "" },
    { repositoryId: " repo" },
    { repositoryId: "repo\nname" },
    { pullRequestNumber: 0 },
    { pullRequestNumber: 1.5 },
    { pullRequestNumber: Number.MAX_SAFE_INTEGER + 1 },
    { headSha: "A".repeat(40) },
    { headSha: "a".repeat(39) },
    { headSha: 123 },
    { headSha: undefined },
    { baseSha: "B".repeat(64) },
    { baseSha: "g".repeat(40) },
    { checkoutPolicyDigest: "F".repeat(64) },
    { checkoutPolicyDigest: "f".repeat(63) },
    { blockedInputsDigest: "C".repeat(64) },
    { blockedInputsDigest: null },
    { blockedInputsDigest: undefined },
  ];
  for (const change of changes) {
    const value = { ...identity(), ...change } as unknown as types.CheckoutPolicyNoticeIdentity;
    expect(() => types.canonicalCheckoutPolicyNoticeIdentity(value)).toThrow();
    expect(() => types.checkoutPolicyNoticeActionKey(value)).toThrow();
  }
});

test("renderer is deterministic, host-authored, bounded and does not disclose identity or diagnostics", () => {
  const value = { ...identity(), githubHost: "private.example.com", repositoryId: "private-repository" };
  const body = types.renderCheckoutPolicyNotice(value, block());
  expect(body).toBe(types.renderCheckoutPolicyNotice(value, block()));
  expect(body).toContain("before analysis");
  expect(body).toContain("No analysis, verdict, or code review was produced.");
  expect(body).toContain("`.gjc`");
  expect(body).toContain("`agents`");
  expect(body).toContain("`.gjc/evidence`");
  expect(body).toContain("`.gjc/settings.json`");
  expect(body).toContain("Additional unsupported entries omitted: 3.");
  expect(body).toContain("Retry");
  expect(body.endsWith(`Reported by parang\n\n${types.checkoutPolicyNoticeMarker(value)}`)).toBe(true);
  expect(body.match(/<!--/g)).toHaveLength(1);
  expect(body.match(/^Reported by parang$/gm)).toHaveLength(1);
  expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(4_096);
  for (const privateValue of [
    value.githubHost,
    value.repositoryId,
    value.headSha,
    value.baseSha,
    "APPROVED",
    "CHANGES_REQUESTED",
    "Source:",
    "session",
    "jobId",
    "/tmp/",
    "stack trace",
  ]) {
    expect(body).not.toContain(privateValue);
  }
});

test("notice cannot supply either normal comment-review completion witness", () => {
  const body = types.renderCheckoutPolicyNotice(identity(), block());
  // Runtime consumer coverage is intentionally left to the parent: importing it here would cross lane ownership.
  expect(body.match(/<!-- parang:pub\.v2:[0-9a-f]{64} -->/g)).toBeNull();
  expect(body).not.toContain(`Reviewed the exact remote head: \`${identity().headSha}\``);
  expect(body).not.toContain("Reviewed the exact remote head:");
});

test("renderer requires strict current block proof and matching condition digests", () => {
  for (const proof of [
    { ...block(), checkoutPolicyDigest: "f".repeat(64) },
    { ...block(), blockedInputsDigest: "d".repeat(64) },
    { ...block(), paths: [".gjc/agents"] },
    { ...block(), paths: [".gjc/evidence", ".gjc/evidence"] },
    { ...block(), paths: [], omittedPathCount: 0 },
    { ...block(), omittedPathCount: -1 },
    { ...block(), omittedPathCount: Number.MAX_SAFE_INTEGER },
    { ...block(), error: "private diagnostics" },
  ]) {
    expect(() => types.renderCheckoutPolicyNotice(identity(), proof)).toThrow();
  }
  expect(() =>
    types.renderCheckoutPolicyNotice({ ...identity(), checkoutPolicyDigest: "f".repeat(64) }, block()),
  ).toThrow();
});

test("unsafe proof paths are rejected, never escaped, redacted or truncated into different paths", () => {
  for (const path of [
    "/tmp/private/.gjc/config",
    ".gjc/../secret",
    ".gjc/subdir/config",
    ".gjc/",
    ".gjc/.",
    ".gjc/..",
    ".gjc/a`b",
    ".gjc/a\nb",
    ".gjc/a\\b",
    ".gjc/<script>",
    ".gjc/naïve",
    `.gjc/${"x".repeat(156)}`,
    `.gjc/ghp_${"a".repeat(36)}`,
    `.gjc/github_pat_${"b".repeat(30)}`,
    ".gjc/ab\u200Bcd",
  ]) {
    expect(() => types.renderCheckoutPolicyNotice(identity(), { ...block(), paths: [path] })).toThrow();
  }
});

test("renderer honors exact path, path-count and omission bounds including entirely omitted evidence", () => {
  const paths = Array.from({ length: 8 }, (_, index) => `.gjc/${index}${"x".repeat(154)}`);
  const proof = { ...block(), paths, omittedPathCount: Number.MAX_SAFE_INTEGER - 8 };
  const body = types.renderCheckoutPolicyNotice(identity(), proof);
  for (const path of paths) {
    expect(Buffer.byteLength(path, "utf8")).toBe(160);
    expect(body).toContain(`\`${path}\``);
  }
  expect(body).toContain(`Additional unsupported entries omitted: ${proof.omittedPathCount}.`);
  expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(4_096);
  expect(() => assertPayload(payload(body))).not.toThrow();
  expect(() => types.renderCheckoutPolicyNotice(identity(), { ...proof, paths: [...paths, ".gjc/ninth"] })).toThrow();
  const exactPath = ".gjc/UPPER-case_9.v2";
  expect(types.renderCheckoutPolicyNotice(identity(), { ...block(), paths: [exactPath] })).toContain(
    `\`${exactPath}\``,
  );
  const omitted = types.renderCheckoutPolicyNotice(identity(), { ...block(), paths: [], omittedPathCount: 9 });
  expect(omitted).toContain("Additional unsupported entries omitted: 9.");
  expect(() => assertPayload(payload(omitted))).not.toThrow();
});

test("payload seal rejects action, condition, digest, marker, footer and purpose drift", () => {
  const sealed = payload();
  expect(() => assertPayload(sealed)).not.toThrow();
  for (const change of [
    { actionKey: `blocked.v1:${"0".repeat(64)}` },
    { actionKey: `pub.v2:review:APPROVED:${"0".repeat(64)}` },
    { marker: `<!-- parang:blocked.v1:${"0".repeat(64)} -->` },
    { bodyDigest: "0".repeat(64) },
    { bodyDigest: sealed.bodyDigest.toUpperCase() },
    { body: `${sealed.body}\n` },
  ]) {
    expect(() => assertPayload({ ...sealed, ...change })).toThrow();
  }
  expect(() => assertPayload(sealed, { ...identity(), blockedInputsDigest: "d".repeat(64) })).toThrow();
  for (const body of [
    `${sealed.body}\n${sealed.marker}`,
    sealed.body.replace("Reported by parang", "Reported by someone else"),
    sealed.body.replace("Reported by parang", "Reported by parang\nReported by parang"),
    sealed.body.replace(sealed.marker, `<!-- parang:pub.v2:${"c".repeat(64)} -->`),
    `Normal code review complete.\n\nReported by parang\n\n${sealed.marker}`,
    sealed.body.replace("Retry", `Retry with ghp_${"a".repeat(36)}`),
    sealed.body.replace("Retry", "Retry\u200B"),
    sealed.body.replace("Retry", `Retry ${"x".repeat(4_096)}`),
    sealed.body.replace("Retry", `Retry. Reviewed the exact remote head: \`${identity().headSha}\``),
    sealed.body.replace("Retry", "Retry <!-- unrelated -->"),
  ]) {
    expect(() => assertPayload(payload(body))).toThrow();
  }
});

test("historical sealed same-purpose bodies are accepted byte-identically, not rerendered", () => {
  const historicalIdentity = { ...identity(), checkoutPolicyDigest: "f".repeat(64) };
  const historicalBody = [
    "Checkout policy blocked the reviewer before analysis.",
    "",
    "No analysis, verdict, or code review was produced.",
    "",
    "The `.gjc` direct-entry policy allows only `agents`; unsupported entries prevented launch.",
    "",
    "Unsupported entries: `.gjc/evidence`.",
    "Additional unsupported entries omitted: 0.",
    "",
    "Resolve unsupported entries and Retry.",
    "",
    "Reported by parang",
    "",
    types.checkoutPolicyNoticeMarker(historicalIdentity),
  ].join("\n");
  const before = historicalBody;
  expect(() =>
    types.assertCheckoutPolicyNoticePayload(
      historicalIdentity,
      types.checkoutPolicyNoticeActionKey(historicalIdentity),
      types.checkoutPolicyNoticeMarker(historicalIdentity),
      historicalBody,
      sha256Hex(historicalBody),
    ),
  ).not.toThrow();
  expect(historicalBody).toBe(before);
  expect(historicalBody).not.toBe(types.renderCheckoutPolicyNotice(identity(), block()));
});
