import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedRepositoryPolicies } from "../src/cli/daemon/run.js";
import {
  type CliIo,
  createProductionRepositoryCliApiFromEnvironment,
  type RepositoryCliApi,
  runCli,
} from "../src/cli/main.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import {
  createProductionRepositoryCliApi,
  createRepositoryHostBindingCliApi,
  type RepositoryHostBindingCliApi,
} from "../src/cli/repository-api.js";
import type { ParangConfig, RepositoryConfig } from "../src/config/types.js";
import type { GhGateway, PullRequestCheck } from "../src/github-user/gh-gateway.js";
import { getPullRequestRestChecks } from "../src/github-user/gh-gateway-pr.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import type { CommandRunner } from "../src/github-user/types.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { ciAuthorizationFingerprint } from "../src/runtime/production-command.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  type LegacyPublicationPublisherAttestationRequestV2,
  type LegacyRepositoryHostBindingRequestV1,
  makeDescriptionSnapshotKey,
  publicationActionKeyV2,
  publicationBodyDigestV2,
  publicationMarkerV2,
} from "../src/storage/repository-types.js";

function fakeIo(): { io: CliIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: { writeStdout: (value) => stdout.push(value), writeStderr: (value) => stderr.push(value) },
    stdout,
    stderr,
  };
}

const repository: RepositoryConfig = {
  id: "widget",
  provider: "github",
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  useWebhook: false,
  ciSource: "rest_check_runs",
  requirePassedCi: true,
  requiredCiChecks: [],
  commentOnSelfReview: true,
};

const hostBinding: LegacyRepositoryHostBindingRequestV1 = {
  repositoryId: "widget",
  expectedIdentity: { id: "widget", provider: "github", externalId: "acme/widget" },
  fromHost: null,
  toHost: "github.enterprise.example",
  operator: "operator@example.com",
  reason: "Verified legacy repository ownership",
  requestReceiptId: "legacy-host-receipt-1",
};

function bindHostArguments(host = hostBinding.toHost): string[] {
  return [
    "repo",
    "bind-host",
    "--id",
    hostBinding.repositoryId,
    "--provider",
    hostBinding.expectedIdentity.provider,
    "--external-id",
    hostBinding.expectedIdentity.externalId,
    "--host",
    host,
    "--operator",
    hostBinding.operator,
    "--reason",
    hostBinding.reason,
    "--receipt-id",
    hostBinding.requestReceiptId,
  ];
}

test("CLI bind-host passes the exact durable identity and operator attestation", async () => {
  const calls: LegacyRepositoryHostBindingRequestV1[] = [];
  const receipt = { ...hostBinding, schemaVersion: 1 as const, createdAt: "2026-10-27T00:00:00.000Z" };
  const api: RepositoryCliApi = {
    add: () => {
      throw new Error("Unexpected add");
    },
    remove: () => {
      throw new Error("Unexpected remove");
    },
    list: () => {
      throw new Error("Unexpected list");
    },
    status: () => {
      throw new Error("Unexpected status");
    },
    bindLegacyRepositoryHostV1: (request) => {
      calls.push(request);
      return receipt;
    },
  };
  const output = fakeIo();
  expect(await runCli(bindHostArguments(), { repositories: api, io: output.io })).toBe(0);
  expect(calls).toEqual([hostBinding]);
  expect(output.stdout.map((line) => JSON.parse(line))).toEqual([{ binding: receipt }]);
  expect(output.stderr).toEqual([]);

  const valid = bindHostArguments();
  const malformed: string[][] = [
    [...valid, "--unknown", "value"],
    [...valid, "--id", "duplicate"],
    [...valid, "--reason"],
    [...valid, "positional", "value"],
    valid.map((value) => (value === "github" ? "gitlab" : value)),
    valid.map((value) => (value === "--host" ? "--host=github.enterprise.example" : value)),
  ];
  for (let index = 2; index < valid.length; index += 2) {
    malformed.push([...valid.slice(0, index), ...valid.slice(index + 2)]);
    for (const value of ["", " ", " trailing ", "bad\nvalue", "--another-flag", "x".repeat(2_001)]) {
      const invalid = [...valid];
      invalid[index + 1] = value;
      malformed.push(invalid);
    }
  }
  for (const args of malformed) {
    const rejected = fakeIo();
    expect(await runCli(args, { repositories: api, io: rejected.io })).toBe(2);
    expect(rejected.stdout).toEqual([]);
    expect(JSON.parse(rejected.stderr[0]!).error.code).toBe("USAGE");
  }
  expect(calls).toEqual([hostBinding]);
});

test("production CLI binds only the exact configured canonical host without GitHub or webhook calls", async () => {
  for (const apiUrl of [undefined, "https://api.github.com", "https://github.enterprise.example:8443"]) {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      repositories.upsertRepository({ ...repository, useWebhook: true });
      const calls: unknown[] = [];
      const runner: CommandRunner = async (request) => {
        calls.push(request);
        throw new Error("Host binding must not call GitHub");
      };
      const config: ParangConfig = {
        providers: apiUrl === undefined ? {} : { github: { apiUrl } },
        repositories: [repository],
      };
      const api = createProductionRepositoryCliApiFromEnvironment(
        config,
        repositories,
        { PARANG_GITHUB_USER_TOKEN: "unused-host-binding-token" },
        runner,
      );
      const host = apiUrl?.includes("enterprise") ? "github.enterprise.example:8443" : "github.com";
      for (const mismatch of ["other.example", host.toUpperCase(), `https://${host}`, `${host}/`, "api.github.com"]) {
        const output = fakeIo();
        expect(await runCli(bindHostArguments(mismatch), { repositories: api, io: output.io })).toBe(2);
        expect(JSON.parse(output.stderr[0]!).error.code).toBe("CONFIG_INVALID");
        expect(database.sqlite.query("SELECT github_host FROM repositories").get()).toEqual({ github_host: null });
        expect(database.sqlite.query("SELECT * FROM legacy_repository_host_bindings_v1").all()).toEqual([]);
      }
      const staleIdentity = bindHostArguments(host);
      staleIdentity[7] = "another/repository";
      const rejected = fakeIo();
      expect(await runCli(staleIdentity, { repositories: api, io: rejected.io })).toBe(1);
      expect(JSON.parse(rejected.stderr[0]!).error.message).toContain("identity mismatch");
      const output = fakeIo();
      expect(await runCli(bindHostArguments(host), { repositories: api, io: output.io })).toBe(0);
      expect(JSON.parse(output.stdout[0]!).binding).toEqual({
        ...hostBinding,
        toHost: host,
        schemaVersion: 1,
        createdAt: expect.any(String),
      });
      expect(
        database.sqlite
          .query("SELECT github_host, review_config_id, policy_digest, use_webhook FROM repositories")
          .get(),
      ).toEqual({ github_host: host, review_config_id: null, policy_digest: null, use_webhook: 1 });
      expect(calls).toEqual([]);
    } finally {
      database.close();
    }
  }
});

