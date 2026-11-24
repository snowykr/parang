import { userInfo } from "node:os";

/** A failure of `parang update` whose message is shown to the operator as is. */
export class UpdateError extends Error {
  override readonly name = "UpdateError";
}

export interface ExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}
export interface ExecOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}
/** Runs a program to completion. Every external program `update` uses (git, gh, bun, systemctl) goes through it. */
export type Exec = (argv: readonly string[], options?: ExecOptions) => Promise<ExecResult>;

export const realExec: Exec = async (argv, options = {}) => {
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn([...argv], {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      env: { ...(options.env ?? process.env) } as Record<string, string>,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    throw new UpdateError(`${argv[0]} could not be started: ${error instanceof Error ? error.message : String(error)}`);
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout as ReadableStream).text(),
    new Response(child.stderr as ReadableStream).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
};

function tail(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > 2_000 ? `…${trimmed.slice(-2_000)}` : trimmed;
}

/** Runs a program and returns its stdout; a nonzero exit becomes an UpdateError carrying its output. */
export async function runChecked(
  exec: Exec,
  argv: readonly string[],
  what: string,
  options?: ExecOptions,
): Promise<string> {
  const result = await exec(argv, options);
  if (result.exitCode !== 0) {
    const output = tail(result.stderr) || tail(result.stdout);
    throw new UpdateError(`${what} failed (exit ${result.exitCode})${output ? `: ${output}` : ""}`);
  }
  return result.stdout;
}

export interface UnitStatus {
  /** `loaded` when systemd knows the unit file. */
  readonly loadState: string;
  readonly activeState: string;
  /** Counts automatic restarts; it moves when a crash-looping unit comes back. */
  readonly restarts: number;
  /** `timeout` after the stop timeout killed the unit, `success` after a clean stop. */
  readonly result: string;
  readonly mainPid: number;
}

/** The systemd operations `update` needs, on the user manager. */
export interface ServiceManager {
  status(unit: string): Promise<UnitStatus>;
  /** Whether the system manager has this unit: a system-unit deployment. */
  systemUnitLoaded(unit: string): Promise<boolean>;
  start(unit: string): Promise<void>;
  /** Returns once the unit has stopped, after systemd's own stop timeout at the latest. */
  stop(unit: string): Promise<void>;
  daemonReload(): Promise<void>;
  lingerEnabled(): Promise<boolean>;
  /** Starts a transient user unit that outlives this process and the login session. */
  runDetached(
    unit: string,
    argv: readonly string[],
    options: { readonly cwd: string; readonly env: Readonly<Record<string, string>> },
  ): Promise<void>;
}

function parseShow(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const separator = line.indexOf("=");
    if (separator > 0) values.set(line.slice(0, separator), line.slice(separator + 1));
  }
  return values;
}

export function systemdServices(exec: Exec): ServiceManager {
  const systemctl = (args: readonly string[], what: string) => runChecked(exec, ["systemctl", "--user", ...args], what);
  return {
    async status(unit) {
      const values = parseShow(
        await systemctl(
          ["show", unit, "-p", "LoadState", "-p", "ActiveState", "-p", "NRestarts", "-p", "Result", "-p", "MainPID"],
          `systemctl --user show ${unit}`,
        ),
      );
      return {
        loadState: values.get("LoadState") ?? "",
        activeState: values.get("ActiveState") ?? "",
        restarts: Number(values.get("NRestarts") ?? 0),
        result: values.get("Result") ?? "",
        mainPid: Number(values.get("MainPID") ?? 0),
      };
    },
    async systemUnitLoaded(unit) {
      const result = await exec(["systemctl", "show", unit, "-p", "LoadState", "--value"]);
      return result.exitCode === 0 && result.stdout.trim() === "loaded";
    },
    start: async (unit) => {
      await systemctl(["start", unit], `systemctl --user start ${unit}`);
    },
    stop: async (unit) => {
      await systemctl(["stop", unit], `systemctl --user stop ${unit}`);
    },
    daemonReload: async () => {
      await systemctl(["daemon-reload"], "systemctl --user daemon-reload");
    },
    async lingerEnabled() {
      const user = userInfo().username;
      const output = await runChecked(
        exec,
        ["loginctl", "show-user", user, "-p", "Linger", "--value"],
        `loginctl show-user ${user}`,
      );
      return output.trim() === "yes";
    },
    async runDetached(unit, argv, options) {
      await runChecked(
        exec,
        [
          "systemd-run",
          "--user",
          "--unit",
          unit,
          "--collect",
          "--quiet",
          `--working-directory=${options.cwd}`,
          ...Object.entries(options.env).map(([key, value]) => `--setenv=${key}=${value}`),
          "--",
          ...argv,
        ],
        `systemd-run --user --unit ${unit}`,
      );
    },
  };
}

export const sleep = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));
