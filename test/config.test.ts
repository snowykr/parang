import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_GJC_PRESET, resolveValidatedGjcPreset } from "../src/config/gjc-preset.js";
import { ConfigError, githubApiHost, loadConfigText, parseConfig, parseRepository } from "../src/config/load.js";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { validateConfiguredGjcPreset } from "../src/runtime/gjc-profiles.js";
import { bunCommandRunner, evaluateCi, isReviewGeneratedCheck } from "../src/runtime/production-command.js";
import { makeAutoSelfReviewEpoch } from "../src/storage/repository-types.js";

test("GJC has one global preset and rejects per-axis execution selectors", () => {
  const base = { providers: {} };
  expect(parseConfig(base).gjc?.preset).toBe(DEFAULT_GJC_PRESET);
  expect(parseConfig({ ...base, gjc: { preset: "alternate" } }).gjc?.preset).toBe("alternate");
  for (const key of ["axis", "lane", "model", "provider", "reasoning", "fallback", "mergeMode"]) {
    expect(() => parseConfig({ ...base, gjc: { [key]: "override" } })).toThrow(
      new ConfigError(`gjc.${key}: is not supported`),
    );
  }
  expect(() => parseConfig({ ...base, gjc: { preset: "  " } })).toThrow("non-empty");
  expect(() => resolveValidatedGjcPreset("unknown", { has: (name) => name === "alternate" })).toThrow("unavailable");
  expect(resolveValidatedGjcPreset("alternate", { has: (name) => name === "alternate" })).toBe("alternate");
});

test("the configured preset is checked against the model profiles of the GJC agent directory", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "parang-gjc-profiles-"));
  try {
    // A built-in SDK profile needs no models.yml.
    expect(await validateConfiguredGjcPreset("codex-eco", agentDir)).toBe("codex-eco");
    await expect(validateConfiguredGjcPreset(undefined, agentDir)).rejects.toThrow(
      `GJC model profile is unavailable: ${DEFAULT_GJC_PRESET}`,
    );
    await Bun.write(
      join(agentDir, "models.yml"),
      [
        "profiles:",
        "  team-review:",
        "    required_providers: [openai-codex]",
        "    model_mapping:",
        "      default: openai-codex/gpt-6-luna:low",
        "",
      ].join("\n"),
    );
    expect(await validateConfiguredGjcPreset("team-review", agentDir)).toBe("team-review");
    // The refusal names the preset, the directory and what it does offer.
    const refusal = validateConfiguredGjcPreset("missing-preset", agentDir);
    await expect(refusal).rejects.toThrow("GJC model profile is unavailable: missing-preset");
    await expect(refusal).rejects.toThrow(agentDir);
    await expect(refusal).rejects.toThrow("team-review");
    // A models.yml the SDK cannot load is reported with the SDK's reason.
    await Bun.write(join(agentDir, "models.yml"), "profiles:\n  broken:\n    model_mapping: 7\n");
    await expect(validateConfiguredGjcPreset("broken", agentDir)).rejects.toThrow(
      `Unable to read GJC model profiles from ${agentDir}`,
    );
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
}, 30_000);

test("[[repositories]] and maxConcurrentReviews are ignored with one warning and never validated", () => {
  const config = parseConfig({
    providers: {},
    maxConcurrentReviews: 40,
    repositories: [{ id: "unchecked", enabled: "not a boolean" }],
  });
  expect(config).not.toHaveProperty("repositories");
  expect(config).not.toHaveProperty("maxConcurrentReviews");
  expect(config.warnings).toEqual([
    '[[repositories]] and maxConcurrentReviews in the config file are ignored: repositories are managed with "parang repo ..." or the dashboard, and review concurrency on the dashboard; both are saved in the database',
  ]);
  expect(loadConfigText("maxConcurrentReviews = 0\n[providers.github]").warnings?.[0]).toStartWith(
    "maxConcurrentReviews in the config file is ignored",
  );
  expect(parseConfig({ providers: {} }).warnings).toBeUndefined();
  const legacyToml = loadConfigText('[providers.github]\n[[repositories]]\nautoSelfReview = "unchecked"');
  expect(legacyToml).not.toHaveProperty("repositories");
  expect(legacyToml.warnings?.[0]).toStartWith("[[repositories]] in the config file is ignored");
});

