import { expect, test } from "bun:test";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { verifyDiscordEvent } from "../src/ingress/discord.js";
import { dispatchVerifiedChatEvent, ReviewIngressDispatcher } from "../src/ingress/dispatch.js";
import { durableGitHubTargets } from "../src/ingress/github.js";
import { verifySlackEvent } from "../src/ingress/slack.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";

const now = 1_700_000_000_000;
const slackConfig = { signingSecret: "secret", workspaceId: "T1", channelId: "C1", actorIds: ["U1"] };
function slack(body: unknown, timestamp = String(now / 1_000)): [string, Headers] {
  const raw = JSON.stringify(body);
  const signature = `v0=${createHmac("sha256", "secret").update(`v0:${timestamp}:${raw}`).digest("hex")}`;
  return [raw, new Headers({ "x-slack-request-timestamp": timestamp, "x-slack-signature": signature })];
}

test("Slack accepts only signed authorized closed commands", () => {
  const [raw, headers] = slack({
    team_id: "T1",
    event_id: "E1",
    event: { user: "U1", channel: "C1", text: "review https://github.com/acme/widget/pull/7" },
  });
  expect(verifySlackEvent(raw, headers, slackConfig, now)?.command).toEqual({
    kind: "review",
    pullRequestUrl: "https://github.com/acme/widget/pull/7",
  });
  expect(
    verifySlackEvent(
      raw,
      new Headers({ "x-slack-request-timestamp": String(now / 1_000), "x-slack-signature": `v0=${"0".repeat(64)}` }),
      slackConfig,
      now,
    ),
  ).toBeUndefined();
  const [expired, expiredHeaders] = slack(
    { team_id: "T1", event_id: "E2", event: { user: "U1", channel: "C1", text: "status" } },
    "1",
  );
  expect(verifySlackEvent(expired, expiredHeaders, slackConfig, now)).toBeUndefined();
  const [wrongChannel, wrongChannelHeaders] = slack({
    team_id: "T1",
    event_id: "E3",
    event: { user: "U1", channel: "other", text: "status" },
  });
  expect(verifySlackEvent(wrongChannel, wrongChannelHeaders, slackConfig, now)).toBeUndefined();
  const [unknown, unknownHeaders] = slack({
    team_id: "T1",
    event_id: "E4",
    event: { user: "U1", channel: "C1", text: "do anything" },
  });
  expect(verifySlackEvent(unknown, unknownHeaders, slackConfig, now)).toBeUndefined();
});

test("Discord verifies Ed25519 before admitting an authorized command", () => {
  const keys = generateKeyPairSync("ed25519");
  const publicKey = keys.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const timestamp = String(now / 1_000);
  const body = JSON.stringify({
    id: "I1",
    application_id: "A1",
    token: "reply-token",
    guild_id: "G1",
    channel_id: "C1",
    member: { user: { id: "U1" } },
    data: { name: "cancel", options: [{ name: "id", value: "request-1" }] },
  });
  const signature = sign(null, Buffer.from(timestamp + body), keys.privateKey).toString("hex");
  const config = { publicKey, guildId: "G1", channelId: "C1", actorIds: ["U1"] };
  const headers = new Headers({ "x-signature-timestamp": timestamp, "x-signature-ed25519": signature });
  expect(verifyDiscordEvent(body, headers, config, now)?.command).toEqual({ kind: "cancel", id: "request-1" });
  expect(
    verifyDiscordEvent(
      body,
      new Headers({ "x-signature-timestamp": timestamp, "x-signature-ed25519": "0".repeat(128) }),
      config,
      now,
    ),
  ).toBeUndefined();
  expect(
    verifyDiscordEvent(
      body,
      new Headers({
        "x-signature-timestamp": "1",
        "x-signature-ed25519": sign(null, Buffer.from(`1${body}`), keys.privateKey).toString("hex"),
      }),
      config,
      now,
    ),
  ).toBeUndefined();
  const wrongChannel = body.replace('"channel_id":"C1"', '"channel_id":"other"');
  const wrongSignature = sign(null, Buffer.from(timestamp + wrongChannel), keys.privateKey).toString("hex");
  expect(
    verifyDiscordEvent(
      wrongChannel,
      new Headers({ "x-signature-timestamp": timestamp, "x-signature-ed25519": wrongSignature }),
      config,
      now,
    ),
  ).toBeUndefined();
});

test("chat review targets follow durable repository add, removal, and disabled state", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const target = {
      id: "chat-repo",
      provider: "github" as const,
      externalId: "octo_admin/widget",
      owner: "octo_admin",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
      githubHost: "github.com",
      reviewConfigId: "c".repeat(64),
    };
    const description = createDescriptionObservationV1({ title: "Chat review", body: "Chat review body" });
    const queued: string[] = [];
    const reviews = new ReviewIngressDispatcher({
      repositories,
      resolver: {
        resolve: async (intent) => ({
          repositoryId: intent.repositoryId,
          pullRequestNumber: intent.pullRequestNumber,
          actor: intent.actor,
          headSha: "a".repeat(40),
          baseSha: "b".repeat(40),
          observedDescriptionDigest: description.observedDescriptionDigest,
          projectionDigest: description.projection.projectionDigest,
          intentProjection: description.projection,
          presetId: intent.presetId,
          pullRequestUrl: intent.pullRequestUrl,
        }),
      },
      queue: (request) => {
        queued.push(request.repositoryId);
        return { outcome: "accepted" };
      },
    });
    const event = (eventId: string) => ({
      provider: "slack" as const,
      eventId,
      actor: "U1",
      channelId: "C1",
      workspaceId: "T1",
      replyTarget: { provider: "slack" as const, channelId: "C1" },
      command: { kind: "review" as const, pullRequestUrl: "https://github.com/octo_admin/widget/pull/7" },
    });
    const commands = { status: async () => "", cancel: async () => "not_found" as const };
    const options = { reviews, repositories: durableGitHubTargets(repositories), commands };

    expect(await dispatchVerifiedChatEvent(event("before-add"), options)).toBe(
      "That pull request is not an enabled configured repository.",
    );
    repositories.upsertRepository(target);
    expect(await dispatchVerifiedChatEvent(event("after-add"), options)).toBe("Review queued.");
    expect(queued).toEqual([target.id]);

    expect(repositories.removeRepository(target.id)).toBeTrue();
    expect(await dispatchVerifiedChatEvent(event("after-remove"), options)).toBe(
      "That pull request is not an enabled configured repository.",
    );
    // Listed again with automatic reviews off: chat still does not target it.
    expect(repositories.relistRepository(target.id, false)).toBeTrue();
    expect(await dispatchVerifiedChatEvent(event("disabled"), options)).toBe(
      "That pull request is not an enabled configured repository.",
    );
    repositories.upsertRepository(target);
    expect(await dispatchVerifiedChatEvent(event("re-enabled"), options)).toBe("Review queued.");
    expect(queued).toEqual([target.id, target.id]);
  } finally {
    database.close();
  }
});
