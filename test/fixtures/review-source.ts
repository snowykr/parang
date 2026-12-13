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
