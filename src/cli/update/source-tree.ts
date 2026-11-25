import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { parangRevision, parangVersion } from "../../version.js";
import { type Exec, runChecked, UpdateError } from "./system.js";

/** The release version of a source tree (its package.json `version`). */
export async function sourceVersion(root: string): Promise<string> {
  try {
    return parangVersion(root);
  } catch (error) {
    throw new UpdateError(
      `Cannot read the version of ${root}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** The Bun versions a source tree accepts (`engines.bun`), or undefined when it names none. */
export async function sourceBunRange(root: string): Promise<string | undefined> {
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { engines?: { bun?: unknown } };
  return typeof manifest.engines?.bun === "string" ? manifest.engines.bun : undefined;
}

export async function sourceRevision(root: string): Promise<string> {
  const revision = parangRevision(root);
  if (revision === undefined) throw new UpdateError(`${root} is not a git checkout; its revision is unknown`);
  return revision;
}

export interface SourceInfo {
  readonly sourceRoot: string;
  readonly version: string;
  readonly revision: string;
}

export async function describeSource(root: string): Promise<SourceInfo> {
  return { sourceRoot: root, version: await sourceVersion(root), revision: await sourceRevision(root) };
}

/** Removes credentials (`https://user:token@host/…`) from every URL in `text`, before it is logged or shown. */
export function withoutCredentials(text: string): string {
  // Up to the last @ of the authority: a password may contain an unencoded @.
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/'"]*@/gi, "$1");
}

/** `owner/name` of a GitHub remote URL (https, ssh or scp form), or undefined for any other remote. */
export function repositorySlug(remoteUrl: string): string | undefined {
  const match =
    /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(
      remoteUrl.trim(),
    );
  return match === null ? undefined : `${match[1]}/${match[2]}`;
}

/** The `origin` URL of a checkout, or undefined for a tree without `.git` (a staged or installed copy) or without an origin. */
export async function originUrl(exec: Exec, root: string): Promise<string | undefined> {
  if (!existsSync(join(root, ".git"))) return undefined;
  const result = await exec(["git", "-C", root, "remote", "get-url", "origin"]);
  return result.exitCode === 0 && result.stdout.trim() !== "" ? result.stdout.trim() : undefined;
}

/** The `repository` URL in a tree's package.json (a string or `{ url }`), or undefined. */
export async function manifestRepository(root: string): Promise<string | undefined> {
  let manifest: { repository?: unknown };
  try {
    manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { repository?: unknown };
  } catch {
    return undefined;
  }
  const repository = manifest.repository;
  if (typeof repository === "string") return repository;
  const url = (repository as { url?: unknown } | null | undefined)?.url;
  return typeof url === "string" ? url : undefined;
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
    const head = await sourceRevision(root);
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
    options.log(`Cloning ${options.tag} from ${withoutCredentials(options.remote)} into ${root}`);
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
      // git repeats the remote URL in its errors, with any credentials in it.
      throw error instanceof Error ? new UpdateError(withoutCredentials(error.message)) : error;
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
  if (!/^v\d+\.\d+\.\d+$/.test(release.tag_name))
    throw new UpdateError(`The release tag ${release.tag_name} of ${slug} is not a vX.Y.Z release tag`);
  return {
    tag: release.tag_name,
    version: release.tag_name.replace(/^v/, ""),
    url: typeof release.html_url === "string" ? release.html_url : null,
    publishedAt: typeof release.published_at === "string" ? release.published_at : null,
  };
}
