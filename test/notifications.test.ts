import { expect, test } from "bun:test";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import {
  type ClaimedOutboxMessage,
  DiscordInteractionReplyTransport,
  DiscordTransport,
  notificationTargetsConfigured,
  OutboxDispatcher,
  type OutboxStore,
  SlackReplyTransport,
  SlackTransport,
} from "../src/notifications/outbox.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { runOneReview } from "../src/workers/scheduler.js";
import { ciProof } from "./fixtures/ci-rollup.js";
import { markLocalReady } from "./fixtures/compute-environment.js";
import { seedRepositories } from "./fixtures/repositories.js";

class FakeOutboxStore implements OutboxStore {
  readonly heartbeats: string[] = [];
  readonly sent: string[] = [];
  readonly transportDeliveries = new Set<string>();
  readonly retries: Array<{ id: string; error: string; availableAt: string }> = [];
  readonly failures: Array<{ id: string; error: string }> = [];

  constructor(private readonly claims: ClaimedOutboxMessage[]) {}

  claimNextOutboxMessage(): ClaimedOutboxMessage | null {
    return this.claims.shift() ?? null;
  }
  heartbeatOutboxMessage(id: string, _claimToken: string): void {
    this.heartbeats.push(id);
  }
  markOutboxSent(id: string, _claimToken: string): void {
    this.sent.push(id);
  }
  hasOutboxTransportDelivery(outboxId: string, transportName: string): boolean {
    return this.transportDeliveries.has(`${outboxId}:${transportName}`);
  }
  markOutboxTransportSent(outboxId: string, transportName: string): void {
    this.transportDeliveries.add(`${outboxId}:${transportName}`);
  }
  retryOutboxMessage(id: string, _claimToken: string, error: string, availableAt: string): void {
    this.retries.push({ id, error, availableAt });
  }
  failOutboxMessage(id: string, _claimToken: string, error: string): void {
    this.failures.push({ id, error });
  }
}

test("poisoned outbox payload is terminal and never reaches a transport", async () => {
  const store = new FakeOutboxStore([
    { id: "poison", topic: "review.completed", payloadJson: "{", attempts: 1, claimToken: "claim-poison" },
  ]);
  let sends = 0;
  const dispatcher = new OutboxDispatcher(store, [
    {
      name: "test",
      send: async () => {
        sends += 1;
      },
    },
  ]);

  await expect(dispatcher.dispatchOne()).resolves.toEqual({
    state: "invalid",
    id: "poison",
    error: "Outbox payload is not valid JSON",
  });
  expect(sends).toBe(0);
  expect(store.failures).toEqual([{ id: "poison", error: "Outbox payload is not valid JSON" }]);
  expect(store.retries).toEqual([]);
  expect(store.sent).toEqual([]);
});

test("retries only incomplete transports and records each successful transport once", async () => {
  const firstClaim = {
    id: "message",
    topic: "review.completed",
    payloadJson: '{"review":1}',
    attempts: 1,
    claimToken: "claim-one",
  };
  const retryClaim = { ...firstClaim, attempts: 2, claimToken: "claim-two" };
  const store = new FakeOutboxStore([firstClaim, retryClaim]);
  let firstSends = 0;
  let secondSends = 0;
  const dispatcher = new OutboxDispatcher(
    store,
    [
      {
        name: "discord",
        send: async () => {
          firstSends += 1;
        },
      },
      {
        name: "telegram",
        send: async () => {
          secondSends += 1;
          if (secondSends === 1) throw new Error("temporary outage");
        },
      },
    ],
    { now: () => new Date("2026-01-01T00:00:00.000Z"), retryDelayMs: () => 1_000 },
  );

  await expect(dispatcher.dispatchOne()).resolves.toEqual({
    state: "retry",
    id: "message",
    error: "telegram: temporary outage",
  });
  expect(store.transportDeliveries).toEqual(new Set(["message:discord"]));
  expect(store.retries).toEqual([
    { id: "message", error: "telegram: temporary outage", availableAt: "2026-01-01T00:00:01.000Z" },
  ]);

  await expect(dispatcher.dispatchOne()).resolves.toEqual({ state: "sent", id: "message" });
  expect(firstSends).toBe(1);
  expect(secondSends).toBe(2);
  expect(store.transportDeliveries).toEqual(new Set(["message:discord", "message:telegram"]));
  expect(store.sent).toEqual(["message"]);
  expect(store.failures).toEqual([]);
});

