import { ConfigError, loadConfigFile, parseRepository } from "../config/load.js";
import type { RepositoryConfig } from "../config/types.js";
import { ControlError } from "../control/protocol.js";
import { runDaemon } from "./daemon/run.js";
import type { RepositoryCliApi, RepositoryHostBindingCliApi } from "./repository-api.js";
import { runReviewWorker } from "./review-worker.js";

export interface CliIo {
  writeStdout(value: string): void;
  writeStderr(value: string): void;
}

export interface CliDependencies {
  readonly repositories?: RepositoryCliApi | RepositoryHostBindingCliApi;
  readonly loadConfig?: (path: string) => Promise<{ readonly repositories: readonly RepositoryConfig[] }>;
  readonly startDaemon?: (configPath: string) => Promise<void>;
  readonly startReviewWorker?: (configPath: string) => Promise<void>;
  readonly io?: CliIo;
}

const defaultIo: CliIo = {
  writeStdout: (value) => process.stdout.write(value),
  writeStderr: (value) => process.stderr.write(value),
};
const json = (value: unknown): string => `${JSON.stringify(value)}\n`;
const fail = (io: CliIo, code: string, message: string, exitCode = 2): number => {
  io.writeStderr(json({ error: { code, message } }));
  return exitCode;
};

export async function runCli(argv: readonly string[], dependencies: CliDependencies = {}): Promise<number> {
  const io = dependencies.io ?? defaultIo;
  try {
    const [noun, command, ...rest] = argv;
    if (noun === "config" && command === "validate") {
      const path = oneArgument(rest, "config validate requires exactly one path");
      const config = await (dependencies.loadConfig ?? loadConfigFile)(path);
      io.writeStdout(json({ valid: true, repositories: config.repositories.length }));
      return 0;
    }
    if (noun === "daemon") {
      if (command !== undefined || rest.length !== 0)
        return fail(
          io,
          "USAGE",
          "daemon accepts zero arguments; set PARANG_CONFIG_PATH to override /etc/parang/config.toml",
        );
      await (dependencies.startDaemon ?? runDaemon)(process.env.PARANG_CONFIG_PATH ?? "/etc/parang/config.toml");
      return 0;
    }
    if (noun === "review-worker") {
      if (command !== undefined || rest.length !== 0)
        return fail(
          io,
          "USAGE",
          "review-worker accepts zero arguments; set PARANG_CONFIG_PATH to override /etc/parang/config.toml",
        );
      await (dependencies.startReviewWorker ?? runReviewWorker)(
        process.env.PARANG_CONFIG_PATH ?? "/etc/parang/config.toml",
      );
      return 0;
    }
    const api = dependencies.repositories;
    if (noun === "review") {
      if (!api || !("status" in api)) return fail(io, "UNAVAILABLE", "Repository API is not configured", 1);
      if (command === undefined) throw new CliUsageError("review requires exactly one pull request URL");
      if (command === "status") {
        if (rest.length > 1) return fail(io, "USAGE", "review status accepts zero or one repository id");
        io.writeStdout(json({ status: await api.status(rest[0]) }));
        return 0;
      }
      if (command === "cancel") {
        const sessionId = oneArgument(rest, "review cancel requires exactly one controller session id");
        if (!api.cancelReview) return fail(io, "UNAVAILABLE", "Review cancellation is not configured", 1);
        if (!(await api.cancelReview(sessionId)))
          return fail(io, "NOT_FOUND", `Review session ${sessionId} does not exist or is terminal`, 1);
        io.writeStdout(json({ cancelled: sessionId }));
        return 0;
      }
      const url = oneArgument([command, ...rest], "review requires exactly one pull request URL");
      if (!api.requestReview) return fail(io, "UNAVAILABLE", "Manual review ingress is not configured", 1);
      io.writeStdout(json({ review: await api.requestReview(url) }));
      return 0;
    }
    if (noun !== "repo" || command === undefined)
      return fail(
        io,
        "USAGE",
        "Expected daemon, review-worker, config validate <path>, review <PR URL>|status|cancel, or repo <add|bind-host|recovery-list|attest-publication|remove|list|status>",
      );
    if (!api) return fail(io, "UNAVAILABLE", "Repository API is not configured", 1);
    if (command === "bind-host") return await bindRepositoryHost(rest, api, io);
    if (command === "recovery-list") {
      const values = parseFlags(rest);
      for (const key of Object.keys(values)) if (key !== "cursor") throw new CliUsageError(`Unknown option --${key}`);
      let afterActionId: string | undefined;
      if (values.cursor !== undefined) {
        const cursor = values.cursor;
        if (cursor.length > 4096 || !/^v1\.[A-Za-z0-9_-]+$/.test(cursor))
          throw new CliUsageError("--cursor must be a valid recovery-list cursor");
        const encoded = cursor.slice(3);
        const bytes = Buffer.from(encoded, "base64url");
        afterActionId = bytes.toString("utf8");
        if (
          bytes.toString("base64url") !== encoded ||
          Buffer.from(afterActionId, "utf8").compare(bytes) !== 0 ||
          afterActionId.length === 0 ||
          /[\u0000-\u001f\u007f]/.test(afterActionId)
        )
          throw new CliUsageError("--cursor must be a valid recovery-list cursor");
      }
      if (!api.listLegacyPublicationPublisherAttestationCandidatesV2)
        return fail(io, "UNAVAILABLE", "Legacy publisher inspection is not configured", 1);
      const rows = await api.listLegacyPublicationPublisherAttestationCandidatesV2(101, afterActionId);
      const candidates = rows.slice(0, 100);
      const nextCursor =
        rows.length > 100 ? `v1.${Buffer.from(candidates[99]!.actionId, "utf8").toString("base64url")}` : null;
      io.writeStdout(json({ candidates, nextCursor }));
      return 0;
    }
    if (command === "attest-publication") return await attestPublication(rest, api, io);
    if (!("add" in api)) return fail(io, "UNAVAILABLE", "Repository API is not configured", 1);
    if (command === "add") return await addRepository(rest, api, io);
    if (command === "remove") {
      const id = oneArgument(rest, "repo remove requires exactly one repository id");
      if (!(await api.remove(id))) return fail(io, "NOT_FOUND", `Repository ${id} does not exist`, 1);
      io.writeStdout(json({ removed: id }));
      return 0;
    }
    if (command === "list") {
      if (rest.length !== 0) return fail(io, "USAGE", "repo list accepts no arguments");
      const repositories = [...(await api.list())].sort((left, right) => left.id.localeCompare(right.id));
      io.writeStdout(json({ repositories }));
      return 0;
    }
    if (command === "status") {
      if (rest.length > 1) return fail(io, "USAGE", "repo status accepts zero or one repository id");
      io.writeStdout(json({ status: await api.status(rest[0]) }));
      return 0;
    }
    return fail(io, "USAGE", `Unknown repo command ${command}`);
  } catch (error) {
    if (error instanceof CliUsageError) return fail(io, "USAGE", error.message);
    if (error instanceof ConfigError) return fail(io, "CONFIG_INVALID", error.message);
    if (error instanceof ControlError) return fail(io, error.code, error.message, 1);
    return fail(io, "FAILED", error instanceof Error ? error.message : String(error), 1);
  }
}

