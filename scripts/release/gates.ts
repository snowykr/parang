import type { CheckRun, GitHub, PullRequest, Review } from "./github.js";

export type GateState = "verified" | "pending" | "failed" | "action_required";

export interface Gate {
  readonly name: string;
  readonly state: GateState;
  readonly detail: string;
  readonly url?: string;
  /** What to say on the pull request before this gate holds. */
  readonly disclose?: string;
}

const ciWorkflow = ".github/workflows/ci.yml";
const ciJobs = ["Check", "Test", "Test (arm64)"] as const;
const gitGuardian = { name: "GitGuardian Security Checks", appId: 46505 } as const;

function checkGate(name: string, check: CheckRun | undefined): Gate {
  if (check === undefined) return { name, state: "pending", detail: "not reported for this commit yet" };
  const { url } = check;
  if (check.status !== "completed") return { name, state: "pending", detail: check.status, url };
  return { name, state: check.conclusion === "success" ? "verified" : "failed", detail: `${check.conclusion}`, url };
}

/**
 * The CI jobs of one commit from the newest run of one event. A pull request run and a push run of
 * the same commit are different evidence, and a manual run is neither.
 */
export function ciGates(github: GitHub, sha: string, event: "pull_request" | "push", branch: string): Gate[] {
  const [newest] = github
    .workflowRuns(`head_sha=${sha}&event=${event}`)
    .filter((run) => run.path === ciWorkflow && run.headSha === sha && run.event === event && run.branch === branch)
    .sort((left, right) => right.id - left.id);
  const jobs = newest === undefined ? [] : github.workflowJobs(newest.id);
  return ciJobs.map((name) =>
    checkGate(
      name,
      jobs.find((job) => job.name === name),
    ),
  );
}

export function gitGuardianGate(github: GitHub, sha: string, pullRequest: number | undefined): Gate {
  const check = github.checkRuns(sha).find((run) => run.name === gitGuardian.name && run.appId === gitGuardian.appId);
  const gate = checkGate(gitGuardian.name, check);
  if (check?.conclusion !== "neutral") return gate;
  // GitGuardian skips a diff that is too large. GitHub accepts that; it is still no scan, and the
  // pull request has to say so.
  const disclosed = (pullRequest === undefined ? [] : github.comments(pullRequest)).some(
    ({ login, body }) => login === github.owner && body.includes(sha) && /\bnot scanned\b/i.test(body),
  );
  return disclosed
    ? { ...gate, state: "verified", detail: "neutral, NOT scanned, disclosed on the pull request" }
    : {
        ...gate,
        state: "action_required",
        detail: "neutral, NOT scanned, and the pull request does not say so",
        disclose: `GitGuardian reported NEUTRAL for the combined change of ${sha}: it was not scanned. This is not a passing scan; rely on the scans of the included pull requests.`,
      };
}

/** Parang posts with the owner's login and states its verdict only in the body. */
export function parangGate(owner: string, reviews: readonly Review[], head: string): Gate {
  const name = "Parang review";
  const newest = reviews
    .filter(
      (review) =>
        review.login === owner &&
        !review.dismissed &&
        review.commit === head &&
        (review.body.match(/<!-- parang:/g) ?? []).length === 1 &&
        /<!-- parang:pub\.v2:[0-9a-f]{64} -->/.test(review.body),
    )
    .sort((left, right) => right.submittedAt.localeCompare(left.submittedAt))[0];
  if (newest === undefined) return { name, state: "pending", detail: "no review of this exact head yet" };
  const verdict = /^## Verdict\n\n\*\*([^*\n]+)\*\*/.exec(newest.body.replaceAll("\r\n", "\n"))?.[1] ?? "no verdict";
  return { name, state: verdict === "APPROVED" ? "verified" : "action_required", detail: verdict, url: newest.url };
}

/** Everything that has to hold for the exact head of a promotion pull request before it is merged or published. */
export function promotionGates(github: GitHub, pull: PullRequest): Gate[] {
  return [
    ...ciGates(github, pull.headSha, "pull_request", pull.headRef),
    gitGuardianGate(github, pull.headSha, pull.number),
    parangGate(github.owner, github.reviews(pull.number), pull.headSha),
  ];
}

export function describeGates(gates: readonly Gate[]): string {
  return gates
    .map(
      (gate) =>
        `  ${gate.state.padEnd(15)} ${gate.name}: ${gate.detail}${gate.url === undefined ? "" : `  ${gate.url}`}`,
    )
    .join("\n");
}
