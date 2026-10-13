import { expect, test } from "bun:test";

import {
  type ClaimedOutboxMessage,
  OutboxDispatcher,
  type OutboxStore,
  SlackReplyTransport,
} from "../src/notifications/outbox.js";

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

  await expect(dispatcher.dispatchOne()).resolves.toEqual({ state: "retry", id: "message", error: "temporary outage" });
  expect(store.transportDeliveries).toEqual(new Set(["message:discord"]));
  expect(store.retries).toEqual([
    { id: "message", error: "temporary outage", availableAt: "2026-01-01T00:00:01.000Z" },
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
