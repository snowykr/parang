import { Refusal } from "./errors.js";
import { Git, type RemoteRefs } from "./git.js";
import { GitHub, repositoryName } from "./github.js";

/** Runs `action` on the current repository; a scratch repository keeps nothing. */
export function withRepository<T>(scratch: boolean, action: (git: Git, github: GitHub, refs: RemoteRefs) => T): T {
  const git = Git.open(process.cwd(), { scratch });
  try {
    git.requireCleanTree();
    const refs = git.remoteRefs();
    const manifest = git.file("HEAD", "package.json");
    if (manifest === undefined) throw new Refusal("HEAD has no package.json");
    return action(git, new GitHub(repositoryName(manifest), git.root), refs);
  } finally {
    git.close();
  }
}