test("bin bind-host bypasses policy seeding while ordinary repo and review commands still seed", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-cli-bind-host-"));
  const databasePath = join(root, "state.sqlite");
  const configPath = join(root, "config.json");
  try {
    const database = new ParangDatabase(databasePath);
    try {
      new Repositories(database).upsertRepository(repository);
    } finally {
      database.close();
    }
    await Bun.write(
      configPath,
      JSON.stringify({
        providers: { github: { apiUrl: `https://${hostBinding.toHost}` } },
        repositories: [{ ...repository, id: "configured-only", externalId: "acme/other", name: "other" }],
      }),
    );
    const invoke = async (args: string[]) => {
      const environment: Record<string, string | undefined> = {
        ...process.env,
        PARANG_DATABASE_PATH: databasePath,
        PARANG_CONFIG_PATH: configPath,
      };
      if (args[0] === "repo" && args[1] === "bind-host") delete environment.PARANG_GITHUB_USER_TOKEN;
      else environment.PARANG_GITHUB_USER_TOKEN = "unused-host-binding-token";
      const child = Bun.spawn([process.execPath, new URL("../src/cli/bin.ts", import.meta.url).pathname, ...args], {
        env: environment,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { exitCode, stdout, stderr };
    };
    for (const args of [
      ["repo", "list"],
      ["review", "status"],
      ["repo", "bind-host-extra"],
      ["repo", "recovery-list-extra"],
      ["repo", "attest-publication-extra"],
    ]) {
      const result = await invoke(args);
      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stderr).error.message).toContain("use repo bind-host");
    }
    const malformed = await invoke(bindHostArguments().slice(0, -2));
    expect(malformed.exitCode).toBe(2);
    expect(JSON.parse(malformed.stderr).error.code).toBe("USAGE");
    const bound = await invoke(bindHostArguments());
    expect(bound.exitCode).toBe(0);
    expect(bound.stderr).toBe("");
    expect(JSON.parse(bound.stdout).binding).toMatchObject(hostBinding);
    const unseeded = new ParangDatabase(databasePath);
    try {
      expect(
        unseeded.sqlite.query("SELECT id, github_host, review_config_id, policy_digest FROM repositories").all(),
      ).toEqual([{ id: repository.id, github_host: hostBinding.toHost, review_config_id: null, policy_digest: null }]);
    } finally {
      unseeded.close();
    }
    const listed = await invoke(["repo", "list"]);
    expect(listed.exitCode).toBe(0);
    expect(listed.stderr).toBe("");
    expect(JSON.parse(listed.stdout).repositories.map((item: RepositoryConfig) => item.id)).toEqual([
      "configured-only",
      "widget",
    ]);
    const seeded = new ParangDatabase(databasePath);
    try {
      expect(
        seeded.sqlite.query("SELECT review_config_id, policy_digest FROM repositories WHERE id = 'widget'").get(),
      ).toEqual({ review_config_id: expect.any(String), policy_digest: expect.any(String) });
    } finally {
      seeded.close();
    }
    const status = await invoke(["review", "status"]);
    expect(status.exitCode).toBe(0);
    expect(status.stderr).toBe("");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const publisherAttestation: LegacyPublicationPublisherAttestationRequestV2 = {
  intentId: "legacy-intent",
  actionId: "legacy-action",
  identityDigest: "a".repeat(64),
  actionKey: "legacy-action-key",
  bodyDigest: "b".repeat(64),
  publicationTarget: "formal_review",
  publicationProtocol: "github_review_v1",
  marker: "<!-- parang:exact-marker -->",
  postFencedAt: "2026-10-26",
  publisherUserId: "900719925474099312345",
  publisherLogin: "publisher[bot]",
  publisherHost: "github.com",
  operator: "oncall@example.test",
  reason: "Verified retained publisher evidence",
  evidenceReference: "audit://incident-35/exact-intent",
  requestReceiptId: "legacy-publisher-35",
};

function attestPublicationArguments(input = publisherAttestation): string[] {
  return [
    "repo",
    "attest-publication",
    "--intent-id",
    input.intentId,
    "--action-id",
    input.actionId,
    "--identity-digest",
    input.identityDigest,
    "--action-key",
    input.actionKey,
    "--body-digest",
    input.bodyDigest,
    "--target",
    input.publicationTarget,
    "--protocol",
    input.publicationProtocol,
    "--marker",
    input.marker,
    "--post-fenced-at",
    input.postFencedAt,
    "--publisher-user-id",
    input.publisherUserId,
    "--publisher-login",
    input.publisherLogin,
    "--publisher-host",
    input.publisherHost,
    "--operator",
    input.operator,
    "--reason",
    input.reason,
    "--evidence-reference",
    input.evidenceReference,
    "--receipt-id",
    input.requestReceiptId,
    ...(input.legacyReceiptId == null ? [] : ["--legacy-receipt-id", input.legacyReceiptId]),
    ...(input.prePostReceiptId == null ? [] : ["--pre-post-receipt-id", input.prePostReceiptId]),
  ];
}

test("CLI recovery inspection and attestation validate exact arguments and emit storage receipts", async () => {
  const requests: LegacyPublicationPublisherAttestationRequestV2[] = [];
  let inspections = 0;
  const receipt = {
    ...publisherAttestation,
    repositoryId: repository.id,
    marker: "exact-marker",
    createdAt: "2026-10-27",
  };
  const api = {
    listLegacyPublicationPublisherAttestationCandidatesV2() {
      inspections++;
      return [];
    },
    attestLegacyPublicationPublisherV2(input: LegacyPublicationPublisherAttestationRequestV2) {
      requests.push(input);
      return receipt;
    },
  };
  const output = fakeIo();
  expect(await runCli(["repo", "recovery-list"], { repositories: api, io: output.io })).toBe(0);
  expect(await runCli(attestPublicationArguments(), { repositories: api, io: output.io })).toBe(0);
  const mixedCase = { ...publisherAttestation, publisherLogin: "LegacyOwner" };
  expect(await runCli(attestPublicationArguments(mixedCase), { repositories: api, io: output.io })).toBe(0);
  expect(output.stdout.map((line) => JSON.parse(line))).toEqual([
    { candidates: [], nextCursor: null },
    { attestation: receipt },
    { attestation: receipt },
  ]);
  expect(output.stderr).toEqual([]);
  expect(requests).toEqual([publisherAttestation, mixedCase]);
  const valid = attestPublicationArguments();
  const malformed = [
    [...valid, "--unknown", "value"],
    [...valid, "--intent-id", "duplicate"],
    [...valid, "--reason"],
    [...valid, "positional", "value"],
  ];
  for (let index = 2; index < valid.length; index += 2) {
    malformed.push([...valid.slice(0, index), ...valid.slice(index + 2)]);
    for (const value of ["", " ", " trailing ", "bad\nvalue", "--another-flag", "é".repeat(1_001)]) {
      const invalid = [...valid];
      invalid[index + 1] = value;
      malformed.push(invalid);
    }
  }
  for (const change of [
    { identityDigest: "A".repeat(64) },
    { identityDigest: "a".repeat(63) },
    { bodyDigest: "z".repeat(64) },
    { publisherLogin: "-invalid" },
    ...["0", "00", "01", "-1", "+1", "1.0", "1e3", "１２", "NaN"].map((publisherUserId) => ({ publisherUserId })),
    { requestReceiptId: "unsafe receipt" },
  ])
    malformed.push(attestPublicationArguments({ ...publisherAttestation, ...change }));
  for (const [flag, value] of [
    ["--target", "review"],
    ["--protocol", "github_review_v2"],
  ]) {
    const invalid = [...valid];
    invalid[invalid.indexOf(flag!) + 1] = value!;
    malformed.push(invalid);
  }
  for (const args of [...malformed, ["repo", "recovery-list", "extra"], ["repo", "recovery-list", "--limit", "1"]]) {
    const rejected = fakeIo();
    expect(await runCli(args, { repositories: api, io: rejected.io })).toBe(2);
    expect(rejected.stdout).toEqual([]);
    expect(JSON.parse(rejected.stderr[0]!).error.code).toBe("USAGE");
  }
  expect(inspections).toBe(1);
  expect(requests).toEqual([publisherAttestation, mixedCase]);
});

test("CLI recovery listing forwards stable cursors and rejects malformed cursors", async () => {
  const calls: Array<[number | undefined, string | undefined]> = [];
  const api = {
    listLegacyPublicationPublisherAttestationCandidatesV2(limit?: number, afterActionId?: string) {
      calls.push([limit, afterActionId]);
      return afterActionId === undefined
        ? Array.from({ length: 101 }, (_, index) => ({ actionId: `action-${index}` }))
        : [{ actionId: "action-100" }];
    },
  } as unknown as RepositoryHostBindingCliApi;
  const output = fakeIo();
  expect(await runCli(["repo", "recovery-list"], { repositories: api, io: output.io })).toBe(0);
  const first = JSON.parse(output.stdout[0]!);
  expect(first.candidates).toHaveLength(100);
  expect(first.nextCursor).toBe(`v1.${Buffer.from("action-99").toString("base64url")}`);
  expect(
    await runCli(["repo", "recovery-list", "--cursor", first.nextCursor], { repositories: api, io: output.io }),
  ).toBe(0);
  expect(JSON.parse(output.stdout[1]!)).toEqual({ candidates: [{ actionId: "action-100" }], nextCursor: null });
  expect(calls).toEqual([
    [101, undefined],
    [101, "action-99"],
  ]);
  for (const cursor of ["=", "v1.A", `v1.${Buffer.from("bad\nvalue").toString("base64url")}`]) {
    const rejected = fakeIo();
    expect(await runCli(["repo", "recovery-list", "--cursor", cursor], { repositories: api, io: rejected.io })).toBe(2);
    expect(JSON.parse(rejected.stderr[0]!).error.code).toBe("USAGE");
  }
  expect(calls).toHaveLength(2);
});

test("storage-only publisher adapter requires the exact configured canonical host", async () => {
  for (const apiUrl of [undefined, "https://api.github.com", "https://github.enterprise.example:8443"]) {
    const requests: LegacyPublicationPublisherAttestationRequestV2[] = [];
    const host = apiUrl?.includes("enterprise") ? "github.enterprise.example:8443" : "github.com";
    const api = createRepositoryHostBindingCliApi(
      {
        providers: apiUrl === undefined ? {} : { github: { apiUrl } },
        repositories: [],
      },
      {
        attestLegacyPublicationPublisherV2(input: LegacyPublicationPublisherAttestationRequestV2) {
          requests.push(input);
          return { ...input, repositoryId: repository.id, marker: "exact-marker", createdAt: "2026-10-27" };
        },
      } as unknown as Repositories,
    );
    for (const publisherHost of [
      "other.example",
      host.toUpperCase(),
      `https://${host}`,
      `${host}/`,
      "api.github.com",
    ]) {
      const output = fakeIo();
      expect(
        await runCli(attestPublicationArguments({ ...publisherAttestation, publisherHost }), {
          repositories: api,
          io: output.io,
        }),
      ).toBe(2);
      expect(JSON.parse(output.stderr[0]!).error.code).toBe("CONFIG_INVALID");
    }
    expect(requests).toEqual([]);
    const output = fakeIo();
    expect(
      await runCli(attestPublicationArguments({ ...publisherAttestation, publisherHost: host }), {
        repositories: api,
        io: output.io,
      }),
    ).toBe(0);
    expect(requests).toEqual([{ ...publisherAttestation, publisherHost: host }]);
  }
});

test("CLI passes exact v1 evidence references and fence spelling to the v2 storage API", async () => {
  const input = {
    ...publisherAttestation,
    publisherUserId: "1",
    postFencedAt: "2026-10-26T12:34:56.123+00:00",
    legacyReceiptId: "historical-v1-receipt",
    prePostReceiptId: "runtime/pre-post-receipt",
  };
  const requests: LegacyPublicationPublisherAttestationRequestV2[] = [];
  const api = createRepositoryHostBindingCliApi({ providers: {}, repositories: [] }, {
    listLegacyPublicationPublisherAttestationCandidatesV2: () => [],
    attestLegacyPublicationPublisherV2(request: LegacyPublicationPublisherAttestationRequestV2) {
      requests.push(request);
      return { ...request, repositoryId: repository.id, createdAt: "2026-10-27" };
    },
  } as unknown as Repositories);
  const output = fakeIo();
  expect(await runCli(["repo", "recovery-list"], { repositories: api, io: output.io })).toBe(0);
  expect(await runCli(attestPublicationArguments(input), { repositories: api, io: output.io })).toBe(0);
  expect(requests).toEqual([input]);
  expect(output.stderr).toEqual([]);
  for (const flag of ["--legacy-receipt-id", "--pre-post-receipt-id"]) {
    for (const value of ["", " padded ", "bad\nreference", "a".repeat(257)]) {
      const args = attestPublicationArguments(input);
      args[args.indexOf(flag) + 1] = value;
      const rejected = fakeIo();
      expect(await runCli(args, { repositories: api, io: rejected.io })).toBe(2);
      expect(rejected.stdout).toEqual([]);
    }
  }
  expect(requests).toEqual([input]);
});

test("runbook documents stable account evidence and configured login admission boundary", async () => {
  const runbook = await Bun.file(new URL("../docs/rollout-runbook.md", import.meta.url)).text();
  for (const text of [
    "--publisher-user-id",
    "--post-fenced-at",
    "--legacy-receipt-id",
    "--pre-post-receipt-id",
    "canonical positive",
    "decimal string scoped to the exact publisher host",
    "historical account ID evidence",
    "read-only reconciliation only",
    "unknown IDs or protocol remain inconclusive",
    "PARANG_GITHUB_USER_LOGIN",
    "pin remains an admission guard: update it after an account",
    "rename",
    "계정 이름 변경",
    "현재 로그인/토큰",
  ])
    expect(runbook).toContain(text);
});

test("bin Enterprise host binding and recovery are tokenless, pre-seed and preserve fenced publication state", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-cli-recovery-"));
  const databasePath = join(root, "state.sqlite");
  const configPath = join(root, "config.json");
  try {
    const database = new ParangDatabase(databasePath);
    let input: LegacyPublicationPublisherAttestationRequestV2;
    let before: unknown[][];
    const tables = [
      "repositories",
      "review_publication_intents",
      "action_reservations",
      "review_jobs",
      "legacy_publication_publishers_v1",
      "publication_pre_post_publishers_v1",
    ];
    try {
      const repositories = new Repositories(database);
      repositories.upsertRepository({
        ...repository,
        githubHost: hostBinding.toHost,
        reviewConfigId: "legacy-review-config",
        policyDigest: "4".repeat(64),
      });
      const observation = createDescriptionObservationV1({ title: "Legacy publisher", body: "bounded description" });
      const snapshot = {
        repositoryId: repository.id,
        pullRequestNumber: 83,
        headSha: "1".repeat(40),
        baseSha: "2".repeat(40),
        observedDescriptionDigest: observation.observedDescriptionDigest,
        projectionDigest: observation.projection.projectionDigest,
      };
      repositories.insertOrGetReviewDescriptionSnapshot({ ...snapshot, projection: observation.projection });
      const ciSnapshotId = repositories.recordCiSnapshot(
        repository.id,
        snapshot.pullRequestNumber,
        snapshot.headSha,
        "PASSED",
      );
      const job = repositories.enqueueReviewForPassedHead(
        repository.id,
        snapshot.pullRequestNumber,
        snapshot.headSha,
        {
          ...snapshot,
          reviewConfigId: "legacy-review-config",
          policyDigest: "4".repeat(64),
          requestEpoch: "5".repeat(64),
          ciFingerprint: "6".repeat(64),
        },
        ciSnapshotId,
        true,
        0,
        "manual",
      );
      const running = repositories.claimNextReviewJob();
      if (!job || !running?.claimToken || !running.evidenceEpoch || !running.requestEpoch || !running.ciFingerprint)
        throw new Error("expected publication owner");
      const identity = {
        ...snapshot,
        channel: "ci_failure" as const,
        verdict: "APPROVED" as const,
        evidenceEpoch: running.evidenceEpoch,
        requestEpoch: running.requestEpoch,
        ciFingerprint: running.ciFingerprint,
        reviewConfigId: "legacy-review-config",
        policyDigest: "4".repeat(64),
        descriptionSnapshotKey: makeDescriptionSnapshotKey(snapshot),
      };
      const body = `Private legacy review\n${publicationMarkerV2(identity)}`;
      // Model a pre-v92 fence, then restore every current admission guard.
      const historicalGuards = [
        "review_publication_intents_publisher_insert_v92",
        "review_publication_intents_publisher_seal_v92",
        "action_reservations_publisher_fence_v92",
      ].map((name) => {
        const trigger = database.sqlite
          .query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?")
          .get(name)!;
        database.sqlite.exec(`DROP TRIGGER ${name}`);
        return trigger.sql;
      });
      const intent = repositories.materializePublicationIntentV2({
        ...identity,
        body,
        publisherUserId: publisherAttestation.publisherUserId,
        publisherLogin: publisherAttestation.publisherLogin,
        publisherHost: hostBinding.toHost,
      });
      database.sqlite
        .query("UPDATE review_publication_intents SET publisher_user_id = NULL WHERE id = ?")
        .run(intent.intentId);
      database.sqlite.query("UPDATE repositories SET github_host = NULL WHERE id = ?").run(repository.id);
      database.sqlite.query("UPDATE review_publication_intents SET state = 'ACTIVE' WHERE id = ?").run(intent.intentId);
      database.sqlite
        .query(`UPDATE action_reservations SET state = 'RESERVED', owner_job_id = ?, owner_job_epoch = ?,
          owner_claim_token = ? WHERE id = ?`)
        .run(running.id, running.evidenceEpoch, running.claimToken, intent.actionId);
      database.sqlite
        .query(`UPDATE action_reservations SET state = 'POST_FENCED', publication_target = 'formal_review',
        publication_protocol = 'github_review_v1', post_fenced_at = '2026-10-26' WHERE id = ?`)
        .run(intent.actionId);
      for (const sql of historicalGuards) database.sqlite.exec(sql);
      input = {
        ...publisherAttestation,
        ...intent,
        marker: publicationMarkerV2(identity),
        publisherHost: hostBinding.toHost,
        legacyReceiptId: "historical-publisher-receipt",
        actionKey: publicationActionKeyV2(identity),
        bodyDigest: publicationBodyDigestV2(body),
      };
      // Historical data-only evidence, never the retired v1 attestation write API.
      database.sqlite
        .query(`INSERT INTO legacy_publication_publishers_v1 (
        request_receipt_id, intent_id, action_id, repository_id, identity_digest, action_key,
        body_digest, marker, publication_target, publication_protocol, publisher_login,
        publisher_host, operator, reason, evidence_reference, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          input.legacyReceiptId!,
          input.intentId,
          input.actionId,
          repository.id,
          input.identityDigest,
          input.actionKey,
          input.bodyDigest,
          input.marker,
          input.publicationTarget,
          input.publicationProtocol,
          input.publisherLogin,
          input.publisherHost,
          input.operator,
          input.reason,
          input.evidenceReference,
          "2026-10-26",
        );
      before = tables.map((table) => database.sqlite.query(`SELECT * FROM ${table}`).all());
    } finally {
      database.close();
    }
    await Bun.write(
      configPath,
      JSON.stringify({
        providers: { github: { apiUrl: `https://${hostBinding.toHost}` } },
        repositories: [{ ...repository, id: "configured-only" }],
      }),
    );
    const invoke = async (args: string[]) => {
      const environment: Record<string, string | undefined> = {
        ...process.env,
        PARANG_DATABASE_PATH: databasePath,
        PARANG_CONFIG_PATH: configPath,
      };
      delete environment.PARANG_GITHUB_USER_TOKEN;
      const child = Bun.spawn([process.execPath, new URL("../src/cli/bin.ts", import.meta.url).pathname, ...args], {
        env: environment,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      return { exitCode, stdout, stderr };
    };
    const unbound = await invoke(["repo", "recovery-list"]);
    expect(unbound.exitCode).toBe(0);
    expect(JSON.parse(unbound.stdout).candidates).toEqual([]);
    const bound = await invoke(bindHostArguments());
    expect(bound.exitCode).toBe(0);
    expect(bound.stderr).toBe("");
    expect(JSON.parse(bound.stdout).binding).toMatchObject(hostBinding);
    expect(await invoke(bindHostArguments())).toEqual(bound);
    const boundDatabase = new ParangDatabase(databasePath);
    try {
      expect(tables.map((table) => boundDatabase.sqlite.query(`SELECT * FROM ${table}`).all())).toEqual([
        [{ ...(before[0]![0] as object), github_host: hostBinding.toHost }],
        ...before.slice(1),
      ]);
      before = tables.map((table) => boundDatabase.sqlite.query(`SELECT * FROM ${table}`).all());
      expect(boundDatabase.sqlite.query("SELECT * FROM legacy_repository_host_bindings_v1").all()).toHaveLength(1);
    } finally {
      boundDatabase.close();
    }
    const listed = await invoke(["repo", "recovery-list"]);
    expect(listed.exitCode).toBe(0);
    expect(listed.stderr).toBe("");
    expect(JSON.parse(listed.stdout).candidates).toEqual([
      expect.objectContaining({
        intentId: input.intentId,
        actionId: input.actionId,
        publisherLogin: input.publisherLogin,
        publisherHost: input.publisherHost,
        actionState: "POST_FENCED",
        publisherAttestationReceiptId: null,
        marker: input.marker,
        postFencedAt: input.postFencedAt,
        legacyReceiptId: input.legacyReceiptId,
        prePostReceiptId: null,
      }),
    ]);
    expect(listed.stdout).not.toContain("Private legacy review");
    for (const change of [
      { intentId: "wrong-intent" },
      { actionId: "wrong-action" },
      { identityDigest: "c".repeat(64) },
      { actionKey: "wrong-key" },
      { bodyDigest: "d".repeat(64) },
      { marker: "<!-- parang:wrong-marker -->" },
      { postFencedAt: "2026-10-26T00:00:00.000Z" },
      { publicationTarget: "pr_comment" as const },
      { publisherLogin: "wrong-publisher" },
      { legacyReceiptId: "wrong-v1-receipt" },
      { legacyReceiptId: null },
      { prePostReceiptId: "unexpected-pre-post-receipt" },
    ]) {
      const rejected = await invoke(attestPublicationArguments({ ...input, ...change }));
      expect(rejected.exitCode).not.toBe(0);
      expect(rejected.stdout).toBe("");
    }
    const attested = await invoke(attestPublicationArguments(input));
    expect(attested.exitCode).toBe(0);
    expect(attested.stderr).toBe("");
    expect(JSON.parse(attested.stdout).attestation).toMatchObject(input);
    const repeated = await invoke(attestPublicationArguments(input));
    expect(repeated).toEqual(attested);
    for (const change of [
      { publisherUserId: "2" },
      { operator: "different-operator" },
      { reason: "different evidence claim" },
      { evidenceReference: "audit://different-evidence" },
      { requestReceiptId: "different-receipt" },
    ]) {
      const rejected = await invoke(attestPublicationArguments({ ...input, ...change }));
      expect(rejected.exitCode).not.toBe(0);
      expect(rejected.stdout).toBe("");
    }
    const inspected = await invoke(["repo", "recovery-list"]);
    expect(JSON.parse(inspected.stdout).candidates[0].publisherAttestationReceiptId).toBe(input.requestReceiptId);
    const unchanged = new ParangDatabase(databasePath);
    try {
      expect(tables.map((table) => unchanged.sqlite.query(`SELECT * FROM ${table}`).all())).toEqual(before);
      expect(unchanged.sqlite.query("SELECT * FROM legacy_publication_publishers_v1").all()).toHaveLength(1);
      expect(unchanged.sqlite.query("SELECT * FROM legacy_publication_publishers_v2").all()).toHaveLength(1);
    } finally {
      unchanged.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function productionCliRequestFixture(checks: readonly PullRequestCheck[], requirePassedCi = false) {
  const database = new ParangDatabase(":memory:");
  const configuredRepository: RepositoryConfig = { ...repository, requirePassedCi };
  const config: ParangConfig = { providers: {}, repositories: [configuredRepository] };
  const repositories = new Repositories(database);
  seedRepositoryPolicies(config, repositories);
  const headSha = "a".repeat(40);
  const baseSha = "b".repeat(40);
  const gateway = {
    getPullRequest: async () => ({
      number: 7,
      headRefOid: headSha,
      baseRefOid: baseSha,
      baseRefName: "main",
      title: "CI observation",
      body: "Manual request shares exact-head evidence.",
      authorLogin: "author",
      requestedReviewers: [],
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
    }),
    getPullRequestChecks: async () => checks,
  } as unknown as GhGateway;
  const api = createProductionRepositoryCliApi({ config, repositories, gateway, webhookUrl: "", webhookSecret: "" });
  return {
    database,
    repositories,
    api,
    repository: configuredRepository,
    storedRepository: repositories.getEnabledRepository(configuredRepository.id)!,
    headSha,
    baseSha,
  };
}

test("legacy add rejects a concurrently created repository while preserving disabled re-enable", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-legacy-add-race-"));
  const database = new ParangDatabase(join(root, "state.sqlite"));
  const otherDatabase = new ParangDatabase(join(root, "state.sqlite"));
  try {
    const repositories = new Repositories(database);
    const other = new Repositories(otherDatabase);
    const config: ParangConfig = { providers: {}, repositories: [] };
    const gateway = {} as GhGateway;
    const api = createProductionRepositoryCliApi({ config, repositories, gateway, webhookUrl: "", webhookSecret: "" });
    const create = repositories.createRepository.bind(repositories);
    repositories.createRepository = (input) => {
      expect(other.createRepository({ ...input, requirePassedCi: false })).toBe(true);
      return create(input);
    };
    await expect(api.add(repository)).rejects.toMatchObject({ code: "CONFLICT" });
    const stored = other.listRepositories();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ id: repository.id, enabled: true, requirePassedCi: false });

    expect(other.removeRepository(repository.id)).toBe(true);
    const enabled = await api.add({ ...repository, requirePassedCi: false });
    expect(enabled).toMatchObject({ id: repository.id, enabled: true, requirePassedCi: false });
    expect(other.listRepositories()[0]).toMatchObject({ enabled: true, requirePassedCi: false });
  } finally {
    otherDatabase.close();
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("concurrent onboarding rejects a stale same-id and same-slug request", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-onboarding-race-"));
  const database = new ParangDatabase(join(root, "state.sqlite"));
  const otherDatabase = new ParangDatabase(join(root, "state.sqlite"));
  try {
    const repositories = new Repositories(database);
    const other = new Repositories(otherDatabase);
    const config: ParangConfig = { providers: {}, repositories: [] };
    const gateway = {
      run: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ full_name: "acme/widget", default_branch: "main" }),
        stderr: "",
      }),
    } as unknown as GhGateway;
    const winner = createProductionRepositoryCliApi({
      config,
      repositories: other,
      gateway,
      webhookUrl: "",
      webhookSecret: "",
    });
    const loser = createProductionRepositoryCliApi({
      config,
      repositories,
      gateway,
      webhookUrl: "",
      webhookSecret: "",
    });
    const stale = repositories.listRepositories();
    expect(stale).toEqual([]);
    expect((await winner.addFromSlug!("acme/widget", "widget")).outcome).toBe("added");

    const list = repositories.listRepositories.bind(repositories);
    let reads = 0;
    repositories.listRepositories = () => (++reads <= 2 ? stale : list());
    await expect(loser.addFromSlug!("acme/widget", "widget")).rejects.toMatchObject({ code: "CONFLICT" });
    expect(other.listRepositories()).toHaveLength(1);
    expect(other.listRepositories()[0]).toMatchObject({ id: "widget", externalId: "acme/widget", enabled: true });

    other.seedRepository({ ...repository, enabled: false });
    expect(other.listRepositories()[0]!.enabled).toBe(true);
    expect(other.createRepository({ ...repository, id: "another", externalId: "ACME/WIDGET" })).toBe(false);
    expect(other.createRepository({ ...repository, externalId: "acme/another" })).toBe(false);
  } finally {
    otherDatabase.close();
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("repository policy patches merge with the authoritative row after interleaved writes", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-policy-race-"));
  const database = new ParangDatabase(join(root, "state.sqlite"));
  const otherDatabase = new ParangDatabase(join(root, "state.sqlite"));
  try {
    const repositories = new Repositories(database);
    const other = new Repositories(otherDatabase);
    const config: ParangConfig = { providers: {}, repositories: [repository] };
    seedRepositoryPolicies(config, repositories);
    const api = createProductionRepositoryCliApi({
      config,
      repositories,
      gateway: {} as GhGateway,
      webhookUrl: "",
      webhookSecret: "",
    });
    const apply = repositories.applyRepositoryPolicy.bind(repositories);
    let interleave = true;
    repositories.applyRepositoryPolicy = (id, prepare) => {
      if (interleave) {
        interleave = false;
        const stale = repositories.listRepositories().find((item) => item.id === id)!;
        expect(stale.enabled).toBe(true);
        expect(stale.requirePassedCi).toBe(true);
        expect(stale.webhookId).toBeUndefined();
        expect(other.removeRepository(id)).toBe(true);
        otherDatabase.sqlite
          .query(`UPDATE repositories SET require_passed_ci = 0, webhook_id = 123,
          webhook_url = 'https://example.com/new-hook', webhook_state = 'cleanup_pending',
          webhook_last_error = 'retry', webhook_attempts = 3 WHERE id = ?`)
          .run(id);
      }
      return apply(id, prepare);
    };

    const updated = await api.update!(repository.id, { commentOnSelfReview: false });
    const stored = other.listRepositories().find((item) => item.id === repository.id)!;
    expect(stored).toMatchObject({
      enabled: false,
      requirePassedCi: false,
      commentOnSelfReview: false,
      useWebhook: false,
      webhookId: 123,
      webhookUrl: "https://example.com/new-hook",
      webhookState: "cleanup_pending",
      webhookLastError: "retry",
      webhookAttempts: 3,
    });
    expect(stored.reviewConfigId).toBe(policyReviewConfigId(stored, config.providers));
    expect(updated.repository.enabled).toBe(false);
    await expect(api.update!(repository.id, { useWebhook: true })).rejects.toMatchObject({ code: "USAGE" });
    expect(other.listRepositories().find((item) => item.id === repository.id)).toEqual(stored);

    const enabled = await api.update!(repository.id, { enabled: true });
    const afterEnable = other.listRepositories().find((item) => item.id === repository.id)!;
    expect(enabled.repository.enabled).toBe(true);
    expect(afterEnable).toMatchObject({ enabled: true, requirePassedCi: false, webhookId: 123 });
    expect(afterEnable.reviewConfigId).toBe(policyReviewConfigId(afterEnable, config.providers));

    repositories.applyRepositoryPolicy = (id, prepare) => {
      expect(repositories.listRepositories().find((item) => item.id === id)!.useWebhook).toBe(false);
      expect(other.setUseWebhookIntent(id, true)).toBe("updated");
      expect(other.completeWebhookLifecycle(id, true, { id: 456, url: "https://example.com/active-hook" })).toBe(true);
      return apply(id, prepare);
    };
    await api.update!(repository.id, { ciSource: "graphql_status_check_rollup" });
    const active = other.listRepositories().find((item) => item.id === repository.id)!;
    expect(active).toMatchObject({
      enabled: true,
      useWebhook: true,
      webhookId: 456,
      webhookUrl: "https://example.com/active-hook",
      webhookState: "enabled",
      ciSource: "graphql_status_check_rollup",
    });
    expect(active.reviewConfigId).toBe(policyReviewConfigId(active, config.providers));
  } finally {
    otherDatabase.close();
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("internal review-worker CLI routes without repository API and rejects arguments", async () => {
  const output = fakeIo();
  const paths: string[] = [];
  const dependencies = {
    io: output.io,
    startReviewWorker: async (path: string) => {
      paths.push(path);
    },
  };
  expect(await runCli(["review-worker"], dependencies)).toBe(0);
  expect(paths).toEqual([process.env.PARANG_CONFIG_PATH ?? "/etc/parang/config.toml"]);
  expect(await runCli(["review-worker", "start"], dependencies)).toBe(2);
  expect(await runCli(["review-worker", "--config", "other.toml"], dependencies)).toBe(2);
  expect(paths).toHaveLength(1);
  expect(output.stdout).toEqual([]);
  expect(output.stderr.map((line) => JSON.parse(line).error.code)).toEqual(["USAGE", "USAGE"]);
});

test("CLI drives repository lifecycle with JSON output through an injected API", async () => {
  const state = new Map<string, RepositoryConfig>();
  const calls: string[] = [];
  const api: RepositoryCliApi = {
    add: (item) => {
      calls.push(`add:${item.id}`);
      state.set(item.id, item);
      return undefined;
    },
    remove: (id) => {
      calls.push(`remove:${id}`);
      return state.delete(id);
    },
    list: () => {
      calls.push("list");
      return [...state.values()];
    },
    status: (id) => {
      calls.push(`status:${id ?? "all"}`);
      return { id, count: state.size };
    },
  };
  const output = fakeIo();
  const dependencies = { repositories: api, io: output.io };

  expect(
    await runCli(
      [
        "repo",
        "add",
        "--id",
        "widget",
        "--provider",
        "github",
        "--external-id",
        "acme/widget",
        "--owner",
        "acme",
        "--name",
        "widget",
        "--default-branch",
        "main",
        "--enabled",
        "true",
      ],
      dependencies,
    ),
  ).toBe(0);
  expect(await runCli(["repo", "list"], dependencies)).toBe(0);
  expect(await runCli(["repo", "status", "widget"], dependencies)).toBe(0);
  expect(await runCli(["repo", "remove", "widget"], dependencies)).toBe(0);

  expect(calls).toEqual(["add:widget", "list", "status:widget", "remove:widget"]);
  expect(output.stderr).toEqual([]);
  expect(output.stdout.map((line) => JSON.parse(line))).toEqual([
    { added: repository },
    { repositories: [repository] },
    { status: { id: "widget", count: 1 } },
    { removed: "widget" },
  ]);
});

test("CLI refuses malformed lifecycle input without calling the repository API", async () => {
  const output = fakeIo();
  let called = false;
  const api: RepositoryCliApi = {
    add: () => {
      called = true;
      return undefined;
    },
    remove: () => {
      called = true;
      return true;
    },
    list: () => {
      called = true;
      return [];
    },
    status: () => {
      called = true;
      return {};
    },
  };

  expect(await runCli(["repo", "add", "--id", "widget"], { repositories: api, io: output.io })).toBe(2);
  expect(called).toBeFalse();
  expect(output.stdout).toEqual([]);
  expect(output.stderr.map((line) => JSON.parse(line))).toEqual([
    { error: { code: "USAGE", message: "--provider is required" } },
  ]);
});
test("CLI persists formal-review repository lifecycle configuration", async () => {
  let added: RepositoryConfig | undefined;
  const output = fakeIo();
  const api: RepositoryCliApi = {
    add: (item) => {
      added = item;
      return undefined;
    },
    remove: () => false,
    list: () => [],
    status: () => ({}),
  };
  expect(
    await runCli(
      [
        "repo",
        "add",
        "--id",
        "widget-review",
        "--provider",
        "github",
        "--external-id",
        "acme/widget",
        "--owner",
        "acme",
        "--name",
        "widget",
        "--default-branch",
        "main",
        "--enabled",
        "true",
        "--comment-on-self-review",
        "false",
      ],
      { repositories: api, io: output.io },
    ),
  ).toBe(0);
  expect(added).toMatchObject({ id: "widget-review", commentOnSelfReview: false });
  expect(output.stderr).toEqual([]);
});
test("CLI production repository lifecycle uses an injected GitHub USER runner and durable state", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const calls: string[][] = [];
    const runner: CommandRunner = async ({ args }) => {
      calls.push([...args]);
      const endpoint = args[1];
      if (endpoint === "user") return { exitCode: 0, stdout: JSON.stringify({ login: "owner" }), stderr: "" };
      if (endpoint === "repos/acme/widget")
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            default_branch: "main",
            allow_squash_merge: true,
            allow_merge_commit: false,
            allow_rebase_merge: false,
          }),
          stderr: "",
        };
      if (endpoint?.includes("/permission"))
        return { exitCode: 0, stdout: JSON.stringify({ permission: "admin" }), stderr: "" };
      if (endpoint?.endsWith("/protection"))
        return { exitCode: 0, stdout: JSON.stringify({ required_status_checks: { contexts: ["CI"] } }), stderr: "" };
      if (endpoint?.includes("/rules/branches/")) return { exitCode: 0, stdout: "[[]]", stderr: "" };
      if (endpoint?.includes("/hooks?") && args.includes("GET"))
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            [{ id: 7, config: { url: "https://parang.example/webhook" }, events: ["pull_request"] }],
          ]),
          stderr: "",
        };
      if (endpoint?.endsWith("/hooks/7") && args.includes("PATCH"))
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            id: 7,
            active: true,
            config: { url: "https://parang.example/webhook" },
            events: ["pull_request"],
          }),
          stderr: "",
        };
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const config: ParangConfig = { providers: {}, repositories: [] };
    const repositories = new Repositories(database);
    const api = createProductionRepositoryCliApiFromEnvironment(
      config,
      repositories,
      {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_GITHUB_USER_LOGIN: "owner",
        PARANG_GITHUB_WEBHOOK_URL: "https://parang.example/webhook",
        PARANG_GITHUB_WEBHOOK_SECRET: "secret",
      },
      runner,
    );
    const output = fakeIo();
    const dependencies = { repositories: api, io: output.io };
    expect(
      await runCli(
        [
          "repo",
          "add",
          "--id",
          "widget",
          "--provider",
          "github",
          "--external-id",
          "acme/widget",
          "--owner",
          "acme",
          "--name",
          "widget",
          "--default-branch",
          "main",
          "--enabled",
          "true",
          "--use-webhook",
          "true",
        ],
        dependencies,
      ),
    ).toBe(0);
    const added = repositories.getEnabledRepository("widget")!;
    if (added.reviewConfigId === undefined) throw new Error("repository add did not populate review policy identity");
    const digest = gjcReviewPolicyDigest();
    expect(added).toMatchObject({ policyDigest: digest });
    const listed = await api.list();
    expect(listed).toMatchObject([{ policyDigest: digest }]);
    expect(JSON.parse(output.stdout[0]!)).toEqual({ added: listed[0] });
    await api.ensureWebhookEvents!(listed[0]!);
    expect(repositories.getEnabledRepository("widget")).toMatchObject({ policyDigest: digest });
    expect(await runCli(["repo", "status", "widget"], dependencies)).toBe(0);
    expect(await runCli(["repo", "remove", "widget"], dependencies)).toBe(0);
    expect(calls.some((args) => args.includes("--input"))).toBeTrue();
    expect(calls.some((args) => args.includes("PATCH"))).toBeTrue();
    expect(calls.some((args) => args.includes("DELETE"))).toBeTrue();
    expect(output.stderr).toEqual([]);
  } finally {
    database.close();
  }
});
test("CLI re-add rejects policy conflicts and reports preserved durable policy when re-enabling", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({
      ...repository,
      enabled: false,
      useWebhook: false,
      requirePassedCi: false,
      requiredCiChecks: ["Build", "Lint"],
      ciSource: "graphql_status_check_rollup",
      commentOnSelfReview: false,
    });
    const calls: unknown[] = [];
    const api = createProductionRepositoryCliApiFromEnvironment(
      { providers: {}, repositories: [] },
      repositories,
      { PARANG_GITHUB_USER_TOKEN: "unused-token" },
      async (request) => {
        calls.push(request);
        throw new Error("Re-enabling must not call GitHub");
      },
    );
    const args = [
      "repo",
      "add",
      "--id",
      "widget",
      "--provider",
      "github",
      "--external-id",
      "acme/widget",
      "--owner",
      "acme",
      "--name",
      "widget",
      "--default-branch",
      "main",
      "--enabled",
      "true",
    ];
    const before = database.sqlite.query("SELECT * FROM repositories").all();
    for (const flags of [
      ["--use-webhook", "true"],
      ["--ci-source", "rest_check_runs"],
      ["--comment-on-self-review", "true"],
    ]) {
      const output = fakeIo();
      expect(await runCli([...args, ...flags], { repositories: api, io: output.io })).toBe(1);
      expect(output.stdout).toEqual([]);
      expect(JSON.parse(output.stderr[0]!).error).toEqual({
        code: "CONFLICT",
        message: expect.stringContaining("repo update"),
      });
      expect(database.sqlite.query("SELECT * FROM repositories").all()).toEqual(before);
      expect(calls).toEqual([]);
    }
    const stored = (await api.list())[0]!;
    for (const patch of [{ requiredCiChecks: [] }, { requirePassedCi: true }]) {
      await expect(api.add({ ...stored, ...patch, enabled: true })).rejects.toMatchObject({ code: "CONFLICT" });
      expect(database.sqlite.query("SELECT * FROM repositories").all()).toEqual(before);
      expect(calls).toEqual([]);
    }
    const output = fakeIo();
    expect(await runCli([...args, "--use-webhook", "false"], { repositories: api, io: output.io })).toBe(0);
    expect(output.stderr).toEqual([]);
    const durable = (await api.list())[0]!;
    expect(JSON.parse(output.stdout[0]!)).toEqual({ added: durable });
    expect(durable).toMatchObject({
      enabled: true,
      useWebhook: false,
      requirePassedCi: false,
      requiredCiChecks: ["Build", "Lint"],
      ciSource: "graphql_status_check_rollup",
      commentOnSelfReview: false,
    });
    expect(calls).toEqual([]);
    const enabled = database.sqlite.query("SELECT * FROM repositories").all();
    const duplicate = fakeIo();
    expect(await runCli(args, { repositories: api, io: duplicate.io })).toBe(1);
    expect(JSON.parse(duplicate.stderr[0]!).error.code).toBe("CONFLICT");
    expect(database.sqlite.query("SELECT * FROM repositories").all()).toEqual(enabled);
    expect(calls).toEqual([]);
  } finally {
    database.close();
  }
});

