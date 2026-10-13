#!/usr/bin/env bun

import { ControlError, type ControlErrorCode } from "../control/protocol.js";
import { createControlClient } from "./control-client.js";
import { runCli } from "./main.js";

const exitCodeByError: Readonly<Record<ControlErrorCode, number>> = {
  USAGE: 2,
  NOT_FOUND: 3,
  CONFLICT: 4,
  UNAUTHORIZED: 5,
  UNAVAILABLE: 5,
  FAILED: 1,
};

try {
  const { argv, endpoint } = parseGlobalOptions(Bun.argv.slice(2));
  process.exitCode = await runCli(argv, { control: createControlClient(endpoint === undefined ? {} : { endpoint }) });
} catch (error) {
  const code: ControlErrorCode = error instanceof ControlError ? error.code : "FAILED";
  const message = error instanceof ControlError ? error.message : "Command failed";
  process.stderr.write(`${JSON.stringify({ ok: false, error: { code, message } })}\n`);
  process.exitCode = exitCodeByError[code];
}

function parseGlobalOptions(arguments_: readonly string[]): { argv: string[]; endpoint?: string } {
  const argv: string[] = [];
  let endpoint: string | undefined;
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument === undefined) continue;
    if (argument === "--") {
      argv.push(...arguments_.slice(index));
      break;
    }
    if (argument !== "--endpoint") {
      argv.push(argument);
      continue;
    }
    if (endpoint !== undefined) throw new ControlError("USAGE", "Option --endpoint was supplied more than once");
    const value = arguments_[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new ControlError("USAGE", "Option --endpoint requires a URL");
    }
    endpoint = value;
    index += 1;
  }
  return { argv, ...(endpoint === undefined ? {} : { endpoint }) };
}
