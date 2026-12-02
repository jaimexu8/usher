import {
  ChannelType,
  DiscordAPIError,
  RESTJSONErrorCodes,
  escapeMarkdown,
  type Client,
} from "discord.js";
import type { Logger } from "../log.ts";
import type { Player } from "../mc/server.ts";

export const DEFAULT_PLAYER_LOG_CHANNEL = "player-log";

export const JOIN_ANNOUNCE_COOLDOWN_MS = 6 * 60 * 60 * 1_000;
export const DEATH_ANNOUNCE_COOLDOWN_MS = 10 * 60 * 1_000;

export type PlayerLogEvent =
  { type: "joined" } | { type: "left" } | { type: "died"; cause: string };

export interface Announcements {
  joinedAt: number | undefined;
  diedAt: number | undefined;
  leavePending: boolean;
}

export interface AnnouncementLedger {
  getAnnouncements(playerId: string): Announcements;
  setAnnouncements(playerId: string, value: Announcements): void;
}

export interface ChannelCandidate {
  readonly id: string;
  readonly name: string;
  readonly type: ChannelType;
  isSendable(): boolean;
}

export interface SendableChannel {
  readonly id: string;
  readonly name?: string;
  send(options: { content: string; allowedMentions: { parse: [] } }): Promise<unknown>;
}

export interface ChannelResolver {
  resolve(): Promise<SendableChannel | undefined>;
  invalidate(): void;
}

export interface PlayerLogDeps {
  channel: ChannelResolver;
  channelLabel: string;
  face: (player: Player) => string;
  prepareFace?: (player: Player, event: PlayerLogEvent) => Promise<void>;
  ledger: AnnouncementLedger;
  log: Logger;
}

export function normalizeChannelName(name: string): string {
  return name.trim().replace(/^#+/, "").toLowerCase();
}

export function gateAnnouncement(
  previous: Announcements,
  event: PlayerLogEvent,
  at: number,
): { post: boolean; next: Announcements } {
  switch (event.type) {
    case "joined": {
      const post =
        previous.joinedAt === undefined || at - previous.joinedAt >= JOIN_ANNOUNCE_COOLDOWN_MS;
      return {
        post,
        next: { ...previous, joinedAt: post ? at : previous.joinedAt, leavePending: post },
      };
    }
    case "left":
      return { post: previous.leavePending, next: { ...previous, leavePending: false } };
    case "died": {
      const post =
        previous.diedAt === undefined || at - previous.diedAt >= DEATH_ANNOUNCE_COOLDOWN_MS;
      return { post, next: { ...previous, diedAt: post ? at : previous.diedAt } };
    }
  }
}

function describe(event: PlayerLogEvent): string {
  switch (event.type) {
    case "joined":
      return "joined the game";
    case "left":
      return "left the game";
    case "died":
      return escapeMarkdown(event.cause);
  }
}

export function formatPlayerLog(player: Player, event: PlayerLogEvent, face: string): string {
  const prefix = face === "" ? "" : `${face} `;
  return `${prefix}**${escapeMarkdown(player.name)}** ${describe(event)}`;
}

export function findTextChannelByName<T extends ChannelCandidate>(
  channels: Iterable<T | null | undefined>,
  name: string,
): T | undefined {
  const target = normalizeChannelName(name);
  let fallback: T | undefined;
  for (const channel of channels) {
    if (channel === null || channel === undefined) continue;
    if (!channel.isSendable()) continue;
    if (channel.name.toLowerCase() !== target) continue;
    if (channel.type === ChannelType.GuildText) return channel;
    if (channel.type === ChannelType.GuildAnnouncement && fallback === undefined) {
      fallback = channel;
    }
  }
  return fallback;
}

function isUnknownChannelError(error: unknown): boolean {
  if (error instanceof DiscordAPIError) {
    return error.code === RESTJSONErrorCodes.UnknownChannel;
  }
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === RESTJSONErrorCodes.UnknownChannel
  );
}

