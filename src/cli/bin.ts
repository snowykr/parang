#!/usr/bin/env bun

import { ConfigError, loadConfigFile } from "../config/load.js";
import { ParangDatabase } from "../storage/database.js";
import { Repositories } from "../storage/repositories.js";
import {
  createProductionRepositoryCliApiFromEnvironment,
  createRepositoryHostBindingCliApi,
  runCli,
  seedRepositoryPolicies,
} from "./main.js";

const argv = Bun.argv.slice(2);
try {
  if (argv[0] === "repo" || argv[0] === "review") {
    const databasePath = process.env.PARANG_DATABASE_PATH;
    if (databasePath === undefined || databasePath.length === 0)
      throw new ConfigError("PARANG_DATABASE_PATH must be set");
    const database = new ParangDatabase(databasePath);
    try {
      const config = await loadConfigFile(process.env.PARANG_CONFIG_PATH ?? "/etc/parang/config.toml");
      const repositories = new Repositories(database);
      // Exact-fence operator commands use local storage only, before policy seeding or token admission.
      if (
        argv[0] === "repo" &&
        (argv[1] === "bind-host" || argv[1] === "recovery-list" || argv[1] === "attest-publication")
      ) {
        process.exitCode = await runCli(argv, {
          repositories: createRepositoryHostBindingCliApi(config, repositories),
        });
      } else {
        seedRepositoryPolicies(config, repositories);
        process.exitCode = await runCli(argv, {
          repositories: createProductionRepositoryCliApiFromEnvironment(config, repositories),
        });
      }
    } finally {
      database.close();
    }
  } else {
    process.exitCode = await runCli(argv);
  }
} catch (error) {
  const code = error instanceof ConfigError ? "CONFIG_INVALID" : "FAILED";
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${JSON.stringify({ error: { code, message } })}\n`);
  process.exitCode = code === "CONFIG_INVALID" ? 2 : 1;
}
