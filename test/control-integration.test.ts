import { expect, test } from "bun:test";
import { runCli } from "../src/cli/commands.js";
import { createControlClient } from "../src/cli/control-client.js";
import { createDashboardControls, createReviewIngress, runDaemon } from "../src/cli/daemon/run.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { configuredGitHubHost } from "../src/config/load.js";
import { createControlService } from "../src/control/service.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { createControlHandler } from "../src/http/control.js";
import { createDashboardHandler } from "../src/http/dashboard.js";
import { startWebhookServer } from "../src/http/server.js";
import { githubWebhookReviewIntent, manualGitHubReviewIntent } from "../src/ingress/github.js";
import { StructuredLogger } from "../src/observability/logger.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createControlReviewReader } from "../src/storage/control-reviews.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { ciProof } from "./fixtures/ci-rollup.js";
import { markLocalReady } from "./fixtures/compute-environment.js";
import { testTls } from "./fixtures/tls.js";

test("invalid control token fails before opening daemon config, database or workers", async () => {
  const previous = process.env.PARANG_CONTROL_TOKEN;
  process.env.PARANG_CONTROL_TOKEN = "";
  try {
    await expect(runDaemon("/missing/control-test-config.toml")).rejects.toThrow("Control API token must not be empty");
  } finally {
    if (previous === undefined) delete process.env.PARANG_CONTROL_TOKEN;
    else process.env.PARANG_CONTROL_TOKEN = previous;
  }
});

test("manual request URL spelling resolves a durable job that stays queryable after completion", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const repositoryConfig = {
      id: "acme/widget",
      provider: "github" as const,
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
      githubHost: "github.com",
    };
    const repository = {
      ...repositoryConfig,
      reviewConfigId: policyReviewConfigId(repositoryConfig, "github.com"),
      policyDigest: gjcReviewPolicyDigest(),
    };
    repositories.upsertRepository(repository);
    const description = createDescriptionObservationV1({ title: "Fixture", body: "Review current changes" });
    const observation = {
      repositoryId: repository.id,
      pullRequestNumber: 8,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      reviewConfigId: repository.reviewConfigId,
      policyDigest: repository.policyDigest,
      status: "PASSED" as const,
      running: false,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      intentProjection: description.projection,
    };
    const runtime = { refreshCi: async () => observation, resolvePullRequest: async () => observation };
    const lifecycle = { add: () => undefined, remove: () => true, list: () => [repository], status: () => ({}) };
    const controls = createDashboardControls(repositories, lifecycle, createReviewIngress(repositories, runtime));
    const handler = createControlHandler({
      token: "integration-token-0123456789abcdef",
      service: createControlService(controls, lifecycle, createControlReviewReader(database)),
    });
    const call = (operation: string, input: Record<string, unknown>) =>
      handler(
        new Request("http://localhost/control/v1", {
          method: "POST",
          headers: { authorization: "Bearer integration-token-0123456789abcdef", "content-type": "application/json" },
          body: JSON.stringify({ operation, input }),
        }),
      );
    const requested = await (await call("review.request", { url: "https://github.com/acme/widget/pull/8/" })).json();
    expect(requested).toMatchObject({ ok: true, data: { outcome: "accepted" } });
    expect(requested.data.jobs).toHaveLength(1);
    const jobId = requested.data.jobs[0].id;
    expect(requested.data.jobs[0].pullRequestUrl).toBe("https://github.com/acme/widget/pull/8");
    database.sqlite
      .query("UPDATE review_jobs SET state = 'COMPLETED', finished_at = ? WHERE id = ?")
      .run(new Date().toISOString(), jobId);
    expect(controls.status().jobs.some((job) => job.id === jobId)).toBe(false);
    const shown = await (await call("review.show", { jobId })).json();
    expect(shown).toMatchObject({ ok: true, data: { id: jobId, state: "COMPLETED", cancellation: null } });
    const listed = await (await call("review.list", { state: "COMPLETED", limit: 1, offset: 0 })).json();
    expect(listed.data.map((job: { id: string }) => job.id)).toEqual([jobId]);
  } finally {
    database.close();
  }
});