export function createPlayerLogChannelResolver(
  client: Client<true>,
  guildId: string,
  options: { channelId: string | undefined; channelName: string },
): ChannelResolver {
  const { channelId } = options;
  const targetName = normalizeChannelName(options.channelName);
  let cachedId = channelId;

  return {
    invalidate(): void {
      if (channelId === undefined) cachedId = undefined;
    },

    async resolve(): Promise<SendableChannel | undefined> {
      if (channelId !== undefined) {
        const channel = await client.channels.fetch(channelId);
        if (channel?.isSendable() !== true) {
          throw new Error(`cannot send to channel ${channelId}`);
        }
        return channel;
      }

      if (cachedId !== undefined) {
        try {
          const channel = await client.channels.fetch(cachedId);
          if (
            channel !== null &&
            (channel.type === ChannelType.GuildText ||
              channel.type === ChannelType.GuildAnnouncement) &&
            channel.guildId === guildId &&
            channel.name.toLowerCase() === targetName &&
            channel.isSendable()
          ) {
            return channel;
          }
        } catch (error: unknown) {
          if (!isUnknownChannelError(error)) throw error;
        }
        cachedId = undefined;
      }

      const guild = await client.guilds.fetch(guildId);
      const channels = await guild.channels.fetch();
      const found = findTextChannelByName(channels.values(), targetName);
      if (found?.isSendable() !== true) return undefined;
      cachedId = found.id;
      return found;
    },
  };
}

export class PlayerLog {
  readonly #channel: ChannelResolver;
  readonly #channelLabel: string;
  readonly #face: (player: Player) => string;
  readonly #prepareFace: ((player: Player, event: PlayerLogEvent) => Promise<void>) | undefined;
  readonly #ledger: AnnouncementLedger;
  readonly #log: Logger;
  #tail: Promise<void> = Promise.resolve();
  #disposed = false;

  constructor(deps: PlayerLogDeps) {
    this.#channel = deps.channel;
    this.#channelLabel = deps.channelLabel;
    this.#face = deps.face;
    this.#prepareFace = deps.prepareFace;
    this.#ledger = deps.ledger;
    this.#log = deps.log;
  }

  async verify(): Promise<void> {
    const channel = await this.#channel.resolve();
    if (channel === undefined) {
      this.#log.warn(
        `text channel ${this.#channelLabel} not found; player events will not be logged until it exists`,
      );
      return;
    }
    const label = channel.name === undefined ? channel.id : `#${channel.name} (${channel.id})`;
    this.#log.info(`logging player events to ${label}`);
  }

  record(player: Player, event: PlayerLogEvent, at: number): void {
    if (this.#disposed) return;
    const { post, next } = gateAnnouncement(this.#ledger.getAnnouncements(player.id), event, at);
    this.#ledger.setAnnouncements(player.id, next);
    if (!post) return;
    const prepared = this.#prepareFace?.(player, event).catch((error: unknown) => {
      this.#log.warn(`failed to prepare face for ${player.name}: ${String(error)}`);
    });
    const run = async () => {
      await prepared;
      if (this.#disposed) return;
      await this.#post(player, event);
    };
    this.#tail = this.#tail.then(run, run).catch((error: unknown) => {
      this.#log.error(`failed to log ${player.name} (${event.type})`, error);
    });
  }

  idle(): Promise<void> {
    return this.#tail;
  }

  dispose(): void {
    this.#disposed = true;
  }

  async #post(player: Player, event: PlayerLogEvent): Promise<void> {
    const content = formatPlayerLog(player, event, this.#face(player));
    for (let attempt = 0; attempt < 2; attempt++) {
      const channel = await this.#channel.resolve();
      if (channel === undefined) {
        this.#log.warn(
          `cannot log ${player.name} (${event.type}): text channel ${this.#channelLabel} not found`,
        );
        return;
      }
      try {
        await channel.send({ content, allowedMentions: { parse: [] } });
        return;
      } catch (error: unknown) {
        if (attempt === 0 && isUnknownChannelError(error)) {
          this.#channel.invalidate();
          continue;
        }
        throw error;
      }
    }
  }
}
