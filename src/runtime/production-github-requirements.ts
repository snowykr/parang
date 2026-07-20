import type { ChangedPathManifestEntryV1 } from "../contracts/bundle.js";
import type { RepositoryConfig } from "../config/types.js";
import type { GhGateway } from "../github-user/gh-gateway.js";
function parseApiObject(stdout: string, source: string): Record<string, unknown> { const value: unknown = JSON.parse(stdout);
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${source} returned an invalid object`);
  return value as Record<string, unknown>;
}
function slurpedArray(stdout: string, source: string): Record<string, unknown>[] { const value: unknown = JSON.parse(stdout);
  if (!Array.isArray(value) || !value.every(Array.isArray)) throw new TypeError(`${source} returned an invalid paginated response`);
  return records(value.flat(), source);
}
function apiWorkflowRuns(stdout: string, source: string): Record<string, unknown>[] { const value: unknown = JSON.parse(stdout);
  if (!Array.isArray(value)) throw new TypeError(`${source} returned an invalid paginated workflow-runs response`);
  const runs: Record<string, unknown>[] = [];
  for (const page of value) { if (page === null || typeof page !== "object" || Array.isArray(page)) throw new TypeError(`${source} returned an invalid workflow-runs page`);
    const response = page as Record<string, unknown>;
    if (!Number.isSafeInteger(response.total_count) || (response.total_count as number) < 0 || !Array.isArray(response.workflow_runs)) throw new TypeError(`${source} returned an invalid workflow-runs page`);
    runs.push(...records(response.workflow_runs, source));
  }
  return runs;
}
function isPassed(check: { readonly bucket: string }): boolean { return check.bucket === "pass" || check.bucket === "PASS";
}
function records(values: unknown[], source: string): Record<string, unknown>[] { return values.map((value) => { if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${source} returned an invalid item`);
    return value as Record<string, unknown>;
  });
}
function codeOwnersPattern(pattern: string): RegExp | undefined {
  if (pattern.length === 0 || pattern.length > 1_024 || /[!\\[\]]/.test(pattern) || pattern.includes("\\") || pattern.includes("***")) return undefined;
  const anchored = pattern.startsWith("/");
  const normalized = anchored ? pattern.slice(1) : pattern;
  if (normalized.length === 0) return undefined;
  let source = anchored ? "^" : "(?:^|.*/)";
  for (let index = 0; index < normalized.length; index += 1) {
    const character = normalized[index]!;
    if (character === "*" && normalized[index + 1] === "*") {
      if (normalized[index + 2] === "/") { source += "(?:[^/]+/)*"; index += 2; }
      else { source += ".*"; index += 1; }
    } else if (character === "*") source += "[^/]*";
    else if (character === "?") source += "[^/]";
    else source += character.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
  }
  return new RegExp(`${source}${normalized.endsWith("/") ? ".*" : "$"}`);
}
function parseCodeOwners(text: string): Readonly<{ readonly pattern: RegExp; readonly owners: readonly string[] }>[] | undefined { const entries: { pattern: RegExp; owners: readonly string[] }[] = [];
  if (text.length > 1_000_000) return undefined;
  for (const rawLine of text.split(/\r?\n/)) { const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const fields = line.split(/\s+/);
    const pattern = codeOwnersPattern(fields.shift() ?? "");
    if (entries.length >= 10_000 || pattern === undefined || fields.length === 0 || fields.some((owner) => !/^@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\/[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9]))?$/.test(owner))) return undefined;
    entries.push({ pattern, owners: fields.map((owner) => owner.toLowerCase()) });
  }
  return entries;
}
function ownersForPath(entries: readonly { readonly pattern: RegExp; readonly owners: readonly string[] }[], path: string): readonly string[] | undefined { let owners: readonly string[] | undefined;
  for (const entry of entries) if (entry.pattern.test(path)) owners = entry.owners;
  return owners;
}
export async function githubRequirementsSatisfied( gateway: GhGateway, repository: RepositoryConfig, pr: Awaited<ReturnType<GhGateway["getPullRequest"]>>, checks: readonly { readonly name: string; readonly bucket: string }[], parangLogin: string, changedPaths: readonly ChangedPathManifestEntryV1[], ): Promise<boolean> { const slug = `${repository.owner}/${repository.name}`;
  const command = async (args: readonly string[]): Promise<string> => { const result = await gateway.run(args);
    if (result.exitCode !== 0) throw new Error(`GitHub API request failed: ${result.stderr}`);
    return result.stdout;
  };
  const api = async (endpoint: string): Promise<Record<string, unknown>> => parseApiObject(await command(["api", endpoint, "--method", "GET"]), endpoint);
  const array = async (endpoint: string): Promise<Record<string, unknown>[]> => slurpedArray(await command(["api", endpoint, "--method", "GET", "--paginate", "--slurp"]), endpoint);
  const base = encodeURIComponent(pr.baseRefName ?? repository.defaultBranch);
  const codeOwnerApproval = async (approvedLogins: ReadonlySet<string>): Promise<boolean> => { const content = async (path: string): Promise<string | undefined> => { try { const value = await api(`repos/${slug}/contents/${path}?ref=${encodeURIComponent(pr.baseRefOid)}`);
        if (value.type !== "file" || value.encoding !== "base64" || typeof value.content !== "string") return undefined;
        const encoded = value.content.replace(/\n/g, "");
        if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) return undefined;
        return Buffer.from(encoded, "base64").toString("utf8");
      } catch (error) { if (error instanceof Error && /\b404\b|not found/i.test(error.message)) return undefined;
        throw error;
      }
    };
    let codeOwners: string | undefined;
    for (const path of [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]) { codeOwners = await content(path);
      if (codeOwners !== undefined) break;
    }
    if (codeOwners === undefined) return false;
    const entries = parseCodeOwners(codeOwners);
    if (entries === undefined) return false;
    const teamMembers = new Map<string, boolean>();
    const approvedOwner = async (owner: string): Promise<boolean> => { if (!owner.includes("/")) return approvedLogins.has(owner.slice(1));
      for (const login of approvedLogins) { const key = `${owner}/${login}`;
        let member = teamMembers.get(key);
        if (member === undefined) { const [org, team] = owner.slice(1).split("/");
          try { const membership = await api(`orgs/${org}/teams/${team}/memberships/${login}`);
            member = membership.state === "active";
          } catch (error) { if (error instanceof Error && /\b404\b|not found/i.test(error.message)) member = false;
            else throw error;
          }
          teamMembers.set(key, member);
        }
        if (member) return true;
      }
      return false;
    };
    for (const change of changedPaths) { const paths = change.status === "A" ? [change.newPath!] : change.status === "D" ? [change.oldPath!] : [change.oldPath!, change.newPath!];
      for (const path of new Set(paths)) { const owners = ownersForPath(entries, path);
        if (owners !== undefined && !(await Promise.all(owners.map(approvedOwner))).some(Boolean)) return false;
      }
    }
    return true;
  };
  let protection: Record<string, unknown> | undefined;
  try { protection = await api(`repos/${slug}/branches/${base}/protection`);
  } catch (error) { if (!(error instanceof Error) || !/\b404\b|not found/i.test(error.message)) throw error;
  }
  const rules = await array(`repos/${slug}/rules/branches/${base}?per_page=100`);
  const requiredChecks = new Set<string>();
  let requiresCheckApplicationProvenance = false;
  const requireChecks = (value: unknown): boolean => { if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const control = value as Record<string, unknown>;
    const contexts = control.contexts;
    const configured = control.checks;
    if (!Array.isArray(contexts) || contexts.some((context) => typeof context !== "string")) return false;
    if (configured !== undefined) { if (!Array.isArray(configured)) return false;
      for (const check of configured) { if (check === null || typeof check !== "object" || Array.isArray(check)) return false;
        const entry = check as Record<string, unknown>;
        if (typeof entry.context !== "string") return false;
        if ("app_id" in entry) { if (typeof entry.app_id !== "number" || !Number.isSafeInteger(entry.app_id)) return false;
          requiresCheckApplicationProvenance = true;
        }
      }
    }
    for (const context of contexts) requiredChecks.add(context);
    for (const check of configured ?? []) requiredChecks.add((check as Record<string, unknown>).context as string);
    return true;
  };
  const enabled = (value: unknown): boolean | undefined => { if (value === null) return false;
    if (typeof value === "boolean") return value;
    if (value !== null && typeof value === "object" && !Array.isArray(value) && typeof (value as Record<string, unknown>).enabled === "boolean") return (value as Record<string, unknown>).enabled as boolean;
    return undefined;
  };
  const reviewRequirement = async (parameters: unknown): Promise<boolean> => { if (parameters === null || typeof parameters !== "object" || Array.isArray(parameters)) return false;
    const control = parameters as Record<string, unknown>;
    const count = control.required_approving_review_count;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1) return false;
    const reviews = gateway.getPullRequestReviews === undefined
      ? await array(`repos/${slug}/pulls/${pr.number}/reviews?per_page=100`)
      : (await gateway.getPullRequestReviews({ owner: repository.owner, repo: repository.name, number: pr.number })).map((review) => ({ state: review.state, commit_id: review.commitId, user: { login: review.login } }));
    if (reviews.some((review) => typeof review.state !== "string" || typeof review.commit_id !== "string" || review.user === null || typeof review.user !== "object" || Array.isArray(review.user) || typeof (review.user as Record<string, unknown>).login !== "string")) return false;
    const approved = reviews.filter((review) => review.state === "APPROVED" && ((review.user as Record<string, unknown>).login as string).toLowerCase() !== parangLogin.toLowerCase() && String(review.commit_id).toLowerCase() === pr.headRefOid.toLowerCase(), );
    const reviewers = new Set(approved.map((review) => ((review.user as Record<string, unknown>).login as string).toLowerCase()));
    if (reviewers.size < count) return false;
    if ((control.require_code_owner_reviews === true || control.require_code_owner_review === true) && !await codeOwnerApproval(reviewers)) return false;
    if (control.require_last_push_approval === true) return false;
    return true;
  };
  const conversationsResolved = async (): Promise<boolean> => { const query = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{isResolved}pageInfo{hasNextPage}}}}}";
    const value = parseApiObject(await command(["api", "graphql", "-f", `query=${query}`, "-f", `owner=${repository.owner}`, "-f", `name=${repository.name}`, "-F", `number=${pr.number}`]), "review threads");
    const data = value.data;
    if (data === null || typeof data !== "object" || Array.isArray(data)) return false;
    const repo = (data as Record<string, unknown>).repository;
    if (repo === null || typeof repo !== "object" || Array.isArray(repo)) return false;
    const pull = (repo as Record<string, unknown>).pullRequest;
    if (pull === null || typeof pull !== "object" || Array.isArray(pull)) return false;
    const threads = (pull as Record<string, unknown>).reviewThreads;
    if (threads === null || typeof threads !== "object" || Array.isArray(threads)) return false;
    const threadData = threads as Record<string, unknown>;
    if (!Array.isArray(threadData.nodes) || threadData.nodes.some((thread) => thread === null || typeof thread !== "object" || Array.isArray(thread) || (thread as Record<string, unknown>).isResolved !== true)) return false;
    const page = threadData.pageInfo;
    return page !== null && typeof page === "object" && !Array.isArray(page) && (page as Record<string, unknown>).hasNextPage === false;
  };
  const restrictions = (value: unknown): boolean => value === null || ( value !== null && typeof value === "object" && !Array.isArray(value) && ["users", "teams", "apps"].every((field) => Array.isArray((value as Record<string, unknown>)[field]))
  );
  const classicControl = (value: unknown): boolean => enabled(value) !== undefined;
  const commits = async (): Promise<Record<string, unknown>[]> => array(`repos/${slug}/pulls/${pr.number}/commits?per_page=100`);
  const signed = async (): Promise<boolean> => (await commits()).every((commit) => { const verification = commit.verification;
    return verification !== null && typeof verification === "object" && !Array.isArray(verification) && (verification as Record<string, unknown>).verified === true;
  });
  const linear = async (): Promise<boolean> => (await commits()).every((commit) => Array.isArray(commit.parents) && commit.parents.length <= 1);
  const workflows = async (parameters: unknown): Promise<boolean> => { if (parameters === null || typeof parameters !== "object" || Array.isArray(parameters)) return false;
    const configured = (parameters as Record<string, unknown>).workflows;
    if (!Array.isArray(configured) || configured.length === 0 || configured.some((workflow) => workflow === null || typeof workflow !== "object" || Array.isArray(workflow) || typeof (workflow as Record<string, unknown>).path !== "string")) return false;
    const endpoint = `repos/${slug}/actions/runs?head_sha=${encodeURIComponent(pr.headRefOid)}&per_page=100`;
    const runs = apiWorkflowRuns(await command(["api", endpoint, "--method", "GET", "--paginate", "--slurp"]), endpoint);
    const workflowPath = (path: string): string => path.replace(/@refs\/[^/]+\/.+$/, "");
    if (runs.some((run) => typeof run.path !== "string" || typeof run.head_sha !== "string" || typeof run.status !== "string" || typeof run.conclusion !== "string")) return false;
    return configured.every((workflow) => { const path = workflowPath((workflow as Record<string, unknown>).path as string);
      return runs.some((run) => String(run.head_sha).toLowerCase() === pr.headRefOid.toLowerCase() && run.status === "completed" && run.conclusion === "success" && workflowPath(run.path as string) === path);
    });
  };
  if (protection !== undefined) { const classicChecks = protection.required_status_checks;
    if (classicChecks !== null && !requireChecks(classicChecks)) return false;
    const classicReviews = protection.required_pull_request_reviews;
    if (classicReviews !== null && !await reviewRequirement(classicReviews)) return false;
    const classicSignatures = enabled(protection.required_signatures);
    const classicLinearHistory = enabled(protection.required_linear_history);
    if (classicSignatures === undefined || classicLinearHistory === undefined) return false;
    if (!restrictions(protection.restrictions)) return false;
    if (classicControl(protection.enforce_admins) === false) return false;
    for (const name of ["allow_force_pushes", "allow_deletions", "block_creations", "lock_branch", "allow_fork_syncing"] as const) { if (classicControl(protection[name]) === false) return false;
    }
    if (enabled(protection.required_conversation_resolution) && !await conversationsResolved()) return false;
    if (classicSignatures && !await signed()) return false;
    if (classicLinearHistory && !await linear()) return false;
    const knownClassic = new Set([
      "url", "name", "protection_url", "required_status_checks", "required_pull_request_reviews", "required_signatures", "required_linear_history", "enforce_admins", "restrictions", "allow_force_pushes", "allow_deletions", "block_creations", "required_conversation_resolution", "lock_branch", "allow_fork_syncing", "required_deployments", ]);
    for (const [name, value] of Object.entries(protection)) { if (!knownClassic.has(name)) return false;
      if (name === "required_deployments" && value !== null) return false;
    }
  }
  for (const rule of rules) { const type = rule.type;
    const parameters = rule.parameters;
    if (typeof type !== "string") return false;
    if (type === "required_status_checks") { if (parameters === null || typeof parameters !== "object" || Array.isArray(parameters)) return false;
      const configured = (parameters as Record<string, unknown>).required_status_checks;
      if (!Array.isArray(configured)) return false;
      for (const check of configured) { if (check === null || typeof check !== "object" || Array.isArray(check) || typeof (check as Record<string, unknown>).context !== "string") return false;
        const integrationId = (check as Record<string, unknown>).integration_id;
        if (integrationId !== undefined && integrationId !== null) { if (typeof integrationId !== "number" || !Number.isSafeInteger(integrationId)) return false;
          requiresCheckApplicationProvenance = true;
        }
        requiredChecks.add((check as Record<string, unknown>).context as string);
      }
    } else if (type === "pull_request") { if (!await reviewRequirement(parameters)) return false;
      if (parameters === null || typeof parameters !== "object" || Array.isArray(parameters)) return false;
      const control = parameters as Record<string, unknown>;
      if (control.required_review_thread_resolution === true && !await conversationsResolved()) return false;
    } else if (type === "required_workflows") { if (!await workflows(parameters)) return false;
    } else if (type === "required_signatures") { if (!await signed()) return false;
    } else if (type === "required_linear_history") { if (!await linear()) return false;
    } else if (type === "merge_queue") { if (parameters === null || typeof parameters !== "object" || Array.isArray(parameters)) return false;
      for (const value of Object.values(parameters as Record<string, unknown>)) { if (typeof value !== "string" && (typeof value !== "number" || !Number.isSafeInteger(value))) return false;
      }
    } else if (!["creation", "update", "deletion", "non_fast_forward"].includes(type)) { return false;
    }
  }
  return !requiresCheckApplicationProvenance && requiredChecks.size > 0 && [...requiredChecks].every((name) => checks.some((check) => check.name === name && isPassed(check)));
}