test("[notifications] in the file is ignored with a warning that names the environment variables", () => {
  const config = parseConfig({ providers: {}, notifications: { telegramBotToken: "only-half" } });
  expect(config).not.toHaveProperty("notifications");
  expect(config.warnings).toEqual([
    "[notifications] in the config file is ignored: set PARANG_DISCORD_WEBHOOK_URL, PARANG_SLACK_WEBHOOK_URL, or PARANG_TELEGRAM_BOT_TOKEN with PARANG_TELEGRAM_CHAT_ID in parang.env",
  ]);
});

test("configuration accepts GitHub as the only provider", () => {
  const config = parseConfig({ providers: { github: { apiUrl: "https://api.github.com" } } });
  expect(config.providers.github).toEqual({ apiUrl: "https://api.github.com" });
  const repository = parseRepository({
    id: "acme/widget",
    provider: "github",
    externalId: "acme/widget",
    owner: "acme",
    name: "widget",
    defaultBranch: "main",
    enabled: true,
  });
  expect(repository.requirePassedCi).toBeTrue();
  expect(repository.autoSelfReview).toBeTrue();
  expect(repository).not.toHaveProperty("commentOnSelfReview");
  expect(repository.useWebhook).toBeFalse();
  expect(repository.ciSource).toBe("rest_check_runs");
});

test("repository CI policy defaults to passed checks and accepts only booleans", () => {
  const repository = {
    id: "acme/widget",
    provider: "github",
    externalId: "acme/widget",
    owner: "acme",
    name: "widget",
    defaultBranch: "main",
    enabled: true,
  };
  expect(parseRepository(repository).requirePassedCi).toBeTrue();
  expect(parseRepository(repository).requiredCiChecks).toEqual([]);
  expect(parseRepository({ ...repository, requirePassedCi: false }).requirePassedCi).toBeFalse();
  expect(parseRepository({ ...repository, requiredCiChecks: ["lint", "unit"] }).requiredCiChecks).toEqual([
    "lint",
    "unit",
  ]);
  expect(() => parseRepository({ ...repository, requirePassedCi: "false" })).toThrow(
    new ConfigError("repository.requirePassedCi: must be a boolean"),
  );
  expect(() => parseRepository({ ...repository, requiredCiChecks: ["lint", "lint"] })).toThrow(
    new ConfigError("repository.requiredCiChecks: must be an array of unique non-empty exact check names"),
  );
  expect(parseRepository({ ...repository, useWebhook: true, ciSource: "graphql_status_check_rollup" })).toMatchObject({
    useWebhook: true,
    ciSource: "graphql_status_check_rollup",
  });
  expect(() => parseRepository({ ...repository, useWebhook: "true" })).toThrow(
    new ConfigError("repository.useWebhook: must be a boolean"),
  );
  expect(() => parseRepository({ ...repository, ciSource: "graphql" })).toThrow(
    new ConfigError("repository.ciSource: must be rest_check_runs or graphql_status_check_rollup"),
  );
});