test("new CLI instances retain SQLite lifecycle changes rather than TOML repository defaults", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const first = new Repositories(database);
    const firstApi: RepositoryCliApi = {
      add: (item) => {
        first.upsertRepository(item);
        return undefined;
      },
      remove: (id) => first.removeRepository(id),
      list: () => first.listRepositories().map(() => repository),
      status: (id) => first.repositoryStatus(id),
    };
    expect(
      await runCli(
        [
          "repo",
          "add",
          "--id",
          "widget",
          "--provider",
          "github",
          "--external-id",
          "acme/widget",
          "--owner",
          "acme",
          "--name",
          "widget",
          "--default-branch",
          "main",
          "--enabled",
          "true",
        ],
        { repositories: firstApi, io: fakeIo().io },
      ),
    ).toBe(0);

    const second = new Repositories(database);
    const secondApi: RepositoryCliApi = {
      add: (item) => {
        second.upsertRepository(item);
        return undefined;
      },
      remove: (id) => second.removeRepository(id),
      list: () => second.listRepositories().map(() => repository),
      status: (id) => second.repositoryStatus(id),
    };
    const output = fakeIo();
    expect(await runCli(["repo", "list"], { repositories: secondApi, io: output.io })).toBe(0);
    expect(JSON.parse(output.stdout[0]!)).toEqual({ repositories: [repository] });
    expect(await runCli(["repo", "remove", "widget"], { repositories: secondApi, io: output.io })).toBe(0);
    expect(second.listEnabledRepositories()).toEqual([]);
  } finally {
    database.close();
  }
});

