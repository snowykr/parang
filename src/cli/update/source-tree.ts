import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { type Exec, runChecked, UpdateError } from "./system.js";

// Version seam: until src/version.ts lands, a source tree's release version is its package.json
// `version`. Replace sourceVersion with that module's reader once it exists.
export async function sourceVersion(root: string): Promise<string> {
  try {
    const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { version?: unknown };
    if (typeof manifest.version === "string") return manifest.version;
  } catch (error) {
    throw new UpdateError(
      `Cannot read the version of ${root}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  throw new UpdateError(`${join(root, "package.json")} has no version`);
}

/** The Bun versions a source tree accepts (`engines.bun`), or undefined when it names none. */
export async function sourceBunRange(root: string): Promise<string | undefined> {
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { engines?: { bun?: unknown } };
  return typeof manifest.engines?.bun === "string" ? manifest.engines.bun : undefined;
}

export async function sourceRevision(exec: Exec, root: string): Promise<string> {
  return (await runChecked(exec, ["git", "-C", root, "rev-parse", "HEAD"], `git rev-parse in ${root}`)).trim();
}

export interface SourceInfo {
  readonly sourceRoot: string;
  readonly version: string;
  readonly revision: string;
}

export async function describeSource(exec: Exec, root: string): Promise<SourceInfo> {
  return { sourceRoot: root, version: await sourceVersion(root), revision: await sourceRevision(exec, root) };
}

/** `owner/name` of a GitHub remote URL (https, ssh or scp form), or undefined for any other remote. */
export function repositorySlug(remoteUrl: string): string | undefined {
  const match =
    /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(
      remoteUrl.trim(),
    );
  return match === null ? undefined : `${match[1]}/${match[2]}`;
}

export async function remoteUrl(exec: Exec, root: string): Promise<string> {
  return (
    await runChecked(exec, ["git", "-C", root, "remote", "get-url", "origin"], `git remote get-url origin in ${root}`)
  ).trim();
}

/**
 * Makes `<sourcesDir>/<tag>` a checkout of the release tag with its dependencies installed. An
 * existing tree is reused when its HEAD is the tag's commit (the bootstrap clones it by hand); a
 * tree at another commit is never touched.
 */
export async function prepareSourceTree(
  exec: Exec,
  options: {
    readonly sourcesDir: string;
    readonly tag: string;
    readonly remote: string;
    readonly bun: string;
    readonly log: (line: string) => void;
  },
): Promise<string> {
  const root = join(options.sourcesDir, options.tag);
  if (existsSync(root)) {
    const head = await sourceRevision(exec, root);
    const tagged = (
      await runChecked(
        exec,
        ["git", "-C", root, "rev-parse", `refs/tags/${options.tag}^{commit}`],
        `git rev-parse ${options.tag} in ${root}`,
      )
    ).trim();
    if (head !== tagged)
      throw new UpdateError(
        `${root} exists at ${head.slice(0, 12)}, not at ${options.tag} (${tagged.slice(0, 12)}); move it away or check out the tag`,
      );
    options.log(`Using the existing source tree ${root}`);
  } else {
    await mkdir(options.sourcesDir, { recursive: true });
    const partial = join(options.sourcesDir, `.${options.tag}.partial-${process.pid}`);
    await rm(partial, { recursive: true, force: true });
    options.log(`Cloning ${options.tag} from ${options.remote} into ${root}`);
    try {
      await runChecked(
        exec,
        [
          "git",
          "-c",
          "advice.detachedHead=false",
          "clone",
          "--quiet",
          "--branch",
          options.tag,
          options.remote,
          partial,
        ],
        `git clone --branch ${options.tag} ${options.remote}`,
      );
      await installDependencies(exec, partial, options.bun);
      await rename(partial, root);
    } catch (error) {
      await rm(partial, { recursive: true, force: true });
      throw error;
    }
    return root;
  }
  await installDependencies(exec, root, options.bun);
  return root;
}

async function installDependencies(exec: Exec, root: string, bun: string): Promise<void> {
  await runChecked(exec, [bun, "install", "--frozen-lockfile", "--ignore-scripts"], `bun install in ${root}`, {
    cwd: root,
  });
}

export interface Release {
  readonly tag: string;
  readonly version: string;
  readonly url: string | null;
  readonly publishedAt: string | null;
}

/** The latest GitHub release of `slug`, or the release of `tag`, read with the operator's gh login. */
export async function lookupRelease(exec: Exec, slug: string, tag?: string): Promise<Release> {
  const path = tag === undefined ? `repos/${slug}/releases/latest` : `repos/${slug}/releases/tags/${tag}`;
  const output = await runChecked(exec, ["gh", "api", path], `gh api ${path}`);
  const release = JSON.parse(output) as { tag_name?: unknown; html_url?: unknown; published_at?: unknown };
  if (typeof release.tag_name !== "string") throw new UpdateError(`gh api ${path} returned no tag_name`);
  return {
    tag: release.tag_name,
    version: release.tag_name.replace(/^v/, ""),
    url: typeof release.html_url === "string" ? release.html_url : null,
    publishedAt: typeof release.published_at === "string" ? release.published_at : null,
  };
}
