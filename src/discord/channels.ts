import {
  ChannelType,
  DiscordAPIError,
  RESTJSONErrorCodes,
  type Client,
  type MessageMentionOptions,
} from "discord.js";

export interface ChannelCandidate {
  readonly id: string;
  readonly name: string;
  readonly type: ChannelType;
  isSendable(): boolean;
}

export interface SendableChannel {
  readonly id: string;
  readonly name?: string;
  send(options: { content: string; allowedMentions: MessageMentionOptions }): Promise<unknown>;
}

export interface ChannelResolver {
  resolve(): Promise<SendableChannel | undefined>;
  invalidate(): void;
}

export function normalizeChannelName(name: string): string {
  return name.trim().replace(/^#+/, "").toLowerCase();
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

export function isUnknownChannelError(error: unknown): boolean {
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

export function createTextChannelResolver(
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

export async function sendToChannel(
  resolver: ChannelResolver,
  options: { content: string; allowedMentions: MessageMentionOptions },
): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    const channel = await resolver.resolve();
    if (channel === undefined) return false;
    try {
      await channel.send(options);
      return true;
    } catch (error: unknown) {
      if (attempt > 0 || !isUnknownChannelError(error)) throw error;
      resolver.invalidate();
    }
  }
}
