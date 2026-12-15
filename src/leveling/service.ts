import {
  AttachmentBuilder,
  ChannelType,
  Events,
  PermissionFlagsBits,
  type Client,
  type Guild,
  type Message,
  type MessageReaction,
  type PartialMessageReaction,
  type PartialUser,
  type User,
} from "discord.js";
import type { Logger } from "../log.ts";
import { LevelingCommands, levelingCommandDefinitions } from "./commands.ts";
import {
  LEVELING_CONFIG,
  dayKeyForTimestamp,
  formatDayLabel,
  formatWeekRange,
  localDateParts,
  previousDayKey,
  previousWeekKey,
  weekKeyForTimestamp,
  type LevelingConfig,
} from "./config.ts";
import {
  LevelingEngine,
  type LevelUpAnnouncement,
  type MilestoneAnnouncement,
  type VoiceChannelSnapshot,
} from "./engine.ts";
import type { LevelingStore } from "./store.ts";
import { loadDefaultTitles } from "./titles-file.ts";
import { VoiceAnchor } from "./voice-anchor.ts";

const WEEKLY_CHECK_INTERVAL_MS = 60_000;

export interface VoiceMemberState {
  readonly id: string;
  readonly isBot: boolean;
  readonly selfMute: boolean;
  readonly selfDeaf: boolean;
}

export function eligibleVoiceUserIds(members: readonly VoiceMemberState[]): string[] {
  const eligible: string[] = [];
  for (const member of members) {
    if (member.isBot || member.selfMute || member.selfDeaf) continue;
    eligible.push(member.id);
  }
  return eligible;
}

export interface LevelingServiceDeps {
  readonly client: Client<true>;
  readonly guild: Guild;
  readonly store: LevelingStore;
  readonly config?: LevelingConfig;
  readonly log: Logger;
}

export class LevelingService {
  readonly #client: Client<true>;
  readonly #guild: Guild;
  readonly #store: LevelingStore;
  readonly #config: LevelingConfig;
  readonly #log: Logger;
  readonly #engine: LevelingEngine;
  readonly #commands: LevelingCommands;
  readonly #voiceAnchor: VoiceAnchor;
  #voiceTimer: NodeJS.Timeout | undefined;
  #recapTimer: NodeJS.Timeout | undefined;
  #stopped = false;

