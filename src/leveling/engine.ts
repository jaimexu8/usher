import type { Logger } from "../log.ts";
import {
  LEVELING_CONFIG,
  dayKeyForTimestamp,
  hasLinkOrMedia,
  voiceXpPerMinute,
  weekKeyForTimestamp,
  type LevelingConfig,
} from "./config.ts";
import type { AwardXpResult, LevelingStore, MilestoneTitle } from "./store.ts";

export interface MessageXpEvent {
  readonly userId: string;
  readonly isBot: boolean;
  readonly channelId: string;
  readonly content: string;
  readonly attachmentCount: number;
  readonly timestampMs: number;
}

export interface ReactionXpEvent {
  readonly messageId: string;
  readonly authorId: string;
  readonly authorIsBot: boolean;
  readonly reactorId: string;
  readonly reactorIsBot: boolean;
  readonly emojiKey: string;
  readonly channelId: string;
  readonly timestampMs: number;
}

export interface VoiceChannelSnapshot {
  readonly channelId: string;
  readonly eligibleUserIds: readonly string[];
}

export interface LevelUpAnnouncement {
  readonly userId: string;
  readonly level: number;
  readonly totalXp: number;
  readonly title: string | undefined;
}

export interface MilestoneAnnouncement {
  readonly userId: string;
  readonly level: number;
  readonly milestone: MilestoneTitle;
}

export interface LevelingEngineDeps {
  readonly store: LevelingStore;
  readonly config?: LevelingConfig;
  readonly announceLevelUp: (announcement: LevelUpAnnouncement) => Promise<void>;
  readonly announceMilestone: (announcement: MilestoneAnnouncement) => Promise<void>;
  readonly log: Logger;
}

export class LevelingEngine {
  readonly #store: LevelingStore;
  readonly #config: LevelingConfig;
  readonly #announceLevelUp: (announcement: LevelUpAnnouncement) => Promise<void>;
  readonly #announceMilestone: (announcement: MilestoneAnnouncement) => Promise<void>;
  readonly #log: Logger;

  constructor(deps: LevelingEngineDeps) {
    this.#store = deps.store;
    this.#config = deps.config ?? LEVELING_CONFIG;
    this.#announceLevelUp = deps.announceLevelUp;
    this.#announceMilestone = deps.announceMilestone;
    this.#log = deps.log;
  }

  handleMessage(event: MessageXpEvent): AwardXpResult | undefined {
    if (event.isBot) return undefined;
    const existing = this.#store.getUser(this.#config.guildId, event.userId);
    const isMedia = hasLinkOrMedia(event.content, event.attachmentCount);
    const mediaReady =
      existing?.lastMediaXpAt === undefined ||
      event.timestampMs - existing.lastMediaXpAt >= this.#config.mediaCooldownMs;
    const textReady =
      existing?.lastTextXpAt === undefined ||
      event.timestampMs - existing.lastTextXpAt >= this.#config.textCooldownMs;

    let source: "text" | "media" | undefined;
    let amount = 0;
    if (isMedia && mediaReady) {
      source = "media";
      amount = this.#config.mediaXp;
    } else if (textReady) {
      source = "text";
      amount = this.#config.textXp;
    }

    if (source === undefined) return undefined;

    const result = this.#store.awardXp({
      guildId: this.#config.guildId,
      userId: event.userId,
      source,
      amount,
      weekKey: weekKeyForTimestamp(event.timestampMs, this.#config),
      dayKey: dayKeyForTimestamp(event.timestampMs, this.#config.weeklyTimeZone),
      timestampMs: event.timestampMs,
      curve: this.#config.curve,
    });
    this.#dispatchAnnouncement(event.userId, result);
    return result;
  }

  handleReactionAdd(event: ReactionXpEvent): AwardXpResult | undefined {
    if (event.authorIsBot || event.reactorIsBot || event.authorId === event.reactorId) {
      return undefined;
    }
    const inserted = this.#store.recordReactionCredit(
      this.#config.guildId,
      event.messageId,
      event.reactorId,
      event.emojiKey,
      event.timestampMs,
    );
    if (!inserted) return undefined;

    const result = this.#store.awardXp({
      guildId: this.#config.guildId,
      userId: event.authorId,
      source: "reaction",
      amount: this.#config.reactionXp,
      weekKey: weekKeyForTimestamp(event.timestampMs, this.#config),
      dayKey: dayKeyForTimestamp(event.timestampMs, this.#config.weeklyTimeZone),
      timestampMs: event.timestampMs,
      curve: this.#config.curve,
    });
    this.#dispatchAnnouncement(event.authorId, result);
    return result;
  }

  tickVoice(channels: readonly VoiceChannelSnapshot[], timestampMs: number): void {
    const weekKey = weekKeyForTimestamp(timestampMs, this.#config);
    const dayKey = dayKeyForTimestamp(timestampMs, this.#config.weeklyTimeZone);
    for (const channel of channels) {
      const eligibleCount = channel.eligibleUserIds.length;
      const rate = voiceXpPerMinute(eligibleCount);
      if (rate <= 0) continue;
      const isDuo = eligibleCount === 2;
      for (const userId of channel.eligibleUserIds) {
        if (
          isDuo &&
          this.#store.getDuoVoiceMinutes(this.#config.guildId, dayKey, userId) >=
            this.#config.duoVoiceDailyCapMinutes
        ) {
          continue;
        }
        const result = this.#store.awardXp({
          guildId: this.#config.guildId,
          userId,
          source: "voice",
          amount: rate,
          weekKey,
          dayKey,
          timestampMs,
          countDelta: 1,
          isDuoVoice: isDuo,
          curve: this.#config.curve,
        });
        this.#dispatchAnnouncement(userId, result);
      }
    }
  }

  #dispatchAnnouncement(userId: string, result: AwardXpResult): void {
    if (!result.leveledUp) return;
    if (result.unlockedMilestone !== undefined) {
      void this.#announceMilestone({
        userId,
        level: result.newLevel,
        milestone: result.unlockedMilestone,
      }).catch((error: unknown) => {
        this.#log.error(`failed to announce milestone for ${userId}`, error);
      });
      return;
    }
    void this.#announceLevelUp({
      userId,
      level: result.newLevel,
      totalXp: result.totalXp,
      title: this.#store.getTitleForLevel(this.#config.guildId, result.newLevel)?.title,
    }).catch((error: unknown) => {
      this.#log.error(`failed to announce level up for ${userId}`, error);
    });
  }
}