test("auto self-review is a strict database-owned scheduling setting with no COMMENT permission", () => {
  const repository = {
    id: "acme/widget",
    provider: "github",
    externalId: "acme/widget",
    owner: "acme",
    name: "widget",
    defaultBranch: "main",
    enabled: true,
  };
  expect(parseRepository({ ...repository, autoSelfReview: false }).autoSelfReview).toBeFalse();
  expect(parseRepository({ ...repository, autoSelfReview: true }).autoSelfReview).toBeTrue();
  for (const commentOnSelfReview of [true, false, undefined, null, "false", 0, [], {}]) {
    expect(() => parseRepository({ ...repository, commentOnSelfReview })).toThrow(
      new ConfigError("repository.commentOnSelfReview: is not supported"),
    );
  }
  for (const autoSelfReview of [null, "true", "false", 0, 1, [], {}]) {
    expect(() => parseRepository({ ...repository, autoSelfReview })).toThrow(
      new ConfigError("repository.autoSelfReview: must be a boolean"),
    );
  }
  expect(() => parseConfig({ providers: {}, autoSelfReview: true })).toThrow(
    new ConfigError("config.autoSelfReview: is not supported"),
  );
});

test("auto-self epochs retain the full canonical digest in a Date.parse-compatible identity", () => {
  const identity = {
    host: "github.com",
    userId: "9007199254740993",
    repositoryId: "acme/widget",
    pullRequestNumber: 7,
    headSha: "a".repeat(40),
  };
  const epoch = makeAutoSelfReviewEpoch(identity);
  const digest = sha256Hex(canonicalizeJson({ schemaVersion: 1, authority: "auto_self", ...identity }));
  expect(epoch).toBe(`1970-01-01T00:00:00.${BigInt(`0x${digest}`).toString().padStart(78, "0")}Z`);
  expect(Number.isFinite(Date.parse(epoch))).toBeTrue();
  expect(
    makeAutoSelfReviewEpoch({
      ...identity,
      host: "GitHub.COM",
      userId: "0009007199254740993",
      headSha: identity.headSha.toUpperCase(),
    }),
  ).toBe(epoch);
  const changedExecutionEvidence = {
    ...identity,
    login: "renamed-account",
    baseSha: "b".repeat(40),
    observedDescriptionDigest: "c".repeat(64),
    ciFingerprint: "d".repeat(64),
    policyDigest: "e".repeat(64),
    autoSelfReview: false,
    requestedAt: "2099-01-01T00:00:00Z",
  };
  expect(makeAutoSelfReviewEpoch(changedExecutionEvidence)).toBe(epoch);
  for (const changed of [
    { ...identity, userId: "9007199254740994" },
    { ...identity, host: "github.example.com" },
    { ...identity, repositoryId: "acme/other" },
    { ...identity, pullRequestNumber: 8 },
    { ...identity, headSha: "b".repeat(40) },
    { ...identity, headSha: "a".repeat(64) },
  ]) {
    expect(makeAutoSelfReviewEpoch(changed)).not.toBe(epoch);
    expect(Number.isFinite(Date.parse(makeAutoSelfReviewEpoch(changed)))).toBeTrue();
  }
});

test("auto-self epochs reject incomplete principal and exact-head evidence", () => {
  const identity = {
    host: "github.com",
    userId: "42",
    repositoryId: "acme/widget",
    pullRequestNumber: 7,
    headSha: "a".repeat(40),
  };
  for (const changed of [
    { ...identity, host: "" },
    { ...identity, host: " github.com" },
    { ...identity, userId: "" },
    { ...identity, userId: "0" },
    { ...identity, userId: "-1" },
    { ...identity, userId: "1.5" },
    { ...identity, userId: "octocat" },
    { ...identity, repositoryId: "" },
    { ...identity, pullRequestNumber: 0 },
    { ...identity, pullRequestNumber: 1.5 },
    { ...identity, pullRequestNumber: Number.MAX_SAFE_INTEGER + 1 },
    { ...identity, headSha: "a".repeat(39) },
    { ...identity, headSha: "z".repeat(40) },
  ]) {
    expect(() => makeAutoSelfReviewEpoch(changed)).toThrow("invalid auto-self review identity");
  }
});