test("manual submission rejects a target removed before durable host revalidation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    let resolutions = 0;
    const runtime = {
      refreshCi: async () => undefined,
      resolvePullRequest: async () => {
        resolutions += 1;
        return undefined;
      },
    };
    const lifecycle = { add: () => undefined, remove: () => false, list: () => [], status: () => ({}) };
    const ingress = {
      ...createReviewIngress(repositories, runtime),
      targets: () => [
        { id: "acme/widget", externalId: "acme/widget", githubHost: "github.com", reviewConfigId: "c".repeat(64) },
      ],
    };
    const controls = createDashboardControls(repositories, lifecycle, ingress);
    const url = "https://github.com/acme/widget/pull/8";
    const service = createControlService(controls, lifecycle, createControlReviewReader(database));
    await expect(service.execute("review.request", { url })).rejects.toMatchObject({ code: "USAGE" });

    const dashboard = createDashboardHandler({ auth: { username: "operator", password: "secret" }, controls });
    const response = await dashboard(
      new Request("http://localhost/dashboard/api/reviews", {
        method: "POST",
        headers: {
          authorization: `Basic ${Buffer.from("operator:secret").toString("base64")}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ pullRequestUrl: url }),
      }),
    );
    expect(response.status).toBe(400);
    expect(resolutions).toBe(0);
  } finally {
    database.close();
  }
});

test("control and dashboard both treat an opaque downstream submission failure as a server failure", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const repositoryConfig = {
      id: "acme/widget",
      provider: "github" as const,
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
      githubHost: "github.com",
    };
    const repository = {
      ...repositoryConfig,
      reviewConfigId: policyReviewConfigId(repositoryConfig, "github.com"),
      policyDigest: gjcReviewPolicyDigest(),
    };
    repositories.upsertRepository(repository);
    const privateText = "private pull request text from the upstream payload";
    const runtime = {
      refreshCi: async () => undefined,
      resolvePullRequest: async () => {
        throw new TypeError(privateText);
      },
    };
    const lifecycle = { add: () => undefined, remove: () => false, list: () => [repository], status: () => ({}) };
    const ingress = createReviewIngress(repositories, runtime);
    const controls = createDashboardControls(repositories, lifecycle, ingress);
    const url = "https://github.com/acme/widget/pull/8";
    const service = createControlService(controls, lifecycle, createControlReviewReader(database));
    const token = "integration-token-0123456789abcdef";
    const logs: string[] = [];
    const logger = new StructuredLogger({ write: (entry) => logs.push(entry) });
    const control = createControlHandler({
      token,
      service,
      diagnose: (component, error) => logger.error("control failure", { component, error }),
    });
    const controlResponse = await control(
      new Request("http://localhost/control/v1", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ operation: "review.request", input: { url } }),
      }),
    );
    // The control API has exactly one server-failure status: 500 FAILED. It is not a
    // request error, so it cannot be confused with the 400 USAGE mapping.
    expect(controlResponse.status).toBe(500);
    const controlBody = (await controlResponse.json()) as { error: { diagnosticId?: string } };
    const controlDiagnosticId = controlBody.error.diagnosticId ?? "";
    expect(controlDiagnosticId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(logs).toHaveLength(1);
    const logged = logs.join("\n");
    expect(logged).toContain(controlDiagnosticId);
    expect(logged).toContain("caused by TypeError at ");
    expect(logged).not.toContain(privateText);

    const dashboard = createDashboardHandler({ auth: { username: "operator", password: "secret" }, controls });
    const submit = (pullRequestUrl: string) =>
      new Request("http://localhost/dashboard/api/reviews", {
        method: "POST",
        headers: {
          authorization: `Basic ${Buffer.from("operator:secret").toString("base64")}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ pullRequestUrl }),
      });
    const downstream = await dashboard(submit(url));
    // The dashboard reports the same server-class failure as 502 Bad Gateway because the
    // failure comes from upstream validation; the shared taxonomy is "not the caller's fault",
    // not an identical status code.
    expect(downstream.status).toBe(502);
    const downstreamBody = (await downstream.json()) as { error: string; diagnosticId?: string };
    expect(downstreamBody.diagnosticId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(JSON.stringify(downstreamBody)).not.toContain(privateText);

    const malformed = await dashboard(submit("not a pull request url"));
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toEqual({
      error: "Invalid review request. Use a pull request URL on the configured GitHub host.",
    });
  } finally {
    database.close();
  }
});