async function attestPublication(
  arguments_: readonly string[],
  api: RepositoryHostBindingCliApi,
  io: CliIo,
): Promise<number> {
  const values = parseFlags(arguments_);
  const allowed = [
    "intent-id",
    "action-id",
    "identity-digest",
    "action-key",
    "body-digest",
    "target",
    "protocol",
    "marker",
    "post-fenced-at",
    "publisher-user-id",
    "publisher-login",
    "publisher-host",
    "operator",
    "reason",
    "evidence-reference",
    "receipt-id",
  ];
  const optional = ["legacy-receipt-id", "pre-post-receipt-id"];
  for (const key of Object.keys(values))
    if (!allowed.includes(key) && !optional.includes(key)) throw new CliUsageError(`Unknown option --${key}`);
  for (const key of [...allowed, ...optional]) {
    const value = optional.includes(key) ? values[key] : required(values, key);
    if (value === undefined) continue;
    const limit = key === "reason" || key === "evidence-reference" ? 2_000 : key === "publisher-host" ? 255 : 256;
    if (
      value.length === 0 ||
      value.trim() !== value ||
      value.startsWith("--") ||
      /[\u0000-\u001f\u007f]/.test(value) ||
      Buffer.byteLength(value) > limit
    )
      throw new CliUsageError(
        `--${key} must be a non-empty, bounded value without surrounding whitespace or control characters`,
      );
  }
  for (const key of ["identity-digest", "body-digest"])
    if (!/^[0-9a-f]{64}$/.test(values[key]!)) throw new CliUsageError(`--${key} must be a lowercase SHA-256 digest`);
  if (values.target !== "formal_review" && values.target !== "pr_comment")
    throw new CliUsageError("--target must be formal_review or pr_comment");
  if (values.protocol !== "github_review_v1") throw new CliUsageError("--protocol must be github_review_v1");
  if (!/^[1-9][0-9]*$/.test(values["publisher-user-id"]!))
    throw new CliUsageError("--publisher-user-id must be a canonical positive decimal account ID");
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\[bot\])?$/.test(values["publisher-login"]!))
    throw new CliUsageError("--publisher-login must be a valid GitHub login");
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(values["receipt-id"]!))
    throw new CliUsageError("--receipt-id must be an audit receipt identifier");
  if (!api.attestLegacyPublicationPublisherV2)
    return fail(io, "UNAVAILABLE", "Legacy publisher attestation is not configured", 1);
  const attestation = await api.attestLegacyPublicationPublisherV2({
    intentId: values["intent-id"]!,
    actionId: values["action-id"]!,
    identityDigest: values["identity-digest"]!,
    actionKey: values["action-key"]!,
    bodyDigest: values["body-digest"]!,
    publicationTarget: values.target,
    publicationProtocol: values.protocol,
    marker: values.marker!,
    postFencedAt: values["post-fenced-at"]!,
    publisherUserId: values["publisher-user-id"]!,
    ...(values["legacy-receipt-id"] === undefined ? {} : { legacyReceiptId: values["legacy-receipt-id"] }),
    ...(values["pre-post-receipt-id"] === undefined ? {} : { prePostReceiptId: values["pre-post-receipt-id"] }),
    publisherLogin: values["publisher-login"]!,
    publisherHost: values["publisher-host"]!,
    operator: values.operator!,
    reason: values.reason!,
    evidenceReference: values["evidence-reference"]!,
    requestReceiptId: values["receipt-id"]!,
  });
  io.writeStdout(json({ attestation }));
  return 0;
}

