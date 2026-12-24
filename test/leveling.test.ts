import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { VoiceConnectionStatus, type VoiceConnection } from "@discordjs/voice";
import { ChannelType, Collection, Events, type Client, type Guild } from "discord.js";
import { replayBackfillMessages } from "../src/leveling/backfill.ts";
import { formatAllTimeLeaderboard } from "../src/leveling/commands.ts";
import {
  LEVELING_CONFIG,
  dayKeyForTimestamp,
  formatDayLabel,
  formatMonthLabel,
  formatWeekRange,
  hasLinkOrMedia,
  levelProgress,
  monthKeyForTimestamp,
  previousDayKey,
  previousWeekKey,
  totalXpForLevel,
  voiceXpPerMinute,
  weekKeyForTimestamp,
  xpForNextLevel,
} from "../src/leveling/config.ts";
import {
  LevelingEngine,
  type LevelUpAnnouncement,
  type MilestoneAnnouncement,
} from "../src/leveling/engine.ts";
import { renderRankCard, renderWeeklyGraphic } from "../src/leveling/render.ts";
import { LevelingService, eligibleVoiceUserIds } from "../src/leveling/service.ts";
import { LevelingStore } from "../src/leveling/store.ts";
import {
  VoiceAnchor,
  pickVoiceChannel,
  type ServerVoiceReset,
} from "../src/leveling/voice-anchor.ts";
import type { Logger } from "../src/log.ts";

const silentLog: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLog,
};

function makeStore(): LevelingStore {
  const db = new DatabaseSync(":memory:");
  return new LevelingStore(db);
}

describe("leveling math & schedule", () => {
  it("computes increasing XP per level and consistent progress", () => {
    assert.equal(xpForNextLevel(0), 100);
    assert.equal(xpForNextLevel(1), 121);
    assert.equal(xpForNextLevel(2), 142);
    assert.equal(totalXpForLevel(0), 0);
    assert.equal(totalXpForLevel(1), 100);
    assert.equal(totalXpForLevel(2), 221);

    const p0 = levelProgress(0);
    assert.equal(p0.level, 0);
    assert.equal(p0.currentLevelXp, 0);
    assert.equal(p0.nextLevelXp, 100);

    const p1 = levelProgress(100);
    assert.equal(p1.level, 1);
    assert.equal(p1.currentLevelXp, 0);
    assert.equal(p1.nextLevelXp, 121);

    const pMid = levelProgress(175);
    assert.equal(pMid.level, 1);
    assert.equal(pMid.currentLevelXp, 75);
    assert.equal(pMid.remainingXp, 46);
  });

  it("detects links and media attachments", () => {
    assert.equal(hasLinkOrMedia("hello world", 0), false);
    assert.equal(hasLinkOrMedia("hello world", 1), true);
    assert.equal(hasLinkOrMedia("check https://example.com/pic.png", 0), true);
    assert.equal(hasLinkOrMedia("http://foo.bar", 0), true);
  });

  it("scales voice XP by eligible headcount without cap", () => {
    assert.equal(voiceXpPerMinute(0), 0);
    assert.equal(voiceXpPerMinute(1), 0);
    assert.equal(voiceXpPerMinute(2), 1);
    assert.equal(voiceXpPerMinute(3), 2);
    assert.equal(voiceXpPerMinute(10), 9);
  });

  it("splits weeks on Sunday 12:00 PM America/New_York", () => {
    // 2026-12-13 is a Sunday in EST (UTC-5): 11:59 AM EST = 16:59 UTC, 12:00 PM EST = 17:00 UTC
    const beforeNoon = Date.parse("2026-12-13T16:59:00Z");
    const atNoon = Date.parse("2026-12-13T17:00:00Z");
    const wednesday = Date.parse("2026-12-16T20:00:00Z");

    assert.equal(weekKeyForTimestamp(beforeNoon), "2026-12-06");
    assert.equal(weekKeyForTimestamp(atNoon), "2026-12-13");
    assert.equal(weekKeyForTimestamp(wednesday), "2026-12-13");
    assert.equal(previousWeekKey("2026-12-13"), "2026-12-06");
    assert.equal(formatWeekRange("2026-12-06"), "Dec 6 - Dec 13");
    assert.equal(dayKeyForTimestamp(atNoon), "2026-12-13");
    assert.equal(previousDayKey("2026-12-13"), "2026-12-12");
    assert.equal(monthKeyForTimestamp(atNoon), "2026-12");
    assert.equal(formatDayLabel("2026-12-13"), "Dec 13, 2026");
    assert.equal(formatMonthLabel("2026-12"), "December 2026");

    // 12:15 AM EST on Dec 15 belongs to 2026-12-15, not 2026-12-14
    const afterMidnightEst = Date.parse("2026-12-15T05:15:00Z");
    assert.equal(dayKeyForTimestamp(afterMidnightEst), "2026-12-15");
    assert.equal(previousDayKey(dayKeyForTimestamp(afterMidnightEst)), "2026-12-14");
  });

  it("tracks daily and monthly XP buckets in SQLite", () => {
    const store = makeStore();
    const d1 = Date.parse("2026-12-14T18:00:00Z");
    const d2 = Date.parse("2026-12-15T18:00:00Z");
    store.awardXp({
      guildId: LEVELING_CONFIG.guildId,
      userId: "u1",
      source: "text",
      amount: 15,
      weekKey: weekKeyForTimestamp(d1),
      dayKey: dayKeyForTimestamp(d1),
      timestampMs: d1,
    });
    store.awardXp({
      guildId: LEVELING_CONFIG.guildId,
      userId: "u1",
      source: "media",
      amount: 30,
      weekKey: weekKeyForTimestamp(d2),
      dayKey: dayKeyForTimestamp(d2),
      timestampMs: d2,
    });
    store.awardXp({
      guildId: LEVELING_CONFIG.guildId,
      userId: "u2",
      source: "text",
      amount: 15,
      weekKey: weekKeyForTimestamp(d2),
      dayKey: dayKeyForTimestamp(d2),
      timestampMs: d2,
    });

    const daily = store.getTopDaily(LEVELING_CONFIG.guildId, "2026-12-15", 5);
    assert.equal(daily.length, 2);
    const firstDaily = daily[0];
    assert.ok(firstDaily !== undefined);
    assert.equal(firstDaily.userId, "u1");
    assert.equal(firstDaily.xp, 30);

    const monthly = store.getTopMonthly(LEVELING_CONFIG.guildId, "2026-12", 5);
    assert.equal(monthly.length, 2);
    const [m1, m2] = monthly;
    assert.ok(m1 !== undefined && m2 !== undefined);
    assert.equal(m1.userId, "u1");
    assert.equal(m1.xp, 45);
    assert.equal(m2.userId, "u2");
    assert.equal(m2.xp, 15);
  });
});