test("authenticated status redacts credential-bearing worker errors", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const repositoryConfig = {
      id: "acme/widget",
      provider: "github" as const,
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
    };
    const repository = {
      ...repositoryConfig,
      reviewConfigId: policyReviewConfigId(repositoryConfig, "github.com"),
      policyDigest: gjcReviewPolicyDigest(),
    };
    repositories.upsertRepository(repository);
    const description = createDescriptionObservationV1({ title: "Fixture", body: "Review current changes" });
    const job = repositories.recordCiAndEnqueue(repository.id, 8, "a".repeat(40), "PASSED", undefined, {
      baseSha: "b".repeat(40),
      reviewConfigId: repository.reviewConfigId,
      policyDigest: repository.policyDigest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      ...ciProof("SUCCESS", "SATISFIED"),
    });
    if (!job) throw new Error("Expected queued review");
    markLocalReady(repositories);
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("Expected claimed review");
    const diagnostic = "Authorization: Bearer provider-secret-456";
    repositories.failReviewJob(claimed.id, claimed.claimToken, diagnostic);

    const runtime = { refreshCi: async () => undefined };
    const lifecycle = {
      add: () => undefined,
      remove: () => true,
      list: () => [repository],
      status: () => ({}),
    };
    const controls = createDashboardControls(repositories, lifecycle, createReviewIngress(repositories, runtime));
    expect(JSON.stringify(controls.status())).toContain(diagnostic);
    const handler = createControlHandler({
      token: "integration-token-0123456789abcdef",
      service: createControlService(controls, lifecycle, createControlReviewReader(database)),
    });
    const response = await handler(
      new Request("http://localhost/control/v1", {
        method: "POST",
        headers: { authorization: "Bearer integration-token-0123456789abcdef", "content-type": "application/json" },
        body: JSON.stringify({ operation: "status", input: {} }),
      }),
    );
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).not.toContain(diagnostic);
    expect(body).toContain('"state":"FAILED"');
  } finally {
    database.close();
  }
});