test("production CLI request persists running CI independently of manual admission and publication authority", async () => {
  const checks: readonly PullRequestCheck[] = [
    { name: "Unit tests", state: "FAILURE", bucket: "fail", link: null, workflow: null, running: false },
    { name: "Integration tests", state: "IN_PROGRESS", bucket: "pending", link: null, workflow: null, running: true },
  ];
  const fixture = productionCliRequestFixture(checks);
  try {
    const description = createDescriptionObservationV1({
      title: "CI observation",
      body: "Manual request shares exact-head evidence.",
    });

    expect(await fixture.api.requestReview!("https://github.com/acme/widget/pull/7")).toEqual({ review: "accepted" });

    const expectedAuthorizationFingerprint = ciAuthorizationFingerprint(
      fixture.repository,
      fixture.headSha,
      fixture.baseSha,
      checks,
    );
    const snapshot = fixture.database.sqlite
      .query<
        {
          head_sha: string;
          status: string;
          running: number;
          authorization_fingerprint: string | null;
          review_config_id: string | null;
          policy_digest: string | null;
        },
        []
      >(
        "SELECT head_sha, status, running, authorization_fingerprint, review_config_id, policy_digest FROM ci_snapshots ORDER BY rowid DESC LIMIT 1",
      )
      .get();
    expect(snapshot).toMatchObject({
      head_sha: fixture.headSha,
      status: "FAILED",
      running: 1,
      authorization_fingerprint: expectedAuthorizationFingerprint,
      review_config_id: fixture.storedRepository.reviewConfigId,
      policy_digest: gjcReviewPolicyDigest(),
    });

    const manualCard = fixture.repositories.dashboardStatus().cards?.find((card) => card.pullRequestNumber === 7);
    expect(manualCard).toMatchObject({ kind: "QUEUED", gate: { kind: "NONE" }, ciBypass: true });
    expect(manualCard).not.toHaveProperty("ciObservation");

    const descriptionSnapshotKey = makeDescriptionSnapshotKey({
      repositoryId: fixture.repository.id,
      pullRequestNumber: 7,
      headSha: fixture.headSha,
      baseSha: fixture.baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
    });
    const automaticPublication = {
      channel: "ci_failure" as const,
      repositoryId: fixture.repository.id,
      pullRequestNumber: 7,
      headSha: fixture.headSha,
      baseSha: fixture.baseSha,
      verdict: "APPROVED" as const,
      evidenceEpoch: "e".repeat(64),
      reviewConfigId: fixture.storedRepository.reviewConfigId!,
      policyDigest: gjcReviewPolicyDigest(),
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      descriptionSnapshotKey,
    };
    const pendingPublication = fixture.repositories.materializePublicationIntentV2({
      ...automaticPublication,
      body: `Automatic CI publication\n${publicationMarkerV2(automaticPublication)}`,
      publisherUserId: publisherAttestation.publisherUserId,
      publisherLogin: publisherAttestation.publisherLogin,
      publisherHost: "github.com",
    });
    expect(
      fixture.database.sqlite
        .query<{ state: string; owner_job_id: string | null; owner_job_epoch: string | null }, [string]>(
          `SELECT intent.state, action.owner_job_id, action.owner_job_epoch
           FROM review_publication_intents AS intent
           JOIN action_reservations AS action ON action.publication_intent_id = intent.id
           WHERE intent.id = ?`,
        )
        .get(pendingPublication.intentId),
    ).toEqual({ state: "PENDING", owner_job_id: null, owner_job_epoch: null });

    fixture.repositories.clearReviewRequest(fixture.repository.id, 7, "review_request_removed", fixture.headSha);
    expect(fixture.repositories.listOpenReviewRequests(fixture.repository.id)).toEqual([]);
    const retainedCard = fixture.repositories.dashboardStatus().cards?.find((card) => card.pullRequestNumber === 7);
    expect(retainedCard).toMatchObject({
      kind: "QUEUED",
      publicationState: "PENDING",
      ciObservation: { status: "FAILED", running: true, requirePassedCi: false, policyCurrent: true },
    });
    expect(retainedCard).not.toHaveProperty("ciBypass");
  } finally {
    fixture.database.close();
  }
});

