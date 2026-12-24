import {
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  TimestampStyles,
  escapeMarkdown,
  time,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
} from "discord.js";
import { formatDuration } from "../format.ts";
import type { Logger } from "../log.ts";
import { formatLagAlert, type LagReport } from "../mc/lag-monitor.ts";
import { PowerBusyError, type PowerAction, type ServerPower } from "../mc/power.ts";
import type { MinecraftServer } from "../mc/server.ts";
import { NotConnectedError } from "../mc/rpc.ts";
import type { Store } from "../store.ts";
import type { Faces } from "./faces.ts";
import { renderStatus, type StatusContext } from "./status.ts";

const SERVER_POWER_USER_ID = "276153117651894285";

const POWER_REPLIES: Record<PowerAction, { done: string; unchanged: string }> = {
  start: {
    done: "Starting the server. The status message updates when it is online.",
    unchanged: "The server is already running.",
  },
  stop: {
    done: "The server stopped. It stays off until `/mc start`.",
    unchanged: "The server is already stopped.",
  },
  restart: {
    done: "The server stopped and is starting again. The status message updates when it is online.",
    unchanged: "The server did not need a restart.",
  },
};

const NAME_PATTERN = /^\.?[A-Za-z0-9_ ]{1,32}$/;

export function commandDefinitions(): RESTPostAPIChatInputApplicationCommandsJSONBody[] {
  return [
    new SlashCommandBuilder()
      .setName("online")
      .setDescription("Show who is on the Minecraft server"),
    new SlashCommandBuilder().setName("join").setDescription("How to join the Minecraft server"),
    new SlashCommandBuilder()
      .setName("player")
      .setDescription("Show when a player was last on and how long they have played")
      .addStringOption((option) =>
        option
          .setName("name")
          .setDescription("Minecraft name")
          .setRequired(true)
          .setMaxLength(32)
          .setAutocomplete(true),
      ),
    new SlashCommandBuilder()
      .setName("mc")
      .setDescription("Minecraft server admin commands")
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
      .setContexts(InteractionContextType.Guild)
      .addSubcommand((sub) =>
        sub
          .setName("kick")
          .setDescription("Kick a player from the server")
          .addStringOption((o) =>
            o.setName("player").setDescription("Minecraft name").setRequired(true).setMaxLength(32),
          )
          .addStringOption((o) =>
            o.setName("reason").setDescription("Shown to the player").setMaxLength(200),
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName("ban")
          .setDescription("Ban a player from the server")
          .addStringOption((o) =>
            o.setName("player").setDescription("Minecraft name").setRequired(true).setMaxLength(32),
          )
          .addStringOption((o) =>
            o.setName("reason").setDescription("Shown to the player").setMaxLength(200),
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName("pardon")
          .setDescription("Unban a player")
          .addStringOption((o) =>
            o.setName("player").setDescription("Minecraft name").setRequired(true).setMaxLength(32),
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName("say")
          .setDescription("Broadcast a message in game")
          .addStringOption((o) =>
            o.setName("message").setDescription("Message text").setRequired(true).setMaxLength(256),
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName("health")
          .setDescription("Check TPS, entities, and generate Spark health + profiler reports"),
      )
      .addSubcommand((sub) =>
        sub.setName("start").setDescription("Start the server (bot owner only)"),
      )
      .addSubcommand((sub) =>
        sub.setName("stop").setDescription("Save and stop the server (bot owner only)"),
      )
      .addSubcommand((sub) =>
        sub.setName("restart").setDescription("Save and restart the server (bot owner only)"),
      ),
  ].map((builder) => builder.toJSON());
}

export interface CommandDeps {
  server: MinecraftServer;
  store: Store;
  faces: Faces;
  status: Omit<StatusContext, "face" | "sessionStart">;
  adminLog: (text: string) => void;
  captureHealth?: (() => Promise<LagReport>) | undefined;
  power?: ServerPower | undefined;
  log: Logger;
}

export class Commands {
  readonly #deps: CommandDeps;

  constructor(deps: CommandDeps) {
    this.#deps = deps;
  }

  async autocomplete(interaction: AutocompleteInteraction): Promise<void> {
    const focused = interaction.options.getFocused();
    const names = this.#deps.store.searchNames(focused, 25);
    await interaction.respond(names.map((name) => ({ name, value: name })));
  }

  async run(interaction: ChatInputCommandInteraction): Promise<void> {
    try {
      switch (interaction.commandName) {
        case "online":
          await this.#online(interaction);
          break;
        case "join":
          await this.#join(interaction);
          break;
        case "player":
          await this.#player(interaction);
          break;
        case "mc":
          await this.#admin(interaction);
          break;
        default:
          await this.#reply(interaction, "Unknown command.");
      }
    } catch (error) {
      const text =
        error instanceof NotConnectedError
          ? "The Minecraft server is offline right now."
          : "Something went wrong. The error was logged.";
      if (!(error instanceof NotConnectedError)) {
        this.#deps.log.error(`/${interaction.commandName} failed`, error);
      }
      await this.#reply(interaction, text);
    }
  }

  async #reply(interaction: ChatInputCommandInteraction, content: string): Promise<void> {
    const options = { content, allowedMentions: { parse: [] } };
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply(options);
    } else {
      await interaction.reply({ ...options, flags: MessageFlags.Ephemeral });
    }
  }

  #context(): StatusContext {
    const { faces, store, status } = this.#deps;
    return {
      ...status,
      face: (player) => faces.emoji(player),
      sessionStart: (player) => store.getPlayer(player.id)?.sessionStart,
    };
  }

  async #online(interaction: ChatInputCommandInteraction): Promise<void> {
    await interaction.reply({
      embeds: [renderStatus(this.#deps.server.snapshot, this.#context())],
      flags: MessageFlags.Ephemeral,
    });
  }

  async #join(interaction: ChatInputCommandInteraction): Promise<void> {
    const { javaAddress, bedrockAddress, serverName } = this.#deps.status;
    const lines = [
      `**How to join ${escapeMarkdown(serverName)}**`,
      "",
      `**Java Edition:** Multiplayer > Add Server > \`${javaAddress}\``,
    ];
    if (bedrockAddress !== undefined) {
      const [host, port] = splitHostPort(bedrockAddress);
      lines.push(
        `**Bedrock Edition:** Play > Servers > Add Server > address \`${host}\`${
          port === undefined ? "" : `, port \`${port}\``
        }`,
        "Bedrock names show up in game with a `.` in front.",
      );
    }
    await this.#reply(interaction, lines.join("\n"));
  }

  async #player(interaction: ChatInputCommandInteraction): Promise<void> {
    const name = interaction.options.getString("name", true);
    const stats = this.#deps.store.findPlayer(name);
    if (stats === undefined) {
      await this.#reply(
        interaction,
        `No one called **${escapeMarkdown(name)}** has played here yet.`,
      );
      return;
    }
    const player = { id: stats.id, name: stats.name };
    const online = this.#deps.server.findOnline(stats.name) !== undefined;
    const now = Date.now();
    const playtime =
      stats.playtimeMs +
      (online && stats.sessionStart !== undefined ? now - stats.sessionStart : 0);
    const seen = online
      ? `Online now${
          stats.sessionStart === undefined
            ? ""
            : `, since ${time(new Date(stats.sessionStart), TimestampStyles.RelativeTime)}`
        }`
      : `Last seen ${time(new Date(stats.lastSeen), TimestampStyles.RelativeTime)}`;
    await interaction.reply({
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
      content: [
        `${this.#deps.faces.emoji(player)} **${escapeMarkdown(stats.name)}**`,
        seen,
        `First joined ${time(new Date(stats.firstSeen), TimestampStyles.LongDate)}`,
        `Total playtime: ${formatDuration(playtime)}`,
      ].join("\n"),
    });
  }

  async #admin(interaction: ChatInputCommandInteraction): Promise<void> {
    const { server, adminLog } = this.#deps;
    const sub = interaction.options.getSubcommand(true);
    const actor = `${interaction.user.username} (${interaction.user.id})`;

    if (sub === "say") {
      const text = interaction.options.getString("message", true);
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      await server.say(`[Discord] ${text}`);
      adminLog(`${actor} broadcast in game: ${escapeMarkdown(text)}`);
      await this.#reply(interaction, "Sent.");
      return;
    }

    if (sub === "health") {
      if (this.#deps.captureHealth === undefined) {
        await this.#reply(interaction, "RCON health reporting is not configured.");
        return;
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const report = await this.#deps.captureHealth();
      const text = formatLagAlert(report);
      adminLog(`${actor} requested health report:\n${text}`);
      await this.#reply(interaction, text);
      return;
    }

    if (sub === "start" || sub === "stop" || sub === "restart") {
      await this.#power(interaction, sub, actor);
      return;
    }

    const name = interaction.options.getString("player", true).trim();
    if (!NAME_PATTERN.test(name)) {
      await this.#reply(interaction, "That is not a valid Minecraft name.");
      return;
    }
    const reason = interaction.options.getString("reason") ?? undefined;
    const shown = escapeMarkdown(name);
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    switch (sub) {
      case "kick": {
        const kicked = await server.kick(name, reason ?? "Kicked by an admin");
        if (kicked === undefined) {
          await this.#reply(interaction, `**${shown}** is not online.`);
          return;
        }
        adminLog(`${actor} kicked **${escapeMarkdown(kicked)}**${suffix(reason)}`);
        await this.#reply(interaction, `Kicked **${escapeMarkdown(kicked)}**.`);
        return;
      }
      case "ban": {
        const banned = await server.ban(
          name,
          reason ?? "Banned by an admin",
          `Discord: ${interaction.user.username}`,
        );
        if (banned === undefined) {
          await this.#reply(interaction, `Could not ban **${shown}**. Check the spelling.`);
          return;
        }
        if (server.findOnline(banned.name) !== undefined) {
          await server.kick(banned.name, reason ?? "Banned by an admin");
        }
        adminLog(`${actor} banned **${escapeMarkdown(banned.name)}**${suffix(reason)}`);
        await this.#reply(interaction, `Banned **${escapeMarkdown(banned.name)}**.`);
        return;
      }
      case "pardon": {
        const pardoned = await server.pardon(name);
        if (!pardoned) {
          await this.#reply(interaction, `**${shown}** is not banned.`);
          return;
        }
        adminLog(`${actor} unbanned **${shown}**`);
        await this.#reply(interaction, `Unbanned **${shown}**.`);
        return;
      }
      default:
        await this.#reply(interaction, "Unknown subcommand.");
    }
  }

  async #power(
    interaction: ChatInputCommandInteraction,
    action: PowerAction,
    actor: string,
  ): Promise<void> {
    const { power, adminLog } = this.#deps;
    if (interaction.user.id !== SERVER_POWER_USER_ID) {
      await this.#reply(interaction, "You are not allowed to do that.");
      return;
    }
    if (power === undefined) {
      await this.#reply(interaction, "Server start and stop is not configured.");
      return;
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    adminLog(`${actor} requested a server ${action}`);
    try {
      const result = await power.run(action);
      await this.#reply(interaction, POWER_REPLIES[action][result]);
    } catch (error) {
      if (!(error instanceof PowerBusyError)) throw error;
      await this.#reply(interaction, `A server ${error.action} is already in progress.`);
    }
  }
}

function suffix(reason: string | undefined): string {
  return reason === undefined ? "" : `: ${escapeMarkdown(reason)}`;
}

export function splitHostPort(address: string): [string, string | undefined] {
  const match = /^(.+):(\d{1,5})$/.exec(address);
  return match?.[1] !== undefined && match[2] !== undefined
    ? [match[1], match[2]]
    : [address, undefined];
}