describe("LevelingEngine", () => {
  it("enforces separate 30s text and 60s media cooldowns with fallback", () => {
    const store = makeStore();
    const levelUps: LevelUpAnnouncement[] = [];
    const milestones: MilestoneAnnouncement[] = [];
    const engine = new LevelingEngine({
      store,
      announceLevelUp: (a) => {
        levelUps.push(a);
        return Promise.resolve();
      },
      announceMilestone: (a) => {
        milestones.push(a);
        return Promise.resolve();
      },
      log: silentLog,
    });

    const t0 = Date.parse("2026-12-14T18:00:00Z");
    // Text message -> +15 XP
    assert.equal(
      engine.handleMessage({
        userId: "u1",
        isBot: false,
        channelId: "c1",
        content: "hi",
        attachmentCount: 0,
        timestampMs: t0,
      })?.totalXp,
      15,
    );
    // Text 10s later -> blocked by 30s cooldown
    assert.equal(
      engine.handleMessage({
        userId: "u1",
        isBot: false,
        channelId: "c1",
        content: "again",
        attachmentCount: 0,
        timestampMs: t0 + 10_000,
      }),
      undefined,
    );
    // Media 15s later -> media cooldown is independent, awards +30 XP (total 45)
    assert.equal(
      engine.handleMessage({
        userId: "u1",
        isBot: false,
        channelId: "c1",
        content: "https://example.com",
        attachmentCount: 0,
        timestampMs: t0 + 15_000,
      })?.totalXp,
      45,
    );
    // Another media 20s after first media (35s after text) -> media on 60s cooldown, falls back to text +15 XP (total 60)
    assert.equal(
      engine.handleMessage({
        userId: "u1",
        isBot: false,
        channelId: "c1",
        content: "",
        attachmentCount: 1,
        timestampMs: t0 + 35_000,
      })?.totalXp,
      60,
    );
    // Media at t0 + 75s (60s after first media) -> awards +30 XP (total 90)
    assert.equal(
      engine.handleMessage({
        userId: "u1",
        isBot: false,
        channelId: "c1",
        content: "",
        attachmentCount: 1,
        timestampMs: t0 + 75_000,
      })?.totalXp,
      90,
    );
    assert.equal(levelUps.length, 0);
    assert.equal(milestones.length, 0);
  });

  it("posts only milestone announcement when crossing a milestone, and level-up otherwise", () => {
    const store = makeStore();
    store.setTitle(LEVELING_CONFIG.guildId, 2, "Regular");

    const levelUps: LevelUpAnnouncement[] = [];
    const milestones: MilestoneAnnouncement[] = [];
    const engine = new LevelingEngine({
      store,
      announceLevelUp: (a) => {
        levelUps.push(a);
        return Promise.resolve();
      },
      announceMilestone: (a) => {
        milestones.push(a);
        return Promise.resolve();
      },
      log: silentLog,
    });

    const t0 = Date.parse("2026-12-14T18:00:00Z");
    // Level 1 at 100 XP (no milestone at 1)
    for (let i = 0; i < 4; i++) {
      engine.handleMessage({
        userId: "u1",
        isBot: false,
        channelId: "text-ch",
        content: "https://example.com",
        attachmentCount: 0,
        timestampMs: t0 + i * 65_000,
      });
    }
    assert.equal(levelUps.length, 1);
    assert.equal(levelUps[0]?.level, 1);
    assert.equal(levelUps[0].totalXp, 120);
    assert.equal(levelUps[0].title, undefined);
    assert.equal(milestones.length, 0);

    // Push past level 2 (255 XP total) via voice -> milestone announcement
    for (let i = 0; i < 14; i++) {
      engine.tickVoice(
        [
          {
            channelId: "vc-1",
            eligibleUserIds: ["u1", "u2", "u3", "u4", "u5", "u6", "u7", "u8", "u9", "u10", "u11"],
          },
        ],
        t0 + 500_000 + i * 60_000,
      );
    }
    assert.equal(levelUps.filter((a) => a.userId === "u1").length, 1);
    assert.equal(milestones.length, 1);
    const firstMilestone = milestones[0];
    assert.ok(firstMilestone !== undefined);
    assert.equal(firstMilestone.milestone.title, "Regular");

    for (let i = 0; i < 30; i++) {
      engine.tickVoice(
        [
          {
            channelId: "vc-1",
            eligibleUserIds: ["u1", "u2", "u3", "u4", "u5", "u6", "u7", "u8", "u9", "u10", "u11"],
          },
        ],
        t0 + 2_000_000 + i * 60_000,
      );
    }
    const laterLevelUp = levelUps.filter((a) => a.userId === "u1")[1];
    assert.equal(laterLevelUp?.level, 3);
    assert.equal(laterLevelUp.title, "Regular");
  });

  it("credits message author once per (message, reactor, emoji) and ignores self-reactions", () => {
    const store = makeStore();
    const engine = new LevelingEngine({
      store,
      announceLevelUp: () => Promise.resolve(),
      announceMilestone: () => Promise.resolve(),
      log: silentLog,
    });
    const now = Date.parse("2026-12-14T18:00:00Z");

    // Self reaction ignored
    assert.equal(
      engine.handleReactionAdd({
        messageId: "m1",
        authorId: "u1",
        authorIsBot: false,
        reactorId: "u1",
        reactorIsBot: false,
        emojiKey: "🔥",
        channelId: "c1",
        timestampMs: now,
      }),
      undefined,
    );

    // Valid reaction credits author +5
    assert.equal(
      engine.handleReactionAdd({
        messageId: "m1",
        authorId: "u1",
        authorIsBot: false,
        reactorId: "u2",
        reactorIsBot: false,
        emojiKey: "🔥",
        channelId: "c1",
        timestampMs: now,
      })?.totalXp,
      5,
    );

    // Duplicate toggle ignored
    assert.equal(
      engine.handleReactionAdd({
        messageId: "m1",
        authorId: "u1",
        authorIsBot: false,
        reactorId: "u2",
        reactorIsBot: false,
        emojiKey: "🔥",
        channelId: "c1",
        timestampMs: now + 1000,
      }),
      undefined,
    );
  });

  it("awards voice XP only to eligible users based on eligible headcount", () => {
    const store = makeStore();
    const engine = new LevelingEngine({
      store,
      announceLevelUp: () => Promise.resolve(),
      announceMilestone: () => Promise.resolve(),
      log: silentLog,
    });
    const now = Date.parse("2026-12-14T18:00:00Z");

    const oneEligible = eligibleVoiceUserIds([
      { id: "u1", isBot: false, selfMute: false, selfDeaf: false },
      { id: "u2", isBot: false, selfMute: true, selfDeaf: false },
      { id: "u3", isBot: false, selfMute: false, selfDeaf: true },
      { id: "bot", isBot: true, selfMute: false, selfDeaf: false },
    ]);
    assert.deepEqual(oneEligible, ["u1"]);
    engine.tickVoice([{ channelId: "vc1", eligibleUserIds: oneEligible }], now);
    assert.equal(store.getUser(LEVELING_CONFIG.guildId, "u1"), undefined);

    const threeEligible = eligibleVoiceUserIds([
      { id: "u1", isBot: false, selfMute: false, selfDeaf: false },
      { id: "u2", isBot: false, selfMute: false, selfDeaf: false },
      { id: "u3", isBot: false, selfMute: false, selfDeaf: false },
      { id: "u4", isBot: false, selfMute: true, selfDeaf: false },
      { id: "u5", isBot: false, selfMute: false, selfDeaf: true },
    ]);
    assert.deepEqual(threeEligible, ["u1", "u2", "u3"]);
    engine.tickVoice([{ channelId: "vc1", eligibleUserIds: threeEligible }], now + 60_000);

    assert.equal(store.getUser(LEVELING_CONFIG.guildId, "u1")?.voiceXp, 2);
    assert.equal(store.getUser(LEVELING_CONFIG.guildId, "u2")?.voiceXp, 2);
    assert.equal(store.getUser(LEVELING_CONFIG.guildId, "u3")?.voiceXp, 2);
    assert.equal(store.getUser(LEVELING_CONFIG.guildId, "u4"), undefined);
    assert.equal(store.getUser(LEVELING_CONFIG.guildId, "u5"), undefined);
  });

  it("caps duo voice XP at 180 minutes per day while leaving 3+ calls uncapped", () => {
    const store = makeStore();
    const engine = new LevelingEngine({
      store,
      announceLevelUp: () => Promise.resolve(),
      announceMilestone: () => Promise.resolve(),
      log: silentLog,
    });

    const day1Start = Date.parse("2026-12-15T15:00:00Z");
    for (let i = 0; i < 185; i++) {
      engine.tickVoice(
        [{ channelId: "vc1", eligibleUserIds: ["u1", "u2"] }],
        day1Start + i * 60_000,
      );
    }
    assert.equal(store.getUser(LEVELING_CONFIG.guildId, "u1")?.voiceXp, 180);
    assert.equal(store.getUser(LEVELING_CONFIG.guildId, "u2")?.voiceXp, 180);

    // 3+ eligible users is uncapped even after hitting the daily duo cap
    engine.tickVoice(
      [{ channelId: "vc1", eligibleUserIds: ["u1", "u2", "u3"] }],
      day1Start + 200 * 60_000,
    );
    assert.equal(store.getUser(LEVELING_CONFIG.guildId, "u1")?.voiceXp, 182);

    // Next day resets the duo cap
    const day2Start = Date.parse("2026-12-16T15:00:00Z");
    engine.tickVoice([{ channelId: "vc1", eligibleUserIds: ["u1", "u2"] }], day2Start);
    assert.equal(store.getUser(LEVELING_CONFIG.guildId, "u1")?.voiceXp, 183);
  });
});

