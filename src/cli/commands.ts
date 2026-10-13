import { ConfigError, loadConfigFile, parseRepository } from "../config/load.js";
import type { RepositoryConfig } from "../config/types.js";
import { runDaemon } from "./daemon/run.js";
import type { RepositoryCliApi } from "./repository-api.js";
import { runReviewWorker } from "./review-worker.js";

export interface CliIo {
  writeStdout(value: string): void;
  writeStderr(value: string): void;
}

export interface CliDependencies {
  readonly repositories?: RepositoryCliApi;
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
      if (!api) return fail(io, "UNAVAILABLE", "Repository API is not configured", 1);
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
        "Expected daemon, review-worker, config validate <path>, review <PR URL>|status|cancel, or repo <add|remove|list|status>",
      );
    if (!api) return fail(io, "UNAVAILABLE", "Repository API is not configured", 1);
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
    return fail(io, "FAILED", error instanceof Error ? error.message : String(error), 1);
  }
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
    await api.add(repository);
    io.writeStdout(json({ added: repository }));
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