  constructor(deps: LevelingServiceDeps) {
    this.#client = deps.client;
    this.#guild = deps.guild;
    this.#store = deps.store;
    this.#config = deps.config ?? LEVELING_CONFIG;
    this.#log = deps.log;
    this.#engine = new LevelingEngine({
      store: this.#store,
      config: this.#config,
      announceLevelUp: (announcement) => this.#announceLevelUp(announcement),
      announceMilestone: (announcement) => this.#announceMilestone(announcement),
      log: this.#log,
    });
    this.#commands = new LevelingCommands({
      guild: this.#guild,
      store: this.#store,
      config: this.#config,
      postWeeklyGraphic: (weekKey) => this.postWeeklyGraphic(weekKey),
      log: this.#log.child("commands"),
    });
    this.#voiceAnchor = new VoiceAnchor({
      client: this.#client,
      guild: this.#guild,
      channelId: this.#config.anchorVoiceChannelId,
      log: this.#log.child("voice-anchor"),
    });
  }

  async start(): Promise<void> {
    const defaultTitles = loadDefaultTitles();
    if (defaultTitles.length > 0) {
      this.#store.seedTitles(this.#config.guildId, defaultTitles);
    }

    await this.#guild.commands.set(levelingCommandDefinitions());
    this.#log.info(`registered leveling commands for guild ${this.#guild.id}`);

    this.#client.on(Events.MessageCreate, (message) => {
      if (this.#stopped) return;
      this.#onMessage(message);
    });

    this.#client.on(Events.MessageReactionAdd, (reaction, user) => {
      if (this.#stopped) return;
      void this.#onReactionAdd(reaction, user).catch((error: unknown) => {
        this.#log.error("failed to process reaction xp", error);
      });
    });

    this.#client.on(Events.InteractionCreate, (interaction) => {
      if (this.#stopped || interaction.guildId !== this.#config.guildId) return;
      if (!interaction.isChatInputCommand()) return;
      void this.#commands.run(interaction).catch((error: unknown) => {
        this.#log.error("leveling interaction failed", error);
      });
    });

    this.#voiceAnchor.start();

    this.#voiceTimer = setInterval(() => {
      if (this.#stopped) return;
      this.#tickVoice();
    }, this.#config.voiceTickMs);

    this.#recapTimer = setInterval(() => {
      if (this.#stopped) return;
      void this.#checkScheduledPosts().catch((error: unknown) => {
        this.#log.error("scheduled recap check failed", error);
      });
    }, WEEKLY_CHECK_INTERVAL_MS);
  }

  stop(): void {
    this.#stopped = true;
    this.#voiceAnchor.stop();
    clearInterval(this.#voiceTimer);
    clearInterval(this.#recapTimer);
  }

  #onMessage(message: Message): void {
    if (message.guildId !== this.#config.guildId) return;
    if (message.author.bot || message.system) return;
    this.#engine.handleMessage({
      userId: message.author.id,
      isBot: message.author.bot,
      channelId: message.channelId,
      content: message.content,
      attachmentCount: message.attachments.size,
      timestampMs: message.createdTimestamp,
    });
  }

  async #onReactionAdd(
    reaction: MessageReaction | PartialMessageReaction,
    user: User | PartialUser,
  ): Promise<void> {
    if (reaction.message.guildId !== this.#config.guildId) return;
    const fullReaction = reaction.partial ? await reaction.fetch() : reaction;
    const message = fullReaction.message.partial
      ? await fullReaction.message.fetch()
      : fullReaction.message;
    if (message.guildId !== this.#config.guildId) return;
    const fullUser = user.partial ? await user.fetch() : user;
    const emojiKey = fullReaction.emoji.id ?? fullReaction.emoji.name ?? "unknown";
    this.#engine.handleReactionAdd({
      messageId: message.id,
      authorId: message.author.id,
      authorIsBot: message.author.bot,
      reactorId: fullUser.id,
      reactorIsBot: fullUser.bot,
      emojiKey,
      channelId: message.channelId,
      timestampMs: Date.now(),
    });
  }

  #tickVoice(): void {
    const afkChannelId = this.#guild.afkChannelId;
    const snapshots: VoiceChannelSnapshot[] = [];
    for (const channel of this.#guild.channels.cache.values()) {
      if (channel.type !== ChannelType.GuildVoice && channel.type !== ChannelType.GuildStageVoice) {
        continue;
      }
      if (channel.id === afkChannelId) continue;
      const eligibleUserIds = eligibleVoiceUserIds(
        [...channel.members.values()].map((member) => ({
          id: member.id,
          isBot: member.user.bot,
          selfMute: member.voice.selfMute === true,
          selfDeaf: member.voice.selfDeaf === true,
        })),
      );
      if (eligibleUserIds.length >= this.#config.voiceMinEligibleUsers) {
        snapshots.push({ channelId: channel.id, eligibleUserIds });
      }
    }
    if (snapshots.length > 0) {
      this.#engine.tickVoice(snapshots, Date.now());
    }
  }

  async #checkScheduledPosts(): Promise<void> {
    await this.#checkDailyPost();
    await this.#checkWeeklyPost();
  }

  async #checkDailyPost(): Promise<void> {
    const now = Date.now();
    const local = localDateParts(now, this.#config.weeklyTimeZone);
    const pastDailyTime =
      local.hour > this.#config.dailyPostHour ||
      (local.hour === this.#config.dailyPostHour && local.minute >= this.#config.dailyPostMinute);
    if (!pastDailyTime) return;

    const currentDayKey = dayKeyForTimestamp(now, this.#config.weeklyTimeZone);
    const completedDayKey = previousDayKey(currentDayKey);
    if (this.#store.hasPostedDaily(this.#config.guildId, completedDayKey)) return;

    const top = this.#store
      .getTopDaily(this.#config.guildId, completedDayKey, 100)
      .filter((row) => row.xp > 0 && this.#guild.members.cache.has(row.userId));
    if (top.length === 0) {
      this.#store.markDailyPosted(this.#config.guildId, completedDayKey, now);
      return;
    }

    await this.postDailyGraphic(completedDayKey);
    this.#store.markDailyPosted(this.#config.guildId, completedDayKey, now);
  }

  async postDailyGraphic(dayKey: string): Promise<void> {
    const channel = await this.#guild.channels.fetch(this.#config.dailyRecapChannelId);
    if (channel?.isSendable() !== true) {
      throw new Error(`cannot send daily graphic to channel ${this.#config.dailyRecapChannelId}`);
    }
    const png = await this.#commands.buildDailyGraphic(dayKey);
    const attachment = new AttachmentBuilder(png, { name: `daily-top-${dayKey}.png` });
    await channel.send({
      content: `**Daily Top XP** (${formatDayLabel(dayKey)})`,
      files: [attachment],
      allowedMentions: { parse: [] },
    });
  }

  async #checkWeeklyPost(): Promise<void> {
    const now = Date.now();
    const local = localDateParts(now, this.#config.weeklyTimeZone);
    if (local.weekday !== this.#config.weeklyPostDay || local.hour < this.#config.weeklyPostHour) {
      return;
    }
    const currentWeekKey = weekKeyForTimestamp(now, this.#config);
    const completedWeekKey = previousWeekKey(currentWeekKey);
    if (this.#store.hasPostedWeekly(this.#config.guildId, completedWeekKey)) return;

    const top = this.#store.getTopWeekly(
      this.#config.guildId,
      completedWeekKey,
      this.#config.weeklyTopCount,
    );
    if (top.length === 0) {
      this.#store.markWeeklyPosted(this.#config.guildId, completedWeekKey, now);
      return;
    }

    await this.postWeeklyGraphic(completedWeekKey);
    this.#store.markWeeklyPosted(this.#config.guildId, completedWeekKey, now);
  }

  async postWeeklyGraphic(weekKey: string): Promise<void> {
    const channel = await this.#guild.channels.fetch(this.#config.weeklyRecapChannelId);
    if (channel?.isSendable() !== true) {
      throw new Error(`cannot send weekly graphic to channel ${this.#config.weeklyRecapChannelId}`);
    }
    const png = await this.#commands.buildWeeklyGraphic(weekKey);
    const attachment = new AttachmentBuilder(png, { name: `weekly-top-${weekKey}.png` });
    await channel.send({
      content: `**Weekly Top XP** (${formatWeekRange(weekKey)})`,
      files: [attachment],
      allowedMentions: { parse: [] },
    });
  }

  async #announceLevelUp(announcement: LevelUpAnnouncement): Promise<void> {
    const channel = await this.#guild.channels.fetch(this.#config.levelUpChannelId);
    if (channel?.isSendable() !== true) {
      this.#log.warn(`cannot send level up to channel ${this.#config.levelUpChannelId}`);
      return;
    }
    await channel.send({
      content: `<@${announcement.userId}> reached **Level ${announcement.level}**!`,
      allowedMentions: { users: [announcement.userId] },
    });
  }

  async #announceMilestone(announcement: MilestoneAnnouncement): Promise<void> {
    const targetChannelId = await this.#resolveMilestoneChannelId(announcement.sourceChannelId);
    const channel = await this.#guild.channels.fetch(targetChannelId);
    if (channel?.isSendable() !== true) {
      this.#log.warn(`cannot send milestone announcement to channel ${targetChannelId}`);
      return;
    }
    await channel.send({
      content: `<@${announcement.userId}> reached **Level ${announcement.level}** and unlocked the title **${announcement.milestone.title}**!`,
      allowedMentions: { users: [announcement.userId] },
    });
  }

  async #resolveMilestoneChannelId(sourceChannelId: string | undefined): Promise<string> {
    if (sourceChannelId === undefined) return this.#config.announcementChannelId;
    try {
      const channel = await this.#guild.channels.fetch(sourceChannelId);
      const me = this.#guild.members.me;
      if (channel === null || !channel.isSendable() || me === null) {
        return this.#config.announcementChannelId;
      }
      const perms = channel.permissionsFor(me);
      if (
        perms.has(PermissionFlagsBits.ViewChannel) &&
        perms.has(PermissionFlagsBits.SendMessages)
      ) {
        return sourceChannelId;
      }
    } catch {
      return this.#config.announcementChannelId;
    }
    return this.#config.announcementChannelId;
  }
}
