import {
  AttachmentBuilder,
  EmbedBuilder,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  escapeMarkdown,
  type ChatInputCommandInteraction,
  type Guild,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
} from "discord.js";
import type { Logger } from "../log.ts";
import {
  LEVELING_CONFIG,
  formatWeekRange,
  levelProgress,
  previousWeekKey,
  weekKeyForTimestamp,
  type LevelingConfig,
} from "./config.ts";
import {
  fetchAvatarDataUri,
  renderRankCard,
  renderWeeklyGraphic,
  type WeeklyEntryData,
} from "./render.ts";
import type { LevelingStore, MilestoneTitle } from "./store.ts";

export interface AllTimeLeaderboardEntry {
  readonly rank: number;
  readonly displayName: string;
  readonly level: number;
  readonly xp: number;
}

const MAX_EMBED_DESCRIPTION = 3_800;
const MAX_TOTAL_EMBED_CHARS = 5_800;

export function formatAllTimeLeaderboard(
  entries: readonly AllTimeLeaderboardEntry[],
  titles: readonly MilestoneTitle[],
  maxChunkLength: number = MAX_EMBED_DESCRIPTION,
): string[] {
  if (entries.length === 0 && titles.length === 0) {
    return ["No XP recorded yet."];
  }

  const sortedTitles = [...titles].sort((a, b) => a.level - b.level);
  const sections: string[] = [];

  if (sortedTitles.length === 0) {
    sections.push(
      entries
        .map(
          (entry) =>
            `**#${entry.rank}** ${escapeMarkdown(entry.displayName)} — **Level ${entry.level}** (${entry.xp.toLocaleString("en-US")} XP)`,
        )
        .join("\n"),
    );
  } else {
    for (let i = sortedTitles.length - 1; i >= 0; i--) {
      const current = sortedTitles[i];
      if (current === undefined) continue;
      const next = sortedTitles[i + 1];
      const rangeLabel =
        next === undefined ? `Level ${current.level}+` : `Level ${current.level}-${next.level - 1}`;
      const members = entries.filter(
        (entry) => entry.level >= current.level && (next === undefined || entry.level < next.level),
      );
      const header = `### ${escapeMarkdown(current.title)} (${rangeLabel})`;
      const body =
        members.length === 0
          ? "*None*"
          : members
              .map(
                (entry) =>
                  `**#${entry.rank}** ${escapeMarkdown(entry.displayName)} — **Level ${entry.level}** (${entry.xp.toLocaleString("en-US")} XP)`,
              )
              .join("\n");
      sections.push(`${header}\n${body}`);
    }

    const lowestTitle = sortedTitles[0];
    if (lowestTitle !== undefined) {
      const below = entries.filter((entry) => entry.level < lowestTitle.level);
      if (below.length > 0) {
        const header = `### Level 0-${lowestTitle.level - 1}`;
        const body = below
          .map(
            (entry) =>
              `**#${entry.rank}** ${escapeMarkdown(entry.displayName)} — **Level ${entry.level}** (${entry.xp.toLocaleString("en-US")} XP)`,
          )
          .join("\n");
        sections.push(`${header}\n${body}`);
      }
    }
  }

  const chunks: string[] = [];
  let currentChunk = "";
  let totalChars = 0;

  const pushLine = (line: string): boolean => {
    const separator = currentChunk === "" ? "" : "\n";
    if (currentChunk.length + separator.length + line.length <= maxChunkLength) {
      if (totalChars + separator.length + line.length > MAX_TOTAL_EMBED_CHARS) return false;
      currentChunk += separator + line;
      totalChars += separator.length + line.length;
      return true;
    }
    if (currentChunk !== "") {
      chunks.push(currentChunk);
      currentChunk = "";
    }
    if (chunks.length >= 10 || totalChars + line.length > MAX_TOTAL_EMBED_CHARS) return false;
    currentChunk = line.slice(0, maxChunkLength);
    totalChars += currentChunk.length;
    return true;
  };

  for (const section of sections) {
    const separator = currentChunk === "" ? "" : "\n\n";
    if (
      currentChunk.length + separator.length + section.length <= maxChunkLength &&
      totalChars + separator.length + section.length <= MAX_TOTAL_EMBED_CHARS
    ) {
      currentChunk += separator + section;
      totalChars += separator.length + section.length;
      continue;
    }
    if (currentChunk !== "") {
      chunks.push(currentChunk);
      currentChunk = "";
    }
    if (chunks.length >= 10) break;
    if (section.length <= maxChunkLength && totalChars + section.length <= MAX_TOTAL_EMBED_CHARS) {
      currentChunk = section;
      totalChars += section.length;
      continue;
    }
    for (const line of section.split("\n")) {
      if (!pushLine(line)) break;
    }
  }

  if (currentChunk !== "" && chunks.length < 10) {
    chunks.push(currentChunk);
  }

  return chunks.length === 0 ? ["No XP recorded yet."] : chunks;
}

