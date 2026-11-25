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

/** The user manager or its bus is briefly gone, as while it re-executes after a systemd package update. */
const BUS_UNAVAILABLE =
  /Failed to connect to (the )?bus|Failed to get D-Bus connection|Transport endpoint is not connected|Connection reset by peer|printed no unit state/i;
/** Only these prove the call never reached the manager, so a systemd-run is retried only on them. */
const BUS_NOT_REACHED = /Failed to connect to (the )?bus|Failed to get D-Bus connection/i;
const BUS_RETRY_MS = 10_000;

/** Retries `call` for up to ten seconds while it fails because the user manager is unreachable; any other failure is final. */
async function whileBusUnavailable<T>(
  pause: (milliseconds: number) => Promise<void>,
  call: () => Promise<T>,
  retryOn: RegExp = BUS_UNAVAILABLE,
): Promise<T> {
  const deadline = Date.now() + BUS_RETRY_MS;
  for (;;) {
    try {
      return await call();
    } catch (error) {
      if (!(error instanceof UpdateError) || !retryOn.test(error.message) || Date.now() >= deadline) throw error;
      await pause(500);
    }
  }
}

export function systemdServices(
  exec: Exec,
  pause: (milliseconds: number) => Promise<void> = (milliseconds) => sleep(milliseconds),
): ServiceManager {
  const checked = (argv: readonly string[], what: string, retryOn?: RegExp) =>
    whileBusUnavailable(pause, () => runChecked(exec, argv, what), retryOn);
  const systemctl = (args: readonly string[], what: string) => checked(["systemctl", "--user", ...args], what);
  return {
    async status(unit) {
      const what = `systemctl --user show ${unit}`;
      const values = await whileBusUnavailable(pause, async () => {
        const shown = parseShow(
          await runChecked(
            exec,
            [
              "systemctl",
              "--user",
              "show",
              unit,
              ...["LoadState", "ActiveState", "NRestarts", "Result", "MainPID"].flatMap((name) => ["-p", name]),
            ],
            what,
          ),
        );
        if (!shown.has("LoadState")) throw new UpdateError(`${what} printed no unit state`);
        return shown;
      });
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
      const output = await checked(
        ["loginctl", "show-user", user, "-p", "Linger", "--value"],
        `loginctl show-user ${user}`,
      );
      return output.trim() === "yes";
    },
    async runDetached(unit, argv, options) {
      await checked(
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
        // A reset connection may have started the unit already; retrying would fail with "already exists".
        BUS_NOT_REACHED,
      );
    },
  };
}

export const sleep = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));
