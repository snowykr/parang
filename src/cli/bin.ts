#!/usr/bin/env bun

import { ConfigError, loadConfigFile } from "../config/load.js";
import { ParangDatabase } from "../storage/database.js";
import { Repositories } from "../storage/repositories.js";
import { createCliControl } from "./local-control.js";
import { runCli } from "./main.js";
import { createRepositoryHostBindingCliApi, type RepositoryHostBindingCliApi } from "./repository-api.js";

async function withStorage<T>(operation: (api: RepositoryHostBindingCliApi) => Promise<T> | T): Promise<T> {
  // The recovery commands open (and may migrate) the database named in this shell only, never the
  // deployment's from its environment file.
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

const repositories: RepositoryHostBindingCliApi = {
  listLegacyPublicationPublisherAttestationCandidatesV2: (limit, cursor) =>
    withStorage((api) => api.listLegacyPublicationPublisherAttestationCandidatesV2!(limit, cursor)),
  attestLegacyPublicationPublisherV2: (request) =>
    withStorage((api) => api.attestLegacyPublicationPublisherV2!(request)),
  bindLegacyRepositoryHostV1: (request) => withStorage((api) => api.bindLegacyRepositoryHostV1!(request)),
};

process.exitCode = await runCli(Bun.argv.slice(2), {
  createControl: (endpoint) => createCliControl(endpoint),
  repositories,
});