test("authenticated HTTP controls preserve queue/attempt identity and durable concurrency", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  const repositoryConfig = {
    id: "acme/widget",
    provider: "github" as const,
    externalId: "acme/widget",
    owner: "acme",
    name: "widget",
    defaultBranch: "main",
    enabled: true,
  };
  const repository = {
    ...repositoryConfig,
    reviewConfigId: policyReviewConfigId(repositoryConfig, "github.com"),
    policyDigest: gjcReviewPolicyDigest(),
  };
  repositories.upsertRepository(repository);
  const description = createDescriptionObservationV1({ title: "Fixture", body: "Review current changes" });
  const job = repositories.recordCiAndEnqueue(repository.id, 8, "a".repeat(40), "PASSED", undefined, {
    baseSha: "b".repeat(40),
    reviewConfigId: repository.reviewConfigId,
    policyDigest: repository.policyDigest,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    ...ciProof("SUCCESS", "SATISFIED"),
  });
  if (!job) throw new Error("Expected queued review");
  database.sqlite.query("UPDATE review_jobs SET request_authority = 'manual' WHERE id = ?").run(job.id);
  const runtime = { refreshCi: async () => undefined };
  const controls = createDashboardControls(
    repositories,
    {
      add: () => {},
      remove: (id) => repositories.removeRepository(id),
      list: () => [],
      status: () => ({}),
    },
    createReviewIngress(repositories, runtime),
  );
  const service = createControlService(
    controls,
    {
      add: () => {},
      remove: (id) => repositories.removeRepository(id),
      list: () => [],
      status: () => ({}),
    },
    createControlReviewReader(database),
  );
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: createControlHandler({ token: "integration-token-0123456789abcdef", service }),
  });
  const call = (operation: string, input: Record<string, unknown>) =>
    fetch(new URL("/control/v1", server.url), {
      method: "POST",
      headers: { authorization: "Bearer integration-token-0123456789abcdef", "content-type": "application/json" },
      body: JSON.stringify({ operation, input }),
    });
  try {
    const shown = await (await call("review.show", { jobId: job.id })).json();
    expect(shown.ok).toBe(true);
    expect(shown.data.cancellation).toMatchObject({ kind: "queued", afterAttempt: 0 });
    const queued = shown.data.cancellation;
    markLocalReady(repositories);
    const first = repositories.claimNextReviewJob();
    if (!first?.claimToken) throw new Error("Expected claimed review");
    expect(
      (await call("review.cancel", { jobId: job.id, queuedAt: queued.queuedAt, afterAttempt: queued.afterAttempt }))
        .status,
    ).toBe(409);
    expect(repositories.hasLiveReviewClaim(first.id, first.claimToken)).toBe(true);
    expect((await call("review.cancel", { jobId: job.id, attempt: 2 })).status).toBe(409);
    expect(repositories.hasLiveReviewClaim(first.id, first.claimToken)).toBe(true);
    expect((await call("review.cancel", { jobId: job.id, attempt: 1 })).status).toBe(200);
    expect(repositories.hasLiveReviewClaim(first.id, first.claimToken)).toBe(false);
    const revision = repositories.computeEnvironments.get("local")!.revision;
    const changeLimit = (expectedRevision: number, laneLimit: number) =>
      call("env.update", { id: "local", expectedRevision, patch: { laneLimit } });
    expect((await changeLimit(revision, 0)).status).toBe(200);
    const paused = new Repositories(database).computeEnvironments.get("local")!;
    expect(paused.laneLimit).toBe(0);
    expect((await changeLimit(revision, 1)).status).toBe(409);
    expect((await changeLimit(paused.revision, 33)).status).toBe(400);
    expect(repositories.computeEnvironments.get("local")!.revision).toBe(paused.revision);
    expect((await changeLimit(paused.revision, 1)).status).toBe(200);
    markLocalReady(repositories);

    repositories.upsertRepository({ ...repository, policyDigest: "d".repeat(64) });
    const staleJobs: { id: string; code: "review_config_changed" | "controller_policy_changed" }[] = [];
    for (const [pullRequestNumber, code] of [
      [9, "review_config_changed"],
      [10, "controller_policy_changed"],
    ] as const) {
      const stale = repositories.recordCiAndEnqueue(
        repository.id,
        pullRequestNumber,
        "a".repeat(40),
        "PASSED",
        undefined,
        {
          baseSha: "b".repeat(40),
          reviewConfigId: repository.reviewConfigId,
          policyDigest: "d".repeat(64),
          ...ciProof("SUCCESS", "SATISFIED"),
          observedDescriptionDigest: description.observedDescriptionDigest,
          projectionDigest: description.projection.projectionDigest,
        },
      );
      if (!stale) throw new Error("Expected stale-policy review job");
      const staleClaim = repositories.claimNextReviewJob();
      if (!staleClaim?.claimToken || staleClaim.id !== stale.id)
        throw new Error("Expected exact claim for stale-policy review job");
      const detail = { phase: "admission", code, reason: "Admitted review policy is stale" } as const;
      repositories.cancelReviewJob(stale.id, staleClaim.claimToken, code, detail, {
        kind: "stale_policy",
        code,
        detail,
        retry: "none",
        phase: "admission",
      });
      staleJobs.push({ id: stale.id, code });
    }

    const reviewReader = createControlReviewReader(database);
    for (const stale of staleJobs) {
      expect(reviewReader.get(stale.id)).toMatchObject({ state: "CANCELLED", completionCode: stale.code });
      expect(reviewReader.list({ state: "CANCELLED" }).find((review) => review.id === stale.id)).toMatchObject({
        completionCode: stale.code,
      });
      const shown = await (await call("review.show", { jobId: stale.id })).json();
      expect(shown).toMatchObject({ ok: true, data: { id: stale.id, state: "CANCELLED", completionCode: stale.code } });
    }
    const listed = await (await call("review.list", { state: "CANCELLED", limit: 10, offset: 0 })).json();
    for (const stale of staleJobs) {
      expect(listed.data.find((review: { id: string }) => review.id === stale.id)).toMatchObject({
        completionCode: stale.code,
      });
    }
  } finally {
    server.stop(true);
    database.close();
  }
});

test("manual review requires an exact durable host binding including the Enterprise port", () => {
  const target = { id: "enterprise", externalId: "Acme/Widget", reviewConfigId: "c".repeat(64) };
  const url = "https://ghe.example.com:8443/Acme/Widget/pull/8";
  expect(() => manualGitHubReviewIntent(url, "fixture", [target])).toThrow();
  expect(() => manualGitHubReviewIntent(url, "fixture", [{ ...target, githubHost: "ghe.example.com:8444" }])).toThrow();
  expect(manualGitHubReviewIntent(url, "fixture", [{ ...target, githubHost: "ghe.example.com:8443" }])).toMatchObject({
    repositoryId: target.id,
    pullRequestNumber: 8,
  });
  expect(() => manualGitHubReviewIntent("https://github.com/Acme/Widget/pull/8", "fixture", [target])).toThrow();
});

