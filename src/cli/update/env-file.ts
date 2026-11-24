import { chmod, copyFile, open, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { UpdateError } from "./system.js";

const assignment = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

function unquote(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2 && value[0] === "'" && value.at(-1) === "'") return value.slice(1, -1);
  // Inside double quotes a backslash escapes ", \, $ and ` (what `quoted` writes).
  if (value.length >= 2 && value[0] === '"' && value.at(-1) === '"')
    return value.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
  return value;
}

/** The assignments of a systemd `EnvironmentFile`; a later assignment wins, as in systemd. */
export function parseEnvFile(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    if (/^\s*[#;]/.test(line)) continue;
    const match = assignment.exec(line);
    if (match !== null) values.set(match[1]!, unquote(match[2]!));
  }
  return values;
}

export async function readEnvFile(
  path: string,
): Promise<{ readonly text: string; readonly values: Map<string, string> }> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new UpdateError(
      `Cannot read the environment file ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { text, values: parseEnvFile(text) };
}

function quoted(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]*$/.test(value) ? value : `"${value.replace(/(["\\$`])/g, "\\$1")}"`;
}

/** Replaces every `KEY=` line, or appends one; every other line is kept byte for byte. */
export function setEnvValue(text: string, key: string, value: string): string {
  const lines = text.split("\n");
  let replaced = false;
  const next = lines.map((line) => {
    if (/^\s*[#;]/.test(line)) return line;
    const match = assignment.exec(line);
    if (match === null || match[1] !== key) return line;
    replaced = true;
    return `${key}=${quoted(value)}`;
  });
  if (replaced) return next.join("\n");
  const body = text.length === 0 || text.endsWith("\n") ? text : `${text}\n`;
  return `${body}${key}=${quoted(value)}\n`;
}

/** Writes a file through a synced temporary file and a rename in the same directory, keeping its mode. */
export async function writeFileAtomic(path: string, text: string, mode?: number): Promise<void> {
  const fileMode = mode ?? (await stat(path).catch(() => undefined))?.mode ?? 0o600;
  const temporary = join(dirname(path), `.${path.split("/").at(-1)}.${process.pid}.${Date.now()}.tmp`);
  try {
    const handle = await open(temporary, "w", fileMode & 0o7777);
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(temporary, fileMode & 0o7777);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/**
 * Points `PARANG_SOURCE_ROOT` in the environment file at `sourceRoot`. Only that line changes; the
 * file as it was is kept as `<file>.bak`.
 */
export async function setSourceRoot(envFile: string, sourceRoot: string): Promise<void> {
  const { text } = await readEnvFile(envFile);
  if (parseEnvFile(text).get("PARANG_SOURCE_ROOT") === sourceRoot) return;
  await copyFile(envFile, `${envFile}.bak`);
  await writeFileAtomic(envFile, setEnvValue(text, "PARANG_SOURCE_ROOT", sourceRoot));
}