test("provider-correlated chat replies are delivered only by their provider transport", async () => {
  const store = new FakeOutboxStore([
    {
      id: "chat",
      topic: "chat.command.result",
      payloadJson: '{"provider":"slack","eventId":"E1","channelId":"C1","result":"accepted"}',
      attempts: 1,
      claimToken: "claim",
    },
  ]);
  let discord = 0;
  let slack = 0;
  const dispatcher = new OutboxDispatcher(store, [
    {
      name: "discord",
      accepts: (message) => (message.payload as { provider?: string }).provider === "discord",
      send: async () => {
        discord += 1;
      },
    },
    {
      name: "slack",
      accepts: (message) => (message.payload as { provider?: string }).provider === "slack",
      send: async () => {
        slack += 1;
      },
    },
  ]);
  await expect(dispatcher.dispatchOne()).resolves.toEqual({ state: "sent", id: "chat" });
  expect([discord, slack]).toEqual([0, 1]);
  expect(store.transportDeliveries).toEqual(new Set(["chat:slack"]));
});

test("Slack Events API reply uses authenticated channel/thread delivery and requires ok", async () => {
  const store = new FakeOutboxStore([
    {
      id: "chat",
      topic: "chat.command.result",
      payloadJson:
        '{"provider":"slack","replyTarget":{"provider":"slack","channelId":"C1","threadTs":"7.1"},"result":"accepted"}',
      attempts: 1,
      claimToken: "claim",
    },
  ]);
  let request: Request | undefined;
  const transport = new SlackReplyTransport("xoxb-token", (async (input, init) => {
    request = new Request(input, init);
    return Response.json({ ok: true });
  }) as typeof fetch);
  await expect(new OutboxDispatcher(store, [transport]).dispatchOne()).resolves.toEqual({ state: "sent", id: "chat" });
  expect(request?.url).toBe("https://slack.com/api/chat.postMessage");
  expect(request?.headers.get("authorization")).toBe("Bearer xoxb-token");
  expect(await request?.json()).toMatchObject({ channel: "C1", thread_ts: "7.1" });
  expect(store.sent).toEqual(["chat"]);
});

test("a chat reply carries the command's result, prefixed Error: when it failed, and never the reply target", async () => {
  const interactionToken = "test-token";
  const claim = (id: string, payload: unknown): ClaimedOutboxMessage => ({
    id,
    topic: "chat.command.result",
    payloadJson: JSON.stringify(payload),
    attempts: 1,
    claimToken: "claim",
  });
  const requests: Request[] = [];
  const fetchImpl = (async (input, init) => {
    requests.push(new Request(input, init));
    return Response.json({ ok: true });
  }) as typeof fetch;
  const store = new FakeOutboxStore([
    claim("discord", {
      provider: "discord",
      eventId: "D1",
      channelId: "C1",
      replyTarget: { provider: "discord", applicationId: "app-1", interactionToken },
      outcome: "success",
      result: "Accepted review job job-1",
    }),
    claim("slack-thread", {
      provider: "slack",
      eventId: "E1",
      channelId: "C1",
      replyTarget: { provider: "slack", channelId: "C1", threadTs: "7.1" },
      outcome: "error",
      result: "pull request URL must be an HTTPS GitHub pull-request URL",
    }),
    claim("slack-response", {
      provider: "slack",
      eventId: "E2",
      channelId: "C1",
      replyTarget: { provider: "slack", channelId: "C1", responseUrl: "https://hooks.slack.com/actions/T1/1/abc" },
      outcome: "success",
      result: "No review is running",
    }),
  ]);
  const dispatcher = new OutboxDispatcher(store, [
    new DiscordInteractionReplyTransport(fetchImpl),
    new SlackReplyTransport("xoxb-token", fetchImpl),
  ]);
  for (let index = 0; index < 3; index += 1) expect((await dispatcher.dispatchOne()).state).toBe("sent");
  const bodies = await Promise.all(requests.map((request) => request.text()));
  expect(requests[0]!.url).toBe(`https://discord.com/api/v10/webhooks/app-1/${interactionToken}`);
  expect(JSON.parse(bodies[0]!)).toEqual({ content: "Accepted review job job-1" });
  expect(JSON.parse(bodies[1]!)).toEqual({
    channel: "C1",
    text: "Error: pull request URL must be an HTTPS GitHub pull-request URL",
    thread_ts: "7.1",
  });
  expect(JSON.parse(bodies[2]!)).toEqual({ response_type: "ephemeral", text: "No review is running" });
  for (const body of bodies) {
    expect(body).not.toContain(interactionToken);
    expect(body).not.toContain("replyTarget");
  }
});

