#!/usr/bin/env bun

import { createControlClient } from "./control-client.js";
import { runCli } from "./main.js";

process.exitCode = await runCli(Bun.argv.slice(2), {
  createControl: (endpoint) => createControlClient(endpoint === undefined ? {} : { endpoint }),
});
