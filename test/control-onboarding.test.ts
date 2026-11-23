import { expect, test } from "bun:test";
import { createDashboardControls, createReviewIngress } from "../src/cli/daemon/run.js";
import { createProductionRepositoryCliApi } from "../src/cli/repository-api.js";
import { createControlService } from "../src/control/service.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { createControlHandler } from "../src/http/control.js";
import { durableGitHubTargets, manualGitHubReviewIntent } from "../src/ingress/github.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createControlReviewReader } from "../src/storage/control-reviews.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";

test("canonical onboarding identity admits manual reviews without changing URL spelling or target fences", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const gateway = {
      run: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ full_name: "Acme/Widget", default_branch: "main" }),
        stderr: "",
      }),
    } as unknown as GhGateway;
    const lifecycle = createProductionRepositoryCliApi({
      config: { providers: { github: { apiUrl: "https://api.github.com" } }, repositories: [] },
      repositories,
      gateway,
      webhookUrl: "https://parang.example/webhook",
      webhookSecret: "webhook-secret",
    });
    const onboarding = await lifecycle.addFromSlug!("acme/widget");
    expect(onboarding).toMatchObject({
      outcome: "added",
      repository: { externalId: "Acme/Widget", owner: "Acme", name: "Widget" },
    });
    expect(repositories.listRepositories()[0]).toMatchObject({
      externalId: "Acme/Widget",
      owner: "Acme",
      name: "Widget",
      githubHost: "github.com",
      policyDigest: gjcReviewPolicyDigest(),
    });

    const description = createDescriptionObservationV1({ title: "Fixture", body: "Review current changes" });
    const headSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    const resolvedPullRequests: number[] = [];
    const runtime = {
      resolvePullRequest: async (_repository: unknown, pullRequestNumber: number) => {
        resolvedPullRequests.push(pullRequestNumber);
        return {
          headSha,
          baseSha,
          observedDescriptionDigest: description.observedDescriptionDigest,
          projectionDigest: description.projection.projectionDigest,
          intentProjection: description.projection,
        };
      },
      refreshCi: async (repository: { id: string; reviewConfigId?: string }, pullRequestNumber: number) => {
        if (repository.reviewConfigId === undefined) throw new Error("Onboarded fixture generation is missing");
        return {
          repositoryId: repository.id,
          pullRequestNumber,
          headSha,
          baseSha,
          reviewConfigId: repository.reviewConfigId,
          status: "PASSED" as const,
          running: false,
          observedDescriptionDigest: description.observedDescriptionDigest,
          projectionDigest: description.projection.projectionDigest,
          intentProjection: description.projection,
        };
      },
    };
    const ingress = createReviewIngress(repositories, runtime);
    const controls = createDashboardControls(repositories, runtime, 3, lifecycle, ingress);
    const service = createControlService(controls, lifecycle, createControlReviewReader(database));
    const handler = createControlHandler({ token: "integration-token-0123456789abcdef", service });
    const request = async (url: string) => {
      const response = await handler(
        new Request("http://localhost/control/v1", {
          method: "POST",
          headers: { authorization: "Bearer integration-token-0123456789abcdef", "content-type": "application/json" },
          body: JSON.stringify({ operation: "review.request", input: { url } }),
        }),
      );
      return { response, body: await response.json() };
    };

    const lowerUrl = "https://github.com/acme/widget/pull/7";
    const canonicalUrl = "https://github.com/Acme/Widget/pull/8";
    expect(manualGitHubReviewIntent(lowerUrl, "audit", durableGitHubTargets(repositories)).pullRequestUrl).toBe(
      lowerUrl,
    );
    const lower = await request(lowerUrl);
    expect(lower.response.status).toBe(200);
    expect(lower.body).toMatchObject({ ok: true, data: { outcome: "accepted" } });
    expect(lower.body.data.jobs).toHaveLength(1);
    expect(lower.body.data.jobs[0].pullRequestUrl).toBe("https://github.com/Acme/Widget/pull/7");
    expect(lower.body.data.jobs[0].repositoryId).toBe(onboarding.repository.id);

    const canonical = await request(canonicalUrl);
    expect(canonical.response.status).toBe(200);
    expect(canonical.body).toMatchObject({ ok: true, data: { outcome: "accepted" } });
    expect(canonical.body.data.jobs).toHaveLength(1);
    expect(canonical.body.data.jobs[0].pullRequestUrl).toBe(canonicalUrl);
    expect(canonical.body.data.jobs[0].repositoryId).toBe(onboarding.repository.id);
    expect(resolvedPullRequests).toEqual([7, 8]);

    // Another host is never a target. (Other repositories on the configured host are
    // reviewable without being added; see test/manual-review-any-repository.test.ts.)
    const rejected = await request("https://github.example.com/Acme/Widget/pull/11");
    expect(rejected.response.status).toBe(400);
    expect(rejected.body).toMatchObject({ ok: false, error: { code: "USAGE" } });
    expect(resolvedPullRequests).toEqual([7, 8]);

    // With automatic reviews off a manual request is still admitted.
    await lifecycle.update!(onboarding.repository.id, { enabled: false });
    const disabled = await request("https://github.com/acme/widget/pull/12");
    expect(disabled.response.status).toBe(200);
    expect(disabled.body).toMatchObject({ ok: true, data: { outcome: "accepted" } });
    expect(resolvedPullRequests).toEqual([7, 8, 12]);
  } finally {
    database.close();
  }
});