test("outbox without an accepting transport is retried rather than marked sent", async () => {
  const store = new FakeOutboxStore([
    {
      id: "orphan",
      topic: "chat.command.result",
      payloadJson: '{"provider":"slack"}',
      attempts: 1,
      claimToken: "claim",
    },
  ]);
  await expect(
    new OutboxDispatcher(store, [{ name: "discord", accepts: () => false, send: async () => undefined }]).dispatchOne(),
  ).resolves.toMatchObject({ state: "retry", id: "orphan" });
  expect(store.sent).toEqual([]);
  expect(store.retries).toHaveLength(1);
});

test("one failing target does not stop delivery to the others, and each failed delivery is reported with its cause", async () => {
  const claim = { id: "failed", topic: "review.failed", payloadJson: '{"jobId":"j"}', attempts: 1, claimToken: "c1" };
  const store = new FakeOutboxStore([claim, { ...claim, attempts: 2, claimToken: "c2" }]);
  const reported: string[] = [];
  let slack = 0;
  let telegramDown = true;
  const notFound = (async () => new Response("gone", { status: 404 })) as unknown as typeof fetch;
  const dispatcher = new OutboxDispatcher(
    store,
    [
      new DiscordTransport("https://discord.example/hook", notFound),
      {
        name: "telegram",
        send: async () => {
          if (telegramDown) throw new Error("telegram outage");
        },
      },
      {
        name: "slack",
        send: async () => {
          slack += 1;
        },
      },
    ],
    {
      now: () => new Date("2026-01-01T00:00:00.000Z"),
      retryDelayMs: () => 1_000,
      diagnose: (error) => reported.push(error.message),
    },
  );
  // Discord answers 404 and Telegram is down: Slack still gets the message, and both failures are reported.
  await expect(dispatcher.dispatchOne()).resolves.toMatchObject({ state: "retry", id: "failed" });
  expect(slack).toBe(1);
  expect(store.transportDeliveries).toEqual(new Set(["failed:slack"]));
  expect(reported).toEqual([
    "Notification failed (review.failed) to discord: Discord delivery failed with HTTP 404",
    "Notification failed (review.failed) to telegram: telegram outage",
  ]);
  // The retry sends only to the targets that have not received it; Discord's 404 is permanent and fails the row.
  telegramDown = false;
  await expect(dispatcher.dispatchOne()).resolves.toMatchObject({ state: "failed", id: "failed" });
  expect(slack).toBe(1);
  expect(store.transportDeliveries).toEqual(new Set(["failed:slack", "failed:telegram"]));
  expect(store.failures).toEqual([{ id: "failed", error: "discord: Discord delivery failed with HTTP 404" }]);
});

/** One queued review of acme/widget#7. */
function queueOneReview(repositories: Repositories): string {
  const description = createDescriptionObservationV1({ title: "Failing", body: "Review" });
  const repository = {
    id: "widget",
    provider: "github" as const,
    externalId: "acme/widget",
    owner: "acme",
    name: "widget",
    defaultBranch: "main",
    enabled: true,
    githubHost: "github.com",
    requirePassedCi: true,
  };
  seedRepositories(repositories, [repository]);
  const job = repositories.recordCiAndEnqueue("widget", 7, "a".repeat(40), "PASSED", undefined, {
    baseSha: "b".repeat(40),
    reviewConfigId: policyReviewConfigId(repository, repository.githubHost),
    policyDigest: gjcReviewPolicyDigest(),
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    ...ciProof("SUCCESS", "SATISFIED"),
  });
  if (!job) throw new Error("expected a queued review");
  return job.id;
}

const jobState = (repositories: Repositories, jobId: string) =>
  (repositories as unknown as { database: ParangDatabase }).database.sqlite
    .query("SELECT state FROM review_jobs WHERE id = ?")
    .get(jobId);