async function bindRepositoryHost(
  arguments_: readonly string[],
  api: RepositoryHostBindingCliApi,
  io: CliIo,
): Promise<number> {
  const values = parseFlags(arguments_);
  const allowed = ["id", "provider", "external-id", "host", "operator", "reason", "receipt-id"];
  for (const key of Object.keys(values)) if (!allowed.includes(key)) throw new CliUsageError(`Unknown option --${key}`);
  for (const key of allowed) {
    const value = required(values, key);
    if (
      value.trim() !== value ||
      value.startsWith("--") ||
      /[\u0000-\u001f\u007f]/.test(value) ||
      Buffer.byteLength(value) > (key === "reason" ? 2_000 : key === "host" ? 255 : 256)
    )
      throw new CliUsageError(
        `--${key} must be a non-empty, bounded value without surrounding whitespace or control characters`,
      );
  }
  if (values.provider !== "github") throw new CliUsageError("--provider must be github");
  if (!api.bindLegacyRepositoryHostV1) return fail(io, "UNAVAILABLE", "Legacy host binding is not configured", 1);
  // Host attestation also unlocks legacy recovery inspection; it does not settle
  // a publication fence or attest the publisher of an unresolved POST.
  const binding = await api.bindLegacyRepositoryHostV1({
    repositoryId: values.id!,
    expectedIdentity: { id: values.id!, provider: "github", externalId: values["external-id"]! },
    fromHost: null,
    toHost: values.host!,
    operator: values.operator!,
    reason: values.reason!,
    requestReceiptId: values["receipt-id"]!,
  });
  io.writeStdout(json({ binding }));
  return 0;
}