test("optional manual CLI retains needs-human check evidence without treating the marker as authority", async () => {
  const scenarios: readonly {
    readonly check: PullRequestCheck;
    readonly status: "PENDING" | "FAILED";
    readonly running: number;
  }[] = [
    {
      status: "PENDING",
      running: 1,
      check: {
        name: "External approval",
        state: "IN_PROGRESS",
        bucket: "pending",
        link: null,
        workflow: null,
        running: true,
        needsHuman: true,
      },
    },
    {
      status: "FAILED",
      running: 0,
      check: {
        name: "External approval",
        state: "FAILURE",
        bucket: "fail",
        link: null,
        workflow: null,
        running: false,
        needsHuman: true,
      },
    },
  ];
  for (const scenario of scenarios) {
    const fixture = productionCliRequestFixture([scenario.check]);
    try {
      expect(await fixture.api.requestReview!("https://github.com/acme/widget/pull/7")).toEqual({ review: "accepted" });
      const snapshot = fixture.database.sqlite
        .query<{ status: string; running: number; authorization_fingerprint: string | null }, []>(
          "SELECT status, running, authorization_fingerprint FROM ci_snapshots ORDER BY rowid DESC LIMIT 1",
        )
        .get();
      expect(snapshot).toEqual({
        status: scenario.status,
        running: scenario.running,
        authorization_fingerprint: ciAuthorizationFingerprint(fixture.repository, fixture.headSha, fixture.baseSha, [
          scenario.check,
        ]),
      });
    } finally {
      fixture.database.close();
    }
  }
});