test("GitHub's verdict and configured named-check policy are independent, fingerprinted evidence", () => {
  const policy = { requirePassedCi: true, requiredCiChecks: ["unit"] };
  const passing = { name: "unit", state: "SUCCESS", bucket: "pass" };
  const observed = (
    rollupState: import("../src/storage/repository-types.js").CiRollupState,
    checks: (typeof passing)[] = [passing],
  ) => evaluateCi(policy, "a".repeat(40), "b".repeat(40), Object.assign(checks, { rollupState }));
  expect(() => evaluateCi(policy, "a".repeat(40), "b".repeat(40), [passing])).toThrow("rollup");
  expect(observed("SUCCESS", [])).toMatchObject({ status: "PENDING", ciPolicyResult: "NO_EVIDENCE" });
  expect(observed("SUCCESS", [{ ...passing, name: "other" }])).toMatchObject({
    status: "PENDING",
    ciPolicyResult: "MISSING",
  });
  expect(observed("SUCCESS", [passing, passing])).toMatchObject({ status: "PENDING", ciPolicyResult: "DUPLICATE" });
  expect(observed("SUCCESS", [{ ...passing, state: "CANCELLED", bucket: "cancel" }])).toMatchObject({
    status: "PENDING",
    ciPolicyResult: "UNSATISFIED",
  });
  for (const state of ["SKIPPED", "NEUTRAL"])
    expect(observed("SUCCESS", [{ ...passing, state, bucket: "skipping" }]).status).toBe("PASSED");
  const checks = [passing, { name: "optional", state: "CANCELLED", bucket: "cancel" }];
  expect(observed("SUCCESS", checks).status).toBe("PASSED");
  expect(observed("PENDING", checks).status).toBe("PENDING");
  expect(observed("ERROR", checks).status).toBe("FAILED");
  expect(observed(null, []).status).toBe("PENDING");
  const fingerprints = (["SUCCESS", "FAILURE", "PENDING", "EXPECTED", "ERROR"] as const).map(
    (state) => observed(state).ciFingerprint,
  );
  expect(new Set(fingerprints).size).toBe(fingerprints.length);
});

test("needs-human CI checks are excluded from review authorization", () => {
  const policy = { requirePassedCi: true, requiredCiChecks: [] };
  const passing = { name: "unit", state: "SUCCESS", bucket: "pass" };
  const approvalWaiting = { name: "PR contract bootstrap", state: "FAILURE", bucket: "fail", needsHuman: true };
  const exactHeadApproval = { name: "Validate exact-head PR contract", state: "FAILURE", bucket: "fail" };
  const checks = Object.assign([passing, approvalWaiting, exactHeadApproval], { rollupState: "FAILURE" as const });
  expect(evaluateCi(policy, "a".repeat(40), "b".repeat(40), checks).status).toBe("FAILED");
  expect(
    evaluateCi(
      policy,
      "a".repeat(40),
      "b".repeat(40),
      Object.assign([approvalWaiting], { rollupState: "SUCCESS" as const }),
    ),
  ).toMatchObject({ status: "PENDING", ciPolicyResult: "NO_EVIDENCE" });
  expect(isReviewGeneratedCheck(approvalWaiting)).toBeTrue();
  expect(isReviewGeneratedCheck(exactHeadApproval)).toBeTrue();
  expect(isReviewGeneratedCheck(passing)).toBeFalse();
});

test("GitHub API URLs resolve to the corresponding web host", () => {
  expect(githubApiHost("https://api.github.com")).toBe("github.com");
  expect(githubApiHost("https://github.example.com")).toBe("github.example.com");
});

test("production command runner preserves stdin and nonzero exit status through native libc", async () => {
  const result = await bunCommandRunner({
    command: process.execPath,
    args: ["-e", "process.stdout.write(await Bun.stdin.text()); process.exit(23)"],
    env: process.env,
    stdin: "native stdin\n",
  });

  expect(result.stdout).toBe("native stdin\n");
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(23);
});