async function addRepository(arguments_: readonly string[], api: RepositoryCliApi, io: CliIo): Promise<number> {
  const values = parseFlags(arguments_);
  const allowed = [
    "id",
    "provider",
    "external-id",
    "owner",
    "name",
    "default-branch",
    "enabled",
    "use-webhook",
    "ci-source",
    "comment-on-self-review",
  ];
  for (const key of Object.keys(values)) if (!allowed.includes(key)) throw new CliUsageError(`Unknown option --${key}`);
  try {
    const repository = parseRepository({
      id: required(values, "id"),
      provider: required(values, "provider"),
      externalId: required(values, "external-id"),
      owner: required(values, "owner"),
      name: required(values, "name"),
      defaultBranch: required(values, "default-branch"),
      enabled: required(values, "enabled") === "true",
      useWebhook: values["use-webhook"] === "true",
      ...(values["ci-source"] === undefined ? {} : { ciSource: values["ci-source"] }),
      ...(values["comment-on-self-review"] === undefined
        ? {}
        : { commentOnSelfReview: values["comment-on-self-review"] === "true" }),
    });
    if (values.enabled !== "true" && values.enabled !== "false")
      throw new CliUsageError("--enabled must be true or false; defaults are not applied");
    if (values["use-webhook"] !== undefined && values["use-webhook"] !== "true" && values["use-webhook"] !== "false")
      throw new CliUsageError("--use-webhook must be true or false");
    if (
      values["ci-source"] !== undefined &&
      values["ci-source"] !== "rest_check_runs" &&
      values["ci-source"] !== "graphql_status_check_rollup"
    )
      throw new CliUsageError("--ci-source must be rest_check_runs or graphql_status_check_rollup");
    if (
      values["comment-on-self-review"] !== undefined &&
      values["comment-on-self-review"] !== "true" &&
      values["comment-on-self-review"] !== "false"
    )
      throw new CliUsageError("--comment-on-self-review must be true or false");
    const added = await api.add(repository, {
      ...(values["use-webhook"] === undefined ? {} : { useWebhook: repository.useWebhook }),
      ...(values["ci-source"] === undefined ? {} : { ciSource: repository.ciSource }),
      ...(values["comment-on-self-review"] === undefined
        ? {}
        : { commentOnSelfReview: repository.commentOnSelfReview }),
    });
    io.writeStdout(json({ added: added ?? repository }));
    return 0;
  } catch (error) {
    if (error instanceof ConfigError) throw new CliUsageError(error.message);
    throw error;
  }
}

class CliUsageError extends Error {}
function oneArgument(arguments_: readonly string[], message: string): string {
  if (arguments_.length !== 1 || arguments_[0] === undefined) throw new CliUsageError(message);
  return arguments_[0];
}
function required(values: Readonly<Record<string, string>>, key: string): string {
  const value = values[key];
  if (value === undefined || value === "") throw new CliUsageError(`--${key} is required`);
  return value;
}
function parseFlags(arguments_: readonly string[]): Record<string, string> {
  if (arguments_.length % 2 !== 0) throw new CliUsageError("Options must be supplied as --name value pairs");
  const values: Record<string, string> = {};
  for (let index = 0; index < arguments_.length; index += 2) {
    const flag = arguments_[index];
    const value = arguments_[index + 1];
    if (flag === undefined || value === undefined || !flag.startsWith("--") || flag.length === 2)
      throw new CliUsageError("Options must be supplied as --name value pairs");
    const key = flag.slice(2);
    if (key in values) throw new CliUsageError(`Option --${key} was supplied more than once`);
    values[key] = value;
  }
  return values;
}