test("strict manual CLI rejects failed checks carrying needs-human names or flags", async () => {
  const passed: PullRequestCheck = {
    name: "Lint",
    state: "SUCCESS",
    bucket: "pass",
    link: null,
    workflow: null,
    running: false,
  };
  for (const marker of [{ name: "Tests needs-human" }, { name: "Tests", needsHuman: true }] as const) {
    const failed: PullRequestCheck = {
      ...marker,
      state: "FAILURE",
      bucket: "fail",
      link: null,
      workflow: null,
      running: false,
    };
    const fixture = productionCliRequestFixture([passed, failed], true);
    try {
      expect(await fixture.api.requestReview!("https://github.com/acme/widget/pull/7")).toEqual({ review: "stale" });
      expect(fixture.database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 0 });
      expect(fixture.database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({ count: 0 });
    } finally {
      fixture.database.close();
    }
  }
  const fixture = productionCliRequestFixture([passed], true);
  try {
    expect(await fixture.api.requestReview!("https://github.com/acme/widget/pull/7")).toEqual({ review: "accepted" });
  } finally {
    fixture.database.close();
  }
});

test("REST needs-human annotation cannot exempt a failed GitHub Actions check from manual admission", async () => {
  const headSha = "a".repeat(40);
  const baseSha = "b".repeat(40);
  const checks = await getPullRequestRestChecks(
    async (args) => {
      let response: unknown;
      if (args[0] === "pr" && args[1] === "view") {
        response = {
          number: 7,
          author: { login: "author" },
          reviewRequests: [],
          headRefOid: headSha,
          baseRefOid: baseSha,
          baseRefName: "main",
          title: "PR",
          body: "body",
          state: "OPEN",
          isDraft: false,
          mergeable: "MERGEABLE",
        };
      } else if (args[0] === "api" && args[1]?.includes("/annotations?")) {
        response = [{ title: null, message: "needs-human", raw_details: null }];
      } else if (args[0] === "api" && args[1]?.includes("/check-runs?")) {
        response = {
          total_count: 2,
          check_runs: [
            {
              id: 1,
              name: "Tests",
              status: "COMPLETED",
              conclusion: "FAILURE",
              started_at: "2026-10-13T05:00:00Z",
              details_url: null,
              html_url: null,
              app: { slug: "github-actions" },
              output: { annotations_count: 1 },
            },
            {
              id: 2,
              name: "Lint",
              status: "COMPLETED",
              conclusion: "SUCCESS",
              started_at: "2026-10-13T05:00:00Z",
              details_url: null,
              html_url: null,
              app: { slug: "github-actions" },
            },
          ],
        };
      } else throw new Error(`Unexpected gateway read: ${args.join(" ")}`);
      return { exitCode: 0, stdout: JSON.stringify(response), stderr: "" };
    },
    { owner: "acme", repo: "widget", number: 7 },
    headSha,
  );
  expect(checks.find((check) => check.name === "Tests")).toMatchObject({ bucket: "fail", needsHuman: true });
  const fixture = productionCliRequestFixture(checks, true);
  try {
    expect(await fixture.api.requestReview!("https://github.com/acme/widget/pull/7")).toEqual({ review: "stale" });
    expect(fixture.database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 0 });
  } finally {
    fixture.database.close();
  }
});
