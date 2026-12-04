import { ChannelType, RateLimitError, type Client } from "discord.js";
import { Coalescer, RetryAfter } from "../coalescer.ts";
import type { Logger } from "../log.ts";
import type { ServerSnapshot } from "../mc/server.ts";

const RENAME_LIMIT = { count: 2, windowMs: 10 * 60_000 };

export function counterName(snapshot: ServerSnapshot, label: string): string {
  if (!snapshot.online) return "Server offline";
  const max = snapshot.maxPlayers === undefined ? "" : ` / ${snapshot.maxPlayers}`;
  return `${label}: ${snapshot.players.length}${max}`;
}

export function isChannelRename(data: { method: string; route: string }): boolean {
  return data.method.toUpperCase() === "PATCH" && data.route === "/channels/:id";
}

export class CounterChannel {
  readonly #coalescer: Coalescer<string>;
  readonly #label: string;

  constructor(client: Client<true>, channelId: string, label: string, log: Logger) {
    this.#label = label;
    this.#coalescer = new Coalescer<string>({
      limit: RENAME_LIMIT,
      onError: (error) => {
        log.error(`failed to rename counter channel ${channelId}`, error);
      },
      apply: async (name) => {
        const channel = await client.channels.fetch(channelId);
        if (
          channel?.type !== ChannelType.GuildVoice &&
          channel?.type !== ChannelType.GuildStageVoice
        ) {
          throw new Error(`counter channel ${channelId} is not a voice channel`);
        }
        if (channel.name === name) return;
        try {
          await channel.setName(name, "Minecraft player count");
        } catch (error) {
          if (error instanceof RateLimitError) {
            const delay = Math.max(error.retryAfter, error.sublimitTimeout, error.timeToReset);
            log.info(`counter rename rate limited, retrying in ${Math.ceil(delay / 1000)} s`);
            throw new RetryAfter(delay, { cause: error });
          }
          throw error;
        }
      },
    });
  }

  update(snapshot: ServerSnapshot): void {
    this.#coalescer.set(counterName(snapshot, this.#label));
  }

  dispose(): void {
    this.#coalescer.dispose();
  }
}
