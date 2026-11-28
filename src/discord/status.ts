import {
  ChannelType,
  DiscordAPIError,
  RESTJSONErrorCodes,
  escapeMarkdown,
  time,
  TimestampStyles,
  type APIEmbed,
  type Client,
  type Message,
} from "discord.js";
import { Coalescer } from "../coalescer.ts";
import type { Logger } from "../log.ts";
import type { Player, ServerSnapshot } from "../mc/server.ts";
import type { Store } from "../store.ts";

export const COLOR_ONLINE = 0x3ba55c;
export const COLOR_OFFLINE = 0x747f8d;

export interface StatusContext {
  serverName: string;
  javaAddress: string;
  bedrockAddress: string | undefined;
  face: (player: Player) => string;
  sessionStart: (player: Player) => number | undefined;
}

export function playerLine(player: Player, context: StatusContext): string {
  const start = context.sessionStart(player);
  const since =
    start === undefined ? "" : ` - on since ${time(new Date(start), TimestampStyles.RelativeTime)}`;
  return `${context.face(player)} **${escapeMarkdown(player.name)}**${since}`;
}

export function renderStatus(snapshot: ServerSnapshot, context: StatusContext): APIEmbed {
  const fields = [{ name: "Java Edition", value: `\`${context.javaAddress}\``, inline: true }];
  if (context.bedrockAddress !== undefined) {
    fields.push({ name: "Bedrock Edition", value: `\`${context.bedrockAddress}\``, inline: true });
  }

  if (!snapshot.online) {
    return {
      title: context.serverName,
      color: COLOR_OFFLINE,
      description: "**The server is offline.**",
      fields,
    };
  }

  const count = snapshot.players.length;
  const max = snapshot.maxPlayers === undefined ? "" : ` / ${snapshot.maxPlayers}`;
  const header = `**Players online: ${count}${max}**`;
  const body =
    count === 0
      ? "Nobody is on right now."
      : snapshot.players.map((player) => playerLine(player, context)).join("\n");

  return {
    title: context.serverName,
    color: COLOR_ONLINE,
    description: `${header}\n\n${body}`,
    fields,
    ...(snapshot.version === undefined
      ? {}
      : { footer: { text: `Minecraft ${snapshot.version}` } }),
  };
}

const MESSAGE_KEY = "status_message_id";

export class StatusMessage {
  readonly #client: Client<true>;
  readonly #channelId: string;
  readonly #store: Store;
  readonly #coalescer: Coalescer<APIEmbed>;
  #message: Message | undefined;

  constructor(client: Client<true>, channelId: string, store: Store, log: Logger) {
    this.#client = client;
    this.#channelId = channelId;
    this.#store = store;
    this.#coalescer = new Coalescer<APIEmbed>({
      equals: (a, b) => JSON.stringify(a) === JSON.stringify(b),
      onError: (error) => {
        log.error(`failed to update the status message in ${channelId}`, error);
      },
      apply: async (embed) => {
        const message = this.#message ?? (await this.#existing());
        if (message === undefined) {
          this.#message = await this.#post(embed);
          return;
        }
        try {
          this.#message = await message.edit({ content: null, embeds: [embed] });
        } catch (error) {
          this.#message = undefined;
          if (
            !(error instanceof DiscordAPIError) ||
            error.code !== RESTJSONErrorCodes.UnknownMessage
          ) {
            throw error;
          }
          this.#message = await this.#post(embed);
        }
      },
    });
  }

  update(embed: APIEmbed): void {
    this.#coalescer.set(embed);
  }

  idle(): Promise<void> {
    return this.#coalescer.idle();
  }

  dispose(): void {
    this.#coalescer.dispose();
  }

  async #channel() {
    const channel = await this.#client.channels.fetch(this.#channelId);
    if (
      channel?.type !== ChannelType.GuildText &&
      channel?.type !== ChannelType.GuildAnnouncement
    ) {
      throw new Error(`status channel ${this.#channelId} is not a text channel`);
    }
    return channel;
  }

  async #existing(): Promise<Message | undefined> {
    const id = this.#store.getValue(MESSAGE_KEY);
    const channel = await this.#channel();
    if (id === undefined) {
      const recent = await channel.messages.fetch({ limit: 50 });
      const own = recent.find(
        (message) => message.author.id === this.#client.user.id && message.embeds.length > 0,
      );
      if (own !== undefined) this.#store.setValue(MESSAGE_KEY, own.id);
      return own;
    }
    try {
      return await channel.messages.fetch(id);
    } catch (error) {
      if (error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownMessage) {
        return undefined;
      }
      throw error;
    }
  }

  async #post(embed: APIEmbed): Promise<Message> {
    const channel = await this.#channel();
    const message = await channel.send({ embeds: [embed] });
    this.#store.setValue(MESSAGE_KEY, message.id);
    return message;
  }
}