test("production command runner preserves non-UTF-8 stdout bytes", async () => {
  const result = await bunCommandRunner({
    command: "bun",
    args: ["-e", "process.stdout.write(Buffer.from([255, 0, 97]))"],
    env: process.env,
  });

  expect(result.exitCode).toBe(0);
  expect([...(result.stdoutBytes ?? [])]).toEqual([255, 0, 97]);
});
test("production command runner hard-kills a SIGTERM-ignoring process group", async () => {
  const started = performance.now();
  await expect(
    bunCommandRunner({
      command: "bun",
      args: ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1_000)"],
      env: process.env,
      timeoutMs: 20,
    }),
  ).rejects.toMatchObject({ kind: "timeout" });
  expect(performance.now() - started).toBeLessThan(1_000);
});
test("production command runner aborts an active review process group", async () => {
  const controller = new AbortController();
  const running = bunCommandRunner({
    command: "bun",
    args: ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1_000)"],
    env: process.env,
    signal: controller.signal,
  });
  controller.abort(new DOMException("dashboard stopped review", "AbortError"));
  await expect(running).rejects.toMatchObject({ name: "AbortError", message: "dashboard stopped review" });
});
test("production command runner kills output-overflow processes", async () => {
  const request = (args: readonly string[], limits: Record<string, number>) =>
    bunCommandRunner({ command: "bun", args, env: process.env, ...limits });
  await expect(request(["-e", "process.stdout.write('x'.repeat(32))"], { maxStdoutBytes: 16 })).rejects.toMatchObject({
    kind: "stdout_overflow",
  });
  await expect(request(["-e", "process.stderr.write('x'.repeat(32))"], { maxStderrBytes: 16 })).rejects.toMatchObject({
    kind: "stderr_overflow",
  });
});
test("production command runner can drain unbounded review output without retaining it", async () => {
  const result = await bunCommandRunner({
    command: "bun",
    args: ["-e", "process.stdout.write('x'.repeat(32)); process.stderr.write('y'.repeat(32))"],
    env: process.env,
    maxStdoutBytes: 16,
    maxStderrBytes: 16,
    discardOutput: true,
  });
  expect(result).toMatchObject({ exitCode: 0, stdout: "", stderr: "" });
});
test("production command runner retains bounded diagnostic tails without terminating", async () => {
  const result = await bunCommandRunner({
    command: "bun",
    args: ["-e", "process.stdout.write('a'.repeat(16) + 'b'.repeat(16)); process.stderr.write('c'.repeat(32))"],
    env: process.env,
    maxStdoutBytes: 16,
    maxStderrBytes: 16,
    truncateOutput: true,
  });
  expect(result).toMatchObject({ exitCode: 0, stdout: "b".repeat(16), stderr: "c".repeat(16) });
});
test("production command runner cancels locked continuous streams without hanging", async () => {
  const request = (script: string, options: Record<string, number>) =>
    bunCommandRunner({ command: "bun", args: ["-e", script], env: process.env, ...options });
  const started = performance.now();
  await expect(
    request("process.stdout.write('x'); setInterval(() => process.stdout.write('x'), 1)", { timeoutMs: 20 }),
  ).rejects.toMatchObject({ kind: "timeout" });
  await expect(
    request("setInterval(() => process.stderr.write('x'.repeat(32)), 1)", { maxStderrBytes: 16 }),
  ).rejects.toMatchObject({ kind: "stderr_overflow" });
  expect(performance.now() - started).toBeLessThan(1_000);
});
test("production command runner completes SIGKILL escalation after its leader exits", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-command-"));
  const pidFile = join(directory, "descendant.pid");
  const controller = new AbortController();
  let descendantPid: number | undefined;
  let drained: Promise<unknown> | undefined;
  try {
    const running = bunCommandRunner({
      command: "bun",
      args: [
        "-e",
        "Bun.spawn(['bun', '-e', \"process.on('SIGTERM', () => {}); await Bun.write(process.env.PID_FILE!, String(process.pid) + String.fromCharCode(10)); setInterval(() => {}, 1_000)\"]); setInterval(() => {}, 1_000)",
      ],
      env: { ...process.env, PID_FILE: pidFile },
      signal: controller.signal,
      timeoutMs: 5_000,
    });
    drained = running.catch(() => undefined);
    const readyDeadline = Date.now() + 3_000;
    while (Date.now() < readyDeadline) {
      const record = await readFile(pidFile, "utf8").catch(() => "");
      const pid = /^\d+\n$/.test(record) ? Number(record.trim()) : Number.NaN;
      if (Number.isSafeInteger(pid) && pid > 1) {
        descendantPid = pid;
        break;
      }
      await Bun.sleep(10);
    }
    expect(descendantPid).toBeDefined();
    controller.abort(new DOMException("ready descendant escalation", "AbortError"));
    await expect(running).rejects.toMatchObject({ name: "AbortError", message: "ready descendant escalation" });
    const status = await readFile(`/proc/${descendantPid}/stat`, "utf8").catch(() => "");
    expect(["", "Z"]).toContain(status === "" ? "" : (status.split(" ")[2] ?? ""));
  } finally {
    controller.abort();
    await drained;
    if (descendantPid !== undefined && Number.isSafeInteger(descendantPid) && descendantPid > 1) {
      try {
        process.kill(descendantPid, "SIGKILL");
      } catch {}
    }
    await rm(directory, { recursive: true, force: true });
  }
});
const widget = {
  id: "acme/widget",
  provider: "github",
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
};
test("configuration rejects non-GitHub provider declarations in JSON and TOML", () => {
  expect(() => parseConfig({ providers: { gitlab: { apiUrl: "https://gitlab.com" } } })).toThrow(
    new ConfigError("providers.gitlab: is not supported"),
  );

  expect(() =>
    loadConfigText(`
[providers.gitlab]
apiUrl = "https://gitlab.com"
`),
  ).toThrow(new ConfigError("providers.gitlab: is not supported"));

  expect(() => parseRepository({ ...widget, provider: "gitlab", externalId: "1" })).toThrow(
    new ConfigError("repository.provider: must be a supported provider"),
  );
});
test("repository settings keep GitHub owner/name as the repository full_name identity", () => {
  expect(parseRepository(widget).externalId).toBe("acme/widget");
});
test("repository settings reject removed merge-mode configuration", () => {
  expect(() => parseRepository({ ...widget, mergeMode: "review_only" })).toThrow(
    new ConfigError("repository.mergeMode: is not supported"),
  );
});
test("configuration rejects removed Pi keys as unknown", () => {
  const base = { providers: {} };
  expect(() => parseConfig({ ...base, pi_harness_approval_manifest: "/approval.json" })).toThrow(
    new ConfigError("config.pi_harness_approval_manifest: is not supported"),
  );
  expect(() => parseConfig({ ...base, pi_harness_profile: "pi-v1" })).toThrow(
    new ConfigError("config.pi_harness_profile: is not supported"),
  );
  expect(() => parseRepository({ ...widget, piHarnessEnabled: false })).toThrow(
    new ConfigError("repository.piHarnessEnabled: is not supported"),
  );
  expect(() =>
    loadConfigText(`
pi_harness_profile = "pi-v1"

[providers.github]
`),
  ).toThrow(new ConfigError("config.pi_harness_profile: is not supported"));
});

test("shipped configuration example is Pi-free and carries no ignored keys", async () => {
  const [example, service] = await Promise.all([
    readFile("config/parang.example.toml", "utf8"),
    readFile("systemd/parang.service", "utf8"),
  ]);
  expect(example.toLowerCase()).not.toContain("pi_");
  expect(example.toLowerCase()).not.toContain("piharness");
  expect(service).not.toContain("parang-pi-harness-token");
  expect(loadConfigText(example).warnings).toBeUndefined();
});
