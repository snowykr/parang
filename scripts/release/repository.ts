import { Refusal } from "./errors.js";
import { Git, type RemoteRefs } from "./git.js";
import { GitHub, repositoryName } from "./github.js";

/**
 * Runs `action` on the current repository; a scratch repository keeps nothing. `anyTree` is for
 * commands that work from origin alone, so the state of the checkout says nothing about them.
 */
export function withRepository<T>(
  scratch: boolean,
  action: (git: Git, github: GitHub, refs: RemoteRefs) => T,
  options: { readonly anyTree?: boolean } = {},
): T {
  const git = Git.open(process.cwd(), { scratch });
  try {
    if (options.anyTree !== true) git.requireCleanTree();
    const refs = git.remoteRefs();
    const manifest = git.file("HEAD", "package.json");
    if (manifest === undefined) throw new Refusal("HEAD has no package.json");
    return action(git, new GitHub(repositoryName(manifest), git.root), refs);
  } finally {
    git.close();
  }
}