/** A review that fails in the worker, through the real scheduler and storage. */
async function failOneReview(repositories: Repositories): Promise<string> {
  const jobId = queueOneReview(repositories);
  markLocalReady(repositories);
  await expect(
    runOneReview(repositories, async () => {
      throw new Error("model backend exploded");
    }),
  ).rejects.toThrow("model backend exploded");
  expect(jobState(repositories, jobId)).toEqual({ state: "FAILED" });
  return jobId;
}

test("a failed review notifies every configured target once", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database, { notifyReviewFailures: true });
    const jobId = await failOneReview(repositories);
    const deliveries: { url: string; body: string }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      deliveries.push({ url, body: String(init.body) });
      return new Response("ok");
    }) as unknown as typeof fetch;
    const dispatcher = new OutboxDispatcher(repositories, [
      new DiscordTransport("https://discord.example/hook", fetchImpl),
      new SlackTransport("https://slack.example/hook", fetchImpl),
    ]);
    expect((await dispatcher.dispatchOne()).state).toBe("sent");
    expect((await dispatcher.dispatchOne()).state).toBe("empty");
    const line = `Review failed: https://github.com/acme/widget/pull/7 (job ${jobId}, runtime_failure)`;
    expect(deliveries).toEqual([
      { url: "https://discord.example/hook", body: JSON.stringify({ content: line }) },
      { url: "https://slack.example/hook", body: JSON.stringify({ text: line }) },
    ]);
  } finally {
    database.close();
  }
});

test("a failed review enqueues nothing when no notification target is configured", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    await failOneReview(new Repositories(database));
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM outbox").get()).toEqual({ count: 0 });
  } finally {
    database.close();
  }
  expect(notificationTargetsConfigured({})).toBeFalse();
  expect(notificationTargetsConfigured({ PARANG_DISCORD_WEBHOOK_URL: "" })).toBeFalse();
  expect(notificationTargetsConfigured({ PARANG_SLACK_WEBHOOK_URL: "https://hooks.slack.com/x" })).toBeTrue();
  expect(notificationTargetsConfigured({ PARANG_TELEGRAM_BOT_TOKEN: "t" })).toBeFalse();
  expect(notificationTargetsConfigured({ PARANG_TELEGRAM_BOT_TOKEN: "t", PARANG_TELEGRAM_CHAT_ID: "c" })).toBeTrue();
});

test("a review failed by its bounded deferrals is notified once", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database, { notifyReviewFailures: true });
    const jobId = queueOneReview(repositories);
    const code = "publication_preflight_unavailable";
    const completion = {
      kind: "runtime_failure",
      code,
      retry: "defer",
      phase: "publication",
      detail: { phase: "publication", code },
    } as const;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      markLocalReady(repositories);
      const claimed = repositories.claimNextReviewJob();
      expect(claimed?.id).toBe(jobId);
      repositories.deferReviewJob(jobId, claimed!.claimToken!, completion, "2000-01-01T00:00:00.000Z");
    }
    expect(jobState(repositories, jobId)).toEqual({ state: "FAILED" });
    expect(
      database.sqlite.query("SELECT topic, payload_json FROM outbox").all() as {
        topic: string;
        payload_json: string;
      }[],
    ).toEqual([
      {
        topic: "review.failed",
        payload_json: JSON.stringify({ jobId, code, pullRequestUrl: "https://github.com/acme/widget/pull/7" }),
      },
    ]);
  } finally {
    database.close();
  }
});

test("a review whose worker died is notified once when lease recovery fails it", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database, { notifyReviewFailures: true });
    const jobId = queueOneReview(repositories);
    markLocalReady(repositories);
    expect(repositories.claimNextReviewJob()?.id).toBe(jobId);
    database.sqlite.query("UPDATE review_jobs SET lease_expires_at = '2000-01-01T00:00:00.000Z'").run();
    repositories.reconcileExpiredLeases();
    repositories.reconcileExpiredLeases();
    expect(database.sqlite.query("SELECT state, completion_code FROM review_jobs").get()).toEqual({
      state: "FAILED",
      completion_code: "runtime_recovery",
    });
    expect(database.sqlite.query("SELECT topic, payload_json FROM outbox").all()).toEqual([
      {
        topic: "review.failed",
        payload_json: JSON.stringify({
          jobId,
          code: "runtime_recovery",
          pullRequestUrl: "https://github.com/acme/widget/pull/7",
        }),
      },
    ]);
  } finally {
    database.close();
  }
});