describe("backfill replay", () => {
  it("replays messages chronologically with cooldowns and reactions", () => {
    const t0 = Date.parse("2024-01-01T00:00:00Z");
    const totals = replayBackfillMessages([
      {
        messageId: "2",
        channelId: "c1",
        userId: "u1",
        createdAt: t0 + 10_000,
        isMedia: false,
        reactionCount: 2,
      },
      {
        messageId: "1",
        channelId: "c1",
        userId: "u1",
        createdAt: t0,
        isMedia: true,
        reactionCount: 1,
      },
    ]);

    assert.equal(totals.length, 1);
    const first = totals[0];
    assert.ok(first !== undefined);
    assert.equal(first.xp, 60);
    assert.equal(first.mediaXp, 30);
    assert.equal(first.textXp, 15);
    assert.equal(first.reactionXp, 15);
  });
});

describe("PNG renderers", () => {
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  it("renders a valid PNG rank card", async () => {
    const png = await renderRankCard({
      displayName: "Jaime",
      username: "jaime",
      avatarDataUri: undefined,
      rank: 2,
      totalUsers: 24,
      level: 14,
      title: "Veteran",
      totalXp: 12450,
      currentLevelXp: 450,
      nextLevelXp: 1780,
      progress: 450 / 1780,
      weeklyXp: 620,
      textXp: 6000,
      mediaXp: 4000,
      voiceXp: 1450,
      reactionXp: 1000,
      messageCount: 380,
      voiceMinutes: 195,
    });
    assert.ok(png.length > 1000);
    assert.deepEqual(png.subarray(0, 8), PNG_SIG);
  });

  it("renders a valid PNG weekly top 5 graphic", async () => {
    const png = await renderWeeklyGraphic({
      guildName: "Test Server",
      weekRange: "Dec 6 - Dec 13",
      entries: [
        {
          rank: 1,
          displayName: "Alice",
          avatarDataUri: undefined,
          level: 22,
          title: "Legend",
          weeklyXp: 1520,
          textXp: 800,
          mediaXp: 420,
          voiceXp: 200,
          reactionXp: 100,
        },
        {
          rank: 2,
          displayName: "Bob",
          avatarDataUri: undefined,
          level: 15,
          title: undefined,
          weeklyXp: 980,
          textXp: 500,
          mediaXp: 300,
          voiceXp: 100,
          reactionXp: 80,
        },
      ],
    });
    assert.ok(png.length > 1000);
    assert.deepEqual(png.subarray(0, 8), PNG_SIG);
  });
});

