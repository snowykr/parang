import { expect, test } from "bun:test";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { verifyDiscordEvent } from "../src/ingress/discord.js";
import { verifySlackEvent } from "../src/ingress/slack.js";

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

test("Slack review accepts a pasted URL as Slack sends it: <url> or <url|label>", () => {
  for (const [index, text] of [
    "review <https://github.com/acme/widget/pull/7>",
    "review <https://github.com/acme/widget/pull/7|github.com/acme/widget/pull/7>",
    "review https://github.com/acme/widget/pull/7",
  ].entries()) {
    const [raw, headers] = slack({
      team_id: "T1",
      event_id: `E-link-${index}`,
      event: { user: "U1", channel: "C1", text },
    });
    expect(verifySlackEvent(raw, headers, slackConfig, now)?.command).toEqual({
      kind: "review",
      pullRequestUrl: "https://github.com/acme/widget/pull/7",
    });
  }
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
