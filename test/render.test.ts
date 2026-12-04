import assert from "node:assert/strict";
import { test } from "node:test";
import { ConfigError, loadConfig } from "../src/config.ts";
import { splitHostPort } from "../src/discord/commands.ts";
import { counterName, isChannelRename } from "../src/discord/counter.ts";
import { emojiName } from "../src/discord/faces.ts";
import {
  COLOR_OFFLINE,
  COLOR_ONLINE,
  renderStatus,
  type StatusContext,
} from "../src/discord/status.ts";
import { formatDuration } from "../src/format.ts";
import type { ServerSnapshot } from "../src/mc/server.ts";

const context: StatusContext = {
  serverName: "trapaholics",
  javaAddress: "java.example:25565",
  bedrockAddress: "bedrock.example:19132",
  face: (player) => `<:f:${player.id}>`,
  sessionStart: (player) => (player.id === "a" ? 1_700_000_000_000 : undefined),
};

const online: ServerSnapshot = {
  online: true,
  version: "26.3",
  maxPlayers: 20,
  players: [
    { id: "a", name: "Alex" },
    { id: "b", name: ".Bedrock_Guy" },
  ],
};

test("counter channel names", () => {
  const label = "mc.example.net";
  assert.equal(counterName(online, label), "mc.example.net: 2 / 20");
  assert.equal(counterName({ ...online, maxPlayers: undefined }, label), "mc.example.net: 2");
  assert.equal(counterName({ ...online, online: false }, label), "Server offline");
});

test("only channel renames are rejected on rate limit", () => {
  assert.equal(isChannelRename({ method: "PATCH", route: "/channels/:id" }), true);
  assert.equal(isChannelRename({ method: "PATCH", route: "/channels/:id/messages/:id" }), false);
  assert.equal(isChannelRename({ method: "GET", route: "/channels/:id" }), false);
});

test("status embed lists players with faces and escapes names", () => {
  const embed = renderStatus(online, context);
  assert.equal(embed.color, COLOR_ONLINE);
  assert.equal(
    embed.description,
    [
      "**Players online: 2 / 20**",
      "",
      "<:f:a> **Alex** - on since <t:1700000000:R>",
      "<:f:b> **.Bedrock\\_Guy**",
    ].join("\n"),
  );
  assert.deepEqual(
    embed.fields?.map((field) => field.value),
    ["`java.example:25565`", "`bedrock.example:19132`"],
  );
  assert.deepEqual(embed.footer, { text: "Minecraft 26.3" });
});

test("status embed for an empty and an offline server", () => {
  assert.match(
    renderStatus({ ...online, players: [] }, context).description ?? "",
    /Players online: 0 \/ 20\*\*\n\nNobody/,
  );
  const offline = renderStatus(
    { online: false, version: undefined, maxPlayers: undefined, players: [] },
    context,
  );
  assert.equal(offline.color, COLOR_OFFLINE);
  assert.equal(offline.description, "**The server is offline.**");
});

test("emoji names fit Discord's 32 character limit", () => {
  assert.equal(emojiName("f".repeat(64)).length, 32);
});

test("durations", () => {
  assert.equal(formatDuration(30_000), "less than a minute");
  assert.equal(formatDuration(65 * 60_000), "1h 5m");
  assert.equal(formatDuration(26 * 3_600_000 + 5 * 60_000), "1d 2h");
});

test("host and port splitting", () => {
  assert.deepEqual(splitHostPort("a.example:19132"), ["a.example", "19132"]);
  assert.deepEqual(splitHostPort("a.example"), ["a.example", undefined]);
});

const env = {
  DISCORD_TOKEN: "t",
  DISCORD_GUILD_ID: "123456789012345678",
  COUNTER_CHANNEL_ID: "123456789012345679",
  STATUS_CHANNEL_ID: "123456789012345680",
  MC_MANAGEMENT_URL: "ws://minecraft:25585",
  MC_MANAGEMENT_SECRET: "a".repeat(40),
  JAVA_ADDRESS: "java.example",
};

test("config loads with defaults and rejects bad values", () => {
  const config = loadConfig({ ...env, ADMIN_LOG_CHANNEL_ID: "" });
  assert.equal(config.adminLogChannelId, undefined);
  assert.equal(config.alertHttp, undefined);
  assert.equal(config.playerLogChannelName, "player-log");
  assert.equal(config.serverName, "Minecraft");
  assert.equal(config.dataDir, "data");
  assert.equal(
    loadConfig({ ...env, PLAYER_LOG_CHANNEL_NAME: " #Player-Log " }).playerLogChannelName,
    "player-log",
  );
  assert.deepEqual(loadConfig({ ...env, ALERT_TOKEN: "a".repeat(16) }).alertHttp, {
    host: "0.0.0.0",
    port: 1790,
    token: "a".repeat(16),
  });
  assert.throws(() => loadConfig({ ...env, PLAYER_LOG_CHANNEL_NAME: "###" }), ConfigError);
  assert.throws(() => loadConfig({ ...env, DISCORD_TOKEN: undefined }), ConfigError);
  assert.throws(() => loadConfig({ ...env, STATUS_CHANNEL_ID: "#status" }), /Discord ID/);
  assert.throws(() => loadConfig({ ...env, MC_MANAGEMENT_SECRET: "short" }), /40 letters/);
  assert.throws(() => loadConfig({ ...env, MC_MANAGEMENT_URL: "http://x" }), /ws:\/\//);
  assert.throws(() => loadConfig({ ...env, ALERT_TOKEN: "short" }), /ALERT_TOKEN/);
});
