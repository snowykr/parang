import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** The REST pull request read that names the base repository's stable identity. */
export function isPullRequestSourceRead(args: readonly string[]): boolean {
  return args.includes("GET") && /^repos\/[^/]+\/[^/]+\/pulls\/\d+$/.test(args[1] ?? "");
}

export function pullRequestSourceResponse(
  args: readonly string[],
  pullRequest: { readonly headRefOid: string; readonly baseRefOid: string },
): { readonly exitCode: 0; readonly stdout: string; readonly stderr: "" } {
  const [, fullName, number] = /^repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/.exec(args[1] ?? "") ?? [];
  return {
    exitCode: 0,
    stdout: JSON.stringify({
      number: Number(number),
      state: "open",
      head: { sha: pullRequest.headRefOid },
      base: { sha: pullRequest.baseRefOid, repo: { full_name: fullName, node_id: "R_fixture" } },
    }),
    stderr: "",
  };
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * Executable `gh` and `git` stand-ins for a resident's direct source fetch. The one approved fetch is served from a
 * local repository, any other URL fails, and every other Git command runs the real executable.
 */
export async function writeReviewSourceCommands(options: {
  readonly bin: string;
  readonly log: string;
  /** Read at run time, so the repository and the response may be created later. */
  readonly repository: string;
  readonly pullRequestResponse: string;
  readonly host: string;
  readonly fullName: string;
  readonly pullRequestNumber: number;
  /** Shell run before each Git command. */
  readonly gitHook?: string;
}): Promise<void> {
  const { host, fullName } = options;
  await mkdir(options.bin, { mode: 0o700 });
  await writeFile(options.log, "");
  const record = (line: string) => `printf '%s\\n' ${line} >> ${quote(options.log)}`;
  await writeFile(
    join(options.bin, "gh"),
    `#!/bin/sh
${record("gh")}
[ "$*" = ${quote(`api repos/${fullName}/pulls/${options.pullRequestNumber} --method GET --hostname ${host}`)} ] || exit 1
exec /bin/cat ${quote(options.pullRequestResponse)}
`,
    { mode: 0o700 },
  );
  await writeFile(
    join(options.bin, "git"),
    `#!/bin/sh
${record("git")}
${options.gitHook ?? ""}
gitdir=
fetch=
url=
for arg do
  case "$arg" in
    --git-dir=*) gitdir="\${arg#--git-dir=}" ;;
    fetch) fetch=1 ;;
    https://*) url="$arg" ;;
  esac
done
if [ -n "$fetch" ]; then
  [ "$url" = ${quote(`https://${host}/${fullName}.git`)} ] && [ -n "$gitdir" ] || exit 1
  ${record("fetch")}
  exec /bin/cp -R ${quote(join(options.repository, ".git", "objects"))}/. "$gitdir/objects/"
fi
[ -z "$url" ] || exit 1
exec /usr/bin/git "$@"
`,
    { mode: 0o700 },
  );
}
