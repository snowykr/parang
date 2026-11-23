import { policyReviewConfigId } from "../../src/cli/policy-identity.js";
import type { RepositoryConfig } from "../../src/config/types.js";
import { gjcReviewPolicyDigest } from "../../src/runtime/gjc-review-session.js";
import type { Repositories } from "../../src/storage/repositories.js";

/** Creates repository rows with their current review identity, as `parang repo add` leaves them. */
export function seedRepositories(
  repositories: Repositories,
  list: readonly RepositoryConfig[],
  githubHost = "github.com",
): void {
  for (const repository of list)
    repositories.createRepository({
      ...repository,
      reviewConfigId: policyReviewConfigId(repository, githubHost),
      policyDigest: gjcReviewPolicyDigest(),
      githubHost,
    });
}