describe("all-time leaderboard formatting", () => {
  it("uses bold titles, single newlines, skips None on empty tiers, tags users, and uses backtick ranks", () => {
    const pages = formatAllTimeLeaderboard(
      [
        { rank: 1, userId: "111", level: 25, xp: 10_000 },
        { rank: 2, userId: "222", level: 12, xp: 2_500 },
        { rank: 3, userId: "333", level: 4, xp: 500 },
        { rank: 4, userId: "444", level: 0, xp: 0 },
      ],
      [
        { level: 10, title: "Tier 10" },
        { level: 20, title: "Tier 20" },
        { level: 30, title: "Tier 30" },
      ],
    );

    assert.equal(pages.length, 1);
    const body = pages[0];
    assert.ok(body !== undefined);
    assert.equal(body.includes("\n\n"), false);
    assert.equal(body.includes("###"), false);
    assert.equal(body.includes("None"), false);
    assert.equal(body.includes("<@444>"), false);
    assert.equal(
      body,
      [
        "**Tier 30 (Level 30+)**",
        "**Tier 20 (Level 20-29)**",
        "`1` <@111> · `Level 25` · `10,000 XP`",
        "**Tier 10 (Level 10-19)**",
        "`2` <@222> · `Level 12` · `2,500 XP`",
        "**Level 0-9**",
        "`3` <@333> · `Level 4` · `500 XP`",
      ].join("\n"),
    );
  });

  it("supports a level 0 title covering levels 0-9 without an extra below-threshold section", () => {
    const store = makeStore();
    store.setTitle(LEVELING_CONFIG.guildId, 0, "Newcomer");
    store.setTitle(LEVELING_CONFIG.guildId, 10, "Regular");
    assert.equal(store.getTitleForLevel(LEVELING_CONFIG.guildId, 0)?.title, "Newcomer");
    assert.equal(store.getTitleForLevel(LEVELING_CONFIG.guildId, 9)?.title, "Newcomer");
    assert.equal(store.getTitleForLevel(LEVELING_CONFIG.guildId, 10)?.title, "Regular");

    const pages = formatAllTimeLeaderboard(
      [
        { rank: 1, userId: "111", level: 12, xp: 2_500 },
        { rank: 2, userId: "222", level: 3, xp: 300 },
      ],
      store.listTitles(LEVELING_CONFIG.guildId),
    );
    assert.equal(pages.length, 1);
    assert.equal(
      pages[0],
      [
        "**Regular (Level 10+)**",
        "`1` <@111> · `Level 12` · `2,500 XP`",
        "**Newcomer (Level 0-9)**",
        "`2` <@222> · `Level 3` · `300 XP`",
      ].join("\n"),
    );
  });

  it("paginates cleanly without orphaned populated title lines", () => {
    const entries = Array.from({ length: 12 }, (_, i) => ({
      rank: i + 1,
      userId: String(1000 + i),
      level: i < 6 ? 20 : 10,
      xp: 2_000 - i,
    }));
    const pages = formatAllTimeLeaderboard(
      entries,
      [
        { level: 10, title: "Tier 10" },
        { level: 20, title: "Tier 20" },
      ],
      { maxLinesPerPage: 8, maxCharsPerPage: 1_500 },
    );
    assert.ok(pages.length > 1);
    for (const page of pages) {
      const lines = page.split("\n");
      assert.ok(lines.length <= 8);
      assert.equal(lines.at(-1)?.startsWith("**Tier"), false);
    }
  });
});

