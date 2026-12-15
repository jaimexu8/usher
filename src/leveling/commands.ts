import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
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
  dayKeyForTimestamp,
  formatDayLabel,
  formatMonthLabel,
  formatWeekRange,
  levelProgress,
  monthKeyForTimestamp,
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
import type { LevelingStore, MilestoneTitle, PeriodXpRecord } from "./store.ts";

export interface AllTimeLeaderboardEntry {
  readonly rank: number;
  readonly userId: string;
  readonly level: number;
  readonly xp: number;
}

const DEFAULT_MAX_LINES_PER_PAGE = 15;
const DEFAULT_MAX_CHARS_PER_PAGE = 1_500;
const PAGINATION_TIMEOUT_MS = 5 * 60_000;

export function formatAllTimeLeaderboard(
  entries: readonly AllTimeLeaderboardEntry[],
  titles: readonly MilestoneTitle[],
  options: { maxLinesPerPage?: number; maxCharsPerPage?: number } = {},
): string[] {
  const maxLinesPerPage = options.maxLinesPerPage ?? DEFAULT_MAX_LINES_PER_PAGE;
  const maxCharsPerPage = options.maxCharsPerPage ?? DEFAULT_MAX_CHARS_PER_PAGE;
  const activeEntries = entries.filter((entry) => entry.xp > 0);

  if (activeEntries.length === 0 && titles.length === 0) {
    return ["No XP recorded yet."];
  }

  interface Section {
    header: string | undefined;
    lines: string[];
  }

  const formatEntry = (entry: AllTimeLeaderboardEntry): string =>
    `\`${entry.rank}\` <@${entry.userId}> · \`Level ${entry.level}\` · \`${entry.xp.toLocaleString("en-US")} XP\``;

  const sortedTitles = [...titles].sort((a, b) => a.level - b.level);
  const sections: Section[] = [];

  if (sortedTitles.length === 0) {
    sections.push({
      header: undefined,
      lines: activeEntries.map(formatEntry),
    });
  } else {
    for (let i = sortedTitles.length - 1; i >= 0; i--) {
      const current = sortedTitles[i];
      if (current === undefined) continue;
      const next = sortedTitles[i + 1];
      const rangeLabel =
        next === undefined ? `Level ${current.level}+` : `Level ${current.level}-${next.level - 1}`;
      const members = activeEntries.filter(
        (entry) => entry.level >= current.level && (next === undefined || entry.level < next.level),
      );
      sections.push({
        header: `**${escapeMarkdown(current.title)} (${rangeLabel})**`,
        lines: members.map(formatEntry),
      });
    }

    const lowestTitle = sortedTitles[0];
    if (lowestTitle !== undefined) {
      const below = activeEntries.filter((entry) => entry.level < lowestTitle.level);
      if (below.length > 0) {
        sections.push({
          header: `**Level 0-${lowestTitle.level - 1}**`,
          lines: below.map(formatEntry),
        });
      }
    }
  }

  const pages: string[] = [];
  let currentLines: string[] = [];
  let currentChars = 0;

  const flush = (): void => {
    if (currentLines.length > 0) {
      pages.push(currentLines.join("\n"));
      currentLines = [];
      currentChars = 0;
    }
  };

  const canFit = (linesToAdd: readonly string[]): boolean => {
    if (currentLines.length + linesToAdd.length > maxLinesPerPage) return false;
    const extraChars =
      (currentLines.length === 0 ? 0 : 1) +
      linesToAdd.reduce((sum, line) => sum + line.length, 0) +
      Math.max(0, linesToAdd.length - 1);
    return currentChars + extraChars <= maxCharsPerPage;
  };

  const appendLine = (line: string): void => {
    currentChars += (currentLines.length === 0 ? 0 : 1) + line.length;
    currentLines.push(line);
  };

  for (const section of sections) {
    const firstLine = section.lines[0];
    if (section.header !== undefined) {
      const opening = firstLine === undefined ? [section.header] : [section.header, firstLine];
      if (currentLines.length > 0 && !canFit(opening)) {
        flush();
      }
      appendLine(section.header);
    }
    for (const line of section.lines) {
      if (currentLines.length > 0 && !canFit([line])) {
        flush();
      }
      appendLine(line);
    }
  }

  flush();
  return pages.length === 0 ? ["No XP recorded yet."] : pages;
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
      .setName("daily")
      .setDescription("Show today's top XP recap")
      .setContexts(InteractionContextType.Guild),
    new SlashCommandBuilder()
      .setName("weekly")
      .setDescription("Show this week's top XP recap")
      .setContexts(InteractionContextType.Guild),
    new SlashCommandBuilder()
      .setName("monthly")
      .setDescription("Show this month's top XP recap")
      .setContexts(InteractionContextType.Guild),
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
              .setMinValue(0)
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
              .setMinValue(0)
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
        case "daily":
          await this.#publicRecap(interaction, "daily");
          break;
        case "weekly":
          await this.#publicRecap(interaction, "weekly");
          break;
        case "monthly":
          await this.#publicRecap(interaction, "monthly");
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
      const top = this.#store
        .getTopWeekly(this.#config.guildId, weekKey, 100)
        .filter((row) => row.xp > 0 && this.#guild.members.cache.has(row.userId))
        .slice(0, 10);
      const lines = top.map((entry, index) => {
        const user = this.#store.getUser(this.#config.guildId, entry.userId);
        const level = user?.level ?? 0;
        const title = this.#store.getTitleForLevel(this.#config.guildId, level)?.title;
        const titleSuffix = title === undefined ? "" : ` · ${escapeMarkdown(title)}`;
        return `\`${index + 1}\` <@${entry.userId}> · \`+${entry.xp.toLocaleString("en-US")} XP\` · \`Level ${level}\`${titleSuffix}`;
      });
      const embed = new EmbedBuilder()
        .setColor(0x161922)
        .setTitle(`Weekly Leaderboard (${formatWeekRange(weekKey)})`)
        .setDescription(lines.length === 0 ? "No XP recorded this week yet." : lines.join("\n"));
      await interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
      return;
    }

    const activeMembers = this.#store
      .getTopAllTime(this.#config.guildId, 1_000)
      .filter((entry) => entry.xp > 0 && this.#guild.members.cache.has(entry.userId));
    const titles = this.#store.listTitles(this.#config.guildId);
    const entries: AllTimeLeaderboardEntry[] = activeMembers.map((entry, index) => ({
      rank: index + 1,
      userId: entry.userId,
      level: entry.level,
      xp: entry.xp,
    }));
    const pages = formatAllTimeLeaderboard(entries, titles);

    let page = 0;
    const renderPage = (pageIndex: number, disabled = false) => {
      const embed = new EmbedBuilder()
        .setColor(0x161922)
        .setTitle("Leaderboard")
        .setDescription(pages[pageIndex] ?? "No XP recorded yet.");
      if (pages.length > 1) {
        embed.setFooter({ text: `Page ${pageIndex + 1} of ${pages.length}` });
      }
      if (pages.length <= 1) {
        return { embeds: [embed], components: [], allowedMentions: { parse: [] } };
      }
      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId("lb:prev")
          .setLabel("Previous")
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(disabled || pageIndex === 0),
        new ButtonBuilder()
          .setCustomId("lb:next")
          .setLabel("Next")
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(disabled || pageIndex >= pages.length - 1),
      );
      return { embeds: [embed], components: [row], allowedMentions: { parse: [] } };
    };

    const reply = await interaction.editReply(renderPage(page));
    if (pages.length <= 1) return;

    const collector = reply.createMessageComponentCollector({
      componentType: ComponentType.Button,
      time: PAGINATION_TIMEOUT_MS,
    });
    collector.on("collect", (buttonInteraction) => {
      if (buttonInteraction.customId === "lb:prev" && page > 0) {
        page -= 1;
      } else if (buttonInteraction.customId === "lb:next" && page < pages.length - 1) {
        page += 1;
      }
      void buttonInteraction.update(renderPage(page)).catch((error: unknown) => {
        this.#log.error("failed to update leaderboard page", error);
      });
    });
    collector.on("end", () => {
      void interaction.editReply(renderPage(page, true)).catch(() => undefined);
    });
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
        `Posted weekly graphic for **${formatWeekRange(weekKey)}** to <#${this.#config.weeklyRecapChannelId}>.`,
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

  async #publicRecap(
    interaction: ChatInputCommandInteraction,
    period: "daily" | "weekly" | "monthly",
  ): Promise<void> {
    await interaction.deferReply();
    const now = Date.now();
    if (period === "daily") {
      const dayKey = dayKeyForTimestamp(now, this.#config.weeklyTimeZone);
      const png = await this.buildDailyGraphic(dayKey);
      await interaction.editReply({
        files: [new AttachmentBuilder(png, { name: `daily-${dayKey}.png` })],
      });
      return;
    }
    if (period === "monthly") {
      const monthKey = monthKeyForTimestamp(now, this.#config.weeklyTimeZone);
      const rows = this.#store
        .getTopMonthly(this.#config.guildId, monthKey, 100)
        .filter((row) => row.xp > 0 && this.#guild.members.cache.has(row.userId))
        .slice(0, this.#config.weeklyTopCount);
      const png = await this.#buildRecapGraphic(rows, {
        heading: "Monthly Top XP",
        xpLabel: "MONTHLY XP",
        emptyMessage: "No XP recorded this month.",
        dateLabel: formatMonthLabel(monthKey),
      });
      await interaction.editReply({
        files: [new AttachmentBuilder(png, { name: `monthly-${monthKey}.png` })],
      });
      return;
    }
    const weekKey = weekKeyForTimestamp(now, this.#config);
    const png = await this.buildWeeklyGraphic(weekKey);
    await interaction.editReply({
      files: [new AttachmentBuilder(png, { name: `weekly-${weekKey}.png` })],
    });
  }

  async buildDailyGraphic(dayKey: string): Promise<Buffer> {
    const rows = this.#store
      .getTopDaily(this.#config.guildId, dayKey, 100)
      .filter((row) => row.xp > 0 && this.#guild.members.cache.has(row.userId))
      .slice(0, this.#config.weeklyTopCount);
    return this.#buildRecapGraphic(rows, {
      heading: "Daily Top XP",
      xpLabel: "DAILY XP",
      emptyMessage: "No XP recorded for this day.",
      dateLabel: formatDayLabel(dayKey),
    });
  }

  async buildWeeklyGraphic(weekKey: string): Promise<Buffer> {
    const rows = this.#store
      .getTopWeekly(this.#config.guildId, weekKey, 100)
      .filter((row) => row.xp > 0 && this.#guild.members.cache.has(row.userId))
      .slice(0, this.#config.weeklyTopCount);
    return this.#buildRecapGraphic(rows, {
      heading: "Weekly Top XP",
      xpLabel: "WEEKLY XP",
      emptyMessage: "No XP recorded this week.",
      dateLabel: formatWeekRange(weekKey),
    });
  }

  async #buildRecapGraphic(
    rows: readonly PeriodXpRecord[],
    meta: { heading: string; xpLabel: string; emptyMessage: string; dateLabel: string },
  ): Promise<Buffer> {
    const entries: WeeklyEntryData[] = await Promise.all(
      rows.map(async (row, index) => {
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
      weekRange: meta.dateLabel,
      heading: meta.heading,
      xpLabel: meta.xpLabel,
      emptyMessage: meta.emptyMessage,
      entries,
    });
  }
}
