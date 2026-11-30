import assert from "node:assert/strict";
import { test } from "node:test";
import { ChannelType, RESTJSONErrorCodes } from "discord.js";
import {
  findTextChannelByName,
  formatPlayerLog,
  normalizeChannelName,
  PlayerLog,
  type ChannelCandidate,
  type ChannelResolver,
  type SendableChannel,
} from "../src/discord/player-log.ts";
import { silentLogger } from "../src/log.ts";
import type { Player } from "../src/mc/server.ts";

const alex: Player = { id: "a", name: "Alex" };
const bedrock: Player = { id: "b", name: ".Bedrock_Guy" };

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("formats join and leave messages with skin face and escaped username", () => {
  assert.equal(
    formatPlayerLog(alex, "joined", "<:s_abc:123>"),
    "<:s_abc:123> **Alex** joined the game",
  );
  assert.equal(
    formatPlayerLog(bedrock, "left", "<:s_def:456>"),
    "<:s_def:456> **.Bedrock\\_Guy** left the game",
  );
  assert.equal(
    formatPlayerLog(alex, "joined", ":bust_in_silhouette:"),
    ":bust_in_silhouette: **Alex** joined the game",
  );
  assert.equal(formatPlayerLog(alex, "left", ""), "**Alex** left the game");
});

test("normalizes channel names", () => {
  assert.equal(normalizeChannelName("#player-log"), "player-log");
  assert.equal(normalizeChannelName("  ##Player-Log "), "player-log");
  assert.equal(normalizeChannelName("player-log"), "player-log");
});

test("finds the sendable text channel matching a name", () => {
  const candidate = (
    id: string,
    name: string,
    type: ChannelType,
    sendable = true,
  ): ChannelCandidate => ({
    id,
    name,
    type,
    isSendable: () => sendable,
  });

  const voice = candidate("1", "player-log", ChannelType.GuildVoice);
  const category = candidate("2", "player-log", ChannelType.GuildCategory, false);
  const announcement = candidate("3", "Player-Log", ChannelType.GuildAnnouncement);
  const text = candidate("4", "player-log", ChannelType.GuildText);
  const unsendableText = candidate("5", "player-log", ChannelType.GuildText, false);

  assert.equal(
    findTextChannelByName([null, voice, category, announcement, text], "#player-log"),
    text,
  );
  assert.equal(findTextChannelByName([voice, announcement], "player-log"), announcement);
  assert.equal(findTextChannelByName([voice, category, unsendableText], "player-log"), undefined);
});

test("waits for skin face preparation and keeps join/leave order", async () => {
  const faces = new Map<string, string>();
  const sent: { content: string; allowedMentions: { parse: [] } }[] = [];
  const joinFaceReady = deferred();
  const prepareCalls: string[] = [];

  const channel: SendableChannel = {
    id: "100",
    name: "player-log",
    send: (options) => {
      sent.push(options);
      return Promise.resolve();
    },
  };

  const log = new PlayerLog({
    channel: { resolve: () => Promise.resolve(channel), invalidate: () => undefined },
    channelLabel: "#player-log",
    face: (player) => faces.get(player.id) ?? ":bust_in_silhouette:",
    prepareFace: async (player, event) => {
      prepareCalls.push(`${player.name}:${event}`);
      if (event === "joined") {
        await joinFaceReady.promise;
        faces.set(player.id, "<:s_alex:999>");
      }
    },
    log: silentLogger,
  });

  log.record(alex, "joined");
  log.record(alex, "left");

  // Both preparations start immediately, while neither message is sent until join's face is ready.
  assert.deepEqual(prepareCalls, ["Alex:joined", "Alex:left"]);
  assert.equal(sent.length, 0);

  joinFaceReady.resolve();
  await log.idle();

  assert.deepEqual(sent, [
    { content: "<:s_alex:999> **Alex** joined the game", allowedMentions: { parse: [] } },
    { content: "<:s_alex:999> **Alex** left the game", allowedMentions: { parse: [] } },
  ]);
});

test("still logs if face preparation fails and recovers from send errors", async () => {
  const sent: string[] = [];
  let failNextSend = true;

  const channel: SendableChannel = {
    id: "100",
    send: (options) => {
      if (failNextSend) {
        failNextSend = false;
        return Promise.reject(new Error("temporary discord error"));
      }
      sent.push(options.content);
      return Promise.resolve();
    },
  };

  const log = new PlayerLog({
    channel: { resolve: () => Promise.resolve(channel), invalidate: () => undefined },
    channelLabel: "#player-log",
    face: () => ":bust_in_silhouette:",
    prepareFace: () => Promise.reject(new Error("mojang down")),
    log: silentLogger,
  });

  log.record(alex, "joined");
  log.record(alex, "left");
  await log.idle();

  assert.deepEqual(sent, [":bust_in_silhouette: **Alex** left the game"]);
});

test("invalidates cached channel and retries once on UnknownChannel", async () => {
  const sent: string[] = [];
  let invalidated = 0;
  let currentId = "old";

  const resolver: ChannelResolver = {
    invalidate: () => {
      invalidated++;
      currentId = "new";
    },
    resolve: () =>
      Promise.resolve({
        id: currentId,
        send: (options) => {
          if (currentId === "old") {
            return Promise.reject(
              Object.assign(new Error("Unknown Channel"), {
                code: RESTJSONErrorCodes.UnknownChannel,
              }),
            );
          }
          sent.push(options.content);
          return Promise.resolve();
        },
      }),
  };

  const log = new PlayerLog({
    channel: resolver,
    channelLabel: "#player-log",
    face: () => "<:s_alex:1>",
    log: silentLogger,
  });

  log.record(alex, "joined");
  await log.idle();

  assert.equal(invalidated, 1);
  assert.deepEqual(sent, ["<:s_alex:1> **Alex** joined the game"]);
});

test("skips gracefully when channel is missing and logs once it exists", async () => {
  const sent: string[] = [];
  let available = false;

  const log = new PlayerLog({
    channel: {
      invalidate: () => undefined,
      resolve: () =>
        Promise.resolve(
          available
            ? {
                id: "200",
                name: "player-log",
                send: (options) => {
                  sent.push(options.content);
                  return Promise.resolve();
                },
              }
            : undefined,
        ),
    },
    channelLabel: "#player-log",
    face: () => "<:s_alex:1>",
    log: silentLogger,
  });

  await log.verify();
  log.record(alex, "joined");
  await log.idle();
  assert.deepEqual(sent, []);

  available = true;
  log.record(alex, "left");
  await log.idle();
  assert.deepEqual(sent, ["<:s_alex:1> **Alex** left the game"]);
});