describe("VoiceAnchor", () => {
  const occupiedChannels = {
    cache: new Collection([
      [
        "vc-target",
        {
          id: "vc-target",
          type: ChannelType.GuildVoice,
          position: 0,
          joinable: true,
          members: new Collection([["user-9", { user: { bot: false } }]]),
        },
      ],
    ]),
  };

  it("picks the channel with the most people, keeping the current one on ties, and none when empty", () => {
    const options = [
      { id: "vc-a", humans: 2, position: 0 },
      { id: "vc-b", humans: 3, position: 1 },
      { id: "vc-c", humans: 3, position: 2 },
    ];
    assert.equal(pickVoiceChannel(options, "vc-a"), "vc-b");
    assert.equal(pickVoiceChannel(options, null), "vc-b");
    assert.equal(pickVoiceChannel(options, "vc-c"), "vc-c");
    const empty = options.map((option) => ({ ...option, humans: 0 }));
    assert.equal(pickVoiceChannel(empty, "vc-c"), null);
    assert.equal(pickVoiceChannel([], null), null);
  });

  it("follows the busiest voice channel, ignoring the AFK channel, bots, and channels it cannot join, and leaves when everyone is gone", () => {
    const client = Object.assign(new EventEmitter(), { user: { id: "bot-1" } });
    const occupants = new Map<string, Set<string>>();
    const bots = new Set(["bot-1", "other-bot-1", "other-bot-2"]);
    const channel = (
      id: string,
      position: number,
      joinable = true,
      type = ChannelType.GuildVoice,
    ) => {
      occupants.set(id, new Set());
      return {
        id,
        type,
        position,
        joinable,
        get members() {
          return new Collection(
            [...(occupants.get(id) ?? [])].map((userId) => [
              userId,
              { user: { bot: bots.has(userId) } },
            ]),
          );
        },
      };
    };
    const channels = new Collection(
      [
        channel("vc-home", 0),
        channel("vc-a", 1),
        channel("vc-afk", 2),
        channel("vc-locked", 3, false),
        channel("stage", 4, true, ChannelType.GuildStageVoice),
      ].map((c) => [c.id, c]),
    );
    occupants.get("vc-home")?.add("bot-1");
    const me = { voice: { channelId: "vc-home" as string | null } };
    const guild = {
      id: "guild-1",
      afkChannelId: "vc-afk",
      channels: { cache: channels },
      members: { me },
    };
    const makeConn = () => {
      const state: { status: VoiceConnectionStatus } = { status: VoiceConnectionStatus.Ready };
      const conn = Object.assign(new EventEmitter(), {
        state,
        destroy: () => {
          destroys += 1;
          conn.state.status = VoiceConnectionStatus.Destroyed;
        },
      });
      return conn;
    };
    let destroys = 0;
    let leaves = 0;
    let conn = makeConn();
    const joins: string[] = [];
    const anchor = new VoiceAnchor({
      client: client as unknown as Client<true>,
      guild: guild as unknown as Guild,
      log: silentLog,
      join: (channelId) => {
        joins.push(channelId);
        if (conn.state.status === VoiceConnectionStatus.Destroyed) conn = makeConn();
        return conn as unknown as VoiceConnection;
      },
      leave: () => {
        leaves += 1;
      },
    });
    const move = (userId: string, from: string | null, to: string | null) => {
      if (from !== null) occupants.get(from)?.delete(userId);
      if (to !== null) occupants.get(to)?.add(userId);
      if (userId === "bot-1") me.voice.channelId = to;
      client.emit(
        Events.VoiceStateUpdate,
        { guild: { id: "guild-1" }, id: userId, channelId: from },
        { guild: { id: "guild-1" }, id: userId, channelId: to },
      );
    };

    anchor.start();
    assert.deepEqual(joins, []);
    assert.equal(leaves, 1);
    move("bot-1", "vc-home", null);
    assert.deepEqual(joins, []);

    for (const userId of ["user-2", "user-3"]) move(userId, null, "vc-afk");
    for (const userId of ["user-4", "user-5"]) move(userId, null, "vc-locked");
    for (const userId of ["user-6", "user-7"]) move(userId, null, "stage");
    move("other-bot-1", null, "vc-home");
    assert.deepEqual(joins, []);

    move("user-1", null, "vc-a");
    assert.deepEqual(joins, ["vc-a"]);
    move("bot-1", null, "vc-a");

    move("user-8", null, "vc-home");
    move("other-bot-2", null, "vc-home");
    assert.deepEqual(joins, ["vc-a"]);

    move("bot-1", "vc-a", "vc-home");
    assert.deepEqual(joins, ["vc-a", "vc-a"]);
    move("bot-1", "vc-home", "vc-a");

    move("user-9", null, "vc-home");
    assert.deepEqual(joins, ["vc-a", "vc-a", "vc-home"]);
    move("bot-1", "vc-a", "vc-home");

    move("user-8", "vc-home", null);
    assert.deepEqual(joins, ["vc-a", "vc-a", "vc-home"]);
    move("user-9", "vc-home", null);
    assert.deepEqual(joins, ["vc-a", "vc-a", "vc-home", "vc-a"]);
    move("bot-1", "vc-home", "vc-a");

    assert.equal(destroys, 0);
    move("user-1", "vc-a", null);
    assert.equal(destroys, 1);
    move("bot-1", "vc-a", null);
    assert.deepEqual(joins, ["vc-a", "vc-a", "vc-home", "vc-a"]);
    assert.equal(leaves, 1);

    move("user-1", null, "vc-home");
    assert.deepEqual(joins, ["vc-a", "vc-a", "vc-home", "vc-a", "vc-home"]);

    anchor.stop();
  });

  it("rejoins without destroying the existing connection on move or disconnect, and destroys only on stop", () => {
    const client = Object.assign(new EventEmitter(), { user: { id: "bot-1" } });
    const guild = {
      id: "guild-1",
      channels: occupiedChannels,
      members: { me: { voice: { channelId: "vc-target" } } },
    };

    let joinCalls = 0;
    let destroyCalls = 0;
    const fakeConn = Object.assign(new EventEmitter(), {
      state: { status: "ready" },
      destroy: () => {
        destroyCalls += 1;
        fakeConn.state.status = "destroyed";
      },
    });

    const anchor = new VoiceAnchor({
      client: client as unknown as Client<true>,
      guild: guild as unknown as Guild,
      log: silentLog,
      join: () => {
        joinCalls += 1;
        return fakeConn as unknown as VoiceConnection;
      },
    });

    anchor.start();
    assert.equal(joinCalls, 1);
    assert.equal(destroyCalls, 0);

    // Dragged to another channel
    client.emit(
      Events.VoiceStateUpdate,
      { guild: { id: "guild-1" }, id: "bot-1", channelId: "vc-target" },
      { guild: { id: "guild-1" }, id: "bot-1", channelId: "vc-other" },
    );
    assert.equal(joinCalls, 2);
    assert.equal(destroyCalls, 0);

    // Disconnected
    client.emit(
      Events.VoiceStateUpdate,
      { guild: { id: "guild-1" }, id: "bot-1", channelId: "vc-target" },
      { guild: { id: "guild-1" }, id: "bot-1", channelId: null },
    );
    assert.equal(joinCalls, 3);
    assert.equal(destroyCalls, 0);

    // Returning to target channel does not trigger another join
    client.emit(
      Events.VoiceStateUpdate,
      { guild: { id: "guild-1" }, id: "bot-1", channelId: null },
      { guild: { id: "guild-1" }, id: "bot-1", channelId: "vc-target" },
    );
    assert.equal(joinCalls, 3);
    assert.equal(destroyCalls, 0);

    // Only one listener per event attached to the reused connection
    assert.equal(fakeConn.listenerCount("error"), 1);

    anchor.stop();
    assert.equal(destroyCalls, 1);
  });

  it("waits out a Discord timeout without spamming joins and rejoins immediately upon expiry", (t) => {
    const startMs = 1_700_000_000_000;
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: startMs });

    const client = Object.assign(new EventEmitter(), { user: { id: "bot-1" } });
    const me: {
      voice: { channelId: string | null };
      communicationDisabledUntilTimestamp: number | null;
    } = {
      voice: { channelId: "vc-target" },
      communicationDisabledUntilTimestamp: null,
    };
    const guild = { id: "guild-1", channels: occupiedChannels, shardId: 0, members: { me } };

    let joinCalls = 0;
    const connState: { status: VoiceConnectionStatus } = { status: VoiceConnectionStatus.Ready };
    const fakeConn = Object.assign(new EventEmitter(), {
      state: connState,
      destroy: () => {
        connState.status = VoiceConnectionStatus.Destroyed;
      },
    });

    const anchor = new VoiceAnchor({
      client: client as unknown as Client<true>,
      guild: guild as unknown as Guild,
      log: silentLog,
      timeoutGraceMs: 100,
      retryBaseMs: 1_000,
      join: () => {
        joinCalls += 1;
        if (
          me.communicationDisabledUntilTimestamp !== null &&
          Date.now() < me.communicationDisabledUntilTimestamp
        ) {
          connState.status = VoiceConnectionStatus.Signalling;
        } else {
          connState.status = VoiceConnectionStatus.Ready;
          me.voice.channelId = "vc-target";
        }
        return fakeConn as unknown as VoiceConnection;
      },
    });

    anchor.start();
    assert.equal(joinCalls, 1);

    const timeoutUntilMs = startMs + 60_000;
    me.voice.channelId = null;

    client.emit(
      Events.VoiceStateUpdate,
      { guild: { id: "guild-1" }, id: "bot-1", channelId: "vc-target" },
      { guild: { id: "guild-1" }, id: "bot-1", channelId: null },
    );
    assert.equal(joinCalls, 2);

    me.communicationDisabledUntilTimestamp = timeoutUntilMs;
    client.emit(
      Events.GuildMemberUpdate,
      { guild: { id: "guild-1" }, id: "bot-1" },
      {
        guild: { id: "guild-1" },
        id: "bot-1",
        communicationDisabledUntilTimestamp: timeoutUntilMs,
      },
    );

    connState.status = VoiceConnectionStatus.Disconnected;
    fakeConn.emit(VoiceConnectionStatus.Disconnected);

    t.mock.timers.tick(59_999);
    assert.equal(joinCalls, 2);

    t.mock.timers.tick(101);
    assert.equal(joinCalls, 3);
    assert.equal(me.voice.channelId, "vc-target");

    anchor.stop();
  });

  it("rejoins immediately when a moderator clears an active timeout early or updates timeout duration", (t) => {
    const startMs = 1_700_000_000_000;
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: startMs });

    const client = Object.assign(new EventEmitter(), { user: { id: "bot-1" } });
    const me: {
      voice: { channelId: string | null };
      communicationDisabledUntilTimestamp: number | null;
    } = {
      voice: { channelId: null },
      communicationDisabledUntilTimestamp: startMs + 600_000,
    };
    const guild = { id: "guild-1", channels: occupiedChannels, shardId: 0, members: { me } };

    let joinCalls = 0;
    const connState: { status: VoiceConnectionStatus } = { status: VoiceConnectionStatus.Ready };
    const fakeConn = Object.assign(new EventEmitter(), {
      state: connState,
      destroy: () => {
        connState.status = VoiceConnectionStatus.Destroyed;
      },
    });

    const anchor = new VoiceAnchor({
      client: client as unknown as Client<true>,
      guild: guild as unknown as Guild,
      log: silentLog,
      timeoutGraceMs: 50,
      join: () => {
        joinCalls += 1;
        me.voice.channelId = "vc-target";
        return fakeConn as unknown as VoiceConnection;
      },
    });

    anchor.start();
    assert.equal(joinCalls, 0);

    t.mock.timers.tick(15_000);
    assert.equal(joinCalls, 0);

    me.communicationDisabledUntilTimestamp = startMs + 45_000;
    client.emit(
      Events.GuildMemberUpdate,
      { guild: { id: "guild-1" }, id: "bot-1" },
      {
        guild: { id: "guild-1" },
        id: "bot-1",
        communicationDisabledUntilTimestamp: startMs + 45_000,
      },
    );
    t.mock.timers.tick(10_000);
    assert.equal(joinCalls, 0);

    me.communicationDisabledUntilTimestamp = null;
    client.emit(
      Events.GuildMemberUpdate,
      { guild: { id: "guild-1" }, id: "bot-1" },
      { guild: { id: "guild-1" }, id: "bot-1", communicationDisabledUntilTimestamp: null },
    );

    assert.equal(joinCalls, 1);
    assert.equal(me.voice.channelId, "vc-target");

    anchor.stop();
  });

  it("discovers missed timeout events via REST fallback and recovers from stuck Signalling, channel unlocks, and shard resets", async (t) => {
    const startMs = 1_700_000_000_000;
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: startMs });

    const client = Object.assign(new EventEmitter(), { user: { id: "bot-1" } });
    const me: {
      voice: { channelId: string | null };
      communicationDisabledUntilTimestamp: number | null;
    } = {
      voice: { channelId: "vc-target" },
      communicationDisabledUntilTimestamp: null,
    };
    const guild = { id: "guild-1", channels: occupiedChannels, shardId: 0, members: { me } };

    let joinCalls = 0;
    let fetchCalls = 0;
    let remoteTimeoutUntilMs: number | null = null;
    let shouldStallInSignalling = false;
    const destroyedAdapterFlags: boolean[] = [];

    const makeConn = (status: VoiceConnectionStatus) => {
      const state: { status: VoiceConnectionStatus } = { status };
      const conn = Object.assign(new EventEmitter(), {
        state,
        destroy: (adapterAvailable = true) => {
          destroyedAdapterFlags.push(adapterAvailable);
          state.status = VoiceConnectionStatus.Destroyed;
          conn.emit(VoiceConnectionStatus.Destroyed);
        },
      });
      return conn;
    };

    let activeConn = makeConn(VoiceConnectionStatus.Ready);

    const anchor = new VoiceAnchor({
      client: client as unknown as Client<true>,
      guild: guild as unknown as Guild,
      log: silentLog,
      timeoutGraceMs: 50,
      retryBaseMs: 1_000,
      fetchTimeoutUntilMs: () => {
        fetchCalls += 1;
        return Promise.resolve(remoteTimeoutUntilMs);
      },
      join: () => {
        joinCalls += 1;
        if (activeConn.state.status === VoiceConnectionStatus.Destroyed) {
          activeConn = makeConn(
            shouldStallInSignalling
              ? VoiceConnectionStatus.Signalling
              : VoiceConnectionStatus.Ready,
          );
        } else if (
          shouldStallInSignalling ||
          (remoteTimeoutUntilMs !== null && Date.now() < remoteTimeoutUntilMs)
        ) {
          activeConn.state.status = VoiceConnectionStatus.Signalling;
        } else {
          activeConn.state.status = VoiceConnectionStatus.Ready;
        }
        return activeConn as unknown as VoiceConnection;
      },
    });

    anchor.start();
    assert.equal(joinCalls, 1);

    remoteTimeoutUntilMs = startMs + 10_000;
    me.voice.channelId = null;
    client.emit(
      Events.VoiceStateUpdate,
      { guild: { id: "guild-1" }, id: "bot-1", channelId: "vc-target" },
      { guild: { id: "guild-1" }, id: "bot-1", channelId: null },
    );
    assert.equal(joinCalls, 2);

    t.mock.timers.tick(1_000);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(fetchCalls, 1);
    assert.equal(joinCalls, 2);

    shouldStallInSignalling = true;
    t.mock.timers.tick(9_050);
    assert.equal(joinCalls, 3);

    t.mock.timers.tick(1_000);
    await Promise.resolve();
    assert.equal(joinCalls, 4);

    shouldStallInSignalling = false;
    t.mock.timers.tick(2_000);
    await Promise.resolve();
    assert.equal(destroyedAdapterFlags.includes(false), true);
    assert.equal(joinCalls, 5);

    client.emit(Events.ChannelUpdate, { id: "vc-target" }, { id: "vc-target" });
    assert.equal(joinCalls, 6);

    client.emit(
      Events.VoiceStateUpdate,
      { guild: { id: "guild-1" }, id: "user-2", channelId: "vc-target" },
      { guild: { id: "guild-1" }, id: "user-2", channelId: null },
    );
    assert.equal(joinCalls, 7);

    me.voice.channelId = "vc-target";
    client.emit(
      Events.VoiceStateUpdate,
      { guild: { id: "guild-1" }, id: "bot-1", channelId: null },
      { guild: { id: "guild-1" }, id: "bot-1", channelId: "vc-target" },
    );

    me.voice.channelId = null;
    activeConn.state.status = VoiceConnectionStatus.Destroyed;
    activeConn.emit(VoiceConnectionStatus.Destroyed);
    client.emit(Events.ShardResume, 0);
    assert.equal(joinCalls, 8);

    anchor.stop();
  });
  it("undoes a server mute or deafen on itself right away and ignores other members", async () => {
    const client = Object.assign(new EventEmitter(), { user: { id: "bot-1" } });
    const guild = {
      id: "guild-1",
      channels: occupiedChannels,
      members: { me: { voice: { channelId: "vc-target" } } },
    };
    const fakeConn = Object.assign(new EventEmitter(), {
      state: { status: VoiceConnectionStatus.Ready },
      destroy: () => undefined,
    });
    const resets: ServerVoiceReset[] = [];
    const settle: { resolve: () => void; reject: (error: Error) => void }[] = [];
    const anchor = new VoiceAnchor({
      client: client as unknown as Client<true>,
      guild: guild as unknown as Guild,
      log: silentLog,
      join: () => fakeConn as unknown as VoiceConnection,
      resetServerVoice: (reset) => {
        resets.push(reset);
        return new Promise((resolve, reject) => {
          settle.push({ resolve, reject });
        });
      },
    });
    const flush = async () => {
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
    };
    const voice = (
      id: string,
      serverMute: boolean,
      serverDeaf: boolean,
      channelId: string | null = "vc-target",
    ) => ({
      guild: { id: "guild-1" },
      id,
      channelId,
      serverMute,
      serverDeaf,
    });

    anchor.start();
    client.emit(
      Events.VoiceStateUpdate,
      voice("user-2", false, false),
      voice("user-2", true, true),
    );
    client.emit(
      Events.VoiceStateUpdate,
      voice("bot-1", false, false),
      voice("bot-1", true, true, null),
    );
    assert.deepEqual(resets, []);

    client.emit(Events.VoiceStateUpdate, voice("bot-1", false, false), voice("bot-1", true, false));
    assert.deepEqual(resets, [{ mute: false }]);

    client.emit(Events.VoiceStateUpdate, voice("bot-1", true, false), voice("bot-1", true, true));
    assert.equal(resets.length, 1);
    settle[0]?.resolve();
    await flush();
    assert.deepEqual(resets[1], { mute: false, deaf: false });

    client.emit(Events.VoiceStateUpdate, voice("bot-1", true, true), voice("bot-1", false, false));
    settle[1]?.resolve();
    await flush();
    assert.equal(resets.length, 2);

    client.emit(Events.VoiceStateUpdate, voice("bot-1", false, false), voice("bot-1", false, true));
    assert.deepEqual(resets[2], { deaf: false });
    settle[2]?.reject(new Error("Missing Permissions"));
    await flush();
    client.emit(Events.VoiceStateUpdate, voice("bot-1", false, true), voice("bot-1", false, true));
    assert.deepEqual(resets[3], { deaf: false });

    anchor.stop();
  });
});