test("configured Enterprise HTTPS ports survive CLI status/request and webhook intent parsing", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const host = configuredGitHubHost({
      providers: { github: { apiUrl: "https://ghe.example.com:8443" } },
    });
    expect(host).toBe("ghe.example.com:8443");
    const repositoryConfig = {
      id: "enterprise",
      provider: "github" as const,
      externalId: "Acme/Widget",
      owner: "Acme",
      name: "Widget",
      defaultBranch: "main",
      enabled: true,
      useWebhook: true,
      githubHost: host!,
    };
    const repository = {
      ...repositoryConfig,
      reviewConfigId: policyReviewConfigId(repositoryConfig, host!),
      policyDigest: gjcReviewPolicyDigest(),
    };
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const url = "https://ghe.example.com:8443/Acme/Widget/pull/8";
    const description = createDescriptionObservationV1({ title: "Enterprise", body: "Configured host port" });
    const observation = {
      repositoryId: repository.id,
      pullRequestNumber: 8,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      reviewConfigId: repository.reviewConfigId,
      policyDigest: repository.policyDigest,
      status: "PASSED" as const,
      running: false,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      intentProjection: description.projection,
    };
    const runtime = { resolvePullRequest: async () => observation, refreshCi: async () => observation };
    const lifecycle = { list: () => [repository], add: () => undefined, remove: () => false, status: () => ({}) };
    const controls = createDashboardControls(repositories, lifecycle, createReviewIngress(repositories, runtime));
    const service = createControlService(controls, lifecycle, createControlReviewReader(database));
    const cli = async (command: string[]) => {
      let stdout = "",
        stderr = "";
      const code = await runCli([...command, "--json"], {
        control: service,
        io: {
          writeStdout: (text) => {
            stdout += text;
          },
          writeStderr: (text) => {
            stderr += text;
          },
        },
      });
      expect(stderr).toBe("");
      expect(code).toBe(0);
      return JSON.parse(stdout).data;
    };
    expect(await cli(["review", "status", url])).toMatchObject({
      registration: "registered",
      disposition: "never_seen",
      pullRequestUrl: url,
    });
    expect(await cli(["review", "request", url])).toMatchObject({
      outcome: "accepted",
      jobs: [{ pullRequestUrl: url }],
    });
    expect(await cli(["review", "status", url])).toMatchObject({
      disposition: "queued",
      currentJob: { pullRequestUrl: url },
    });
    expect(
      githubWebhookReviewIntent(
        {
          deliveryId: "enterprise-port",
          event: "pull_request",
          payload: {
            action: "synchronize",
            number: 8,
            repository: { full_name: repository.externalId },
            sender: { login: "fixture" },
            pull_request: { html_url: url, head: { sha: observation.headSha }, base: { sha: observation.baseSha } },
          },
        },
        [repository],
      ),
    ).toMatchObject({ repositoryId: repository.id, pullRequestNumber: 8, pullRequestUrl: url });
    await expect(service.execute("review.status", { url: url.replace(":8443", ":8444") })).rejects.toMatchObject({
      code: "USAGE",
    });
    await expect(service.execute("review.request", { url: url.replace(":8443", ":8444") })).rejects.toMatchObject({
      code: "USAGE",
    });
  } finally {
    database.close();
  }
});

test("the existing daemon listener serves authenticated machine control over TLS", async () => {
  const token = "tls-fixture-control-token-0123456789abcdef";
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = probe.port!;
  probe.stop(true);
  const server = startWebhookServer({
    hostname: "127.0.0.1",
    port,
    tls: testTls,
    control: createControlHandler({ token, service: { execute: async () => ({ ready: true }) } }),
  });
  try {
    expect(
      await createControlClient({ endpoint: server.url.origin, token, ca: testTls.cert }).execute("status", {}),
    ).toEqual({ ready: true });
    await expect(
      createControlClient({ endpoint: server.url.origin, token: "wrong", ca: testTls.cert }).execute("status", {}),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(
      createControlClient({ endpoint: server.url.origin, token }).execute("status", {}),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
  } finally {
    server.stop(true);
  }
});

test("daemon rejects partial TLS identity configuration before opening config or SQLite", async () => {
  const cert = process.env.PARANG_TLS_CERT_FILE,
    key = process.env.PARANG_TLS_KEY_FILE;
  try {
    process.env.PARANG_TLS_CERT_FILE = "/missing/test-cert.pem";
    delete process.env.PARANG_TLS_KEY_FILE;
    await expect(runDaemon("/missing/config.toml")).rejects.toThrow("must be configured together");
    process.env.PARANG_TLS_KEY_FILE = "/missing/test-key.pem";
    await expect(runDaemon("/missing/config.toml")).rejects.toThrow("Unable to read daemon TLS");
  } finally {
    if (cert === undefined) delete process.env.PARANG_TLS_CERT_FILE;
    else process.env.PARANG_TLS_CERT_FILE = cert;
    if (key === undefined) delete process.env.PARANG_TLS_KEY_FILE;
    else process.env.PARANG_TLS_KEY_FILE = key;
  }
});
