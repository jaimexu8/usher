import assert from "node:assert/strict";
import { test } from "node:test";
import { ChannelType, RESTJSONErrorCodes } from "discord.js";
import {
  findTextChannelByName,
  normalizeChannelName,
  type ChannelCandidate,
  type ChannelResolver,
  type SendableChannel,
} from "../src/discord/channels.ts";
import {
  formatPlayerLog,
  gateAnnouncement,
  PlayerLog,
  type Announcements,
  type PlayerLogEvent,
} from "../src/discord/player-log.ts";
import { silentLogger } from "../src/log.ts";
import type { Player } from "../src/mc/server.ts";
import { Store } from "../src/store.ts";

const alex: Player = { id: "a", name: "Alex" };
const bedrock: Player = { id: "b", name: ".Bedrock_Guy" };
const JOINED = { type: "joined" } as const;
const LEFT = { type: "left" } as const;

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
    formatPlayerLog(alex, JOINED, "<:s_abc:123>"),
    "<:s_abc:123> **Alex** joined the game",
  );
  assert.equal(
    formatPlayerLog(bedrock, LEFT, "<:s_def:456>"),
    "<:s_def:456> **.Bedrock\\_Guy** left the game",
  );
  assert.equal(
    formatPlayerLog(alex, JOINED, ":bust_in_silhouette:"),
    ":bust_in_silhouette: **Alex** joined the game",
  );
  assert.equal(formatPlayerLog(alex, LEFT, ""), "**Alex** left the game");
  assert.equal(
    formatPlayerLog(alex, { type: "died", cause: "was slain by XsisT_" }, "<:s_abc:123>"),
    "<:s_abc:123> **Alex** was slain by XsisT\\_",
  );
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
  const sent: Parameters<SendableChannel["send"]>[0][] = [];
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
      prepareCalls.push(`${player.name}:${event.type}`);
      if (event.type === "joined") {
        await joinFaceReady.promise;
        faces.set(player.id, "<:s_alex:999>");
      }
    },
    ledger: new Store(":memory:"),
    log: silentLogger,
  });

  log.record(alex, JOINED, 0);
  log.record(alex, LEFT, 1);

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
    ledger: new Store(":memory:"),
    log: silentLogger,
  });

  log.record(alex, JOINED, 0);
  log.record(alex, LEFT, 1);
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
    ledger: new Store(":memory:"),
    log: silentLogger,
  });

  log.record(alex, JOINED, 0);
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
    ledger: new Store(":memory:"),
    log: silentLogger,
  });

  await log.verify();
  log.record(alex, JOINED, 0);
  await log.idle();
  assert.deepEqual(sent, []);

  available = true;
  log.record(alex, LEFT, 1);
  await log.idle();
  assert.deepEqual(sent, ["<:s_alex:1> **Alex** left the game"]);
});

const HOUR = 60 * 60 * 1_000;
const MINUTE = 60 * 1_000;

function runGate(events: [PlayerLogEvent, number][]): boolean[] {
  let state: Announcements = { joinedAt: undefined, diedAt: undefined, leavePending: false };
  return events.map(([event, at]) => {
    const { post, next } = gateAnnouncement(state, event, at);
    state = next;
    return post;
  });
}

test("announces a join at most once per 6 hours and only leaves of announced joins", () => {
  assert.deepEqual(
    runGate([
      [JOINED, 0],
      [LEFT, 1 * HOUR],
      [JOINED, 3 * HOUR],
      [LEFT, 10 * HOUR],
      [JOINED, 10 * HOUR + MINUTE],
      [LEFT, 11 * HOUR],
    ]),
    [true, true, false, false, true, true],
  );
  assert.deepEqual(
    runGate([
      [JOINED, 0],
      [JOINED, 6 * HOUR - 1],
      [JOINED, 6 * HOUR],
    ]),
    [true, false, true],
  );
});

test("announces deaths at most once per 10 minutes, independent of joins", () => {
  const died = (cause: string): PlayerLogEvent => ({ type: "died", cause });
  assert.deepEqual(
    runGate([
      [JOINED, 0],
      [died("drowned"), MINUTE],
      [died("was shot by Skeleton"), 5 * MINUTE],
      [died("fell from a high place"), 11 * MINUTE - 1],
      [died("fell from a high place"), 11 * MINUTE],
      [LEFT, 12 * MINUTE],
    ]),
    [true, true, false, false, true, true],
  );
});

test("throttle state persists in the store and is tracked per player", async () => {
  const store = new Store(":memory:");
  const sent: string[] = [];
  const make = () =>
    new PlayerLog({
      channel: {
        invalidate: () => undefined,
        resolve: () =>
          Promise.resolve({
            id: "1",
            send: (options) => {
              sent.push(options.content);
              return Promise.resolve();
            },
          }),
      },
      channelLabel: "#player-log",
      face: () => "",
      ledger: store,
      log: silentLogger,
    });

  const first = make();
  first.record(alex, JOINED, 0);
  first.record(bedrock, JOINED, HOUR);
  await first.idle();

  const restarted = make();
  restarted.record(alex, JOINED, 2 * HOUR);
  restarted.record(alex, LEFT, 3 * HOUR);
  restarted.record(bedrock, LEFT, 3 * HOUR);
  await restarted.idle();

  assert.deepEqual(sent, [
    "**Alex** joined the game",
    "**.Bedrock\\_Guy** joined the game",
    "**.Bedrock\\_Guy** left the game",
  ]);
  assert.deepEqual(store.getAnnouncements("a"), {
    joinedAt: 0,
    diedAt: undefined,
    leavePending: false,
  });
});

test("skips a death when the last two posted deaths were the same player", async () => {
  const store = new Store(":memory:");
  const sent: string[] = [];
  const make = () =>
    new PlayerLog({
      channel: {
        invalidate: () => undefined,
        resolve: () =>
          Promise.resolve({
            id: "1",
            send: (options) => {
              sent.push(options.content);
              return Promise.resolve();
            },
          }),
      },
      channelLabel: "#player-log",
      face: () => "",
      ledger: store,
      log: silentLogger,
    });
  const died = { type: "died", cause: "drowned" } as const;

  const first = make();
  first.record(alex, died, 0);
  first.record(alex, died, 20 * MINUTE);
  first.record(alex, died, 40 * MINUTE);
  await first.idle();

  const restarted = make();
  restarted.record(alex, died, 60 * MINUTE);
  restarted.record(bedrock, died, 61 * MINUTE);
  restarted.record(alex, died, 62 * MINUTE);
  restarted.record(bedrock, died, 80 * MINUTE);
  restarted.record(bedrock, died, 100 * MINUTE);
  await restarted.idle();

  assert.deepEqual(sent, [
    "**Alex** drowned",
    "**Alex** drowned",
    "**.Bedrock\\_Guy** drowned",
    "**Alex** drowned",
    "**.Bedrock\\_Guy** drowned",
    "**.Bedrock\\_Guy** drowned",
  ]);
});