describe("LevelingService schedule", () => {
  it("runs the daily recap at exactly 12:00 AM New York time", async (t) => {
    const lastSecondOfDec16 = Date.parse("2026-12-17T04:59:30.400Z");
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: lastSecondOfDec16 });
    const store = makeStore();
    const fakeGuild = {
      id: LEVELING_CONFIG.guildId,
      shardId: 0,
      afkChannelId: null,
      commands: { set: () => Promise.resolve() },
      channels: { cache: new Collection() },
      members: {
        cache: new Collection(),
        me: { voice: { channelId: null } },
      },
    };
    const service = new LevelingService({
      client: Object.assign(new EventEmitter(), {
        user: { id: "bot-1" },
      }) as unknown as Client<true>,
      guild: fakeGuild as unknown as Guild,
      store,
      log: silentLog,
    });
    const flush = async () => {
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
    };

    await service.start();
    t.mock.timers.tick(29_599);
    await flush();
    assert.equal(store.hasPostedDaily(LEVELING_CONFIG.guildId, "2026-12-16"), false);

    t.mock.timers.tick(1);
    await flush();
    assert.equal(store.hasPostedDaily(LEVELING_CONFIG.guildId, "2026-12-16"), true);

    service.stop();
  });
});

describe("LevelingService announcements", () => {
  it("routes level-ups and milestones to fixed channels without pinging users", async () => {
    const sent: {
      channelId: string;
      payload: { content: string; allowedMentions: { parse: string[] } };
    }[] = [];
    const fakeGuild = {
      id: LEVELING_CONFIG.guildId,
      channels: {
        fetch: (channelId: string) =>
          Promise.resolve({
            isSendable: () => true,
            send: (payload: { content: string; allowedMentions: { parse: string[] } }) => {
              sent.push({ channelId, payload });
              return Promise.resolve();
            },
          }),
      },
    };
    const service = new LevelingService({
      client: new EventEmitter() as unknown as Client<true>,
      guild: fakeGuild as unknown as Guild,
      store: makeStore(),
      log: silentLog,
    });

    await service.announceLevelUp({
      userId: "123",
      level: 15,
      totalXp: 12_345,
      title: "Milestone 10",
    });
    await service.announceLevelUp({ userId: "456", level: 5, totalXp: 900, title: undefined });
    await service.announceMilestone({
      userId: "123",
      level: 10,
      milestone: { level: 10, title: "Milestone 10" },
    });

    assert.deepEqual(sent, [
      {
        channelId: "783199093232762882",
        payload: {
          content: "<@123> · `Milestone 10` · `12,345 XP` · has reached `level 15`",
          allowedMentions: { parse: [] },
        },
      },
      {
        channelId: "783199093232762882",
        payload: {
          content: "<@456> · `900 XP` · has reached `level 5`",
          allowedMentions: { parse: [] },
        },
      },
      {
        channelId: "434136230406651905",
        payload: {
          content: "<@123> reached `Level 10` and unlocked the title `Milestone 10`",
          allowedMentions: { parse: [] },
        },
      },
    ]);
  });
});
