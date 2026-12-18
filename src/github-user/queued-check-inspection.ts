import { object } from "./gh-gateway-json.js";
import { assertHeadSha, assertPullRequestRef } from "./types.js";

interface Candidate {
  readonly databaseId: number | null;
  readonly check: {
    readonly name: string;
    readonly state: string;
    readonly link: string | null;
    readonly bucket?: string;
  };
}
interface Observation {
  readonly head: string;
  readonly base: string;
  readonly contexts: readonly Candidate[];
  readonly rollupState: string | null;
  readonly ciApprovalWaiting: boolean;
}
interface Request {
  readonly repository: { readonly owner: string; readonly name: string; readonly host: string };
  readonly headSha: string;
  readonly baseSha: string | null;
  readonly pullRequestNumber: number;
  readonly observedAt: string;
}
function positive(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new Error("Missing Actions identity");
  return value;
}
function succeeded(record: Record<string, unknown>) {
  return record.status === "completed" && record.conclusion === "success";
}
function consistentContexts(contexts: Observation["contexts"]): boolean {
  const checkIds = new Set<number>();
  const links = new Set<string>();
  for (const { databaseId, check } of contexts) {
    if (check.bucket === "fail" || check.bucket === "FAIL") return false;
    if (databaseId !== null) {
      if (!Number.isSafeInteger(databaseId) || databaseId < 1 || checkIds.has(databaseId)) return false;
      checkIds.add(databaseId);
    }
    if (check.link === null) continue;
    if (links.has(check.link)) return false;
    links.add(check.link);
  }
  return true;
}

/** Explicit diagnostic only. Never follow upstream URLs or treat a job id as a check id. */
export async function inspectQueuedCheck(
  request: Request,
  observe: () => Promise<Observation>,
  get: (path: string) => Promise<unknown>,
) {
  const {
    repository: { owner, name, host },
    headSha,
    baseSha,
    observedAt,
  } = request;
  const unknown = {
    status: "unknown",
    reason: null,
    check: null,
    workflowRunLink: null,
    observedAt,
    message: null,
  } as const;
  try {
    assertPullRequestRef({ owner, repo: name, number: request.pullRequestNumber });
    assertHeadSha(headSha);
    if (baseSha === null) return unknown;
    assertHeadSha(baseSha);
    const slug = `${owner}/${name}`;
    const root = `repos/${slug}`;
    const api = host === "github.com" ? "https://api.github.com" : `https://${host}/api/v3`;
    const prefix = `https://${host}/${slug}/actions/runs/`;
    const read = async (path: string) => object(await get(`${root}/${path}`));
    function pair(observation: Observation) {
      if (
        observation.head !== headSha ||
        observation.base !== baseSha ||
        observation.rollupState !== "PENDING" ||
        observation.ciApprovalWaiting ||
        !consistentContexts(observation.contexts)
      )
        return;
      const { contexts } = observation;
      const candidates: {
        runLink: string;
        runId: number;
        queued: number;
        success: number;
        queuedJob: number;
        successJob: number;
        name: string;
      }[] = [];
      for (const q of contexts) {
        if (
          q.databaseId === null ||
          q.check.state !== "QUEUED" ||
          !q.check.link?.startsWith(prefix) ||
          !q.check.name ||
          q.check.name.length > 255 ||
          /[\x00-\x1f\x7f]/.test(q.check.name)
        )
          continue;
        const ids = /^([1-9]\d*)\/job\/([1-9]\d*)$/.exec(q.check.link.slice(prefix.length));
        if (!ids) continue;
        const runId = positive(Number(ids[1]));
        const runLink = prefix + runId;
        for (const sibling of contexts) {
          if (
            sibling.databaseId === null ||
            sibling.databaseId === q.databaseId ||
            sibling.check.state !== "SUCCESS" ||
            sibling.check.name !== q.check.name ||
            !sibling.check.link?.startsWith(`${runLink}/job/`) ||
            sibling.check.link === q.check.link
          )
            continue;
          const jobId = positive(Number(sibling.check.link.slice(runLink.length + 5)));
          if (sibling.check.link !== `${runLink}/job/${jobId}`) continue;
          candidates.push({
            runLink,
            runId,
            queued: positive(q.databaseId),
            success: positive(sibling.databaseId),
            queuedJob: positive(Number(ids[2])),
            successJob: jobId,
            name: q.check.name,
          });
        }
      }
      return candidates.length === 1 ? candidates[0] : undefined;
    }
    const candidate = pair(await observe());
    if (!candidate) return unknown;
    const { queued, success, queuedJob, successJob, runId, runLink } = candidate;
    const check = await read(`check-runs/${queued}`);
    const suiteId = positive(object(check.check_suite).id);
    const appId = positive(object(check.app).id);
    const sameApp = (record: Record<string, unknown>) =>
      object(record.app).id === appId && object(record.app).slug === "github-actions";
    const suite = await read(`check-suites/${suiteId}`);
    if (suite.id !== suiteId || !sameApp(suite) || suite.head_sha !== headSha || !succeeded(suite)) return unknown;
    const path = `actions/runs/${runId}`;
    const run = await read(path);
    const attempt = positive(run.run_attempt);
    const matches = (r: Record<string, unknown>) =>
      r.id === runId &&
      r.run_attempt === attempt &&
      r.head_sha === headSha &&
      r.check_suite_id === suiteId &&
      object(r.repository).full_name === slug &&
      succeeded(r);
    if (!matches(run) || !matches(await read(`${path}/attempts/${attempt}`))) return unknown;
    for (const [id, jobId] of [
      [success, successJob],
      [queued, queuedJob],
    ] as const) {
      const individual = id === queued ? check : await read(`check-runs/${id}`);
      const valid = (record: Record<string, unknown>) =>
        id === queued ? record.status === "queued" && record.conclusion === null : succeeded(record);
      if (
        individual.id !== id ||
        individual.name !== candidate.name ||
        individual.head_sha !== headSha ||
        !sameApp(individual) ||
        object(individual.check_suite).id !== suiteId ||
        individual.details_url !== `${runLink}/job/${jobId}` ||
        !valid(individual)
      )
        return unknown;
      const job = await read(`actions/jobs/${jobId}`);
      if (
        job.id !== jobId ||
        job.run_id !== runId ||
        job.run_attempt !== attempt ||
        job.head_sha !== headSha ||
        job.check_run_url !== `${api}/${root}/check-runs/${id}` ||
        !valid(job)
      )
        return unknown;
    }
    if (!matches(await read(path)) || JSON.stringify(pair(await observe())) !== JSON.stringify(candidate))
      return unknown;
    return {
      status: "confirmed",
      reason: "queued_check_in_successful_actions_attempt",
      check: { name: candidate.name, link: `${runLink}/job/${queuedJob}` },
      workflowRunLink: runLink,
      observedAt,
      message: "GitHub still reports a queued check for a completed workflow. Required CI is still pending.",
    } as const;
  } catch {
    return unknown;
  }
}
