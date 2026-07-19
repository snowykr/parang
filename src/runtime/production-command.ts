import type { RepositoryConfig } from "../config/types.js";
import type { CommandRequest, CommandResult } from "../github-user/types.js";
export const MAX_COMMAND_STDIN_BYTES = 1_048_576;
export async function bunCommandRunner(request: CommandRequest): Promise<CommandResult> {
  const stdin = request.stdin === undefined ? undefined : typeof request.stdin === "string" ? new TextEncoder().encode(request.stdin) : request.stdin;
  if (stdin !== undefined && stdin.byteLength > MAX_COMMAND_STDIN_BYTES) throw new RangeError(`Command stdin exceeds ${MAX_COMMAND_STDIN_BYTES} bytes`);
  const child = Bun.spawn([request.command, ...request.args], { env: request.env, ...(request.cwd === undefined ? {} : { cwd: request.cwd }), stdin: stdin ?? "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdoutBuffer, stderr, exitCode] = await Promise.all([new Response(child.stdout).arrayBuffer(), new Response(child.stderr).text(), child.exited]);
  const stdoutBytes = new Uint8Array(stdoutBuffer);
  return { exitCode, stdout: new TextDecoder().decode(stdoutBytes), stdoutBytes, stderr };
}
export function passed(checks: readonly { readonly bucket: string }[]): boolean { return checks.length > 0 && checks.every(isPassed); }
export function isPassed(check: { readonly bucket: string }): boolean { return check.bucket === "pass" || check.bucket === "PASS"; }
export function storedReviewConfigId(repository: RepositoryConfig): string {
  if (repository.reviewConfigId === undefined || repository.reviewConfigId.length === 0) throw new TypeError(`Enabled repository ${repository.id} has no review policy`);
  return repository.reviewConfigId;
}
export function required(environment: Readonly<Record<string, string | undefined>>, name: string): string {
  const value = environment[name];
  if (value === undefined || value.length === 0) throw new TypeError(`${name} must be set for the production review runtime`);
  return value;
}
export function githubHost(apiUrl: string | undefined): string | undefined {
  if (apiUrl === undefined) return undefined;
  let url: URL;
  try { url = new URL(apiUrl); } catch { throw new TypeError("github.apiUrl must be an absolute URL"); }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "") throw new TypeError("github.apiUrl must be an HTTPS origin");
  return url.host === "api.github.com" ? "github.com" : url.host;
}