export function levelingCommandDefinitions(): RESTPostAPIChatInputApplicationCommandsJSONBody[] {
  return [
    new SlashCommandBuilder()
      .setName("rank")
      .setDescription("Show your level, XP progress, and title card")
      .setContexts(InteractionContextType.Guild)
      .addUserOption((option) =>
        option.setName("user").setDescription("Member to inspect").setRequired(false),
      ),
    new SlashCommandBuilder()
      .setName("leaderboard")
      .setDescription("Show the top XP earners in this server")
      .setContexts(InteractionContextType.Guild)
      .addStringOption((option) =>
        option
          .setName("period")
          .setDescription("Timeframe to rank")
          .addChoices(
            { name: "All-time", value: "all-time" },
            { name: "This week", value: "weekly" },
          ),
      ),
    new SlashCommandBuilder()
      .setName("title")
      .setDescription("Manage milestone level titles")
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
      .setContexts(InteractionContextType.Guild)
      .addSubcommand((sub) =>
        sub
          .setName("set")
          .setDescription("Set a title unlocked at a level threshold")
          .addIntegerOption((o) =>
            o
              .setName("level")
              .setDescription("Level threshold")
              .setRequired(true)
              .setMinValue(1)
              .setMaxValue(1000),
          )
          .addStringOption((o) =>
            o.setName("name").setDescription("Title name").setRequired(true).setMaxLength(48),
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName("remove")
          .setDescription("Remove the title at a level threshold")
          .addIntegerOption((o) =>
            o
              .setName("level")
              .setDescription("Level threshold")
              .setRequired(true)
              .setMinValue(1)
              .setMaxValue(1000),
          ),
      )
      .addSubcommand((sub) => sub.setName("list").setDescription("List all milestone titles")),
    new SlashCommandBuilder()
      .setName("weekly-recap")
      .setDescription("Preview or post the weekly top XP graphic")
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
      .setContexts(InteractionContextType.Guild)
      .addStringOption((option) =>
        option
          .setName("period")
          .setDescription("Which week to render")
          .addChoices(
            { name: "Current week", value: "current" },
            { name: "Previous week", value: "previous" },
          ),
      )
      .addBooleanOption((option) =>
        option.setName("post").setDescription("Post publicly in the announcement channel"),
      ),
  ].map((builder) => builder.toJSON());
}

export interface LevelingCommandDeps {
  readonly guild: Guild;
  readonly store: LevelingStore;
  readonly config?: LevelingConfig;
  readonly postWeeklyGraphic: (weekKey: string) => Promise<void>;
  readonly log: Logger;
}

export class LevelingCommands {
  readonly #guild: Guild;
  readonly #store: LevelingStore;
  readonly #config: LevelingConfig;
  readonly #postWeeklyGraphic: (weekKey: string) => Promise<void>;
  readonly #log: Logger;
  readonly #displayCache = new Map<
    string,
    { displayName: string; username: string; avatarUrl: string | undefined }
  >();

  constructor(deps: LevelingCommandDeps) {
    this.#guild = deps.guild;
    this.#store = deps.store;
    this.#config = deps.config ?? LEVELING_CONFIG;
    this.#postWeeklyGraphic = deps.postWeeklyGraphic;
    this.#log = deps.log;
  }

  async run(interaction: ChatInputCommandInteraction): Promise<void> {
    try {
      switch (interaction.commandName) {
        case "rank":
          await this.#rank(interaction);
          break;
        case "leaderboard":
          await this.#leaderboard(interaction);
          break;
        case "title":
          await this.#title(interaction);
          break;
        case "weekly-recap":
          await this.#weeklyRecap(interaction);
          break;
        default:
          await this.#replyEphemeral(interaction, "Unknown command.");
      }
    } catch (error) {
      this.#log.error(`/${interaction.commandName} failed`, error);
      await this.#replyEphemeral(interaction, "Something went wrong. The error was logged.");
    }
  }

  async #replyEphemeral(interaction: ChatInputCommandInteraction, content: string): Promise<void> {
    const options = { content, allowedMentions: { parse: [] } };
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply(options);
    } else {
      await interaction.reply({ ...options, flags: MessageFlags.Ephemeral });
    }
  }

  async #resolveDisplay(userId: string): Promise<{
    displayName: string;
    username: string;
    avatarUrl: string | undefined;
  }> {
    const cachedMember = this.#guild.members.cache.get(userId);
    if (cachedMember !== undefined) {
      return {
        displayName: cachedMember.displayName,
        username: cachedMember.user.username,
        avatarUrl: cachedMember.displayAvatarURL({ extension: "png", size: 128 }),
      };
    }
    const memo = this.#displayCache.get(userId);
    if (memo !== undefined) return memo;
    try {
      const member = await this.#guild.members.fetch(userId);
      const resolved = {
        displayName: member.displayName,
        username: member.user.username,
        avatarUrl: member.displayAvatarURL({ extension: "png", size: 128 }),
      };
      this.#displayCache.set(userId, resolved);
      return resolved;
    } catch {
      try {
        const user = await this.#guild.client.users.fetch(userId);
        const resolved = {
          displayName: user.displayName,
          username: user.username,
          avatarUrl: user.displayAvatarURL({ extension: "png", size: 128 }),
        };
        this.#displayCache.set(userId, resolved);
        return resolved;
      } catch {
        const fallback = { displayName: `User ${userId}`, username: userId, avatarUrl: undefined };
        this.#displayCache.set(userId, fallback);
        return fallback;
      }
    }
  }

  async #rank(interaction: ChatInputCommandInteraction): Promise<void> {
    const targetUser = interaction.options.getUser("user") ?? interaction.user;
    if (targetUser.bot) {
      await this.#replyEphemeral(interaction, "Bots do not earn XP.");
      return;
    }

    await interaction.deferReply();
    const record = this.#store.getUser(this.#config.guildId, targetUser.id);
    const totalXp = record?.xp ?? 0;
    const progress = levelProgress(totalXp, this.#config.curve);
    const rank =
      this.#store.getUserRank(this.#config.guildId, targetUser.id) ??
      this.#store.getTotalUsers(this.#config.guildId) + 1;
    const totalUsers = Math.max(rank, this.#store.getTotalUsers(this.#config.guildId));
    const weekKey = weekKeyForTimestamp(Date.now(), this.#config);
    const weekly = this.#store.getUserWeekly(this.#config.guildId, weekKey, targetUser.id);
    const title = this.#store.getTitleForLevel(this.#config.guildId, progress.level)?.title;

    const member = this.#guild.members.cache.get(targetUser.id);
    const displayName = member?.displayName ?? targetUser.displayName;
    const avatarUrl = (member ?? targetUser).displayAvatarURL({ extension: "png", size: 256 });
    const avatarDataUri = await fetchAvatarDataUri(avatarUrl);

    const png = await renderRankCard({
      displayName,
      username: targetUser.username,
      avatarDataUri,
      rank,
      totalUsers,
      level: progress.level,
      title,
      totalXp,
      currentLevelXp: progress.currentLevelXp,
      nextLevelXp: progress.nextLevelXp,
      progress: progress.progress,
      weeklyXp: weekly?.xp ?? 0,
      textXp: record?.textXp ?? 0,
      mediaXp: record?.mediaXp ?? 0,
      voiceXp: record?.voiceXp ?? 0,
      reactionXp: record?.reactionXp ?? 0,
      messageCount: (record?.messageCount ?? 0) + (record?.mediaCount ?? 0),
      voiceMinutes: record?.voiceMinutes ?? 0,
    });

    const attachment = new AttachmentBuilder(png, { name: "rank.png" });
    await interaction.editReply({ files: [attachment] });
  }

  async #leaderboard(interaction: ChatInputCommandInteraction): Promise<void> {
    const period = interaction.options.getString("period") ?? "all-time";
    await interaction.deferReply();

    if (period === "weekly") {
      const weekKey = weekKeyForTimestamp(Date.now(), this.#config);
      const top = this.#store.getTopWeekly(this.#config.guildId, weekKey, 10);
      const lines = await Promise.all(
        top.map(async (entry, index) => {
          const info = await this.#resolveDisplay(entry.userId);
          const user = this.#store.getUser(this.#config.guildId, entry.userId);
          const level = user?.level ?? 0;
          const title = this.#store.getTitleForLevel(this.#config.guildId, level)?.title;
          const titleSuffix = title === undefined ? "" : ` · ${escapeMarkdown(title)}`;
          return `**#${index + 1}** ${escapeMarkdown(info.displayName)} — **+${entry.xp.toLocaleString("en-US")} XP** (Lvl ${level}${titleSuffix})`;
        }),
      );
      const embed = new EmbedBuilder()
        .setColor(0x161922)
        .setTitle(`Weekly Leaderboard (${formatWeekRange(weekKey)})`)
        .setDescription(lines.length === 0 ? "No XP recorded this week yet." : lines.join("\n"));
      await interaction.editReply({ embeds: [embed] });
      return;
    }

    const allUsers = this.#store.getTopAllTime(this.#config.guildId, 1_000);
    const titles = this.#store.listTitles(this.#config.guildId);
    const entries: AllTimeLeaderboardEntry[] = await Promise.all(
      allUsers.map(async (entry, index) => {
        const info = await this.#resolveDisplay(entry.userId);
        return {
          rank: index + 1,
          displayName: info.displayName,
          level: entry.level,
          xp: entry.xp,
        };
      }),
    );
    const chunks = formatAllTimeLeaderboard(entries, titles);
    const embeds = chunks.map((description, index) => {
      const embed = new EmbedBuilder().setColor(0x161922).setDescription(description);
      if (index === 0) embed.setTitle(`${this.#guild.name} Leaderboard`);
      return embed;
    });
    await interaction.editReply({ embeds });
  }

  async #title(interaction: ChatInputCommandInteraction): Promise<void> {
    const sub = interaction.options.getSubcommand(true);
    if (sub === "set") {
      const level = interaction.options.getInteger("level", true);
      const name = interaction.options.getString("name", true).trim();
      if (name === "") {
        await this.#replyEphemeral(interaction, "Title name cannot be empty.");
        return;
      }
      this.#store.setTitle(this.#config.guildId, level, name);
      await this.#replyEphemeral(
        interaction,
        `Set level **${level}** milestone title to **${escapeMarkdown(name)}**.`,
      );
      return;
    }
    if (sub === "remove") {
      const level = interaction.options.getInteger("level", true);
      const removed = this.#store.removeTitle(this.#config.guildId, level);
      await this.#replyEphemeral(
        interaction,
        removed
          ? `Removed milestone title at level **${level}**.`
          : `No milestone title is set at level **${level}**.`,
      );
      return;
    }
    const titles = this.#store.listTitles(this.#config.guildId);
    if (titles.length === 0) {
      await this.#replyEphemeral(interaction, "No milestone titles are configured yet.");
      return;
    }
    const lines = titles.map((t) => `Level **${t.level}**: ${escapeMarkdown(t.title)}`);
    await this.#replyEphemeral(interaction, lines.join("\n"));
  }

  async #weeklyRecap(interaction: ChatInputCommandInteraction): Promise<void> {
    const period = interaction.options.getString("period") ?? "current";
    const post = interaction.options.getBoolean("post") ?? false;
    const currentWeekKey = weekKeyForTimestamp(Date.now(), this.#config);
    const weekKey = period === "previous" ? previousWeekKey(currentWeekKey) : currentWeekKey;

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    if (post) {
      await this.#postWeeklyGraphic(weekKey);
      await this.#replyEphemeral(
        interaction,
        `Posted weekly graphic for **${formatWeekRange(weekKey)}** to <#${this.#config.announcementChannelId}>.`,
      );
      return;
    }

    const png = await this.buildWeeklyGraphic(weekKey);
    const attachment = new AttachmentBuilder(png, { name: `weekly-${weekKey}.png` });
    await interaction.editReply({
      content: `Preview for **${formatWeekRange(weekKey)}**:`,
      files: [attachment],
    });
  }

  async buildWeeklyGraphic(weekKey: string): Promise<Buffer> {
    const top = this.#store.getTopWeekly(
      this.#config.guildId,
      weekKey,
      this.#config.weeklyTopCount,
    );
    const entries: WeeklyEntryData[] = await Promise.all(
      top.map(async (row, index) => {
        const info = await this.#resolveDisplay(row.userId);
        const avatarDataUri = await fetchAvatarDataUri(info.avatarUrl);
        const user = this.#store.getUser(this.#config.guildId, row.userId);
        const level = user?.level ?? 0;
        const title = this.#store.getTitleForLevel(this.#config.guildId, level)?.title;
        return {
          rank: index + 1,
          displayName: info.displayName,
          avatarDataUri,
          level,
          title,
          weeklyXp: row.xp,
          textXp: row.textXp,
          mediaXp: row.mediaXp,
          voiceXp: row.voiceXp,
          reactionXp: row.reactionXp,
        };
      }),
    );

    return renderWeeklyGraphic({
      guildName: this.#guild.name,
      weekRange: formatWeekRange(weekKey),
      entries,
    });
  }
}
