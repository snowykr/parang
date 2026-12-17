#!/usr/bin/env bun

// Agent attachment must not load controller/database/native execution modules. It is only
// a byte bridge; in particular it remains usable when the resident owns the native lock.
const args = Bun.argv.slice(2);
if (args[0] === "review-agent") {
  let agent: typeof import("./review-agent.js") | undefined;
  try {
    agent = await import("./review-agent.js");
    process.exitCode = await agent.runReviewAgent(args.slice(1));
  } catch (error) {
    const diagnostic =
      agent?.reviewAgentFailureDiagnostic(error) ??
      "Review agent command failed; verify executor configuration and readiness.";
    // Only the operator-run probe adds its sanitized checked path, errno code or builds; other commands stay one line.
    const detail = args[1] === "probe" ? agent?.reviewAgentProbeDetail(error) : undefined;
    process.stderr.write(`${diagnostic}\n${detail === undefined ? "" : `${detail}\n`}`);
    process.exitCode = 1;
  }
} else {
  const { ConfigError, loadConfigFile } = await import("../config/load.js");
  const { ParangDatabase } = await import("../storage/database.js");
  const { Repositories } = await import("../storage/repositories.js");
  const { createCliControl } = await import("./local-control.js");
  const { runCli } = await import("./main.js");
  const { createRepositoryHostBindingCliApi } = await import("./repository-api.js");
  type Api = import("./repository-api.js").RepositoryHostBindingCliApi;
  async function withStorage<T>(operation: (api: Api) => Promise<T> | T): Promise<T> {
    // Recovery opens the database explicitly named by this shell, never a deployment's.
    const databasePath = process.env.PARANG_DATABASE_PATH;
    if (databasePath === undefined || databasePath.length === 0)
      throw new ConfigError("PARANG_DATABASE_PATH must be set");
    const database = new ParangDatabase(databasePath);
    try {
      const config = await loadConfigFile(process.env.PARANG_CONFIG_PATH ?? "/etc/parang/config.toml");
      return await operation(createRepositoryHostBindingCliApi(config, new Repositories(database)));
    } finally {
      database.close();
    }
  }
  const repositories: Api = {
    listLegacyPublicationPublisherAttestationCandidatesV2: (limit, cursor) =>
      withStorage((api) => api.listLegacyPublicationPublisherAttestationCandidatesV2!(limit, cursor)),
    attestLegacyPublicationPublisherV2: (request) =>
      withStorage((api) => api.attestLegacyPublicationPublisherV2!(request)),
    bindLegacyRepositoryHostV1: (request) => withStorage((api) => api.bindLegacyRepositoryHostV1!(request)),
  };
  process.exitCode = await runCli(args, { createControl: (endpoint) => createCliControl(endpoint), repositories });
}

export {};
